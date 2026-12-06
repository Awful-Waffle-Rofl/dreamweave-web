/**
 * BUG.moon-halo-square - an additive sky quad must reach black at its edge.
 *
 * A DAT-additive arc sky surface (blend SRC_ALPHA / ONE) adds every texel it covers to the sky, so a texture whose
 * border is not black draws its quad as a visible square. Of the region's arc sky objects only Moon B's halo
 * (GfxObj 0x01001f6a, surface 0x080000d7, texture 0x06003899, 128 x 128 R8G8B8, alpha 255 everywhere) has such a
 * border: a radial glow cut off by the quad, up to (13, 8, 1) on the edge texels and (0, 0, 0) at the corners, so it
 * showed at night as a faint square around the moon, 1.46 x the disc's width. The sun's glow (0x0600388d) and the
 * moon discs already end at black and are left alone.
 *
 * The fix keeps the glow and removes the cut: a texture whose outermost texel ring is brighter than
 * EDGE_BLACK_MAX gets a copy whose colour is multiplied by a radial window, 1 inside EDGE_FADE_INNER of the
 * inscribed radius, smoothstepping to 0 at the inscribed circle and beyond (the corners). Textures that already end
 * at black are returned as they are. The copy is made once per source texture and shared, since the sky rebuilds on
 * every region and day-group change and its materials do not dispose their maps; disposing the source disposes it.
 */
import * as THREE from 'three';

/** A border channel at or under this byte counts as black. */
export const EDGE_BLACK_MAX = 2;
/** Fraction of the inscribed radius where the fade starts. */
export const EDGE_FADE_INNER = 0.7;

interface Rgba { data: Uint8Array | Uint8ClampedArray; width: number; height: number }

/** The brightest colour channel among the outermost texel ring's texels with alpha > 0. */
export function borderMaxVisible(img: Rgba): number {
  const { data, width: w, height: h } = img;
  let max = 0;
  for (let y = 0; y < h; y++) {
    const edgeRow = y === 0 || y === h - 1;
    for (let x = 0; x < w; x += edgeRow ? 1 : Math.max(1, w - 1)) {
      const k = (y * w + x) * 4;
      if (data[k + 3] === 0) continue;
      max = Math.max(max, data[k], data[k + 1], data[k + 2]);
    }
  }
  return max;
}

/** The radial window at texel (x, y) of a w x h image: 1 inside EDGE_FADE_INNER, 0 at and past the inscribed circle. */
export function edgeWindow(x: number, y: number, w: number, h: number): number {
  const half = Math.min(w, h) / 2;
  const r = Math.hypot(x + 0.5 - w / 2, y + 0.5 - h / 2) / half;
  const t = Math.min(1, Math.max(0, (r - EDGE_FADE_INNER) / (1 - EDGE_FADE_INNER)));
  return 1 - t * t * (3 - 2 * t);
}

/** RGBA8 bytes with each texel's colour multiplied by edgeWindow (alpha kept). */
export function fadeToEdge(img: Rgba): Uint8Array {
  const { data, width: w, height: h } = img;
  const out = new Uint8Array(data);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const f = edgeWindow(x, y, w, h);
      if (f === 1) continue;
      const k = (y * w + x) * 4;
      out[k] = Math.round(out[k] * f);
      out[k + 1] = Math.round(out[k + 1] * f);
      out[k + 2] = Math.round(out[k + 2] * f);
    }
  }
  return out;
}

const faded = new WeakMap<THREE.Texture, THREE.Texture>();

/**
 * The map an additive sky quad should draw with: `tex` itself when its border is already black (or it is not an
 * RGBA8 data texture), else a shared edge-faded copy. Never writes `tex` or its source.
 */
export function additiveSkyQuadMap(tex: THREE.Texture): THREE.Texture {
  const hit = faded.get(tex);
  if (hit) return hit;
  const img = tex.image as Partial<Rgba> | undefined;
  let out = tex;
  if (img && img.data instanceof Uint8Array && typeof img.width === 'number' && typeof img.height === 'number'
    && img.data.length >= img.width * img.height * 4 && tex.format === THREE.RGBAFormat) {
    const rgba = img as Rgba;
    if (borderMaxVisible(rgba) > EDGE_BLACK_MAX) {
      // A fresh DataTexture, not tex.clone(): clone() runs copy(), whose needsUpdate bumps the SHARED source's version
      // before any swap. Only the sampler state is carried over.
      const copy = new THREE.DataTexture(fadeToEdge(rgba), rgba.width, rgba.height, tex.format, tex.type);
      copy.colorSpace = tex.colorSpace;
      copy.wrapS = tex.wrapS; copy.wrapT = tex.wrapT;
      copy.magFilter = tex.magFilter; copy.minFilter = tex.minFilter;
      copy.generateMipmaps = tex.generateMipmaps;
      copy.anisotropy = tex.anisotropy;
      copy.flipY = tex.flipY;
      copy.unpackAlignment = tex.unpackAlignment;
      copy.needsUpdate = true;
      // The copy lives exactly as long as its source: a TextureManager sweep disposing the source frees it too.
      tex.addEventListener('dispose', () => { faded.delete(tex); copy.dispose(); });
      out = copy;
    }
  }
  faded.set(tex, out);
  return out;
}
