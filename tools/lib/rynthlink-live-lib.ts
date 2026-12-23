/**
 * Pure helpers of tools/rynthlink-live.ts: action payloads, server message reading, pose maths and step verdicts.
 * The frames themselves are encoded by tests/_harness/fakeRynth.ts.
 */

/** RECORDED: measured and written down, with no rule to judge it by yet. It fails nothing. */
export type Verdict = 'PASS' | 'FAIL' | 'SKIPPED' | 'RECORDED';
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
  /** UseDone's error: 0 is none, anything else is why the server did not do it. */
  useError: number | null;
}

export const OP = { characterList: 0xf658, playerCreate: 0xf746, createObject: 0xf745, gameEvent: 0xf7b0 } as const;
export const EVENT_UPDATE_HEALTH = 0x01c0;
export const EVENT_USE_DONE = 0x01c7;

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
    useError: event === EVENT_USE_DONE ? u32(16) : null,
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

/**
 * Step 10. Every query accepted, and the queried creature's health arrived once the first query had been sent, having
 * been silent before it. The selected one keeps its updates and stays selected.
 */
export function queryHealthVerdict(v: {
  queries: ReadonlyArray<{ ok: boolean }>; before: { selected: number; queried: number }; queriedSinceFirstQuery: number;
  selectedAfter: number; stillSelected: boolean;
}): Verdict {
  return verdictOf(v.queries.length > 0 && v.queries.every((q) => q.ok) && v.before.selected > 0 && v.before.queried === 0
    && v.queriedSinceFirstQuery > 0 && v.selectedAfter > 0 && v.stillSelected);
}

/**
 * Step 11. Rynth's SELECT took (the target moved to `picked`), its selection and attack left the item armed and sent
 * no use, and the player's own pick then spent it, which shows that it was armed.
 */
export function armedKeptVerdict(v: {
  cursor: { idle: string; armed: string; afterRynth: string }; picked: number; targetBefore: number; targetAfter: number;
  usesDuringRynth: number; attackAccepted: boolean; spentByPlayer: number;
}): Verdict {
  return verdictOf(v.cursor.armed !== v.cursor.idle && v.targetBefore !== v.picked && v.targetAfter === v.picked
    && v.cursor.afterRynth === v.cursor.armed && v.usesDuringRynth === 0 && v.attackAccepted && v.spentByPlayer > 0);
}

/** A cast counts only when the server's enchantment event shows it took: mana alone can move for other reasons. */
export function castVerdict(v: { knowsSpell: boolean; accepted: boolean; manaSpent: number; enchantmentEvents: number }): Verdict {
  if (!v.knowsSpell) return 'SKIPPED';
  return verdictOf(v.accepted && v.enchantmentEvents > 0);
}

/** The row's status and hint are readable on the dark panel: light grey, not faded by themselves or anything around them. */
export const ROW_TEXT = 'rgb(229, 229, 229) opacity 1';
export function rowTextVerdict(row: { status?: string; hint?: string; statusChars?: number; hintChars?: number }): Verdict {
  return verdictOf(row.status === ROW_TEXT && row.hint === ROW_TEXT && (row.statusChars ?? 0) > 0 && (row.hintChars ?? 0) > 0);
}

// -- step 12: the status strip icon ----------------------------------------------------------------------------------

type Light = string | null;

/** A look in the world: the page opened a connection and closed it again, and sent nothing on it. */
export function lookOnlyVerdict(v: { connections: number; messages: number; open: number }): Verdict {
  return verdictOf(v.connections >= 1 && v.messages === 0 && v.open === 0);
}
/** With the setting off the icon is dull and nothing reaches the bridge. */
export function iconOffVerdict(v: { light: Light; connections: number }): Verdict {
  return verdictOf(v.light === 'dull' && v.connections === 0);
}
/** Yellow asks first: No leaves the character in the world, Yes goes to character select, where the link is made. */
export function iconLogOutVerdict(v: { asked: boolean; stayedOnNo: boolean; atSelectOnYes: boolean; hellos: number; light: Light }): Verdict {
  return verdictOf(v.asked && v.stayedOnNo && v.atSelectOnYes && v.hellos >= 1 && v.light === 'connected');
}
/** Green asks first: Yes closes the link and leaves the setting off. */
export function iconDisconnectVerdict(v: { asked: boolean; open: number; light: Light; setting: string | null }): Verdict {
  return verdictOf(v.asked && v.open === 0 && v.light === 'dull' && v.setting !== '1');
}
/** With nothing on the port the icon stays dull and its hover text says Rynth was not found. */
export function iconNotFoundVerdict(v: { light: Light; hover: string | null }): Verdict {
  return verdictOf(v.light === 'dull' && /not found/.test(v.hover ?? ''));
}

/** Cleanup passes only when it ran to the end and left nothing. */
export function cleanupVerdict(result: { left: readonly unknown[] } | null): Verdict {
  return verdictOf(result !== null && result.left.length === 0);
}

/** The character stayed put and did not turn over samples that are all newer than the stop. */
export function stillAfterStop(samples: readonly PoseSample[]): { ok: boolean; samples: number; driftM: number; turnedDeg: number } {
  const first = samples[0];
  const driftM = Math.max(0, ...samples.map((p) => groundDistance(first, p)));
  const turnedDeg = Math.max(0, ...samples.map((p) => angleDiff(compassOfPose(first), compassOfPose(p))));
  return { ok: samples.length >= 2 && driftM < 0.1 && turnedDeg < 1, samples: samples.length, driftM, turnedDeg };
}

/**
 * The one object a create command made: a new one with the expected name. More than one is refused, since on a shared
 * server a second one may be somebody else's.
 */
export function pickCreated(fresh: ReadonlyArray<{ guid: number; name: string }>, name: string): { guid: number | null; candidates: number } {
  const mine = fresh.filter((o) => o.name === name);
  return { guid: mine.length === 1 ? mine[0].guid : null, candidates: mine.length };
}

/** A message with account and password values, and paths under a home folder, taken out. */
export const withoutSecrets = (text: string): string => text.replace(/\b(account|password)=[^&\s"'}]*/gi, '$1=...')
  .replace(/(?:\/home\/|\/Users\/|[A-Za-z]:\\Users\\)[^\s"':]+/g, '<path>');

export interface SignalHost {
  on(event: string, listener: () => void): unknown;
  removeAllListeners(event: string): unknown;
  exit(code: number): void;
}

/**
 * Takes SIGINT and SIGTERM over from whoever listens now (the session library closes the page on a signal, which would
 * leave nothing to clean up with): the first one runs `finish` and then exits 130. Later ones are ignored: the queue and
 * `timeout` signal the whole process group, so a second one arrives at once, and exiting on it would cut the cleanup
 * short. What ends a cleanup that hangs is the SIGKILL that follows the sender's grace.
 */
export function takeSignals(host: SignalHost, finish: () => Promise<unknown>): void {
  let taken = false;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    host.removeAllListeners(signal);
    host.on(signal, () => {
      if (taken) return;
      taken = true;
      void finish().catch(() => {}).then(() => host.exit(130));
    });
  }
}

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
