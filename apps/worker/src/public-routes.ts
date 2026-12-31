import { previewChatInvite } from "./chat-invites";
import { type Env } from "./env";
import { publicProfileAvatar } from "./profiles";
import { register, registerOpaqueAccount, login, issueDeviceSessionChallenge, claimDeviceSession, issuePasskeyAuthenticationOptions, loginWithPasskey } from "./sessions";
import { createAccountAppeal, accountAppealStatus } from "./appeals";
import { readJson, json } from "./http";
import { limitUnauthenticatedRequest, limitUnauthenticatedIpRequest } from "./abuse";
import { renewPushSubscription } from "./subscriptions";
import { checkBackupRestore } from "./devices";
import { createDeviceLink, deviceLinkStatus, uploadDeviceLinkPackages, claimDeviceLink, cancelDeviceLinkBySecret, downloadDeviceLinkHistoryShard, acknowledgeDeviceLinkHistoryShard } from "./device-links";
import { registrationMode } from "./registration";
import { protocolCapabilities } from "./protocol";
import { history } from "./history";

export async function publicRoutes(request: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response | undefined> {
  const path = url.pathname;
  if (path === "/api/v1/chat-invites/preview" && request.method === "POST") return previewChatInvite(request, env);
  const publicAvatar = path.match(/^\/avatars\/([A-Za-z0-9_-]{24})\.webp$/);
  if (publicAvatar && request.method === "GET") return publicProfileAvatar(env, publicAvatar[1]);
  if (!path.startsWith("/api/")) return env.ASSETS.fetch(request);
  if (path === "/api/v1/register" && request.method === "POST") return register(request, env);
  if (path === "/api/v1/register/opaque" && request.method === "POST") return registerOpaqueAccount(request, env);
  if (path === "/api/v1/login" && request.method === "POST") return login(request, env);
  if (path === "/api/v1/device-sessions/challenge" && request.method === "POST") return issueDeviceSessionChallenge(request, env);
  if (path === "/api/v1/device-sessions" && request.method === "POST") return claimDeviceSession(request, env);
  if (path === "/api/v1/passkeys/authentication/options" && request.method === "POST") return issuePasskeyAuthenticationOptions(request, env);
  if (path === "/api/v1/passkeys/authentication" && request.method === "POST") return loginWithPasskey(request, env);
  if (path === "/api/v1/appeals" && request.method === "POST") return createAccountAppeal(request, env);
  const publicAppeal = path.match(/^\/api\/v1\/appeals\/([^/]+)$/);
  if (publicAppeal && request.method === "GET") return accountAppealStatus(request, env, decodeURIComponent(publicAppeal[1]));
  if (path === "/api/v1/push/renew" && request.method === "POST") {
    const body = await readJson(request);
    await limitUnauthenticatedRequest(request, env, "push-renew", typeof body.renewal_token === "string" ? body.renewal_token : "missing");
    return renewPushSubscription(body, env);
  }
  if (path === "/api/v1/backup-restores/check" && request.method === "POST") { await limitUnauthenticatedIpRequest(request, env); return checkBackupRestore(request, env); }
  if (path === "/api/v1/device-links" && request.method === "POST") { await limitUnauthenticatedIpRequest(request, env); return createDeviceLink(request, env); }
  const publicDeviceLink = path.match(/^\/api\/v1\/device-links\/([^/]+)\/(status|key-packages|claim)$/);
  if (publicDeviceLink) {
    const linkId = decodeURIComponent(publicDeviceLink[1]);
    await limitUnauthenticatedRequest(request, env, "device-link", linkId);
    if (publicDeviceLink[2] === "status" && request.method === "GET") return deviceLinkStatus(request, env, linkId);
    if (publicDeviceLink[2] === "key-packages" && request.method === "POST") return uploadDeviceLinkPackages(request, env, linkId);
    if (publicDeviceLink[2] === "claim" && request.method === "POST") return claimDeviceLink(request, env, linkId, ctx);
  }
  const publicDeviceLinkCancel = path.match(/^\/api\/v1\/device-links\/([^/]+)\/cancel$/);
  if (publicDeviceLinkCancel && request.method === "DELETE") {
    const linkId = decodeURIComponent(publicDeviceLinkCancel[1]);
    await limitUnauthenticatedRequest(request, env, "device-link", linkId);
    return cancelDeviceLinkBySecret(request, env, linkId);
  }
  const publicDeviceLinkHistoryShard = path.match(/^\/api\/v1\/device-links\/([^/]+)\/history\/shards\/(\d+)$/);
  if (publicDeviceLinkHistoryShard && (request.method === "GET" || request.method === "DELETE")) {
    const linkId = decodeURIComponent(publicDeviceLinkHistoryShard[1]);
    await limitUnauthenticatedRequest(request, env, "device-link", linkId);
    const shardIndex = Number(publicDeviceLinkHistoryShard[2]);
    return request.method === "GET" ? downloadDeviceLinkHistoryShard(request, env, linkId, shardIndex, ctx) : acknowledgeDeviceLinkHistoryShard(request, env, linkId, shardIndex);
  }
  if (path === "/api/v1/registration" && request.method === "GET") return json({ mode: registrationMode(env) });
  if (path === "/api/v1/health" && request.method === "GET") return json({ ok: true, server_name: env.SERVER_NAME, federation: false, registration: registrationMode(env), protocol: protocolCapabilities(env) });
}
