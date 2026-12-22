/**
 * Distance rule P6, allocation: `World.cull` with the detail decisions measured from the character allocates nothing per frame once settled: the banded level pick
 * (`selectDegradeLevelBandedIn`, doubles through a typed array), the second distance for the camera's sort key, and the billboard pass's own pick. In the first test the camera swings on its boom every frame
 * and the character steps back and forth across level thresholds, so the history writes and both band edges run. The billboard test holds the camera still and the character inside its levels: re-orienting a
 * billboard's pose row (the camera moved) allocates about 30 B a frame with or without the anchor (measured at the base of this change: 37 B unanchored, 28 B anchored), which this change does not touch.
 * The rest of `cull` is not allocation free on every V8 either (the same population with NO anchor, i.e. origin/acgl2's own path, read 9 to 11 B a frame on one machine and the anchored run 16 B on the gate's), so each
 * test measures the same scene and driver twice, without and with the anchor, and asserts the anchored pick ADDS under 5 B a frame over today's: what this change must not do is allocate. Measured with tests/_harness/allocProbe.ts (positive control through the
 * same machinery). Its own file on purpose: the probe shares V8's type feedback with whatever ran before it in the worker.
 */
import { describe, expect, it } from 'vitest';
import { addChain, addMesh, blockId, frame, matrix, rig } from './_harness/acgl2WorldRig.ts';
import { PIPE_MESH_OPAQUE, type FrameInput } from '../packages/acgl2/src/index.js';
import { PART_BUILDING } from '../packages/acgl2/src/world/PartFlags.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl, type AllocResult } from './_harness/allocProbe.ts';

const lod = (g: number, mode: number, min: number, ideal: number, max: number): never => ({ gfxObjId: g, degradeMode: mode, minDist: min, idealDist: ideal, maxDist: max }) as never;

/** Bytes per frame of `cull` over a ring of parts around the character, with the character's anchor in the frame or not. `swing`: the camera circles on its boom; the character steps +/- `reach` m (parts cross their bands). */
function measure(billboards: boolean, anchored: boolean, swing: boolean, reach: number): { res: AllocResult; levelsMoved: number; tested: number } {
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
  const f: FrameInput = { ...frame([CX, 3, CZ - 10]), degradeDistance: 0 } as FrameInput;
  if (anchored) { f.anchorChar = Float64Array.of(CX, 0, CZ); f.anchorBlock = Int32Array.of(0, 0); }
  const cam = f.cameraPos as Float64Array, ch = f.anchorChar;
  let n = 0;
  const once = (): void => {
    n++;
    if (swing) { const yaw = (n % 72) * 5 * (Math.PI / 180); cam[0] = CX - Math.sin(yaw) * 10; cam[2] = CZ - Math.cos(yaw) * 10; }
    if (ch !== undefined) ch[0] = CX + ((n % 40) - 20) * reach;
    r.w.cull(f);
  };
  const seen = rows.map(() => new Set<number>());
  for (let i = 0; i < 400; i++) { once(); rows.forEach((row, k) => { const l = r.w.bandLevelOf(row); if (l !== 255) seen[k].add(l); }); }
  r.fake.setQuiet(true);
  try {
    for (let i = 0; i < 30_000; i++) once();
    const res = allocPerFrame(once, { frames: 2000, warmup: 20_000 });
    return { res, levelsMoved: seen.filter((q) => q.size > 1).length, tested: r.w.stats.partsTested };
  } finally { r.fake.setQuiet(false); }
}

describe('the banded detail pick allocates nothing per frame at steady state', () => {
  it('camera swinging and the character stepping over the thresholds: the anchored pick adds under 5 B a frame over the camera rule (positive control: the probe sees one object per frame)', () => {
    const off = measure(false, false, true, 0.3);
    const on = measure(false, true, true, 0.3);
    expect(on.tested, 'the frame tests parts').toBeGreaterThan(20);
    expect(on.levelsMoved, 'control: the character\'s steps really cross level bands').toBeGreaterThan(10);
    expect(on.res.bytesPerFrame, `anchored: ${describeAlloc(on.res)}; camera rule: ${describeAlloc(off.res)}`).toBeLessThan(off.res.bytesPerFrame + 5);
    expect(on.res.bytesPerFrame, describeAlloc(on.res)).toBeLessThan(40); // and nowhere near a per-part allocation (90 parts x 16 B)
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME); // the probe sees allocation
  });

  it('with billboard parts, a still camera and a character inside its levels: the billboard pass\'s banded pick adds under 5 B a frame', () => {
    const off = measure(true, false, false, 0.0005);
    const on = measure(true, true, false, 0.0005); // +/- 1 cm: no level changes, no pose rewrites
    expect(on.tested).toBeGreaterThan(20);
    expect(on.res.bytesPerFrame, `anchored: ${describeAlloc(on.res)}; camera rule: ${describeAlloc(off.res)}`).toBeLessThan(off.res.bytesPerFrame + 5);
    expect(on.res.bytesPerFrame, describeAlloc(on.res)).toBeLessThan(40);
  });
});
