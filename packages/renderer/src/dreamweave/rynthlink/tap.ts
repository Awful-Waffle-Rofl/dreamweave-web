/**
 * DreamWeave fork, RynthLink: the page's one copy of its game connection (design
 * docs/superpowers/specs/2026-12-21-rynthlink-phase1-design.md, "Copying server messages", "The player's own actions", "When the
 * connection changes").
 *
 * `tapConnection` is called where a connection is made, before any other listener. It hands a TapSink every server message as the
 * bytes the server sent, the server's clock, the end of each session, and the game actions the player sends. Rynth's own actions
 * are sent inside `asRynth`, which keeps them out of that report.
 *
 * A hub, not one tap per connection: the front door can make a second connection in a page's life (a second sign-in) and hands
 * main.ts its connection wrapped in DoorConnection, while the tap sits on the inner one. The sink attaches once and follows the
 * newest connection: an older one is ignored from the newer one's first event.
 *
 * The website sign-in code is dropped HERE, so no later code can see it. Nothing is logged but a sink's own error.
 */
import { GameMessageOpcode, type ConnectionEvent, type GameMessage, type NetConnection } from '@ac/network';
import { rynthLinkAllowed } from '../edition.js';
import type { RynthTap, TapSink } from './contracts.js';

/** Never reported as the player's: movement (jump, move state, do and stop movement, autonomy, position), login complete and ping. */
const UNREPORTED_ACTIONS: ReadonlySet<number> = new Set([0xf61b, 0xf61c, 0xf61e, 0xf661, 0xf752, 0xf753, 0xf7c9, 0x00a1, 0x01e9]);
/** Talk, direct talk, tell, channel chat, emote, soul emote: the type is reported, never what the player wrote. */
const TEXTLESS_ACTIONS: ReadonlySet<number> = new Set([0x0015, 0x0032, 0x005d, 0x0147, 0x01df, 0x01e1]);
/** `@weblogin` answers with a single-use website sign-in code on a line that starts so (webpages/launchCode.ts). ASCII. */
const WEB_PREFIX = '[WEB] ';
/** Connection events that end the session; as the quest status feed. */
const SESSION_END_EVENTS: ReadonlySet<string> = new Set(['disconnected']);
/** u32 0xF7B1, u32 sequence, u32 action type, then the action's own body. */
const ACTION_HEADER_BYTES = 12;

export interface RynthHubDeps {
  /** The clock of `serverTime`'s atMs, ms (default performance.now). */
  now?: () => number;
  log?: (line: string) => void;
}

export interface RynthHub {
  readonly tap: RynthTap;
  /** `c` itself; with the RynthLink switch off, untouched. `build` is the switch's test seam. */
  connect(c: NetConnection, build?: boolean): NetConnection;
}

/**
 * A server chat line (String16L text, u32 type) that starts `[WEB] `, or one whose text cannot be read: neither is copied.
 */
function mustNotCopyChat(payload: Uint8Array): boolean {
  if (payload.length < 2) return true;
  const length = payload[0] | (payload[1] << 8);
  if (payload.length < 2 + length) return true;
  return length >= WEB_PREFIX.length && [...WEB_PREFIX].every((c, i) => payload[2 + i] === c.charCodeAt(0));
}

/** The message as the server sent it, opcode first (deserializeMessage's inverse); null when it must not be copied. */
function wireBytes(m: GameMessage): Uint8Array | null {
  if (m.opcode === GameMessageOpcode.ServerMessage && mustNotCopyChat(m.payload)) return null;
  const head = m.type === 'event' ? [m.opcode, m.objectGuid, m.sequence, m.eventType]
    : m.type === 'action' ? [m.opcode, m.sequence, m.actionType] : [m.opcode];
  const out = new Uint8Array(head.length * 4 + m.payload.length);
  const view = new DataView(out.buffer);
  head.forEach((word, i) => view.setUint32(i * 4, word, true));
  out.set(m.payload, head.length * 4);
  return out;
}

export function createRynthHub(deps: RynthHubDeps = {}): RynthHub {
  const now = deps.now ?? (() => performance.now());
  const log = deps.log ?? ((line: string) => console.warn(line));
  let sink: TapSink | null = null;
  const thrown = new Set<keyof TapSink>();
  const tapped = new WeakSet<NetConnection>();
  /** Connections are numbered as they are tapped, so a higher number is a newer connection. */
  let made = 0;
  /** The newest connection that has raised an event. */
  let current = 0;
  /** That connection has a session the sink has not been told the end of. */
  let open = false;
  /** The action types sent inside the running asRynth, or null outside one. */
  let rynthSent: number[] | null = null;

  const toSink = (kind: keyof TapSink, call: (s: TapSink) => void): void => {
    if (!sink) return;
    try { call(sink); } catch (err) {
      if (thrown.has(kind)) return;
      thrown.add(kind);
      log(`[AC:Rynth] the ${kind} sink threw: ${String(err)}`);
    }
  };

  const ended = (): void => {
    open = false;
    toSink('sessionEnded', (s) => s.sessionEnded());
  };

  const onEvent = (connection: number, e: ConnectionEvent): void => {
    if (connection < current) return;
    // A newer connection, or a new socket on this one (a connect() over a live session raises no 'disconnected').
    if (open && (connection > current || e.type === 'connected')) ended();
    current = connection;
    if (SESSION_END_EVENTS.has(e.type)) { ended(); return; }
    open = true;
    if (e.type === 'timeSync') {
      const ticks = e.data;
      if (typeof ticks === 'number') toSink('serverTime', (s) => s.serverTime(ticks, now()));
      return;
    }
    if (!sink || (e.type !== 'gameEvent' && e.type !== 'message')) return;
    const message = e.data as GameMessage;
    if (e.type === 'message' && message.type === 'event') return; // copied on its 'gameEvent'
    const bytes = wireBytes(message);
    if (bytes) toSink('serverMessage', (s) => s.serverMessage(bytes));
  };

  const onSent = (connection: number, bytes: Uint8Array): void => {
    if (bytes.length < ACTION_HEADER_BYTES) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== GameMessageOpcode.GameAction) return;
    const type = view.getUint32(8, true);
    if (rynthSent) { rynthSent.push(type); return; }
    if (connection < current || !sink || UNREPORTED_ACTIONS.has(type)) return;
    const payload = TEXTLESS_ACTIONS.has(type) ? new Uint8Array(0) : new Uint8Array(bytes.subarray(ACTION_HEADER_BYTES));
    toSink('ownAction', (s) => s.ownAction(type, payload));
  };

  return {
    tap: {
      attach: (s) => { sink = s; },
      detach: () => { sink = null; },
      asRynth: <T>(fn: () => T) => {
        const outer = rynthSent;
        const sent = outer ?? []; // one list for a nest, so the outer call sees what an inner one sent
        const start = sent.length;
        rynthSent = sent;
        try {
          const value = fn();
          return { value, sent: sent.slice(start) };
        } finally {
          rynthSent = outer;
        }
      },
    },
    connect: (c, build) => {
      if (!rynthLinkAllowed(build) || tapped.has(c)) return c;
      tapped.add(c);
      const connection = ++made;
      c.on((e) => onEvent(connection, e));
      const send = c.sendMessage;
      // Every sender goes through sendMessage, DoorConnection included. A send that threw reports nothing.
      c.sendMessage = (bytes, queue) => {
        send.call(c, bytes, queue);
        onSent(connection, bytes);
      };
      return c;
    },
  };
}

const page = createRynthHub();

/** The page's tap: what the RynthLink controller attaches to, before any connection exists. */
export const rynthTap: RynthTap = page.tap;

/** Tap a connection just made, before any other listener; `c` itself comes back. */
export function tapConnection(c: NetConnection, build?: boolean): NetConnection {
  return page.connect(c, build);
}
