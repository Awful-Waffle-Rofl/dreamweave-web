/**
 * Lamp, torch and weapon light on the passive grass (shaders/grass.ts GLSL_GRASS_GLOW): the ground and the objects took the outdoor glow lights (gl/Lights.ts "Glow lights") and the grass did not, so at
 * night dark tufts stood in a lit pool. Each tuft now takes the `land` program's own term at its root. Pinned here, link by link:
 *   1. the term: the grass programs carry the very GLSL text the `land` fragment runs, and `grassGlow` hands it the position and normal it was given, or nothing when the frame has no glow light;
 *   2. the consumers: all four grass vertex stages add it once, at the root on the ground with the ground's normal, AFTER the sun and its shadow; the fragment stages are unchanged;
 *   3. the GL: the grass programs' Lights block is on the Lights binding point, and the block bound when the grass draws is the world's, with this frame's glow lights in it.
 * The pixels (a tuft by a lamp is brighter, one past its range and every tuft on a frame with no lamp are byte-identical to the grass before) run on a real GL context: tools/acgl2-gl-smoke.ts, "grass glow".
 */
import { describe, expect, it } from 'vitest';
import { GRASS_DEFAULTS, GRASS_STYLES, grassInputForStyle, type GrassInput } from '../packages/acgl2/src/grass/contract.js';
import { UBO_BINDING_LIGHTS } from '../packages/acgl2/src/gl/Units.js';
import { GLSL_GLOW, GLSL_GLOW_TERM, GLSL_LIGHTS_BLOCK } from '../packages/acgl2/src/shaders/common.js';
import { GLSL_GRASS_GLOW } from '../packages/acgl2/src/shaders/grass.js';
import { GRASS_ALL_PROGRAMS, grassProgramSources, programSources } from '../packages/acgl2/src/shaders/index.js';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { GLOW_LINE_ROOT, GLOW_LINE_SHELL, preGlowGrass } from './_harness/preGlowGrass.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';
import { PLANT_BAKE_PER_FRAME } from '../packages/acgl2/src/grass/PlantPictures.js';
import { PLANT_LAYERS } from '../packages/acgl2/src/shaders/plantPictures.js';

/** The frames ground cover (the default look) takes to draw its plant pictures; it draws nothing before. */
const BAKE_FRAMES = Math.ceil(PLANT_LAYERS / PLANT_BAKE_PER_FRAME);

const land = programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((p) => p.name === 'land')!;
const count = (s: string, piece: string): number => s.split(piece).length - 1;
const named = (receive: boolean) => [...grassProgramSources(GRASS_ALL_PROGRAMS, receive), ...grassProgramSources(['grassCover'], receive).filter((p) => p.name === 'grassPlace')];
const both = [false, true].flatMap((receive) => named(receive).map((p) => ({ ...p, id: `${p.name}${receive ? '+receive' : ''}` })));
/** Ground cover's capture works the card's light out into a local, then hands it on; its glow line is the same term on that local. */
const GLOW_LINE_CAPTURE = GLOW_LINE_ROOT.replace('v_light', 'light');

describe('the term is the ground\'s', () => {
  it('every grass vertex stage and the land fragment carry the same Lights block and the same glow functions, once', () => {
    for (const text of [land.fragment, ...both.map((p) => p.vertex)]) {
      expect(count(text, GLSL_GLOW)).toBe(1);
      expect(count(text, GLSL_LIGHTS_BLOCK)).toBe(1);
    }
    expect(both).toHaveLength(10);
  });

  it('grassGlow: the sum over the frame\'s glow lights at the point and normal it is given; no glow light = zero, and the loop is not entered', () => {
    const term = glslFunction(GLSL_GLOW_TERM);
    // Two lamps, camera-relative: 2 m above the root (range 8), and 3 m east of it at ground level (range 6).
    const lights = [{ pos: [1, 1, -4, 8], col: [1, 0.5, 0.25] }, { pos: [4, -1, -4, 6], col: [0.2, 0.4, 0.8] }];
    const head = [0, 0, 0, 0];
    let calls = 0;
    // The evaluator has no loops, so the loop of GLSL_GLOW is stood in for here; its text is pinned by verify-acgl2-glow.ts and the shipped term runs inside it.
    const glowLight = (rel: GVal, n: GVal): GVal => {
      calls++;
      const sum = [0, 0, 0];
      for (let i = 0; i < head[2]!; i++) (term(lights[i]!.pos, lights[i]!.col, rel, n) as number[]).forEach((x, k) => { sum[k]! += x; });
      return sum;
    };
    const fn = GLSL_GRASS_GLOW.slice(GLSL_GRASS_GLOW.indexOf('vec3 grassGlow('));
    const grassGlow = glslFunction(fn, { names: { u_lightCount: head }, fns: { glowLight } });
    const root = [1, -1, -4], up = [0, 1, 0];
    expect(grassGlow(root, up)).toEqual([0, 0, 0]);
    expect(calls).toBe(0);
    head[2] = 1;
    // straight above, d = 2 of 8: w^2 = 0.5625, N.L = 1
    (grassGlow(root, up) as number[]).forEach((x, k) => expect(x).toBeCloseTo([0.5625, 0.28125, 0.140625][k]!, 9));
    head[2] = 2;
    // level, d = 3 of 6: w^2 = 0.25, wrap 0.35 / 1.35
    const side = 0.25 * (0.35 / 1.35);
    (grassGlow(root, up) as number[]).forEach((x, k) => expect(x).toBeCloseTo([0.5625 + 0.2 * side, 0.28125 + 0.4 * side, 0.140625 + 0.8 * side][k]!, 9));
    expect(calls).toBe(2);
  });
});

describe('the consumers', () => {
  it('each vertex stage adds it once, at the root on the ground with the ground\'s normal, after the sun light and its shadow and before the end of main', () => {
    for (const p of both) {
      const line = p.name === 'grassShell' ? GLOW_LINE_SHELL : p.name === 'grassPlace' ? GLOW_LINE_CAPTURE : GLOW_LINE_ROOT;
      const sun = p.name === 'grassPlace' ? '  light = ' : '  v_light = ';
      expect(count(p.vertex, 'grassGlow('), p.id).toBe(2); // the function and its one call
      expect(count(p.vertex, line), p.id).toBe(1);
      const main = p.vertex.slice(p.vertex.indexOf('void main() {'));
      const at = main.indexOf(line), light = main.lastIndexOf(sun);
      expect(light, p.id).toBeGreaterThan(0);
      expect(at, p.id).toBeGreaterThan(light);
      expect(main.slice(light, at).includes('grassShadowVis'), p.id).toBe(p.id.endsWith('+receive')); // the shadow factor is on the sun light alone: the glow is added past it
    }
  });

  it('only the vertex stage has it, and undoing the two edits leaves no trace of the glow', () => {
    for (const p of both) {
      expect(p.fragment, p.id).not.toMatch(/u_glow|glowLight|grassGlow/);
      // the helper is for the programs whose text is pinned to an earlier value; the capture has none, so its two edits are undone here
      const undone = p.name === 'grassPlace' ? p.vertex.replace(GLSL_GRASS_GLOW, '').replace(GLOW_LINE_CAPTURE, '') : preGlowGrass(p.vertex);
      expect(undone, p.id).not.toMatch(/u_glow|glowLight|grassGlow|uniform Lights/);
    }
  });
});

describe('what the renderer hands the GL', () => {
  const TARGET = { framebuffer: null, width: 64, height: 64 } as never;
  type Rg = ReturnType<typeof rig>;
  const CAM: [number, number, number] = [30, 5, 20];
  const LAMP = [CAM[0] + 3, CAM[1] - 2, CAM[2] + 1];
  /** One frame; every GL call of it (beginFrame uploads and binds the block when the frame has glow lights, the draws bind it again). */
  const one = (r: Rg, g: GrassInput, glowGain: number): ReturnType<Rg['fake']['since']> => {
    const from = r.fake.log.length;
    r.a.beginFrame({ ...frame(CAM), grass: g, glowGain });
    r.a.drawOpaque(TARGET);
    return r.fake.since(from);
  };
  /** The glow count of the Lights buffer's bytes (the head ivec4's z). */
  const glowCount = (r: Rg): number => { const b = r.fake.bufferBytes(r.a.lights!.buffer)!; return new Int32Array(b.buffer, b.byteOffset, 4)[2]!; };

  for (const style of [undefined, ...GRASS_STYLES.keys()]) {
    it(`style ${style ?? 'none'}: at the grass draw the world's Lights block is on its binding point with the lamp in it, and the grass programs read that point`, () => {
      const g = style === undefined ? { ...GRASS_DEFAULTS, timeSec: 1 } : grassInputForStyle(style, { ...GRASS_DEFAULTS, timeSec: 1 });
      const r = rig();
      r.w.grassTerrain = () => ({ heights: new Array<number>(81).fill(1), terrain: new Array<number>(81).fill(1 << 2) }); // the rig has no block loaded, where ground cover draws nothing
      r.a.glow.setBlock(1, new Float64Array([...LAMP, 1, 0.6, 0.3, 9]));
      for (let i = 0; i < 4 + BAKE_FRAMES; i++) one(r, g, 0.8);
      const start = r.fake.log.length;
      const log = one(r, g, 0.8);
      const at = log.findIndex((c) => c.name === 'drawArraysInstanced');
      expect(at).toBeGreaterThanOrEqual(0);
      expect(r.a.grassStats!.draws).toBeGreaterThan(0);
      // what is on the binding point at the draw: the last bind of the whole log, because the state cache does not repeat a bind that is already in place
      const binds = r.fake.log.slice(0, start + at).filter((c) => c.name === 'bindBufferBase' && c.args[1] === UBO_BINDING_LIGHTS);
      expect(binds.length).toBeGreaterThan(0);
      expect(binds[binds.length - 1]!.args[2]).toBe(r.a.lights!.buffer);
      expect(glowCount(r)).toBe(1);
      const progs = (r.a as unknown as { grassProgs: { programs: Map<string, { handle: unknown }> } }).grassProgs.programs;
      const LIGHTS_INDEX = r.fake.gl.getUniformBlockIndex(null as never, 'Lights');
      for (const [name, p] of progs) expect(r.fake.log.some((c) => c.name === 'uniformBlockBinding' && c.args[0] === p.handle && c.args[1] === LIGHTS_INDEX && c.args[2] === UBO_BINDING_LIGHTS), name).toBe(true);
      // the effect off (gain 0): the block the grass reads says no glow light
      one(r, g, 0);
      expect(glowCount(r)).toBe(0);
    });
  }

  it('the grass pass binds the world\'s block itself, whatever was bound before it (a second viewport binds an all-zero one, Viewports.ts)', () => {
    const r = rig();
    const g = { ...GRASS_DEFAULTS, timeSec: 1 };
    for (let i = 0; i < 4; i++) one(r, g, 0);
    r.a.lights!.bindEmpty();
    const from = r.fake.log.length;
    (r.a as unknown as { grassPass: { d: { bindFrame(): void } } }).grassPass.d.bindFrame();
    const binds = r.fake.since(from).filter((c) => c.name === 'bindBufferBase' && c.args[1] === UBO_BINDING_LIGHTS);
    expect(binds.map((c) => c.args[2])).toEqual([r.a.lights!.buffer]);
  });
});
