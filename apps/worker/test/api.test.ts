import { SELF, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { canonicalDraftEnvelopeBytes, canonicalEventBytes, deviceSessionProofBytes, type ClientEvent, type DeviceSessionChallenge, type DraftEnvelope, type EventId, type RoomEvent, type RoomId, type UserId } from "@edgechat/protocol";
import worker, { archiveCompactionEnabled, auditRoomHistory, cleanupAccountAppeals, cleanupExpiredDeviceLinks, cleanupExpiredDeviceSessionChallenges, cleanupExpiredKeyPackages, cleanupExpiredRoomPeerRecoveries, isDatabaseSchemaMismatch, processPendingAttachmentDeletions, processPendingR2Writes, processPendingRepairObjectCleanups, processProfileAvatarDeletions, processRetentionObjectDeletions, processRoomRetention, purgeUncommittedAttachments, stageRetentionObjectDeletions } from "../src/index";
import { eligibleAccountPushEndpoints, eligiblePushEndpoints, notifyOfflineDevices } from "../src/push";
import { LOGIN_FAILURE_LIMIT, cleanupLoginFailureState, clearLoginFailures, limitUnauthenticatedRequest, loginTemporarilyBlocked, recordLoginFailure } from "../src/abuse";
import type { Env } from "../src/env";
import { HttpError } from "../src/http";
import { cleanupExpiredPasskeyChallenges } from "../src/passkeys";
import { PASSWORD_ITERATIONS, cleanupExpiredAuthenticationState } from "../src/auth";

function b64url(bytes: ArrayBuffer): string {
  let value = ""; for (const byte of new Uint8Array(bytes)) value += String.fromCharCode(byte);
  return btoa(value).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function eventId(domain = "localhost"): EventId {
  return `$${crypto.randomUUID()}:${domain}`;
}

function newAttachmentId(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(24)).buffer);
}

async function ciphertextDigest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", bytes));
}

function archiveV3Ciphertext(deviceId: string, startSeq: number, endSeq: number): Uint8Array<ArrayBuffer> {
  const envelope = new TextEncoder().encode(JSON.stringify({
    format: "edgechat-archive-key", version: 1,
    ephemeral_key: { kty: "EC", crv: "P-256", x: b64url(new Uint8Array(32).buffer), y: b64url(new Uint8Array(32).buffer) },
    salt: b64url(new Uint8Array(16).buffer),
    recipients: [{ device_id: deviceId, nonce: b64url(new Uint8Array(12).buffer), ciphertext: b64url(new Uint8Array(48).buffer) }],
  }));
  const bytes = new Uint8Array(40 + envelope.length + 32); bytes.set([0x45, 0x43, 0x41, 0x52, 3, 1]);
  const view = new DataView(bytes.buffer); view.setUint32(8, 40); view.setUint32(12, envelope.length); view.setUint32(16, 40 + envelope.length);
  view.setUint32(20, 32); view.setUint32(24, 1); view.setUint32(28, startSeq); view.setUint32(32, endSeq); view.setUint32(36, 2);
  bytes.set(envelope, 40); return bytes;
}

it("keeps PBKDF2 within the Cloudflare Workers production ceiling", () => {
  expect(PASSWORD_ITERATIONS).toBe(100_000);
});

it("enables archive compaction only through an explicit server capability", () => {
  expect(archiveCompactionEnabled({ ARCHIVE_COMPACTION_ENABLED: "true" })).toBe(true);
  expect(archiveCompactionEnabled({ ARCHIVE_COMPACTION_ENABLED: "false" })).toBe(false);
  expect(archiveCompactionEnabled({ ARCHIVE_COMPACTION_ENABLED: "TRUE" })).toBe(false);
});

it("classifies only structural D1 schema failures as an upgrade requirement", () => {
  expect(isDatabaseSchemaMismatch(new Error("D1_ERROR: table users has no column named account_mode: SQLITE_ERROR"))).toBe(true);
  expect(isDatabaseSchemaMismatch(new Error("D1 query failed", { cause: new Error("no such table: passkeys: SQLITE_ERROR") }))).toBe(true);
  expect(isDatabaseSchemaMismatch(new Error("no such column in the user message"))).toBe(false);
  expect(isDatabaseSchemaMismatch(new Error("D1_ERROR: UNIQUE constraint failed: SQLITE_CONSTRAINT"))).toBe(false);
});

it("advertises protocol capabilities and rejects impossible version ranges before storage work", async () => {
  const legacy = await SELF.fetch("https://edgechat.test/api/v1/health");
  expect(legacy.status).toBe(200);
  expect(legacy.headers.get("x-edgechat-server-protocol")).toBe("2");
  expect(legacy.headers.get("x-edgechat-min-client-protocol")).toBe("2");
  expect(legacy.headers.get("x-edgechat-request-id")).toMatch(/^[A-Za-z0-9_-]{16}$/);
  expect(await legacy.json()).toMatchObject({ protocol: { version: 2, minimum_client_version: 2, features: ["attachments.multi.v1", "attachments.idempotent-upload.v1", "attachments.chunked-aead.v2", "history.repair.v1", "attachments.repair.v1", "archive.repair.v1", "room.peer-recovery.v1", "drafts.e2ee.v1", "message-requests.v1", "groups.hidden-members.v1", "messages.expiry.v1", "messages.contact.v1", "rooms.profile.v1", "rooms.leave.v1", "rooms.owner-transfer.v1", "account.password-change.v1", "device-session.v1", "passkeys.v1", "accounts.opaque.v1", "contacts.handles.v1"], limits: { max_attachments_per_message: 10 } } });

  const tooNew = await SELF.fetch("https://edgechat.test/api/v1/me", { headers: { "x-edgechat-client-protocol": "3", "x-edgechat-min-server-protocol": "3" } });
  expect(tooNew.status).toBe(426);
  expect(await tooNew.json()).toMatchObject({ code: "server_upgrade_required" });

  const tooOld = await SELF.fetch("https://edgechat.test/api/v1/me", { headers: { "x-edgechat-client-protocol": "1", "x-edgechat-min-server-protocol": "1" } });
  expect(tooOld.status).toBe(426);
  expect(await tooOld.json()).toMatchObject({ code: "client_upgrade_required" });

  const malformed = await SELF.fetch("https://edgechat.test/api/v1/me", { headers: { "x-edgechat-client-protocol": "latest" } });
  expect(malformed.status).toBe(400);
  const malformedBody = await malformed.json() as { code: string; request_id: string };
  expect(malformedBody).toMatchObject({ code: "invalid_protocol_version" });
  expect(malformedBody.request_id).toBe(malformed.headers.get("x-edgechat-request-id"));
});

it("correlates sanitized internal failures with one opaque request ID", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const brokenEnv = { ...(env as unknown as Env), DB: {
    prepare() { throw new Error("private D1 trace must stay server-side"); },
  } as unknown as D1Database } satisfies Env;
  const context = createExecutionContext();
  try {
    const response = await worker.fetch(new Request("https://edgechat.test/api/v1/rooms", {
      headers: { authorization: "Bearer opaque-token" },
    }) as Parameters<typeof worker.fetch>[0], brokenEnv, context);
    await waitOnExecutionContext(context);
    expect(response.status).toBe(500);
    const requestId = response.headers.get("x-edgechat-request-id");
    expect(requestId).toMatch(/^[A-Za-z0-9_-]{16}$/);
    const body = await response.json() as { error: string; code: string; request_id: string };
    expect(body).toEqual({ error: "Internal server error", code: "internal_error", request_id: requestId });
    expect(JSON.stringify(body)).not.toContain("private D1 trace");
    const log = consoleError.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(log).toContain(`\"request_id\":\"${requestId}\"`);
    expect(log).toContain("private D1 trace must stay server-side");
  } finally { consoleError.mockRestore(); }
});

it("registers, inspects, renews, and removes a device push subscription without R2", async () => {
  const currentDevice = await device("push-device");
  const account = await register(`push_${crypto.randomUUID().slice(0, 8)}`, currentDevice);
  const headers = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };
  const before = await SELF.fetch("https://edgechat.test/api/v1/push/subscription", { headers });
  expect(await before.json()).toEqual({ subscribed: false, endpoint: null });

  const original = "https://push.example.test/original";
  const subscription = { endpoint: original, p256dh: "A".repeat(87), auth: "B".repeat(22) };
  const subscribed = await SELF.fetch("https://edgechat.test/api/v1/push/subscribe", { method: "POST", headers, body: JSON.stringify(subscription) });
  expect(subscribed.status, await subscribed.clone().text()).toBe(201);
  const { renewal_token: renewalToken } = await subscribed.json() as { renewal_token: string };
  expect(renewalToken.length).toBeGreaterThan(20);
  expect(await (await SELF.fetch("https://edgechat.test/api/v1/push/subscription", { headers })).json()).toEqual({ subscribed: true, endpoint: original });

  const other = await register(`push_other_${crypto.randomUUID().slice(0, 8)}`, await device("push-other-device"));
  const conflict = await SELF.fetch("https://edgechat.test/api/v1/push/subscribe", {
    method: "POST", headers: { authorization: `Bearer ${other.access_token}`, "content-type": "application/json" }, body: JSON.stringify(subscription),
  });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ code: "push_endpoint_conflict" });

  const rejected = await SELF.fetch("https://edgechat.test/api/v1/push/renew", {
    method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": `push-${crypto.randomUUID()}` },
    body: JSON.stringify({ ...subscription, renewal_token: "wrong-token", endpoint: "https://push.example.test/rejected" }),
  });
  expect(rejected.status).toBe(401);

  const renewedEndpoint = "https://push.example.test/renewed";
  const renewed = await SELF.fetch("https://edgechat.test/api/v1/push/renew", {
    method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": `push-${crypto.randomUUID()}` },
    body: JSON.stringify({ ...subscription, renewal_token: renewalToken, endpoint: renewedEndpoint }),
  });
  expect(renewed.status, await renewed.clone().text()).toBe(204);
  expect(await (await SELF.fetch("https://edgechat.test/api/v1/push/subscription", { headers })).json()).toEqual({ subscribed: true, endpoint: renewedEndpoint });

  const privateEndpoint = await SELF.fetch("https://edgechat.test/api/v1/push/subscribe", {
    method: "POST", headers, body: JSON.stringify({ ...subscription, endpoint: "https://127.0.0.1/push" }),
  });
  expect(privateEndpoint.status).toBe(400);
  expect(await privateEndpoint.json()).toMatchObject({ code: "invalid_push_subscription" });

  expect((await SELF.fetch("https://edgechat.test/api/v1/push/subscribe", { method: "DELETE", headers })).status).toBe(204);
  expect(await (await SELF.fetch("https://edgechat.test/api/v1/push/subscription", { headers })).json()).toEqual({ subscribed: false, endpoint: null });
  expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
});

it("combines edge-local anonymous shedding with bounded exact login lock state and no R2 traffic", async () => {
  const typedEnv = env as unknown as Env;
  const edgeKey = `edge-limit-${crypto.randomUUID()}`;
  const request = new Request("https://edgechat.test/api/v1/login", { headers: { "cf-connecting-ip": `test-${crypto.randomUUID()}` } });
  for (let attempt = 0; attempt < 30; attempt += 1) await limitUnauthenticatedRequest(request, typedEnv, "login", edgeKey);
  await expect(limitUnauthenticatedRequest(request, typedEnv, "login", edgeKey)).rejects.toMatchObject({ status: 429, code: "authentication_rate_limited" } satisfies Partial<HttpError>);

  const currentDevice = await device("login-lock-device");
  const account = await register("login_lock_user", currentDevice);
  const now = Date.now();
  for (let attempt = 1; attempt <= LOGIN_FAILURE_LIMIT; attempt += 1) {
    const state = await recordLoginFailure(typedEnv, account.user_id, now + attempt);
    expect(state.failure_count).toBe(attempt);
  }
  expect(await loginTemporarilyBlocked(typedEnv, account.user_id, now + LOGIN_FAILURE_LIMIT + 1)).toBe(true);
  expect(await env.DB.prepare("SELECT count(*) AS count FROM login_failure_state").first()).toEqual({ count: 1 });

  const locked = await SELF.fetch("https://edgechat.test/api/v1/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: account.user_id, password: "correct-horse-battery", device: currentDevice.body }),
  });
  expect(locked.status).toBe(401);
  expect(await locked.json()).toMatchObject({ code: "invalid_credentials" });
  await clearLoginFailures(typedEnv, account.user_id);
  expect((await loginDevice(account.user_id, currentDevice, account.device_credential)).user_id).toBe(account.user_id);

  await recordLoginFailure(typedEnv, account.user_id, now);
  expect(await cleanupLoginFailureState(typedEnv, now + 25 * 60 * 60_000)).toBe(1);
  expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
});

it("lets the operator inspect and idempotently clear login locks with a D1-only audit", async () => {
  const typedEnv = env as unknown as Env;
  const currentDevice = await device("operator-unlock-device");
  const account = await register("operator_unlock_user", currentDevice);
  const now = Date.now();
  for (let attempt = 0; attempt < LOGIN_FAILURE_LIMIT; attempt += 1) await recordLoginFailure(typedEnv, account.user_id, now + attempt);

  expect((await SELF.fetch("https://edgechat.test/api/v1/operator/login-locks", { headers: { authorization: `Bearer ${account.access_token}` } })).status).toBe(401);
  const operatorHeaders = { authorization: "Bearer operator-test-token-with-at-least-32-bytes" };
  const listed = await SELF.fetch("https://edgechat.test/api/v1/operator/login-locks?status=active&limit=1", { headers: operatorHeaders });
  expect(listed.status, await listed.clone().text()).toBe(200);
  expect(await listed.json()).toMatchObject({
    totals: { active: 1 },
    locks: [{ user_id: account.user_id, failure_count: LOGIN_FAILURE_LIMIT, active: true }],
  });
  expect((await SELF.fetch("https://edgechat.test/api/v1/operator/login-locks?status=expired", { headers: operatorHeaders })).status).toBe(400);

  const endpoint = `https://edgechat.test/api/v1/operator/users/${encodeURIComponent(account.user_id)}/login-unlock`;
  const unlocked = await SELF.fetch(endpoint, {
    method: "POST", headers: { ...operatorHeaders, "content-type": "application/json" }, body: JSON.stringify({ note: "verified owner" }),
  });
  expect(unlocked.status, await unlocked.clone().text()).toBe(200);
  expect(await unlocked.json()).toMatchObject({ user_id: account.user_id, unlocked: true, action: { previous_failure_count: LOGIN_FAILURE_LIMIT, note: "verified owner" } });
  expect(await env.DB.prepare("SELECT count(*) AS count FROM login_failure_state WHERE user_id = ?").bind(account.user_id).first()).toEqual({ count: 0 });
  expect(await env.DB.prepare("SELECT count(*) AS count FROM operator_login_unlock_actions WHERE user_id = ?").bind(account.user_id).first()).toEqual({ count: 1 });
  expect((await loginDevice(account.user_id, currentDevice, account.device_credential)).user_id).toBe(account.user_id);

  const repeated = await SELF.fetch(endpoint, { method: "POST", headers: { ...operatorHeaders, "content-type": "application/json" }, body: "{}" });
  expect(await repeated.json()).toEqual({ user_id: account.user_id, unlocked: false, action: null });
  expect(await env.DB.prepare("SELECT count(*) AS count FROM operator_login_unlock_actions WHERE user_id = ?").bind(account.user_id).first()).toEqual({ count: 1 });
  expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
});

it("reports D1-ledger readiness and stale background work without touching R2", async () => {
  const account = await register("readiness_owner", await device("readiness-device"));
  const operatorHeaders = { authorization: "Bearer operator-test-token-with-at-least-32-bytes" };
  expect((await SELF.fetch("https://edgechat.test/api/v1/operator/readiness", { headers: { authorization: `Bearer ${account.access_token}` } })).status).toBe(401);

  const healthy = await SELF.fetch("https://edgechat.test/api/v1/operator/readiness", { headers: operatorHeaders });
  expect(healthy.status, await healthy.clone().text()).toBe(200);
  expect(await healthy.json()).toMatchObject({
    status: "healthy", degraded_reasons: [], storage_source: "d1_ledger",
    object_store: { provider: "r2", probed: false, operation_logging: false },
    inventory: { active_users: 1, active_devices: 1, rooms: 0, ledger_bytes: 0, ledger_objects: 0 },
    queues: { pending_writes: { count: 0, oldest_age_ms: null } },
  });

  await env.DB.prepare(`INSERT INTO pending_r2_writes
    (object_key, owner_user_id, kind, expected_bytes, created_at, attempts, last_error)
    VALUES (?, ?, 'attachment', 64, ?, 0, NULL)`)
    .bind(`attachments/readiness-${crypto.randomUUID()}`, account.user_id, Date.now() - 31 * 60_000).run();
  const degraded = await SELF.fetch("https://edgechat.test/api/v1/operator/readiness", { headers: operatorHeaders });
  expect(await degraded.json()).toMatchObject({
    status: "degraded", degraded_reasons: ["stale_r2_write_intents"], storage_source: "d1_ledger",
    queues: { pending_writes: { count: 1 } },
    slo_ms: { write_intent: 30 * 60_000, background_work: 24 * 60 * 60_000, pending_appeal: 7 * 24 * 60 * 60_000 },
  });
  expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
});

it("accepts privacy-preserving account appeals and lets an operator resolve a verified login lock without R2", async () => {
  const typedEnv = env as unknown as Env;
  const currentDevice = await device("appeal-device");
  const account = await register("appeal_owner", currentDevice);
  const now = Date.now();
  for (let attempt = 0; attempt < LOGIN_FAILURE_LIMIT; attempt += 1) await recordLoginFailure(typedEnv, account.user_id, now + attempt);

  const submit = (userId: string, password: string) => SELF.fetch("https://edgechat.test/api/v1/appeals", {
    method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": `appeal-${crypto.randomUUID()}` },
    body: JSON.stringify({ user_id: userId, password, category: "login_locked" }),
  });
  const fakeResponse = await submit("missing_appeal_user", "incorrect-password");
  const fake = await fakeResponse.json() as { receipt: string; status: string; expires_at: number };
  expect(fakeResponse.status).toBe(202);
  expect(fake).toMatchObject({ status: "pending" });
  expect(await env.DB.prepare("SELECT count(*) AS count FROM account_appeals").first()).toEqual({ count: 0 });
  expect(await (await SELF.fetch(`https://edgechat.test/api/v1/appeals/${fake.receipt}`, { headers: { "cf-connecting-ip": `appeal-${crypto.randomUUID()}` } })).json()).toMatchObject({ status: "pending", expires_at: fake.expires_at });

  const realResponse = await submit(account.user_id, "correct-horse-battery");
  const real = await realResponse.json() as { receipt: string; status: string; expires_at: number };
  expect(realResponse.status).toBe(202);
  expect(Object.keys(real).sort()).toEqual(Object.keys(fake).sort());
  const stored = await env.DB.prepare("SELECT appeal_id, user_id, category, status, receipt_hash FROM account_appeals").first<Record<string, unknown>>();
  expect(stored).toMatchObject({ user_id: account.user_id, category: "login_locked", status: "pending" });
  expect(stored?.receipt_hash).not.toBe(real.receipt);
  expect(JSON.stringify(stored)).not.toContain("correct-horse-battery");

  const operatorHeaders = { authorization: "Bearer operator-test-token-with-at-least-32-bytes" };
  expect((await SELF.fetch("https://edgechat.test/api/v1/operator/appeals", { headers: { authorization: `Bearer ${account.access_token}` } })).status).toBe(401);
  const listed = await SELF.fetch("https://edgechat.test/api/v1/operator/appeals?status=pending&limit=10", { headers: operatorHeaders });
  expect(await listed.json()).toMatchObject({ totals: { pending: 1 }, appeals: [{ user_id: account.user_id, category: "login_locked", status: "pending" }] });
  const appealId = String(stored?.appeal_id);
  const resolved = await SELF.fetch(`https://edgechat.test/api/v1/operator/appeals/${appealId}`, {
    method: "PUT", headers: { ...operatorHeaders, "content-type": "application/json" },
    body: JSON.stringify({ resolution: "approved", unlock_login: true, note: "password ownership verified by intake" }),
  });
  expect(resolved.status, await resolved.clone().text()).toBe(200);
  expect(await resolved.json()).toMatchObject({ appeal: { status: "approved" }, action: { resolution: "approved", login_unlocked: true } });
  expect(await env.DB.prepare("SELECT count(*) AS count FROM login_failure_state WHERE user_id = ?").bind(account.user_id).first()).toEqual({ count: 0 });
  expect(await env.DB.prepare("SELECT count(*) AS count FROM operator_appeal_actions WHERE appeal_id = ?").bind(appealId).first()).toEqual({ count: 1 });
  expect(await (await SELF.fetch(`https://edgechat.test/api/v1/appeals/${real.receipt}`, { headers: { "cf-connecting-ip": `appeal-${crypto.randomUUID()}` } })).json()).toMatchObject({ status: "approved" });

  expect(await cleanupAccountAppeals(typedEnv, Date.now() + 31 * 24 * 60 * 60_000)).toBe(1);
  expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
});

async function device(id: string) {
  const [signing, encryption] = await Promise.all([
    crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]),
    crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]),
  ]);
  return {
    id, signing,
    body: {
      device_id: id, display_name: id,
      signing_key: JSON.stringify(await crypto.subtle.exportKey("jwk", signing.publicKey)),
      encryption_key: JSON.stringify(await crypto.subtle.exportKey("jwk", encryption.publicKey)),
      mls_key_packages: ["A".repeat(120)],
    },
  };
}

async function register(localpart: string, currentDevice: Awaited<ReturnType<typeof device>>) {
  const response = await SELF.fetch("https://edgechat.test/api/v1/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ localpart, password: "correct-horse-battery", device: currentDevice.body }),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  const result = await response.json() as { access_token: string; user_id: UserId; device_id: string; device_credential: string; display_name: string };
  expect(result.display_name).toBe(localpart);
  expect(result.device_credential).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return result;
}

async function registerOpaque(displayName: string, currentDevice: Awaited<ReturnType<typeof device>>) {
  const accountCredential = b64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const deviceCredential = b64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const response = await SELF.fetch("https://edgechat.test/api/v1/register/opaque", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ display_name: displayName, account_credential: accountCredential,
      device: { ...currentDevice.body, device_credential: deviceCredential } }),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return response.json() as Promise<{ access_token: string; user_id: UserId; device_id: string; device_credential: string; account_credential: string; account_mode: "opaque"; display_name: string }>;
}

it("preserves identity through a namespace cutover and rollback", async () => {
  const name = `domain_${crypto.randomUUID().slice(0, 8)}`;
  const existingDevice = await device(crypto.randomUUID());
  const existing = await register(name, existingDevice);
  const moved = { ...env, SERVER_NAME: "new.example", SERVER_NAME_ALIAS: "localhost" } as unknown as Env;
  const rollback = { ...moved, SERVER_NAME: "localhost", SERVER_NAME_ALIAS: "new.example" };
  const alias = `@${name}:new.example`;
  async function call(config: Env, path: string, payload?: unknown) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request("https://edgechat.test/api/v1/" + path, {
      method: payload ? "POST" : "GET", headers: { authorization: `Bearer ${existing.access_token}`, "content-type": "application/json" },
      body: payload ? JSON.stringify(payload) : undefined,
    }) as Parameters<typeof worker.fetch>[0], config, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }
  const roomId = `!${crypto.randomUUID()}:localhost` as RoomId;
  const created = await call(rollback, "rooms", { room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome",
    mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] });
  expect(created.status).toBe(201);
  const unsigned: Omit<ClientEvent, "signature"> = { event_id: eventId("localhost"), room_id: roomId, sender: existing.user_id,
    device_id: existing.device_id, type: "message.text", created_at: Date.now(), ciphertext: "queued-ciphertext", metadata: { mls_epoch: 1 } };
  const signed = { ...unsigned, signature: b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, existingDevice.signing.privateKey, canonicalEventBytes(unsigned))) };
  const events = "rooms/" + encodeURIComponent(roomId) + "/events";
  const accepted = await call(moved, events, signed);
  expect(accepted.ok, await accepted.clone().text()).toBe(true);
  const retry = await call(rollback, events, signed);
  expect(retry.ok, await retry.clone().text()).toBe(true);
  const firstEvent = (await accepted.json() as { event: RoomEvent }).event;
  expect(firstEvent.seq).toBeGreaterThan(0);
  expect(await retry.json()).toMatchObject({ event: { event_id: signed.event_id, seq: firstEvent.seq } });
  for (const user_id of [alias, existing.user_id, name]) {
    const reply = await call(moved, "login", { user_id, password: "correct-horse-battery",
      device: { ...existingDevice.body, device_credential: existing.device_credential } });
    expect(await reply.json()).toMatchObject({ user_id: existing.user_id, server_name: "new.example" });
  }
  const freshDevice = await device(crypto.randomUUID());
  const payload = { localpart: name, password: "correct-horse-battery", device: freshDevice.body };
  expect((await call(moved, "register", payload)).status).toBe(409);
  const fresh = await call(moved, "register", { ...payload, localpart: name + "b" });
  expect(await fresh.json()).toMatchObject({ user_id: `@${name}b:new.example` });
  for (const config of [moved, rollback]) {
    for (const suffix of ["localhost", "new.example"]) {
      const target = `@${name}b:${suffix}`;
      expect(await (await call(config, "users?q=" + encodeURIComponent(target))).json()).toMatchObject({ users: [{ user_id: `@${name}b:new.example` }] });
    }
    expect(await (await call(config, "me")).json()).toMatchObject({ user_id: existing.user_id });
    expect((await call(config, "users/" + encodeURIComponent(`@${name}:foreign.example`) + "/devices")).status).toBe(400);
  }
});

it("requires hashed operator-issued invitations and consumes a single-use code atomically", async () => {
  const invitedEnv = { ...(env as unknown as Env), REGISTRATION_MODE: "invite" } satisfies Env;
  const fetchInvited = async (path: string, init?: RequestInit) => {
    const context = createExecutionContext();
    const response = await worker.fetch(new Request(`https://edgechat.test${path}`, init) as Parameters<typeof worker.fetch>[0], invitedEnv, context);
    await waitOnExecutionContext(context);
    return response;
  };
  expect(await fetchInvited("/api/v1/registration").then((response) => response.json())).toEqual({ mode: "invite" });

  const created = await fetchInvited("/api/v1/operator/invites", {
    method: "POST", headers: { authorization: "Bearer operator-test-token-with-at-least-32-bytes", "content-type": "application/json" },
    body: JSON.stringify({ label: "single use", max_uses: 1, expires_at: Date.now() + 60_000 }),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const invitation = await created.json() as { invite_id: string; code: string };
  expect(invitation.code).toMatch(/^ec_[A-Za-z0-9_-]{43}$/);
  const stored = await env.DB.prepare("SELECT token_hash FROM registration_invites WHERE invite_id = ?").bind(invitation.invite_id).first<{ token_hash: string }>();
  expect(stored?.token_hash).not.toBe(invitation.code);

  const payload = async (name: string) => {
    const currentDevice = await device(`invited-${name}-${crypto.randomUUID()}`);
    return {
      display_name: name, invite_code: invitation.code,
      account_credential: b64url(crypto.getRandomValues(new Uint8Array(32)).buffer),
      device: { ...currentDevice.body, device_credential: b64url(crypto.getRandomValues(new Uint8Array(32)).buffer) },
    };
  };
  const [alicePayload, bobPayload] = await Promise.all([payload("Alice"), payload("Bob")]);
  const missing = await fetchInvited("/api/v1/register/opaque", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...alicePayload, invite_code: undefined }),
  });
  expect(missing.status).toBe(403);
  expect(await missing.json()).toMatchObject({ code: "invalid_invite" });
  const [alice, bob] = await Promise.all([
    fetchInvited("/api/v1/register/opaque", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(alicePayload) }),
    fetchInvited("/api/v1/register/opaque", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(bobPayload) }),
  ]);
  expect([alice.status, bob.status].sort()).toEqual([201, 403]);
  const failed = alice.status === 403 ? alice : bob;
  expect(await failed.json()).toMatchObject({ code: "invalid_invite" });
  expect(await env.DB.prepare("SELECT use_count FROM registration_invites WHERE invite_id = ?").bind(invitation.invite_id).first()).toEqual({ use_count: 1 });
  expect(await env.DB.prepare("SELECT count(*) AS count FROM registration_invite_uses WHERE invite_id = ?").bind(invitation.invite_id).first()).toEqual({ count: 1 });

  const successfulPayload = alice.status === 201 ? alicePayload : bobPayload;
  const replay = await fetchInvited("/api/v1/register/opaque", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(successfulPayload) });
  expect(replay.status, await replay.clone().text()).toBe(200);

  const revoked = await fetchInvited(`/api/v1/operator/invites/${invitation.invite_id}`, {
    method: "DELETE", headers: { authorization: "Bearer operator-test-token-with-at-least-32-bytes" },
  });
  expect(revoked.status).toBe(200);
});

it("replays opaque registration after a lost response without creating another account", async () => {
  const r2Before = (await env.ARCHIVE.list()).objects.length;
  const currentDevice = await device(`opaque-register-retry-${crypto.randomUUID()}`);
  const accountCredential = b64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const deviceCredential = b64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const payload = { display_name: "Retry owner", account_credential: accountCredential,
    device: { ...currentDevice.body, device_credential: deviceCredential } };

  const first = await SELF.fetch("https://edgechat.test/api/v1/register/opaque", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  expect(first.status, await first.clone().text()).toBe(201);
  const created = await first.json() as { user_id: string; access_token: string; account_credential: string; device_credential: string };
  const replay = await SELF.fetch("https://edgechat.test/api/v1/register/opaque", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  expect(replay.status, await replay.clone().text()).toBe(200);
  const recovered = await replay.json() as typeof created;
  expect(recovered).toMatchObject({ user_id: created.user_id, account_credential: accountCredential, device_credential: deviceCredential });
  expect(recovered.access_token).not.toBe(created.access_token);
  expect(await env.DB.prepare("SELECT count(*) AS count FROM users WHERE user_id = ?").bind(created.user_id).first()).toEqual({ count: 1 });
  expect(await env.DB.prepare("SELECT count(*) AS count FROM devices WHERE user_id = ?").bind(created.user_id).first()).toEqual({ count: 1 });

  for (const conflicting of [
    { ...payload, account_credential: b64url(crypto.getRandomValues(new Uint8Array(32)).buffer) },
    { ...payload, device: { ...payload.device, device_credential: b64url(crypto.getRandomValues(new Uint8Array(32)).buffer) } },
  ]) {
    const response = await SELF.fetch("https://edgechat.test/api/v1/register/opaque", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(conflicting),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "already_exists" });
  }
  expect((await env.ARCHIVE.list()).objects.length).toBe(r2Before);
});

it("creates an opaque account from a nickname and persists only credential hashes in D1", async () => {
  const r2Before = (await env.ARCHIVE.list()).objects.length;
  const currentDevice = await device(`opaque-register-${crypto.randomUUID()}`);
  const account = await registerOpaque("Alice", currentDevice);
  expect(account).toMatchObject({ device_id: currentDevice.id, account_mode: "opaque", display_name: "Alice" });
  expect(account.user_id).toMatch(/^@u_[a-z0-9_-]{20,}:localhost$/);
  expect(account.account_credential).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(account.device_credential).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const stored = await env.DB.prepare("SELECT localpart, display_name, account_mode, password_hash, password_salt FROM users WHERE user_id = ?")
    .bind(account.user_id).first<{ localpart: string; display_name: string; account_mode: string; password_hash: string; password_salt: string }>();
  expect(stored).toMatchObject({ display_name: "Alice", account_mode: "opaque" });
  expect(stored?.localpart).toBe(account.user_id.slice(1, account.user_id.indexOf(":")));
  expect(stored?.password_hash).not.toContain(account.account_credential);
  expect(stored?.password_salt).not.toContain(account.account_credential);
  const login = await SELF.fetch("https://edgechat.test/api/v1/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: account.user_id, password: account.account_credential, device: { ...currentDevice.body, device_credential: account.device_credential } }),
  });
  expect(login.status, await login.clone().text()).toBe(200);
  expect((await login.json() as Record<string, unknown>)).not.toHaveProperty("account_credential");
  const passwordChange = await SELF.fetch("https://edgechat.test/api/v1/account/password", {
    method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({ current_password: account.account_credential, new_password: "replacement-password-value", logout_other_devices: true }),
  });
  expect(passwordChange.status).toBe(409);
  expect(await passwordChange.json()).toMatchObject({ code: "password_change_not_supported" });
  expect((await env.ARCHIVE.list()).objects.length).toBe(r2Before);
});

it("binds passkey approvals to the pending device link and rejects unsigned approval", async () => {
  const account = await registerOpaque("Pairing", await device(crypto.randomUUID()));
  const headers = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };
  await env.DB.prepare("INSERT INTO passkeys (credential_id,user_id,display_name,public_key,counter,transports,device_type,backed_up,created_at) VALUES (?,?,?,X'00',0,'[]','singleDevice',0,?)")
    .bind("pairing-test-key", account.user_id, "Test", Date.now()).run();
  async function createLink() {
    const target = await device(crypto.randomUUID());
    const reply = await SELF.fetch("https://edgechat.test/api/v1/device-links", { method: "POST", headers,
      body: JSON.stringify({ ...target.body, mls_key_packages: ["L".repeat(120)] }) });
    expect(reply.status).toBe(201);
    const { link_id } = await reply.json() as { link_id: string };
    return `https://edgechat.test/api/v1/device-links/${link_id}`;
  }
  const first = await createLink();
  const other = await createLink();
  expect((await SELF.fetch(first, { method: "POST", headers })).status).toBe(409);
  expect((await SELF.fetch(first + "/passkey/options", { method: "POST", headers })).status).toBe(200);
  const signed = { method: "POST", headers, body: JSON.stringify({ response: { id: "pairing-test-key" } }) };
  const mismatch = await SELF.fetch(other + "/passkey", signed);
  expect(await mismatch.json()).toMatchObject({ code: "invalid_passkey_challenge" });
  const invalid = await SELF.fetch(first + "/passkey", signed);
  expect(await invalid.json()).toMatchObject({ code: "invalid_passkey_response" });
  const replay = await SELF.fetch(first + "/passkey", signed);
  expect(await replay.json()).toMatchObject({ code: "invalid_passkey_challenge" });
});

it("requires a target-device envelope before an opaque account can claim a linked device", async () => {
  const r2Before = (await env.ARCHIVE.list()).objects.length;
  const source = await device(`opaque-link-source-${crypto.randomUUID()}`);
  const target = await device(`opaque-link-target-${crypto.randomUUID()}`);
  const account = await registerOpaque("Linked profile", source);
  const initiated = await SELF.fetch("https://edgechat.test/api/v1/device-links", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...target.body, mls_key_packages: ["L".repeat(120)] }),
  });
  expect(initiated.status, await initiated.clone().text()).toBe(201);
  const link = await initiated.json() as { link_id: string; secret: string; pairing_code: string; pairing_code_expires_at: number };
  const sourceHeaders = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };
  expect(link.pairing_code).toMatch(/^[2-9A-HJ-NP-Z]{8}$/);
  const shortCodeUrl = `https://edgechat.test/api/v1/device-links/code/${link.pairing_code}`;
  expect((await SELF.fetch(shortCodeUrl)).status).toBe(401);
  expect(await (await SELF.fetch(shortCodeUrl, { headers: sourceHeaders })).json()).toMatchObject({ link_id: link.link_id, status: "pending" });
  await env.DB.prepare("UPDATE device_links SET created_at=? WHERE link_id=?").bind(Date.now() - 6 * 60_000, link.link_id).run();
  expect((await SELF.fetch(shortCodeUrl, { headers: sourceHeaders })).status).toBe(404);
  await env.DB.prepare("UPDATE device_links SET created_at=? WHERE link_id=?").bind(link.pairing_code_expires_at - 5 * 60_000, link.link_id).run();
  const approved = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}`, { method: "POST", headers: sourceHeaders });
  expect(await approved.json()).toMatchObject({ status: "complete", required_packages: 0 });
  expect((await SELF.fetch(shortCodeUrl, { headers: sourceHeaders })).status).toBe(404);
  const preview = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}`, { headers: sourceHeaders });
  expect(await preview.json()).toMatchObject({ account_mode: "opaque", account_credential_ready: false });

  const accessToken = "T".repeat(43); const deviceCredential = "D".repeat(43);
  const [accessTokenHash, deviceCredentialHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(accessToken)).then(b64url),
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(deviceCredential)).then(b64url),
  ]);
  const transcript = new TextEncoder().encode(JSON.stringify({ version: 2, link_id: link.link_id, device_id: target.id,
    access_token_hash: accessTokenHash, device_credential_hash: deviceCredentialHash }));
  const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, target.signing.privateKey, transcript));
  const claim = () => SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/claim`, {
    method: "POST", headers: { "x-device-link-secret": link.secret, "content-type": "application/json" },
    body: JSON.stringify({ access_token: accessToken, device_credential: deviceCredential, signature }),
  });
  const premature = await claim();
  expect(premature.status).toBe(409);
  expect(await premature.json()).toMatchObject({ code: "account_credential_not_ready" });

  const envelope = "A".repeat(128);
  const uploaded = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/account-credential`, {
    method: "PUT", headers: sourceHeaders, body: JSON.stringify({ envelope }),
  });
  expect(uploaded.status, await uploaded.clone().text()).toBe(201);
  expect(await uploaded.json()).toEqual({ ready: true, source_device_id: source.id });
  const status = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/status`, { headers: { "x-device-link-secret": link.secret } });
  expect(await status.json()).toMatchObject({ account_mode: "opaque", account_credential_ready: true,
    account_credential: { envelope, source_device_id: source.id } });
  const bypass = await SELF.fetch("https://edgechat.test/api/v1/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: account.user_id, password: account.account_credential, device: target.body }),
  });
  expect(bypass.status).toBe(403);
  expect(await bypass.json()).toMatchObject({ code: "device_link_claim_required" });
  expect((await claim()).status).toBe(200);
  expect(await env.DB.prepare("SELECT device_credential_hash FROM devices WHERE device_id = ?").bind(target.id).first())
    .toEqual({ device_credential_hash: deviceCredentialHash });
  const otherDeviceCredential = "E".repeat(43);
  const otherDeviceCredentialHash = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(otherDeviceCredential)));
  const conflictingTranscript = new TextEncoder().encode(JSON.stringify({ version: 2, link_id: link.link_id, device_id: target.id,
    access_token_hash: accessTokenHash, device_credential_hash: otherDeviceCredentialHash }));
  const conflictingSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, target.signing.privateKey, conflictingTranscript));
  const conflictingReplay = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/claim`, {
    method: "POST", headers: { "x-device-link-secret": link.secret, "content-type": "application/json" },
    body: JSON.stringify({ access_token: accessToken, device_credential: otherDeviceCredential, signature: conflictingSignature }),
  });
  expect(conflictingReplay.status).toBe(409);
  expect(await conflictingReplay.json()).toMatchObject({ code: "device_link_claimed" });
  expect((await claim()).status).toBe(200);
  const challenge = await requestDeviceSessionChallenge(target.id, deviceCredential);
  expect((await claimDeviceSession(target, deviceCredential, challenge)).status).toBe(200);

  const revoked = await SELF.fetch(`https://edgechat.test/api/v1/devices/${target.id}/revocations`, { method: "POST", headers: sourceHeaders });
  expect(revoked.status, await revoked.clone().text()).toBe(201);
  expect(await revoked.json()).toMatchObject({ target_device_id: target.id, status: "complete", rooms: [] });
  const rejectedOldDevice = await SELF.fetch("https://edgechat.test/api/v1/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: account.user_id, password: account.account_credential,
      device: { ...target.body, device_credential: deviceCredential } }),
  });
  expect(rejectedOldDevice.status).toBe(403);
  expect(await rejectedOldDevice.json()).toMatchObject({ code: "device_rejected" });
  const unlinked = await device(`opaque-unlinked-${crypto.randomUUID()}`);
  const rejectedFreshDevice = await SELF.fetch("https://edgechat.test/api/v1/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: account.user_id, password: account.account_credential, device: unlinked.body }),
  });
  expect(rejectedFreshDevice.status).toBe(403);
  expect(await rejectedFreshDevice.json()).toMatchObject({ code: "device_link_required" });
  expect((await env.ARCHIVE.list()).objects.length).toBe(r2Before);
});

it("hard-expires an unclaimed device link, revokes its zero-room device, and deletes temporary sharded history", async () => {
  const r2Before = (await env.ARCHIVE.list()).objects.length;
  const source = await device(`expired-link-source-${crypto.randomUUID()}`);
  const target = await device(`expired-link-target-${crypto.randomUUID()}`);
  const account = await registerOpaque("Expiring link", source);
  const initiated = await SELF.fetch("https://edgechat.test/api/v1/device-links", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...target.body, mls_key_packages: ["X".repeat(120)] }),
  });
  const link = await initiated.json() as { link_id: string; secret: string };
  const sourceHeaders = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };
  const approved = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}`, { method: "POST", headers: sourceHeaders });
  expect(await approved.json()).toMatchObject({ status: "complete" });
  expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/account-credential`, {
    method: "PUT", headers: sourceHeaders, body: JSON.stringify({ envelope: "E".repeat(128) }),
  })).status).toBe(201);
  const history = new Uint8Array([9, 8, 7, 6]);
  const manifest = { transfer_id: "expired_transfer_123456", plaintext_bytes: 4, shard_plaintext_bytes: 1024 * 1024, shard_count: 1 };
  expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/manifest`, {
    method: "PUT", headers: sourceHeaders, body: JSON.stringify(manifest),
  })).status).toBe(201);
  expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/0`, {
    method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/vnd.edgechat.device-history-shard",
      "x-content-sha256": await ciphertextDigest(history) }, body: history,
  })).status).toBe(201);
  expect((await env.ARCHIVE.list()).objects.length).toBe(r2Before + 1);

  await env.DB.prepare("UPDATE device_links SET expires_at = ? WHERE link_id = ?").bind(Date.now() - 1, link.link_id).run();
  const expired = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/status`, {
    headers: { "x-device-link-secret": link.secret },
  });
  expect(expired.status).toBe(410);
  expect(await expired.json()).toMatchObject({ code: "device_link_expired" });
  const claim = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/claim`, {
    method: "POST", headers: { "x-device-link-secret": link.secret, "content-type": "application/json" }, body: "{}",
  });
  expect(claim.status).toBe(410);
  expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/0`, {
    method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/vnd.edgechat.device-history-shard",
      "x-content-sha256": await ciphertextDigest(history) }, body: history,
  })).status).toBe(404);
  expect(await env.DB.prepare("SELECT status FROM device_links WHERE link_id = ?").bind(link.link_id).first()).toEqual({ status: "cancelled" });
  expect((await env.DB.prepare("SELECT revoked_at FROM devices WHERE device_id = ?").bind(target.id).first<{ revoked_at: number | null }>())?.revoked_at).not.toBeNull();
  expect(await env.DB.prepare("SELECT status FROM device_revocations WHERE target_device_id = ?").bind(target.id).first()).toEqual({ status: "complete" });
  expect((await env.ARCHIVE.list()).objects.length).toBe(r2Before);
  const usage = await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${account.access_token}` } });
  expect(await usage.json()).toMatchObject({ archive_bytes: 0, archive_objects: 0 });
});

it("lets the target withdraw an unapproved device-link capability without object storage", async () => {
  const r2Before = (await env.ARCHIVE.list()).objects.length;
  const target = await device(`cancel-pending-${crypto.randomUUID()}`);
  const initiated = await SELF.fetch("https://edgechat.test/api/v1/device-links", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...target.body, mls_key_packages: ["C".repeat(120)] }),
  });
  const link = await initiated.json() as { link_id: string; secret: string };
  const cancel = () => SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/cancel`, {
    method: "DELETE", headers: { "x-device-link-secret": link.secret },
  });
  expect((await cancel()).status).toBe(204);
  expect((await cancel()).status).toBe(204);
  const status = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/status`, {
    headers: { "x-device-link-secret": link.secret },
  });
  expect(await status.json()).toMatchObject({ status: "cancelled" });
  const claim = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/claim`, {
    method: "POST", headers: { "x-device-link-secret": link.secret, "content-type": "application/json" }, body: "{}",
  });
  expect(claim.status).toBe(410);
  expect(await claim.json()).toMatchObject({ code: "device_link_cancelled" });
  expect((await env.ARCHIVE.list()).objects.length).toBe(r2Before);
});

it("lets an authenticated approval device cancel when the approval request never reached the server", async () => {
  const source = await device(`cancel-pre-src-${crypto.randomUUID()}`);
  const target = await device(`cancel-pre-dst-${crypto.randomUUID()}`);
  const account = await register(`cancel_pre_${crypto.randomUUID().slice(0, 8)}`, source);
  const initiated = await SELF.fetch("https://edgechat.test/api/v1/device-links", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(target.body),
  });
  const link = await initiated.json() as { link_id: string; secret: string };
  const cancelled = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}`, {
    method: "DELETE", headers: { authorization: `Bearer ${account.access_token}` },
  });
  expect(cancelled.status).toBe(204);
  const status = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/status`, {
    headers: { "x-device-link-secret": link.secret },
  });
  expect(await status.json()).toMatchObject({ status: "cancelled" });
});

it("lets the account cancel an added unclaimed device and stages MLS removal with exact R2 cleanup", async () => {
  const r2Before = (await env.ARCHIVE.list()).objects.length;
  const source = await device(`cancel-added-source-${crypto.randomUUID()}`);
  const target = await device(`cancel-added-target-${crypto.randomUUID()}`);
  const account = await register(`cancel_added_${crypto.randomUUID().slice(0, 8)}`, source);
  const roomId = `!cancel-added-${crypto.randomUUID()}:localhost` as RoomId;
  expect((await SELF.fetch("https://edgechat.test/api/v1/rooms", {
    method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }),
  })).status).toBe(201);
  const initiated = await SELF.fetch("https://edgechat.test/api/v1/device-links", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...target.body, mls_key_packages: ["Z".repeat(120)] }),
  });
  const link = await initiated.json() as { link_id: string; secret: string };
  const authHeaders = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };
  expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}`, { method: "POST", headers: authHeaders })).status).toBe(200);
  const unsigned: Omit<ClientEvent, "signature"> = {
    event_id: eventId(), room_id: roomId, sender: account.user_id, device_id: account.device_id,
    type: "control.device.add", created_at: Date.now(), ciphertext: "cancelled-device-add",
    metadata: { mls_epoch: 2, target_device_id: target.id, link_id: link.link_id },
  };
  const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, source.signing.privateKey, canonicalEventBytes(unsigned)));
  expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/rooms/${encodeURIComponent(roomId)}`, {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ event: { ...unsigned, signature }, encrypted_state: JSON.stringify({ version: 1, welcome: "cancel-welcome", ratchet_tree: "cancel-tree" }) }),
  })).status).toBe(200);
  const transferManifest = { transfer_id: "cancel_transfer_123456", plaintext_bytes: 4, shard_plaintext_bytes: 1024 * 1024, shard_count: 1 };
  expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/manifest`, {
    method: "PUT", headers: authHeaders, body: JSON.stringify(transferManifest),
  })).status).toBe(201);
  const transferShard = new Uint8Array([1, 3, 5, 7]);
  expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/0`, {
    method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/vnd.edgechat.device-history-shard",
      "x-content-sha256": await ciphertextDigest(transferShard) }, body: transferShard,
  })).status).toBe(201);
  expect((await env.ARCHIVE.list()).objects.length).toBe(r2Before + 1);

  const cancel = () => SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}`, { method: "DELETE", headers: authHeaders });
  expect((await cancel()).status).toBe(204);
  expect((await cancel()).status).toBe(204);
  expect(await env.DB.prepare("SELECT status FROM device_links WHERE link_id = ?").bind(link.link_id).first()).toEqual({ status: "cancelled" });
  const revocation = await env.DB.prepare("SELECT revocation_id, status FROM device_revocations WHERE target_device_id = ?").bind(target.id)
    .first<{ revocation_id: string; status: string }>();
  expect(revocation).toMatchObject({ status: "pending" });
  expect(await env.DB.prepare("SELECT room_id, expected_epoch, status FROM device_revocation_rooms WHERE revocation_id = ?").bind(revocation!.revocation_id).first())
    .toEqual({ room_id: roomId, expected_epoch: 3, status: "pending" });
  expect(await env.DB.prepare("SELECT payload FROM sync_log WHERE recipient_user_id = ? AND kind = 'device.event' ORDER BY cursor DESC LIMIT 1").bind(account.user_id).first())
    .toEqual({ payload: JSON.stringify({ type: "device.link.cancelled", device_id: target.id, revocation_id: revocation!.revocation_id }) });
  expect((await env.ARCHIVE.list()).objects.length).toBe(r2Before);
  const status = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/status`, {
    headers: { "x-device-link-secret": link.secret },
  });
  expect(await status.json()).toMatchObject({ status: "cancelled" });
  const claim = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/claim`, {
    method: "POST", headers: { "x-device-link-secret": link.secret, "content-type": "application/json" }, body: "{}",
  });
  expect(claim.status).toBe(410);
  expect(await claim.json()).toMatchObject({ code: "device_link_cancelled" });
});

it("heals a device Add that lands after cancellation already finalized a zero-room revocation", async () => {
  const source = await device(`cancel-race-source-${crypto.randomUUID()}`);
  const target = await device(`cancel-race-target-${crypto.randomUUID()}`);
  const account = await register(`cancel_race_${crypto.randomUUID().slice(0, 8)}`, source);
  const roomId = `!cancel-race-${crypto.randomUUID()}:localhost` as RoomId;
  expect((await SELF.fetch("https://edgechat.test/api/v1/rooms", {
    method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }),
  })).status).toBe(201);
  const initiated = await SELF.fetch("https://edgechat.test/api/v1/device-links", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...target.body, mls_key_packages: ["R".repeat(120)] }),
  });
  const link = await initiated.json() as { link_id: string };
  const authHeaders = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };
  expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}`, { method: "POST", headers: authHeaders })).status).toBe(200);
  const cancel = () => SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}`, { method: "DELETE", headers: authHeaders });
  expect((await cancel()).status).toBe(204);
  expect(await env.DB.prepare("SELECT revoked_at FROM devices WHERE device_id = ?").bind(target.id).first<{ revoked_at: number | null }>())
    .toMatchObject({ revoked_at: expect.any(Number) });

  // Model the narrow interleaving where RoomDO accepted a previously
  // authorized Add immediately before the cancellation became visible.
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("UPDATE rooms SET mls_epoch = 2 WHERE room_id = ?").bind(roomId),
    env.DB.prepare("INSERT INTO room_devices (room_id, device_id, user_id, joined_epoch, joined_seq, removed_epoch, created_at, removed_at) VALUES (?, ?, ?, 2, 1, NULL, ?, NULL)")
      .bind(roomId, target.id, account.user_id, now),
  ]);
  expect((await cancel()).status).toBe(204);
  const repair = await env.DB.prepare("SELECT revocation_id, status FROM device_revocations WHERE target_device_id = ? AND status != 'complete'")
    .bind(target.id).first<{ revocation_id: string; status: string }>();
  expect(repair).toMatchObject({ status: "pending" });
  expect(await env.DB.prepare("SELECT room_id, expected_epoch, status FROM device_revocation_rooms WHERE revocation_id = ?").bind(repair!.revocation_id).first())
    .toEqual({ room_id: roomId, expected_epoch: 3, status: "pending" });
});

it("stages durable MLS removal when an added but unclaimed device link expires", async () => {
  const r2Before = (await env.ARCHIVE.list()).objects.length;
  const source = await device(`expired-room-source-${crypto.randomUUID()}`);
  const target = await device(`expired-room-target-${crypto.randomUUID()}`);
  const account = await register(`expired_room_${crypto.randomUUID().slice(0, 8)}`, source);
  const roomId = `!expired-link-${crypto.randomUUID()}:localhost` as RoomId;
  const room = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
    method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }),
  });
  expect(room.status, await room.clone().text()).toBe(201);
  const initiated = await SELF.fetch("https://edgechat.test/api/v1/device-links", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...target.body, mls_key_packages: ["Y".repeat(120)] }),
  });
  const link = await initiated.json() as { link_id: string; secret: string };
  expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}`, {
    method: "POST", headers: { authorization: `Bearer ${account.access_token}` },
  })).status).toBe(200);
  const unsigned: Omit<ClientEvent, "signature"> = {
    event_id: eventId(), room_id: roomId, sender: account.user_id, device_id: account.device_id,
    type: "control.device.add", created_at: Date.now(), ciphertext: "expired-device-add",
    metadata: { mls_epoch: 2, target_device_id: target.id, link_id: link.link_id },
  };
  const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, source.signing.privateKey, canonicalEventBytes(unsigned)));
  const committed = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/rooms/${encodeURIComponent(roomId)}`, {
    method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({ event: { ...unsigned, signature }, encrypted_state: JSON.stringify({ version: 1, welcome: "expired-welcome", ratchet_tree: "expired-tree" }) }),
  });
  expect(committed.status, await committed.clone().text()).toBe(200);
  await env.DB.prepare("UPDATE device_links SET expires_at = ? WHERE link_id = ?").bind(Date.now() - 1, link.link_id).run();
  expect(await cleanupExpiredDeviceLinks(env)).toBeGreaterThanOrEqual(1);

  expect(await env.DB.prepare("SELECT status FROM device_links WHERE link_id = ?").bind(link.link_id).first()).toEqual({ status: "cancelled" });
  const revocation = await env.DB.prepare("SELECT revocation_id, status FROM device_revocations WHERE target_device_id = ?").bind(target.id)
    .first<{ revocation_id: string; status: string }>();
  expect(revocation).toMatchObject({ status: "pending" });
  expect(await env.DB.prepare("SELECT room_id, expected_epoch, status FROM device_revocation_rooms WHERE revocation_id = ?").bind(revocation!.revocation_id).first())
    .toEqual({ room_id: roomId, expected_epoch: 3, status: "pending" });
  expect(await env.DB.prepare("SELECT payload FROM sync_log WHERE recipient_user_id = ? AND kind = 'device.event' ORDER BY cursor DESC LIMIT 1").bind(account.user_id).first())
    .toEqual({ payload: JSON.stringify({ type: "device.link.expired", device_id: target.id, revocation_id: revocation!.revocation_id }) });
  const claim = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/claim`, {
    method: "POST", headers: { "x-device-link-secret": link.secret, "content-type": "application/json" }, body: "{}",
  });
  expect(claim.status).toBe(410);
  expect((await env.ARCHIVE.list()).objects.length).toBe(r2Before);
});

async function loginDevice(userId: UserId, currentDevice: Awaited<ReturnType<typeof device>>, deviceCredential?: string) {
  const response = await SELF.fetch("https://edgechat.test/api/v1/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      user_id: userId,
      password: "correct-horse-battery",
      device: { ...currentDevice.body, ...(deviceCredential ? { device_credential: deviceCredential } : {}) },
    }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json() as Promise<{ access_token: string; user_id: UserId; device_id: string; device_credential: string }>;
}

async function requestDeviceSessionChallenge(deviceId: string, deviceCredential: string): Promise<DeviceSessionChallenge> {
  const response = await SELF.fetch("https://edgechat.test/api/v1/device-sessions/challenge", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ device_id: deviceId, device_credential: deviceCredential }),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return ((await response.json()) as { challenge: DeviceSessionChallenge }).challenge;
}

async function claimDeviceSession(currentDevice: Awaited<ReturnType<typeof device>>, deviceCredential: string, challenge: DeviceSessionChallenge, signing = currentDevice.signing.privateKey): Promise<Response> {
  const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signing, deviceSessionProofBytes(challenge)));
  return SELF.fetch("https://edgechat.test/api/v1/device-sessions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...challenge, device_credential: deviceCredential, signature }),
  });
}

it("mints a one-time session only for the registered device key and possession credential", async () => {
  const currentDevice = await device(`session-device-${crypto.randomUUID()}`);
  const account = await register(`session_${crypto.randomUUID().slice(0, 8)}`, currentDevice);
  const decoy = await requestDeviceSessionChallenge(currentDevice.id, "x".repeat(43));
  expect(await env.DB.prepare("SELECT challenge_id FROM device_session_challenges WHERE challenge_id = ?").bind(decoy.challenge_id).first()).toBeNull();
  const challenge = await requestDeviceSessionChallenge(currentDevice.id, account.device_credential);
  expect(challenge).toMatchObject({ version: 1, device_id: currentDevice.id, server_name: "localhost" });
  const impostor = await device(`session-impostor-${crypto.randomUUID()}`);
  const invalid = await claimDeviceSession(currentDevice, account.device_credential, challenge, impostor.signing.privateKey);
  expect(invalid.status).toBe(401);
  expect(await invalid.json()).toMatchObject({ code: "invalid_device_proof" });

  const valid = await claimDeviceSession(currentDevice, account.device_credential, challenge);
  expect(valid.status, await valid.clone().text()).toBe(200);
  const session = await valid.json() as { access_token: string; device_id: string };
  expect(session.device_id).toBe(currentDevice.id);
  expect((await SELF.fetch("https://edgechat.test/api/v1/me", { headers: { authorization: `Bearer ${session.access_token}` } })).status).toBe(200);
  expect((await claimDeviceSession(currentDevice, account.device_credential, challenge)).status).toBe(401);
  expect(await env.DB.prepare("SELECT challenge_id FROM device_session_challenges WHERE device_id = ?").bind(currentDevice.id).first()).toBeNull();
  await env.DB.prepare("INSERT INTO device_session_challenges (challenge_id, device_id, challenge_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind("expired-challenge", currentDevice.id, "expired-hash", 1, 2).run();
  expect(await cleanupExpiredDeviceSessionChallenges(env as unknown as Env, 3)).toBe(1);
  expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
});

it("reclaims only expired sessions and unconsumed WebSocket tickets without object storage", async () => {
  const currentDevice = await device(`auth-cleanup-${crypto.randomUUID()}`);
  const account = await register(`auth_cleanup_${crypto.randomUUID().slice(0, 8)}`, currentDevice);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO sessions (token_hash, user_id, device_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind("expired-session", account.user_id, currentDevice.id, 1, 2),
    env.DB.prepare("INSERT INTO ws_tickets (ticket_hash, user_id, device_id, expires_at) VALUES (?, ?, ?, ?)")
      .bind("expired-ticket", account.user_id, currentDevice.id, 2),
    env.DB.prepare("INSERT INTO ws_tickets (ticket_hash, user_id, device_id, expires_at) VALUES (?, ?, ?, ?)")
      .bind("future-ticket", account.user_id, currentDevice.id, 4),
  ]);

  expect(await cleanupExpiredAuthenticationState(env as unknown as Env, 3)).toEqual({ sessions: 1, ws_tickets: 1 });
  expect(await env.DB.prepare("SELECT token_hash FROM sessions WHERE token_hash = ?").bind("expired-session").first()).toBeNull();
  expect((await env.DB.prepare("SELECT ticket_hash FROM ws_tickets ORDER BY ticket_hash").all()).results)
    .toEqual([{ ticket_hash: "future-ticket" }]);
  expect((await SELF.fetch("https://edgechat.test/api/v1/me", { headers: { authorization: `Bearer ${account.access_token}` } })).status).toBe(200);
  expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
});

it("issues password-authorized passkey enrollment challenges without using object storage", async () => {
  const currentDevice = await device(`passkey-device-${crypto.randomUUID()}`);
  const account = await register(`passkey_${crypto.randomUUID().slice(0, 8)}`, currentDevice);
  const headers = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };

  const denied = await SELF.fetch("https://edgechat.test/api/v1/passkeys/registration/options", {
    method: "POST", headers, body: JSON.stringify({ current_password: "wrong-password", display_name: "Laptop" }),
  });
  expect(denied.status).toBe(401);
  expect(await env.DB.prepare("SELECT count(*) AS count FROM passkey_challenges WHERE user_id = ?").bind(account.user_id).first()).toEqual({ count: 0 });

  const response = await SELF.fetch("https://edgechat.test/api/v1/passkeys/registration/options", {
    method: "POST", headers, body: JSON.stringify({ current_password: "correct-horse-battery", display_name: "Laptop" }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const pending = await response.json() as { challenge_id: string; options: { challenge: string; rp: { id: string }; authenticatorSelection: Record<string, unknown>; pubKeyCredParams: { alg: number }[] } };
  expect(pending.options).toMatchObject({
    rp: { id: "edgechat.test" },
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
  });
  expect(pending.options.pubKeyCredParams.map(({ alg }) => alg)).toEqual([-7]);
  expect(await env.DB.prepare("SELECT challenge_id,display_name,rp_id,origin,purpose FROM passkey_challenges WHERE user_id = ?").bind(account.user_id).first()).toEqual({
    challenge_id: pending.challenge_id, display_name: "Laptop", rp_id: "edgechat.test", origin: "https://edgechat.test", purpose: "register",
  });

  const tampered = await SELF.fetch("https://edgechat.test/api/v1/passkeys", {
    method: "POST", headers, body: JSON.stringify({
      challenge_id: pending.challenge_id, challenge: pending.options.challenge,
      display_name: "Changed by client",
      response: { id: "invalid", rawId: "invalid", response: {}, type: "public-key", clientExtensionResults: {} },
    }),
  });
  expect(tampered.status).toBe(401);
  expect(await env.DB.prepare("SELECT display_name FROM passkey_challenges WHERE challenge_id = ?").bind(pending.challenge_id).first()).toEqual({ display_name: "Laptop" });
  expect((await env.ARCHIVE.list()).objects).toHaveLength(0);

  await env.DB.prepare("UPDATE passkey_challenges SET created_at = 1, expires_at = 2 WHERE challenge_id = ?").bind(pending.challenge_id).run();
  expect(await cleanupExpiredPasskeyChallenges(env as unknown as Env, 3)).toBe(1);
});

it("does not disclose whether an account has passkeys when requesting authentication", async () => {
  const currentDevice = await device(`passkey-privacy-${crypto.randomUUID()}`);
  const account = await register(`passkeyprivacy_${crypto.randomUUID().slice(0, 8)}`, currentDevice);
  const requestOptions = (userId: string) => SELF.fetch("https://edgechat.test/api/v1/passkeys/authentication/options", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user_id: userId }),
  });
  const [known, unknown] = await Promise.all([requestOptions(account.user_id), requestOptions("@missing:localhost")]);
  expect(known.status).toBe(200); expect(unknown.status).toBe(200);
  const knownBody = await known.json() as { challenge_id: string; challenge: string; options: Record<string, unknown> };
  const unknownBody = await unknown.json() as { challenge_id: string; challenge: string; options: Record<string, unknown> };
  expect(Object.keys(knownBody).sort()).toEqual(Object.keys(unknownBody).sort());
  expect(Object.keys(knownBody.options).sort()).toEqual(Object.keys(unknownBody.options).sort());
  expect(await env.DB.prepare("SELECT count(*) AS count FROM passkey_challenges WHERE purpose = 'authenticate' AND user_id IN (?, ?)").bind(account.user_id, "@missing:localhost").first()).toEqual({ count: 0 });
  expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
});

async function acceptRequest(roomId: RoomId, accessToken: string): Promise<void> {
  const response = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/request/accept`, {
    method: "POST", headers: { authorization: `Bearer ${accessToken}` },
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

it("changes the account password and optionally expires other device sessions without R2", async () => {
  const currentDevice = await device(`password-current-${crypto.randomUUID()}`);
  const account = await register(`password_${crypto.randomUUID().slice(0, 8)}`, currentDevice);
  const otherDevice = await device(`password-other-${crypto.randomUUID()}`);
  const otherSession = await loginDevice(account.user_id, otherDevice);
  const currentHeaders = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };
  const otherHeaders = { authorization: `Bearer ${otherSession.access_token}`, "content-type": "application/json" };
  const endpoint = `https://push.example.test/${crypto.randomUUID()}`;
  expect((await SELF.fetch("https://edgechat.test/api/v1/push/subscribe", {
    method: "POST", headers: otherHeaders, body: JSON.stringify({ endpoint, p256dh: "A".repeat(87), auth: "B".repeat(22) }),
  })).status).toBe(201);

  const wrong = await SELF.fetch("https://edgechat.test/api/v1/account/password", {
    method: "PUT", headers: currentHeaders,
    body: JSON.stringify({ current_password: "wrong-password", new_password: "new-correct-horse-battery", logout_other_devices: true }),
  });
  expect(wrong.status).toBe(401);
  expect(await wrong.json()).toMatchObject({ code: "invalid_credentials" });
  expect((await SELF.fetch("https://edgechat.test/api/v1/me", { headers: otherHeaders })).status).toBe(200);
  const otherDeviceChallenge = await requestDeviceSessionChallenge(otherDevice.id, otherSession.device_credential);

  const changed = await SELF.fetch("https://edgechat.test/api/v1/account/password", {
    method: "PUT", headers: currentHeaders,
    body: JSON.stringify({ current_password: "correct-horse-battery", new_password: "new-correct-horse-battery", logout_other_devices: true }),
  });
  expect(changed.status, await changed.clone().text()).toBe(200);
  expect(await changed.json()).toEqual({ changed: true, other_sessions_revoked: true });
  expect((await SELF.fetch("https://edgechat.test/api/v1/me", { headers: currentHeaders })).status).toBe(200);
  expect((await SELF.fetch("https://edgechat.test/api/v1/me", { headers: otherHeaders })).status).toBe(401);
  expect((await claimDeviceSession(otherDevice, otherSession.device_credential, otherDeviceChallenge)).status).toBe(401);
  expect(await env.DB.prepare("SELECT device_credential_hash FROM devices WHERE device_id = ?").bind(otherDevice.id).first())
    .toMatchObject({ device_credential_hash: null });
  expect(await env.DB.prepare("SELECT device_id FROM push_subscriptions WHERE endpoint = ?").bind(endpoint).first()).toBeNull();
  expect(await env.DB.prepare("SELECT user_id FROM login_failure_state WHERE user_id = ?").bind(account.user_id).first()).toBeNull();

  const oldLogin = await SELF.fetch("https://edgechat.test/api/v1/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: account.user_id, password: "correct-horse-battery", device: otherDevice.body }),
  });
  expect(oldLogin.status).toBe(401);
  const newLogin = await SELF.fetch("https://edgechat.test/api/v1/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: account.user_id, password: "new-correct-horse-battery", device: otherDevice.body }),
  });
  expect(newLogin.status, await newLogin.clone().text()).toBe(200);
  const renewed = await newLogin.json() as { access_token: string; device_credential: string };
  expect(renewed.device_credential).toMatch(/^[A-Za-z0-9_-]{43}$/);

  const kept = await SELF.fetch("https://edgechat.test/api/v1/account/password", {
    method: "PUT", headers: currentHeaders,
    body: JSON.stringify({ current_password: "new-correct-horse-battery", new_password: "newer-correct-horse-battery", logout_other_devices: false }),
  });
  expect(await kept.json()).toEqual({ changed: true, other_sessions_revoked: false });
  expect((await SELF.fetch("https://edgechat.test/api/v1/me", { headers: { authorization: `Bearer ${renewed.access_token}` } })).status).toBe(200);
  expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
});

describe("single-server durable delivery", () => {
  it("rejects plaintext group names before room or R2 allocation", async () => {
    const owner = await register("plaintext_group_name", await device("plaintext-group-name-device"));
    const roomId = "!plaintext-name-room:localhost";
    const response = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { authorization: `Bearer ${owner.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: roomId, kind: "group", name: "server must not see this", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "plaintext_group_name_forbidden" });
    expect(await env.DB.prepare("SELECT room_id FROM rooms WHERE room_id = ?").bind(roomId).first()).toBeNull();
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
  });

  it("updates D1-only profiles and projects display names into rooms and durable sync", async () => {
    const aliceDevice = await device("profile-alice-device"); const bobDevice = await device("profile-bob-device");
    const alice = await register("profile_alice", aliceDevice); const bob = await register("profile_bob", bobDevice);
    const roomId = "!profile-room-0001:localhost" as RoomId;
    const claimResponse = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ user_ids: [bob.user_id], room_id: roomId }),
    });
    expect(claimResponse.status, await claimResponse.clone().text()).toBe(200);
    const claim = await claimResponse.json() as { key_packages: Array<{ claim_id: string; device_id: string }> };
    const created = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [bob.user_id], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: claim.key_packages.map((item) => item.device_id), mls_claim_ids: claim.key_packages.map((item) => item.claim_id) }),
    });
    expect(created.status, await created.clone().text()).toBe(201);

    const beforeObjects = (await env.ARCHIVE.list()).objects.length;
    const updated = await SELF.fetch("https://edgechat.test/api/v1/profile", {
      method: "PUT", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ display_name: "  Alice Cooper  ", bio: "Encrypted messages, visible profile." }),
    });
    expect(updated.status, await updated.clone().text()).toBe(200);
    expect(await updated.json()).toEqual({ profile: { user_id: alice.user_id, display_name: "Alice Cooper", bio: "Encrypted messages, visible profile.", avatar_url: null } });

    const publicProfile = await SELF.fetch(`https://edgechat.test/api/v1/users/${encodeURIComponent(alice.user_id)}/profile`, { headers: { authorization: `Bearer ${bob.access_token}` } });
    expect(await publicProfile.json()).toEqual({ profile: { user_id: alice.user_id, display_name: "Alice Cooper", bio: "Encrypted messages, visible profile.", avatar_url: null } });
    const bobRooms = await SELF.fetch("https://edgechat.test/api/v1/rooms", { headers: { authorization: `Bearer ${bob.access_token}` } });
    expect(await bobRooms.json()).toMatchObject({ rooms: [{ room_id: roomId, members: expect.arrayContaining([{ user_id: alice.user_id, display_name: "Alice Cooper", avatar_url: null, role: "owner" }]) }] });
    const bobSync = await SELF.fetch("https://edgechat.test/api/v1/sync?cursor=0", { headers: { authorization: `Bearer ${bob.access_token}` } });
    expect(await bobSync.text()).toContain("profile.updated");
    expect((await env.ARCHIVE.list()).objects).toHaveLength(beforeObjects);

    const invalid = await SELF.fetch("https://edgechat.test/api/v1/profile", {
      method: "PUT", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ display_name: "Alice\nAdmin", bio: "" }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ code: "invalid_profile" });
  });

  it("stores one bounded content-addressed profile avatar and deletes replaced objects by exact key", async () => {
    const account = await register("profile_avatar", await device("profile-avatar-device"));
    const headers = { authorization: `Bearer ${account.access_token}`, "content-type": "image/webp", "content-length": "12" };
    const firstBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    const first = await SELF.fetch("https://edgechat.test/api/v1/profile/avatar", { method: "PUT", headers, body: firstBytes });
    expect(first.status, await first.clone().text()).toBe(200);
    const firstProfile = await first.json() as { profile: { avatar_url: string } };
    expect(firstProfile.profile.avatar_url).toMatch(/^\/avatars\/[A-Za-z0-9_-]{24}\.webp$/);
    expect((await env.ARCHIVE.list({ prefix: "profiles/avatars/" })).objects).toHaveLength(1);

    const publicAvatar = await SELF.fetch(`https://edgechat.test${firstProfile.profile.avatar_url}`);
    expect(publicAvatar.status).toBe(200);
    expect(publicAvatar.headers.get("cache-control")).toContain("immutable");
    expect(new Uint8Array(await publicAvatar.arrayBuffer())).toEqual(firstBytes);

    const duplicate = await SELF.fetch("https://edgechat.test/api/v1/profile/avatar", { method: "PUT", headers, body: firstBytes });
    expect((await duplicate.json() as { profile: { avatar_url: string } }).profile.avatar_url).toBe(firstProfile.profile.avatar_url);
    expect((await env.ARCHIVE.list({ prefix: "profiles/avatars/" })).objects).toHaveLength(1);

    const secondBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 2, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    const replaced = await SELF.fetch("https://edgechat.test/api/v1/profile/avatar", { method: "PUT", headers, body: secondBytes });
    const replacedProfile = await replaced.json() as { profile: { avatar_url: string } };
    expect(replacedProfile.profile.avatar_url).not.toBe(firstProfile.profile.avatar_url);
    expect((await env.ARCHIVE.list({ prefix: "profiles/avatars/" })).objects).toHaveLength(1);
    expect((await SELF.fetch(`https://edgechat.test${firstProfile.profile.avatar_url}`)).status).toBe(404);

    const usage = await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${account.access_token}` } });
    expect(await usage.json()).toMatchObject({ avatar_bytes: 12, avatar_objects: 1, used_bytes: 12, used_objects: 1 });
    const removed = await SELF.fetch("https://edgechat.test/api/v1/profile/avatar", { method: "DELETE", headers: { authorization: `Bearer ${account.access_token}` } });
    expect(await removed.json()).toMatchObject({ profile: { avatar_url: null } });
    expect((await env.ARCHIVE.list({ prefix: "profiles/avatars/" })).objects).toHaveLength(0);
    expect(await env.DB.prepare("SELECT count(*) AS count FROM profile_avatar_deletions").first()).toEqual({ count: 0 });
  });

  it("circuit-breaks a missing profile avatar and repairs the same key without changing quota", async () => {
    const account = await register("profile_avatar_repair", await device("profile-avatar-repair-device"));
    const bytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 6, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    const headers = { authorization: `Bearer ${account.access_token}`, "content-type": "image/webp", "content-length": "12" };
    const uploaded = await SELF.fetch("https://edgechat.test/api/v1/profile/avatar", { method: "PUT", headers, body: bytes });
    expect(uploaded.status, await uploaded.clone().text()).toBe(200);
    const profile = await uploaded.json() as { profile: { avatar_url: string } };
    const stored = await env.DB.prepare("SELECT avatar_object_key, avatar_sha256 FROM users WHERE user_id = ?").bind(account.user_id)
      .first<{ avatar_object_key: string; avatar_sha256: string }>();
    await env.ARCHIVE.put(stored!.avatar_object_key, bytes, { customMetadata: { sha256: "invalid" } });

    const missing = await SELF.fetch(`https://edgechat.test${profile.profile.avatar_url}`);
    expect(missing.status).toBe(503);
    expect(missing.headers.get("retry-after")).toBe("30");
    expect(await missing.json()).toMatchObject({ code: "avatar_repair_pending" });
    expect(await env.DB.prepare("SELECT object_key, cleanup_pending FROM profile_avatar_repair_jobs WHERE user_id = ?").bind(account.user_id).first())
      .toEqual({ object_key: stored!.avatar_object_key, cleanup_pending: 0 });
    expect(await env.ARCHIVE.head(stored!.avatar_object_key)).toBeNull();

    // Even if the key reappears out-of-band, the D1 circuit prevents another
    // GET from trusting it before the authenticated owner repair completes.
    await env.ARCHIVE.put(stored!.avatar_object_key, bytes, { customMetadata: { sha256: stored!.avatar_sha256 } });
    const circuit = await SELF.fetch(`https://edgechat.test${profile.profile.avatar_url}`);
    expect(circuit.status).toBe(503);
    expect(await circuit.json()).toMatchObject({ code: "avatar_repair_pending" });
    expect(await env.ARCHIVE.head(stored!.avatar_object_key)).not.toBeNull();

    // A crash after registering the cleanup barrier but before DELETE remains
    // recoverable without another GET, and owner repair stays blocked until it
    // is complete.
    await env.DB.prepare("UPDATE profile_avatar_repair_jobs SET cleanup_pending = 1, updated_at = 1 WHERE user_id = ?").bind(account.user_id).run();
    const blockedRepair = await SELF.fetch("https://edgechat.test/api/v1/profile/avatar", { method: "PUT", headers, body: bytes });
    expect(blockedRepair.status).toBe(503);
    expect(await processPendingRepairObjectCleanups(env as unknown as Env, Date.now() + 5 * 60 * 1_000)).toEqual({ attempted: 1, completed: 1, failed: 0 });
    expect(await env.ARCHIVE.head(stored!.avatar_object_key)).toBeNull();

    const repaired = await SELF.fetch("https://edgechat.test/api/v1/profile/avatar", { method: "PUT", headers, body: bytes });
    expect(repaired.status, await repaired.clone().text()).toBe(200);
    expect(await env.DB.prepare("SELECT user_id FROM profile_avatar_repair_jobs WHERE user_id = ?").bind(account.user_id).first()).toBeNull();
    expect(await env.DB.prepare("SELECT avatar_repair_generation FROM users WHERE user_id = ?").bind(account.user_id).first()).toEqual({ avatar_repair_generation: 1 });
    const restored = await SELF.fetch(`https://edgechat.test${profile.profile.avatar_url}`);
    expect(restored.status).toBe(200);
    expect(new Uint8Array(await restored.arrayBuffer())).toEqual(bytes);
    const usage = await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${account.access_token}` } });
    expect(await usage.json()).toMatchObject({ avatar_bytes: 12, avatar_objects: 1, used_bytes: 12, used_objects: 1 });
    expect((await env.ARCHIVE.list({ prefix: "profiles/avatars/" })).objects).toHaveLength(1);
  });

  it("fairly drains mixed corrupt-object cleanup queues and isolates one failed exact delete", async () => {
    const account = await register("repair_cleanup_fairness", await device("repair-cleanup-fairness-device"));
    const roomId = "!repair-cleanup-fairness:localhost" as RoomId;
    const headers = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };
    expect((await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers,
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }) })).status).toBe(201);

    await env.DB.prepare(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i + 1 FROM n WHERE i < 99)
      INSERT INTO attachments (attachment_id, room_id, uploader_user_id, object_key, ciphertext_bytes, created_at, ciphertext_sha256)
      SELECT printf('fair-attachment-%03d', i), ?1, ?2, printf('attachments/fair-%03d', i), 1, 1, ?3 FROM n`)
      .bind(roomId, account.user_id, b64url(new Uint8Array(32).buffer)).run();
    await env.DB.prepare(`INSERT INTO attachment_repair_jobs
      (attachment_id, detected_at, updated_at, attempts, cleanup_pending)
      SELECT attachment_id, 2, 2, 0, 1 FROM attachments WHERE attachment_id LIKE 'fair-attachment-%'`).run();
    await env.DB.prepare(`UPDATE users SET avatar_id = ?1, avatar_object_key = ?2, avatar_sha256 = ?3, avatar_bytes = 1 WHERE user_id = ?4`)
      .bind("fair-avatar-id-000000000", "profiles/avatars/fair.webp", b64url(new Uint8Array(32).buffer), account.user_id).run();
    await env.DB.prepare(`INSERT INTO profile_avatar_repair_jobs
      (user_id, object_key, avatar_sha256, byte_size, detected_at, updated_at, attempts, cleanup_pending)
      VALUES (?1, 'profiles/avatars/fair.webp', ?2, 1, 1, 1, 0, 1)`)
      .bind(account.user_id, b64url(new Uint8Array(32).buffer)).run();

    const failedKey = "attachments/fair-000";
    const failingArchive = new Proxy(env.ARCHIVE, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (property !== "delete") return typeof value === "function" ? value.bind(target) : value;
        return async (key: string | string[]) => {
          if (key === failedKey || (Array.isArray(key) && key.includes(failedKey))) throw new Error("injected exact delete failure");
          return target.delete(key);
        };
      },
    }) as R2Bucket;
    const result = await processPendingRepairObjectCleanups({ ...(env as unknown as Env), ARCHIVE: failingArchive }, 5 * 60 * 1_000 + 2);
    expect(result).toEqual({ attempted: 100, completed: 99, failed: 1 });
    expect(await env.DB.prepare("SELECT cleanup_pending FROM profile_avatar_repair_jobs WHERE user_id = ?").bind(account.user_id).first())
      .toEqual({ cleanup_pending: 0 });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM attachment_repair_jobs WHERE cleanup_pending = 1").first())
      .toEqual({ count: 2 });
    expect(await env.DB.prepare("SELECT attempts, cleanup_pending FROM attachment_repair_jobs WHERE attachment_id = 'fair-attachment-000'").first())
      .toEqual({ attempts: 1, cleanup_pending: 1 });
  });

  it("does not let routine avatar GC race a fresh write intent or delete the active avatar", async () => {
    const account = await register("profile_avatar_gc", await device("profile-avatar-gc-device"));
    const freshKey = `profiles/avatars/fresh-${crypto.randomUUID()}.webp`;
    const bytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 3, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    await env.ARCHIVE.put(freshKey, bytes);
    await env.DB.prepare(`INSERT INTO profile_avatar_deletions
      (object_key, owner_user_id, byte_size, requested_at, attempts, last_error)
      VALUES (?1, ?2, ?3, ?4, 0, NULL)`).bind(freshKey, account.user_id, bytes.byteLength, Date.now()).run();

    expect(await processProfileAvatarDeletions(env as unknown as Env)).toBe(0);
    expect(await env.ARCHIVE.head(freshKey)).not.toBeNull();
    expect(await env.DB.prepare("SELECT object_key FROM profile_avatar_deletions WHERE object_key = ?").bind(freshKey).first()).toEqual({ object_key: freshKey });
    expect(await processProfileAvatarDeletions(env as unknown as Env, freshKey)).toBe(1);
    expect(await env.ARCHIVE.head(freshKey)).toBeNull();

    const claimedKey = `profiles/avatars/claimed-${crypto.randomUUID()}.webp`;
    await env.ARCHIVE.put(claimedKey, bytes);
    await env.DB.prepare(`INSERT INTO profile_avatar_deletions
      (object_key, owner_user_id, byte_size, requested_at, attempts, last_error, deleting_token, deleting_expires_at)
      VALUES (?1, ?2, ?3, 1, 0, NULL, 'crashed-cleaner', ?4)`).bind(claimedKey, account.user_id, bytes.byteLength, Date.now() + 60_000).run();
    expect(await processProfileAvatarDeletions(env as unknown as Env)).toBe(0);
    expect(await env.ARCHIVE.head(claimedKey)).not.toBeNull();
    await env.DB.prepare("UPDATE profile_avatar_deletions SET deleting_expires_at = 1 WHERE object_key = ?").bind(claimedKey).run();
    expect(await processProfileAvatarDeletions(env as unknown as Env)).toBe(1);
    expect(await env.ARCHIVE.head(claimedKey)).toBeNull();

    const headers = { authorization: `Bearer ${account.access_token}`, "content-type": "image/webp", "content-length": String(bytes.byteLength) };
    const uploaded = await SELF.fetch("https://edgechat.test/api/v1/profile/avatar", { method: "PUT", headers, body: bytes });
    expect(uploaded.status, await uploaded.clone().text()).toBe(200);
    const active = await env.DB.prepare("SELECT avatar_object_key, avatar_bytes FROM users WHERE user_id = ?").bind(account.user_id)
      .first<{ avatar_object_key: string; avatar_bytes: number }>();
    expect(active?.avatar_object_key).toBeTruthy();
    await env.DB.prepare(`INSERT INTO profile_avatar_deletions
      (object_key, owner_user_id, byte_size, requested_at, attempts, last_error)
      VALUES (?1, ?2, ?3, ?4, 0, NULL)`).bind(active!.avatar_object_key, account.user_id, active!.avatar_bytes, 1).run();
    expect(await processProfileAvatarDeletions(env as unknown as Env, active!.avatar_object_key)).toBe(0);
    expect(await env.ARCHIVE.head(active!.avatar_object_key)).not.toBeNull();
    expect(await env.DB.prepare("SELECT object_key FROM profile_avatar_deletions WHERE object_key = ?").bind(active!.avatar_object_key).first()).toBeNull();
  });

  it("blocks a second avatar object while the same user's prior cleanup is unresolved", async () => {
    const account = await register("profile_avatar_busy", await device("profile-avatar-busy-device"));
    const pendingKey = `profiles/avatars/pending-${crypto.randomUUID()}.webp`;
    await env.DB.prepare(`INSERT INTO profile_avatar_deletions
      (object_key, owner_user_id, byte_size, requested_at, attempts, last_error)
      VALUES (?1, ?2, 12, ?3, 0, 'delete unavailable')`).bind(pendingKey, account.user_id, Date.now()).run();
    const before = (await env.ARCHIVE.list({ prefix: "profiles/avatars/" })).objects.length;
    const bytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    const response = await SELF.fetch("https://edgechat.test/api/v1/profile/avatar", {
      method: "PUT",
      headers: { authorization: `Bearer ${account.access_token}`, "content-type": "image/webp", "content-length": "12" },
      body: bytes,
    });
    expect(response.status).toBe(409);
    expect(response.headers.get("retry-after")).toBe("30");
    expect(await response.json()).toMatchObject({ code: "avatar_upload_busy" });
    expect((await env.ARCHIVE.list({ prefix: "profiles/avatars/" })).objects).toHaveLength(before);
  });

  it("refreshes and reuses the same content-addressed avatar intent after an interrupted upload", async () => {
    const account = await register("profile_avatar_retry", await device("profile-avatar-retry-device"));
    const bytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 5, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    const ownerHash = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(account.user_id)));
    const digest = await ciphertextDigest(bytes);
    const objectKey = `profiles/avatars/${ownerHash}/${digest}.webp`;
    await env.DB.prepare(`INSERT INTO profile_avatar_deletions
      (object_key, owner_user_id, byte_size, requested_at, attempts, last_error)
      VALUES (?1, ?2, ?3, 1, 2, 'response lost')`).bind(objectKey, account.user_id, bytes.byteLength).run();
    await env.ARCHIVE.put(objectKey, bytes, { customMetadata: { sha256: digest, recovery_marker: "preserve-without-second-put" } });

    const response = await SELF.fetch("https://edgechat.test/api/v1/profile/avatar", {
      method: "PUT",
      headers: { authorization: `Bearer ${account.access_token}`, "content-type": "image/webp", "content-length": "12" },
      body: bytes,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await env.ARCHIVE.head(objectKey))?.customMetadata).toMatchObject({ sha256: digest, recovery_marker: "preserve-without-second-put" });
    expect(await env.DB.prepare("SELECT object_key FROM profile_avatar_deletions WHERE object_key = ?").bind(objectKey).first()).toBeNull();
  });

  it("stores signed per-device draft ciphertext in D1 without creating R2 objects", async () => {
    const phone = await device("draft-phone-device"); const laptop = await device("draft-laptop-device");
    const account = await register("draft_sync_user", phone);
    const roomId = "!draft-sync-room1:localhost" as RoomId;
    const created = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const laptopSession = await loginDevice(account.user_id, laptop);
    const ephemeral = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const ephemeralKey = await crypto.subtle.exportKey("jwk", ephemeral.publicKey);
    const draftUpdatedAt = Date.now();
    const makeEnvelope = async (targetDeviceId: string, updatedAt: number): Promise<DraftEnvelope> => {
      const unsigned: Omit<DraftEnvelope, "signature"> = {
        version: 1, room_id: roomId, source_device_id: account.device_id, target_device_id: targetDeviceId, client_updated_at: updatedAt,
        ephemeral_key: ephemeralKey, salt: b64url(new Uint8Array(16).buffer), nonce: b64url(new Uint8Array(12).buffer),
        ciphertext: b64url(new Uint8Array(32).buffer),
      };
      return { ...unsigned, signature: b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, phone.signing.privateKey, canonicalDraftEnvelopeBytes(unsigned))) };
    };
    const envelopes = await Promise.all([makeEnvelope(account.device_id, draftUpdatedAt), makeEnvelope(laptopSession.device_id, draftUpdatedAt)]);
    const uploaded = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/draft`, {
      method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ envelopes }),
    });
    expect(uploaded.status, await uploaded.clone().text()).toBe(200);
    expect(await uploaded.json()).toEqual({ room_id: roomId, updated: 2 });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);

    const laptopDrafts = await SELF.fetch("https://edgechat.test/api/v1/drafts", { headers: { authorization: `Bearer ${laptopSession.access_token}` } });
    expect(laptopDrafts.status, await laptopDrafts.clone().text()).toBe(200);
    expect(await laptopDrafts.json()).toMatchObject({ drafts: [{ room_id: roomId, source_device_id: account.device_id, target_device_id: laptopSession.device_id, ciphertext: envelopes[1].ciphertext }], next_cursor: null });
    const sync = await SELF.fetch("https://edgechat.test/api/v1/sync?cursor=0", { headers: { authorization: `Bearer ${laptopSession.access_token}` } }).then((response) => response.text());
    expect(sync).toContain("draft.updated"); expect(sync).not.toContain(envelopes[1].ciphertext);

    const incomplete = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/draft`, {
      method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ envelopes: [envelopes[0]] }),
    });
    expect(incomplete.status).toBe(409);
    const staleEnvelopes = await Promise.all([makeEnvelope(account.device_id, draftUpdatedAt - 1), makeEnvelope(laptopSession.device_id, draftUpdatedAt - 1)]);
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/draft`, {
      method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ envelopes: staleEnvelopes }),
    })).status).toBe(200);
    expect(await SELF.fetch("https://edgechat.test/api/v1/drafts", { headers: { authorization: `Bearer ${laptopSession.access_token}` } }).then((response) => response.json())).toMatchObject({ drafts: [{ client_updated_at: draftUpdatedAt, ciphertext: envelopes[1].ciphertext }] });
    const tampered = structuredClone(envelopes); tampered[1].ciphertext = `${tampered[1].ciphertext.startsWith("A") ? "B" : "A"}${tampered[1].ciphertext.slice(1)}`;
    const invalid = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/draft`, {
      method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ envelopes: tampered }),
    });
    expect(invalid.status).toBe(400);
  });

  it("commits, forwards, and abandons bounded multi-attachment messages without copying R2 objects", async () => {
    const aliceDevice = await device("multi-alice-device"); const bobDevice = await device("multi-bob-device"); const charlieDevice = await device("multi-charlie-device");
    const alice = await register("multi_alice", aliceDevice); const bob = await register("multi_bob", bobDevice); const charlie = await register("multi_charlie", charlieDevice);
    const roomId = "!multi-attachment-room:localhost" as RoomId;
    const claim = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ user_ids: [bob.user_id], room_id: roomId }) });
    const claimed = await claim.json() as { key_packages: Array<{ claim_id: string; device_id: string }> };
    const created = await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ room_id: roomId, kind: "direct", members: [bob.user_id], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: claimed.key_packages.map((item) => item.device_id), mls_claim_ids: claimed.key_packages.map((item) => item.claim_id) }) });
    expect(created.status, await created.clone().text()).toBe(201);
    await acceptRequest(roomId, bob.access_token);

    const upload = async (bytes: number[], id = newAttachmentId()) => {
      const body = new Uint8Array(bytes);
      const response = await SELF.fetch("https://edgechat.test/api/v1/attachments", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "x-room-id": roomId, "x-attachment-id": id, "content-length": String(bytes.length), "x-content-sha256": await ciphertextDigest(body) }, body });
      expect(response.status, await response.clone().text()).toBe(201);
      return (await response.json() as { attachment_id: string }).attachment_id;
    };
    const cancelledId = newAttachmentId(); const cancelledBody = new Uint8Array([41, 42, 43, 44]);
    let releaseCancelledBody!: () => void; let cancelledBodySent = false;
    const cancelledBodyGate = new Promise<void>((resolve) => { releaseCancelledBody = resolve; });
    const delayedBody = new ReadableStream<Uint8Array<ArrayBuffer>>({
      async pull(controller) {
        if (cancelledBodySent) return;
        cancelledBodySent = true; await cancelledBodyGate; controller.enqueue(cancelledBody); controller.close();
      },
    });
    const lateUpload = SELF.fetch("https://edgechat.test/api/v1/attachments", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "x-room-id": roomId, "x-attachment-id": cancelledId, "content-length": String(cancelledBody.byteLength), "x-content-sha256": await ciphertextDigest(cancelledBody) }, body: delayedBody });
    await vi.waitFor(async () => expect(await env.DB.prepare("SELECT object_key FROM pending_r2_writes WHERE object_key = ?").bind(`attachments/${cancelledId}`).first()).toEqual({ object_key: `attachments/${cancelledId}` }));
    const cancelled = await SELF.fetch("https://edgechat.test/api/v1/attachments/abandon", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ attachment_ids: [cancelledId] }) });
    expect(await cancelled.json()).toEqual({ abandoned: 1 });
    releaseCancelledBody();
    const lateUploadResult = await lateUpload;
    expect(lateUploadResult.status).toBe(409);
    expect(await lateUploadResult.json()).toMatchObject({ code: "attachment_upload_cancelled" });
    expect(await env.DB.prepare("SELECT attachment_id FROM attachments WHERE attachment_id = ?").bind(cancelledId).first()).toBeNull();
    expect(await env.DB.prepare("SELECT object_key FROM pending_r2_writes WHERE object_key = ?").bind(`attachments/${cancelledId}`).first()).toBeNull();
    expect(await env.ARCHIVE.get(`attachments/${cancelledId}`)).toBeNull();
    expect(await env.DB.prepare("SELECT attachment_bytes, attachment_objects FROM user_storage_usage WHERE user_id = ?").bind(alice.user_id).first()).toEqual({ attachment_bytes: 0, attachment_objects: 0 });
    const crashId = newAttachmentId(); const crashBody = new Uint8Array([99]); const crashDigest = await ciphertextDigest(crashBody);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO user_storage_usage (user_id, attachment_bytes, archive_bytes, attachment_objects, archive_objects, updated_at) VALUES (?, 0, 0, 0, 0, ?) ON CONFLICT(user_id) DO NOTHING").bind(alice.user_id, Date.now()),
      env.DB.prepare("INSERT INTO pending_r2_writes (object_key, owner_user_id, kind, expected_bytes, room_id, content_sha256, created_at, attempts, last_error) VALUES (?, ?, 'attachment', 1, ?, ?, ?, 0, NULL)")
        .bind(`attachments/${crashId}`, alice.user_id, roomId, crashDigest, Date.now()),
      env.DB.prepare("UPDATE user_storage_usage SET attachment_bytes = attachment_bytes + 1, attachment_objects = attachment_objects + 1 WHERE user_id = ?").bind(alice.user_id),
    ]);
    await env.ARCHIVE.put(`attachments/${crashId}`, crashBody, { customMetadata: { room_id: roomId, uploader_user_id: alice.user_id, sha256: crashDigest } });
    let retryBodyCancelled = false;
    const crashRetryBody = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) { controller.enqueue(new Uint8Array([100])); },
      cancel() { retryBodyCancelled = true; },
    });
    const crashRetry = await SELF.fetch("https://edgechat.test/api/v1/attachments", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "x-room-id": roomId, "x-attachment-id": crashId, "content-length": "1", "x-content-sha256": crashDigest }, body: crashRetryBody });
    expect(crashRetry.status, await crashRetry.clone().text()).toBe(201);
    expect(retryBodyCancelled).toBe(true);
    expect([...new Uint8Array(await (await env.ARCHIVE.get(`attachments/${crashId}`))!.arrayBuffer())]).toEqual([99]);
    expect(await env.DB.prepare("SELECT object_key FROM pending_r2_writes WHERE object_key = ?").bind(`attachments/${crashId}`).first()).toBeNull();
    expect(await env.DB.prepare("SELECT attachment_bytes, attachment_objects FROM user_storage_usage WHERE user_id = ?").bind(alice.user_id).first()).toEqual({ attachment_bytes: 1, attachment_objects: 1 });
    expect(await (await SELF.fetch("https://edgechat.test/api/v1/attachments/abandon", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ attachment_ids: [crashId] }) })).json()).toEqual({ abandoned: 1 });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
    const retryId = newAttachmentId();
    const retryBody = new Uint8Array([1]);
    const firstRetryableUpload = await SELF.fetch("https://edgechat.test/api/v1/attachments", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "x-room-id": roomId, "x-attachment-id": retryId, "content-length": "1", "x-content-sha256": await ciphertextDigest(retryBody) }, body: retryBody });
    expect(firstRetryableUpload.status).toBe(201);
    const repeatedUpload = await SELF.fetch("https://edgechat.test/api/v1/attachments", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "x-room-id": roomId, "x-attachment-id": retryId, "content-length": "1", "x-content-sha256": await ciphertextDigest(retryBody) }, body: retryBody });
    expect(repeatedUpload.status).toBe(200);
    expect(await repeatedUpload.json()).toMatchObject({ attachment_id: retryId, ciphertext_bytes: 1 });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(1);
    expect(await env.DB.prepare("SELECT attachment_bytes, attachment_objects FROM user_storage_usage WHERE user_id = ?").bind(alice.user_id).first()).toEqual({ attachment_bytes: 1, attachment_objects: 1 });
    const conflictingBody = new Uint8Array([9]);
    const conflictingUpload = await SELF.fetch("https://edgechat.test/api/v1/attachments", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "x-room-id": roomId, "x-attachment-id": retryId, "content-length": "1", "x-content-sha256": await ciphertextDigest(conflictingBody) }, body: conflictingBody });
    expect(conflictingUpload.status).toBe(409);
    expect(await conflictingUpload.json()).toMatchObject({ code: "attachment_id_conflict" });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(1);
    const abandonedIds = [retryId, await upload([2, 3])];
    const abandoned = await SELF.fetch("https://edgechat.test/api/v1/attachments/abandon", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ attachment_ids: abandonedIds }) });
    expect(await abandoned.json()).toEqual({ abandoned: 2 });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
    expect(await env.DB.prepare("SELECT attachment_bytes, attachment_objects FROM user_storage_usage WHERE user_id = ?").bind(alice.user_id).first()).toEqual({ attachment_bytes: 0, attachment_objects: 0 });

    const attachmentIds = [await upload([4, 5, 6]), await upload([7, 8])];
    const unsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: alice.user_id, device_id: alice.device_id, type: "message.file", created_at: Date.now(), ciphertext: "opaque-multi-attachment-envelope", metadata: { mls_epoch: 1, attachment_ids: attachmentIds } };
    const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(unsigned)));
    const sent = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...unsigned, signature }) });
    expect(sent.status, await sent.clone().text()).toBe(201);
    expect(await env.DB.prepare("SELECT count(*) AS count FROM attachments WHERE committed_event_id = ?").bind(unsigned.event_id).first()).toMatchObject({ count: 2 });

    const forwardRoomId = "!multi-forward-room:localhost" as RoomId;
    const forwardClaim = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ user_ids: [charlie.user_id], room_id: forwardRoomId }) });
    const forwardClaimed = await forwardClaim.json() as { key_packages: Array<{ claim_id: string; device_id: string }> };
    const forwardRoom = await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ room_id: forwardRoomId, kind: "direct", members: [charlie.user_id], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: forwardClaimed.key_packages.map((item) => item.device_id), mls_claim_ids: forwardClaimed.key_packages.map((item) => item.claim_id) }) });
    expect(forwardRoom.status, await forwardRoom.clone().text()).toBe(201);
    await acceptRequest(forwardRoomId, charlie.access_token);
    const aliases = ["multi_forward_alias_0001", "multi_forward_alias_0002"];
    const forwardUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: forwardRoomId, sender: bob.user_id, device_id: bob.device_id, type: "message.file", created_at: Date.now(), ciphertext: "opaque-forwarded-multi-envelope", metadata: { mls_epoch: 1, attachment_ids: aliases, forward_source_attachment_ids: attachmentIds } };
    const forwardSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(forwardUnsigned)));
    const forwarded = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(forwardRoomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...forwardUnsigned, signature: forwardSignature }) });
    expect(forwarded.status, await forwarded.clone().text()).toBe(201);
    const forwardedRetry = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(forwardRoomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...forwardUnsigned, signature: forwardSignature }) });
    expect(forwardedRetry.status, await forwardedRetry.clone().text()).toBe(201);
    expect(await env.DB.prepare("SELECT count(*) AS count FROM attachment_grants WHERE grant_event_id = ?").bind(forwardUnsigned.event_id).first()).toMatchObject({ count: 2 });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(2);
    for (const alias of aliases) expect([200, 206]).toContain((await SELF.fetch(`https://edgechat.test/api/v1/attachments/${alias}`, { headers: { authorization: `Bearer ${charlie.access_token}` } })).status);
    await env.DB.prepare("DELETE FROM room_events WHERE room_id = ? AND event_id = ?").bind(forwardRoomId, forwardUnsigned.event_id).run();
    expect(await env.DB.prepare("SELECT count(*) AS count FROM attachment_grants WHERE grant_event_id = ?").bind(forwardUnsigned.event_id).first()).toMatchObject({ count: 2 });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(2);
  });

  it("blocks new archive objects at the Worker when compaction is disabled", async () => {
    const currentDevice = await device("archive-disabled-device");
    const account = await register("archive_disabled", currentDevice);
    const disabledEnv = { ...env, ARCHIVE_COMPACTION_ENABLED: "false" as const };
    const context = createExecutionContext();
    const headers = { authorization: `Bearer ${account.access_token}` };
    const leaseRequest = new Request("https://edgechat.test/api/v1/rooms/!archive-disabled:localhost/compaction/lease", { method: "POST", headers }) as Parameters<typeof worker.fetch>[0];
    const lease = await worker.fetch(leaseRequest, disabledEnv, context);
    expect(lease.status).toBe(503);
    expect(await lease.json()).toMatchObject({ code: "archive_compaction_disabled" });
    const uploadRequest = new Request("https://edgechat.test/api/v1/rooms/!archive-disabled:localhost/segments", { method: "POST", headers }) as Parameters<typeof worker.fetch>[0];
    const upload = await worker.fetch(uploadRequest, disabledEnv, context);
    expect(upload.status).toBe(503);
    expect(await upload.json()).toMatchObject({ code: "archive_compaction_disabled" });
    await waitOnExecutionContext(context);
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
  });

  it("applies no-store and browser hardening headers to API responses and errors", async () => {
    const health = await SELF.fetch("https://edgechat.test/api/v1/health");
    expect(health.status).toBe(200);
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("x-frame-options")).toBe("DENY");
    expect(health.headers.get("referrer-policy")).toBe("no-referrer");
    expect(health.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    const missing = await SELF.fetch("https://edgechat.test/api/v1/not-found");
    expect(missing.status).toBe(401);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(missing.headers.get("permissions-policy")).toContain("camera=(self)");
    expect(missing.headers.get("permissions-policy")).toContain("microphone=(self)");
  });

  it("creates one owner-only saved-messages room and keeps its membership fixed", async () => {
    const ownerDevice = await device("saved-room-owner-device");
    const ownerSecondaryDevice = await device("saved-room-owner-secondary");
    const peerDevice = await device("saved-room-peer-device");
    const owner = await register("saved_room_owner", ownerDevice);
    const ownerSecondary = await loginDevice(owner.user_id, ownerSecondaryDevice);
    const peer = await register("saved_room_peer", peerDevice);
    const roomId = "!saved-room-primary:localhost" as RoomId;
    const headers = { authorization: `Bearer ${owner.access_token}`, "content-type": "application/json" };
    const claimResponse = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", {
      method: "POST", headers, body: JSON.stringify({ user_ids: [], room_id: roomId }),
    });
    expect(claimResponse.status, await claimResponse.clone().text()).toBe(200);
    const claims = await claimResponse.json() as { key_packages: Array<{ claim_id: string; device_id: string }> };
    expect(claims.key_packages.map((item) => item.device_id)).toEqual([ownerSecondary.device_id]);
    const create = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers,
      body: JSON.stringify({ room_id: roomId, kind: "group", purpose: "saved", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: claims.key_packages.map((item) => item.device_id), mls_claim_ids: claims.key_packages.map((item) => item.claim_id) }),
    });
    expect(create.status, await create.clone().text()).toBe(201);
    expect(await create.json()).toEqual({ room_id: roomId, created: true });

    const listed = await SELF.fetch("https://edgechat.test/api/v1/rooms", { headers });
    expect(await listed.json()).toMatchObject({ rooms: [{ room_id: roomId, kind: "group", purpose: "saved", name: null, joined_seq: 0, members: [{ user_id: owner.user_id, role: "owner" }] }] });
    const secondaryList = await SELF.fetch("https://edgechat.test/api/v1/rooms", { headers: { authorization: `Bearer ${ownerSecondary.access_token}` } });
    expect(await secondaryList.json()).toMatchObject({ rooms: [{ room_id: roomId, purpose: "saved", encrypted_state: expect.stringContaining('"welcome":"welcome"'), epoch: 1 }] });

    const duplicate = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers,
      body: JSON.stringify({ room_id: "!saved-room-second01:localhost", kind: "group", purpose: "saved", members: [], mls_welcome: "unused", mls_ratchet_tree: "unused", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }),
    });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ room_id: roomId, created: false });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM rooms WHERE created_by = ? AND purpose = 'saved'").bind(owner.user_id).first()).toMatchObject({ count: 1 });

    const addMember = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/members`, {
      method: "POST", headers, body: JSON.stringify({ user_id: peer.user_id }),
    });
    expect(addMember.status).toBe(409);
    expect(await addMember.json()).toMatchObject({ code: "fixed_membership" });

    const invalidSharedSavedRoom = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { authorization: `Bearer ${peer.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: "!saved-room-shared001:localhost", kind: "group", purpose: "saved", members: [owner.user_id] }),
    });
    expect(invalidSharedSavedRoom.status).toBe(400);
    expect(await invalidSharedSavedRoom.json()).toMatchObject({ code: "invalid_saved_room" });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
  });

  it("creates a creator-only epoch-zero saved room before another device exists", async () => {
    const ownerDevice = await device("single-saved-room-device");
    const owner = await register("single_saved_room_owner", ownerDevice);
    const roomId = "!single-saved-room:localhost" as RoomId;
    const headers = { authorization: `Bearer ${owner.access_token}`, "content-type": "application/json" };
    const create = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers,
      body: JSON.stringify({ room_id: roomId, kind: "group", purpose: "saved", members: [], mls_welcome: "", mls_ratchet_tree: "tree", mls_epoch: 0, mls_recipients: [], mls_claim_ids: [] }),
    });
    expect(create.status, await create.clone().text()).toBe(201);
    expect(await create.json()).toEqual({ room_id: roomId, created: true });
    expect(await env.DB.prepare("SELECT purpose, mls_epoch FROM rooms WHERE room_id = ?").bind(roomId).first()).toEqual({ purpose: "saved", mls_epoch: 0 });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
  });

  it("consumes one-time MLS claims when the owner adds a group member and retries the exact commit idempotently", async () => {
    const aliceDevice = await device("group-owner-device");
    const bobDevice = await device("group-existing-device");
    const carolDevice = await device("group-new-device");
    const alice = await register("group_owner", aliceDevice);
    const bob = await register("group_existing", bobDevice);
    const carol = await register("group_new", carolDevice);
    const now = Date.now();
    const relationshipRoom = "!group-contact-room:localhost";
    const groupRoom = "!group-membership-room:localhost" as RoomId;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO rooms (room_id,home_server,kind,name,current_seq,created_by,created_at,mls_epoch) VALUES (?, 'localhost', 'direct', NULL, 0, ?, ?, 1)").bind(relationshipRoom, alice.user_id, now),
      env.DB.prepare("INSERT INTO room_members VALUES (?, ?, 'owner', ?, NULL)").bind(relationshipRoom, alice.user_id, now),
      env.DB.prepare("INSERT INTO room_members VALUES (?, ?, 'member', ?, NULL)").bind(relationshipRoom, carol.user_id, now),
      env.DB.prepare("INSERT INTO rooms (room_id,home_server,kind,name,current_seq,created_by,created_at,mls_epoch) VALUES (?, 'localhost', 'group', 'Team', 0, ?, ?, 1)").bind(groupRoom, alice.user_id, now),
      env.DB.prepare("INSERT INTO room_profile_attachments (room_id,attachment_id,profile_event_id,profile_seq,updated_at) VALUES (?,NULL,NULL,0,?)").bind(groupRoom, now),
      env.DB.prepare("INSERT INTO room_members VALUES (?, ?, 'owner', ?, NULL)").bind(groupRoom, alice.user_id, now),
      env.DB.prepare("INSERT INTO room_members VALUES (?, ?, 'member', ?, NULL)").bind(groupRoom, bob.user_id, now),
      env.DB.prepare("INSERT INTO room_devices (room_id,device_id,user_id,joined_epoch,joined_seq,removed_epoch,created_at,removed_at) VALUES (?,?,?,1,0,NULL,?,NULL)").bind(groupRoom, alice.device_id, alice.user_id, now),
      env.DB.prepare("INSERT INTO room_devices (room_id,device_id,user_id,joined_epoch,joined_seq,removed_epoch,created_at,removed_at) VALUES (?,?,?,1,0,NULL,?,NULL)").bind(groupRoom, bob.device_id, bob.user_id, now),
    ]);
    await env.ROOMS.getByName(groupRoom).initialize(groupRoom, [{ user_id: alice.user_id, role: "owner" }, { user_id: bob.user_id, role: "member" }], now, 1);

    const headers = { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" };
    const claimResponse = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", {
      method: "POST", headers, body: JSON.stringify({ user_ids: [carol.user_id], room_id: groupRoom }),
    });
    expect(claimResponse.status, await claimResponse.clone().text()).toBe(200);
    const claimed = await claimResponse.json() as { key_packages: Array<{ claim_id: string; device_id: string; user_id: string }> };
    expect(claimed.key_packages).toMatchObject([{ device_id: carol.device_id, user_id: carol.user_id }]);

    const unsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: groupRoom, sender: alice.user_id, device_id: alice.device_id,
      type: "control.group.commit", created_at: Date.now(), ciphertext: "opaque-add-member-commit",
      metadata: { mls_epoch: 2, membership_action: "add", target_user_id: carol.user_id, target_device_ids: [carol.device_id] },
    };
    const signed = { ...unsigned, signature: b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(unsigned))) };
    const endpoint = `https://edgechat.test/api/v1/rooms/${encodeURIComponent(groupRoom)}/members`;
    const payload = { user_id: carol.user_id, event: signed, mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_recipients: [carol.device_id], mls_claim_ids: claimed.key_packages.map((item) => item.claim_id) };
    const missingClaim = await SELF.fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ ...payload, mls_claim_ids: [] }) });
    expect(missingClaim.status).toBe(409);
    expect(await missingClaim.json()).toMatchObject({ code: "invalid_mls_claim" });

    const added = await SELF.fetch(endpoint, { method: "POST", headers, body: JSON.stringify(payload) });
    expect(added.status, await added.clone().text()).toBe(200);
    expect(await added.json()).toMatchObject({ room_id: groupRoom, user_id: carol.user_id, epoch: 2, event: { event_id: signed.event_id, seq: 1 } });
    expect(await env.DB.prepare("SELECT consumed_room_id FROM device_key_packages WHERE package_id = ?").bind(claimed.key_packages[0]!.claim_id).first()).toEqual({ consumed_room_id: groupRoom });
    expect(await env.DB.prepare("SELECT role,removed_at FROM room_members WHERE room_id = ? AND user_id = ?").bind(groupRoom, carol.user_id).first()).toEqual({ role: "member", removed_at: null });
    const listedRooms = await SELF.fetch("https://edgechat.test/api/v1/rooms", { headers });
    const listed = await listedRooms.json() as { rooms: Array<{ room_id: string; epoch: number }> };
    expect(listed.rooms.find((room) => room.room_id === groupRoom)).toMatchObject({ room_id: groupRoom, epoch: 2 });
    const roomDetail = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(groupRoom)}`, { headers });
    expect(await roomDetail.json()).toMatchObject({ room: { room_id: groupRoom, epoch: 2 } });

    const retry = await SELF.fetch(endpoint, { method: "POST", headers, body: JSON.stringify(payload) });
    expect(retry.status, await retry.clone().text()).toBe(200);
    expect(await retry.json()).toMatchObject({ event: { event_id: signed.event_id, seq: 1 } });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM room_events WHERE event_id = ?").bind(signed.event_id).first()).toEqual({ count: 1 });

    const conflictingUnsigned = { ...unsigned, ciphertext: "different-membership-commit" };
    const conflicting = { ...conflictingUnsigned, signature: b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(conflictingUnsigned))) };
    const conflict = await SELF.fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ ...payload, event: conflicting }) });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: "event_id_conflict" });

    const profileUnsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: groupRoom, sender: alice.user_id, device_id: alice.device_id,
      type: "control.room.profile", created_at: Date.now(), ciphertext: "opaque-encrypted-room-profile",
      metadata: { mls_epoch: 2, room_profile_avatar_id: null, room_profile_previous_avatar_id: null },
    };
    const profileEvent = { ...profileUnsigned, signature: b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(profileUnsigned))) };
    const profileResponse = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(groupRoom)}/events`, { method: "POST", headers, body: JSON.stringify(profileEvent) });
    expect(profileResponse.status, await profileResponse.clone().text()).toBe(201);
    expect(await profileResponse.json()).toMatchObject({ event: { event_id: profileEvent.event_id, type: "control.room.profile", seq: 2 } });

    const avatarBody = new Uint8Array([11, 22, 33, 44]);
    const avatarUpload = await SELF.fetch("https://edgechat.test/api/v1/attachments", {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "x-room-id": groupRoom, "x-attachment-id": newAttachmentId(), "content-length": String(avatarBody.byteLength), "x-content-sha256": await ciphertextDigest(avatarBody) }, body: avatarBody,
    });
    expect(avatarUpload.status, await avatarUpload.clone().text()).toBe(201);
    const avatarId = (await avatarUpload.json() as { attachment_id: string }).attachment_id;
    const avatarUnsigned: Omit<ClientEvent, "signature"> = { ...profileUnsigned, event_id: eventId(), created_at: Date.now(),
      metadata: { mls_epoch: 2, room_profile_avatar_id: avatarId, room_profile_previous_avatar_id: null } };
    const avatarEvent = { ...avatarUnsigned, signature: b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(avatarUnsigned))) };
    const avatarResponse = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(groupRoom)}/events`, { method: "POST", headers, body: JSON.stringify(avatarEvent) });
    expect(avatarResponse.status, await avatarResponse.clone().text()).toBe(201);
    expect(await env.DB.prepare("SELECT attachment_id,profile_event_id,profile_seq FROM room_profile_attachments WHERE room_id = ?").bind(groupRoom).first())
      .toEqual({ attachment_id: avatarId, profile_event_id: avatarEvent.event_id, profile_seq: 3 });
    expect(await env.DB.prepare("SELECT committed_event_id FROM attachments WHERE attachment_id = ?").bind(avatarId).first()).toEqual({ committed_event_id: avatarEvent.event_id });
    const avatarObject = await env.DB.prepare("SELECT object_key,uploader_user_id,ciphertext_bytes FROM attachments WHERE attachment_id = ?").bind(avatarId)
      .first<{ object_key: string; uploader_user_id: string; ciphertext_bytes: number }>();
    await env.DB.prepare(`INSERT INTO retention_object_deletions
      (object_key,object_type,object_id,owner_user_id,ciphertext_bytes,requested_at,attempts,last_error)
      VALUES (?,'attachment',?,?,?,?,0,NULL)`).bind(avatarObject!.object_key, avatarId, avatarObject!.uploader_user_id, avatarObject!.ciphertext_bytes, Date.now()).run();
    expect(await processRetentionObjectDeletions(env as unknown as Env)).toBe(0);
    expect(await env.DB.prepare("SELECT object_key FROM retention_object_deletions WHERE object_key = ?").bind(avatarObject!.object_key).first()).toBeNull();
    expect(await env.ARCHIVE.get(avatarObject!.object_key)).not.toBeNull();
    await env.DB.prepare(`INSERT INTO attachment_deletions
      (attachment_id,object_key,uploader_user_id,ciphertext_bytes,delete_event_id,requested_at,attempts,last_error)
      VALUES (?,?,?,?,?,?,0,NULL)`).bind(avatarId, avatarObject!.object_key, avatarObject!.uploader_user_id,
        avatarObject!.ciphertext_bytes, avatarEvent.event_id, Date.now()).run();
    expect(await processPendingAttachmentDeletions(env as unknown as Env)).toBe(0);
    expect(await env.DB.prepare("SELECT attachment_id FROM attachment_deletions WHERE attachment_id = ?").bind(avatarId).first()).toBeNull();
    expect(await env.ARCHIVE.get(avatarObject!.object_key)).not.toBeNull();

    const renameUnsigned: Omit<ClientEvent, "signature"> = { ...profileUnsigned, event_id: eventId(), created_at: Date.now(),
      metadata: { mls_epoch: 2, room_profile_avatar_id: avatarId, room_profile_previous_avatar_id: avatarId } };
    const renameEvent = { ...renameUnsigned, signature: b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(renameUnsigned))) };
    const renamed = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(groupRoom)}/events`, { method: "POST", headers, body: JSON.stringify(renameEvent) });
    expect(renamed.status, await renamed.clone().text()).toBe(201);
    expect(await env.DB.prepare("SELECT attachment_id,profile_seq FROM room_profile_attachments WHERE room_id = ?").bind(groupRoom).first()).toEqual({ attachment_id: avatarId, profile_seq: 4 });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(1);

    const removeAvatarUnsigned: Omit<ClientEvent, "signature"> = { ...profileUnsigned, event_id: eventId(), created_at: Date.now(),
      metadata: { mls_epoch: 2, room_profile_avatar_id: null, room_profile_previous_avatar_id: avatarId } };
    const removeAvatarEvent = { ...removeAvatarUnsigned, signature: b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(removeAvatarUnsigned))) };
    const removedAvatar = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(groupRoom)}/events`, { method: "POST", headers, body: JSON.stringify(removeAvatarEvent) });
    expect(removedAvatar.status, await removedAvatar.clone().text()).toBe(201);
    expect(await env.DB.prepare("SELECT attachment_id,profile_seq FROM room_profile_attachments WHERE room_id = ?").bind(groupRoom).first()).toEqual({ attachment_id: null, profile_seq: 5 });
    expect(await env.DB.prepare("SELECT attachment_id FROM attachment_deletions WHERE attachment_id = ?").bind(avatarId).first()).toEqual({ attachment_id: avatarId });
    expect(await processPendingAttachmentDeletions(env as unknown as Env)).toBe(1);
    expect(await env.DB.prepare("SELECT attachment_id FROM attachments WHERE attachment_id = ?").bind(avatarId).first()).toBeNull();
    expect(await env.DB.prepare("SELECT attachment_bytes,attachment_objects FROM user_storage_usage WHERE user_id = ?").bind(alice.user_id).first())
      .toEqual({ attachment_bytes: 0, attachment_objects: 0 });

    const memberProfileUnsigned: Omit<ClientEvent, "signature"> = { ...profileUnsigned, event_id: eventId(), sender: carol.user_id, device_id: carol.device_id, created_at: Date.now() };
    const memberProfile = { ...memberProfileUnsigned, signature: b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, carolDevice.signing.privateKey, canonicalEventBytes(memberProfileUnsigned))) };
    const forbiddenProfile = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(groupRoom)}/events`, {
      method: "POST", headers: { authorization: `Bearer ${carol.access_token}`, "content-type": "application/json" }, body: JSON.stringify(memberProfile),
    });
    expect(forbiddenProfile.status).toBe(403);
    expect(await forbiddenProfile.json()).toMatchObject({ code: "room_profile_forbidden" });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);

    const leaveEndpoint = `https://edgechat.test/api/v1/rooms/${encodeURIComponent(groupRoom)}/leave`;
    const ownerCannotLeave = await SELF.fetch(leaveEndpoint, { method: "POST", headers });
    expect(ownerCannotLeave.status).toBe(409);
    expect(await ownerCannotLeave.json()).toMatchObject({ code: "owner_transfer_required" });
    const carolHeaders = { authorization: `Bearer ${carol.access_token}`, "content-type": "application/json" };
    const leave = await SELF.fetch(leaveEndpoint, { method: "POST", headers: carolHeaders });
    expect(leave.status, await leave.clone().text()).toBe(202);
    const leaveRequest = await leave.json() as { request_id: string };
    const duplicateLeave = await SELF.fetch(leaveEndpoint, { method: "POST", headers: carolHeaders });
    expect(await duplicateLeave.json()).toMatchObject({ request_id: leaveRequest.request_id, status: "pending" });
    expect(await (await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(groupRoom)}`, { headers: carolHeaders })).json())
      .toMatchObject({ room: { leave_status: "pending" } });
    expect(await (await SELF.fetch("https://edgechat.test/api/v1/room-leave-tasks", { headers })).json())
      .toEqual({ tasks: [{ request_id: leaveRequest.request_id, room_id: groupRoom, target_user_id: carol.user_id, target_device_ids: [carol.device_id] }] });
    expect(await (await SELF.fetch("https://edgechat.test/api/v1/room-leave-tasks", { headers: { authorization: `Bearer ${bob.access_token}` } })).json())
      .toEqual({ tasks: [] });

    const blockedMessageUnsigned: Omit<ClientEvent, "signature"> = { ...memberProfileUnsigned, event_id: eventId(), type: "message.text", ciphertext: "opaque-message", created_at: Date.now() };
    const blockedMessage = { ...blockedMessageUnsigned, signature: b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, carolDevice.signing.privateKey, canonicalEventBytes(blockedMessageUnsigned))) };
    const blockedMessageResponse = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(groupRoom)}/events`, {
      method: "POST", headers: carolHeaders, body: JSON.stringify(blockedMessage),
    });
    expect(blockedMessageResponse.status).toBe(409);
    expect(await blockedMessageResponse.json()).toMatchObject({ code: "room_leave_pending" });
    const blockedAttachment = await SELF.fetch("https://edgechat.test/api/v1/attachments", {
      method: "POST", headers: { authorization: `Bearer ${carol.access_token}`, "x-room-id": groupRoom, "x-attachment-id": newAttachmentId(), "content-length": "4", "x-content-sha256": await ciphertextDigest(new Uint8Array([1, 2, 3, 4])) }, body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(blockedAttachment.status).toBe(409);
    expect(await blockedAttachment.json()).toMatchObject({ code: "room_leave_pending" });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);

    const removeUnsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: groupRoom, sender: alice.user_id, device_id: alice.device_id,
      type: "control.group.commit", created_at: Date.now(), ciphertext: "opaque-remove-member-commit",
      metadata: { mls_epoch: 3, membership_action: "remove", target_user_id: carol.user_id,
        target_device_ids: [carol.device_id], leave_request_id: leaveRequest.request_id },
    };
    const removeEvent = { ...removeUnsigned, signature: b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(removeUnsigned))) };
    const removeEndpoint = `https://edgechat.test/api/v1/rooms/${encodeURIComponent(groupRoom)}/members/${encodeURIComponent(carol.user_id)}`;
    expect((await SELF.fetch(leaveEndpoint, { method: "DELETE", headers: carolHeaders })).status).toBe(204);
    const cancelledCommit = await SELF.fetch(removeEndpoint, { method: "DELETE", headers, body: JSON.stringify({ event: removeEvent }) });
    expect(cancelledCommit.status).toBe(409);
    expect(await cancelledCommit.json()).toMatchObject({ code: "room_leave_cancelled" });
    expect(await (await SELF.fetch("https://edgechat.test/api/v1/room-leave-tasks", { headers })).json()).toEqual({ tasks: [] });

    const reopened = await SELF.fetch(leaveEndpoint, { method: "POST", headers: carolHeaders });
    expect(await reopened.json()).toMatchObject({ request_id: leaveRequest.request_id, status: "pending" });
    await env.DB.prepare("UPDATE room_leave_requests SET status = 'processing', commit_event_id = ? WHERE request_id = ?")
      .bind(removeEvent.event_id, leaveRequest.request_id).run();
    const lateCancellation = await SELF.fetch(leaveEndpoint, { method: "DELETE", headers: carolHeaders });
    expect(lateCancellation.status).toBe(409);
    expect(await lateCancellation.json()).toMatchObject({ code: "room_leave_processing" });
    const removed = await SELF.fetch(removeEndpoint, { method: "DELETE", headers, body: JSON.stringify({ event: removeEvent }) });
    expect(removed.status, await removed.clone().text()).toBe(200);
    expect(await removed.json()).toMatchObject({ user_id: carol.user_id, epoch: 3 });
    const removalRetry = await SELF.fetch(removeEndpoint, { method: "DELETE", headers, body: JSON.stringify({ event: removeEvent }) });
    expect(removalRetry.status, await removalRetry.clone().text()).toBe(200);
    expect(await removalRetry.json()).toMatchObject({ event: { event_id: removeEvent.event_id } });
    expect(await env.DB.prepare("SELECT removed_at FROM room_members WHERE room_id = ? AND user_id = ?").bind(groupRoom, carol.user_id).first<{ removed_at: number }>())
      .toMatchObject({ removed_at: expect.any(Number) });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM room_device_keys WHERE room_id = ? AND device_id = ?").bind(groupRoom, carol.device_id).first()).toEqual({ count: 0 });
    expect(await env.DB.prepare("SELECT status FROM room_leave_requests WHERE request_id = ?").bind(leaveRequest.request_id).first()).toEqual({ status: "complete" });
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(groupRoom)}`, { headers: carolHeaders })).status).toBe(404);

    const transferUnsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: groupRoom, sender: alice.user_id, device_id: alice.device_id,
      type: "control.owner.transfer", created_at: Date.now(), ciphertext: "opaque-encrypted-owner-transfer",
      metadata: { mls_epoch: 3, target_user_id: bob.user_id },
    };
    const transferEvent = { ...transferUnsigned, signature: b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(transferUnsigned))) };
    const transferEndpoint = `https://edgechat.test/api/v1/rooms/${encodeURIComponent(groupRoom)}/events`;
    const transferred = await SELF.fetch(transferEndpoint, { method: "POST", headers, body: JSON.stringify(transferEvent) });
    expect(transferred.status, await transferred.clone().text()).toBe(201);
    expect(await transferred.json()).toMatchObject({ event: { event_id: transferEvent.event_id, type: "control.owner.transfer" } });
    expect(await env.DB.prepare("SELECT user_id,role FROM room_members WHERE room_id = ? AND removed_at IS NULL ORDER BY user_id").bind(groupRoom).all())
      .toMatchObject({ results: [{ user_id: bob.user_id, role: "owner" }, { user_id: alice.user_id, role: "member" }] });
    const transferRetry = await SELF.fetch(transferEndpoint, { method: "POST", headers, body: JSON.stringify(transferEvent) });
    expect(transferRetry.status, await transferRetry.clone().text()).toBe(200);
    expect(await transferRetry.json()).toMatchObject({ event: { event_id: transferEvent.event_id } });
    const formerOwnerProfileUnsigned: Omit<ClientEvent, "signature"> = { ...profileUnsigned, event_id: eventId(), created_at: Date.now(), metadata: { mls_epoch: 3, room_profile_avatar_id: null, room_profile_previous_avatar_id: null } };
    const formerOwnerProfile = { ...formerOwnerProfileUnsigned, signature: b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(formerOwnerProfileUnsigned))) };
    const formerOwnerProfileResponse = await SELF.fetch(transferEndpoint, { method: "POST", headers, body: JSON.stringify(formerOwnerProfile) });
    expect(formerOwnerProfileResponse.status).toBe(403);
    expect(await formerOwnerProfileResponse.json()).toMatchObject({ code: "room_profile_forbidden" });
    const formerOwnerLeave = await SELF.fetch(leaveEndpoint, { method: "POST", headers });
    expect(formerOwnerLeave.status, await formerOwnerLeave.clone().text()).toBe(202);
    expect(await (await SELF.fetch("https://edgechat.test/api/v1/room-leave-tasks", { headers: { authorization: `Bearer ${bob.access_token}` } })).json())
      .toMatchObject({ tasks: [{ room_id: groupRoom, target_user_id: alice.user_id }] });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
  });

  it("relays one bounded encrypted peer-recovery bundle and deletes it after target acknowledgement", async () => {
    const targetDevice = await device("peer-recovery-target"); const sourceDevice = await device("peer-recovery-source");
    const target = await register("peer_recovery_owner", targetDevice);
    const source = await loginDevice(target.user_id, sourceDevice);
    const targetHeaders = { authorization: `Bearer ${target.access_token}`, "content-type": "application/json" };
    const sourceHeaders = { authorization: `Bearer ${source.access_token}`, "content-type": "application/json" };
    const roomId = "!peer-recovery-room:localhost" as RoomId;
    const claimPackages = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", {
      method: "POST", headers: targetHeaders, body: JSON.stringify({ user_ids: [], room_id: roomId }),
    });
    const packages = await claimPackages.json() as { key_packages: Array<{ claim_id: string; device_id: string }> };
    const create = await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers: targetHeaders, body: JSON.stringify({
      room_id: roomId, kind: "group", purpose: "saved", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1,
      mls_recipients: packages.key_packages.map((item) => item.device_id), mls_claim_ids: packages.key_packages.map((item) => item.claim_id),
    }) });
    expect(create.status, await create.clone().text()).toBe(201);
    await env.DB.prepare("UPDATE rooms SET current_seq = 3, retention_floor_seq = 3 WHERE room_id = ?").bind(roomId).run();

    const requested = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/peer-recovery`, {
      method: "POST", headers: targetHeaders, body: JSON.stringify({ after_seq: 0, through_seq: 3 }),
    });
    expect(requested.status, await requested.clone().text()).toBe(201);
    const recoveryId = (await requested.json() as { recovery: { recovery_id: string } }).recovery.recovery_id;

    const queue = await SELF.fetch("https://edgechat.test/api/v1/peer-recoveries", { headers: { authorization: `Bearer ${source.access_token}` } });
    expect(await queue.json()).toMatchObject({ recoveries: [{ recovery_id: recoveryId, room_id: roomId, target_device_id: target.device_id,
      after_seq: 0, through_seq: 3, encryption_key: { kty: "EC", crv: "P-256" } }] });
    const claimed = await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}/claim`, { method: "POST", headers: sourceHeaders });
    expect(claimed.status, await claimed.clone().text()).toBe(200);
    const lease = await claimed.json() as { token: string };
    const opaque = new Uint8Array([0x45, 0x43, 0x52, 0x45, 1, 9, 8, 7]);
    const opaqueDigest = await ciphertextDigest(opaque);
    const wrongDigest = await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}/bundle`, {
      method: "PUT", headers: { authorization: `Bearer ${source.access_token}`, "x-peer-recovery-token": lease.token,
        "x-content-sha256": b64url(new Uint8Array(32).buffer), "content-type": "application/vnd.edgechat.room-recovery",
        "content-length": String(opaque.length) }, body: opaque,
    });
    expect(wrongDigest.status).toBe(400);
    expect(await wrongDigest.json()).toMatchObject({ code: "invalid_peer_recovery_digest" });
    expect((await env.ARCHIVE.list({ prefix: "room-recovery/" })).objects).toHaveLength(0);
    const uploaded = await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}/bundle`, {
      method: "PUT", headers: { authorization: `Bearer ${source.access_token}`, "x-peer-recovery-token": lease.token,
        "x-content-sha256": opaqueDigest, "content-type": "application/vnd.edgechat.room-recovery", "content-length": String(opaque.length) }, body: opaque,
    });
    expect(uploaded.status, await uploaded.clone().text()).toBe(201);
    expect((await env.ARCHIVE.list({ prefix: "room-recovery/" })).objects).toHaveLength(1);
    let retryBodyCancelled = false;
    const retryBody = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) { controller.enqueue(new Uint8Array(opaque.length).fill(255)); },
      cancel() { retryBodyCancelled = true; },
    });
    const retryContext = createExecutionContext();
    const retryRequest = new Request(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}/bundle`, {
      method: "PUT", headers: { authorization: `Bearer ${source.access_token}`, "x-peer-recovery-token": lease.token,
        "x-content-sha256": opaqueDigest, "content-type": "application/vnd.edgechat.room-recovery", "content-length": String(opaque.length) }, body: retryBody,
    }) as Parameters<typeof worker.fetch>[0];
    const committedRetry = await worker.fetch(retryRequest, env as unknown as Env, retryContext);
    await waitOnExecutionContext(retryContext);
    expect(committedRetry.status).toBe(200);
    expect(retryBodyCancelled).toBe(true);
    expect(Array.from(new Uint8Array(await (await env.ARCHIVE.get((await env.ARCHIVE.list({ prefix: "room-recovery/" })).objects[0]!.key))!.arrayBuffer())))
      .toEqual(Array.from(opaque));
    const readyStatus = await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}`, { headers: targetHeaders });
    expect(await readyStatus.json()).toMatchObject({ recovery: { status: "ready", source_device_id: source.device_id,
      source_encryption_key: { kty: "EC", crv: "P-256" } } });
    expect(await env.DB.prepare("SELECT archive_bytes,archive_objects FROM user_storage_usage WHERE user_id = ?").bind(target.user_id).first())
      .toMatchObject({ archive_bytes: opaque.length, archive_objects: 1 });

    const sourceDownload = await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}/bundle`, { headers: { authorization: `Bearer ${source.access_token}` } });
    expect(sourceDownload.status).toBe(404);
    const recoveryObjectKey = (await env.ARCHIVE.list({ prefix: `room-recovery/${recoveryId}/` })).objects[0]!.key;
    await env.ARCHIVE.put(recoveryObjectKey, opaque, { customMetadata: { sha256: b64url(new Uint8Array(32).buffer) } });
    const corrupted = await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}/bundle`, { headers: { authorization: `Bearer ${target.access_token}` } });
    expect(corrupted.status).toBe(503);
    expect(await corrupted.json()).toMatchObject({ code: "peer_recovery_restarted" });
    expect(await env.ARCHIVE.get(recoveryObjectKey)).toBeNull();
    expect(await env.DB.prepare("SELECT status,source_device_id,object_key,ciphertext_bytes,ciphertext_sha256 FROM room_peer_recoveries WHERE recovery_id = ?")
      .bind(recoveryId).first()).toEqual({ status: "pending", source_device_id: null, object_key: null, ciphertext_bytes: null, ciphertext_sha256: null });
    expect(await env.DB.prepare("SELECT archive_bytes,archive_objects FROM user_storage_usage WHERE user_id = ?").bind(target.user_id).first())
      .toMatchObject({ archive_bytes: 0, archive_objects: 0 });
    expect(await env.DB.prepare("SELECT payload FROM sync_log WHERE event_id LIKE 'peer-recovery-retry:%' AND recipient_user_id = ?")
      .bind(target.user_id).first()).toEqual({
      payload: JSON.stringify({ type: "room.peer_recovery.requested", recovery_id: recoveryId, room_id: roomId }),
    });
    const repairQueue = await SELF.fetch("https://edgechat.test/api/v1/peer-recoveries", { headers: { authorization: `Bearer ${source.access_token}` } });
    expect(await repairQueue.json()).toMatchObject({ recoveries: [{ recovery_id: recoveryId, status: "pending" }] });
    const repairLease = await (await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}/claim`, {
      method: "POST", headers: sourceHeaders,
    })).json() as { token: string };
    const repairedUpload = await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}/bundle`, {
      method: "PUT", headers: { authorization: `Bearer ${source.access_token}`, "x-peer-recovery-token": repairLease.token,
        "x-content-sha256": opaqueDigest, "content-type": "application/vnd.edgechat.room-recovery", "content-length": String(opaque.length) }, body: opaque,
    });
    expect(repairedUpload.status, await repairedUpload.clone().text()).toBe(201);
    const repairedObjectKey = (await env.ARCHIVE.list({ prefix: `room-recovery/${recoveryId}/` })).objects[0]!.key;
    await env.ARCHIVE.delete(repairedObjectKey);
    const missing = await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}/bundle`, { headers: { authorization: `Bearer ${target.access_token}` } });
    expect(missing.status).toBe(503);
    expect(await missing.json()).toMatchObject({ code: "peer_recovery_restarted" });
    const circuitOpen = await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}/bundle`, { headers: { authorization: `Bearer ${target.access_token}` } });
    expect(circuitOpen.status).toBe(404);
    expect(await env.DB.prepare("SELECT archive_bytes,archive_objects FROM user_storage_usage WHERE user_id = ?").bind(target.user_id).first())
      .toMatchObject({ archive_bytes: 0, archive_objects: 0 });
    const missingLease = await (await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}/claim`, {
      method: "POST", headers: sourceHeaders,
    })).json() as { token: string };
    const missingRepair = await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}/bundle`, {
      method: "PUT", headers: { authorization: `Bearer ${source.access_token}`, "x-peer-recovery-token": missingLease.token,
        "x-content-sha256": opaqueDigest, "content-type": "application/vnd.edgechat.room-recovery", "content-length": String(opaque.length) }, body: opaque,
    });
    expect(missingRepair.status, await missingRepair.clone().text()).toBe(201);
    const downloaded = await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}/bundle`, { headers: { authorization: `Bearer ${target.access_token}` } });
    expect(downloaded.status).toBe(200);
    expect(Array.from(new Uint8Array(await downloaded.arrayBuffer()))).toEqual(Array.from(opaque));
    const acknowledged = await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${recoveryId}/bundle`, { method: "DELETE", headers: { authorization: `Bearer ${target.access_token}` } });
    expect(acknowledged.status).toBe(204);
    expect((await env.ARCHIVE.list({ prefix: "room-recovery/" })).objects).toHaveLength(0);
    expect(await env.DB.prepare("SELECT status,object_key,ciphertext_bytes FROM room_peer_recoveries WHERE recovery_id = ?").bind(recoveryId).first())
      .toEqual({ status: "complete", object_key: null, ciphertext_bytes: null });
    expect(await env.DB.prepare("SELECT archive_bytes,archive_objects FROM user_storage_usage WHERE user_id = ?").bind(target.user_id).first())
      .toMatchObject({ archive_bytes: 0, archive_objects: 0 });

    const retried = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/peer-recovery`, {
      method: "POST", headers: targetHeaders, body: JSON.stringify({ after_seq: 0, through_seq: 3 }),
    });
    const retriedId = (await retried.json() as { recovery: { recovery_id: string } }).recovery.recovery_id;
    const retriedLease = await (await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${retriedId}/claim`, { method: "POST", headers: sourceHeaders })).json() as { token: string };
    const retriedTokenHash = await ciphertextDigest(new TextEncoder().encode(retriedLease.token));
    const retriedObjectKey = `room-recovery/${retriedId}/${retriedTokenHash.slice(0, 24)}.bin`;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO pending_r2_writes
        (object_key,owner_user_id,kind,expected_bytes,room_id,content_sha256,created_at,attempts,last_error)
        VALUES (?,?,'archive',?,?,?,?,0,NULL)`).bind(retriedObjectKey, target.user_id, opaque.length, roomId, opaqueDigest, Date.now()),
      env.DB.prepare("UPDATE user_storage_usage SET archive_bytes = archive_bytes + ?, archive_objects = archive_objects + 1, updated_at = ? WHERE user_id = ?")
        .bind(opaque.length, Date.now(), target.user_id),
    ]);
    await env.ARCHIVE.put(retriedObjectKey, opaque, { customMetadata: { recovery_id: retriedId, room_id: roomId,
      source_device_id: source.device_id, target_device_id: target.device_id, after_seq: "0", through_seq: "3", sha256: opaqueDigest } });
    let stagedRetryCancelled = false;
    const stagedRetryBody = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) { controller.enqueue(new Uint8Array(opaque.length).fill(254)); },
      cancel() { stagedRetryCancelled = true; },
    });
    const stagedRetryContext = createExecutionContext();
    const stagedRetryRequest = new Request(`https://edgechat.test/api/v1/peer-recoveries/${retriedId}/bundle`, {
      method: "PUT", headers: { authorization: `Bearer ${source.access_token}`, "x-peer-recovery-token": retriedLease.token,
        "x-content-sha256": opaqueDigest, "content-type": "application/vnd.edgechat.room-recovery", "content-length": String(opaque.length) }, body: stagedRetryBody,
    }) as Parameters<typeof worker.fetch>[0];
    const retriedUpload = await worker.fetch(stagedRetryRequest, env as unknown as Env, stagedRetryContext);
    await waitOnExecutionContext(stagedRetryContext);
    expect(retriedUpload.status).toBe(201);
    expect(stagedRetryCancelled).toBe(true);
    expect(new Uint8Array(await (await env.ARCHIVE.get(retriedObjectKey))!.arrayBuffer())).toEqual(opaque);
    expect(await env.DB.prepare("SELECT object_key FROM pending_r2_writes WHERE object_key = ?").bind(retriedObjectKey).first()).toBeNull();
    expect(await env.DB.prepare("SELECT ciphertext_sha256 FROM room_peer_recoveries WHERE recovery_id = ?").bind(retriedId).first())
      .toEqual({ ciphertext_sha256: opaqueDigest });
    const cancelled = await SELF.fetch(`https://edgechat.test/api/v1/peer-recoveries/${retriedId}`, { method: "DELETE", headers: targetHeaders });
    expect(cancelled.status).toBe(204);
    expect((await env.ARCHIVE.list({ prefix: "room-recovery/" })).objects).toHaveLength(0);
    expect(await env.DB.prepare("SELECT status,object_key,ciphertext_bytes FROM room_peer_recoveries WHERE recovery_id = ?").bind(retriedId).first())
      .toEqual({ status: "cancelled", object_key: null, ciphertext_bytes: null });
    expect(await env.DB.prepare("SELECT archive_bytes,archive_objects FROM user_storage_usage WHERE user_id = ?").bind(target.user_id).first())
      .toMatchObject({ archive_bytes: 0, archive_objects: 0 });
  });

  it("expires abandoned ready peer-recovery objects with exact-key cleanup", async () => {
    const now = Date.now(); const objectKey = "room-recovery/expired/object.bin";
    const currentDevice = await device("peer-recovery-expiry-device"); const account = await register("peer_recovery_expiry", currentDevice);
    const roomId = "!peer-recovery-expiry:localhost";
    await env.DB.prepare("INSERT INTO rooms (room_id,home_server,kind,purpose,name,current_seq,mls_epoch,created_by,created_at,retention_floor_seq,retention_generation) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .bind(roomId, "localhost", "group", "chat", null, 1, 1, account.user_id, now, 1, 1).run();
    await env.DB.prepare(`INSERT INTO user_storage_usage
      (user_id, attachment_bytes, archive_bytes, attachment_objects, archive_objects, updated_at)
      VALUES (?, 0, 4, 0, 1, ?)
      ON CONFLICT(user_id) DO UPDATE SET archive_bytes = 4, archive_objects = 1, updated_at = excluded.updated_at`)
      .bind(account.user_id, now).run();
    await env.ARCHIVE.put(objectKey, new Uint8Array([1, 2, 3, 4]));
    await env.DB.prepare(`INSERT INTO room_peer_recoveries
      (recovery_id,room_id,user_id,target_device_id,source_device_id,after_seq,through_seq,status,lease_token_hash,lease_expires_at,object_key,ciphertext_bytes,created_at,expires_at,updated_at,completed_at)
      VALUES ('expired-recovery',?,?,?,?,0,1,'ready',NULL,NULL,?,4,?,?,?,NULL)`)
      .bind(roomId, account.user_id, account.device_id, account.device_id, objectKey, now - 2, now - 1, now - 1).run();
    expect(await cleanupExpiredRoomPeerRecoveries(env, now)).toBe(1);
    expect(await env.ARCHIVE.get(objectKey)).toBeNull();
    expect(await env.DB.prepare("SELECT status FROM room_peer_recoveries WHERE recovery_id = 'expired-recovery'").first()).toEqual({ status: "cancelled" });
    expect(await env.DB.prepare("SELECT archive_bytes,archive_objects FROM user_storage_usage WHERE user_id = ?").bind(account.user_id).first())
      .toMatchObject({ archive_bytes: 0, archive_objects: 0 });
  });

  it("bounds archive metadata around the requested history cursor without reading R2", async () => {
    const currentDevice = await device("history-window-device");
    const account = await register("history_window", currentDevice);
    const roomId = "!history-window-room:localhost" as RoomId;
    expect((await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }),
    })).status).toBe(201);
    const starts = [1, 100, 200, 300, 400, 500];
    await env.DB.batch(starts.map((start) => env.DB.prepare(
      "INSERT INTO archive_segments (segment_id,room_id,start_seq,end_seq,object_key,byte_size,created_at) VALUES (?,?,?,?,?,?,?)",
    ).bind(`segment-${start}`, roomId, start, start + 99, `rooms/history/${start}.bin`, 1_024, start)));
    await env.DB.prepare("UPDATE rooms SET current_seq = 599 WHERE room_id = ?").bind(roomId).run();

    const response = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/history?before_seq=450&limit=50`, { headers: { authorization: `Bearer ${account.access_token}` } });
    expect(response.status).toBe(200);
    const body = await response.json() as { segments: Array<{ start_seq: number }>; events: unknown[] };
    expect(body.events).toEqual([]);
    expect(body.segments.map((segment) => segment.start_seq)).toEqual([400, 300, 200, 100]);
    const plan = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/archive-plan?after_seq=99&through_seq=350`, { headers: { authorization: `Bearer ${account.access_token}` } });
    expect(plan.status, await plan.clone().text()).toBe(200);
    expect(await plan.json()).toMatchObject({ has_more: false, segments: [
      { start_seq: 1, end_seq: 100 }, { start_seq: 100, end_seq: 199 },
      { start_seq: 200, end_seq: 299 }, { start_seq: 300, end_seq: 399 },
    ] });
    await env.DB.prepare("UPDATE rooms SET retention_floor_seq = 150 WHERE room_id = ?").bind(roomId).run();
    const intentionallyDeleted = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/archive-plan?after_seq=99&through_seq=350`, { headers: { authorization: `Bearer ${account.access_token}` } });
    expect(intentionallyDeleted.status).toBe(410);
    expect(await intentionallyDeleted.json()).toMatchObject({ code: "device_history_transfer_required" });
    const staleSegment = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/segments/segment-1`, { headers: { authorization: `Bearer ${account.access_token}`, range: "bytes=0-39" } });
    expect(staleSegment.status).toBe(410);
    expect(await staleSegment.json()).toMatchObject({ code: "history_intentionally_deleted" });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
  });

  it("repairs accidentally missing D1 ciphertext and its original attachment binding without creating R2 objects", async () => {
    const currentDevice = await device("repair-device");
    const account = await register("repair_owner", currentDevice);
    const roomId = "!repair-room-00001:localhost" as RoomId;
    const headers = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };
    expect((await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers,
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }) })).status).toBe(201);
    const unrelatedDevice = await device("unrelated-room-device");
    const unrelated = await register("unrelated_room_owner", unrelatedDevice);
    const unrelatedRoomId = "!unrelated-room-01:localhost" as RoomId;
    expect((await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers: { authorization: `Bearer ${unrelated.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: unrelatedRoomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }) })).status).toBe(201);
    const archiveDevices = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/devices`, { headers });
    expect(archiveDevices.status, await archiveDevices.clone().text()).toBe(200);
    expect(await archiveDevices.json()).toMatchObject({ devices: [{ device_id: account.device_id, user_id: account.user_id, display_name: "repair-device", kind: "user", signing_key: { kty: "EC", crv: "P-256" }, encryption_key: { kty: "EC", crv: "P-256" }, revoked_at: null }] });
    const historicalDevice = await device("repair-revoked-device"); const historicalAt = Date.now() - 1;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO devices (device_id,user_id,display_name,signing_key,encryption_key,created_at,last_seen_at,revoked_at) VALUES (?,?,?,?,?,?,?,?)")
        .bind(historicalDevice.id, account.user_id, historicalDevice.body.display_name, historicalDevice.body.signing_key, historicalDevice.body.encryption_key, historicalAt, historicalAt, historicalAt),
      env.DB.prepare("INSERT INTO room_devices (room_id,device_id,user_id,joined_epoch,joined_seq,removed_epoch,created_at,removed_at) VALUES (?,?,?,1,0,2,?,?)")
        .bind(roomId, historicalDevice.id, account.user_id, historicalAt, historicalAt),
    ]);
    const signingKeys = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/signing-keys`, { headers });
    expect(signingKeys.status, await signingKeys.clone().text()).toBe(200);
    const signingKeyBody = await signingKeys.json() as { keys: Array<{ device_id: string; user_id: string; signing_key: JsonWebKey }> };
    expect(signingKeyBody.keys).toHaveLength(2);
    expect(signingKeyBody.keys).toEqual(expect.arrayContaining([
      expect.objectContaining({ device_id: account.device_id, user_id: account.user_id, signing_key: expect.objectContaining({ kty: "EC", crv: "P-256" }) }),
      expect.objectContaining({ device_id: historicalDevice.id, user_id: account.user_id, signing_key: expect.objectContaining({ kty: "EC", crv: "P-256" }) }),
    ]));
    const attachmentUploadBody = new Uint8Array([7, 8, 9]);
    const attachmentUpload = await SELF.fetch("https://edgechat.test/api/v1/attachments", {
      method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "3", "x-content-sha256": await ciphertextDigest(attachmentUploadBody) }, body: attachmentUploadBody,
    });
    expect(attachmentUpload.status, await attachmentUpload.clone().text()).toBe(201);
    const attachmentId = (await attachmentUpload.json() as { attachment_id: string }).attachment_id;
    const unsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: roomId, sender: account.user_id, device_id: account.device_id,
      type: "message.file", created_at: Date.now(), ciphertext: "repairable-ciphertext", metadata: { mls_epoch: 1, attachment_id: attachmentId },
    };
    const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, currentDevice.signing.privateKey, canonicalEventBytes(unsigned)));
    const sent = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, {
      method: "POST", headers, body: JSON.stringify({ ...unsigned, signature }),
    });
    expect(sent.status, await sent.clone().text()).toBe(201);
    const accepted = (await sent.json() as { event: ClientEvent & { seq: number; acceptance_receipt: { retention_generation: number } } }).event;
    expect(accepted.acceptance_receipt).toMatchObject({ retention_generation: 1 });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(1);
    await env.DB.prepare("DELETE FROM room_events WHERE room_id = ? AND seq = 1").bind(roomId).run();
    expect(await env.DB.prepare("SELECT committed_event_id FROM attachments WHERE attachment_id = ?").bind(attachmentId).first()).toEqual({ committed_event_id: null });

    expect(await auditRoomHistory(env)).toEqual({ rooms: 1, ranges: 1, gaps: 1 });
    const advertised = await SELF.fetch("https://edgechat.test/api/v1/repair/jobs", { headers });
    expect(advertised.status).toBe(200);
    expect(await advertised.json()).toMatchObject({ jobs: [{ room_id: roomId, start_seq: 1, end_seq: 1, missing_count: 1 }] });

    const leaseResponse = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/repair/lease`, {
      method: "POST", headers, body: JSON.stringify({ start_seq: 1, end_seq: 1 }),
    });
    expect(leaseResponse.status, await leaseResponse.clone().text()).toBe(201);
    const lease = await leaseResponse.json() as { token: string; generation: number; missing_sequences: number[] };
    expect(lease).toMatchObject({ generation: 1, missing_sequences: [1] });

    const tampered = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/repair/events`, {
      method: "POST", headers, body: JSON.stringify({ token: lease.token, generation: lease.generation, events: [{ ...accepted, ciphertext: "tampered" }] }),
    });
    expect(tampered.status).toBe(400);
    expect(await tampered.json()).toMatchObject({ code: "invalid_repair_receipt" });

    const released = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/repair/lease`, {
      method: "DELETE", headers: { ...headers, "x-repair-token": lease.token, "x-repair-outcome": "local_incomplete" },
    });
    expect(released.status).toBe(204);
    expect(await (await SELF.fetch("https://edgechat.test/api/v1/repair/jobs", { headers })).json()).toMatchObject({ jobs: [] });
    const retryLeaseResponse = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/repair/lease`, {
      method: "POST", headers, body: JSON.stringify({ start_seq: 1, end_seq: 1 }),
    });
    expect(retryLeaseResponse.status).toBe(201);
    const retryLease = await retryLeaseResponse.json() as { token: string; generation: number };

    const remoteRepairEventId = eventId("remote.test");
    const remoteRepair = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/repair/events`, {
      method: "POST", headers, body: JSON.stringify({ token: retryLease.token, generation: retryLease.generation, events: [{
        ...accepted, event_id: remoteRepairEventId, acceptance_receipt: { ...accepted.acceptance_receipt, event_id: remoteRepairEventId },
      }] }),
    });
    expect(remoteRepair.status).toBe(400);
    expect(await remoteRepair.json()).toMatchObject({ code: "federation_disabled" });

    const repaired = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/repair/events`, {
      method: "POST", headers, body: JSON.stringify({ token: retryLease.token, generation: retryLease.generation, events: [accepted] }),
    });
    expect(repaired.status, await repaired.clone().text()).toBe(200);
    expect(await repaired.json()).toEqual({ restored_do_events: 0, restored_d1_events: 1, complete: true, missing_sequences: [] });
    const restored = await env.DB.prepare("SELECT event_json FROM room_events WHERE room_id = ? AND seq = 1").bind(roomId).first<{ event_json: string }>();
    expect(JSON.parse(restored!.event_json)).toEqual(accepted);
    expect(await env.DB.prepare("SELECT committed_event_id, committed_seq FROM attachments WHERE attachment_id = ?").bind(attachmentId).first()).toEqual({ committed_event_id: unsigned.event_id, committed_seq: 1 });
    expect((await env.DB.prepare("SELECT count(*) AS count FROM history_repair_jobs WHERE room_id = ?").bind(roomId).first<{ count: number }>())?.count).toBe(0);
    expect((await env.ARCHIVE.list()).objects).toHaveLength(1);
  });

  it("restores a missing R2 attachment from a device-cached, digest-verified ciphertext without changing quota", async () => {
    const currentDevice = await device("attachment-repair-device");
    const account = await register("attachment_repair_owner", currentDevice);
    const roomId = "!attachment-repair-room:localhost" as RoomId;
    const headers = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };
    expect((await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers,
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }) })).status).toBe(201);

    const missingDigest = await SELF.fetch("https://edgechat.test/api/v1/attachments", {
      method: "POST",
      headers: { authorization: `Bearer ${account.access_token}`, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "4" },
      body: new Uint8Array([11, 22, 33, 44]),
    });
    expect(missingDigest.status).toBe(400);
    expect(await missingDigest.json()).toMatchObject({ code: "attachment_digest_required" });

    const missingIdBody = new Uint8Array([11, 22, 33, 44]);
    const missingId = await SELF.fetch("https://edgechat.test/api/v1/attachments", {
      method: "POST",
      headers: { authorization: `Bearer ${account.access_token}`, "x-room-id": roomId, "content-length": "4", "x-content-sha256": await ciphertextDigest(missingIdBody) },
      body: missingIdBody,
    });
    expect(missingId.status).toBe(400);
    expect(await missingId.json()).toMatchObject({ code: "invalid_attachment_id" });

    const malformedDigest = await SELF.fetch("https://edgechat.test/api/v1/attachments", {
      method: "POST",
      headers: { authorization: `Bearer ${account.access_token}`, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "4", "x-content-sha256": "not-a-digest" },
      body: new Uint8Array([11, 22, 33, 44]),
    });
    expect(malformedDigest.status).toBe(400);
    expect(await malformedDigest.json()).toMatchObject({ code: "invalid_attachment_digest" });

    const wrongDigest = await SELF.fetch("https://edgechat.test/api/v1/attachments", {
      method: "POST",
      headers: { authorization: `Bearer ${account.access_token}`, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "4", "x-content-sha256": b64url(new Uint8Array(32).buffer) },
      body: new Uint8Array([11, 22, 33, 44]),
    });
    expect(wrongDigest.status).toBe(400);
    expect(await wrongDigest.json()).toMatchObject({ code: "invalid_attachment_digest" });

    const lengthMismatchBody = new Uint8Array([11, 22, 33, 44]);
    const lengthMismatch = await SELF.fetch("https://edgechat.test/api/v1/attachments", {
      method: "POST",
      headers: { authorization: `Bearer ${account.access_token}`, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "3", "x-content-sha256": await ciphertextDigest(lengthMismatchBody) },
      body: lengthMismatchBody,
    });
    expect(lengthMismatch.status).toBe(400);
    expect(await lengthMismatch.json()).toMatchObject({ code: "invalid_attachment_length" });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
    expect((await env.DB.prepare("SELECT count(*) AS count FROM pending_r2_writes").first<{ count: number }>())?.count).toBe(0);

    const ciphertext = new Uint8Array([11, 22, 33, 44]);
    const ciphertextHash = b64url(await crypto.subtle.digest("SHA-256", ciphertext));
    const upload = await SELF.fetch("https://edgechat.test/api/v1/attachments", {
      method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": String(ciphertext.byteLength), "x-content-sha256": ciphertextHash }, body: ciphertext,
    });
    expect(upload.status, await upload.clone().text()).toBe(201);
    const attachmentId = (await upload.json() as { attachment_id: string }).attachment_id;
    const unsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: roomId, sender: account.user_id, device_id: account.device_id,
      type: "message.file", created_at: Date.now(), ciphertext: "encrypted-file-envelope", metadata: { mls_epoch: 1, attachment_id: attachmentId },
    };
    const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, currentDevice.signing.privateKey, canonicalEventBytes(unsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, {
      method: "POST", headers, body: JSON.stringify({ ...unsigned, signature }),
    })).status).toBe(201);
    expect((await SELF.fetch(`https://edgechat.test/api/v1/attachments/${attachmentId}/retention-ack`, { method: "POST", headers })).status).toBe(200);

    const attachment = await env.DB.prepare("SELECT object_key, ciphertext_sha256 FROM attachments WHERE attachment_id = ?").bind(attachmentId).first<{ object_key: string; ciphertext_sha256: string }>();
    expect(attachment?.ciphertext_sha256).toBe(ciphertextHash);
    expect(attachment?.ciphertext_sha256).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const usageBefore = await env.DB.prepare("SELECT attachment_bytes, attachment_objects FROM user_storage_usage WHERE user_id = ?").bind(account.user_id).first();
    await env.ARCHIVE.put(attachment!.object_key, new Uint8Array(ciphertext.byteLength), { customMetadata: { room_id: roomId, sha256: "invalid" } });

    const missing = await SELF.fetch(`https://edgechat.test/api/v1/attachments/${attachmentId}`, { headers });
    expect(missing.status).toBe(503);
    expect(await missing.json()).toMatchObject({ code: "attachment_repair_pending" });
    expect(await env.DB.prepare("SELECT attachment_id FROM attachments WHERE attachment_id = ?").bind(attachmentId).first()).toEqual({ attachment_id: attachmentId });
    expect(await env.DB.prepare("SELECT attachment_id, cleanup_pending FROM attachment_repair_jobs WHERE attachment_id = ?").bind(attachmentId).first()).toEqual({ attachment_id: attachmentId, cleanup_pending: 0 });
    expect(await env.ARCHIVE.head(attachment!.object_key)).toBeNull();
    expect(await env.DB.prepare("SELECT attachment_bytes, attachment_objects FROM user_storage_usage WHERE user_id = ?").bind(account.user_id).first()).toEqual(usageBefore);

    await env.ARCHIVE.put(attachment!.object_key, new Uint8Array(ciphertext.byteLength), { customMetadata: { roomId, sha256: "invalid" } });
    const circuitBroken = await SELF.fetch(`https://edgechat.test/api/v1/attachments/${attachmentId}`, { headers });
    expect(circuitBroken.status).toBe(503);
    expect(await circuitBroken.json()).toMatchObject({ code: "attachment_repair_pending" });
    expect(await env.ARCHIVE.head(attachment!.object_key)).not.toBeNull();

    await env.DB.prepare("UPDATE attachment_repair_jobs SET cleanup_pending = 1, updated_at = 1 WHERE attachment_id = ?").bind(attachmentId).run();
    const hiddenJobs = await SELF.fetch("https://edgechat.test/api/v1/attachment-repair/jobs", { headers });
    expect(await hiddenJobs.json()).toMatchObject({ jobs: [] });
    expect((await SELF.fetch(`https://edgechat.test/api/v1/attachments/${attachmentId}/repair/lease`, { method: "POST", headers })).status).toBe(404);
    expect(await processPendingRepairObjectCleanups(env as unknown as Env, Date.now() + 5 * 60 * 1_000)).toEqual({ attempted: 1, completed: 1, failed: 0 });
    expect(await env.ARCHIVE.head(attachment!.object_key)).toBeNull();

    const jobs = await SELF.fetch("https://edgechat.test/api/v1/attachment-repair/jobs", { headers });
    expect(await jobs.json()).toMatchObject({ jobs: [{ attachment_id: attachmentId, ciphertext_bytes: ciphertext.byteLength, ciphertext_sha256: attachment!.ciphertext_sha256 }] });
    const leaseResponse = await SELF.fetch(`https://edgechat.test/api/v1/attachments/${attachmentId}/repair/lease`, { method: "POST", headers });
    expect(leaseResponse.status, await leaseResponse.clone().text()).toBe(201);
    const lease = await leaseResponse.json() as { token: string };
    const tampered = await SELF.fetch(`https://edgechat.test/api/v1/attachments/${attachmentId}/repair`, {
      method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "x-repair-token": lease.token, "content-length": String(ciphertext.byteLength) }, body: new Uint8Array([11, 22, 33, 45]),
    });
    expect(tampered.status).toBe(400);
    expect(await tampered.json()).toMatchObject({ code: "invalid_attachment_digest" });
    expect(await env.ARCHIVE.head(attachment!.object_key)).toBeNull();

    const repaired = await SELF.fetch(`https://edgechat.test/api/v1/attachments/${attachmentId}/repair`, {
      method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "x-repair-token": lease.token, "content-length": String(ciphertext.byteLength) }, body: ciphertext,
    });
    expect(repaired.status, await repaired.clone().text()).toBe(200);
    expect(await repaired.json()).toEqual({ attachment_id: attachmentId, restored: true });
    expect(new Uint8Array(await (await env.ARCHIVE.get(attachment!.object_key))!.arrayBuffer())).toEqual(ciphertext);
    expect(await env.DB.prepare("SELECT attachment_id FROM attachment_repair_jobs WHERE attachment_id = ?").bind(attachmentId).first()).toBeNull();
    expect(await env.DB.prepare("SELECT repair_generation FROM attachments WHERE attachment_id = ?").bind(attachmentId).first()).toEqual({ repair_generation: 1 });

    // Hold one corrupt GET after it has captured generation 1. A second
    // request may detect, clean and repair generation 2, but releasing the
    // stale response must neither reopen a job nor delete the restored bytes.
    await env.ARCHIVE.put(attachment!.object_key, new Uint8Array(ciphertext.byteLength), { customMetadata: { room_id: roomId, sha256: "invalid-again" } });
    let releaseStaleRead!: () => void; let staleReadEntered!: () => void;
    const staleReadGate = new Promise<void>((resolve) => { releaseStaleRead = resolve; });
    const staleReadStarted = new Promise<void>((resolve) => { staleReadEntered = resolve; });
    const delayedArchive = new Proxy(env.ARCHIVE, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (property !== "get") return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          const object = await (target.get as (...values: unknown[]) => Promise<R2ObjectBody | null>)(...args);
          staleReadEntered(); await staleReadGate; return object;
        };
      },
    }) as R2Bucket;
    const staleContext = createExecutionContext();
    const staleRead = worker.fetch(new Request(`https://edgechat.test/api/v1/attachments/${attachmentId}`, { headers }) as Parameters<typeof worker.fetch>[0],
      { ...(env as unknown as Env), ARCHIVE: delayedArchive }, staleContext);
    await staleReadStarted;
    expect((await SELF.fetch(`https://edgechat.test/api/v1/attachments/${attachmentId}`, { headers })).status).toBe(503);
    const secondLeaseResponse = await SELF.fetch(`https://edgechat.test/api/v1/attachments/${attachmentId}/repair/lease`, { method: "POST", headers });
    expect(secondLeaseResponse.status).toBe(201);
    const secondLease = await secondLeaseResponse.json() as { token: string };
    expect((await SELF.fetch(`https://edgechat.test/api/v1/attachments/${attachmentId}/repair`, {
      method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "x-repair-token": secondLease.token, "content-length": String(ciphertext.byteLength) }, body: ciphertext,
    })).status).toBe(200);
    releaseStaleRead();
    expect((await staleRead).status).toBe(503);
    await waitOnExecutionContext(staleContext);
    expect(await env.DB.prepare("SELECT attachment_id FROM attachment_repair_jobs WHERE attachment_id = ?").bind(attachmentId).first()).toBeNull();
    expect(await env.DB.prepare("SELECT repair_generation FROM attachments WHERE attachment_id = ?").bind(attachmentId).first()).toEqual({ repair_generation: 2 });
    expect(new Uint8Array(await (await env.ARCHIVE.get(attachment!.object_key))!.arrayBuffer())).toEqual(ciphertext);
    expect(await env.DB.prepare("SELECT attachment_bytes, attachment_objects FROM user_storage_usage WHERE user_id = ?").bind(account.user_id).first()).toEqual(usageBefore);
  });

  it("restores a missing range-readable archive segment from an acknowledged exact device copy", async () => {
    const currentDevice = await device("archive-repair-device");
    const account = await register("archive_repair_owner", currentDevice);
    const roomId = "!archive-repair-room:localhost" as RoomId;
    const headers = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };
    expect((await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers,
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }) })).status).toBe(201);
    const unsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: roomId, sender: account.user_id, device_id: account.device_id,
      type: "message.text", created_at: Date.now(), ciphertext: "archive-source-ciphertext", metadata: { mls_epoch: 1 },
    };
    const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, currentDevice.signing.privateKey, canonicalEventBytes(unsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, {
      method: "POST", headers, body: JSON.stringify({ ...unsigned, signature }),
    })).status).toBe(201);

    const cancelledSegmentId = "archive_segment_cancel_0001"; const cancelledLeaseToken = "archive_compaction_cancel_0001";
    const cancelledCiphertext = archiveV3Ciphertext(account.device_id, 1, 1); const cancelledDigest = await ciphertextDigest(cancelledCiphertext);
    expect((await env.ROOMS.getByName(roomId).acquireCompactionLease({
      token: cancelledLeaseToken, device_id: account.device_id, segment_id: cancelledSegmentId, start_seq: 1, end_seq: 1, expires_at: Date.now() + 60_000,
    }, Date.now())).acquired).toBe(true);
    const prefixLength = 40 + new DataView(cancelledCiphertext.buffer).getUint32(12);
    let releaseCancelledTail!: () => void; let cancelledPull = 0;
    const cancelledTailGate = new Promise<void>((resolve) => { releaseCancelledTail = resolve; });
    const delayedArchiveBody = new ReadableStream<Uint8Array<ArrayBuffer>>({
      async pull(controller) {
        if (cancelledPull === 0) { cancelledPull += 1; controller.enqueue(cancelledCiphertext.slice(0, prefixLength)); return; }
        if (cancelledPull === 1) { cancelledPull += 1; await cancelledTailGate; controller.enqueue(cancelledCiphertext.slice(prefixLength)); controller.close(); }
      },
    });
    const lateArchiveUpload = SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/segments`, {
      method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "x-segment-id": cancelledSegmentId, "x-compaction-token": cancelledLeaseToken,
        "x-start-seq": "1", "x-end-seq": "1", "content-length": String(cancelledCiphertext.byteLength), "x-content-sha256": cancelledDigest }, body: delayedArchiveBody,
    });
    const cancelledObjectKey = `rooms/${encodeURIComponent(roomId)}/segments/000000000001-${cancelledSegmentId}.bin`;
    await vi.waitFor(async () => expect(await env.DB.prepare("SELECT object_key FROM pending_r2_writes WHERE object_key = ?").bind(cancelledObjectKey).first()).toEqual({ object_key: cancelledObjectKey }));
    // A tab may release its lease before it gets back online. The exact D1
    // write intent must still be enough to abandon this one object without a
    // provider LIST/HEAD request.
    await env.ROOMS.getByName(roomId).releaseCompactionLease(cancelledLeaseToken, account.device_id);
    const cancelled = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/segments/${cancelledSegmentId}/upload`, {
      method: "DELETE", headers: { authorization: `Bearer ${account.access_token}`, "x-compaction-token": cancelledLeaseToken,
        "x-start-seq": "1", "x-end-seq": "1", "x-ciphertext-bytes": String(cancelledCiphertext.byteLength), "x-content-sha256": cancelledDigest },
    });
    expect(await cancelled.json()).toEqual({ segment_id: cancelledSegmentId, state: "abandoned" });
    releaseCancelledTail();
    const cancelledUploadResult = await lateArchiveUpload;
    expect(cancelledUploadResult.status).toBe(409);
    expect(await cancelledUploadResult.json()).toMatchObject({ code: "archive_upload_cancelled" });
    expect(await env.DB.prepare("SELECT segment_id FROM archive_segments WHERE segment_id = ?").bind(cancelledSegmentId).first()).toBeNull();
    expect(await env.DB.prepare("SELECT object_key FROM pending_r2_writes WHERE object_key = ?").bind(cancelledObjectKey).first()).toBeNull();
    expect(await env.ARCHIVE.get(cancelledObjectKey)).toBeNull();
    expect(await env.DB.prepare("SELECT archive_bytes, archive_objects FROM user_storage_usage WHERE user_id = ?").bind(account.user_id).first()).toEqual({ archive_bytes: 0, archive_objects: 0 });

    const segmentId = "archive_segment_repair_0001"; const leaseToken = "archive_compaction_lease_0001";
    const lease = await env.ROOMS.getByName(roomId).acquireCompactionLease({
      token: leaseToken, device_id: account.device_id, segment_id: segmentId, start_seq: 1, end_seq: 1, expires_at: Date.now() + 60_000,
    }, Date.now());
    expect(lease.acquired).toBe(true);
    const legacyUpload = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/segments`, {
      method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "x-segment-id": segmentId, "x-compaction-token": leaseToken,
        "x-start-seq": "1", "x-end-seq": "1", "content-length": "5", "x-content-sha256": await ciphertextDigest(new Uint8Array([1, 2, 3, 4, 5])) }, body: new Uint8Array([1, 2, 3, 4, 5]),
    });
    expect(legacyUpload.status).toBe(400);
    expect(await legacyUpload.json()).toMatchObject({ code: "invalid_segment_envelope" });
    const ciphertext = archiveV3Ciphertext(account.device_id, 1, 1);
    const missingDigest = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/segments`, {
      method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "x-segment-id": segmentId, "x-compaction-token": leaseToken,
        "x-start-seq": "1", "x-end-seq": "1", "content-length": String(ciphertext.byteLength) }, body: ciphertext,
    });
    expect(missingDigest.status).toBe(400);
    expect(await missingDigest.json()).toMatchObject({ code: "archive_digest_required" });
    const wrongDigest = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/segments`, {
      method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "x-segment-id": segmentId, "x-compaction-token": leaseToken,
        "x-start-seq": "1", "x-end-seq": "1", "content-length": String(ciphertext.byteLength), "x-content-sha256": b64url(new Uint8Array(32).buffer) }, body: ciphertext,
    });
    expect(wrongDigest.status).toBe(400);
    expect(await wrongDigest.json()).toMatchObject({ code: "invalid_archive_digest" });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
    expect((await env.DB.prepare("SELECT count(*) AS count FROM pending_r2_writes").first<{ count: number }>())?.count).toBe(0);
    const archiveDigest = await ciphertextDigest(ciphertext);
    await env.ROOMS.getByName(roomId).releaseCompactionLease(leaseToken, account.device_id);

    // Emulate a Worker crash after the object-store PUT landed but before the
    // pending D1 write was committed. The retry may validate the bounded v3
    // envelope prefix, but must cancel the remaining upload rather than send
    // the same archive ciphertext a second time.
    const crashSegmentId = "archive_segment_crash_0001"; const crashLeaseToken = "archive_compaction_crash_0001";
    const crashObjectKey = `rooms/${encodeURIComponent(roomId)}/segments/000000000001-${crashSegmentId}.bin`;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO pending_r2_writes
        (object_key, owner_user_id, kind, expected_bytes, room_id, content_sha256, created_at, attempts, last_error)
        VALUES (?, ?, 'archive', ?, ?, ?, ?, 0, NULL)`)
        .bind(crashObjectKey, account.user_id, ciphertext.byteLength, roomId, archiveDigest, Date.now()),
      env.DB.prepare("UPDATE user_storage_usage SET archive_bytes = archive_bytes + ?, archive_objects = archive_objects + 1, updated_at = ? WHERE user_id = ?")
        .bind(ciphertext.byteLength, Date.now(), account.user_id),
    ]);
    await env.ARCHIVE.put(crashObjectKey, ciphertext, { customMetadata: {
      room_id: roomId, segment_id: crashSegmentId, start: "1", end: "1", sha256: archiveDigest,
    } });
    expect((await env.ROOMS.getByName(roomId).acquireCompactionLease({
      token: crashLeaseToken, device_id: account.device_id, segment_id: crashSegmentId, start_seq: 1, end_seq: 1, expires_at: Date.now() + 60_000,
    }, Date.now())).acquired).toBe(true);
    const crashPrefixLength = 40 + new DataView(ciphertext.buffer).getUint32(12); let crashRetryCancelled = false;
    const crashRetryBody = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) { controller.enqueue(ciphertext.slice(0, crashPrefixLength)); },
      cancel() { crashRetryCancelled = true; },
    });
    const crashRetryContext = createExecutionContext();
    const crashRetryRequest = new Request(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/segments`, {
      method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "x-segment-id": crashSegmentId, "x-compaction-token": crashLeaseToken,
        "x-start-seq": "1", "x-end-seq": "1", "content-length": String(ciphertext.byteLength), "x-content-sha256": archiveDigest }, body: crashRetryBody,
    }) as Parameters<typeof worker.fetch>[0];
    const crashRetry = await worker.fetch(crashRetryRequest, env as unknown as Env, crashRetryContext);
    await waitOnExecutionContext(crashRetryContext);
    expect(crashRetry.status, await crashRetry.clone().text()).toBe(201);
    expect(crashRetryCancelled).toBe(true);
    expect(new Uint8Array(await (await env.ARCHIVE.get(crashObjectKey))!.arrayBuffer())).toEqual(ciphertext);
    expect(await env.DB.prepare("SELECT object_key FROM pending_r2_writes WHERE object_key = ?").bind(crashObjectKey).first()).toBeNull();
    expect(await env.DB.prepare("SELECT segment_id FROM archive_segments WHERE segment_id = ?").bind(crashSegmentId).first()).toEqual({ segment_id: crashSegmentId });

    // Remove only this synthetic committed row/object so the existing normal
    // upload and repair coverage below can keep exercising the same seq range.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM archive_segments WHERE segment_id = ?").bind(crashSegmentId),
      env.DB.prepare("UPDATE user_storage_usage SET archive_bytes = archive_bytes - ?, archive_objects = archive_objects - 1, updated_at = ? WHERE user_id = ?")
        .bind(ciphertext.byteLength, Date.now(), account.user_id),
    ]);
    await env.ARCHIVE.delete(crashObjectKey);
    expect((await env.ROOMS.getByName(roomId).acquireCompactionLease({
      token: leaseToken, device_id: account.device_id, segment_id: segmentId, start_seq: 1, end_seq: 1, expires_at: Date.now() + 60_000,
    }, Date.now())).acquired).toBe(true);

    const uploadHeaders = { authorization: `Bearer ${account.access_token}`, "x-segment-id": segmentId, "x-compaction-token": leaseToken,
      "x-start-seq": "1", "x-end-seq": "1", "content-length": String(ciphertext.byteLength), "x-content-sha256": archiveDigest };
    const upload = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/segments`, {
      method: "POST", headers: uploadHeaders, body: ciphertext,
    });
    expect(upload.status, await upload.clone().text()).toBe(201);
    const usageAfterUpload = await env.DB.prepare("SELECT archive_bytes, archive_objects FROM user_storage_usage WHERE user_id = ?").bind(account.user_id).first();
    const idempotentRetry = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/segments`, {
      method: "POST", headers: uploadHeaders, body: ciphertext,
    });
    expect(idempotentRetry.status, await idempotentRetry.clone().text()).toBe(200);
    expect(await idempotentRetry.json()).toMatchObject({ segment_id: segmentId, byte_size: ciphertext.byteLength });
    expect(await env.DB.prepare("SELECT archive_bytes, archive_objects FROM user_storage_usage WHERE user_id = ?").bind(account.user_id).first()).toEqual(usageAfterUpload);
    expect((await env.ARCHIVE.list()).objects).toHaveLength(1);
    const committedResolution = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/segments/${segmentId}/upload`, {
      method: "DELETE", headers: { authorization: `Bearer ${account.access_token}`, "x-compaction-token": leaseToken,
        "x-start-seq": "1", "x-end-seq": "1", "x-ciphertext-bytes": String(ciphertext.byteLength), "x-content-sha256": archiveDigest },
    });
    expect(await committedResolution.json()).toEqual({ segment_id: segmentId, state: "committed" });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(1);
    expect(await env.DB.prepare("SELECT archive_bytes, archive_objects FROM user_storage_usage WHERE user_id = ?").bind(account.user_id).first()).toEqual(usageAfterUpload);
    const conflictingRetry = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/segments`, {
      method: "POST", headers: { ...uploadHeaders, "x-content-sha256": b64url(new Uint8Array(32).buffer) }, body: ciphertext,
    });
    expect(conflictingRetry.status).toBe(409);
    expect(await conflictingRetry.json()).toMatchObject({ code: "segment_conflict" });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(1);
    expect((await SELF.fetch(`https://edgechat.test/api/v1/archive-segments/${segmentId}/retention-ack`, { method: "POST", headers })).status).toBe(200);
    const segment = await env.DB.prepare("SELECT object_key, ciphertext_sha256 FROM archive_segments WHERE segment_id = ?").bind(segmentId).first<{ object_key: string; ciphertext_sha256: string }>();
    expect(segment?.ciphertext_sha256).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const usageBefore = await env.DB.prepare("SELECT archive_bytes, archive_objects FROM user_storage_usage WHERE user_id = ?").bind(account.user_id).first();
    await env.ARCHIVE.put(segment!.object_key, new Uint8Array(ciphertext.byteLength), { customMetadata: { room_id: roomId, sha256: "invalid" } });

    const missing = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/segments/${segmentId}`, {
      headers: { authorization: `Bearer ${account.access_token}`, range: "bytes=0-1" },
    });
    expect(missing.status).toBe(503);
    expect(await missing.json()).toMatchObject({ code: "archive_repair_pending" });
    expect(await env.DB.prepare("SELECT segment_id FROM archive_segments WHERE segment_id = ?").bind(segmentId).first()).toEqual({ segment_id: segmentId });
    expect(await env.DB.prepare("SELECT segment_id, cleanup_pending FROM archive_segment_repair_jobs WHERE segment_id = ?").bind(segmentId).first()).toEqual({ segment_id: segmentId, cleanup_pending: 0 });
    expect(await env.ARCHIVE.head(segment!.object_key)).toBeNull();
    expect(await env.DB.prepare("SELECT archive_bytes, archive_objects FROM user_storage_usage WHERE user_id = ?").bind(account.user_id).first()).toEqual(usageBefore);

    await env.ARCHIVE.put(segment!.object_key, new Uint8Array(ciphertext.byteLength), { customMetadata: { roomId, sha256: "invalid" } });
    const circuitBroken = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/segments/${segmentId}`, {
      headers: { authorization: `Bearer ${account.access_token}`, range: "bytes=0-1" },
    });
    expect(circuitBroken.status).toBe(503);
    expect(await circuitBroken.json()).toMatchObject({ code: "archive_repair_pending" });
    expect(await env.ARCHIVE.head(segment!.object_key)).not.toBeNull();

    await env.DB.prepare("UPDATE archive_segment_repair_jobs SET cleanup_pending = 1, updated_at = 1 WHERE segment_id = ?").bind(segmentId).run();
    const hiddenJobs = await SELF.fetch("https://edgechat.test/api/v1/archive-repair/jobs", { headers });
    expect(await hiddenJobs.json()).toMatchObject({ jobs: [] });
    expect((await SELF.fetch(`https://edgechat.test/api/v1/archive-segments/${segmentId}/repair/lease`, { method: "POST", headers })).status).toBe(404);
    expect(await processPendingRepairObjectCleanups(env as unknown as Env, Date.now() + 5 * 60 * 1_000)).toEqual({ attempted: 1, completed: 1, failed: 0 });
    expect(await env.ARCHIVE.head(segment!.object_key)).toBeNull();

    const jobs = await SELF.fetch("https://edgechat.test/api/v1/archive-repair/jobs", { headers });
    expect(await jobs.json()).toMatchObject({ jobs: [{ segment_id: segmentId, room_id: roomId, byte_size: ciphertext.byteLength, ciphertext_sha256: segment!.ciphertext_sha256 }] });
    const repairLeaseResponse = await SELF.fetch(`https://edgechat.test/api/v1/archive-segments/${segmentId}/repair/lease`, { method: "POST", headers });
    expect(repairLeaseResponse.status, await repairLeaseResponse.clone().text()).toBe(201);
    const repairLease = await repairLeaseResponse.json() as { token: string };
    const tampered = await SELF.fetch(`https://edgechat.test/api/v1/archive-segments/${segmentId}/repair`, {
      method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "x-repair-token": repairLease.token, "content-length": String(ciphertext.byteLength) }, body: new Uint8Array(ciphertext.byteLength),
    });
    expect(tampered.status).toBe(400);
    expect(await tampered.json()).toMatchObject({ code: "invalid_archive_digest" });

    const repaired = await SELF.fetch(`https://edgechat.test/api/v1/archive-segments/${segmentId}/repair`, {
      method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "x-repair-token": repairLease.token, "content-length": String(ciphertext.byteLength) }, body: ciphertext,
    });
    expect(repaired.status, await repaired.clone().text()).toBe(200);
    expect(await repaired.json()).toEqual({ segment_id: segmentId, restored: true });
    const ranged = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/segments/${segmentId}`, {
      headers: { authorization: `Bearer ${account.access_token}`, range: "bytes=1-3" },
    });
    expect(ranged.status).toBe(206);
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(ciphertext.slice(1, 4));
    expect(await env.DB.prepare("SELECT segment_id FROM archive_segment_repair_jobs WHERE segment_id = ?").bind(segmentId).first()).toBeNull();
    expect(await env.DB.prepare("SELECT repair_generation FROM archive_segments WHERE segment_id = ?").bind(segmentId).first()).toEqual({ repair_generation: 1 });
    expect(await env.DB.prepare("SELECT archive_bytes, archive_objects FROM user_storage_usage WHERE user_id = ?").bind(account.user_id).first()).toEqual(usageBefore);
  });

  it("advances the authoritative floor before GC and never exposes intentionally deleted events as repair gaps", async () => {
    const currentDevice = await device("retention-device");
    const account = await register("retention_owner", currentDevice);
    const roomId = "!retention-room-001:localhost" as RoomId;
    const headers = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };
    expect((await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers,
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }) })).status).toBe(201);
    const uploadBody = new Uint8Array([1, 2, 3, 4]);
    const uploaded = await SELF.fetch("https://edgechat.test/api/v1/attachments", {
      method: "POST", headers: { ...headers, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "4", "x-content-sha256": await ciphertextDigest(uploadBody) }, body: uploadBody,
    });
    expect(uploaded.status, await uploaded.clone().text()).toBe(201);
    const attachmentId = (await uploaded.json() as { attachment_id: string }).attachment_id;
    const retentionAck = await SELF.fetch(`https://edgechat.test/api/v1/attachments/${attachmentId}/retention-ack`, { method: "POST", headers });
    expect(retentionAck.status).toBe(200);
    expect(await retentionAck.json()).toEqual({ attachment_id: attachmentId });
    const unsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: roomId, sender: account.user_id, device_id: account.device_id,
      type: "message.file", created_at: Date.now(), ciphertext: "local-long-term-ciphertext", metadata: { mls_epoch: 1, attachment_id: attachmentId },
    };
    const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, currentDevice.signing.privateKey, canonicalEventBytes(unsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, {
      method: "POST", headers, body: JSON.stringify({ ...unsigned, signature }),
    })).status).toBe(201);
    const forwardedRoomId = "!retention-forward01:localhost" as RoomId;
    expect((await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers,
      body: JSON.stringify({ room_id: forwardedRoomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }) })).status).toBe(201);
    const grantId = crypto.randomUUID();
    const forwardUnsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: forwardedRoomId, sender: account.user_id, device_id: account.device_id,
      type: "message.file", created_at: Date.now(), ciphertext: "forwarded-local-ciphertext",
      metadata: { mls_epoch: 1, attachment_id: grantId, forward_source_attachment_id: attachmentId },
    };
    const forwardSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, currentDevice.signing.privateKey, canonicalEventBytes(forwardUnsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(forwardedRoomId)}/events`, {
      method: "POST", headers, body: JSON.stringify({ ...forwardUnsigned, signature: forwardSignature }),
    })).status).toBe(201);
    const forwardedAck = await SELF.fetch(`https://edgechat.test/api/v1/attachments/${grantId}/retention-ack`, { method: "POST", headers });
    expect(await forwardedAck.json()).toEqual({ attachment_id: attachmentId });
    const segmentKey = `rooms/${encodeURIComponent(roomId)}/segments/retention.bin`;
    await env.ARCHIVE.put(segmentKey, new Uint8Array([9, 8, 7]));
    await env.DB.batch([
      env.DB.prepare("INSERT INTO archive_segments (segment_id, room_id, start_seq, end_seq, object_key, byte_size, created_at) VALUES ('retention-segment', ?, 1, 1, ?, 3, ?)").bind(roomId, segmentKey, Date.now()),
      env.DB.prepare("UPDATE user_storage_usage SET archive_bytes = archive_bytes + 3, archive_objects = archive_objects + 1 WHERE user_id = ?").bind(account.user_id),
    ]);

    const policy = await SELF.fetch(`https://edgechat.test/api/v1/operator/rooms/${encodeURIComponent(roomId)}/retention`, {
      method: "PUT", headers: { authorization: "Bearer operator-test-token-with-at-least-32-bytes", "content-type": "application/json" },
      body: JSON.stringify({ retention_days: 1, minimum_device_copies: 2 }),
    });
    expect(policy.status, await policy.clone().text()).toBe(200);
    expect(await policy.json()).toMatchObject({ room_id: roomId, retention_days: 1, retention_floor_seq: 0, retention_generation: 1, retention_min_device_copies: 2 });

    // Age alone is insufficient. The configured number of active devices must
    // prove complete local copies of the exact sequence interval first.
    expect(await processRoomRetention(env, Date.now() + 2 * 86_400_000)).toEqual({ rooms: 1, events: 0 });
    const coverage = await SELF.fetch("https://edgechat.test/api/v1/retention/coverage", { headers });
    expect(coverage.status).toBe(200);
    expect(await coverage.json()).toMatchObject({ rooms: [{ room_id: roomId, current_seq: 1, retention_floor_seq: 0, retention_generation: 1 }] });
    const coverageAck = await SELF.fetch("https://edgechat.test/api/v1/retention/coverage", { method: "POST", headers,
      body: JSON.stringify({ acknowledgements: [{ room_id: roomId, generation: 1, from_seq: 1, through_seq: 1 }] }),
    });
    expect(coverageAck.status, await coverageAck.clone().text()).toBe(200);
    expect(await coverageAck.json()).toEqual({ acknowledged: 1 });
    expect(await processRoomRetention(env, Date.now() + 2 * 86_400_000)).toEqual({ rooms: 1, events: 0 });
    const lowerCopyPolicy = await SELF.fetch(`https://edgechat.test/api/v1/operator/rooms/${encodeURIComponent(roomId)}/retention`, {
      method: "PUT", headers: { authorization: "Bearer operator-test-token-with-at-least-32-bytes", "content-type": "application/json" },
      body: JSON.stringify({ retention_days: 1, minimum_device_copies: 1 }),
    });
    expect(lowerCopyPolicy.status).toBe(200);
    expect(await processRoomRetention(env, Date.now() + 2 * 86_400_000)).toEqual({ rooms: 1, events: 1 });
    expect(await env.ROOMS.getByName(roomId).retentionState()).toEqual({ floor_seq: 1, generation: 2, current_seq: 1 });
    expect((await env.DB.prepare("SELECT count(*) AS count FROM room_events WHERE room_id = ?").bind(roomId).first<{ count: number }>())?.count).toBe(0);
    expect((await env.DB.prepare("SELECT count(*) AS count FROM sync_log WHERE room_id = ? AND kind = 'room.event'").bind(roomId).first<{ count: number }>())?.count).toBe(0);
    expect(await stageRetentionObjectDeletions(env)).toBe(1);
    expect(await processRetentionObjectDeletions(env)).toBe(1);
    expect((await env.ARCHIVE.list()).objects).toHaveLength(1);
    expect((await env.DB.prepare("SELECT count(*) AS count FROM attachments WHERE attachment_id = ?").bind(attachmentId).first<{ count: number }>())?.count).toBe(1);

    expect((await SELF.fetch(`https://edgechat.test/api/v1/operator/rooms/${encodeURIComponent(forwardedRoomId)}/retention`, {
      method: "PUT", headers: { authorization: "Bearer operator-test-token-with-at-least-32-bytes", "content-type": "application/json" },
      body: JSON.stringify({ retention_days: 1 }),
    })).status).toBe(200);
    const forwardedCoverageAck = await SELF.fetch("https://edgechat.test/api/v1/retention/coverage", { method: "POST", headers,
      body: JSON.stringify({ acknowledgements: [{ room_id: forwardedRoomId, generation: 1, from_seq: 1, through_seq: 1 }] }),
    });
    expect(forwardedCoverageAck.status, await forwardedCoverageAck.clone().text()).toBe(200);
    expect(await processRoomRetention(env, Date.now() + 2 * 86_400_000)).toMatchObject({ events: 1 });
    const requireTwoAttachmentCopies = await SELF.fetch(`https://edgechat.test/api/v1/operator/rooms/${encodeURIComponent(forwardedRoomId)}/retention`, {
      method: "PUT", headers: { authorization: "Bearer operator-test-token-with-at-least-32-bytes", "content-type": "application/json" },
      body: JSON.stringify({ retention_days: 1, minimum_device_copies: 2 }),
    });
    expect(requireTwoAttachmentCopies.status).toBe(200);
    expect(await env.DB.prepare("SELECT minimum_copies FROM attachment_retention_requirements WHERE attachment_id = ? AND room_id = ?")
      .bind(attachmentId, forwardedRoomId).first()).toEqual({ minimum_copies: 2 });
    expect((await env.DB.prepare("SELECT count(*) AS count FROM attachment_grants WHERE source_attachment_id = ?").bind(attachmentId).first<{ count: number }>())?.count).toBe(0);
    expect(await stageRetentionObjectDeletions(env)).toBe(0);
    const requireOneAttachmentCopy = await SELF.fetch(`https://edgechat.test/api/v1/operator/rooms/${encodeURIComponent(forwardedRoomId)}/retention`, {
      method: "PUT", headers: { authorization: "Bearer operator-test-token-with-at-least-32-bytes", "content-type": "application/json" },
      body: JSON.stringify({ retention_days: 1, minimum_device_copies: 1 }),
    });
    expect(requireOneAttachmentCopy.status).toBe(200);
    expect(await stageRetentionObjectDeletions(env)).toBe(1);
    expect(await processRetentionObjectDeletions(env)).toBe(1);
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
    expect((await env.DB.prepare("SELECT count(*) AS count FROM attachments WHERE attachment_id = ?").bind(attachmentId).first<{ count: number }>())?.count).toBe(0);
    expect((await env.DB.prepare("SELECT count(*) AS count FROM archive_segments WHERE segment_id = 'retention-segment'").first<{ count: number }>())?.count).toBe(0);
    expect(await env.DB.prepare("SELECT attachment_bytes, attachment_objects, archive_bytes, archive_objects FROM user_storage_usage WHERE user_id = ?").bind(account.user_id).first())
      .toEqual({ attachment_bytes: 0, attachment_objects: 0, archive_bytes: 0, archive_objects: 0 });

    const lease = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/repair/lease`, {
      method: "POST", headers, body: JSON.stringify({ start_seq: 1, end_seq: 1 }),
    });
    expect(lease.status).toBe(409);
    expect(await lease.json()).toMatchObject({ code: "repair_range_unavailable" });
  });

  it("waits for a complete archive segment to expire instead of rewriting a partial R2 object", async () => {
    const currentDevice = await device("segment-aligned-retention-device");
    const account = await register("segment_aligned_retention", currentDevice);
    const roomId = "!segment-retention:localhost" as RoomId;
    const headers = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };
    expect((await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers,
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }) })).status).toBe(201);
    const firstAt = Date.now() - 2_000; const secondAt = Date.now(); const acceptedAt: number[] = [];
    for (const [index, createdAt] of [firstAt, secondAt].entries()) {
      const unsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: account.user_id, device_id: account.device_id,
        type: "message.text", created_at: createdAt, ciphertext: `cipher-${index + 1}`, metadata: { mls_epoch: 1 } };
      const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, currentDevice.signing.privateKey, canonicalEventBytes(unsigned)));
      const response = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers, body: JSON.stringify({ ...unsigned, signature }) });
      expect(response.status).toBe(201);
      acceptedAt.push(Number((await response.json() as { event: RoomEvent }).event.acceptance_receipt?.accepted_at));
      if (index === 0) await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await env.DB.prepare("INSERT INTO archive_segments (segment_id,room_id,start_seq,end_seq,object_key,byte_size,created_at) VALUES ('aligned-segment',?,1,2,'rooms/aligned.bin',100,?)").bind(roomId, Date.now()).run();
    expect((await SELF.fetch(`https://edgechat.test/api/v1/operator/rooms/${encodeURIComponent(roomId)}/retention`, {
      method: "PUT", headers: { authorization: "Bearer operator-test-token-with-at-least-32-bytes", "content-type": "application/json" },
      body: JSON.stringify({ retention_days: 1, minimum_device_copies: 1 }),
    })).status).toBe(200);
    expect((await SELF.fetch("https://edgechat.test/api/v1/retention/coverage", { method: "POST", headers,
      body: JSON.stringify({ acknowledgements: [{ room_id: roomId, generation: 1, from_seq: 1, through_seq: 2 }] }),
    })).status).toBe(200);
    expect(acceptedAt[1]).toBeGreaterThan(acceptedAt[0]);
    expect(await processRoomRetention(env, acceptedAt[0] + 86_400_000)).toEqual({ rooms: 1, events: 0 });
    expect(await env.ROOMS.getByName(roomId).retentionState()).toMatchObject({ floor_seq: 0, current_seq: 2 });
    expect(await processRoomRetention(env, acceptedAt[1] + 86_400_000)).toEqual({ rooms: 1, events: 2 });
    expect(await env.ROOMS.getByName(roomId).retentionState()).toMatchObject({ floor_seq: 2, current_seq: 2 });
  });

  it("binds portable recovery to an unchanged one-time device checkpoint", async () => {
    const originalDevice = await device("backup-device");
    const account = await register("backup_owner", originalDevice);
    const impostorDevice = await device("backup-device");
    const impostor = await SELF.fetch("https://edgechat.test/api/v1/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: account.user_id, password: "correct-horse-battery", device: impostorDevice.body }),
    });
    expect(impostor.status).toBe(403);
    expect(await impostor.json()).toMatchObject({ code: "device_key_mismatch" });

    const checkpointResponse = await SELF.fetch("https://edgechat.test/api/v1/devices/backup-checkpoints", { method: "POST", headers: { authorization: `Bearer ${account.access_token}` } });
    expect(checkpointResponse.status).toBe(201);
    const { checkpoint, device_credential: liveCredential } = await checkpointResponse.json() as { checkpoint: string; device_credential: string };
    const cannotBypassCheckpoint = await SELF.fetch("https://edgechat.test/api/v1/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: account.user_id, password: "correct-horse-battery", device: originalDevice.body }),
    });
    expect(cannotBypassCheckpoint.status).toBe(403);
    expect((await SELF.fetch("https://edgechat.test/api/v1/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: account.user_id, password: "correct-horse-battery", device: { ...originalDevice.body, device_credential: liveCredential } }),
    })).status).toBe(200);
    const checkPayload = { user_id: account.user_id, password: "correct-horse-battery", device_id: originalDevice.id, backup_checkpoint: checkpoint, signing_key: originalDevice.body.signing_key, encryption_key: originalDevice.body.encryption_key };
    expect((await SELF.fetch("https://edgechat.test/api/v1/backup-restores/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(checkPayload) })).status).toBe(200);
    expect((await SELF.fetch("https://edgechat.test/api/v1/backup-restores/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...checkPayload, password: "wrong-password-value" }) })).status).toBe(401);
    const restoreBody = { ...originalDevice.body, backup_checkpoint: checkpoint, device_credential: checkpoint };
    const restored = await SELF.fetch("https://edgechat.test/api/v1/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: account.user_id, password: "correct-horse-battery", device: restoreBody }),
    });
    expect(restored.status, await restored.clone().text()).toBe(200);
    const restoredSession = await restored.json() as { device_credential: string };
    expect((await SELF.fetch("https://edgechat.test/api/v1/me", { headers: { authorization: `Bearer ${account.access_token}` } })).status).toBe(401);

    const missingCredential = await SELF.fetch("https://edgechat.test/api/v1/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: account.user_id, password: "correct-horse-battery", device: originalDevice.body }),
    });
    expect(missingCredential.status).toBe(403);
    expect(await missingCredential.json()).toMatchObject({ code: "device_credential_required" });
    expect((await SELF.fetch("https://edgechat.test/api/v1/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: account.user_id, password: "correct-horse-battery", device: { ...originalDevice.body, device_credential: restoredSession.device_credential } }),
    })).status).toBe(200);
    const replay = await SELF.fetch("https://edgechat.test/api/v1/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: account.user_id, password: "correct-horse-battery", device: restoreBody }),
    });
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ code: "backup_checkpoint_invalid" });
  });

  it("rejects a backup checkpoint after the source device sends another MLS event", async () => {
    const currentDevice = await device("stale-backup-device");
    const account = await register("stale_backup", currentDevice);
    const checkpointResponse = await SELF.fetch("https://edgechat.test/api/v1/devices/backup-checkpoints", { method: "POST", headers: { authorization: `Bearer ${account.access_token}` } });
    const { checkpoint } = await checkpointResponse.json() as { checkpoint: string };
    const roomId = "!stale-backup-room:localhost" as RoomId;
    const room = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }),
    });
    expect(room.status, await room.clone().text()).toBe(201);
    const unsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: account.user_id, device_id: account.device_id, type: "message.text", created_at: Date.now(), ciphertext: "sent-after-backup", metadata: { mls_epoch: 1 } };
    const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, currentDevice.signing.privateKey, canonicalEventBytes(unsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...unsigned, signature }) })).status).toBe(201);
    const stale = await SELF.fetch("https://edgechat.test/api/v1/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: account.user_id, password: "correct-horse-battery", device: { ...currentDevice.body, backup_checkpoint: checkpoint, device_credential: checkpoint } }),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "backup_stale" });
    const staleCheck = await SELF.fetch("https://edgechat.test/api/v1/backup-restores/check", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: account.user_id, password: "correct-horse-battery", device_id: currentDevice.id, backup_checkpoint: checkpoint, signing_key: currentDevice.body.signing_key, encryption_key: currentDevice.body.encryption_key }),
    });
    expect(staleCheck.status).toBe(409);
    expect(await staleCheck.json()).toMatchObject({ code: "backup_stale" });
  });

  it("links a distinct device only after explicit approval, per-room MLS add, and key proof", async () => {
    const primaryDevice = await device("link-primary");
    const linkedDevice = await device("link-secondary");
    const account = await register("link_owner", primaryDevice);
    const roomId = "!device-link-room:localhost" as RoomId;
    const room = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }),
    });
    expect(room.status, await room.clone().text()).toBe(201);
    const lateDevice = await device("link-late-password-device");
    const lateSession = await loginDevice(account.user_id, lateDevice);
    const unauthorizedUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: account.user_id, device_id: lateSession.device_id, type: "message.text", created_at: Date.now(), ciphertext: "not-an-mls-member", metadata: { mls_epoch: 1 } };
    const unauthorizedSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, lateDevice.signing.privateKey, canonicalEventBytes(unauthorizedUnsigned)));
    const unauthorized = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${lateSession.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...unauthorizedUnsigned, signature: unauthorizedSignature }) });
    expect(unauthorized.status).toBe(403);
    expect(await unauthorized.json()).toMatchObject({ code: "device_not_in_room" });
    const r2Before = (await env.ARCHIVE.list()).objects.length;

    const initiated = await SELF.fetch("https://edgechat.test/api/v1/device-links", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...linkedDevice.body, mls_key_packages: ["D".repeat(120), "E".repeat(120)] }),
    });
    expect(initiated.status, await initiated.clone().text()).toBe(201);
    const link = await initiated.json() as { link_id: string; secret: string };
    expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/status`)).status).toBe(401);
    const pending = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/status`, { headers: { "x-device-link-secret": link.secret } });
    expect(await pending.json()).toMatchObject({ device_id: linkedDevice.id, status: "pending" });
    const preview = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}`, { headers: { authorization: `Bearer ${account.access_token}` } });
    expect(await preview.json()).toMatchObject({ device_id: linkedDevice.id, display_name: linkedDevice.id, status: "pending" });

    const approved = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}`, { method: "POST", headers: { authorization: `Bearer ${account.access_token}` } });
    expect(approved.status, await approved.clone().text()).toBe(200);
    expect(await approved.json()).toMatchObject({ status: "approved", required_packages: 1 });
    expect((await env.ARCHIVE.list()).objects.length).toBe(r2Before);
    const noSessionYet = await SELF.fetch("https://edgechat.test/api/v1/me", { headers: { authorization: "Bearer not-issued-for-linked-device" } });
    expect(noSessionYet.status).toBe(401);

    const unsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: roomId, sender: account.user_id, device_id: account.device_id,
      type: "control.device.add", created_at: Date.now(), ciphertext: "opaque-mls-add-commit",
      metadata: { mls_epoch: 2, target_device_id: linkedDevice.id, link_id: link.link_id },
    };
    const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, primaryDevice.signing.privateKey, canonicalEventBytes(unsigned)));
    const committed = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/rooms/${encodeURIComponent(roomId)}`, {
      method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ event: { ...unsigned, signature }, encrypted_state: JSON.stringify({ version: 1, welcome: "opaque-welcome", ratchet_tree: "opaque-tree" }) }),
    });
    expect(committed.status, await committed.clone().text()).toBe(200);
    expect(await committed.json()).toMatchObject({ event: { event_id: unsigned.event_id, seq: 1, signature } });
    const committedRetry = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/rooms/${encodeURIComponent(roomId)}`, {
      method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ event: { ...unsigned, signature }, encrypted_state: JSON.stringify({ version: 1, welcome: "opaque-welcome", ratchet_tree: "opaque-tree" }) }),
    });
    expect(committedRetry.status, await committedRetry.clone().text()).toBe(200);
    expect(await committedRetry.json()).toMatchObject({ event: { event_id: unsigned.event_id, seq: 1, signature } });
    expect(await env.DB.prepare("SELECT joined_epoch, joined_seq FROM room_devices WHERE room_id = ? AND device_id = ?").bind(roomId, linkedDevice.id).first()).toMatchObject({ joined_epoch: 2, joined_seq: 1 });
    const complete = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/status`, { headers: { "x-device-link-secret": link.secret } });
    expect(await complete.json()).toMatchObject({ status: "complete", user_id: account.user_id, history_transfer: null, rooms: [{ room_id: roomId, status: "complete" }] });

    const accessToken = "A".repeat(43); const linkedDeviceCredential = "C".repeat(43);
    const [accessTokenHash, linkedDeviceCredentialHash] = await Promise.all([
      crypto.subtle.digest("SHA-256", new TextEncoder().encode(accessToken)).then(b64url),
      crypto.subtle.digest("SHA-256", new TextEncoder().encode(linkedDeviceCredential)).then(b64url),
    ]);
    const transcript = new TextEncoder().encode(JSON.stringify({ version: 2, link_id: link.link_id, device_id: linkedDevice.id,
      access_token_hash: accessTokenHash, device_credential_hash: linkedDeviceCredentialHash }));
    const proof = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, linkedDevice.signing.privateKey, transcript));
    const invalidProof = `${proof[0] === "A" ? "B" : "A"}${proof.slice(1)}`;
    const badClaim = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/claim`, {
      method: "POST", headers: { "x-device-link-secret": link.secret, "content-type": "application/json" }, body: JSON.stringify({ access_token: accessToken, device_credential: linkedDeviceCredential, signature: invalidProof }),
    });
    expect(badClaim.status).toBe(400);
    const claim = () => SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/claim`, {
      method: "POST", headers: { "x-device-link-secret": link.secret, "content-type": "application/json" }, body: JSON.stringify({ access_token: accessToken, device_credential: linkedDeviceCredential, signature: proof }),
    });
    expect((await claim()).status).toBe(200);
    expect((await claim()).status).toBe(200);
    expect(await env.DB.prepare("SELECT payload FROM sync_log WHERE recipient_user_id = ? AND event_id = ?")
      .bind(account.user_id, `device-link-claimed:${link.link_id}`).first()).toEqual({
      payload: JSON.stringify({ type: "device.link.claimed", device_id: linkedDevice.id, link_id: link.link_id }),
    });
    const linkedRooms = await SELF.fetch("https://edgechat.test/api/v1/rooms", { headers: { authorization: `Bearer ${accessToken}` } });
    expect(await linkedRooms.json()).toMatchObject({ rooms: [{ room_id: roomId, current_seq: 1, joined_seq: 1 }] });
    const me = await SELF.fetch("https://edgechat.test/api/v1/me", { headers: { authorization: `Bearer ${accessToken}` } });
    expect(await me.json()).toMatchObject({ user_id: account.user_id, device_id: linkedDevice.id, archive_compaction_enabled: true });
    const linkedPackages = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages", { headers: { authorization: `Bearer ${accessToken}` } });
    expect(await linkedPackages.json()).toMatchObject({ available: 1, active: 1 });
    expect((await env.ARCHIVE.list()).objects.length).toBe(r2Before);
    const postClaimTransfer = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/manifest`, {
      method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ transfer_id: "post_claim_123456789", plaintext_bytes: 1, shard_plaintext_bytes: 1024 * 1024, shard_count: 1 }),
    });
    expect(postClaimTransfer.status).toBe(404);
    await env.DB.prepare("UPDATE device_links SET claimed_at = ? WHERE link_id = ?").bind(Date.now() - 8 * 24 * 60 * 60 * 1000, link.link_id).run();
    expect(await cleanupExpiredDeviceLinks(env)).toBeGreaterThanOrEqual(1);
    expect((await env.ARCHIVE.list()).objects.length).toBe(r2Before);
    expect(await env.DB.prepare("SELECT link_id FROM device_links WHERE link_id = ?").bind(link.link_id).first()).toBeNull();
    const usage = await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${account.access_token}` } });
    expect(await usage.json()).toMatchObject({ archive_bytes: 0, archive_objects: 0 });
  });

  it("streams resumable device-history shards and releases quota as each shard is acknowledged", async () => {
    const primary = await device("shard-primary"); const target = await device("shard-target");
    const account = await register("shard_owner", primary);
    const initiated = await SELF.fetch("https://edgechat.test/api/v1/device-links", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...target.body, mls_key_packages: ["S".repeat(120)] }) });
    const link = await initiated.json() as { link_id: string; secret: string };
    expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}`, { method: "POST", headers: { authorization: `Bearer ${account.access_token}` } })).status).toBe(200);
    expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history`, {
      method: "PUT", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/vnd.edgechat.device-history" }, body: new Uint8Array([1]),
    })).status).toBe(404);
    expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history`, {
      headers: { authorization: `Bearer ${account.access_token}`, "x-device-link-secret": link.secret },
    })).status).toBe(404);
    expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history`, {
      method: "DELETE", headers: { authorization: `Bearer ${account.access_token}`, "x-device-link-secret": link.secret },
    })).status).toBe(404);
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
    const manifest = { transfer_id: "transfer_resume_123456789", plaintext_bytes: 1_048_577, shard_plaintext_bytes: 1_048_576, shard_count: 2 };
    const created = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/manifest`, { method: "PUT",
      headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" }, body: JSON.stringify(manifest) });
    expect(created.status, await created.clone().text()).toBe(201);
    const prematureAccessToken = "H".repeat(43); const prematureCredential = "I".repeat(43);
    const [prematureAccessHash, prematureCredentialHash] = await Promise.all([
      crypto.subtle.digest("SHA-256", new TextEncoder().encode(prematureAccessToken)).then(b64url),
      crypto.subtle.digest("SHA-256", new TextEncoder().encode(prematureCredential)).then(b64url),
    ]);
    const prematureTranscript = new TextEncoder().encode(JSON.stringify({ version: 2, link_id: link.link_id, device_id: target.id,
      access_token_hash: prematureAccessHash, device_credential_hash: prematureCredentialHash }));
    const prematureProof = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, target.signing.privateKey, prematureTranscript));
    const prematureClaim = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/claim`, {
      method: "POST", headers: { "x-device-link-secret": link.secret, "content-type": "application/json" },
      body: JSON.stringify({ access_token: prematureAccessToken, device_credential: prematureCredential, signature: prematureProof }),
    });
    expect(prematureClaim.status).toBe(409);
    expect(await prematureClaim.json()).toMatchObject({ code: "device_history_not_ready" });
    const shards = [new Uint8Array([1, 2, 3, 4, 5]), new Uint8Array([6, 7, 8])];
    const wrongDigest = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/0`, { method: "PUT",
      headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/vnd.edgechat.device-history-shard",
        "x-content-sha256": b64url(new Uint8Array(32).buffer) }, body: shards[0] });
    expect(wrongDigest.status).toBe(400);
    expect(await wrongDigest.json()).toMatchObject({ code: "invalid_device_history_digest" });
    expect(await env.DB.prepare("SELECT object_key FROM pending_r2_writes WHERE object_key LIKE ?").bind(`device-links/${link.link_id}/%`).first()).toBeNull();
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
    const firstDigest = await ciphertextDigest(shards[0]);
    const firstUpload = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/0`, { method: "PUT",
      headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/vnd.edgechat.device-history-shard", "x-content-sha256": firstDigest }, body: shards[0] });
    expect(firstUpload.status, await firstUpload.clone().text()).toBe(201);
    const firstObjectKey = `device-links/${link.link_id}/${manifest.transfer_id}/0000.bin`;
    await env.ARCHIVE.delete(firstObjectKey);
    const missingShard = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/0`, {
      headers: { "x-device-link-secret": link.secret },
    });
    expect(missingShard.status).toBe(503);
    expect(await missingShard.json()).toMatchObject({ code: "history_transfer_reupload_required" });
    expect(await env.DB.prepare("SELECT repair_id FROM device_link_history_shard_repairs WHERE link_id = ? AND shard_index = 0")
      .bind(link.link_id).first()).toBeNull();
    expect(await env.DB.prepare("SELECT shard_index FROM device_link_history_shards WHERE link_id = ? AND shard_index = 0")
      .bind(link.link_id).first()).toBeNull();
    expect(await env.DB.prepare("SELECT payload FROM sync_log WHERE recipient_user_id = ? AND event_id LIKE 'device-link-history-repair:%'")
      .bind(account.user_id).first()).toEqual({
      payload: JSON.stringify({ type: "device.link.history.repair", link_id: link.link_id, shard_index: 0 }),
    });
    expect(await (await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${account.access_token}` } })).json())
      .toMatchObject({ archive_bytes: 0, archive_objects: 0 });
    expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/0`, { method: "PUT",
      headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/vnd.edgechat.device-history-shard",
        "x-content-sha256": firstDigest }, body: shards[0] })).status).toBe(201);

    const secondDigest = await ciphertextDigest(shards[1]);
    const secondObjectKey = `device-links/${link.link_id}/${manifest.transfer_id}/0001.bin`;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO pending_r2_writes
        (object_key, owner_user_id, kind, expected_bytes, content_sha256, created_at, attempts, last_error)
        VALUES (?, ?, 'archive', ?, ?, ?, 0, NULL)`)
        .bind(secondObjectKey, account.user_id, shards[1].byteLength, secondDigest, Date.now()),
      env.DB.prepare("UPDATE user_storage_usage SET archive_bytes = archive_bytes + ?, archive_objects = archive_objects + 1, updated_at = ? WHERE user_id = ?")
        .bind(shards[1].byteLength, Date.now(), account.user_id),
    ]);
    await env.ARCHIVE.put(secondObjectKey, shards[1], { customMetadata: {
      link_id: link.link_id, transfer_id: manifest.transfer_id, target_device_id: target.id, shard_index: "1", sha256: secondDigest,
    } });
    let retryBodyCancelled = false;
    const retryBody = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) { controller.enqueue(new Uint8Array([9])); },
      cancel() { retryBodyCancelled = true; },
    });
    const retryContext = createExecutionContext();
    const retryRequest = new Request(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/1`, { method: "PUT",
      headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/vnd.edgechat.device-history-shard",
        "content-length": String(shards[1].byteLength), "x-content-sha256": secondDigest }, body: retryBody }) as Parameters<typeof worker.fetch>[0];
    const recoveredUpload = await worker.fetch(retryRequest, env as unknown as Env, retryContext);
    await waitOnExecutionContext(retryContext);
    expect(recoveredUpload.status, await recoveredUpload.clone().text()).toBe(201);
    expect(retryBodyCancelled).toBe(true);
    expect(new Uint8Array(await (await env.ARCHIVE.get(secondObjectKey))!.arrayBuffer())).toEqual(shards[1]);
    expect(await env.DB.prepare("SELECT ciphertext_sha256 FROM device_link_history_shards WHERE link_id = ? AND shard_index = 1")
      .bind(link.link_id).first()).toEqual({ ciphertext_sha256: secondDigest });
    expect(await env.DB.prepare("SELECT object_key FROM pending_r2_writes WHERE object_key = ?").bind(secondObjectKey).first()).toBeNull();

    await env.ARCHIVE.put(secondObjectKey, shards[1], { customMetadata: {
      link_id: link.link_id, transfer_id: manifest.transfer_id, target_device_id: target.id, shard_index: "1", sha256: "corrupt",
    } });
    const corruptShard = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/1`, {
      headers: { "x-device-link-secret": link.secret },
    });
    expect(corruptShard.status).toBe(503);
    expect(await corruptShard.json()).toMatchObject({ code: "history_transfer_reupload_required" });
    expect(await env.DB.prepare("SELECT reason FROM device_link_history_shard_repairs WHERE link_id = ? AND shard_index = 1")
      .bind(link.link_id).first()).toEqual({ reason: "invalid" });
    const rejectedAck = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/1`, {
      method: "DELETE", headers: { "x-device-link-secret": link.secret },
    });
    expect(rejectedAck.status).toBe(503);
    expect(await rejectedAck.json()).toMatchObject({ code: "history_transfer_reupload_required" });
    expect(await (await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${account.access_token}` } })).json())
      .toMatchObject({ archive_bytes: 8, archive_objects: 2 });
    await env.ARCHIVE.delete(secondObjectKey);
    const circuitOpen = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/1`, {
      headers: { "x-device-link-secret": link.secret },
    });
    expect(circuitOpen.status).toBe(503);
    expect(await circuitOpen.json()).toMatchObject({ code: "history_transfer_reupload_required" });
    expect(await env.DB.prepare("SELECT reason FROM device_link_history_shard_repairs WHERE link_id = ? AND shard_index = 1")
      .bind(link.link_id).first()).toEqual({ reason: "invalid" });
    const repairedUpload = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/1`, { method: "PUT",
      headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/vnd.edgechat.device-history-shard",
        "x-content-sha256": secondDigest }, body: shards[1] });
    expect(repairedUpload.status, await repairedUpload.clone().text()).toBe(201);
    expect(await env.DB.prepare("SELECT repair_id FROM device_link_history_shard_repairs WHERE link_id = ? AND shard_index = 1")
      .bind(link.link_id).first()).toBeNull();

    const conflictingRetry = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/1`, { method: "PUT",
      headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/vnd.edgechat.device-history-shard",
        "x-content-sha256": await ciphertextDigest(new Uint8Array([9, 9, 9])) }, body: new Uint8Array([9, 9, 9]) });
    expect(conflictingRetry.status).toBe(409);
    expect(await conflictingRetry.json()).toMatchObject({ code: "device_history_shard_conflict" });
    const status = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/status`, { headers: { "x-device-link-secret": link.secret } });
    expect(await status.json()).toMatchObject({
      history_transfer: { transfer_id: manifest.transfer_id, ready_shards: [0, 1], acked_shards: [], shard_count: 2, ciphertext_bytes: 8 } });
    const first = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/0`, { headers: { "x-device-link-secret": link.secret } });
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(shards[0]);
    expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/0`, { method: "DELETE", headers: { "x-device-link-secret": link.secret } })).status).toBe(204);
    const afterAck = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/status`, { headers: { "x-device-link-secret": link.secret } });
    expect(await afterAck.json()).toMatchObject({ history_transfer: { ready_shards: [1], acked_shards: [0], ciphertext_bytes: 3 } });
    const unstagedClaim = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/claim`, {
      method: "POST", headers: { "x-device-link-secret": link.secret, "content-type": "application/json" },
      body: JSON.stringify({ access_token: prematureAccessToken, device_credential: prematureCredential, signature: prematureProof }),
    });
    expect(unstagedClaim.status).toBe(409);
    expect(await unstagedClaim.json()).toMatchObject({ code: "device_history_not_ready" });
    const second = await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/1`, { headers: { "x-device-link-secret": link.secret } });
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(shards[1]);
    expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/1`, { method: "DELETE", headers: { "x-device-link-secret": link.secret } })).status).toBe(204);
    expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/claim`, {
      method: "POST", headers: { "x-device-link-secret": link.secret, "content-type": "application/json" },
      body: JSON.stringify({ access_token: prematureAccessToken, device_credential: prematureCredential, signature: prematureProof }),
    })).status).toBe(200);
    expect((await SELF.fetch(`https://edgechat.test/api/v1/device-links/${link.link_id}/history/shards/1`, { method: "PUT",
      headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/vnd.edgechat.device-history-shard",
        "x-content-sha256": secondDigest }, body: shards[1] })).status).toBe(404);
    const usage = await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${account.access_token}` } });
    expect(await usage.json()).toMatchObject({ archive_bytes: 0, archive_objects: 0 });
  });

  it("removes another device from every MLS room before revoking its session and live socket", async () => {
    const primaryDevice = await device("revoker-primary");
    const secondaryDevice = await device("revoker-secondary");
    const peerDevice = await device("revoker-peer");
    const owner = await register("revoker", primaryDevice);
    const secondary = await loginDevice(owner.user_id, secondaryDevice);
    const peer = await register("revoker_peer", peerDevice);
    const roomId = "!device-revocation-room:localhost" as RoomId;
    const claimsResponse = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", {
      method: "POST", headers: { authorization: `Bearer ${owner.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ user_ids: [peer.user_id], room_id: roomId }),
    });
    expect(claimsResponse.status, await claimsResponse.clone().text()).toBe(200);
    const claims = await claimsResponse.json() as { key_packages: Array<{ claim_id: string; device_id: string }> };
    expect(new Set(claims.key_packages.map((item) => item.device_id))).toEqual(new Set([secondary.device_id, peer.device_id]));
    const created = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { authorization: `Bearer ${owner.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [peer.user_id], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: claims.key_packages.map((item) => item.device_id), mls_claim_ids: claims.key_packages.map((item) => item.claim_id) }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const beforeRemovalUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: owner.user_id, device_id: owner.device_id, type: "message.text", created_at: Date.now(), ciphertext: "accepted-before-removal", metadata: { mls_epoch: 1 } };
    const beforeRemovalSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, primaryDevice.signing.privateKey, canonicalEventBytes(beforeRemovalUnsigned)));
    const retryAcceptedMessage = () => SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${owner.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...beforeRemovalUnsigned, signature: beforeRemovalSignature }) });
    expect((await retryAcceptedMessage()).status).toBe(201);

    const cannotBypassMls = await SELF.fetch(`https://edgechat.test/api/v1/devices/${secondary.device_id}`, { method: "DELETE", headers: { authorization: `Bearer ${owner.access_token}` } });
    expect(cannotBypassMls.status).toBe(409);
    expect(await cannotBypassMls.json()).toMatchObject({ code: "mls_revocation_required" });

    const ticketResponse = await SELF.fetch("https://edgechat.test/api/v1/ws-ticket", { method: "POST", headers: { authorization: `Bearer ${secondary.access_token}` } });
    const { ticket } = await ticketResponse.json() as { ticket: string };
    const socketResponse = await SELF.fetch(`https://edgechat.test/api/v1/ws?room_id=${encodeURIComponent(roomId)}&ticket=${encodeURIComponent(ticket)}`, { headers: { upgrade: "websocket" } });
    expect(socketResponse.status).toBe(101);
    const socket = socketResponse.webSocket!;
    socket.accept();
    const closed = new Promise<{ code: number; reason: string }>((resolve) => socket.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason }), { once: true }));

    const prepared = await SELF.fetch(`https://edgechat.test/api/v1/devices/${secondary.device_id}/revocations`, { method: "POST", headers: { authorization: `Bearer ${owner.access_token}` } });
    expect(prepared.status, await prepared.clone().text()).toBe(201);
    const job = await prepared.json() as { revocation_id: string; status: string; rooms: Array<{ room_id: RoomId; expected_epoch: number; status: string }> };
    expect(job).toMatchObject({ status: "pending", rooms: [{ room_id: roomId, expected_epoch: 2, status: "pending" }] });
    expect(await SELF.fetch("https://edgechat.test/api/v1/device-revocations", { headers: { authorization: `Bearer ${owner.access_token}` } }).then((response) => response.json())).toMatchObject({ revocations: [{ revocation_id: job.revocation_id, target_device_id: secondary.device_id, status: "pending" }] });

    const unsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: roomId, sender: owner.user_id, device_id: owner.device_id,
      type: "control.device.revoke", created_at: Date.now(), ciphertext: "opaque-mls-remove-commit",
      metadata: { mls_epoch: 2, target_device_id: secondary.device_id, revocation_id: job.revocation_id },
    };
    const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, primaryDevice.signing.privateKey, canonicalEventBytes(unsigned)));
    const commitRequest = () => SELF.fetch(`https://edgechat.test/api/v1/device-revocations/${job.revocation_id}/rooms/${encodeURIComponent(roomId)}`, {
      method: "POST", headers: { authorization: `Bearer ${owner.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...unsigned, signature }),
    });
    const committed = await commitRequest();
    expect(committed.status, await committed.clone().text()).toBe(200);
    expect(await committed.json()).toMatchObject({ status: "complete", target_device_id: secondary.device_id, rooms: [{ room_id: roomId, expected_epoch: 2, status: "complete", event_id: unsigned.event_id }], event: { event_id: unsigned.event_id, seq: 2, signature } });
    expect(await closed).toEqual({ code: 4004, reason: "device revoked" });
    const retry = await commitRequest();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ event: { event_id: unsigned.event_id, seq: 2, signature } });
    expect((await SELF.fetch("https://edgechat.test/api/v1/me", { headers: { authorization: `Bearer ${secondary.access_token}` } })).status).toBe(401);
    expect(await env.DB.prepare("SELECT mls_epoch FROM rooms WHERE room_id = ?").bind(roomId).first()).toMatchObject({ mls_epoch: 2 });
    expect(await env.DB.prepare("SELECT removed_epoch, removed_at FROM room_devices WHERE room_id = ? AND device_id = ?").bind(roomId, secondary.device_id).first()).toMatchObject({ removed_epoch: 2 });
    expect(await env.DB.prepare("SELECT event_type FROM room_events WHERE event_id = ?").bind(unsigned.event_id).first()).toMatchObject({ event_type: "control.device.revoke" });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM room_events WHERE event_id = ?").bind(unsigned.event_id).first()).toMatchObject({ count: 1 });
    const staleUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: owner.user_id, device_id: owner.device_id, type: "message.text", created_at: Date.now(), ciphertext: "old-epoch-ciphertext", metadata: { mls_epoch: 1 } };
    const staleSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, primaryDevice.signing.privateKey, canonicalEventBytes(staleUnsigned)));
    const stale = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${owner.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...staleUnsigned, signature: staleSignature }) });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "stale_epoch" });
    expect((await retryAcceptedMessage()).status).toBe(201);
    expect(await env.DB.prepare("SELECT count(*) AS count FROM room_events WHERE event_id = ?").bind(beforeRemovalUnsigned.event_id).first()).toMatchObject({ count: 1 });
    expect(await SELF.fetch(`https://edgechat.test/api/v1/devices/${secondary.device_id}/revocations`, { method: "POST", headers: { authorization: `Bearer ${owner.access_token}` } }).then((response) => response.json())).toMatchObject({ status: "complete" });
    expect(await SELF.fetch("https://edgechat.test/api/v1/device-revocations", { headers: { authorization: `Bearer ${owner.access_token}` } }).then((response) => response.json())).toEqual({ revocations: [] });
  });

  it("recovers a signed ciphertext event through sync and rejects a revoked device", async () => {
    const aliceDevice = await device("alice-device"); const bobDevice = await device("bob-device");
    const alice = await register("alice", aliceDevice); const bob = await register("bob", bobDevice);
    const aliceKeyStatus = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages", { headers: { authorization: `Bearer ${alice.access_token}` } });
    expect(await aliceKeyStatus.json()).toMatchObject({ available: 1, claimed: 0, low_water: 8, target: 24 });
    const duplicateUpload = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages", {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ mls_key_packages: aliceDevice.body.mls_key_packages }),
    });
    expect(await duplicateUpload.json()).toMatchObject({ uploaded: 0, available: 1 });
    const replenished = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages", {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ mls_key_packages: ["B".repeat(120), "C".repeat(120)] }),
    });
    expect(replenished.status).toBe(201);
    expect(await replenished.json()).toMatchObject({ uploaded: 2, available: 3, active: 3 });
    await env.DB.prepare("UPDATE device_key_packages SET claimed_at = 1, claimed_by_device_id = ? WHERE device_id = ? AND key_package = ?").bind(bob.device_id, alice.device_id, "B".repeat(120)).run();
    expect(await cleanupExpiredKeyPackages(env)).toBe(1);
    const afterCleanup = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages", { headers: { authorization: `Bearer ${alice.access_token}` } });
    expect(await afterCleanup.json()).toMatchObject({ available: 2, claimed: 0, active: 2 });
    const requestedRoomId = "!api-test-room-0001:localhost" as RoomId;
    const claimedResponse = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ user_ids: [bob.user_id], room_id: requestedRoomId }),
    });
    const claimed = await claimedResponse.json() as { key_packages: Array<{ claim_id: string; device_id: string }> };
    const retriedClaim = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ user_ids: [bob.user_id], room_id: requestedRoomId }),
    });
    expect((await retriedClaim.json() as { key_packages: Array<{ claim_id: string }> }).key_packages[0].claim_id).toBe(claimed.key_packages[0].claim_id);
    const bobKeyStatus = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages", { headers: { authorization: `Bearer ${bob.access_token}` } });
    expect(await bobKeyStatus.json()).toMatchObject({ available: 0, claimed: 1 });
    const roomResponse = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: requestedRoomId, kind: "direct", members: [bob.user_id], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: claimed.key_packages.map((item) => item.device_id), mls_claim_ids: claimed.key_packages.map((item) => item.claim_id) }),
    });
    expect(roomResponse.status).toBe(201);
    const { room_id: roomId } = await roomResponse.json() as { room_id: RoomId };
    await acceptRequest(roomId, bob.access_token);
    await env.DB.prepare("INSERT INTO push_subscriptions (device_id, endpoint, p256dh, auth, renewal_token_hash, created_at, updated_at) VALUES (?, 'https://push.example.test/bob', 'key', 'auth', ?, ?, ?)").bind(bob.device_id, crypto.randomUUID(), Date.now(), Date.now()).run();
    expect(await eligiblePushEndpoints(env, roomId, alice.device_id)).toEqual(["https://push.example.test/bob"]);
    expect(await eligibleAccountPushEndpoints(env, bob.user_id)).toEqual(["https://push.example.test/bob"]);
    expect(await eligibleAccountPushEndpoints(env, bob.user_id, bob.device_id)).toEqual([]);
    const mute = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/preferences`, { method: "PUT", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ muted_until: Number.MAX_SAFE_INTEGER }) });
    expect(mute.status, await mute.clone().text()).toBe(200);
    expect(await mute.json()).toMatchObject({ room_id: roomId, muted_until: Number.MAX_SAFE_INTEGER });
    expect(await eligiblePushEndpoints(env, roomId, alice.device_id)).toEqual([]);
    const unmute = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/preferences`, { method: "PUT", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ muted_until: null }) });
    expect(unmute.status).toBe(200);
    expect(await eligiblePushEndpoints(env, roomId, alice.device_id)).toEqual(["https://push.example.test/bob"]);
    const subscriber = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const vapid = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    await env.DB.prepare("UPDATE push_subscriptions SET p256dh=?, auth=? WHERE device_id=?").bind(
      b64url(await crypto.subtle.exportKey("raw", subscriber.publicKey)),
      b64url(crypto.getRandomValues(new Uint8Array(16)).buffer), bob.device_id,
    ).run();
    const sendPush = vi.fn(async (_endpoint: string, _request: RequestInit) => new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", sendPush);
    try {
      await notifyOfflineDevices({
        ...env, VAPID_PUBLIC_KEY: b64url(await crypto.subtle.exportKey("raw", vapid.publicKey)),
        VAPID_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey("jwk", vapid.privateKey)),
        VAPID_SUBJECT: "mailto:test@example.com",
      }, roomId, alice.device_id, 42);
    } finally { vi.unstubAllGlobals(); }
    expect(sendPush).toHaveBeenCalledOnce();
    const [pushEndpoint, pushRequest] = sendPush.mock.calls[0]!;
    expect(pushEndpoint).toBe("https://push.example.test/bob");
    expect(new Headers(pushRequest.headers).get("content-encoding")).toBe("aes128gcm");
    expect(new TextDecoder().decode(pushRequest.body as Uint8Array<ArrayBuffer>)).not.toContain(roomId);
    const uploadBody = new Uint8Array([1, 2, 3, 4]);
    const attachment = await SELF.fetch("https://edgechat.test/api/v1/attachments", {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "4", "x-content-sha256": await ciphertextDigest(uploadBody) }, body: uploadBody,
    });
    expect(attachment.status, await attachment.clone().text()).toBe(201);
    const uploadedAttachment = await attachment.json() as { attachment_id: string };
    expect(await env.DB.prepare("SELECT count(*) AS count FROM pending_r2_writes").first()).toMatchObject({ count: 0 });
    const usage = await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${alice.access_token}` } });
    expect(await usage.json()).toMatchObject({ attachment_bytes: 4, attachment_objects: 1, archive_bytes: 0, used_bytes: 4 });
    const unsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: roomId, sender: alice.user_id, device_id: alice.device_id,
      type: "message.text", created_at: Date.now(), ciphertext: "opaque-AES-GCM-envelope", metadata: { mls_epoch: 1, attachment_id: uploadedAttachment.attachment_id },
    };
    const submitWithEventId = async (candidate: string) => {
      const candidateUnsigned = { ...unsigned, event_id: candidate as EventId, metadata: { mls_epoch: 1 } };
      const candidateSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(candidateUnsigned)));
      return SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, {
        method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...candidateUnsigned, signature: candidateSignature }),
      });
    };
    const objectsBeforeRejectedEvents = (await env.ARCHIVE.list()).objects.length;
    const malformedEventId = await submitWithEventId(crypto.randomUUID());
    expect(malformedEventId.status).toBe(400);
    expect(await malformedEventId.json()).toMatchObject({ code: "invalid_event" });
    const remoteEventId = await submitWithEventId(eventId("remote.test"));
    expect(remoteEventId.status).toBe(400);
    expect(await remoteEventId.json()).toMatchObject({ code: "federation_disabled" });
    const nestedMetadataUnsigned = { ...unsigned, event_id: eventId(), metadata: { nested: { plaintext: "must-not-be-stored" } } } as unknown as Omit<ClientEvent, "signature">;
    const nestedMetadataSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(nestedMetadataUnsigned)));
    const nestedMetadata = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...nestedMetadataUnsigned, signature: nestedMetadataSignature }),
    });
    expect(nestedMetadata.status).toBe(400);
    expect(await nestedMetadata.json()).toMatchObject({ code: "invalid_event" });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM room_events WHERE room_id = ?").bind(roomId).first()).toEqual({ count: 0 });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(objectsBeforeRejectedEvents);
    const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(unsigned)));
    const sent = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...unsigned, signature }),
    });
    expect(sent.status, await sent.clone().text()).toBe(201);
    const forgedControlUnsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: roomId, sender: bob.user_id, device_id: bob.device_id,
      type: "control.device.add", created_at: Date.now(), ciphertext: "forged-membership-commit",
      metadata: { mls_epoch: 2, target_device_id: "attacker-device", link_id: "not-a-real-link" },
    };
    const forgedControlSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(forgedControlUnsigned)));
    const forgedControl = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, {
      method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...forgedControlUnsigned, signature: forgedControlSignature }),
    });
    expect(forgedControl.status).toBe(409);
    expect(await forgedControl.json()).toMatchObject({ code: "invalid_control_path" });
    expect(await env.DB.prepare("SELECT mls_epoch FROM rooms WHERE room_id = ?").bind(roomId).first()).toMatchObject({ mls_epoch: 1 });
    expect(await env.DB.prepare("SELECT event_id FROM room_events WHERE event_id = ?").bind(forgedControlUnsigned.event_id).first()).toBeNull();

    const synced = await SELF.fetch("https://edgechat.test/api/v1/sync?cursor=0", { headers: { authorization: `Bearer ${bob.access_token}` } });
    const page = await synced.json() as { items: Array<{ kind: string; payload: ClientEvent & { seq: number } }> };
    const delivered = page.items.filter((item) => item.kind === "room.event");
    expect(delivered).toHaveLength(1);
    expect(delivered[0].payload).toMatchObject({ ciphertext: unsigned.ciphertext, seq: 1 });
    const syncCopies = await env.DB.prepare("SELECT payload FROM sync_log WHERE kind = 'room.event' AND event_id = ? ORDER BY cursor")
      .bind(unsigned.event_id).all<{ payload: string }>();
    expect(syncCopies.results).toHaveLength(2);
    expect(syncCopies.results.map((row) => JSON.parse(row.payload))).toEqual([
      { event_id: unsigned.event_id }, { event_id: unsigned.event_id },
    ]);
    expect(syncCopies.results.every((row) => !row.payload.includes(unsigned.ciphertext))).toBe(true);
    const stored = await env.DB.prepare("SELECT event_json FROM room_events WHERE event_id = ?").bind(unsigned.event_id).first<{ event_json: string }>();
    expect(stored?.event_json).toContain(unsigned.ciphertext);
    expect(stored?.event_json).not.toContain("correct-horse-battery");
    const eventUsage = await env.DB.prepare("SELECT event_bytes, event_count FROM user_storage_usage WHERE user_id = ?")
      .bind(alice.user_id).first<{ event_bytes: number; event_count: number }>();
    expect(eventUsage?.event_count).toBe(1);
    expect(eventUsage?.event_bytes).toBeGreaterThan(new TextEncoder().encode(JSON.stringify(unsigned)).byteLength);
    const committed = await env.DB.prepare("SELECT committed_event_id, object_key FROM attachments WHERE attachment_id = ?").bind(uploadedAttachment.attachment_id).first<{ committed_event_id: string; object_key: string }>();
    expect(committed?.committed_event_id).toBe(unsigned.event_id);

    const charlieDevice = await device("charlie-device");
    const charlie = await register("charlie", charlieDevice);
    const forwardRoomId = "!forward-room-000001:localhost" as RoomId;
    const forwardClaimsResponse = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", {
      method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ user_ids: [charlie.user_id], room_id: forwardRoomId }),
    });
    const forwardClaims = await forwardClaimsResponse.json() as { key_packages: Array<{ claim_id: string; device_id: string }> };
    const forwardRoom = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: forwardRoomId, kind: "direct", members: [charlie.user_id], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: forwardClaims.key_packages.map((item) => item.device_id), mls_claim_ids: forwardClaims.key_packages.map((item) => item.claim_id) }),
    });
    expect(forwardRoom.status, await forwardRoom.clone().text()).toBe(201);
    await acceptRequest(forwardRoomId, charlie.access_token);
    const forwardGrantId = "forward_attachment_000001";
    const forwardUnsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: forwardRoomId, sender: bob.user_id, device_id: bob.device_id,
      type: "message.file", created_at: Date.now(), ciphertext: "opaque-forwarded-envelope",
      metadata: { mls_epoch: 1, attachment_id: forwardGrantId, forward_source_attachment_id: uploadedAttachment.attachment_id },
    };
    const forwardSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(forwardUnsigned)));
    const forwardRequest = () => SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(forwardRoomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...forwardUnsigned, signature: forwardSignature }) });
    expect((await forwardRequest()).status).toBe(201);
    expect((await forwardRequest()).status).toBe(201);
    expect(await env.DB.prepare("SELECT source_attachment_id, room_id, grant_event_id FROM attachment_grants WHERE grant_id = ?").bind(forwardGrantId).first()).toEqual({ source_attachment_id: uploadedAttachment.attachment_id, room_id: forwardRoomId, grant_event_id: forwardUnsigned.event_id });
    expect((await env.ARCHIVE.list()).objects).toHaveLength(1);
    expect([200, 206]).toContain((await SELF.fetch(`https://edgechat.test/api/v1/attachments/${forwardGrantId}`, { headers: { authorization: `Bearer ${charlie.access_token}` } })).status);
    expect((await SELF.fetch(`https://edgechat.test/api/v1/attachments/${forwardGrantId}`, { headers: { authorization: `Bearer ${alice.access_token}` } })).status).toBe(404);
    const usageAfterForward = await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${alice.access_token}` } });
    expect(await usageAfterForward.json()).toMatchObject({ attachment_bytes: 4, attachment_objects: 1 });

    await env.DB.prepare("UPDATE attachments SET created_at = 0 WHERE attachment_id = ?").bind(uploadedAttachment.attachment_id).run();
    expect(await purgeUncommittedAttachments(env)).toBe(0);
    const orphanBody = new Uint8Array([5, 6, 7]);
    const orphanUpload = await SELF.fetch("https://edgechat.test/api/v1/attachments", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "3", "x-content-sha256": await ciphertextDigest(orphanBody) }, body: orphanBody });
    const orphan = await orphanUpload.json() as { attachment_id: string };
    const orphanRow = await env.DB.prepare("SELECT object_key FROM attachments WHERE attachment_id = ?").bind(orphan.attachment_id).first<{ object_key: string }>();
    await env.DB.prepare("UPDATE attachments SET created_at = 0 WHERE attachment_id = ?").bind(orphan.attachment_id).run();
    expect(await purgeUncommittedAttachments(env)).toBe(1);
    expect(orphanRow && await env.ARCHIVE.get(orphanRow.object_key)).toBeNull();
    const usageAfterPurge = await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${alice.access_token}` } });
    expect(await usageAfterPurge.json()).toMatchObject({ attachment_bytes: 4, attachment_objects: 1 });

    const abandonedKey = "attachments/recoverable-r2-write";
    await env.ARCHIVE.put(abandonedKey, new Uint8Array([8, 9]));
    await env.DB.prepare("INSERT INTO pending_r2_writes (object_key, owner_user_id, kind, expected_bytes, created_at, attempts, last_error) VALUES (?, ?, 'attachment', 2, 0, 0, NULL)").bind(abandonedKey, alice.user_id).run();
    await env.DB.prepare("UPDATE user_storage_usage SET attachment_bytes = attachment_bytes + 2, attachment_objects = attachment_objects + 1 WHERE user_id = ?").bind(alice.user_id).run();
    expect(await processPendingR2Writes(env, Date.now())).toBe(1);
    expect(await env.ARCHIVE.get(abandonedKey)).toBeNull();
    expect(await env.DB.prepare("SELECT object_key FROM pending_r2_writes WHERE object_key = ?").bind(abandonedKey).first()).toBeNull();
    const usageAfterRecovery = await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${alice.access_token}` } });
    expect(await usageAfterRecovery.json()).toMatchObject({ attachment_bytes: 4, attachment_objects: 1 });

    const missingBody = new Uint8Array([10, 11]);
    const missingUpload = await SELF.fetch("https://edgechat.test/api/v1/attachments", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "2", "x-content-sha256": await ciphertextDigest(missingBody) }, body: missingBody });
    const missing = await missingUpload.json() as { attachment_id: string };
    const missingRow = await env.DB.prepare("SELECT object_key FROM attachments WHERE attachment_id = ?").bind(missing.attachment_id).first<{ object_key: string }>();
    await env.ARCHIVE.delete(missingRow!.object_key);
    expect((await SELF.fetch(`https://edgechat.test/api/v1/attachments/${missing.attachment_id}`, { headers: { authorization: `Bearer ${alice.access_token}` } })).status).toBe(503);
    expect(await env.DB.prepare("SELECT attachment_id FROM attachments WHERE attachment_id = ?").bind(missing.attachment_id).first()).toEqual({ attachment_id: missing.attachment_id });
    expect(await env.DB.prepare("SELECT attachment_id FROM attachment_repair_jobs WHERE attachment_id = ?").bind(missing.attachment_id).first()).toEqual({ attachment_id: missing.attachment_id });
    const usageAfterMissingRepair = await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${alice.access_token}` } });
    expect(await usageAfterMissingRepair.json()).toMatchObject({ attachment_bytes: 6, attachment_objects: 2 });
    const abandonMissing = await SELF.fetch("https://edgechat.test/api/v1/attachments/abandon", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ attachment_ids: [missing.attachment_id] }) });
    expect(await abandonMissing.json()).toEqual({ abandoned: 1 });

    const bobEditUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: bob.user_id, device_id: bob.device_id, type: "message.edit", created_at: Date.now(), ciphertext: "opaque-edit", metadata: { mls_epoch: 1, target_event_id: unsigned.event_id } };
    const bobEditSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(bobEditUnsigned)));
    const cannotEditAnotherSender = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...bobEditUnsigned, signature: bobEditSignature }) });
    expect(cannotEditAnotherSender.status).toBe(403);
    expect(await cannotEditAnotherSender.json()).toMatchObject({ code: "edit_forbidden" });

    const editUnsigned: Omit<ClientEvent, "signature"> = { ...bobEditUnsigned, event_id: eventId(), sender: alice.user_id, device_id: alice.device_id };
    const editSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(editUnsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...editUnsigned, signature: editSignature }) })).status).toBe(201);

    const reactionUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: bob.user_id, device_id: bob.device_id, type: "message.reaction", created_at: Date.now(), ciphertext: "opaque-reaction", metadata: { mls_epoch: 1, target_event_id: unsigned.event_id } };
    const reactionSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(reactionUnsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...reactionUnsigned, signature: reactionSignature }) })).status).toBe(201);
    expect(await env.DB.prepare("SELECT event_type, event_json FROM room_events WHERE event_id = ?").bind(reactionUnsigned.event_id).first()).toMatchObject({ event_type: "message.reaction" });

    const receiptUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: bob.user_id, device_id: bob.device_id, type: "receipt.read", created_at: Date.now(), ciphertext: "opaque-mls-read-receipt", metadata: { mls_epoch: 1 } };
    const receiptSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(receiptUnsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...receiptUnsigned, signature: receiptSignature }) })).status).toBe(201);
    const storedReceipt = await env.DB.prepare("SELECT event_type, event_json FROM room_events WHERE event_id = ?").bind(receiptUnsigned.event_id).first<{ event_type: string; event_json: string }>();
    expect(storedReceipt).toMatchObject({ event_type: "receipt.read" });
    expect(storedReceipt?.event_json).toContain("opaque-mls-read-receipt");
    expect(storedReceipt?.event_json).not.toContain("up_to_seq");

    const objectsBeforeExpiryPolicy = (await env.ARCHIVE.list()).objects.length;
    const expiryUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: bob.user_id, device_id: bob.device_id, type: "control.message-expiry", created_at: Date.now(), ciphertext: "opaque-mls-expiry-policy", metadata: { mls_epoch: 1 } };
    const expirySignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(expiryUnsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...expiryUnsigned, signature: expirySignature }) })).status).toBe(201);
    const storedExpiry = await env.DB.prepare("SELECT event_type, event_json FROM room_events WHERE event_id = ?").bind(expiryUnsigned.event_id).first<{ event_type: string; event_json: string }>();
    expect(storedExpiry).toMatchObject({ event_type: "control.message-expiry" });
    expect(storedExpiry?.event_json).toContain("opaque-mls-expiry-policy");
    expect(storedExpiry?.event_json).not.toContain("expires_in_seconds");
    expect((await env.ARCHIVE.list()).objects).toHaveLength(objectsBeforeExpiryPolicy);

    const contactUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: bob.user_id, device_id: bob.device_id, type: "message.contact", created_at: Date.now(), ciphertext: "opaque-mls-contact-card", metadata: { mls_epoch: 1 } };
    const contactSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(contactUnsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...contactUnsigned, signature: contactSignature }) })).status).toBe(201);
    const storedContact = await env.DB.prepare("SELECT event_type, event_json FROM room_events WHERE event_id = ?").bind(contactUnsigned.event_id).first<{ event_type: string; event_json: string }>();
    expect(storedContact).toMatchObject({ event_type: "message.contact" });
    expect(storedContact?.event_json).toContain("opaque-mls-contact-card");
    expect(storedContact?.event_json).not.toContain("display_name");
    expect(storedContact?.event_json).not.toContain("user_id");
    expect((await env.ARCHIVE.list()).objects).toHaveLength(objectsBeforeExpiryPolicy);

    const contactWithAttachmentUnsigned: Omit<ClientEvent, "signature"> = { ...contactUnsigned, event_id: eventId(), metadata: { mls_epoch: 1, attachment_id: "not-an-attachment" } };
    const contactWithAttachmentSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(contactWithAttachmentUnsigned)));
    const contactWithAttachment = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...contactWithAttachmentUnsigned, signature: contactWithAttachmentSignature }) });
    expect(contactWithAttachment.status).toBe(400); expect(await contactWithAttachment.json()).toMatchObject({ code: "invalid_attachment" });

    const durableTypingUnsigned: Omit<ClientEvent, "signature"> = { ...receiptUnsigned, event_id: eventId(), type: "typing.start", ciphertext: "must-not-be-stored" };
    const durableTypingSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(durableTypingUnsigned)));
    const durableTyping = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...durableTypingUnsigned, signature: durableTypingSignature }) });
    expect(durableTyping.status).toBe(409);
    expect(await durableTyping.json()).toMatchObject({ code: "ephemeral_only" });
    expect(await env.DB.prepare("SELECT event_id FROM room_events WHERE event_id = ?").bind(durableTypingUnsigned.event_id).first()).toBeNull();

    const noLease = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/compaction/lease`, { method: "POST", headers: { authorization: `Bearer ${alice.access_token}` } });
    expect(noLease.status).toBe(204);
    const memberLease = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/compaction/lease`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}` } });
    expect(memberLease.status).toBe(403);

    const bobDeleteUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: bob.user_id, device_id: bob.device_id, type: "message.delete", created_at: Date.now(), ciphertext: "opaque-delete", metadata: { mls_epoch: 1, target_event_id: unsigned.event_id } };
    const bobDeleteSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(bobDeleteUnsigned)));
    const cannotDeleteAnotherSender = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...bobDeleteUnsigned, signature: bobDeleteSignature }) });
    expect(cannotDeleteAnotherSender.status).toBe(403);

    const deleteUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: alice.user_id, device_id: alice.device_id, type: "message.delete", created_at: Date.now(), ciphertext: "opaque-delete", metadata: { mls_epoch: 1, target_event_id: unsigned.event_id } };
    const deleteSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(deleteUnsigned)));
    const deleteRequest = () => SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...deleteUnsigned, signature: deleteSignature }) });
    expect((await deleteRequest()).status).toBe(201);
    expect(committed && await env.ARCHIVE.get(committed.object_key)).not.toBeNull();
    expect(await env.DB.prepare("SELECT source_deleted_at FROM attachments WHERE attachment_id = ?").bind(uploadedAttachment.attachment_id).first()).toMatchObject({ source_deleted_at: expect.any(Number) });
    expect((await SELF.fetch(`https://edgechat.test/api/v1/attachments/${uploadedAttachment.attachment_id}`, { headers: { authorization: `Bearer ${alice.access_token}` } })).status).toBe(404);
    expect([200, 206]).toContain((await SELF.fetch(`https://edgechat.test/api/v1/attachments/${forwardGrantId}`, { headers: { authorization: `Bearer ${charlie.access_token}` } })).status);
    expect(await env.DB.prepare("SELECT attachment_id FROM attachment_deletions WHERE attachment_id = ?").bind(uploadedAttachment.attachment_id).first()).toBeNull();
    const usageAfterDelete = await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${alice.access_token}` } });
    expect(await usageAfterDelete.json()).toMatchObject({ attachment_bytes: 4, attachment_objects: 1 });
    expect((await deleteRequest()).status).toBe(201);

    const deleteForwardUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: forwardRoomId, sender: bob.user_id, device_id: bob.device_id, type: "message.delete", created_at: Date.now(), ciphertext: "opaque-forward-delete", metadata: { mls_epoch: 1, target_event_id: forwardUnsigned.event_id } };
    const deleteForwardSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(deleteForwardUnsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(forwardRoomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...deleteForwardUnsigned, signature: deleteForwardSignature }) })).status).toBe(201);
    expect(committed && await env.ARCHIVE.get(committed.object_key)).toBeNull();
    expect(await env.DB.prepare("SELECT attachment_id FROM attachments WHERE attachment_id = ?").bind(uploadedAttachment.attachment_id).first()).toBeNull();
    expect(await env.DB.prepare("SELECT grant_id FROM attachment_grants WHERE grant_id = ?").bind(forwardGrantId).first()).toBeNull();
    const usageAfterDeleteRetry = await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${alice.access_token}` } });
    expect(await usageAfterDeleteRetry.json()).toMatchObject({ attachment_bytes: 0, attachment_objects: 0 });

    expect(await SELF.fetch("https://edgechat.test/api/v1/users?q=Bob", { headers: { authorization: `Bearer ${alice.access_token}` } }).then((response) => response.json())).toEqual({ users: [] });
    expect(await SELF.fetch("https://edgechat.test/api/v1/users?q=%40bob%3Aremote.test", { headers: { authorization: `Bearer ${alice.access_token}` } }).then((response) => response.json())).toEqual({ users: [] });
    expect(await SELF.fetch(`https://edgechat.test/api/v1/users?q=${encodeURIComponent(alice.user_id)}`, { headers: { authorization: `Bearer ${alice.access_token}` } }).then((response) => response.json())).toEqual({ users: [] });
    const exactBob = await SELF.fetch(`https://edgechat.test/api/v1/users?q=${encodeURIComponent(bob.user_id)}`, { headers: { authorization: `Bearer ${alice.access_token}` } }).then((response) => response.json()) as { users: Array<{ user_id: string; display_name: string }> };
    expect(exactBob.users).toHaveLength(1);
    expect(exactBob.users[0]).toMatchObject({ user_id: bob.user_id });

    const block = await SELF.fetch(`https://edgechat.test/api/v1/users/${encodeURIComponent(bob.user_id)}/block`, { method: "PUT", headers: { authorization: `Bearer ${alice.access_token}` } });
    expect(block.status).toBe(204);
    expect(await env.DB.prepare("SELECT blocker_user_id, blocked_user_id FROM user_blocks").first()).toEqual({ blocker_user_id: alice.user_id, blocked_user_id: bob.user_id });
    const aliceRooms = await SELF.fetch("https://edgechat.test/api/v1/rooms", { headers: { authorization: `Bearer ${alice.access_token}` } }).then((response) => response.json()) as { rooms: Array<{ room_id: string; blocked_by_me: boolean }> };
    const bobRooms = await SELF.fetch("https://edgechat.test/api/v1/rooms", { headers: { authorization: `Bearer ${bob.access_token}` } }).then((response) => response.json()) as { rooms: Array<{ room_id: string; blocked_by_me: boolean }> };
    expect(aliceRooms.rooms.find((room) => room.room_id === roomId)?.blocked_by_me).toBe(true);
    expect(bobRooms.rooms.find((room) => room.room_id === roomId)?.blocked_by_me).toBe(false);
    expect(await SELF.fetch(`https://edgechat.test/api/v1/users?q=${encodeURIComponent(bob.user_id)}`, { headers: { authorization: `Bearer ${alice.access_token}` } }).then((response) => response.json())).toEqual({ users: [] });
    expect(await SELF.fetch(`https://edgechat.test/api/v1/users?q=${encodeURIComponent(alice.user_id)}`, { headers: { authorization: `Bearer ${bob.access_token}` } }).then((response) => response.json())).toEqual({ users: [] });
    const blockedClaim = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ user_ids: [alice.user_id], room_id: "!blocked-room-000001:localhost" }) });
    expect(blockedClaim.status).toBe(403);
    expect(await blockedClaim.json()).toMatchObject({ code: "interaction_not_allowed" });
    const blockedUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: bob.user_id, device_id: bob.device_id, type: "message.text", created_at: Date.now(), ciphertext: "must-not-be-ordered", metadata: { mls_epoch: 1 } };
    const blockedSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(blockedUnsigned)));
    const blockedSend = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...blockedUnsigned, signature: blockedSignature }) });
    expect(blockedSend.status).toBe(403);
    expect(await blockedSend.json()).toMatchObject({ code: "direct_unavailable" });
    expect(await env.DB.prepare("SELECT event_id FROM room_events WHERE event_id = ?").bind(blockedUnsigned.event_id).first()).toBeNull();
    const blockedAttachmentBody = new Uint8Array([1]);
    const blockedAttachment = await SELF.fetch("https://edgechat.test/api/v1/attachments", { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "1", "x-content-sha256": await ciphertextDigest(blockedAttachmentBody) }, body: blockedAttachmentBody });
    expect(blockedAttachment.status).toBe(403);
    expect(await blockedAttachment.json()).toMatchObject({ code: "direct_unavailable" });
    const blockedTicket = await SELF.fetch("https://edgechat.test/api/v1/ws-ticket", { method: "POST", headers: { authorization: `Bearer ${bob.access_token}` } }).then((response) => response.json()) as { ticket: string };
    expect((await SELF.fetch(`https://edgechat.test/api/v1/ws?room_id=${encodeURIComponent(roomId)}&ticket=${encodeURIComponent(blockedTicket.ticket)}`, { headers: { upgrade: "websocket" } })).status).toBe(403);
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);

    expect((await SELF.fetch(`https://edgechat.test/api/v1/users/${encodeURIComponent(bob.user_id)}/block`, { method: "DELETE", headers: { authorization: `Bearer ${alice.access_token}` } })).status).toBe(204);
    const restoredUnsigned: Omit<ClientEvent, "signature"> = { ...blockedUnsigned, event_id: eventId(), created_at: Date.now(), ciphertext: "allowed-after-unblock" };
    const restoredSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(restoredUnsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...restoredUnsigned, signature: restoredSignature }) })).status).toBe(201);

    const revoked = await SELF.fetch(`https://edgechat.test/api/v1/devices/${bob.device_id}`, { method: "DELETE", headers: { authorization: `Bearer ${bob.access_token}` } });
    expect(revoked.status).toBe(204);
    const denied = await SELF.fetch("https://edgechat.test/api/v1/me", { headers: { authorization: `Bearer ${bob.access_token}` } });
    expect(denied.status).toBe(401);
  });

  it("lists only the current user's blocked accounts with bounded keyset pagination and no R2 access", async () => {
    const alice = await register("blocked_list_alice", await device("blocked-list-alice-device"));
    const bob = await register("blocked_list_bob", await device("blocked-list-bob-device"));
    const carol = await register("blocked_list_carol", await device("blocked-list-carol-device"));
    const headers = { authorization: `Bearer ${alice.access_token}` };
    for (const target of [bob, carol]) {
      expect((await SELF.fetch(`https://edgechat.test/api/v1/users/${encodeURIComponent(target.user_id)}/block`, { method: "PUT", headers })).status).toBe(204);
    }

    const firstResponse = await SELF.fetch("https://edgechat.test/api/v1/users/blocked?limit=1", { headers });
    expect(firstResponse.status).toBe(200);
    const first = await firstResponse.json() as { users: Array<{ user_id: string; display_name: string; avatar_url: string | null; blocked_at: number }>; next_cursor: string | null };
    expect(first.users).toEqual([{ user_id: bob.user_id, display_name: "blocked_list_bob", avatar_url: null, blocked_at: expect.any(Number) }]);
    expect(first.next_cursor).toBe(bob.user_id);

    const second = await SELF.fetch(`https://edgechat.test/api/v1/users/blocked?limit=1&cursor=${encodeURIComponent(first.next_cursor!)}`, { headers }).then((response) => response.json()) as typeof first;
    expect(second).toEqual({ users: [{ user_id: carol.user_id, display_name: "blocked_list_carol", avatar_url: null, blocked_at: expect.any(Number) }], next_cursor: null });
    const bobView = await SELF.fetch("https://edgechat.test/api/v1/users/blocked", { headers: { authorization: `Bearer ${bob.access_token}` } }).then((response) => response.json());
    expect(bobView).toEqual({ users: [], next_cursor: null });
    expect((await SELF.fetch("https://edgechat.test/api/v1/users/blocked?limit=101", { headers })).status).toBe(400);
    expect((await SELF.fetch("https://edgechat.test/api/v1/users/blocked?cursor=not-a-user", { headers })).status).toBe(400);
    expect((await SELF.fetch("https://edgechat.test/api/v1/users/blocked")).status).toBe(401);
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);
  });

  it("syncs group-local hidden members without changing delivery or allocating R2 objects", async () => {
    const alice = await register("hidden_group_alice", await device("hidden-group-alice-device"));
    const bob = await register("hidden_group_bob", await device("hidden-group-bob-device"));
    const roomId = "!hidden-group-room01:localhost" as RoomId;
    const directId = "!hidden-direct-room1:localhost" as RoomId;
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO rooms (room_id,home_server,kind,name,current_seq,created_by,created_at) VALUES (?,?,?,?,0,?,?)").bind(roomId, "localhost", "group", "Quiet group", alice.user_id, now),
      env.DB.prepare("INSERT INTO room_members (room_id,user_id,role,joined_at,removed_at) VALUES (?,?,?, ?,NULL)").bind(roomId, alice.user_id, "owner", now),
      env.DB.prepare("INSERT INTO room_members (room_id,user_id,role,joined_at,removed_at) VALUES (?,?,?, ?,NULL)").bind(roomId, bob.user_id, "member", now),
      env.DB.prepare("INSERT INTO room_devices (room_id,device_id,user_id,joined_epoch,joined_seq,removed_epoch,created_at,removed_at) VALUES (?,?,?,0,0,NULL,?,NULL)").bind(roomId, alice.device_id, alice.user_id, now),
      env.DB.prepare("INSERT INTO room_devices (room_id,device_id,user_id,joined_epoch,joined_seq,removed_epoch,created_at,removed_at) VALUES (?,?,?,0,0,NULL,?,NULL)").bind(roomId, bob.device_id, bob.user_id, now),
      env.DB.prepare("INSERT INTO rooms (room_id,home_server,kind,name,current_seq,created_by,created_at) VALUES (?,?,?,?,0,?,?)").bind(directId, "localhost", "direct", null, alice.user_id, now),
      env.DB.prepare("INSERT INTO room_members (room_id,user_id,role,joined_at,removed_at) VALUES (?,?,?, ?,NULL)").bind(directId, alice.user_id, "owner", now),
      env.DB.prepare("INSERT INTO room_members (room_id,user_id,role,joined_at,removed_at) VALUES (?,?,?, ?,NULL)").bind(directId, bob.user_id, "member", now),
      env.DB.prepare("INSERT INTO room_devices (room_id,device_id,user_id,joined_epoch,joined_seq,removed_epoch,created_at,removed_at) VALUES (?,?,?,0,0,NULL,?,NULL)").bind(directId, alice.device_id, alice.user_id, now),
    ]);

    const endpoint = `https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/hidden-members/${encodeURIComponent(bob.user_id)}`;
    const hidden = await SELF.fetch(endpoint, { method: "PUT", headers: { authorization: `Bearer ${alice.access_token}` } });
    expect(hidden.status, await hidden.clone().text()).toBe(204);
    expect(await env.DB.prepare("SELECT room_id,user_id,hidden_user_id FROM group_hidden_members").first()).toEqual({ room_id: roomId, user_id: alice.user_id, hidden_user_id: bob.user_id });

    const aliceRoom = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}`, { headers: { authorization: `Bearer ${alice.access_token}` } }).then((response) => response.json()) as { room: { hidden_member_ids: string[] } };
    const bobRoom = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}`, { headers: { authorization: `Bearer ${bob.access_token}` } }).then((response) => response.json()) as { room: { hidden_member_ids: string[] } };
    expect(aliceRoom.room.hidden_member_ids).toEqual([bob.user_id]);
    expect(bobRoom.room.hidden_member_ids).toEqual([]);
    const sync = await SELF.fetch("https://edgechat.test/api/v1/sync?cursor=0", { headers: { authorization: `Bearer ${alice.access_token}` } }).then((response) => response.text());
    expect(sync).toContain("room.hidden_members.updated");
    expect(sync).not.toContain("hidden_user_id");
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);

    const self = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/hidden-members/${encodeURIComponent(alice.user_id)}`, { method: "PUT", headers: { authorization: `Bearer ${alice.access_token}` } });
    expect(self.status).toBe(400); expect(await self.json()).toMatchObject({ code: "invalid_hidden_member" });
    const direct = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(directId)}/hidden-members/${encodeURIComponent(bob.user_id)}`, { method: "PUT", headers: { authorization: `Bearer ${alice.access_token}` } });
    expect(direct.status).toBe(400); expect(await direct.json()).toMatchObject({ code: "not_group_chat" });

    expect((await SELF.fetch(endpoint, { method: "DELETE", headers: { authorization: `Bearer ${alice.access_token}` } })).status).toBe(204);
    expect(await env.DB.prepare("SELECT hidden_user_id FROM group_hidden_members").first()).toBeNull();
  });

  it("enforces account invitation policy before creating a private or group conversation", async () => {
    const aliceDevice = await device("privacy-alice-device"); const bobDevice = await device("privacy-bob-device");
    const alice = await register("privacy_alice", aliceDevice); const bob = await register("privacy_bob", bobDevice);
    const initial = await SELF.fetch("https://edgechat.test/api/v1/privacy", { headers: { authorization: `Bearer ${bob.access_token}` } });
    expect(await initial.json()).toEqual({ invitation_policy: "everyone" });
    const updated = await SELF.fetch("https://edgechat.test/api/v1/privacy", { method: "PUT", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ invitation_policy: "nobody" }) });
    expect(await updated.json()).toEqual({ invitation_policy: "nobody" });
    const deniedClaim = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ user_ids: [bob.user_id], room_id: "!privacy-denied-00001:localhost" }) });
    expect(deniedClaim.status).toBe(403); expect(await deniedClaim.json()).toMatchObject({ code: "invitation_not_allowed" });
    expect(await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages", { headers: { authorization: `Bearer ${bob.access_token}` } }).then((response) => response.json())).toMatchObject({ available: 1, claimed: 0 });
    const denied = await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: "!privacy-denied-00001:localhost", kind: "direct", members: [bob.user_id] }) });
    expect(denied.status).toBe(403); expect(await denied.json()).toMatchObject({ code: "invitation_not_allowed" });
    expect(await env.DB.prepare("SELECT room_id FROM rooms WHERE room_id = '!privacy-denied-00001:localhost'").first()).toBeNull();
    const sharedOnly = await SELF.fetch("https://edgechat.test/api/v1/privacy", { method: "PUT", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ invitation_policy: "shared_rooms" }) });
    expect(sharedOnly.status).toBe(200);
    const stillDenied = await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: "!privacy-shared-00001:localhost", kind: "group", members: [bob.user_id] }) });
    expect(stillDenied.status).toBe(403); expect(await stillDenied.json()).toMatchObject({ code: "invitation_not_allowed" });
    const now = Date.now(); const existingRoom = "!privacy-existing-001:localhost";
    await env.DB.batch([
      env.DB.prepare("INSERT INTO rooms (room_id, home_server, kind, name, current_seq, created_by, created_at, mls_epoch) VALUES (?, 'localhost', 'group', 'Existing group', 0, ?, ?, 1)").bind(existingRoom, alice.user_id, now),
      env.DB.prepare("INSERT INTO room_members VALUES (?, ?, 'owner', ?, NULL)").bind(existingRoom, alice.user_id, now),
      env.DB.prepare("INSERT INTO room_members VALUES (?, ?, 'member', ?, NULL)").bind(existingRoom, bob.user_id, now),
    ]);
    const allowedRoomId = "!privacy-allowed-0001:localhost";
    const allowedClaimResponse = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ user_ids: [bob.user_id], room_id: allowedRoomId }) });
    expect(allowedClaimResponse.status, await allowedClaimResponse.clone().text()).toBe(200);
    const allowedClaims = await allowedClaimResponse.json() as { key_packages: Array<{ claim_id: string; device_id: string }> };
    const allowedRoom = await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({
      room_id: allowedRoomId, kind: "direct", members: [bob.user_id], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1,
      mls_recipients: allowedClaims.key_packages.map((item) => item.device_id), mls_claim_ids: allowedClaims.key_packages.map((item) => item.claim_id),
    }) });
    expect(allowedRoom.status, await allowedRoom.clone().text()).toBe(201);
    const invalid = await SELF.fetch("https://edgechat.test/api/v1/privacy", { method: "PUT", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ invitation_policy: "contacts-ish" }) });
    expect(invalid.status).toBe(400); expect(await invalid.json()).toMatchObject({ code: "invalid_invitation_policy" });
  });

  it("keeps stranger message requests text-only and out of R2 until accepted", async () => {
    const aliceDevice = await device("request-alice-device"); const bobDevice = await device("request-bob-device"); const charlieDevice = await device("request-charlie-device");
    const alice = await register("request_alice", aliceDevice); const bob = await register("request_bob", bobDevice); const charlie = await register("request_charlie", charlieDevice);
    const roomId = "!message-request-0001:localhost" as RoomId;
    const claim = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ user_ids: [bob.user_id], room_id: roomId }) });
    const claims = await claim.json() as { key_packages: Array<{ claim_id: string; device_id: string }> };
    const retriedClaim = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ user_ids: [bob.user_id], room_id: roomId }) });
    expect((await retriedClaim.json() as { key_packages: Array<{ claim_id: string }> }).key_packages[0].claim_id).toBe(claims.key_packages[0].claim_id);
    expect(await env.DB.prepare("SELECT count(*) AS count FROM message_request_reservations WHERE room_id = ?").bind(roomId).first()).toEqual({ count: 1 });
    expect(await env.DB.prepare("SELECT request_count FROM message_request_rate_windows WHERE requester_user_id = ?").bind(alice.user_id).first()).toEqual({ request_count: 1 });
    const groupDrain = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ user_ids: [bob.user_id, charlie.user_id], room_id: "!fake-group-request:localhost" }) });
    expect(groupDrain.status).toBe(403); expect(await groupDrain.json()).toMatchObject({ code: "group_invitation_requires_contact" });
    expect(await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages", { headers: { authorization: `Bearer ${charlie.access_token}` } }).then((response) => response.json())).toMatchObject({ available: 1, claimed: 0 });
    const created = await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ room_id: roomId, kind: "direct", members: [bob.user_id], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: claims.key_packages.map((item) => item.device_id), mls_claim_ids: claims.key_packages.map((item) => item.claim_id) }) });
    expect(await created.json()).toMatchObject({ room_id: roomId, created: true, request_status: "pending" });
    expect(await env.DB.prepare("SELECT consumed_at FROM message_request_reservations WHERE room_id = ?").bind(roomId).first()).toMatchObject({ consumed_at: expect.any(Number) });
    const bobRooms = await SELF.fetch("https://edgechat.test/api/v1/rooms", { headers: { authorization: `Bearer ${bob.access_token}` } }).then((response) => response.json()) as { rooms: Array<Record<string, unknown>> };
    expect(bobRooms.rooms).toContainEqual(expect.objectContaining({ room_id: roomId, request_status: "pending", request_role: "recipient" }));

    const pendingSocket = async (accessToken: string) => {
      const { ticket } = await SELF.fetch("https://edgechat.test/api/v1/ws-ticket", { method: "POST", headers: { authorization: `Bearer ${accessToken}` } }).then((response) => response.json()) as { ticket: string };
      const response = await SELF.fetch(`https://edgechat.test/api/v1/ws?room_id=${encodeURIComponent(roomId)}&ticket=${encodeURIComponent(ticket)}&presence=1`, { headers: { upgrade: "websocket" } });
      const socket = response.webSocket!; const frames: Array<Record<string, unknown>> = [];
      socket.addEventListener("message", (message) => { frames.push(JSON.parse(String(message.data)) as Record<string, unknown>); }); socket.accept();
      await vi.waitFor(() => expect(frames.some((frame) => frame.type === "presence.snapshot")).toBe(true));
      return { socket, frames };
    };
    const alicePendingSocket = await pendingSocket(alice.access_token);
    const bobPendingSocket = await pendingSocket(bob.access_token);
    expect(alicePendingSocket.frames.find((frame) => frame.type === "presence.snapshot")).toMatchObject({ user_ids: [] });
    expect(bobPendingSocket.frames.find((frame) => frame.type === "presence.snapshot")).toMatchObject({ user_ids: [] });
    alicePendingSocket.socket.close(1000, "done"); bobPendingSocket.socket.close(1000, "done");

    const beforeAcceptBody = new Uint8Array([1]);
    const uploadBeforeAccept = await SELF.fetch("https://edgechat.test/api/v1/attachments", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "1", "x-content-sha256": await ciphertextDigest(beforeAcceptBody) }, body: beforeAcceptBody });
    expect(uploadBeforeAccept.status).toBe(409);
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);

    const signText = async (eventId: EventId) => {
      const unsigned: Omit<ClientEvent, "signature"> = { event_id: eventId, room_id: roomId, sender: alice.user_id, device_id: alice.device_id, type: "message.text", created_at: Date.now(), ciphertext: "opaque-request-text", metadata: { mls_epoch: 1 } };
      return { ...unsigned, signature: b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(unsigned))) };
    };
    const contactUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: alice.user_id, device_id: alice.device_id, type: "message.contact", created_at: Date.now(), ciphertext: "opaque-request-contact", metadata: { mls_epoch: 1 } };
    const contactSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(contactUnsigned)));
    const contactRequest = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...contactUnsigned, signature: contactSignature }) });
    expect(contactRequest.status).toBe(409); expect(await contactRequest.json()).toMatchObject({ code: "message_request_text_only" });
    const first = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify(await signText(eventId())) });
    expect(first.status, await first.clone().text()).toBe(201);
    const second = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify(await signText(eventId())) });
    expect(second.status).toBe(429); expect(await second.json()).toMatchObject({ code: "message_request_message_limit" });

    await acceptRequest(roomId, bob.access_token);
    const afterAcceptBody = new Uint8Array([2]);
    const uploadAfterAccept = await SELF.fetch("https://edgechat.test/api/v1/attachments", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "1", "x-content-sha256": await ciphertextDigest(afterAcceptBody) }, body: afterAcceptBody });
    expect(uploadAfterAccept.status, await uploadAfterAccept.clone().text()).toBe(201);
    expect((await env.ARCHIVE.list()).objects).toHaveLength(1);
  });

  it("lets operators review metadata-only reports through a D1-only audit trail", async () => {
    const aliceDevice = await device("report-alice-device"); const bobDevice = await device("report-bob-device");
    const alice = await register("report_alice", aliceDevice); const bob = await register("report_bob", bobDevice);
    const roomId = "!reported-request-001:localhost" as RoomId;
    const claim = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ user_ids: [bob.user_id], room_id: roomId }) });
    const claims = await claim.json() as { key_packages: Array<{ claim_id: string; device_id: string }> };
    const created = await SELF.fetch("https://edgechat.test/api/v1/rooms", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ room_id: roomId, kind: "direct", members: [bob.user_id], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: claims.key_packages.map((item) => item.device_id), mls_claim_ids: claims.key_packages.map((item) => item.claim_id) }) });
    expect(created.status, await created.clone().text()).toBe(201);
    const unsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: alice.user_id, device_id: alice.device_id, type: "message.text", created_at: Date.now(), ciphertext: "opaque-reported-text", metadata: { mls_epoch: 1 } };
    const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(unsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...unsigned, signature }) })).status).toBe(201);
    const reported = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/report`, { method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ category: "spam", event_id: unsigned.event_id }) });
    expect(reported.status, await reported.clone().text()).toBe(200);
    expect((await env.ARCHIVE.list()).objects).toHaveLength(0);

    expect((await SELF.fetch("https://edgechat.test/api/v1/operator/reports", { headers: { authorization: `Bearer ${alice.access_token}` } })).status).toBe(401);
    const operatorHeaders = { authorization: "Bearer operator-test-token-with-at-least-32-bytes" };
    const listed = await SELF.fetch("https://edgechat.test/api/v1/operator/reports?status=open&limit=1", { headers: operatorHeaders });
    expect(listed.status, await listed.clone().text()).toBe(200);
    const page = await listed.json() as { totals: Record<string, number>; reports: Array<{ report_id: string; status: string; event_id: string }>; next_cursor: string | null };
    expect(page.totals).toEqual({ total: 1, open: 1, confirmed: 0, dismissed: 0 });
    expect(page.reports[0]).toMatchObject({ room_id: roomId, category: "spam", status: "open", event_id: unsigned.event_id });
    expect(JSON.stringify(page)).not.toContain("opaque-reported-text");
    const resolved = await SELF.fetch(`https://edgechat.test/api/v1/operator/reports/${page.reports[0].report_id}`, { method: "PUT", headers: { ...operatorHeaders, "content-type": "application/json" }, body: JSON.stringify({ resolution: "confirmed", note: "repeated unsolicited request" }) });
    expect(await resolved.json()).toMatchObject({ report: { status: "confirmed", resolution_note: "repeated unsolicited request" }, action: { resolution: "confirmed" } });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM operator_report_actions WHERE report_id = ?").bind(page.reports[0].report_id).first()).toEqual({ count: 1 });
  });

  it("provisions a scoped personal bot, delivers to its owner, and revokes it", async () => {
    const ownerDevice = await device("owner-device");
    const botDevice = await device("weather-bot-device");
    const owner = await register("owner", ownerDevice);
    const provisioned = await SELF.fetch("https://edgechat.test/api/v1/bots", {
      method: "POST", headers: { authorization: `Bearer ${owner.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ display_name: "Weather", device: botDevice.body }),
    });
    expect(provisioned.status, await provisioned.clone().text()).toBe(201);
    const bot = await provisioned.json() as { bot_id: string; access_token: string; device_id: string; user_id: UserId };
    expect(bot.user_id).toBe(owner.user_id);

    const cannotDelegate = await SELF.fetch("https://edgechat.test/api/v1/bots", {
      method: "POST", headers: { authorization: `Bearer ${bot.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ display_name: "Nested", device: (await device("nested-device")).body }),
    });
    expect(cannotDelegate.status).toBe(403);
    const cannotInspectStorage = await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${bot.access_token}` } });
    expect(cannotInspectStorage.status).toBe(403);
    const cannotListDevices = await SELF.fetch("https://edgechat.test/api/v1/devices", { headers: { authorization: `Bearer ${bot.access_token}` } });
    expect(cannotListDevices.status).toBe(403);

    const roomId = "!personal-bot-room-0001:localhost" as RoomId;
    const claimsResponse = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", {
      method: "POST", headers: { authorization: `Bearer ${bot.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ user_ids: [owner.user_id], room_id: roomId }),
    });
    const claims = await claimsResponse.json() as { key_packages: Array<{ claim_id: string; device_id: string }> };
    expect(claims.key_packages.map((item) => item.device_id)).toEqual([owner.device_id]);
    const room = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { authorization: `Bearer ${bot.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: roomId, kind: "direct", name: "Weather 通知", members: [], mls_welcome: "opaque-welcome", mls_ratchet_tree: "opaque-tree", mls_epoch: 1, mls_recipients: claims.key_packages.map((item) => item.device_id), mls_claim_ids: claims.key_packages.map((item) => item.claim_id) }),
    });
    expect(room.status, await room.clone().text()).toBe(201);
    const cannotClaimAfterProvisioning = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", {
      method: "POST", headers: { authorization: `Bearer ${bot.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ user_ids: [owner.user_id], room_id: roomId }),
    });
    expect(cannotClaimAfterProvisioning.status).toBe(403);
    expect(await cannotClaimAfterProvisioning.json()).toMatchObject({ code: "bot_provisioned" });
    const outOfScope = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent("!another-room-0000001:localhost")}`, { headers: { authorization: `Bearer ${bot.access_token}` } });
    expect(outOfScope.status).toBe(403);
    const botRooms = await SELF.fetch("https://edgechat.test/api/v1/rooms", { headers: { authorization: `Bearer ${bot.access_token}` } });
    const botRoomBody = await botRooms.json() as { rooms: Array<{ room_id: string }> };
    expect(botRoomBody.rooms.map((item) => item.room_id)).toEqual([roomId]);
    await env.DB.prepare("UPDATE bot_integrations SET max_messages_per_minute = 1 WHERE bot_id = ?").bind(bot.bot_id).run();
    const wrongBotUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: owner.user_id, device_id: bot.device_id, type: "message.text", created_at: Date.now(), ciphertext: "wrong-bot-provenance", metadata: { mls_epoch: 1, sender_kind: "bot", bot_id: "bot_wrong" } };
    const wrongBotSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, botDevice.signing.privateKey, canonicalEventBytes(wrongBotUnsigned)));
    const wrongBot = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bot.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...wrongBotUnsigned, signature: wrongBotSignature }) });
    expect(wrongBot.status).toBe(403);
    expect(await wrongBot.json()).toMatchObject({ code: "bot_provenance_mismatch" });

    const spoofedBotUnsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: owner.user_id, device_id: owner.device_id, type: "message.text", created_at: Date.now(), ciphertext: "human-spoofed-bot-provenance", metadata: { mls_epoch: 1, sender_kind: "bot", bot_id: bot.bot_id } };
    const spoofedBotSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, ownerDevice.signing.privateKey, canonicalEventBytes(spoofedBotUnsigned)));
    const spoofedBot = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${owner.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...spoofedBotUnsigned, signature: spoofedBotSignature }) });
    expect(spoofedBot.status).toBe(403);
    expect(await spoofedBot.json()).toMatchObject({ code: "bot_provenance_forbidden" });

    const unsigned: Omit<ClientEvent, "signature"> = { event_id: eventId(), room_id: roomId, sender: owner.user_id, device_id: bot.device_id, type: "message.text", created_at: Date.now(), ciphertext: "opaque-bot-ciphertext", metadata: { mls_epoch: 1, sender_kind: "bot", bot_id: bot.bot_id } };
    const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, botDevice.signing.privateKey, canonicalEventBytes(unsigned)));
    const sent = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bot.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...unsigned, signature }) });
    expect(sent.status, await sent.clone().text()).toBe(201);
    const idempotentRetry = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bot.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...unsigned, signature }) });
    expect(idempotentRetry.status).toBe(201);
    const secondUnsigned: Omit<ClientEvent, "signature"> = { ...unsigned, event_id: eventId(), created_at: Date.now(), ciphertext: "second-opaque-bot-ciphertext" };
    const secondSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, botDevice.signing.privateKey, canonicalEventBytes(secondUnsigned)));
    const rateLimited = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bot.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...secondUnsigned, signature: secondSignature }) });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get("retry-after")).toBe("60");
    const receiptUnsigned: Omit<ClientEvent, "signature"> = { ...unsigned, event_id: eventId(), type: "receipt.read", created_at: Date.now(), ciphertext: "opaque-receipt" };
    const receiptSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, botDevice.signing.privateKey, canonicalEventBytes(receiptUnsigned)));
    const deniedCapability = await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, { method: "POST", headers: { authorization: `Bearer ${bot.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...receiptUnsigned, signature: receiptSignature }) });
    expect(deniedCapability.status).toBe(403);
    expect(await deniedCapability.json()).toMatchObject({ code: "bot_capability_scope" });
    const synced = await SELF.fetch("https://edgechat.test/api/v1/sync?cursor=0", { headers: { authorization: `Bearer ${owner.access_token}` } });
    expect(await synced.text()).toContain("opaque-bot-ciphertext");

    const revoked = await SELF.fetch(`https://edgechat.test/api/v1/bots/${bot.bot_id}`, { method: "DELETE", headers: { authorization: `Bearer ${owner.access_token}` } });
    expect(revoked.status).toBe(204);
    const denied = await SELF.fetch("https://edgechat.test/api/v1/me", { headers: { authorization: `Bearer ${bot.access_token}` } });
    expect(denied.status).toBe(401);
  });

  it("lists paginated D1-backed room retention state without bucket inspection", async () => {
    const currentDevice = await device("retention-operator-device");
    const account = await register("retention_operator", currentDevice);
    const headers = { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" };
    const operatorHeaders = { authorization: "Bearer operator-test-token-with-at-least-32-bytes" };
    const roomIds = ["!operator-room-aaaa:localhost", "!operator-room-bbbb:localhost"] as RoomId[];
    for (const roomId of roomIds) {
      const response = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
        method: "POST", headers,
        body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }),
      });
      expect(response.status, await response.clone().text()).toBe(201);
    }
    const finite = await SELF.fetch(`https://edgechat.test/api/v1/operator/rooms/${encodeURIComponent(roomIds[0])}/retention`, {
      method: "PUT", headers: { ...operatorHeaders, "content-type": "application/json" },
      body: JSON.stringify({ retention_days: 30, minimum_device_copies: 1 }),
    });
    expect(finite.status, await finite.clone().text()).toBe(200);

    expect((await SELF.fetch("https://edgechat.test/api/v1/operator/rooms", { headers: { authorization: `Bearer ${account.access_token}` } })).status).toBe(401);
    const first = await SELF.fetch("https://edgechat.test/api/v1/operator/rooms?limit=1", { headers: operatorHeaders });
    expect(first.status, await first.clone().text()).toBe(200);
    const firstPage = await first.json() as { totals: Record<string, number>; rooms: Array<Record<string, unknown>>; next_cursor: string };
    expect(firstPage.totals).toMatchObject({ rooms: 2, finite_rooms: 1, indefinite_rooms: 1, archive_objects: 0, pending_delete_objects: 0 });
    expect(firstPage.rooms).toHaveLength(1);
    expect(firstPage.rooms[0]).toMatchObject({ room_id: roomIds[0], retention_days: 30, active_members: 1, active_devices: 1, acknowledged_devices: 0, archive_objects: 0 });
    expect(firstPage.next_cursor).toBe(roomIds[0]);

    const second = await SELF.fetch(`https://edgechat.test/api/v1/operator/rooms?limit=1&cursor=${encodeURIComponent(firstPage.next_cursor)}`, { headers: operatorHeaders });
    expect(await second.json()).toMatchObject({ rooms: [{ room_id: roomIds[1], retention_days: null }], next_cursor: null });
    expect(await SELF.fetch("https://edgechat.test/api/v1/operator/rooms?policy=finite", { headers: operatorHeaders }).then((response) => response.json())).toMatchObject({ rooms: [{ room_id: roomIds[0] }] });
    expect(await SELF.fetch("https://edgechat.test/api/v1/operator/rooms?policy=indefinite", { headers: operatorHeaders }).then((response) => response.json())).toMatchObject({ rooms: [{ room_id: roomIds[1] }] });
    expect((await SELF.fetch("https://edgechat.test/api/v1/operator/rooms?policy=broken", { headers: operatorHeaders })).status).toBe(400);
  });

  it("reports D1-backed operator totals and enforces reversible per-user storage overrides", async () => {
    const currentDevice = await device("quota-operator-device");
    const account = await register("quota_operator", currentDevice);
    const operatorHeaders = { authorization: "Bearer operator-test-token-with-at-least-32-bytes" };
    const endpoint = `https://edgechat.test/api/v1/operator/users/${encodeURIComponent(account.user_id)}/storage-limit`;

    expect((await SELF.fetch("https://edgechat.test/api/v1/operator/storage", { headers: { authorization: `Bearer ${account.access_token}` } })).status).toBe(401);
    expect((await SELF.fetch("https://edgechat.test/api/v1/operator/event-receipt-keys", { headers: { authorization: `Bearer ${account.access_token}` } })).status).toBe(401);
    const receiptKeys = await SELF.fetch("https://edgechat.test/api/v1/operator/event-receipt-keys", { headers: operatorHeaders });
    expect(receiptKeys.status).toBe(200);
    expect(await receiptKeys.json()).toEqual({
      enabled: true, active_key_id: "test-v1", verification_key_ids: ["test-v1"], error: null,
    });
    const initial = await SELF.fetch("https://edgechat.test/api/v1/operator/storage?limit=1", { headers: operatorHeaders });
    expect(initial.status, await initial.clone().text()).toBe(200);
    expect(await initial.json()).toMatchObject({ totals: { users: 1, used_bytes: 0, used_objects: 0, pending_write_objects: 0 }, users: [{ user_id: account.user_id, quota_source: "default" }] });

    const override = await SELF.fetch(endpoint, {
      method: "PUT", headers: { ...operatorHeaders, "content-type": "application/json" }, body: JSON.stringify({ quota_bytes: 3, object_limit: 1 }),
    });
    expect(override.status, await override.clone().text()).toBe(200);
    expect(await override.json()).toMatchObject({ user_id: account.user_id, quota_bytes: 3, object_limit: 1, quota_source: "override" });
    expect(await SELF.fetch("https://edgechat.test/api/v1/storage", { headers: { authorization: `Bearer ${account.access_token}` } }).then((response) => response.json())).toMatchObject({ quota_bytes: 3, object_limit: 1, quota_source: "override" });

    const roomId = "!quota-operator-room:localhost" as RoomId;
    const room = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }),
    });
    expect(room.status, await room.clone().text()).toBe(201);
    const upload = async (bytes: number[]) => {
      const body = new Uint8Array(bytes);
      return SELF.fetch("https://edgechat.test/api/v1/attachments", {
        method: "POST", headers: { authorization: `Bearer ${account.access_token}`, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": String(bytes.length), "x-content-sha256": await ciphertextDigest(body) }, body,
      });
    };
    expect((await upload([1, 2, 3, 4])).status).toBe(413);
    expect((await upload([1, 2, 3])).status).toBe(201);
    expect((await upload([4])).status).toBe(413);

    const used = await SELF.fetch("https://edgechat.test/api/v1/operator/storage", { headers: operatorHeaders }).then((response) => response.json()) as { totals: Record<string, number>; users: Array<Record<string, unknown>> };
    expect(used.totals).toMatchObject({ used_bytes: 3, used_objects: 1, attachment_bytes: 3, attachment_objects: 1, pending_write_objects: 0 });
    expect(used.users[0]).toMatchObject({ user_id: account.user_id, used_bytes: 3, quota_bytes: 3, object_limit: 1, quota_source: "override" });

    const reset = await SELF.fetch(endpoint, { method: "DELETE", headers: operatorHeaders });
    expect(reset.status).toBe(200);
    expect(await reset.json()).toMatchObject({ quota_source: "default", quota_bytes: 2_147_483_648, object_limit: 100_000 });
    expect((await upload([4])).status).toBe(201);
  });

  it("exports paginated server metadata and ciphertext without reading object bodies", async () => {
    const currentDevice = await device("export-device");
    const account = await register("export_user", currentDevice);
    const headers = { authorization: `Bearer ${account.access_token}` };
    const roomId = "!account-export-room:localhost" as RoomId;
    const room = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }),
    });
    expect(room.status, await room.clone().text()).toBe(201);
    const attachmentBody = new Uint8Array([9, 8, 7, 6]);
    const attachment = await SELF.fetch("https://edgechat.test/api/v1/attachments", {
      method: "POST", headers: { ...headers, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "4", "x-content-sha256": await ciphertextDigest(attachmentBody) }, body: attachmentBody,
    });
    const { attachment_id: attachmentId } = await attachment.json() as { attachment_id: string };
    const unsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: roomId, sender: account.user_id, device_id: account.device_id,
      type: "message.text", created_at: Date.now(), ciphertext: "opaque-export-ciphertext",
      metadata: { mls_epoch: 1, attachment_id: attachmentId },
    };
    const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, currentDevice.signing.privateKey, canonicalEventBytes(unsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ ...unsigned, signature }),
    })).status).toBe(201);

    const manifestResponse = await SELF.fetch("https://edgechat.test/api/v1/account/export", { headers });
    expect(manifestResponse.status, await manifestResponse.clone().text()).toBe(200);
    const manifestText = await manifestResponse.text();
    expect(manifestText).not.toContain("correct-horse-battery");
    expect(JSON.parse(manifestText)).toMatchObject({
      version: 1,
      user: { user_id: account.user_id, display_name: "export_user" },
      encryption: { server_plaintext_available: false, local_crypto_state_included: false },
      pages: {
        rooms: "/api/v1/account/export/rooms",
        events: "/api/v1/account/export/events",
        objects: "/api/v1/account/export/objects",
      },
    });
    const rooms = await SELF.fetch("https://edgechat.test/api/v1/account/export/rooms?limit=1", { headers }).then((response) => response.json());
    expect(rooms).toMatchObject({ rooms: [{ room_id: roomId, role: "owner", removed_at: null }], next_cursor: null });
    const events = await SELF.fetch("https://edgechat.test/api/v1/account/export/events?limit=1", { headers }).then((response) => response.json());
    expect(events).toMatchObject({ events: [{ event: { event_id: unsigned.event_id, ciphertext: unsigned.ciphertext } }], next_cursor: null });
    const objects = await SELF.fetch("https://edgechat.test/api/v1/account/export/objects?limit=1", { headers }).then((response) => response.json());
    expect(objects).toMatchObject({ objects: [{ kind: "attachment", object_id: attachmentId, room_id: roomId, ciphertext_bytes: 4, download_path: `/api/v1/attachments/${attachmentId}` }], next_cursor: null });
  });

  it("deletes a user while retaining shared ciphertext under the surviving owner", async () => {
    const aliceDevice = await device("delete-alice-device");
    const bobDevice = await device("delete-bob-device");
    const alice = await register("delete_alice", aliceDevice);
    const bob = await register("delete_bob", bobDevice);
    const roomId = "!account-delete-shared:localhost" as RoomId;
    const claimsResponse = await SELF.fetch("https://edgechat.test/api/v1/mls/key-packages/claim", {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ user_ids: [bob.user_id], room_id: roomId }),
    });
    const claims = await claimsResponse.json() as { key_packages: Array<{ claim_id: string; device_id: string }> };
    const room = await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [bob.user_id], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: claims.key_packages.map((item) => item.device_id), mls_claim_ids: claims.key_packages.map((item) => item.claim_id) }),
    });
    expect(room.status, await room.clone().text()).toBe(201);
    await acceptRequest(roomId, bob.access_token);
    const uploadBody = new Uint8Array([4, 5, 6]);
    const upload = await SELF.fetch("https://edgechat.test/api/v1/attachments", {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "3", "x-content-sha256": await ciphertextDigest(uploadBody) }, body: uploadBody,
    });
    const { attachment_id: attachmentId } = await upload.json() as { attachment_id: string };
    const unsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: roomId, sender: alice.user_id, device_id: alice.device_id,
      type: "message.file", created_at: Date.now(), ciphertext: "retained-shared-ciphertext",
      metadata: { mls_epoch: 1, attachment_id: attachmentId },
    };
    const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, aliceDevice.signing.privateKey, canonicalEventBytes(unsigned)));
    expect((await SELF.fetch(`https://edgechat.test/api/v1/rooms/${encodeURIComponent(roomId)}/events`, {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ ...unsigned, signature }),
    })).status).toBe(201);
    const objectKey = (await env.DB.prepare("SELECT object_key FROM attachments WHERE attachment_id = ?").bind(attachmentId).first<{ object_key: string }>())!.object_key;
    const ticket = await SELF.fetch("https://edgechat.test/api/v1/ws-ticket", { method: "POST", headers: { authorization: `Bearer ${alice.access_token}` } }).then((response) => response.json()) as { ticket: string };
    const socketResponse = await SELF.fetch(`https://edgechat.test/api/v1/ws?room_id=${encodeURIComponent(roomId)}&ticket=${encodeURIComponent(ticket.ticket)}`, { headers: { upgrade: "websocket" } });
    const socket = socketResponse.webSocket!; socket.accept();
    const socketClosed = new Promise<{ code: number; reason: string }>((resolve) => socket.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason }), { once: true }));

    const deletion = await SELF.fetch("https://edgechat.test/api/v1/account/deletion", {
      method: "POST", headers: { authorization: `Bearer ${alice.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ password: "correct-horse-battery" }),
    });
    expect(deletion.status, await deletion.clone().text()).toBe(202);
    const deletionJob = await deletion.json() as { deletion_id: string; status: string };
    expect(deletionJob).toMatchObject({ status: "processing", rooms: { pending: 1, complete: 0 }, objects: { pending: 0, complete: 0 } });
    expect(await socketClosed).toEqual({ code: 4006, reason: "account deletion requested" });
    expect((await SELF.fetch("https://edgechat.test/api/v1/me", { headers: { authorization: `Bearer ${alice.access_token}` } })).status).toBe(409);
    const tasks = await SELF.fetch("https://edgechat.test/api/v1/account-removals", { headers: { authorization: `Bearer ${bob.access_token}` } }).then((response) => response.json()) as { tasks: Array<{ deletion_id: string; room_id: RoomId; target_user_id: UserId; expected_epoch: number }> };
    expect(tasks.tasks).toEqual([{ deletion_id: deletionJob.deletion_id, room_id: roomId, expected_epoch: 2, target_user_id: alice.user_id, target_device_ids: [alice.device_id], name: null, kind: "direct" }]);
    const removalUnsigned: Omit<ClientEvent, "signature"> = {
      event_id: eventId(), room_id: roomId, sender: bob.user_id, device_id: bob.device_id,
      type: "control.group.commit", created_at: Date.now(), ciphertext: "opaque-mls-account-removal-commit",
      metadata: { mls_epoch: 2, account_deletion_id: deletionJob.deletion_id, target_user_id: alice.user_id },
    };
    const removalSignature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, bobDevice.signing.privateKey, canonicalEventBytes(removalUnsigned)));
    const committedRemoval = await SELF.fetch(`https://edgechat.test/api/v1/account-removals/${deletionJob.deletion_id}/rooms/${encodeURIComponent(roomId)}`, {
      method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ event: { ...removalUnsigned, signature: removalSignature } }),
    });
    expect(committedRemoval.status, await committedRemoval.clone().text()).toBe(200);
    expect(await committedRemoval.json()).toMatchObject({ deletion: { status: "complete", rooms: { pending: 0, complete: 1 } }, event: { event_id: removalUnsigned.event_id, seq: 2 } });
    const removalRetry = await SELF.fetch(`https://edgechat.test/api/v1/account-removals/${deletionJob.deletion_id}/rooms/${encodeURIComponent(roomId)}`, {
      method: "POST", headers: { authorization: `Bearer ${bob.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ event: { ...removalUnsigned, signature: removalSignature } }),
    });
    expect(removalRetry.status, await removalRetry.clone().text()).toBe(200);
    expect(await removalRetry.json()).toMatchObject({ event: { event_id: removalUnsigned.event_id, seq: 2, signature: removalSignature } });
    expect((await SELF.fetch("https://edgechat.test/api/v1/me", { headers: { authorization: `Bearer ${alice.access_token}` } })).status).toBe(401);
    expect(await env.DB.prepare("SELECT display_name, deleted_at FROM users WHERE user_id = ?").bind(alice.user_id).first()).toMatchObject({ display_name: "Deleted user" });
    expect(await env.DB.prepare("SELECT created_by FROM rooms WHERE room_id = ?").bind(roomId).first()).toEqual({ created_by: bob.user_id });
    expect(await env.DB.prepare("SELECT role, removed_at FROM room_members WHERE room_id = ? AND user_id = ?").bind(roomId, alice.user_id).first()).toMatchObject({ role: "member" });
    expect(await env.DB.prepare("SELECT role, removed_at FROM room_members WHERE room_id = ? AND user_id = ?").bind(roomId, bob.user_id).first()).toEqual({ role: "owner", removed_at: null });
    expect(await env.DB.prepare("SELECT uploader_user_id FROM attachments WHERE attachment_id = ?").bind(attachmentId).first()).toEqual({ uploader_user_id: bob.user_id });
    expect(await env.DB.prepare("SELECT attachment_bytes, attachment_objects FROM user_storage_usage WHERE user_id = ?").bind(bob.user_id).first()).toEqual({ attachment_bytes: 3, attachment_objects: 1 });
    expect(await env.ARCHIVE.get(objectKey)).not.toBeNull();
    expect([200, 206]).toContain((await SELF.fetch(`https://edgechat.test/api/v1/attachments/${attachmentId}`, { headers: { authorization: `Bearer ${bob.access_token}` } })).status);
  });

  it("removes private-room R2 objects and metadata during account deletion", async () => {
    const currentDevice = await device("delete-private-device");
    const account = await register("delete_private", currentDevice);
    const headers = { authorization: `Bearer ${account.access_token}` };
    const roomId = "!account-delete-private:localhost" as RoomId;
    expect((await SELF.fetch("https://edgechat.test/api/v1/rooms", {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ room_id: roomId, kind: "direct", members: [], mls_welcome: "welcome", mls_ratchet_tree: "tree", mls_epoch: 1, mls_recipients: [], mls_claim_ids: [] }),
    })).status).toBe(201);
    const uploadBody = new Uint8Array([1, 2]);
    const upload = await SELF.fetch("https://edgechat.test/api/v1/attachments", {
      method: "POST", headers: { ...headers, "x-room-id": roomId, "x-attachment-id": newAttachmentId(), "content-length": "2", "x-content-sha256": await ciphertextDigest(uploadBody) }, body: uploadBody,
    });
    const attachment = await upload.json() as { attachment_id: string };
    const objectKey = (await env.DB.prepare("SELECT object_key FROM attachments WHERE attachment_id = ?").bind(attachment.attachment_id).first<{ object_key: string }>())!.object_key;
    const segmentKey = `rooms/${encodeURIComponent(roomId)}/segments/account-delete-test.bin`;
    await env.ARCHIVE.put(segmentKey, new Uint8Array([3, 4, 5]));
    await env.DB.batch([
      env.DB.prepare("INSERT INTO archive_segments (segment_id, room_id, start_seq, end_seq, object_key, byte_size, created_at) VALUES ('delete-segment', ?, 1, 1, ?, 3, ?)").bind(roomId, segmentKey, Date.now()),
      env.DB.prepare("UPDATE user_storage_usage SET archive_bytes = archive_bytes + 3, archive_objects = archive_objects + 1 WHERE user_id = ?").bind(account.user_id),
    ]);
    const rejected = await SELF.fetch("https://edgechat.test/api/v1/account/deletion", {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ password: "definitely-wrong" }),
    });
    expect(rejected.status).toBe(401);
    expect((await SELF.fetch("https://edgechat.test/api/v1/me", { headers })).status).toBe(200);
    const deletion = await SELF.fetch("https://edgechat.test/api/v1/account/deletion", {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ password: "correct-horse-battery" }),
    });
    expect(deletion.status, await deletion.clone().text()).toBe(202);
    expect(await deletion.json()).toMatchObject({ status: "complete", rooms: { pending: 0, complete: 1 }, objects: { pending: 0, complete: 2 } });
    expect(await env.ARCHIVE.get(objectKey)).toBeNull();
    expect(await env.ARCHIVE.get(segmentKey)).toBeNull();
    expect(await env.DB.prepare("SELECT room_id FROM rooms WHERE room_id = ?").bind(roomId).first()).toBeNull();
    expect(await env.DB.prepare("SELECT attachment_id FROM attachments WHERE attachment_id = ?").bind(attachment.attachment_id).first()).toBeNull();
    expect(await env.DB.prepare("SELECT device_id FROM devices WHERE user_id = ?").bind(account.user_id).first()).toBeNull();
    expect(await env.DB.prepare("SELECT user_id FROM user_storage_usage WHERE user_id = ?").bind(account.user_id).first()).toBeNull();
    expect(await env.DB.prepare("SELECT count(*) AS count FROM account_deletion_objects").first()).toEqual({ count: 0 });
    expect(await env.DB.prepare("SELECT requested_by_device_id, object_count FROM account_deletions WHERE user_id = ?").bind(account.user_id).first()).toEqual({ requested_by_device_id: "deleted", object_count: 2 });
    const relogin = await SELF.fetch("https://edgechat.test/api/v1/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: account.user_id, password: "correct-horse-battery", device: currentDevice.body }),
    });
    expect(relogin.status).toBe(401);
  });
});

it("keeps contact handles separate from permanent IDs and rejects conflicting or stale changes", async () => {
  const alice = await registerOpaque("Alice", await device("handle-alice"));
  const bob = await register("bob", await device("handle-bob"));
  const update = (token: string, handle: string | null, previous: string | null = null) =>
    SELF.fetch("https://edgechat.test/api/v1/me/handle", {
      method: "PUT", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ handle, previous }),
    });
  const lookup = async (name: string) => (await SELF.fetch(
    "https://edgechat.test/api/v1/users?q=" + encodeURIComponent("@" + name + ":localhost"),
    { headers: { authorization: "Bearer " + bob.access_token } },
  )).json();
  expect((await update(alice.access_token, "bad.name")).status).toBe(400);
  expect((await update(alice.access_token, "bob")).status).toBe(409);
  expect(await (await update(alice.access_token, "@Alice")).json()).toEqual({ handle: "alice" });
  expect((await update(alice.access_token, "Alice")).status).toBe(200);
  expect((await update(bob.access_token, "ALICE")).status).toBe(409);
  expect(await lookup("alice")).toMatchObject({ users: [{ user_id: alice.user_id }] });
  const collision = await SELF.fetch("https://edgechat.test/api/v1/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ localpart: "alice", password: "correct-horse-battery", device: (await device("handle-conflict")).body }),
  });
  expect(collision.status).toBe(409);
  expect((await update(alice.access_token, "new_name", "alice")).status).toBe(200);
  expect(await (await update(alice.access_token, "stale", "alice")).json()).toMatchObject({ code: "handle_changed" });
  expect(await lookup("alice")).toEqual({ users: [] });
  expect(await lookup("new_name")).toMatchObject({ users: [{ user_id: alice.user_id }] });
  expect((await update(alice.access_token, null, "new_name")).status).toBe(200);
  expect(await lookup("new_name")).toEqual({ users: [] });
  expect(await lookup(alice.user_id.split(":")[0].slice(1))).toMatchObject({ users: [{ user_id: alice.user_id }] });
  const claims = await Promise.all([update(alice.access_token, "shared"), update(bob.access_token, "shared")]);
  expect(claims.map(response => response.status).sort()).toEqual([200, 409]);
});

describe("single-use chat invitations", () => {
  const call = (path: string, access?: string, data: object = {}, method = "POST") =>
    SELF.fetch("https://edgechat.test/api/v1/" + path, { method, headers: {
      "content-type": "application/json", ...(access ? { authorization: "Bearer " + access } : {}),
    }, body: JSON.stringify(data) });
  async function invite(access: string) {
    const response = await call("chat-invites", access);
    expect(response.status).toBe(201);
    return response.json() as Promise<import("@edgechat/protocol").ChatInvite>;
  }
  async function signup(token: string, invite_id: string) {
    const client = await device(crypto.randomUUID());
    return call("register/opaque", undefined, {
      chat_invite: { token, invite_id }, display_name: "Guest",
      account_credential: b64url(crypto.getRandomValues(new Uint8Array(32)).buffer),
      device: { ...client.body, device_credential: b64url(crypto.getRandomValues(new Uint8Array(32)).buffer) },
    });
  }
  it("separates registration authority, aliases, revocation and short expiry", async () => {
    const owner = await register("issuer", await device("issuer"));
    const peer = await register("peer", await device("peer"));
    const ref = await invite(owner.access_token);
    expect(ref.code).toMatch(/^[2-9A-HJ-NP-Z]{8}$/);
    expect(ref.allow_registration).toBe(false);
    expect((await call("chat-invites/register", peer.access_token)).status).toBe(403);
    expect((await signup(ref.token, ref.invite_id)).status).toBe(409);
    expect((await call("chat-invites/redeem", owner.access_token, ref)).status).toBe(409);
    const preview = (token: string) => call("chat-invites/preview", undefined, { token });
    expect(await (await preview(ref.code)).json()).toMatchObject({ display_name: "issuer", claimed: false });
    const stored = await env.DB.prepare("SELECT * FROM chat_invites WHERE invite_id = ?").bind(ref.invite_id).first();
    expect(JSON.stringify(stored)).not.toContain(ref.token);
    expect(JSON.stringify(stored)).not.toContain(ref.code);
    await env.DB.prepare("UPDATE chat_invites SET code_expires_at = 0 WHERE invite_id = ?").bind(ref.invite_id).run();
    expect((await preview(ref.code)).status).toBe(409);
    expect((await preview(ref.token)).status).toBe(200);
    const revoke = (access: string) => call("chat-invites/" + ref.invite_id, access, {}, "DELETE");
    expect((await revoke(peer.access_token)).status).toBe(409);
    expect((await revoke(owner.access_token)).status).toBe(200);
    expect((await preview(ref.token)).status).toBe(409);
  });

  it("honors blocks and resolves an existing pending chat exactly once", async () => {
    const owner = await register("chatowner", await device("chatowner"));
    const peer = await register("chatpeer", await device("chatpeer"));
    const room_id = `!${crypto.randomUUID()}:localhost`;
    const response = await call("mls/key-packages/claim", owner.access_token, { user_ids: [peer.user_id], room_id });
    const { key_packages } = await response.json() as { key_packages: { claim_id: string; device_id: string }[] };
    const created = await call("rooms", owner.access_token, {
      kind: "direct", room_id, members: [peer.user_id], mls_epoch: 1, mls_welcome: "welcome", mls_ratchet_tree: "tree",
      mls_recipients: key_packages.map(k => k.device_id), mls_claim_ids: key_packages.map(k => k.claim_id),
    });
    expect(await created.json()).toMatchObject({ request_status: "pending" });
    const ref = await invite(owner.access_token);
    const accept = () => call("chat-invites/redeem", peer.access_token, ref);
    expect(await (await accept()).json()).toMatchObject({ room_id });
    expect(await (await accept()).json()).toMatchObject({ room_id });
    expect(await env.DB.prepare("SELECT status FROM direct_message_requests WHERE room_id = ?").bind(room_id).first()).toEqual({ status: "accepted" });
    expect((await call("users/" + encodeURIComponent(peer.user_id) + "/block", owner.access_token, {}, "PUT")).status).toBe(204);
    expect((await accept()).status).toBe(403);
  });

  it("atomically registers just one account and scopes the claim to its direct peer", async () => {
    const owner = await register("sender", await device("sender"));
    const other = await register("other", await device("other"));
    const ref = await invite(owner.access_token);
    await env.DB.prepare("UPDATE chat_invites SET allow_registration = 1 WHERE invite_id = ?").bind(ref.invite_id).run();
    const attempts = await Promise.all([signup(ref.code, ref.invite_id), signup(ref.token, ref.invite_id)]);
    expect(attempts.map(r => r.status).sort()).toEqual([201, 409]);
    const winner = await attempts.find(r => r.status === 201)!.json() as { access_token: string };
    expect(await env.DB.prepare("SELECT count(*) AS n FROM users WHERE display_name = 'Guest'").first()).toEqual({ n: 1 });
    expect((await call("chat-invites/preview", undefined, ref)).status).toBe(409);
    expect((await call("chat-invites/redeem", other.access_token, ref)).status).toBe(409);
    expect((await call("chat-invites/redeem", winner.access_token, ref)).status).toBe(200);
    const claim = (user: string) => call("mls/key-packages/claim", winner.access_token, {
      user_ids: [user], chat_invite_id: ref.invite_id, room_id: "!invite-test-123456:localhost",
    });
    expect((await claim(other.user_id)).status).toBe(409);
    expect((await claim(owner.user_id)).status).toBe(200);
  });
});
