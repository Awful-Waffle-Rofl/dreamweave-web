/**
 * DreamWeave Nav-to: the next waypoint in the world. One pooled marker (a beam, a ground ring and a label sprite) drawn like a
 * pin's light beam but thinner, shorter and gray: half the pin beam's width and half its height. Its label reads
 * "2/4 Take Portal to Holtburg 340 m" (step x of n, the server's label, the live distance to the waypoint).
 *
 * Seen from outdoors it is a beam (and a ring within NAV_RING_RANGE metres), over a building when the waypoint is inside one. Beams do
 * not draw while the viewer is indoors, so there a waypoint inside the same landblock's dungeon or building is a small gray column with
 * the ring and label. A dungeon's waypoint shows only from inside it. Nothing draws for a NoWaypoint step, for a step in another realm than the player's, or with no route.
 *
 * THREE-FREE: the beam and ring meshes and the label canvas are defined in the marker record (packages/world-geom/src/records/markers.ts); `emit()` writes the frame's items into it.
 * A far beam is flagged `far` on its item (acgl2 draws it at far-plane depth, as the pin beams). The label canvas is redrawn only when its text changes
 * (distance quantised: whole metres under 100 m, 10 m under 1 km, 100 m beyond); a steady frame builds no strings or canvases and `emit` allocates nothing.
 */
import { formatDistance } from './navStepText.js';
import { NAV_COLOR, grayWaypoint, waypointInRealm, waypointLabelText, type NavWaypoint } from './navWaypoint.js';
import type { NavState } from './navStore.js';
import { PIN_BEAM_HEIGHT, canvasPinLabelFactory, pinBeamGeometry, pinRingGeometry, type CameraLike, type PinLabelFactory } from '../pins/PinBeamOverlay.js';
import { beamPlacementInto, pinWorld, type BeamPlace, type Vec3 } from '../pins/pinPlacement.js';
import { linearOfHex } from '../markerGeometry.js';
import { BLEND_ADDITIVE, BLEND_NORMAL, CULL_NONE, MARKER_QUAD, SHADE_COLOR, SHADE_SPRITE, type MarkerRecord } from '@ac/world-geom/records/markers.js';

/** Beam height in metres (half of the pin beam's 400) and its outer radius (half of the pin beam's 0.5). */
export const NAV_BEAM_HEIGHT = 200;
export const NAV_BEAM_RADIUS = 0.25;
/** The least on-screen half-width: radius per metre of camera distance (half of the pin beam's 0.003). */
export const NAV_BEAM_RADIUS_PER_METRE = 0.0015;
/** The indoor column: radius and height in metres. */
export const NAV_COLUMN_RADIUS = 0.1;
export const NAV_COLUMN_HEIGHT = 2;
/** The ground ring shows within this true distance (metres). */
export const NAV_RING_RANGE = 60;
const RING_RADIUS = 1.2;
const RING_LIFT = 0.15;
/** The label's height above the waypoint outdoors (up the beam, readable from afar) and above the column top indoors. */
const LABEL_LIFT_BEAM = 10;
const LABEL_LIFT_COLUMN = 0.4;
const LABEL_SIZE_PER_METRE = 0.027;
const LABEL_SIZE_MIN = 0.45;
const LABEL_SIZE_MAX = 6;
const LABEL_ORDER = 11;

/** The label's distance rounded as the label shows it. */
export function quantiseNavDistance(m: number): number {
  if (m < 100) return Math.round(m);
  if (m < 1000) return Math.round(m / 10) * 10;
  return Math.round(m / 100) * 100;
}

export type NavMarkerMode = 'beam' | 'column' | 'none';

/** One drawn part of the marker: whether it shows, its place and scale (a label's centre and size), and whether it is a far beam. */
export interface NavPart { on: boolean; x: number; y: number; z: number; sx: number; sy: number; sz: number; far: boolean }
const part = (): NavPart => ({ on: false, x: 0, y: 0, z: 0, sx: 1, sy: 1, sz: 1, far: false });

export class NavWaypointOverlay {
  private readonly beamMeshId: number;
  private readonly ringMeshId: number;
  private readonly tex: number;
  private readonly rgb = linearOfHex(NAV_COLOR);
  /** The three parts (tests read them). */
  readonly beam = part();
  readonly ring = part();
  readonly label = part();
  private waypoint: NavWaypoint | null = null;
  private world: Vec3 = { x: 0, y: 0, z: 0 };
  private labelKey = -1;
  private labelFor: NavWaypoint | null = null;
  private labelText = '';
  private aspect = 1;
  /** Label canvases drawn since construction (tests: unchanged text draws nothing). */
  textureDraws = 0;
  /** Reused placement result (no per-frame object). */
  private readonly scratch: BeamPlace = { x: 0, y: 0, z: 0, distance: 0, far: false };
  /** Reused label anchor (no per-frame object). */
  private readonly at = { x: 0, y: 0, z: 0 };

  constructor(private readonly record: MarkerRecord, private readonly textures: PinLabelFactory = canvasPinLabelFactory) {
    const beam = pinBeamGeometry(PIN_BEAM_HEIGHT, false), ring = pinRingGeometry();
    this.beamMeshId = record.allocMeshId();
    record.defineMesh(this.beamMeshId, beam.positions, beam.indices, null, beam.colors);
    this.ringMeshId = record.allocMeshId();
    record.defineMesh(this.ringMeshId, ring.positions, ring.indices, null, ring.colors);
    this.tex = record.allocTextureId();
  }

  /** What is drawn now (tests). */
  mode: NavMarkerMode = 'none';
  /** The label text on the sprite now (tests). */
  get text(): string { return this.labelText; }

  /**
   * Each frame. `viewer` is the player's world position, `viewerCellId` the radar's viewer cell, `playerRealm` null when unknown.
   */
  update(
    state: NavState, viewer: Vec3, viewerIndoors: boolean, viewerCellId: number,
    playerRealm: number | null, camera: CameraLike,
  ): void {
    const w = grayWaypoint(state); // a quest or kill task route draws nothing here: its own pin carries it
    if (!w || !waypointInRealm(w, playerRealm)) { this.hide(); return; }
    const inside = w.indoor && viewerIndoors && (w.cell >>> 16) === (viewerCellId >>> 16);
    if (!inside && (w.dungeon || viewerIndoors)) { this.hide(); return; }
    if (this.waypoint !== w) {
      this.waypoint = w;
      this.world = pinWorld({ cellId: w.cell, x: w.x, y: w.y, z: w.z });
    }
    const p = beamPlacementInto(this.scratch, viewer, this.world, camera.far);
    const cp = camera.pos;
    const cdx = p.x - cp[0], cdy = p.y - cp[1], cdz = p.z - cp[2];
    const camDist = Math.sqrt(cdx * cdx + cdy * cdy + cdz * cdz);
    const beam = this.beam, ring = this.ring;
    beam.x = p.x; beam.y = p.y; beam.z = p.z;
    if (inside) {
      this.mode = 'column';
      beam.far = false;
      beam.sx = beam.sz = NAV_COLUMN_RADIUS; beam.sy = NAV_COLUMN_HEIGHT / PIN_BEAM_HEIGHT;
      beam.on = true;
      ring.x = p.x; ring.y = p.y + RING_LIFT; ring.z = p.z; ring.sx = ring.sy = ring.sz = RING_RADIUS;
      ring.on = true;
      this.at.x = p.x; this.at.y = p.y + NAV_COLUMN_HEIGHT + LABEL_LIFT_COLUMN; this.at.z = p.z;
    } else {
      this.mode = 'beam';
      const radius = Math.max(NAV_BEAM_RADIUS, camDist * NAV_BEAM_RADIUS_PER_METRE);
      beam.far = p.far;
      beam.sx = beam.sz = radius; beam.sy = NAV_BEAM_HEIGHT / PIN_BEAM_HEIGHT;
      beam.on = true;
      if (!p.far && p.distance <= NAV_RING_RANGE) {
        ring.x = p.x; ring.y = p.y + RING_LIFT; ring.z = p.z; ring.sx = ring.sy = ring.sz = RING_RADIUS;
        ring.on = true;
      } else ring.on = false;
      this.at.x = p.x; this.at.y = p.y + LABEL_LIFT_BEAM; this.at.z = p.z;
    }
    this.drawLabel(w, p.distance, camDist);
  }

  private drawLabel(w: NavWaypoint, distance: number, camDist: number): void {
    const key = quantiseNavDistance(distance + w.beyond); // the metres left along the walk, not only to the marker
    if (key !== this.labelKey || w !== this.labelFor) {
      this.labelKey = key;
      this.labelFor = w;
      const text = waypointLabelText(w, formatDistance(key));
      if (text !== this.labelText) {
        const canvas = this.textures(text, NAV_COLOR);
        if (!canvas || !this.record.defineTexture(this.tex, canvas)) {
          this.record.removeTexture(this.tex);
          this.labelText = '';
          this.label.on = false;
          return;
        }
        this.textureDraws++;
        this.labelText = text;
        this.aspect = canvas.height > 0 ? canvas.width / canvas.height : 1;
      }
    }
    if (!this.record.hasTexture(this.tex)) { this.label.on = false; return; }
    const size = Math.min(LABEL_SIZE_MAX, Math.max(LABEL_SIZE_MIN, camDist * LABEL_SIZE_PER_METRE));
    // The label stands ON its anchor (three's sprite centre (0.5, 0)): the quad's centre is half its height above it.
    const l = this.label;
    l.x = this.at.x; l.y = this.at.y + size * 0.5; l.z = this.at.z;
    l.sx = size * this.aspect; l.sy = size; l.sz = 1;
    l.on = true;
  }

  private hide(): void {
    this.mode = 'none';
    this.beam.on = false;
    this.ring.on = false;
    this.label.on = false;
  }

  /** Writes this frame's items into the record (call once per drawn frame, after the record's `begin()`): the beam, the ring and the label. Allocates nothing. */
  emit(): void {
    const rec = this.record, rgb = this.rgb;
    const b = this.beam, r = this.ring, l = this.label;
    if (b.on) {
      const it = rec.next();
      it.mesh = this.beamMeshId;
      it.x = b.x; it.y = b.y; it.z = b.z; it.sx = b.sx; it.sy = b.sy; it.sz = b.sz;
      it.r = rgb[0]; it.g = rgb[1]; it.b = rgb[2];
      it.blend = BLEND_ADDITIVE; it.shade = SHADE_COLOR; it.cull = CULL_NONE; it.far = b.far;
    }
    if (r.on) {
      const it = rec.next();
      it.mesh = this.ringMeshId;
      it.x = r.x; it.y = r.y; it.z = r.z; it.sx = r.sx; it.sy = r.sy; it.sz = r.sz;
      it.r = rgb[0]; it.g = rgb[1]; it.b = rgb[2];
      it.blend = BLEND_ADDITIVE; it.shade = SHADE_COLOR; it.cull = CULL_NONE;
    }
    if (l.on) {
      const it = rec.next();
      it.mesh = MARKER_QUAD;
      it.x = l.x; it.y = l.y; it.z = l.z; it.sx = l.sx; it.sy = l.sy; it.sz = 1;
      it.blend = BLEND_NORMAL; it.shade = SHADE_SPRITE; it.tex = this.tex; it.cull = CULL_NONE; it.order = LABEL_ORDER;
    }
  }

  /** Everything hidden (the meshes and the label canvas stay). */
  clear(): void { this.hide(); this.waypoint = null; }

  dispose(): void {
    this.hide();
    this.record.removeMesh(this.beamMeshId);
    this.record.removeMesh(this.ringMeshId);
    this.record.removeTexture(this.tex);
  }
}
