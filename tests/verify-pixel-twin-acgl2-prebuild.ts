/**
 * tools/perf-pixel-twin.ts prebuildAcgl2: acgl2 is the only renderer and builds lazily after boot, so the tool waits for it (and for the world feed's replay)
 * before sampling. The fake page RUNS the real page-task JS string in a vm context over a scripted `window`, so the string itself is exercised, not just the call order.
 */
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { prebuildAcgl2 } from '../tools/perf-pixel-twin.ts';

interface Script {
  /** The page has acDebug.acgl2Info. */
  contract?: boolean;
  /** acgl2Info().built turns true on this poll (1-based); never when null. */
  builtOnPoll?: number | null;
  /** The poll evaluate with this 1-based number throws (a page crash). */
  throwOnPoll?: number | null;
}

function fakePage(sc: Script) {
  const waits: number[] = [];
  let polls = 0;
  const win: Record<string, unknown> = {
    acDebug: sc.contract === false ? {} : {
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
  return { page, waits, polls: () => polls };
}

describe('perf-pixel-twin acgl2 pre-build', () => {
  it('a page without acgl2Info is skipped: no wait, no log', async () => {
    const f = fakePage({ contract: false });
    const logs: string[] = [];
    expect(await prebuildAcgl2(f.page, (s) => logs.push(s), 5, 6000)).toBe('skipped');
    expect(f.waits).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('already built at the first look: reports it and waits the feed time once, with no poll wait', async () => {
    const f = fakePage({ builtOnPoll: 1 });
    const logs: string[] = [];
    expect(await prebuildAcgl2(f.page, (s) => logs.push(s), 5, 6000)).toBe('built');
    expect(f.waits).toEqual([6000]);
    expect(logs).toEqual(['[pixel-twin] acgl2 built before sampling']);
  });

  it('built on the 3rd look: waits one second per look until then, then the feed time once', async () => {
    const f = fakePage({ builtOnPoll: 3 });
    const logs: string[] = [];
    expect(await prebuildAcgl2(f.page, (s) => logs.push(s), 5, 6000)).toBe('built');
    expect(f.waits).toEqual([1000, 1000, 6000]);
    expect(logs).toEqual(['[pixel-twin] acgl2 built before sampling']);
  });

  it('never built: polls the bound exactly, reports NOT built, skips the feed wait', async () => {
    const f = fakePage({ builtOnPoll: null });
    const logs: string[] = [];
    expect(await prebuildAcgl2(f.page, (s) => logs.push(s), 5, 6000)).toBe('not-built');
    expect(f.waits).toEqual([1000, 1000, 1000, 1000, 1000]); // no 6000
    expect(f.polls()).toBe(6); // the first look plus five polls
    expect(logs).toEqual(['[pixel-twin] acgl2 NOT built after 5 s']);
  });

  it('a page that throws mid-poll: the error reaches the caller', async () => {
    const f = fakePage({ builtOnPoll: null, throwOnPoll: 2 });
    await expect(prebuildAcgl2(f.page, () => {}, 5, 6000)).rejects.toThrow('page crashed');
  });
});
