/**
 * acgl2 sky weather (A4.5b), host side: `SkyWeatherEmitters.frame` runs on every acgl2 frame while a weather sky is up and allocates nothing once warm.
 * The review of #519 measured 544 B/frame with `Map` / `Set` iteration; the carriers now live in arrays walked by index.
 *
 * Its own file on purpose: the allocation of an optimized call depends on the type feedback the function has collected, and the behaviour tests of
 * `verify-acgl2-sky-weather.ts` feed `frame` many different fake targets (vi.fn mocks, other closures), which made the same loop read 16 B/frame (one boxed
 * number per call) in that file and 0.000 B/frame alone (measured on the sim queue). A production host has one target, as here.
 */
import { TestNode } from './_harness/testNode.js';
import { describe, expect, it } from 'vitest';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { SkyWeatherEmitters, type SkyWeatherTarget } from '../packages/renderer/src/dreamweave/acgl2/skyWeather.js';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const anchorOf = (props: number): TestNode => { const a = new TestNode(); a.userData.skyProps = props; new TestNode().add(a); return a; };

describe('SkyWeatherEmitters.frame allocates nothing once warm', () => {
  it('3 carriers with 2 handles each, both sky layers stepped every frame: under the probe ceiling, and the probe sees a positive control', () => {
    const w = new SkyWeatherEmitters();
    const alive = {};
    const noop = (): void => { /* none */ };
    let n = 1;
    const t = {
      startSkyParticle: () => n++,
      particles: { stop: () => true, destroy: () => true, emitterOf: () => alive },
      skyParticles: [{ update: noop }, { update: noop }],
    } as unknown as SkyWeatherTarget;
    const camera = new Float64Array([300, 10, 400]);
    w.frame(t, camera, 0, true);
    const info = {} as unknown as ParticleEmitterInfo;
    for (const props of [0, 0x5, 0xd]) { const a = anchorOf(props); w.sink(a, info, { x: 0, y: 0, z: 0 }); w.sink(a, info, { x: 0, y: 0, z: 0 }); }
    expect(w.carrierCount).toBe(3);
    const clock = new Float64Array(1); // a captured `let` double would box one heap number per frame in the test itself
    const step = (): void => { clock[0] += 16; camera[0] += 0.01; w.frame(t, camera, clock[0], true); };
    for (let i = 0; i < 8; i++) step();
    const r = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`SkyWeatherEmitters.frame: ${describeAlloc(r)}`);
    expect(r.bytesPerFrame).toBeGreaterThan(-1);
    expect(r.bytesPerFrame).toBeLessThan(8);
    expect(positiveControl().bytesPerFrame).toBeGreaterThan(r.bytesPerFrame);
  }, 120_000);
});
