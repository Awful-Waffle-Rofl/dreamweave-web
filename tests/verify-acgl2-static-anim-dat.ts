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
import { StaticDefaultAnimation } from '../packages/world-geom/src/staticAnimation.js';
import { resolveSetupParts } from '../packages/world-geom/src/setupParts.js';
import { acFrameMatrix } from '../packages/world-geom/src/acFrame.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { createLandblockSceneryBuilder } from '../packages/renderer/src/world/LandblockScenery.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { AnimationHookType, type AnimationHook } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { tagStaticDefaultAnimation } from '../packages/renderer/src/world/StaticAnimationDriver.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { scriptAnchor } from '../packages/renderer/src/effects/ScriptAnchors.js';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);

interface GoldenModel { setupId: number; animId: number; animFrames: number; partIndex: number[]; partScale: Array<[number, number, number] | null>; frames: number[][] }
interface GoldenOmega { setupId: number; animId: number; animFrames: number; omega: { x: number; y: number; z: number } }
interface Golden { dt: number; steps: number; times: number[]; poseBlend: boolean; models: GoldenModel[]; omegaSteps: number; omegaModels: GoldenOmega[] }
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
      expect(moved, `0x${m.setupId.toString(16)} moves between steps`).toBeGreaterThan(0);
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

  /** `Frame::grotate @ 005357a0`, written from the decompiled arithmetic in AC space (Z-up, quaternion x y z w): q' = fq * q, fq = (sin(h) omega/|omega|, cos h), h = |omega| / 2; a vector shorter than F_EPSILON does nothing. */
  function grotate(q: number[], o: { x: number; y: number; z: number }): number[] {
    const len = Math.hypot(o.x, o.y, o.z);
    if (!(len * len >= 0.0002 * 0.0002)) return q;
    const s = Math.sin(len / 2) / len, fx = s * o.x, fy = s * o.y, fz = s * o.z, fw = Math.cos(len / 2);
    const [qx, qy, qz, qw] = q;
    return [fw * qx + fx * qw + fy * qz - fz * qy, fw * qy + fy * qw + fz * qx - fx * qz, fw * qz + fz * qw + fx * qy - fy * qx, fw * qw - fx * qx - fy * qy - fz * qz];
  }

  it('the fixture has three real SetOmega Setups, each with a spin about the vertical axis (so a layer that never spins cannot pass)', () => {
    expect(golden.omegaModels.map((m) => m.setupId >>> 0)).toEqual([0x020005ac, 0x02000494, 0x020004b0]);
    for (const m of golden.omegaModels) {
      expect(Math.abs(m.omega.z)).toBeGreaterThan(0.005);
    }
  });

  it('SetOmega spin: each step turns the object by |omega| radians (retail: no dt), at the same speed and sense as the fixed three.js spin (#491), and equals the decompiled Frame::grotate arithmetic', () => {
    const lib = a.lib!, dyn = a.world!.dyn!;
    const origin = { x: 50.5, y: 80.75, z: 3.25 };
    const q0 = [0.1, -0.2, 0.3, 0]; q0[3] = Math.sqrt(1 - 0.01 - 0.04 - 0.09);
    const entry = acFrameMatrix(origin, { x: q0[0], y: q0[1], z: q0[2], w: q0[3] });
    for (const m of golden.omegaModels) {
      const tag = `0x${m.setupId.toString(16)}`;
      const rec = lib.objectFor(m.setupId, false)!;
      expect(rec, tag).not.toBeNull();
      const setup = new SetupModel(new DatReader(portal.getFileData(m.setupId)!));
      const sp = resolveSetupParts(setup).find((p) => p.partIndex === rec.parts[0].index)!;
      const anim = load(m.animId)!;
      expect(animationNeedsHost(anim), `${tag}: SetOmega alone no longer keeps a static on three`).toBe(false);
      const sa = new StaticAnimations(dyn, load);
      expect(sa.tryAdd(0, m.setupId, m.animId, rec, entry)).toBe(true);
      const h = sa.handleAt(0);
      const tp = new PhysicsScriptPlayer({ getListenerPos: () => ({ x: 0, y: 0, z: 0 }) } as never);
      const anchor = new THREE.Group(); tagStaticDefaultAnimation(anchor, m.setupId, m.animId);
      const local = new StaticDefaultAnimation(anim);
      const got = new Float64Array(16);
      sa.update(0);
      for (let j = 1; j <= golden.omegaSteps; j++) {
        sa.update(j); // one second a step: the pacing and the HUGE_QUANTUM gate both pass
        const f = local.step(1)[rec.parts[0].index];
        const part = acFrameMatrix(f.origin, f.orientation, sp.scale);
        // The SetOmega hook sits on the animation's first frame and fires in step 1; retail's grotate runs BEFORE process_hooks, so the
        // spin starts with step 2: j - 1 whole spins after step j (the expectation is not read from the layer's own counter).
        const n = j - 1;
        expect(sa.stats.spun, `${tag} spins counted after step ${j}`).toBe(n);
        // (1) the retail arithmetic, in AC space, n times.
        let q = q0; for (let i = 0; i < n; i++) q = grotate(q, m.omega);
        const want = new THREE.Matrix4().multiplyMatrices(new THREE.Matrix4().fromArray(acFrameMatrix(origin, { x: q[0], y: q[1], z: q[2], w: q[3] })), new THREE.Matrix4().fromArray(part)).elements;
        expect(dyn.partWorldInto(h, 0, got)).toBe(true);
        for (let c = 0; c < 16; c++) expect(Math.abs(got[c] - want[c]), `${tag} step ${j} (${n} spins) element ${c}`).toBeLessThan(1e-9);
        // (2) three's spin (PhysicsScriptPlayer on a tagged looping-static anchor, #491), driven through the same SetOmega hook, matches: after n steps
        // three's anchor quaternion in front of the entry's scene quaternion is the same rotation as acgl2's (one spin per step, same angle, same sense).
        // The hook fires in step 1 and spins from step 2 in retail; three's player spins in the update that follows the hook, so n updates after it.
        if (j === 1) { tp.executeHook({ hookType: AnimationHookType.SetOmega, direction: 0, axis: m.omega } as unknown as AnimationHook, scriptAnchor(anchor)); }
        else tp.update(1 / 30 + 1e-6); // one quantum: exactly one step
        const tq = anchor.quaternion.clone().multiply(new THREE.Quaternion(-q0[0], -q0[2], -q0[1], q0[3]));
        const aq = new THREE.Quaternion(-q[0], -q[2], -q[1], q[3]);
        const sign = Math.sign(tq.x * aq.x + tq.y * aq.y + tq.z * aq.z + tq.w * aq.w) || 1;
        expect(Math.abs(tq.x - sign * aq.x) + Math.abs(tq.y - sign * aq.y) + Math.abs(tq.z - sign * aq.z) + Math.abs(tq.w - sign * aq.w), `${tag} three vs acgl2 spin after ${n} steps`).toBeLessThan(1e-9);
      }
      sa.removeSlot(0);
    }
  });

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
    // (`held` also counts the block's animated SCENERY, which is not in `expected`; this is the only block loaded, so everything held goes and returns.)
    a.setObjectsLoaded(id, false);
    expect(sa.stats.held).toBe(0);
    a.setObjectsLoaded(id, true);
    expect(sa.stats.held).toBe(held);
    a.unloadBlock(id);
    expect(sa.stats.held).toBe(0);
  });

  it('the hide rule: holds() finds every animated scenery object of a real block at the position THREE places it (three\'s own scenery builder and decompose); a 2e-4 shift misses', () => {
    const id = (0x10 << 24 | 0x35 << 16 | 0xffff) >>> 0;
    expect(a.loadBlock(id, true)).toBe(true);
    const sa = a.statics!;
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
    // LandblockObjectStreamer.placeAnimatedScenery: `entry.matrix.decompose(obj.position, obj.quaternion, obj.scale)` on the entries of this builder.
    const build = createLandblockSceneryBuilder({ cellDb: cell as never, portalDb: portal as never, regionDesc: region, hasModel: () => true, objectPhysics: () => null, collision: new DungeonCollision(), warn: { warn: () => {} } });
    const res = build(0x10, 0x35)!;
    const pos = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
    let animated = 0, found = 0, shiftedHeld = 0;
    for (const e of res.entries) {
      if (((e.objId >>> 24) & 0xff) !== 0x02) continue;
      const setup = new SetupModel(new DatReader(portal.getFileData(e.objId)!));
      if (!setup.defaultAnimation) continue;
      const an = load(setup.defaultAnimation);
      if (!an || an.numFrames === 0 || animationNeedsHost(an)) continue;
      animated++;
      e.matrix.decompose(pos, q, sc);
      if (sa.holds(e.objId, pos.x, pos.y, pos.z)) found++;
      if (sa.holds(e.objId, pos.x + 2e-4, pos.y, pos.z)) shiftedHeld++;
    }
    expect(animated, 'the block has animated scenery').toBeGreaterThan(0);
    expect(found, 'every animated scenery object is found where three places it').toBe(animated);
    expect(shiftedHeld, 'a 2e-4 shift is outside the rule (the check can fail)').toBe(0);
    a.unloadBlock(id);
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
