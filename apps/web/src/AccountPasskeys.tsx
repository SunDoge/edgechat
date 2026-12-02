import { useState } from "react";
import type { BrowserMessagingRuntime } from "@edgechat/client-runtime";
import { loadIdentity } from "@edgechat/client-storage/vault";
import { ActionButton, TextInput } from "./ui";

export function AccountPasskeys({ runtime }: { runtime: BrowserMessagingRuntime }) {
  const [password, setPassword] = useState("");
  const [needsPassword, setNeedsPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  async function enroll() {
    setBusy(true);
    setStatus("");
    try {
      const credential = (await loadIdentity(runtime.profileId))?.accountCredential || password;
      if (!credential) { setNeedsPassword(true); return; }
      setPassword("");
      const { enrollAccountKey } = await import("./account-passkeys");
      await enrollAccountKey(runtime.api, credential);
      setStatus("账户通行密钥已添加。下次批准新设备时需要验证。");
    } catch { setStatus("未能绑定。请检查账户凭证和系统验证提示后重试。"); }
    finally { setBusy(false); }
  }
  return <section className="grid gap-2">
    <h2 className="text-sm font-semibold text-ink">账户通行密钥</h2>
    <p className="text-xs text-muted">用于登录已配对的设备，以及确认新设备加入。</p>
    {needsPassword && <TextInput label="当前账户密码" value={password} onChange={setPassword} inputProps={{ type: "password", autoComplete: "current-password" }} />}
    <ActionButton variant="quiet" className="justify-self-start" isDisabled={busy || !window.PublicKeyCredential} onPress={() => void enroll()}>添加账户通行密钥</ActionButton>
    {status && <p role="status" className="text-sm">{status}</p>}
  </section>;
}
