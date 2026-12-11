/**
 * PERF.firefox-query-read-cost - the doorway occlusion rule polls `getQueryParameter` for every doorway it tracks, every frame.
 * Chromium answers that from shared memory; Firefox makes a synchronous round trip to its graphics process (measured on Windows Firefox
 * 162 against Edge 158 on one RTX 4080 SUPER, the real DoorwayQueries class: +2 ms a frame at 10 doorways, +3 at 20, +6 at 40, Edge 0).
 * The rule saves about 0.5 ms at the town view (perf-lab night, doorway-occlusion design spec), so there it costs more than it saves.
 * `queryReadsAreCheap` times the read once per context and main.ts builds the manager without a context when it is dear.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  DoorwayQueries, READ_COST_LIMIT_US, READ_PROBE_CALLS, READ_PROBE_TRIALS, doorwayQueryReadsCheap, queryReadsAreCheap,
} from '../packages/renderer/src/dreamweave/world/doorwayQuery.js';
import { FakeQueryGL } from './_harness/fakeQueryGl.js';

/** A fake context and a clock it advances: each read costs `usPerRead` microseconds (a function of the call number models a noisy stretch). */
function rig(usPerRead: number | ((call: number) => number)) {
  let t = 0;
  let calls = 0;
  const ctx = new FakeQueryGL();
  const read = ctx.getQueryParameter.bind(ctx);
  ctx.getQueryParameter = (q: unknown, pname: number) => {
    t += (typeof usPerRead === 'function' ? usPerRead(calls) : usPerRead) / 1000;
    calls++;
    return read(q, pname);
  };
  return { ctx, now: () => t, calls: () => calls };
}

function oneDraw(dq: DoorwayQueries, cam: THREE.Camera): { key: object } {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial());
  const key = {};
  dq.attach(key, mesh);
  dq.setOn(true);
  dq.beginFrame();
  dq.note(key);
  const a = [{} as never, {} as never, cam, {} as never, {} as never, {} as never] as const;
  mesh.onBeforeRender(...a);
  mesh.onAfterRender(...a);
  return { key };
}

describe('queryReadsAreCheap', () => {
  it('a read that costs a fraction of a microsecond (Chromium) is cheap', () => {
    const r = rig(0.1);
    expect(queryReadsAreCheap(r.ctx, r.now)).toBe(true);
  });

  it('a read that costs a round trip (Firefox, 110 us measured) is not', () => {
    const r = rig(110);
    expect(queryReadsAreCheap(r.ctx, r.now)).toBe(false);
  });

  it('the limit is per read: just under passes, just over fails', () => {
    const under = rig(READ_COST_LIMIT_US - 1);
    const over = rig(READ_COST_LIMIT_US + 1);
    expect(queryReadsAreCheap(under.ctx, under.now)).toBe(true);
    expect(queryReadsAreCheap(over.ctx, over.now)).toBe(false);
  });

  it('one noisy trial (a GC pause, a late frame) does not turn the rule off: the best trial decides', () => {
    const r = rig((call) => (call < READ_PROBE_CALLS ? 1000 : 0.1)); // the first trial reads at 1 ms each
    expect(queryReadsAreCheap(r.ctx, r.now)).toBe(true);
  });

  it('it takes READ_PROBE_TRIALS looks of READ_PROBE_CALLS reads', () => {
    const r = rig(110);
    queryReadsAreCheap(r.ctx, r.now);
    expect(r.calls()).toBe(READ_PROBE_TRIALS * READ_PROBE_CALLS);
  });

  it('a clock too coarse to see the cost (all zeros, as with fingerprint resistance) leaves the rule on', () => {
    const r = rig(110);
    expect(queryReadsAreCheap(r.ctx, () => 0)).toBe(true);
  });

  it('a context that throws leaves the rule on, and the probe query is deleted', () => {
    const ctx = new FakeQueryGL();
    ctx.getQueryParameter = () => { throw new Error('context lost'); };
    expect(queryReadsAreCheap(ctx, () => 0)).toBe(true);
    expect(ctx.deleted.length).toBe(1);
  });

  it('the probe leaves no query open and deletes the one it made', () => {
    const r = rig(0.1);
    queryReadsAreCheap(r.ctx, r.now);
    expect(r.ctx.openQueries).toBe(0);
    expect(r.ctx.made.length).toBe(1);
    expect(r.ctx.deleted.length).toBe(1);
  });
});

describe('doorwayQueryReadsCheap', () => {
  it('probes a context once and remembers the answer for the page\'s life', () => {
    const r = rig(110);
    expect(doorwayQueryReadsCheap(r.ctx, r.now)).toBe(false);
    const n = r.calls();
    expect(doorwayQueryReadsCheap(r.ctx, () => 0)).toBe(false); // a clock that would say "cheap" changes nothing: no second probe
    expect(r.calls()).toBe(n);
  });

  it('two contexts are probed separately', () => {
    const slow = rig(110);
    const fast = rig(0.1);
    expect(doorwayQueryReadsCheap(slow.ctx, slow.now)).toBe(false);
    expect(doorwayQueryReadsCheap(fast.ctx, fast.now)).toBe(true);
  });
});

describe('what main.ts builds from the answer: a manager with no context issues and reads nothing', () => {
  it('constructed with null (the dear-read branch) it is unsupported and a hooked draw issues no query', () => {
    const cam = new THREE.PerspectiveCamera();
    const dq = new DoorwayQueries(null, () => cam);
    const { key } = oneDraw(dq, cam);
    dq.poll();
    expect(dq.supported).toBe(false);
    expect(dq.stats.issued).toBe(0);
    expect(dq.stateOf(key)?.hidden).toBe(false);
  });

  it('constructed with a cheap context it is supported and issues the query (the control)', () => {
    const cam = new THREE.PerspectiveCamera();
    const dq = new DoorwayQueries(new FakeQueryGL(), () => cam);
    oneDraw(dq, cam);
    expect(dq.supported).toBe(true);
    expect(dq.stats.issued).toBe(1);
  });
});
