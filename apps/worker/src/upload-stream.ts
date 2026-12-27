import { HttpError, fromB64url, b64url } from "./http";

export function requestContentSha256(request: Request, errorCode = "invalid_attachment_digest"): { bytes: Uint8Array<ArrayBuffer>; text: string } | null {
  const text = request.headers.get("x-content-sha256");
  if (text === null) return null;
  if (!/^[A-Za-z0-9_-]{43}$/.test(text)) throw new HttpError(400, "Invalid ciphertext SHA-256", errorCode);
  const bytes = fromB64url(text);
  if (bytes.byteLength !== 32 || b64url(bytes) !== text) throw new HttpError(400, "Invalid ciphertext SHA-256", errorCode);
  return { bytes, text };
}

export function exactLengthUploadStream(body: ReadableStream<Uint8Array>, expectedBytes: number): {
  body: ReadableStream<Uint8Array>;
  completed: Promise<void>;
} {
  const fixedLength = new FixedLengthStream(expectedBytes);
  return { body: fixedLength.readable, completed: body.pipeTo(fixedLength.writable) };
}

export function isFixedLengthMismatch(error: unknown): boolean {
  return error instanceof Error && error.message.includes("FixedLengthStream");
}
