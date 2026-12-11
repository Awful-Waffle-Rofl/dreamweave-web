/**
 * perf/indoor-shadow-skip - the cover warm compiles the in-cell variant of a transparent or clip-map part.
 *
 * At the High preset the sun-shadow receiver is left out of the program of a delayed-list material inside a building (RetailLighting cellDelayedVariantOf), so the first such part to
 * walk into a cell draws a program nobody has linked. These tests drive the REAL RendererWarmup through a REAL three.js WebGLRenderer on the recording stub context and assert on what
 * the first in-cell frame creates and links (the consumer), on both the sliced path (no KHR_parallel_shader_compile) and the KHR batch path.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import { RendererWarmup, PARALLEL_COMPILE_EXT } from '../packages/renderer/src/scene/RendererWarmup.js';
import { createStubRenderer } from './_harness/stubGl.js';
import { ShadowFrame } from '../packages/renderer/src/dreamweave/gfx/shadows/pass.js';
import { createShadowsStep } from '../packages/renderer/src/dreamweave/gfx/shadows/receiver.js';
import { createRetailShaderRegistry } from '../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { applyRetailLighting, cellDelayedVariantForWarmup, cellObjectVariantOf, setCellLighting, setRetailShaderExtension } from '../packages/renderer/src/models/RetailLighting.js';
import { markSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership.js';
import { isServerObjectNode, PHYSICS_STATE_KEY, setPartTranslucency, warmCellVariantFor, warmVariantHooks } from '../packages/renderer/src/models/ObjectTranslucency.js';

const FRAME_MS = 16;
const settle = () => new Promise<void>((res) => setImmediate(res));

afterEach(() => setRetailShaderExtension(null));

function install(preset: 'medium' | 'high' | null): void {
  if (preset === null) { setRetailShaderExtension(null); return; }
  const reg = createRetailShaderRegistry();
  reg.add(createShadowsStep(new ShadowFrame().uniforms, () => true));
  reg.setCompiled(presetEffects(preset));
  setRetailShaderExtension(reg.extension(), reg.cacheKey());
}

function tex(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  t.needsUpdate = true;
  return t;
}

interface Built { scene: THREE.Scene; camera: THREE.PerspectiveCamera; players: THREE.Group[]; glass: THREE.MeshLambertMaterial; foliage: THREE.MeshLambertMaterial; opaque: THREE.MeshLambertMaterial }

/** A small lit world and `n` server objects (creatures) sharing one glass surface (transparent) and one foliage surface (clip-map); `opaque` is only for the helper's own test. */
function build(n: number, arrayMaterials = false): Built {
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x808080, 10, 500);
  const camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.1, 2000);
  camera.position.set(10, 2, 10);
  camera.updateMatrixWorld(true);
  for (let i = 0; i < 4; i++) { const l = new THREE.PointLight(0xffffff, i === 0 ? 1 : 0, 10, 1); l.position.set(i, 1, 0); scene.add(l); }
  scene.add(new THREE.DirectionalLight(0xffffff, 1), new THREE.AmbientLight(0x404040));
  const glass = markSharedMaterial(applyRetailLighting(new THREE.MeshLambertMaterial({ map: tex(), transparent: true, opacity: 0.6, side: THREE.DoubleSide }), 'object'));
  const foliage = markSharedMaterial(applyRetailLighting(new THREE.MeshLambertMaterial({ map: tex(), alphaTest: 0.5 }), 'object'));
  foliage.userData.acClipList = true;
  const opaque = markSharedMaterial(applyRetailLighting(new THREE.MeshLambertMaterial({ color: 0x884422 }), 'object'));
  const players: THREE.Group[] = [];
  for (let k = 0; k < n; k++) {
    const root = new THREE.Group();
    root.name = `creature_${k}`;
    root.userData[PHYSICS_STATE_KEY] = 0;
    // The creature wears the two delayed-list surfaces only: an opaque part gets its own `cellobject` clone on entry, a separate program the cover warm does not queue and this suite does not measure.
    [glass, foliage].forEach((m, i) => {
      const part = new THREE.Group(); part.name = `part_${i}`;
      part.add(new THREE.Mesh(new THREE.BoxGeometry(), arrayMaterials ? [m] : m)); // a mesh with several surfaces holds a material array
      root.add(part);
    });
    root.position.set(k * 2, 0, 0);
    scene.add(root);
    players.push(root);
  }
  return { scene, camera, players, glass, foliage, opaque };
}


/** Warm under the cover with the main.ts hooks, lift it, draw once, then walk every creature into a cell and draw: what the walk-in frame creates. */
async function warmThenEnterCell(opts: { khr: boolean; preset: 'medium' | 'high' | null; cellHook: boolean; fadedHook?: boolean; creatures?: number; fadeOutside?: boolean; arrayMaterials?: boolean }) {
  install(opts.preset);
  const clock = { ms: 0 };
  const { renderer, stub } = createStubRenderer(64, 64, { extensions: opts.khr ? [PARALLEL_COMPILE_EXT] : [] });
  const w = build(opts.creatures ?? 2, opts.arrayMaterials === true);
  const env = { covered: true };
  const warm = new RendererWarmup(renderer, w.scene, w.camera, {
    isCovered: () => env.covered, contentVersion: () => 1, clock: () => clock.ms,
    // The hooks main.ts spreads into the warm, from the one function that builds them; a case drops the one it does not exercise.
    ...(() => { const h = warmVariantHooks(); return { ...(opts.fadedHook ? { variantFor: h.variantFor } : {}), ...(opts.cellHook ? { cellVariantFor: h.cellVariantFor } : {}) }; })(),
    coverBatches: opts.khr,
  });
  for (let i = 0; i < 800; i++) {
    clock.ms += FRAME_MS;
    warm.tick(clock.ms);
    await settle();
    if (i > 5 && !warm.busy && warm.stats.sweepRenders > 0) break;
  }
  env.covered = false;
  renderer.render(w.scene, w.camera); // the world draws outdoors
  let fadeCreated = 0;
  if (opts.fadeOutside) { // the creatures materialize outdoors first: the faded copies' programs, then back to authored
    const f0 = stub.log.programsCreated;
    for (const p of w.players) for (const part of p.children) setPartTranslucency(part, 0.5);
    renderer.render(w.scene, w.camera);
    fadeCreated = stub.log.programsCreated - f0;
    for (const p of w.players) for (const part of p.children) setPartTranslucency(part, 0);
    renderer.render(w.scene, w.camera);
  }
  const created0 = stub.log.programsCreated, links0 = stub.log.linkWaits;
  for (const p of w.players) setCellLighting(p, true);
  renderer.render(w.scene, w.camera); // the first in-cell frame
  return { warm, w, created: stub.log.programsCreated - created0, links: stub.log.linkWaits - links0, fadeCreated };
}

for (const khr of [false, true]) {
  describe(`warm-up of the in-cell variant (${khr ? 'KHR batch path' : 'sliced path'})`, () => {
    it('control: without the hook, the first in-cell frame at High creates and links the variants\' programs (the transparent and the clip-map surface)', async () => {
      const r = await warmThenEnterCell({ khr, preset: 'high', cellHook: false });
      expect(r.created).toBeGreaterThanOrEqual(2);
      expect(r.links).toBeGreaterThanOrEqual(2);
    });

    it('with the hook, the cover warm compiled them: the first in-cell frame creates and links nothing', async () => {
      const r = await warmThenEnterCell({ khr, preset: 'high', cellHook: true });
      expect(r.created).toBe(0);
      // The sliced warm links each program itself under the cover; the KHR warm compileAsyncs them and the driver links off-thread, so the stub's first-query count there is not a cost (same as the faded variants).
      if (!khr) expect(r.links).toBe(0);
      expect(r.warm.stats.variantsCompiled).toBeGreaterThanOrEqual(2);
    });

    it('one compile per surface however many creatures wear it (one programSignature)', async () => {
      const few = await warmThenEnterCell({ khr, preset: 'high', cellHook: true, creatures: 1 });
      const many = await warmThenEnterCell({ khr, preset: 'high', cellHook: true, creatures: 5 });
      expect(many.warm.stats.variantsCompiled).toBe(few.warm.stats.variantsCompiled);
      expect(many.created).toBe(0);
      expect(many.warm.stats.variantsSkippedBySignature).toBe(0); // a surface the five creatures share is looked at once, not once a creature
    });

    it('a creature with both a faded and an in-cell variant gets both compiled', async () => {
      const both = await warmThenEnterCell({ khr, preset: 'high', cellHook: true, fadedHook: true, fadeOutside: true });
      const faded = await warmThenEnterCell({ khr, preset: 'high', cellHook: false, fadedHook: true });
      const cell = await warmThenEnterCell({ khr, preset: 'high', cellHook: true, fadedHook: false });
      expect(both.warm.stats.variantsCompiled).toBe(faded.warm.stats.variantsCompiled + cell.warm.stats.variantsCompiled);
      expect(both.created).toBe(0); // the in-cell programs are there...
      expect(both.fadeCreated).toBe(0); // ...and so are the faded ones (a mesh with two variants must not lose the first to the second)
      // control: the fade outdoors does create programs when the faded hook is absent
      const noFaded = await warmThenEnterCell({ khr, preset: 'high', cellHook: true, fadedHook: false, fadeOutside: true });
      expect(noFaded.fadeCreated).toBeGreaterThan(0);
    });

    it('a mesh holding a material ARRAY with both a faded and an in-cell variant of the same slot gets both compiled', async () => {
      const both = await warmThenEnterCell({ khr, preset: 'high', cellHook: true, fadedHook: true, fadeOutside: true, arrayMaterials: true });
      expect(both.created).toBe(0);
      expect(both.fadeCreated).toBe(0);
      const cellOnly = await warmThenEnterCell({ khr, preset: 'high', cellHook: true, fadedHook: false, arrayMaterials: true });
      expect(cellOnly.created).toBe(0);
    });

    it('Medium (the receiver is not compiled): no in-cell program of its own, so nothing to warm and nothing created on entry', async () => {
      const r = await warmThenEnterCell({ khr, preset: 'medium', cellHook: true });
      expect(r.warm.stats.variantsCompiled).toBe(0);
      expect(r.created).toBe(0);
    });

    it('no shader extension (Classic, the upstream edition): nothing queued', async () => {
      const r = await warmThenEnterCell({ khr, preset: null, cellHook: true });
      expect(r.warm.stats.variantsCompiled).toBe(0);
      expect(r.created).toBe(0);
    });
  });
}

describe('warmVariantHooks (what main.ts spreads into the warm)', () => {
  it('returns both hooks: the faded copy and the in-cell variant, server objects only, one faded copy per base material', () => {
    install('high');
    const w = build(1);
    const part = w.players[0].children[0].children[0] as THREE.Mesh;
    const h = warmVariantHooks();
    expect(Object.keys(h).sort()).toEqual(['cellFadedVariantFor', 'cellVariantFor', 'variantFor']); // the third hook is pinned in verify-perf-warm-faded-cell-variant.ts
    const faded = h.variantFor(part, w.glass);
    expect(faded).not.toBeNull();
    expect(h.variantFor(part, w.glass)).toBe(faded);
    expect(h.cellVariantFor(part, w.glass)).not.toBeNull();
    const prop = new THREE.Mesh(new THREE.BoxGeometry(), w.glass);
    w.scene.add(prop);
    expect([h.variantFor(prop, w.glass), h.cellVariantFor(prop, w.glass)]).toEqual([null, null]);
  });
});

describe('warmCellVariantFor (the hook main.ts hands the warm)', () => {
  it('only a server object has an in-cell variant to warm; static content (built with its in-cell material already) has none', () => {
    install('high');
    const w = build(1);
    const part = w.players[0].children[0].children[0] as THREE.Mesh; // the glass part of a creature
    expect(isServerObjectNode(part)).toBe(true);
    expect(warmCellVariantFor(part, w.glass)).not.toBeNull();
    const prop = new THREE.Mesh(new THREE.BoxGeometry(), w.glass);
    w.scene.add(prop);
    expect(isServerObjectNode(prop)).toBe(false);
    expect(warmCellVariantFor(prop, w.glass)).toBeNull();
  });
});

describe('cellDelayedVariantForWarmup', () => {
  it('answers the instance setCellLighting swaps in, only for a delayed-list object material at a preset that skips cells', () => {
    install('high');
    const w = build(1);
    const v = cellDelayedVariantForWarmup(w.glass);
    expect(v).not.toBeNull();
    expect(v).not.toBe(w.glass);
    expect(cellObjectVariantOf(w.glass)).toBe(v); // the same instance: warming it warms what the swap draws
    expect(cellDelayedVariantForWarmup(w.foliage)).not.toBeNull();
    expect(cellDelayedVariantForWarmup(w.opaque)).toBeNull();
    expect(cellDelayedVariantForWarmup(v as THREE.Material)).toBeNull(); // a variant has no variant
    expect(cellDelayedVariantForWarmup(new THREE.MeshBasicMaterial({ transparent: true }))).toBeNull();
    install('medium');
    expect(cellDelayedVariantForWarmup(w.glass)).toBeNull();
    install(null);
    expect(cellDelayedVariantForWarmup(w.glass)).toBeNull();
  });

  it('a forced re-swap into a cell while already in it keeps the one variant (never a variant of a variant) and leaving still restores the base', () => {
    install('high');
    const w = build(1);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), w.glass);
    const root = new THREE.Group(); root.add(mesh);
    setCellLighting(root, true);
    const v = mesh.material;
    setCellLighting(root, true, true);
    expect(mesh.material).toBe(v);
    setCellLighting(root, false);
    expect(mesh.material).toBe(w.glass);
  });
});
