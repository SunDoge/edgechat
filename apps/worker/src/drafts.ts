import { fromB64url, b64url, HttpError, readJson, json } from "./http";
import { type Env, type AuthContext } from "./env";
import { type RoomId, type DraftEnvelope, canonicalDraftEnvelopeBytes, isNamespacedRoomId } from "@edgechat/protocol";
import { requireUser } from "./access";
import { createDatabase } from "./database";
import { batch } from "@sundoge/kysely-d1";
import { sql } from "kysely";

export function exactBase64UrlBytes(value: unknown, bytes: number): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
  try { const decoded = fromB64url(value); return decoded.byteLength === bytes && b64url(decoded) === value; }
  catch { return false; }
}

export async function putEncryptedDraft(request: Request, env: Env, auth: AuthContext, roomId: RoomId): Promise<Response> {
  requireUser(auth);
  const db = createDatabase(env.DB);
  const access = await db.selectFrom("room_members as rm")
    .innerJoin("room_devices as rd", (join) => join.onRef("rd.room_id", "=", "rm.room_id").on("rd.device_id", "=", auth.deviceId))
    .select("rm.room_id").where("rm.room_id", "=", roomId).where("rm.user_id", "=", auth.userId)
    .where("rm.removed_at", "is", null).where("rd.removed_at", "is", null).executeTakeFirst();
  if (!access) throw new HttpError(404, "Room not found", "not_found");
  const body = await readJson(request, 2_000_000);
  if (!Array.isArray(body.envelopes) || body.envelopes.length < 1 || body.envelopes.length > 50) {
    throw new HttpError(400, "Draft requires 1-50 device envelopes", "invalid_draft");
  }
  const targets = await db.selectFrom("devices").select("device_id").where("user_id", "=", auth.userId)
    .where("kind", "=", "user").where("revoked_at", "is", null).orderBy("device_id").limit(51).execute();
  if (targets.length > 50) throw new HttpError(409, "Account has too many active devices", "device_limit");
  const expected = new Set(targets.map((target) => target.device_id));
  const envelopes = body.envelopes as Array<Record<string, unknown>>;
  const received = new Set(envelopes.map((envelope) => envelope.target_device_id).filter((value): value is string => typeof value === "string"));
  if (received.size !== envelopes.length || received.size !== expected.size || [...expected].some((deviceId) => !received.has(deviceId))) {
    throw new HttpError(409, "Draft device set is stale", "draft_device_set_stale");
  }
  const source = await db.selectFrom("devices").select("signing_key").where("device_id", "=", auth.deviceId)
    .where("user_id", "=", auth.userId).where("revoked_at", "is", null).executeTakeFirstOrThrow();
  const signingKey = await crypto.subtle.importKey("jwk", JSON.parse(source.signing_key) as JsonWebKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const parsed: DraftEnvelope[] = [];
  for (const value of envelopes) {
    const key = value.ephemeral_key as Partial<JsonWebKey> | undefined;
    if (value.version !== 1 || value.room_id !== roomId || value.source_device_id !== auth.deviceId
      || typeof value.target_device_id !== "string" || !expected.has(value.target_device_id)
      || !Number.isSafeInteger(value.client_updated_at) || Number(value.client_updated_at) < 1 || Number(value.client_updated_at) > Date.now() + 24 * 60 * 60 * 1_000
      || key?.kty !== "EC" || key.crv !== "P-256" || !exactBase64UrlBytes(key.x, 32) || !exactBase64UrlBytes(key.y, 32)
      || !exactBase64UrlBytes(value.salt, 16) || !exactBase64UrlBytes(value.nonce, 12)
      || typeof value.ciphertext !== "string" || value.ciphertext.length < 20 || value.ciphertext.length > 32_000 || !/^[A-Za-z0-9_-]+$/.test(value.ciphertext)
      || !exactBase64UrlBytes(value.signature, 64)) throw new HttpError(400, "Invalid encrypted draft envelope", "invalid_draft");
    const envelope = value as unknown as DraftEnvelope;
    try {
      await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: key.x, y: key.y, ext: true }, { name: "ECDH", namedCurve: "P-256" }, false, []);
      const { signature: _, ...unsigned } = envelope;
      if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, signingKey, fromB64url(envelope.signature), canonicalDraftEnvelopeBytes(unsigned)))) {
        throw new HttpError(400, "Invalid draft signature", "invalid_signature");
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, "Invalid encrypted draft envelope", "invalid_draft");
    }
    parsed.push(envelope);
  }
  const now = Date.now();
  await batch(env.DB, [
    ...parsed.map((envelope) => db.insertInto("device_draft_envelopes").values({
      room_id: roomId, user_id: auth.userId, target_device_id: envelope.target_device_id, source_device_id: auth.deviceId,
      client_updated_at: envelope.client_updated_at, envelope_json: JSON.stringify(envelope), server_updated_at: now,
    }).onConflict((conflict) => conflict.columns(["room_id", "target_device_id"]).doUpdateSet({
      user_id: auth.userId, source_device_id: auth.deviceId, client_updated_at: envelope.client_updated_at,
      envelope_json: JSON.stringify(envelope), server_updated_at: sql<number>`max(device_draft_envelopes.server_updated_at + 1, ${now})`,
    }).where("device_draft_envelopes.client_updated_at", "<=", envelope.client_updated_at))),
    db.insertInto("sync_log").values({ recipient_user_id: auth.userId, kind: "device.event", room_id: roomId, seq: null, event_id: null,
      payload: JSON.stringify({ type: "draft.updated", room_id: roomId, source_device_id: auth.deviceId }), created_at: now }),
  ]);
  return json({ room_id: roomId, updated: parsed.length });
}

export async function encryptedDrafts(url: URL, env: Env, auth: AuthContext): Promise<Response> {
  requireUser(auth);
  const cursor = url.searchParams.get("cursor");
  if (cursor !== null && !isNamespacedRoomId(cursor)) throw new HttpError(400, "Invalid draft cursor", "invalid_cursor");
  const db = createDatabase(env.DB);
  let query = db.selectFrom("device_draft_envelopes as draft")
    .innerJoin("room_members as member", (join) => join.onRef("member.room_id", "=", "draft.room_id").on("member.user_id", "=", auth.userId))
    .select(["draft.room_id", "draft.envelope_json", "draft.server_updated_at"])
    .where("draft.target_device_id", "=", auth.deviceId).where("draft.user_id", "=", auth.userId)
    .where("member.removed_at", "is", null).orderBy("draft.room_id").limit(101);
  if (cursor) query = query.where("draft.room_id", ">", cursor);
  const rows = await query.execute(); const hasMore = rows.length > 100; const page = hasMore ? rows.slice(0, 100) : rows;
  return json({
    drafts: page.map((row) => ({ ...JSON.parse(row.envelope_json) as DraftEnvelope, server_updated_at: row.server_updated_at })),
    next_cursor: hasMore ? page.at(-1)?.room_id ?? null : null,
  });
}
