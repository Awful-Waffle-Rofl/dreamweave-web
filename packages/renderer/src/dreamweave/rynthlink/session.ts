/**
 * One RynthLink connection's life: HELLO, HELLO_ACK, the server messages kept until Rynth can have them,
 * and the reasons the link closes. The clock, the other end and every effect are passed in.
 *
 * Rynth builds its picture of the world from the server messages since the character list. They are kept
 * until the character enters the world, linked or not, so a link opened at character select gets them.
 * Once they are gone (world entry, or past the cap) a new link is `late` and refused until the next list.
 *
 * The account of a link is read from the character list itself, before that message goes anywhere, so
 * nothing of another account's session reaches a link that said HELLO for this one. So from the end of a
 * game connection until its next character list, whose account is unknown, nothing is sent on a link.
 */
import { parseCharacterList } from '@ac/network';
import { FRAME, type ActionOutcome, type Pose, type RynthFrame } from './contracts.js';
import {
  decodeRynthFrame, encodeActionResult, encodeCommand, encodeHello, encodeOwnAction, encodePose, encodeSelection, encodeServerTime,
} from './frames.js';
import type { LinkTransport } from './transport.js';

export type LinkState = 'idle' | 'waiting' | 'handshake' | 'linked';
export type CloseReason = 'late' | 'overflow' | 'timeout' | 'bad-ack' | 'protocol' | 'account-changed' | 'backpressure' | 'remote' | 'local';
export interface LinkSessionDeps {
  now(): number;                                   // ms
  client: string;
  capabilities: readonly string[];
  /** The account a CharacterList (opcode first) names, or null when it cannot be read. */
  accountOf(bytes: Uint8Array): string | null;
  onFrame(f: RynthFrame): void;                    // linked only; never helloAck or unknown
  onState(s: LinkState, why: CloseReason | null): void;
  log(line: string): void;
}

/** Kept for the next link, from the last CharacterList until the world is entered. */
const KEPT_MAX_BYTES = 256 * 1024;
/** Held from open() to HELLO_ACK. */
const ACCEPT_MAX_BYTES = 4 * 1024 * 1024;
const ACCEPT_MAX_MESSAGES = 8000;
const ACCEPT_TIMEOUT_MS = 15_000;
/** Well above ACCEPT_MAX_BYTES, so sending everything held cannot trip it. */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const CHARACTER_LIST = 0xf658;
const SERVER_NAME = 0xf7e1;

/**
 * The only words Rynth may claim from the chat box: what rynth-host and its plugins use. A line starting with one goes
 * to Rynth and not to the server, so whatever else listens on the port must not be able to claim `@passwd` or `/tell`.
 * `/vt`, `/mt` and `/ub` are words of Rynth that shadow this client's own while linked; none of the list is a server
 * command or a chat command.
 */
export const COMMAND_PREFIXES: ReadonlySet<string> = new Set([
  '/ra', '/rynth', '/vt', '/mt', '/ub', '/rnav', '/rdef', '/ginv', '/lua', '/rn', '/ro', '/rsort', '/rv', '/rq',
]);

const opcodeOf = (b: Uint8Array): number | null =>
  b.length >= 4 ? new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true) : null;

/** `LinkSessionDeps.accountOf` for the real client, through the client's own CharacterList parser. */
export function accountFromCharacterList(bytes: Uint8Array): string | null {
  try {
    // The parser takes the payload, after the opcode.
    return parseCharacterList(bytes.subarray(4)).accountName || null;
  } catch {
    return null;
  }
}

export class LinkSession {
  private current: LinkState = 'idle';
  private transport: LinkTransport | null = null;
  private token = '';
  private openedAt = 0;
  private account: string | null = null;
  private prefixes: readonly string[] = [];
  private tracked = false;
  /** What the current link is still owed: held until it may be sent, then sent in order. */
  private held: Uint8Array[] = [];
  private heldBytes = 0;
  /** Set while `held` is being sent: new messages queue behind it. */
  private flushing = false;
  /** What a new link would be given, or null when that can no longer be complete. */
  private kept: Uint8Array[] | null = [];
  private keptBytes = 0;
  /** Sent once per game connection, so a new record started by a repeat CharacterList lacks it. */
  private serverName: Uint8Array | null = null;
  /** From sessionEnded() to the next CharacterList: whose messages these are is not known. */
  private awaitingList = false;
  private latestTime: { ticks: number; atMs: number } | null = null;
  private warnedNoAccount = false;

  constructor(private readonly deps: LinkSessionDeps) {}

  get state(): LinkState { return this.current; }
  get commandPrefixes(): readonly string[] { return this.prefixes; }
  get tracksResults(): boolean { return this.tracked; }
  /** A link opened now would be refused: the record a new link needs is gone. */
  get late(): boolean { return this.kept === null; }
  /** A link opened now would say HELLO at once. */
  get accountKnown(): boolean { return this.account !== null && !this.awaitingList; }

  open(transport: LinkTransport, token: string): void {
    this.close();
    // close() told onState, which opened a link of its own: that one stands.
    if (this.transport) {
      transport.close();
      return;
    }
    if (this.kept === null) {
      transport.close();
      this.deps.log('rynthlink: refused a link, connected too late');
      this.deps.onState('idle', 'late');
      return;
    }
    this.transport = transport;
    this.token = token;
    this.openedAt = this.deps.now();
    this.held = this.recordForNewLink(this.kept);
    this.heldBytes = this.held.reduce((sum, m) => sum + m.length, 0);
    transport.onFrame = (type, body) => { if (this.transport === transport) this.receive(type, body); };
    transport.onClose = () => { if (this.transport === transport) this.end('remote'); };
    if (this.account === null || this.awaitingList) this.enter('waiting');
    else this.hello(this.account);
  }

  close(): void {
    if (this.transport) this.end('local');
  }

  enteredWorld(): void {
    this.forget();
  }

  serverMessage(bytes: Uint8Array): void {
    const opcode = opcodeOf(bytes);
    const list = opcode === CHARACTER_LIST;
    // The list that ends a wait goes through drain(), which also sends a server time withheld meanwhile.
    const resumed = list && this.awaitingList;
    const refused = list && this.readAccount(bytes);
    if (opcode === SERVER_NAME) this.serverName = new Uint8Array(bytes);
    if (!list && this.kept === null && !this.transport) return;
    const copy = new Uint8Array(bytes);
    this.keep(copy, list);
    // Closed before the list is queued or sent. A link opened from onState gets it from `kept`.
    // A waiting link has said HELLO for no account yet, so it stays.
    if (refused && this.transport && this.current !== 'waiting') {
      this.end('account-changed');
      return;
    }
    if (!this.transport) return;
    if (this.current === 'linked' && !this.flushing && !this.awaitingList && !resumed && this.held.length === 0) {
      this.send(FRAME.serverMessage, copy);
      return;
    }
    this.held.push(copy);
    this.heldBytes += copy.length;
    if (!this.flushing && (this.heldBytes > ACCEPT_MAX_BYTES || this.held.length > ACCEPT_MAX_MESSAGES)) this.end('overflow');
    else if (this.current === 'waiting' && this.account !== null && !this.awaitingList) this.hello(this.account);
    else if (list && this.current === 'linked' && !this.flushing) this.drain();
  }

  /**
   * Takes the account a CharacterList names. True when a link that said HELLO before must not get this list:
   * it names another account, or it is the first of a game connection and cannot be read.
   */
  private readAccount(bytes: Uint8Array): boolean {
    const first = this.awaitingList;
    this.awaitingList = false;
    const name = this.deps.accountOf(bytes);
    if (name === null) {
      if (!this.warnedNoAccount) this.deps.log('rynthlink: a character list named no readable account');
      this.warnedNoAccount = true;
      if (first) this.account = null;
      return first;
    }
    const changed = this.account !== null && this.account.toLowerCase() !== name.toLowerCase();
    this.account = name;
    return changed;
  }

  /** The kept messages, with the server name after the list when the record holds none. */
  private recordForNewLink(kept: readonly Uint8Array[]): Uint8Array[] {
    const out = kept.slice();
    if (this.serverName && out.length > 0 && opcodeOf(out[0]) === CHARACTER_LIST && !out.some((m) => opcodeOf(m) === SERVER_NAME)) {
      out.splice(1, 0, this.serverName);
    }
    return out;
  }

  private keep(message: Uint8Array, list: boolean): void {
    if (list) {
      this.kept = [];
      this.keptBytes = 0;
    }
    if (this.kept === null) return;
    this.kept.push(message);
    this.keptBytes += message.length;
    if (this.keptBytes > KEPT_MAX_BYTES) this.forget();
  }

  /** No new link can be given a complete record until the next CharacterList. */
  private forget(): void {
    this.kept = null;
    this.keptBytes = 0;
  }

  serverTime(ticks: number): void {
    this.latestTime = { ticks, atMs: this.deps.now() };
    if (this.current === 'linked' && !this.awaitingList) this.send(FRAME.serverTime, encodeServerTime(ticks));
  }

  /** The game connection ended. The link, if any, stays. */
  sessionEnded(): void {
    this.clearHeld();
    this.kept = [];
    this.keptBytes = 0;
    this.serverName = null;
    this.latestTime = null;
    this.awaitingList = true;
  }

  command(line: string): boolean { return this.emit(FRAME.command, encodeCommand(line)); }
  pose(p: Pose): boolean { return this.emit(FRAME.pose, encodePose(p)); }
  selection(objectId: number): boolean { return this.emit(FRAME.selection, encodeSelection(objectId)); }
  ownAction(type: number, payload: Uint8Array): boolean { return this.emit(FRAME.ownAction, encodeOwnAction(type, payload)); }
  actionResult(id: number, o: ActionOutcome): boolean { return this.emit(FRAME.actionResult, encodeActionResult(id, o)); }
  /**
   * A frame of Rynth's windows: their size, or the player's input in them. Also after the game connection has ended: it
   * says nothing of any account, and the windows are taken down then.
   */
  ui(type: number, body: Uint8Array): boolean { return this.current === 'linked' && this.send(type, body); }

  tick(): void {
    if (this.current !== 'waiting' && this.current !== 'handshake') return;
    if (this.timedOut()) this.end('timeout');
  }

  private timedOut(): boolean { return this.deps.now() - this.openedAt > ACCEPT_TIMEOUT_MS; }

  private emit(type: number, body: Uint8Array): boolean {
    return this.current === 'linked' && !this.awaitingList && this.send(type, body);
  }

  /** False when the frame's link is gone: closed here, or by the transport during send(). */
  private send(type: number, body: Uint8Array): boolean {
    const t = this.transport;
    if (!t) return false;
    const sent = t.send(type, body);
    if (this.transport !== t) return false;
    const over = t.bufferedBytes > MAX_BUFFERED_BYTES;
    if (sent && !over) return true;
    // A refusal with nothing piled up is a connection that dropped.
    this.end(over ? 'backpressure' : 'remote');
    return false;
  }

  private hello(account: string): void {
    const { client, capabilities } = this.deps;
    const t = this.transport;
    this.current = 'handshake';
    const sent = this.send(FRAME.hello, encodeHello({ token: this.token, client, account, capabilities }));
    // The HELLO_ACK can arrive inside send(), and the link is then already further on.
    if (sent && this.transport === t && this.state === 'handshake') this.enter('handshake');
  }

  private receive(type: number, body: Uint8Array): void {
    if (this.current === 'waiting') return;
    // Only one is read: a second is dropped before its JSON is parsed.
    if (this.current === 'linked' && type === FRAME.helloAck) return;
    const f = decodeRynthFrame(type, body);
    if (this.current === 'linked') {
      if (f.kind !== 'helloAck' && f.kind !== 'unknown') this.deps.onFrame(f);
      return;
    }
    if (f.kind === 'malformed' && f.type === FRAME.helloAck) this.end('bad-ack');
    else if (f.kind !== 'helloAck') return;
    else if (this.timedOut()) this.end('timeout');
    else if (f.protocol !== 1) this.end('protocol');
    else this.accept(f.commandPrefixes, f.features);
  }

  private accept(prefixes: string[], features: string[]): void {
    const t = this.transport;
    const asked = new Set(prefixes.map((p) => p.toLowerCase()));
    this.prefixes = [...asked].filter((p) => COMMAND_PREFIXES.has(p));
    if (this.prefixes.length < asked.size) this.deps.log(`rynthlink: ignored ${asked.size - this.prefixes.length} command prefixes that are not Rynth's`);
    this.tracked = features.includes('action_results');
    this.flushing = true;
    // What is held goes out even when onState throws: nothing else would send it.
    try { this.enter('linked'); } finally { if (this.transport === t) this.drain(); }
  }

  /** Sends what a linked link is owed: the latest server time, aged, then the held messages in order. */
  private drain(): void {
    const t = this.transport;
    this.flushing = !this.awaitingList;
    if (!this.flushing) return;
    if (this.latestTime !== null) {
      const { ticks, atMs } = this.latestTime;
      this.send(FRAME.serverTime, encodeServerTime(ticks + (this.deps.now() - atMs) / 1000));
    }
    for (let i = 0; i < this.held.length && this.transport === t; i++) this.send(FRAME.serverMessage, this.held[i]);
    if (this.transport !== t) return;
    this.flushing = false;
    this.clearHeld();
  }

  private enter(state: LinkState): void {
    this.current = state;
    this.deps.log(`rynthlink: ${state}`);
    this.deps.onState(state, null);
  }

  private end(why: CloseReason): void {
    const t = this.transport;
    if (!t) return;
    this.transport = null;
    this.current = 'idle';
    this.prefixes = [];
    this.tracked = false;
    this.flushing = false;
    this.clearHeld();
    t.onFrame = null;
    t.onClose = null;
    t.close();
    this.deps.log(`rynthlink: closed (${why})`);
    this.deps.onState('idle', why);
  }

  private clearHeld(): void {
    this.held = [];
    this.heldBytes = 0;
  }
}
