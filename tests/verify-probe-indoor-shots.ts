/**
 * tools/probe-indoor-shots.ts, the pure parts: which headings prove nothing (a repeat control that differs, a positive control that was not observed, a frame that
 * did not render the world once), and the PNGs written for a heading (ON and OFF always; the diff map and the region crops only when the frames differ).
 */
import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INJ_MIN_PIXELS } from '../tools/lib/pixel-twin-lib.ts';
import { READ_FLOOD_JS, floodCostBetween, shotTask, untrustedReasons, writeHeading, type ShotResult } from '../tools/probe-indoor-shots.ts';

const W = 64, H = 48;

function frame(fill: number, dots: [number, number][] = []): Uint8Array {
  const px = new Uint8Array(W * H * 4);
  for (let i = 0; i < px.length; i += 4) { px[i] = fill; px[i + 1] = fill; px[i + 2] = fill; px[i + 3] = 255; }
  for (const [x, y] of dots) { const o = (y * W + x) * 4; px[o] = 255; px[o + 1] = 0; px[o + 2] = 0; }
  return px;
}
const b64 = (u: Uint8Array): string => Buffer.from(u).toString('base64');

function result(over: Partial<ShotResult> = {}): ShotResult {
  const off = frame(40), on = frame(40);
  return {
    ok: true, w: W, h: H, renders: { ON: 1, OFF: 1, ON2: 1, INJ: 1 },
    on: { n: 0, maxD: 0, bbox: null }, repeat: { n: 0, maxD: 0 }, inj: { n: INJ_MIN_PIXELS + 1, maxD: 90, what: 'a door' },
    onB64: b64(on), offB64: b64(off), ...over,
  };
}

describe('probe-indoor-shots', () => {
  it('a still frame with the positive control observed is trusted', () => {
    expect(untrustedReasons(result())).toEqual([]);
  });

  it('a repeat control that differs, an unobserved positive control and a frame that rendered twice each make the heading untrusted, a failed task too', () => {
    expect(untrustedReasons(result({ repeat: { n: 3, maxD: 1 } })).join(' ')).toMatch(/repeat control differs \(3 px/);
    expect(untrustedReasons(result({ inj: { n: INJ_MIN_PIXELS - 1, maxD: 9, what: 'a door' } })).join(' ')).toMatch(/positive control was not observed/);
    expect(untrustedReasons(result({ renders: { ON: 1, OFF: 2, ON2: 1, INJ: 1 } })).join(' ')).toMatch(/arm OFF: .* 2 times/);
    expect(untrustedReasons(result({ ok: false, why: 'boom' }))).toEqual(['the task failed: boom']);
  });

  it('identical frames write the ON and OFF PNGs and nothing else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shots-'));
    expect(writeHeading(dir, 'h090', result())).toEqual({ diff: 0, regions: 0 });
    expect(readdirSync(dir).sort()).toEqual(['h090-off.png', 'h090-on.png']);
  });

  it('frames that differ also write the diff map and a crop per region, and report the differing pixel count', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shots-'));
    const r = result({ onB64: b64(frame(40, [[5, 5], [6, 5]])), offB64: b64(frame(40, [[50, 40]])) });
    const w = writeHeading(dir, 'h120', r);
    expect(w.diff).toBe(3);
    expect(w.regions).toBe(2);
    for (const f of ['h120-on.png', 'h120-off.png', 'h120-diffmap.png', 'h120-region-1-crop-12x.png', 'h120-region-2-crop-12x.png']) expect(existsSync(join(dir, f)), f).toBe(true);
  });

  it('the page task embeds the caller\'s ON and OFF expressions in the right arms', () => {
    const js = shotTask('SWITCH_ON()', 'SWITCH_OFF()', 3);
    expect(js).toContain("(name === 'OFF' || name === 'INJ') { SWITCH_OFF(); } else { SWITCH_ON(); }");
    expect(js).toContain('i < 3; i++) frame(null)');
  });
});

describe('floodCostBetween', () => {
  const c = (o: Partial<Parameters<typeof floodCostBetween>[0]> = {}) => ({ applied: 0, hideFrames: 0, hideMsTotal: 0, hideMsMax: 0, hideMsLast: 0, litKeptLast: 0, hiddenLast: 0, ...o });
  it('the mean is over the frames that ran phase 2 in the window, the max is the page\'s worst, no frames means no mean', () => {
    expect(floodCostBetween(c({ hideFrames: 100, hideMsTotal: 40 }), c({ hideFrames: 340, hideMsTotal: 100, hideMsMax: 1.5, litKeptLast: 3, hiddenLast: 7 })))
      .toEqual({ frames: 240, meanMs: 0.25, maxMsSincePageLoad: 1.5, litKeptLast: 3, hiddenLast: 7 });
    expect(floodCostBetween(c({ hideFrames: 5, hideMsTotal: 2 }), c({ hideFrames: 5, hideMsTotal: 2 })).meanMs).toBeNull();
  });
  it('a counter that went backwards (a page reload inside the window) is an empty window, never negative frames', () => {
    const r = floodCostBetween(c({ hideFrames: 900, hideMsTotal: 50 }), c({ hideFrames: 12, hideMsTotal: 3, hideMsMax: 0.2 }));
    expect([r.frames, r.meanMs, r.maxMsSincePageLoad]).toEqual([0, null, 0.2]);
  });
});

describe('READ_FLOOD_JS against a fake acDebug', () => {
  const read = (win: unknown): unknown => new Function('window', `return ${READ_FLOOD_JS}`)(win);
  it('reads the counters through setDungeonCellFlood() with no argument (it never sets the switch), defaulting missing counters to 0', () => {
    const calls: unknown[][] = [];
    const win = { acDebug: { setDungeonCellFlood: (...a: unknown[]) => { calls.push(a); return { applied: 7, hideFrames: 3, hideMsTotal: 0.5, hideMsMax: 0.2, hideMsLast: 0.1, litKeptLast: 4, hiddenLast: 9, override: true }; } } };
    expect(read(win)).toEqual({ applied: 7, hideFrames: 3, hideMsTotal: 0.5, hideMsMax: 0.2, hideMsLast: 0.1, litKeptLast: 4, hiddenLast: 9 });
    expect(calls).toEqual([[]]);
    const old = { acDebug: { setDungeonCellFlood: () => ({ applied: 1 }) } };   // a page that predates the counters
    expect(read(old)).toEqual({ applied: 1, hideFrames: 0, hideMsTotal: 0, hideMsMax: 0, hideMsLast: 0, litKeptLast: 0, hiddenLast: 0 });
  });
  it('a page without the handle answers null', () => {
    expect(read({})).toBeNull();
    expect(read({ acDebug: {} })).toBeNull();
  });
});

