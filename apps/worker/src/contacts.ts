import { normalizeContactHandle } from "@edgechat/protocol";
import { createDatabase } from "./database";
import type { AuthContext, Env } from "./env";
import { HttpError, json, readJson } from "./http";
import { localAddress } from "./identity-domain";
import { avatarUrl } from "./profiles";

function parseHandle(value: unknown): string | null {
  if (value === null) return null;
  const handle = normalizeContactHandle(value);
  if (!handle) throw new HttpError(400, "Invalid contact handle", "invalid_handle");
  return handle;
}

export async function contactHandle(request: Request, env: Env, auth: AuthContext) {
  const db = createDatabase(env.DB);
  const current = () => db.selectFrom("users").select("contact_handle as handle")
    .where("user_id", "=", auth.userId).executeTakeFirstOrThrow();
  if (request.method === "GET") return json(await current());

  const body = await readJson(request, 1024);
  const handle = parseHandle(body.handle);
  const previous = parseHandle(body.previous);
  let update = db.updateTable("users").set({ contact_handle: handle })
    .where("user_id", "=", auth.userId)
    .where("deletion_requested_at", "is", null)
    .where("deleted_at", "is", null)
    .where("contact_handle", previous === null ? "is" : "=", previous);
  if (handle !== null) {
    // Check permanent IDs and active aliases in the same write as the rename.
    update = update.where(eb => eb.not(eb.exists(
      eb.selectFrom("users as owner").select("owner.user_id").where(eb => eb.or([
        eb("owner.localpart", "=", handle),
        eb.and([eb("owner.contact_handle", "=", handle), eb("owner.user_id", "!=", auth.userId)]),
      ])),
    )));
  }
  const result = await update.executeTakeFirst();
  if (result.numUpdatedRows === 1n) return json({ handle });
  const saved = await current();
  if (saved.handle === handle) return json(saved);
  if (saved.handle !== previous) throw new HttpError(409, "Handle changed on another device", "handle_changed");
  throw new HttpError(409, "Handle already in use", "handle_taken");
}

// Alias resolution is limited to contact discovery. All actions use the returned permanent ID.
export async function findContact(url: URL, env: Env, auth: AuthContext) {
  const query = (url.searchParams.get("q") ?? "").trim().toLowerCase();
  if (!localAddress(query, env)) return json({ users: [] });
  const name = query.slice(1, query.indexOf(":"));
  const db = createDatabase(env.DB);
  const user = await db.selectFrom("users as candidate")
    .leftJoin("user_blocks as blocked_by_me", (join) => join
      .onRef("blocked_by_me.blocked_user_id", "=", "candidate.user_id")
      .on("blocked_by_me.blocker_user_id", "=", auth.userId))
    .leftJoin("user_blocks as blocked_me", (join) => join
      .onRef("blocked_me.blocker_user_id", "=", "candidate.user_id")
      .on("blocked_me.blocked_user_id", "=", auth.userId))
    .select(["candidate.user_id as user_id", "candidate.display_name as display_name", "candidate.avatar_id as avatar_id"])
    .where(eb => eb.or([eb("candidate.localpart", "=", name), eb("candidate.contact_handle", "=", name)]))
    .where("candidate.user_id", "!=", auth.userId)
    .where("candidate.deletion_requested_at", "is", null)
    .where("candidate.deleted_at", "is", null)
    .where("blocked_by_me.blocker_user_id", "is", null)
    .where("blocked_me.blocker_user_id", "is", null)
    .executeTakeFirst();
  if (!user) return json({ users: [] });
  const { avatar_id, ...profile } = user;
  return json({ users: [{ ...profile, avatar_url: avatarUrl(avatar_id) }] });
}
