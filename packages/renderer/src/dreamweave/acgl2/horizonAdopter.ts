/**
 * acgl2 horizon ring (M6): the DreamWeave Enhanced horizon ring that three.js builds (`dreamweave/gfx/horizon`) is DRAWN by acgl2.
 *
 * The three-side installer keeps everything but the draw: which sectors exist, when each is (re)built, the retry for pending blocks, the fog reach it
 * publishes to haze, the preset gate (Medium and up), the hide in map view, sealed interiors and arrivals. Its sectors are three Meshes under one plain root
 * (`HORIZON_ROOT_NAME`) that is visible only between the hook's `before` and `after`. There is no second simulation: once per acgl2 frame this adopter walks
 * that root and mirrors its meshes into acgl2's `HorizonRing` - a mesh seen for the first time, or one whose geometry object was replaced (a rebuilt sector),
 * is copied across; a mesh that left the root is dropped - and tells acgl2 to draw them (`active`). The root is then left out of three's main pass (the
 * caller hides it for that pass, as it does the ported roots), so nothing is drawn twice.
 *
 * Hand-back is per frame and total, as for the world particles: a frame this adopter does not take (acgl2 off, a lost context, an indoor view with no
 * cell feed, `?acgl2horizon=0` / `knobs.horizon` false, the root hidden by the installer, the `horizonProbe` debug material, a sector acgl2 cannot take)
 * leaves `active` false and the root visible to three, which draws its own ring exactly as before.
 *
 * Differences from three's draw (README "Horizon ring"): acgl2's lighting is the landscape sum only (no hemisphere tint, HDR ceiling or light set, none of
 * which acgl2's terrain takes either), and the fog is the haze colour from the same sky probe cube the three programs sample.
 */
import type * as THREE from 'three';
import { HAZE_STEP } from '../gfx/haze/index.js';

/** The slice of acgl2's `HorizonRing` this reads (checked by shape: the instance comes from a dynamic import). */
export interface HorizonRingTarget {
  active: boolean;
  set(key: number, positions: ArrayLike<number>, normals: ArrayLike<number>, colors: ArrayLike<number>, indices: ArrayLike<number>): boolean;
  remove(key: number): boolean;
  setHaze(cube: WebGLTexture | null, kOn: number, probe: boolean): void;
}

/** Where the live ring comes from. */
export interface HorizonSource {
  /** The ring's root Object3D (`HORIZON_ROOT_NAME`), or null before the installer made it. */
  root(): THREE.Object3D | null;
  /** The GL texture three holds for a three texture (its `__webglTexture`), or null while none exists yet. */
  glTexture(tex: THREE.Texture): WebGLTexture | null;
}

interface Entry { mesh: THREE.Mesh; key: number; geo: THREE.BufferGeometry | null; seen: number }

const hazeU = HAZE_STEP.uniforms as unknown as Record<string, { value: unknown }>;

export class HorizonAdopter {
  private target: HorizonRingTarget | null = null;
  /** The target whose copies `entries` describes: a hand-back keeps them, so the same target resuming skips the full re-copy (its idle GPU objects are its own to free). */
  private mirroredInto: HorizonRingTarget | null = null;
  private readonly entries: Entry[] = [];
  private readonly byMesh = new Map<THREE.Object3D, Entry>();
  private epoch = 0;
  private nextKey = 1;
  /** Sectors acgl2 refused (a shape it cannot take): while any exists three keeps the whole ring. */
  private bad = 0;
  /** Debug: sectors mirrored and uploads made, cumulative. */
  mirrored = 0;
  uploads = 0;

  constructor(private readonly source: HorizonSource) {}

  /** Number of sectors acgl2 holds for the ring now. */
  get sectors(): number { return this.entries.length; }

  /**
   * Once per frame acgl2 draws, after three's horizon hook ran (the root's visibility is this frame's) and before acgl2's `drawOpaque`. `target` null (acgl2
   * has no ring, or the knob is off) is `release()`. Returns the root three must leave out of its main pass, or null when three draws the ring (or there is none).
   */
  frame(target: HorizonRingTarget | null): THREE.Object3D | null {
    if (target === null) { this.release(); return null; }
    if (this.target !== target) {
      if (this.target) this.target.active = false;
      if (this.mirroredInto !== target) this.forget(); // a different instance starts empty: copy everything again
      this.target = target; this.mirroredInto = target;
    }
    const root = this.source.root();
    if (root === null || root.parent === null || !root.visible) { target.active = false; return null; }
    const kids = root.children;
    this.epoch++;
    let bad = 0;
    for (let i = 0; i < kids.length; i++) {
      const mesh = kids[i] as THREE.Mesh;
      // The `horizonProbe` debug switch swaps in a flat magenta MeshBasicMaterial: that is three's to draw.
      if ((mesh.material as THREE.Material).type === 'MeshBasicMaterial') { bad++; continue; }
      let e = this.byMesh.get(mesh);
      if (e === undefined) {
        e = { mesh, key: this.nextKey++, geo: null, seen: 0 };
        this.byMesh.set(mesh, e);
        this.entries.push(e);
      }
      e.seen = this.epoch;
      const geo = mesh.geometry;
      if (e.geo !== geo) {
        if (!this.mirror(e, geo)) bad++;
        else e.geo = geo;
      }
    }
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (e.seen === this.epoch) continue;
      target.remove(e.key);
      this.byMesh.delete(e.mesh);
      this.entries[i] = this.entries[this.entries.length - 1];
      this.entries.pop();
    }
    this.bad = bad;
    if (bad > 0) { target.active = false; return null; }
    const cube = hazeU.dwHazeCube.value as THREE.Texture | null;
    const gl = cube ? this.source.glTexture(cube) : null;
    target.setHaze(gl, (hazeU.dwHazeK.value as number) * (hazeU.dwHazeOn.value as number), (hazeU.dwHazeProbe.value as number) > 0.5);
    target.active = kids.length > 0;
    return kids.length > 0 ? root : null;
  }

  private mirror(e: Entry, geo: THREE.BufferGeometry): boolean {
    const pos = geo.getAttribute('position'), nrm = geo.getAttribute('normal'), col = geo.getAttribute('color'), idx = geo.index;
    if (!pos || !nrm || !col || !idx || pos.itemSize !== 3 || nrm.itemSize !== 3 || col.itemSize !== 3) return false;
    const ok = this.target!.set(e.key, pos.array, nrm.array, col.array, idx.array);
    if (ok) { this.mirrored++; this.uploads++; }
    return ok;
  }

  /** Hand every sector back to three: acgl2 stops drawing the ring. Its copies stay (the next adopting frame checks each sector's geometry identity; a sector that left the root meanwhile is removed then). */
  release(): void {
    if (this.target) this.target.active = false;
    this.target = null;
  }

  /** Forget what was mirrored (the next target has none of it). */
  private forget(): void {
    for (let i = 0; i < this.entries.length; i++) this.entries[i].geo = null;
  }
}
