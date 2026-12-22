/**
 * acgl2 haze colour tint (DreamWeave Enhanced `haze`, docs/acgl2-dropped-enhanced.md section 14): the fog colour of the landscape, objects, env cells and the horizon ring moves toward the
 * colour of the sky along the view ray, through F2's 16 px sky probe. Each link of the path is pinned, so a link that goes missing fails here and not only in a screenshot:
 *   1. the GLSL `acFogColor` numerically against GOLDEN values worked by hand from the pre-acgl2 build's constants (haze/shader.ts at 95ea11c5: HAZE_K 0.6 :41, HAZE_DIR_Y 0.05, HAZE_LUMA_CAP 1.15 :51),
 *      and exactly `u_fogColor.rgb` with the strength 0 (OFF = TODAY);
 *   2. the CONSUMERS: land, mesh, cell and the gl_DrawID variants of mesh and cell read the cube through the fog mix; the particle program does not;
 *   3. the Frame block carries the strength (Frame.look.z, float 42; look.y is E5's HDR ceiling);
 *   4. the real frame path (`Acgl2.beginFrame` / `drawOpaque`): with `haze` off no probe exists, no cube is bound and the block holds 0; on, the probe lives, the strength reaches the block, the cube
 *      is bound on the haze unit for the world draw, and the horizon ring gets the same cube and strength; off again disposes the probe and unbinds;
 *   5. the host's rule and that the frame input carries the record.
 */
import { describe, expect, it } from 'vitest';
import { FRAME_BYTES, FRAME_FLOATS, FRAME_OFFSET, packFrame } from '../packages/acgl2/src/gl/Ubo.js';
import { TEX_UNIT_HAZE } from '../packages/acgl2/src/gl/Units.js';
import { GLSL_FOG_COLOR_HAZE, GLSL_FOG_COLOR_PLAIN, HAZE_DIR_Y, HAZE_LUMA_CAP } from '../packages/acgl2/src/shaders/common.js';
import { multiProgramSources, programSources } from '../packages/acgl2/src/shaders/index.js';
import { Acgl2, SkyProbe, type SkyFrameInput } from '../packages/acgl2/src/index.js';
import { createHazeRecord, hazeRecord } from '../packages/world-geom/src/records/haze.js';
import { GFX_DEBUG_TOOLS, GFX_FEATURES, installEnhancedGraphics, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { HazeColourHost, installHazeColour } from '../packages/renderer/src/dreamweave/acgl2/hazeColourHost.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { PNG } from 'pngjs';
import { diffShare, directionCheck, stableMask } from '../tools/acgl2-live-haze.ts';
import { glslFunction } from './_harness/glslEval.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

const programs = programSources({ partsPerRow: 256, surfacesPerRow: 512 });
const multi = multiProgramSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw: true } as never);
const byName = (list: Array<{ name: string }>, n: string) => list.find((p) => p.name === n) as unknown as { name: string; vertex: string; fragment: string };
const norm = (s: string): string => s.replace(/\s+/g, ' ');
const close = (got: number[], want: number[]): void => { for (let i = 0; i < 3; i++) expect(got[i]).toBeCloseTo(want[i], 6); };

/** The shipped `acFogColor` evaluated with the given fog colour, strength and view ray; `sky` is what the cube returns, `asked` records the direction it was sampled with. */
function fogColor(fog: number[], k: number, rel: number[], sky: number[], asked: number[][] = []): number[] {
  const norm3 = (v: readonly number[]): number[] => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };
  const f = glslFunction(GLSL_FOG_COLOR_HAZE.slice(GLSL_FOG_COLOR_HAZE.indexOf('vec3 acFogColor()')), {
    names: { u_fogColor: [...fog, 1], u_look: [0, 1, k, 0], g_hazeRel: rel, u_hazeCube: 0 },
    fns: { normalize: (v) => norm3(v as number[]), textureLod: (_c, d) => { asked.push(d as number[]); return sky; } },
  });
  return f() as number[];
}

describe('acFogColor: the shipped GLSL against the pre-acgl2 constants', () => {
  it('pins the constants it carries over (haze/shader.ts HAZE_DIR_Y, HAZE_LUMA_CAP at 95ea11c5)', () => {
    expect([HAZE_DIR_Y, HAZE_LUMA_CAP, Acgl2.HAZE_K]).toEqual([0.05, 1.15, 0.6]);
  });
  it('on, under the luminance cap: mix(fog, sky, 0.6) = fog + (sky - fog) * 0.6 (hand-worked: fog 0.5 grey, sky (0.2, 0.4, 0.9) -> (0.32, 0.44, 0.74), luma 0.436 under the cap 0.575)', () => {
    close(fogColor([0.5, 0.5, 0.5], 0.6, [3, 0, 4], [0.2, 0.4, 0.9]), [0.32, 0.44, 0.74]);
  });
  it('on, over the cap: scaled down to 1.15 x the fog colour\'s luminance (fog 0.2 grey, sky white -> 0.68 grey, luma 0.68 > cap 0.23 -> 0.23 grey; fog 0.5 grey, sky white -> 0.575 grey)', () => {
    close(fogColor([0.2, 0.2, 0.2], 0.6, [1, 0, 0], [1, 1, 1]), [0.23, 0.23, 0.23]);
    close(fogColor([0.5, 0.5, 0.5], 0.6, [1, 0, 0], [1, 1, 1]), [0.575, 0.575, 0.575]);
  });
  it('the cap keeps the hue: a bluish result over the cap is scaled uniformly (fog (0.2, 0.2, 0.2), sky (0.2, 0.2, 1) -> mix (0.2, 0.2, 0.68), luma 0.2 * 0.9278 + 0.68 * 0.0722 = 0.2347 > 0.23)', () => {
    const luma = 0.2 * 0.2126 + 0.2 * 0.7152 + 0.68 * 0.0722;
    const s = 0.23 / luma;
    close(fogColor([0.2, 0.2, 0.2], 0.6, [1, 0, 0], [0.2, 0.2, 1]), [0.2 * s, 0.2 * s, 0.68 * s]);
  });
  it('the cube is sampled along the view ray flattened to the horizon band: (w.x, 0.05, w.z) normalised, w the normalised ray', () => {
    const asked: number[][] = [];
    fogColor([0.5, 0.5, 0.5], 0.6, [3, 100, 4], [0.5, 0.5, 0.5], asked);
    const w = [3, 100, 4].map((v) => v / Math.hypot(3, 100, 4));
    const want = [w[0], 0.05, w[2]].map((v) => v / Math.hypot(w[0], 0.05, w[2]));
    expect(asked).toHaveLength(1);
    close(asked[0], want);
    expect(asked[0][1]).toBeGreaterThan(0); // a ray straight down would otherwise sample the ground face
  });
  it('OFF = TODAY: strength 0 returns u_fogColor.rgb to the last bit and never samples the cube', () => {
    for (const fog of [[0.5, 0.5, 0.5], [0.13, 0.77, 0.31], [0, 0, 0]]) {
      const asked: number[][] = [];
      expect(fogColor(fog, 0, [3, 0, 4], [1, 0, 1], asked)).toEqual(fog);
      expect(asked).toHaveLength(0);
    }
  });
  it('control: on, a sky that differs from the fog changes the colour (a tint that never reached the mix would pass the off test above)', () => {
    expect(fogColor([0.5, 0.5, 0.5], 0.6, [3, 0, 4], [0.2, 0.4, 0.9])).not.toEqual([0.5, 0.5, 0.5]);
  });
  it('the plain variant (particle) is the fog colour itself', () => {
    expect(norm(GLSL_FOG_COLOR_PLAIN).trim()).toBe('vec3 acFogColor() { return u_fogColor.rgb; }');
  });
});

describe('consumers: which programs mix the haze colour', () => {
  const hazeFragment = (src: { fragment: string }): void => {
    const f = norm(src.fragment);
    expect(f).toContain('uniform samplerCube u_hazeCube;');
    expect(f).toContain('precision highp samplerCube;');
    expect(f.indexOf('precision highp samplerCube;'), 'a precision statement precedes the declaration it governs').toBeLessThan(f.indexOf('uniform samplerCube u_hazeCube;'));
    expect(f).toContain('vec3 acFogColor() {');
    expect(f).toContain('textureLod( u_hazeCube');
    expect(f).toContain('g_hazeRel = v_rel;');
    const mainAt = f.indexOf('void main()');
    const colourCall = f.slice(mainAt).search(/retailColor\w*\(/); // retailColorCeil( / retailColorDetailCeil( since E5; retailColor( survives only as a forwarder outside main
    expect(mainAt).toBeGreaterThanOrEqual(0);
    expect(colourCall, 'main calls a retailColor* function').toBeGreaterThanOrEqual(0);
    expect(f.indexOf('g_hazeRel = v_rel;'), 'the ray is set at the top of main, before any colour call').toBeLessThan(mainAt + colourCall);
  };
  it.each(['land', 'mesh', 'cell'])('%s reads the cube through the fog mix', (name) => { hazeFragment(byName(programs, name)); });
  it.each(['meshMulti', 'cellMulti'])('the gl_DrawID variant %s carries the same change', (name) => {
    const v = byName(multi, name);
    hazeFragment(v);
    expect(v.vertex).toContain('gl_DrawID'); // it IS the multidraw variant
    // the vertex stage hands the same ray
    expect(norm(v.vertex)).toContain('v_rel = rel;');
  });
  it('the cell program carries the view ray as a varying (it had none): declared in both stages', () => {
    const c = byName(programs, 'cell');
    expect(norm(c.vertex)).toContain('out vec3 v_rel;');
    expect(norm(c.fragment)).toContain('in vec3 v_rel;');
  });
  it('the particle program, the horizon ring (its own haze) and the sky programs do not take the land/mesh/cell step', () => {
    const p = norm(byName(programs, 'particle').fragment);
    expect(p).not.toContain('u_hazeCube');
    expect(p).toContain('vec3 acFogColor() { return u_fogColor.rgb; }');
    expect(norm(byName(programs, 'horizon').fragment)).not.toContain('acFogColor');
  });
  it('retailColorCeil and retailColorDetailCeil (the bodies behind retailColor and retailColorDetail since E5) take the fog colour from acFogColor() (a revert to u_fogColor.rgb would leave the haze unreachable)', () => {
    const path = norm(byName(programs, 'mesh').fragment);
    const c = path.indexOf('vec3 retailColorCeil('), cEnd = path.indexOf('vec3 retailColor(');
    const d = path.indexOf('vec3 retailColorDetailCeil('), dEnd = path.indexOf('vec3 retailColorDetail(');
    expect(c).toBeGreaterThanOrEqual(0); expect(cEnd).toBeGreaterThan(c);
    expect(d).toBeGreaterThan(0); expect(dEnd).toBeGreaterThan(d);
    for (const body of [path.slice(c, cEnd), path.slice(d, dEnd)]) {
      expect(body).toContain('acFogColor()');
      expect(body).not.toContain('u_fogColor');
    }
    // the forwarders add no fog of their own: each is a one-line call into its Ceil body with the retail ceiling 1.0
    expect(path.slice(cEnd, cEnd + 200)).toContain('return retailColorCeil(');
    expect(path.slice(dEnd, dEnd + 300)).toContain('return retailColorDetailCeil(');
  });
  it('the detail fragment mixes both its dst and src toward the same haze fog colour', () => {
    const f = norm(byName(programs, 'mesh').fragment);
    expect(f).toContain('vec3 fogc = acFogColor(); dst = mix( dst, fogc, f ); src = mix( src, fogc, f );');
    expect((f.match(/acFogColor\(\)/g) ?? []).length, 'defined once, called once in retailColor and once in retailColorDetail').toBe(3);
  });
});

describe('FRAME_OFFSET: no two members share a float', () => {
  // Widths in floats (std140: a vec3 member leaves its 4th float to the next member, which is how landTexScale, mipBias and the detail pair sit). A member added without a width here fails
  // the first test, so a new slot cannot be claimed without being placed on this map (PR 730 hdrCeiling and 733 sway both wanted a slot another PR had taken).
  const WIDTH: Record<string, number> = {
    viewProj: 16, sunDir: 3, landTexScale: 1, sunColor: 3, mipBias: 1, ambient: 3, objectAmbientScale: 1, fogColor: 3, fogEnabled: 1, fogNear: 1, fogFar: 1, outputSrgb: 1, time: 1,
    detailBuilding: 1, detailEnvironment: 1, hemi: 1, hdrCeiling: 1, haze: 1, mpaDepthCut: 1, gradeWidth: 1, gradeHeight: 1, fogOrigin: 4, gradeA: 4, gradeB: 3,
  };
  it('every member has a declared width, and no float is claimed twice or past the block', () => {
    const owner = new Map<number, string>();
    for (const [name, at] of Object.entries(FRAME_OFFSET)) {
      expect(WIDTH[name], `FRAME_OFFSET.${name} needs a width in this test`).toBeGreaterThan(0);
      for (let i = 0; i < WIDTH[name]!; i++) {
        expect(owner.get(at + i), `float ${at + i} is claimed by ${owner.get(at + i)} and ${name}`).toBeUndefined();
        expect(at + i).toBeLessThan(FRAME_FLOATS);
        owner.set(at + i, name);
      }
    }
  });
  it('the start offsets are all different', () => {
    expect(new Set(Object.values(FRAME_OFFSET)).size).toBe(Object.keys(FRAME_OFFSET).length);
  });
});

describe('the Frame block carries the strength', () => {
  const base = {
    view: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), proj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    sunDir: [0, 1, 0], sunColor: [1, 1, 1], ambient: [0.1, 0.2, 0.3], objectAmbientScale: 1, fog: null, outputSrgb: true, time: 0,
  };
  it('look.z is float 42; a strength writes it; omitted writes the same block as before the feature existed (0), and nothing else moves', () => {
    expect(FRAME_OFFSET.haze).toBe(42);
    const a = new Float32Array(FRAME_FLOATS), b = new Float32Array(FRAME_FLOATS), c = new Float32Array(FRAME_FLOATS);
    packFrame(a, base); packFrame(b, { ...base, haze: 0 }); packFrame(c, { ...base, haze: 0.6 });
    expect([...a]).toEqual([...b]);
    expect(a[42]).toBe(0);
    expect(c[42]).toBeCloseTo(0.6, 6);
    expect([...c].filter((v, i) => v !== a[i]).length).toBe(1);
  });
  it('the slot map of the look vec4: hemi 40, 41 left for E5\'s HDR ceiling (PR 730, 1 when off), haze 42, 43 free; a haze strength never touches float 41 or 40', () => {
    expect([FRAME_OFFSET.hemi, FRAME_OFFSET.haze]).toEqual([40, 42]);
    const a = new Float32Array(FRAME_FLOATS), c = new Float32Array(FRAME_FLOATS);
    packFrame(a, base); packFrame(c, { ...base, haze: 0.6 });
    expect([c[40], c[41], c[43]]).toEqual([a[40], a[41], a[43]]);
  });
});

// ------------------------------------------------------------------------------------------------------------- the real frame path
const TARGET = { framebuffer: null, width: 64, height: 48 };
const SKY_IN: SkyFrameInput = { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: false };
const quad = { p: [-1, -1, 1, 1, -1, 1, 0, 1, 1], i: [0, 1, 2] };

function setup() {
  const r = rig();
  const g = r.a.skyGradient!;
  g.setGeometry(quad.p, quad.i);
  g.active = true;
  g.setState(5, 50, 5, 0.5, 0.6, 0.9, 10, 0.2, 0.3, 0.4, 2.5);
  const ring = r.a.horizon!;
  const ringCalls: unknown[][] = [];
  const realSetHaze = ring.setHaze.bind(ring);
  ring.setHaze = (cube, k, probe) => { ringCalls.push([cube, k, probe]); realSetHaze(cube, k, probe); };
  const floats = (): Float32Array => { const b = r.fake.bufferBytes(r.a.ubos!.frameBuffer)!; return new Float32Array(b.buffer, b.byteOffset, FRAME_BYTES / 4); };
  const probeOf = (): SkyProbe | null => (r.a as unknown as { hazeProbe: SkyProbe | null }).hazeProbe;
  /** One whole frame as the host drives it: beginFrame, the sky (steps the probe), then the world's opaque draw. Returns the GL calls of the opaque draw. */
  const run = (t: number, extra: Record<string, unknown> = {}) => {
    const f = { ...frame([5, 50, 5]), ...extra } as ReturnType<typeof frame>;
    f.sky = { ...SKY_IN, cloudUvTime: t };
    r.a.beginFrame(f);
    r.a.drawSky(TARGET, 0);
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    return r.fake.since(from);
  };
  /** The cube textures bound on the haze unit in these calls. */
  const hazeBinds = (calls: Array<{ name: string; args: unknown[] }>): unknown[] => {
    const gl = r.fake.gl;
    let unit = -1;
    const out: unknown[] = [];
    for (const c of calls) {
      if (c.name === 'activeTexture') unit = (c.args[0] as number) - gl.TEXTURE0;
      else if (c.name === 'bindTexture' && c.args[0] === gl.TEXTURE_CUBE_MAP && unit === TEX_UNIT_HAZE && c.args[1] !== null) out.push(c.args[1]);
    }
    return out;
  };
  return { r, run, floats, probeOf, ringCalls, hazeBinds };
}

describe('the real frame path: Acgl2.beginFrame and drawOpaque', () => {
  it('haze off (omitted or false): no probe, no cube bound for the world, the block holds 0, the ring is never told, no probe GL object is made', () => {
    for (const haze of [undefined, false]) {
      const { r, run, floats, probeOf, ringCalls, hazeBinds } = setup();
      const from = r.fake.log.length;
      for (let k = 0; k < 8; k++) {
        const calls = run(k * 0.016, haze === undefined ? {} : { haze });
        expect(hazeBinds(calls), `frame ${k}`).toEqual([]);
        expect(floats()[FRAME_OFFSET.haze], `frame ${k}`).toBe(0);
      }
      expect(probeOf()).toBeNull();
      expect(ringCalls).toEqual([]);
      expect(r.fake.count('framebufferTexture2D', from)).toBe(0); // no face was ever attached
      expect(r.fake.count('createFramebuffer', from)).toBe(0);
    }
  });

  it('haze on: the probe is made on the first frame, the tint is 0 until all six faces are drawn, then HAZE_K reaches the block, the world draw binds the cube on the haze unit and the ring gets the same cube and strength', () => {
    const { r, run, floats, probeOf, ringCalls, hazeBinds } = setup();
    const strengths: number[] = [];
    for (let k = 0; k < 6; k++) {
      const calls = run(k * 0.016, { haze: true });
      strengths.push(floats()[FRAME_OFFSET.haze]);
      expect(hazeBinds(calls), `frame ${k} (probe not ready)`).toEqual([]);
    }
    const p = probeOf()!;
    expect(p).toBeInstanceOf(SkyProbe);
    expect([p.size, p.periodS]).toEqual([16, 1]); // SKY_PROBE_HAZE
    expect(p.ready).toBe(true);
    expect(strengths).toEqual([0, 0, 0, 0, 0, 0]); // the block is written at the START of a frame: the sixth face lands after it
    const calls = run(0.1, { haze: true });
    expect(floats()[FRAME_OFFSET.haze]).toBeCloseTo(0.6, 6);
    expect(hazeBinds(calls)).toContain(p.texture);
    expect(ringCalls.at(-1)).toEqual([p.texture, expect.closeTo(0.6, 6), false]);
  });

  it('the host\'s fade scales the strength (an environs override fading the fog in); fade 0 is off even with the probe alive', () => {
    const { r, run, floats, probeOf, hazeBinds } = setup();
    for (let k = 0; k < 7; k++) run(k * 0.016, { haze: true });
    const deletes = r.fake.count('deleteTexture');
    run(0.2, { haze: true, hazeFade: 0.5 });
    expect(floats()[FRAME_OFFSET.haze]).toBeCloseTo(0.3, 6);
    const calls = run(0.21, { haze: true, hazeFade: 0 });
    expect(floats()[FRAME_OFFSET.haze]).toBe(0);
    expect(hazeBinds(calls)).toEqual([]);
    expect(probeOf()).not.toBeNull(); // the effect is on: the probe lives through a guarded stretch
    expect(r.fake.count('deleteTexture')).toBe(deletes); // nothing of the probe was deleted
  });

  it('a sealed interior (cell frame mode 2) is off whatever the frame says', () => {
    const { r, run, floats } = setup();
    for (let k = 0; k < 7; k++) run(k * 0.016, { haze: true });
    r.a.world!.setCellDraw(2, false, [], 0);
    run(0.3, { haze: true });
    expect(floats()[FRAME_OFFSET.haze]).toBe(0);
  });

  it('haze switched off again: the probe is disposed (its texture deleted), the cube unbound from the haze unit, the ring told to stop, and the block is 0', () => {
    const { r, run, floats, probeOf, ringCalls, hazeBinds } = setup();
    for (let k = 0; k < 8; k++) run(k * 0.016, { haze: true });
    const tex = probeOf()!.texture;
    expect(tex).not.toBeNull();
    const deletes = r.fake.count('deleteTexture');
    const calls = run(0.5, { haze: false });
    expect(probeOf()).toBeNull();
    expect(r.fake.count('deleteTexture')).toBeGreaterThan(deletes);
    expect(floats()[FRAME_OFFSET.haze]).toBe(0);
    expect(hazeBinds(calls)).toEqual([]);
    expect(ringCalls.at(-1)).toEqual([null, 0, false]);
    // and a later frame with the effect off does not touch the ring again
    const n = ringCalls.length;
    run(0.52, { haze: false });
    expect(ringCalls).toHaveLength(n);
  });
});

describe('the probe cube and the state cache: unbind before dispose, name reuse, context loss', () => {
  type Call = { name: string; args: unknown[] };
  /** Every cube bind on the haze unit in these calls, in order (null = an unbind), with the index of the call. */
  const unit9 = (r: ReturnType<typeof setup>['r'], calls: Call[]): Array<{ at: number; tex: unknown }> => {
    const gl = r.fake.gl;
    let unit = -1;
    const out: Array<{ at: number; tex: unknown }> = [];
    calls.forEach((c, at) => {
      if (c.name === 'activeTexture') unit = (c.args[0] as number) - gl.TEXTURE0;
      else if (c.name === 'bindTexture' && c.args[0] === gl.TEXTURE_CUBE_MAP && unit === TEX_UNIT_HAZE) out.push({ at, tex: c.args[1] });
    });
    return out;
  };
  const wholeFrame = (s: ReturnType<typeof setup>, t: number, extra: Record<string, unknown>): Call[] => {
    const from = s.r.fake.log.length;
    s.run(t, extra);
    return s.r.fake.since(from);
  };

  it('the off frame binds null on the haze unit BEFORE the first deleteTexture of the probe (a deleted cube must not stay unit 9\'s cached binding)', () => {
    const s = setup();
    for (let k = 0; k < 8; k++) s.run(k * 0.016, { haze: true });
    const calls = wholeFrame(s, 0.5, { haze: false });
    const firstDelete = calls.findIndex((c) => c.name === 'deleteTexture');
    expect(firstDelete, 'the off frame deletes the probe cube').toBeGreaterThanOrEqual(0);
    const unbinds = unit9(s.r, calls).filter((b) => b.tex === null && b.at < firstDelete);
    expect(unbinds.length, 'a real bindTexture(TEXTURE_CUBE_MAP, null) on unit 9 before the delete').toBeGreaterThan(0);
  });

  it('on, off, on with the GL texture name REUSED (the fake hands the freed object back): the new cube is really bound on unit 9, not skipped as already bound', () => {
    const s = setup();
    for (let k = 0; k < 8; k++) s.run(k * 0.016, { haze: true });
    const first = s.probeOf()!.texture as { storage: unknown; uploads: unknown[]; params: Record<string, unknown> };
    expect(first).not.toBeNull();
    s.run(0.5, { haze: false });
    expect(s.probeOf()).toBeNull();
    // a driver may give a deleted name to the next createTexture: do the same here, as a fresh (empty) object
    const gl = s.r.fake.gl as unknown as { createTexture: () => unknown };
    const real = gl.createTexture;
    let reused = false;
    gl.createTexture = () => { if (reused) return real(); reused = true; first.storage = null; first.uploads = []; first.params = {}; return first; };
    try {
      const from = s.r.fake.log.length;
      for (let k = 0; k < 8; k++) wholeFrame(s, 1 + k * 0.016, { haze: true });
      expect(reused, 'the new probe took the freed texture').toBe(true);
      expect(s.probeOf()!.texture).toBe(first);
      expect(s.floats()[FRAME_OFFSET.haze]).toBeCloseTo(0.6, 6);
      // the bind that matters happened in the frame the strength came back (the cube had to reach unit 9 once, the cache must not have swallowed it)
      const binds = unit9(s.r, s.r.fake.since(from)).filter((b) => b.tex === first);
      expect(binds.length, 'bindTexture of the reused cube on unit 9').toBeGreaterThan(0);
    } finally { delete (gl as { createTexture?: unknown }).createTexture; }
  });

  it('a context loss with the tint on: the next frame writes 0 and binds no cube; six frames later the strength is back on a NEW probe texture', () => {
    const s = setup();
    for (let k = 0; k < 8; k++) s.run(k * 0.016, { haze: true });
    expect(s.floats()[FRAME_OFFSET.haze]).toBeCloseTo(0.6, 6);
    const before = s.probeOf()!.texture;
    s.r.a.restoreContext();
    s.r.a.finishPrograms();
    const calls = wholeFrame(s, 0.2, { haze: true });
    expect(s.floats()[FRAME_OFFSET.haze], 'not ready after the loss: the plain fog colour').toBe(0);
    expect(unit9(s.r, calls).filter((b) => b.tex !== null), 'no stale cube is bound').toEqual([]);
    expect(s.probeOf()!.ready).toBe(false);
    const from = s.r.fake.log.length;
    for (let k = 1; k < 10; k++) wholeFrame(s, 0.2 + k * 0.016, { haze: true });
    expect(s.probeOf()!.ready).toBe(true);
    expect(s.probeOf()!.texture).not.toBe(before);
    expect(s.floats()[FRAME_OFFSET.haze]).toBeCloseTo(0.6, 6);
    expect(unit9(s.r, s.r.fake.since(from)).some((b) => b.tex === s.probeOf()!.texture), 'the new cube is bound for the world draw').toBe(true);
  });

  it('each WORLD program (land, mesh, cell and the multidraw variants that exist) is given unit 9 for u_hazeCube, by its own program handle', () => {
    const s = setup();
    const sets = s.r.fake.log.filter((c) => c.name === 'uniform1i' && (c.args[0] as { name?: string } | null)?.name === 'u_hazeCube');
    const handleOf = (n: string): unknown => { try { return (s.r.a.programs as unknown as { get(n: string): { handle: unknown } }).get(n).handle; } catch { return undefined; } };
    for (const n of ['land', 'mesh', 'cell', 'meshMulti', 'cellMulti']) {
      const h = handleOf(n);
      if (h === undefined) { expect(['meshMulti', 'cellMulti'], `${n} must exist`).toContain(n); continue; }
      const mine = sets.filter((c) => (c.args[0] as { program?: unknown }).program === h);
      expect(mine.length, `${n} sets u_hazeCube`).toBeGreaterThan(0);
      for (const c of mine) expect(c.args[1], n).toBe(TEX_UNIT_HAZE);
    }
    for (const c of sets) expect(c.args[1]).toBe(TEX_UNIT_HAZE);
  });
});

describe('tools/acgl2-live-haze: the direction check', () => {
  const png = (w: number, h: number, far: number[], sky: number[]): Buffer => {
    const p = new PNG({ width: w, height: h });
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const c = y / h >= 0.36 && y / h < 0.46 ? far : sky;
      p.data.set([c[0]!, c[1]!, c[2]!, 255], (y * w + x) * 4);
    }
    return PNG.sync.write(p);
  };
  const off = png(20, 100, [200, 190, 230], [100, 130, 220]);
  const REF = Array.from({ length: 20 }, () => [150, 165, 226]); // the cube texel per column: a bluer, lower colour than the sky band above the peaks
  it('without the cube reference there is no verdict (null), never a pass', () => { expect(directionCheck(off, off, off, null).ok).toBeNull(); });
  it('ON moves the far band toward the sky colour: passes', () => { expect(directionCheck(png(20, 100, [140, 160, 225], [100, 130, 220]), off, off, REF).ok).toBe(true); });
  it('ON mixing toward black (an empty cube unit) changed the picture but moved AWAY from the sky: fails', () => { expect(directionCheck(png(20, 100, [20, 20, 20], [100, 130, 220]), off, off, REF).ok).toBe(false); });
  it('ON identical to OFF: fails (no movement)', () => { expect(directionCheck(off, off, off, REF).ok).toBe(false); });
  it('the noise mask drops the pixels that moved between two OFF shots: a moving column is excluded from diffShare, so cloud drift cannot fill the percentage', () => {
    const moved = PNG.sync.read(off);
    for (let y = 0; y < moved.height; y++) moved.data.set([255, 255, 255, 255], (y * moved.width + 3) * 4); // column 3 differs
    const off2 = PNG.sync.write(moved);
    const m = stableMask(off, off2)!;
    expect(m.reduce((n, v) => n + v, 0)).toBe(20 * 100 - 100);
    const on = png(20, 100, [140, 160, 225], [100, 130, 220]);
    expect(diffShare(on, off, 2, m).pct!).toBeGreaterThan(0);
    expect(diffShare(on, off2, 2, m).pct).toBe(diffShare(on, off, 2, m).pct); // the moved column is outside both
  });
  it('diffShare of two equal frames is 0 and of a changed frame is above 0', () => {
    expect(diffShare(off, off).pct).toBe(0);
    expect(diffShare(png(20, 100, [140, 160, 225], [100, 130, 220]), off).pct).toBeGreaterThan(0);
  });
});

describe('the host: the rule and the frame input', () => {
  const env = (o: Partial<Record<'mapView' | 'fog' | 'sealed' | 'worldFog' | 'override' | 'transition', unknown>> = {}) => ({
    mapView: () => o.mapView ?? false, distanceFogEnabled: () => o.fog ?? true, sealedInterior: () => o.sealed ?? false, worldFogActive: () => o.worldFog ?? true,
    fogOverrideActive: () => o.override ?? false, fogOverrideTransition: () => o.transition ?? 0,
  });
  const ctx = (haze: boolean, e: ReturnType<typeof env>) => ({ effects: { haze }, env: e }) as never;
  it('on with the effect; the fade is 1 outdoors, 0 under each guard (map view, no distance fog, a sealed interior, no world fog); the effect off is off; the frame clears it', () => {
    const record = createHazeRecord();
    const h = new HazeColourHost({ record });
    h.frame(ctx(true, env())); expect([record.on, record.fade]).toEqual([true, 1]);
    for (const o of [{ mapView: true }, { fog: false }, { sealed: true }, { worldFog: false }]) {
      h.frame(ctx(true, env(o))); expect([record.on, record.fade], JSON.stringify(o)).toEqual([true, 0]); // the probe lives, the tint is off
    }
    h.frame(ctx(false, env())); expect([record.on, record.fade]).toEqual([false, 0]);
    h.frame(ctx(true, env())); h.endFrame(); expect([record.on, record.fade]).toEqual([false, 0]);
  });
  it('an environs override fades it with the override\'s own blend: 1 - transition, exactly 0 from transition 1 up', () => {
    const record = createHazeRecord();
    const h = new HazeColourHost({ record });
    h.frame(ctx(true, env({ override: true, transition: 0.25 }))); expect(record.fade).toBeCloseTo(0.75, 9);
    h.frame(ctx(true, env({ override: true, transition: 1 }))); expect(record.fade).toBe(0);
    h.frame(ctx(true, env({ override: true, transition: 2 }))); expect(record.fade).toBe(0);
  });
  it('the frame input carries the record as FrameInput.haze and FrameInput.hazeFade', () => {
    const record = createHazeRecord();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), haze: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    record.on = true; record.fade = 0.4;
    let f = b.build(true); expect([f.haze, f.hazeFade]).toEqual([true, 0.4]);
    record.on = false; record.fade = 0;
    f = b.build(true); expect([f.haze, f.hazeFade]).toEqual([false, 0]);
  });
});

describe('the real install: installEnhancedGraphics with the shipped features', () => {
  /** Install on a stub controller, run ONE frame through the scene host's frame hook, and read the record inside the draw, in the frame input and after it. */
  const frameWith = (haze: boolean, sealed: boolean): { during: [boolean, number]; input: [boolean | undefined, number | undefined]; after: [boolean, number]; info: unknown } => {
    const host = { frameHook: null, frameShed: null } as GfxSceneHost;
    const effects = { ...NO_EFFECTS, haze };
    const state: GfxState = { chosen: 'low', active: 'low', effects, chosenEffects: effects };
    const controller: GfxController = { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host, controller, env: { ...NULL_ENV, sealedInterior: () => sealed }, features: [installHazeColour], debugBag: bag });
    try {
      const builder = new FrameInputBuilder({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 }); // the SHARED records
      let during: [boolean, number] = [false, -1], input: [boolean | undefined, number | undefined] = [undefined, undefined];
      expect(host.frameHook, 'a non-classic state attaches the frame hook').not.toBeNull();
      host.frameHook!({} as WorldCanvas, () => { during = [hazeRecord.on, hazeRecord.fade]; const f = builder.build(true); input = [f.haze, f.hazeFade]; });
      return { during, input, after: [hazeRecord.on, hazeRecord.fade], info: (bag[GFX_DEBUG_TOOLS] as GfxDebugTools).info().hazeColour };
    } finally { inst.uninstall(); hazeRecord.on = false; hazeRecord.fade = 0; }
  };
  it('GFX_FEATURES contains installHazeColour (identity, not just the length)', () => { expect(GFX_FEATURES).toContain(installHazeColour); });
  it('effects.haze on, outdoors: the record is on with fade 1 during the draw, FrameInput carries it, and the frame clears it', () => {
    expect(frameWith(true, false)).toEqual({ during: [true, 1], input: [true, 1], after: [false, 0], info: { on: false, fade: 0 } });
  });
  it('effects.haze off: off during the draw; a sealed interior keeps the effect on (the probe lives) with a 0 fade', () => {
    expect(frameWith(false, false).during).toEqual([false, 0]);
    expect(frameWith(false, false).input).toEqual([false, 0]);
    expect(frameWith(true, true).during).toEqual([true, 0]);
  });
});
