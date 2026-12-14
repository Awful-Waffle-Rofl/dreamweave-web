/**
 * @ac/world-geom cameraMatrices (acgl2 M6 prep): the world camera as plain f64 matrices - the lens (Config field of view,
 * viewport aspect, portal zoom), the projection with the CORE.18 mirror, and the view matrix from a pose.
 *
 * The pinned values in tests/_harness/worldGeomCameraGoldenValues.ts were recorded from the ORIGINAL SceneManager world
 * camera (origin/main 0c4920c3), never by the code under test: per lens case the camera's fov,
 * near, far, aspect and digests of its projectionMatrix and projectionMatrixInverse; per pose case digests of matrixWorld and
 * matrixWorldInverse. The digests keep the sign of zero, so a match is bit for bit, not within a tolerance.
 * Each case is checked through the pure functions (the SceneManager leg went with the three cutover). No dats needed.
 */
import { describe, expect, it } from 'vitest';
import {
  cameraProjectionInto, cameraProjectionInverseInto, cameraViewMatrixInto, cameraWorldMatrixInto, invert4Into, worldCameraLens,
} from '@ac/world-geom/cameraMatrices.js';
import { quat, mat4 } from '@ac/world-geom/math/index.js';
import { lensCases, poseCases, type LensCase } from './_harness/worldGeomCameraGrids.js';
import { digestOf } from './_harness/worldGeomGolden.js';
import { LENS_GOLDEN, LENS_VALUES, POSE_GOLDEN } from './_harness/worldGeomCameraGoldenValues.js';
import { heapGrowthBytes, leastGrowth } from './_harness/heapGrowth.js';

// SceneManager's RETAIL_ZNEAR / RETAIL_ZFAR (the three renderer constants, frozen here at their cutover values).
const RETAIL_ZNEAR = 0.1;
const RETAIL_ZFAR = 4000;

const maxDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => { let m = 0; for (let i = 0; i < 16; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };

/**
 * The lens SceneManager ends up with for a case, by the pure function: the camera starts at the constructor's fov (90) and near,
 * and each of setGameFov / resize / setViewDistanceRatio re-applies the lens (a rejected one keeps what the camera had).
 */
function pureLens(c: LensCase): { fov: number; near: number; far: number; aspect: number } {
  const baseNear = c.near ?? RETAIL_ZNEAR;
  const cam = { fov: 90, near: baseNear, far: c.far ?? RETAIL_ZFAR };
  let aspect = 1, gameFov = 90, zoom: number | null = null;
  const apply = (): void => {
    const lens = worldCameraLens(gameFov, aspect, baseNear, zoom);
    if (lens) { cam.fov = lens.fovDeg; cam.near = lens.near; }
  };
  const steps: Array<() => void> = c.fovFirst
    ? [() => { gameFov = c.gameFov; apply(); }, () => { zoom = c.zoom; apply(); }, () => { aspect = c.width / c.height; apply(); }]
    : [() => { gameFov = c.gameFov; apply(); }, () => { aspect = c.width / c.height; apply(); }, ...(c.zoom !== null ? [() => { zoom = c.zoom; apply(); }] : [])];
  for (const step of steps) step();
  return { ...cam, aspect };
}

describe('@ac/world-geom cameraMatrices - lens and projection vs the pre-extraction SceneManager camera', () => {
  const cases = lensCases();

  it('pins every lens case (the golden table is complete)', () => {
    expect(cases.map((c) => c.name).sort()).toEqual(Object.keys(LENS_GOLDEN).sort());
    expect(cases.length).toBe(351);
  });


  it('worldCameraLens + cameraProjectionInto equal the old projection and its inverse, bit for bit, on every case', () => {
    let rejected = 0, zoomCapped = 0, nearScaled = 0;
    for (const c of cases) {
      const want = LENS_GOLDEN[c.name];
      const lens = pureLens(c);
      expect([lens.fov, lens.near, lens.far, lens.aspect], c.name).toEqual([want.fov, want.near, want.far, want.aspect]);
      const proj = cameraProjectionInto(new Float64Array(16), lens.fov, lens.aspect, lens.near, lens.far);
      expect(digestOf(proj), `${c.name} projection`).toBe(want.proj);
      expect(digestOf(cameraProjectionInverseInto(new Float64Array(16), proj)), `${c.name} inverse`).toBe(want.inv);
      if (worldCameraLens(c.gameFov, c.width / c.height, c.near ?? RETAIL_ZNEAR, c.zoom) === null) rejected++;
      if (want.fov >= 179 - 1e-9 && c.zoom !== null) zoomCapped++;
      if (want.near < (c.near ?? RETAIL_ZNEAR)) nearScaled++;
    }
    // Positive controls: the grid reaches retail's rejection, the 179 degree cap and the zoomed near plane.
    expect(rejected).toBeGreaterThan(20);
    expect(zoomCapped).toBeGreaterThan(5);
    expect(nearScaled).toBeGreaterThan(50);
  });

  it('readable values: 90 degrees at 16:9 (53.6 vertical) is the pinned matrix, to the digit', () => {
    const want = LENS_VALUES['fov 90 1280x720 zoom null'];
    const lens = worldCameraLens(90, 1280 / 720, 0.1, null)!;
    const proj = cameraProjectionInto(new Float64Array(16), lens.fovDeg, 1280 / 720, lens.near, 4000);
    expect(maxDiff(proj, want)).toBe(0);
    expect(want[0]).toBeLessThan(0);
    expect(want[11]).toBe(-1);
    expect(lens.fovDeg).toBeCloseTo(53.62, 1);
    for (const name of Object.keys(LENS_VALUES)) {
      const c = cases.find((x) => x.name === name)!;
      const l = pureLens(c);
      expect(maxDiff(cameraProjectionInto(new Float64Array(16), l.fov, l.aspect, l.near, l.far), LENS_VALUES[name]), name).toBe(0);
    }
  });

  it('without the mirror it is a plain three.js perspective camera\'s projection, bit for bit (pinned from three PerspectiveCamera, then mirrorCameraX)', () => {
    // Digests recorded from THREE.PerspectiveCamera(fov, aspect, near, far).projectionMatrix before and after mirrorCameraX.
    const PINNED: Array<[number, number, number, number, string, string]> = [
      [53.6, 16 / 9, 0.1, 4000, '04539b0e227812f7681a8a6bc00c50ea', 'adb773c771a53d8f21b6b7d68566e33a'],
      [90, 1, 0.5, 200, '94437f38f4cdf797a9cecb63869d37b1', 'a5bd06f54202cc7f9834c7dcbf8b10fc'],
      [120, 2.4, 0.05, 1000, '863a5c018215944576a01559462a900e', 'b9a474fd5d86de9063aebb0b2fbaf885'],
    ];
    for (const [fov, aspect, near, far, plain, mirrored] of PINNED) {
      expect(digestOf(cameraProjectionInto(new Float64Array(16), fov, aspect, near, far, false))).toBe(plain);
      expect(digestOf(cameraProjectionInto(new Float64Array(16), fov, aspect, near, far, true))).toBe(mirrored);
    }
  });
});

describe('@ac/world-geom cameraMatrices - view matrix vs the pre-extraction camera', () => {
  const poses = poseCases();

  it('pins every pose (the golden table is complete)', () => {
    expect(poses.map((p) => p.name).sort()).toEqual(Object.keys(POSE_GOLDEN).sort());
    expect(poses.length).toBe(14);
  });

  it('cameraWorldMatrixInto and cameraViewMatrixInto equal the old matrixWorld and matrixWorldInverse, bit for bit, on every pose', () => {
    for (const p of poses) {
      const pose = { position: { x: p.position[0], y: p.position[1], z: p.position[2] }, quaternion: { x: p.quaternion[0], y: p.quaternion[1], z: p.quaternion[2], w: p.quaternion[3] }, ...(p.scale ? { scale: { x: p.scale[0], y: p.scale[1], z: p.scale[2] } } : {}) };
      const want = POSE_GOLDEN[p.name];
      expect(digestOf(cameraWorldMatrixInto(new Float64Array(16), pose)), `${p.name} world`).toBe(want.world);
      const view = cameraViewMatrixInto(new Float64Array(16), pose);
      expect(digestOf(view), `${p.name} view`).toBe(want.view);
      if (want.viewValues) expect(maxDiff(view, want.viewValues), `${p.name} values`).toBe(0);
    }
  });

  it('view x world is the identity for a unit pose; out may be the input for invert4Into; a singular matrix inverts to zeros', () => {
    const q = quat.setFromEuler([0, 0, 0, 0], 0.3, 1.2, 0, 'YXZ');
    const pose = { position: { x: 4, y: 5, z: 6 }, quaternion: { x: q[0], y: q[1], z: q[2], w: q[3] } };
    const world = cameraWorldMatrixInto(new Float64Array(16), pose);
    const view = cameraViewMatrixInto(new Float64Array(16), pose);
    const prod = mat4.multiply(new Float64Array(16), view, world);
    expect(maxDiff(prod, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])).toBeLessThan(1e-12);
    const alias = Float64Array.from(world);
    invert4Into(alias, alias);
    expect(maxDiff(alias, view)).toBeLessThan(1e-12); // the view re-composes a decomposed rotation (Camera.updateMatrixWorld), a ulp apart
    expect(Array.from(invert4Into(new Float64Array(16), new Float64Array(16)))).toEqual(new Array(16).fill(0));
  });

  it('the Into forms allocate nothing per call (positive control: a fresh array per call does)', () => {
    const pose = { position: { x: 4, y: 5, z: 6 }, quaternion: { x: 0.1, y: 0.2, z: 0.3, w: 0.9 } };
    const out = new Float64Array(16);
    const view = leastGrowth(() => { cameraViewMatrixInto(out, pose); }, 200000);
    const proj = leastGrowth(() => { cameraProjectionInto(out, 53.6, 1.78, 0.1, 4000); }, 200000);
    const control = heapGrowthBytes(() => { (globalThis as { __sink?: unknown }).__sink = new Float64Array(16); }, 200000);
    expect(control).toBeGreaterThan(1_000_000);
    expect(view).toBeLessThan(1_048_576);
    expect(proj).toBeLessThan(1_048_576);
  });
});
