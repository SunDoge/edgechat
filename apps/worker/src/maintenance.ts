import { createDatabase } from "./database";
import { type Env } from "./env";
import { purgeUncommittedAttachments, processPendingAttachmentDeletions } from "./attachment-cleanup";
import { processPendingR2Writes } from "./storage-ledger";
import { cleanupStaleEventStorageClaims } from "./event-ledger";
import { processProfileAvatarDeletions } from "./profiles";
import { processPendingRepairObjectCleanups } from "./repair-cleanup";
import { cleanupExpiredKeyPackages } from "./key-packages";
import { cleanupMessageRequestRateWindows } from "./room-access";
import { cleanupLoginFailureState } from "./abuse";
import { cleanupAccountAppeals } from "./appeals";
import { cleanupExpiredDeviceLinks } from "./device-links";
import { cleanupExpiredDeviceSessionChallenges } from "./sessions";
import { cleanupExpiredAuthenticationState } from "./auth";
import { cleanupExpiredPasskeyChallenges } from "./passkeys";
import { cleanupExpiredRoomPeerRecoveries } from "./peer-recovery";
import { auditRoomHistory } from "./history-repair";
import { processAccountDeletions } from "./account";
import { processRoomRetention, stageRetentionObjectDeletions, processRetentionObjectDeletions } from "./retention";

export type ScheduledTaskInvocation = {
  scheduled_time: number;
  cron: string;
};

export type ScheduledTaskResult = {
  status: "ok";
  completed_at: number;
};

export async function runScheduledTasks(env: Env, _invocation: ScheduledTaskInvocation): Promise<ScheduledTaskResult> {
  await Promise.all([
    createDatabase(env.DB).deleteFrom("chat_invites").where("expires_at", "<", Date.now() - 86_400_000).execute(),
    purgeUncommittedAttachments(env).then((count) => {
      if (count) console.log(JSON.stringify({ message: "purged uncommitted attachments", count }));
    }),
    processPendingAttachmentDeletions(env).then((count) => {
      if (count) console.log(JSON.stringify({ message: "deleted attachments for message tombstones", count }));
    }),
    processPendingR2Writes(env).then((count) => {
      if (count) console.log(JSON.stringify({ message: "deleted abandoned R2 writes", count }));
    }),
    cleanupStaleEventStorageClaims(env).then((count) => {
      if (count) console.log(JSON.stringify({ message: "reconciled stale event storage claims", count }));
    }),
    processProfileAvatarDeletions(env).then((count) => {
      if (count) console.log(JSON.stringify({ message: "deleted replaced profile avatars", count }));
    }),
    processPendingRepairObjectCleanups(env).then((result) => {
      if (result.attempted) console.log(JSON.stringify({ message: "processed corrupt repair object cleanup", ...result }));
    }),
    cleanupExpiredKeyPackages(env).then((count) => {
      if (count) console.log(JSON.stringify({ message: "deleted expired MLS KeyPackages", count }));
    }),
    cleanupMessageRequestRateWindows(env).then((count) => {
      if (count) console.log(JSON.stringify({ message: "deleted expired message request rate windows", count }));
    }),
    cleanupLoginFailureState(env).then((count) => {
      if (count) console.log(JSON.stringify({ message: "deleted expired login failure state", count }));
    }),
    cleanupAccountAppeals(env).then((count) => {
      if (count) console.log(JSON.stringify({ message: "deleted expired account appeals", count }));
    }),
    cleanupExpiredDeviceLinks(env).then((count) => {
      if (count) console.log(JSON.stringify({ message: "cleaned expired device links", count }));
    }),
    cleanupExpiredDeviceSessionChallenges(env).then((count) => {
      if (count) console.log(JSON.stringify({ message: "cleaned expired device session challenges", count }));
    }),
    cleanupExpiredAuthenticationState(env).then((count) => {
      if (count.sessions || count.ws_tickets) console.log(JSON.stringify({ message: "cleaned expired authentication state", ...count }));
    }),
    cleanupExpiredPasskeyChallenges(env).then((count) => {
      if (count) console.log(JSON.stringify({ message: "cleaned expired passkey challenges", count }));
    }),
    cleanupExpiredRoomPeerRecoveries(env).then((count) => {
      if (count) console.log(JSON.stringify({ message: "cleaned expired peer recoveries", count }));
    }),
    auditRoomHistory(env).then((result) => {
      if (result.gaps) console.log(JSON.stringify({ message: "detected repairable room history gaps", ...result }));
    }),
    processAccountDeletions(env).then((count) => {
      if (count) console.log(JSON.stringify({ message: "processed account deletion jobs", count }));
    }),
    processRoomRetention(env).then(async (result) => {
      const stagedObjects = await stageRetentionObjectDeletions(env);
      const deletedObjects = await processRetentionObjectDeletions(env);
      if (result.events || stagedObjects || deletedObjects) console.log(JSON.stringify({
        message: "applied room retention", ...result, staged_objects: stagedObjects, deleted_objects: deletedObjects,
      }));
    }),
  ]);
  return { status: "ok", completed_at: Date.now() };
}
