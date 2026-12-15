/**
 * acgl2 texture scroll (UV scroll): a PhysicsScript's TextureVelocity / TextureVelocityPart hook scrolls a part's surfaces.
 *
 * GOLDEN (SCROLL_GOLD below): the running offsets `PhysicsScriptPlayer.updateTexVelocity` held at fdf0e334 (the last three-rendered client), recorded by running that function's own
 * arithmetic (`totalU += dt * u`, minus 1 once the total has reached 1) over the dt sequences listed with each row. The old client wrote that total as `map.offset`, a UV delta added to
 * every UV of the part. acgl2 holds the VELOCITY and the shader adds velocity * frame time, so what the two share is the offset modulo one texture repeat: the test compares
 * `scrollOffset(velocity, T)` with the old total on the circle, at the recorded clocks.
 *
 * CONSUMERS (what the draw side receives, not the record that configures it):
 *   - a static (landblock object, scenery, cell stab) gets the Setup DefaultScript's velocity on its part rows: `World.addObject` / `addCellObject` -> the row's texel-3 flag and the UV texture;
 *   - a server object: `ObjectRecord.setPartUvVelocity` (what a script player's hook writes) -> the object feed -> `ServerObjects.setUvVelocity` -> the dynamic row's flag and texel;
 *   - the `mesh` and `cell` vertex programs read the flag and the texel, and add velocity * Frame.fogParams.w to the UV; the frame input carries the wrapped clock.
 *
 * Mutations (each run in a `cp -a` copy, killed by the test named): the `scrollPart` call removed from `World.addObject` (the static consumer); the `setUvVelocity` write removed from the feed's
 * `syncPartsOf` (the server consumer); the flag test removed from `partUvScroll` (the shader source test); the `vel * t` product in `scrollOffset` made `vel + t` (the golden).
 */
import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { ItemType } from '@ac/shared';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { AnimationHookType, type AnimationHook } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import { PhysicsScript } from '../packages/dat-parser/src/file-types/PhysicsScript.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { PLACEMENT_RESTING, acFrameMatrix, resolveSetupParts, type ResolvedSetupPart, type SetupPartsSource } from '../packages/world-geom/src/index.js';
import { PART_UV_FLAG, PIPE_MESH_OPAQUE, ServerObjects, TEXTURE_SCROLL_PERIOD_S, scriptScrollVelocities, scrollOffset, type ObjectRec, type ServerObjectLib } from '../packages/acgl2/src/index.js';
import { meshVertex } from '../packages/acgl2/src/shaders/mesh.js';
import { cellVertex } from '../packages/acgl2/src/shaders/cell.js';
import { Acgl2ObjectFeed, type FeedObject } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import type { Acgl2ObjectKnobs } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { FrameInputBuilder, SCROLL_CLOCK_PERIOD_S } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { CameraRecord } from '@ac/world-geom/records/camera.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { addChain, addMesh, blockId, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';

const f32 = Math.fround;

// ------------------------------------------------------------------------------------------------------------------------------ the golden

/** [velocity (u and v), velocity v, [T, total u, total v] per step]: recorded from fdf0e334's updateTexVelocity arithmetic (see the header). */
const SCROLL_GOLD: Array<{ u: number; v: number; rows: Array<[number, number, number]> }> = [
  { u: 0.10000000149011612, v: 0.10000000149011612, rows: [[0.016, 0.001600000023841858, 0.001600000023841858], [0.033, 0.003300000049173832, 0.003300000049173832], [0.533, 0.05330000079423189, 0.05330000079423189], [1.733, 0.17330000258237122, 0.17330000258237122], [4.833, 0.4833000072017312, 0.4833000072017312], [9.733, 0.9733000145033002, 0.9733000145033002], [9.983, 0.9983000148758292, 0.9983000148758292], [9.999, 0.9999000148996711, 0.9999000148996711]] },
  { u: 0.029999999329447746, v: 0.029999999329447746, rows: [[0.016, 0.00047999998927116395, 0.00047999998927116395], [0.033, 0.0009899999778717758, 0.0009899999778717758], [0.533, 0.015989999642595648, 0.015989999642595648], [1.733, 0.05198999883793294, 0.05198999883793294], [4.833, 0.14498999675922097, 0.14498999675922097], [9.733, 0.29198999347351495, 0.29198999347351495], [9.983, 0.2994899933058769, 0.2994899933058769], [9.999, 0.29996999329514806, 0.29996999329514806]] },
  // one-second steps: the total reaches 1 at T = 20 and the NEXT step subtracts it (the old client's wrap), so T = 21 holds 0.05
  { u: 0.05000000074505806, v: 0.05000000074505806, rows: [[1, 0.05000000074505806, 0.05000000074505806], [5, 0.2500000037252903, 0.2500000037252903], [10, 0.5000000074505806, 0.5000000074505806], [19, 0.9500000141561031, 0.9500000141561031], [20, 1.0000000149011612, 1.0000000149011612], [21, 0.050000015646219254, 0.050000015646219254], [22, 0.10000001639127731, 0.10000001639127731]] },
  // a negative v never wraps in the old client (it runs to -0.55); the texture repeats, so the offset modulo one is what is drawn
  { u: 0.10000000149011612, v: -0.019999999552965164, rows: [[2.5, 0.2500000037252903, -0.04999999888241291], [10, 1.0000000149011612, -0.19999999552965164], [12.5, 0.2500000186264515, -0.24999999441206455], [20, 1.0000000298023224, -0.3999999910593033], [25, 0.500000037252903, -0.4999999888241291], [27.5, 0.7500000409781933, -0.549999987706542], [27.6, 0.7600000411272049, -0.5519999876618386]] },
];

/** Distance of two offsets on the texture-repeat circle. */
function circ(a: number, b: number): number {
  const d = Math.abs(((a - b) % 1 + 1) % 1);
  return Math.min(d, 1 - d);
}

describe('the scroll equals the offset fdf0e334 held, modulo a repeat', () => {
  for (const gold of SCROLL_GOLD) {
    it(`velocity (${gold.u}, ${gold.v}) at ${gold.rows.length} recorded clocks`, () => {
      for (const [t, tu, tv] of gold.rows) {
        expect(circ(scrollOffset(gold.u, t), tu), `u at T=${t}`).toBeLessThan(2e-6);
        expect(circ(scrollOffset(gold.v, t), tv), `v at T=${t}`).toBeLessThan(2e-6);
      }
    });
  }

  it('the units are the hook\'s: uv units per second (0.1 is a tenth of a texture repeat per second)', () => {
    expect(scrollOffset(f32(0.1), 1)).toBeCloseTo(0.1, 6);
    expect(scrollOffset(f32(0.1), 5)).toBeCloseTo(0.5, 6);
  });

  it('the host clock wraps at a period every shipped velocity divides, so the wrap is invisible (0.03, 0.05, 0.1)', () => {
    expect(SCROLL_CLOCK_PERIOD_S).toBe(TEXTURE_SCROLL_PERIOD_S);
    for (const v of [0.03, 0.05, 0.1, 0.01, 0.0005]) {
      expect(circ(scrollOffset(f32(v), TEXTURE_SCROLL_PERIOD_S - 0.016), scrollOffset(f32(v), -0.016)), `v=${v}`).toBeLessThan(2e-4);
    }
  });

  it('control: an offset that ignores the velocity fails the comparison', () => {
    const [t, tu] = SCROLL_GOLD[0].rows[3];
    expect(circ(f32(t), tu)).toBeGreaterThan(0.1);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------ the script's hooks

function hook(h: Record<string, unknown>): AnimationHook { return { direction: 0, ...h } as unknown as AnimationHook; }
function script(steps: Array<[number, AnimationHook | null]>): PhysicsScript {
  const s = new PhysicsScript();
  s.steps = steps.map(([startTime, h]) => ({ startTime, hook: h }));
  return s;
}
const TV = (u: number, v: number): AnimationHook => hook({ hookType: AnimationHookType.TextureVelocity, uSpeed: u, vSpeed: v });
const TVP = (part: number, u: number, v: number): AnimationHook => hook({ hookType: AnimationHookType.TextureVelocityPart, partIndex: part, uSpeed: u, vSpeed: v });

describe('scriptScrollVelocities: what a DefaultScript leaves on the parts (AddGfxVelocity SETS, last hook wins)', () => {
  it('a TextureVelocity hook gives every part the velocity', () => {
    expect(Array.from(scriptScrollVelocities(script([[1, TV(0.25, -0.5)]]), 3)!)).toEqual([0.25, -0.5, 0.25, -0.5, 0.25, -0.5]);
  });
  it('a TextureVelocityPart hook gives one part the velocity, the others none', () => {
    expect(Array.from(scriptScrollVelocities(script([[0, TVP(1, 0.5, 0.25)]]), 3)!)).toEqual([0, 0, 0.5, 0.25, 0, 0]);
  });
  it('hooks apply in start-time order and each SETS: a later part hook replaces an earlier whole-object velocity, never adds to it', () => {
    const s = script([[2, TVP(0, 0.5, 0.5)], [1, TV(0.25, 0.25)]]); // listed out of order on purpose
    expect(Array.from(scriptScrollVelocities(s, 2)!)).toEqual([0.5, 0.5, 0.25, 0.25]);
  });
  it('a (0, 0) hook removes the velocity; a script left with no velocity is null', () => {
    expect(Array.from(scriptScrollVelocities(script([[1, TV(0.25, 0.25)], [2, TVP(1, 0, 0)]]), 2)!)).toEqual([0.25, 0.25, 0, 0]);
    expect(scriptScrollVelocities(script([[1, TV(0.25, 0.25)], [2, TV(0, 0)]]), 2)).toBeNull();
  });
  it('control: a script with other hooks, a null hook, an empty script and a part past the Setup give nothing', () => {
    expect(scriptScrollVelocities(script([[0, hook({ hookType: AnimationHookType.Sound })], [1, null]]), 2)).toBeNull();
    expect(scriptScrollVelocities(script([]), 2)).toBeNull();
    expect(scriptScrollVelocities(script([[0, TVP(5, 1, 1)]]), 2)).toBeNull();
    expect(scriptScrollVelocities(null, 2)).toBeNull();
  });
});

// The eleven shipped scripts (the two Setup ids each is the DefaultScript of are from the dat; velocities from dumping the scripts' hooks).
const HAS_DATS = existsSync(DAT_PATHS.portal);
const SHIPPED: Array<[setup: number, script: number, velocity: number]> = [
  [0x02000d79, 0x33000d34, 0.1], [0x02000da8, 0x33000d3c, 0.03], [0x02000da9, 0x33000d3d, 0.05], [0x02000e68, 0x33000d70, 0.03],
  [0x02001a78, 0x330012c0, 0.03], [0x02001a79, 0x330012c1, 0.03], [0x02001a7a, 0x330012c2, 0.03], [0x02001a7b, 0x330012c3, 0.03],
  [0x02001bef, 0x3300135d, 0.03], [0x02001bf0, 0x3300135e, 0.03], [0x02001bf3, 0x33001360, 0.03],
];
describe.skipIf(!HAS_DATS)('the shipped scripts (real dats)', () => {
  it('each of the eleven Setups\' DefaultScript scrolls every part of the Setup at the dumped velocity, u = v', () => {
    const portal = openDat(DAT_PATHS.portal);
    for (const [sid, scr, vel] of SHIPPED) {
      const sd = portal.getFileData(sid), pd = portal.getFileData(scr);
      expect(sd && pd, `0x${sid.toString(16)} / 0x${scr.toString(16)} resolve`).toBeTruthy();
      const setup = new SetupModel(new DatReader(sd!));
      expect(setup.defaultScript >>> 0, `Setup 0x${sid.toString(16)} plays 0x${scr.toString(16)}`).toBe(scr);
      const out = scriptScrollVelocities(PhysicsScript.read(new DatReader(pd!)), setup.parts.length);
      expect(out, `0x${scr.toString(16)} scrolls`).not.toBeNull();
      expect(out!.length).toBe(setup.parts.length * 2);
      for (let i = 0; i < out!.length; i++) expect(out![i], `0x${scr.toString(16)} slot ${i}`).toBe(f32(vel));
    }
  });
});

// ------------------------------------------------------------------------------------------------------------------------------ consumer 1: statics

/** The part rows of the static texture whose flag is set, by index: [row, u, v]. */
function scrolledRows(r: Rig): Array<[number, number, number]> {
  const sh = r.a.parts!.tex.shadow, out: Array<[number, number, number]> = [];
  const o = { u: 0, v: 0 };
  for (let i = 0; i * 16 + 12 < sh.length; i++) {
    const x = sh[i * 16 + 12] | 0;
    if (((x >> 12) & PART_UV_FLAG) === 0) continue;
    r.a.parts!.uvVelocityOf(i, o);
    out.push([i, o.u, o.v]);
  }
  return out;
}

describe('a static\'s DefaultScript velocity reaches its part rows (what the shader reads)', () => {
  function scene() {
    const r = rig();
    const slot = r.w.addBlock(blockId(0, 0));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 3 })]);
    return { r, slot, chain };
  }

  it('World.addObject: the parts the Setup\'s velocities name carry the flag and the texel; the rest read nothing', () => {
    const { r, slot, chain } = scene();
    const rec = makeRec(0x02001a78, [chain, chain, chain], { indices: [0, 1, 2] });
    const vel = new Float32Array([0, 0, f32(0.03), f32(-0.02), 0, 0]); // only Setup part 1 scrolls
    expect(r.w.addObject(slot, rec, matrix(10, 0, 40), 0, undefined, vel)).toBe(3);
    const rows = scrolledRows(r);
    expect(rows.length).toBe(1);
    expect(rows[0][1]).toBe(f32(0.03));
    expect(rows[0][2]).toBe(f32(-0.02));
  });

  it('the velocity is looked up by the part\'s SETUP index, not its position: a Setup part with no geometry is dropped and the next part keeps its own velocity', () => {
    const { r, slot, chain } = scene();
    const rec = makeRec(0x02001a78, [chain, chain], { indices: [0, 2] }); // Setup part 1 had no geometry
    const vel = new Float32Array([0, 0, f32(0.5), f32(0.5), f32(0.25), f32(0.125)]);
    r.w.addObject(slot, rec, matrix(10, 0, 40), 0, undefined, vel);
    expect(scrolledRows(r).map((x) => [x[1], x[2]])).toEqual([[f32(0.25), f32(0.125)]]);
  });

  it('World.addCellObject (a cell stab) files the velocity too, in the stab part rows of an open cell', () => {
    const { r, slot, chain } = scene();
    const cell = 0x00000101;
    expect(r.w.openCell(cell, slot)).toBe(true);
    const rec = makeRec(0x02000da8, [chain, chain], { indices: [0, 1] });
    expect(r.w.addCellObject(cell, rec, matrix(10, 0, 40), undefined, null, new Float32Array([f32(0.03), f32(0.03), 0, 0]))).toBe(2);
    expect(scrolledRows(r).map((x) => [x[1], x[2]])).toEqual([[f32(0.03), f32(0.03)]]);
  });

  it('control: no velocities, or all zero, flags nothing; a freed row starts unscrolled for the next part that takes it', () => {
    const { r, slot, chain } = scene();
    const rec = makeRec(0x02000001, [chain, chain]);
    r.w.addObject(slot, rec, matrix(10, 0, 40), 0, undefined, null);
    r.w.addObject(slot, rec, matrix(20, 0, 40), 0, undefined, new Float32Array(4));
    expect(scrolledRows(r)).toEqual([]);
    r.w.addObject(slot, rec, matrix(30, 0, 40), 0, undefined, new Float32Array([f32(0.1), f32(0.1), 0, 0]));
    expect(scrolledRows(r).length).toBe(1);
    r.w.clearObjects(slot);
    r.w.addObject(slot, rec, matrix(30, 0, 40), 0, undefined, null);
    expect(scrolledRows(r)).toEqual([]); // the freed rows' flags went with them
  });
});

// ------------------------------------------------------------------------------------------------------------------------------ consumer 2: server objects (record -> feed -> layer -> row)

export const KNOBS = (): Acgl2ObjectKnobs => ({ off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true, dynFeed: 0, listFix: true, feedFx: true });
const TWO_PART_SETUP = 0x02000901;
const IDENT = { x: 0, y: 0, z: 0, w: 1 };

function twoPartSetup(): SetupPartsSource {
  const fr = (x: number): unknown => ({ origin: { x, y: 0, z: 0 }, orientation: IDENT });
  return {
    parts: [0x01000001, 0x01000002],
    placementFrames: new Map([[PLACEMENT_RESTING, { frames: [fr(0), fr(0.2)], hooks: [] }]]),
    defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map(),
  } as unknown as SetupPartsSource;
}

export function serverWorld() {
  const r = rig();
  r.w.addBlock(blockId(0, 0));
  const mesh = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.1 });
  const chains = new Map<number, number>();
  const setup = twoPartSetup();
  const build = (objId: number, parts: readonly ResolvedSetupPart[]): ObjectRec => {
    const rec: ObjectRec = { objId, parts: [], key: objId * 2, refs: 0 };
    for (const p of parts) {
      let c = chains.get(p.gfxObjId);
      if (c === undefined) { c = addChain(r, [mesh]); chains.set(p.gfxObjId, c); }
      rec.parts.push({ gfxId: p.gfxObjId, chain: c, local: acFrameMatrix(p.frame.origin, p.frame.orientation, p.scale), index: p.partIndex, scale: p.scale ?? null });
    }
    return rec;
  };
  const lib: ServerObjectLib = { setupOf: () => setup, objectFor: (id) => build(id, resolveSetupParts(setup)), objectForParts: (id, _key) => build(id, resolveSetupParts(setup)) };
  const so = new ServerObjects(r.w.dyn!, lib);
  return { r, so };
}

export function creature(guid: number): { obj: FeedObject; rc: ObjectRecord } {
  const rc = new ObjectRecord();
  rc.pos[0] = 100; rc.pos[1] = 1; rc.pos[2] = 100;
  rc.drawn = true; rc.geometry = true;
  rc.ensurePart(0); rc.ensurePart(1);
  const obj = { guid, setupId: TWO_PART_SETUP, itemType: ItemType.Creature, objectDescFlags: 0, record: rc, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], wielderId: 0, placement: undefined, translucency: 0, physics: undefined } as unknown as FeedObject;
  return { obj, rc };
}

describe('a server object\'s hook velocity reaches its dynamic rows through the feed', () => {
  function fed() {
    const w = serverWorld();
    const { obj, rc } = creature(0x50000001);
    const map = new Map<number, FeedObject>([[obj.guid, obj]]);
    const errors: string[] = [];
    const feed = new Acgl2ObjectFeed({ objects: () => map, frames: () => null }, (where, err) => { errors.push(`${where}: ${String(err)}`); });
    feed.attach(w.so, null);
    let n = 0;
    const run = (): void => feed.update(++n, KNOBS());
    const rows = (): { first: number; count: number } => { const o = { first: -1, count: -1 }; expect(w.r.w.dyn!.rowsOf(feed.handleOf(obj.guid), o)).toBe(true); return o; };
    const velOf = (row: number): [number, number] => { const o = { u: 0, v: 0 }; w.r.a.parts!.uvVelocityOf(row, o); return [o.u, o.v]; };
    return { ...w, rc, feed, errors, run, rows, velOf };
  }

  it('a part velocity the record holds is the part row\'s texel after one feed frame; the other part reads nothing', () => {
    const t = fed();
    t.run();
    expect(t.errors).toEqual([]);
    const { first } = t.rows();
    expect([t.velOf(first), t.velOf(first + 1)]).toEqual([[0, 0], [0, 0]]);
    t.rc.setPartUvVelocity(1, 0.03, -0.02); // a TextureVelocityPart hook on part 1
    t.run();
    expect(t.errors).toEqual([]);
    expect(t.velOf(first)).toEqual([0, 0]);
    expect(t.velOf(first + 1)).toEqual([f32(0.03), f32(-0.02)]);
  });

  it('a velocity change is written once, a repeat of the same value writes nothing, and (0, 0) removes the flag', () => {
    const t = fed();
    t.run();
    const { first } = t.rows();
    t.rc.setPartUvVelocity(0, 0.1, 0.1); t.run();
    const before = t.r.a.parts!.uv.shadow.slice(0, 8);
    t.rc.setPartUvVelocity(0, 0.1, 0.1); t.run(); // the same value: the record's version does not move
    expect(Array.from(t.r.a.parts!.uv.shadow.slice(0, 8))).toEqual(Array.from(before));
    t.rc.setPartUvVelocity(0, 0.2, 0.1); t.run();
    expect(t.velOf(first)).toEqual([f32(0.2), f32(0.1)]);
    t.rc.setPartUvVelocity(0, 0, 0); t.run();
    expect(t.velOf(first)).toEqual([0, 0]);
    const x = t.r.a.parts!.tex.shadow[first * 16 + 12] | 0;
    expect((x >> 12) & PART_UV_FLAG).toBe(0);
  });

  it('a whole-object hook (every part) scrolls both rows; the velocity survives a part-state rebuild of the record (clearParts)', () => {
    const t = fed();
    t.run();
    const { first } = t.rows();
    t.rc.setPartUvVelocity(0, 0.05, 0.05); t.rc.setPartUvVelocity(1, 0.05, 0.05); t.run();
    expect([t.velOf(first), t.velOf(first + 1)]).toEqual([[f32(0.05), f32(0.05)], [f32(0.05), f32(0.05)]]);
    t.rc.clearParts(); t.rc.ensurePart(0); t.rc.ensurePart(1); t.run();
    expect([t.velOf(first), t.velOf(first + 1)]).toEqual([[f32(0.05), f32(0.05)], [f32(0.05), f32(0.05)]]);
  });

  it('a whole-object hook (setUvVelocityAll) scrolls both rows through the feed, a part built after it included, and a steady velocity costs no target call after the first frame', () => {
    const t = fed();
    t.run();
    const { first } = t.rows();
    t.rc.setUvVelocityAll(0.05, -0.05);
    t.run();
    expect([t.velOf(first), t.velOf(first + 1)]).toEqual([[f32(0.05), f32(-0.05)], [f32(0.05), f32(-0.05)]]);
    const row0 = t.r.a.parts!.uv.shadow.slice(first * 4, first * 4 + 8);
    for (let k = 0; k < 20; k++) t.run(); // the record does not change: the feed's version cache skips it, and the texels stay as they were
    expect(Array.from(t.r.a.parts!.uv.shadow.slice(first * 4, first * 4 + 8))).toEqual(Array.from(row0));
    t.rc.setUvVelocityAll(0, 0);
    t.run();
    expect([t.velOf(first), t.velOf(first + 1)]).toEqual([[0, 0], [0, 0]]);
  });

  it('the rest of the part state still works beside it: a translucency written to the record lands with the scroll in place', () => {
    const t = fed();
    t.run();
    const { first } = t.rows();
    t.rc.setPartUvVelocity(1, 0.03, 0.03);
    t.rc.setPart(1, 500000, false, NaN, NaN);
    t.run();
    expect(t.r.a.parts!.tex.shadow[(first + 1) * 16 + 14]).toBe(0.5);
    expect(t.velOf(first + 1)).toEqual([f32(0.03), f32(0.03)]);
  });

  it('a record handed back clears its velocity (a pooled record never scrolls the next object)', () => {
    const rc = new ObjectRecord();
    rc.setPartUvVelocity(3, 0.5, 0.5);
    expect(rc.uvVelU[3]).toBe(0.5);
    rc.reset();
    expect(rc.uvVelU[3]).toBe(0);
    expect(rc.uvVelV[3]).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------ the part row's flag

describe('PartMatrices: the scroll flag shares texel 3 x with the diffuse field and the block index', () => {
  const ID16 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const flagOf = (r: Rig, i: number): number => (((r.a.parts!.tex.shadow[i * 16 + 12] | 0) >> 12) & PART_UV_FLAG);
  const blockOf = (r: Rig, i: number): number => (r.a.parts!.tex.shadow[i * 16 + 12] | 0) & 4095;
  const diffuseOf = (r: Rig, i: number): number => (((r.a.parts!.tex.shadow[i * 16 + 12] | 0) >> 12) & 255);

  it('setting and clearing the velocity touches the flag only: the block index and the diffuse level stay', () => {
    const r = rig(), p = r.a.parts!;
    p.set(5, ID16, [0, 0, 0], 7);
    p.setFadeFast(5, 0, 0, 9);
    p.setUvVelocityFast(5, 0.5, -0.25);
    expect([flagOf(r, 5) !== 0, blockOf(r, 5), diffuseOf(r, 5)]).toEqual([true, 7, 9]);
    const o = { u: 0, v: 0 };
    p.uvVelocityOf(5, o);
    expect(o).toEqual({ u: 0.5, v: -0.25 });
    p.setUvVelocityFast(5, 0, 0);
    expect([flagOf(r, 5), blockOf(r, 5), diffuseOf(r, 5)]).toEqual([0, 7, 9]);
  });

  it('a diffuse write keeps the flag, a pose update keeps both (a scrolling part that fades or moves keeps scrolling)', () => {
    const r = rig(), p = r.a.parts!;
    p.set(2, ID16, [0, 0, 0], 3);
    p.setUvVelocityFast(2, 0.1, 0.1);
    p.setFadeFast(2, 0.5, 0, 200);
    expect([flagOf(r, 2) !== 0, diffuseOf(r, 2), blockOf(r, 2)]).toEqual([true, 200, 3]);
    p.setPose(2, ID16, [0, 0, 0], 4);
    expect([flagOf(r, 2) !== 0, diffuseOf(r, 2), blockOf(r, 2)]).toEqual([true, 200, 4]);
  });

  it('a row that is not placed ignores a velocity (the writer keeps its value for after the first set), and a released row loses its flag with its part', () => {
    const r = rig(), p = r.a.parts!;
    p.setUvVelocityFast(9, 0.3, 0.3);
    expect(flagOf(r, 9)).toBe(0);
    p.set(9, ID16, [0, 0, 0], 1);
    p.setUvVelocityFast(9, 0.3, 0.3);
    expect(flagOf(r, 9)).not.toBe(0);
    p.release(9);
    expect(flagOf(r, 9)).toBe(0); // cleared by the release itself, before any reuse (a dead row is never drawn; this keeps it clean and its row from being read as live)
    p.set(9, ID16, [0, 0, 0], 1); // and a reused row starts without it (set() resets the field)
    expect(flagOf(r, 9)).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------ the shader and the clock

describe('the programs that draw surfaces scroll by velocity x time', () => {
  const P = { partsPerRow: 256, surfacesPerRow: 512 };
  for (const [name, src] of [['mesh', meshVertex(P)], ['cell', cellVertex(P)]] as const) {
    it(`${name}: reads the part's velocity behind the texel-3 flag and adds it, with the surface's, times Frame.fogParams.w`, () => {
      expect(src).toContain('uniform sampler2D u_partUv;');
      expect(src).toMatch(/if \(\(\(int\(g_partMeta\.x \+ 0\.5\) >> 20\) & 1\) == 0\) return vec2\(0\.0\);/); // bit 20 alone: the sway flag above it (bit 21) must not make a swaying part scroll
      expect(src).toContain('texelFetch(u_partUv, ivec2(g_part % 1024, g_part / 1024), 0).xy');
      expect(src).toContain('v_uv = a_uv + (s1.yz + partUvScroll()) * u_fogParams.w;');
      expect(src).toContain('(int(g_partMeta.x + 0.5) >> 12) & 255'); // the diffuse dq no longer owns the whole high field
    });
  }

  it('the frame input carries the host clock, wrapped; with no clock source it carries none', () => {
    const cam = new CameraRecord();
    const base = { camera: cam, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 };
    const withClock = new FrameInputBuilder({ ...base, timeSec: () => 123.5 });
    expect(withClock.build(true).timeSec).toBe(123.5);
    expect(new FrameInputBuilder(base).build(true).timeSec).toBeUndefined();
  });
});
