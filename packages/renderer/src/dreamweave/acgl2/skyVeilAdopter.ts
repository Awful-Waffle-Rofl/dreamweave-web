/**
 * acgl2 Veil and clear nights (C4-vl): DreamWeave's `sky` Enhanced layer (the Veil night sky, dreamweave/gfx/sky) drawn by acgl2 in the sky pass, at the retail star dome's place, and the
 * clear-nights cloud thinning that rides on the same effect.
 *
 * Three decides and bakes; nothing of it is a three object any more. The gfx `sky` feature bakes the star catalog and the cloud-glow cube (in a worker, kept for the page's lifetime) and
 * writes, in the before-hook phase of each frame, the three-free record `@ac/world-geom/records/skyVeil.js`: whether the Veil stands in for the dome (`on`: built, not a sealed interior,
 * the sky group and the dome visible, the dome not fogged), the REF-to-world matrix, the dome's opacity, the pixel ratio and the largest point size, and the baked data once per build
 * (`dataVersion`). The gfx `clearnights` feature writes `cloudScale`. Once per acgl2 frame this adopter reads the record and mirrors it into acgl2's `SkyVeil`: the cube, the sphere and
 * the star catalog once per (target, data version) (copied, no second bake), the state every frame, and `cloudScale` (which the sky pass multiplies each cloud layer's opacity by).
 * There is no second copy of the rules.
 *
 * Verdicts: `off` (the record says the Veil does not stand in this frame, or acgl2 does not draw the sky: the retail dome draws), `taken`, `refused` (the data cannot be mirrored into this
 * target: the retail dome draws). `cloudScale` is handed over whatever the verdict while there is a target; `release()` puts it back to 1.
 */
import { skyVeil as sharedRecord, veilSphere, type SkyVeilRecord } from '@ac/world-geom/records/skyVeil.js';
import { REPLACED_GFX_IDS } from '../gfx/sky/constants.js';

/** The slice of acgl2's `SkyVeil` this reads (checked by shape: the instance comes from a dynamic import). */
export interface SkyVeilTarget {
  active: boolean;
  /** Clear nights: the factor the sky pass multiplies each cloud layer's opacity by (1 = retail). */
  cloudScale: number;
  readonly domeGfx: number[];
  readonly hasCube: boolean;
  readonly hasSphere: boolean;
  readonly hasStars: boolean;
  setCube(faces: ArrayLike<ArrayLike<number>>, size: number): boolean;
  setSphere(positions: ArrayLike<number>, indices: ArrayLike<number>): boolean;
  setStars(dir: ArrayLike<number>, color: ArrayLike<number>, sigma: ArrayLike<number>, halo: ArrayLike<number>, count: number): boolean;
  setState(rot: ArrayLike<number>, opacity: number, pixelRatio: number, maxPointSize: number): void;
}

export type SkyVeilVerdict = 'off' | 'taken' | 'refused';

export class SkyVeilAdopter {
  private target: SkyVeilTarget | null = null;
  private mirroredInto: SkyVeilTarget | null = null;
  private mirroredVersion = -1;
  /** Debug: data copies and frames taken, cumulative. */
  copies = 0;
  taken = 0;
  /** The record's row-major `rot` transposed into the column-major order `SkyVeil.setState` (and GL's uniformMatrix3fv, transpose = false) takes. Reused: a frame allocates nothing. */
  private readonly rotColumnMajor = new Float64Array(9);

  constructor(private readonly record: SkyVeilRecord = sharedRecord) {}

  /** One acgl2 frame. `target` null = the knob is off / acgl2 does not draw the sky: release. Allocation-free once the data is mirrored. */
  frame(target: SkyVeilTarget | null): SkyVeilVerdict {
    const r = this.record;
    if (!target) { this.release(); return 'off'; }
    this.target = target;
    target.cloudScale = r.cloudScale;
    if (!r.on) { target.active = false; return 'off'; }
    if (this.mirroredInto !== target) { this.mirroredInto = target; this.mirroredVersion = -1; }
    if (this.mirroredVersion !== r.dataVersion || !target.hasCube || !target.hasSphere || !target.hasStars) {
      const faces = r.faces, stars = r.stars;
      if (!faces || !stars) { target.active = false; return 'refused'; }
      const sphere = veilSphere();
      if (!target.setCube(faces, r.cubeSize) || !target.setSphere(sphere.positions, sphere.indices)
        || !target.setStars(stars.dir, stars.color, stars.sigma, stars.halo, stars.count)) {
        this.mirroredVersion = -1; target.active = false; return 'refused';
      }
      this.mirroredVersion = r.dataVersion; this.copies++;
    }
    if (target.domeGfx.length === 0) for (let i = 0; i < REPLACED_GFX_IDS.length; i++) target.domeGfx.push(REPLACED_GFX_IDS[i]);
    const m = r.rot, c = this.rotColumnMajor;
    // The record holds the REF-to-world matrix row-major; three's `Matrix3.set(...)` took it row-major and uploaded `.elements`, which is column-major, so the shader saw the matrix.
    // Handing the row-major array through unchanged made the shader see its TRANSPOSE (the inverse rotation): the glow cube and the stars sat off from where
    // fdf0e334 drew them (C4-vl-n; measured in review at about 1.8 degrees at time of day 0.9533, 8.5 at 0.25, 12.0 at 0.5 and 9.7 at 0.7). A symmetric matrix hides it, which is why the earlier pin missed it.
    c[0] = m[0]; c[1] = m[3]; c[2] = m[6];
    c[3] = m[1]; c[4] = m[4]; c[5] = m[7];
    c[6] = m[2]; c[7] = m[5]; c[8] = m[8];
    target.setState(c, r.opacity, r.pixelRatio, r.maxPointSize);
    target.active = true;
    this.taken++;
    return 'taken';
  }

  /** Hand the Veil back and the clouds to retail (a frame acgl2 does not draw the sky, or the knob is off). Keeps the copies: resuming into the same target re-copies nothing. */
  release(): void {
    if (this.target) { this.target.active = false; this.target.cloudScale = 1; }
    this.target = null;
  }
}
