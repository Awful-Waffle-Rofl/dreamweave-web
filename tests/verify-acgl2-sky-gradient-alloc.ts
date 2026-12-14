/**
 * acgl2 sky gradient (M6): a frame with the sphere uploaded allocates nothing: `SkyGradient.draw` (uniforms into scratch arrays, one VAO bind and one draw) and the host
 * adopter's per-frame read of the record (plain numbers into `setState`, no vector objects). Its own file, away from the behaviour tests (allocation probes need a quiet fake
 * GL and a warm function).
 */
import { describe, expect, it } from 'vitest';
import { createSkyGradientRecord, gradientSphere } from '@ac/world-geom/records/skyGradient.js';
import { SkyGradientAdopter } from '../packages/renderer/src/dreamweave/acgl2/skyGradientAdopter.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

const TARGET = { framebuffer: null, width: 64, height: 48 };

describe('the sky gradient allocates nothing per frame once uploaded', () => {
  it('SkyGradient.draw with the live sphere (960 triangles): under the probe ceiling, with a positive control', () => {
    const r = rig();
    const g = r.a.skyGradient!;
    const sphere = gradientSphere();
    g.setGeometry(sphere.positions, sphere.indices);
    g.active = true;
    g.setState(5, 50, 5, 0.5, 0.6, 0.9, 10, 0.2, 0.3, 0.4, 2.5);
    r.a.beginFrame(frame([5, 50, 5]));
    r.a.drawSky(TARGET, 0); // uploads
    expect(g.uploadCount).toBe(1);
    expect(g.drawnTriangles).toBe(960);
    r.fake.setQuiet(true);
    const cam = new Float64Array([5, 50, 5]);
    const step = (): void => { g.draw(cam); };
    for (let i = 0; i < 8; i++) step();
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`SkyGradient.draw: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    r.fake.setQuiet(false);
  });

  it('SkyGradientAdopter.frame over an unchanged record: under the probe ceiling', () => {
    const rec = createSkyGradientRecord();
    const ad = new SkyGradientAdopter(rec);
    const target = { active: false, hasGeometry: true, setGeometry: () => true, setState: () => undefined };
    const step = (): void => { rec.x += 0.001; ad.frame(target); };
    for (let i = 0; i < 8; i++) step();
    expect(ad.copies).toBe(1);
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`SkyGradientAdopter.frame: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
  });
});
