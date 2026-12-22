/**
 * Pure helpers of tools/rynthlink-live.ts: action payloads, server message reading, pose maths and step verdicts.
 * The frames themselves are encoded by tests/_harness/fakeRynth.ts.
 */

export type Verdict = 'PASS' | 'FAIL' | 'SKIPPED';
export interface StepResult { id: string; name: string; verdict: Verdict; evidence: Record<string, unknown> }

/** An action payload: `['u32', n]` and `['f32', n]` fields, little-endian. */
export function payload(...fields: Array<['u32' | 'f32', number]>): Uint8Array {
  const out = new Uint8Array(fields.length * 4);
  const view = new DataView(out.buffer);
  fields.forEach(([kind, value], i) => {
    if (kind === 'u32') view.setUint32(i * 4, value >>> 0, true);
    else view.setFloat32(i * 4, value, true);
  });
  return out;
}

export interface ServerMessage {
  opcode: number;
  /** The object a CreateObject, PlayerCreate or game event names. */
  guid: number | null;
  /** A game event's sequence and type. */
  sequence: number | null;
  event: number | null;
  /** UpdateHealth's object. */
  healthOf: number | null;
}

export const OP = { characterList: 0xf658, playerCreate: 0xf746, createObject: 0xf745, gameEvent: 0xf7b0 } as const;
export const EVENT_UPDATE_HEALTH = 0x01c0;

export function readServerMessage(b: Uint8Array): ServerMessage {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u32 = (o: number): number | null => (b.length >= o + 4 ? view.getUint32(o, true) : null);
  const opcode = u32(0) ?? 0;
  const event = opcode === OP.gameEvent ? u32(12) : null;
  return {
    opcode,
    guid: opcode === OP.createObject || opcode === OP.playerCreate || opcode === OP.gameEvent ? u32(4) : null,
    sequence: opcode === OP.gameEvent ? u32(8) : null,
    event,
    healthOf: event === EVENT_UPDATE_HEALTH ? u32(16) : null,
  };
}

/** Whether the ASCII `text` occurs anywhere in `bytes`. */
export function containsAscii(bytes: Uint8Array, text: string): boolean {
  outer: for (let i = 0; i + text.length <= bytes.length; i++) {
    for (let j = 0; j < text.length; j++) if (bytes[i + j] !== text.charCodeAt(j)) continue outer;
    return true;
  }
  return false;
}

export interface LoginOrder { list: number; playerCreate: number; playerObject: number; ok: boolean; sequenceBreaks: number; gameEvents: number }

/**
 * The login's order as received: the character list, then PlayerCreate, then the player's own CreateObject. The game
 * events carry the server's own sequence number, so a break in it shows a reorder or a loss of order.
 */
export function loginOrder(messages: readonly ServerMessage[]): LoginOrder {
  const list = messages.findIndex((m) => m.opcode === OP.characterList);
  const playerCreate = messages.findIndex((m) => m.opcode === OP.playerCreate);
  const me = playerCreate < 0 ? null : messages[playerCreate].guid;
  const playerObject = me === null ? -1 : messages.findIndex((m) => m.opcode === OP.createObject && m.guid === me);
  let last = -1;
  let sequenceBreaks = 0;
  let gameEvents = 0;
  for (const m of messages) {
    if (m.sequence === null) continue;
    gameEvents++;
    if (m.sequence <= last) sequenceBreaks++;
    last = m.sequence;
  }
  return { list, playerCreate, playerObject, gameEvents, sequenceBreaks, ok: list >= 0 && list < playerCreate && playerCreate < playerObject };
}

export interface PoseSample { t: number; cell: number; x: number; y: number; z: number; qw: number; qz: number; onGround: boolean }

/** Compass degrees (0 north, clockwise) of a POSE quaternion, which turns about Z counter-clockwise. */
export function compassOfPose(p: Pick<PoseSample, 'qw' | 'qz'>): number {
  const degrees = (-2 * Math.atan2(p.qz, p.qw) * 180) / Math.PI;
  return ((degrees % 360) + 360) % 360;
}

export function angleDiff(a: number, b: number): number {
  const d = (((a - b) % 360) + 360) % 360;
  return d > 180 ? 360 - d : d;
}

/** Metres on the ground between two poses; the landblock is the cell's top two bytes, 192 m each. */
export function groundDistance(a: Pick<PoseSample, 'cell' | 'x' | 'y'>, b: Pick<PoseSample, 'cell' | 'x' | 'y'>): number {
  const gx = (p: Pick<PoseSample, 'cell' | 'x'>): number => ((p.cell >>> 24) & 0xff) * 192 + p.x;
  const gy = (p: Pick<PoseSample, 'cell' | 'y'>): number => ((p.cell >>> 16) & 0xff) * 192 + p.y;
  return Math.hypot(gx(b) - gx(a), gy(b) - gy(a));
}

export const round = (n: number, places = 2): number => Math.round(n * 10 ** places) / 10 ** places;

export interface ResultSeen { id: number; status: number; code: number }

/** Exactly one ACTION_RESULT for `id`, with the wanted status. */
export function oneResult(results: readonly ResultSeen[], id: number, status: number): { ok: boolean; count: number; status: number | null; code: number | null } {
  const mine = results.filter((r) => r.id === id);
  return { ok: mine.length === 1 && mine[0].status === status, count: mine.length, status: mine[0]?.status ?? null, code: mine[0]?.code ?? null };
}

export const verdictOf = (ok: boolean): Verdict => (ok ? 'PASS' : 'FAIL');

/** 0 nothing failed, 1 a failed step, 2 a rig fault. */
export function exitCode(steps: readonly Pick<StepResult, 'verdict'>[], rigFault: boolean): 0 | 1 | 2 {
  if (steps.some((s) => s.verdict === 'FAIL')) return 1;
  return rigFault ? 2 : 0;
}

/** One frame of the stream the WebSocket transport reads: u32 length (type and body), u8 type, body. */
export function streamFrame(type: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + body.length);
  new DataView(out.buffer).setUint32(0, body.length + 1, true);
  out[4] = type;
  out.set(body, 5);
  return out;
}

/** The type and body of a message that is one whole frame, or null. */
export function readWholeFrame(message: Uint8Array): { type: number; body: Uint8Array } | null {
  if (message.length < 5) return null;
  const length = new DataView(message.buffer, message.byteOffset, 4).getUint32(0, true);
  return length === message.length - 4 ? { type: message[4], body: new Uint8Array(message.subarray(5)) } : null;
}

/** `bytes` cut at odd places: inside the length, between type and body, then the rest. */
export function oddChunks(bytes: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let at = 0;
  for (const size of [1, 2, 3, 5, 7]) {
    if (at >= bytes.length) return out;
    out.push(bytes.subarray(at, at + size));
    at += size;
  }
  if (at < bytes.length) out.push(bytes.subarray(at));
  return out;
}
