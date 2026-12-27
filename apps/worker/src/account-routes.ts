import { avatarUrl, userProfile, updateUserProfile, uploadProfileAvatar, deleteProfileAvatar } from "./profiles";
import { changePassword } from "./sessions";
import { json, HttpError } from "./http";
import { listDevices } from "./devices";
import { sessionCapabilities } from "./protocol";
import { requireOperator, createRegistrationInvite } from "./operator";
import { createDatabase } from "./database";
import { resolveAddress, localAddress } from "./identity-domain";
import { isNamespacedRoomId, type UserId } from "@edgechat/protocol";
import { accountRemovalTasks, accountExport, accountExportRooms, accountExportEvents, accountExportObjects, accountExportDrafts } from "./account";
import { requireUser } from "./access";
import { invitePasskeyOptions, verifyInvitePasskey } from "./invite-passkeys";
import { listPasskeys, passkeyRegistrationOptions, registerPasskey, deletePasskey } from "./passkeys";
import { commitAccountRemoval } from "./revocations";
import { storageUsage } from "./storage-ledger";
import { invitationPolicy, listBlockedUsers, setUserBlock } from "./room-access";
import { listBots, createBot, revokeBot } from "./capabilities";
import type { AuthenticatedRequest } from "./router";

export async function accountRoutes({ request, env, auth, path, url }: AuthenticatedRequest): Promise<Response | undefined> {
  const inviteKey = path.match(/^\/api\/v1\/invite-passkey\/(enroll|issue)(\/options)?$/);
  if (inviteKey && request.method === "POST") {
    requireUser(auth);
    const purpose = inviteKey[1] === "enroll" ? "enroll" : "issue";
    if (purpose === "enroll") await requireOperator(request, env, "x-edgechat-operator");
    if (inviteKey[2]) return invitePasskeyOptions(request, env, auth, purpose);
    await verifyInvitePasskey(request, env, auth, purpose);
    return purpose === "enroll" ? json({ enrolled: true }) : createRegistrationInvite(env, "", 1, Date.now() + 7 * 86_400_000);
  }
  if (path === "/api/v1/account-removals" && request.method === "GET") return accountRemovalTasks(env, auth);
  if (path === "/api/v1/account/password" && request.method === "PUT") return changePassword(request, env, auth);
  if (path === "/api/v1/passkeys" && request.method === "GET") { requireUser(auth); return listPasskeys(env, auth); }
  if (path === "/api/v1/passkeys/registration/options" && request.method === "POST") { requireUser(auth); return passkeyRegistrationOptions(request, env, auth); }
  if (path === "/api/v1/passkeys" && request.method === "POST") { requireUser(auth); return registerPasskey(request, env, auth); }
  const passkeyDelete = path.match(/^\/api\/v1\/passkeys\/([^/]+)$/);
  if (passkeyDelete && request.method === "DELETE") { requireUser(auth); return deletePasskey(request, env, auth, decodeURIComponent(passkeyDelete[1])); }
  const accountRemovalCommit = path.match(/^\/api\/v1\/account-removals\/([^/]+)\/rooms\/([^/]+)$/);
  if (accountRemovalCommit && request.method === "POST") {
    const roomId = decodeURIComponent(accountRemovalCommit[2]);
    if (!isNamespacedRoomId(roomId)) throw new HttpError(400, "Invalid room ID", "invalid_room");
    return commitAccountRemoval(request, env, auth, decodeURIComponent(accountRemovalCommit[1]), roomId);
  }
  if (path === "/api/v1/me" && request.method === "GET") {
    const user = await createDatabase(env.DB).selectFrom("users").select(["user_id", "display_name", "avatar_id"]).where("user_id", "=", auth.userId).executeTakeFirstOrThrow();
    return json({ user_id: user.user_id, display_name: user.display_name, avatar_url: avatarUrl(user.avatar_id), device_id: auth.deviceId, server_name: env.SERVER_NAME, vapid_public_key: env.VAPID_PUBLIC_KEY, ...sessionCapabilities(env) });
  }
  if (path === "/api/v1/profile" && request.method === "GET") return userProfile(env, auth.userId);
  if (path === "/api/v1/profile" && request.method === "PUT") return updateUserProfile(request, env, auth);
  if (path === "/api/v1/profile/avatar" && request.method === "PUT") return uploadProfileAvatar(request, env, auth);
  if (path === "/api/v1/profile/avatar" && request.method === "DELETE") return deleteProfileAvatar(env, auth);
  if (path === "/api/v1/account/export" && request.method === "GET") return accountExport(env, auth);
  if (path === "/api/v1/account/export/rooms" && request.method === "GET") return accountExportRooms(env, auth, url);
  if (path === "/api/v1/account/export/events" && request.method === "GET") return accountExportEvents(env, auth, url);
  if (path === "/api/v1/account/export/objects" && request.method === "GET") return accountExportObjects(env, auth, url);
  if (path === "/api/v1/account/export/drafts" && request.method === "GET") return accountExportDrafts(env, auth, url);
  if (path === "/api/v1/storage" && request.method === "GET") return storageUsage(env, auth);
  if (path === "/api/v1/privacy" && (request.method === "GET" || request.method === "PUT")) return invitationPolicy(request, env, auth);
  if (path === "/api/v1/bots" && request.method === "GET") return listBots(env, auth);
  if (path === "/api/v1/bots" && request.method === "POST") return createBot(request, env, auth);
  const botDelete = path.match(/^\/api\/v1\/bots\/([^/]+)$/);
  if (botDelete && request.method === "DELETE") return revokeBot(env, auth, decodeURIComponent(botDelete[1]));
  const userDevices = path.match(/^\/api\/v1\/users\/(.+)\/devices$/);
  if (userDevices && request.method === "GET") { requireUser(auth); const userId = await resolveAddress(decodeURIComponent(userDevices[1]), env); return listDevices(env, userId); }
  const publicUserProfile = path.match(/^\/api\/v1\/users\/(.+)\/profile$/);
  if (publicUserProfile && request.method === "GET") { requireUser(auth); return userProfile(env, decodeURIComponent(publicUserProfile[1]) as UserId); }
  if (path === "/api/v1/users/blocked" && request.method === "GET") return listBlockedUsers(url, env, auth);
  const userBlock = path.match(/^\/api\/v1\/users\/(.+)\/block$/);
  if (userBlock && (request.method === "PUT" || request.method === "DELETE")) {
    const userId = decodeURIComponent(userBlock[1]) as UserId;
    return setUserBlock(env, auth, userId, request.method === "PUT");
  }
  if (path === "/api/v1/users" && request.method === "GET") {
    requireUser(auth);
    const query = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    const userId = localAddress(query, env) ? await resolveAddress(query, env) : null;
    if (!userId || userId === auth.userId) return json({ users: [] });
    const db = createDatabase(env.DB);
    const user = await db.selectFrom("users as candidate")
      .leftJoin("user_blocks as blocked_by_me", (join) => join
        .onRef("blocked_by_me.blocked_user_id", "=", "candidate.user_id")
        .on("blocked_by_me.blocker_user_id", "=", auth.userId))
      .leftJoin("user_blocks as blocked_me", (join) => join
        .onRef("blocked_me.blocker_user_id", "=", "candidate.user_id")
        .on("blocked_me.blocked_user_id", "=", auth.userId))
      .select(["candidate.user_id as user_id", "candidate.display_name as display_name", "candidate.avatar_id as avatar_id"])
      .where("candidate.user_id", "=", userId)
      .where("candidate.deletion_requested_at", "is", null)
      .where("candidate.deleted_at", "is", null)
      .where("blocked_by_me.blocker_user_id", "is", null)
      .where("blocked_me.blocker_user_id", "is", null)
      .executeTakeFirst();
    if (!user) return json({ users: [] });
    const { avatar_id, ...profile } = user;
    return json({ users: [{ ...profile, avatar_url: avatarUrl(avatar_id) }] });
  }
}
