/**
 * Dungeon 3D View, the three.js side: one scene of per-floor meshes (current floor opaque, the others ghosted or hidden),
 * a player arrow and ring, pin beams and gems, and HTML labels placed by projection. Everything is built once;
 * render() reuses scratch vectors and allocates nothing, labels only touch the DOM when their text changes.
 */
import * as THREE from 'three';
import { DUNGEON_FLOOR_COLOR, DUNGEON_STAIRS_COLOR, DUNGEON_WALL_COLOR } from '../../ui/radar/DungeonRadarLayer';
import type { DungeonPin } from '../pins/pinRadar';
import { cameraPosition, type OrbitState } from './orbitCamera';
import { floorRelation, toScene, type V3 } from './dungeonFrame';
import type { DungeonFloorMesh, DungeonMeshSet } from './dungeonMesh';

export interface Dungeon3DViewDeps { makeRenderer(canvas: HTMLCanvasElement): THREE.WebGLRenderer }

const PLAYER_COLOR = 0x4fe3c1;
const BEAM_H = 9;
const SUFFIX = ['', ' (above)', ' (below)'] as const;
type Kind = 'floor' | 'stairs' | 'walls';
const KIND_COLOR: Record<Kind, string> = { floor: DUNGEON_FLOOR_COLOR, stairs: DUNGEON_STAIRS_COLOR, walls: DUNGEON_WALL_COLOR };
const KIND_ALPHA: Record<Kind, readonly [number, number]> = { floor: [0.96, 0.16], stairs: [0.96, 0.16], walls: [0.88, 0.07] };

interface PinObj { group: THREE.Group; beam: THREE.MeshBasicMaterial; gem: THREE.MeshBasicMaterial; base: THREE.MeshBasicMaterial; label: HTMLDivElement; lastD: number; lastRel: number; lastName: string }
interface LayerObj { layer: number; meshes: THREE.Mesh[]; kinds: Kind[] }

export class Dungeon3DView {
  /** Holds the pin, player and compass labels; the window puts it over the canvas. */
  readonly labels: HTMLDivElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly canvas: HTMLCanvasElement;
  /** Public for tests (draw-order assertions); the window never touches it. */
  readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(45, 1, 0.5, 600);
  private readonly rig = new THREE.Group();
  private readonly player = new THREE.Group();
  private readonly playerLabel: HTMLDivElement;
  private readonly compass: HTMLDivElement;
  private readonly materials = new Map<string, THREE.MeshLambertMaterial>();
  private readonly pinGeo = {
    beam: new THREE.CylinderGeometry(0.18, 0.18, BEAM_H, 10, 1, true).translate(0, BEAM_H / 2, 0),
    gem: new THREE.OctahedronGeometry(1.1),
    base: new THREE.RingGeometry(0.9, 1.4, 32).rotateX(-Math.PI / 2),
  };
  private readonly extra: { dispose(): void }[] = [];
  private layers: LayerObj[] = [];
  private pins: PinObj[] = [];
  private pinCount = 0;
  private mode: 'ghost' | 'mine' = 'ghost';
  private current = 0;
  private px = 0; private py = 0; private pz = 0;
  private w = 1; private h = 1;
  private compassYaw = NaN;
  private readonly cam: V3 = { x: 0, y: 0, z: 0 };
  private readonly sv: V3 = { x: 0, y: 0, z: 0 };
  private readonly proj = new THREE.Vector3();
  private readonly ray = new THREE.Vector3();
  private readonly top = new THREE.Vector3();

  constructor(canvas: HTMLCanvasElement, deps: Dungeon3DViewDeps) {
    this.canvas = canvas;
    this.renderer = deps.makeRenderer(canvas);
    this.scene.add(new THREE.HemisphereLight(0xfff2dd, 0x221a12, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.2);
    sun.position.set(-30, 80, -20);
    this.scene.add(sun, this.rig);

    const arrow = new THREE.Mesh(new THREE.ConeGeometry(0.9, 2.6, 16).rotateX(-Math.PI / 2), this.basic(PLAYER_COLOR, 1));
    const ring = new THREE.Mesh(new THREE.RingGeometry(2.1, 2.5, 40).rotateX(-Math.PI / 2), this.basic(PLAYER_COLOR, 0.55));
    arrow.renderOrder = ring.renderOrder = 9;
    this.player.add(arrow, ring);
    this.scene.add(this.player);

    this.labels = document.createElement('div');
    this.labels.style.cssText = 'position:absolute;left:0;top:0;right:0;bottom:0;overflow:hidden;pointer-events:none;';
    this.playerLabel = this.makeLabel('You', PLAYER_COLOR);
    this.compass = this.makeLabel('N', 0xf3dc9a);
    this.compass.style.left = '0';
    this.compass.style.top = '0';
  }

  private basic(color: number | string, opacity: number): THREE.MeshBasicMaterial {
    const m = new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthTest: false, side: THREE.DoubleSide });
    this.extra.push(m);
    return m;
  }

  private makeLabel(text: string, color: number | string): HTMLDivElement {
    const el = document.createElement('div');
    el.dataset.d3Label = '';
    el.textContent = text;
    el.style.cssText = `position:absolute;left:0;top:0;white-space:nowrap;font:600 12px Tahoma,Verdana,sans-serif;text-shadow:0 0 3px #000,0 0 3px #000;color:${typeof color === 'number' ? `#${color.toString(16).padStart(6, '0')}` : color};will-change:transform;display:none;`;
    this.labels.appendChild(el);
    return el;
  }

  private material(kind: Kind, ghost: boolean): THREE.MeshLambertMaterial {
    const key = `${kind}${ghost ? 'g' : 'c'}`;
    let m = this.materials.get(key);
    if (!m) {
      m = new THREE.MeshLambertMaterial({
        color: KIND_COLOR[kind], side: THREE.DoubleSide, flatShading: true, transparent: true,
        opacity: KIND_ALPHA[kind][ghost ? 1 : 0], depthWrite: !ghost,
      });
      this.materials.set(key, m);
    }
    return m;
  }

  setMeshes(set: DungeonMeshSet | null): void {
    for (const l of this.layers) for (const m of l.meshes) { this.rig.remove(m); m.geometry.dispose(); }
    this.layers = [];
    if (!set) return;
    for (const layer of set.layers) {
      const f: DungeonFloorMesh | undefined = set.byLayer.get(layer);
      if (!f) continue;
      const lo: LayerObj = { layer, meshes: [], kinds: [] };
      for (const kind of ['floor', 'stairs', 'walls'] as const) {
        const data = f[kind];
        if (data.length === 0) continue;
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(data, 3));
        g.computeVertexNormals();
        const mesh = new THREE.Mesh(g, this.material(kind, true));
        mesh.frustumCulled = false;
        this.rig.add(mesh);
        lo.meshes.push(mesh); lo.kinds.push(kind);
      }
      this.layers.push(lo);
    }
    this.applyFloors();
  }

  setFloorMode(m: 'ghost' | 'mine', currentLayer: number): void {
    this.mode = m; this.current = currentLayer;
    this.applyFloors();
  }

  private applyFloors(): void {
    for (const l of this.layers) {
      const cur = l.layer === this.current;
      for (let i = 0; i < l.meshes.length; i++) {
        const mesh = l.meshes[i]!;
        mesh.visible = cur || this.mode === 'ghost';
        mesh.material = this.material(l.kinds[i]!, !cur);
        mesh.renderOrder = cur ? 0 : 1;
      }
    }
  }

  setPlayer(p: V3, headingRad: number): void {
    this.px = p.x; this.py = p.y; this.pz = p.z;
    toScene(p.x, p.y, p.z + 0.4, this.sv);
    this.player.position.set(this.sv.x, this.sv.y, this.sv.z);
    this.player.rotation.y = -headingRad;
  }

  setPins(pins: readonly DungeonPin[], count: number): void {
    while (this.pins.length < count) this.pins.push(this.makePin());
    this.pinCount = count;
    for (let i = 0; i < this.pins.length; i++) {
      const o = this.pins[i]!;
      const on = i < count;
      o.group.visible = on;
      if (!on) { o.label.style.display = 'none'; continue; }
      const p = pins[i]!;
      toScene(p.x, p.y, p.z, this.sv);
      o.group.position.set(this.sv.x, this.sv.y, this.sv.z);
      o.beam.color.set(p.color); o.gem.color.set(p.color); o.base.color.set(p.color);
      o.label.style.color = p.color;
      if (o.lastName !== p.name) { o.lastName = p.name; o.lastD = -1; }
    }
  }

  private makePin(): PinObj {
    const beam = this.basic(0xffffff, 0.55); const gem = this.basic(0xffffff, 1); const base = this.basic(0xffffff, 0.8);
    const group = new THREE.Group();
    const parts = [new THREE.Mesh(this.pinGeo.beam, beam), new THREE.Mesh(this.pinGeo.gem, gem), new THREE.Mesh(this.pinGeo.base, base)];
    parts[1]!.position.y = BEAM_H;
    for (const m of parts) m.renderOrder = 8;
    group.add(...parts);
    this.scene.add(group);
    return { group, beam, gem, base, label: this.makeLabel('', '#fff'), lastD: -1, lastRel: -1, lastName: '' };
  }

  /** The cursor ray (NDC) on the plane y = ty, or null when it misses; valid after a render. */
  rayOnPlane(ndcX: number, ndcY: number, ty: number, out: V3): V3 | null {
    this.ray.set(ndcX, ndcY, 0.5).unproject(this.camera).sub(this.camera.position);
    if (!(Math.abs(this.ray.y) > 1e-6)) return null;
    const t = (ty - this.camera.position.y) / this.ray.y;
    if (!(t > 0) || !Number.isFinite(t)) return null;
    out.x = this.camera.position.x + this.ray.x * t; out.y = ty; out.z = this.camera.position.z + this.ray.z * t;
    return out;
  }

  resize(w: number, h: number, dpr: number): void {
    this.w = Math.max(1, w); this.h = Math.max(1, h);
    this.compassYaw = NaN; // the compass sits against the right edge: re-place it at the new width
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(this.w, this.h, false);
    this.camera.aspect = this.w / this.h;
    this.camera.updateProjectionMatrix();
  }

  private place(el: HTMLDivElement, v: THREE.Vector3, dy: number): void {
    this.proj.copy(v).project(this.camera);
    const show = this.proj.z > -1 && this.proj.z < 1;
    el.style.display = show ? 'block' : 'none';
    if (show) el.style.transform = `translate(${((this.proj.x + 1) * 0.5 * this.w).toFixed(0)}px,${((1 - this.proj.y) * 0.5 * this.h + dy).toFixed(0)}px) translate(-50%,-100%)`;
  }

  render(o: OrbitState): void {
    cameraPosition(o, this.cam);
    this.camera.position.set(this.cam.x, this.cam.y, this.cam.z);
    this.camera.lookAt(o.tx, o.ty, o.tz);
    this.camera.updateMatrixWorld();
    this.renderer.render(this.scene, this.camera);

    this.place(this.playerLabel, this.player.position, -14);
    for (let i = 0; i < this.pinCount; i++) {
      const pin = this.pins[i]!;
      const gp = pin.group.position;
      this.top.set(gp.x, gp.y + BEAM_H + 1.5, gp.z);
      this.place(pin.label, this.top, 0);
      const gx = gp.x - this.px; const gy = -gp.z - this.py; const gz = gp.y - this.pz;
      const d = Math.round(Math.sqrt(gx * gx + gy * gy + gz * gz));
      const r = floorRelation(gp.y, this.pz);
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
    for (const l of this.layers) for (const m of l.meshes) m.geometry.dispose();
    for (const m of this.materials.values()) m.dispose();
    for (const e of this.extra) e.dispose();
    for (const g of Object.values(this.pinGeo)) g.dispose();
    this.player.traverse((o) => { if (o instanceof THREE.Mesh) o.geometry.dispose(); });
    this.labels.remove();
    this.renderer.dispose();
    // dispose() frees three's resources, not the GL context; release it (browser cap 16) and mark the loss deliberate.
    this.canvas.dataset.acIntentionalLoss = '1';
    this.renderer.forceContextLoss();
  }
}
