import { type Env } from "./env";
import { type RoomId } from "@edgechat/protocol";
import { createDatabase } from "./database";
import { sql } from "kysely";
import { batch } from "@sundoge/kysely-d1";
import { repairReceiptsEnabled } from "./receipt";
import { objectStore } from "./object-store";

async function persistRetentionFloor(env: Env, roomId: RoomId, floorSeq: number, generation: number, checkedAt: number): Promise<void> {
  const db = createDatabase(env.DB);
  const released = await db.selectFrom("event_storage_claims as claim")
    .innerJoin("room_events as event", "event.event_id", "claim.event_id")
    .select(["claim.user_id", sql<number>`sum(claim.charged_bytes)`.as("bytes"), sql<number>`count(*)`.as("events")])
    .where("event.room_id", "=", roomId).where("event.seq", "<=", floorSeq).groupBy("claim.user_id").execute();
  await batch(env.DB, [
    db.updateTable("rooms").set({ retention_floor_seq: floorSeq, retention_generation: generation, retention_gc_at: checkedAt })
      .where("room_id", "=", roomId),
    db.deleteFrom("attachment_grants").where("room_id", "=", roomId).where("grant_seq", "<=", floorSeq),
    ...released.map((item) => db.updateTable("user_storage_usage").set({
      event_bytes: sql<number>`max(0, event_bytes - ${Number(item.bytes)})`,
      event_count: sql<number>`max(0, event_count - ${Number(item.events)})`, updated_at: checkedAt,
    }).where("user_id", "=", item.user_id)),
    db.deleteFrom("event_storage_claims").where("room_id", "=", roomId)
      .where("event_id", "in", db.selectFrom("room_events").select("event_id").where("room_id", "=", roomId).where("seq", "<=", floorSeq)),
    db.deleteFrom("room_events").where("room_id", "=", roomId).where("seq", "<=", floorSeq),
    db.deleteFrom("sync_log").where("room_id", "=", roomId).where("kind", "=", "room.event").where("seq", "<=", floorSeq),
    db.deleteFrom("room_retention_acks").where("room_id", "=", roomId).where("through_seq", "<=", floorSeq),
    db.updateTable("room_retention_acks").set({ generation, from_seq: floorSeq + 1 })
      .where("room_id", "=", roomId).where("generation", "<", generation).where("from_seq", "<=", floorSeq + 1).where("through_seq", ">", floorSeq),
    db.deleteFrom("history_repair_jobs").where("room_id", "=", roomId).where("start_seq", "<=", floorSeq),
  ]);
}

async function acknowledgedRetentionThrough(env: Env, roomId: RoomId, generation: number, floorSeq: number, minimumCopies: number): Promise<number> {
  const db = createDatabase(env.DB);
  const acknowledgements = await db.selectFrom("room_retention_acks as ack")
    .innerJoin("room_devices as rd", (join) => join.onRef("rd.room_id", "=", "ack.room_id").onRef("rd.device_id", "=", "ack.device_id"))
    .innerJoin("devices as d", "d.device_id", "ack.device_id")
    .innerJoin("room_members as rm", (join) => join.onRef("rm.room_id", "=", "ack.room_id").onRef("rm.user_id", "=", "rd.user_id"))
    .select("ack.through_seq")
    .where("ack.room_id", "=", roomId).where("ack.generation", "=", generation).where("ack.from_seq", "<=", floorSeq + 1)
    .where("rd.removed_at", "is", null).where("d.revoked_at", "is", null).where("rm.removed_at", "is", null)
    .orderBy("ack.through_seq", "desc").limit(minimumCopies).execute();
  if (acknowledgements.length < minimumCopies) return floorSeq;
  return Math.max(floorSeq, Number(acknowledgements.at(-1)!.through_seq));
}

async function segmentAlignedRetentionThrough(env: Env, roomId: RoomId, floorSeq: number, acknowledgedThrough: number, cutoff: number): Promise<number> {
  if (acknowledgedThrough <= floorSeq) return floorSeq;
  const db = createDatabase(env.DB);
  const candidate = await db.selectFrom("room_events").select("seq")
    .where("room_id", "=", roomId).where("seq", ">", floorSeq).where("seq", "<=", acknowledgedThrough)
    .where(sql<number>`cast(json_extract(event_json, '$.acceptance_receipt.accepted_at') as integer)`, "<=", cutoff)
    .orderBy("seq", "desc").executeTakeFirst();
  if (!candidate) return floorSeq;
  const straddling = await db.selectFrom("archive_segments").select("start_seq")
    .where("room_id", "=", roomId).where("start_seq", "<=", candidate.seq).where("end_seq", ">", candidate.seq)
    .orderBy("start_seq").executeTakeFirst();
  return straddling ? Math.max(floorSeq, straddling.start_seq - 1) : candidate.seq;
}

export async function processRoomRetention(env: Env, now = Date.now()): Promise<{ rooms: number; events: number }> {
  // A retention floor is only safe when future accidental gaps can be
  // distinguished from intentional deletion using signed acceptance receipts.
  if (!repairReceiptsEnabled(env)) return { rooms: 0, events: 0 };
  const db = createDatabase(env.DB);
  const rooms = await db.selectFrom("rooms")
    .select(["room_id", "retention_days", "retention_floor_seq", "retention_generation", "retention_min_device_copies"])
    .where("retention_days", "is not", null)
    .orderBy(sql<number>`coalesce(retention_gc_at, 0)`).limit(20).execute();
  let processedRooms = 0; let deletedEvents = 0;
  for (const policy of rooms) {
    const roomId = policy.room_id as RoomId;
    try {
      const room = env.ROOMS.getByName(roomId);
      const state = await room.retentionState();
      if (state.floor_seq < policy.retention_floor_seq || state.generation < policy.retention_generation) {
        console.error(JSON.stringify({ message: "retention state regressed", room_id: roomId }));
        continue;
      }
      if (state.floor_seq !== policy.retention_floor_seq || state.generation !== policy.retention_generation) {
        await persistRetentionFloor(env, roomId, state.floor_seq, state.generation, now);
      }
      const cutoff = now - Number(policy.retention_days) * 86_400_000;
      const acknowledgedThrough = await acknowledgedRetentionThrough(env, roomId, state.generation, state.floor_seq, policy.retention_min_device_copies);
      // Never cut a retained archive object in half. Waiting until the whole
      // segment expires avoids an R2 delete + rewrite cycle at every GC run.
      const alignedThrough = await segmentAlignedRetentionThrough(env, roomId, state.floor_seq, acknowledgedThrough, cutoff);
      const advanced = await room.advanceRetentionBefore(cutoff, 500, alignedThrough);
      await persistRetentionFloor(env, roomId, advanced.floor_seq, advanced.generation, now);
      processedRooms += 1;
      deletedEvents += advanced.deleted_events;
    } catch (error) {
      console.error(JSON.stringify({ message: "room retention failed", room_id: roomId, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  return { rooms: processedRooms, events: deletedEvents };
}

export async function stageRetentionObjectDeletions(env: Env, now = Date.now()): Promise<number> {
  const db = createDatabase(env.DB);
  const [attachments, segments] = await Promise.all([
    db.selectFrom("attachments as a")
      .innerJoin("rooms as r", "r.room_id", "a.room_id")
      .select(["a.attachment_id", "a.object_key", "a.uploader_user_id", "a.ciphertext_bytes"])
      .where("a.committed_seq", "is not", null)
      .whereRef("a.committed_seq", "<=", "r.retention_floor_seq")
      .where(sql<boolean>`(
        SELECT count(DISTINCT ack.device_id)
        FROM attachment_retention_acks ack
        JOIN devices d ON d.device_id = ack.device_id AND d.revoked_at IS NULL
        WHERE ack.attachment_id = a.attachment_id
          AND EXISTS (
            SELECT 1
            FROM attachment_retention_requirements req
            JOIN room_devices rd ON rd.room_id = req.room_id AND rd.device_id = ack.device_id AND rd.removed_at IS NULL
            JOIN room_members rm ON rm.room_id = req.room_id AND rm.user_id = rd.user_id AND rm.removed_at IS NULL
            WHERE req.attachment_id = a.attachment_id
          )
      ) >= (
        SELECT max(req.minimum_copies)
        FROM attachment_retention_requirements req
        WHERE req.attachment_id = a.attachment_id
      )`)
      .where((eb) => eb.not(eb.exists(
        eb.selectFrom("attachment_grants as g").select("g.grant_id").whereRef("g.source_attachment_id", "=", "a.attachment_id"),
      )))
      .where((eb) => eb.not(eb.exists(
        eb.selectFrom("room_profile_attachments as profile").select("profile.room_id").whereRef("profile.attachment_id", "=", "a.attachment_id"),
      )))
      .orderBy("a.committed_seq").limit(50).execute(),
    db.selectFrom("archive_segments as s")
      .innerJoin("rooms as r", "r.room_id", "s.room_id")
      .select(["s.segment_id", "s.object_key", "s.byte_size", "r.created_by"])
      .whereRef("s.end_seq", "<=", "r.retention_floor_seq")
      .orderBy("s.created_at").limit(50).execute(),
  ]);
  const queries = [
    ...attachments.map((item) => db.insertInto("retention_object_deletions").values({
      object_key: item.object_key, object_type: "attachment" as const, object_id: item.attachment_id,
      owner_user_id: item.uploader_user_id, ciphertext_bytes: item.ciphertext_bytes,
      requested_at: now, attempts: 0, last_error: null,
    }).onConflict((conflict) => conflict.column("object_key").doNothing())),
    ...segments.map((item) => db.insertInto("retention_object_deletions").values({
      object_key: item.object_key, object_type: "archive" as const, object_id: item.segment_id,
      owner_user_id: item.created_by, ciphertext_bytes: item.byte_size,
      requested_at: now, attempts: 0, last_error: null,
    }).onConflict((conflict) => conflict.column("object_key").doNothing())),
  ];
  if (!queries.length) return 0;
  const results = await batch(env.DB, queries);
  return results.reduce((count, result) => count + Number(result.numAffectedRows), 0);
}

export async function processRetentionObjectDeletions(env: Env): Promise<number> {
  const db = createDatabase(env.DB);
  const candidates = await db.selectFrom("retention_object_deletions").selectAll().orderBy("requested_at").limit(50).execute();
  const candidateAttachmentIds = candidates.filter((item) => item.object_type === "attachment").map((item) => item.object_id);
  const activeProfileAttachments = candidateAttachmentIds.length ? new Set((await db.selectFrom("room_profile_attachments").select("attachment_id")
    .where("attachment_id", "in", candidateAttachmentIds).execute()).map((item) => item.attachment_id)) : new Set<string>();
  const protectedObjectKeys = candidates.filter((item) => item.object_type === "attachment" && activeProfileAttachments.has(item.object_id)).map((item) => item.object_key);
  if (protectedObjectKeys.length) await db.deleteFrom("retention_object_deletions").where("object_key", "in", protectedObjectKeys).execute();
  const pending = candidates.filter((item) => item.object_type !== "attachment" || !activeProfileAttachments.has(item.object_id));
  if (!pending.length) return 0;
  try {
    await objectStore(env).delete(pending.map((item) => item.object_key));
  } catch (error) {
    const message = (error instanceof Error ? error.message : "R2 retention deletion failed").slice(0, 500);
    await batch(env.DB, pending.map((item) => db.updateTable("retention_object_deletions")
      .set({ attempts: sql<number>`attempts + 1`, last_error: message }).where("object_key", "=", item.object_key)));
    return 0;
  }
  const attachmentIds = pending.filter((item) => item.object_type === "attachment").map((item) => item.object_id);
  const segmentIds = pending.filter((item) => item.object_type === "archive").map((item) => item.object_id);
  const usage = new Map<string, { attachmentBytes: number; attachmentObjects: number; archiveBytes: number; archiveObjects: number }>();
  for (const item of pending) {
    const current = usage.get(item.owner_user_id) ?? { attachmentBytes: 0, attachmentObjects: 0, archiveBytes: 0, archiveObjects: 0 };
    if (item.object_type === "attachment") { current.attachmentBytes += item.ciphertext_bytes; current.attachmentObjects += 1; }
    else { current.archiveBytes += item.ciphertext_bytes; current.archiveObjects += 1; }
    usage.set(item.owner_user_id, current);
  }
  await batch(env.DB, [
    ...(attachmentIds.length ? [db.deleteFrom("attachments").where("attachment_id", "in", attachmentIds)] : []),
    ...(segmentIds.length ? [db.deleteFrom("archive_segments").where("segment_id", "in", segmentIds)] : []),
    ...Array.from(usage, ([userId, item]) => db.updateTable("user_storage_usage").set({
      attachment_bytes: sql<number>`max(0, attachment_bytes - ${item.attachmentBytes})`,
      attachment_objects: sql<number>`max(0, attachment_objects - ${item.attachmentObjects})`,
      archive_bytes: sql<number>`max(0, archive_bytes - ${item.archiveBytes})`,
      archive_objects: sql<number>`max(0, archive_objects - ${item.archiveObjects})`,
      updated_at: Date.now(),
    }).where("user_id", "=", userId)),
    db.deleteFrom("retention_object_deletions").where("object_key", "in", pending.map((item) => item.object_key)),
  ]);
  return pending.length;
}
