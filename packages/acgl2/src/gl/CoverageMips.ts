/**
 * Coverage-preserving alpha mips for cut-out textures (the `foliage` effect's texture half; the A2C pipeline half is draw/Pipelines.ts + shaders/mesh.ts).
 *
 * Ported from the pre-acgl2 build's foliage/mipCoverage.ts at 95ea11c5 (the pure functions below are its `alphaCoverage` (:69), the histogram helpers, `coverageScale` (:96), `scaleAlpha`
 * and `buildCoverageMipChain` (:120), minus the three.js texture plumbing).
 *
 * A box-filtered alpha drifts toward the mean, and under retail's high cut-out reference (200/255 for the non-paletted textures, 100/255 for the paletted ones: world-geom
 * `alphaTestRef`) thin needles fall under the reference one level after another, so a distant tree thins out. A cut-out texture's chain is therefore rebuilt so each level's alpha
 * is scaled until the share of texels at or above the reference equals level 0's share (the standard "alpha-tested mip coverage" technique; the scale per level is a binary search on
 * the level's alpha histogram). Level 0 is the texture's own image, untouched. The colour channels of every level stay the plain box chain's (acgl2 filters in gamma space like
 * retail: `buildMipChain`), so a coverage chain differs from the box chain in ALPHA only.
 *
 * Deviation from the old file: the old code averaged RGB in linear light (three uploaded an sRGB texture); acgl2's arrays are plain RGBA8 filtered in gamma space, so the RGB of every
 * level here is whatever `buildMipChain` made, and only the alpha scale is carried over.
 */

/** The share of texels (0..1) whose alpha byte is at or above `refByte` (what the alpha test keeps), for `texels` RGBA texels of `data`. */
export function alphaCoverage(data: Uint8Array, texels: number, refByte: number): number {
  if (texels === 0) return 0;
  let kept = 0;
  for (let i = 3; i < texels * 4; i += 4) if (data[i] >= refByte) kept++;
  return kept / texels;
}

function histogram(data: Uint8Array, texels: number): Uint32Array {
  const h = new Uint32Array(256);
  for (let i = 3; i < texels * 4; i += 4) h[data[i]]++;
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
 * The alpha scale that brings a level's coverage closest to `target` (binary search; coverage only grows with the scale). 1 when the level already matches, or when nothing can be
 * kept (target 0).
 */
export function coverageScale(data: Uint8Array, texels: number, refByte: number, target: number): number {
  if (texels === 0 || !(target > 0)) return 1;
  const hist = histogram(data, texels);
  const cov = (s: number): number => scaledCoverage(hist, texels, refByte, s);
  if (cov(1) === target) return 1;
  let lo = 0, hi = 256; // at 256 every non-zero alpha passes
  for (let i = 0; i < 32; i++) {
    const mid = (lo + hi) / 2;
    if (cov(mid) >= target) hi = mid; else lo = mid;
  }
  return Math.abs(cov(lo) - target) < Math.abs(cov(hi) - target) ? lo : hi;
}

/**
 * The coverage chain for a box chain: level 0 is `box[0]` itself, every level below it is a COPY of the box level with its alpha scaled to level 0's coverage at `refByte`. The
 * box levels are never touched (each is its own unscaled parent's mean, so scales never compound, and the box chain stays what the effect-off path samples).
 * `box` is a complete chain (level 0 first) for a `width` x `height` image, as `buildMipChain` makes it.
 * `top` (default the last level) is the coarsest level the sampler can read: levels past it are the box levels themselves (shared, never copied or scaled), because retail's chain cap
 * (`RETAIL_MAX_MIP_LEVELS`, 4 levels from the top level) means they are never sampled; a host with the whole chain on (`maxMipLevels` 0) passes the last level.
 */
export function coverageChain(box: readonly Uint8Array[], width: number, height: number, refByte: number, top = box.length - 1): Uint8Array[] {
  const out: Uint8Array[] = [box[0]];
  const target = alphaCoverage(box[0], width * height, refByte);
  for (let l = 1; l < box.length; l++) {
    if (l > top) { out.push(box[l]); continue; }
    const w = Math.max(1, width >> l), h = Math.max(1, height >> l), n = w * h;
    const src = box[l];
    const s = coverageScale(src, n, refByte, target);
    const copy = src.slice();
    if (s !== 1) for (let i = 3; i < copy.length; i += 4) copy[i] = Math.min(255, Math.round(copy[i] * s));
    out.push(copy);
  }
  return out;
}

/** Measured main-thread cost of a coverage-chain build per level-0 texel in the old build (node, 512x512: 2.74 ms; 256x256: 0.76 ms), foliage/mipCoverage.ts:153 at 95ea11c5. */
export const COVERAGE_BUILD_NS_PER_TEXEL = 10.5;
/**
 * At most this many (estimated) ms of coverage builds in one burst, and the old build's duty cycle (`MIP_BUILD_BUDGET`: 4 ms of builds inside a 16 ms window, foliage/mipCoverage.ts:163, a 25%
 * duty cycle at any frame rate). A texture whose estimate alone exceeds the burst (1024x1024 and up) keeps the box chain for good, as the old build did.
 */
export const COVERAGE_BUDGET_MS = 4;
export const COVERAGE_WINDOW_MS = 16;
export const COVERAGE_DUTY = COVERAGE_BUDGET_MS / COVERAGE_WINDOW_MS;

/**
 * The build credit after a frame of `dtMs`: it grows by COVERAGE_DUTY of the frame time and never holds more than one burst (COVERAGE_BUDGET_MS). A pure function of its inputs, so a run does
 * not depend on the machine's speed. This is the old 16 ms window as a token bucket: a plain `min(4, 0.25 * dt)` per frame would starve a 512x512 build (2.75 ms) below 11 ms frames for ever,
 * where the window let it through in one frame and then held the next ones back. A `dtMs` that is not a finite positive number counts as one old window.
 */
export function coverageCredit(credit: number, dtMs: number): number {
  const dt = Number.isFinite(dtMs) && dtMs > 0 ? dtMs : COVERAGE_WINDOW_MS;
  return Math.min(COVERAGE_BUDGET_MS, credit + COVERAGE_DUTY * dt);
}

/** The estimated build time of a `w` x `h` level 0, in ms. */
export function estimateCoverageMs(w: number, h: number): number {
  return (w * h * COVERAGE_BUILD_NS_PER_TEXEL) / 1e6;
}
