/**
 * DreamWeave health store: guid -> health percent below full. Pure: no DOM, no clock.
 * Semantics follow the v1 contract (ACE Docs/WebClient/health-feed-v1.md):
 *  - Snapshot replaces everything and re-enables; Delta replaces each listed guid (100 deletes it);
 *    Disabled clears everything, and nothing is taken until the next Snapshot.
 *  - A guid with no entry is at full health only once a Snapshot arrived and while not Disabled (`ready`).
 */
import type { HealthUpdate } from './healthWire.js';

export class HealthStore {
  private readonly map = new Map<number, number>();
  private _ready = false;
  private _disabled = false;
  private _hurtVersion = 0;
  private visit: ((guid: number) => void) | null = null;
  /** Allocated once, so walking the entries allocates nothing. */
  private readonly relay = (_percent: number, guid: number): void => { this.visit!(guid); };

  get size(): number { return this.map.size; }
  get ready(): boolean { return this._ready; }
  get disabled(): boolean { return this._disabled; }
  /** Bumps when the SET of hurt guids or `ready` changes, never for a new value on a guid already held. */
  get hurtVersion(): number { return this._hurtVersion; }

  apply(msg: HealthUpdate): void {
    if (msg.kind === 'disabled') {
      this.clear();
      this._disabled = true;
      return;
    }
    if (msg.kind === 'snapshot') {
      this.map.clear();
      this._ready = true;
      this._disabled = false;
      this._hurtVersion++;
    } else if (this._disabled) {
      return;
    }
    for (const e of msg.entries) {
      const guid = e.guid >>> 0;
      if (e.percent >= 100) {
        if (this.map.delete(guid)) this._hurtVersion++;
        continue;
      }
      if (!this.map.has(guid)) this._hurtVersion++;
      this.map.set(guid, e.percent);
    }
  }

  /** The held percent (0 to 99), or undefined when there is no entry. */
  get(guid: number): number | undefined { return this.map.get(guid >>> 0); }

  forget(guid: number): void {
    if (this.map.delete(guid >>> 0)) this._hurtVersion++;
  }

  /** Back to "nothing known" (the session ended). */
  clear(): void {
    if (this.map.size > 0 || this._ready) this._hurtVersion++;
    this.map.clear();
    this._ready = false;
    this._disabled = false;
  }

  forEachGuid(visit: (guid: number) => void): void {
    this.visit = visit;
    this.map.forEach(this.relay);
    this.visit = null;
  }
}
