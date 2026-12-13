/**
 * acgl2 Veil (M6): DreamWeave's `sky` Enhanced layer (the Veil night sky, dreamweave/gfx/sky) drawn by acgl2 in the sky pass, at the retail star dome's place.
 *
 * Three keeps everything but the draw: it bakes the star catalog and the cloud-glow cube (in a worker, kept for the page's lifetime), builds the sphere and the star points, and decides
 * every frame whether the Veil stands in for the dome (`before`: built, not a sealed interior, the sky group and the dome visible, the dome not fogged; the root is visible, and the dome
 * pivot hidden, from `before` to `after`). Once per acgl2 frame this adopter reads that decision (`root.visible`) and mirrors the Veil into acgl2's `SkyVeil`: the cube, the sphere's
 * geometry and the star catalog once per object (copied, no second bake), the state (the REF-to-world matrix, the dome's opacity, the pixel ratio, the largest point size) every frame.
 * The sky pass then draws the Veil where it would have drawn the dome object. There is no second copy of the rules.
 *
 * Verdicts: `off` (three does not stand the Veil in this frame, or the knob is off: acgl2 draws the retail dome as before), `taken`, `refused` (a debug probe is on, or the data cannot be
 * mirrored: the caller hands the whole sky back to three for that frame). Hand-back is per frame and total.
 */
import type * as THREE from 'three';
import { REPLACED_GFX_IDS } from '../gfx/sky/constants.js';

/** The slice of acgl2's `SkyVeil` this reads (checked by shape: the instance comes from a dynamic import). */
export interface SkyVeilTarget {
  active: boolean;
  readonly domeGfx: number[];
  readonly hasCube: boolean;
  readonly hasSphere: boolean;
  readonly hasStars: boolean;
  setCube(faces: ArrayLike<ArrayLike<number>>, size: number): boolean;
  setSphere(positions: ArrayLike<number>, indices: ArrayLike<number>): boolean;
  setStars(dir: ArrayLike<number>, color: ArrayLike<number>, sigma: ArrayLike<number>, halo: ArrayLike<number>, count: number): boolean;
  setState(rot: ArrayLike<number>, opacity: number, pixelRatio: number, maxPointSize: number): void;
}

export interface SkyVeilSource {
  /** The Veil's root in the scene (`veilRootIn(scene)`), or null before it is built. */
  root(): THREE.Object3D | null;
}

export type SkyVeilVerdict = 'off' | 'taken' | 'refused';

interface Uniform<T> { value: T }
interface VeilMaterial { uniforms: Record<string, Uniform<unknown> | undefined> }
interface FaceImage { image?: { data?: Uint8Array; width?: number } }

export class SkyVeilAdopter {
  private target: SkyVeilTarget | null = null;
  private rootFor: THREE.Object3D | null = null;
  private sphere: THREE.Mesh | null = null;
  private points: THREE.Points | null = null;
  private mirroredInto: SkyVeilTarget | null = null;
  private cube: unknown = null;
  private sphereGeo: unknown = null;
  private starGeo: unknown = null;
  /** Debug: data copies and frames taken, cumulative. */
  copies = 0;
  taken = 0;

  constructor(private readonly source: SkyVeilSource) {}

  /** One acgl2 frame. `target` null = the knob is off / acgl2 does not draw the sky: release. Allocation-free once the data is mirrored. */
  frame(target: SkyVeilTarget | null): SkyVeilVerdict {
    const root = this.source.root();
    // `root.visible` is three's own decision: its `before` shows the root only when the Veil stands in for the dome this frame (and `after` hides it).
    if (!target || !root || !root.visible) { this.release(); return 'off'; }
    if (this.rootFor !== root) {
      this.rootFor = root; this.sphere = null; this.points = null;
      for (const c of root.children) {
        if ((c as THREE.Mesh).isMesh) this.sphere = c as THREE.Mesh;
        else if ((c as THREE.Points).isPoints) this.points = c as THREE.Points;
      }
    }
    const sphere = this.sphere, points = this.points;
    if (!sphere || !points) { this.release(); return 'refused'; }
    const sm = sphere.material as unknown as VeilMaterial, pm = points.material as unknown as VeilMaterial;
    const rot = sm.uniforms.uVeilRot?.value as { elements?: ArrayLike<number> } | undefined;
    const opacity = sm.uniforms.uVeilOpacity?.value as number | undefined;
    const probe = sm.uniforms.uVeilProbe?.value as number | undefined;
    const probeStars = pm.uniforms.uVeilProbeStars?.value as number | undefined;
    const pixelRatio = pm.uniforms.uVeilPixelRatio?.value as number | undefined;
    const maxPoint = pm.uniforms.uVeilMaxPointSize?.value as number | undefined;
    const cube = sm.uniforms.uVeilCube?.value as { images?: FaceImage[] } | undefined;
    if (!rot?.elements || typeof opacity !== 'number' || typeof pixelRatio !== 'number' || typeof maxPoint !== 'number' || !cube?.images) { this.release(); return 'refused'; }
    if (probe === 1 || probeStars === 1) { this.release(); return 'refused'; } // gfx-ab's magenta probes show three's own output: three keeps drawing
    if (this.mirroredInto !== target) { this.cube = null; this.sphereGeo = null; this.starGeo = null; this.mirroredInto = target; }
    if (this.cube !== cube || !target.hasCube) {
      const imgs = cube.images, faces: Uint8Array[] = [];
      let size = 0;
      for (let i = 0; i < 6; i++) {
        const im = imgs[i]?.image;
        if (!im?.data || !im.width) { this.cube = null; this.release(); return 'refused'; }
        faces.push(im.data); size = im.width;
      }
      if (!target.setCube(faces, size)) { this.cube = null; this.release(); return 'refused'; }
      this.cube = cube; this.copies++;
    }
    const sg = sphere.geometry;
    if (this.sphereGeo !== sg || !target.hasSphere) {
      const pos = sg.getAttribute('position'), index = sg.getIndex();
      if (!pos || !index || !target.setSphere(pos.array as ArrayLike<number>, index.array as ArrayLike<number>)) { this.sphereGeo = null; this.release(); return 'refused'; }
      this.sphereGeo = sg; this.copies++;
    }
    const pg = points.geometry;
    if (this.starGeo !== pg || !target.hasStars) {
      const dir = pg.getAttribute('position'), color = pg.getAttribute('aColor'), sigma = pg.getAttribute('aSigma'), halo = pg.getAttribute('aHalo');
      if (!dir || !color || !sigma || !halo || !target.setStars(dir.array as ArrayLike<number>, color.array as ArrayLike<number>, sigma.array as ArrayLike<number>, halo.array as ArrayLike<number>, dir.count)) { this.starGeo = null; this.release(); return 'refused'; }
      this.starGeo = pg; this.copies++;
    }
    if (target.domeGfx.length === 0) for (let i = 0; i < REPLACED_GFX_IDS.length; i++) target.domeGfx.push(REPLACED_GFX_IDS[i]);
    target.setState(rot.elements, opacity, pixelRatio, maxPoint);
    target.active = true;
    this.target = target;
    this.taken++;
    return 'taken';
  }

  /** Hand the Veil back (a frame acgl2 does not draw the sky, or the knob is off). Keeps the copies: resuming into the same target re-copies nothing. */
  release(): void {
    if (this.target) this.target.active = false;
    this.target = null;
  }
}
