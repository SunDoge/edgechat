import { type Env, type AuthContext } from "./env";
import { HttpError, sha256 } from "./http";
import { limitAuthenticatedRequest } from "./abuse";
import { createDatabase } from "./database";
import { type UserId } from "@edgechat/protocol";
import { authenticate } from "./auth";
import { requestAccountDeletion, accountDeletionStatus } from "./account";
import { accountRoutes } from "./account-routes";
import { deviceRoutes } from "./device-routes";
import { roomRoutes } from "./room-routes";
import { storageRoutes } from "./storage-routes";
import { realtimeRoutes } from "./realtime-routes";
import { publicRoutes } from "./public-routes";
import { operatorRoutes } from "./operator-routes";

export type AuthenticatedRequest = {
  request: Request;
  env: Env;
  ctx: ExecutionContext;
  url: URL;
  path: string;
  auth: AuthContext;
};

export async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const response = await publicRoutes(request, env, url, ctx);
  if (response) return response;
  if (path.startsWith("/api/v1/operator/")) return operatorRoutes(request, env, url);

  let auth: AuthContext;
  if (path === "/api/v1/ws" && request.method === "GET") {
    const ticket = url.searchParams.get("ticket");
    if (!ticket) throw new HttpError(401, "WebSocket ticket required", "unauthorized");
    const db = createDatabase(env.DB);
    const ticketHash = await sha256(ticket);
    const row = await db.selectFrom("ws_tickets as wt").innerJoin("devices as d", "d.device_id", "wt.device_id").innerJoin("users as u", "u.user_id", "wt.user_id")
      .select(["wt.user_id", "wt.device_id", "wt.expires_at", "d.revoked_at", "u.deletion_requested_at", "u.deleted_at"]).where("wt.ticket_hash", "=", ticketHash).executeTakeFirst();
    if (!row || row.expires_at < Date.now() || row.revoked_at !== null || row.deletion_requested_at !== null || row.deleted_at !== null) throw new HttpError(401, "WebSocket ticket expired or device revoked", "unauthorized");
    const consumed = await db.deleteFrom("ws_tickets").where("ticket_hash", "=", ticketHash)
      .where("expires_at", ">", Date.now()).executeTakeFirst();
    if (consumed.numDeletedRows !== 1n) throw new HttpError(401, "WebSocket ticket expired or already used", "unauthorized");
    auth = { userId: row.user_id as UserId, deviceId: row.device_id, actor: "user" };
  } else {
    auth = await authenticate(request, env);
  }
  await limitAuthenticatedRequest(env, auth);
  if (path === "/api/v1/account/deletion" && request.method === "POST") return requestAccountDeletion(request, env, auth);
  if (path === "/api/v1/account/deletion" && request.method === "GET") return accountDeletionStatus(env, auth);
  if (auth.accountDeletionRequested) throw new HttpError(409, "Account deletion is in progress", "account_deletion_pending");

  const context = { request, env, ctx, url, path, auth };
  for (const handle of [accountRoutes, deviceRoutes, roomRoutes, storageRoutes, realtimeRoutes]) {
    const result = await handle(context);
    if (result) return result;
  }
  throw new HttpError(404, "Not found", "not_found");
}
