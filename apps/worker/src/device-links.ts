import { type Env, type AuthContext } from "./env";
import { createDatabase } from "./database";
import { randomId, sha256, HttpError, readJson, stringField, json, fromB64url } from "./http";
import { batch } from "@sundoge/kysely-d1";
import { finalizeDeviceRevocation } from "./revocations";
import { logSecurityEvent } from "./security-events";
import { requireUser } from "./access";
import { sql } from "kysely";
import { validatePublicKeys } from "./auth";
import { DEVICE_PAIRING_ALPHABET, DEVICE_LINK_PENDING_MS, DEVICE_PAIRING_CODE_MS, DEVICE_LINK_HISTORY_MAX_SHARDS, DEVICE_LINK_HISTORY_SHARD_MAX_BYTES, MLS_KEY_PACKAGE_ACTIVE_LIMIT, DEVICE_LINK_APPROVED_MS, DEVICE_LINK_SESSION_MS } from "./limits";
import { limitUnauthenticatedRequest } from "./abuse";
import { requiredPositiveSafeInteger } from "./operator";
import { objectStore, type ObjectStoreObject, ObjectStoreChecksumMismatchError } from "./object-store";
import { requestContentSha256, exactLengthUploadStream, isFixedLengthMismatch } from "./upload-stream";
import { stageIdempotentR2Write, finalizePendingR2Cleanup, type PendingR2Write } from "./storage-ledger";
import { notifyAccountDevices } from "./push";
import { keyPackageInserts } from "./key-packages";
import { type RoomId, type RoomEvent } from "@edgechat/protocol";
import { verifyEvent } from "./events";
import { appendRoomEvent } from "./event-ledger";
import { avatarUrl } from "./profiles";
import { sessionCapabilities } from "./protocol";

type DeviceLinkStatus = "pending" | "awaiting_packages" | "approved" | "complete" | "claimed" | "cancelled";

async function deviceLinkHistoryTransfer(env: Env, linkId: string) {
  const db = createDatabase(env.DB);
  const transfer = await db.selectFrom("device_link_history_transfers").selectAll().where("link_id", "=", linkId).executeTakeFirst();
  if (!transfer) return null;
  const [shards, repairs] = await Promise.all([
    db.selectFrom("device_link_history_shards").select(["shard_index", "ciphertext_bytes", "status"])
      .where("link_id", "=", linkId).orderBy("shard_index").execute(),
    db.selectFrom("device_link_history_shard_repairs").select("shard_index").where("link_id", "=", linkId).execute(),
  ]);
  const unavailable = new Set(repairs.map((repair) => repair.shard_index));
  return {
    transfer_id: transfer.transfer_id,
    source_device_id: transfer.source_device_id,
    plaintext_bytes: transfer.plaintext_bytes,
    shard_plaintext_bytes: transfer.shard_plaintext_bytes,
    shard_count: transfer.shard_count,
    ready_shards: shards.filter((shard) => shard.status === "ready" && !unavailable.has(shard.shard_index)).map((shard) => shard.shard_index),
    acked_shards: shards.filter((shard) => shard.status === "acked").map((shard) => shard.shard_index),
    ciphertext_bytes: shards.reduce((total, shard) => total + (shard.status === "ready" && !unavailable.has(shard.shard_index) ? shard.ciphertext_bytes : 0), 0),
  };
}

async function stageAbandonedDeviceLinkRevocation(env: Env, link: {
  link_id: string; user_id: string | null; device_id: string; approved_by_device_id: string | null;
}, now: number, reason: "expired" | "cancelled"): Promise<void> {
  if (!link.user_id || !link.approved_by_device_id) return;
  const db = createDatabase(env.DB);
  const device = await db.selectFrom("devices").select(["device_id", "revoked_at"])
    .where("device_id", "=", link.device_id).where("user_id", "=", link.user_id).executeTakeFirst();
  if (!device) return;
  const existing = await db.selectFrom("device_revocations").select("revocation_id")
    .where("target_device_id", "=", link.device_id).where("user_id", "=", link.user_id)
    .where("status", "!=", "complete").executeTakeFirst();
  if (existing) return;
  const rooms = await db.selectFrom("room_devices as rd").innerJoin("rooms as r", "r.room_id", "rd.room_id")
    .innerJoin("room_members as rm", (join) => join.onRef("rm.room_id", "=", "rd.room_id").onRef("rm.user_id", "=", "rd.user_id"))
    .select(["rd.room_id", "r.mls_epoch"]).where("rd.device_id", "=", link.device_id).where("rd.user_id", "=", link.user_id)
    .where("rd.removed_at", "is", null).where("rm.removed_at", "is", null).orderBy("rd.room_id").execute();
  // A cancellation can win immediately before an already-authorized RoomDO
  // append finishes. The first zero-room revocation then completes, but the
  // late Add still needs a fresh durable Remove job.
  if (device.revoked_at !== null && !rooms.length) return;
  const revocationId = randomId(18);
  try {
    await batch(env.DB, [
      db.insertInto("device_revocations").values({ revocation_id: revocationId, user_id: link.user_id,
        target_device_id: link.device_id, requested_by_device_id: link.approved_by_device_id,
        status: "pending", created_at: now, updated_at: now, completed_at: null }),
      ...rooms.map((room) => db.insertInto("device_revocation_rooms").values({ revocation_id: revocationId,
        room_id: room.room_id, expected_epoch: room.mls_epoch + 1, status: "pending", event_id: null, updated_at: now })),
      ...(rooms.length ? [db.insertInto("sync_log").values({ recipient_user_id: link.user_id, kind: "device.event",
        room_id: null, seq: null, event_id: null,
        payload: JSON.stringify({ type: `device.link.${reason}`, device_id: link.device_id, revocation_id: revocationId }), created_at: now })] : []),
    ]);
  } catch (error) {
    // Another room membership operation may temporarily own one of the room
    // serialization slots. The link is already unusable; cron retries the
    // durable revocation job without extending the capability lifetime.
    if (error instanceof Error && error.message.includes("UNIQUE")) return;
    throw error;
  }
  if (!rooms.length) await finalizeDeviceRevocation(env, revocationId);
  logSecurityEvent("info", `security.device_link.${reason}`, { rooms: rooms.length });
}

async function abandonDeviceLink(env: Env, linkId: string, reason: "expired" | "cancelled", now = Date.now()): Promise<boolean> {
  const db = createDatabase(env.DB);
  let link = await db.selectFrom("device_links").selectAll().where("link_id", "=", linkId).executeTakeFirst();
  if (!link || link.status === "claimed" || (reason === "expired" && link.expires_at > now)) return false;
  let changed = false;
  if (link.status !== "cancelled") {
    let cancellation = db.updateTable("device_links").set({ status: "cancelled", updated_at: now }).where("link_id", "=", linkId)
      .where("status", "in", ["pending", "awaiting_packages", "approved", "complete"]);
    if (reason === "expired") cancellation = cancellation.where("expires_at", "<=", now);
    const [cancelled] = await batch(env.DB, [
      cancellation,
      db.deleteFrom("device_link_rooms").where("link_id", "=", linkId).where("status", "=", "pending"),
    ]);
    changed = cancelled.numAffectedRows === 1n;
    link = await db.selectFrom("device_links").selectAll().where("link_id", "=", linkId).executeTakeFirst();
    if (!link || link.status === "claimed" || link.status !== "cancelled") return false;
  }
  await stageAbandonedDeviceLinkRevocation(env, link, now, reason);
  await removeDeviceLinkHistory(env, link);
  await removeDeviceLinkHistoryShards(env, link.link_id, link.user_id);
  return changed;
}

async function expireDeviceLink(env: Env, linkId: string, now = Date.now()): Promise<boolean> {
  return abandonDeviceLink(env, linkId, "expired", now);
}

export async function cancelDeviceLinkBySecret(request: Request, env: Env, linkId: string): Promise<Response> {
  const db = createDatabase(env.DB);
  const link = await db.selectFrom("device_links").select(["link_id", "status"])
    .where("link_id", "=", linkId).where("secret_hash", "=", await sha256(deviceLinkSecret(request))).executeTakeFirst();
  if (!link) throw new HttpError(404, "Device link not found", "not_found");
  if (link.status === "claimed") throw new HttpError(409, "Claimed devices must be revoked", "device_link_claimed");
  await abandonDeviceLink(env, linkId, "cancelled");
  return new Response(null, { status: 204 });
}

export async function cancelDeviceLinkForAccount(env: Env, auth: AuthContext, linkId: string): Promise<Response> {
  requireUser(auth);
  const link = await createDatabase(env.DB).selectFrom("device_links").select(["user_id", "status"])
    .where("link_id", "=", linkId).executeTakeFirst();
  // Possession of the unapproved link ID already authorizes approveDeviceLink;
  // allow the same source-side recovery surface to cancel if approval never
  // reached the Worker. Once associated, only that account may cancel it.
  if (!link || (link.user_id !== null && link.user_id !== auth.userId)) throw new HttpError(404, "Device link not found", "not_found");
  if (link.status === "claimed") throw new HttpError(409, "Claimed devices must be revoked", "device_link_claimed");
  await abandonDeviceLink(env, linkId, "cancelled");
  return new Response(null, { status: 204 });
}

function deviceLinkSecret(request: Request): string {
  const secret = request.headers.get("x-device-link-secret") ?? "";
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(secret)) throw new HttpError(401, "Device link secret required", "invalid_link_secret");
  return secret;
}

async function deviceLinkBySecret(request: Request, env: Env, linkId: string) {
  const db = createDatabase(env.DB);
  const link = await db.selectFrom("device_links").selectAll().where("link_id", "=", linkId)
    .where("secret_hash", "=", await sha256(deviceLinkSecret(request))).executeTakeFirst();
  if (!link) throw new HttpError(404, "Device link not found", "not_found");
  if (link.expires_at <= Date.now() && link.status !== "claimed") {
    await expireDeviceLink(env, linkId);
    throw new HttpError(410, "Device link expired", "device_link_expired");
  }
  return link;
}

function linkPackages(body: Record<string, unknown>): string[] {
  const values = body.mls_key_packages;
  if (!Array.isArray(values) || values.length < 1 || values.length > 128 || values.some((value) => typeof value !== "string" || value.length < 16 || value.length > 100_000)) {
    throw new HttpError(400, "Invalid MLS KeyPackages", "invalid_key_packages");
  }
  return Array.from(new Set(values as string[]));
}

async function insertDeviceLinkPackages(env: Env, linkId: string, packages: string[]): Promise<void> {
  const db = createDatabase(env.DB);
  const row = await db.selectFrom("device_link_key_packages").select(sql<number>`coalesce(max(ordinal), -1)`.as("last")).where("link_id", "=", linkId).executeTakeFirstOrThrow();
  const now = Date.now();
  try {
    await batch(env.DB, await Promise.all(packages.map(async (keyPackage, index) => db.insertInto("device_link_key_packages").values({
      link_id: linkId, ordinal: Number(row.last) + index + 1, key_package: keyPackage,
      key_package_fingerprint: await sha256(keyPackage), created_at: now,
    }).onConflict((conflict) => conflict.column("key_package_fingerprint").doNothing()))));
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) throw new HttpError(409, "MLS KeyPackage already belongs to another link", "key_package_reused");
    throw error;
  }
}

export async function createDeviceLink(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request, 2_000_000);
  const deviceId = stringField(body, "device_id", 96);
  const displayName = stringField(body, "display_name", 60).trim();
  const signingKey = stringField(body, "signing_key", 2_000);
  const encryptionKey = stringField(body, "encryption_key", 2_000);
  const packages = linkPackages(body);
  await validatePublicKeys(signingKey, encryptionKey);
  const pairingCode = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => DEVICE_PAIRING_ALPHABET[byte & 31]).join("");
  const linkId = `p_${pairingCode}_${randomId(18)}`; const secret = randomId(32); const now = Date.now();
  const db = createDatabase(env.DB);
  const existingDevice = await db.selectFrom("devices").select("device_id").where("device_id", "=", deviceId).executeTakeFirst();
  if (existingDevice) throw new HttpError(409, "Device ID already exists", "already_exists");
  try {
    await db.insertInto("device_links").values({
      link_id: linkId, secret_hash: await sha256(secret), device_id: deviceId, display_name: displayName,
      signing_key: signingKey, encryption_key: encryptionKey, user_id: null, approved_by_device_id: null,
      status: "pending", required_packages: 0, claim_token_hash: null, created_at: now,
      expires_at: now + DEVICE_LINK_PENDING_MS, updated_at: now, completed_at: null, claimed_at: null,
    }).execute();
    await insertDeviceLinkPackages(env, linkId, packages);
  } catch (error) {
    await db.deleteFrom("device_links").where("link_id", "=", linkId).execute().catch(() => undefined);
    if (error instanceof HttpError) throw error;
    if (error instanceof Error && error.message.includes("UNIQUE")) throw new HttpError(409, "Device link already exists", "already_exists");
    throw error;
  }
  return json({ link_id: linkId, secret, expires_at: now + DEVICE_LINK_PENDING_MS, server_name: env.SERVER_NAME,
    pairing_code: pairingCode, pairing_code_expires_at: now + DEVICE_PAIRING_CODE_MS }, 201);
}

export async function previewDevicePairingCode(request: Request, env: Env, auth: AuthContext, code: string): Promise<Response> {
  requireUser(auth);
  await limitUnauthenticatedRequest(request, env, "device-link", `pairing:${auth.userId}`);
  const prefix = `p_${code}_`;
  const matches = await createDatabase(env.DB).selectFrom("device_links").select("link_id")
    .where("link_id", ">=", prefix).where("link_id", "<", `${prefix}~`)
    .where("status", "=", "pending").where("created_at", ">", Date.now() - DEVICE_PAIRING_CODE_MS)
    .where("expires_at", ">", Date.now()).limit(2).execute();
  if (matches.length !== 1) throw new HttpError(404, "Device pairing code unavailable", "not_found");
  return previewDeviceLink(env, auth, matches[0]!.link_id);
}

export async function deviceLinkStatus(request: Request, env: Env, linkId: string): Promise<Response> {
  const link = await deviceLinkBySecret(request, env, linkId);
  const db = createDatabase(env.DB);
  const account = link.user_id ? await db.selectFrom("users").select("account_mode").where("user_id", "=", link.user_id).executeTakeFirst() : null;
  const rooms = link.user_id ? await db.selectFrom("device_link_rooms as dlr").innerJoin("rooms as r", "r.room_id", "dlr.room_id")
    .select(["dlr.room_id", "dlr.expected_epoch", "dlr.status", "dlr.encrypted_state", "r.name", "r.kind", "r.purpose"])
    .where("dlr.link_id", "=", linkId).orderBy("dlr.room_id").execute() : [];
  const transfer = await deviceLinkHistoryTransfer(env, linkId);
  return json({
    link_id: link.link_id, device_id: link.device_id, status: link.status as DeviceLinkStatus,
    required_packages: link.required_packages, expires_at: link.expires_at,
    history_transfer: transfer,
    account_credential_ready: Boolean(link.account_credential_envelope && link.account_credential_source_device_id),
    account_mode: account?.account_mode,
    ...(link.account_credential_envelope && link.account_credential_source_device_id ? {
      account_credential: { envelope: link.account_credential_envelope, source_device_id: link.account_credential_source_device_id },
    } : {}),
    ...(link.status === "complete" || link.status === "claimed" ? { user_id: link.user_id, rooms } : { room_count: rooms.length }),
  });
}

export async function previewDeviceLink(env: Env, auth: AuthContext, linkId: string): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB);
  const link = await db.selectFrom("device_links")
    .select(["link_id", "device_id", "display_name", "signing_key", "encryption_key", "user_id", "approved_by_device_id", "status", "required_packages", "expires_at", "account_credential_envelope"])
    .where("link_id", "=", linkId).executeTakeFirst();
  if (!link || link.status === "cancelled") throw new HttpError(404, "Device link not found", "not_found");
  if (link.user_id && link.user_id !== auth.userId) throw new HttpError(404, "Device link not found", "not_found");
  if (link.expires_at <= Date.now() && link.status !== "claimed") {
    await expireDeviceLink(env, linkId);
    throw new HttpError(410, "Device link expired", "device_link_expired");
  }
  if (link.status === "approved") {
    await env.DB.prepare(`
      UPDATE device_link_rooms
      SET expected_epoch = (SELECT rooms.mls_epoch + 1 FROM rooms WHERE rooms.room_id = device_link_rooms.room_id), updated_at = ?
      WHERE link_id = ? AND status = 'pending'
    `).bind(Date.now(), linkId).run();
  }
  const rooms = link.user_id ? await db.selectFrom("device_link_rooms as dlr").innerJoin("rooms as r", "r.room_id", "dlr.room_id")
    .select(["dlr.room_id", "dlr.key_package", "dlr.expected_epoch", "dlr.status", "dlr.event_id", "r.name", "r.kind", "r.purpose"])
    .where("dlr.link_id", "=", linkId).orderBy("dlr.room_id").execute() : [];
  const { account_credential_envelope: accountCredentialEnvelope, ...publicLink } = link;
  const transfer = await deviceLinkHistoryTransfer(env, linkId);
  const account = link.user_id ? await db.selectFrom("users").select("account_mode").where("user_id", "=", link.user_id).executeTakeFirst() : null;
  return json({ ...publicLink, account_credential_ready: Boolean(accountCredentialEnvelope), account_mode: account?.account_mode,
    history_transfer: transfer, signing_key: JSON.parse(link.signing_key), encryption_key: JSON.parse(link.encryption_key), rooms });
}

export async function uploadDeviceLinkAccountCredential(request: Request, env: Env, auth: AuthContext, linkId: string): Promise<Response> {
  requireUser(auth);
  const body = await readJson(request, 8_192);
  const envelope = stringField(body, "envelope", 4_096);
  if (!/^[A-Za-z0-9_-]{128,4096}$/.test(envelope)) throw new HttpError(400, "Invalid account credential envelope", "invalid_account_credential_envelope");
  const db = createDatabase(env.DB);
  const link = await db.selectFrom("device_links").select(["user_id", "device_id", "approved_by_device_id", "status", "expires_at", "account_credential_envelope", "account_credential_source_device_id"])
    .where("link_id", "=", linkId).executeTakeFirst();
  if (!link || link.user_id !== auth.userId || link.approved_by_device_id !== auth.deviceId || link.device_id === auth.deviceId
    || !["awaiting_packages", "approved", "complete"].includes(link.status)) throw new HttpError(404, "Device link not found", "not_found");
  if (link.expires_at <= Date.now()) {
    await expireDeviceLink(env, linkId);
    throw new HttpError(410, "Device link expired", "device_link_expired");
  }
  if (link.account_credential_envelope) {
    if (link.account_credential_envelope !== envelope || link.account_credential_source_device_id !== auth.deviceId) {
      throw new HttpError(409, "A different account credential envelope is already attached", "account_credential_conflict");
    }
    return json({ ready: true, source_device_id: auth.deviceId });
  }
  const updated = await db.updateTable("device_links").set({ account_credential_envelope: envelope,
    account_credential_source_device_id: auth.deviceId, updated_at: Date.now() })
    .where("link_id", "=", linkId).where("account_credential_envelope", "is", null).executeTakeFirst();
  if (updated.numUpdatedRows !== 1n) throw new HttpError(409, "Account credential envelope changed concurrently", "account_credential_conflict");
  return json({ ready: true, source_device_id: auth.deviceId }, 201);
}

export async function createDeviceLinkHistoryTransfer(request: Request, env: Env, auth: AuthContext, linkId: string): Promise<Response> {
  requireUser(auth);
  const body = await readJson(request, 8_192);
  const transferId = stringField(body, "transfer_id", 96);
  const plaintextBytes = requiredPositiveSafeInteger(body, "plaintext_bytes");
  const shardPlaintextBytes = requiredPositiveSafeInteger(body, "shard_plaintext_bytes");
  const shardCount = requiredPositiveSafeInteger(body, "shard_count");
  if (!/^[A-Za-z0-9_-]{16,96}$/.test(transferId) || shardPlaintextBytes < 1024 * 1024 || shardPlaintextBytes > 32 * 1024 * 1024
    || shardCount > DEVICE_LINK_HISTORY_MAX_SHARDS || shardCount !== Math.ceil(plaintextBytes / shardPlaintextBytes)) {
    throw new HttpError(400, "Invalid device history manifest", "invalid_history_manifest");
  }
  const db = createDatabase(env.DB);
  const link = await db.selectFrom("device_links").select(["user_id", "device_id", "status", "expires_at"]).where("link_id", "=", linkId).executeTakeFirst();
  if (!link || link.user_id !== auth.userId || !["approved", "complete"].includes(link.status)) throw new HttpError(404, "Device link not found", "not_found");
  if (link.expires_at <= Date.now()) {
    await expireDeviceLink(env, linkId);
    throw new HttpError(410, "Device link expired", "device_link_expired");
  }
  const existing = await db.selectFrom("device_link_history_transfers").selectAll().where("link_id", "=", linkId).executeTakeFirst();
  if (existing) {
    const same = existing.transfer_id === transferId && existing.source_device_id === auth.deviceId && existing.plaintext_bytes === plaintextBytes
      && existing.shard_plaintext_bytes === shardPlaintextBytes && existing.shard_count === shardCount;
    if (!same) throw new HttpError(409, "A different history snapshot is already being transferred", "history_transfer_conflict");
    return json({ transfer: await deviceLinkHistoryTransfer(env, linkId) });
  }
  const now = Date.now();
  await db.insertInto("device_link_history_transfers").values({ link_id: linkId, transfer_id: transferId, user_id: auth.userId,
    source_device_id: auth.deviceId, plaintext_bytes: plaintextBytes, shard_plaintext_bytes: shardPlaintextBytes, shard_count: shardCount,
    created_at: now, updated_at: now }).execute();
  return json({ transfer: await deviceLinkHistoryTransfer(env, linkId) }, 201);
}

type DeviceLinkHistoryShardRepair = {
  link_id: string;
  shard_index: number;
  repair_id: string;
  reason: "missing" | "invalid";
  detected_at: number;
};

async function recordDeviceLinkHistoryShardRepair(env: Env, linkId: string, shardIndex: number, userId: string,
  reason: DeviceLinkHistoryShardRepair["reason"]): Promise<DeviceLinkHistoryShardRepair | undefined> {
  const repairId = randomId(18); const detectedAt = Date.now();
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO device_link_history_shard_repairs
      (link_id, shard_index, repair_id, reason, detected_at)
      SELECT ?, ?, ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM device_link_history_shards WHERE link_id = ? AND shard_index = ? AND status = 'ready'
      )`)
      .bind(linkId, shardIndex, repairId, reason, detectedAt, linkId, shardIndex),
    env.DB.prepare(`INSERT OR IGNORE INTO sync_log
      (recipient_user_id, kind, room_id, seq, event_id, payload, created_at)
      SELECT ?, 'device.event', NULL, NULL, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM device_link_history_shard_repairs WHERE repair_id = ?)`)
      .bind(userId, `device-link-history-repair:${repairId}`,
        JSON.stringify({ type: "device.link.history.repair", link_id: linkId, shard_index: shardIndex }), detectedAt, repairId),
  ]);
  return createDatabase(env.DB).selectFrom("device_link_history_shard_repairs").selectAll()
    .where("link_id", "=", linkId).where("shard_index", "=", shardIndex).executeTakeFirst() as Promise<DeviceLinkHistoryShardRepair | undefined>;
}

async function releaseDeviceLinkHistoryShardForRepair(env: Env, userId: string, shard: {
  link_id: string; shard_index: number; object_key: string; ciphertext_bytes: number;
}, repair: DeviceLinkHistoryShardRepair, deleteObject: boolean): Promise<boolean> {
  if (deleteObject) {
    try { await objectStore(env).delete(shard.object_key); }
    catch { return false; }
  }
  const db = createDatabase(env.DB); const now = Date.now();
  await batch(env.DB, [
    db.updateTable("user_storage_usage").set({ archive_bytes: sql<number>`max(0, archive_bytes - ${shard.ciphertext_bytes})`,
      archive_objects: sql<number>`max(0, archive_objects - 1)`, updated_at: now }).where("user_id", "=", userId)
      .where(sql<boolean>`EXISTS (SELECT 1 FROM device_link_history_shard_repairs repair
        WHERE repair.link_id = ${shard.link_id} AND repair.shard_index = ${shard.shard_index} AND repair.repair_id = ${repair.repair_id})`),
    db.deleteFrom("device_link_history_shards").where("link_id", "=", shard.link_id).where("shard_index", "=", shard.shard_index)
      .where("object_key", "=", shard.object_key)
      .where(sql<boolean>`EXISTS (SELECT 1 FROM device_link_history_shard_repairs repair
        WHERE repair.link_id = ${shard.link_id} AND repair.shard_index = ${shard.shard_index} AND repair.repair_id = ${repair.repair_id})`),
  ]);
  return true;
}

export async function uploadDeviceLinkHistoryShard(request: Request, env: Env, auth: AuthContext, linkId: string, shardIndex: number): Promise<Response> {
  requireUser(auth);
  const declaredSize = Number(request.headers.get("content-length"));
  const suppliedDigest = requestContentSha256(request, "invalid_device_history_digest");
  if (!request.body || !Number.isSafeInteger(declaredSize) || declaredSize < 1 || declaredSize > DEVICE_LINK_HISTORY_SHARD_MAX_BYTES) {
    throw new HttpError(413, "Device history shard is too large", "device_history_too_large");
  }
  if (!suppliedDigest) throw new HttpError(400, "Ciphertext SHA-256 required for device history shards", "device_history_digest_required");
  const db = createDatabase(env.DB);
  const transfer = await db.selectFrom("device_link_history_transfers as transfer")
    .innerJoin("device_links as link", "link.link_id", "transfer.link_id")
    .selectAll("transfer").select(["link.status as link_status", "link.expires_at as link_expires_at", "link.device_id as target_device_id"])
    .where("transfer.link_id", "=", linkId).executeTakeFirst();
  if (!transfer || transfer.user_id !== auth.userId || transfer.source_device_id !== auth.deviceId || !Number.isSafeInteger(shardIndex) || shardIndex < 0 || shardIndex >= transfer.shard_count) {
    throw new HttpError(404, "Device history transfer not found", "not_found");
  }
  if (transfer.link_status !== "approved" && transfer.link_status !== "complete") throw new HttpError(404, "Device history transfer not found", "not_found");
  if (transfer.link_expires_at <= Date.now()) {
    await expireDeviceLink(env, linkId);
    throw new HttpError(410, "Device link expired", "device_link_expired");
  }
  let existing = await db.selectFrom("device_link_history_shards").selectAll().where("link_id", "=", linkId).where("shard_index", "=", shardIndex).executeTakeFirst();
  if (existing) {
    const repair = await db.selectFrom("device_link_history_shard_repairs").selectAll()
      .where("link_id", "=", linkId).where("shard_index", "=", shardIndex).executeTakeFirst() as DeviceLinkHistoryShardRepair | undefined;
    if (repair) {
      if (!(await releaseDeviceLinkHistoryShardForRepair(env, auth.userId, existing, repair, repair.reason === "invalid"))) {
        await request.body.cancel("device history shard repair cleanup failed").catch(() => undefined);
        throw new HttpError(503, "Device history shard cleanup failed", "history_cleanup_failed", { "retry-after": "30" });
      }
      existing = undefined;
    }
  }
  const matchesCommitted = (row: { ciphertext_bytes: number; ciphertext_sha256: string | null }): boolean => (
    row.ciphertext_bytes === declaredSize && row.ciphertext_sha256 === suppliedDigest.text
  );
  if (existing) {
    await request.body.cancel().catch(() => undefined);
    if (!matchesCommitted(existing)) throw new HttpError(409, "Device history shard index is already in use", "device_history_shard_conflict");
    return json({ ready: true, index: shardIndex, bytes: existing.ciphertext_bytes, status: existing.status });
  }
  const objectKey = `device-links/${linkId}/${transfer.transfer_id}/${String(shardIndex).padStart(4, "0")}.bin`;
  const pending = { object_key: objectKey, owner_user_id: auth.userId, kind: "archive" as const, expected_bytes: declaredSize, content_sha256: suppliedDigest.text };
  let reservationCreated: boolean;
  try { reservationCreated = await stageIdempotentR2Write(env, pending); }
  catch (error) { await request.body.cancel().catch(() => undefined); throw error; }
  let releaseReservation = false;
  const metadata = { link_id: linkId, transfer_id: transfer.transfer_id, target_device_id: transfer.target_device_id,
    shard_index: String(shardIndex), sha256: suppliedDigest.text };
  const matchesStored = (object: ObjectStoreObject): boolean => object.size === declaredSize
    && object.metadata.link_id === metadata.link_id && object.metadata.transfer_id === metadata.transfer_id
    && object.metadata.target_device_id === metadata.target_device_id && object.metadata.shard_index === metadata.shard_index
    && object.metadata.sha256 === suppliedDigest.text;
  try {
    let object: ObjectStoreObject | null = null;
    if (!reservationCreated) {
      try { object = await objectStore(env).head(objectKey); }
      catch (error) { await request.body.cancel(error).catch(() => undefined); throw error; }
      if (object && !matchesStored(object)) {
        await request.body.cancel("device history shard conflict").catch(() => undefined);
        throw new HttpError(409, "Device history shard index is already in use", "device_history_shard_conflict");
      }
      if (object) await request.body.cancel("device history shard already uploaded").catch(() => undefined);
    }
    if (!object) {
      const limited = exactLengthUploadStream(request.body, declaredSize);
      try {
        object = (await Promise.all([
          objectStore(env).put(objectKey, limited.body, { ifAbsent: true, expectedSize: declaredSize,
            checksumSha256: suppliedDigest.bytes, contentType: "application/vnd.edgechat.device-history-shard", metadata }),
          limited.completed,
        ]))[0];
      } catch (error) {
        if (error instanceof ObjectStoreChecksumMismatchError) { releaseReservation = true; throw new HttpError(400, "Device history shard digest mismatch", "invalid_device_history_digest"); }
        if (isFixedLengthMismatch(error)) { releaseReservation = true; throw new HttpError(400, "Device history shard length mismatch", "invalid_device_history_length"); }
        throw error;
      }
      if (!object || !matchesStored(object)) {
        if (object) { releaseReservation = true; throw new HttpError(400, "Device history shard length or digest mismatch", "invalid_device_history_digest"); }
        const recovered = await objectStore(env).head(objectKey);
        if (!recovered || !matchesStored(recovered)) {
          releaseReservation = true;
          throw new HttpError(409, "Device history shard index is already in use", "device_history_shard_conflict");
        }
        object = recovered;
      }
    }
    const liveClaim = await db.selectFrom("pending_r2_writes").select(["object_key", "owner_user_id", "kind", "expected_bytes", "room_id", "content_sha256", "cancelled_at"])
      .where("object_key", "=", objectKey).executeTakeFirst();
    if (!liveClaim) {
      const landed = await db.selectFrom("device_link_history_shards").select(["ciphertext_bytes", "ciphertext_sha256", "status"])
        .where("link_id", "=", linkId).where("shard_index", "=", shardIndex).executeTakeFirst();
      if (landed && matchesCommitted(landed)) return json({ ready: true, index: shardIndex, bytes: landed.ciphertext_bytes, status: landed.status });
      await objectStore(env).delete(objectKey);
      throw new HttpError(409, "Device history shard upload was cancelled", "device_history_upload_cancelled");
    }
    if (liveClaim.cancelled_at !== null) {
      await objectStore(env).delete(objectKey);
      await finalizePendingR2Cleanup(env, [liveClaim as PendingR2Write]);
      throw new HttpError(409, "Device history shard upload was cancelled", "device_history_upload_cancelled");
    }
    const now = Date.now();
    await batch(env.DB, [
      db.insertInto("device_link_history_shards").values({ link_id: linkId, shard_index: shardIndex, object_key: objectKey,
        ciphertext_bytes: object.size, ciphertext_sha256: suppliedDigest.text, status: "ready", uploaded_at: now, acked_at: null })
        .onConflict((conflict) => conflict.columns(["link_id", "shard_index"]).doNothing()),
      db.updateTable("device_link_history_transfers").set({ updated_at: now }).where("link_id", "=", linkId),
      db.deleteFrom("pending_r2_writes").where("object_key", "=", objectKey).where("content_sha256", "=", suppliedDigest.text).where("cancelled_at", "is", null),
    ]);
    const committed = await db.selectFrom("device_link_history_shards").select(["ciphertext_bytes", "ciphertext_sha256"])
      .where("link_id", "=", linkId).where("shard_index", "=", shardIndex).executeTakeFirst();
    if (!committed || !matchesCommitted(committed)) throw new HttpError(409, "Device history shard index is already in use", "device_history_shard_conflict");
    return json({ ready: true, index: shardIndex, bytes: object.size, status: "ready" }, 201);
  } catch (error) {
    if (reservationCreated && releaseReservation) await finalizePendingR2Cleanup(env, [pending]);
    throw error;
  }
}

export async function downloadDeviceLinkHistoryShard(request: Request, env: Env, linkId: string, shardIndex: number, ctx: ExecutionContext): Promise<Response> {
  const link = await deviceLinkBySecret(request, env, linkId);
  if (link.status !== "complete" && link.status !== "claimed") throw new HttpError(409, "Device link is not ready", "device_link_not_ready");
  const db = createDatabase(env.DB);
  const shard = await db.selectFrom("device_link_history_shards").selectAll().where("link_id", "=", linkId).where("shard_index", "=", shardIndex).executeTakeFirst();
  if (!shard || shard.status !== "ready") throw new HttpError(404, "Device history shard not found", "not_found");
  const pendingRepair = await db.selectFrom("device_link_history_shard_repairs").select("repair_id")
    .where("link_id", "=", linkId).where("shard_index", "=", shardIndex).executeTakeFirst();
  if (pendingRepair) throw new HttpError(503, "Device history shard is waiting for source reupload", "history_transfer_reupload_required", { "retry-after": "30" });
  const object = await objectStore(env).get(shard.object_key);
  if (!object || object.size !== shard.ciphertext_bytes || !shard.ciphertext_sha256 || object.metadata.sha256 !== shard.ciphertext_sha256) {
    await object?.body.cancel().catch(() => undefined);
    const repair = await recordDeviceLinkHistoryShardRepair(env, linkId, shardIndex, link.user_id!, object ? "invalid" : "missing");
    if (!object && repair) await releaseDeviceLinkHistoryShardForRepair(env, link.user_id!, shard, repair, false);
    if (repair) ctx.waitUntil(notifyAccountDevices(env, link.user_id!, link.device_id));
    throw new HttpError(503, "Device history shard must be reuploaded by the source device", "history_transfer_reupload_required", { "retry-after": "30" });
  }
  return new Response(object.body, { headers: { "content-type": "application/vnd.edgechat.device-history-shard", "content-length": String(object.size), "cache-control": "no-store" } });
}

export async function acknowledgeDeviceLinkHistoryShard(request: Request, env: Env, linkId: string, shardIndex: number): Promise<Response> {
  const link = await deviceLinkBySecret(request, env, linkId);
  if (link.status !== "complete" && link.status !== "claimed") throw new HttpError(409, "Device link is not ready", "device_link_not_ready");
  const db = createDatabase(env.DB);
  const shard = await db.selectFrom("device_link_history_shards").selectAll().where("link_id", "=", linkId).where("shard_index", "=", shardIndex).executeTakeFirst();
  if (!shard || shard.status === "acked") return new Response(null, { status: 204 });
  const pendingRepair = await db.selectFrom("device_link_history_shard_repairs").select("repair_id")
    .where("link_id", "=", linkId).where("shard_index", "=", shardIndex).executeTakeFirst();
  if (pendingRepair) throw new HttpError(503, "Device history shard is waiting for source reupload", "history_transfer_reupload_required", { "retry-after": "30" });
  try { await objectStore(env).delete(shard.object_key); } catch { throw new HttpError(503, "Device history shard cleanup failed", "history_cleanup_failed"); }
  const now = Date.now();
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE user_storage_usage
      SET archive_bytes = max(0, archive_bytes - ?), archive_objects = max(0, archive_objects - 1), updated_at = ?
      WHERE user_id = ? AND EXISTS (
        SELECT 1 FROM device_link_history_shards shard
        WHERE shard.link_id = ? AND shard.shard_index = ? AND shard.status = 'ready'
        AND NOT EXISTS (SELECT 1 FROM device_link_history_shard_repairs repair
          WHERE repair.link_id = shard.link_id AND repair.shard_index = shard.shard_index)
      )`).bind(shard.ciphertext_bytes, now, link.user_id!, linkId, shardIndex),
    env.DB.prepare(`UPDATE device_link_history_shards SET status = 'acked', acked_at = ?
      WHERE link_id = ? AND shard_index = ? AND status = 'ready'
      AND NOT EXISTS (SELECT 1 FROM device_link_history_shard_repairs
        WHERE link_id = ? AND shard_index = ?)`)
      .bind(now, linkId, shardIndex, linkId, shardIndex),
  ]);
  if (Number(results[1]?.meta.changes ?? 0) !== 1) {
    const repair = await db.selectFrom("device_link_history_shard_repairs").select("repair_id")
      .where("link_id", "=", linkId).where("shard_index", "=", shardIndex).executeTakeFirst();
    if (repair) throw new HttpError(503, "Device history shard is waiting for source reupload", "history_transfer_reupload_required", { "retry-after": "30" });
  }
  return new Response(null, { status: 204 });
}

async function removeDeviceLinkHistory(env: Env, link: { link_id: string; user_id: string | null; history_object_key: string | null; history_bytes: number | null }): Promise<boolean> {
  if (!link.user_id || !link.history_object_key || !link.history_bytes) return true;
  try { await objectStore(env).delete(link.history_object_key); }
  catch { return false; }
  const db = createDatabase(env.DB);
  await batch(env.DB, [
    db.updateTable("user_storage_usage").set({
      archive_bytes: sql<number>`max(0, archive_bytes - ${link.history_bytes})`,
      archive_objects: sql<number>`max(0, archive_objects - 1)`, updated_at: Date.now(),
    }).where("user_id", "=", link.user_id)
      .where(sql<boolean>`EXISTS (SELECT 1 FROM device_links WHERE link_id = ${link.link_id} AND history_object_key = ${link.history_object_key})`),
    db.updateTable("device_links").set({ history_object_key: null, history_bytes: null, history_uploaded_at: null, history_source_device_id: null, updated_at: Date.now() })
      .where("link_id", "=", link.link_id).where("history_object_key", "=", link.history_object_key),
  ]);
  return true;
}

async function removeDeviceLinkHistoryShards(env: Env, linkId: string, userId: string | null): Promise<boolean> {
  const db = createDatabase(env.DB);
  const shards = await db.selectFrom("device_link_history_shards").select(["object_key", "ciphertext_bytes"])
    .where("link_id", "=", linkId).where("status", "=", "ready").execute();
  if (!shards.length) {
    await db.deleteFrom("device_link_history_transfers").where("link_id", "=", linkId).execute();
    return true;
  }
  try { await objectStore(env).delete(shards.map((shard) => shard.object_key)); } catch { return false; }
  const bytes = shards.reduce((total, shard) => total + shard.ciphertext_bytes, 0); const now = Date.now();
  await batch(env.DB, [
    ...(userId ? [db.updateTable("user_storage_usage").set({ archive_bytes: sql<number>`max(0, archive_bytes - ${bytes})`,
      archive_objects: sql<number>`max(0, archive_objects - ${shards.length})`, updated_at: now }).where("user_id", "=", userId)
      .where(sql<boolean>`EXISTS (SELECT 1 FROM device_link_history_shards WHERE link_id = ${linkId} AND status = 'ready')`)] : []),
    db.deleteFrom("device_link_history_transfers").where("link_id", "=", linkId),
  ]);
  return true;
}

async function materializeDeviceLink(env: Env, linkId: string): Promise<void> {
  const db = createDatabase(env.DB);
  const link = await db.selectFrom("device_links").selectAll().where("link_id", "=", linkId).executeTakeFirstOrThrow();
  if (!link.user_id || !link.approved_by_device_id || link.expires_at <= Date.now()
    || (link.status !== "awaiting_packages" && link.status !== "approved")) return;
  const rooms = await db.selectFrom("room_members as rm").innerJoin("rooms as r", "r.room_id", "rm.room_id")
    .select(["rm.room_id", "r.mls_epoch"]).where("rm.user_id", "=", link.user_id).where("rm.removed_at", "is", null).orderBy("rm.room_id").execute();
  const packages = await db.selectFrom("device_link_key_packages").select("key_package").where("link_id", "=", linkId).orderBy("ordinal").execute();
  if (packages.length < rooms.length) {
    await db.updateTable("device_links").set({ status: "awaiting_packages", required_packages: rooms.length, updated_at: Date.now() }).where("link_id", "=", linkId).execute();
    return;
  }
  const busyRevocation = rooms.length ? await db.selectFrom("device_revocation_rooms").select("room_id").where("room_id", "in", rooms.map((room) => room.room_id)).where("status", "=", "pending").executeTakeFirst() : null;
  if (busyRevocation) throw new HttpError(409, "Another MLS membership change is pending", "room_membership_busy");
  const now = Date.now();
  const sparePackageInserts = await keyPackageInserts(db, link.device_id, packages.slice(rooms.length, rooms.length + MLS_KEY_PACKAGE_ACTIVE_LIMIT).map((item) => item.key_package), now);
  try {
    await batch(env.DB, [
      db.insertInto("devices").values({ device_id: link.device_id, user_id: link.user_id, display_name: link.display_name, signing_key: link.signing_key, encryption_key: link.encryption_key, created_at: now, last_seen_at: now, revoked_at: null }),
      ...sparePackageInserts,
      ...rooms.map((room, index) => db.insertInto("device_link_rooms").values({ link_id: linkId, room_id: room.room_id, key_package: packages[index].key_package, expected_epoch: room.mls_epoch + 1, status: "pending", event_id: null, encrypted_state: null, updated_at: now })),
      db.updateTable("device_links").set({ status: rooms.length ? "approved" : "complete", required_packages: rooms.length, expires_at: now + DEVICE_LINK_APPROVED_MS, updated_at: now, completed_at: rooms.length ? null : now }).where("link_id", "=", linkId),
    ]);
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) throw new HttpError(409, "A room membership change or device link is already pending", "room_membership_busy");
    throw error;
  }
}

export async function approveDeviceLink(env: Env, auth: AuthContext, linkId: string, verified = false): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB); const now = Date.now();
  let approval = db.updateTable("device_links").set({ user_id: auth.userId, approved_by_device_id: auth.deviceId, status: "awaiting_packages", expires_at: now + DEVICE_LINK_APPROVED_MS, updated_at: now })
    .where("link_id", "=", linkId).where("status", "=", "pending").where("expires_at", ">", now);
  if (!verified) approval = approval.where(eb => eb.not(eb.exists(eb.selectFrom("passkeys").select("credential_id").where("user_id", "=", auth.userId))));
  const updated = await approval.executeTakeFirst();
  if (updated.numUpdatedRows !== 1n) throw new HttpError(409, "Device link is no longer pending", "device_link_not_pending");
  await materializeDeviceLink(env, linkId);
  const link = await db.selectFrom("device_links").select(["status", "required_packages", "expires_at"]).where("link_id", "=", linkId).executeTakeFirstOrThrow();
  return json({ link_id: linkId, ...link });
}

export async function uploadDeviceLinkPackages(request: Request, env: Env, linkId: string): Promise<Response> {
  const link = await deviceLinkBySecret(request, env, linkId);
  if (link.status !== "awaiting_packages") throw new HttpError(409, "Device link is not waiting for KeyPackages", "invalid_link_state");
  const body = await readJson(request, 4_000_000); await insertDeviceLinkPackages(env, linkId, linkPackages(body));
  await materializeDeviceLink(env, linkId);
  return deviceLinkStatus(request, env, linkId);
}

export async function commitDeviceLinkRoom(request: Request, env: Env, auth: AuthContext, linkId: string, roomId: RoomId): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB);
  const link = await db.selectFrom("device_links").selectAll().where("link_id", "=", linkId).executeTakeFirst();
  if (!link || link.user_id !== auth.userId) throw new HttpError(404, "Device link not found", "not_found");
  if (link.status === "cancelled") throw new HttpError(410, "Device link was cancelled", "device_link_cancelled");
  if (link.expires_at <= Date.now() && link.status !== "claimed") {
    await expireDeviceLink(env, linkId);
    throw new HttpError(410, "Device link expired", "device_link_expired");
  }
  if (link.status !== "approved" && link.status !== "complete" && link.status !== "claimed") throw new HttpError(409, "Device link is not ready", "device_link_not_ready");
  const task = await db.selectFrom("device_link_rooms").selectAll().where("link_id", "=", linkId).where("room_id", "=", roomId).executeTakeFirst();
  if (!task) throw new HttpError(404, "Device link room not found", "not_found");
  if (task.status === "complete") {
    const stored = task.event_id ? await db.selectFrom("room_events").select("event_json").where("event_id", "=", task.event_id).executeTakeFirst() : null;
    if (!stored) throw new HttpError(503, "Committed device-link event is temporarily unavailable", "committed_event_unavailable");
    return json({ link_id: linkId, room_id: roomId, status: "complete", event: JSON.parse(stored.event_json) as RoomEvent });
  }
  const body = await readJson(request, 800_000);
  const encryptedState = stringField(body, "encrypted_state", 300_000);
  const eventBody = body.event;
  if (!eventBody || typeof eventBody !== "object" || Array.isArray(eventBody)) throw new HttpError(400, "MLS commit event required", "invalid_event");
  const event = await verifyEvent(env, auth, eventBody as Record<string, unknown>, roomId);
  if (event.type !== "control.device.add" || event.metadata.link_id !== linkId || event.metadata.target_device_id !== link.device_id) throw new HttpError(400, "Device link event metadata mismatch", "invalid_device_commit");
  const epoch = Number(event.metadata.mls_epoch);
  if (!Number.isInteger(epoch) || epoch !== task.expected_epoch) throw new HttpError(409, "MLS commit epoch does not match", "stale_epoch");
  const room = await db.selectFrom("rooms").select("mls_epoch").where("room_id", "=", roomId).executeTakeFirst();
  if (!room || room.mls_epoch + 1 !== epoch) throw new HttpError(409, "Room MLS epoch changed", "stale_epoch");
  const accepted = await appendRoomEvent(env, roomId, event, room.mls_epoch); const now = Date.now();
  await batch(env.DB, [
    db.updateTable("rooms").set({ mls_epoch: epoch }).where("room_id", "=", roomId).where("mls_epoch", "=", epoch - 1),
    db.insertInto("room_devices").values({ room_id: roomId, device_id: link.device_id, user_id: link.user_id!, joined_epoch: epoch, joined_seq: accepted.seq, removed_epoch: null, created_at: now, removed_at: null }),
    db.insertInto("room_device_keys").values({ room_id: roomId, device_id: link.device_id, encrypted_state: encryptedState, epoch, created_at: now }).onConflict((conflict) => conflict.columns(["room_id", "device_id", "epoch"]).doUpdateSet({ encrypted_state: encryptedState, created_at: now })),
    db.updateTable("device_link_rooms").set({ status: "complete", event_id: event.event_id, encrypted_state: encryptedState, updated_at: now }).where("link_id", "=", linkId).where("room_id", "=", roomId),
  ]);
  const pending = await db.selectFrom("device_link_rooms").select("room_id").where("link_id", "=", linkId).where("status", "=", "pending").executeTakeFirst();
  if (!pending) {
    const completed = await db.updateTable("device_links").set({ status: "complete", completed_at: now, updated_at: now })
      .where("link_id", "=", linkId).where("status", "=", "approved").executeTakeFirst();
    if (completed.numUpdatedRows === 1n) {
      await db.insertInto("sync_log").values({ recipient_user_id: link.user_id!, kind: "device.event", room_id: null, seq: null, event_id: null,
        payload: JSON.stringify({ type: "device.added", device_id: link.device_id, link_id: linkId }), created_at: now }).execute();
    }
  }
  const finalLink = await db.selectFrom("device_links").select(["status", "approved_by_device_id"])
    .where("link_id", "=", linkId).executeTakeFirst();
  if (finalLink?.status === "cancelled") {
    await stageAbandonedDeviceLinkRevocation(env, { ...link, approved_by_device_id: finalLink.approved_by_device_id }, now, "cancelled");
  }
  return json({ link_id: linkId, room_id: roomId, status: "complete", event: accepted });
}

export async function claimDeviceLink(request: Request, env: Env, linkId: string, ctx: ExecutionContext): Promise<Response> {
  const link = await deviceLinkBySecret(request, env, linkId);
  if (link.status === "cancelled") throw new HttpError(410, "Device link was cancelled", "device_link_cancelled");
  if (!link.user_id || (link.status !== "complete" && link.status !== "claimed")) throw new HttpError(409, "Device link is not ready", "device_link_not_ready");
  const historyTransfer = await deviceLinkHistoryTransfer(env, linkId);
  if (link.status !== "claimed" && historyTransfer && historyTransfer.acked_shards.length !== historyTransfer.shard_count) {
    throw new HttpError(409, "Device history is not durably staged on the target", "device_history_not_ready");
  }
  const body = await readJson(request);
  const accessToken = stringField(body, "access_token", 128);
  const deviceCredential = stringField(body, "device_credential", 64);
  const signature = stringField(body, "signature", 512);
  if (!/^[A-Za-z0-9_-]{43}$/.test(accessToken) || !/^[A-Za-z0-9_-]{43}$/.test(deviceCredential)) {
    throw new HttpError(400, "Invalid device claim credentials", "invalid_input");
  }
  const [tokenHash, deviceCredentialHash] = await Promise.all([sha256(accessToken), sha256(deviceCredential)]);
  const claimBindingHash = await sha256(`edgechat-device-link-claim-v2\0${tokenHash}\0${deviceCredentialHash}`);
  const transcript = new TextEncoder().encode(JSON.stringify({ version: 2, link_id: linkId, device_id: link.device_id,
    access_token_hash: tokenHash, device_credential_hash: deviceCredentialHash }));
  const key = await crypto.subtle.importKey("jwk", JSON.parse(link.signing_key) as JsonWebKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromB64url(signature), transcript))) throw new HttpError(400, "Invalid device proof", "invalid_signature");
  const db = createDatabase(env.DB); const now = Date.now();
  const user = await db.selectFrom("users").select(["display_name", "avatar_id", "account_mode"]).where("user_id", "=", link.user_id).executeTakeFirstOrThrow();
  if (user.account_mode === "opaque" && (!link.account_credential_envelope || !link.account_credential_source_device_id)) {
    throw new HttpError(409, "Account credential transfer is not ready", "account_credential_not_ready");
  }
  const linkedDevice = await db.selectFrom("devices").select("device_credential_hash").where("device_id", "=", link.device_id)
    .where("user_id", "=", link.user_id).executeTakeFirstOrThrow();
  if (link.status === "claimed") {
    if (link.claim_token_hash !== claimBindingHash || linkedDevice.device_credential_hash !== deviceCredentialHash) {
      throw new HttpError(409, "Device link was already claimed", "device_link_claimed");
    }
  } else {
    if (linkedDevice.device_credential_hash !== null) throw new HttpError(409, "Linked device credential is already set", "device_link_claimed");
    const results = await env.DB.batch([
      env.DB.prepare("UPDATE device_links SET status = 'claimed', claim_token_hash = ?1, claimed_at = ?2, updated_at = ?2 WHERE link_id = ?3 AND status = 'complete' AND NOT EXISTS (SELECT 1 FROM sessions WHERE token_hash = ?4)")
        .bind(claimBindingHash, now, linkId, tokenHash),
      env.DB.prepare("UPDATE devices SET device_credential_hash = ?1, last_seen_at = ?2 WHERE device_id = ?3 AND user_id = ?4 AND device_credential_hash IS NULL AND EXISTS (SELECT 1 FROM device_links WHERE link_id = ?5 AND claim_token_hash = ?6)")
        .bind(deviceCredentialHash, now, link.device_id, link.user_id, linkId, claimBindingHash),
      env.DB.prepare("INSERT OR IGNORE INTO sessions (token_hash,user_id,device_id,created_at,expires_at) SELECT ?1,?2,?3,?4,?5 WHERE EXISTS (SELECT 1 FROM device_links WHERE link_id = ?6 AND claim_token_hash = ?7)")
        .bind(tokenHash, link.user_id, link.device_id, now, now + DEVICE_LINK_SESSION_MS, linkId, claimBindingHash),
      env.DB.prepare(`INSERT OR IGNORE INTO sync_log
        (recipient_user_id, kind, room_id, seq, event_id, payload, created_at)
        SELECT ?1, 'device.event', NULL, NULL, ?2, ?3, ?4
        WHERE EXISTS (SELECT 1 FROM device_links WHERE link_id = ?5 AND claim_token_hash = ?6)`)
        .bind(link.user_id, `device-link-claimed:${linkId}`,
          JSON.stringify({ type: "device.link.claimed", device_id: link.device_id, link_id: linkId }), now, linkId, claimBindingHash),
    ]);
    if (results.some((result) => Number(result.meta.changes ?? 0) !== 1)) {
      throw new HttpError(409, "Device link was claimed concurrently", "device_link_claimed");
    }
  }
  ctx.waitUntil(notifyAccountDevices(env, link.user_id, link.device_id));
  return json({ user_id: link.user_id, device_id: link.device_id, display_name: user.display_name, avatar_url: avatarUrl(user.avatar_id), server_name: env.SERVER_NAME, ...sessionCapabilities(env) });
}

export async function cleanupExpiredDeviceLinks(env: Env): Promise<number> {
  const db = createDatabase(env.DB); const now = Date.now();
  const expiredLinks = await db.selectFrom("device_links").select("link_id")
    .where("status", "in", ["pending", "awaiting_packages", "approved", "complete", "cancelled"])
    .where("expires_at", "<=", now).orderBy("updated_at").limit(100).execute();
  let expired = 0;
  for (const link of expiredLinks) if (await expireDeviceLink(env, link.link_id, now)) expired += 1;
  const removable = await db.selectFrom("device_links").select(["link_id", "user_id", "device_id", "status", "history_object_key", "history_bytes"])
    .where((eb) => eb.or([
      eb.and([eb("status", "=", "cancelled"), eb("updated_at", "<", now - 24 * 60 * 60 * 1_000)]),
      eb.and([eb("status", "=", "claimed"), eb("claimed_at", "<", now - 7 * 24 * 60 * 60 * 1_000)]),
    ])).orderBy("updated_at").limit(100).execute();
  const deletedIds: string[] = [];
  for (const link of removable) {
    if (link.status === "cancelled"
      && (await db.selectFrom("devices").select("revoked_at").where("device_id", "=", link.device_id).executeTakeFirst())?.revoked_at === null) {
      const staged = await db.selectFrom("device_revocations").select("revocation_id").where("target_device_id", "=", link.device_id).executeTakeFirst();
      if (!staged) continue;
    }
    if (await removeDeviceLinkHistory(env, link) && await removeDeviceLinkHistoryShards(env, link.link_id, link.user_id)) deletedIds.push(link.link_id);
  }
  if (deletedIds.length) await db.deleteFrom("device_links").where("link_id", "in", deletedIds).execute();
  return expired + deletedIds.length;
}
