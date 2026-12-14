/**
 * Dungeon 3D View camera and shapes (dreamweave/dungeon3d/dungeonCamera.ts, dungeonShapes.ts), three-free. The label projection and the wheel's cursor ray are
 * checked against the matrices acgl2 draws with (packages/world-geom cameraMatrices, unmirrored), so a label sits on the thing it names; the shapes against their
 * hand-derived geometry.
 */
import { describe, expect, it } from 'vitest';
import { cameraProjectionInto, cameraViewMatrixInto } from '../packages/world-geom/src/cameraMatrices.ts';
import { decompose, lookAt as mat4LookAt } from '../packages/world-geom/src/math/mat4.ts';
import {
  DUNGEON_FAR, DUNGEON_FOV_DEG, DUNGEON_NEAR, lookCameraInto, newLookCamera, projectInto, rayOnPlaneInto,
} from '../packages/renderer/src/dreamweave/dungeon3d/dungeonCamera.ts';
import { coneAlongNorth, flatRing, octahedron, openCylinder, sceneToWorldInto } from '../packages/renderer/src/dreamweave/dungeon3d/dungeonShapes.ts';
import { linearOf } from '../packages/renderer/src/dreamweave/dungeon3d/Dungeon3DView.ts';
import { cameraPosition, type OrbitState } from '../packages/renderer/src/dreamweave/dungeon3d/orbitCamera.ts';

/** The reference: the unmirrored view-projection a right-handed camera at `eye` looking at `target` has, from world-geom's own matrix functions. */
function referenceClip(eye: number[], target: number[], aspect: number, p: number[]): { x: number; y: number; z: number; w: number } {
  const m = new Float64Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  mat4LookAt(m, eye, target, [0, 1, 0]);
  m[12] = eye[0]; m[13] = eye[1]; m[14] = eye[2];
  const q = [0, 0, 0, 1];
  decompose(m, null, q, null);
  const view = cameraViewMatrixInto(new Float64Array(16), { position: { x: eye[0], y: eye[1], z: eye[2] }, quaternion: { x: q[0]!, y: q[1]!, z: q[2]!, w: q[3]! } });
  const proj = cameraProjectionInto(new Float64Array(16), DUNGEON_FOV_DEG, aspect, DUNGEON_NEAR, DUNGEON_FAR, false);
  const v = [0, 1, 2, 3].map((r) => view[r]! * p[0]! + view[4 + r]! * p[1]! + view[8 + r]! * p[2]! + view[12 + r]!);
  const c = [0, 1, 2, 3].map((r) => proj[r]! * v[0]! + proj[4 + r]! * v[1]! + proj[8 + r]! * v[2]! + proj[12 + r]! * v[3]!);
  return { x: c[0]! / c[3]!, y: c[1]! / c[3]!, z: c[2]! / c[3]!, w: c[3]! };
}

const CASES: Array<{ eye: number[]; target: number[]; aspect: number }> = [
  { eye: [10, 40, 30], target: [4, 2, -6], aspect: 520 / 440 },
  { eye: [-30, 20, 5], target: [0, 0, 0], aspect: 2 },
  { eye: [0, 48, 0.001], target: [0, 0, 0], aspect: 1 },
];
const POINTS: number[][] = [[0, 0, 0], [4, 2, -6], [10, 3, -20], [-8, 10, 12], [1, -4, 3]];

describe('the label projection matches the matrices acgl2 draws with', () => {
  for (const c of CASES) {
    it(`eye ${c.eye} -> target ${c.target}, aspect ${c.aspect.toFixed(2)}`, () => {
      const cam = lookCameraInto(newLookCamera(), { x: c.eye[0]!, y: c.eye[1]!, z: c.eye[2]! }, c.target[0]!, c.target[1]!, c.target[2]!, c.aspect);
      const out = { x: 0, y: 0, z: 0, visible: false };
      for (const p of POINTS) {
        const ref = referenceClip(c.eye, c.target, c.aspect, p);
        projectInto(cam, p[0]!, p[1]!, p[2]!, out);
        if (ref.w <= 0) continue; // behind the eye: no screen position to compare
        expect(out.x).toBeCloseTo(ref.x, 6);
        expect(out.y).toBeCloseTo(ref.y, 6);
        // visible = what Vector3.project called -1 < z < 1
        expect(out.visible).toBe(ref.z > -1 && ref.z < 1);
      }
    });
  }

  it('the target is the centre of the screen, and a point above it is above the centre', () => {
    const cam = lookCameraInto(newLookCamera(), { x: 0, y: 30, z: 30 }, 0, 0, 0, 1.5);
    const out = { x: 0, y: 0, z: 0, visible: false };
    projectInto(cam, 0, 0, 0, out);
    expect(out.x).toBeCloseTo(0, 9);
    expect(out.y).toBeCloseTo(0, 9);
    projectInto(cam, 0, 5, 0, out);
    expect(out.y).toBeGreaterThan(0);
    projectInto(cam, 5, 0, 0, out); // east of the target, camera behind it at +Z looking north: east is on the right
    expect(out.x).toBeGreaterThan(0);
  });

  it('a point behind the camera and one past the far plane are not visible', () => {
    const cam = lookCameraInto(newLookCamera(), { x: 0, y: 0, z: 10 }, 0, 0, 0, 1);
    const out = { x: 0, y: 0, z: 0, visible: true };
    expect(projectInto(cam, 0, 0, 20, out).visible).toBe(false);
    expect(projectInto(cam, 0, 0, -DUNGEON_FAR - 20, out).visible).toBe(false);
    expect(projectInto(cam, 0, 0, 0, out).visible).toBe(true);
  });

  it('projection allocates nothing it did not get: it writes the out object it was given', () => {
    const cam = lookCameraInto(newLookCamera(), { x: 1, y: 2, z: 3 }, 0, 0, 0, 1);
    const out = { x: 0, y: 0, z: 0, visible: false };
    expect(projectInto(cam, 0, 0, 0, out)).toBe(out);
  });
});

describe('the cursor ray', () => {
  it('through the centre of the screen hits the ground plane at the target when the target is on it', () => {
    const o: OrbitState = { tx: 4, ty: 2, tz: -6, yaw: 0.7, pitch: 0.8, dist: 48, follow: false };
    const eye = cameraPosition(o, { x: 0, y: 0, z: 0 });
    const cam = lookCameraInto(newLookCamera(), eye, o.tx, o.ty, o.tz, 1.2);
    const hit = rayOnPlaneInto(cam, 0, 0, o.ty, { x: 0, y: 0, z: 0 })!;
    expect(hit.x).toBeCloseTo(4, 6);
    expect(hit.z).toBeCloseTo(-6, 6);
    expect(hit.y).toBe(2);
  });

  it('a screen point projects back onto the ray that was cast through it', () => {
    const cam = lookCameraInto(newLookCamera(), { x: 12, y: 35, z: 22 }, 3, 1, -4, 520 / 440);
    const out = { x: 0, y: 0, z: 0, visible: false };
    for (const [nx, ny] of [[0.3, -0.4], [-0.8, 0.5], [0.9, 0.9]] as const) {
      const hit = rayOnPlaneInto(cam, nx, ny, 0, { x: 0, y: 0, z: 0 })!;
      projectInto(cam, hit.x, hit.y, hit.z, out);
      expect(out.x).toBeCloseTo(nx, 6);
      expect(out.y).toBeCloseTo(ny, 6);
    }
  });

  it('misses a plane the ray is parallel to, or one behind the camera', () => {
    const level = lookCameraInto(newLookCamera(), { x: 0, y: 5, z: 10 }, 0, 5, 0, 1);
    expect(rayOnPlaneInto(level, 0, 0, 5, { x: 0, y: 0, z: 0 })).toBeNull();
    const down = lookCameraInto(newLookCamera(), { x: 0, y: 5, z: 10 }, 0, 0, 0, 1);
    expect(rayOnPlaneInto(down, 0, 0, 50, { x: 0, y: 0, z: 0 })).toBeNull(); // above the camera, looking down
  });
});

describe('shapes', () => {
  const finite = (p: number[]): boolean => p.every(Number.isFinite);
  const inRange = (s: { positions: number[]; indices: number[] }): boolean => s.indices.every((i) => i >= 0 && i < s.positions.length / 3) && s.indices.length % 3 === 0;

  it('the arrow is a cone along -Z: apex at the north end, base circle of radius 0.9 at the south end, 16 sides and a capped base', () => {
    const c = coneAlongNorth(0.9, 2.6, 16);
    expect(finite(c.positions) && inRange(c)).toBe(true);
    expect(c.positions.slice(0, 3)).toEqual([0, 0, -1.3]);
    expect(c.indices.length).toBe(16 * 2 * 3);
    for (let i = 2; i < 18; i++) {
      expect(Math.hypot(c.positions[i * 3]!, c.positions[i * 3 + 1]!)).toBeCloseTo(0.9, 9);
      expect(c.positions[i * 3 + 2]).toBeCloseTo(1.3, 9);
    }
  });

  it('rings lie flat in the ground plane between their radii', () => {
    const r = flatRing(2.1, 2.5, 40);
    expect(inRange(r)).toBe(true);
    expect(r.indices.length).toBe(40 * 6);
    for (let i = 0; i < r.positions.length; i += 3) {
      expect(r.positions[i + 1]).toBe(0);
      const d = Math.hypot(r.positions[i]!, r.positions[i + 2]!);
      expect(Math.abs(d - 2.1) < 1e-9 || Math.abs(d - 2.5) < 1e-9).toBe(true);
    }
  });

  it('the beam stands on the ground: radius 0.18, y from 0 to 9, open ended', () => {
    const b = openCylinder(0.18, 9, 10);
    expect(inRange(b)).toBe(true);
    const ys = new Set<number>();
    for (let i = 0; i < b.positions.length; i += 3) { ys.add(b.positions[i + 1]!); expect(Math.hypot(b.positions[i]!, b.positions[i + 2]!)).toBeCloseTo(0.18, 9); }
    expect([...ys].sort((a, c) => a - c)).toEqual([0, 9]);
    expect(b.indices.length).toBe(10 * 6); // the side only
  });

  it('the gem is an octahedron of circumradius 1.1: 6 vertices, 8 faces, every face wound outward', () => {
    const g = octahedron(1.1);
    expect(g.positions.length).toBe(18);
    expect(g.indices.length).toBe(24);
    for (let f = 0; f < 8; f++) {
      const [a, b, c] = [g.indices[f * 3]!, g.indices[f * 3 + 1]!, g.indices[f * 3 + 2]!].map((i) => g.positions.slice(i * 3, i * 3 + 3));
      const n = [(b![1]! - a![1]!) * (c![2]! - a![2]!) - (b![2]! - a![2]!) * (c![1]! - a![1]!), (b![2]! - a![2]!) * (c![0]! - a![0]!) - (b![0]! - a![0]!) * (c![2]! - a![2]!), (b![0]! - a![0]!) * (c![1]! - a![1]!) - (b![1]! - a![1]!) * (c![0]! - a![0]!)];
      const centre = [(a![0]! + b![0]! + c![0]!) / 3, (a![1]! + b![1]! + c![1]!) / 3, (a![2]! + b![2]! + c![2]!) / 3];
      expect(n[0]! * centre[0]! + n[1]! * centre[1]! + n[2]! * centre[2]!).toBeGreaterThan(0);
    }
  });

  it('sceneToWorldInto negates z only and ignores a trailing partial triple', () => {
    const out = new Float32Array(7);
    sceneToWorldInto(out, [1, 2, 3, 4, 5, 6, 7]);
    expect([...out]).toEqual([1, 2, -3, 4, 5, -6, 0]);
  });
});

describe('colours', () => {
  it('linearOf converts sRGB hex to linear (what the three materials were given) and falls back to white', () => {
    const [r, g, b] = linearOf('#7890a8');
    expect(r).toBeCloseTo(0.1878, 3);
    expect(g).toBeCloseTo(0.2789, 3);
    expect(b).toBeCloseTo(0.3916, 3);
    expect(linearOf(0xffffff)).toEqual([1, 1, 1]);
    expect(linearOf('#fff')).toEqual([1, 1, 1]);
    expect(linearOf('#000')).toEqual([0, 0, 0]);
    expect(linearOf('not a colour')).toEqual([1, 1, 1]);
  });
});
