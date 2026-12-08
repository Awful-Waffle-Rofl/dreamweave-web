/** Auto-play Phase 0: the `?diag=1` debug hook that sets the auto-play run (automationEntry.ts createAutoPlayDebugRun). */
import { afterEach, describe, expect, it } from 'vitest';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { createAutoPlayDebugRun, createAutoPlayZoneGetter } from '../packages/renderer/src/dreamweave/automationEntry.js';

afterEach(() => { resetEdition(); });
const DW = { edition: 'dreamweave' as const, features: { automation: false } };
const WEBAC = { edition: 'webac' as const, features: { automation: true } };

function driver() {
  const calls: Array<[boolean, boolean]> = [];
  return { calls, controller: { setRun: async (a: boolean, n: boolean) => { calls.push([a, n]); } } };
}

describe('auto-play zone getter', () => {
  it('does not exist without diagnostics and auto-play (diag false), and returns the feed state otherwise', () => {
    expect(createAutoPlayZoneGetter({ diag: false, threadState: () => 'outside' })).toBeNull();
    let state: 'unknown' | 'outside' | 'inside' = 'unknown';
    const get = createAutoPlayZoneGetter({ diag: true, threadState: () => state })!;
    expect(get()).toBe('unknown');
    state = 'inside'; expect(get()).toBe('inside');
    state = 'outside'; expect(get()).toBe('outside');
  });
});

describe('auto-play debug run hook', () => {
  it('does not exist without diagnostics', () => {
    const d = driver();
    expect(createAutoPlayDebugRun({ diag: false, controller: () => d.controller, threadState: () => 'outside' })).toBeNull();
  });

  it('with diagnostics, outside a Thread, sets the run through the controller', async () => {
    setEdition(DW);
    const d = driver();
    const hook = createAutoPlayDebugRun({ diag: true, controller: () => d.controller, threadState: () => 'outside' })!;
    expect(await hook(true, false)).toEqual({ ok: true });
    expect(await hook(false, true)).toEqual({ ok: true });
    expect(await hook(false, false)).toEqual({ ok: true });
    expect(d.calls).toEqual([[true, false], [false, true], [false, false]]);
  });

  it('refuses to start inside a Thread or with the zone unknown, but still stops', async () => {
    setEdition(DW);
    for (const [zone, reason] of [['inside', 'thread'], ['unknown', 'zone-unknown']] as const) {
      const d = driver();
      const hook = createAutoPlayDebugRun({ diag: true, controller: () => d.controller, threadState: () => zone })!;
      expect(await hook(true, true)).toEqual({ ok: false, reason });
      expect(d.calls).toEqual([]);
      expect(await hook(false, false)).toEqual({ ok: true });
      expect(d.calls).toEqual([[false, false]]);
    }
  });

  it('refuses when auto-play is not allowed (upstream edition) or the controller does not exist', async () => {
    const d = driver();
    setEdition(WEBAC);
    const hook = createAutoPlayDebugRun({ diag: true, controller: () => d.controller, threadState: () => 'outside' })!;
    expect(await hook(true, false)).toEqual({ ok: false, reason: 'not-allowed' });
    expect(d.calls).toEqual([]);
    setEdition(DW);
    const none = createAutoPlayDebugRun({ diag: true, controller: () => null, threadState: () => 'outside' })!;
    expect(await none(true, false)).toEqual({ ok: false, reason: 'no-controller' });
  });
});
