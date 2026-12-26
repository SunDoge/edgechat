import { useEffect, useState } from "react";
import type { LocalDatabase } from "@edgechat/db";
import type { RoomId } from "@edgechat/protocol";

// A send can finish after the user has left and reopened the same room.
type Editor = { edited(): boolean; change(value: string): void };
const editors = new WeakMap<LocalDatabase, Map<RoomId, Editor>>();

export function useComposerDraft(db: LocalDatabase, roomId: RoomId) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [pending] = useState(() => {
    let timer: number | undefined;
    let dirty = false;
    let value = "";
    let revision = 0;
    function flush() {
      window.clearTimeout(timer);
      if (!dirty) return;
      dirty = false;
      const current = revision;
      void db.saveComposerDraft({ room_id: roomId, text_content: value, mode: "message",
        target_message_id: null, quote_text: null, updated_at: Date.now() }).then(() => {
        if (revision === current) setError("");
      }).catch(() => {
        if (revision !== current) return;
        dirty = true;
        setError("草稿保存失败，请先复制文字再离开。");
      });
    }
    function change(next: string) {
      revision++;
      setText(next);
      value = next;
      dirty = true;
      window.clearTimeout(timer);
      if (next) timer = window.setTimeout(flush, 300);
      else flush();
    }
    return { change, flush, edited: () => revision > 0 };
  });
  useEffect(() => {
    let active = true;
    const rooms = editors.get(db) ?? new Map<RoomId, Editor>();
    editors.set(db, rooms);
    rooms.set(roomId, pending);
    void db.composerDraft(roomId).then((draft) => {
      if (active && !pending.edited() && draft?.mode === "message") setText(draft.text_content);
    }).catch(() => { if (active) setError("无法读取本地草稿。"); });
    window.addEventListener("pagehide", pending.flush);
    document.addEventListener("visibilitychange", pending.flush);
    return () => {
      active = false;
      rooms.delete(roomId);
      window.removeEventListener("pagehide", pending.flush);
      document.removeEventListener("visibilitychange", pending.flush);
      pending.flush();
    };
  }, [db, roomId, pending]);
  function clearSentDraft() {
    const current = editors.get(db)?.get(roomId);
    if (current === pending) pending.change("");
    else if (current && !current.edited()) current.change("");
    else if (!current) void db.composerDraft(roomId).then((draft) => {
      if (!editors.get(db)?.has(roomId) && draft?.mode === "message" && draft.text_content === text) {
        return db.deleteComposerDraft(roomId);
      }
    }).catch(() => { /* Preserve the draft if storage is unavailable. */ });
  }
  return { text, setText: pending.change, draftError: error, clearSentDraft };
}
