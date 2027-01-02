/**
 * DreamWeave Nav-to route feed, v1 wire (browser side, no UI).
 *
 * The contract is frozen in the ACE repo at Docs/WebClient/nav-route-v1.md:
 *  - C2S 0x44570014 NavRequest: an 8-byte body (version, op, indicator, requestId u16 at byte 6); op 3 (StartGuide, a kill
 *    task's route, indicator 6) has the guide id after it as a u16 length and UTF-8;
 *  - S2C 0x44570015 NavRoute: a 16-byte header (requestId u16 echoed at byte 14), then `count` length-prefixed step entries.
 * The parse function takes the payload only (the opcode already consumed); the build function includes the opcode.
 *
 * The inbound payload is untrusted: every failure is a typed result, never a throw. Pure: no DOM, no network, no clock.
 * u32 values are UNSIGNED everywhere (`>>> 0`).
 */

export const NAV_REQUEST = 0x44570014;
export const NAV_ROUTE = 0x44570015;
export const NAV_WIRE_VERSION = 1;

export enum NavStepKind { Walk = 0, Portal = 1, Talk = 2, Recall = 3, Gem = 4 }
export enum NavStepFlag { Locked = 1, Indoor = 2, NoWaypoint = 4, ToIndoor = 8 }
export enum NavClearReason {
  None = 0, Stopped = 1, Arrived = 2, TargetGone = 3, NoRoute = 4, OtherRealm = 5, NotHere = 6, GraphFailed = 7, Disabled = 8,
  /** The portal graph or a quest location is still loading: ask again. */
  NotReady = 9,
  /** Over the rate limit, or a plan is already running: ask again. */
  TooSoon = 10,
}
/** Cleared reasons the client's trip watch gives itself, never on the wire: high in the byte so a new server reason cannot collide soon. */
export const CLIENT_ROUTE_LOST = 200;
/** As above: the request and its resend both went unanswered. */
export const CLIENT_NO_ANSWER = 201;
export enum NavRouteKind { Snapshot = 0, Cleared = 1, Disabled = 2, Pending = 3 }
export enum NavOp { Subscribe = 0, Start = 1, Stop = 2, StartGuide = 3 }
/** The indicator of a StartGuide (a kill task's route) and of its answers. */
export const KILL_TASK_NAV_INDICATOR = 6;

/** A bend of the walk to a step's place: a full outdoor cell id and landblock-local metres. A bend has no height. */
export interface NavVia {
  readonly cell: number;
  readonly x: number;
  readonly y: number;
}

/** The one list of every step with a straight walk. */
export const NO_VIAS: readonly NavVia[] = Object.freeze([]);

export interface NavStep {
  kind: NavStepKind;
  /** NavStepFlag bits. */
  flags: number;
  /** Unsigned 32-bit full cell id where the step starts. */
  cell: number;
  /** Landblock-local metres. */
  x: number;
  y: number;
  z: number;
  realm: number;
  /** Walk legs: metres to walk; other steps 0 or the planner's leg length. */
  distance: number;
  /** Where the step lands; 0 for a walk. */
  toCell: number;
  toX: number;
  toY: number;
  toZ: number;
  label: string;
  /**
   * The bends of the walk to this step's place, in walking order, without either end: previous landing -> vias -> cell/x/y.
   * The parser always sets it (NO_VIAS for a straight walk); absent only in a step built by hand.
   */
  vias?: readonly NavVia[];
}

export interface NavRouteMsg {
  kind: 'snapshot' | 'cleared' | 'disabled' | 'pending';
  /** 0 to 5, or 6 as the answer to a StartGuide; 0 on Disabled. */
  indicator: number;
  serverNowUnix: number;
  /** Snapshot: index of the step the player is on; else 0. */
  current: number;
  /** Cleared: the NavClearReason; else 0. */
  reason: number;
  /** The request this answers, echoed; 0 from an older server, which does not. */
  requestId: number;
  /** Empty unless kind is 'snapshot'. */
  steps: NavStep[];
}

export type NavWireErrorReason = 'too_short' | 'version' | 'kind' | 'count' | 'truncated' | 'entry' | 'utf8';
export interface NavWireError { reason: NavWireErrorReason; detail: string }
export type NavRouteParse = { ok: true; msg: NavRouteMsg } | { ok: false; error: NavWireError };

const HEADER_BYTES = 16;
/** kind, flags, cell, xyz, realm, distance, toCell, toXyz, label length prefix. */
const MIN_ENTRY_BYTES = 1 + 1 + 4 + 12 + 2 + 4 + 4 + 12 + 2;
const MAX_STEPS = 16;
const MAX_INDICATOR = 5;
/** The longest guide id a StartGuide carries, in UTF-8 bytes. */
export const MAX_GUIDE_ID_BYTES = 48;
/** The most bends one step carries (the server's NavLine.MaxBends). */
export const MAX_VIAS = 64;
/** A via: cell u32, x f32, y f32. */
const VIA_BYTES = 12;
/** Outdoor (land) cells are 1 to 64 in the low word; 0x100 and up are indoor. */
const MAX_OUTDOOR_CELL = 0x40;
const KIND_NAMES: Record<number, NavRouteMsg['kind']> = { 0: 'snapshot', 1: 'cleared', 2: 'disabled', 3: 'pending' };

const bad = (reason: NavWireErrorReason, detail: string): { ok: false; error: NavWireError } => ({ ok: false, error: { reason, detail } });

/** Parses an S2C NavRoute body (the bytes after the opcode). Never throws. */
export function parseNavRoute(bytes: Uint8Array): NavRouteParse {
  try {
    return parse(bytes);
  } catch (e) {
    return bad('entry', `unexpected: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function parse(bytes: Uint8Array): NavRouteParse {
  if (!(bytes instanceof Uint8Array)) return bad('too_short', 'not a byte array');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The version is checked first whenever it is readable, so a future-version message shorter than the v1 header
  // still reports 'version' rather than 'too_short'.
  if (bytes.length >= 4) {
    const version = dv.getUint32(0, true);
    if (version !== NAV_WIRE_VERSION) return bad('version', `unsupported version ${version}`);
  }
  if (bytes.length < HEADER_BYTES) return bad('too_short', `header needs ${HEADER_BYTES} bytes`);
  const kind = KIND_NAMES[dv.getUint8(4)];
  if (kind === undefined) return bad('kind', `unknown kind ${dv.getUint8(4)}`);
  const indicator = dv.getUint8(5);
  if (indicator > MAX_INDICATOR && indicator !== KILL_TASK_NAV_INDICATOR) return bad('entry', `indicator ${indicator} is not 0 to ${MAX_INDICATOR} or ${KILL_TASK_NAV_INDICATOR}`);
  const count = dv.getUint16(6, true);
  const serverNowUnix = dv.getUint32(8, true);
  const current = dv.getUint8(12);
  const reason = dv.getUint8(13);
  const requestId = dv.getUint16(14, true);
  // Entries on a message that is not a Snapshot are ignored.
  if (kind !== 'snapshot') return { ok: true, msg: { kind, indicator, serverNowUnix, current: 0, reason, requestId, steps: [] } };
  if (count > MAX_STEPS) return bad('count', `count ${count} exceeds ${MAX_STEPS}`);

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const steps: NavStep[] = [];
  let pos = HEADER_BYTES;
  for (let i = 0; i < count; i++) {
    if (pos + 2 > bytes.length) return bad('truncated', `entry ${i}: missing length`);
    const len = dv.getUint16(pos, true);
    const start = pos + 2;
    const end = start + len;
    if (len < MIN_ENTRY_BYTES) return bad('entry', `entry ${i}: length ${len} below ${MIN_ENTRY_BYTES}`);
    if (end > bytes.length) return bad('truncated', `entry ${i}: needs ${len} bytes, ${bytes.length - start} remain`);
    const stepKind = dv.getUint8(start);
    if (stepKind > NavStepKind.Gem) return bad('entry', `entry ${i}: unknown step kind ${stepKind}`);
    const labelAt = start + 40;
    const labelLen = dv.getUint16(labelAt, true);
    if (labelAt + 2 + labelLen > end) return bad('entry', `entry ${i}: label exceeds entry`);
    let label: string;
    try {
      label = decoder.decode(bytes.subarray(labelAt + 2, labelAt + 2 + labelLen));
    } catch {
      return bad('utf8', `entry ${i}: invalid UTF-8`);
    }
    const vias = parseVias(dv, labelAt + 2 + labelLen, end);
    steps.push({
      kind: stepKind,
      flags: dv.getUint8(start + 1),
      cell: dv.getUint32(start + 2, true) >>> 0,
      x: dv.getFloat32(start + 6, true),
      y: dv.getFloat32(start + 10, true),
      z: dv.getFloat32(start + 14, true),
      realm: dv.getUint16(start + 18, true),
      distance: dv.getFloat32(start + 20, true),
      toCell: dv.getUint32(start + 24, true) >>> 0,
      toX: dv.getFloat32(start + 28, true),
      toY: dv.getFloat32(start + 32, true),
      toZ: dv.getFloat32(start + 36, true),
      label,
      vias,
    });
    pos = end; // skips any unknown trailing bytes inside the entry
  }
  return { ok: true, msg: { kind, indicator, serverNowUnix, current, reason, requestId, steps } };
}

/**
 * The optional block after the label, inside the entry: viaCount u8, then viaCount times cell u32, x f32, y f32. Anything off
 * (no block, a count of 0 or over MAX_VIAS, a block the entry cannot hold, a number that is not finite, a cell that is not outdoor)
 * means no vias for this step: never an error for the route. Bytes after the block are a later version's.
 */
function parseVias(dv: DataView, at: number, end: number): readonly NavVia[] {
  if (at >= end) return NO_VIAS;
  const count = dv.getUint8(at);
  if (count < 1 || count > MAX_VIAS || at + 1 + count * VIA_BYTES > end) return NO_VIAS;
  const vias: NavVia[] = [];
  for (let i = 0, pos = at + 1; i < count; i++, pos += VIA_BYTES) {
    const cell = dv.getUint32(pos, true) >>> 0;
    const x = dv.getFloat32(pos + 4, true);
    const y = dv.getFloat32(pos + 8, true);
    const low = cell & 0xffff;
    if (low < 1 || low > MAX_OUTDOOR_CELL || !Number.isFinite(x) || !Number.isFinite(y)) return NO_VIAS;
    vias.push({ cell, x, y });
  }
  return vias;
}

/** Whether a StartGuide can carry `guideId`: 1 to 48 bytes of UTF-8. */
export function isSendableGuideId(guideId: string): boolean {
  const n = new TextEncoder().encode(guideId).length;
  return n >= 1 && n <= MAX_GUIDE_ID_BYTES;
}

/** The full C2S NavRequest message: opcode, then version, op, indicator, requestId, and for a StartGuide the guide id. Subscribe sends indicator 0. */
export function buildNavRequestMessage(op: NavOp, indicator = 0, requestId = 0, guideId = ''): Uint8Array {
  const id = op === NavOp.StartGuide ? new TextEncoder().encode(guideId) : null;
  const b = new Uint8Array(12 + (id ? 2 + id.length : 0));
  const v = new DataView(b.buffer);
  v.setUint32(0, NAV_REQUEST, true);
  v.setUint32(4, NAV_WIRE_VERSION, true);
  v.setUint8(8, op);
  v.setUint8(9, op === NavOp.Subscribe ? 0 : indicator & 255);
  v.setUint16(10, requestId, true);
  if (id) {
    v.setUint16(12, id.length, true);
    b.set(id, 14);
  }
  return b;
}
