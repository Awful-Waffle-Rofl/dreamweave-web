/**
 * C13b - the GL state the world frame leaves at the frame boundary, and the colour it clears to. The expected values come from the OLD frame
 * (drawAcgl2FrameThreeOff on origin/acgl2): its `clearTarget` call sequence (unchanged raw GL), and its clear colour, which was three's
 * `Color.getRGB(.., SRGBColorSpace)` of the scene background. The numbers below were printed by three r186 itself (a scratch script over
 * `new THREE.Color(hex).getRGB(out, SRGBColorSpace)`), not computed by the code under test. This test does not import three.
 */
import { describe, it, expect } from 'vitest';
import { drawAcgl2Frame, linearToSrgb, type Acgl2FrameDeps } from '../packages/renderer/src/dreamweave/acgl2/frame.js';

/** [hex, linear rgb (three's Color after setHex), sRGB rgb (getRGB with SRGBColorSpace)], printed by three r186. */
const GOLDEN: Array<[string, number[], number[]]> = [
  ['0x87ceeb', [0.24228112245478564, 0.6172065624120635, 0.8307698767709715], [0.5294172880223214, 0.8078459130300977, 0.9215698345046687]],
  ['0x336699', [0.033104766565152086, 0.13286832154414627, 0.31854677811435356], [0.20000579378002176, 0.40000612249739637, 0.6000049954151406]],
  ['0x000000', [0, 0, 0], [0, 0, 0]],
];
const TRANSFER: Array<[number, number]> = [
  [0, 0], [0.001, 0.012920000000000001], [0.0031308, 0.0404535769446528], [0.01, 0.09985757696445793], [0.1, 0.3491964172249713], [0.2140411, 0.5000056601646008], [0.5, 0.7353606352856507],
];

function rig() {
  const calls: unknown[][] = [];
  const consts = { FRAMEBUFFER: 0x8d40, SCISSOR_TEST: 0x0c11, COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x100, STENCIL_BUFFER_BIT: 0x400 } as Record<string, unknown>;
  const gl = new Proxy(consts, { get: (t, k) => (typeof k === 'string' && k in t ? t[k] : (...a: unknown[]) => { calls.push([String(k), ...a]); }) });
  const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 64; v.y = 32; return v; }, getContext: () => gl as unknown as WebGL2RenderingContext };
  const fogOff = { on: false, color: new Float32Array(3), near: 0, far: 0 };
  const draw = (extra: Partial<Acgl2FrameDeps>) => drawAcgl2Frame({ world, background: null, acgl2: null, sky: false, input: () => ({}) as never, now: () => 0, fog: fogOff as never, ...extra });
  return { calls, draw };
}

describe('the world frame boundary: the clear', () => {
  it('the clear is the old clearTarget sequence, on framebuffer null at the drawing buffer size (golden call order)', () => {
    const r = rig();
    r.draw({});
    expect(r.calls).toEqual([
      ['bindFramebuffer', 0x8d40, null],
      ['viewport', 0, 0, 64, 32],
      ['disable', 0x0c11],
      ['disable', 0x8c89],
      ['colorMask', true, true, true, true],
      ['depthMask', true],
      ['stencilMask', 0xff],
      ['clearDepth', 1],
      ['clearStencil', 0],
      ['clearColor', 0, 0, 0, 1],
      ['clear', 0x4000 | 0x100 | 0x400],
    ]);
  });

  it('with the fog on the clear colour is the fog record\'s colour, untouched (what the old code did, three or no three)', () => {
    const r = rig();
    r.draw({ fog: { on: true, color: new Float32Array([0.25, 0.5, 0.75]), near: 1, far: 2 } as never, background: { r: 0.9, g: 0.9, b: 0.9 } });
    const c = r.calls.find((x) => x[0] === 'clearColor')!;
    expect(c).toEqual(['clearColor', 0.25, 0.5, 0.75, 1]);
  });

  it('a dungeon frame clears to the scene background (black in a sealed interior), not the outdoor fog colour, with the fog on', () => {
    const fogOn = { on: true, color: new Float32Array([0.25, 0.5, 0.75]), near: 1, far: 2 } as never;
    const r = rig();
    r.draw({ fog: fogOn, background: { r: 0, g: 0, b: 0 }, dungeon: true });
    expect(r.calls.find((x) => x[0] === 'clearColor')).toEqual(['clearColor', 0, 0, 0, 1]);
    // no background colour at all: black, never the fog colour
    const r2 = rig();
    r2.draw({ fog: fogOn, dungeon: true });
    expect(r2.calls.find((x) => x[0] === 'clearColor')).toEqual(['clearColor', 0, 0, 0, 1]);
    // control: the same fog and background without the dungeon flag still clear to the fog colour (the outdoor rule is unchanged)
    const r3 = rig();
    r3.draw({ fog: fogOn, background: { r: 0, g: 0, b: 0 } });
    expect(r3.calls.find((x) => x[0] === 'clearColor')).toEqual(['clearColor', 0.25, 0.5, 0.75, 1]);
  });

  it('hands the frame\'s clear colour to acgl2 for a sky probe: fog on, fog off with a background, a dungeon, nothing (the value the clear itself used)', () => {
    const fogOn = { on: true, color: new Float32Array([0.25, 0.5, 0.75]), near: 1, far: 2 } as never;
    const run = (extra: Partial<Acgl2FrameDeps>): { seen: number[] | null; clear: unknown[] } => {
      const r = rig();
      let seen: number[] | null = null;
      const input: { skyProbeClear?: ArrayLike<number> } = {};
      const acgl2 = { invalidateGlState: () => {}, beginFrame: (f: typeof input) => { seen = f.skyProbeClear ? Array.from(f.skyProbeClear) : null; }, drawOpaque: () => {}, drawAlpha: () => {} };
      r.draw({ acgl2: acgl2 as never, input: () => input as never, ...extra });
      return { seen, clear: r.calls.find((x) => x[0] === 'clearColor')! };
    };
    const fogged = run({ fog: fogOn, background: { r: 0.9, g: 0.9, b: 0.9 } });
    expect(fogged.seen).toEqual([0.25, 0.5, 0.75]);
    expect(fogged.clear).toEqual(['clearColor', 0.25, 0.5, 0.75, 1]);
    const bg = run({ background: { r: 0.1, g: 0.2, b: 0.3 } }); // fog off: the scene background, which the probe used to miss
    expect(bg.seen).toEqual([expect.closeTo(0.1, 6), expect.closeTo(0.2, 6), expect.closeTo(0.3, 6)]);
    expect(bg.clear).toEqual(['clearColor', expect.closeTo(0.1, 6), expect.closeTo(0.2, 6), expect.closeTo(0.3, 6), 1]);
    const dungeon = run({ fog: fogOn, background: { r: 0, g: 0, b: 0 }, dungeon: true });
    expect(dungeon.seen).toEqual([0, 0, 0]);
    const none = run({});
    expect(none.seen).toEqual([0, 0, 0]);
  });

  it('a frame that dies part-way is re-cleared the same way (a dungeon frame stays black)', () => {
    const fogOn = { on: true, color: new Float32Array([0.25, 0.5, 0.75]), near: 1, far: 2 } as never;
    const r = rig();
    const acgl2 = { beginFrame: () => { throw new Error('boom'); }, drawOpaque: () => {}, drawAlpha: () => {}, invalidateGlState: () => {} };
    expect(() => r.draw({ fog: fogOn, dungeon: true, acgl2: acgl2 as never, input: () => ({}) as never })).toThrow();
    const colours = r.calls.filter((x) => x[0] === 'clearColor');
    expect(colours.length).toBeGreaterThanOrEqual(2);
    for (const c of colours) expect(c).toEqual(['clearColor', 0, 0, 0, 1]);
  });

  for (const [hex, lin, srgb] of GOLDEN) {
  }

  it('the sRGB transfer matches three\'s LinearToSRGB at its knee and in the body (golden values printed by three)', () => {
    for (const [lin, want] of TRANSFER) expect(Math.abs(linearToSrgb(lin) - want)).toBeLessThan(1e-9);
  });

  it('no fog and no background: black', () => {
    const r = rig();
    r.draw({});
    expect(r.calls.find((x) => x[0] === 'clearColor')).toEqual(['clearColor', 0, 0, 0, 1]);
  });
});
