/**
 * Far haze, fog reach math: how far the fog may be pushed out given the tier target and how far terrain is
 * actually loaded, the scaled fog start, the camera far plane, an eased fog end, and the shared far state the
 * horizon effect writes and haze reads. Pure: no three.js, no DOM.
 */

/** Per-tier fog end target, metres. */
export const HAZE_FOG_TARGET_M: Readonly<Record<'low' | 'medium' | 'high', number>> = { low: 3000, medium: 4500, high: 6000 };

/** One landblock (192 m): terrain edge slack kept inside the fog, and the far plane's slack past it. */
export const MARGIN_M = 192;

/** The fog end to use: never below retail, never past the target, never past the loaded terrain's reach. */
export function effectiveFogEnd(i: { retailFar: number; target: number; drawDistanceBlocks: number; ringOuterM: number | null }): number {
  const reach = i.ringOuterM !== null ? i.ringOuterM - MARGIN_M : i.drawDistanceBlocks * MARGIN_M - MARGIN_M;
  return Math.max(i.retailFar, Math.min(i.target, reach));
}

/** Fog start scaled in proportion to the fog end. */
export function scaledFogNear(retailNear: number, retailFar: number, newFar: number): number {
  return retailNear * (newFar / retailFar);
}

/** Camera far plane for a fog end. */
export function farPlaneFor(fogEnd: number): number {
  return Math.max(4000, fogEnd + MARGIN_M);
}

/** Linear ease of a value toward a target at |target - start| / seconds per second. */
export class FogEase {
  private cur = 0;
  private from = 0;
  private to = 0;
  constructor(private readonly seconds = 1.0) {}
  set(target: number): void {
    this.from = this.cur;
    this.to = target;
  }
  step(dt: number): number {
    const speed = Math.abs(this.to - this.from) / this.seconds;
    const d = speed * dt;
    this.cur = this.cur < this.to ? Math.min(this.to, this.cur + d) : Math.max(this.to, this.cur - d);
    return this.cur;
  }
  get value(): number { return this.cur; }
  snap(v: number): void { this.cur = this.from = this.to = v; }
}

/** Shared mutable far state: the horizon installer writes the ring edge and reads the fog end; haze writes the fog end. */
export const farState: { ringOuterM: number | null; fogEndM: number } = { ringOuterM: null, fogEndM: 2400 };
