import { type Env, type AuthContext } from "./env";
import { createDatabase } from "./database";
import { type RoomId, type UserId, isNamespacedUserId } from "@edgechat/protocol";
import { HttpError, json, readJson } from "./http";
import { sql } from "kysely";
import { batch } from "@sundoge/kysely-d1";
import { requireUser } from "./access";
import { resolveAddress, localDomain } from "./identity-domain";
import { avatarUrl } from "./profiles";
import { ABANDONED_KEY_PACKAGE_TTL_MS, CONSUMED_KEY_PACKAGE_TTL_MS } from "./limits";

export async function memberRole(env: Env, roomId: string, userId: string): Promise<"owner" | "member" | null> {
  const row = await createDatabase(env.DB).selectFrom("room_members").select("role")
    .where("room_id", "=", roomId).where("user_id", "=", userId).where("removed_at", "is", null).executeTakeFirst();
  return row?.role ?? null;
}

export async function roomLeavePending(env: Env, roomId: string, userId: string): Promise<boolean> {
  const row = await createDatabase(env.DB).selectFrom("room_leave_requests").select("request_id")
    .where("room_id", "=", roomId).where("user_id", "=", userId).where("status", "in", ["pending", "processing"]).executeTakeFirst();
  return Boolean(row);
}

async function interactionBlocked(env: Env, left: string, right: string): Promise<boolean> {
  if (left === right) return false;
  const row = await createDatabase(env.DB).selectFrom("user_blocks").select("blocker_user_id")
    .where((eb) => eb.or([
      eb.and([eb("blocker_user_id", "=", left), eb("blocked_user_id", "=", right)]),
      eb.and([eb("blocker_user_id", "=", right), eb("blocked_user_id", "=", left)]),
    ])).executeTakeFirst();
  return Boolean(row);
}

type InvitationPolicy = "everyone" | "shared_rooms" | "nobody";

export async function invitationAllowed(env: Env, inviter: string, invitee: string): Promise<boolean> {
  if (inviter === invitee) return true;
  const db = createDatabase(env.DB);
  const user = await db.selectFrom("users").select("invitation_policy").where("user_id", "=", invitee)
    .where("deletion_requested_at", "is", null).where("deleted_at", "is", null).executeTakeFirst();
  if (!user || user.invitation_policy === "nobody") return false;
  if (user.invitation_policy === "everyone") return true;
  const shared = await db.selectFrom("room_members as invited")
    .innerJoin("room_members as inviter", "inviter.room_id", "invited.room_id")
    .select("invited.room_id")
    .where("invited.user_id", "=", invitee).where("invited.removed_at", "is", null)
    .where("inviter.user_id", "=", inviter).where("inviter.removed_at", "is", null)
    .executeTakeFirst();
  return Boolean(shared);
}

export async function hasEstablishedRelationship(env: Env, left: string, right: string): Promise<boolean> {
  if (left === right) return true;
  const db = createDatabase(env.DB);
  const shared = await db.selectFrom("room_members as left_member")
    .innerJoin("room_members as right_member", "right_member.room_id", "left_member.room_id")
    .leftJoin("direct_message_requests as request", "request.room_id", "left_member.room_id")
    .select("left_member.room_id")
    .where("left_member.user_id", "=", left).where("left_member.removed_at", "is", null)
    .where("right_member.user_id", "=", right).where("right_member.removed_at", "is", null)
    .where((eb) => eb.or([eb("request.room_id", "is", null), eb("request.status", "=", "accepted")]))
    .executeTakeFirst();
  return Boolean(shared);
}

type DirectRequestState = {
  requester_user_id: string;
  recipient_user_id: string;
  status: "pending" | "accepted" | "rejected";
};

export async function directRequestState(env: Env, roomId: string): Promise<DirectRequestState | null> {
  return await createDatabase(env.DB).selectFrom("direct_message_requests")
    .select(["requester_user_id", "recipient_user_id", "status"]).where("room_id", "=", roomId).executeTakeFirst() ?? null;
}

export function requestView(request: DirectRequestState | null, userId: string, messageSent = false) {
  return {
    request_status: request?.status ?? null,
    request_role: request ? request.requester_user_id === userId ? "requester" as const : "recipient" as const : null,
    request_message_sent: Boolean(request && messageSent),
  };
}

export async function reserveMessageRequestQuota(env: Env, roomId: RoomId, requesterUserId: string, recipientUserId: string): Promise<void> {
  const db = createDatabase(env.DB); const now = Date.now();
  const existing = await db.selectFrom("message_request_reservations").select(["requester_user_id", "recipient_user_id"])
    .where("room_id", "=", roomId).executeTakeFirst();
  if (existing) {
    if (existing.requester_user_id !== requesterUserId || existing.recipient_user_id !== recipientUserId) {
      throw new HttpError(409, "MLS claim context is already reserved", "message_request_reservation_conflict");
    }
    return;
  }
  const inserted = await db.insertInto("message_request_reservations").values({
    room_id: roomId, requester_user_id: requesterUserId, recipient_user_id: recipientUserId, created_at: now, consumed_at: null,
  }).onConflict((conflict) => conflict.column("room_id").doNothing()).executeTakeFirst();
  if (inserted.numInsertedOrUpdatedRows !== 1n) return reserveMessageRequestQuota(env, roomId, requesterUserId, recipientUserId);
  const [pending, reserved] = await Promise.all([
    db.selectFrom("direct_message_requests").select(sql<number>`count(*)`.as("count"))
      .where("requester_user_id", "=", requesterUserId).where("status", "=", "pending").executeTakeFirstOrThrow(),
    db.selectFrom("message_request_reservations").select(sql<number>`count(*)`.as("count"))
      .where("requester_user_id", "=", requesterUserId).where("consumed_at", "is", null).executeTakeFirstOrThrow(),
  ]);
  if (Number(pending.count) + Number(reserved.count) > 20) {
    await db.deleteFrom("message_request_reservations").where("room_id", "=", roomId).where("consumed_at", "is", null).execute();
    throw new HttpError(429, "Too many pending message requests", "message_request_limit");
  }
  const windowStartedAt = Math.floor(now / 3_600_000) * 3_600_000;
  await db.insertInto("message_request_rate_windows").values({ requester_user_id: requesterUserId, window_started_at: windowStartedAt, request_count: 1 })
    .onConflict((conflict) => conflict.columns(["requester_user_id", "window_started_at"])
      .doUpdateSet({ request_count: sql<number>`request_count + 1` })).execute();
  const window = await db.selectFrom("message_request_rate_windows").select("request_count")
    .where("requester_user_id", "=", requesterUserId).where("window_started_at", "=", windowStartedAt).executeTakeFirstOrThrow();
  if (window.request_count > 10) {
    await batch(env.DB, [
      db.deleteFrom("message_request_reservations").where("room_id", "=", roomId).where("consumed_at", "is", null),
      db.updateTable("message_request_rate_windows").set({ request_count: sql<number>`max(0, request_count - 1)` })
        .where("requester_user_id", "=", requesterUserId).where("window_started_at", "=", windowStartedAt),
    ]);
    throw new HttpError(429, "Message request rate limit exceeded", "message_request_rate_limited");
  }
}

export async function invitationPolicy(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB);
  if (request.method === "GET") {
    const user = await db.selectFrom("users").select("invitation_policy").where("user_id", "=", auth.userId).executeTakeFirstOrThrow();
    return json({ invitation_policy: user.invitation_policy });
  }
  const body = await readJson(request, 2_048); const policy = body.invitation_policy;
  if (policy !== "everyone" && policy !== "shared_rooms" && policy !== "nobody") throw new HttpError(400, "Invalid invitation policy", "invalid_invitation_policy");
  await db.updateTable("users").set({ invitation_policy: policy as InvitationPolicy }).where("user_id", "=", auth.userId).execute();
  return json({ invitation_policy: policy });
}

export async function assertNoBlockedPair(env: Env, userIds: string[]): Promise<void> {
  if (userIds.length < 2) return;
  const row = await createDatabase(env.DB).selectFrom("user_blocks").select("blocker_user_id")
    .where("blocker_user_id", "in", userIds).where("blocked_user_id", "in", userIds).executeTakeFirst();
  if (row) throw new HttpError(403, "Interaction is not available", "interaction_not_allowed");
}

export async function directRoomBlocked(env: Env, roomId: string): Promise<boolean> {
  const db = createDatabase(env.DB);
  const room = await db.selectFrom("rooms").select("kind").where("room_id", "=", roomId).executeTakeFirst();
  if (room?.kind !== "direct") return false;
  const members = await db.selectFrom("room_members").select("user_id").where("room_id", "=", roomId).where("removed_at", "is", null).limit(2).execute();
  return members.length === 2 && interactionBlocked(env, members[0].user_id, members[1].user_id);
}

export async function setUserBlock(env: Env, auth: AuthContext, targetUserId: UserId, blocked: boolean): Promise<Response> {
  requireUser(auth);
  targetUserId = await resolveAddress(targetUserId, env);
  if (targetUserId === auth.userId) throw new HttpError(400, "A user cannot block itself", "invalid_block_target");
  const db = createDatabase(env.DB);
  if (!(await db.selectFrom("users").select("user_id").where("user_id", "=", targetUserId).where("deletion_requested_at", "is", null).where("deleted_at", "is", null).executeTakeFirst())) throw new HttpError(404, "User not found", "user_not_found");
  if (blocked) {
    await db.insertInto("user_blocks").values({ blocker_user_id: auth.userId, blocked_user_id: targetUserId, created_at: Date.now() })
      .onConflict((conflict) => conflict.columns(["blocker_user_id", "blocked_user_id"]).doNothing()).execute();
    const directRooms = await db.selectFrom("rooms as r")
      .innerJoin("room_members as mine", (join) => join.onRef("mine.room_id", "=", "r.room_id").on("mine.user_id", "=", auth.userId).on("mine.removed_at", "is", null))
      .innerJoin("room_members as theirs", (join) => join.onRef("theirs.room_id", "=", "r.room_id").on("theirs.user_id", "=", targetUserId).on("theirs.removed_at", "is", null))
      .select("r.room_id").where("r.kind", "=", "direct").execute();
    await Promise.all(directRooms.flatMap((room) => [
      env.ROOMS.getByName(room.room_id).closeUserSockets(auth.userId),
      env.ROOMS.getByName(room.room_id).closeUserSockets(targetUserId),
    ]));
  } else {
    await db.deleteFrom("user_blocks").where("blocker_user_id", "=", auth.userId).where("blocked_user_id", "=", targetUserId).execute();
  }
  return new Response(null, { status: 204 });
}

export async function listBlockedUsers(url: URL, env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const requestedLimit = Number(url.searchParams.get("limit") ?? 50);
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) throw new HttpError(400, "Invalid limit", "invalid_input");
  const cursor = url.searchParams.get("cursor");
  if (cursor && (!isNamespacedUserId(cursor) || !localDomain(cursor.slice(cursor.lastIndexOf(":") + 1), env))) {
    throw new HttpError(400, "Invalid cursor", "invalid_input");
  }
  const db = createDatabase(env.DB);
  let query = db.selectFrom("user_blocks as block")
    .innerJoin("users as blocked", "blocked.user_id", "block.blocked_user_id")
    .select(["blocked.user_id", "blocked.display_name", "blocked.avatar_id", "block.created_at as blocked_at"])
    .where("block.blocker_user_id", "=", auth.userId)
    .orderBy("block.blocked_user_id")
    .limit(requestedLimit + 1);
  if (cursor) query = query.where("block.blocked_user_id", ">", cursor);
  const rows = await query.execute();
  const hasMore = rows.length > requestedLimit;
  const page = hasMore ? rows.slice(0, requestedLimit) : rows;
  return json({
    users: page.map(({ avatar_id, ...user }) => ({ ...user, avatar_url: avatarUrl(avatar_id) })),
    next_cursor: hasMore ? page.at(-1)?.user_id ?? null : null,
  });
}

export async function cleanupMessageRequestRateWindows(env: Env): Promise<number> {
  const db = createDatabase(env.DB); const now = Date.now();
  const [windows, reservations] = await batch(env.DB, [
    db.deleteFrom("message_request_rate_windows").where("window_started_at", "<", now - 48 * 60 * 60 * 1_000),
    db.deleteFrom("message_request_reservations").where((eb) => eb.or([
      eb.and([eb("consumed_at", "is", null), eb("created_at", "<", now - ABANDONED_KEY_PACKAGE_TTL_MS)]),
      eb("created_at", "<", now - CONSUMED_KEY_PACKAGE_TTL_MS),
    ])),
  ]);
  return Number((windows.numAffectedRows ?? 0n) + (reservations.numAffectedRows ?? 0n));
}

export function requestResolution(db: ReturnType<typeof createDatabase>, roomId: string, participants: string[], status: "accepted" | "rejected", now: number) {
  return [
    db.updateTable("direct_message_requests").set({ status, resolved_at: now }).where("room_id", "=", roomId).where("status", "=", "pending"),
    ...participants.map((userId) => db.insertInto("sync_log").values({
      recipient_user_id: userId, kind: "room.event.available", room_id: roomId, seq: null,
      event_id: `request:${roomId}:${status}`, payload: JSON.stringify({ type: "message_request.updated", room_id: roomId, status }), created_at: now,
    })),
  ];
}
