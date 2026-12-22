/**
 * Retail's per-part LOD ("degrade") selection and land-cell distance, three-free: GfxObjDegradeInfo::get_degrade
 * @ 0051e4b0 as `selectDegradeLevel`, the deg_mul derived values, and the CLandCell::GetViewerDistance cell helpers
 * on plain {x, y, z} objects. The three.js renderer (renderer models/DegradeLod.ts keeps the Vector3 wrappers and the
 * pool machinery) and the acgl2 renderer share this copy. The decomp anchors are in DegradeLod.ts's header and
 * docs/retail-client-symbols.md (CORE.17.h.g.c.c).
 */
import type { GfxObjLOD } from '@ac/dat-parser/file-types/GfxObjDegradeInfo.js';

/** DIDs read as `IDClass::INVALID_DID` — a level with no GfxObj draws nothing. */
export const INVALID_DID = 0;

/**
 * CORE.17.h.g.c.c.c — RenderDeviceD3D::UpdateObjCell @ 005a0690: a cell's
 * `GetViewerDistance(&dir)` above MAX_CELL_2D_DEGRADE_DISTANCE (.rdata
 * 0x7e5788 = 50.0) hands that ONE distance (and heading) to every object in
 * the cell — CPhysicsObj::UpdateViewerDistance(dist, dir) → every part
 * evaluates get_degrade(dist / gfxobj_scale.z). CLandCell::GetViewerDistance
 * @ 00533140 is the viewer's HORIZONTAL distance to the land cell's
 * position (its centre — CLandBlockStruct::ConstructPolygons places cells at
 * (2i+1)·12 m; the z component is zeroed before the sqrt), so outdoors
 * beyond 50 m the height difference and the object's place inside its 24 m
 * cell drop out of the LOD pick. CObjCell::GetViewerDistance @ 0052b3e0
 * (env cells) returns 0: interiors always take the per-object path.
 */
export const MAX_CELL_2D_DEGRADE_DISTANCE = 50;
/** LandDefs square_length — the outdoor cell edge (m). */
export const LAND_CELL_SIZE = 24;

/** A plain 3-vector: THREE.Vector3 satisfies it, and so does any {x, y, z} literal. */
export interface Vec3Like { x: number; y: number; z: number }

/** The centre of the land cell containing three.js world (x, z) -> out.x / out.z; out.y = 0. Returns `out`. */
export function landCellCenterInto<V extends Vec3Like>(x: number, z: number, out: V): V {
  out.x = (Math.floor(x / LAND_CELL_SIZE) + 0.5) * LAND_CELL_SIZE;
  out.y = 0;
  out.z = (Math.floor(z / LAND_CELL_SIZE) + 0.5) * LAND_CELL_SIZE;
  return out;
}

/**
 * CLandCell::GetViewerDistance for the cell containing `pos`: the 2-D
 * (horizontal) distance from the viewer to that cell's centre; returns it
 * and leaves the centre (at the viewer's height, i.e. the pitch-free
 * heading source) in `outCenter`.
 */
export function landCellViewerDistanceInto(pos: Vec3Like, viewer: Vec3Like, outCenter: Vec3Like): number {
  landCellCenterInto(pos.x, pos.z, outCenter);
  outCenter.y = viewer.y;
  const dx = outCenter.x - viewer.x, dz = outCenter.z - viewer.z;
  return Math.sqrt(dx * dx + dz * dz);
}

/**
 * Per-GfxObj degrade chain, three-free: the DAT levels and their GfxObj IDs (0 = INVALID). The three.js renderer's
 * `DegradeChain` (renderer models/DegradeLod.ts) narrows `sortCenter` to a Vector3.
 */
export interface DegradeChain {
  /** The 0x11 file id (= the owning GfxObj's DIDDegrade). */
  infoId: number;
  degrades: GfxObjLOD[];
  /** degrades[i].gfxObjId, INVALID_DID for "draw nothing". */
  levelIds: number[];
  /** Level-0 GfxObj sort center in part-local Y-up space (AC x,z,y -> x,y,z). */
  sortCenter: Vec3Like;
}

/** GfxObjInfo.degrade_mode values consumed by CPhysicsPart::calc_draw_frame. */
export enum DegradeMode {
  /** Draw the part in its own frame. */
  Normal = 1,
  /** Frame::set_vector_heading(viewer_heading): AC local +Y along viewer → part (the viewer sees local −Y). */
  Billboard = 2,
  /** Frame::rotate_around_axis_to_vector(0, …): spin about local X. */
  AroundX = 3,
  /** … about local Y (AC). */
  AroundY = 4,
  /** … about local Z (AC up) — the cylindrical billboard. */
  AroundZ = 5,
}

/** Config-tab preferences that feed the level selection. */
export interface DegradePrefs {
  /** Render.DegradeDistance (0..100, default 50): closer parts stay at level 0. */
  degradeDistance: number;
  /** Render.GraphicsPerformance / s_rUserSuppliedDegradeBias (−1..1, default 0). */
  adaptiveDegradeBias: number;
  /** Render.AutomaticDegrades / auto_update_deg_mul (on in a fresh client). */
  adaptiveDegrade: boolean;
}

/**
 * The values a fresh retail client runs with: the static initialisers of the
 * preference variables, which UserPreferences::RegisterPreference binds and
 * leaves alone when UserPreferences.ini has no key — s_rDegradeDistance
 * `.data 0x81ec58` = 50, s_rUserSuppliedDegradeBias (.bss) = 0 and
 * VISUAL.town-scenery-gaps: auto_update_deg_mul `.data 0x81ec68` = TRUE.
 * gmConfigUI::InitOptions' SetDefaultValue(0) for Render_AutomaticDegrades
 * only sets UIOption_Checkbox::m_default, which RestoreDefaultValue (the
 * Defaults button) reads; it never writes the variable. So retail ships with
 * Automatic Degrades on, and CalcDegLevel drives deg_mul to 1 on any machine
 * above 25 fps: distant buildings, trees and rocks keep their detailed levels.
 */
export const RETAIL_DEGRADE_PREFS: Readonly<DegradePrefs> = Object.freeze({
  degradeDistance: 50,
  adaptiveDegradeBias: 0,
  adaptiveDegrade: true,
});

/**
 * GfxObjDegradeInfo::get_degrade @ 0051e4b0.
 *
 * ```
 * if degrades_disabled → 0
 * if force_level != −1 → min(force_level, n−1)
 * d = max(|dist| − s_rDegradeDistance, 0)
 * bias = auto ? deg_mul : s_rUserSuppliedDegradeBias
 * bias ≥ 0: first i with d < ideal_i + (max_i − ideal_i)·bias
 * bias < 0: first i with d < ideal_i + (ideal_i − min_i)·bias
 * else n−1
 * ```
 * So bias interpolates every threshold min → ideal → max (−1 → 0 → 1):
 * positive bias keeps detail longer, and the Degrade Distance SHIFTS every
 * threshold out by its value (CORE.17.h.g.c.c.c). Ghidra's C for the
 * distance reads like a gate (`|dist| − DD ≥ 0 ? dist : 0`), but the x87
 * sequence at 0051e523 is `fld dist; fabs; fsub [s_rDegradeDistance]; fst
 * [esp+8]; fcomp 0.0` — the SUBTRACTED value is stored back into the slot
 * the loop compares, so a tree with ideal 25 / 50 / 100 m stays full to
 * 75 m at the default 50 and the slider at 100 keeps it full to 125 m.
 */
export function selectDegradeLevel(
  degrades: readonly GfxObjLOD[],
  distance: number,
  degradeDistance: number,
  bias: number,
  forceLevel: number = -1,
  disabled: boolean = false,
): number {
  const n = degrades.length;
  if (n === 0) return 0;
  if (disabled) return 0;
  if (forceLevel !== -1) return forceLevel < n ? Math.max(0, forceLevel) : n - 1;
  const shifted = Math.abs(distance) - degradeDistance;
  const d = shifted >= 0 ? shifted : 0;
  if (bias >= 0) {
    for (let i = 0; i < n; i++) {
      const l = degrades[i];
      if (d < l.idealDist - (l.idealDist - l.maxDist) * bias) return i;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const l = degrades[i];
      if (d < (l.idealDist - l.minDist) * bias + l.idealDist) return i;
    }
  }
  return n - 1;
}

/**
 * `selectDegradeLevel` with no force and no disable, its three doubles read from `p` (`p[0]` distance, `p[1]` degrade distance, `p[2]` bias) instead of passed as
 * arguments: a per-frame caller that computes the distance would otherwise box it (16 B) on every call V8 does not inline. The same arithmetic as
 * `selectDegradeLevel` (tests/verify-acgl2-particles.ts pins the two against each other).
 */
export function selectDegradeLevelIn(degrades: readonly GfxObjLOD[], p: ArrayLike<number>): number {
  const n = degrades.length;
  if (n === 0) return 0;
  const shifted = Math.abs(p[0]) - p[1];
  const d = shifted >= 0 ? shifted : 0;
  const bias = p[2];
  if (bias >= 0) {
    for (let i = 0; i < n; i++) {
      const l = degrades[i];
      if (d < l.idealDist - (l.idealDist - l.maxDist) * bias) return i;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const l = degrades[i];
      if (d < (l.idealDist - l.minDist) * bias + l.idealDist) return i;
    }
  }
  return n - 1;
}

/** The detail-level band (owner ruling 2026-12-21): a part gets coarser only this fraction of the crossed threshold, and at least `DEGRADE_BAND_MIN_M` metres, past where today's rule makes it coarser. */
export const DEGRADE_BAND_FRACTION = 0.1;
export const DEGRADE_BAND_MIN_M = 2;

/**
 * The level of `selectDegradeLevel` (no force, no disable) with a band, for a distance measured from the CHARACTER: `p[0]` the distance already divided by the part's scale, `p[1]` the
 * degrade distance, `p[2]` the bias, `p[3]` the part's 1 / scale; `prevLevel` the level this part had last (outside 0..n-1, or NaN: no history). Three doubles-in-an-array so a per-frame
 * caller boxes nothing (the `selectDegradeLevelIn` pattern).
 *
 * Today's level `l0` is the first level whose threshold exceeds the shifted distance `d` (selectDegradeLevel). The generous level `l1` is the same walk with every threshold `t` raised by
 * the band `h = max(2 m, 10% of the crossed threshold in metres)` (in the shifted, scaled units: `max(2 / scale, 0.1 (t + degradeDistance))`), and ignoring a level that today's walk can never
 * pick (`t <= 0`: a zero-range level). `l1 <= l0` always. The answer is `prevLevel` held inside `[l1, l0]`: it turns finer exactly where today's rule does (`prevLevel > l0` snaps to `l0`) and
 * coarser only once `d` is a whole band past (`prevLevel < l1` moves to `l1`). With no history it is `l0`. Idempotent: the same `d` and the answer as `prevLevel` gives the answer again.
 */
export function selectDegradeLevelBandedIn(degrades: readonly GfxObjLOD[], p: ArrayLike<number>, prevLevel: number): number {
  const n = degrades.length;
  if (n === 0) return 0;
  const dd = p[1], bias = p[2], hMin = DEGRADE_BAND_MIN_M * p[3];
  const shifted = Math.abs(p[0]) - dd;
  const d = shifted >= 0 ? shifted : 0;
  let l0 = n - 1, l1 = n - 1, got1 = false;
  for (let k = 0; k < n; k++) {
    const l = degrades[k];
    const t = bias >= 0 ? l.idealDist - (l.idealDist - l.maxDist) * bias : (l.idealDist - l.minDist) * bias + l.idealDist;
    if (!got1 && t > 0) {
      let h = DEGRADE_BAND_FRACTION * (t + dd);
      if (h < hMin) h = hMin;
      if (d < t + h) { l1 = k; got1 = true; }
    }
    if (d < t) { l0 = k; break; } // d < t implies t > 0 and so d < t + h: l1 is settled by now
  }
  if (!(prevLevel >= 0 && prevLevel < n)) return l0; // no history (NaN, negative or the 255 sentinel): the plain rule
  const prev = Math.round(prevLevel);
  return prev < l1 ? l1 : prev > l0 ? l0 : prev;
}

/**
 * `selectDegradeLevelBandedIn` with plain arguments (the renderer's far-building interior rule and tests). A forced level or disabled degrades answer as `selectDegradeLevel` does (no band: a forced
 * level never moves). `invScale` is 1 / the part's scale, `distance` the character distance already divided by the scale (as `selectDegradeLevel` takes it).
 */
export function selectDegradeLevelBanded(
  degrades: readonly GfxObjLOD[],
  distance: number,
  degradeDistance: number,
  bias: number,
  invScale: number,
  prevLevel: number,
  forceLevel: number = -1,
  disabled: boolean = false,
): number {
  if (disabled || forceLevel !== -1) return selectDegradeLevel(degrades, distance, degradeDistance, bias, forceLevel, disabled);
  const p = bandScratch;
  p[0] = distance; p[1] = degradeDistance; p[2] = bias; p[3] = invScale;
  return selectDegradeLevelBandedIn(degrades, p, prevLevel);
}
const bandScratch = new Float64Array(4);

/**
 * Whether a chain's levels can never be drawn by selectDegradeLevel's distance walk: the last level is INVALID
 * (the walk falls through to it) and every other level is INVALID or a zero-range level (min = ideal = max = 0),
 * whose threshold `ideal - (ideal - max) * bias` (bias >= 0) and `(ideal - min) * bias + ideal` (bias < 0) are
 * 0 for every bias, so `d < threshold` is never true for d >= 0. The 17 placeholder parts of a human setup
 * (GfxObj 0x010001EC, a 5 cm triangle) are the case: level 0 is zero-range, level 1 INVALID. This is the distance
 * walk only: `forceLevel`, `disabled` (SmartBox::DisableDegrades, the Map View) and a NO_DEGRADE / other-scene part
 * select level 0 anyway, which is why {@link DegradeLod.neverDrawn} also asks that every level draw nothing.
 */
export function chainNeverDraws(degrades: readonly GfxObjLOD[]): boolean {
  const n = degrades.length;
  if (n === 0) return false;
  const invalid = (id: number): boolean => id === 0 || id === 0xffffffff;
  if (!invalid(degrades[n - 1].gfxObjId)) return false;
  for (let i = 0; i < n - 1; i++) {
    const l = degrades[i];
    if (!invalid(l.gfxObjId) && !(l.minDist === 0 && l.idealDist === 0 && l.maxDist === 0)) return false;
  }
  return true;
}

/**
 * CORE.17.h.g.c.c.a — what Render::SetDegradeLevelInternal @ 0054c3c0
 * derives from deg_mul besides storing it (x87 operands recovered from
 * acclient.exe .rdata; Ghidra folds the arithmetic into `_ftol2` calls):
 *
 * ```
 * p ≥ 0: object   = 25 + (50 − 25)·p   particle = 16 + (25 − 16)·p
 *        static   = int(40 + 20·p)     dynamic  = int(7 + 3·p)
 * p < 0: object   = 25 + (25 − 8)·p    particle = 16 + (16 − 8)·p
 *        static   = int(40 + 20·p)     dynamic  = int(7 + 2·p)
 * object_distance_2dsq = object², particle_distance_2dsq = particle²
 * ```
 * (constants at 0x7ca944/48/4c = 8/25/50, 0x7ca950/54/58 = 8/16/25,
 * 0x7caa00 = 40, 0x7ca9f8 = −20, 0x79b6d0 = 20, 0x7ca9fc = 7, 0x7ca9f4 =
 * −3). `_ftol2` truncates toward zero.
 */
export interface DegradeLevelDerived {
  /** Render::object_distance (m, 2-D): CPhysicsObj::UpdateViewerDistance @
   *  00510b30 switches from per-part sort-center distances (inside) to one
   *  object-origin distance for every part (outside). */
  objectSortDistance: number;
  /** Render::particle_distance (m, 2-D): the same switch for particle objects (state & 0x1000). */
  particleSortDistance: number;
  /** Render::max_static_lights — Render::add_static_light @ 0054d3e0's insert_light cap. */
  maxStaticLights: number;
  /** Render::max_dynamic_lights — Render::add_dynamic_light @ 0054d420's cap. */
  maxDynamicLights: number;
}

export function degradeLevelDerived(degMul: number): DegradeLevelDerived {
  const p = Math.max(-1, Math.min(1, degMul));
  if (p >= 0) {
    return {
      objectSortDistance: 25 + (50 - 25) * p,
      particleSortDistance: 16 + (25 - 16) * p,
      maxStaticLights: Math.trunc(40 + 20 * p),
      maxDynamicLights: Math.trunc(7 + 3 * p),
    };
  }
  return {
    objectSortDistance: 25 + (25 - 8) * p,
    particleSortDistance: 16 + (16 - 8) * p,
    maxStaticLights: Math.trunc(40 + 20 * p),
    maxDynamicLights: Math.trunc(7 + 2 * p),
  };
}

/**
 * The 1999 client's light caps for a degrade level (`Render_SetDegradeLevelInternal` @ 0x43ffd0): static `trunc(20 + 10 p)`, dynamic `trunc(7 + 3 p)` (p >= 0) or
 * `trunc(7 + 2 p)`, p the controller's deg_mul clamped to [-1, 1]. 20 / 7 at 0, 30 / 10 at +1, 10 / 5 at -1. The host's `ac1999LightCaps` is the same rule.
 */
export function ac1999LightCapsOf(degMul: number): { maxStaticLights: number; maxDynamicLights: number } {
  const p = Math.max(-1, Math.min(1, degMul));
  return { maxStaticLights: Math.trunc(20 + 10 * p), maxDynamicLights: Math.trunc(p >= 0 ? 7 + 3 * p : 7 + 2 * p) };
}

/**
 * The static initialisers `$E235 @ 007060c0` / `$E237 @ 007060d0` store
 * IDEAL_OBJECT_SORT_DISTANCE = 25.0 and IDEAL_PARTICLE_SORT_DISTANCE = 16.0
 * (0x7ca948 / 0x7ca954 — the same 25 / 16 the p = 0 formulas produce) into
 * the *_2dsq globals UNSQUARED, and SetDegradeLevelInternal is only ever
 * called from CalcDegLevel's auto path. So a client that never turns
 * Adaptive Degrade on compares the 2-D distance² against 25 and 16 — a
 * 5 m / 4 m switch — and the first adaptive update rewrites them to the
 * squared 25 + 25·p / 16 + 9·p. Modelled as-is (retail behaviour, not a
 * choice of ours). The light caps start at 40 / 7 (.data 0x81ec94/98).
 */
export const STARTUP_OBJECT_DISTANCE_2DSQ = 25.0;
export const STARTUP_PARTICLE_DISTANCE_2DSQ = 16.0;
