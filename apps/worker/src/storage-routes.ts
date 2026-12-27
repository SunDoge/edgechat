import { HttpError } from "./http";
import { isNamespacedRoomId } from "@edgechat/protocol";
import { requireUser } from "./access";
import { acquireRepairLease, releaseRepairLease, uploadRepairEvents, historyRepairJobs } from "./history-repair";
import { retentionCoverage, uploadAttachment, abandonAttachments, attachmentRepairJobs, acquireAttachmentRepairLease, releaseAttachmentRepairLease, uploadAttachmentRepair, acknowledgeAttachmentRetention, downloadAttachment } from "./attachments";
import { acquireCompactionLease, releaseCompactionLease } from "./compaction";
import { uploadSegment, cancelArchiveSegmentUpload, archiveRepairJobs, acquireArchiveRepairLease, releaseArchiveRepairLease, uploadArchiveRepair, acknowledgeArchiveSegmentRetention, downloadSegment } from "./archives";
import type { AuthenticatedRequest } from "./router";

export async function storageRoutes({ request, env, auth, path }: AuthenticatedRequest): Promise<Response | undefined> {
  const repairLease = path.match(/^\/api\/v1\/rooms\/([^/]+)\/repair\/lease$/);
  if (repairLease && (request.method === "POST" || request.method === "DELETE")) {
    const id = decodeURIComponent(repairLease[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room");
    return request.method === "POST" ? acquireRepairLease(request, env, auth, id) : releaseRepairLease(request, env, auth, id);
  }
  const repairUpload = path.match(/^\/api\/v1\/rooms\/([^/]+)\/repair\/events$/);
  if (repairUpload && request.method === "POST") {
    const id = decodeURIComponent(repairUpload[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room");
    return uploadRepairEvents(request, env, auth, id);
  }
  if (path === "/api/v1/retention/coverage" && (request.method === "GET" || request.method === "POST")) {
    requireUser(auth);
    return retentionCoverage(request, env, auth);
  }
  if (path === "/api/v1/repair/jobs" && request.method === "GET") return historyRepairJobs(request, env, auth);
  const compactionLease = path.match(/^\/api\/v1\/rooms\/([^/]+)\/compaction\/lease$/);
  if (compactionLease && (request.method === "POST" || request.method === "DELETE")) {
    requireUser(auth);
    const id = decodeURIComponent(compactionLease[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room");
    return request.method === "POST" ? acquireCompactionLease(env, auth, id) : releaseCompactionLease(request, env, auth, id);
  }
  const segmentUpload = path.match(/^\/api\/v1\/rooms\/([^/]+)\/segments$/);
  if (segmentUpload && request.method === "POST") { requireUser(auth); const id = decodeURIComponent(segmentUpload[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room"); return uploadSegment(request, env, auth, id); }
  const segmentUploadCancellation = path.match(/^\/api\/v1\/rooms\/([^/]+)\/segments\/([^/]+)\/upload$/);
  if (segmentUploadCancellation && request.method === "DELETE") {
    requireUser(auth); const roomId = decodeURIComponent(segmentUploadCancellation[1]); const segmentId = segmentUploadCancellation[2];
    if (!isNamespacedRoomId(roomId)) throw new HttpError(400, "Invalid room ID", "invalid_room");
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(segmentId)) throw new HttpError(400, "Invalid segment ID", "invalid_segment");
    return cancelArchiveSegmentUpload(request, env, auth, roomId, segmentId);
  }
  if (path === "/api/v1/archive-repair/jobs" && request.method === "GET") { requireUser(auth); return archiveRepairJobs(request, env, auth); }
  const archiveRepairLease = path.match(/^\/api\/v1\/archive-segments\/([^/]+)\/repair\/lease$/);
  if (archiveRepairLease && (request.method === "POST" || request.method === "DELETE")) {
    requireUser(auth); const id = archiveRepairLease[1];
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) throw new HttpError(400, "Invalid segment ID", "invalid_segment");
    return request.method === "POST" ? acquireArchiveRepairLease(env, auth, id) : releaseArchiveRepairLease(request, env, auth, id);
  }
  const archiveRepairUpload = path.match(/^\/api\/v1\/archive-segments\/([^/]+)\/repair$/);
  if (archiveRepairUpload && request.method === "PUT") {
    requireUser(auth); const id = archiveRepairUpload[1];
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) throw new HttpError(400, "Invalid segment ID", "invalid_segment");
    return uploadArchiveRepair(request, env, auth, id);
  }
  const archiveRetentionAck = path.match(/^\/api\/v1\/archive-segments\/([^/]+)\/retention-ack$/);
  if (archiveRetentionAck && request.method === "POST") {
    requireUser(auth); const id = archiveRetentionAck[1];
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) throw new HttpError(400, "Invalid segment ID", "invalid_segment");
    return acknowledgeArchiveSegmentRetention(env, auth, id);
  }
  const segmentGet = path.match(/^\/api\/v1\/rooms\/([^/]+)\/segments\/([^/]+)$/);
  if (segmentGet && request.method === "GET") { requireUser(auth); const id = decodeURIComponent(segmentGet[1]); if (!isNamespacedRoomId(id)) throw new HttpError(400, "Invalid room ID", "invalid_room"); return downloadSegment(request, env, auth, id, segmentGet[2]); }
  if (path === "/api/v1/attachments" && request.method === "POST") { requireUser(auth); return uploadAttachment(request, env, auth); }
  if (path === "/api/v1/attachments/abandon" && request.method === "POST") { requireUser(auth); return abandonAttachments(request, env, auth); }
  if (path === "/api/v1/attachment-repair/jobs" && request.method === "GET") { requireUser(auth); return attachmentRepairJobs(request, env, auth); }
  const attachmentRepairLease = path.match(/^\/api\/v1\/attachments\/([^/]+)\/repair\/lease$/);
  if (attachmentRepairLease && (request.method === "POST" || request.method === "DELETE")) {
    requireUser(auth); const id = attachmentRepairLease[1];
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) throw new HttpError(400, "Invalid attachment ID", "invalid_attachment");
    return request.method === "POST" ? acquireAttachmentRepairLease(env, auth, id) : releaseAttachmentRepairLease(request, env, auth, id);
  }
  const attachmentRepairUpload = path.match(/^\/api\/v1\/attachments\/([^/]+)\/repair$/);
  if (attachmentRepairUpload && request.method === "PUT") {
    requireUser(auth); const id = attachmentRepairUpload[1];
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) throw new HttpError(400, "Invalid attachment ID", "invalid_attachment");
    return uploadAttachmentRepair(request, env, auth, id);
  }
  const attachmentRetentionAck = path.match(/^\/api\/v1\/attachments\/([^/]+)\/retention-ack$/);
  if (attachmentRetentionAck && request.method === "POST") { requireUser(auth); return acknowledgeAttachmentRetention(env, auth, attachmentRetentionAck[1]); }
  const attachmentGet = path.match(/^\/api\/v1\/attachments\/([^/]+)$/);
  if (attachmentGet && request.method === "GET") { requireUser(auth); return downloadAttachment(request, env, auth, attachmentGet[1]); }
}
