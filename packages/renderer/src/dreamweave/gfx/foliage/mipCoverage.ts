/**
 * Enhanced Graphics: antialiased cut-out edges (effect `foliage`), coverage-preserving alpha mips.
 *
 * Classic builds every texture's mip chain with the GPU's box filter (TextureManager: `generateMipmaps = true`). A
 * box-filtered alpha drifts toward the mean, and under retail's high cut-out ref (200/255 for the DXT tree textures)
 * thin needles fall under the ref one level after another, so a distant tree thins out. While the effect is on, a
 * cut-out (clip-list) texture gets a chain built here instead: each level box-filtered from the level above it
 * (RGB in linear light, as the GPU filters an sRGB texture; alpha plain), then that level's alpha scaled so the share
 * of texels at or above the ref equals level 0's share (the standard "alpha-tested mip coverage" technique; the
 * scale per level is a binary search on the level's alpha histogram). Level 0 is the texture's own image, untouched.
 *
 * The textures are already RGBA on the CPU (TextureManager decodes DXT and paletted images before the upload), so no
 * decode is needed and the GPU storage is the same as the generated chain's: the same RGBA8 levels, filled from here.
 * The CPU keeps levels 1..n for as long as the chain is in use (about a third of level 0: 341 KB for 512x512).
 *
 * Classic gets exactly its own mips back: going off (Classic, the debug switches, an override) puts `mipmaps` back to
 * empty and `generateMipmaps` back to what it was, and three regenerates the box chain from level 0. A texture
 * whose creator gave it no mips (the 1999 era's `bilinearNoMips` rule, TextureSamplerPrefs) or that samples without
 * a mip filter is never touched. A re-imaged texture (a detail level or highres swap: TextureSamplerPrefs gives it a
 * new Source) or a moved ref (the bound image's palette decides it) is rebuilt on its next draw.
 *
 * Cost: a build runs on the main thread inside the draw that first needs it, from the per-draw material sync, so it
 * lands before three uploads the texture. A shared time budget spreads a burst (a preset switch with many cut-out
 * textures in view): once `MIP_BUILD_BUDGET.maxMs` has been spent inside one `windowMs` window, further textures keep
 * their box chain for that frame and are built on a later draw.
 */
import * as THREE from 'three';
import { alphaTestRefFor } from '../../../models/MaterialFactory.js';

/** One mip level: RGBA8, `width * height * 4` bytes. */
export interface MipLevel { data: Uint8Array; width: number; height: number }

const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
const LINEAR_STEPS = 4096;
const LINEAR_TO_SRGB = new Uint8Array(LINEAR_STEPS + 1);
for (let i = 0; i <= LINEAR_STEPS; i++) {
  const l = i / LINEAR_STEPS;
  const c = l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
  LINEAR_TO_SRGB[i] = Math.max(0, Math.min(255, Math.round(c * 255)));
}

/** The next level of a box chain: each texel the mean of its (up to) 2x2 parent block; RGB in linear light, alpha plain. */
export function boxDownsample(src: MipLevel): MipLevel {
  const w = Math.max(1, src.width >> 1), h = Math.max(1, src.height >> 1);
  const out = new Uint8Array(w * h * 4);
  const sw = src.width, sh = src.height, s = src.data;
  for (let y = 0; y < h; y++) {
    const y0 = Math.min(2 * y, sh - 1), y1 = Math.min(2 * y + 1, sh - 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.min(2 * x, sw - 1), x1 = Math.min(2 * x + 1, sw - 1);
      const a = (y0 * sw + x0) * 4, b = (y0 * sw + x1) * 4, c = (y1 * sw + x0) * 4, d = (y1 * sw + x1) * 4;
      const o = (y * w + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const l = (SRGB_TO_LINEAR[s[a + ch]] + SRGB_TO_LINEAR[s[b + ch]] + SRGB_TO_LINEAR[s[c + ch]] + SRGB_TO_LINEAR[s[d + ch]]) * 0.25;
        out[o + ch] = LINEAR_TO_SRGB[Math.round(l * LINEAR_STEPS)];
      }
      out[o + 3] = (s[a + 3] + s[b + 3] + s[c + 3] + s[d + 3] + 2) >> 2;
    }
  }
  return { data: out, width: w, height: h };
}

/** The share of texels whose alpha byte is at or above `refByte` (what the alpha test keeps). */
export function alphaCoverage(level: MipLevel, refByte: number): number {
  const n = level.width * level.height;
  if (n === 0) return 0;
  let kept = 0;
  for (let i = 3; i < n * 4; i += 4) if (level.data[i] >= refByte) kept++;
  return kept / n;
}

function histogram(level: MipLevel): Uint32Array {
  const h = new Uint32Array(256);
  const d = level.data;
  for (let i = 3; i < d.length; i += 4) h[d[i]]++;
  return h;
}

/** Coverage of a level after its alpha is scaled by `s` (rounded, clamped at 255), from its histogram. */
function scaledCoverage(hist: Uint32Array, n: number, refByte: number, s: number): number {
  let kept = 0;
  for (let a = 1; a < 256; a++) if (hist[a] !== 0 && Math.min(255, Math.round(a * s)) >= refByte) kept += hist[a];
  if (refByte <= 0) kept += hist[0];
  return kept / n;
}

/**
 * The alpha scale that brings a level's coverage closest to `target` (binary search; coverage only grows with the
 * scale). 1 when the level already matches, or when nothing can be kept (target 0).
 */
export function coverageScale(level: MipLevel, refByte: number, target: number): number {
  const n = level.width * level.height;
  if (n === 0 || !(target > 0)) return 1;
  const hist = histogram(level);
  const cov = (s: number) => scaledCoverage(hist, n, refByte, s);
  if (cov(1) === target) return 1;
  let lo = 0, hi = 256; // at 256 every non-zero alpha passes
  for (let i = 0; i < 32; i++) {
    const mid = (lo + hi) / 2;
    if (cov(mid) >= target) hi = mid; else lo = mid;
  }
  return Math.abs(cov(lo) - target) < Math.abs(cov(hi) - target) ? lo : hi;
}

function scaleAlpha(level: MipLevel, s: number): void {
  if (s === 1) return;
  const d = level.data;
  for (let i = 3; i < d.length; i += 4) d[i] = Math.min(255, Math.round(d[i] * s));
}

/**
 * The full chain (level 0 down to 1x1) for `image`, every level below 0 box-filtered from the UNSCALED level above
 * it (so scales never compound) and then alpha-scaled to level 0's coverage at `refByte`. Level 0 is `image` itself.
 */
export function buildCoverageMipChain(image: MipLevel, refByte: number): MipLevel[] {
  const chain: MipLevel[] = [image];
  const target = alphaCoverage(image, refByte);
  let parent = image;
  while (parent.width > 1 || parent.height > 1) {
    const box = boxDownsample(parent);
    const scaled: MipLevel = { data: box.data.slice(), width: box.width, height: box.height };
    scaleAlpha(scaled, coverageScale(box, refByte, target));
    chain.push(scaled);
    parent = box;
  }
  return chain;
}

/** The alpha-test ref of a texture as the byte the test compares against (three keeps alpha >= ref). */
export function refByteFor(tex: THREE.Texture): number {
  return Math.round(alphaTestRefFor(tex) * 255);
}

interface MipRecord { source: THREE.Texture['source']; refByte: number; savedGenerate: boolean }
const records = new WeakMap<THREE.Texture, MipRecord>();
/** Chains built and not yet restored (a hint for the off fast path: a texture collected with a chain keeps it above 0). */
let liveRecords = 0;

/** The main-thread time a burst of builds may take: at most `maxMs` of builds start inside one `windowMs` window. */
export const MIP_BUILD_BUDGET = { windowMs: 16, maxMs: 4, now: (): number => performance.now(), start: -Infinity, spent: 0 };

/** Debug counters (the foliage report): builds done, builds put off by the budget, restores. */
export const mipStats = { built: 0, deferred: 0, restored: 0, lastBuildMs: 0 };

const MIP_FILTERS = new Set<THREE.TextureFilter>([
  THREE.NearestMipmapNearestFilter, THREE.NearestMipmapLinearFilter, THREE.LinearMipmapNearestFilter, THREE.LinearMipmapLinearFilter,
]);

/** Whether `tex` currently draws from the coverage chain built here. */
export function hasCoverageMips(tex: THREE.Texture): boolean {
  return records.has(tex);
}

function restore(tex: THREE.Texture, rec: MipRecord): void {
  records.delete(tex);
  liveRecords--;
  tex.mipmaps = [];
  tex.generateMipmaps = rec.savedGenerate;
  tex.needsUpdate = true;
  mipStats.restored++;
}

function rgbaImage(tex: THREE.Texture): MipLevel | null {
  const img = tex.image as { data?: unknown; width?: number; height?: number } | null;
  if (!img || !(img.data instanceof Uint8Array) || !(img.width! > 0) || !(img.height! > 0)) return null;
  if (img.data.length !== img.width! * img.height! * 4) return null;
  return { data: img.data, width: img.width!, height: img.height! };
}

/**
 * Bring one cut-out texture in line with `want` (the effect and its mip switch are on). Called per draw for every
 * clip-list material's map; with nothing to do it is one WeakMap lookup (and none at all while off with no chain
 * anywhere). Returns whether it changed the texture.
 */
export function syncCutoutMips(tex: THREE.Texture, want: boolean): boolean {
  if (!want) {
    if (liveRecords === 0) return false;
    const rec = records.get(tex);
    if (!rec) return false;
    restore(tex, rec);
    return true;
  }
  const rec = records.get(tex);
  if (!(tex as THREE.DataTexture).isDataTexture) return false;
  if (!MIP_FILTERS.has(tex.minFilter)) {
    if (rec) { restore(tex, rec); return true; }
    return false;
  }
  const refByte = refByteFor(tex);
  if (rec && rec.source === tex.source && rec.refByte === refByte) return false;
  if (!rec && !tex.generateMipmaps) return false; // the creator (or the era rule) gave it no mip chain
  const image = rgbaImage(tex);
  if (!image) return false;
  const b = MIP_BUILD_BUDGET;
  const t0 = b.now();
  if (t0 - b.start > b.windowMs) { b.start = t0; b.spent = 0; }
  if (b.spent >= b.maxMs) { mipStats.deferred++; return false; }
  tex.mipmaps = buildCoverageMipChain(image, refByte);
  // Set before the upload: three keys the GL texture on generateMipmaps, so the key is stable from here on.
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  const ms = b.now() - t0;
  b.spent += ms;
  mipStats.built++;
  mipStats.lastBuildMs = ms;
  if (!rec) liveRecords++;
  records.set(tex, { source: tex.source, refByte, savedGenerate: rec ? rec.savedGenerate : true });
  return true;
}
