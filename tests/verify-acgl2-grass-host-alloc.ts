/**
 * Passive grass, host side: `GrassHost.input` and the frame input's `grass` allocate nothing once warm (one reused GrassInput). Its own file: the probe reads type feedback.
 */
import { describe, expect, it } from 'vitest';
import { createGrassRecord } from '@ac/world-geom/records/grass.js';
import { GrassHost } from '../packages/renderer/src/dreamweave/acgl2/grassHost.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

describe('grass host allocates nothing once warm', () => {
  it('frame + endFrame + input through the frame input builder, on and off, under the probe ceiling', () => {
    const h = new GrassHost({ record: createGrassRecord() });
    const fx = { ...NO_EFFECTS, grass: true };
    const ctx = { effects: fx };
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1, timeSec: () => 1, grass: (t) => h.input(3, t) });
    let n = 0;
    const step = (): void => {
      h.frame(ctx, (n++ & 1) === 0 ? 'high' : 'low'); // alternate on and off
      b.build(true);
      h.endFrame();
    };
    for (let i = 0; i < 8; i++) step();
    const r = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`grass host frame: ${describeAlloc(r)}`);
    expect(r.bytesPerFrame).toBeGreaterThan(-1);
    expect(r.bytesPerFrame).toBeLessThan(8);
    expect(positiveControl().bytesPerFrame).toBeGreaterThan(r.bytesPerFrame);
  }, 120_000);
});
