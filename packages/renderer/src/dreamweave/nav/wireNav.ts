/**
 * Nav-to session wiring: builds the store and feed and returns the one object main.ts calls at its hook points
 * (LoginComplete, every connection event, session teardown). Later tasks (panel, beam, radar, map) read `store` and send
 * requests through `feed`. Kept out of main.ts so it can be tested without the app.
 */
import { NavFeed } from './navFeed.js';
import { NavStore } from './navStore.js';

export interface WireNavDeps {
  /** Sends one whole game message (opcode included). */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
  /** Test seams, see NavFeedDeps. */
  now?: () => number;
  after?: (fn: () => void, ms: number) => () => void;
}

export interface NavSession {
  readonly store: NavStore;
  readonly feed: NavFeed;
  /** Subscribes (once per session). */
  onLoginComplete(): void;
  /** Every connection event, in session order. */
  onConnectionEvent(e: { type: string; data?: unknown }): void;
  /** The session ended: clear the store and re-arm the subscribe. */
  teardown(): void;
}

export function wireNav(deps: WireNavDeps): NavSession {
  const store = new NavStore();
  const feed = new NavFeed({ store, send: deps.send, log: deps.log, now: deps.now, after: deps.after });
  return {
    store,
    feed,
    onLoginComplete: () => { feed.subscribeNav(); },
    onConnectionEvent: (e) => { feed.onConnectionEvent(e); },
    teardown: () => { feed.reset(); },
  };
}
