import { type Env, type AuthContext } from "./env";
import { createDatabase } from "./database";
import { json, HttpError } from "./http";
import { type RoomId } from "@edgechat/protocol";
import { memberRole } from "./room-access";

export async function sync(url: URL, env: Env, auth: AuthContext): Promise<Response> {
  const cursor = Math.max(0, Number(url.searchParams.get("cursor") ?? 0) || 0);
  let query = createDatabase(env.DB).selectFrom("sync_log as sync")
    .leftJoin("room_events as event", "event.event_id", "sync.event_id")
    .select(["sync.cursor", "sync.kind", "sync.room_id", "sync.seq", "sync.payload", "event.event_json"])
    .where("sync.recipient_user_id", "=", auth.userId).where("sync.cursor", ">", cursor);
  if (auth.actor === "bot") query = query.where("sync.room_id", "=", auth.botRoomId ?? "");
  const rows = await query.orderBy("sync.cursor").limit(201).execute();
  const page = rows.slice(0, 200);
  const items = page.flatMap(({ event_json, ...item }) => {
    const payload = item.kind === "room.event" ? event_json : item.payload;
    return payload ? [{ ...item, payload: JSON.parse(payload) }] : [];
  });
  return json({ next_cursor: page.at(-1)?.cursor ?? cursor, has_more: rows.length > 200, items });
}

export async function history(url: URL, env: Env, auth: AuthContext, roomId: RoomId): Promise<Response> {
  if (!(await memberRole(env, roomId, auth.userId))) throw new HttpError(404, "Room not found", "not_found");
  const before = url.searchParams.has("before_seq") ? Number(url.searchParams.get("before_seq")) : null;
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50)));
  const events = await env.ROOMS.getByName(roomId).getEvents(Number.isFinite(before) ? before : null, limit);
  const db = createDatabase(env.DB);
  const policy = await db.selectFrom("rooms").select("retention_floor_seq").where("room_id", "=", roomId).executeTakeFirstOrThrow();
  let segmentQuery = db.selectFrom("archive_segments").select(["segment_id", "start_seq", "end_seq", "byte_size"])
    .where("room_id", "=", roomId).where("start_seq", ">", policy.retention_floor_seq);
  if (Number.isFinite(before)) segmentQuery = segmentQuery.where("start_seq", "<", before!);
  const segments = await segmentQuery.orderBy("start_seq", "desc").limit(4).execute();
  return json({ events, segments });
}

export async function archivePlan(url: URL, env: Env, auth: AuthContext, roomId: RoomId): Promise<Response> {
  if (!(await memberRole(env, roomId, auth.userId))) throw new HttpError(404, "Room not found", "not_found");
  const afterSeq = Number(url.searchParams.get("after_seq")); const throughSeq = Number(url.searchParams.get("through_seq"));
  if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(throughSeq) || throughSeq <= afterSeq) throw new HttpError(400, "Invalid archive catch-up range", "invalid_archive_range");
  const db = createDatabase(env.DB);
  const room = await db.selectFrom("rooms as r").innerJoin("room_devices as rd", (join) => join.onRef("rd.room_id", "=", "r.room_id").on("rd.device_id", "=", auth.deviceId))
    .select(["r.current_seq", "r.retention_floor_seq", "rd.joined_seq"]).where("r.room_id", "=", roomId).where("rd.removed_at", "is", null).executeTakeFirst();
  if (!room) throw new HttpError(404, "Room not found", "not_found");
  if (!room || throughSeq > room.current_seq) throw new HttpError(409, "Archive catch-up range exceeds room history", "invalid_archive_range");
  if (afterSeq < room.joined_seq) throw new HttpError(409, "Local room sequence predates this device's MLS state", "device_sequence_baseline_mismatch");
  if (afterSeq < room.retention_floor_seq) throw new HttpError(410, "Required room history was intentionally removed from cloud storage; recover from another device", "device_history_transfer_required");
  const rows = await db.selectFrom("archive_segments").select(["segment_id", "start_seq", "end_seq", "byte_size"])
    .where("room_id", "=", roomId).where("start_seq", ">", room.retention_floor_seq)
    .where("end_seq", ">", afterSeq).where("start_seq", "<=", throughSeq)
    .orderBy("start_seq").limit(33).execute();
  return json({ segments: rows.slice(0, 32), has_more: rows.length > 32 });
}
