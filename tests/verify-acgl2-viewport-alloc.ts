/**
 * A second viewport allocates nothing per frame once its lists are at their working size: `objects.setPose` (the part rows, the world matrices) and
 * `render` (the frame block, the fill of the opaque and alpha lists, the sorts, the executor). Its own file on purpose: a young-generation probe is
 * only trustworthy next to its positive control and in a worker that has not run other suites' shapes (see verify-acgl2-options-alloc.ts).
 */
import { describe, expect, it } from 'vitest';
import { creatureEntryInto } from '../packages/acgl2/src/index.js';
import { ALPHA_GFX, OPAQUE_GFX, TWO_GFX, viewportRig } from './_harness/acgl2ViewportRig.ts';
import { controlGrowth, youngGrowth } from './_harness/youngGrowth.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };

describe('a second viewport allocates nothing per frame', () => {
  it('setPose + render of three objects (opaque, alpha, both) stays flat in the young generation; a positive control in the same loop is seen', () => {
    const v = viewportRig();
    const vp = v.make({ rect: { x: 10, y: 20, width: 300, height: 200 }, clearColor: [0, 0, 0, 1], cullNone: true });
    vp.setCamera([0.24, -2.7, 0.88], 0);
    vp.setLight([0.3, -1.9, 0.65], 2);
    const hs = [OPAQUE_GFX, ALPHA_GFX, TWO_GFX].map((id) => vp.objects.create({ setupId: id }));
    for (const h of hs) expect(h).toBeGreaterThanOrEqual(0);
    const entry = new Float64Array(16);
    const cam: [number, number, number] = [0.24, -2.7, 0.88];
    const pos: [number, number, number] = [0, 0, 0];
    let n = 0;
    const once = (): void => {
      n++;
      vp.setCamera(cam, (n % 360));
      for (let k = 0; k < hs.length; k++) { pos[0] = k; pos[1] = (n % 7) * 0.1; vp.objects.setPose(hs[k], creatureEntryInto(entry, pos, n % 360)); }
      vp.render(TARGET, n * 0.016);
    };
    // One frame with the fake GL live first: in quiet mode every method is a no-op returning undefined, so a GL object created inside the quiet
    // window is `undefined`, and the shared flushes that create theirs lazily (the arena's buffers, the texture arrays, the part and surface
    // textures, this viewport's block texture) would then re-take their "no object yet" path every frame (a fresh subarray view, a Map iterator,
    // a reallocation): about 245 bytes a frame of garbage that is the fake's, not the renderer's. A real context returns real objects.
    once();
    v.r.fake.setQuiet(true);
    try {
      for (let i = 0; i < 30000; i++) once(); // JIT warm-up (the compiler's own garbage must be done before the probe), and the lists reach their size
      const delta = youngGrowth(once, 8000);
      expect(delta).toBeGreaterThanOrEqual(0);
      expect(delta).toBeLessThan(100_000);
      expect(controlGrowth()).toBeGreaterThan(250_000);
      let keep: Float64Array | null = null;
      const control = youngGrowth(() => { once(); keep = new Float64Array(32); }, 8000);
      void keep;
      expect(control).toBeGreaterThan(250_000);
      expect(vp.drawn.records + vp.drawn.alphaRecords).toBe(4); // the loop really drew: the zero is not an idle loop's
    } finally {
      v.r.fake.setQuiet(false);
    }
  });
});
