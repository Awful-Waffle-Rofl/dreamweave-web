/**
 * Fixtures for the @ac/world-geom camera-matrix golden test (tests/verify-world-geom-camera.ts) and its generator
 * (tools/wg-camera-golden-gen.ts).
 *
 * The question: for a camera pose and the Config field of view, the viewport and the portal zoom, what are the world
 * camera's view and projection matrices (the CORE.18 mirrored projection included). The old answer is read off the shipped
 * path: a real SceneManager (resize / setGameFov / setViewDistanceRatio build the lens, mirrorCameraX adds the reflection) and
 * the three.js camera's own matrixWorldInverse, projectionMatrix and projectionMatrixInverse.
 *
 * Poses come from the real RetailCameraRig (the viewer frame retail builds each update) and from direct Euler poses at
 * extreme pitch. This file imports nothing from the extraction: it must run at the pre-extraction commit.
 */
import * as THREE from 'three';
import { RetailCameraRig, type RigInput } from '../../packages/renderer/src/scene/RetailCameraRig.js';
import { SceneManager } from '../../packages/renderer/src/scene/SceneManager.js';
import { canon, digestOf } from './worldGeomGolden.js';

export interface PoseCase { name: string; position: [number, number, number]; quaternion: [number, number, number, number]; scale?: [number, number, number] }

const quatOf = (pitch: number, yaw: number): [number, number, number, number] => {
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, yaw, 0, 'YXZ'));
  return [q.x, q.y, q.z, q.w];
};

const baseRig = (over: Partial<RigInput>): RigInput => ({
  pivot: new THREE.Vector3(1234.5, 21.6, 987.25), facing: 0.7, back: 4.1, up: 1.7, inHead: false, inHeadAhead: 0.2, lookPitch: 0,
  align: false, velocity: { x: 0, y: 0, z: 0 }, contactNormal: null, tStiffness: 0.5, rStiffness: 0.5, dt: 0.016, ...over,
});

/** A pose from the retail rig's sought viewer (a fresh rig: the target frame). */
function rigPose(name: string, over: Partial<RigInput>): PoseCase {
  const rig = new RetailCameraRig();
  rig.update(baseRig(over));
  const p = rig.soughtPosition, q = rig.soughtQuaternion;
  return { name, position: [p.x, p.y, p.z], quaternion: [q.x, q.y, q.z, q.w] };
}

export function poseCases(): PoseCase[] {
  return [
    rigPose('rig third person', {}),
    rigPose('rig orbit and tracked target', { orbit: 1.1, trackTarget: new THREE.Vector3(1240, 22.4, 990) }),
    rigPose('rig in the head, look up', { inHead: true, lookPitch: 0.9 }),
    rigPose('rig overhead view', { lookingDown: true, back: 1.8, up: 6.4 }),
    rigPose('rig far pivot, steep', { pivot: new THREE.Vector3(30000.5, 410.25, 28000.125), facing: -2.6, back: 9.5, up: 14 }),
    { name: 'pitch up to the clamp', position: [0, 10, 0], quaternion: quatOf(Math.PI / 2 - 0.01, 0) },
    { name: 'pitch down to the clamp', position: [-40.5, 3.25, 17.75], quaternion: quatOf(-(Math.PI / 2 - 0.01), 2.1) },
    { name: 'identity', position: [0, 0, 0], quaternion: [0, 0, 0, 1] },
    { name: 'yaw pi, near origin', position: [0.001, 1.6, -0.002], quaternion: quatOf(0.02, Math.PI) },
    { name: 'a quaternion off unit length', position: [5, 6, 7], quaternion: [0.1, 0.2, 0.3, 0.9] },
    // A scaled camera object (three decomposes the world matrix: scale off one rebuilds the view at unit scale; a negative
    // determinant flips the x scale first).
    { name: 'mirrored scale (-1, 1, 1)', position: [12.5, 3.25, -7.75], quaternion: quatOf(0.4, 1.3), scale: [-1, 1, 1] },
    { name: 'mirrored scale (1, 1, -2) and pitch', position: [-3, 40, 9], quaternion: quatOf(-0.9, 5.1), scale: [1, 1, -2] },
    { name: 'scale 2', position: [1, 2, 3], quaternion: quatOf(0.2, 0.5), scale: [2, 2, 2] },
    { name: 'large coordinates', position: [180000.5, 2000.25, -150000.75], quaternion: quatOf(-0.3, 4.4) },
  ];
}

export interface LensCase { name: string; gameFov: number; width: number; height: number; zoom: number | null; near: number | null; far: number | null; fovFirst: boolean }

/** Config fov x viewport x portal zoom x near/far config. Out-of-range results (retail rejects them) are cases too. */
export function lensCases(): LensCase[] {
  const out: LensCase[] = [];
  const views: Array<[number, number]> = [[1280, 720], [800, 600], [1920, 1080], [1000, 1000], [600, 1000], [3440, 1440], [4000, 700], [128, 1280]];
  for (const fov of [20, 45, 70, 90, 120, 170, 200]) for (const [w, h] of views) for (const zoom of [null, 1, 0.5, 2, 10, 5000]) {
    out.push({ name: `fov ${fov} ${w}x${h} zoom ${zoom}`, gameFov: fov, width: w, height: h, zoom, near: null, far: null, fovFirst: false });
  }
  for (const [near, far] of [[0.05, 1000], [0.5, 200], [1, 4000]] as const) for (const [w, h] of [[1280, 720], [800, 600]] as const) for (const zoom of [null, 3]) {
    out.push({ name: `near ${near} far ${far} ${w}x${h} zoom ${zoom}`, gameFov: 90, width: w, height: h, zoom, near, far, fovFirst: false });
  }
  // setGameFov before the first resize (the aspect is still 1), and a zoom set before the resize.
  for (const fov of [60, 90, 140]) out.push({ name: `fov ${fov} set before resize`, gameFov: fov, width: 1280, height: 720, zoom: 2, near: null, far: null, fovFirst: true });
  return out;
}

/** The old lens: the real SceneManager driven as the renderer drives it. */
export function oldLens(c: LensCase): SceneManager {
  const sm = new SceneManager({ ...(c.near !== null ? { near: c.near } : {}), ...(c.far !== null ? { far: c.far } : {}) } as never);
  if (c.fovFirst) {
    sm.setGameFov(c.gameFov);
    if (c.zoom !== null) sm.setViewDistanceRatio(c.zoom);
    sm.resize(c.width, c.height);
  } else {
    sm.setGameFov(c.gameFov);
    sm.resize(c.width, c.height);
    if (c.zoom !== null) sm.setViewDistanceRatio(c.zoom);
  }
  return sm;
}

export interface LensGolden { fov: number; near: number; far: number; aspect: number; proj: string; inv: string }

/** The old projection, as the exact numbers the camera holds (the sign of zero kept in the digests). */
export function oldLensGolden(c: LensCase): LensGolden {
  const cam = oldLens(c).camera;
  return {
    fov: cam.fov, near: cam.near, far: cam.far, aspect: cam.aspect,
    proj: digestOf(cam.projectionMatrix.elements), inv: digestOf(cam.projectionMatrixInverse.elements),
  };
}

export interface PoseGolden { view: string; world: string; viewValues?: number[] }

/** The old view matrix: the camera posed and `updateMatrixWorld`, as the render loop does. */
export function oldPoseGolden(p: PoseCase, withValues: boolean): PoseGolden {
  const sm = new SceneManager();
  sm.camera.position.set(...p.position);
  sm.camera.quaternion.set(...p.quaternion);
  if (p.scale) sm.camera.scale.set(...p.scale);
  sm.camera.updateMatrixWorld(true);
  const g: PoseGolden = { view: digestOf(sm.camera.matrixWorldInverse.elements), world: digestOf(sm.camera.matrixWorld.elements) };
  if (withValues) g.viewValues = Array.from(sm.camera.matrixWorldInverse.elements);
  return g;
}

/** Readable projection values for a few lenses (the first of each family), so a mismatch shows numbers. */
export function oldLensValues(c: LensCase): number[] {
  return Array.from(oldLens(c).camera.projectionMatrix.elements);
}

export { canon };
