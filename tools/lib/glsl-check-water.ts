/**
 * glsl-compile-check provider `water`: every Enhanced water program, as three.js would upload it. Five retail-lit
 * landscape materials (running and sea water bases, running and fresh water overlays, a land overlay) are recorded with
 * the water registry and patched at each compiled tier (1-3), under three shader variants: plain retail, with the
 * landscape detail pass, and with the Enhanced scaffold extension. A real three.js WebGLRenderer on the stub GL context
 * (tests/_harness/stubGl.ts) runs the whole program build and the sources it hands to gl.shaderSource are captured.
 * 3 variants x 5 materials x 3 tiers = 45 programs (the land overlay at Low is its retail program: role 3 is not
 * patched below Medium, and the retail program is worth compiling as a baseline).
 */
import * as THREE from 'three';
import { applyRetailLighting, setRetailShaderExtension } from '../../packages/renderer/src/models/RetailLighting.js';
import { detailTexturing } from '../../packages/renderer/src/models/DetailTexturing.js';
import { createRetailShaderRegistry } from '../../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { recordTerrainMaterial, resetWaterMaterialsForTests, waterMaterials } from '../../packages/renderer/src/dreamweave/gfx/water/registry.js';
import { createWaterPatchLifecycle } from '../../packages/renderer/src/dreamweave/gfx/water/materials.js';
import { createStubRenderer } from '../../tests/_harness/stubGl.ts';
import type { GlslProgram, GlslProgramProvider } from './glsl-check.ts';

/** Draw one mesh with `material` on a stub-GL WebGLRenderer and return the two sources three.js uploaded. */
export function captureSources(material: THREE.Material, scene: THREE.Scene, camera: THREE.Camera, renderer: THREE.WebGLRenderer, sink: string[]): { vertex: string; fragment: string } {
  sink.length = 0;
  const geo = new THREE.PlaneGeometry(10, 10);
  geo.setAttribute('uv1', geo.getAttribute('uv'));
  const mesh = new THREE.Mesh(geo, material);
  scene.add(mesh);
  try { renderer.render(scene, camera); } finally { scene.remove(mesh); geo.dispose(); }
  if (sink.length !== 2) throw new Error(`glsl-check water: expected 2 shader sources for one new program, got ${sink.length}`);
  return { vertex: sink[0], fragment: sink[1] };
}

const VARIANTS = ['retail', 'detail', 'scaffold'] as const;
const MATERIALS: ReadonlyArray<{ terrainType: number; role: 'base' | 'blend'; label: string }> = [
  { terrainType: 0x10, role: 'base', label: 'running-base' },
  { terrainType: 0x14, role: 'base', label: 'sea-base' },
  { terrainType: 0x10, role: 'blend', label: 'running-overlay' },
  { terrainType: 0x11, role: 'blend', label: 'fresh-overlay' },
  { terrainType: 0x01, role: 'blend', label: 'land-overlay' },
];

export function waterPrograms(): GlslProgram[] {
  const out: GlslProgram[] = [];
  const tex = (): THREE.DataTexture => new THREE.DataTexture(new Uint8Array(64), 4, 4);
  for (const variant of VARIANTS) {
    resetWaterMaterialsForTests();
    try {
      if (variant === 'detail') detailTexturing.setLandscapeRule({ fadeMinZ: 20, fadeMaxZ: 80 });
      if (variant === 'scaffold') { const reg = createRetailShaderRegistry(); setRetailShaderExtension(reg.extension(), reg.cacheKey()); }
      const { renderer, stub } = createStubRenderer(64, 64);
      const sink: string[] = [];
      (stub.gl as unknown as { shaderSource: (s: unknown, src: string) => void }).shaderSource = (_s, src) => { sink.push(src); };
      const scene = new THREE.Scene();
      scene.add(new THREE.DirectionalLight(), new THREE.AmbientLight());
      scene.fog = new THREE.Fog(0x888888, 10, 100);
      const camera = new THREE.PerspectiveCamera();
      camera.position.set(0, 5, 10);
      camera.lookAt(0, 0, 0);
      const labels = new Map<THREE.Material, string>();
      for (const m of MATERIALS) {
        const mat = m.role === 'base'
          ? new THREE.MeshLambertMaterial({ map: tex(), side: THREE.DoubleSide })
          : new THREE.MeshLambertMaterial({ map: tex(), alphaMap: tex(), transparent: true, side: THREE.DoubleSide });
        applyRetailLighting(mat, 'landscape');
        recordTerrainMaterial(mat, { terrainType: m.terrainType, role: m.role, coarse: false });
        labels.set(mat, m.label);
      }
      const life = createWaterPatchLifecycle();
      for (const tier of [1, 2, 3] as const) {
        life.setCompiled(tier);
        for (const rec of waterMaterials.records()) {
          const src = captureSources(rec.material, scene, camera, renderer, sink);
          out.push({ name: `water/${variant}/tier${tier}/${labels.get(rec.material)}`, ...src });
        }
        const failed = life.entries().filter((e) => e.status === 'failed');
        if (failed.length) throw new Error(`glsl-check water: the patch failed on ${failed.length} material(s): ${failed[0].error}`);
      }
      life.setCompiled(0);
      renderer.dispose();
    } finally {
      detailTexturing.setLandscapeRule(null);
      setRetailShaderExtension(null);
      resetWaterMaterialsForTests();
    }
  }
  return out;
}

export const WATER_PROVIDER: GlslProgramProvider = {
  id: 'water',
  description: 'Enhanced water: 3 variants (retail, landscape detail, scaffold) x 5 materials x tiers 1-3',
  programs: waterPrograms,
};
