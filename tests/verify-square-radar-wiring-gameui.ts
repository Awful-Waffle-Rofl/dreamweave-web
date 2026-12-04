/**
 * The inputs main.ts feeds the square radar through GameUI (Task 6, real GameUI in happy-dom): the view radius it
 * reads for the feed range, the ring and dungeon map it writes (reused objects, no per-frame allocation) and the
 * cost-bucket hook around the radar draw.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';
import { eraProfile } from '../packages/renderer/src/era/EraProfiles.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent'] as const;

// happy-dom has no real canvas: every context is a permissive no-op recorder of drawImage calls.
const noop = (): void => undefined;
function stubCtx() {
  const target: Record<string, unknown> = { drawn: 0 };
  return new Proxy(target, {
    get: (t, k) => (k === 'drawImage' ? () => { (t.drawn as number)++; } : k in t ? t[k as string] : noop),
    set: (t, k, v) => { t[k as string] = v; return true; },
  });
}

describe('square radar inputs from main.ts', () => {
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let GameUICtor: any;
  const realGetContext = domWindow.HTMLCanvasElement.prototype.getContext;

  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    domWindow.HTMLCanvasElement.prototype.getContext = function () {
      if (!this.__ctx) this.__ctx = stubCtx();
      return this.__ctx;
    };
    const mod = await import('../packages/renderer/src/ui/GameUI.js');
    GameUICtor = mod.GameUI;
  });
  afterAll(() => {
    domWindow.HTMLCanvasElement.prototype.getContext = realGetContext;
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function makeUI(rules?: any) {
    domWindow.localStorage.clear();
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const ui = new GameUICtor(container);
    if (rules) ui.setClientRules(rules);
    ui.showGame();
    return ui;
  }
  const spyLayer = () => {
    const views: Array<{ px: number; py: number; pz: number; headingRad: number }> = [];
    return { views, layer: { landblock: 1, draw: (_ctx: unknown, v: { px: number; py: number; pz: number; headingRad: number }) => { views.push({ ...v }); return 0; } } };
  };

  it('squareRadarViewRadius: the zoom for the square radar, null for the 1999 disc and a classic disc', () => {
    expect(makeUI().squareRadarViewRadius()).toBe(75);
    expect(makeUI(eraClientRules(eraProfile('ac1999-retail'))).squareRadarViewRadius()).toBeNull();
    expect(makeUI(eraClientRules(eraProfile('classic-dereth'))).squareRadarViewRadius()).toBeNull();
  });

  it('the ring radius and the dungeon layer with the player position reach the draw', () => {
    const ui = makeUI();
    const { layer, views } = spyLayer();
    ui.hudState.headingDegrees = 90;
    ui.setSquareRadarInputs(41.5, layer, 12, 34, -6);
    expect(ui.squareRadarFrame.ringMeters).toBe(41.5);
    ui.updateHUD();
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ px: 12, py: 34, pz: -6 });
    expect(views[0]!.headingRad).toBeCloseTo(Math.PI / 2, 9);
  });

  it('a null layer (outdoors) draws no map; the ring still updates', () => {
    const ui = makeUI();
    const { layer, views } = spyLayer();
    ui.setSquareRadarInputs(75, layer, 1, 2, 3);
    ui.updateHUD();
    ui.setSquareRadarInputs(60, null, 0, 0, 0);
    ui.updateHUD();
    expect(views).toHaveLength(1);
    expect(ui.squareRadarFrame.dungeon).toBeNull();
    expect(ui.squareRadarFrame.ringMeters).toBe(60);
  });

  it('the dungeon input object is reused every frame (no allocation)', () => {
    const ui = makeUI();
    const { layer } = spyLayer();
    ui.setSquareRadarInputs(75, layer, 1, 2, 3);
    const first = ui.squareRadarFrame.dungeon;
    for (let i = 0; i < 10; i++) ui.setSquareRadarInputs(75, layer, i, i, i);
    expect(ui.squareRadarFrame.dungeon).toBe(first);
    ui.setSquareRadarInputs(75, null, 0, 0, 0);
    expect(ui.squareRadarFrame.dungeon).toBeNull();
    expect(ui.squareRadarDungeon.layer).toBeNull(); // the released layer is not held (its baked paths can be freed)
    ui.setSquareRadarInputs(75, layer, 9, 9, 9);
    expect(ui.squareRadarFrame.dungeon).toBe(first);
    expect(ui.squareRadarDungeon.layer).toBe(layer);
  });

  it('a HUD rebuild draws neither the previous session\'s dungeon map nor its ring', () => {
    const ui = makeUI();
    const { layer, views } = spyLayer();
    ui.setSquareRadarInputs(52, layer, 1, 2, 3);
    ui.updateHUD();
    expect(views).toHaveLength(1);
    expect(ui.squareRadarFrame.ringMeters).toBe(52);
    ui.renderHUD(); // draws the radar once itself, from whatever inputs are left
    expect(views).toHaveLength(1);
    expect(ui.squareRadarFrame.ringMeters).toBe(75);
    expect(ui.squareRadarFrame.dungeon).toBeNull();
    expect(ui.squareRadarDungeon.layer).toBeNull();
    ui.updateHUD();
    expect(views).toHaveLength(1);
    // The reset is repeatable and the next session's inputs take over again.
    ui.resetSquareRadarInputs();
    ui.setSquareRadarInputs(41.5, layer, 7, 8, 9);
    ui.updateHUD();
    expect(views).toHaveLength(2);
    expect(views[1]).toMatchObject({ px: 7, py: 8, pz: 9 });
  });

  it('the layer\'s map bitmap is freed when the layer is released from the radar (null layer) or the inputs are reset', () => {
    const ui = makeUI();
    let freed = 0;
    const layer = { landblock: 1, draw: () => 0, dispose: () => { freed++; } };
    ui.setSquareRadarInputs(75, layer, 1, 2, 3);
    ui.setSquareRadarInputs(75, layer, 4, 5, 6); // still in the dungeon: kept
    expect(freed).toBe(0);
    ui.setSquareRadarInputs(75, null, 0, 0, 0); // outdoors
    expect(freed).toBe(1);
    ui.setSquareRadarInputs(75, null, 0, 0, 0); // nothing held: nothing to free
    expect(freed).toBe(1);
    ui.setSquareRadarInputs(75, layer, 1, 2, 3);
    ui.resetSquareRadarInputs(); // a HUD rebuild or a session's end
    expect(freed).toBe(2);
    ui.resetSquareRadarInputs();
    expect(freed).toBe(2);
  });

  it('the disc radar ignores the inputs (no square radar to feed)', () => {
    const ui = makeUI(eraClientRules(eraProfile('ac1999-retail')));
    const { layer, views } = spyLayer();
    expect(() => { ui.setSquareRadarInputs(41.5, layer, 1, 2, 3); ui.updateHUD(); }).not.toThrow();
    expect(views).toHaveLength(0);
  });

  it('radarDrawMark is told false just before and true just after the radar draw, only while set', () => {
    const ui = makeUI();
    const { layer } = spyLayer();
    const order: string[] = [];
    ui.setSquareRadarInputs(75, { ...layer, draw: () => { order.push('draw'); return 0; } }, 0, 0, 0);
    ui.radarDrawMark = (end: boolean) => order.push(end ? 'after' : 'before');
    ui.updateHUD();
    expect(order).toEqual(['before', 'draw', 'after']);
    ui.radarDrawMark = null;
    order.length = 0;
    ui.updateHUD();
    expect(order).toEqual(['draw']);
  });
});
