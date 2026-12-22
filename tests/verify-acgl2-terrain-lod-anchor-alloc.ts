/**
 * Distance rule P3, allocation: `World.cull` with the terrain LOD rings centred on the distance anchor's block allocates nothing per frame once the ring has settled, with the camera swinging on
 * its boom over a landblock line (the anchor holds the ring, so no plan is made; a plan allocates its candidate list). The anchor block is read from an Int32Array, so no double crosses a call.
 * Measured with tests/_harness/allocProbe.ts (positive control through the same machinery). Its own file on purpose: the probe shares V8's type feedback with whatever ran before it in the worker.
 */
import { describe, expect, it } from 'vitest';
import type { FrameInput } from '../packages/acgl2/src/index.js';
import type { LayerTexMerge } from '../packages/world-geom/src/index.js';
import { frame, rig, blockId } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const MERGE: LayerTexMerge = {
  terrainDesc: [{ terrainType: 1, terrainTex: { texGID: 0x05001401, texTiling: 1 } }] as LayerTexMerge['terrainDesc'],
  cornerTerrainMaps: [], sideTerrainMaps: [], roadMaps: [],
};
const B = 192, BX0 = 64, BY0 = 64, RADIUS = 6;

describe('terrain LOD rings on the anchor allocate nothing per frame at steady state', () => {
  it('cull with anchorBlock set and the camera crossing a block line every few frames stays flat in the young generation (positive control: one object per frame is seen)', () => {
    const r = rig();
    r.w.setTerrainTextures({ terrainLayer: new Map(), alphaLayer: new Map() } as never, { setRow() {}, clearRow() {}, markLost() {} } as never, MERGE);
    for (let dx = -RADIUS; dx <= RADIUS; dx++) {
      for (let dy = -RADIUS; dy <= RADIUS; dy++) {
        const id = blockId(BX0 + dx, BY0 + dy);
        r.w.setBlockTerrain(r.w.addBlock(id), { landblockId: id, heights: new Array(81).fill(0), terrain: new Array(81).fill(0) });
      }
    }
    const char = [BX0 * B + B - 1, BY0 * B + 96];
    const f: FrameInput = { ...frame([char[0], 5, char[1]]), anchorBlock: Int32Array.from([BX0, BY0]) };
    const cam = f.cameraPos as Float64Array;
    let n = 0, crossings = 0, lastBx = BX0;
    const once = (): void => {
      const yaw = (++n % 72) * 5 * (Math.PI / 180);
      cam[0] = char[0] - Math.sin(yaw) * 10; cam[2] = char[1] - Math.cos(yaw) * 10;
      const bx = Math.floor(cam[0] / B);
      if (bx !== lastBx) { crossings++; lastBx = bx; }
      r.w.cull(f);
    };
    for (let i = 0; i < 400 && (i < 5 || r.w.lodQueued > 0); i++) once(); // the first plan builds and drains
    expect(r.w.lodQueued).toBe(0);
    r.fake.setQuiet(true);
    try {
      for (let i = 0; i < 30_000; i++) once();
      crossings = 0;
      const steady = allocPerFrame(once, { frames: 2000, warmup: 20_000 });
      expect(crossings, 'control: the camera crossed the block line during the measurement').toBeGreaterThan(50);
      expect(r.w.viewerBlock).toEqual({ x: BX0, y: BY0 });
      expect(steady.bytesPerFrame, describeAlloc(steady)).toBeGreaterThan(-1);
      expect(steady.bytesPerFrame, describeAlloc(steady)).toBeLessThan(5); // one 16-byte allocation per frame would read 16
      const ctl = positiveControl();
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME); // the probe sees allocation
    } finally { r.fake.setQuiet(false); }
  });
});
