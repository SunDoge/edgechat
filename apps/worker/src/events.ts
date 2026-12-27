import { type Env, type AuthContext } from "./env";
import { type RoomId, type ClientEvent, isClientEventEnvelope, MAX_EVENT_CIPHERTEXT_LENGTH, canonicalEventBytes, MAX_MESSAGE_ATTACHMENTS, type RoomEvent } from "@edgechat/protocol";
import { HttpError, fromB64url, readJson, json } from "./http";
import { assertLocalId } from "./identity-domain";
import { createDatabase } from "./database";
import { visibleMessageEventTypes, MAX_PROFILE_AVATAR_BYTES } from "./limits";
import { consumeBotMessageCapability } from "./capabilities";
import { directRoomBlocked, roomLeavePending, directRequestState } from "./room-access";
import { appendRoomEvent } from "./event-ledger";
import { batch } from "@sundoge/kysely-d1";
import { notifyOfflineDevices } from "./push";
import { attachmentRetentionRequirement } from "./attachments";
import { processPendingAttachmentDeletions } from "./attachment-cleanup";

export async function verifyEvent(env: Env, auth: AuthContext, body: Record<string, unknown>, roomId: RoomId): Promise<ClientEvent> {
  const event = body as Partial<ClientEvent>;
  if (event.room_id !== roomId || event.sender !== auth.userId || event.device_id !== auth.deviceId) throw new HttpError(400, "Event identity mismatch", "invalid_event");
  if (!isClientEventEnvelope(event)) throw new HttpError(400, "Invalid event envelope", "invalid_event");
  assertLocalId(event.event_id, "$", env);
  if (typeof event.created_at !== "number" || Math.abs(Date.now() - event.created_at) > 24 * 60 * 60 * 1_000) throw new HttpError(400, "Invalid event time", "invalid_event");
  if (typeof event.ciphertext !== "string" || event.ciphertext.length > MAX_EVENT_CIPHERTEXT_LENGTH || !event.metadata || typeof event.metadata !== "object" || typeof event.signature !== "string") throw new HttpError(400, "Invalid encrypted event", "invalid_event");
  const complete = event as ClientEvent;
  const row = await createDatabase(env.DB).selectFrom("devices as d")
    .innerJoin("room_devices as rd", (join) => join.onRef("rd.device_id", "=", "d.device_id").on("rd.room_id", "=", roomId))
    .select("d.signing_key")
    .where("d.device_id", "=", auth.deviceId).where("d.user_id", "=", auth.userId).where("d.revoked_at", "is", null).where("rd.removed_at", "is", null).executeTakeFirst();
  if (!row) throw new HttpError(403, "This device has not joined the encrypted room", "device_not_in_room");
  const key = await crypto.subtle.importKey("jwk", JSON.parse(row.signing_key) as JsonWebKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const { signature: _, ...unsigned } = complete;
  const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromB64url(complete.signature), canonicalEventBytes(unsigned));
  if (!valid) throw new HttpError(400, "Invalid device signature", "invalid_signature");
  return complete;
}

async function resolveForwardAttachment(env: Env, userId: string, referenceId: string): Promise<{ attachment_id: string }> {
  const db = createDatabase(env.DB);
  const source = await db.selectFrom("attachments as a")
    .innerJoin("room_members as rm", "rm.room_id", "a.room_id")
    .select("a.attachment_id")
    .where("a.attachment_id", "=", referenceId).where("a.committed_event_id", "is not", null).where("a.source_deleted_at", "is", null)
    .where("rm.user_id", "=", userId).where("rm.removed_at", "is", null).executeTakeFirst();
  if (source) return source;
  const grant = await db.selectFrom("attachment_grants as g")
    .innerJoin("attachments as a", "a.attachment_id", "g.source_attachment_id")
    .innerJoin("room_members as rm", "rm.room_id", "g.room_id")
    .select("a.attachment_id")
    .where("g.grant_id", "=", referenceId).where("rm.user_id", "=", userId).where("rm.removed_at", "is", null).executeTakeFirst();
  if (!grant) throw new HttpError(404, "Forwarded attachment is unavailable", "forward_attachment_unavailable");
  return grant;
}

type EventAttachmentReference = { attachmentId: string; sourceAttachmentId: string | null };

type RoomProfileAvatarTransition = { attachmentId: string | null; previousAttachmentId: string | null };

function roomProfileAvatarTransition(event: ClientEvent): RoomProfileAvatarTransition | null {
  if (event.type !== "control.room.profile") return null;
  const attachmentId = event.metadata.room_profile_avatar_id;
  const previousAttachmentId = event.metadata.room_profile_previous_avatar_id;
  const valid = (value: unknown) => value === null || (typeof value === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(value));
  if (!valid(attachmentId) || !valid(previousAttachmentId)) {
    throw new HttpError(400, "Invalid encrypted room profile avatar metadata", "invalid_room_profile_avatar");
  }
  return { attachmentId: attachmentId as string | null, previousAttachmentId: previousAttachmentId as string | null };
}

export function eventAttachmentReferences(event: ClientEvent): EventAttachmentReference[] {
  const pluralIds = event.metadata.attachment_ids;
  const pluralSourceIds = event.metadata.forward_source_attachment_ids;
  const legacyId = typeof event.metadata.attachment_id === "string" ? event.metadata.attachment_id : null;
  const legacySourceId = typeof event.metadata.forward_source_attachment_id === "string" ? event.metadata.forward_source_attachment_id : null;
  if ((pluralIds !== undefined || pluralSourceIds !== undefined) && (legacyId || legacySourceId)) {
    throw new HttpError(400, "Conflicting attachment metadata", "invalid_attachment");
  }
  const ids = Array.isArray(pluralIds) ? pluralIds : legacyId ? [legacyId] : [];
  const sourceIds = Array.isArray(pluralSourceIds) ? pluralSourceIds : legacySourceId ? [legacySourceId] : [];
  if (ids.length > MAX_MESSAGE_ATTACHMENTS || (sourceIds.length && sourceIds.length !== ids.length)
    || ids.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(id))
    || sourceIds.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(id))
    || new Set(ids).size !== ids.length || new Set(sourceIds).size !== sourceIds.length) {
    throw new HttpError(400, "Invalid attachment metadata", "invalid_attachment");
  }
  if (ids.length && !visibleMessageEventTypes.has(event.type)) throw new HttpError(400, "Attachments require a visible message event", "invalid_attachment");
  if (ids.length && event.type === "message.contact") throw new HttpError(400, "Contact cards cannot reference attachments", "invalid_attachment");
  return ids.map((attachmentId, index) => ({ attachmentId, sourceAttachmentId: sourceIds[index] ?? null }));
}

export async function sendEvent(request: Request, env: Env, ctx: ExecutionContext, auth: AuthContext, roomId: RoomId): Promise<Response> {
  const body = await readJson(request);
  const event = await verifyEvent(env, auth, body, roomId);
  await consumeBotMessageCapability(env, auth, event);
  if (event.type === "typing.start" || event.type === "typing.stop") throw new HttpError(409, "Typing state is WebSocket-only and ephemeral", "ephemeral_only");
  if (event.type === "control.key.update") throw new HttpError(409, "Archive keys are device-wrapped inside segment format v3", "invalid_control_path");
  if (event.type === "control.group.commit" || event.type === "control.member.add" || event.type === "control.member.remove"
    || event.type === "control.device.add" || event.type === "control.device.revoke") {
    throw new HttpError(409, "Use the MLS membership endpoint for membership control events", "invalid_control_path");
  }
  const db = createDatabase(env.DB);
  const [roomEpoch, duplicateRow] = await Promise.all([
    db.selectFrom("rooms as room").innerJoin("room_members as member", (join) => join
      .onRef("member.room_id", "=", "room.room_id").on("member.user_id", "=", auth.userId))
      .select(["room.mls_epoch", "room.kind", "room.purpose", "member.role", "member.removed_at"])
      .where("room.room_id", "=", roomId).executeTakeFirst(),
    db.selectFrom("room_events").select("event_json").where("event_id", "=", event.event_id).where("room_id", "=", roomId).executeTakeFirst(),
  ]);
  const duplicate = duplicateRow ? JSON.parse(duplicateRow.event_json) as RoomEvent : null;
  if (duplicate && duplicate.signature !== event.signature) throw new HttpError(409, "Event ID is already bound to another signed envelope", "event_id_conflict");
  if (!duplicate && roomEpoch?.kind === "direct" && await directRoomBlocked(env, roomId)) throw new HttpError(403, "Conversation is unavailable", "direct_unavailable");
  const eventEpoch = Number(event.metadata.mls_epoch);
  if (!duplicate && (!roomEpoch || !Number.isInteger(eventEpoch) || eventEpoch !== roomEpoch.mls_epoch)) {
    throw new HttpError(409, "Encrypted event was created for a stale MLS epoch", "stale_epoch");
  }
  if (!roomEpoch) throw new HttpError(404, "Room not found", "not_found");
  if (!duplicate && await roomLeavePending(env, roomId, auth.userId)) {
    throw new HttpError(409, "Room leave is waiting for the owner to update encryption", "room_leave_pending");
  }
  if (event.type === "control.owner.transfer") {
    const targetUserId = event.metadata.target_user_id;
    if (typeof targetUserId !== "string") throw new HttpError(400, "Signed ownership target is required", "invalid_owner_transfer");
    assertLocalId(targetUserId, "@", env);
    if (targetUserId === auth.userId) throw new HttpError(400, "Ownership must be transferred to another member", "invalid_owner_transfer");
    if (roomEpoch.kind !== "group" || roomEpoch.purpose !== "chat" || roomEpoch.removed_at !== null) {
      throw new HttpError(409, "Only active group chats support ownership transfer", "invalid_owner_transfer");
    }
    const target = await db.selectFrom("room_members").select(["role", "removed_at"])
      .where("room_id", "=", roomId).where("user_id", "=", targetUserId).executeTakeFirst();
    if (!duplicate && (!target || target.removed_at !== null)) throw new HttpError(409, "The new owner must be an active room member", "invalid_owner_transfer");
    if (!duplicate && await roomLeavePending(env, roomId, targetUserId)) {
      throw new HttpError(409, "The selected member is waiting to leave this room", "owner_transfer_target_leaving");
    }
    const accepted = await appendRoomEvent(env, roomId, event, roomEpoch.mls_epoch);
    if (!duplicate || (roomEpoch.role === "owner" && target?.removed_at === null)) await batch(env.DB, [
      db.updateTable("room_members").set({ role: "member" }).where("room_id", "=", roomId).where("user_id", "=", auth.userId),
      db.updateTable("room_members").set({ role: "owner" }).where("room_id", "=", roomId).where("user_id", "=", targetUserId),
    ]);
    ctx.waitUntil(notifyOfflineDevices(env, roomId, auth.deviceId));
    return json({ event: accepted }, duplicate ? 200 : 201);
  }
  if (!duplicate && event.type === "control.room.profile"
    && (roomEpoch.kind !== "group" || roomEpoch.purpose !== "chat" || roomEpoch.role !== "owner" || roomEpoch.removed_at !== null)) {
    throw new HttpError(403, "Only the group owner may update the room profile", "room_profile_forbidden");
  }
  const profileAvatar = roomProfileAvatarTransition(event);
  if (!duplicate && profileAvatar) {
    const current = await db.selectFrom("room_profile_attachments").select(["attachment_id", "profile_seq"])
      .where("room_id", "=", roomId).executeTakeFirst();
    if ((current?.attachment_id ?? null) !== profileAvatar.previousAttachmentId) {
      throw new HttpError(409, "The encrypted room profile changed on another device", "room_profile_conflict");
    }
    if (profileAvatar.attachmentId !== null && profileAvatar.attachmentId !== profileAvatar.previousAttachmentId) {
      const uploaded = await db.selectFrom("attachments").select(["attachment_id", "committed_event_id", "ciphertext_bytes"])
        .where("attachment_id", "=", profileAvatar.attachmentId).where("room_id", "=", roomId)
        .where("uploader_user_id", "=", auth.userId).executeTakeFirst();
      if (!uploaded || uploaded.committed_event_id !== null || uploaded.ciphertext_bytes > MAX_PROFILE_AVATAR_BYTES + 16) {
        throw new HttpError(409, "Room profile avatar is missing or already committed", "invalid_room_profile_avatar");
      }
    }
  }
  if (!duplicate && roomEpoch.kind === "direct") {
    const requestState = await directRequestState(env, roomId);
    if (requestState?.status === "rejected") throw new HttpError(403, "Message request was rejected", "message_request_rejected");
    if (requestState?.status === "pending") {
      if (requestState.requester_user_id !== auth.userId) throw new HttpError(409, "Accept this message request before replying", "message_request_pending");
      if (event.type !== "message.text" || eventAttachmentReferences(event).length) {
        throw new HttpError(409, "A pending request allows one text message and no attachments", "message_request_text_only");
      }
      const existing = await db.selectFrom("room_events").select("event_id").where("room_id", "=", roomId)
        .where("event_type", "in", [...visibleMessageEventTypes]).executeTakeFirst();
      if (existing) throw new HttpError(429, "Wait for the recipient to accept this message request", "message_request_message_limit");
    }
  }
  let deleteTargetEventId: string | null = null;
  if (event.type === "message.delete") {
    const targetEventId = event.metadata.target_event_id;
    if (typeof targetEventId !== "string" || !targetEventId || targetEventId.length > 96 || targetEventId === event.event_id) {
      throw new HttpError(400, "Invalid message deletion target", "invalid_delete_target");
    }
    const target = await createDatabase(env.DB).selectFrom("room_events").select(["sender", "event_type"])
      .where("event_id", "=", targetEventId).where("room_id", "=", roomId).executeTakeFirst();
    if (!target) throw new HttpError(404, "Message deletion target not found", "delete_target_not_found");
    if (target.sender !== auth.userId || !visibleMessageEventTypes.has(target.event_type)) {
      throw new HttpError(403, "Only the sender may delete this message", "delete_forbidden");
    }
    deleteTargetEventId = targetEventId;
  }
  if (event.type === "message.edit" || event.type === "message.reaction") {
    const targetEventId = event.metadata.target_event_id;
    if (typeof targetEventId !== "string" || !targetEventId || targetEventId.length > 96 || targetEventId === event.event_id) {
      throw new HttpError(400, "Invalid message relation target", "invalid_relation_target");
    }
    const target = await db.selectFrom("room_events").select(["sender", "event_type"])
      .where("event_id", "=", targetEventId).where("room_id", "=", roomId).executeTakeFirst();
    if (!target || !visibleMessageEventTypes.has(target.event_type)) throw new HttpError(404, "Message relation target not found", "relation_target_not_found");
    if (event.type === "message.edit" && target.sender !== auth.userId) throw new HttpError(403, "Only the sender may edit this message", "edit_forbidden");
  }
  const attachmentReferences = eventAttachmentReferences(event);
  const forwardReferences = attachmentReferences.filter((reference) => reference.sourceAttachmentId);
  if (forwardReferences.length && forwardReferences.length !== attachmentReferences.length) throw new HttpError(400, "Cannot mix uploaded and forwarded attachments", "invalid_attachment");
  const forwardGrants: Array<{ grant_id: string; source_attachment_id: string }> = [];
  if (forwardReferences.length) {
    const referenceIds = forwardReferences.map((reference) => reference.attachmentId);
    const [existingGrants, attachmentCollisions] = await Promise.all([
      db.selectFrom("attachment_grants").select(["grant_id", "source_attachment_id", "room_id", "grant_event_id"]).where("grant_id", "in", referenceIds).execute(),
      db.selectFrom("attachments").select("attachment_id").where("attachment_id", "in", referenceIds).execute(),
    ]);
    const existingById = new Map(existingGrants.map((grant) => [grant.grant_id, grant]));
    const collisions = new Set(attachmentCollisions.map((attachment) => attachment.attachment_id));
    for (const reference of forwardReferences) {
      const sourceId = reference.sourceAttachmentId!;
      if (reference.attachmentId === sourceId || collisions.has(reference.attachmentId)) throw new HttpError(409, "Forward attachment reference is already in use", "forward_attachment_conflict");
      const existing = existingById.get(reference.attachmentId);
      if (existing && (existing.room_id !== roomId || existing.grant_event_id !== event.event_id)) throw new HttpError(409, "Forward attachment reference is already in use", "forward_attachment_conflict");
      const source = existing ? { attachment_id: existing.source_attachment_id } : await resolveForwardAttachment(env, auth.userId, sourceId);
      forwardGrants.push({ grant_id: reference.attachmentId, source_attachment_id: source.attachment_id });
    }
  } else if (attachmentReferences.length) {
    const ids = attachmentReferences.map((reference) => reference.attachmentId);
    const attachments = await db.selectFrom("attachments").select(["attachment_id", "committed_event_id"])
      .where("attachment_id", "in", ids).where("room_id", "=", roomId).where("uploader_user_id", "=", auth.userId).execute();
    const attachmentById = new Map(attachments.map((attachment) => [attachment.attachment_id, attachment]));
    if (ids.some((id) => { const attachment = attachmentById.get(id); return !attachment || Boolean(attachment.committed_event_id && attachment.committed_event_id !== event.event_id); })) {
      throw new HttpError(409, "Attachment is missing or already committed", "invalid_attachment");
    }
  }
  const accepted = await appendRoomEvent(env, roomId, event, roomEpoch.mls_epoch);
  if (forwardGrants.length) await batch(env.DB, forwardGrants.flatMap((grant) => [
    db.insertInto("attachment_grants").values({
      ...grant, room_id: roomId, granted_by_user_id: auth.userId, grant_event_id: accepted.event_id, grant_seq: accepted.seq, created_at: Date.now(),
    }).onConflict((conflict) => conflict.column("grant_id").doNothing()),
    attachmentRetentionRequirement(db, grant.source_attachment_id, roomId),
  ]));
  else if (attachmentReferences.length) await batch(env.DB, attachmentReferences.map((reference) => db.updateTable("attachments").set({ committed_event_id: accepted.event_id, committed_seq: accepted.seq, committed_at: Date.now() })
    .where("attachment_id", "=", reference.attachmentId).where("committed_event_id", "is", null)));
  if (!duplicate && profileAvatar) {
    await db.updateTable("room_profile_attachments").set({
      attachment_id: profileAvatar.attachmentId, profile_event_id: accepted.event_id, profile_seq: accepted.seq, updated_at: Date.now(),
    }).where("room_id", "=", roomId).where("profile_seq", "<", accepted.seq).execute();
    const projected = await db.selectFrom("room_profile_attachments").select(["attachment_id", "profile_event_id"])
      .where("room_id", "=", roomId).executeTakeFirst();
    if (projected?.profile_event_id === accepted.event_id) {
      const statements = [];
      if (profileAvatar.attachmentId) {
        const committed = await db.updateTable("attachments")
          .set({ committed_event_id: accepted.event_id, committed_seq: accepted.seq, committed_at: Date.now(), source_deleted_at: null })
          .where("attachment_id", "=", profileAvatar.attachmentId)
          .where((eb) => eb.exists(eb.selectFrom("room_profile_attachments as profile").select("profile.room_id")
            .where("profile.room_id", "=", roomId).where("profile.profile_event_id", "=", accepted.event_id)
            .whereRef("profile.attachment_id", "=", "attachments.attachment_id")))
          .executeTakeFirst();
        if (committed.numUpdatedRows > 0n) {
          const currentAttachment = await db.selectFrom("attachments").select("object_key").where("attachment_id", "=", profileAvatar.attachmentId).executeTakeFirst();
          if (currentAttachment) statements.push(
            db.deleteFrom("attachment_deletions").where("attachment_id", "=", profileAvatar.attachmentId),
            db.deleteFrom("retention_object_deletions").where("object_key", "=", currentAttachment.object_key),
          );
        }
      }
      const obsoleteProfileAttachments = await db.selectFrom("attachments as a")
        .leftJoin("room_events as event", "event.event_id", "a.committed_event_id")
        .select(["a.attachment_id", "a.object_key", "a.uploader_user_id", "a.ciphertext_bytes"])
        .where("a.room_id", "=", roomId).where("a.committed_at", "is not", null)
        .where((eb) => eb.or([
          eb("event.event_type", "=", "control.room.profile"),
          ...(profileAvatar.previousAttachmentId ? [eb("a.attachment_id", "=", profileAvatar.previousAttachmentId)] : []),
        ]))
        .where((eb) => eb.not(eb.exists(eb.selectFrom("room_profile_attachments as profile").select("profile.room_id")
          .whereRef("profile.attachment_id", "=", "a.attachment_id"))))
        .execute();
      if (obsoleteProfileAttachments.length) {
        const obsoleteIds = obsoleteProfileAttachments.map((item) => item.attachment_id);
        const grantedIds = new Set((await db.selectFrom("attachment_grants").select("source_attachment_id")
          .where("source_attachment_id", "in", obsoleteIds).execute()).map((item) => item.source_attachment_id));
        for (const previous of obsoleteProfileAttachments) {
          statements.push(db.updateTable("attachments").set({ source_deleted_at: accepted.created_at }).where("attachment_id", "=", previous.attachment_id));
          if (!grantedIds.has(previous.attachment_id)) statements.push(db.insertInto("attachment_deletions").values({ ...previous, delete_event_id: accepted.event_id, requested_at: Date.now(), attempts: 0, last_error: null })
            .onConflict((conflict) => conflict.column("attachment_id").doNothing()));
        }
      }
      if (statements.length) await batch(env.DB, statements);
    }
  }
  if (deleteTargetEventId) {
    const db = createDatabase(env.DB);
    const originals = await db.selectFrom("attachments").select("attachment_id")
      .where("room_id", "=", roomId).where("committed_event_id", "=", deleteTargetEventId).execute();
    const forwarded = await db.selectFrom("attachment_grants").select("source_attachment_id").where("grant_event_id", "=", deleteTargetEventId).execute();
    if (originals.length || forwarded.length) {
      await batch(env.DB, [
        ...originals.map((item) => db.updateTable("attachments").set({ source_deleted_at: accepted.created_at }).where("attachment_id", "=", item.attachment_id)),
        db.deleteFrom("attachment_grants").where("grant_event_id", "=", deleteTargetEventId),
      ]);
      const candidateIds = Array.from(new Set([...originals.map((item) => item.attachment_id), ...forwarded.map((item) => item.source_attachment_id)]));
      const deletable = await db.selectFrom("attachments as a").select(["a.attachment_id", "a.object_key", "a.uploader_user_id", "a.ciphertext_bytes"])
        .where("a.attachment_id", "in", candidateIds).where("a.source_deleted_at", "is not", null)
        .where((eb) => eb.not(eb.exists(eb.selectFrom("attachment_grants as g").select("g.grant_id").whereRef("g.source_attachment_id", "=", "a.attachment_id"))))
        .execute();
      if (deletable.length) await batch(env.DB, deletable.map((item) => db.insertInto("attachment_deletions").values({
        ...item, delete_event_id: accepted.event_id, requested_at: Date.now(), attempts: 0, last_error: null,
      }).onConflict((conflict) => conflict.column("attachment_id").doNothing())));
      await processPendingAttachmentDeletions(env, accepted.event_id);
    }
  }
  const isNewMessage = accepted.type === "message.text" || accepted.type === "message.file" || accepted.type === "message.contact";
  ctx.waitUntil(notifyOfflineDevices(env, roomId, auth.deviceId, isNewMessage ? accepted.seq : undefined));
  return json({ event: accepted }, 201);
}
