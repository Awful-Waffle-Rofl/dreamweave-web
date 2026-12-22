/**
 * DreamWeave fork, RynthLink: the part that lives as long as the page. It owns the LinkSession and is the tap's sink, so it
 * hears the game connection from the first server message, at character select, before there is a world. The world
 * (controller.ts) is bound once it exists.
 *
 * Both places that make the game connection call `rynthConnection` (frontdoor/doorSession.ts and main.ts). With the switch
 * off it gives the connection back untouched and nothing is created.
 *
 * In the agent TEST build only, `window.__acRynth` lets a script outside the page play Rynth, at character select too.
 */
import type { NetConnection } from '@ac/network';
import { DW_AGENT_BUILD } from '../agentBuild.js';
import { rynthLinkAllowed } from '../edition.js';
import { ERR_TOO_BUSY, RESULT, type RynthTap } from './contracts.js';
import type { RynthLinkPort, RynthWorld } from './controller.js';
import { accountFromCharacterList, LinkSession, type LinkState } from './session.js';
import { rynthTap, tapConnection } from './tap.js';
import type { LinkTransport } from './transport.js';

export const CLIENT_NAME = 'DreamWeave Web';
export const CAPABILITIES: readonly string[] = ['move', 'jump', 'select', 'own_actions', 'action_results'];
/** How often a link being opened is checked against its time limit: there is no frame loop at the front door. */
export const TICK_MS = 1000;
const PLAYER_CREATE = 0xf746;

export interface RuntimeDeps {
  tap: Pick<RynthTap, 'attach' | 'asRynth'>;
  /** ms, the clock of the tap's `atMs`. */
  now(): number;
  /** Runs `fn` every `ms` until the returned function is called. */
  every(fn: () => void, ms: number): () => void;
  log(line: string): void;
}

export interface RynthRuntime {
  readonly state: LinkState;
  open(transport: LinkTransport, token: string): void;
  close(): void;
  /** With none bound, SEND_ACTION is answered busy and every other frame is dropped. */
  bindWorld(world: RynthWorld | null): void;
}

const isPlayerCreate = (b: Uint8Array): boolean =>
  b.length >= 4 && new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true) === PLAYER_CREATE;

export function createRynthRuntime(deps: RuntimeDeps): RynthRuntime {
  let world: RynthWorld | null = null;
  let stopTick: (() => void) | null = null;

  /** A fault in the world must not stop the session half way through a state change. */
  const toWorld = (call: (w: RynthWorld) => void): void => {
    if (!world) return;
    try { call(world); } catch (err) { deps.log(`rynthlink: the world threw: ${err instanceof Error ? err.name : typeof err}`); }
  };

  const session: LinkSession = new LinkSession({
    now: () => deps.now(),
    client: CLIENT_NAME,
    capabilities: CAPABILITIES,
    accountOf: accountFromCharacterList,
    log: (line) => deps.log(line),
    onFrame: (f) => {
      if (world) toWorld((w) => w.linkFrame(f));
      else if (f.kind === 'sendAction' && f.id !== null) session.actionResult(f.id, { status: RESULT.busy, code: ERR_TOO_BUSY });
    },
    onState: (state, why) => {
      if (state === 'waiting' || state === 'handshake') stopTick ??= deps.every(() => session.tick(), TICK_MS);
      else { stopTick?.(); stopTick = null; }
      toWorld((w) => w.linkState(state, why));
    },
  });

  const port: RynthLinkPort = {
    get state() { return session.state; },
    get commandPrefixes() { return session.commandPrefixes; },
    command: (line) => session.command(line),
    pose: (p) => session.pose(p),
    selection: (id) => session.selection(id),
    actionResult: (id, o) => session.actionResult(id, o),
    asRynth: (fn) => deps.tap.asRynth(fn),
  };

  deps.tap.attach({
    serverMessage: (bytes) => {
      session.serverMessage(bytes);
      if (isPlayerCreate(bytes)) session.enteredWorld();
    },
    serverTime: (ticks) => session.serverTime(ticks),
    ownAction: (type, payload) => { session.ownAction(type, payload); },
    sessionEnded: () => session.sessionEnded(),
  });

  return {
    get state() { return session.state; },
    open: (transport, token) => session.open(transport, token),
    close: () => session.close(),
    bindWorld: (next) => {
      if (next === world) return;
      toWorld((w) => w.attach(null));
      world = next;
      toWorld((w) => w.attach(port));
    },
  };
}

/** A script playing Rynth (the agent TEST build): frames cross as base64. */
export interface RynthTestPeer {
  token: string;
  /** What the client sends. */
  onFrame(type: number, base64: string): void;
  /** The client closed the link. */
  onClose?(): void;
}

export interface RynthTestLink {
  /** A frame from Rynth. */
  frame(type: number, base64: string): void;
  /** Rynth closes the link. */
  close(): void;
  state(): LinkState;
}

function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
}
const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** `connect` of the test surface: a LinkTransport over the script's calls, opened at once. */
export function rynthTestConnector(runtime: Pick<RynthRuntime, 'open' | 'state'>): (peer: RynthTestPeer) => RynthTestLink {
  return (peer) => {
    let closed = false;
    const transport: LinkTransport = {
      send: (type, body) => {
        if (closed) return false;
        try { peer.onFrame(type, toBase64(body)); } catch { return false; }
        return true;
      },
      close: () => {
        if (closed) return;
        closed = true;
        try { peer.onClose?.(); } catch { /* the script's own fault */ }
      },
      bufferedBytes: 0,
      onFrame: null,
      onClose: null,
    };
    runtime.open(transport, peer.token);
    return {
      frame: (type, base64) => { if (!closed) transport.onFrame?.(type, fromBase64(base64)); },
      close: () => { if (!closed) transport.onClose?.('closed'); },
      state: () => (closed ? 'idle' : runtime.state),
    };
  };
}

let page: RynthRuntime | null = null;

/** The page's one runtime; null while the switch is off or before a connection is made. */
export function rynthRuntime(): RynthRuntime | null { return page; }

/**
 * A game connection just made, before any other listener: tapped (tap.ts) with the page's runtime listening, or `c` itself
 * with the switch off. `build` is the switch's test seam.
 */
export function rynthConnection(c: NetConnection, build?: boolean): NetConnection {
  if (!rynthLinkAllowed(build)) return c;
  if (!page) {
    page = createRynthRuntime({
      tap: rynthTap,
      now: () => performance.now(),
      every: (fn, ms) => { const t = setInterval(fn, ms); return () => clearInterval(t); },
      log: (line) => console.log(`[AC] ${line}`),
    });
    // A player build folds this branch away (tools/check-built-assets.mjs checks the built output).
    if (DW_AGENT_BUILD) (globalThis as { __acRynth?: unknown }).__acRynth = rynthTestConnector(page);
  }
  return tapConnection(c, build);
}
