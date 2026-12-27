import { type Env } from "./env";
import { login } from "./sessions";
import { readJson, json, stringField, HttpError } from "./http";
import { limitUnauthenticatedRequest } from "./abuse";
import { requireOperator, operatorReadiness, operatorStorage, operatorRooms, operatorReports, operatorAppeals, operatorLoginLocks, operatorRegistrationInvites, operatorCreateRegistrationInvite, operatorResolveReport, operatorResolveAppeal, operatorRoomRetention, operatorSetStorageLimit, operatorUnlockLogin, operatorRevokeRegistrationInvite } from "./operator";
import { createDatabase } from "./database";
import { resolveAddress } from "./identity-domain";
import { eventReceiptKeyStatus } from "./receipt";
import { isNamespacedRoomId, type UserId } from "@edgechat/protocol";

export async function operatorRoutes(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;
  await limitUnauthenticatedRequest(request, env, "operator", request.headers.get("authorization") ?? "missing");
  await requireOperator(request, env);
  if (path === "/api/v1/operator/readiness" && request.method === "GET") return operatorReadiness(env);
  if (path === "/api/v1/operator/storage" && request.method === "GET") return operatorStorage(url, env);
  if (path === "/api/v1/operator/rooms" && request.method === "GET") return operatorRooms(url, env);
  if (path === "/api/v1/operator/reports" && request.method === "GET") return operatorReports(url, env);
  if (path === "/api/v1/operator/appeals" && request.method === "GET") return operatorAppeals(url, env);
  if (path === "/api/v1/operator/login-locks" && request.method === "GET") return operatorLoginLocks(url, env);
  if (path === "/api/v1/operator/invite-passkeys" && request.method === "DELETE") {
    const body = await readJson(request, 2048);
    const db = createDatabase(env.DB);
    const userId = await resolveAddress(stringField(body, "user_id", 320), env);
    await db.deleteFrom("invite_passkey_grants").where("credential_id", "in",
      db.selectFrom("passkeys").select("credential_id").where("user_id", "=", userId)).execute();
    return json({ revoked: true });
  }
  if (path === "/api/v1/operator/invites" && request.method === "GET") return operatorRegistrationInvites(env);
  if (path === "/api/v1/operator/invites" && request.method === "POST") return operatorCreateRegistrationInvite(request, env);
  const reportResolution = path.match(/^\/api\/v1\/operator\/reports\/([^/]+)$/);
  if (reportResolution && request.method === "PUT") return operatorResolveReport(request, env, decodeURIComponent(reportResolution[1]));
  const appealResolution = path.match(/^\/api\/v1\/operator\/appeals\/([^/]+)$/);
  if (appealResolution && request.method === "PUT") return operatorResolveAppeal(request, env, decodeURIComponent(appealResolution[1]));
  if (path === "/api/v1/operator/event-receipt-keys" && request.method === "GET") return json(eventReceiptKeyStatus(env));
  const roomRetention = path.match(/^\/api\/v1\/operator\/rooms\/([^/]+)\/retention$/);
  if (roomRetention && (request.method === "GET" || request.method === "PUT")) {
    const roomId = decodeURIComponent(roomRetention[1]);
    if (!isNamespacedRoomId(roomId)) throw new HttpError(400, "Invalid room ID", "invalid_room");
    return operatorRoomRetention(request, env, roomId);
  }
  const userStorageLimit = path.match(/^\/api\/v1\/operator\/users\/(.+)\/storage-limit$/);
  if (userStorageLimit && (request.method === "PUT" || request.method === "DELETE")) {
    return operatorSetStorageLimit(request, env, decodeURIComponent(userStorageLimit[1]) as UserId, request.method === "DELETE");
  }
  const userLoginUnlock = path.match(/^\/api\/v1\/operator\/users\/(.+)\/login-unlock$/);
  if (userLoginUnlock && request.method === "POST") {
    return operatorUnlockLogin(request, env, decodeURIComponent(userLoginUnlock[1]) as UserId);
  }
  const registrationInvite = path.match(/^\/api\/v1\/operator\/invites\/([^/]+)$/);
  if (registrationInvite && request.method === "DELETE") return operatorRevokeRegistrationInvite(env, decodeURIComponent(registrationInvite[1]));
  throw new HttpError(404, "Not found", "not_found");
}
