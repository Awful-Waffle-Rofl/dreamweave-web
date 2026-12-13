/**
 * acgl2 M6: the per-frame shadow work allocates nothing once its record list has reached its working size. Measured on the fake GL in quiet mode (the harness's own
 * call log would otherwise be the allocation): the read-only `world.casters` query over a static band and a posed dynamic band, and a whole shadow frame
 * (`drawShadowCasters` + `setShadowReceiver` + the opaque pass that enters and leaves the receiver). Its own file: the allocation probe wants a process with no other test's garbage.
 */
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_OPAQUE, SURF_OPAQUE, partCasterBits, CASCADE_FAR, CASCADE_NEAR } from '../packages/acgl2/src/index.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { addChain, addMesh, blockId, frame, matrix, rig } from './_harness/acgl2WorldRig.ts';

const LIMIT = 1; // bytes per frame
const MAP = new Float64Array([0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 1]);
const FB = { kind: 'framebuffer' } as unknown as WebGLFramebuffer;
const TEX = { kind: 'texture' } as unknown as WebGLTexture;
const SUN = new Float64Array([0.3, 0.9, 0.3]);

describe('shadow per-frame allocation', () => {
  it('world.casters and a whole shadow frame allocate 0 bytes a frame; the positive control is sighted', () => {
    const r = rig();
    const st = r.w.store as { casterBits?: (c: number, ch: boolean) => number; batchCaster?: (row: number) => number };
    st.casterBits = (chain, character) => {
      const m = r.meshes[r.chains[chain].levelMesh[0]];
      return partCasterBits(m.batchEnd - m.batchStart, () => SURF_OPAQUE, m.radius, character);
    };
    st.batchCaster = () => SURF_OPAQUE;
    const slot = r.w.addBlock(blockId(0, 0));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE], { radius: 2 })]);
    for (let i = 0; i < 40; i++) r.w.addPart(slot, chain, matrix(5 + i * 2, 10, 10), 5 + i * 2, 10, 10);
    const f = frame([50, 50, -30]);
    const target = { framebuffer: null, width: 64, height: 64 };
    // One receiver record, reused every frame (the production host does the same).
    const recv = { texture: TEX, map: MAP, sun: SUN, strength: 0.7, offset: 0.1, bias: 0.002 };
    const frameStep = (): void => {
      r.a.beginFrame(f);
      r.a.drawShadowCasters(FB, 1024, MAP);
      r.a.setShadowReceiver(recv);
      r.a.drawOpaque(target);
    };
    const cur = r.w.casters;
    const walk = (): void => { let n = 0; cur.begin(CASCADE_NEAR); for (let i = cur.next(); i >= 0; i = cur.next()) n += cur.flags; cur.begin(CASCADE_FAR); for (let i = cur.next(); i >= 0; i = cur.next()) n += cur.flags; if (n < 0) throw new Error('x'); };
    frameStep(); // grows the list to its working size
    expect(r.a.shadowStats!.records).toBeGreaterThan(40);
    r.fake.setQuiet(true);
    try {
      const w = allocPerFrame(walk, {});
      expect(Math.abs(w.bytesPerFrame), describeAlloc(w)).toBeLessThan(LIMIT);
      const s = allocPerFrame(frameStep, {});
      expect(s.dirty, describeAlloc(s)).toBeLessThan(30);
      expect(Math.abs(s.bytesPerFrame), describeAlloc(s)).toBeLessThan(LIMIT);
      expect(positiveControl().bytesPerFrame).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
      let keep: Float64Array | null = null;
      const leak = allocPerFrame(() => { frameStep(); keep = new Float64Array(4); }, {});
      void keep;
      expect(leak.bytesPerFrame, describeAlloc(leak)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally {
      r.fake.setQuiet(false);
    }
  }, 180_000);
});
