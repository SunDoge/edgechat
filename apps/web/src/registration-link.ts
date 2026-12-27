const prefix = "#invite=";

export function isRegistrationInviteCode(value: unknown): value is string {
  return typeof value === "string" && /^ec_[A-Za-z0-9_-]{43}$/.test(value);
}

export function registrationInviteUrl(origin: string, code: string): string {
  return new URL(`/${prefix}${code}`, origin).href;
}

export function parseRegistrationInviteHash(hash: string): string | null {
  const code = hash.slice(prefix.length);
  return hash.startsWith(prefix) && isRegistrationInviteCode(code) ? code : null;
}

export function readRegistrationInvite(input: string, origin: string): string {
  const value = input.trim();
  if (isRegistrationInviteCode(value)) return value;
  let url: URL | undefined;
  try { url = new URL(value); } catch { /* Raw codes were checked above. */ }
  const code = url && parseRegistrationInviteHash(url.hash);
  if (url && code) {
    if (url.origin === origin) return code;
    throw new Error("此邀请属于另一个服务器，请打开原链接注册。");
  }
  throw new Error("请粘贴完整的邀请链接，或以 ec_ 开头的邀请码。");
}
