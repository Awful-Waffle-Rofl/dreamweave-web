/**
 * Glow lights: the DreamWeave outdoor lamp / torch light (NOT a retail light), picked per frame for the `land`, `mesh` and grass programs (gl/Lights.ts, "Glow lights").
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
 *
 * Distance rule P7 (the frame names the character, `fill`'s `anchor`): the pick measures from the CHARACTER, not the camera, so turning on the camera's boom changes no pick, and it is
 * banded. A static light enters at the plain rule (sphere edge within MAX_EDGE_DISTANCE) and leaves only FX_GAP_M further out; the pick is a ranking, so a light that was picked
 * last frame keeps its slot unless a challenger's sphere edge is more than FX_GAP_M closer (an incumbent ranks as if FX_GAP_M nearer). Both memories are one byte per static light
 * (`state`: bit 0 within the edge band, bit 1 picked last frame), kept per landblock across the index's rebuilds. The weapon lights have no identity from frame to frame: they measure
 * from the character with the plain edge rule. No anchor (Map View, before login): exactly the camera rule above, no memory read or written.
 */
import { GLOW_MAX, HARDWARE_LIGHT_RANGE_ADJUST, type LightTable } from '../gl/Lights.js';
import { LIGHT_FLOATS, type LightList } from './ObjectLights.js';
import { FX_GAP_M } from '@ac/world-geom/fxDistance.js';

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
  /** Per static light, parallel to `flat`: bit 0 = inside the edge band, bit 1 = picked last frame (distance rule P7; read and written only while `fill` has an anchor). */
  private state = new Uint8Array(16);
  /** The same bytes per block, kept while a rebuild re-flattens the blocks (a block that loads or unloads must not reset the others' band). */
  private readonly blockState = new Map<number, Uint8Array>();
  /** The layout of the last rebuild: block ids and their light counts, in flat order. */
  private layoutIds: number[] = [];
  private layoutCnt: number[] = [];
  private anchored = false;
  /** The band memory (`state`, `blockState`) holds something from an anchored frame: it is cleared on the first frame that is unanchored or has the statics off, so the next anchored frame is a first sight. */
  private stateLive = false;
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
    // Keep the memory of the lights that survive: the old layout's bytes go back to their blocks first.
    let so = 0;
    for (let k = 0; k < this.layoutIds.length; k++) {
      const id = this.layoutIds[k], cnt = this.layoutCnt[k], b = this.blocks.get(id);
      if (b !== undefined && b.length === cnt * GLOW_FLOATS) this.blockState.set(id, this.state.slice(so, so + cnt)); else this.blockState.delete(id);
      so += cnt;
    }
    let total = 0;
    for (const b of this.blocks.values()) total += b.length;
    if (total > this.flat.length) this.flat = new Float64Array(Math.max(total, this.flat.length * 2));
    const lights = total / GLOW_FLOATS;
    if (lights > this.state.length) this.state = new Uint8Array(Math.max(lights, this.state.length * 2));
    this.state.fill(0);
    this.layoutIds = []; this.layoutCnt = [];
    let o = 0;
    for (const [id, b] of this.blocks) {
      this.flat.set(b, o);
      const cnt = b.length / GLOW_FLOATS, kept = this.blockState.get(id);
      if (kept !== undefined && kept.length === cnt) this.state.set(kept, o / GLOW_FLOATS);
      this.layoutIds.push(id); this.layoutCnt.push(cnt);
      o += b.length;
    }
    for (const id of this.blockState.keys()) if (!this.blocks.has(id)) this.blockState.delete(id);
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

  /** `si` = the static light's index in `state` (-1: a weapon light, which has no memory). */
  private offerPick(a: Float64Array, src: number, o: number, from: ArrayLike<number>, si: number): void { // the viewpoint travels as an array: three computed doubles passed to a call V8 does not inline are boxed (packages/acgl2/README.md "Allocation rules"; 48 bytes a frame here before)
    const range = a[o + 6];
    if (!(range > 0)) return;
    const dx = a[o] - from[0], dy = a[o + 1] - from[1], dz = a[o + 2] - from[2];
    const d2 = dx * dx + dy * dy + dz * dz;
    const band = this.anchored && si >= 0 ? FX_GAP_M : 0; // the edge band: static lights only, and only with a character anchor
    const reach = MAX_EDGE_DISTANCE + band + range;
    if (d2 > reach * reach) { if (band > 0) this.state[si] = 0; return; } // sphere farther than MAX_EDGE_DISTANCE (+ the band)
    const d = Math.sqrt(d2);
    const plainEdge = d > range ? d - range : 0;
    let edge = plainEdge;
    if (band > 0) {
      const st = this.state[si];
      const inside = plainEdge <= MAX_EDGE_DISTANCE ? true : plainEdge > MAX_EDGE_DISTANCE + band ? false : (st & 1) !== 0;
      if (!inside) { this.state[si] = 0; return; }
      this.state[si] = st | 1;
      if ((st & 2) !== 0) edge = plainEdge - band; // the incumbent ranks as if FX_GAP_M nearer: a challenger must be that much closer to take its slot
    }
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
   * `anchor` (the character [x, feet y, z], `FrameInput.anchorChar`): present, the distances are the character's and banded (see the file header); absent, the camera's, plain.
   * `gain` <= 0 offers no static (the feature is off: the host says so, ...) but the weapons still count; with no weapon either nothing is written. Returns how many were written.
   */
  fill(table: LightTable, camera: ArrayLike<number>, gain: number, anchor?: ArrayLike<number>): number {
    this.lastPicked = 0;
    if ((anchor === undefined || !(gain > 0)) && this.stateLive) { this.state.fill(0); this.blockState.clear(); this.stateLive = false; } // Map View or the feature off: stale memory must not make a later first sight a held one
    const statics = gain > 0, weapons = this.extN > 0;
    if (!statics && !weapons) return 0;
    const from = anchor !== undefined ? anchor : camera;
    this.anchored = anchor !== undefined;
    if (this.anchored && statics) this.stateLive = true;
    this.pickN = 0;
    if (statics) {
      this.rebuild();
      const n = this.n;
      for (let i = 0; i < n; i++) this.offerPick(this.flat, 0, i * GLOW_FLOATS, from, i);
    }
    if (weapons) for (let i = 0, n = this.extN; i < n; i++) this.offerPick(this.ext, 1, i * GLOW_FLOATS, from, -1);
    if (this.anchored && statics) { // who holds a slot now: the next frame's incumbents
      const st = this.state, n = this.n;
      for (let i = 0; i < n; i++) st[i] &= 1;
      for (let i = 0; i < this.pickN; i++) if (this.pickSrc[i] === 0) st[this.pickRef[i] / GLOW_FLOATS] |= 2;
    }
    let w = 0;
    for (let i = 0; i < this.pickN; i++) {
      const o = this.pickRef[i], g = this.pickSrc[i] === 0 ? gain : 1, a = this.pickSrc[i] === 0 ? this.flat : this.ext;
      if (table.addGlow(a[o], a[o + 1], a[o + 2], a[o + 3] * g, a[o + 4] * g, a[o + 5] * g, a[o + 6])) w++;
    }
    this.lastPicked = w;
    return w;
  }
}
