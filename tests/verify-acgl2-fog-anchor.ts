/**
 * Distance rule (fog): in the Enhanced presets the fog factor is measured PER PIXEL from the character, not per vertex from the eye.
 *
 * The trigger: retail's fog is per-VERTEX linear range fog from the camera. The chase camera sits on a boom, so turning in place moves the eye (the factor of every vertex changes) and
 * re-splits and re-interpolates the big distant triangles (the factor across them changes). Per pixel from the character neither can happen.
 *
 * What is evaluated is the SHIPPED GLSL (`fragFog` and `vertexFog` out of shaders/common.ts, run through tests/_harness/glslEval.ts), not a copy:
 *   1. a yaw sweep at fixed world points (near, mid, at the fog end, a big distant triangle's centre), camera on a 2.9 m and a 10 m boom: the per-pixel factor is identical for every yaw;
 *      positive control: the per-vertex path (what Classic and a no-anchor frame take) changes with yaw, at the same points;
 *   2. Classic / no anchor: `fragFog` hands back the vertex stage's factor untouched, and that factor is today's analytic ramp;
 *   3. the frame side (the real World through `updateUniforms`): the origin is the character minus the camera in f64, w = 1 only for an Enhanced frame with fog and an anchor in range, and it follows
 *      the character continuously across an anchor-block change;
 *   4. every fogged program switches together (the shipped program text), the sky dome and the particle no-fog mode deliberately do not;
 *   (the margins that assumed camera-measured fog, far plane and ring coverage, are pinned in tests/verify-dreamweave-gfx-haze.ts.)
 */
import { describe, expect, it } from 'vitest';
import { GRASS_ALL_PROGRAMS, grassProgramSources, programSources } from '../packages/acgl2/src/shaders/index.js';
import { GLSL_FRAGMENT_FOG, GLSL_VERTEX_FOG } from '../packages/acgl2/src/shaders/common.js';
import { FRAME_FLOATS, FRAME_OFFSET, packFrame } from '../packages/acgl2/src/gl/Ubo.js';
import { ANCHOR_MISMATCH_MAX_M, ANCHOR_REL_MAX_M } from '../packages/acgl2/src/anchorRel.js';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';
import { lastFrameBlock } from './_harness/acgl2ViewportRig.ts';
import { BlockAnchor } from '../packages/world-geom/src/distanceAnchor.js';
import { boomPitchWalk, boomYawSweep, oldHardSwitchRel, originPoint, proportionalClampRel, spread, worstJump, type V3 } from './_harness/boomPitchWalk.ts';
import { writeAnchorRel } from '../packages/acgl2/src/anchorRel.js';

const NEAR = 150, FAR = 2400;
const fnText = (block: string, head: string): string => { const i = block.indexOf(head); expect(i, `the ${head} function exists in the shipped block`).toBeGreaterThanOrEqual(0); return block.slice(i); };

type Vec = [number, number, number];
const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a: Vec): number => Math.hypot(a[0], a[1], a[2]);

/** The two shipped fog functions with `u_fogOrigin` as a free name the test changes between calls. */
function fogFns(origin: { v: number[] }): { vertex: (range: number) => number; pixel: (vertexFactor: number, rel: Vec, scale?: number) => number; pixelRaw: (vf: [number, number], rel: Vec, scale?: number) => readonly number[] } {
  const names: Record<string, GVal> = {
    get u_fogOrigin() { return origin.v; },
    u_fogColor: [0.5, 0.6, 0.7, 1],
    u_fogParams: [NEAR, FAR, 1, 0],
  } as Record<string, GVal>;
  const vertexFog = glslFunction(fnText(GLSL_VERTEX_FOG, 'vec2 vertexFog'), { names });
  const fragFog = glslFunction(fnText(GLSL_FRAGMENT_FOG, 'vec2 fragFog'), { names });
  return {
    vertex: (range) => (vertexFog(range, 1) as number[])[0],
    pixelRaw: (vf, rel, scale = 1) => fragFog(vf, [rel[0], rel[1], rel[2], scale]) as readonly number[],
    pixel: (vf, rel, scale = 1) => { const r = fragFog([vf, 1], [rel[0], rel[1], rel[2], scale]) as number[]; return r[0] / r[1]; },
  };
}

const CHAR: Vec = [5000.25, 31.5, 7200.75];
/** The camera `boom` metres behind the character at `yawDeg`, 1.5 m up (the retail chase offset). */
const camAt = (yawDeg: number, boom: number): Vec => { const y = (yawDeg * Math.PI) / 180; return [CHAR[0] - Math.sin(y) * boom, CHAR[1] + 1.5 + boom * 0.3, CHAR[2] - Math.cos(y) * boom]; };

/** World points: near, mid, at the fog end (from the character), and the three corners of one big distant terrain triangle (2 km edges) with its centre. */
const AT_END: Vec = [CHAR[0] + FAR, CHAR[1], CHAR[2]];
const POINTS: Array<[string, Vec]> = [['near', [CHAR[0] + 40, CHAR[1], CHAR[2] + 30]], ['mid', [CHAR[0] - 600, CHAR[1] + 20, CHAR[2] + 800]], ['fog end', AT_END]];
const TRI: Vec[] = [[CHAR[0] + 400, CHAR[1], CHAR[2] + 1500], [CHAR[0] + 2400, CHAR[1] + 50, CHAR[2] + 1700], [CHAR[0] + 900, CHAR[1] + 80, CHAR[2] + 3500]];
const TRI_CENTRE: Vec = [(TRI[0][0] + TRI[1][0] + TRI[2][0]) / 3, (TRI[0][1] + TRI[1][1] + TRI[2][1]) / 3, (TRI[0][2] + TRI[1][2] + TRI[2][2]) / 3];
const ramp = (d: number): number => Math.min(1, Math.max(0, (d - NEAR) / (FAR - NEAR)));

describe('per-pixel fog from the character: the shipped GLSL, a yaw sweep', () => {
  for (const boom of [2.9, 10]) {
    it(`boom ${boom} m: the factor at every world point is identical at every yaw 0..355, and is the ramp of the CHARACTER distance (positive control: the per-vertex path moves with yaw)`, () => {
      const origin = { v: [0, 0, 0, 0] };
      const fog = fogFns(origin);
      const cam0 = camAt(0, boom);
      const base = new Map<string, number>();
      let perVertexSpread = 0;
      const perVertexAt = (cam: Vec, p: Vec): number => fog.vertex(len(sub(p, cam)));
      for (let yaw = 0; yaw < 360; yaw += 5) {
        const cam = camAt(yaw, boom);
        // the frame the host writes: the character minus the camera, f64 subtraction, then the f32 store
        const o = sub(CHAR, cam);
        origin.v = [Math.fround(o[0]), Math.fround(o[1]), Math.fround(o[2]), 1];
        for (const [name, p] of [...POINTS, ['triangle centre', TRI_CENTRE] as [string, Vec]]) {
          const rel = sub(p, cam).map(Math.fround) as Vec; // what the fragment's varying carries
          const f = fog.pixel(0.123, rel); // the vertex stage's value is ignored in per-pixel mode: any number shows it
          if (!base.has(name)) base.set(name, f);
          expect(f, `${name} at yaw ${yaw}`).toBeCloseTo(base.get(name)!, 5);
          expect(f, `${name} is the character-distance ramp`).toBeCloseTo(ramp(len(sub(p, CHAR))), 5);
        }
        // the control: the same points through the per-vertex path (a Classic or no-anchor frame), measured from the eye
        origin.v = [0, 0, 0, 0];
        const f0 = perVertexAt(cam0, AT_END), f1 = perVertexAt(cam, AT_END);
        perVertexSpread = Math.max(perVertexSpread, Math.abs(f1 - f0));
      }
      // at the fog end the per-vertex factor depends on where the eye is: the boom's swing moves it by about boom / (FAR - NEAR) per metre of swing
      expect(perVertexSpread, 'the per-vertex fog changes with yaw (positive control)').toBeGreaterThan((boom * 0.5) / (FAR - NEAR));
      expect(base.get('fog end')!, 'the point at the fog end from the character is exactly fully fogged').toBeCloseTo(1, 5);
    });
  }

  it('a big distant triangle: per pixel the centre is the exact ramp of its character distance whatever the yaw; the per-vertex interpolation is neither exact nor yaw-stable (positive control)', () => {
    const origin = { v: [0, 0, 0, 0] };
    const fog = fogFns(origin);
    const exact = ramp(len(sub(TRI_CENTRE, CHAR)));
    let worstErr = 0, lo = Infinity, hi = -Infinity;
    for (let yaw = 0; yaw < 360; yaw += 5) {
      const cam = camAt(yaw, 10);
      const o = sub(CHAR, cam);
      origin.v = [o[0], o[1], o[2], 1];
      expect(fog.pixel(0, sub(TRI_CENTRE, cam)), `per pixel at yaw ${yaw}`).toBeCloseTo(exact, 9);
      origin.v = [0, 0, 0, 0];
      // per vertex: each corner's factor from the eye, the centre being their mean (barycentric 1/3 each, the interpolation a fragment at the centre gets)
      const mean = (fog.vertex(len(sub(TRI[0], cam))) + fog.vertex(len(sub(TRI[1], cam))) + fog.vertex(len(sub(TRI[2], cam)))) / 3;
      worstErr = Math.max(worstErr, Math.abs(mean - exact)); lo = Math.min(lo, mean); hi = Math.max(hi, mean);
    }
    expect(worstErr, 'the per-vertex factor across a 2 km triangle is not the pixel\'s own ramp').toBeGreaterThan(0.02);
    expect(hi - lo, 'and it moves with the yaw of a 10 m boom').toBeGreaterThan(1e-4);
  });

  it('the ramp is retail\'s: same near and far, clamped at both ends, off while fog is off', () => {
    const origin = { v: [0, 0, 0, 1] };
    const fog = fogFns(origin);
    for (const d of [0, 100, NEAR, 600, 1800, 2000, FAR, 3000]) expect(fog.pixel(0.9, [d, 0, 0]), `distance ${d}`).toBeCloseTo(ramp(d), 9);
    expect(fog.pixel(0.9, [600, 0, 0])).toBeCloseTo(0.2, 9); // the retail Clear day group value the existing fog test pins
    expect(fog.pixel(0.9, [3000, 0, 0])).toBe(1);
  });

  it('a particle that fogs four times as fast scales its range; one that does not fog (scale 0) stays at 0 whatever the origin', () => {
    const origin = { v: [3, -1, 2, 1] };
    const fog = fogFns(origin);
    expect(fog.pixel(0, [603, -1, 2], 4)).toBeCloseTo(ramp(4 * 600), 9);
    expect(fog.pixel(0, [603, -1, 2], 1)).toBeCloseTo(ramp(600), 9);
    expect(fog.pixel(0.7, [90000, 0, 0], 0)).toBe(0);
  });
});

describe('Classic and no anchor: the per-vertex path is today\'s, bit for bit', () => {
  it('w = 0: fragFog returns the vertex stage\'s vec2 untouched, whatever the varying and the origin carry', () => {
    const origin = { v: [123.5, -7.25, 99, 0] };
    const fog = fogFns(origin);
    for (const vf of [[0, 1], [0.37, 1], [123.4, 487.9], [1e-9, 0.25]] as Array<[number, number]>) {
      expect(fog.pixelRaw(vf, [10, 20, 30])).toEqual(vf);
      expect(fog.pixelRaw(vf, [99999, -5, 1e7], 4)).toEqual(vf);
    }
  });

  it('what a Classic frame fogs with is today\'s linear ramp of the eye distance: vertexFog then fragFog gives (range - near) / (far - near), clamped', () => {
    const origin = { v: [0, 0, 0, 0] };
    const fog = fogFns(origin);
    // the golden values are the analytic retail ramp (150 .. 2400), the numbers verify-acgl2-fog-retail pins for the vertex stage
    const golden: Array<[number, number]> = [[100, 0], [150, 0], [600, 0.2], [1800, 1650 / 2250], [2000, 1850 / 2250], [2400, 1], [3000, 1]];
    for (const [range, expected] of golden) {
      const v = fog.vertex(range);
      expect(v, `vertex ${range}`).toBeCloseTo(expected, 9);
      expect(fog.pixel(v, [range, 0, 0]), `fragment ${range}`).toBe(v); // the fragment stage hands the vertex factor on unchanged
    }
  });
});

describe('Frame.fogOrigin: packed by packFrame, filled by the real World', () => {
  const base = { view: new Float64Array(16), proj: new Float32Array(16), sunDir: [0, 1, 0], sunColor: [1, 1, 1], ambient: [1, 1, 1], objectAmbientScale: 1, fog: { color: [1, 1, 1], near: 1, far: 2 }, outputSrgb: true, time: 0 };

  it('the layout: fogOrigin at floats 44..47, the vivid grade moved to 48 and 52, the block is 56 floats, no two members share a float', () => {
    expect(FRAME_FLOATS).toBe(56);
    expect([FRAME_OFFSET.fogOrigin, FRAME_OFFSET.gradeA, FRAME_OFFSET.gradeB]).toEqual([44, 48, 52]);
    const out = new Float32Array(FRAME_FLOATS).fill(9);
    packFrame(out, { ...base, fogOrigin: [1.5, -2.5, 3.5, 1], gradeInline: true, gradeWidth: 8, gradeHeight: 8, gradeParams: [1, 2, 3, 4, 5, 6] });
    expect([...out.slice(44, 48)]).toEqual([1.5, -2.5, 3.5, 1]);
    expect([...out.slice(48, 52)]).toEqual([1, 2, 3, 1]);
    expect([...out.slice(52, 56)]).toEqual([4, 5, 6, 0]);
    const off = new Float32Array(FRAME_FLOATS).fill(9);
    packFrame(off, { ...base, fogOrigin: [1.5, -2.5, 3.5, 0] }); // w < 0.5: nothing of the xyz leaks in
    expect([...off.slice(44, 48)]).toEqual([0, 0, 0, 0]);
    packFrame(off, base);
    expect([...off.slice(44, 48)]).toEqual([0, 0, 0, 0]);
  });

  const fogFrame = (cam: Vec, char: Vec | undefined, on: boolean | undefined, fog = true) => {
    const f = frame(cam);
    if (fog) f.env.fog = { color: new Float32Array([0.5, 0.5, 0.6]), near: NEAR, far: FAR };
    if (char) f.anchorChar = Float64Array.from(char);
    if (on !== undefined) f.fogFromCharacter = on;
    return f;
  };
  const originOf = (f: ReturnType<typeof frame>): number[] => {
    const r = rig();
    r.w.updateUniforms(f);
    const fb = lastFrameBlock(r.fake.log);
    expect(fb, 'the Frame block was uploaded').not.toBeNull();
    return [...fb!.slice(FRAME_OFFSET.fogOrigin, FRAME_OFFSET.fogOrigin + 4)];
  };

  it('Enhanced with an anchor: the character minus the camera (f64 subtraction), w = 1', () => {
    const cam: Vec = [5000.25, 36.1, 7200.75];
    expect(originOf(fogFrame(cam, CHAR, true))).toEqual([Math.fround(CHAR[0] - cam[0]), Math.fround(CHAR[1] - cam[1]), Math.fround(CHAR[2] - cam[2]), 1]);
  });

  it('Classic (the host leaves it off), a frame with no anchor (Map View, before login), a frame with no fog, and an anchor that is not near the camera (a frame mismatch, past ANCHOR_MISMATCH_MAX_M) all take the per-vertex path: w = 0, xyz = 0', () => {
    const cam: Vec = camAt(40, 10);
    expect(originOf(fogFrame(cam, CHAR, undefined)), 'Classic: never asked').toEqual([0, 0, 0, 0]);
    expect(originOf(fogFrame(cam, CHAR, false)), 'Classic: asked off').toEqual([0, 0, 0, 0]);
    expect(originOf(fogFrame(cam, undefined, true)), 'no anchor').toEqual([0, 0, 0, 0]);
    expect(originOf(fogFrame(cam, CHAR, true, false)), 'fog off').toEqual([0, 0, 0, 0]);
    expect(originOf(fogFrame([cam[0] - ANCHOR_MISMATCH_MAX_M - 1, cam[1], cam[2]], CHAR, true)), 'anchor past ANCHOR_MISMATCH_MAX_M').toEqual([0, 0, 0, 0]);
    expect(originOf(fogFrame(cam, CHAR, true))[3], 'positive control: the same frame with everything in place is per pixel').toBe(1);
  });

  it('the full-zoom boom pitched down through 75..88 degrees (the boom passes 64 m at about 81 degrees and ends near 100 m): the fog origin never jumps and stays within 64 m of the camera, still per pixel; the old hard switch jumped', () => {
    const { cams, offsets } = boomPitchWalk(CHAR);
    expect(Math.min(...offsets), 'the walk starts inside the bound').toBeLessThan(ANCHOR_REL_MAX_M - 10);
    expect(Math.max(...offsets), 'and ends beyond it, near the longest boom').toBeGreaterThan(95);
    const origins: Vec[] = [], oldOrigins: Vec[] = [];
    for (const cam of cams) {
      const o = originOf(fogFrame(cam, CHAR, true));
      expect(o[3], 'per pixel at every step of the walk (no fallback to the eye while the boom is a boom)').toBe(1);
      expect(Math.hypot(o[0], o[1], o[2]), 'the origin is never farther than 64 m from the camera (the margins assume it)').toBeLessThanOrEqual(ANCHOR_REL_MAX_M + 1e-3);
      origins.push(originPoint(cam, o) as Vec);
      oldOrigins.push(originPoint(cam, oldHardSwitchRel(CHAR, cam)) as Vec);
    }
    expect(worstJump(cams, origins), 'continuous: the origin moves no more than the camera\'s own step explains').toBeLessThan(1e-3);
    expect(worstJump(cams, oldOrigins), 'positive control: the old hard switch moved the origin tens of metres in one step').toBeGreaterThan(30);
  });

  it('in the clamp band (full zoom, pitched 83 degrees: a 82 m boom) turning moves nothing: the fog origin is identical at all 72 yaws, at the character\'s x and z; the proportional clamp swung it', () => {
    const cams = boomYawSweep(CHAR, { pitchDeg: 83 });
    expect(cams.length).toBe(72);
    const origins: V3[] = [], swung: V3[] = [];
    for (const cam of cams) {
      expect(Math.hypot(CHAR[0] - cam[0], CHAR[1] - cam[1], CHAR[2] - cam[2]), 'the boom is in the band').toBeGreaterThan(ANCHOR_REL_MAX_M + 10);
      const o = originOf(fogFrame(cam, CHAR, true));
      expect(o[3], 'per pixel').toBe(1);
      expect(Math.hypot(o[0], o[1], o[2]), 'the offset is 64 m long').toBeCloseTo(ANCHOR_REL_MAX_M, 3);
      origins.push(originPoint(cam, o));
      swung.push(originPoint(cam, proportionalClampRel(CHAR, cam)));
    }
    expect(spread(origins), 'the origin is the same point at every yaw').toBeLessThan(1e-3);
    expect(origins[0][0], 'at the character\'s x').toBeCloseTo(CHAR[0], 3);
    expect(origins[0][2], 'and z').toBeCloseTo(CHAR[2], 3);
    expect(spread(swung), 'positive control: the proportional clamp moved the origin metres with the yaw').toBeGreaterThan(1);
  });

  it('the character walks across a landblock line (the anchor block steps): the origin follows the character continuously, no step at the change', () => {
    const anchor = new BlockAnchor();
    const cam0: Vec = [191.5, 5, 400];
    const seen: number[] = [];
    let blocks = new Set<number>();
    for (let i = 0; i <= 300; i++) {
      const cx = 150 + i * 0.5; // 0.5 m a step through x = 192 and the 48 m hysteresis past it (the anchor block moves at 240)
      anchor.update(cx, 400, 5);
      blocks.add(anchor.block[0]);
      const cam: Vec = [cx - 8, 5 + 3, 400];
      seen.push(originOf(fogFrame(cam, [anchor.char[0], anchor.char[1], anchor.char[2]], true))[0]);
      // the camera follows 8 m behind: the origin x is constant, so the fog is anchored to the CHARACTER, not to the camera's own position
    }
    expect(blocks.size, 'the walk crossed an anchor-block change').toBeGreaterThan(1);
    expect(Math.max(...seen) - Math.min(...seen), 'the origin never jumped (the block-stepped anchor position would have)').toBeLessThan(1e-4);
    // with the camera following at 0.4 of the character's 0.5 m a step (it stays within a boom), the origin moves exactly as much as the gap opens: 0.1 m a step, through the block change too
    let prev: number | null = null, worst = 0;
    const a2 = new BlockAnchor();
    for (let i = 0; i <= 300; i++) {
      const cx = 150 + i * 0.5;
      a2.update(cx, 400, 5);
      const x = originOf(fogFrame([120 + i * 0.4, 8, 400], [a2.char[0], a2.char[1], a2.char[2]], true))[0];
      if (prev !== null) worst = Math.max(worst, Math.abs(Math.abs(x - prev) - 0.1));
      prev = x;
    }
    expect(worst, 'every step is the 0.1 m the gap opens by, with no step at the anchor-block change').toBeLessThan(1e-3);
  });
});

describe('writeAnchorRel (the shared anchor placement: fog, grass and water)', () => {
  const rel = (char: number[] | undefined, cam: number[]): { ok: boolean; v: number[] } => { const out = [9, 9, 9]; const ok = writeAnchorRel(char, cam, out, 0); return { ok, v: out }; };
  it('within 64 m: the character exactly; 64 to 128 m: the same direction, 64 m long, continuous across 64; past 128 m, absent or not a number: false and zeros', () => {
    expect(rel([30, 40, 0], [0, 0, 0])).toEqual({ ok: true, v: [30, 40, 0] });
    const inside = rel([ANCHOR_REL_MAX_M - 1e-6, 0, 0], [0, 0, 0]), outside = rel([ANCHOR_REL_MAX_M + 1e-6, 0, 0], [0, 0, 0]);
    expect(Math.abs(outside.v[0] - inside.v[0]), 'no step at 64 m').toBeLessThan(1e-4);
    const far = rel([0, 90, 120], [0, 0, 0]); // 150 m out
    expect(far.ok, 'past the mismatch bound').toBe(false);
    const mid = rel([0, 60, 80], [0, 0, 0]); // 100 m out
    expect(mid.ok).toBe(true);
    expect(Math.hypot(...mid.v), 'clamped to 64 m').toBeCloseTo(ANCHOR_REL_MAX_M, 9);
    expect([mid.v[0], mid.v[1] / 0.6, mid.v[2] / 0.8].map((x) => Math.round(x * 1e6) / 1e6), 'the character\'s direction').toEqual([0, ANCHOR_REL_MAX_M, ANCHOR_REL_MAX_M]);
    expect(rel([ANCHOR_MISMATCH_MAX_M, 0, 0], [0, 0, 0]).ok, 'at the mismatch bound it still counts').toBe(true);
    expect(rel([ANCHOR_MISMATCH_MAX_M + 0.01, 0, 0], [0, 0, 0])).toEqual({ ok: false, v: [0, 0, 0] });
    for (const sy of [-1, 1]) { // the band, a boom-like offset (horizontal 10 m): dx and dz stay exact, only the height is pulled in to make it 64 m long
      const b = rel([6, sy * 90, 8], [0, 0, 0]);
      expect(b.ok).toBe(true);
      expect([b.v[0], b.v[2]], 'horizontal offset exact').toEqual([6, 8]);
      expect(b.v[1], 'height pulled in, same side').toBeCloseTo(sy * Math.sqrt(ANCHOR_REL_MAX_M ** 2 - 100), 9);
      expect(Math.hypot(...b.v)).toBeCloseTo(ANCHOR_REL_MAX_M, 9);
      const just = Math.sqrt(ANCHOR_REL_MAX_M ** 2 - 100);
      expect(Math.abs(rel([6, sy * (just + 1e-6), 8], [0, 0, 0]).v[1] - rel([6, sy * (just - 1e-6), 8], [0, 0, 0]).v[1]), 'continuous across 64 m').toBeLessThan(1e-4);
    }
    expect(rel(undefined, [0, 0, 0])).toEqual({ ok: false, v: [0, 0, 0] });
    expect(rel([NaN, 0, 0], [0, 0, 0])).toEqual({ ok: false, v: [0, 0, 0] });
  });
});

/**
 * What the vertex stage leaves in `v_fogRel` must be the vector `vertexFog` measures (a block-local position, or any other vector, would fog every pixel from the wrong point) and the range scale
 * the per-vertex factor used: 1.0 everywhere, except the particle's fast-fog branch (`length * 4.0`: 4.0) and its no-fog branch (`vec2(0.0, w)`: 0.0, so the per-pixel factor stays 0 too).
 * Returns the scales seen, in source order.
 */
function fogRelScales(name: string, vertex: string): string[] {
  const all = vertex.match(/v_fogRel = vec4\(/g)?.length ?? 0;
  const pairs = [...vertex.matchAll(/v_fog = (?:vertexFog\(length\((\w+)\)( \* 4\.0)?, gl_Position\.w\)|vec2\(0\.0, gl_Position\.w\)); v_fogRel = vec4\((\w+), ([\d.]+)\);/g)];
  expect(all, `${name}: at least one v_fogRel write`).toBeGreaterThan(0);
  expect(pairs.length, `${name}: every v_fogRel write sits directly after its v_fog write in the shape this test knows`).toBe(all);
  return pairs.map((m) => {
    const [, measured, fast, vec, scale] = m;
    if (measured !== undefined) {
      expect(vec, `${name}: v_fogRel carries the vector vertexFog measures (${measured})`).toBe(measured);
      expect(scale, `${name}: the scale is the range multiplier the vertex factor used`).toBe(fast ? '4.0' : '1.0');
    } else expect(scale, `${name}: the no-fog branch carries scale 0`).toBe('0.0');
    return scale;
  });
}

describe('every fogged program switches together (the shipped program text)', () => {
  const sets = [{ partsPerRow: 256, surfacesPerRow: 512 }, { partsPerRow: 256, surfacesPerRow: 512, multiDraw: true }, { partsPerRow: 256, surfacesPerRow: 512, water: true }, { partsPerRow: 256, surfacesPerRow: 512, water: true, waterLevel2: true }, { partsPerRow: 256, surfacesPerRow: 512, sway: true }];
  const names = new Set<string>();
  for (const s of sets) for (const p of programSources(s)) names.add(p.name);

  it('the programs that fog from the eye\'s vertex factor all pass it through fragFog: land, mesh, cell, particle, grass and the styled grass (plain and variant builds)', () => {
    const fogged = ['land', 'mesh', 'cell', 'particle'];
    let seen = 0;
    for (const s of sets) {
      for (const p of programSources(s)) {
        const frag = p.fragment, vert = p.vertex;
        if (!/\bv_fog\b/.test(frag)) continue; // the sky dome, the horizon ring and the rest read no vertex factor (see the next test)
        seen++;
        // every use of the vertex factor in the fragment is the declaration or the argument of fragFog: no program takes the per-vertex factor around it
        const rest = frag.replace(/fragFog\(v_fog, v_fogRel\)/g, '').replace(/in vec2 v_fog;/g, '');
        if (p.name === 'sky') { expect(rest, 'the sky dome keeps its own per-vertex fog').toMatch(/\bv_fog\b/); continue; }
        expect(rest, `${p.name}: no use of v_fog outside fragFog`).not.toMatch(/\bv_fog\b/);
        expect(vert, `${p.name}: the vertex stage fills v_fogRel`).toMatch(/v_fogRel = vec4\(/);
        const scales = fogRelScales(p.name, vert);
        if (p.name === 'particle') expect(scales, 'particle: fog, no fog, fast fog').toEqual(['1.0', '0.0', '4.0']);
        else expect(scales, `${p.name}: range scale 1`).toEqual(['1.0']);
        expect(frag, `${p.name}: declares the varying`).toContain('in vec4 v_fogRel;');
        if (fogged.includes(p.name)) expect(frag, `${p.name} calls fragFog`).toContain('fragFog(v_fog, v_fogRel)');
      }
    }
    expect(seen, 'the loop looked at programs').toBeGreaterThan(10);
    for (const n of fogged) expect(names.has(n), n).toBe(true);
  });

  it('the grass programs are among them (the passive grass fogs with the ground): all four styles, with and without the shadow receiver', () => {
    for (const receive of [false, true]) {
      const progs = grassProgramSources(GRASS_ALL_PROGRAMS, receive);
      expect(progs.length, 'the grass program list').toBeGreaterThanOrEqual(4);
      for (const p of progs) {
        expect(p.fragment, p.name).toContain('fragFog(v_fog, v_fogRel)');
        expect(fogRelScales(p.name, p.vertex), `${p.name}: range scale 1`).toEqual(['1.0']);
        expect(p.fragment.replace(/fragFog\(v_fog, v_fogRel\)/g, '').replace(/in vec2 v_fog;/g, ''), `${p.name}: no use of v_fog outside fragFog`).not.toMatch(/\bv_fog\b/);
        expect(p.vertex, p.name).toMatch(/v_fog = vertexFog\(length\(pos\), gl_Position\.w\); v_fogRel = vec4\(pos, 1\.0\);/);
      }
    }
  });

  it('the horizon ring measures its per-fragment range from the character (origin xyz scaled by w, so w = 0 subtracts exactly 0) and the sky dome is deliberately left on the eye', () => {
    const horizon = programSources(sets[0]).find((p) => p.name === 'horizon')!;
    expect(horizon.fragment).toContain('float d = length( v_rel - u_fogOrigin.xyz * u_fogOrigin.w );');
    expect(horizon.fragment, 'the haze colour still reads the view ray from the camera').toContain('hazeFog( v_rel )');
    const sky = programSources(sets[0]).find((p) => p.name === 'sky')!;
    expect(sky.vertex, 'the sky dome is at infinity: it has no character distance').not.toContain('v_fogRel');
    expect(sky.fragment).not.toContain('fragFog');
  });

  it('the particle program: three modes, only the fogging ones carry a range scale, the no-fog mode carries 0', () => {
    const part = programSources(sets[0]).find((p) => p.name === 'particle')!.vertex;
    expect(part).toContain('v_fogRel = vec4(rel, 1.0);');
    expect(part).toContain('v_fogRel = vec4(rel, 0.0);');
    expect(part).toContain('v_fogRel = vec4(rel, 4.0);');
  });
});
