/**
 * acgl2 world markers (M6): the DreamWeave world-space markers - the quest glyphs, the pin and Nav beams with their ground pools and labels, Patrol's rings and route ribbon, Nav Lines -
 * are DRAWN by acgl2 (`Acgl2.markers`, after the alpha pass); three draws none of them.
 *
 * THE RECORD: every overlay is three-free. It builds its meshes and label canvases itself and writes them (defs, versioned) and its per-frame item list into a `MarkerRecord`
 * (packages/world-geom/src/records/markers.ts, whose header documents the writer API each overlay uses). This adopter only COPIES the record into acgl2's MarkerPass once per
 * frame: removals, changed mesh and texture defs (by version counter), then the item list. A frame it does not take (acgl2 off, a lost context) leaves `active` false.
 *
 * What the overlays bake into their data (the copy loop moves it as it is):
 *  - colour: LINEAR r, g, b times the vertex colours, encoded once at the end (shaders/marker.ts); `a` is the opacity.
 *  - blend: additive (the beams, pools, ring), normal alpha (labels, patrol), opaque (the quest glyph and its outline). Depth test on, depth write only for opaque.
 *  - cull: none, back, front (the quest outline shell); the far beam's far-plane depth (`far`) and Patrol's polygon offset (`offsetFactor/Units`).
 *  - sprites: the canvas the label was drawn on, uploaded as a texture; a sprite's size is its scale in metres.
 *  - the world camera mirrors x, so the quest glyph's mirror is baked into its mesh (x negated, winding reversed) and the item's scale is positive; Patrol's rings are built flat.
 */
import {
  MARKER_QUAD, BLEND_NORMAL, BLEND_ADDITIVE, BLEND_OPAQUE, SHADE_COLOR, SHADE_MATCAP, SHADE_SPRITE, CULL_NONE, CULL_BACK, CULL_FRONT,
  SHADE_LIT, DEPTH_DEFAULT, DEPTH_WRITE, DEPTH_OFF,
  MarkerRecord, type MarkerItemRec,
} from '@ac/world-geom/records/markers.js';

/** The constants of acgl2's `world/Markers.ts`, owned by the record (the acgl2 module is loaded lazily; tests/verify-acgl2-markers.ts pins them equal). */
export { MARKER_QUAD, BLEND_NORMAL, BLEND_ADDITIVE, BLEND_OPAQUE, SHADE_COLOR, SHADE_MATCAP, SHADE_SPRITE, CULL_NONE, CULL_BACK, CULL_FRONT, SHADE_LIT, DEPTH_DEFAULT, DEPTH_WRITE, DEPTH_OFF };

/** The item `MarkerTarget.next()` hands out (acgl2's `MarkerItem`, restated structurally: this package never imports the module at load). */
/** `depth` is optional here: acgl2's `MarkerItem` has it only once PR #605 lands, and the copy loop writes it only when the target item has the field. */
export type MarkerItemShape = Omit<MarkerItemRec, 'depth'> & { depth?: number };

/** The slice of acgl2's `MarkerPass` this reads (checked by shape: the instance comes from a dynamic import). */
export interface MarkerTarget {
  active: boolean;
  defineMesh(id: number, positions: ArrayLike<number>, indices: ArrayLike<number>, normals?: ArrayLike<number> | null, colors?: ArrayLike<number> | null, dynamic?: boolean): boolean;
  removeMesh(id: number): boolean;
  defineTexture(id: number, source: unknown): boolean;
  removeTexture(id: number): boolean;
  begin(): void;
  next(): MarkerItemShape;
}

export class MarkerAdopter {
  private target: MarkerTarget | null = null;
  /** The last target handed a frame: a dispose while released still frees its copy. */
  private last: MarkerTarget | null = null;
  /** Items queued last frame, meshes and textures defined, cumulative (debug). */
  items = 0;
  defined = 0;
  textureUploads = 0;

  constructor(readonly record: MarkerRecord = new MarkerRecord()) {}

  /** Number of items handed to acgl2 last frame. */
  get adopted(): number { return this.items; }

  /**
   * Once per frame acgl2 draws, after the overlays moved their meshes (the frame loop) and before acgl2's `drawAlpha`. `target` null is `release()`. Returns how many items were queued.
   */
  frame(target: MarkerTarget | null): number {
    if (target === null) { this.release(); return 0; }
    const rec = this.record;
    if (this.target !== target) {
      if (this.target) this.target.active = false;
      // A new target holds nothing: the record's defs are copied to it again (ids stay).
      if (this.last !== target) rec.invalidate();
      this.target = target; this.last = target;
    }
    // The record already holds what every overlay wrote this frame.
    const n = this.copy(target);
    target.active = n > 0;
    this.items = n;
    return n;
  }

  /** The copy loop: removals, changed mesh and texture defs, then the item list, from the record into acgl2. The record's item list is cleared after (a frame nobody adopts cannot grow it). */
  private copy(t: MarkerTarget): number {
    const rec = this.record;
    this.flushRemovals(t);
    const meshes = rec.meshDefs;
    for (let i = 0; i < meshes.length; i++) {
      const d = meshes[i];
      if (d.pushed === d.version) continue;
      d.pushed = d.version;
      if (t.defineMesh(d.id, d.positions, d.indices, d.normals, d.colors, d.dynamic)) this.defined++;
    }
    const texes = rec.textureDefs;
    for (let i = 0; i < texes.length; i++) {
      const d = texes[i];
      if (d.pushed === d.version) continue;
      d.pushed = d.version;
      if (t.defineTexture(d.id, d.source)) this.textureUploads++;
    }
    const n = rec.itemCount, src = rec.items;
    t.begin();
    for (let i = 0; i < n; i++) {
      const a = src[i], b = t.next();
      b.mesh = a.mesh; b.x = a.x; b.y = a.y; b.z = a.z; b.yaw = a.yaw;
      b.sx = a.sx; b.sy = a.sy; b.sz = a.sz;
      b.r = a.r; b.g = a.g; b.b = a.b; b.a = a.a;
      b.blend = a.blend; b.shade = a.shade; b.tex = a.tex; b.cull = a.cull; b.far = a.far;
      if (b.depth !== undefined) b.depth = a.depth;
      b.offsetFactor = a.offsetFactor; b.offsetUnits = a.offsetUnits; b.order = a.order; b.count = a.count;
    }
    rec.begin();
    return n;
  }

  private flushRemovals(t: MarkerTarget | null): void {
    const rec = this.record;
    if (t === null) return;
    for (let id = rec.drainRemovedMesh(); id >= 0; id = rec.drainRemovedMesh()) t.removeMesh(id);
    for (let id = rec.drainRemovedTexture(); id >= 0; id = rec.drainRemovedTexture()) t.removeTexture(id);
  }

  /** acgl2 stops drawing the markers. Its copies stay (the next adopting frame checks each def's version). */
  release(): void {
    if (this.target) this.target.active = false;
    this.target = null;
    this.items = 0;
    this.record.begin();
  }
}
