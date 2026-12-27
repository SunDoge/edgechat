import { type Env, type AuthContext } from "./env";
import { type RoomId, isNamespacedRoomId, type RoomEvent, type EventAcceptanceReceipt, isRoomEventEnvelope, roomEventTypes, MAX_EVENT_CIPHERTEXT_LENGTH, canonicalEventBytes } from "@edgechat/protocol";
import { createDatabase } from "./database";
import { repairReceiptsEnabled, verifyAcceptanceReceipt } from "./receipt";
import { sql } from "kysely";
import { REPAIR_MAX_RANGE, REPAIR_LEASE_MS, REPAIR_MAX_UPLOAD_EVENTS } from "./limits";
import { batch } from "@sundoge/kysely-d1";
import { HttpError, readJson, json, randomId, sha256, fromB64url, stringField } from "./http";
import { requireUser } from "./access";
import { memberRole } from "./room-access";
import { assertLocalId } from "./identity-domain";
import { eventAttachmentReferences } from "./events";

export function missingSequenceNumbers(startSeq: number, endSeq: number, present: Iterable<number>): number[] {
  const found = new Set(present);
  const missing: number[] = [];
  for (let seq = startSeq; seq <= endSeq; seq += 1) if (!found.has(seq)) missing.push(seq);
  return missing;
}

async function d1MissingSequences(env: Env, roomId: RoomId, startSeq: number, endSeq: number): Promise<number[]> {
  const rows = await createDatabase(env.DB).selectFrom("room_events").select("seq")
    .where("room_id", "=", roomId).where("seq", ">=", startSeq).where("seq", "<=", endSeq).orderBy("seq").execute();
  return missingSequenceNumbers(startSeq, endSeq, rows.map((row) => row.seq));
}

export async function auditRoomHistory(env: Env, now = Date.now()): Promise<{ rooms: number; ranges: number; gaps: number }> {
  if (!repairReceiptsEnabled(env)) return { rooms: 0, ranges: 0, gaps: 0 };
  const db = createDatabase(env.DB);
  const rooms = await db.selectFrom("rooms as r")
    .select(["r.room_id", "r.current_seq", "r.retention_floor_seq", "r.retention_generation", "r.repair_audit_seq", "r.repair_audit_at"])
    .whereRef("r.current_seq", ">", "r.retention_floor_seq")
    .where((eb) => eb.not(eb.exists(eb.selectFrom("history_repair_jobs as job").select("job.room_id").whereRef("job.room_id", "=", "r.room_id"))))
    .orderBy(sql<number>`coalesce(r.repair_audit_at, 0)`).orderBy("r.room_id").limit(20).execute();
  let audited = 0; let ranges = 0; let gaps = 0;
  for (const policy of rooms) {
    const roomId = policy.room_id as RoomId;
    try {
      const room = env.ROOMS.getByName(roomId); const state = await room.retentionState();
      if (state.floor_seq !== policy.retention_floor_seq || state.generation !== policy.retention_generation || state.current_seq < policy.current_seq) {
        console.error(JSON.stringify({ message: "history audit state mismatch", room_id: roomId }));
        continue;
      }
      const startSeq = policy.repair_audit_at === null
        ? Math.max(state.floor_seq + 1, state.current_seq - REPAIR_MAX_RANGE + 1)
        : policy.repair_audit_seq < state.floor_seq || policy.repair_audit_seq >= state.current_seq
          ? state.floor_seq + 1 : policy.repair_audit_seq + 1;
      const endSeq = Math.min(state.current_seq, startSeq + REPAIR_MAX_RANGE - 1);
      if (endSeq < startSeq) continue;
      const [durable, d1Missing] = await Promise.all([room.repairRangeState(startSeq, endSeq), d1MissingSequences(env, roomId, startSeq, endSeq)]);
      const missing = [...new Set([...durable.missing_sequences, ...d1Missing])].sort((left, right) => left - right);
      await batch(env.DB, [
        db.updateTable("rooms").set({ current_seq: state.current_seq, repair_audit_seq: endSeq, repair_audit_at: now }).where("room_id", "=", roomId),
        ...(missing.length ? [db.insertInto("history_repair_jobs").values({
          room_id: roomId, start_seq: missing[0], end_seq: missing.at(-1)!, missing_count: missing.length, detected_at: now, updated_at: now,
        }).onConflict((conflict) => conflict.column("room_id").doUpdateSet({
          start_seq: missing[0], end_seq: missing.at(-1)!, missing_count: missing.length, updated_at: now,
        }))] : []),
      ]);
      if (missing.length) await room.notifyRepairAvailable(missing[0], missing.at(-1)!);
      audited += 1; ranges += 1; gaps += missing.length;
    } catch (error) {
      console.error(JSON.stringify({ message: "history audit failed", room_id: roomId, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  return { rooms: audited, ranges, gaps };
}

function requireRepairReceipts(env: Env): void {
  if (!repairReceiptsEnabled(env)) throw new HttpError(503, "History repair receipts are not configured", "history_repair_disabled");
}

export async function acquireRepairLease(request: Request, env: Env, auth: AuthContext, roomId: RoomId): Promise<Response> {
  requireUser(auth);
  requireRepairReceipts(env);
  if (!(await memberRole(env, roomId, auth.userId))) throw new HttpError(404, "Room not found", "not_found");
  const body = await readJson(request, 2_048);
  const startSeq = Number(body.start_seq); const endSeq = Number(body.end_seq);
  if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq) || startSeq < 1 || endSeq < startSeq || endSeq - startSeq + 1 > REPAIR_MAX_RANGE) {
    throw new HttpError(400, `Repair range must contain 1-${REPAIR_MAX_RANGE} sequences`, "invalid_repair_range");
  }
  const room = env.ROOMS.getByName(roomId);
  let state: Awaited<ReturnType<typeof room.repairRangeState>>;
  try { state = await room.repairRangeState(startSeq, endSeq); }
  catch { throw new HttpError(409, "Repair range is outside retained room history", "repair_range_unavailable"); }
  const d1Missing = await d1MissingSequences(env, roomId, startSeq, endSeq);
  const missing = [...new Set([...state.missing_sequences, ...d1Missing])].sort((a, b) => a - b);
  if (!missing.length) {
    await createDatabase(env.DB).deleteFrom("history_repair_jobs").where("room_id", "=", roomId).execute();
    return json({ complete: true, floor_seq: state.floor_seq, generation: state.generation, missing_sequences: [] });
  }
  const token = randomId(32); const tokenHash = await sha256(token); const expiresAt = Date.now() + REPAIR_LEASE_MS;
  const result = await room.acquireRepairLease({
    token_hash: tokenHash, device_id: auth.deviceId, start_seq: startSeq, end_seq: endSeq,
    generation: state.generation, expires_at: expiresAt,
  }, Date.now());
  if (!result.acquired) throw new HttpError(409, "Another device is repairing this room", "repair_busy", { "retry-after": String(Math.max(1, Math.ceil((result.retry_at - Date.now()) / 1_000))) });
  return json({ token, room_id: roomId, start_seq: startSeq, end_seq: endSeq, floor_seq: state.floor_seq,
    generation: state.generation, expires_at: expiresAt, missing_sequences: missing, max_events_per_upload: REPAIR_MAX_UPLOAD_EVENTS }, 201);
}

export async function releaseRepairLease(request: Request, env: Env, auth: AuthContext, roomId: RoomId): Promise<Response> {
  requireUser(auth);
  const token = request.headers.get("x-repair-token");
  const outcome = request.headers.get("x-repair-outcome");
  if (!token || token.length > 128) throw new HttpError(400, "Repair token required", "invalid_repair_lease");
  if (outcome !== null && outcome !== "local_incomplete" && outcome !== "local_unverified") {
    throw new HttpError(400, "Invalid repair outcome", "invalid_repair_outcome");
  }
  await env.ROOMS.getByName(roomId).releaseRepairLease(await sha256(token), auth.deviceId);
  if (outcome) await env.DB.prepare(`
    INSERT INTO history_repair_attempts (room_id, device_id, outcome, attempted_at)
    SELECT room_id, ?, ?, ? FROM history_repair_jobs WHERE room_id = ?
    ON CONFLICT(room_id, device_id) DO UPDATE SET outcome = excluded.outcome, attempted_at = excluded.attempted_at
  `).bind(auth.deviceId, outcome, Date.now(), roomId).run();
  return new Response(null, { status: 204 });
}

export async function historyRepairJobs(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const cursor = new URL(request.url).searchParams.get("cursor");
  if (cursor !== null && !isNamespacedRoomId(cursor)) throw new HttpError(400, "Invalid repair cursor", "invalid_cursor");
  const db = createDatabase(env.DB);
  let query = db.selectFrom("history_repair_jobs as job")
    .innerJoin("rooms as r", "r.room_id", "job.room_id")
    .innerJoin("room_members as rm", "rm.room_id", "job.room_id")
    .innerJoin("room_devices as rd", (join) => join.onRef("rd.room_id", "=", "job.room_id").on("rd.device_id", "=", auth.deviceId))
    .select(["job.room_id", "job.start_seq", "job.end_seq", "job.missing_count", "job.detected_at"])
    .where("rm.user_id", "=", auth.userId).where("rm.removed_at", "is", null).where("rd.removed_at", "is", null)
    .where((eb) => eb.not(eb.exists(eb.selectFrom("history_repair_attempts as attempt").select("attempt.room_id")
      .whereRef("attempt.room_id", "=", "job.room_id").where("attempt.device_id", "=", auth.deviceId)
      .where("attempt.attempted_at", ">", Date.now() - 24 * 60 * 60 * 1_000))))
    .whereRef("job.start_seq", ">", "r.retention_floor_seq").orderBy("job.room_id").limit(101);
  if (cursor) query = query.where("job.room_id", ">", cursor);
  const rows = await query.execute(); const hasMore = rows.length > 100; const page = hasMore ? rows.slice(0, 100) : rows;
  return json({ jobs: page, next_cursor: hasMore ? page.at(-1)?.room_id ?? null : null });
}

function parseRepairEvents(value: unknown, roomId: RoomId, env: Env): RoomEvent[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > REPAIR_MAX_UPLOAD_EVENTS) {
    throw new HttpError(400, `Repair upload must contain 1-${REPAIR_MAX_UPLOAD_EVENTS} events`, "invalid_repair_events");
  }
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new HttpError(400, "Invalid repaired event", "invalid_repair_event");
    const event = item as Partial<RoomEvent>;
    const receipt = event.acceptance_receipt as Partial<EventAcceptanceReceipt> | undefined;
    if (!isRoomEventEnvelope(event) || event.room_id !== roomId
      || typeof event.sender !== "string" || typeof event.device_id !== "string" || !roomEventTypes.includes(event.type as never)
      || !Number.isSafeInteger(event.seq) || Number(event.seq) < 1 || !Number.isSafeInteger(event.created_at) || Number(event.created_at) < 0
      || typeof event.ciphertext !== "string" || event.ciphertext.length > MAX_EVENT_CIPHERTEXT_LENGTH || !event.metadata || typeof event.metadata !== "object" || Array.isArray(event.metadata)
      || typeof event.signature !== "string" || event.signature.length > 1_024 || !receipt || typeof receipt.mac !== "string") {
      throw new HttpError(400, "Invalid repaired event", "invalid_repair_event");
    }
    assertLocalId(event.event_id, "$", env);
    return event as RoomEvent;
  });
}

async function verifyRepairEvents(env: Env, roomId: RoomId, events: RoomEvent[]): Promise<void> {
  const deviceIds = [...new Set(events.map((event) => event.device_id))];
  const devices = await createDatabase(env.DB).selectFrom("devices").select(["device_id", "user_id", "signing_key"])
    .where("device_id", "in", deviceIds).execute();
  const byId = new Map(devices.map((device) => [device.device_id, device]));
  const keys = new Map<string, CryptoKey>();
  for (const event of events) {
    const receipt = event.acceptance_receipt!;
    const device = byId.get(event.device_id);
    if (!device || device.user_id !== event.sender || event.room_id !== roomId
      || receipt.seq !== event.seq || !(await verifyAcceptanceReceipt(env, event, receipt))) {
      throw new HttpError(400, "Repaired event receipt is invalid", "invalid_repair_receipt");
    }
    let key = keys.get(event.device_id);
    if (!key) {
      try { key = await crypto.subtle.importKey("jwk", JSON.parse(device.signing_key) as JsonWebKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]); }
      catch { throw new HttpError(400, "Repaired event device key is invalid", "invalid_repair_signature"); }
      keys.set(event.device_id, key);
    }
    let valid = false;
    try {
      const { signature: _, ...unsigned } = event;
      valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromB64url(event.signature), canonicalEventBytes(unsigned));
    } catch { /* invalid base64 or signature */ }
    if (!valid) throw new HttpError(400, "Repaired event signature is invalid", "invalid_repair_signature");
  }
}

export async function uploadRepairEvents(request: Request, env: Env, auth: AuthContext, roomId: RoomId): Promise<Response> {
  requireUser(auth);
  requireRepairReceipts(env);
  if (!(await memberRole(env, roomId, auth.userId))) throw new HttpError(404, "Room not found", "not_found");
  const body = await readJson(request, 4_500_000);
  const token = stringField(body, "token", 128); const generation = Number(body.generation);
  if (!Number.isSafeInteger(generation) || generation < 1) throw new HttpError(400, "Invalid repair generation", "invalid_repair_generation");
  const events = parseRepairEvents(body.events, roomId, env);
  await verifyRepairEvents(env, roomId, events);
  const db = createDatabase(env.DB);
  const seqs = events.map((event) => event.seq); const ids = events.map((event) => event.event_id);
  const [bySeq, byEventId] = await Promise.all([
    db.selectFrom("room_events").select(["event_id", "seq"]).where("room_id", "=", roomId).where("seq", "in", seqs).execute(),
    db.selectFrom("room_events").select(["event_id", "seq"]).where("event_id", "in", ids).execute(),
  ]);
  const existing = [...bySeq, ...byEventId];
  const existingPairs = new Set(existing.map((row) => `${row.seq}\0${row.event_id}`));
  for (const event of events) {
    if (existing.some((row) => (row.seq === event.seq || row.event_id === event.event_id) && (row.seq !== event.seq || row.event_id !== event.event_id))) {
      throw new HttpError(409, "Repaired event conflicts with D1 history", "repair_event_conflict");
    }
  }
  const tokenHash = await sha256(token); const room = env.ROOMS.getByName(roomId);
  let result: Awaited<ReturnType<typeof room.repairEvents>>;
  try { result = await room.repairEvents(tokenHash, auth.deviceId, generation, events, Date.now()); }
  catch { throw new HttpError(409, "Repair lease is missing, stale, or conflicts with retained history", "invalid_repair_lease"); }
  const originalAttachmentReferences = events.flatMap((event) => eventAttachmentReferences(event)
    .filter((reference) => !reference.sourceAttachmentId).map((reference) => ({ event, attachmentId: reference.attachmentId })));
  await batch(env.DB, [
    ...events.map((event) => db.insertInto("room_events").values({
      event_id: event.event_id, room_id: event.room_id, seq: event.seq, sender: event.sender, device_id: event.device_id,
      event_type: event.type, event_json: JSON.stringify(event), created_at: event.created_at, accepted_at: event.acceptance_receipt?.accepted_at ?? null,
    }).onConflict((conflict) => conflict.column("event_id").doNothing())),
    ...originalAttachmentReferences.map(({ event, attachmentId }) => db.updateTable("attachments").set({
      committed_event_id: event.event_id, committed_seq: event.seq,
      committed_at: event.acceptance_receipt?.accepted_at ?? event.created_at,
    }).where("attachment_id", "=", attachmentId).where("room_id", "=", roomId).where((eb) => eb.or([
      eb("committed_event_id", "is", null), eb("committed_event_id", "=", event.event_id),
    ]))),
  ]);

  const d1Missing = await d1MissingSequences(env, roomId, result.start_seq, result.end_seq);
  const remaining = [...new Set([...result.missing_sequences, ...d1Missing])].sort((a, b) => a - b);
  if (!remaining.length) await Promise.all([
    room.releaseRepairLease(tokenHash, auth.deviceId),
    db.deleteFrom("history_repair_jobs").where("room_id", "=", roomId)
      .where("start_seq", ">=", result.start_seq).where("end_seq", "<=", result.end_seq).execute(),
  ]);
  return json({
    restored_do_events: result.inserted,
    restored_d1_events: events.filter((event) => !existingPairs.has(`${event.seq}\0${event.event_id}`)).length,
    complete: remaining.length === 0,
    missing_sequences: remaining,
  });
}
