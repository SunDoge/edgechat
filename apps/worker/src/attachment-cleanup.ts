import { type Env } from "./env";
import { createDatabase } from "./database";
import { objectStore } from "./object-store";
import { batch } from "@sundoge/kysely-d1";
import { sql } from "kysely";
import { UNCOMMITTED_ATTACHMENT_TTL_MS } from "./limits";

export async function processPendingAttachmentDeletions(env: Env, deleteEventId?: string): Promise<number> {
  const db = createDatabase(env.DB);
  let query = db.selectFrom("attachment_deletions").selectAll().orderBy("requested_at").limit(100);
  if (deleteEventId) query = query.where("delete_event_id", "=", deleteEventId);
  const candidates = await query.execute();
  const activeProfileAttachments = candidates.length ? new Set((await db.selectFrom("room_profile_attachments").select("attachment_id")
    .where("attachment_id", "in", candidates.map((item) => item.attachment_id)).execute()).map((item) => item.attachment_id)) : new Set<string>();
  if (activeProfileAttachments.size) {
    await db.deleteFrom("attachment_deletions").where("attachment_id", "in", Array.from(activeProfileAttachments)).execute();
  }
  const pending = candidates.filter((item) => !activeProfileAttachments.has(item.attachment_id));
  if (!pending.length) return 0;
  try {
    await objectStore(env).delete(pending.map((item) => item.object_key));
  } catch (error) {
    const message = (error instanceof Error ? error.message : "R2 deletion failed").slice(0, 500);
    await batch(env.DB, pending.map((item) => db.updateTable("attachment_deletions")
      .set({ attempts: sql<number>`attempts + 1`, last_error: message }).where("attachment_id", "=", item.attachment_id)));
    return 0;
  }
  const byUser = new Map<string, { bytes: number; objects: number }>();
  for (const item of pending) {
    const usage = byUser.get(item.uploader_user_id) ?? { bytes: 0, objects: 0 };
    usage.bytes += item.ciphertext_bytes;
    usage.objects += 1;
    byUser.set(item.uploader_user_id, usage);
  }
  const ids = pending.map((item) => item.attachment_id);
  await batch(env.DB, [
    db.deleteFrom("attachments").where("attachment_id", "in", ids),
    db.deleteFrom("attachment_deletions").where("attachment_id", "in", ids),
    ...Array.from(byUser, ([userId, usage]) => db.updateTable("user_storage_usage").set({
      attachment_bytes: sql<number>`max(0, attachment_bytes - ${usage.bytes})`,
      attachment_objects: sql<number>`max(0, attachment_objects - ${usage.objects})`,
      updated_at: Date.now(),
    }).where("user_id", "=", userId)),
  ]);
  return pending.length;
}

export async function purgeUncommittedAttachments(env: Env): Promise<number> {
  const db = createDatabase(env.DB);
  const expired = await db.selectFrom("attachments").select(["attachment_id", "object_key", "uploader_user_id", "ciphertext_bytes"])
    .where("committed_at", "is", null).where("created_at", "<", Date.now() - UNCOMMITTED_ATTACHMENT_TTL_MS).orderBy("created_at").limit(100).execute();
  if (!expired.length) return 0;
  await objectStore(env).delete(expired.map((item) => item.object_key));
  const byUser = new Map<string, { bytes: number; objects: number }>();
  for (const item of expired) {
    const current = byUser.get(item.uploader_user_id) ?? { bytes: 0, objects: 0 };
    current.bytes += item.ciphertext_bytes;
    current.objects += 1;
    byUser.set(item.uploader_user_id, current);
  }
  await batch(env.DB, [
    db.deleteFrom("attachments").where("attachment_id", "in", expired.map((item) => item.attachment_id)),
    ...Array.from(byUser, ([userId, usage]) => db.updateTable("user_storage_usage").set({
      attachment_bytes: sql<number>`max(0, attachment_bytes - ${usage.bytes})`,
      attachment_objects: sql<number>`max(0, attachment_objects - ${usage.objects})`,
      updated_at: Date.now(),
    }).where("user_id", "=", userId)),
  ]);
  return expired.length;
}
