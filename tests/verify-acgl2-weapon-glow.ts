/**
 * acgl2 elemental weapon lights (E7, docs/acgl2-dropped-enhanced.md section 7), dat-free: a wielded weapon with an element, and a missile in flight with one, carry a light that
 * reaches BOTH tables (the outdoor glow region and the env cells' dynamic lights), and the host decides who carries one from the `lights` effect.
 *
 * Expected values are worked by hand from the pre-acgl2 build (git show 95ea11c5:packages/renderer/src/dreamweave/gfx/lights/weaponLights.ts): intensity 1.8, range 8, the light 0.6 m up the
 * item's own axis, orange / violet / pale blue / green for Fire / Lightning / Frost / Acid, scan every 15 frames, a missile's at its origin. The frame tests drive the real
 * `Acgl2.beginFrame` and decode the Lights block as uploaded to the (fake) GL buffer, which is what the shaders read.
 */
import { describe, expect, it } from 'vitest';
import type { SetupPartsSource } from '../packages/world-geom/src/index.js';
import { PLACEMENT_RESTING, acFrameMatrix, resolveSetupParts } from '../packages/world-geom/src/index.js';
import { PIPE_MESH_OPAQUE, ServerObjects, type CellFrameInput, type ObjectRec, type ServerObjectLib } from '../packages/acgl2/src/index.js';
import { GLOW_OFFSET, LIGHTS_OFFSET, LIGHT_BYTES, LightTable } from '../packages/acgl2/src/gl/Lights.js';
import { GlowIndex } from '../packages/acgl2/src/world/GlowLights.js';
import { CellIdLookup, LightList } from '../packages/acgl2/src/world/ObjectLights.js';
import { createGlowRecord } from '../packages/world-geom/src/records/glow.js';
import { GlowHost } from '../packages/renderer/src/dreamweave/acgl2/glowHost.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import {
  WEAPON_INTENSITY, WEAPON_LIGHT_OFFSET_Y, WEAPON_RANGE, WEAPON_SCAN_FRAMES, WeaponGlowAdopter, type WeaponGlowFeed, type WeaponGlowSources, type WeaponGlowTarget,
} from '../packages/renderer/src/dreamweave/acgl2/weaponGlow.ts';
import { UI_EFFECTS_ACID, UI_EFFECTS_FIRE, UI_EFFECTS_FROST, UI_EFFECTS_LIGHTNING } from '../packages/renderer/src/dreamweave/gfx/lights/elementLight.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { addChain, addMesh, frame, listRig } from './_harness/acgl2ListRig.ts';

// ---------------------------------------------------------------------------------------------------------------------------- the scene
const G = (n: number): number => 0x01000000 + n;
const SWORD_ID = 0x02000100;
const HOLDER_ID = 0x02000300;
const IDENT = { x: 0, y: 0, z: 0, w: 1 };
const SWORD_SETUP = {
  parts: [G(1)],
  placementFrames: new Map([[PLACEMENT_RESTING, { frames: [{ origin: { x: 0, y: 0, z: 0 }, orientation: IDENT }], hooks: [] }]]),
  defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map(), lights: new Map(),
} as unknown as SetupPartsSource;
/** A one-part holder whose part sits at AC (0.5, 0, 1) and which holds at location 1 with the hold frame origin AC (0.1, 0, 0), identity rotations. */
const HOLDER_SETUP = {
  parts: [G(2)],
  placementFrames: new Map([[PLACEMENT_RESTING, { frames: [{ origin: { x: 0.5, y: 0, z: 1 }, orientation: IDENT }], hooks: [] }]]),
  defaultScale: [], parentIndex: [], connectionPoints: new Map(), lights: new Map(),
  holdingLocations: new Map([[1, { partId: 0, frame: { origin: { x: 0.1, y: 0, z: 0 }, orientation: IDENT } }]]),
} as unknown as SetupPartsSource;

const BX = 0x0a, BY = 0x0b;
const BLOCK = (BX << 24 | BY << 16) >>> 0;
const OX = BX * 192, OZ = BY * 192;
const CELL = (BLOCK | 0x100 | 1) >>> 0;
const CAM: [number, number, number] = [OX + 12, 2, OZ + 1];

function scene() {
  const r = listRig({ dynamicParts: 16 });
  const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
  const setups = new Map<number, SetupPartsSource>([[SWORD_ID, SWORD_SETUP], [HOLDER_ID, HOLDER_SETUP]]);
  const records = new Map<number, ObjectRec>();
  const lib: ServerObjectLib = {
    setupOf: (id) => setups.get(id) ?? null,
    objectFor: (id) => {
      let rec = records.get(id);
      if (!rec) {
        rec = { objId: id, parts: [], key: id, refs: 0 };
        for (const p of resolveSetupParts(setups.get(id)!)) rec.parts.push({ gfxId: p.gfxObjId, chain, local: acFrameMatrix(p.frame.origin, p.frame.orientation, p.scale), index: p.partIndex, scale: null });
        records.set(id, rec);
      }
      return rec;
    },
    objectForParts: (id) => lib.objectFor(id, false),
  };
  const so = new ServerObjects(r.w.dyn!, lib);
  (r.a as unknown as { serverObjects: ServerObjects }).serverObjects = so; // the dat-free rig has no dats to build the layer from
  const pool = new CellIdLookup();
  pool.reset(Uint32Array.of(CELL), 1);
  return { r, so, pool };
}
const entry = (x: number, y: number, z: number): Float64Array => Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
const round = (v: ArrayLike<number>, n = 3): number[] => Array.from(v, (x) => +x.toFixed(n));
const FIRE = [1.0, 0.55, 0.22]; // old weaponLights.ts:58-61 (orange, violet, pale blue, green)
const DEF = (c: number[], offY = WEAPON_LIGHT_OFFSET_Y): number[] => [0, offY, 0, c[0], c[1], c[2], WEAPON_INTENSITY, WEAPON_RANGE];

/** A held sword: the holder at (10, 0, 0) in CELL (or outdoors when `cell` is null), the sword attached at location 1 carrying `def`. */
function held(cell: boolean, def: number[] | null = DEF(FIRE)) {
  const S = scene();
  const holder = S.so.create({ setupId: HOLDER_ID }), sword = S.so.create({ setupId: SWORD_ID });
  S.so.setPose(holder, entry(10, 0, 0), null, cell ? [CELL] : null, cell ? 1 : 0);
  expect(S.so.attach(holder, sword, 1)).toBe(true);
  if (def) expect(S.so.setGlow(sword, def)).toBe(true);
  return { ...S, holder, sword };
}

// -------------------------------------------------------------------------------------------------------------------- ServerObjects
describe('ServerObjects.setGlow / collectGlow: where the light is and when it is there', () => {
  it('a held sword: the light is the holder part frame x the hold frame x the offset (0, 0.6, 0) in render axes, colour and range as set, the falloff the range over the hardware 1.5', () => {
    const { so, holder } = held(false);
    const out = new LightList();
    so.collectGlow(null, out, 1);
    expect(out.count).toBe(1);
    // render axes (x, z, y): holder (10, 0, 0) + part AC (0.5, 0, 1) = (0.5, 1, 0) + hold AC (0.1, 0, 0) = (0.1, 0, 0) -> (10.6, 1, 0); + offset (0, 0.6, 0) = (10.6, 1.6, 0)
    expect(round(out.data.subarray(0, 3))).toEqual([10.6, 1.6, 0]);
    expect(round(out.data.subarray(3, 6))).toEqual(FIRE);
    expect(out.data[6]).toBeCloseTo(1.8, 9); // intensity x gain 1
    expect(out.data[7] * 1.5).toBeCloseTo(8, 9);
    expect(round(out.rank.subarray(0, 3))).toEqual([10.6, 1, 0]); // ranked from the item's origin
    so.setPose(holder, entry(20, 0, 5), null, null, 0); // follows the holder
    out.clear(); so.collectGlow(null, out, 1);
    expect(round(out.data.subarray(0, 3))).toEqual([20.6, 1.6, 5]);
  });
  it('the gain multiplies the intensity and nothing else; gain 0 gives a light of intensity 0 (the caller does not ask)', () => {
    const { so } = held(false);
    const out = new LightList();
    so.collectGlow(null, out, 0.8);
    expect(out.data[6]).toBeCloseTo(1.44, 9);
    expect(round(out.data.subarray(3, 6))).toEqual(FIRE);
  });
  it('a pool: only an object whose cell is in it; outdoors (no cell) it is in no pool but still collected with no pool', () => {
    const indoors = held(true), outdoors = held(false);
    const a = new LightList(), b = new LightList(), c = new LightList();
    indoors.so.collectGlow(indoors.pool, a, 1);
    outdoors.so.collectGlow(outdoors.pool, b, 1);
    outdoors.so.collectGlow(null, c, 1);
    expect([a.count, b.count, c.count]).toEqual([1, 0, 1]);
    const other = new CellIdLookup();
    other.reset(Uint32Array.of(0xa9b40151), 1);
    const d = new LightList();
    indoors.so.collectGlow(other, d, 1);
    expect(d.count).toBe(0);
  });
  it('it is in the world as the holder is: hide keeps it, hide(leaveWorld) and detach take it out, a pose brings it back, removing the holder removes it', () => {
    const { so, holder, sword } = held(true);
    const n = (): number => { const o = new LightList(); so.collectGlow(null, o, 1); return o.count; };
    expect(n()).toBe(1);
    so.hide(holder);
    expect(n()).toBe(1);
    so.hide(holder, true);
    expect(n()).toBe(0);
    so.setPose(holder, entry(10, 0, 0), null, [CELL], 1);
    expect(n()).toBe(1);
    expect(so.detach(sword)).toBe(true);
    expect(n()).toBe(0);
    expect(so.glowObjects, 'a detached item keeps its glow definition').toBe(1);
    expect(so.attach(holder, sword, 1)).toBe(true);
    expect(n()).toBe(1);
    so.remove(holder);
    expect([so.glowObjects, n(), so.isLive(sword)]).toEqual([0, 0, false]);
  });
  it('setGlow(null), a def with no range or intensity, a non-finite number and a dead handle: none, none, none, false', () => {
    const { so, sword } = held(true);
    expect(so.setGlow(sword, null)).toBe(true);
    expect(so.glowObjects).toBe(0);
    for (const bad of [[0, 0.6, 0, 1, 1, 1, 0, 8], [0, 0.6, 0, 1, 1, 1, 1.8, 0], [0, NaN, 0, 1, 1, 1, 1.8, 8], [0, 0.6, 0, 1, 1, 1, 1.8]]) {
      expect(so.setGlow(sword, bad)).toBe(true);
      expect(so.glowObjects).toBe(0);
    }
    expect(so.setGlow(sword, DEF(FIRE))).toBe(true);
    expect(so.setGlow(sword, DEF(FIRE))).toBe(true);
    expect(so.glowObjects, 'set twice is still one').toBe(1);
    expect(so.setGlow(0x7fffffff, DEF(FIRE))).toBe(false);
  });
  it('a missile (an object of its own, offset 0) is lit where it is posed; a Setup-light-free object with no glow adds nothing', () => {
    const { so } = scene();
    const arrow = so.create({ setupId: SWORD_ID }), plain = so.create({ setupId: SWORD_ID });
    so.setPose(arrow, entry(5, 2, 7), null, null, 0);
    so.setPose(plain, entry(6, 2, 7), null, null, 0);
    so.setGlow(arrow, DEF([0.5, 0.75, 1.0], 0));
    const out = new LightList();
    so.collectGlow(null, out, 1);
    expect(out.count).toBe(1);
    expect(round(out.data.subarray(0, 3))).toEqual([5, 2, 7]);
  });
});

// ----------------------------------------------------------------------------------------------------------------------- the glow region
describe('GlowIndex.setWeapons: the weapon lights are ranked with the statics, never multiplied by the statics\' gain', () => {
  const stat = (x: number, z: number, range = 8): Float64Array => Float64Array.from([x, 1, z, 1, 0.5, 0.25, range]);
  const list = (...rows: number[][]): LightList => { const l = new LightList(); for (const r of rows) l.add(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[0], r[1], r[2]); return l; };
  it('a weapon light is written as colour x intensity (the gain is in the intensity already) with range = falloff x 1.5, and a static keeps colour x the statics\' gain', () => {
    const idx = new GlowIndex();
    idx.setBlock(1, stat(3, 0));
    idx.setWeapons(list([1, 1, 0, 1, 0.55, 0.22, 1.44, 8 / 1.5]));
    const t = new LightTable(); t.reset([0, 0, 0]);
    expect(idx.fill(t, [0, 0, 0], 0.5)).toBe(2);
    const f = new Float32Array(t.bytes.buffer);
    const o = GLOW_OFFSET >> 2;
    // nearest first: the weapon (1 m) then the static (3 m)
    expect(round(f.subarray(o, o + 8), 4)).toEqual([1, 1, 0, 8, 1.44, 0.792, 0.3168, 0]);
    expect(round(f.subarray(o + 8, o + 16), 4)).toEqual([3, 1, 0, 8, 0.5, 0.25, 0.125, 0]);
  });
  it('the statics\' gain 0 (a sealed viewer, the effect off) still shows the weapons, and no weapons at gain 0 writes nothing', () => {
    const idx = new GlowIndex();
    idx.setBlock(1, stat(3, 0));
    idx.setWeapons(list([1, 1, 0, 1, 1, 1, 1.8, 8 / 1.5]));
    const t = new LightTable(); t.reset([0, 0, 0]);
    expect(idx.fill(t, [0, 0, 0], 0)).toBe(1);
    idx.setWeapons(new LightList());
    t.reset([0, 0, 0]);
    expect(idx.fill(t, [0, 0, 0], 0)).toBe(0);
    expect(t.glowCount).toBe(0);
  });
  it('the 8 slots are shared: nine candidates keep the nearest eight whichever table they came from, and a farther weapon is the one dropped', () => {
    const idx = new GlowIndex();
    const statics: number[] = [];
    for (let i = 0; i < 8; i++) statics.push(2 + i, 1, 0, 1, 1, 1, 8);
    idx.setBlock(1, Float64Array.from(statics));
    idx.setWeapons(list([60, 1, 0, 1, 1, 1, 1.8, 8 / 1.5]));
    const t = new LightTable(); t.reset([0, 0, 0]);
    expect(idx.fill(t, [0, 0, 0], 1)).toBe(8);
    idx.setWeapons(list([0.5, 1, 0, 1, 0, 0, 1.8, 8 / 1.5]));
    t.reset([0, 0, 0]);
    expect(idx.fill(t, [0, 0, 0], 1)).toBe(8);
    const f = new Float32Array(t.bytes.buffer);
    expect(f[GLOW_OFFSET >> 2]).toBeCloseTo(0.5, 6); // the weapon is the nearest and is in; the eighth static (x 9) went out
    expect(f[(GLOW_OFFSET >> 2) + 7 * 8]).toBeCloseTo(8, 6);
  });
});

// ------------------------------------------------------------------------------------------------------------------------ the real frame
function cellFrame(ids: number[], mode: number, landscape: boolean): CellFrameInput {
  const set = (v: number[]): { ids: Uint32Array; count: number; has: (id: number) => boolean } => { const a = new Uint32Array(64); v.forEach((x, i) => { a[i] = x; }); return { ids: a, count: v.length, has: (id: number) => v.includes(id) }; };
  return { mode, frameNo: 1, landscape, drawn: set(ids), rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: { ids: new Uint32Array(0), count: 0 }, pool: set(ids) };
}
/** The Lights block as the shader reads it (the uploaded GL buffer): the head, the lights in use and the glow region. */
function uploaded(r: ReturnType<typeof scene>['r']): { head: number[]; lights: number[][]; glow: number[][] } {
  const b = r.fake.bufferBytes((r.a as unknown as { lights: { buffer: unknown } }).lights.buffer)!;
  const f = new Float32Array(b.buffer, b.byteOffset, b.byteLength >> 2), i = new Int32Array(b.buffer, b.byteOffset, b.byteLength >> 2);
  const rec = (off: number): number[] => round(f.subarray(off >> 2, (off >> 2) + 8), 4);
  const head = [i[0], i[1], i[2]];
  const lights: number[][] = [], glow: number[][] = [];
  for (let k = 0; k < head[0]; k++) lights.push(rec(LIGHTS_OFFSET + k * LIGHT_BYTES));
  for (let k = 0; k < head[2]; k++) glow.push(rec(GLOW_OFFSET + k * LIGHT_BYTES));
  return { head, lights, glow };
}

describe('Acgl2.beginFrame: the weapon light reaches both tables', () => {
  // the holder at (10, 0, 0) in render axes, the camera at (OX + 12, 2, OZ + 1) is far from it: place the scene at the camera instead
  const at = (cell: boolean) => {
    const S = scene();
    const holder = S.so.create({ setupId: HOLDER_ID }), sword = S.so.create({ setupId: SWORD_ID });
    S.so.setPose(holder, entry(OX + 12, 1, OZ + 5), null, cell ? [CELL] : null, cell ? 1 : 0);
    S.so.attach(holder, sword, 1);
    S.so.setGlow(sword, DEF(FIRE));
    return { ...S, holder, sword };
  };
  // holder (OX+12, 1, OZ+5) + part (0.5, 1, 0) + hold (0.1, 0, 0) + offset (0, 0.6, 0) = (OX + 12.6, 2.6, OZ + 5); the camera-relative position is (0.6, 0.6, 4)
  it('outdoors: the weapon is a glow-region light (camera-relative position, range 8, colour x 1.8 x the weapon gain), and no retail light, no set', () => {
    const { r } = at(false);
    r.a.beginFrame({ ...frame(CAM), weaponGlowGain: 0.8 });
    expect(r.a.lightTable.glowCount).toBe(1);
    const u = uploaded(r);
    expect(u.head).toEqual([0, 0, 1]);
    expect(u.glow).toEqual([[0.6, 0.6, 4, 8, 1.44, 0.792, 0.3168, 0]]);
  });
  it('the effect off (no weaponGlowGain, or 0): nothing is collected, nothing is written, and no upload happens at all (the same frame as without the feature)', () => {
    const { r } = at(false);
    const before = (r.a as unknown as { lights: { uploads: number } }).lights.uploads;
    r.a.beginFrame(frame(CAM));
    r.a.beginFrame({ ...frame(CAM), weaponGlowGain: 0 });
    expect(r.a.lightTable.glowCount).toBe(0);
    expect((r.a as unknown as { lights: { uploads: number } }).lights.uploads).toBe(before);
    // and the frame after a lit one clears the block's count rather than leaving the glow in it
    r.a.beginFrame({ ...frame(CAM), weaponGlowGain: 0.8 });
    expect(uploaded(r).head[2]).toBe(1);
    r.a.beginFrame(frame(CAM));
    expect(uploaded(r).head[2]).toBe(0);
  });
  it('indoors (a cell frame whose pool holds the holder\'s cell): the same weapon is a DYNAMIC light of the Lights table, range 8, colour = the element, intensity 1.8 x the gain', () => {
    const { r } = at(true);
    r.a.setCellFrame(cellFrame([CELL], 1, false));
    r.a.beginFrame({ ...frame(CAM), weaponGlowGain: 0.8 });
    const u = uploaded(r);
    expect(u.head[0]).toBe(1);
    // x y z camera-relative, range = falloff (8 / 1.5) x 1.5, colour x intensity, w = 0: a dynamic light
    expect(u.lights).toEqual([[0.6, 0.6, 4, 8, 1.44 * 1.0, 0.792, 0.3168, 0]]);
    expect(u.head[2], 'mode 1 draws the landscape too: the weapon is in the glow region as well').toBe(1);
  });
  it('a sealed interior (cell frame mode 2): the dynamic light is there, the glow region is not (the land and mesh programs draw nothing there)', () => {
    const { r } = at(true);
    r.a.setCellFrame(cellFrame([CELL], 2, false));
    r.a.beginFrame({ ...frame(CAM), weaponGlowGain: 0.8 });
    const u = uploaded(r);
    expect(u.head[0]).toBe(1);
    expect(u.head[2]).toBe(0);
  });
  it('a holder in a cell that is NOT in the pool lights no cell, and the weapon gain 0 adds no dynamic light either', () => {
    const S = at(true);
    S.r.a.setCellFrame(cellFrame([(BLOCK | 0x100 | 9) >>> 0], 1, false));
    S.r.a.beginFrame({ ...frame(CAM), weaponGlowGain: 0.8 });
    expect(uploaded(S.r).head[0]).toBe(0);
    const T = at(true);
    T.r.a.setCellFrame(cellFrame([CELL], 1, false));
    T.r.a.beginFrame(frame(CAM));
    expect(uploaded(T.r).head[0]).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------- the host
describe('the host gain: daylight outdoors, night in a cell, 0 with the effect off, no step at a doorway', () => {
  const ctx = (lights: boolean, sealed: boolean, indoorView: boolean) => ({ effects: { lights }, env: { sealedInterior: () => sealed, indoorView: () => indoorView } }) as never;
  const sky = (sunY: number, level: number) => ({ sunDir: new Float64Array([0, sunY, 0]), sunIntensity: level }) as never;
  const clock = () => { const c = { t: 100 }; return { c, now: () => c.t }; };
  it('outdoors at noon the weapon gain is the daylight one (0.8 x 0.15), at night 0.8; a sealed interior at once the night gain; the statics keep their own rule', () => {
    const record = createGlowRecord();
    const { now } = clock();
    const noon = new GlowHost({ record, lights: sky(1, 1), now });
    noon.frame(ctx(true, false, false));
    expect([+record.gain.toFixed(9), +record.weaponGain.toFixed(9)]).toEqual([0.12, 0.12]);
    const night = new GlowHost({ record, lights: sky(-1, 0.1), now });
    night.frame(ctx(true, false, false));
    expect(record.weaponGain).toBe(0.8);
    const dungeon = new GlowHost({ record, lights: sky(1, 1), now });
    dungeon.frame(ctx(true, true, false)); // the first frame of the effect is exact: no ramp from 0
    expect([record.gain, record.weaponGain]).toEqual([0, 0.8]);
  });
  it('the doorway at noon: indoorView going true ramps 0.12 to 0.8 over about 0.34 s (2 per second), never a step; leaving ramps back; the lamp statics\' gain is not ramped', () => {
    const record = createGlowRecord();
    const { c, now } = clock();
    const h = new GlowHost({ record, lights: sky(1, 1), now });
    h.frame(ctx(true, false, false));
    const seq: number[] = [];
    for (let i = 0; i < 5; i++) { c.t += 0.1; h.frame(ctx(true, false, true)); seq.push(record.weaponGain); }
    expect(seq.map((v) => +v.toFixed(6))).toEqual([0.32, 0.52, 0.72, 0.8, 0.8]);
    expect(+record.gain.toFixed(9), 'the statics\' gain follows the sun, not the door').toBe(0.12);
    const back: number[] = [];
    for (let i = 0; i < 5; i++) { c.t += 0.1; h.frame(ctx(true, false, false)); back.push(record.weaponGain); }
    expect(back.map((v) => +v.toFixed(6))).toEqual([0.6, 0.4, 0.2, 0.12, 0.12]);
    // no frame moves more than the ramp allows: the largest single step is 2 x dt
    const all = [0.12, ...seq, ...back];
    let worst = 0; for (let i = 1; i < all.length; i++) worst = Math.max(worst, Math.abs(all[i]! - all[i - 1]!));
    expect(worst).toBeLessThanOrEqual(0.2 + 1e-9);
  });
  it('0 is exact both ways: the effect off writes 0 at once, and turning it on again starts at the target, not from a ramp', () => {
    const record = createGlowRecord();
    const { c, now } = clock();
    const h = new GlowHost({ record, lights: sky(1, 1), now });
    h.frame(ctx(true, false, true));
    expect(record.weaponGain).toBe(0.8);
    c.t += 0.016; h.frame(ctx(false, false, true));
    expect(record.weaponGain).toBe(0);
    c.t += 0.016; h.frame(ctx(true, false, false));
    expect(+record.weaponGain.toFixed(9)).toBe(0.12);
  });
  it('the Low tier (no `lights` effect) writes 0 in both, and the frame after clears them', () => {
    const record = createGlowRecord();
    const h = new GlowHost({ record, lights: sky(-1, 0.1) });
    h.frame(ctx(false, false, false));
    expect([record.gain, record.weaponGain]).toEqual([0, 0]);
    h.frame(ctx(true, false, false));
    h.endFrame();
    expect([record.gain, record.weaponGain]).toEqual([0, 0]);
  });
  it('the frame input carries the record\'s weapon gain as FrameInput.weaponGlowGain', () => {
    const record = createGlowRecord();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), glow: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    record.weaponGain = 0.8;
    expect(b.build(true).weaponGlowGain).toBe(0.8);
    record.weaponGain = 0;
    expect(b.build(true).weaponGlowGain).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------- the adopter
describe('WeaponGlowAdopter: who carries a light', () => {
  interface Calls { set: Array<{ h: number; def: number[] | null }> }
  function fixture() {
    const calls: Calls = { set: [] };
    const alive = new Set<number>([11, 12, 13, 21, 22]);
    const target: WeaponGlowTarget = { setGlow: (h, def) => { calls.set.push({ h, def: def ? Array.from(def) : null }); return alive.has(h); } };
    const heldCopies: Array<[number, number]> = []; // handle, item guid
    const handles = new Map<number, number>();
    const feed: WeaponGlowFeed = { forEachHeldCopy: (v) => { for (const [h, g] of heldCopies) v(h, g); }, handleOf: (g) => handles.get(g) ?? -1 };
    const own = new Map<number, number>(), objs = new Map<number, { uiEffects?: number; wireUiEffects?: number }>();
    const missiles: Array<{ guid: number; uiEffects?: number; wireUiEffects?: number }> = [];
    const sources: WeaponGlowSources = { ownItemUiEffects: (g) => own.get(g), objectOf: (g) => objs.get(g), liveProjectiles: () => missiles };
    const record = createGlowRecord();
    record.weaponGain = 0.8;
    const ad = new WeaponGlowAdopter(sources, record);
    return { calls, target, heldCopies, handles, feed, own, objs, missiles, record, ad };
  }
  const colour = (c: number[]): number[] => [0, WEAPON_LIGHT_OFFSET_Y, 0, c[0], c[1], c[2], 1.8, 8];

  it('the four elements, in the old order (Fire, Lightning, Frost, Acid), colours and constants from weaponLights.ts', () => {
    const f = fixture();
    f.heldCopies.push([11, 1], [12, 2], [13, 3]);
    f.own.set(1, UI_EFFECTS_FIRE); f.own.set(2, UI_EFFECTS_LIGHTNING | UI_EFFECTS_ACID); f.objs.set(3, { uiEffects: UI_EFFECTS_FROST });
    f.ad.frame(f.target, f.feed, 100);
    expect(f.calls.set).toEqual([
      { h: 11, def: colour([1.0, 0.55, 0.22]) },
      { h: 12, def: colour([0.72, 0.55, 1.0]) }, // Lightning wins over Acid on one item
      { h: 13, def: colour([0.5, 0.75, 1.0]) },
    ]);
    expect([WEAPON_INTENSITY, WEAPON_RANGE, WEAPON_LIGHT_OFFSET_Y, WEAPON_SCAN_FRAMES]).toEqual([1.8, 8, 0.6, 15]);
    const acid = fixture();
    acid.heldCopies.push([11, 1]); acid.objs.set(1, { wireUiEffects: UI_EFFECTS_ACID });
    acid.ad.frame(acid.target, acid.feed, 1);
    expect(acid.calls.set).toEqual([{ h: 11, def: colour([0.45, 1.0, 0.4]) }]);
  });
  it('the UiEffects order: the player\'s own equipment first, then the object\'s mirror, then what CreateObject sent', () => {
    const f = fixture();
    f.heldCopies.push([11, 1]);
    f.own.set(1, UI_EFFECTS_FIRE); f.objs.set(1, { uiEffects: UI_EFFECTS_FROST, wireUiEffects: UI_EFFECTS_ACID });
    f.ad.frame(f.target, f.feed, 1);
    expect(f.calls.set[0].def!.slice(3, 6)).toEqual([1.0, 0.55, 0.22]);
    const g = fixture();
    g.heldCopies.push([11, 1]); g.objs.set(1, { uiEffects: UI_EFFECTS_FROST, wireUiEffects: UI_EFFECTS_ACID });
    g.ad.frame(g.target, g.feed, 1);
    expect(g.calls.set[0].def!.slice(3, 6)).toEqual([0.5, 0.75, 1.0]);
  });
  it('an item with no element carries no light; held copies are looked at every 15 frames, a lost element or a gone copy takes the light back at the next scan', () => {
    const f = fixture();
    f.heldCopies.push([11, 1], [12, 2]);
    f.own.set(1, UI_EFFECTS_FIRE); f.own.set(2, 0x10);
    f.ad.frame(f.target, f.feed, 100);
    expect(f.calls.set.map((c) => c.h)).toEqual([11]);
    f.calls.set.length = 0;
    f.own.set(1, 0);
    for (let n = 101; n < 100 + WEAPON_SCAN_FRAMES; n++) f.ad.frame(f.target, f.feed, n);
    expect(f.calls.set, 'no scan inside the 15 frames: the change is not seen yet').toEqual([]);
    f.ad.frame(f.target, f.feed, 100 + WEAPON_SCAN_FRAMES);
    expect(f.calls.set).toEqual([{ h: 11, def: null }]);
    expect(f.ad.glowing).toEqual({ held: 0, missiles: 0 });
    f.own.set(1, UI_EFFECTS_FIRE);
    f.ad.frame(f.target, f.feed, 100 + 2 * WEAPON_SCAN_FRAMES);
    f.heldCopies.length = 0;
    f.calls.set.length = 0;
    f.ad.frame(f.target, f.feed, 100 + 3 * WEAPON_SCAN_FRAMES);
    expect(f.calls.set).toEqual([{ h: 11, def: null }]);
  });
  it('a missile in flight keeps its glow: found EVERY frame (not on the 15-frame scan), at its own origin (offset 0), and a landed one (gone from the list) goes dark the same frame', () => {
    const f = fixture();
    f.missiles.push({ guid: 77, uiEffects: UI_EFFECTS_FROST });
    f.ad.frame(f.target, f.feed, 5); // the feed has not built it yet: nothing, asked again
    expect(f.calls.set).toEqual([]);
    f.handles.set(77, 21);
    f.ad.frame(f.target, f.feed, 6);
    expect(f.calls.set).toEqual([{ h: 21, def: [0, 0, 0, 0.5, 0.75, 1.0, 1.8, 8] }]);
    f.ad.frame(f.target, f.feed, 7);
    expect(f.calls.set.length, 'unchanged: no second write').toBe(1);
    f.missiles.length = 0;
    f.ad.frame(f.target, f.feed, 8);
    expect(f.calls.set[1]).toEqual({ h: 21, def: null });
    expect(f.ad.glowing).toEqual({ held: 0, missiles: 0 });
    f.missiles.push({ guid: 78, wireUiEffects: 0 }); // no element
    f.handles.set(78, 22);
    f.ad.frame(f.target, f.feed, 9);
    expect(f.calls.set.length).toBe(2);
  });
  it('the effect off (weaponGain 0): the adopter takes every light it gave back and gives none; acgl2 gone (null target): the same', () => {
    const f = fixture();
    f.heldCopies.push([11, 1]); f.own.set(1, UI_EFFECTS_FIRE);
    f.missiles.push({ guid: 77, uiEffects: UI_EFFECTS_FIRE }); f.handles.set(77, 21);
    f.ad.frame(f.target, f.feed, 1);
    expect(f.ad.glowing).toEqual({ held: 1, missiles: 1 });
    f.calls.set.length = 0;
    f.record.weaponGain = 0;
    f.ad.frame(f.target, f.feed, 2);
    expect(f.calls.set.map((c) => [c.h, c.def])).toEqual([[11, null], [21, null]]);
    f.calls.set.length = 0;
    f.ad.frame(f.target, f.feed, 3);
    expect(f.calls.set, 'off stays off: no further calls').toEqual([]);
    f.record.weaponGain = 0.8;
    f.ad.frame(f.target, f.feed, 4);
    expect(f.ad.glowing).toEqual({ held: 1, missiles: 1 });
    f.ad.frame(null, f.feed, 5);
    expect(f.ad.glowing).toEqual({ held: 0, missiles: 0 });
  });
  it('a new target (the instance was rebuilt) is given every light again at once, without taking anything from the old one', () => {
    const f = fixture();
    f.heldCopies.push([11, 1]); f.own.set(1, UI_EFFECTS_FIRE);
    f.ad.frame(f.target, f.feed, 1);
    const second = fixture();
    f.ad.frame(second.target, f.feed, 2);
    expect(second.calls.set.map((c) => c.h)).toEqual([11]);
  });
});
