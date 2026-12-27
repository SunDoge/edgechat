import { type Env, type AuthContext } from "./env";
import { createDatabase } from "./database";
import { HttpError, json, randomId, readJson } from "./http";
import { batch } from "@sundoge/kysely-d1";
import { type RoomId, type RoomEvent } from "@edgechat/protocol";
import { verifyEvent } from "./events";
import { appendRoomEvent } from "./event-ledger";
import { requireUser } from "./access";
import { completeAccountRoomRemoval } from "./account";

export async function revokeDevice(env: Env, auth: AuthContext, deviceId: string): Promise<Response> {
  const db = createDatabase(env.DB);
  const target = await db.selectFrom("devices").select("device_id").where("device_id", "=", deviceId)
    .where("user_id", "=", auth.userId).where("revoked_at", "is", null).executeTakeFirst();
  if (!target) throw new HttpError(404, "Device not found", "not_found");
  if (deviceId !== auth.deviceId) throw new HttpError(409, "Remove another device through the cryptographic revocation flow", "mls_revocation_required");
  const replacement = await db.selectFrom("devices").select("device_id").where("user_id", "=", auth.userId)
    .where("device_id", "!=", deviceId).where("kind", "=", "user").where("revoked_at", "is", null).executeTakeFirst();
  if (replacement) throw new HttpError(409, "Use another active device to remove this device from MLS rooms", "mls_revocation_required");
  const roomIds = (await db.selectFrom("room_devices").select("room_id").where("device_id", "=", deviceId).where("removed_at", "is", null).execute()).map((row) => row.room_id);
  const now = Date.now();
  await batch(env.DB, [
    db.updateTable("devices").set({ revoked_at: now }).where("device_id", "=", deviceId),
    db.deleteFrom("sessions").where("device_id", "=", deviceId),
    db.deleteFrom("ws_tickets").where("device_id", "=", deviceId),
    db.deleteFrom("push_subscriptions").where("device_id", "=", deviceId),
    db.deleteFrom("device_draft_envelopes").where("target_device_id", "=", deviceId),
    db.insertInto("sync_log").values({ recipient_user_id: auth.userId, kind: "device.event", room_id: null, seq: null, event_id: null, payload: JSON.stringify({ type: "device.revoked", device_id: deviceId }), created_at: now }),
  ]);
  await Promise.all(roomIds.map((roomId) => env.ROOMS.getByName(roomId).revokeDevice(deviceId)));
  return new Response(null, { status: 204 });
}

type DeviceRevocationView = {
  revocation_id: string;
  target_device_id: string;
  status: "pending" | "finalizing" | "complete";
  rooms: Array<{ room_id: RoomId; expected_epoch: number; status: "pending" | "complete"; event_id: string | null }>;
};

async function deviceRevocationView(env: Env, revocationId: string): Promise<DeviceRevocationView> {
  const db = createDatabase(env.DB);
  const job = await db.selectFrom("device_revocations").select(["revocation_id", "target_device_id", "status"])
    .where("revocation_id", "=", revocationId).executeTakeFirstOrThrow();
  const rooms = await db.selectFrom("device_revocation_rooms").select(["room_id", "expected_epoch", "status", "event_id"])
    .where("revocation_id", "=", revocationId).orderBy("room_id").execute();
  return { ...job, rooms: rooms.map((room) => ({ ...room, room_id: room.room_id as RoomId })) };
}

async function refreshPendingDeviceRevocationEpochs(env: Env, revocationId: string): Promise<void> {
  await env.DB.prepare(`
    UPDATE device_revocation_rooms
    SET expected_epoch = (SELECT rooms.mls_epoch + 1 FROM rooms WHERE rooms.room_id = device_revocation_rooms.room_id),
        updated_at = ?
    WHERE revocation_id = ? AND status = 'pending'
  `).bind(Date.now(), revocationId).run();
}

export async function finalizeDeviceRevocation(env: Env, revocationId: string): Promise<DeviceRevocationView> {
  const db = createDatabase(env.DB);
  const job = await db.selectFrom("device_revocations").selectAll().where("revocation_id", "=", revocationId).executeTakeFirstOrThrow();
  const pending = await db.selectFrom("device_revocation_rooms").select("room_id")
    .where("revocation_id", "=", revocationId).where("status", "=", "pending").executeTakeFirst();
  if (pending || job.status === "complete") return deviceRevocationView(env, revocationId);

  const now = Date.now();
  await batch(env.DB, [
    db.updateTable("device_revocations").set({ status: "finalizing", updated_at: now }).where("revocation_id", "=", revocationId),
    db.updateTable("devices").set({ revoked_at: now }).where("device_id", "=", job.target_device_id).where("revoked_at", "is", null),
    db.deleteFrom("sessions").where("device_id", "=", job.target_device_id),
    db.deleteFrom("ws_tickets").where("device_id", "=", job.target_device_id),
    db.deleteFrom("push_subscriptions").where("device_id", "=", job.target_device_id),
    db.deleteFrom("device_draft_envelopes").where("target_device_id", "=", job.target_device_id),
  ]);
  const roomIds = (await db.selectFrom("room_devices").select("room_id").where("device_id", "=", job.target_device_id).execute()).map((row) => row.room_id);
  await Promise.all(roomIds.map((roomId) => env.ROOMS.getByName(roomId).revokeDevice(job.target_device_id)));
  const completedAt = Date.now();
  await batch(env.DB, [
    db.updateTable("device_revocations").set({ status: "complete", updated_at: completedAt, completed_at: completedAt }).where("revocation_id", "=", revocationId),
    db.insertInto("sync_log").values({ recipient_user_id: job.user_id, kind: "device.event", room_id: null, seq: null, event_id: null, payload: JSON.stringify({ type: "device.revoked", device_id: job.target_device_id, revocation_id: revocationId }), created_at: completedAt }),
  ]);
  return deviceRevocationView(env, revocationId);
}

export async function prepareDeviceRevocation(env: Env, auth: AuthContext, deviceId: string): Promise<Response> {
  if (deviceId === auth.deviceId) throw new HttpError(409, "A device cannot cryptographically remove itself", "current_device");
  const db = createDatabase(env.DB);
  const existing = await db.selectFrom("device_revocations").select(["revocation_id", "status"])
    .where("target_device_id", "=", deviceId).where("user_id", "=", auth.userId).orderBy("created_at", "desc").executeTakeFirst();
  if (existing) {
    if (existing.status !== "complete") await refreshPendingDeviceRevocationEpochs(env, existing.revocation_id);
    return json(existing.status === "complete" ? await deviceRevocationView(env, existing.revocation_id) : await finalizeDeviceRevocation(env, existing.revocation_id));
  }
  const target = await db.selectFrom("devices").select("device_id").where("device_id", "=", deviceId)
    .where("user_id", "=", auth.userId).where("kind", "=", "user").where("revoked_at", "is", null).executeTakeFirst();
  if (!target) throw new HttpError(404, "Device not found", "not_found");

  const rooms = await db.selectFrom("room_devices as rd").innerJoin("rooms as r", "r.room_id", "rd.room_id")
    .innerJoin("room_members as rm", (join) => join.onRef("rm.room_id", "=", "rd.room_id").onRef("rm.user_id", "=", "rd.user_id"))
    .select(["rd.room_id", "r.mls_epoch"]).where("rd.device_id", "=", deviceId).where("rd.user_id", "=", auth.userId)
    .where("rd.removed_at", "is", null).where("rm.removed_at", "is", null).orderBy("rd.room_id").execute();
  const revocationId = randomId(18);
  const now = Date.now();
  try {
    await batch(env.DB, [
      db.insertInto("device_revocations").values({ revocation_id: revocationId, user_id: auth.userId, target_device_id: deviceId, requested_by_device_id: auth.deviceId, status: "pending", created_at: now, updated_at: now, completed_at: null }),
      ...rooms.map((room) => db.insertInto("device_revocation_rooms").values({ revocation_id: revocationId, room_id: room.room_id, expected_epoch: room.mls_epoch + 1, status: "pending", event_id: null, updated_at: now })),
    ]);
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) throw new HttpError(409, "Another MLS membership change is pending in one of these rooms", "room_membership_busy");
    throw error;
  }
  return json(await finalizeDeviceRevocation(env, revocationId), 201);
}

export async function listDeviceRevocations(env: Env, auth: AuthContext): Promise<Response> {
  const rows = await createDatabase(env.DB).selectFrom("device_revocations").select("revocation_id")
    .where("user_id", "=", auth.userId).where("status", "!=", "complete").orderBy("created_at").execute();
  await Promise.all(rows.map((row) => refreshPendingDeviceRevocationEpochs(env, row.revocation_id)));
  return json({ revocations: await Promise.all(rows.map((row) => deviceRevocationView(env, row.revocation_id))) });
}

export async function commitDeviceRevocation(request: Request, env: Env, auth: AuthContext, revocationId: string, roomId: RoomId): Promise<Response> {
  const db = createDatabase(env.DB);
  const job = await db.selectFrom("device_revocations").select(["user_id", "target_device_id", "status"])
    .where("revocation_id", "=", revocationId).executeTakeFirst();
  if (!job || job.user_id !== auth.userId) throw new HttpError(404, "Device revocation not found", "not_found");
  const roomJob = await db.selectFrom("device_revocation_rooms").selectAll().where("revocation_id", "=", revocationId).where("room_id", "=", roomId).executeTakeFirst();
  if (!roomJob) throw new HttpError(404, "Revocation room not found", "not_found");
  if (roomJob.status === "complete") {
    const stored = roomJob.event_id ? await db.selectFrom("room_events").select("event_json").where("event_id", "=", roomJob.event_id).executeTakeFirst() : null;
    if (!stored) throw new HttpError(503, "Committed device-revocation event is temporarily unavailable", "committed_event_unavailable");
    return json({ ...(await finalizeDeviceRevocation(env, revocationId)), event: JSON.parse(stored.event_json) as RoomEvent });
  }
  if (job.status !== "pending") throw new HttpError(409, "Device revocation is already finalizing", "revocation_finalizing");
  const body = await readJson(request, 512_000);
  const event = await verifyEvent(env, auth, body, roomId);
  if (event.type !== "control.device.revoke" || event.metadata.target_device_id !== job.target_device_id || event.metadata.revocation_id !== revocationId) {
    throw new HttpError(400, "Device revocation event metadata does not match the job", "invalid_device_commit");
  }
  const epoch = Number(event.metadata.mls_epoch);
  if (!Number.isInteger(epoch) || epoch !== roomJob.expected_epoch) throw new HttpError(409, "MLS commit epoch does not match the reserved epoch", "stale_epoch");
  const room = await db.selectFrom("rooms").select("mls_epoch").where("room_id", "=", roomId).executeTakeFirst();
  if (!room || room.mls_epoch + 1 !== epoch) throw new HttpError(409, "Room MLS epoch changed; retry the revocation", "stale_epoch");

  const accepted = await appendRoomEvent(env, roomId, event, room.mls_epoch);
  const now = Date.now();
  await batch(env.DB, [
    db.updateTable("rooms").set({ mls_epoch: epoch }).where("room_id", "=", roomId).where("mls_epoch", "=", epoch - 1),
    db.updateTable("room_devices").set({ removed_epoch: epoch, removed_at: now }).where("room_id", "=", roomId).where("device_id", "=", job.target_device_id).where("removed_at", "is", null),
    db.deleteFrom("room_device_keys").where("room_id", "=", roomId).where("device_id", "=", job.target_device_id),
    db.updateTable("device_revocation_rooms").set({ status: "complete", event_id: event.event_id, updated_at: now }).where("revocation_id", "=", revocationId).where("room_id", "=", roomId),
    db.updateTable("device_revocations").set({ updated_at: now }).where("revocation_id", "=", revocationId),
  ]);
  return json({ ...(await finalizeDeviceRevocation(env, revocationId)), event: accepted });
}

export async function commitAccountRemoval(request: Request, env: Env, auth: AuthContext, deletionId: string, roomId: RoomId): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB);
  const task = await db.selectFrom("account_deletion_rooms as dr")
    .innerJoin("account_deletions as deletion", "deletion.deletion_id", "dr.deletion_id")
    .select(["dr.successor_user_id", "dr.expected_epoch", "dr.event_id", "dr.status", "deletion.user_id"])
    .where("dr.deletion_id", "=", deletionId).where("dr.room_id", "=", roomId).where("dr.action", "=", "leave").executeTakeFirst();
  if (!task || task.successor_user_id !== auth.userId) throw new HttpError(404, "Account removal task not found", "not_found");
  if (task.status === "complete") {
    const stored = task.event_id ? await db.selectFrom("room_events").select("event_json").where("event_id", "=", task.event_id).executeTakeFirst() : null;
    if (!stored) throw new HttpError(503, "Committed account-removal event is temporarily unavailable", "committed_event_unavailable");
    return json({ deletion: await completeAccountRoomRemoval(env, deletionId, roomId, task.event_id!, task.expected_epoch ?? 0, Date.now()), event: JSON.parse(stored.event_json) as RoomEvent });
  }
  const body = await readJson(request, 512_000);
  const eventBody = body.event && typeof body.event === "object" ? body.event as Record<string, unknown> : body;
  const event = await verifyEvent(env, auth, eventBody, roomId);
  if (event.type !== "control.group.commit" || event.metadata.account_deletion_id !== deletionId || event.metadata.target_user_id !== task.user_id) {
    throw new HttpError(400, "MLS removal event metadata does not match the account deletion", "invalid_account_removal_commit");
  }
  const epoch = Number(event.metadata.mls_epoch);
  if (!Number.isInteger(epoch) || epoch !== task.expected_epoch) throw new HttpError(409, "MLS commit epoch does not match the reserved epoch", "stale_epoch");
  const room = await db.selectFrom("rooms").select("mls_epoch").where("room_id", "=", roomId).executeTakeFirst();
  if (!room || room.mls_epoch + 1 !== epoch) throw new HttpError(409, "Room MLS epoch changed; refresh the removal task", "stale_epoch");
  const accepted = await appendRoomEvent(env, roomId, event, room.mls_epoch);
  const deletion = await completeAccountRoomRemoval(env, deletionId, roomId, accepted.event_id, epoch, Date.now());
  return json({ deletion, event: accepted });
}
