/**
 * The step schedule, line format and renderer-path driver for the @ac/world-geom StaticDefaultAnimation extraction (C4.4), shared by
 * tools/wg-staticanim-golden-gen.ts (which records the goldens from the ORIGINAL StaticAnimationDriver) and
 * tests/verify-world-geom-static-anim.ts (which checks the renderer path and the pure stepper against them).
 *
 * A run is one Animation looped as a Setup's DefaultAnimation (30 fps, frames 0..-1) over the STEP schedule. Its lines are:
 *   `t<i>|dt|hooks|part|px|py|pz|qx|qy|qz|qw` - one per part per step, after the step: the part's render-space position and
 * quaternion (AC (x,y,z) -> (x,z,y); AC orientation (x,y,z,w) -> (-x,-z,-y,w), what applyPartTransforms writes), every number
 * printed exactly (`-0` kept); `hooks` is the hook types fired during the step (`type:direction`, comma separated, `-` for none).
 * Step 0 is the pose at attach (frame 0, before any update).
 */
import { createHash } from 'node:crypto';
import * as THREE from 'three';
import type { Animation } from '@ac/dat-parser/file-types/Animation.js';
import type { AnimationHook } from '@ac/dat-parser/file-types/AnimationHook.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';

/** Quanta in seconds: 60 Hz, a coarse 20 Hz, a slow few, a step at HUGE_QUANTUM (2 s, runs), over it (2.5 s and 3 s, reset only). */
export const STEPS: number[] = [
  ...Array(6).fill(1 / 60), 0.05, 0.1, 0.5, 1.0, 1.9, 2, 2.5, 0.033, 0.033, 3, 0.2, 0.2, 0, -1, 0.016,
  ...Array(20).fill(0.25), ...Array(30).fill(1 / 30),
];

export function fmtNum(v: number): string { return Object.is(v, -0) ? '-0' : String(v); }

/** The render-space pose of one AC part frame, as the renderer writes it onto a part object. */
export function renderPose(f: Frame): [number, number, number, number, number, number, number] {
  return [f.origin.x, f.origin.z, f.origin.y, -f.orientation.x, -f.orientation.z, -f.orientation.y, f.orientation.w];
}

export function stepLines(step: number, dt: number, hooks: string[], poses: ReturnType<typeof renderPose>[]): string[] {
  return poses.map((p, i) => [`t${step}`, fmtNum(dt), hooks.length ? hooks.join(',') : '-', i, ...p.map(fmtNum)].join('|'));
}

export const hookName = (h: AnimationHook): string => `${h.hookType}:${h.direction}`;

export function digestLines(lines: string[]): string { return createHash('sha256').update(lines.join('\n')).digest('hex'); }

/** A readable summary: step count, part count, the first and last pose lines. */
export function summaryOf(lines: string[], partCount: number): string {
  return `${lines.length / Math.max(partCount, 1)} steps x ${partCount} parts; first ${lines[0]}; last ${lines[lines.length - 1]}`;
}

/** A hand-built animation: `parts` parts, `n` frames, part 0 rises 1 m per frame and turns, hooks on frame 1 and the last. Always runs in CI. */
export function syntheticAnim(parts: number, n: number): Animation {
  const partFrames = Array.from({ length: n }, (_, f) => ({
    frames: Array.from({ length: parts }, (_, p) => {
      const a = (f + 1) * (p + 1) * 0.37;
      return { origin: { x: p * 2, y: f * 0.25, z: f }, orientation: { w: Math.cos(a / 2), x: 0.3 * Math.sin(a / 2), y: 0, z: Math.sqrt(1 - 0.09) * Math.sin(a / 2) } };
    }),
    hooks: f === 1 || f === n - 1 ? [{ hookType: 22, direction: 0 } as unknown as AnimationHook, { hookType: 1, direction: 1 } as unknown as AnimationHook] : [],
  }));
  return { id: 0x03000001, flags: 0, numParts: parts, numFrames: n, posFrames: [], partFrames } as unknown as Animation;
}

/** The ORIGINAL path: a tagged static (a Group of part_N objects) under StaticAnimationDriver, read off the part objects after each step. */
export interface DriverLike {
  attach(root: THREE.Object3D): void;
  update(dt: number): void;
}
export function linesViaDriver(makeDriver: (loadAnimation: () => Animation, onHook: (h: AnimationHook) => void) => DriverLike, tag: (o: THREE.Object3D) => void, anim: Animation, partCount: number): string[] {
  let fired: string[] = [];
  const driver = makeDriver(() => anim, (h) => { fired.push(hookName(h)); });
  const root = new THREE.Group();
  const parts: THREE.Object3D[] = [];
  for (let i = 0; i < partCount; i++) { const p = new THREE.Object3D(); p.name = `part_${i}`; root.add(p); parts.push(p); }
  tag(root);
  const read = (): ReturnType<typeof renderPose>[] => parts.map((p) => [p.position.x, p.position.y, p.position.z, p.quaternion.x, p.quaternion.y, p.quaternion.z, p.quaternion.w]);
  const lines: string[] = [];
  driver.attach(root);
  lines.push(...stepLines(0, 0, fired, read()));
  fired = [];
  STEPS.forEach((dt, i) => {
    driver.update(dt);
    lines.push(...stepLines(i + 1, dt, fired, read()));
    fired = [];
  });
  return lines;
}
