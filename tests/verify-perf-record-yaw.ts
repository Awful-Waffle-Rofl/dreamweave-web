/**
 * YAW_OF_QUAT_JS (tools/lib/server-object-records.ts): the heading probe-decomp-movement reads from a record's quaternion. An asin of one matrix term folded every heading past 90 degrees
 * (120 read as 60, 180 as 0); the full-range form round-trips. Run as page source in node:vm, no three.
 */
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { YAW_OF_QUAT_JS } from '../tools/lib/server-object-records.ts';

const yawOf = vm.runInNewContext(YAW_OF_QUAT_JS, { Math }) as (q: number[]) => number;
const yQuat = (deg: number): number[] => { const h = (deg * Math.PI) / 360; return [0, Math.sin(h), 0, Math.cos(h)]; };
const wrap = (r: number): number => { let d = r; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; };

describe('yaw of a record quaternion', () => {
  it('round-trips headings across the whole circle, including the turns past 90 degrees an asin folded', () => {
    for (const deg of [0, 45, 90, 120, 150, 179, -45, -90, -120, -170]) expect(wrap(yawOf(yQuat(deg)) - (deg * Math.PI) / 180), `${deg} deg`).toBeCloseTo(0, 9);
  });
  it('the folded form this replaces fails the same cases (the control)', () => {
    const folded = (q: number[]): number => Math.asin(Math.max(-1, Math.min(1, 2 * (q[0] * q[2] + q[3] * q[1]))));
    expect(Math.abs(folded(yQuat(120)) - (120 * Math.PI) / 180)).toBeGreaterThan(1);
    expect(Math.abs(wrap(yawOf(yQuat(120)) - (120 * Math.PI) / 180))).toBeLessThan(1e-9);
  });
});
