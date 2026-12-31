import { useEffect, useState } from "react";
import { Dialog, Heading, Modal, ModalOverlay } from "react-aria-components";
import { IconX } from "@tabler/icons-react";
import { renderSVG } from "uqr";
import type { ChatInvite, ChatInviteInfo, ChatInvitePreview, ChatInviteRef } from "@edgechat/protocol";
import { ApiError, type ApiClient } from "@edgechat/sync";
import { CopyButton } from "./CopyButton";
import { ShortCode } from "./ShortCode";
import { ActionButton, TextInput } from "./ui";

type Props = {
  api: ApiClient;
  mode: "create" | "join";
  token: string;
  userId?: string;
  onClose(): void;
  onLogin(): void;
  onToken(token: string): void;
  onAccept(invite: ChatInviteRef, name: string): Promise<void>;
};

function failure(error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === "invite_passkey_missing") return "请先在设置的「创建邀请」中授权管理员通行密钥。";
    if (error.code === "chat_invite_unavailable") return "邀请无效、已过期或已被领取，请向对方索取新邀请。";
    if (error.code === "mls_key_package_exhausted") return "对方的加密密钥包已用完。请让对方打开应用后再试。";
    if (error.status === 429) return "操作频繁，请稍后再试。";
    if (error.status === 403) return "当前账户无法完成此操作。";
  }
  return "未能完成操作，请稍后重试。";
}

function ShareInvite({ invite }: { invite: ChatInvite }) {
  const url = location.origin + "/#join=" + invite.token;
  const [expired, setExpired] = useState(Date.now() >= invite.code_expires_at);
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), invite.code_expires_at - Date.now());
    return () => clearTimeout(timer);
  }, [invite]);
  const code = invite.code.slice(0, 4) + " " + invite.code.slice(4);
  return <div className="grid justify-items-center gap-2 text-center">
    <p className="text-sm text-muted">{invite.allow_registration ? "可注册新账户" : "仅限已有账户"} · 仅一人可领取</p>
    <img className="size-44" alt="聊天邀请二维码" src={"data:image/svg+xml," + encodeURIComponent(renderSVG(url, { ecc: "M", border: 4, pixelSize: 5 }))} />
    {expired ? <p className="text-sm text-muted">对接码已过期</p> : <>
      <strong className="select-all font-mono text-2xl tracking-widest">{code}</strong>
      <CopyButton value={invite.code} label="复制对接码" />
    </>}
    <p className="text-xs text-muted">对接码 10 分钟有效，链接和二维码 24 小时有效</p>
    <p className="select-all break-all text-left text-xs text-muted">{url}</p>
    <div className="flex gap-2"><CopyButton value={url} label="复制聊天链接" />
      {typeof navigator.share === "function" && <ActionButton onPress={() => void navigator.share({ url }).catch(() => {})}>分享邀请</ActionButton>}
    </div>
  </div>;
}

export default function ChatInvitation({ api, mode, token, userId, onClose, onLogin, onToken, onAccept }: Props) {
  const create = mode === "create";
  const [issued, setIssued] = useState<ChatInvite>();
  const [list, setList] = useState<ChatInviteInfo[]>([]);
  const [preview, setPreview] = useState<ChatInvitePreview>();
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    if (create) void api.chatInvites().then(data => { if (live) setList(data.invites); }).catch(() => {});
    else if (token) {
      setError("");
      void api.previewChatInvite(token).then(data => { if (live) setPreview(data); })
        .catch(e => { if (live) setError(failure(e)); });
    }
    return () => { live = false; };
  }, [api, create, token, retry]);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError("");
    try { await action(); } catch (e) { setError(failure(e)); } finally { setBusy(false); }
  }
  async function issue(signup: boolean) {
    const response = signup ? await (await import("./account-passkeys")).assertWithPasskey(await api.chatInviteOptions()) : undefined;
    const invite = await api.createChatInvite(response);
    setIssued(invite);
    setList(old => [invite, ...old]);
  }
  function revoke(id: string) {
    return run(async () => {
      await api.revokeChatInvite(id);
      setList(old => old.filter(item => item.invite_id !== id));
      if (issued?.invite_id === id) setIssued(undefined);
    });
  }
  const title = create ? "邀请朋友" : token ? "聊天邀请" : "输入对接码";
  const signup = !userId && preview?.allow_registration;
  return <ModalOverlay isOpen isDismissable={!busy} isKeyboardDismissDisabled={busy} onOpenChange={open => { if (!open) onClose(); }}
    className="fixed inset-0 z-50 grid place-items-end bg-black/35 sm:place-items-center sm:p-6">
    <Modal className="max-h-[92dvh] w-full min-w-0 overflow-y-auto rounded-t-2xl bg-white pb-[env(safe-area-inset-bottom)] shadow-xl sm:max-w-sm sm:rounded-2xl">
      <Dialog aria-label={title} className="text-ink outline-none">
        <header className="flex items-center justify-between border-b border-line px-5 py-2">
          <Heading slot="title" className="font-semibold">{title}</Heading>
          <ActionButton variant="icon" aria-label="关闭" isDisabled={busy} onPress={onClose}><IconX className="size-5" /></ActionButton>
        </header>
        <div className="grid gap-4 p-5">
          {create ? issued ? <>
            <ShareInvite invite={issued} />
            <ActionButton variant="quiet" isDisabled={busy} onPress={() => void revoke(issued.invite_id)}>撤销邀请</ActionButton>
          </> : <>
            <p className="text-sm/6 text-muted">朋友扫码、打开链接或输入对接码后，即可与你直接私聊。只发给你信任的人。</p>
            <ActionButton isDisabled={busy} onPress={() => void run(() => issue(true))}>允许注册并聊天 · 通行密钥</ActionButton>
            <ActionButton variant="quiet" className="bg-brand-soft" isDisabled={busy} onPress={() => void run(() => issue(false))}>仅邀请已有账户</ActionButton>
            {!!list.length && <details><summary className="cursor-pointer text-sm text-muted">待领取的邀请（{list.length}）</summary>
              {list.map(item => <div key={item.invite_id} className="flex items-center justify-between border-b border-line text-xs">
                <span>{item.allow_registration ? "可注册" : "已有账户"} · {new Date(item.expires_at).toLocaleString()} 到期</span>
                <ActionButton variant="quiet" isDisabled={busy} onPress={() => void revoke(item.invite_id)}>撤销</ActionButton>
              </div>)}</details>}
          </> : !token ? <>
            <label htmlFor="chat-code" className="text-sm text-muted">输入 8 位数字，或粘贴对接码或聊天链接</label>
            <ShortCode id="chat-code" code={code} busy={busy} onChange={setCode} onChatToken={onToken} />
            <p className="text-xs text-muted">输满后自动显示邀请人，确认后才会开始聊天。</p>
          </> : preview ? <>
            <div className="grid justify-items-center gap-2">
              {preview.avatar_url && <img src={preview.avatar_url} className="size-16 rounded-full" alt="" />}
              <strong className="break-all text-lg">{preview.display_name}</strong>
              <p className="text-sm text-muted">{preview.creator_id === userId ? "这是你自己的邀请" : "邀请你开始端到端加密私聊"}</p>
            </div>
            {signup && <>
              <TextInput label="你的昵称" value={name} onChange={setName} inputProps={{ maxLength: 60, autoComplete: "nickname" }} />
              <p className="text-xs/5 text-muted">将为你创建账户，密钥保存在此设备。清理浏览器数据前请先配对其他设备。</p>
            </>}
            {(userId || signup) && userId !== preview.creator_id &&
              <ActionButton isDisabled={busy || (!!signup && !name.trim())} onPress={() => void run(() => onAccept({ token, invite_id: preview.invite_id }, name.trim()))}>
                {busy ? "正在连接…" : preview.claimed ? "继续聊天" : "开始聊天"}
              </ActionButton>}
            {!userId && <ActionButton variant="quiet" isDisabled={busy} onPress={onLogin}>{signup ? "使用已有账户" : "请先登录已有账户"}</ActionButton>}
          </> : error ? <>
            <ActionButton onPress={() => onToken("")}>重新输入对接码</ActionButton>
            <ActionButton variant="quiet" onPress={() => setRetry(n => n + 1)}>重试</ActionButton>
          </> : <p role="status">正在查看邀请…</p>}
          {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        </div>
      </Dialog>
    </Modal>
  </ModalOverlay>;
}
