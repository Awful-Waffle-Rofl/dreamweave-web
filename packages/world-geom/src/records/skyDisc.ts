/**
 * The sky disc record (C4-sk layer 1): the retail sun and the moons of the day group in force, as the host's sky draws and measures them. `SkyboxRenderer` is the one writer: it builds the
 * entries when it builds a day group's sky objects (from the DAT, through `ModelRenderer.skyDisc`, no three mesh) and updates their per-frame state with the same evaluator acgl2's sky
 * pass runs (world-geom `SkyObjectsFrame`). Readers: the Enhanced `skydetail` feature (the source image each disc bakes from) and the sun aim (the disc's direction and arc window).
 * acgl2 draws the discs itself (`SkyPass`); nothing here is drawn. Three-free: no THREE type, no renderer import.
 *
 * A disc is the sun (GfxObj 0x01001348) or a moon (0x01001f67 Moon A, 0x01001f6a Moon B) among the day group's sky objects. The record holds no three object: its `centre` is the box centre of
 * the GfxObj's vertices in the object's own space (three's bounding-sphere centre of its sub-meshes, which share one position buffer), and `image` is the RGBA8 of the disc's textured
 * surface (the bake input).
 *
 * `epoch` steps whenever the entries are rebuilt (a day group change, a rebuild, a dispose), so a reader that caches by the record can tell. Written in place: a frame allocates nothing.
 */

/** The sun's GfxObj. */
export const SKY_SUN_GFX_ID = 0x01001348;
/** The moons' GfxObjs: Moon A, Moon B (the skydetail bake parameters are keyed by these, tests pin that). */
export const SKY_MOON_GFX_IDS: readonly number[] = Object.freeze([0x01001f67, 0x01001f6a]);

/** What a GfxObj is among the sky's discs, or null when it is not one. */
export function skyDiscKind(gfxId: number): 'sun' | 'moon' | null {
  if (gfxId === SKY_SUN_GFX_ID) return 'sun';
  return SKY_MOON_GFX_IDS.indexOf(gfxId) >= 0 ? 'moon' : null;
}

/** The sky set is drawn at 1/4 size about the camera (world-geom skyFrame.ts SKY_OBJ_SCALE; the sky-frame test pins that these equal it). */
export const SKY_DISC_SCALE = 1 / 4;
/** The sky group's offset off the eye plane (skyFrame.ts SKY_GROUP_EPS_X / SKY_GROUP_EPS_Z). */
export const SKY_DISC_EPS_X = 1.13;
export const SKY_DISC_EPS_Z = 0.61;

/** A decoded RGBA8 image. */
export interface SkyDiscImage {
  readonly width: number;
  readonly height: number;
  /** `width * height * 4` bytes. Never edited. */
  readonly data: Uint8Array;
}

export interface SkyDisc {
  readonly gfxId: number;
  readonly kind: 'sun' | 'moon';
  /** The object's index in the day group's sky objects. */
  readonly index: number;
  /** The object's arc window in day phase (SkyObject beginTime / endTime; 0, 0 = always). */
  readonly begin: number;
  readonly end: number;
  /** The disc's centre in the object's own space (the renderer's Y-up axes), before the 1/4 scale. */
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  /** The source image of the disc's textured surface (a moon's is its non-additive one), or null when it has none or it did not decode. */
  readonly image: SkyDiscImage | null;
  /** Drawn this frame: not hidden by the draw state, not fully translucent, inside its arc window. */
  shown: boolean;
  /** The object's rotation this frame, radians about Y then Z (an arc object turns about Z alone). */
  rotY: number;
  rotZ: number;
  /** The object's position relative to the viewer this frame, already scaled by SKY_DISC_SCALE. */
  posX: number;
  posY: number;
  posZ: number;
}

export interface SkyDiscRecord {
  /** The discs of the sky in force; `discs.length` is the count. Replaced (not edited) when the sky is rebuilt. */
  discs: readonly SkyDisc[];
  epoch: number;
}

export function createSkyDiscRecord(): SkyDiscRecord {
  return { discs: [], epoch: 0 };
}

/** The shared record the sky renderer writes and the skydetail feature and the sun aim read. */
export const skyDiscs: SkyDiscRecord = createSkyDiscRecord();

/** Replace the record's discs (a sky rebuild); `[]` clears. */
export function setSkyDiscs(r: SkyDiscRecord, discs: readonly SkyDisc[]): void {
  r.discs = discs;
  r.epoch++;
}

/** The first disc of `kind`, or null. */
export function findSkyDisc(r: SkyDiscRecord, kind: 'sun' | 'moon'): SkyDisc | null {
  const d = r.discs;
  for (let i = 0; i < d.length; i++) if (d[i].kind === kind) return d[i];
  return null;
}

/**
 * The direction from the viewer to the disc's centre as the sky draws it this frame (unit; the renderer's axes: x east, y up, z north), written to `out[0..2]`. The centre goes through
 * the 1/4 scale, the object's rotation (Ry * Rz) and its viewer-relative position, then the sky group's small offset off the eye plane, so a raised viewer sees the disc lower (the
 * object's origin sits at ground level). False when the disc sits on the viewer.
 */
export function skyDiscDirection(d: SkyDisc, out: { [i: number]: number }): boolean {
  const k = SKY_DISC_SCALE;
  const lx = d.cx * k, ly = d.cy * k, lz = d.cz * k;
  const cz = Math.cos(d.rotZ), sz = Math.sin(d.rotZ), cy = Math.cos(d.rotY), sy = Math.sin(d.rotY);
  // Rz first, then Ry.
  const rx = cz * lx - sz * ly, ry = sz * lx + cz * ly, rz = lz;
  const x = cy * rx + sy * rz + d.posX + SKY_DISC_EPS_X;
  const y = ry + d.posY;
  const z = -sy * rx + cy * rz + d.posZ + SKY_DISC_EPS_Z;
  const len = Math.sqrt(x * x + y * y + z * z);
  if (!(len > 0)) return false;
  out[0] = x / len; out[1] = y / len; out[2] = z / len;
  return true;
}
