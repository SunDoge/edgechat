import { parseContactHash } from "./contact-link";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChatSidebar, titleForRoom } from "./ChatSidebar";
import { WebCryptoMessagingCore } from "@edgechat/messaging-core";
import type { BrowserMessagingRuntime } from "@edgechat/client-runtime";
import { applyPwaUpdate, dismissPwaUpdate, subscribePwaUpdates, type PwaUpdateState } from "@edgechat/client-runtime/pwa-lifecycle";
import { disablePush, reconcilePush, setActivePushProfile, type PushStatus } from "@edgechat/client-runtime/push-subscription";
import type { LocalMessage, SearchResult } from "@edgechat/db";
import { subscribeRuntime } from "./runtime-events";
import type { RoomId } from "@edgechat/protocol";
import { ApiClient } from "@edgechat/sync";
import { useStore } from "zustand";
import { bindLocalProfile, leaveLocalProfile, type LocalProfile } from "@edgechat/client-storage/local-profiles";
import { AuthScreen } from "./AuthScreen";
import { chatToken } from "./chat-link";
import { authenticate, type AuthResult } from "./auth-model";
import { ActionButton } from "./ui";
import { createAppStore } from "./app-store";
import { parseDevicePairingHash } from "./device-pairing-link";
import { parseNotificationTarget } from "./notification-route";

const ChatInvitation = lazy(() => import("./ChatInvitation"));
const ConversationView = lazy(() => import("./ConversationView").then(({ ConversationView }) => ({ default: ConversationView })));
const NewConversationDialog = lazy(() => import("./NewConversationDialog").then(({ NewConversationDialog }) => ({ default: NewConversationDialog })));
const SearchDialog = lazy(() => import("./SearchDialog").then(({ SearchDialog }) => ({ default: SearchDialog })));
const SettingsDialog = lazy(() => import("./SettingsDialog").then(({ SettingsDialog }) => ({ default: SettingsDialog })));

type Props = { profile: LocalProfile; initialToken: string | null };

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
  const navigationVersion = useRef(0);
  const skipNextRoomRead = useRef<RoomId | null>(null);
  const [messages, setMessages] = useState<LocalMessage[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const messageReadVersion = useRef(0);
  const [invitation, setInvitation] = useState<"join" | "create" | null>(() => chatToken(location.hash) ? "join" : null);
  const [token, setJoinToken] = useState(() => chatToken(location.hash) ?? "");
  const [loginFirst, setLoginFirst] = useState(false);
  function openInvitation(token: string) {
    setJoinToken(token);
    history.replaceState(history.state, "", location.pathname + location.search + (token ? "#join=" + token : ""));
    setLoginFirst(false);
    setInvitation("join");
  }
  function closeInvitation() {
    setJoinToken("");
    if (chatToken(location.hash)) history.replaceState(history.state, "", location.pathname + location.search);
    setInvitation(null);
    setLoginFirst(false);
  }
  const [contact, setContact] = useState<string | null>(() => parseContactHash(location.hash));
  const [searchRoomId, setSearchRoomId] = useState<RoomId | "all" | null>(null);
  const [jumpMessageId, setJumpMessageId] = useState<string | null>(null);
  const [notificationTarget, setNotificationTarget] = useState(() => parseNotificationTarget(location.hash));
  const [preview, setPreview] = useState<{ roomId: RoomId; seq: number; text: string } | null>(null);
  const [pwaUpdate, setPwaUpdate] = useState<PwaUpdateState>("idle");
  const [pairingCode, setPairingCode] = useState(() => parseDevicePairingHash(location.hash));
  const [settingsOpen, setSettingsOpen] = useState(Boolean(pairingCode));

  useEffect(() => {
    function openAccountLink() {
      setJoinToken(chatToken(location.hash) ?? "");
      if (chatToken(location.hash)) {
        setContact(null); setSettingsOpen(false); setSearchRoomId(null);
        setLoginFirst(false); setInvitation("join");
        return;
      }
      setInvitation(null);
      const address = parseContactHash(location.hash);
      if (address) {
        history.replaceState(history.state, "", location.pathname + location.search);
        setSettingsOpen(false);
        setSearchRoomId(null);
        setContact(address);
        return;
      }
      const code = parseDevicePairingHash(location.hash);
      if (!code) return;
      history.replaceState(history.state, "", location.pathname + location.search);
      setPairingCode(code);
      setSettingsOpen(true);
    }
    openAccountLink();
    window.addEventListener("hashchange", openAccountLink);
    return () => window.removeEventListener("hashchange", openAccountLink);
  }, []);
  const [pushStatus, setPushStatus] = useState<PushStatus>("off");
  const [pushBusy, setPushBusy] = useState(false);
  const completeJump = useCallback(() => setJumpMessageId(null), []);

  selectedRef.current = selectedId;

  function selectRoom(roomId: RoomId | null) {
    navigationVersion.current++;
    skipNextRoomRead.current = null;
    setJumpMessageId(null);
    setNotificationTarget(null);
    if (parseNotificationTarget(location.hash)) history.replaceState(history.state, "", location.pathname + location.search);
    setSelectedId(roomId);
  }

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
    navigationVersion.current++;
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

  const unsubscribe = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    unsubscribe.current?.();
    const current = runtimeRef.current;
    runtimeRef.current = null;
    if (current) void current.close();
  }, []);

  const attachRuntime = useCallback((active: BrowserMessagingRuntime, token: string) => {
    runtimeRef.current = active; setRuntime(active);
    unsubscribe.current?.();
    unsubscribe.current = subscribeRuntime(active, token, actions, (roomId) => {
      if (selectedRef.current && (!roomId || roomId === selectedRef.current)) void readMessages(active, selectedRef.current);
    });
  }, [actions, readMessages]);

  useEffect(() => {
    if (!initialToken) { setCheckingSession(false); return; }
    let active = true;
    void import("@edgechat/client-runtime").then(({ BrowserMessagingRuntime }) =>
      BrowserMessagingRuntime.open({ profileId: profile.profile_id, accessToken: initialToken, api,
        initialMessage: parseNotificationTarget(location.hash) ?? undefined,
        onCachedMessage: (message) => { if (active) setPreview(message); },
        onCachedSnapshot: (snapshot) => {
          if (!active) return;
          actions.setSessionState({ session: snapshot.session, token: initialToken });
          actions.setRooms(snapshot.rooms);
          actions.setConnection(snapshot.connection);
        },
      })
    ).then((next) => {
      if (!active) { void next.close(); return; }
      attachRuntime(next, initialToken);
    }).catch(() => {
      if (!active) return;
      api.setToken(null);
      actions.setSessionState(null);
      actions.setRooms([]);
    }).finally(() => { if (active) { setCheckingSession(false); setPreview(null); } });
    return () => { active = false; };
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
    const version = ++navigationVersion.current;
    try {
      const room = await runtime?.ensureSavedRoom();
      if (version === navigationVersion.current && room) selectRoom(room.room_id);
    }
    catch (cause) { actions.setError(cause instanceof Error ? cause.message : "无法打开已保存消息"); }
  }

  async function openSearchResult(result: SearchResult) {
    if (!runtime) return;
    const version = ++navigationVersion.current;
    try {
      const window = await runtime.messageWindow(result.room_id, Number(result.seq));
      if (version !== navigationVersion.current || runtimeRef.current !== runtime) return;
      selectRoom(result.room_id);
      messageReadVersion.current++;
      if (selectedRef.current !== result.room_id) skipNextRoomRead.current = result.room_id;
      setSearchRoomId(null);
      setLoadingMessages(false);
      setMessages(window.messages);
      setJumpMessageId(result.message_id);
    } catch {
      if (version === navigationVersion.current) actions.setError("无法打开搜索结果，请重试。");
    }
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
  const inviteDialog = invitation && (!loginFirst || runtime) && (!sessionState || runtime) &&
    <Suspense fallback={<p role="status">正在打开邀请…</p>}>
      <ChatInvitation key={invitation + token} api={api} mode={invitation} token={token}
        userId={runtime?.session.user_id} onClose={closeInvitation} onToken={openInvitation} onLogin={() => setLoginFirst(true)}
        onAccept={async (chatInvite, displayName) => {
          if (!runtimeRef.current) {
            await authenticated(await authenticate({ mode: "register", profileId: profile.profile_id,
              displayName, chatInvite, username: "", password: "", api, core }));
          }
          const active = runtimeRef.current;
          if (!active) throw new Error("Session unavailable");
          const id = await active.acceptChatInvite(chatInvite);
          if (runtimeRef.current === active) { closeInvitation(); selectRoom(id); }
        }} />
    </Suspense>;
  if (!sessionState) return <>{inviteDialog}<AuthScreen key={String(loginFirst)} loginFirst={loginFirst} onChatInvite={openInvitation} profileId={profile.profile_id} api={api} core={core} onReady={authenticated} onSwitchAccount={profile.user_id ? signOut : undefined} /></>;

  const visibleRoomId = selectedId ?? (!runtime ? notificationTarget?.roomId : null);
  const selected = rooms.find((room) => room.room_id === visibleRoomId) ?? null;
  return <>{inviteDialog}<main className="grid h-dvh min-w-0 overflow-hidden bg-chat antialiased md:grid-cols-[clamp(19rem,30vw,25rem)_minmax(0,1fr)]">
    <ChatSidebar key={sessionState.session.device_id} runtime={runtime} session={sessionState.session} connection={connection}
      rooms={rooms} selectedId={selected?.room_id ?? null} error={error} loadingRooms={loadingRooms} onSelect={selectRoom}
      onCreate={() => setContact("")} onSettings={() => setSettingsOpen(true)} onSaved={() => void openSavedMessages()}
      onSearch={() => setSearchRoomId("all")} />

    {selected && runtime ? <Suspense fallback={<p role="status" className="p-4 text-sm text-muted">正在打开对话…</p>}><ConversationView key={JSON.stringify([sessionState.session.device_id, selected.room_id])} connection={connection} runtime={runtime} room={selected} session={sessionState.session} messages={messages[0]?.room_id === selected.room_id ? messages : []} loading={loadingMessages || (notificationTarget?.roomId === selected.room_id && (connection === "starting" || connection === "online"))} jumpMessageId={jumpMessageId} onJumpComplete={completeJump} onSearch={() => setSearchRoomId(selected.room_id)} onResolveRequest={resolveMessageRequest} onBack={() => selectRoom(null)} onSend={send} onLoadOlder={loadOlder} /></Suspense> : selected ? <section aria-label="当前对话" className="min-w-0"><header className="border-b border-line bg-white px-4 pb-3 pt-[max(.75rem,env(safe-area-inset-top))]"><h1 className="truncate font-semibold text-ink">{titleForRoom(selected, sessionState.session.user_id)}</h1><p role="status" className="text-xs text-muted">正在恢复加密状态…</p></header>
      {preview && preview.roomId === selected.room_id && preview.seq === notificationTarget?.seq &&
        <p className="m-4 max-h-[50dvh] overflow-y-auto whitespace-pre-wrap break-words rounded-2xl bg-white p-3 text-ink">{preview.text}</p>}
    </section> : <section className="chat-paper hidden place-items-center md:grid"><h2 className="chat-date">选择一段对话，开始聊天</h2></section>}
    {contact !== null && runtime && <Suspense fallback={<p role="status" className="fixed bottom-4 right-4 z-50 rounded-lg bg-white p-3 text-sm shadow">正在打开…</p>}><NewConversationDialog onInvite={mode => { setContact(null); setInvitation(mode); }} key={contact} initialQuery={contact} runtime={runtime} onClose={() => setContact(null)} onCreated={(roomId) => { setContact(null); selectRoom(roomId); }} /></Suspense>}
    {searchRoomId && runtime && <Suspense fallback={<p role="status" className="fixed bottom-4 right-4 z-50 rounded-lg bg-white p-3 text-sm shadow">正在打开…</p>}><SearchDialog runtime={runtime} roomId={searchRoomId === "all" ? undefined : searchRoomId} onClose={() => { navigationVersion.current++; setSearchRoomId(null); }} onOpenResult={(result) => void openSearchResult(result)} /></Suspense>}
    {settingsOpen && runtime && <Suspense fallback={<p role="status" className="fixed bottom-4 right-4 z-50 rounded-lg bg-white p-3 text-sm shadow">正在打开…</p>}><SettingsDialog accessToken={sessionState.token} runtime={runtime} pairingCode={pairingCode} pushStatus={pushStatus} pushBusy={pushBusy} onEnablePush={enablePush} onDisablePush={turnOffPush} onSignOut={signOut} onClose={() => { setSettingsOpen(false); setPairingCode(null); }} /></Suspense>}
    {pwaUpdate !== "idle" && <aside className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-40 flex w-[min(92vw,28rem)] -translate-x-1/2 items-center gap-3 rounded-xl bg-ink px-4 py-3 text-sm text-white shadow-xl" aria-live="polite"><p className="min-w-0 flex-1">{pwaUpdate === "applying" ? "正在应用更新…" : "新版本已准备好"}</p>{pwaUpdate === "ready" && <><ActionButton variant="quiet" onPress={dismissPwaUpdate} className="h-9 text-white hover:bg-white/10">稍后</ActionButton><ActionButton variant="quiet" onPress={() => applyPwaUpdate()} className="bg-white font-semibold">更新</ActionButton></>}</aside>}
  </main></>;
}
