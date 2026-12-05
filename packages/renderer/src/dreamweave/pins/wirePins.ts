/**
 * World pins session wiring: builds the store and feed and returns the one object main.ts calls at its hook points
 * (LoginComplete, every connection event, session teardown). Later tasks (beams, radar, panel) read `store` and send
 * requests through `feed`. Kept out of main.ts so it can be tested without the app.
 */
import { PinFeed } from './pinFeed.js';
import { PinStore } from './pinStore.js';

export interface WirePinsDeps {
  /** Sends one whole game message (opcode included). */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
}

export interface PinsSession {
  readonly store: PinStore;
  readonly feed: PinFeed;
  /** Subscribes (once per session). */
  onLoginComplete(): void;
  /** Every connection event, in session order. */
  onConnectionEvent(e: { type: string; data?: unknown }): void;
  /** The session ended: clear the store and re-arm the subscribe. */
  teardown(): void;
}

export function wirePins(deps: WirePinsDeps): PinsSession {
  const store = new PinStore();
  const feed = new PinFeed({ store, send: deps.send, log: deps.log });
  return {
    store,
    feed,
    onLoginComplete: () => { feed.subscribeOnce(); },
    onConnectionEvent: (e) => { feed.onConnectionEvent(e); },
    teardown: () => { feed.reset(); },
  };
}
