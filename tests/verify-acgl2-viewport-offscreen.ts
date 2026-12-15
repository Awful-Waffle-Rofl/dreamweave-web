/**
 * @ac/acgl2 offscreen viewport target (A4.8c.1): `vp.offscreen(width, height)` -> `{ target, read(into) }`. What the GL receives on the fake context (the real-pixel
 * counterpart is the "viewport offscreen" scenario of tools/acgl2-gl-smoke.ts): the framebuffer and its two renderbuffers, their life (kept across same-size calls,
 * given back on a size change, built again after a lost context, dead after dispose), the draw into them (whole target as the rect, display-encoded colour, a
 * transparent clear, coverage alpha) and the readback (top row first, into a caller-owned buffer, nothing allocated).
 */
import { describe, expect, it } from 'vitest';
import { creatureEntryInto } from '../packages/acgl2/src/index.js';
import type { Acgl2ViewportLike, Acgl2ViewportSetLike } from '../packages/renderer/src/dreamweave/acgl2/creatureViews.js';
import { imageBlend } from '../packages/acgl2/src/world/ViewportOffscreen.js';
import type { ProgramSet } from '../packages/acgl2/src/gl/ProgramSet.js';
import { CELL_PIPELINE_OF, PIPE_MESH_ADD_ONE, PIPE_MESH_ALPHA, PIPE_MESH_ALPHA_ADD, PIPE_MESH_CLIP, PIPE_MESH_INVALPHA, PIPE_MESH_INVALPHA_ADD, makeStandardPipelines } from '../packages/acgl2/src/draw/Pipelines.js';
import { ALPHA_GFX, OPAQUE_GFX, callsOf, lastFrameBlock, viewportRig } from './_harness/acgl2ViewportRig.ts';

const RECT = { x: 40, y: 30, width: 200, height: 100 };
const FRAME_OUTPUT_SRGB = 34;

function rig(gfx = OPAQUE_GFX, init: { outputSrgb?: boolean; clearColor?: [number, number, number, number] } = {}) {
  const v = viewportRig();
  const vp = v.make({ rect: RECT, ...init });
  vp.setCamera([0.24, -2.7, 0.88], 0);
  vp.setLight([0.3, -1.9, 0.65], 2);
  const h = vp.objects.create({ setupId: gfx });
  expect(h).toBeGreaterThanOrEqual(0);
  vp.objects.setPose(h, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
  const fake = v.r.fake;
  // the core's own startup self-check makes and deletes a framebuffer: count from here
  const c0 = { fb: fake.created('framebuffer').length, rb: fake.created('renderbuffer').length, dfb: fake.deleted('framebuffer').length, drb: fake.deleted('renderbuffer').length };
  const base = (kind: string, deleted: boolean): number => (kind === 'framebuffer' ? (deleted ? c0.dfb : c0.fb) : deleted ? c0.drb : c0.rb);
  const made = (kind: string): unknown[] => fake.created(kind).slice(base(kind, false));
  const freed = (kind: string): unknown[] => fake.deleted(kind).slice(base(kind, true));
  return { v, vp, h, fake, gl: v.r.a.gl, made, freed };
}

describe('Viewport.offscreen: the GL objects', () => {
  it('builds the render framebuffer (RGBA8 colour + DEPTH_COMPONENT24) and the read framebuffer (RGBA8 colour) of the asked size, checks both, and leaves no framebuffer bound', () => {
    const { vp, fake, gl, made, freed } = rig();
    const from = fake.log.length;
    const off = vp.offscreen(48, 32);
    const log = fake.since(from);
    expect(made('framebuffer')).toHaveLength(2);
    expect(made('renderbuffer')).toHaveLength(3);
    expect(callsOf(log, 'renderbufferStorage').map((c) => c.args)).toEqual([[gl.RENDERBUFFER, gl.RGBA8, 48, 32], [gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, 48, 32], [gl.RENDERBUFFER, gl.RGBA8, 48, 32]]);
    expect(callsOf(log, 'framebufferRenderbuffer').map((c) => [c.args[1], c.args[2]])).toEqual([[gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER], [gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER], [gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER]]);
    expect(callsOf(log, 'checkFramebufferStatus')).toHaveLength(2);
    const binds = callsOf(log, 'bindFramebuffer');
    expect(binds[binds.length - 1].args[1]).toBeNull(); // the build put the default framebuffer back
    expect(off.width).toBe(48); expect(off.height).toBe(32);
    expect(off.target.framebuffer).toBe(made('framebuffer')[0]);
    expect(off.target.image).toBe(true);
  });

  it('keeps the objects across same-size calls (the same object, no GL call) and gives them back for another size', () => {
    const { vp, fake, made, freed } = rig();
    const a = vp.offscreen(48, 32);
    const from = fake.log.length;
    expect(vp.offscreen(48, 32)).toBe(a);
    expect(fake.since(from)).toHaveLength(0);
    const b = vp.offscreen(64, 64);
    expect(b).not.toBe(a);
    expect(freed('framebuffer')).toHaveLength(2);
    expect(freed('renderbuffer')).toHaveLength(3);
    expect(made('framebuffer')).toHaveLength(4);
    // a stale target never falls through to the canvas (framebuffer null): it throws
    expect(() => a.target.framebuffer).toThrow(/replaced|disposed/);
    expect(() => a.read(new Uint8Array(48 * 32 * 4))).toThrow(/replaced|disposed/);
    expect(() => vp.render(a.target)).toThrow(/replaced|disposed/);
  });

  it('refuses a size that is not a positive integer and an incomplete framebuffer (and leaks nothing on that)', () => {
    const { vp, fake, made, freed } = rig();
    for (const [w, h] of [[0, 8], [8, 0], [-1, 8], [8.5, 8], [Number.NaN, 8]] as Array<[number, number]>) expect(() => vp.offscreen(w, h)).toThrow(/positive integer/);
    expect(made('framebuffer')).toHaveLength(0);
    fake.setOptions({ incompleteFramebuffer: true });
    expect(() => vp.offscreen(8, 8)).toThrow(/incomplete/);
    expect(freed('framebuffer')).toHaveLength(1);
    expect(freed('renderbuffer')).toHaveLength(2);
    fake.setOptions({ incompleteFramebuffer: false });
    expect(() => vp.offscreen(8, 8)).not.toThrow(); // not sticky
  });

  it('after a lost context the next use builds new objects (the old ones are not deleted: they belong to the lost context); the target object is the same', () => {
    const { vp, fake, made, freed } = rig();
    const off = vp.offscreen(16, 16);
    const first = off.target.framebuffer;
    const into = new Uint8Array(16 * 16 * 4).fill(7);
    vp.contextLost();
    expect(freed('framebuffer')).toHaveLength(0);
    expect(off.read(into)).toBe(false);          // nothing to read until something drew
    expect(into.every((x) => x === 7)).toBe(true); // untouched
    const again = off.target.framebuffer;         // what `render` reads first
    expect(again).not.toBe(first);
    expect(made('framebuffer')).toHaveLength(4);
    expect(vp.offscreen(16, 16)).toBe(off);
    expect(off.read(into)).toBe(true);
  });

  it('dispose of the viewport gives the objects back and kills the target', () => {
    const { vp, fake, made, freed } = rig();
    const off = vp.offscreen(8, 8);
    vp.dispose();
    expect(freed('framebuffer')).toHaveLength(2);
    expect(freed('renderbuffer')).toHaveLength(3);
    expect(() => off.target.framebuffer).toThrow();
    expect(() => vp.offscreen(8, 8)).toThrow(/disposed/);
  });
});

describe('Viewport.render into an offscreen target', () => {
  it('draws into the target\'s framebuffer, with the whole target as viewport and scissor (the viewport\'s own rect is ignored), the aspect of the target, and clears colour to transparent', () => {
    const { vp, fake, gl, made, freed } = rig();
    const off = vp.offscreen(48, 32);
    const from = fake.log.length;
    vp.render(off.target);
    const log = fake.since(from);
    const bind = callsOf(log, 'bindFramebuffer').find((c) => c.args[0] === gl.DRAW_FRAMEBUFFER)!;
    expect(bind.args[1]).toBe(made('framebuffer')[0]);
    expect(callsOf(log, 'viewport')[0].args).toEqual([0, 0, 48, 32]);
    expect(callsOf(log, 'scissor')[0].args).toEqual([0, 0, 48, 32]);
    expect(callsOf(log, 'clearColor')[0].args).toEqual([0, 0, 0, 0]);
    expect(callsOf(log, 'clear')[0].args[0]).toBe(gl.DEPTH_BUFFER_BIT | gl.COLOR_BUFFER_BIT);
    expect(vp.lastFrame.aspect).toBe(48 / 32);
    expect(callsOf(log, 'drawElements').length).toBeGreaterThan(0);
  });

  it('a viewport clear colour wins over the transparent default', () => {
    const { vp, fake } = rig(OPAQUE_GFX, { clearColor: [0.1, 0.2, 0.3, 1] });
    const off = vp.offscreen(8, 8);
    const from = fake.log.length;
    vp.render(off.target);
    expect(callsOf(fake.since(from), 'clearColor')[0].args).toEqual([0.1, 0.2, 0.3, 1]);
  });

  it('the colour is display-encoded whatever the viewport\'s outputSrgb says (an image target is not a linear one); a canvas render still honours it', () => {
    const { vp, fake } = rig(OPAQUE_GFX, { outputSrgb: false });
    const off = vp.offscreen(8, 8);
    let from = fake.log.length;
    vp.render(off.target);
    expect(lastFrameBlock(fake.since(from))![FRAME_OUTPUT_SRGB]).toBe(1);
    from = fake.log.length;
    vp.render({ framebuffer: null });
    expect(lastFrameBlock(fake.since(from))![FRAME_OUTPUT_SRGB]).toBe(0);
  });

  it('alpha is coverage: a source-alpha blend gets ONE / ONE_MINUS_SRC_ALPHA on the alpha channel in an image target, and the canvas path keeps the colour factors', () => {
    const { vp, fake, gl } = rig(ALPHA_GFX);
    const off = vp.offscreen(8, 8);
    let from = fake.log.length;
    vp.render(off.target);
    expect(callsOf(fake.since(from), 'blendFuncSeparate').map((c) => c.args)).toContainEqual([gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA]);
    from = fake.log.length;
    vp.render({ framebuffer: null });
    const canvas = callsOf(fake.since(from), 'blendFuncSeparate').map((c) => c.args);
    expect(canvas).toContainEqual([gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA]);
    expect(canvas).not.toContainEqual([gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA]);
  });

  it('a canvas render after an image render is unchanged: the rect, a depth-only clear', () => {
    const { vp, fake, gl, made, freed } = rig();
    const off = vp.offscreen(48, 32);
    vp.render(off.target);
    const from = fake.log.length;
    vp.render({ framebuffer: null });
    const log = fake.since(from);
    expect(callsOf(log, 'viewport')[0].args).toEqual([40, 30, 200, 100]);
    expect(callsOf(log, 'clear')[0].args[0]).toBe(gl.DEPTH_BUFFER_BIT);
    expect(callsOf(log, 'clearColor')).toHaveLength(0);
  });
});

describe('OffscreenView.read', () => {
  it('flips on the GPU, then reads the whole picture from the read framebuffer as RGBA bytes and puts the read framebuffer back to the default', () => {
    const { vp, fake, gl, made } = rig();
    const off = vp.offscreen(4, 3);
    vp.render(off.target);
    const from = fake.log.length;
    expect(off.read(new Uint8Array(4 * 3 * 4))).toBe(true);
    const log = fake.since(from);
    const [renderFb, readFb] = made('framebuffer');
    expect(callsOf(log, 'bindFramebuffer').map((c) => c.args)).toEqual([
      [gl.READ_FRAMEBUFFER, renderFb], [gl.DRAW_FRAMEBUFFER, readFb], [gl.DRAW_FRAMEBUFFER, null], [gl.READ_FRAMEBUFFER, readFb], [gl.READ_FRAMEBUFFER, null]]);
    expect(callsOf(log, 'blitFramebuffer').map((c) => c.args)).toEqual([[0, 0, 4, 3, 0, 3, 4, 0, gl.COLOR_BUFFER_BIT, gl.NEAREST]]); // dst rows turned over: top row first
    const names = log.map((c) => c.name);
    expect(names.indexOf('readPixels')).toBeGreaterThan(names.indexOf('blitFramebuffer'));
    const rp = callsOf(log, 'readPixels')[0];
    expect(rp.args.slice(0, 6)).toEqual([0, 0, 4, 3, gl.RGBA, gl.UNSIGNED_BYTE]);
  });

  it('the rows arrive top first from the GPU: the bytes are delivered exactly as readPixels wrote them (no CPU row swap), an odd row count and a buffer larger than the picture included', () => {
    const { vp, fake } = rig();
    const off = vp.offscreen(3, 4);
    vp.render(off.target);
    const px = new Uint8Array(3 * 4 * 4);
    for (let y = 0; y < 4; y++) for (let i = 0; i < 12; i++) px[y * 12 + i] = i % 4 === 3 ? 255 : y * 16 + i;
    fake.setOptions({ readPixelsBytes: Array.from(px) });
    const into = new Uint8Array(3 * 4 * 4);
    expect(off.read(into)).toBe(true);
    expect(Array.from(into)).toEqual(Array.from(px));
    const odd = vp.offscreen(1, 3);
    vp.render(odd.target);
    fake.setOptions({ readPixelsBytes: [1, 1, 1, 255, 2, 2, 2, 255, 3, 3, 3, 255] });
    const big = new Uint8Array(16).fill(9);
    expect(odd.read(big)).toBe(true);
    expect(Array.from(big)).toEqual([1, 1, 1, 255, 2, 2, 2, 255, 3, 3, 3, 255, 9, 9, 9, 9]);
  });

  it('a buffer at an odd byte offset (no 32-bit view) un-premultiplies the same way as an aligned one', () => {
    const { vp, fake } = rig();
    const off = vp.offscreen(2, 1);
    vp.render(off.target);
    fake.setOptions({ readPixelsBytes: [64, 32, 16, 128, 1, 2, 3, 255] });
    const backing = new Uint8Array(8 + 1);
    const odd = backing.subarray(1, 9);
    expect(off.read(odd)).toBe(true);
    expect(Array.from(odd)).toEqual([128, 64, 32, 128, 1, 2, 3, 255]);
    const aligned = new Uint8Array(8);
    expect(off.read(aligned)).toBe(true);
    expect(Array.from(aligned)).toEqual(Array.from(odd));
  });

  it('refuses a buffer smaller than the picture', () => {
    const { vp } = rig();
    const off = vp.offscreen(4, 4);
    expect(() => off.read(new Uint8Array(4 * 4 * 4 - 1))).toThrow(RangeError);
  });

  it('returns false and leaves the buffer alone while the context is lost (before the restore event that rebuilds the target)', () => {
    const { vp, fake } = rig();
    const off = vp.offscreen(2, 2);
    vp.render(off.target);
    fake.setOptions({ readPixelsBytes: [7, 7, 7, 255, 7, 7, 7, 255, 7, 7, 7, 255, 7, 7, 7, 255], contextLost: true });
    const into = new Uint8Array(16).fill(5);
    const from = fake.log.length;
    expect(off.read(into)).toBe(false);
    expect(Array.from(into)).toEqual(new Array(16).fill(5));
    expect(callsOf(fake.since(from), 'readPixels')).toHaveLength(0);
    fake.setOptions({ contextLost: false });
    expect(off.read(into)).toBe(true);
    expect(into[0]).toBe(7);
  });

  it('un-premultiplies where a surface blended: the GL colour (64,32,16) at alpha 128 reads back as straight (128,64,32,128); opaque and empty pixels pass through; channels cap at 255', () => {
    const { vp, fake } = rig();
    const off = vp.offscreen(4, 1);
    vp.render(off.target);
    fake.setOptions({ readPixelsBytes: [64, 32, 16, 128, 10, 20, 30, 255, 9, 9, 9, 0, 200, 0, 1, 100] });
    const into = new Uint8Array(16);
    expect(off.read(into)).toBe(true);
    expect(Array.from(into)).toEqual([128, 64, 32, 128, 10, 20, 30, 255, 9, 9, 9, 0, 255, 0, 3, 100]);
  });

  it('accepts an ImageData\'s Uint8ClampedArray (read through a view of the same memory) and fills it the same way', () => {
    const { vp, fake } = rig();
    const off = vp.offscreen(2, 1);
    vp.render(off.target);
    fake.setOptions({ readPixelsBytes: [64, 32, 16, 128, 1, 2, 3, 255] });
    const into = new Uint8ClampedArray(8);
    expect(off.read(into)).toBe(true);
    expect(Array.from(into)).toEqual([128, 64, 32, 128, 1, 2, 3, 255]);
    expect(off.read(into)).toBe(true); // the second read of the same buffer reuses the view
    expect(Array.from(into)).toEqual([128, 64, 32, 128, 1, 2, 3, 255]);
  });
});

describe('the host seam\'s structural interfaces against the real core', () => {
  it('a real Viewport satisfies Acgl2ViewportLike and the real ViewportSet satisfies Acgl2ViewportSetLike (a compile-time check: a rename in the core fails tsc here)', () => {
    const { vp, v } = rig();
    const asView: Acgl2ViewportLike = vp;
    const asSet: Acgl2ViewportSetLike = v.r.a.viewports!;
    expect(asView).toBe(vp);
    expect(typeof asSet.create).toBe('function');
  });
});

describe('Viewport.placeAtOrigin (the host seam\'s pose call)', () => {
  it('poses the object with the entry creatureEntryInto gives at the origin for the heading, and the frames it was handed', () => {
    const { vp, h } = rig();
    const seen: Array<{ entry: number[]; frames: unknown }> = [];
    const real = vp.objects.setPose.bind(vp.objects);
    vp.objects.setPose = (hh, entry, frames) => { seen.push({ entry: Array.from(entry as ArrayLike<number>), frames }); return real(hh, entry, frames); };
    const frames = [null];
    expect(vp.placeAtOrigin(h, 191.3679, frames)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].entry).toEqual(Array.from(creatureEntryInto(new Float64Array(16), [0, 0, 0], 191.3679)));
    expect(seen[0].frames).toBe(frames);
    vp.placeAtOrigin(h, 90);
    expect(seen[1].entry).toEqual(Array.from(creatureEntryInto(new Float64Array(16), [0, 0, 0], 90)));
    // by hand, independent of creatureEntryInto: the entry's third column is where the model's forward axis (renderer +Z, AC +y) goes: heading 90 turns it to AC +x,
    // 180 to AC -y (Frame::set_heading), and the position stays at the origin
    const forward = (e: number[]) => [e[8], e[9], e[10]];
    expect(forward(seen[1].entry)[0]).toBeCloseTo(1, 12); expect(forward(seen[1].entry)[1]).toBe(0); expect(forward(seen[1].entry)[2]).toBeCloseTo(0, 12);
    vp.placeAtOrigin(h, 180);
    expect(forward(seen[2].entry)[0]).toBeCloseTo(0, 12); expect(forward(seen[2].entry)[2]).toBeCloseTo(-1, 12);
    expect([seen[2].entry[12], seen[2].entry[13], seen[2].entry[14], seen[2].entry[15]]).toEqual([0, 0, 0, 1]);
    expect(vp.placeAtOrigin(h + 1000, 0)).toBe(false); // a dead handle
  });
});

const CELL_TO_MESH = new Map<number, number>([PIPE_MESH_CLIP, PIPE_MESH_ALPHA, PIPE_MESH_ALPHA_ADD, PIPE_MESH_ADD_ONE, PIPE_MESH_INVALPHA, PIPE_MESH_INVALPHA_ADD].map((m) => [CELL_PIPELINE_OF[m], m]));

describe('imageBlend: the alpha factors of an image target, per pipeline of the standard table', () => {
  const programs = { get: () => ({}), programs: new Map() } as unknown as ProgramSet;
  it('every blended pipeline: the factors an image target wants (source-alpha and clip premultiply the colour, additive-only adds no coverage; inverse-alpha is NOT modelled and keeps the colour factors)', () => {
    const { gl } = rig();
    const table = makeStandardPipelines(gl, programs);
    const want = new Map<number, [number, number, number, number]>([
      [PIPE_MESH_CLIP, [gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA]],
      [PIPE_MESH_ALPHA, [gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA]],
      [PIPE_MESH_ALPHA_ADD, [gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE]],
      [PIPE_MESH_ADD_ONE, [gl.ONE, gl.ONE, gl.ZERO, gl.ONE]],
      [PIPE_MESH_INVALPHA, [gl.ONE_MINUS_SRC_ALPHA, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.SRC_ALPHA]],
      [PIPE_MESH_INVALPHA_ADD, [gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE]],
    ]);
    let blended = 0;
    table.forEach((p, i) => {
      if (p === undefined || p.blend === null) return;
      blended++;
      const b = imageBlend(gl, p.blend);
      const w = want.get(i) ?? want.get(CELL_TO_MESH.get(i) ?? -1);
      expect(w, `pipeline ${i} has an expectation`).toBeDefined();
      expect([b.src, b.dst, b.srcA ?? b.src, b.dstA ?? b.dst], `pipeline ${i}`).toEqual(w);
    });
    expect(blended).toBe(12); // six mesh blends and their six cell twins
  });

  it('invariant: in an image target every blended pipeline either premultiplies its colour (colour factor SRC_ALPHA, so `read`\'s un-premultiply returns the straight colour), or adds no coverage (alpha factor ZERO on the source), or is listed as NOT modelled', () => {
    const { gl } = rig();
    const table = makeStandardPipelines(gl, programs);
    const notModelled = new Set<number>([PIPE_MESH_INVALPHA, PIPE_MESH_INVALPHA_ADD, CELL_PIPELINE_OF[PIPE_MESH_INVALPHA], CELL_PIPELINE_OF[PIPE_MESH_INVALPHA_ADD]]);
    let checked = 0;
    table.forEach((p, i) => {
      if (p === undefined || p.blend === null || notModelled.has(i)) return;
      checked++;
      const b = imageBlend(gl, p.blend);
      const premultiplied = b.src === gl.SRC_ALPHA;
      const addsNoCoverage = (b.srcA ?? b.src) === gl.ZERO;
      expect(premultiplied || addsNoCoverage, `pipeline ${i}: colour factor ${b.src}, alpha factor ${b.srcA ?? b.src}`).toBe(true);
    });
    expect(checked).toBe(8); // clip, alpha, alpha-add, add-one and their four cell twins
  });
});

describe('OffscreenView multisampling (the retail client\'s antialiased edges; the real-pixel counterpart is the smoke page\'s "viewport offscreen: MSAA" scenario)', () => {
  function msRig(samples: number) {
    const r = rig();
    r.fake.setOptions({ maxSamples: samples });
    return r;
  }

  it('MAX_SAMPLES 4: the render target is a 4-sample colour + depth renderbuffer pair, and a single-sample colour renderbuffer is the resolve target', () => {
    const r = msRig(8);
    const from = r.fake.log.length;
    const off = r.vp.offscreen(48, 32);
    const log = r.fake.since(from);
    const gl = r.gl;
    expect(callsOf(log, 'renderbufferStorageMultisample').map((c) => c.args)).toEqual([[gl.RENDERBUFFER, 4, gl.RGBA8, 48, 32], [gl.RENDERBUFFER, 4, gl.DEPTH_COMPONENT24, 48, 32]]);
    expect(callsOf(log, 'renderbufferStorage').map((c) => c.args)).toEqual([[gl.RENDERBUFFER, gl.RGBA8, 48, 32], [gl.RENDERBUFFER, gl.RGBA8, 48, 32]]); // the resolve colour, the read colour
    expect(r.made('framebuffer')).toHaveLength(3);
    expect(r.made('renderbuffer')).toHaveLength(4);
    expect(callsOf(log, 'checkFramebufferStatus')).toHaveLength(3);
    expect(off.target.framebuffer).toBe(r.made('framebuffer')[0]); // a render draws into the multisample framebuffer
  });

  it('the sample count is the context\'s when it has fewer than 4', () => {
    const r = msRig(2);
    const from = r.fake.log.length;
    r.vp.offscreen(16, 16);
    expect(callsOf(r.fake.since(from), 'renderbufferStorageMultisample').map((c) => c.args[1])).toEqual([2, 2]);
  });

  it('read resolves BEFORE it reads: a COLOR blit of the whole target from the multisample framebuffer into the resolve framebuffer, the flipping blit into the read framebuffer, then readPixels from that one', () => {
    const r = msRig(4);
    const off = r.vp.offscreen(48, 32);
    const [msFb, resolveFb, readFb] = r.made('framebuffer');
    const from = r.fake.log.length;
    expect(off.read(new Uint8Array(48 * 32 * 4))).toBe(true);
    const log = r.fake.since(from);
    const gl = r.gl;
    const names = log.map((c) => c.name);
    const blit = names.indexOf('blitFramebuffer'), flip = names.lastIndexOf('blitFramebuffer'), read = names.indexOf('readPixels');
    expect(blit).toBeGreaterThanOrEqual(0);
    expect(flip).toBeGreaterThan(blit);
    expect(read).toBeGreaterThan(flip);
    expect(log[blit].args).toEqual([0, 0, 48, 32, 0, 0, 48, 32, gl.COLOR_BUFFER_BIT, gl.NEAREST]); // a multisample blit may neither scale nor flip
    expect(log[flip].args).toEqual([0, 0, 48, 32, 0, 32, 48, 0, gl.COLOR_BUFFER_BIT, gl.NEAREST]);
    // what was bound when the blit and the read ran
    const binds = (upTo: number) => log.slice(0, upTo).filter((c) => c.name === 'bindFramebuffer');
    const lastBind = (upTo: number, target: number) => binds(upTo).filter((c) => c.args[0] === target).pop()!.args[1];
    expect(lastBind(blit, gl.READ_FRAMEBUFFER)).toBe(msFb);
    expect(lastBind(blit, gl.DRAW_FRAMEBUFFER)).toBe(resolveFb);
    expect(lastBind(flip, gl.READ_FRAMEBUFFER)).toBe(resolveFb);
    expect(lastBind(flip, gl.DRAW_FRAMEBUFFER)).toBe(readFb);
    expect(lastBind(read, gl.READ_FRAMEBUFFER)).toBe(readFb);
    // and the draw framebuffer is the default again afterwards
    expect(lastBind(names.length, gl.DRAW_FRAMEBUFFER)).toBeNull();
  });

  it('the blit runs with the scissor test off (a left-on scissor would cut it) and puts it back; with it already off it touches nothing', () => {
    const r = msRig(4);
    const off = r.vp.offscreen(8, 8);
    const into = new Uint8Array(8 * 8 * 4);
    const gl = r.gl as unknown as { isEnabled: (cap: number) => boolean };
    let from = r.fake.log.length;
    gl.isEnabled = () => true;
    off.read(into);
    const on = r.fake.since(from).filter((c) => c.name === 'disable' || c.name === 'enable' || c.name === 'blitFramebuffer').map((c) => `${c.name}${c.name === 'blitFramebuffer' ? '' : ' ' + c.args[0]}`);
    expect(on).toEqual([`disable ${r.gl.SCISSOR_TEST}`, 'blitFramebuffer', 'blitFramebuffer', `enable ${r.gl.SCISSOR_TEST}`]);
    from = r.fake.log.length;
    gl.isEnabled = () => false;
    off.read(into);
    expect(r.fake.since(from).filter((c) => c.name === 'disable' || c.name === 'enable')).toHaveLength(0);
  });

  it('MAX_SAMPLES 0: single sample as before: no multisample storage, no resolve blit (only the flipping one), the read comes from the read framebuffer', () => {
    const r = msRig(0);
    const from = r.fake.log.length;
    const off = r.vp.offscreen(48, 32);
    off.read(new Uint8Array(48 * 32 * 4));
    const log = r.fake.since(from);
    expect(callsOf(log, 'renderbufferStorageMultisample')).toHaveLength(0);
    expect(callsOf(log, 'blitFramebuffer').map((c) => c.args)).toEqual([[0, 0, 48, 32, 0, 32, 48, 0, r.gl.COLOR_BUFFER_BIT, r.gl.NEAREST]]);
    expect(r.made('framebuffer')).toHaveLength(2);
    const readBind = callsOf(log, 'bindFramebuffer').filter((c) => c.args[0] === r.gl.READ_FRAMEBUFFER)[0];
    expect(readBind.args[1]).toBe(r.made('framebuffer')[0]); // the flip reads the render framebuffer
  });

  it('every object of the pair is given back on a size change and on dispose, and built again after a lost context', () => {
    const r = msRig(4);
    const a = r.vp.offscreen(16, 16);
    r.vp.offscreen(32, 32);
    expect(r.freed('framebuffer')).toHaveLength(3);
    expect(r.freed('renderbuffer')).toHaveLength(4);
    expect(() => a.read(new Uint8Array(16 * 16 * 4))).toThrow(/replaced|disposed/);
    const b = r.vp.offscreen(32, 32);
    r.vp.contextLost();
    expect(b.read(new Uint8Array(32 * 32 * 4))).toBe(false);
    b.target.framebuffer; // what `render` reads first: builds the pair again
    expect(r.made('framebuffer')).toHaveLength(9); // three per build: 16, 32, and the 32 again after the loss
    expect(b.read(new Uint8Array(32 * 32 * 4))).toBe(true);
    r.vp.dispose();
    expect(r.freed('framebuffer')).toHaveLength(6);
    expect(r.freed('renderbuffer')).toHaveLength(8);
  });

  it('an incomplete multisample framebuffer leaks nothing', () => {
    const r = msRig(4);
    r.fake.setOptions({ incompleteFramebuffer: true });
    expect(() => r.vp.offscreen(8, 8)).toThrow(/incomplete/);
    expect(r.freed('framebuffer')).toHaveLength(1);
    expect(r.freed('renderbuffer')).toHaveLength(2);
  });
});
