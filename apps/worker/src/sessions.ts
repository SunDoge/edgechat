import { claimInsert, registrationChatInvite } from "./chat-invites";
import { type Env, type AuthContext } from "./env";
import { readJson, stringField, HttpError, randomId, sha256, json, fromB64url } from "./http";
import { normalizedDisplayName, avatarUrl } from "./profiles";
import { limitUnauthenticatedRequest, recordLoginFailure, loginTemporarilyBlocked, clearLoginFailures } from "./abuse";
import { registrationInviteHash, registrationUserInsert, registrationInviteUseQueries } from "./registration";
import { mlsKeyPackages, keyPackageInserts } from "./key-packages";
import { validatePublicKeys, passwordHash, createSession, verifyPassword } from "./auth";
import { type UserId, type DeviceSessionChallenge, deviceSessionProofBytes } from "@edgechat/protocol";
import { createDatabase } from "./database";
import { batch } from "@sundoge/kysely-d1";
import { sessionCapabilities } from "./protocol";
import { requireUser } from "./access";
import { logSecurityEvent } from "./security-events";
import { resolveAddress, localDomain } from "./identity-domain";
import { samePublicKey, deviceSentEventCount } from "./devices";
import { passkeyAuthenticationOptions, authenticatePasskey } from "./passkeys";
import { DEVICE_SESSION_CHALLENGE_MS } from "./limits";
import { exactBase64UrlBytes } from "./drafts";

export async function register(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const localpart = stringField(body, "localpart", 32).trim().toLowerCase();
  const displayName = normalizedDisplayName(body.display_name ?? localpart);
  const password = stringField(body, "password", 256);
  const device = body.device as Record<string, unknown> | undefined;
  if (!/^[a-z0-9_][a-z0-9_.-]{1,30}$/.test(localpart)) throw new HttpError(400, "Invalid username", "invalid_username");
  await limitUnauthenticatedRequest(request, env, "register", localpart);
  const inviteHash = await registrationInviteHash(body, env);
  if (!device || typeof device !== "object") throw new HttpError(400, "Device is required", "invalid_device");
  const deviceId = stringField(device, "device_id", 96);
  const deviceName = stringField(device, "display_name", 60);
  const signingKey = stringField(device, "signing_key", 2_000);
  const encryptionKey = stringField(device, "encryption_key", 2_000);
  const packages = mlsKeyPackages(device);
  await validatePublicKeys(signingKey, encryptionKey);
  const credential = await passwordHash(password);
  const deviceCredential = randomId(32);
  const userId = `@${localpart}:${env.SERVER_NAME}` as UserId;
  const now = Date.now();
  try {
    const db = createDatabase(env.DB);
    await batch(env.DB, [
      registrationUserInsert(db, { user_id: userId, localpart, display_name: displayName, bio: "", password_hash: credential.hash, password_salt: credential.salt, created_at: now }, inviteHash, now),
      db.insertInto("devices").values({ device_id: deviceId, user_id: userId, display_name: deviceName, signing_key: signingKey, encryption_key: encryptionKey, device_credential_hash: await sha256(deviceCredential), created_at: now, last_seen_at: now, revoked_at: null }),
      ...(await keyPackageInserts(db, deviceId, packages, now)),
      ...registrationInviteUseQueries(db, inviteHash, userId, now),
    ]);
  } catch (error) {
    if (inviteHash) await registrationInviteHash(body, env);
    if (error instanceof Error && error.message.includes("UNIQUE")) throw new HttpError(409, "Username or device already exists", "already_exists");
    throw error;
  }
  const token = await createSession(env, userId, deviceId);
  return json({ access_token: token, user_id: userId, device_id: deviceId, device_credential: deviceCredential, display_name: displayName, avatar_url: null, server_name: env.SERVER_NAME, ...sessionCapabilities(env) }, 201);
}

async function replayOpaqueRegistration(env: Env, input: {
  deviceId: string; signingKey: string; encryptionKey: string; accountCredential: string; deviceCredential: string;
}): Promise<Response | null> {
  const db = createDatabase(env.DB);
  const existing = await db.selectFrom("devices as d").innerJoin("users as u", "u.user_id", "d.user_id")
    .select(["u.user_id", "u.display_name", "u.account_mode", "u.password_hash", "u.password_salt", "u.avatar_id",
      "d.signing_key", "d.encryption_key", "d.device_credential_hash", "d.revoked_at"])
    .where("d.device_id", "=", input.deviceId).where("u.deletion_requested_at", "is", null).where("u.deleted_at", "is", null).executeTakeFirst();
  if (!existing) return null;
  const [accountMatches, suppliedDeviceCredentialHash] = await Promise.all([
    verifyPassword(input.accountCredential, existing.password_hash, existing.password_salt).catch(() => false),
    sha256(input.deviceCredential),
  ]);
  if (existing.account_mode !== "opaque" || existing.revoked_at !== null || !accountMatches
    || existing.device_credential_hash !== suppliedDeviceCredentialHash
    || existing.signing_key !== input.signingKey || existing.encryption_key !== input.encryptionKey) {
    throw new HttpError(409, "Device already exists", "already_exists");
  }
  const token = await createSession(env, existing.user_id as UserId, input.deviceId);
  return json({ access_token: token, user_id: existing.user_id, device_id: input.deviceId, device_credential: input.deviceCredential,
    account_credential: input.accountCredential, account_mode: "opaque", display_name: existing.display_name,
    avatar_url: existing.avatar_id ? `/avatars/${existing.avatar_id}` : null,
    server_name: env.SERVER_NAME, ...sessionCapabilities(env) });
}

export async function registerOpaqueAccount(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const displayName = normalizedDisplayName(body.display_name);
  const accountCredential = stringField(body, "account_credential", 128);
  if (!/^[A-Za-z0-9_-]{43}$/.test(accountCredential)) throw new HttpError(400, "Invalid account credential", "invalid_account_credential");
  const device = body.device as Record<string, unknown> | undefined;
  if (!device || typeof device !== "object" || Array.isArray(device)) throw new HttpError(400, "Device is required", "invalid_device");
  const deviceId = stringField(device, "device_id", 96);
  const deviceName = stringField(device, "display_name", 60);
  const signingKey = stringField(device, "signing_key", 2_000);
  const encryptionKey = stringField(device, "encryption_key", 2_000);
  const deviceCredential = stringField(device, "device_credential", 128);
  if (!/^[A-Za-z0-9_-]{43}$/.test(deviceCredential)) throw new HttpError(400, "Invalid device credential", "invalid_device_credential");
  const packages = mlsKeyPackages(device);
  await limitUnauthenticatedRequest(request, env, "register", deviceId);
  await validatePublicKeys(signingKey, encryptionKey);
  const retryInput = { deviceId, signingKey, encryptionKey, accountCredential, deviceCredential };
  const replay = await replayOpaqueRegistration(env, retryInput);
  if (replay) return replay;
  const chat = body.chat_invite === undefined ? null : await registrationChatInvite(request, env, body.chat_invite as Record<string, unknown>);
  const inviteHash = chat ? null : await registrationInviteHash(body, env);
  const db = createDatabase(env.DB);
  const localpart = `u_${randomId(18).toLowerCase()}`;
  const credential = await passwordHash(accountCredential);
  const userId = `@${localpart}:${env.SERVER_NAME}` as UserId;
  const now = Date.now();
  try {
    await batch(env.DB, [
      registrationUserInsert(db, { user_id: userId, localpart, display_name: displayName, bio: "", account_mode: "opaque", password_hash: credential.hash, password_salt: credential.salt, created_at: now }, inviteHash, now),
      db.insertInto("devices").values({ device_id: deviceId, user_id: userId, display_name: deviceName, signing_key: signingKey, encryption_key: encryptionKey, device_credential_hash: await sha256(deviceCredential), created_at: now, last_seen_at: now, revoked_at: null }),
      ...(await keyPackageInserts(db, deviceId, packages, now)),
      ...registrationInviteUseQueries(db, inviteHash, userId, now),
      ...(chat ? [claimInsert(db, chat, userId, now)] : []),
    ]);
  } catch (error) {
    if (inviteHash) await registrationInviteHash(body, env);
    if (error instanceof Error && (error.message.includes("UNIQUE") || (chat && /constraint/i.test(error.message)))) {
      // A concurrent byte-identical retry may have committed between the
      // lookup and this batch. Re-enter once through the authoritative lookup
      // path instead of creating another account or losing its credentials.
      const concurrentReplay = await replayOpaqueRegistration(env, retryInput);
      if (concurrentReplay) return concurrentReplay;
      if (chat) throw new HttpError(409, "Chat invitation unavailable", "chat_invite_unavailable");
      throw new HttpError(409, "Device or KeyPackage already exists", "already_exists");
    }
    throw error;
  }
  const token = await createSession(env, userId, deviceId);
  return json({ access_token: token, user_id: userId, device_id: deviceId, device_credential: deviceCredential,
    account_credential: accountCredential, account_mode: "opaque", display_name: displayName, avatar_url: null,
    server_name: env.SERVER_NAME, ...sessionCapabilities(env) }, 201);
}

export async function changePassword(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  await limitUnauthenticatedRequest(request, env, "password-change", auth.userId);
  const body = await readJson(request, 2_048);
  const currentPassword = stringField(body, "current_password", 256);
  const newPassword = stringField(body, "new_password", 256);
  if (typeof body.logout_other_devices !== "boolean") throw new HttpError(400, "Invalid logout option", "invalid_input");
  if (newPassword === currentPassword) throw new HttpError(400, "New password must be different", "password_unchanged");
  if (newPassword.length < 10) throw new HttpError(400, "Password must be at least 10 characters", "weak_password");

  const db = createDatabase(env.DB);
  const user = await db.selectFrom("users").select(["password_hash", "password_salt", "account_mode"])
    .where("user_id", "=", auth.userId).where("deletion_requested_at", "is", null).where("deleted_at", "is", null).executeTakeFirst();
  if (user?.account_mode === "opaque") throw new HttpError(409, "Generated account credentials cannot be changed manually", "password_change_not_supported");
  let verified = false;
  try { verified = Boolean(user) && currentPassword.length >= 10 && await verifyPassword(currentPassword, user!.password_hash, user!.password_salt); }
  catch { verified = false; }
  if (!verified) {
    await recordLoginFailure(env, auth.userId);
    throw new HttpError(401, "Current password is incorrect", "invalid_credentials");
  }

  const credential = await passwordHash(newPassword);
  const logoutOtherDevices = body.logout_other_devices;
  await batch(env.DB, [
    db.updateTable("users").set({ password_hash: credential.hash, password_salt: credential.salt }).where("user_id", "=", auth.userId),
    db.deleteFrom("login_failure_state").where("user_id", "=", auth.userId),
    db.deleteFrom("passkey_challenges").where("user_id", "=", auth.userId),
    ...(logoutOtherDevices ? [
      db.deleteFrom("sessions").where("user_id", "=", auth.userId).where("device_id", "!=", auth.deviceId),
      db.deleteFrom("ws_tickets").where("user_id", "=", auth.userId).where("device_id", "!=", auth.deviceId),
      db.deleteFrom("push_subscriptions").where("device_id", "in", db.selectFrom("devices").select("device_id").where("user_id", "=", auth.userId).where("device_id", "!=", auth.deviceId)),
      db.deleteFrom("device_session_challenges").where("device_id", "in", db.selectFrom("devices").select("device_id").where("user_id", "=", auth.userId).where("device_id", "!=", auth.deviceId)),
      db.updateTable("devices").set({ device_credential_hash: null }).where("user_id", "=", auth.userId).where("device_id", "!=", auth.deviceId),
    ] : []),
  ]);
  if (logoutOtherDevices) {
    const rooms = await db.selectFrom("room_members").select("room_id")
      .where("user_id", "=", auth.userId).where("removed_at", "is", null).execute();
    await Promise.allSettled(rooms.map((room) => env.ROOMS.getByName(room.room_id).closeOtherDeviceSockets(auth.userId, auth.deviceId)));
  }
  logSecurityEvent("info", "security.password_changed", { other_sessions_revoked: logoutOtherDevices });
  return json({ changed: true, other_sessions_revoked: logoutOtherDevices });
}

export async function login(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const identifier = stringField(body, "user_id", 128).toLowerCase();
  const userId = await resolveAddress(identifier.startsWith("@") ? identifier : `@${identifier}:${env.SERVER_NAME}`, env);
  const password = stringField(body, "password", 256);
  await limitUnauthenticatedRequest(request, env, "login", userId);
  const db = createDatabase(env.DB);
  const user = await db.selectFrom("users").select(["user_id", "display_name", "avatar_id", "password_hash", "password_salt", "account_mode", "deletion_requested_at", "deleted_at"])
    .where("user_id", "=", userId).executeTakeFirst();
  const blocked = user ? await loginTemporarilyBlocked(env, userId) : false;
  if (!user || user.deletion_requested_at !== null || user.deleted_at !== null || blocked) {
    await passwordHash(password.length >= 10 ? password : password.padEnd(10, "\0"), new Uint8Array(16));
    throw new HttpError(401, "Invalid user ID or password", "invalid_credentials");
  }
  let passwordValid = false;
  try { passwordValid = password.length >= 10 && await verifyPassword(password, user.password_hash, user.password_salt); }
  catch { passwordValid = false; }
  if (!passwordValid) {
    await recordLoginFailure(env, userId);
    throw new HttpError(401, "Invalid user ID or password", "invalid_credentials");
  }
  const device = body.device as Record<string, unknown> | undefined;
  if (!device || typeof device !== "object" || Array.isArray(device)) throw new HttpError(400, "Device is required", "invalid_device");
  return establishDeviceSession(env, userId, user, device, true, user.account_mode !== "opaque");
}

async function establishDeviceSession(env: Env, userId: UserId, user: { display_name: string; avatar_id: string | null; account_mode: "password" | "opaque" }, device: Record<string, unknown>, allowBackupRestore: boolean, allowNewDevice: boolean): Promise<Response> {
  const db = createDatabase(env.DB);
  const deviceId = stringField(device, "device_id", 96);
  const deviceName = stringField(device, "display_name", 60);
  const signingKey = stringField(device, "signing_key", 2_000);
  const encryptionKey = stringField(device, "encryption_key", 2_000);
  const backupCheckpoint = typeof device.backup_checkpoint === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(device.backup_checkpoint) ? device.backup_checkpoint : null;
  const deviceCredential = typeof device.device_credential === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(device.device_credential) ? device.device_credential : null;
  const packages = mlsKeyPackages(device);
  await validatePublicKeys(signingKey, encryptionKey);
  if (backupCheckpoint && !allowBackupRestore) throw new HttpError(403, "Backup restore requires the account password", "backup_restore_requires_password");
  const existing = await db.selectFrom("devices").select(["user_id", "revoked_at", "signing_key", "encryption_key", "device_credential_hash"]).where("device_id", "=", deviceId).executeTakeFirst();
  if (!existing && !allowNewDevice) throw new HttpError(403, "A new device must be linked from an existing device or restored from backup", "device_link_required");
  if (existing && (existing.user_id !== userId || existing.revoked_at !== null)) throw new HttpError(403, "Device cannot be used", "device_rejected");
  if (existing && (!samePublicKey(existing.signing_key, signingKey) || !samePublicKey(existing.encryption_key, encryptionKey))) {
    throw new HttpError(403, "Device public keys do not match the registered identity", "device_key_mismatch");
  }
  if (existing && !existing.device_credential_hash && user.account_mode === "opaque") {
    throw new HttpError(403, "This device must finish its approved device link", "device_link_claim_required");
  }
  if (!existing && (backupCheckpoint || deviceCredential)) throw new HttpError(403, "Backup device is no longer registered", "backup_device_missing");
  const now = Date.now();
  let issuedDeviceCredential: string | undefined;
  if (!existing) {
    issuedDeviceCredential = randomId(32);
    await batch(env.DB, [
      db.insertInto("devices").values({ device_id: deviceId, user_id: userId, display_name: deviceName, signing_key: signingKey, encryption_key: encryptionKey, device_credential_hash: await sha256(issuedDeviceCredential), created_at: now, last_seen_at: now, revoked_at: null }),
      ...(await keyPackageInserts(db, deviceId, packages, now)),
    ]);
  } else {
    if (backupCheckpoint) {
      const checkpointHash = await sha256(backupCheckpoint);
      const checkpoint = await db.selectFrom("device_backup_checkpoints").select(["sent_event_count", "consumed_at"])
        .where("checkpoint_hash", "=", checkpointHash).where("device_id", "=", deviceId).where("user_id", "=", userId).executeTakeFirst();
      if (!checkpoint || checkpoint.consumed_at !== null) throw new HttpError(409, "This backup has already been restored or is no longer valid", "backup_checkpoint_invalid");
      const currentCount = await deviceSentEventCount(env, userId, deviceId);
      if (currentCount !== checkpoint.sent_event_count) throw new HttpError(409, "This backup predates messages sent by this device and cannot safely restore its MLS state", "backup_stale");
      const consumed = await db.updateTable("device_backup_checkpoints").set({ consumed_at: now })
        .where("checkpoint_hash", "=", checkpointHash).where("consumed_at", "is", null).executeTakeFirst();
      if (consumed.numUpdatedRows !== 1n) throw new HttpError(409, "This backup was restored concurrently", "backup_checkpoint_invalid");
      issuedDeviceCredential = randomId(32);
      await batch(env.DB, [
        db.updateTable("devices").set({ device_credential_hash: await sha256(issuedDeviceCredential), last_seen_at: now }).where("device_id", "=", deviceId),
        db.deleteFrom("sessions").where("device_id", "=", deviceId),
        db.deleteFrom("ws_tickets").where("device_id", "=", deviceId),
      ]);
      const roomIds = await db.selectFrom("room_devices").select("room_id").where("device_id", "=", deviceId).where("removed_at", "is", null).execute();
      await Promise.all(roomIds.map((room) => env.ROOMS.getByName(room.room_id).revokeDevice(deviceId)));
    } else {
      if (existing.device_credential_hash && (!deviceCredential || await sha256(deviceCredential) !== existing.device_credential_hash)) {
        throw new HttpError(403, "This device requires its possession credential", "device_credential_required");
      }
      if (!existing.device_credential_hash) issuedDeviceCredential = randomId(32);
    }
    await batch(env.DB, [
      db.updateTable("devices").set({ last_seen_at: now, ...(issuedDeviceCredential ? { device_credential_hash: await sha256(issuedDeviceCredential) } : {}) }).where("device_id", "=", deviceId),
      ...(await keyPackageInserts(db, deviceId, packages, now)),
    ]);
  }
  const token = await createSession(env, userId, deviceId);
  await clearLoginFailures(env, userId);
  return json({ access_token: token, user_id: userId, device_id: deviceId, display_name: user.display_name, avatar_url: avatarUrl(user.avatar_id), server_name: env.SERVER_NAME, ...sessionCapabilities(env), ...(issuedDeviceCredential ? { device_credential: issuedDeviceCredential } : {}) });
}

export async function issuePasskeyAuthenticationOptions(request: Request, env: Env): Promise<Response> {
  const preview = await readJson(request.clone() as unknown as Request, 2_048);
  await limitUnauthenticatedRequest(request, env, "passkey", typeof preview.user_id === "string" ? preview.user_id.trim().toLowerCase().split(":")[0].replace(/^@/, "") : "missing");
  return passkeyAuthenticationOptions(request, env);
}

export async function loginWithPasskey(request: Request, env: Env): Promise<Response> {
  const preview = await readJson(request.clone() as unknown as Request, 256_000);
  await limitUnauthenticatedRequest(request, env, "passkey", typeof preview.user_id === "string" ? preview.user_id.trim().toLowerCase().split(":")[0].replace(/^@/, "") : "missing");
  const result = await authenticatePasskey(request, env);
  await clearLoginFailures(env, result.user_id);
  return establishDeviceSession(env, result.user_id as UserId, result, result.device, false, false);
}

export async function issueDeviceSessionChallenge(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request, 2_048);
  const deviceId = stringField(body, "device_id", 96);
  const credential = stringField(body, "device_credential", 128);
  await limitUnauthenticatedRequest(request, env, "device-session", deviceId);
  const now = Date.now(); const expiresAt = now + DEVICE_SESSION_CHALLENGE_MS;
  const challenge: DeviceSessionChallenge = {
    version: 1, challenge_id: randomId(18), device_id: deviceId,
    challenge: randomId(32), expires_at: expiresAt, server_name: env.SERVER_NAME,
  };
  const db = createDatabase(env.DB);
  const eligible = /^[A-Za-z0-9_-]{32,128}$/.test(credential)
    ? await db.selectFrom("devices as d").innerJoin("users as u", "u.user_id", "d.user_id")
      .select("d.device_id").where("d.device_id", "=", deviceId).where("d.kind", "=", "user")
      .where("d.device_credential_hash", "=", await sha256(credential)).where("d.revoked_at", "is", null)
      .where("u.deletion_requested_at", "is", null).where("u.deleted_at", "is", null).executeTakeFirst()
    : null;
  const challengeHash = await sha256(challenge.challenge);
  if (eligible) {
    await db.insertInto("device_session_challenges").values({
      challenge_id: challenge.challenge_id, device_id: deviceId, challenge_hash: challengeHash,
      created_at: now, expires_at: expiresAt,
    }).onConflict((conflict) => conflict.column("device_id").doUpdateSet({
      challenge_id: challenge.challenge_id, challenge_hash: challengeHash,
      created_at: now, expires_at: expiresAt,
    })).execute();
  }
  // Unknown, revoked, and credential-less devices receive the same shape but no
  // D1 row. Only a holder of both possession factors can complete the proof.
  return json({ challenge }, 201);
}

export async function claimDeviceSession(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request, 4_096);
  const deviceId = stringField(body, "device_id", 96);
  const credential = stringField(body, "device_credential", 128);
  const challengeId = stringField(body, "challenge_id", 64);
  const challengeSecret = stringField(body, "challenge", 128);
  const signature = stringField(body, "signature", 512);
  await limitUnauthenticatedRequest(request, env, "device-session", deviceId);
  const invalid = () => { throw new HttpError(401, "Device proof is invalid or expired", "invalid_device_proof"); };
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(challengeId) || !/^[A-Za-z0-9_-]{32,128}$/.test(challengeSecret)
    || !/^[A-Za-z0-9_-]{32,128}$/.test(credential) || !exactBase64UrlBytes(signature, 64)) return invalid();
  const now = Date.now(); const db = createDatabase(env.DB);
  const proof = await db.selectFrom("device_session_challenges as c")
    .innerJoin("devices as d", "d.device_id", "c.device_id").innerJoin("users as u", "u.user_id", "d.user_id")
    .select(["c.challenge_id", "c.device_id", "c.expires_at", "d.user_id", "d.signing_key", "u.display_name", "u.avatar_id"])
    .where("c.challenge_id", "=", challengeId).where("c.device_id", "=", deviceId)
    .where("c.challenge_hash", "=", await sha256(challengeSecret)).where("c.expires_at", ">", now)
    .where("d.device_credential_hash", "=", await sha256(credential)).where("d.kind", "=", "user").where("d.revoked_at", "is", null)
    .where("u.deletion_requested_at", "is", null).where("u.deleted_at", "is", null).executeTakeFirst();
  if (!proof) return invalid();
  const challenge: DeviceSessionChallenge = {
    version: 1, challenge_id: proof.challenge_id, device_id: proof.device_id,
    challenge: challengeSecret, expires_at: proof.expires_at, server_name: typeof body.server_name === "string" && localDomain(body.server_name, env) ? body.server_name : env.SERVER_NAME,
  };
  try {
    const key = await crypto.subtle.importKey("jwk", JSON.parse(proof.signing_key) as JsonWebKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromB64url(signature), deviceSessionProofBytes(challenge)))) return invalid();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return invalid();
  }
  const consumed = await db.deleteFrom("device_session_challenges").where("challenge_id", "=", challengeId)
    .where("device_id", "=", deviceId).where("challenge_hash", "=", await sha256(challengeSecret)).where("expires_at", ">", Date.now()).executeTakeFirst();
  if (consumed.numDeletedRows !== 1n) return invalid();
  await db.updateTable("devices").set({ last_seen_at: now }).where("device_id", "=", deviceId).execute();
  const token = await createSession(env, proof.user_id, deviceId);
  return json({ access_token: token, user_id: proof.user_id, device_id: deviceId, display_name: proof.display_name,
    avatar_url: avatarUrl(proof.avatar_id), server_name: env.SERVER_NAME, ...sessionCapabilities(env) });
}

export async function cleanupExpiredDeviceSessionChallenges(env: Env, now = Date.now()): Promise<number> {
  const result = await createDatabase(env.DB).deleteFrom("device_session_challenges").where("expires_at", "<=", now).executeTakeFirst();
  return Number(result.numDeletedRows);
}
