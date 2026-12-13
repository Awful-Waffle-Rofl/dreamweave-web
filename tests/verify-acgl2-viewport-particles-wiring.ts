/**
 * Viewport particles (A4.8b) through the PRODUCTION wiring: a real `Acgl2` core on the fake GL, its own `viewports` set, its own `viewportHost()` (the
 * `particles` getter) and its own `scopeFor` / `ViewportSet.ownerOf` - none of the hand-written `scopeFor` / `particles:` host the other viewport-particles
 * tests build. Only what `attachDats` would set from the dats (`lib`, `particles`) is set by hand, to a hand-built model library. Removing `Acgl2.scopeFor`,
 * the host's `particles` getter or `ownerOf` makes the emitter land in the world list, where a viewport row is never posed and nothing draws.
 *
 * Also the lifecycle through the core: context loss with a live layer, a second `attachDats` (modelled as the swap `attachDats` does: dispose the old manager,
 * install a new one) and stop / destroy by handle.
 */
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_ALPHA, Particles, creatureEntryInto, type Acgl2, type ModelLib, type Viewport } from '../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { addChain, addMesh, makeRec } from './_harness/acgl2WorldRig.ts';
import { OPAQUE_GFX, viewportRig } from './_harness/acgl2ViewportRig.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };
const RECT = { x: 40, y: 30, width: 200, height: 100 };
const HW = 0x01000777;

function info(over: Record<string, unknown> = {}): ParticleEmitterInfo {
  return {
    emitterType: 1, particleType: 1, birthrate: 100, maxParticles: 3, initialParticles: 3, totalParticles: 0, totalSeconds: 0, lifespan: 100, lifespanRand: 0,
    offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0, a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0,
    c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0, startScale: 2, finalScale: 2, scaleRand: 0, startTrans: 0.25, finalTrans: 0.25, transRand: 0, isParentLocal: 0,
    hwGfxObjId: HW, gfxObjId: 0, ...over,
  } as unknown as ParticleEmitterInfo;
}

/** A real Acgl2 with the library and particle manager `attachDats` would give it, from hand-built models. */
function core() {
  const v = viewportRig();
  const r = v.r;
  const a: Acgl2 = r.a;
  const mesh = addMesh(r, [PIPE_MESH_ALPHA], { slotBase: 8 });
  const chain = addChain(r, [mesh]);
  const rec = makeRec(HW, [chain]);
  const base = v.host.lib;
  const lib = {
    batches: r.batches, meshes: r.meshes, chains: r.chains, setupOf: () => null, objectForParts: () => null,
    objectFor: (id: number) => (id === HW ? rec : base.objectFor(id, false)), retainObject() { /* none */ }, releaseObject() { /* none */ },
  } as unknown as ModelLib;
  const mutable = a as unknown as { lib: ModelLib | null; particles: Particles | null };
  mutable.lib = lib;
  const install = (): Particles => { const p = new Particles(a, { getFileData: () => null }); mutable.particles = p; return p; };
  install();
  return { r, a, lib, install, mutable };
}

const entry = (): Float64Array => creatureEntryInto(new Float64Array(16), [0, 0, 0], 0);
const instanced = (log: readonly { name: string }[]): number => log.filter((c) => c.name === 'drawElementsInstanced').length;

function viewportWith(c: ReturnType<typeof core>): { vp: Viewport; h: number } {
  const vp = c.a.viewports!.create({ rect: RECT });
  vp.setCamera([0, -2.7, 0.88], 0);
  const h = vp.objects.create({ setupId: OPAQUE_GFX });
  vp.objects.setPose(h, entry());
  return { vp, h };
}

describe('acgl2 viewport particles through the production wiring (Acgl2.scopeFor, ViewportSet.ownerOf, viewportHost().particles)', () => {
  it('particles.start on a viewport handle lands on that viewport\'s layer, draws in its render and not in the world; a world handle stays in the world list', () => {
    const c = core();
    const { vp, h } = viewportWith(c);
    expect(c.a.viewports!.ownerOf(h)).toBe(vp);
    const worldH = c.a.world!.dyn!.addObject(c.lib.objectFor(OPAQUE_GFX, false)!);
    expect(worldH).toBeGreaterThanOrEqual(0);
    expect(c.a.viewports!.ownerOf(worldH)).toBeNull();
    expect(c.a.scopeFor(worldH)).toBeNull();
    const eh = c.a.particles!.start(info(), h, -1, null, { inLandCell: false });
    expect(eh).toBeGreaterThan(0);
    expect(c.a.scopeFor(h)).toBe(vp.particlesIfAny);
    c.a.particles!.start(info(), worldH, -1, null, { inLandCell: false }); // a world object's emitter stays in the world manager
    c.a.particles!.update(0.016);
    c.a.particles!.beginFrame({ cameraPos: [0, 0, 0], degMul: 0 });
    expect(c.a.particles!.stats.emitters).toBe(1); // the world's own: the world object's, not the viewport's
    const from = c.r.fake.log.length;
    vp.render(TARGET, 0);
    expect(vp.particlesIfAny!.stats).toMatchObject({ emitters: 1, instances: 3 });
    expect(instanced(c.r.fake.log.slice(from))).toBe(1);
  });

  it('stop and destroy by the handle `start` returned work through the core, for a viewport emitter and a world one', () => {
    const c = core();
    const { vp, h } = viewportWith(c);
    const a = c.a.particles!.start(info(), h, -1, null, { inLandCell: false });
    const b = c.a.particles!.start(info(), h, -1, null, { inLandCell: false });
    expect(c.a.particles!.stop(a)).toBe(true);
    expect(c.a.particles!.destroy(b)).toBe(true);
    expect(c.a.particles!.destroy(b)).toBe(false);
    c.a.particles!.update(0.016);
    vp.render(TARGET, 0);
    expect(vp.particlesIfAny!.stats.emitters).toBe(1);
  });

  it('context loss with a live layer: after restoreContext the layer draws again and has made a VAO of its own, which the same restore without an emitter does not', () => {
    const run = (withEmitter: boolean): { vaos: number; instances: number; draws: number } => {
      const c = core();
      const { vp, h } = viewportWith(c);
      if (withEmitter) c.a.particles!.start(info(), h, -1, null, { inLandCell: false });
      c.a.particles!.update(0.016);
      vp.render(TARGET, 0);
      c.a.restoreContext();
      expect(c.a.finishPrograms()).toBeNull();
      const from = c.r.fake.log.length;
      c.a.particles!.update(0.016);
      vp.render(TARGET, 0);
      const calls = c.r.fake.log.slice(from);
      return { vaos: calls.filter((x) => x.name === 'createVertexArray').length, instances: vp.particlesIfAny?.stats.instances ?? 0, draws: instanced(calls) };
    };
    const without = run(false), withE = run(true);
    expect(withE.instances).toBe(3);
    expect(withE.draws).toBe(1);
    expect(withE.vaos).toBe(without.vaos + 1); // the layer's own VAO was lost with the context and is made again (a stale one would be re-linked, not re-created)
  });

  it('a second attachDats (the old manager disposed, a new one installed): no double dispose, the viewport gets a fresh layer, the old emitters are gone', () => {
    const c = core();
    const { vp, h } = viewportWith(c);
    const old = c.a.particles!;
    const eh = old.start(info(), h, -1, null, { inLandCell: false });
    const oldLayer = vp.particlesIfAny!;
    expect(old.layerCount).toBe(1);
    let disposed = 0;
    const realDispose = oldLayer.dispose.bind(oldLayer);
    oldLayer.dispose = (): void => { disposed++; realDispose(); };
    old.dispose(); // what attachDats does to the previous manager
    expect(old.layerCount).toBe(0);
    const fresh = c.install();
    expect(fresh.emitterOf(eh)).toBeUndefined();
    const layer = vp.particleLayer()!; // the viewport drops its old layer (already disposed with the manager) and takes one from the new manager
    expect(layer).not.toBe(oldLayer);
    expect(fresh.layerCount).toBe(1);
    expect(old.layerCount).toBe(0);
    expect(() => old.removeLayer(oldLayer)).not.toThrow(); // already gone from `old`: a no-op, not a second dispose
    expect(disposed).toBe(1);
    const eh2 = fresh.start(info(), h, -1, null, { inLandCell: false });
    expect(eh2).toBeGreaterThan(0);
    fresh.update(0.016);
    vp.render(TARGET, 0);
    expect(layer.stats.instances).toBe(3);
  });

  it('a viewport layer past its staging capacity drops and counts, on the layer and through the manager (the world path counts the same way)', () => {
    const c = core();
    const { vp, h } = viewportWith(c);
    c.a.particles!.start(info({ maxParticles: 5000, initialParticles: 5000 }), h, -1, null, { inLandCell: false });
    c.a.particles!.update(0.016);
    vp.render(TARGET, 0);
    const layer = vp.particlesIfAny!;
    expect(layer.stats.instances).toBe(0);
    expect(layer.stats.dropped).toBeGreaterThan(0);
    expect(c.a.particles!.layerDropped).toBe(layer.stats.dropped);
  });

  it('Particles.clear() is the world manager\'s only: a viewport layer keeps its emitters', () => {
    const c = core();
    const { vp, h } = viewportWith(c);
    c.a.particles!.start(info(), h, -1, null, { inLandCell: false });
    c.a.particles!.clear();
    c.a.particles!.update(0.016);
    vp.render(TARGET, 0);
    expect(vp.particlesIfAny!.stats.emitters).toBe(1);
  });
});
