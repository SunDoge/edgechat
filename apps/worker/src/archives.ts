import { type Env, type AuthContext } from "./env";
import { type RoomId } from "@edgechat/protocol";
import { requireArchiveCompaction } from "./protocol";
import { memberRole, directRequestState } from "./room-access";
import { HttpError, json, randomId, sha256, fromB64url, b64url } from "./http";
import { requestContentSha256, exactLengthUploadStream, isFixedLengthMismatch } from "./upload-stream";
import { MAX_SEGMENT, ARCHIVE_V3_HEADER_BYTES, ARCHIVE_REPAIR_LEASE_MS } from "./limits";
import { createDatabase } from "./database";
import { archiveEnvelopePrefix, validateArchiveV3Envelope } from "./archive-envelope";
import { stageIdempotentR2Write, finalizePendingR2Cleanup, type PendingR2Write, pendingR2WriteMatches } from "./storage-ledger";
import { type ObjectStoreObject, objectStore, ObjectStoreChecksumMismatchError } from "./object-store";
import { batch } from "@sundoge/kysely-d1";
import { sql } from "kysely";
import { bestEffortRepairNotification } from "./attachments";

export async function uploadSegment(request: Request, env: Env, auth: AuthContext, roomId: RoomId): Promise<Response> {
  requireArchiveCompaction(env);
  if ((await memberRole(env, roomId, auth.userId)) !== "owner") throw new HttpError(403, "Only the room owner may compact history", "forbidden");
  const requestState = await directRequestState(env, roomId);
  if (requestState && requestState.status !== "accepted") throw new HttpError(409, "Archiving requires an accepted message request", "message_request_archive_blocked");
  const start = Number(request.headers.get("x-start-seq"));
  const end = Number(request.headers.get("x-end-seq"));
  const declaredSize = Number(request.headers.get("content-length"));
  const suppliedDigest = requestContentSha256(request, "invalid_archive_digest");
  const id = request.headers.get("x-segment-id") ?? "";
  const leaseToken = request.headers.get("x-compaction-token") ?? "";
  if (!request.body || !Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || !Number.isSafeInteger(declaredSize) || declaredSize < 1 || declaredSize > MAX_SEGMENT || !/^[A-Za-z0-9_-]{16,64}$/.test(id) || !/^[A-Za-z0-9_-]{16,128}$/.test(leaseToken)) throw new HttpError(400, "Invalid archive segment", "invalid_segment");
  if (!suppliedDigest) throw new HttpError(400, "Ciphertext SHA-256 required for archive uploads", "archive_digest_required");
  if (declaredSize < ARCHIVE_V3_HEADER_BYTES) {
    await request.body.cancel().catch(() => undefined);
    throw new HttpError(400, "Invalid archive segment v3 envelope", "invalid_segment_envelope");
  }
  const db = createDatabase(env.DB);
  const existing = await db.selectFrom("archive_segments").select(["segment_id", "start_seq", "end_seq", "byte_size", "ciphertext_sha256"]).where("segment_id", "=", id).where("room_id", "=", roomId).executeTakeFirst();
  if (existing) {
    if (existing.start_seq !== start || existing.end_seq !== end || existing.byte_size !== declaredSize
      || existing.ciphertext_sha256 !== suppliedDigest.text) {
      throw new HttpError(409, "Segment ID was already used for different ciphertext", "segment_conflict");
    }
    await env.ROOMS.getByName(roomId).pruneArchivedRange(existing.start_seq, existing.end_seq);
    await env.ROOMS.getByName(roomId).releaseCompactionLease(leaseToken, auth.deviceId);
    return json(existing);
  }
  if (!(await env.ROOMS.getByName(roomId).validateCompactionLease(leaseToken, auth.deviceId, id, start, end, Date.now()))) throw new HttpError(409, "Compaction lease is missing or expired", "invalid_compaction_lease");
  const room = await db.selectFrom("rooms").select(["current_seq", "retention_floor_seq"]).where("room_id", "=", roomId).executeTakeFirst();
  if (!room || start <= room.retention_floor_seq || end > room.current_seq) throw new HttpError(409, "Segment is outside the durable room history", "invalid_segment_range");
  const overlap = await db.selectFrom("archive_segments").select("segment_id").where("room_id", "=", roomId).where("start_seq", "<=", end).where("end_seq", ">=", start).executeTakeFirst();
  if (overlap) throw new HttpError(409, "Segment overlaps archived history", "segment_overlap");
  const activeDevices = await db.selectFrom("room_devices as rd").innerJoin("devices as d", "d.device_id", "rd.device_id")
    .select("rd.device_id").where("rd.room_id", "=", roomId).where("rd.removed_at", "is", null).where("d.revoked_at", "is", null).limit(1_001).execute();
  if (activeDevices.length > 1_000) throw new HttpError(409, "Room has too many devices to archive", "archive_device_limit");
  const owner = await db.selectFrom("rooms").select("created_by").where("room_id", "=", roomId).executeTakeFirstOrThrow();
  const prefix = await archiveEnvelopePrefix(request.body, declaredSize);
  try { validateArchiveV3Envelope(prefix.bytes, declaredSize, start, end, auth.deviceId, new Set(activeDevices.map((device) => device.device_id))); }
  catch (error) { await prefix.body.cancel().catch(() => undefined); throw error; }
  const objectKey = `rooms/${encodeURIComponent(roomId)}/segments/${String(start).padStart(12, "0")}-${id}.bin`;
  const pending = { object_key: objectKey, owner_user_id: owner.created_by, kind: "archive" as const, expected_bytes: declaredSize, room_id: roomId, content_sha256: suppliedDigest.text };
  let reservationCreated: boolean;
  try { reservationCreated = await stageIdempotentR2Write(env, pending); }
  catch (error) { await prefix.body.cancel().catch(() => undefined); throw error; }
  let releaseReservation = false;
  const createdAt = Date.now();
  const matchesCommitted = (row: { start_seq: number; end_seq: number; byte_size: number; ciphertext_sha256: string | null }): boolean => (
    row.start_seq === start && row.end_seq === end && row.byte_size === declaredSize && row.ciphertext_sha256 === suppliedDigest.text
  );
  const matchesStored = (object: ObjectStoreObject): boolean => object.size === declaredSize
    && object.metadata.room_id === roomId && object.metadata.segment_id === id
    && object.metadata.start === String(start) && object.metadata.end === String(end)
    && object.metadata.sha256 === suppliedDigest.text;
  try {
    let stored: ObjectStoreObject | null = null;
    // A matching pre-existing write intent means an earlier conditional PUT
    // may have landed before its response or D1 commit was lost. Probe that
    // exact key first so a multi-megabyte ciphertext is not retransmitted.
    // First attempts still go directly to one PUT without a discovery HEAD.
    if (!reservationCreated) {
      try { stored = await objectStore(env).head(objectKey); }
      catch (error) { await prefix.body.cancel(error).catch(() => undefined); throw error; }
      if (stored && !matchesStored(stored)) {
        await prefix.body.cancel("archive segment conflict").catch(() => undefined);
        throw new HttpError(409, "Segment ID is already in use", "segment_conflict");
      }
      if (stored) await prefix.body.cancel("archive segment already uploaded").catch(() => undefined);
    }
    if (!stored) {
      const limited = exactLengthUploadStream(prefix.body, declaredSize);
      try {
        stored = (await Promise.all([
          objectStore(env).put(objectKey, limited.body, { ifAbsent: true, expectedSize: declaredSize, checksumSha256: suppliedDigest.bytes, contentType: "application/octet-stream", metadata: { room_id: roomId, segment_id: id, start: String(start), end: String(end), sha256: suppliedDigest.text } }),
          limited.completed,
        ]))[0];
      } catch (error) {
        if (error instanceof ObjectStoreChecksumMismatchError) { releaseReservation = true; throw new HttpError(400, "Archive ciphertext digest mismatch", "invalid_archive_digest"); }
        if (isFixedLengthMismatch(error)) { releaseReservation = true; throw new HttpError(400, "Archive segment length mismatch", "invalid_segment_length"); }
        throw error;
      }
      if (!stored || !matchesStored(stored)) {
        if (stored) throw new HttpError(400, "Archive segment length or digest mismatch", "invalid_archive_digest");
        const recovered = await objectStore(env).head(objectKey);
        if (!recovered || !matchesStored(recovered)) {
          releaseReservation = true;
          throw new HttpError(409, "Segment ID is already in use", "segment_conflict");
        }
      }
    }
    const liveClaim = await db.selectFrom("pending_r2_writes").select(["object_key", "owner_user_id", "kind", "expected_bytes", "room_id", "content_sha256", "cancelled_at"])
      .where("object_key", "=", objectKey).executeTakeFirst();
    if (!liveClaim) {
      const landed = await db.selectFrom("archive_segments").select(["start_seq", "end_seq", "byte_size", "ciphertext_sha256"])
        .where("segment_id", "=", id).where("room_id", "=", roomId).executeTakeFirst();
      if (landed && matchesCommitted(landed)) {
        await env.ROOMS.getByName(roomId).pruneArchivedRange(start, end);
        await env.ROOMS.getByName(roomId).releaseCompactionLease(leaseToken, auth.deviceId);
        return json({ segment_id: id, start_seq: start, end_seq: end, byte_size: declaredSize });
      }
      await objectStore(env).delete(objectKey);
      throw new HttpError(409, "Archive upload was cancelled", "archive_upload_cancelled");
    }
    if (liveClaim.cancelled_at !== null) {
      await objectStore(env).delete(objectKey);
      await finalizePendingR2Cleanup(env, [liveClaim as PendingR2Write]);
      throw new HttpError(409, "Archive upload was cancelled", "archive_upload_cancelled");
    }
    // A streamed object-store upload can outlive its lease. Revalidate at the
    // commit boundary so a released or expired lease cannot make a late object
    // authoritative. This is a DO check, not an R2/S3 read.
    if (!(await env.ROOMS.getByName(roomId).validateCompactionLease(leaseToken, auth.deviceId, id, start, end, Date.now()))) {
      await db.updateTable("pending_r2_writes").set({ cancelled_at: Date.now() }).where("object_key", "=", objectKey).execute();
      await objectStore(env).delete(objectKey);
      await finalizePendingR2Cleanup(env, [liveClaim as PendingR2Write]);
      throw new HttpError(409, "Compaction lease expired while uploading", "invalid_compaction_lease");
    }
    await batch(env.DB, [
      db.insertInto("archive_segments")
        .columns(["segment_id", "room_id", "start_seq", "end_seq", "object_key", "byte_size", "ciphertext_sha256", "created_at"])
        .expression((eb) => eb.selectFrom("pending_r2_writes").select([
          eb.val(id).as("segment_id"), eb.val(roomId).as("room_id"), eb.val(start).as("start_seq"), eb.val(end).as("end_seq"),
          eb.val(objectKey).as("object_key"), eb.val(declaredSize).as("byte_size"), eb.val(suppliedDigest.text).as("ciphertext_sha256"), eb.val(createdAt).as("created_at"),
        ]).where("object_key", "=", objectKey).where("owner_user_id", "=", owner.created_by).where("kind", "=", "archive")
          .where("room_id", "=", roomId).where("content_sha256", "=", suppliedDigest.text).where("expected_bytes", "=", declaredSize)
          .where("cancelled_at", "is", null))
        .onConflict((conflict) => conflict.column("segment_id").doNothing()),
      db.deleteFrom("pending_r2_writes").where("object_key", "=", objectKey).where("cancelled_at", "is", null),
    ]);
    const committed = await db.selectFrom("archive_segments").select(["start_seq", "end_seq", "byte_size", "ciphertext_sha256"])
      .where("segment_id", "=", id).where("room_id", "=", roomId).executeTakeFirst();
    if (!committed || !matchesCommitted(committed)) throw new HttpError(409, "Segment ID is already in use", "segment_conflict");
  } catch (error) {
    if (reservationCreated && releaseReservation) await finalizePendingR2Cleanup(env, [pending]);
    throw error;
  }
  await env.ROOMS.getByName(roomId).pruneArchivedRange(start, end);
  await env.ROOMS.getByName(roomId).releaseCompactionLease(leaseToken, auth.deviceId);
  return json({ segment_id: id, start_seq: start, end_seq: end, byte_size: declaredSize }, 201);
}

export async function cancelArchiveSegmentUpload(request: Request, env: Env, auth: AuthContext, roomId: RoomId, segmentId: string): Promise<Response> {
  requireArchiveCompaction(env);
  if ((await memberRole(env, roomId, auth.userId)) !== "owner") throw new HttpError(403, "Only the room owner may cancel compaction", "forbidden");
  const start = Number(request.headers.get("x-start-seq"));
  const end = Number(request.headers.get("x-end-seq"));
  const declaredSize = Number(request.headers.get("x-ciphertext-bytes"));
  const suppliedDigest = requestContentSha256(request, "invalid_archive_digest");
  const leaseToken = request.headers.get("x-compaction-token") ?? "";
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start
    || !Number.isSafeInteger(declaredSize) || declaredSize < 1 || declaredSize > MAX_SEGMENT
    || !suppliedDigest || !/^[A-Za-z0-9_-]{16,128}$/.test(leaseToken)) {
    throw new HttpError(400, "Invalid archive upload cancellation", "invalid_segment");
  }
  const db = createDatabase(env.DB);
  const committedState = async () => db.selectFrom("archive_segments").select(["start_seq", "end_seq", "byte_size", "ciphertext_sha256"])
    .where("segment_id", "=", segmentId).where("room_id", "=", roomId).executeTakeFirst();
  const matchesCommitted = (row: { start_seq: number; end_seq: number; byte_size: number; ciphertext_sha256: string | null }): boolean => (
    row.start_seq === start && row.end_seq === end && row.byte_size === declaredSize && row.ciphertext_sha256 === suppliedDigest.text
  );
  let committed = await committedState();
  if (committed) {
    if (!matchesCommitted(committed)) throw new HttpError(409, "Segment ID was committed for different ciphertext", "segment_conflict");
    return json({ segment_id: segmentId, state: "committed" });
  }
  const room = await db.selectFrom("rooms").select("created_by").where("room_id", "=", roomId).executeTakeFirstOrThrow();
  const objectKey = `rooms/${encodeURIComponent(roomId)}/segments/${String(start).padStart(12, "0")}-${segmentId}.bin`;
  const expectedPending: PendingR2Write = { object_key: objectKey, owner_user_id: room.created_by, kind: "archive", expected_bytes: declaredSize, room_id: roomId, content_sha256: suppliedDigest.text };
  const exactPending = () => db.selectFrom("pending_r2_writes").select(["object_key", "owner_user_id", "kind", "expected_bytes", "room_id", "content_sha256", "cancelled_at"])
    .where("object_key", "=", objectKey).where("owner_user_id", "=", room.created_by).where("kind", "=", "archive")
    .where("room_id", "=", roomId).where("expected_bytes", "=", declaredSize).where("content_sha256", "=", suppliedDigest.text).executeTakeFirst();
  const pendingForKey = await db.selectFrom("pending_r2_writes").select(["object_key", "owner_user_id", "kind", "expected_bytes", "room_id", "content_sha256", "cancelled_at"])
    .where("object_key", "=", objectKey).executeTakeFirst();
  if (pendingForKey && !pendingR2WriteMatches(pendingForKey as PendingR2Write, expectedPending)) {
    throw new HttpError(409, "Segment ID has a different pending ciphertext", "segment_conflict");
  }
  const pendingBeforeValidation = pendingForKey;
  const leaseValid = await env.ROOMS.getByName(roomId).validateCompactionLease(leaseToken, auth.deviceId, segmentId, start, end, Date.now());
  if (!leaseValid && !pendingBeforeValidation) {
    committed = await committedState();
    if (committed) {
      if (!matchesCommitted(committed)) throw new HttpError(409, "Segment ID was committed for different ciphertext", "segment_conflict");
      return json({ segment_id: segmentId, state: "committed" });
    }
    // D1 has neither a commit nor an exact write intent, so no object-store
    // lookup is needed. A late uploader revalidates its lease before commit and
    // exact-deletes its own object if it arrives after this response.
    return json({ segment_id: segmentId, state: "absent" });
  }
  const now = Date.now();
  await db.updateTable("pending_r2_writes").set({ cancelled_at: now })
    .where("object_key", "=", objectKey).where("owner_user_id", "=", room.created_by).where("kind", "=", "archive").where("room_id", "=", roomId)
    .where("expected_bytes", "=", declaredSize).where("content_sha256", "=", suppliedDigest.text).execute();
  const pending = await exactPending();
  if (!pending) {
    committed = await committedState();
    if (committed && matchesCommitted(committed)) return json({ segment_id: segmentId, state: "committed" });
    if (leaseValid) {
      await env.ROOMS.getByName(roomId).releaseCompactionLease(leaseToken, auth.deviceId);
    }
    return json({ segment_id: segmentId, state: "absent" });
  }
  await objectStore(env).delete(objectKey);
  await finalizePendingR2Cleanup(env, [pending as PendingR2Write]);
  await env.ROOMS.getByName(roomId).releaseCompactionLease(leaseToken, auth.deviceId);
  return json({ segment_id: segmentId, state: "abandoned" });
}

export async function acknowledgeArchiveSegmentRetention(env: Env, auth: AuthContext, segmentId: string): Promise<Response> {
  const db = createDatabase(env.DB);
  const segment = await db.selectFrom("archive_segments as s").innerJoin("rooms as r", "r.room_id", "s.room_id").innerJoin("room_members as rm", "rm.room_id", "s.room_id")
    .select(["s.segment_id", "s.room_id"]).where("s.segment_id", "=", segmentId)
    .whereRef("s.start_seq", ">", "r.retention_floor_seq")
    .where("rm.user_id", "=", auth.userId).where("rm.removed_at", "is", null).executeTakeFirst();
  if (!segment) throw new HttpError(404, "Archive segment not found", "not_found");
  await db.insertInto("archive_segment_retention_acks").values({ segment_id: segmentId, device_id: auth.deviceId, cached_at: Date.now() })
    .onConflict((conflict) => conflict.columns(["segment_id", "device_id"]).doUpdateSet({ cached_at: Date.now() })).execute();
  return json({ segment_id: segmentId, room_id: segment.room_id });
}

export async function finishArchiveRepairCleanup(env: Env, segmentId: string, roomId: RoomId, objectKey: string): Promise<boolean> {
  const db = createDatabase(env.DB);
  try { await objectStore(env).delete(objectKey); }
  catch (error) {
    await db.updateTable("archive_segment_repair_jobs").set({
      attempts: sql<number>`attempts + 1`, last_error: (error instanceof Error ? error.message : "corrupt archive deletion failed").slice(0, 500), updated_at: Date.now(),
    }).where("segment_id", "=", segmentId).where("cleanup_pending", "=", 1).execute();
    return false;
  }
  const cleared = await db.updateTable("archive_segment_repair_jobs").set({ cleanup_pending: 0, last_error: null, updated_at: Date.now() })
    .where("segment_id", "=", segmentId).where("cleanup_pending", "=", 1).returning("segment_id").executeTakeFirst();
  if (!cleared) return false;
  await bestEffortRepairNotification("archive", () => env.ROOMS.getByName(roomId).notifyArchiveRepairAvailable(segmentId));
  return true;
}

async function markArchiveRepairNeeded(env: Env, segmentId: string, roomId: RoomId, expectedGeneration: number, corruptObjectKey?: string): Promise<void> {
  const now = Date.now(); const inserted = await env.DB.prepare(`INSERT INTO archive_segment_repair_jobs
      (segment_id, detected_at, updated_at, lease_device_id, lease_token_hash, lease_expires_at, attempts, last_error, cleanup_pending)
    SELECT segment_id, ?2, ?2, NULL, NULL, NULL, 0, NULL, ?4 FROM archive_segments
    WHERE segment_id = ?1 AND repair_generation = ?3
    ON CONFLICT(segment_id) DO NOTHING RETURNING segment_id`)
    .bind(segmentId, now, expectedGeneration, corruptObjectKey ? 1 : 0).first<{ segment_id: string }>();
  if (!inserted) return;
  if (corruptObjectKey) await finishArchiveRepairCleanup(env, segmentId, roomId, corruptObjectKey);
  else await bestEffortRepairNotification("archive", () => env.ROOMS.getByName(roomId).notifyArchiveRepairAvailable(segmentId));
}

function archiveRepairAccess(db: ReturnType<typeof createDatabase>, auth: AuthContext, segmentId: string) {
  return db.selectFrom("archive_segment_repair_jobs as job")
    .innerJoin("archive_segments as s", "s.segment_id", "job.segment_id")
    .innerJoin("rooms as r", "r.room_id", "s.room_id")
    .innerJoin("archive_segment_retention_acks as ack", (join) => join.onRef("ack.segment_id", "=", "s.segment_id").on("ack.device_id", "=", auth.deviceId))
    .innerJoin("room_members as rm", "rm.room_id", "s.room_id")
    .select(["s.segment_id", "s.room_id", "s.start_seq", "s.end_seq", "s.object_key", "s.byte_size", "s.ciphertext_sha256", "job.lease_device_id", "job.lease_token_hash", "job.lease_expires_at"])
    .where("s.segment_id", "=", segmentId).whereRef("s.start_seq", ">", "r.retention_floor_seq").where("job.cleanup_pending", "=", 0)
    .where("rm.user_id", "=", auth.userId).where("rm.removed_at", "is", null);
}

export async function archiveRepairJobs(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const cursor = new URL(request.url).searchParams.get("cursor");
  if (cursor !== null && !/^[A-Za-z0-9_-]{16,64}$/.test(cursor)) throw new HttpError(400, "Invalid repair cursor", "invalid_cursor");
  const db = createDatabase(env.DB); const now = Date.now();
  let query = db.selectFrom("archive_segment_repair_jobs as job")
    .innerJoin("archive_segments as s", "s.segment_id", "job.segment_id")
    .innerJoin("rooms as r", "r.room_id", "s.room_id")
    .innerJoin("archive_segment_retention_acks as ack", (join) => join.onRef("ack.segment_id", "=", "s.segment_id").on("ack.device_id", "=", auth.deviceId))
    .innerJoin("room_members as rm", "rm.room_id", "s.room_id")
    .select(["s.segment_id", "s.room_id", "s.byte_size", "s.ciphertext_sha256", "job.detected_at"])
    .where("s.ciphertext_sha256", "is not", null).whereRef("s.start_seq", ">", "r.retention_floor_seq").where("job.cleanup_pending", "=", 0)
    .where("rm.user_id", "=", auth.userId).where("rm.removed_at", "is", null)
    .where((eb) => eb.or([eb("job.lease_expires_at", "is", null), eb("job.lease_expires_at", "<=", now), eb("job.lease_device_id", "=", auth.deviceId)]))
    .orderBy("s.segment_id").limit(101);
  if (cursor) query = query.where("s.segment_id", ">", cursor);
  const rows = await query.execute(); const more = rows.length > 100; const page = more ? rows.slice(0, 100) : rows;
  return json({ jobs: page, next_cursor: more ? page.at(-1)?.segment_id ?? null : null });
}

export async function acquireArchiveRepairLease(env: Env, auth: AuthContext, segmentId: string): Promise<Response> {
  const db = createDatabase(env.DB); const accessible = await archiveRepairAccess(db, auth, segmentId).executeTakeFirst();
  if (!accessible) throw new HttpError(404, "Repairable archive segment not found", "not_found");
  if (!accessible.ciphertext_sha256) throw new HttpError(409, "Legacy archive segment has no verifiable digest", "archive_repair_unverified");
  const now = Date.now(); const token = randomId(32); const tokenHash = await sha256(token); const expiresAt = now + ARCHIVE_REPAIR_LEASE_MS;
  const result = await db.updateTable("archive_segment_repair_jobs").set({ lease_device_id: auth.deviceId, lease_token_hash: tokenHash, lease_expires_at: expiresAt, updated_at: now })
    .where("segment_id", "=", segmentId).where((eb) => eb.or([eb("lease_expires_at", "is", null), eb("lease_expires_at", "<=", now), eb("lease_device_id", "=", auth.deviceId)]))
    .returning("segment_id").executeTakeFirst();
  if (!result) throw new HttpError(409, "Another device is repairing this archive segment", "repair_busy", { "retry-after": "30" });
  return json({ segment_id: segmentId, room_id: accessible.room_id, token, byte_size: accessible.byte_size, ciphertext_sha256: accessible.ciphertext_sha256, expires_at: expiresAt }, 201);
}

export async function releaseArchiveRepairLease(request: Request, env: Env, auth: AuthContext, segmentId: string): Promise<Response> {
  const token = request.headers.get("x-repair-token"); const outcome = request.headers.get("x-repair-outcome");
  if (!token || token.length > 128) throw new HttpError(400, "Repair token required", "invalid_repair_lease");
  if (outcome !== null && outcome !== "local_missing" && outcome !== "local_invalid") throw new HttpError(400, "Invalid repair outcome", "invalid_repair_outcome");
  const db = createDatabase(env.DB);
  const released = await db.updateTable("archive_segment_repair_jobs").set({ lease_device_id: null, lease_token_hash: null, lease_expires_at: null, updated_at: Date.now() })
    .where("segment_id", "=", segmentId).where("lease_device_id", "=", auth.deviceId).where("lease_token_hash", "=", await sha256(token)).returning("segment_id").executeTakeFirst();
  if (released && outcome) await db.deleteFrom("archive_segment_retention_acks").where("segment_id", "=", segmentId).where("device_id", "=", auth.deviceId).execute();
  return new Response(null, { status: 204 });
}

export async function uploadArchiveRepair(request: Request, env: Env, auth: AuthContext, segmentId: string): Promise<Response> {
  const token = request.headers.get("x-repair-token"); const declaredSize = Number(request.headers.get("content-length"));
  if (!token || token.length > 128) throw new HttpError(400, "Repair token required", "invalid_repair_lease");
  if (!request.body || !Number.isSafeInteger(declaredSize) || declaredSize < 1 || declaredSize > MAX_SEGMENT) throw new HttpError(411, "Valid Content-Length required", "length_required");
  const db = createDatabase(env.DB); const tokenHash = await sha256(token); const row = await archiveRepairAccess(db, auth, segmentId).executeTakeFirst();
  if (!row || row.lease_device_id !== auth.deviceId || row.lease_token_hash !== tokenHash || !row.lease_expires_at || row.lease_expires_at <= Date.now()) throw new HttpError(409, "Archive repair lease is missing or stale", "invalid_repair_lease");
  if (!row.ciphertext_sha256) throw new HttpError(409, "Legacy archive segment has no verifiable digest", "archive_repair_unverified");
  if (declaredSize !== row.byte_size) throw new HttpError(400, "Archive segment length mismatch", "invalid_segment_length");
  const digest = fromB64url(row.ciphertext_sha256);
  if (digest.byteLength !== 32 || b64url(digest) !== row.ciphertext_sha256) throw new Error("Stored archive segment digest is invalid");
  try {
    let stored: ObjectStoreObject | null;
    try {
      stored = await objectStore(env).put(row.object_key, request.body, {
        ifAbsent: true, expectedSize: declaredSize, checksumSha256: digest, contentType: "application/octet-stream",
        metadata: { room_id: row.room_id, start: String(row.start_seq), end: String(row.end_seq), sha256: row.ciphertext_sha256 },
      });
    } catch (error) {
      if (error instanceof ObjectStoreChecksumMismatchError) throw new HttpError(400, "Archive ciphertext digest mismatch", "invalid_archive_digest");
      throw error;
    }
    if (stored && stored.size !== row.byte_size) {
      await objectStore(env).delete(row.object_key);
      throw new HttpError(400, "Archive segment length mismatch", "invalid_segment_length");
    }
    if (!stored) {
      const existing = await objectStore(env).head(row.object_key);
      if (!existing || existing.size !== row.byte_size || existing.metadata.sha256 !== row.ciphertext_sha256) throw new Error("Object-store archive key was recreated with conflicting bytes");
    }
    const completed = await env.DB.batch([
      env.DB.prepare(`UPDATE archive_segments SET repair_generation = repair_generation + 1
        WHERE segment_id = ?1 AND EXISTS (
          SELECT 1 FROM archive_segment_repair_jobs WHERE segment_id = ?1 AND lease_device_id = ?2 AND lease_token_hash = ?3 AND cleanup_pending = 0
        )`).bind(segmentId, auth.deviceId, tokenHash),
      env.DB.prepare(`DELETE FROM archive_segment_repair_jobs
        WHERE segment_id = ?1 AND lease_device_id = ?2 AND lease_token_hash = ?3 AND cleanup_pending = 0
          AND EXISTS (SELECT 1 FROM archive_segments WHERE segment_id = ?1)`).bind(segmentId, auth.deviceId, tokenHash),
    ]);
    const advanced = Number(completed[0].meta.changes ?? 0); const removed = Number(completed[1].meta.changes ?? 0);
    if (advanced !== removed) throw new Error("Archive repair generation and job completion diverged");
    if (advanced !== 1) {
      if (stored) await objectStore(env).delete(row.object_key);
      throw new HttpError(409, "Archive segment was collected while repair was in progress", "invalid_repair_lease");
    }
    return json({ segment_id: segmentId, restored: true });
  } catch (error) {
    await db.updateTable("archive_segment_repair_jobs").set({ attempts: sql<number>`attempts + 1`, last_error: (error instanceof Error ? error.message : "R2 archive repair failed").slice(0, 500), updated_at: Date.now() }).where("segment_id", "=", segmentId).execute();
    throw error;
  }
}

export async function downloadSegment(request: Request, env: Env, auth: AuthContext, roomId: RoomId, segmentId: string): Promise<Response> {
  if (!(await memberRole(env, roomId, auth.userId))) throw new HttpError(404, "Segment not found", "not_found");
  const db = createDatabase(env.DB);
  const row = await db.selectFrom("archive_segments as s").innerJoin("rooms as r", "r.room_id", "s.room_id")
    .leftJoin("archive_segment_repair_jobs as repair", "repair.segment_id", "s.segment_id")
    .select(["s.object_key", "s.byte_size", "s.ciphertext_sha256", "s.repair_generation", "s.start_seq", "r.retention_floor_seq", "r.created_by", "repair.segment_id as repair_segment_id"])
    .where("s.segment_id", "=", segmentId).where("s.room_id", "=", roomId).executeTakeFirst();
  if (!row) throw new HttpError(404, "Segment not found", "not_found");
  if (row.start_seq <= row.retention_floor_seq) throw new HttpError(410, "Archive segment was intentionally removed", "history_intentionally_deleted");
  if (row.repair_segment_id) {
    throw new HttpError(503, "Archive segment is awaiting device repair", row.ciphertext_sha256 ? "archive_repair_pending" : "archive_repair_unverified", { "retry-after": "30" });
  }
  const object = await objectStore(env).get(row.object_key, { rangeHeader: request.headers.get("range") ?? undefined });
  if (!object?.body) {
    await markArchiveRepairNeeded(env, segmentId, roomId, row.repair_generation);
    throw new HttpError(503, "Archive segment is temporarily unavailable and queued for device repair", row.ciphertext_sha256 ? "archive_repair_pending" : "archive_repair_unverified", { "retry-after": "30" });
  }
  if (object.size !== row.byte_size || (row.ciphertext_sha256 && object.metadata.sha256 !== row.ciphertext_sha256)) {
    await object.body.cancel().catch(() => undefined);
    await markArchiveRepairNeeded(env, segmentId, roomId, row.repair_generation, row.object_key);
    throw new HttpError(503, "Archive segment failed integrity metadata validation and is queued for device repair", "archive_repair_pending", { "retry-after": "30" });
  }
  const headers = new Headers({ "content-type": "application/octet-stream", "accept-ranges": "bytes", etag: object.entityTag });
  const range = object.range ?? null;
  if (range) headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`);
  headers.set("content-length", String(range?.length ?? object.size));
  return new Response(object.body, { status: range ? 206 : 200, headers });
}
