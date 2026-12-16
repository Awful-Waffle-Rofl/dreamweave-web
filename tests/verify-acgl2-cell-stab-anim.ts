/**
 * acgl2 animated cell stabs (C3-an): an EnvCell static object whose Setup has a DefaultAnimation is drawn and loops, through the SAME `StaticAnimations` layer the
 * landscape uses (`tryAddCell`), instead of being skipped. Retail makes every DAT static (cell stab, landblock object, scenery) the same STATIC CPhysicsObj
 * (`CEnvCell::init_static_objects @ 0052c350` -> `CPhysicsObj::makeObject @ 00513970`), looped by `CPhysics::UseTime @ 00509950` -> `animate_static_object @ 00513df0`:
 * AnimData(default_anim_id, 0, -1, 30 fps), a step longer than HUGE_QUANTUM (2 s) only resets the clock.
 *
 *   - Synthetic (no dats, no three): a hand-built two-room dungeon over the real CellLib / ModelLib / World / CellLoader / StaticAnimations. Every expectation is derived here
 *     from the stab and animation definitions below (frames, the 1/30 s quantum, the 2 s rule), never from CellLoader's output.
 *   - Real dats (needs DAT files): tests/fixtures/acgl2-cell-stab-anim-golden.json holds, for real animated cell stabs (one in landblock 0x0007, one with a script as well, one
 *     with three or more parts), what the three.js renderer's own `StaticAnimationDriver` left on every part after each step of a fixed clock and the stab's old placement
 *     (recorded at f4c56d02 by tools/record-cell-stab-anim-golden.ts, deleted with the driver it ran: the driver the pre-acgl2 client, fdf0e334, looped cell stabs with). Nothing acgl2 computed is in it. Here the same cells are
 *     loaded through `Acgl2.loadCell` over the real dats and every part's world matrix is compared with the recording, in both step modes.
 *
 * Mutation proofs (each run in a `cp -a` copy, restored by copy, killed by the test named): `DEFAULT_STAB_POLICY.fileAnimated` back to false (the policy test, the held
 * test and the golden); the `tryAddCell` call removed from `CellLoader.loadCell` (the held test: the stab is filed at its Resting frame and never moves); the `removeCell`
 * call removed from `unloadCell` (the unload test).
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  Acgl2, BLOCK_SIZE, CellLib, CellLoader, DEFAULT_STAB_POLICY, ModelLib, PART_CELL_MESH, PART_NO_DEGRADE, RECOMMENDED_DYNAMIC_PARTS, StaticAnimations, WorldLoader, fadeBitsOf,
  PART_FADED, PART_UNDRAWN, type Acgl2Dats, type CellData, type ObjectRec,
} from '../packages/acgl2/src/index.js';
import { readStruct, setMissClock } from '../packages/acgl2/src/world/MissGate.js';
import { setPoseBlend } from '../packages/world-geom/src/AnimationPlayer.js';
import type { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import { AnimationHookType, type AnimationHook } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import type { CellStruct } from '../packages/dat-parser/src/file-types/Environment.js';
import type { DatFileSource } from '../packages/dat-parser/src/RangedDat.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { noteDatMiss } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { allocPerFrame, describeAlloc, positiveControl, CONTROL_MIN_BYTES_PER_FRAME } from './_harness/allocProbe.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

afterEach(() => { setPoseBlend(true); setMissClock(null); });

const NO_DAT: DatFileSource = { getFileData: () => null, hasFile: () => false };
const BX = 0xa9, BY = 0xb4;
const OX = BX * BLOCK_SIZE, OZ = BY * BLOCK_SIZE;
const CELL_A = 0xa9b40101, CELL_B = 0xa9b40102;
const Q_ID = { w: 1, x: 0, y: 0, z: 0 };
const IDENTITY = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const ANIM_ID = 0x03000007;
const N_FRAMES = 4;

// ---------------------------------------------------------------------------------------------------------------- the world we build
type Box = { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number };
const box = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Box => ({ minX: x0, minY: y0, minZ: z0, maxX: x1, maxY: y1, maxZ: z1 });
const CUBE = box(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5);

/** Stab models: one part each. `anim` / `script` are the Setup's default animation / script ids. */
const MODELS: Record<number, { gfx: number; box: Box; anim: number; script: number }> = {
  0x02000002: { gfx: 0x01000002, box: CUBE, anim: 0, script: 0 },                          // a still cube
  0x02000003: { gfx: 0x01000002, box: CUBE, anim: ANIM_ID, script: 0 },                   // an animated cube
  0x02000005: { gfx: 0x01000002, box: CUBE, anim: ANIM_ID, script: 9 },                   // animated AND scripted: both
  0x02000006: { gfx: 0x01000006, box: box(0, -0.5, -0.5, 6, 0.5, 0.5), anim: ANIM_ID, script: 0 }, // an animated 6 m beam: reaches from room A into room B
};
const frameAt = (x: number, y: number, z: number) => ({ origin: { x, y, z }, orientation: Q_ID });

type V = { origin: { x: number; y: number; z: number }; normal: { x: number; y: number; z: number }; uvs: Array<{ u: number; v: number }> };
const vtx = (x: number, y: number, z: number): V => ({ origin: { x, y, z }, normal: { x: 0, y: 0, z: 1 }, uvs: [{ u: x, v: y }] });
const poly = (vertexIndices: number[], posSurface: number, sidesType = 0) =>
  ({ stippling: 0, sidesType, posSurface, negSurface: 0, vertexIndices, posUVIndices: vertexIndices.map(() => 0), negUVIndices: [] as number[] });

/** A 4 x 4 x 3 room: a floor, one wall, an outside doorway (polygon 20) and a door to cell `other` (polygon 24). */
function room(other: number): { cellStruct: CellStruct; cellPortals: Array<{ polygonId: number; otherCellId: number }> } {
  const vertices = new Map<number, V>([
    [0, vtx(0, 0, 0)], [1, vtx(4, 0, 0)], [2, vtx(4, 4, 0)], [3, vtx(0, 4, 0)],
    [4, vtx(0, 0, 3)], [5, vtx(4, 0, 3)], [6, vtx(4, 4, 3)], [7, vtx(0, 4, 3)],
    [17, vtx(1, 0, 0)], [18, vtx(2, 0, 0)], [19, vtx(2, 0, 2)], [20, vtx(1, 0, 2)],
  ]);
  const polygons = new Map<number, ReturnType<typeof poly>>([
    [1, poly([0, 1, 2, 3], 0)], [2, poly([0, 1, 5, 4], 0, 1)], [20, poly([17, 18, 19, 20], 0)], [24, poly([1, 2, 6, 5], 0)],
  ]);
  return { cellStruct: { vertexArray: { vertices }, polygons } as unknown as CellStruct, cellPortals: [{ polygonId: 20, otherCellId: 0xffff }, { polygonId: 24, otherCellId: other }] };
}
type StabDef = { id: number; frame: ReturnType<typeof frameAt> };
function cellData(origin: { x: number; y: number; z: number }, other: number, stabs: StabDef[]): CellData {
  const r = room(other);
  return { cellStruct: r.cellStruct, source: { surfaces: [0x08000001], position: { origin, orientation: Q_ID }, cellPortals: r.cellPortals, staticObjects: stabs } };
}

/** A at x 10..14, B at x 14..18 (they share a wall), both y 10..14, z 0..3 (landblock-local AC). Stab 0: a still cube; 1: the animated cube; 2: animated + scripted; 3: the beam (x 11..17: 3 m into B). */
const STILL_AT = frameAt(12.5, 12, 1), ANIM_AT = frameAt(11.5, 11.5, 1), BOTH_AT = frameAt(13, 11, 1), BEAM_AT = frameAt(11, 12, 2);
function dungeon(): Map<number, CellData> {
  return new Map<number, CellData>([
    [CELL_A, cellData({ x: 10, y: 10, z: 0 }, 0x0102, [{ id: 0x02000002, frame: STILL_AT }, { id: 0x02000003, frame: ANIM_AT }, { id: 0x02000005, frame: BOTH_AT }, { id: 0x02000006, frame: BEAM_AT }])],
    [CELL_B, cellData({ x: 14, y: 10, z: 0 }, 0x0101, [{ id: 0x02000002, frame: frameAt(16, 12, 1) }])],
  ]);
}

/** The animation: one part, frame f at AC (0, 0, f) with no turn (so the world height of the stab's part is the stab's z plus f). */
function risingAnim(n = N_FRAMES): Animation {
  const partFrames = Array.from({ length: n }, (_, f) => ({ frames: [{ origin: { x: 0, y: 0, z: f }, orientation: Q_ID }], hooks: [] as AnimationHook[] }));
  return { id: ANIM_ID, flags: 0, numParts: 1, numFrames: n, posFrames: [], partFrames } as unknown as Animation;
}

const UNTEXTURED = 0x08000009;
class StubLib extends ModelLib {
  override surfaceIsTexturedId(surfaceId: number): boolean { return surfaceId !== UNTEXTURED; }
  private readonly made = new Map<number, ObjectRec>();
  override setupOf(id: number): never {
    const m = MODELS[id];
    if (!m) return null as never;
    return { defaultAnimation: m.anim, defaultScript: m.script, parts: [m.gfx], defaultScale: [], parentIndex: [], placementFrames: new Map([[0, { frames: [{ origin: { x: 0, y: 0, z: 0 }, orientation: Q_ID }] }]]) } as never;
  }
  override gfxObj(id: number): never {
    const m = Object.values(MODELS).find((x) => x.gfx === id);
    if (!m) return null as never;
    const b = m.box;
    return { vertexArray: { vertices: new Map([[0, { origin: { x: b.minX, y: b.minY, z: b.minZ } }], [1, { origin: { x: b.maxX, y: b.maxY, z: b.maxZ } }]]) } } as never;
  }
  override objectFor(objId: number, _building = false): ObjectRec | null {
    const m = MODELS[objId];
    if (!m) return null;
    const have = this.made.get(objId);
    if (have && !this.chains[have.parts[0].chain].dead) return have;
    const b = m.box;
    const geom = {
      positions: new Float32Array([b.minX, b.minZ, b.minY, b.maxX, b.minZ, b.minY, b.maxX, b.minZ, b.maxY, b.minX, b.minZ, b.maxY]),
      normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]), uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
      indices: Uint32Array.from([0, 1, 2, 0, 2, 3]), surfaceIndices: [0, 0], doubleSided: [false, false],
    };
    const { chain } = this.addCellObject(geom, [0x08000001]);
    const rec: ObjectRec = { objId, parts: [{ gfxId: m.gfx, chain, local: IDENTITY, index: 0, scale: null }], key: objId, refs: 0 };
    this.made.set(objId, rec);
    return rec;
  }
}

/** The rig: the real world with a dynamic band, a CellLoader that has (or has not) the static-animation layer, over the stub lib. `animation` answers the animation id (null = not readable). */
function rig(o: { statics?: boolean; minQuantum?: number; animation?: (id: number) => Animation | null; cells?: Map<number, CellData> } = {}) {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
  expect(a.finishPrograms()).toBeNull();
  const lib = new StubLib({ portal: NO_DAT }, a.arena!, a.textures!, a.surfaces!);
  const w = a.world!;
  w.store = lib;
  Object.assign(lib, { casterBits: () => 3 }); // every non-cell part casts (a static CELL part never does: World.addPart); the stub store has no model batches to ask
  const cellLib = new CellLib(lib, { cell: NO_DAT, portal: NO_DAT }, w);
  const loader = new WorldLoader(w, lib, { cell: NO_DAT, portal: NO_DAT, region: null as never }, a.arena!);
  const anim = risingAnim();
  const statics = o.statics === false ? null : new StaticAnimations(w.dyn!, o.animation ?? ((id) => (id === ANIM_ID ? anim : null)), o.minQuantum);
  const cells = o.cells ?? dungeon();
  const cl = new CellLoader(w, lib, cellLib, { read: (id) => cells.get(id) ?? null }, loader, undefined, null, statics);
  return { a, w, lib, cellLib, loader, cl, statics, dyn: w.dyn! };
}
type Rig = ReturnType<typeof rig>;

/** The held object of Setup `setupId` (the k whose `setupAt` it is), its handle, and its part 0's world position (render axes). */
function heldPos(r: Rig, setupId: number): { h: number; x: number; y: number; z: number } {
  const sa = r.statics!;
  for (let k = 0; k < sa.stats.held; k++) {
    if (sa.setupAt(k) !== (setupId | 0)) continue;
    const m = new Float64Array(16);
    expect(r.dyn.partWorldInto(sa.handleAt(k), 0, m)).toBe(true);
    return { h: sa.handleAt(k), x: m[12], y: m[13], z: m[14] };
  }
  throw new Error(`no held object for 0x${setupId.toString(16)}`);
}
/** The band rows of an object (its part indices in the World). */
function rowsOf(r: Rig, h: number): number[] {
  const rows = { first: 0, count: 0 };
  expect(r.dyn.rowsOf(h, rows)).toBe(true);
  return Array.from({ length: rows.count }, (_, k) => rows.first + k);
}

// ------------------------------------------------------------------------------------------------------------------------------ allocation
// The probe is in this file twice, FIRST and LAST: the update path's V8 feedback is shaped by the tests that call it before (the loop tests use integer clocks), and a probe made after
// them once read 16 B a frame that the same probe read as 0 when it ran first (measured 2026-12-14); README "Allocation rules" says the same of any probe in a shared worker.
// It drives `Acgl2.updateStaticsFrom` (what install.ts calls every frame) with a freshly computed double each frame, as the host does (`now() * 0.001`). `updateStatics(nowSec)` took the
// clock as an argument and read 16.02 B a frame (a boxed double, run alone on sim 2026-12-14), which is why the host passes it in a slot.
function updateStaticsAllocates(): void {
  const r = rig();
  r.cl.loadCell(CELL_A);
  r.cl.loadCell(CELL_B);
  const sa = r.statics!;
  expect(sa.stats.held).toBe(3);
  (r.a as unknown as { loader: { statics: unknown } }).loader = { statics: sa }; // the stub rig never attached dats, so Acgl2 has no loader of its own: hand it the layer the cell loader fills
  let frame = 0;
  const clock = new Float64Array(1); // the host's own shape (install.ts): the clock crosses in a slot, not as an argument
  const step = (): void => { frame++; clock[0] = frame * 0.0161 + 1234.5678; r.a.updateStaticsFrom(clock, 0); };
  for (let i = 0; i < 20000; i++) step(); // tier up first (README "Allocation rules": a path that has not tiered up reads tens of bytes a frame)
  const res = allocPerFrame(step, { frames: 2000 });
  expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(res.noiseFloor + 1);
  const control = positiveControl();
  expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  expect(sa.stats.stepped, 'the loop really stepped').toBeGreaterThan(1000);
}
describe('acgl2 animated cell stabs: allocation (first in the file)', () => {
  it('Acgl2.updateStaticsFrom over the held cell stabs allocates nothing once warm (positive control in the same test)', updateStaticsAllocates);
});

// ------------------------------------------------------------------------------------------------------------------------------ policy and filing
describe('acgl2 animated cell stabs: what is filed and where', () => {
  it('the policy default files animated stabs (C3-an): fileAnimated is true, and false skips them (the switch is live)', () => {
    expect(DEFAULT_STAB_POLICY.fileAnimated).toBe(true);
    expect(DEFAULT_STAB_POLICY.fileScripted).toBe(true);
    const on = rig();
    expect(on.cl.policy.fileAnimated).toBe(true);
    const off = rig();
    off.cl.policy.fileAnimated = false;
    off.cl.loadCell(CELL_A);
    expect(off.cl.stats.animatedSkipped).toBe(3); // the animated cube, the animated + scripted cube, the beam
    expect(off.statics!.stats.held).toBe(0);
    expect(off.cl.stabsOf(CELL_A)!.unfiled.map((u) => u.reason)).toEqual(['animated', 'animated', 'animated']);
  });

  it('every animated stab of a loaded cell is HELD by the static-animation layer (a band object), none is a static row, and stabsOf lists them as filed', () => {
    const r = rig();
    expect(r.cl.loadCell(CELL_A)).toBe(true);
    expect(r.statics!.stats.held).toBe(3);
    expect(r.cl.stats.animatedHeld).toBe(3);
    expect(r.cl.stats.animatedRest).toBe(0);
    expect(r.cl.stats.animatedSkipped).toBe(0);
    expect(r.cl.stats.stabs).toBe(4);
    expect([...r.cl.stabsOf(CELL_A)!.filed]).toEqual([0, 1, 2, 3]);
    expect(r.cl.stabsOf(CELL_A)!.unfiled).toEqual([]);
    // Static rows of cell A: the mesh and the still cube only. The three animated stabs are not among them (they are band rows).
    expect(r.w.cellOwnedParts(CELL_A).map((i) => (r.w.flags[i] & PART_CELL_MESH ? 'mesh' : r.w.objOf[i] >>> 0)).sort()).toEqual(['mesh', 0x02000002].sort());
    // Each held object is filed in cell A's list through its band rows.
    const listed = new Set(r.w.cellListParts(CELL_A));
    for (const id of [0x02000003, 0x02000005, 0x02000006]) for (const row of rowsOf(r, heldPos(r, id).h)) expect(listed.has(row), `0x${id.toString(16)} row ${row} is in cell A's list`).toBe(true);
  });

  it('a held stab sits at its exact DAT frame plus the block offset, on frame 0 of its animation, before any step', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const p = heldPos(r, 0x02000003);
    expect([p.x, p.y, p.z]).toEqual([OX + 11.5, 1, OZ + 11.5]); // AC (x, y, z) -> render (x, z, y); frame 0 adds nothing
  });

  it('a held cell stab never degrades (a cell part has no viewer distance: retail GetViewerDistance is 0 in a cell), a held landscape static does', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    for (const id of [0x02000003, 0x02000005, 0x02000006]) for (const row of rowsOf(r, heldPos(r, id).h)) expect(r.w.flags[row] & PART_NO_DEGRADE, `0x${id.toString(16)} row ${row}`).toBe(PART_NO_DEGRADE);
    const sa = r.statics!;
    expect(sa.tryAdd(0, 0x02000003, ANIM_ID, r.lib.objectFor(0x02000003)!, IDENTITY)).toBe(true);
    const land = rowsOf(r, sa.handleAt(sa.stats.held - 1));
    expect(r.w.flags[land[0]] & PART_NO_DEGRADE).toBe(0);
  });

  it('a held cell stab casts no shadow (a static cell part has caster bits 0), a held landscape static does; heldCells counts the cell stabs now', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const sa = r.statics!;
    expect(sa.stats.heldCells).toBe(3);
    for (const id of [0x02000003, 0x02000005, 0x02000006]) for (const row of rowsOf(r, heldPos(r, id).h)) expect(r.w.casterFlags[row], `0x${id.toString(16)} row ${row}`).toBe(0);
    expect(sa.tryAdd(0, 0x02000003, ANIM_ID, r.lib.objectFor(0x02000003)!, IDENTITY)).toBe(true);
    const land = rowsOf(r, sa.handleAt(sa.stats.held - 1));
    expect(r.w.casterFlags[land[0]], 'the stub store gives a landscape static caster bits').toBe(3);
    expect(sa.stats.held).toBe(4);
    expect(sa.stats.heldCells, 'the landscape static is not a cell stab').toBe(3);
    r.cl.unloadCell(CELL_A);
    expect(sa.stats.heldCells).toBe(0);
    expect(sa.stats.held).toBe(1);
  });

  it('a stab that reaches into another cell is filed in that cell\'s list too, as a still stab is (the spill), though its parts are band rows', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const beam = rowsOf(r, heldPos(r, 0x02000006).h);
    expect(beam).toHaveLength(1);
    expect(new Set(r.w.cellListParts(CELL_B)).has(beam[0]), 'the beam is in B\'s list before B is open').toBe(true);
    expect(new Set(r.w.cellListParts(CELL_B)).has(rowsOf(r, heldPos(r, 0x02000003).h)[0]), 'the cube inside A only is not').toBe(false);
    expect(r.cl.stats.spilled).toBe(1);
  });

  it('a stab with BOTH a script and an animation gets the animated pose here (its script anchor is made by EnvCellRenderer.createCellAnchors, tests/verify-acgl2-cell-anchors.ts) and its mesh is not left at the Resting frame', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const both = heldPos(r, 0x02000005);
    expect([both.x, both.z]).toEqual([OX + 13, OZ + 11]);
    expect(r.cl.stabsOf(CELL_A)!.filed).toContain(2);
  });

  it('a loader with no static-animation layer files an animated stab at its Resting frame (never absent), counted apart', () => {
    const r = rig({ statics: false });
    r.cl.loadCell(CELL_A);
    expect(r.cl.stats.animatedRest).toBe(3);
    expect(r.cl.stats.animatedHeld).toBe(0);
    expect(r.cl.stats.stabs).toBe(4);
    expect(r.w.cellOwnedParts(CELL_A).length).toBe(5); // the mesh and four stabs, all static rows
  });

  it('a stab whose animation carries a TransparentPart hook (the pulse of Setups 0x020010e3 / e5 / e6, 0x020011b9 / b8 / c3: about 820 stabs in the dats) is HELD, and its part pulses through the band row flags (C3-z)', () => {
    const pulse = risingAnim(200);
    pulse.partFrames[0].hooks = [{ hookType: AnimationHookType.TransparentPart, direction: 0, part: 0, start: 0, end: 1, time: 1 } as unknown as AnimationHook];
    const r = rig({ animation: () => pulse, minQuantum: 0 });
    r.cl.loadCell(CELL_A);
    expect(r.statics!.stats.needsHost).toBe(0);
    expect(r.cl.stats.animatedHeld).toBe(3);
    expect(r.cl.stats.animatedRest).toBe(0);
    const { h } = heldPos(r, 0x02000003);
    const row = rowsOf(r, h)[0];
    const sa = r.statics!;
    sa.update(0); sa.update(0.04); // the first step leaves frame 0 and fires its hook: the ramp starts at 0.04
    expect(r.dyn.partTranslucencyOf(h, 0)).toBe(0);
    sa.update(0.54);
    expect(r.dyn.partTranslucencyOf(h, 0)).toBeCloseTo(0.5, 5);
    expect(r.w.flags[row] & (PART_FADED | PART_UNDRAWN), 'half faded: the cell part draws with alpha').toBe(fadeBitsOf(0.5));
    expect(r.w.flags[row] & PART_FADED).toBe(PART_FADED);
    sa.update(1.2);
    expect(r.dyn.partTranslucencyOf(h, 0)).toBe(1);
    expect(r.w.flags[row] & PART_UNDRAWN, 'fully translucent: not drawn').toBe(PART_UNDRAWN);
  });

  it('a stab the layer refuses (a hook that restyles the object, or an unreadable animation) is filed at its Resting frame, counted apart, never absent', () => {
    const hooked = risingAnim();
    hooked.partFrames[0].hooks = [{ hookType: AnimationHookType.TextureVelocity, direction: 0, uSpeed: 1, vSpeed: 0 } as unknown as AnimationHook];
    const r = rig({ animation: () => hooked });
    r.cl.loadCell(CELL_A);
    expect(r.statics!.stats.needsHost).toBe(3);
    expect(r.cl.stats.animatedHeld).toBe(0);
    expect(r.cl.stats.animatedRest).toBe(3);
    expect(r.cl.stats.stabs).toBe(4);
    expect(r.dyn.stats.objects).toBe(0);
    const none = rig({ animation: () => null });
    none.cl.loadCell(CELL_A);
    expect(none.statics!.stats.noAnimation).toBe(3);
    expect(none.cl.stats.animatedRest).toBe(3);
    expect(none.cl.stats.animatedHeld).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------ the loop
describe('acgl2 animated cell stabs: they loop (retail: 30 fps, a step over 2 s only resets the clock)', () => {
  /** The part's world height after the layer was updated to `t` (render y: the stab's z plus the animation's z for the frame in hand). */
  const heightAt = (r: Rig, id: number): number => heldPos(r, id).y;

  it('looped at 30 fps: one animation frame per 1/30 s, wrapping after the last', () => {
    setPoseBlend(false); // the whole keyframe, so the height reads the frame number
    const r = rig({ minQuantum: 0 });
    r.cl.loadCell(CELL_A);
    const sa = r.statics!;
    const T = (k: number): number => k / 30 + 1e-6;
    sa.update(0); // the clock starts
    expect(heightAt(r, 0x02000003)).toBe(1); // frame 0: the stab's z
    sa.update(T(1)); expect(heightAt(r, 0x02000003)).toBeCloseTo(1 + 1, 5);
    sa.update(T(2) + 1e-6); expect(heightAt(r, 0x02000003)).toBeCloseTo(1 + 2, 5);
    sa.update(T(3) + 2e-6); expect(heightAt(r, 0x02000003)).toBeCloseTo(1 + 3, 5);
    sa.update(T(4) + 3e-6); expect(heightAt(r, 0x02000003)).toBeCloseTo(1 + 0, 5); // N_FRAMES = 4: back to frame 0
    // the other animated stabs loop on the same clock, from their own z
    expect(heightAt(r, 0x02000005)).toBeCloseTo(1 + 0, 5);
    expect(heightAt(r, 0x02000006)).toBeCloseTo(2 + 0, 5);
    expect(sa.stats.stepped).toBe(4 * 3);
  });

  it('retail pacing (MIN_QUANTUM 1/30): a 0.02 s update does not step, and the 0.02 s are kept (accumulate to the next quantum)', () => {
    setPoseBlend(false);
    const r = rig();
    r.cl.loadCell(CELL_A);
    const sa = r.statics!;
    sa.update(10);
    sa.update(10.02); expect(heightAt(r, 0x02000003)).toBe(1); // under a quantum: held
    expect(sa.stats.stepped).toBe(0);
    sa.update(10.034); expect(heightAt(r, 0x02000003)).toBeCloseTo(2, 5); // 0.034 since the last step: one frame
    expect(sa.stats.stepped).toBe(3);
  });

  it('a step longer than 2 s (HUGE_QUANTUM) only resets the clock: the pose does not advance, and the next normal step resumes from it', () => {
    setPoseBlend(false);
    const r = rig();
    r.cl.loadCell(CELL_A);
    const sa = r.statics!;
    sa.update(0);
    sa.update(1 / 30 + 1e-4);
    expect(heightAt(r, 0x02000003)).toBeCloseTo(2, 5);
    const stepped = sa.stats.stepped;
    sa.update(1 / 30 + 1e-4 + 2.5); // a 2.5 s gap
    expect(heightAt(r, 0x02000003)).toBeCloseTo(2, 5);
    expect(sa.stats.stepped).toBe(stepped);
    expect(sa.stats.resets).toBe(3); // the three stabs
    sa.update(1 / 30 + 1e-4 + 2.5 + 0.04); // 0.04 s later: an ordinary step, the 2.5 s are gone
    expect(heightAt(r, 0x02000003)).toBeCloseTo(3, 5);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------ the cell's life
describe('acgl2 animated cell stabs: they live and die with their cell', () => {
  it('unloading the cell frees its held stabs (band rows, cell-list nodes); a still-open neighbour keeps what it holds', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    r.cl.loadCell(CELL_B);
    const beamRows = rowsOf(r, heldPos(r, 0x02000006).h);
    expect(r.statics!.stats.held).toBe(3);
    expect(r.dyn.stats.objects).toBe(3);
    r.cl.unloadCell(CELL_A);
    expect(r.statics!.stats.held).toBe(0);
    expect(r.dyn.stats.objects).toBe(0);
    expect(r.dyn.stats.bandUsed).toBe(0);
    expect(new Set(r.w.cellListParts(CELL_B)).has(beamRows[0]), 'the beam left B\'s list with its owner').toBe(false);
    expect(r.cl.stabsOf(CELL_A)).toBeUndefined();
    // coming back loads them again
    expect(r.cl.loadCell(CELL_A)).toBe(true);
    expect(r.statics!.stats.held).toBe(3);
  });

  it('a block\'s unload or object clear does not take a cell\'s stabs (removeSlot is the landscape\'s), only unloadCell does', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const slot = r.w.slotOf(CELL_A);
    expect(slot).toBeGreaterThanOrEqual(0);
    r.statics!.removeSlot(slot);
    expect(r.statics!.stats.held).toBe(3);
    r.statics!.removeCell(0xa9b40199); // another cell: nothing
    expect(r.statics!.stats.held).toBe(3);
    r.statics!.removeCell(CELL_A);
    expect(r.statics!.stats.held).toBe(0);
  });

  it('an animation that has not arrived yet (a streamed file on its way) refuses the cell and holds nothing; the retry after the arrival holds it, once', () => {
    let arrived = false;
    const anim = risingAnim();
    const src = { getFileData: (id: number): ArrayBuffer | null => { if (!arrived) { noteDatMiss(); return null; } return id === ANIM_ID ? new ArrayBuffer(1) : null; } };
    const r = rig({ animation: (id) => { const d = readStruct(src, id); return d ? anim : null; } });
    expect(r.cl.loadCell(CELL_A)).toBe(false);
    expect(r.statics!.stats.held).toBe(0);
    expect(r.dyn.stats.objects).toBe(0);
    expect(r.w.liveCells).toBe(0);
    expect(r.cl.stats.stabs).toBe(0);
    expect(r.cl.stats.animatedHeld).toBe(0);
    arrived = true;
    expect(r.cl.loadCell(CELL_A)).toBe(true);
    expect(r.statics!.stats.held).toBe(3);
    expect(r.cl.stats.animatedHeld).toBe(3);
    expect(r.cl.stats.stabs).toBe(4);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------ real dats
interface GoldenStab {
  label: string; cellId: number; index: number; setupId: number; animId: number; animFrames: number; hasScript: boolean;
  entry: number[]; partIndex: number[]; partScale: Array<[number, number, number] | null>; frames: number[][];
}
interface Golden { generatedAt: string; dt: number; steps: number; times: number[]; poseBlend: boolean; stabs: GoldenStab[] }
const GOLDEN_PATH = resolve(__dirname, 'fixtures', 'acgl2-cell-stab-anim-golden.json');
const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell) && existsSync(GOLDEN_PATH);

/** `T * R * S` of a part's recorded local pose (position, quaternion, scale), column-major: what three composed for the part node. */
function composeLocal(f: number[], o: number, s: [number, number, number] | null): number[] {
  const [x, y, z, w] = [f[o + 3], f[o + 4], f[o + 5], f[o + 6]];
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
  const [sx, sy, sz] = s ?? [1, 1, 1];
  return [(1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0, (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0, (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0, f[o], f[o + 1], f[o + 2], 1];
}
function mul(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let v = 0; for (let k = 0; k < 4; k++) v += a[k * 4 + r] * b[c * 4 + k]; out[c * 4 + r] = v; }
  return out;
}

describe.skipIf(!HAS_DATS)('acgl2 animated cell stabs vs frames recorded from the three.js driver (real dats)', () => {
  let golden: Golden;
  let portal: ReturnType<typeof openDat>;
  let cell: ReturnType<typeof openDat>;
  let dats: Acgl2Dats;
  beforeAll(() => {
    golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as Golden;
    portal = openDat(DAT_PATHS.portal);
    cell = openDat(DAT_PATHS.cell);
    dats = { cell, portal: portal as never, region: new RegionDesc(new DatReader(portal.getFileData(0x13000000)!)) };
  }, 300_000); // opening the two dats is slow on a loaded queue machine (60 s default timed out twice)
  const fresh = (staticMinQuantum?: number): Acgl2 => {
    const a = new Acgl2({ gl: createFakeGl().gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS, staticMinQuantum });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats(dats);
    return a;
  };

  it('the fixture is what its header says: three real animated stabs (one in landblock 0x0007, one with a script, one with three or more parts), 61 frames, and every one really moves', () => {
    expect(golden.stabs).toHaveLength(3);
    expect(golden.stabs.some((s) => s.cellId >>> 16 === 0x0007), 'a stab of the Town / Drift network').toBe(true);
    expect(golden.stabs.some((s) => s.hasScript), 'a stab with a script as well').toBe(true);
    expect(golden.stabs.some((s) => s.partIndex.length >= 3), 'a stab with three or more parts').toBe(true);
    expect(golden.steps).toBe(60);
    expect(golden.poseBlend).toBe(true);
    expect(golden.generatedAt).toMatch(/^[0-9a-f]{40}$/);
    for (const s of golden.stabs) {
      expect(s.frames.length).toBe(61);
      let moved = 0;
      for (let k = 1; k <= golden.steps; k++) if (s.frames[k].some((v, c) => Math.abs(v - s.frames[k - 1][c]) > 1e-9)) moved++;
      expect(moved, `${s.label}: 0x${s.setupId.toString(16)} moves between steps`).toBeGreaterThan(0);
    }
  });

  for (const [mode, minQuantum] of [['every-frame stepping (minQuantum 0, the three.js driver)', 0], ["retail's pacing (MIN_QUANTUM)", undefined]] as const) {
    it(`every part of every recorded stab, every step: ${mode}`, () => {
      const a = fresh(minQuantum);
      const sa = a.statics!;
      expect(sa).not.toBeNull();
      const dyn = a.world!.dyn!;
      const got = new Float64Array(16);
      for (const s of golden.stabs) {
        const tag = `${s.label} (cell 0x${s.cellId.toString(16)}, 0x${s.setupId.toString(16)})`;
        expect(a.loadCell(s.cellId), `${tag}: the cell loads`).toBe(true);
        expect(a.cellStabs(s.cellId)!.filed, `${tag}: the stab is filed`).toContain(s.index);
        // The held object of this stab: the one of the Setup whose frame-0 pose is the recorded one at the recorded placement (a cell holds several stabs of one Setup at times).
        const want = (k: number, j: number): number[] => mul(s.entry, composeLocal(s.frames[k], 7 * j, s.partScale[j]));
        let k0 = -1;
        for (let k = 0; k < sa.stats.held && k0 < 0; k++) {
          if (sa.setupAt(k) !== (s.setupId | 0)) continue;
          dyn.partWorldInto(sa.handleAt(k), 0, got);
          const w0 = want(0, 0);
          let same = true;
          for (let c = 0; c < 16; c++) if (Math.abs(got[c] - w0[c]) > 1e-6) same = false;
          if (same) k0 = k;
        }
        expect(k0, `${tag}: a held object stands where the old client placed it, on frame 0`).toBeGreaterThanOrEqual(0);
        const h = sa.handleAt(k0);
        const rec = dyn.recOf(h)!;
        const check = (step: number, at: number): void => {
          for (let i = 0; i < rec.parts.length; i++) {
            const j = s.partIndex.indexOf(rec.parts[i].index);
            expect(j, `${tag}: part ${rec.parts[i].index} is in the recording`).toBeGreaterThanOrEqual(0);
            const w = want(step, j);
            expect(dyn.partWorldInto(h, i, got)).toBe(true);
            for (let c = 0; c < 16; c++) expect(Math.abs(got[c] - w[c]), `${tag} update ${at} (three step ${step}) part ${j} element ${c}: ${got[c]} vs ${w[c]}`).toBeLessThan(1e-6);
          }
        };
        // Its band rows are in its cell's list: it is drawn with the cell.
        const listed = new Set(a.world!.cellListParts(s.cellId));
        const rows = { first: 0, count: 0 };
        expect(dyn.rowsOf(h, rows)).toBe(true);
        for (let r = 0; r < rows.count; r++) expect(listed.has(rows.first + r), `${tag}: row ${r} is in the cell's list`).toBe(true);
        check(0, 0);
        a.updateStatics(golden.times[0]);
        // Others held by the same cells step too; the recorded stab is compared at every sample.
        for (let at = 1; at <= golden.steps; at++) {
          a.updateStatics(golden.times[at]);
          // every-frame: three's step `at`. Paced: dt 0.0161 s, so a step lands on every third update and the pose holds between them.
          check(minQuantum === 0 ? at : 3 * Math.floor(at / 3), at);
        }
        a.unloadCell(s.cellId);
      }
      expect(sa.stats.held, 'every cell unloaded: nothing held').toBe(0);
      expect(dyn.stats.objects).toBe(0);
    }, 120_000);
  }
});

// ------------------------------------------------------------------------------------------------------------------------------ allocation, last
describe('acgl2 animated cell stabs: allocation (last in the file)', () => {
  it('Acgl2.updateStaticsFrom over the held cell stabs allocates nothing once warm, after every other test of the file has run', updateStaticsAllocates);
});
