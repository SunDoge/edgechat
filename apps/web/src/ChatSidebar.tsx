import { useEffect, useState } from "react";
import { IconBookmark, IconEdit, IconMenu2, IconRefresh, IconSearch, IconSettings, IconUsers } from "@tabler/icons-react";
import { Button, Menu, MenuItem, MenuTrigger, Popover } from "react-aria-components";
import type { BrowserMessagingRuntime, RuntimeSnapshot } from "@edgechat/client-runtime";
import type { LocalRoomListActivity } from "@edgechat/db";
import type { RoomId } from "@edgechat/protocol";
import { ActionButton } from "./ui";
import { RoomAvatar } from "./RoomAvatar";
import { ConnectionStatus } from "./ConnectionStatus";

type Props = RuntimeSnapshot & {
  runtime: BrowserMessagingRuntime | null;
  selectedId: RoomId | null;
  error: string;
  loadingRooms: boolean;
  onSelect(id: RoomId): void;
  onCreate(): void;
  onSettings(): void;
  onSearch(): void;
  onSaved(): void;
};

function activityTime(timestamp: number) {
  const date = new Date(timestamp);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  now.setDate(now.getDate() - 1);
  return date.toDateString() === now.toDateString() ? "昨天" : `${date.getMonth() + 1}/${date.getDate()}`;
}

export function ChatSidebar({ runtime, rooms, selectedId, session, connection, error, loadingRooms, onSelect, onCreate, onSettings, onSearch, onSaved }: Props) {
  const [recent, setRecent] = useState(new Map<RoomId, LocalRoomListActivity>());
  useEffect(() => {
    if (!runtime) { setRecent(new Map()); return; }
    const db = runtime.db;
    let active = true;
    let timer: number;
    let version = 0;
    function refresh() {
      const current = ++version;
      void db.roomListActivities().then(rows => {
        if (active && current === version) setRecent(new Map(rows.map(row => [row.room_id, row])));
      }).catch(() => { /* Room names remain available while local history is unavailable. */ });
    }
    function schedule() {
      window.clearTimeout(timer);
      timer = window.setTimeout(refresh, 120);
    }
    refresh();
    runtime.addEventListener("messages", schedule);
    return () => {
      active = false;
      window.clearTimeout(timer);
      runtime.removeEventListener("messages", schedule);
    };
  }, [runtime, rooms]);
  const sorted = [...rooms].sort((a, b) => (recent.get(b.room_id)?.created_at ?? 0) - (recent.get(a.room_id)?.created_at ?? 0));
  return <aside className={`${selectedId ? "hidden md:flex" : "flex"} min-h-0 min-w-0 flex-col border-r border-line bg-white`}>
    <header className="flex items-center gap-2 px-3 pb-2 pt-[max(.625rem,env(safe-area-inset-top))]">
      <MenuTrigger>
        <ActionButton variant="icon" isDisabled={!runtime} aria-label="更多操作" className="text-muted"><IconMenu2 /></ActionButton>
        <Popover placement="bottom start" className="z-50 min-w-52 rounded-2xl bg-white p-1.5 shadow-xl ring-1 ring-black/10">
          <Menu aria-label="更多操作" onAction={(key) => {
            if (key === "saved") onSaved();
            if (key === "settings") onSettings();
            if (key === "refresh") void runtime?.refreshRooms();
          }} className="outline-none">
            <MenuItem id="saved" className="chat-menu-item"><IconBookmark />已保存消息</MenuItem>
            <MenuItem id="refresh" className="chat-menu-item"><IconRefresh className={loadingRooms ? "animate-spin" : ""} />刷新对话</MenuItem>
            <MenuItem id="settings" className="chat-menu-item"><IconSettings />设置</MenuItem>
          </Menu>
        </Popover>
      </MenuTrigger>
      <Button isDisabled={!runtime} aria-label="搜索所有消息" onPress={onSearch} className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-full bg-slate-100 px-4 text-sm text-muted hover:bg-slate-200 focus-visible:outline-brand">
        <IconSearch className="size-5" />搜索消息
      </Button>
      <ActionButton variant="icon" isDisabled={!runtime} aria-label="新建对话" onPress={onCreate} className="text-brand"><IconEdit /></ActionButton>
    </header>
    {error && <p role="alert" className="m-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
    <nav aria-label="对话列表" className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-2">
      {!runtime && <p role="status" className="p-3 text-xs text-muted">正在恢复加密状态…</p>}
      {sorted.length ? sorted.map(room => {
        const title = titleForRoom(room, session.user_id);
        const group = room.kind === "group" && room.purpose !== "saved";
        const item = recent.get(room.room_id);
        const sender = item && (item.sender === session.user_id ? "你" : group ? room.members.find(m => m.user_id === item.sender)?.display_name : null);
        const preview = item?.deleted_at ? "消息已撤回" : item?.plaintext?.trim().slice(0, 120) || (item?.event_type === "message.file" ? "附件" : item?.event_type === "message.contact" ? "联系人" : "");
        return <Button key={room.room_id} aria-label={title} aria-describedby={`summary-${room.room_id}`} isDisabled={!runtime} aria-current={selectedId === room.room_id ? "true" : undefined}
          onPress={() => onSelect(room.room_id)} className="room-row">
          <RoomAvatar room={room} title={title} />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              {group && <IconUsers aria-hidden className="size-4 shrink-0" />}
              <strong className="flex-1 truncate text-[16px] font-semibold">{title}</strong>
              {item && <time className="room-secondary text-xs tabular-nums">{activityTime(item.created_at)}</time>}
            </span>
            <span id={`summary-${room.room_id}`} className="room-secondary mt-1 block truncate text-sm">{preview
              ? (sender && !item?.deleted_at ? sender + "：" : "") + preview
              : room.purpose === "saved" ? "仅自己可见" : group ? `${room.members.length} 位成员` : "端到端加密"}</span>
          </span>
        </Button>;
      }) : runtime && <div className="grid justify-items-center gap-4 py-12">
        <img src="/icon.svg" alt="" className="size-14 rounded-2xl" />
        <p className="font-semibold">还没有对话</p>
        <ActionButton onPress={onCreate}>开始第一段对话</ActionButton>
      </div>}
    </nav>
    <footer className="flex items-center gap-3 border-t border-line px-4 pb-[max(.5rem,env(safe-area-inset-bottom))] pt-2">
      <img src="/icon.svg" alt="EdgeChat" className="size-9" />
      <div className="min-w-0 flex-1"><p className="truncate text-sm font-semibold" title={session.user_id}>{session.display_name}</p><ConnectionStatus connection={connection} /></div>
      <ActionButton variant="icon" isDisabled={!runtime} aria-label="已保存消息" onPress={onSaved} className="text-muted"><IconBookmark className="size-5" /></ActionButton>
      <ActionButton variant="icon" isDisabled={!runtime} aria-label="设置" onPress={onSettings} className="text-muted"><IconSettings className="size-5" /></ActionButton>
    </footer>
  </aside>;
}

export function titleForRoom(room: RuntimeSnapshot["rooms"][number], ownUserId: string): string {
  if (room.name) return room.name;
  if (room.purpose === "saved") return "已保存消息";
  return room.members.filter((member) => member.user_id !== ownUserId).map((member) => member.display_name).join("、") || "对话";
}
