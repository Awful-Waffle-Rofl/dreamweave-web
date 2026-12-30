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
import { rynthLinkAllowed, rynthWindowsAllowed } from '../edition.js';
import { createRynthConnector, createRynthSetting, type RynthConnector } from './connector.js';
import { ERR_TOO_BUSY, RESULT, type RynthTap } from './contracts.js';
import type { RynthLinkPort, RynthWorld } from './controller.js';
import { createRynthRoute, type RynthRoute } from './route/rynthRoute.js';
import { accountFromCharacterList, LinkSession, type CloseReason, type LinkState } from './session.js';
import { rynthTap, tapConnection } from './tap.js';
import type { LinkTransport } from './transport.js';
import { openWebSocketTransport } from './webSocketTransport.js';
import { createRynthWindows, type RynthWindows } from './windows/rynthWindows.js';

export const CLIENT_NAME = 'DreamWeave Web';
export const CAPABILITIES: readonly string[] = ['move', 'jump', 'select', 'own_actions', 'action_results'];
/** Offered as well where Rynth's own windows are allowed (edition.ts rynthWindowsAllowed): the windows and its route. */
const WINDOWS_CAPABILITIES: readonly string[] = ['ui', 'draw3d'];
/** How often a link being opened is checked against its time limit: there is no frame loop at the front door. */
export const TICK_MS = 1000;
const PLAYER_CREATE = 0xf746;
const CHARACTER_LIST = 0xf658;
const SERVER_NAME = 0xf7e1;

export interface RuntimeDeps {
  tap: Pick<RynthTap, 'attach' | 'asRynth'>;
  /** ms, the clock of the tap's `atMs`. */
  now(): number;
  /** Runs `fn` every `ms` until the returned function is called. */
  every(fn: () => void, ms: number): () => void;
  log(line: string): void;
  /** Rynth's own windows; without them neither they nor its route are offered, and their frames are dropped. */
  windows?: Pick<RynthWindows, 'connected' | 'receive' | 'disconnected' | 'wanted' | 'viewWidth' | 'viewHeight'> | null;
}

/** Told what the session has just handled. */
export interface RynthObserver {
  linkState(state: LinkState, why: CloseReason | null): void;
  characterList(): void;
  worldEntered(): void;
  sessionEnded(): void;
}

export interface RynthRuntime {
  readonly state: LinkState;
  /** As LinkSession's. */
  readonly late: boolean;
  readonly accountKnown: boolean;
  /** Rynth's route in the world; null without the windows. */
  readonly route: RynthRoute | null;
  observe(observer: RynthObserver): void;
  open(transport: LinkTransport, token: string): void;
  close(): void;
  /** With none bound, SEND_ACTION is answered busy and every other frame is dropped. */
  bindWorld(world: RynthWorld | null): void;
}

const isMessage = (b: Uint8Array, opcode: number): boolean =>
  b.length >= 4 && new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true) === opcode;

export function createRynthRuntime(deps: RuntimeDeps): RynthRuntime {
  const windows = deps.windows ?? null;
  // One switch for both: the route is never live without the windows (owner).
  const route = windows ? createRynthRoute({ now: () => deps.now(), log: (line) => deps.log(line), windows }) : null;
  let world: RynthWorld | null = null;
  let stopTick: (() => void) | null = null;
  const observers: RynthObserver[] = [];

  /** An observer's fault is its own: the session goes on. */
  const tell = (call: (o: RynthObserver) => void): void => {
    for (const o of observers) {
      try { call(o); } catch (err) { deps.log(`rynthlink: an observer threw ${err instanceof Error ? err.name : typeof err}`); }
    }
  };

  /** A fault in the world must not stop the session half way through a state change. */
  const toWorld = (call: (w: RynthWorld) => void): void => {
    if (!world) return;
    try { call(world); } catch (err) { deps.log(`rynthlink: the world threw: ${err instanceof Error ? err.name : typeof err}`); }
  };

  /** Nor may one in the windows. */
  const toWindows = (call: (w: NonNullable<typeof windows>) => void): void => {
    if (!windows) return;
    try { call(windows); } catch (err) { deps.log(`rynthlink: the windows threw: ${err instanceof Error ? err.name : typeof err}`); }
  };

  /** Nor one in the route. */
  const toRoute = (call: (r: RynthRoute) => void): void => {
    if (!route) return;
    try { call(route); } catch (err) { deps.log(`rynthlink: the route threw: ${err instanceof Error ? err.name : typeof err}`); }
  };

  const session: LinkSession = new LinkSession({
    now: () => deps.now(),
    client: CLIENT_NAME,
    capabilities: windows ? [...CAPABILITIES, ...WINDOWS_CAPABILITIES] : CAPABILITIES,
    accountOf: accountFromCharacterList,
    log: (line) => deps.log(line),
    onFrame: (f) => {
      if (f.kind === 'ui') toWindows((w) => w.receive(f.type, f.body));
      else if (f.kind === 'draw3d') toRoute((r) => r.receive(f.body));
      else if (world) toWorld((w) => w.linkFrame(f));
      else if (f.kind === 'sendAction' && f.id !== null) session.actionResult(f.id, { status: RESULT.busy, code: ERR_TOO_BUSY });
    },
    onState: (state, why) => {
      if (state === 'waiting' || state === 'handshake') stopTick ??= deps.every(() => session.tick(), TICK_MS);
      else { stopTick?.(); stopTick = null; }
      if (state === 'linked') {
        const send = (type: number, body: Uint8Array): void => { session.ui(type, body); };
        toWindows((w) => w.connected(send));
        toRoute((r) => r.connected(send));
      } else if (state === 'idle') {
        toWindows((w) => w.disconnected());
        toRoute((r) => r.disconnected());
      }
      toWorld((w) => w.linkState(state, why));
      tell((o) => o.linkState(state, why));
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
    // Once the world is entered with no link, no link can be made until the next list: nothing is worth a copy. The list,
    // the server's name and PlayerCreate are what that is judged by.
    wants: (opcode) => opcode === CHARACTER_LIST || opcode === SERVER_NAME || opcode === PLAYER_CREATE
      || !session.late || session.state !== 'idle',
    serverMessage: (bytes) => {
      session.serverMessage(bytes);
      if (isMessage(bytes, CHARACTER_LIST)) tell((o) => o.characterList());
      if (isMessage(bytes, PLAYER_CREATE)) {
        session.enteredWorld();
        tell((o) => o.worldEntered());
      }
    },
    serverTime: (ticks) => session.serverTime(ticks),
    ownAction: (type, payload) => { session.ownAction(type, payload); },
    sessionEnded: () => {
      session.sessionEnded();
      tell((o) => o.sessionEnded());
    },
  });

  return {
    get state() { return session.state; },
    get late() { return session.late; },
    get accountKnown() { return session.accountKnown; },
    route,
    observe: (observer) => { observers.push(observer); },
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
let connector: RynthConnector | null = null;
let windows: RynthWindows | null = null;

/** The page's one runtime; null while the switch is off or before a connection is made. */
export function rynthRuntime(): RynthRuntime | null { return page; }

/** The page's one connector, made with the runtime. */
export function rynthConnector(): RynthConnector | null { return connector; }

/** Rynth's own windows, made with the runtime; null while their switch is off. */
export function rynthWindows(): RynthWindows | null { return windows; }

function pageStorage(): Storage | null {
  try { return localStorage; } catch { return null; }
}

/**
 * A game connection just made, before any other listener: tapped (tap.ts) with the page's runtime listening, or `c` itself
 * with the switch off. `build` is the switch's test seam.
 */
export function rynthConnection(c: NetConnection, build?: boolean): NetConnection {
  if (!rynthLinkAllowed(build)) return c;
  if (!page) {
    if (rynthWindowsAllowed()) {
      windows = createRynthWindows({
        doc: document,
        gameCanvas: () => document.getElementById('game-canvas'),
        storage: pageStorage(),
        now: () => performance.now(),
        nextFrame: (fn) => { requestAnimationFrame(fn); },
        log: (line) => console.warn(`[AC] ${line}`),
      });
    }
    page = createRynthRuntime({
      windows,
      tap: rynthTap,
      now: () => performance.now(),
      every: (fn, ms) => { const t = setInterval(fn, ms); return () => clearInterval(t); },
      log: (line) => console.log(`[AC] ${line}`),
    });
    connector = createRynthConnector({
      runtime: page,
      setting: createRynthSetting(),
      openTransport: (signal) => openWebSocketTransport({ signal, log: (line) => console.warn(`[AC] ${line}`) }),
      schedule: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
      log: (line) => console.log(`[AC] ${line}`),
    });
    // A player build folds this branch away (tools/check-built-assets.mjs checks the built output).
    // Beside the connector, what the page has made of Rynth's route: the live check reads it (tools/rynthlink-real.ts).
    if (DW_AGENT_BUILD) {
      const made = page;
      (globalThis as { __acRynth?: unknown }).__acRynth = Object.assign(rynthTestConnector(made), { route: () => made.route?.stats() ?? null });
    }
  }
  return tapConnection(c, build);
}
