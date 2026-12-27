import { type Env } from "./env";
import { type RoomId, type ClientEvent, type RoomEvent, type UserId } from "@edgechat/protocol";
import { createDatabase } from "./database";
import { HttpError, randomId } from "./http";
import { type AppendEventResult } from "./room-do";
import { defaultStorageLimits } from "./storage-ledger";
import { EVENT_STORAGE_CLAIM_TTL_MS } from "./limits";

export async function appendRoomEvent(env: Env, roomId: RoomId, event: ClientEvent, currentEpoch: number): Promise<RoomEvent> {
  const db = createDatabase(env.DB);
  const durable = await db.selectFrom("room_events").select("event_json").where("event_id", "=", event.event_id).executeTakeFirst();
  if (durable) {
    const existing = JSON.parse(durable.event_json) as RoomEvent;
    if (existing.room_id !== roomId || existing.signature !== event.signature) {
      throw new HttpError(409, "Event ID is already bound to another signed envelope", "event_id_conflict");
    }
    return existing;
  }

  // Include a conservative allowance for the server acceptance receipt. The
  // quota is charged to the sending user, while fan-out pointers are free.
  const chargedBytes = new TextEncoder().encode(JSON.stringify(event)).byteLength + 512;
  const claim = await reserveEventStorage(env, event.event_id, event.sender, roomId, chargedBytes);
  let result: AppendEventResult;
  try {
    result = await env.ROOMS.getByName(roomId).appendEvent(event, currentEpoch);
  } catch (error) {
    if (claim.owned) await releaseEventStorageClaim(env, event.event_id, claim.token);
    throw error;
  }
  if (!result.ok) {
    if (claim.owned) await releaseEventStorageClaim(env, event.event_id, claim.token);
    const message = result.code === "stale_epoch"
      ? "Room MLS epoch changed while ordering the event"
      : result.code === "event_id_conflict" ? "Event ID is already bound to another signed envelope"
        : result.code === "owner_conflict" ? "Room ownership changed while ordering the event" : "Event MLS epoch is invalid";
    throw new HttpError(409, message, result.code);
  }
  await db.updateTable("event_storage_claims").set({ accepted_at: Date.now() })
    .where("event_id", "=", event.event_id).where("reservation_token", "=", claim.token).execute();
  return result.event;
}

async function reserveEventStorage(env: Env, eventId: string, userId: UserId, roomId: RoomId, chargedBytes: number): Promise<{ token: string; owned: boolean }> {
  const defaults = defaultStorageLimits(env);
  const token = randomId(24); const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO user_storage_usage
      (user_id, attachment_bytes, archive_bytes, attachment_objects, archive_objects, event_bytes, event_count, updated_at)
      VALUES (?, 0, 0, 0, 0, 0, 0, ?) ON CONFLICT(user_id) DO NOTHING`).bind(userId, now),
    env.DB.prepare(`INSERT INTO event_storage_claims
      (event_id, user_id, room_id, reservation_token, charged_bytes, created_at, accepted_at)
      SELECT ?, ?, ?, ?, ?, ?, NULL
      WHERE COALESCE((SELECT event_bytes FROM user_storage_usage WHERE user_id = ?), 0) + ?
          <= COALESCE((SELECT event_quota_bytes FROM user_storage_limits WHERE user_id = ?), ?)
        AND COALESCE((SELECT event_count FROM user_storage_usage WHERE user_id = ?), 0) + 1
          <= COALESCE((SELECT event_limit FROM user_storage_limits WHERE user_id = ?), ?)
      ON CONFLICT(event_id) DO NOTHING`).bind(eventId, userId, roomId, token, chargedBytes, now,
        userId, chargedBytes, userId, defaults.eventBytes, userId, userId, defaults.events),
    env.DB.prepare(`UPDATE user_storage_usage SET event_bytes = event_bytes + ?, event_count = event_count + 1, updated_at = ?
      WHERE user_id = ? AND EXISTS (SELECT 1 FROM event_storage_claims WHERE event_id = ? AND reservation_token = ?)`)
      .bind(chargedBytes, now, userId, eventId, token),
  ]);
  const row = await env.DB.prepare(`SELECT user_id, room_id, reservation_token, charged_bytes
    FROM event_storage_claims WHERE event_id = ?`).bind(eventId).first<{ user_id: string; room_id: string; reservation_token: string; charged_bytes: number }>();
  if (!row) throw new HttpError(413, "Encrypted event storage quota exceeded", "event_storage_quota_exceeded");
  if (row.user_id !== userId || row.room_id !== roomId || row.charged_bytes !== chargedBytes) {
    throw new HttpError(409, "Event ID is already reserved for another envelope", "event_id_conflict");
  }
  return { token: row.reservation_token, owned: row.reservation_token === token };
}

async function releaseEventStorageClaim(env: Env, eventId: string, token: string): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`UPDATE user_storage_usage SET
      event_bytes = max(0, event_bytes - COALESCE((SELECT charged_bytes FROM event_storage_claims WHERE event_id = ? AND reservation_token = ? AND accepted_at IS NULL), 0)),
      event_count = max(0, event_count - CASE WHEN EXISTS (SELECT 1 FROM event_storage_claims WHERE event_id = ? AND reservation_token = ? AND accepted_at IS NULL) THEN 1 ELSE 0 END), updated_at = ?
      WHERE user_id = (SELECT user_id FROM event_storage_claims WHERE event_id = ? AND reservation_token = ? AND accepted_at IS NULL)`)
      .bind(eventId, token, eventId, token, now, eventId, token),
    env.DB.prepare("DELETE FROM event_storage_claims WHERE event_id = ? AND reservation_token = ? AND accepted_at IS NULL").bind(eventId, token),
  ]);
}

export async function cleanupStaleEventStorageClaims(env: Env, cutoff = Date.now() - EVENT_STORAGE_CLAIM_TTL_MS): Promise<number> {
  const rows = await env.DB.prepare(`SELECT event_id, reservation_token FROM event_storage_claims
    WHERE accepted_at IS NULL AND created_at < ? ORDER BY created_at LIMIT 100`).bind(cutoff).all<{ event_id: string; reservation_token: string }>();
  for (const row of rows.results) {
    const durable = await env.DB.prepare("SELECT accepted_at FROM room_events WHERE event_id = ?").bind(row.event_id).first<{ accepted_at: number }>();
    if (durable) {
      await env.DB.prepare("UPDATE event_storage_claims SET accepted_at = ? WHERE event_id = ? AND reservation_token = ? AND accepted_at IS NULL")
        .bind(durable.accepted_at, row.event_id, row.reservation_token).run();
    } else await releaseEventStorageClaim(env, row.event_id, row.reservation_token);
  }
  return rows.results.length;
}
