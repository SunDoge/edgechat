import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { IconBookmark, IconDotsVertical, IconMessageCircle, IconPlus, IconRefresh, IconSearch, IconSettings, IconUsers } from "@tabler/icons-react";
import { Menu, MenuItem, MenuTrigger, Popover } from "react-aria-components";
import { WebCryptoMessagingCore } from "@edgechat/messaging-core";
import type { BrowserMessagingRuntime, RuntimeSnapshot } from "@edgechat/client-runtime";
import { applyPwaUpdate, dismissPwaUpdate, subscribePwaUpdates, type PwaUpdateState } from "@edgechat/client-runtime/pwa-lifecycle";
import { disablePush, reconcilePush, setActivePushProfile, type PushStatus } from "@edgechat/client-runtime/push-subscription";
import type { LocalMessage, SearchResult } from "@edgechat/db";
import { MIN_SUPPORTED_PROTOCOL_VERSION, PROTOCOL_VERSION, type RoomId } from "@edgechat/protocol";
import { ApiClient } from "@edgechat/sync";
import { useStore } from "zustand";
import { bindLocalProfile, leaveLocalProfile, type LocalProfile } from "@edgechat/client-storage/local-profiles";
import { AuthScreen } from "./AuthScreen";
import type { AuthResult } from "./auth-model";
import { ActionButton } from "./ui";
import { createAppStore } from "./app-store";
import { ConnectionStatus } from "./ConnectionStatus";
import { parseDevicePairingHash } from "./device-pairing-link";
import { parseNotificationTarget } from "./notification-route";

const ConversationView = lazy(() => import("./ConversationView").then(({ ConversationView }) => ({ default: ConversationView })));
const NewConversationDialog = lazy(() => import("./NewConversationDialog").then(({ NewConversationDialog }) => ({ default: NewConversationDialog })));
const SearchDialog = lazy(() => import("./SearchDialog").then(({ SearchDialog }) => ({ default: SearchDialog })));
const SettingsDialog = lazy(() => import("./SettingsDialog").then(({ SettingsDialog }) => ({ default: SettingsDialog })));

type Props = { profile: LocalProfile; initialToken: string | null };

function titleForRoom(room: RuntimeSnapshot["rooms"][number], ownUserId: string): string {
  if (room.name) return room.name;
  if (room.purpose === "saved") return "已保存消息";
  return room.members.filter((member) => member.user_id !== ownUserId).map((member) => member.display_name).join("、") || "对话";
}

export function App({ profile, initialToken }: Props) {
  const api = useMemo(() => new ApiClient("", initialToken), [initialToken]);
  const core = useMemo(() => new WebCryptoMessagingCore(), []);
  const [store] = useState(createAppStore);
  const sessionState = useStore(store, (state) => state.sessionState);
  const rooms = useStore(store, (state) => state.rooms);
  const loadingRooms = useStore(store, (state) => state.loadingRooms);
  const error = useStore(store, (state) => state.error);
  const connection = useStore(store, (state) => state.connection);
  const actions = useMemo(() => {
    const { setConnection, setError, setRooms, setSessionState } = store.getState();
    return { setConnection, setError, setRooms, setSessionState };
  }, [store]);
  const [checkingSession, setCheckingSession] = useState(Boolean(initialToken));
  const [runtime, setRuntime] = useState<BrowserMessagingRuntime | null>(null);
  const runtimeRef = useRef<BrowserMessagingRuntime | null>(null);
  const [selectedId, setSelectedId] = useState<RoomId | null>(null);
  const selectedRef = useRef<RoomId | null>(null);
  const skipNextRoomRead = useRef<RoomId | null>(null);
  const [messages, setMessages] = useState<LocalMessage[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const messageReadVersion = useRef(0);
  const [newConversation, setNewConversation] = useState(false);
  const [searchRoomId, setSearchRoomId] = useState<RoomId | "all" | null>(null);
  const [jumpMessageId, setJumpMessageId] = useState<string | null>(null);
  const [notificationTarget, setNotificationTarget] = useState(() => parseNotificationTarget(location.hash));
  const [pwaUpdate, setPwaUpdate] = useState<PwaUpdateState>("idle");
  const [pairingCode, setPairingCode] = useState(() => parseDevicePairingHash(location.hash));
  const [settingsOpen, setSettingsOpen] = useState(Boolean(pairingCode));

  useEffect(() => {
    function openPairingLink() {
      const code = parseDevicePairingHash(location.hash);
      if (!code) return;
      history.replaceState(history.state, "", location.pathname + location.search);
      setPairingCode(code);
      setSettingsOpen(true);
    }
    openPairingLink();
    window.addEventListener("hashchange", openPairingLink);
    return () => window.removeEventListener("hashchange", openPairingLink);
  }, []);
  const [pushStatus, setPushStatus] = useState<PushStatus>("off");
  const [pushBusy, setPushBusy] = useState(false);
  const completeJump = useCallback(() => setJumpMessageId(null), []);

  selectedRef.current = selectedId;

  useEffect(() => subscribePwaUpdates(setPwaUpdate), []);

  useEffect(() => {
    function onHashChange() { setNotificationTarget(parseNotificationTarget(location.hash)); }
    function onWorkerMessage(event: MessageEvent) {
      if (event.data?.type === "EDGECHAT_SYNC_HINT") {
        void runtimeRef.current?.syncNow().catch(() => undefined);
        return;
      }
      if (event.data?.type !== "EDGECHAT_OPEN_MESSAGE" || typeof event.data.hash !== "string") return;
      const target = parseNotificationTarget(event.data.hash);
      if (!target) return;
      history.replaceState(history.state, "", location.pathname + location.search + event.data.hash);
      setNotificationTarget(target);
      event.ports[0]?.postMessage("received");
      event.ports[0]?.close();
    }
    window.addEventListener("hashchange", onHashChange);
    navigator.serviceWorker?.addEventListener("message", onWorkerMessage);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
      navigator.serviceWorker?.removeEventListener("message", onWorkerMessage);
    };
  }, []);

  useEffect(() => {
    if (!runtime || !notificationTarget) return;
    let active = true;
    const { roomId, seq } = notificationTarget;
    function consume() {
      if (parseNotificationTarget(location.hash)) history.replaceState(history.state, "", location.pathname + location.search);
      setNotificationTarget(null);
    }
    async function openNotification(current: BrowserMessagingRuntime) {
      let knownRoom = current.rooms().some((room) => room.room_id === roomId);
      function showRoom() {
        if (!active) return;
        setSearchRoomId(null);
        setSettingsOpen(false);
        setSelectedId(roomId);
      }
      if (knownRoom) showRoom();
      let window = knownRoom ? await current.messageWindow(roomId, seq) : null;
      let message = window?.messages.find((item) => Number(item.seq) === seq);
      if (!message) {
        if (!navigator.onLine || connection === "unavailable" || connection === "session-expired") {
          if (active) actions.setError("暂时无法同步通知中的消息，连接恢复后会重试。");
          return;
        }
        if (!knownRoom) knownRoom = (await current.refreshRooms()).some((room) => room.room_id === roomId);
        if (!knownRoom) {
          if (active) { actions.setError("此通知对应的会话已不可访问。"); consume(); }
          return;
        }
        showRoom();
        await current.syncNow();
        window = await current.messageWindow(roomId, seq);
        message = window.messages.find((item) => Number(item.seq) === seq);
      }
      const visibleMessages = message && window ? window.messages : await current.messages(roomId);
      if (!active) return;
      messageReadVersion.current++;
      setLoadingMessages(false);
      setSearchRoomId(null);
      setSettingsOpen(false);
      if (selectedRef.current !== roomId) skipNextRoomRead.current = roomId;
      setSelectedId(roomId);
      setMessages(visibleMessages);
      setJumpMessageId(message?.message_id ?? null);
      actions.setError(message ? "" : "通知里的消息已不可用，已打开对应会话。");
      consume();
    }
    void openNotification(runtime).catch(() => {
      if (active) actions.setError("暂时无法打开通知中的消息，连接恢复后会重试。");
    });
    return () => { active = false; };
  }, [actions, connection, notificationTarget, runtime]);

  useEffect(() => {
    if (!runtime) return;
    let active = true;
    void setActivePushProfile(profile.profile_id)
      .then(() => reconcilePush(runtime.api, runtime.session.vapid_public_key))
      .then((status) => { if (active) setPushStatus(status); })
      .catch(() => { if (active) setPushStatus("error"); });
    return () => { active = false; };
  }, [profile.profile_id, runtime]);

  const readMessages = useCallback(async (active: BrowserMessagingRuntime, roomId: RoomId, initial = false) => {
    const version = ++messageReadVersion.current;
    const isCurrent = () => version === messageReadVersion.current && selectedRef.current === roomId;
    if (initial) { setMessages([]); setLoadingMessages(true); }
    try {
      const latest = await active.messages(roomId);
      if (isCurrent()) setMessages((current) => {
        if (initial || !latest.length) return latest;
        const oldest = Number(latest[0]!.seq);
        return [...current.filter((message) => message.room_id === roomId && Number(message.seq) < oldest), ...latest];
      });
    } catch (cause) {
      if (isCurrent()) actions.setError(cause instanceof Error ? cause.message : "无法读取本机消息");
    } finally {
      if (isCurrent()) setLoadingMessages(false);
    }
  }, [actions]);

  const attachRuntime = useCallback((active: BrowserMessagingRuntime, token: string) => {
    runtimeRef.current = active; setRuntime(active);
    const applySnapshot = () => {
      const snapshot = active.snapshot();
      actions.setSessionState({ session: snapshot.session, token });
      actions.setRooms(snapshot.rooms);
      actions.setConnection(snapshot.connection);
    };
    const roomsChanged = () => applySnapshot();
    const messagesChanged = (received: Event) => {
      const roomId = (received as CustomEvent<{ roomId?: RoomId }>).detail?.roomId;
      if (selectedRef.current && (!roomId || roomId === selectedRef.current)) void readMessages(active, selectedRef.current);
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
    active.addEventListener("rooms", roomsChanged);
    active.addEventListener("messages", messagesChanged);
    active.addEventListener("runtime-error", runtimeError);
    active.addEventListener("sync-checkpoint", syncCheckpoint);
    applySnapshot();
    return () => {
      active.removeEventListener("state", applySnapshot);
      active.removeEventListener("rooms", roomsChanged);
      active.removeEventListener("messages", messagesChanged);
      active.removeEventListener("runtime-error", runtimeError);
      active.removeEventListener("sync-checkpoint", syncCheckpoint);
    };
  }, [actions, readMessages]);

  useEffect(() => {
    if (!initialToken) { setCheckingSession(false); return; }
    let cleanup: (() => void) | undefined; let active = true;
    void import("@edgechat/client-runtime").then(({ BrowserMessagingRuntime }) =>
      BrowserMessagingRuntime.open({ profileId: profile.profile_id, accessToken: initialToken, api, onCachedSnapshot: (snapshot) => {
        if (!active) return;
        actions.setSessionState({ session: snapshot.session, token: initialToken });
        actions.setRooms(snapshot.rooms);
        actions.setConnection(snapshot.connection);
      } })
    ).then((next) => {
      if (!active) { void next.close(); return; }
      cleanup = attachRuntime(next, initialToken);
    }).catch(() => {
      if (!active) return;
      api.setToken(null);
      actions.setSessionState(null);
      actions.setRooms([]);
    }).finally(() => { if (active) setCheckingSession(false); });
    return () => { active = false; cleanup?.(); const current = runtimeRef.current; runtimeRef.current = null; if (current) void current.close(); };
  }, [actions, api, attachRuntime, initialToken, profile.profile_id]);

  useEffect(() => {
    if (!runtime || !selectedId) { setMessages([]); return; }
    if (skipNextRoomRead.current === selectedId) { skipNextRoomRead.current = null; return; }
    void readMessages(runtime, selectedId, true);
  }, [readMessages, runtime, selectedId]);

  async function authenticated(result: AuthResult) {
    api.setToken(result.token);
    await bindLocalProfile(profile.profile_id, {
      user_id: result.session.user_id,
      display_name: result.session.display_name,
      device_id: result.session.device_id,
      access_token: result.token,
    });
    result.mls.destroy();
    const { BrowserMessagingRuntime } = await import("@edgechat/client-runtime");
    const active = await BrowserMessagingRuntime.open({ profileId: profile.profile_id, accessToken: result.token, api });
    attachRuntime(active, result.token);
  }

  async function loadOlder() {
    if (!runtime || !selectedId || !messages[0] || messages[0].room_id !== selectedId) return;
    const older = await runtime.olderMessages(selectedId, Number(messages[0].seq));
    if (!older.length || selectedRef.current !== selectedId) return;
    setMessages((current) => {
      const known = new Set(current.map((message) => message.message_id));
      return [...older.filter((message) => !known.has(message.message_id)), ...current];
    });
  }

  async function send(text: string, files: File[]) {
    if (!runtime || !selectedId) return;
    actions.setError("");
    try {
      if (files.length) await runtime.sendFiles(selectedId, files, text);
      else await runtime.sendText(selectedId, text);
    } catch (cause) {
      actions.setError(cause instanceof Error ? cause.message : "消息发送失败");
      throw cause;
    }
  }

  async function openSavedMessages() {
    actions.setError("");
    try { setSelectedId((await runtime?.ensureSavedRoom())?.room_id ?? null); }
    catch (cause) { actions.setError(cause instanceof Error ? cause.message : "无法打开已保存消息"); }
  }

  async function openSearchResult(result: SearchResult) {
    if (!runtime) return;
    setSearchRoomId(null);
    skipNextRoomRead.current = result.room_id;
    setSelectedId(result.room_id);
    setJumpMessageId(result.message_id);
    const window = await runtime.messageWindow(result.room_id, Number(result.seq));
    setMessages(window.messages);
  }

  async function resolveMessageRequest(decision: "accepted" | "rejected") {
    if (!runtime || !selectedId) return;
    await runtime.resolveMessageRequest(selectedId, decision);
  }

  async function enablePush() {
    if (!runtime) return;
    setPushBusy(true);
    try { setPushStatus(await reconcilePush(runtime.api, runtime.session.vapid_public_key, true)); }
    catch { setPushStatus("error"); }
    finally { setPushBusy(false); }
  }

  async function turnOffPush() {
    if (!runtime) return;
    setPushBusy(true);
    try { await disablePush(runtime.api); setPushStatus("off"); }
    catch { setPushStatus("error"); }
    finally { setPushBusy(false); }
  }

  async function signOut() {
    const next = await leaveLocalProfile(profile.profile_id, "新账户");
    await navigator.serviceWorker?.getRegistration()
      .then((registration) => registration?.pushManager?.getSubscription())
      .then((subscription) => subscription?.unsubscribe())
      .catch(() => undefined);
    await setActivePushProfile(next.profile_id).catch(() => undefined);
    location.reload();
  }

  if (checkingSession && !sessionState) return <main className="grid min-h-dvh place-items-center bg-white text-sm text-muted" role="status">正在读取本机会话…</main>;
  if (!sessionState) return <AuthScreen profileId={profile.profile_id} api={api} core={core} onReady={authenticated} onSwitchAccount={profile.user_id ? signOut : undefined} />;

  const visibleRoomId = selectedId ?? (!runtime ? notificationTarget?.roomId : null);
  const selected = rooms.find((room) => room.room_id === visibleRoomId) ?? null;
  return <main className="grid h-dvh min-w-0 overflow-hidden bg-chat antialiased md:grid-cols-[20rem_minmax(0,1fr)]">
    <aside className={`${selected ? "hidden md:flex" : "flex"} min-h-0 min-w-0 flex-col overflow-hidden border-r border-brand-strong/10 bg-white`}>
      <header className="flex min-h-16 min-w-0 items-center justify-between border-b border-black/5 px-3 pb-2 pt-[max(.5rem,env(safe-area-inset-top))] sm:px-4 md:flex-wrap md:gap-y-1 md:pt-4">
        <div className="min-w-0 flex-1 md:basis-full"><h1 className="text-lg font-semibold tracking-tight text-ink">消息</h1><p className="truncate text-xs text-muted" title={sessionState.session.user_id}>{sessionState.session.display_name}</p><ConnectionStatus connection={connection} /></div>
        <div className="hidden w-full items-center justify-between md:flex"><ActionButton variant="icon" isDisabled={!runtime} aria-label="搜索所有消息" onPress={() => setSearchRoomId("all")}><IconSearch className="size-5" /></ActionButton><ActionButton variant="icon" isDisabled={!runtime} aria-label="已保存消息" onPress={() => void openSavedMessages()}><IconBookmark className="size-5" /></ActionButton><ActionButton variant="icon" isDisabled={!runtime} aria-label="设置" onPress={() => setSettingsOpen(true)}><IconSettings className="size-5" /></ActionButton><ActionButton variant="icon" isDisabled={!runtime} aria-label="刷新对话" onPress={() => void runtime?.refreshRooms()}><IconRefresh className={`size-5 ${loadingRooms ? "animate-spin" : ""}`} /></ActionButton><ActionButton variant="icon" isDisabled={!runtime} aria-label="新建对话" onPress={() => setNewConversation(true)}><IconPlus className="size-5" /></ActionButton></div>
        <div className="flex shrink-0 md:hidden">
          <ActionButton variant="icon" isDisabled={!runtime} aria-label="搜索所有消息" onPress={() => setSearchRoomId("all")}><IconSearch className="size-5" /></ActionButton>
          <ActionButton variant="icon" isDisabled={!runtime} aria-label="新建对话" onPress={() => setNewConversation(true)}><IconPlus className="size-5" /></ActionButton>
          <MenuTrigger>
            <ActionButton variant="icon" isDisabled={!runtime} aria-label="更多操作"><IconDotsVertical className="size-5" /></ActionButton>
            <Popover placement="bottom end" className="z-50 min-w-44 rounded-xl bg-white p-1 shadow-xl ring-1 ring-black/10 outline-none">
              <Menu aria-label="更多操作" onAction={(key) => {
                if (key === "saved") void openSavedMessages();
                if (key === "settings") setSettingsOpen(true);
                if (key === "refresh") void runtime?.refreshRooms();
              }} className="outline-none">
                <MenuItem id="saved" className="flex min-h-11 cursor-default items-center gap-3 rounded-lg px-3 text-sm text-ink outline-none focus:bg-neutral-100"><IconBookmark className="size-5" />已保存消息</MenuItem>
                <MenuItem id="refresh" className="flex min-h-11 cursor-default items-center gap-3 rounded-lg px-3 text-sm text-ink outline-none focus:bg-neutral-100"><IconRefresh className={`size-5 ${loadingRooms ? "animate-spin" : ""}`} />刷新对话</MenuItem>
                <MenuItem id="settings" className="flex min-h-11 cursor-default items-center gap-3 rounded-lg px-3 text-sm text-ink outline-none focus:bg-neutral-100"><IconSettings className="size-5" />设置</MenuItem>
              </Menu>
            </Popover>
          </MenuTrigger>
        </div>
      </header>
      {error && <p role="alert" className="m-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      <nav aria-label="对话列表" className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
        {!runtime && <p role="status" className="px-3 py-2 text-xs text-muted">正在恢复加密状态…</p>}
        {rooms.length ? rooms.map((room) => {
          const saved = room.purpose === "saved";
          const group = room.kind === "group";
          const title = titleForRoom(room, sessionState.session.user_id);
          return <ActionButton key={room.room_id} variant="quiet" isDisabled={!runtime}
            aria-current={selectedId === room.room_id ? "true" : undefined}
            onPress={() => setSelectedId(room.room_id)}
            className="flex min-h-16 w-full items-center gap-3 rounded-xl text-left aria-current:bg-brand-soft">
            <span aria-hidden="true" className={`grid size-11 shrink-0 place-items-center rounded-2xl font-semibold ${saved ? "bg-brand text-white" : group ? "bg-teal-50 text-teal-800" : "bg-brand-soft text-brand"}`}>
              {saved ? <IconBookmark className="size-5" /> : group ? <IconUsers className="size-5" /> : Array.from(title)[0]}
            </span>
            <span className="min-w-0 flex-1">
              <strong className="block truncate text-[15px] font-semibold text-ink">{title}</strong>
              <span className="mt-0.5 block truncate text-xs text-muted">{saved ? "仅自己可见" : group ? `${room.members.length} 位成员` : "端到端加密"}</span>
            </span>
          </ActionButton>;
        }) : runtime && <div className="grid justify-items-center gap-3 px-4 py-12">
          <p className="text-sm font-medium text-ink">还没有对话</p>
          <ActionButton onPress={() => setNewConversation(true)}>开始第一段对话</ActionButton>
        </div>}
      </nav>
    </aside>
    {selected && runtime ? <Suspense fallback={<p role="status" className="p-4 text-sm text-muted">正在打开对话…</p>}><ConversationView key={JSON.stringify([sessionState.session.device_id, selected.room_id])} connection={connection} runtime={runtime} room={selected} session={sessionState.session} messages={messages[0]?.room_id === selected.room_id ? messages : []} loading={loadingMessages || (notificationTarget?.roomId === selected.room_id && (connection === "starting" || connection === "online"))} jumpMessageId={jumpMessageId} onJumpComplete={completeJump} onSearch={() => setSearchRoomId(selected.room_id)} onResolveRequest={resolveMessageRequest} onBack={() => setSelectedId(null)} onSend={send} onLoadOlder={loadOlder} /></Suspense> : selected ? <section aria-label="当前对话" className="min-w-0"><header className="border-b border-line bg-white px-4 pb-3 pt-[max(.75rem,env(safe-area-inset-top))]"><h1 className="truncate font-semibold text-ink">{titleForRoom(selected, sessionState.session.user_id)}</h1><p role="status" className="text-xs text-muted">正在恢复加密状态…</p></header></section> : <section className="hidden place-items-center md:grid"><div className="text-center"><IconMessageCircle className="mx-auto size-8 text-brand" /><h2 className="mt-3 font-semibold text-ink">选择一段对话</h2><p className="mt-1 text-sm text-muted">消息经 MLS 加密后发送</p></div></section>}
    {newConversation && runtime && <Suspense fallback={<p role="status" className="fixed bottom-4 right-4 z-50 rounded-lg bg-white p-3 text-sm shadow">正在打开…</p>}><NewConversationDialog runtime={runtime} onClose={() => setNewConversation(false)} onCreated={(roomId) => { setNewConversation(false); setSelectedId(roomId); }} /></Suspense>}
    {searchRoomId && runtime && <Suspense fallback={<p role="status" className="fixed bottom-4 right-4 z-50 rounded-lg bg-white p-3 text-sm shadow">正在打开…</p>}><SearchDialog runtime={runtime} roomId={searchRoomId === "all" ? undefined : searchRoomId} onClose={() => setSearchRoomId(null)} onOpenResult={(result) => void openSearchResult(result)} /></Suspense>}
    {settingsOpen && runtime && <Suspense fallback={<p role="status" className="fixed bottom-4 right-4 z-50 rounded-lg bg-white p-3 text-sm shadow">正在打开…</p>}><SettingsDialog accessToken={sessionState.token} runtime={runtime} pairingCode={pairingCode} pushStatus={pushStatus} pushBusy={pushBusy} onEnablePush={enablePush} onDisablePush={turnOffPush} onSignOut={signOut} onClose={() => { setSettingsOpen(false); setPairingCode(null); }} /></Suspense>}
    {pwaUpdate !== "idle" && <aside className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-40 flex w-[min(92vw,28rem)] -translate-x-1/2 items-center gap-3 rounded-xl bg-ink px-4 py-3 text-sm text-white shadow-xl" aria-live="polite"><p className="min-w-0 flex-1">{pwaUpdate === "applying" ? "正在应用更新…" : "新版本已准备好"}</p>{pwaUpdate === "ready" && <><ActionButton variant="quiet" onPress={dismissPwaUpdate} className="h-9 text-white hover:bg-white/10">稍后</ActionButton><ActionButton variant="quiet" onPress={() => applyPwaUpdate()} className="bg-white font-semibold">更新</ActionButton></>}</aside>}
  </main>;
}
