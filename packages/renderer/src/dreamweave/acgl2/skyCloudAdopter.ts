/**
 * acgl2 cloud detail (M6): DreamWeave's `clouds` effect (dreamweave/gfx/clouds), drawn by acgl2 on the cloud layers of the sky objects.
 *
 * The effect no longer touches a material. Its gfx feature decides, in the before-hook phase of each frame, whether the detail is on (the effect is wanted, a cloud layer exists, the
 * viewer is not in a sealed interior, the server fog override is not fogging the layer), drifts the noise by the sky's own cloud clock, reads the sun, and writes all of it into the
 * three-free record `@ac/world-geom/records/skyClouds.js`, with the noise bytes once. Once per acgl2 frame this adopter reads that record and mirrors it into acgl2's `SkyCloudDetail`
 * (the noise bytes once per noise version, the state every frame). There is no second copy of the rules and no second clock.
 *
 * Verdicts, per frame: `off` (the record says the detail is off, or acgl2 does not draw the sky: the layers draw plain, the retail sampling line), `taken` (acgl2 draws the layers
 * with the detail), `refused` (the record says on but has no noise acgl2 can take: the detail is released and the layers draw plain this frame).
 */
import { skyClouds as sharedRecord, type SkyCloudsRecord } from '@ac/world-geom/records/skyClouds.js';

/** The slice of acgl2's `SkyCloudDetail` this reads (checked by shape: the instance comes from a dynamic import). */
export interface SkyCloudTarget {
  active: boolean;
  readonly hasNoise: boolean;
  setNoise(size: number, rgba: ArrayLike<number>): boolean;
  setState(strength: number, driftX: number, driftY: number, sunX: number, sunY: number, sunZ: number): void;
}

export type SkyCloudVerdict = 'off' | 'taken' | 'refused';

export class SkyCloudAdopter {
  private target: SkyCloudTarget | null = null;
  /** The noise version `noiseInto` holds. */
  private noiseVersion = -1;
  private noiseInto: SkyCloudTarget | null = null;
  /** Debug: noise copies and frames taken, cumulative. */
  copies = 0;
  taken = 0;

  /** `record` defaults to the client's one record; tests pass their own. */
  constructor(private readonly record: SkyCloudsRecord = sharedRecord) {}

  /** One acgl2 frame. `target` null = the knob is off / acgl2 does not draw the sky: release. Allocation-free once the noise is mirrored. */
  frame(target: SkyCloudTarget | null): SkyCloudVerdict {
    const r = this.record;
    if (!target || !r.on) { this.release(); return 'off'; }
    if (r.noiseVersion !== this.noiseVersion || this.noiseInto !== target || !target.hasNoise) {
      const bytes = r.noise;
      if (!bytes || !target.setNoise(r.noiseSize, bytes)) { this.noiseVersion = -1; this.release(); return 'refused'; }
      this.noiseVersion = r.noiseVersion; this.noiseInto = target; this.copies++;
    }
    const d = r.drift, s = r.sunDir;
    target.setState(r.strength, d[0], d[1], s[0], s[1], s[2]);
    target.active = true;
    this.target = target;
    this.taken++;
    return 'taken';
  }

  /** Hand the detail back (a frame acgl2 does not draw the sky, or the knob is off). Keeps the noise copy: resuming into the same target re-copies nothing. */
  release(): void {
    if (this.target) this.target.active = false;
    this.target = null;
  }
}
