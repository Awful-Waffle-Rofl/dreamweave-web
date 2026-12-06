/**
 * DreamWeave debuff store: guid -> debuff slots with a local expiry. Pure: no DOM, no clock (callers pass nowMs).
 * Semantics follow the v1 contract (ACE Docs/WebClient/debuff-feed-v1.md):
 *  - Snapshot replaces everything and re-enables; Delta replaces each listed guid (n=0 deletes it);
 *    Disabled clears everything and sets `disabled`.
 *  - remainingSeconds is seconds left at build time; the local expiry is nowMs + remaining * 1000.
 *    0 means already expired (not stored); -1, any other negative, or NaN means no expiry (Infinity).
 */
import type { DebuffUpdate } from './debuffWire.js';
import type { DebuffSlot } from './types.js';

const NONE: readonly DebuffSlot[] = Object.freeze([]);

export class DebuffStore {
  private readonly map = new Map<number, DebuffSlot[]>();
  private _disabled = false;
  private _version = 0;

  get size(): number { return this.map.size; }
  get disabled(): boolean { return this._disabled; }
  /** Bumps only when the held state really changed. */
  get version(): number { return this._version; }

  apply(msg: DebuffUpdate, nowMs: number): void {
    if (msg.kind === 'disabled') {
      const changed = this.map.size > 0 || !this._disabled;
      this.map.clear();
      this._disabled = true;
      if (changed) this._version++;
      return;
    }
    let changed = false;
    if (msg.kind === 'snapshot') {
      if (this.map.size > 0 || this._disabled) changed = true;
      this.map.clear();
      this._disabled = false;
    }
    for (const entry of msg.entries) {
      const guid = entry.guid >>> 0;
      const slots: DebuffSlot[] = [];
      for (const s of entry.spells) {
        const r = s.remainingSeconds;
        if (r === 0) continue; // already expired
        slots.push({ spellId: s.spellId, expiresAtMs: Number.isNaN(r) || r < 0 ? Infinity : nowMs + r * 1000 });
      }
      if (slots.length > 0) { this.map.set(guid, slots); changed = true; }
      else if (this.map.delete(guid)) changed = true;
    }
    if (changed) this._version++;
  }

  forget(guid: number): void {
    if (this.map.delete(guid >>> 0)) this._version++;
  }

  clear(): void {
    if (this.map.size === 0) return;
    this.map.clear();
    this._version++;
  }

  /** Drops expired slots and guids left empty. */
  prune(nowMs: number): void {
    let changed = false;
    for (const [guid, slots] of this.map) {
      let w = 0;
      for (let i = 0; i < slots.length; i++) if (slots[i].expiresAtMs > nowMs) slots[w++] = slots[i];
      if (w === slots.length) continue;
      changed = true;
      if (w === 0) this.map.delete(guid);
      else slots.length = w;
    }
    if (changed) this._version++;
  }

  /** The internal array, wire order = the creature's enchantment-registry order (usually oldest first, not guaranteed; the last listed is rightmost); not a copy. */
  entriesOf(guid: number): readonly DebuffSlot[] { return this.map.get(guid >>> 0) ?? NONE; }

  guids(): IterableIterator<number> { return this.map.keys(); }
}
