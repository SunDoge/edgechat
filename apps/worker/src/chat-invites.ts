import { sql } from "kysely";
import type { UserId } from "@edgechat/protocol";
import type { AuthContext, Env } from "./env";
import { requireUser } from "./access";
import { authenticate } from "./auth";
import { limitUnauthenticatedRequest } from "./abuse";
import { createDatabase } from "./database";
import { HttpError, json, randomId, readJson, sha256, stringField } from "./http";
import { invitePasskeyOptions, verifyInvitePasskey } from "./invite-passkeys";
import { avatarUrl } from "./profiles";
import { registrationMode } from "./registration";
import { requestResolution, assertNoBlockedPair } from "./room-access";
import { batch } from "@sundoge/kysely-d1";

const day = 86_400_000;
const unavailable = () => new HttpError(409, "Chat invitation unavailable", "chat_invite_unavailable");
type DB = ReturnType<typeof createDatabase>;

function numericCode(): string {
  // Reject the incomplete final bucket to keep all eight-digit strings equally likely.
  const range = 100_000_000;
  const limit = Math.floor(2 ** 32 / range) * range;
  let n: number;
  do { n = crypto.getRandomValues(new Uint32Array(1))[0]; } while (n >= limit);
  return String(n % range).padStart(8, "0");
}

async function issue(env: Env, creator_id: UserId, allow_registration: boolean) {
  const db = createDatabase(env.DB);
  const token = randomId(32);
  const now = Date.now();
  const info = { invite_id: randomId(18), code_expires_at: now + 600_000, expires_at: now + day };
  const token_hash = await sha256(token);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = numericCode();
    const inserted = await db.insertInto("chat_invites").values({ ...info, creator_id, allow_registration: Number(allow_registration),
      token_hash, code_hash: await sha256(code) }).onConflict(c => c.column("code_hash").doNothing()).returning("invite_id").executeTakeFirst();
    if (inserted) return json({ ...info, allow_registration, token, code }, 201);
  }
  throw new HttpError(503, "Try again shortly", "chat_code_busy");
}

async function lookup(request: Request, env: Env, body: Record<string, unknown>, viewer?: UserId) {
  await limitUnauthenticatedRequest(request, env, "chat-invite", request.headers.get("cf-connecting-ip") ?? "unknown");
  const token = stringField(body, "token", 64);
  const short = /^[0-9]{8}$/.test(token);
  if (!short && !/^[a-zA-Z0-9_-]{43}$/.test(token)) throw unavailable();
  const row = await createDatabase(env.DB).selectFrom("chat_invites as i")
    .innerJoin("users as u", "u.user_id", "i.creator_id")
    .leftJoin("chat_claims as c", "c.invite_id", "i.invite_id")
    .select(["i.invite_id", "i.creator_id", "i.allow_registration", "i.code_expires_at", "i.expires_at",
      "u.display_name", "u.avatar_id", "c.user_id", "c.claimed_at"])
    .where(short ? "i.code_hash" : "i.token_hash", "=", await sha256(token))
    .where("u.deleted_at", "is", null).where("u.deletion_requested_at", "is", null).executeTakeFirst();
  if (!row) throw unavailable();
  const deadline = short ? row.code_expires_at : row.expires_at;
  if (row.user_id ? row.user_id !== viewer || Number(row.claimed_at) + day <= Date.now() : deadline <= Date.now()) throw unavailable();
  return { ...row, deadline, allow_registration: !!row.allow_registration && registrationMode(env) !== "closed" };
}

export async function previewChatInvite(request: Request, env: Env) {
  const viewer = request.headers.has("authorization") ? (await authenticate(request, env)).userId : undefined;
  const row = await lookup(request, env, await readJson(request, 1024), viewer);
  return json({ invite_id: row.invite_id, creator_id: row.creator_id, display_name: row.display_name,
    avatar_url: avatarUrl(row.avatar_id), allow_registration: row.allow_registration, claimed: !!row.user_id });
}

export async function registrationChatInvite(request: Request, env: Env, body: Record<string, unknown>) {
  if (!body || typeof body !== "object") throw unavailable();
  const invite = await lookup(request, env, body);
  if (!invite.allow_registration || body.invite_id !== invite.invite_id) throw unavailable();
  return invite;
}

// Scalar NULL on revocation or expiry violates NOT NULL, rolling back the entire signup batch.
// The primary key serializes competing redemptions through either alias.
export function claimInsert(db: DB, invite: {invite_id: string; deadline: number}, user_id: UserId, now: number) {
  return db.insertInto("chat_claims").values({ user_id, claimed_at: now,
    invite_id: sql<string>`(SELECT invite_id FROM chat_invites WHERE invite_id = ${invite.invite_id} AND ${invite.deadline} > ${now})` });
}

async function directRoom(db: DB, user: string, peer: string) {
  return db.selectFrom("rooms as r").innerJoin("room_members as a", "a.room_id", "r.room_id")
    .innerJoin("room_members as b", "b.room_id", "r.room_id")
    .leftJoin("direct_message_requests as d", "d.room_id", "r.room_id")
    .where("a.user_id", "=", user).where("b.user_id", "=", peer)
    .where("a.removed_at", "is", null).where("b.removed_at", "is", null)
    .where("r.kind", "=", "direct").where("r.purpose", "=", "chat")
    .select(["r.room_id", "d.status"]).orderBy("r.created_at", "desc").executeTakeFirst();
}

async function redeem(request: Request, env: Env, auth: AuthContext) {
  const body = await readJson(request, 1024);
  const row = await lookup(request, env, body, auth.userId);
  const { invite_id, creator_id } = row;
  if (body.invite_id !== invite_id || creator_id === auth.userId) throw unavailable();
  await assertNoBlockedPair(env, [creator_id, auth.userId]);
  const db = createDatabase(env.DB);
  const done = await db.selectFrom("chat_completions").select("room_id").where("invite_id", "=", invite_id).executeTakeFirst();
  if (done && row.user_id) return json({ invite_id, creator_id, room_id: done.room_id });
  const existing = await directRoom(db, auth.userId, creator_id);
  if (existing?.status === "rejected") throw unavailable();
  const now = Date.now();
  const writes = row.user_id ? [] : [claimInsert(db, row, auth.userId, now)];
  const room_id = existing?.room_id ?? null;
  try {
    if (room_id) {
      await batch(env.DB, [...writes,
        db.insertInto("chat_completions").values({ invite_id, room_id }),
        ...(existing?.status === "pending" ? requestResolution(db, room_id, [creator_id, auth.userId], "accepted", now) : []),
      ]);
    } else if (writes.length) await batch(env.DB, writes);
  } catch (error) {
    if (error instanceof Error && /constraint/i.test(error.message)) throw unavailable();
    throw error;
  }
  return json({ invite_id, creator_id, room_id });
}

export async function authorizedChatInvite(env: Env, auth: AuthContext, id: unknown, members: string[], direct: boolean) {
  if (id === undefined) return null;
  requireUser(auth);
  if (!direct || members.length !== 2 || typeof id !== "string" || !id) throw unavailable();
  const db = createDatabase(env.DB);
  const claim = await db.selectFrom("chat_claims as c").innerJoin("chat_invites as i", "i.invite_id", "c.invite_id")
    .leftJoin("chat_completions as done", "done.invite_id", "c.invite_id")
    .where("c.invite_id", "=", id).where("c.user_id", "=", auth.userId).where("c.claimed_at", ">", Date.now() - day)
    .where("done.invite_id", "is", null).select("i.creator_id").executeTakeFirst();
  if (!claim || !members.includes(claim.creator_id) || await directRoom(db, auth.userId, claim.creator_id)) throw unavailable();
  return id;
}

export async function chatInviteRoutes(request: Request, env: Env, auth: AuthContext, path: string) {
  requireUser(auth);
  const db = createDatabase(env.DB);
  const base = "/api/v1/chat-invites";
  const claimed = db.selectFrom("chat_claims").select("invite_id");
  if (request.method === "POST") {
    if (path === base) return issue(env, auth.userId, false);
    if (path === base + "/redeem") return redeem(request, env, auth);
    if (registrationMode(env) === "closed") throw unavailable();
    if (path === base + "/options") return invitePasskeyOptions(request, env, auth, "chat");
    if (path === base + "/register") {
      await verifyInvitePasskey(request, env, auth, "chat");
      return issue(env, auth.userId, true);
    }
  }
  if (request.method === "GET" && path === base) {
    const rows = await db.selectFrom("chat_invites").where("creator_id", "=", auth.userId)
      .where("invite_id", "not in", claimed).where("expires_at", ">", Date.now())
      .select(["invite_id", "code_expires_at", "expires_at", "allow_registration"]).orderBy("expires_at", "desc").limit(50).execute();
    return json({ invites: rows.map(row => ({ ...row, allow_registration: !!row.allow_registration })) });
  }
  if (request.method === "DELETE" && path.startsWith(base + "/")) {
    const deleted = await db.deleteFrom("chat_invites").where("creator_id", "=", auth.userId)
      .where("invite_id", "=", path.slice(base.length + 1)).where("invite_id", "not in", claimed).returning("invite_id").executeTakeFirst();
    if (!deleted) throw unavailable();
    return json({ revoked: true });
  }
  throw new HttpError(404, "Not found", "not_found");
}
