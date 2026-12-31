import { authorizedChatInvite } from "./chat-invites";
import { type Env, type AuthContext } from "./env";
import { createDatabase } from "./database";
import { type UserId, type RoomId, isNamespacedRoomId, type RoomEvent } from "@edgechat/protocol";
import { visibleMessageEventTypes } from "./limits";
import { avatarUrl } from "./profiles";
import { requestResolution, requestView, assertNoBlockedPair, invitationAllowed, hasEstablishedRelationship, memberRole, directRequestState } from "./room-access";
import { json, readJson, HttpError, stringField, randomId } from "./http";
import { assertLocalId, resolveAddresses, resolveAddress } from "./identity-domain";
import { requireUser } from "./access";
import { batch } from "@sundoge/kysely-d1";
import { verifyEvent } from "./events";
import { appendRoomEvent } from "./event-ledger";
import { notifyAccountDevices } from "./push";

export async function listRooms(env: Env, auth: AuthContext): Promise<Response> {
  const db = createDatabase(env.DB);
  const [blockRows, hiddenRows] = await Promise.all([
    db.selectFrom("user_blocks").select("blocked_user_id").where("blocker_user_id", "=", auth.userId).execute(),
    db.selectFrom("group_hidden_members").select(["room_id", "hidden_user_id"]).where("user_id", "=", auth.userId).execute(),
  ]);
  const blockedByMe = new Set(blockRows.map((row) => row.blocked_user_id));
  const hiddenByRoom = new Map<string, UserId[]>();
  for (const row of hiddenRows) hiddenByRoom.set(row.room_id, [...(hiddenByRoom.get(row.room_id) ?? []), row.hidden_user_id as UserId]);
  let query = db.selectFrom("room_members as mine").innerJoin("rooms as r", "r.room_id", "mine.room_id")
    .innerJoin("room_devices as current_device", (join) => join.onRef("current_device.room_id", "=", "r.room_id").on("current_device.device_id", "=", auth.deviceId))
    .leftJoin("device_room_preferences as pref", (join) => join.onRef("pref.room_id", "=", "r.room_id").on("pref.device_id", "=", auth.deviceId))
    .select(["r.room_id", "r.name", "r.kind", "r.purpose", "r.current_seq", "r.created_at", "r.home_server", "r.mls_epoch as epoch", "current_device.joined_seq", "pref.muted_until"])
    .where("mine.user_id", "=", auth.userId).where("mine.removed_at", "is", null).where("current_device.removed_at", "is", null);
  if (auth.actor === "bot") query = query.where("r.room_id", "=", auth.botRoomId ?? "");
  const rooms = await query.orderBy("r.created_at", "desc").execute();
  const result = await Promise.all(rooms.map(async (room) => {
    const [members, state, request, leaveRequest] = await Promise.all([
      db.selectFrom("room_members as member").innerJoin("users as user", "user.user_id", "member.user_id")
        .select(["member.user_id", "user.display_name", "user.avatar_id", "member.role"]).where("member.room_id", "=", room.room_id).where("member.removed_at", "is", null).orderBy("member.joined_at").execute(),
      db.selectFrom("room_device_keys").select(["encrypted_state", "epoch"]).where("room_id", "=", room.room_id).where("device_id", "=", auth.deviceId).orderBy("epoch", "desc").executeTakeFirst(),
      db.selectFrom("direct_message_requests").select(["requester_user_id", "recipient_user_id", "status"]).where("room_id", "=", room.room_id).executeTakeFirst(),
      db.selectFrom("room_leave_requests").select("status").where("room_id", "=", room.room_id).where("user_id", "=", auth.userId).where("status", "in", ["pending", "processing"]).executeTakeFirst(),
    ]);
    const requestMessage = request ? await db.selectFrom("room_events").select("event_id").where("room_id", "=", room.room_id)
      .where("event_type", "in", [...visibleMessageEventTypes]).executeTakeFirst() : null;
    return { ...room, members: members.map(({ avatar_id, ...member }) => ({ ...member, avatar_url: avatarUrl(avatar_id) })), hidden_member_ids: hiddenByRoom.get(room.room_id) ?? [], encrypted_state: state?.encrypted_state ?? null, blocked_by_me: members.some((member) => blockedByMe.has(member.user_id)), leave_status: leaveRequest ? "pending" as const : null, ...requestView(request ?? null, auth.userId, Boolean(requestMessage)) };
  }));
  return json({ rooms: result, server_name: env.SERVER_NAME });
}

export async function createRoom(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const body = await readJson(request, 2_000_000);
  const kind = body.kind;
  if (kind !== "direct" && kind !== "group") throw new HttpError(400, "Invalid room kind", "invalid_room");
  const purpose = body.purpose === undefined ? "chat" : body.purpose;
  if (purpose !== "chat" && purpose !== "saved") throw new HttpError(400, "Invalid room purpose", "invalid_room_purpose");
  if (kind === "group" && body.name !== undefined && body.name !== null) {
    throw new HttpError(400, "Group names must be sent as encrypted room profile events", "plaintext_group_name_forbidden");
  }
  const name = purpose === "saved" || kind === "group" ? null : typeof body.name === "string" ? body.name.slice(0, 100) : null;
  const requested = Array.isArray(body.members) ? body.members : [];
  if (requested.length > 32) throw new HttpError(400, "Too many members", "invalid_members");
  const members = [...new Set([auth.userId, ...await resolveAddresses(requested.filter((id): id is string => typeof id === "string"), env)])];
  if (purpose === "saved") {
    requireUser(auth);
    if (kind !== "group" || members.length !== 1) throw new HttpError(400, "Saved messages must be an owner-only group", "invalid_saved_room");
  }
  if (auth.actor === "bot" && (auth.botRoomId || kind !== "direct" || members.length !== 1)) throw new HttpError(403, "Personal bots may create exactly one owner-only direct room", "bot_room_scope");
  if (members.length < 1 || members.length > 32 || (kind === "direct" && members.length > 2)) throw new HttpError(400, "Invalid room members", "invalid_members");
  members.forEach((id) => assertLocalId(id, "@", env));
  await assertNoBlockedPair(env, members);
  const db = createDatabase(env.DB);
  const roomId = stringField(body, "room_id", 180) as RoomId;
  if (!isNamespacedRoomId(roomId)) throw new HttpError(400, "Invalid room ID", "invalid_room");
  assertLocalId(roomId, "!", env);
  if (purpose === "saved") {
    const existing = await db.selectFrom("rooms").select("room_id").where("created_by", "=", auth.userId).where("purpose", "=", "saved").executeTakeFirst();
    if (existing) return json({ room_id: existing.room_id, created: false });
  }
  const found = await db.selectFrom("users").select("user_id").where("user_id", "in", members).where("deletion_requested_at", "is", null).where("deleted_at", "is", null).execute();
  if (found.length !== members.length) throw new HttpError(404, "One or more users do not exist", "user_not_found");
  const chatInvite = await authorizedChatInvite(env, auth, body.chat_invite_id, members, kind === "direct" && purpose === "chat");
  const deniedInvitee = !chatInvite && (await Promise.all(members.filter((userId) => userId !== auth.userId)
    .map(async (userId) => ({ userId, allowed: await invitationAllowed(env, auth.userId, userId) })))).find((entry) => !entry.allowed);
  if (deniedInvitee) throw new HttpError(403, "A user does not accept invitations from this account", "invitation_not_allowed");
  if (kind === "group" && purpose === "chat") {
    const unknownMember = (await Promise.all(members.filter((userId) => userId !== auth.userId)
      .map(async (userId) => ({ userId, known: await hasEstablishedRelationship(env, auth.userId, userId) })))).find((entry) => !entry.known);
    if (unknownMember) throw new HttpError(403, "Create a direct message request before adding this user to a group", "group_invitation_requires_contact");
  }
  const directPeer = kind === "direct" && purpose === "chat" && members.length === 2
    ? members.find((userId) => userId !== auth.userId) ?? null : null;
  const createsMessageRequest = Boolean(!chatInvite && directPeer && auth.actor === "user" && !(await hasEstablishedRelationship(env, auth.userId, directPeer)));
  const welcome = purpose === "saved" && body.mls_welcome === "" ? "" : stringField(body, "mls_welcome", 1_000_000);
  const ratchetTree = stringField(body, "mls_ratchet_tree", 1_000_000);
  const epoch = Number(body.mls_epoch);
  if (!Number.isInteger(epoch) || epoch < (purpose === "saved" ? 0 : 1)) throw new HttpError(400, "Invalid MLS epoch", "invalid_mls_epoch");
  const recipients = Array.isArray(body.mls_recipients) ? body.mls_recipients.filter((value): value is string => typeof value === "string") : [];
  const claimIds = Array.isArray(body.mls_claim_ids) ? body.mls_claim_ids.filter((value): value is string => typeof value === "string") : [];
  const activeDevices = await db.selectFrom("devices").select(["device_id", "user_id"]).where("user_id", "in", members).where("kind", "=", "user").where("revoked_at", "is", null).execute();
  const roomDevices = [{ device_id: auth.deviceId, user_id: auth.userId }, ...activeDevices.filter((device) => device.device_id !== auth.deviceId)];
  const expectedRecipients = activeDevices.map((device) => device.device_id).filter((deviceId) => deviceId !== auth.deviceId);
  if (new Set(recipients).size !== expectedRecipients.length || expectedRecipients.some((deviceId) => !recipients.includes(deviceId))) {
    throw new HttpError(400, "MLS Welcome must cover every other active device", "missing_mls_recipient");
  }
  const claims = claimIds.length ? await db.selectFrom("device_key_packages").select(["package_id", "device_id"])
    .where("package_id", "in", claimIds).where("claimed_by_device_id", "=", auth.deviceId).where("claim_context", "=", roomId).where("consumed_room_id", "is", null).execute() : [];
  if (claims.length !== expectedRecipients.length || expectedRecipients.some((deviceId) => !claims.some((claim) => claim.device_id === deviceId))) {
    throw new HttpError(409, "Valid one-time MLS KeyPackage claims are required", "invalid_mls_claim");
  }
  if (createsMessageRequest) {
    const reservation = await db.selectFrom("message_request_reservations").select(["requester_user_id", "recipient_user_id", "consumed_at"])
      .where("room_id", "=", roomId).executeTakeFirst();
    if (!reservation || reservation.requester_user_id !== auth.userId || reservation.recipient_user_id !== directPeer || reservation.consumed_at !== null) {
      throw new HttpError(409, "A valid message request reservation is required", "message_request_reservation_required");
    }
  }
  const joinState = JSON.stringify({ version: 1, welcome, ratchet_tree: ratchetTree });
  const now = Date.now();
  const consumed = await batch(env.DB, claims.map((claim) => db.updateTable("device_key_packages").set({ consumed_room_id: roomId }).where("package_id", "=", claim.package_id).where("consumed_room_id", "is", null)));
  if (consumed.some((result) => result.numAffectedRows !== 1n)) throw new HttpError(409, "MLS KeyPackage claim was consumed concurrently; retry", "mls_claim_race");
  try {
    await batch(env.DB, [
      db.insertInto("rooms").values({ room_id: roomId, home_server: roomId.slice(roomId.indexOf(":") + 1), kind, purpose, name, current_seq: 0, mls_epoch: epoch, created_by: auth.userId, created_at: now }),
      ...(chatInvite ? [db.insertInto("chat_completions").values({ invite_id: chatInvite, room_id: roomId })] : []),
      ...(kind === "group" && purpose === "chat" ? [db.insertInto("room_profile_attachments").values({ room_id: roomId, attachment_id: null, profile_event_id: null, profile_seq: 0, updated_at: now })] : []),
      ...members.map((userId) => db.insertInto("room_members").values({ room_id: roomId, user_id: userId, role: userId === auth.userId ? "owner" as const : "member" as const, joined_at: now, removed_at: null })),
      ...recipients.map((deviceId) => db.insertInto("room_device_keys").values({ room_id: roomId, device_id: deviceId, encrypted_state: joinState, epoch, created_at: now })),
      ...roomDevices.map((device) => db.insertInto("room_devices").values({ room_id: roomId, device_id: device.device_id, user_id: device.user_id, joined_epoch: epoch, joined_seq: 0, removed_epoch: null, created_at: now, removed_at: null })),
      ...(createsMessageRequest && directPeer ? [db.insertInto("direct_message_requests").values({ room_id: roomId, requester_user_id: auth.userId, recipient_user_id: directPeer, status: "pending", created_at: now, resolved_at: null })] : []),
      ...(createsMessageRequest || chatInvite ? [db.updateTable("message_request_reservations").set({ consumed_at: now }).where("room_id", "=", roomId).where("consumed_at", "is", null)] : []),
      ...members.map((userId) => db.insertInto("sync_log").values({ recipient_user_id: userId, kind: "room.event.available", room_id: roomId, seq: null, event_id: `room:${roomId}`, payload: JSON.stringify({ type: "room.available", room_id: roomId }), created_at: now })),
      ...(auth.actor === "bot" && auth.botId ? [db.updateTable("bot_integrations").set({ room_id: roomId }).where("bot_id", "=", auth.botId).where("room_id", "is", null)] : []),
    ]);
  } catch (error) {
    if (chatInvite && error instanceof Error && /UNIQUE/.test(error.message)) throw new HttpError(409, "Retry invitation", "chat_invite_race");
    if (purpose !== "saved" || !(error instanceof Error) || !error.message.includes("UNIQUE")) throw error;
    if (claimIds.length) await db.updateTable("device_key_packages").set({ consumed_room_id: null, claimed_at: null, claimed_by_device_id: null, claim_context: null })
      .where("package_id", "in", claimIds).where("claimed_by_device_id", "=", auth.deviceId).where("consumed_room_id", "=", roomId).execute();
    const existing = await db.selectFrom("rooms").select("room_id").where("created_by", "=", auth.userId).where("purpose", "=", "saved").executeTakeFirst();
    if (existing) return json({ room_id: existing.room_id, created: false });
    throw error;
  }
  const roomMembers = members.map((user_id) => ({ user_id, role: user_id === auth.userId ? "owner" as const : "member" as const }));
  await env.ROOMS.getByName(roomId).initialize(roomId, roomMembers, now, epoch);
  return json({ room_id: roomId, created: true, ...(createsMessageRequest ? { request_status: "pending" as const } : {}) }, 201);
}

export async function changeMember(body: Record<string, unknown>, env: Env, auth: AuthContext, roomId: RoomId, targetUserId: UserId, remove: boolean): Promise<Response> {
  targetUserId = await resolveAddress(targetUserId, env);
  const db = createDatabase(env.DB);
  const room = await db.selectFrom("rooms").select(["kind", "purpose", "mls_epoch"]).where("room_id", "=", roomId).executeTakeFirst();
  if (!room) throw new HttpError(404, "Room not found", "not_found");
  if (room.purpose === "saved") throw new HttpError(409, "Saved messages membership cannot be changed", "fixed_membership");
  if (room.kind !== "group") throw new HttpError(409, "Direct room membership cannot be changed", "fixed_membership");
  if ((await memberRole(env, roomId, auth.userId)) !== "owner") throw new HttpError(403, "Room owner role required", "forbidden");
  const pendingDeviceChange = await db.selectFrom("device_revocation_rooms").select("revocation_id").where("room_id", "=", roomId).where("status", "=", "pending").executeTakeFirst();
  if (pendingDeviceChange) throw new HttpError(409, "A device revocation is pending in this room", "room_membership_busy");
  if (remove && targetUserId === auth.userId) throw new HttpError(409, "The owner cannot remove itself", "owner_required");

  if (!body.event || typeof body.event !== "object") throw new HttpError(400, "Signed MLS commit event required", "missing_mls_commit");
  const event = await verifyEvent(env, auth, body.event as Record<string, unknown>, roomId);
  if (event.type !== "control.group.commit") throw new HttpError(400, "Expected control.group.commit", "invalid_mls_commit");
  const action = remove ? "remove" : "add";
  if (event.metadata.membership_action !== action || event.metadata.target_user_id !== targetUserId) {
    throw new HttpError(400, "Signed membership target does not match the request", "invalid_mls_commit");
  }
  const leaveRequestId = event.metadata.leave_request_id;
  if (leaveRequestId !== undefined) {
    if (!remove || typeof leaveRequestId !== "string" || !/^leave_[A-Za-z0-9_-]{16,64}$/.test(leaveRequestId)) {
      throw new HttpError(400, "Signed leave request reference is invalid", "invalid_mls_commit");
    }
  }
  const epoch = Number(event.metadata.mls_epoch);
  if (!Number.isInteger(epoch) || epoch < 2) throw new HttpError(409, "MLS commit epoch is invalid", "stale_epoch");
  const duplicateRow = await db.selectFrom("room_events").select("event_json").where("room_id", "=", roomId).where("event_id", "=", event.event_id).executeTakeFirst();
  const duplicate = duplicateRow ? JSON.parse(duplicateRow.event_json) as RoomEvent : null;
  if (duplicate && duplicate.signature !== event.signature) throw new HttpError(409, "Event ID is already bound to another signed envelope", "event_id_conflict");

  const target = await db.selectFrom("users").select("user_id").where("user_id", "=", targetUserId).where("deletion_requested_at", "is", null).where("deleted_at", "is", null).executeTakeFirst();
  if (!target) throw new HttpError(404, "User not found", "user_not_found");
  const active = await db.selectFrom("room_members").select(["user_id", "removed_at"]).where("room_id", "=", roomId).where("user_id", "=", targetUserId).executeTakeFirst();
  const applied = remove ? Boolean(active && active.removed_at !== null) : active?.removed_at === null;
  if (duplicate && room.mls_epoch === epoch && applied) return json({ room_id: roomId, user_id: targetUserId, epoch, event: duplicate });
  if (typeof leaveRequestId === "string") {
    const leaveRequest = await db.selectFrom("room_leave_requests").select(["request_id", "status", "commit_event_id"])
      .where("request_id", "=", leaveRequestId).where("room_id", "=", roomId).where("user_id", "=", targetUserId)
      .executeTakeFirst();
    if (!leaveRequest || (leaveRequest.status !== "pending" && !(leaveRequest.status === "processing" && leaveRequest.commit_event_id === event.event_id))) {
      throw new HttpError(409, "Room leave request was cancelled", "room_leave_cancelled");
    }
  }
  if (room.mls_epoch !== epoch - 1 || applied) {
    throw new HttpError(409, duplicate ? "Membership commit reconciliation state conflicts" : remove ? "User is not an active member" : "User is already a member", duplicate ? "membership_reconciliation_conflict" : "membership_conflict");
  }
  if (!remove) {
    const activeUserIds = (await db.selectFrom("room_members").select("user_id").where("room_id", "=", roomId).where("removed_at", "is", null).execute()).map((member) => member.user_id);
    await assertNoBlockedPair(env, [...activeUserIds, targetUserId]);
    if (!(await invitationAllowed(env, auth.userId, targetUserId))) throw new HttpError(403, "This user does not accept invitations from this account", "invitation_not_allowed");
  }

  let joinState: string | null = null;
  const targetDevices = (await db.selectFrom("devices").select("device_id").where("user_id", "=", targetUserId).where("kind", "=", "user").where("revoked_at", "is", null).execute()).map((device) => device.device_id);
  const signedTargetDevices = Array.isArray(event.metadata.target_device_ids) ? event.metadata.target_device_ids.filter((value): value is string => typeof value === "string") : [];
  if (new Set(signedTargetDevices).size !== targetDevices.length || targetDevices.some((deviceId) => !signedTargetDevices.includes(deviceId))) {
    throw new HttpError(400, "Signed membership device set is incomplete", "missing_mls_recipient");
  }
  let claims: Array<{ package_id: string; device_id: string; consumed_room_id: string | null }> = [];
  if (!remove) {
    const welcome = stringField(body, "mls_welcome", 1_000_000);
    const ratchetTree = stringField(body, "mls_ratchet_tree", 1_000_000);
    const recipients = Array.isArray(body.mls_recipients) ? body.mls_recipients.filter((value): value is string => typeof value === "string") : [];
    if (new Set(recipients).size !== targetDevices.length || targetDevices.some((deviceId) => !recipients.includes(deviceId))) throw new HttpError(400, "MLS Welcome must cover every target device", "missing_mls_recipient");
    const claimIds = Array.isArray(body.mls_claim_ids) ? body.mls_claim_ids.filter((value): value is string => typeof value === "string") : [];
    claims = claimIds.length ? await db.selectFrom("device_key_packages").select(["package_id", "device_id", "consumed_room_id"])
      .where("package_id", "in", claimIds).where("claimed_by_device_id", "=", auth.deviceId).where("claim_context", "=", roomId).execute() : [];
    if (new Set(claimIds).size !== targetDevices.length || claims.length !== targetDevices.length
      || targetDevices.some((deviceId) => !claims.some((claim) => claim.device_id === deviceId && (claim.consumed_room_id === null || claim.consumed_room_id === roomId)))) {
      throw new HttpError(409, "Valid one-time MLS KeyPackage claims are required", "invalid_mls_claim");
    }
    joinState = JSON.stringify({ version: 1, welcome, ratchet_tree: ratchetTree });
  }

  const now = Date.now();
  const unconsumedClaims = claims.filter((claim) => claim.consumed_room_id === null);
  if (unconsumedClaims.length) {
    await batch(env.DB, unconsumedClaims.map((claim) => db.updateTable("device_key_packages").set({ consumed_room_id: roomId })
      .where("package_id", "=", claim.package_id).where("consumed_room_id", "is", null)));
    const consumed = await db.selectFrom("device_key_packages").select(["package_id", "consumed_room_id"])
      .where("package_id", "in", unconsumedClaims.map((claim) => claim.package_id)).execute();
    if (consumed.length !== unconsumedClaims.length || consumed.some((claim) => claim.consumed_room_id !== roomId)) {
      throw new HttpError(409, "MLS KeyPackage claim was consumed concurrently", "mls_claim_race");
    }
  }
  if (typeof leaveRequestId === "string") {
    const claimed = await db.updateTable("room_leave_requests").set({ status: "processing", commit_event_id: event.event_id, updated_at: now })
      .where("request_id", "=", leaveRequestId).where("status", "=", "pending").executeTakeFirst();
    if (claimed.numUpdatedRows !== 1n) {
      const current = await db.selectFrom("room_leave_requests").select(["status", "commit_event_id"]).where("request_id", "=", leaveRequestId).executeTakeFirst();
      if (current?.status !== "processing" || current.commit_event_id !== event.event_id) {
        throw new HttpError(409, "Room leave request was cancelled", "room_leave_cancelled");
      }
    }
  }
  let accepted: RoomEvent;
  try {
    accepted = await appendRoomEvent(env, roomId, event, epoch - 1);
    if (remove) await env.ROOMS.getByName(roomId).removeMember(targetUserId, auth.userId, now);
    else await env.ROOMS.getByName(roomId).addMember(targetUserId, "member", auth.userId, now);
  } catch (cause) {
    if (typeof leaveRequestId === "string") await db.updateTable("room_leave_requests").set({ status: "pending", commit_event_id: null, updated_at: Date.now() })
      .where("request_id", "=", leaveRequestId).where("status", "=", "processing").where("commit_event_id", "=", event.event_id).execute();
    throw cause;
  }
  const membership = remove
    ? db.updateTable("room_members").set({ removed_at: now }).where("room_id", "=", roomId).where("user_id", "=", targetUserId)
    : db.insertInto("room_members").values({ room_id: roomId, user_id: targetUserId, role: "member", joined_at: now, removed_at: null })
      .onConflict((conflict) => conflict.columns(["room_id", "user_id"]).doUpdateSet({ role: "member", joined_at: now, removed_at: null }));
  await batch(env.DB, [
    membership,
    db.updateTable("rooms").set({ mls_epoch: epoch }).where("room_id", "=", roomId),
    ...(!remove && joinState ? targetDevices.map((deviceId) => db.insertInto("room_device_keys").values({ room_id: roomId, device_id: deviceId, encrypted_state: joinState, epoch, created_at: now })) : []),
    ...(!remove ? targetDevices.map((deviceId) => db.insertInto("room_devices").values({ room_id: roomId, device_id: deviceId, user_id: targetUserId, joined_epoch: epoch, joined_seq: accepted.seq, removed_epoch: null, created_at: now, removed_at: null })
      .onConflict((conflict) => conflict.columns(["room_id", "device_id"]).doUpdateSet({ user_id: targetUserId, joined_epoch: epoch, joined_seq: accepted.seq, removed_epoch: null, created_at: now, removed_at: null }))) : []),
    ...(remove ? [db.updateTable("room_devices").set({ removed_epoch: epoch, removed_at: now }).where("room_id", "=", roomId).where("user_id", "=", targetUserId).where("removed_at", "is", null)] : []),
    ...(remove && targetDevices.length ? [db.deleteFrom("room_device_keys").where("room_id", "=", roomId).where("device_id", "in", targetDevices)] : []),
    ...(remove ? [db.updateTable("room_leave_requests").set({ status: "complete", completed_at: now, updated_at: now })
      .where("room_id", "=", roomId).where("user_id", "=", targetUserId).where("status", "in", ["pending", "processing"])] : []),
    ...(!remove ? [db.insertInto("sync_log").values({ recipient_user_id: targetUserId, kind: "room.event.available", room_id: roomId, seq: accepted.seq, event_id: `membership:${roomId}:${epoch}`, payload: JSON.stringify({ type: "control.member.add", room_id: roomId, user_id: targetUserId, epoch }), created_at: now })] : []),
  ]);
  return json({ room_id: roomId, user_id: targetUserId, epoch, event: accepted });
}

export async function setRoomLeaveRequest(env: Env, auth: AuthContext, roomId: RoomId, pending: boolean, ctx: ExecutionContext): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB);
  const membership = await db.selectFrom("room_members as member").innerJoin("rooms as room", "room.room_id", "member.room_id")
    .select(["member.role", "member.removed_at", "room.kind", "room.purpose"])
    .where("member.room_id", "=", roomId).where("member.user_id", "=", auth.userId).executeTakeFirst();
  if (!membership || membership.removed_at !== null) throw new HttpError(404, "Room not found", "not_found");
  if (membership.kind !== "group" || membership.purpose !== "chat") throw new HttpError(409, "Only group chats can be left", "fixed_membership");
  if (membership.role === "owner") throw new HttpError(409, "Transfer room ownership before leaving", "owner_transfer_required");
  const existing = await db.selectFrom("room_leave_requests").select(["request_id", "status"])
    .where("room_id", "=", roomId).where("user_id", "=", auth.userId).executeTakeFirst();
  const owner = await db.selectFrom("room_members").select("user_id").where("room_id", "=", roomId)
    .where("role", "=", "owner").where("removed_at", "is", null).executeTakeFirst();
  if (!owner) throw new HttpError(409, "Room has no active owner", "owner_required");
  if (!pending) {
    if (existing?.status === "pending") {
      const now = Date.now();
      const cancelled = await db.updateTable("room_leave_requests").set({ status: "cancelled", commit_event_id: null, updated_at: now, completed_at: null })
        .where("request_id", "=", existing.request_id).where("status", "=", "pending").executeTakeFirst();
      if (cancelled.numUpdatedRows !== 1n) throw new HttpError(409, "Room leave is already being processed", "room_leave_processing");
      await batch(env.DB, [
        db.insertInto("sync_log").values({ recipient_user_id: auth.userId, kind: "device.event", room_id: roomId, seq: null,
          event_id: `room-leave-cancelled:self:${existing.request_id}:${now}`, payload: JSON.stringify({ type: "room.leave.updated", room_id: roomId }), created_at: now }),
        db.insertInto("sync_log").values({ recipient_user_id: owner.user_id, kind: "device.event", room_id: roomId, seq: null,
          event_id: `room-leave-cancelled:owner:${existing.request_id}:${now}`, payload: JSON.stringify({ type: "room.leave.cancelled", room_id: roomId }), created_at: now }),
      ]);
      ctx.waitUntil(Promise.all([notifyAccountDevices(env, auth.userId, auth.deviceId), notifyAccountDevices(env, owner.user_id)]).then(() => undefined));
    }
    if (existing?.status === "processing") throw new HttpError(409, "Room leave is already being processed", "room_leave_processing");
    return new Response(null, { status: 204 });
  }
  if (existing?.status === "pending" || existing?.status === "processing") return json({ request_id: existing.request_id, room_id: roomId, status: "pending" as const });
  const requestId = existing?.request_id ?? `leave_${randomId(18)}`;
  const now = Date.now();
  await batch(env.DB, [
    db.insertInto("room_leave_requests").values({ request_id: requestId, room_id: roomId, user_id: auth.userId, status: "pending", commit_event_id: null, requested_at: now, updated_at: now, completed_at: null })
      .onConflict((conflict) => conflict.columns(["room_id", "user_id"]).doUpdateSet({ status: "pending", commit_event_id: null, requested_at: now, updated_at: now, completed_at: null })),
    db.insertInto("sync_log").values({ recipient_user_id: owner.user_id, kind: "device.event", room_id: roomId, seq: null,
      event_id: `room-leave:${requestId}:${now}`, payload: JSON.stringify({ type: "room.leave.requested", room_id: roomId }), created_at: now }),
    db.insertInto("sync_log").values({ recipient_user_id: auth.userId, kind: "device.event", room_id: roomId, seq: null,
      event_id: `room-leave:self:${requestId}:${now}`, payload: JSON.stringify({ type: "room.leave.updated", room_id: roomId }), created_at: now }),
  ]);
  ctx.waitUntil(Promise.all([notifyAccountDevices(env, owner.user_id), notifyAccountDevices(env, auth.userId, auth.deviceId)]).then(() => undefined));
  return json({ request_id: requestId, room_id: roomId, status: "pending" as const }, 202);
}

export async function roomLeaveTasks(env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB);
  const rows = await db.selectFrom("room_leave_requests as request")
    .innerJoin("room_members as owner", (join) => join.onRef("owner.room_id", "=", "request.room_id").on("owner.role", "=", "owner").on("owner.removed_at", "is", null))
    .innerJoin("room_members as target", (join) => join.onRef("target.room_id", "=", "request.room_id").onRef("target.user_id", "=", "request.user_id").on("target.removed_at", "is", null))
    .select(["request.request_id", "request.room_id", "request.user_id as target_user_id"])
    .where("request.status", "=", "pending").where("owner.user_id", "=", auth.userId).orderBy("request.updated_at").limit(100).execute();
  return json({ tasks: await Promise.all(rows.map(async (row) => ({
    ...row,
    target_device_ids: (await db.selectFrom("room_devices").select("device_id").where("room_id", "=", row.room_id)
      .where("user_id", "=", row.target_user_id).where("removed_at", "is", null).orderBy("device_id").execute()).map((device) => device.device_id),
  }))) });
}

export async function getRoom(env: Env, auth: AuthContext, roomId: RoomId): Promise<Response> {
  if (!(await memberRole(env, roomId, auth.userId))) throw new HttpError(404, "Room not found", "not_found");
  const db = createDatabase(env.DB);
  const room = await db.selectFrom("rooms as r")
    .innerJoin("room_devices as current_device", (join) => join.onRef("current_device.room_id", "=", "r.room_id").on("current_device.device_id", "=", auth.deviceId))
    .leftJoin("device_room_preferences as pref", (join) => join.onRef("pref.room_id", "=", "r.room_id").on("pref.device_id", "=", auth.deviceId))
    .select(["r.room_id", "r.home_server", "r.kind", "r.purpose", "r.name", "r.current_seq", "r.created_at", "r.mls_epoch as epoch", "current_device.joined_seq", "pref.muted_until"])
    .where("r.room_id", "=", roomId).where("current_device.removed_at", "is", null).executeTakeFirst();
  if (!room) throw new HttpError(404, "Room not found", "not_found");
  const [members, state, blockedRows, hiddenRows, request, requestMessage, leaveRequest] = await Promise.all([
    db.selectFrom("room_members as member").innerJoin("users as user", "user.user_id", "member.user_id")
      .select(["member.user_id", "user.display_name", "user.avatar_id", "member.role"]).where("member.room_id", "=", roomId).where("member.removed_at", "is", null).orderBy("member.joined_at").execute(),
    db.selectFrom("room_device_keys").select(["encrypted_state", "epoch"]).where("room_id", "=", roomId).where("device_id", "=", auth.deviceId).orderBy("epoch", "desc").executeTakeFirst(),
    db.selectFrom("user_blocks").select("blocked_user_id").where("blocker_user_id", "=", auth.userId).execute(),
    db.selectFrom("group_hidden_members").select("hidden_user_id").where("room_id", "=", roomId).where("user_id", "=", auth.userId).execute(),
    db.selectFrom("direct_message_requests").select(["requester_user_id", "recipient_user_id", "status"]).where("room_id", "=", roomId).executeTakeFirst(),
    db.selectFrom("room_events").select("event_id").where("room_id", "=", roomId).where("event_type", "in", [...visibleMessageEventTypes]).executeTakeFirst(),
    db.selectFrom("room_leave_requests").select("status").where("room_id", "=", roomId).where("user_id", "=", auth.userId).where("status", "in", ["pending", "processing"]).executeTakeFirst(),
  ]);
  const blockedByMe = new Set(blockedRows.map((row) => row.blocked_user_id));
  return json({ room: { ...room, members: members.map(({ avatar_id, ...member }) => ({ ...member, avatar_url: avatarUrl(avatar_id) })), hidden_member_ids: hiddenRows.map((row) => row.hidden_user_id), encrypted_state: state?.encrypted_state ?? null, blocked_by_me: members.some((member) => blockedByMe.has(member.user_id)), leave_status: leaveRequest ? "pending" as const : null, ...requestView(request ?? null, auth.userId, Boolean(requestMessage)) } });
}

export async function setGroupMemberHidden(env: Env, auth: AuthContext, roomId: RoomId, targetUserId: UserId, hidden: boolean): Promise<Response> {
  requireUser(auth);
  targetUserId = await resolveAddress(targetUserId, env);
  if (targetUserId === auth.userId) throw new HttpError(400, "A user cannot hide itself", "invalid_hidden_member");
  const db = createDatabase(env.DB);
  const room = await db.selectFrom("rooms as r")
    .innerJoin("room_members as mine", (join) => join.onRef("mine.room_id", "=", "r.room_id").on("mine.user_id", "=", auth.userId).on("mine.removed_at", "is", null))
    .select(["r.kind", "r.purpose"]).where("r.room_id", "=", roomId).executeTakeFirst();
  if (!room) throw new HttpError(404, "Room not found", "not_found");
  if (room.kind !== "group" || room.purpose !== "chat") throw new HttpError(400, "Members can only be hidden in group chats", "not_group_chat");
  const target = await db.selectFrom("room_members").select("user_id").where("room_id", "=", roomId)
    .where("user_id", "=", targetUserId).where("removed_at", "is", null).executeTakeFirst();
  if (!target) throw new HttpError(404, "Group member not found", "member_not_found");
  const now = Date.now();
  const change = hidden
    ? db.insertInto("group_hidden_members").values({ room_id: roomId, user_id: auth.userId, hidden_user_id: targetUserId, created_at: now })
      .onConflict((conflict) => conflict.columns(["room_id", "user_id", "hidden_user_id"]).doNothing())
    : db.deleteFrom("group_hidden_members").where("room_id", "=", roomId).where("user_id", "=", auth.userId).where("hidden_user_id", "=", targetUserId);
  await batch(env.DB, [
    change,
    db.insertInto("sync_log").values({
      recipient_user_id: auth.userId, kind: "device.event", room_id: roomId, seq: null, event_id: null,
      payload: JSON.stringify({ type: "room.hidden_members.updated", room_id: roomId }), created_at: now,
    }),
  ]);
  return new Response(null, { status: 204 });
}

export async function resolveMessageRequest(env: Env, auth: AuthContext, roomId: RoomId, status: "accepted" | "rejected"): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB); const request = await directRequestState(env, roomId);
  if (!request || request.recipient_user_id !== auth.userId) throw new HttpError(404, "Message request not found", "not_found");
  if (request.status === status) return json({ room_id: roomId, status });
  if (request.status !== "pending") throw new HttpError(409, "Message request has already been resolved", "message_request_resolved");
  const now = Date.now();
  await batch(env.DB, requestResolution(db, roomId, [request.requester_user_id, request.recipient_user_id], status, now));
  return json({ room_id: roomId, status });
}

export async function reportMessageRequest(request: Request, env: Env, auth: AuthContext, roomId: RoomId): Promise<Response> {
  requireUser(auth);
  const state = await directRequestState(env, roomId);
  if (!state || state.recipient_user_id !== auth.userId) throw new HttpError(404, "Message request not found", "not_found");
  const body = await readJson(request, 4_096); const category = body.category;
  if (category !== "spam" && category !== "abuse" && category !== "other") throw new HttpError(400, "Invalid report category", "invalid_report");
  const eventId = body.event_id === undefined ? null : stringField(body, "event_id", 96);
  const db = createDatabase(env.DB);
  if (eventId && !(await db.selectFrom("room_events").select("event_id").where("room_id", "=", roomId).where("event_id", "=", eventId).executeTakeFirst())) {
    throw new HttpError(400, "Reported event does not belong to this conversation", "invalid_report_event");
  }
  const now = Date.now();
  await batch(env.DB, [
    db.insertInto("room_reports").values({ report_id: randomId(18), room_id: roomId, reporter_user_id: auth.userId, reported_user_id: state.requester_user_id, category, event_id: eventId, created_at: now })
      .onConflict((conflict) => conflict.columns(["room_id", "reporter_user_id"]).doNothing()),
    db.insertInto("user_blocks").values({ blocker_user_id: auth.userId, blocked_user_id: state.requester_user_id, created_at: now })
      .onConflict((conflict) => conflict.columns(["blocker_user_id", "blocked_user_id"]).doNothing()),
    db.updateTable("direct_message_requests").set({ status: "rejected", resolved_at: now }).where("room_id", "=", roomId).where("status", "=", "pending"),
    ...[state.requester_user_id, state.recipient_user_id].map((userId) => db.insertInto("sync_log").values({
      recipient_user_id: userId, kind: "room.event.available", room_id: roomId, seq: null,
      event_id: `request:${roomId}:reported`, payload: JSON.stringify({ type: "message_request.updated", room_id: roomId, status: "rejected" }), created_at: now,
    })),
  ]);
  return json({ room_id: roomId, status: "rejected" });
}

export async function setRoomNotificationPreference(request: Request, env: Env, auth: AuthContext, roomId: RoomId): Promise<Response> {
  requireUser(auth);
  if (!(await memberRole(env, roomId, auth.userId))) throw new HttpError(404, "Room not found", "not_found");
  const body = await readJson(request, 2_048);
  const value = body.muted_until;
  if (value !== null && (!Number.isSafeInteger(value) || Number(value) < 0)) throw new HttpError(400, "Invalid mute expiry", "invalid_mute_expiry");
  const mutedUntil = value === null || Number(value) <= Date.now() ? null : Number(value);
  const now = Date.now();
  await createDatabase(env.DB).insertInto("device_room_preferences").values({ device_id: auth.deviceId, room_id: roomId, muted_until: mutedUntil, updated_at: now })
    .onConflict((conflict) => conflict.columns(["device_id", "room_id"]).doUpdateSet({ muted_until: mutedUntil, updated_at: now })).execute();
  return json({ room_id: roomId, muted_until: mutedUntil });
}
