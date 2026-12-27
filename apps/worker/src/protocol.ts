import { type Env } from "./env";
import { type ServerProtocolCapabilities, currentServerProtocol, PROTOCOL_VERSION, MIN_SUPPORTED_PROTOCOL_VERSION } from "@edgechat/protocol";
import { repairReceiptsEnabled } from "./receipt";
import { HttpError } from "./http";

export function archiveCompactionEnabled(env: Pick<Env, "ARCHIVE_COMPACTION_ENABLED">): boolean {
  return env.ARCHIVE_COMPACTION_ENABLED === "true";
}

export function protocolCapabilities(env: Env): ServerProtocolCapabilities {
  return {
    ...currentServerProtocol,
    features: currentServerProtocol.features.filter((feature) => feature !== "history.repair.v1" || repairReceiptsEnabled(env)),
    limits: { ...currentServerProtocol.limits },
  };
}

export function sessionCapabilities(env: Env): { archive_compaction_enabled: boolean; protocol: ServerProtocolCapabilities } {
  return { archive_compaction_enabled: archiveCompactionEnabled(env), protocol: protocolCapabilities(env) };
}

export function protocolResponseHeaders(requestId?: string): HeadersInit {
  return {
    "x-edgechat-server-protocol": String(PROTOCOL_VERSION),
    "x-edgechat-min-client-protocol": String(MIN_SUPPORTED_PROTOCOL_VERSION),
    ...(requestId ? { "x-edgechat-request-id": requestId } : {}),
  };
}

function protocolHeader(request: Request, name: string, fallback: number): number {
  const raw = request.headers.get(name);
  if (raw === null) return fallback;
  if (!/^\d{1,6}$/.test(raw)) throw new HttpError(400, `Invalid ${name} header`, "invalid_protocol_version");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new HttpError(400, `Invalid ${name} header`, "invalid_protocol_version");
  return value;
}

export function assertClientProtocol(request: Request): void {
  // Headerless requests use this deployment's current protocol. Browser
  // WebSocket upgrades cannot set custom headers, but their one-time ticket was
  // minted by a checked request. Explicit stale/new version ranges still fail.
  // Health is deliberately public and version-neutral so monitors can discover
  // the required protocol from its response headers and body.
  const pathname = new URL(request.url).pathname;
  if (pathname === "/api/v1/ws" || pathname === "/api/v1/health") return;
  const clientVersion = protocolHeader(request, "x-edgechat-client-protocol", PROTOCOL_VERSION);
  const minimumServerVersion = protocolHeader(request, "x-edgechat-min-server-protocol", MIN_SUPPORTED_PROTOCOL_VERSION);
  if (clientVersion < MIN_SUPPORTED_PROTOCOL_VERSION) {
    throw new HttpError(426, "This client must be updated before it can use this server", "client_upgrade_required");
  }
  if (minimumServerVersion > PROTOCOL_VERSION) {
    throw new HttpError(426, "This server must be updated before it can use this client", "server_upgrade_required");
  }
}

/** Classifies only structural SQLite failures that an unapplied D1 migration can cause. */
export function isDatabaseSchemaMismatch(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    const message = current instanceof Error ? current.message : typeof current === "string" ? current : "";
    const databaseError = /(?:\bD1_ERROR\b|\bSQLITE_(?:ERROR|SCHEMA)\b)/iu.test(message);
    const missingStructure = /(?:\bno such (?:table|column)\b|\bhas no column named\b)/iu.test(message);
    if (databaseError && missingStructure) return true;
    current = current instanceof Error ? current.cause : null;
  }
  return false;
}

export function requireArchiveCompaction(env: Env): void {
  if (!archiveCompactionEnabled(env)) {
    throw new HttpError(503, "Client archive compaction is disabled on this server", "archive_compaction_disabled");
  }
}
