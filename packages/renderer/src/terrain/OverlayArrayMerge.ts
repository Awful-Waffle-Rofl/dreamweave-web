import * as THREE from 'three';
import { applyRetailLighting } from '../models/RetailLighting.js';
import { MIP_BIAS_UNIFORM, patchSamplerBias } from '../models/TextureSamplerPrefs.js';

/**
 * Terrain overlay texture-array merge (perf/draw-merge, candidate 2).
 *
 * The overlay pool (OverlayMergePool) draws one mesh per (layer, overlay terrain type, alpha map) key: about 70 transparent draws per
 * frame in a town, each with its own material and two texture binds. This module lets the pool fold every bucket whose material is a
 * plain Lambert map + alphaMap overlay of one render rank into ONE draw per texture class: the base textures of a class live in one
 * 2D array texture, the alpha maps in another, and every vertex carries its two layer indices (`acOvLayer`, a flat varying).
 *
 * Why the picture is the same:
 *  - the texels are copied byte for byte from the member textures' CURRENT images, with the member's own sampler state (filters,
 *    anisotropy, wrap, colour space, mip chain), so a layer samples exactly what the 2D texture sampled; a texture class is the set of
 *    textures that agree on all of it, so a layer never differs from its siblings in anything an array cannot vary;
 *  - the vertices, UVs, normals and triangle order are the buckets' own, concatenated (quads never share vertices);
 *  - buckets of one rank never overlap in 3D (each lies on its own terrain cell) and ranks keep their renderOrder, so the stacking
 *    the pool pins (blend layer 0 under 1 under roads) is unchanged;
 *  - everything the retail material does (lighting, fog, the landscape detail pass, the Enhanced patches) still runs: the group
 *    material is a Lambert material wearing applyRetailLighting('landscape'), and only the two texture samples are redirected.
 *
 * A bucket stays out of this path (own mesh, as before) when it has no `array` source: the water-type overlays (the Enhanced water patch
 * rewrites their map sample), the opaque full-road bucket (no alpha map) and anything that is not a plain map + alphaMap Lambert.
 */

/** The two textures an overlay bucket samples, and what the water material registry should be told about its merged material. */
export interface OverlayArraySource {
  map: THREE.DataTexture;
  alpha: THREE.DataTexture;
  /** The creation info the original material was reported with (terrainMaterialHooks), or null for a road (never reported). */
  hook: { terrainType: number; role: 'base' | 'blend'; coarse: boolean } | null;
}

export const OV_MAP_ARRAY_UNIFORM = 'acOvMapArr';
export const OV_ALPHA_ARRAY_UNIFORM = 'acOvAlphaArr';
export const OV_LAYER_ATTRIBUTE = 'acOvLayer';
export const OV_LAYER_VARYING = 'vAcOvLayer';
export const OV_CACHE_KEY = 'acOverlayArray';

const COMMON_INCLUDE = '#include <common>';
const UV_VERTEX_INCLUDE = '#include <uv_vertex>';
const BIASED_MAP_SAMPLE = `texture2D( map, vMapUv, ${MIP_BIAS_UNIFORM} )`;
const BIASED_ALPHA_SAMPLE = `texture2D( alphaMap, vAlphaMapUv, ${MIP_BIAS_UNIFORM} )`;

/** Declare the layer attribute and its flat varying, and copy the attribute to the varying. */
export function patchOverlayVertex(vertexShader: string): string {
  if (!vertexShader.includes(COMMON_INCLUDE) || !vertexShader.includes(UV_VERTEX_INCLUDE)) {
    throw new Error('overlayArray: vertex shader lacks the common / uv_vertex anchors');
  }
  return vertexShader
    .replace(COMMON_INCLUDE, `${COMMON_INCLUDE}\nattribute vec2 ${OV_LAYER_ATTRIBUTE};\nflat varying vec2 ${OV_LAYER_VARYING};`)
    .replace(UV_VERTEX_INCLUDE, `${UV_VERTEX_INCLUDE}\n\t${OV_LAYER_VARYING} = ${OV_LAYER_ATTRIBUTE};`);
}

/** Sample the diffuse map and the alpha map from the two arrays, with the same LOD bias the 2D samples took. */
export function patchOverlayFragment(fragmentShader: string): string {
  if (!fragmentShader.includes(COMMON_INCLUDE)) throw new Error('overlayArray: fragment shader lacks the common anchor');
  const biased = patchSamplerBias(fragmentShader);
  if (!biased.includes(BIASED_MAP_SAMPLE)) throw new Error('overlayArray: fragment shader has no biased diffuse sample to replace');
  if (!biased.includes(BIASED_ALPHA_SAMPLE)) throw new Error('overlayArray: fragment shader has no biased alpha sample to replace');
  return biased
    .replace(COMMON_INCLUDE, `${COMMON_INCLUDE}\nuniform highp sampler2DArray ${OV_MAP_ARRAY_UNIFORM};\nuniform highp sampler2DArray ${OV_ALPHA_ARRAY_UNIFORM};\nflat varying vec2 ${OV_LAYER_VARYING};`)
    .split(BIASED_MAP_SAMPLE).join(`texture( ${OV_MAP_ARRAY_UNIFORM}, vec3( vMapUv, ${OV_LAYER_VARYING}.x ), ${MIP_BIAS_UNIFORM} )`)
    .split(BIASED_ALPHA_SAMPLE).join(`texture( ${OV_ALPHA_ARRAY_UNIFORM}, vec3( vAlphaMapUv, ${OV_LAYER_VARYING}.y ), ${MIP_BIAS_UNIFORM} )`);
}

// ------------------------------------------------------------------------------------------------ texture classes

interface RgbaImageLike { data: ArrayBufferView; width: number; height: number }

/**
 * Everything a texture array cannot vary per layer, as a string: two textures with the same signature may share one array. Reads the
 * texture's CURRENT state, so a preference change (detail level, filtering, anisotropy) moves a texture to another class.
 */
export function textureClassSignature(tex: THREE.Texture): string {
  const img = tex.image as unknown as RgbaImageLike;
  const t = tex as THREE.DataTexture;
  const m = tex.matrix.elements;
  return [
    img.width, img.height, t.format, t.type, t.colorSpace, t.wrapS, t.wrapT, t.minFilter, t.magFilter, t.anisotropy,
    t.generateMipmaps ? 1 : 0, t.premultiplyAlpha ? 1 : 0, t.flipY ? 1 : 0, t.unpackAlignment, t.channel,
    // The UV transform the material's `map` carries (repeat / offset / rotation): one per class, since the group material holds ONE.
    tex.matrixAutoUpdate ? `${tex.repeat.x},${tex.repeat.y},${tex.offset.x},${tex.offset.y},${tex.rotation},${tex.center.x},${tex.center.y}` : m.join(','),
  ].join('/');
}

/** One array of one class: the member textures stacked, as a THREE.DataArrayTexture the uniform holder points at. */
class ClassArray {
  readonly members: THREE.DataTexture[] = [];
  readonly holder: { value: THREE.DataArrayTexture };
  private readonly index = new Map<THREE.DataTexture, number>();

  constructor(readonly signature: string, first: THREE.DataTexture, holder: { value: THREE.DataArrayTexture }) {
    this.holder = holder;
    this.add(first);
  }

  private add(tex: THREE.DataTexture): number {
    const i = this.members.length;
    this.members.push(tex);
    this.index.set(tex, i);
    return i;
  }

  /** The member's layer, appending (and rebuilding the array) when it is new. */
  layerOf(tex: THREE.DataTexture): number {
    const known = this.index.get(tex);
    if (known !== undefined) return known;
    const i = this.add(tex);
    this.rebuild();
    return i;
  }

  /** Stack the members' current images into a fresh array texture (the old one is released). */
  rebuild(): void {
    const first = this.members[0];
    const w = (first.image as unknown as RgbaImageLike).width;
    const h = (first.image as unknown as RgbaImageLike).height;
    const layerBytes = w * h * 4;
    const data = new Uint8Array(layerBytes * this.members.length);
    this.members.forEach((m, i) => {
      const src = m.image.data as unknown as Uint8Array;
      data.set(src.subarray(0, layerBytes), i * layerBytes);
    });
    const arr = new THREE.DataArrayTexture(data, w, h, this.members.length);
    arr.format = first.format;
    arr.type = first.type;
    arr.colorSpace = first.colorSpace;
    arr.wrapS = first.wrapS;
    arr.wrapT = first.wrapT;
    arr.minFilter = first.minFilter;
    arr.magFilter = first.magFilter;
    arr.anisotropy = first.anisotropy;
    arr.generateMipmaps = first.generateMipmaps;
    arr.premultiplyAlpha = first.premultiplyAlpha;
    arr.flipY = false;
    arr.unpackAlignment = first.unpackAlignment;
    arr.needsUpdate = true;
    const old = this.holder.value as THREE.DataArrayTexture | undefined;
    this.holder.value = arr;
    old?.dispose();
  }

  dispose(): void {
    (this.holder.value as THREE.DataArrayTexture | undefined)?.dispose();
  }
}

/** All the arrays of one pool, by class signature. Texture arrays are an upload cost, so a class is built once and grows by layers. */
export class OverlayArrayStore {
  private readonly arrays = new Map<string, ClassArray>();

  /** The array a texture belongs in (made on first use) and its layer there. */
  place(tex: THREE.DataTexture): { holder: { value: THREE.DataArrayTexture }; layer: number; signature: string } {
    const signature = textureClassSignature(tex);
    let arr = this.arrays.get(signature);
    if (!arr) {
      arr = new ClassArray(signature, tex, { value: undefined as unknown as THREE.DataArrayTexture });
      arr.rebuild();
      this.arrays.set(signature, arr);
    }
    return { holder: arr.holder, layer: arr.layerOf(tex), signature };
  }

  get arrayCount(): number { return this.arrays.size; }

  /** Total layers over every array (tests / diagnostics). */
  get layerCount(): number { let n = 0; for (const a of this.arrays.values()) n += a.members.length; return n; }

  /** Drop every array (a preference change moved textures between classes, or the pool is cleared). */
  clear(): void {
    for (const a of this.arrays.values()) a.dispose();
    this.arrays.clear();
  }
}

// ------------------------------------------------------------------------------------------------ group material

/** The parts of a template overlay material the group material copies (everything but its textures). */
export function overlayMaterialParams(m: THREE.Material): Record<string, unknown> {
  const x = m as THREE.MeshLambertMaterial;
  return {
    transparent: x.transparent, depthWrite: x.depthWrite, depthTest: x.depthTest, side: x.side, opacity: x.opacity,
    polygonOffset: x.polygonOffset, polygonOffsetFactor: x.polygonOffsetFactor, polygonOffsetUnits: x.polygonOffsetUnits,
    alphaTest: x.alphaTest, blending: x.blending, flatShading: x.flatShading, color: x.color.getHex(),
  };
}

let placeholderAlpha: THREE.DataTexture | null = null;
function alphaPlaceholder(): THREE.DataTexture {
  if (!placeholderAlpha) {
    placeholderAlpha = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
    placeholderAlpha.needsUpdate = true;
  }
  return placeholderAlpha;
}

/**
 * The material of one group: a Lambert material with the template's parameters and retail landscape lighting, whose `map` is a 1x1
 * placeholder carrying the class's UV transform (so three.js keeps USE_MAP, the uv1 channel and the map transform uniform) and whose
 * `alphaMap` is a 1x1 placeholder (USE_ALPHAMAP); neither sampler is read, the arrays replace both samples.
 */
export function createOverlayArrayMaterial(
  template: THREE.Material, mapClassTexture: THREE.DataTexture,
  mapArray: { value: THREE.DataArrayTexture }, alphaArray: { value: THREE.DataArrayTexture },
): THREE.MeshLambertMaterial {
  const mapPlaceholder = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
  mapPlaceholder.colorSpace = THREE.SRGBColorSpace;
  mapPlaceholder.channel = mapClassTexture.channel;
  mapPlaceholder.wrapS = mapClassTexture.wrapS;
  mapPlaceholder.wrapT = mapClassTexture.wrapT;
  mapPlaceholder.repeat.copy(mapClassTexture.repeat);
  mapPlaceholder.offset.copy(mapClassTexture.offset);
  mapPlaceholder.center.copy(mapClassTexture.center);
  mapPlaceholder.rotation = mapClassTexture.rotation;
  mapPlaceholder.matrixAutoUpdate = mapClassTexture.matrixAutoUpdate;
  mapPlaceholder.matrix.copy(mapClassTexture.matrix);
  mapPlaceholder.needsUpdate = true;
  const p = overlayMaterialParams(template);
  const mat = new THREE.MeshLambertMaterial({
    map: mapPlaceholder, alphaMap: alphaPlaceholder(),
    transparent: p.transparent as boolean, depthWrite: p.depthWrite as boolean, depthTest: p.depthTest as boolean, side: p.side as THREE.Side,
    opacity: p.opacity as number, polygonOffset: p.polygonOffset as boolean, polygonOffsetFactor: p.polygonOffsetFactor as number,
    polygonOffsetUnits: p.polygonOffsetUnits as number, alphaTest: p.alphaTest as number, blending: p.blending as THREE.Blending,
    flatShading: p.flatShading as boolean, color: p.color as number,
  });
  applyRetailLighting(mat, 'landscape');
  const ownCompile = mat.onBeforeCompile;
  const ownKey = mat.customProgramCacheKey;
  mat.onBeforeCompile = (shader, renderer) => {
    ownCompile.call(mat, shader, renderer);
    shader.uniforms[OV_MAP_ARRAY_UNIFORM] = mapArray;
    shader.uniforms[OV_ALPHA_ARRAY_UNIFORM] = alphaArray;
    shader.vertexShader = patchOverlayVertex(shader.vertexShader);
    shader.fragmentShader = patchOverlayFragment(shader.fragmentShader);
  };
  mat.customProgramCacheKey = () => `${ownKey.call(mat)}|${OV_CACHE_KEY}`;
  // The renderer warm-up uploads every texture-valued property of a material (RendererWarmup.collectMaterialTextures). The arrays live in
  // shader uniforms, which it does not read for a Lambert material, so they are exposed as getters: the warm then uploads the CURRENT array.
  Object.defineProperty(mat, 'acOvMapArray', { get: () => mapArray.value, enumerable: true, configurable: true });
  Object.defineProperty(mat, 'acOvAlphaArray', { get: () => alphaArray.value, enumerable: true, configurable: true });
  mat.userData.sharedOverlayMaterial = true;
  mat.userData.overlayArray = true;
  mat.needsUpdate = true;
  return mat;
}
