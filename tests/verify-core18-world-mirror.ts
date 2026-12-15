/**
 * CORE.18 — the 3D world rendered as an east-west mirror image of Dereth.
 *
 * World geometry is built with AC (x, y, z) → three (x, z, y) (three +X = AC
 * east, +Z = AC north): a reflection. The world camera (the camera record,
 * @ac/world-geom records/camera.ts) carries the one compensating mirror in its
 * projection, and the controls turn/strafe/look the way the (now true-handed)
 * screen shows. Retail reference (same ACE, same spot, facing north): the
 * Holtburg lifestone draws LEFT of centre, the east-side objects RIGHT -
 * verification/retail-client/ab/retail-holtburg.png.
 *
 * Every test drives the shipped modules: SceneManager's world camera record, the CameraController and buildGfxObjGeometry. There is no three camera and no three renderer
 * any more (the mirror's front-face culling hook and `mirrorCameraX` went with them), so the screen readings are the world-geom projections of the record.
 */
import { describe, it, expect } from 'vitest';
import { quat } from '@ac/world-geom/math/index.js';
import { cameraProjectionInto, rayThroughNdcInto, worldToNdcInto } from '@ac/world-geom/cameraMatrices.js';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { CameraPose } from '../packages/renderer/src/scene/CameraPose.js';
import { buildGfxObjGeometry } from '../packages/renderer/src/models/GfxObjMesh.js';

interface P3 { x: number; y: number; z: number }
/** AC world (east, north, up) → the renderer's three space (x, z, y). */
function acToThree(east: number, north: number, up: number): P3 {
  return { x: east, y: up, z: north };
}

/** The controller's pose, published to the world camera record the way the frame's camera commit does (the pose's Euler is YXZ). */
function publish(sm: SceneManager, pose: CameraPose): void {
  const q = quat.setFromEuler(new Float64Array(4), pose.rotation.x, pose.rotation.y, pose.rotation.z, 'YXZ');
  sm.publishCameraPose(pose.position.x, pose.position.y, pose.position.z, { x: q[0], y: q[1], z: q[2], w: q[3] });
}

/** A world camera at the origin, 1.6 m up, facing AC north (yaw π). */
function northFacingWorldCamera(): { sm: SceneManager; cc: CameraController; pose: CameraPose } {
  const sm = new SceneManager();
  sm.resize(1600, 900); // the production lens writer: the camera record
  const pose = new CameraPose();
  const cc = new CameraController(pose);
  cc.setPosition(0, 1.6, 0);
  cc.playerYaw = Math.PI;
  cc.update(0);
  publish(sm, pose);
  return { sm, cc, pose };
}

const scratch: P3 = { x: 0, y: 0, z: 0 };
function ndcX(sm: SceneManager, p: P3): number {
  return worldToNdcInto(scratch, sm.cameraRecord, p.x, p.y, p.z).x;
}

/** AC forward (east, north) of the controller's player heading. */
function acForward(cc: CameraController): { east: number; north: number } {
  return { east: -Math.sin(cc.playerYaw), north: -Math.cos(cc.playerYaw) };
}

describe('CORE.18 — world camera projection is true-handed', () => {
  it('facing north, an object to the EAST draws right of centre and WEST draws left (retail Holtburg frame)', () => {
    const { sm } = northFacingWorldCamera();
    expect(sm.cameraRecord.mirrored).toBe(true);
    // The Bind Stone (dEast +60.7) / Portal to Town Network (dEast −69.9)
    // arrangement from the A/B probe, scaled into view.
    const east = acToThree(+20, 30, 1.6);
    const west = acToThree(-20, 30, 1.6);
    expect(ndcX(sm, east)).toBeGreaterThan(0.2);
    expect(ndcX(sm, west)).toBeLessThan(-0.2);
  });

  it('the same scene through the un-mirrored projection is the east-west mirror image (the defect)', () => {
    const { sm } = northFacingWorldCamera();
    const rec = sm.cameraRecord;
    const plain = cameraProjectionInto(new Float64Array(16), rec.fovDeg, rec.aspect, 0.1, 2000, false);
    const east = acToThree(+20, 30, 1.6);
    const plainNdc = worldToNdcInto({ x: 0, y: 0, z: 0 }, { view: rec.view, projection: plain }, east.x, east.y, east.z);
    expect(plainNdc.x).toBeCloseTo(-ndcX(sm, east), 6);
  });

  it('the mirror survives resize / FOV changes (SceneManager.resize and the game FOV write the record)', () => {
    const { sm } = northFacingWorldCamera();
    sm.resize(1600, 900);
    sm.setGameFov(70);
    expect(ndcX(sm, acToThree(10, 30, 1.6))).toBeGreaterThan(0);
    // projectionInverse stays the exact inverse (the pick's unprojection)
    const rec = sm.cameraRecord;
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      let v = 0;
      for (let k = 0; k < 4; k++) v += rec.projection[k * 4 + r] * rec.projectionInverse[c * 4 + k];
      expect(v).toBeCloseTo(r === c ? 1 : 0, 9);
    }
  });

  it('picking follows the mirror: the ray through the projected screen point passes through the east object and not the west one', () => {
    const { sm } = northFacingWorldCamera();
    const east = acToThree(+8, 25, 1.6), west = acToThree(-8, 25, 1.6);
    const ndc = worldToNdcInto({ x: 0, y: 0, z: 0 }, sm.cameraRecord, east.x, east.y, east.z);
    expect(ndc.x).toBeGreaterThan(0);
    const ray = rayThroughNdcInto({ origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 0 } }, sm.cameraRecord, ndc.x, ndc.y);
    /** Distance from a point to the ray (the ray's direction is a unit vector). */
    const miss = (p: P3): number => {
      const vx = p.x - ray.origin.x, vy = p.y - ray.origin.y, vz = p.z - ray.origin.z;
      const t = vx * ray.direction.x + vy * ray.direction.y + vz * ray.direction.z;
      return Math.hypot(vx - t * ray.direction.x, vy - t * ray.direction.y, vz - t * ray.direction.z);
    };
    expect(miss(east)).toBeLessThan(1e-6);
    expect(miss(west)).toBeGreaterThan(10);
  });

  it('frustum culling built from the mirrored projection keeps objects on both sides in view', () => {
    const { sm } = northFacingWorldCamera();
    const rec = sm.cameraRecord;
    expect(rec.sphereInView(10, 1.6, 30, 0)).toBe(true);
    expect(rec.sphereInView(-10, 1.6, 30, 0)).toBe(true);
    expect(rec.sphereInView(0, 1.6, -30, 0)).toBe(false); // behind
  });
});

describe('CORE.18 — the mesh winding survives the mirror', () => {
  /** Signed screen area (NDC, y up): > 0 = counter-clockwise on screen. */
  function screenArea(sm: SceneManager, a: P3, b: P3, c: P3): number {
    const A = worldToNdcInto({ x: 0, y: 0, z: 0 }, sm.cameraRecord, a.x, a.y, a.z);
    const B = worldToNdcInto({ x: 0, y: 0, z: 0 }, sm.cameraRecord, b.x, b.y, b.z);
    const C = worldToNdcInto({ x: 0, y: 0, z: 0 }, sm.cameraRecord, c.x, c.y, c.z);
    return (B.x - A.x) * (C.y - A.y) - (C.x - A.x) * (B.y - A.y);
  }

  it('a GfxObj polygon whose outward normal faces the camera is clockwise on screen under the mirrored projection (the order acgl2 culls its front face by)', () => {
    // AC polygon 5 m north of the viewer, outward normal pointing SOUTH (at
    // the viewer), vertices counter-clockwise about that normal (right-hand
    // rule — the sanity check below proves the order).
    const n = { x: 0, y: -1, z: 0 };
    const v = (id: number, x: number, z: number) => [id, { origin: { x, y: 5, z }, normal: n, uvs: [] }] as const;
    const gfx = {
      vertexArray: { vertices: new Map([v(0, 1, 0), v(1, -1, 0), v(2, 0, 3)]) },
      polygons: [{ vertexIndices: [0, 2, 1], posUVIndices: [0, 0, 0], posSurface: 0 }],
      physicsPolygons: new Map(),
    };
    // Sanity: the chosen order is CCW about the outward normal in AC space.
    const P = [gfx.vertexArray.vertices.get(0)!.origin, gfx.vertexArray.vertices.get(2)!.origin, gfx.vertexArray.vertices.get(1)!.origin];
    const e1 = [P[1].x - P[0].x, P[1].y - P[0].y, P[1].z - P[0].z];
    const e2 = [P[2].x - P[0].x, P[2].y - P[0].y, P[2].z - P[0].z];
    const cross = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    expect(cross[0] * n.x + cross[1] * n.y + cross[2] * n.z).toBeGreaterThan(0);

    const geo = buildGfxObjGeometry(gfx as never);
    expect(geo.indices.length).toBe(3);
    const pos = (i: number): P3 => ({ x: geo.positions[i * 3], y: geo.positions[i * 3 + 1], z: geo.positions[i * 3 + 2] });
    const [a, b, c] = [pos(geo.indices[0]), pos(geo.indices[1]), pos(geo.indices[2])];

    const { sm, pose, cc } = northFacingWorldCamera();
    cc.setPosition(0, 1, 0);
    publish(sm, pose);
    // Mirrored projection: the triangle is CLOCKWISE on screen.
    expect(screenArea(sm, a, b, c)).toBeLessThan(0);
  });
});

describe('CORE.18 — controls match the true-handed screen', () => {
  it('turn left (A) from north swings the heading WEST; turn right (D) swings it EAST', () => {
    const { cc } = northFacingWorldCamera();
    cc.simulateKeyDown('KeyA');
    cc.update(0.1);
    cc.simulateKeyUp('KeyA');
    expect(acForward(cc).east).toBeLessThan(0);
    expect(acForward(cc).north).toBeGreaterThan(0.9);

    const { cc: cc2 } = northFacingWorldCamera();
    cc2.simulateKeyDown('KeyD');
    cc2.update(0.1);
    expect(acForward(cc2).east).toBeGreaterThan(0);
  });

  it('turning left moves a straight-ahead object to the RIGHT of the screen (the view pans left)', () => {
    const { sm, cc, pose } = northFacingWorldCamera();
    const ahead = acToThree(0, 30, 1.6);
    expect(Math.abs(ndcX(sm, ahead))).toBeLessThan(1e-6);
    cc.simulateKeyDown('KeyA');
    cc.update(0.1);
    publish(sm, pose);
    expect(ndcX(sm, ahead)).toBeGreaterThan(0);
  });

  it('strafe left (Z) facing north moves WEST, strafe right (C) moves EAST', () => {
    const { pose, cc } = northFacingWorldCamera();
    cc.simulateKeyDown('KeyZ');
    cc.update(0.1);
    cc.simulateKeyUp('KeyZ');
    expect(pose.position.x).toBeLessThan(0); // three x = AC east
    expect(Math.abs(pose.position.z)).toBeLessThan(1e-9);

    const { pose: pose2, cc: cc2 } = northFacingWorldCamera();
    cc2.simulateKeyDown('KeyC');
    cc2.update(0.1);
    expect(pose2.position.x).toBeGreaterThan(0);
  });

  it('mouse-look right is Rotate Camera Right (retail MouseLookHandler → Rotate(0) in 3rd person): the view moves exactly as the key moves it', () => {
    const ahead = acToThree(0, 30, 1.6);
    // The key: one Rotate Camera Right tick.
    const k = northFacingWorldCamera();
    let tk = 100; k.cc.clock = () => tk;
    k.cc.startRotate('right'); tk += 0.1; k.cc.tickHeldActions(); k.cc.stopRotate();
    k.cc.update(0); publish(k.sm, k.pose);
    const keySign = Math.sign(ndcX(k.sm, ahead));
    expect(keySign).not.toBe(0);
    // The mouse: mouse-look on, drag right over >5 consecutive updates.
    const m = northFacingWorldCamera();
    let tm = 100; m.cc.clock = () => tm;
    m.cc.setMouseLook(true);
    for (let i = 0; i < 8; i++) { tm += 0.016; m.cc.simulateMouseMove(20, 0); m.cc.update(0); }
    publish(m.sm, m.pose);
    expect(Math.sign(ndcX(m.sm, ahead))).toBe(keySign);
    expect(Math.sign(m.cc.cameraYawOffset)).toBe(Math.sign(k.cc.cameraYawOffset));
    // mouse look orbits the camera only; the player heading is unchanged
    expect(m.cc.playerYaw).toBe(Math.PI);
  });
});
