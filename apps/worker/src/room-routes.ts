import { readJson, stringField, HttpError } from "./http";
import { listRoomDevices, listRoomSigningKeys } from "./devices";
import { isNamespacedRoomId, type UserId } from "@edgechat/protocol";
import { requireUser, requireBotRoom } from "./access";
import { listRoomPeerRecoveries, roomPeerRecoveryStatus, cancelRoomPeerRecovery, claimRoomPeerRecovery, uploadRoomPeerRecovery, downloadRoomPeerRecovery, acknowledgeRoomPeerRecovery, createRoomPeerRecovery } from "./peer-recovery";
import { listRooms, createRoom, roomLeaveTasks, getRoom, setRoomLeaveRequest, setRoomNotificationPreference, setGroupMemberHidden, resolveMessageRequest, reportMessageRequest, changeMember } from "./rooms";
import { encryptedDrafts, putEncryptedDraft } from "./drafts";
import { sendEvent } from "./events";
import { history, archivePlan } from "./history";
import type { AuthenticatedRequest } from "./router";

export async function roomRoutes({ request, env, auth, path, url, ctx }: AuthenticatedRequest): Promise<Response | undefined> {
  if (path === "/api/v1/peer-recoveries" && request.method === "GET") return listRoomPeerRecoveries(env, auth);
  const peerRecovery = path.match(/^\/api\/v1\/peer-recoveries\/([^/]+)$/);
  if (peerRecovery && request.method === "GET") return roomPeerRecoveryStatus(env, auth, decodeURIComponent(peerRecovery[1]));
  if (peerRecovery && request.method === "DELETE") return cancelRoomPeerRecovery(env, auth, decodeURIComponent(peerRecovery[1]));
  const peerRecoveryClaim = path.match(/^\/api\/v1\/peer-recoveries\/([^/]+)\/claim$/);
  if (peerRecoveryClaim && request.method === "POST") return claimRoomPeerRecovery(env, auth, decodeURIComponent(peerRecoveryClaim[1]));
  const peerRecoveryBundle = path.match(/^\/api\/v1\/peer-recoveries\/([^/]+)\/bundle$/);
  if (peerRecoveryBundle) {
    const recoveryId = decodeURIComponent(peerRecoveryBundle[1]);
    if (request.method === "PUT") return uploadRoomPeerRecovery(request, env, auth, recoveryId, ctx);
    if (request.method === "GET") return downloadRoomPeerRecovery(env, auth, recoveryId, ctx);
    if (request.method === "DELETE") return acknowledgeRoomPeerRecovery(env, auth, recoveryId);
  }
  const roomPeerRecovery = path.match(/^\/api\/v1\/rooms\/([^/]+)\/peer-recovery$/);
  if (roomPeerRecovery && request.method === "POST") {
    const roomId = decodeURIComponent(roomPeerRecovery[1]);
    if (!isNamespacedRoomId(roomId)) throw new HttpError(400, "Invalid room ID", "invalid_room");
    return createRoomPeerRecovery(request, env, auth, roomId, ctx);
  }
  if (path === "/api/v1/rooms" && request.method === "GET") return listRooms(env, auth);
  if (path === "/api/v1/rooms" && request.method === "POST") return createRoom(request, env, auth);
  if (path === "/api/v1/room-leave-tasks" && request.method === "GET") return roomLeaveTasks(env, auth);
  if (path === "/api/v1/drafts" && request.method === "GET") return encryptedDrafts(url, env, auth);
  const roomMatch = path.match(/^\/api\/v1\/rooms\/([^/]+)$/);
  if (roomMatch && request.method === "GET") { const id = decodeURIComponent(roomMatch[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room"); requireBotRoom(auth, id); return getRoom(env, auth, id); }
  const roomLeave = path.match(/^\/api\/v1\/rooms\/([^/]+)\/leave$/);
  if (roomLeave && (request.method === "POST" || request.method === "DELETE")) {
    const id = decodeURIComponent(roomLeave[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room");
    return setRoomLeaveRequest(env, auth, id, request.method === "POST", ctx);
  }
  const roomDevices = path.match(/^\/api\/v1\/rooms\/([^/]+)\/devices$/);
  if (roomDevices && request.method === "GET") { requireUser(auth); const id = decodeURIComponent(roomDevices[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room"); return listRoomDevices(env, auth, id); }
  const roomSigningKeys = path.match(/^\/api\/v1\/rooms\/([^/]+)\/signing-keys$/);
  if (roomSigningKeys && request.method === "GET") { requireUser(auth); const id = decodeURIComponent(roomSigningKeys[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room"); return listRoomSigningKeys(env, auth, id); }
  const roomPreference = path.match(/^\/api\/v1\/rooms\/([^/]+)\/preferences$/);
  if (roomPreference && request.method === "PUT") { const id = decodeURIComponent(roomPreference[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room"); return setRoomNotificationPreference(request, env, auth, id); }
  const hiddenMember = path.match(/^\/api\/v1\/rooms\/([^/]+)\/hidden-members\/(.+)$/);
  if (hiddenMember && (request.method === "PUT" || request.method === "DELETE")) {
    const id = decodeURIComponent(hiddenMember[1]); const userId = decodeURIComponent(hiddenMember[2]) as UserId;
    if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room");
    return setGroupMemberHidden(env, auth, id, userId, request.method === "PUT");
  }
  const roomRequestAccept = path.match(/^\/api\/v1\/rooms\/([^/]+)\/request\/accept$/);
  if (roomRequestAccept && request.method === "POST") { const id = decodeURIComponent(roomRequestAccept[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room"); return resolveMessageRequest(env, auth, id, "accepted"); }
  const roomRequest = path.match(/^\/api\/v1\/rooms\/([^/]+)\/request$/);
  if (roomRequest && request.method === "DELETE") { const id = decodeURIComponent(roomRequest[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room"); return resolveMessageRequest(env, auth, id, "rejected"); }
  const roomReport = path.match(/^\/api\/v1\/rooms\/([^/]+)\/report$/);
  if (roomReport && request.method === "POST") { const id = decodeURIComponent(roomReport[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room"); return reportMessageRequest(request, env, auth, id); }
  const roomDraft = path.match(/^\/api\/v1\/rooms\/([^/]+)\/draft$/);
  if (roomDraft && request.method === "PUT") { const id = decodeURIComponent(roomDraft[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room"); return putEncryptedDraft(request, env, auth, id); }
  const memberAdd = path.match(/^\/api\/v1\/rooms\/([^/]+)\/members$/);
  if (memberAdd && request.method === "POST") {
    requireUser(auth);
    const id = decodeURIComponent(memberAdd[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room");
    const body = await readJson(request, 512_000); const userId = stringField(body, "user_id", 128) as UserId;
    return changeMember(body, env, auth, id, userId, false);
  }
  const memberRemove = path.match(/^\/api\/v1\/rooms\/([^/]+)\/members\/(.+)$/);
  if (memberRemove && request.method === "DELETE") {
    requireUser(auth);
    const id = decodeURIComponent(memberRemove[1]); const userId = decodeURIComponent(memberRemove[2]) as UserId;
    if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room");
    return changeMember(await readJson(request, 512_000), env, auth, id, userId, true);
  }
  const eventMatch = path.match(/^\/api\/v1\/rooms\/([^/]+)\/events$/);
  if (eventMatch && request.method === "POST") { const id = decodeURIComponent(eventMatch[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room"); requireBotRoom(auth, id); return sendEvent(request, env, ctx, auth, id); }
  const historyMatch = path.match(/^\/api\/v1\/rooms\/([^/]+)\/history$/);
  if (historyMatch && request.method === "GET") { const id = decodeURIComponent(historyMatch[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room"); requireBotRoom(auth, id); return history(url, env, auth, id); }
  const archivePlanMatch = path.match(/^\/api\/v1\/rooms\/([^/]+)\/archive-plan$/);
  if (archivePlanMatch && request.method === "GET") { requireUser(auth); const id = decodeURIComponent(archivePlanMatch[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room"); return archivePlan(url, env, auth, id); }
}
