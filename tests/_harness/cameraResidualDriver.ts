/**
 * The scripted input sequences behind the camera-residual goldens (tests/verify-camera-residual-golden.ts).
 *
 * Three-free: every vector the code under test needs is made by the caller's `vec` factory, and the controller's pose object by the caller's `makeController`. The goldens in
 * tests/_harness/cameraResidualGolden.ts were recorded by running THESE functions at the base sha (origin/acgl2 149b270d), where the rig, the boom helpers and the
 * controller were three-typed (`vec` = a three Vector3, the controller built over a three PerspectiveCamera); the test runs them against the three-free code and compares every number exactly.
 */
import type { CameraController } from '../../packages/renderer/src/scene/CameraController.js';
import { RetailCameraRig } from '../../packages/renderer/src/scene/RetailCameraRig.js';
import { dungeonViewerDistance, surfaceViewerDistance } from '../../packages/renderer/src/scene/ViewerBoom.js';

export interface XYZ { x: number; y: number; z: number }
export type VecFactory = (x: number, y: number, z: number) => XYZ;

/** mulberry32: a seeded stream, so the old and new runs see the same inputs. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const xyz = (v: XYZ): number[] => [v.x, v.y, v.z];
const quatOf = (q: { x: number; y: number; z: number; w: number }): number[] => [q.x, q.y, q.z, q.w];
const lenOf = (v: XYZ): number => Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);

/** One rig step's observable outputs: the target and sought frames, the forward, the boom sweep, its clipped length and the committed eye. */
export interface RigStep {
  targetPosition: number[];
  targetQuaternion: number[];
  soughtPosition: number[];
  soughtQuaternion: number[];
  frameForward: number[];
  sweep: number[];
  sweepLength: number;
  boomLength: number;
  eye: number[];
  flags: boolean[];
}

/** 240 rig updates over a scripted walk: orbit, zoom, head, look-down, tracked target, slope alignment, a teleport snap and a reset, the boom clipped to a different fraction every frame. */
export function runRigSequence(vec: VecFactory): RigStep[] {
  const r = rng(0xc13a);
  const rig = new RetailCameraRig();
  const pivot = vec(0, 0, 0), sweepOut = vec(0, 0, 0), eye = vec(0, 0, 0), track = vec(0, 0, 0);
  const steps: RigStep[] = [];
  let px = 120.5, py = 40.25, pz = -310.75;
  const scales = [1, 1, 0.5, 0.25, 1, 0.8];
  for (let i = 0; i < 240; i++) {
    if (i === 90) rig.snapTo(vec(px + 3, py, pz - 2) as never, 1.1);
    if (i === 170) rig.reset();
    const heading = i * 0.031 + Math.sin(i * 0.07);
    px += Math.sin(heading) * 0.11 * (1 + r()); pz += Math.cos(heading) * 0.11 * (1 + r()); py += (r() - 0.5) * 0.06;
    pivot.x = px; pivot.y = py + 1.5; pivot.z = pz;
    track.x = px + 6 * Math.cos(i * 0.1); track.y = py + 0.75; track.z = pz + 6 * Math.sin(i * 0.1);
    const inHead = i % 53 > 44;
    const lookingDown = i % 71 > 66;
    const tracking = i % 37 > 28;
    const grounded = i % 29 < 22;
    const nx = (r() - 0.5) * 0.4, nz = (r() - 0.5) * 0.4;
    rig.update({
      pivot: pivot as never,
      facing: heading,
      orbit: Math.sin(i * 0.05) * 1.3,
      back: 2.75 * (0.4 + 2.6 * Math.abs(Math.sin(i * 0.013))),
      up: 0.825 * (0.5 + Math.abs(Math.cos(i * 0.021))) + (i % 17) * 0.05,
      inHead,
      inHeadAhead: 0.2,
      lookPitch: inHead ? Math.sin(i * 0.09) * 0.6 : 0,
      align: i % 61 < 52,
      velocity: { x: Math.sin(heading) * 4 * r(), y: (r() - 0.5) * 3, z: Math.cos(heading) * 4 * r() },
      contactNormal: grounded ? { x: nx, y: Math.sqrt(1 - nx * nx - nz * nz), z: nz } : null,
      tStiffness: 0.2857 + 0.7143 * r(),
      rStiffness: 0.2857 + 0.7143 * r(),
      dt: 1 / 60 + (r() - 0.5) * 0.004,
      lookingDown,
      trackTarget: tracking ? (track as never) : null,
    });
    const sweep = rig.sweepFrom(pivot as never, sweepOut as never) as unknown as XYZ;
    const sweepLength = lenOf(sweep);
    const s = scales[i % scales.length]!;
    eye.x = pivot.x + sweep.x * s; eye.y = pivot.y + sweep.y * s; eye.z = pivot.z + sweep.z * s;
    rig.commit(eye as never);
    steps.push({
      targetPosition: xyz(rig.targetPosition), targetQuaternion: quatOf(rig.targetQuaternion),
      soughtPosition: xyz(rig.soughtPosition), soughtQuaternion: quatOf(rig.soughtQuaternion),
      frameForward: xyz(rig.frameForward), sweep: xyz(sweep), sweepLength, boomLength: sweepLength * s, eye: xyz(eye),
      flags: [rig.target.align, rig.target.lookInDirection, rig.target.lookAtPivot, rig.target.lookAtObject],
    });
  }
  return steps;
}

/** The boom helpers over a scripted pivot / direction walk, against a deterministic fake collision. */
export function runBoomSequence(vec: VecFactory): number[] {
  const r = rng(0xb00);
  const collision = {
    getCameraDistance: (p: XYZ, bx: number, bz: number, max: number, by: number, _a: number, min: number): number =>
      Math.max(min, Math.min(max, 1.5 + Math.abs(Math.sin(p.x * 0.37 + bx) * 4) + Math.abs(by) * 0.5 + (bz > 0 ? 0.25 : 0))),
    viewerSphereContact: (p: XYZ, dx: number, dy: number, dz: number, ray: number): number | null =>
      (dx + dy + dz + p.y) % 3 > 1.2 ? null : ray * 0.9 - Math.abs(p.z) * 1e-3,
  };
  const out: number[] = [];
  const pivot = vec(0, 0, 0);
  for (let i = 0; i < 60; i++) {
    pivot.x = 100 + i * 0.7; pivot.y = 30 + r(); pivot.z = -200 + i * 0.3;
    const bx = (r() - 0.5) * 6, by = r() * 2, bz = (r() - 0.5) * 6;
    out.push(dungeonViewerDistance(collision as never, pivot as never, bx, by, bz, Math.sqrt(bx * bx + by * by + bz * bz)));
  }
  return out;
}

/** surfaceViewerDistance over a scripted walk: outdoor and indoor player cells, a boom that starts indoors and reaches land at a varying step, terrain and sphere clips. */
export function runSurfaceBoomSequence(vec: VecFactory): number[] {
  const r = rng(0x5fb);
  const world = {
    collision: {
      getCameraDistance: (p: XYZ, bx: number, bz: number, max: number, by: number, landFrom: number, min: number): number =>
        Math.max(min, Math.min(max, 2 + Math.abs(Math.sin(p.x * 0.21 + bx) * 3) + Math.abs(by) * 0.4 - landFrom * 0.05)),
      findCellContaining: (x: number, y: number, z: number, preferred?: number): number => ((Math.floor(x + y + z) & 3) === 0 ? 0 : (preferred ?? 0x01010105)),
      viewerReachesLand: (x: number, y: number, z: number, radius: number): boolean => (x * 0.7 + z * 0.3 + y + radius) % 5 > 2.4,
      viewerReachesLandFrom: (): boolean => false,
      viewerSphereContact: (p: XYZ, dx: number, dy: number, dz: number, ray: number, surface?: { landFrom: number }): number =>
        (dx + dy + dz + p.y + (surface?.landFrom ?? 0)) % 3 > 1.1 ? ray : ray * 0.85 - Math.abs(p.z) * 1e-3,
    },
    terrain: {
      getCameraDistance: (x: number, y: number, z: number, bx: number, bz: number, max: number, by: number, viewer?: { landFrom: number; beganIndoors: boolean }): number =>
        Math.min(max, 3 + Math.abs(Math.cos(x * 0.13 + bz) * 5) + Math.abs(by) + (viewer ? viewer.landFrom * 0.1 : 0) + z * 0),
    },
    seenOutside: (cell: number): boolean => (cell & 1) === 1,
  };
  const cells = [0xa9b40001, 0xa9b40105, 0xa9b40106, 0xa9b4002f, 0x01010104];
  const out: number[] = [];
  const pivot = vec(0, 0, 0);
  for (let i = 0; i < 80; i++) {
    pivot.x = 90 + i * 0.9; pivot.y = 28 + r() * 2; pivot.z = -150 + i * 0.4;
    const bx = (r() - 0.5) * 7, by = r() * 2.5, bz = (r() - 0.5) * 7;
    out.push(surfaceViewerDistance(world as never, cells[i % cells.length]!, pivot as never, bx, by, bz, 1 + r() * 9));
  }
  return out;
}

export interface ControllerStep {
  position: number[];
  rotation: number[];
  yaw: number;
  playerYaw: number;
  pitch: number;
  distance: number;
  boom: number[];
}

/**
 * The CameraController over a scripted session on a fake clock: walking and strafing keys, mouse-look, zoom, the head, look-down, held rotate, a teleport (setPosition), 330 frames at
 * varying dt. `makeController` builds it (base: over a three PerspectiveCamera; now: over its own pose).
 */
export function runControllerSequence(makeController: () => CameraController): ControllerStep[] {
  const r = rng(0xcc);
  const cc = makeController();
  let now = 100;
  cc.clock = () => now;
  for (let i = 0; i < 20; i++) cc.frameRate.push(1 / 60);
  cc.setPosition(100.25, 50.5, -200.75);
  const out: ControllerStep[] = [];
  const script: Record<number, () => void> = {
    5: () => cc.simulateKeyDown('KeyW'),
    30: () => cc.simulateKeyDown('KeyD'),
    50: () => cc.zoomBy(3),
    60: () => cc.simulateKeyUp('KeyD'),
    70: () => cc.simulateKeyDown('KeyA'),
    90: () => cc.simulateKeyUp('KeyA'),
    100: () => cc.setMouseLook(true),
    130: () => cc.setMouseLook(false),
    140: () => cc.zoomBy(-2),
    150: () => cc.toggleLookDown(),
    170: () => cc.toggleLookDown(),
    180: () => cc.enterHead(),
    200: () => cc.setPosition(310.5, 61.25, 12.75),
    210: () => cc.simulateKeyUp('KeyW'),
    220: () => cc.simulateKeyDown('KeyS'),
    250: () => cc.simulateKeyUp('KeyS'),
    260: () => cc.startRotate('left'),
    280: () => cc.stopRotate(),
    283: () => cc.resetZoom(), // out of the head view: the orbit clamp (updateViewPitch) runs only in third person
    284: () => cc.setMouseLook(true),
    328: () => cc.setMouseLook(false),
  };
  for (let i = 0; i < 330; i++) {
    script[i]?.();
    if (i >= 100 && i < 130) cc.simulateMouseMove((r() - 0.5) * 40, (r() - 0.5) * 30);
    // Pitch clamp: drags past the limit at both ends (the pitch stops at the upper elevation limit, then at the lower one).
    if (i >= 285 && i < 290) cc.simulateMouseMove(0, 600);
    if (i >= 290 && i < 300) cc.simulateMouseMove(0, -1500); // up to the upper elevation limit and held there
    if (i === 300) cc.simulateMouseMove(1, 0); // a non-zero call with y = 0 resets the vertical extent (the dead band starts over)
    if (i >= 301 && i < 326) cc.simulateMouseMove(0, 1500); // then back down through the whole range to the lower limit (the ground-distance floor) and held there
    const dt = 1 / 60 + (r() - 0.5) * 0.006;
    now += dt;
    cc.frameRate.push(dt);
    cc.tickHeldActions();
    cc.update(dt);
    const b = cc.thirdPersonBoom();
    out.push({
      position: xyz(cc.camera.position), rotation: [cc.camera.rotation.x, cc.camera.rotation.y, cc.camera.rotation.z],
      yaw: cc.yaw, playerYaw: cc.playerYaw, pitch: cc.viewPitch, distance: cc.cameraDistance, boom: [b.back, b.up],
    });
  }
  return out;
}
