import { type Env } from "./env";
import { HttpError, sha256 } from "./http";
import { createDatabase } from "./database";
import { isRegistrationInviteCode, type UserId } from "@edgechat/protocol";
import { sql } from "kysely";

type RegistrationMode = "open" | "invite" | "closed";

export function registrationMode(env: Pick<Env, "REGISTRATION_MODE">): RegistrationMode {
  return env.REGISTRATION_MODE === "open" || env.REGISTRATION_MODE === "closed" ? env.REGISTRATION_MODE : "invite";
}

export async function registrationInviteHash(body: Record<string, unknown>, env: Env): Promise<string | null> {
  const mode = registrationMode(env);
  if (mode === "closed") throw new HttpError(403, "Registration is closed", "registration_closed");
  if (mode === "open") return null;
  const code = typeof body.invite_code === "string" && body.invite_code.length <= 128 ? body.invite_code.trim() : "";
  if (!isRegistrationInviteCode(code)) throw new HttpError(403, "A valid invitation code is required", "invalid_invite");
  const tokenHash = await sha256(code);
  const active = await createDatabase(env.DB).selectFrom("registration_invites").select("invite_id")
    .where("token_hash", "=", tokenHash).where("revoked_at", "is", null)
    .where((expression) => expression.or([expression("expires_at", "is", null), expression("expires_at", ">", Date.now())]))
    .whereRef("use_count", "<", "max_uses").executeTakeFirst();
  if (!active) throw new HttpError(403, "Invitation code is invalid, expired, or already used", "invalid_invite");
  return tokenHash;
}

export function registrationUserInsert(db: ReturnType<typeof createDatabase>, user: {
  user_id: UserId; localpart: string; display_name: string; bio: string; account_mode?: "opaque";
  password_hash: string; password_salt: string; created_at: number;
}, inviteHash: string | null, now: number) {
  if (!inviteHash) return db.insertInto("users").values(user);
  return db.insertInto("users")
    .columns(["user_id", "localpart", "display_name", "bio", "account_mode", "password_hash", "password_salt", "created_at"])
    .expression(db.selectFrom("registration_invites").select([
      sql<string>`${user.user_id}`.as("user_id"), sql<string>`${user.localpart}`.as("localpart"),
      sql<string>`${user.display_name}`.as("display_name"), sql<string>`${user.bio}`.as("bio"),
      sql<string>`${user.account_mode ?? "password"}`.as("account_mode"), sql<string>`${user.password_hash}`.as("password_hash"),
      sql<string>`${user.password_salt}`.as("password_salt"), sql<number>`${user.created_at}`.as("created_at"),
    ]).where("token_hash", "=", inviteHash).where("revoked_at", "is", null)
      .where((expression) => expression.or([expression("expires_at", "is", null), expression("expires_at", ">", now)]))
      .whereRef("use_count", "<", "max_uses"));
}

export function registrationInviteUseQueries(db: ReturnType<typeof createDatabase>, inviteHash: string | null, userId: UserId, now: number) {
  if (!inviteHash) return [];
  return [
    db.insertInto("registration_invite_uses").columns(["invite_id", "user_id", "used_at"])
      .expression(db.selectFrom("registration_invites").select(["invite_id", sql<string>`${userId}`.as("user_id"), sql<number>`${now}`.as("used_at")])
        .where("token_hash", "=", inviteHash)),
    db.updateTable("registration_invites").set({ use_count: sql<number>`use_count + 1`, last_used_at: now }).where("token_hash", "=", inviteHash),
  ];
}
