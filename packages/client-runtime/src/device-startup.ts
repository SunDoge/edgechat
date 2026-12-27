import { loadIdentity } from "@edgechat/client-storage/vault";
import type { RoomId } from "@edgechat/protocol";
import { LocalDatabase } from "@edgechat/db";
import { OpenMlsMessagingCore } from "@edgechat/messaging-core";
import { ApiClient, type ServerRoom, type SessionIdentity } from "@edgechat/sync";

export type RuntimeConnection = "starting" | "online" | "offline" | "unavailable" | "session-expired" | "stopped";
export type RuntimeSnapshot = {
  connection: RuntimeConnection;
  session: SessionIdentity;
  rooms: ServerRoom[];
};

export type BrowserRuntimeOptions = {
  profileId: string;
  accessToken: string;
  api?: ApiClient;
  database?: LocalDatabase;
  initialMessage?: { roomId: RoomId; seq: number };
  onCachedMessage?(preview: { roomId: RoomId; seq: number; text: string }): void;
  onCachedSnapshot?(snapshot: RuntimeSnapshot): void;
};

// The runtime takes ownership only after both the database and the MLS device are ready.
export async function openDeviceState(options: BrowserRuntimeOptions) {
  const api = options.api ?? new ApiClient("", options.accessToken);
  api.setToken(options.accessToken);
  const db = options.database ?? new LocalDatabase(options.profileId);
  const identityTask = loadIdentity(options.profileId).then((identity) => {
    if (!identity?.mlsState) throw new Error("Device MLS state is unavailable");
    return { identity, state: identity.mlsState };
  });
  const [database, device] = await Promise.allSettled([
    db.open().then(async () => {
      const cached = await db.cachedSession<SessionIdentity>();
      if (cached && options.onCachedSnapshot && cached.device_id === (await identityTask).identity.deviceId) {
        const rooms = await db.cachedRooms<ServerRoom>();
        options.onCachedSnapshot({ session: cached, rooms, connection: navigator.onLine ? "starting" : "offline" });
        const target = options.initialMessage;
        if (target && options.onCachedMessage && rooms.some(room => room.room_id === target.roomId)) {
          const window = await db.messageWindow(target.roomId, target.seq, 0, 0).catch(() => null);
          const message = window?.messages.find(item => Number(item.seq) === target.seq);
          if (message?.plaintext && !message.deleted_at && !message.expires_at) {
            options.onCachedMessage({ ...target, text: message.plaintext.slice(0, 1000) });
          }
        }
        return { cached, rooms };
      }
      return { cached };
    }),
    identityTask.then(async ({ identity, state }) => {
      const mls = await OpenMlsMessagingCore.create(identity.deviceId, state);
      return { identity, mls };
    }),
  ]);
  if (database.status === "rejected" || device.status === "rejected") {
    if (device.status === "fulfilled") device.value.mls.destroy();
    await db.close().catch(() => undefined);
    throw database.status === "rejected" ? database.reason : device.status === "rejected" ? device.reason : new Error("Device startup failed");
  }
  const { identity, mls } = device.value;
  const { cached, rooms } = database.value;
  let session: SessionIdentity;
  try {
    session = cached?.device_id === identity.deviceId ? cached : await api.me();
    if (session.device_id !== identity.deviceId) throw new Error("Session belongs to another device");
    if (session !== cached) await db.cacheSession(session);
  } catch (cause) {
    mls.destroy();
    await db.close().catch(() => undefined);
    throw cause;
  }
  return { api, db, session, identity, mls, rooms };
}
