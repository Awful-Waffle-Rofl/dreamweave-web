/**
 * C1b-3e-1 - the local player's look residency gate (world/PlayerLookGate.ts), three-free.
 *
 * What it replaces: main.ts held a new own look in a `PreviewBuildHold<THREE.Group>`: every attempt built a three figure just to read the DAT-miss counter. The gate asks
 * "is the look's closure resident?" instead, and the caller builds the figure once, at the release. These tests pin the gate's own behaviour (hold, release on arrival,
 * the cap, a newer request replacing an older one, a stale fetch ignored) and the own-look applier in the order main.ts calls it (sequence gate, wanted look, gate,
 * Setup check at the release). This file imports no three.
 */
import { describe, expect, it } from 'vitest';
import { LOOK_GATE_CAP_MS, PlayerLookGate, createOwnLookApplier, type GateEnv } from '../packages/renderer/src/world/PlayerLookGate.js';

/** A manual clock and fetch: `landed()` resolves every fetch started, `tick(ms)` fires the cap timers due. */
function fakeEnv(opts: { wholeDats?: boolean } = {}) {
  const resident = new Set<number>();
  let t = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let nextTimer = 1;
  const pendingFetches: Array<{ roots: readonly number[]; resolve: () => void; reject: () => void }> = [];
  const env: GateEnv = {
    resident: (roots) => opts.wholeDats === true || roots.every((r) => resident.has(r)),
    ensure: (roots) => new Promise((resolve, reject) => { pendingFetches.push({ roots, resolve: () => { for (const r of roots) resident.add(r); resolve(undefined); }, reject: () => reject(new Error('fetch failed')) }); }),
    setTimer: (fn, ms) => { const id = nextTimer++; timers.set(id, { at: t + ms, fn }); return id; },
    clearTimer: (h) => { timers.delete(h as number); },
  };
  const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  return {
    env, resident, pendingFetches, timersLeft: () => timers.size,
    landed: async () => { for (const f of pendingFetches.splice(0)) f.resolve(); await flush(); },
    failed: async () => { for (const f of pendingFetches.splice(0)) f.reject(); await flush(); },
    tick: (ms: number) => { t += ms; for (const [id, tm] of [...timers]) if (tm.at <= t) { timers.delete(id); tm.fn(); } },
  };
}

describe('PlayerLookGate', () => {
  it('hands a look whose files are resident over before request returns, with no fetch and no timer', () => {
    const f = fakeEnv();
    f.resident.add(1); f.resident.add(2);
    const gate = new PlayerLookGate(f.env);
    const got: boolean[] = [];
    expect(gate.request([1, 2], (sync) => got.push(sync))).toBe(true);
    expect(got).toEqual([true]);
    expect(f.pendingFetches.length).toBe(0);
    expect(f.timersLeft()).toBe(0);
    expect(gate.holding).toBe(false);
  });

  it('whole DATs hand every request over at once', () => {
    const f = fakeEnv({ wholeDats: true });
    const gate = new PlayerLookGate(f.env);
    let n = 0;
    gate.request([9], () => n++); gate.request([10], () => n++);
    expect(n).toBe(2);
    expect(f.pendingFetches.length).toBe(0);
  });

  it('holds a look whose files are missing, starts ONE fetch, and releases it when the closure lands', async () => {
    const f = fakeEnv();
    const gate = new PlayerLookGate(f.env);
    const got: boolean[] = [];
    expect(gate.request([1, 2], (sync) => got.push(sync))).toBe(false);
    expect(got).toEqual([]);
    expect(gate.holding).toBe(true);
    expect(f.pendingFetches.length).toBe(1);
    expect(f.pendingFetches[0].roots).toEqual([1, 2]);
    await f.landed();
    expect(got).toEqual([false]);
    expect(gate.holding).toBe(false);
    expect(f.timersLeft()).toBe(0); // the cap timer went with the release
    expect(gate.stats).toMatchObject({ requests: 1, ready: 1, readyAtCap: 0 });
  });

  it('releases at the cap when the files never land, and ignores the fetch that lands after it', async () => {
    const f = fakeEnv();
    const gate = new PlayerLookGate(f.env);
    let n = 0;
    gate.request([1], () => n++);
    f.tick(LOOK_GATE_CAP_MS - 1);
    expect(n).toBe(0);
    f.tick(1);
    expect(n).toBe(1);
    expect(gate.stats.readyAtCap).toBe(1);
    await f.landed();
    expect(n).toBe(1); // handed over once, not again on the late arrival
  });

  it('a failed fetch leaves the old look held until the cap', async () => {
    const f = fakeEnv();
    const gate = new PlayerLookGate(f.env);
    let n = 0;
    gate.request([1], () => n++);
    await f.failed();
    expect(n).toBe(0);
    expect(gate.holding).toBe(true);
    f.tick(LOOK_GATE_CAP_MS);
    expect(n).toBe(1);
  });

  it('a newer request replaces a pending one: only the latest is handed over, on its own files and its own cap', async () => {
    const f = fakeEnv();
    const gate = new PlayerLookGate(f.env);
    const got: string[] = [];
    gate.request([1], () => got.push('first'));
    f.tick(1000);
    gate.request([2], () => got.push('second'));
    expect(gate.stats.superseded).toBe(1);
    expect(f.timersLeft()).toBe(1); // the first request's cap timer was cleared, not left running beside the second's
    // the first fetch landing releases nothing: its gen is stale; the second's does
    f.resident.add(1);
    const [first, second] = f.pendingFetches.splice(0);
    first.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(got).toEqual([]);
    second.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(got).toEqual(['second']);
    // the first request's cap timer was cancelled by the second: nothing fires later
    f.tick(LOOK_GATE_CAP_MS * 2);
    expect(got).toEqual(['second']);
  });

  it('a newer request for already resident files is handed over at once and drops the pending one', () => {
    const f = fakeEnv();
    const gate = new PlayerLookGate(f.env);
    const got: string[] = [];
    gate.request([1], () => got.push('old'));
    f.resident.add(2);
    gate.request([2], () => got.push('new'));
    expect(got).toEqual(['new']);
    expect(gate.holding).toBe(false);
    expect(f.timersLeft()).toBe(0); // the replaced request's cap timer went with it
    f.tick(LOOK_GATE_CAP_MS * 2);
    expect(got).toEqual(['new']);
  });

  it('cancel drops a pending look and its timer', async () => {
    const f = fakeEnv();
    const gate = new PlayerLookGate(f.env);
    let n = 0;
    gate.request([1], () => n++);
    gate.cancel();
    expect(gate.holding).toBe(false);
    expect(f.timersLeft()).toBe(0);
    await f.landed();
    f.tick(LOOK_GATE_CAP_MS * 2);
    expect(n).toBe(0);
  });

  it('an ensure that throws leaves the look to the cap', () => {
    const f = fakeEnv();
    const throwing: GateEnv = { ...f.env, ensure: () => { throw new Error('no store'); } };
    const gate = new PlayerLookGate(throwing);
    let n = 0;
    expect(gate.request([1], () => n++)).toBe(false);
    f.tick(LOOK_GATE_CAP_MS);
    expect(n).toBe(1);
  });
});

describe('createOwnLookApplier: the own ObjDescEvent path in main.ts order', () => {
  interface Look { visualDescSequence: number; name: string }
  function harness() {
    const f = fakeEnv();
    const gate = new PlayerLookGate(f.env);
    const log: string[] = [];
    const state = { setup: 0x02000001 as number | null, last: -1, wanted: null as Look | null };
    const apply = createOwnLookApplier<Look>({
      setupId: () => state.setup,
      lastSequence: () => state.last,
      setLastSequence: (s) => { state.last = s; },
      isNewer: (a, b) => a > b,
      setWanted: (l) => { state.wanted = l; log.push(`wanted:${l.name}`); },
      rootsOf: (setupId, look) => [setupId, look.visualDescSequence],
      show: (look, setupId, held) => log.push(`show:${look.name}:${setupId.toString(16)}:${held ? 'held' : 'now'}`),
    }, gate);
    return { f, gate, log, state, apply };
  }

  it('a look whose files are resident shows at once, in the order wanted then show', () => {
    const h = harness();
    h.f.resident.add(0x02000001); h.f.resident.add(5);
    h.apply({ visualDescSequence: 5, name: 'a' });
    expect(h.log).toEqual(['wanted:a', 'show:a:2000001:now']);
    expect(h.state.last).toBe(5);
  });

  it('a look with files on the way is neither wanted nor shown until they land (the old look stays meanwhile, and so does the look a rebuild would draw)', async () => {
    const h = harness();
    h.apply({ visualDescSequence: 5, name: 'a' });
    expect(h.log).toEqual([]);
    expect(h.state.wanted).toBeNull();
    await h.f.landed();
    expect(h.log).toEqual(['wanted:a', 'show:a:2000001:held']);
  });

  it('an older or repeated sequence is dropped before anything is requested (the retail timestamp rule); -1 accepts the first', () => {
    const h = harness();
    h.f.resident.add(0x02000001); h.f.resident.add(5); h.f.resident.add(4);
    h.apply({ visualDescSequence: 5, name: 'a' });
    h.apply({ visualDescSequence: 4, name: 'older' });
    h.apply({ visualDescSequence: 5, name: 'same' });
    expect(h.log).toEqual(['wanted:a', 'show:a:2000001:now']);
  });

  it('no model, or no Setup, is no own look at all', () => {
    const h = harness();
    h.state.setup = null;
    h.apply({ visualDescSequence: 1, name: 'a' });
    h.state.setup = 0;
    h.apply({ visualDescSequence: 2, name: 'b' });
    expect(h.log).toEqual([]);
    expect(h.state.last).toBe(-1);
  });

  it('a Setup that changed (re-sent own CreateObject, relog) while the look was held drops it at the release', async () => {
    const h = harness();
    h.apply({ visualDescSequence: 5, name: 'a' });
    h.state.setup = 0x02000009;
    await h.f.landed();
    expect(h.log).toEqual([]);
  });

  it('a re-sent own CreateObject with the SAME Setup: the applier reset() drops it, so the look held for the old model never lands over the new one', async () => {
    const h = harness();
    h.apply({ visualDescSequence: 5, name: 'a' });
    expect(h.gate.holding).toBe(true);
    // the own CreateObject path (main.ts calls exactly this): same Setup, a fresh sequence baseline, and the held look dropped
    h.apply.reset();
    expect(h.state.last).toBe(-1);
    expect(h.gate.holding).toBe(false);
    await h.f.landed();
    expect(h.log).toEqual([]);
    expect(h.state.wanted).toBeNull();
    // and the same sequence number on the new model is accepted again, and shows
    h.f.resident.add(0x02000001); h.f.resident.add(5);
    h.apply({ visualDescSequence: 5, name: 'a2' });
    expect(h.log).toEqual(['wanted:a2', 'show:a2:2000001:now']);
  });

  it('without reset() the SAME-Setup re-send would let the held look show (the discriminating control for the reset above)', async () => {
    const h = harness();
    h.apply({ visualDescSequence: 5, name: 'a' });
    h.state.last = -1; // the re-send resets the baseline, the Setup is unchanged, and nothing cancels
    await h.f.landed();
    expect(h.log).toEqual(['wanted:a', 'show:a:2000001:held']);
  });

  it('two looks in a row: the first is never shown, the second shows when its files land', async () => {
    const h = harness();
    h.apply({ visualDescSequence: 5, name: 'a' });
    h.apply({ visualDescSequence: 6, name: 'b' });
    await h.f.landed();
    expect(h.log).toEqual(['wanted:b', 'show:b:2000001:held']);
    expect(h.state.wanted?.name).toBe('b');
  });
});
