import { HttpError } from "./http";
import { listDevices, registerDevice, createBackupCheckpoint } from "./devices";
import { previewDevicePairingCode, approveDeviceLink, previewDeviceLink, cancelDeviceLinkForAccount, uploadDeviceLinkAccountCredential, createDeviceLinkHistoryTransfer, uploadDeviceLinkHistoryShard, commitDeviceLinkRoom } from "./device-links";
import { isNamespacedRoomId } from "@edgechat/protocol";
import { requireUser } from "./access";
import { pairingPasskey } from "./passkeys";
import { revokeDevice, listDeviceRevocations, prepareDeviceRevocation, commitDeviceRevocation } from "./revocations";
import { keyPackageStatus, uploadKeyPackages, claimMlsKeyPackages } from "./key-packages";
import { history } from "./history";
import type { AuthenticatedRequest } from "./router";

export async function deviceRoutes({ request, env, auth, path }: AuthenticatedRequest): Promise<Response | undefined> {
  if (path === "/api/v1/devices" && request.method === "GET") { requireUser(auth); return listDevices(env, auth.userId); }
  if (path === "/api/v1/devices" && request.method === "POST") { requireUser(auth); return registerDevice(request, env, auth); }
  const devicePairingCode = path.match(/^\/api\/v1\/device-links\/code\/([2-9A-HJ-NP-Z]{8})$/);
  if (devicePairingCode && request.method === "GET") return previewDevicePairingCode(request, env, auth, devicePairingCode[1]!);
  const pairingAssertion = path.match(/^\/api\/v1\/device-links\/([^/]+)\/passkey(\/options)?$/);
  if (pairingAssertion && request.method === "POST") {
    requireUser(auth);
    const linkId = decodeURIComponent(pairingAssertion[1]);
    const options = await pairingPasskey(request, env, auth, linkId, Boolean(pairingAssertion[2]));
    return options ?? approveDeviceLink(env, auth, linkId, true);
  }
  const deviceLink = path.match(/^\/api\/v1\/device-links\/([^/]+)$/);
  if (deviceLink && request.method === "GET") return previewDeviceLink(env, auth, decodeURIComponent(deviceLink[1]));
  if (deviceLink && request.method === "POST") return approveDeviceLink(env, auth, decodeURIComponent(deviceLink[1]));
  if (deviceLink && request.method === "DELETE") return cancelDeviceLinkForAccount(env, auth, decodeURIComponent(deviceLink[1]));
  const deviceLinkAccountCredential = path.match(/^\/api\/v1\/device-links\/([^/]+)\/account-credential$/);
  if (deviceLinkAccountCredential && request.method === "PUT") return uploadDeviceLinkAccountCredential(request, env, auth, decodeURIComponent(deviceLinkAccountCredential[1]));
  const deviceLinkHistoryManifest = path.match(/^\/api\/v1\/device-links\/([^/]+)\/history\/manifest$/);
  if (deviceLinkHistoryManifest && request.method === "PUT") return createDeviceLinkHistoryTransfer(request, env, auth, decodeURIComponent(deviceLinkHistoryManifest[1]));
  const deviceLinkHistoryShard = path.match(/^\/api\/v1\/device-links\/([^/]+)\/history\/shards\/(\d+)$/);
  if (deviceLinkHistoryShard && request.method === "PUT") return uploadDeviceLinkHistoryShard(request, env, auth, decodeURIComponent(deviceLinkHistoryShard[1]), Number(deviceLinkHistoryShard[2]));
  const deviceLinkRoom = path.match(/^\/api\/v1\/device-links\/([^/]+)\/rooms\/([^/]+)$/);
  if (deviceLinkRoom && request.method === "POST") {
    const roomId = decodeURIComponent(deviceLinkRoom[2]);
    if (!isNamespacedRoomId(roomId)) throw new HttpError(400, "Invalid room ID", "invalid_room");
    return commitDeviceLinkRoom(request, env, auth, decodeURIComponent(deviceLinkRoom[1]), roomId);
  }
  if (path === "/api/v1/devices/backup-checkpoints" && request.method === "POST") return createBackupCheckpoint(env, auth);
  const deviceDelete = path.match(/^\/api\/v1\/devices\/([^/]+)$/);
  if (deviceDelete && request.method === "DELETE") { requireUser(auth); return revokeDevice(env, auth, decodeURIComponent(deviceDelete[1])); }
  if (path === "/api/v1/device-revocations" && request.method === "GET") { requireUser(auth); return listDeviceRevocations(env, auth); }
  const deviceRevocationPrepare = path.match(/^\/api\/v1\/devices\/([^/]+)\/revocations$/);
  if (deviceRevocationPrepare && request.method === "POST") { requireUser(auth); return prepareDeviceRevocation(env, auth, decodeURIComponent(deviceRevocationPrepare[1])); }
  const deviceRevocationCommit = path.match(/^\/api\/v1\/device-revocations\/([^/]+)\/rooms\/([^/]+)$/);
  if (deviceRevocationCommit && request.method === "POST") {
    requireUser(auth);
    const roomId = decodeURIComponent(deviceRevocationCommit[2]);
    if (!isNamespacedRoomId(roomId)) throw new HttpError(400, "Invalid room ID", "invalid_room");
    return commitDeviceRevocation(request, env, auth, decodeURIComponent(deviceRevocationCommit[1]), roomId);
  }
  if (path === "/api/v1/mls/key-packages" && request.method === "GET") return keyPackageStatus(env, auth);
  if (path === "/api/v1/mls/key-packages" && request.method === "POST") return uploadKeyPackages(request, env, auth);
  if (path === "/api/v1/mls/key-packages/claim" && request.method === "POST") return claimMlsKeyPackages(request, env, auth);
}
