import { DatReader } from '@ac/dat-parser/DatReader.js';
import { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import { Surface, SurfaceType } from '@ac/dat-parser/file-types/Surface.js';
import { GfxObjDegradeInfo } from '@ac/dat-parser/file-types/GfxObjDegradeInfo.js';
import { LruMap } from '../utils/LruMap.js';
import { datMissEpoch, noDatMissSince } from '@ac/dat-parser/streaming/DatMiss.js';
import {
  INVALID_DID, RETAIL_DEGRADE_PREFS, STARTUP_OBJECT_DISTANCE_2DSQ, STARTUP_PARTICLE_DISTANCE_2DSQ, chainNeverDraws, degradeLevelDerived, selectDegradeLevel, selectDegradeLevelBanded,
  type DegradeChain as WorldGeomDegradeChain, type DegradeLevelDerived, type DegradePrefs,
} from '@ac/world-geom/degrade.js';
import type { AdaptiveGate } from '@ac/world-geom/adaptiveGate.js';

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
 *
 * Distance rule P10: with a `gate` set (main.ts, once the world is up), an accepted candidate is a PROPOSAL (up or down by the sign of the step) that the
 * adaptive gate commits only when the character moved a chunk, or the same direction held 5 s while the camera was not turning (world-geom/adaptiveGate.ts), so
 * deg_mul, and with it the object and particle sort distances, never changes while the player turns. Without a gate, or with no distance anchor, it is retail's.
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

  /** The adaptive gate every accepted step goes through (null: retail's, every accepted step is taken at once). */
  gate: AdaptiveGate | null = null;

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

  /** One CalcDegLevel pass; the (possibly updated) deg_mul is `degMul`. Returns nothing: a double result of a call V8 does not inline is boxed (16 B a frame), and the one caller ignored it. */
  tick(framesPerSecond: number, autoUpdate: boolean): void {
    const h = this.history;
    h.copyWithin(0, 1);
    if (!autoUpdate) { this.gate?.release(); h[h.length - 1] = this._degMul; return; }
    if (this._pinned !== null) {
      this.gate?.release();
      if (!this._pinApplied) { this.set(this._pinned); this._pinApplied = true; }
      h[h.length - 1] = this._degMul;
      return;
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
      if (recent) this.gate?.release();
      else if (this.gate === null || this.gate.decide(next > this._degMul ? 1 : -1)) this.set(next);
    } else this.gate?.release();
    h[h.length - 1] = this._degMul;
  }
}


/** Per-GfxObj degrade chain (the three-free shape lives in @ac/world-geom degrade.ts), with `sortCenter` as plain components. */
export interface DegradeChain extends WorldGeomDegradeChain {
  /** Level-0 GfxObj sort center in the renderer's part-local space (AC x,z,y -> x,y,z). */
  sortCenter: { x: number; y: number; z: number };
}

/** Structural slice of a portal DAT this module needs (keeps tests DAT-free). */
export interface DegradeDatSource {
  getFileData(fileId: number): ArrayBuffer | null;
}

/**
 * The degrade system: loads chains, owns the preferences + controller. (C14z: the per-part node registry that drove `part_N` groups is gone, acgl2 selects levels
 * from the same `prefs`/`bias`/`chainFor`.)
 */
export class DegradeLod {
  readonly controller = new DegMulController();
  private _prefs: DegradePrefs = { ...RETAIL_DEGRADE_PREFS };
  /** Render::force_level (−1 = off) — debug aid mirrored from retail. */
  forceLevel = -1;
  /** SmartBox::DisableDegrades / degrades_disabled. */
  disabled = false;

  private chains = new LruMap<number, DegradeChain | null>(4096);
  private neverDrawnMemo = new LruMap<number, boolean>(4096);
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
  levelFor(chain: WorldGeomDegradeChain, distance: number): number {
    return selectDegradeLevel(chain.degrades, distance, this.effectiveDegradeDistance, this.bias, this.forceLevel, this.disabled);
  }

  /**
   * `levelFor` with the band the distance rule gives a distance measured from the character (world-geom `selectDegradeLevelBanded`): finer exactly where `levelFor` is, coarser only a band past it,
   * `prevLevel` (NaN: none) the level the part had. `invScale` is 1 / the part's scale (`distance` is already divided by the scale).
   */
  levelForBanded(chain: WorldGeomDegradeChain, distance: number, invScale: number, prevLevel: number): number {
    return selectDegradeLevelBanded(chain.degrades, distance, this.effectiveDegradeDistance, this.bias, invScale, prevLevel, this.forceLevel, this.disabled);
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
                  sortCenter: { x: gfx.sortCenter.x, y: gfx.sortCenter.z, z: gfx.sortCenter.y },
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
}
