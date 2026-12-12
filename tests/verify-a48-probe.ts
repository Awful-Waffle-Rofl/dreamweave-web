import { it } from 'vitest';
import { creatureEntryInto } from '../packages/acgl2/src/index.js';
import { ALPHA_GFX, OPAQUE_GFX, TWO_GFX, viewportRig } from './_harness/acgl2ViewportRig.ts';
import { youngGrowth } from './_harness/youngGrowth.ts';
const TARGET = { framebuffer: null, width: 640, height: 480 };
it('probe', () => {
  const v = viewportRig();
  const vp = v.make({ rect: { x: 10, y: 20, width: 300, height: 200 }, clearColor: [0, 0, 0, 1], cullNone: true });
  vp.setLight([0.3, -1.9, 0.65], 2);
  const hs = [OPAQUE_GFX, ALPHA_GFX, TWO_GFX].map((id) => vp.objects.create({ setupId: id }));
  const entry = new Float64Array(16);
  const cam: [number, number, number] = [0.24, -2.7, 0.88];
  const pos: [number, number, number] = [0, 0, 0];
  let n = 0;
  const variants: Record<string, () => void> = {
    camera: () => { n++; vp.setCamera(cam, n % 360); },
    entry: () => { n++; pos[0] = 1; creatureEntryInto(entry, pos, n % 360); },
    setPose: () => { n++; for (let k = 0; k < hs.length; k++) vp.objects.setPose(hs[k], entry); },
    render: () => { n++; vp.render(TARGET, n * 0.016); },
    prepare: () => { n++; (vp as any).prepareFrame(0.5); },
    fill: () => { n++; (vp as any).fill(); },
    ubos: () => { n++; const q = vp as any; q.ubos.update(q.frameIn, q.origins, 1, q.lastFrame.cameraPos); },
    glstate: () => { n++; const q = vp as any; const c = q.host.cache; const r = q.rect; c.viewport(r.x, r.y, r.width, r.height); c.setScissorTest(true); c.scissorBox(r.x, r.y, r.width, r.height); c.depthMask(true); c.colorMask(true, true, true, true); c.setScissorTest(false); },
    clear: () => { n++; const q = vp as any; q.host.gl.clear(q.host.gl.DEPTH_BUFFER_BIT); q.host.cache.note(1); },
    exec: () => { n++; const q = vp as any; const ctx = q.execCtx; ctx.vao = q.host.vao; ctx.pipelines = q.pipelines(); q.host.executor.execute(q.list, q.opN + q.tailN, ctx); q.host.executor.execute(q.alphaList, q.alN, ctx); },
    flushes: () => { n++; const q = vp as any; const h = q.host; h.arena.upload(h.cache); h.textures.flush(); h.parts.flush(); h.surfaces.flush(); h.detail?.flush(); },
    bindfb: () => { n++; (vp as any).host.cache.bindDrawFramebuffer(null); },
    bindtex: () => { n++; const q = vp as any; const h = q.host; h.cache.bindTexture2D(1, h.parts.tex.texture); h.cache.bindTexture2D(2, h.surfaces.tex.texture); },
    ubind: () => { n++; (vp as any).ubos.bind(); },
    lights: () => { n++; (vp as any).host.lights?.bind(); },
    clearcolor: () => { n++; const q = vp as any; q.host.gl.clearColor(0, 0, 0, 1); },
    c1: () => { n++; const q = vp as any; q.prepareFrame(0.5); q.fill(); },
    c2: () => { n++; const q = vp as any; q.prepareFrame(0.5); q.fill(); const h = q.host; h.cache.bindDrawFramebuffer(null); h.arena.upload(h.cache); h.textures.flush(); h.parts.flush(); h.surfaces.flush(); h.detail?.flush(); },
    c3: () => { n++; const q = vp as any; q.prepareFrame(0.5); q.fill(); const h = q.host; h.cache.bindDrawFramebuffer(null); h.arena.upload(h.cache); h.textures.flush(); h.parts.flush(); h.surfaces.flush(); h.detail?.flush(); q.ubos.update(q.frameIn, q.origins, 1, q.lastFrame.cameraPos); h.cache.bindTexture2D(1, h.parts.tex.texture); h.cache.bindTexture2D(2, h.surfaces.tex.texture); q.ubos.bind(); h.lights?.bind(); },
    c4: () => { n++; const q = vp as any; q.prepareFrame(0.5); q.fill(); const h = q.host; h.cache.bindDrawFramebuffer(null); h.arena.upload(h.cache); h.textures.flush(); h.parts.flush(); h.surfaces.flush(); h.detail?.flush(); q.ubos.update(q.frameIn, q.origins, 1, q.lastFrame.cameraPos); h.cache.bindTexture2D(1, h.parts.tex.texture); h.cache.bindTexture2D(2, h.surfaces.tex.texture); q.ubos.bind(); h.lights?.bind();
      const c = h.cache, r = q.rect, gl = h.gl; c.viewport(r.x, r.y, r.width, r.height); c.setScissorTest(true); c.scissorBox(r.x, r.y, r.width, r.height); c.depthMask(true); c.colorMask(true, true, true, true); gl.clearColor(0, 0, 0, 1); gl.clear(gl.DEPTH_BUFFER_BIT | gl.COLOR_BUFFER_BIT); c.note(2); },
    c5: () => { n++; const q = vp as any; q.prepareFrame(0.5); q.fill(); const h = q.host; h.cache.bindDrawFramebuffer(null); h.arena.upload(h.cache); h.textures.flush(); h.parts.flush(); h.surfaces.flush(); h.detail?.flush(); q.ubos.update(q.frameIn, q.origins, 1, q.lastFrame.cameraPos); h.cache.bindTexture2D(1, h.parts.tex.texture); h.cache.bindTexture2D(2, h.surfaces.tex.texture); q.ubos.bind(); h.lights?.bind();
      const c = h.cache, r = q.rect, gl = h.gl; c.viewport(r.x, r.y, r.width, r.height); c.setScissorTest(true); c.scissorBox(r.x, r.y, r.width, r.height); c.depthMask(true); c.colorMask(true, true, true, true); gl.clearColor(0, 0, 0, 1); gl.clear(gl.DEPTH_BUFFER_BIT | gl.COLOR_BUFFER_BIT); c.note(2);
      const ctx = q.execCtx; ctx.vao = h.vao; ctx.pipelines = q.pipelines(); h.executor.execute(q.list, q.opN + q.tailN, ctx); h.executor.execute(q.alphaList, q.alN, ctx); c.setScissorTest(false); },
    c6: () => { n++; const q = vp as any; q.clearColor = null; q.render(TARGET, 0.5); q.clearColor = [0, 0, 0, 1]; },
    c7: () => { n++; const q = vp as any; q.render(TARGET, 0.5); },
    pipes: () => { n++; (vp as any).pipelines(); },
  };
  vp.setCamera(cam, 0); vp.objects.setPose(hs[0], entry); vp.render(TARGET, 0); vp.render(TARGET, 0);
  v.r.fake.setQuiet(true);
  for (const k of Object.keys(variants)) {
    for (let i = 0; i < 3000; i++) variants[k]();
    console.log('PROBE', k, youngGrowth(variants[k], 6000));
  }
});
