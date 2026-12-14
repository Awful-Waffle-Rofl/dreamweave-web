/**
 * The indoor-view record (packages/world-geom/src/records/cellVisibility.ts: IndoorViewRecord, floodIndoorClips) and the camera arrays it consumes (C2-in).
 * The feed's `indoorClip` used to run scene/IndoorView.ts floodIndoorClips on three's camera; it now runs the same portal flood on the record's graph and the
 * view / proj / cameraPos arrays FrameInputBuilder.cameraArrays() writes. This is the first reader of those arrays, so the consumer is pinned here:
 *
 *   - GOLDEN holds the rectangles the OLD path (floodIndoorClips with the mirrored three camera, origin/acgl2 at cd547bdd) produced for these poses; the new path must
 *     give the same cells and the same rectangles to 1e-5 (the arrays carry proj as float32, three's matrix is f64);
 *   - the rectangles move when the camera moves (wiring the flood to a stale or default camera fails the pose cases), and a record with no graph answers null.
 */
import { describe, expect, it } from 'vitest';
import { IndoorViewRecord, floodIndoorClips, type CellCamera } from '@ac/world-geom/records/cellVisibility.js';
import type { CellPortalView } from '@ac/world-geom/portalFlood.js';

/** A square portal 2 m wide in the plane z = `z` (three world), seen through only by a viewer on its `viewer` side (AC y = three z). */
function squarePortal(other: number, z: number, x = 0, viewer: 'viewer+z' | 'viewer-z' = 'viewer+z'): CellPortalView {
  const verts = [{ x: x - 1, y: -1, z }, { x: x + 1, y: -1, z }, { x: x + 1, y: 1, z }, { x: x - 1, y: 1, z }];
  return { other, plane: { nx: 0, ny: 1, nz: 0, d: -z }, requirePositive: viewer === 'viewer+z', verts };
}
const graph = (): Map<number, CellPortalView[]> => new Map([
  [1, [squarePortal(2, -4), squarePortal(3, 4, 0, 'viewer-z'), { ...squarePortal(0xffff, -4, 5), other: 0xffff }, squarePortal(5, -4, -3)]],
  [2, [squarePortal(4, -8), squarePortal(1, -4, 0, 'viewer-z')]],
  [3, [squarePortal(1, 4, 0, 'viewer+z')]],
  [4, []],
]);

interface Pose { x: number; y: number; z: number; yaw: number; pitch: number }
const POSES: Pose[] = [
  { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
  { x: 0.5, y: 0.2, z: 1, yaw: 0.3, pitch: 0 },
  { x: 0, y: 0, z: 0, yaw: Math.PI, pitch: 0 },
  { x: -0.7, y: 0.1, z: 2, yaw: -0.25, pitch: 0.2 },
  { x: 0, y: 0, z: -3.5, yaw: 0, pitch: -0.1 },
  // The portal-plane branches: behind the plane (the viewer is on the closed side, only the viewer's cell), inside the plane band (the portal stays open with the whole rectangle), near a portal edge.
  { x: 0, y: 0, z: -4.5, yaw: 0, pitch: 0 },
  { x: 0, y: 0, z: -4 + 0.0001, yaw: 0, pitch: 0 },
  { x: 0.999, y: 0, z: -3, yaw: 0, pitch: 0 },
  // Behind the plane AND facing it: the closed-side test is the only thing that keeps cell 2 out (a flood that read the eye's wrong axis would open it).
  { x: 0, y: 0, z: -4.5, yaw: Math.PI, pitch: 0 },
];

type M4 = number[];
/** Column-major 4x4 product a * b. */
function mul(a: M4, b: M4): M4 {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
const rotX = (t: number): M4 => [1, 0, 0, 0, 0, Math.cos(t), Math.sin(t), 0, 0, -Math.sin(t), Math.cos(t), 0, 0, 0, 0, 1];
const rotY = (t: number): M4 => [Math.cos(t), 0, -Math.sin(t), 0, 0, 1, 0, 0, Math.sin(t), 0, Math.cos(t), 0, 0, 0, 0, 1];
const trans = (x: number, y: number, z: number): M4 => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];

/** The arrays FrameInputBuilder.cameraArrays() writes for a camera at `p` (three's YXZ rotation, 60 degrees at 1.5:1): the view matrix with the AC mirror in its row 0 and the plain perspective. */
function arrays(p: Pose): CellCamera {
  // world = T * Ry * Rx; view = inverse = Rx^T * Ry^T * T^-1.
  const view = mul(mul(rotX(-p.pitch), rotY(-p.yaw)), trans(-p.x, -p.y, -p.z));
  for (let c = 0; c < 4; c++) view[c * 4] = -view[c * 4];
  const f = 1 / Math.tan(Math.PI / 6), near = 0.1, far = 1000, aspect = 1.5;
  const proj = new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return { view: new Float64Array(view), proj, cameraPos: new Float64Array([p.x, p.y, p.z]) };
}

function record(): IndoorViewRecord {
  const r = new IndoorViewRecord();
  r.set(0x5a40, new Set([1, 2, 3, 4]), 1, graph(), null, () => 0);
  return r;
}

/** cell -> [x0, y0, x1, y1] of one pose, cells sorted. */
function flood(p: Pose): Record<string, number[]> | null {
  const out = floodIndoorClips(record(), arrays(p), new Map());
  if (!out) return null;
  const o: Record<string, number[]> = {};
  for (const k of [...out.keys()].sort((a, b) => a - b)) { const r = out.get(k)!; o[k] = [r.x0, r.y0, r.x1, r.y1]; }
  return o;
}

// Captured from the old path (see the header).
const GOLDEN: Array<Record<string, number[]>> = [{"1":[-1,-1,1,1],"2":[-0.2886751345948129,-0.43301270189221935,0.2886751345948129,0.43301270189221935],"4":[-0.14433756729740646,-0.21650635094610968,0.14433756729740646,0.21650635094610968]},{"1":[-1,-1,1,1],"2":[-0.48774862071066594,-0.44901616734643707,-0.009865084022585858,0.29934411156429136],"4":[-0.42870826424316627,-0.2459639026346492,-0.15666368478437162,0.16397593508976613]},{"1":[-1,-1,1,1],"3":[-0.28867513459481275,-0.43301270189221935,0.2886751345948131,0.43301270189221935]},{"1":[-1,-1,1,1],"2":[-0.0318949442666123,-0.710684850462762,0.3791318767507032,-0.07704377618544626],"4":[0.09465741106796877,-0.5623010479621086,0.34682421920801965,-0.1854570301826226]},{"1":[-1,-1,1,1],"2":[-1,-1,1,1],"4":[-0.26376965270435565,-0.206510939122778,0.26376965270435565,0.5714257777234142]},{"1":[-1,-1,1,1]},{"1":[-1,-1,1,1],"2":[-1,-1,1,1],"4":[-0.2886679178968655,-0.43300187684529823,0.2886679178968655,0.43300187684529823]},{"1":[-1,-1,1,1],"2":[-0.001154700538379183,-1,1,1],"4":[-0.00023094010767583663,-0.34641016151377546,0.46164927524402477,0.34641016151377546]},{"1":[-1,-1,1,1],"3":[-0.13584712216226474,-0.20377068324339734,0.13584712216226505,0.20377068324339734]}];

describe('indoor-view record: the flood on the camera arrays equals the old three-camera flood', () => {
  POSES.forEach((p, i) => {
    it(`pose ${i}: the same cells and rectangles`, () => {
      const got = flood(p)!;
      const want = GOLDEN[i];
      expect(Object.keys(got)).toEqual(Object.keys(want));
      for (const k of Object.keys(want)) for (let j = 0; j < 4; j++) expect(got[k][j]).toBeCloseTo(want[k][j], i === 7 ? 4 : 5); // the near-edge pose (7) measured up to 2.2e-5 NDC from the f32 proj: 4 digits for it alone
    });
  });
  it('the poses differ from one another (the arrays are read, not a constant)', () => {
    const seen = new Set(POSES.map((p) => JSON.stringify(flood(p))));
    expect(seen.size).toBeGreaterThanOrEqual(4);
    expect(Object.keys(flood(POSES[5])!)).toEqual(['1']); // behind the plane: only the viewer's cell
  });
  it('a record with no graph, or whose viewer cell is not in it, answers null; clear() empties it', () => {
    const cam = arrays(POSES[0]);
    expect(floodIndoorClips(new IndoorViewRecord(), cam, new Map())).toBeNull();
    const r = record();
    r.viewerCell = 99;
    expect(floodIndoorClips(r, cam, new Map())).toBeNull();
    const ok = record();
    expect(ok.active).toBe(true);
    ok.clear();
    expect(ok.active).toBe(false);
    expect(floodIndoorClips(ok, cam, new Map())).toBeNull();
  });
});
