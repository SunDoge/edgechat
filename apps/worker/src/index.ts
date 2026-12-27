import { WorkerEntrypoint } from "cloudflare:workers";
import { type Env } from "./env";
import { type ScheduledTaskInvocation, type ScheduledTaskResult, runScheduledTasks } from "./maintenance";
import { randomId, hardenApiResponse, HttpError, json } from "./http";
import { protocolResponseHeaders, assertClientProtocol, isDatabaseSchemaMismatch } from "./protocol";
import { route } from "./router";
export { archiveCompactionEnabled, isDatabaseSchemaMismatch } from "./protocol";
export { processPendingR2Writes } from "./storage-ledger";
export { processProfileAvatarDeletions } from "./profiles";
export { cleanupStaleEventStorageClaims } from "./event-ledger";
export { cleanupAccountAppeals } from "./appeals";
export { cleanupExpiredDeviceSessionChallenges } from "./sessions";
export { cleanupExpiredKeyPackages } from "./key-packages";
export { cleanupExpiredDeviceLinks } from "./device-links";
export { processRoomRetention, stageRetentionObjectDeletions, processRetentionObjectDeletions } from "./retention";
export { processPendingAttachmentDeletions, purgeUncommittedAttachments } from "./attachment-cleanup";
export { cleanupExpiredRoomPeerRecoveries } from "./peer-recovery";
export { missingSequenceNumbers, auditRoomHistory } from "./history-repair";
export { processPendingRepairObjectCleanups } from "./repair-cleanup";
export { type ScheduledTaskInvocation, type ScheduledTaskResult, runScheduledTasks } from "./maintenance";

export { RoomDurableObject } from "./room-do";

export class ScheduledTasksService extends WorkerEntrypoint<Env> {
  async runScheduledTasks(invocation: ScheduledTaskInvocation): Promise<ScheduledTaskResult> {
    return runScheduledTasks(this.env, invocation);
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const isApi = new URL(request.url).pathname.startsWith("/api/");
    const requestId = randomId(12);
    const responseHeaders = protocolResponseHeaders(requestId);
    try {
      if (isApi) assertClientProtocol(request);
      const response = await route(request, env, ctx);
      return isApi ? hardenApiResponse(response, responseHeaders) : response;
    }
    catch (error) {
      if (error instanceof HttpError) return hardenApiResponse(json({ error: error.message, code: error.code, request_id: requestId }, error.status, error.headers), responseHeaders);
      if (isApi && isDatabaseSchemaMismatch(error)) {
        console.error(JSON.stringify({ message: "database schema upgrade required", request_id: requestId, method: request.method, path: new URL(request.url).pathname }));
        return hardenApiResponse(json({ error: "Server database schema must be upgraded", code: "server_upgrade_required", request_id: requestId }, 503), responseHeaders);
      }
      console.error(JSON.stringify({ message: "request failed", request_id: requestId, method: request.method,
        path: new URL(request.url).pathname, error: error instanceof Error ? error.message : String(error) }));
      return hardenApiResponse(json({ error: "Internal server error", code: "internal_error", request_id: requestId }, 500), responseHeaders);
    }
  },
  async scheduled(controller, env, _ctx): Promise<void> {
    await runScheduledTasks(env, { scheduled_time: controller.scheduledTime, cron: controller.cron });
  },
} satisfies ExportedHandler<Env>;
