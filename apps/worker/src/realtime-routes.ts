import { json, HttpError, sha256, randomId } from "./http";
import { pushSubscribe } from "./subscriptions";
import { createDatabase } from "./database";
import { isNamespacedRoomId } from "@edgechat/protocol";
import { requireUser } from "./access";
import { memberRole, directRoomBlocked, directRequestState } from "./room-access";
import { sync } from "./history";
import type { AuthenticatedRequest } from "./router";

export async function realtimeRoutes({ request, env, auth, path, url }: AuthenticatedRequest): Promise<Response | undefined> {
  if (path === "/api/v1/sync" && request.method === "GET") return sync(url, env, auth);
  if (path === "/api/v1/ws-ticket" && request.method === "POST") {
    requireUser(auth);
    const ticket = randomId(24);
    await createDatabase(env.DB).insertInto("ws_tickets").values({ ticket_hash: await sha256(ticket), user_id: auth.userId, device_id: auth.deviceId, expires_at: Date.now() + 60_000 }).execute();
    return json({ ticket, expires_at: Date.now() + 60_000 }, 201);
  }
  if (path === "/api/v1/push/subscribe" && request.method === "POST") { requireUser(auth); return pushSubscribe(request, env, auth); }
  if (path === "/api/v1/push/subscription" && request.method === "GET") {
    requireUser(auth);
    const row = await createDatabase(env.DB).selectFrom("push_subscriptions").select("endpoint").where("device_id", "=", auth.deviceId).executeTakeFirst();
    return json({ subscribed: Boolean(row), endpoint: row?.endpoint ?? null });
  }
  if (path === "/api/v1/push/subscribe" && request.method === "DELETE") { requireUser(auth); await createDatabase(env.DB).deleteFrom("push_subscriptions").where("device_id", "=", auth.deviceId).execute(); return new Response(null, { status: 204 }); }
  if (path === "/api/v1/ws" && request.method === "GET") {
    const roomId = url.searchParams.get("room_id");
    if (!roomId || !isNamespacedRoomId(roomId) || !(await memberRole(env, roomId, auth.userId))) throw new HttpError(403, "Room membership required", "forbidden");
    if (await directRoomBlocked(env, roomId)) throw new HttpError(403, "Conversation is unavailable", "direct_unavailable");
    const requestState = await directRequestState(env, roomId);
    if (requestState?.status === "rejected") throw new HttpError(403, "Message request was rejected", "message_request_rejected");
    const headers = new Headers(request.headers); headers.set("x-edgechat-user", auth.userId); headers.set("x-edgechat-device", auth.deviceId);
    if (requestState?.status === "pending") headers.set("x-edgechat-allow-typing", "false");
    if (requestState?.status !== "pending" && url.searchParams.get("presence") === "1") headers.set("x-edgechat-share-presence", "true");
    if (url.searchParams.get("padding") === "v1") headers.set("x-edgechat-transport-padding", "v1");
    return env.ROOMS.getByName(roomId).fetch(new Request(request, { headers }));
  }
}
