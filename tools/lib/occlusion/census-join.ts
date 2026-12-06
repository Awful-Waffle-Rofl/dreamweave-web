/**
 * Occlusion spike: join the Node world's candidates with a live visibility-census record (tools/visibility-census.ts JSON) by object identity.
 *
 * Identity is the census record's own object key: subsystem, up to four names up the parent chain, cell id, object kind and the draw position
 * (the geometry's bounding-sphere centre through the world matrix, rounded to 0.1). The group start is not part of it: invisibility is judged per
 * OBJECT (review of PR #270, F2: zeroAlways counts draw slots, and an object drawn twice or in several groups can show a zero slot while visible).
 * An object counts as invisible only when none of its draws, in any pass of any recorded frame, had a sample, and at least one of them was queried and
 * answered zero. Three views are kept: the census's own removal set (analyzeCensus().removal, the official oracle: every draw in every pass zero in every frame,
 * in at least two frames), the same test without the two-frame rule over every pass (`all`), and over the main pass alone (`main`).
 */
import type { CensusRecord, RemovalObject } from '../visibility-census-lib.js';

export interface LiveObject {
  oi: number;
  key: string;
  /** Draws in every pass / in the main pass, by outcome (summed over the recorded frames). */
  all: Tally;
  main: Tally;
}
export interface Tally { draws: number; sampled: number; zero: number; unanswered: number; noDraw: number }
const tally = (): Tally => ({ draws: 0, sampled: 0, zero: 0, unanswered: 0, noDraw: 0 });

export function liveObjectKey(rec: CensusRecord, oi: number): string {
  const o = rec.objects[oi];
  return [rec.subsystems[o.s], o.p.join('<'), o.c, o.k, o.pos.join(',')].join('|');
}

export interface LiveIndex {
  byKey: Map<string, LiveObject[]>;
  /** How many members of the census's own removal set (analyzeCensus().removal.objects) carry each key. */
  removable: Map<string, number>;
  objects: LiveObject[];
  frames: number;
}

export const removalKey = (o: RemovalObject): string => [o.subsystem, o.path.split(' < ').join('<'), o.cell, o.kind, o.pos.join(',')].join('|');

/** `removal` is the census's object-level removal set (analysis.removal.objects): the only set a cull may be validated against (review of #270, F2). */
export function indexLive(rec: CensusRecord, removal: readonly RemovalObject[]): LiveIndex {
  const objs = new Map<number, LiveObject>();
  for (const d of rec.draws) {
    const [oi, , , pi, , , state, issued] = d;
    let lo = objs.get(oi);
    if (!lo) { lo = { oi, key: liveObjectKey(rec, oi), all: tally(), main: tally() }; objs.set(oi, lo); }
    const kind = rec.passes[pi]?.kind ?? 'other';
    for (const t of kind === 'main' ? [lo.all, lo.main] : [lo.all]) {
      t.draws++;
      if (state === -1 || state === -2) t.unanswered++;
      else if (issued === 0) t.noDraw++;
      else if (state === 1) t.sampled++;
      else t.zero++;
    }
  }
  const byKey = new Map<string, LiveObject[]>();
  for (const lo of objs.values()) { const l = byKey.get(lo.key); if (l) l.push(lo); else byKey.set(lo.key, [lo]); }
  const removable = new Map<string, number>();
  for (const o of removal) { const k = removalKey(o); removable.set(k, (removable.get(k) ?? 0) + 1); }
  return { byKey, removable, objects: [...objs.values()], frames: rec.frames };
}

/** invisible: no sample anywhere, nothing unanswered, at least one answered zero. visible: a sample. */
export function verdict(t: Tally): 'invisible' | 'visible' | 'unknown' {
  if (t.sampled > 0) return 'visible';
  if (t.unanswered === 0 && t.zero > 0) return 'invisible';
  return 'unknown';
}

export interface Join {
  /** Live objects matched (0: identity did not line up). */
  matched: number;
  /** Several live objects share the key: judged together, invisible only if every one is. */
  ambiguous: boolean;
  all: 'invisible' | 'visible' | 'unknown';
  main: 'invisible' | 'visible' | 'unknown';
  /** Every live object of the key is in the census's removal set. */
  removable: boolean;
}

export function joinKey(live: LiveIndex, key: string): Join {
  const list = live.byKey.get(key);
  if (!list || list.length === 0) return { matched: 0, ambiguous: false, all: 'unknown', main: 'unknown', removable: false };
  const merge = (pick: (o: LiveObject) => Tally): 'invisible' | 'visible' | 'unknown' => {
    const vs = list.map((o) => verdict(pick(o)));
    if (vs.includes('visible')) return 'visible';
    if (vs.every((v) => v === 'invisible')) return 'invisible';
    return 'unknown';
  };
  return { matched: list.length, ambiguous: list.length > 1, all: merge((o) => o.all), main: merge((o) => o.main), removable: (live.removable.get(key) ?? 0) === list.length };
}
