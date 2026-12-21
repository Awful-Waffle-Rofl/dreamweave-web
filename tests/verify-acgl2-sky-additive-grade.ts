/**
 * An additive sky quad must not show its square under the vivid grade (the Moon B halo, the sun: an additive surface whose texture is black at the corners but opaque).
 *
 * The cause, measured: the inline grade grades each fragment BEFORE blending. The vivid grade's shadow lift turns a black fragment into a small positive colour (`acGradeVivid(0)`, about 6 of 255
 * at the default Vivid preset), the halo quad's fragments there have alpha 1, and the sky's additive blend (SRC_ALPHA, ONE) adds that grey over the whole quad: a faintly lighter square, rotated
 * with the quad, larger than the disc. The plain grade keeps black black (0 stays 0 under its maths), which is why this appeared with the W1 `vividGrade` effect (High) and was not the old
 * halo-edge-fade bug (BUG.moon-halo-square: the texture's border is not black, decided per surface, still pinned in verify-acgl2-sky-pass.ts).
 *
 * Pinned here, by running the shipped GLSL text:
 *   1. `acGradeAdditive` with the flag set returns exactly black for a black fragment, at every preset and every picture position (the lift cannot reach it), and `grade(c) - grade(0)` for a lit one;
 *   2. CONTROL: with the flag clear the same black fragment comes out lifted (so (1) is not vacuous: it is the flag that removes the box);
 *   3. the generated vivid twin of the sky program routes through it with the surface's own additive bit, and no other program's twin changed.
 */
import { describe, expect, it } from 'vitest';
import { GLSL_GRADE_ADDITIVE, GLSL_GRADE_SELECT, GLSL_GRADE_VIVID, GLSL_GRADE_CORE } from '../packages/acgl2/src/shaders/gradeMath.js';
import { gradeTwinFragment, gradeTwinVivid } from '../packages/acgl2/src/shaders/gradeInline.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { GRADE_PRESETS, GRADE_PRESET_ORDER } from '../packages/world-geom/src/records/grade.js';
import { glslFunction } from './_harness/glslEval.ts';

type V3 = [number, number, number];
const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));
const smooth = (a: number, b: number, x: number): number => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const shoulder1 = (x: number): number => (x <= 0.75 ? x : 0.75 + 0.25 * (1 - Math.exp(-(x - 0.75) / 0.25)));
const shoulder = (x: readonly number[], w: number): number[] => {
  const xs = x.map((v) => Math.min(v, 6e4));
  const m = Math.max(xs[0], xs[1], xs[2]);
  const hue = m <= 0.75 ? xs : xs.map((v) => v * (shoulder1(m) / m));
  return hue.map((h, i) => h + (Math.min(xs[i], 1) - h) * w);
};

const vivid = glslFunction(GLSL_GRADE_VIVID, { fns: { shoulder: (x, w) => shoulder(x as number[], w as number) } });
const select = glslFunction(GLSL_GRADE_SELECT, {
  fns: { acGradeVivid: (c, fc, size, pa, pb) => vivid(c, fc, size, pa, pb), acGradeCore: () => { throw new Error('the plain grade is not under test'); } },
});
const additive = glslFunction(GLSL_GRADE_ADDITIVE, { fns: { acGradeSelect: (c, fc, size, ga, gb, es) => select(c, fc, size, ga, gb, es) } });

const SIZE: [number, number] = [640, 400];
/** Picture positions: centre, the corners, an edge. */
const SPOTS: Array<[number, number]> = [[320, 200], [0.5, 0.5], [639.5, 0.5], [0.5, 399.5], [639.5, 399.5], [320, 5]];
const flags = (p: readonly number[]): { ga: number[]; gb: number[] } => ({ ga: [p[0], p[1], p[2], 1], gb: [p[3], p[4], p[5], 0] });
const ES: [number, number] = [1.0, 1.15];

describe('an additive fragment keeps black black under the vivid grade', () => {
  for (const name of GRADE_PRESET_ORDER) {
    const { ga, gb } = flags(GRADE_PRESETS[name]);
    it(`${name}: a black fragment adds exactly nothing, at every picture position`, () => {
      for (const fc of SPOTS) expect(additive([0, 0, 0], fc, SIZE, ga, gb, ES, 1), `${name} ${fc}`).toEqual([0, 0, 0]);
    });
    it(`${name}, CONTROL: the same black fragment without the flag IS lifted (the grey that made the box)`, () => {
      const lifted = additive([0, 0, 0], [320, 200], SIZE, ga, gb, ES, 0) as number[];
      for (const c of lifted) expect(c).toBeGreaterThan(0.012); // more than 3 of 255 on every channel
      // and it is the plain acGradeSelect result, the flag clear changes nothing
      expect(lifted).toEqual(select([0, 0, 0], [320, 200], SIZE, ga, gb, ES));
    });
    it(`${name}: a lit fragment adds the grade ABOVE black, grade(c) - grade(0), and is never negative`, () => {
      for (const c of [[0.05, 0.04, 0.08], [0.4, 0.35, 0.2], [0.9, 0.85, 0.6], [1.0, 1.0, 1.0]] as V3[]) {
        for (const fc of SPOTS) {
          const g = select(c, fc, SIZE, ga, gb, ES) as number[], g0 = select([0, 0, 0], fc, SIZE, ga, gb, ES) as number[];
          const got = additive(c, fc, SIZE, ga, gb, ES, 1) as number[];
          got.forEach((v, i) => { expect(v).toBeCloseTo(Math.max(g[i] - g0[i], 0), 6); expect(v).toBeGreaterThanOrEqual(0); });
        }
      }
    });
  }
  it('a moon-halo-like fragment (the faded border: colour 0, then a dim ring) draws nothing at its corner and keeps its ring', () => {
    const { ga, gb } = flags(GRADE_PRESETS.vivid);
    const corner = additive([0, 0, 0], [100, 80], SIZE, ga, gb, ES, 1) as number[];
    const ring = additive([0.06, 0.05, 0.03], [100, 80], SIZE, ga, gb, ES, 1) as number[];
    expect(corner).toEqual([0, 0, 0]);
    expect(Math.max(...ring)).toBeGreaterThan(0.03); // the dim ring still draws, brighter than the corner
  });
});

describe('the generated vivid twins', () => {
  const sources = programSources({ partsPerRow: 256, surfacesPerRow: 512 });
  const sky = sources.find((x) => x.name === 'sky')!;
  const land = sources.find((x) => x.name === 'land')!;
  it('the sky twin grades its fragment through acGradeAdditive with the surface\'s own additive bit', () => {
    const t = gradeTwinVivid(sky).fragment;
    expect(t).toContain(GLSL_GRADE_ADDITIVE);
    expect(t).toMatch(/o_color\.rgb = acGradeAdditive\( o_color\.rgb, gl_FragCoord\.xy, u_detailTiling\.zw, u_gradeA, u_gradeB, vec2\( 1\.0, 1\.15 \), mod\( texelFetch\( u_surfaces, surfaceTexel\( v_slot \) \+ ivec2\( 1, 0 \), 0 \)\.w, 2\.0 \) >= 1\.0 \? 1\.0 : 0\.0 \);/);
    // the flag it reads is the one the sky fragment itself reads for an additive DAT surface
    expect(sky.fragment).toContain('bool additive = mod(s1.w, 2.0) >= 1.0;');
  });
  it('every other vivid twin is what it was (acGradeSelect directly, no additive helper), the plain sky twin has none either', () => {
    for (const s of sources) {
      if (s.name === 'sky') continue;
      let t: string;
      try { t = gradeTwinVivid(s).fragment; } catch { continue; } // a program with no twin
      expect(t, s.name).not.toContain('acGradeAdditive');
    }
    expect(gradeTwinVivid(land).fragment).toContain('o_color.rgb = acGradeSelect( o_color.rgb, gl_FragCoord.xy, u_detailTiling.zw, u_gradeA, u_gradeB, vec2( 1.0, 1.15 ) );');
    expect(gradeTwinFragment(sky.fragment)).not.toContain('acGradeAdditive'); // the plain grade needs none: 0 stays 0 under it
    expect(GLSL_GRADE_CORE).not.toContain('acGradeAdditive');
  });
});
