/**
 * acgl2 sky detail (M6): DreamWeave's `skydetail` effect (dreamweave/gfx/skydetail), drawn by acgl2 on the sky objects while acgl2 draws the sky objects.
 *
 * Three keeps the effect: it patches the dome (B-spline sampling, `material.dithering`), bakes each moon's and the sun's disc texture (in a worker, cached) and swaps it in as the
 * material's map, and scales each moon's sub-meshes by MOON_SCALE about the disc's centroid. Once per acgl2 frame this adopter reads that state and mirrors it into acgl2's
 * `SkyPass`: `dome.active` while the dome is patched and on (`dwSkyOn`), the baked image of a disc (`setDisc`, once per baked texture object: the bytes are three's own, the
 * texture's `dw-sky-` name is how a baked map is told from the retail one) and the moon scale (`setScale`: 1.5 while three's disc sub-mesh is scaled, else 1). A disc whose bake is
 * still pending draws retail in both renderers, as three's `bakedMapFor` does. There is no second bake and no second copy of the rules.
 *
 * Verdicts, per frame: `off` (no sky detail on three's sky: acgl2 draws the retail objects), `taken`, `refused` (the baked image does not fit acgl2's texture arrays: the caller hands
 * the whole sky back to three for that frame). Hand-back is per frame and total.
 */
import type * as THREE from 'three';
import { MOON_SCALE, skyDetailTargets, skyUniformsOf, type SkyTargets } from '../gfx/skydetail/index.js';

/** The slice of acgl2's `SkyPass` this reads (checked by shape: the instance comes from a dynamic import). */
export interface SkyDetailTarget {
  readonly dome: { active: boolean };
  readonly detail: { active: boolean };
  setDisc(gfxId: number, spec: { kind: 'moon' | 'sun'; bakeId: string; image: { data: Uint8Array; width: number; height: number } }): boolean;
  setScale(gfxId: number, k: number): void;
}

export interface SkyDetailSource {
  /** The sky objects' group (`SkyboxRenderer.skyObjectsGroup`), or null before it exists. */
  group(): THREE.Object3D | null;
}

export type SkyDetailVerdict = 'off' | 'taken' | 'refused';

interface MapMat { map?: THREE.Texture | null; dithering?: boolean }
interface BakedImage { data?: unknown; width?: number; height?: number }

/** One baked texture, mirrored: its id (a texture object keeps it for life, so one bake reaches acgl2 once) and its image. Built once per texture object, so a frame allocates nothing. */
interface Baked { spec: { kind: 'moon' | 'sun'; bakeId: string; image: { data: Uint8Array; width: number; height: number } } }
const bakedByTexture = new WeakMap<object, Baked | null>();
let bakeCounter = 0;
export const BAKED_MAP_PREFIX = 'dw-sky-';

export class SkyDetailAdopter {
  private target: SkyDetailTarget | null = null;
  /** The scale last handed to `sentTo` per moon: a frame whose scale is unchanged calls nothing (a double passed to a call is boxed, so the call would allocate). */
  private readonly scaleSent = new Map<number, number>();
  private sentTo: SkyDetailTarget | null = null;
  /** Debug: frames taken, cumulative. */
  taken = 0;

  constructor(private readonly source: SkyDetailSource) {}

  /** The baked image of a disc mesh's material, or null (the retail map, or a bake still pending). */
  private bakedOf(mesh: THREE.Mesh, kind: 'moon' | 'sun'): Baked | null {
    const mat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as MapMat | undefined;
    const map = mat?.map;
    if (!map) return null;
    const known = bakedByTexture.get(map);
    if (known !== undefined) return known;
    if (typeof map.name !== 'string' || !map.name.startsWith(BAKED_MAP_PREFIX)) { bakedByTexture.set(map, null); return null; }
    const img = map.image as BakedImage | null;
    if (!img || !(img.data instanceof Uint8Array) || !img.width || !img.height || img.data.length < img.width * img.height * 4) return null; // not ready: asked again next frame
    const b: Baked = { spec: { kind, bakeId: `${map.name}#${++bakeCounter}`, image: { data: img.data, width: img.width, height: img.height } } };
    bakedByTexture.set(map, b);
    return b;
  }

  /** One acgl2 frame. `target` null = the knob is off / acgl2 does not draw the sky: release. Allocation-free once every bake is mirrored. */
  frame(target: SkyDetailTarget | null): SkyDetailVerdict {
    const group = this.source.group();
    if (!target || !group) { this.release(); return 'off'; }
    const t: SkyTargets = skyDetailTargets(group);
    let effectOn = false, domeOn = false;
    for (let i = 0; i < t.domes.length; i++) {
      const m = t.domes[i] as MapMat & THREE.Material;
      if (m.dithering === true) effectOn = true; // the patch sets dithering and the restore puts it back: it is the effect's own mark
      if (m.dithering === true && skyUniformsOf(m).dwSkyOn.value > 0.5) domeOn = true;
    }
    for (let i = 0; i < t.moons.length; i++) if (t.moons[i].disc.scale.x > 1.25) effectOn = true;
    if (!effectOn) { this.release(); return 'off'; }
    if (this.sentTo !== target) { this.scaleSent.clear(); this.sentTo = target; }
    for (let i = 0; i < t.moons.length; i++) {
      const moon = t.moons[i];
      const k = moon.disc.scale.x > 1.25 ? MOON_SCALE : 1;
      if (this.scaleSent.get(moon.gfxId) !== k) { this.scaleSent.set(moon.gfxId, k); target.setScale(moon.gfxId, k); }
      const b = this.bakedOf(moon.disc, 'moon');
      if (b && !target.setDisc(moon.gfxId, b.spec)) { this.release(); return 'refused'; }
    }
    for (let i = 0; i < t.suns.length; i++) {
      const sun = t.suns[i];
      const b = this.bakedOf(sun.mesh, 'sun');
      if (b && !target.setDisc(sun.gfxId, b.spec)) { this.release(); return 'refused'; }
    }
    target.dome.active = domeOn;
    target.detail.active = true;
    this.target = target;
    this.taken++;
    return 'taken';
  }

  /** Hand the detail back (a frame acgl2 does not draw the sky, or the knob is off). Keeps the discs: resuming into the same target re-copies nothing. */
  release(): void {
    if (this.target) { this.target.dome.active = false; this.target.detail.active = false; }
    this.target = null;
  }
}
