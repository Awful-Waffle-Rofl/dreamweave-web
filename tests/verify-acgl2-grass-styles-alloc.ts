/**
 * The DEV grass looks (GrassInput.style) cost nothing per frame beyond the frame without grass: a PAIRED reading like tests/verify-acgl2-grass-alloc.ts (whatever the frame path itself allocates in this worker
 * cancels), with a still camera and a camera walking across 24 m cells, for a soft-edged style (3, wispy: it asks the target's sample count), the shipped look (5, procedural cards: soft, one draw) and the
 * two-draw hybrid (7), with a positive control, plus the SHIPPED path: the input the host builds each frame (`GrassHost.input(null, t)`: no knob, no style) must also allocate nothing and draw GRASS_DEFAULT_STYLE.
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
          console.log(`${src.label} ${moving ? 'walking' : 'still'} off: ${describeAlloc(off[String(moving)])}\n${src.label} ${moving ? 'walking' : 'still'} on:  ${describeAlloc(on[String(moving)])}`);
          expect(on[String(moving)].bytesPerFrame - off[String(moving)].bytesPerFrame, `${describeAlloc(on[String(moving)])} vs ${describeAlloc(off[String(moving)])}`).toBeLessThan(8);
          // the frames really ran the styled path
          expect(r.a.grassStats?.instances ?? 0).toBeGreaterThan(0);
          expect(r.a.grassStats!.style).toBe(style);
          expect(r.a.grassStats!.draws).toBe(style === 7 ? 2 : 1);
        }
        expect(r.a.grassStats!.rebuilds).toBeGreaterThan(5);
        const ctl = positiveControl({ frames: 500 });
        expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
      } finally { r.fake.setQuiet(false); }
    }, 300_000);
  }
});
