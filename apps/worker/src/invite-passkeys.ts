import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type RegistrationResponseJSON, type AuthenticationResponseJSON } from "@simplewebauthn/server";
import { createDatabase } from "./database";
import type { AuthContext, Env } from "./env";
import { HttpError, json, randomId, readJson } from "./http";
import { relyingParty } from "./passkeys";

type Purpose = "enroll" | "issue";
const lifetime = 300_000;
const denied = () => new HttpError(403, "Invitation passkey verification failed", "invite_passkey_denied");

export async function invitePasskeyOptions(request: Request, env: Env, auth: AuthContext, purpose: Purpose) {
  const { origin, rpID } = relyingParty(request);
  const db = createDatabase(env.DB);
  const key = await db.selectFrom("invite_passkeys").select("credential_id")
    .where("user_id", "=", auth.userId).where("origin", "=", origin).executeTakeFirst();
  if (purpose === "issue" && !key) throw new HttpError(404, "No invitation passkey", "invite_passkey_missing");
  const options = purpose === "enroll"
    ? await generateRegistrationOptions({ rpName: "EdgeChat 注册邀请", rpID, userName: auth.userId,
      userID: new TextEncoder().encode(randomId()), timeout: lifetime, supportedAlgorithmIDs: [-7],
      authenticatorSelection: { userVerification: "required", residentKey: "preferred" } })
    : await generateAuthenticationOptions({ rpID, timeout: lifetime, userVerification: "required",
      allowCredentials: [{ id: key!.credential_id }] });
  const values = { device_id: auth.deviceId, purpose, origin, challenge: options.challenge, expires_at: Date.now() + lifetime };
  await db.insertInto("invite_passkey_challenges").values(values)
    .onConflict(c => c.columns(["device_id", "purpose"]).doUpdateSet(values)).execute();
  return json(options);
}

export async function verifyInvitePasskey(request: Request, env: Env, auth: AuthContext, purpose: Purpose) {
  const { origin, rpID } = relyingParty(request);
  const db = createDatabase(env.DB);
  const body = await readJson(request, 128_000);
  const pending = await db.deleteFrom("invite_passkey_challenges").where("device_id", "=", auth.deviceId)
    .where("purpose", "=", purpose).where("origin", "=", origin).where("expires_at", ">", Date.now())
    .returning("challenge").executeTakeFirst();
  if (!pending) throw denied();
  const expected = { expectedChallenge: pending.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true };
  if (purpose === "enroll") {
    const verification = await verifyRegistrationResponse({ ...expected, supportedAlgorithmIDs: [-7], response: body.response as RegistrationResponseJSON }).catch(() => { throw denied(); });
    if (!verification.verified) throw denied();
    const key = verification.registrationInfo.credential;
    const values = { user_id: auth.userId, origin, credential_id: key.id, public_key: Buffer.from(key.publicKey), counter: key.counter };
    await db.insertInto("invite_passkeys").values(values).onConflict(c => c.column("user_id").doUpdateSet(values)).execute();
    return;
  }
  const key = await db.selectFrom("invite_passkeys").selectAll().where("user_id", "=", auth.userId)
    .where("origin", "=", origin).executeTakeFirst();
  const response = body.response as AuthenticationResponseJSON | undefined;
  if (!key || !response || response.id !== key.credential_id) throw denied();
  const verification = await verifyAuthenticationResponse({ ...expected, response, credential: {
    id: key.credential_id, publicKey: new Uint8Array(key.public_key), counter: key.counter,
  } }).catch(() => { throw denied(); });
  if (!verification.verified) throw denied();
  const updated = await db.updateTable("invite_passkeys").set({ counter: verification.authenticationInfo.newCounter })
    .where("credential_id", "=", key.credential_id).where("counter", "=", key.counter).executeTakeFirst();
  if (updated.numUpdatedRows !== 1n) throw denied();
}
