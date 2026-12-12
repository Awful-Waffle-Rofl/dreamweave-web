/**
 * The fixed input grid and line format for the @ac/world-geom billboardRotationInto extraction (C4.3), shared by
 * tools/wg-billboard-golden-gen.ts (which records the goldens from the ORIGINAL renderer billboardRotation) and
 * tests/verify-world-geom-billboard.ts (which checks the renderer path and the pure function against them).
 *
 * A case is (mode, part world rotation, part world position, viewer position). The rotation is a render-space (Y-up, three.js
 * axes) unit quaternion; the output is the render-space world rotation the part is drawn with. Modes 0 and 6 are not
 * degrade modes (the rotation comes back unchanged), 1 is Normal, 2 Billboard, 3-5 AroundX/Y/Z.
 *
 * A line is `mode|rot|x|y|z|w` with every component printed exactly (`-0` kept), so a comparison is an exact-string one.
 */
import { createHash } from 'node:crypto';

export interface Q { x: number; y: number; z: number; w: number }
export interface V3 { x: number; y: number; z: number }

export const MODES = [0, 1, 2, 3, 4, 5, 6] as const;

/** Unit quaternion about a (not normalised) axis, computed with fixed Math calls so every run builds the same bits. */
function axisAngle(ax: number, ay: number, az: number, deg: number): Q {
  const len = Math.sqrt(ax * ax + ay * ay + az * az);
  const h = (deg * Math.PI) / 360;
  const s = Math.sin(h) / len;
  return { x: ax * s, y: ay * s, z: az * s, w: Math.cos(h) };
}
function mulQ(a: Q, b: Q): Q {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y + a.y * b.w + a.z * b.x - a.x * b.z,
    z: a.w * b.z + a.z * b.w + a.x * b.y - a.y * b.x,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

/** The part world rotations: identity, yaw, pitch, roll, a compound, and a half turn about X. */
export const ROTATIONS: { name: string; q: Q }[] = [
  { name: 'identity', q: { x: 0, y: 0, z: 0, w: 1 } },
  { name: 'yaw37', q: axisAngle(0, 1, 0, 37) },
  { name: 'pitch20', q: axisAngle(1, 0, 0, 20) },
  { name: 'roll-65', q: axisAngle(0, 0, 1, -65) },
  { name: 'compound', q: mulQ(axisAngle(0, 1, 0, 130), mulQ(axisAngle(1, 0, 0, -35), axisAngle(0, 0, 1, 12))) },
  { name: 'flipX180', q: axisAngle(1, 0, 0, 180) },
];

export const PART_POS: V3 = { x: 10, y: 5, z: -3 };

export interface Viewer { name: string; pos: V3; /** a degenerate or boundary case: its lines are stored in full in the goldens */ edge: boolean }

/** The viewer grid: a ring of headings and heights at two radii, the six axis directions, straight above and below, at the part, and near it. */
export function viewers(): Viewer[] {
  const out: Viewer[] = [];
  const p = PART_POS;
  for (const r of [3, 40]) {
    for (let k = 0; k < 8; k++) {
      const a = (k * Math.PI) / 4 + 0.3;
      for (const dy of [-20, 0.7, 30]) {
        out.push({ name: `ring r${r} h${k} dy${dy}`, pos: { x: p.x + r * Math.cos(a), y: p.y + dy, z: p.z + r * Math.sin(a) }, edge: false });
      }
    }
  }
  for (const [n, dx, dy, dz] of [['+x', 5, 0, 0], ['-x', -5, 0, 0], ['+y', 0, 5, 0], ['-y', 0, -5, 0], ['+z', 0, 0, 5], ['-z', 0, 0, -5]] as const) {
    out.push({ name: `axis ${n}`, pos: { x: p.x + dx, y: p.y + dy, z: p.z + dz }, edge: true });
  }
  out.push({ name: 'straight above 1', pos: { x: p.x, y: p.y + 1, z: p.z }, edge: true });
  out.push({ name: 'straight above 100', pos: { x: p.x, y: p.y + 100, z: p.z }, edge: true });
  out.push({ name: 'straight below 1', pos: { x: p.x, y: p.y - 1, z: p.z }, edge: true });
  out.push({ name: 'straight below 100', pos: { x: p.x, y: p.y - 100, z: p.z }, edge: true });
  out.push({ name: 'nearly above', pos: { x: p.x + 1e-5, y: p.y + 50, z: p.z - 1e-5 }, edge: true });
  out.push({ name: 'at the part', pos: { x: p.x, y: p.y, z: p.z }, edge: true });
  out.push({ name: 'within 1e-7', pos: { x: p.x + 1e-7, y: p.y, z: p.z }, edge: true });
  out.push({ name: 'just inside 1e-6', pos: { x: p.x + 9.9e-7, y: p.y, z: p.z }, edge: true });
  out.push({ name: 'just outside 1e-6', pos: { x: p.x + 1.1e-6, y: p.y, z: p.z }, edge: true });
  return out;
}

export function fmtNum(v: number): string { return Object.is(v, -0) ? '-0' : String(v); }
export function line(mode: number, rot: string, q: Q): string {
  return [mode, rot, fmtNum(q.x), fmtNum(q.y), fmtNum(q.z), fmtNum(q.w)].join('|');
}

export interface Block { key: string; mode: number; rot: string; lines: string[]; edgeLines: Record<string, string> }
export type Fn = (mode: number, rotation: Q, worldPosition: V3, viewerPosition: V3) => Q;

/** Every (mode, rotation) block, evaluated through `fn`. */
export function blocks(fn: Fn): Block[] {
  const vs = viewers();
  const out: Block[] = [];
  for (const mode of MODES) {
    for (const r of ROTATIONS) {
      const lines: string[] = [];
      const edgeLines: Record<string, string> = {};
      for (const v of vs) {
        const l = line(mode, r.name, fn(mode, r.q, PART_POS, v.pos));
        lines.push(l);
        if (v.edge) edgeLines[v.name] = l;
      }
      out.push({ key: `mode${mode}/${r.name}`, mode, rot: r.name, lines, edgeLines });
    }
  }
  return out;
}

export function digest(lines: string[]): string { return createHash('sha256').update(lines.join('\n')).digest('hex'); }
