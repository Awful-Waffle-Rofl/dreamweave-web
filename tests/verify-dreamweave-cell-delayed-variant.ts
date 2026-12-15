/**
 * The cell-delayed material variant (models/RetailLighting.ts cellObjectVariantOf, models/MaterialOwnership.ts, shaderRegistry `skipsCellDelayed`): a delayed-list material drawn inside a
 * building shares the `object` kind's program, minus any compiled step that opts out. These tests came with the sun-shadow receiver step (the one step that opted out) and now use a stand-in
 * step with the same opt-out, because the receiver step went with the three shadow pass (C7). The mechanism itself is three shader plumbing: it goes with the three lighting path (D1).
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import { applyRetailLighting, cellObjectBaseOf, cellObjectVariantOf, isCellDelayedVariant, setCellLighting, setRetailShaderExtension } from '../packages/renderer/src/models/RetailLighting.js';
import { retailLightingKindOf } from '@ac/world-geom/lightingMath.js';
import { markSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership.js';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';
import { createRetailShaderRegistry, type RetailShaderStep } from '../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { STEP_ORDER } from '../packages/renderer/src/dreamweave/gfx/uniforms.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';

afterEach(() => { setRetailShaderExtension(null); });

/** A step that opts out of a cell's delayed-list program, shaped like the old receiver step: a `dwShOn` uniform and a `dwShadow *=` line, compiled with the `shadows` effect (High). */
function standInStep(): RetailShaderStep {
  return {
    id: 'shadows', order: STEP_ORDER.shadows, kinds: ['landscape', 'object'], skipsCellDelayed: true, compile: { effect: 'shadows' }, usesDirect: true,
    uniforms: { dwShOn: { value: 0 } }, fragmentPars: 'uniform float dwShOn;', fragmentLight: 'dwShadow *= 1.0 - dwShOn;', needsDirect: () => true,
  };
}


// ---------------------------------------------------------------- cell-delayed variant: nothing in a cell takes a sun shadow

describe('cell-delayed variant: a delayed-list object inside a cell never receives the sun shadow, in any frame', () => {
  const highRegistry = (): void => {
    const reg = createRetailShaderRegistry();
    reg.add(standInStep());
    reg.setCompiled(presetEffects('high'));
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
  };
  const programOf = (m: THREE.Material) => {
    const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: THREE.ShaderLib.lambert.vertexShader, fragmentShader: THREE.ShaderLib.lambert.fragmentShader };
    (m as THREE.MeshLambertMaterial).onBeforeCompile(shader as never, null as never);
    return shader;
  };
  const receives = (m: THREE.Material): boolean => { const s = programOf(m); return 'dwShOn' in s.uniforms && s.fragmentShader.includes('dwShadow *='); };
  const transparent = (): THREE.MeshLambertMaterial => { const m = applyRetailLighting(new THREE.MeshLambertMaterial({ transparent: true, opacity: 0.6 }), 'object'); markSharedMaterial(m); return m; };
  const clipList = (): THREE.MeshLambertMaterial => {
    const m = applyRetailLighting(new THREE.MeshLambertMaterial({ transparent: true, alphaTest: 0.5, map: new THREE.DataTexture(new Uint8Array(4), 1, 1) }), 'object');
    m.userData.acClipList = true;
    m.blending = THREE.CustomBlending; m.blendSrc = THREE.OneFactor; m.blendEquation = THREE.AddEquation;
    markSharedMaterial(m);
    return m;
  };

  it('control: the same materials OUTSIDE a cell (the base) compile the receiver', () => {
    highRegistry();
    expect([receives(transparent()), receives(clipList())]).toEqual([true, true]);
  });

  it('inside a cell the transparent and the clip-list material resolve to a variant that does not compile the receiver; an opaque one is a plain cellobject', () => {
    highRegistry();
    for (const base of [transparent(), clipList()]) {
      const v = cellObjectVariantOf(base) as THREE.MeshLambertMaterial;
      expect(v).not.toBe(base);
      expect(isCellDelayedVariant(v)).toBe(true);
      expect(retailLightingKindOf(v)).toBe('object'); // still the sun and ambient light set: retail draws these after DrawCells restored the sun
      expect(receives(v)).toBe(false);
      expect(cellObjectVariantOf(base)).toBe(v); // cached
      expect(cellObjectBaseOf(v)).toBe(base); // and leaving the cell restores the base
      expect(v.customProgramCacheKey()).not.toBe(base.customProgramCacheKey());
    }
    const opaque = applyRetailLighting(new THREE.MeshLambertMaterial(), 'object');
    const cv = cellObjectVariantOf(opaque);
    expect([retailLightingKindOf(cv), isCellDelayedVariant(cv)]).toEqual(['cellobject', false]);
  });

  it('the variant is the object program with the receiver left out and nothing else changed (same sun term, same ambient, same fog)', () => {
    highRegistry();
    const v = programOf(cellObjectVariantOf(transparent()));
    // The reference: the same base compiled while the shadows preset is not chosen (no receiver step compiled anywhere).
    const reg = createRetailShaderRegistry();
    reg.add(standInStep());
    reg.setCompiled(presetEffects('medium'));
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
    const ref = programOf(transparent());
    expect(v.vertexShader).toBe(ref.vertexShader);
    expect(v.fragmentShader).toBe(ref.fragmentShader);
    expect(Object.keys(v.uniforms).sort()).toEqual(Object.keys(ref.uniforms).sort());
  });

  it('setCellLighting swaps a delayed-list mesh to the no-receiver variant in a cell and back to the receiving base outside', () => {
    highRegistry();
    const base = transparent();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), base);
    const root = new THREE.Group(); root.add(mesh);
    setCellLighting(root, true);
    expect(isCellDelayedVariant(mesh.material as THREE.Material)).toBe(true);
    expect(receives(mesh.material as THREE.Material)).toBe(false);
    setCellLighting(root, false);
    expect(mesh.material).toBe(base);
    expect(receives(mesh.material as THREE.Material)).toBe(true);
  });

  it('a step opts out only by its own flag: a step without skipsCellDelayed is still compiled into the variant', () => {
    const reg = createRetailShaderRegistry();
    const keep = { id: 'keepme', order: 1, kinds: ['object'] as const, compile: 'always' as const, uniforms: { dwKeepMe: { value: 1 } }, fragmentPars: 'uniform float dwKeepMe;\n' };
    reg.add(keep as never);
    reg.add(standInStep());
    reg.setCompiled(presetEffects('high'));
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
    const s = programOf(cellObjectVariantOf(transparent()));
    expect(['dwKeepMe' in s.uniforms, 'dwShOn' in s.uniforms]).toEqual([true, false]);
  });
});

// ---------------------------------------------------------------- re-review R1: per-object material state follows a delayed-list part across the cell swap

describe('re-review R2: the in-cell variant shares the base program unless a compiled step skips it', () => {
  const base = (): THREE.MeshLambertMaterial => { const m = applyRetailLighting(new THREE.MeshLambertMaterial({ transparent: true }), 'object'); markSharedMaterial(m); return m; };
  const withPreset = (preset: 'medium' | 'high'): void => {
    const reg = createRetailShaderRegistry();
    reg.add(standInStep());
    reg.setCompiled(presetEffects(preset));
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
  };

  it('no extension (Classic, the upstream edition): the same program key as the base', () => {
    setRetailShaderExtension(null);
    const b = base();
    expect(cellObjectVariantOf(b).customProgramCacheKey()).toBe(b.customProgramCacheKey());
  });

  it('Medium (shadows not compiled): the same key; High (the receiver compiled): its own key, and a preset change moves it without remaking the variant', () => {
    withPreset('medium');
    const b = base();
    const v = cellObjectVariantOf(b);
    expect(v.customProgramCacheKey()).toBe(b.customProgramCacheKey());
    withPreset('high');
    expect(v.customProgramCacheKey()).not.toBe(b.customProgramCacheKey());
    expect(v.customProgramCacheKey()).toContain('|celldelayed');
    withPreset('medium');
    expect(v.customProgramCacheKey()).toBe(b.customProgramCacheKey());
  });

  it('the registry reports skipsCellDelayed only for a compiled step that applies to object and opts out', () => {
    const reg = createRetailShaderRegistry();
    reg.add(standInStep());
    reg.setCompiled(presetEffects('medium'));
    expect(reg.extension().skipsCellDelayed?.()).toBe(false);
    reg.setCompiled(presetEffects('high'));
    expect(reg.extension().skipsCellDelayed?.()).toBe(true);
  });
});

// ---------------------------------------------------------------- F2 remainder: the real SceneManager runs the world draw hook once per frame

describe('F2: SceneManager.render runs the world draw hook once per frame', () => {
  it('two real render() calls run the hook once each (the indoor view is no longer drawn through three: the render counter and the memo hand-off to renderIndoorView are gone)', () => {
    const sm = new SceneManager();
    let passes = 0;
    (sm as unknown as { renderer: unknown }).renderer = {
      domElement: { style: { visibility: 'visible' } }, autoClear: true, render: () => {}, clearDepth: () => {}, info: { programs: null },
    };
    sm.worldDrawHook = () => { passes++; };
    sm.camera.updateMatrixWorld(true);
    for (const n of [1, 2, 3]) {
      passes = 0;
      sm.render();
      expect([n, passes]).toEqual([n, 1]);
    }
    expect((sm as unknown as Record<string, unknown>).renderSerial).toBeUndefined();
    expect((sm as unknown as Record<string, unknown>).indoorView).toBeUndefined();
  });

  it('with no world draw hook (before the acgl2 install, after its dispose) a frame draws nothing: three\'s render is never called, with or without a frame hook, and the hook draws once it is set', () => {
    const sm = new SceneManager();
    let renders = 0;
    (sm as unknown as { renderer: unknown }).renderer = {
      domElement: { style: { visibility: 'visible' } }, autoClear: true, render: () => { renders++; }, clearDepth: () => {}, info: { programs: null },
    };
    sm.scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()));
    sm.camera.updateMatrixWorld(true);
    expect(sm.worldDrawHook).toBeNull();
    sm.render();
    expect(renders).toBe(0);
    let framed = 0;
    sm.frameHook = (_r, drawWorld) => { framed++; drawWorld(); };
    sm.render();
    expect([framed, renders]).toEqual([1, 0]); // a frame hook runs around a world draw that is empty
    let passes = 0;
    sm.worldDrawHook = () => { passes++; };
    sm.render();
    expect([framed, passes, renders]).toEqual([2, 1, 0]); // the hook draws; three's own render still is not called by the manager
    sm.worldDrawHook = null; // teardown
    sm.render();
    expect([passes, renders]).toEqual([1, 0]);
  });
});
