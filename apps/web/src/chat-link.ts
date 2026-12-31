export const normalizeShortCode = (value: string) => value.trim().toUpperCase().replace(/[\s-]/g, "");

export function chatToken(hash: string): string | null {
  return /^#join=(?:[A-Za-z0-9_-]{43}|[0-9]{8})$/.test(hash) ? hash.slice(6) : null;
}

export function pastedChatToken(value: string, origin: string): string | null {
  const code = normalizeShortCode(value.normalize("NFKC"));
  if (/^[0-9]{8}$/.test(code)) return code;
  try {
    const url = new URL(value);
    return url.origin === origin ? chatToken(url.hash) : null;
  } catch { return null; }
}
