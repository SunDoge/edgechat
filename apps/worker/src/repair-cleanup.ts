import { type Env } from "./env";
import { createDatabase } from "./database";
import { REPAIR_OBJECT_CLEANUP_RETRY_MS, REPAIR_OBJECT_CLEANUP_BATCH } from "./limits";
import { finishAttachmentRepairCleanup } from "./attachments";
import { finishArchiveRepairCleanup } from "./archives";
import { type RoomId, type UserId } from "@edgechat/protocol";
import { finishProfileAvatarRepairCleanup } from "./profiles";

export async function processPendingRepairObjectCleanups(env: Env, now = Date.now()): Promise<{ attempted: number; completed: number; failed: number }> {
  const db = createDatabase(env.DB); const cutoff = now - REPAIR_OBJECT_CLEANUP_RETRY_MS;
  const [attachments, archives, avatars] = await Promise.all([
    db.selectFrom("attachment_repair_jobs as job").innerJoin("attachments as a", "a.attachment_id", "job.attachment_id")
      .select(["job.attachment_id as id", "a.object_key", "job.updated_at"]).where("job.cleanup_pending", "=", 1).where("job.updated_at", "<=", cutoff)
      .orderBy("job.updated_at").orderBy("job.attachment_id").limit(REPAIR_OBJECT_CLEANUP_BATCH).execute(),
    db.selectFrom("archive_segment_repair_jobs as job").innerJoin("archive_segments as s", "s.segment_id", "job.segment_id")
      .select(["job.segment_id as id", "s.object_key", "s.room_id", "job.updated_at"]).where("job.cleanup_pending", "=", 1).where("job.updated_at", "<=", cutoff)
      .orderBy("job.updated_at").orderBy("job.segment_id").limit(REPAIR_OBJECT_CLEANUP_BATCH).execute(),
    db.selectFrom("profile_avatar_repair_jobs as job").select(["job.user_id as id", "job.object_key", "job.updated_at"])
      .where("job.cleanup_pending", "=", 1).where("job.updated_at", "<=", cutoff)
      .orderBy("job.updated_at").orderBy("job.user_id").limit(REPAIR_OBJECT_CLEANUP_BATCH).execute(),
  ]);
  const jobs = [
    ...attachments.map((row) => ({ kind: "attachment" as const, ...row })),
    ...archives.map((row) => ({ kind: "archive" as const, ...row })),
    ...avatars.map((row) => ({ kind: "avatar" as const, ...row })),
  ].sort((left, right) => left.updated_at - right.updated_at || left.id.localeCompare(right.id))
    .slice(0, REPAIR_OBJECT_CLEANUP_BATCH);
  let attempted = 0; let completed = 0; let failed = 0;
  for (const job of jobs) {
    const table = job.kind === "attachment" ? "attachment_repair_jobs" : job.kind === "archive" ? "archive_segment_repair_jobs" : "profile_avatar_repair_jobs";
    const idColumn = job.kind === "attachment" ? "attachment_id" : job.kind === "archive" ? "segment_id" : "user_id";
    const objectCondition = job.kind === "avatar" ? " AND object_key = ?4" : "";
    const claim = env.DB.prepare(`UPDATE ${table} SET updated_at = ?1
      WHERE ${idColumn} = ?2 AND cleanup_pending = 1 AND updated_at <= ?3${objectCondition}
      RETURNING ${idColumn} AS id`);
    const claimed = await (job.kind === "avatar" ? claim.bind(now, job.id, cutoff, job.object_key) : claim.bind(now, job.id, cutoff)).first<{ id: string }>();
    if (!claimed) continue;
    attempted += 1;
    try {
      const done = job.kind === "attachment"
        ? await finishAttachmentRepairCleanup(env, job.id, job.object_key)
        : job.kind === "archive"
          ? await finishArchiveRepairCleanup(env, job.id, job.room_id as RoomId, job.object_key)
          : await finishProfileAvatarRepairCleanup(env, job.id as UserId, job.object_key);
      if (done) completed += 1; else failed += 1;
    } catch {
      failed += 1;
      console.error(JSON.stringify({ message: "corrupt repair object cleanup failed", kind: job.kind }));
    }
  }
  return { attempted, completed, failed };
}
