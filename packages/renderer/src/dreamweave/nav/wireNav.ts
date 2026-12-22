/**
 * Nav-to session wiring: builds the store and feed, connects the feed to the pin and quest tracker feeds, and returns the one
 * object main.ts calls at its hook points (LoginComplete, every connection event, the server's teleport, session teardown).
 * Later readers (panel, beam, radar, map) read `store` and send requests through `feed`. Kept out of main.ts so it can be
 * tested without the app.
 */
import { NavFeed, type NavFeedDeps } from './navFeed.js';
import { NavStore } from './navStore.js';
import type { WatchPin, WatchPos } from './navWatch.js';
import { PinFlag, type PinEntry } from '../pins/pinWire.js';
import type { TrackerPin } from '../quests/questTracker.js';

export interface WireNavDeps {
  /** Sends one whole game message (opcode included). */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
  /** Writes where the player is into `out`; false while the player is not in the world (portal space, a teleport in flight). */
  sample: (out: WatchPos) => boolean;
  /** The player pins (PinStore): where an indicator 1-5 trip goes. `version` 0: no snapshot yet. */
  pins: { readonly version: number; entries(): readonly PinEntry[]; subscribe(fn: () => void): () => void };
  /** The quest tracker (QuestTrackerStore): where an indicator 0 trip goes, and when its steps changed. */
  tracker: { readonly tracker: { readonly pin: TrackerPin | null } | null; subscribe(fn: () => void): () => void };
  /** Shows a line in chat. */
  say?: (text: string) => void;
  /** Test seams, see NavFeedDeps. */
  now?: NavFeedDeps['now'];
  after?: NavFeedDeps['after'];
  every?: NavFeedDeps['every'];
}

export interface NavSession {
  readonly store: NavStore;
  readonly feed: NavFeed;
  /** Subscribes (once per session). */
  onLoginComplete(): void;
  /** Every connection event, in session order. */
  onConnectionEvent(e: { type: string; data?: unknown }): void;
  /** The server teleported the player: the message's own full cell id and landblock-local point. */
  onTeleport(cell: number, x: number, y: number, z: number): void;
  /** The session ended: clear the store and re-arm the subscribe. */
  teardown(): void;
}

export function wireNav(deps: WireNavDeps): NavSession {
  const store = new NavStore();
  const pinFor = (indicator: number): WatchPin | null | undefined => {
    if (indicator === 0) {
      const t = deps.tracker.tracker;
      if (!t) return undefined;
      const p = t.pin;
      return p && p.cellId !== 0 ? { cell: p.cellId >>> 0, x: p.x, y: p.y, z: p.z, otherRealm: p.otherRealm } : null;
    }
    if (deps.pins.version === 0) return undefined;
    const p = deps.pins.entries().find((e) => e.slot === indicator);
    return p ? { cell: p.cellId >>> 0, x: p.x, y: p.y, z: p.z, otherRealm: (p.flags & PinFlag.OtherRealm) !== 0 } : null;
  };
  const feed = new NavFeed({ store, send: deps.send, log: deps.log, sample: deps.sample, pinFor, say: deps.say, now: deps.now, after: deps.after, every: deps.every });
  deps.pins.subscribe(() => { feed.pinsChanged(); });
  // The tracker store also changes for logs and stamps: only a new tracker message counts.
  let tracked = deps.tracker.tracker;
  deps.tracker.subscribe(() => {
    if (deps.tracker.tracker === tracked) return;
    tracked = deps.tracker.tracker;
    if (!tracked) return; // the session ended: nothing to judge
    feed.pinsChanged();
    feed.trackerChanged();
  });
  return {
    store,
    feed,
    onLoginComplete: () => { feed.subscribeNav(); },
    onConnectionEvent: (e) => { feed.onConnectionEvent(e); },
    onTeleport: (cell, x, y, z) => { feed.landing(cell, x, y, z); },
    teardown: () => { feed.reset(); },
  };
}
