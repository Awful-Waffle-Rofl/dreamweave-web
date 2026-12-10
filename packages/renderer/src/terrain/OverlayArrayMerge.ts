import * as THREE from 'three';
import { applyRetailLighting } from '../models/RetailLighting.js';
import { MIP_BIAS_UNIFORM, patchSamplerBias } from '../models/TextureSamplerPrefs.js';

/**
 * Terrain overlay texture-array merge (perf/draw-merge, candidate 2).
 *
 * The overlay pool (OverlayMergePool) draws one mesh per (layer, overlay terrain type, alpha map) key: about 70 transparent draws per
 * frame in a town, each with its own material and two texture binds. This module lets the pool fold every bucket whose material is a
 * plain Lambert map + alphaMap overlay of one render rank into ONE draw per texture class (and per cluster of landblocks, OverlayMergePool.setGroupCluster): the base textures of a class live in one
 * 2D array texture, the alpha maps in another, and every vertex carries its two layer indices (`acOvLayer`, a flat varying).
 *
 * Why the picture is the same:
 *  - the texels are copied byte for byte from the member textures' CURRENT images, with the member's own sampler state (filters,
 *    anisotropy, wrap, colour space, mip chain), so a layer samples exactly what the 2D texture sampled; a texture class is the set of
 *    textures that agree on all of it, so a layer never differs from its siblings in anything an array cannot vary;
 *  - the vertices, UVs, normals and triangle order are the buckets' own, concatenated (quads never share vertices);
 *  - ranks keep their renderOrder, so the stacking the pool pins (blend layer 0 under 1 under roads) is unchanged. Buckets of one rank
 *    never overlap in 3D (each lies on its own terrain cell), but their quads can overlap in depth-tested SCREEN space at far
 *    silhouettes (polygon offset lets quads behind a ridge pass the depth test), and there the order the translucent quads blend in is
 *    what differs: separate per-bucket meshes were sorted per frame by their bounding-sphere centres, a merged mesh draws its quads in
 *    one fixed order. That is the one place the picture can change (see dreamweave/perf/overlayArray.ts for the measured size);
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

/** Cumulative array build work in this process (diagnostics and the streaming measurement, tools/probe-overlay-array-streaming.ts). */
export const overlayArrayWork = { rebuilds: 0, bytesCopied: 0, layerWrites: 0 };

let maxArrayLayers = 256; // the WebGL2 minimum for MAX_ARRAY_TEXTURE_LAYERS, until the renderer reports the real limit
/** The context's MAX_ARRAY_TEXTURE_LAYERS (main.ts reads it once at startup). A class array never grows past it; buckets that would overflow it draw as their own meshes. */
export function setOverlayArrayMaxLayers(n: number): void { if (Number.isFinite(n) && n >= 1) maxArrayLayers = Math.floor(n); }
export function overlayArrayMaxLayers(): number { return maxArrayLayers; }

/**
 * One array of one class: the member textures stacked, as a THREE.DataArrayTexture the uniform holder points at.
 *
 * The array is allocated with spare layers (`capacity`) so a new member is written into its layer in place and uploaded alone
 * (`addLayerUpdate`, a texSubImage3D of that layer) instead of copying and re-uploading every layer; only outgrowing the capacity
 * allocates a bigger array (1.5x). A layer update is used only once the array has been uploaded (`onUpdate`): three.js uploads ONLY the
 * listed layers whenever the list is not empty, which on a never-uploaded array would leave the others blank.
 */
class ClassArray {
  readonly members: THREE.DataTexture[] = [];
  readonly holder: { value: THREE.DataArrayTexture };
  private readonly index = new Map<THREE.DataTexture, number>();
  private readonly w: number;
  private readonly h: number;
  private readonly layerBytes: number;
  private capacity: number;

  /** Layers allocated (members plus spare). */
  get layerCapacity(): number { return this.capacity; }
  private data!: Uint8Array;
  private uploaded = false;

  constructor(readonly signature: string, first: THREE.DataTexture, holder: { value: THREE.DataArrayTexture }, capacity: number) {
    this.holder = holder;
    this.w = (first.image as unknown as RgbaImageLike).width;
    this.h = (first.image as unknown as RgbaImageLike).height;
    this.layerBytes = this.w * this.h * 4;
    this.capacity = Math.max(1, capacity);
    this.members.push(first);
    this.index.set(first, 0);
    this.rebuild();
  }

  get size(): number { return this.members.length; }

  has(tex: THREE.DataTexture): boolean { return this.index.has(tex); }

  /** The member's layer, or -1 when it is not one. */
  indexOf(tex: THREE.DataTexture): number { return this.index.get(tex) ?? -1; }

  /** The capacity of a reallocation that must hold `n` layers: 1.5x the old one (so growth by one is amortized), never past the layer limit unless `n` itself is. */
  private grownCapacity(n: number): number {
    return Math.max(n, Math.min(maxArrayLayers, Math.ceil(this.capacity * 1.5)));
  }

  /** Make room for `n` layers now (one allocation for a whole batch of new members). */
  reserve(n: number): void {
    if (n > this.capacity) { this.capacity = this.grownCapacity(n); this.rebuild(); }
  }

  /** Append a member: written in place when the array has room, else the array is reallocated bigger. */
  add(tex: THREE.DataTexture): number {
    const i = this.members.length;
    this.members.push(tex);
    this.index.set(tex, i);
    if (this.members.length > this.capacity) {
      this.capacity = this.grownCapacity(this.members.length);
      this.rebuild();
    } else {
      this.writeLayer(i);
    }
    return i;
  }

  private writeLayer(i: number): void {
    const src = this.members[i].image.data as unknown as Uint8Array;
    this.data.set(src.subarray(0, this.layerBytes), i * this.layerBytes);
    overlayArrayWork.layerWrites++;
    const arr = this.holder.value;
    if (this.uploaded) arr.addLayerUpdate(i);
    arr.needsUpdate = true;
  }

  /** Stack the members' current images into a fresh array texture of `capacity` layers (the old one is released). */
  rebuild(): void {
    const first = this.members[0];
    overlayArrayWork.rebuilds++;
    overlayArrayWork.bytesCopied += this.layerBytes * this.members.length;
    this.data = new Uint8Array(this.layerBytes * this.capacity);
    this.members.forEach((m, i) => {
      const src = m.image.data as unknown as Uint8Array;
      this.data.set(src.subarray(0, this.layerBytes), i * this.layerBytes);
    });
    const arr = new THREE.DataArrayTexture(this.data, this.w, this.h, this.capacity);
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
    this.uploaded = false;
    arr.onUpdate = () => { this.uploaded = true; };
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
  /** Capacity a class not built yet was reserved for. */
  private readonly hints = new Map<string, number>();

  /**
   * Size the arrays for a batch of textures about to be placed: each class array is allocated (or grown) once for every new member
   * the batch holds, instead of once per member. Counts at most the layer limit.
   */
  reserve(textures: Iterable<THREE.DataTexture>): void {
    const fresh = new Map<string, Set<THREE.DataTexture>>();
    for (const t of textures) {
      const sig = textureClassSignature(t);
      if (this.arrays.get(sig)?.has(t)) continue;
      let set = fresh.get(sig);
      if (!set) { set = new Set(); fresh.set(sig, set); }
      set.add(t);
    }
    for (const [sig, set] of fresh) {
      const arr = this.arrays.get(sig);
      if (arr) arr.reserve(Math.min(maxArrayLayers, arr.size + set.size));
      else this.hints.set(sig, Math.min(maxArrayLayers, set.size));
    }
  }

  /** A texture's layer in its class array (the array is made on first use), or -1 when the array already holds the layer limit. */
  tryPlace(tex: THREE.DataTexture): number {
    const signature = textureClassSignature(tex);
    const arr = this.arrays.get(signature);
    if (!arr) {
      this.arrays.set(signature, new ClassArray(signature, tex, { value: undefined as unknown as THREE.DataArrayTexture }, this.hints.get(signature) ?? 1));
      this.hints.delete(signature);
      return 0;
    }
    const known = arr.indexOf(tex);
    if (known >= 0) return known;
    if (arr.size >= maxArrayLayers) return -1;
    return arr.add(tex);
  }

  /** The array a texture belongs in (made on first use) and its layer there; throws past the layer limit (tryPlace is the checked form). */
  place(tex: THREE.DataTexture): { holder: { value: THREE.DataArrayTexture }; layer: number; signature: string } {
    const layer = this.tryPlace(tex);
    if (layer < 0) throw new Error(`overlayArray: a class array is past MAX_ARRAY_TEXTURE_LAYERS (${maxArrayLayers})`);
    const signature = textureClassSignature(tex);
    return { holder: this.arrays.get(signature)!.holder, layer, signature };
  }

  get arrayCount(): number { return this.arrays.size; }

  /** Total layers over every array (tests / diagnostics). */
  get layerCount(): number { let n = 0; for (const a of this.arrays.values()) n += a.size; return n; }

  /** Total layers allocated over every array, the spare ones included (what the GPU storage and the CPU copies are sized by). */
  get capacityLayers(): number { let n = 0; for (const a of this.arrays.values()) n += a.layerCapacity; return n; }

  /** Drop every array (a preference change moved textures between classes, or the pool is cleared). */
  clear(): void {
    for (const a of this.arrays.values()) a.dispose();
    this.arrays.clear();
    this.hints.clear();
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
