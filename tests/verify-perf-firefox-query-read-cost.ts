/**
 * PERF.firefox-query-read-cost - the doorway occlusion rule polls `getQueryParameter` for every doorway it tracks, every frame.
 * Chromium answers that from shared memory; Firefox makes a synchronous round trip to its graphics process (measured on Windows Firefox
 * 162 against Edge 158 on one RTX 4080 SUPER, the real DoorwayQueries class: +2 ms a frame at 10 doorways, +3 at 20, +6 at 40, Edge 0).
 * The rule saves about 0.5 ms at the town view (perf-lab night, doorway-occlusion design spec), so there it costs more than it saves.
 * `queryReadsAreCheap` times the read once per context and main.ts builds the manager without a context when it is dear.
 */
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  DoorwayQueries, READ_COST_LIMIT_US, READ_PROBE_CALLS, READ_PROBE_TRIALS, chooseDoorwayQueries, doorwayQueryReadsCheap, queryReadsAreCheap, queryRuleForced,
} from '../packages/renderer/src/dreamweave/world/doorwayQuery.js';
import { FakeQueryGL } from './_harness/fakeQueryGl.js';
import type { QueryGL } from '../packages/renderer/src/dreamweave/world/doorwayQuery.js';
import { perfSwitchExplicitOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';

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

describe('a probe that could not run is not remembered (a lost context, no query, another tool\'s query open)', () => {
  it('createQuery returning null reads as cheap this time and is probed again next time', () => {
    const r = rig(110);
    const make = r.ctx.createQuery.bind(r.ctx);
    const begin = r.ctx.beginQuery.bind(r.ctx);
    const read = r.ctx.getQueryParameter.bind(r.ctx);
    // A real context with no query to give is silent: calls on null are GL errors, not throws, and cost nothing.
    r.ctx.createQuery = () => null;
    r.ctx.beginQuery = () => undefined;
    r.ctx.getQueryParameter = () => null;
    expect(doorwayQueryReadsCheap(r.ctx, r.now)).toBe(true);
    expect(r.calls()).toBe(0);
    r.ctx.createQuery = make;
    r.ctx.beginQuery = begin;
    r.ctx.getQueryParameter = read;
    expect(doorwayQueryReadsCheap(r.ctx, r.now)).toBe(false); // a real probe ran now and is remembered
    expect(doorwayQueryReadsCheap(r.ctx, () => 0)).toBe(false);
  });

  it('a lost context reads as cheap this time and is probed again after it comes back', () => {
    const r = rig(110);
    let lost = true;
    (r.ctx as unknown as { isContextLost: () => boolean }).isContextLost = () => lost;
    expect(doorwayQueryReadsCheap(r.ctx, r.now)).toBe(true);
    expect(r.calls()).toBe(0); // nothing was read on a lost context
    lost = false;
    expect(doorwayQueryReadsCheap(r.ctx, r.now)).toBe(false);
  });

  it('another tool\'s query holding the slot reads as cheap this time and is probed again later', () => {
    const r = rig(110);
    r.ctx.foreignActive = r.ctx.ANY_SAMPLES_PASSED;
    expect(doorwayQueryReadsCheap(r.ctx, r.now)).toBe(true);
    expect(r.ctx.begins).toBe(0);
    r.ctx.foreignActive = 0;
    expect(doorwayQueryReadsCheap(r.ctx, r.now)).toBe(false);
  });
});

describe('queryRuleForced: what forces the rule on whatever the probe says', () => {
  it('the debug override true forces it, in any URL', () => {
    expect(queryRuleForced('', false, true)).toBe(true);
    expect(queryRuleForced('?doorwayquery=0', true, true)).toBe(true);
  });
  it('no override and no URL switch does not', () => {
    expect(queryRuleForced('', true, null)).toBe(false);
    expect(queryRuleForced('', false, false)).toBe(false);
  });
  it('?doorwayquery=1 (and the other ON spellings) forces it where URL overrides are honoured, and not on a deployed page', () => {
    for (const v of ['1', 'true', 'on', 'YES']) expect(queryRuleForced(`?x=1&doorwayquery=${v}`, true, null)).toBe(true);
    expect(queryRuleForced('?doorwayquery=1', false, null)).toBe(false);
  });
  it('?doorwayquery=0 never forces it, and another switch\'s =1 does not either', () => {
    expect(queryRuleForced('?doorwayquery=0', true, null)).toBe(false);
    expect(queryRuleForced('?doorwayquerydry=1&doorwayqueryproxy=1', true, null)).toBe(false);
    expect(perfSwitchExplicitOn('doorwayquery', '?doorwayquery=', true)).toBe(false);
  });
});

describe('chooseDoorwayQueries: the wiring decision main.ts makes every world frame', () => {
  const cam = new THREE.PerspectiveCamera();
  const camera = () => cam;
  const dear = () => false;
  const cheap = () => true;

  it('cheap reads, not forced: a manager with the context (Chromium, unchanged)', () => {
    const p = chooseDoorwayQueries(null, new FakeQueryGL(), camera, false, cheap);
    expect(p.usesGl).toBe(true);
    expect(p.queries.supported).toBe(true);
    expect(p.rebuilt).toBe(true);
    expect(p.dear).toBe(false);
  });

  it('dear reads, not forced: a manager with no context that issues nothing (Firefox)', () => {
    const p = chooseDoorwayQueries(null, new FakeQueryGL(), camera, false, dear);
    expect(p.usesGl).toBe(false);
    expect(p.queries.supported).toBe(false);
    expect(p.dear).toBe(true);
  });

  it('dear reads, forced: a manager with the context, and the probe is never run', () => {
    const probe = vi.fn(dear);
    const p = chooseDoorwayQueries(null, new FakeQueryGL(), camera, true, probe);
    expect(p.usesGl).toBe(true);
    expect(p.queries.supported).toBe(true);
    expect(p.dear).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it('F1: built gated on the first frame, a later override replaces it with a manager that has the context, and disposes the old one', () => {
    const ctx = new FakeQueryGL();
    const first = chooseDoorwayQueries(null, ctx, camera, false, dear);
    const dispose = vi.spyOn(first.queries, 'dispose');
    const later = chooseDoorwayQueries(first, ctx, camera, true, dear);
    expect(later.rebuilt).toBe(true);
    expect(later.queries).not.toBe(first.queries);
    expect(later.queries.supported).toBe(true);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('the force going away in a browser where reads are dear puts the context-less manager back', () => {
    const ctx = new FakeQueryGL();
    const forced = chooseDoorwayQueries(null, ctx, camera, true, dear);
    const back = chooseDoorwayQueries(forced, ctx, camera, false, dear);
    expect(back.rebuilt).toBe(true);
    expect(back.queries.supported).toBe(false);
    expect(back.dear).toBe(true);
  });

  it('nothing changing builds nothing: the same manager comes back in every steady state', () => {
    const ctx = new FakeQueryGL();
    for (const [forced, probe] of [[false, cheap], [true, cheap], [false, dear], [true, dear]] as const) {
      const a = chooseDoorwayQueries(null, ctx, camera, forced, probe);
      const b = chooseDoorwayQueries(a, ctx, camera, forced, probe);
      expect(b.queries).toBe(a.queries);
      expect(b.rebuilt).toBe(false);
      expect(b.dear).toBe(false);
    }
  });

  it('cheap reads and a force on and off keeps one manager (a Chromium perf tool toggling the override does not rebuild)', () => {
    const ctx = new FakeQueryGL();
    const a = chooseDoorwayQueries(null, ctx, camera, false, cheap);
    const b = chooseDoorwayQueries(a, ctx, camera, true, cheap);
    const c = chooseDoorwayQueries(b, ctx, camera, false, cheap);
    expect(b.queries).toBe(a.queries);
    expect(c.queries).toBe(a.queries);
  });

  it('with the real probe on a slow context: gated, then forced, then released', () => {
    const slow = rig(110);
    const probe = (g: QueryGL & object) => doorwayQueryReadsCheap(g, slow.now);
    const a = chooseDoorwayQueries(null, slow.ctx, camera, false, probe);
    expect(a.usesGl).toBe(false);
    const b = chooseDoorwayQueries(a, slow.ctx, camera, true, probe);
    expect(b.usesGl).toBe(true);
    const c = chooseDoorwayQueries(b, slow.ctx, camera, false, probe);
    expect(c.usesGl).toBe(false);
  });
});

describe('the probe\'s resolution under a 1 ms clock (documented in doorwayQuery.ts)', () => {
  it('a floor-quantised 1 ms clock calls 110 us dear and 0.1 us cheap, the two cases that matter', () => {
    const quant = (r: { now: () => number }) => () => Math.floor(r.now());
    const slow = rig(110);
    const fast = rig(0.1);
    expect(queryReadsAreCheap(slow.ctx, quant(slow))).toBe(false);
    expect(queryReadsAreCheap(fast.ctx, quant(fast))).toBe(true);
  });
});
