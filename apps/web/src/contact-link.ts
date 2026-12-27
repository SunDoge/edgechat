import { isNamespacedUserId, type UserId } from "@edgechat/protocol";

export function contactLink(origin: string, address: string): string {
  return new URL("/#contact=" + encodeURIComponent(address), origin).href;
}

export function parseContactHash(hash: string): UserId | null {
  if (!hash.startsWith("#contact=") || hash.length > 512) return null;
  const address = new URLSearchParams(hash.slice(1)).get("contact")?.toLowerCase();
  return address && isNamespacedUserId(address) ? address : null;
}

export function contactAddress(input: string, domain: string, origin: string): UserId | null {
  const value = input.trim();
  if (/^https?:/i.test(value)) {
    try {
      const url = new URL(value);
      return url.origin === origin ? parseContactHash(url.hash) : null;
    } catch { return null; }
  }
  const local = value.toLowerCase().replace(/^@/, "");
  const address = local.includes(":") ? "@" + local : `@${local}:${domain}`;
  return isNamespacedUserId(address) ? address : null;
}
