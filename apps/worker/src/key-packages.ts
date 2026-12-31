import { authorizedChatInvite } from "./chat-invites";
import { HttpError, sha256, randomId, readJson, stringField, json } from "./http";
import { createDatabase } from "./database";
import { type Env, type AuthContext } from "./env";
import { type RoomId, isNamespacedRoomId, type UserId } from "@edgechat/protocol";
import { assertLocalId, resolveAddresses } from "./identity-domain";
import { memberRole, assertNoBlockedPair, invitationAllowed, hasEstablishedRelationship, reserveMessageRequestQuota } from "./room-access";
import { batch } from "@sundoge/kysely-d1";
import { sql } from "kysely";
import { requireUser } from "./access";
import { MLS_KEY_PACKAGE_LOW_WATER, MLS_KEY_PACKAGE_TARGET, MLS_KEY_PACKAGE_ACTIVE_LIMIT, ABANDONED_KEY_PACKAGE_TTL_MS, CONSUMED_KEY_PACKAGE_TTL_MS } from "./limits";

export function mlsKeyPackages(body: Record<string, unknown>): string[] {
  const packages = body.mls_key_packages;
  if (!Array.isArray(packages) || packages.length < 1 || packages.length > 50 || packages.some((value) => typeof value !== "string" || value.length < 100 || value.length > 20_000 || !/^[A-Za-z0-9_-]+$/.test(value))) {
    throw new HttpError(400, "1-50 MLS KeyPackages are required", "invalid_mls_key_packages");
  }
  return packages as string[];
}

export async function keyPackageInserts(db: ReturnType<typeof createDatabase>, deviceId: string, packages: string[], now: number) {
  const fingerprints = await Promise.all(packages.map(sha256));
  return packages.map((keyPackage, index) => db.insertInto("device_key_packages").values({
    package_id: randomId(18), device_id: deviceId, key_package: keyPackage, key_package_fingerprint: fingerprints[index],
    created_at: now, claimed_at: null, claimed_by_device_id: null, claim_context: null, consumed_room_id: null,
  }).onConflict((conflict) => conflict.doNothing()));
}

export async function claimMlsKeyPackages(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const body = await readJson(request);
  const claimContext = stringField(body, "room_id", 180) as RoomId;
  if (!isNamespacedRoomId(claimContext)) throw new HttpError(400, "Invalid MLS claim context", "invalid_room");
  assertLocalId(claimContext, "!", env);
  const rawIds = Array.isArray(body.user_ids) ? body.user_ids.filter((value): value is string => typeof value === "string") : [];
  if (rawIds.length > 32) throw new HttpError(400, "Too many members", "invalid_members");
  const requested = await resolveAddresses(rawIds, env);
  if (auth.actor === "bot" && auth.botRoomId) throw new HttpError(403, "Bot provisioning capability has already been consumed", "bot_provisioned");
  if (auth.actor === "bot" && requested.some((id) => id !== auth.userId)) throw new HttpError(403, "Personal bots may only claim their owner's devices", "bot_owner_scope");
  const db = createDatabase(env.DB);
  const existingRoom = await db.selectFrom("rooms").select(["kind", "purpose"]).where("room_id", "=", claimContext).executeTakeFirst();
  if (existingRoom) {
    if (auth.actor !== "user" || existingRoom.kind !== "group" || existingRoom.purpose !== "chat" || await memberRole(env, claimContext, auth.userId) !== "owner") {
      throw new HttpError(403, "Only the group owner may claim packages for a new member", "forbidden");
    }
    if (new Set(requested).size !== 1 || requested[0] === auth.userId) throw new HttpError(400, "Exactly one new group member is required", "invalid_members");
    const membership = await db.selectFrom("room_members").select("removed_at").where("room_id", "=", claimContext).where("user_id", "=", requested[0] as UserId).executeTakeFirst();
    if (membership?.removed_at === null) throw new HttpError(409, "User is already a member", "membership_conflict");
  }
  const userIds = Array.from(new Set(existingRoom ? requested : [auth.userId, ...requested])) as UserId[];
  if (userIds.length < 1 || userIds.length > 32) throw new HttpError(400, "Invalid MLS member list", "invalid_members");
  userIds.forEach((id) => assertLocalId(id, "@", env));
  const policyParticipants = existingRoom
    ? [...(await db.selectFrom("room_members").select("user_id").where("room_id", "=", claimContext).where("removed_at", "is", null).execute()).map((member) => member.user_id), ...userIds]
    : userIds;
  await assertNoBlockedPair(env, policyParticipants);
  const chatInvite = await authorizedChatInvite(env, auth, body.chat_invite_id, userIds, !existingRoom);
  const deniedInvitee = !chatInvite && (await Promise.all(userIds.filter((userId) => userId !== auth.userId)
    .map(async (userId) => ({ userId, allowed: await invitationAllowed(env, auth.userId, userId) })))).find((entry) => !entry.allowed);
  if (deniedInvitee) throw new HttpError(403, "A user does not accept invitations from this account", "invitation_not_allowed");
  const unknownInvitees = auth.actor === "user" ? (await Promise.all(userIds.filter((userId) => userId !== auth.userId)
    .map(async (userId) => ({ userId, known: await hasEstablishedRelationship(env, auth.userId, userId) })))).filter((entry) => !entry.known) : [];
  if ((existingRoom || userIds.length > 2) && unknownInvitees.length) {
    throw new HttpError(403, "Create direct message requests before inviting unknown users to a group", "group_invitation_requires_contact");
  }
  const devices = await db.selectFrom("devices").select(["device_id", "user_id"]).where("user_id", "in", userIds).where("kind", "=", "user").where("revoked_at", "is", null).where("device_id", "!=", auth.deviceId).execute();
  const claimed: Array<{ package_id: string; device_id: string; user_id: string; key_package: string; reserve: boolean }> = [];
  for (const device of devices) {
    const existing = await db.selectFrom("device_key_packages").select(["package_id", "key_package"])
      .where("device_id", "=", device.device_id).where("claimed_by_device_id", "=", auth.deviceId)
      .where("claim_context", "=", claimContext).where("consumed_room_id", "is", null).executeTakeFirst();
    if (existing) {
      claimed.push({ ...existing, device_id: device.device_id, user_id: device.user_id, reserve: false });
      continue;
    }
    const keyPackage = await db.selectFrom("device_key_packages").select(["package_id", "key_package"])
      .where("device_id", "=", device.device_id).where("claimed_at", "is", null).orderBy("created_at").executeTakeFirst();
    if (!keyPackage) throw new HttpError(409, `Device ${device.device_id} has no MLS KeyPackage`, "mls_key_package_exhausted");
    claimed.push({ ...keyPackage, device_id: device.device_id, user_id: device.user_id, reserve: true });
  }
  const requestTarget = userIds.length === 2 ? unknownInvitees[0]?.userId ?? null : null;
  if (requestTarget) {
    await reserveMessageRequestQuota(env, claimContext, auth.userId, requestTarget);
  }
  const now = Date.now();
  const pendingReservations = claimed.filter((item) => item.reserve);
  let reservations: Awaited<ReturnType<typeof batch>> = [];
  try {
    reservations = pendingReservations.length ? await batch(env.DB, pendingReservations.map((item) => db.updateTable("device_key_packages").set({ claimed_at: now, claimed_by_device_id: auth.deviceId, claim_context: claimContext })
      .where("package_id", "=", item.package_id).where("claimed_at", "is", null))) : [];
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) throw new HttpError(409, "MLS KeyPackage claim raced; retry the same room", "mls_key_package_race");
    throw error;
  }
  if (reservations.some((result) => result.numAffectedRows !== 1n)) throw new HttpError(409, "MLS KeyPackage was claimed concurrently; retry", "mls_key_package_race");
  return json({ key_packages: claimed.map(({ package_id, reserve: _reserve, ...item }) => ({ ...item, claim_id: package_id })) });
}

async function keyPackageCounts(env: Env, deviceId: string): Promise<{ available: number; claimed: number; active: number }> {
  const db = createDatabase(env.DB);
  const [available, claimed, active] = await Promise.all([
    db.selectFrom("device_key_packages").select(sql<number>`count(*)`.as("count"))
      .where("device_id", "=", deviceId).where("claimed_at", "is", null).where("consumed_room_id", "is", null).executeTakeFirstOrThrow(),
    db.selectFrom("device_key_packages").select(sql<number>`count(*)`.as("count"))
      .where("device_id", "=", deviceId).where("claimed_at", "is not", null).where("consumed_room_id", "is", null).executeTakeFirstOrThrow(),
    db.selectFrom("device_key_packages").select(sql<number>`count(*)`.as("count"))
      .where("device_id", "=", deviceId).where("consumed_room_id", "is", null).executeTakeFirstOrThrow(),
  ]);
  return { available: Number(available.count), claimed: Number(claimed.count), active: Number(active.count) };
}

export async function keyPackageStatus(env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const counts = await keyPackageCounts(env, auth.deviceId);
  return json({ ...counts, low_water: MLS_KEY_PACKAGE_LOW_WATER, target: MLS_KEY_PACKAGE_TARGET, active_limit: MLS_KEY_PACKAGE_ACTIVE_LIMIT });
}

export async function uploadKeyPackages(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const body = await readJson(request, 1_100_000);
  const requested = mlsKeyPackages(body);
  const db = createDatabase(env.DB);
  const before = await keyPackageCounts(env, auth.deviceId);
  const capacity = Math.max(0, MLS_KEY_PACKAGE_ACTIVE_LIMIT - before.active);
  if (!capacity) return json({ uploaded: 0, ...before, low_water: MLS_KEY_PACKAGE_LOW_WATER, target: MLS_KEY_PACKAGE_TARGET, active_limit: MLS_KEY_PACKAGE_ACTIVE_LIMIT });
  const candidates = Array.from(new Set(requested)).slice(0, capacity);
  const existing = candidates.length ? await db.selectFrom("device_key_packages").select("key_package")
    .where("device_id", "=", auth.deviceId).where("key_package", "in", candidates).execute() : [];
  const existingValues = new Set(existing.map((item) => item.key_package));
  const fresh = candidates.filter((item) => !existingValues.has(item));
  const results = fresh.length ? await batch(env.DB, await keyPackageInserts(db, auth.deviceId, fresh, Date.now())) : [];
  const uploaded = results.reduce((total, result) => total + Number(result.numAffectedRows), 0);
  const after = await keyPackageCounts(env, auth.deviceId);
  return json({ uploaded, ...after, low_water: MLS_KEY_PACKAGE_LOW_WATER, target: MLS_KEY_PACKAGE_TARGET, active_limit: MLS_KEY_PACKAGE_ACTIVE_LIMIT }, 201);
}

export async function cleanupExpiredKeyPackages(env: Env): Promise<number> {
  const db = createDatabase(env.DB);
  const now = Date.now();
  const [abandoned, consumed] = await batch(env.DB, [
    db.deleteFrom("device_key_packages").where("claimed_at", "is not", null).where("claimed_at", "<", now - ABANDONED_KEY_PACKAGE_TTL_MS).where("consumed_room_id", "is", null),
    db.deleteFrom("device_key_packages").where("consumed_room_id", "is not", null).where("claimed_at", "<", now - CONSUMED_KEY_PACKAGE_TTL_MS),
  ]);
  return Number((abandoned.numAffectedRows ?? 0n) + (consumed.numAffectedRows ?? 0n));
}
