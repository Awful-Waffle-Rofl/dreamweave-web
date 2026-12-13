/**
 * acgl2 cloud detail (M6): DreamWeave's `clouds` effect (dreamweave/gfx/clouds), drawn by acgl2 on the cloud layers of the sky objects while acgl2 draws the sky objects.
 *
 * Three keeps the effect: it finds the cloud materials (`cloudMaterials`), patches them, builds the noise texture and writes every uniform each frame (`dwCloudOn`: 0 in a sealed
 * interior or under the server fog override, so the layer takes the retail sampling line; the noise drift by the sky's own cloud clock; the sun as a world direction and its strength).
 * Once per acgl2 frame this adopter reads those uniform objects and mirrors them into acgl2's `SkyCloudDetail` (the noise bytes once per noise object, the state every frame). There is
 * no second copy of the rules and no second clock.
 *
 * Verdicts, per frame: `off` (no cloud material is patched and on: the effect is off, or the layer reads retail this frame; acgl2 draws the layers plain, as three's unpatched
 * material does), `taken` (acgl2 draws the layers with the detail), `refused` (a material IS on but acgl2 cannot mirror it: no target, or a noise texture whose bytes it cannot read; the
 * caller hands the whole sky back to three for that frame, because three's pre-pass is the only thing that draws the detail then). Hand-back is per frame and total.
 */
import type * as THREE from 'three';
import { cloudMaterials, cloudUniformsOf } from '../gfx/clouds/index.js';

/** The slice of acgl2's `SkyCloudDetail` this reads (checked by shape: the instance comes from a dynamic import). */
export interface SkyCloudTarget {
  active: boolean;
  readonly hasNoise: boolean;
  setNoise(size: number, rgba: ArrayLike<number>): boolean;
  setState(strength: number, driftX: number, driftY: number, sunX: number, sunY: number, sunZ: number): void;
}

export interface SkyCloudSource {
  /** The sky objects' group (`SkyboxRenderer.skyObjectsGroup`), or null before it exists. */
  group(): THREE.Object3D | null;
}

export type SkyCloudVerdict = 'off' | 'taken' | 'refused';

interface ImageLike { data?: ArrayLike<number>; width?: number; height?: number }

export class SkyCloudAdopter {
  private target: SkyCloudTarget | null = null;
  /** The noise texture object whose bytes `noiseInto` holds. */
  private noise: THREE.Texture | null = null;
  private noiseInto: SkyCloudTarget | null = null;
  /** Debug: noise copies and frames taken, cumulative. */
  copies = 0;
  taken = 0;

  constructor(private readonly source: SkyCloudSource) {}

  /** One acgl2 frame. `target` null = the knob is off / acgl2 does not draw the sky: release. Allocation-free once the noise is mirrored. */
  frame(target: SkyCloudTarget | null): SkyCloudVerdict {
    const group = this.source.group();
    if (!target || !group) { this.release(); return 'off'; }
    // One state for every layer: three writes the same value into every cloud material's uniform objects each frame (dwCloudOn, the noise, the drift, the sun), so the FIRST material that is
    // on speaks for all of them, and acgl2 applies it to every cloud layer. `u_skyCloud.x` is a per-layer flag and the fog flag (`u_skyParams.w`) is set uniformly for the pass, as three's
    // materials share the scene fog: a build that gave two layers different cloud state would need one state per layer here.
    const mats = cloudMaterials(group);
    for (let i = 0; i < mats.length; i++) {
      const u = cloudUniformsOf(mats[i]);
      if (!(u.dwCloudOn.value > 0.5)) continue;
      const tex = u.dwCloudNoise.value;
      if (!tex) { this.release(); return 'refused'; }
      if (this.noise !== tex || this.noiseInto !== target || !target.hasNoise) {
        const img = tex.image as ImageLike | null;
        if (!img || !img.data || !img.width || img.width !== img.height || !target.setNoise(img.width, img.data)) { this.noise = null; this.release(); return 'refused'; }
        this.noise = tex; this.noiseInto = target; this.copies++;
      }
      const d = u.dwCloudDrift.value, s = u.dwCloudSunDir.value;
      target.setState(u.dwCloudSun.value, d.x, d.y, s.x, s.y, s.z);
      target.active = true;
      this.target = target;
      this.taken++;
      return 'taken';
    }
    this.release();
    return 'off';
  }

  /** Hand the detail back (a frame acgl2 does not draw the sky, or the knob is off). Keeps the noise copy: resuming into the same target re-copies nothing. */
  release(): void {
    if (this.target) this.target.active = false;
    this.target = null;
  }
}
