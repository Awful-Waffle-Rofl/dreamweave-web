/**
 * acgl2 world markers (M6): the DreamWeave world-space markers - the quest glyphs, the pin and Nav beams with their ground pools and labels, Patrol's rings and route ribbon -
 * are DRAWN by acgl2 (`Acgl2.markers`, after the alpha pass) instead of by three.js, with no three overlay pass.
 *
 * The overlay classes (QuestMarkerOverlay, PinBeamOverlay, NavWaypointOverlay, PatrolMarkerOverlay) keep ALL their logic: which marker exists, where, how big, which colour, which
 * label text. They keep building their three meshes and moving them every frame, exactly as when three draws them; only the DRAWING moves. Once per acgl2 frame this adopter reads
 * what those meshes say (position, scale, yaw, material colour and opacity, the label canvas) and queues it into acgl2 as plain numbers (`MarkerTarget.next()`). A frame this adopter
 * does not take (acgl2 off, a lost context, a marker whose geometry acgl2 cannot take) leaves `active` false / that marker absent.
 *
 * THE RECORD: the overlays do not talk to acgl2. Everything they queue (meshes, textures, the per-frame item list) goes into a three-free `MarkerRecord`
 * (packages/world-geom/src/records/markers.ts, whose header documents the writer API each overlay uses), and this adopter ends each frame with a COPY LOOP from the record into
 * acgl2's MarkerPass: changed mesh and texture defs (by version counter), removals, then the item list. Overlays that have moved off three (Nav Lines) write the record directly;
 * the four three-based overlays are still read by this adopter and written into the same record, until each moves.
 *
 * What the conversion carries over from the three materials (and where it matters):
 *  - colour: `material.color` (LINEAR, as THREE.Color holds it) times the vertex colours, encoded once at the end (shaders/marker.ts). Opacity: `material.opacity`.
 *  - blend: additive (the beams, pools, ring), normal alpha (labels, patrol), opaque (the quest glyph and its outline). Depth test on, depth write only for opaque.
 *  - cull: DoubleSide none, FrontSide back, BackSide front (the quest outline shell).
 *  - the far beam's far-plane depth (`material.userData.pinFarDepth`) and Patrol's polygon offset (`material.polygonOffsetFactor/Units`).
 *  - sprites: the canvas the label was drawn on, uploaded as a texture; a sprite's size is its scale in metres.
 *  - the quest glyph: three mirrors the glyph once (`inner.scale.x < 0`) for the mirrored world camera; acgl2's view already carries the mirror, so the mirror is BAKED into the
 *    mesh data here (x negated, winding reversed) and the item's scale is positive.
 *  - Patrol's rings lie flat through a mesh rotation of -90 degrees about X: baked into the mesh data too.
 */
import * as THREE from 'three';
import { PIN_FAR_DEPTH_KEY, PIN_SLOT_COUNT, type PinBeamOverlay } from '../pins/PinBeamOverlay.js';
import type { NavWaypointOverlay } from '../nav/NavWaypointOverlay.js';
import type { PatrolMarkerOverlay } from '../autoplay/PatrolMarkerOverlay.js';
import type { QuestMarkerOverlay, QuestMarkerView } from '../quests/QuestMarkerOverlay.js';
import {
  MARKER_QUAD, BLEND_NORMAL, BLEND_ADDITIVE, BLEND_OPAQUE, SHADE_COLOR, SHADE_MATCAP, SHADE_SPRITE, CULL_NONE, CULL_BACK, CULL_FRONT,
  SHADE_LIT, DEPTH_DEFAULT, DEPTH_WRITE, DEPTH_OFF,
  MarkerRecord, type MarkerItemRec, type MarkerWriter,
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

/** The overlays (getters: main.ts builds them after the frame hook is installed). */
export interface MarkerSources {
  quest(): QuestMarkerOverlay | null;
  pins(): PinBeamOverlay | null;
  nav(): NavWaypointOverlay | null;
  patrol(): PatrolMarkerOverlay | null;
}

/** How a geometry is handed over: as built, mirrored in x with the winding reversed (the quest glyph), or turned -90 degrees about X (a ring built in the XY plane). */
const V_PLAIN = 0, V_MIRROR_X = 1, V_FLAT_X = 2;
type Variant = 0 | 1 | 2;

/** A plain (non-interleaved) attribute or none: interleaved ones carry no version of their own and are not taken (the overlays build plain ones). */
const isPlain = (a: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined): a is THREE.BufferAttribute | undefined => a === undefined || (a as THREE.BufferAttribute).isBufferAttribute === true;

interface MeshRec { id: number; version: number; indexVersion: number; ok: boolean }
interface TexRec { id: number; version: number }

export class MarkerAdopter {
  private target: MarkerTarget | null = null;
  /** The last target handed a frame: a dispose while released still frees its copy. */
  private last: MarkerTarget | null = null;
  private readonly meshes = new Map<THREE.BufferGeometry, [MeshRec | undefined, MeshRec | undefined, MeshRec | undefined]>();
  private readonly textures = new Map<THREE.Texture, TexRec>();
  /** Geometries and textures this adopter already listens to for `dispose` (one listener each, however often a record is re-made after a dispose). */
  private readonly meshListened = new WeakSet<THREE.BufferGeometry>();
  private readonly texListened = new WeakSet<THREE.Texture>();
  /** Items queued last frame, meshes and textures defined, cumulative (debug). */
  items = 0;
  defined = 0;
  textureUploads = 0;

  constructor(private readonly src: MarkerSources, readonly record: MarkerRecord = new MarkerRecord()) {}

  /** Number of three objects handed to acgl2 last frame. */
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
    // The three-based overlays write their items now; the record's list already holds what the record-native overlays (Nav Lines) wrote this frame.
    const quest = this.src.quest(), pins = this.src.pins(), nav = this.src.nav(), patrol = this.src.patrol();
    if (quest) this.quest(rec, quest);
    if (pins) this.pins(rec, pins);
    if (nav) this.nav(rec, nav);
    if (patrol) this.patrol(rec, patrol);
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

  // ---- meshes and textures -------------------------------------------------------------------------------------------------------------------

  // The listeners are made in their own methods: a function that defines a closure over its parameters allocates its context on EVERY call (measured, packages/acgl2/README.md "Allocation rules"),
  // and `meshId` and `textureId` run per mesh and per label per frame.
  private listenGeometry(geo: THREE.BufferGeometry): void {
    if (this.meshListened.has(geo)) return;
    this.meshListened.add(geo);
    // Through `last`, not `target`: acgl2 keeps its copy while the adopter is released (a frame acgl2 does not draw), and a dispose in that window must still free it.
    geo.addEventListener('dispose', () => {
      const s = this.meshes.get(geo);
      this.meshes.delete(geo);
      if (s) for (const r of s) if (r?.ok) this.record.removeMesh(r.id);
      this.flushRemovals(this.last);
    });
  }

  private listenTexture(tex: THREE.Texture): void {
    if (this.texListened.has(tex)) return;
    this.texListened.add(tex);
    tex.addEventListener('dispose', () => {
      const r = this.textures.get(tex);
      this.textures.delete(tex);
      if (r) this.record.removeTexture(r.id);
      this.flushRemovals(this.last);
    });
  }

  /** The acgl2 mesh id for `geo` in `variant`, defining (or, for a dynamic geometry whose buffers changed, redefining) it; -2 when acgl2 cannot take the geometry. */
  private meshId(t: MarkerWriter, geo: THREE.BufferGeometry, variant: number, dynamic = false): number {
    let slot = this.meshes.get(geo);
    if (!slot) {
      slot = [undefined, undefined, undefined];
      this.meshes.set(geo, slot);
      this.listenGeometry(geo);
    }
    const pos = geo.getAttribute('position');
    const idx = geo.index;
    let rec = slot[variant as Variant];
    const colorAttr = geo.getAttribute('color');
    const sig = isPlain(pos) && isPlain(colorAttr) ? (pos ? pos.version : 0) + (colorAttr ? colorAttr.version * 65536 : 0) : -1;
    const indexVersion = idx ? idx.version : 0;
    if (rec && (!dynamic || (rec.version === sig && rec.indexVersion === indexVersion))) return rec.ok ? rec.id : -2;
    const id = rec ? rec.id : this.record.allocMeshId();
    rec = { id, version: sig, indexVersion, ok: false };
    slot[variant as Variant] = rec;
    const nrm = geo.getAttribute('normal');
    if (sig < 0 || !pos || !idx || pos.itemSize !== 3 || (nrm && nrm.itemSize !== 3) || (colorAttr && colorAttr.itemSize !== 3)) return -2;
    let positions: ArrayLike<number> = pos.array, normals: ArrayLike<number> | null = nrm ? nrm.array : null, indices: ArrayLike<number> = idx.array;
    if (variant !== V_PLAIN) {
      const p = Float32Array.from(pos.array as ArrayLike<number>);
      const nn = nrm ? Float32Array.from(nrm.array as ArrayLike<number>) : null;
      if (variant === V_MIRROR_X) {
        for (let i = 0; i < p.length; i += 3) p[i] = -p[i];
        if (nn) for (let i = 0; i < nn.length; i += 3) nn[i] = -nn[i];
        const ix = Uint32Array.from(idx.array as ArrayLike<number>);
        for (let i = 0; i < ix.length; i += 3) { const b = ix[i + 1]; ix[i + 1] = ix[i + 2]; ix[i + 2] = b; }
        indices = ix;
      } else {
        // rotateX(-pi/2): (x, y, z) -> (x, z, -y)
        for (let i = 0; i < p.length; i += 3) { const y = p[i + 1], z = p[i + 2]; p[i + 1] = z; p[i + 2] = -y; }
        if (nn) for (let i = 0; i < nn.length; i += 3) { const y = nn[i + 1], z = nn[i + 2]; nn[i + 1] = z; nn[i + 2] = -y; }
      }
      positions = p; normals = nn;
    }
    rec.ok = t.defineMesh(id, positions, indices, normals, colorAttr ? colorAttr.array : null, dynamic);
    return rec.ok ? id : -2;
  }

  /** The acgl2 texture id for a three texture whose image is a canvas (or raw RGBA bytes); -1 when it holds nothing drawable. */
  private textureId(t: MarkerWriter, tex: THREE.Texture | null): number {
    if (!tex) return -1;
    const img = tex.image as { width?: number; height?: number } | null | undefined;
    if (!img || !((img.width ?? 0) > 0) || !((img.height ?? 0) > 0)) return -1;
    let rec = this.textures.get(tex);
    if (rec && rec.version === tex.version) return rec.id;
    const id = rec ? rec.id : this.record.allocTextureId();
    this.listenTexture(tex);
    rec = { id, version: tex.version };
    this.textures.set(tex, rec);
    if (!t.defineTexture(id, img)) { this.textures.delete(tex); return -1; }
    return id;
  }

  // ---- items ---------------------------------------------------------------------------------------------------------------------------------

  /** Queue a vertex-colour mesh (a beam, pool, ring or ribbon): additive or alpha-blended, depth-tested, no depth write. */
  private colorMesh(t: MarkerWriter, mesh: THREE.Mesh, variant: number, dynamic = false): boolean {
    const mat = mesh.material as THREE.MeshBasicMaterial;
    const id = this.meshId(t, mesh.geometry, variant, dynamic);
    if (id < 0) return false;
    const it = t.next();
    it.mesh = id;
    it.x = mesh.position.x; it.y = mesh.position.y; it.z = mesh.position.z; it.yaw = 0;
    it.sx = mesh.scale.x; it.sy = mesh.scale.y; it.sz = mesh.scale.z;
    it.r = mat.color.r; it.g = mat.color.g; it.b = mat.color.b; it.a = mat.opacity;
    it.blend = mat.blending === THREE.AdditiveBlending ? BLEND_ADDITIVE : mat.transparent ? BLEND_NORMAL : BLEND_OPAQUE;
    it.shade = SHADE_COLOR; it.tex = -1;
    it.cull = mat.side === THREE.DoubleSide ? CULL_NONE : mat.side === THREE.BackSide ? CULL_FRONT : CULL_BACK;
    const far = mat.userData[PIN_FAR_DEPTH_KEY] as { value: number } | undefined;
    it.far = far !== undefined && far.value > 0.5;
    it.offsetFactor = mat.polygonOffset ? mat.polygonOffsetFactor : 0; it.offsetUnits = mat.polygonOffset ? mat.polygonOffsetUnits : 0;
    it.order = mesh.renderOrder;
    const dr = mesh.geometry.drawRange.count;
    it.count = Number.isFinite(dr) ? Math.max(0, dr) : 0;
    return true;
  }

  /** Queue a label sprite: its canvas as a texture on the camera-facing quad. */
  private sprite(t: MarkerWriter, s: THREE.Sprite): boolean {
    const mat = s.material;
    const tex = this.textureId(t, mat.map);
    if (tex < 0) return false;
    const it = t.next();
    it.mesh = MARKER_QUAD;
    it.x = s.position.x; it.y = s.position.y; it.z = s.position.z; it.yaw = 0;
    it.sx = s.scale.x; it.sy = s.scale.y; it.sz = 1;
    it.r = mat.color.r; it.g = mat.color.g; it.b = mat.color.b; it.a = mat.opacity;
    it.blend = BLEND_NORMAL; it.shade = SHADE_SPRITE; it.tex = tex; it.cull = CULL_NONE; it.far = false;
    it.offsetFactor = 0; it.offsetUnits = 0; it.order = s.renderOrder;
    return true;
  }

  private beamPoolLabel(t: MarkerWriter, beam: THREE.Mesh | null, pool: THREE.Mesh | null, label: THREE.Sprite | null): number {
    let n = 0;
    if (beam && beam.visible && beam.parent !== null && this.colorMesh(t, beam, V_PLAIN)) { n++; }
    if (pool && pool.visible && pool.parent !== null && this.colorMesh(t, pool, V_PLAIN)) { n++; }
    if (label && label.visible && label.parent !== null && this.sprite(t, label)) { n++; }
    return n;
  }

  private pins(t: MarkerWriter, o: PinBeamOverlay): number {
    let n = 0;
    for (let slot = 1; slot <= PIN_SLOT_COUNT + 1; slot++) n += this.beamPoolLabel(t, o.beamOf(slot), o.poolOf(slot), o.labelOf(slot));
    return n;
  }

  private nav(t: MarkerWriter, o: NavWaypointOverlay): number {
    return this.beamPoolLabel(t, o.beamMesh, o.ringMesh, o.labelSprite);
  }

  private patrol(t: MarkerWriter, o: PatrolMarkerOverlay): number {
    const group = o.group;
    if (!group.visible || group.parent === null) return 0;
    // Every visible child is checked before any is queued: a child acgl2 cannot take leaves the whole group to three (never half drawn twice, as the quest marker's two halves).
    const rings = o.ringMeshes;
    if (o.ribbon.visible && this.meshId(t, o.ribbon.geometry, V_PLAIN, true) < 0) return 0;
    for (let i = 0; i < rings.length; i++) if (rings[i].visible && this.meshId(t, rings[i].geometry, V_FLAT_X) < 0) return 0;
    let n = 0;
    if (o.ribbon.visible && this.colorMesh(t, o.ribbon, V_PLAIN, true)) n++;
    for (let i = 0; i < rings.length; i++) if (rings[i].visible && this.colorMesh(t, rings[i], V_FLAT_X)) n++;
    return n;
  }

  /** The quest walk's per-frame inputs and result, read by `visitQuest` (one function made once: the walk allocates no closure per frame). */
  private questT: MarkerWriter | null = null;
  private questN = 0;
  private readonly visitQuest = (m: QuestMarkerView): void => {
    const t = this.questT!;
    if (m.root.parent === null) return;
    // Both halves are checked before either is queued: a marker acgl2 cannot take whole stays three's, never half drawn twice.
    const bodyId = this.meshId(t, m.bodyGeometry, V_MIRROR_X), outlineId = this.meshId(t, m.outlineGeometry, V_MIRROR_X);
    const bodyTex = this.glyphTexture(t, m.bodyMaterial), outlineTex = this.glyphTexture(t, m.outlineMaterial);
    if (bodyId < 0 || outlineId < 0 || bodyTex === -2 || outlineTex === -2) return;
    this.glyph(t, m, bodyId, m.bodyMaterial, bodyTex);
    this.glyph(t, m, outlineId, m.outlineMaterial, outlineTex);
    this.questN += 2;
  };

  private quest(t: MarkerWriter, o: QuestMarkerOverlay): number {
    this.questT = t; this.questN = 0;
    o.forEachMarker(this.visitQuest);
    this.questT = null;
    return this.questN;
  }

  /** A quest material's texture id: its matcap (-2 when it has one acgl2 cannot take), or -1 for a flat colour. */
  private glyphTexture(t: MarkerWriter, mat: THREE.Material): number {
    if ((mat as THREE.MeshMatcapMaterial).isMeshMatcapMaterial !== true) return -1;
    const id = this.textureId(t, (mat as THREE.MeshMatcapMaterial).matcap ?? null);
    return id < 0 ? -2 : id;
  }

  /** One half of a quest marker (the matcap body or the black BackSide outline shell) at the marker's place. */
  private glyph(t: MarkerWriter, m: QuestMarkerView, id: number, mat: THREE.Material, tex: number): void {
    const basic = mat as THREE.MeshBasicMaterial;
    const it = t.next();
    it.mesh = id;
    it.x = m.root.position.x; it.y = m.root.position.y; it.z = m.root.position.z; it.yaw = m.inner.rotation.y;
    it.sx = Math.abs(m.inner.scale.x); it.sy = Math.abs(m.inner.scale.y); it.sz = Math.abs(m.inner.scale.z);
    it.r = basic.color.r; it.g = basic.color.g; it.b = basic.color.b; it.a = mat.opacity;
    it.blend = BLEND_OPAQUE;
    it.shade = tex >= 0 ? SHADE_MATCAP : SHADE_COLOR; it.tex = tex;
    it.cull = mat.side === THREE.BackSide ? CULL_FRONT : mat.side === THREE.DoubleSide ? CULL_NONE : CULL_BACK;
    it.far = false; it.offsetFactor = 0; it.offsetUnits = 0; it.order = 0; it.count = 0;
  }
}
