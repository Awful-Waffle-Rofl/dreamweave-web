/**
 * acgl2 vs the three.js path at Holtburg (landblock 0xA9B4): the SET of parts each would draw, as (GfxObj id of the part, the GfxObj
 * level actually drawn, world position), for fixed camera poses and deg_mul values.
 *
 * The three.js side is the real thing: the draw census world (tools/lib/draw-census/world.ts: SceneManager, the three object pools, the
 * streamer, the degrade system) streamed around the park spot, then `pool.updateLod(viewer)` under a pinned deg_mul, then the pools' own
 * per-instance state (family master matrices, degrade levels, chain) read back. The acgl2 side is `WorldLoader` + `World.pickLevel`
 * on the same blocks, under a fake GL. This test may import renderer code; acgl2 itself must not.
 *
 * The comparison is the per-part LEVEL SELECTION and the placement of every part of every loaded block (not the frustum: three.js
 * culls on the GPU side per mesh, acgl2 per part; both draw what is in view, so view-independent sets are what must agree).
 * Every difference is classed; the test fails on any difference outside the known classes:
 *
 *   A. ANIMATED SETUPS (acgl2-only parts). A Setup with a defaultAnimation (flag 4: the 0x2000493 / 0x2000494 / 0x20005ac scenery
 *      pairs at Holtburg) is drawn by the three.js path per object, animated, outside the instance pools whose state this test reads.
 *      acgl2 draws such an object's parts at the Resting placement (M1-5 draws static scene content only; animation is a later step).
 *      The set difference is exactly these parts: each acgl2-only part must belong to a Setup whose defaultAnimation is not 0.
 *
 * There is no other difference at any of the five poses: no three-only part, no part picking a different level or mesh.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { Acgl2, World } from '../packages/acgl2/src/index.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const PARK = { x: 32532, z: 34567 };

/** `r` = the part's 3x3 linear block (rotation x scale) as the nine column-major elements m[0,1,2,4,5,6,8,9,10]. */
interface Inst { gfx: number; level: number; drawn: number; x: number; y: number; z: number; r: number[]; src: string; obj?: number }
const LIN = [0, 1, 2, 4, 5, 6, 8, 9, 10];
/** Largest orientation difference over which a pair counts as the same placement. */
const ORIENT_TOL = 1e-5;

const POSES: Array<{ name: string; x: number; z: number; dy: number; degMul: number }> = [
  { name: 'park, deg_mul 0', x: PARK.x, z: PARK.z, dy: 3, degMul: 0 },
  { name: 'park, deg_mul 1', x: PARK.x, z: PARK.z, dy: 3, degMul: 1 },
  { name: 'park, deg_mul -0.6', x: PARK.x, z: PARK.z, dy: 3, degMul: -0.6 },
  { name: 'east edge of the 3x3, deg_mul 0.3', x: PARK.x + 170, z: PARK.z - 40, dy: 8, degMul: 0.3 },
  { name: 'high above, deg_mul 0', x: PARK.x - 60, z: PARK.z + 120, dy: 150, degMul: 0 },
];

describe.skipIf(!HAS_DATS)('acgl2 vs three.js: Holtburg 0xA9B4 part sets', () => {
  let world: Awaited<ReturnType<typeof import('../tools/lib/draw-census/world.js').assembleCensusWorld>>;
  let a: Acgl2;
  let blocks: number[] = [];

  beforeAll(async () => {
    const { RegionDesc } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { assembleCensusWorld } = await import('../tools/lib/draw-census/world.js');
    const { streamSettled } = await import('../tools/lib/draw-census/frame.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const regionDesc = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    world = assembleCensusWorld({ portalDb, cellDb, regionDesc }, {
      blockX: 0xa9, blockY: 0xb4, ldd: 3, degMul: 0, timeOfDay: 0.5, dayGroup: 0,
      degrade: { degradeDistance: 50, adaptiveDegrade: true, adaptiveDegradeBias: 0 },
      buildingDetailTextures: false,
    });
    streamSettled(world, PARK.x, PARK.z, 0);
    // The blocks the three.js pools hold objects for.
    const keys = new Set<number>();
    for (const pool of [world.staticsPool, world.sceneryPool, world.buildingsPool]) {
      for (const fam of (pool as unknown as { families: Map<number, { blockCounts: Map<number, number> }> }).families.values()) for (const k of fam.blockCounts.keys()) keys.add(k);
    }
    blocks = [...keys].sort((p, q) => p - q);
    const fake = createFakeGl();
    a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell: cellDb, portal: portalDb as never, region: regionDesc });
    for (const k of blocks) a.loadBlock(((k >> 8) << 24 | (k & 0xff) << 16 | 0xffff) >>> 0, true);
  }, 300_000);

  function threeSet(x: number, y: number, z: number, degMul: number): Inst[] {
    const THREE = world.sceneManager.camera.position.constructor as unknown as { new (x: number, y: number, z: number): { x: number } };
    world.degradeLod.controller.pin(degMul);
    world.degradeLod.tick(1 / 60); // applies the pin (the controller sets deg_mul on its next tick)
    expect(world.degradeLod.controller.degMul).toBe(Math.fround(degMul));
    const v = new THREE(x, y, z);
    const out: Inst[] = [];
    for (const [name, pool] of [['statics', world.staticsPool], ['scenery', world.sceneryPool], ['buildings', world.buildingsPool]] as const) {
      pool.updateLod(v as never);
      const fams = (pool as unknown as { families: Map<number, { gfxObjId: number; master: Float32Array; count: number; lod: null | { levels: Uint8Array; chain: { degrades: Array<{ gfxObjId: number }> } } }> }).families;
      for (const fam of fams.values()) {
        for (let i = 0; i < fam.count; i++) {
          const level = fam.lod ? fam.lod.levels[i] : 0;
          const drawn = fam.lod ? fam.lod.chain.degrades[level].gfxObjId : fam.gfxObjId;
          if (drawn === 0 || drawn === 0xffffffff) continue; // INVALID: drawn as nothing
          out.push({ gfx: fam.gfxObjId, level, drawn, x: fam.master[i * 16 + 12], y: fam.master[i * 16 + 13], z: fam.master[i * 16 + 14], r: LIN.map((k) => fam.master[i * 16 + k]), src: name });
        }
      }
    }
    return out;
  }

  function acglSet(x: number, y: number, z: number, degMul: number): Inst[] {
    const w = a.world!;
    const lib = a.lib!;
    const out: Inst[] = [];
    const p = new Float64Array(3);
    const sh = a.parts!.tex.shadow; // 16 floats per part: row-major 3x4 (m0 m4 m8 tx | m1 m5 m9 ty | m2 m6 m10 tz) then the block index
    const dm = Math.fround(degMul);
    const od = World.objectDistance2dSq(dm);
    for (let i = 0; i < w.partLimit; i++) {
      if (!w.alive[i]) continue;
      const level = w.pickLevel(i, x, y, z, dm, od);
      const mi = w.meshOfPart(i, level);
      if (mi < 0) continue;
      w.partWorldPos(i, p);
      out.push({ gfx: lib.chains[w.chainOf[i]].gfxId, level, drawn: lib.meshes[mi].gfxId, x: p[0], y: p[1], z: p[2], r: LIN.map((k) => sh[i * 16 + (k & 3) * 4 + (k >> 2)]), src: (w.flags[i] & 1) ? 'buildings' : (w.flags[i] & 2) ? 'scenery' : 'statics', obj: w.objOf[i] >>> 0 });
    }
    return out;
  }

  /** Greedy match by (family gfx, position) within `tol` metres; returns the leftovers of each side. */
  function match(three: Inst[], acgl: Inst[], tol = 0.05): { pairs: Array<[Inst, Inst]>; threeOnly: Inst[]; acglOnly: Inst[] } {
    const cell = (v: number): number => Math.floor(v / 0.5);
    const grid = new Map<string, Inst[]>();
    for (const q of acgl) {
      const k = `${q.gfx}|${cell(q.x)}|${cell(q.y)}|${cell(q.z)}`;
      (grid.get(k) ?? grid.set(k, []).get(k)!).push(q);
    }
    const used = new Set<Inst>();
    const pairs: Array<[Inst, Inst]> = [];
    const threeOnly: Inst[] = [];
    for (const t of three) {
      let hit: Inst | null = null;
      search: for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const list = grid.get(`${t.gfx}|${cell(t.x) + dx}|${cell(t.y) + dy}|${cell(t.z) + dz}`);
        if (!list) continue;
        for (const q of list) {
          if (used.has(q)) continue;
          if (Math.abs(q.x - t.x) <= tol && Math.abs(q.y - t.y) <= tol && Math.abs(q.z - t.z) <= tol) { hit = q; break search; }
        }
      }
      if (hit) { used.add(hit); pairs.push([t, hit]); } else threeOnly.push(t);
    }
    return { pairs, threeOnly, acglOnly: acgl.filter((q) => !used.has(q)) };
  }

  function tally(keys: string[]): string[] {
    const c = new Map<string, number>();
    for (const k of keys) c.set(k, (c.get(k) ?? 0) + 1);
    return [...c].sort((p, q) => q[1] - p[1]).slice(0, 25).map(([k, n]) => `${n}x ${k}`);
  }

  it('both sides hold the same block set and a non-trivial number of parts', () => {
    expect(blocks.length).toBeGreaterThanOrEqual(9);
    expect(a.world!.liveParts).toBeGreaterThan(500);
  });

  const sizes: number[] = [];
  for (const pose of POSES) {
    it(`pose "${pose.name}": every part is placed alike and picks the same level and mesh`, async () => {
      const { terrainHeightAt } = await import('../tools/lib/draw-census/frame.js');
      const y = terrainHeightAt(world, PARK.x, PARK.z) + pose.dy;
      const t = threeSet(pose.x, y, pose.z, pose.degMul);
      const g = acglSet(pose.x, y, pose.z, pose.degMul);
      const m = match(t, g);
      let orientMax = 0;
      const orientBad: string[] = [];
      for (const [p, q] of m.pairs) {
        let d = 0;
        for (let k = 0; k < 9; k++) d = Math.max(d, Math.abs(p.r[k] - q.r[k]));
        orientMax = Math.max(orientMax, d);
        if (d > ORIENT_TOL && orientBad.length < 8) orientBad.push(`${p.src} 0x${p.gfx.toString(16)} d=${d.toExponential(2)} three [${p.r.map((v) => v.toFixed(4)).join(',')}] acgl2 [${q.r.map((v) => v.toFixed(4)).join(',')}]`);
      }
      const levelDiff = m.pairs.filter(([p, q]) => p.level !== q.level || p.drawn !== q.drawn);
      const report = {
        pose: pose.name, orientationMaxDiff: orientMax, three: t.length, acgl2: g.length, matched: m.pairs.length, threeOnly: m.threeOnly.length, acglOnly: m.acglOnly.length, levelDiff: levelDiff.length,
        threeOnlySample: m.threeOnly.slice(0, 8).map((i) => `${i.src} 0x${i.gfx.toString(16)} L${i.level} @${i.x.toFixed(2)},${i.y.toFixed(2)},${i.z.toFixed(2)}`),
        acglOnlySample: m.acglOnly.slice(0, 8).map((i) => `${i.src} obj 0x${i.obj!.toString(16)} gfx 0x${i.gfx.toString(16)} L${i.level} @${i.x.toFixed(2)},${i.y.toFixed(2)},${i.z.toFixed(2)}`),
        acglOnlyByObj: tally(m.acglOnly.map((i) => `${i.src} obj 0x${i.obj!.toString(16)} gfx 0x${i.gfx.toString(16)} L${i.level}`)),
        threeOnlyByGfx: tally(m.threeOnly.map((i) => `${i.src} gfx 0x${i.gfx.toString(16)} L${i.level}`)),
        levelDiffByGfx: tally(levelDiff.map(([p, q]) => `${p.src} gfx 0x${p.gfx.toString(16)} three L${p.level} acgl2 L${q.level}`)),
        levelDiffSample: levelDiff.slice(0, 8).map(([p, q]) => `${p.src} 0x${p.gfx.toString(16)} three L${p.level}(0x${p.drawn.toString(16)}) acgl2 L${q.level}(0x${q.drawn.toString(16)}) @${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)}`),
      };
      console.log(JSON.stringify(report));
      // No three-only part and no level/mesh disagreement at all.
      expect(m.threeOnly.map((i) => `${i.src} 0x${i.gfx.toString(16)}`)).toEqual([]);
      expect(levelDiff.map(([p, q]) => `${p.src} 0x${p.gfx.toString(16)} three L${p.level} acgl2 L${q.level}`)).toEqual([]);
      // Orientation and scale (the full 3x3 linear block) of every matched part agree to 1e-5, not just the position.
      expect(orientBad).toEqual([]);
      expect(orientMax).toBeLessThanOrEqual(ORIENT_TOL);
      // Every acgl2-only part is class A (a Setup with a default animation).
      const lib = a.lib!;
      const notAnimated = m.acglOnly.filter((i) => { const st = lib.setupOf(i.obj!); return !st || !(st as unknown as { defaultAnimation: number }).defaultAnimation; });
      expect(notAnimated.map((i) => `${i.src} obj 0x${i.obj!.toString(16)} gfx 0x${i.gfx.toString(16)}`)).toEqual([]);
      expect(m.pairs.length).toBeGreaterThan(150);
      sizes.push(m.pairs.length);
    }, 120_000);
  }

  it('the poses are discriminating: deg_mul changes how many parts are drawn, so a level-selection error cannot hide', () => {
    expect(new Set(sizes).size).toBeGreaterThanOrEqual(4);
  });
});
