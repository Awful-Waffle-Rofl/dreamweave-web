/**
 * DreamWeave fork, auto-play: Patrol's ground markers (design "Patrol"). The next PATROL_MARKERS_SHOWN points of the
 * route the character will run to are drawn as glowing rings lying on the ground; the next one is brighter and larger,
 * and they all go when Patrol stops. The whole route loop is drawn between them as a ground ribbon (routePath.ts, owner 2026-12-05; a 1 px GL line was invisible in play). Modelled on quests/QuestMarkerOverlay: a pool of meshes in one Group, built once
 * and reused, geometry and materials shared, so an update allocates nothing and a marker costs one draw. Nothing is
 * read from the dats. Points are in render-world axes (x east, y height, z north); main.ts places them, at most every
 * 250 ms.
 */
import * as THREE from 'three';
import { RibbonBuffers } from './routePath.js';

/** How many upcoming points are shown, the next one first. */
export const PATROL_MARKERS_SHOWN = 3;
/** Opacity of the route ribbon (its bright and dim parts differ in colour, not opacity). */
export const PATROL_RIBBON_OPACITY = 0.8;

/** The reusable render-frame point buffer main.ts fills each update (one slot per ring). */
export function createPatrolScratch(): Array<{ x: number; y: number; z: number }> {
  return Array.from({ length: PATROL_MARKERS_SHOWN }, () => ({ x: 0, y: 0, z: 0 }));
}
/** Opacity of the next point's ring and of the later ones. */
export const PATROL_NEXT_OPACITY = 0.95;
export const PATROL_LATER_OPACITY = 0.35;
const RING_INNER_M = 0.9, RING_OUTER_M = 1.3, NEXT_SCALE = 1.35, LIFT_M = 0.12;
/**
 * Depth-tested (owner 2026-12-07: walls, ceilings, floors above and hills must hide the route; only what is naturally in
 * view shows), never depth-written. The negative polygon offset pulls the flat ribbon and rings toward the camera so they
 * win against the floor they lie on (they are also lifted a few cm) without z-fighting.
 */
const GROUND_OFFSET = { depthTest: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 } as const;
const COLOR_NEXT = 0x7fe9ff, COLOR_LATER = 0x3aa6c8;

export class PatrolMarkerOverlay {
  readonly group = new THREE.Group();
  private readonly geometry = new THREE.RingGeometry(RING_INNER_M, RING_OUTER_M, 28);
  private readonly nextMat = new THREE.MeshBasicMaterial({
    color: COLOR_NEXT, transparent: true, opacity: PATROL_NEXT_OPACITY, ...GROUND_OFFSET, side: THREE.DoubleSide, fog: false,
  });
  private readonly laterMat = new THREE.MeshBasicMaterial({
    color: COLOR_LATER, transparent: true, opacity: PATROL_LATER_OPACITY, ...GROUND_OFFSET, side: THREE.DoubleSide, fog: false,
  });
  private readonly pool: THREE.Mesh[] = [];
  /** The route ribbon: fixed-size position, colour and index buffers, its draw range following the path drawn. */
  readonly ribbonBuffers = new RibbonBuffers();
  private readonly ribbonGeometry = new THREE.BufferGeometry();
  private readonly ribbonPositions = new THREE.BufferAttribute(this.ribbonBuffers.position, 3);
  private readonly ribbonColors = new THREE.BufferAttribute(this.ribbonBuffers.color, 3);
  private readonly ribbonMat = new THREE.MeshBasicMaterial({
    vertexColors: true, transparent: true, opacity: PATROL_RIBBON_OPACITY, ...GROUND_OFFSET, side: THREE.DoubleSide, fog: false,
  });
  readonly ribbon: THREE.Mesh;

  constructor(private readonly scene: THREE.Object3D) {
    this.group.name = 'patrol-markers';
    this.group.visible = false;
    this.ribbonPositions.setUsage(THREE.DynamicDrawUsage);
    this.ribbonColors.setUsage(THREE.DynamicDrawUsage);
    this.ribbonGeometry.setAttribute('position', this.ribbonPositions);
    this.ribbonGeometry.setAttribute('color', this.ribbonColors);
    this.ribbonGeometry.setIndex(new THREE.BufferAttribute(this.ribbonBuffers.index, 1));
    this.ribbonGeometry.setDrawRange(0, 0);
    this.ribbon = new THREE.Mesh(this.ribbonGeometry, this.ribbonMat);
    this.ribbon.frustumCulled = false; // the buffer moves; a bounding sphere computed once would cull it wrongly
    this.ribbon.renderOrder = 11;
    this.ribbon.raycast = () => {};
    this.ribbon.visible = false;
    this.group.add(this.ribbon);
    for (let i = 0; i < PATROL_MARKERS_SHOWN; i++) {
      const m = new THREE.Mesh(this.geometry, this.laterMat);
      m.rotation.x = -Math.PI / 2; // flat on the ground
      m.renderOrder = 11;
      m.raycast = () => {}; // never under the mouse
      m.visible = false;
      this.pool.push(m);
      this.group.add(m);
    }
  }

  /** The pooled ring meshes (a renderer other than three that draws them reads their place, scale, material and visibility; see dreamweave/acgl2/markerAdopter.ts). */
  get ringMeshes(): readonly THREE.Mesh[] { return this.pool; }

  /** Shows the PATROL_MARKERS_SHOWN points from `next` on (wrapping round the route), `next` brightest; no points clears. */
  setPoints(points: ReadonlyArray<{ x: number; y: number; z: number }>, next: number): void {
    const n = points.length;
    if (!n) { this.clear(); return; }
    const shown = Math.min(PATROL_MARKERS_SHOWN, n);
    const start = ((Math.trunc(next) % n) + n) % n;
    for (let i = 0; i < this.pool.length; i++) {
      const mesh = this.pool[i];
      if (i >= shown) { mesh.visible = false; continue; }
      const p = points[(start + i) % n];
      mesh.position.set(p.x, p.y + LIFT_M, p.z);
      mesh.material = i === 0 ? this.nextMat : this.laterMat;
      mesh.scale.setScalar(i === 0 ? NEXT_SCALE : 1);
      mesh.visible = true;
    }
    this.group.visible = true;
    if (!this.group.parent) this.scene.add(this.group);
  }

  /**
   * Shows the ribbon RibbonBuffers holds (routePath.buildRibbon wrote it; `vertices` is its return): the draw range follows
   * the path, and fewer than two path vertices draw nothing.
   */
  showRibbon(vertices: number): void {
    const pathVerts = vertices >> 1;
    this.ribbonPositions.needsUpdate = true;
    this.ribbonColors.needsUpdate = true;
    this.ribbonGeometry.setDrawRange(0, pathVerts >= 2 ? (pathVerts - 1) * 6 : 0);
    this.ribbon.visible = pathVerts >= 2;
  }

  clear(): void {
    for (const m of this.pool) m.visible = false;
    this.ribbon.visible = false;
    this.ribbonGeometry.setDrawRange(0, 0);
    this.group.visible = false;
  }

  dispose(): void {
    this.clear();
    this.group.removeFromParent();
    this.geometry.dispose();
    this.ribbonGeometry.dispose();
    this.ribbonMat.dispose();
    this.nextMat.dispose();
    this.laterMat.dispose();
  }
}
