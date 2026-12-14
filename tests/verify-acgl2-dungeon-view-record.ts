/**
 * The dungeon's drawn set as a record (records/cellVisibility.ts DungeonViewRecord, C2-dg), computed on the camera arrays (CellCamera) and read by the cell feed. The feed's
 * dungeon source used to get the set from three: DungeonCellFlood.drawnCells(three camera) over UnreachedFlood's flood on the three camera, with the PVS answer on three's cell groups.
 * This file has no static three import (the golden rows were captured earlier from the old three path and are embedded as data).
 *
 *   - GOLDEN (real dungeon 0x5950, needs the client dats): GOLDEN_POSES holds what the OLD three path answered for 87 poses (centre headings, 0.35 m from a portal facing it, from the centre
 *     toward a portal so the view runs through the portal chain, and the camera in the neighbour cell with the player behind it), as `count:hash` of the flood's cells, of the rule's drawn
 *     set (flood + player cell + statics spill) and of the cells the feed then draws (the PVS slots as the fallback). Captured from origin/acgl2-c2-sf (e8ff98ac) with a mirrored three camera
 *     built from the same pose numbers (the hash is FNV-1a over the sorted ids, 16 bits at a time).
 *   - synthetic chain (CI, no dats): the doorway line A | B | C, the unconnected D, the portal-plane sides and the player's cell.
 *   - the record's own rules: slots follow the stream, the black-frame guard, one answer per frame, no answer when a switch or an input is missing.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { DungeonViewRecord, type CellCamera } from '@ac/world-geom/records/cellVisibility.js';
import type { CellPortalData } from '@ac/world-geom/portalFlood.js';
import { Acgl2CellFeedHub } from '../packages/renderer/src/dreamweave/acgl2/cellFeed.js';
import { DungeonCellFlood, setDungeonCellFloodOverride } from '../packages/renderer/src/dreamweave/perf/dungeonCellFlood.js';
import { UnreachedFlood, createDungeonCameraCell, setUnreachedObjectsOverride } from '../packages/renderer/src/dreamweave/perf/unreachedCells.js';
import { cameraArraysAt, type CameraPose } from './_harness/cellCameraArrays.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const hash = (xs: readonly number[]): string => {
  const s = [...xs].sort((a, b) => a - b);
  let h = 2166136261;
  for (const x of s) { h ^= x & 0xffff; h = Math.imul(h, 16777619) >>> 0; h ^= (x >>> 16) & 0xffff; h = Math.imul(h, 16777619) >>> 0; }
  return `${s.length}:${h.toString(16)}`;
};
const NO_CAMERA: CellCamera = cameraArraysAt({ x: 0, y: 0, z: 0, yaw: 0, pitch: 0 });

beforeEach(() => { setDungeonCellFloodOverride(true); });
afterEach(() => { setDungeonCellFloodOverride(null); setUnreachedObjectsOverride(null); });

/** A whole frame as the page runs it: the flood (camera cell, camera arrays), the rule's settle over the record, the feed's frame. */
interface Frame { reached: ReadonlySet<number> | null; drawn: ReadonlySet<number> | null; feed: number[] }
function runFrame(o: {
  ids: readonly number[]; pvs: ReadonlySet<number>; cameraCell: number; player: number; cam: CellCamera;
  visibleCells: (c: number) => readonly number[] | null; cellData: (c: number) => CellPortalData | null; spill?: (c: number) => readonly number[] | null;
}): Frame {
  const record = new DungeonViewRecord();
  for (const id of o.ids) record.cells.set(id, { visible: (id & 0xffff) === (o.player & 0xffff) || o.pvs.has(id & 0xffff) });
  const flood = new UnreachedFlood({ cameraCell: () => o.cameraCell, visibleCells: o.visibleCells, cellData: o.cellData, enabled: () => true });
  const rule = new DungeonCellFlood({ record, reached: (c) => flood.reachedCells(c), active: () => true, playerCell: () => o.player, spill: o.spill ?? (() => null) });
  const hub = new Acgl2CellFeedHub();
  hub.attach({ loadCell: () => true, unloadCell: () => undefined, setCellFrame: () => undefined });
  rule.beginFrame();
  const reachedRaw = flood.reachedCells(o.cam);
  const reached = reachedRaw ? new Set(reachedRaw) : null;
  rule.settle(o.cam);
  hub.update({
    surface: () => new Map(), indoorView: () => null, indoorClip: () => null, landscape: () => false,
    dungeon: { active: () => true, cells: () => record.cells, drawnCells: (c) => rule.drawnCells(c) },
  }, o.cam, 1);
  const d = hub.lastFrame.drawn, feed: number[] = [];
  for (let i = 0; i < d.count; i++) feed.push(d.ids[i]);
  const drawn = rule.drawnCells(o.cam);
  return { reached, drawn: drawn ? new Set(drawn) : null, feed };
}

// ---------------------------------------------------------------------------------------------------------------
// Synthetic chain (three world = AC (x, z, y)): A (0x100) | x=10 | B (0x101) | x=20 | C (0x102), D (0x103) alone.

const LB = 0;
const A = 0x100, B = 0x101, C = 0x102, D = 0x103;
const quad = (x: number): { x: number; y: number; z: number }[] => [{ x, y: -1, z: 0 }, { x, y: 1, z: 0 }, { x, y: 1, z: 2 }, { x, y: -1, z: 2 }];
/** The quad's normal is +x: open from the -x side with flags 0, from the +x side with flags 2. */
const PORTALS: Record<number, { x: number; flags: number; other: number }[]> = {
  [A]: [{ x: 10, flags: 0, other: B }],
  [B]: [{ x: 10, flags: 2, other: A }, { x: 20, flags: 0, other: C }],
  [C]: [{ x: 20, flags: 2, other: B }],
  [D]: [],
};
function chainData(cellId: number): CellPortalData | null {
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
/** Three world x runs along AC x; yaw -PI/2 looks toward +x, +PI/2 toward -x. */
const TOWARD = -Math.PI / 2, AWAY = Math.PI / 2;
const chain = (cameraCell: number, player: number, pose: Omit<CameraPose, 'y' | 'z' | 'pitch'> & { pitch?: number }, pvsHidden: number[] = []): Frame =>
  runFrame({
    ids: [A, B, C, D].map((c) => LB | c), pvs: new Set([A, B, C, D].filter((c) => !pvsHidden.includes(c))), cameraCell: LB | cameraCell, player: LB | player,
    cam: cameraArraysAt({ x: pose.x, y: 1, z: 0, yaw: pose.yaw, pitch: pose.pitch ?? 0 }),
    visibleCells: () => [A, B, C], cellData: chainData,
  });
const low = (f: Frame): number[] => f.feed.map((x) => x & 0xffff).sort((a, b) => a - b);

describe('dungeon drawn set: the synthetic doorway chain', () => {
  it('facing the doorways draws the cells in line and not the unconnected one; facing away only the camera cell', () => {
    expect(low(chain(A, A, { x: 5, yaw: TOWARD }))).toEqual([A, B, C]);
    expect(low(chain(A, A, { x: 5, yaw: AWAY }))).toEqual([A]);
  });
  it('near a portal: 0.05 m before the first doorway still sees through it; the camera in B looks back through the +x side of the portal and forward through the next', () => {
    expect(low(chain(A, A, { x: 9.95, yaw: TOWARD }))).toEqual([A, B, C]);
    expect(low(chain(B, B, { x: 10.05, yaw: AWAY }))).toEqual([A, B]);
    expect(low(chain(B, B, { x: 10.05, yaw: TOWARD }))).toEqual([B, C]);
  });
  it('through the whole portal chain: the camera in C looks back through both doorways', () => {
    expect(low(chain(C, C, { x: 25, yaw: AWAY }))).toEqual([A, B, C]);
    expect(low(chain(C, C, { x: 25, yaw: TOWARD }))).toEqual([C]);
  });
  it('the player\'s own cell always draws, even when the flood does not reach it (the boom ended behind a wall); a PVS-hidden cell the flood reaches draws', () => {
    expect(low(chain(A, D, { x: 5, yaw: AWAY }))).toEqual([A, D]);
    expect(low(chain(A, A, { x: 5, yaw: TOWARD }, [B, C]))).toEqual([A, B, C]);
  });
  it('the doorway views at 20 headings: looking at the doorway reaches the chain, looking well off it does not (the f32 proj of the arrays decides no near-edge case here)', () => {
    for (let k = 0; k < 20; k++) {
      const yaw = (k * 2 * Math.PI) / 20;
      const ahead = Math.cos(yaw + Math.PI / 2);   // 1 = looking along +x, at the doorway
      const got = low(chain(A, A, { x: 5, yaw }));
      if (ahead > 0.9) expect(got, `yaw ${yaw}`).toEqual([A, B, C]);
      else if (ahead < 0.3) expect(got, `yaw ${yaw}`).toEqual([A]);
    }
  });
});

describe('dungeon drawn set: the record', () => {
  const rig = (over: { reached?: ReadonlySet<number> | null; ids?: number[]; spill?: Record<number, readonly number[]>; active?: boolean; pvsHidden?: number[]; player?: number } = {}) => {
    const record = new DungeonViewRecord();
    for (const c of over.ids ?? [A, B, C, D]) record.cells.set(LB | c, { visible: !(over.pvsHidden ?? []).includes(c) });
    const rule = new DungeonCellFlood({
      record, reached: () => (over.reached === undefined ? new Set([A]) : over.reached), active: () => over.active ?? true,
      playerCell: () => over.player ?? (LB | A), spill: (c) => over.spill?.[c & 0xffff] ?? null,
    });
    return { record, rule };
  };
  it('computes from the flood, the player\'s cell and the statics spill, into one reused Set; an answer exists only while valid', () => {
    const r = rig({ reached: new Set([A, C]), spill: { [B]: [A], [D]: [C] } });
    expect(r.record.valid).toBe(false);
    const first = r.rule.drawnCells(NO_CAMERA)!;
    expect([...first].sort()).toEqual([A, B, C, D]);
    expect(first).toBe(r.record.drawn);
    r.rule.beginFrame();
    expect(r.rule.drawnCells(NO_CAMERA)).toBe(first);
  });
  it('no answer (null, record not valid) when a switch or an input is missing: switch off, not in a dungeon, no flood, an empty flood', () => {
    setDungeonCellFloodOverride(false);
    expect(rig().rule.drawnCells(NO_CAMERA)).toBeNull();
    setDungeonCellFloodOverride(true);
    for (const r of [rig({ active: false }), rig({ reached: null }), rig({ reached: new Set() })]) {
      expect(r.rule.drawnCells(NO_CAMERA)).toBeNull();
      expect(r.record.valid).toBe(false);
    }
  });
  it('a failed answer clears a valid one: the next frame with no flood leaves the record invalid, not stale', () => {
    let reached: ReadonlySet<number> | null = new Set([A]);
    const record = new DungeonViewRecord();
    record.cells.set(LB | A, { visible: true });
    const rule = new DungeonCellFlood({ record, reached: () => reached, active: () => true, playerCell: () => LB | A, spill: () => null });
    expect(rule.drawnCells(NO_CAMERA)).not.toBeNull();
    reached = null;
    rule.beginFrame();
    expect(rule.drawnCells(NO_CAMERA)).toBeNull();
    expect(record.valid).toBe(false);
  });
  it('the black-frame guard: no streamed cell in the set stands the rule down (applied stays 0, blackGuard counts), and the consumers keep the set', () => {
    const r = rig({ ids: [C, D], reached: new Set([A]), player: LB | B });
    r.rule.settle(NO_CAMERA);
    expect([r.rule.applied, r.rule.blackGuard]).toEqual([0, 1]);
    expect([...r.rule.drawnCells(NO_CAMERA)!].sort()).toEqual([A, B]);
  });
  it('a camera cell comes from the camera position (three world x, y, z), and findCell takes (AC x, three z, three y)', () => {
    const calls: number[][] = [];
    const cell = createDungeonCameraCell({ inDungeon: () => true, findCell: (a, b, c, l) => { calls.push([a, b, c, l]); return 0x100; }, landblockId: () => 0x59500000 });
    expect(cell(cameraArraysAt({ x: 3, y: 5, z: 7, yaw: 1, pitch: 0.2 }))).toBe(0x100);
    expect(calls).toEqual([[3, 7, 5, 0x59500000]]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The real dungeon 0x5950 (The Tower, 608 sealed cells, end-of-retail dats).

/** [cell, camera cell, player cell, x, y, z (three world), yaw, pitch, flood, drawn, feed] */
type Row = readonly [string, string, string, number, number, number, number, number, string, string, string];
const GOLDEN_POSES: readonly Row[] = [
  ['59500103', '59500103', '59500103', 17208, -22.5, 15330, 0, 0, '67:cca098ff', '67:cca098ff', '67:91c97e6f'], // centre0
  ['59500103', '59500103', '59500103', 17208, -22.5, 15330, 1.5708, 0, '5:644dd41e', '5:644dd41e', '5:c76bd72e'], // centre1
  ['59500103', '59500103', '59500103', 17208, -22.5, 15330, 3.1416, 0, '1:34fea936', '1:34fea936', '1:64a539c6'], // centre2
  ['59500103', '59500103', '59500103', 17208, -22.5, 15330, 4.7124, 0, '76:6e3d6f00', '76:6e3d6f00', '76:47497e60'], // centre3
  ['59500103', '59500103', '59500103', 17212.65, -22.5, 15330, -1.5708, 0, '69:f6bdd0a4', '69:f6bdd0a4', '69:f4b8854'], // near0
  ['59500103', '59500103', '59500103', 17208, -22.5, 15330, -1.5708, 0, '76:6e3d6f00', '76:6e3d6f00', '76:47497e60'], // chain0
  ['59500103', '59500106', '59500103', 17218, -22.5, 15330, 1.5708, 0, '14:4aae5fbd', '14:4aae5fbd', '14:d6b9971d'], // boom0
  ['59500103', '59500103', '59500103', 17208, -22.5, 15325.35, 0, 0, '62:b9107eda', '62:b9107eda', '62:627db43a'], // near1
  ['59500103', '59500103', '59500103', 17208, -22.5, 15330, 0, 0, '67:cca098ff', '67:cca098ff', '67:91c97e6f'], // chain1
  ['59500103', '59500104', '59500103', 17208, -22.5, 15320, -3.1416, 0, '7:25e77161', '7:25e77161', '7:b44953b1'], // boom1
  ['59500149', '59500149', '59500149', 17098, -10.5, 15270, 0, 0, '7:466ce686', '7:466ce686', '7:d812ced6'], // centre0
  ['59500149', '59500149', '59500149', 17098, -10.5, 15270, 1.5708, 0, '4:ab9c2872', '4:ab9c2872', '4:634be3f2'], // centre1
  ['59500149', '59500149', '59500149', 17098, -10.5, 15270, 3.1416, 0, '16:30ffd9f2', '16:30ffd9f2', '16:3d818632'], // centre2
  ['59500149', '59500149', '59500149', 17098, -10.5, 15270, 4.7124, 0, '4:e60d69e3', '4:e60d69e3', '4:9682043'], // centre3
  ['59500149', '59500149', '59500149', 17098, -10.5, 15268.683, 0, 0, '7:466ce686', '7:466ce686', '7:d812ced6'], // near0
  ['59500149', '59500149', '59500149', 17098, -10.5, 15270, 0, 0, '7:466ce686', '7:466ce686', '7:d812ced6'], // chain0
  ['59500149', '5950014a', '59500149', 17098, -10.5, 15266.667, -3.1416, 0, '17:d69e8390', '17:d69e8390', '17:76fbafc0'], // boom0
  ['59500149', '59500149', '59500149', 17093.35, -10.5, 15270, 1.5708, 0, '4:ab9c2872', '4:ab9c2872', '4:634be3f2'], // near1
  ['59500149', '59500149', '59500149', 17098, -10.5, 15270, 1.5708, 0, '4:ab9c2872', '4:ab9c2872', '4:634be3f2'], // chain1
  ['59500149', '59500139', '59500149', 17092.75, -10.5, 15270, -1.5708, 0, '7:afc339cb', '7:afc339cb', '7:dc2b7efb'], // boom1
  ['5950018f', '5950018f', '5950018f', 17158, -10.5, 15290, 0, 0, '1:cbcb5e5a', '1:cbcb5e5a', '1:7c3dcb6a'], // centre0
  ['5950018f', '5950018f', '5950018f', 17158, -10.5, 15290, 1.5708, 0, '17:f9507aca', '17:f9507aca', '17:2e779a7a'], // centre1
  ['5950018f', '5950018f', '5950018f', 17158, -10.5, 15290, 3.1416, 0, '1:cbcb5e5a', '1:cbcb5e5a', '1:7c3dcb6a'], // centre2
  ['5950018f', '5950018f', '5950018f', 17158, -10.5, 15290, 4.7124, 0, '3:350a7859', '3:350a7859', '3:889f69e9'], // centre3
  ['5950018f', '5950018f', '5950018f', 17153.35, -10.5, 15290, 1.5708, 0, '19:932d6b26', '19:932d6b26', '19:26849836'], // near0
  ['5950018f', '5950018f', '5950018f', 17158, -10.5, 15290, 1.5708, 0, '17:f9507aca', '17:f9507aca', '17:2e779a7a'], // chain0
  ['5950018f', '59500184', '5950018f', 17148, -10.5, 15290, -1.5708, 0, '4:5cb31df5', '4:5cb31df5', '4:f19ecf15'], // boom0
  ['5950018f', '5950018f', '5950018f', 17162.65, -10.5, 15290, -1.5708, 0, '3:350a7859', '3:350a7859', '3:889f69e9'], // near1
  ['5950018f', '5950018f', '5950018f', 17158, -10.5, 15290, -1.5708, 0, '3:350a7859', '3:350a7859', '3:889f69e9'], // chain1
  ['5950018f', '59500195', '5950018f', 17166.333, -10.5, 15290, 1.5708, 0, '10:573c0d02', '10:573c0d02', '10:34bf6ac2'], // boom1
  ['595001d5', '595001d5', '595001d5', 17138, -4.5, 15290, 0, 0, '5:e6895fc9', '5:e6895fc9', '5:20fb6559'], // centre0
  ['595001d5', '595001d5', '595001d5', 17138, -4.5, 15290, 1.5708, 0, '5:eb72bc92', '5:eb72bc92', '5:7f4eaee2'], // centre1
  ['595001d5', '595001d5', '595001d5', 17138, -4.5, 15290, 3.1416, 0, '5:267cad4f', '5:267cad4f', '5:609aa71f'], // centre2
  ['595001d5', '595001d5', '595001d5', 17138, -4.5, 15290, 4.7124, 0, '7:a1b6db98', '7:a1b6db98', '7:a532a828'], // centre3
  ['595001d5', '595001d5', '595001d5', 17138, -4.5, 15290, 0, 0, '5:e6895fc9', '5:e6895fc9', '5:20fb6559'], // near0
  ['595001d5', '595001d5', '595001d5', 17138, -4.5, 15290, -3.1416, 0, '5:267cad4f', '5:267cad4f', '5:609aa71f'], // chain0
  ['595001d5', '59500178', '595001d5', 17138, -10.5, 15290, -3.1416, 0, '7:a1bfb39', '8:927e0b3c', '8:31d6d7bc'], // boom0
  ['5950021b', '5950021b', '5950021b', 17328, -4.5, 15246.667, 0, 0, '6:c17340ae', '6:c17340ae', '6:b1963c8e'], // centre0
  ['5950021b', '5950021b', '5950021b', 17328, -4.5, 15246.667, 1.5708, 0, '1:cca95e0e', '1:cca95e0e', '1:7d1bcb1e'], // centre1
  ['5950021b', '5950021b', '5950021b', 17328, -4.5, 15246.667, 3.1416, 0, '2:2b6c0e4c', '2:2b6c0e4c', '2:8d349c6c'], // centre2
  ['5950021b', '5950021b', '5950021b', 17328, -4.5, 15246.667, 4.7124, 0, '1:cca95e0e', '1:cca95e0e', '1:7d1bcb1e'], // centre3
  ['5950021b', '5950021b', '5950021b', 17328, -4.5, 15245.35, 0, 0, '6:c17340ae', '6:c17340ae', '6:b1963c8e'], // near0
  ['5950021b', '5950021b', '5950021b', 17328, -4.5, 15246.667, 0, 0, '6:c17340ae', '6:c17340ae', '6:b1963c8e'], // chain0
  ['5950021b', '5950021e', '5950021b', 17328, -4.5, 15243.333, -3.1416, 0, '3:91d421a2', '3:91d421a2', '3:d6a117d2'], // boom0
  ['5950021b', '5950021b', '5950021b', 17328, -4.5, 15247.983, 3.1416, 0, '2:2b6c0e4c', '2:2b6c0e4c', '2:8d349c6c'], // near1
  ['5950021b', '5950021b', '5950021b', 17328, -4.5, 15246.667, 3.1416, 0, '2:2b6c0e4c', '2:2b6c0e4c', '2:8d349c6c'], // chain1
  ['5950021b', '5950021a', '5950021b', 17328, -4.5, 15250, 0, 0, '7:58ca2d3c', '7:58ca2d3c', '7:d82a602c'], // boom1
  ['59500261', '59500261', '59500261', 17388, -4.5, 15263.333, 0, 0, '2:3dcdd9ac', '2:3dcdd9ac', '2:b3f47dcc'], // centre0
  ['59500261', '59500261', '59500261', 17388, -4.5, 15263.333, 1.5708, 0, '1:3019a244', '1:3019a244', '1:7fc06534'], // centre1
  ['59500261', '59500261', '59500261', 17388, -4.5, 15263.333, 3.1416, 0, '5:1d05a834', '5:1d05a834', '5:c35fb0e4'], // centre2
  ['59500261', '59500261', '59500261', 17388, -4.5, 15263.333, 4.7124, 0, '1:3019a244', '1:3019a244', '1:7fc06534'], // centre3
  ['59500261', '59500261', '59500261', 17388, -4.5, 15264.65, -3.1416, 0, '5:1d05a834', '5:1d05a834', '5:c35fb0e4'], // near0
  ['59500261', '59500261', '59500261', 17388, -4.5, 15263.333, -3.1416, 0, '5:1d05a834', '5:1d05a834', '5:c35fb0e4'], // chain0
  ['59500261', '5950025f', '59500261', 17388, -4.5, 15270, 0, 0, '3:d6beee33', '3:d6beee33', '3:ecea003'], // boom0
  ['59500261', '59500261', '59500261', 17388, -4.5, 15262.017, 0, 0, '2:3dcdd9ac', '2:3dcdd9ac', '2:b3f47dcc'], // near1
  ['59500261', '59500261', '59500261', 17388, -4.5, 15263.333, 0, 0, '2:3dcdd9ac', '2:3dcdd9ac', '2:b3f47dcc'], // chain1
  ['59500261', '59500260', '59500261', 17386.333, -4.5, 15260, -2.6778, 0, '5:b116b311', '5:b116b311', '5:fea3f981'], // boom1
  ['595002a7', '595002a7', '595002a7', 17214.517, 1.5, 15220, 0, 0, '8:6da0247e', '10:24b553c3', '10:b01f42a3'], // centre0
  ['595002a7', '595002a7', '595002a7', 17214.517, 1.5, 15220, 1.5708, 0, '1:63761332', '3:aedeb466', '3:c2fb0936'], // centre1
  ['595002a7', '595002a7', '595002a7', 17214.517, 1.5, 15220, 3.1416, 0, '5:28846184', '7:2babf4fb', '7:7e7795ab'], // centre2
  ['595002a7', '595002a7', '595002a7', 17214.517, 1.5, 15220, 4.7124, 0, '29:fafa6607', '31:9d236543', '31:856d6053'], // centre3
  ['595002a7', '595002a7', '595002a7', 17214.517, 1.5, 15215.35, 0.0001, 0, '13:ce9d58cf', '15:de08dc84', '15:32bae654'], // near0
  ['595002a7', '595002a7', '595002a7', 17214.517, 1.5, 15220, 0.0001, 0, '8:6da0247e', '10:24b553c3', '10:b01f42a3'], // chain0
  ['595002a7', '595002ad', '595002a7', 17214.517, 1.5, 15210, -3.1416, 0, '8:a2d8e14a', '9:752caf28', '9:55d6d418'], // boom0
  ['595002a7', '595002a7', '595002a7', 17214.517, 1.5, 15224.65, 3.1415, 0, '7:c1e4ea51', '9:6c07bf3c', '9:cb806f4c'], // near1
  ['595002a7', '595002a7', '595002a7', 17214.517, 1.5, 15220, 3.1415, 0, '5:28846184', '7:2babf4fb', '7:7e7795ab'], // chain1
  ['595002a7', '595002a1', '595002a7', 17214.517, 1.5, 15230, 0, 0, '11:4d05c11', '13:6b09447', '13:e4f5ef7'], // boom1
  ['595002ed', '595002ed', '595002ed', 17258, 1.5, 15340, 0, 0, '1:c6e65768', '1:c6e65768', '1:77559e78'], // centre0
  ['595002ed', '595002ed', '595002ed', 17258, 1.5, 15340, 1.5708, 0, '14:8c1bac8', '14:8c1bac8', '14:acb6c5a8'], // centre1
  ['595002ed', '595002ed', '595002ed', 17258, 1.5, 15340, 3.1416, 0, '1:c6e65768', '1:c6e65768', '1:77559e78'], // centre2
  ['595002ed', '595002ed', '595002ed', 17258, 1.5, 15340, 4.7124, 0, '4:f9d34342', '4:f9d34342', '4:cce8a6a2'], // centre3
  ['595002ed', '595002ed', '595002ed', 17253.35, 1.5, 15340, 1.5708, 0, '14:8c1bac8', '14:8c1bac8', '14:acb6c5a8'], // near0
  ['595002ed', '595002ed', '595002ed', 17258, 1.5, 15340, 1.5708, 0, '14:8c1bac8', '14:8c1bac8', '14:acb6c5a8'], // chain0
  ['595002ed', '595002e4', '595002ed', 17248, 1.5, 15340, -1.5708, 0, '5:c12ba24e', '5:c12ba24e', '5:6666f3be'], // boom0
  ['595002ed', '595002ed', '595002ed', 17262.65, 1.5, 15340, -1.5708, 0, '4:f9d34342', '4:f9d34342', '4:cce8a6a2'], // near1
  ['595002ed', '595002ed', '595002ed', 17258, 1.5, 15340, -1.5708, 0, '4:f9d34342', '4:f9d34342', '4:cce8a6a2'], // chain1
  ['595002ed', '595002fd', '595002ed', 17263.25, 1.5, 15340, 1.5708, 0, '15:37a7cfbd', '15:37a7cfbd', '15:ee49634d'], // boom1
  ['59500333', '59500333', '59500333', 17328, 1.5, 15230, 0, 0, '7:7340924f', '7:7340924f', '7:c21eaeff'], // centre0
  ['59500333', '59500333', '59500333', 17328, 1.5, 15230, 1.5708, 0, '3:30bf63d7', '3:30bf63d7', '3:15037c27'], // centre1
  ['59500333', '59500333', '59500333', 17328, 1.5, 15230, 3.1416, 0, '1:5a6a6ee6', '1:5a6a6ee6', '1:2aa78856'], // centre2
  ['59500333', '59500333', '59500333', 17328, 1.5, 15230, 4.7124, 0, '3:cfd9087f', '3:cfd9087f', '3:665d30cf'], // centre3
  ['59500333', '59500333', '59500333', 17332.65, 1.5, 15230, -1.5708, 0, '3:cfd9087f', '3:cfd9087f', '3:665d30cf'], // near0
  ['59500333', '59500333', '59500333', 17328, 1.5, 15230, -1.5708, 0, '3:cfd9087f', '3:cfd9087f', '3:665d30cf'], // chain0
  ['59500333', '5950033f', '59500333', 17334.667, 1.5, 15230, 1.5708, 0, '5:3b385ec4', '5:3b385ec4', '5:b349fa14'], // boom0
  ['59500333', '59500333', '59500333', 17323.35, 1.5, 15230, 1.5708, 0, '3:30bf63d7', '3:30bf63d7', '3:15037c27'], // near1
  ['59500333', '59500333', '59500333', 17328, 1.5, 15230, 1.5708, 0, '3:30bf63d7', '3:30bf63d7', '3:15037c27'], // chain1
  ['59500333', '5950032a', '59500333', 17319.667, 1.5, 15230, -1.5708, 0, '5:ee538899', '5:ee538899', '5:e8a4bda9'], // boom1
];

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
describe.skipIf(!haveDat)('dungeon drawn set on the real dungeon 0x5950: equal to the old three path', () => {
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

  it('the 87 golden poses: the flood\'s cells, the rule\'s drawn set and the feed\'s drawn cells are what the three path drew', () => {
    const bad: string[] = [];
    let reachedCells = 0, culled = 0, boomPoses = 0;
    for (const [cell, camCell, playerCell, x, y, z, yaw, pitch, wantReached, wantDrawn, wantFeed] of GOLDEN_POSES) {
      const cam = parseInt(camCell, 16), player = parseInt(playerCell, 16);
      const env = ecr.loadEnvCell(player)!;
      const f = runFrame({
        ids, pvs: new Set(env.visibleCells), cameraCell: cam, player, cam: cameraArraysAt({ x, y, z, yaw, pitch }),
        visibleCells: (c) => ecr.loadEnvCell(c)?.visibleCells ?? null, cellData: (c) => ecr.getCellCollisionData(c), spill: (c) => ecr.staticSpillCells(c),
      });
      const got = [f.reached ? hash([...f.reached]) : 'null', f.drawn ? hash([...f.drawn]) : 'null', hash(f.feed)];
      if (got.join('|') !== [wantReached, wantDrawn, wantFeed].join('|')) bad.push(`${cell} cam ${camCell} (${x}, ${y}, ${z}) yaw ${yaw}: got ${got.join(' ')} want ${wantReached} ${wantDrawn} ${wantFeed}`);
      reachedCells += f.reached?.size ?? 0;
      if (f.feed.length < ids.length) culled++;
      if (cam !== player) boomPoses++;
    }
    expect(bad.slice(0, 8)).toEqual([]);
    expect(GOLDEN_POSES.length).toBe(87);
    expect(boomPoses).toBeGreaterThan(5);            // the camera in a neighbour cell of the player
    expect(reachedCells).toBeGreaterThan(300);       // portal chains, not one-cell frames
    expect(culled).toBe(87);                         // the feed never draws all 608 streamed cells
  }, 300_000);
});
