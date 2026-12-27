import { type Env } from "./env";
import { HttpError, readJson, stringField, randomId, sha256, json } from "./http";
import { type TimingSafeSubtleCrypto, storageLimits, defaultStorageLimits } from "./storage-ledger";
import { logSecurityEvent } from "./security-events";
import { createDatabase } from "./database";
import { registrationMode } from "./registration";
import { type UserId, isNamespacedRoomId, isNamespacedUserId, type RoomId } from "@edgechat/protocol";
import { resolveAddress } from "./identity-domain";
import { sql } from "kysely";
import { objectStore } from "./object-store";
import { READINESS_WRITE_INTENT_SLO_MS, READINESS_BACKGROUND_WORK_SLO_MS, READINESS_APPEAL_SLO_MS } from "./limits";
import { batch } from "@sundoge/kysely-d1";

export async function requireOperator(request: Request, env: Env, headerName = "authorization"): Promise<void> {
  const configured = env.OPERATOR_TOKEN;
  if (!configured || configured.length < 32) throw new HttpError(503, "Operator API is not configured", "operator_unavailable");
  const header = request.headers.get(headerName);
  const provided = header?.startsWith("Bearer ") ? header.slice(7) : "";
  const encoder = new TextEncoder();
  const [configuredHash, providedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(configured)),
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
  ]);
  if (!(crypto.subtle as TimingSafeSubtleCrypto).timingSafeEqual(configuredHash, providedHash)) {
    logSecurityEvent("warn", "security.operator_auth_failed");
    throw new HttpError(401, "Operator authentication required", "operator_unauthorized", { "www-authenticate": "Bearer" });
  }
}

export function requiredPositiveSafeInteger(body: Record<string, unknown>, key: string): number {
  const value = body[key];
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new HttpError(400, `Invalid ${key}`, "invalid_input");
  return value as number;
}

export async function operatorCreateRegistrationInvite(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request, 2_048);
  const label = body.label === undefined ? "" : stringField(body, "label", 80).trim();
  const maxUses = body.max_uses === undefined ? 1 : requiredPositiveSafeInteger(body, "max_uses");
  if (maxUses > 1_000) throw new HttpError(400, "max_uses cannot exceed 1000", "invalid_input");
  const expiresAt = body.expires_at === undefined || body.expires_at === null ? null : requiredPositiveSafeInteger(body, "expires_at");
  if (expiresAt !== null && expiresAt <= Date.now()) throw new HttpError(400, "expires_at must be in the future", "invalid_input");
  return createRegistrationInvite(env, label, maxUses, expiresAt);
}

export async function createRegistrationInvite(env: Env, label: string, maxUses: number, expiresAt: number | null) {
  const code = `ec_${randomId(32)}`;
  const inviteId = `invite_${randomId(18)}`;
  const createdAt = Date.now();
  await createDatabase(env.DB).insertInto("registration_invites").values({
    invite_id: inviteId, token_hash: await sha256(code), label, max_uses: maxUses,
    use_count: 0, expires_at: expiresAt, revoked_at: null, created_at: createdAt, last_used_at: null,
  }).execute();
  return json({ invite_id: inviteId, code, label, max_uses: maxUses, use_count: 0, expires_at: expiresAt, created_at: createdAt }, 201);
}

export async function operatorRegistrationInvites(env: Env): Promise<Response> {
  const rows = await createDatabase(env.DB).selectFrom("registration_invites")
    .select(["invite_id", "label", "max_uses", "use_count", "expires_at", "revoked_at", "created_at", "last_used_at"])
    .orderBy("created_at", "desc").limit(100).execute();
  return json({ registration_mode: registrationMode(env), invites: rows });
}

export async function operatorRevokeRegistrationInvite(env: Env, inviteId: string): Promise<Response> {
  if (!/^invite_[A-Za-z0-9_-]{24}$/.test(inviteId)) throw new HttpError(400, "Invalid invitation ID", "invalid_input");
  const revokedAt = Date.now();
  const result = await createDatabase(env.DB).updateTable("registration_invites").set({ revoked_at: revokedAt })
    .where("invite_id", "=", inviteId).where("revoked_at", "is", null).executeTakeFirst();
  if (!result.numUpdatedRows) {
    const existing = await createDatabase(env.DB).selectFrom("registration_invites").select("revoked_at").where("invite_id", "=", inviteId).executeTakeFirst();
    if (!existing) throw new HttpError(404, "Invitation not found", "invite_not_found");
    return json({ invite_id: inviteId, revoked_at: existing.revoked_at });
  }
  return json({ invite_id: inviteId, revoked_at: revokedAt });
}

export async function operatorSetStorageLimit(request: Request, env: Env, userId: UserId, remove: boolean): Promise<Response> {
  userId = await resolveAddress(userId, env);
  const db = createDatabase(env.DB);
  const user = await db.selectFrom("users").select("user_id").where("user_id", "=", userId).executeTakeFirst();
  if (!user) throw new HttpError(404, "User not found", "user_not_found");
  if (remove) {
    await db.deleteFrom("user_storage_limits").where("user_id", "=", userId).execute();
  } else {
    const body = await readJson(request, 1_024);
    const quotaBytes = requiredPositiveSafeInteger(body, "quota_bytes");
    const objectLimit = requiredPositiveSafeInteger(body, "object_limit");
    const eventQuotaBytes = body.event_quota_bytes === undefined ? null : requiredPositiveSafeInteger(body, "event_quota_bytes");
    const eventLimit = body.event_limit === undefined ? null : requiredPositiveSafeInteger(body, "event_limit");
    const updatedAt = Date.now();
    await db.insertInto("user_storage_limits").values({ user_id: userId, quota_bytes: quotaBytes, object_limit: objectLimit, event_quota_bytes: eventQuotaBytes, event_limit: eventLimit, updated_at: updatedAt })
      .onConflict((conflict) => conflict.column("user_id").doUpdateSet({ quota_bytes: quotaBytes, object_limit: objectLimit, event_quota_bytes: eventQuotaBytes, event_limit: eventLimit, updated_at: updatedAt })).execute();
  }
  const limits = await storageLimits(env, userId);
  return json({ user_id: userId, quota_bytes: limits.bytes, object_limit: limits.objects, event_quota_bytes: limits.eventBytes, event_limit: limits.events, quota_source: limits.source });
}

export async function operatorStorage(url: URL, env: Env): Promise<Response> {
  const db = createDatabase(env.DB);
  const requestedLimit = Number(url.searchParams.get("limit") ?? 50);
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) throw new HttpError(400, "Invalid limit", "invalid_input");
  const cursor = url.searchParams.get("cursor");
  if (cursor && cursor.length > 128) throw new HttpError(400, "Invalid cursor", "invalid_input");
  let usersQuery = db.selectFrom("users as u")
    .leftJoin("user_storage_usage as s", "s.user_id", "u.user_id")
    .leftJoin("user_storage_limits as l", "l.user_id", "u.user_id")
    .select(["u.user_id", "u.display_name", "u.avatar_bytes", "s.attachment_bytes", "s.archive_bytes", "s.attachment_objects", "s.archive_objects", "s.event_bytes", "s.event_count", "s.updated_at", "l.quota_bytes", "l.object_limit", "l.event_quota_bytes", "l.event_limit"])
    .orderBy("u.user_id").limit(requestedLimit + 1);
  if (cursor) usersQuery = usersQuery.where("u.user_id", ">", cursor);
  const [rows, usage, avatars, userCount, pendingWrites, pendingDeletes, pendingAvatarDeletes] = await Promise.all([
    usersQuery.execute(),
    db.selectFrom("user_storage_usage").select(({ fn }) => [
      fn.sum<number>("attachment_bytes").as("attachment_bytes"), fn.sum<number>("archive_bytes").as("archive_bytes"),
      fn.sum<number>("attachment_objects").as("attachment_objects"), fn.sum<number>("archive_objects").as("archive_objects"),
      fn.sum<number>("event_bytes").as("event_bytes"), fn.sum<number>("event_count").as("event_count"),
    ]).executeTakeFirst(),
    db.selectFrom("users").select(({ fn }) => [fn.sum<number>("avatar_bytes").as("bytes"), sql<number>`sum(case when avatar_bytes > 0 then 1 else 0 end)`.as("objects")]).executeTakeFirst(),
    db.selectFrom("users").select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow(),
    db.selectFrom("pending_r2_writes").select(({ fn }) => [fn.sum<number>("expected_bytes").as("bytes"), fn.countAll<number>().as("objects")]).executeTakeFirst(),
    db.selectFrom("attachment_deletions").select(({ fn }) => [fn.sum<number>("ciphertext_bytes").as("bytes"), fn.countAll<number>().as("objects")]).executeTakeFirst(),
    db.selectFrom("profile_avatar_deletions").select(({ fn }) => [fn.sum<number>("byte_size").as("bytes"), fn.countAll<number>().as("objects")]).executeTakeFirst(),
  ]);
  const hasMore = rows.length > requestedLimit;
  const page = hasMore ? rows.slice(0, requestedLimit) : rows;
  const defaults = defaultStorageLimits(env);
  const users = page.map((row) => {
    const attachmentBytes = Number(row.attachment_bytes ?? 0); const archiveBytes = Number(row.archive_bytes ?? 0); const avatarBytes = Number(row.avatar_bytes ?? 0);
    const attachmentObjects = Number(row.attachment_objects ?? 0); const archiveObjects = Number(row.archive_objects ?? 0);
    const avatarObjects = avatarBytes > 0 ? 1 : 0;
    return {
      user_id: row.user_id, display_name: row.display_name,
      attachment_bytes: attachmentBytes, archive_bytes: archiveBytes, avatar_bytes: avatarBytes, used_bytes: attachmentBytes + archiveBytes + avatarBytes,
      attachment_objects: attachmentObjects, archive_objects: archiveObjects, avatar_objects: avatarObjects, used_objects: attachmentObjects + archiveObjects + avatarObjects,
      quota_bytes: row.quota_bytes ?? defaults.bytes, object_limit: row.object_limit ?? defaults.objects,
      event_bytes: Number(row.event_bytes ?? 0), event_count: Number(row.event_count ?? 0),
      event_quota_bytes: row.event_quota_bytes ?? defaults.eventBytes, event_limit: row.event_limit ?? defaults.events,
      quota_source: row.quota_bytes === null ? "default" : "override", updated_at: row.updated_at,
    };
  });
  const attachmentBytes = Number(usage?.attachment_bytes ?? 0); const archiveBytes = Number(usage?.archive_bytes ?? 0);
  const attachmentObjects = Number(usage?.attachment_objects ?? 0); const archiveObjects = Number(usage?.archive_objects ?? 0);
  const avatarBytes = Number(avatars?.bytes ?? 0); const avatarObjects = Number(avatars?.objects ?? 0);
  return json({
    defaults: { quota_bytes: defaults.bytes, object_limit: defaults.objects, event_quota_bytes: defaults.eventBytes, event_limit: defaults.events },
    totals: {
      users: Number(userCount.count), attachment_bytes: attachmentBytes, archive_bytes: archiveBytes, avatar_bytes: avatarBytes, used_bytes: attachmentBytes + archiveBytes + avatarBytes,
      attachment_objects: attachmentObjects, archive_objects: archiveObjects, avatar_objects: avatarObjects, used_objects: attachmentObjects + archiveObjects + avatarObjects,
      event_bytes: Number(usage?.event_bytes ?? 0), event_count: Number(usage?.event_count ?? 0),
      pending_write_bytes: Number(pendingWrites?.bytes ?? 0), pending_write_objects: Number(pendingWrites?.objects ?? 0),
      pending_delete_bytes: Number(pendingDeletes?.bytes ?? 0) + Number(pendingAvatarDeletes?.bytes ?? 0), pending_delete_objects: Number(pendingDeletes?.objects ?? 0) + Number(pendingAvatarDeletes?.objects ?? 0),
    },
    users, next_cursor: hasMore ? page.at(-1)?.user_id ?? null : null,
  });
}

type ReadinessRow = {
  active_users: number; active_devices: number; rooms: number; sync_cursor_high_water: number;
  ledger_bytes: number; ledger_objects: number;
  pending_writes: number; pending_writes_oldest_at: number | null;
  pending_object_deletions: number; pending_object_deletions_oldest_at: number | null;
  repair_jobs: number; repair_jobs_oldest_at: number | null;
  account_deletions: number; account_deletions_oldest_at: number | null;
  device_revocations: number; device_revocations_oldest_at: number | null;
  peer_recoveries: number; peer_recoveries_oldest_at: number | null;
  pending_appeals: number; pending_appeals_oldest_at: number | null;
};

function age(now: number, timestamp: number | null): number | null {
  return timestamp === null ? null : Math.max(0, now - Number(timestamp));
}

export async function operatorReadiness(env: Env): Promise<Response> {
  // Construction validates provider selection and required bindings/secrets but
  // performs no object-store request, preserving the D1-only readiness budget.
  objectStore(env);
  const db = createDatabase(env.DB); const now = Date.now();
  const result = await sql<ReadinessRow>`SELECT
    (SELECT count(*) FROM users WHERE deleted_at IS NULL) AS active_users,
    (SELECT count(*) FROM devices WHERE revoked_at IS NULL) AS active_devices,
    (SELECT count(*) FROM rooms) AS rooms,
    COALESCE((SELECT max(cursor) FROM sync_log), 0) AS sync_cursor_high_water,
    COALESCE((SELECT sum(attachment_bytes + archive_bytes) FROM user_storage_usage), 0)
      + COALESCE((SELECT sum(avatar_bytes) FROM users), 0) AS ledger_bytes,
    COALESCE((SELECT sum(attachment_objects + archive_objects) FROM user_storage_usage), 0)
      + COALESCE((SELECT sum(CASE WHEN avatar_bytes > 0 THEN 1 ELSE 0 END) FROM users), 0) AS ledger_objects,
    (SELECT count(*) FROM pending_r2_writes) AS pending_writes,
    (SELECT min(created_at) FROM pending_r2_writes) AS pending_writes_oldest_at,
    (SELECT count(*) FROM attachment_deletions) + (SELECT count(*) FROM retention_object_deletions)
      + (SELECT count(*) FROM profile_avatar_deletions) AS pending_object_deletions,
    (SELECT min(requested_at) FROM (
      SELECT requested_at FROM attachment_deletions UNION ALL
      SELECT requested_at FROM retention_object_deletions UNION ALL
      SELECT requested_at FROM profile_avatar_deletions
    )) AS pending_object_deletions_oldest_at,
    (SELECT count(*) FROM history_repair_jobs) + (SELECT count(*) FROM attachment_repair_jobs)
      + (SELECT count(*) FROM archive_segment_repair_jobs) + (SELECT count(*) FROM profile_avatar_repair_jobs) AS repair_jobs,
    (SELECT min(detected_at) FROM (
      SELECT detected_at FROM history_repair_jobs UNION ALL
      SELECT detected_at FROM attachment_repair_jobs UNION ALL
      SELECT detected_at FROM archive_segment_repair_jobs UNION ALL
      SELECT detected_at FROM profile_avatar_repair_jobs
    )) AS repair_jobs_oldest_at,
    (SELECT count(*) FROM account_deletions WHERE status != 'complete') AS account_deletions,
    (SELECT min(updated_at) FROM account_deletions WHERE status != 'complete') AS account_deletions_oldest_at,
    (SELECT count(*) FROM device_revocations WHERE status != 'complete') AS device_revocations,
    (SELECT min(updated_at) FROM device_revocations WHERE status != 'complete') AS device_revocations_oldest_at,
    (SELECT count(*) FROM room_peer_recoveries WHERE status NOT IN ('complete', 'cancelled')) AS peer_recoveries,
    (SELECT min(updated_at) FROM room_peer_recoveries WHERE status NOT IN ('complete', 'cancelled')) AS peer_recoveries_oldest_at,
    (SELECT count(*) FROM account_appeals WHERE status = 'pending') AS pending_appeals,
    (SELECT min(created_at) FROM account_appeals WHERE status = 'pending') AS pending_appeals_oldest_at`.execute(db);
  const row = result.rows[0];
  if (!row) throw new HttpError(503, "Readiness query returned no row", "readiness_unavailable");
  const ages = {
    pending_writes: age(now, row.pending_writes_oldest_at),
    pending_object_deletions: age(now, row.pending_object_deletions_oldest_at),
    repair_jobs: age(now, row.repair_jobs_oldest_at),
    account_deletions: age(now, row.account_deletions_oldest_at),
    device_revocations: age(now, row.device_revocations_oldest_at),
    peer_recoveries: age(now, row.peer_recoveries_oldest_at),
    pending_appeals: age(now, row.pending_appeals_oldest_at),
  };
  const degraded_reasons: string[] = [];
  if (ages.pending_writes !== null && ages.pending_writes > READINESS_WRITE_INTENT_SLO_MS) degraded_reasons.push("stale_r2_write_intents");
  for (const key of ["pending_object_deletions", "repair_jobs", "account_deletions", "device_revocations", "peer_recoveries"] as const) {
    if (ages[key] !== null && ages[key] > READINESS_BACKGROUND_WORK_SLO_MS) degraded_reasons.push(`stale_${key}`);
  }
  if (ages.pending_appeals !== null && ages.pending_appeals > READINESS_APPEAL_SLO_MS) degraded_reasons.push("stale_pending_appeals");
  return json({
    status: degraded_reasons.length ? "degraded" : "healthy", generated_at: now, degraded_reasons,
    inventory: {
      active_users: Number(row.active_users), active_devices: Number(row.active_devices), rooms: Number(row.rooms), sync_cursor_high_water: Number(row.sync_cursor_high_water),
      ledger_bytes: Number(row.ledger_bytes), ledger_objects: Number(row.ledger_objects),
    },
    queues: {
      pending_writes: { count: Number(row.pending_writes), oldest_age_ms: ages.pending_writes },
      pending_object_deletions: { count: Number(row.pending_object_deletions), oldest_age_ms: ages.pending_object_deletions },
      repair_jobs: { count: Number(row.repair_jobs), oldest_age_ms: ages.repair_jobs },
      account_deletions: { count: Number(row.account_deletions), oldest_age_ms: ages.account_deletions },
      device_revocations: { count: Number(row.device_revocations), oldest_age_ms: ages.device_revocations },
      peer_recoveries: { count: Number(row.peer_recoveries), oldest_age_ms: ages.peer_recoveries },
      pending_appeals: { count: Number(row.pending_appeals), oldest_age_ms: ages.pending_appeals },
    },
    slo_ms: { write_intent: READINESS_WRITE_INTENT_SLO_MS, background_work: READINESS_BACKGROUND_WORK_SLO_MS, pending_appeal: READINESS_APPEAL_SLO_MS },
    object_store: {
      provider: env.OBJECT_STORE_PROVIDER ?? "r2",
      probed: false,
      operation_logging: env.OBJECT_STORE_OPERATION_LOGGING === "true",
    },
    storage_source: "d1_ledger",
  });
}

export async function operatorRooms(url: URL, env: Env): Promise<Response> {
  const db = createDatabase(env.DB);
  const requestedLimit = Number(url.searchParams.get("limit") ?? 50);
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) throw new HttpError(400, "Invalid limit", "invalid_input");
  const cursor = url.searchParams.get("cursor");
  if (cursor && (cursor.length > 255 || !isNamespacedRoomId(cursor))) throw new HttpError(400, "Invalid cursor", "invalid_input");
  const policy = url.searchParams.get("policy") ?? "all";
  if (policy !== "all" && policy !== "finite" && policy !== "indefinite") throw new HttpError(400, "Invalid policy", "invalid_input");

  let roomsQuery = db.selectFrom("rooms").select([
    "room_id", "kind", "purpose", "name", "current_seq", "retention_days", "retention_floor_seq",
    "retention_generation", "retention_gc_at", "retention_min_device_copies", "created_at",
  ]).orderBy("room_id").limit(requestedLimit + 1);
  if (cursor) roomsQuery = roomsQuery.where("room_id", ">", cursor);
  if (policy === "finite") roomsQuery = roomsQuery.where("retention_days", "is not", null);
  if (policy === "indefinite") roomsQuery = roomsQuery.where("retention_days", "is", null);

  const [rows, totals, archives, pendingDeletes] = await Promise.all([
    roomsQuery.execute(),
    db.selectFrom("rooms").select(({ fn }) => [
      fn.countAll<number>().as("rooms"),
      sql<number>`sum(case when retention_days is null then 1 else 0 end)`.as("indefinite_rooms"),
      sql<number>`sum(case when retention_days is not null then 1 else 0 end)`.as("finite_rooms"),
    ]).executeTakeFirstOrThrow(),
    db.selectFrom("archive_segments").select(({ fn }) => [fn.countAll<number>().as("objects"), fn.sum<number>("byte_size").as("bytes")]).executeTakeFirst(),
    db.selectFrom("retention_object_deletions").select(({ fn }) => [fn.countAll<number>().as("objects"), fn.sum<number>("ciphertext_bytes").as("bytes")]).executeTakeFirst(),
  ]);
  const hasMore = rows.length > requestedLimit;
  const page = hasMore ? rows.slice(0, requestedLimit) : rows;
  const roomIds = page.map((room) => room.room_id);
  const [members, devices, acknowledgements, roomArchives] = roomIds.length ? await Promise.all([
    db.selectFrom("room_members").select(({ fn }) => ["room_id", fn.countAll<number>().as("count")])
      .where("room_id", "in", roomIds).where("removed_at", "is", null).groupBy("room_id").execute(),
    db.selectFrom("room_devices as rd").innerJoin("devices as d", "d.device_id", "rd.device_id")
      .innerJoin("room_members as rm", (join) => join.onRef("rm.room_id", "=", "rd.room_id").onRef("rm.user_id", "=", "rd.user_id"))
      .select(({ fn }) => ["rd.room_id", fn.countAll<number>().as("count")]).where("rd.room_id", "in", roomIds)
      .where("rd.removed_at", "is", null).where("d.revoked_at", "is", null).where("rm.removed_at", "is", null).groupBy("rd.room_id").execute(),
    db.selectFrom("room_retention_acks as ack").innerJoin("rooms as r", (join) => join.onRef("r.room_id", "=", "ack.room_id").onRef("r.retention_generation", "=", "ack.generation"))
      .innerJoin("room_devices as rd", (join) => join.onRef("rd.room_id", "=", "ack.room_id").onRef("rd.device_id", "=", "ack.device_id"))
      .innerJoin("devices as d", "d.device_id", "ack.device_id")
      .innerJoin("room_members as rm", (join) => join.onRef("rm.room_id", "=", "ack.room_id").onRef("rm.user_id", "=", "rd.user_id"))
      .select(({ fn }) => ["ack.room_id", fn.countAll<number>().as("devices"), fn.max<number>("ack.through_seq").as("highest_seq")])
      .where("ack.room_id", "in", roomIds).where("rd.removed_at", "is", null).where("d.revoked_at", "is", null)
      .where("rm.removed_at", "is", null).groupBy("ack.room_id").execute(),
    db.selectFrom("archive_segments").select(({ fn }) => ["room_id", fn.countAll<number>().as("objects"), fn.sum<number>("byte_size").as("bytes")])
      .where("room_id", "in", roomIds).groupBy("room_id").execute(),
  ]) : [[], [], [], []];
  const keyed = <T extends { room_id: string }>(values: T[]) => new Map(values.map((value) => [value.room_id, value]));
  const memberMap = keyed(members); const deviceMap = keyed(devices); const acknowledgementMap = keyed(acknowledgements); const archiveMap = keyed(roomArchives);
  return json({
    totals: {
      rooms: Number(totals.rooms), finite_rooms: Number(totals.finite_rooms ?? 0), indefinite_rooms: Number(totals.indefinite_rooms ?? 0),
      archive_bytes: Number(archives?.bytes ?? 0), archive_objects: Number(archives?.objects ?? 0),
      pending_delete_bytes: Number(pendingDeletes?.bytes ?? 0), pending_delete_objects: Number(pendingDeletes?.objects ?? 0),
    },
    rooms: page.map((room) => ({
      ...room,
      active_members: Number(memberMap.get(room.room_id)?.count ?? 0),
      active_devices: Number(deviceMap.get(room.room_id)?.count ?? 0),
      acknowledged_devices: Number(acknowledgementMap.get(room.room_id)?.devices ?? 0),
      highest_acknowledged_seq: Number(acknowledgementMap.get(room.room_id)?.highest_seq ?? room.retention_floor_seq),
      archive_bytes: Number(archiveMap.get(room.room_id)?.bytes ?? 0),
      archive_objects: Number(archiveMap.get(room.room_id)?.objects ?? 0),
    })),
    next_cursor: hasMore ? page.at(-1)?.room_id ?? null : null,
  });
}

export async function operatorReports(url: URL, env: Env): Promise<Response> {
  const db = createDatabase(env.DB);
  const requestedLimit = Number(url.searchParams.get("limit") ?? 50);
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) throw new HttpError(400, "Invalid limit", "invalid_input");
  const cursor = url.searchParams.get("cursor");
  if (cursor && (cursor.length > 64 || !/^[A-Za-z0-9_-]+$/.test(cursor))) throw new HttpError(400, "Invalid cursor", "invalid_input");
  const status = url.searchParams.get("status") ?? "open";
  if (status !== "all" && status !== "open" && status !== "confirmed" && status !== "dismissed") throw new HttpError(400, "Invalid report status", "invalid_input");
  let query = db.selectFrom("room_reports").select([
    "report_id", "room_id", "reporter_user_id", "reported_user_id", "category", "event_id", "status", "resolution_note", "created_at", "reviewed_at",
  ]).orderBy("report_id").limit(requestedLimit + 1);
  if (cursor) query = query.where("report_id", ">", cursor);
  if (status !== "all") query = query.where("status", "=", status);
  const [rows, totals] = await Promise.all([
    query.execute(),
    db.selectFrom("room_reports").select([
      sql<number>`count(*)`.as("total"),
      sql<number>`sum(case when status = 'open' then 1 else 0 end)`.as("open"),
      sql<number>`sum(case when status = 'confirmed' then 1 else 0 end)`.as("confirmed"),
      sql<number>`sum(case when status = 'dismissed' then 1 else 0 end)`.as("dismissed"),
    ]).executeTakeFirstOrThrow(),
  ]);
  const hasMore = rows.length > requestedLimit; const page = hasMore ? rows.slice(0, requestedLimit) : rows;
  return json({
    totals: { total: Number(totals.total), open: Number(totals.open ?? 0), confirmed: Number(totals.confirmed ?? 0), dismissed: Number(totals.dismissed ?? 0) },
    reports: page, next_cursor: hasMore ? page.at(-1)?.report_id ?? null : null,
  });
}

export async function operatorAppeals(url: URL, env: Env): Promise<Response> {
  const db = createDatabase(env.DB);
  const requestedLimit = Number(url.searchParams.get("limit") ?? 50);
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) throw new HttpError(400, "Invalid limit", "invalid_input");
  const cursor = url.searchParams.get("cursor");
  if (cursor && (cursor.length > 64 || !/^[A-Za-z0-9_-]+$/.test(cursor))) throw new HttpError(400, "Invalid cursor", "invalid_input");
  const status = url.searchParams.get("status") ?? "pending";
  if (status !== "all" && status !== "pending" && status !== "approved" && status !== "denied") throw new HttpError(400, "Invalid appeal status", "invalid_input");
  let query = db.selectFrom("account_appeals").select([
    "appeal_id", "user_id", "category", "status", "created_at", "updated_at", "expires_at", "resolved_at",
  ]).orderBy("appeal_id").limit(requestedLimit + 1);
  if (cursor) query = query.where("appeal_id", ">", cursor);
  if (status !== "all") query = query.where("status", "=", status);
  const [rows, totals] = await Promise.all([
    query.execute(),
    db.selectFrom("account_appeals").select([
      sql<number>`count(*)`.as("total"),
      sql<number>`sum(case when status = 'pending' then 1 else 0 end)`.as("pending"),
      sql<number>`sum(case when status = 'approved' then 1 else 0 end)`.as("approved"),
      sql<number>`sum(case when status = 'denied' then 1 else 0 end)`.as("denied"),
    ]).executeTakeFirstOrThrow(),
  ]);
  const hasMore = rows.length > requestedLimit; const page = hasMore ? rows.slice(0, requestedLimit) : rows;
  return json({
    totals: { total: Number(totals.total), pending: Number(totals.pending ?? 0), approved: Number(totals.approved ?? 0), denied: Number(totals.denied ?? 0) },
    appeals: page, next_cursor: hasMore ? page.at(-1)?.appeal_id ?? null : null,
  });
}

export async function operatorResolveAppeal(request: Request, env: Env, appealId: string): Promise<Response> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(appealId)) throw new HttpError(400, "Invalid appeal ID", "invalid_input");
  const body = await readJson(request, 2_048); const resolution = body.resolution;
  if (resolution !== "approved" && resolution !== "denied") throw new HttpError(400, "Invalid appeal resolution", "invalid_input");
  const unlockLogin = body.unlock_login === true;
  if (body.unlock_login !== undefined && typeof body.unlock_login !== "boolean") throw new HttpError(400, "unlock_login must be boolean", "invalid_input");
  const note = body.note === undefined || body.note === null ? null : stringField(body, "note", 500).trim() || null;
  const db = createDatabase(env.DB);
  const appeal = await db.selectFrom("account_appeals").select(["appeal_id", "user_id", "category", "status"])
    .where("appeal_id", "=", appealId).executeTakeFirst();
  if (!appeal) throw new HttpError(404, "Appeal not found", "not_found");
  if (appeal.status !== "pending") throw new HttpError(409, "Appeal has already been resolved", "appeal_resolved");
  if (unlockLogin && (resolution !== "approved" || appeal.category !== "login_locked")) {
    throw new HttpError(400, "Login unlock is valid only for approved login-lock appeals", "invalid_input");
  }
  const now = Date.now(); const actionId = randomId(18);
  await batch(env.DB, [
    db.updateTable("account_appeals").set({ status: resolution, updated_at: now, resolved_at: now })
      .where("appeal_id", "=", appealId).where("status", "=", "pending"),
    db.insertInto("operator_appeal_actions").values({ action_id: actionId, appeal_id: appealId, resolution, login_unlocked: unlockLogin ? 1 : 0, note, created_at: now }),
    ...(unlockLogin ? [db.deleteFrom("login_failure_state").where("user_id", "=", appeal.user_id)] : []),
  ]);
  logSecurityEvent("info", "security.account_appeal_resolved", { resolution, login_unlocked: unlockLogin });
  const updated = await db.selectFrom("account_appeals").select([
    "appeal_id", "user_id", "category", "status", "created_at", "updated_at", "expires_at", "resolved_at",
  ]).where("appeal_id", "=", appealId).executeTakeFirstOrThrow();
  return json({ appeal: updated, action: { action_id: actionId, resolution, login_unlocked: unlockLogin, note, created_at: now } });
}

export async function operatorLoginLocks(url: URL, env: Env): Promise<Response> {
  const db = createDatabase(env.DB);
  const requestedLimit = Number(url.searchParams.get("limit") ?? 50);
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) throw new HttpError(400, "Invalid limit", "invalid_input");
  const cursor = url.searchParams.get("cursor");
  if (cursor && (cursor.length > 255 || !isNamespacedUserId(cursor))) throw new HttpError(400, "Invalid cursor", "invalid_input");
  const status = url.searchParams.get("status") ?? "active";
  if (status !== "active" && status !== "all") throw new HttpError(400, "Invalid login lock status", "invalid_input");
  const now = Date.now();
  let query = db.selectFrom("login_failure_state as state").innerJoin("users as user", "user.user_id", "state.user_id")
    .select(["state.user_id", "user.display_name", "state.window_started_at", "state.failure_count", "state.blocked_until", "state.updated_at"])
    .orderBy("state.user_id").limit(requestedLimit + 1);
  if (cursor) query = query.where("state.user_id", ">", cursor);
  if (status === "active") query = query.where("state.blocked_until", ">", now);
  const [rows, totals] = await Promise.all([
    query.execute(),
    db.selectFrom("login_failure_state").select([
      sql<number>`count(*)`.as("total"),
      sql<number>`sum(case when blocked_until > ${now} then 1 else 0 end)`.as("active"),
    ]).executeTakeFirstOrThrow(),
  ]);
  const hasMore = rows.length > requestedLimit; const page = hasMore ? rows.slice(0, requestedLimit) : rows;
  return json({
    totals: { total: Number(totals.total), active: Number(totals.active ?? 0) },
    locks: page.map((row) => ({ ...row, active: row.blocked_until !== null && Number(row.blocked_until) > now })),
    next_cursor: hasMore ? page.at(-1)?.user_id ?? null : null,
  });
}

export async function operatorUnlockLogin(request: Request, env: Env, userId: UserId): Promise<Response> {
  userId = await resolveAddress(userId, env);
  const body = await readJson(request, 2_048);
  const note = body.note === undefined || body.note === null ? null : stringField(body, "note", 500).trim() || null;
  const db = createDatabase(env.DB);
  const user = await db.selectFrom("users").select("user_id").where("user_id", "=", userId).executeTakeFirst();
  if (!user) throw new HttpError(404, "User not found", "user_not_found");
  const previous = await db.selectFrom("login_failure_state").select(["failure_count", "blocked_until"]).where("user_id", "=", userId).executeTakeFirst();
  if (!previous) return json({ user_id: userId, unlocked: false, action: null });
  const actionId = randomId(18); const createdAt = Date.now();
  await batch(env.DB, [
    db.deleteFrom("login_failure_state").where("user_id", "=", userId),
    db.insertInto("operator_login_unlock_actions").values({
      action_id: actionId, user_id: userId, previous_failure_count: Number(previous.failure_count),
      previous_blocked_until: previous.blocked_until === null ? null : Number(previous.blocked_until), note, created_at: createdAt,
    }),
  ]);
  return json({
    user_id: userId, unlocked: true,
    action: { action_id: actionId, previous_failure_count: Number(previous.failure_count), previous_blocked_until: previous.blocked_until, note, created_at: createdAt },
  });
}

export async function operatorResolveReport(request: Request, env: Env, reportId: string): Promise<Response> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(reportId)) throw new HttpError(400, "Invalid report ID", "invalid_input");
  const body = await readJson(request, 2_048); const resolution = body.resolution;
  if (resolution !== "confirmed" && resolution !== "dismissed") throw new HttpError(400, "Invalid report resolution", "invalid_input");
  const note = body.note === undefined || body.note === null ? null : stringField(body, "note", 500).trim() || null;
  const db = createDatabase(env.DB);
  const report = await db.selectFrom("room_reports").select("report_id").where("report_id", "=", reportId).executeTakeFirst();
  if (!report) throw new HttpError(404, "Report not found", "not_found");
  const now = Date.now(); const actionId = randomId(18);
  await batch(env.DB, [
    db.updateTable("room_reports").set({ status: resolution, resolution_note: note, reviewed_at: now }).where("report_id", "=", reportId),
    db.insertInto("operator_report_actions").values({ action_id: actionId, report_id: reportId, resolution, note, created_at: now }),
  ]);
  const updated = await db.selectFrom("room_reports").select([
    "report_id", "room_id", "reporter_user_id", "reported_user_id", "category", "event_id", "status", "resolution_note", "created_at", "reviewed_at",
  ]).where("report_id", "=", reportId).executeTakeFirstOrThrow();
  return json({ report: updated, action: { action_id: actionId, resolution, note, created_at: now } });
}

export async function operatorRoomRetention(request: Request, env: Env, roomId: RoomId): Promise<Response> {
  const db = createDatabase(env.DB);
  const room = await db.selectFrom("rooms").select(["room_id", "retention_days", "retention_floor_seq", "retention_generation", "retention_min_device_copies"])
    .where("room_id", "=", roomId).executeTakeFirst();
  if (!room) throw new HttpError(404, "Room not found", "not_found");
  if (request.method === "PUT") {
    const body = await readJson(request, 1_024);
    const days = body.retention_days;
    const minimumCopies = body.minimum_device_copies ?? room.retention_min_device_copies;
    if (days !== null && (!Number.isSafeInteger(days) || Number(days) < 1 || Number(days) > 36_500)) {
      throw new HttpError(400, "retention_days must be null or an integer from 1 to 36500", "invalid_retention_policy");
    }
    if (!Number.isSafeInteger(minimumCopies) || Number(minimumCopies) < 1 || Number(minimumCopies) > 10) {
      throw new HttpError(400, "minimum_device_copies must be an integer from 1 to 10", "invalid_retention_policy");
    }
    await batch(env.DB, [
      db.updateTable("rooms").set({ retention_days: days as number | null, retention_min_device_copies: Number(minimumCopies), retention_gc_at: null })
        .where("room_id", "=", roomId),
      db.updateTable("attachment_retention_requirements").set({ minimum_copies: Number(minimumCopies) }).where("room_id", "=", roomId),
    ]);
  }
  const updated = await db.selectFrom("rooms").select(["room_id", "retention_days", "retention_floor_seq", "retention_generation", "retention_gc_at", "retention_min_device_copies"])
    .where("room_id", "=", roomId).executeTakeFirstOrThrow();
  return json(updated);
}
