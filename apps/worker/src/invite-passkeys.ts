import { generateAuthenticationOptions, type AuthenticationResponseJSON } from "@simplewebauthn/server";
import { createDatabase } from "./database";
import type { AuthContext, Env } from "./env";
import { HttpError, json, readJson } from "./http";
import { relyingParty, verifyAccountAssertion } from "./passkeys";

type Purpose = "enroll" | "issue" | "chat";
// Separate the two issuance challenges while sharing the per-device issuance slot.
const slot = (purpose: Purpose, origin: string) => purpose === "chat"
  ? { purpose: "issue", origin: origin + "#chat" } : { purpose, origin };
const lifetime = 300_000;
const denied = () => new HttpError(403, "Invitation passkey verification failed", "invite_passkey_denied");

export async function invitePasskeyOptions(request: Request, env: Env, auth: AuthContext, purpose: Purpose) {
  const { origin, rpID } = relyingParty(request);
  const db = createDatabase(env.DB);
  const accountKeys = db.selectFrom("passkeys").where("passkeys.user_id", "=", auth.userId)
    .select("passkeys.credential_id");
  const keys = purpose === "enroll" ? await accountKeys.execute()
    : await accountKeys.innerJoin("invite_passkey_grants as g", "g.credential_id", "passkeys.credential_id")
      .where("g.origin", "=", origin).execute();
  if (!keys.length) {
    if (purpose === "enroll") throw new HttpError(404, "No account passkey", "passkey_missing");
    throw new HttpError(404, "No invitation grant", "invite_passkey_missing");
  }
  const options = await generateAuthenticationOptions({ rpID, timeout: lifetime, userVerification: "required",
    allowCredentials: keys.map(key => ({ id: key.credential_id })) });
  const values = { device_id: auth.deviceId, ...slot(purpose, origin), challenge: options.challenge, expires_at: Date.now() + lifetime };
  await db.insertInto("invite_passkey_challenges").values(values)
    .onConflict(c => c.columns(["device_id", "purpose"]).doUpdateSet(values)).execute();
  return json(options);
}

export async function verifyInvitePasskey(request: Request, env: Env, auth: AuthContext, purpose: Purpose) {
  const { origin, rpID } = relyingParty(request);
  const db = createDatabase(env.DB);
  const body = await readJson(request, 128_000);
  const key = slot(purpose, origin);
  const pending = await db.deleteFrom("invite_passkey_challenges").where("device_id", "=", auth.deviceId)
    .where("purpose", "=", key.purpose).where("origin", "=", key.origin).where("expires_at", ">", Date.now())
    .returning("challenge").executeTakeFirst();
  if (!pending) throw denied();
  const response = body.response as AuthenticationResponseJSON | undefined;
  if (!response || typeof response.id !== "string") throw denied();
  await verifyAccountAssertion(env, auth.userId, response, pending.challenge, origin, rpID);
  if (purpose === "enroll") {
    await db.insertInto("invite_passkey_grants").values({ credential_id: response.id, origin })
      .onConflict(c => c.columns(["credential_id", "origin"]).doNothing()).execute();
    return;
  }
  const grant = await db.selectFrom("invite_passkey_grants").select("credential_id")
    .where("credential_id", "=", response.id).where("origin", "=", origin).executeTakeFirst();
  if (!grant) throw denied();
}
