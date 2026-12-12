/**
 * acgl2 billboard degrade modes on REAL Setups from the dats (Holtburg 0xA9B4 and its eight neighbours): the matrix acgl2's cull composes for a
 * billboard part against the three.js pose of the same part, over a grid of camera positions, within 1e-5.
 *
 * Two three.js references, both the real code paths:
 *   1. `DegradeLod` (renderer models/DegradeLod.ts): the part is attached as a `part_N` group under a land-cell scene, `updateParts(viewer)`
 *      picks its level and orients its holder with `orientHolder` (`billboardRotation`), and the holder's `matrixWorld` is read back. That
 *      path composes the holder as part x R(inverse(part rotation) x billboard rotation), which equals acgl2's `compose(position, billboard
 *      rotation, scale)` only for a uniform scale, so it is compared for the uniformly scaled parts.
 *   2. The scenery pool's arithmetic (`SceneryInstancePool.orientRow`: Matrix4.decompose, `billboardRotation`, Matrix4.compose) on every part.
 * Holtburg's billboard Setups are all mode 5 (AroundZ, the tree/bush cylindrical billboards, active only at their far level); modes 2, 3 and 4 are
 * covered by the dat-free tests/verify-acgl2-billboard.ts on the same code path. Also asserted: acgl2 and DegradeLod pick the same degrade level for the part at every camera, and the dats really contain billboard
 * Setups (modes 2, 4 and 5) in these blocks.
 */
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { Acgl2, World, type FrameInput } from '../packages/acgl2/src/index.js';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
import { billboardRotation } from '../packages/renderer/src/models/DegradeLod.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const BLOCKS: number[] = [];
for (let bx = 0xa8; bx <= 0xaa; bx++) for (let by = 0xb3; by <= 0xb5; by++) BLOCKS.push(bx << 8 | by);

function lookFrame(eye: [number, number, number], at: [number, number, number]): FrameInput {
  const z = new THREE.Vector3(eye[0] - at[0], eye[1] - at[1], eye[2] - at[2]).normalize();
  const x = new THREE.Vector3(0, 1, 0).cross(z).normalize();
  const y = new THREE.Vector3().crossVectors(z, x);
  const view = new Float64Array([
    x.x, y.x, z.x, 0, x.y, y.y, z.y, 0, x.z, y.z, z.z, 0,
    -(x.x * eye[0] + x.y * eye[1] + x.z * eye[2]), -(y.x * eye[0] + y.y * eye[1] + y.z * eye[2]), -(z.x * eye[0] + z.y * eye[1] + z.z * eye[2]), 1,
  ]);
  const f = 1 / Math.tan((60 * Math.PI) / 360), near = 0.5, far = 4000, asp = 1.5;
  const proj = new Float32Array([f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array(eye),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul: 0, outputSrgb: true, frameNo: 1,
  };
}

describe.skipIf(!HAS_DATS)('acgl2 billboard parts vs three.js on dat Setups (Holtburg)', () => {
  let a: Acgl2;
  let w: World;
  let lod: DegradeLod;
  const scene = new THREE.Scene();
  interface Sample { i: number; gfx: number; modes: number[]; m: Float64Array; origin: [number, number, number]; sort: [number, number, number]; uniform: boolean; part: THREE.Group }
  const samples: Sample[] = [];
  let totalBillboards = 0;
  const allModes = new Set<number>();

  beforeAll(async () => {
    const { RegionDesc } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const regionDesc = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    a = new Acgl2({ gl: createFakeGl().gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell: cellDb, portal: portalDb as never, region: regionDesc });
    for (const k of BLOCKS) a.loadBlock(((k >> 8) << 24 | (k & 0xff) << 16 | 0xffff) >>> 0, true);
    w = a.world!;
    lod = new DegradeLod(portalDb as never);
    lod.setPrefs({ degradeDistance: 50, adaptiveDegrade: true, adaptiveDegradeBias: 0 });
    lod.controller.pin(0);
    lod.tick(1 / 60);
    scene.userData[DegradeLod.LAND_CELL_KEY] = true; // outdoors: the land cell step of the distance rule applies
    // One sample per distinct billboard chain (first part found), up to 14, preferring the rarer modes first.
    const byGfx = new Map<number, Sample>();
    for (let i = 0; i < w.partLimit; i++) {
      if (!w.alive[i] || !w.isBillboardPart(i)) continue;
      totalBillboards++;
      const chain = w.store.chains[w.chainOf[i]];
      const modes = chain.degrades!.map((d) => d.degradeMode);
      for (const mo of modes) allModes.add(mo);
      if (byGfx.has(chain.gfxId)) continue;
      const m = new Float64Array(16);
      w.billboardBase(i, m);
      const sx = Math.hypot(m[0], m[1], m[2]), sy = Math.hypot(m[4], m[5], m[6]), sz = Math.hypot(m[8], m[9], m[10]);
      byGfx.set(chain.gfxId, {
        i, gfx: chain.gfxId, modes, m, origin: [w.ox[i], w.oy[i], w.oz[i]], sort: [chain.sortX, chain.sortY, chain.sortZ],
        uniform: Math.abs(sx - sy) < 1e-6 && Math.abs(sy - sz) < 1e-6, part: new THREE.Group(),
      });
    }
    // Round-robin over the billboard modes so every mode the blocks hold is sampled (a chain's modes: its billboard level modes).
    const pool = [...byGfx.values()].sort((p, q) => p.gfx - q.gfx);
    const modeOf = (s: Sample): number => s.modes.find((x) => x >= 2 && x <= 5)!;
    const queues = new Map<number, Sample[]>();
    for (const s of pool) (queues.get(modeOf(s)) ?? queues.set(modeOf(s), []).get(modeOf(s))!).push(s);
    while (samples.length < 14 && [...queues.values()].some((q) => q.length > 0)) for (const q of queues.values()) if (q.length > 0 && samples.length < 14) samples.push(q.shift()!);
    // Register each sample's part under an object group at the object origin (DegradeLod measures the object distance from it).
    for (const s of samples) {
      const obj = new THREE.Group();
      obj.position.set(...s.origin);
      const base = new THREE.Matrix4().fromArray(s.m as unknown as number[]);
      s.part.matrixAutoUpdate = false;
      s.part.matrix.copy(new THREE.Matrix4().makeTranslation(-s.origin[0], -s.origin[1], -s.origin[2]).multiply(base));
      obj.add(s.part);
      scene.add(obj);
      expect(lod.attachPart(s.part, s.gfx, () => new THREE.Group(), obj)).toBe(true);
    }
    scene.updateMatrixWorld(true);
  }, 300_000);

  it('the dats put real billboard Setup parts in these blocks, (the modes found are printed)', () => {
    expect(totalBillboards).toBeGreaterThan(20);
    expect(samples.length).toBeGreaterThanOrEqual(4);
    const modes = new Set(samples.flatMap((s) => s.modes.filter((x) => x >= 2 && x <= 5)));
    process.stdout.write(`[billboard dat] ${totalBillboards} billboard parts, ${samples.length} sampled chains, modes ${[...modes].sort().join(',')}, chain modes seen ${[...allModes].sort().join(',')}\n`);
  });

  it('over a camera grid every sampled part matches the three.js pose within 1e-5 and picks the same level as DegradeLod', () => {
    const odSq = World.objectDistance2dSq(0);
    // Off-round distances: a level boundary is a knife edge (acgl2 keeps 1 / scale in f32, DegradeLod in f64), and a round 30 m put a 0.4-scale part's
    // boundary (50 + 25) / 0.4 = 30 m exactly on the grid, where the two floats disagree by 1e-9.
    const dists = [4.1, 22.7, 44.9, 60.7, 95.3, 130.7, 180.9, 300.1, 420.3, 700.7];
    const dirs: Array<[number, number, number]> = [[0.2, 0.15, -1], [1, 0.3, 0.2], [-0.7, 0.5, 0.6], [-1, 0.05, -0.3], [0.3, 0.9, 0.4]];
    const seen = { poolCompared: 0, lodCompared: 0, oriented: 0, plainLevel: 0, sources: new Set<string>(), billboardModes: new Set<number>() };
    let worstPool = 0, worstLod = 0;
    for (const s of samples) {
      const at: [number, number, number] = [s.m[12], s.m[13], s.m[14]];
      for (const dist of dists) {
        for (const dir of dirs) {
          const len = Math.hypot(...dir);
          const cam: [number, number, number] = [at[0] + dir[0] / len * dist, at[1] + dir[1] / len * dist, at[2] + dir[2] / len * dist];
          w.cull(lookFrame(cam, at));
          const level = w.pickLevel(s.i, cam[0], cam[1], cam[2], 0, odSq);
          const viewer = new THREE.Vector3(...cam);
          lod.updateParts(viewer, scene);
          scene.updateMatrixWorld(true);
          const lodLevel = (s.part.userData.acDegrade as { level: number }).level;
          expect(level, `gfx 0x${s.gfx.toString(16)} cam ${cam.map((v) => v.toFixed(2))} part ${at.map((v) => v.toFixed(2))} origin ${s.origin.map((v) => v.toFixed(2))} dist ${dist} modes ${s.modes} degradeDistance ${lod.effectiveDegradeDistance} bias ${lod.bias} odSq ${odSq}/${lod.objectDistance2dSq} flags ${w.flags[s.i]} sy ${Math.hypot(s.m[4], s.m[5], s.m[6])} dObj ${Math.hypot(s.origin[0] - cam[0], s.origin[1] - cam[1], s.origin[2] - cam[2])} degrades ${JSON.stringify(w.store.chains[w.chainOf[s.i]].degrades!.map((d) => [d.degradeMode, d.minDist, d.idealDist, d.maxDist]))} lodPrefs ${JSON.stringify(lod.prefs)} pin ${lod.controller.degMul} forced ${(lod as unknown as { forceLevel: number }).forceLevel} disabled ${(lod as unknown as { disabled: boolean }).disabled}`).toBe(lodLevel);
          const mode = w.store.chains[w.chainOf[s.i]].degrades![level].degradeMode;
          const sh = a.parts!.tex.shadow;
          const o = s.i * 16;
          const bo = [w.blockOrigins[w.blockOf[s.i] * 3], w.blockOrigins[w.blockOf[s.i] * 3 + 1], w.blockOrigins[w.blockOf[s.i] * 3 + 2]];
          const got = Array.from(sh.subarray(o, o + 12)); got[3] += bo[0]; got[7] += bo[1]; got[11] += bo[2];
          const lin = [0, 1, 2, 4, 5, 6, 8, 9, 10];
          // got is row-major 3x4: [m0 m4 m8 tx | m1 m5 m9 ty | m2 m6 m10 tz]; element m[k] of the column-major matrix is got[(k & 3) * 4 + (k >> 2)].
          const at4 = (k: number): number => got[(k & 3) * 4 + (k >> 2)];
          if (!(mode >= 2 && mode <= 5)) {
            // A plain level: the row is the part's own placement.
            expect(w.isBillboardOriented(s.i)).toBe(false);
            for (const k of lin) expect(Math.abs(at4(k) - s.m[k])).toBeLessThan(1e-5);
            seen.plainLevel++;
            continue;
          }
          expect(w.isBillboardOriented(s.i)).toBe(true);
          seen.oriented++; seen.billboardModes.add(mode);
          // 2. the scenery pool's arithmetic.
          const M = new THREE.Matrix4().fromArray(s.m as unknown as number[]);
          const p = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
          M.decompose(p, q, sc);
          const cell = new THREE.Vector3((Math.floor(s.origin[0] / 24) + 0.5) * 24, cam[1], (Math.floor(s.origin[2] / 24) + 0.5) * 24);
          let from: THREE.Vector3;
          if (Math.hypot(cell.x - cam[0], cell.z - cam[2]) > 50) { from = cell; seen.sources.add('cell'); }
          else if ((s.origin[0] - cam[0]) ** 2 + (s.origin[2] - cam[2]) ** 2 >= odSq) { from = new THREE.Vector3(...s.origin); seen.sources.add('origin'); }
          else { from = new THREE.Vector3(...s.sort).applyMatrix4(M); seen.sources.add('center'); }
          const want = new THREE.Matrix4().compose(p, billboardRotation(mode, q, from, viewer), sc).elements;
          for (const k of lin) worstPool = Math.max(worstPool, Math.abs(at4(k) - want[k]));
          seen.poolCompared++;
          // 1. DegradeLod's holder (uniform scale only).
          if (s.uniform) {
            const holder = s.part.children.find((c) => c.name === `lod_${level}`);
            expect(holder).toBeDefined();
            const e = holder!.matrixWorld.elements;
            for (const k of lin) worstLod = Math.max(worstLod, Math.abs(at4(k) - e[k]));
            seen.lodCompared++;
          }
        }
      }
    }
    process.stdout.write(`[billboard dat] compared pool ${seen.poolCompared}, DegradeLod ${seen.lodCompared}, plain-level rows ${seen.plainLevel}; worst |diff| pool ${worstPool.toExponential(2)}, DegradeLod ${worstLod.toExponential(2)}; sources ${[...seen.sources].sort().join(',')}; modes ${[...seen.billboardModes].sort().join(',')}\n`);
    expect(seen.poolCompared).toBeGreaterThan(60);
    expect(seen.lodCompared).toBeGreaterThan(40);
    expect(seen.billboardModes.size).toBeGreaterThanOrEqual(1);
    expect(worstPool).toBeLessThan(1e-5);
    expect(worstLod).toBeLessThan(1e-5);
  }, 300_000);
});
