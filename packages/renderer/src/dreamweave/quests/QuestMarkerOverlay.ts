/**
 * Quest markers over NPCs: pooled small 3D glyphs, chosen four times a second (chooseQuestMarkers) and following their objects every frame. A marker is a "?" or "!" solid -
 * a black outline shell (drawn with its front faces culled) and the matcap-shaded body - at the follow position, turned toward the camera. THREE-FREE: the glyph meshes and the
 * matcap canvases are defined once in the marker record (packages/world-geom/src/records/markers.ts), and `emit()` writes two items per visible marker into it every frame
 * (the item list allocates nothing after warm-up); acgl2's MarkerPass draws them through dreamweave/acgl2/markerAdopter.ts. Meshes are shared per glyph kind and textures per
 * status, so a marker costs two draws. Matcaps do not read world lights, so the look is the same by day and night. The mirror the world camera applies is baked into the meshes.
 */
import { QuestStatus } from './questStatus.js';
import { QUEST_MARKER_COLORS, QUEST_MARKER_HINT_SCALE, QUEST_MARKER_MAX, QUEST_MARKER_SIZE, type QuestMarkerChoice } from './questMarkers.js';
import {
  COARSE_DETAIL, GLYPH_HEIGHT, OUTLINE_PAD, QUEST_MARKER_STYLE, askGeometry, bangGeometry, linearOfHex, matcap, mirrorX,
} from './questGlyphMesh.js';
import {
  BLEND_OPAQUE, CULL_BACK, CULL_FRONT, SHADE_COLOR, SHADE_MATCAP, type MarkerRecord, type MarkerTextureSourceRec,
} from '@ac/world-geom/records/markers.js';

export type QuestGlyphKind = 'ask' | 'bang';

/** The glyph kind and colour (CSS) for a status, or null for None (no marker). */
export function questMarkerLook(status: QuestStatus): { kind: QuestGlyphKind; css: string } | null {
  switch (status) {
    case QuestStatus.Available: return { kind: 'ask', css: QUEST_MARKER_COLORS.available };
    case QuestStatus.InProgress: return { kind: 'ask', css: QUEST_MARKER_COLORS.inProgress };
    case QuestStatus.TurnIn: return { kind: 'bang', css: QUEST_MARKER_COLORS.turnIn };
    default: return null;
  }
}

/** Makes the matcap canvas for a colour, or null when it cannot be drawn (no 2D canvas). */
export type QuestMatcapFactory = (css: string) => MarkerTextureSourceRec | null;
export const canvasQuestMatcapFactory: QuestMatcapFactory = (css) => matcap(css, QUEST_MARKER_STYLE);

/** The outline shell's flat colour (0x141414), LINEAR as the record's item colours are. */
const OUTLINE_RGB = linearOfHex('#141414');

interface Marker {
  x: number; y: number; z: number;
  /** Yaw about +Y toward the camera. */
  yaw: number;
  visible: boolean;
  kind: QuestGlyphKind;
  status: QuestStatus;
  lift: number;
  hinted: boolean;
  /** The glyph's uniform scale (the hint scale when emphasised). */
  scale: number;
}

/** A status's body look: its matcap texture id (-1: none, a flat colour instead) and the flat colour (LINEAR) used then. */
interface BodyLook { tex: number; r: number; g: number; b: number }

export class QuestMarkerOverlay {
  private markers = new Map<number, Marker>();
  private pool: Marker[] = [];
  private bodyMesh = new Map<QuestGlyphKind, number>();
  private outlineMesh = new Map<QuestGlyphKind, number>();
  private look = new Map<QuestStatus, BodyLook>();
  /** Matcap textures drawn since construction (tests: at most one per status). */
  matcapDraws = 0;

  constructor(
    private readonly record: MarkerRecord,
    private readonly matcaps: QuestMatcapFactory = canvasQuestMatcapFactory,
  ) {}

  get count(): number { return this.markers.size; }
  /** Whether a guid's marker is drawn emphasised (the NPC hint). */
  isHinted(guid: number): boolean { return this.markers.get(guid)?.hinted ?? false; }
  /** A guid's marker place and scale (null: none, or hidden this frame). Tests and diagnostics. */
  placeOf(guid: number): { x: number; y: number; z: number; yaw: number; scale: number; kind: QuestGlyphKind; status: QuestStatus } | null {
    const m = this.markers.get(guid);
    return m && m.visible ? { x: m.x, y: m.y, z: m.z, yaw: m.yaw, scale: m.scale, kind: m.kind, status: m.status } : null;
  }

  /** The record's mesh ids of a glyph kind, defining them on first use (the mirror baked in). */
  private meshes(kind: QuestGlyphKind): void {
    if (this.bodyMesh.has(kind)) return;
    const build = kind === 'ask' ? askGeometry : bangGeometry;
    const body = mirrorX(build(0)), outline = mirrorX(build(OUTLINE_PAD[QUEST_MARKER_STYLE], COARSE_DETAIL));
    const bodyId = this.record.allocMeshId(), outlineId = this.record.allocMeshId();
    this.record.defineMesh(bodyId, body.positions, body.indices, body.normals);
    this.record.defineMesh(outlineId, outline.positions, outline.indices, outline.normals);
    this.bodyMesh.set(kind, bodyId);
    this.outlineMesh.set(kind, outlineId);
  }

  private bodyLook(status: QuestStatus, css: string): BodyLook {
    let l = this.look.get(status);
    if (l) return l;
    const canvas = this.matcaps(css);
    const id = canvas ? this.record.allocTextureId() : -1;
    if (canvas && this.record.defineTexture(id, canvas)) {
      this.matcapDraws++;
      l = { tex: id, r: 1, g: 1, b: 1 };
    } else {
      // No canvas: a flat colour still shows (never an invisible marker), and is not retried every tick.
      const c = linearOfHex(css);
      l = { tex: -1, r: c[0], g: c[1], b: c[2] };
    }
    this.look.set(status, l);
    return l;
  }

  private makeMarker(): Marker {
    return { x: 0, y: 0, z: 0, yaw: 0, visible: false, kind: 'ask', status: QuestStatus.None, lift: 0, hinted: false, scale: QUEST_MARKER_SIZE / GLYPH_HEIGHT };
  }

  private release(m: Marker): void {
    m.visible = false;
    if (this.pool.length < QUEST_MARKER_MAX) this.pool.push(m);
  }

  /**
   * The markers to show (chooseQuestMarkers). Objects no longer listed lose theirs. `hint` holds the guids of the NPC the tracker's
   * current step names (questPin.ts npcHintGuids): their markers are drawn QUEST_MARKER_HINT_SCALE times larger.
   */
  setMarkers(choices: readonly QuestMarkerChoice[], hint?: ReadonlySet<number>): void {
    const keep = new Set<number>();
    for (const c of choices) {
      const look = questMarkerLook(c.status);
      if (!look) continue;
      keep.add(c.guid);
      let m = this.markers.get(c.guid);
      if (!m) {
        m = this.pool.pop() ?? this.makeMarker();
        this.markers.set(c.guid, m);
      }
      this.meshes(look.kind);
      this.bodyLook(c.status, look.css);
      m.kind = look.kind;
      m.status = c.status;
      m.lift = c.lift;
      const hinted = hint?.has(c.guid) === true;
      m.hinted = hinted;
      m.scale = (QUEST_MARKER_SIZE / GLYPH_HEIGHT) * (hinted ? QUEST_MARKER_HINT_SCALE : 1);
    }
    for (const [guid, m] of this.markers) {
      if (keep.has(guid)) continue;
      this.release(m);
      this.markers.delete(guid);
    }
  }

  /**
   * Each frame: every marker to its object's drawn place (null: hide it this frame), yawed toward the camera at (`camX`, `camZ`)
   * and held still (no sway or bob: owner ruling 2026-12-01).
   */
  follow(posOf: (guid: number) => { x: number; y: number; z: number } | null, camX: number, camZ: number): void {
    this.posOf = posOf; this.camX = camX; this.camZ = camZ;
    this.markers.forEach(this.followOne); // no iterator or entry arrays per frame
    this.posOf = null;
  }
  private posOf: ((guid: number) => { x: number; y: number; z: number } | null) | null = null;
  private camX = 0;
  private camZ = 0;
  private readonly followOne = (m: Marker, guid: number): void => {
    const p = this.posOf!(guid);
    if (!p) { m.visible = false; return; }
    m.x = p.x; m.y = p.y + m.lift; m.z = p.z;
    m.visible = true;
    m.yaw = Math.atan2(this.camX - p.x, this.camZ - p.z);
  };

  /**
   * Writes this frame's items into the record: per visible marker the matcap body, then the black outline shell (cull front faces). Call once per drawn frame, after the record's
   * `begin()`. Allocates nothing per marker.
   */
  emit(): void {
    this.markers.forEach(this.emitOne);
  }
  private readonly emitOne = (m: Marker): void => {
    if (!m.visible) return;
    const l = this.look.get(m.status);
    const body = this.bodyMesh.get(m.kind), outline = this.outlineMesh.get(m.kind);
    if (!l || body === undefined || outline === undefined) return;
    const rec = this.record;
    let it = rec.next();
    it.mesh = body;
    it.x = m.x; it.y = m.y; it.z = m.z; it.yaw = m.yaw;
    it.sx = it.sy = it.sz = m.scale;
    it.r = l.r; it.g = l.g; it.b = l.b; it.a = 1;
    it.blend = BLEND_OPAQUE; it.shade = l.tex >= 0 ? SHADE_MATCAP : SHADE_COLOR; it.tex = l.tex; it.cull = CULL_BACK;
    it = rec.next();
    it.mesh = outline;
    it.x = m.x; it.y = m.y; it.z = m.z; it.yaw = m.yaw;
    it.sx = it.sy = it.sz = m.scale;
    it.r = OUTLINE_RGB[0]; it.g = OUTLINE_RGB[1]; it.b = OUTLINE_RGB[2]; it.a = 1;
    it.blend = BLEND_OPAQUE; it.shade = SHADE_COLOR; it.tex = -1; it.cull = CULL_FRONT;
  };

  /** Every marker gone (the shared meshes and textures stay). */
  clear(): void {
    if (!this.markers.size) return;
    this.setMarkers([]);
  }

  dispose(): void {
    this.clear();
    for (const id of this.bodyMesh.values()) this.record.removeMesh(id);
    for (const id of this.outlineMesh.values()) this.record.removeMesh(id);
    this.bodyMesh.clear();
    this.outlineMesh.clear();
    for (const l of this.look.values()) if (l.tex >= 0) this.record.removeTexture(l.tex);
    this.look.clear();
    this.pool = [];
  }
}
