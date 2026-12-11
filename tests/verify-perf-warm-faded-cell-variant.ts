/**
 * perf/warm-faded-in-cell-variant - the cover warm compiles the faded copy of the in-cell variant.
 *
 * At the High preset a transparent or clip-map part inside a building draws an in-cell material of its own (no sun-shadow receiver). When that part FADES there (a creature that materializes,
 * dies or cloaks inside a building) it draws a faded copy of that material: a third program shape (a clip-map surface loses its alpha test and goes transparent). These tests drive the REAL
 * RendererWarmup through a REAL three.js WebGLRenderer on the recording stub context and assert on what the first faded-in-cell frame creates (the consumer), on the sliced path and the KHR
 * batch path, for single-material meshes and material-array meshes. Every case that expects 0 has a control that drops only the new hook and expects programs.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import { RendererWarmup, PARALLEL_COMPILE_EXT } from '../packages/renderer/src/scene/RendererWarmup.js';
import { createStubRenderer } from './_harness/stubGl.js';
import { ShadowFrame } from '../packages/renderer/src/dreamweave/gfx/shadows/pass.js';
import { createShadowsStep } from '../packages/renderer/src/dreamweave/gfx/shadows/receiver.js';
import { createRetailShaderRegistry } from '../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { applyRetailLighting, setCellLighting, setRetailShaderExtension } from '../packages/renderer/src/models/RetailLighting.js';
import { markSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership.js';
import { PHYSICS_STATE_KEY, setPartTranslucency, warmVariantHooks } from '../packages/renderer/src/models/ObjectTranslucency.js';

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

type HookName = 'faded' | 'cell' | 'cellFaded';
const ALL: readonly HookName[] = ['faded', 'cell', 'cellFaded'];
const WITHOUT_NEW: readonly HookName[] = ['faded', 'cell'];

/** Warm under the cover with the chosen hooks (from warmVariantHooks, as main.ts spreads them), lift it, draw outdoors; then `act` walks the creatures through the cell / fade steps. */
async function warmThen(opts: { khr: boolean; preset: 'medium' | 'high' | null; hooks: readonly HookName[]; creatures?: number; arrayMaterials?: boolean }) {
  install(opts.preset);
  const clock = { ms: 0 };
  const { renderer, stub } = createStubRenderer(64, 64, { extensions: opts.khr ? [PARALLEL_COMPILE_EXT] : [] });
  const w = build(opts.creatures ?? 2, opts.arrayMaterials === true);
  const env = { covered: true };
  const h = warmVariantHooks();
  const warm = new RendererWarmup(renderer, w.scene, w.camera, {
    isCovered: () => env.covered, contentVersion: () => 1, clock: () => clock.ms,
    ...(opts.hooks.includes('faded') ? { variantFor: h.variantFor } : {}),
    ...(opts.hooks.includes('cell') ? { cellVariantFor: h.cellVariantFor } : {}),
    ...(opts.hooks.includes('cellFaded') ? { cellFadedVariantFor: h.cellFadedVariantFor } : {}),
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
  const created = (): number => stub.log.programsCreated;
  const fade = (t: number): void => { for (const p of w.players) for (const part of p.children) setPartTranslucency(part, t); };
  const enterCell = (): void => { for (const p of w.players) setCellLighting(p, true); };
  /** Programs created by `step` followed by one world draw. */
  const draw = (step: () => void): number => { const c0 = created(); step(); renderer.render(w.scene, w.camera); return created() - c0; };
  return { warm, w, draw, fade, enterCell };
}

for (const khr of [false, true]) {
  for (const arrayMaterials of [false, true]) {
    describe(`warm-up of the faded in-cell variant (${khr ? 'KHR batch path' : 'sliced path'}, ${arrayMaterials ? 'material-array meshes' : 'single-material meshes'})`, () => {
      const base = { khr, arrayMaterials } as const;

      it('control: without the hook, the first fade inside a cell at High creates the faded in-cell programs', async () => {
        const r = await warmThen({ ...base, preset: 'high', hooks: WITHOUT_NEW });
        expect(r.draw(r.enterCell)).toBe(0); // the in-cell variants themselves are warmed (cellVariantFor)
        expect(r.draw(() => r.fade(0.5))).toBeGreaterThanOrEqual(1);
      });

      it('with the hook: the first fade inside a cell creates nothing, and neither does restoring it', async () => {
        const r = await warmThen({ ...base, preset: 'high', hooks: ALL });
        expect(r.draw(r.enterCell)).toBe(0);
        expect(r.draw(() => r.fade(0.5))).toBe(0);
        expect(r.draw(() => r.fade(0))).toBe(0);
      });

      it('control: a creature already faded outdoors that walks into a cell creates programs without the hook; with it, none', async () => {
        const without = await warmThen({ ...base, preset: 'high', hooks: WITHOUT_NEW });
        without.fade(0.5);
        without.draw(() => {});
        expect(without.draw(without.enterCell)).toBeGreaterThanOrEqual(1);
        const withIt = await warmThen({ ...base, preset: 'high', hooks: ALL });
        withIt.fade(0.5);
        expect(withIt.draw(() => {})).toBe(0);
        expect(withIt.draw(withIt.enterCell)).toBe(0);
      });

      it('one compile per surface however many creatures wear it', async () => {
        const few = await warmThen({ ...base, preset: 'high', hooks: ALL, creatures: 1 });
        const many = await warmThen({ ...base, preset: 'high', hooks: ALL, creatures: 5 });
        expect(many.warm.stats.variantsCompiled).toBe(few.warm.stats.variantsCompiled);
        expect(many.warm.stats.variantsSkippedBySignature).toBe(0);
        many.enterCell();
        expect(many.draw(() => many.fade(0.5))).toBe(0);
      });

      it('Medium: nothing extra is queued, and the fade inside a cell still creates nothing (it shares the faded base program)', async () => {
        const without = await warmThen({ ...base, preset: 'medium', hooks: WITHOUT_NEW });
        const withIt = await warmThen({ ...base, preset: 'medium', hooks: ALL });
        expect(withIt.warm.stats.variantsCompiled).toBe(without.warm.stats.variantsCompiled);
        withIt.enterCell();
        expect(withIt.draw(() => withIt.fade(0.5))).toBe(0);
      });

      it('no shader extension (Classic, the upstream edition): nothing extra is queued', async () => {
        const without = await warmThen({ ...base, preset: null, hooks: WITHOUT_NEW });
        const withIt = await warmThen({ ...base, preset: null, hooks: ALL });
        expect(withIt.warm.stats.variantsCompiled).toBe(without.warm.stats.variantsCompiled);
      });

      it('High queues exactly the extra compile the new hook adds (one per surface that has a faded in-cell shape)', async () => {
        const without = await warmThen({ ...base, preset: 'high', hooks: WITHOUT_NEW });
        const withIt = await warmThen({ ...base, preset: 'high', hooks: ALL });
        expect(withIt.warm.stats.variantsCompiled).toBe(without.warm.stats.variantsCompiled + 2); // the glass and the clip-map surface
      });
    });
  }
}

describe('warmVariantHooks: the faded in-cell hook', () => {
  it('returns all three hooks; the faded in-cell variant is the faded copy of the in-cell variant, server objects at a preset that skips cells only', () => {
    install('high');
    const w = build(1);
    const part = w.players[0].children[1].children[0] as THREE.Mesh; // the clip-map part
    const h = warmVariantHooks();
    expect(Object.keys(h).sort()).toEqual(['cellFadedVariantFor', 'cellVariantFor', 'variantFor']);
    const v = h.cellFadedVariantFor(part, w.foliage) as THREE.MeshLambertMaterial | null;
    expect(v).not.toBeNull();
    expect([v!.transparent, v!.alphaTest, v!.depthWrite]).toEqual([true, 0, false]);
    expect(h.cellFadedVariantFor(part, w.foliage)).toBe(v); // one per in-cell variant
    // the program key is the one the real fade inside the cell draws with
    setCellLighting(w.players[0], true);
    setPartTranslucency(w.players[0].children[1], 0.5);
    const drawn = part.material as THREE.MeshLambertMaterial;
    expect(v!.customProgramCacheKey()).toBe(drawn.customProgramCacheKey());
    expect(v!.customProgramCacheKey()).toContain('|celldelayed');
    // not for static content, not for an opaque surface, not off High
    const prop = new THREE.Mesh(new THREE.BoxGeometry(), w.foliage);
    w.scene.add(prop);
    expect(h.cellFadedVariantFor(prop, w.foliage)).toBeNull();
    expect(h.cellFadedVariantFor(part, w.opaque)).toBeNull();
    install('medium');
    expect(h.cellFadedVariantFor(part, w.foliage)).toBeNull();
    install(null);
    expect(h.cellFadedVariantFor(part, w.foliage)).toBeNull();
  });
});
