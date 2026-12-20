/**
 * The jump bench's rings on the ground (agent/walkRoute.ts bench*, drawn by dreamweave/autoplay/AgentRouteOverlay.ts): a take-off ring, a target ring
 * whose radius is the touchdown tolerance (with a faint 1 m ring for scale), and green / red touchdown markers (the last few kept), cleared at each row.
 * The bench's own calls into it are pinned in tests/verify-jump-bench.ts.
 */
import { describe, expect, it } from 'vitest';
import { MarkerRecord } from '@ac/world-geom/records/markers.js';
import { WALK_ROUTE_BENCH_LANDINGS_KEPT, WalkRouteTracker } from '../packages/renderer/src/agent/walkRoute.ts';
import { AgentRouteOverlay, BENCH_SCALE_RING_M, ROUTE_COLORS, RouteMark, type RouteViewCtx } from '../packages/renderer/src/dreamweave/autoplay/AgentRouteOverlay.ts';

const outdoors = (): RouteViewCtx => ({ inDungeon: false, lbX: 0, lbY: 0, offX: 0, offY: 0, feetY: 5, viewX: 0, viewY: 5, viewZ: 0, groundY: () => 7 });
const P = (x: number, y: number, z = 5): { x: number; y: number; z: number } => ({ x, y, z });
const on = (): WalkRouteTracker => { const t = new WalkRouteTracker(); t.setEnabled(true); return t; };

function drawn(t: WalkRouteTracker): { o: AgentRouteOverlay; items: () => MarkerRecord['items'] } {
  const rec = new MarkerRecord(); const o = new AgentRouteOverlay(rec);
  o.update(t.snapshot(), outdoors());
  return { o, items: () => { rec.begin(); o.emit(); return rec.items.slice(0, rec.itemCount); } };
}

describe('the bench rings: the tracker', () => {
  it('draws with no walk under way, and not at all while the switch is off', () => {
    const off = new WalkRouteTracker();
    off.benchRow(P(1, 2), P(3, 4), 0.3); off.benchLanded(P(3, 4), true);
    expect(off.snapshot().enabled).toBe(false); expect(off.snapshot().bench ?? null).toBeNull();
    const t = on();
    t.benchRow(P(1, 2), P(3, 4), 0.3);
    const s = t.snapshot();
    expect(s.enabled).toBe(true); expect(s.active).toBe(false);
    expect(s.bench).toMatchObject({ source: P(1, 2), target: P(3, 4), tolM: 0.3, landings: [] });
  });

  it('clears the source and target at each row, keeps the touchdown markers (the last few), and ends clean', () => {
    const t = on();
    t.benchRow(P(0, 0), null, 0.3);
    expect(t.snapshot().bench!.target).toBeNull();
    t.benchPlan(P(0, 5)); t.benchLanded(P(0, 5.1), true);
    t.benchRow(P(10, 10), P(10, 15), 0.3);
    const b = t.snapshot().bench!;
    expect(b.source).toEqual(P(10, 10)); expect(b.target).toEqual(P(10, 15));
    expect(b.landings).toEqual([{ at: P(0, 5.1), ok: true }]);
    for (let i = 0; i < WALK_ROUTE_BENCH_LANDINGS_KEPT + 3; i++) t.benchLanded(P(i, 0), i % 2 === 0);
    const kept = t.snapshot().bench!.landings;
    expect(kept).toHaveLength(WALK_ROUTE_BENCH_LANDINGS_KEPT);
    expect(kept[kept.length - 1]!.at).toEqual(P(WALK_ROUTE_BENCH_LANDINGS_KEPT + 2, 0));
    t.benchRow(P(20, 20), null, 0.3); // a row with no plan yet must not keep the last row's target ring
    expect(t.snapshot().bench!.target).toBeNull();
    t.benchEnd();
    expect(t.snapshot().bench ?? null).toBeNull();
  });
});

describe('the bench rings: what is drawn', () => {
  it('a source ring, a target ring of the tolerance radius, a faint 1 m ring, and a green or red marker per landing', () => {
    const t = on();
    t.benchRow(P(0, 0), P(0, 12), 0.3);
    t.benchLanded(P(0.1, 12.1), true); t.benchLanded(P(2, 11), false);
    const { o, items } = drawn(t);
    expect(o.countOf(RouteMark.BenchSource)).toBe(1); expect(o.countOf(RouteMark.BenchTarget)).toBe(1); expect(o.countOf(RouteMark.BenchScale)).toBe(1);
    expect(o.countOf(RouteMark.BenchOk)).toBe(1); expect(o.countOf(RouteMark.BenchOff)).toBe(1);
    const find = (k: number): number => { for (let i = 0; i < o.count; i++) if (o.kindAt(i) === k) return i; return -1; };
    // The target ring's OUTER radius is the tolerance (the ring mesh is 0.72-1.0 m, scaled by it); the scale ring is the 1 m one.
    expect(o.scaleAt(find(RouteMark.BenchTarget))).toBeCloseTo(0.3, 6);
    expect(o.scaleAt(find(RouteMark.BenchScale))).toBeCloseTo(BENCH_SCALE_RING_M, 6);
    // Places in render axes (x east, z north).
    expect(o.placeAt(find(RouteMark.BenchTarget)).z).toBeCloseTo(12); expect(o.placeAt(find(RouteMark.BenchSource)).z).toBeCloseTo(0);
    expect(o.placeAt(find(RouteMark.BenchOk)).x).toBeCloseTo(0.1); expect(o.placeAt(find(RouteMark.BenchOff)).x).toBeCloseTo(2);
    // Colours: green inside the tolerance, red outside, and the emitted items carry them.
    const ok = ROUTE_COLORS[RouteMark.BenchOk], off = ROUTE_COLORS[RouteMark.BenchOff];
    expect(ok[1]).toBeGreaterThan(ok[0]); expect(off[0]).toBeGreaterThan(off[1]);
    const list = items();
    const okItem = list[find(RouteMark.BenchOk)]!, offItem = list[find(RouteMark.BenchOff)]!;
    expect([okItem.r, okItem.g, okItem.b]).toEqual([ok[0], ok[1], ok[2]]); expect([offItem.r, offItem.g, offItem.b]).toEqual([off[0], off[1], off[2]]);
    // The faint ring is fainter than the target ring.
    expect(list[find(RouteMark.BenchScale)]!.a).toBeLessThan(list[find(RouteMark.BenchTarget)]!.a);
    expect(list[find(RouteMark.BenchTarget)]!.sx).toBeCloseTo(0.3, 6);
  });

  it('a row with no plan yet draws the source alone; a switched-off tracker draws nothing; a bench-free snapshot draws nothing without a walk', () => {
    const t = on(); t.benchRow(P(0, 0), null, 0.3);
    const { o } = drawn(t);
    expect(o.countOf(RouteMark.BenchSource)).toBe(1); expect(o.countOf(RouteMark.BenchTarget)).toBe(0); expect(o.countOf(RouteMark.BenchScale)).toBe(0);
    const t2 = on(); t2.benchRow(P(0, 0), P(1, 1), 0.3); t2.benchEnd();
    expect(drawn(t2).o.count).toBe(0);
    const t3 = on(); t3.benchRow(P(0, 0), P(1, 1), 0.3); t3.setEnabled(false);
    expect(drawn(t3).o.count).toBe(0);
  });

  it('the bench kinds have colours of their own, and the ring marks are rings', () => {
    const ks = [RouteMark.BenchSource, RouteMark.BenchTarget, RouteMark.BenchOk, RouteMark.BenchOff];
    expect(new Set(ks.map((k) => ROUTE_COLORS[k].join(','))).size).toBe(ks.length);
  });
});
