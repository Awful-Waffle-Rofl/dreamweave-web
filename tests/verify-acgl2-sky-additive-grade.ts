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
 *   3. the rule over every graded program (not a name list): a vivid twin grades additively exactly when its program reads the surface's additive bit, takes the flag from the line the program
 *      already writes (no copied slot expression), and refuses a program it cannot vouch for;
 *   4. the draw's own blend (`u_gradeAdd`, set by SkyPass where the pipeline is additive) is pinned in verify-acgl2-sky-pass.ts, and the pixels on a real driver in tools/lib/acgl2-smoke-page.ts.
 */
import { describe, expect, it } from 'vitest';
import { GLSL_GRADE_ADDITIVE, GLSL_GRADE_SELECT, GLSL_GRADE_VIVID } from '../packages/acgl2/src/shaders/gradeMath.js';
import { ADDITIVE_LINE, gradeTwinFragment, gradeTwinVivid, hasGradeTwin } from '../packages/acgl2/src/shaders/gradeInline.js';
import { programSources, multiProgramSources, fadeProgramSources, swayProgramSources, waterProgramSources, waterLevel2ProgramSources, grassProgramSources, GRASS_ALL_PROGRAMS } from '../packages/acgl2/src/shaders/index.js';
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

describe('the vivid twin of every program keeps black black wherever the program blends additively', () => {
  const PARAMS = { partsPerRow: 256, surfacesPerRow: 512, multiDraw: false } as never;
  const all = [
    ...programSources(PARAMS), ...multiProgramSources(PARAMS), ...fadeProgramSources(PARAMS, true, true),
    ...swayProgramSources(PARAMS, { single: true, multi: true, fadeSingle: true, fadeMulti: true }), ...waterProgramSources(PARAMS), ...waterLevel2ProgramSources(PARAMS),
  ].filter((x) => hasGradeTwin(x.name));
  const byName = (n: string) => all.find((x) => x.name === n)!;
  const additiveOf = (src: { fragment: string }): boolean => src.fragment.includes(ADDITIVE_LINE);
  const carries = (twin: string): boolean => twin.includes('acGradeAdditive( o_color.rgb');
  const count = (text: string, tok: string): number => text.split(tok).length - 1;

  it('every graded program has a vivid twin that builds (a program the twin cannot vouch for throws, and ProgramSet then records a twin failure)', () => {
    expect(all.length).toBeGreaterThanOrEqual(20);
    for (const src of all) expect(() => gradeTwinVivid(src), src.name).not.toThrow();
  });
  it('the rule: a twin grades additively exactly when its program reads the surface\'s additive bit, and the families that blend additively all do', () => {
    for (const src of all) expect(carries(gradeTwinVivid(src).fragment), src.name).toBe(additiveOf(src));
    for (const n of ['sky', 'particle', 'mesh', 'meshMulti', 'meshFade', 'meshMultiFade', 'meshSway', 'meshFadeSway', 'cell', 'cellMulti', 'cellFade', 'cellMultiFade']) {
      if (all.some((x) => x.name === n)) expect(carries(gradeTwinVivid(byName(n)).fragment), n).toBe(true);
    }
    for (const n of ['land', 'horizon', 'skygrad', 'veil']) if (all.some((x) => x.name === n)) expect(carries(gradeTwinVivid(byName(n)).fragment), n).toBe(false);
  });
  it('the grass programs (their own ProgramSet, no `bool additive` line) build a vivid twin that carries no additive grade flag', () => {
    const grass = grassProgramSources(GRASS_ALL_PROGRAMS);
    expect(grass.map((g) => g.name)).toEqual([...GRASS_ALL_PROGRAMS]);
    for (const src of grass) {
      expect(src.fragment, `${src.name} source`).not.toContain(ADDITIVE_LINE);
      expect(additiveOf(src), src.name).toBe(false);
      expect(() => gradeTwinVivid(src), src.name).not.toThrow();
      const t = gradeTwinVivid(src).fragment;
      expect(t, `${src.name} twin`).not.toContain('g_acAdd');
      expect(carries(t), src.name).toBe(false); // the rule above, applied to the grass: no additive bit read, so no additive grade
    }
  });
  it('the flag is taken from the line the program already writes: a twin fetches no more surface data than its program (a fade variant\'s slot expression is never copied), and the plain twin is untouched', () => {
    for (const src of all) {
      const t = gradeTwinVivid(src).fragment;
      expect(count(t, 'texelFetch'), src.name).toBe(count(src.fragment, 'texelFetch'));
      expect(count(t, 'g_acAdd = max( additive ? 1.0 : 0.0, u_gradeAdd );'), src.name).toBe(additiveOf(src) ? 1 : 0); // captured once, from the program's own flag, OR'd with the draw's blend
      expect(gradeTwinFragment(src.fragment), src.name).not.toContain('g_acAdd');
    }
    expect(all.some((x) => /v_slot & 16777215/.test(x.fragment) || /v_slot & 16777215/.test(x.vertex)), 'the fade variants exist in this list').toBe(true);
  });
  it('a program with the additive line twice, or a differently written `bool additive`, is refused rather than graded wrongly', () => {
    const sky = byName('sky');
    expect(() => gradeTwinVivid({ ...sky, fragment: sky.fragment.replace(ADDITIVE_LINE, `${ADDITIVE_LINE}\n  ${ADDITIVE_LINE}`) })).toThrow(/needs exactly one/);
    expect(() => gradeTwinVivid({ ...sky, fragment: sky.fragment.replace(ADDITIVE_LINE, 'bool additive = (s1.w > 0.5);') })).toThrow(/needs exactly one/);
    expect(() => gradeTwinVivid({ ...sky, fragment: sky.fragment.replace(ADDITIVE_LINE, '') })).not.toThrow(); // no flag at all: the program blends nothing additively
  });
});
