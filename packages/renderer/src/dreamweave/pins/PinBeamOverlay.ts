/**
 * DreamWeave world pins: the light beams. One pooled beam per slot (slot N always uses slot N's state and label texture for the whole session): an additive, translucent column that starts
 * PIN_BEAM_LIFT_M metres above the pin (so it never runs through the NPC or player standing there), fades in from
 * nothing over the next PIN_BEAM_FADE_M metres, then rises PIN_BEAM_HEIGHT metres, fading to nothing at the top, with a
 * thin brighter core. Within PIN_LABEL_RANGE metres a soft ground light pool (a disc with a radial falloff and no hard
 * edge, drawn depth-tested so an opaque model covers it) appears too, and for a player pin a "<label> <distance>" sprite. The
 * quest pin has no world label (QuestDirectionMarker shows its distance, the tracker its step); its indoor marker is the pool only.
 *
 * THREE-FREE: the beam and pool meshes (shared by every slot) and each slot's label canvas are defined in the marker record (packages/world-geom/src/records/markers.ts) and `emit()`
 * writes the frame's items into it (beam, pool, label per slot). Beams never draw while the viewer is indoors. A FAR beam (beamPlacement clamps it to <= 1500 m) is flagged `far` on its item,
 * which acgl2 draws at far-plane depth. Label canvases are redrawn only when their text changes (distance rounded to 10 m) and the pin's world position
 * is cached per entry. `update` and `emit` allocate nothing in a steady frame (each slot keeps its own placement scratch for `beamPlacementInto`).
 */
import { nametagTextCanvas } from '../../scene/Nametags.js';
import type { PinEntry } from './pinWire.js';
import { KILL_TASK_PIN_COLOR, QUEST_PIN_COLOR, questPinDecision } from '../quests/questPin.js';
import type { TrackerPin } from '../quests/questTracker.js';
import { PIN_COLORS, beamPlacementInto, beamVisible, type BeamPlace, formatPinDistance, pinWorld, type Vec3 } from './pinPlacement.js';
import { flatRing, linearOfHex } from '../markerGeometry.js';
import {
  BLEND_ADDITIVE, BLEND_NORMAL, CULL_NONE, MARKER_QUAD, SHADE_COLOR, SHADE_SPRITE, type MarkerRecord, type MarkerTextureSourceRec,
} from '@ac/world-geom/records/markers.js';

/** The slice of the world camera the overlays read (the camera record, `records/camera`, satisfies it): the far plane and the position (x, y, z). */
export interface CameraLike { readonly far: number; readonly pos: ArrayLike<number> }

/** Height of a beam above its pin, metres. */
export const PIN_BEAM_HEIGHT = 400;
/** The beam's bottom is this many metres above the pin (nothing is drawn below it). */
export const PIN_BEAM_LIFT_M = 2;
/** The beam fades in from nothing at PIN_BEAM_LIFT_M to full strength over this many metres. */
export const PIN_BEAM_FADE_M = 1.2;

/** Fraction of the beam's strength `heightM` metres above the pin: 0 at or below PIN_BEAM_LIFT_M, linear up to 1 at PIN_BEAM_LIFT_M + PIN_BEAM_FADE_M, 1 above. Pure. */
export function pinBeamBaseAlpha(heightM: number): number {
  return Math.min(1, Math.max(0, (heightM - PIN_BEAM_LIFT_M) / PIN_BEAM_FADE_M));
}
/** A pool and a label show within this true distance (metres). */
export const PIN_LABEL_RANGE = 60;
/** The pool: one entry per slot. */
export const PIN_SLOT_COUNT = 5;
/** Outer beam radius in metres, and the least on-screen half-width (radius per metre of camera distance) it keeps. */
export const PIN_BEAM_RADIUS = 0.5;
export const PIN_BEAM_RADIUS_PER_METRE = 0.003;
/** The core's radius as a fraction of the outer beam's. */
const CORE_FRACTION = 0.3;
/** Radius of the ground light pool (player and quest pins), metres. The falloff (pinPoolFalloff) is near zero over the outer
 * fifth, so the visible glow is about 1.6 m in radius (as the old 1.6 m pool with its linear ramp). */
export const PIN_POOL_RADIUS = 2.0;
/** Pool colour scale: a player pin's, and the quest pin's (the gold light on an NPC read as too intense). */
export const PLAYER_POOL_INTENSITY = 0.6;
export const QUEST_POOL_INTENSITY = 0.5;
/** Rings of pool vertices between the centre and the edge (evenly spaced in radius). */
export const POOL_RINGS = 10;
/**
 * The pool's vertex colour at `r` (0 centre, 1 edge): (1 - r^2)^3, which reaches 0 at the edge with a zero slope. A linear ramp to 0
 * read as a hard rim: the sRGB output brightens the faint last stretch, so the glow seemed to stop at a line. Pure.
 */
export function pinPoolFalloff(r: number): number {
  const t = 1 - Math.min(1, Math.max(0, r)) ** 2;
  return t * t * t;
}
/** The quest beam's intensity: QUEST_BEAM_NEAR_INTENSITY at or inside QUEST_BEAM_NEAR_M, eased to full at QUEST_BEAM_FAR_M and beyond. */
export const QUEST_BEAM_NEAR_INTENSITY = 0.35;
export const QUEST_BEAM_NEAR_M = 20;
export const QUEST_BEAM_FAR_M = 120;

/** Colour scale of the quest beam at `camDist` metres from the camera: smoothstep from the near value to 1. Pure. */
export function questBeamIntensity(camDist: number): number {
  const t = Math.min(1, Math.max(0, (camDist - QUEST_BEAM_NEAR_M) / (QUEST_BEAM_FAR_M - QUEST_BEAM_NEAR_M)));
  return QUEST_BEAM_NEAR_INTENSITY + (1 - QUEST_BEAM_NEAR_INTENSITY) * t * t * (3 - 2 * t);
}
/** Pool lift off the ground (against z-fighting with terrain). */
const POOL_LIFT = 0.15;
/** Label height above the pin (metres) and its size in metres per metre of distance, clamped. */
const LABEL_LIFT = 2.2;
const LABEL_SIZE_PER_METRE = 0.027;
const LABEL_SIZE_MIN = 0.45;
const LABEL_SIZE_MAX = 1.6;
const SEGMENTS = 12;
/** Draw order of a label (after the alpha world; three's sprite renderOrder). */
const LABEL_ORDER = 11;

/**
 * A tube of `radius` 1 and `height`, from vertex colour `bottom` to black at the top (additive: black adds nothing). With `ramp`
 * the tube starts at PIN_BEAM_LIFT_M and has a ring of vertices at the top of the fade-in (PIN_BEAM_LIFT_M + PIN_BEAM_FADE_M)
 * so the pinBeamBaseAlpha ramp is exact: the colour is the linear fade times that ramp at each ring. Without it the tube runs
 * from y 0 at full strength.
 */
function addTube(pos: number[], col: number[], idx: number[], radius: number, bottom: number, height: number, ramp: boolean): void {
  const base = pos.length / 3;
  const ys = ramp ? [PIN_BEAM_LIFT_M, PIN_BEAM_LIFT_M + PIN_BEAM_FADE_M, height] : [0, height];
  const k = ys.map((y) => bottom * (1 - y / height) * (ramp ? pinBeamBaseAlpha(y) : 1));
  const rings = ys.length;
  for (let i = 0; i <= SEGMENTS; i++) {
    const a = (i / SEGMENTS) * Math.PI * 2;
    const x = Math.cos(a) * radius, z = Math.sin(a) * radius;
    for (let r = 0; r < rings; r++) { pos.push(x, ys[r]!, z); col.push(k[r]!, k[r]!, k[r]!); }
  }
  for (let i = 0; i < SEGMENTS; i++) {
    for (let r = 0; r < rings - 1; r++) {
      const a = base + i * rings + r, b = a + rings;
      idx.push(a, a + 1, b, a + 1, b + 1, b);
    }
  }
}

/** A mesh as plain arrays: vertex colours carry the fade / falloff. */
export interface ColorMesh { positions: Float32Array; colors: Float32Array; indices: Uint32Array }

/**
 * Beam + core in one mesh (one draw): vertex colours carry the fade, the item's colour carries the slot.
 * `height` is the column's top in metres above the pin. `ramp` false leaves the base at y 0 and full strength (the Nav
 * waypoint's beam, which scales this mesh); true lifts the base to PIN_BEAM_LIFT_M with the fade-in above it.
 */
export function pinBeamGeometry(height: number = PIN_BEAM_HEIGHT, ramp = true): ColorMesh {
  const pos: number[] = [], col: number[] = [], idx: number[] = [];
  addTube(pos, col, idx, 1, 0.55, height, ramp);
  addTube(pos, col, idx, CORE_FRACTION, 1, height, ramp);
  return { positions: Float32Array.from(pos), colors: Float32Array.from(col), indices: Uint32Array.from(idx) };
}

/**
 * A flat disc of radius 1 in the XZ plane for the ground light pool: a centre vertex and POOL_RINGS rings with vertex colours
 * pinPoolFalloff(r), so additive blending gives a soft glow with no visible edge.
 */
export function pinPoolGeometry(): ColorMesh {
  const segs = 48;
  const pos: number[] = [0, 0, 0], col: number[] = [1, 1, 1], idx: number[] = [];
  for (let ring = 1; ring <= POOL_RINGS; ring++) {
    const r = ring / POOL_RINGS, k = pinPoolFalloff(r);
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      pos.push(Math.cos(a) * r, 0, Math.sin(a) * r);
      col.push(k, k, k);
    }
  }
  for (let i = 0; i < segs; i++) idx.push(0, 1 + i, 1 + ((i + 1) % segs));
  for (let ring = 0; ring < POOL_RINGS - 1; ring++) {
    const inner = 1 + ring * segs, outer = inner + segs;
    for (let i = 0; i < segs; i++) {
      const n = (i + 1) % segs;
      idx.push(inner + i, outer + i, outer + n, inner + i, outer + n, inner + n);
    }
  }
  return { positions: Float32Array.from(pos), colors: Float32Array.from(col), indices: Uint32Array.from(idx) };
}

/** A flat ring of radius 1 in the XZ plane (white vertex colours): the Nav waypoint's ground ring. The pins use pinPoolGeometry. */
export function pinRingGeometry(): ColorMesh {
  const r = flatRing(0.85, 1, 48);
  return { positions: r.positions, colors: new Float32Array(r.positions.length).fill(1), indices: r.indices };
}

/** Makes a label's canvas for a text in a CSS colour, or null when it cannot be drawn (no 2D canvas). */
export type PinLabelFactory = (text: string, css: string) => MarkerTextureSourceRec | null;
export const canvasPinLabelFactory: PinLabelFactory = (text, css) => nametagTextCanvas(text, css);

/** What a slot draws: any pin-shaped place (a player pin entry, the quest pin or a kill task route's pin). */
type PinPoint = Pick<PinEntry, 'cellId' | 'x' | 'y' | 'z' | 'label'> & { readonly beyondM?: number };

/** One slot's drawn state, read by `emit` (and by tests through `slotOf`). */
export interface PinSlot {
  /** CSS colour of the beam and label, and its LINEAR r, g, b. */
  readonly css: string;
  readonly rgb: readonly [number, number, number];
  /** The quest pin's slot or the kill task pin's: dimmer up close, and no world label. */
  readonly isQuest: boolean;
  /** The label's texture id in the record. */
  readonly tex: number;
  beamOn: boolean; poolOn: boolean; labelOn: boolean;
  /** The beam's place and half-width in metres (its height scale is 1), whether it is a far one (far-plane depth), and the quest slot's colour scale. */
  bx: number; by: number; bz: number; radius: number; far: boolean; beamK: number;
  px: number; py: number; pz: number;
  /** The label quad's centre and size in metres. */
  lx: number; ly: number; lz: number; lsx: number; lsy: number;
  /** Entry and world position last computed (the store hands out the same entry objects until it changes). */
  entry: PinPoint | null;
  world: Vec3;
  /** What the label canvas shows now. */
  text: string;
  aspect: number;
  /** Label inputs of the last build, compared as numbers so a steady frame builds no strings. */
  labelDist10: number;
  labelName: string;
  /** This slot's placement scratch (`beamPlacementInto` writes it each update: no per-frame object). */
  readonly place: BeamPlace;
}

export class PinBeamOverlay {
  private readonly slots: PinSlot[] = [];
  private readonly beamMesh: number;
  private readonly poolMesh: number;
  /** Per update: which slots have a pin to draw (reused, so a frame allocates no flag array). */
  private readonly live = new Uint8Array(PIN_SLOT_COUNT);
  /** Label canvases drawn since construction (tests: unchanged text draws nothing). */
  textureDraws = 0;

  constructor(
    private readonly record: MarkerRecord,
    private readonly textures: PinLabelFactory = canvasPinLabelFactory,
  ) {
    const beam = pinBeamGeometry(), pool = pinPoolGeometry();
    this.beamMesh = record.allocMeshId();
    record.defineMesh(this.beamMesh, beam.positions, beam.indices, null, beam.colors);
    this.poolMesh = record.allocMeshId();
    record.defineMesh(this.poolMesh, pool.positions, pool.indices, null, pool.colors);
    for (let i = 0; i < PIN_SLOT_COUNT; i++) this.slots.push(this.makeSlot(PIN_COLORS[i], false));
    this.slots.push(this.makeSlot(QUEST_PIN_COLOR, true));
    this.slots.push(this.makeSlot(KILL_TASK_PIN_COLOR, true));
  }

  private makeSlot(css: string, isQuest: boolean): PinSlot {
    return {
      css, rgb: linearOfHex(css), isQuest, tex: this.record.allocTextureId(),
      beamOn: false, poolOn: false, labelOn: false, bx: 0, by: 0, bz: 0, radius: PIN_BEAM_RADIUS, far: false, beamK: 1, px: 0, py: 0, pz: 0, lx: 0, ly: 0, lz: 0, lsx: 1, lsy: 1,
      entry: null, world: { x: 0, y: 0, z: 0 }, text: '', aspect: 1, labelDist10: -1, labelName: '', place: { x: 0, y: 0, z: 0, distance: 0, far: false },
    };
  }

  /** Beams currently drawn (tests). */
  get visibleCount(): number {
    let n = 0;
    for (const s of this.slots) if (s.beamOn) n++;
    return n;
  }
  /** A slot's state, 1-based (tests; null for an unknown slot). */
  slotOf(slot: number): PinSlot | null { return this.slots[slot - 1] ?? null; }

  private hide(s: PinSlot): void {
    s.beamOn = false;
    s.poolOn = false;
    s.labelOn = false;
  }

  /**
   * Each frame: the beams for `entries`. `viewer` is the player's world position, `viewerIndoors` hides everything,
   * `camera` gives the far plane (haze may shorten it) and the distance a far beam's width is scaled by.
   */
  update(entries: readonly PinEntry[], viewer: Vec3, viewerIndoors: boolean, camera: CameraLike): void {
    const live = this.live;
    live.fill(0);
    if (!viewerIndoors) {
      for (const e of entries) {
        const i = e.slot - 1;
        if (!(i >= 0 && i < PIN_SLOT_COUNT) || !beamVisible(e, false)) continue;
        live[i] = 1;
        this.place(this.slots[i], e, viewer, camera);
      }
    }
    for (let i = 0; i < PIN_SLOT_COUNT; i++) if (live[i] === 0) this.hide(this.slots[i]);
  }

  /** The quest pin's slot (tests). */
  get questSlotIndex(): number { return PIN_SLOT_COUNT; }
  /** The kill task pin's slot (tests). */
  get killTaskSlotIndex(): number { return PIN_SLOT_COUNT + 1; }

  /**
   * Each frame: the quest pin in its own pooled entry (gold; it never takes a player slot). `pin` is the EFFECTIVE pin (questPin.ts effectiveQuestPin: null when disabled, untracked, hidden by the player; an other-realm target shows only as the current route leg while Directions are on). Mode Beam draws the tall beam
   * like a player pin (viewer outdoors). A pin inside a dungeon (IndoorMarker) or a building draws a ground pool (no column, no label)
   * while the viewer is indoors in its landblock; Unreachable draws nothing in the world. `viewerCellId` is the radar's viewer cell.
   */
  updateQuest(pin: TrackerPin | null, viewer: Vec3, viewerIndoors: boolean, viewerCellId: number, camera: CameraLike): void {
    this.updateTarget(this.slots[this.questSlotIndex], pin, viewer, viewerIndoors, viewerCellId, camera);
  }

  /** Each frame: a kill task route's pin (killTaskDirections.ts pin; null: none) in its own cyan entry, under the quest pin's rules. */
  updateKillTask(pin: TrackerPin | null, viewer: Vec3, viewerIndoors: boolean, viewerCellId: number, camera: CameraLike): void {
    this.updateTarget(this.slots[this.killTaskSlotIndex], pin, viewer, viewerIndoors, viewerCellId, camera);
  }

  private updateTarget(s: PinSlot, pin: TrackerPin | null, viewer: Vec3, viewerIndoors: boolean, viewerCellId: number, camera: CameraLike): void {
    const d = questPinDecision(pin, viewerIndoors, viewerCellId);
    if (pin && d.beam) { this.place(s, pin, viewer, camera); return; }
    if (pin && d.indoorMarker) { this.placeIndoor(s, pin, viewer, camera); return; }
    this.hide(s);
  }

  /** The pool at an indoor pin: always shown (no range gate), never far; the beam is hidden. */
  private placeIndoor(s: PinSlot, e: PinPoint, viewer: Vec3, camera: CameraLike): void {
    if (s.entry !== e) { s.entry = e; s.world = pinWorld(e); }
    const p = beamPlacementInto(s.place, viewer, s.world, camera.far);
    s.beamOn = false;
    s.px = p.x; s.py = p.y + POOL_LIFT; s.pz = p.z;
    s.poolOn = true;
    s.labelOn = false; // the quest pin has no world label: the direction marker shows its distance, the tracker its step
  }

  private place(s: PinSlot, e: PinPoint, viewer: Vec3, camera: CameraLike): void {
    if (s.entry !== e) { s.entry = e; s.world = pinWorld(e); }
    const p = beamPlacementInto(s.place, viewer, s.world, camera.far);
    const cp = camera.pos;
    const cdx = p.x - cp[0], cdy = p.y - cp[1], cdz = p.z - cp[2];
    const camDist = Math.sqrt(cdx * cdx + cdy * cdy + cdz * cdz);
    // Constant on-screen width where the beam is far: the radius grows with the camera's distance.
    const radius = Math.max(PIN_BEAM_RADIUS, camDist * PIN_BEAM_RADIUS_PER_METRE);
    s.far = p.far;
    s.bx = p.x; s.by = p.y; s.bz = p.z; s.radius = radius;
    s.beamOn = true;
    if (s.isQuest) s.beamK = questBeamIntensity(camDist);
    const close = !p.far && p.distance <= PIN_LABEL_RANGE;
    if (close) {
      s.px = p.x; s.py = p.y + POOL_LIFT; s.pz = p.z;
      s.poolOn = true;
      if (s.isQuest) s.labelOn = false; // as placeIndoor: no world label for the quest pin
      else this.label(s, e, p, camDist);
    } else {
      s.poolOn = false;
      s.labelOn = false;
    }
  }

  /** A player pin's "<label> <distance>" sprite (the quest pin has none). */
  private label(s: PinSlot, e: PinPoint, p: BeamPlace, camDist: number): void {
    const dist10 = Math.round((p.distance + (e.beyondM ?? 0)) / 10) * 10; // a kill task's pin at a bend: the walk left
    if (dist10 !== s.labelDist10 || e.label !== s.labelName) {
      s.labelDist10 = dist10;
      s.labelName = e.label;
      const d = formatPinDistance(dist10);
      const text = e.label ? `${e.label} ${d}` : d;
      if (text !== s.text) {
        const canvas = this.textures(text, s.css);
        if (!canvas || !this.record.defineTexture(s.tex, canvas)) {
          // Cannot draw (no 2D canvas): show nothing rather than the previous text, and do not retry every frame
          // (the key above is already recorded, so the next try is when the text next changes).
          this.record.removeTexture(s.tex);
          s.text = '';
          s.labelOn = false;
          return;
        }
        this.textureDraws++;
        s.text = text;
        s.aspect = canvas.height > 0 ? canvas.width / canvas.height : 1;
      }
    }
    if (!this.record.hasTexture(s.tex)) { s.labelOn = false; return; }
    const size = Math.min(LABEL_SIZE_MAX, Math.max(LABEL_SIZE_MIN, camDist * LABEL_SIZE_PER_METRE));
    // The label stands ON its anchor (three's sprite centre (0.5, 0)): the quad's centre is half its height above LABEL_LIFT.
    s.lx = p.x; s.ly = p.y + LABEL_LIFT + size * 0.5; s.lz = p.z;
    s.lsx = size * s.aspect; s.lsy = size;
    s.labelOn = true;
  }

  /** Writes this frame's items into the record (call once per drawn frame, after the record's `begin()`): per slot the beam, the pool and the label. Allocates nothing. */
  emit(): void {
    const rec = this.record;
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      if (s.beamOn) {
        const it = rec.next();
        it.mesh = this.beamMesh;
        it.x = s.bx; it.y = s.by; it.z = s.bz;
        it.sx = it.sz = s.radius;
        it.r = s.rgb[0] * s.beamK; it.g = s.rgb[1] * s.beamK; it.b = s.rgb[2] * s.beamK;
        it.blend = BLEND_ADDITIVE; it.shade = SHADE_COLOR; it.cull = CULL_NONE; it.far = s.far;
      }
      if (s.poolOn) {
        const it = rec.next();
        const k = s.isQuest ? QUEST_POOL_INTENSITY : PLAYER_POOL_INTENSITY;
        it.mesh = this.poolMesh;
        it.x = s.px; it.y = s.py; it.z = s.pz;
        it.sx = it.sy = it.sz = PIN_POOL_RADIUS;
        it.r = s.rgb[0] * k; it.g = s.rgb[1] * k; it.b = s.rgb[2] * k;
        it.blend = BLEND_ADDITIVE; it.shade = SHADE_COLOR; it.cull = CULL_NONE;
      }
      if (s.labelOn) {
        const it = rec.next();
        it.mesh = MARKER_QUAD;
        it.x = s.lx; it.y = s.ly; it.z = s.lz;
        it.sx = s.lsx; it.sy = s.lsy; it.sz = 1;
        it.blend = BLEND_NORMAL; it.shade = SHADE_SPRITE; it.tex = s.tex; it.cull = CULL_NONE;
        it.order = LABEL_ORDER;
      }
    }
  }

  /** Every beam hidden (the meshes and label canvases stay). */
  clear(): void {
    for (const s of this.slots) { this.hide(s); s.entry = null; }
  }

  dispose(): void {
    for (const s of this.slots) { this.hide(s); this.record.removeTexture(s.tex); }
    this.record.removeMesh(this.beamMesh);
    this.record.removeMesh(this.poolMesh);
  }
}
