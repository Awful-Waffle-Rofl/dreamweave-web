/**
 * Client-side store for the world pins feed (see pinWire.ts). Pure: no clock, no DOM.
 *
 * A snapshot replaces everything, Disabled clears and flags the feature off (the next snapshot turns it back on),
 * and clear() is the session end: nothing survives a disconnect. `version` bumps on every change so a reader can
 * cheaply tell whether to rebuild what it draws.
 */
import type { PinEntry, PinUpdateMsg } from './pinWire.js';

export class PinStore {
  private held: PinEntry[] = [];
  private on = true;
  private ver = 0;
  private listeners: Array<() => void> = [];

  /** False after a Disabled message: the server has the feature off for this character. */
  get enabled(): boolean { return this.on; }

  /** Bumps on every change. */
  get version(): number { return this.ver; }

  entries(): readonly PinEntry[] { return this.held; }

  /** Calls `fn` after every change (the moment `version` bumps). Returns the unsubscribe. */
  subscribe(fn: () => void): () => void {
    this.listeners.push(fn);
    return () => { this.listeners = this.listeners.filter((l) => l !== fn); };
  }

  private changed(): void {
    this.ver++;
    for (const l of this.listeners.slice()) l();
  }

  apply(msg: PinUpdateMsg): void {
    if (msg.kind === 'disabled') {
      this.held = [];
      this.on = false;
    } else {
      this.held = msg.entries.slice();
      this.on = true;
    }
    this.changed();
  }

  /** The session ended: drop everything and return to the enabled default. A no-op (no bump) when already empty. */
  clear(): void {
    if (this.held.length === 0 && this.on) return;
    this.held = [];
    this.on = true;
    this.changed();
  }
}
