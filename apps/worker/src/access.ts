import { type AuthContext } from "./env";
import { HttpError } from "./http";

export function requireUser(auth: AuthContext): void {
  if (auth.actor !== "user") throw new HttpError(403, "A user session is required", "user_session_required");
}

export function requireBotRoom(auth: AuthContext, roomId: string): void {
  if (auth.actor === "bot" && auth.botRoomId !== roomId) throw new HttpError(403, "Bot token is scoped to its notification room", "bot_room_scope");
}
