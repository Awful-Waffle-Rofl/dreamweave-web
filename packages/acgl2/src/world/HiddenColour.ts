/**
 * The colour stored under a cut-out picture's transparent texels.
 *
 * A fully transparent texel never shows, but the texture filter mixes its colour into every leaf edge, and so does the box filter that builds the mip chain. Most cut-outs store black or a leaf colour there. A few
 * store something paler than the leaf: 0x05002601, the canopy of the tall jungle trees, stores white, and each of its leaf clusters gets a grey-white outline whatever is behind it.
 *
 * `fillHiddenColour` replaces the colour of the texels the alpha test rejects with the average of the solid texels around them, when that hidden colour is brighter than the leaf beside it. A
 * hidden colour that is darker is left alone: the thin dark outline it gives is what retail shows. Half-transparent texels under the reference do show under Multiple Pass Alpha; they carry the
 * same pale mix (0x05002601's average 177,184,158 beside a 90,90,56 leaf), so they are recoloured too. Alpha is never touched, so the shape of the leaf stays exactly the same.
 */
import type { RgbaImage } from '@ac/world-geom';

/**
 * How much brighter (0..255 luma) the hidden colour must be than the solid texels beside it, on average, before it is replaced. The shipped cut-outs fall in two groups: nine at 40 and more
 * (0x05002601 is 89), the rest at 24 and less, where the edge does not read as pale.
 */
export const HIDDEN_BRIGHTER_MIN = 30;

/**
 * Mean luma (0..255) of the texels the alpha test rejects minus that of the solid ones, over every pair of texels side by side in a row that it splits; 0 when there is no such pair. Rows are
 * enough to tell a pale hidden colour, and this runs once for every cut-out image that loads.
 */
export function hiddenBrightness(img: RgbaImage, refByte: number): number {
  const { data: d, width: w, height: h } = img;
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = 0, i = 0; y < h; y++) {
    let was = d[i + 3] >= refByte;
    i += 4;
    for (let x = 1; x < w; x++, i += 4) {
      const solid = d[i + 3] >= refByte;
      if (solid === was) continue;
      was = solid;
      const s = solid ? -1 : 1; // this texel minus the one before it, or the other way round
      r += s * (d[i] - d[i - 4]); g += s * (d[i + 1] - d[i - 3]); b += s * (d[i + 2] - d[i - 2]);
      n++;
    }
  }
  return n === 0 ? 0 : (0.299 * r + 0.587 * g + 0.114 * b) / n;
}

/** `img` with its pale hidden colour replaced (a copy: the decoder shares its images), or `img` itself when there is nothing to replace. */
export function fillHiddenColour(img: RgbaImage, refByte: number): RgbaImage {
  if (hiddenBrightness(img, refByte) <= HIDDEN_BRIGHTER_MIN) return img;
  const { data, width: w, height: h } = img;
  // Sums (r, g, b, count) of the solid texels under each texel of every coarser level, down to 1x1.
  const levels: Array<{ w: number; h: number; s: Float32Array }> = [];
  let pw = w, ph = h;
  do {
    const cw = Math.max(1, (pw + 1) >> 1), ch = Math.max(1, (ph + 1) >> 1), s = new Float32Array(cw * ch * 4);
    const up = levels[levels.length - 1];
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
      const i = (y * pw + x) * 4, o = ((y >> 1) * cw + (x >> 1)) * 4;
      if (up) { s[o] += up.s[i]; s[o + 1] += up.s[i + 1]; s[o + 2] += up.s[i + 2]; s[o + 3] += up.s[i + 3]; } else if (data[i + 3] >= refByte) { s[o] += data[i]; s[o + 1] += data[i + 1]; s[o + 2] += data[i + 2]; s[o + 3]++; }
    }
    levels.push({ w: cw, h: ch, s });
    pw = cw; ph = ch;
  } while (pw > 1 || ph > 1);
  // Back down: a texel with no solid texel under it takes the colour of the one above it.
  for (let l = levels.length - 2; l >= 0; l--) {
    const c = levels[l], p = levels[l + 1];
    for (let y = 0; y < c.h; y++) for (let x = 0; x < c.w; x++) {
      const i = (y * c.w + x) * 4;
      if (c.s[i + 3] > 0) continue;
      const o = ((y >> 1) * p.w + (x >> 1)) * 4;
      c.s[i] = p.s[o]; c.s[i + 1] = p.s[o + 1]; c.s[i + 2] = p.s[o + 2]; c.s[i + 3] = p.s[o + 3];
    }
  }
  const out = Uint8Array.from(data), c = levels[0];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    if (data[i + 3] >= refByte) continue;
    const o = ((y >> 1) * c.w + (x >> 1)) * 4, n = c.s[o + 3];
    out[i] = Math.round(c.s[o] / n); out[i + 1] = Math.round(c.s[o + 1] / n); out[i + 2] = Math.round(c.s[o + 2] / n);
  }
  return { data: out, width: w, height: h };
}
