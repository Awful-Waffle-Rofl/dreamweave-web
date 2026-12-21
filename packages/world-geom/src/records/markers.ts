/**
 * The marker record: what acgl2's MarkerPass (packages/acgl2/src/world/Markers.ts) consumes, as three-free data. DreamWeave's world-space overlays (quest glyphs, pin and Nav
 * beams, Nav Lines, Patrol, nametags) WRITE it; `dreamweave/acgl2/markerAdopter.ts` COPIES it into MarkerPass once per acgl2 frame. Nothing else reads it.
 *
 * THE WRITER API (the only interface an overlay touches; every method is also what `MarkerPass` offers, so a record is a drop-in `MarkerWriter`):
 *
 *   Ids.   `allocMeshId()` / `allocTextureId()` hand out ids no other overlay holds (ids are positive; MARKER_QUAD = -1 is the built-in camera-facing quad). Allocate once, keep it.
 *
 *   Meshes (long-lived; define when the geometry changes, never per frame):
 *     `defineMesh(id, positions, indices, normals?, colors?, dynamic?)`  float triples + triangle indices wound for three's UNMIRRORED right-handed view (MarkerPass swaps them).
 *        The record KEEPS THE ARRAYS (no copy): hand over arrays you will not mutate, or call `touchMesh(id)` after you rewrite them in place. Calling again with the same id
 *        replaces the mesh. Returns false (and drops the mesh) for unusable data. `dynamic` marks a buffer rewritten often.
 *     `touchMesh(id)` / `removeMesh(id)` / `hasMesh(id)`.
 *     Positions are floats: put the mesh's origin in the ITEM (x, y, z are f64) and keep the vertices relative to it, so a far-from-origin route keeps its precision.
 *
 *   Textures (a canvas or raw RGBA8; straight alpha):
 *     `defineTexture(id, source)`  `source` is anything with a positive `width` and `height` (a canvas, an image, or `{width, height, data}`); kept, not copied.
 *     `touchTexture(id)`           the canvas was redrawn in place: bumps the version so acgl2 re-uploads. `defineTexture` with the same id also bumps it.
 *     `removeTexture(id)` / `hasTexture(id)`.
 *
 *   Items (per FRAME; the list is rebuilt every frame by whoever draws a marker, no allocation after warm-up):
 *     `begin()`  clears the list (the frame loop calls it once at the top of a frame; the adopter clears it again after copying, so a frame nobody adopts cannot grow it).
 *     `next()`   returns a reused item reset to defaults (mesh = MARKER_QUAD, scale 1, tint 1, opaque-white, no tex): set the fields you need, call nothing else.
 *     An item names a mesh (or MARKER_QUAD), a world position (f64) and yaw about +Y, a scale, a linear tint and opacity, a blend, a shade, a texture, cull, the far-plane flag,
 *     a polygon offset, a renderOrder and a drawRange count. Colours are LINEAR (a THREE.Color's r, g, b; vertex colours are linear too). An item whose mesh or texture is
 *     missing is skipped by acgl2, not an error.
 *
 * Reader side (the adopter only): `meshDefs`, `textureDefs`, `items` + `itemCount`, `drainRemovedMeshes`/`drainRemovedTextures`, `invalidate()`. Each def carries a `version`
 * the writer bumps and a `pushed` field the adopter owns (the version it last copied; -1 = not copied to the current target).
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory.
 */

/** The built-in camera-facing quad's mesh id (never an allocated id). */
export const MARKER_QUAD = -1;
export const BLEND_NORMAL = 0, BLEND_ADDITIVE = 1, BLEND_OPAQUE = 2;
export const SHADE_COLOR = 0, SHADE_MATCAP = 1, SHADE_SPRITE = 2, SHADE_LIT = 3;
export const CULL_NONE = 0, CULL_BACK = 1, CULL_FRONT = 2;
/** `depth`: the blend's own rule (opaque writes, the rest only test), a blended item that also writes, or neither test nor write. Values match acgl2's MARKER_DEPTH_* (PR #605). */
export const DEPTH_DEFAULT = 0, DEPTH_WRITE = 1, DEPTH_OFF = 2;
/** `MarkerItemRec.soft`: no fade (the hard depth-tested edge), a soft particle fade, or a ground DECAL (the pass draws it with the depth test off and a depth window; acgl2 shaders/softDepth.ts). */
export const SOFT_NONE = 0, SOFT_FADE = 1, SOFT_DECAL = 3;

/** One item of this frame (MarkerPass's MarkerItem, field for field). */
export interface MarkerItemRec {
  mesh: number;
  x: number; y: number; z: number; yaw: number;
  sx: number; sy: number; sz: number;
  r: number; g: number; b: number; a: number;
  blend: number; shade: number; tex: number; cull: number;
  far: boolean;
  /** DEPTH_*. */
  depth: number;
  offsetFactor: number; offsetUnits: number;
  order: number;
  count: number;
  /** Soft glow edges: 1 = fade the item's alpha where it sinks into the opaque world (a ground decal; MarkerItem.soft). Absent or 0: the hard depth-tested edge. */
  soft?: number;
}

/** A texture's pixels: a canvas or image, or raw RGBA8 bytes. Structural, so this file needs no DOM types. */
export interface MarkerTextureSourceRec { readonly width: number; readonly height: number; readonly data?: Uint8Array }

export interface MarkerMeshDef {
  readonly id: number;
  positions: ArrayLike<number>;
  indices: ArrayLike<number>;
  normals: ArrayLike<number> | null;
  colors: ArrayLike<number> | null;
  dynamic: boolean;
  /** Bumped by every `defineMesh` / `touchMesh`. */
  version: number;
  /** Adopter-owned: the `version` last copied to the current target, -1 = none. */
  pushed: number;
}

export interface MarkerTextureDef {
  readonly id: number;
  source: MarkerTextureSourceRec;
  /** Bumped by every `defineTexture` / `touchTexture` (a canvas redrawn in place). */
  version: number;
  pushed: number;
}

/** The writer surface (`MarkerPass` has the same methods, minus the id allocators). */
export interface MarkerWriter {
  defineMesh(id: number, positions: ArrayLike<number>, indices: ArrayLike<number>, normals?: ArrayLike<number> | null, colors?: ArrayLike<number> | null, dynamic?: boolean): boolean;
  removeMesh(id: number): boolean;
  defineTexture(id: number, source: unknown): boolean;
  removeTexture(id: number): boolean;
  begin(): void;
  next(): MarkerItemRec;
}

function resetItem(it: MarkerItemRec): MarkerItemRec {
  it.mesh = MARKER_QUAD; it.x = it.y = it.z = it.yaw = 0; it.sx = it.sy = it.sz = 1;
  it.r = it.g = it.b = it.a = 1; it.blend = BLEND_NORMAL; it.shade = SHADE_COLOR; it.tex = -1; it.cull = CULL_NONE;
  it.far = false; it.depth = DEPTH_DEFAULT; it.offsetFactor = it.offsetUnits = 0; it.order = 0; it.count = 0; it.soft = 0;
  return it;
}

function newItem(): MarkerItemRec {
  return resetItem({} as MarkerItemRec);
}

export class MarkerRecord implements MarkerWriter {
  /** Dense lists (the adopter walks them with an index loop: no iterator, no closure). */
  readonly meshDefs: MarkerMeshDef[] = [];
  readonly textureDefs: MarkerTextureDef[] = [];
  readonly items: MarkerItemRec[] = [];
  itemCount = 0;
  private readonly meshIndex = new Map<number, number>();
  private readonly textureIndex = new Map<number, number>();
  private removedMeshes: number[] = [];
  private removedTextures: number[] = [];
  private nextMeshId = 1;
  private nextTextureId = 1;

  allocMeshId(): number { return this.nextMeshId++; }
  allocTextureId(): number { return this.nextTextureId++; }

  // ---- meshes ---------------------------------------------------------------------------------------------------------------------------------

  defineMesh(id: number, positions: ArrayLike<number>, indices: ArrayLike<number>, normals?: ArrayLike<number> | null, colors?: ArrayLike<number> | null, dynamic = false): boolean {
    if (id === MARKER_QUAD) return false;
    const n = (positions.length / 3) | 0;
    if (n === 0 || indices.length === 0 || indices.length % 3 !== 0 || (normals && normals.length < n * 3) || (colors && colors.length < n * 3)) { this.removeMesh(id); return false; }
    const at = this.meshIndex.get(id);
    if (at !== undefined) {
      const d = this.meshDefs[at];
      d.positions = positions; d.indices = indices; d.normals = normals ?? null; d.colors = colors ?? null; d.dynamic = dynamic; d.version++;
    } else {
      this.meshIndex.set(id, this.meshDefs.length);
      this.meshDefs.push({ id, positions, indices, normals: normals ?? null, colors: colors ?? null, dynamic, version: 0, pushed: -1 });
    }
    return true;
  }

  /** The arrays of mesh `id` were rewritten in place: acgl2 re-copies them. False for an unknown id. */
  touchMesh(id: number): boolean {
    const at = this.meshIndex.get(id);
    if (at === undefined) return false;
    this.meshDefs[at].version++;
    return true;
  }

  removeMesh(id: number): boolean {
    const at = this.meshIndex.get(id);
    if (at === undefined) return false;
    const d = this.meshDefs[at];
    if (d.pushed >= 0) this.removedMeshes.push(id);
    const last = this.meshDefs.pop()!;
    this.meshIndex.delete(id);
    if (last !== d) { this.meshDefs[at] = last; this.meshIndex.set(last.id, at); }
    return true;
  }

  hasMesh(id: number): boolean { return this.meshIndex.has(id); }

  // ---- textures -------------------------------------------------------------------------------------------------------------------------------

  defineTexture(id: number, source: unknown): boolean {
    const s = source as MarkerTextureSourceRec | null | undefined;
    if (!s || !((s.width ?? 0) > 0 && (s.height ?? 0) > 0)) { this.removeTexture(id); return false; }
    const at = this.textureIndex.get(id);
    if (at !== undefined) {
      const d = this.textureDefs[at];
      d.source = s; d.version++;
    } else {
      this.textureIndex.set(id, this.textureDefs.length);
      this.textureDefs.push({ id, source: s, version: 0, pushed: -1 });
    }
    return true;
  }

  /** The source of texture `id` was redrawn in place: acgl2 re-uploads it. False for an unknown id. */
  touchTexture(id: number): boolean {
    const at = this.textureIndex.get(id);
    if (at === undefined) return false;
    this.textureDefs[at].version++;
    return true;
  }

  removeTexture(id: number): boolean {
    const at = this.textureIndex.get(id);
    if (at === undefined) return false;
    const d = this.textureDefs[at];
    if (d.pushed >= 0) this.removedTextures.push(id);
    const last = this.textureDefs.pop()!;
    this.textureIndex.delete(id);
    if (last !== d) { this.textureDefs[at] = last; this.textureIndex.set(last.id, at); }
    return true;
  }

  hasTexture(id: number): boolean { return this.textureIndex.has(id); }

  // ---- items ----------------------------------------------------------------------------------------------------------------------------------

  begin(): void { this.itemCount = 0; }

  next(): MarkerItemRec {
    if (this.itemCount === this.items.length) this.items.push(newItem());
    return resetItem(this.items[this.itemCount++]);
  }

  // ---- reader side (the adopter) ---------------------------------------------------------------------------------------------------------------

  /** Pop one removed mesh id the current target still holds (-1 when none): a loop, not a callback, so draining allocates nothing. */
  drainRemovedMesh(): number { return this.removedMeshes.length > 0 ? this.removedMeshes.pop()! : -1; }
  drainRemovedTexture(): number { return this.removedTextures.length > 0 ? this.removedTextures.pop()! : -1; }

  /** A new target holds nothing: every def is copied again, and removals owed to the old target are dropped. */
  invalidate(): void {
    for (let i = 0; i < this.meshDefs.length; i++) this.meshDefs[i].pushed = -1;
    for (let i = 0; i < this.textureDefs.length; i++) this.textureDefs[i].pushed = -1;
    this.removedMeshes.length = 0; this.removedTextures.length = 0;
  }
}
