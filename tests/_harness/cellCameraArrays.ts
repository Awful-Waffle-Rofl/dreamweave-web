/**
 * The camera arrays a cell-feed frame carries (records/cellVisibility.ts CellCamera), built with plain math: the view matrix of a camera at (x, y, z) in three world coordinates with
 * three's YXZ rotation (yaw about Y, pitch about X), its AC mirror in row 0, a plain 60 degree perspective at 1.5:1, and the eye. No three import (tests/verify-three-import-ratchet).
 */
import type { CellCamera } from '@ac/world-geom/records/cellVisibility.js';

export interface CameraPose { x: number; y: number; z: number; yaw: number; pitch: number }

type M4 = number[];
function mul(a: M4, b: M4): M4 {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
const rotX = (t: number): M4 => [1, 0, 0, 0, 0, Math.cos(t), Math.sin(t), 0, 0, -Math.sin(t), Math.cos(t), 0, 0, 0, 0, 1];
const rotY = (t: number): M4 => [Math.cos(t), 0, -Math.sin(t), 0, 0, 1, 0, 0, Math.sin(t), 0, Math.cos(t), 0, 0, 0, 0, 1];
const trans = (x: number, y: number, z: number): M4 => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];

export function cameraArraysAt(p: CameraPose): CellCamera {
  const view = mul(mul(rotX(-p.pitch), rotY(-p.yaw)), trans(-p.x, -p.y, -p.z));
  for (let c = 0; c < 4; c++) view[c * 4] = -view[c * 4];
  const f = 1 / Math.tan(Math.PI / 6), near = 0.1, far = 1000, aspect = 1.5;
  const proj = new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return { view: new Float64Array(view), proj, cameraPos: new Float64Array([p.x, p.y, p.z]) };
}
