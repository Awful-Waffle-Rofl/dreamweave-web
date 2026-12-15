/**
 * The cell-delayed material variant (models/RetailLighting.ts cellObjectVariantOf, models/MaterialOwnership.ts): a delayed-list material drawn inside a
 * building shares the `object` kind's program, minus whatever the shader extension leaves out of a `cellDelayed` material (`skipsCellDelayed`). These tests came with
 * the sun-shadow receiver step (the one step that opted out) and the shader registry that compiled it; both are gone under acgl2, so the tests now drive RetailLighting's
 * own hook with a stand-in extension. The stand-in implements only the extension contract RetailLighting calls (the `flags.cellDelayed` argument and
 * `skipsCellDelayed`, plus a `dwShOn` uniform and a `dwShadow *=` line so a compiled program differs); it does not reproduce the deleted registry, so these tests
 * pin RetailLighting's side of the contract and nothing about the registry. The mechanism itself is three shader plumbing: it goes with the three lighting path (D1).
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import { applyRetailLighting, cellObjectBaseOf, cellObjectVariantOf, isCellDelayedVariant, setCellLighting, setRetailShaderExtension, type RetailShaderExtension } from '../packages/renderer/src/models/RetailLighting.js';
import { retailLightingKindOf, type RetailLightingKind } from '@ac/world-geom/lightingMath.js';
import { markSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership.js';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';

afterEach(() => { setRetailShaderExtension(null); });

/**
 * A stand-in for the registry's extension with the sun-shadow receiver step: while `compiled` it adds `dwShOn` and a `dwShadow *=` line to the landscape and object
 * programs, except into a `cellDelayed` material; `skipsCellDelayed` is true exactly while that step is compiled. `keep` adds a step that does not opt out (`dwKeepMe`).
 */
function standInExtension(compiled: boolean, keep = false): RetailShaderExtension {
  const ext = ((shader: THREE.WebGLProgramParametersWithUniforms, kind: RetailLightingKind, flags?: { cellDelayed?: boolean }) => {
    if (keep && kind === 'object') { shader.uniforms.dwKeepMe = { value: 1 }; shader.fragmentShader = `uniform float dwKeepMe;\n${shader.fragmentShader}`; }
    if (!compiled || flags?.cellDelayed || (kind !== 'landscape' && kind !== 'object')) return;
    shader.uniforms.dwShOn = { value: 0 };
    shader.fragmentShader = `uniform float dwShOn;\n${shader.fragmentShader}\n// dwShadow *= 1.0 - dwShOn;`;
  }) as RetailShaderExtension;
  ext.skipsCellDelayed = () => compiled;
  return ext;
}
const install = (compiled: boolean, keep = false): void => { setRetailShaderExtension(standInExtension(compiled, keep), `stand${compiled ? '-shadows' : ''}${keep ? '-keep' : ''}`); };


// ---------------------------------------------------------------- cell-delayed variant: nothing in a cell takes a sun shadow

describe('cell-delayed variant: a delayed-list object inside a cell never receives the sun shadow, in any frame', () => {
  const highRegistry = (): void => install(true);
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
    install(false);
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
    install(true, true);
    const s = programOf(cellObjectVariantOf(transparent()));
    expect(['dwKeepMe' in s.uniforms, 'dwShOn' in s.uniforms]).toEqual([true, false]);
  });
});

// ---------------------------------------------------------------- re-review R1: per-object material state follows a delayed-list part across the cell swap

describe('re-review R2: the in-cell variant shares the base program unless a compiled step skips it', () => {
  const base = (): THREE.MeshLambertMaterial => { const m = applyRetailLighting(new THREE.MeshLambertMaterial({ transparent: true }), 'object'); markSharedMaterial(m); return m; };
  const withPreset = (preset: 'medium' | 'high'): void => install(preset === 'high');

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
