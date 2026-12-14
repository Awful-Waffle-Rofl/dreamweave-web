/**
 * writeGateView (@ac/world-geom records/cellVisibility.ts) is the building-portal gates' camera view: the eye as the viewpoint and the six frustum planes, in the
 * order and axes the old renderer's scene/IndoorView.ts cameraGateView wrote them (right, left, bottom, top, far, near; three (X, Y, Z) -> AC (x, z, y)).
 * C3-z deleted cameraGateView with the three indoor multipass; the goldens below were computed by that deleted function on a mirrored three PerspectiveCamera(60, 1.5, 0.1, 1000)
 * (rotation order YXZ) before it was removed, so they pin the new three-free writer to the old code's output, not to itself. Tolerance: the arrays' projection is Float32.
 * Poses 5 and 6 are worldscale (Holtburg block coordinates), where the plane offsets run to 5e4.
 */
import { describe, expect, it } from 'vitest';
import { writeGateView } from '@ac/world-geom/records/cellVisibility.js';
import type { SurfaceView } from '@ac/world-geom/buildingGates.js';
import { cameraArraysAt } from './_harness/cellCameraArrays.js';

interface Golden { pose: { x: number; y: number; z: number; yaw: number; pitch: number }; vp: [number, number, number]; planes: number[][] }

const GOLDEN: Golden[] = [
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

const fresh = (): SurfaceView => ({ viewpoints: [], frustum: [] });
const NAMES = ['right', 'left', 'bottom', 'top', 'far', 'near'];

describe('writeGateView: the gates\' camera view matches the old three cameraGateView', () => {
  GOLDEN.forEach((g, n) => {
    it(`pose ${n + 1}: viewpoint (AC x, z, y of the eye) and the six frustum planes`, () => {
      const out = fresh();
      writeGateView(cameraArraysAt(g.pose), out);
      expect(out.viewpoints).toHaveLength(1);
      expect([out.viewpoints[0].x, out.viewpoints[0].y, out.viewpoints[0].z]).toEqual(g.vp);
      expect(out.frustum).toHaveLength(6);
      g.planes.forEach((p, i) => {
        const f = out.frustum[i];
        expect(f.nx, `${NAMES[i]} nx`).toBeCloseTo(p[0], 5);
        expect(f.ny, `${NAMES[i]} ny`).toBeCloseTo(p[1], 5);
        expect(f.nz, `${NAMES[i]} nz`).toBeCloseTo(p[2], 5);
        // The arrays' projection is Float32: the far plane's offset carries (far + near) / (near - far) rounded to 24 bits (0.066 m at 1000 m), every other plane's a few 1e-4 m.
        expect(Math.abs(f.d - p[3]), `${NAMES[i]} d`).toBeLessThan(i === 4 ? 0.1 : Math.max(2e-3, Math.abs(p[3]) * 1e-6));
      });
    });
  });

  it('control: a camera that is not the golden pose fails the same comparison (the golden discriminates)', () => {
    const g = GOLDEN[1];
    const out = fresh();
    writeGateView(cameraArraysAt({ ...g.pose, yaw: g.pose.yaw + 0.05 }), out);
    const same = g.planes.every((p, i) => Math.abs(out.frustum[i].nx - p[0]) < 1e-5 && Math.abs(out.frustum[i].ny - p[1]) < 1e-5);
    expect(same).toBe(false);
  });

  it('reuses the out objects and trims the viewpoints to one (no per-frame allocation, no stale second viewpoint)', () => {
    const out = fresh();
    out.viewpoints.push({ x: 9, y: 9, z: 9 }, { x: 8, y: 8, z: 8 });
    writeGateView(cameraArraysAt(GOLDEN[0].pose), out);
    const vp0 = out.viewpoints[0], planes = out.frustum.slice();
    expect(out.viewpoints).toHaveLength(1);
    writeGateView(cameraArraysAt(GOLDEN[2].pose), out);
    expect(out.viewpoints[0]).toBe(vp0);
    expect(out.frustum.every((p, i) => p === planes[i])).toBe(true);
    expect(out.viewpoints[0].x).toBe(GOLDEN[2].vp[0]);
  });
});
