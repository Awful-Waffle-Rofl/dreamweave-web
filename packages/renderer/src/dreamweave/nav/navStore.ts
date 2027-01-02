/**
 * Nav-to client store (see navWire.ts). Pure: no clock, no DOM.
 *
 * Holds the one current route state, written by `take`: the trip watch's route (navWatch.ts, through navFeed.ts). Cleared
 * keeps the reason until the next route, Disabled flags the feature off, and clear() is the session end. `version` bumps on every change so a reader can cheaply tell
 * whether to rebuild what it draws.
 */
import type { NavStep } from './navWire.js';

export type NavState =
  | { readonly kind: 'none' }
  | { readonly kind: 'pending'; readonly indicator: number }
  | { readonly kind: 'route'; readonly indicator: number; readonly current: number; readonly steps: readonly NavStep[] }
  | { readonly kind: 'cleared'; readonly indicator: number; readonly reason: number }
  | { readonly kind: 'disabled' };

const NONE: NavState = { kind: 'none' };

export class NavStore {
  private held: NavState = NONE;
  private ver = 0;
  private listeners: Array<() => void> = [];

  /** The current state (a fresh object per change; never mutated). */
  get state(): NavState { return this.held; }

  /** Bumps on every change. */
  get version(): number { return this.ver; }

  /** False after a Disabled message until the next route message. */
  get enabled(): boolean { return this.held.kind !== 'disabled'; }

  /** Calls `fn` after every change (the moment `version` bumps). Returns the unsubscribe. */
  subscribe(fn: () => void): () => void {
    this.listeners.push(fn);
    return () => { this.listeners = this.listeners.filter((l) => l !== fn); };
  }

  /** The indicator (0-5) of the pending or active route, or null when there is none. */
  activeIndicator(): number | null {
    const s = this.held;
    return s.kind === 'pending' || s.kind === 'route' ? s.indicator : null;
  }

  /** Whether `indicator` is the pending or active route. */
  isActive(indicator: number): boolean {
    return this.activeIndicator() === indicator;
  }

  /** The step the player is on, or null when there is no route (or the index is out of range). */
  currentStep(): NavStep | null {
    const s = this.held;
    if (s.kind !== 'route') return null;
    return s.steps[s.current] ?? null;
  }

  private set(next: NavState): void {
    this.held = next;
    this.ver++;
    for (const l of this.listeners.slice()) l();
  }

  /** The trip watch's route state. No change (and no bump) when it says what is held already. */
  take(next: NavState): void {
    const was = this.held;
    if (next === was) return;
    if (next.kind === was.kind && (next.kind === 'none' || next.kind === 'disabled' || (next.kind === 'pending' && next.indicator === (was as typeof next).indicator))) return;
    this.set(next);
  }

  /** What is drawn from the held route changed while the state did not (the walk's next bend, navBends.ts): readers redraw. */
  touch(): void {
    this.set(this.held);
  }

  /** The session ended: drop everything. A no-op (no bump) when already empty. */
  clear(): void {
    if (this.held.kind === 'none') return;
    this.set(NONE);
  }
}
