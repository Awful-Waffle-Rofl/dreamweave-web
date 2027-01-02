/**
 * Ground cover (docs/superpowers/specs/2027-01-01-ground-cover-design.md): today's grass with each plant worked out ONCE per frame into a buffer by transform feedback (`grassPlace`, shaders/groundCover.ts,
 * driven by grass/CoverCapture.ts) instead of once per corner of its cards. What is run here: the text the capture shares with the card program, the record layout, and the capture's GL state on the fake
 * context. That the capture works out the same numbers as the card program is read back from a real context (tools/lib/acgl2-smoke-cover.ts, run by tools/acgl2-gl-smoke.ts).
 */
import { describe, expect, it, vi } from 'vitest';
import { readCapabilities } from '../packages/acgl2/src/index.js';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { linkCostOf, LINK_DEFAULT_COST_MS } from '../packages/acgl2/src/gl/LinkQueue.js';
import { ProgramSet } from '../packages/acgl2/src/gl/ProgramSet.js';
import { PLANT_PICTURE_UNIT } from '../packages/acgl2/src/gl/Units.js';
import { CoverCapture } from '../packages/acgl2/src/grass/CoverCapture.js';
import { GrassPass } from '../packages/acgl2/src/grass/GrassPass.js';
import { PLANT_BAKE_PER_FRAME } from '../packages/acgl2/src/grass/PlantPictures.js';
import {
  GRASS_BLOCK_FLOATS, GRASS_DEFAULTS, GRASS_DEFAULT_STYLE, GRASS_PROGRAM_BITS, GRASS_PROGRAM_ORDER, GRASS_STYLES, GRASS_VTX_VEC4, grassInputForStyle, grassProgramsOfMask, type GrassFieldApi, type GrassInput, type GrassStyleDef, type GrassTerrainSource, grassDensityOfType,
} from '../packages/acgl2/src/grass/contract.js';
import { gradeTwinFragment, gradeTwinVivid, hasGradeTwin } from '../packages/acgl2/src/shaders/gradeInline.js';
import { GLSL_COVER_NARROW, COVER_ATTRIBS, COVER_FEEDBACK, COVER_KIND, COVER_MOVE_M, COVER_POINT_BYTES, coverDrawSource, coverPlaceSource } from '../packages/acgl2/src/shaders/groundCover.js';
import {
  GLSL_CARD_CORNER, GLSL_CARD_HEIGHT, GLSL_CARD_LEAN_ANGLE, GLSL_CARD_LEAN_SHARE, GLSL_CARD_NEAR, GLSL_CARD_ROOT, GLSL_CARD_SEED, GLSL_CARD_SLOPE, GLSL_CARD_SWAY, GLSL_CARD_YAW, GRASS_S, grassCardColour,
  grassCardLight, grassCardPlant, grassCardVertex, grassCoverPlace,
} from '../packages/acgl2/src/shaders/grassStyles.js';
import { grassProgramSources } from '../packages/acgl2/src/shaders/index.js';
import { PLANT_LAYERS, PLANT_PICTURES } from '../packages/acgl2/src/shaders/plantPictures.js';
import { COVER_GRAVEL_WIDTH_M } from '../packages/acgl2/src/shaders/coverPlants.js';
import { createGrassRecord } from '@ac/world-geom/records/grass.js';
import { GrassHost } from '../packages/renderer/src/dreamweave/acgl2/grassHost.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { acgl2Programs } from '../tools/lib/glsl-check-acgl2.ts';
import { createFakeGl, type FakeGl } from './_harness/acgl2FakeGl.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';
import { glslFunction } from './_harness/glslEval.ts';

const count = (text: string, part: string): number => text.split(part).length - 1;

describe('the plant the capture works out is the card program\'s own text', () => {
  it('the placement takes the lattice index as its one parameter; the capture\'s is the same up to the window read, but for the second thinning number', () => {
    const card = grassCardPlant('gl_InstanceID'), asVertex = grassCardPlant('gl_VertexID'), capture = grassCoverPlace();
    expect(count(card, 'gl_InstanceID')).toBe(2);
    expect(asVertex).toBe(card.split('gl_InstanceID').join('gl_VertexID'));
    // it is the whole placement, from the hash to the ground under the point
    for (const part of ['uint h0 = gHash2(wt);', 'rel += varyPoint(', 'grassGroundKeep(', 'float grow = grassGrow(dist, endD, band);', 'vec3 nrm = ', 'vec4 vNear = ']) expect(count(card, part), part).toBe(1);
    // take the capture's two additions out and swap its gate back: what is left is the card's text up to the road weight
    const added = /  float rr = u01\(gHash\(h0 \^ 0x6d2b79f5u\)\);\n  bool extra = [^\n]*\n/;
    expect(added.test(capture)).toBe(true);
    // and it keeps the move into the patch, so that it can decide from the lattice's own numbers
    const kept = /  vec2 mv = vec2\(0\.0\);[^\n]*\n/;
    expect(kept.test(capture)).toBe(true);
    const plain = capture.replace(added, '').replace('(extra ? min(rnd, rr) : rnd)', 'rnd').replace(kept, '').replace('mv = varyPoint(', 'rel += varyPoint(').replace('    rel += mv;\n', '');
    // the text is the card's up to the window position; then the capture places its cell its own way, and reads the cell and the road as the card does
    const upTo = 'vec2 cf = wl / 24.0;\n';
    const parts = (t: string): [string, string] => { expect(t.indexOf(upTo)).toBeGreaterThan(0); return [t.slice(0, t.indexOf(upTo) + upTo.length), t.slice(t.indexOf('  vec4 cell = '))]; };
    const [head, tail] = parts(plain), [cardHead, cardTail] = parts(asVertex);
    expect(head).toBe(cardHead);
    expect(head.length + tail.length).toBeGreaterThan(1500);
    expect(cardTail.startsWith(tail.replace(/\bsf\./g, 'fr.'))).toBe(true);
  });

  for (const receive of [false, true]) {
    it(`placement, height, lean, light and colour are in both programs (receiver ${receive ? 'on' : 'off'})`, () => {
      const card = grassCardVertex(receive), capture = coverPlaceSource(receive).vertex;
      expect(count(card, grassCardPlant('gl_InstanceID'))).toBe(1);
      expect(count(capture, grassCoverPlace())).toBe(1);
      expect(capture).not.toContain('gl_InstanceID');
      // the slope's triangle and the nearest vertex are decisions: the capture takes them at the stable place
      const stable = (part: string): string => (part === GLSL_CARD_SLOPE ? part.replace('cell.x, fr)', 'cell.x, sf)') : part === GLSL_CARD_NEAR ? part.replace(/\bfr\./g, 'sf.') : part);
      for (const part of [GLSL_CARD_ROOT, GLSL_CARD_SLOPE, GLSL_CARD_NEAR, GLSL_CARD_HEIGHT, GLSL_CARD_LEAN_ANGLE, GLSL_CARD_LEAN_SHARE]) {
        expect(part.length).toBeGreaterThan(20);
        expect(count(card, part), part).toBe(1);
        expect(count(capture, stable(part)), part).toBe(1);
      }
      expect(count(card, grassCardLight(receive, 'v_light'))).toBe(1);
      expect(count(capture, grassCardLight(receive, 'light'))).toBe(1);
      expect(count(card, grassCardColour('v_col'))).toBe(1);
      expect(count(capture, grassCardColour('col'))).toBe(1);
      // the five-tap shadow is the card's, and only the receiver variant carries it
      expect(capture.includes('grassShadowVisCard(vec3(')).toBe(receive);
      expect(capture.includes('u_shMap')).toBe(receive);
    });
  }
});

describe('the record', () => {
  const source = coverPlaceSource(false);

  it('is the program grassPlace, capturing four varyings', () => {
    expect(source.name).toBe('grassPlace');
    expect(source.feedback).toEqual(COVER_FEEDBACK);
    expect(COVER_FEEDBACK).toEqual(['o_a0', 'o_a1', 'o_a2', 'o_a3']);
  });

  it('is 64 bytes: four vectors of four 32-bit words, each read back as the type the shader declares', () => {
    expect(COVER_POINT_BYTES).toBe(64);
    expect(COVER_ATTRIBS.map((a) => [a.location, a.offset])).toEqual([[0, 0], [1, 16], [2, 32], [3, 48]]);
    const declared = [...source.vertex.matchAll(/^(?:flat )?out (vec4|uvec4) (o_a\d);/gm)].map((m) => [m[2], m[1]]);
    expect(declared.map((d) => d[0])).toEqual([...COVER_FEEDBACK]);
    expect(declared.map((d) => d[1] === 'uvec4')).toEqual(COVER_ATTRIBS.map((a) => a.integer));
  });
});

// ---- CoverCapture on the fake context ------------------------------------------------------------------------------------------------------------------------------------------

interface GlState {
  vao: unknown;
  feedbackObject: unknown;
  feedbackBuffer: unknown;
  discard: boolean;
  active: boolean;
  /** Buffer bindings that are not transform feedback ones, by target name. */
  buffers: Record<string, unknown>;
}

/** The bindings the capture touches, replayed from the fake's call log up to (not including) call `upTo`. */
function stateAt(fake: FakeGl, upTo = fake.log.length): GlState {
  const gl = fake.gl as unknown as Record<string, number>;
  const names = ['ARRAY_BUFFER', 'COPY_WRITE_BUFFER', 'COPY_READ_BUFFER', 'UNIFORM_BUFFER'];
  const s: GlState = { vao: null, feedbackObject: null, feedbackBuffer: null, discard: false, active: false, buffers: {} };
  for (const c of fake.log.slice(0, upTo)) {
    const a = c.args;
    if (c.name === 'bindVertexArray') s.vao = a[0];
    else if (c.name === 'bindTransformFeedback') s.feedbackObject = a[1];
    else if (c.name === 'bindBufferBase' && a[0] === gl.TRANSFORM_FEEDBACK_BUFFER) s.feedbackBuffer = a[2];
    else if (c.name === 'bindBuffer' && a[0] === gl.TRANSFORM_FEEDBACK_BUFFER) s.feedbackBuffer = a[1];
    else if (c.name === 'bindBuffer') s.buffers[names.find((n) => gl[n] === a[0]) ?? String(a[0])] = a[1];
    else if (c.name === 'enable' && a[0] === gl.RASTERIZER_DISCARD) s.discard = true;
    else if (c.name === 'disable' && a[0] === gl.RASTERIZER_DISCARD) s.discard = false;
    else if (c.name === 'beginTransformFeedback') s.active = true;
    else if (c.name === 'endTransformFeedback') s.active = false;
  }
  return s;
}

const heldBuffers = (s: GlState): unknown[] => Object.values(s.buffers).filter((b) => b !== null && b !== undefined);

function expectNothingBound(fake: FakeGl): void {
  const s = stateAt(fake);
  expect([s.vao, s.feedbackObject, s.feedbackBuffer]).toEqual([null, null, null]);
  expect([s.discard, s.active]).toEqual([false, false]);
  expect(heldBuffers(s)).toEqual([]);
}

function captureRig() {
  const fake = createFakeGl();
  const cache = new GlStateCache(fake.gl);
  const capture = new CoverCapture({ gl: fake.gl, cache });
  const record = (): unknown => fake.log.find((c) => c.name === 'bindBuffer' && c.args[0] === (fake.gl as unknown as { ARRAY_BUFFER: number }).ARRAY_BUFFER && c.args[1] !== null)!.args[1];
  return { fake, cache, capture, record };
}

describe('CoverCapture', () => {
  it('ensure makes a buffer of one record a point and a vertex array that reads it once an instance, and leaves nothing bound', () => {
    const { fake, capture, record } = captureRig();
    expect(capture.vao).toBeNull();
    capture.ensure(961);
    expect(capture.vao).not.toBeNull();
    expect(fake.bufferBytes(record())!.byteLength).toBe(961 * 64);
    const gl = fake.gl as unknown as { FLOAT: number; UNSIGNED_INT: number };
    const calls = (name: string): unknown[][] => fake.log.filter((c) => c.name === name).map((c) => c.args);
    expect(calls('enableVertexAttribArray')).toEqual([[0], [1], [2], [3]]);
    expect(calls('vertexAttribDivisor')).toEqual([[0, 1], [1, 1], [2, 1], [3, 1]]);
    expect(calls('vertexAttribPointer')).toEqual([[0, 4, gl.FLOAT, false, 64, 0], [3, 4, gl.FLOAT, false, 64, 48]]);
    expect(calls('vertexAttribIPointer')).toEqual([[1, 4, gl.UNSIGNED_INT, 64, 16], [2, 4, gl.UNSIGNED_INT, 64, 32]]);
    // the pointers were set with the capture's own vertex array current
    const first = fake.log.findIndex((c) => c.name === 'vertexAttribPointer');
    expect(stateAt(fake, first).vao).toBe(capture.vao);
    expectNothingBound(fake);
  });

  it('a lattice that fits costs no GL call; a larger one grows the same buffer', () => {
    const { fake, capture, record } = captureRig();
    capture.ensure(961);
    const vao = capture.vao, buffer = record(), from = fake.log.length;
    capture.ensure(961);
    capture.ensure(100);
    expect(fake.log.length).toBe(from);
    capture.ensure(2000);
    expect(fake.bufferBytes(buffer)!.byteLength).toBe(2000 * 64);
    expect(capture.vao).toBe(vao);
    expect([fake.created('buffer').length, fake.created('vao').length, fake.created('transformFeedback').length]).toEqual([1, 1, 1]);
    expectNothingBound(fake);
  });

  it('run draws with the rasteriser off into the buffer, bound nowhere else, and leaves nothing bound', () => {
    const { fake, cache, capture, record } = captureRig();
    capture.ensure(9);
    // another pass left its vertex array bound
    const other = fake.gl.createVertexArray()!;
    cache.bindVertexArray(other);
    const gl = fake.gl as unknown as { POINTS: number };
    let at = -1;
    capture.run(() => { fake.gl.drawArrays(gl.POINTS, 0, 9); at = fake.log.length - 1; });
    expect(at).toBeGreaterThan(0);
    const s = stateAt(fake, at);
    expect(s.feedbackObject).toBe(fake.created('transformFeedback')[0]);
    expect(s.feedbackBuffer).toBe(record());
    expect([s.discard, s.active, s.vao]).toEqual([true, true, null]);
    expect(heldBuffers(s)).not.toContain(record());
    expect(fake.log.find((c) => c.name === 'beginTransformFeedback')!.args).toEqual([gl.POINTS]);
    expectNothingBound(fake);
  });

  it('a draw that throws is passed on with nothing left bound, and the next run works', () => {
    const { fake, capture } = captureRig();
    capture.ensure(9);
    expect(() => capture.run(() => { throw new Error('boom'); })).toThrow('boom');
    expectNothingBound(fake);
    const from = fake.log.length;
    let ran = 0;
    capture.run(() => { ran++; });
    expect(ran).toBe(1);
    expect(fake.count('beginTransformFeedback', from)).toBe(1);
    expect(fake.count('endTransformFeedback', from)).toBe(1);
    expectNothingBound(fake);
  });

  it('a lost context forgets the objects without a GL call; run does nothing until ensure makes new ones', () => {
    const { fake, capture } = captureRig();
    capture.ensure(9);
    const from = fake.log.length;
    capture.contextLost();
    expect(capture.vao).toBeNull();
    let ran = 0;
    capture.run(() => { ran++; });
    expect([ran, fake.log.length - from]).toEqual([0, 0]);
    capture.ensure(9);
    expect([fake.created('buffer').length, fake.created('vao').length, fake.created('transformFeedback').length]).toEqual([2, 2, 2]);
    capture.run(() => { ran++; });
    expect(ran).toBe(1);
  });

  it('dispose deletes the buffer, the vertex array and the feedback object', () => {
    const { fake, capture, record } = captureRig();
    capture.ensure(9);
    const vao = capture.vao, buffer = record();
    capture.dispose();
    expect(fake.deleted('buffer')).toEqual([buffer]);
    expect(fake.deleted('vao')).toEqual([vao]);
    expect(fake.deleted('transformFeedback')).toEqual(fake.created('transformFeedback'));
    expect(capture.vao).toBeNull();
    capture.dispose(); // again: nothing to delete
    expect(fake.deleted('buffer')).toHaveLength(1);
  });
});

// ---- the draw ----------------------------------------------------------------------------------------------------------------------------------------------------------------

const COVER = 9;

describe('look 9, ground cover', () => {
  it('is look 8 in every placement field, drawn by its own program, with far cards narrowing past 26 m; it is the default', () => {
    expect(GRASS_STYLES).toHaveLength(10);
    expect(GRASS_DEFAULT_STYLE).toBe(COVER);
    const eight = GRASS_STYLES[8]!, nine: GrassStyleDef = GRASS_STYLES[COVER]!;
    expect(nine).toEqual({ ...eight, name: 'ground cover', summary: nine.summary, program: 'grassCover', coverFarM: 26 });
    expect(GRASS_STYLES.slice(0, COVER).map((d) => d.coverFarM)).toEqual(Array.from({ length: 9 }, () => 0));
  });

  it('High gives it the 64 m reach; look 8 keeps its 32 m and takes 64 from the radius knob, for the paired runs', () => {
    const host = new GrassHost({ record: createGrassRecord() });
    host.frame({ effects: { ...NO_EFFECTS, grass: true } }, 'high');
    const radius = (style: number | null, knob: number | null): number => host.input(null, 1, style, null, null, null, knob)!.radiusM;
    expect([radius(null, null), radius(COVER, null), radius(8, null), radius(8, 64)]).toEqual([64, 64, 32, 64]);
  });

  it('is three programs: the capture, the draw and the pictures; only the capture depends on the receiver, and none declares u_tex (the pictures share its unit)', () => {
    const plain = grassProgramSources(['grassCover'], false), recv = grassProgramSources(['grassCover'], true);
    expect(plain.map((s) => s.name)).toEqual(['grassPlace', 'grassCover', 'grassBake']);
    expect(recv.map((s) => s.vertex !== plain.find((p) => p.name === s.name)!.vertex)).toEqual([true, false, false]);
    expect(plain.map((s) => s.fragment)).toEqual(recv.map((s) => s.fragment));
    for (const s of [...plain, ...recv]) expect(`${s.vertex}${s.fragment}`, s.name).not.toMatch(/\bu_tex\b/);
    expect(plain.map((s) => /\bu_plants\b/.test(s.fragment))).toEqual([false, true, false]);
  });

  it('walks a card\'s corners, turns, sways and seeds it with the card program\'s own text', () => {
    const card = grassCardVertex(false), draw = grassProgramSources(['grassCover'])[1]!.vertex;
    for (const [part, times] of [[GLSL_CARD_CORNER, 1], [GLSL_CARD_SWAY, 1], [GLSL_CARD_SEED, 3]] as const) { // the seed: cards, stones and gravel
      expect(part.length).toBeGreaterThan(20);
      expect(count(card, part), part).toBe(1);
      expect(count(draw, part), part).toBe(times);
    }
    expect(count(GLSL_CARD_CORNER, GLSL_CARD_YAW)).toBe(1);
    expect(count(draw, GLSL_CARD_YAW)).toBe(2); // the cards' corners and the solids
  });

  it('tilts the base of every card but today\'s tuft along the ground\'s slope (the corners are read back by acgl2-smoke-cover-looks.ts)', () => {
    const v = coverDrawSource().vertex, line = `if (kind != ${COVER_KIND.blades}u || layer0 != ${PLANT_PICTURES.short.first}.0) pos.y += dot(unpackHalf2x16(a_p1.z), right * ((uu - 0.5) * W));`;
    expect(v.split(line).length - 1).toBe(1);
    expect(v.indexOf('vec3 still = pos;')).toBeGreaterThan(v.indexOf(line));
  });

  it('narrows a far card from 0.75 to 1.25 times the far distance', () => {
    const width = glslFunction(GLSL_COVER_NARROW) as (w: number, dist: number, far: number) => number;
    expect([0, 19.5, 26, 32.5, 60].map((d) => +width(0.4, d, 26).toFixed(6))).toEqual([0.4, 0.4, 0.2, 0, 0]);
    const draw = grassProgramSources(['grassCover'])[1]!.vertex;
    expect(draw).toContain(GLSL_COVER_NARROW);
  });

  it('is costed for the link queue, graded like the cards, and in the real-compiler check with its grade twins', () => {
    for (const name of ['grassPlace', 'grassCover', 'grassBake']) expect(linkCostOf(name), name).not.toBe(LINK_DEFAULT_COST_MS);
    expect(['grassPlace', 'grassCover', 'grassBake'].map(hasGradeTwin)).toEqual([false, true, false]);
    const draw = grassProgramSources(['grassCover'])[1]!;
    expect(gradeTwinFragment(draw.fragment)).toContain('acGradeCore');
    expect(gradeTwinVivid(draw).fragment).toContain('acGradeSelect');
    const names = acgl2Programs().map((p) => p.name).filter((n) => n.startsWith('acgl2/full/grass') && /grass(Place|Cover)/.test(n));
    expect(names).toEqual(expect.arrayContaining(['acgl2/full/grassPlace', 'acgl2/full/grassPlace+receive', 'acgl2/full/grassCover', 'acgl2/full/grassCover+grade', 'acgl2/full/grassCover+vivid']));
    expect(acgl2Programs().some((p) => p.name === 'acgl2/grassBake')).toBe(true);
  });
});

// ---- GrassPass over the real programs on the fake context ----------------------------------------------------------------------------------------------------------------------

const BAKE_STAGES = Math.ceil(PLANT_LAYERS / PLANT_BAKE_PER_FRAME);

function passRig() {
  const fake = createFakeGl();
  const cache = new GlStateCache(fake.gl);
  const set = new ProgramSet(fake.gl, readCapabilities(fake.gl), grassProgramSources(['grassCard', 'grassShell', 'grassCover']));
  expect(set.finish()).toBeNull();
  const field: GrassFieldApi = { data: new Float32Array(GRASS_BLOCK_FLOATS), originVx: 5, originVz: 7, rebuilds: 0, update: () => true, updateCell: () => true };
  const executor = { applyPipeline: (p: { program: { handle: WebGLProgram } }) => { cache.useProgram(p.program.handle); } } as never;
  const pass = new GrassPass({ gl: fake.gl, cache, executor, field, program: (n = 'grass') => set.programs.get(n) ?? null, bindFrame() {} });
  /** Every window vertex of one terrain type and road flag, as the next repack finds it. */
  const vertices = (type: number, road: number): void => { for (let v = 0; v < GRASS_VTX_VEC4; v++) { field.data[v * 4 + 1] = grassDensityOfType(type); field.data[v * 4 + 2] = road; field.data[v * 4 + 3] = type; } };
  const handle = (name: string): unknown => set.programs.get(name as never)!.handle;
  const run = (style: number): { instances: number; draws: number; from: number } => {
    const from = fake.log.length;
    const input: GrassInput = { ...GRASS_DEFAULTS, timeSec: 3 };
    grassInputForStyle(style, input);
    const instances = pass.stage(input, [10, 5, 20], {} as GrassTerrainSource);
    return { instances, draws: pass.draw(4), from };
  };
  /** The program current at call `at` of the log. */
  const programAt = (at: number): unknown => fake.log.slice(0, at).filter((c) => c.name === 'useProgram').at(-1)?.args[0] ?? null;
  const indexes = (name: string, from: number): number[] => fake.log.flatMap((c, i) => (i >= from && c.name === name ? [i] : []));
  return { fake, cache, pass, run, handle, programAt, indexes, vertices, field };
}

describe('GrassPass drawing ground cover', () => {
  it('draws the pictures a few a frame and nothing of the look until they are all there', () => {
    const r = passRig();
    for (let i = 1; i < BAKE_STAGES; i++) {
      const out = r.run(COVER);
      expect([out.instances, out.draws], `stage ${i}`).toEqual([0, 0]);
      expect(r.fake.count('beginTransformFeedback', out.from) + r.fake.count('drawArraysInstanced', out.from)).toBe(0);
      expect(r.fake.count('drawArrays', out.from)).toBeGreaterThan(0); // pictures being drawn
    }
    const done = r.run(COVER);
    expect(done.draws).toBe(1);
    expect(done.instances).toBeGreaterThan(0);
  });

  it('captures the whole lattice with the rasteriser off, then makes one instanced draw of 18 vertices by the same count, and leaves no feedback object, discard or buffer bound', () => {
    const r = passRig();
    for (let i = 0; i < BAKE_STAGES; i++) r.run(COVER);
    const out = r.run(COVER);
    const gl = r.fake.gl as unknown as { POINTS: number; TRIANGLE_STRIP: number };
    const points = r.indexes('drawArrays', out.from), instanced = r.indexes('drawArraysInstanced', out.from);
    expect(points.map((i) => r.fake.log[i]!.args)).toEqual([[gl.POINTS, 0, out.instances]]);
    expect(instanced.map((i) => r.fake.log[i]!.args)).toEqual([[gl.TRIANGLE_STRIP, 0, 18, out.instances]]);
    const at = stateAt(r.fake, points[0]!);
    expect([at.discard, at.active, at.vao]).toEqual([true, true, null]);
    expect(r.programAt(points[0]!)).toBe(r.handle('grassPlace'));
    expect(r.programAt(instanced[0]!)).toBe(r.handle('grassCover'));
    const drawState = stateAt(r.fake, instanced[0]!);
    expect([drawState.discard, drawState.active, drawState.feedbackObject, drawState.feedbackBuffer]).toEqual([false, false, null, null]);
    expect(drawState.vao).not.toBeNull();
    const side = Math.sqrt(out.instances);
    expect(side).toBe(Math.round(side));
    const end = stateAt(r.fake);
    expect([end.feedbackObject, end.feedbackBuffer, end.discard, end.active]).toEqual([null, null, false, false]);
    // the draw reads the pictures from their unit, and is told where far cards start to narrow
    const unit = (r.fake.gl as unknown as { TEXTURE0: number }).TEXTURE0 + PLANT_PICTURE_UNIT;
    const boundOn = (upTo: number): unknown => { let u = -1, t: unknown = null; for (const c of r.fake.log.slice(0, upTo)) { if (c.name === 'activeTexture') u = c.args[0] as number; if (c.name === 'bindTexture' && u === unit) t = c.args[1]; } return t; };
    expect(boundOn(instanced[0]!)).toBe(r.fake.textures[0]);
    const vecs = r.fake.log.slice(out.from, instanced[0]!).filter((c) => c.name === 'uniform4fv' && (c.args[0] as { name?: string } | null)?.name === 'u_gS' && (c.args[0] as { program: unknown }).program === r.handle('grassCover'));
    expect(vecs).toHaveLength(1);
    expect((vecs[0]!.args[1] as Float32Array)[GRASS_S.coverFar]).toBe(26);
  });

  it('tells the capture whether the window holds road, bare rock or sand, worked out when the window is packed', () => {
    const r = passRig();
    for (let i = 0; i < BAKE_STAGES; i++) r.run(COVER);
    const told = (from: number): number => {
      const calls = r.fake.log.slice(from).filter((c) => c.name === 'uniform4fv' && (c.args[0] as { name?: string; program: unknown } | null)?.name === 'u_gS' && (c.args[0] as { program: unknown }).program === r.handle('grassPlace'));
      expect(calls).toHaveLength(1);
      return (calls[0]!.args[1] as Float32Array)[GRASS_S.coverExtra]!;
    };
    r.vertices(1, 0);
    expect(told(r.run(COVER).from)).toBe(0); // grass alone: today's gates, nothing more read
    r.vertices(1, 1);
    expect(told(r.run(COVER).from)).toBe(1); // a road
    r.vertices(13, 0);
    expect(told(r.run(COVER).from)).toBe(1); // bare rock
    r.vertices(15, 1);
    expect(told(r.run(COVER).from)).toBe(1); // a road over snow: the window is read, and the rule gives it nothing
  });

  it('where nothing can grow (an all snow window) nothing is captured or drawn once the pictures are made, and one plantable vertex brings both back', () => {
    const r = passRig();
    r.vertices(15, 0);
    let baked = 0;
    for (let i = 0; i < BAKE_STAGES; i++) baked += r.fake.count('drawArrays', r.run(COVER).from);
    expect(baked).toBeGreaterThan(0); // the pictures are made all the same
    const empty = (): void => {
      r.vertices(15, 0);
      const out = r.run(COVER);
      expect([out.instances, out.draws]).toEqual([0, 0]);
      expect(r.fake.count('beginTransformFeedback', out.from) + r.fake.count('drawArrays', out.from) + r.fake.count('drawArraysInstanced', out.from)).toBe(0);
    };
    empty();
    // one grass, road, rock or sand vertex
    for (const [type, road, density] of [[1, 0, 1], [15, 1, 0], [13, 0, 0], [10, 0, 0]] as const) {
      empty();
      r.field.data[40 * 4 + 1] = density; r.field.data[40 * 4 + 2] = road; r.field.data[40 * 4 + 3] = type;
      const back = r.run(COVER);
      expect(back.draws, `type ${type} road ${road}`).toBe(1);
      expect(r.fake.count('beginTransformFeedback', back.from), `type ${type} road ${road}`).toBe(1);
      expect(r.fake.count('drawArraysInstanced', back.from), `type ${type} road ${road}`).toBe(1);
    }
  });

  it('the view test\'s reach covers the largest patch a road point can move to', () => {
    const vertex = coverPlaceSource(false).vertex;
    expect(vertex).toContain(`d = ${COVER_MOVE_M.min} + ${COVER_MOVE_M.span} * u01(gHash(h0 ^ uint(i + 901)))`);
    expect(vertex).toContain(`size = vec2(0.1, ${COVER_GRAVEL_WIDTH_M.base} + ${COVER_GRAVEL_WIDTH_M.span} * b)`);
    const largest = COVER_MOVE_M.min + COVER_MOVE_M.span + (COVER_GRAVEL_WIDTH_M.base + COVER_GRAVEL_WIDTH_M.span) * Math.SQRT1_2;
    const reach = GRASS_STYLES[COVER]!.cardWidthM + 3 * GRASS_STYLES[COVER]!.heightM;
    expect(largest).toBeCloseTo(1.35, 2);
    expect(reach).toBeCloseTo(1.54, 2);
    expect(largest).toBeLessThan(reach);
  });

  it('look 8 still draws with the card program and no capture, and no picture is drawn for it', () => {
    const r = passRig();
    const out = r.run(8);
    expect(out.draws).toBe(1);
    expect(r.fake.count('beginTransformFeedback')).toBe(0);
    expect(r.fake.textures).toHaveLength(0);
    expect(r.programAt(r.indexes('drawArraysInstanced', out.from)[0]!)).toBe(r.handle('grassCard'));
  });

  it('every look keeps its own program when the looks change back and forth', () => {
    const r = passRig();
    for (let i = 0; i < BAKE_STAGES; i++) r.run(COVER);
    for (const [style, name] of [[6, 'grassShell'], [COVER, 'grassCover'], [8, 'grassCard'], [COVER, 'grassCover']] as const) {
      const out = r.run(style);
      expect(r.programAt(r.indexes('drawArraysInstanced', out.from)[0]!), `look ${style}`).toBe(r.handle(name));
    }
  });

  it('a lost context in the middle of the pictures draws every one again; dispose frees the pictures and the capture', () => {
    const r = passRig();
    r.run(COVER); r.run(COVER);
    r.pass.contextLost();
    for (let i = 1; i < BAKE_STAGES; i++) expect(r.run(COVER).draws, `stage ${i}`).toBe(0);
    expect(r.run(COVER).draws).toBe(1);
    r.pass.contextLost(); // after the capture exists
    for (let i = 0; i < BAKE_STAGES; i++) r.run(COVER);
    expect(r.fake.created('transformFeedback')).toHaveLength(2);
    r.pass.dispose();
    expect(r.fake.deleted('transformFeedback')).toEqual([r.fake.created('transformFeedback')[1]]);
    expect(r.fake.deleted('texture')).toEqual([r.fake.textures.at(-1)]);
  });
});

// ---- through the core --------------------------------------------------------------------------------------------------------------------------------------------------------

/** One flat block of grass, for every block of the core's world (which has none loaded: nothing grows where nothing is, and then ground cover captures nothing). */
const MEADOW = { heights: new Array<number>(81).fill(1), terrain: new Array<number>(81).fill(1 << 2) };
function session() {
  const r = rig();
  r.w.grassTerrain = () => MEADOW;
  const target = { framebuffer: null, width: 640, height: 480 } as never;
  const run = (style: number | null): number => {
    const from = r.fake.log.length;
    let grass: GrassInput | null = null;
    if (style !== null) { grass = { ...GRASS_DEFAULTS, timeSec: 1 }; grassInputForStyle(style, grass); }
    r.a.beginFrame({ ...frame([30, 5, 20]), grass }); r.a.drawOpaque(target); r.a.drawAlpha(target);
    return from;
  };
  const drawing = (style: number): void => { for (let i = 0; i < BAKE_STAGES + 3; i++) run(style); expect(r.a.grassStats?.instances ?? 0).toBeGreaterThan(0); };
  return { r, run, drawing };
}

describe('ground cover through the core', () => {
  for (const [what, method] of [['the capture', 'beginTransformFeedback'], ['a picture', 'framebufferTextureLayer']] as const) {
    it(`a throw in ${what} turns the grass off once, frees what it had, and the world draws on`, () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const s = session();
        s.run(null); s.run(null);
        const world = s.run(null);
        const worldDraws = s.r.fake.count('drawElements', world) + s.r.fake.count('drawElementsInstanced', world);
        if (method === 'beginTransformFeedback') s.drawing(COVER);
        else s.run(COVER); // the programs compile; the next frame draws pictures
        (s.r.fake.gl as unknown as Record<string, () => never>)[method] = () => { throw new Error('boom'); };
        s.run(COVER); s.run(COVER);
        const after = s.run(COVER);
        expect(warn.mock.calls.filter((c) => String(c[0]).includes('grass disabled'))).toHaveLength(1);
        expect(s.r.a.grassProgramFailure).toContain('boom');
        expect(s.r.a.grassDrawing).toBe(false);
        expect(s.r.a.health.ok).toBe(true);
        expect(s.r.fake.count('drawElements', after) + s.r.fake.count('drawElementsInstanced', after)).toBe(worldDraws);
        expect(s.r.fake.count('drawArraysInstanced', after)).toBe(0);
        const state = stateAt(s.r.fake);
        expect([state.feedbackObject, state.feedbackBuffer, state.discard, state.active]).toEqual([null, null, false, false]);
        expect(s.r.fake.deleted('transformFeedback')).toHaveLength(s.r.fake.created('transformFeedback').length);
      } finally { warn.mockRestore(); }
    });
  }

  it('frames that stop asking free the pictures and the capture, and asking again starts over; so does a restored context', () => {
    const s = session();
    s.drawing(COVER);
    const plants = s.r.fake.textures.at(-1)!;
    s.run(null);
    expect(s.r.fake.deleted('transformFeedback')).toHaveLength(1);
    expect(s.r.fake.deleted('texture')).toContain(plants);
    s.drawing(COVER);
    expect(s.r.fake.created('transformFeedback')).toHaveLength(2);
    s.r.a.restoreContext();
    s.drawing(COVER);
    expect(s.r.fake.created('transformFeedback')).toHaveLength(3);
    const last = s.run(COVER);
    expect(s.r.fake.count('beginTransformFeedback', last)).toBe(1);
    expect(s.r.fake.count('drawArraysInstanced', last)).toBe(1);
  });

  it('GL calls a settled frame adds over the frame without grass: look 9 costs no more than this', () => {
    const calls = (style: number | null): number => {
      const s = session();
      for (let i = 0; i < BAKE_STAGES + 5; i++) s.run(style);
      const from = s.run(style);
      return s.r.fake.log.length - from;
    };
    const off = calls(null), cards = calls(8), cover = calls(COVER);
    console.log(`GL calls a frame: no grass ${off}, look 8 +${cards - off}, look 9 +${cover - off}`);
    expect(cover - off).toBeLessThanOrEqual(LOOK_9_CALLS);
    expect(cards).toBeGreaterThan(off);
  });
});

/** The capture (program, block, uniforms, feedback object and buffer, rasteriser off, begin, draw, end, unbind) and the draw; look 8 is the draw alone. */
const LOOK_9_CALLS = 22;

describe('the programs', () => {
  it('ground cover is a style program of its own with its own bit', () => {
    expect(GRASS_PROGRAM_BITS.grassCover).toBe(16);
    expect(GRASS_PROGRAM_ORDER.at(-1)).toBe('grassCover');
    expect(grassProgramsOfMask(16)).toEqual(['grassCover']);
  });

  it('the real-compiler check links the capture program with its varyings, with and without the shadow receiver', () => {
    const place = acgl2Programs().filter((p) => p.name.includes('/grassPlace'));
    expect(place.map((p) => p.name)).toEqual(['acgl2/full/grassPlace', 'acgl2/full/grassPlace+receive', 'acgl2/narrow/grassPlace', 'acgl2/narrow/grassPlace+receive']);
    for (const p of place) expect(p.feedback).toEqual(COVER_FEEDBACK);
    expect(place[1]!.vertex).not.toBe(place[0]!.vertex);
  });
});
