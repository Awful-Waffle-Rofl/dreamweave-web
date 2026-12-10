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
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { DungeonCellFlood, setDungeonCellFloodOverride } from '../packages/renderer/src/dreamweave/perf/dungeonCellFlood.js';
import { UnreachedFlood, setUnreachedObjectsOverride } from '../packages/renderer/src/dreamweave/perf/unreachedCells.js';
import type { CellPortalData } from '../packages/renderer/src/scene/IndoorView.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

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
function rig(over: { pvsHidden?: number[]; ids?: number[]; reached?: () => ReadonlySet<number> | null } = {}): Rig {
  const cells = cellGroups(over.pvsHidden, over.ids);
  const state = { camCell: A, player: LB | A, active: true };
  const flood = new UnreachedFlood({ cameraCell: () => LB | state.camCell, visibleCells: () => [A, B, C], cellData, enabled: () => true });
  const rule = new DungeonCellFlood({
    cells: () => cells,
    reached: over.reached ? over.reached : (cam) => flood.reachedCells(cam),
    active: () => state.active,
    playerCell: () => state.player,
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

/** What three.js would collect from a root: the drawables and the lights under visible ancestors (Object3D.traverseVisible). */
function collect(root: THREE.Object3D): { meshes: THREE.Object3D[]; lights: THREE.Object3D[] } {
  const meshes: THREE.Object3D[] = [], lights: THREE.Object3D[] = [];
  root.traverseVisible((o) => { if ((o as THREE.Mesh).isMesh) meshes.push(o); else if ((o as THREE.Light).isLight) lights.push(o); });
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

describe('DungeonCellFlood: lights in hidden cells', () => {
  it('a hidden cell that carries a lamp keeps its lights and loses its drawables; a hidden cell without lights is hidden as a group; both come back', () => {
    const r = rig();
    const lamp = stab(r.cells.get(LB | D)!, 'lamp', true);        // D: not reached from A facing away, has a lamp
    const plain = stab(r.cells.get(LB | C)!, 'crate', false);     // C: not reached facing away, no light
    const here = stab(r.cells.get(LB | A)!, 'hall', true);        // A: the camera cell, drawn
    // what the draw receives, per cell root
    r.rule.apply(cameraIn('away'));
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

  it('a lamp cell the PVS already hid stays hidden whole (nothing of it is drawn or lit) and restore leaves it so', () => {
    const r = rig({ pvsHidden: [D] });
    const lamp = stab(r.cells.get(LB | D)!, 'lamp', true);
    r.rule.apply(cameraIn('away'));
    expect(r.cells.get(LB | D)!.visible).toBe(false);
    expect(collect(r.cells.get(LB | D)!)).toEqual({ meshes: [], lights: [] });
    r.rule.restore();
    expect(r.cells.get(LB | D)!.visible).toBe(false);
    expect(lamp.mesh.visible).toBe(true);
  });

  it('a lamp cell the flood reaches draws everything (mesh and light)', () => {
    const r = rig();
    const lamp = stab(r.cells.get(LB | B)!, 'lamp', true);
    r.rule.apply(cameraIn('toward'));
    const d = collect(r.cells.get(LB | B)!);
    expect([d.meshes, d.lights]).toEqual([[lamp.mesh], [lamp.light]]);
    r.rule.restore();
  });

  it('a drawable added to a lamp cell after the first frame (a furniture batch) is hidden from the next frame, not drawn', () => {
    const r = rig();
    const lamp = stab(r.cells.get(LB | D)!, 'lamp', true);
    frame(r, cameraIn('away'));
    const batch = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)); batch.name = 'batch';
    r.cells.get(LB | D)!.add(batch);
    r.rule.apply(cameraIn('away'));
    expect(collect(r.cells.get(LB | D)!).meshes).toEqual([]);
    expect(collect(r.cells.get(LB | D)!).lights).toEqual([lamp.light]);
    r.rule.restore();
    expect(batch.visible && lamp.mesh.visible).toBe(true);
  });

  it('restores the drawables of a lamp cell when the draw throws, and a drawable the page had hidden stays hidden', () => {
    const r = rig();
    const lamp = stab(r.cells.get(LB | D)!, 'lamp', true);
    const other = stab(r.cells.get(LB | D)!, 'ghost', false); other.mesh.visible = false; // hidden by something else (a doorway cull tag)
    expect(() => frame(r, cameraIn('away'), () => { throw new Error('draw'); })).toThrow('draw');
    expect(lamp.mesh.visible).toBe(true);
    expect(other.mesh.visible).toBe(false);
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
        const rule = new DungeonCellFlood({ cells: () => groups, reached: () => reached, active: () => true, playerCell: () => id });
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
