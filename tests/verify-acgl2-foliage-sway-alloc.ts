/**
 * acgl2 foliage wind sway (V5): zero per-frame CPU work. Its own file, away from the behaviour tests (V4's allocation probe was misled by a shared worker's allocation noise).
 *
 * The sway is a vertex-stage function of the frame clock and a record written ONCE when the object was placed, so a frame with the switch on must do nothing the switch off does not:
 *   - NO UPLOAD: the part-row and sway-record textures are not re-uploaded as the clock advances (the clock rides the Frame block that is uploaded every frame anyway);
 *   - NO ALLOCATION: a whole `beginFrame` + `drawOpaque` + `drawAlpha` over swaying parts allocates no more per frame with the switch on than with it off (a PAIRED reading, so whatever the
 *     frame path itself costs in this worker cancels), and the positive control (a Float64Array(4) per frame, the same machinery) reads far above the bound, so a blind probe fails.
 * The "swaying parts really are in the frame" guard: the loop's world holds flagged rows and its pipeline table holds the sway program.
 */
import { describe, expect, it } from 'vitest';
import { PART_SWAY_FLAG, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE } from '../packages/acgl2/src/index.js';
import { PART_SCENERY } from '../packages/acgl2/src/world/PartFlags.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig } from './_harness/acgl2WorldRig.ts';

function swayingRig() {
  const r = rig();
  const slot = r.w.addBlock(blockId(0, 0));
  const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { radius: 6 })]);
  (r.w.store as { isFoliage?: unknown }).isFoliage = () => true;
  for (let k = 0; k < 24; k++) r.w.addObject(slot, makeRec(0x02000500 + k, [chain, chain], { offsets: [[0, 0, 0], [0, 4, 0]] }), matrix(10 + (k % 6) * 6, 0, 40 + Math.floor(k / 6) * 6), PART_SCENERY);
  return r;
}

describe('foliage sway: nothing per frame', () => {
  it('advancing the clock uploads no texture: the part rows and the sway records are written at load and never again', () => {
    const r = swayingRig();
    const target = { framebuffer: null, width: 640, height: 480 } as never;
    const f = frame([30, 5, 20]);
    const draw = (t: number): void => { r.a.beginFrame({ ...f, sway: true, timeSec: t }); r.a.drawOpaque(target); r.a.drawAlpha(target); };
    draw(0); draw(0.016); draw(0.032); // the asking frame compiles, the next resolves the links and writes the records: the load's one-time uploads
    const parts = r.a.parts!;
    const before = { tex: parts.tex.uploadCalls, uv: parts.uv.uploadCalls };
    for (let k = 0; k < 120; k++) draw(0.5 + k * 0.016);
    expect({ tex: parts.tex.uploadCalls, uv: parts.uv.uploadCalls }).toEqual(before);
    // the loop is about swaying parts, with the switch on
    let flagged = 0;
    for (let i = 0; i < r.w.partLimit; i++) if (((parts.tex.shadow[i * 16 + 12] | 0) >> 12) & PART_SWAY_FLAG) flagged++;
    expect(flagged).toBe(48);
    // and the frames really ran with the sway variants bound
    const swayed = (r.a as unknown as { swaySet: { programs: Map<string, { handle: unknown }> } | null }).swaySet!.programs.get('meshSway')!.handle;
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(swayed);
  });

  it('a frame over swaying parts allocates no more with the switch on than off (paired), under the probe ceiling, with a positive control', () => {
    const r = swayingRig();
    const target = { framebuffer: null, width: 640, height: 480 } as never;
    const f = frame([30, 5, 20]);
    let t = 0;
    const input = { ...f, sway: false, timeSec: 0 };
    const step = (): void => { t = (t + 0.016) % 10000; input.timeSec = t; r.a.beginFrame(input); r.a.drawOpaque(target); r.a.drawAlpha(target); };
    input.sway = true; step(); step(); input.sway = false; // the first frame compiles the variants, the second links them and writes the records: real GL answers the quiet fake cannot give
    r.fake.setQuiet(true);
    try {
      for (let i = 0; i < 8; i++) step();
      input.sway = false;
      const off = allocPerFrame(step, { frames: 500, warmup: 20000 });
      input.sway = true;
      const on = allocPerFrame(step, { frames: 500, warmup: 20000 });
      console.log(`sway off: ${describeAlloc(off)}\nsway on:  ${describeAlloc(on)}`);
      expect(on.bytesPerFrame - off.bytesPerFrame, `${describeAlloc(on)} vs ${describeAlloc(off)}`).toBeLessThan(8);
      const ctl = positiveControl({ frames: 500 });
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally { r.fake.setQuiet(false); }
  }, 300_000);
});
