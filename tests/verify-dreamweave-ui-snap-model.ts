/**
 * DreamWeave UI window snapping: the pure snap model (detect, resolve, serialize).
 * No DOM, no network. Screen is the 1024x768 HUD space unless a test says otherwise.
 */
import { describe, it, expect } from 'vitest';
import {
  parseUiLayout, serializeUiLayout, defaultLayout, wouldLoop, detectSnap, resolveLayout,
  convertOrphans, deriveFromPositions, type WindowSnap,
} from '../packages/renderer/src/dreamweave/ui/snap/snapModel.ts';
import { TOOLBAR_WIDTH } from '../packages/renderer/src/ui/FloatyWindowModel.ts';

const S = { w: 1024, h: 768 };
const L = (o: Record<number, WindowSnap>) => ({ windows: new Map(Object.entries(o).map(([k, v]) => [Number(k), v] as [number, WindowSnap])) });
const GOLDEN = '{"v":1,"windows":{"2":{"to":"8","edge":"top","align":"left"},"14":{"h":"right","v":"top","dx":0,"dy":0}}}';
const sizes = new Map([[14, { w: 150, h: 150 }], [9, { w: 310, h: 372 }], [8, { w: 410, h: 100 }], [2, { w: 300, h: 100 }]]);
const lay = L({ 14: { h: 'right', v: 'top', dx: 0, dy: 0 }, 9: { h: 'right', v: 'bottom', dx: 0, dy: 100 }, 8: { h: 'left', v: 'bottom', dx: 0, dy: 0 }, 2: { to: 8, edge: 'top', align: 'left' } });

describe('snapModel', () => {
  it('round-trips the golden JSON byte for byte', () => {
    expect(serializeUiLayout(parseUiLayout(GOLDEN)!)).toBe(GOLDEN);
  });
  it('rejects bad JSON and wrong version', () => {
    expect(parseUiLayout('nope')).toBeNull();
    expect(parseUiLayout('{"v":2,"windows":{}}')).toBeNull();
  });
  it('drops only invalid window entries', () => {
    expect([...parseUiLayout('{"v":1,"windows":{"2":{"edge":"x"},"8":{"h":"left","dx":0}}}')!.windows.keys()]).toEqual([8]);
  });
  it('serializes the default layout', () => {
    expect(serializeUiLayout(defaultLayout())).toBe('{"v":1,"windows":{"8":{"h":"left","v":"bottom","dx":0,"dy":0},"9":{"to":"10","edge":"top","align":"right"},"10":{"h":"right","v":"bottom","dx":0,"dy":0},"12":{"h":"left","v":"top","dx":0,"dy":0},"14":{"h":"right","v":"top","dx":0,"dy":0},"21":{"h":"left","v":"top","dx":8,"dy":84},"23":{"to":"21","edge":"bottom","align":"left"},"24":{"to":"14","edge":"bottom","align":"right"}}}');
  });
  it('resolves the default layout: panels sit on the toolbar, radar top-right, chat bottom-left', () => {
    const sz = new Map([[8, { w: 410, h: 100 }], [9, { w: 310, h: 372 }], [10, { w: TOOLBAR_WIDTH, h: 100 }], [12, { w: 150, h: 30 }], [14, { w: TOOLBAR_WIDTH, h: TOOLBAR_WIDTH }]]);
    const pos = resolveLayout(defaultLayout(), sz, new Map(), S);
    expect(pos.get(8)).toEqual({ x: 0, y: 668 });
    expect(pos.get(14)).toEqual({ x: 1024 - TOOLBAR_WIDTH, y: 0 });
    expect(pos.get(10)).toEqual({ x: 1024 - TOOLBAR_WIDTH, y: 668 });
    // panels: bottom edge == toolbar top, right edges equal
    const p9 = pos.get(9)!, p10 = pos.get(10)!;
    expect(p9.y + 372).toBe(p10.y);
    expect(p9.x + 310).toBe(p10.x + TOOLBAR_WIDTH);
    // the panels follow a taller toolbar
    const tall = new Map(sz).set(10, { w: TOOLBAR_WIDTH, h: 132 });
    expect(resolveLayout(defaultLayout(), tall, new Map(), S).get(9)!.y).toBe(768 - 132 - 372);
  });
  it('the default layout has no vitals entry (vitals stay top-centre by their own pin)', () => {
    const ids = [...defaultLayout().windows.keys()];
    expect(ids).not.toContain(11);
    expect(ids).not.toContain(17);
  });
  it('snaps a corner', () => {
    expect(detectSnap(14, { x: 868, y: 5, w: 150, h: 150 }, new Map(), S, L({}))).toEqual({
      snap: { h: 'right', v: 'top', dx: 0, dy: 0 }, rect: { x: 874, y: 0, w: 150, h: 150 },
      guides: [{ x: 1021, y: 0, w: 3, h: 768 }, { x: 0, y: 0, w: 1024, h: 3 }],
    });
  });
  it('does not snap at 13 px', () => {
    expect(detectSnap(14, { x: 861, y: 13, w: 150, h: 150 }, new Map(), S, L({})).snap).toBeNull();
  });
  it('follows with a free offset', () => {
    expect(detectSnap(2, { x: 60, y: 560, w: 300, h: 100 }, new Map([[8, { x: 0, y: 668, w: 410, h: 100 }]]), S, L({})).snap).toEqual({ to: 8, edge: 'top', o: 60 });
  });
  it('refuses a loop', () => {
    expect(detectSnap(2, { x: 60, y: 560, w: 300, h: 100 }, new Map([[8, { x: 0, y: 668, w: 410, h: 100 }]]), S, L({ 8: { to: 2, edge: 'bottom', align: 'left' } })).snap).toBeNull();
  });
  it('resolves the layout', () => {
    expect(Object.fromEntries(resolveLayout(lay, sizes, new Map(), S))).toEqual({ 14: { x: 874, y: 0 }, 9: { x: 714, y: 296 }, 8: { x: 0, y: 668 }, 2: { x: 0, y: 568 } });
  });
  it('re-resolves after a browser resize', () => {
    expect(Object.fromEntries(resolveLayout(lay, sizes, new Map(), { w: 1280, h: 720 }))).toEqual({ 14: { x: 1130, y: 0 }, 9: { x: 970, y: 248 }, 8: { x: 0, y: 620 }, 2: { x: 0, y: 520 } });
  });
  it('uses the fallback on the unsnapped axis', () => {
    expect(resolveLayout(L({ 14: { h: 'right', dx: 0 } }), new Map([[14, { w: 150, h: 150 }]]), new Map([[14, { x: 100, y: 300 }]]), S).get(14)).toEqual({ x: 874, y: 300 });
  });
  it('uses fallbacks on a cycle', () => {
    const cyc = L({ 8: { to: 2, edge: 'top', align: 'left' }, 2: { to: 8, edge: 'top', align: 'left' } });
    expect(Object.fromEntries(resolveLayout(cyc, sizes, new Map([[8, { x: 0, y: 668 }], [2, { x: 50, y: 50 }]]), S))).toEqual({ 8: { x: 0, y: 668 }, 2: { x: 50, y: 50 } });
  });
  it('uses the fallback when the leader is missing', () => {
    expect(resolveLayout(L({ 2: { to: 17, edge: 'bottom', align: 'left' } }), sizes, new Map([[2, { x: 50, y: 50 }]]), S).get(2)).toEqual({ x: 50, y: 50 });
  });
  it('clamps an oversize window', () => {
    expect(resolveLayout(L({ 8: { h: 'left', v: 'bottom', dx: 0, dy: 0 } }), new Map([[8, { w: 410, h: 900 }]]), new Map(), S).get(8)).toEqual({ x: 0, y: 0 });
  });
  it('converts an orphan to a single screen edge', () => {
    expect(convertOrphans(L({ 2: { to: 9, edge: 'left', align: 'top' } }), new Map([[2, { x: 400, y: 300, w: 300, h: 100 }]]), S).windows.get(2)).toEqual({ v: 'top', dy: 300 });
  });
  it('keeps a hidden follower unchanged', () => {
    const snap: WindowSnap = { to: 8, edge: 'top', align: 'left' };
    expect(convertOrphans(L({ 2: snap }), new Map(), S).windows.get(2)).toEqual(snap);
  });
  it('snaps at exactly 12 px from the screen edges (inclusive)', () => {
    expect(detectSnap(14, { x: 862, y: 12, w: 150, h: 150 }, new Map(), S, L({})).snap).toEqual({ h: 'right', v: 'top', dx: 0, dy: 0 });
  });
  it('follows at exactly 12 px from a leader edge (inclusive)', () => {
    expect(detectSnap(2, { x: 60, y: 556, w: 300, h: 100 }, new Map([[8, { x: 0, y: 668, w: 410, h: 100 }]]), S, L({})).snap).toEqual({ to: 8, edge: 'top', o: 60 });
  });
  it('derives a first-rollout layout from positions', () => {
    expect(Object.fromEntries(deriveFromPositions(new Map([[14, { x: 867, y: 0, w: 150, h: 150 }], [8, { x: 0, y: 668, w: 410, h: 100 }], [10, { x: 500, y: 300, w: 310, h: 100 }]]), S).windows))
      .toEqual({ 14: { h: 'right', v: 'top', dx: 7, dy: 0 }, 8: { h: 'left', v: 'bottom', dx: 0, dy: 0 } });
  });
  it('detects a would-be loop', () => {
    expect(wouldLoop(L({ 8: { to: 9, edge: 'top' }, 9: { to: 2, edge: 'top' } }), 2, 8)).toBe(true);
  });
  it('never uses window 9 as a leader', () => {
    expect(detectSnap(2, { x: 700, y: 186, w: 300, h: 100 }, new Map([[9, { x: 714, y: 296, w: 310, h: 372 }]]), S, L({})).snap).toBeNull();
    expect(resolveLayout(L({ 2: { to: 9, edge: 'top', align: 'left' } }), new Map([[9, { w: 310, h: 372 }], [2, { w: 300, h: 100 }]]), new Map([[2, { x: 50, y: 50 }]]), S).get(2)).toEqual({ x: 50, y: 50 });
  });
  it('drops out-of-range values and unknown keys, and caps window count', () => {
    expect(parseUiLayout('{"v":1,"windows":{"0":{"h":"left","dx":0},"1000":{"h":"left","dx":0},"2":{"h":"left","dx":20000},"3":{"to":"x","edge":"top"},"4":{"to":"8","edge":"top","o":-20000}}}')!.windows.size).toBe(0);
    const many: Record<string, unknown> = {};
    for (let i = 1; i <= 40; i++) many[String(i)] = { h: 'left', dx: 0 };
    expect(parseUiLayout(JSON.stringify({ v: 1, windows: many }))!.windows.size).toBeLessThanOrEqual(32);
  });
});
