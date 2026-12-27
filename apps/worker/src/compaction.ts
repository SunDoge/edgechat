import { type Env, type AuthContext } from "./env";
import { type RoomId } from "@edgechat/protocol";
import { requireArchiveCompaction } from "./protocol";
import { memberRole, directRequestState } from "./room-access";
import { HttpError, randomId, json } from "./http";
import { createDatabase } from "./database";
import { COMPACTION_RECENT_TAIL, COMPACTION_MAX_EVENTS, COMPACTION_TARGET_INPUT_BYTES, COMPACTION_MIN_INPUT_BYTES, COMPACTION_LEASE_MS } from "./limits";
import { sql } from "kysely";

export async function acquireCompactionLease(env: Env, auth: AuthContext, roomId: RoomId): Promise<Response> {
  requireArchiveCompaction(env);
  if ((await memberRole(env, roomId, auth.userId)) !== "owner") throw new HttpError(403, "Only the room owner may compact history", "forbidden");
  const requestState = await directRequestState(env, roomId);
  if (requestState && requestState.status !== "accepted") return new Response(null, { status: 204 });
  const db = createDatabase(env.DB);
  const [room, latestSegment] = await Promise.all([
    db.selectFrom("rooms").select(["current_seq", "retention_floor_seq"]).where("room_id", "=", roomId).executeTakeFirst(),
    db.selectFrom("archive_segments").select("end_seq").where("room_id", "=", roomId).orderBy("end_seq", "desc").executeTakeFirst(),
  ]);
  if (!room) throw new HttpError(404, "Room not found", "not_found");
  const startSeq = Math.max((latestSegment?.end_seq ?? 0) + 1, room.retention_floor_seq + 1);
  const eligibleEnd = room.current_seq - COMPACTION_RECENT_TAIL;
  if (eligibleEnd < startSeq) return new Response(null, { status: 204 });
  const candidates = await db.selectFrom("room_events").select(["seq", sql<number>`length(event_json)`.as("event_bytes")])
    .where("room_id", "=", roomId).where("seq", ">=", startSeq).where("seq", "<=", eligibleEnd).orderBy("seq").limit(COMPACTION_MAX_EVENTS).execute();
  let inputBytes = 0;
  let endSeq = startSeq - 1;
  for (const candidate of candidates) {
    if (endSeq >= startSeq && inputBytes + candidate.event_bytes > COMPACTION_TARGET_INPUT_BYTES) break;
    inputBytes += candidate.event_bytes;
    endSeq = candidate.seq;
  }
  // Avoid paying one R2 object/write plus several Range reads for tiny text-only
  // segments. Low-volume rooms remain in D1 until they reach 1 MiB or 500 events.
  if (endSeq < startSeq || (candidates.length < COMPACTION_MAX_EVENTS && inputBytes < COMPACTION_MIN_INPUT_BYTES)) return new Response(null, { status: 204 });
  const now = Date.now();
  const proposed = {
    token: randomId(24), device_id: auth.deviceId, segment_id: randomId(20),
    start_seq: startSeq, end_seq: endSeq, expires_at: now + COMPACTION_LEASE_MS,
  };
  const result = await env.ROOMS.getByName(roomId).acquireCompactionLease(proposed, now);
  if (!result.acquired) return json({ error: "Another device is compacting this room", code: "compaction_busy", retry_at: result.retry_at }, 409);
  return json({ ...result.lease, room_id: roomId }, 201);
}

export async function releaseCompactionLease(request: Request, env: Env, auth: AuthContext, roomId: RoomId): Promise<Response> {
  const token = request.headers.get("x-compaction-token");
  if (!token) throw new HttpError(400, "Compaction token required", "invalid_compaction_lease");
  await env.ROOMS.getByName(roomId).releaseCompactionLease(token, auth.deviceId);
  return new Response(null, { status: 204 });
}
