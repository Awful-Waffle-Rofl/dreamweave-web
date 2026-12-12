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
  const pose = (): void => { for (let k = 0; k < hs.length; k++) { pos[0] = k; vp.objects.setPose(hs[k], creatureEntryInto(entry, pos, 0)); } };
  const variants: Record<string, () => void> = {
    a_const: () => { n++; vp.render(TARGET, 0.5); },
    b_time: () => { n++; vp.render(TARGET, n * 0.016); },
    c_roll: () => { n++; vp.setCamera(cam, n % 360); vp.render(TARGET, 0.5); },
    d_pose: () => { n++; for (let k = 0; k < hs.length; k++) { pos[0] = k; vp.objects.setPose(hs[k], creatureEntryInto(entry, pos, n % 360)); } vp.render(TARGET, 0.5); },
    e_all: () => { n++; vp.setCamera(cam, n % 360); for (let k = 0; k < hs.length; k++) { pos[0] = k; vp.objects.setPose(hs[k], creatureEntryInto(entry, pos, n % 360)); } vp.render(TARGET, n * 0.016); },
  };
  pose(); vp.setCamera(cam, 0);
  v.r.fake.setQuiet(true);
  const q = vp as any, h = q.host;
  const noop = (): void => {};
  const orig = { prepareFrame: q.prepareFrame, fill: q.fill, update: q.ubos ? null : null };
  const run = (name: string): void => { for (let i = 0; i < 60000; i++) variants.a_const(); console.log('PROBE', name, youngGrowth(variants.a_const, 6000), youngGrowth(variants.a_const, 6000)); };
  run('full');
  const pf = q.prepareFrame; q.prepareFrame = noop; run('no prepareFrame'); q.prepareFrame = pf;
  const fl = q.fill; q.fill = noop; run('no fill'); q.fill = fl;
  const ex = h.executor.execute; h.executor.execute = (() => 0) as never; run('no execute'); h.executor.execute = ex;
  const uu = q.ubos.update; q.ubos.update = noop; run('no ubos.update'); q.ubos.update = uu;
  const cc = q.clearColor; q.clearColor = null; run('no clearColor'); q.clearColor = cc;
  const pl = q.pipelines; q.pipelines = () => h.standardPipelines(); run('no cullNone pipelines'); q.pipelines = pl;
  const fa = h.arena.upload; h.arena.upload = noop; const tf = h.textures.flush; h.textures.flush = noop; const pff = h.parts.flush; h.parts.flush = noop; const sf = h.surfaces.flush; h.surfaces.flush = noop; run('no flushes'); h.arena.upload = fa; h.textures.flush = tf; h.parts.flush = pff; h.surfaces.flush = sf;
  const bd = h.cache.bindDrawFramebuffer; h.cache.bindDrawFramebuffer = noop; run('no bindDrawFramebuffer'); h.cache.bindDrawFramebuffer = bd;
  const lb = h.lights; h.lights = null; run('no lights'); h.lights = lb;
});
