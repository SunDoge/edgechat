import { useState, type FormEvent } from "react";
import { IconTicket } from "@tabler/icons-react";
import { ActionButton, TextInput } from "./ui";
import { CopyButton } from "./CopyButton";
import { isRegistrationInviteCode, registrationInviteUrl } from "./registration-link";

export function RegistrationInvite() {
  const [open, setOpen] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [link, setLink] = useState("");

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const token = tokenInput.trim();
    if (!token) { setError("请输入管理员令牌。"); return; }

    setTokenInput("");
    setBusy(true);
    setError("");
    setLink("");
    try {
      const response = await fetch("/api/v1/operator/invites", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ max_uses: 1, expires_at: Date.now() + 7 * 86_400_000, label: String(fields.get("label") ?? "").trim() }),
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      });
      if (response.status === 401) { setError("管理员令牌无效。"); return; }
      if (response.status === 503) { setError("服务器尚未配置管理员令牌，或管理服务暂不可用。"); return; }
      if (response.status === 429) { setError("操作过于频繁，请稍后再试。"); return; }
      if (!response.ok) throw new Error("Invite creation failed");
      const result: { code?: unknown } = await response.json();
      if (!isRegistrationInviteCode(result.code)) throw new Error("Invalid invite response");
      setLink(registrationInviteUrl(location.origin, result.code));
    } catch {
      setError("未能取得邀请链接，请确认网络连接后重试。");
    } finally {
      setBusy(false);
    }
  }

  return <section>
    <div className="flex items-center gap-3">
      <IconTicket className="size-5 shrink-0 text-brand" />
      <div className="min-w-0 flex-1">
        <h2 className="text-sm font-semibold text-ink">注册邀请</h2>
        <p className="text-xs/5 text-muted">需要管理员令牌</p>
      </div>
      <ActionButton variant="quiet" aria-expanded={open} aria-controls="registration-invite-form" isDisabled={busy} onPress={() => {
        setOpen(!open);
        setTokenInput("");
        setError("");
        setLink("");
      }}>{open ? "收起" : "创建邀请"}</ActionButton>
    </div>
    <div id="registration-invite-form" hidden={!open}>
      {open && <form className="mt-3 grid gap-3 rounded-xl bg-neutral-50 p-3" autoComplete="off" onSubmit={create}>
        <TextInput label="管理员令牌" value={tokenInput} onChange={setTokenInput} isRequired autoFocus isDisabled={busy} inputProps={{ name: "operator-token", type: "password", autoComplete: "off" }} />
        <TextInput label="备注（可选）" isDisabled={busy} inputProps={{ name: "label", maxLength: 80 }} />
        <p className="text-xs/5 text-muted">链接 7 天内有效，可注册一次。</p>
        <ActionButton type="submit" isDisabled={busy}>{busy ? "正在生成…" : "生成注册链接"}</ActionButton>
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        {link && <div>
          <p role="status" className="text-sm font-medium text-ink">邀请已生成</p>
          <p className="select-all break-all text-xs/5 text-muted">{link}</p>
          <CopyButton key={link} value={link} label="复制注册链接" />
        </div>}
      </form>}
    </div>
  </section>;
}
