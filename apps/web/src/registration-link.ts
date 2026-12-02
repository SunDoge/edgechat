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
