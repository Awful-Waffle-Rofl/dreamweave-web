/**
 * Ground cover (docs/superpowers/specs/2027-01-01-ground-cover-design.md): today's grass with each plant worked out ONCE per frame into a buffer by transform feedback (`grassPlace`, shaders/groundCover.ts,
 * driven by grass/CoverCapture.ts) instead of once per corner of its cards. What is run here: the text the capture shares with the card program, the record layout, and the capture's GL state on the fake
 * context. That the capture works out the same numbers as the card program is read back from a real context (tools/lib/acgl2-smoke-cover.ts, run by tools/acgl2-gl-smoke.ts).
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { CoverCapture } from '../packages/acgl2/src/grass/CoverCapture.js';
import { GRASS_PROGRAM_BITS, GRASS_PROGRAM_ORDER, grassProgramsOfMask } from '../packages/acgl2/src/grass/contract.js';
import { COVER_ATTRIBS, COVER_FEEDBACK, COVER_POINT_BYTES, coverPlaceSource } from '../packages/acgl2/src/shaders/groundCover.js';
import { GLSL_CARD_HEIGHT, GLSL_CARD_LEAN_ANGLE, GLSL_CARD_LEAN_SHARE, grassCardColour, grassCardLight, grassCardPlant, grassCardVertex } from '../packages/acgl2/src/shaders/grassStyles.js';
import { acgl2Programs } from '../tools/lib/glsl-check-acgl2.ts';
import { createFakeGl, type FakeGl } from './_harness/acgl2FakeGl.ts';

const count = (text: string, part: string): number => text.split(part).length - 1;

describe('the plant the capture works out is the card program\'s own text', () => {
  it('the placement takes the lattice index as its one parameter', () => {
    const card = grassCardPlant('gl_InstanceID'), capture = grassCardPlant('gl_VertexID');
    expect(count(card, 'gl_InstanceID')).toBe(2);
    expect(capture).toBe(card.split('gl_InstanceID').join('gl_VertexID'));
    // it is the whole placement, from the hash to the ground under the point
    for (const part of ['uint h0 = gHash2(wt);', 'rel += varyPoint(', 'grassGroundKeep(', 'float grow = grassGrow(dist, endD, band);', 'vec3 nrm = ', 'vec4 vNear = ']) expect(count(card, part), part).toBe(1);
  });

  for (const receive of [false, true]) {
    it(`placement, height, lean, light and colour are in both programs (receiver ${receive ? 'on' : 'off'})`, () => {
      const card = grassCardVertex(receive), capture = coverPlaceSource(receive).vertex;
      expect(count(card, grassCardPlant('gl_InstanceID'))).toBe(1);
      expect(count(capture, grassCardPlant('gl_VertexID'))).toBe(1);
      expect(capture).not.toContain('gl_InstanceID');
      for (const part of [GLSL_CARD_HEIGHT, GLSL_CARD_LEAN_ANGLE, GLSL_CARD_LEAN_SHARE]) {
        expect(part.length).toBeGreaterThan(20);
        expect(count(card, part), part).toBe(1);
        expect(count(capture, part), part).toBe(1);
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
