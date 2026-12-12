/**
 * @ac/acgl2 default-animation statics (A4.3) on REAL dat Setups, against frames recorded from the three.js renderer.
 *
 * tests/fixtures/acgl2-static-anim-golden.json was written by tools/record-static-anim-golden.ts: the real Setups 0x020006b2, 0x0200186f, 0x02000f9e,
 * 0x02001bf2 and 0x02000a64 run through the renderer's own `StaticAnimationDriver` over `part_N` Object3Ds on a fixed clock, with what three holds on
 * every part (position and quaternion, as `applyPartTransforms` left them) written down after each step. Nothing acgl2 computed is in it. Here the
 * same Setups are loaded through acgl2's own model library, held by `StaticAnimations` on the same clock, and every part's world matrix is compared
 * with three's (entry x `Matrix4.compose(position, quaternion, scale)`).
 *
 * Also: the loader. A real block that carries animated statics is loaded; each one that no hook keeps on three is held (a dynamic-band object, no
 * static row at the Resting pose), the rest are filed nowhere, and the held ones sit where three places them (three's own placement arithmetic,
 * `Matrix4.compose` of the landblock frame with the AC -> Y-up swap).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS, StaticAnimations, animationNeedsHost, type ObjectRec } from '../packages/acgl2/src/index.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import { LandblockInfo } from '../packages/dat-parser/src/file-types/LandblockInfo.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);

interface GoldenModel { setupId: number; animId: number; animFrames: number; partIndex: number[]; partScale: Array<[number, number, number] | null>; frames: number[][] }
interface Golden { dt: number; steps: number; times: number[]; poseBlend: boolean; models: GoldenModel[] }
const golden = JSON.parse(readFileSync(resolve(__dirname, 'fixtures', 'acgl2-static-anim-golden.json'), 'utf8')) as Golden;

/** The entry: a turn about Y and a place inside block (0, 0) of the model's world (any block: the matrix is f64 and the band does not care). */
const ENTRY = new THREE.Matrix4().compose(new THREE.Vector3(50.5, 3.25, 80.75), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.7), new THREE.Vector3(1, 1, 1));

/** What three holds for part j of a model at step k, as a world matrix under `entry`. */
function threeWorld(m: GoldenModel, k: number, j: number, entry: THREE.Matrix4): Float64Array {
  const f = m.frames[k], o = j * 7, s = m.partScale[j];
  const local = new THREE.Matrix4().compose(
    new THREE.Vector3(f[o], f[o + 1], f[o + 2]), new THREE.Quaternion(f[o + 3], f[o + 4], f[o + 5], f[o + 6]), s ? new THREE.Vector3(s[0], s[1], s[2]) : new THREE.Vector3(1, 1, 1));
  return Float64Array.from(new THREE.Matrix4().multiplyMatrices(entry, local).elements);
}

describe.skipIf(!HAS_DATS)('acgl2 default-animation statics vs frames recorded from three.js (real dat Setups)', () => {
  let a: Acgl2;
  let portal: ReturnType<typeof openDat>;
  let cell: ReturnType<typeof openDat>;
  const anims = new Map<number, Animation>();

  beforeAll(() => {
    portal = openDat(DAT_PATHS.portal);
    cell = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
    a = new Acgl2({ gl: createFakeGl().gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell, portal: portal as never, region });
  });
  const load = (id: number): Animation | null => {
    let an = anims.get(id);
    if (!an) { const d = portal.getFileData(id); if (!d) return null; an = new Animation(new DatReader(d)); anims.set(id, an); }
    return an;
  };

  it('the fixture is what its header says: five real Setups, 61 frames, and every model really moves (so a layer that never steps cannot pass)', () => {
    expect(golden.models.map((m) => m.setupId >>> 0)).toEqual([0x020006b2, 0x0200186f, 0x02000f9e, 0x02001bf2, 0x02000a64]);
    expect(golden.steps).toBe(60);
    expect(golden.poseBlend).toBe(true);
    for (const m of golden.models) {
      expect(m.frames.length).toBe(61);
      let moved = 0;
      for (let k = 1; k <= golden.steps; k++) if (m.frames[k].some((v, c) => Math.abs(v - m.frames[k - 1][c]) > 1e-9)) moved++;
      expect(moved, `0x${m.setupId.toString(16)} moves between steps`).toBeGreaterThan(5);
    }
  });

  for (const [mode, minQuantum] of [['every-frame stepping (minQuantum 0, the three.js driver)', 0], ["retail's pacing (MIN_QUANTUM)", undefined]] as const) {
    it(`every part of every model, every step: ${mode}`, () => {
      const lib = a.lib!, dyn = a.world!.dyn!;
      for (const m of golden.models) {
        const rec: ObjectRec | null = lib.objectFor(m.setupId, false);
        expect(rec, `0x${m.setupId.toString(16)} has an object record`).not.toBeNull();
        const sa = new StaticAnimations(dyn, load, minQuantum);
        expect(sa.tryAdd(0, m.setupId, m.animId, rec!, ENTRY.elements), `0x${m.setupId.toString(16)} is held`).toBe(true);
        const h = sa.handleAt(0);
        const got = new Float64Array(16);
        const check = (k: number, at: number): void => {
          for (let i = 0; i < rec!.parts.length; i++) {
            const j = m.partIndex.indexOf(rec!.parts[i].index);
            expect(j, `part ${rec!.parts[i].index} is in the recording`).toBeGreaterThanOrEqual(0);
            const want = threeWorld(m, k, j, ENTRY);
            expect(dyn.partWorldInto(h, i, got)).toBe(true);
            for (let c = 0; c < 16; c++) expect(Math.abs(got[c] - want[c]), `0x${m.setupId.toString(16)} update ${at} (three step ${k}) part ${j} element ${c}: ${got[c]} vs ${want[c]}`).toBeLessThan(1e-9);
          }
        };
        check(0, 0);
        sa.update(golden.times[0]);
        for (let at = 1; at <= golden.steps; at++) {
          sa.update(golden.times[at]);
          // every-frame: three's step `at`. Paced: the dt is 0.0161 s, so (hand-derived) a step lands on every third update, and between them the pose holds.
          check(minQuantum === 0 ? at : 3 * Math.floor(at / 3), at);
        }
        expect(sa.stats.stepped).toBe(minQuantum === 0 ? golden.steps : golden.steps / 3);
        sa.removeSlot(0);
      }
      expect(dyn.stats.objects).toBe(0);
    });
  }

  it('the loader: a real block of animated statics holds each one no hook keeps on three, files none of them as a static row, and places them as three does', () => {
    const blockKey = 0x1035; // 0x10,0x35: twelve 0x0200186f statics (the scan of every LandblockInfo in the dat found them there)
    const id = ((blockKey >> 8) << 24 | (blockKey & 0xff) << 16 | 0xffff) >>> 0;
    expect(a.loadBlock(id, true)).toBe(true);
    const li = new LandblockInfo(new DatReader(cell.getFileData(((id & 0xffff0000) | 0xfffe) >>> 0)!));
    const bx = (id >>> 24) & 0xff, by = (id >>> 16) & 0xff;
    const expected: Array<{ setupId: number; pos: THREE.Vector3 }> = [];
    let hooked = 0;
    for (const o of li.objects) {
      if (((o.id >>> 24) & 0xff) !== 0x02) continue;
      const setup = new SetupModel(new DatReader(portal.getFileData(o.id)!));
      if (!setup.defaultAnimation) continue;
      const an = load(setup.defaultAnimation);
      if (!an || an.numFrames === 0) continue;
      if (animationNeedsHost(an)) { hooked++; continue; }
      // three's placement (LandblockObjectStreamer): position (offsetX + x, z, offsetZ + y), quaternion (-x, -z, -y, w).
      expected.push({ setupId: o.id, pos: new THREE.Vector3(bx * 192 + o.frame.origin.x, o.frame.origin.z, by * 192 + o.frame.origin.y) });
    }
    expect(expected.length, 'the block has animated statics').toBeGreaterThanOrEqual(12);
    const sa = a.statics!;
    const held = sa.stats.held;
    let found = 0;
    for (const e of expected) if (sa.holds(e.setupId, e.pos.x, e.pos.y, e.pos.z)) found++;
    expect(found).toBe(expected.length);
    expect(held).toBeGreaterThanOrEqual(expected.length);
    expect(hooked).toBe(0); // 0x0200186f's animation has no hook; a hooked one would be left to three and absent from `held`
    // None is also a static row at the Resting pose: the part count the loader reports is the held objects' parts, and the world's static rows hold none of them.
    const w = a.world!;
    let staticRowsOfSetup = 0;
    const setupGfx = new Set<number>(a.lib!.objectFor(0x0200186f, false)!.parts.map((p) => p.gfxId));
    for (let i = w.dynCap; i < w.partLimit; i++) if (w.alive[i] && setupGfx.has(w.store.chains[w.chainOf[i]].gfxId)) staticRowsOfSetup++;
    expect(staticRowsOfSetup, 'no Resting-pose static row of an animated Setup').toBe(0);
    // Moving the block's objects out of the ring frees the band; their return holds them again.
    a.setObjectsLoaded(id, false);
    expect(sa.stats.held).toBe(held - expected.length);
    a.setObjectsLoaded(id, true);
    expect(sa.stats.held).toBe(held);
    a.unloadBlock(id);
    expect(sa.stats.held).toBe(held - expected.length);
  });

  it('with animatedStatics off (or no band) an animated static is a Resting-pose static row, as before A4.3', () => {
    const off = new Acgl2({ gl: createFakeGl().gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS, animatedStatics: false });
    expect(off.finishPrograms()).toBeNull();
    off.attachDats({ cell, portal: portal as never, region: new RegionDesc(new DatReader(portal.getFileData(0x13000000)!)) });
    expect(off.statics).toBeNull();
    const id = (0x10 << 24 | 0x35 << 16 | 0xffff) >>> 0;
    expect(off.loadBlock(id, true)).toBe(true);
    const w = off.world!;
    const gfx = new Set<number>(off.lib!.objectFor(0x0200186f, false)!.parts.map((p) => p.gfxId));
    let rows = 0;
    for (let i = w.dynCap; i < w.partLimit; i++) if (w.alive[i] && gfx.has(w.store.chains[w.chainOf[i]].gfxId)) rows++;
    expect(rows).toBeGreaterThanOrEqual(12 * 4); // twelve statics of four parts each at least
  });
});
