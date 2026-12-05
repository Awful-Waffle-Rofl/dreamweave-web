/**
 * DreamWeave UI window snapping: SnapController behaviour against a recording fake deps object.
 */
import { describe, it, expect } from 'vitest';
import { SnapController, type SnapControllerDeps } from '../packages/renderer/src/dreamweave/ui/snap/snapController.ts';
import type { Rect } from '../packages/renderer/src/dreamweave/ui/snap/snapModel.ts';

const S = { w: 1024, h: 768 };
const GOLDEN = '{"v":1,"windows":{"2":{"to":"8","edge":"top","align":"left"},"14":{"h":"right","v":"top","dx":0,"dy":0}}}';

function make(rects: Record<number, Rect>, fallbacks: Record<number, { x: number; y: number }> = {}) {
  const saves: string[] = [];
  const applied: Array<Map<number, { x: number; y: number }>> = [];
  const guides: Rect[][] = [];
  const cleared: number[][] = [];
  const deps: SnapControllerDeps = {
    screen: () => S,
    rects: () => new Map(Object.entries(rects).map(([k, v]) => [Number(k), v] as [number, Rect])),
    fallback: (id) => fallbacks[id] ?? null,
    applyPositions: (p) => { applied.push(new Map(p)); },
    clearGeometry: (ids) => { cleared.push([...ids]); },
    showGuides: (g) => { guides.push(g); },
    save: (j) => { saves.push(j); },
  };
  return { c: new SnapController(deps), saves, applied, guides, cleared };
}

describe('SnapController', () => {
  it('builds the first layout from fallbacks and defaults', () => {
    const t = make({ 14: { x: 867, y: 0, w: 150, h: 150 } }, { 14: { x: 867, y: 0 } });
    expect(t.c.loaded).toBe(false);
    t.c.onLayoutLoaded(null);
    expect(t.c.loaded).toBe(true);
    expect(t.saves).toEqual(['{"v":1,"windows":{"8":{"h":"left","v":"bottom","dx":0,"dy":0},"9":{"h":"right","v":"bottom","dx":0,"dy":100},"12":{"h":"left","v":"top","dx":0,"dy":0},"14":{"h":"right","v":"top","dx":7,"dy":0}}}']);
  });

  it('returns null from placeFor before load for untouched windows', () => {
    const t = make({ 14: { x: 0, y: 0, w: 150, h: 150 } });
    expect(t.c.placeFor(14, 150, 150)).toBeNull();
  });

  it('re-resolves followers when a leader is dropped', () => {
    const t = make({ 8: { x: 0, y: 0, w: 410, h: 100 }, 2: { x: 0, y: 0, w: 300, h: 100 } });
    t.c.onLayoutLoaded('{"v":1,"windows":{"2":{"to":"8","edge":"top","align":"left"}}}');
    t.applied.length = 0;
    const r = t.c.drop(8, { x: 0, y: 600, w: 410, h: 100 }, false);
    expect(r).toEqual({ x: 0, y: 600, w: 410, h: 100 });
    expect(t.guides.at(-1)).toEqual([]);
    expect(t.applied.at(-1)).toEqual(new Map([[2, { x: 0, y: 500 }]]));
  });

  it('alt-drop removes a snapped window from the next save', () => {
    const t = make({ 14: { x: 874, y: 0, w: 150, h: 150 } });
    t.c.onLayoutLoaded(GOLDEN);
    t.saves.length = 0;
    t.c.drop(14, { x: 868, y: 5, w: 150, h: 150 }, true);
    expect(t.saves.length).toBe(1);
    expect(t.saves[0]).not.toContain('"14"');
  });

  it('does not save when a drop leaves the intent unchanged', () => {
    const t = make({ 14: { x: 874, y: 0, w: 150, h: 150 } });
    t.c.onLayoutLoaded(GOLDEN);
    t.saves.length = 0;
    t.c.drop(14, { x: 874, y: 0, w: 150, h: 150 }, false);
    expect(t.saves).toEqual([]);
  });

  it('load after drop keeps the session drop', () => {
    const t = make({ 14: { x: 100, y: 300, w: 150, h: 150 } });
    t.c.drop(14, { x: 100, y: 300, w: 150, h: 150 }, false);
    t.c.onLayoutLoaded(GOLDEN);
    expect(t.c.placeFor(14, 150, 150)).toBeNull();
    expect(t.saves.length).toBe(1);
    expect(t.saves[0]).not.toContain('"14"');
  });

  it('saves the merged layout once when a window was dropped before the load', () => {
    const t = make({ 14: { x: 874, y: 0, w: 150, h: 150 } });
    t.c.drop(14, { x: 868, y: 5, w: 150, h: 150 }, false);
    expect(t.saves).toEqual([]);
    t.c.onLayoutLoaded('{"v":1,"windows":{"2":{"h":"left","dx":0}}}');
    expect(t.saves.length).toBe(1);
    expect(t.saves[0]).toContain('"2"');
    expect(t.saves[0]).toContain('"14"');
  });

  it('does not save after load when nothing changed', () => {
    const t = make({ 14: { x: 874, y: 0, w: 150, h: 150 } });
    t.c.onLayoutLoaded(GOLDEN);
    expect(t.saves).toEqual([]);
  });

  it('adjustResize resolves the snapped position at the new size', () => {
    const t = make({ 14: { x: 874, y: 0, w: 150, h: 150 } });
    t.c.onLayoutLoaded(GOLDEN);
    expect(t.c.adjustResize(14, { x: 800, y: 0, w: 120, h: 120 })).toEqual({ x: 904, y: 0, w: 120, h: 120 });
  });

  it('placeFor resolves a snapped window after load', () => {
    const t = make({ 14: { x: 0, y: 0, w: 150, h: 150 } });
    t.c.onLayoutLoaded(GOLDEN);
    expect(t.c.placeFor(14, 150, 150)).toEqual({ x: 874, y: 0 });
    expect(t.c.placeFor(14)).toEqual({ x: 874, y: 0 });
  });

  it('dragMove shows guides, none with alt, and tracks dragging', () => {
    const t = make({});
    t.c.dragMove(14, { x: 868, y: 5, w: 150, h: 150 }, false);
    expect(t.c.isDragging(14)).toBe(true);
    expect(t.guides.at(-1)!.length).toBe(2);
    t.c.dragMove(14, { x: 868, y: 5, w: 150, h: 150 }, true);
    expect(t.guides.at(-1)).toEqual([]);
    t.c.drop(14, { x: 868, y: 5, w: 150, h: 150 }, false);
    expect(t.c.isDragging(14)).toBe(false);
  });

  it('screenResized re-applies every snapped window except the dragged one', () => {
    const t = make({ 14: { x: 0, y: 0, w: 150, h: 150 }, 12: { x: 0, y: 0, w: 100, h: 100 } });
    t.c.onLayoutLoaded('{"v":1,"windows":{"12":{"h":"left","v":"top","dx":0,"dy":0},"14":{"h":"right","v":"top","dx":0,"dy":0}}}');
    t.c.dragMove(12, { x: 5, y: 5, w: 100, h: 100 }, false);
    t.applied.length = 0;
    t.c.screenResized();
    expect(t.applied.at(-1)).toEqual(new Map([[14, { x: 874, y: 0 }]]));
  });

  it('resetLayout restores defaults, clears other geometry, applies and saves', () => {
    const t = make({ 8: { x: 0, y: 0, w: 410, h: 100 } });
    t.c.onLayoutLoaded(GOLDEN);
    t.saves.length = 0;
    t.c.resetLayout();
    expect(t.cleared.at(-1)).toEqual([2, 3, 4, 5, 10, 11, 13, 15, 17]);
    expect(t.applied.at(-1)!.get(8)).toEqual({ x: 0, y: 668 });
    expect(t.saves.at(-1)).toBe('{"v":1,"windows":{"8":{"h":"left","v":"bottom","dx":0,"dy":0},"9":{"h":"right","v":"bottom","dx":0,"dy":100},"12":{"h":"left","v":"top","dx":0,"dy":0},"14":{"h":"right","v":"top","dx":0,"dy":0}}}');
  });

  it('cancelDrag releases the drag without saving or moving', () => {
    const t = make({ 14: { x: 0, y: 0, w: 150, h: 150 }, 12: { x: 0, y: 0, w: 100, h: 100 } });
    t.c.onLayoutLoaded('{"v":1,"windows":{"12":{"h":"left","v":"top","dx":0,"dy":0},"14":{"h":"right","v":"top","dx":0,"dy":0}}}');
    t.c.dragMove(12, { x: 5, y: 5, w: 100, h: 100 }, false);
    t.saves.length = 0;
    t.applied.length = 0;
    t.c.cancelDrag(12);
    expect(t.c.isDragging(12)).toBe(false);
    expect(t.guides.at(-1)).toEqual([]);
    expect(t.saves).toEqual([]);
    expect(t.applied).toEqual([]);
    t.c.screenResized();
    expect(t.applied.at(-1)!.get(12)).toEqual({ x: 0, y: 0 });
  });

  it('does not overwrite a layout it cannot read', () => {
    const t = make({ 14: { x: 874, y: 0, w: 150, h: 150 } });
    t.c.onLayoutLoaded('{"v":2,"windows":{}}');
    expect(t.saves).toEqual([]);
    expect(t.c.loaded).toBe(true);
  });

  it('drops a stored follow that loops with a session follow-snap', () => {
    const t = make({ 2: { x: 0, y: 110, w: 300, h: 100 }, 8: { x: 0, y: 0, w: 410, h: 100 } });
    t.c.drop(2, { x: 3, y: 108, w: 300, h: 100 }, false);
    t.c.onLayoutLoaded('{"v":1,"windows":{"8":{"to":"2","edge":"top","align":"left"}}}');
    expect(t.saves.length).toBe(1);
    const doc = JSON.parse(t.saves[0]);
    expect(doc.windows['2'].to).toBe('8');
    expect(doc.windows['8']).toBeUndefined();
  });

  it('a drop with no candidate deletes a snapped entry and saves', () => {
    const t = make({ 14: { x: 874, y: 0, w: 150, h: 150 } });
    t.c.onLayoutLoaded(GOLDEN);
    t.saves.length = 0;
    t.c.drop(14, { x: 400, y: 300, w: 150, h: 150 }, false);
    expect(t.saves.length).toBe(1);
    expect(t.saves[0]).not.toContain('"14"');
  });

  it('teardown clears state', () => {
    const t = make({ 14: { x: 0, y: 0, w: 150, h: 150 } });
    t.c.onLayoutLoaded(GOLDEN);
    expect(t.c.placeFor(14, 150, 150)).not.toBeNull();
    t.c.teardown();
    expect(t.c.placeFor(14, 150, 150)).toBeNull();
    expect(t.c.loaded).toBe(false);
  });
});
