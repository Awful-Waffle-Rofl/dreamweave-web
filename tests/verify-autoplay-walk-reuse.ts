/**
 * Auto-play turn-on hitch, fix A: one walk, one straight-walk probe.
 *
 * The real Patrol (RoutineEngine + AgentApi.walkTo, noDrops and rolling as the auto-play profile sets them) over a real
 * dungeon landblock's collision (the dungeonNav / DungeonHost harness), 120 s of simulated play at the page's 10 Hz agent
 * tick. On reaching a doorway `passed` walked `here -> next doorway` with straightWalk, the route advanced, and `planLegs`
 * walked the identical `here -> aim` again in the same tick: 91% of planLegs' probes were repeats of a probe made earlier
 * in the same tick. The walk is now answered from a tick-scoped memo (StraightWalkMemo); nothing about the walk may change.
 *
 * The expected values below were captured from the code BEFORE the change (origin/main 26b33406) and are pinned as
 * numbers: the body's trajectory (an FNV hash of its position every sim step), the walks' outcomes, and the number of
 * calls that reached the collision probe. The trajectory and the outcomes must be identical; the probe-call count must be
 * lower by what the memo answered. Never compare the new code with itself here: a function against itself cannot fail.
 *
 * PathSearch's budget reads the wall clock, so two replays of the same inputs only agree under a logical clock: every
 * probe call advances `performance.now` by a fixed 1.5 ms, as the diagnosis harness did.
 */
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { straightWalk, type NavPoint, type NavProbe } from '../packages/renderer/src/agent/navPlanner.ts';
import { StraightWalkMemo, disksSignature, walkMemoOver } from '../packages/renderer/src/agent/straightWalkMemo.ts';
import { avoidDisks, type AvoidDisk } from '../packages/renderer/src/agent/portalAvoid.ts';
import { parseMapCoords } from '../packages/renderer/src/agent/AgentApi.ts';
import { loadCellGraph } from '../packages/renderer/src/agent/cellPath.ts';
import { dungeonPatrolPlan } from '../packages/renderer/src/dreamweave/autoplay/dungeonTour.ts';
import { buildAutoProfile } from '../packages/renderer/src/dreamweave/autoplay/profile.ts';
import { installRealHostPosition } from './_harness/patrolSim.ts';
import { DungeonHost } from './_harness/dungeonWalk.ts';
import { dungeonNav, type DungeonNav } from './_harness/dungeonNav.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

// ---- the memo itself (no DATs): a fake probe that counts what reaches it ----------------------------------------------

/** A straight corridor along +x from the origin, floor z 0, a wall at x = `wallX`: the probe stops at the wall. */
function corridor(wallX: number): { probe: NavProbe; calls: () => number } {
  let n = 0;
  const probe: NavProbe = (from, to) => {
    n++;
    const x = Math.min(to.x, wallX);
    return { x, y: to.y, z: 0 };
  };
  return { probe, calls: () => n };
}

/** A world signature that is a constant string (and counts how often it was asked). */
function sig(s: string): { fn: () => string; asked: () => number } {
  let n = 0;
  return { fn: () => { n++; return s; }, asked: () => n };
}

describe('StraightWalkMemo: answers only an identical walk, and only while it is active', () => {
  const from: NavPoint = { x: 1, y: 2, z: 0 };
  const to = { x: 7, y: 2 };

  it('an identical second walk is answered without touching the probe, with straightWalk\'s own answer', () => {
    const c = corridor(100);
    const memo = new StraightWalkMemo();
    memo.begin();
    const first = memo.walk(c.probe, from, to, sig('w').fn);
    const afterFirst = c.calls();
    expect(first).toBe(straightWalk(corridor(100).probe, from, to));
    expect(afterFirst).toBe(10); // 6 m in legs of 0.6 m
    expect(memo.walk(c.probe, from, to, sig('w').fn)).toBe(first);
    expect(c.calls()).toBe(afterFirst);
    expect(memo.hits).toBe(1);
  });

  it('a failed walk is remembered too, with the answer straightWalk gives', () => {
    const c = corridor(4); // wall at x 4: the walk to x 7 stops 3 m short
    const memo = new StraightWalkMemo();
    memo.begin();
    expect(memo.walk(c.probe, from, to, sig('w').fn)).toBe(straightWalk(corridor(4).probe, from, to));
    const n = c.calls();
    expect(n).toBeGreaterThan(0);
    expect(memo.walk(c.probe, from, to, sig('w').fn)).toBe(false);
    expect(c.calls()).toBe(n);
    expect(memo.hits).toBe(1);
  });

  it('any difference in the inputs misses and runs the walk, one field at a time', () => {
    const tiny = 1e-9;
    const base = { from: { x: 1, y: 2, z: 0 }, to: { x: 7, y: 2, z: 0, zTop: 2 } };
    const variants: Array<[string, { from: NavPoint; to: { x: number; y: number; z?: number; zTop?: number } }, string]> = [
      ['from.x', { from: { ...base.from, x: base.from.x + tiny }, to: base.to }, 'w'],
      ['from.y', { from: { ...base.from, y: base.from.y + tiny }, to: base.to }, 'w'],
      ['from.z', { from: { ...base.from, z: base.from.z + tiny }, to: base.to }, 'w'],
      ['to.x', { from: base.from, to: { ...base.to, x: base.to.x + tiny } }, 'w'],
      ['to.y', { from: base.from, to: { ...base.to, y: base.to.y + tiny } }, 'w'],
      ['to.z', { from: base.from, to: { ...base.to, z: base.to.z + tiny } }, 'w'],
      ['to.zTop', { from: base.from, to: { ...base.to, zTop: base.to.zTop + tiny } }, 'w'],
      ['to.zTop gone', { from: base.from, to: { x: base.to.x, y: base.to.y, z: base.to.z } }, 'w'],
      ['to.z gone', { from: base.from, to: { x: base.to.x, y: base.to.y } }, 'w'],
      ['the world signature', base, 'w2'],
    ];
    for (const [name, v, world] of variants) {
      const c = corridor(100);
      const memo = new StraightWalkMemo();
      memo.begin();
      memo.walk(c.probe, base.from, base.to, sig('w').fn);
      const n = c.calls();
      memo.walk(c.probe, v.from, v.to, sig(world).fn);
      expect(c.calls(), name).toBeGreaterThan(n);
      expect(memo.hits, name).toBe(0);
    }
  });

  it('negative zero is not zero (Object.is), and a NaN input matches only itself', () => {
    const c = corridor(100);
    const memo = new StraightWalkMemo();
    memo.begin();
    memo.walk(c.probe, { x: 0, y: 0, z: 0 }, { x: 3, y: 0 }, sig('w').fn);
    const n = c.calls();
    memo.walk(c.probe, { x: -0, y: 0, z: 0 }, { x: 3, y: 0 }, sig('w').fn);
    expect(c.calls()).toBeGreaterThan(n);
    expect(memo.hits).toBe(0);
    memo.walk(c.probe, { x: 0, y: 0, z: 0 }, { x: 3, y: 0 }, sig('w').fn);
    expect(memo.hits).toBe(1); // the first walk is still there
  });

  it('a different probe is a different walk', () => {
    const a = corridor(100), b = corridor(100);
    const memo = new StraightWalkMemo();
    memo.begin();
    memo.walk(a.probe, from, to, sig('w').fn);
    memo.walk(b.probe, from, to, sig('w').fn);
    expect(b.calls()).toBeGreaterThan(0);
    expect(memo.hits).toBe(0);
  });

  it('holds several walks of the tick: B, then C, then B again is answered', () => {
    const c = corridor(100);
    const memo = new StraightWalkMemo();
    memo.begin();
    const B = { x: 7, y: 2 }, C = { x: 9, y: 2 };
    memo.walk(c.probe, from, B, sig('w').fn);
    memo.walk(c.probe, from, C, sig('w').fn);
    const n = c.calls();
    expect(memo.walk(c.probe, from, B, sig('w').fn)).toBe(true);
    expect(c.calls()).toBe(n);
    expect(memo.hits).toBe(1);
  });

  it('keeps nothing between ticks: end() and begin() each empty it, and an inactive memo is a plain straightWalk', () => {
    const c = corridor(100);
    const memo = new StraightWalkMemo();
    const idle = sig('w');
    memo.walk(c.probe, from, to, idle.fn); // never begun
    const n = c.calls();
    memo.walk(c.probe, from, to, idle.fn);
    expect(c.calls()).toBe(2 * n); // both walked
    expect(idle.asked()).toBe(0); // and the world was never asked about
    memo.begin();
    memo.walk(c.probe, from, to, sig('w').fn);
    memo.end();
    memo.begin(); // the next tick
    memo.walk(c.probe, from, to, sig('w').fn);
    expect(c.calls()).toBe(4 * n); // walked again: n (idle) + n (idle) + n (tick 1) + n (tick 2)
    memo.end();
    memo.walk(c.probe, from, to, sig('w').fn); // after end()
    expect(c.calls()).toBe(5 * n);
    expect(memo.hits).toBe(0);
  });

  it('a wall that appears between two identical walks is seen (the world signature changed, so the walk runs again)', () => {
    let wallX = 100;
    let world = 'open';
    const probe: NavProbe = (_from, t) => ({ x: Math.min(t.x, wallX), y: t.y, z: 0 });
    const memo = new StraightWalkMemo();
    memo.begin();
    expect(memo.walk(probe, from, to, () => world)).toBe(true);
    wallX = 4; world = 'shut';
    expect(memo.walk(probe, from, to, () => world)).toBe(false);
    expect(memo.walk(probe, from, to, () => world)).toBe(false);
    expect(memo.hits).toBe(1); // only the third, identical to the second
  });

  it('a walk during which the world changed is not remembered', () => {
    let world = 'a';
    let n = 0;
    const probe: NavProbe = (_from, t) => { n++; if (n === 3) world = 'b'; return { x: t.x, y: t.y, z: 0 }; };
    const memo = new StraightWalkMemo();
    memo.begin();
    memo.walk(probe, from, to, () => world); // starts in 'a', the world turns 'b' on its third probe
    const after = n;
    world = 'a'; // back to what it read when that walk began: the walk (half in 'b') must not be what answers
    memo.walk(probe, from, to, () => world);
    expect(n).toBe(2 * after);
    memo.walk(probe, from, to, () => world); // this one was stable, so it is remembered
    expect(n).toBe(2 * after);
    expect(memo.hits).toBe(1);
  });
});

describe('disksSignature', () => {
  it('names every number of every disk exactly, in order', () => {
    expect(disksSignature([])).toBe('');
    expect(disksSignature([{ x: 1, y: 2, z: 3, r: 4 }])).toBe('1,2,3,4,;');
    expect(disksSignature([{ x: 1, y: 2, z: 3, r: 4, span: 5 }, { x: -0, y: 0.1, z: 3, r: 4 }])).toBe('1,2,3,4,5;-0,0.1,3,4,;');
  });

  it('two disk sets with any one number different, or in another order, differ', () => {
    const a = { x: 1, y: 2, z: 3, r: 4, span: 5 }, b = { x: 9, y: 8, z: 7, r: 6 };
    const base = disksSignature([a, b]);
    for (const k of ['x', 'y', 'z', 'r', 'span'] as const) expect(disksSignature([{ ...a, [k]: a[k] + 1e-9 }, b]), k).not.toBe(base);
    expect(disksSignature([b, a])).not.toBe(base);
    expect(disksSignature([a])).not.toBe(base);
    expect(disksSignature([{ x: 1, y: 2, z: 3, r: 4 }, b])).not.toBe(base);
  });
});

describe('walkMemoOver: the memo asks about the same disks the probe keeps out of (AgentApi wires both to one function)', () => {
  /** The wiring as AgentApi has it: a raw probe counting its calls, wrapped by avoidDisks over `disks`, and the memo over the same list. */
  function rig(): { disks: AvoidDisk[]; raw: () => number; probe: NavProbe; memo: StraightWalkMemo; world: () => string } {
    const disks: AvoidDisk[] = [];
    const c = corridor(1000);
    const allDisks = (): AvoidDisk[] => disks;
    const { memo, world } = walkMemoOver(allDisks);
    return { disks, raw: c.calls, probe: avoidDisks(c.probe, allDisks), memo, world };
  }
  const from: NavPoint = { x: 1, y: 2, z: 0 };
  const to = { x: 9, y: 2 };
  const onTheLine: AvoidDisk = { x: 5, y: 2, z: 0, r: 1 };

  it('nothing changed between the two walks: the second is a hit and the raw probe is not called again', () => {
    const r = rig();
    r.disks.push({ ...onTheLine });
    r.memo.begin();
    const first = r.memo.walk(r.probe, from, to, r.world);
    const n = r.raw();
    expect(first).toBe(false); // the disk stops the walk short: the probe really reads it
    expect(r.memo.walk(r.probe, from, to, r.world)).toBe(false);
    expect(r.raw()).toBe(n);
    expect(r.memo.hits).toBe(1);
  });

  const changes: Array<[string, (d: AvoidDisk[]) => void, boolean]> = [
    ['a disk appears on the line', (d) => { d.push({ ...onTheLine }); }, false],
    ['a disk moves off the line', (d) => { d[0] = { ...onTheLine, y: 40 }; }, true],
    ['a disk grows', (d) => { d[0] = { ...onTheLine, r: 1.5 }; }, false],
    ['a disk goes away', (d) => { d.length = 0; }, true],
  ];
  for (const [name, change, arrives] of changes) {
    it(`${name} between two identical walks in one tick: the second is a miss, the raw probe is called again, and it sees the change`, () => {
      const r = rig();
      if (name !== 'a disk appears on the line') r.disks.push({ ...onTheLine });
      r.memo.begin();
      r.memo.walk(r.probe, from, to, r.world);
      const n = r.raw();
      change(r.disks);
      const second = r.memo.walk(r.probe, from, to, r.world);
      expect(r.raw()).toBeGreaterThan(n);
      expect(r.memo.hits).toBe(0);
      expect(second).toBe(arrives); // and the answer is the one the changed disks give
    });
  }

  it('a disk that changes while a walk runs: that walk is not remembered, so the next identical walk runs too', () => {
    const r = rig();
    r.memo.begin();
    let calls = 0;
    const flaky: NavProbe = (a, b) => { if (++calls === 3) r.disks.push({ x: 50, y: 50, z: 0, r: 1 }); return r.probe(a, b); };
    r.memo.walk(flaky, from, to, r.world);
    const n = calls;
    r.memo.walk(flaky, from, to, r.world);
    expect(calls).toBeGreaterThan(n);
    expect(r.memo.hits).toBe(0);
  });
});

describe('StraightWalkMemo.step: a tick is bracketed, and nothing outlives it, even when the walk step throws', () => {
  const from: NavPoint = { x: 1, y: 2, z: 0 };
  const to = { x: 7, y: 2 };

  it('inside step an identical walk is a hit; the value of the step is returned', () => {
    const c = corridor(100);
    const memo = new StraightWalkMemo();
    const out = memo.step(() => { memo.walk(c.probe, from, to, sig('w').fn); const n = c.calls(); memo.walk(c.probe, from, to, sig('w').fn); return [n, c.calls()]; });
    expect(out[1]).toBe(out[0]);
    expect(memo.hits).toBe(1);
  });

  it('after a step that returns, an identical walk is not answered from it (it is a plain straightWalk, the world never asked)', () => {
    const c = corridor(100);
    const memo = new StraightWalkMemo();
    memo.step(() => memo.walk(c.probe, from, to, sig('w').fn));
    const n = c.calls();
    const idle = sig('w');
    memo.walk(c.probe, from, to, idle.fn);
    expect(c.calls()).toBe(2 * n);
    expect(idle.asked()).toBe(0);
    expect(memo.hits).toBe(0);
  });

  it('after a step that throws, the error is rethrown and the memo is empty and inactive: nothing is answered from the failed tick', () => {
    const c = corridor(100);
    const memo = new StraightWalkMemo();
    expect(() => memo.step(() => { memo.walk(c.probe, from, to, sig('w').fn); throw new Error('host failed mid-step'); })).toThrow('host failed mid-step');
    const n = c.calls();
    const idle = sig('w');
    memo.walk(c.probe, from, to, idle.fn);
    memo.walk(c.probe, from, to, idle.fn);
    expect(c.calls()).toBe(3 * n); // the failed tick's walk, then two plain walks
    expect(idle.asked()).toBe(0);
    expect(memo.hits).toBe(0);
  });

  it('a read outside any step never hits, however often it repeats', () => {
    const c = corridor(100);
    const memo = new StraightWalkMemo();
    for (let i = 0; i < 3; i++) memo.walk(c.probe, from, to, sig('w').fn);
    expect(c.calls()).toBe(3 * 10);
    expect(memo.hits).toBe(0);
  });
});

// ---- the real Patrol, real dungeons, real collision ------------------------------------------------------------------

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

const START: Record<number, { cell: number; x: number; y: number; z: number }> = {
  0x0280: { cell: 0x0280041c, x: 60, y: -90, z: 0.005 },
  0x00d1: { cell: 0x00d10e92, x: 160, y: -150, z: -2.91085 },
};

interface Replay {
  hash: number;
  walks: number;
  walksOk: number;
  walkHash: number;
  probeCalls: number;
}

const fnv = (arr: number[]): number => { let h = 2166136261; for (const v of arr) { h ^= v & 0xffffffff; h = Math.imul(h, 16777619) >>> 0; } return h >>> 0; };
const strHash = (s: string): number => fnv([...s].map((c) => c.charCodeAt(0)));

/** Counts the calls that reach the collision probe, and advances the logical clock on each. */
class CountingHost extends DungeonHost {
  calls = 0;
  private counted: NavProbe | null = null;
  override get navProbe(): NavProbe {
    if (this.counted) return this.counted;
    const base = super.navProbe!;
    this.counted = (from, to) => { this.calls++; logical += 1.5; return base(from, to); };
    return this.counted;
  }
}

let logical = 0;

async function replay(nav: DungeonNav, lb: number, speedTag: string, simMs: number): Promise<Replay> {
  const lbId = ((lb << 16) | 0xffff) >>> 0;
  const st = START[lb];
  const portal = openDat(DAT_PATHS.portal), cell = openDat(DAT_PATHS.cell);
  const g = loadCellGraph(cell, portal, lbId);
  const plan = dungeonPatrolPlan(g, st.cell, { x: st.x, y: st.y, z: st.z }, []);
  if ('refused' in plan) throw new Error(`tour refused (${speedTag}): ${plan.refused}`);
  const host = new CountingHost(nav, { portal, cell }, lbId, { rooms: true });
  const profile = buildAutoProfile({ items: [{ name: 'Yaoji', id: 0x50000301 }], consumables: [], unexamined: [] } as never, plan.route);
  const traj: number[] = [];
  const walks: Array<{ ok: boolean; msg: string; start: number; end: number }> = [];
  const realNow = performance.now.bind(performance);
  logical = 0;
  (performance as { now: () => number }).now = () => logical;
  // Only the timers and Date are faked: faking performance.now would freeze PathSearch's budget (the logical clock stands in).
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    let stopAt: (() => void) | null = null;
    await host.run(st.cell, { x: st.x, y: st.y, z: st.z }, async (api) => {
      api.routine.routeNoDrops = true;
      const real = api.walkTo.bind(api);
      vi.spyOn(api, 'walkTo').mockImplementation(async (t, o) => {
        void parseMapCoords(String(t));
        const start = host.t;
        const r = await real(t, o);
        walks.push({ ok: r.ok, msg: r.message.split('\n')[0].slice(0, 90), start, end: host.t });
        return r;
      });
      installRealHostPosition(host);
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => { resolveDone = r; });
      api.routine.start(profile, 'player');
      stopAt = resolveDone;
      await done;
      api.routine.stop();
      return { ok: true, message: 'replay done' };
    }, {
      maxMs: simMs + 5000,
      each: () => {
        traj.push(Math.round(host.me.x * 1e4), Math.round(host.me.y * 1e4), Math.round(host.me.z * 1e4), host.keys.has('KeyW') ? 1 : 0);
        if (host.t >= simMs && stopAt) { const f = stopAt; stopAt = null; f(); }
      },
    });
  } finally {
    log.mockRestore();
    vi.useRealTimers();
    (performance as { now: () => number }).now = realNow;
    host.dispose();
  }
  return {
    hash: fnv(traj),
    walks: walks.length,
    walksOk: walks.filter((w) => w.ok).length,
    walkHash: strHash(walks.map((w) => `${w.ok ? 1 : 0}|${w.msg}|${w.start}|${w.end}`).join('\n')),
    probeCalls: host.calls,
  };
}

/**
 * Golden values from origin/main 26b33406 (the walk run twice per doorway advance): hash, walks and walkHash are the
 * old code's; `oldProbeCalls` is what the old code sent to the collision probe, `probeCalls` what the memo leaves.
 */
const GOLDEN: Record<string, { lb: number; speed: number; hash: number; walks: number; walksOk: number; walkHash: number; oldProbeCalls: number; probeCalls: number }> = {
  '0x0280 speed 6': { lb: 0x0280, speed: 6, hash: 2686882469, walks: 17, walksOk: 16, walkHash: 3537872845, oldProbeCalls: 4616, probeCalls: 3517 },
  '0x00d1 speed 6': { lb: 0x00d1, speed: 6, hash: 3356928194, walks: 21, walksOk: 20, walkHash: 3341353670, oldProbeCalls: 3558, probeCalls: 2130 },
  '0x0280 speed 4': { lb: 0x0280, speed: 4, hash: 4285602506, walks: 11, walksOk: 10, walkHash: 2010255451, oldProbeCalls: 3239, probeCalls: 2277 },
  '0x00d1 speed 4': { lb: 0x00d1, speed: 4, hash: 3801056134, walks: 14, walksOk: 13, walkHash: 2166527359, oldProbeCalls: 2690, probeCalls: 1709 },
};

describe.skipIf(!haveDat)('the real Patrol walks the same road with fewer probes (DATs needed: skipped without them)', () => {
  const navs = new Map<string, DungeonNav>();
  beforeAll(async () => {
    for (const [name, gold] of Object.entries(GOLDEN)) {
      navs.set(name, await dungeonNav(((gold.lb << 16) | 0xffff) >>> 0, { statics: true, bodySpeed: gold.speed }));
    }
  }, 300_000);
  afterAll(() => { navs.clear(); });

  for (const [name, gold] of Object.entries(GOLDEN)) {
    it(`${name}: 120 s of Patrol, same trajectory, same walks, fewer probes`, async () => {
      const r = await replay(navs.get(name)!, gold.lb, name, 120_000);
      if (process.env.WALKFIX_CAPTURE) console.info(`CAPTURE ${name} ${JSON.stringify(r)}`);
      expect({ hash: r.hash, walks: r.walks, walksOk: r.walksOk, walkHash: r.walkHash }).toEqual({ hash: gold.hash, walks: gold.walks, walksOk: gold.walksOk, walkHash: gold.walkHash });
      expect(r.probeCalls).toBe(gold.probeCalls);
      expect(r.probeCalls).toBeLessThan(gold.oldProbeCalls);
    }, 300_000);
  }
});
