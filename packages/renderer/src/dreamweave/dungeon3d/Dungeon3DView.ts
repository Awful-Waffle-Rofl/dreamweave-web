/**
 * Dungeon 3D View, the scene side: per-floor meshes (current floor opaque, the others ghosted or hidden), a player arrow and ring, pin beams and gems, and HTML
 * labels placed by projection. The picture is drawn by acgl2 (a scene view, dreamweave/acgl2/sceneViews.ts: a viewport's own marker pass, lit Lambert faces and flat
 * colour, on a free look-at camera) into the window's 2D canvas; this file only decides what exists and where. Everything is built once; render() reuses scratch
 * values and allocates nothing, labels only touch the DOM when their text changes.
 *
 * Frames: the view's scene is y up with north at -Z (`dungeonFrame.ts`), seen by an unmirrored right-handed camera. acgl2's own frame is the mirror of that in z
 * (its projection carries the world's mirror), so every position handed to acgl2 has its z negated and every yaw its sign flipped (`sceneToWorldInto`).
 */
import { DUNGEON_FLOOR_COLOR, DUNGEON_STAIRS_COLOR, DUNGEON_WALL_COLOR } from '../../ui/radar/DungeonRadarLayer';
import type { DungeonPin } from '../pins/pinRadar';
import { SCENE_BLEND_NORMAL, SCENE_CULL_NONE, SCENE_DEPTH_DEFAULT, SCENE_DEPTH_OFF, SCENE_DEPTH_WRITE, SCENE_SHADE_COLOR, SCENE_SHADE_LIT, type SceneView } from '../acgl2/sceneViews';
import { cameraPosition, type OrbitState } from './orbitCamera';
import { floorRelation, toScene, type V3 } from './dungeonFrame';
import type { DungeonFloorMesh, DungeonMeshSet } from './dungeonMesh';
import { DUNGEON_FAR, DUNGEON_FOV_DEG, DUNGEON_NEAR, lookCameraInto, newLookCamera, projectInto, rayOnPlaneInto, type Projected } from './dungeonCamera';
import { coneAlongNorth, flatRing, octahedron, openCylinder, sceneToWorldInto, type Shape } from './dungeonShapes';

export interface Dungeon3DViewDeps {
  /** A scene view from acgl2 (`Acgl2Installation.sceneViews.open`), or null when acgl2 cannot draw one: the view then stays blank and says so. */
  openScene(): SceneView | null;
}

const PLAYER_COLOR = 0x4fe3c1;
const BEAM_H = 9;
const SUFFIX = ['', ' (above)', ' (below)'] as const;
type Kind = 'floor' | 'stairs' | 'walls';
const KINDS: readonly Kind[] = ['floor', 'stairs', 'walls'];
const KIND_COLOR: Record<Kind, string> = { floor: DUNGEON_FLOOR_COLOR, stairs: DUNGEON_STAIRS_COLOR, walls: DUNGEON_WALL_COLOR };
const KIND_ALPHA: Record<Kind, readonly [number, number]> = { floor: [0.96, 0.16], stairs: [0.96, 0.16], walls: [0.88, 0.07] };

/** The hemisphere light (sky colour, ground colour, intensity) and the sun (the direction it TRAVELS along in the AC frame, intensity) of the view. */
const HEMI_SKY = 0xfff2dd;
const HEMI_GROUND = 0x221a12;
const HEMI_INTENSITY = 1.6;
/** The sun sits at (-30, 80, -20) in the scene frame and shines on the origin; as the AC light direction (x east, y north, z up) that is the negated, axis-swapped, z-flipped vector. */
const SUN_TRAVEL_AC: readonly [number, number, number] = [30, -20, -80];
const SUN_INTENSITY = 1.2;

/** acgl2's mesh ids of the view: the shapes, then the floors' meshes. */
const SHAPE_ARROW = 1, SHAPE_RING = 2, SHAPE_BEAM = 3, SHAPE_GEM = 4, SHAPE_BASE = 5;
const FLOOR_MESH_BASE = 100;

const srgbToLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
type Rgb = [number, number, number];
/** A `#rrggbb` (or `#rgb`) string or a 24-bit number as linear r, g, b (what three's `Color.set` followed by ColorManagement gave the materials); anything else is white. */
export function linearOf(color: string | number, out: Rgb = [1, 1, 1]): Rgb {
  let n = -1;
  if (typeof color === 'number') n = color;
  else {
    const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(color.trim());
    if (m) { const h = m[1]!; n = parseInt(h.length === 3 ? h.replace(/./g, '$&$&') : h, 16); }
  }
  if (!(n >= 0)) { out[0] = out[1] = out[2] = 1; return out; }
  out[0] = srgbToLinear(((n >> 16) & 255) / 255); out[1] = srgbToLinear(((n >> 8) & 255) / 255); out[2] = srgbToLinear((n & 255) / 255);
  return out;
}

interface PinObj { x: number; y: number; z: number; rgb: Rgb; label: HTMLDivElement; lastD: number; lastRel: number; lastName: string }
interface LayerObj { layer: number; ids: number[]; kinds: Kind[] }

export class Dungeon3DView {
  /** Holds the pin, player and compass labels; the window puts it over the canvas. */
  readonly labels: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private view: SceneView | null;
  private readonly look = newLookCamera();
  private readonly kindRgb: Record<Kind, Rgb> = { floor: linearOf(KIND_COLOR.floor), stairs: linearOf(KIND_COLOR.stairs), walls: linearOf(KIND_COLOR.walls) };
  private readonly playerRgb = linearOf(PLAYER_COLOR);
  private readonly playerLabel: HTMLDivElement;
  private readonly compass: HTMLDivElement;
  private layers: LayerObj[] = [];
  private nextMeshId = FLOOR_MESH_BASE;
  private seq = new Uint32Array(0);
  private pins: PinObj[] = [];
  private pinCount = 0;
  private mode: 'ghost' | 'mine' = 'ghost';
  private current = 0;
  private px = 0; private py = 0; private pz = 0; private heading = 0;
  /** The player marker's position in the scene frame (the player's feet, 0.4 m up). */
  private readonly markerAt: V3 = { x: 0, y: 0, z: 0 };
  private w = 1; private h = 1;
  private compassYaw = NaN;
  private readonly cam: V3 = { x: 0, y: 0, z: 0 };
  private readonly sv: V3 = { x: 0, y: 0, z: 0 };
  private readonly proj: Projected = { x: 0, y: 0, z: 0, visible: false };
  private readonly eyeW: [number, number, number] = [0, 0, 0];
  private readonly targetW: [number, number, number] = [0, 0, 0];
  private readonly tmp: Rgb = [1, 1, 1];

  constructor(canvas: HTMLCanvasElement, deps: Dungeon3DViewDeps) {
    this.canvas = canvas;
    this.view = deps.openScene();
    if (this.view) {
      try { this.defineShapes(this.view); } catch (err) {
        // A viewport that cannot take the shapes is no view: the window opens blank with its notice (nothing else draws).
        console.warn('Dungeon 3D view: could not set up the acgl2 scene view', err);
        try { this.view.close(); } catch { /* already gone */ }
        this.view = null;
      }
    }

    this.labels = document.createElement('div');
    this.labels.style.cssText = 'position:absolute;left:0;top:0;right:0;bottom:0;overflow:hidden;pointer-events:none;';
    this.playerLabel = this.makeLabel('You', PLAYER_COLOR);
    this.compass = this.makeLabel('N', 0xf3dc9a);
    this.compass.style.left = '0';
    this.compass.style.top = '0';
  }

  /** False while acgl2 gave no view, or the view closed (a fault, the switch going off, a failed instance): the window is blank and shows a notice. */
  get available(): boolean { return this.view !== null && !this.view.closed; }

  private defineShapes(v: SceneView): void {
    const m = v.markers;
    const def = (id: number, s: Shape): void => {
      const p = new Float32Array(s.positions.length);
      sceneToWorldInto(p, s.positions);
      m.defineMesh(id, p, s.indices);
    };
    def(SHAPE_ARROW, coneAlongNorth(0.9, 2.6, 16));
    def(SHAPE_RING, flatRing(2.1, 2.5, 40));
    def(SHAPE_BEAM, openCylinder(0.18, BEAM_H, 10));
    def(SHAPE_GEM, octahedron(1.1));
    def(SHAPE_BASE, flatRing(0.9, 1.4, 32));
    m.setHemisphere(
      linearOf(HEMI_SKY).map((c) => c * HEMI_INTENSITY) as Rgb,
      linearOf(HEMI_GROUND).map((c) => c * HEMI_INTENSITY) as Rgb,
    );
    v.setLight(SUN_TRAVEL_AC, SUN_INTENSITY);
  }

  private makeLabel(text: string, color: number | string): HTMLDivElement {
    const el = document.createElement('div');
    el.dataset.d3Label = '';
    el.textContent = text;
    el.style.cssText = `position:absolute;left:0;top:0;white-space:nowrap;font:600 12px Tahoma,Verdana,sans-serif;text-shadow:0 0 3px #000,0 0 3px #000;color:${typeof color === 'number' ? `#${color.toString(16).padStart(6, '0')}` : color};will-change:transform;display:none;`;
    this.labels.appendChild(el);
    return el;
  }

  setMeshes(set: DungeonMeshSet | null): void {
    const v = this.view;
    const m = v && !v.closed ? v.markers : null; // a view closed by a fault or the switch holds no meshes any more
    if (m) for (const l of this.layers) for (const id of l.ids) m.removeMesh(id);
    this.layers = [];
    if (!set || !m) return;
    for (const layer of set.layers) {
      const f: DungeonFloorMesh | undefined = set.byLayer.get(layer);
      if (!f) continue;
      const lo: LayerObj = { layer, ids: [], kinds: [] };
      for (const kind of KINDS) {
        const data = f[kind];
        if (data.length === 0) continue;
        const n = (data.length / 3) | 0;
        if (this.seq.length < n) { this.seq = new Uint32Array(n); for (let i = 0; i < n; i++) this.seq[i] = i; }
        const p = new Float32Array(n * 3);
        sceneToWorldInto(p, data);
        const id = this.nextMeshId++;
        // A triangle soup (every three vertices are one face): the indices run 0..n - 1, and the lit shade takes each face's normal from the screen.
        if (m.defineMesh(id, p, this.seq.subarray(0, n - (n % 3)))) { lo.ids.push(id); lo.kinds.push(kind); }
      }
      this.layers.push(lo);
    }
  }

  setFloorMode(m: 'ghost' | 'mine', currentLayer: number): void {
    this.mode = m; this.current = currentLayer;
  }

  setPlayer(p: V3, headingRad: number): void {
    this.px = p.x; this.py = p.y; this.pz = p.z; this.heading = headingRad;
    toScene(p.x, p.y, p.z + 0.4, this.markerAt);
  }

  setPins(pins: readonly DungeonPin[], count: number): void {
    while (this.pins.length < count) this.pins.push(this.makePin());
    this.pinCount = count;
    for (let i = 0; i < this.pins.length; i++) {
      const o = this.pins[i]!;
      if (i >= count) { o.label.style.display = 'none'; continue; }
      const p = pins[i]!;
      toScene(p.x, p.y, p.z, this.sv);
      o.x = this.sv.x; o.y = this.sv.y; o.z = this.sv.z;
      linearOf(p.color, o.rgb);
      o.label.style.color = p.color;
      if (o.lastName !== p.name) { o.lastName = p.name; o.lastD = -1; }
    }
  }

  private makePin(): PinObj {
    return { x: 0, y: 0, z: 0, rgb: [1, 1, 1], label: this.makeLabel('', '#fff'), lastD: -1, lastRel: -1, lastName: '' };
  }

  /** The cursor ray (NDC) on the plane y = ty, or null when it misses; valid after a render. */
  rayOnPlane(ndcX: number, ndcY: number, ty: number, out: V3): V3 | null {
    return rayOnPlaneInto(this.look, ndcX, ndcY, ty, out);
  }

  /** Size the canvas to the window's area (device pixels = CSS size x `dpr`); its content is gone until the next render. */
  resize(w: number, h: number, dpr: number): void {
    this.w = Math.max(1, w); this.h = Math.max(1, h);
    this.compassYaw = NaN; // the compass sits against the right edge: re-place it at the new width
    const bw = Math.max(1, Math.round(this.w * dpr)), bh = Math.max(1, Math.round(this.h * dpr));
    if (this.canvas.width !== bw) this.canvas.width = bw;
    if (this.canvas.height !== bh) this.canvas.height = bh;
  }

  private place(el: HTMLDivElement, x: number, y: number, z: number, dy: number): void {
    const p = projectInto(this.look, x, y, z, this.proj);
    el.style.display = p.visible ? 'block' : 'none';
    if (p.visible) el.style.transform = `translate(${((p.x + 1) * 0.5 * this.w).toFixed(0)}px,${((1 - p.y) * 0.5 * this.h + dy).toFixed(0)}px) translate(-50%,-100%)`;
  }

  private item(v: SceneView, mesh: number, x: number, y: number, z: number, yaw: number, rgb: Rgb, a: number, shade: number, depth: number, order: number): void {
    const it = v.markers.next();
    it.mesh = mesh; it.x = x; it.y = y; it.z = z; it.yaw = yaw;
    it.r = rgb[0]; it.g = rgb[1]; it.b = rgb[2]; it.a = a;
    it.blend = SCENE_BLEND_NORMAL; it.shade = shade; it.cull = SCENE_CULL_NONE; it.depth = depth; it.order = order;
  }

  render(o: OrbitState): void {
    cameraPosition(o, this.cam);
    lookCameraInto(this.look, this.cam, o.tx, o.ty, o.tz, this.w / this.h);
    const v = this.view;
    if (v && !v.closed) {
      this.eyeW[0] = this.cam.x; this.eyeW[1] = this.cam.y; this.eyeW[2] = -this.cam.z;
      this.targetW[0] = o.tx; this.targetW[1] = o.ty; this.targetW[2] = -o.tz;
      v.setLookAt(this.eyeW, this.targetW, DUNGEON_FOV_DEG, DUNGEON_NEAR, DUNGEON_FAR);
      v.markers.begin();
      // The floors: the current one solid (it writes depth), the others ghosted (they only test it); ghosts draw after it.
      for (const l of this.layers) {
        const cur = l.layer === this.current;
        if (!cur && this.mode !== 'ghost') continue;
        for (let i = 0; i < l.ids.length; i++) {
          const kind = l.kinds[i]!;
          this.item(v, l.ids[i]!, 0, 0, 0, 0, this.kindRgb[kind], KIND_ALPHA[kind][cur ? 0 : 1], SCENE_SHADE_LIT, cur ? SCENE_DEPTH_WRITE : SCENE_DEPTH_DEFAULT, cur ? 0 : 1);
        }
      }
      const mk = this.markerAt;
      this.item(v, SHAPE_ARROW, mk.x, mk.y, -mk.z, this.heading, this.playerRgb, 1, SCENE_SHADE_COLOR, SCENE_DEPTH_OFF, 9);
      this.item(v, SHAPE_RING, mk.x, mk.y, -mk.z, this.heading, this.playerRgb, 0.55, SCENE_SHADE_COLOR, SCENE_DEPTH_OFF, 9);
      for (let i = 0; i < this.pinCount; i++) {
        const p = this.pins[i]!;
        this.item(v, SHAPE_BEAM, p.x, p.y, -p.z, 0, p.rgb, 0.55, SCENE_SHADE_COLOR, SCENE_DEPTH_OFF, 8);
        this.item(v, SHAPE_GEM, p.x, p.y + BEAM_H, -p.z, 0, p.rgb, 1, SCENE_SHADE_COLOR, SCENE_DEPTH_OFF, 8);
        this.item(v, SHAPE_BASE, p.x, p.y, -p.z, 0, p.rgb, 0.8, SCENE_SHADE_COLOR, SCENE_DEPTH_OFF, 8);
      }
      v.draw(this.canvas);
    }

    const mk = this.markerAt;
    this.place(this.playerLabel, mk.x, mk.y, mk.z, -14);
    for (let i = 0; i < this.pinCount; i++) {
      const pin = this.pins[i]!;
      this.place(pin.label, pin.x, pin.y + BEAM_H + 1.5, pin.z, 0);
      const gx = pin.x - this.px; const gy = -pin.z - this.py; const gz = pin.y - this.pz;
      const d = Math.round(Math.sqrt(gx * gx + gy * gy + gz * gz));
      const r = floorRelation(pin.y, this.pz);
      const rel = r === 'same' ? 0 : r === 'above' ? 1 : 2;
      if (d !== pin.lastD || rel !== pin.lastRel) {
        pin.lastD = d; pin.lastRel = rel;
        pin.label.textContent = `${pin.lastName} - ${d} m${SUFFIX[rel]}`;
      }
    }
    if (o.yaw !== this.compassYaw) {
      this.compassYaw = o.yaw;
      // North on screen: right = sin(yaw), up = cos(yaw) (camera forward on the ground is (-sin yaw, -cos yaw)).
      this.compass.style.display = 'block';
      this.compass.style.transform = `translate(${(this.w - 34 + Math.sin(o.yaw) * 14).toFixed(1)}px,${(30 - Math.cos(o.yaw) * 14).toFixed(1)}px) translate(-50%,-50%)`;
    }
  }

  dispose(): void {
    this.view?.close(); // frees the viewport and every mesh it holds
    this.labels.remove();
  }
}
