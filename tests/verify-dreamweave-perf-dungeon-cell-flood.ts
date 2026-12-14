/**
 * DreamWeave perf (perf/dungeon-cell-flood, `?dungeoncellflood=`, dreamweave/perf/dungeonCellFlood.ts; C2-dg): in a dungeon the cell feed draws only the streamed cells the portal flood from
 * the CAMERA's cell reaches (retail PView::DrawCells), plus the player's own cell and the cells whose statics spill into those. The rule writes a three-free record (DungeonViewRecord) on the camera
 * arrays; these tests pin what the feed's frame (the consumer: Acgl2CellFeedHub.lastFrame.drawn) receives, with the flood from dreamweave/perf/unreachedCells.ts (synthetic portal data, no dats).
 *
 *   - the PVS-visible cells the flood does not reach are left out; a cell the PVS hid but the flood reaches is drawn; the player's own cell stays;
 *   - every missing input leaves the PVS slots alone: switch off, not in a dungeon, no flood answer, an empty answer, and a rule that would leave nothing drawn;
 *   - the flood runs for this consumer with the objects switch off (the shared `enabled` input).
 * The three consumers further down (OffscreenObjects, UnreachedEmitters) are still three-side until C2-ob; their cameras are converted to the arrays by the shared CellCameraArrays.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { DungeonViewRecord, type CellCamera } from '@ac/world-geom/records/cellVisibility.js';
import type { CellPortalData } from '@ac/world-geom/portalFlood.js';
import { Acgl2CellFeedHub, type CellFrameSources } from '../packages/renderer/src/dreamweave/acgl2/cellFeed.js';
import { CellCameraArrays } from '../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { OffscreenObjects, isOffscreenSuppressed, setOffscreenObjectsOverride } from '../packages/renderer/src/dreamweave/perf/offscreenObjects.js';
import { UnreachedEmitters, setUnreachedEmittersOverride } from '../packages/renderer/src/dreamweave/perf/unreachedEmitters.js';
import { installHiddenSubtreeMatrixSkip, refreshSubtree, setVisibleQuiet } from '../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js';
import { CellFloodFrame, DungeonCellFlood, OncePerFrame, cellDrawnWithFlood, objectFloodCell, playerCellForFlood, setDungeonCellFloodOverride, trackDungeonCell } from '../packages/renderer/src/dreamweave/perf/dungeonCellFlood.js';
import { HOLD_CAMERA_CELL_FRAMES, UnreachedFlood, createDungeonCameraCell, setUnreachedObjectsOverride } from '../packages/renderer/src/dreamweave/perf/unreachedCells.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { OVERLAP_EPSILON, boxesOverlap, cellStaticSpill, worldBoxOfPart, type Box, type SpillSources } from '../packages/renderer/src/world/cellStaticSpill.js';

/** The camera arrays of a three camera (the same conversion the page uses); the one instance is overwritten by each call, so use the result at once. */
const camArrays = new CellCameraArrays();
const arr = (c: THREE.Camera): CellCamera => camArrays.write(c);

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


interface Rig { rule: DungeonCellFlood; record: DungeonViewRecord; hub: Acgl2CellFeedHub; flood: UnreachedFlood; state: { camCell: number; player: number; active: boolean }; drawn: number[][]; n: number }
function rig(over: { pvsHidden?: number[]; ids?: number[]; reached?: (cam: CellCamera) => ReadonlySet<number> | null; spill?: Record<number, readonly number[]> } = {}): Rig {
  const record = new DungeonViewRecord();
  for (const c of over.ids ?? [A, B, C, D]) record.cells.set(LB | c, { visible: !(over.pvsHidden ?? []).includes(c) });
  const state = { camCell: A, player: LB | A, active: true };
  const flood = new UnreachedFlood({ cameraCell: () => LB | state.camCell, visibleCells: () => [A, B, C], cellData, enabled: () => true });
  const rule = new DungeonCellFlood({
    record,
    reached: over.reached ? over.reached : (cam) => flood.reachedCells(cam),
    active: () => state.active,
    playerCell: () => state.player,
    spill: (c) => over.spill?.[c & 0xffff] ?? null,
  });
  const hub = new Acgl2CellFeedHub();
  hub.attach({ loadCell: () => true, unloadCell: () => undefined, setCellFrame: () => undefined });
  return { rule, record, hub, flood, state, drawn: [], n: 0 };
}
/** What the cell feed draws (low 16 bits, sorted) from the frame it last built. */
function feedDrawn(r: Rig): number[] {
  const d = r.hub.lastFrame.drawn, out: number[] = [];
  for (let i = 0; i < d.count; i++) out.push(d.ids[i] & 0xffff);
  return out.sort((x, y) => x - y);
}
/** One frame as the page runs it: beginFrame, the rule settles, the feed builds its frame from the record (what acgl2 would draw). */
function buildFeed(r: Rig, a: CellCamera): void {
  r.hub.update({
    surface: () => new Map(), indoorView: () => null, indoorClip: () => null, landscape: () => false,
    dungeon: { active: () => r.state.active, cells: () => r.record.cells, drawnCells: (c) => r.rule.drawnCells(c) },
  } satisfies CellFrameSources, a, ++r.n);
}
function frame(r: Rig, cam: THREE.Camera): number[] {
  const a = arr(cam);
  r.rule.beginFrame();
  r.rule.settle(a);
  buildFeed(r, a);
  const ids = feedDrawn(r);
  r.drawn.push(ids);
  return ids;
}

beforeEach(() => { setDungeonCellFloodOverride(true); });
afterEach(() => { setDungeonCellFloodOverride(null); setUnreachedObjectsOverride(null); });

describe('DungeonCellFlood: what the cell feed draws', () => {
  it('facing the doorways draws the cells in line and not the unconnected one; facing away only the camera cell', () => {
    const r = rig();
    frame(r, cameraIn('toward'));
    expect(r.drawn[0]).toEqual([A, B, C]);
    frame(r, cameraIn('away'));
    expect(r.drawn[1]).toEqual([A]);
    expect([r.rule.hiddenLast, r.rule.shownLast]).toEqual([3, 0]);
  });

  it('the player\'s own cell always draws, even when the camera\'s flood does not reach it (the boom ended behind a wall)', () => {
    const r = rig();
    r.state.player = 0x00070000 | D; // the page's cell id carries the landblock; only the cell index (low 16 bits) names the cell
    frame(r, cameraIn('away'));
    expect(r.drawn[0]).toEqual([A, D]);
  });

  it('a cell the PVS hid but the camera\'s flood reaches is drawn (the camera in a neighbouring cell)', () => {
    const r = rig({ pvsHidden: [B, C] });
    r.state.player = LB | A; // the player's PVS lacks B and C
    frame(r, cameraIn('toward'));
    expect(r.drawn[0]).toEqual([A, B, C]);
    expect([r.rule.hiddenLast, r.rule.shownLast]).toEqual([1, 2]); // D left out, B and C added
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

  it('leaves the PVS slots alone: switch off, no flood answer, an empty answer; not in a dungeon there is no answer at all', () => {
    const off = rig();
    setDungeonCellFloodOverride(false);
    frame(off, cameraIn('away'));
    expect(off.drawn[0]).toEqual([A, B, C, D]);
    setDungeonCellFloodOverride(true);
    const out = rig(); out.state.active = false;
    frame(out, cameraIn('away'));
    expect(out.drawn[0]).toEqual([]);                                    // the feed is in outdoor mode: no dungeon cell draws from this source
    expect(out.rule.drawnCells(arr(cameraIn('away')))).toBeNull();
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

  it('a cell the PVS hid and the flood does not reach stays out', () => {
    const r = rig({ pvsHidden: [D] });
    frame(r, cameraIn('away'));
    expect(r.drawn[0]).toEqual([A]);
  });

  it('lastReached follows the last settled frame (server objects use it for cells the PVS hid) and clears when none settled', () => {
    const r = rig({ pvsHidden: [B, C] });
    expect(r.rule.lastReached(LB | B)).toBe(false);
    frame(r, cameraIn('toward'));
    expect([A, B, C, D].map((c) => r.rule.lastReached(LB | c))).toEqual([true, true, true, false]);
    setDungeonCellFloodOverride(false);
    frame(r, cameraIn('toward'));
    expect(r.rule.lastReached(LB | B)).toBe(false);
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
    const cam = arr(new THREE.PerspectiveCamera());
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
    expect(objectsOnly.reachedCells(arr(cameraIn('toward')))).toBeNull();
    const shared = new UnreachedFlood({ cameraCell: () => LB | A, visibleCells: () => [B, C], cellData, enabled: () => true });
    expect([...shared.reachedCells(arr(cameraIn('toward')))!].sort()).toEqual([A, B, C]);
    const neither = new UnreachedFlood({ cameraCell: () => LB | A, visibleCells: () => [B, C], cellData, enabled: () => false });
    expect(neither.reachedCells(arr(cameraIn('toward')))).toBeNull();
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
        const reached = flood.reachedCells(arr(cam));
        if (!reached) { bad.push(`${id.toString(16)} yaw ${yaw}: no answer`); continue; }
        if (!reached.has(id & 0xffff)) bad.push(`${id.toString(16)} yaw ${yaw}: camera cell not reached`);
        for (const c of reached) if (!pvs.has(c)) bad.push(`${id.toString(16)} yaw ${yaw}: reached ${c.toString(16)} outside the PVS`);
        // The rule over the PVS cells as streamed slots: the camera cell draws, nothing outside the flood and the player cell does.
        const record = new DungeonViewRecord();
        for (const c of pvs) record.cells.set(((id & 0xffff0000) | c) >>> 0, { visible: true });
        const rule = new DungeonCellFlood({ record, reached: () => reached, active: () => true, playerCell: () => id, spill: () => null });
        rule.settle(arr(cam));
        const drawn = [...record.cells].filter(([k]) => record.drawn.has(k & 0xffff)).map(([k]) => k & 0xffff);
        if (!drawn.includes(id & 0xffff)) bad.push(`${id.toString(16)} yaw ${yaw}: camera cell not drawn`);
        for (const c of drawn) if (!reached.has(c)) bad.push(`${id.toString(16)} yaw ${yaw}: drew ${c.toString(16)} the flood did not reach`);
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
    const record = new DungeonViewRecord();
    for (const c of [A, B, C, D]) record.cells.set(LB | c, { visible: true });
    const rule = new DungeonCellFlood({ record, reached: () => new Set([A]), active: () => true, playerCell: () => LB | A, spill: (id) => { asked.push(id & 0xffff); return null; } });
    rule.settle(arr(cameraIn('away')));
    asked.length = 0;
    expect(rule.lastReached(LB | 0x5)).toBe(false);
    expect(rule.lastReached(LB | A)).toBe(true);                         // reached: answered without a spill lookup
    expect(asked).toEqual([]);
    expect(rule.lastReached(LB | B)).toBe(false);                        // unreached cell with an index: asks
    expect(asked).toEqual([B]);
  });

  it('a spill into a cell the PVS hid shows the owner', () => {
    const r = rig({ pvsHidden: [B], spill: { [B]: [A] } });
    frame(r, cameraIn('away'));
    expect(r.drawn[0]).toEqual([A, B]);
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
    // The page's own wiring object (main.ts builds the same: a CellFloodFrame over the flood, bound to the rule, its consumerCells handed to the objects and emitters).
    let floods = 0;
    let rr: Rig | undefined;
    const wiring = new CellFloodFrame((cam) => { floods++; return rr!.flood.reachedCells(cam); });
    const consumer = (c: THREE.Camera): ReadonlySet<number> | null => wiring.consumerCells(arr(c));
    const rawFor = (c: THREE.Camera): ReadonlySet<number> | null => wiring.raw(arr(c));
    const r = rig({ spill: over.spill, reached: wiring.raw });
    rr = r;
    wiring.bind(r.rule);
    const floodFor = over.wireDrawn === false ? rawFor : consumer;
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
      wiring.beginFrame();
      scene.updateMatrixWorld();
      off.decide(cam);
      const a = arr(cam);
      r.rule.settle(a);
      buildFeed(r, a);
      off.draw(cam, false, () => emit.draw(cam, false, () => {
        const idsOf = (m: Map<number, THREE.Object3D>): number[] => [...m].filter(([, o]) => o.visible).map(([c]) => c).sort();
        seen = { groups: feedDrawn(r), objects: idsOf(roots), emitters: idsOf(nodes) };
      }));
      return seen;
    };
    return { r, frameAt, roots, nodes, wiring, floods: () => floods };
  }

  it('a cell\'s group, its server objects and its emitters draw together: B\'s statics spill into the camera\'s room A, so B draws whole; C and D hide whole', () => {
    const p = pageRig({ spill: { [B]: [A] } });
    const seen = p.frameAt(cameraIn('away'));
    expect(seen).toEqual({ groups: [A, B], objects: [A, B], emitters: [A, B] });
    expect(p.floods()).toBe(1);                                          // the one flood answer serves the groups, the objects and the emitters
    // Everything is back after the draw.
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

  it('drawnCells: the flood\'s cells, the player\'s cell and the spilled cells; one reused Set; recomputed after beginFrame, not within a frame', () => {
    let reached = new Set([A]);
    const r = rig({ reached: () => reached, spill: { [B]: [A] } });
    const cam = arr(cameraIn('away'));
    const first = r.rule.drawnCells(cam)!;
    expect([...first].sort()).toEqual([A, B]);
    reached = new Set([A, C]);
    expect([...r.rule.drawnCells(cam)!].sort()).toEqual([A, B]);          // same frame: the answer stands
    r.rule.beginFrame();
    const second = r.rule.drawnCells(cam)!;
    expect(second).toBe(first);                                          // no allocation: the same Set refilled
    expect([...second].sort()).toEqual([A, B, C]);
    expect(second).toBe(r.record.drawn);                                 // the record's own set: the feed reads the same object
    reached = new Set([A]);
    r.rule.beginFrame();
    r.rule.settle(cam);                                                  // settle takes the frame's answer (computed now), and publishes it in the record
    expect([...r.record.drawn].sort()).toEqual([A, B]);
  });

  it('beginFrame after an abandoned frame (decide asked, settle never came): the next frame computes again and settle publishes the new answer', () => {
    let reached = new Set([A]);
    const r = rig({ reached: () => reached, spill: { [B]: [A] } });
    const cam = arr(cameraIn('away'));
    r.rule.beginFrame();
    expect([...r.rule.drawnCells(cam)!].sort()).toEqual([A, B]);         // decide's ask; the frame then throws before settle
    reached = new Set([A, C]);
    r.rule.beginFrame();                                                  // the next frame's start
    r.rule.settle(cam);
    expect([...r.record.drawn].sort()).toEqual([A, B, C]);
  });

  it('CellFloodFrame.beginFrame starts both answers: an abandoned frame (a consumer asked, run never came) does not leak its flood or its drawn set into the next frame', () => {
    const p = pageRig({ spill: { [B]: [A] } });
    p.wiring.beginFrame();
    expect([...p.wiring.consumerCells(arr(cameraIn('away')))!].sort()).toEqual([A, B]);   // decide's ask, then the frame is abandoned
    expect(p.floods()).toBe(1);
    expect(p.frameAt(cameraIn('toward', -10)).groups).toEqual([A, B, C]);              // a new frame from another view: flood and drawn set both recomputed
    expect(p.floods()).toBe(2);
  });

  it('CellFloodFrame: unbound it hands the consumers the plain flood; the flood is computed once per frame however often it is asked', () => {
    let n = 0;
    const w = new CellFloodFrame(() => { n++; return new Set([A]); });
    const cam = arr(cameraIn('away'));
    w.beginFrame();
    expect([...w.consumerCells(cam)!]).toEqual([A]);
    w.raw(cam); w.consumerCells(cam);
    expect(n).toBe(1);
    w.beginFrame();
    w.raw(cam);
    expect(n).toBe(2);
  });

  it('settle publishes exactly the cells drawnCells handed out, whoever asked first', () => {
    const r = rig({ spill: { [B]: [A] } });
    const cam = arr(cameraIn('away'));
    r.rule.beginFrame();
    const published = [...r.rule.drawnCells(cam)!].sort();
    r.rule.settle(cam);
    expect([...r.record.drawn].sort()).toEqual(published);
    expect(r.record.drawn.has(C)).toBe(false);
  });

  it('every missing input hands the consumers the plain flood: switch off, not in a dungeon, no flood answer, an empty one', () => {
    const cam = arr(cameraIn('away'));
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
    const cam = arr(cameraIn('toward'));
    for (const reached of [[A], [A, B], [B, C], [D]]) {
      for (const spill of [{}, { [B]: [A] }, { [D]: [C], [C]: [B] }] as Record<number, readonly number[]>[]) {
        const r = rig({ reached: () => new Set(reached), spill });
        const got = r.rule.consumerCells(cam, new Set(reached))!;
        for (const c of reached) expect(got.has(c)).toBe(true);
      }
    }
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
    const cameraCell = cameraCellOf(arr(cam)) >>> 0;
    const flood = new UnreachedFlood({ cameraCell: () => cameraCell, visibleCells: (c) => ecr.loadEnvCell(c)?.visibleCells ?? null, cellData: (c) => ecr.getCellCollisionData(c), enabled: () => true });
    const reached = flood.reachedCells(arr(cam));
    const stairBox = new THREE.Box3(new THREE.Vector3(OX + STAIR_BOX.x0, STAIR_BOX.z0, OY + STAIR_BOX.y0), new THREE.Vector3(OX + STAIR_BOX.x1, STAIR_BOX.z1, OY + STAIR_BOX.y1));
    const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    const pvs = new Set<number>([playerCell & 0xffff, ...(ecr.loadEnvCell(playerCell)?.visibleCells ?? [])]);
    const slots = (): DungeonViewRecord => {
      const record = new DungeonViewRecord();
      for (const c of pvs) record.cells.set((LB8A | c) >>> 0, { visible: true });
      return record;
    };
    const drawsOwner = (spill: boolean): boolean => {
      const record = slots();
      const rule = new DungeonCellFlood({ record, reached: () => reached, active: () => true, playerCell: () => playerCell, spill: spill ? (c) => ecr.staticSpillCells(c) : () => null });
      rule.settle(arr(cam));
      return record.valid && record.drawn.has(STAIR_OWNER & 0xffff);
    };
    // What the objects and emitters are handed: the page's drawn-cell answer (a copy: the rule's set is reused), next to the plain flood they read before.
    const consumerRule = new DungeonCellFlood({ record: slots(), reached: () => reached, active: () => true, playerCell: () => playerCell, spill: (c) => ecr.staticSpillCells(c) });
    const drawn = consumerRule.drawnCells(arr(cam));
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
