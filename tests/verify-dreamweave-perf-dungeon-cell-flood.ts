/**
 * DreamWeave perf (perf/dungeon-cell-flood, `?dungeoncellflood=`, dreamweave/perf/dungeonCellFlood.ts): in a dungeon the streamed cell groups draw only when
 * the portal flood from the CAMERA's cell reaches them (retail PView::DrawCells), plus the player's own cell. Pinned on what the draw receives: the set of
 * cell groups visible at render time, between apply() and restore(), with the flood from dreamweave/perf/unreachedCells.ts (synthetic portal data, no dats).
 *
 *   - the PVS-visible cells the flood does not reach are hidden for the draw only and visible again after; the player's own cell stays;
 *   - a cell the PVS hid but the flood reaches (the camera in a neighbouring cell) is shown for the draw;
 *   - every missing input leaves the PVS rule alone: switch off, not in a dungeon, no flood answer, an empty answer, and a rule that would leave nothing drawn;
 *   - the flood runs for this consumer with the objects switch off (the shared `enabled` input).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import { OffscreenObjects, isOffscreenSuppressed, setOffscreenObjectsOverride } from '../packages/renderer/src/dreamweave/perf/offscreenObjects.js';
import { UnreachedEmitters, setUnreachedEmittersOverride } from '../packages/renderer/src/dreamweave/perf/unreachedEmitters.js';
import { installHiddenSubtreeMatrixSkip, refreshSubtree, setVisibleQuiet } from '../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js';
import { DungeonCellFlood, OncePerFrame, cellDrawnWithFlood, objectFloodCell, playerCellForFlood, setDungeonCellFloodOverride, trackDungeonCell } from '../packages/renderer/src/dreamweave/perf/dungeonCellFlood.js';
import { HOLD_CAMERA_CELL_FRAMES, UnreachedFlood, createDungeonCameraCell, setUnreachedObjectsOverride } from '../packages/renderer/src/dreamweave/perf/unreachedCells.js';
import type { CellPortalData } from '../packages/renderer/src/scene/IndoorView.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { OVERLAP_EPSILON, boxesOverlap, cellStaticSpill, worldBoxOfPart, type Box, type SpillSources } from '../packages/renderer/src/world/cellStaticSpill.js';
import { DegradeLod, INVALID_DID, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { SceneryInstancer } from '../packages/renderer/src/terrain/SceneryInstancer.js';
import { SceneryInstancePool } from '../packages/renderer/src/terrain/SceneryInstancePool.js';
import type { GfxObjLOD } from '@ac/dat-parser';

/** The landblock prefix is 0 here: cellPortalGraph offsets portal positions by the cell id's landblock bytes, and the fixture's positions are plain. */
const LB = 0;
const A = 0x100, B = 0x101, C = 0x102, D = 0x103;
const quad = (x: number): { x: number; y: number; z: number }[] => [{ x, y: -1, z: 0 }, { x, y: 1, z: 0 }, { x, y: 1, z: 2 }, { x, y: -1, z: 2 }];
/** Cells in a row along AC +x: A | x=10 | B | x=20 | C, and D alone far off (no portal reaches it). The quad's normal is +x: open from -x with flags 0, from +x with flags 2. */
const PORTALS: Record<number, { x: number; flags: number; other: number }[]> = {
  [A]: [{ x: 10, flags: 0, other: B }],
  [B]: [{ x: 10, flags: 2, other: A }, { x: 20, flags: 0, other: C }],
  [C]: [{ x: 20, flags: 2, other: B }],
  [D]: [],
};
function cellData(cellId: number): CellPortalData | null {
  const ps = PORTALS[cellId & 0xffff];
  if (!ps) return null;
  const vertices = new Map<number, { origin: { x: number; y: number; z: number } }>();
  const polygons = new Map<number, { vertexIndices: number[] }>();
  const cellPortals: { flags: number; polygonId: number; otherCellId: number }[] = [];
  let vi = 0;
  ps.forEach((p, i) => {
    const idx: number[] = [];
    for (const v of quad(p.x)) { vertices.set(vi, { origin: v }); idx.push(vi++); }
    polygons.set(i, { vertexIndices: idx });
    cellPortals.push({ flags: p.flags, polygonId: i, otherCellId: p.other });
  });
  return { cellStruct: { vertexArray: { vertices }, polygons }, position: { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, outsidePortalPolygonIds: [], cellPortals } as unknown as CellPortalData;
}

/** A camera in cell A (AC x = 5), looking toward the doorways (+X) or away. */
function cameraIn(look: 'toward' | 'away', x = 5): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500);
  cam.position.set(x, 1, 0);
  cam.lookAt(look === 'toward' ? 50 : -50, 1, 0);
  cam.updateMatrixWorld();
  return cam;
}

/** The streamed cell groups, all visible as applyPortalVisibility leaves them unless `pvsHidden` lists some. */
function cellGroups(pvsHidden: number[] = [], ids: number[] = [A, B, C, D]): Map<number, THREE.Group> {
  const m = new Map<number, THREE.Group>();
  for (const c of ids) { const g = new THREE.Group(); g.name = `cell_${c.toString(16)}`; g.visible = !pvsHidden.includes(c); m.set(LB | c, g); }
  return m;
}
const visibleIds = (m: Map<number, THREE.Group>): number[] => [...m].filter(([, g]) => g.visible).map(([id]) => id & 0xffff).sort();

interface Rig { rule: DungeonCellFlood; cells: Map<number, THREE.Group>; flood: UnreachedFlood; state: { camCell: number; player: number; active: boolean }; drawn: number[][] }
function rig(over: { pvsHidden?: number[]; ids?: number[]; reached?: (cam: THREE.Camera) => ReadonlySet<number> | null; spill?: Record<number, readonly number[]> } = {}): Rig {
  const cells = cellGroups(over.pvsHidden, over.ids);
  const state = { camCell: A, player: LB | A, active: true };
  const flood = new UnreachedFlood({ cameraCell: () => LB | state.camCell, visibleCells: () => [A, B, C], cellData, enabled: () => true });
  const rule = new DungeonCellFlood({
    cells: () => cells,
    reached: over.reached ? over.reached : (cam) => flood.reachedCells(cam),
    active: () => state.active,
    playerCell: () => state.player,
    spill: (c) => over.spill?.[c & 0xffff] ?? null,
  });
  return { rule, cells, flood, state, drawn: [] };
}
/** One frame as the page runs it: apply, the world draw (records what is visible), restore. */
function frame(r: Rig, cam: THREE.Camera, draw: () => void = () => undefined): void {
  r.rule.apply(cam);
  r.drawn.push(visibleIds(r.cells));
  try { draw(); } finally { r.rule.restore(); }
}

beforeEach(() => { setDungeonCellFloodOverride(true); });
afterEach(() => { setDungeonCellFloodOverride(null); setUnreachedObjectsOverride(null); });

describe('DungeonCellFlood: what the world draw sees', () => {
  it('facing the doorways draws the cells in line and not the unconnected one; facing away only the camera cell; all restored after each draw', () => {
    const r = rig();
    frame(r, cameraIn('toward'));
    expect(r.drawn[0]).toEqual([A, B, C]);
    expect(visibleIds(r.cells)).toEqual([A, B, C, D]);
    frame(r, cameraIn('away'));
    expect(r.drawn[1]).toEqual([A]);
    expect(visibleIds(r.cells)).toEqual([A, B, C, D]);
    expect([r.rule.hiddenLast, r.rule.shownLast]).toEqual([3, 0]);
  });

  it('the player\'s own cell always draws, even when the camera\'s flood does not reach it (the boom ended behind a wall)', () => {
    const r = rig();
    r.state.player = 0x00070000 | D; // the page's cell id carries the landblock; only the cell index (low 16 bits) names the group
    frame(r, cameraIn('away'));
    expect(r.drawn[0]).toEqual([A, D]);
  });

  it('a cell the PVS hid but the camera\'s flood reaches is drawn for the frame (the camera in a neighbouring cell), and hidden again after', () => {
    const r = rig({ pvsHidden: [B, C] });
    r.state.player = LB | A; // the player's PVS lacks B and C
    frame(r, cameraIn('toward'));
    expect(r.drawn[0]).toEqual([A, B, C]);
    expect(visibleIds(r.cells)).toEqual([A, D]);
    expect([r.rule.hiddenLast, r.rule.shownLast]).toEqual([1, 2]); // D hidden, B and C shown
  });

  it('draws what the camera cell\'s flood reaches, not what the player\'s cell would: the camera in B facing +x draws B and C only', () => {
    const r = rig();
    r.state.camCell = B; r.state.player = LB | A;
    frame(r, cameraIn('toward', 15));
    expect(r.drawn[0]).toEqual([A, B, C]); // B and C from the camera's flood, A kept as the player's cell
    r.state.player = LB | B;
    frame(r, cameraIn('toward', 15));
    expect(r.drawn[1]).toEqual([B, C]);
  });

  it('leaves the PVS rule alone: switch off, not in a dungeon, no flood answer, an empty answer', () => {
    const off = rig();
    setDungeonCellFloodOverride(false);
    frame(off, cameraIn('away'));
    expect(off.drawn[0]).toEqual([A, B, C, D]);
    setDungeonCellFloodOverride(true);
    const out = rig(); out.state.active = false;
    frame(out, cameraIn('away'));
    expect(out.drawn[0]).toEqual([A, B, C, D]);
    const none = rig({ reached: () => null });
    frame(none, cameraIn('away'));
    expect(none.drawn[0]).toEqual([A, B, C, D]);
    const empty = rig({ reached: () => new Set() });
    frame(empty, cameraIn('away'));
    expect(empty.drawn[0]).toEqual([A, B, C, D]);
    expect([off, out, none, empty].map((x) => x.rule.applied)).toEqual([0, 0, 0, 0]);
  });

  it('stands down rather than draw nothing: the flood\'s cells are not streamed and the player\'s cell is not either', () => {
    const r = rig({ ids: [C, D], reached: () => new Set([A]) });
    r.state.player = LB | B;
    frame(r, cameraIn('away'));
    expect(r.drawn[0]).toEqual([C, D]);
    expect(r.rule.blackGuard).toBe(1);
    expect(r.rule.applied).toBe(0);
  });

  it('restores what it changed when the draw throws, and a second apply restores the first', () => {
    const r = rig();
    expect(() => frame(r, cameraIn('away'), () => { throw new Error('draw'); })).toThrow('draw');
    expect(visibleIds(r.cells)).toEqual([A, B, C, D]);
    r.rule.apply(cameraIn('away'));
    r.rule.apply(cameraIn('toward')); // no restore between: the first apply is undone before the second
    expect(visibleIds(r.cells)).toEqual([A, B, C]);
    expect([r.rule.hiddenLast, r.rule.shownLast]).toEqual([1, 0]); // D hidden by this apply, counted from the restored state
    r.rule.restore();
    expect(visibleIds(r.cells)).toEqual([A, B, C, D]);
  });

  it('a group the PVS hid and the flood does not reach stays hidden and is not put back as visible by restore', () => {
    const r = rig({ pvsHidden: [D] });
    frame(r, cameraIn('away'));
    expect(r.drawn[0]).toEqual([A]);
    expect(visibleIds(r.cells)).toEqual([A, B, C]);
  });

  it('lastReached follows the last applied frame (server objects use it for cells the PVS hid) and clears when none applied', () => {
    const r = rig({ pvsHidden: [B, C] });
    expect(r.rule.lastReached(LB | B)).toBe(false);
    frame(r, cameraIn('toward'));
    expect([A, B, C, D].map((c) => r.rule.lastReached(LB | c))).toEqual([true, true, true, false]);
    setDungeonCellFloodOverride(false);
    frame(r, cameraIn('toward'));
    expect(r.rule.lastReached(LB | B)).toBe(false);
  });
});

/** What three.js would collect from a root: every drawable (mesh, instanced mesh, line, points, sprite) and the lights under visible ancestors (Object3D.traverseVisible). */
function collect(root: THREE.Object3D): { meshes: THREE.Object3D[]; lights: THREE.Object3D[] } {
  const meshes: THREE.Object3D[] = [], lights: THREE.Object3D[] = [];
  root.traverseVisible((o) => {
    const f = o as THREE.Object3D & { isMesh?: boolean; isLine?: boolean; isPoints?: boolean; isSprite?: boolean; isLight?: boolean };
    if (f.isMesh || f.isLine || f.isPoints || f.isSprite) meshes.push(o); else if (f.isLight) lights.push(o);
  });
  return { meshes, lights };
}
/** A stab object: a mesh and, for a lamp, a point light, as EnvCellRenderer builds them. */
function stab(g: THREE.Object3D, name: string, lamp: boolean): { obj: THREE.Group; mesh: THREE.Mesh; light: THREE.PointLight | null } {
  const obj = new THREE.Group(); obj.name = name;
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)); mesh.name = `${name}-mesh`; obj.add(mesh);
  let light: THREE.PointLight | null = null;
  if (lamp) { light = new THREE.PointLight(0xffffff, 1, 10); light.userData.datLight = true; obj.add(light); }
  g.add(obj);
  return { obj, mesh, light };
}

/** The two phases as the page runs them: the group pass, then (after the LODs) the lit cells' drawables. */
function bothPhases(r: Rig, cam: THREE.Camera): void { r.rule.apply(cam); r.rule.hideLitDrawables(); }

describe('DungeonCellFlood: lights in hidden cells', () => {
  it('a hidden cell that carries a lamp keeps its lights and loses its drawables; a hidden cell without lights is hidden as a group; both come back', () => {
    const r = rig();
    const lamp = stab(r.cells.get(LB | D)!, 'lamp', true);        // D: not reached from A facing away, has a lamp
    const plain = stab(r.cells.get(LB | C)!, 'crate', false);     // C: not reached facing away, no light
    const here = stab(r.cells.get(LB | A)!, 'hall', true);        // A: the camera cell, drawn
    bothPhases(r, cameraIn('away'));
    const dDraw = collect(r.cells.get(LB | D)!), cDraw = collect(r.cells.get(LB | C)!), aDraw = collect(r.cells.get(LB | A)!);
    expect(dDraw.lights).toEqual([lamp.light]);   // the lamp still lights what is drawn
    expect(dDraw.meshes).toEqual([]);              // its furniture is not drawn
    expect(r.cells.get(LB | C)!.visible).toBe(false);
    expect(cDraw.meshes).toEqual([]);
    expect(aDraw.meshes).toEqual([here.mesh]);
    expect(aDraw.lights).toEqual([here.light]);
    expect(r.rule.litKeptLast).toBe(1);
    expect(r.rule.hiddenLast).toBe(3); // B (empty), C and D
    r.rule.restore();
    expect(lamp.mesh.visible && plain.mesh.visible && r.cells.get(LB | C)!.visible && r.cells.get(LB | D)!.visible).toBe(true);
    expect(collect(r.cells.get(LB | D)!).meshes).toEqual([lamp.mesh]);
  });

  it('phase 2 reports what it cost: hideFrames and hideMs* count only frames with lit hidden cells, hideMsLast is 0 on a frame without any', () => {
    const cells = cellGroups();
    stab(cells.get(LB | D)!, 'lamp', true);
    const ticks: number[] = [];
    const rule = new DungeonCellFlood({ cells: () => cells, reached: () => new Set([A]), active: () => true, playerCell: () => LB | A, spill: () => null, now: () => ticks.shift()! });
    expect([rule.hideFrames, rule.hideMsLast, rule.hideMsTotal, rule.hideMsMax]).toEqual([0, 0, 0, 0]);
    ticks.push(10, 12.5);                                    // phase 2 of frame 1 takes 2.5 ms
    rule.apply(cameraIn('away')); rule.hideLitDrawables(); rule.restore();
    ticks.push(20, 21);                                      // frame 2: 1 ms
    rule.apply(cameraIn('away')); rule.hideLitDrawables(); rule.restore();
    expect([rule.hideFrames, rule.hideMsLast, rule.hideMsMax, rule.hideMsTotal]).toEqual([2, 1, 2.5, 3.5]);
    rule.apply(cameraIn('away')); rule.restore(); rule.hideLitDrawables();   // restore emptied the list: no walk, no clock read, last = 0
    expect([rule.hideFrames, rule.hideMsLast, rule.hideMsTotal]).toEqual([2, 0, 3.5]);
    const calm = rig();                                      // no lamp cells: nothing to walk, nothing counted (default clock)
    bothPhases(calm, cameraIn('away')); calm.rule.restore();
    expect([calm.rule.hideFrames, calm.rule.hideMsLast]).toEqual([0, 0]);
  });

  it('apply alone leaves a lamp cell\'s drawables alone (the LODs run before phase 2); hideLitDrawables hides them; without apply it does nothing', () => {
    const r = rig();
    const lamp = stab(r.cells.get(LB | D)!, 'lamp', true);
    r.rule.hideLitDrawables();                        // no apply yet: nothing is lit-hidden
    expect(lamp.mesh.visible).toBe(true);
    r.rule.apply(cameraIn('away'));
    expect(collect(r.cells.get(LB | D)!).meshes).toEqual([lamp.mesh]);
    r.rule.hideLitDrawables();
    expect(collect(r.cells.get(LB | D)!).meshes).toEqual([]);
    r.rule.restore();
    r.rule.hideLitDrawables();                        // after restore: the list is empty again
    expect(lamp.mesh.visible).toBe(true);
  });

  it('a lamp cell the PVS already hid stays hidden whole (nothing of it is drawn or lit) and restore leaves it so', () => {
    const r = rig({ pvsHidden: [D] });
    const lamp = stab(r.cells.get(LB | D)!, 'lamp', true);
    bothPhases(r, cameraIn('away'));
    expect(r.cells.get(LB | D)!.visible).toBe(false);
    expect(collect(r.cells.get(LB | D)!)).toEqual({ meshes: [], lights: [] });
    r.rule.restore();
    expect(r.cells.get(LB | D)!.visible).toBe(false);
    expect(lamp.mesh.visible).toBe(true);
  });

  it('a lamp cell the flood reaches draws everything (mesh and light)', () => {
    const r = rig();
    const lamp = stab(r.cells.get(LB | B)!, 'lamp', true);
    bothPhases(r, cameraIn('toward'));
    const d = collect(r.cells.get(LB | B)!);
    expect([d.meshes, d.lights]).toEqual([[lamp.mesh], [lamp.light]]);
    r.rule.restore();
  });

  it('restores the drawables of a lamp cell when the draw throws, and a drawable the page had hidden stays hidden', () => {
    const r = rig();
    const lamp = stab(r.cells.get(LB | D)!, 'lamp', true);
    const other = stab(r.cells.get(LB | D)!, 'ghost', false); other.mesh.visible = false; // hidden by something else
    expect(() => r.rule.run(cameraIn('away'), () => { r.rule.hideLitDrawables(); throw new Error('draw'); })).toThrow('draw');
    expect(lamp.mesh.visible).toBe(true);
    expect(other.mesh.visible).toBe(false);
  });

  /** One of each drawable kind under a stab object of a lamp cell, as an emitter / debug line / batch would be. */
  function allKinds(g: THREE.Object3D): { kinds: THREE.Object3D[]; light: THREE.PointLight } {
    const obj = new THREE.Group(); g.add(obj);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    const line = new THREE.Line(new THREE.BufferGeometry());
    const points = new THREE.Points(new THREE.BufferGeometry());
    const sprite = new THREE.Sprite();
    const batch = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), undefined, 4);
    const light = new THREE.PointLight(0xffffff, 1, 10); light.userData.datLight = true;
    obj.add(mesh, line, points, sprite, light); g.add(batch);
    return { kinds: [mesh, line, points, sprite, batch], light };
  }

  it('a hidden lamp cell hides a mesh, a line, points, a sprite and an instanced batch, keeps its light, and restore puts all five back', () => {
    const r = rig();
    const { kinds, light } = allKinds(r.cells.get(LB | D)!);
    bothPhases(r, cameraIn('away'));
    const d = collect(r.cells.get(LB | D)!);
    expect([d.meshes.length, d.lights]).toEqual([0, [light]]);
    for (const k of kinds) expect(k.visible, k.type).toBe(false);
    r.rule.restore();
    for (const k of kinds) expect(k.visible, k.type).toBe(true);
    expect(collect(r.cells.get(LB | D)!).meshes.length).toBe(5);
  });

  it('a drawable added to a lamp cell, directly or below a stab object, after the first frame is hidden by the next phase 2 (no cache holds it)', () => {
    const r = rig();
    const lamp = stab(r.cells.get(LB | D)!, 'lamp', true);
    bothPhases(r, cameraIn('away')); r.rule.restore();
    const batch = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)); r.cells.get(LB | D)!.add(batch);   // direct child
    const deep = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)); lamp.obj.add(deep);                 // below the stab object: no child count of the group changes
    bothPhases(r, cameraIn('away'));
    expect(collect(r.cells.get(LB | D)!).meshes).toEqual([]);
    expect(collect(r.cells.get(LB | D)!).lights).toEqual([lamp.light]);
    r.rule.restore();
    expect(batch.visible && deep.visible && lamp.mesh.visible).toBe(true);
  });

  it('a light added as a direct child of a cell cached as unlit is noticed on the very next frame (the child count changed): the group is kept, not hidden whole', () => {
    const r = rig();
    const crate = stab(r.cells.get(LB | D)!, 'crate', false);
    bothPhases(r, cameraIn('away'));
    expect(r.cells.get(LB | D)!.visible).toBe(false);          // unlit: hidden whole
    r.rule.restore();
    const lamp = new THREE.PointLight(0xffffff, 1, 10); r.cells.get(LB | D)!.add(lamp);
    bothPhases(r, cameraIn('away'));
    expect(r.cells.get(LB | D)!.visible).toBe(true);            // now lit: the group stays, so the lamp stays collected
    expect(collect(r.cells.get(LB | D)!)).toEqual({ meshes: [], lights: [lamp] });
    r.rule.restore();
    expect(crate.mesh.visible).toBe(true);
  });

  it('a lamp added UNDER an existing stab object of a cell cached as unlit is noticed within refreshFrames: the group is then kept visible, not hidden whole', () => {
    const cells = cellGroups();
    const hallStab = stab(cells.get(LB | D)!, 'crate', false);
    const rule = new DungeonCellFlood({ cells: () => cells, reached: () => new Set([A]), active: () => true, playerCell: () => LB | A, spill: () => null, refreshFrames: 3 });
    rule.apply(cameraIn('away')); rule.hideLitDrawables(); rule.restore();
    expect(cells.get(LB | D)!.visible).toBe(true);
    const deep = new THREE.PointLight(0xffffff, 1, 10); hallStab.obj.add(deep);   // deeper than the group's direct children: its child count is unchanged
    let kept = -1;
    for (let i = 0; i < 40 && kept < 0; i++) {
      rule.apply(cameraIn('away')); rule.hideLitDrawables();
      if (cells.get(LB | D)!.visible) kept = i;      // group stays visible = the lamp cell path
      expect(collect(cells.get(LB | D)!).meshes).toEqual([]);
      rule.restore();
    }
    expect(kept).toBeGreaterThanOrEqual(0);
    expect(kept).toBeLessThanOrEqual(3 + 32);       // refreshFrames plus the stagger
  });
});

describe('DungeonCellFlood: writes by the furniture LODs between the phases', () => {
  it('a mesh the LOD hid keeps its flag after restore; a holder created inside the window and an unrecorded batch published visible are hidden for the draw and visible again after', () => {
    const r = rig();
    const lamp = stab(r.cells.get(LB | D)!, 'lamp', true);
    const oldLevel = lamp.mesh;
    const batch = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), undefined, 8); batch.count = 0; batch.visible = false;   // an empty pool batch
    r.cells.get(LB | D)!.add(batch);
    r.rule.apply(cameraIn('away'));
    // the LODs run: level change (DegradeLod.applyLevel / SceneryInstancePool.commit)
    oldLevel.visible = false;
    const holder = new THREE.Group(); const lvl1 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)); holder.add(lvl1); lamp.obj.add(holder);
    batch.count = 2; batch.visible = true;
    r.rule.hideLitDrawables();
    expect(collect(r.cells.get(LB | D)!).meshes).toEqual([]);             // nothing of the lamp cell is drawn, whatever the LODs wrote
    expect(collect(r.cells.get(LB | D)!).lights).toEqual([lamp.light]);
    r.rule.restore();
    expect(oldLevel.visible).toBe(false);                                 // the LOD's decision stands (P1)
    expect(holder.visible && lvl1.visible).toBe(true);                    // the new level is drawn from the next frame on (P2)
    expect(batch.visible && batch.count === 2).toBe(true);                // P3
  });

  it('an empty batch the pool hid (count 0, visible false) stays hidden after restore', () => {
    const r = rig();
    stab(r.cells.get(LB | D)!, 'lamp', true);
    const batch = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), undefined, 8); batch.count = 0; batch.visible = false;
    r.cells.get(LB | D)!.add(batch);
    bothPhases(r, cameraIn('away'));
    r.rule.restore();
    expect(batch.visible).toBe(false);
  });

  // A real DegradeLod and a real SceneryInstancePool write the flags, in the order the page runs them.
  const lodEntry = (gfxObjId: number, min: number, ideal: number, max: number): GfxObjLOD => ({ gfxObjId, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max });
  const PLANT = 0x01000aaa, PLANT_L1 = 0x01000aab;
  const PLANT_CHAIN: DegradeChain = {
    infoId: 0x11000aaa,
    degrades: [lodEntry(PLANT, 0, 10, 20), lodEntry(PLANT_L1, 10, 20, 40), lodEntry(INVALID_DID, 3.4e38, 3.4e38, 3.4e38)],
    levelIds: [PLANT, PLANT_L1, INVALID_DID],
    sortCenter: new THREE.Vector3(),
  };
  const box = (): THREE.Group => { const g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1))); return g; };
  const newLod = (): DegradeLod => {
    const lod = new DegradeLod(null);
    lod.setPrefs({ degradeDistance: 0, adaptiveDegrade: false, adaptiveDegradeBias: 0 });
    lod.setChain(PLANT, PLANT_CHAIN);
    return lod;
  };

  it('a real DegradeLod level change inside a lamp cell: the level-0 mesh the LOD hid stays hidden, the new level\'s holder (built inside the window) is not drawn and shows afterwards', () => {
    const r = rig();
    const lamp = stab(r.cells.get(LB | D)!, 'lamp', true);
    const scene = new THREE.Scene();
    const part = new THREE.Group(); const base = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)); part.add(base);
    lamp.obj.add(part);
    scene.add(r.cells.get(LB | D)!);
    scene.updateMatrixWorld(true);
    const lod = newLod();
    expect(lod.attachPart(part, PLANT, () => box(), lamp.obj)).toBe(true);
    const frame = (viewerX: number): { drawn: THREE.Object3D[]; lights: THREE.Object3D[] } => {
      let seen = { drawn: [] as THREE.Object3D[], lights: [] as THREE.Object3D[] };
      r.rule.run(cameraIn('away'), () => {
        lod.updateParts(new THREE.Vector3(viewerX, 0, 0), scene);
        r.rule.hideLitDrawables();
        const c = collect(r.cells.get(LB | D)!); seen = { drawn: c.meshes, lights: c.lights };
      });
      return seen;
    };
    lamp.obj.position.set(0, 0, 0);
    expect(frame(-5)).toEqual({ drawn: [], lights: [lamp.light] });     // level 0 (5 m)
    expect(base.visible).toBe(true);
    expect(frame(-15)).toEqual({ drawn: [], lights: [lamp.light] });    // level 1 (15 m): the holder is built inside this window
    const holder = part.children.find((c) => c.name === 'lod_1');
    expect(holder, 'the level-1 holder exists below the stab object').toBeTruthy();
    expect(base.visible, 'the LOD hid the level-0 mesh; restore must not bring it back').toBe(false);
    expect(holder!.visible, 'the new level shows after the frame').toBe(true);
    // the next frame, still level 1: nothing of the cell is drawn, the flags are the LOD's
    expect(frame(-15)).toEqual({ drawn: [], lights: [lamp.light] });
    expect([base.visible, holder!.visible]).toEqual([false, true]);
    // outside the window the cell shows the LOD's state: the lamp's own mesh and the level-1 holder's mesh, not the level-0 base
    const shown = collect(r.cells.get(LB | D)!).meshes;
    expect(shown).toContain(holder!.children[0]);
    expect(shown).not.toContain(base);
  });

  it('a real SceneryInstancePool level change inside a lamp cell: the new level\'s batch is not drawn in the frame and is visible afterwards, the old one stays empty and hidden', () => {
    const r = rig();
    const lamp = stab(r.cells.get(LB | D)!, 'lamp', true);
    const group = r.cells.get(LB | D)!;
    const lod = newLod();
    const inst = new SceneryInstancer({ createMesh: () => box() }, { loadSetupModel: () => null });
    const pool = new SceneryInstancePool(inst, 'scn', (m) => group.add(m), (m) => group.remove(m), { lod, landCells: false });
    pool.updateLod(new THREE.Vector3(10, 0, 0));
    pool.addBlock(1, [{ objId: PLANT, matrix: new THREE.Matrix4().makeTranslation(15, 0, 0) }]);
    const frame = (viewerX: number): THREE.Object3D[] => {
      let drawn: THREE.Object3D[] = [];
      r.rule.run(cameraIn('away'), () => { pool.updateLod(new THREE.Vector3(viewerX, 0, 0)); r.rule.hideLitDrawables(); drawn = collect(group).meshes; });
      return drawn;
    };
    expect(frame(10)).toEqual([]);                       // 5 m: level 0
    const levelOf = (): Record<string, number> => Object.fromEntries([...group.children].filter((c) => (c as THREE.InstancedMesh).isInstancedMesh).map((c) => [c.name, (c as THREE.InstancedMesh).visible ? (c as THREE.InstancedMesh).count : -1]));
    const before = levelOf();
    expect(Object.values(before).some((n) => n > 0)).toBe(true);
    expect(frame(0)).toEqual([]);                        // 15 m: level 1 publishes inside the window
    const after = Object.values(levelOf());
    expect(after.filter((n) => n > 0).length).toBe(1);   // exactly one batch drawn afterwards: the new level
    expect(lamp.light!.visible).toBe(true);
  });
});

describe('DungeonCellFlood.run', () => {
  it('run applies, calls the draw, and restores even when the draw throws or the flood throws; the error propagates', () => {
    const r = rig();
    const seen: number[][] = [];
    r.rule.run(cameraIn('away'), () => { seen.push(visibleIds(r.cells)); });
    expect(seen).toEqual([[A]]);
    expect(visibleIds(r.cells)).toEqual([A, B, C, D]);
    expect(() => r.rule.run(cameraIn('away'), () => { throw new Error('draw'); })).toThrow('draw');
    expect(visibleIds(r.cells)).toEqual([A, B, C, D]);
    const boom = rig({ reached: () => { throw new Error('flood'); } });
    expect(() => boom.rule.run(cameraIn('away'), () => undefined)).toThrow('flood');
    expect(visibleIds(boom.cells)).toEqual([A, B, C, D]);
  });
});

describe('the page wiring helpers', () => {
  it('playerCellForFlood: the live dungeon cell while in a dungeon, 0 otherwise (a stale id exempts nothing)', () => {
    expect(playerCellForFlood(true, 0x59500131)).toBe(0x59500131);
    expect(playerCellForFlood(false, 0x59500131)).toBe(0);
    expect(objectFloodCell(0x131, playerCellForFlood(false, 0x59500131))).toBe(0x131);   // not in a dungeon: the object keeps its cell
    expect(objectFloodCell(0x131, playerCellForFlood(true, 0x59500131))).toBe(0);
  });
  it('cellDrawnWithFlood: a PVS-hidden cell the last flood reached draws; undefined and drawn answers stay', () => {
    expect(cellDrawnWithFlood(false, true)).toBe(true);
    expect(cellDrawnWithFlood(false, false)).toBe(false);
    expect(cellDrawnWithFlood(true, false)).toBe(true);
    expect(cellDrawnWithFlood(true, true)).toBe(true);
    expect(cellDrawnWithFlood(undefined, true)).toBeUndefined();
    expect(cellDrawnWithFlood(undefined, false)).toBeUndefined();
  });
  it('trackDungeonCell: a found different cell moves the player cell, the same cell and a failed lookup (0) keep it', () => {
    expect(trackDungeonCell(0x59500130, 0x5950012d)).toBe(0x59500130);
    expect(trackDungeonCell(0x5950012d, 0x5950012d)).toBe(0x5950012d);
    expect(trackDungeonCell(0, 0x5950012d)).toBe(0x5950012d);
    expect(trackDungeonCell(0x59500130, 0)).toBe(0x59500130);
  });
  it('OncePerFrame computes once per tick for any number of consumers, and again after tick()', () => {
    const f = new OncePerFrame<number>();
    let n = 0;
    expect([f.get(() => ++n), f.get(() => ++n), f.get(() => ++n)]).toEqual([1, 1, 1]);
    f.tick();
    expect([f.get(() => ++n), f.get(() => ++n)]).toEqual([2, 2]);
    f.tick(); f.tick();
    expect(f.get(() => ++n)).toBe(3);
  });
  it('a null answer is also taken once per frame (a failing flood is not retried by the second consumer)', () => {
    const f = new OncePerFrame<ReadonlySet<number> | null>();
    let n = 0;
    const compute = (): null => { n++; return null; };
    f.get(compute); f.get(compute);
    expect(n).toBe(1);
  });
});

describe('createDungeonCameraCell: the held camera cell across a teleport', () => {
  const mk = () => {
    const st = { lb: 0x59500000 | A, found: A, inDungeon: true };
    const cam = new THREE.PerspectiveCamera();
    const cell = createDungeonCameraCell({ inDungeon: () => st.inDungeon, findCell: () => st.found, landblockId: () => st.lb });
    return { st, cam, cell };
  };
  it('holds the last cell while the lookup misses, across a player cell change inside the landblock', () => {
    const { st, cam, cell } = mk();
    expect(cell(cam)).toBe(A);
    st.found = 0; st.lb = 0x59500000 | B;
    expect(cell(cam)).toBe(A);
  });
  it('reset() forgets the hold: after a teleport inside the landblock a missed lookup answers 0, not the cell held from before; a hit after it still resolves', () => {
    const { st, cam, cell } = mk();
    expect(cell(cam)).toBe(A);
    cell.reset();
    st.found = 0; st.lb = 0x59500000 | D;
    expect(cell(cam)).toBe(0);
    st.found = D;
    expect(cell(cam)).toBe(D);
  });
  it('the hold still ends by itself after HOLD_CAMERA_CELL_FRAMES misses', () => {
    const { st, cam, cell } = mk();
    cell(cam); st.found = 0;
    for (let i = 0; i < HOLD_CAMERA_CELL_FRAMES; i++) expect(cell(cam)).toBe(A);
    expect(cell(cam)).toBe(0);
  });
});

describe('the shared flood input', () => {
  it('UnreachedFlood answers with the objects switch off when the page says the flood is enabled (the dungeon cells consume it)', () => {
    setUnreachedObjectsOverride(false);
    const objectsOnly = new UnreachedFlood({ cameraCell: () => LB | A, visibleCells: () => [B, C], cellData });
    expect(objectsOnly.reachedCells(cameraIn('toward'))).toBeNull();
    const shared = new UnreachedFlood({ cameraCell: () => LB | A, visibleCells: () => [B, C], cellData, enabled: () => true });
    expect([...shared.reachedCells(cameraIn('toward'))!].sort()).toEqual([A, B, C]);
    const neither = new UnreachedFlood({ cameraCell: () => LB | A, visibleCells: () => [B, C], cellData, enabled: () => false });
    expect(neither.reachedCells(cameraIn('toward'))).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Real portal data: every 6th cell of the dungeon 0x5950 (The Tower, 608 sealed cells, end-of-retail dats), the camera at the cell's centre, four headings.

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
describe.skipIf(!haveDat)('DungeonCellFlood on the real dungeon 0x5950', () => {
  type Ecr = import('../packages/renderer/src/world/EnvCellRenderer').EnvCellRenderer;
  let ecr: Ecr;
  let ids: number[];

  beforeAll(async () => {
    const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { SceneryInstancer } = await import('../packages/renderer/src/terrain/SceneryInstancer.js');
    const { DungeonRenderer } = await import('../packages/renderer/src/world/DungeonRenderer.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
    const mr = new ModelRenderer(portalDb, mf);
    const sr = new SetupModelRenderer(portalDb, mr);
    ecr = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr);
    ecr.setInstancer(new SceneryInstancer(mr, sr));
    const dr = new DungeonRenderer(cellDb, ecr);
    const geo = ((0x5950 << 16) | 0xffff) >>> 0;
    dr.initStream(geo);
    ids = dr.findInteriorCells(geo);
  }, 300_000);

  it('from every 6th cell\'s centre the flood reaches the camera cell, stays inside its PVS, and the rule draws it and cuts the PVS on average', () => {
    setDungeonCellFloodOverride(true);
    const rotate = (q: { w: number; x: number; y: number; z: number }, p: { x: number; y: number; z: number }) => {
      const { w, x, y, z } = q;
      const ix = w * p.x + y * p.z - z * p.y, iy = w * p.y + z * p.x - x * p.z, iz = w * p.z + x * p.y - y * p.x, iw = -x * p.x - y * p.y - z * p.z;
      return { x: ix * w - iw * x - iy * z + iz * y, y: iy * w - iw * y - iz * x + ix * z, z: iz * w - iw * z - ix * y + iy * x };
    };
    let pvsTotal = 0, drawnTotal = 0, runs = 0;
    const bad: string[] = [];
    // Every 6th cell (the whole dungeon is 608; a flood builds a ~200-cell portal graph from the dat per camera cell).
    for (const id of ids.filter((_, i) => i % 6 === 0)) {
      const d = ecr.getCellCollisionData(id);
      const env = ecr.loadEnvCell(id);
      if (!d || !env) { bad.push(`${id.toString(16)}: no data`); continue; }
      const lo = { x: Infinity, y: Infinity, z: Infinity }, hi = { x: -Infinity, y: -Infinity, z: -Infinity };
      for (const v of (d.cellStruct.vertexArray.vertices as Map<number, { origin: { x: number; y: number; z: number } }>).values()) {
        const r = rotate(d.position.orientation, v.origin);
        const p = { x: d.position.origin.x + r.x, y: d.position.origin.y + r.y, z: d.position.origin.z + r.z };
        lo.x = Math.min(lo.x, p.x); lo.y = Math.min(lo.y, p.y); lo.z = Math.min(lo.z, p.z);
        hi.x = Math.max(hi.x, p.x); hi.y = Math.max(hi.y, p.y); hi.z = Math.max(hi.z, p.z);
      }
      // AC (x, y, z) in the cell's landblock frame; cellPortalGraph adds the block offset, three world (x, y, z) = AC (x, z, y).
      const ax = 0x59 * 192 + (lo.x + hi.x) / 2, ay = 0x50 * 192 + (lo.y + hi.y) / 2, az = lo.z + 1.5;
      const pvs = new Set<number>([id & 0xffff, ...env.visibleCells]);
      for (const yaw of [0, Math.PI / 2, Math.PI, 3 * Math.PI / 2]) {
        const cam = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500);
        cam.position.set(ax, az, ay);
        cam.lookAt(ax + Math.cos(yaw) * 20, az, ay + Math.sin(yaw) * 20);
        cam.updateMatrixWorld();
        const flood = new UnreachedFlood({ cameraCell: () => id, visibleCells: (c) => ecr.loadEnvCell(c)?.visibleCells ?? null, cellData: (c) => ecr.getCellCollisionData(c), enabled: () => true });
        const reached = flood.reachedCells(cam);
        if (!reached) { bad.push(`${id.toString(16)} yaw ${yaw}: no answer`); continue; }
        if (!reached.has(id & 0xffff)) bad.push(`${id.toString(16)} yaw ${yaw}: camera cell not reached`);
        for (const c of reached) if (!pvs.has(c)) bad.push(`${id.toString(16)} yaw ${yaw}: reached ${c.toString(16)} outside the PVS`);
        // The rule over the PVS cells as streamed groups: the camera cell draws, nothing outside the flood and the player cell does.
        const groups = new Map<number, THREE.Group>();
        for (const c of pvs) { const g = new THREE.Group(); g.visible = true; groups.set(((id & 0xffff0000) | c) >>> 0, g); }
        const rule = new DungeonCellFlood({ cells: () => groups, reached: () => reached, active: () => true, playerCell: () => id, spill: () => null });
        rule.apply(cam);
        const drawn = [...groups].filter(([, g]) => g.visible).map(([k]) => k & 0xffff);
        if (!drawn.includes(id & 0xffff)) bad.push(`${id.toString(16)} yaw ${yaw}: camera cell not drawn`);
        for (const c of drawn) if (!reached.has(c)) bad.push(`${id.toString(16)} yaw ${yaw}: drew ${c.toString(16)} the flood did not reach`);
        rule.restore();
        pvsTotal += pvs.size; drawnTotal += drawn.length; runs++;
      }
    }
    expect(bad.slice(0, 10)).toEqual([]);
    expect(runs).toBeGreaterThan(300);
    // The rule does something on real data: far fewer cells than the PVS draw on average.
    expect(drawnTotal / pvsTotal).toBeLessThan(0.5);
  }, 300_000);
});

// ---------------------------------------------------------------------------------------------------------------
// Statics that reach into another cell (stairs blink): retail draws an object in every cell it overlaps (CObjCell::add_shadow_part ->
// PView::DrawCells -> DrawObjCell), our group per cell drew a stab only with its owner's group.

describe('DungeonCellFlood: a cell whose statics reach into a reached cell draws', () => {
  it('the owner of a stair that runs into the camera\'s room draws, though the flood from the camera cell (looking away) never reaches it', () => {
    // Cells A | B | C in a row; the camera in A looks away from B. B's statics reach into A (a staircase that is a stab of B and runs down into A).
    const r = rig({ spill: { [B]: [A] } });
    frame(r, cameraIn('away'));
    expect(r.drawn[0]).toEqual([A, B]);
    expect(visibleIds(r.cells)).toEqual([A, B, C, D]);                 // restored
    expect([r.rule.lastReached(LB | A), r.rule.lastReached(LB | B), r.rule.lastReached(LB | C)]).toEqual([true, true, false]);
  });

  it('control: without the spill, the same frame hides B', () => {
    const r = rig();
    frame(r, cameraIn('away'));
    expect(r.drawn[0]).toEqual([A]);
  });

  it('statics that reach into the PLAYER\'s cell count too (the boom stands in a cell the flood does not tie to it), and one that reaches an unreached cell does not', () => {
    const r = rig({ spill: { [C]: [A], [D]: [C] } });
    r.state.player = LB | A;
    frame(r, cameraIn('away'));
    expect(r.drawn[0]).toEqual([A, C]);                                  // C reaches the player's / camera's A; D only reaches C, which is not drawn by the flood
  });

  it('statics that reach into the PLAYER\'s cell draw when the camera\'s flood does not include that cell (the keep path), and lastReached follows', () => {
    // The flood (camera elsewhere) reaches only B; the player stands in A, which the flood does not reach. C's statics reach into A.
    const r = rig({ reached: () => new Set([B]), spill: { [C]: [A] } });
    r.state.player = LB | A;
    frame(r, cameraIn('away'));
    expect(r.drawn[0]).toEqual([A, B, C]);                               // A is the player's own cell, B reached, C by its spill into A
    expect([A, B, C, D].map((c) => r.rule.lastReached(LB | c))).toEqual([false, true, true, false]);
    // Control: the same frame without the spill leaves C hidden.
    const c = rig({ reached: () => new Set([B]) });
    c.state.player = LB | A;
    frame(c, cameraIn('away'));
    expect(c.drawn[0]).toEqual([A, B]);
    expect(c.rule.lastReached(LB | C)).toBe(false);
  });

  it('lastReached never asks for a spill of a cell index below 0x100 (outdoor and land cells), and asks lazily: not when the flood already reached the cell', () => {
    const asked: number[] = [];
    const cells = cellGroups();
    const rule = new DungeonCellFlood({ cells: () => cells, reached: () => new Set([A]), active: () => true, playerCell: () => LB | A, spill: (id) => { asked.push(id & 0xffff); return null; } });
    rule.apply(cameraIn('away'));
    asked.length = 0;
    expect(rule.lastReached(LB | 0x5)).toBe(false);
    expect(rule.lastReached(LB | A)).toBe(true);                         // reached: answered without a spill lookup
    expect(asked).toEqual([]);
    expect(rule.lastReached(LB | B)).toBe(false);                        // unreached cell with an index: asks
    expect(asked).toEqual([B]);
    rule.restore();
  });

  it('a spill into a cell the PVS hid shows the owner, and restore puts the PVS answer back', () => {
    const r = rig({ pvsHidden: [B], spill: { [B]: [A] } });
    frame(r, cameraIn('away'));
    expect(r.drawn[0]).toEqual([A, B]);
    expect(visibleIds(r.cells)).toEqual([A, C, D]);
  });
});

describe('cellStaticSpill: the cells a cell\'s statics overlap, walked out through the portals', () => {
  const ID = (n: number): number => (0x8a020000 | n) >>> 0;
  const box = (x0: number, x1: number, y0 = 0, y1 = 10, z0 = 0, z1 = 6): Box => ({ minX: x0, maxX: x1, minY: y0, maxY: y1, minZ: z0, maxZ: z1 });
  const identity = { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } };
  /** Rooms 0x100 | 0x101 | 0x102 in a row along x, 10 m each, joined by portals; the statics are given per room as world boxes. */
  function sources(statics: Record<number, Box[]>, missing: { cell?: number; box?: number } = {}): SpillSources {
    const rooms: Record<number, Box> = { 0x100: box(0, 10), 0x101: box(10, 20), 0x102: box(20, 30) };
    const portals: Record<number, number[]> = { 0x100: [0x101], 0x101: [0x100, 0x102], 0x102: [0x101] };
    return {
      envCell: (id) => (id & 0xffff) === missing.cell ? null : { staticObjects: (statics[id & 0xffff] ?? []).map((_, i) => ({ id: 0x02000000 + i, frame: identity })), cellPortals: (portals[id & 0xffff] ?? []).map((o) => ({ otherCellId: o })) },
      cellBox: (id) => (id & 0xffff) === missing.box ? null : rooms[id & 0xffff] ?? null,
      staticParts: (stabId) => [{ box: statics[0x100]?.[stabId & 0xffff] ?? statics[0x101]?.[stabId & 0xffff] ?? box(0, 1), frame: null, scale: null }],
    };
  }

  it('a part that runs into the next room spills there; one inside its own room spills nowhere', () => {
    expect(cellStaticSpill(ID(0x100), sources({ 0x100: [box(5, 14)] }))).toEqual([0x101]);
    expect(cellStaticSpill(ID(0x100), sources({ 0x100: [box(2, 8)] }))).toEqual([]);
    expect(cellStaticSpill(ID(0x100), sources({ 0x100: [] }))).toEqual([]);
  });

  it('touching or grazing a seam is not an overlap: it needs more than OVERLAP_EPSILON of penetration on every axis', () => {
    expect(cellStaticSpill(ID(0x100), sources({ 0x100: [box(5, 10)] }))).toEqual([]);
    expect(cellStaticSpill(ID(0x100), sources({ 0x100: [box(5, 10 + OVERLAP_EPSILON / 2)] }))).toEqual([]);
    expect(cellStaticSpill(ID(0x100), sources({ 0x100: [box(5, 10 + 2 * OVERLAP_EPSILON)] }))).toEqual([0x101]);
    expect(boxesOverlap(box(0, 5, 0, 10, 0, 6), box(0, 5, 0, 10, 6, 12))).toBe(false);   // stacked rooms: the floor above is not the room
  });

  it('the walk goes on only through cells a part overlaps: a long part reaches the second room, a short one does not', () => {
    expect(cellStaticSpill(ID(0x100), sources({ 0x100: [box(5, 25)] }))).toEqual([0x101, 0x102]);
    expect(cellStaticSpill(ID(0x100), sources({ 0x100: [box(5, 15)] }))).toEqual([0x101]);
  });

  it('answers null while the owner, a neighbour\'s box or a static\'s model is not loaded (never a partial answer to cache)', () => {
    expect(cellStaticSpill(ID(0x100), sources({ 0x100: [box(5, 14)] }, { cell: 0x100 }))).toBeNull();
    expect(cellStaticSpill(ID(0x100), sources({ 0x100: [box(5, 14)] }, { box: 0x101 }))).toBeNull();
    const src = sources({ 0x100: [box(5, 14)] });
    expect(cellStaticSpill(ID(0x100), { ...src, staticParts: () => null })).toBeNull();
  });

  it('worldBoxOfPart carries a part box through its scale, its placement frame and the object frame (a quarter turn about z swaps the extents)', () => {
    const q = Math.SQRT1_2;
    const b = worldBoxOfPart(box(0, 4, 0, 2, 0, 1), { frame: null, scale: { x: 2, y: 1, z: 1 } }, { origin: { x: 10, y: 20, z: 3 }, orientation: { w: q, x: 0, y: 0, z: q } });
    expect([b.minX, b.maxX, b.minY, b.maxY, b.minZ, b.maxZ].map((v) => Math.round(v * 1000) / 1000)).toEqual([8, 10, 20, 28, 3, 4]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('server objects and emitters read the same drawn-cell answer as the cell groups', () => {
  beforeEach(() => { setOffscreenObjectsOverride(true); setUnreachedEmittersOverride(true); });
  afterEach(() => { setOffscreenObjectsOverride(null); setUnreachedEmittersOverride(null); });

  /** The page's wiring (main.ts): one flood answer per frame, the drawn-cell answer as the objects' and emitters' flood, the frame order beginFrame -> decide -> run(apply, draw, restore). */
  function pageRig(over: { spill?: Record<number, readonly number[]>; wireDrawn?: boolean } = {}) {
    const once = new OncePerFrame<ReadonlySet<number> | null>();
    let floods = 0;
    let rr: Rig | undefined;
    const r = rig({ spill: over.spill, reached: (cam) => once.get(() => { floods++; return rr!.flood.reachedCells(cam); }) });
    rr = r;
    const raw = (cam: THREE.Camera): ReadonlySet<number> | null => once.get(() => { floods++; return r.flood.reachedCells(cam); });
    const floodFor = (cam: THREE.Camera): ReadonlySet<number> | null => (over.wireDrawn === false ? raw(cam) : r.rule.consumerCells(cam, raw(cam)));
    // One server object and one emitter per cell, all 5 m or so in front of the camera (cameraIn('away') looks along -x from x = 5), each stamped with its cell.
    const scene = new THREE.Scene();
    installHiddenSubtreeMatrixSkip(scene);
    const roots = new Map<number, THREE.Group>();
    const nodes = new Map<number, THREE.Object3D>();
    const systems: { ownerCellId: number; node: THREE.Object3D }[] = [];
    const list: { mesh: THREE.Object3D; itemType: number }[] = [];
    [A, B, C, D].forEach((c, i) => {
      const root = new THREE.Group();
      const part = new THREE.Group(); part.name = 'part_0'; part.add(new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.8, 0.4), new THREE.MeshBasicMaterial())); root.add(part);
      root.position.set(2 - i * 1.5, 0.5, 0);
      root.userData.objCellId = (LB | c) >>> 0;
      scene.add(root);
      roots.set(c, root); list.push({ mesh: root, itemType: 0x10 });
      const node = new THREE.Object3D();
      scene.add(node);
      nodes.set(c, node); systems.push({ ownerCellId: (LB | c) >>> 0, node });
    });
    scene.updateMatrixWorld();
    const off = new OffscreenObjects({
      scene, objects: () => list, hooks: { setVisibleQuiet, refreshSubtree },
      floodCells: floodFor, cellOf: (root) => objectFloodCell((root.userData.objCellId as number) & 0xffff, playerCellForFlood(r.state.active, r.state.player)),
    });
    const emit = new UnreachedEmitters({
      emitters: () => ({ forEachSystem: (visit) => { for (const s of systems) visit(s, s.node); } }),
      floodCells: floodFor, cellDrawn: () => undefined, playerCell: () => playerCellForFlood(r.state.active, r.state.player), setVisibleQuiet,
    });
    interface Seen { groups: number[]; objects: number[]; emitters: number[] }
    /** One page frame, in main.ts's order: tick, beginFrame, decide (before the group pass), then run(apply, objects' draw, emitters' draw, restore); what the draw sees. */
    const frameAt = (cam: THREE.Camera): Seen => {
      let seen: Seen = { groups: [], objects: [], emitters: [] };
      once.tick();
      r.rule.beginFrame();
      scene.updateMatrixWorld();
      off.decide(cam);
      r.rule.run(cam, () => off.draw(cam, false, () => emit.draw(cam, false, () => {
        const idsOf = (m: Map<number, THREE.Object3D>): number[] => [...m].filter(([, o]) => o.visible).map(([c]) => c).sort();
        seen = { groups: visibleIds(r.cells), objects: idsOf(roots), emitters: idsOf(nodes) };
      })));
      return seen;
    };
    return { r, frameAt, roots, nodes, floods: () => floods };
  }

  it('a cell\'s group, its server objects and its emitters draw together: B\'s statics spill into the camera\'s room A, so B draws whole; C and D hide whole', () => {
    const p = pageRig({ spill: { [B]: [A] } });
    const seen = p.frameAt(cameraIn('away'));
    expect(seen).toEqual({ groups: [A, B], objects: [A, B], emitters: [A, B] });
    expect(p.floods()).toBe(1);                                          // the one flood answer serves the groups, the objects and the emitters
    // Everything is back after the draw.
    expect(visibleIds(p.r.cells)).toEqual([A, B, C, D]);
    expect([...p.roots.values()].every((o) => o.visible) && [...p.nodes.values()].every((o) => o.visible)).toBe(true);
    expect([A, B, C, D].map((c) => isOffscreenSuppressed(p.roots.get(c)!))).toEqual([false, false, true, true]);
  });

  it('control: with no spill the same frame hides B whole (group, object and emitter)', () => {
    const p = pageRig();
    expect(p.frameAt(cameraIn('away'))).toEqual({ groups: [A], objects: [A], emitters: [A] });
  });

  it('control: with the objects and emitters left on the plain flood (the old wiring), B\'s group draws but its object and emitter do not', () => {
    const p = pageRig({ spill: { [B]: [A] }, wireDrawn: false });
    expect(p.frameAt(cameraIn('away'))).toEqual({ groups: [A, B], objects: [A], emitters: [A] });
  });

  it('the answer follows the view frame to frame (beginFrame): turning to the doorways reaches B and C by the flood, and the spill still adds nothing more', () => {
    const p = pageRig({ spill: { [B]: [A] } });
    expect(p.frameAt(cameraIn('away')).objects).toEqual([A, B]);
    expect(p.frameAt(cameraIn('toward', -10))).toEqual({ groups: [A, B, C], objects: [A, B, C], emitters: [A, B, C] });   // from x = -10 the roots (x -2.5..2) are ahead of the camera
    expect(p.frameAt(cameraIn('away')).objects).toEqual([A, B]);
  });

  it('statics that reach into the player\'s cell draw their objects too (the boom behind a wall)', () => {
    const p = pageRig({ spill: { [C]: [A] } });
    p.r.state.player = LB | A;
    expect(p.frameAt(cameraIn('away'))).toEqual({ groups: [A, C], objects: [A, C], emitters: [A, C] });
  });

  it('drawnCells: the flood\'s cells, the player\'s cell and the spilled cells; one reused Set; recomputed after beginFrame and after restore, not within a frame', () => {
    let reached = new Set([A]);
    const r = rig({ reached: () => reached, spill: { [B]: [A] } });
    const cam = cameraIn('away');
    const first = r.rule.drawnCells(cam)!;
    expect([...first].sort()).toEqual([A, B]);
    reached = new Set([A, C]);
    expect([...r.rule.drawnCells(cam)!].sort()).toEqual([A, B]);          // same frame: the answer stands
    r.rule.beginFrame();
    const second = r.rule.drawnCells(cam)!;
    expect(second).toBe(first);                                          // no allocation: the same Set refilled
    expect([...second].sort()).toEqual([A, B, C]);
    reached = new Set([A]);
    r.rule.beginFrame();
    r.rule.apply(cam); r.rule.restore();                                 // restore ends the frame
    reached = new Set([A, C]);
    expect([...r.rule.drawnCells(cam)!].sort()).toEqual([A, B, C]);     // computed again, not the earlier frame's answer
    r.rule.restore();
    reached = new Set([A]);
    r.rule.apply(cam);
    expect(visibleIds(r.cells)).toEqual([A, B]);
    reached = new Set([A, C]);
    r.rule.apply(cam);                                                   // an unrestored apply: the next apply is a new frame
    expect(visibleIds(r.cells)).toEqual([A, B, C]);
    r.rule.restore();
    expect(visibleIds(r.cells)).toEqual([A, B, C, D]);
  });

  it('beginFrame after an abandoned frame (decide asked, run never came): the next frame computes again and apply shows the new answer', () => {
    let reached = new Set([A]);
    const r = rig({ reached: () => reached, spill: { [B]: [A] } });
    const cam = cameraIn('away');
    r.rule.beginFrame();
    expect([...r.rule.drawnCells(cam)!].sort()).toEqual([A, B]);         // decide's ask; the frame then throws before run, so no restore
    reached = new Set([A, C]);
    r.rule.beginFrame();                                                  // the next frame's start
    r.rule.run(cam, () => { expect(visibleIds(r.cells)).toEqual([A, B, C]); });
    expect(visibleIds(r.cells)).toEqual([A, B, C, D]);
  });

  it('apply shows exactly the cells drawnCells published, whoever asked first', () => {
    const r = rig({ spill: { [B]: [A] } });
    const cam = cameraIn('away');
    r.rule.beginFrame();
    const published = [...r.rule.drawnCells(cam)!].sort();
    r.rule.apply(cam);
    expect(visibleIds(r.cells).filter((c) => published.includes(c))).toEqual(published);
    expect(r.cells.get(LB | C)!.visible).toBe(false);
    r.rule.restore();
  });

  it('every missing input hands the consumers the plain flood: switch off, not in a dungeon, no flood answer, an empty one', () => {
    const cam = cameraIn('away');
    const raw = new Set([A]);
    const r = rig({ spill: { [B]: [A] } });
    expect(r.rule.consumerCells(cam, raw)).not.toBe(raw);                // control: with every input present the drawn set is handed out
    setDungeonCellFloodOverride(false);
    r.rule.beginFrame();
    expect(r.rule.consumerCells(cam, raw)).toBe(raw);
    setDungeonCellFloodOverride(true);
    r.state.active = false;
    r.rule.beginFrame();
    expect(r.rule.consumerCells(cam, raw)).toBe(raw);
    expect(r.rule.drawnCells(cam)).toBeNull();
    const none = rig({ reached: () => null, spill: { [B]: [A] } });
    expect(none.rule.consumerCells(cam, null)).toBeNull();
    const empty = rig({ reached: () => new Set<number>(), spill: { [B]: [A] } });
    const emptyRaw = new Set<number>();
    expect(empty.rule.consumerCells(cam, emptyRaw)).toBe(emptyRaw);
  });

  it('never fewer cells than the plain flood, for any flood and any spill', () => {
    const cam = cameraIn('toward');
    for (const reached of [[A], [A, B], [B, C], [D]]) {
      for (const spill of [{}, { [B]: [A] }, { [D]: [C], [C]: [B] }] as Record<number, readonly number[]>[]) {
        const r = rig({ reached: () => new Set(reached), spill });
        const got = r.rule.consumerCells(cam, new Set(reached))!;
        for (const c of reached) expect(got.has(c)).toBe(true);
      }
    }
  });
});

describe('main.ts wiring of the drawn-cell answer (source scan)', () => {
  const MAIN = readFileSync(resolve(__dirname, '..', 'packages/renderer/src/main.ts'), 'utf8');
  /** The first `floodCells:` line after `anchor`. */
  const floodLineAfter = (anchor: string): string => {
    const at = MAIN.indexOf(anchor);
    expect(at, `${anchor} not found`).toBeGreaterThan(-1);
    const f = MAIN.indexOf('floodCells:', at);
    expect(f, `no floodCells after ${anchor}`).toBeGreaterThan(-1);
    return MAIN.slice(f, MAIN.indexOf('\n', f));
  };

  it('the objects\' and the emitters\' floodCells both read dungeonCellFlood.consumerCells over the once-per-frame flood', () => {
    for (const anchor of ['createOffscreenWiring({', 'new UnreachedEmitters({']) {
      expect(floodLineAfter(anchor), anchor).toContain('dungeonCellFlood.consumerCells(cam, floodOncePerFrame(cam))');
    }
  });

  it('dungeonCellFlood.beginFrame() runs between floodFrame.tick() and offscreenObjects.decide(', () => {
    const tick = MAIN.indexOf('floodFrame.tick()');
    const begin = MAIN.indexOf('dungeonCellFlood.beginFrame()');
    const decide = MAIN.indexOf('offscreenObjects.decide(');
    expect(tick).toBeGreaterThan(-1);
    expect(begin).toBeGreaterThan(tick);
    expect(decide).toBeGreaterThan(begin);
  });
});

// The real grand staircase of 0x8A02 (Glenden Wood dungeon, end-of-retail dats). Stair = Setup 0x02000623, a stab of cell 0x01C9 whose parts run 5.8 m into the
// next room 0x01C8 (world AABB x[55,65] y[-85,-69.2] z[0,6], cell 0x01C9 spans y[-85,-75]). The player walks it north from 0x01C9 into 0x01C8 and the third-person
// camera trails behind and above: once the camera is in 0x01C8, the flood looks away from 0x01C9, the group (and with it the stairs) was hidden, and the stone floor of
// the room below drew in their place. Owner's pose on stage: 0x8A0201C8 [60.022 -71.222 1.096] heading north.

describe.skipIf(!haveDat)('DungeonCellFlood on the real grand staircase of 0x8A02', () => {
  type Ecr = import('../packages/renderer/src/world/EnvCellRenderer').EnvCellRenderer;
  type Dc = import('../packages/renderer/src/world/DungeonCollision').DungeonCollision;
  let ecr: Ecr;
  let dc: Dc;
  let ids: number[];
  let dungeonViewerDistance: typeof import('../packages/renderer/src/scene/ViewerBoom').dungeonViewerDistance;
  const LB8A = 0x8a020000;
  const OX = 0x8a * 192, OY = 0x02 * 192;
  const STAIR_OWNER = (LB8A | 0x1c9) >>> 0, STAIR_ROOM = (LB8A | 0x1c8) >>> 0;   // unsigned, as the page's ids are: findCellContaining's preferred-cell path is a Map lookup by the exact number
  /** The stair's world box (AC landblock-local), as the probe of the Setup's parts at the stab's frame measured it. */
  const STAIR_BOX = { x0: 55, x1: 65, y0: -85, y1: -69.2, z0: 0, z1: 6 };

  beforeAll(async () => {
    const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { SceneryInstancer } = await import('../packages/renderer/src/terrain/SceneryInstancer.js');
    const { DungeonRenderer } = await import('../packages/renderer/src/world/DungeonRenderer.js');
    const { DungeonCollision } = await import('../packages/renderer/src/world/DungeonCollision.js');
    const { populateDungeonCollision } = await import('../packages/renderer/src/world/DungeonCollisionBuild.js');
    ({ dungeonViewerDistance } = await import('../packages/renderer/src/scene/ViewerBoom.js'));
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
    const mr = new ModelRenderer(portalDb, mf);
    const sr = new SetupModelRenderer(portalDb, mr);
    ecr = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr);
    ecr.setInstancer(new SceneryInstancer(mr, sr));
    const dr = new DungeonRenderer(cellDb, ecr);
    const geo = ((0x8a02 << 16) | 0xffff) >>> 0;
    dr.initStream(geo);
    ids = dr.findInteriorCells(geo);
    dc = new DungeonCollision();
    populateDungeonCollision(dc, geo, {
      findInteriorCells: (lb) => dr.findInteriorCells(lb),
      getCellCollisionData: (id) => ecr.getCellCollisionData(id),
      loadEnvCell: (id) => ecr.loadEnvCell(id),
      loadSetupModel: (id) => sr.loadSetupModel(id),
      loadGfxObj: (id) => mr.loadGfxObj(id),
      loadLandblockInfo: (lb) => dr.loadLandblockInfo(lb),
    });
  }, 300_000);

  it('the stair\'s owner cell 0x01C9 reaches into the room 0x01C8 (and not the cells above it or the corridor): staticSpillCells', () => {
    const spill = ecr.staticSpillCells(STAIR_OWNER);
    expect(spill).not.toBeNull();
    expect(spill).toContain(0x1c8);
    expect(spill).not.toContain(0x211);   // the floor above (z 6..12) only touches the stair's top
    // The room's own statics (torches, pillars) stay inside it; its pillars flush against the walls spill nowhere.
    expect(ecr.staticSpillCells(STAIR_ROOM)).toEqual([]);
  });

  interface Pose { y: number; back: number; cameraCell: number; playerCell: number; stairInView: boolean; owner: { without: boolean; with: boolean }; flood: ReadonlySet<number> | null; drawn: ReadonlySet<number> | null; cam: THREE.PerspectiveCamera }

  /** The player on the stair at AC y (feet on the stair's physics surface), the camera on the boom behind and above (dungeonViewerDistance sweep, 0.3 m viewer sphere), the flood from the camera's cell. */
  function pose(y: number, back: number): Pose {
    const wx = OX + 60.022, wz = OY + y;
    const feet = dc.getFloorHeight(wx, wz, 6.6, 7)!;
    const pivot = new THREE.Vector3(wx, feet + 1.5, wz);
    const up = back * 0.3;
    const dist = Math.hypot(back, up);
    const clipped = dungeonViewerDistance(dc, pivot, 0, up, -back, dist);   // the player faces north (+AC y = +three z): the boom runs south
    const cam = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500);
    cam.position.set(pivot.x, pivot.y + (up / dist) * clipped, pivot.z - (back / dist) * clipped);
    cam.lookAt(pivot);
    cam.updateMatrixWorld();
    cam.updateProjectionMatrix();
    // Cells as the page tracks them: the player's from a probe at its body, the camera's from findCellContaining at the camera (the player's cell as the preferred one).
    const playerCell = dc.findCellContaining(wx, wz, feet + 0.5, STAIR_ROOM) >>> 0;
    const cameraCellOf = createDungeonCameraCell({ inDungeon: () => true, findCell: (a, b, c, lb) => dc.findCellContaining(a, b, c, lb), landblockId: () => playerCell || STAIR_ROOM });
    const cameraCell = cameraCellOf(cam) >>> 0;
    const flood = new UnreachedFlood({ cameraCell: () => cameraCell, visibleCells: (c) => ecr.loadEnvCell(c)?.visibleCells ?? null, cellData: (c) => ecr.getCellCollisionData(c), enabled: () => true });
    const reached = flood.reachedCells(cam);
    const stairBox = new THREE.Box3(new THREE.Vector3(OX + STAIR_BOX.x0, STAIR_BOX.z0, OY + STAIR_BOX.y0), new THREE.Vector3(OX + STAIR_BOX.x1, STAIR_BOX.z1, OY + STAIR_BOX.y1));
    const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    const pvs = new Set<number>([playerCell & 0xffff, ...(ecr.loadEnvCell(playerCell)?.visibleCells ?? [])]);
    const drawsOwner = (spill: boolean): boolean => {
      const groups = new Map<number, THREE.Group>();
      for (const c of pvs) { const g = new THREE.Group(); g.visible = true; groups.set((LB8A | c) >>> 0, g); }
      const rule = new DungeonCellFlood({ cells: () => groups, reached: () => reached, active: () => true, playerCell: () => playerCell, spill: spill ? (c) => ecr.staticSpillCells(c) : () => null });
      rule.apply(cam);
      const on = groups.get(STAIR_OWNER)!.visible;
      rule.restore();
      return on;
    };
    // What the objects and emitters are handed: the page's drawn-cell answer (a copy: the rule's set is reused), next to the plain flood they read before.
    const groups = new Map<number, THREE.Group>();
    for (const c of pvs) groups.set((LB8A | c) >>> 0, new THREE.Group());
    const consumerRule = new DungeonCellFlood({ cells: () => groups, reached: () => reached, active: () => true, playerCell: () => playerCell, spill: (c) => ecr.staticSpillCells(c) });
    const drawn = consumerRule.drawnCells(cam);
    return {
      y, back, cameraCell, playerCell, stairInView: frustum.intersectsBox(stairBox), owner: { without: drawsOwner(false), with: drawsOwner(true) },
      flood: reached ? new Set(reached) : null, drawn: drawn ? new Set(drawn) : null, cam,
    };
  }

  const POSES: Pose[] = [];
  const poses = (): Pose[] => {
    if (POSES.length === 0) for (const back of [2.5, 4, 6]) for (let y = -82; y <= -68; y += 0.5) POSES.push(pose(y, back));
    return POSES;
  };

  it('the owner\'s pose on stage (0x01C8, y -71.2, heading north) resolves to 0x01C8 for the player and the stair is on screen', () => {
    const p = pose(-71.222, 4);
    expect(p.playerCell & 0xffff).toBe(0x1c8);
    expect(p.stairInView).toBe(true);
  });

  it('the bug: along the descent there are poses with the stair in view, the camera NOT in its owner cell and the camera flood not reaching the owner (plain rule hides the stairs)', () => {
    const hidden = poses().filter((p) => p.stairInView && (p.cameraCell & 0xffff) !== 0x1c9 && !p.owner.without);
    expect(hidden.length).toBeGreaterThan(0);
    for (const p of hidden) expect(p.cameraCell & 0xffff, `y ${p.y} back ${p.back}`).toBe(0x1c8);   // the camera stands in the stair's other room
  });

  it('the fix: in every pose where the stair is in view and the camera or the player stands in a cell it reaches into, its owner group draws', () => {
    const bad = poses().filter((p) => p.stairInView && [p.cameraCell & 0xffff, p.playerCell & 0xffff].includes(0x1c8) && !p.owner.with)
      .map((p) => `y ${p.y} back ${p.back} camera ${(p.cameraCell & 0xffff).toString(16)} player ${(p.playerCell & 0xffff).toString(16)}`);
    expect(bad).toEqual([]);
  });

  it('objects and emitters follow the group: in every pose, the drawn-cell answer holds the stair\'s owner exactly when its group draws, and the plain flood misses it in the poses that hid the stairs', () => {
    const all = poses();
    const mismatch = all.filter((p) => (p.drawn?.has(0x1c9) ?? false) !== p.owner.with).map((p) => `y ${p.y} back ${p.back}`);
    expect(mismatch).toEqual([]);
    // Poses where the stair group draws only through the spill: the plain flood (what the objects and emitters read before) lacks the owner cell.
    const spillOnly = all.filter((p) => p.owner.with && !p.owner.without);
    expect(spillOnly.length).toBeGreaterThan(0);
    for (const p of spillOnly) expect(p.flood?.has(0x1c9) ?? false, `y ${p.y} back ${p.back}`).toBe(false);
  });

  it('a creature standing on the stair (cell 0x01C9) in front of a camera in 0x01C8 is drawn with the drawn-cell answer and was suppressed by the plain flood', async () => {
    const { OffscreenObjects, isOffscreenSuppressed, setOffscreenObjectsOverride } = await import('../packages/renderer/src/dreamweave/perf/offscreenObjects.js');
    const { installHiddenSubtreeMatrixSkip, refreshSubtree, setVisibleQuiet } = await import('../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js');
    const spillOnly = poses().filter((p) => p.stairInView && p.owner.with && !p.owner.without && (p.cameraCell & 0xffff) === 0x1c8);
    expect(spillOnly.length).toBeGreaterThan(0);
    const p = spillOnly[0];
    const suppressedWith = (set: ReadonlySet<number> | null): boolean => {
      setOffscreenObjectsOverride(true);
      try {
        const scene = new THREE.Scene();
        installHiddenSubtreeMatrixSkip(scene);
        const root = new THREE.Group();
        const part = new THREE.Group(); part.name = 'part_0'; part.add(new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.8, 0.4), new THREE.MeshBasicMaterial())); root.add(part);
        const fwd = new THREE.Vector3(); p.cam.getWorldDirection(fwd);
        root.position.copy(p.cam.position).addScaledVector(fwd, 4);   // in front of the camera: inside the frustum
        root.userData.objCellId = STAIR_OWNER;
        scene.add(root);
        scene.updateMatrixWorld();
        const off = new OffscreenObjects({ scene, objects: () => [{ mesh: root, itemType: 0x10 }], hooks: { setVisibleQuiet, refreshSubtree }, floodCells: () => set, cellOf: (r) => ((r.userData.objCellId as number) & 0xffff) });
        off.decide(p.cam);
        return isOffscreenSuppressed(root);
      } finally { setOffscreenObjectsOverride(null); }
    };
    expect(suppressedWith(p.flood)).toBe(true);    // before: the raw flood does not reach the owner cell
    expect(suppressedWith(p.drawn)).toBe(false);   // now: the drawn-cell answer
  });
});
