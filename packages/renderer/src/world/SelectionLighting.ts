/**
 * SelectionLighting — the retail 3D-view selection feedback (CORE.17.k.b.b.a.g.b).
 *
 * Retail draws NO text in the 3D view for the selected object: its name lives
 * in the toolbar's selected-item field (0x21000016:0x1000019f) and the object
 * itself is lit up. Ground truth (decompiled EoL client, build ac1_sep13):
 *
 *  - `UIElement_SmartBoxWrapper::RecvNotice_SmartBoxObjectFound @ 004e5ad0`:
 *    when the found object differs from the lit one, the lit one gets
 *    `CPhysicsObj::RestoreLighting` and the wrapper forgets it. A find whose
 *    `m_SearchReason` is above `sr_MouseOver` (a click-select, an examine
 *    mouse-up, a double-click use, a drop, a drag, a targeted use) then
 *    `SetLighting(LIGHT_HIGH_MIN, LIGHT_HIGH_MAX)` on the object at once,
 *    `m_cFlipCount = 1`, `m_timeNextFlip = Timer::cur_time + SELECTION_FLIP_TIME`,
 *    and — unless the reason is `sr_Drop` or `sr_TargetedUse` —
 *    `ACCWeenieObject::SetSelectedObject(id, 0)`.
 *  - `UIElement_SmartBoxWrapper::Global_Loop @ 004e5620`: once
 *    `m_timeNextFlip <= Timer::cur_time`, `++m_cFlipCount`; below 5 the timer is
 *    re-armed and the mode is `(count & 1) ? LM_HIGH_LIGHTING : LM_LOW_LIGHTING`;
 *    at 5 the count resets and the mode is `LM_RESTORE_LIGHTING`.
 *    `ApplyLighting @ 004e5320` maps the mode onto `CPhysicsObj::SetLighting` /
 *    `RestoreLighting` — so a select is HIGH → LOW → HIGH → LOW → restore, one
 *    SELECTION_FLIP_TIME per step.
 *  - `CPhysicsPart::SetLighting @ 0050e400`: a non-default pair copies the
 *    part's material (`CopyMaterial`) and writes `CMaterial::SetLuminositySimple`
 *    (D3DMATERIAL9.Emissive = grey) + `SetDiffuseSimple` (Diffuse = grey);
 *    `RestoreLighting @ 0050e4a0` drops the copy. In the fixed-function
 *    pipeline the emissive term is part of the vertex colour that is clamped
 *    and then MODULATEs the texel — a luminosity of 0.99 renders the object at
 *    its raw texel brightness ("fullbright"), not washed out white.
 *  - The constants live in acclient.exe .rdata (`ApplyLighting`'s `mov` operands,
 *    `Global_Loop`'s `fadd` operand): LIGHT_LOW_MIN @ 0x7bfe78 = 0.0,
 *    LIGHT_LOW_MAX @ 0x7bfe7c = 0.35, LIGHT_HIGH_MIN @ 0x7bfe80 = 0.99,
 *    LIGHT_HIGH_MAX @ 0x7bfe84 = 1.0 (floats; MIN = luminosity, MAX = diffuse,
 *    the argument order of `SetLighting(float luminosity, float diffuse)`),
 *    SELECTION_FLIP_TIME @ 0x7bfe88 = 0.2 (double, seconds).
 *
 * The same constants drive `gmPaperDollUI::UpdatePartSelectionLighting @
 * 004a4360` (the paperdoll's part blink) — not ported here.
 */

/** `SearchReason` (acclient.pdb): why the SmartBox looked for an object. */
export const enum SearchReason {
  None = 0,
  MouseOver = 1,
  Select = 2,
  Examine = 3,
  Use = 4,
  Drop = 5,
  Drag = 6,
  TargetedUse = 7,
}

/** `LightingMode` (acclient.pdb) as `ApplyLighting` switches on it. */
export type LightingMode = 'restore' | 'low' | 'high';

/** One `CPhysicsObj::SetLighting(luminosity, diffuse)` pair. */
export interface LightingLevels {
  /** D3DMATERIAL9.Emissive grey (`CMaterial::SetLuminositySimple`). */
  luminosity: number;
  /** D3DMATERIAL9.Diffuse grey (`CMaterial::SetDiffuseSimple`). */
  diffuse: number;
}

/** LIGHT_LOW_MIN / LIGHT_LOW_MAX — acclient.exe .rdata 0x7bfe78 / 0x7bfe7c. */
export const LIGHT_LOW: LightingLevels = { luminosity: 0.0, diffuse: 0.35 };
/** LIGHT_HIGH_MIN / LIGHT_HIGH_MAX — acclient.exe .rdata 0x7bfe80 / 0x7bfe84. */
export const LIGHT_HIGH: LightingLevels = { luminosity: 0.99, diffuse: 1.0 };
/** SELECTION_FLIP_TIME — acclient.exe .rdata 0x7bfe88 (double), seconds. */
export const SELECTION_FLIP_TIME = 0.2;
/** `Global_Loop`: the count at which the blink ends (`uVar1 < 5` re-arms). */
export const SELECTION_FLIP_END_COUNT = 5;

/** The levels a mode applies (`ApplyLighting @ 004e5320`); null = restore. */
export function lightingLevelsForMode(mode: LightingMode): LightingLevels | null {
  if (mode === 'high') return LIGHT_HIGH;
  if (mode === 'low') return LIGHT_LOW;
  return null;
}

/** `RecvNotice_SmartBoxObjectFound`'s `1 < m_SearchReason` gate. */
export function searchReasonLights(reason: SearchReason): boolean {
  return reason > SearchReason.MouseOver;
}

/** `RecvNotice_SmartBoxObjectFound`: reasons that do NOT `SetSelectedObject`. */
export function searchReasonSelects(reason: SearchReason): boolean {
  return searchReasonLights(reason) && reason !== SearchReason.Drop && reason !== SearchReason.TargetedUse;
}

export interface SelectionFlipStep {
  /** The new `m_cFlipCount` (0 once the blink has ended). */
  flipCount: number;
  /** The `LightingMode` handed to `ApplyLighting`. */
  mode: LightingMode;
  /** Whether `m_timeNextFlip` is re-armed for another SELECTION_FLIP_TIME. */
  rearm: boolean;
}

/**
 * One due tick of `Global_Loop @ 004e5620` for a non-zero `m_cFlipCount`:
 * `++count`; `< 5` → re-arm, odd = HIGH / even = LOW; else count 0, restore.
 */
export function selectionFlipStep(flipCount: number, endCount: number = SELECTION_FLIP_END_COUNT): SelectionFlipStep {
  const next = flipCount + 1;
  if (next < endCount) {
    return { flipCount: next, mode: (next & 1) !== 0 ? 'high' : 'low', rearm: true };
  }
  return { flipCount: 0, mode: 'restore', rearm: false };
}

/** Where the modes land — `UIElement_SmartBoxWrapper::ApplyLighting`'s target. */
export interface SelectionLightingSink {
  applyLighting(guid: number, mode: LightingMode): void;
}

/**
 * The wrapper's three fields (`m_iidSelectedObject`, `m_cFlipCount`,
 * `m_timeNextFlip`) and the two entry points that touch them. Times are
 * seconds (Timer::cur_time).
 */
export class SelectionLighting {
  /** `m_iidSelectedObject` — the object currently carrying a lighting override. */
  litGuid = 0;
  /** `m_cFlipCount` — 0 = idle. */
  flipCount = 0;
  /** `m_timeNextFlip` (seconds). */
  timeNextFlip = 0;

  /**
   * The count the blink ends at: end of retail's 5, or the era's (EraWorldRules.selectionFlipEndCount:
   * 1999's ItemHolder loop @ 0x59de50 stops at HIGH, LOW, restore = 3 here).
   */
  endCount = SELECTION_FLIP_END_COUNT;

  constructor(private readonly sink: SelectionLightingSink) {}

  /**
   * `RecvNotice_SmartBoxObjectFound(id)` with the wrapper's `m_SearchReason`.
   * Returns true when the retail path calls `SetSelectedObject(id, 0)` — the
   * caller owns the selection bookkeeping (toolbar field, queries).
   */
  objectFound(guid: number, reason: SearchReason, now: number): boolean {
    if (this.litGuid !== guid && this.litGuid !== 0) {
      this.sink.applyLighting(this.litGuid, 'restore');
      this.litGuid = 0;
    }
    if (guid === 0) return false;
    if (!searchReasonLights(reason)) return false;
    this.sink.applyLighting(guid, 'high');
    this.litGuid = guid;
    this.flipCount = 1;
    this.timeNextFlip = now + SELECTION_FLIP_TIME;
    return searchReasonSelects(reason);
  }

  /** `Global_Loop`'s flip bookkeeping — call once per frame. */
  loop(now: number): void {
    if (this.flipCount === 0 || this.timeNextFlip > now) return;
    const step = selectionFlipStep(this.flipCount, this.endCount);
    this.flipCount = step.flipCount;
    if (step.rearm) this.timeNextFlip = now + SELECTION_FLIP_TIME;
    this.sink.applyLighting(this.litGuid, step.mode);
  }

  /** The lit object left the world (ObjectDelete / teardown): forget it. */
  forget(guid: number): void {
    if (this.litGuid !== guid) return;
    this.litGuid = 0;
  }

  /** Restore whatever is lit and go idle. */
  clear(): void {
    if (this.litGuid !== 0) this.sink.applyLighting(this.litGuid, 'restore');
    this.litGuid = 0;
    this.flipCount = 0;
    this.timeNextFlip = 0;
  }
}
