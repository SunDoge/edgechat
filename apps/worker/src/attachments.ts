import { createDatabase } from "./database";
import { type RoomId, isNamespacedRoomId, MAX_MESSAGE_ATTACHMENTS } from "@edgechat/protocol";
import { sql } from "kysely";
import { type Env, type AuthContext } from "./env";
import { memberRole, roomLeavePending, directRoomBlocked, directRequestState } from "./room-access";
import { HttpError, json, readJson, randomId, sha256, fromB64url, b64url } from "./http";
import { MAX_ATTACHMENT, ATTACHMENT_REPAIR_LEASE_MS } from "./limits";
import { requestContentSha256, exactLengthUploadStream, isFixedLengthMismatch } from "./upload-stream";
import { stageIdempotentR2Write, finalizePendingR2Cleanup, type PendingR2Write } from "./storage-ledger";
import { type ObjectStoreObject, objectStore, ObjectStoreChecksumMismatchError } from "./object-store";
import { batch } from "@sundoge/kysely-d1";
import { processPendingAttachmentDeletions } from "./attachment-cleanup";

export function attachmentRetentionRequirement(
  db: ReturnType<typeof createDatabase>, attachmentId: string, roomId: RoomId,
) {
  return db.insertInto("attachment_retention_requirements")
    .columns(["attachment_id", "room_id", "minimum_copies"])
    .expression((eb) => eb.selectFrom("rooms").select([
      eb.val(attachmentId).as("attachment_id"),
      "room_id",
      "retention_min_device_copies as minimum_copies",
    ]).where("room_id", "=", roomId)
      .where((inner) => inner.exists(inner.selectFrom("attachments").select("attachment_id")
        .where("attachment_id", "=", attachmentId))))
    .onConflict((conflict) => conflict.columns(["attachment_id", "room_id"])
      .doUpdateSet({ minimum_copies: sql<number>`excluded.minimum_copies` }));
}

export async function uploadAttachment(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const roomId = request.headers.get("x-room-id");
  if (!roomId || !isNamespacedRoomId(roomId) || !(await memberRole(env, roomId, auth.userId))) throw new HttpError(403, "Room membership required", "forbidden");
  if (await roomLeavePending(env, roomId, auth.userId)) throw new HttpError(409, "Room leave is pending", "room_leave_pending");
  if (await directRoomBlocked(env, roomId)) throw new HttpError(403, "Conversation is unavailable", "direct_unavailable");
  const requestState = await directRequestState(env, roomId);
  if (requestState && requestState.status !== "accepted") throw new HttpError(409, "Attachments require an accepted message request", "message_request_attachment_blocked");
  const declaredSize = Number(request.headers.get("content-length"));
  if (!request.body || !Number.isSafeInteger(declaredSize) || declaredSize < 1) throw new HttpError(411, "Content-Length required", "length_required");
  if (declaredSize > MAX_ATTACHMENT) throw new HttpError(413, "Encrypted attachment is too large", "attachment_too_large");
  const suppliedDigest = requestContentSha256(request);
  if (!suppliedDigest) throw new HttpError(400, "Ciphertext SHA-256 required for attachment uploads", "attachment_digest_required");
  const id = request.headers.get("x-attachment-id");
  if (!id || !/^[A-Za-z0-9_-]{32}$/.test(id)) throw new HttpError(400, "A 192-bit client attachment ID is required", "invalid_attachment_id");
  const key = `attachments/${id}`;
  const db = createDatabase(env.DB);
  const matchesUpload = (row: { room_id: string; uploader_user_id: string; ciphertext_bytes: number; ciphertext_sha256: string | null; source_deleted_at: number | null }): boolean => (
    row.room_id === roomId && row.uploader_user_id === auth.userId && row.ciphertext_bytes === declaredSize
      && row.ciphertext_sha256 === suppliedDigest.text && row.source_deleted_at === null
  );
  const existing = await db.selectFrom("attachments").select(["room_id", "uploader_user_id", "ciphertext_bytes", "ciphertext_sha256", "source_deleted_at"])
    .where("attachment_id", "=", id).executeTakeFirst();
  if (existing) {
    if (!matchesUpload(existing)) throw new HttpError(409, "Attachment ID is already in use", "attachment_id_conflict");
    return json({ attachment_id: id, ciphertext_bytes: declaredSize }, 200);
  }
  const pending = { object_key: key, owner_user_id: auth.userId, kind: "attachment" as const, expected_bytes: declaredSize, room_id: roomId, content_sha256: suppliedDigest.text };
  const reservationCreated = await stageIdempotentR2Write(env, pending);
  let releaseReservation = false;
  const createdAt = Date.now();
  try {
    let stored: ObjectStoreObject | null;
    if (!reservationCreated) {
      // A matching D1 intent means an earlier response may have been lost after
      // the object landed. Reconcile with one exact HEAD before paying for a
      // second streamed PUT plus its conflict HEAD. A missing object still
      // falls through to one PUT, and a first attempt never gains a HEAD.
      const recovered = await objectStore(env).head(key);
      if (recovered && (recovered.size !== declaredSize || recovered.metadata.room_id !== roomId
        || recovered.metadata.uploader_user_id !== auth.userId || recovered.metadata.sha256 !== suppliedDigest.text)) {
        await request.body.cancel().catch(() => undefined);
        throw new HttpError(409, "Attachment ID is already in use", "attachment_id_conflict");
      }
      stored = recovered;
      if (stored) await request.body.cancel().catch(() => undefined);
    } else stored = null;
    if (!stored) {
      const limited = exactLengthUploadStream(request.body, declaredSize);
      const put = objectStore(env).put(key, limited.body, {
        ifAbsent: true, expectedSize: declaredSize, checksumSha256: suppliedDigest.bytes, contentType: "application/octet-stream",
        metadata: { room_id: roomId, uploader_user_id: auth.userId, sha256: suppliedDigest.text },
      });
      try {
        stored = (await Promise.all([put, limited.completed]))[0];
      } catch (error) {
        if (error instanceof ObjectStoreChecksumMismatchError) { releaseReservation = true; throw new HttpError(400, "Attachment digest mismatch", "invalid_attachment_digest"); }
        if (isFixedLengthMismatch(error)) { releaseReservation = true; throw new HttpError(400, "Attachment length mismatch", "invalid_attachment_length"); }
        throw error;
      }
    }
    if (!stored || stored.size !== declaredSize) {
      if (stored) throw new HttpError(400, "Attachment length or digest mismatch", "invalid_attachment_digest");
      const recovered = await objectStore(env).head(key);
      if (!recovered || recovered.size !== declaredSize || recovered.metadata.room_id !== roomId
        || recovered.metadata.uploader_user_id !== auth.userId || recovered.metadata.sha256 !== suppliedDigest.text) {
        releaseReservation = true;
        throw new HttpError(409, "Attachment ID is already in use", "attachment_id_conflict");
      }
    }
    const liveClaim = await db.selectFrom("pending_r2_writes").select(["object_key", "owner_user_id", "kind", "expected_bytes", "room_id", "content_sha256", "cancelled_at"])
      .where("object_key", "=", key).executeTakeFirst();
    if (!liveClaim) {
      const landed = await db.selectFrom("attachments").select(["room_id", "uploader_user_id", "ciphertext_bytes", "ciphertext_sha256", "source_deleted_at"])
        .where("attachment_id", "=", id).executeTakeFirst();
      if (landed && matchesUpload(landed)) return json({ attachment_id: id, ciphertext_bytes: declaredSize }, 200);
      await objectStore(env).delete(key);
      throw new HttpError(409, "Attachment upload was cancelled", "attachment_upload_cancelled");
    }
    if (liveClaim.cancelled_at !== null) {
      await objectStore(env).delete(key);
      await finalizePendingR2Cleanup(env, [liveClaim as PendingR2Write]);
      throw new HttpError(409, "Attachment upload was cancelled", "attachment_upload_cancelled");
    }
    await batch(env.DB, [
      db.insertInto("attachments")
        .columns(["attachment_id", "room_id", "uploader_user_id", "object_key", "ciphertext_bytes", "ciphertext_sha256", "created_at", "committed_event_id", "committed_at", "source_deleted_at"])
        .expression((eb) => eb.selectFrom("pending_r2_writes").select([
          eb.val(id).as("attachment_id"), eb.val(roomId).as("room_id"), eb.val(auth.userId).as("uploader_user_id"),
          eb.val(key).as("object_key"), eb.val(declaredSize).as("ciphertext_bytes"), eb.val(suppliedDigest.text).as("ciphertext_sha256"),
          eb.val(createdAt).as("created_at"), eb.val(null).as("committed_event_id"), eb.val(null).as("committed_at"), eb.val(null).as("source_deleted_at"),
        ]).where("object_key", "=", key).where("owner_user_id", "=", auth.userId).where("kind", "=", "attachment")
          .where("room_id", "=", roomId).where("content_sha256", "=", suppliedDigest.text).where("expected_bytes", "=", declaredSize)
          .where("cancelled_at", "is", null))
        .onConflict((conflict) => conflict.column("attachment_id").doNothing()),
      attachmentRetentionRequirement(db, id, roomId),
      db.deleteFrom("pending_r2_writes").where("object_key", "=", key).where("cancelled_at", "is", null),
    ]);
    const committed = await db.selectFrom("attachments").select(["room_id", "uploader_user_id", "ciphertext_bytes", "ciphertext_sha256", "source_deleted_at"])
      .where("attachment_id", "=", id).executeTakeFirst();
    if (!committed || !matchesUpload(committed)) throw new HttpError(409, "Attachment ID is already in use", "attachment_id_conflict");
  } catch (error) {
    // Provider/transport errors are ambiguous: retain the exact intent so a
    // retry or cancellation can reconcile the known key. Only checksum,
    // length, or verified-key conflicts prove this reservation can roll back.
    if (reservationCreated && releaseReservation) await finalizePendingR2Cleanup(env, [pending]);
    throw error;
  }
  return json({ attachment_id: id, ciphertext_bytes: declaredSize }, 201);
}

export async function abandonAttachments(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const body = await readJson(request, 2_048);
  const ids = Array.isArray(body.attachment_ids) ? body.attachment_ids : [];
  if (!ids.length || ids.length > MAX_MESSAGE_ATTACHMENTS || ids.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) || new Set(ids).size !== ids.length) {
    throw new HttpError(400, "Invalid attachment IDs", "invalid_attachment");
  }
  const db = createDatabase(env.DB);
  const requestedIds = ids as string[];
  const requestedKeys = requestedIds.map((id) => `attachments/${id}`);
  const now = Date.now();
  await db.updateTable("pending_r2_writes").set({ cancelled_at: now })
    .where("object_key", "in", requestedKeys).where("owner_user_id", "=", auth.userId).where("kind", "=", "attachment").execute();
  const rows = await db.selectFrom("attachments").select(["attachment_id", "object_key", "ciphertext_bytes"])
    .where("attachment_id", "in", requestedIds).where("uploader_user_id", "=", auth.userId).where("committed_event_id", "is", null).execute();
  const pendingRows = await db.selectFrom("pending_r2_writes").select(["object_key", "owner_user_id", "kind", "expected_bytes", "room_id", "content_sha256", "cancelled_at"])
    .where("object_key", "in", requestedKeys).where("owner_user_id", "=", auth.userId).where("kind", "=", "attachment").where("cancelled_at", "is not", null).execute();
  const objectKeys = [...new Set([...rows.map((row) => row.object_key), ...pendingRows.map((row) => row.object_key)])];
  if (!objectKeys.length) return json({ abandoned: 0 });
  await objectStore(env).delete(objectKeys);
  if (rows.length) {
    await batch(env.DB, rows.flatMap((row) => [
      db.updateTable("user_storage_usage").set({ attachment_bytes: sql<number>`max(0, attachment_bytes - ${row.ciphertext_bytes})`, attachment_objects: sql<number>`max(0, attachment_objects - 1)`, updated_at: now })
        .where("user_id", "=", auth.userId).where(sql<boolean>`EXISTS (SELECT 1 FROM attachments WHERE attachment_id = ${row.attachment_id} AND committed_event_id IS NULL)`),
      db.deleteFrom("attachments").where("attachment_id", "=", row.attachment_id).where("uploader_user_id", "=", auth.userId).where("committed_event_id", "is", null),
    ]));
  }
  await finalizePendingR2Cleanup(env, pendingRows as PendingR2Write[]);
  const abandonedIds = new Set(rows.map((row) => row.attachment_id));
  for (const row of pendingRows) abandonedIds.add(row.object_key.slice("attachments/".length));
  return json({ abandoned: abandonedIds.size });
}

export async function acknowledgeAttachmentRetention(env: Env, auth: AuthContext, id: string): Promise<Response> {
  const db = createDatabase(env.DB);
  const original = await db.selectFrom("attachments as a")
    .innerJoin("room_members as rm", "rm.room_id", "a.room_id")
    .select("a.attachment_id")
    .where("a.attachment_id", "=", id).where("rm.user_id", "=", auth.userId).where("rm.removed_at", "is", null).executeTakeFirst();
  const attachment = original ?? await db.selectFrom("attachment_grants as g")
    .innerJoin("room_members as rm", "rm.room_id", "g.room_id")
    .select("g.source_attachment_id as attachment_id")
    .where("g.grant_id", "=", id).where("rm.user_id", "=", auth.userId).where("rm.removed_at", "is", null).executeTakeFirst();
  if (!attachment) throw new HttpError(404, "Attachment not found", "not_found");
  await db.insertInto("attachment_retention_acks").values({ attachment_id: attachment.attachment_id, device_id: auth.deviceId, cached_at: Date.now() })
    .onConflict((conflict) => conflict.columns(["attachment_id", "device_id"]).doUpdateSet({ cached_at: Date.now() })).execute();
  return json({ attachment_id: attachment.attachment_id });
}

async function notifyAttachmentRepairAvailable(env: Env, attachmentId: string): Promise<void> {
  const db = createDatabase(env.DB);
  const [source, grants] = await Promise.all([
    db.selectFrom("attachments").select("room_id").where("attachment_id", "=", attachmentId).executeTakeFirst(),
    db.selectFrom("attachment_grants").select("room_id").distinct().where("source_attachment_id", "=", attachmentId).limit(19).execute(),
  ]);
  const rooms = Array.from(new Set([source?.room_id, ...grants.map((grant) => grant.room_id)].filter((room): room is RoomId => Boolean(room)))).slice(0, 20);
  await Promise.all(rooms.map((roomId) => env.ROOMS.getByName(roomId).notifyAttachmentRepairAvailable(attachmentId)));
}

export async function bestEffortRepairNotification(kind: "attachment" | "archive", notify: () => Promise<void>): Promise<void> {
  try { await notify(); }
  catch {
    // The D1 job is the durable source of truth and is polled after every sync.
    // A socket hint must not turn successful object cleanup into a failed job.
    console.error(JSON.stringify({ message: "repair availability notification failed", kind }));
  }
}

export async function finishAttachmentRepairCleanup(env: Env, attachmentId: string, objectKey: string): Promise<boolean> {
  const db = createDatabase(env.DB);
  try { await objectStore(env).delete(objectKey); }
  catch (error) {
    await db.updateTable("attachment_repair_jobs").set({
      attempts: sql<number>`attempts + 1`, last_error: (error instanceof Error ? error.message : "corrupt attachment deletion failed").slice(0, 500), updated_at: Date.now(),
    }).where("attachment_id", "=", attachmentId).where("cleanup_pending", "=", 1).execute();
    return false;
  }
  const cleared = await db.updateTable("attachment_repair_jobs").set({ cleanup_pending: 0, last_error: null, updated_at: Date.now() })
    .where("attachment_id", "=", attachmentId).where("cleanup_pending", "=", 1).returning("attachment_id").executeTakeFirst();
  if (!cleared) return false;
  await bestEffortRepairNotification("attachment", () => notifyAttachmentRepairAvailable(env, attachmentId));
  return true;
}

async function markAttachmentRepairNeeded(env: Env, attachmentId: string, expectedGeneration: number, corruptObjectKey?: string): Promise<void> {
  const now = Date.now();
  const inserted = await env.DB.prepare(`INSERT INTO attachment_repair_jobs
      (attachment_id, detected_at, updated_at, lease_device_id, lease_token_hash, lease_expires_at, attempts, last_error, cleanup_pending)
    SELECT attachment_id, ?2, ?2, NULL, NULL, NULL, 0, NULL, ?4 FROM attachments
    WHERE attachment_id = ?1 AND repair_generation = ?3
    ON CONFLICT(attachment_id) DO NOTHING RETURNING attachment_id`)
    .bind(attachmentId, now, expectedGeneration, corruptObjectKey ? 1 : 0).first<{ attachment_id: string }>();
  if (!inserted) return;
  if (corruptObjectKey) await finishAttachmentRepairCleanup(env, attachmentId, corruptObjectKey);
  else await bestEffortRepairNotification("attachment", () => notifyAttachmentRepairAvailable(env, attachmentId));
}

function attachmentRepairAccess(db: ReturnType<typeof createDatabase>, auth: AuthContext, attachmentId: string) {
  return db.selectFrom("attachment_repair_jobs as job")
    .innerJoin("attachments as a", "a.attachment_id", "job.attachment_id")
    .innerJoin("attachment_retention_acks as ack", (join) => join.onRef("ack.attachment_id", "=", "a.attachment_id").on("ack.device_id", "=", auth.deviceId))
    .select(["a.attachment_id", "a.object_key", "a.ciphertext_bytes", "a.ciphertext_sha256", "a.room_id", "job.lease_device_id", "job.lease_token_hash", "job.lease_expires_at"])
    .where("a.attachment_id", "=", attachmentId).where("a.source_deleted_at", "is", null).where("job.cleanup_pending", "=", 0)
    .where((eb) => eb.or([
      eb.exists(eb.selectFrom("room_members as source_rm").select("source_rm.room_id")
        .whereRef("source_rm.room_id", "=", "a.room_id").where("source_rm.user_id", "=", auth.userId).where("source_rm.removed_at", "is", null)),
      eb.exists(eb.selectFrom("attachment_grants as grant")
        .innerJoin("room_members as grant_rm", "grant_rm.room_id", "grant.room_id").select("grant.grant_id")
        .whereRef("grant.source_attachment_id", "=", "a.attachment_id").where("grant_rm.user_id", "=", auth.userId).where("grant_rm.removed_at", "is", null)),
    ]));
}

export async function attachmentRepairJobs(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const cursor = new URL(request.url).searchParams.get("cursor");
  if (cursor !== null && !/^[A-Za-z0-9_-]{16,64}$/.test(cursor)) throw new HttpError(400, "Invalid repair cursor", "invalid_cursor");
  const db = createDatabase(env.DB); const now = Date.now();
  let query = db.selectFrom("attachment_repair_jobs as job")
    .innerJoin("attachments as a", "a.attachment_id", "job.attachment_id")
    .innerJoin("attachment_retention_acks as ack", (join) => join.onRef("ack.attachment_id", "=", "a.attachment_id").on("ack.device_id", "=", auth.deviceId))
    .select(["a.attachment_id", "a.ciphertext_bytes", "a.ciphertext_sha256", "job.detected_at"])
    .where("a.ciphertext_sha256", "is not", null).where("a.source_deleted_at", "is", null).where("job.cleanup_pending", "=", 0)
    .where((eb) => eb.or([eb("job.lease_expires_at", "is", null), eb("job.lease_expires_at", "<=", now), eb("job.lease_device_id", "=", auth.deviceId)]))
    .where((eb) => eb.or([
      eb.exists(eb.selectFrom("room_members as source_rm").select("source_rm.room_id")
        .whereRef("source_rm.room_id", "=", "a.room_id").where("source_rm.user_id", "=", auth.userId).where("source_rm.removed_at", "is", null)),
      eb.exists(eb.selectFrom("attachment_grants as grant")
        .innerJoin("room_members as grant_rm", "grant_rm.room_id", "grant.room_id").select("grant.grant_id")
        .whereRef("grant.source_attachment_id", "=", "a.attachment_id").where("grant_rm.user_id", "=", auth.userId).where("grant_rm.removed_at", "is", null)),
    ])).orderBy("a.attachment_id").limit(101);
  if (cursor) query = query.where("a.attachment_id", ">", cursor);
  const rows = await query.execute(); const more = rows.length > 100; const page = more ? rows.slice(0, 100) : rows;
  return json({ jobs: page, next_cursor: more ? page.at(-1)?.attachment_id ?? null : null });
}

export async function acquireAttachmentRepairLease(env: Env, auth: AuthContext, id: string): Promise<Response> {
  const db = createDatabase(env.DB); const accessible = await attachmentRepairAccess(db, auth, id).executeTakeFirst();
  if (!accessible) throw new HttpError(404, "Repairable attachment not found", "not_found");
  if (!accessible.ciphertext_sha256) throw new HttpError(409, "Legacy attachment has no verifiable digest", "attachment_repair_unverified");
  const now = Date.now(); const token = randomId(32); const tokenHash = await sha256(token); const expiresAt = now + ATTACHMENT_REPAIR_LEASE_MS;
  const result = await db.updateTable("attachment_repair_jobs").set({ lease_device_id: auth.deviceId, lease_token_hash: tokenHash, lease_expires_at: expiresAt, updated_at: now })
    .where("attachment_id", "=", id).where((eb) => eb.or([eb("lease_expires_at", "is", null), eb("lease_expires_at", "<=", now), eb("lease_device_id", "=", auth.deviceId)]))
    .returning("attachment_id").executeTakeFirst();
  if (!result) throw new HttpError(409, "Another device is repairing this attachment", "repair_busy", { "retry-after": "30" });
  return json({ attachment_id: id, token, ciphertext_bytes: accessible.ciphertext_bytes, ciphertext_sha256: accessible.ciphertext_sha256, expires_at: expiresAt }, 201);
}

export async function releaseAttachmentRepairLease(request: Request, env: Env, auth: AuthContext, id: string): Promise<Response> {
  const token = request.headers.get("x-repair-token"); const outcome = request.headers.get("x-repair-outcome");
  if (!token || token.length > 128) throw new HttpError(400, "Repair token required", "invalid_repair_lease");
  if (outcome !== null && outcome !== "local_missing" && outcome !== "local_invalid") throw new HttpError(400, "Invalid repair outcome", "invalid_repair_outcome");
  const db = createDatabase(env.DB);
  const released = await db.updateTable("attachment_repair_jobs").set({ lease_device_id: null, lease_token_hash: null, lease_expires_at: null, updated_at: Date.now() })
    .where("attachment_id", "=", id).where("lease_device_id", "=", auth.deviceId).where("lease_token_hash", "=", await sha256(token)).returning("attachment_id").executeTakeFirst();
  if (released && outcome) await db.deleteFrom("attachment_retention_acks").where("attachment_id", "=", id).where("device_id", "=", auth.deviceId).execute();
  return new Response(null, { status: 204 });
}

export async function uploadAttachmentRepair(request: Request, env: Env, auth: AuthContext, id: string): Promise<Response> {
  const token = request.headers.get("x-repair-token"); const declaredSize = Number(request.headers.get("content-length"));
  if (!token || token.length > 128) throw new HttpError(400, "Repair token required", "invalid_repair_lease");
  if (!request.body || !Number.isSafeInteger(declaredSize) || declaredSize < 1 || declaredSize > MAX_ATTACHMENT) throw new HttpError(411, "Valid Content-Length required", "length_required");
  const db = createDatabase(env.DB); const tokenHash = await sha256(token); const row = await attachmentRepairAccess(db, auth, id).executeTakeFirst();
  if (!row || row.lease_device_id !== auth.deviceId || row.lease_token_hash !== tokenHash || !row.lease_expires_at || row.lease_expires_at <= Date.now()) {
    throw new HttpError(409, "Attachment repair lease is missing or stale", "invalid_repair_lease");
  }
  if (!row.ciphertext_sha256) throw new HttpError(409, "Legacy attachment has no verifiable digest", "attachment_repair_unverified");
  if (declaredSize !== row.ciphertext_bytes) throw new HttpError(400, "Attachment length mismatch", "invalid_attachment_length");
  const digest = fromB64url(row.ciphertext_sha256);
  if (digest.byteLength !== 32 || b64url(digest) !== row.ciphertext_sha256) throw new Error("Stored attachment digest is invalid");
  try {
    let stored: ObjectStoreObject | null;
    try {
      stored = await objectStore(env).put(row.object_key, request.body, {
        ifAbsent: true, expectedSize: declaredSize, checksumSha256: digest,
        contentType: "application/octet-stream", metadata: { room_id: row.room_id, sha256: row.ciphertext_sha256 },
      });
    } catch (error) {
      if (error instanceof ObjectStoreChecksumMismatchError) throw new HttpError(400, "Attachment ciphertext digest mismatch", "invalid_attachment_digest");
      throw error;
    }
    if (stored && stored.size !== row.ciphertext_bytes) {
      await objectStore(env).delete(row.object_key);
      throw new HttpError(400, "Attachment length mismatch", "invalid_attachment_length");
    }
    if (!stored) {
      const existing = await objectStore(env).head(row.object_key);
      if (!existing || existing.size !== row.ciphertext_bytes || existing.metadata.sha256 !== row.ciphertext_sha256) throw new Error("Object-store key was recreated with conflicting bytes");
    }
    const completed = await env.DB.batch([
      env.DB.prepare(`UPDATE attachments SET repair_generation = repair_generation + 1
        WHERE attachment_id = ?1 AND EXISTS (
          SELECT 1 FROM attachment_repair_jobs WHERE attachment_id = ?1 AND lease_device_id = ?2 AND lease_token_hash = ?3 AND cleanup_pending = 0
        )`).bind(id, auth.deviceId, tokenHash),
      env.DB.prepare(`DELETE FROM attachment_repair_jobs
        WHERE attachment_id = ?1 AND lease_device_id = ?2 AND lease_token_hash = ?3 AND cleanup_pending = 0
          AND EXISTS (SELECT 1 FROM attachments WHERE attachment_id = ?1)`).bind(id, auth.deviceId, tokenHash),
    ]);
    const advanced = Number(completed[0].meta.changes ?? 0); const removed = Number(completed[1].meta.changes ?? 0);
    if (advanced !== removed) throw new Error("Attachment repair generation and job completion diverged");
    if (advanced !== 1) {
      // Retention/account deletion may have removed the logical attachment
      // while this bounded upload was in flight. Never leave our new R2 write
      // behind as an untracked, quota-free orphan.
      if (stored) await objectStore(env).delete(row.object_key);
      throw new HttpError(409, "Attachment was collected while repair was in progress", "invalid_repair_lease");
    }
    return json({ attachment_id: id, restored: true });
  } catch (error) {
    await db.updateTable("attachment_repair_jobs").set({ attempts: sql<number>`attempts + 1`, last_error: (error instanceof Error ? error.message : "R2 repair failed").slice(0, 500), updated_at: Date.now() }).where("attachment_id", "=", id).execute();
    throw error;
  }
}

export async function retentionCoverage(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const db = createDatabase(env.DB);
  if (request.method === "GET") {
    const cursor = new URL(request.url).searchParams.get("cursor");
    if (cursor !== null && !isNamespacedRoomId(cursor)) throw new HttpError(400, "Invalid retention cursor", "invalid_cursor");
    let query = db.selectFrom("rooms as r")
      .innerJoin("room_members as rm", "rm.room_id", "r.room_id")
      .innerJoin("room_devices as rd", (join) => join.onRef("rd.room_id", "=", "r.room_id").on("rd.device_id", "=", auth.deviceId))
      .select(["r.room_id", "r.current_seq", "r.retention_floor_seq", "r.retention_generation"])
      .where("rm.user_id", "=", auth.userId).where("rm.removed_at", "is", null).where("rd.removed_at", "is", null)
      .where("r.retention_days", "is not", null).orderBy("r.room_id").limit(101);
    if (cursor) query = query.where("r.room_id", ">", cursor);
    const rows = await query.execute();
    const hasMore = rows.length > 100; const page = hasMore ? rows.slice(0, 100) : rows;
    return json({ rooms: page, next_cursor: hasMore ? page.at(-1)?.room_id ?? null : null });
  }

  const body = await readJson(request, 64 * 1_024);
  const acknowledgements = body.acknowledgements;
  if (!Array.isArray(acknowledgements) || acknowledgements.length < 1 || acknowledgements.length > 100) {
    throw new HttpError(400, "Retention acknowledgements must contain 1-100 rooms", "invalid_retention_ack");
  }
  const parsed = acknowledgements.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "Invalid retention acknowledgement", "invalid_retention_ack");
    const item = value as Record<string, unknown>;
    const roomId = item.room_id;
    const generation = Number(item.generation); const fromSeq = Number(item.from_seq); const throughSeq = Number(item.through_seq);
    if (typeof roomId !== "string" || !isNamespacedRoomId(roomId) || !Number.isSafeInteger(generation) || generation < 1
      || !Number.isSafeInteger(fromSeq) || fromSeq < 1 || !Number.isSafeInteger(throughSeq) || throughSeq < fromSeq || throughSeq - fromSeq + 1 > 10_000) {
      throw new HttpError(400, "Invalid retention acknowledgement", "invalid_retention_ack");
    }
    return { room_id: roomId, generation, from_seq: fromSeq, through_seq: throughSeq };
  });
  if (new Set(parsed.map((item) => item.room_id)).size !== parsed.length) throw new HttpError(400, "Duplicate retention room", "invalid_retention_ack");
  const eligible = await db.selectFrom("rooms as r")
    .innerJoin("room_members as rm", "rm.room_id", "r.room_id")
    .innerJoin("room_devices as rd", (join) => join.onRef("rd.room_id", "=", "r.room_id").on("rd.device_id", "=", auth.deviceId))
    .select(["r.room_id", "r.current_seq", "r.retention_floor_seq", "r.retention_generation"])
    .where("r.room_id", "in", parsed.map((item) => item.room_id)).where("r.retention_days", "is not", null)
    .where("rm.user_id", "=", auth.userId).where("rm.removed_at", "is", null).where("rd.removed_at", "is", null).execute();
  const byRoom = new Map(eligible.map((item) => [item.room_id, item]));
  for (const item of parsed) {
    const room = byRoom.get(item.room_id);
    if (!room) throw new HttpError(403, "Active room device membership required", "forbidden");
    if (item.generation !== room.retention_generation || item.from_seq !== room.retention_floor_seq + 1
      || item.through_seq > room.current_seq) {
      throw new HttpError(409, "Retention acknowledgement is stale", "stale_retention_ack");
    }
  }
  const now = Date.now();
  await batch(env.DB, parsed.map((item) => db.insertInto("room_retention_acks").values({ ...item, device_id: auth.deviceId, acknowledged_at: now })
    .onConflict((conflict) => conflict.columns(["room_id", "device_id"]).doUpdateSet({
      generation: item.generation, from_seq: item.from_seq, through_seq: item.through_seq, acknowledged_at: now,
    }))));
  return json({ acknowledged: parsed.length });
}

export async function downloadAttachment(request: Request, env: Env, auth: AuthContext, id: string): Promise<Response> {
  const db = createDatabase(env.DB);
  const original = await db.selectFrom("attachments as a")
    .innerJoin("room_members as rm", "rm.room_id", "a.room_id")
    .leftJoin("attachment_repair_jobs as repair", "repair.attachment_id", "a.attachment_id")
    .select(["a.attachment_id", "a.object_key", "a.uploader_user_id", "a.ciphertext_bytes", "a.ciphertext_sha256", "a.repair_generation", "repair.attachment_id as repair_attachment_id"])
    .where("a.attachment_id", "=", id).where("a.source_deleted_at", "is", null)
    .where("rm.user_id", "=", auth.userId).where("rm.removed_at", "is", null).executeTakeFirst();
  const row = original ?? await db.selectFrom("attachment_grants as g")
    .innerJoin("attachments as a", "a.attachment_id", "g.source_attachment_id")
    .innerJoin("room_members as rm", "rm.room_id", "g.room_id")
    .leftJoin("attachment_repair_jobs as repair", "repair.attachment_id", "a.attachment_id")
    .select(["a.attachment_id", "a.object_key", "a.uploader_user_id", "a.ciphertext_bytes", "a.ciphertext_sha256", "a.repair_generation", "repair.attachment_id as repair_attachment_id"])
    .where("g.grant_id", "=", id).where("rm.user_id", "=", auth.userId).where("rm.removed_at", "is", null).executeTakeFirst();
  if (!row) throw new HttpError(404, "Attachment not found", "not_found");
  if (row.repair_attachment_id) {
    throw new HttpError(503, "Attachment ciphertext is awaiting device repair", row.ciphertext_sha256 ? "attachment_repair_pending" : "attachment_repair_unverified", { "retry-after": "30" });
  }
  const object = await objectStore(env).get(row.object_key, { rangeHeader: request.headers.get("range") ?? undefined });
  if (!object?.body) {
    const deletion = await db.selectFrom("attachment_deletions").select("delete_event_id").where("attachment_id", "=", row.attachment_id).executeTakeFirst();
    if (deletion) await processPendingAttachmentDeletions(env, deletion.delete_event_id);
    else await markAttachmentRepairNeeded(env, row.attachment_id, row.repair_generation);
    if (deletion) throw new HttpError(404, "Attachment not found", "not_found");
    throw new HttpError(503, "Attachment ciphertext is temporarily unavailable and queued for device repair", row.ciphertext_sha256 ? "attachment_repair_pending" : "attachment_repair_unverified", { "retry-after": "30" });
  }
  if (object.size !== row.ciphertext_bytes || (row.ciphertext_sha256 && object.metadata.sha256 !== row.ciphertext_sha256)) {
    await object.body.cancel().catch(() => undefined);
    await markAttachmentRepairNeeded(env, row.attachment_id, row.repair_generation, row.object_key);
    throw new HttpError(503, "Attachment ciphertext failed integrity metadata validation and is queued for device repair", "attachment_repair_pending", { "retry-after": "30" });
  }
  const headers = new Headers({ "content-type": "application/octet-stream", etag: object.entityTag, "accept-ranges": "bytes", "cache-control": "private, max-age=31536000, immutable" });
  const range = object.range ?? null;
  if (range) headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`);
  headers.set("content-length", String(range?.length ?? object.size));
  return new Response(object.body, { status: range ? 206 : 200, headers });
}
