import { pastedChatToken } from "./chat-link";
import { lazy, Suspense, useEffect, useState, type FormEvent } from "react";
import { IconShieldLock } from "@tabler/icons-react";
import { ToggleButton, ToggleButtonGroup } from "react-aria-components";
import type { WebCryptoMessagingCore } from "@edgechat/messaging-core";
import { ApiError, type ApiClient } from "@edgechat/sync";
import { loadIdentity } from "@edgechat/client-storage/vault";
import { listLocalProfiles, activateLocalProfile, bindLocalProfile, type LocalProfile } from "@edgechat/client-storage/local-profiles";
import { loginPairedDevice, authenticate, continueDeviceSession, normalizeAccountIdentifier, validateAuthDraft, type AuthMode, type AuthResult } from "./auth-model";
import { ActionButton, TextInput } from "./ui";
import { parseRegistrationInviteHash, readRegistrationInvite } from "./registration-link";
const DevicePairing = lazy(() => import("./DevicePairing").then(({ DevicePairing }) => ({ default: DevicePairing })));

type Props = {
  profileId: string;
  api: ApiClient;
  core: WebCryptoMessagingCore;
  onReady: (result: AuthResult) => Promise<void>;
  onChatInvite?: (token: string) => void;
  loginFirst?: boolean;
  onSwitchAccount?: () => Promise<void>;
};

export function AuthScreen({ profileId, api, core, onReady, onSwitchAccount, onChatInvite, loginFirst }: Props) {
  const [profiles, setProfiles] = useState<LocalProfile[]>([]);
  useEffect(() => { void listLocalProfiles().then(items => setProfiles(items.filter(item => item.user_id))).catch(() => {}); }, []);
  async function passkeyLogin(profile: LocalProfile) {
    if (!profile.user_id || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await loginPairedDevice(profile.profile_id, profile.user_id, api, core);
      if (profile.profile_id === profileId) await onReady(result);
      else {
        result.mls.destroy();
        await bindLocalProfile(profile.profile_id, { ...result.session, access_token: result.token });
        await activateLocalProfile(profile.profile_id);
        location.reload();
      }
    } catch { setError("通行密钥登录未完成。请使用此账户绑定的通行密钥。"); }
    finally { setBusy(false); }
  }
  const [pairing, setPairing] = useState(false);
  const [mode, setMode] = useState<AuthMode>(loginFirst ? "login" : "register");
  const [displayName, setDisplayName] = useState("");
  const [inviteCode, setInviteCode] = useState(() => parseRegistrationInviteHash(location.hash) ?? "");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [deviceAvailable, setDeviceAvailable] = useState(false);
  const [error, setError] = useState("");
  const [registrationMode, setRegistrationMode] = useState<"open" | "invite" | "closed">("invite");

  useEffect(() => {
    let active = true;
    void loadIdentity(profileId).then((identity) => {
      if (active) setDeviceAvailable(Boolean(identity?.deviceCredential && identity.mlsState));
    });
    return () => { active = false; };
  }, [profileId]);

  useEffect(() => {
    let active = true;
    void api.registrationConfig().then((config) => { if (active) setRegistrationMode(config.mode); }).catch(() => undefined);
    return () => { active = false; };
  }, [api]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mode === "register" && registrationMode === "closed") { setError("这个服务器暂未开放注册"); return; }
    let code = "";
    if (mode === "register" && registrationMode === "invite") {
      try { code = readRegistrationInvite(inviteCode, location.origin); }
      catch (cause) { setError((cause as Error).message); return; }
    }
    const validationError = validateAuthDraft({ mode, registrationMode, displayName, inviteCode: code, username, password });
    if (validationError) { setError(validationError); return; }
    setBusy(true); setError("");
    try {
      await onReady(await authenticate({ mode, profileId, displayName, inviteCode: code, username, password, api, core }));
      if (mode === "register" && parseRegistrationInviteHash(location.hash)) {
        history.replaceState(history.state, "", location.pathname + location.search);
      }
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "invalid_invite") setError("邀请码无效、已过期或已用完。请向邀请人索取新链接。");
      else if (cause instanceof ApiError && cause.code === "registration_closed") setError("这个服务器暂未开放注册");
      else setError(cause instanceof Error ? cause.message : "无法登录，请稍后重试");
    } finally {
      setBusy(false);
    }
  }

  async function continueHere() {
    setBusy(true); setError("");
    try {
      await onReady(await continueDeviceSession({ profileId, api, core }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法恢复设备会话");
    } finally {
      setBusy(false);
    }
  }

  return <main className="auth-background isolate grid h-dvh place-items-center overflow-y-auto px-3 py-6 antialiased sm:px-6 sm:py-10">
    <section className="w-full max-w-sm rounded-3xl bg-white px-5 py-7 shadow-xl shadow-brand-strong/10 ring-1 ring-brand-strong/8 sm:px-8">
      <header className="mb-7 flex items-center gap-3"><img src="/icon.svg" alt="" width="44" height="44" /><span className="text-xl font-semibold tracking-tight text-ink">EdgeChat</span></header>
      {pairing ? <Suspense fallback={<p role="status">正在打开设备配对…</p>}><DevicePairing profileId={profileId} api={api} core={core} onReady={onReady} onBack={() => setPairing(false)} /></Suspense> : <>
      <ToggleButtonGroup selectionMode="single" selectedKeys={[mode]} onSelectionChange={(keys) => { const value = [...keys][0]; if (value === "register" || value === "login") { setMode(value); setError(""); } }} className="mb-8 grid grid-cols-2 rounded-lg bg-neutral-100 p-1" aria-label="账户操作">
        {(["register", "login"] as const).map((value) => <ToggleButton key={value} id={value} className="h-9 rounded-md text-sm font-medium text-muted outline-none selected:bg-white selected:text-ink selected:shadow-sm focus-visible:ring-2 focus-visible:ring-brand">{value === "register" ? "注册" : "登录"}</ToggleButton>)}
      </ToggleButtonGroup>
      <div className="mb-7"><h1 className="text-2xl font-semibold tracking-tight text-ink">{mode === "register" ? "创建账户" : "欢迎回来"}</h1><p className="mt-2 text-sm/6 text-muted">消息和密钥只在你的设备上解密。</p></div>
      {mode === "login" && window.PublicKeyCredential && profiles.map(profile => <ActionButton key={profile.profile_id} className="mb-2 w-full" isDisabled={busy} onPress={() => void passkeyLogin(profile)}>用通行密钥登录 · {profile.display_name}</ActionButton>)}
      {mode === "login" && deviceAvailable && <ActionButton isDisabled={busy} onPress={() => void continueHere()} className="mb-5 w-full">在这台设备继续</ActionButton>}
      <form className="grid gap-5" onSubmit={submit}>
        {mode === "register"
          ? <><TextInput label="显示名称" value={displayName} onChange={setDisplayName} isRequired autoFocus inputProps={{ id: "display-name", name: "display_name", maxLength: 80, autoComplete: "nickname" }} />{registrationMode !== "open" && <TextInput label="邀请链接或邀请码" value={inviteCode} onChange={value => { const token = pastedChatToken(value, location.origin);
            if (token && onChatInvite) { onChatInvite(token); return; }
            setInviteCode(value); setError(""); }} isRequired inputProps={{ id: "invite-code", name: "invite_code", autoCapitalize: "none", autoCorrect: "off", autoComplete: "off", spellCheck: false, placeholder: "粘贴朋友发来的链接或邀请码" }} />}{registrationMode === "closed" && <p className="text-sm/5 text-muted">已有账户仍然可以登录。</p>}</>
          : <><TextInput label="账户标识" value={username} onChange={(value) => setUsername(normalizeAccountIdentifier(value))} isRequired autoFocus inputProps={{ id: "username", name: "username", placeholder: "@alice:example.com", autoComplete: "username" }} /><TextInput label="登录密码" value={password} onChange={setPassword} isRequired inputProps={{ id: "password", name: "password", type: "password", minLength: 10, autoComplete: "current-password" }} /></>}
        {error && <div role="alert" className="rounded-lg bg-red-50 px-3 py-2.5 text-sm/5 text-red-700">{error}</div>}
        <ActionButton type="submit" isDisabled={busy || (mode === "register" ? registrationMode === "closed" || !displayName.trim() || (registrationMode === "invite" && !inviteCode.trim()) : !username || password.length < 10)}>{busy ? "请稍候…" : mode === "register" ? "创建账户" : "登录"}</ActionButton>
      </form>
      {onChatInvite && <ActionButton variant="quiet" className="mt-3 w-full bg-brand-soft" isDisabled={busy} onPress={() => onChatInvite("")}>输入对接码</ActionButton>}
      <ActionButton variant="quiet" className="mt-3 w-full" isDisabled={busy} onPress={() => setPairing(true)}>添加这台设备到已有账户</ActionButton>
      </>}
      {onSwitchAccount && <ActionButton variant="quiet" className="mt-3 w-full" isDisabled={busy} onPress={() => {
        setBusy(true);
        void onSwitchAccount().catch(() => { setError("无法切换账户，请重试"); setBusy(false); });
      }}>使用另一个账户</ActionButton>}
      <div className="mt-7 flex items-start gap-2 text-sm/5 text-muted"><IconShieldLock className="mt-0.5 size-4 shrink-0" /><p>本机数据库包含已解密消息，请保护好这台设备。</p></div>
    </section>
  </main>;
}
