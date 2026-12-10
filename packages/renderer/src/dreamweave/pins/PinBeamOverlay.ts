/**
 * DreamWeave world pins: the light beams. One pooled beam per slot (slot N always uses pool entry N, so a pin keeps
 * its mesh, material and label texture for the whole session): an additive, translucent column that starts
 * PIN_BEAM_LIFT_M metres above the pin (so it never runs through the NPC or player standing there), fades in from
 * nothing over the next PIN_BEAM_FADE_M metres, then rises PIN_BEAM_HEIGHT metres, fading to nothing at the top, with a
 * thin brighter core. Within PIN_LABEL_RANGE metres a soft ground light pool (a disc with a radial falloff and no hard
 * edge, drawn depth-tested so an opaque model covers it) appears too, and for a player pin a "<label> <distance>" sprite. The
 * quest pin has no world label (QuestDirectionMarker shows its distance, the tracker its step); its indoor marker is the pool only.
 *
 * Every object is a top-level scene child (so the indoor two-pass draw can place it by its position) with
 * userData.indoorAnchor, raycast disabled (never under the mouse) and fog off. Beams never draw while the viewer is
 * indoors. A FAR beam (beamPlacement clamps it to <= 1500 m) is drawn at far-plane depth, see patchFarBeamDepth.
 * Label textures are rebuilt only when their text changes (distance rounded to 10 m) and the pin's world position
 * is cached per entry. The one per-frame allocation left is beamPlacement's small result object: up to 5 a frame.
 */
import * as THREE from 'three';
import { nametagTextCanvas, nametagTextureFromCanvas, type NametagTextureFactory } from '../../scene/Nametags.js';
import type { PinEntry } from './pinWire.js';
import { QUEST_PIN_COLOR, questPinDecision } from '../quests/questPin.js';
import type { TrackerPin } from '../quests/questTracker.js';
import { PIN_COLORS, beamPlacement, beamVisible, formatPinDistance, pinWorld, type Vec3 } from './pinPlacement.js';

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
/** Name of every beam mesh (top-level scene child). */
export const PIN_BEAM_NAME = 'pin-beam';
export const PIN_POOL_NAME = 'pin-pool';
export const PIN_LABEL_NAME = 'pin-label';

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

/** The vertex-shader uniform that marks a far beam, and the material.userData key holding that uniform's `{ value }`. */
export const PIN_FAR_DEPTH_UNIFORM = 'uPinFar';
export const PIN_FAR_DEPTH_KEY = 'pinFarDepth';
/** Clip z/w of a far beam: 1 - 1e-6, i.e. behind all geometry except the last ~2% before the far plane, which fog
 * already hides (24-bit depth steps are about 6e-8; a smaller margin would be only a step or two). */
export const PIN_FAR_DEPTH_Z_SCALE = 1 - 1e-6;
/** Program cache key suffix: the patched program is shared by every slot and the warmup beam. */
const PIN_FAR_PROGRAM_KEY = 'dwPinFar';
const PROJECT_VERTEX_ANCHOR = '#include <project_vertex>';

/**
 * Pin a far beam to the far plane. beamPlacement draws a pin beyond its limit at that limit (<= 1500 m) along the real
 * bearing, so with real depth any hill, mountain or horizon-ring terrain beyond 1500 m would fail the depth test against the
 * beam and the beam would show in front of land the pin is really behind. With the flag set the clip z becomes w * (1 - 1e-6),
 * which any drawn geometry beats; depth test stays on (so it is hidden by them) and depth write stays off (so it hides
 * nothing). The flag is a uniform, not a define, so near and far share one program. Throws when three's anchor moved.
 */
export function patchFarBeamDepth(vertexShader: string): string {
  if (!vertexShader.includes(PROJECT_VERTEX_ANCHOR)) throw new Error('pins: the beam vertex shader lost its project_vertex anchor');
  return `uniform float ${PIN_FAR_DEPTH_UNIFORM};\n` + vertexShader.replace(
    PROJECT_VERTEX_ANCHOR,
    `${PROJECT_VERTEX_ANCHOR}\n  if ( ${PIN_FAR_DEPTH_UNIFORM} > 0.5 ) gl_Position.z = gl_Position.w * ${PIN_FAR_DEPTH_Z_SCALE.toFixed(7)};`,
  );
}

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

/**
 * Beam + core in one geometry (one draw): vertex colours carry the fade, the material's colour carries the slot.
 * `height` is the column's top in metres above the pin. `ramp` false leaves the base at y 0 and full strength (the Nav
 * waypoint's beam, which scales this geometry); true lifts the base to PIN_BEAM_LIFT_M with the fade-in above it.
 */
export function pinBeamGeometry(height: number = PIN_BEAM_HEIGHT, ramp = true): THREE.BufferGeometry {
  const pos: number[] = [], col: number[] = [], idx: number[] = [];
  addTube(pos, col, idx, 1, 0.55, height, ramp);
  addTube(pos, col, idx, CORE_FRACTION, 1, height, ramp);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  return g;
}

/**
 * A flat disc of radius 1 in the XZ plane for the ground light pool: a centre vertex and POOL_RINGS rings with vertex colours
 * pinPoolFalloff(r), so additive blending gives a soft glow with no visible edge.
 */
export function pinPoolGeometry(): THREE.BufferGeometry {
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
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  return g;
}

/** A flat ring of radius 1 in the XZ plane (white vertex colours): the Nav waypoint's ground ring. The pins use pinPoolGeometry. */
export function pinRingGeometry(): THREE.BufferGeometry {
  const g = new THREE.RingGeometry(0.85, 1, 48);
  g.rotateX(-Math.PI / 2);
  const n = g.getAttribute('position').count;
  g.setAttribute('color', new THREE.Float32BufferAttribute(new Array<number>(n * 3).fill(1), 3));
  return g;
}

export const canvasPinLabelFactory: NametagTextureFactory = (text, css) => {
  const canvas = nametagTextCanvas(text, css);
  return canvas ? nametagTextureFromCanvas(canvas) : null;
};

/** What a slot draws: any pin-shaped place (a player pin entry or the quest pin). */
type PinPoint = Pick<PinEntry, 'cellId' | 'x' | 'y' | 'z' | 'label'>;

interface Slot {
  /** CSS colour of the beam and label. */
  css: string;
  beam: THREE.Mesh;
  pool: THREE.Mesh;
  /** Quest slot only: the beam's material colour is scaled by beamK (the slot colour times an intensity), so no geometry changes. */
  quest: { base: THREE.Color; beamK: number } | null;
  label: THREE.Sprite;
  /** Entry and world position last computed (the store hands out the same entry objects until it changes). */
  entry: PinPoint | null;
  world: Vec3;
  /** What the label texture shows now. */
  text: string;
  aspect: number;
  /** Label inputs of the last build, compared as numbers so a steady frame builds no strings. */
  labelDist10: number;
  labelName: string;
}

export class PinBeamOverlay {
  private readonly slots: Slot[] = [];
  private readonly beamGeo = pinBeamGeometry();
  private readonly poolGeo = pinPoolGeometry();
  private readonly added = new Set<THREE.Object3D>();
  /** Per update: which slots have a pin to draw (reused, so a frame allocates no flag array). */
  private readonly live = new Uint8Array(PIN_SLOT_COUNT);
  private warm: THREE.Object3D | null = null;
  /** Label textures built since construction (tests: unchanged text builds nothing). */
  textureDraws = 0;

  constructor(
    private readonly scene: THREE.Object3D,
    private readonly textures: NametagTextureFactory = canvasPinLabelFactory,
  ) {
    for (let i = 0; i < PIN_SLOT_COUNT; i++) this.slots.push(this.makeSlot(i, PIN_COLORS[i]));
    this.slots.push(this.makeSlot(PIN_SLOT_COUNT, QUEST_PIN_COLOR));
  }

  /** The additive vertex-colour beam material (far-depth patched; one per beam, plus one per pool). */
  private makeMaterial(css: string): THREE.MeshBasicMaterial {
    const mat = new THREE.MeshBasicMaterial({
      color: css, vertexColors: true, transparent: true, blending: THREE.AdditiveBlending,
      depthTest: true, depthWrite: false, fog: false, side: THREE.DoubleSide,
    });
    // Far beams (and only they) are drawn at far-plane depth. One uniform object per material, written in place().
    const farFlag = { value: 0 };
    mat.userData[PIN_FAR_DEPTH_KEY] = farFlag;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms[PIN_FAR_DEPTH_UNIFORM] = farFlag;
      shader.vertexShader = patchFarBeamDepth(shader.vertexShader);
    };
    mat.customProgramCacheKey = () => PIN_FAR_PROGRAM_KEY;
    return mat;
  }

  private makeSlot(i: number, css: string): Slot {
    const mat = this.makeMaterial(css);
    const beam = new THREE.Mesh(this.beamGeo, mat);
    beam.name = PIN_BEAM_NAME;
    const isQuest = i === PIN_SLOT_COUNT;
    // The pool gets its own material so its intensity differs from the beam's.
    const poolMat = this.makeMaterial(css);
    poolMat.color.multiplyScalar(isQuest ? QUEST_POOL_INTENSITY : PLAYER_POOL_INTENSITY);
    const pool = new THREE.Mesh(this.poolGeo, poolMat);
    pool.name = PIN_POOL_NAME;
    pool.scale.setScalar(PIN_POOL_RADIUS);
    const label = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthTest: true, depthWrite: false, fog: false }));
    label.name = PIN_LABEL_NAME;
    label.center.set(0.5, 0);
    label.renderOrder = 11;
    beam.userData.slot = pool.userData.slot = label.userData.slot = i + 1;
    for (const o of [beam, pool, label]) {
      o.visible = false;
      o.raycast = () => {}; // never under the mouse
      // Indoors the world draws in two passes (scene/IndoorView.ts): each object is a top-level child placed by its own position.
      o.userData.indoorAnchor = (out: THREE.Vector3) => out.copy(o.position);
    }
    const quest = isQuest ? { base: new THREE.Color(css), beamK: -1 } : null;
    return { css, beam, pool, quest, label, entry: null, world: { x: 0, y: 0, z: 0 }, text: '', aspect: 1, labelDist10: -1, labelName: '' };
  }

  /** Beams currently drawn (tests). */
  get visibleCount(): number {
    let n = 0;
    for (const s of this.slots) if (s.beam.visible) n++;
    return n;
  }
  beamOf(slot: number): THREE.Mesh | null { return this.slots[slot - 1]?.beam ?? null; }
  poolOf(slot: number): THREE.Mesh | null { return this.slots[slot - 1]?.pool ?? null; }
  labelOf(slot: number): THREE.Sprite | null { return this.slots[slot - 1]?.label ?? null; }

  private show(o: THREE.Object3D, on: boolean): void {
    if (on && !this.added.has(o)) { this.scene.add(o); this.added.add(o); }
    o.visible = on;
  }

  private hide(s: Slot): void {
    s.beam.visible = false;
    s.pool.visible = false;
    s.label.visible = false;
  }

  /**
   * Each frame: the beams for `entries`. `viewer` is the player's world position, `viewerIndoors` hides everything,
   * `camera` gives the far plane (haze may shorten it) and the distance a far beam's width is scaled by.
   */
  update(entries: readonly PinEntry[], viewer: Vec3, viewerIndoors: boolean, camera: THREE.PerspectiveCamera): void {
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

  /**
   * Each frame: the quest pin in its own pooled entry (gold; it never takes a player slot). `pin` is the EFFECTIVE pin (questPin.ts
   * effectiveQuestPin: null when disabled, untracked, hidden by the player; an other-realm target shows only as the current route leg while Directions are on). Mode Beam draws the tall beam
   * like a player pin (outdoors only); IndoorMarker draws a ground pool (no column, no label) while the viewer is indoors in the
   * pin's landblock; Unreachable draws nothing in the world. `viewerCellId` is the radar's viewer cell.
   */
  updateQuest(pin: TrackerPin | null, viewer: Vec3, viewerIndoors: boolean, viewerCellId: number, camera: THREE.PerspectiveCamera): void {
    const s = this.slots[PIN_SLOT_COUNT];
    const d = questPinDecision(pin, viewerIndoors, viewerCellId);
    if (pin && d.beam) { this.place(s, pin, viewer, camera); return; }
    if (pin && d.indoorMarker) { this.placeIndoor(s, pin, viewer, camera); return; }
    this.hide(s);
  }

  /** The pool at an indoor pin: always shown (no range gate), never far; the beam is hidden. */
  private placeIndoor(s: Slot, e: PinPoint, viewer: Vec3, camera: THREE.PerspectiveCamera): void {
    if (s.entry !== e) { s.entry = e; s.world = pinWorld(e); }
    const p = beamPlacement(viewer, s.world, camera.far);
    s.beam.visible = false;
    s.pool.position.set(p.x, p.y + POOL_LIFT, p.z);
    this.show(s.pool, true);
    s.label.visible = false; // the quest pin has no world label: the direction marker shows its distance, the tracker its step
  }

  /** Writes the quest slot's beam colour when its intensity changed (no allocation, no geometry rebuild). */
  private scaleQuest(s: Slot, beamK: number): void {
    const q = s.quest;
    if (!q) return;
    if (beamK !== q.beamK) { q.beamK = beamK; (s.beam.material as THREE.MeshBasicMaterial).color.copy(q.base).multiplyScalar(beamK); }
  }

  private place(s: Slot, e: PinPoint, viewer: Vec3, camera: THREE.PerspectiveCamera): void {
    if (s.entry !== e) { s.entry = e; s.world = pinWorld(e); }
    const p = beamPlacement(viewer, s.world, camera.far);
    const cp = camera.position;
    const camDist = Math.hypot(p.x - cp.x, p.y - cp.y, p.z - cp.z);
    // Constant on-screen width where the beam is far: the radius grows with the camera's distance.
    const radius = Math.max(PIN_BEAM_RADIUS, camDist * PIN_BEAM_RADIUS_PER_METRE);
    (s.beam.material as THREE.Material).userData[PIN_FAR_DEPTH_KEY].value = p.far ? 1 : 0;
    s.beam.position.set(p.x, p.y, p.z);
    s.beam.scale.set(radius, 1, radius);
    this.show(s.beam, true);
    if (s.quest) this.scaleQuest(s, questBeamIntensity(camDist));
    const close = !p.far && p.distance <= PIN_LABEL_RANGE;
    if (close) {
      s.pool.position.set(p.x, p.y + POOL_LIFT, p.z);
      this.show(s.pool, true);
      if (s.quest) s.label.visible = false; // as placeIndoor: no world label for the quest pin
      else this.label(s, e, p, camDist);
    } else {
      s.pool.visible = false;
      s.label.visible = false;
    }
  }

  /** A player pin's "<label> <distance>" sprite (the quest pin has none). */
  private label(s: Slot, e: PinPoint, p: { x: number; y: number; z: number; distance: number }, camDist: number): void {
    const dist10 = Math.round(p.distance / 10) * 10;
    const mat = s.label.material;
    if (dist10 !== s.labelDist10 || e.label !== s.labelName) {
      s.labelDist10 = dist10;
      s.labelName = e.label;
      const d = formatPinDistance(dist10);
      const text = e.label ? `${e.label} ${d}` : d;
      if (text !== s.text) {
        const t = this.textures(text, s.css);
        if (!t) {
          // Cannot draw (no 2D canvas): show nothing rather than the previous text, and do not retry every frame
          // (the key above is already recorded, so the next try is when the text next changes).
          mat.map?.dispose();
          mat.map = null;
          mat.needsUpdate = true;
          s.text = '';
          s.label.visible = false;
          return;
        }
        this.textureDraws++;
        mat.map?.dispose();
        mat.map = t.texture;
        mat.needsUpdate = true;
        s.text = text;
        s.aspect = t.height > 0 ? t.width / t.height : 1;
      }
    }
    if (!mat.map) { s.label.visible = false; return; }
    const size = Math.min(LABEL_SIZE_MAX, Math.max(LABEL_SIZE_MIN, camDist * LABEL_SIZE_PER_METRE));
    s.label.position.set(p.x, p.y + LABEL_LIFT, p.z);
    s.label.scale.set(size * s.aspect, size, 1);
    this.show(s.label, true);
  }

  /**
   * A throwaway beam and label far below the world that use the SHARED slot-1 material, geometry and label material,
   * for RendererWarmup.precompile: the additive vertex-colour material and the mapped sprite are new programs, and
   * without it the first pin shown would compile them mid-frame. The caller adds the returned group to the scene;
   * dispose() removes it. The label material gets a 1x1 placeholder map here (its first real label replaces it).
   */
  warmupObject(): THREE.Object3D {
    if (!this.warm) {
      const s = this.slots[0];
      const group = new THREE.Group();
      group.name = 'pin-beam-warmup';
      const beam = new THREE.Mesh(this.beamGeo, s.beam.material);
      const label = new THREE.Sprite(s.label.material);
      if (!label.material.map) {
        const px = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
        px.needsUpdate = true;
        label.material.map = px;
      }
      for (const o of [beam, label]) { o.raycast = () => {}; o.position.set(0, -1e5, 0); }
      group.add(beam, label);
      this.warm = group;
    }
    return this.warm;
  }

  /** Every beam hidden (the pool and its textures stay). */
  clear(): void {
    for (const s of this.slots) { this.hide(s); s.entry = null; }
  }

  dispose(): void {
    this.warm?.removeFromParent();
    this.warm = null;
    for (const s of this.slots) {
      this.hide(s);
      for (const o of [s.beam, s.pool, s.label]) o.removeFromParent();
      s.label.material.map?.dispose();
      s.label.material.dispose();
      (s.beam.material as THREE.Material).dispose();
      (s.pool.material as THREE.Material).dispose();
    }
    this.added.clear();
    this.beamGeo.dispose();
    this.poolGeo.dispose();
  }
}
