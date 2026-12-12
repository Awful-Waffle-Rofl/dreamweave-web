/**
 * @ac/acgl2 GlStateCache: a redundant setter issues nothing, invalidate() makes every field re-issue, and the counters match
 * the calls the fake context actually saw.
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

function rig() {
  const fake = createFakeGl({ strictDraws: false }); // these tests count calls: the draw below has no element buffer
  const cache = new GlStateCache(fake.gl);
  const t1 = fake.gl.createTexture()!;
  const t2 = fake.gl.createTexture()!;
  const b1 = fake.gl.createBuffer()!;
  const p1 = fake.gl.createProgram()!;
  const vao = fake.gl.createVertexArray()!;
  const fb = fake.gl.createFramebuffer()!;
  fake.log.length = 0;
  return { fake, cache, t1, t2, b1, p1, vao, fb };
}

type Rig = ReturnType<typeof rig>;

/** Every setter, each with one call (`a`) and a call with a different value (`b`). */
const SETTERS: Array<{ name: string; a: (r: Rig) => void; b: (r: Rig) => void }> = [
  { name: 'useProgram', a: (r) => r.cache.useProgram(r.p1), b: (r) => r.cache.useProgram(null) },
  { name: 'bindVertexArray', a: (r) => r.cache.bindVertexArray(r.vao), b: (r) => r.cache.bindVertexArray(null) },
  { name: 'bindTexture2D', a: (r) => r.cache.bindTexture2D(1, r.t1), b: (r) => r.cache.bindTexture2D(1, r.t2) },
  { name: 'bindTextureArray', a: (r) => r.cache.bindTextureArray(2, r.t1), b: (r) => r.cache.bindTextureArray(2, r.t2) },
  { name: 'bindBufferBase', a: (r) => r.cache.bindBufferBase(0, r.b1), b: (r) => r.cache.bindBufferBase(0, null) },
  { name: 'bindBufferRange', a: (r) => r.cache.bindBufferRange(1, r.b1, 0, 256), b: (r) => r.cache.bindBufferRange(1, r.b1, 256, 256) },
  { name: 'setBlend', a: (r) => r.cache.setBlend(true), b: (r) => r.cache.setBlend(false) },
  { name: 'blendFuncSeparate', a: (r) => r.cache.blendFuncSeparate(1, 2, 3, 4), b: (r) => r.cache.blendFuncSeparate(1, 2, 3, 5) },
  { name: 'blendEquationSeparate', a: (r) => r.cache.blendEquationSeparate(1, 2), b: (r) => r.cache.blendEquationSeparate(2, 2) },
  { name: 'setDepthTest', a: (r) => r.cache.setDepthTest(true), b: (r) => r.cache.setDepthTest(false) },
  { name: 'depthMask', a: (r) => r.cache.depthMask(false), b: (r) => r.cache.depthMask(true) },
  { name: 'depthFunc', a: (r) => r.cache.depthFunc(7), b: (r) => r.cache.depthFunc(3) },
  { name: 'setCull', a: (r) => r.cache.setCull(true), b: (r) => r.cache.setCull(false) },
  { name: 'cullFace', a: (r) => r.cache.cullFace(1), b: (r) => r.cache.cullFace(2) },
  { name: 'frontFace', a: (r) => r.cache.frontFace(r.fake.gl.CCW), b: (r) => r.cache.frontFace(r.fake.gl.CW) },
  { name: 'setAlphaToCoverage', a: (r) => r.cache.setAlphaToCoverage(false), b: (r) => r.cache.setAlphaToCoverage(true) },
  { name: 'pixelStorei', a: (r) => r.cache.pixelStorei(r.fake.gl.UNPACK_FLIP_Y_WEBGL, false), b: (r) => r.cache.pixelStorei(r.fake.gl.UNPACK_FLIP_Y_WEBGL, true) },
  { name: 'colorMask', a: (r) => r.cache.colorMask(true, true, true, false), b: (r) => r.cache.colorMask(true, true, true, true) },
  { name: 'setStencilTest', a: (r) => r.cache.setStencilTest(true), b: (r) => r.cache.setStencilTest(false) },
  { name: 'setPolygonOffset', a: (r) => r.cache.setPolygonOffset(true, 1, 2), b: (r) => r.cache.setPolygonOffset(true, 1, 3) },
  { name: 'setScissorTest', a: (r) => r.cache.setScissorTest(true), b: (r) => r.cache.setScissorTest(false) },
  { name: 'scissorBox', a: (r) => r.cache.scissorBox(0, 0, 10, 10), b: (r) => r.cache.scissorBox(0, 0, 10, 11) },
  { name: 'viewport', a: (r) => r.cache.viewport(0, 0, 640, 480), b: (r) => r.cache.viewport(0, 0, 641, 480) },
  { name: 'bindDrawFramebuffer', a: (r) => r.cache.bindDrawFramebuffer(r.fb), b: (r) => r.cache.bindDrawFramebuffer(null) },
  // Last on purpose: the texture binders above move the active unit, so a second full pass must end where it started.
  { name: 'activeTexture', a: (r) => r.cache.activeTexture(3), b: (r) => r.cache.activeTexture(4) },
];

describe('acgl2 GlStateCache', () => {
  for (const s of SETTERS) {
    describe(s.name, () => {
      it('issues on first use, nothing on a repeat, and again for a different value', () => {
        const r = rig();
        s.a(r);
        const first = r.fake.log.length;
        expect(first, `${s.name} first call must reach GL`).toBeGreaterThan(0);
        s.a(r);
        expect(r.fake.log.length, `${s.name} repeat must be redundant`).toBe(first);
        s.b(r);
        expect(r.fake.log.length, `${s.name} new value must reach GL`).toBeGreaterThan(first);
      });

      it('re-issues after invalidate()', () => {
        const r = rig();
        s.a(r);
        const first = r.fake.log.length;
        s.a(r);
        expect(r.fake.log.length).toBe(first);
        r.cache.invalidate();
        s.a(r);
        expect(r.fake.log.length, `${s.name} must re-issue after invalidate`).toBeGreaterThan(first);
      });
    });
  }

  it('invalidate() makes the whole set re-issue, exactly the same number of calls as a fresh cache', () => {
    const r = rig();
    for (const s of SETTERS) s.a(r);
    const fresh = r.fake.log.length;
    r.fake.log.length = 0;
    for (const s of SETTERS) s.a(r);
    expect(r.fake.log.length, 'a full redundant pass issues nothing').toBe(0);
    r.cache.invalidate();
    for (const s of SETTERS) s.a(r);
    expect(r.fake.log.length).toBe(fresh);
  });

  it('counts every issued call in stats.glCalls, equal to what the context saw', () => {
    const r = rig();
    for (const s of SETTERS) { s.a(r); s.a(r); s.b(r); }
    r.cache.uniform1i(null, 1);
    r.cache.uniform2i(null, 1, 2);
    r.cache.drawElements(4, 30, 5125, 0);
    expect(r.cache.stats.glCalls).toBe(r.fake.log.length);
  });

  it('counts program switches and texture binds only when they happen', () => {
    const r = rig();
    r.cache.useProgram(r.p1); r.cache.useProgram(r.p1); r.cache.useProgram(null);
    expect(r.cache.stats.programSwitches).toBe(2);
    r.cache.bindTexture2D(0, r.t1); r.cache.bindTexture2D(0, r.t1); r.cache.bindTextureArray(2, r.t1); r.cache.bindTextureArray(2, r.t2);
    expect(r.cache.stats.textureBinds).toBe(3);
  });

  it('keeps 2D and 2D_ARRAY bindings per unit separate, and activeTexture follows the unit', () => {
    const r = rig();
    r.cache.bindTexture2D(1, r.t1);
    r.cache.bindTextureArray(1, r.t1);
    expect(r.fake.count('bindTexture')).toBe(2);
    r.fake.log.length = 0;
    r.cache.bindTexture2D(1, r.t1); r.cache.bindTextureArray(1, r.t1);
    expect(r.fake.log.length).toBe(0);
    // another unit needs activeTexture + bindTexture, a unit already active needs only bindTexture
    r.cache.bindTexture2D(2, r.t2);
    expect(r.fake.names()).toEqual(['activeTexture', 'bindTexture']);
    r.fake.log.length = 0;
    r.cache.bindTextureArray(2, r.t2);
    expect(r.fake.names()).toEqual(['bindTexture']);
  });

  it('polygon offset sends factor/units only while enabled and only on change', () => {
    const r = rig();
    r.cache.setPolygonOffset(false);
    expect(r.fake.names()).toEqual(['disable']);
    r.fake.log.length = 0;
    r.cache.setPolygonOffset(true, 1, 1);
    expect(r.fake.names()).toEqual(['enable', 'polygonOffset']);
    r.fake.log.length = 0;
    r.cache.setPolygonOffset(true, 1, 1);
    r.cache.setPolygonOffset(true, 2, 1);
    expect(r.fake.names()).toEqual(['polygonOffset']);
  });

  it('resetFrame() zeroes the counters but keeps the shadow state', () => {
    const r = rig();
    r.cache.useProgram(r.p1);
    r.cache.resetFrame();
    expect(r.cache.stats.glCalls).toBe(0);
    expect(r.cache.stats.programSwitches).toBe(0);
    r.fake.log.length = 0;
    r.cache.useProgram(r.p1);
    expect(r.fake.log.length).toBe(0);
  });
});

describe('acgl2 GlStateCache unpackDefaults', () => {
  it('sets all nine UNPACK_* parameters once, nothing the second time, and again after invalidate()', () => {
    const r = rig();
    r.cache.unpackDefaults();
    const g = r.fake.gl;
    const sent = r.fake.log.filter((c) => c.name === 'pixelStorei').map((c) => [c.args[0], c.args[1]]);
    expect(sent).toEqual([
      [g.UNPACK_FLIP_Y_WEBGL, false], [g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false], [g.UNPACK_COLORSPACE_CONVERSION_WEBGL, g.NONE],
      [g.UNPACK_ALIGNMENT, 4], [g.UNPACK_ROW_LENGTH, 0], [g.UNPACK_IMAGE_HEIGHT, 0], [g.UNPACK_SKIP_PIXELS, 0], [g.UNPACK_SKIP_ROWS, 0],
      [g.UNPACK_SKIP_IMAGES, 0],
    ]);
    // the second time only the three host-mutable values are re-issued; the six shadowed ones are not
    const n = r.fake.log.length;
    r.cache.unpackDefaults();
    const again = r.fake.log.slice(n).filter((c) => c.name === 'pixelStorei').map((c) => c.args[0]);
    expect(r.fake.log.length).toBe(n + 3);
    expect(again).toEqual([g.UNPACK_FLIP_Y_WEBGL, g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, g.UNPACK_COLORSPACE_CONVERSION_WEBGL]);
    r.cache.invalidate();
    r.cache.unpackDefaults();
    expect(r.fake.log.length).toBe(n + 3 + 9);
    expect(r.cache.stats.glCalls).toBe(r.fake.log.length);
  });

  it('re-issues FLIP_Y / PREMULTIPLY / COLORSPACE even when its shadow says they are already default (host skipped invalidate)', () => {
    const r = rig();
    const g = r.fake.gl;
    r.cache.unpackDefaults();
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, true); // raw call behind the cache: what three does before its own upload
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    g.pixelStorei(g.UNPACK_COLORSPACE_CONVERSION_WEBGL, g.BROWSER_DEFAULT_WEBGL);
    const n = r.fake.log.length;
    r.cache.unpackDefaults();
    const sent = r.fake.log.slice(n).filter((c) => c.name === 'pixelStorei').map((c) => [c.args[0], c.args[1]]);
    expect(sent).toEqual([[g.UNPACK_FLIP_Y_WEBGL, false], [g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false], [g.UNPACK_COLORSPACE_CONVERSION_WEBGL, g.NONE]]);
    expect(r.cache.stats.glCalls).toBe(9 + 3); // the three raw calls above are not the cache's
    expect(g.getParameter(g.UNPACK_FLIP_Y_WEBGL)).toBe(false);
    expect(g.getParameter(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL)).toBe(false);
  });
});
