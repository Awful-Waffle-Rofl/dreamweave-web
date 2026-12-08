import * as THREE from 'three';
import { isOffscreenSuppressed } from '../dreamweave/perf/offscreenObjects.js';
import { lodFastOn, lodFastStats } from '../dreamweave/perf/lodFast.js';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import { Surface, SurfaceType } from '@ac/dat-parser/file-types/Surface.js';
import { GfxObjDegradeInfo, type GfxObjLOD } from '@ac/dat-parser/file-types/GfxObjDegradeInfo.js';
import { LruMap } from '../utils/LruMap.js';
import { inheritPartState } from './PartMaterialState.js';
import { datMissEpoch, noDatMissSince, onDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';

/**
 * CORE.17.h.g.c.c — retail's per-part LOD ("degrade") system.
 *
 * Every CPhysicsPart in the retail client draws `gfxobj[deg_level]`, an
 * array of GfxObjs built by CPhysicsPart::LoadGfxObjArray @ 0050dcf0 from
 * the part GfxObj's DIDDegrade (0x11 GfxObjDegradeInfo): one GfxObj per
 * level, INVALID_DID (0) meaning "draw nothing". The level is chosen by
 * GfxObjDegradeInfo::get_degrade @ 0051e4b0 from the viewer distance
 * (CPhysicsPart::UpdateViewerDistance @ 0050e030: |viewer − (part pos +
 * scale·sort_center)| / gfxobj_scale.z), Render::s_rDegradeDistance
 * (Config "Degrade Distance"), and a bias — Render::deg_mul when
 * Render::auto_update_deg_mul ("Adaptive Degrade") is on, else
 * Render::s_rUserSuppliedDegradeBias ("Adaptive Degrade Bias"). The
 * player's own parts are never degraded (physobj id == player_iid → level
 * 0, mode 1). A level's degrade_mode re-orients the drawn frame toward the
 * viewer (CPhysicsPart::calc_draw_frame @ 0050dfa0): 2 = Frame::
 * set_vector_heading (full billboard), 3/4/5 = Frame::rotate_around_axis_
 * to_vector around the part's local x/y/z.
 *
 * EoL portal.dat census (tools scratch, 2026-09-12): 4,131 DegradeInfos
 * referenced by 4,131 GfxObjs and 3,802 of 5,935 Setups; every chain ends
 * in an INVALID level (the object vanishes past its last real level); every
 * LOD GfxObj lists the identical surface array as its level 0 (retail draws
 * every level through the level-0 surfaces — CPhysicsPart::SetGfxObjArray
 * @ 0050e2e0 keeps `surfaces = gfxobj[0]->m_rgSurfaces`); modes 1: 13,501,
 * 2: 259, 4: 11, 5: 573 entries.
 *
 * See docs/retail-client-symbols.md (CORE.17.h.g.c.c) for the decomp
 * anchors, including the Render::CalcDegLevel @ 0054caf0 controller and the
 * min/ideal/max framerate constants recovered from acclient.exe.
 */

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

const _cell = new THREE.Vector3();

/** The centre of the land cell containing three.js world (x, z) → out.x / out.z; out.y = 0. */
export function landCellCenter(x: number, z: number, out: THREE.Vector3 = new THREE.Vector3()): THREE.Vector3 {
  return out.set(
    (Math.floor(x / LAND_CELL_SIZE) + 0.5) * LAND_CELL_SIZE,
    0,
    (Math.floor(z / LAND_CELL_SIZE) + 0.5) * LAND_CELL_SIZE,
  );
}

/**
 * CLandCell::GetViewerDistance for the cell containing `pos`: the 2-D
 * (horizontal) distance from the viewer to that cell's centre; returns it
 * and leaves the centre (at the viewer's height, i.e. the pitch-free
 * heading source) in `outCenter`.
 */
export function landCellViewerDistance(pos: THREE.Vector3, viewer: THREE.Vector3, outCenter: THREE.Vector3 = _cell): number {
  landCellCenter(pos.x, pos.z, outCenter);
  outCenter.y = viewer.y;
  const dx = outCenter.x - viewer.x, dz = outCenter.z - viewer.z;
  return Math.sqrt(dx * dx + dz * dz);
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

/**
 * Render::CalcDegLevel @ 0054caf0 — the "Adaptive Degrade" controller.
 *
 * Runs every frame. Five fuzzy membership weights over the measured frame
 * rate (SceneTool::m_FramesPerSecond) around Render::min_framerate = 8,
 * ideal_framerate = 10, max_framerate = 20 (the .data initialisers at
 * 0x0081ec60 / 0x0081ec64 / 0x0081ec5c, read from acclient.exe) push
 * deg_mul by a weighted step (−0.15 · very-low, −0.02 · low, 0 · ideal,
 * +0.01 · high, +0.10 · very-high), clamped to [−1, 1]. A 30-entry history
 * (degmulhist) gives hysteresis: a candidate within 0.01 of any recent
 * value is dropped. When auto mode is off the history just tracks the
 * current deg_mul.
 *
 * Every accepted candidate goes through Render::SetDegradeLevelInternal @
 * 0054c3c0, which also derives max static / dynamic light counts and the
 * object / particle sort-distance cut-offs (`degradeLevelDerived`); those
 * live here as `derived` / `objectDistance2dSq` / `particleDistance2dSq`.
 */
export class DegMulController {
  static readonly MIN_FRAMERATE = 8;
  static readonly IDEAL_FRAMERATE = 10;
  static readonly MAX_FRAMERATE = 20;
  static readonly HISTORY = 30;
  static readonly HYSTERESIS = 0.01;

  private history = new Float32Array(DegMulController.HISTORY);
  private _degMul = 0;
  private _derived: DegradeLevelDerived = degradeLevelDerived(0);
  private _objectDistance2dSq = STARTUP_OBJECT_DISTANCE_2DSQ;
  private _particleDistance2dSq = STARTUP_PARTICLE_DISTANCE_2DSQ;

  /**
   * VISUAL.town-scenery-gaps — harness-only: the deg_mul the controller holds
   * instead of following the frame rate (null = retail CalcDegLevel). A
   * SwiftShader capture runs at ~2 fps, where the faithful controller sinks
   * to −1 (every distant object at its lowest level) and the frame depends
   * on the moment it was taken; pinned to 1 it shows what a real GPU settles
   * to. Set only by main.ts's debug-gated harnessDegMulPin.
   */
  private _pinned: number | null = null;
  private _pinApplied = false;

  /** Render::deg_mul — the bias used while Adaptive Degrade is on. */
  get degMul(): number { return this._degMul; }

  get pinned(): number | null { return this._pinned; }

  /** Hold deg_mul at `value` while Adaptive Degrade is on (null releases it). */
  pin(value: number | null): void {
    this._pinned = value === null ? null : Math.max(-1, Math.min(1, value));
    this._pinApplied = false;
  }

  /** The light caps + sort distances SetDegradeLevelInternal last derived
   *  (the startup values until the first adaptive update). */
  get derived(): Readonly<DegradeLevelDerived> { return this._derived; }

  /** Render::object_distance_2dsq — compared against the 2-D viewer distance². */
  get objectDistance2dSq(): number { return this._objectDistance2dSq; }

  /** Render::particle_distance_2dsq. */
  get particleDistance2dSq(): number { return this._particleDistance2dSq; }

  /** Render::SetDegradeLevelInternal(v): store deg_mul and re-derive the caps / cut-offs. */
  set(value: number): void {
    // deg_mul is a float (.bss 0x86630c): stored at float32 precision, so the
    // +0.1 climb lands on 1.0000001 and clamps to exactly 1, as retail's does
    // (in doubles ten steps stop at 0.9999999999999999 and the 1.0 candidate
    // is then within the hysteresis of it — max_static_lights 59, not 60).
    this._degMul = Math.fround(Math.max(-1, Math.min(1, value)));
    this._derived = degradeLevelDerived(this._degMul);
    this._objectDistance2dSq = this._derived.objectSortDistance * this._derived.objectSortDistance;
    this._particleDistance2dSq = this._derived.particleSortDistance * this._derived.particleSortDistance;
  }

  /** One CalcDegLevel pass; returns the (possibly updated) deg_mul. */
  tick(framesPerSecond: number, autoUpdate: boolean): number {
    const h = this.history;
    h.copyWithin(0, 1);
    if (!autoUpdate) { h[h.length - 1] = this._degMul; return this._degMul; }
    if (this._pinned !== null) {
      if (!this._pinApplied) { this.set(this._pinned); this._pinApplied = true; }
      h[h.length - 1] = this._degMul;
      return this._degMul;
    }

    const min = DegMulController.MIN_FRAMERATE;
    const ideal = DegMulController.IDEAL_FRAMERATE;
    const max = DegMulController.MAX_FRAMERATE;
    const fps = framesPerSecond;
    const lo = min * 0.75;
    const a = min * 0.25 + ideal * 0.75;
    const b = min * 0.5 + ideal * 0.5;
    const c = max * 0.5 + ideal * 0.5;
    const e = max * 0.25 + ideal * 0.75;
    const hi = max * 1.25;
    const clamp0 = (x: number) => (x < 0 ? 0 : x);
    const wVeryLow = fps < lo ? 1 : clamp0(1 - Math.abs(fps - lo) / (b - lo));
    const f2 = fps + fps;
    const wLow = clamp0(1 - Math.abs(f2 - (a + min)) / (a - min));
    const wIdeal = clamp0(1 - Math.abs(f2 - (c + b)) / (c - b));
    const wHigh = clamp0(1 - Math.abs(f2 - (max + e)) / (max - e));
    const wVeryHigh = fps > hi ? 1 : clamp0(1 - Math.abs(fps - hi) / (hi - c));
    const sum = wVeryHigh + wHigh + wIdeal + wLow + wVeryLow;
    if (sum > 0) {
      let next = Math.fround(Math.fround((0.1 * wVeryHigh + 0.01 * wHigh + 0 * wIdeal + (-0.15 * wVeryLow - 0.02 * wLow)) / sum) + this._degMul);
      if (next > 1) next = 1; else if (next < -1) next = -1;
      let recent = false;
      for (let i = 0; i < h.length; i++) {
        if (Math.abs(h[i] - next) < DegMulController.HYSTERESIS) { recent = true; break; }
      }
      if (!recent) this.set(next);
    }
    h[h.length - 1] = this._degMul;
    return this._degMul;
  }
}

/** Per-GfxObj degrade chain: the DAT levels and their GfxObj IDs (0 = INVALID). */
export interface DegradeChain {
  /** The 0x11 file id (= the owning GfxObj's DIDDegrade). */
  infoId: number;
  degrades: GfxObjLOD[];
  /** degrades[i].gfxObjId, INVALID_DID for "draw nothing". */
  levelIds: number[];
  /** Level-0 GfxObj sort center in three.js part-local space (AC x,z,y → x,y,z). */
  sortCenter: THREE.Vector3;
}

/** Structural slice of a portal DAT this module needs (keeps tests DAT-free). */
export interface DegradeDatSource {
  getFileData(fileId: number): ArrayBuffer | null;
}

/** Whether the level's degrade_mode re-orients the part toward the viewer. */
export function isBillboardMode(mode: number): boolean {
  return mode === DegradeMode.Billboard || mode === DegradeMode.AroundX
    || mode === DegradeMode.AroundY || mode === DegradeMode.AroundZ;
}

const _a = new THREE.Vector3();
const _d = new THREE.Vector3();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _m = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);
// AC local axis (x, y, z) → three.js local axis column (x, z, y); the third
// column follows the right-handed cyclic order axis → target → third that
// Frame::rotate_around_axis_to_vector's `local_c = {2, 0, 1}` table encodes
// (AC: x→z→y, y→x→z, z→y→x) after the Y/Z swap.
const AXIS_SLOTS: Record<number, [number, number, number]> = {
  [DegradeMode.AroundX]: [0, 1, 2], // AC x = three X; target AC z = three Y; third = Z
  [DegradeMode.AroundY]: [2, 0, 1], // AC y = three Z; target AC x = three X; third = Y
  [DegradeMode.AroundZ]: [1, 2, 0], // AC z = three Y; target AC y = three Z; third = X
};

/**
 * CPhysicsPart::calc_draw_frame @ 0050dfa0 in three.js space: given the
 * part's world rotation, its world position and the viewer position, return
 * the world rotation the level is drawn with. Mode 1 (or a degenerate
 * viewer direction) returns the input rotation unchanged.
 *
 * `viewer_heading` is the direction FROM the viewer TO the part:
 * CPhysicsPart::UpdateViewerDistance @ 0050e030 takes it from
 * `Position::get_offset(&Render::viewer_pos, …, &this->pos, sort_center)`
 * @ 0050d920, which returns (part point + block offset) − viewer origin
 * (and CPhysicsObj::UpdateViewerDistance @ 00510b30 the same for the
 * object origin). So the drawn frame's heading axis points AWAY from the
 * viewer and the viewer sees the GfxObj from its −Y side — the side the
 * DAT's quads are textured for (e.g. the particle quad 0x010016C8: u grows
 * with +x, v with −z, unmirrored only when seen from −y).
 * (VISUAL.particles-oriented-quads: this used to point the axis AT the
 * viewer — a 180° yaw that mirrored every billboard's texture.)
 *
 * - Billboard (2): Frame::set_vector_heading — AC local +Y (three local +Z)
 *   along the viewer heading, pitch included, roll 0 (euler_set_rotate(
 *   pitch, 0, yaw)): the quad's local X stays horizontal.
 * - AroundX/Y/Z (3/4/5): the heading projected onto the plane ⊥ the chosen
 *   local axis becomes the next local axis; the axis itself is kept, the
 *   third is their cross product. A viewer straight along the axis
 *   (normalize_check_small) leaves the frame alone.
 */
export function billboardRotation(
  mode: number,
  worldRotation: THREE.Quaternion,
  worldPosition: THREE.Vector3,
  viewerPosition: THREE.Vector3,
  out: THREE.Quaternion = new THREE.Quaternion(),
): THREE.Quaternion {
  _d.subVectors(worldPosition, viewerPosition);
  if (_d.lengthSq() < 1e-12) return out.copy(worldRotation);
  _d.normalize();
  if (mode === DegradeMode.Billboard) {
    _x.crossVectors(UP, _d);
    if (_x.lengthSq() < 1e-12) return out.copy(worldRotation);
    _x.normalize();
    _y.crossVectors(_d, _x);
    _m.makeBasis(_x, _y, _d);
    return out.setFromRotationMatrix(_m);
  }
  const slots = AXIS_SLOTS[mode];
  if (!slots) return out.copy(worldRotation);
  const [axisSlot, targetSlot, thirdSlot] = slots;
  _a.set(axisSlot === 0 ? 1 : 0, axisSlot === 1 ? 1 : 0, axisSlot === 2 ? 1 : 0).applyQuaternion(worldRotation);
  const dot = _a.dot(_d);
  _x.copy(_d).addScaledVector(_a, -dot);
  if (_x.lengthSq() < 1e-10) return out.copy(worldRotation);
  _x.normalize();
  _y.crossVectors(_a, _x);
  const cols: THREE.Vector3[] = [];
  cols[axisSlot] = _a; cols[targetSlot] = _x; cols[thirdSlot] = _y;
  _m.makeBasis(cols[0], cols[1], cols[2]);
  return out.setFromRotationMatrix(_m);
}

interface PartEntry {
  part: THREE.Object3D;
  /** The CPhysicsObj the part belongs to (its origin drives the far-branch
   *  distance); null = resolve as the part's parent at update time. */
  object: THREE.Object3D | null;
  chain: DegradeChain;
  build: (gfxObjId: number, level: number) => THREE.Object3D | null;
  /** Level → holder group (undefined = not built yet, null = INVALID / failed). */
  holders: (THREE.Object3D | null | undefined)[];
  /** Level-0 meshes as created (direct children of the part) — the GfxObj
   *  the part was built from. Drawn at level 0 only when `level0IsBase`. */
  base: THREE.Object3D[];
  /** CORE.17.h.g.c.c.c — degrades[0].gfxobj_id == the part's own GfxObj.
   *  LoadGfxObjArray loads degrades[i].gfxobj_id for EVERY level, so when
   *  the chain names another GfxObj (229 EoL chains) or INVALID at level 0,
   *  the base meshes are never drawn. */
  level0IsBase: boolean;
  level: number;
}

/** Which position the viewer distance / heading was measured from. */
type DistanceSource = 'part' | 'object' | 'cell';

/**
 * Lead 4 (dreamweave/perf/lodFast.ts): in the per-part distance branch, an object's range is narrowed at each end by its parts'
 * reach (the largest sort-centre distance from the origin seen at any evaluation, kept as a running maximum) times
 * (1 + LOD_FAST_REACH_FRACTION) plus LOD_FAST_REACH_M: room for a limb to swing further out than any pose evaluated so far.
 */
export const LOD_FAST_REACH_FRACTION = 1.0;
export const LOD_FAST_REACH_M = 2.0;
/**
 * The sampled reach is not a bound: a pose the group was never evaluated in (an attack lunge, a death fall, a run) can reach
 * further while the viewer and the object stand still, so the range is never re-tested. Every LOD_FAST_REACH_RESAMPLE frames
 * (staggered across groups by a per-group id fixed at creation, so a rebuild never moves a group's turn) a skipped per-part
 * group measures its parts' reach again, and is evaluated (its slack rebuilt) the frame the reach has grown past the one its
 * range was built with. The slack's margin (the fraction and the metres) covers the frames in between.
 *
 * The bound, exactly: the grouped path gives the per-part path's levels on every frame, except that a pose excursion beyond the
 * slack, with a stationary viewer, can leave one part on its previous detail level for at most LOD_FAST_REACH_RESAMPLE - 1
 * frames, and an excursion shorter than that may never be sampled (it begins and ends between two of the group's resamples).
 */
export const LOD_FAST_REACH_RESAMPLE = 15;

/** One object's parts for the grouped path (DegradeLod.updateGrouped). */
interface LodGroup {
  key: THREE.Object3D | null;
  entries: PartEntry[];
  valid: boolean;
  epoch: number;
  bits: number;
  /** The distance branch at the last evaluation; null = every part excluded. */
  from: DistanceSource | null;
  landCell: boolean;
  /** The object's metric (cell distance, else origin distance) may move inside [lo, hi) with no part changing level. */
  lo: number;
  hi: number;
  scale: number;
  object: THREE.Object3D | null;
  /** Running maximum of the parts' sort-centre distance from the origin (world units at `scale`), over every evaluation and resample. */
  reach: number;
  /** Every entry draws from the same object (`object ?? key`): only such a group can ever be skipped (decided at rebuild). */
  solo: boolean;
  /** rebuildGroups' scratch: this rebuild's entries, swapped with `entries` (no allocation per rebuild); empty between rebuilds. */
  next: PartEntry[];
  /** Fixed at creation, from a counter that only rises: the reach resample's stagger (never the group's array index, which a rebuild moves). */
  id: number;
}

/** selectDegradeLevel's threshold for one level at `bias` (levelRange's, hoisted: no closure per call). */
function levelThreshold(l: GfxObjLOD, bias: number): number {
  return bias >= 0 ? l.idealDist - (l.idealDist - l.maxDist) * bias : (l.idealDist - l.minDist) * bias + l.idealDist;
}

/** The grouped path's accumulator over one object's parts. */
interface GroupAcc { eligible: boolean; from: DistanceSource | null; landCell: boolean | null; lo: number; hi: number; reach: number }
const _acc: GroupAcc = { eligible: true, from: null, landCell: null, lo: -Infinity, hi: Infinity, reach: 0 };
const _range: [number, number] = [0, 0];

/**
 * The distances (selectDegradeLevel's `distance`, before the scale division) over which `level` is the level it picks:
 * [lo, hi) into `out`. Level L is picked when d = max(0, |distance| - degradeDistance) is at or above every earlier
 * level's threshold and below its own (the last level also takes everything past the end). Force level / disabled pick a
 * level whatever the distance.
 */
export function levelRange(
  degrades: readonly GfxObjLOD[], level: number, degradeDistance: number, bias: number, forceLevel: number, disabled: boolean,
  out: [number, number],
): [number, number] {
  const n = degrades.length;
  if (n === 0 || disabled || forceLevel !== -1) { out[0] = -Infinity; out[1] = Infinity; return out; }
  let below = -Infinity; // d must be >= every earlier threshold
  for (let i = 0; i < level && i < n; i++) below = Math.max(below, levelThreshold(degrades[i], bias));
  const above = level >= n - 1 ? Infinity : levelThreshold(degrades[level], bias);
  // d = max(0, dist - dd): d >= below holds for every dist when below <= 0; d < above never holds when above <= 0.
  out[0] = below <= 0 ? -Infinity : below + degradeDistance;
  out[1] = above === Infinity ? Infinity : above <= 0 ? -Infinity : above + degradeDistance;
  return out;
}

const _cc = new THREE.Vector3();
const _wp = new THREE.Vector3();
const _wq = new THREE.Quaternion();
const _ws = new THREE.Vector3();
const _bq = new THREE.Quaternion();
const _inv = new THREE.Quaternion();
const _op = new THREE.Vector3();
/** updateParts ancestor-walk bits (per-parent memo). */
const ANC_IN_SCENE = 1;
const ANC_EXCLUDED = 2;
const ANC_LAND_CELL = 4;
/** An ancestor carrying DegradeLod.DRAW_GATE_KEY is hidden: nothing draws these parts this frame. */
const ANC_GATED_HIDDEN = 8;

/**
 * PERF.integrated-gpu-cpu-bound — the `scale.y` Matrix4.decompose would give
 * (three.js y = AC z, so gfxobj_scale.z), without the rest of decompose.
 * updateParts used to decompose every registered part's world matrix every
 * frame only to read this: decompose also normalises a matrix copy and runs
 * Quaternion.setFromRotationMatrix. Same arithmetic as three r186
 * Matrix4.decompose (determinantAffine 0 → scale 1; sy = |column 1|, never
 * sign-flipped), so the value is bit-identical.
 */
export function partScaleZ(m: THREE.Matrix4): number {
  if (m.determinantAffine() === 0) return 1;
  const te = m.elements;
  const x = te[4], y = te[5], z = te[6];
  return Math.sqrt(x * x + y * y + z * z);
}

/**
 * CPhysicsObj::UpdateViewerDistance @ 00510b30: with the viewer's 2-D
 * (horizontal — three.js x/z) distance² to the OBJECT origin below
 * Render::object_distance_2dsq every part measures its own sort-center
 * distance (CPhysicsPart::UpdateViewerDistance @ 0050e030); at or beyond
 * it every part takes the object-origin distance and heading
 * (CPartArray::UpdateViewerDistance(dist, dir) @ 00518290 →
 * CPhysicsPart::UpdateViewerDistance(this, dist, dir) @ 0050e1a0).
 */
export function usesObjectDistance(objectPos: THREE.Vector3, viewerPos: THREE.Vector3, objectDistance2dSq: number): boolean {
  const dx = objectPos.x - viewerPos.x;
  const dz = objectPos.z - viewerPos.z;
  return dx * dx + dz * dz >= objectDistance2dSq;
}

/**
 * One object's viewer distances for one updateParts call. Each is worked out the first time a part needs it
 * (an indoor object never needs the cell distance, a near object never needs the object one) and shared by the
 * object's other parts.
 */
class ObjectDistance {
  readonly position = new THREE.Vector3();
  /** usesObjectDistance(position): the object's 2-D distance is at or beyond Render::object_distance_2dsq. */
  farObject = false;
  /** CLandCell::GetViewerDistance of the cell holding the object; -1 until asked for. */
  cell = -1;
  /** Distance from the viewer to the object origin; -1 until asked for. */
  object = -1;

  cellDistance(viewer: THREE.Vector3): number {
    if (this.cell < 0) this.cell = landCellViewerDistance(this.position, viewer, _cc);
    return this.cell;
  }

  objectDistance(viewer: THREE.Vector3): number {
    if (this.object < 0) this.object = this.position.distanceTo(viewer);
    return this.object;
  }
}

/**
 * The degrade system: loads chains, owns the preferences + controller, and
 * drives the per-object `part_N` groups SetupModelRenderer registers.
 * (Instanced scenery/statics/buildings run the same selection inside
 * SceneryInstancePool.updateLod, sharing `prefs`/`bias`/`chainFor`.)
 */
export class DegradeLod {
  /** Mark an object (e.g. the player's own model) so its parts never degrade. */
  static readonly NO_DEGRADE_KEY = 'acNoDegrade';
  /** Mark an object as living in a LAND cell (outdoors): beyond
   *  MAX_CELL_2D_DEGRADE_DISTANCE its parts measure the cell centre's 2-D
   *  viewer distance (RenderDeviceD3D::UpdateObjCell). Unset = an env-cell
   *  object, always the per-object distance. */
  static readonly LAND_CELL_KEY = 'acLandCell';
  /**
   * Marks an object whose `visible` is decided ONLY by a pass that runs before updateParts in the frame
   * (ServerObjectManager.applyVisibility: Hidden / NoDraw bits, a culled cell, a lost cell). updateParts leaves
   * the parts under such a root alone while it is hidden. An object the retail client does not draw is not
   * updated: RenderDeviceD3D::UpdateObjCell @ 005a0690 runs only for the cells RenderDeviceD3D::DrawBlock
   * @ 005a17c0 draws, so a hidden object keeps its last degrade level and costs no viewer-distance work, and
   * it is brought up to date the frame its cell is drawn again, before it draws.
   *
   * Only the marked roots qualify, because a root whose visibility can flip AFTER updateParts (updateIndoorView
   * shows the surface cell meshes that carry a cell's static objects, once updateParts has run) would draw its
   * stale level for one frame.
   */
  static readonly DRAW_GATE_KEY = 'acDrawGate';

  readonly controller = new DegMulController();
  private _prefs: DegradePrefs = { ...RETAIL_DEGRADE_PREFS };
  /** Render::force_level (−1 = off) — debug aid mirrored from retail. */
  forceLevel = -1;
  /** SmartBox::DisableDegrades / degrades_disabled. */
  disabled = false;

  private chains = new LruMap<number, DegradeChain | null>(4096);
  private neverDrawnMemo = new LruMap<number, boolean>(4096);
  private parts = new Set<PartEntry>();
  private fpsEma = 0;

  constructor(private readonly portal: DegradeDatSource | null) {}

  get prefs(): Readonly<DegradePrefs> { return this._prefs; }

  /** Update any subset of the preferences; returns whether one changed. */
  setPrefs(p: Partial<Record<keyof DegradePrefs, unknown>>): boolean {
    let changed = false;
    if (typeof p.degradeDistance === 'number' && isFinite(p.degradeDistance)) {
      const v = Math.max(0, Math.min(100, p.degradeDistance));
      if (v !== this._prefs.degradeDistance) { this._prefs.degradeDistance = v; changed = true; }
    }
    if (typeof p.adaptiveDegradeBias === 'number' && isFinite(p.adaptiveDegradeBias)) {
      const v = Math.max(-1, Math.min(1, p.adaptiveDegradeBias));
      if (v !== this._prefs.adaptiveDegradeBias) { this._prefs.adaptiveDegradeBias = v; changed = true; }
    }
    if (typeof p.adaptiveDegrade === 'boolean' && p.adaptiveDegrade !== this._prefs.adaptiveDegrade) {
      this._prefs.adaptiveDegrade = p.adaptiveDegrade; changed = true;
    }
    return changed;
  }

  /** The bias get_degrade sees: deg_mul under Adaptive Degrade, else the slider. */
  get bias(): number {
    return this._prefs.adaptiveDegrade ? this.controller.degMul : this._prefs.adaptiveDegradeBias;
  }

  /** Per-frame: feed the controller the smoothed frame rate. */
  tick(dt: number): void {
    if (dt > 0 && isFinite(dt)) {
      const fps = 1 / dt;
      this.fpsEma = this.fpsEma === 0 ? fps : this.fpsEma + (fps - this.fpsEma) * Math.min(1, dt * 2);
    }
    this.controller.tick(this.fpsEma, this._prefs.adaptiveDegrade);
  }

  /** Smoothed frame rate the controller last saw. */
  get framesPerSecond(): number { return this.fpsEma; }

  /**
   * Whether get_degrade shifts the distance by the Degrade Distance preference (the era's
   * EraWorldRules.degradeDistanceShift). End of retail: GfxObjDegradeInfo::get_degrade @ 0051e4b0
   * compares |dist| − Render::s_rDegradeDistance. 1999: get_degrade @ 0x0044b6d0 (client.exe)
   * compares |dist| itself (`fld; fabs` straight into the loop) and the exe has no Degrade
   * Distance option.
   */
  degradeDistanceShift = true;

  /** The distance get_degrade subtracts: the preference, or 0 where the era has no shift. */
  get effectiveDegradeDistance(): number {
    return this.degradeDistanceShift ? this._prefs.degradeDistance : 0;
  }

  /** Select a level for one part at `distance` (already divided by scale z). */
  levelFor(chain: DegradeChain, distance: number): number {
    return selectDegradeLevel(chain.degrades, distance, this.effectiveDegradeDistance, this.bias, this.forceLevel, this.disabled);
  }

  /** Render::object_distance_2dsq as the controller currently holds it. */
  get objectDistance2dSq(): number { return this.controller.objectDistance2dSq; }

  /**
   * CPhysicsPart::LoadGfxObjArray: the chain for a part GfxObj, or null when
   * it carries no DIDDegrade / the 0x11 file is missing. Cached per GfxObj.
   */
  chainFor(gfxObjId: number): DegradeChain | null {
    const cached = this.chains.get(gfxObjId);
    if (cached !== undefined) return cached;
    const missEpoch = datMissEpoch();
    let chain: DegradeChain | null = null;
    if (this.portal) {
      try {
        const data = this.portal.getFileData(gfxObjId);
        if (data) {
          const gfx = new GfxObj(new DatReader(data));
          if (gfx.didDegrade) {
            const info = this.portal.getFileData(gfx.didDegrade);
            if (info) {
              const parsed = GfxObjDegradeInfo.read(new DatReader(info));
              if (parsed.degrades.length > 0) {
                chain = {
                  infoId: gfx.didDegrade,
                  degrades: parsed.degrades,
                  levelIds: parsed.degrades.map(l => (l.gfxObjId === 0xffffffff ? INVALID_DID : l.gfxObjId)),
                  sortCenter: new THREE.Vector3(gfx.sortCenter.x, gfx.sortCenter.z, gfx.sortCenter.y),
                };
              }
            }
          }
        }
      } catch {
        chain = null;
      }
    }
    // RELEASE.streaming-regression-gate — a GfxObj / DegradeInfo that missed: retried next time.
    if (noDatMissSince(missEpoch)) this.chains.set(gfxObjId, chain);
    return chain;
  }

  /**
   * Whether a part built from `gfxObjId` can never draw at any distance (chainNeverDraws on its chain). False for a
   * GfxObj with no chain or one whose files have not streamed in yet, so a part is only judged on a chain that was read.
   */
  neverDrawn(gfxObjId: number): boolean {
    const known = this.neverDrawnMemo.get(gfxObjId);
    if (known !== undefined) return known;
    const missEpoch = datMissEpoch();
    const chain = this.chainFor(gfxObjId);
    let never = false;
    if (chain && this.portal && chainNeverDraws(chain.degrades)) {
      never = chain.levelIds.every((id) => id === INVALID_DID || this.drawsNothing(id));
    }
    // RELEASE.streaming-regression-gate: a GfxObj / Surface that missed is judged again next time.
    if (noDatMissSince(missEpoch)) this.neverDrawnMemo.set(gfxObjId, never);
    return never;
  }

  /**
   * Whether a GfxObj draws nothing wherever it is shown: every surface it lists is Translucent (0x10) at translucency 1,
   * so the material's opacity is 1 - 1 = 0 (MaterialFactory.surfaceMaterialState, no depth write). A GfxObj with no
   * surface, or a file that is missing, is not judged invisible.
   */
  private drawsNothing(gfxObjId: number): boolean {
    const data = this.portal?.getFileData(gfxObjId);
    if (!data) return false;
    try {
      const gfx = new GfxObj(new DatReader(data));
      if (gfx.surfaces.length === 0) return false;
      for (const sid of gfx.surfaces) {
        const sd = this.portal!.getFileData(sid);
        if (!sd) return false;
        const surface = Surface.read(new DatReader(sd));
        if ((surface.type & SurfaceType.Translucent) === 0 || surface.translucency < 1) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Test/debug: seed `neverDrawn`'s answer for a GfxObj without a DAT. */
  setNeverDrawn(gfxObjId: number, never: boolean | null): void {
    if (never === null) this.neverDrawnMemo.delete(gfxObjId); else this.neverDrawnMemo.set(gfxObjId, never);
  }

  /** Test/debug: seed a chain without a DAT. */
  setChain(gfxObjId: number, chain: DegradeChain | null): void {
    this.neverDrawnMemo.delete(gfxObjId);
    this.chains.set(gfxObjId, chain);
  }

  /**
   * Register a `part_N` group (its level-0 meshes are its current children).
   * `build(levelGfxObjId)` creates that level's meshes with the same
   * overrides/palette as the base — the level GfxObj lists the identical
   * surfaces, so the materials match retail's shared surface array.
   */
  attachPart(
    part: THREE.Object3D,
    gfxObjId: number,
    build: (gfxObjId: number, level: number) => THREE.Object3D | null,
    object: THREE.Object3D | null = null,
  ): boolean {
    const chain = this.chainFor(gfxObjId);
    if (!chain) return false;
    const entry: PartEntry = {
      part, object, chain, build,
      holders: [],
      base: [...part.children],
      level0IsBase: chain.levelIds[0] === gfxObjId,
      level: 0,
    };
    part.userData.acDegrade = { infoId: chain.infoId, levels: chain.levelIds.length, level: 0 };
    this.parts.add(entry);
    this.partsVersion++;
    if (!entry.level0IsBase) {
      // The part draws gfxobj[0] = degrades[0].gfxobj_id from its first
      // frame: swap the base meshes for that GfxObj now (INVALID → nothing).
      for (const m of entry.base) m.visible = false;
      const h0 = this.holderFor(entry, 0);
      if (h0) h0.visible = true;
    }
    return true;
  }

  /** Parts whose current level's GfxObj missed (streamed DATs) — rebuilt on arrival. */
  private readonly unresolved = new Set<PartEntry>();
  private retryUnresolved = false;
  private stopArrival: (() => void) | null = null;

  /** updateParts' per-call ancestor memo (parent → ANC_* bits). */
  private readonly ancestorMemo = new Map<THREE.Object3D, number>();

  /**
   * What the last updateParts did, for the operation-count tests and the debug census: parts whose level was
   * evaluated, parts left alone under a hidden root, and objects whose shared distances were worked out
   * (once per object, however many parts it has).
   */
  readonly lastUpdate = { evaluated: 0, skippedHidden: 0, objects: 0, fastSkipped: 0, groupsEvaluated: 0, paramChanges: 0 };

  /** updateParts' per-call object-level distances (object -> index into objectRecs). */
  private readonly objectIndex = new Map<THREE.Object3D, number>();
  private readonly objectRecs: ObjectDistance[] = [];

  /** Registered part count (pruned lazily as objects leave the scene). */
  get partCount(): number { return this.parts.size; }

  /**
   * Per-frame: CPhysicsPart::UpdateViewerDistance for every registered part.
   *
   * `worldScene` — the scene `viewerPos` belongs to. A part in another
   * scene (the chargen appearance / summary views, the barber, the examine
   * portrait, portal space: CreatureMode viewports with their own camera a
   * few metres away) is drawn at level 0, never degraded by the WORLD
   * camera's distance. BUG.chargen-preview-after-sweep: after a world
   * session the camera stayed where the player had been, hundreds of metres
   * from those views' origin, so every body part with a DIDDegrade went to
   * its last (INVALID) level and the next chargen showed only the head.
   * Without `worldScene` every scene counts (the old behaviour).
   */
  updateParts(viewerPos: THREE.Vector3, worldScene?: THREE.Object3D | null): void {
    // REND.per-frame-allocations — the ancestor walk below is memoized per
    // PARENT for this call only: a setup's parts share one parent, so the
    // chain is walked once per object instead of once per part. Rebuilt
    // every call, so reparenting / scene.remove / flag changes between
    // frames are always seen.
    const memo = this.ancestorMemo;
    memo.clear();
    this.objectIndex.clear();
    const stats = this.lastUpdate;
    stats.evaluated = 0; stats.skippedHidden = 0; stats.objects = 0; stats.fastSkipped = 0; stats.groupsEvaluated = 0;
    if (this.retryUnresolved) {
      this.retryUnresolved = false;
      this.partsVersion++;
      const retry = [...this.unresolved];
      this.unresolved.clear();
      for (const entry of retry) {
        if (!this.parts.has(entry)) continue;
        const h = this.holderFor(entry, entry.level);
        if (h) h.visible = true;
      }
    }
    if (lodFastOn()) {
      this.updateGrouped(viewerPos, worldScene ?? null);
      lodFastStats.skipped += stats.fastSkipped;
      lodFastStats.evaluated += stats.evaluated;
      return;
    }
    for (const entry of this.parts) {
      const part = entry.part;
      // Prune parts whose object left the scene; honour the no-degrade mark
      // (the player's own model) anywhere up the chain (the part itself
      // excluded, as before — only its LAND_CELL_KEY is read).
      const bits = part.parent ? this.ancestorBits(part.parent, worldScene ?? null) : 0;
      // Detached (scene.remove / disposed): retire the entry — an object that
      // is re-added gets rebuilt through SetupModelRenderer and re-registers.
      // (A parentless part is its own root, never a Scene.)
      if ((bits & ANC_IN_SCENE) === 0) { this.parts.delete(entry); this.unresolved.delete(entry); this.partsVersion++; continue; }
      // An object the retail client does not draw is not updated (see DRAW_GATE_KEY): the part keeps its level.
      if ((bits & ANC_GATED_HIDDEN) !== 0 && (bits & ANC_EXCLUDED) === 0) { stats.skippedHidden++; continue; }
      this.evaluateEntry(entry, bits, viewerPos, null);
    }
  }

  /** The ANC_* bits of `parent`'s ancestor chain, memoized per parent for this call. */
  private ancestorBits(parent: THREE.Object3D, worldScene: THREE.Object3D | null): number {
    const known = this.ancestorMemo.get(parent);
    if (known !== undefined) return known;
    let bits = 0;
    let root: THREE.Object3D = parent;
    while (true) {
      if (!root.visible && root.userData[DegradeLod.DRAW_GATE_KEY]) bits |= ANC_GATED_HIDDEN;
      // DreamWeave perf (dreamweave/perf/offscreenObjects.ts): outside the frustum this frame, so not drawn; woken (and so
      // evaluated here) the frame it can be drawn again.
      else if (isOffscreenSuppressed(root)) bits |= ANC_GATED_HIDDEN;
      if (root.userData[DegradeLod.NO_DEGRADE_KEY]) bits |= ANC_EXCLUDED;
      if (root.userData[DegradeLod.LAND_CELL_KEY]) bits |= ANC_LAND_CELL;
      if (!root.parent) break;
      root = root.parent;
    }
    if ((root as THREE.Scene).isScene) {
      bits |= ANC_IN_SCENE;
      // Another scene's viewport: its own camera, so level 0 here.
      if (worldScene && root !== worldScene) bits |= ANC_EXCLUDED;
    }
    this.ancestorMemo.set(parent, bits);
    return bits;
  }

  /**
   * One part's level for this frame (CPhysicsPart::UpdateViewerDistance), applied, and its billboard oriented. With `acc`
   * (the grouped path) the range of its object's distance over which the level it took cannot change is added to it.
   */
  private evaluateEntry(entry: PartEntry, bits: number, viewerPos: THREE.Vector3, acc: GroupAcc | null): void {
    const part = entry.part;
    const excluded = (bits & ANC_EXCLUDED) !== 0;
    const landCell = !!part.userData[DegradeLod.LAND_CELL_KEY] || (bits & ANC_LAND_CELL) !== 0;
    this.lastUpdate.evaluated++;
    let level = 0;
    let from: DistanceSource = 'part';
    let scaleZ = 1;
    let reach = 0;
    if (!excluded) {
      const sy = partScaleZ(part.matrixWorld);
      scaleZ = sy > 1e-6 ? sy : 1;
      // CPhysicsObj::UpdateViewerDistance @ 00510b30 hands every part of an object the same object-level
      // distance, so it is worked out once per object, not once per part.
      const rec = this.objectDistance(entry, viewerPos);
      let dist: number;
      // CORE.17.h.g.c.c.c - RenderDeviceD3D::UpdateObjCell: a land cell
      // beyond MAX_CELL_2D_DEGRADE_DISTANCE hands its own 2-D distance to
      // every object in it.
      if (landCell && rec.cellDistance(viewerPos) > MAX_CELL_2D_DEGRADE_DISTANCE) {
        from = 'cell';
        dist = rec.cell / scaleZ;
      } else if (rec.farObject) {
        from = 'object';
        dist = rec.objectDistance(viewerPos) / scaleZ;
      } else {
        _d.copy(entry.chain.sortCenter).applyMatrix4(part.matrixWorld);
        dist = _d.distanceTo(viewerPos) / scaleZ;
        if (acc) reach = _d.distanceTo(rec.position);
      }
      level = this.levelFor(entry.chain, dist);
    }
    if (level !== entry.level) this.applyLevel(entry, level);
    const mode = entry.chain.degrades[entry.level]?.degradeMode ?? DegradeMode.Normal;
    const billboard = !excluded && isBillboardMode(mode);
    if (billboard) this.orientHolder(entry, viewerPos, from);
    if (acc) {
      if (billboard || this.unresolved.has(entry)) { acc.eligible = false; return; }
      if (excluded) return; // level 0 at any distance
      if (acc.landCell === null) acc.landCell = landCell; else if (acc.landCell !== landCell) acc.eligible = false;
      if (acc.from === null) acc.from = from; else if (acc.from !== from) acc.eligible = false;
      levelRange(entry.chain.degrades, entry.level, this.effectiveDegradeDistance, this.bias, this.forceLevel, this.disabled, _range);
      const lo = _range[0] * scaleZ, hi = _range[1] * scaleZ;
      if (lo > acc.lo) acc.lo = lo;
      if (hi < acc.hi) acc.hi = hi;
      if (reach > acc.reach) acc.reach = reach;
    }
  }

  /**
   * DreamWeave perf (perf-lab lead 4, dreamweave/perf/lodFast.ts): the same levels, worked out per OBJECT. A part's level
   * is a function of its distance (and of the degrade distance, bias, force level, disabled flag and Render::object
   * distance, which are the same for every part). After an object's parts are evaluated, the range of the object's own
   * distance metric over which none of them can change level is kept (each part's level band, scaled by its scale z; in
   * the per-part branch narrowed by the farthest part sort centre from the origin, grown by LOD_FAST_REACH_FRACTION and
   * LOD_FAST_REACH_M for animation). On later frames the object is tested once: the same ancestor bits, scale, distance
   * branch (cell / object / part) and degrade parameters, and its metric inside the range, and its parts are skipped.
   * Anything else (a billboard level, a part waiting for a DAT, mixed land-cell flags) evaluates every frame as before.
   */
  private updateGrouped(viewerPos: THREE.Vector3, worldScene: THREE.Object3D | null): void {
    const stats = this.lastUpdate;
    const epoch = this.paramsEpoch();
    // A range stays true whichever path set the levels meanwhile (a level the per-part path changed is the level the
    // object's metric now selects), so only a change to the registered set rebuilds the groups.
    if (this.groupsVersion !== this.partsVersion) this.rebuildGroups();
    const frame = ++this.groupFrame;
    for (let gi = 0; gi < this.groups.length; gi++) {
      const g = this.groups[gi];
      const entries = g.entries;
      if (entries.length === 0) continue;
      // A part reparented since the groups were built: checked before anything is
      // read off the group's key, since the part's own ancestors now decide its marks, its scene membership and its distance.
      // A part removed from the registry bumps partsVersion, so the groups were rebuilt without it above.
      let moved = false;
      for (let i = 0; i < entries.length; i++) if (entries[i].part.parent !== g.key) { moved = true; break; }
      if (moved) {
        // These parts take the per-part path this once, and the groups are rebuilt next call.
        this.partsVersion++;
        g.valid = false;
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (!this.parts.has(entry)) continue;
          const b = entry.part.parent ? this.ancestorBits(entry.part.parent, worldScene) : 0;
          if ((b & ANC_IN_SCENE) === 0) { this.parts.delete(entry); this.unresolved.delete(entry); continue; }
          if ((b & ANC_GATED_HIDDEN) !== 0 && (b & ANC_EXCLUDED) === 0) { stats.skippedHidden++; continue; }
          this.evaluateEntry(entry, b, viewerPos, null);
        }
        continue;
      }
      const bits = g.key ? this.ancestorBits(g.key, worldScene) : 0;
      if ((bits & ANC_IN_SCENE) === 0) {
        for (let i = 0; i < entries.length; i++) { this.parts.delete(entries[i]); this.unresolved.delete(entries[i]); }
        entries.length = 0;
        this.partsVersion++;
        continue;
      }
      if ((bits & ANC_GATED_HIDDEN) !== 0 && (bits & ANC_EXCLUDED) === 0) { stats.skippedHidden += entries.length; g.valid = false; continue; }
      // Parts of different objects under one parent (fallback statics and buildings under a landblock group) can never share
      // a range: they take the per-part path with no range bookkeeping.
      if (!g.solo) { for (let i = 0; i < entries.length; i++) this.evaluateEntry(entries[i], bits, viewerPos, null); continue; }
      if (g.valid && g.bits === bits && g.epoch === epoch && this.stillInRange(g, viewerPos)) {
        if (g.from !== 'part' || (frame + g.id) % LOD_FAST_REACH_RESAMPLE !== 0 || this.groupReach(g) <= g.reach) { stats.fastSkipped += entries.length; continue; }
        this.reachResamples++;
      }
      stats.groupsEvaluated++;
      const acc = _acc;
      acc.eligible = true; acc.from = null; acc.landCell = null; acc.lo = -Infinity; acc.hi = Infinity; acc.reach = 0;
      for (let i = 0; i < entries.length; i++) this.evaluateEntry(entries[i], bits, viewerPos, acc);
      g.bits = bits;
      g.epoch = epoch;
      g.valid = acc.eligible;
      if (!acc.eligible) continue;
      g.object = entries[0].object ?? g.key;
      if (!g.object) { g.valid = false; continue; }
      g.scale = partScaleZ(g.object.matrixWorld);
      g.landCell = acc.landCell === true;
      g.from = acc.from;
      // In the per-part branch each sort centre is within `slack` of the origin, so its distance is the origin's give or take
      // slack. A hair of room at each edge (relative 1e-6) absorbs float noise in the scale and distance the parts compute.
      if (acc.reach > g.reach) g.reach = acc.reach;
      const slack = acc.from === 'part' ? g.reach * (1 + LOD_FAST_REACH_FRACTION) + LOD_FAST_REACH_M : 0;
      g.lo = acc.lo + slack; g.hi = acc.hi - slack;
      if (Number.isFinite(g.lo)) g.lo += 1e-6 * Math.max(1, Math.abs(g.lo));
      if (Number.isFinite(g.hi)) g.hi -= 1e-6 * Math.max(1, Math.abs(g.hi));
      if (!(g.lo < g.hi)) g.valid = false;
    }
  }

  /** The largest sort-centre distance of a solo group's parts from its object's origin now (the resample of `reach`). */
  private groupReach(g: LodGroup): number {
    const e = g.object!.matrixWorld.elements;
    _op.set(e[12], e[13], e[14]);
    let reach = 0;
    for (let i = 0; i < g.entries.length; i++) {
      const entry = g.entries[i];
      const r = _d.copy(entry.chain.sortCenter).applyMatrix4(entry.part.matrixWorld).distanceTo(_op);
      if (r > reach) reach = r;
    }
    return reach;
  }

  /** The grouped path's per-object test (see updateGrouped). */
  private stillInRange(g: LodGroup, viewerPos: THREE.Vector3): boolean {
    const obj = g.object;
    if (!obj) return false;
    if (g.from === null) return true; // every part excluded: level 0 whatever the distance
    if (Math.abs(partScaleZ(obj.matrixWorld) - g.scale) > 1e-9 * g.scale) return false;
    const e = obj.matrixWorld.elements;
    _op.set(e[12], e[13], e[14]);
    let from: DistanceSource;
    let metric: number;
    const cell = g.landCell ? landCellViewerDistance(_op, viewerPos, _cc) : -1;
    if (g.landCell && cell > MAX_CELL_2D_DEGRADE_DISTANCE) { from = 'cell'; metric = cell; }
    else {
      from = usesObjectDistance(_op, viewerPos, this.objectDistance2dSq) ? 'object' : 'part';
      metric = _op.distanceTo(viewerPos);
    }
    if (from !== g.from) return false;
    return metric >= g.lo && metric < g.hi;
  }

  /** Bumped whenever a degrade parameter every level depends on changes (the grouped path's ranges are then rebuilt). */
  private paramsEpoch(): number {
    const k = this.paramsKey;
    const dd = this.effectiveDegradeDistance, bias = this.bias, force = this.forceLevel, dis = this.disabled ? 1 : 0, od = this.objectDistance2dSq;
    if (k[0] !== dd || k[1] !== bias || k[2] !== force || k[3] !== dis || k[4] !== od) {
      k[0] = dd; k[1] = bias; k[2] = force; k[3] = dis; k[4] = od;
      this.epoch++;
      this.lastUpdate.paramChanges++;
    }
    return this.epoch;
  }

  /**
   * The registered parts by parent (the ancestor memo's key), in registration order. Incremental in effect: a group whose
   * entries are exactly the ones it had (same parts, same order) keeps its range, so a spawn, a death, an equip or a streamed
   * landblock re-evaluates only the groups it touched; a changed group is evaluated next frame and keeps its reach.
   */
  private rebuildGroups(): void {
    const byKey = this.groupByKey;
    // Two group lists swapped per rebuild: `old` is the last rebuild's (every group in byKey), `this.groups` fills afresh. No Map
    // or Set iterator (the registered set is walked with one bound callback).
    const old = this.groups;
    this.groups = this.groupsSpare;
    this.groupsSpare = old;
    this.groups.length = 0;
    this.parts.forEach(this.addToGroup);
    for (let i = 0; i < old.length; i++) {
      const g = old[i];
      if (g.next.length === 0) { g.entries.length = 0; byKey.delete(g.key); }
    }
    old.length = 0;
    for (let gi = 0; gi < this.groups.length; gi++) {
      const g = this.groups[gi];
      const next = g.next;
      let same = next.length === g.entries.length;
      for (let i = 0; same && i < next.length; i++) if (next[i] !== g.entries[i]) same = false;
      if (!same) g.valid = false;
      g.next = g.entries; g.entries = next;
      // The previous generation (removed parts among them) is not kept past the rebuild.
      g.next.length = 0;
      const key = g.key;
      const obj = next[0].object ?? key;
      let solo = true;
      for (let i = 1; i < next.length; i++) if ((next[i].object ?? key) !== obj) { solo = false; break; }
      g.solo = solo;
    }
    // Invariant after every rebuild: each group in byKey is in this.groups exactly once and holds its parts in `entries`; every
    // group's `next` is empty; a group whose parent lost its last part is gone from byKey. The deletion pass runs after addToGroup,
    // so a part re-added under the same parent in the same rebuild reuses that group (its id and reach survive; its range survives
    // only if its entries are unchanged). `solo` is recomputed for every group on every rebuild, so a group can go solo -> mixed -> solo.
    this.groupsVersion = this.partsVersion;
  }

  /** rebuildGroups' per-entry step (bound once: Set.forEach with no closure per rebuild). */
  private readonly addToGroup = (entry: PartEntry): void => {
    const key = entry.part.parent;
    let g = this.groupByKey.get(key);
    if (!g) {
      g = { key, entries: [], next: [], valid: false, epoch: -1, bits: -1, from: null, landCell: false, lo: 0, hi: 0, scale: 0, object: null, reach: 0, solo: true, id: this.groupSeq++ };
      this.groupByKey.set(key, g);
    }
    if (g.next.length === 0) this.groups.push(g);
    g.next.push(entry);
  };

  /**
   * The grouped path's bookkeeping now, for tests and probes: groups, the entries they hold, the entries still held in the
   * rebuild scratch (0 between rebuilds), and the groups the reach resample has re-evaluated since construction.
   */
  groupCensus(): { groups: number; keyed: number; entries: number; scratch: number; reachResamples: number } {
    let entries = 0, scratch = 0;
    for (let i = 0; i < this.groups.length; i++) { entries += this.groups[i].entries.length; scratch += this.groups[i].next.length; }
    return { groups: this.groups.length, keyed: this.groupByKey.size, entries, scratch, reachResamples: this.reachResamples };
  }

  /** Every group's range dropped (levels were set outside updateParts). */
  private invalidateGroups(): void {
    for (let i = 0; i < this.groups.length; i++) this.groups[i].valid = false;
  }

  private readonly groupByKey = new Map<THREE.Object3D | null, LodGroup>();
  private groupFrame = 0;
  private groupSeq = 0;
  /** Groups the reach resample re-evaluated (their reach had grown), since construction. */
  private reachResamples = 0;

  private groups: LodGroup[] = [];
  private groupsSpare: LodGroup[] = [];
  private groupsVersion = -1;
  /** Bumped by every change to the registered set or to levels made outside updateParts. */
  private partsVersion = 0;
  private epoch = 0;
  private readonly paramsKey: number[] = [NaN, NaN, NaN, NaN, NaN];

  /** The object-level distances for `entry`'s object this call: set up on its first part, shared by the rest. */
  private objectDistance(entry: PartEntry, viewerPos: THREE.Vector3): ObjectDistance {
    const obj = entry.object ?? entry.part.parent ?? entry.part;
    const known = this.objectIndex.get(obj);
    if (known !== undefined) return this.objectRecs[known];
    const i = this.objectIndex.size;
    this.objectIndex.set(obj, i);
    this.lastUpdate.objects++;
    const rec = (this.objectRecs[i] ??= new ObjectDistance());
    const e = obj.matrixWorld.elements;
    rec.position.set(e[12], e[13], e[14]);
    rec.farObject = usesObjectDistance(rec.position, viewerPos, this.objectDistance2dSq);
    rec.cell = -1;
    rec.object = -1;
    return rec;
  }

  /** World position of the part's CPhysicsObj (the setup group / the bare GfxObj group). */
  private objectPosition(entry: PartEntry, out: THREE.Vector3): THREE.Vector3 {
    const obj = entry.object ?? entry.part.parent ?? entry.part;
    const e = obj.matrixWorld.elements;
    return out.set(e[12], e[13], e[14]);
  }

  private holderFor(entry: PartEntry, level: number): THREE.Object3D | null {
    const existing = entry.holders[level];
    if (existing !== undefined) return existing;
    let holder: THREE.Object3D | null = null;
    if (level === 0 && entry.level0IsBase) {
      // Level 0 draws the base meshes; wrap them only when a billboard mode
      // needs an orientable frame of their own.
      holder = new THREE.Group();
      holder.name = 'lod_0';
      for (const m of entry.base) holder.add(m);
      entry.part.add(holder);
    } else {
      const id = entry.chain.levelIds[level];
      if (id !== INVALID_DID) {
        const epoch = datMissEpoch();
        const built = entry.build(id, level);
        if (!built && !noDatMissSince(epoch)) {
          // BUG.scenery-pop-in-order — the level GfxObj is not resident yet
          // (streamed DATs): don't cache "nothing" for the part's lifetime;
          // build it again when the files land (updateParts).
          this.unresolved.add(entry);
          this.stopArrival ??= onDatMissResolved(() => { this.retryUnresolved = true; });
          return null;
        }
        if (built) {
          holder = built;
          holder.name = `lod_${level}`;
          holder.position.set(0, 0, 0);
          holder.quaternion.identity();
          holder.scale.set(1, 1, 1);
          entry.part.add(holder);
          // RENDER.lazy-lod-misses-state — every level shares the part's
          // surface array and CMaterial in retail (SetGfxObjArray @
          // 0050e2e0): the new level starts in the object's light set and
          // with the part's translucency / luminosity / diffuse.
          inheritPartState(entry.part, holder, entry.base);
        }
      }
    }
    entry.holders[level] = holder;
    return holder;
  }

  private applyLevel(entry: PartEntry, level: number): void {
    // Hide the previous level.
    if (entry.level === 0) {
      const h0 = entry.holders[0];
      if (h0) h0.visible = false; else for (const m of entry.base) m.visible = false;
    } else {
      const h = entry.holders[entry.level];
      if (h) h.visible = false;
    }
    entry.level = level;
    (entry.part.userData.acDegrade as { level: number }).level = level;
    if (level === 0) {
      const mode = entry.chain.degrades[0]?.degradeMode ?? DegradeMode.Normal;
      if (!entry.level0IsBase || isBillboardMode(mode)) {
        const h0 = this.holderFor(entry, 0);
        if (h0) h0.visible = true;
      } else {
        const h0 = entry.holders[0];
        if (h0) h0.visible = true; else for (const m of entry.base) m.visible = true;
      }
      return;
    }
    const h = this.holderFor(entry, level);
    if (h) h.visible = true;
  }

  /** viewer_heading is measured from the sort center inside the object sort
   *  distance, from the object origin beyond it (the far branch hands
   *  every part the object-level direction), and from the land cell's
   *  centre — a horizontal heading — beyond MAX_CELL_2D_DEGRADE_DISTANCE. */
  private orientHolder(entry: PartEntry, viewerPos: THREE.Vector3, from: DistanceSource): void {
    const holder = this.holderFor(entry, entry.level);
    if (!holder) return;
    const mode = entry.chain.degrades[entry.level].degradeMode;
    entry.part.matrixWorld.decompose(_wp, _wq, _ws);
    if (from === 'cell') { this.objectPosition(entry, _op); landCellViewerDistance(_op, viewerPos, _d); }
    else if (from === 'object') this.objectPosition(entry, _d);
    else _d.copy(entry.chain.sortCenter).applyMatrix4(entry.part.matrixWorld);
    billboardRotation(mode, _wq, _d, viewerPos, _bq);
    // holder local = inverse(part world rotation) × billboard world rotation
    _inv.copy(_wq).invert();
    holder.quaternion.copy(_inv.multiply(_bq));
  }

  /**
   * A part whose level-0 GfxObj missed draws its own base meshes from now on, and leaves the system: for a caller
   * that never signals DAT arrival (the front door doll), where the part would otherwise stay blank. Every other
   * unresolved part stays as it is.
   */
  fallBackToBase(): void {
    for (const entry of this.unresolved) {
      if (entry.level !== 0 || entry.level0IsBase) continue;
      for (const m of entry.base) m.visible = true;
      this.unresolved.delete(entry);
      this.parts.delete(entry);
      this.partsVersion++;
    }
  }

  /** Drop every registered part and chain, and stop listening for DAT arrival (a disposed owner). */
  dispose(): void {
    this.stopArrival?.();
    this.stopArrival = null;
    this.parts.clear();
    this.partsVersion++;
    this.unresolved.clear();
    this.chains.clear();
    this.groups.length = 0;
    this.groupsSpare.length = 0;
    this.groupByKey.clear();
    this.groupsVersion = -1;
    this.neverDrawnMemo.clear();
    this.retryUnresolved = false;
  }

  /** Force every registered part back to level 0 (e.g. when disabling). */
  resetParts(): void {
    for (const entry of this.parts) if (entry.level !== 0) this.applyLevel(entry, 0);
    this.partsVersion++;
    this.invalidateGroups();
  }

  /** Debug census: registered parts by current level. */
  levelCensus(): Record<number, number> {
    const out: Record<number, number> = {};
    for (const e of this.parts) out[e.level] = (out[e.level] ?? 0) + 1;
    return out;
  }
}
