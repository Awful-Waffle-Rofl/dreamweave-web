/**
 * Ground cover: the plant pictures. Each plant's shape is worked out by this shader once into a layer of a texture array, at every mip size (`grass/PlantPictures.ts`
 * draws them), so the ground cover pass reads one texel instead of working out every blade again at every pixel. No game file is read: the shapes are this code.
 *
 * A TEXEL holds shares, not a colour, so one picture serves every tint. Red is how much of the plant's main colour it shows, green the accent colour, blue the flower
 * centre; all three are scaled by PLANT_SHARE_SCALE (a share can reach about 1.75 where a shape shades a leaf lighter) and premultiplied by the coverage, which is
 * alpha. Read back: share = rgb / (a * PLANT_SHARE_SCALE).
 *
 * In a picture v runs from the root (0) to the top (1) and u across. The plants seen from above (gravel) use the whole square.
 */
import { GLSL_PRECISION, GLSL_VERSION } from './common.js';
import { GLSL_GRASS_HASH } from './grass.js';
import type { ProgramSource } from './index.js';

/** The side of a picture, texels. Every mip size down to 1 is drawn. */
export const PLANT_SIZE = 128;
export const PLANT_SHARE_SCALE = 0.5;

export type PlantPicture = 'short' | 'verge' | 'dry' | 'seed' | 'flower' | 'clover' | 'cloverHead' | 'broad' | 'fern' | 'twig' | 'brush' | 'gravel';

export interface PlantPictureDef {
  /** The first layer and the number of variants (layers `first` to `first + count - 1`). */
  first: number;
  count: number;
  /** Which branch of the shape code: 0 blades, 1 blades with flowers, 2 clover, 3 broad leaves, 4 fern, 5 twig, brush or gravel (told apart by `head`). */
  kind: number;
  /** Height over width of the card the picture is drawn on. */
  aspect: number;
  /** Blades: 1 carries seed heads. Clover: 1 carries flower heads. Kind 5: 0 twig, 2 dry brush, 4 gravel. */
  head: number;
  /** Blades: count, half width as a share of the card, shortest blade as a share of the tallest, lean. */
  blades: readonly [number, number, number, number];
  /**
   * One number per variant; its hash (`grassHash`) is the variant's seed. The numbers are the picture's own, so adding a variant or a picture re-rolls no other shape.
   * Hashed because the shape code draws element i from seed + i * 0x9e3779b1: seeds that are multiples of that constant apart would share almost every blade or stone.
   * The shapes behind these numbers were looked at: after a change to one, or to the shape code, look at the pictures again. A new variant takes an unused number.
   */
  seeds: readonly number[];
}

const NO_BLADES = [0, 0, 0, 0] as const;

type PlantShape = Omit<PlantPictureDef, 'first' | 'count'>;

// In layer order. A number out of sequence (105, 631) replaced one that drew badly: a short tuft with every blade on one half, gravel that was nearly all specks.
const SHAPES: Readonly<Record<PlantPicture, PlantShape>> = {
  short: { kind: 0, aspect: 0.95, head: 0, blades: [6, 0.038, 0.5, 0.5], seeds: [1, 2, 3, 4, 105, 6] }, // six: by far the most common plant
  verge: { kind: 0, aspect: 0.95, head: 0, blades: [7, 0.03, 0.5, 0.7], seeds: [7, 8] },
  dry: { kind: 0, aspect: 1, head: 0, blades: [7, 0.02, 0.45, 0.85], seeds: [9, 10] },
  seed: { kind: 0, aspect: 1.6, head: 1, blades: [6, 0.016, 0.6, 0.55], seeds: [11, 12] },
  flower: { kind: 1, aspect: 1, head: 0, blades: [4, 0.03, 0.5, 0.5], seeds: [13, 14, 15, 16] },
  clover: { kind: 2, aspect: 0.41, head: 0, blades: NO_BLADES, seeds: [17] },
  cloverHead: { kind: 2, aspect: 0.41, head: 1, blades: NO_BLADES, seeds: [18, 19] },
  broad: { kind: 3, aspect: 0.72, head: 0, blades: NO_BLADES, seeds: [20, 21] },
  fern: { kind: 4, aspect: 0.53, head: 0, blades: NO_BLADES, seeds: [22, 23] },
  twig: { kind: 5, aspect: 0.75, head: 0, blades: NO_BLADES, seeds: [24, 25] },
  brush: { kind: 5, aspect: 0.56, head: 2, blades: NO_BLADES, seeds: [26, 27, 28] },
  gravel: { kind: 5, aspect: 1, head: 4, blades: NO_BLADES, seeds: [29, 30, 631, 32] },
};

/** The shapes laid out in the array: each picture's variants in consecutive layers. */
export const PLANT_PICTURES: Readonly<Record<PlantPicture, PlantPictureDef>> = (() => {
  const out = {} as Record<PlantPicture, PlantPictureDef>;
  let first = 0;
  for (const name of Object.keys(SHAPES) as PlantPicture[]) {
    const count = SHAPES[name].seeds.length;
    out[name] = { first, count, ...SHAPES[name] };
    first += count;
  }
  return out;
})();

export const PLANT_LAYERS: number = Object.values(PLANT_PICTURES).reduce((n, p) => n + p.count, 0);

// One triangle over the whole viewport, so v_uv covers 0 to 1 across the picture at every mip size.
const BAKE_VERTEX = `${GLSL_VERSION}${GLSL_PRECISION}out vec2 v_uv;
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  v_uv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

const BAKE_HELPERS = `// the three shares a shape can show: the plant's colour, its accent and the flower's centre
const vec3 MAIN = vec3(1.0, 0.0, 0.0), ACCENT = vec3(0.0, 1.0, 0.0), CENTRE = vec3(0.0, 0.0, 1.0);
float cov = 0.0; vec3 colr = vec3(0.0);
void put(float c, vec3 k) { if (c > cov) { cov = c; colr = k; } }
/** Distance from p to the segment a-b, in card widths. */
float seg(vec2 p, vec2 a, vec2 b) { vec2 d = b - a; float t = clamp(dot(p - a, d) / max(dot(d, d), 1e-5), 0.0, 1.0); return length(p - a - d * t); }
/** A leaf from a toward direction d (unit), length l, half width w: signed inside measure (> 0 inside), and the place across it. */
float leaf(vec2 p, vec2 a, vec2 d, float l, float w, out float across) { vec2 q = p - a; float t = dot(q, d) / l; across = (q.x * d.y - q.y * d.x) / w; if (t < 0.0 || t > 1.0) return -1.0; return w * (sin(3.1416 * pow(t, 0.8)) - abs(across)); }
`;

const BAKE_SHAPES = `  if (kind <= 1) { // blades, and the flowers that stand among them
    int nb = int(u_bkB.x + 0.5);
    for (int i = 0; i < 8; i++) {
      if (i >= nb) break;
      uint h = gHash(seed + uint(i) * 0x9e3779b1u);
      float x0 = 0.1 + 0.8 * u01(h);
      if (head == 1.0) x0 = mix(0.5, x0, 0.55); // tall grass with seed heads grows from one root
      float hh = u_bkB.z + (1.0 - u_bkB.z) * u01(gHash(h ^ 0x1u));
      float lean = (u01(gHash(h ^ 0x2u)) - 0.5) * u_bkB.w;
      float cx = x0 + lean * v * v;
      // never thinner than this many texels either side: the cards these pictures stand in for never draw a blade thinner than a pixel, and the pass samples a mip finer than a pixel along the leaned and
      // foreshortened side. Less at the sizes of 8 texels and under, where a wider floor would fill the whole card.
      float hw = max(u_bkB.y * (0.75 + 0.5 * u01(gHash(h ^ 0x3u))) * (1.0 - v / hh), (fw > 0.1 ? 0.65 : 1.15) * fw);
      float tone = 0.85 + 0.3 * u01(gHash(h ^ 0x4u));
      float c = v < hh ? clamp((hw - abs(u - cx)) / fw + 0.5, 0.0, 1.0) : 0.0;
      put(c, MAIN * mix(0.5, 1.15, v / hh) * tone);
      if (head == 1.0 && i < 4) { // a seed head over the top fifth of the blade
        float t = (v - hh * 0.72) / (hh * 0.3);
        if (t > 0.0 && t < 1.0) { float w = max(0.034 * sin(3.1416 * pow(t, 0.7)), 0.5 * fw); put(clamp((w - abs(u - cx)) / fw + 0.5, 0.0, 1.0), MAIN * 1.08 * (0.85 + 0.3 * step(0.5, fract(t * 7.0 + (u - cx) * 9.0)))); }
      }
    }
    if (kind == 1) {
      for (int i = 0; i < 2; i++) {
        uint h = gHash(seed ^ (0x51ed270bu * uint(i + 1)));
        vec2 at = vec2(0.2 + 0.6 * u01(h), (0.66 + 0.26 * u01(gHash(h ^ 0x1u))) * asp);
        float sx = mix(0.5, at.x, 0.6);
        put(clamp((max(0.012, 0.5 * fw) - seg(P, vec2(sx, 0.0), at)) / fw + 0.5, 0.0, 1.0), MAIN * 0.95);
        vec2 d = P - at; d.y *= 1.35; // the head seen a little from the side
        float r = length(d), R = max(0.085 + 0.035 * u01(gHash(h ^ 0x2u)), 0.9 * fw);
        float pet = R * (0.72 + 0.28 * cos(5.0 * atan(d.y, d.x) + 6.28 * u01(gHash(h ^ 0x3u))));
        float c = clamp((pet - r) / fw + 0.5, 0.0, 1.0);
        if (c > 0.0) { cov = max(cov, c); colr = r < 0.3 * R ? CENTRE : ACCENT * mix(0.78, 1.08, r / R); }
      }
    }
  } else if (kind == 2) { // clover
    for (int i = 0; i < 9; i++) {
      uint h = gHash(seed + uint(i) * 0x9e3779b1u);
      vec2 at = vec2(0.08 + 0.84 * u01(h), (0.35 + 0.55 * u01(gHash(h ^ 0x1u))) * asp);
      put(clamp((max(0.006, 0.4 * fw) - seg(P, vec2(mix(0.5, at.x, 0.8), 0.0), at)) / fw + 0.5, 0.0, 1.0), MAIN * 0.6);
      vec2 d = P - at; d.y *= 1.9;
      float r = length(d), R = 0.06 + 0.02 * u01(gHash(h ^ 0x2u));
      float pet = R * (0.78 + 0.22 * cos(3.0 * atan(d.y, d.x) + 1.57));
      float c = clamp((pet - r) / fw + 0.5, 0.0, 1.0);
      if (c > 0.0) { cov = max(cov, c); colr = MAIN * (0.8 + 0.5 * u01(gHash(h ^ 0x4u))) * mix(0.85, 1.12, at.y / asp); }
    }
    if (head > 0.5) { uint h = gHash(seed ^ 0x77u); vec2 at = vec2(0.25 + 0.5 * u01(h), 0.9 * asp); float r = length(P - at); if (r < 0.045) { cov = 1.0; colr = ACCENT * mix(1.05, 0.8, r / 0.045); } }
  } else if (kind == 3) { // a rosette of broad leaves from one root
    for (int i = 0; i < 6; i++) {
      uint h = gHash(seed + uint(i) * 0x9e3779b1u);
      float an = (float(i) - 2.5) * 0.46 + 0.3 * (u01(h) - 0.5);
      vec2 d = vec2(sin(an), cos(an)); float l = min(asp * 0.98, 0.62) * (0.72 + 0.28 * u01(gHash(h ^ 0x1u))) / max(0.55, cos(an));
      l = min(l, 0.62); float ac;
      float in01 = leaf(P, vec2(0.5, 0.0), d, l, 0.075 + 0.02 * u01(gHash(h ^ 0x2u)), ac);
      float c = clamp(in01 / fw + 0.5, 0.0, 1.0);
      if (in01 > -0.5 && c > 0.0) { cov = max(cov, c); colr = MAIN * (0.72 + 0.5 * u01(gHash(h ^ 0x3u))) * mix(0.6, 1.12, clamp(v, 0.0, 1.0)) * (abs(ac) < 0.12 ? 1.28 : ac > 0.0 ? 0.9 : 1.04); }
    }
  } else if (kind == 4) { // a fern: arching fronds with leaflets
    // (at the small sizes the midrib and the stones are widened past their own edge: their tone terms stop at the edge, or they would go black)
    for (int i = 0; i < 4; i++) {
      uint h = gHash(seed + uint(i) * 0x9e3779b1u);
      float s = (i & 1) == 0 ? 1.0 : -1.0, span = (i < 2 ? 0.48 : 0.27) * (0.85 + 0.15 * u01(h)), rise = (i < 2 ? 0.72 : 0.95) * (0.85 + 0.15 * u01(gHash(h ^ 0x1u)));
      float t = (u - 0.5) * s / span;
      if (t < 0.0 || t > 1.0) continue;
      float yc = rise * t * (2.3 - 1.55 * t) / 0.853; // the arch: up, over and a little down
      float half_ = 0.3 * (1.0 - t) * smoothstep(0.0, 0.18, t) + 0.02;
      float saw = abs(fract(t * 15.0 + 0.35 * abs(v - yc) / half_) * 2.0 - 1.0);
      float d = abs(v - yc);
      float c = d < half_ * (0.35 + 0.65 * saw) ? 1.0 : 0.0;
      if (d * asp < max(0.006, 0.5 * fw)) c = 1.0;
      if (c > cov) { cov = c; colr = MAIN * (0.68 + 0.4 * u01(gHash(h ^ 0x2u))) * mix(1.15, 0.72, min(d / half_, 1.0)) * mix(0.7, 1.15, t); }
    }
  } else if (head > 3.5) { // gravel, seen from above: rounded stones of several sizes, lit from one side
    for (int i = 0; i < 26; i++) {
      uint h = gHash(seed + uint(i) * 0x9e3779b1u);
      float an = 6.2831853 * u01(h), rr = 0.42 * sqrt(u01(gHash(h ^ 0x1u))), big = u01(gHash(h ^ 0x2u)), R = 0.016 + 0.045 * big * big;
      vec2 q = P - 0.5 - vec2(cos(an), sin(an)) * rr, q0 = q / R; float t = 6.2831853 * u01(gHash(h ^ 0x3u));
      q = vec2(cos(t) * q.x + sin(t) * q.y, (cos(t) * q.y - sin(t) * q.x) * (1.15 + 0.5 * u01(gHash(h ^ 0x4u))));
      float r = length(q) / R * (1.0 + 0.1 * sin(3.0 * atan(q.y, q.x) + t)), c = clamp((1.0 - r) * R / fw + 0.5, 0.0, 1.0);
      if (c > 0.0 && c >= cov * 0.6) { cov = max(cov, c); colr = mix(MAIN, ACCENT, u01(gHash(h ^ 0x5u))) * clamp(0.86 + 0.42 * clamp(q0.y, -1.0, 1.0) - 0.16 * min(r, 1.0) * min(r, 1.0), 0.42, 1.25); }
    }
  } else if (head > 1.5) { // dry brush: many thin stems from one root, low and wide
    float d = 1.0;
    for (int i = 0; i < 11; i++) {
      uint h = gHash(seed + uint(i) * 0x9e3779b1u);
      float an = (float(i) - 5.0) * 0.25 + 0.22 * (u01(h) - 0.5), l = min(asp * 0.96 / max(cos(an), 0.3), 0.5) * (0.68 + 0.32 * u01(gHash(h ^ 0x1u)));
      vec2 o = vec2(0.5, 0.0), e = o + vec2(sin(an), cos(an)) * l;
      d = min(d, seg(P, o, e) - 0.008 * (1.0 - 0.5 * v));
      for (int j = 0; j < 2; j++) { vec2 m = mix(o, e, 0.42 + 0.28 * float(j)); float a2 = an + (j == 0 ? 0.65 : -0.6) * (u01(gHash(h ^ 0x2u)) < 0.5 ? 1.0 : -1.0); d = min(d, seg(P, m, m + vec2(sin(a2), cos(a2)) * l * 0.34) - 0.005); }
    }
    put(clamp(0.5 - min(d, 0.6) / fw, 0.0, 1.0), MAIN * mix(0.65, 1.25, v));
  } else { // a dry twig
    vec2 a = vec2(0.5, 0.0), b = vec2(0.42 + 0.16 * u01(seed), 0.95 * asp);
    float th = 0.014;
    float d = seg(P, a, b) - th * (1.0 - 0.6 * v);
    for (int i = 0; i < 6; i++) {
      uint h = gHash(seed + uint(i) * 0x9e3779b1u);
      float t = 0.18 + 0.12 * float(i) + 0.08 * u01(h), s = (i & 1) == 0 ? 1.0 : -1.0;
      vec2 o = mix(a, b, t), e = o + vec2(s * (0.34 - 0.24 * t) * (0.7 + 0.5 * u01(gHash(h ^ 0x1u))), (0.16 + 0.22 * u01(gHash(h ^ 0x2u))) * asp);
      d = min(d, seg(P, o, e) - th * 0.6);
      vec2 m = mix(o, e, 0.55); d = min(d, seg(P, m, m + vec2(s * 0.05, 0.2 * asp)) - th * 0.4);
    }
    put(clamp(0.5 - min(d, 0.6) / fw, 0.0, 1.0), MAIN * mix(0.75, 1.2, v));
  }
`;

// One picture at one mip size: the derivative of v_uv.x is the texel size of that mip, so every shape is drawn at its own sharpness.
const BAKE_FRAGMENT = `${GLSL_VERSION}${GLSL_PRECISION}uniform vec4 u_bkK; // kind, height over width, head
uniform vec4 u_bkB; // blade count, half width, shortest blade, lean
uniform uint u_bkS; // the picture's seed
in vec2 v_uv; out vec4 o_color;
${GLSL_GRASS_HASH}${BAKE_HELPERS}
void main() {
  int kind = int(u_bkK.x + 0.5);
  float asp = u_bkK.y, head = u_bkK.z; // (u, v * asp) has square units (card widths)
  uint seed = u_bkS;
  float u = v_uv.x, v = v_uv.y;
  float fw = max(fwidth(u), 1e-4);
  vec2 P = vec2(u, v * asp);
${BAKE_SHAPES}  o_color = vec4(clamp(colr * ${PLANT_SHARE_SCALE}, 0.0, 1.0) * cov, cov);
}
`;

export function plantBakeSource(): ProgramSource {
  return { name: 'grassBake', vertex: BAKE_VERTEX, fragment: BAKE_FRAGMENT };
}
