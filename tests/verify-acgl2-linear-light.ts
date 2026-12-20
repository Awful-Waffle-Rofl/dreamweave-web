/**
 * U1 - Ultra's linear light (effect key `linearLight`): the colour path, the texture format, the post chain, the host.
 *
 * What is pinned, link by link, so a link that goes missing fails here and not only in a screenshot:
 *   1. the conversion math (JS mirror, shaders/linearLightMirror.ts): decode/encode round-trip, the CALIBRATION (a lit surface lands on the display value High gives it, at every light level, with
 *      the sRGB toe the only residual), light above the retail ceiling survives, fog and the detail modulate, additive blends;
 *   2. the program rewrite (shaders/linearLight.ts) executed on the real generated sources: every lit program takes the linear path and none keeps the gamma one, the raw-colour programs gain the decode,
 *      the marker always encodes, a program with no colour path throws instead of shipping half linear;
 *   3. the texture arrays: `setFilterSpace` re-creates the storage in the other format, rebuilds every chain in linear light, and back; the 0/255 checker's mip is the justification for linear mips;
 *   4. the post chain and the grade stage: the linear program, the float-target requirement, the logged-once fallback, the encode-only case, nothing allocated when the effect is off;
 *   5. the real frame path (`drawAcgl2Frame`): linear frames clear to the decoded fog colour, write linear, lift the ceiling; frames without a float target keep the gamma path; and `Acgl2.setLinearLight`
 *      swaps the program family and the arrays on the real instance and back.
 * The GLSL itself is compiled and read back on a real GL by `tools/acgl2-gl-smoke.ts` (the "linear light" block).
 */
import { describe, expect, it } from 'vitest';
import { GLSL_COLOR_PATH, GLSL_DETAIL_FRAGMENT } from '../packages/acgl2/src/shaders/common.ts';
import {
  GLSL_COLOR_PATH_LINEAR, GLSL_DETAIL_FRAGMENT_LINEAR, LINEAR_LIGHT_CEILING, linearDecodeTail, linearLitFragment, linearizeProgram, markerAlwaysEncode,
} from '../packages/acgl2/src/shaders/linearLight.ts';
import { linearDetailColor, linearLitColor, linearToSrgb, srgbToLinear } from '../packages/acgl2/src/shaders/linearLightMirror.ts';
import { retailDetailColor } from '../packages/acgl2/src/shaders/detailMirror.ts';
import { GRADE_FRAGMENT, GRADE_LINEAR_FRAGMENT, GRADE_LINEAR_SOURCE_RAMP } from '../packages/acgl2/src/shaders/grade.ts';
import { GLSL_GRADE_CORE, GRADE_SOURCE_RAMP } from '../packages/acgl2/src/shaders/gradeMath.ts';
import { fadeProgramSources, grassProgramSources, multiProgramSources, programSources, swayProgramSources } from '../packages/acgl2/src/shaders/index.ts';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.ts';
import { TextureArrays, buildMipChain } from '../packages/acgl2/src/gl/TextureArrays.ts';
import { GRADE_STAGE_ID, createGradeStage } from '../packages/acgl2/src/post/GradeStage.ts';
import { Acgl2, PostChain } from '../packages/acgl2/src/index.ts';
import { GRADE_HDR_CEILING, GRADE_LINEAR_CEILING, createGradeRecord, gradeRecord } from '../packages/world-geom/src/records/grade.ts';
import { GradeHost, installGrade } from '../packages/renderer/src/dreamweave/acgl2/gradeHost.ts';
import { gradeChosen } from '../packages/renderer/src/dreamweave/acgl2/gradeState.ts';
import { drawAcgl2Frame, linearToSrgb as hostLinearToSrgb, srgbToLinear as hostSrgbToLinear, type Acgl2FrameApi } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, describeAlloc } from './_harness/allocProbe.ts';

const P = { partsPerRow: 64, surfacesPerRow: 128 };
const near = (a: number, b: number, tol: number): boolean => Math.abs(a - b) <= tol;

describe('the conversion math (mirror)', () => {
  it('encode and decode are inverses over 0..8 (the range linear light reaches)', () => {
    for (let i = 0; i <= 800; i++) {
      const v = i / 100;
      expect(near(linearToSrgb(srgbToLinear(v)), v, 1e-9), `v=${v}`).toBe(true);
    }
  });
  it('the host\'s clear-colour decode is the shader\'s decode, and the encode is the one three.js applies (0.41666 exponent aside)', () => {
    for (const v of [0, 0.02, 0.04045, 0.1, 0.5, 0.9, 1]) {
      expect(hostSrgbToLinear(v)).toBeCloseTo(srgbToLinear(v), 12);
      expect(hostLinearToSrgb(srgbToLinear(v))).toBeCloseTo(v, 3);
    }
  });
  it('known values: mid grey 0.5 decodes to 0.2140, 1.0 to 1.0, and a value above 1 continues the same power law', () => {
    expect(srgbToLinear(0.5)).toBeCloseTo(0.21404, 5);
    expect(srgbToLinear(1)).toBeCloseTo(1, 12);
    expect(srgbToLinear(1.3)).toBeCloseTo(Math.pow((1.3 + 0.055) / 1.055, 2.4), 12);
    expect(srgbToLinear(1.3)).toBeGreaterThan(1.8);
  });

  describe('calibration: a straight swap of colour space (a lit surface lands on the display value High gives it)', () => {
    const highPixel = (texelG: number, lightG: number): number => Math.min(texelG * Math.min(lightG, 1.3), 1); // the gamma path: texel * clamp(light, 0, 1.3), displayed as is
    it('over the lit range (display product 0.2 and up, light up to 1) a lit surface lands within 4 of 255 levels of the High pixel; light 1.0 (a noon sun over a clamped sum) is exact', () => {
      const fog = [0, 0, 0] as const;
      let worst = 0;
      for (let texelG = 0.2; texelG <= 1.0001; texelG += 0.1) {
        for (let l = 0.2; l <= 1.0001; l += 0.05) {
          if (texelG * l < 0.2) continue;
          const lin = linearLitColor([srgbToLinear(texelG), 0, 0], [l, 0, 0], 0, 0, fog, false, LINEAR_LIGHT_CEILING, true);
          worst = Math.max(worst, Math.abs(lin[0] - highPixel(texelG, l)) * 255);
          if (l > 0.999) expect(lin[0], `texel ${texelG}`).toBeCloseTo(highPixel(texelG, 1), 9);
        }
      }
      expect(worst).toBeLessThan(4);
    });
    it('the dark end is the one honest difference: the sRGB toe and the offset in the curve (it is not a pure power law) make a dark lit surface darker than High, never brighter', () => {
      const fog = [0, 0, 0] as const;
      for (const [t, l, highLevels, ultraLevels] of [[0.2, 0.5, 25.5, 20.2], [0.1, 0.5, 12.8, 7.1], [0.2, 0.2, 10.2, 3.6]] as const) {
        const lin = linearLitColor([srgbToLinear(t), 0, 0], [l, 0, 0], 0, 0, fog, false, LINEAR_LIGHT_CEILING, true)[0] * 255;
        expect(lin, `${t} x ${l}`).toBeCloseTo(ultraLevels, 0);
        expect(lin).toBeLessThan(highLevels);
      }
    });
    it('the noon-sun case: mid grey (0.5) lit to a display light of 1.0 comes out 0.5 on the display, as under High', () => {
      const [r] = linearLitColor([srgbToLinear(0.5), 0, 0], [1, 0, 0], 0, 0, [0, 0, 0], false, LINEAR_LIGHT_CEILING, true);
      expect(r).toBeCloseTo(0.5, 6);
    });
    it('a light sum above the retail ceiling survives (High clamps it at 1.3, Ultra does not): 1.5 over a mid-grey texel reads above the High cap, and the 8.0 guard clamps a runaway', () => {
      const t = srgbToLinear(0.5);
      const hi = linearLitColor([t, 0, 0], [1.5, 0, 0], 0, 0, [0, 0, 0], false, LINEAR_LIGHT_CEILING, true)[0];
      expect(hi).toBeGreaterThan(0.7); // about 0.5 * 1.5 (0.763: the curve is not a pure power law), preserved; High's cap gives 0.5 * 1.3 = 0.65
      expect(hi).toBeLessThan(0.8);
      const capped = linearLitColor([t, 0, 0], [20, 0, 0], 0, 0, [0, 0, 0], false, LINEAR_LIGHT_CEILING, false)[0];
      expect(capped).toBeCloseTo(t * srgbToLinear(LINEAR_LIGHT_CEILING), 12);
      // the linear target keeps values above 1 (the float target): no clamp at 1.0 anywhere in the path
      const above = linearLitColor([1, 0, 0], [1.3, 0, 0], 0, 0, [0, 0, 0], false, LINEAR_LIGHT_CEILING, false)[0];
      expect(above).toBeGreaterThan(1.8);
    });
    it('emissive keeps the retail clamp at 1.0 (a lamp does not leave the display range through the light sum)', () => {
      const r = linearLitColor([1, 0, 0], [0.8, 0, 0], 0.9, 0, [0, 0, 0], false, LINEAR_LIGHT_CEILING, true)[0];
      expect(r).toBeCloseTo(1, 12);
    });
    it('fog is mixed in linear light: fog 0.5 toward a display fog colour lands between the decoded endpoints', () => {
      const fogG: [number, number, number] = [0.6, 0.6, 0.6];
      const out = linearLitColor([srgbToLinear(0.2), 0, 0], [1, 0, 0], 0, 0.5, fogG, false, LINEAR_LIGHT_CEILING, false)[0];
      expect(out).toBeCloseTo(0.5 * srgbToLinear(0.2) + 0.5 * srgbToLinear(0.6), 12);
      expect(linearLitColor([srgbToLinear(0.2), 0, 0], [1, 0, 0], 0, 0, fogG, false, LINEAR_LIGHT_CEILING, false)[0]).toBeCloseTo(srgbToLinear(0.2), 12); // no fog: untouched
      expect(linearLitColor([srgbToLinear(0.2), 0, 0], [1, 0, 0], 0, 1, fogG, false, LINEAR_LIGHT_CEILING, true)[0]).toBeCloseTo(0.6, 6); // full fog displays as the fog colour
    });
    it('an additive draw is not fogged', () => {
      const a = linearLitColor([0.3, 0, 0], [1, 0, 0], 0, 0.8, [1, 1, 1], true, LINEAR_LIGHT_CEILING, false)[0];
      expect(a).toBeCloseTo(0.3 * srgbToLinear(1), 12);
    });
    it('the retail detail modulate keeps its depth: the display result equals the gamma path\'s (the factor is formed in the display domain), where decoding the detail texel first would not', () => {
      const texelG: [number, number, number] = [0.5, 0.5, 0.5], lightG: [number, number, number] = [1, 1, 1], d: [number, number, number, number] = [0.5, 0.5, 0.5, 0.5];
      const gammaRef = retailDetailColor(texelG, lightG, 0, 0, [0, 0, 0], d, 0, 0);
      const lin = linearDetailColor([srgbToLinear(0.5), srgbToLinear(0.5), srgbToLinear(0.5)], lightG, 0, 0, [0, 0, 0], d, 0, 0, LINEAR_LIGHT_CEILING, true);
      for (let i = 0; i < 3; i++) expect(lin[i]).toBeCloseTo(gammaRef[i], 6);
      // the naive version (decode the detail texel, multiply linearly) is darker than retail: the character change this design avoids
      const naive = srgbToLinear(0.5) * (srgbToLinear(0.5 * 1) + (1 - 0.5));
      expect(linearToSrgb(naive)).toBeLessThan(gammaRef[0] - 0.02);
    });
    it('the detail pass with the alpha test failing keeps the base colour (the pass skips)', () => {
      const lin = linearDetailColor([srgbToLinear(0.4), 0, 0], [1, 0, 0], 0, 0, [0, 0, 0], [0.9, 0.9, 0.9, 0.1], 0.5, 1, LINEAR_LIGHT_CEILING, true);
      expect(lin[0]).toBeCloseTo(0.4, 6);
    });
  });
});

describe('the program rewrite, executed on the real generated sources', () => {
  const base = programSources(P);
  const ultra = programSources({ ...P, linearLight: true });
  const frag = (list: typeof base, n: string): string => list.find((s) => s.name === n)!.fragment;
  it('every lit program takes the linear colour path and none keeps the gamma one', () => {
    for (const n of ['land', 'mesh', 'cell', 'particle']) {
      expect(frag(base, n), n).toContain(GLSL_COLOR_PATH);
      expect(frag(ultra, n), n).not.toContain(GLSL_COLOR_PATH);
      expect(frag(ultra, n), n).toContain(GLSL_COLOR_PATH_LINEAR);
    }
    expect(frag(base, 'mesh')).toContain(GLSL_DETAIL_FRAGMENT);
    expect(frag(ultra, 'mesh')).toContain(GLSL_DETAIL_FRAGMENT_LINEAR);
    expect(frag(ultra, 'mesh')).not.toContain(GLSL_DETAIL_FRAGMENT);
    expect(frag(ultra, 'cell')).toContain(GLSL_DETAIL_FRAGMENT_LINEAR);
  });
  it('the multi, fade and sway variants of the lit programs are all rewritten too', () => {
    const lists = [multiProgramSources({ ...P, linearLight: true }), fadeProgramSources({ ...P, linearLight: true }, true, true), swayProgramSources({ ...P, linearLight: true }, { single: true, multi: true, fadeSingle: true, fadeMulti: true })];
    let n = 0;
    for (const list of lists) for (const s of list) { if (!s.fragment.includes('retailColor')) continue; n++; expect(s.fragment, s.name).not.toContain(GLSL_COLOR_PATH); expect(s.fragment, s.name).toContain(GLSL_COLOR_PATH_LINEAR); }
    expect(n).toBeGreaterThanOrEqual(10);
  });
  it('with multiDraw on (a browser with WEBGL_multi_draw and ?acgl2exec=multidraw) each program is rewritten exactly once: the gl_DrawID variants are in the base list, linear, and the build does not throw', () => {
    const md = programSources({ ...P, multiDraw: true, linearLight: true });
    const mdBase = programSources({ ...P, multiDraw: true });
    expect(md.map((s) => s.name)).toEqual(mdBase.map((s) => s.name));
    for (const n of ['meshMulti', 'cellMulti']) {
      const f = md.find((s) => s.name === n)!.fragment;
      expect(f, n).toContain(GLSL_COLOR_PATH_LINEAR);
      expect(f, n).not.toContain(GLSL_COLOR_PATH);
      expect(f.split(GLSL_COLOR_PATH_LINEAR).length - 1, `${n} holds the linear path once`).toBe(1);
    }
    // the lazy path (setExecutorOptions turning multidraw on later) builds the same text
    const lazy = multiProgramSources({ ...P, linearLight: true });
    for (const s of lazy) expect(md.find((m) => m.name === s.name)!.fragment, s.name).toBe(s.fragment);
    // and it is still the pre-U1 text without linear light
    expect(programSources({ ...P, multiDraw: true }).find((s) => s.name === 'meshMulti')!.fragment).toBe(multiProgramSources(P).find((s) => s.name === 'meshMulti')!.fragment);
  });
  it('the grass programs take the linear colour path too, with the display-space tint decoded first (so their fog mixes in linear like the ground under them)', () => {
    const src = grassProgramSources(['grass', 'grassBlade', 'grassCard', 'grassShell']);
    expect(src.map((x) => x.name)).toEqual(['grass', 'grassBlade', 'grassCard', 'grassShell']);
    for (const g of src) {
      expect(g.fragment, g.name).toContain(GLSL_COLOR_PATH); // the control: the unrewritten text is the gamma one
      const lin = linearizeProgram(g).fragment;
      expect(lin, g.name).toContain(GLSL_COLOR_PATH_LINEAR);
      expect(lin, g.name).not.toContain(GLSL_COLOR_PATH);
      expect(lin, g.name).toMatch(/retailColorCeil\(acSRGBToLinear\((v_col|col)\),/);
      expect(lin, g.name).not.toMatch(/retailColorCeil\((v_col|col),/);
      expect(linearizeProgram(g).vertex, g.name).toBe(g.vertex);
    }
    expect(() => linearizeProgram({ name: 'grass', vertex: '', fragment: GLSL_COLOR_PATH + 'void main() {}' })).toThrow(/no retailColorCeil/);
  });
  it('the raw-colour programs gain the decode: the sky gradient and both veils', () => {
    for (const n of ['skygrad', 'veil', 'veilstars']) {
      expect(frag(ultra, n), n).toContain('acRawMain');
      expect(frag(ultra, n), n).toContain('if ( u_fogParams.z < 0.5 ) o_color.rgb = acTailDecode( o_color.rgb );');
      expect(frag(base, n), n).not.toContain('acRawMain');
    }
  });
  it('the marker always encodes under linear light (it draws on the canvas after the composite)', () => {
    const m = frag(ultra, 'marker');
    expect(m).not.toContain('u_fogParams.z > 0.5 ? acLinearToSRGB( lin ) : lin');
    expect(m).toContain('acLinearToSRGB( lin )');
    expect(() => markerAlwaysEncode('void main() {}')).toThrow(/marker/);
  });
  it('the sky and the water programs keep their display-space maths and re-encode the SRGB texel (the measurement path)', () => {
    expect(frag(ultra, 'sky')).not.toBe(frag(base, 'sky'));
    expect(frag(ultra, 'horizon')).toBe(frag(base, 'horizon'));
    expect(frag(ultra, 'contact')).toBe(frag(base, 'contact'));
  });
  it('a lit fragment with no colour path throws, a fragment with two mains is refused: nothing ships half linear', () => {
    expect(() => linearLitFragment('void main() {}')).toThrow(/GLSL_COLOR_PATH/);
    expect(() => linearDecodeTail('void main() {} void main() {}')).toThrow(/single/);
    expect(linearizeProgram({ name: 'horizon', vertex: 'v', fragment: 'f' })).toEqual({ name: 'horizon', vertex: 'v', fragment: 'f' });
  });
  it('the linear grade fragment: encode first, then the SAME grade core, with a light-source ramp no picture reaches; the gamma grade is untouched', () => {
    expect(GRADE_LINEAR_FRAGMENT).toContain('acLinearToSRGB( max( s.rgb, vec3( 0.0 ) ) )');
    expect(GRADE_LINEAR_FRAGMENT).toContain('acGradeCore( d, gl_FragCoord.xy');
    expect(GRADE_LINEAR_FRAGMENT).toContain('smoothstep( 1000000.0, 1000001.0,');
    expect(GRADE_LINEAR_SOURCE_RAMP[0]).toBeGreaterThan(1e5);
    expect(GRADE_FRAGMENT).toContain(GLSL_GRADE_CORE);
    expect(GRADE_FRAGMENT).toContain(`smoothstep( ${GRADE_SOURCE_RAMP[0]}, ${GRADE_SOURCE_RAMP[1]},`);
  });
  it('LINEAR_LIGHT_CEILING is the host\'s constant (the record file)', () => {
    expect(GRADE_LINEAR_CEILING).toBe(LINEAR_LIGHT_CEILING);
  });
});

describe('texture arrays: linear-light storage and mips', () => {
  const img = (w: number, h: number, f: (i: number) => number[]): Uint8Array => { const u = new Uint8Array(w * h * 4); for (let i = 0; i < w * h; i++) u.set(f(i), i * 4); return u; };
  const checker = img(8, 8, (i) => (((i % 8) + Math.floor(i / 8)) % 2 === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  const mk = () => {
    const fake = createFakeGl({});
    const cache = new GlStateCache(fake.gl);
    return { fake, arrays: new TextureArrays(fake.gl, cache, fake.limits, {}) };
  };
  it('why linear mips: a gamma chain of a 0/255 checker has a 128 mip that decodes to 0.216, a linear chain a 188 mip that decodes to 0.5', () => {
    const gamma = buildMipChain(checker, 8, 8, 'gamma');
    const linear = buildMipChain(checker, 8, 8, 'linear');
    const last = (c: Uint8Array[]): number => c[c.length - 1][0];
    expect(last(gamma)).toBe(128);
    expect(srgbToLinear(last(gamma) / 255)).toBeCloseTo(0.2158, 3);
    expect(last(linear)).toBe(188);
    expect(srgbToLinear(last(linear) / 255)).toBeCloseTo(0.5, 1);
  });
  it('the table-driven linear chain equals a direct per-texel computation within one level, over every 8-bit pair', () => {
    for (let a = 0; a < 256; a += 5) {
      for (let b = 0; b < 256; b += 7) {
        const l0 = new Uint8Array([a, a, a, 255, b, b, b, 255, a, a, a, 255, b, b, b, 255]);
        const got = buildMipChain(l0, 2, 2, 'linear')[1][0];
        const exact = Math.round(linearToSrgb((srgbToLinear(a / 255) + srgbToLinear(b / 255)) / 2) * 255);
        expect(Math.abs(got - exact), `${a},${b}`).toBeLessThanOrEqual(1);
      }
    }
  });
  it('setFilterSpace turns the storage into SRGB8_ALPHA8 with the linear chain, back into RGBA8 with the gamma chain, and a repeat call changes nothing', () => {
    const { fake, arrays } = mk();
    const layer = arrays.acquire('chk', { width: 8, height: 8 }, checker)!;
    arrays.flush();
    const gl = fake.gl;
    const formats = (): number[] => fake.textures.filter((t) => t.storage).map((t) => t.storage![2] as number);
    expect(formats()).toEqual([gl.RGBA8]);
    const before = fake.created('texture').length;
    arrays.setFilterSpace('gamma');
    arrays.flush();
    expect(fake.created('texture').length).toBe(before); // the same space: nothing happens
    arrays.setFilterSpace('linear');
    expect(arrays.filterSpace).toBe('linear');
    arrays.flush();
    expect(formats()[formats().length - 1]).toBe(gl.SRGB8_ALPHA8);
    expect(arrays.levelsOf('chk')!.at(-1)![0]).toBe(188);
    expect(arrays.acquire('chk', { width: 8, height: 8 }, checker)).toEqual(layer); // the handle did not move
    arrays.release('chk');
    arrays.setFilterSpace('gamma');
    arrays.flush();
    expect(formats()[formats().length - 1]).toBe(gl.RGBA8);
    expect(arrays.levelsOf('chk')!.at(-1)![0]).toBe(128);
  });
  it('a spread switch: the format flips at once, each chain is rebuilt by stepSpace within its budget (one layer at least), and only levels 1 and up are uploaded again', () => {
    const { fake, arrays } = mk();
    for (const id of ['a', 'b', 'c']) arrays.acquire(id, { width: 8, height: 8 }, checker);
    arrays.flush();
    arrays.setFilterSpace('linear', true);
    expect(arrays.spacePending).toBe(3);
    expect(arrays.levelsOf('a')!.at(-1)![0]).toBe(128); // still the gamma chain
    arrays.flush();
    expect(fake.textures.filter((t) => t.storage).at(-1)!.storage![2]).toBe(fake.gl.SRGB8_ALPHA8);
    let t = 0;
    arrays.stepSpace(3, () => (t += 5)); // every clock read costs 5 ms: the budget is gone after the first layer
    expect(arrays.spacePending).toBe(2);
    expect(arrays.levelsOf('a')!.at(-1)![0]).toBe(188);
    expect(arrays.levelsOf('b')!.at(-1)![0]).toBe(128);
    for (const x of fake.textures) x.uploads.length = 0;
    arrays.stepSpace(Infinity);
    expect(arrays.spacePending).toBe(0);
    arrays.flush();
    const ups = fake.textures.flatMap((x) => x.uploads.map((u) => u.level));
    expect(ups.length).toBeGreaterThan(0);
    expect(Math.min(...ups)).toBe(1); // level 0 is the same bytes: not sent again
    expect(arrays.levelsOf('c')!.at(-1)![0]).toBe(188);
  });
  it('a spread switch survives a release while queued and a switch back before it drained (every chain ends in the right space)', () => {
    const { arrays } = mk();
    arrays.acquire('a', { width: 8, height: 8 }, checker);
    arrays.acquire('b', { width: 8, height: 8 }, checker);
    arrays.flush();
    arrays.setFilterSpace('linear', true);
    arrays.release('a');
    arrays.setFilterSpace('gamma', true);
    arrays.stepSpace(Infinity);
    expect(arrays.spacePending).toBe(0);
    expect(arrays.levelsOf('b')!.at(-1)![0]).toBe(128);
    arrays.setFilterSpace('linear', true);
    arrays.stepSpace(Infinity);
    expect(arrays.levelsOf('b')!.at(-1)![0]).toBe(188);
  });
  it('the whole chain is uploaded again after a switch (every level of every live layer), and the old texture is deleted', () => {
    const { fake, arrays } = mk();
    arrays.acquire('a', { width: 8, height: 8 }, checker);
    arrays.acquire('b', { width: 8, height: 8 }, img(8, 8, () => [40, 80, 120, 255]));
    arrays.flush();
    const tex0 = fake.textures.filter((t) => t.storage)[0];
    const deletedBefore = fake.deleted('texture').length;
    for (const t of fake.textures) t.uploads.length = 0;
    arrays.setFilterSpace('linear');
    arrays.flush();
    const tex1 = fake.textures.filter((t) => t.storage).find((t) => t !== tex0 && t.uploads.length > 0)!;
    expect(tex1).toBeDefined();
    expect(tex1.uploads.filter((u) => u.level === 0).length).toBe(2); // both layers' level 0
    expect(tex1.uploads.map((u) => u.level).sort()).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
    expect(fake.deleted('texture').length).toBe(deletedBefore + 1);
  });
});

describe('the post chain and the grade stage', () => {
  const make = (extensions: string[] = ['EXT_color_buffer_float']) => {
    const fake = createFakeGl({ canvasSamples: 4, extensions });
    const logs: string[] = [];
    const chain = new PostChain(fake.gl, { log: (m) => logs.push(m) });
    chain.register(createGradeStage(() => chain.grade, () => chain.linearLight));
    return { fake, chain, logs };
  };
  const frameOnce = (c: PostChain): boolean => { c.active(); c.begin(64, 32, false); const lin = c.linearActive(); c.end(); return lin; };

  it('off by default: nothing is allocated, the chain is not active, linear light is not in force', () => {
    const { fake, chain } = make();
    const fb = fake.created('framebuffer').length;
    expect(chain.active()).toBe(false);
    expect(chain.linearActive()).toBe(false);
    expect(fake.created('framebuffer').length).toBe(fb);
  });
  it('linearLight with the grade effect OFF still runs the stage (it is the encode): a float target, linearActive, the linear program, the grade uniform 0', () => {
    const { fake, chain } = make();
    chain.linearLight = true;
    expect(frameOnce(chain)).toBe(true);
    expect(chain.info().format).toBe('rgba16f');
    expect(chain.info().stages).toEqual([GRADE_STAGE_ID]);
    const sources = fake.shaderSources();
    expect(sources.some((s) => s === GRADE_LINEAR_FRAGMENT)).toBe(true);
    expect(sources.some((s) => s === GRADE_FRAGMENT)).toBe(false); // the gamma grade is not even compiled
    const u3 = fake.log.filter((c) => c.name === 'uniform3f');
    expect(u3.length).toBe(1);
    expect(u3[0].args[3]).toBe(0);
  });
  it('linearLight with the grade effect on: the same linear program with the grade flag 1, flipped on the frame the effect changes and only then', () => {
    const { fake, chain } = make();
    chain.linearLight = true; chain.grade = true;
    for (let i = 0; i < 4; i++) frameOnce(chain);
    expect(fake.log.filter((c) => c.name === 'uniform3f').map((c) => c.args[3])).toEqual([1]);
    chain.grade = false;
    for (let i = 0; i < 3; i++) frameOnce(chain);
    expect(fake.log.filter((c) => c.name === 'uniform3f').map((c) => c.args[3])).toEqual([1, 0]);
  });
  it('the grade stage is never inlined while linear light is on, and is again when it is off', () => {
    const { chain } = make();
    chain.grade = true;
    chain.active();
    expect(chain.gradeInline()).toBe(true);
    chain.linearLight = true;
    chain.active();
    expect(chain.gradeInline()).toBe(false);
  });
  it('no float render target: linear light is NOT in force, one log line says why, and with the grade effect off the frame is the plain composite (no grade pass at all)', () => {
    const { fake, chain, logs } = make([]);
    chain.linearLight = true;
    for (let i = 0; i < 3; i++) expect(frameOnce(chain)).toBe(false);
    expect(chain.info().format).toBe('rgba8');
    expect(logs.filter((m) => m.includes('linearLight needs a float scene target')).length).toBe(1);
    expect(chain.info().lastPasses).toBe(1); // the composite copy alone: the encode-only stage is left out of a gamma frame
    expect(fake.shaderSources().some((s) => s === GRADE_FRAGMENT)).toBe(false);
  });
  it('no float target with the grade effect on: the gamma grade runs, as before', () => {
    const { chain } = make([]);
    chain.linearLight = true; chain.grade = true;
    expect(frameOnce(chain)).toBe(false);
    expect(chain.info().lastPasses).toBe(1); // the grade stage, drawn direct
  });
  it('a failed linear-program link turns linear light off alone: the gamma grade still runs when the effect is on', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'], failLinkContaining: 'u_grade; // x = exposure, y = saturation, z = the grade is on' });
    const logs: string[] = [];
    const chain = new PostChain(fake.gl, { log: (m) => logs.push(m) });
    chain.register(createGradeStage(() => chain.grade, () => chain.linearLight));
    chain.inlineAllowed = false; // the grade stays a post stage (with it allowed, the stage is inlineable again once the linear link has failed, and the programs carry the grade)
    chain.linearLight = true; chain.grade = true;
    expect(chain.active()).toBe(true);
    chain.begin(64, 32, false);
    expect(chain.linearActive()).toBe(false);
    chain.end();
    expect(logs.filter((m) => m.includes('linear-light grade program failed')).length).toBe(1);
    expect(chain.info().stages).toEqual([GRADE_STAGE_ID]);
  });
  it('a failed GAMMA link does not take a healthy linear frame down with it, and the stage is not drawn on a frame that falls back to gamma', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'], failLinkContaining: 'uniform vec2 u_grade;' });
    const logs: string[] = [];
    const chain = new PostChain(fake.gl, { log: (m) => logs.push(m) });
    const stage = createGradeStage(() => chain.grade, () => chain.linearLight);
    chain.register(stage);
    chain.linearLight = true; chain.grade = true;
    expect(chain.active()).toBe(true);
    chain.begin(64, 32, false);
    expect(chain.linearActive()).toBe(true);
    chain.end();
    expect(logs.filter((m) => m.includes('colour grade program failed')).length).toBe(1);
    expect(stage.gammaIdle?.()).toBe(true); // a gamma frame would have nothing to draw with
  });
  it('after a failed linear link the stage is inlineable again (the grade rides the programs); with the link healthy it is not', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'], failLinkContaining: 'u_grade; // x = exposure, y = saturation, z = the grade is on' });
    const chain = new PostChain(fake.gl, { log: () => {} });
    const stage = createGradeStage(() => chain.grade, () => chain.linearLight);
    chain.register(stage);
    chain.linearLight = true; chain.grade = true;
    expect(stage.inlineable).toBe(false);
    chain.active(); chain.begin(64, 32, false); chain.end();
    expect(stage.inlineable).toBe(true);
  });
  it('a warm linear frame allocates nothing', () => {
    const { fake, chain } = make();
    chain.linearLight = true; chain.grade = true;
    for (let i = 0; i < 4; i++) frameOnce(chain);
    fake.setQuiet(true);
    try {
      const res = allocPerFrame(() => { frameOnce(chain); });
      expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
    } finally { fake.setQuiet(false); }
  });
});

describe('the host: the switch rule and the real frame path', () => {
  const ctx = (grade: boolean, linear: boolean, sealed: boolean) => ({ effects: { grade, linearLight: linear }, env: { sealedInterior: () => sealed } }) as never;
  it('GradeHost: linear light lifts the ceiling to the linear one outdoors (with or without the grade), drops it to 1 in a sealed interior, and endFrame clears it', () => {
    const record = createGradeRecord();
    const h = new GradeHost({ record });
    h.frame(ctx(true, false, false)); expect([record.on, record.linear, record.hdrCeiling]).toEqual([true, false, GRADE_HDR_CEILING]);
    h.frame(ctx(true, true, false)); expect([record.on, record.linear, record.hdrCeiling]).toEqual([true, true, GRADE_LINEAR_CEILING]);
    h.frame(ctx(false, true, false)); expect([record.on, record.linear, record.hdrCeiling]).toEqual([false, true, GRADE_LINEAR_CEILING]);
    h.frame(ctx(false, true, true)); expect([record.on, record.linear, record.hdrCeiling]).toEqual([false, true, 1]);
    h.frame(ctx(false, false, false)); expect([record.on, record.linear, record.hdrCeiling]).toEqual([false, false, 1]);
    h.frame(ctx(true, true, false)); h.endFrame(); expect([record.on, record.linear, record.hdrCeiling]).toEqual([false, false, 1]);
  });

  it('GradeHost: linear light follows the CHOSEN preset, so a frame-time shed from Ultra (the in-force effects lose it) keeps the programs and arrays as they are', () => {
    const record = createGradeRecord();
    const h = new GradeHost({ record });
    h.frame(ctx(true, false, false), { grade: true, linearLight: true } as never);
    expect([record.on, record.linear, record.hdrCeiling]).toEqual([true, true, GRADE_LINEAR_CEILING]);
    h.frame(ctx(true, true, false), { grade: true, linearLight: false } as never); // an explicit switch off (a chosen change) still turns it off
    expect([record.on, record.linear, record.hdrCeiling]).toEqual([true, false, GRADE_HDR_CEILING]);
  });
  it('the installed grade hook reads the controller\'s chosenEffects (the wiring, not just the class)', () => {
    let hook: { before?: (c: never) => void; after?: () => void } | null = null;
    let chosen = { grade: true, linearLight: true };
    installGrade({ pipeline: { addFrameHook: (h: never) => { hook = h; } }, state: () => ({ chosenEffects: chosen }), onEffects: () => () => {}, debugInfo: () => () => {} } as never);
    try {
      hook!.before!(ctx(true, false, false)); // the in-force effects have shed linear light, the chosen ones keep it
      expect(gradeRecord.linear).toBe(true);
      expect(gradeRecord.hdrCeiling).toBe(GRADE_LINEAR_CEILING);
      hook!.after!();
      chosen = { grade: true, linearLight: false };
      hook!.before!(ctx(true, true, false)); // the control: chosen says no, the in-force flag is not what decides
      expect(gradeRecord.linear).toBe(false);
    } finally { hook!.after!(); }
    expect([gradeRecord.on, gradeRecord.linear, gradeRecord.hdrCeiling]).toEqual([false, false, 1]);
  });

  it('the grade installer keeps the CHOSEN preset\'s linear answer between frames (what the install reads when it builds the instance), and drops it on a chosen change or NO_EFFECTS', () => {
    let listener: ((e: never, env: never, chosen: { linearLight?: boolean }) => void) | null = null;
    installGrade({ pipeline: { addFrameHook: () => {} }, state: () => ({ chosenEffects: {} }), onEffects: (fn: never) => { listener = fn; return () => {}; }, debugInfo: () => () => {} } as never);
    try {
      expect(gradeChosen.linear).toBe(false);
      listener!({} as never, {} as never, { linearLight: true });
      expect(gradeChosen.linear).toBe(true); // set outside any frame: the per-frame record is still false
      expect(gradeRecord.linear).toBe(false);
      listener!({} as never, {} as never, { linearLight: false });
      expect(gradeChosen.linear).toBe(false);
    } finally { gradeChosen.linear = false; }
  });

  interface Seen { linear: Array<boolean | undefined>; srgb: Array<boolean | undefined>; ceilings: Array<number | undefined>; probeClear: Array<number[]> }
  const fogOn = { on: true, color: new Float32Array([0.6, 0.4, 0.2]), near: 0, far: 0 };
  const setup = (extensions: string[]) => {
    const fake = createFakeGl({ canvasSamples: 4, extensions });
    const a = new Acgl2({ gl: fake.gl });
    a.post.inlineAllowed = false;
    const seen: Seen = { linear: [], srgb: [], ceilings: [], probeClear: [] };
    const api: Acgl2FrameApi = {
      invalidateGlState: () => {},
      beginFrame: (f) => { seen.linear.push(f.linearLight); seen.srgb.push(f.outputSrgb); seen.ceilings.push(f.hdrCeiling); seen.probeClear.push(Array.from(f.skyProbeClear ?? [])); },
      drawSky: () => 0, drawOpaque: () => {}, drawAlpha: () => {},
    };
    const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 64; v.y = 32; return v; }, getContext: () => fake.gl };
    const draw = (ceiling: number) => drawAcgl2Frame({
      world, background: null, acgl2: api, sky: true, input: (srgb: boolean) => ({ frame: 1, outputSrgb: srgb, hdrCeiling: ceiling }) as never, now: () => 0, fog: fogOn as never, post: a.post,
    });
    const clears = (): number[][] => fake.log.filter((c) => c.name === 'clearColor').map((c) => c.args.map(Number));
    return { fake, a, seen, draw, clears };
  };
  const warned = (): (() => void) => { const w = console.warn; console.warn = () => {}; return () => { console.warn = w; }; };

  it('a linear frame: linearLight true, outputSrgb false, the linear ceiling, cleared to the DECODED fog colour; the sky probe still gets the display colour', () => {
    const restore = warned();
    try {
      const r = setup(['EXT_color_buffer_float']);
      r.a.post.linearLight = true;
      r.draw(GRADE_LINEAR_CEILING);
      expect(r.seen.linear).toEqual([true]);
      expect(r.seen.srgb).toEqual([false]);
      expect(r.seen.ceilings).toEqual([GRADE_LINEAR_CEILING]);
      const c = r.clears().at(-1)!;
      expect(c[0]).toBeCloseTo(srgbToLinear(0.6), 5);
      expect(c[1]).toBeCloseTo(srgbToLinear(0.4), 5);
      expect(c[2]).toBeCloseTo(srgbToLinear(0.2), 5);
      expect(r.seen.probeClear[0].slice(0, 3).map((v) => +v.toFixed(5))).toEqual([0.6, 0.4, 0.2].map((v) => +v.toFixed(5)));
    } finally { restore(); }
  });
  it('control: the same frame with linear light off is the gamma frame (display clear colour, outputSrgb true, ceiling 1)', () => {
    const restore = warned();
    try {
      const r = setup(['EXT_color_buffer_float']);
      r.draw(GRADE_LINEAR_CEILING); // a stale linear ceiling with the effect off must not reach the programs: the chain is not active, so no HDR target
      expect(r.seen.linear).toEqual([false]);
      expect(r.seen.srgb).toEqual([true]);
      expect(r.seen.ceilings).toEqual([1]);
      expect(r.clears().at(-1)!.slice(0, 3).map((v) => +v.toFixed(5))).toEqual([0.6, 0.4, 0.2].map((v) => +v.toFixed(5)));
    } finally { restore(); }
  });
  it('no float target: the frame falls back to the gamma path (display colours, outputSrgb true, ceiling 1)', () => {
    const restore = warned();
    try {
      const r = setup([]);
      r.a.post.linearLight = true;
      r.draw(GRADE_LINEAR_CEILING);
      expect(r.seen.linear).toEqual([false]);
      expect(r.seen.srgb).toEqual([true]);
      expect(r.seen.ceilings).toEqual([1]);
      expect(r.clears().at(-1)![0]).toBeCloseTo(0.6, 5);
    } finally { restore(); }
  });
  it('a frame with no pixels (a 0x0 canvas) keeps the instance\'s linear answer instead of flipping it off and back; a real fallback does not', () => {
    const restore = warned();
    try {
      const r = setup(['EXT_color_buffer_float']);
      r.a.post.linearLight = true;
      const sizes = [[64, 32], [0, 0], [64, 32]];
      let i = 0;
      const api = { linearLight: true, invalidateGlState: () => {}, beginFrame: (f: { linearLight?: boolean }) => { r.seen.linear.push(f.linearLight); }, drawSky: () => 0, drawOpaque: () => {}, drawAlpha: () => {} };
      const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = sizes[i][0]; v.y = sizes[i][1]; return v; }, getContext: () => r.fake.gl };
      for (i = 0; i < 3; i++) drawAcgl2Frame({ world, background: null, acgl2: api, sky: true, input: (srgb: boolean) => ({ frame: 1, outputSrgb: srgb, hdrCeiling: 8 }) as never, now: () => 0, fog: fogOn as never, post: r.a.post });
      expect(r.seen.linear).toEqual([true, true, true]); // no flip on the empty frame
      // control: the same empty frame on an instance that is NOT linear stays off, and a sized frame with no float target is a real fallback (false), never held
      const off = { ...api, linearLight: false }; r.seen.linear.length = 0; i = 1;
      drawAcgl2Frame({ world, background: null, acgl2: off, sky: true, input: (srgb: boolean) => ({ frame: 1, outputSrgb: srgb, hdrCeiling: 8 }) as never, now: () => 0, fog: fogOn as never, post: r.a.post });
      expect(r.seen.linear).toEqual([false]);
      const nf = setup([]); nf.a.post.linearLight = true;
      const held = { ...api, linearLight: true, beginFrame: (f: { linearLight?: boolean }) => { nf.seen.linear.push(f.linearLight); } };
      i = 0;
      drawAcgl2Frame({ world: { ...world, getContext: () => nf.fake.gl }, background: null, acgl2: held, sky: true, input: (srgb: boolean) => ({ frame: 1, outputSrgb: srgb, hdrCeiling: 8 }) as never, now: () => 0, fog: fogOn as never, post: nf.a.post });
      expect(nf.seen.linear).toEqual([false]);
    } finally { restore(); }
  });
  it('linear light off, the HDR grade on: the retail 1.3 ceiling is the most a gamma frame ever sees (a leaked 8 is clamped)', () => {
    const restore = warned();
    try {
      const r = setup(['EXT_color_buffer_float']);
      r.a.post.grade = true;
      r.draw(GRADE_LINEAR_CEILING);
      expect(r.seen.ceilings).toEqual([GRADE_HDR_CEILING]);
    } finally { restore(); }
  });
});

describe('Acgl2.setLinearLight on the real instance', () => {
  it('turning it on re-creates the programs from the linear sources and the colour arrays as SRGB8_ALPHA8, off puts both back, repeats cost nothing', () => {
    const r = rig();
    const gl = r.fake.gl;
    const srcCount = (): number => r.fake.shaderSources().length;
    const linearSources = (): number => r.fake.shaderSources().filter((s) => s.includes('acLinearToSRGB( c ) : c')).length;
    expect(r.a.linearLight).toBe(false);
    expect(linearSources()).toBe(0);
    r.a.setLinearLight(true);
    expect(r.a.linearLight).toBe(true);
    expect(r.a.finishPrograms()).toBeNull();
    expect(linearSources()).toBeGreaterThan(0);
    expect(r.a.textures!.filterSpace).toBe('linear');
    const n = srcCount();
    r.a.setLinearLight(true);
    expect(srcCount()).toBe(n); // no recompile for the same answer
    r.a.beginFrame({ ...frame([0, 0, 0]), linearLight: true });
    expect(srcCount()).toBe(n);
    r.a.beginFrame({ ...frame([0, 0, 0]), linearLight: false }); // the frame input is the switch
    expect(r.a.linearLight).toBe(false);
    expect(r.a.textures!.filterSpace).toBe('gamma');
    expect(r.a.finishPrograms()).toBeNull();
    expect(srcCount()).toBeGreaterThan(n);
    void gl;
  });
  it('with multidraw on (WEBGL_multi_draw and the executor option) the switch builds, links and holds the gl_DrawID programs in linear form, once', () => {
    const r = rig({ executor: { multidraw: true } }, { extensions: ['WEBGL_multi_draw'] });
    const drawIdSources = (): number => r.fake.shaderSources().filter((x) => x.includes('gl_DrawID')).length;
    const before = drawIdSources();
    expect(before).toBeGreaterThan(0); // the control: the instance built its gl_DrawID programs at construction
    expect(() => r.a.setLinearLight(true)).not.toThrow(); // the double rewrite threw here
    expect(r.a.finishPrograms()).toBeNull(); // and every program, the gl_DrawID ones included, links
    expect(drawIdSources()).toBeGreaterThan(before); // rebuilt for the linear family
  });
  it('a build that throws leaves the instance exactly as it was (nothing half switched), and a retry works', () => {
    const r = rig();
    const progs = r.a.programs;
    const inst = r.a as unknown as { baseParams: object };
    const good = inst.baseParams;
    inst.baseParams = new Proxy({}, { ownKeys: () => { throw new Error('build boom'); } });
    expect(() => r.a.setLinearLight(true)).toThrow(/build boom/);
    expect(r.a.linearLight).toBe(false);
    expect(r.a.textures!.filterSpace).toBe('gamma');
    expect(r.a.programs).toBe(progs);
    inst.baseParams = good;
    r.a.setLinearLight(true);
    expect(r.a.linearLight).toBe(true);
    expect(r.a.textures!.filterSpace).toBe('linear');
  });
  it('the chain rebuild after the switch is spread over frames: the format flips at once, the layers\' chains follow, and the frame input drains it', () => {
    const r = rig();
    const tex = r.a.textures!;
    const px = (n: number): Uint8Array => { const u = new Uint8Array(n * n * 4); for (let i = 0; i < n * n; i++) u.set((i + Math.floor(i / n)) % 2 === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255], i * 4); return u; };
    for (let k = 0; k < 6; k++) tex.acquire(`l${k}`, { width: 16, height: 16 }, px(16));
    expect(tex.levelsOf('l0')!.at(-1)![0]).toBe(128);
    r.a.setLinearLight(true);
    expect(tex.filterSpace).toBe('linear');
    expect(tex.spacePending).toBe(6);
    expect(tex.levelsOf('l0')!.at(-1)![0]).toBe(128); // not yet: level 0 is right, the smaller levels are the old chain for a few frames
    r.a.beginFrame({ ...frame([0, 0, 0]), linearLight: true });
    expect(tex.spacePending).toBe(0); // six tiny layers fit one frame's budget
    expect(tex.levelsOf('l0')!.at(-1)![0]).toBe(188);
  });
  it('starting in linear light (Acgl2Init.linearLight): linear programs and SRGB arrays from the first compile, no second build when the first frame asks for it', () => {
    const r = rig({ linearLight: true });
    expect(r.a.linearLight).toBe(true);
    expect(r.a.textures!.filterSpace).toBe('linear');
    expect(r.fake.shaderSources().filter((x) => x.includes('acLinearToSRGB( c ) : c')).length).toBeGreaterThan(0);
    const n = r.fake.shaderSources().length;
    r.a.beginFrame({ ...frame([0, 0, 0]), linearLight: true });
    expect(r.fake.shaderSources().length).toBe(n);
    r.a.beginFrame({ ...frame([0, 0, 0]), linearLight: false });
    expect(r.a.textures!.filterSpace).toBe('gamma'); // and it leaves again like any other
  });
  it('a frame input with no linearLight leaves an instance that never asked untouched: no program or texture work at all', () => {
    const r = rig();
    const progs = r.fake.created('program').length, srcs = r.fake.shaderSources().length;
    for (let i = 0; i < 5; i++) r.a.beginFrame(frame([0, 0, 0]));
    expect(r.fake.created('program').length).toBe(progs);
    expect(r.fake.shaderSources().length).toBe(srcs);
    expect(r.a.linearLight).toBe(false);
  });
  it('the `acgl2filter=linear` measurement mode survives a trip through linear light: off returns to ITS space, not to gamma', () => {
    const r = rig({ textures: { filterSpace: 'linear' } } as never);
    expect(r.a.textures!.filterSpace).toBe('linear');
    r.a.setLinearLight(true);
    expect(r.a.textures!.filterSpace).toBe('linear');
    r.a.setLinearLight(false);
    expect(r.a.textures!.filterSpace).toBe('linear');
  });
});
