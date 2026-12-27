import type { BrowserMessagingRuntime } from "@edgechat/client-runtime";
import { MIN_SUPPORTED_PROTOCOL_VERSION, PROTOCOL_VERSION, type RoomId } from "@edgechat/protocol";
import type { AppState } from "./app-store";

export function subscribeRuntime(
  active: BrowserMessagingRuntime,
  token: string,
  actions: Pick<AppState, "setSessionState" | "setRooms" | "setConnection" | "setError">,
  onMessages: (roomId?: RoomId) => void,
) {
  const applySnapshot = () => {
    const snapshot = active.snapshot();
    actions.setSessionState({ session: snapshot.session, token });
    actions.setRooms(snapshot.rooms);
    actions.setConnection(snapshot.connection);
  };
  const messagesChanged = (received: Event) => {
    const roomId = (received as CustomEvent<{ roomId?: RoomId }>).detail?.roomId;
    onMessages(roomId);
  };
  const runtimeError = (received: Event) => {
    const cause = (received as CustomEvent<unknown>).detail;
    actions.setError(cause instanceof Error ? cause.message : "加密同步暂时中断");
  };
  let lastCheckpoint: { worker: ServiceWorker; cursor: number } | undefined;
  const syncCheckpoint = (received: Event) => {
    const worker = navigator.serviceWorker?.controller;
    const { cursor } = (received as CustomEvent<{ cursor: number }>).detail;
    if (!worker || (lastCheckpoint?.worker === worker && lastCheckpoint.cursor === cursor)) return;
    worker.postMessage({ type: "EDGECHAT_SYNC_CHECKPOINT", profileId: active.profileId, cursor,
      clientProtocol: PROTOCOL_VERSION, minServerProtocol: MIN_SUPPORTED_PROTOCOL_VERSION });
    lastCheckpoint = { worker, cursor };
  };
  active.addEventListener("state", applySnapshot);
  active.addEventListener("rooms", applySnapshot);
  active.addEventListener("messages", messagesChanged);
  active.addEventListener("runtime-error", runtimeError);
  active.addEventListener("sync-checkpoint", syncCheckpoint);
  applySnapshot();
  return () => {
    active.removeEventListener("state", applySnapshot);
    active.removeEventListener("rooms", applySnapshot);
    active.removeEventListener("messages", messagesChanged);
    active.removeEventListener("runtime-error", runtimeError);
    active.removeEventListener("sync-checkpoint", syncCheckpoint);
  };
}
