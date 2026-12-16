/**
 * C1b-3e-3 (review of #686): `world/OwnLookFiles` - the host asks again for what it drew from the own look once the look's streamed files land, and only for the look still worn.
 * No three: plain deferred promises stand in for the closure.
 */
import { describe, expect, it } from 'vitest';
import { createOwnLookFilesWatcher, type OwnLookNow } from '../packages/renderer/src/world/OwnLookFiles.js';

function deferred() {
  let resolve!: () => void, reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

function rig(opts: { resident?: boolean } = {}) {
  const lookA = { name: 'A' }, lookB = { name: 'B' };
  const state: { now: OwnLookNow | null; resident: boolean } = { now: { look: lookA, setupId: 1, roots: [10, 11] }, resident: opts.resident ?? false };
  const ensures: Array<ReturnType<typeof deferred>> = [];
  let landed = 0;
  const watch = createOwnLookFilesWatcher({
    current: () => state.now,
    resident: () => state.resident,
    ensure: () => { const d = deferred(); ensures.push(d); return d.promise; },
    landed: () => { landed++; },
  });
  return { state, ensures, watch, lookA, lookB, landed: () => landed };
}

describe('own look files landing (streamed DATs)', () => {
  it('nothing is fetched or asked again when the look is already resident', async () => {
    const r = rig({ resident: true });
    r.watch();
    await flush();
    expect(r.ensures.length).toBe(0);
    expect(r.landed()).toBe(0);
  });

  it('a look with missing files is fetched once, and the host is asked again exactly once when they land', async () => {
    const r = rig();
    r.watch();
    expect(r.ensures.length).toBe(1);
    expect(r.landed()).toBe(0); // not before the files land
    r.ensures[0].resolve();
    await flush();
    expect(r.landed()).toBe(1);
  });

  it('a newer look, another Setup or the end of the session replaces the watched look: it is not asked again', async () => {
    for (const change of ['look', 'setup', 'ended'] as const) {
      const r = rig();
      r.watch();
      if (change === 'look') r.state.now = { look: r.lookB, setupId: 1, roots: [10] };
      else if (change === 'setup') r.state.now = { look: r.lookA, setupId: 2, roots: [10] };
      else r.state.now = null;
      r.ensures[0].resolve();
      await flush();
      expect(r.landed(), change).toBe(0);
    }
  });

  it('a failed fetch leaves the figure as drawn: no retry, no ask (parity with fdf0e334 rebuildOnArrival: "failed fetch: stays as built")', async () => {
    const r = rig();
    r.watch();
    r.ensures[0].reject(new Error('net'));
    await flush();
    expect(r.ensures.length).toBe(1);
    expect(r.landed()).toBe(0);
  });
});
