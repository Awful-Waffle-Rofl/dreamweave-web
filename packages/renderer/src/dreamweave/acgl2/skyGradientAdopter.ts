/**
 * acgl2 sky gradient (M6, three-free since C4-gd): DreamWeave's own gradient sphere under the sky objects (horizon = the fog colour, zenith the fog colour dimmed by the sun; not
 * retail) is DRAWN by acgl2 while acgl2 draws the sky objects too.
 *
 * `SkyboxRenderer` writes the record (`@ac/world-geom/records/skyGradient`: the sphere's centre on the camera, the two colours, `on` false in a sealed interior) with its light tick and
 * its camera follow; three builds and draws nothing for it. Once per acgl2 frame this adopter copies the record into acgl2's `SkyGradient`: the constant sphere once per target
 * (copied; a new target is copied again), the state every frame. There is no second copy of the rules.
 *
 * Verdicts, per frame: `off` (no target: acgl2 does not draw the sky; or the record says the gradient is not drawn: a sealed interior), `taken`, `refused` (the sphere does not fit the
 * target). Hand-back is per frame and total.
 */
import { GRADIENT_EXPONENT, GRADIENT_OFFSET, gradientSphere, skyGradient as sharedRecord, type SkyGradientRecord } from '@ac/world-geom/records/skyGradient.js';

/** The slice of acgl2's `SkyGradient` this reads (checked by shape: the instance comes from a dynamic import). */
export interface SkyGradientTarget {
  active: boolean;
  readonly hasGeometry: boolean;
  setGeometry(positions: ArrayLike<number>, indices: ArrayLike<number>): boolean;
  setState(cx: number, cy: number, cz: number, topR: number, topG: number, topB: number, offset: number, botR: number, botG: number, botB: number, exponent: number): void;
}

export type SkyGradientVerdict = 'off' | 'taken' | 'refused';

export class SkyGradientAdopter {
  private target: SkyGradientTarget | null = null;
  /** The target the sphere was copied into: a different target (a new instance) is copied again. */
  private mirroredInto: SkyGradientTarget | null = null;
  /** Debug: sphere copies and frames taken, cumulative. */
  copies = 0;
  taken = 0;

  constructor(private readonly record: SkyGradientRecord = sharedRecord) {}

  /** One acgl2 frame. `target` is acgl2's gradient (null = hand back). Allocation-free once the sphere is copied. */
  frame(target: SkyGradientTarget | null): SkyGradientVerdict {
    const r = this.record;
    if (!target || !r.on) { this.release(); return 'off'; }
    if (this.mirroredInto !== target || !target.hasGeometry) {
      const s = gradientSphere();
      if (!target.setGeometry(s.positions, s.indices)) { this.mirroredInto = null; this.release(); return 'refused'; }
      this.mirroredInto = target; this.copies++;
    }
    const t = r.top, b = r.bottom;
    target.setState(r.x, r.y, r.z, t[0], t[1], t[2], GRADIENT_OFFSET, b[0], b[1], b[2], GRADIENT_EXPONENT);
    target.active = true;
    this.target = target;
    this.taken++;
    return 'taken';
  }

  /** Hand the gradient back (a frame acgl2 does not draw the sky, or the knob is off). Keeps the sphere copy: resuming into the same target re-copies nothing. */
  release(): void {
    if (this.target) this.target.active = false;
    this.target = null;
  }
}
