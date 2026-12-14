/**
 * The landscape backdrop test of the indoor view on the camera arrays (records/cellVisibility.ts backdropVisible, outsideViewVisible, nearPlaneInsideCell; C2-sf).
 * The feed's `landscape` source used to run scene/IndoorView.ts backdropVisible on three's camera and the IndoorViewContext; it now runs on the arrays and the
 * IndoorViewRecord. GOLDEN holds what the OLD functions answered for the same 48 poses in the same room (captured from origin/acgl2 at 50f1adef with a mirrored three
 * camera), as one character per pose ('1' / '0'), for the outside-portal test, the near-plane test and the combined answer.
 */
import { describe, expect, it } from 'vitest';
import { IndoorViewRecord, backdropVisible, nearPlaneInsideCell, outsideViewVisible } from '@ac/world-geom/records/cellVisibility.js';
import { leastGrowth } from './_harness/heapGrowth.js';
import { cameraArraysAt, type CameraPose } from './_harness/cellCameraArrays.js';
import { recordOfCamera } from './_harness/cameraRecordOf.js';

/** The room, in three world coordinates: X in [-5, 5], Y in [-1, 3], Z in [-8, 0]; one outside portal in its far wall (Z = -8, X in [-1, 1], Y in [0, 2]). */
const CELL = 0x5a400101;
const cellAt = (acX: number, acY: number, acZ: number): number => (acX >= -5 && acX <= 5 && acZ >= -1 && acZ <= 3 && acY >= -8 && acY <= 0 ? CELL : 0);
const PORTALS = [[{ x: -1, y: 0, z: -8 }, { x: 1, y: 0, z: -8 }, { x: 1, y: 2, z: -8 }, { x: -1, y: 2, z: -8 }]];

const POSES: CameraPose[] = [];
for (const [x, y, z] of [[0, 1, -3], [0, 1, -7.95], [4.9, 1, -3]]) {
  for (const pitch of [0, 0.4]) {
    for (let k = 0; k < 8; k++) POSES.push({ x, y, z, yaw: (k * Math.PI) / 4, pitch });
  }
}

const bits = (f: (p: CameraPose) => boolean): string => POSES.map((p) => (f(p) ? '1' : '0')).join('');

const GOLDEN = {
  outside: '110000011100000111111111111111111110000011100000',
  near: '111111111111111100011100000111000111000001110000',
  combined: '110000011100000111111111111111111110111111101111',
};

describe('backdrop record: the landscape test on the camera arrays equals the old three-camera test', () => {
  const rec = (): IndoorViewRecord => { const r = new IndoorViewRecord(); r.set(0x5a40, new Set([0x101]), 0x101, null, PORTALS, cellAt); return r; };
  it('an outside portal in view: the same answer for every pose', () => {
    expect(bits((p) => outsideViewVisible(PORTALS, cameraArraysAt(p)))).toBe(GOLDEN.outside);
  });
  it('the near plane inside the eye cell: the same answer for every pose', () => {
    expect(bits((p) => nearPlaneInsideCell(cameraArraysAt(p), cellAt))).toBe(GOLDEN.near);
  });
  it('the combined test, through the record', () => {
    const r = rec();
    expect(bits((p) => backdropVisible(r, cameraArraysAt(p)))).toBe(GOLDEN.combined);
  });
  // The two behaviours the deleted three tests (verify-bug-indoor-backdrop-doors-and-cost, verify-perf-indoor-two-pass-cost) named, ported with the old assertions' values (C3-z).
  const doorway = (z: number) => [{ x: -1, y: -1, z }, { x: 1, y: -1, z }, { x: 1, y: 2, z }, { x: -1, y: 2, z }];
  it('a viewer standing in the doorway (the polygon across the near plane) still sees outside', () => {
    const cam = cameraArraysAt({ x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }); // looking down -Z
    expect(outsideViewVisible([doorway(0)], cam)).toBe(true);
    expect(outsideViewVisible([doorway(-0.05)], cam)).toBe(true);
    expect(outsideViewVisible([doorway(4)], cam)).toBe(false); // behind the camera
    expect(outsideViewVisible([], cam)).toBe(false);
    // Off to the side, beyond the field of view.
    expect(outsideViewVisible([doorway(-4).map((v) => ({ x: v.x + 20, y: v.y, z: v.z }))], cam)).toBe(false);
  });
  it('in doubt it draws: a wall 0.15 m to the side cuts the near plane, so the backdrop draws with no portal in view', () => {
    // The game camera: 90 degree FOV on a 2:1 window, znear 0.1 (near rectangle +-0.2 m wide), as a camera record's arrays.
    const cam = recordOfCamera({ position: { x: 0, y: 0, z: 0 }, quaternion: { x: 0, y: 0, z: 0, w: 1 }, fov: 90, aspect: 2, near: 0.1, far: 4000 }).cellCamera;
    const room = (wallX: number): IndoorViewRecord => { const r = new IndoorViewRecord(); r.set(0x7d64, new Set([0x105]), 0x105, null, [doorway(4)], (x) => (x < wallX ? 0x7d640105 : 0)); return r; };
    expect(nearPlaneInsideCell(cam, room(0.15).cellAt)).toBe(false);
    expect(nearPlaneInsideCell(cam, room(1).cellAt)).toBe(true);
    expect(backdropVisible(room(0.15), cam)).toBe(true);
    expect(backdropVisible(room(1), cam)).toBe(false);
    // An eye in no cell at all: draw.
    const none = new IndoorViewRecord(); none.set(0x7d64, new Set([0x105]), 0x105, null, [doorway(4)], () => 0);
    expect(backdropVisible(none, cam)).toBe(true);
  });
  it('no portal data (null) always draws the landscape; the answer varies across the poses otherwise', () => {
    const r = rec();
    r.outsidePortals = null;
    expect(bits((p) => backdropVisible(r, cameraArraysAt(p)))).toBe('1'.repeat(POSES.length));
    expect(new Set(GOLDEN.outside).size).toBe(2);
    expect(new Set(GOLDEN.near).size).toBe(2);
  });

  // nearPlaneInsideCell is left out: it hands doubles to the cellAt callback, which boxes them (about 330 B a call measured on an opaque callback), so its figure is the callback's, not the function's.
  it('outsideViewVisible (the frustum half of backdropVisible) allocates nothing per call: the planes and the raw rows are module-level buffers; a probe control reads high', () => {
    const cams = POSES.map((p) => cameraArraysAt(p));
    let k = 0, sink = 0;
    const step = (): void => { if (outsideViewVisible(PORTALS, cams[k++ % cams.length])) sink++; };
    const control = (): void => { const a = new Array<number>(16).fill(k++); sink += a.length; };
    expect(leastGrowth(control, 20000)).toBeGreaterThan(100000);
    expect(leastGrowth(step, 20000)).toBeLessThan(16384);
    expect(sink).toBeGreaterThan(0);
  });
});
