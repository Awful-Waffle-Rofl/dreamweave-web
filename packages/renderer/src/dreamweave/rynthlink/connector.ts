/**
 * DreamWeave fork, RynthLink: when the page links to the player's Rynth, with the setting on. Every decision is here;
 * the runtime, the setting's store, the socket and the clock are passed in.
 *
 * A link is opened at character select, once the character list has named the account, so HELLO goes out at once (the
 * bridge drops a socket without one). A failed or lost link is tried again while still at character select. Nothing is
 * tried in the world: Rynth must see the login.
 */
import { RYNTH_COPY } from './copy.js';
import type { RynthRuntime } from './runtime.js';
import type { CloseReason, LinkState } from './session.js';
import type { LinkTransport } from './transport.js';

export const RYNTH_LINK_KEY = 'dw.rynthLink';
export const RETRY_MS = 5000;

export interface RynthLinkSetting {
  get(): boolean;
  set(on: boolean): void;
}

function defaultStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** Off unless the store says '1'. Read once, then kept in memory, as the text mode's store is. */
export function createRynthSetting(storage?: Storage | null): RynthLinkSetting {
  const store = storage === undefined ? defaultStorage() : storage;
  let on = false;
  try { on = store?.getItem(RYNTH_LINK_KEY) === '1'; } catch { /* unreadable: off */ }
  return {
    get: () => on,
    set(next) {
      on = next;
      try { store?.setItem(RYNTH_LINK_KEY, next ? '1' : '0'); } catch { /* storage blocked: this page only */ }
    },
  };
}

export type RynthStatusKind = 'off' | 'waiting' | 'connecting' | 'connected' | 'problem';
export interface RynthStatus { kind: RynthStatusKind; text: string }

export interface RynthConnector {
  readonly enabled: boolean;
  setEnabled(on: boolean): void;
  status(): RynthStatus;
  /** Returns the unsubscribe. */
  onChange(fn: () => void): () => void;
  /** Where the chat line goes, once there is a chat. A line due before then is said now. */
  bindChat(say: (line: string) => void): void;
}

export interface RynthConnectorDeps {
  runtime: Pick<RynthRuntime, 'state' | 'late' | 'accountKnown' | 'open' | 'close' | 'observe'>;
  setting: RynthLinkSetting;
  openTransport(): Promise<LinkTransport>;
  /** Runs `fn` after `ms` unless the returned function is called first. */
  schedule(fn: () => void, ms: number): () => void;
  log(line: string): void;
}

export function createRynthConnector(d: RynthConnectorDeps): RynthConnector {
  let inWorld = false;
  let attempting = false;
  let cancelRetry: (() => void) | null = null;
  /** Why there is no link, while it matters. */
  let problem: string | null = null;
  let wasLinked = false;
  /** The chat line of this login has been said. */
  let told = false;
  /** The world was entered during a handshake: the line waits for its end. */
  let lineAfterHandshake = false;
  let say: ((line: string) => void) | null = null;
  let unsaid: string | null = null;
  const listeners = new Set<() => void>();

  const status = (): RynthStatus => {
    if (!d.setting.get()) return { kind: 'off', text: RYNTH_COPY.statusOff };
    if (d.runtime.state === 'linked') return { kind: 'connected', text: RYNTH_COPY.statusConnected };
    if (problem !== null) return { kind: 'problem', text: problem };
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

  const retryLater = (): void => {
    if (inWorld || cancelRetry || !d.setting.get()) return;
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
    attempting = true;
    const startedInWorld = inWorld;
    publish();
    d.openTransport().then(
      (transport) => {
        attempting = false;
        if (!wanted() || (inWorld && !startedInWorld)) transport.close();
        else d.runtime.open(transport, ''); // the bridge adds the token
        publish();
      },
      () => {
        attempting = false;
        if (d.setting.get() && (startedInWorld || !inWorld)) {
          problem = RYNTH_COPY.notFound;
          retryLater();
        }
        publish();
      },
    );
  };

  const notConnected = (): void => {
    lineAfterHandshake = false;
    if (told) return;
    told = true;
    if (say) say(RYNTH_COPY.notConnected);
    else unsaid = RYNTH_COPY.notConnected;
  };

  const closed = (why: CloseReason): void => {
    const lost = wasLinked;
    wasLinked = false;
    // Our own close, an account change (its list follows, and opens the next one) or too late to try.
    if (!d.setting.get() || why === 'local') return;
    const unexpected = why === 'bad-ack' || why === 'protocol' || why === 'timeout';
    if (inWorld) {
      problem = lost ? RYNTH_COPY.lost : unexpected ? RYNTH_COPY.unexpected : RYNTH_COPY.notFound;
      if (lineAfterHandshake) notConnected();
      return;
    }
    if (why === 'account-changed' || why === 'late' || why === 'overflow') return;
    if (unexpected) problem = RYNTH_COPY.unexpected;
    else if (!lost) problem = RYNTH_COPY.notFound;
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
      problem = null;
      if (d.setting.get() && d.runtime.state !== 'linked') {
        if (d.runtime.state === 'handshake') lineAfterHandshake = true;
        else notConnected();
      }
      publish();
    },
    sessionEnded() {
      inWorld = false;
      stopRetry();
      problem = null;
      lineAfterHandshake = false;
      unsaid = null;
      publish();
    },
  });

  return {
    get enabled() { return d.setting.get(); },
    setEnabled(on) {
      d.setting.set(on);
      stopRetry();
      problem = null;
      lineAfterHandshake = false;
      unsaid = null;
      if (on) attempt();
      else d.runtime.close();
      publish();
    },
    status,
    onChange(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    bindChat(next) {
      say = next;
      const line = unsaid;
      unsaid = null;
      if (line !== null) next(line);
    },
  };
}
