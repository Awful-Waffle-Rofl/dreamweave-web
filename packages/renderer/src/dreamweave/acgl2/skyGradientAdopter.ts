/**
 * acgl2 sky gradient (M6): the gradient sphere under the sky objects (`SkyboxRenderer.skyMesh`, DreamWeave's own layer, not retail) is DRAWN by acgl2 while acgl2
 * draws the sky objects too.
 *
 * Three keeps everything but the draw: it builds the sphere, places it on the camera and writes its colours every light tick (horizon = fog colour, zenith dimmed by
 * the sun). Once per acgl2 frame this adopter reads that mesh and mirrors it into acgl2's `SkyGradient`: the geometry once per geometry object (copied; a sphere three
 * replaced is copied again), the state (position, top and bottom colour, offset, exponent) every frame. There is no second copy of the rules. Whether the gradient is
 * drawn at all is the caller's (the sky takeover: acgl2 draws the objects above it and three's pre-pass has nothing else to draw).
 *
 * Hand-back is per frame and total, as for the horizon ring: a frame this adopter does not take (acgl2 off, a lost context, `?acgl2sky=0`, an Enhanced sky layer on so
 * three draws the objects above the gradient, the mesh hidden, or a mesh whose shape it cannot mirror: a rotated or scaled mesh, a material without the four uniforms, a
 * geometry with no index) leaves `active` false and the mesh in three's pre-pass, which draws it exactly as before.
 */
import type * as THREE from 'three';

/** The slice of acgl2's `SkyGradient` this reads (checked by shape: the instance comes from a dynamic import). */
export interface SkyGradientTarget {
  active: boolean;
  readonly hasGeometry: boolean;
  setGeometry(positions: ArrayLike<number>, indices: ArrayLike<number>): boolean;
  setState(cx: number, cy: number, cz: number, topR: number, topG: number, topB: number, offset: number, botR: number, botG: number, botB: number, exponent: number): void;
}

export interface SkyGradientSource {
  /** The gradient mesh (`SkyboxRenderer.skyObject`), or null before it exists. */
  mesh(): THREE.Mesh | null;
}

interface ColorLike { r: number; g: number; b: number }
interface NumUniform { value: number }
interface ColorUniform { value: ColorLike }

export class SkyGradientAdopter {
  private target: SkyGradientTarget | null = null;
  /** The geometry object whose copy `target` holds: a different object (a rebuilt sphere) is copied again. */
  private mirrored: THREE.BufferGeometry | null = null;
  private mirroredInto: SkyGradientTarget | null = null;
  /** Debug: geometry copies and frames taken, cumulative. */
  copies = 0;
  taken = 0;

  constructor(private readonly source: SkyGradientSource) {}

  /** The mesh three still draws when acgl2 does not take the gradient (the pre-pass's own child), or null. */
  mesh(): THREE.Mesh | null { return this.source.mesh(); }

  /**
   * One acgl2 frame. `target` is acgl2's gradient (null = hand back). Returns the mesh acgl2 now draws (the caller keeps it out of three's pre-pass) or null when three keeps it.
   * Cheap and allocation-free once the geometry is mirrored.
   */
  frame(target: SkyGradientTarget | null): THREE.Mesh | null {
    const mesh = this.source.mesh();
    if (!target || !mesh || !mesh.visible) { this.release(); return null; }
    const mat = mesh.material as THREE.ShaderMaterial | undefined;
    const u = mat?.uniforms as Record<string, unknown> | undefined;
    const top = u?.topColor as ColorUniform | undefined;
    const bottom = u?.bottomColor as ColorUniform | undefined;
    const offset = u?.offset as NumUniform | undefined;
    const exponent = u?.exponent as NumUniform | undefined;
    const geo = mesh.geometry;
    const pos = geo.getAttribute('position');
    const index = geo.getIndex();
    const s = mesh.scale, q = mesh.quaternion;
    // A mesh the shader cannot reproduce stays on three: only a plain translated unit sphere (what SkyboxRenderer builds).
    if (!top || !bottom || !offset || !exponent || !pos || pos.itemSize !== 3 || !index
      || s.x !== 1 || s.y !== 1 || s.z !== 1 || q.x !== 0 || q.y !== 0 || q.z !== 0 || q.w !== 1) { this.release(); return null; }
    if (this.mirrored !== geo || this.mirroredInto !== target || !target.hasGeometry) {
      if (!target.setGeometry(pos.array as ArrayLike<number>, index.array as ArrayLike<number>)) { this.mirrored = null; this.release(); return null; }
      this.mirrored = geo; this.mirroredInto = target; this.copies++;
    }
    const p = mesh.position, t = top.value, b = bottom.value;
    target.setState(p.x, p.y, p.z, t.r, t.g, t.b, offset.value, b.r, b.g, b.b, exponent.value);
    target.active = true;
    this.target = target;
    this.taken++;
    return mesh;
  }

  /** Hand the gradient back to three (a frame acgl2 does not draw the sky, or the knob is off). Keeps the geometry copy: resuming into the same target re-copies nothing. */
  release(): void {
    if (this.target) this.target.active = false;
    this.target = null;
  }
}
