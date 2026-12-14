/**
 * tools/acgl2-live-sky-rain.ts verdict and the eastham-square-rain scenario pins. The scenario must put the sky where the DAT's weather carrier runs: a Rainy day group, a time
 * of day STRICTLY inside the thunder window 0.40-0.50 (SkyDesc::GetSky is begin < t < end, so 0.5 is closed), and the sky emitters shown (the other scenarios hide them).
 */
import { describe, expect, it } from 'vitest';
import { SAMPLE_JS, SKY_STATE_JS, verdict, type Reading } from '../tools/acgl2-live-sky-rain.ts';
import { loadScenario } from '../tools/lib/perf-scenario.ts';

const peak = (e: number, i: number) => ({ maxEmitters: e, maxInstances: i, framesWithEmitters: e > 0 ? 100 : 0, framesWithInstances: i > 0 ? 100 : 0, firstEmittersMs: e > 0 ? 10 : null });
const good: Reading = {
  enabled: true, healthOk: true,
  sky: { dayGroup: 'Rainy #3 (pinned)', timeOfDay: 0.45, weatherEnabled: true, playerOutside: true },
  sampling: { frames: 2400, layers: [peak(3, 9), peak(1, 0)], peakUrl: null },
};
const with_ = (over: Partial<Reading>): Reading => ({ ...good, ...over });

describe('acgl2-live-sky-rain verdict', () => {
  it('a rain scene with drifter instances before the world and a weather emitter after it is ok', () => {
    expect(verdict(good, 1, 1, 0)).toEqual({ ok: true, why: [] });
  });
  it('each missing piece fails for its own reason', () => {
    expect(verdict(with_({ sampling: { ...good.sampling, layers: [peak(3, 9), peak(0, 0)] } }), 1, 1, 0).why).toHaveLength(1);
    expect(verdict(with_({ sampling: { ...good.sampling, layers: [peak(0, 0), peak(1, 0)] } }), 1, 1, 0).why).toEqual(['before-world sky instances peaked at 0 < 1']);
    expect(verdict(good, 1, 1, 1).why).toEqual(['after-world sky instances peaked at 0 < 1']);
    expect(verdict(with_({ sky: { ...good.sky, weatherEnabled: false } }), 1, 1, 0).why).toEqual(['weather not enabled (false)']);
    expect(verdict(with_({ sky: { ...good.sky, playerOutside: false } }), 1, 1, 0).ok).toBe(false);
    expect(verdict(with_({ enabled: false }), 1, 1, 0).ok).toBe(false);
    expect(verdict(with_({ healthOk: null }), 1, 1, 0).ok).toBe(false);
  });
  it('a page without two sky layers fails', () => {
    expect(verdict(with_({ sampling: { frames: 0, layers: null, peakUrl: null } }), 1, 1, 0).ok).toBe(false);
    expect(verdict(with_({ sampling: { frames: 9, layers: [peak(1, 1)], peakUrl: null } }), 1, 1, 0).ok).toBe(false);
  });
  it('the page tasks read the sky layers of the acgl2 debug instance and never the page URL', () => {
    expect(SAMPLE_JS(1000)).toContain('skyParticles');
    expect(SAMPLE_JS(1000)).toContain('.stats');
    expect(SKY_STATE_JS + SAMPLE_JS(1000)).not.toMatch(/location/);
  });
});

describe('SAMPLE_JS sampling loop', () => {
  /** Run the page task in Node with page stubs; `raf` decides whether frames ever fire. */
  const run = (raf: (cb: () => void) => void, ms: number): Promise<{ frames: number; layers: unknown; peakUrl: string | null }> => {
    const stats = { emitters: 1, instances: 1 };
    const win = { __ac: { acgl2: { debugInstance: () => ({ skyParticles: [{ stats }, { stats }] }) }, sceneManager: { renderer: { getContext: () => ({ canvas: { toDataURL: () => 'data:image/png;base64,' } }) } } } };
    return new Function('window', 'requestAnimationFrame', `return ${SAMPLE_JS(ms)};`)(win, raf) as Promise<{ frames: number; layers: unknown; peakUrl: string | null }>;
  };
  it('a tab that gets no animation frame still ends at the sample time, with frames 0', async () => {
    const r = await run(() => { /* the frame never fires */ }, 50);
    expect(r.frames).toBe(0);
    expect(r.layers).toBeNull();
  }, 10_000);
  it('with frames firing it counts them and the layer peaks', async () => {
    const r = await run((cb) => { setTimeout(cb, 1); }, 60);
    expect(r.frames).toBeGreaterThan(0);
    expect((r.layers as Array<{ maxInstances: number }>)[0].maxInstances).toBe(1);
  }, 10_000);
});

describe('eastham-square-rain scenario', () => {
  const s = loadScenario('eastham-square-rain');
  it('pins a Rainy day group, a time inside the thunder window and shown sky emitters', () => {
    expect(s.pins.dayGroup).toBe('Rainy');
    expect(s.pins.timeOfDay).toBeGreaterThan(0.4);
    expect(s.pins.timeOfDay).toBeLessThan(0.5);
    expect(s.pins.skyEmitters).toBe('shown');
  });
  it('is the eastham-square spot (outdoors) so the after-world sky pass draws', () => {
    const base = loadScenario('eastham-square');
    expect(s.teleport).toBe(base.teleport);
    expect(s.heading).toBe(base.heading);
    expect(s.preset).toBe(base.preset);
  });
});
