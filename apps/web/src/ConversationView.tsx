import { prepareOutgoingMessage } from "./outgoing-message";
import { lazy, Suspense, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Button, Dialog, DialogTrigger, FileTrigger, Heading, Menu, MenuItem, MenuTrigger, Modal, ModalOverlay, Popover } from "react-aria-components";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { IconArrowLeft, IconDots, IconDownload, IconFile, IconPaperclip, IconSearch, IconSend, IconX } from "@tabler/icons-react";
import type { LocalMessage } from "@edgechat/db";
import { RoomAvatar } from "./RoomAvatar";
import { TextPreview } from "./TextPreview";
import { useComposerDraft } from "./useComposerDraft";
import { MAX_MESSAGE_TEXT_LENGTH, attachmentPresentation, embeddedImagePreviewUrl, messageAttachments, normalizeMessagePayload, type AttachmentMetadata, type MessagePayload } from "@edgechat/message-content";
import type { RoomId } from "@edgechat/protocol";
import type { ServerRoom, SessionIdentity } from "@edgechat/sync";
import type { BrowserMessagingRuntime, RuntimeConnection } from "@edgechat/client-runtime";
import { ConnectionStatus } from "./ConnectionStatus";
import { ActionButton } from "./ui";
import { VoiceRecorder } from "./VoiceRecorder";
import { copyText } from "./CopyButton";

const ChatInput = lazy(() => import("./ChatInput"));
const composerInputClass = "block max-h-32 min-h-11 w-full resize-none rounded-2xl bg-transparent px-2 py-2.5 text-base/6 text-ink outline-none focus:ring-2 focus:ring-brand disabled:text-muted";

type Props = {
  connection: RuntimeConnection;
  runtime: BrowserMessagingRuntime;
  room: ServerRoom;
  session: SessionIdentity;
  messages: LocalMessage[];
  loading: boolean;
  jumpMessageId: string | null;
  onJumpComplete(): void;
  onSearch(): void;
  onResolveRequest(decision: "accepted" | "rejected"): Promise<void>;
  onBack(): void;
  onSend(text: string, files: File[]): Promise<void>;
  onLoadOlder(): Promise<void>;
};

function roomTitle(room: ServerRoom, ownUserId: string): string {
  if (room.name) return room.name;
  if (room.purpose === "saved") return "已保存消息";
  return room.members.filter((member) => member.user_id !== ownUserId).map((member) => member.display_name).join("、") || "对话";
}

function AttachmentView({ runtime, attachment }: { runtime: BrowserMessagingRuntime; attachment: AttachmentMetadata }) {
  const [blob, setBlob] = useState<Blob | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const presentation = attachmentPresentation(attachment);

  useEffect(() => {
    if (!blob) return;
    const objectUrl = URL.createObjectURL(blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [blob]);

  async function open() {
    if (blob || busy) return;
    setBusy(true); setError("");
    try { setBlob(await runtime.downloadAttachment(attachment)); }
    catch { setError("文件解密失败"); }
    finally { setBusy(false); }
  }

  if (presentation === "image") {
    const thumbnail = url ?? (attachment.preview ? embeddedImagePreviewUrl(attachment.preview) : undefined);
    return <DialogTrigger onOpenChange={(opened) => { if (opened) void open(); }}>
      <Button aria-label={`查看大图：${attachment.name}`} className="block min-h-11 max-w-full overflow-hidden rounded-xl bg-black/5 text-left outline-none focus-visible:ring-2 focus-visible:ring-brand">
        {thumbnail ? <img src={thumbnail} alt="" className="block max-h-64 max-w-full object-contain" />
          : <span className="flex items-center gap-2 px-3 py-2 text-sm"><IconFile className="size-5 shrink-0" /><span className="break-all">{attachment.name}</span></span>}
      </Button>
      <ModalOverlay isDismissable className="fixed inset-0 z-60 grid place-items-center bg-black/90">
        <Modal className="h-dvh w-full outline-none">
          <Dialog className="flex h-full flex-col px-3 pb-[max(.75rem,env(safe-area-inset-bottom))] pt-[max(.75rem,env(safe-area-inset-top))] text-white outline-none">
            {({ close }) => <>
              <header className="flex items-center gap-3">
                <Heading slot="title" className="min-w-0 flex-1 truncate text-sm">{attachment.name}</Heading>
                <ActionButton variant="icon" aria-label="关闭大图" autoFocus onPress={close} className="shrink-0 text-white hover:bg-white/15"><IconX className="size-5" /></ActionButton>
              </header>
              <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] place-items-center">
                {error ? <div className="grid gap-3 text-center"><p role="alert">{error}</p>{!blob && <ActionButton onPress={() => void open()}>重试</ActionButton>}</div>
                  : url ? <img src={url} alt={attachment.name} onError={() => setError("无法显示这张图片")} className="max-h-full max-w-full object-contain" />
                  : <p role="status" className="text-sm text-white/80">正在加载图片…</p>}
              </div>
            </>}
          </Dialog>
        </Modal>
      </ModalOverlay>
    </DialogTrigger>;
  }
  if (url && presentation === "audio") return <audio src={url} controls className="max-w-full" />;
  if (/\.(txt|md|markdown)$/i.test(attachment.name)) {
    return <TextPreview name={attachment.name} size={attachment.size} open={open} blob={blob} url={url} error={error} />;
  }
  if (url) return <a href={url} download={attachment.name} className="flex min-h-11 items-center gap-2 rounded-lg bg-black/5 px-3 text-sm font-medium"><IconDownload className="size-4" />{attachment.name}</a>;
  return <div className="relative">
    <Button onPress={() => void open()} isDisabled={busy} className="flex min-h-11 max-w-full items-center gap-2 rounded-lg bg-black/5 px-3 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-brand">
      <IconFile className="size-5 shrink-0" /><span className="min-w-0"><strong className="block truncate font-medium">{attachment.name}</strong><span className="block text-xs opacity-60">{busy ? "正在解密…" : `${Math.ceil(attachment.size / 1024)} KB`}</span></span>
    </Button>
    {error && <p role="alert" className="mt-1 text-xs text-red-600">{error}</p>}
  </div>;
}

function dateLabel(timestamp: number) {
  const date = new Date(timestamp);
  const today = new Date();
  if (today.toDateString() === date.toDateString()) return "今天";
  today.setDate(today.getDate() - 1);
  if (today.toDateString() === date.toDateString()) return "昨天";
  return date.toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric" });
}

function MessageRow({ runtime, message, own, senderName }: { senderName?: string; runtime: BrowserMessagingRuntime; message: LocalMessage; own: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  useEffect(() => {
    if (!copyStatus) return;
    const timer = window.setTimeout(() => setCopyStatus(""), 2500);
    return () => window.clearTimeout(timer);
  }, [copyStatus]);
  let payload: MessagePayload | null = null;
  try { if (message.payload) payload = normalizeMessagePayload(message.payload as MessagePayload, message.message_id); } catch { /* quarantined UI fallback */ }
  const attachments = payload ? messageAttachments(payload).map((part) => part.attachment) : [];
  const text = message.deleted_at ? "" : (message.plaintext ?? "");
  const lines = text.split("\n", 7);
  const preview = Array.from(lines.slice(0, 6).join("\n")).slice(0, 240).join("");
  const canExpand = preview.length < text.length;
  async function copy() {
    const copied = await copyText(text);
    if (!copied && canExpand) setExpanded(true);
    setCopyStatus(copied ? "已复制消息" : "无法自动复制，请长按消息复制。");
  }
  return <article className={`chat-line mx-auto flex max-w-[54rem] px-3 py-[3px] sm:px-6 ${own ? "justify-end" : "justify-start"}`} aria-label={own ? "你发送的消息" : `${message.sender} 发送的消息`}>
    <div className={`chat-bubble ${own ? "outgoing" : "incoming"}`}>
      {senderName && <p className="mb-0.5 truncate text-sm font-semibold text-brand">{senderName}</p>}
      {message.deleted_at ? <p className="text-sm italic opacity-60">此消息已撤回</p> : <>
        {text && <p className="message-copy whitespace-pre-wrap text-[15px]/[1.48] [overflow-wrap:anywhere]">{canExpand && !expanded ? `${preview}…` : text}</p>}
        {attachments.length > 0 && <div className={`grid gap-2 ${message.plaintext ? "mt-2" : ""}`}>{attachments.map((attachment) => <AttachmentView key={attachment.id} runtime={runtime} attachment={attachment} />)}</div>}
      </>}
      <time className="bubble-time">{new Date(Number(message.created_at)).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time>
    </div>
    {text && <div className={`shrink-0 self-end ${own ? "order-first" : ""}`}>
      <MenuTrigger>
        <ActionButton variant="icon" aria-label="消息操作" className="bubble-menu text-muted"><IconDots className="size-4" /></ActionButton>
        <Popover placement={own ? "top end" : "top start"} className="z-40 min-w-32 rounded-xl bg-white p-1 shadow-lg ring-1 ring-black/10">
          <Menu aria-label="消息操作" className="outline-none" onAction={(key) => {
            if (key === "copy") void copy();
            if (key === "expand") setExpanded((value) => !value);
          }}>
            <MenuItem id="copy" className="flex min-h-11 items-center rounded-lg px-3 text-sm outline-none focus:bg-brand-soft">复制消息</MenuItem>
            {canExpand && <MenuItem id="expand" className="flex min-h-11 items-center rounded-lg px-3 text-sm outline-none focus:bg-brand-soft">{expanded ? "收起全文" : "展开全文"}</MenuItem>}
          </Menu>
        </Popover>
      </MenuTrigger>
      <span role="status" className="sr-only">{copyStatus}</span>
      {copyStatus && <span aria-hidden="true" className="fixed inset-x-0 bottom-24 z-40 mx-auto w-fit rounded-lg bg-ink px-3 py-2 text-xs text-white">{copyStatus}</span>}
    </div>}
  </article>;
}

function PendingFile({ file, sending, remove }: { file: File; sending: boolean; remove(): void }) {
  const [thumbnail, setThumbnail] = useState("");
  useEffect(() => {
    if (!/^image\/(png|jpeg|webp|gif)$/i.test(file.type)) return;
    const url = URL.createObjectURL(file);
    setThumbnail(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return <ActionButton variant="quiet" aria-label={`移除附件：${file.name}`} isDisabled={sending} onPress={remove}
    className="flex max-w-64 shrink-0 items-center gap-2 rounded-lg bg-neutral-100 px-2.5 text-xs">
    {thumbnail && <img src={thumbnail} alt="" className="size-9 rounded object-cover" />}
    <span className="truncate">{file.name}</span><IconX className="size-4 shrink-0" />
  </ActionButton>;
}

export function ConversationView({ connection, runtime, room, session, messages, loading, jumpMessageId, onJumpComplete, onSearch, onResolveRequest, onBack, onSend, onLoadOlder }: Props) {
  const timeline = useRef<VirtuosoHandle>(null);
  const atBottom = useRef(true);
  const loadingOlder = useRef(false);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const { text, setText, draftError, clearSentDraft } = useComposerDraft(runtime.db, room.room_id);
  const remaining = MAX_MESSAGE_TEXT_LENGTH - text.trim().length;
  const [away, setAway] = useState(false);
  const [lastSeen, setLastSeen] = useState<string>();
  const seenIndex = away && lastSeen ? messages.findIndex((message) => message.message_id === lastSeen) : -1;
  const newCount = seenIndex < 0 ? 0 : messages.length - seenIndex - 1;
  const [dragging, setDragging] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [sending, setSending] = useState(false);
  const [composerError, setComposerError] = useState("");
  const [resolvingRequest, setResolvingRequest] = useState(false);
  const composing = useRef(false);
  const firstId = messages[0]?.message_id ?? null;
  const [anchor, setAnchor] = useState({ firstId, index: 1_000_000, generation: 0 });
  if (anchor.firstId !== firstId) {
    const prepended = anchor.firstId ? messages.findIndex((message) => message.message_id === anchor.firstId) : -1;
    setAnchor(prepended > 0
      ? { ...anchor, firstId, index: anchor.index - prepended }
      : { firstId, index: 1_000_000, generation: anchor.generation + 1 });
  }
  const requestCannotSend = room.request_status === "rejected" || (room.request_status === "pending"
    && (room.request_role === "recipient" || room.request_message_sent || messages.some((message) => message.sender === session.user_id)));

  useEffect(() => {
    const viewport = window.visualViewport;
    const root = document.documentElement;
    let frame = 0;
    let previousHeight = 0;
    const update = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        const height = Math.round(viewport?.height ?? window.innerHeight);
        const heightChanged = previousHeight !== height;
        previousHeight = height;
        root.style.setProperty("--edgechat-viewport-height", `${height}px`);
        root.style.setProperty("--edgechat-viewport-top", `${Math.round(viewport?.offsetTop ?? 0)}px`);
        if (heightChanged && document.activeElement === composerRef.current && atBottom.current) {
          timeline.current?.autoscrollToBottom();
        }
      });
    };
    update();
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      window.cancelAnimationFrame(frame);
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      root.style.removeProperty("--edgechat-viewport-height");
      root.style.removeProperty("--edgechat-viewport-top");
    };
  }, []);

  useEffect(() => {
    if (!jumpMessageId) return;
    const index = messages.findIndex((message) => message.message_id === jumpMessageId);
    if (index < 0) return;
    let timer = 0;
    const frame = requestAnimationFrame(() => {
      timeline.current?.scrollToIndex({ index, align: "center" });
      timer = window.setTimeout(onJumpComplete, 900);
    });
    return () => { window.cancelAnimationFrame(frame); window.clearTimeout(timer); };
  }, [jumpMessageId, messages, onJumpComplete]);

  async function loadOlder() {
    if (loading || loadingOlder.current || !messages.length) return;
    loadingOlder.current = true;
    try { await onLoadOlder(); }
    catch { setComposerError("无法读取较早的消息，请稍后重试。"); }
    finally { loadingOlder.current = false; }
  }

  async function submit() {
    if (sending || requestCannotSend || (!text.trim() && !files.length)) return;
    const outgoing = prepareOutgoingMessage(text, files, room.request_status === "pending");
    if (!outgoing) return;
    if ("error" in outgoing) { setComposerError(outgoing.error ?? ""); return; }
    setSending(true);
    try { setComposerError(""); await onSend(outgoing.content, outgoing.files); clearSentDraft(); setFiles([]); }
    catch { setComposerError("消息发送失败，请重试。"); }
    finally { setSending(false); }
  }

  async function resolveRequest(decision: "accepted" | "rejected") {
    setResolvingRequest(true); setComposerError("");
    try { await onResolveRequest(decision); }
    catch (cause) { setComposerError(cause instanceof Error ? cause.message : "无法处理消息请求"); }
    finally { setResolvingRequest(false); }
  }

  const attachmentsDisabled = sending || requestCannotSend || room.request_status === "pending";
  function addFiles(list: FileList | null) {
    if (attachmentsDisabled) {
      setComposerError(sending ? "请等待当前消息发送完毕。" : "对方接受消息请求后才能发送附件。");
      return;
    }
    const incoming = Array.from(list ?? []);
    if (files.length + incoming.length > 10) { setComposerError("每条消息最多添加 10 个文件"); return; }
    if (incoming.some((file) => file.size > 25 * 1024 * 1024)) { setComposerError("单个文件不能超过 25 MB"); return; }
    setComposerError(""); setFiles((current) => [...current, ...incoming]);
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) {
    if (event.key !== "Enter" || event.shiftKey || composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault(); void submit();
  }

  const inputInteraction = {
    onKeyDown: keyDown,
    onCompositionStart: () => { composing.current = true; },
    onCompositionEnd: () => { composing.current = false; },
    placeholder: requestCannotSend ? "等待消息请求被接受" : "写一条消息",
    className: composerInputClass,
  };

  return <section className="fixed inset-x-0 top-[var(--edgechat-viewport-top,0px)] grid h-[var(--edgechat-viewport-height,100dvh)] min-h-0 grid-rows-[auto_1fr_auto] chat-paper min-w-0 md:static md:h-dvh" aria-label="当前对话"
    onPaste={(event) => {
      if (!event.clipboardData.files.length) return;
      event.preventDefault();
      addFiles(event.clipboardData.files);
    }}
    onDragOver={(event) => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      setDragging(true);
    }}
    onDragLeave={(event) => {
      if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
    }}
    onDrop={(event) => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      setDragging(false);
      addFiles(event.dataTransfer.files);
    }}>
    {dragging && <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center bg-brand-soft/90 font-semibold text-brand">松开以添加附件</div>}
    <div className="relative z-10 bg-white shadow-sm pt-[env(safe-area-inset-top)] md:pt-0"><header className="flex min-h-16 items-center gap-2 border-b border-black/5 px-2 sm:px-4">
      <ActionButton variant="icon" aria-label="返回对话列表" onPress={onBack} className="md:hidden"><IconArrowLeft className="size-5" /></ActionButton>
      <RoomAvatar small room={room} title={roomTitle(room, session.user_id)} />
      <div className="ml-1 min-w-0 flex-1">
        <h1 className="truncate font-semibold text-ink">{roomTitle(room, session.user_id)}</h1>
        <div className="flex items-center gap-2 whitespace-nowrap"><ConnectionStatus connection={connection} /><span className="text-[11px] text-muted truncate">· 端到端加密<span className="hidden sm:inline"> · {room.purpose === "saved" ? "仅自己的设备" : `${room.members.length} 位成员`}</span></span></div>
      </div>
      <ActionButton variant="icon" aria-label="搜索当前对话" onPress={onSearch}><IconSearch className="size-5" /></ActionButton>
    </header>{room.request_status === "pending" && room.request_role === "recipient" && <div className="flex items-center gap-3 border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-950"><p className="min-w-0 flex-1">接受后才能回复或收发附件。</p><ActionButton variant="quiet" isDisabled={resolvingRequest} onPress={() => void resolveRequest("rejected")} className="h-9">拒绝</ActionButton><ActionButton isDisabled={resolvingRequest} onPress={() => void resolveRequest("accepted")} className="h-9">接受</ActionButton></div>}{room.request_status === "pending" && room.request_role === "requester" && requestCannotSend && <p className="border-b border-black/5 bg-white px-4 py-2 text-center text-xs text-muted">等待对方接受消息请求</p>}</div>
    <div className="relative min-h-0">
      {!messages.length ? <div className="grid h-full place-items-center p-6 text-center" role="status"><span className="chat-date">{loading ? "正在读取消息…" : "发送第一条端到端加密消息"}</span></div> :
        <Virtuoso key={`${room.room_id}:${anchor.generation}`} ref={timeline} className="h-full overscroll-contain"
          data={messages} firstItemIndex={anchor.index} initialTopMostItemIndex={{ index: "LAST", align: "end" }}
          computeItemKey={(_, message) => message.message_id} followOutput="auto"
          atBottomStateChange={(value) => { atBottom.current = value;
            setAway(!value);
            if (!value) setLastSeen(messages.at(-1)?.message_id); }}
          atTopStateChange={(value) => { if (value) void loadOlder(); }}
          itemContent={(index, message) => {
            const previous = messages[index - anchor.index - 1];
            const newDay = !previous || new Date(Number(message.created_at)).toDateString() !== new Date(Number(previous.created_at)).toDateString();
            const own = message.sender === session.user_id;
            const showName = !own && room.kind === "group" && (newDay || previous.sender !== message.sender);
            return <div data-message-id={message.message_id} className={jumpMessageId === message.message_id ? "bg-brand/15" : ""}>
              {newDay && <div className="flex justify-center py-3"><span className="chat-date">{dateLabel(Number(message.created_at))}</span></div>}
              <MessageRow runtime={runtime} message={message} own={own}
                senderName={showName ? room.members.find(member => member.user_id === message.sender)?.display_name ?? message.sender : undefined} />
            </div>;
          }}
        />}
      {away && messages.length > 0 && <ActionButton variant="quiet" className="absolute bottom-3 right-4 rounded-full bg-white px-4 shadow-md"
        onPress={() => timeline.current?.scrollToIndex({ index: "LAST", align: "end" })}>
        {newCount ? `${newCount} 条新消息 ↓` : "回到底部 ↓"}
      </ActionButton>}
    </div>
    <div className="chat-composer">
      {draftError && <p role="alert" className="mb-2 text-xs text-red-700">{draftError}</p>}
      {remaining <= 1000 && <p className="mb-1 text-right text-xs text-muted">{remaining < 0
        ? `已超出 ${-remaining} 个字符，发送时可转为文本文件` : `还可输入 ${remaining} 个字符`}</p>}
      {composerError && <p role="alert" className="mb-2 text-xs text-red-700">{composerError}</p>}
      {files.length > 0 && <div className="mb-2 flex gap-2 overflow-x-auto">{files.map((file, index) => <PendingFile key={`${file.name}:${index}`} file={file} sending={sending}
        remove={() => setFiles((current) => current.filter((_, item) => item !== index))} />)}</div>}
      <div className="flex items-end gap-0.5 text-muted">
        <FileTrigger allowsMultiple onSelect={addFiles}><ActionButton variant="icon" aria-label="添加附件" isDisabled={attachmentsDisabled}><IconPaperclip className="size-5" /></ActionButton></FileTrigger>
        {!files.length && <VoiceRecorder contextId={room.room_id} disabled={attachmentsDisabled} onRecorded={(file) => setFiles([file])} onError={setComposerError} />}
        <div className="min-w-0 flex-1">
          <Suspense fallback={<div className="min-h-11 rounded-2xl bg-neutral-100" role="status">正在加载输入框…</div>}>
            <ChatInput {...inputInteraction} aria-label="消息输入" value={text} onChange={setText} readOnly={sending} disabled={requestCannotSend}
              ref={(input) => { composerRef.current = input instanceof HTMLTextAreaElement ? input : null; }} />
          </Suspense>
        </div>
        <ActionButton variant="icon" aria-label="发送" isDisabled={sending || requestCannotSend || (!text.trim() && !files.length)} onPress={() => void submit()} className="chat-send"><IconSend className="size-5" /></ActionButton>
      </div>
    </div>
  </section>;
}

export type ConversationRoomId = RoomId;
