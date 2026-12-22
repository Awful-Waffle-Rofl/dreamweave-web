/**
 * DreamWeave fork, RynthLink: when the page links to the player's Rynth, with the setting on. Every decision is here;
 * the runtime, the setting's store, the socket and the clock are passed in.
 *
 * A link is opened at character select, once the character list has named the account, so HELLO goes out at once (the
 * bridge drops a socket without one). A failed or lost link is tried again while still at character select. Nothing is
 * tried in the world: Rynth must see the login.
 */
import { ChatMessageType, chatColorFor } from '@ac/shared';
import { RYNTH_COPY } from './copy.js';
import type { RynthRuntime } from './runtime.js';
import type { CloseReason, LinkState } from './session.js';
import type { LinkTransport } from './transport.js';

export const RYNTH_LINK_KEY = 'dw.rynthLink';
export const RETRY_MS = 5000;

export interface RynthLinkSetting {
  get(): boolean;
  set(on: boolean): void;
  /** Runs `fn` when another tab changes the setting. */
  watch(fn: () => void): void;
}

/** Where the `storage` event of another tab is heard. */
export interface StorageEvents {
  addEventListener(type: 'storage', listener: (e: { key: string | null }) => void): void;
}

function defaultStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** Off unless the store says '1'. Read once, then kept in memory, as the text mode's store is. */
export function createRynthSetting(
  storage?: Storage | null,
  events: StorageEvents | null = typeof window === 'undefined' ? null : window,
): RynthLinkSetting {
  const store = storage === undefined ? defaultStorage() : storage;
  const read = (): boolean => {
    try { return store?.getItem(RYNTH_LINK_KEY) === '1'; } catch { return false; /* unreadable: off */ }
  };
  let on = read();
  return {
    watch(fn) {
      events?.addEventListener('storage', (e) => {
        // A null key is the whole storage cleared.
        if (e.key !== null && e.key !== RYNTH_LINK_KEY) return;
        const next = read();
        if (next === on) return;
        on = next;
        fn();
      });
    },
    get: () => on,
    set(next) {
      on = next;
      try { store?.setItem(RYNTH_LINK_KEY, next ? '1' : '0'); } catch { /* storage blocked: this page only */ }
    },
  };
}

export type RynthStatusKind = 'off' | 'waiting' | 'connecting' | 'connected' | 'problem';
export interface RynthStatus { kind: RynthStatusKind; text: string }

/** Why there is no link. The words depend on where the player is. */
type Problem = 'notFound' | 'unexpected' | 'late' | 'lost';

export interface RynthConnector {
  readonly enabled: boolean;
  setEnabled(on: boolean): void;
  status(): RynthStatus;
  /** Returns the unsubscribe. */
  onChange(fn: () => void): () => void;
  /** Where the chat line goes. */
  bindChat(say: (line: string) => void): void;
  /** The chat log of this world entry has been built: a line due for it can be said. */
  chatLogBuilt(): void;
}

export interface RynthConnectorDeps {
  runtime: Pick<RynthRuntime, 'state' | 'late' | 'accountKnown' | 'open' | 'close' | 'observe'>;
  setting: RynthLinkSetting;
  /** Aborting `signal` gives up an attempt that is still opening. */
  openTransport(signal: AbortSignal): Promise<LinkTransport>;
  /** Runs `fn` after `ms` unless the returned function is called first. */
  schedule(fn: () => void, ms: number): () => void;
  log(line: string): void;
}

export function createRynthConnector(d: RynthConnectorDeps): RynthConnector {
  let inWorld = false;
  /** The attempt in flight; its result counts only while it is this one. */
  let attempting: AbortController | null = null;
  let cancelRetry: (() => void) | null = null;
  /** Why there is no link, while it matters. */
  let problem: Problem | null = null;
  let wasLinked = false;
  /** The chat line of this login has been said. */
  let told = false;
  /** The world was entered during a handshake: the line waits for its end. */
  let lineAfterHandshake = false;
  let say: ((line: string) => void) | null = null;
  let unsaid: string | null = null;
  /** The chat log of this entry exists. The one before it is still attached at PlayerCreate, and is thrown away. */
  let logBuilt = false;
  const listeners = new Set<() => void>();

  const problemText = (p: Problem): string => {
    if (p === 'notFound') return inWorld ? RYNTH_COPY.notFoundWorld : RYNTH_COPY.notFound;
    if (p === 'unexpected') return inWorld ? RYNTH_COPY.unexpectedWorld : RYNTH_COPY.unexpected;
    return p === 'late' ? RYNTH_COPY.late : RYNTH_COPY.lost;
  };

  const status = (): RynthStatus => {
    if (!d.setting.get()) return { kind: 'off', text: RYNTH_COPY.statusOff };
    if (d.runtime.state === 'linked') return { kind: 'connected', text: RYNTH_COPY.statusConnected };
    if (problem !== null) return { kind: 'problem', text: problemText(problem) };
    if (attempting || cancelRetry || d.runtime.state !== 'idle') return { kind: 'connecting', text: RYNTH_COPY.statusConnecting };
    return { kind: 'waiting', text: RYNTH_COPY.statusWaiting };
  };

  let shown = status().text;
  const publish = (): void => {
    const next = status().text;
    if (next === shown) return;
    shown = next;
    for (const fn of [...listeners]) {
      try { fn(); } catch (error) { d.log(`rynthlink: a status listener threw ${error instanceof Error ? error.name : typeof error}`); }
    }
  };

  const stopRetry = (): void => {
    cancelRetry?.();
    cancelRetry = null;
  };

  /** Closes the socket of an attempt in flight, now. */
  const giveUp = (): void => {
    const mine = attempting;
    attempting = null;
    mine?.abort();
  };

  const retryLater = (): void => {
    if (cancelRetry) return;
    cancelRetry = d.schedule(() => {
      cancelRetry = null;
      attempt();
      publish();
    }, RETRY_MS);
  };

  /** A link may be opened now: nothing else is linked or opening, and HELLO with the whole login would go out. */
  const wanted = (): boolean => d.setting.get() && d.runtime.state === 'idle' && !d.runtime.late && d.runtime.accountKnown;

  const attempt = (): void => {
    if (attempting || cancelRetry || !wanted()) return;
    const mine = new AbortController();
    attempting = mine;
    publish();
    d.openTransport(mine.signal).then(
      (transport) => {
        if (attempting !== mine) { transport.close(); return; }
        attempting = null;
        if (!wanted()) transport.close();
        else d.runtime.open(transport, ''); // the bridge adds the token
        publish();
      },
      () => {
        if (attempting !== mine) return;
        attempting = null;
        problem = 'notFound';
        retryLater();
        publish();
      },
    );
  };

  const notConnected = (): void => {
    lineAfterHandshake = false;
    if (told) return;
    told = true;
    const line = problem === 'unexpected' ? RYNTH_COPY.notConnectedUnexpected
      : problem === 'late' ? RYNTH_COPY.late : RYNTH_COPY.notConnected;
    unsaid = line;
    flush();
  };

  const flush = (): void => {
    const line = unsaid;
    if (line === null || !say || !logBuilt) return;
    unsaid = null;
    say(line);
  };

  const closed = (why: CloseReason): void => {
    const lost = wasLinked;
    wasLinked = false;
    // Our own close, or one after the game connection ended: nothing to report or to try at the login screen.
    if (!d.setting.get() || why === 'local' || !d.runtime.accountKnown) return;
    const unexpected = why === 'bad-ack' || why === 'protocol' || why === 'timeout';
    if (inWorld) {
      const late = why === 'late' || why === 'overflow';
      problem = lost ? 'lost' : unexpected ? 'unexpected' : late ? 'late' : 'notFound';
      if (lineAfterHandshake) notConnected();
      return;
    }
    if (why === 'account-changed' || why === 'late' || why === 'overflow') return;
    if (unexpected) problem = 'unexpected';
    else if (!lost) problem = 'notFound';
    retryLater();
  };

  d.runtime.observe({
    linkState(state: LinkState, why: CloseReason | null) {
      if (state === 'linked') {
        wasLinked = true;
        problem = null;
        lineAfterHandshake = false;
      } else if (state === 'idle' && why) {
        closed(why);
      }
      publish();
    },
    characterList() {
      inWorld = false;
      told = false;
      logBuilt = false;
      lineAfterHandshake = false;
      unsaid = null;
      if (d.runtime.state === 'idle' && !attempting && !cancelRetry) {
        problem = null;
        attempt();
      }
      publish();
    },
    worldEntered() {
      inWorld = true;
      stopRetry();
      giveUp();
      // `problem` stays: the row is only now on screen.
      if (d.setting.get() && d.runtime.state !== 'linked') {
        if (d.runtime.state === 'handshake') lineAfterHandshake = true;
        else notConnected();
      }
      publish();
    },
    sessionEnded() {
      inWorld = false;
      stopRetry();
      giveUp();
      problem = null;
      lineAfterHandshake = false;
      unsaid = null;
      publish();
    },
  });

  /** The setting is now `on`, changed here or in another tab. */
  const apply = (on: boolean): void => {
    stopRetry();
    problem = null;
    lineAfterHandshake = false;
    unsaid = null;
    if (on) attempt();
    else {
      giveUp();
      d.runtime.close();
    }
    publish();
  };
  d.setting.watch(() => apply(d.setting.get()));

  return {
    get enabled() { return d.setting.get(); },
    setEnabled(on) {
      d.setting.set(on);
      apply(on);
    },
    status,
    onChange(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    bindChat(next) {
      say = next;
      flush();
    },
    chatLogBuilt() {
      logBuilt = true;
      flush();
    },
  };
}

/** The connector's chat line on the client's own log (main.ts). */
export function bindRynthChat(connector: RynthConnector, ui: {
  onChatLogBuilt: (() => void) | null;
  addSystemMessage(text: string, color: string, type: number): void;
}): void {
  connector.bindChat((line) => ui.addSystemMessage(line, chatColorFor(ChatMessageType.System), ChatMessageType.System));
  ui.onChatLogBuilt = () => connector.chatLogBuilt();
}
