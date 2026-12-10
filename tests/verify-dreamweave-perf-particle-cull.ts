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
  updateViewFrustum, LAND_CELL_M, IN_VIEW_SLACK_M, CELL_BELOW_M, CELL_ABOVE_M, MAX_BLOCK_Z_RANGE_M,
  BlockZRanges, PENDING_RETRY_FRAMES, BLOCK_M,
} from '../packages/renderer/src/dreamweave/perf/particleCull.js';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.js';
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
function rig(at: THREE.Vector3, opts: { outdoor?: boolean; info?: Partial<ParticleEmitterInfo>; frustum?: boolean; hook?: { x: number; y: number; z: number }; blockZ?: ParticleView['blockZRange'] } = {}) {
  const scene = new THREE.Scene();
  const parent = new THREE.Object3D();
  if (opts.outdoor !== false) parent.userData[DegradeLod.LAND_CELL_KEY] = true;
  parent.position.copy(at);
  scene.add(parent);
  parent.updateMatrixWorld(true);
  const cam = camera();
  const view: ParticleView = { viewer: new THREE.Vector3(0, 0, 0) };
  if (opts.frustum !== false) view.frustum = frustumOf(cam);
  if (opts.blockZ) view.blockZRange = opts.blockZ;
  const sys = new ParticleSystem(emitterInfo(opts.info), 0xffffff, sprite(), makeEmitterFrameSource(parent, opts.hook ?? { x: 0, y: 0, z: 0 }));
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
    // And the box is not unbounded: a frustum 600 m under it does not have it.
    const far = new THREE.PerspectiveCamera(60, 1, 0.5, 20);
    far.position.set(0, -600, 0); far.lookAt(0, -700, 0); far.updateMatrixWorld(true);
    expect(landCellInView(frustumOf(far), 0, 0, 0)).toBe(false);
  });
  it('the cell box covers the tallest landblock of the DAT (retail clips over the block\'s own z range, decomp 005050a0): a camera on a 350 m slope looking level at the cell still has it', () => {
    // tools/probe-block-z-range.ts over all 65025 blocks: the tallest is 416 m, and 7461 blocks are taller than 100 m.
    expect(MAX_BLOCK_Z_RANGE_M).toBe(416);
    expect(CELL_BELOW_M).toBeGreaterThanOrEqual(MAX_BLOCK_Z_RANGE_M);
    expect(CELL_ABOVE_M).toBeGreaterThanOrEqual(MAX_BLOCK_Z_RANGE_M);
    // The parent stands at the foot of a 350 m high block; the camera is at the block's top, 200 m away, looking level (+z): it sees a band of
    // +-115 m around its own height, so it sees the hillside above the parent, not the parent's own height.
    const hill = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 2000);
    hill.position.set(12, 350, -200); hill.lookAt(12, 350, 0); hill.updateMatrixWorld(true);
    expect(landCellInView(frustumOf(hill), 12, 0, 12)).toBe(true);
    // And the mirror image: the parent on the block's top, the camera at its foot.
    const valley = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 2000);
    valley.position.set(12, -350, -200); valley.lookAt(12, -350, 0); valley.updateMatrixWorld(true);
    expect(landCellInView(frustumOf(valley), 12, 0, 12)).toBe(true);
    // A block-sized box is still a box: a camera 600 m above, looking level, does not have the cell.
    const high = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 2000);
    high.position.set(12, 600, -200); high.lookAt(12, 600, 0); high.updateMatrixWorld(true);
    expect(landCellInView(frustumOf(high), 12, 0, 12)).toBe(false);
  });
  it('a loaded block\'s own z range gives a tight box, an unknown one the loose 420 m fallback: a camera 400 m above a 14 m block, looking level, does not have the cell', () => {
    const above = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 2000);
    above.position.set(12, 400, -200); above.lookAt(12, 400, 0); above.updateMatrixWorld(true);
    const f = frustumOf(above);
    expect(landCellInView(f, 12, 3, 12, { min: -5, max: 9 })).toBe(false); // the cell is a 14 m column near the ground; the camera looks at heights 285..515 m
    expect(landCellInView(f, 12, 3, 12, null)).toBe(true); // block not loaded: the fallback box spans +-420 m and holds the view
    expect(landCellInView(f, 12, 3, 12)).toBe(true); // no range argument: the same fallback
    // The same short block with the camera at its own height still has it.
    const level = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 2000);
    level.position.set(12, 3, -200); level.lookAt(12, 3, 0); level.updateMatrixWorld(true);
    expect(landCellInView(frustumOf(level), 12, 3, 12, { min: -5, max: 9 })).toBe(true);
  });
  it('the parent\'s own height stays inside the cell box even outside its block\'s terrain range (a tower, a pit): the box only grows', () => {
    const range = { min: -5, max: 9 };
    // The camera looks level at 400 m up: the 14 m block alone is nowhere near its view, a parent standing on a tower 420 m up is in it.
    const tower = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 2000);
    tower.position.set(12, 420, -200); tower.lookAt(12, 420, 0); tower.updateMatrixWorld(true);
    expect(landCellInView(frustumOf(tower), 12, 420, 12, range)).toBe(true);
    expect(landCellInView(frustumOf(tower), 12, 3, 12, range), 'a parent at the ground is not in that view').toBe(false);
    // ...and the same 420 m down, under the block.
    const pit = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 2000);
    pit.position.set(12, -420, -200); pit.lookAt(12, -420, 0); pit.updateMatrixWorld(true);
    expect(landCellInView(frustumOf(pit), 12, -420, 12, range)).toBe(true);
    expect(landCellInView(frustumOf(pit), 12, 3, 12, range)).toBe(false);
  });
  it('a mirrored world camera (CORE.18 mirrorCameraX) gives the same answers as the plain one for boxes and cells in all directions', () => {
    const plain = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 2000);
    plain.position.set(10, 5, 20); plain.lookAt(-30, 5, -60); plain.updateMatrixWorld(true);
    const mirrored = mirrorCameraX(new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 2000));
    mirrored.position.copy(plain.position); mirrored.quaternion.copy(plain.quaternion); mirrored.updateMatrixWorld(true);
    const a = frustumOf(plain), b = frustumOf(mirrored);
    let inView = 0, outView = 0;
    for (let x = -300; x <= 300; x += 48) for (let z = -300; z <= 300; z += 48) for (const y of [-80, 0, 80]) {
      const want = landCellInView(a, x, y, z);
      expect(landCellInView(b, x, y, z), `cell at (${x}, ${y}, ${z})`).toBe(want);
      if (want) inView++; else outView++;
    }
    expect(inView).toBeGreaterThan(5); // the grid has both answers, so agreeing is not vacuous
    expect(outView).toBeGreaterThan(5);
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
  it('a large sprite whose centre is outside the frustum but whose quad reaches in is drawn: the sphere carries scale x reach, a small twin is skipped', () => {
    const edge = 40 * Math.tan(Math.PI / 6) * (16 / 9); // the frustum's half-width at 40 m
    const at = new THREE.Vector3(edge + 6, 0, -40); // the centre is 6 m outside the right edge
    const big = rig(at, { outdoor: false, info: { startScale: 20, finalScale: 20 } });
    const small = rig(at, { outdoor: false, info: { startScale: 1, finalScale: 1 } });
    for (const r of [big, small]) { r.sys.update(0.1); r.sys.object3D.updateMatrixWorld(true); expect(r.meshes()[0].count).toBeGreaterThan(0); }
    expect(big.meshes()[0].intersectsFrustum(big.view.frustum!)).toBe(true); // a 20 m quad reaches about 14 m, past the 6 m gap
    expect(small.meshes()[0].intersectsFrustum(small.view.frustum!)).toBe(false);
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
  it('only a PERSISTENT emitter freezes for the view: a bounded one (total seconds or total particles) behind the camera keeps being created and shows when the camera turns', () => {
    const timed = rig(AHEAD, { info: { totalSeconds: 5, totalParticles: 0, initialParticles: 3, birthrate: 0.1, lifespan: 1 } });
    const counted = rig(AHEAD, { info: { totalSeconds: 0, totalParticles: 50, initialParticles: 3, birthrate: 0.1, lifespan: 1 } });
    const persistent = rig(AHEAD, { info: { initialParticles: 3, birthrate: 0.1, lifespan: 1 } });
    for (const r of [timed, counted, persistent]) { r.sys.update(0.1); r.move(BEHIND); }
    // The player looks away for 0.8 s (within the 5 s / 50-particle effects) and turns back.
    for (let i = 0; i < 8; i++) for (const r of [timed, counted, persistent]) r.sys.update(0.1);
    expect(persistent.sys.object3D.userData.frozenBy).toBe('view');
    for (const r of [timed, counted]) {
      expect(r.sys.object3D.userData.frozenBy, 'a bounded emitter is not frozen for the view').toBeUndefined();
      expect(r.sys.activeCount, 'its particles keep being created while out of view').toBeGreaterThan(3);
    }
    expect(particleCullStats.frozenView).toBe(8); // only the persistent emitter's eight frozen updates
    // The camera turns back (the parent returns ahead): the bounded effects are right there, drawn, with particles in them.
    for (const r of [timed, counted]) { r.move(AHEAD); r.sys.update(0.1); expect(r.drawRoot.visible).toBe(true); expect(r.meshes()[0].count).toBeGreaterThan(0); }
  });
  it('a bounded emitter still freezes for DISTANCE (retail\'s distance half is unchanged)', () => {
    const r = rig(new THREE.Vector3(0, 0, -300), { info: { totalSeconds: 5 } });
    r.sys.update(0.1);
    expect(r.sys.object3D.userData.frozenBy).toBe('distance');
    expect(particleCullStats.frozenDistance).toBe(1);
  });
  it('a hook offset does not move the emitter\'s cell: it is the PARENT\'s (set_parent: change_cell(this, parent->cell)), whichever side of the camera the hook point is on', () => {
    // AC axes: the hook's y is three.js z. The parent is 40 m ahead and the hook point 40 m behind the camera, 80 m from the parent: in view.
    const parentAhead = rig(AHEAD, { hook: { x: 0, y: 80, z: 0 } });
    parentAhead.sys.update(0.1);
    expect(parentAhead.sys.object3D.userData.frozenBy).toBeUndefined();
    expect(parentAhead.drawRoot.visible).toBe(true);
    // The parent is 40 m behind and the hook point 40 m ahead: the cell is out of view, the hook point being in view does not save it.
    const parentBehind = rig(BEHIND, { hook: { x: 0, y: -100, z: 0 } });
    parentBehind.sys.update(0.1);
    expect(parentBehind.sys.object3D.userData.frozenBy).toBe('view');
    expect(parentBehind.drawRoot.visible).toBe(false);
  });
  it('a tall block does not freeze the emitter: a parent at the foot of a 350 m hill, seen only by a camera level with the top, is in view', () => {
    // Camera at the origin looking down -z; the parent 90 m below it and 30 m ahead: the camera sees about +-17 m at that depth, so the parent
    // itself is not visible, but its block (a hill rising 350 m) is. A 40 / 60 m box (the old constants) put the cell wholly outside.
    const r = rig(new THREE.Vector3(0, -90, -30));
    r.sys.update(0.1);
    expect(r.sys.object3D.userData.frozenBy).toBeUndefined();
    expect(r.drawRoot.visible).toBe(true);
  });
  it('the freeze uses the parent\'s own block z range: a loaded SHORT block freezes the emitter the loose box would have kept, a block still loading does not, a loaded tall one keeps it', () => {
    const parent = new THREE.Vector3(0, -90, -30); // the camera at the origin sees about +-17 m of height at 30 m: not the parent, not its short block
    const bx = Math.floor(parent.x / BLOCK_M), by = Math.floor(parent.z / BLOCK_M);
    const answers = (range: { min: number; max: number } | null) => (x: number, y: number) => (x === bx && y === by ? range : null);
    const short = rig(parent, { blockZ: answers({ min: -95, max: -80 }) });
    short.sys.update(0.1);
    expect(short.sys.object3D.userData.frozenBy).toBe('view');
    expect(short.drawRoot.visible).toBe(false);
    const loading = rig(parent, { blockZ: answers(null) });
    loading.sys.update(0.1);
    expect(loading.sys.object3D.userData.frozenBy, 'a block that has not loaded gets the loose fallback box').toBeUndefined();
    const tall = rig(parent, { blockZ: answers({ min: -300, max: 300 }) });
    tall.sys.update(0.1);
    expect(tall.sys.object3D.userData.frozenBy, 'a loaded tall block keeps its hillside in view').toBeUndefined();
    expect(particleCullStats.frozenView).toBe(1);
  });
  it('no burst and no time jump after a long freeze: 100 s out of view, then one update brings at most one new particle and the old ones are where they were', () => {
    const info = { particleType: 2, a: { x: 0, y: 1, z: 0 }, minA: 1, maxA: 1, initialParticles: 4, birthrate: 0.1, lifespan: 5, maxParticles: 50 };
    const r = rig(AHEAD, { info });
    for (let i = 0; i < 4; i++) r.sys.update(0.1);
    const mesh = r.meshes()[0];
    const before = r.sys.activeCount;
    expect(before).toBeGreaterThanOrEqual(4);
    const snapshot = Array.from(mesh.instanceMatrix.array.slice(0, 16 * before));
    r.move(BEHIND);
    for (let i = 0; i < 1000; i++) r.sys.update(0.1); // 100 s, twenty lifespans
    expect(r.sys.object3D.userData.frozenBy).toBe('view');
    expect(r.sys.activeCount).toBe(before);
    r.move(AHEAD);
    r.sys.update(0.1);
    expect(r.sys.object3D.userData.frozenBy).toBeUndefined();
    expect(r.sys.activeCount, 'no burst: at most one particle is emitted per update').toBeLessThanOrEqual(before + 1);
    expect(r.sys.activeCount, 'no time jump: the old particles did not age out').toBeGreaterThanOrEqual(before);
    // The first particle moved on by this update's 0.1 s (1 m/s), not by 100 s: its position changed by well under a metre.
    const after = Array.from(mesh.instanceMatrix.array.slice(0, 16));
    const moved = Math.hypot(after[12] - snapshot[12], after[13] - snapshot[13], after[14] - snapshot[14]);
    expect(moved).toBeLessThan(0.5);
    expect(moved).toBeGreaterThan(0);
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

describe('BlockZRanges (the block z ranges the freeze reads)', () => {
  const heights = [0, 10, 5, 7]; // raw height bytes
  it('a loaded block: its range is the min and max of its heights through the land height table, read once', () => {
    let reads = 0;
    const table = new Float32Array(256); table[0] = 100; table[10] = 130; table[5] = 90; table[7] = 120;
    const z = new BlockZRanges({ readBlock: () => { reads++; return { kind: 'data', heights }; }, heightTable: () => table });
    expect(z.lookup(3, 4)).toEqual({ min: 90, max: 130 });
    expect(z.lookup(3, 4)).toEqual({ min: 90, max: 130 });
    expect(reads).toBe(1);
  });
  it('without a land height table the height is raw * 2', () => {
    const z = new BlockZRanges({ readBlock: () => ({ kind: 'data', heights }), heightTable: () => undefined });
    expect(z.lookup(1, 1)).toEqual({ min: 0, max: 20 });
  });
  it('a block that is still loading answers null, is not cached, and is asked again after PENDING_RETRY_FRAMES frames', () => {
    let reads = 0; let loaded = false;
    const z = new BlockZRanges({ readBlock: () => { reads++; return loaded ? { kind: 'data', heights } : { kind: 'pending' }; }, heightTable: () => undefined });
    expect(z.lookup(7, 7)).toBeNull();
    expect(z.lookup(7, 7)).toBeNull();
    expect(reads, 'not asked again within the retry window').toBe(1);
    loaded = true;
    for (let i = 0; i < PENDING_RETRY_FRAMES - 1; i++) z.beginFrame();
    expect(z.lookup(7, 7)).toBeNull();
    expect(reads).toBe(1);
    z.beginFrame();
    expect(z.lookup(7, 7)).toEqual({ min: 0, max: 20 }); // asked again, now resident
    expect(reads).toBe(2);
  });
  it('an absent block answers null for good, and a block outside the 256 x 256 landscape is never read', () => {
    let reads = 0;
    const z = new BlockZRanges({ readBlock: () => { reads++; return { kind: 'absent' }; }, heightTable: () => undefined });
    expect(z.lookup(5, 5)).toBeNull();
    for (let i = 0; i < 200; i++) z.beginFrame();
    expect(z.lookup(5, 5)).toBeNull();
    expect(reads).toBe(1);
    for (const [x, y] of [[-1, 0], [0, -1], [256, 0], [0, 256]]) expect(z.lookup(x, y)).toBeNull();
    expect(reads).toBe(1);
  });
});
