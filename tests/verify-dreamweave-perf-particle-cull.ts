/**
 * DreamWeave perf - particle cull (packages/renderer/src/dreamweave/perf/particleCull.ts). Two switches, each tested on what the draw and
 * update paths RECEIVE, driving the shipped ParticleSystem (no source reading):
 *
 *  - the draw-time frustum cull: every emitter mesh is frustum-culled against the sphere of the instances it was just given, and the
 *    renderer's own intersectsFrustum answers from that sphere. The renderer's transparent sort key (mesh.boundingSphere centre) stays untouched.
 *  - retail's in-view freeze (CPhysicsObj::ShouldDrawParticles @ 0050fe60 + CLandCell::IsInView @ 00532cb0): an OUTDOOR emitter whose parent's land
 *    cell is outside the camera frustum takes the degraded-out path; an indoor (non-land-cell) one never does.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { ParticleSystem, type ParticleView } from '../packages/renderer/src/effects/ParticleSystem.js';
import { fallbackParticleGfx } from '../packages/renderer/src/effects/ParticleGfx.js';
import { makeEmitterFrameSource } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
import {
  BoundsAccumulator, boxOutsideFrustum, geometryReach, landCellInView, particleCullStats, setParticleDrawCullOverride, setParticleViewFreezeOverride,
  updateViewFrustum, LAND_CELL_M, IN_VIEW_SLACK_M,
} from '../packages/renderer/src/dreamweave/perf/particleCull.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';

function emitterInfo(over: Partial<ParticleEmitterInfo> = {}): ParticleEmitterInfo {
  return {
    id: 0x32000001, emitterType: 1, particleType: 1, gfxObjId: 0, hwGfxObjId: 0x01000001,
    birthrate: 0.1, maxParticles: 20, initialParticles: 4, totalParticles: 0, totalSeconds: 0,
    lifespan: 1, lifespanRand: 0, offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0,
    a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0,
    c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0, startScale: 1, finalScale: 1, scaleRand: 0,
    startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0,
    ...over,
  } as ParticleEmitterInfo;
}
/** A HW GfxObj without a degrade chain: degrade distance 100 m. */
const sprite = () => ({ gfx: { ...fallbackParticleGfx(1), degrades: [] } });

/** A camera at the origin looking down -z (three.js default), 60 degrees, far 2000. */
function camera(): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 2000);
  c.updateMatrixWorld(true);
  return c;
}
function frustumOf(c: THREE.Camera): THREE.Frustum { return updateViewFrustum(new THREE.Frustum(), c as THREE.PerspectiveCamera); }

/** One outdoor (land-cell tagged) or indoor emitter at a three.js world position, with a view whose frustum is the camera's. */
function rig(at: THREE.Vector3, opts: { outdoor?: boolean; info?: Partial<ParticleEmitterInfo>; frustum?: boolean } = {}) {
  const scene = new THREE.Scene();
  const parent = new THREE.Object3D();
  if (opts.outdoor !== false) parent.userData[DegradeLod.LAND_CELL_KEY] = true;
  parent.position.copy(at);
  scene.add(parent);
  parent.updateMatrixWorld(true);
  const cam = camera();
  const view: ParticleView = { viewer: new THREE.Vector3(0, 0, 0) };
  if (opts.frustum !== false) view.frustum = frustumOf(cam);
  const sys = new ParticleSystem(emitterInfo(opts.info), 0xffffff, sprite(), makeEmitterFrameSource(parent, { x: 0, y: 0, z: 0 }));
  sys.setView(view);
  const drawRoot = sys.object3D.children[0] as THREE.Object3D;
  const meshes = (): THREE.InstancedMesh[] => drawRoot.children.filter((o): o is THREE.InstancedMesh => (o as THREE.InstancedMesh).isInstancedMesh);
  const move = (p: THREE.Vector3): void => { parent.position.copy(p); parent.updateMatrixWorld(true); };
  return { scene, parent, cam, view, sys, drawRoot, meshes, move };
}

const AHEAD = new THREE.Vector3(0, 0, -40);
const BEHIND = new THREE.Vector3(0, 0, 60);

beforeEach(() => {
  setParticleDrawCullOverride(true);
  setParticleViewFreezeOverride(true);
  for (const k of Object.keys(particleCullStats) as (keyof typeof particleCullStats)[]) particleCullStats[k] = 0;
});
afterEach(() => {
  setParticleDrawCullOverride(null);
  setParticleViewFreezeOverride(null);
});

describe('boxOutsideFrustum / landCellInView', () => {
  const f = frustumOf(camera());
  it('a box straight ahead is inside, a box behind the camera is outside, one far to the side is outside', () => {
    expect(boxOutsideFrustum(f, -1, -1, -41, 1, 1, -39, 0)).toBe(false);
    expect(boxOutsideFrustum(f, -1, -1, 59, 1, 1, 61, 0)).toBe(true);
    expect(boxOutsideFrustum(f, 900, -1, -41, 902, 1, -39, 0)).toBe(true);
  });
  it('the slack keeps a box just outside the frustum counted as inside, and not one further out', () => {
    // The right plane at z = -40 passes at x = 40 * tan(30deg) * aspect = 40.9; a box starting 2 m past it is inside with 4 m slack, 20 m past it is not.
    const edge = 40 * Math.tan(Math.PI / 6) * (16 / 9);
    expect(boxOutsideFrustum(f, edge + 2, -1, -41, edge + 3, 1, -39, 0)).toBe(true);
    expect(boxOutsideFrustum(f, edge + 2, -1, -41, edge + 3, 1, -39, IN_VIEW_SLACK_M)).toBe(false);
    expect(boxOutsideFrustum(f, edge + 20, -1, -41, edge + 21, 1, -39, IN_VIEW_SLACK_M)).toBe(true);
  });
  it('a land cell is in view when any of its 24 m footprint overlaps the frustum, even if the parent origin is in the next cell', () => {
    expect(landCellInView(f, 0, 0, -40)).toBe(true);
    expect(landCellInView(f, 0, 0, 60)).toBe(false);
    // Parent just behind the camera plane but its cell footprint reaches ahead: z in [-24, 0) is the cell [-24, 0); a parent at z = -1 is in that cell.
    expect(landCellInView(f, 0, 0, -1)).toBe(true);
    expect(LAND_CELL_M).toBe(24);
  });
  it('the cell box reaches below and above the parent: a frustum that sees only ground 20 m under it, or air 40 m over it, still has the cell in view', () => {
    const downward = new THREE.PerspectiveCamera(60, 1, 0.5, 20);
    downward.position.set(0, -10, 0); downward.lookAt(0, -100, 0); downward.updateMatrixWorld(true);
    expect(landCellInView(frustumOf(downward), 0, 0, 0)).toBe(true);
    const upward = new THREE.PerspectiveCamera(60, 1, 0.5, 20);
    upward.position.set(0, 30, 0); upward.lookAt(0, 100, 0); upward.updateMatrixWorld(true);
    expect(landCellInView(frustumOf(upward), 0, 0, 0)).toBe(true);
    // And the box is not unbounded: a frustum 200 m under it does not have it.
    const far = new THREE.PerspectiveCamera(60, 1, 0.5, 20);
    far.position.set(0, -200, 0); far.lookAt(0, -300, 0); far.updateMatrixWorld(true);
    expect(landCellInView(frustumOf(far), 0, 0, 0)).toBe(false);
  });
});

describe('BoundsAccumulator / geometryReach', () => {
  it('golden: two instances give the half-diagonal sphere plus the largest reach; nothing added gives no sphere', () => {
    const b = new BoundsAccumulator();
    const s = new THREE.Sphere();
    expect(b.fill(s)).toBe(false);
    b.add(0, 0, 0, 1); b.add(6, 8, 0, 2);
    expect(b.fill(s)).toBe(true);
    expect(s.center.toArray()).toEqual([3, 4, 0]);
    expect(s.radius).toBeCloseTo(5 + 2, 9);
    b.reset();
    expect(b.fill(s)).toBe(false);
  });
  it('a unit quad centred on its origin reaches half its diagonal', () => {
    const g = new THREE.PlaneGeometry(2, 2);
    expect(geometryReach(g)).toBeCloseTo(Math.SQRT2, 6);
  });
});

describe('draw-time frustum cull', () => {
  it('on: each drawing mesh is frustum-culled and the renderer test follows the emitter: in front is drawn, behind the camera is skipped', () => {
    const r = rig(AHEAD, { outdoor: false });
    r.sys.update(0.1);
    const m = r.meshes()[0];
    expect(m.count).toBeGreaterThan(0);
    expect(m.frustumCulled).toBe(true);
    r.sys.object3D.updateMatrixWorld(true); // the emitter's root holds the anchor offset
    expect(m.intersectsFrustum(r.view.frustum!)).toBe(true);
    expect(particleCullStats.bounded).toBeGreaterThan(0);
  });
  it('on: an emitter whose particles are behind the camera is skipped by the renderer test (its sphere is outside the frustum)', () => {
    const r = rig(BEHIND, { outdoor: false });
    r.sys.update(0.1);
    const m = r.meshes()[0];
    expect(m.count).toBeGreaterThan(0);
    r.sys.object3D.updateMatrixWorld(true); // the emitter's root holds the anchor offset
    expect(m.frustumCulled).toBe(true);
    expect(m.intersectsFrustum(r.view.frustum!)).toBe(false);
  });
  it('the sphere follows the particles, not the emitter: parent-local particles that ride the parent behind the camera leave the frustum with it', () => {
    const r = rig(AHEAD, { outdoor: false, info: { isParentLocal: 1 } });
    r.sys.update(0.1);
    const m = r.meshes()[0];
    r.sys.object3D.updateMatrixWorld(true); // the emitter's root holds the anchor offset
    expect(m.intersectsFrustum(r.view.frustum!)).toBe(true);
    r.move(BEHIND);
    r.sys.update(0.1);
    r.sys.object3D.updateMatrixWorld(true); // the emitter's root holds the anchor offset
    expect(m.intersectsFrustum(r.view.frustum!)).toBe(false);
  });
  it('the sphere is recomputed from the instances every pass, never cached from an earlier one: particles that flew out of the frustum leave it', () => {
    // A one-shot burst of 3 particles flying along +x at 200 m/s from 40 m ahead: inside the frustum at first, 200 m to the side after a second.
    const r = rig(AHEAD, { outdoor: false, info: { particleType: 2, a: { x: 200, y: 0, z: 0 }, minA: 1, maxA: 1, initialParticles: 3, totalParticles: 3, birthrate: 100, lifespan: 5 } });
    r.sys.update(0.05);
    const m = r.meshes()[0];
    r.sys.object3D.updateMatrixWorld(true);
    expect(m.count).toBe(3);
    expect(m.intersectsFrustum(r.view.frustum!)).toBe(true);
    for (let i = 0; i < 20; i++) r.sys.update(0.05);
    r.sys.object3D.updateMatrixWorld(true);
    expect(m.count).toBe(3);
    expect(m.intersectsFrustum(r.view.frustum!)).toBe(false);
  });
  it('the transparent sort key is untouched: mesh.boundingSphere stays null', () => {
    const r = rig(AHEAD, { outdoor: false });
    r.sys.update(0.1);
    expect(r.meshes()[0].boundingSphere).toBeNull();
  });
  it('off: the mesh goes back to frustumCulled = false and nothing is counted', () => {
    const r = rig(AHEAD, { outdoor: false });
    r.sys.update(0.1);
    expect(r.meshes()[0].frustumCulled).toBe(true);
    setParticleDrawCullOverride(false);
    particleCullStats.bounded = 0;
    r.sys.update(0.1);
    expect(r.meshes()[0].frustumCulled).toBe(false);
    expect(particleCullStats.bounded).toBe(0);
  });
  it('a draw with no instance is never culled on a stale sphere', () => {
    const r = rig(AHEAD, { outdoor: false, info: { totalParticles: 1, initialParticles: 1, lifespan: 0.2, birthrate: 100 } });
    r.sys.update(0.1);
    r.sys.update(1);
    r.sys.update(1);
    const m = r.meshes()[0];
    expect(m.count).toBe(0);
    expect(m.frustumCulled).toBe(false);
  });
  it('the sphere contains every written instance: each instance centre is inside it', () => {
    const r = rig(AHEAD, { outdoor: false, info: { initialParticles: 10, maxParticles: 20, minOffset: 1, maxOffset: 3, offsetDir: { x: 1, y: 1, z: 1 } } });
    r.sys.update(0.2);
    const m = r.meshes()[0];
    // The mesh-local sphere is what the renderer test reads: recover it through the world sphere by probing with a one-plane frustum per instance.
    const centre = new THREE.Vector3(); const mat = new THREE.Matrix4();
    r.sys.object3D.updateMatrixWorld(true); // the emitter's root holds the anchor offset
    for (let i = 0; i < m.count; i++) {
      m.getMatrixAt(i, mat);
      centre.setFromMatrixPosition(mat).applyMatrix4(m.matrixWorld);
      // A frustum that is exactly a thin box around this instance centre must still intersect: the sphere cannot have excluded it.
      const f = new THREE.Frustum();
      const cam = new THREE.OrthographicCamera(-0.01, 0.01, 0.01, -0.01, 0.01, 0.02);
      cam.position.copy(centre).add(new THREE.Vector3(0, 0, 0.015));
      cam.updateMatrixWorld(true);
      f.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
      expect(m.intersectsFrustum(f), `instance ${i}`).toBe(true);
    }
  });
});

describe('retail in-view freeze', () => {
  it('an outdoor persistent emitter whose cell leaves the view freezes (no draw, no ageing) and resumes drawing when it returns', () => {
    const r = rig(AHEAD);
    r.sys.update(0.1);
    expect(r.drawRoot.visible).toBe(true);
    expect(r.sys.object3D.userData.frozenBy).toBeUndefined();
    const before = r.sys.activeCount;
    expect(before).toBeGreaterThan(0);

    r.move(BEHIND);
    for (let i = 0; i < 20; i++) r.sys.update(0.1); // 2 s, twice the particles' 1 s lifespan: they would all have aged out
    expect(r.drawRoot.visible).toBe(false);
    expect(r.sys.object3D.userData.frozenBy).toBe('view');
    expect(r.sys.activeCount).toBe(before);
    expect(r.sys.isDone).toBe(false);

    r.move(AHEAD);
    r.sys.update(0.1);
    expect(r.drawRoot.visible).toBe(true);
    expect(r.sys.object3D.userData.frozenBy).toBeUndefined();
    expect(r.meshes()[0].count).toBeGreaterThan(0); // the smoke is still there: it resumes where it stopped, as retail's does
    expect(particleCullStats.frozenView).toBe(20);
    expect(particleCullStats.frozenDistance).toBe(0);
  });
  it('the frozen emitter spends no per-frame instance writes: a frozen update leaves the mesh matrices as they were', () => {
    const r = rig(AHEAD);
    r.sys.update(0.1);
    const mesh = r.meshes()[0];
    const snapshot = Array.from(mesh.instanceMatrix.array.slice(0, 16 * mesh.count));
    r.move(BEHIND);
    r.sys.update(0.1);
    r.sys.update(0.1);
    expect(Array.from(mesh.instanceMatrix.array.slice(0, 16 * mesh.count))).toEqual(snapshot);
  });
  it('an indoor (non-land-cell) emitter never freezes for the view, wherever it is', () => {
    const r = rig(BEHIND, { outdoor: false });
    for (let i = 0; i < 5; i++) r.sys.update(0.1);
    expect(r.drawRoot.visible).toBe(true);
    expect(r.sys.object3D.userData.frozenBy).toBeUndefined();
    expect(particleCullStats.frozenView).toBe(0);
  });
  it('without a frustum on the view (the owner has none) every emitter counts as in view', () => {
    const r = rig(BEHIND, { frustum: false });
    r.sys.update(0.1);
    expect(r.drawRoot.visible).toBe(true);
    expect(particleCullStats.frozenView).toBe(0);
  });
  it('switched off, an outdoor emitter behind the camera updates as before', () => {
    setParticleViewFreezeOverride(false);
    const r = rig(BEHIND);
    r.sys.update(0.1);
    expect(r.drawRoot.visible).toBe(true);
    expect(particleCullStats.frozenView).toBe(0);
  });
  it('the distance half still wins and is reported as distance: far and in view freezes as before', () => {
    const r = rig(new THREE.Vector3(0, 0, -300));
    r.sys.update(0.1);
    expect(r.drawRoot.visible).toBe(false);
    expect(r.sys.object3D.userData.frozenBy).toBe('distance');
    expect(particleCullStats.frozenDistance).toBe(1);
    expect(particleCullStats.frozenView).toBe(0);
  });
  it('a bounded emitter out of view keeps ageing its particles (retail: only a persistent emitter freezes), the persistent twin keeps them', () => {
    const bounded = rig(AHEAD, { info: { totalSeconds: 1, totalParticles: 0, initialParticles: 3 } });
    const persistent = rig(AHEAD, { info: { initialParticles: 3 } });
    for (const r of [bounded, persistent]) { r.sys.update(0.1); expect(r.sys.activeCount).toBeGreaterThan(0); r.move(BEHIND); }
    for (let i = 0; i < 40; i++) { bounded.sys.update(0.1); persistent.sys.update(0.1); }
    expect(bounded.sys.object3D.userData.frozenBy).toBe('view');
    expect(bounded.sys.activeCount).toBe(0);
    expect(persistent.sys.activeCount).toBeGreaterThan(0);
  });
  it('a parent far to the side is out of view too, a parent whose cell straddles the frustum edge is not frozen', () => {
    const side = rig(new THREE.Vector3(90, 0, -20));
    side.sys.update(0.1);
    expect(side.drawRoot.visible).toBe(false);
    const edge = 40 * Math.tan(Math.PI / 6) * (16 / 9);
    const near = rig(new THREE.Vector3(edge + 1, 0, -40));
    near.sys.update(0.1);
    expect(near.drawRoot.visible).toBe(true);
  });
});
