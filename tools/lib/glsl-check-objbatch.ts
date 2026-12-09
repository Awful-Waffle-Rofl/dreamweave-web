/**
 * glsl-compile-check provider `objbatch`: the programs the object batch (dreamweave/perf/objectBatch, default on in DreamWeave)
 * compiles. A real ObjectBatchRegistry batches one shared part per material kind (Lambert front-side, Lambert double-sided,
 * Basic) into its BatchedMesh and a real three.js WebGLRenderer on the stub GL context draws it, so the sources captured at
 * gl.shaderSource are the batch material's own: the retail lighting or sampler-bias patch, then the layer fetch. Two shader
 * variants: plain retail, and with the Enhanced scaffold extension (fog, lights, shadows receiver hooks...).
 * 2 variants x 3 materials = 6 programs. (A part's own, un-batched program is the retail one the water provider and the
 * game already build; the batched program differs by USE_BATCHING and the array sample.)
 * The cut-out batch's material-keyed classes (perf/cutoutBatch.ts) add, per variant: a clip-list part drawn with
 * alpha-to-coverage, once with three's ramp and once with the centred ramp (DW_A2C_CENTERED, foliage/ramp.ts), and an opaque
 * map-less part: 2 variants x 6 materials = 12 programs. Their batch material is a clone of the part's own (no array sample), so
 * these differ from the part's program by USE_BATCHING only.
 */
import * as THREE from 'three';
import { applyRetailLighting, setRetailShaderExtension } from '../../packages/renderer/src/models/RetailLighting.js';
import { markSharedMaterial } from '../../packages/renderer/src/models/MaterialOwnership.js';
import { applySamplerBias } from '../../packages/renderer/src/models/TextureSamplerPrefs.js';
import { createRetailShaderRegistry } from '../../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { ObjectBatchRegistry } from '../../packages/renderer/src/dreamweave/perf/objectBatch/ObjectBatchRegistry.js';
import { createStubRenderer } from '../../tests/_harness/stubGl.ts';
import { CLIP_LIST_KEY } from '../../packages/renderer/src/models/RetailLighting.js';
import { AUTO_ALPHA_REF_KEY, CLIP_LIST_RENDER_ORDER } from '../../packages/renderer/src/models/MaterialFactory.js';
import { A2C_CENTERED_DEFINE, installCenteredRamp } from '../../packages/renderer/src/dreamweave/gfx/foliage/ramp.js';
import type { GlslProgram, GlslProgramProvider } from './glsl-check.ts';

const VARIANTS = ['retail', 'scaffold'] as const;

type Kind = 'lambert' | 'lambert-double' | 'basic' | 'clip-a2c' | 'clip-a2c-centered' | 'plain-nomap';
const KINDS: readonly Kind[] = ['lambert', 'lambert-double', 'basic', 'clip-a2c', 'clip-a2c-centered', 'plain-nomap'];

/** A clip-list part as MaterialFactory + the foliage sync leave it under the Enhanced cut-out edges (a2c on, ONE / ZERO). */
function clipPart(centered: boolean): THREE.Mesh {
  const data = new Uint8Array(8 * 8 * 4).fill(200);
  const tex = new THREE.DataTexture(data, 8, 8, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.userData.acPaletted = true;
  tex.needsUpdate = true;
  const geo = new THREE.BoxGeometry();
  geo.clearGroups();
  const mat = applyRetailLighting(new THREE.MeshLambertMaterial({ map: tex }), 'object');
  mat.transparent = true; mat.depthWrite = true; mat.alphaTest = 100 / 255;
  mat.blending = THREE.CustomBlending; mat.blendSrc = THREE.OneFactor; mat.blendDst = THREE.ZeroFactor; mat.blendEquation = THREE.AddEquation;
  mat.alphaToCoverage = true;
  mat.userData[CLIP_LIST_KEY] = true;
  mat.userData[AUTO_ALPHA_REF_KEY] = true;
  if (centered) (mat as THREE.Material & { defines?: Record<string, unknown> }).defines = { [A2C_CENTERED_DEFINE]: '' };
  const mesh = new THREE.Mesh(geo, markSharedMaterial(mat));
  mesh.renderOrder = CLIP_LIST_RENDER_ORDER;
  return mesh;
}

function part(kind: Kind): THREE.Mesh {
  if (kind === 'clip-a2c' || kind === 'clip-a2c-centered') return clipPart(kind === 'clip-a2c-centered');
  if (kind === 'plain-nomap') {
    const geo = new THREE.BoxGeometry();
    geo.clearGroups();
    return new THREE.Mesh(geo, markSharedMaterial(applyRetailLighting(new THREE.MeshLambertMaterial({ color: 0x806040 }), 'object')));
  }
  const data = new Uint8Array(8 * 8 * 4).fill(200);
  const tex = new THREE.DataTexture(data, 8, 8, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  const geo = new THREE.BoxGeometry();
  geo.clearGroups();
  const mat = kind === 'basic'
    ? applySamplerBias(new THREE.MeshBasicMaterial({ map: tex }))
    : applyRetailLighting(new THREE.MeshLambertMaterial({ map: tex, side: kind === 'lambert-double' ? THREE.DoubleSide : THREE.FrontSide }), 'object');
  return new THREE.Mesh(geo, markSharedMaterial(mat));
}

export function objbatchPrograms(): GlslProgram[] {
  const out: GlslProgram[] = [];
  // DW_A2C_CENTERED selects the centred ramp only once three's alphatest chunk carries it (the foliage install patches it once).
  installCenteredRamp();
  for (const variant of VARIANTS) {
    try {
      if (variant === 'scaffold') { const reg = createRetailShaderRegistry(); setRetailShaderExtension(reg.extension(), reg.cacheKey()); }
      for (const kind of KINDS) {
        const { renderer, stub } = createStubRenderer(64, 64);
        const sink: string[] = [];
        (stub.gl as unknown as { shaderSource: (s: unknown, src: string) => void }).shaderSource = (_s, src) => { sink.push(src); };
        const scene = new THREE.Scene();
        scene.add(new THREE.DirectionalLight(), new THREE.AmbientLight());
        scene.fog = new THREE.Fog(0x888888, 10, 100);
        const camera = new THREE.PerspectiveCamera();
        camera.position.set(0, 2, 10);
        camera.lookAt(0, 0, 0);
        const mesh = part(kind);
        const root = new THREE.Group();
        root.add(mesh);
        scene.add(root);
        const registry = new ObjectBatchRegistry({ scene, roots: () => [{ mesh: root }], isActive: () => true,
          materialBatch: { switchOn: () => true, clipExact: () => true } });
        registry.beginFrame();
        if (!registry.isBatched(mesh)) throw new Error(`glsl-check objbatch: the ${kind} part was refused (${registry.reasonOf(mesh)})`);
        renderer.render(scene, camera);
        // The part is on the proxy layer: only the BatchedMesh's program is built (one vertex + one fragment source).
        if (sink.length !== 2) throw new Error(`glsl-check objbatch: expected 2 shader sources for ${variant}/${kind}, got ${sink.length}`);
        out.push({ name: `objbatch/${variant}/${kind}`, vertex: sink[0], fragment: sink[1] });
        registry.dispose();
        renderer.dispose();
      }
    } finally {
      setRetailShaderExtension(null);
    }
  }
  return out;
}

export const OBJBATCH_PROVIDER: GlslProgramProvider = {
  id: 'objbatch',
  description: 'Object batch (objbatch): batched Lambert (front, double-sided), Basic, cut-out clip (a2c, a2c centred) and plain map-less programs, retail and Enhanced scaffold',
  programs: objbatchPrograms,
};
