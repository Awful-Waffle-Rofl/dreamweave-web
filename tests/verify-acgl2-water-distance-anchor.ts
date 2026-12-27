/**
 * Distance rule P9: the water's ripple and foam distance fades are measured from the CHARACTER, not the camera.
 *
 * The level 2 water fades its ripples (`dwWaRipple`: flat from 80 m to 500 m) and its foam (`dwWaFoamWeight`) by the fragment's distance from the camera. The chase camera sits on a boom up to 10 m behind the
 * character, so turning in place moved the camera and the fade with it. The Water block now carries `anchor` = character minus camera (zero with no anchor), and the shader fades by `length(rel - anchor)`.
 *
 * Two layers are pinned, chained: WaterSystem.beginFrame writes the block from the frame's `anchorChar`, and the SHIPPED text of `retailColorWater2` (evaluated, not read) is run with that block and records the
 * distance it hands the ripple and the foam. The water coverage (WaterSystem: the field follows the terrain radius around the player) is untouched and not tested here.
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { ANCHOR_MISMATCH_MAX_M, ANCHOR_REL_MAX_M } from '../packages/acgl2/src/anchorRel.js';
import { GLSL_WATER_LEVEL2 } from '../packages/acgl2/src/shaders/water.js';
import { WATER_BLOCK2_FLOATS, WATER_BLOCK2_OFFSET } from '../packages/acgl2/src/water/contract.js';
import { WaterSystem } from '../packages/acgl2/src/water/WaterSystem.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { boomPitchWalk, boomYawSweep, oldHardSwitchRel, originPoint, proportionalClampRel, spread, worstJump, type V3 } from './_harness/boomPitchWalk.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const mk = () => { const fake = createFakeGl(); const cache = new GlStateCache(fake.gl); const sys = new WaterSystem(fake.gl, cache, () => 0, 1e9); return { fake, sys }; };
const input = (): Parameters<WaterSystem['beginFrame']>[0] => ({ level: 2, time: 5, loadRadius: 5, skyH: [0.7, 0.8, 0.9], skyZ: [0.1, 0.2, 0.9] });
const block = (fake: ReturnType<typeof createFakeGl>): Float32Array => {
  const bufs = fake.created('buffer');
  const b = fake.bufferBytes(bufs[bufs.length - 1])!;
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
};
const A = WATER_BLOCK2_OFFSET.anchor;

const camBehind = (char: readonly number[], yawDeg: number, boom: number): number[] => {
  const y = (yawDeg * Math.PI) / 180;
  return [char[0] - Math.sin(y) * boom, char[1] + 1.5, char[2] - Math.cos(y) * boom];
};

/**
 * Run the shipped `retailColorWater2` on a fragment at camera-relative position `rel` with the Water block `f`'s anchor, the other pieces stubbed, and report the distance it gave the ripple and the foam.
 * The text is cut from GLSL_WATER_LEVEL2 itself, so an edit to it is what runs.
 */
const fn = /vec3 retailColorWater2\([^)]*\)\s*\{[\s\S]*?\n\}\n/.exec(GLSL_WATER_LEVEL2)?.[0];
function fadeDistances(f: Float32Array, rel: number[]): { ripple: number; foam: number } {
  expect(fn, 'retailColorWater2 is in the level 2 text').toBeDefined();
  const seen = { ripple: NaN, foam: NaN };
  const probe = glslFunction(fn!.replace('vec3 retailColorWater2(', 'vec3 probeWater2('), {
    names: {
      true: 1, false: 0, DW_WA_PERIOD: 64,
      u_waMisc: [0, 2, 0, 0], u_waSun: [0, 1, 0, 0], u_waSunCol: [0, 0, 0, 0], u_waSkyH: [0.7, 0.8, 0.9, 1], u_waSkyZ: [0.1, 0.2, 0.9, 0], u_waMoon0: [0, 1, 0, 0], u_waMoon1: [0, 1, 0, 0],
      u_look: [0, 1, 0, 0], u_fogParams: [0, 0, 1, 0],
      u_waAnchor: [f[A], f[A + 1], f[A + 2], f[A + 3]], // the block the real WaterSystem wrote
    },
    fns: {
      dwWaRipple: (_np: GVal, d: GVal) => { seen.ripple = d as number; return [0, 1, 0, 0]; },
      dwWaFoamWeight: (_w: GVal, _np: GVal, d: GVal) => { seen.foam = d as number; return 0.5; },
      retailColorWater: () => [0, 0, 0], reflect: (i: GVal) => i, dwWaSkyAt: () => [0.5, 0.5, 0.5], dwWaSchlick: () => 0.1, dwWaReflCap: (s: GVal) => s, dwWaGlints: () => [0, 0, 0], dwWaFacetMean: (own: GVal) => own, dwWaShadeComposite: (l: GVal) => l,
      acFogColor: () => [0.5, 0.5, 0.5], acSRGBToLinear: (c: GVal) => c,
    },
  });
  probe([0.3, 0.4, 0.5], [1, 1, 1], [0, 1], rel, 0.5, 1, 0.1); // lit texel, light, vfog, rel, weight inside the foam band, fine block, pixel footprint
  return seen;
}

const FRAG = [1000, 0, 2040]; // a water fragment, world metres
const CHAR = [1010, 3, 2000];

describe('WaterSystem writes the anchor lane: character minus camera, zeros with no anchor', () => {
  it('the block is 44 floats; the lane holds char - cam (x, y, z) with w 0, and every frame rewrites it', () => {
    const { fake, sys } = mk();
    const cam = [996.5, 4.5, 1989.25];
    sys.beginFrame(input(), cam, [CHAR[0], CHAR[1], CHAR[2]]);
    const f = block(fake);
    expect(f.length).toBe(WATER_BLOCK2_FLOATS); expect(WATER_BLOCK2_FLOATS).toBe(44);
    expect([f[A], f[A + 1], f[A + 2], f[A + 3]]).toEqual([13.5, -1.5, 10.75, 0]);
    sys.beginFrame(input(), cam); // no anchor: the lane is zero again, not the last frame's value
    const g = block(fake);
    expect([g[A], g[A + 1], g[A + 2], g[A + 3]]).toEqual([0, 0, 0, 0]);
  });
  it('an anchor farther than ANCHOR_MISMATCH_MAX_M, or not a number, is ignored (a dungeon frame feeds the anchor in another frame); between ANCHOR_REL_MAX_M and that it is placed ANCHOR_REL_MAX_M out toward the character', () => {
    const { fake, sys } = mk();
    sys.beginFrame(input(), [0, 0, 0], [ANCHOR_MISMATCH_MAX_M + 1, 0, 0]);
    expect([...block(fake).subarray(A, A + 3)]).toEqual([0, 0, 0]);
    sys.beginFrame(input(), [0, 0, 0], [NaN, 0, 0]);
    expect([...block(fake).subarray(A, A + 3)]).toEqual([0, 0, 0]);
    sys.beginFrame(input(), [0, 0, 0], [ANCHOR_REL_MAX_M - 1, 0, 0]);
    expect(block(fake)[A]).toBe(ANCHOR_REL_MAX_M - 1);
    sys.beginFrame(input(), [0, 0, 0], [ANCHOR_REL_MAX_M + 30, 0, 0]);
    expect(block(fake)[A], 'past 64 m, clamped to 64 m along the line to the character').toBe(ANCHOR_REL_MAX_M);
  });
  it('in the clamp band (full zoom, pitched 83 degrees: a 82 m boom) turning moves nothing: the water anchor point is identical at all 72 yaws, at the character\'s x and z; the proportional clamp swung it', () => {
    const char = [1000.5, 31.5, 2000.25];
    const cams = boomYawSweep(char, { pitchDeg: 83 });
    expect(cams.length).toBe(72);
    const { fake, sys } = mk();
    const pts: V3[] = [], swung: V3[] = [];
    for (const cam of cams) {
      expect(Math.hypot(char[0] - cam[0], char[1] - cam[1], char[2] - cam[2]), 'the boom is in the band').toBeGreaterThan(ANCHOR_REL_MAX_M + 10);
      sys.beginFrame(input(), cam, char);
      const rel = [...block(fake).subarray(A, A + 3)];
      expect(Math.hypot(rel[0], rel[1], rel[2]), 'the offset is 64 m long').toBeCloseTo(ANCHOR_REL_MAX_M, 3);
      pts.push(originPoint(cam, rel));
      swung.push(originPoint(cam, proportionalClampRel(char, cam)));
    }
    expect(spread(pts), 'the anchor point is the same at every yaw (float32 lane)').toBeLessThan(1e-3);
    expect(pts[0][0], 'at the character\'s x').toBeCloseTo(char[0], 2);
    expect(pts[0][2], 'and z').toBeCloseTo(char[2], 2);
    expect(spread(swung), 'positive control: the proportional clamp moved it metres with the yaw').toBeGreaterThan(1);
  });
  it('the full-zoom boom pitched down through 75..88 degrees (64 m at about 81 degrees, about 100 m at the end): the water anchor never jumps and stays within 64 m of the camera; the old hard switch jumped', () => {
    const char = [1000.5, 31.5, 2000.25];
    const { cams, offsets } = boomPitchWalk(char);
    expect(Math.min(...offsets)).toBeLessThan(ANCHOR_REL_MAX_M - 10);
    expect(Math.max(...offsets)).toBeGreaterThan(95);
    const { fake, sys } = mk();
    const pts: V3[] = [], oldPts: V3[] = [];
    for (const cam of cams) {
      sys.beginFrame(input(), cam, char);
      const rel = [...block(fake).subarray(A, A + 3)];
      expect(Math.hypot(rel[0], rel[1], rel[2]), 'the anchor is never past 64 m from the camera').toBeLessThanOrEqual(ANCHOR_REL_MAX_M + 1e-3);
      pts.push(originPoint(cam, rel));
      oldPts.push(originPoint(cam, oldHardSwitchRel(char, cam)));
    }
    expect(worstJump(cams, pts), 'the anchor point moves no more than the camera\'s own step explains (float32 lane)').toBeLessThan(1e-2);
    expect(worstJump(cams, oldPts), 'positive control: the old hard switch').toBeGreaterThan(30);
  });
  it('a level 1 frame does not touch the lane (the level 1 block is 16 floats)', () => {
    const { fake, sys } = mk();
    sys.beginFrame({ ...input(), level: 1 }, [0, 0, 0], [5, 0, 0]);
    expect(block(fake).length).toBe(16);
  });
});

describe('the shipped fade distance: a yaw sweep at a fixed character position, camera on a 2.9 m and a 10 m boom', () => {
  const sweep = (boom: number, anchored: boolean): Array<{ ripple: number; foam: number }> => {
    const { fake, sys } = mk();
    const out: Array<{ ripple: number; foam: number }> = [];
    for (let yaw = 0; yaw < 360; yaw += 5) {
      const cam = camBehind(CHAR, yaw, boom);
      sys.beginFrame(input(), cam, anchored ? CHAR : undefined);
      out.push(fadeDistances(block(fake), [FRAG[0] - cam[0], FRAG[1] - cam[1], FRAG[2] - cam[2]]));
    }
    return out;
  };
  const truth = Math.hypot(FRAG[0] - CHAR[0], FRAG[1] - CHAR[1], FRAG[2] - CHAR[2]);
  for (const boom of [2.9, 10]) {
    it(`boom ${boom} m, anchored: the ripple and the foam both fade by the fragment's distance from the CHARACTER at every yaw`, () => {
      const got = sweep(boom, true);
      expect(got).toHaveLength(72);
      for (const [i, g] of got.entries()) {
        expect(g.ripple, `yaw ${i * 5} ripple`).toBeCloseTo(truth, 3);
        expect(g.foam, `yaw ${i * 5} foam`).toBeCloseTo(truth, 3);
      }
    });
    it(`boom ${boom} m, NO anchor (positive control): the same sweep changes the fade distance, and it is the camera's distance`, () => {
      const got = sweep(boom, false);
      const spread = Math.max(...got.map((g) => g.ripple)) - Math.min(...got.map((g) => g.ripple));
      expect(spread, 'the camera swings, so the distance does').toBeGreaterThan(boom);
      expect(Math.max(...got.map((g) => Math.abs(g.ripple - g.foam))), 'ripple and foam use the one distance').toBeLessThan(1e-3);
    });
  }
  it('the fade is what it was with the camera on the character, anchored or not (first person: boom 0)', () => {
    const { fake, sys } = mk();
    const cam = [1004, 4, 1996], rel = [FRAG[0] - cam[0], FRAG[1] - cam[1], FRAG[2] - cam[2]];
    sys.beginFrame(input(), cam);
    const a = fadeDistances(block(fake), rel);
    sys.beginFrame(input(), cam, cam);
    const b = fadeDistances(block(fake), rel);
    expect(b).toEqual(a);
    expect(a.ripple).toBeCloseTo(Math.hypot(...rel), 4);
  });
});

describe('the Water block write with an anchor allocates nothing per frame', () => {
  it('a level 2 beginFrame with the anchor allocates no more than one without (paired), with a positive control', () => {
    const { fake, sys } = mk();
    const w = input(); const char = new Float64Array([1010, 3, 2000]); const cam = new Float64Array([1000, 4.5, 1990]);
    let t = 0, anchored = false;
    const step = (): void => { t = (t + 0.016) % 10000; w.time = t; cam[0] = 1000 + Math.sin(t) * 10; cam[2] = 1990 + Math.cos(t) * 10; sys.beginFrame(w, cam, anchored ? char : undefined); };
    { // the clamp branch is really the one the paired probe below runs: the camera 90 m over the character, read back with the fake GL not quiet (a quiet one keeps no buffer contents)
      const c2 = new Float64Array([1000, char[1] + 90, 1990]);
      sys.beginFrame(w, c2, char);
      const lane = [...block(fake).subarray(A, A + 3)];
      expect(Math.hypot(lane[0], lane[1], lane[2]), 'the clamp branch: offset 64 m, not the 90 m it was').toBeCloseTo(ANCHOR_REL_MAX_M, 3);
    }
    fake.setQuiet(true);
    try {
      for (let i = 0; i < 8; i++) step();
      const off = allocPerFrame(step, { frames: 500, warmup: 20000 });
      anchored = true;
      for (let i = 0; i < 8; i++) step();
      const on = allocPerFrame(step, { frames: 500, warmup: 20000 });
      expect(on.bytesPerFrame - off.bytesPerFrame, `${describeAlloc(on)} vs ${describeAlloc(off)}`).toBeLessThan(8);
      expect(block(fake)[A], 'the frames really wrote the anchor').not.toBe(0);
      // the clamp branch: the camera 90 m over the character (full zoom-out pitched down)
      cam[1] = char[1] + 90;
      for (let i = 0; i < 8; i++) step();
      const clamped = allocPerFrame(step, { frames: 500, warmup: 20000 });
      expect(clamped.bytesPerFrame - off.bytesPerFrame, `clamp branch ${describeAlloc(clamped)} vs ${describeAlloc(off)}`).toBeLessThan(8);
      const ctl = positiveControl({ frames: 500 });
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally { fake.setQuiet(false); }
  }, 300_000);
});
