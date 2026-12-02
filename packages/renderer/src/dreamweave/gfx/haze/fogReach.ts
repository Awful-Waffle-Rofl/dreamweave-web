/**
 * Far haze, fog reach math: how far the fog may be pushed out given the tier target and how far terrain is
 * actually loaded, the scaled fog start, the camera far plane, an eased fog end, and the shared far state the
 * horizon effect writes and haze reads. Pure: no three.js, no DOM.
 */

/** Per-tier fog end target, metres. */
export const HAZE_FOG_TARGET_M: Readonly<Record<'low' | 'medium' | 'high', number>> = { low: 3000, medium: 4500, high: 6000 };

/** One landblock (192 m): terrain edge slack kept inside the fog, and the far plane's slack past it. */
export const MARGIN_M = 192;

/**
 * The fog end to use. With a loaded ring, exactly min(target, ringOuterM - MARGIN_M): the fog must hide the ring's
 * edge, so there is no retail floor. Without a ring, max(retailFar, min(target, drawDistanceBlocks*192 - 192)):
 * haze never shortens the retail fog.
 */
export function effectiveFogEnd(i: { retailFar: number; target: number; drawDistanceBlocks: number; ringOuterM: number | null }): number {
  if (i.ringOuterM !== null) return Math.min(i.target, i.ringOuterM - MARGIN_M);
  return Math.max(i.retailFar, Math.min(i.target, i.drawDistanceBlocks * MARGIN_M - MARGIN_M));
}

/** Fog start scaled in proportion to the fog end. */
export function scaledFogNear(retailNear: number, retailFar: number, newFar: number): number {
  return retailNear * (newFar / retailFar);
}

/** Camera far plane for a fog end. */
export function farPlaneFor(fogEnd: number): number {
  return Math.max(4000, fogEnd + MARGIN_M);
}

/** Linear ease of a value toward a target at |target - start| / seconds per second. Starts at the retail Sunny fog end. */
export class FogEase {
  private cur = 2400;
  private from = 2400;
  private to = 2400;
  constructor(private readonly seconds = 1.0) {}
  set(target: number): void {
    this.from = this.cur;
    this.to = target;
  }
  step(dt: number): number {
    if (!(dt > 0)) return this.cur;
    if (!(this.seconds > 0)) { this.cur = this.to; return this.cur; }
    const d = (Math.abs(this.to - this.from) / this.seconds) * dt;
    this.cur = this.cur < this.to ? Math.min(this.to, this.cur + d) : Math.max(this.to, this.cur - d);
    return this.cur;
  }
  get value(): number { return this.cur; }
  snap(v: number): void { this.cur = this.from = this.to = v; }
}

/** Shared mutable far state: the horizon installer writes the ring edge and reads the fog end; haze writes the fog end. */
export const farState: { ringOuterM: number | null; fogEndM: number } = { ringOuterM: null, fogEndM: 2400 };
