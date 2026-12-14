/**
 * CORE.17.h.g.c.c.b — the retail world-light pool: Render::world_lights'
 * distance-sorted static + dynamic lists under SetDegradeLevelInternal's
 * caps (max_static_lights 40 / max_dynamic_lights 7 at deg_mul 0; 20 / 5 at
 * −1; 60 / 10 at +1), fed from the visible cells only, plus the device
 * measures (uniform-budget cap, program-variant fillers) and the viewer
 * light's active test (SmartBox::RenderNormalMode: an outdoor viewer draws
 * under useSunlightSet(1) — sun only).
 *
 * Behavioral: drives the real DatLightBudget over a three.js scene graph.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  DatLightBudget, RETAIL_STARTUP_LIGHT_CAPS, RETAIL_OBJECT_LIGHT_SLOTS,
  deviceLightLimit, paddedLightCount, ancestorsVisible, inUndrawnCell,
  DEVICE_UNIFORM_RESERVE, UNIFORM_VECTORS_PER_POINT_LIGHT, DEFAULT_FILLER_STEP,
  setFillerSkipEnabled, fillerSkipEnabled, fillerLightDistance,
} from '../packages/renderer/src/effects/DatLightBudget.js';
import { degradeLevelDerived, DegMulController } from '../packages/renderer/src/models/DegradeLod.js';
import { viewerLightActive, createViewerLight } from '../packages/renderer/src/effects/ViewerLight.js';

function datLight(x: number, opts: { dynamic?: boolean; parent?: THREE.Object3D } = {}): THREE.PointLight {
  const l = new THREE.PointLight(0xffffff, 1, 10, 1);
  l.position.set(x, 0, 0);
  l.userData.datLight = true;
  if (opts.dynamic) l.userData.datLightDynamic = true;
  l.visible = false;
  opts.parent?.add(l);
  return l;
}

function fillerCount(root: THREE.Object3D): number {
  let n = 0;
  root.traverse((o) => { if (o.userData.datLightFiller && o.visible) n++; });
  return n;
}

describe('CORE.17.h.g.c.c.b — the static list takes the retail cap, not 8', () => {
  it('startup caps are 40 static / 7 dynamic (.data 0x81ec94 / 0x81ec98) and match degradeLevelDerived(0)', () => {
    expect(RETAIL_STARTUP_LIGHT_CAPS).toEqual({ maxStaticLights: 40, maxDynamicLights: 7 });
    const d = degradeLevelDerived(0);
    expect(d.maxStaticLights).toBe(RETAIL_STARTUP_LIGHT_CAPS.maxStaticLights);
    expect(d.maxDynamicLights).toBe(RETAIL_STARTUP_LIGHT_CAPS.maxDynamicLights);
    expect(RETAIL_OBJECT_LIGHT_SLOTS).toBe(8);
  });

  it('enables the nearest max_static_lights (40) of 60 static lights, sorted from the origin', () => {
    const root = new THREE.Group();
    const lights: THREE.PointLight[] = [];
    for (let i = 0; i < 60; i++) lights.push(datLight(i * 5, { parent: root })); // 0..295
    root.updateMatrixWorld(true);
    const budget = new DatLightBudget(root);
    budget.update(new THREE.Vector3(0, 0, 0), 0);
    expect(budget.lightCount).toBe(60);
    expect(budget.activeCount).toBe(40);
    for (let i = 0; i < 60; i++) expect(lights[i].visible).toBe(i < 40);
    // the origin moves to the far end — the list re-sorts to the far 40
    budget.update(new THREE.Vector3(295, 0, 0), 1);
    for (let i = 0; i < 60; i++) expect(lights[i].visible).toBe(i >= 20);
    const c = budget.census();
    expect(c).toMatchObject({ known: 60, pooled: 60, staticActive: 40, dynamicActive: 0, fillers: 0 });
    expect(c.caps).toEqual({ maxStaticLights: 40, maxDynamicLights: 7 });
  });

  it('the lists are split: dynamic lights count against max_dynamic_lights only', () => {
    const root = new THREE.Group();
    const statics = Array.from({ length: 10 }, (_, i) => datLight(i, { parent: root }));
    const dynamics = Array.from({ length: 10 }, (_, i) => datLight(100 + i, { parent: root, dynamic: true }));
    root.updateMatrixWorld(true);
    const budget = new DatLightBudget(root);
    budget.update(new THREE.Vector3(0, 0, 0), 0, { maxStaticLights: 3, maxDynamicLights: 7 });
    expect(statics.map(l => l.visible)).toEqual([true, true, true, false, false, false, false, false, false, false]);
    // the dynamics are far away yet all 7 slots are theirs — separate list
    expect(dynamics.filter(l => l.visible).length).toBe(7);
    expect(dynamics.slice(0, 7).every(l => l.visible)).toBe(true);
    expect(dynamics.slice(7).some(l => l.visible)).toBe(false);
    expect(budget.census()).toMatchObject({ staticActive: 3, dynamicActive: 7 });
  });

  it('consumes DegMulController.derived: deg_mul −1 → 20 / 5, +1 → 60 / 10', () => {
    const root = new THREE.Group();
    const statics = Array.from({ length: 70 }, (_, i) => datLight(i, { parent: root }));
    const dynamics = Array.from({ length: 12 }, (_, i) => datLight(200 + i, { parent: root, dynamic: true }));
    root.updateMatrixWorld(true);
    const ctl = new DegMulController();
    const budget = new DatLightBudget(root);
    ctl.set(-1);
    budget.update(new THREE.Vector3(), 0, ctl.derived);
    expect(statics.filter(l => l.visible).length).toBe(20);
    expect(dynamics.filter(l => l.visible).length).toBe(5);
    ctl.set(1);
    budget.update(new THREE.Vector3(), 1, ctl.derived);
    expect(statics.filter(l => l.visible).length).toBe(60);
    expect(dynamics.filter(l => l.visible).length).toBe(10);
    ctl.set(0);
    budget.update(new THREE.Vector3(), 2, ctl.derived);
    expect(statics.filter(l => l.visible).length).toBe(40);
    expect(dynamics.filter(l => l.visible).length).toBe(7);
  });

  it('a light under an env-cell group the drawn predicate refuses is not pooled, though every group is visible (the dungeon cell groups always are)', () => {
    const root = new THREE.Group();
    const drawn = new THREE.Group(); drawn.userData.envCellId = 0x59500101;
    const undrawn = new THREE.Group(); undrawn.userData.envCellId = 0x59500102;
    root.add(drawn, undrawn);
    const near = datLight(1, { parent: undrawn });
    const far = datLight(50, { parent: drawn });
    root.updateMatrixWorld(true);
    const pred = (id: number): boolean => id === 0x59500101;
    expect(inUndrawnCell(near, pred)).toBe(true);
    expect(inUndrawnCell(far, pred)).toBe(false);
    expect(inUndrawnCell(near, null)).toBe(false);
    const budget = new DatLightBudget(root);
    budget.cellDrawn = pred;
    budget.update(new THREE.Vector3(), 0, { maxStaticLights: 1, maxDynamicLights: 0 });
    expect(near.visible).toBe(false);
    expect(far.visible).toBe(true);
  });

  it('a light under a hidden cell group is not pooled (CEnvCell::visible_cell_table), and returns when the cell shows', () => {
    const root = new THREE.Group();
    const shown = new THREE.Group();
    const hidden = new THREE.Group();
    hidden.visible = false;
    root.add(shown, hidden);
    const near = datLight(1, { parent: hidden });   // nearest, but its cell is hidden
    const far = datLight(50, { parent: shown });
    root.updateMatrixWorld(true);
    expect(ancestorsVisible(near)).toBe(false);
    expect(ancestorsVisible(far)).toBe(true);
    const budget = new DatLightBudget(root);
    budget.update(new THREE.Vector3(), 0, { maxStaticLights: 1, maxDynamicLights: 0 });
    expect(near.visible).toBe(false);
    expect(far.visible).toBe(true);
    expect(budget.census()).toMatchObject({ known: 2, pooled: 1, staticActive: 1 });
    hidden.visible = true;
    budget.update(new THREE.Vector3(), 1, { maxStaticLights: 1, maxDynamicLights: 0 }); // same gather, per-frame visibility
    expect(near.visible).toBe(true);
    expect(far.visible).toBe(false);
  });

  it('static positions are cached at gather time; dynamic lights are re-read every update', () => {
    const root = new THREE.Group();
    const s = datLight(0, { parent: root });
    const d = datLight(0, { parent: root, dynamic: true });
    root.updateMatrixWorld(true);
    const budget = new DatLightBudget(root);
    budget.update(new THREE.Vector3(), 0, { maxStaticLights: 1, maxDynamicLights: 1 });
    expect(s.visible && d.visible).toBe(true);
    // a second static light appears nearer than the first, which walks away —
    // within the refresh window the first is still ranked at its cached spot
    const s2 = datLight(5, { parent: root });
    s.position.set(100, 0, 0);
    d.position.set(100, 0, 0);
    root.updateMatrixWorld(true);
    budget.update(new THREE.Vector3(), 100, { maxStaticLights: 1, maxDynamicLights: 1 });
    expect(s2.visible).toBe(false);          // not gathered yet
    expect(s.visible).toBe(true);
    expect(d.visible).toBe(true);            // the only dynamic light — still in
    // after the refresh, s2 (5 m) wins over s (100 m)
    budget.invalidate();
    budget.update(new THREE.Vector3(), 200, { maxStaticLights: 1, maxDynamicLights: 1 });
    expect(s2.visible).toBe(true);
    expect(s.visible).toBe(false);
  });

  it('equal distances keep insertion order (insert_light inserts after equals)', () => {
    const root = new THREE.Group();
    const a = datLight(3, { parent: root });
    const b = datLight(3, { parent: root });
    root.updateMatrixWorld(true);
    const budget = new DatLightBudget(root);
    budget.update(new THREE.Vector3(), 0, { maxStaticLights: 1, maxDynamicLights: 0 });
    expect(a.visible).toBe(true);
    expect(b.visible).toBe(false);
  });
});

describe('CORE.17.h.g.c.c.b — device measures (invisible)', () => {
  it('deviceLightLimit: (the light stage\'s MAX_*_UNIFORM_VECTORS − reserve) / 4, floored at the 8 object slots, unlimited when unknown', () => {
    expect(deviceLightLimit(1024)).toBe(Math.floor((1024 - DEVICE_UNIFORM_RESERVE) / UNIFORM_VECTORS_PER_POINT_LIGHT));
    expect(deviceLightLimit(224)).toBe(40);
    expect(deviceLightLimit(64)).toBe(RETAIL_OBJECT_LIGHT_SLOTS);
    expect(deviceLightLimit(0)).toBe(Infinity);
    expect(deviceLightLimit(NaN)).toBe(Infinity);
  });

  it('deviceMaxLights caps the enabled total, dynamic lights taking their slots first', () => {
    const root = new THREE.Group();
    const statics = Array.from({ length: 20 }, (_, i) => datLight(i, { parent: root }));
    const dynamics = Array.from({ length: 4 }, (_, i) => datLight(100 + i, { parent: root, dynamic: true }));
    root.updateMatrixWorld(true);
    const budget = new DatLightBudget(root, { deviceMaxLights: 10 });
    budget.update(new THREE.Vector3(), 0);
    expect(dynamics.filter(l => l.visible).length).toBe(4);
    expect(statics.filter(l => l.visible).length).toBe(6);
    expect(statics.slice(0, 6).every(l => l.visible)).toBe(true);
    expect(budget.census()).toMatchObject({ staticActive: 6, dynamicActive: 4, deviceMaxLights: 10 });
  });

  it('paddedLightCount rounds up to the step, never past the device cap, and leaves 0 at 0', () => {
    expect(paddedLightCount(0, 8, Infinity)).toBe(0);
    expect(paddedLightCount(1, 8, Infinity)).toBe(8);
    expect(paddedLightCount(8, 8, Infinity)).toBe(8);
    expect(paddedLightCount(9, 8, Infinity)).toBe(16);
    expect(paddedLightCount(38, 8, 40)).toBe(40);
    expect(paddedLightCount(38, 0, 40)).toBe(38);
    expect(paddedLightCount(38, 1, 40)).toBe(38);
    expect(DEFAULT_FILLER_STEP).toBe(8);
  });

  it('fillers: zero-intensity lights pad the enabled count to a multiple of the step and retire as it shrinks', () => {
    const root = new THREE.Group();
    const statics = Array.from({ length: 11 }, (_, i) => datLight(i, { parent: root }));
    root.updateMatrixWorld(true);
    const budget = new DatLightBudget(root, { fillerStep: 8 });
    budget.update(new THREE.Vector3(), 0);
    expect(statics.every(l => l.visible)).toBe(true);
    expect(budget.activeCount).toBe(11);
    expect(budget.fillerCount).toBe(5);
    expect(fillerCount(root)).toBe(5);
    let fillerIntensity = -1;
    root.traverse((o) => { if (o.userData.datLightFiller) fillerIntensity = (o as THREE.PointLight).intensity; });
    expect(fillerIntensity).toBe(0);
    // the fillers are not gathered as DAT lights on the next refresh
    budget.invalidate();
    budget.update(new THREE.Vector3(), 5000);
    expect(budget.lightCount).toBe(11);
    // cap at 3 → 3 enabled + 5 fillers = 8
    budget.update(new THREE.Vector3(), 5001, { maxStaticLights: 3, maxDynamicLights: 0 });
    expect(budget.activeCount).toBe(3);
    expect(budget.fillerCount).toBe(5);
    // nothing enabled → no fillers at all (outdoors stays the cheapest program)
    budget.update(new THREE.Vector3(), 5002, { maxStaticLights: 0, maxDynamicLights: 0 });
    expect(budget.activeCount).toBe(0);
    expect(budget.fillerCount).toBe(0);
    expect(fillerCount(root)).toBe(0);
    // the step is probe-mutable: 0 turns the padding off for a live A/B
    budget.fillerStep = 0;
    budget.update(new THREE.Vector3(), 5003, { maxStaticLights: 3, maxDynamicLights: 0 });
    expect(budget.activeCount).toBe(3);
    expect(budget.fillerCount).toBe(0);
  });

  it('capsOverride (probe A/B hook) replaces the caps passed in', () => {
    const root = new THREE.Group();
    const statics = Array.from({ length: 12 }, (_, i) => datLight(i, { parent: root }));
    root.updateMatrixWorld(true);
    const budget = new DatLightBudget(root);
    budget.capsOverride = { maxStaticLights: 8, maxDynamicLights: 0 };
    budget.update(new THREE.Vector3(), 0, RETAIL_STARTUP_LIGHT_CAPS);
    expect(statics.filter(l => l.visible).length).toBe(8);
    expect(budget.census().caps).toEqual({ maxStaticLights: 8, maxDynamicLights: 0 });
    budget.capsOverride = null;
    budget.update(new THREE.Vector3(), 1, RETAIL_STARTUP_LIGHT_CAPS);
    expect(statics.filter(l => l.visible).length).toBe(12);
  });
});

describe('CORE.17.h.g.c.c.b — the viewer light is active only inside a cell (useSunlight == 0)', () => {
  it('RenderNormalMode\'s test: low word < 0x100 is outdoors (sun only); an env cell is active; 0 is outdoors', () => {
    expect(viewerLightActive(0)).toBe(false);
    expect(viewerLightActive(0xa9b40000)).toBe(false);   // landblock, no cell
    expect(viewerLightActive(0xa9b400ff)).toBe(false);   // land cell 0xff
    expect(viewerLightActive(0xa9b40100)).toBe(true);    // first env cell
    expect(viewerLightActive(0x86020115)).toBe(true);    // Training Academy
    expect(viewerLightActive(0x8602ffff)).toBe(true);
  });

  it('the viewer light is not a DAT light — the budget never toggles it', () => {
    const root = new THREE.Group();
    const vl = createViewerLight();
    vl.visible = true;
    root.add(vl);
    datLight(1, { parent: root });
    root.updateMatrixWorld(true);
    const budget = new DatLightBudget(root);
    budget.update(new THREE.Vector3(), 0, { maxStaticLights: 0, maxDynamicLights: 0 });
    expect(budget.lightCount).toBe(1);
    expect(vl.visible).toBe(true);
  });
});

describe('perf-lab totalOverride (the lights.total8 cost upper bound)', () => {
  function pool(nStatic: number, nDynamic: number): { root: THREE.Group; statics: THREE.PointLight[]; dynamics: THREE.PointLight[]; viewer: THREE.PointLight } {
    const root = new THREE.Group();
    const statics = Array.from({ length: nStatic }, (_, i) => datLight(i + 1, { parent: root }));
    const dynamics = Array.from({ length: nDynamic }, (_, i) => datLight(100 + i, { parent: root, dynamic: true }));
    const viewer = new THREE.PointLight(0xffffff, 1, 10, 1);
    root.add(viewer);
    root.updateMatrixWorld(true);
    return { root, statics, dynamics, viewer };
  }
  const MAX = { maxStaticLights: 60, maxDynamicLights: 10 };

  it('off by default: the fixed total is the caps plus the reserve, whatever the pool holds', () => {
    const { root, viewer } = pool(70, 4);
    const budget = new DatLightBudget(root, { fixedLightCount: true });
    budget.registerExternalLight(viewer);
    budget.update(new THREE.Vector3(), 0, MAX);
    expect(budget.totalOverride).toBeNull();
    expect(budget.census().total).toBe(60 + 10 + 8);
    expect(budget.census()).toMatchObject({ staticActive: 60, dynamicActive: 4 });
  });

  it('forced to 8: the three.js-visible total is 8, the viewer light keeps its slot, dynamic lights first, then the nearest statics', () => {
    const { root, statics, dynamics, viewer } = pool(70, 4);
    const budget = new DatLightBudget(root, { fixedLightCount: true });
    budget.registerExternalLight(viewer);
    budget.totalOverride = 8;
    budget.update(new THREE.Vector3(0, 0, 0), 0, MAX);
    // what three.js counts: every visible point light under the root
    let seen = 0; root.traverseVisible((o) => { if ((o as THREE.PointLight).isPointLight) seen++; });
    expect(seen).toBe(8);
    expect(budget.census()).toMatchObject({ staticActive: 3, dynamicActive: 4, total: 8 });
    expect(dynamics.every((l) => l.visible)).toBe(true);
    expect(statics.map((l) => l.visible)).toEqual(statics.map((_, i) => i < 3)); // the 3 nearest
    // lifting the override puts the full pool and the old total back
    budget.totalOverride = null;
    budget.update(new THREE.Vector3(0, 0, 0), 1, MAX);
    expect(budget.census().total).toBe(78);
    expect(budget.activeCount).toBe(64);
  });

  it('forced total below what the externals already take leaves no DAT light and still pads to the forced total', () => {
    const { root, viewer } = pool(5, 2);
    const budget = new DatLightBudget(root, { fixedLightCount: true });
    budget.registerExternalLight(viewer);
    budget.totalOverride = 1;
    budget.update(new THREE.Vector3(), 0, MAX);
    expect(budget.activeCount).toBe(0);
    expect(budget.census().total).toBe(1);
  });

  it('forced to a total ABOVE the pool pads with fillers up to it (the total is the forced number, not the pool size)', () => {
    const { root, viewer } = pool(3, 0);
    const budget = new DatLightBudget(root, { fixedLightCount: true });
    budget.registerExternalLight(viewer);
    budget.totalOverride = 8;
    budget.update(new THREE.Vector3(), 0, MAX);
    expect(budget.census()).toMatchObject({ staticActive: 3, dynamicActive: 0, fillers: 4, total: 8 });
  });
});

describe('filler skip: the zero-intensity fillers carry distance 0 so the light loop rejects them, and the light count never moves', () => {
  function pool(nStatic: number): { root: THREE.Group; statics: THREE.PointLight[]; viewer: THREE.PointLight } {
    const root = new THREE.Group();
    const statics = Array.from({ length: nStatic }, (_, i) => datLight(i + 1, { parent: root }));
    const viewer = new THREE.PointLight(0xffffff, 1, 10, 1);
    root.add(viewer);
    root.updateMatrixWorld(true);
    return { root, statics, viewer };
  }
  const MAX = { maxStaticLights: 60, maxDynamicLights: 10 };
  const fillers = (root: THREE.Object3D): THREE.PointLight[] => {
    const out: THREE.PointLight[] = [];
    root.traverse((o) => { if (o.userData.datLightFiller) out.push(o as THREE.PointLight); });
    return out;
  };
  const visiblePointLights = (root: THREE.Object3D): number => {
    let n = 0; root.traverseVisible((o) => { if ((o as THREE.PointLight).isPointLight) n++; });
    return n;
  };
  const restore = (): void => setFillerSkipEnabled(true);

  it('on by default; every visible filler is black, zero intensity and distance 0, and the skipped count is the visible filler count', () => {
    try {
      expect(fillerSkipEnabled()).toBe(true);
      expect(fillerLightDistance()).toBe(0);
      const { root, viewer } = pool(15);
      const budget = new DatLightBudget(root, { fixedLightCount: true });
      budget.registerExternalLight(viewer);
      budget.update(new THREE.Vector3(), 0, MAX);
      const all = fillers(root);
      expect(all.length).toBeGreaterThan(0);
      for (const f of all) expect([f.intensity, f.color.getHex(), f.distance]).toEqual([0, 0, 0]);
      expect(budget.fillerSkippedCount).toBe(fillerCount(root));
      expect(budget.fillerSkippedCount).toBe(60 + 10 + 8 - 15 - 1);
    } finally { restore(); }
  });

  it('real DAT lights are untouched: their distance stays the value they were authored with', () => {
    try {
      const { root, statics, viewer } = pool(15);
      const budget = new DatLightBudget(root, { fixedLightCount: true });
      budget.registerExternalLight(viewer);
      budget.update(new THREE.Vector3(), 0, MAX);
      for (const l of statics) expect([l.visible, l.distance]).toEqual([true, 10]);
      expect(viewer.distance).toBe(10);
    } finally { restore(); }
  });

  it('the switch off puts every filler back to distance 1 on the next update, and the point-light count three.js keys its programs on does not change either way', () => {
    try {
      const { root, viewer } = pool(15);
      const budget = new DatLightBudget(root, { fixedLightCount: true });
      budget.registerExternalLight(viewer);
      budget.update(new THREE.Vector3(), 0, MAX);
      const on = { seen: visiblePointLights(root), total: budget.census().total, fillers: budget.census().fillers };
      setFillerSkipEnabled(false);
      budget.update(new THREE.Vector3(), 1, MAX);
      expect(fillers(root).every((f) => f.distance === 1)).toBe(true);
      expect(budget.fillerSkippedCount).toBe(0);
      const off = { seen: visiblePointLights(root), total: budget.census().total, fillers: budget.census().fillers };
      expect(off).toEqual(on);
      expect(on.seen).toBe(60 + 10 + 8);
      setFillerSkipEnabled(true);
      budget.update(new THREE.Vector3(), 2, MAX);
      expect(fillers(root).every((f) => f.distance === 0)).toBe(true);
      expect(visiblePointLights(root)).toBe(on.seen);
    } finally { restore(); }
  });

  it('a filler created while the switch is off carries distance 1, and flipping on later reaches it', () => {
    try {
      setFillerSkipEnabled(false);
      const { root, viewer } = pool(5);
      const budget = new DatLightBudget(root, { fixedLightCount: true });
      budget.registerExternalLight(viewer);
      budget.update(new THREE.Vector3(), 0, MAX);
      expect(fillers(root).length).toBeGreaterThan(0);
      expect(fillers(root).every((f) => f.distance === 1)).toBe(true);
      setFillerSkipEnabled(true);
      budget.update(new THREE.Vector3(), 1, MAX);
      expect(fillers(root).every((f) => f.distance === 0)).toBe(true);
    } finally { restore(); }
  });

  it('a hidden filler (one the pool no longer needs) is not counted as skipped', () => {
    try {
      const { root, statics, viewer } = pool(15);
      const budget = new DatLightBudget(root, { fixedLightCount: true });
      budget.registerExternalLight(viewer);
      budget.update(new THREE.Vector3(), 0, MAX);
      const before = budget.fillerSkippedCount;
      for (const l of statics.slice(0, 5)) l.parent!.remove(l); // five fewer real lights: five more visible fillers
      budget.update(new THREE.Vector3(), 1, MAX);
      expect(budget.fillerSkippedCount).toBe(before + 5);
      expect(budget.fillerSkippedCount).toBe(fillerCount(root));
    } finally { restore(); }
  });
});
