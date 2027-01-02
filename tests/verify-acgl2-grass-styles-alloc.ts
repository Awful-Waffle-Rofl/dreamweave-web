/**
 * The DEV grass looks (GrassInput.style) cost nothing per frame beyond the frame without grass: a PAIRED reading like tests/verify-acgl2-grass-alloc.ts (whatever the frame path itself allocates in this worker
 * cancels), with a still camera and a camera walking across 24 m cells, for a soft-edged style (3, wispy: it asks the target's sample count), the procedural cards (5: soft, one draw) and the
 * two-draw hybrid (7), with a positive control, plus the SHIPPED path: the input the host builds each frame (`GrassHost.input(null, t)`: no knob, no style) must also allocate nothing and draw GRASS_DEFAULT_STYLE.
 * The baseline is the grass-less frame measured warm, again after the grass frames, and the LOWER of the two is used: a one-sided pair against the first reading alone hid 136 B/frame of real grass allocation
 * (a cold baseline reads ~592 B/frame, a warm one 16 B). Causes found by it: a per-frame array and closure in the needed-programs check, doubles passed as arguments to non-inlined calls (a 16 B HeapNumber each),
 * and a closure inside `grassFrame` (a function that holds a closure allocates its context on every call).
 * Its own file, away from the behaviour tests.
 */
import { describe, expect, it } from 'vitest';
import { GRASS_DEFAULTS, GRASS_DEFAULT_STYLE, grassInputForStyle, type GrassInput } from '../packages/acgl2/src/grass/contract.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';
import { GrassHost } from '../packages/renderer/src/dreamweave/acgl2/grassHost.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { createGrassRecord } from '@ac/world-geom/records/grass.js';

/** How a case makes its frame's grass input: from the table directly (a given style), or the way the shipped host does (no knob, no style). */
interface Source { label: string; style: number; fill: (t: number) => GrassInput }
const fromTable = (style: number): Source => {
  const g: GrassInput = grassInputForStyle(style, { ...GRASS_DEFAULTS, timeSec: 0 });
  return { label: `style ${style}`, style, fill: (t) => { g.timeSec = t; return g; } };
};
const fromShippedHost = (): Source => {
  const host = new GrassHost({ record: createGrassRecord() });
  host.frame({ effects: { ...NO_EFFECTS, grass: true } }, 'high');
  return { label: 'shipped host input', style: GRASS_DEFAULT_STYLE, fill: (t) => host.input(null, t)! };
};

describe('styled passive grass: nothing per frame', () => {
  for (const src of [fromTable(3), fromTable(5), fromTable(7), fromShippedHost()]) {
    const style = src.style;
    it(`${src.label}: a frame with grass allocates no more than one without (paired), still and walking, with a positive control`, () => {
      const r = rig();
      const meadow = { heights: new Array<number>(81).fill(1), terrain: new Array<number>(81).fill(1 << 2) }; // one object: the read allocates nothing
      r.w.grassTerrain = () => meadow; // the rig has no block loaded, where ground cover draws nothing
      const target = { framebuffer: null, width: 640, height: 480 } as never;
      const f = frame([30, 5, 20]);
      const input = { ...f, grass: null as GrassInput | null };
      let t = 0;
      let walk = false;
      const step = (): void => {
        t = (t + 0.016) % 10000; if (input.grass !== null) input.grass = src.fill(t);
        if (walk) f.cameraPos[0] += 0.5; // crosses a 24 m cell every 48 frames: the window repacks
        r.a.beginFrame(input); r.a.drawOpaque(target); r.a.drawAlpha(target);
      };
      r.fake.setQuiet(true);
      const off: Record<string, ReturnType<typeof allocPerFrame>> = {};
      const off2: Record<string, ReturnType<typeof allocPerFrame>> = {};
      const on: Record<string, ReturnType<typeof allocPerFrame>> = {};
      try {
        for (let i = 0; i < 8; i++) step();
        for (const moving of [false, true]) { walk = moving; off[String(moving)] = allocPerFrame(step, { frames: 500, warmup: 20000 }); }
      } finally { r.fake.setQuiet(false); }
      walk = false; input.grass = src.fill(0); step(); step(); step();
      r.fake.setQuiet(true);
      try {
        for (let i = 0; i < 8; i++) step();
        for (const moving of [false, true]) {
          walk = moving;
          on[String(moving)] = allocPerFrame(step, { frames: 500, warmup: 20000 });
          // the frames really ran the styled path
          expect(r.a.grassStats?.instances ?? 0).toBeGreaterThan(0);
          expect(r.a.grassStats!.style).toBe(style);
          expect(r.a.grassStats!.draws).toBe(style === 7 ? 2 : 1);
        }
        expect(r.a.grassStats!.rebuilds).toBeGreaterThan(5);
        // The same grass-less frame measured again AFTER the grass frames: the frame path itself reads differently before and after the JIT has seen the grass path, so the baseline is the lower of the two readings
        // (never a reading the grass frames could only beat by luck: a one-sided pair against the first alone left a 200 B/frame blind spot).
        walk = false; input.grass = null; step(); step(); step();
        for (let i = 0; i < 8; i++) step();
        for (const moving of [false, true]) { walk = moving; off2[String(moving)] = allocPerFrame(step, { frames: 500, warmup: 20000 }); }
        for (const moving of [false, true]) {
          const k = String(moving);
          console.log(`${src.label} ${moving ? 'walking' : 'still'} off: ${describeAlloc(off[k])}\n  off again: ${describeAlloc(off2[k])}\n  on:        ${describeAlloc(on[k])}`);
          const base = Math.min(off[k].bytesPerFrame, off2[k].bytesPerFrame);
          expect(on[k].bytesPerFrame - base, `${describeAlloc(on[k])} vs ${describeAlloc(off[k])} / ${describeAlloc(off2[k])}`).toBeLessThan(8);
        }
        const ctl = positiveControl({ frames: 500 });
        expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
      } finally { r.fake.setQuiet(false); }
    }, 300_000);
  }
});
