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
  };
  v.r.fake.setQuiet(true);
  for (const k of Object.keys(variants)) {
    for (let i = 0; i < 3000; i++) variants[k]();
    console.log('PROBE', k, youngGrowth(variants[k], 6000));
  }
});
