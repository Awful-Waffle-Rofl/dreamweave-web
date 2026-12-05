/**
 * Object batch (spike): one DataArrayTexture per texture group, a layer per distinct image, byte for byte.
 *
 * A group is the set of textures with the same size, wrap, colour space, filters, anisotropy and mipmap flag
 * (eligibility.ts textureVerdict). Every layer of its array holds one source image UNCHANGED (a straight copy of the RGBA8
 * bytes), so a batched draw samples the same texels the part's own texture would: the array takes the group's sampler
 * settings and the GPU builds its mip chain per layer exactly as it does for a single texture.
 *
 * Layers are shared by image, not by Texture object (two textures over one image count once) and are reference counted.
 * The array doubles its layer count up to MAX_LAYERS; a full group refuses more images (the part draws itself). A new layer
 * re-uploads the whole array (no per-layer updates: after a grow the new texture holds every old layer, and tracking which
 * of them the GPU has seen is not worth it in a spike; layers are added when objects appear, not per frame).
 */
import * as THREE from 'three';

/** WebGL2 guarantees at least 256 array layers. */
export const MAX_LAYERS = 256;
const START_LAYERS = 16;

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
  private capacity = START_LAYERS;
  private bytes: Uint8Array;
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
    this.bytes = new Uint8Array(width * height * 4 * this.capacity);
    this.uniform = { value: this.makeTexture(this.bytes, this.capacity) };
  }

  get layerCount(): number { return this.byImage.size; }
  get capacityLayers(): number { return this.capacity; }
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
    this.uniform.value.needsUpdate = true;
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
    if (this.capacity >= MAX_LAYERS) return false;
    const next = Math.min(MAX_LAYERS, this.capacity * 2);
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
