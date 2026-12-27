import { type Env, type AuthContext } from "./env";
import { readJson, randomId, sha256, HttpError, json, stringField } from "./http";
import { createDatabase } from "./database";

export async function pushSubscribe(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const body = await readJson(request);
  const { endpoint, p256dh, authKey } = pushFields(body);
  const renewalToken = randomId(32); const renewalTokenHash = await sha256(renewalToken); const now = Date.now();
  const db = createDatabase(env.DB);
  const endpointOwner = await db.selectFrom("push_subscriptions").select("device_id").where("endpoint", "=", endpoint).executeTakeFirst();
  if (endpointOwner && endpointOwner.device_id !== auth.deviceId) throw new HttpError(409, "Push endpoint is already registered", "push_endpoint_conflict");
  await db.insertInto("push_subscriptions")
    .values({ device_id: auth.deviceId, endpoint, p256dh, auth: authKey, renewal_token_hash: renewalTokenHash, created_at: now, updated_at: now })
    .onConflict((conflict) => conflict.column("device_id").doUpdateSet({ endpoint, p256dh, auth: authKey, renewal_token_hash: renewalTokenHash, updated_at: now }))
    .execute();
  return json({ renewal_token: renewalToken }, 201);
}

function pushFields(body: Record<string, unknown>): { endpoint: string; p256dh: string; authKey: string } {
  const endpoint = stringField(body, "endpoint", 2_048);
  const p256dh = stringField(body, "p256dh", 512);
  const authKey = stringField(body, "auth", 512);
  let parsed: URL;
  try { parsed = new URL(endpoint); } catch { throw new HttpError(400, "Invalid push endpoint", "invalid_push_subscription"); }
  const hostname = parsed.hostname.toLowerCase();
  const ipv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
  const forbiddenHost = hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal") || ipv4 || hostname.includes(":");
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash || (parsed.port && parsed.port !== "443") || forbiddenHost || !hostname.includes(".")) {
    throw new HttpError(400, "Push endpoint must be a public HTTPS URL", "invalid_push_subscription");
  }
  const base64url = /^[A-Za-z0-9_-]+$/;
  if (!base64url.test(p256dh) || p256dh.length < 80 || !base64url.test(authKey) || authKey.length < 16) {
    throw new HttpError(400, "Invalid push subscription keys", "invalid_push_subscription");
  }
  return { endpoint: parsed.toString(), p256dh, authKey };
}

export async function renewPushSubscription(body: Record<string, unknown>, env: Env): Promise<Response> {
  const renewalToken = stringField(body, "renewal_token", 256);
  const { endpoint, p256dh, authKey } = pushFields(body);
  const db = createDatabase(env.DB);
  const existing = await db.selectFrom("push_subscriptions as p")
    .innerJoin("devices as d", "d.device_id", "p.device_id")
    .innerJoin("users as u", "u.user_id", "d.user_id")
    .select(["p.device_id"])
    .where("p.renewal_token_hash", "=", await sha256(renewalToken))
    .where("d.revoked_at", "is", null).where("u.deletion_requested_at", "is", null).where("u.deleted_at", "is", null)
    .executeTakeFirst();
  if (!existing) throw new HttpError(401, "Push renewal token is invalid", "invalid_push_renewal");
  const endpointOwner = await db.selectFrom("push_subscriptions").select("device_id").where("endpoint", "=", endpoint).executeTakeFirst();
  if (endpointOwner && endpointOwner.device_id !== existing.device_id) throw new HttpError(409, "Push endpoint is already registered", "push_endpoint_conflict");
  const updated = await db.updateTable("push_subscriptions").set({ endpoint, p256dh, auth: authKey, updated_at: Date.now() })
    .where("device_id", "=", existing.device_id).where("renewal_token_hash", "=", await sha256(renewalToken)).executeTakeFirst();
  if (!updated.numUpdatedRows) throw new HttpError(401, "Push renewal token is invalid", "invalid_push_renewal");
  return new Response(null, { status: 204 });
}
