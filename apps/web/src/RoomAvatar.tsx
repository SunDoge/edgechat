import { IconBookmarkFilled } from "@tabler/icons-react";
import type { ServerRoom } from "@edgechat/sync";

const colors = ["#168bc6", "#c55c81", "#258d7a", "#8465cc", "#d16a38", "#5176ca"];

export function RoomAvatar({ room, title, small = false }: { room: ServerRoom; title: string; small?: boolean }) {
  const saved = room.purpose === "saved";
  let hash = 0;
  for (const char of room.room_id) hash = (31 * hash + char.charCodeAt(0)) | 0;
  const initials = title.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join("").toUpperCase();
  return <span aria-hidden="true" className={`room-avatar ${small ? "size-10 text-base" : "size-[52px] text-xl"}`}
    style={{ backgroundColor: saved ? "#168bdb" : colors[Math.abs(hash) % colors.length] }}>
    {saved ? <IconBookmarkFilled className="size-6" /> : initials}
  </span>;
}
