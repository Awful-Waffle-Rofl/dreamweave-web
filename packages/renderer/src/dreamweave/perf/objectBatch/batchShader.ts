/**
 * Object batch (spike): the batch material. A batch class draws with ONE material, a clone of a representative part's shared
 * material with the same retail patches (RetailLighting's onBeforeCompile, or the sampler-bias patch for a Basic material,
 * then whatever the Enhanced scaffold extension adds, all through the SAME functions the original used, in the same order),
 * plus a last step that swaps the diffuse sample for an array fetch:
 *
 *   vertex   - `vAcLayer = texelFetch( acLayerTex, instanceId )`: a per-instance float texture (indexed by the BatchedMesh
 *              instance id that `getIndirectIndex( gl_DrawID )` returns) holds each instance's array layer, passed flat;
 *   fragment - `texture2D( map, vMapUv, acMipBias )` (the sampler-bias sample, same bias) becomes
 *              `texture( acMapArray, vec3( vMapUv, vAcLayer ), acMipBias )`.
 * `material.map` is a 1x1 placeholder only so three.js keeps USE_MAP / the map UV varying; its sampler is never read.
 *
 * Both rewrites throw when an anchor is gone, like the retail patches: a silent fall-through would draw black.
 */
import * as THREE from 'three';
import { applyRetailLighting } from '../../../models/RetailLighting.js';
import { applySamplerBias, MIP_BIAS_UNIFORM, patchSamplerBias } from '../../../models/TextureSamplerPrefs.js';

export const LAYER_TEX_UNIFORM = 'acLayerTex';
export const MAP_ARRAY_UNIFORM = 'acMapArray';
export const LAYER_VARYING = 'vAcLayer';
export const BATCH_CACHE_KEY = 'acObjBatch';

const COMMON_INCLUDE = '#include <common>';
const BATCHING_VERTEX_INCLUDE = '#include <batching_vertex>';
const BIASED_MAP_SAMPLE = `texture2D( map, vMapUv, ${MIP_BIAS_UNIFORM} )`;

/** Declare the layer texture and the flat varying; fetch the instance's layer right after the batching matrix is built. */
export function patchBatchVertex(vertexShader: string): string {
  if (!vertexShader.includes(COMMON_INCLUDE) || !vertexShader.includes(BATCHING_VERTEX_INCLUDE)) {
    throw new Error('objectBatch: vertex shader lacks the common / batching_vertex anchors');
  }
  const fetch = `${BATCHING_VERTEX_INCLUDE}
#ifdef USE_BATCHING
	ivec2 acLayerSize = textureSize( ${LAYER_TEX_UNIFORM}, 0 );
	int acInstanceId = int( getIndirectIndex( gl_DrawID ) );
	${LAYER_VARYING} = texelFetch( ${LAYER_TEX_UNIFORM}, ivec2( acInstanceId % acLayerSize.x, acInstanceId / acLayerSize.x ), 0 ).r;
#else
	${LAYER_VARYING} = 0.0;
#endif`;
  return vertexShader
    .replace(COMMON_INCLUDE, `${COMMON_INCLUDE}\nuniform highp sampler2D ${LAYER_TEX_UNIFORM};\nflat varying float ${LAYER_VARYING};`)
    .replace(BATCHING_VERTEX_INCLUDE, fetch);
}

/** Sample the diffuse map from the texture array, with the same LOD bias the part's own sample takes. */
export function patchBatchFragment(fragmentShader: string): string {
  if (!fragmentShader.includes(COMMON_INCLUDE)) throw new Error('objectBatch: fragment shader lacks the common anchor');
  // Idempotent: a material whose own patch already applied the bias leaves it as is.
  const biased = patchSamplerBias(fragmentShader);
  if (!biased.includes(BIASED_MAP_SAMPLE)) throw new Error('objectBatch: fragment shader has no biased diffuse sample to replace');
  return biased
    .replace(COMMON_INCLUDE, `${COMMON_INCLUDE}\nuniform highp sampler2DArray ${MAP_ARRAY_UNIFORM};\nflat varying float ${LAYER_VARYING};`)
    .split(BIASED_MAP_SAMPLE).join(`texture( ${MAP_ARRAY_UNIFORM}, vec3( vMapUv, ${LAYER_VARYING} ), ${MIP_BIAS_UNIFORM} )`);
}

let placeholder: THREE.DataTexture | null = null;
/** The 1x1 stand-in every batch material carries as `map` (so USE_MAP stays defined). */
export function placeholderMap(): THREE.DataTexture {
  if (!placeholder) {
    placeholder = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
    placeholder.colorSpace = THREE.SRGBColorSpace;
    placeholder.needsUpdate = true;
  }
  return placeholder;
}

export interface BatchUniforms {
  array: { value: THREE.DataArrayTexture };
  layers: { value: THREE.DataTexture };
}

export interface BatchMaterial {
  material: THREE.Material;
  /** False when the batch material's program key (before the batch step) differs from the original's: the patches are not the same. */
  sameProgram: boolean;
}

/**
 * The batch material for a class: a clone of `rep` (a shared Lambert `object` or Basic part material) wearing the same
 * patch chain, then the layer fetch. `sameProgram` compares the clone's program cache key with `rep`'s, so a patch the clone
 * did not inherit (a detail pass, a variant) refuses the class instead of drawing something else.
 */
export function createBatchMaterial(rep: THREE.Material, uniforms: BatchUniforms): BatchMaterial {
  const clone = rep.clone() as THREE.MeshLambertMaterial & THREE.MeshBasicMaterial;
  clone.map = placeholderMap();
  clone.userData = { ...rep.userData };
  if ((rep as THREE.MeshLambertMaterial).isMeshLambertMaterial) applyRetailLighting(clone, 'object');
  else applySamplerBias(clone);
  const ownCompile = clone.onBeforeCompile;
  const ownKey = clone.customProgramCacheKey;
  const sameProgram = ownKey.call(clone) === rep.customProgramCacheKey();
  clone.onBeforeCompile = (shader, renderer) => {
    ownCompile.call(clone, shader, renderer);
    shader.uniforms[MAP_ARRAY_UNIFORM] = uniforms.array;
    shader.uniforms[LAYER_TEX_UNIFORM] = uniforms.layers;
    shader.vertexShader = patchBatchVertex(shader.vertexShader);
    shader.fragmentShader = patchBatchFragment(shader.fragmentShader);
  };
  clone.customProgramCacheKey = () => `${ownKey.call(clone)}|${BATCH_CACHE_KEY}`;
  clone.needsUpdate = true;
  return { material: clone, sameProgram };
}

/**
 * The batch material for a material-keyed class (the cut-out batch, perf/cutoutBatch.ts): a clone of the part's shared Lambert
 * `object` material wearing the same retail patch, with NOTHING swapped in. It keeps the original's `map` Texture object, so:
 *   - the per-draw Material.prototype hook (MaterialFactory) reads the same texture for the alpha-test ref (100/255 for a
 *     paletted texture; a 1x1 placeholder would give the 200/255 DDS ref) and syncs the same coverage mips (foliage/mipCoverage.ts);
 *   - the clip list's userData tags travel with Material.clone(), so the foliage alpha-to-coverage sync drives the clone's
 *     alphaToCoverage, blendDst and DW_A2C_CENTERED define exactly as it drives the original's.
 * The only program difference is three's own USE_BATCHING. `sameProgram` is false when the clone's program key differs from the
 * original's (a patch the clone did not inherit): the class is then refused.
 */
export function createMaterialBatchMaterial(rep: THREE.Material): BatchMaterial {
  const clone = rep.clone() as THREE.MeshLambertMaterial & { defines?: Record<string, unknown> };
  clone.userData = { ...rep.userData };
  // Material.copy does not carry `defines` (MeshLambertMaterial has none of its own): the original's go along, so a define set on
  // it (the foliage sync's DW_A2C_CENTERED) is in the clone's program too until the clone's own per-draw sync takes over.
  const repDefines = (rep as THREE.Material & { defines?: Record<string, unknown> }).defines;
  if (repDefines) clone.defines = { ...repDefines };
  applyRetailLighting(clone, 'object');
  const sameProgram = clone.customProgramCacheKey() === rep.customProgramCacheKey()
    && (clone as THREE.MeshLambertMaterial).map === (rep as THREE.MeshLambertMaterial).map;
  clone.needsUpdate = true;
  return { material: clone, sameProgram };
}
