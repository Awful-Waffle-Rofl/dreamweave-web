/**
 * DreamWeave UI layout (docks and window rects) wire, browser side. The request asks for version 2; the server's
 * reply names the version it speaks (an older server: 1) and saves carry that version.
 *  - C2S 0x4457000F UiLayoutRequest: u32 version;
 *  - S2C 0x44570010 UiLayoutUpdate: u32 version, u32 kind (0 Layout / 1 None), u32 byteLength, bytes;
 *  - C2S 0x44570011 UiLayoutSave: u32 version, u32 byteLength, bytes.
 * Little-endian, no padding. The JSON is 1..8192 UTF-8 bytes. Parse functions take the payload only (opcode consumed);
 * build functions include the opcode. The inbound payload is untrusted: parsing never throws.
 */
export const UI_LAYOUT_REQUEST = 0x4457000f;
export const UI_LAYOUT_UPDATE = 0x44570010;
export const UI_LAYOUT_SAVE = 0x44570011;
export const UI_LAYOUT_WIRE_VERSION = 2;
/** The version before window rects: what an older server answers, and what is saved to it. */
export const UI_LAYOUT_OLD_WIRE_VERSION = 1;
export const UI_LAYOUT_MAX_BYTES = 8192;

export type UiLayoutUpdate = { kind: 'layout'; json: string } | { kind: 'none' };

/** The full C2S UiLayoutRequest message: opcode, then u32 version. */
export function buildUiLayoutRequestMessage(): Uint8Array {
  const b = new Uint8Array(8);
  const v = new DataView(b.buffer);
  v.setUint32(0, UI_LAYOUT_REQUEST, true);
  v.setUint32(4, UI_LAYOUT_WIRE_VERSION, true);
  return b;
}

/** The full C2S UiLayoutSave message. Throws RangeError for an empty JSON or one over 8192 UTF-8 bytes. */
export function buildUiLayoutSaveMessage(json: string, version: number = UI_LAYOUT_OLD_WIRE_VERSION): Uint8Array {
  const body = new TextEncoder().encode(json);
  if (body.length < 1 || body.length > UI_LAYOUT_MAX_BYTES) {
    throw new RangeError(`ui layout json must be 1..${UI_LAYOUT_MAX_BYTES} UTF-8 bytes, got ${body.length}`);
  }
  const b = new Uint8Array(12 + body.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, UI_LAYOUT_SAVE, true);
  v.setUint32(4, version, true);
  v.setUint32(8, body.length, true);
  b.set(body, 12);
  return b;
}

/** Parses an S2C UiLayoutUpdate body (the bytes after the opcode). Never throws. */
export function parseUiLayoutUpdate(payload: Uint8Array): { ok: true; msg: UiLayoutUpdate; version: number } | { ok: false; reason: string } {
  try {
    if (!(payload instanceof Uint8Array)) return { ok: false, reason: 'not a byte array' };
    if (payload.length < 12) return { ok: false, reason: 'too_short' };
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const version = dv.getUint32(0, true);
    if (version !== UI_LAYOUT_WIRE_VERSION && version !== UI_LAYOUT_OLD_WIRE_VERSION) return { ok: false, reason: `version ${version}` };
    const kind = dv.getUint32(4, true);
    const len = dv.getUint32(8, true);
    if (kind === 1) return { ok: true, msg: { kind: 'none' }, version };
    if (kind !== 0) return { ok: false, reason: `kind ${kind}` };
    if (len < 1 || len > UI_LAYOUT_MAX_BYTES) return { ok: false, reason: `length ${len}` };
    if (12 + len > payload.length) return { ok: false, reason: 'truncated' };
    const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload.subarray(12, 12 + len));
    return { ok: true, msg: { kind: 'layout', json }, version };
  } catch (e) {
    return { ok: false, reason: `unexpected: ${e instanceof Error ? e.message : String(e)}` };
  }
}
