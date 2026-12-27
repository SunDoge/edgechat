import { useEffect, useState } from "react";
import { normalizeContactHandle } from "@edgechat/protocol";
import { ApiError, type ApiClient } from "@edgechat/sync";
import { ActionButton, TextInput } from "./ui";

export function ContactHandleSettings({ api }: { api: ApiClient }) {
  const [saved, setSaved] = useState<string | null>();
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [supported, setSupported] = useState(true);

  useEffect(() => {
    let active = true;
    setError("");
    void api.contactHandle().then(({ handle }) => {
      if (active) setSaved(handle);
    }).catch(cause => {
      if (!active) return;
      if (cause instanceof ApiError && cause.status === 404) setSupported(false);
      else setError("无法读取用户名。");
    });
    return () => { active = false; };
  }, [api, refresh]);

  async function save() {
    if (busy || saved === undefined) return;
    const handle = normalizeContactHandle(draft);
    if (draft.trim() && !handle) { setError("用户名格式不正确。"); return; }
    setBusy(true);
    setError("");
    try {
      const result = await api.setContactHandle(handle, saved);
      setSaved(result.handle);
      setEditing(false);
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "handle_changed") {
        setSaved(undefined);
        setEditing(false);
        setError("其他设备已修改用户名，请重新读取。");
      } else {
        setError(cause instanceof ApiError && cause.code === "handle_taken"
          ? "这个用户名已被占用，请换一个。" : "未能保存用户名，请重试。");
      }
    } finally { setBusy(false); }
  }

  if (!supported) return null;
  return <section className="grid gap-2">
    {editing ? <form className="grid gap-2" onSubmit={event => { event.preventDefault(); void save(); }}>
      <TextInput label="用户名" value={draft} onChange={value => { setDraft(value); setError(""); }}
        autoFocus isDisabled={busy} inputProps={{ placeholder: "例如 alice", autoCapitalize: "none", autoCorrect: "off", spellCheck: false, autoComplete: "off" }} />
      <p className="text-xs/5 text-muted">3–24 位，以英文字母开头，可包含数字和下划线。大小写视为相同。</p>
      {saved && <p className="text-xs/5 text-muted">改名或清空后，其他人可以使用原用户名。已分享的联系人链接仍指向你。</p>}
      <div className="flex justify-end gap-2">
        <ActionButton variant="quiet" isDisabled={busy} onPress={() => { setEditing(false); setError(""); }}>取消</ActionButton>
        <ActionButton type="submit" isDisabled={busy || (!draft.trim() && !saved) || normalizeContactHandle(draft) === saved && Boolean(saved)}>
          {busy ? "正在保存…" : !draft.trim() && saved ? "清除用户名" : "保存用户名"}
        </ActionButton>
      </div>
    </form> : <div className="flex items-center justify-between gap-2">
      <div className="min-w-0">
        <h2 className="break-all text-sm font-semibold text-ink">{saved ? "@" + saved : "用户名"}</h2>
        <p className="text-xs/5 text-muted">朋友可以在「新建对话」里用它找到你。</p>
      </div>
      {saved !== undefined && <ActionButton variant="quiet" className="shrink-0" onPress={() => {
        setDraft(saved ?? "");
        setEditing(true);
      }}>{saved ? "修改用户名" : "设置用户名"}</ActionButton>}
      {saved === undefined && (error
        ? <ActionButton variant="quiet" onPress={() => setRefresh(value => value + 1)}>重新读取</ActionButton>
        : <span role="status" className="text-xs text-muted">读取中…</span>)}
    </div>}
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
  </section>;
}
