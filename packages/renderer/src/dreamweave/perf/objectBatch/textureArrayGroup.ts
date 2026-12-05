/**
 * Object batch (spike): one DataArrayTexture per texture group, a layer per distinct image, byte for byte.
 *
 * A group is the set of textures with the same size, wrap, colour space, filters, anisotropy and mipmap flag
 * (eligibility.ts textureVerdict). Every layer of its array holds one source image UNCHANGED (a straight copy of the RGBA8
 * bytes), so a batched draw samples the same texels the part's own texture would: the array takes the group's sampler
 * settings and the GPU builds its mip chain per layer exactly as it does for a single texture.
 *
 * Layers are shared by image, not by Texture object (two textures over one image count once) and are reference counted.
 * The array doubles its layer count up to maxLayers (MAX_LAYERS, and no more than MAX_GROUP_BYTES of CPU bytes); a full group
 * refuses more images (the part draws itself). A new layer in an array that did not grow uploads that one layer
 * (DataArrayTexture.addLayerUpdate); a grow makes a new texture that uploads whole, once.
 */
import * as THREE from 'three';

/** WebGL2 guarantees at least 256 array layers. */
export const MAX_LAYERS = 256;
const START_LAYERS = 16;
/** CPU bytes one array may hold (its GPU size is about 1.33x with mips). A texture whose single layer exceeds it is refused. */
export const MAX_GROUP_BYTES = 48 * 1024 * 1024;

/** CPU bytes all of a registry's arrays may hold together; a new array that would pass it is refused (ObjectBatchRegistry.groupFor). */
export const MAX_REGISTRY_ARRAY_BYTES = 128 * 1024 * 1024;

/** The bytes a new array of `width` x `height` allocates up front. */
export function startBytesFor(width: number, height: number): number {
  return width * height * 4 * Math.min(START_LAYERS, maxLayersFor(width, height));
}

/** How many layers an array of `width` x `height` RGBA8 images may hold; 0 when one layer is over budget. */
export function maxLayersFor(width: number, height: number): number {
  return Math.min(MAX_LAYERS, Math.floor(MAX_GROUP_BYTES / (width * height * 4)));
}

export interface LayerRecord {
  index: number;
  data: Uint8Array;
  refs: number;
}

export class TextureArrayGroup {
  readonly key: string;
  readonly width: number;
  readonly height: number;
  /** The texture the batch material samples; its `value` is replaced when the array grows. */
  readonly uniform: { value: THREE.DataArrayTexture };
  private capacity: number;
  private readonly maxLayers: number;
  private bytes: Uint8Array;
  /** The current texture has not been uploaded yet (just made or grown): it uploads every layer, so no per-layer update is queued. */
  private fullPending = true;
  private readonly byImage = new Map<Uint8Array, LayerRecord>();
  private readonly freeLayers: number[] = [];
  private nextLayer = 0;
  /** The texture whose sampler settings the array takes. */
  private readonly sampler: THREE.Texture;

  constructor(key: string, sample: THREE.Texture, width: number, height: number) {
    this.key = key;
    this.width = width;
    this.height = height;
    this.sampler = sample;
    this.maxLayers = maxLayersFor(width, height);
    if (this.maxLayers < 1) throw new Error(`TextureArrayGroup ${key}: ${width}x${height} is over the ${MAX_GROUP_BYTES} byte budget`);
    this.capacity = Math.min(START_LAYERS, this.maxLayers);
    this.bytes = new Uint8Array(width * height * 4 * this.capacity);
    this.uniform = { value: this.makeTexture(this.bytes, this.capacity) };
  }

  get layerCount(): number { return this.byImage.size; }
  get capacityLayers(): number { return this.capacity; }
  /** The CPU bytes the array holds now. */
  get cpuBytes(): number { return this.bytes.length; }
  get gpuBytesWithMips(): number {
    let total = 0;
    for (let w = this.width, h = this.height; ; w = Math.max(1, w >> 1), h = Math.max(1, h >> 1)) { total += w * h * 4; if (w === 1 && h === 1) break; }
    return total * this.capacity;
  }

  private makeTexture(data: Uint8Array, layers: number): THREE.DataArrayTexture {
    const s = this.sampler;
    const t = new THREE.DataArrayTexture(data, this.width, this.height, layers);
    t.format = THREE.RGBAFormat;
    t.type = THREE.UnsignedByteType;
    t.colorSpace = s.colorSpace;
    t.wrapS = s.wrapS;
    t.wrapT = s.wrapT;
    t.minFilter = s.minFilter;
    t.magFilter = s.magFilter;
    t.anisotropy = s.anisotropy;
    t.generateMipmaps = s.generateMipmaps;
    t.flipY = false;
    t.premultiplyAlpha = false;
    t.unpackAlignment = 4;
    t.needsUpdate = true;
    this.fullPending = true;
    t.onUpdate = () => { if (this.uniform.value === t) this.fullPending = false; };
    return t;
  }

  /** The layer holding `data` (an image of exactly width x height RGBA8), acquired once more; null when the array is full. */
  acquire(data: Uint8Array): LayerRecord | null {
    const hit = this.byImage.get(data);
    if (hit) { hit.refs++; return hit; }
    let index = this.freeLayers.pop();
    if (index === undefined) {
      if (this.nextLayer >= this.capacity && !this.grow()) return null;
      index = this.nextLayer++;
    }
    const layerBytes = this.width * this.height * 4;
    if (data.length !== layerBytes) throw new Error(`TextureArrayGroup ${this.key}: image of ${data.length} bytes, expected ${layerBytes}`);
    this.bytes.set(data, index * layerBytes);
    const tex = this.uniform.value;
    // One already on the GPU takes just this layer (a queued layer update makes three upload only the queued layers).
    if (!this.fullPending) tex.addLayerUpdate(index);
    tex.needsUpdate = true;
    const rec: LayerRecord = { index, data, refs: 1 };
    this.byImage.set(data, rec);
    return rec;
  }

  release(rec: LayerRecord): void {
    if (--rec.refs > 0) return;
    this.byImage.delete(rec.data);
    this.freeLayers.push(rec.index);
  }

  /** Double the layer count (a new texture; the old one is disposed). False at MAX_LAYERS. */
  private grow(): boolean {
    if (this.capacity >= this.maxLayers) return false;
    const next = Math.min(this.maxLayers, this.capacity * 2);
    const bytes = new Uint8Array(this.width * this.height * 4 * next);
    bytes.set(this.bytes);
    const old = this.uniform.value;
    this.bytes = bytes;
    this.capacity = next;
    this.uniform.value = this.makeTexture(bytes, next);
    old.dispose();
    return true;
  }

  /** The bytes of one layer (tests compare it with the source image). */
  layerBytes(index: number): Uint8Array {
    const n = this.width * this.height * 4;
    return this.bytes.subarray(index * n, (index + 1) * n);
  }

  dispose(): void {
    this.uniform.value.dispose();
    this.byImage.clear();
    this.freeLayers.length = 0;
    this.nextLayer = 0;
  }
}
