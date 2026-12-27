import { HttpError, json, readJson, randomId, b64url, sha256 } from "./http";
import { type UserProfile, type UserId } from "@edgechat/protocol";
import { type Env, type AuthContext } from "./env";
import { resolveAddress } from "./identity-domain";
import { createDatabase } from "./database";
import { requireUser } from "./access";
import { PROFILE_AVATAR_WRITE_INTENT_GRACE_MS, PROFILE_AVATAR_DELETE_CLAIM_MS, MAX_PROFILE_AVATAR_BYTES, PROFILE_AVATAR_REPAIR_LEASE_MS } from "./limits";
import { sql } from "kysely";
import { objectStore, type ObjectStoreObject } from "./object-store";
import { batch } from "@sundoge/kysely-d1";
import { defaultStorageLimits } from "./storage-ledger";

export function normalizedDisplayName(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "Invalid display_name", "invalid_profile");
  const displayName = value.trim();
  if (!displayName || displayName.length > 60 || /[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/u.test(displayName)) {
    throw new HttpError(400, "Display name must be 1-60 visible characters", "invalid_profile");
  }
  return displayName;
}

function normalizedBio(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "Invalid bio", "invalid_profile");
  const bio = value.replace(/\r\n?/gu, "\n").trim();
  if (bio.length > 280 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/u.test(bio)) {
    throw new HttpError(400, "Bio must be at most 280 characters", "invalid_profile");
  }
  return bio;
}

export function avatarUrl(avatarId: string | null): string | null {
  return avatarId ? `/avatars/${avatarId}.webp` : null;
}

type ProfileRow = { user_id: string; display_name: string; bio: string; avatar_id: string | null };

function profileView(profile: ProfileRow): UserProfile {
  return { user_id: profile.user_id as UserId, display_name: profile.display_name, bio: profile.bio, avatar_url: avatarUrl(profile.avatar_id) };
}

function profileUpdatePayload(userId: UserId, displayName: string, avatarId: string | null): string {
  return JSON.stringify({ type: "profile.updated", user_id: userId, display_name: displayName, avatar_url: avatarUrl(avatarId) });
}

function profileUpdateStatements(env: Env, userId: UserId, eventId: string, payload: string, now: number, condition?: { avatarId: string | null }): D1PreparedStatement[] {
  const self = condition
    ? env.DB.prepare(`INSERT INTO sync_log (recipient_user_id, kind, room_id, seq, event_id, payload, created_at)
        SELECT ?1, 'device.event', NULL, NULL, ?2, ?3, ?4
        WHERE EXISTS (SELECT 1 FROM users WHERE user_id = ?1 AND avatar_id IS ?5)`).bind(userId, eventId, payload, now, condition.avatarId)
    : env.DB.prepare("INSERT INTO sync_log (recipient_user_id, kind, room_id, seq, event_id, payload, created_at) VALUES (?1, 'device.event', NULL, NULL, ?2, ?3, ?4)")
      .bind(userId, eventId, payload, now);
  const avatarCondition = condition ? " AND EXISTS (SELECT 1 FROM users owner WHERE owner.user_id = ?4 AND owner.avatar_id IS ?5)" : "";
  const peerBindings = condition ? [eventId, payload, now, userId, condition.avatarId] : [eventId, payload, now, userId];
  return [
    self,
    env.DB.prepare(`
      INSERT INTO sync_log (recipient_user_id, kind, room_id, seq, event_id, payload, created_at)
      SELECT DISTINCT peers.user_id, 'device.event', NULL, NULL, ?1, ?2, ?3
      FROM room_members mine
      JOIN room_members peers ON peers.room_id = mine.room_id AND peers.removed_at IS NULL
      JOIN users peer ON peer.user_id = peers.user_id AND peer.deletion_requested_at IS NULL AND peer.deleted_at IS NULL
      WHERE mine.user_id = ?4 AND mine.removed_at IS NULL AND peers.user_id <> ?4${avatarCondition}
    `).bind(...peerBindings),
  ];
}

export async function userProfile(env: Env, userId: UserId): Promise<Response> {
  userId = await resolveAddress(userId, env);
  const profile = await createDatabase(env.DB).selectFrom("users").select(["user_id", "display_name", "bio", "avatar_id"])
    .where("user_id", "=", userId).where("deletion_requested_at", "is", null).where("deleted_at", "is", null).executeTakeFirst();
  if (!profile) throw new HttpError(404, "User not found", "user_not_found");
  return json({ profile: profileView(profile) });
}

export async function updateUserProfile(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const body = await readJson(request, 4_096);
  const displayName = normalizedDisplayName(body.display_name);
  const bio = normalizedBio(body.bio);
  const now = Date.now();
  const eventId = `profile:${auth.userId}:${now}:${randomId(8)}`;
  const current = await createDatabase(env.DB).selectFrom("users").select("avatar_id").where("user_id", "=", auth.userId).executeTakeFirstOrThrow();
  const payload = profileUpdatePayload(auth.userId, displayName, current.avatar_id);
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET display_name = ?1, bio = ?2 WHERE user_id = ?3 AND deletion_requested_at IS NULL AND deleted_at IS NULL")
      .bind(displayName, bio, auth.userId),
    ...profileUpdateStatements(env, auth.userId, eventId, payload, now),
  ]);
  return json({ profile: { user_id: auth.userId, display_name: displayName, bio, avatar_url: avatarUrl(current.avatar_id) } satisfies UserProfile });
}

function isWebp(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
}

export async function processProfileAvatarDeletions(env: Env, objectKey?: string, now = Date.now()): Promise<number> {
  const db = createDatabase(env.DB);
  let query = db.selectFrom("profile_avatar_deletions").select(["object_key", "attempts"]).orderBy("requested_at").limit(objectKey ? 1 : 50);
  if (objectKey) query = query.where("object_key", "=", objectKey);
  else query = query.where((eb) => eb.or([
    eb.and([eb("deleting_token", "is", null), eb("requested_at", "<=", now - PROFILE_AVATAR_WRITE_INTENT_GRACE_MS)]),
    eb("deleting_expires_at", "<=", now),
  ]));
  const candidates = await query.execute();
  if (!candidates.length) return 0;
  // A deletion record is also the crash marker for the short PUT -> profile
  // CAS window. Never let routine GC delete an object that D1 has since made
  // authoritative, even when a response was lost or a prior batch was retried.
  const activeKeys = new Set((await db.selectFrom("users").select("avatar_object_key")
    .where("avatar_object_key", "in", candidates.map((item) => item.object_key)).execute())
    .flatMap((item) => item.avatar_object_key ? [item.avatar_object_key] : []));
  if (activeKeys.size) await db.deleteFrom("profile_avatar_deletions").where("object_key", "in", [...activeKeys]).execute();
  const candidateKeys = candidates.filter((item) => !activeKeys.has(item.object_key)).map((item) => item.object_key);
  if (!candidateKeys.length) return 0;
  // Atomically convert write intents into leased deletion claims. Upload
  // retry refreshes only an unclaimed intent, while a crashed cleaner's claim
  // can be recovered after its bounded lease. The UPDATE repeats every safety
  // predicate rather than trusting the earlier SELECT.
  const claimToken = randomId(18);
  let claim = db.updateTable("profile_avatar_deletions").set({ deleting_token: claimToken, deleting_expires_at: now + PROFILE_AVATAR_DELETE_CLAIM_MS })
    .where("object_key", "in", candidateKeys)
    .where((eb) => eb.or([eb("deleting_token", "is", null), eb("deleting_expires_at", "<=", now)]))
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM users
      WHERE users.avatar_object_key = profile_avatar_deletions.object_key
    )`);
  if (!objectKey) claim = claim.where((eb) => eb.or([
    eb.and([eb("deleting_token", "is", null), eb("requested_at", "<=", now - PROFILE_AVATAR_WRITE_INTENT_GRACE_MS)]),
    eb("deleting_expires_at", "<=", now),
  ]));
  const pending = await claim.returning(["object_key", "attempts"]).execute();
  if (!pending.length) return 0;
  try {
    await objectStore(env).delete(pending.map((item) => item.object_key));
    await db.deleteFrom("profile_avatar_deletions").where("object_key", "in", pending.map((item) => item.object_key))
      .where("deleting_token", "=", claimToken).execute();
    return pending.length;
  } catch (error) {
    const message = (error instanceof Error ? error.message : "avatar deletion failed").slice(0, 500);
    await batch(env.DB, pending.map((item) => db.updateTable("profile_avatar_deletions")
      .set({ attempts: item.attempts + 1, last_error: message, requested_at: now, deleting_token: null, deleting_expires_at: null })
      .where("object_key", "=", item.object_key).where("deleting_token", "=", claimToken)));
    return 0;
  }
}

async function stageAvatarDeletion(env: Env, userId: UserId, objectKey: string, bytes: number): Promise<"created" | "existing" | null> {
  const now = Date.now();
  const inserted = await env.DB.prepare(`INSERT INTO profile_avatar_deletions
      (object_key, owner_user_id, byte_size, requested_at, attempts, last_error)
    SELECT ?1, ?2, ?3, ?4, 0, NULL
    WHERE NOT EXISTS (
      SELECT 1 FROM profile_avatar_deletions
      WHERE owner_user_id = ?2 AND object_key <> ?1
    )
    ON CONFLICT(object_key) DO NOTHING
    RETURNING object_key`).bind(objectKey, userId, bytes, now).first<{ object_key: string }>();
  if (inserted?.object_key === objectKey) return "created";
  const refreshed = await env.DB.prepare(`UPDATE profile_avatar_deletions
      SET requested_at = ?4, attempts = 0, last_error = NULL
    WHERE object_key = ?1 AND owner_user_id = ?2 AND byte_size = ?3 AND deleting_token IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM profile_avatar_deletions pending
        WHERE pending.owner_user_id = ?2 AND pending.object_key <> ?1
      )
    RETURNING object_key`).bind(objectKey, userId, bytes, now).first<{ object_key: string }>();
  return refreshed?.object_key === objectKey ? "existing" : null;
}

export async function uploadProfileAvatar(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const declaredSize = Number(request.headers.get("content-length"));
  if (!request.body || !Number.isSafeInteger(declaredSize) || declaredSize < 12) throw new HttpError(411, "Valid Content-Length required", "length_required");
  if (declaredSize > MAX_PROFILE_AVATAR_BYTES) throw new HttpError(413, "Avatar must be at most 128 KiB", "avatar_too_large");
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "image/webp") throw new HttpError(415, "Avatar must be WebP", "invalid_avatar_type");
  const buffer = await request.arrayBuffer(); const bytes = new Uint8Array(buffer);
  if (bytes.byteLength !== declaredSize || !isWebp(bytes)) throw new HttpError(400, "Invalid WebP avatar", "invalid_avatar");
  const digestBytes = await crypto.subtle.digest("SHA-256", bytes);
  const digest = b64url(digestBytes);
  const db = createDatabase(env.DB);
  const before = await db.selectFrom("users").select(["user_id", "display_name", "bio", "avatar_id", "avatar_object_key", "avatar_sha256", "avatar_bytes"])
    .where("user_id", "=", auth.userId).where("deletion_requested_at", "is", null).where("deleted_at", "is", null).executeTakeFirstOrThrow();
  if (before.avatar_sha256 === digest && before.avatar_id && before.avatar_object_key) {
    const repair = await db.selectFrom("profile_avatar_repair_jobs").select(["object_key", "avatar_sha256", "byte_size", "cleanup_pending"])
      .where("user_id", "=", auth.userId).executeTakeFirst();
    if (!repair) return json({ profile: profileView(before) });
    if (repair.object_key !== before.avatar_object_key || repair.avatar_sha256 !== digest || repair.byte_size !== bytes.byteLength) {
      throw new Error("Stored profile avatar repair job does not match the active avatar");
    }
    if (repair.cleanup_pending) throw new HttpError(503, "Corrupt avatar cleanup is still pending", "avatar_repair_pending", { "retry-after": "30" });
    const leaseToken = randomId(18); const leaseNow = Date.now();
    const leased = await db.updateTable("profile_avatar_repair_jobs")
      .set({ lease_token: leaseToken, lease_expires_at: leaseNow + PROFILE_AVATAR_REPAIR_LEASE_MS, updated_at: leaseNow })
      .where("user_id", "=", auth.userId).where("cleanup_pending", "=", 0)
      .where((eb) => eb.or([eb("lease_token", "is", null), eb("lease_expires_at", "<=", leaseNow)]))
      .returning("user_id").executeTakeFirst();
    if (!leased) throw new HttpError(409, "Profile avatar repair is already in progress", "avatar_upload_busy", { "retry-after": "30" });
    try {
      const stored = await objectStore(env).put(before.avatar_object_key, buffer, {
        expectedSize: bytes.byteLength, checksumSha256: digestBytes, contentType: "image/webp",
        cacheControl: "public, max-age=31536000, immutable", metadata: { sha256: digest },
      });
      if (!stored || stored.size !== bytes.byteLength) throw new Error("Profile avatar repair returned invalid object metadata");
      const completed = await env.DB.batch([
        env.DB.prepare(`UPDATE users SET avatar_repair_generation = avatar_repair_generation + 1
          WHERE user_id = ?1 AND avatar_object_key = ?2 AND avatar_sha256 = ?3 AND avatar_bytes = ?4
            AND EXISTS (SELECT 1 FROM profile_avatar_repair_jobs WHERE user_id = ?1 AND lease_token = ?5 AND cleanup_pending = 0)`)
          .bind(auth.userId, before.avatar_object_key, digest, bytes.byteLength, leaseToken),
        env.DB.prepare(`DELETE FROM profile_avatar_repair_jobs
          WHERE user_id = ?1 AND lease_token = ?5 AND cleanup_pending = 0
            AND EXISTS (SELECT 1 FROM users WHERE user_id = ?1 AND avatar_object_key = ?2 AND avatar_sha256 = ?3 AND avatar_bytes = ?4)`)
          .bind(auth.userId, before.avatar_object_key, digest, bytes.byteLength, leaseToken),
      ]);
      const advanced = Number(completed[0].meta.changes ?? 0); const removed = Number(completed[1].meta.changes ?? 0);
      if (advanced !== removed) throw new Error("Profile avatar repair generation and job completion diverged");
      if (advanced !== 1) {
        const current = await db.selectFrom("users").select(["avatar_object_key", "avatar_sha256", "avatar_bytes"])
          .where("user_id", "=", auth.userId).executeTakeFirst();
        if (current?.avatar_object_key === before.avatar_object_key && current.avatar_sha256 === digest && current.avatar_bytes === bytes.byteLength) {
          return json({ profile: profileView(before) });
        }
        await objectStore(env).delete(before.avatar_object_key);
        await db.deleteFrom("profile_avatar_repair_jobs").where("user_id", "=", auth.userId).where("lease_token", "=", leaseToken).execute();
        throw new HttpError(409, "Profile changed while repairing the avatar", "profile_conflict");
      }
      return json({ profile: profileView(before) });
    } catch (error) {
      await db.updateTable("profile_avatar_repair_jobs").set({
        attempts: sql<number>`attempts + 1`, last_error: (error instanceof Error ? error.message : "avatar repair failed").slice(0, 500),
        lease_token: null, lease_expires_at: null, updated_at: Date.now(),
      }).where("user_id", "=", auth.userId).where("lease_token", "=", leaseToken).execute();
      throw error;
    }
  }
  const objectKey = `profiles/avatars/${await sha256(auth.userId)}/${digest}.webp`;
  const avatarId = randomId(18); const now = Date.now(); const limits = defaultStorageLimits(env);
  // This row doubles as a write intent. A crash after the R2 put but before
  // the profile CAS remains recoverable without listing the bucket.
  const intent = await stageAvatarDeletion(env, auth.userId, objectKey, bytes.byteLength);
  if (!intent) {
    throw new HttpError(409, "Another profile avatar upload or cleanup is still in progress", "avatar_upload_busy", { "retry-after": "30" });
  }
  const matchesStored = (object: ObjectStoreObject): boolean => object.size === bytes.byteLength && object.metadata.sha256 === digest;
  let stored: ObjectStoreObject | null = null;
  if (intent === "existing") stored = await objectStore(env).head(objectKey);
  if (stored && !matchesStored(stored)) {
    throw new HttpError(409, "Stored profile avatar conflicts with the upload intent", "avatar_upload_conflict");
  }
  if (!stored) {
    stored = await objectStore(env).put(objectKey, buffer, {
      ifAbsent: true, expectedSize: bytes.byteLength, checksumSha256: digestBytes, contentType: "image/webp",
      cacheControl: "public, max-age=31536000, immutable", metadata: { sha256: digest },
    });
    if (!stored) stored = await objectStore(env).head(objectKey);
    if (!stored || !matchesStored(stored)) {
      throw new HttpError(409, "Stored profile avatar conflicts with the upload intent", "avatar_upload_conflict");
    }
  }
  const eventId = `profile:${auth.userId}:${now}:${randomId(8)}`;
  const payload = profileUpdatePayload(auth.userId, before.display_name, avatarId);
  const statements = [
    env.DB.prepare(`UPDATE users SET avatar_id = ?1, avatar_object_key = ?2, avatar_sha256 = ?3, avatar_bytes = ?4
      WHERE user_id = ?5 AND COALESCE(avatar_sha256, '') = ?6 AND deletion_requested_at IS NULL AND deleted_at IS NULL
        AND EXISTS (
          SELECT 1 FROM profile_avatar_deletions intent
          WHERE intent.object_key = ?2 AND intent.owner_user_id = ?5 AND intent.byte_size = ?4
            AND intent.deleting_token IS NULL
        )
        AND COALESCE((SELECT attachment_bytes + archive_bytes FROM user_storage_usage WHERE user_id = ?5), 0) + ?4
          <= COALESCE((SELECT quota_bytes FROM user_storage_limits WHERE user_id = ?5), ?7)
        AND COALESCE((SELECT attachment_objects + archive_objects FROM user_storage_usage WHERE user_id = ?5), 0) + 1
          <= COALESCE((SELECT object_limit FROM user_storage_limits WHERE user_id = ?5), ?8)`)
      .bind(avatarId, objectKey, digest, bytes.byteLength, auth.userId, before.avatar_sha256 ?? "", limits.bytes, limits.objects),
    ...profileUpdateStatements(env, auth.userId, eventId, payload, now, { avatarId }),
    env.DB.prepare(`DELETE FROM profile_avatar_repair_jobs WHERE user_id = ?1
      AND EXISTS (SELECT 1 FROM users WHERE user_id = ?1 AND avatar_object_key = ?2)`).bind(auth.userId, objectKey),
    env.DB.prepare(`DELETE FROM profile_avatar_deletions WHERE object_key = ?1
      AND EXISTS (SELECT 1 FROM users WHERE user_id = ?2 AND avatar_object_key = ?1)`).bind(objectKey, auth.userId),
    ...(before.avatar_object_key ? [env.DB.prepare(`INSERT OR IGNORE INTO profile_avatar_deletions
      (object_key, owner_user_id, byte_size, requested_at, attempts, last_error)
      SELECT ?1, ?2, ?3, ?4, 0, NULL WHERE EXISTS (SELECT 1 FROM users WHERE user_id = ?2 AND avatar_object_key = ?5)`)
      .bind(before.avatar_object_key, auth.userId, before.avatar_bytes, now, objectKey)] : []),
  ];
  const results = await env.DB.batch(statements);
  if (Number(results[0].meta.changes ?? 0) !== 1) {
    const [current, intent] = await Promise.all([
      db.selectFrom("users").select("avatar_object_key").where("user_id", "=", auth.userId).executeTakeFirst(),
      db.selectFrom("profile_avatar_deletions").select("deleting_token").where("object_key", "=", objectKey).executeTakeFirst(),
    ]);
    if (current?.avatar_object_key !== objectKey) await processProfileAvatarDeletions(env, objectKey);
    if (current?.avatar_object_key !== before.avatar_object_key) throw new HttpError(409, "Profile changed on another device; try again", "profile_conflict");
    if (intent?.deleting_token) throw new HttpError(409, "Profile avatar cleanup won the upload race; retry safely", "avatar_upload_busy", { "retry-after": "30" });
    throw new HttpError(413, "Storage quota or object limit exceeded", "storage_quota_exceeded");
  }
  if (before.avatar_object_key) await processProfileAvatarDeletions(env, before.avatar_object_key);
  return json({ profile: { user_id: auth.userId, display_name: before.display_name, bio: before.bio, avatar_url: avatarUrl(avatarId) } satisfies UserProfile });
}

export async function deleteProfileAvatar(env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB);
  const before = await db.selectFrom("users").select(["user_id", "display_name", "bio", "avatar_id", "avatar_object_key", "avatar_bytes"])
    .where("user_id", "=", auth.userId).executeTakeFirstOrThrow();
  if (!before.avatar_object_key) return json({ profile: profileView(before) });
  const now = Date.now(); const eventId = `profile:${auth.userId}:${now}:${randomId(8)}`;
  const results = await env.DB.batch([
    env.DB.prepare("UPDATE users SET avatar_id = NULL, avatar_object_key = NULL, avatar_sha256 = NULL, avatar_bytes = 0 WHERE user_id = ?1 AND avatar_object_key = ?2")
      .bind(auth.userId, before.avatar_object_key),
    ...profileUpdateStatements(env, auth.userId, eventId, profileUpdatePayload(auth.userId, before.display_name, null), now, { avatarId: null }),
    env.DB.prepare(`DELETE FROM profile_avatar_repair_jobs WHERE user_id = ?1
      AND EXISTS (SELECT 1 FROM users WHERE user_id = ?1 AND avatar_object_key IS NULL)`).bind(auth.userId),
    env.DB.prepare("INSERT OR IGNORE INTO profile_avatar_deletions (object_key, owner_user_id, byte_size, requested_at, attempts, last_error) VALUES (?1, ?2, ?3, ?4, 0, NULL)")
      .bind(before.avatar_object_key, auth.userId, before.avatar_bytes, now),
  ]);
  if (Number(results[0].meta.changes ?? 0) !== 1) throw new HttpError(409, "Profile changed on another device; try again", "profile_conflict");
  await processProfileAvatarDeletions(env, before.avatar_object_key);
  return json({ profile: { user_id: auth.userId, display_name: before.display_name, bio: before.bio, avatar_url: null } satisfies UserProfile });
}

export async function finishProfileAvatarRepairCleanup(env: Env, userId: UserId, objectKey: string): Promise<boolean> {
  const db = createDatabase(env.DB);
  try { await objectStore(env).delete(objectKey); }
  catch (error) {
    await db.updateTable("profile_avatar_repair_jobs").set({
      attempts: sql<number>`attempts + 1`, last_error: (error instanceof Error ? error.message : "corrupt avatar deletion failed").slice(0, 500), updated_at: Date.now(),
    }).where("user_id", "=", userId).where("object_key", "=", objectKey).where("cleanup_pending", "=", 1).execute();
    return false;
  }
  const cleared = await db.updateTable("profile_avatar_repair_jobs").set({ cleanup_pending: 0, last_error: null, updated_at: Date.now() })
    .where("user_id", "=", userId).where("object_key", "=", objectKey).where("cleanup_pending", "=", 1).returning("user_id").executeTakeFirst();
  return Boolean(cleared);
}

export async function publicProfileAvatar(env: Env, avatarId: string): Promise<Response> {
  if (!/^[A-Za-z0-9_-]{24}$/.test(avatarId)) throw new HttpError(404, "Avatar not found", "not_found");
  const db = createDatabase(env.DB);
  const row = await db.selectFrom("users as u").leftJoin("profile_avatar_repair_jobs as repair", "repair.user_id", "u.user_id")
    .select(["u.user_id", "u.avatar_object_key", "u.avatar_sha256", "u.avatar_bytes", "u.avatar_repair_generation", "repair.user_id as repair_user_id"])
    .where("u.avatar_id", "=", avatarId).where("u.deletion_requested_at", "is", null).where("u.deleted_at", "is", null).executeTakeFirst();
  if (!row?.avatar_object_key || !row.avatar_sha256) throw new HttpError(404, "Avatar not found", "not_found");
  if (row.repair_user_id) throw new HttpError(503, "Avatar is awaiting an exact owner repair", "avatar_repair_pending", { "retry-after": "30" });
  const object = await objectStore(env).get(row.avatar_object_key);
  const now = Date.now();
  const markRepair = async (cleanupPending: boolean): Promise<boolean> => Boolean(await env.DB.prepare(`INSERT INTO profile_avatar_repair_jobs
      (user_id, object_key, avatar_sha256, byte_size, detected_at, updated_at, attempts, last_error, lease_token, lease_expires_at, cleanup_pending)
    SELECT user_id, avatar_object_key, avatar_sha256, avatar_bytes, ?1, ?1, 0, NULL, NULL, NULL, ?7
    FROM users
    WHERE user_id = ?2 AND avatar_id = ?3 AND avatar_object_key = ?4 AND avatar_sha256 = ?5 AND avatar_bytes = ?6
      AND avatar_repair_generation = ?8
      AND deletion_requested_at IS NULL AND deleted_at IS NULL
    ON CONFLICT(user_id) DO NOTHING
    RETURNING user_id`).bind(now, row.user_id, avatarId, row.avatar_object_key, row.avatar_sha256, row.avatar_bytes, cleanupPending ? 1 : 0, row.avatar_repair_generation).first());
  if (!object?.body) {
    if (!(await markRepair(false))) throw new HttpError(404, "Avatar not found", "not_found");
    throw new HttpError(503, "Avatar is temporarily unavailable and awaiting exact owner repair", "avatar_repair_pending", { "retry-after": "30" });
  }
  if (object.size !== row.avatar_bytes || object.metadata.sha256 !== row.avatar_sha256) {
    await object.body.cancel().catch(() => undefined);
    if (!(await markRepair(true))) throw new HttpError(503, "Avatar is awaiting an exact owner repair", "avatar_repair_pending", { "retry-after": "30" });
    await finishProfileAvatarRepairCleanup(env, row.user_id as UserId, row.avatar_object_key);
    throw new HttpError(503, "Avatar failed integrity validation and is awaiting exact owner repair", "avatar_repair_pending", { "retry-after": "30" });
  }
  return new Response(object.body, { headers: {
    "content-type": "image/webp", "content-length": String(object.size), etag: `"${row.avatar_sha256}"`,
    "cache-control": "public, max-age=31536000, immutable", "cross-origin-resource-policy": "same-origin",
    "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
  } });
}
