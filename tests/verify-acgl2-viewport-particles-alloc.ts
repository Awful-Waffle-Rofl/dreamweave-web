/**
 * Particles in a second viewport (A4.8b) allocate nothing NEW per frame (the increment is bounded at 16 B, a single boxed double is 16): the whole viewport frame (camera, object poses, `particles.update(dt)` over the world
 * manager and the viewport's layer, `Viewport.render` with the layer's layout, its opaque draw and the alpha merge) is measured with and without two
 * emitters, through the allocation probe (tests/_harness/allocProbe.ts, README "Allocation rules"), and the particles' share is the difference.
 *
 * The viewport itself keeps a measured residual (about 69 B a frame, all in `Viewport.prepareFrame`, tests/verify-acgl2-viewport-alloc.ts), so the bound is on
 * the INCREMENT the emitters add, with the without-particles figure printed beside it and a positive control (a typed array per frame) through the same probe.
 * The emitters sit at their cap with a long life: an emission draws from the injected stream and V8 boxes the double a non-inlined stream returns, which is the
 * stream's cost and not the renderer's (verify-acgl2-particles-alloc.ts makes the same exclusion).
 */
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, Particles, Viewport, creatureEntryInto, particleHostOf, type ModelLib, type ViewportHost } from '../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { addChain, addMesh, makeRec } from './_harness/acgl2WorldRig.ts';
import { ALPHA_GFX, OPAQUE_GFX, TWO_GFX, viewportRig } from './_harness/acgl2ViewportRig.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };
const HW = 0x01000777;

function emitter(over: Record<string, unknown>): ParticleEmitterInfo {
  return {
    emitterType: 1, particleType: 4, birthrate: 1, maxParticles: 20, initialParticles: 20, totalParticles: 0, totalSeconds: 0, lifespan: 1e9, lifespanRand: 0,
    offsetDir: { x: 0.3, y: 0.2, z: 0.9 }, minOffset: 0.1, maxOffset: 0.6,
    a: { x: 1, y: 0.5, z: 2 }, minA: 0.5, maxA: 1.5, b: { x: 0.2, y: -1, z: 0.3 }, minB: 0.4, maxB: 1.1, c: { x: 0.7, y: 0.4, z: -0.9 }, minC: 0.3, maxC: 1.6,
    startScale: 0.5, finalScale: 2, scaleRand: 0.3, startTrans: 0.1, finalTrans: 0.5, transRand: 0, isParentLocal: 1,
    hwGfxObjId: HW, gfxObjId: 0, ...over,
  } as unknown as ParticleEmitterInfo;
}

/** A viewport frame: three objects posed and the camera swung, the world manager updated, the viewport rendered. `withParticles` starts two emitters on its objects. */
function rigFrame(withParticles: boolean) {
  const v = viewportRig();
  const r = v.r;
  const mesh = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA], { slotBase: 8 });
  const chain = addChain(r, [mesh, mesh, mesh], [
    { gfxObjId: 1, degradeMode: 1, minDist: 0, idealDist: 20, maxDist: 20 },
    { gfxObjId: 2, degradeMode: 2, minDist: 0, idealDist: 1e9, maxDist: 1e9 }, // a billboard level: level 0 is the plain one in a viewport
    { gfxObjId: 3, degradeMode: 2, minDist: 0, idealDist: 1e9, maxDist: 1e9 },
  ] as never);
  const rec = makeRec(HW, [chain]);
  const pLib = { batches: r.batches, meshes: r.meshes, chains: r.chains, objectFor: () => rec, retainObject() { /* none */ }, releaseObject() { /* none */ } } as unknown as ModelLib;
  let vp: Viewport | null = null;
  const main = new Particles({ ...particleHostOf(r.a, pLib), scopeFor: (h: number) => (vp !== null && vp.owns(h) ? vp.particleLayer() : null) }, { getFileData: () => null });
  const host: ViewportHost = { ...v.host, get vao() { return r.a.arena!.vertexArray; }, particles: main }; // a spread would freeze the `vao` getter's value
  const view = new Viewport(host, { rect: { x: 10, y: 20, width: 300, height: 200 }, cullNone: true });
  vp = view;
  view.setCamera([0.24, -2.7, 0.88], 0);
  view.setLight([0.3, -1.9, 0.65], 2);
  const hs = [OPAQUE_GFX, ALPHA_GFX, TWO_GFX].map((id) => view.objects.create({ setupId: id }));
  const entry = new Float64Array(16);
  const cam: [number, number, number] = [0.24, -2.7, 0.88];
  const pos: [number, number, number] = [0, 0, 0];
  const poseAll = (n: number): void => { for (let k = 0; k < hs.length; k++) { pos[0] = k - 1; pos[1] = (n % 7) * 0.1; view.objects.setPose(hs[k], creatureEntryInto(entry, pos, n % 360)); } };
  poseAll(0);
  if (withParticles) {
    const rng = (): number => 0.37;
    main.start(emitter({}), hs[0], -1, { x: 0.1, y: 0, z: 0.5 }, { rng, inLandCell: false });
    main.start(emitter({ particleType: 3, startTrans: 0, finalTrans: 0 }), hs[2], -1, { x: 0, y: 0, z: 0 }, { rng, inLandCell: false });
  }
  const clock = new Int32Array(1); // whole seconds, an Int32Array so the `timeSec` handed to `view.render` is a Smi: a double argument boxes a 16 B heap number per frame whenever V8 does not inline the call
  let n = 0;
  const once = (): void => {
    n++;
    clock[0] += 1;
    cam[0] = 0.24 + 0.5 * Math.sin(n * 0.016 * 0.3);
    view.setCamera(cam, n % 360);
    poseAll(n);
    main.update(0.016);
    view.render(TARGET, clock[0]);
  };
  for (let i = 0; i < 4; i++) once(); // real fake-GL frames first: uploads, first binds, the layer's VAO and instance buffer
  r.fake.setQuiet(true);
  return { once, view, main, r };
}

describe('acgl2 viewport particles: the emitters add no per-frame allocation', () => {
  it('a viewport frame with two emitters costs no more than the same frame without them (increment under 16 B); the probe is sighted', () => {
    const base = rigFrame(false);
    const withP = rigFrame(true);
    try {
      // the emitters really ran: the layer holds both and laid its particles out each frame (the zero is not an idle loop's)
      withP.once();
      const layer = withP.view.particlesIfAny!;
      expect(layer.stats).toMatchObject({ emitters: 2, waiting: 0 });
      expect(layer.stats.instances).toBeGreaterThan(0);
      withP.main.beginFrame({ cameraPos: [0, 0, 0], degMul: 0 });
      expect(withP.main.stats.emitters).toBe(0); // none of them is the world's
      const a = allocPerFrame(base.once, {});
      const b = allocPerFrame(withP.once, {});
      console.log(`acgl2 viewport frame: ${a.bytesPerFrame.toFixed(1)} B/frame without particles, ${b.bytesPerFrame.toFixed(1)} B/frame with two emitters (${describeAlloc(b)})`);
      expect(a.dirty, describeAlloc(a)).toBeLessThan(30);
      expect(b.dirty, describeAlloc(b)).toBeLessThan(30);
      expect(b.bytesPerFrame - a.bytesPerFrame, `${describeAlloc(a)} | ${describeAlloc(b)}`).toBeLessThan(16); // measured on sim (2026-12-12, node 22) before the persistent `layerFrame`: 63.7 without, 104.0 with (a fresh `beginFrame` argument per frame); after it the two read the same, within 0.5 B
      expect(withP.main.stats.dropped + layer.stats.dropped).toBe(0);
      // positive controls through the same probe: an allocating body reads high, and so does the particle frame with one typed array added per frame
      expect(positiveControl().bytesPerFrame).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
      let sink: Float64Array | null = null;
      const leak = allocPerFrame(() => { withP.once(); sink = new Float64Array(4); }, {});
      void sink;
      expect(leak.bytesPerFrame - a.bytesPerFrame, describeAlloc(leak)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally {
      base.r.fake.setQuiet(false);
      withP.r.fake.setQuiet(false);
    }
  }, 300_000);
});
