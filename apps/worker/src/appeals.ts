import { randomId, readJson, stringField, HttpError, sha256, json } from "./http";
import { type Env } from "./env";
import { resolveAddress } from "./identity-domain";
import { limitUnauthenticatedRequest, recordLoginFailure } from "./abuse";
import { ACCOUNT_APPEAL_TTL_MS, RESOLVED_APPEAL_RETENTION_MS } from "./limits";
import { createDatabase } from "./database";
import { verifyPassword, passwordHash } from "./auth";
import { logSecurityEvent } from "./security-events";

type AppealCategory = "login_locked" | "device_lost" | "account_access";

function appealReceipt(now = Date.now()): string {
  return `appeal_${now.toString(36)}_${randomId(24)}`;
}

function appealReceiptIssuedAt(receipt: string): number | null {
  const match = receipt.match(/^appeal_([0-9a-z]{8,12})_([A-Za-z0-9_-]{32})$/);
  if (!match) return null;
  const issuedAt = Number.parseInt(match[1], 36);
  return Number.isSafeInteger(issuedAt) && issuedAt > 0 ? issuedAt : null;
}

export async function createAccountAppeal(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request, 2_048);
  const identifier = stringField(body, "user_id", 128).trim().toLowerCase();
  const userId = await resolveAddress(identifier.startsWith("@") ? identifier : `@${identifier}:${env.SERVER_NAME}`, env);
  const password = stringField(body, "password", 256);
  const category = body.category;
  if (category !== "login_locked" && category !== "device_lost" && category !== "account_access") {
    throw new HttpError(400, "Invalid appeal category", "invalid_input");
  }
  await limitUnauthenticatedRequest(request, env, "appeal", userId);
  const now = Date.now(); const receipt = appealReceipt(now); const expiresAt = now + ACCOUNT_APPEAL_TTL_MS;
  const db = createDatabase(env.DB);
  const user = await db.selectFrom("users").select(["user_id", "password_hash", "password_salt", "deletion_requested_at", "deleted_at"])
    .where("user_id", "=", userId).executeTakeFirst();
  let verified = false;
  if (user && user.deletion_requested_at === null && user.deleted_at === null) {
    try { verified = password.length >= 10 && await verifyPassword(password.length >= 10 ? password : password.padEnd(10, "\0"), user.password_hash, user.password_salt); }
    catch { verified = false; }
  } else {
    await passwordHash(password.length >= 10 ? password : password.padEnd(10, "\0"), new Uint8Array(16));
  }
  if (user && user.deletion_requested_at === null && user.deleted_at === null && !verified) await recordLoginFailure(env, userId);
  if (verified) {
    const receiptHash = await sha256(receipt);
    const pending = await db.selectFrom("account_appeals").select("appeal_id")
      .where("user_id", "=", userId).where("status", "=", "pending").executeTakeFirst();
    if (pending) {
      await db.updateTable("account_appeals").set({ receipt_hash: receiptHash, category: category as AppealCategory, updated_at: now, expires_at: expiresAt })
        .where("appeal_id", "=", pending.appeal_id).execute();
    } else {
      await db.insertInto("account_appeals").values({
        appeal_id: randomId(18), user_id: userId, receipt_hash: receiptHash, category: category as AppealCategory,
        status: "pending", created_at: now, updated_at: now, expires_at: expiresAt, resolved_at: null,
      }).execute();
    }
    logSecurityEvent("info", "security.account_appeal_submitted", { category: category as AppealCategory, replaced_pending: Boolean(pending) });
  }
  // Invalid credentials receive an indistinguishable, self-expiring receipt,
  // but cannot allocate durable D1 state or reveal whether an account exists.
  return json({ receipt, status: "pending", expires_at: expiresAt }, 202);
}

export async function accountAppealStatus(request: Request, env: Env, receipt: string): Promise<Response> {
  const issuedAt = appealReceiptIssuedAt(receipt);
  if (issuedAt === null) throw new HttpError(404, "Appeal not found", "not_found");
  await limitUnauthenticatedRequest(request, env, "appeal", receipt);
  const expiresAt = issuedAt + ACCOUNT_APPEAL_TTL_MS;
  if (expiresAt <= Date.now()) return json({ status: "expired", expires_at: expiresAt });
  const appeal = await createDatabase(env.DB).selectFrom("account_appeals").select(["status", "resolved_at"])
    .where("receipt_hash", "=", await sha256(receipt)).executeTakeFirst();
  return json({ status: appeal?.status ?? "pending", expires_at: expiresAt, resolved_at: appeal?.resolved_at ?? null });
}

export async function cleanupAccountAppeals(env: Env, now = Date.now()): Promise<number> {
  const db = createDatabase(env.DB);
  const row = await db.selectFrom("account_appeals").select(({ fn }) => fn.countAll<number>().as("count")).where((eb) => eb.or([
      eb.and([eb("status", "=", "pending"), eb("expires_at", "<=", now)]),
      eb.and([eb("status", "!=", "pending"), eb("resolved_at", "is not", null), eb("resolved_at", "<=", now - RESOLVED_APPEAL_RETENTION_MS)]),
    ])).executeTakeFirstOrThrow();
  if (Number(row.count) > 0) await db.deleteFrom("account_appeals").where((eb) => eb.or([
    eb.and([eb("status", "=", "pending"), eb("expires_at", "<=", now)]),
    eb.and([eb("status", "!=", "pending"), eb("resolved_at", "is not", null), eb("resolved_at", "<=", now - RESOLVED_APPEAL_RETENTION_MS)]),
  ])).execute();
  return Number(row.count);
}
