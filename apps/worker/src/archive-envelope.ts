import { HttpError, fromB64url, b64url } from "./http";
import { ARCHIVE_V3_HEADER_BYTES, ARCHIVE_KEY_ENVELOPE_MAX_BYTES } from "./limits";

export function validateArchiveV3Envelope(bytes: Uint8Array, totalBytes: number, startSeq: number, endSeq: number, uploaderDeviceId: string, activeDeviceIds: Set<string>): void {
  const invalid = () => { throw new HttpError(400, "Invalid archive segment v3 envelope", "invalid_segment_envelope"); };
  const exactBase64Url = (value: unknown, byteLength: number): value is string => {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
    const decoded = fromB64url(value);
    return decoded.length === byteLength && b64url(decoded) === value;
  };
  try {
    if (bytes.length < ARCHIVE_V3_HEADER_BYTES || bytes[0] !== 0x45 || bytes[1] !== 0x43 || bytes[2] !== 0x41 || bytes[3] !== 0x52 || bytes[4] !== 3 || bytes[5] !== 1) return invalid();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const envelopeOffset = view.getUint32(8); const envelopeLength = view.getUint32(12); const indexOffset = view.getUint32(16); const indexLength = view.getUint32(20);
    if (envelopeOffset !== ARCHIVE_V3_HEADER_BYTES || envelopeLength < 64 || envelopeLength > ARCHIVE_KEY_ENVELOPE_MAX_BYTES
      || indexOffset !== envelopeOffset + envelopeLength || indexLength < 32 || indexOffset + indexLength > totalBytes
      || view.getUint32(28) !== startSeq || view.getUint32(32) !== endSeq) return invalid();
    const manifest = JSON.parse(new TextDecoder().decode(bytes.subarray(envelopeOffset, indexOffset))) as Record<string, unknown>;
    const ephemeral = manifest.ephemeral_key as Partial<JsonWebKey> | undefined;
    const recipients = manifest.recipients;
    if (manifest.format !== "edgechat-archive-key" || manifest.version !== 1 || !exactBase64Url(manifest.salt, 16)
      || ephemeral?.kty !== "EC" || ephemeral.crv !== "P-256" || !exactBase64Url(ephemeral.x, 32) || !exactBase64Url(ephemeral.y, 32)
      || !Array.isArray(recipients) || recipients.length < 1 || recipients.length > 1_000) return invalid();
    const seen = new Set<string>();
    for (const value of recipients) {
      if (!value || typeof value !== "object") return invalid();
      const recipient = value as Record<string, unknown>;
      if (typeof recipient.device_id !== "string" || !activeDeviceIds.has(recipient.device_id) || seen.has(recipient.device_id)
        || !exactBase64Url(recipient.nonce, 12) || !exactBase64Url(recipient.ciphertext, 48)) return invalid();
      seen.add(recipient.device_id);
    }
    if (!seen.has(uploaderDeviceId)) return invalid();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    invalid();
  }
}

export async function archiveEnvelopePrefix(body: ReadableStream<Uint8Array>, totalBytes: number): Promise<{
  bytes: Uint8Array<ArrayBuffer>;
  body: ReadableStream<Uint8Array>;
}> {
  const reader = body.getReader(); const chunks: Uint8Array[] = []; let received = 0;
  const readThrough = async (target: number) => {
    while (received < target) {
      const next = await reader.read();
      if (next.done) throw new HttpError(400, "Archive segment is truncated", "invalid_segment_length");
      chunks.push(next.value); received += next.value.byteLength;
    }
  };
  try {
    await readThrough(ARCHIVE_V3_HEADER_BYTES);
    const header = new Uint8Array(ARCHIVE_V3_HEADER_BYTES); let offset = 0;
    for (const chunk of chunks) {
      const length = Math.min(chunk.byteLength, header.byteLength - offset);
      header.set(chunk.subarray(0, length), offset); offset += length;
      if (offset === header.byteLength) break;
    }
    const view = new DataView(header.buffer);
    const envelopeOffset = view.getUint32(8); const envelopeLength = view.getUint32(12);
    const prefixLength = envelopeOffset + envelopeLength;
    if (header[0] !== 0x45 || header[1] !== 0x43 || header[2] !== 0x41 || header[3] !== 0x52 || header[4] !== 3 || header[5] !== 1
      || envelopeOffset !== ARCHIVE_V3_HEADER_BYTES || envelopeLength < 64 || envelopeLength > ARCHIVE_KEY_ENVELOPE_MAX_BYTES
      || prefixLength > totalBytes) throw new HttpError(400, "Invalid archive segment v3 envelope", "invalid_segment_envelope");
    await readThrough(prefixLength);
    const bytes = new Uint8Array(prefixLength); offset = 0;
    for (const chunk of chunks) {
      const length = Math.min(chunk.byteLength, bytes.byteLength - offset);
      bytes.set(chunk.subarray(0, length), offset); offset += length;
      if (offset === bytes.byteLength) break;
    }
    let replayIndex = 0;
    return {
      bytes,
      body: new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (replayIndex < chunks.length) {
            const chunk = chunks[replayIndex]!; chunks[replayIndex] = new Uint8Array(0); replayIndex += 1;
            controller.enqueue(chunk); return;
          }
          const next = await reader.read();
          if (next.done) controller.close(); else controller.enqueue(next.value);
        },
        cancel(reason) { return reader.cancel(reason); },
      }),
    };
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
}
