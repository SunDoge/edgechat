import { isNamespacedUserId, type UserId } from "@edgechat/protocol";
import { createDatabase } from "./database";
import type { Env } from "./env";
import { HttpError } from "./http";

export function localDomain(domain: string, env: Env): boolean {
  return domain === env.SERVER_NAME || domain === env.SERVER_NAME_ALIAS;
}

export function localAddress(value: string, env: Env): value is UserId {
  return isNamespacedUserId(value) && localDomain(value.slice(value.indexOf(":") + 1), env);
}

// The UNIQUE NOCASE localpart index reserves the same name across both namespaces.
// Signed envelopes and database keys keep their original IDs.
export async function resolveAddresses(ids: string[], env: Env): Promise<UserId[]> {
  if (ids.some(id => !localAddress(id, env))) throw new HttpError(400, "Remote or invalid user identifier", "federation_disabled");
  if (!env.SERVER_NAME_ALIAS || !ids.length) return ids as UserId[];
  const names = ids.map(id => id.slice(1, id.indexOf(":")).toLowerCase());
  const rows = await createDatabase(env.DB).selectFrom("users").select(["localpart", "user_id"])
    .where("localpart", "in", [...new Set(names)]).execute();
  const users = new Map(rows.map(row => [row.localpart.toLowerCase(), row.user_id]));
  return names.map(name => (users.get(name) ?? `@${name}:${env.SERVER_NAME}`) as UserId);
}

export async function resolveAddress(id: string, env: Env): Promise<UserId> {
  return (await resolveAddresses([id], env))[0];
}

export function assertLocalId(id: string, prefix: "@" | "!" | "$", env: Env): void {
  if (!id.startsWith(prefix) || !localDomain(id.slice(id.lastIndexOf(":") + 1), env)) {
    throw new HttpError(400, "Remote identifiers are disabled in Phase 1", "federation_disabled");
  }
}
