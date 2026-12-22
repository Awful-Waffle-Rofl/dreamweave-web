/**
 * Distance rule P6, allocation: `World.cull` with the detail decisions measured from the character allocates nothing per frame once settled: the banded level pick
 * (`selectDegradeLevelBandedIn`, doubles through a typed array), the second distance for the camera's sort key, and the billboard pass's own pick. In the first test the camera swings on its boom every frame
 * and the character steps back and forth across level thresholds, so the history writes and both band edges run. The billboard test holds the camera still and the character inside its levels: re-orienting a
 * billboard's pose row (the camera moved) allocates about 30 B a frame with or without the anchor (measured at the base of this change: 37 B unanchored, 28 B anchored), which this change does not touch. Measured with tests/_harness/allocProbe.ts (positive control through the
 * same machinery). Its own file on purpose: the probe shares V8's type feedback with whatever ran before it in the worker.
 */
import { describe, expect, it } from 'vitest';
import { addChain, addMesh, blockId, frame, matrix, rig } from './_harness/acgl2WorldRig.ts';
import { PIPE_MESH_OPAQUE, type FrameInput } from '../packages/acgl2/src/index.js';
import { PART_BUILDING } from '../packages/acgl2/src/world/PartFlags.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const lod = (g: number, mode: number, min: number, ideal: number, max: number): never => ({ gfxObjId: g, degradeMode: mode, minDist: min, idealDist: ideal, maxDist: max }) as never;

describe('the banded detail pick allocates nothing per frame at steady state', () => {
  function scene(billboards: boolean): { r: ReturnType<typeof rig>; rows: number[]; f: FrameInput; cam: Float64Array; ch: Float64Array; CX: number; CZ: number } {
    const r = rig();
    const slot = r.w.addBlock(blockId(0, 0));
    const m0 = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5 });
    const m1 = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5 });
    const plain = addChain(r, [m0, m1, -1], [lod(1, 1, 0, 6, 6), lod(2, 1, 6, 12, 12), lod(3, 1, 12, 1e9, 1e9)]);
    const bill = addChain(r, [m0, m1, -1], [lod(1, 1, 0, 6, 6), lod(2, 5, 6, 12, 12), lod(3, 1, 12, 1e9, 1e9)]);
    const CX = 96, CZ = 96;
    const rows: number[] = [];
    for (let k = 0; k < 90; k++) {
      const a = k * 0.7, d = 2 + (k % 15);
      const x = CX + Math.cos(a) * d, z = CZ + Math.sin(a) * d;
      rows.push(r.w.addPart(slot, billboards && k % 5 === 0 ? bill : plain, matrix(x, 0, z), x, 0, z, k % 7 === 0 ? PART_BUILDING : 0));
    }
    if (billboards) expect(r.w.isBillboardPart(rows[0])).toBe(true);
    const f = { ...frame([CX, 3, CZ - 10]), degradeDistance: 0, anchorChar: Float64Array.of(CX, 0, CZ), anchorBlock: Int32Array.of(0, 0) };
    return { r, rows, f, cam: f.cameraPos as Float64Array, ch: f.anchorChar!, CX, CZ };
  }

  it('cull with anchorChar set, the camera swinging and the character stepping over the thresholds stays flat in the young generation (positive control: one object per frame is seen)', () => {
    const { r, rows, f, cam, ch, CX, CZ } = scene(false);
    let n = 0;
    const once = (): void => {
      n++;
      const yaw = (n % 72) * 5 * (Math.PI / 180);
      cam[0] = CX - Math.sin(yaw) * 10; cam[2] = CZ - Math.cos(yaw) * 10;
      ch[0] = CX + ((n % 40) - 20) * 0.3; // the character steps back and forth over +/- 6 m: parts cross their bands both ways
      r.w.cull(f);
    };
    const seen = rows.map(() => new Set<number>());
    for (let i = 0; i < 400; i++) { once(); rows.forEach((row, k) => { const l = r.w.bandLevelOf(row); if (l !== 255) seen[k].add(l); }); }
    expect(seen.filter((s) => s.size > 1).length, 'control: the character\'s steps really cross level bands').toBeGreaterThan(10);
    r.fake.setQuiet(true);
    try {
      for (let i = 0; i < 30_000; i++) once();
      const steady = allocPerFrame(once, { frames: 2000, warmup: 20_000 });
      expect(r.w.stats.partsTested, 'the frame tests parts').toBeGreaterThan(20);
      expect(steady.bytesPerFrame, describeAlloc(steady)).toBeGreaterThan(-1);
      expect(steady.bytesPerFrame, describeAlloc(steady)).toBeLessThan(5); // one 16-byte allocation per frame would read 16
      const ctl = positiveControl();
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME); // the probe sees allocation
    } finally { r.fake.setQuiet(false); }
  });

  it('with billboard parts in the population, a still camera and a character that stays inside its levels: the billboard pass\'s banded pick allocates nothing either', () => {
    const { r, f, ch, CX } = scene(true);
    let n = 0;
    const once = (): void => {
      n++;
      ch[0] = CX + ((n % 40) - 20) * 0.0005; // +/- 1 cm: no level changes, no pose rewrites; the camera stands still
      r.w.cull(f);
    };
    for (let i = 0; i < 400; i++) once();
    r.fake.setQuiet(true);
    try {
      for (let i = 0; i < 30_000; i++) once();
      const steady = allocPerFrame(once, { frames: 2000, warmup: 20_000 });
      expect(r.w.stats.partsTested, 'the frame tests parts').toBeGreaterThan(20);
      expect(steady.bytesPerFrame, describeAlloc(steady)).toBeGreaterThan(-1);
      expect(steady.bytesPerFrame, describeAlloc(steady)).toBeLessThan(5);
      const ctl = positiveControl();
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally { r.fake.setQuiet(false); }
  });
});
