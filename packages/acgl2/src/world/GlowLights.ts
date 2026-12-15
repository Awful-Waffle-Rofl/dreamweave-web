/**
 * Glow lights: the DreamWeave outdoor lamp / torch light (NOT a retail light), picked per frame for the `land` and `mesh` programs (gl/Lights.ts, "Glow lights").
 *
 * Retail lights everything outside an env cell with the sun alone, so a torch on a post lights no ground. The pre-acgl2 DreamWeave build (fdf0e334, `gfx/lights`,
 * docs/acgl2-dropped-enhanced.md section 6) added the nearest 8 landblock-static lights as a per-pixel term on land and objects, at night a warm pool on the grass
 * round every lit torch. This is that feature on acgl2's own light block:
 *  - A landblock's statics report their Setup LightInfo here when the loader files them (`setBlock`) and the block's entry goes when its objects do (`dropBlock`).
 *    One record per light, world render axes: x y z, r g b (already times the intensity, capped at STATIC_MAX_INTENSITY), range (falloff * the hardware range
 *    adjust * STATIC_RANGE_SCALE, the pre-acgl2 build's range).
 *  - Per frame `fill` picks the nearest GLOW_MAX of them and writes them into the `LightTable`'s glow region times the frame's gain
 *    (the host's daylight gain: full at night, nearly gone at noon; 0 = the feature is off and nothing is written).
 *
 * The WEAPON glow (docs/acgl2-dropped-enhanced.md section 7) joins the same pick: a wielded weapon with an element, and a missile in flight with one, are offered each frame
 * through `setWeapons` and ranked with the statics (the pre-acgl2 `LightPicker` took every light the build offered into the same 8 slots), their colour already times their own
 * gain, so they are NOT multiplied by the statics' gain again and they shine when the statics' gain is 0 (a sealed interior never reaches this region, the caller skips it).
 *
 * The rank is the pre-acgl2 `LightPicker`'s: the distance from the camera to the light's SPHERE (0 inside it), then to its centre, then position x, y, z, so the choice
 * never depends on the order the lights were added; a light with no range, or whose sphere is farther than MAX_EDGE_DISTANCE, is never picked. Nothing allocates once the
 * lists have grown.
 */
import { GLOW_MAX, HARDWARE_LIGHT_RANGE_ADJUST, type LightTable } from '../gl/Lights.js';
import { LIGHT_FLOATS, type LightList } from './ObjectLights.js';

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
  // The pick (a fixed top-GLOW_MAX insertion list): the record's offset in `flat`, its edge and centre distance.
  private readonly pickRef = new Int32Array(GLOW_MAX);
  private readonly pickEdge = new Float64Array(GLOW_MAX);
  private readonly pickDist = new Float64Array(GLOW_MAX);
  private pickN = 0;
  /** The weapon lights of this frame (GLOW_FLOATS per light, colour times intensity times gain already), and which array each pick came from (0 = the statics, 1 = the weapons). */
  private ext = new Float64Array(GLOW_FLOATS * 8);
  private extN = 0;
  private readonly pickSrc = new Uint8Array(GLOW_MAX);

  /** Lights indexed (static ones, over every block). */
  get count(): number { this.rebuild(); return this.n; }
  get blockCount(): number { return this.blocks.size; }
  /** What the last `fill` wrote. */
  lastPicked = 0;

  /** The weapon lights offered this frame (see `setWeapons`). */
  get weaponCount(): number { return this.extN; }

  /**
   * Offer this frame's weapon lights: `list` is the ServerObjects.collectGlow output (x y z r g b intensity falloff; the intensity already has the weapon gain in it). They replace the
   * last frame's. Each becomes a glow record (colour times intensity, range = falloff times the hardware range adjust, which is the range the glow def carried). An empty list clears.
   */
  setWeapons(list: LightList): void {
    const n = list.count;
    if (n * GLOW_FLOATS > this.ext.length) this.ext = new Float64Array(Math.max(n * GLOW_FLOATS, this.ext.length * 2));
    const e = this.ext, d = list.data;
    for (let i = 0; i < n; i++) {
      const s = i * LIGHT_FLOATS, o = i * GLOW_FLOATS, k = d[s + 6];
      e[o] = d[s]; e[o + 1] = d[s + 1]; e[o + 2] = d[s + 2];
      e[o + 3] = d[s + 3] * k; e[o + 4] = d[s + 4] * k; e[o + 5] = d[s + 5] * k;
      e[o + 6] = d[s + 7] * HARDWARE_LIGHT_RANGE_ADJUST;
    }
    this.extN = n;
  }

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

  /** The deterministic order: edge, then centre distance, then x, y, z. `fa`/`fb` are the arrays the records are in (the statics' or the weapons'), `ra`/`rb` the record offsets in them. */
  private before(edgeA: number, dA: number, fa: Float64Array, ra: number, edgeB: number, dB: number, fb: Float64Array, rb: number): boolean {
    if (edgeA !== edgeB) return edgeA < edgeB;
    if (dA !== dB) return dA < dB;
    if (fa[ra] !== fb[rb]) return fa[ra] < fb[rb];
    if (fa[ra + 1] !== fb[rb + 1]) return fa[ra + 1] < fb[rb + 1];
    return fa[ra + 2] < fb[rb + 2];
  }

  private offerPick(a: Float64Array, src: number, o: number, cx: number, cy: number, cz: number): void {
    const range = a[o + 6];
    if (!(range > 0)) return;
    const dx = a[o] - cx, dy = a[o + 1] - cy, dz = a[o + 2] - cz;
    const d2 = dx * dx + dy * dy + dz * dz;
    const reach = MAX_EDGE_DISTANCE + range;
    if (d2 > reach * reach) return; // sphere farther than MAX_EDGE_DISTANCE
    const d = Math.sqrt(d2);
    const edge = d > range ? d - range : 0;
    const n = this.pickN, ref2 = this.pickRef, ed = this.pickEdge, di = this.pickDist, sr = this.pickSrc;
    if (n === GLOW_MAX) {
      if (!this.before(edge, d, a, o, ed[n - 1], di[n - 1], sr[n - 1] === 0 ? this.flat : this.ext, ref2[n - 1])) return;
    }
    let i = n === GLOW_MAX ? n - 1 : n;
    while (i > 0) {
      if (!this.before(edge, d, a, o, ed[i - 1], di[i - 1], sr[i - 1] === 0 ? this.flat : this.ext, ref2[i - 1])) break;
      ref2[i] = ref2[i - 1]; ed[i] = ed[i - 1]; di[i] = di[i - 1]; sr[i] = sr[i - 1];
      i--;
    }
    ref2[i] = o; ed[i] = edge; di[i] = d; sr[i] = src;
    if (n < GLOW_MAX) this.pickN = n + 1;
  }

  /**
   * Pick the nearest GLOW_MAX lights around `camera` (world, f64) and write them into the table's glow region: the statics' colour times `gain`, the weapons' as `setWeapons` left it.
   * `gain` <= 0 offers no static (the feature is off: the host says so, ...) but the weapons still count; with no weapon either nothing is written. Returns how many were written.
   */
  fill(table: LightTable, camera: ArrayLike<number>, gain: number): number {
    this.lastPicked = 0;
    const statics = gain > 0, weapons = this.extN > 0;
    if (!statics && !weapons) return 0;
    const cx = camera[0], cy = camera[1], cz = camera[2];
    this.pickN = 0;
    if (statics) {
      this.rebuild();
      const n = this.n;
      for (let i = 0; i < n; i++) this.offerPick(this.flat, 0, i * GLOW_FLOATS, cx, cy, cz);
    }
    if (weapons) for (let i = 0, n = this.extN; i < n; i++) this.offerPick(this.ext, 1, i * GLOW_FLOATS, cx, cy, cz);
    let w = 0;
    for (let i = 0; i < this.pickN; i++) {
      const o = this.pickRef[i], g = this.pickSrc[i] === 0 ? gain : 1, a = this.pickSrc[i] === 0 ? this.flat : this.ext;
      if (table.addGlow(a[o], a[o + 1], a[o + 2], a[o + 3] * g, a[o + 4] * g, a[o + 5] * g, a[o + 6])) w++;
    }
    this.lastPicked = w;
    return w;
  }
}
