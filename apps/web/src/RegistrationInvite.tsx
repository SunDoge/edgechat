import { useState, type FormEvent } from "react";
import { IconTicket } from "@tabler/icons-react";
import { ActionButton, TextInput } from "./ui";
import { CopyButton } from "./CopyButton";
import { isRegistrationInviteCode } from "@edgechat/protocol";
import { registrationInviteUrl } from "./registration-link";

export function RegistrationInvite({ accessToken }: { accessToken: string }) {
  const supported = Boolean(window.PublicKeyCredential);
  const [rootMode, setRootMode] = useState(false);
  const [notice, setNotice] = useState("");

  const [open, setOpen] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [link, setLink] = useState("");

  async function usePasskey(purpose: "enroll" | "issue") {
    const root = tokenInput.trim();
    if (busy || (purpose === "enroll" && !root)) return;
    setTokenInput("");
    setError("");
    setNotice("");
    setLink("");
    setBusy(true);
    try {
      const { startAuthentication } = await import("@simplewebauthn/browser");
      const headers: Record<string, string> = { authorization: `Bearer ${accessToken}`, "content-type": "application/json" };
      if (purpose === "enroll") headers["x-edgechat-operator"] = `Bearer ${root}`;
      async function post(suffix: string, payload: unknown) {
        const response = await fetch(`/api/v1/invite-passkey/${purpose}${suffix}`, {
          method: "POST", headers, body: JSON.stringify(payload), credentials: "omit", cache: "no-store", redirect: "error",
        });
        if (response.status === 404 && purpose === "enroll") throw new Error("请先在设置中添加账户通行密钥。");
        if (response.status === 404) {
          setRootMode(true);
          throw new Error("请先用管理员令牌授权一把登录通行密钥。");
        }
        if (!response.ok) throw new Error("授权失败，请检查凭证后重试。");
        return response.json();
      }
      const optionsJSON = await post("/options", {});
      const response = await startAuthentication({ optionsJSON });
      const result = await post("", { response });
      if (purpose === "enroll") {
        setNotice("这把登录通行密钥已获准创建邀请");
        setRootMode(false);
      } else {
        if (!isRegistrationInviteCode(result.code)) throw new Error("无法读取邀请链接。");
        setLink(registrationInviteUrl(location.origin, result.code));
      }
    } catch (cause) {
      setError(cause instanceof DOMException ? "未完成通行密钥验证，请重试。" : cause instanceof Error ? cause.message : "通行密钥验证失败。");
    } finally { setBusy(false); }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const label = String(new FormData(event.currentTarget).get("label") ?? "").trim();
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
        body: JSON.stringify({ max_uses: 1, expires_at: Date.now() + 7 * 86_400_000, ...(label && { label }) }),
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
        <p className="text-xs/5 text-muted">管理员专用 · 单次邀请</p>
      </div>
      <ActionButton variant="quiet" aria-expanded={open} aria-controls="registration-invite-form" isDisabled={busy} onPress={() => {
        setOpen(!open);
        setRootMode(false);
        setNotice("");
        setTokenInput("");
        setError("");
      }}>{open ? "收起" : link ? "查看邀请" : "创建邀请"}</ActionButton>
    </div>
    <div id="registration-invite-form" hidden={!open}>
      {open && !link && <form className="mt-3 grid gap-3 rounded-xl bg-neutral-50 p-3" autoComplete="off" onSubmit={supported && !rootMode ? (e) => { e.preventDefault(); void usePasskey("issue"); } : create}>
        {supported && <ActionButton variant="quiet" isDisabled={busy} onPress={() => { setRootMode(!rootMode); setTokenInput(""); setError(""); setNotice(""); }}>{rootMode ? "返回通行密钥验证" : "使用管理员令牌"}</ActionButton>}
        {(!supported || rootMode) && <>
        <TextInput label="管理员令牌" value={tokenInput} onChange={setTokenInput} isRequired autoFocus isDisabled={busy} inputProps={{ name: "operator-token", type: "password", autoComplete: "off" }} />
        <TextInput label="备注（可选）" isDisabled={busy} inputProps={{ name: "label", maxLength: 80 }} />
        {supported && <ActionButton variant="quiet" isDisabled={busy || !tokenInput.trim()} onPress={() => void usePasskey("enroll")}>授权现有登录通行密钥</ActionButton>}
        </>}
        {notice && <p role="status" className="text-sm text-ink">{notice}</p>}
        <p className="text-xs/5 text-muted">链接 7 天内有效，可注册一次。</p>
        <ActionButton type="submit" isDisabled={busy}>{busy ? "请稍候…" : supported && !rootMode ? "用通行密钥生成邀请" : "生成注册链接"}</ActionButton>
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      </form>}
      {open && link && <div className="mt-3 grid gap-2 rounded-xl bg-neutral-50 p-3">
        <p role="status" className="text-sm font-medium text-ink">邀请已生成</p>
        <p className="text-xs/5 text-muted">发给一位朋友即可注册，7 天内有效。</p>
        <p className="select-all break-all text-xs/5 text-muted">{link}</p>
        <div className="flex flex-wrap items-center gap-2">
          {typeof navigator.share === "function" && <ActionButton onPress={async () => {
            try { await navigator.share({ title: "EdgeChat 注册邀请", url: link }); }
            catch (cause) {
              if (!(cause instanceof DOMException && cause.name === "AbortError")) setError("无法打开系统分享，请复制注册链接。");
            }
          }}>分享邀请</ActionButton>}
          <CopyButton key={link} value={link} label="复制注册链接" />
        </div>
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <ActionButton variant="quiet" onPress={() => { setLink(""); setError(""); setNotice(""); }}>创建另一个邀请</ActionButton>
      </div>}
    </div>
  </section>;
}
