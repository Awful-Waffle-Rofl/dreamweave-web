/**
 * C13a: the world camera record (@ac/world-geom records/camera.ts) against the OLD code's goldens (tests/_harness/cameraRecordGolden.ts: three's PerspectiveCamera as SceneManager
 * built it, and every reader's output) at 1e-9, for first person, third person, a boom-collision pose and portal space; and each reader (frame input and cell camera arrays,
 * the surface gate view, the flood view, the particle in-view frustum, the target indicator's axes) against the same values. `three` is mocked with a factory that throws.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('three', () => { throw new Error('the camera record must not import three'); });

import { worldCameraLens, worldToNdcInto, frustumPlanesInto, type PointOut } from '@ac/world-geom/cameraMatrices.js';
import { CameraRecord } from '@ac/world-geom/records/camera.js';
import { FrameInputBuilder, CellCameraArrays } from '../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { cameraGateView } from '../packages/renderer/src/scene/cameraGateView.js';
import { floodViewOf } from '../packages/renderer/src/dreamweave/world/doorwayFlood.js';
import { boxOutsideFrustum, landCellInView } from '../packages/renderer/src/dreamweave/perf/particleCull.js';
import { CAMERA_GOLDEN, type CameraGoldenCase } from './_harness/cameraRecordGolden.js';

const TOL = 1e-9;

function near(got: ArrayLike<number>, want: ArrayLike<number>, what: string, tol = TOL): void {
  expect(got.length, `${what} length`).toBe(want.length);
  for (let i = 0; i < want.length; i++) {
    const d = Math.abs(got[i] - want[i]);
    // Relative to the value's size, so a matrix entry of 1e4 (a view translation far from the origin) is held to 1e-9 of itself too.
    expect(d <= tol * Math.max(1, Math.abs(want[i])), `${what}[${i}]: ${got[i]} vs ${want[i]}`).toBe(true);
  }
}

/** The record as SceneManager builds it: the lens from the game settings, the far plane at retail's 4000, then the pose the golden's camera had. */
function recordFor(g: CameraGoldenCase): CameraRecord {
  const rec = new CameraRecord();
  const aspect = g.game.size[0] / g.game.size[1];
  const lens = worldCameraLens(g.game.fov, aspect, 0.1, g.game.zoomRatio)!;
  rec.setLens(lens.fovDeg, aspect, lens.near, 4000);
  rec.setPose(g.pos[0], g.pos[1], g.pos[2], g.quat[0], g.quat[1], g.quat[2], g.quat[3]);
  rec.update();
  return rec;
}

describe('the camera record equals the old three camera, per pose', () => {
  for (const g of CAMERA_GOLDEN) {
    describe(g.label, () => {
      const rec = recordFor(g);
      it('the lens', () => {
        expect(rec.fovDeg).toBeCloseTo(g.lens.fov, 9);
        expect(rec.aspect).toBeCloseTo(g.lens.aspect, 12);
        expect(rec.near).toBeCloseTo(g.lens.near, 12);
        expect(rec.far).toBe(g.lens.far);
        expect(rec.mirrored).toBe(g.lens.mirrored);
      });
      it('the world, view and projection matrices (three: matrixWorld, matrixWorldInverse, projectionMatrix, its inverse, and projection * view)', () => {
        near(rec.world, g.matrixWorld, 'world');
        near(rec.view, g.matrixWorldInverse, 'view');
        near(rec.projection, g.projectionMatrix, 'projection');
        near(rec.projectionInverse, g.projectionMatrixInverse, 'projectionInverse');
        near(rec.viewProj, g.viewProj, 'viewProj');
      });
      it('the frustum planes (updateViewFrustum)', () => {
        const flat: number[] = [];
        for (const p of g.frustum) flat.push(p[0], p[1], p[2], p[3]);
        near(rec.frustum, flat, 'frustum');
        // The helper on its own: the same six planes from the golden view-projection.
        near(frustumPlanesInto(new Float64Array(24), g.viewProj), flat, 'frustumPlanesInto');
      });
      it('acgl2 reads the golden readCameraFrame view, projection and position', () => {
        const cc = rec.cellCamera;
        near(cc.view, g.acgl2.view, 'cell view');
        // The projection is rounded to f32 as acgl2 reads it: compare to the golden's f32 values at f32 resolution.
        near(cc.proj, g.acgl2.proj, 'cell proj', 1e-6);
        near(cc.cameraPos, g.acgl2.pos, 'cell pos');
        const arrays = new CellCameraArrays().write(rec);
        expect(arrays.view).toBe(cc.view);
        expect(arrays.proj).toBe(cc.proj);
        expect(arrays.cameraPos).toBe(cc.cameraPos);
      });
      it('the frame input hands acgl2 those arrays', () => {
        const b = new FrameInputBuilder({ camera: rec, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
        const input = b.build(true);
        near(input.view, g.acgl2.view, 'frame view');
        near(input.proj, g.acgl2.proj, 'frame proj', 1e-6);
        near(input.cameraPos, g.acgl2.pos, 'frame pos');
        expect(b.cameraArrays().view).toBe(input.view);
      });
      it('the surface gate view (cameraGateView)', () => {
        const out = { viewpoints: [{ x: 0, y: 0, z: 0 }], frustum: [] as Array<{ nx: number; ny: number; nz: number; d: number }> };
        cameraGateView(rec, out as never);
        expect(out.viewpoints.length).toBe(1);
        near([out.viewpoints[0].x, out.viewpoints[0].y, out.viewpoints[0].z], [g.gate.eye.x, g.gate.eye.y, g.gate.eye.z], 'gate eye');
        expect(out.frustum.length).toBe(6);
        for (let i = 0; i < 6; i++) near([out.frustum[i].nx, out.frustum[i].ny, out.frustum[i].nz, out.frustum[i].d], g.gate.planes[i], `gate plane ${i}`);
      });
      it('the flood view (floodViewOf): the view-projection and the eye in AC axes', () => {
        const eye = { x: 0, y: 0, z: 0 };
        const v = floodViewOf(rec, eye);
        near(v.e, g.viewProj, 'flood viewProj');
        near([eye.x, eye.y, eye.z], [g.matrixWorld[12], g.matrixWorld[14], g.matrixWorld[13]], 'flood eye');
        expect(v.eye).toBe(eye);
      });
      it('the viewer axes, direction and the points through the view and projection (the target indicator, the listener, the overlays)', () => {
        const t = { x: 0, y: 0, z: 0 };
        near([rec.axisInto(t, 0).x, t.y, t.z], g.right, 'right');
        rec.axisInto(t, 1); near([t.x, t.y, t.z], g.up, 'up');
        rec.axisInto(t, 2); near([-t.x, -t.y, -t.z], g.forward, 'forward');
        rec.directionInto(t); near([t.x, t.y, t.z], g.worldDirection, 'direction');
        near(rec.pos, g.worldPosition, 'position');
        const p: PointOut = { x: 0, y: 0, z: 0 };
        g.points.forEach((pt, i) => {
          worldToNdcInto(p, rec, pt[0], pt[1], pt[2]);
          near([p.x, p.y, p.z], g.ndc[i].slice(1), `ndc ${i}`);
        });
      });
      it('the sphere test follows the golden frustum', () => {
        // A sphere on the camera's own axis, ahead of it, is in view; one behind it is not.
        const f = g.worldDirection;
        expect(rec.sphereInView(g.pos[0] + f[0] * 20, g.pos[1] + f[1] * 20, g.pos[2] + f[2] * 20, 1)).toBe(true);
        expect(rec.sphereInView(g.pos[0] - f[0] * 20, g.pos[1] - f[1] * 20, g.pos[2] - f[2] * 20, 1)).toBe(false);
      });
      it('the particle in-view test reads the record frustum', () => {
        const f = g.worldDirection;
        const ax = g.pos[0] + f[0] * 30, ay = g.pos[1] + f[1] * 30, az = g.pos[2] + f[2] * 30;
        expect(boxOutsideFrustum(rec.frustum, ax - 1, ay - 1, az - 1, ax + 1, ay + 1, az + 1, 0)).toBe(false);
        const bx = g.pos[0] - f[0] * 30, by = g.pos[1] - f[1] * 30, bz = g.pos[2] - f[2] * 30;
        expect(boxOutsideFrustum(rec.frustum, bx - 1, by - 1, bz - 1, bx + 1, by + 1, bz + 1, 0)).toBe(true);
        expect(landCellInView(rec.frustum, g.pos[0], g.pos[1], g.pos[2])).toBe(true);
      });
    });
  }
});

describe('the record API', () => {
  it('mirrored is a readonly constant true (C13b: the world camera is always the CORE.18 mirror; there is no unmirrored camera to refuse)', () => {
    const rec = new CameraRecord();
    expect(rec.mirrored).toBe(true);
    // @ts-expect-error mirrored is readonly: tsc fails this line if the field is ever writable again
    const write = (): void => { rec.mirrored = false; };
    void write;
    expect(rec.mirrored).toBe(true);
  });
  it('update() bumps the serial and rewrites everything from the pose and lens', () => {
    const rec = recordFor(CAMERA_GOLDEN[0]);
    const s = rec.serial;
    rec.setPose(1, 2, 3, 0, 0, 0, 1);
    rec.update();
    expect(rec.serial).toBe(s + 1);
    expect(Array.from(rec.view.slice(12, 15))).toEqual([-1, -2, -3]);
    expect(Array.from(rec.cellCamera.cameraPos)).toEqual([1, 2, 3]);
  });
  it('the aspect reaches the projection (x scale) and not the y scale', () => {
    const rec = recordFor(CAMERA_GOLDEN[0]);
    const y = rec.projection[5], x = rec.projection[0];
    rec.setLens(rec.fovDeg, rec.aspect * 2, rec.near, rec.far);
    rec.update();
    expect(rec.projection[5]).toBe(y);
    expect(Math.abs(rec.projection[0])).toBeCloseTo(Math.abs(x) / 2, 12);
  });
  it('near and far reach the depth terms of the projection', () => {
    const rec = recordFor(CAMERA_GOLDEN[0]);
    rec.setLens(rec.fovDeg, rec.aspect, 0.5, 100);
    rec.update();
    expect(rec.projection[10]).toBeCloseTo(-(100 + 0.5) / (100 - 0.5), 12);
    expect(rec.projection[14]).toBeCloseTo((-2 * 100 * 0.5) / (100 - 0.5), 12);
  });
});

// ---- C3-z: six more gate poses, from the deleted three cameraGateView (IndoorView.ts) -------------------------------------------------------------------------------------
// Computed before that function was deleted (sim job 20261214183858-41ebcd), on a mirrored three PerspectiveCamera(60, 1.5, 0.1, 1000), rotation order YXZ (yaw about Y, then pitch about X):
// four poses near the origin, one facing backwards, and two at world scale (Holtburg block coordinates), where the plane offsets run to 5e4 and a Float32 or a re-derivation would drift.
interface GatePose { pose: { x: number; y: number; z: number; yaw: number; pitch: number }; vp: [number, number, number]; planes: number[][] }

const GATE_POSES: GatePose[] = [
  {
    pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
    vp: [0, 0, 0],
    planes: [
      [0.7559289460184545, -0.6546536707079771, 0, 0],
      [-0.7559289460184545, -0.6546536707079771, 0, 0],
      [0, -0.5, 0.8660254037844387, 0],
      [0, -0.5, -0.8660254037844387, 0],
      [0, 1, 0, 999.9999999997189],
      [0, -1, 0, -0.09999999999999999]
    ],
  },
  {
    pose: { x: 0.5, y: 0.2, z: 1, yaw: 0.3, pitch: 0 },
    vp: [0.5, 1, 0.2],
    planes: [
      [0.5287031172584641, -0.8488068177160117, 0, 0.5844552590867795],
      [-0.9156298933769159, -0.40202226101868715, 0, 0.859837207707145],
      [-0.14776010333066977, -0.477668244562803, 0.8660254037844387, 0.37834321547125005],
      [-0.14776010333066977, -0.477668244562803, -0.8660254037844387, 0.7247533769850256],
      [0.29552020666125656, 0.9553364891256318, 0, 998.8969034073374],
      [-0.2955202066613396, -0.9553364891256061, 0, 1.0030965924562758]
    ],
  },
  {
    pose: { x: -0.7, y: 0.1, z: 2, yaw: -0.25, pitch: 0.2 },
    vp: [-0.7, 2, 0.1],
    planes: [
      [0.8911643608075946, -0.434638448300763, 0.13005960666208416, 1.4800859885006337],
      [-0.5736935306482372, -0.8086780766208912, 0.13005960666208416, 1.202764721121808],
      [0.07866965977704757, -0.30809535465563975, 0.948097219208125, 0.5764497492344003],
      [0.16380269191390665, -0.6415033267181819, -0.7494278884130638, 1.4726113266174046],
      [-0.24247235169096923, 0.9495986813738195, -0.19866933079505275, 997.9509389238692],
      [0.24247235169095419, -0.9495986813738215, 0.19866933079506116, 1.9490610758518048]
    ],
  },
  {
    pose: { x: 0, y: 0, z: -3.5, yaw: 3.141592653589793, pitch: -0.1 },
    vp: [0, -3.5, 0],
    planes: [
      [-0.7559289460184546, 0.6513831291689861, -0.06535631266716489, 2.279840952091451],
      [0.7559289460184545, 0.6513831291689863, -0.0653563126671649, 2.2798409520914524],
      [-7.15145182765942e-17, 0.5839603576017623, 0.8117821756786867, 2.043861251606168],
      [-5.0338348338007615e-17, 0.41104380767626336, -0.9116155923255147, 1.4386533268669217],
      [1.2185286661458994e-16, -0.9950041652780272, 0.09983341664681365, 996.5174854209685],
      [-1.2185286661460182e-16, 0.9950041652780258, -0.09983341664682814, 3.38251457847309]
    ],
  },
  {
    pose: { x: 32540.95, y: 67.5, z: 34689.95, yaw: 1.1, pitch: -0.15 },
    vp: [32540.95, 34689.95, 67.5],
    planes: [
      [-0.233994417276551, -0.9673033962274608, -0.0978302219675867, 41176.710622818995],
      [-0.9197672932511418, 0.38007548452279954, -0.0978302219675867, 16751.90548698187],
      [-0.555937609142197, -0.28295451155623935, 0.7815818057831362, 27853.65902848578],
      [-0.32526245293028316, -0.16554821437333644, -0.9310199382567353, 16390.05234271435],
      [0.8812000620725066, 0.44850272592954743, 0.1494381324735294, -43243.7113712055],
      [-0.88120006207248, -0.44850272592957574, -0.14943813247359924, 44243.61137120013]
    ],
  },
  {
    pose: { x: 41256.3, y: 94.6, z: 36002.25, yaw: -2.4, pitch: 0.35 },
    vp: [41256.3, 36002.25, 94.6],
    planes: [
      [-0.1420318535461897, 0.9640726075927186, 0.22447930832842844, -28870.31001981516],
      [0.9728026548332614, -0.057131732703890825, 0.22447930832842838, -38098.6029874267],
      [0.1166715016961265, 0.12736864807832157, 0.9849695366754607, -9492.170503873154],
      [0.5178401786467274, 0.5653188869262665, -0.6420717292200092, -41656.18167355994],
      [-0.634511680342837, -0.6926875350045525, -0.3428978074555539, 52148.35217742796],
      [0.6345116803428537, 0.6926875350045879, 0.34289780745545134, -51148.452177433086]
    ],
  },
];

/** The record for a golden pose: the three camera's position, its YXZ rotation as a quaternion, and the lens it had. */
function gatePoseRecord(p: GatePose['pose']): CameraRecord {
  const hy = p.yaw / 2, hx = p.pitch / 2;
  const qy = [0, Math.sin(hy), 0, Math.cos(hy)], qx = [Math.sin(hx), 0, 0, Math.cos(hx)];
  // q = qy * qx (three's Euler 'YXZ' with z = 0)
  const q = [
    qy[3] * qx[0] + qy[0] * qx[3] + qy[1] * qx[2] - qy[2] * qx[1],
    qy[3] * qx[1] - qy[0] * qx[2] + qy[1] * qx[3] + qy[2] * qx[0],
    qy[3] * qx[2] + qy[0] * qx[1] - qy[1] * qx[0] + qy[2] * qx[3],
    qy[3] * qx[3] - qy[0] * qx[0] - qy[1] * qx[1] - qy[2] * qx[2],
  ];
  const rec = new CameraRecord();
  rec.setLens(60, 1.5, 0.1, 1000);
  rec.setPose(p.x, p.y, p.z, q[0], q[1], q[2], q[3]);
  rec.update();
  return rec;
}

describe('the surface gate view (cameraGateView) at the poses the deleted three version was captured at', () => {
  GATE_POSES.forEach((g, n) => {
    it(`pose ${n + 1}: viewpoint (AC x, z, y of the eye) and the six frustum planes (right, left, bottom, top, far, near)`, () => {
      const out = { viewpoints: [] as Array<{ x: number; y: number; z: number }>, frustum: [] as Array<{ nx: number; ny: number; nz: number; d: number }> };
      cameraGateView(gatePoseRecord(g.pose), out as never);
      expect(out.viewpoints).toHaveLength(1);
      near([out.viewpoints[0].x, out.viewpoints[0].y, out.viewpoints[0].z], g.vp, `pose ${n + 1} eye`);
      expect(out.frustum).toHaveLength(6);
      g.planes.forEach((p, i) => near([out.frustum[i].nx, out.frustum[i].ny, out.frustum[i].nz, out.frustum[i].d], p, `pose ${n + 1} plane ${i}`));
    });
  });
  it('control: a pose that is not the golden pose fails the same comparison (the goldens discriminate)', () => {
    const g = GATE_POSES[1];
    const out = { viewpoints: [] as Array<{ x: number; y: number; z: number }>, frustum: [] as Array<{ nx: number; ny: number; nz: number; d: number }> };
    cameraGateView(gatePoseRecord({ ...g.pose, yaw: g.pose.yaw + 0.05 }), out as never);
    const same = g.planes.every((p, i) => Math.abs(out.frustum[i].nx - p[0]) < 1e-5 && Math.abs(out.frustum[i].ny - p[1]) < 1e-5);
    expect(same).toBe(false);
  });
  it('reuses the out objects and cuts the viewpoints to one', () => {
    const out = { viewpoints: [{ x: 9, y: 9, z: 9 }, { x: 8, y: 8, z: 8 }], frustum: [] as Array<{ nx: number; ny: number; nz: number; d: number }> };
    cameraGateView(gatePoseRecord(GATE_POSES[0].pose), out as never);
    const vp0 = out.viewpoints[0], planes = out.frustum.slice();
    expect(out.viewpoints).toHaveLength(1);
    cameraGateView(gatePoseRecord(GATE_POSES[2].pose), out as never);
    expect(out.viewpoints[0]).toBe(vp0);
    expect(out.frustum.every((p, i) => p === planes[i])).toBe(true);
    expect(out.viewpoints[0].x).toBe(GATE_POSES[2].vp[0]);
  });
});
