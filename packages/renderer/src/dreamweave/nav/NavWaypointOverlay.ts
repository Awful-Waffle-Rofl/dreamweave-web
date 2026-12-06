/**
 * DreamWeave Nav-to: the next waypoint in the world. One pooled marker (a beam, a ground ring and a label sprite) drawn like a
 * pin's light beam but thinner, shorter and gray: half the pin beam's width and half its height. Its label reads
 * "2/4 Take Portal to Holtburg 340 m" (step x of n, the server's label, the live distance to the waypoint).
 *
 * Outdoors it is a beam (and a ring within NAV_RING_RANGE metres). Pins' beams do not draw indoors, so a waypoint inside a
 * dungeon or building is a small gray column with the ring and label, shown only while the viewer is indoors in the same
 * landblock. Nothing draws for a NoWaypoint step, for a step in another realm than the player's, or with no route.
 *
 * The meshes are top-level scene children (the indoor two-pass draw places them by position) with raycast off and fog off. A far
 * beam shares the pin beams' far-plane depth patch and program. The label texture is rebuilt only when its text changes
 * (distance quantised: whole metres under 100 m, 10 m under 1 km, 100 m beyond); a steady frame builds no strings or textures.
 */
import * as THREE from 'three';
import { formatDistance } from './navStepText.js';
import { NAV_COLOR, nextWaypoint, waypointInRealm, waypointLabelText, type NavTarget, type NavWaypoint } from './navWaypoint.js';
import type { NavState } from './navStore.js';
import {
  PIN_BEAM_HEIGHT, PIN_FAR_DEPTH_KEY, PIN_FAR_DEPTH_UNIFORM, canvasPinLabelFactory, patchFarBeamDepth, pinBeamGeometry, pinRingGeometry,
} from '../pins/PinBeamOverlay.js';
import { beamPlacement, pinWorld, type Vec3 } from '../pins/pinPlacement.js';
import type { NametagTextureFactory } from '../../scene/Nametags.js';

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
export const NAV_BEAM_NAME = 'nav-beam';
export const NAV_RING_NAME = 'nav-ring';
export const NAV_LABEL_NAME = 'nav-label';
const FAR_PROGRAM_KEY = 'dwPinFar';

/** The label's distance rounded as the label shows it. */
export function quantiseNavDistance(m: number): number {
  if (m < 100) return Math.round(m);
  if (m < 1000) return Math.round(m / 10) * 10;
  return Math.round(m / 100) * 100;
}

export type NavMarkerMode = 'beam' | 'column' | 'none';

export class NavWaypointOverlay {
  private readonly beamGeo = pinBeamGeometry();
  private readonly ringGeo = pinRingGeometry();
  private readonly beam: THREE.Mesh;
  private readonly ring: THREE.Mesh;
  private readonly label: THREE.Sprite;
  private readonly added = new Set<THREE.Object3D>();
  private waypoint: NavWaypoint | null = null;
  private world: Vec3 = { x: 0, y: 0, z: 0 };
  private labelKey = -1;
  private labelFor: NavWaypoint | null = null;
  private labelText = '';
  private aspect = 1;
  /** Label textures built since construction (tests: unchanged text builds nothing). */
  textureDraws = 0;
  /** Reused label anchor (no per-frame object). */
  private readonly at = { x: 0, y: 0, z: 0 };

  constructor(private readonly scene: THREE.Object3D, private readonly textures: NametagTextureFactory = canvasPinLabelFactory) {
    const mat = new THREE.MeshBasicMaterial({
      color: NAV_COLOR, vertexColors: true, transparent: true, blending: THREE.AdditiveBlending,
      depthTest: true, depthWrite: false, fog: false, side: THREE.DoubleSide,
    });
    const farFlag = { value: 0 };
    mat.userData[PIN_FAR_DEPTH_KEY] = farFlag;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms[PIN_FAR_DEPTH_UNIFORM] = farFlag;
      shader.vertexShader = patchFarBeamDepth(shader.vertexShader);
    };
    mat.customProgramCacheKey = () => FAR_PROGRAM_KEY;
    this.beam = new THREE.Mesh(this.beamGeo, mat);
    this.beam.name = NAV_BEAM_NAME;
    this.ring = new THREE.Mesh(this.ringGeo, mat);
    this.ring.name = NAV_RING_NAME;
    this.ring.scale.setScalar(RING_RADIUS);
    this.label = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthTest: true, depthWrite: false, fog: false }));
    this.label.name = NAV_LABEL_NAME;
    this.label.center.set(0.5, 0);
    this.label.renderOrder = 11;
    for (const o of [this.beam, this.ring, this.label]) {
      o.visible = false;
      o.raycast = () => {};
      o.userData.indoorAnchor = (out: THREE.Vector3) => out.copy(o.position);
    }
  }

  /** What is drawn now (tests). */
  mode: NavMarkerMode = 'none';
  get beamMesh(): THREE.Mesh { return this.beam; }
  get ringMesh(): THREE.Mesh { return this.ring; }
  get labelSprite(): THREE.Sprite { return this.label; }
  /** The label text on the sprite now (tests). */
  get text(): string { return this.labelText; }

  /**
   * Each frame. `target` is what the route leads to (the last Walk's end). `viewer` is the player's world position,
   * `viewerCellId` the radar's viewer cell, `playerRealm` null when unknown.
   */
  update(
    state: NavState, target: NavTarget | null, viewer: Vec3, viewerIndoors: boolean, viewerCellId: number,
    playerRealm: number | null, camera: THREE.PerspectiveCamera,
  ): void {
    const w = nextWaypoint(state, target);
    if (!w || !waypointInRealm(w, playerRealm)) { this.hide(); return; }
    if (w.indoor) {
      if (!viewerIndoors || (w.cell >>> 16) !== (viewerCellId >>> 16)) { this.hide(); return; }
    } else if (viewerIndoors) { this.hide(); return; }
    if (this.waypoint !== w) {
      this.waypoint = w;
      this.world = pinWorld({ cellId: w.cell, x: w.x, y: w.y, z: w.z });
    }
    const p = beamPlacement(viewer, this.world, camera.far);
    const cp = camera.position;
    const camDist = Math.hypot(p.x - cp.x, p.y - cp.y, p.z - cp.z);
    const mat = this.beam.material as THREE.Material;
    this.beam.position.set(p.x, p.y, p.z);
    if (w.indoor) {
      this.mode = 'column';
      mat.userData[PIN_FAR_DEPTH_KEY].value = 0;
      this.beam.scale.set(NAV_COLUMN_RADIUS, NAV_COLUMN_HEIGHT / PIN_BEAM_HEIGHT, NAV_COLUMN_RADIUS);
      this.show(this.beam, true);
      this.ring.position.set(p.x, p.y + RING_LIFT, p.z);
      this.show(this.ring, true);
      this.at.x = p.x; this.at.y = p.y + NAV_COLUMN_HEIGHT + LABEL_LIFT_COLUMN; this.at.z = p.z;
    } else {
      this.mode = 'beam';
      const radius = Math.max(NAV_BEAM_RADIUS, camDist * NAV_BEAM_RADIUS_PER_METRE);
      mat.userData[PIN_FAR_DEPTH_KEY].value = p.far ? 1 : 0;
      this.beam.scale.set(radius, NAV_BEAM_HEIGHT / PIN_BEAM_HEIGHT, radius);
      this.show(this.beam, true);
      if (!p.far && p.distance <= NAV_RING_RANGE) {
        this.ring.position.set(p.x, p.y + RING_LIFT, p.z);
        this.show(this.ring, true);
      } else this.ring.visible = false;
      this.at.x = p.x; this.at.y = p.y + LABEL_LIFT_BEAM; this.at.z = p.z;
    }
    this.drawLabel(w, p.distance, camDist);
  }

  private drawLabel(w: NavWaypoint, distance: number, camDist: number): void {
    const key = quantiseNavDistance(distance);
    const mat = this.label.material;
    if (key !== this.labelKey || w !== this.labelFor) {
      this.labelKey = key;
      this.labelFor = w;
      const text = waypointLabelText(w, formatDistance(key));
      if (text !== this.labelText) {
        const t = this.textures(text, NAV_COLOR);
        if (!t) {
          mat.map?.dispose();
          mat.map = null;
          mat.needsUpdate = true;
          this.labelText = '';
          this.label.visible = false;
          return;
        }
        this.textureDraws++;
        mat.map?.dispose();
        mat.map = t.texture;
        mat.needsUpdate = true;
        this.labelText = text;
        this.aspect = t.height > 0 ? t.width / t.height : 1;
      }
    }
    if (!mat.map) { this.label.visible = false; return; }
    const size = Math.min(LABEL_SIZE_MAX, Math.max(LABEL_SIZE_MIN, camDist * LABEL_SIZE_PER_METRE));
    this.label.position.set(this.at.x, this.at.y, this.at.z);
    this.label.scale.set(size * this.aspect, size, 1);
    this.show(this.label, true);
  }

  private show(o: THREE.Object3D, on: boolean): void {
    if (on && !this.added.has(o)) { this.scene.add(o); this.added.add(o); }
    o.visible = on;
  }

  private hide(): void {
    this.mode = 'none';
    this.beam.visible = false;
    this.ring.visible = false;
    this.label.visible = false;
  }

  /** Everything hidden (the pooled meshes and the label texture stay). */
  clear(): void { this.hide(); this.waypoint = null; }

  dispose(): void {
    this.hide();
    for (const o of [this.beam, this.ring, this.label]) o.removeFromParent();
    this.label.material.map?.dispose();
    this.label.material.dispose();
    (this.beam.material as THREE.Material).dispose();
    this.added.clear();
    this.beamGeo.dispose();
    this.ringGeo.dispose();
  }
}
