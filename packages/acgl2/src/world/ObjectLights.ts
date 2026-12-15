/**
 * Object lights (A3.4): the lights a server object carries (its Setup's LightInfo) and the retail rule that decides which lights reach an object.
 *
 * Retail (build 11.4186, cited `Name @ addr`):
 *  - `CPartArray::InitLights @ 00518c00` builds one LIGHTOBJ per Setup LightInfo (it has no LightingOn test of its own); a LIGHTOBJ is STATIC when the
 *    owner's state has Static (0x1) AT THE MOMENT IT RUNS. It runs from `CPartArray::SetSetupID @ 00519330` (object creation, under the constructor's state 0x00400c08: LightingOn
 *    set, Static clear) and from `CPhysicsObj::set_state @ 00514dd0` / `set_lights @ 0050fcf0` on a LightingOn (0x800) EDGE only (cleared: `DestroyLights`, set: `InitLights`).
 *    A server object is created by `ACCObjectMaint::CreateObject @ 00558870`: `CPhysicsObj::makeObject` first, `set_description @ 00514f40` (-> `set_state`) after, so a Static
 *    bit in the creation state does not make its lights static (no edge), while a later 0x800 off-then-on does. The lights sit in the object's CELL (`CPartArray::AddLightsToCell @ 00517ea0`) and the world lists are fed from the visible env
 *    cells only (`CObjCell::add_static_to_global_lights @ 0052b350` / `add_dynamic_to_global_lights @ 0052b390`), so an object standing in a land cell lights nothing.
 *    `Render::insert_light @ 0054d1b0` ranks a light by the distance from the player to its OWNER's frame, nearest first, and keeps `max_static_lights` /
 *    `max_dynamic_lights` (`degradeLevelDerived`: 40 / 7 at deg_mul 0).
 *  - A part is drawn with `Render::minimize_object_lighting @ 0054d480` when `Render::useSunlight` is 0 (every cell draw: `PView::DrawCells @ 005a4840` calls
 *    `useSunlightSet(0)` before the cells' objects); the landscape draw runs under `useSunlightSet(1)`, where the sun is the only light. It takes up to 8 lights:
 *    the dynamic list first, then the static list, a light only when `Render::remove_object_light @ 0054c1b0` keeps it: `d^2 - (falloff + r)^2 < 0.0002`, d the
 *    distance from the light to the centre of the part's DRAWING sphere (`CGfxObj::drawing_sphere` x object_scale, through the part's frame) and r its radius. A
 *    directional or spot light always passes (acgl2 supports point lights only, `LightTable.addLight`).
 *  - The cell's own geometry takes every dynamic light (`Render::minimize_envcell_lighting @ 0054c170`, no test) and burns the static ones into its vertex colours.
 *
 * Deliberate departure from retail (owner decision 2026-12-15, the Drift network halls): retail keeps only the nearest 7 dynamic lights and lights EVERY cell's geometry with those
 * same few, so a portal hall lit by a dozen portal lights shows only the nearest ones lit and lights up portal by portal as the player runs. Here the dynamic list keeps
 * `DYNAMIC_LIGHT_BUDGET` lights (retail's cap stays the floor), and each drawn cell's GEOMETRY takes its own set: the first 8 of that list whose range reaches the cell's
 * world box (`pickCellLights`). The shader's per-vertex loop stays at LIGHT_SET_SIZE entries and the Lights block stays the same size; see `Acgl2.dynBudget`.
 *
 * What is NOT the retail rule here (documented, each a known difference): the static pool is ranked by each light's own position (`CellLightGather`), retail ranks by
 * the owner's frame; the sphere of a part is the one of its level-0 GfxObj, retail's is the drawn degrade level's; a part's radius takes its largest axis scale.
 */

import { HARDWARE_LIGHT_RANGE_ADJUST } from '../gl/Lights.js';

/** PhysicsState bits the lights read (`CPartArray::InitLights` / `CPhysicsObj::set_state`). */
export const PHYSICS_STATIC = 0x1;
export const PHYSICS_LIGHTING_ON = 0x800;
/** `CPhysicsObj::CPhysicsObj`'s starting state (0x00400c08, `this->state` in the constructor): LightingOn set, Static clear. */
export const CTOR_PHYSICS_STATE = 0x00400c08;

/** Retail's reach test: `Render::remove_object_light @ 0054c1b0` keeps a point light when `d^2 - (falloff + r)^2 < 0.0002`. */
export const LIGHT_REACH_EPSILON = 0.0002;
/** `Render::curLightUsage[8]`: the hardware light slots a part can use. */
export const OBJECT_LIGHT_SLOTS = 8;

export function lightReaches(lx: number, ly: number, lz: number, falloff: number, cx: number, cy: number, cz: number, r: number): boolean {
  const dx = lx - cx, dy = ly - cy, dz = lz - cz, f = falloff + r;
  return !(LIGHT_REACH_EPSILON <= dx * dx + dy * dy + dz * dz - f * f);
}

/**
 * How many dynamic lights the list keeps (nearest the player first) in a ToD / EoR-rule frame: retail's `max_dynamic_lights` is 5..10, which is the floor. Raised for the
 * Drift network halls (a portal per few metres); 32 of the Lights block's 256 slots, and a part or a cell still draws with at most OBJECT_LIGHT_SLOTS of them.
 */
export const DYNAMIC_LIGHT_BUDGET = 32;

/**
 * The lights a drawn env cell's GEOMETRY takes: the first `OBJECT_LIGHT_SLOTS` of the dynamic list (`dyn`: x y z falloff per light, `dynIdx` their block indices, nearest the
 * player first) whose range reaches the cell's world box `box` = [x0, y0, z0, x1, y1, z1]. The range is the shader's cutoff (`HARDWARE_LIGHT_RANGE_ADJUST` x falloff, a vertex at
 * or past it takes nothing), and every vertex of the cell lies inside its box, so a light left out here would have lit no vertex: the choice changes no pixel, it only frees
 * the slots. Writes the block indices into `out`, returns how many. A light with a negative block index (the table refused it) is skipped.
 */
export function pickCellLights(dyn: ArrayLike<number>, dynIdx: ArrayLike<number>, nDyn: number, box: ArrayLike<number>, out: Int32Array): number {
  const x0 = box[0], y0 = box[1], z0 = box[2], x1 = box[3], y1 = box[4], z1 = box[5];
  let np = 0;
  for (let j = 0; j < nDyn && np < OBJECT_LIGHT_SLOTS; j++) {
    const li = dynIdx[j];
    if (li < 0) continue;
    const lx = dyn[j * 4], ly = dyn[j * 4 + 1], lz = dyn[j * 4 + 2], range = dyn[j * 4 + 3] * HARDWARE_LIGHT_RANGE_ADJUST;
    const dx = lx < x0 ? x0 - lx : lx > x1 ? lx - x1 : 0, dy = ly < y0 ? y0 - ly : ly > y1 ? ly - y1 : 0, dz = lz < z0 ? z0 - lz : lz > z1 ? lz - z1 : 0;
    if (dx * dx + dy * dy + dz * dz < range * range) out[np++] = li;
  }
  return np;
}

/** Floats per light record: x y z (world, render axes), r g b (0..1), intensity, falloff. Same order as `StaticLightPool.add`. */
export const LIGHT_FLOATS = 8;

/** A growable flat list of lights with the point each one is RANKED from (its owner's origin). Grows by doubling; `clear` keeps the storage. */
export class LightList {
  data = new Float64Array(LIGHT_FLOATS * 16);
  rank = new Float64Array(3 * 16);
  count = 0;
  clear(): void { this.count = 0; }
  /** Reserve the next record and return its index; the caller writes `data[i * 8 ..]` and `rank[i * 3 ..]` (no call with eleven double arguments, which allocates unless it is inlined). Re-read `data`/`rank` after the call: they may have grown. */
  next(): number {
    if ((this.count + 1) * LIGHT_FLOATS > this.data.length) {
      const d = new Float64Array(this.data.length * 2); d.set(this.data); this.data = d;
      const k = new Float64Array(this.rank.length * 2); k.set(this.rank); this.rank = k;
    }
    return this.count++;
  }
  add(x: number, y: number, z: number, r: number, g: number, b: number, intensity: number, falloff: number, rx: number, ry: number, rz: number): void {
    if ((this.count + 1) * LIGHT_FLOATS > this.data.length) {
      const d = new Float64Array(this.data.length * 2); d.set(this.data); this.data = d;
      const k = new Float64Array(this.rank.length * 2); k.set(this.rank); this.rank = k;
    }
    const o = this.count * LIGHT_FLOATS;
    const d = this.data;
    d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = r; d[o + 4] = g; d[o + 5] = b; d[o + 6] = intensity; d[o + 7] = falloff;
    const q = this.rank, p = this.count * 3;
    q[p] = rx; q[p + 1] = ry; q[p + 2] = rz;
    this.count++;
  }
}

/** A set of env cell ids with an allocation-free `has` (open addressing over int32 keys; an id above 2^31 read from a Uint32Array is a double, `| 0` keeps the key an int). */
export class CellIdLookup {
  private keys = new Int32Array(256);
  private used = new Uint8Array(256);
  private mask = 255;
  reset(ids: ArrayLike<number>, n: number): void {
    let cap = 256;
    while (cap < n * 2) cap *= 2;
    // Grow only: a pool that oscillates around a size class (128 / 129 cells) must not reallocate every crossing. A larger table than needed probes as well.
    if (cap > this.keys.length) { this.keys = new Int32Array(cap); this.used = new Uint8Array(cap); this.mask = cap - 1; } else this.used.fill(0);
    for (let i = 0; i < n; i++) {
      const k = ids[i] | 0;
      let s = Math.imul(k, 0x9e3779b1) >>> 7 & this.mask;
      while (this.used[s] === 1 && this.keys[s] !== k) s = (s + 1) & this.mask;
      this.keys[s] = k; this.used[s] = 1;
    }
  }
  /** `has(ids[i])` with the id read here: an id above 2^30 passed as an argument is a boxed double unless the call is inlined. */
  hasAt(ids: ArrayLike<number>, i: number): boolean { return this.has(ids[i]); }
  has(id: number): boolean {
    const k = id | 0;
    let s = Math.imul(k, 0x9e3779b1) >>> 7 & this.mask;
    while (this.used[s] === 1) { if (this.keys[s] === k) return true; s = (s + 1) & this.mask; }
    return false;
  }
}

/**
 * Retail `Render::minimize_object_lighting @ 0054d480` for one part, as a pure function: write into `out` the Lights-block indices of the lights the part is drawn
 * with and return how many (at most OBJECT_LIGHT_SLOTS). The dynamic lights come first (`dyn`: x y z falloff per light, `dynIdx` their block indices, `nDyn`, nearest the
 * player first), then the static ones (`stat`: `StaticLightPool.data` records, `statIdx` their block indices, `nStat`, nearest first), each only when it reaches the
 * sphere (cx, cy, cz, r) and while fewer than 8 are chosen in all. A light with a negative block index (the table refused it) is skipped.
 */
export function pickObjectLights(
  dyn: ArrayLike<number>, dynIdx: ArrayLike<number>, nDyn: number, stat: ArrayLike<number>, statIdx: ArrayLike<number>, nStat: number,
  sphere: ArrayLike<number>, out: Int32Array,
): number {
  // `sphere` = [cx, cy, cz, r]; the reach test of `lightReaches` is written out here, because a call with eight double arguments allocates (HeapNumbers) unless it is inlined.
  const cx = sphere[0], cy = sphere[1], cz = sphere[2], r = sphere[3];
  let np = 0;
  for (let j = 0; j < nDyn && np < OBJECT_LIGHT_SLOTS; j++) {
    const li = dynIdx[j];
    if (li < 0) continue;
    const dx = dyn[j * 4] - cx, dy = dyn[j * 4 + 1] - cy, dz = dyn[j * 4 + 2] - cz, f = dyn[j * 4 + 3] + r;
    if (!(LIGHT_REACH_EPSILON <= dx * dx + dy * dy + dz * dz - f * f)) out[np++] = li;
  }
  for (let i = 0; i < nStat && np < OBJECT_LIGHT_SLOTS; i++) {
    const li = statIdx[i];
    if (li < 0) continue;
    const o = i * LIGHT_FLOATS;
    const dx = stat[o] - cx, dy = stat[o + 1] - cy, dz = stat[o + 2] - cz, f = stat[o + 7] + r;
    if (!(LIGHT_REACH_EPSILON <= dx * dx + dy * dy + dz * dz - f * f)) out[np++] = li;
  }
  return np;
}
