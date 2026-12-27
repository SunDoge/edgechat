import { type Env, type AuthContext } from "./env";
import { type UserId, type RoomId } from "@edgechat/protocol";
import { createDatabase } from "./database";
import { requireUser } from "./access";
import { randomId, sha256, json, readJson, stringField, HttpError } from "./http";
import { batch } from "@sundoge/kysely-d1";
import { resolveAddress } from "./identity-domain";
import { verifyPassword, validatePublicKeys } from "./auth";
import { memberRole } from "./room-access";
import { mlsKeyPackages, keyPackageInserts } from "./key-packages";

export function samePublicKey(stored: string, candidate: string): boolean {
  try {
    const left = JSON.parse(stored) as JsonWebKey; const right = JSON.parse(candidate) as JsonWebKey;
    return left.kty === right.kty && left.crv === right.crv && left.x === right.x && left.y === right.y;
  } catch { return false; }
}

export async function deviceSentEventCount(env: Env, userId: UserId, deviceId: string): Promise<number> {
  const db = createDatabase(env.DB);
  const row = await db.selectFrom("room_events").select(db.fn.countAll<number>().as("count"))
    .where("sender", "=", userId).where("device_id", "=", deviceId).executeTakeFirst();
  return Number(row?.count ?? 0);
}

export async function createBackupCheckpoint(env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB); const checkpoint = randomId(32); const deviceCredential = randomId(32); const createdAt = Date.now();
  const previous = await db.selectFrom("device_backup_checkpoints").select("checkpoint_hash")
    .where("device_id", "=", auth.deviceId).orderBy("created_at", "desc").limit(20).execute();
  await batch(env.DB, [
    db.insertInto("device_backup_checkpoints").values({
      checkpoint_hash: await sha256(checkpoint), user_id: auth.userId, device_id: auth.deviceId,
      sent_event_count: await deviceSentEventCount(env, auth.userId, auth.deviceId), created_at: createdAt, consumed_at: null,
    }),
    db.updateTable("devices").set({ device_credential_hash: await sha256(deviceCredential) }).where("device_id", "=", auth.deviceId).where("user_id", "=", auth.userId),
    ...previous.slice(4).map((item) => db.deleteFrom("device_backup_checkpoints").where("checkpoint_hash", "=", item.checkpoint_hash)),
  ]);
  return json({ checkpoint, device_credential: deviceCredential, created_at: createdAt }, 201);
}

export async function checkBackupRestore(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const userId = await resolveAddress(stringField(body, "user_id", 128).toLowerCase(), env);
  const password = stringField(body, "password", 256);
  const deviceId = stringField(body, "device_id", 96);
  const checkpoint = stringField(body, "backup_checkpoint", 128);
  const signingKey = stringField(body, "signing_key", 2_000);
  const encryptionKey = stringField(body, "encryption_key", 2_000);
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(checkpoint)) throw new HttpError(400, "Invalid backup checkpoint", "backup_checkpoint_invalid");
  const db = createDatabase(env.DB);
  const [user, device, stored] = await Promise.all([
    db.selectFrom("users").select(["password_hash", "password_salt", "deletion_requested_at", "deleted_at"]).where("user_id", "=", userId).executeTakeFirst(),
    db.selectFrom("devices").select(["user_id", "signing_key", "encryption_key", "revoked_at"]).where("device_id", "=", deviceId).executeTakeFirst(),
    db.selectFrom("device_backup_checkpoints").select(["sent_event_count", "consumed_at"]).where("checkpoint_hash", "=", await sha256(checkpoint)).where("user_id", "=", userId).where("device_id", "=", deviceId).executeTakeFirst(),
  ]);
  if (!user || user.deletion_requested_at !== null || user.deleted_at !== null || !(await verifyPassword(password, user.password_hash, user.password_salt))) {
    throw new HttpError(401, "Invalid user ID or password", "invalid_credentials");
  }
  if (!device || device.user_id !== userId || device.revoked_at !== null || !samePublicKey(device.signing_key, signingKey) || !samePublicKey(device.encryption_key, encryptionKey)) {
    throw new HttpError(403, "Backup device is no longer valid", "backup_device_invalid");
  }
  if (!stored || stored.consumed_at !== null) throw new HttpError(409, "This backup has already been restored or is no longer valid", "backup_checkpoint_invalid");
  if (await deviceSentEventCount(env, userId, deviceId) !== stored.sent_event_count) {
    throw new HttpError(409, "This backup predates messages sent by this device and cannot safely restore its MLS state", "backup_stale");
  }
  return json({ valid: true });
}

export async function listDevices(env: Env, userId: string): Promise<Response> {
  const rows = await createDatabase(env.DB).selectFrom("devices as d").innerJoin("users as u", "u.user_id", "d.user_id")
    .select(["d.device_id", "d.user_id", "d.display_name", "d.kind", "d.signing_key", "d.encryption_key", "d.created_at", "d.revoked_at"])
    .where("d.user_id", "=", userId).where("u.deletion_requested_at", "is", null).where("u.deleted_at", "is", null).orderBy("d.created_at").execute();
  return json({ devices: rows.map((row) => ({ ...row, signing_key: JSON.parse(row.signing_key), encryption_key: JSON.parse(row.encryption_key) })) });
}

export async function listRoomDevices(env: Env, auth: AuthContext, roomId: RoomId): Promise<Response> {
  if (!(await memberRole(env, roomId, auth.userId))) throw new HttpError(404, "Room not found", "not_found");
  const rows = await createDatabase(env.DB).selectFrom("room_devices as rd")
    .innerJoin("devices as d", "d.device_id", "rd.device_id")
    .innerJoin("users as u", "u.user_id", "rd.user_id")
    .select(["rd.device_id", "rd.user_id", "d.display_name", "d.kind", "d.signing_key", "d.encryption_key", "d.created_at", "d.revoked_at"])
    .where("rd.room_id", "=", roomId)
    .where("rd.removed_at", "is", null).where("d.revoked_at", "is", null)
    .where("u.deletion_requested_at", "is", null).where("u.deleted_at", "is", null)
    .orderBy("rd.device_id").limit(1_001).execute();
  if (rows.length > 1_000) throw new HttpError(409, "Room has too many devices to archive", "archive_device_limit");
  return json({ devices: rows.map((row) => ({ ...row, signing_key: JSON.parse(row.signing_key) as JsonWebKey, encryption_key: JSON.parse(row.encryption_key) as JsonWebKey })) });
}

export async function listRoomSigningKeys(env: Env, auth: AuthContext, roomId: RoomId): Promise<Response> {
  if (!(await memberRole(env, roomId, auth.userId))) throw new HttpError(404, "Room not found", "not_found");
  const rows = await createDatabase(env.DB).selectFrom("room_devices as rd")
    .innerJoin("devices as d", "d.device_id", "rd.device_id")
    .select(["rd.device_id", "rd.user_id", "d.signing_key"])
    .where("rd.room_id", "=", roomId)
    .orderBy("rd.device_id").limit(1_001).execute();
  if (rows.length > 1_000) throw new HttpError(409, "Room has too many historical device keys", "room_device_limit");
  return json({ keys: rows.map((row) => ({ ...row, signing_key: JSON.parse(row.signing_key) as JsonWebKey })) });
}

export async function registerDevice(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const body = await readJson(request);
  const deviceId = stringField(body, "device_id", 96);
  const displayName = stringField(body, "display_name", 60);
  const signingKey = stringField(body, "signing_key", 2_000);
  const encryptionKey = stringField(body, "encryption_key", 2_000);
  const packages = mlsKeyPackages(body);
  await validatePublicKeys(signingKey, encryptionKey);
  const now = Date.now();
  const db = createDatabase(env.DB);
  await batch(env.DB, [
    db.insertInto("devices").values({ device_id: deviceId, user_id: auth.userId, display_name: displayName, signing_key: signingKey, encryption_key: encryptionKey, created_at: now, last_seen_at: now, revoked_at: null }),
    ...(await keyPackageInserts(db, deviceId, packages, now)),
    db.insertInto("sync_log").values({ recipient_user_id: auth.userId, kind: "device.event", room_id: null, seq: null, event_id: null, payload: JSON.stringify({ type: "device.added", device_id: deviceId }), created_at: now }),
  ]);
  return json({ device_id: deviceId }, 201);
}
