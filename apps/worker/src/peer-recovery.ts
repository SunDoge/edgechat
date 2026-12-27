import { HttpError, readJson, json, randomId, sha256 } from "./http";
import { type Env, type AuthContext } from "./env";
import { type RoomId } from "@edgechat/protocol";
import { requireUser } from "./access";
import { ROOM_PEER_RECOVERY_MAX_EVENTS, ROOM_PEER_RECOVERY_TTL_MS, ROOM_PEER_RECOVERY_LEASE_MS, ROOM_PEER_RECOVERY_MAX_BYTES } from "./limits";
import { createDatabase } from "./database";
import { notifyAccountDevices } from "./push";
import { batch } from "@sundoge/kysely-d1";
import { requestContentSha256, exactLengthUploadStream, isFixedLengthMismatch } from "./upload-stream";
import { stageIdempotentR2Write, finalizePendingR2Cleanup, type PendingR2Write } from "./storage-ledger";
import { type ObjectStoreObject, objectStore, ObjectStoreChecksumMismatchError } from "./object-store";
import { sql } from "kysely";

function peerRecoveryToken(request: Request): string {
  const token = request.headers.get("x-peer-recovery-token") ?? "";
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new HttpError(401, "Peer recovery token required", "invalid_recovery_token");
  return token;
}

export async function createRoomPeerRecovery(request: Request, env: Env, auth: AuthContext, roomId: RoomId, ctx: ExecutionContext): Promise<Response> {
  requireUser(auth);
  const body = await readJson(request, 8_192);
  const afterSeq = Number(body.after_seq); const throughSeq = Number(body.through_seq);
  if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(throughSeq) || throughSeq <= afterSeq
    || throughSeq - afterSeq > ROOM_PEER_RECOVERY_MAX_EVENTS) {
    throw new HttpError(400, `Peer recovery must contain 1-${ROOM_PEER_RECOVERY_MAX_EVENTS} events`, "invalid_recovery_range");
  }
  const db = createDatabase(env.DB);
  const room = await db.selectFrom("rooms as r")
    .innerJoin("room_devices as rd", (join) => join.onRef("rd.room_id", "=", "r.room_id").on("rd.device_id", "=", auth.deviceId))
    .select(["r.current_seq", "r.retention_floor_seq", "rd.joined_seq"])
    .where("r.room_id", "=", roomId).where("rd.user_id", "=", auth.userId).where("rd.removed_at", "is", null).executeTakeFirst();
  if (!room) throw new HttpError(404, "Room not found", "not_found");
  if (afterSeq < room.joined_seq || throughSeq > room.current_seq || afterSeq >= room.retention_floor_seq) {
    throw new HttpError(409, "Room range does not require peer recovery", "peer_recovery_not_required");
  }
  const sources = await db.selectFrom("room_devices as rd").innerJoin("devices as d", "d.device_id", "rd.device_id")
    .select("rd.device_id").where("rd.room_id", "=", roomId).where("rd.user_id", "=", auth.userId)
    .where("rd.device_id", "!=", auth.deviceId).where("rd.removed_at", "is", null).where("d.revoked_at", "is", null).limit(1).execute();
  if (!sources.length) throw new HttpError(409, "No other active device can provide this history", "peer_recovery_source_unavailable");
  const existing = await db.selectFrom("room_peer_recoveries").selectAll().where("room_id", "=", roomId)
    .where("target_device_id", "=", auth.deviceId).where("status", "in", ["pending", "transferring", "ready"]).executeTakeFirst();
  if (existing) {
    if (existing.after_seq !== afterSeq || existing.through_seq !== throughSeq) throw new HttpError(409, "Another recovery range is already active", "peer_recovery_conflict");
    ctx.waitUntil(notifyAccountDevices(env, auth.userId, auth.deviceId));
    return json({ recovery: existing });
  }
  const now = Date.now(); const recoveryId = randomId(18);
  await batch(env.DB, [
    db.insertInto("room_peer_recoveries").values({
      recovery_id: recoveryId, room_id: roomId, user_id: auth.userId, target_device_id: auth.deviceId, source_device_id: null,
      after_seq: afterSeq, through_seq: throughSeq, status: "pending", lease_token_hash: null, lease_expires_at: null,
      object_key: null, ciphertext_bytes: null, created_at: now, expires_at: now + ROOM_PEER_RECOVERY_TTL_MS,
      updated_at: now, completed_at: null,
    }),
    db.insertInto("sync_log").values({ recipient_user_id: auth.userId, kind: "device.event", room_id: roomId, seq: null,
      event_id: `peer-recovery:${recoveryId}`, payload: JSON.stringify({ type: "room.peer_recovery.requested", recovery_id: recoveryId, room_id: roomId }), created_at: now }),
  ]);
  ctx.waitUntil(notifyAccountDevices(env, auth.userId, auth.deviceId));
  return json({ recovery: { recovery_id: recoveryId, room_id: roomId, target_device_id: auth.deviceId, after_seq: afterSeq,
    through_seq: throughSeq, status: "pending", expires_at: now + ROOM_PEER_RECOVERY_TTL_MS } }, 201);
}

export async function listRoomPeerRecoveries(env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const now = Date.now(); const db = createDatabase(env.DB);
  const rows = await db.selectFrom("room_peer_recoveries as recovery")
    .innerJoin("room_devices as source", (join) => join.onRef("source.room_id", "=", "recovery.room_id").on("source.device_id", "=", auth.deviceId))
    .innerJoin("devices as target", "target.device_id", "recovery.target_device_id")
    .select(["recovery.recovery_id", "recovery.room_id", "recovery.target_device_id", "recovery.source_device_id", "recovery.after_seq",
      "recovery.through_seq", "recovery.status", "recovery.expires_at", "target.encryption_key"])
    .where("recovery.user_id", "=", auth.userId).where("recovery.target_device_id", "!=", auth.deviceId)
    .where("source.removed_at", "is", null).where("recovery.expires_at", ">", now)
    .where((eb) => eb.or([eb("recovery.status", "=", "pending"), eb.and([eb("recovery.status", "=", "transferring"), eb("recovery.source_device_id", "=", auth.deviceId)])]))
    .orderBy("recovery.created_at").limit(20).execute();
  return json({ recoveries: rows.map((row) => ({ ...row, encryption_key: JSON.parse(row.encryption_key) })) });
}

export async function roomPeerRecoveryStatus(env: Env, auth: AuthContext, recoveryId: string): Promise<Response> {
  requireUser(auth);
  const row = await createDatabase(env.DB).selectFrom("room_peer_recoveries as recovery")
    .leftJoin("devices as source", "source.device_id", "recovery.source_device_id")
    .select(["recovery.recovery_id", "recovery.room_id", "recovery.target_device_id", "recovery.source_device_id", "recovery.after_seq",
      "recovery.through_seq", "recovery.status", "recovery.ciphertext_bytes", "recovery.expires_at", "source.encryption_key as source_encryption_key"])
    .where("recovery.recovery_id", "=", recoveryId).where("recovery.user_id", "=", auth.userId)
    .where("recovery.target_device_id", "=", auth.deviceId).executeTakeFirst();
  if (!row) throw new HttpError(404, "Peer recovery not found", "not_found");
  return json({ recovery: { ...row, source_encryption_key: row.source_encryption_key ? JSON.parse(row.source_encryption_key) : null } });
}

export async function claimRoomPeerRecovery(env: Env, auth: AuthContext, recoveryId: string): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB); const now = Date.now();
  const row = await db.selectFrom("room_peer_recoveries as recovery")
    .innerJoin("room_devices as source", (join) => join.onRef("source.room_id", "=", "recovery.room_id").on("source.device_id", "=", auth.deviceId))
    .innerJoin("devices as target", "target.device_id", "recovery.target_device_id")
    .select(["recovery.room_id", "recovery.user_id", "recovery.target_device_id", "recovery.after_seq", "recovery.through_seq",
      "recovery.expires_at", "source.removed_at", "target.encryption_key"])
    .where("recovery.recovery_id", "=", recoveryId).executeTakeFirst();
  if (!row || row.user_id !== auth.userId || row.target_device_id === auth.deviceId || row.removed_at !== null || row.expires_at <= now) {
    throw new HttpError(404, "Peer recovery not found", "not_found");
  }
  const token = randomId(32); const tokenHash = await sha256(token); const leaseExpiresAt = now + ROOM_PEER_RECOVERY_LEASE_MS;
  const claimed = await db.updateTable("room_peer_recoveries").set({ status: "transferring", source_device_id: auth.deviceId,
    lease_token_hash: tokenHash, lease_expires_at: leaseExpiresAt, updated_at: now })
    .where("recovery_id", "=", recoveryId).where((eb) => eb.or([
      eb("status", "=", "pending"),
      eb.and([eb("status", "=", "transferring"), eb.or([eb("source_device_id", "=", auth.deviceId), eb("lease_expires_at", "<=", now)])]),
    ])).returning("recovery_id").executeTakeFirst();
  if (!claimed) throw new HttpError(409, "Another device is preparing this recovery", "peer_recovery_busy");
  return json({ recovery_id: recoveryId, room_id: row.room_id, target_device_id: row.target_device_id,
    after_seq: row.after_seq, through_seq: row.through_seq, encryption_key: JSON.parse(row.encryption_key), token, lease_expires_at: leaseExpiresAt });
}

export async function uploadRoomPeerRecovery(request: Request, env: Env, auth: AuthContext, recoveryId: string, ctx: ExecutionContext): Promise<Response> {
  requireUser(auth);
  const declaredSize = Number(request.headers.get("content-length")); const token = peerRecoveryToken(request); const tokenHash = await sha256(token);
  const suppliedDigest = requestContentSha256(request, "invalid_peer_recovery_digest");
  if (!request.body || !Number.isSafeInteger(declaredSize) || declaredSize < 1 || declaredSize > ROOM_PEER_RECOVERY_MAX_BYTES) {
    throw new HttpError(413, "Peer recovery bundle is too large", "peer_recovery_too_large");
  }
  if (!suppliedDigest) throw new HttpError(400, "Ciphertext SHA-256 required for peer recovery bundles", "peer_recovery_digest_required");
  const db = createDatabase(env.DB); const now = Date.now();
  const objectKey = `room-recovery/${recoveryId}/${tokenHash.slice(0, 24)}.bin`;
  const recovery = await db.selectFrom("room_peer_recoveries").selectAll().where("recovery_id", "=", recoveryId)
    .where("user_id", "=", auth.userId).where("source_device_id", "=", auth.deviceId).executeTakeFirst();
  const matchesCommitted = (row: { status: string; object_key: string | null; ciphertext_bytes: number | null; ciphertext_sha256: string | null }): boolean => (
    row.status === "ready" && row.object_key === objectKey && row.ciphertext_bytes === declaredSize && row.ciphertext_sha256 === suppliedDigest.text
  );
  if (recovery && matchesCommitted(recovery)) {
    await request.body.cancel("peer recovery bundle already committed").catch(() => undefined);
    await db.deleteFrom("pending_r2_writes").where("object_key", "=", objectKey)
      .where("content_sha256", "=", suppliedDigest.text).where("cancelled_at", "is", null).execute();
    return json({ recovery_id: recoveryId, ready: true, ciphertext_bytes: declaredSize });
  }
  if (!recovery || recovery.status !== "transferring" || recovery.lease_token_hash !== tokenHash || !recovery.lease_expires_at || recovery.lease_expires_at <= now) {
    await request.body.cancel("peer recovery lease is missing or stale").catch(() => undefined);
    throw new HttpError(409, "Peer recovery lease is missing or stale", "invalid_recovery_lease");
  }
  const pending = { object_key: objectKey, owner_user_id: auth.userId, kind: "archive" as const, expected_bytes: declaredSize,
    room_id: recovery.room_id, content_sha256: suppliedDigest.text };
  let reservationCreated: boolean;
  try { reservationCreated = await stageIdempotentR2Write(env, pending); }
  catch (error) {
    await request.body.cancel(error).catch(() => undefined);
    if (error instanceof HttpError && error.code === "segment_conflict") {
      throw new HttpError(409, "Peer recovery bundle is already in use", "peer_recovery_conflict");
    }
    if (error instanceof HttpError && error.code === "archive_upload_cancelled") {
      throw new HttpError(409, "Peer recovery upload was cancelled", "peer_recovery_upload_cancelled");
    }
    throw error;
  }
  let releaseReservation = false;
  const metadata = { recovery_id: recoveryId, room_id: recovery.room_id, source_device_id: auth.deviceId,
    target_device_id: recovery.target_device_id, after_seq: String(recovery.after_seq), through_seq: String(recovery.through_seq), sha256: suppliedDigest.text };
  const matchesStored = (object: ObjectStoreObject): boolean => object.size === declaredSize
    && object.metadata.recovery_id === metadata.recovery_id && object.metadata.room_id === metadata.room_id
    && object.metadata.source_device_id === metadata.source_device_id && object.metadata.target_device_id === metadata.target_device_id
    && object.metadata.after_seq === metadata.after_seq && object.metadata.through_seq === metadata.through_seq
    && object.metadata.sha256 === suppliedDigest.text;
  try {
    let object: ObjectStoreObject | null = null;
    if (!reservationCreated) {
      try { object = await objectStore(env).head(objectKey); }
      catch (error) { await request.body.cancel(error).catch(() => undefined); throw error; }
      if (object && !matchesStored(object)) {
        await request.body.cancel("peer recovery bundle conflict").catch(() => undefined);
        throw new HttpError(409, "Peer recovery bundle is already in use", "peer_recovery_conflict");
      }
      if (object) await request.body.cancel("peer recovery bundle already uploaded").catch(() => undefined);
    }
    if (!object) {
      const limited = exactLengthUploadStream(request.body, declaredSize);
      try {
        object = (await Promise.all([
          objectStore(env).put(objectKey, limited.body, { ifAbsent: true, expectedSize: declaredSize,
            checksumSha256: suppliedDigest.bytes, contentType: "application/vnd.edgechat.room-recovery", metadata }),
          limited.completed,
        ]))[0];
      } catch (error) {
        if (error instanceof ObjectStoreChecksumMismatchError) { releaseReservation = true; throw new HttpError(400, "Peer recovery bundle digest mismatch", "invalid_peer_recovery_digest"); }
        if (isFixedLengthMismatch(error)) { releaseReservation = true; throw new HttpError(400, "Peer recovery bundle length mismatch", "invalid_peer_recovery_length"); }
        throw error;
      }
      if (!object || !matchesStored(object)) {
        if (object) { releaseReservation = true; throw new HttpError(400, "Peer recovery bundle length or digest mismatch", "invalid_peer_recovery_digest"); }
        const recovered = await objectStore(env).head(objectKey);
        if (!recovered || !matchesStored(recovered)) {
          releaseReservation = true;
          throw new HttpError(409, "Peer recovery bundle is already in use", "peer_recovery_conflict");
        }
        object = recovered;
      }
    }
    const liveClaim = await db.selectFrom("pending_r2_writes").select(["object_key", "owner_user_id", "kind", "expected_bytes", "room_id", "content_sha256", "cancelled_at"])
      .where("object_key", "=", objectKey).executeTakeFirst();
    if (!liveClaim) {
      const landed = await db.selectFrom("room_peer_recoveries").select(["status", "object_key", "ciphertext_bytes", "ciphertext_sha256"])
        .where("recovery_id", "=", recoveryId).executeTakeFirst();
      if (landed && matchesCommitted(landed)) return json({ recovery_id: recoveryId, ready: true, ciphertext_bytes: declaredSize });
      await objectStore(env).delete(objectKey);
      throw new HttpError(409, "Peer recovery upload was cancelled", "peer_recovery_upload_cancelled");
    }
    if (liveClaim.cancelled_at !== null) {
      await objectStore(env).delete(objectKey);
      await finalizePendingR2Cleanup(env, [liveClaim as PendingR2Write]);
      throw new HttpError(409, "Peer recovery upload was cancelled", "peer_recovery_upload_cancelled");
    }
    const committedAt = Date.now();
    await batch(env.DB, [
      db.updateTable("room_peer_recoveries").set({ status: "ready", object_key: objectKey, ciphertext_bytes: object.size,
        ciphertext_sha256: suppliedDigest.text, lease_token_hash: null, lease_expires_at: null, updated_at: committedAt })
        .where("recovery_id", "=", recoveryId).where("status", "=", "transferring").where("source_device_id", "=", auth.deviceId)
        .where("lease_token_hash", "=", tokenHash).where("lease_expires_at", ">", committedAt),
      db.deleteFrom("pending_r2_writes").where("object_key", "=", objectKey)
        .where("content_sha256", "=", suppliedDigest.text).where("cancelled_at", "is", null)
        .where(sql<boolean>`EXISTS (SELECT 1 FROM room_peer_recoveries WHERE recovery_id = ${recoveryId} AND status = 'ready'
          AND object_key = ${objectKey} AND ciphertext_bytes = ${declaredSize} AND ciphertext_sha256 = ${suppliedDigest.text})`),
    ]);
    const committed = await db.selectFrom("room_peer_recoveries").select(["status", "object_key", "ciphertext_bytes", "ciphertext_sha256"])
      .where("recovery_id", "=", recoveryId).executeTakeFirst();
    if (!committed || !matchesCommitted(committed)) {
      await objectStore(env).delete(objectKey);
      await finalizePendingR2Cleanup(env, [liveClaim as PendingR2Write]);
      throw new HttpError(409, "Peer recovery lease changed during upload", "invalid_recovery_lease");
    }
    await db.insertInto("sync_log").values({ recipient_user_id: auth.userId, kind: "device.event", room_id: recovery.room_id, seq: null,
      event_id: `peer-recovery-ready:${recoveryId}`, payload: JSON.stringify({ type: "room.peer_recovery.ready", recovery_id: recoveryId,
        room_id: recovery.room_id, target_device_id: recovery.target_device_id }), created_at: Date.now() })
      .onConflict((conflict) => conflict.columns(["recipient_user_id", "kind", "event_id"]).doNothing()).execute();
    ctx.waitUntil(notifyAccountDevices(env, auth.userId, auth.deviceId, recovery.target_device_id));
    return json({ recovery_id: recoveryId, ready: true, ciphertext_bytes: object.size }, 201);
  } catch (error) {
    if (reservationCreated && releaseReservation) await finalizePendingR2Cleanup(env, [pending]);
    throw error;
  }
}

async function restartRoomPeerRecovery(env: Env, row: {
  recovery_id: string; room_id: string; user_id: string; target_device_id: string; object_key: string;
  ciphertext_bytes: number; ciphertext_sha256: string;
}, deleteInvalidObject: boolean): Promise<boolean> {
  if (deleteInvalidObject) {
    try { await objectStore(env).delete(row.object_key); }
    catch { return false; }
  }
  const now = Date.now(); const retryId = randomId(18);
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE user_storage_usage
      SET archive_bytes = max(0, archive_bytes - ?), archive_objects = max(0, archive_objects - 1), updated_at = ?
      WHERE user_id = ? AND EXISTS (
        SELECT 1 FROM room_peer_recoveries WHERE recovery_id = ? AND status = 'ready'
          AND object_key = ? AND ciphertext_sha256 = ?
      )`).bind(row.ciphertext_bytes, now, row.user_id, row.recovery_id, row.object_key, row.ciphertext_sha256),
    env.DB.prepare(`UPDATE room_peer_recoveries
      SET status = 'pending', source_device_id = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
        object_key = NULL, ciphertext_bytes = NULL, ciphertext_sha256 = NULL, updated_at = ?
      WHERE recovery_id = ? AND status = 'ready' AND object_key = ? AND ciphertext_sha256 = ?`)
      .bind(now, row.recovery_id, row.object_key, row.ciphertext_sha256),
    env.DB.prepare(`INSERT OR IGNORE INTO sync_log
      (recipient_user_id, kind, room_id, seq, event_id, payload, created_at)
      SELECT ?, 'device.event', ?, NULL, ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM room_peer_recoveries WHERE recovery_id = ? AND status = 'pending'
          AND object_key IS NULL AND updated_at = ?
      )`).bind(row.user_id, row.room_id, `peer-recovery-retry:${retryId}`,
        JSON.stringify({ type: "room.peer_recovery.requested", recovery_id: row.recovery_id, room_id: row.room_id }),
        now, row.recovery_id, now),
  ]);
  return Number(results[1]?.meta.changes ?? 0) === 1;
}

export async function downloadRoomPeerRecovery(env: Env, auth: AuthContext, recoveryId: string, ctx: ExecutionContext): Promise<Response> {
  requireUser(auth);
  const row = await createDatabase(env.DB).selectFrom("room_peer_recoveries").selectAll().where("recovery_id", "=", recoveryId)
    .where("user_id", "=", auth.userId).where("target_device_id", "=", auth.deviceId).where("status", "=", "ready").executeTakeFirst();
  if (!row?.object_key || !row.ciphertext_bytes || !row.ciphertext_sha256) throw new HttpError(404, "Peer recovery bundle not found", "not_found");
  const object = await objectStore(env).get(row.object_key);
  if (!object || object.size !== row.ciphertext_bytes || object.metadata.sha256 !== row.ciphertext_sha256) {
    await object?.body.cancel().catch(() => undefined);
    const restarted = await restartRoomPeerRecovery(env, {
      recovery_id: recoveryId, room_id: row.room_id, user_id: row.user_id, target_device_id: row.target_device_id,
      object_key: row.object_key, ciphertext_bytes: row.ciphertext_bytes, ciphertext_sha256: row.ciphertext_sha256,
    }, Boolean(object));
    if (restarted) ctx.waitUntil(notifyAccountDevices(env, row.user_id, row.target_device_id));
    throw new HttpError(503, restarted ? "Peer recovery bundle is being regenerated" : "Peer recovery bundle is temporarily unavailable",
      restarted ? "peer_recovery_restarted" : "peer_recovery_unavailable", { "retry-after": "30" });
  }
  return new Response(object.body, { headers: { "content-type": "application/vnd.edgechat.room-recovery", "content-length": String(object.size), "cache-control": "no-store" } });
}

export async function acknowledgeRoomPeerRecovery(env: Env, auth: AuthContext, recoveryId: string): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB);
  const row = await db.selectFrom("room_peer_recoveries").selectAll().where("recovery_id", "=", recoveryId)
    .where("user_id", "=", auth.userId).where("target_device_id", "=", auth.deviceId).executeTakeFirst();
  if (!row || row.status === "complete") return new Response(null, { status: 204 });
  if (row.status !== "ready" || !row.object_key || !row.ciphertext_bytes) throw new HttpError(409, "Peer recovery is not ready", "peer_recovery_not_ready");
  try { await objectStore(env).delete(row.object_key); }
  catch { throw new HttpError(503, "Peer recovery cleanup failed", "peer_recovery_cleanup_failed"); }
  const now = Date.now();
  await batch(env.DB, [
    db.updateTable("user_storage_usage").set({ archive_bytes: sql<number>`max(0, archive_bytes - ${row.ciphertext_bytes})`,
      archive_objects: sql<number>`max(0, archive_objects - 1)`, updated_at: now }).where("user_id", "=", auth.userId)
      .where(sql<boolean>`EXISTS (SELECT 1 FROM room_peer_recoveries WHERE recovery_id = ${recoveryId} AND status = 'ready')`),
    db.updateTable("room_peer_recoveries").set({ status: "complete", object_key: null, ciphertext_bytes: null, completed_at: now, updated_at: now })
      .where("recovery_id", "=", recoveryId).where("status", "=", "ready"),
  ]);
  return new Response(null, { status: 204 });
}

export async function cancelRoomPeerRecovery(env: Env, auth: AuthContext, recoveryId: string): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB);
  const row = await db.selectFrom("room_peer_recoveries").selectAll().where("recovery_id", "=", recoveryId)
    .where("user_id", "=", auth.userId).where("target_device_id", "=", auth.deviceId).executeTakeFirst();
  if (!row) throw new HttpError(404, "Peer recovery not found", "not_found");
  if (row.status === "complete" || row.status === "cancelled") return new Response(null, { status: 204 });
  if (row.status === "ready" && row.object_key && row.ciphertext_bytes) {
    try { await objectStore(env).delete(row.object_key); }
    catch { throw new HttpError(503, "Peer recovery cleanup failed", "peer_recovery_cleanup_failed"); }
    await batch(env.DB, [
      db.updateTable("user_storage_usage").set({ archive_bytes: sql<number>`max(0, archive_bytes - ${row.ciphertext_bytes})`,
        archive_objects: sql<number>`max(0, archive_objects - 1)`, updated_at: Date.now() }).where("user_id", "=", auth.userId)
        .where(sql<boolean>`EXISTS (SELECT 1 FROM room_peer_recoveries WHERE recovery_id = ${recoveryId} AND status = 'ready')`),
      db.updateTable("room_peer_recoveries").set({ status: "cancelled", object_key: null, ciphertext_bytes: null, lease_token_hash: null,
        lease_expires_at: null, updated_at: Date.now() }).where("recovery_id", "=", recoveryId).where("status", "=", "ready"),
    ]);
  } else {
    await db.updateTable("room_peer_recoveries").set({ status: "cancelled", lease_token_hash: null, lease_expires_at: null, updated_at: Date.now() })
      .where("recovery_id", "=", recoveryId).where("status", "in", ["pending", "transferring"]).execute();
  }
  return new Response(null, { status: 204 });
}

export async function cleanupExpiredRoomPeerRecoveries(env: Env, now = Date.now()): Promise<number> {
  const db = createDatabase(env.DB);
  const rows = await db.selectFrom("room_peer_recoveries").select(["recovery_id", "user_id", "status", "object_key", "ciphertext_bytes"])
    .where("status", "in", ["pending", "transferring", "ready"]).where("expires_at", "<=", now).orderBy("expires_at").limit(50).execute();
  let cleaned = 0;
  for (const row of rows) {
    if (row.status === "ready" && row.object_key && row.ciphertext_bytes) {
      try { await objectStore(env).delete(row.object_key); } catch { continue; }
      await batch(env.DB, [
        db.updateTable("user_storage_usage").set({ archive_bytes: sql<number>`max(0, archive_bytes - ${row.ciphertext_bytes})`,
          archive_objects: sql<number>`max(0, archive_objects - 1)`, updated_at: now }).where("user_id", "=", row.user_id)
          .where(sql<boolean>`EXISTS (SELECT 1 FROM room_peer_recoveries WHERE recovery_id = ${row.recovery_id} AND status = 'ready')`),
        db.updateTable("room_peer_recoveries").set({ status: "cancelled", object_key: null, ciphertext_bytes: null, lease_token_hash: null,
          lease_expires_at: null, updated_at: now }).where("recovery_id", "=", row.recovery_id).where("status", "=", "ready"),
      ]);
    } else {
      await db.updateTable("room_peer_recoveries").set({ status: "cancelled", lease_token_hash: null, lease_expires_at: null, updated_at: now })
        .where("recovery_id", "=", row.recovery_id).where("status", "in", ["pending", "transferring"]).execute();
    }
    cleaned += 1;
  }
  return cleaned;
}
