/**
 * A fake WebGL2 occlusion-query surface for the doorway query manager (packages/renderer/src/dreamweave/world/doorwayQuery.ts).
 *
 * It models what the manager has to survive, as a real context behaves:
 *  - a result stays unavailable until the test finishes it (`finishAll`), as a GPU's does;
 *  - ONE occlusion query is active at a time across ANY_SAMPLES_PASSED and ANY_SAMPLES_PASSED_CONSERVATIVE (GLES 3.0: beginning either while
 *    the other is active is INVALID_OPERATION): a begin that fails records a GL error and does NOT throw, and the query does not become current;
 *  - `getQuery(target, CURRENT_QUERY)` returns the active query of THAT target only;
 *  - `foreignActive` puts another tool's query (the census's ANY_SAMPLES_PASSED) in the slot;
 *  - `hideForeign` makes `getQuery` blind to it (a driver that does not report the other target's query), so only the post-begin check can tell.
 */
import type { QueryGL } from '../../packages/renderer/src/dreamweave/world/doorwayQuery.js';

export class FakeQueryGL implements QueryGL {
  readonly ANY_SAMPLES_PASSED_CONSERVATIVE = 0x8d6a;
  readonly ANY_SAMPLES_PASSED = 0x8c2f;
  readonly QUERY_RESULT_AVAILABLE = 0x8867;
  readonly QUERY_RESULT = 0x8866;
  readonly CURRENT_QUERY = 0x8865;
  private next = 1;
  private active: { q: object; target: number } | null = null;
  readonly made: Array<{ id: number; available: boolean; result: number }> = [];
  readonly deleted: unknown[] = [];
  begins = 0;
  /** GL errors raised (a begin with the slot taken, an end with nothing active on the target). */
  errors = 0;
  /** Another tool's query is active on this target (0 = none). */
  foreignActive = 0;
  hideForeign = false;
  createQuery(): unknown { const q = { id: this.next++, available: false, result: 0 }; this.made.push(q); return q; }
  deleteQuery(q: unknown): void { this.deleted.push(q); }
  beginQuery(target: number, q: unknown): void {
    if (this.active || this.foreignActive) { this.errors++; return; }
    const x = q as { available: boolean; result: number };
    x.available = false; x.result = 0; // a reused query starts over, as a real one does
    this.active = { q: q as object, target }; this.begins++;
  }
  endQuery(target: number): void {
    if (this.active && this.active.target === target) this.active = null;
    else this.errors++;
  }
  getQuery(target: number): unknown {
    if (this.active && this.active.target === target) return this.active.q;
    if (this.foreignActive === target && !this.hideForeign) return { foreign: true };
    return null;
  }
  getQueryParameter(q: unknown, pname: number): unknown {
    const x = q as { available: boolean; result: number };
    return pname === this.QUERY_RESULT_AVAILABLE ? x.available : x.result;
  }
  /** Finish every query made so far with `result`. */
  finishAll(result: number): void { for (const q of this.made) if (!q.available) { q.available = true; q.result = result; } }
  /** Queries that are begun and not ended. */
  get openQueries(): number { return this.active ? 1 : 0; }
}
