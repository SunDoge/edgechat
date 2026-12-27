import { type Env, type AuthContext } from "./env";
import { type ClientEvent } from "@edgechat/protocol";
import { HttpError, readJson, stringField, randomId, sha256, json } from "./http";
import { createDatabase } from "./database";
import { BOT_RATE_WINDOW_MS, BOT_DEFAULT_MESSAGES_PER_MINUTE, BOT_TOKEN_MS } from "./limits";
import { sql } from "kysely";
import { requireUser } from "./access";
import { mlsKeyPackages, keyPackageInserts } from "./key-packages";
import { validatePublicKeys } from "./auth";
import { batch } from "@sundoge/kysely-d1";

export async function consumeBotMessageCapability(env: Env, auth: AuthContext, event: ClientEvent): Promise<void> {
  const senderKind = event.metadata.sender_kind; const metadataBotId = event.metadata.bot_id;
  if (auth.actor !== "bot") {
    if (senderKind !== undefined || metadataBotId !== undefined) throw new HttpError(403, "Bot provenance requires a bot capability", "bot_provenance_forbidden");
    return;
  }
  if (!auth.botId || auth.botScope !== "message:create" || !auth.botRoomId || event.room_id !== auth.botRoomId || event.type !== "message.text") {
    throw new HttpError(403, "Bot capability only permits text messages in its notification room", "bot_capability_scope");
  }
  if (senderKind !== "bot" || metadataBotId !== auth.botId) {
    throw new HttpError(403, "Bot provenance does not match this capability", "bot_provenance_mismatch");
  }
  const db = createDatabase(env.DB);
  const duplicate = await db.selectFrom("room_events").select("event_id")
    .where("event_id", "=", event.event_id).where("device_id", "=", auth.deviceId).executeTakeFirst();
  if (duplicate) return;
  const now = Date.now();
  const resetBefore = now - BOT_RATE_WINDOW_MS;
  const limit = auth.botRateLimit ?? BOT_DEFAULT_MESSAGES_PER_MINUTE;
  const admitted = await db.insertInto("bot_rate_windows")
    .values({ bot_id: auth.botId, window_started_at: now, message_count: 1 })
    .onConflict((conflict) => conflict.column("bot_id").doUpdateSet({
      window_started_at: sql<number>`CASE WHEN bot_rate_windows.window_started_at <= ${resetBefore} THEN ${now} ELSE bot_rate_windows.window_started_at END`,
      message_count: sql<number>`CASE WHEN bot_rate_windows.window_started_at <= ${resetBefore} THEN 1 ELSE bot_rate_windows.message_count + 1 END`,
    }).where((eb) => eb.or([
      eb("bot_rate_windows.window_started_at", "<=", resetBefore),
      eb("bot_rate_windows.message_count", "<", limit),
    ])))
    .returning("message_count").executeTakeFirst();
  if (!admitted) throw new HttpError(429, "Bot message rate limit exceeded", "rate_limited", { "retry-after": "60" });
}

export async function createBot(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const body = await readJson(request);
  const displayName = stringField(body, "display_name", 60).trim();
  const device = body.device as Record<string, unknown> | undefined;
  if (!device || typeof device !== "object") throw new HttpError(400, "Bot device is required", "invalid_device");
  const deviceId = stringField(device, "device_id", 96);
  const signingKey = stringField(device, "signing_key", 2_000);
  const encryptionKey = stringField(device, "encryption_key", 2_000);
  const packages = mlsKeyPackages(device);
  await validatePublicKeys(signingKey, encryptionKey);
  const botId = `bot_${randomId(18)}`;
  const token = randomId(32);
  const now = Date.now();
  const expiresAt = now + BOT_TOKEN_MS;
  const db = createDatabase(env.DB);
  try {
    await batch(env.DB, [
      db.insertInto("devices").values({ device_id: deviceId, user_id: auth.userId, display_name: `Bot · ${displayName}`, kind: "bot", signing_key: signingKey, encryption_key: encryptionKey, created_at: now, last_seen_at: now, revoked_at: null }),
      ...(await keyPackageInserts(db, deviceId, packages, now)),
      db.insertInto("bot_integrations").values({ bot_id: botId, user_id: auth.userId, device_id: deviceId, display_name: displayName, room_id: null, token_hash: await sha256(token), scope: "message:create", max_messages_per_minute: BOT_DEFAULT_MESSAGES_PER_MINUTE, created_at: now, expires_at: expiresAt, revoked_at: null }),
      db.insertInto("sync_log").values({ recipient_user_id: auth.userId, kind: "device.event", room_id: null, seq: null, event_id: null, payload: JSON.stringify({ type: "bot.added", bot_id: botId, device_id: deviceId }), created_at: now }),
    ]);
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) throw new HttpError(409, "Bot device already exists", "already_exists");
    throw error;
  }
  return json({ bot_id: botId, access_token: token, user_id: auth.userId, device_id: deviceId, display_name: displayName, server_name: env.SERVER_NAME, expires_at: expiresAt, scope: "message:create", max_messages_per_minute: BOT_DEFAULT_MESSAGES_PER_MINUTE }, 201);
}

export async function listBots(env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const bots = await createDatabase(env.DB).selectFrom("bot_integrations")
    .select(["bot_id", "device_id", "display_name", "room_id", "scope", "max_messages_per_minute", "created_at", "expires_at", "revoked_at"])
    .where("user_id", "=", auth.userId).orderBy("created_at", "desc").execute();
  return json({ bots });
}

export async function revokeBot(env: Env, auth: AuthContext, botId: string): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB);
  const bot = await db.selectFrom("bot_integrations").select("device_id").where("bot_id", "=", botId).where("user_id", "=", auth.userId).where("revoked_at", "is", null).executeTakeFirst();
  if (!bot) throw new HttpError(404, "Bot not found", "not_found");
  const now = Date.now();
  await batch(env.DB, [
    db.updateTable("bot_integrations").set({ revoked_at: now }).where("bot_id", "=", botId),
    db.updateTable("devices").set({ revoked_at: now }).where("device_id", "=", bot.device_id),
    db.insertInto("sync_log").values({ recipient_user_id: auth.userId, kind: "device.event", room_id: null, seq: null, event_id: null, payload: JSON.stringify({ type: "bot.revoked", bot_id: botId, device_id: bot.device_id }), created_at: now }),
  ]);
  return new Response(null, { status: 204 });
}
