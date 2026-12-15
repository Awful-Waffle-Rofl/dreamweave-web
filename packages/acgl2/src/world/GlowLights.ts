/**
 * Glow lights: the DreamWeave outdoor lamp / torch light (NOT a retail light), picked per frame for the `land` and `mesh` programs (gl/Lights.ts, "Glow lights").
 *
 * Retail lights everything outside an env cell with the sun alone, so a torch on a post lights no ground. The pre-acgl2 DreamWeave build (fdf0e334, `gfx/lights`,
 * docs/acgl2-dropped-enhanced.md section 6) added the nearest 8 landblock-static lights as a per-pixel term on land and objects, at night a warm pool on the grass
 * round every lit torch. This is that feature on acgl2's own light block:
 *  - A landblock's statics report their Setup LightInfo here when the loader files them (`setBlock`) and the block's entry goes when its objects do (`dropBlock`).
 *    One record per light, world render axes: x y z, r g b (already times the intensity, capped at STATIC_MAX_INTENSITY), range (falloff * the hardware range
 *    adjust * STATIC_RANGE_SCALE, the pre-acgl2 build's range).
 *  - Per frame `fill` picks the nearest GLOW_MAX of them (plus any `offer`ed dynamic light) and writes them into the `LightTable`'s glow region times the frame's gain
 *    (the host's daylight gain: full at night, nearly gone at noon; 0 = the feature is off and nothing is written).
 *
 * The rank is the pre-acgl2 `LightPicker`'s: the distance from the camera to the light's SPHERE (0 inside it), then to its centre, then position x, y, z, so the choice
 * never depends on the order the lights were added; a light with no range, or whose sphere is farther than MAX_EDGE_DISTANCE, is never picked. Nothing allocates once the
 * lists have grown.
 */
import { GLOW_MAX, type LightTable } from '../gl/Lights.js';

/** Floats per glow record: x y z r g b range. */
export const GLOW_FLOATS = 7;
/** The highest DAT intensity a static glow light keeps (the pre-acgl2 build's `STATIC_MAX_INTENSITY`). */
export const STATIC_MAX_INTENSITY = 1.5;
/** Static glow range over the hardware light's range (falloff * 1.5): the pre-acgl2 build's `STATIC_RANGE_SCALE`. */
export const STATIC_RANGE_SCALE = 1.4;
/** A light whose sphere edge is farther than this from the camera is never picked (m). */
export const MAX_EDGE_DISTANCE = 96;
/** A sorting sphere at or below this radius is not a real one (the recentre rule is skipped). */
export const RECENTRE_MIN_RADIUS = 0.5;

/**
 * Some outdoor Setups carry a light offset metres away from the model (the Holtburg lamp post 0x020005D8: (-2, -2, 2)). Retail never lit the outdoors with it, so it
 * never showed; here it would put the glow beside the lamp. A light that sits outside the Setup's sorting sphere on the ground plane moves back over the sphere's
 * centre, keeping its height. Only with a real sphere (radius over RECENTRE_MIN_RADIUS: a zero sphere would snap every bracket torch) and a single light (two lights on
 * opposite sides must not collapse onto one point). `ox, oy` are the light's AC ground offset; the result is written to `out[0..1]`.
 */
export function recentreLight(
  ox: number, oy: number, sphere: { origin: { x: number; y: number }; radius: number } | undefined, lightCount: number, out: Float64Array,
): void {
  if (sphere && sphere.radius > RECENTRE_MIN_RADIUS && lightCount === 1 && Math.hypot(ox - sphere.origin.x, oy - sphere.origin.y) > sphere.radius) {
    out[0] = sphere.origin.x; out[1] = sphere.origin.y;
  } else { out[0] = ox; out[1] = oy; }
}

export class GlowIndex {
  private readonly blocks = new Map<number, Float64Array>();
  private flat = new Float64Array(GLOW_FLOATS * 16);
  private n = 0;
  private dirty = false;
  /** This frame's offered lights (dynamic: a lit weapon), cleared by `fill`. */
  private extra = new Float64Array(GLOW_FLOATS * 4);
  private extraN = 0;
  // The pick (a fixed top-GLOW_MAX insertion list): the record's offset in `flat` (or -1 - i for the i-th offered light), its edge and centre distance.
  private readonly pickRef = new Int32Array(GLOW_MAX);
  private readonly pickEdge = new Float64Array(GLOW_MAX);
  private readonly pickDist = new Float64Array(GLOW_MAX);
  private pickN = 0;

  /** Lights indexed (static ones, over every block). */
  get count(): number { this.rebuild(); return this.n; }
  get blockCount(): number { return this.blocks.size; }
  /** What the last `fill` wrote. */
  lastPicked = 0;

  /** Replace a block's lights (`records` = GLOW_FLOATS per light); null or empty removes the block's entry. */
  setBlock(blockId: number, records: Float64Array | null): void {
    if (records === null || records.length < GLOW_FLOATS) { this.dropBlock(blockId); return; }
    this.blocks.set(blockId, records);
    this.dirty = true;
  }

  /** The block's objects went (or it unloaded). */
  dropBlock(blockId: number): void {
    if (this.blocks.delete(blockId)) this.dirty = true;
  }

  clear(): void { this.blocks.clear(); this.dirty = true; }

  /** Offer one dynamic light for this frame (a lit weapon): world position, colour already times intensity, range. Ranked with the statics; forgotten by the next `fill`. */
  offer(x: number, y: number, z: number, r: number, g: number, b: number, range: number): void {
    const need = (this.extraN + 1) * GLOW_FLOATS;
    if (need > this.extra.length) { const e = new Float64Array(this.extra.length * 2); e.set(this.extra); this.extra = e; }
    const o = this.extraN++ * GLOW_FLOATS;
    const e = this.extra;
    e[o] = x; e[o + 1] = y; e[o + 2] = z; e[o + 3] = r; e[o + 4] = g; e[o + 5] = b; e[o + 6] = range;
  }

  private rebuild(): void {
    if (!this.dirty) return;
    let total = 0;
    for (const b of this.blocks.values()) total += b.length;
    if (total > this.flat.length) this.flat = new Float64Array(Math.max(total, this.flat.length * 2));
    let o = 0;
    for (const b of this.blocks.values()) { this.flat.set(b, o); o += b.length; }
    this.n = o / GLOW_FLOATS;
    this.dirty = false;
  }

  // A pick entry is a record offset in `flat` (>= 0) or -1 - i for the i-th offered light: no object is built to name one (nothing allocates per frame).
  private arrOf(ref: number): Float64Array { return ref >= 0 ? this.flat : this.extra; }
  private offOf(ref: number): number { return ref >= 0 ? ref : (-1 - ref) * GLOW_FLOATS; }

  /** The deterministic order: edge, then centre distance, then x, y, z. `ra`/`rb` are record offsets in `a`/`b`. */
  private before(edgeA: number, dA: number, a: Float64Array, ra: number, edgeB: number, dB: number, b: Float64Array, rb: number): boolean {
    if (edgeA !== edgeB) return edgeA < edgeB;
    if (dA !== dB) return dA < dB;
    if (a[ra] !== b[rb]) return a[ra] < b[rb];
    if (a[ra + 1] !== b[rb + 1]) return a[ra + 1] < b[rb + 1];
    return a[ra + 2] < b[rb + 2];
  }

  private offerPick(a: Float64Array, o: number, ref: number, cx: number, cy: number, cz: number): void {
    const range = a[o + 6];
    if (!(range > 0)) return;
    const dx = a[o] - cx, dy = a[o + 1] - cy, dz = a[o + 2] - cz;
    const d2 = dx * dx + dy * dy + dz * dz;
    const reach = MAX_EDGE_DISTANCE + range;
    if (d2 > reach * reach) return; // sphere farther than MAX_EDGE_DISTANCE
    const d = Math.sqrt(d2);
    const edge = d > range ? d - range : 0;
    const n = this.pickN, ref2 = this.pickRef, ed = this.pickEdge, di = this.pickDist;
    if (n === GLOW_MAX) {
      if (!this.before(edge, d, a, o, ed[n - 1], di[n - 1], this.arrOf(ref2[n - 1]), this.offOf(ref2[n - 1]))) return;
    }
    let i = n === GLOW_MAX ? n - 1 : n;
    while (i > 0) {
      if (!this.before(edge, d, a, o, ed[i - 1], di[i - 1], this.arrOf(ref2[i - 1]), this.offOf(ref2[i - 1]))) break;
      ref2[i] = ref2[i - 1]; ed[i] = ed[i - 1]; di[i] = di[i - 1];
      i--;
    }
    ref2[i] = ref; ed[i] = edge; di[i] = d;
    if (n < GLOW_MAX) this.pickN = n + 1;
  }

  /**
   * Pick the nearest GLOW_MAX lights around `camera` (world, f64) and write them into the table's glow region, colour times `gain`. `gain` <= 0 writes none (the feature is
   * off: the host says so, the viewer is in a sealed interior, ...). Returns how many were written. The offered lights are consumed either way.
   */
  fill(table: LightTable, camera: ArrayLike<number>, gain: number): number {
    const extraN = this.extraN;
    this.extraN = 0;
    this.lastPicked = 0;
    if (!(gain > 0)) return 0;
    this.rebuild();
    const cx = camera[0], cy = camera[1], cz = camera[2];
    this.pickN = 0;
    const flat = this.flat, n = this.n;
    for (let i = 0; i < n; i++) this.offerPick(flat, i * GLOW_FLOATS, i * GLOW_FLOATS, cx, cy, cz);
    const ex = this.extra;
    for (let i = 0; i < extraN; i++) this.offerPick(ex, i * GLOW_FLOATS, -1 - i, cx, cy, cz);
    let w = 0;
    for (let i = 0; i < this.pickN; i++) {
      const a = this.arrOf(this.pickRef[i]), o = this.offOf(this.pickRef[i]);
      if (table.addGlow(a[o], a[o + 1], a[o + 2], a[o + 3] * gain, a[o + 4] * gain, a[o + 5] * gain, a[o + 6])) w++;
    }
    this.lastPicked = w;
    return w;
  }
}
