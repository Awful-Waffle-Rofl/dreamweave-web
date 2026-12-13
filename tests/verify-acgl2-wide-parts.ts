/**
 * acgl2 M6 wide parts (`DynamicParts.widePartsOn`, host knob `?acgl2feedfx`): a dynamic part whose sphere is larger than MAX_DYNAMIC_RADIUS (a Sky Rift decor disc at
 * ObjScale 10000, about 7 km across) is filed in no cell list, listed on the world's wide list, and drawn once from the loaded land cell nearest the viewer that its footprint
 * touches. Off (the layer default), it is refused as before. No dats: hand-built models.
 */
import { describe, expect, it } from 'vitest';
import { MAX_DYNAMIC_RADIUS, PIPE_MESH_ALPHA, REC_INTS } from '../packages/acgl2/src/index.js';
import { MAX_WIDE_RADIUS } from '../packages/acgl2/src/world/DynamicParts.js';
import { objectKnobsFromSearch } from '../packages/renderer/src/dreamweave/acgl2/switch.js';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';

const BIG = 7000;

/** A rig with blocks (0,0) and (1,0) loaded (or `blocks`) and one wide-sized part (a one-triangle alpha mesh whose own radius is `BIG` / `scale`). */
function wideRig(on: boolean, blocks: Array<[number, number]> = [[0, 0], [1, 0]]): { r: Rig; h: number; part: number } {
  const r = rig();
  for (const [bx, by] of blocks) r.w.addBlock(blockId(bx, by));
  const c = addChain(r, [addMesh(r, [PIPE_MESH_ALPHA], { radius: 1 })]);
  const h = r.w.dyn!.addObject(makeRec(70, [c]));
  const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
  r.w.dyn!.widePartsOn = on;
  return { r, h, part: o.first };
}

const alphaRecordsOf = (r: Rig, part: number): number => {
  let n = 0;
  for (let k = 0; k < r.w.alphaCount; k++) if (r.w.alphaList[k * REC_INTS + 2] === part) n++;
  return n;
};

describe('wide parts', () => {
  it('on: a part past the cap is neither refused nor filed in a cell list; it is on the wide list, isFiled, and draws', () => {
    const { r, h, part } = wideRig(true);
    const nodes0 = r.w.nodeCount;
    r.w.dyn!.setObjectPose(h, matrix(100, 40, 60, BIG));
    expect(r.w.dyn!.stats.rejected).toBe(0);
    expect(r.w.nodeCount).toBe(nodes0);
    expect(r.w.wideCount).toBe(1);
    expect(r.w.dyn!.isFiled(h)).toBe(true);
    r.w.cull(frame([100, 30, -50]));
    expect(r.w.wideDrawn).toBe(1);
    expect(alphaRecordsOf(r, part)).toBeGreaterThan(0);
    expect(r.w.stats.partsDrawn).toBe(1);
  });

  it('off (the default): the same part is refused and counted, not on the wide list, and draws nothing', () => {
    const { r, h, part } = wideRig(false);
    r.w.dyn!.setObjectPose(h, matrix(100, 40, 60, BIG));
    expect(r.w.dyn!.stats.rejected).toBe(1);
    expect(r.w.wideCount).toBe(0);
    expect(r.w.dyn!.isFiled(h)).toBe(false);
    r.w.cull(frame([100, 30, -50]));
    expect(alphaRecordsOf(r, part)).toBe(0);
    expect(MAX_DYNAMIC_RADIUS).toBe(256);
  });

  it('the knob flips live: on files the posed part at the next cull, off refuses it again, and a part back under the cap leaves the wide list', () => {
    const { r, h } = wideRig(false);
    r.w.dyn!.setObjectPose(h, matrix(100, 40, 60, BIG));
    expect(r.w.wideCount).toBe(0);
    r.w.dyn!.widePartsOn = true;
    r.w.cull(frame([100, 30, -50])); // a refused part is un-posed, so the stale refresh cannot bring it back: the feed's next pose does (it poses every visible object each frame)
    expect(r.w.wideCount).toBe(0);
    r.w.dyn!.setObjectPose(h, matrix(100, 40, 60, BIG));
    r.w.cull(frame([100, 30, -50]));
    expect(r.w.wideCount).toBe(1);
    expect(r.w.dyn!.isFiled(h)).toBe(true);
    r.w.dyn!.widePartsOn = false;
    r.w.cull(frame([100, 30, -50]));
    expect(r.w.wideCount).toBe(0);
    expect(r.w.dyn!.isFiled(h)).toBe(false);
    r.w.dyn!.widePartsOn = true;
    r.w.dyn!.setObjectPose(h, matrix(100, 40, 60, BIG));
    expect(r.w.wideCount).toBe(1);
    r.w.dyn!.setObjectPose(h, matrix(100, 40, 60, 50)); // shrunk: an ordinary grid part again
    expect(r.w.wideCount).toBe(0);
    expect(r.w.dyn!.isFiled(h)).toBe(true);
  });

  it('hide and remove take the part off the wide list; a non-finite or absurd sphere is still refused', () => {
    const { r, h } = wideRig(true);
    r.w.dyn!.setObjectPose(h, matrix(100, 40, 60, BIG));
    expect(r.w.wideCount).toBe(1);
    r.w.dyn!.hideObject(h);
    expect(r.w.wideCount).toBe(0);
    r.w.dyn!.setObjectPose(h, matrix(100, 40, 60, BIG));
    expect(r.w.wideCount).toBe(1);
    expect(r.w.dyn!.removeObject(h)).toBe(true);
    expect(r.w.wideCount).toBe(0);
    const b = wideRig(true);
    b.r.w.dyn!.setObjectPose(b.h, matrix(100, 40, 60, MAX_WIDE_RADIUS * 2));
    expect(b.r.w.wideCount).toBe(0);
    expect(b.r.w.dyn!.stats.rejected).toBe(1);
    b.r.w.dyn!.setObjectPose(b.h, matrix(NaN, 40, 60, BIG));
    expect(b.r.w.wideCount).toBe(0);
    expect(b.r.w.dyn!.stats.rejected).toBe(2);
  });

  it('the frustum test is on the part own sphere: a disc wholly behind the camera draws nothing though it reaches a loaded block; one around the camera does', () => {
    const { r, h, part } = wideRig(true);
    // The camera stands at z 150 (inside block (0,0)) looking toward +z. Centre z -2000, radius 2100: the footprint reaches z 100 (a loaded cell) and the whole sphere is behind the eye.
    r.w.dyn!.setObjectPose(h, matrix(100, 40, -2000, 2100));
    r.w.cull(frame([100, 30, 150]));
    expect(r.w.wideDrawn).toBe(0);
    expect(alphaRecordsOf(r, part)).toBe(0);
    // Mirrored ahead: centre z 2300, radius 2200 reaches z 100 and the sphere holds the eye.
    r.w.dyn!.setObjectPose(h, matrix(100, 40, 2300, 2200));
    r.w.cull(frame([100, 30, 150]));
    expect(r.w.wideDrawn).toBe(1);
    expect(alphaRecordsOf(r, part)).toBeGreaterThan(0);
  });

  it('a disc whose footprint reaches no loaded block is not drawn and is counted; one that covers the viewer is drawn once', () => {
    const { r, h, part } = wideRig(true);
    r.w.dyn!.setObjectPose(h, matrix(100000, 40, 100000, 400)); // centre and footprint far from the two loaded blocks
    r.w.cull(frame([100, 30, -50]));
    expect(r.w.wideDrawn).toBe(0);
    expect(alphaRecordsOf(r, part)).toBe(0);
    r.w.dyn!.setObjectPose(h, matrix(100, 40, 60, 400));
    r.w.cull(frame([100, 30, -50]));
    expect(r.w.wideDrawn).toBe(1);
    expect(alphaRecordsOf(r, part)).toBe(1);
  });

  it('a live flip off takes effect on the very next pose: no cull between, the same matrix is refused and isFiled is false', () => {
    const { r, h, part } = wideRig(true);
    r.w.dyn!.setObjectPose(h, matrix(100, 40, 60, BIG));
    r.w.cull(frame([100, 30, 50]));
    expect(r.w.dyn!.isFiled(h)).toBe(true);
    expect(alphaRecordsOf(r, part)).toBeGreaterThan(0);
    r.w.dyn!.widePartsOn = false;
    expect(r.w.wideCount).toBe(0);
    r.w.dyn!.setObjectPose(h, matrix(100, 40, 60, BIG)); // the same matrix, as the feed re-poses it each frame
    expect(r.w.dyn!.isFiled(h)).toBe(false);
    expect(r.w.dyn!.stats.rejected).toBeGreaterThan(0);
    r.w.cull(frame([100, 30, 50]));
    expect(alphaRecordsOf(r, part)).toBe(0);
  });

  it('a footprint that reaches a loaded block the viewer is not over: the circle CENTRE is clamped into the block, so a disc touching its edge draws (review F1)', () => {
    // Only block (0,0), x and z in [0, 192), is loaded. Centre (480, 96), radius 300 (a wide part: over the 256 m cap): it reaches x 180, 12 m into the block. The viewer stands inside
    // the circle over unloaded ground at (500, -100), so the point of the circle nearest the viewer is the viewer itself and lies over no loaded block. Clamping the VIEWER into the block
    // instead tests (192, 0) against the circle, 303.6 m from the centre, and drops the disc; clamping the CENTRE gives (192, 96), 288 m away, inside.
    const { r, h, part } = wideRig(true, [[0, 0]]);
    r.w.dyn!.setObjectPose(h, matrix(480, 40, 96, 300));
    expect(r.w.wideCount).toBe(1);
    r.w.cull(frame([500, 30, -100]));
    expect(r.w.wideDrawn).toBe(1);
    expect(r.w.wideNoCell).toBe(0);
    expect(alphaRecordsOf(r, part)).toBe(1);
    r.w.dyn!.setObjectPose(h, matrix(500, 40, 96, 300)); // 20 m further out: it now reaches only x 200, short of the block, so nothing is loaded under it
    r.w.cull(frame([500, 30, -100]));
    expect(r.w.wideDrawn).toBe(0);
    expect(r.w.wideNoCell).toBe(1);
    expect(alphaRecordsOf(r, part)).toBe(0);
  });

  it('the viewer on either side of a block edge: the disc over it is drawn exactly once (review F5)', () => {
    for (const x of [191.99, 192.01]) {
      const { r, h, part } = wideRig(true);
      r.w.dyn!.setObjectPose(h, matrix(100, 40, 150, 400));
      r.w.cull(frame([x, 30, 100]));
      expect(r.w.wideDrawn).toBe(1);
      expect(alphaRecordsOf(r, part)).toBe(1);
    }
  });

  it('a block freed under the part re-binds its row at the next cull; the part stays drawn', () => {
    const { r, h, part } = wideRig(true);
    r.w.dyn!.setObjectPose(h, matrix(100, 40, 60, BIG));
    r.w.cull(frame([100, 30, -50]));
    expect(alphaRecordsOf(r, part)).toBeGreaterThan(0);
    r.w.removeBlock(blockId(0, 0));
    r.w.cull(frame([250, 30, -50]));
    expect(r.w.dyn!.isFiled(h)).toBe(true);
    expect(alphaRecordsOf(r, part)).toBeGreaterThan(0);
  });
});

describe('?acgl2feedfx', () => {
  it('is on by default and ?acgl2feedfx=0 (also off, false, no) turns it off', () => {
    const on = (q: string): boolean | undefined => objectKnobsFromSearch(q).feedFx;
    expect(on('')).toBe(true);
    expect(on('?acgl2feedfx=1')).toBe(true);
    expect(on('?acgl2feedfx=garbage')).toBe(true);
    for (const v of ['0', 'off', 'false', 'No', ' OFF ']) expect(on(`?acgl2feedfx=${v}`)).toBe(false);
  });
});
