import { type Env, type AuthContext } from "./env";
import { DEFAULT_USER_OBJECT_QUOTA_BYTES, DEFAULT_USER_OBJECT_LIMIT, DEFAULT_USER_EVENT_QUOTA_BYTES, DEFAULT_USER_EVENT_LIMIT, PENDING_R2_WRITE_TTL_MS } from "./limits";
import { createDatabase } from "./database";
import { HttpError, json } from "./http";
import { sql } from "kysely";
import { batch } from "@sundoge/kysely-d1";
import { objectStore } from "./object-store";
import { requireUser } from "./access";

type StorageKind = "attachment" | "archive";

export type TimingSafeSubtleCrypto = SubtleCrypto & {
  timingSafeEqual(a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView): boolean;
};

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function defaultStorageLimits(env: Env): { bytes: number; objects: number; eventBytes: number; events: number } {
  return {
    bytes: positiveInteger(env.USER_OBJECT_QUOTA_BYTES, DEFAULT_USER_OBJECT_QUOTA_BYTES),
    objects: positiveInteger(env.USER_OBJECT_LIMIT, DEFAULT_USER_OBJECT_LIMIT),
    eventBytes: positiveInteger(env.USER_EVENT_QUOTA_BYTES, DEFAULT_USER_EVENT_QUOTA_BYTES),
    events: positiveInteger(env.USER_EVENT_LIMIT, DEFAULT_USER_EVENT_LIMIT),
  };
}

export async function storageLimits(env: Env, userId: string): Promise<{ bytes: number; objects: number; eventBytes: number; events: number; source: "default" | "override" }> {
  const defaults = defaultStorageLimits(env);
  const override = await createDatabase(env.DB).selectFrom("user_storage_limits").select(["quota_bytes", "object_limit", "event_quota_bytes", "event_limit"])
    .where("user_id", "=", userId).executeTakeFirst();
  if (override) return { bytes: override.quota_bytes, objects: override.object_limit,
    eventBytes: override.event_quota_bytes ?? defaults.eventBytes, events: override.event_limit ?? defaults.events, source: "override" };
  return { ...defaults, source: "default" };
}

async function reserveStorage(env: Env, userId: string, bytes: number, kind: StorageKind): Promise<void> {
  if (!Number.isSafeInteger(bytes) || bytes < 1) throw new HttpError(413, "Storage quota exceeded", "storage_quota_exceeded");
  const db = createDatabase(env.DB);
  const defaults = defaultStorageLimits(env);
  const now = Date.now();
  await db.insertInto("user_storage_usage").values({ user_id: userId, attachment_bytes: 0, archive_bytes: 0, attachment_objects: 0, archive_objects: 0, updated_at: now })
    .onConflict((conflict) => conflict.column("user_id").doNothing()).execute();
  const result = await db.updateTable("user_storage_usage").set(kind === "attachment"
    ? { attachment_bytes: sql<number>`attachment_bytes + ${bytes}`, attachment_objects: sql<number>`attachment_objects + 1`, updated_at: now }
    : { archive_bytes: sql<number>`archive_bytes + ${bytes}`, archive_objects: sql<number>`archive_objects + 1`, updated_at: now })
    .where("user_id", "=", userId)
    .where(sql<boolean>`attachment_bytes + archive_bytes + COALESCE((SELECT avatar_bytes FROM users WHERE user_id = ${userId}), 0) + ${bytes} <= COALESCE((SELECT quota_bytes FROM user_storage_limits WHERE user_id = ${userId}), ${defaults.bytes})`)
    .where(sql<boolean>`attachment_objects + archive_objects + CASE WHEN COALESCE((SELECT avatar_bytes FROM users WHERE user_id = ${userId}), 0) > 0 THEN 1 ELSE 0 END + 1 <= COALESCE((SELECT object_limit FROM user_storage_limits WHERE user_id = ${userId}), ${defaults.objects})`)
    .executeTakeFirst();
  if (result.numUpdatedRows !== 1n) throw new HttpError(413, "Storage quota or object limit exceeded", "storage_quota_exceeded");
}

async function releaseStorage(env: Env, userId: string, bytes: number, kind: StorageKind): Promise<void> {
  const db = createDatabase(env.DB);
  await db.updateTable("user_storage_usage").set(kind === "attachment"
    ? { attachment_bytes: sql<number>`max(0, attachment_bytes - ${bytes})`, attachment_objects: sql<number>`max(0, attachment_objects - 1)`, updated_at: Date.now() }
    : { archive_bytes: sql<number>`max(0, archive_bytes - ${bytes})`, archive_objects: sql<number>`max(0, archive_objects - 1)`, updated_at: Date.now() })
    .where("user_id", "=", userId).execute();
}

export type PendingR2Write = {
  object_key: string;
  owner_user_id: string;
  kind: StorageKind;
  expected_bytes: number;
  room_id?: string | null;
  content_sha256?: string | null;
  cancelled_at?: number | null;
};

async function stageR2Write(env: Env, item: PendingR2Write): Promise<void> {
  await reserveStorage(env, item.owner_user_id, item.expected_bytes, item.kind);
  try {
    await createDatabase(env.DB).insertInto("pending_r2_writes").values({ ...item, created_at: Date.now(), attempts: 0, last_error: null }).execute();
  } catch (error) {
    await releaseStorage(env, item.owner_user_id, item.expected_bytes, item.kind);
    throw error;
  }
}

export function pendingR2WriteMatches(existing: PendingR2Write, expected: PendingR2Write): boolean {
  return existing.object_key === expected.object_key
    && existing.owner_user_id === expected.owner_user_id
    && existing.kind === expected.kind
    && existing.expected_bytes === expected.expected_bytes
    && (existing.room_id ?? null) === (expected.room_id ?? null)
    && (existing.content_sha256 ?? null) === (expected.content_sha256 ?? null);
}

export async function stageIdempotentR2Write(env: Env, item: PendingR2Write): Promise<boolean> {
  const cancelled = () => item.kind === "archive"
    ? new HttpError(409, "Archive upload was cancelled", "archive_upload_cancelled")
    : new HttpError(409, "Attachment upload was cancelled", "attachment_upload_cancelled");
  const conflict = () => item.kind === "archive"
    ? new HttpError(409, "Segment ID is already in use", "segment_conflict")
    : new HttpError(409, "Attachment ID is already in use", "attachment_id_conflict");
  const findExisting = () => createDatabase(env.DB).selectFrom("pending_r2_writes")
    .select(["object_key", "owner_user_id", "kind", "expected_bytes", "room_id", "content_sha256", "cancelled_at"])
    .where("object_key", "=", item.object_key).executeTakeFirst();
  const existing = await findExisting();
  if (existing) {
    if (existing.cancelled_at !== null) throw cancelled();
    if (!pendingR2WriteMatches(existing as PendingR2Write, item)) throw conflict();
    return false;
  }
  try {
    await stageR2Write(env, item);
    return true;
  } catch (error) {
    // Two identical retries may race between the initial lookup and the
    // reservation insert. stageR2Write has already released the losing quota
    // reservation, so only adopt the winner when every bound field matches.
    const raced = await findExisting();
    if (raced?.cancelled_at !== null && raced?.cancelled_at !== undefined) throw cancelled();
    if (raced && pendingR2WriteMatches(raced as PendingR2Write, item)) return false;
    throw error;
  }
}

export async function finalizePendingR2Cleanup(env: Env, items: PendingR2Write[]): Promise<void> {
  if (!items.length) return;
  const db = createDatabase(env.DB);
  await batch(env.DB, items.flatMap((item) => [
    db.updateTable("user_storage_usage").set(item.kind === "attachment"
      ? { attachment_bytes: sql<number>`max(0, attachment_bytes - ${item.expected_bytes})`, attachment_objects: sql<number>`max(0, attachment_objects - 1)`, updated_at: Date.now() }
      : { archive_bytes: sql<number>`max(0, archive_bytes - ${item.expected_bytes})`, archive_objects: sql<number>`max(0, archive_objects - 1)`, updated_at: Date.now() })
      .where("user_id", "=", item.owner_user_id)
      .where(sql<boolean>`EXISTS (SELECT 1 FROM pending_r2_writes WHERE object_key = ${item.object_key})`),
    db.deleteFrom("pending_r2_writes").where("object_key", "=", item.object_key),
  ]));
}

async function abandonPendingR2Write(env: Env, item: PendingR2Write): Promise<boolean> {
  try {
    await objectStore(env).delete(item.object_key);
    await finalizePendingR2Cleanup(env, [item]);
    return true;
  } catch (error) {
    const message = (error instanceof Error ? error.message : "R2 cleanup failed").slice(0, 500);
    await createDatabase(env.DB).updateTable("pending_r2_writes")
      .set({ attempts: sql<number>`attempts + 1`, last_error: message }).where("object_key", "=", item.object_key).execute();
    return false;
  }
}

export async function processPendingR2Writes(env: Env, cutoff = Date.now() - PENDING_R2_WRITE_TTL_MS): Promise<number> {
  const db = createDatabase(env.DB);
  let cleaned = 0;
  for (let page = 0; page < 10; page += 1) {
    const pending = await db.selectFrom("pending_r2_writes")
      .select(["object_key", "owner_user_id", "kind", "expected_bytes"])
      .where("created_at", "<", cutoff).orderBy("created_at").limit(50).execute();
    if (!pending.length) break;
    try {
      await objectStore(env).delete(pending.map((item) => item.object_key));
    } catch (error) {
      const message = (error instanceof Error ? error.message : "R2 cleanup failed").slice(0, 500);
      await batch(env.DB, pending.map((item) => db.updateTable("pending_r2_writes")
        .set({ attempts: sql<number>`attempts + 1`, last_error: message }).where("object_key", "=", item.object_key)));
      break;
    }
    await finalizePendingR2Cleanup(env, pending);
    cleaned += pending.length;
  }
  return cleaned;
}

export async function storageUsage(env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const usage = await createDatabase(env.DB).selectFrom("user_storage_usage")
    .select(["attachment_bytes", "archive_bytes", "attachment_objects", "archive_objects", "event_bytes", "event_count", "updated_at"])
    .where("user_id", "=", auth.userId).executeTakeFirst();
  const [limits, avatar] = await Promise.all([
    storageLimits(env, auth.userId),
    createDatabase(env.DB).selectFrom("users").select("avatar_bytes").where("user_id", "=", auth.userId).executeTakeFirstOrThrow(),
  ]);
  const value = usage ?? { attachment_bytes: 0, archive_bytes: 0, attachment_objects: 0, archive_objects: 0, event_bytes: 0, event_count: 0, updated_at: Date.now() };
  const avatarBytes = Number(avatar.avatar_bytes); const avatarObjects = avatarBytes > 0 ? 1 : 0;
  const usedBytes = value.attachment_bytes + value.archive_bytes + avatarBytes;
  const usedObjects = value.attachment_objects + value.archive_objects + avatarObjects;
  return json({ ...value, avatar_bytes: avatarBytes, avatar_objects: avatarObjects, used_bytes: usedBytes, quota_bytes: limits.bytes, remaining_bytes: Math.max(0, limits.bytes - usedBytes), used_objects: usedObjects, object_limit: limits.objects, remaining_objects: Math.max(0, limits.objects - usedObjects),
    event_quota_bytes: limits.eventBytes, remaining_event_bytes: Math.max(0, limits.eventBytes - value.event_bytes), event_limit: limits.events,
    remaining_events: Math.max(0, limits.events - value.event_count), quota_source: limits.source });
}
