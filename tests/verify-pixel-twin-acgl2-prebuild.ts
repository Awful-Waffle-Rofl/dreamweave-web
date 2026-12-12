/**
 * tools/perf-pixel-twin.ts prebuildAcgl2: turn acgl2 on once before sampling so its lazy build and world feed happen first, then put the switch
 * back. The fake page RUNS the real page-task JS strings in a vm context over a scripted `window`, so the strings themselves are exercised,
 * not just the call order.
 */
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { prebuildAcgl2 } from '../tools/perf-pixel-twin.ts';

interface Script {
  /** The page has the acgl2 contract (acDebug.setAcgl2 + acgl2Info + __ac.acgl2). */
  contract?: boolean;
  /** The switch before the pre-build. */
  prev?: boolean;
  /** acgl2Info().built turns true on this poll (1-based); never when null. */
  builtOnPoll?: number | null;
  /** The poll evaluate with this 1-based number throws (a page crash). */
  throwOnPoll?: number | null;
}

function fakePage(sc: Script) {
  const sets: boolean[] = [];
  const waits: number[] = [];
  let polls = 0;
  const win: Record<string, unknown> = {
    __ac: { acgl2: { enabled: sc.prev === true } },
    acDebug: sc.contract === false ? {} : {
      setAcgl2: (on: boolean) => { sets.push(on); (win.__ac as { acgl2: { enabled: boolean } }).acgl2.enabled = on; },
      acgl2Info: () => {
        polls++;
        if (sc.throwOnPoll === polls) throw new Error('page crashed');
        return { built: sc.builtOnPoll != null && polls >= sc.builtOnPoll, healthOk: true };
      },
    },
  };
  const page = {
    evaluate: async (js: string) => runInNewContext(js, { window: win }) as unknown,
    waitForTimeout: async (ms: number) => { waits.push(ms); },
  };
  return { page, sets, waits, win };
}

describe('perf-pixel-twin acgl2 pre-build', () => {
  it('a page without the acgl2 contract is skipped: no switch touched, no wait', async () => {
    const f = fakePage({ contract: false });
    const logs: string[] = [];
    expect(await prebuildAcgl2(f.page, (s) => logs.push(s), 5, 6000)).toBe('skipped');
    expect(f.sets).toEqual([]);
    expect(f.waits).toEqual([]);
    expect(logs).toEqual([]);
  });

  it.each([false, true])('built on the 3rd poll (switch was %s): reports it, waits the feed time once, puts the switch back as it was', async (prev) => {
    const f = fakePage({ prev, builtOnPoll: 3 });
    const logs: string[] = [];
    expect(await prebuildAcgl2(f.page, (s) => logs.push(s), 5, 6000)).toBe('built');
    expect(f.sets).toEqual([true, prev]); // on for the build, then back
    expect(f.waits).toEqual([1000, 1000, 1000, 6000]);
    expect(logs).toEqual(['[pixel-twin] acgl2 built before sampling']);
    expect((f.win.__ac as { acgl2: { enabled: boolean } }).acgl2.enabled).toBe(prev);
    expect(f.win.__twinAcgl2Prev).toBeUndefined(); // the page's scratch value is gone
  });

  it('never built: polls the bound exactly, reports NOT built, skips the feed wait, still puts the switch back', async () => {
    const f = fakePage({ prev: false, builtOnPoll: null });
    const logs: string[] = [];
    expect(await prebuildAcgl2(f.page, (s) => logs.push(s), 5, 6000)).toBe('not-built');
    expect(f.sets).toEqual([true, false]);
    expect(f.waits).toEqual([1000, 1000, 1000, 1000, 1000]); // no 6000
    expect(logs).toEqual(['[pixel-twin] acgl2 NOT built after 5 s (the ACGL2 arm reads off)']);
  });

  it('a page that throws mid-poll still gets its switch put back (END runs in a finally), and the error reaches the caller', async () => {
    const f = fakePage({ prev: false, builtOnPoll: null, throwOnPoll: 2 });
    await expect(prebuildAcgl2(f.page, () => {}, 5, 6000)).rejects.toThrow('page crashed');
    expect(f.sets).toEqual([true, false]); // on, then restored to the previous value
  });
});
