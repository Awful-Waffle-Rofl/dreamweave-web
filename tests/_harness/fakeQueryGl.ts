/** A WebGL2 occlusion-query surface for the hidden-doorway tests. Queries answer only after `finish`; reading RESULT before that is a stall the tests count. */
import type { QueryGL } from '../../packages/acgl2/src/draw/DoorwayQueries.js';

export const ANY = 0x8c2f, CONS = 0x8d6a;
const AVAIL = 0x9302, RESULT = 0x9301, CURRENT = 0x8867;

export interface FakeQuery { id: number; target: number | null; ended: boolean; ready: boolean; samples: number; deleted: boolean }

export class FakeQueryGL implements QueryGL {
  readonly ANY_SAMPLES_PASSED_CONSERVATIVE = CONS; readonly ANY_SAMPLES_PASSED = ANY;
  readonly QUERY_RESULT_AVAILABLE = AVAIL; readonly QUERY_RESULT = RESULT; readonly CURRENT_QUERY = CURRENT;
  readonly queries: FakeQuery[] = [];
  readonly current = new Map<number, FakeQuery | null>();
  availableReads = 0; resultReads = 0; resultReadsBeforeReady = 0; begins = 0; ends = 0;
  /** Another tool's query already open on a target (a begin on either target then sets a GL error and does not become current). */
  foreign: number | null = null;
  createQuery(): FakeQuery { const q = { id: this.queries.length, target: null, ended: false, ready: false, samples: 0, deleted: false }; this.queries.push(q); return q; }
  deleteQuery(q: unknown): void { (q as FakeQuery).deleted = true; }
  /** Called on every begin and end (the world test stamps them against the draw log). */
  onEvent: ((kind: 'begin' | 'end', q: FakeQuery) => void) | null = null;
  beginQuery(target: number, q: unknown): void {
    this.begins++;
    if (this.foreign !== null) return; // a GL error: not current
    const fq = q as FakeQuery; fq.target = target; fq.ended = false; fq.ready = false; this.current.set(target, fq); this.onEvent?.('begin', fq);
  }
  endQuery(target: number): void { const q = this.current.get(target); if (q) { q.ended = true; this.ends++; this.onEvent?.('end', q); } this.current.set(target, null); }
  getQuery(target: number, pname: number): unknown {
    if (pname !== CURRENT) return null;
    if (this.foreign === target || (this.foreign !== null && this.foreign !== target && (target === ANY || target === CONS))) return { foreign: true };
    return this.current.get(target) ?? null;
  }
  getQueryParameter(q: unknown, pname: number): unknown {
    const fq = q as FakeQuery;
    if (pname === AVAIL) { this.availableReads++; return fq.ended && fq.ready; }
    this.resultReads++; if (!(fq.ended && fq.ready)) this.resultReadsBeforeReady++;
    return fq.samples;
  }
  /** The GPU finished every ended query: it counted `samples`. */
  finish(samples: number): void { for (const q of this.queries) if (q.ended && !q.ready) { q.ready = true; q.samples = samples; } }
}

