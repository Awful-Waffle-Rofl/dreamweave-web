/**
 * The strict executor with the playbook's `leverDoors` (executor.ts runLever, tools/playtest/lever-doors.ts): a walk or a trip that ends stuck at a door only a lever opens works
 * the lever and goes on, as normal play. Fake shard, fake agent (tests/_harness/leverWorld.ts), fake clock; no browser, no server, no daemon.
 *
 * Rule 7 of the task: the step's own walk resumes after the lever, each stuck reason names the door by guid and name in the failure text, and a lever step is neither a fallback nor
 * a skip (the guide is `pass`, not `wired`). A run without the map, a plain run, and a stop that is not lever-only behave exactly as before.
 */
import { describe, expect, it } from 'vitest';
import { openerDoorGuids } from '../tools/playtest/lever-doors.ts';
import { OPENER_WALK_MS } from '../tools/playtest/lever-doors.ts';
import { exitFor, runBatch, runChain, runPlan, type ChainSpec, type ExecPorts } from '../tools/playtest/executor.ts';
import type { LeverDoorMap } from '../tools/playtest/playbook.ts';
import type { Action, Plan, PlannedStep } from '../tools/playtest/planner.ts';
import { renderSummary, buildReport, type GuideRecord } from '../tools/playtest/report.ts';
import { EXIT } from '../tools/playtest/runner-core.ts';
import type { ReplyStatus, ShardResult } from '../tools/playtest/shard-control.ts';
import { hex, LeverWorld } from './_harness/leverWorld.ts';
import type { TravelBlocker, TravelOutcome } from '../packages/renderer/src/dreamweave/autoplay/travelController.ts';
import { parseTravelText, travelOutput } from '../tools/ac-agent/tools.ts';
import { travelAnswer } from '../tools/playtest/session.ts';

const G = 0x70000001, S1 = 0x70000010;
const SHA = '0123456789abcdef';
const res = (verb: string, status: ReplyStatus, reason: string | null = null, kv: Record<string, string> = {}): ShardResult => ({ seq: 'g1', verb, status, reason, kv, lines: [] });

class Shard {
  sent: string[] = [];
  done = new Set<string>();
  required: string[] = [];
  call = async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
    this.sent.push([verb, ...args].join(' '));
    const a = args.map(String);
    switch (verb) {
      case 'ping': return res('ping', 'OK', null, { v: '1', guides: '5', guidesSha: SHA });
      case 'navto': return res('navto', 'OK', null, { cell: '1', steps: '3' });
      case 'snapshot': return res('snapshot-stamps', 'OK', null, { stamps: '' });
      case 'assert':
        if (a[0] === 'step') return res('assert-step', this.done.has(a[2]) === (a[3] === 'done') ? 'PASS' : 'FAIL');
        if (a[0] === 'guide') return res('assert-guide', this.required.every((s) => this.done.has(s)) ? 'PASS' : 'FAIL');
        return res('assert', 'ERR', 'badargs');
      default: return res(verb, 'OK');
    }
  };
  until = async (verb: string, args: readonly (string | number)[]): Promise<ShardResult> => this.call(verb, args);
  recentChat = (): string[] => [];
}

/** What the page's follower puts on a failed trip's `blocker` when it ended stuck at a lever door. */
const tripBlocker: TravelBlocker = { kind: 'lever-only', doors: [{ guid: G, name: 'Iron Door' }] };

interface Rig { shard: Shard; world: LeverWorld; agent: Record<string, unknown>; ports: ExecPorts; trips: string[] }

/** One shut lever door G (named "Iron Door", reset 30 s) with one switch S1 that opens it. `Edda` and the trip are blocked while G is shut. */
function rig(): Rig {
  const shard = new Shard();
  const world = new LeverWorld();
  world.addDoor(G, 'Iron Door', 30);
  world.addOpener({ guid: S1, kind: 'use', toggles: [G] });
  world.blocks.set('Edda', [G]);
  const trips: string[] = [];
  const agent: Record<string, unknown> = {
    walkTo: world.walkTo, walkToPoint: world.walkToPoint, doorOpen: world.doorOpen, inView: world.inView,
    use: async (t: string) => { if (t === 'Edda') { world.calls.push('use Edda'); shard.done.add('s0'); return { ok: true, text: 'done' }; } return world.use(t); },
    give: async () => ({ ok: true, text: 'done' }), attack: async () => ({ ok: true, text: 'done' }), waitChat: async () => ({ ok: true, text: '' }),
    // The real chain from the page's TravelOutcome to the port: travelOutput (ac_travel's tool output), parseTravelText and travelAnswer (session.ts).
    travel: async () => {
      world.calls.push('travel');
      const open = world.isOpen(G);
      trips.push(open ? 'arrived' : 'stuck');
      const raw: TravelOutcome = open
        ? { result: 'arrived', reason: null, stepsDone: 3, elapsedMs: 1000, lastStep: null, detail: 'arrived' }
        : { result: 'failed', reason: 'stuck', stepsDone: 1, elapsedMs: 1000, lastStep: null, detail: 'no way on at step 2', blocker: tripBlocker };
      const o = travelOutput(raw);
      return travelAnswer(o, parseTravelText(o.text));
    },
    pickUp: async () => ({ ok: true, text: 'ok' }), autoplay: async () => ({ ok: true }), loot: async () => ({ ok: true }), scene: async () => null, equip: async () => ({ ok: true, text: 'ok' }), characterSheet: async () => '',
  };
  const ports = { control: shard, agent, log: () => undefined, now: () => world.now, sleep: async (ms: number) => { world.now += ms; }, dumpFailure: async () => null } as unknown as ExecPorts;
  return { shard, world, agent, ports, trips };
}

const shardAct = (verb: string): Action => ({ kind: 'shard', verb });
const stepOf = (id: string, actions: Action[]): PlannedStep => ({
  id, idx: 0, mode: 'real', optional: false, actions,
  pre: { kind: 'step', guideId: 'P', stepId: id, state: 'notdone' }, post: { kind: 'step', guideId: 'P', stepId: id, state: 'done' },
});
const SETUP: Action[] = [shardAct('reset quests P'), shardAct('reset inv'), shardAct('track P'), shardAct('goto step P s0')];
const planOf = (steps: PlannedStep[]): Plan => ({ guideId: 'P', tier: 'A', mode: 'full', notes: [], setup: SETUP, steps: steps.map((s, i) => ({ ...s, idx: i })), final: { kind: 'guide', guideId: 'P', state: 'complete' } });
const useEdda: Action = { kind: 'agent', op: 'walkUse', target: { wcid: 11, name: 'Edda' } };
const MAP: LeverDoorMap = { [G]: { wcid: 5, reset: 30, openers: [{ guid: S1, wcid: 1001, kind: 'use', cell: 0x01d20114, x: 10, y: 10, z: -6, via: [] }], skipped: 0 } };

describe('strict walk through a lever door', () => {
  it('a switch out of view is walked to by its point, and the port is given the longer time limit', async () => {
    const r = rig();
    r.world.addOpener({ guid: S1, kind: 'use', toggles: [G], at: { cell: 0x01d20114, x: 10, y: 10, z: -6 } });
    r.world.hidden.add(S1);
    await runPlan(planOf([stepOf('s0', [useEdda])]), r.ports, { strict: true, retries: 0, leverDoors: MAP });
    expect(r.world.pointLimits).toEqual([OPENER_WALK_MS]);
    expect(r.world.acts).toContain(`use ${hex(S1)}`);
  });

  /** Switches out of view, each toggling what is listed, with the door out of view too. */
  const farSwitches = (toggles: number[][]): { r: Rig; map: LeverDoorMap } => {
    const r = rig();
    r.world.hidden.add(G);
    const openers = toggles.map((t, i) => {
      const guid = 0x70000030 + i, at = { cell: 0x01d20114, x: 30 + i, y: 10, z: -6 };
      r.world.addOpener({ guid, kind: 'use', toggles: t, at });
      r.world.hidden.add(guid);
      return { guid, wcid: 1001, kind: 'use' as const, ...at, via: [] };
    });
    return { r, map: { [G]: { wcid: 5, reset: 30, openers, skipped: 0 } } };
  };

  it('a dead far switch: the next stop at the same door tries the other switch', async () => {
    const { r, map } = farSwitches([[], [G]]);
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), r.ports, { strict: true, retries: 0, leverDoors: map });
    expect(rec.failure).toBeNull();
    expect(r.world.acts.filter((c) => c.startsWith('use #'))).toEqual([`use ${hex(0x70000030)}`, `use ${hex(0x70000031)}`]);
  });

  it('a door no swing was ever seen for ends as noswing, not timed-door', async () => {
    const { r, map } = farSwitches([[]]);
    // Back at the step's own walk, the switch is out of view again.
    r.world.onWalk = (t, w) => { if (t === 'Edda') w.hidden.add(0x70000030); };
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), r.ports, { strict: true, retries: 0, leverDoors: map });
    expect(rec.failure?.reason).toMatch(/^stuck:noswing: "Iron Door" .*the walk was stopped at this lever door 3 times .*the door was never seen open/);
    expect(rec.failure?.reason).not.toContain('it was opened');
  });

  /** Two steps that each walk to Edda: using her ends the step, shuts the door again and then does `between`. */
  const twoSteps = async (r: Rig, map: LeverDoorMap, between: () => void) => {
    const use = r.agent.use as (t: string) => Promise<{ ok: boolean; text: string }>;
    let n = 0;
    r.agent.use = async (t: string) => {
      if (t !== 'Edda') return use(t);
      r.shard.done.add(`s${n++}`);
      r.world.doors.get(G)!.open = false;
      between();
      return { ok: true, text: 'done' };
    };
    r.shard.required = ['s0', 's1'];
    return runPlan(planOf([stepOf('s0', [useEdda]), stepOf('s1', [useEdda])]), r.ports, { strict: true, retries: 0, leverDoors: map });
  };
  const S_FIRST = 0x70000030, S_SECOND = 0x70000031;

  it('the next step starts with the first opener again: what one step saw of a switch is not carried over', async () => {
    const { r, map } = farSwitches([[], [G]]);
    // The door comes into view with the second switch, so that one is confirmed and the first alone is doubted.
    r.world.onWalk = (t, w) => { if (t === hex(G) && w.isOpen(G)) w.hidden.delete(G); };
    const use = r.agent.use as (t: string) => Promise<{ ok: boolean; text: string }>;
    r.agent.use = async (t: string) => { const a = await use(t); if (t === hex(S_SECOND)) r.world.hidden.delete(G); return a; };
    await twoSteps(r, map, () => { for (const g of [G, S_FIRST, S_SECOND]) r.world.hidden.add(g); });
    expect(r.world.acts.filter((c) => c.startsWith('use #'))).toEqual([S_FIRST, S_SECOND, S_FIRST, S_SECOND].map((g) => `use ${hex(g)}`));
  });

  it('a swing seen in one step does not turn the next step\'s noswing into timed-door', async () => {
    const { r, map } = farSwitches([[G]]);
    r.world.hidden.delete(G);
    r.world.onWalk = (t, w) => { if (t === 'Edda') w.hidden.add(S_FIRST); };
    const rec = await twoSteps(r, map, () => { r.world.openers.get(S_FIRST)!.toggles = []; r.world.hidden.add(G); r.world.hidden.add(S_FIRST); });
    expect(rec.failure).toMatchObject({ step: 's1', reason: expect.stringMatching(/^stuck:noswing:/) });
  });

  it('walk stopped lever-only: the switch is walked to and Used, the doorway walked to, then the step\'s OWN walk to Edda resumes and the Use of Edda lands; a pass, not wired', async () => {
    const { shard, world, ports } = rig();
    shard.required = ['s0'];
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { strict: true, retries: 0, leverDoors: MAP });
    expect(rec).toMatchObject({ result: 'pass', classification: null, failure: null });
    expect(rec.fallbackSteps ?? []).toEqual([]);
    expect(world.acts).toEqual(['walk Edda', `walk ${hex(S1)}`, `use ${hex(S1)}`, `walk ${hex(G)}`, 'walk Edda', 'use Edda']);
    expect(rec.steps[0].actions.some((l) => l.startsWith('lever: the walk stopped at "Iron Door" (guid ' + G + ')'))).toBe(true);
    expect(rec.steps[0].actions.some((l) => l.includes('lever:') && l.includes('opened by switch'))).toBe(true);
  });

  it('a lever door already open when the walk stops is never pulled: the walk is simply made again', async () => {
    const { shard, world, ports } = rig();
    shard.required = ['s0'];
    let n = 0;
    const agent = ports.agent as unknown as { walkTo: (t: string) => Promise<unknown> };
    // The door stands open in the client's view, yet the first walk still reports it (a swing that landed a moment after the walk's last look).
    world.doors.get(G)!.open = true; world.doors.get(G)!.openedAt = 0;
    agent.walkTo = async (t: string) => {
      world.calls.push(`walk ${t}`);
      if (t === 'Edda' && n++ === 0) return { ok: false, text: 'stopped short: Iron Door shut', reason: { kind: 'lever-only', doors: [{ guid: G, name: 'Iron Door' }] } };
      return { ok: true, text: 'arrived' };
    };
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { strict: true, retries: 0, leverDoors: MAP });
    expect(rec.result).toBe('pass');
    expect(world.acts).toEqual(['walk Edda', 'walk Edda', 'use Edda']);
    expect(world.acts.some((c) => c.startsWith('use #'))).toBe(false);
  });

  it('a door the map does not hold is a data-gap finding (door-unopenable) on the guide step, not a strict failure, and is not retried', async () => {
    const { world, ports } = rig();
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { strict: true, retries: 2, leverDoors: {} });
    expect(rec).toMatchObject({ result: 'data-gap', classification: 'data-gap', attempt: 1 });
    expect(rec.failure?.step).toBe('s0');
    expect(rec.failure?.reason).toMatch(new RegExp(`^door-unopenable: "Iron Door" \\(guid ${G}\\); guide P step s0: the playbook's lever-door data \\(lever, plate and door links\\) names nothing that opens this door; the guide step needs instructions that reach an opener the data has, or the data needs the opener$`));
    expect(world.acts.some((c) => c.startsWith('use '))).toBe(false);
  });

  it('a wrapper step names the wrapped guide and the through-step', async () => {
    const { ports } = rig();
    const wrapper: PlannedStep = { ...stepOf('s0', [useEdda]), note: 'wraps Inner through return' };
    const rec = await runPlan(planOf([wrapper]), ports, { strict: true, retries: 0, leverDoors: {} });
    expect(rec).toMatchObject({ result: 'data-gap', classification: 'data-gap' });
    expect(rec.failure?.reason).toContain('guide P step s0 (wraps guide Inner through step return)');
  });

  it('a door with a known opener still runs the lever path (pass, no data-gap)', async () => {
    const { shard, world, ports } = rig();
    shard.required = ['s0'];
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { strict: true, retries: 0, leverDoors: MAP });
    expect(rec.classification).toBeNull();
    expect(world.acts.some((c) => c.startsWith('use #'))).toBe(true);
  });

  it('a door that keeps standing in the walk\'s way after it is open ends as stuck:timed-door after 3 lever steps, and the open door was pulled only once', async () => {
    const { shard, world, ports } = rig();
    shard.required = ['s0'];
    const agent = ports.agent as unknown as { walkTo: (t: string) => Promise<unknown> };
    agent.walkTo = async (t: string) => {
      world.calls.push(`walk ${t}`);
      if (t === 'Edda') return { ok: false, text: 'stopped short: Iron Door shut', reason: { kind: 'lever-only', doors: [{ guid: G, name: 'Iron Door' }] } };
      world.now += 2000;
      return { ok: true, text: 'arrived' };
    };
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { strict: true, retries: 0, leverDoors: MAP });
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(new RegExp(`^stuck:timed-door: "Iron Door" \\(guid ${G}\\): the walk was stopped at this lever door 3 times`));
    expect(world.acts.filter((c) => c === `use ${hex(S1)}`)).toHaveLength(1);
    expect(world.acts.filter((c) => c === 'walk Edda')).toHaveLength(4);
  });
});

describe('lever stops are counted per door', () => {
  /** n distinct lever doors on the way to Edda, each with its own switch; the walk stops at the first one still shut. Doors stay open 10 minutes. */
  function manyDoors(n: number): { world: LeverWorld; shard: Shard; ports: ExecPorts; map: LeverDoorMap } {
    const { shard, world, ports } = rig();
    const map: LeverDoorMap = {};
    const ids: number[] = [];
    for (let i = 0; i < n; i++) {
      const d = 0x70000100 + i, s = 0x70000200 + i;
      ids.push(d);
      world.addDoor(d, `Door ${i}`, 600);
      world.addOpener({ guid: s, kind: 'use', toggles: [d] });
      map[d] = { wcid: 5, reset: 600, openers: [{ guid: s, wcid: 1001, kind: 'use', cell: 0x01d20114, x: 10, y: 10, z: -6, via: [] }], skipped: 0 };
    }
    world.blocks.clear();
    const agent = ports.agent as unknown as { walkTo: (t: string) => Promise<unknown> };
    agent.walkTo = async (t: string) => {
      world.calls.push(`walk ${t}`);
      world.now += 2000;
      if (t !== 'Edda') return { ok: true, text: 'arrived' };
      const shut = ids.find((g) => !world.isOpen(g));
      return shut === undefined ? { ok: true, text: 'arrived' } : { ok: false, text: 'stopped short', reason: { kind: 'lever-only', doors: [{ guid: shut, name: world.doors.get(shut)!.name }] } };
    };
    return { world, shard, ports, map };
  }

  it('four DIFFERENT lever doors on one walk, each opened once and staying open: the step passes (the pass counter is per door)', async () => {
    const { world, shard, ports, map } = manyDoors(4);
    shard.required = ['s0'];
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { strict: true, retries: 0, leverDoors: map });
    expect(rec).toMatchObject({ result: 'pass', failure: null });
    expect(world.acts.filter((c) => c.startsWith('use #'))).toHaveLength(4);
    expect(world.acts.filter((c) => c === 'walk Edda')).toHaveLength(5);
  });

  it('nine distinct lever doors on one step exceed the step\'s overall cap of 8 lever stops: stuck:lever-cycle naming the ninth door, with eight switches Used', async () => {
    const { world, shard, ports, map } = manyDoors(9);
    shard.required = ['s0'];
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { strict: true, retries: 0, leverDoors: map });
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^stuck:lever-cycle: "Door 8" \(guid \d+\): .*8 times in all/);
    expect(world.acts.filter((c) => c.startsWith('use #'))).toHaveLength(8);
  });
});

describe('strict trip through a lever door', () => {
  const travelStep = stepOf('s0', [shardAct('navto npc 11'), { kind: 'agent', op: 'travel', timeoutMs: 60_000, fallback: shardAct('goto npc 11') }, useEdda]);

  it('a trip that ends stuck lever-only works the lever, sends the route again and arrives; one arrived trace, no failed one, no goto, not wired', async () => {
    const { shard, world, ports, trips } = rig();
    shard.required = ['s0'];
    world.blocks.clear();
    const rec = await runPlan(planOf([travelStep]), ports, { strict: true, retries: 0, leverDoors: MAP });
    expect(rec).toMatchObject({ result: 'pass', failure: null });
    expect(rec.fallbackSteps ?? []).toEqual([]);
    expect(trips).toEqual(['stuck', 'arrived']);
    expect(shard.sent.filter((l) => l.startsWith('navto '))).toEqual(['navto npc 11', 'navto npc 11']);
    expect(shard.sent.filter((l) => l.startsWith('goto ')).length).toBe(1);
    expect(world.acts.slice(0, 5)).toEqual(['travel', `walk ${hex(S1)}`, `use ${hex(S1)}`, `walk ${hex(G)}`, 'travel']);
    expect(rec.steps[0].travel).toEqual([expect.objectContaining({ outcome: 'arrived', reason: null, fallbackUsed: false })]);
  });

  it('the trip is driven through TravelOutcome.blocker: a failed trip WITHOUT one (or with a locked-door one) is the old fallback:stuck and no lever is worked', async () => {
    for (const blocker of [undefined, { kind: 'locked-door', doors: [{ guid: G, name: 'Iron Door' }], missing: 'no key' } as TravelBlocker]) {
      const { world, ports } = rig();
      world.blocks.clear();
      const agent = ports.agent as unknown as { travel: () => Promise<unknown> };
      agent.travel = async () => {
        world.calls.push('travel');
        const o = travelOutput({ result: 'failed', reason: 'stuck', stepsDone: 1, elapsedMs: 1000, lastStep: null, detail: 'no way on at step 2', ...(blocker ? { blocker } : {}) } as TravelOutcome);
        return travelAnswer(o, parseTravelText(o.text));
      };
      const rec = await runPlan(planOf([travelStep]), ports, { strict: true, retries: 0, leverDoors: MAP });
      expect(rec.failure?.reason).toMatch(/^fallback:stuck: /);
      expect(world.acts).toEqual(['travel']);
    }
  });

  it('a trip stuck at a door the map does not hold is a data-gap, door-unopenable (not fallback:stuck)', async () => {
    const { world, ports } = rig();
    world.blocks.clear();
    const rec = await runPlan(planOf([travelStep]), ports, { strict: true, retries: 0, leverDoors: {} });
    expect(rec).toMatchObject({ result: 'data-gap', classification: 'data-gap' });
    expect(rec.failure?.reason).toMatch(new RegExp(`^door-unopenable: "Iron Door" \\(guid ${G}\\)`));
  });
});

describe('everything else behaves as before', () => {
  it('a strict run WITHOUT the map: the same stop is the old fallback:stuckwalk, and no lever is walked to or used', async () => {
    const { world, ports } = rig();
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { strict: true, retries: 0, walkTries: 2 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^fallback:stuckwalk: /);
    expect(world.acts).toEqual(['walk Edda', 'walk Edda']);
  });

  it('a trip stopped lever-only WITHOUT the map is the old fallback:stuck', async () => {
    const { world, ports } = rig();
    world.blocks.clear();
    const rec = await runPlan(planOf([stepOf('s0', [shardAct('navto npc 11'), { kind: 'agent', op: 'travel', timeoutMs: 60_000, fallback: shardAct('goto npc 11') }, useEdda])]), ports, { strict: true, retries: 0 });
    expect(rec.failure?.reason).toMatch(/^fallback:stuck: /);
    expect(world.acts).toEqual(['travel']);
  });

  it('a plain (non-strict) run with the map never works a lever: the playbook field is strict-mode data', async () => {
    const { world, ports } = rig();
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { retries: 0, walkTries: 2, leverDoors: MAP });
    expect(rec.result).toBe('fail');
    expect(world.acts.some((c) => c.startsWith('use #') || c.startsWith(`walk ${hex(S1)}`))).toBe(false);
  });

  it('a locked-door stop (key and lockpick ladder failed) is not a lever step: it ends as before', async () => {
    const { world, ports } = rig();
    const agent = ports.agent as unknown as { walkTo: (t: string) => Promise<unknown> };
    agent.walkTo = async (t: string) => { world.calls.push(`walk ${t}`); return { ok: false, text: 'stopped: locked', reason: { kind: 'locked-door', doors: [{ guid: G, name: 'Iron Door' }], missing: 'no key' } }; };
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { strict: true, retries: 0, walkTries: 2, leverDoors: MAP });
    expect(rec.failure?.reason).toMatch(/^fallback:stuckwalk: /);
    expect(world.acts).toEqual(['walk Edda', 'walk Edda']);
  });
});

describe('a data-gap guide is neither a pass nor a failure', () => {
  const gapPlan = (): Plan => planOf([stepOf('s0', [useEdda])]);
  const okPlan = (id: string): Plan => ({ ...planOf([{ ...stepOf('q0', []), pre: { kind: 'none' } }]), guideId: id });
  const base = { playbookSha: SHA, retries: 0, strict: true, leverDoors: {} as LeverDoorMap, stepMs: 2000 };
  const header = { runId: 'r', label: 'x', startedAt: '2026-12-21T00:00:00.000Z', guidesSha: SHA, playbookSha: SHA, clientSha: 'c', character: '+X' };

  it('exit is DATA_GAP (5, not 1 and not 4) and the headline counts data-gap apart from fail', async () => {
    const { shard, ports } = rig();
    shard.done.add('q0'); shard.required = ['q0'];
    const out = await runBatch([gapPlan(), okPlan('Q')], ports, base);
    expect(out.guides.map((g) => [g.id, g.result])).toEqual([['P', 'data-gap'], ['Q', 'pass']]);
    expect(out.exit).toBe(EXIT.DATA_GAP);
    expect(EXIT.DATA_GAP).not.toBe(EXIT.STEP_FAILED);
    const rep = buildReport(header, out.guides, null, []);
    expect(rep.totals).toMatchObject({ pass: 1, fail: 0, 'data-gap': 1 });
    const text = renderSummary(rep).join('\n');
    expect(text).toContain('fail 0  skipped 0  data-gap 1');
  });

  it('exitFor: a real failure outranks a data-gap; a data-gap alone is DATA_GAP, never NOTHING_VERIFIED', () => {
    const g = (id: string, result: GuideRecord['result']): GuideRecord => ({ id, tier: 'A', mode: 'full', attempt: 1, result, flaky: false, classification: null, ms: 0, steps: [], failure: null });
    expect(exitFor([g('a', 'data-gap'), g('b', 'fail')], null)).toBe(EXIT.STEP_FAILED);
    expect(exitFor([g('a', 'data-gap')], null)).toBe(EXIT.DATA_GAP);
    expect(exitFor([g('a', 'data-gap'), g('b', 'pass')], null)).toBe(EXIT.DATA_GAP);
    expect(exitFor([g('a', 'pass')], null)).toBe(EXIT.PASS);
  });

  it('--stop-on-fail does not stop at a data-gap guide, in a batch or between chain rounds', async () => {
    const { shard, ports } = rig();
    shard.done.add('q0'); shard.required = ['q0'];
    const one = await runBatch([gapPlan(), okPlan('Q')], ports, { ...base, stopOnFail: true });
    expect(one.guides.map((g) => g.id)).toEqual(['P', 'Q']);
    expect(one.pending).toEqual([]);
    // Chain rounds: a round whose only guide ended data-gap still lets the next round run under --stop-on-fail.
    const r2 = rig();
    const solo: ChainSpec = { id: 'c', links: [{ id: 'P', on: null, next: null }] };
    const rounds = await runChain(solo, new Map([['P', gapPlan()]]), r2.ports, { ...base, stopOnFail: true, repeat: 2 });
    expect(rounds.guides.map((g) => g.result)).toEqual(['data-gap', 'data-gap']);
    expect(rounds.pending).toEqual([]);
  });

  it('a two-link chain with a data-gap first link still runs round 2 under --stop-on-fail (the skipped second link is not a failure)', async () => {
    const { shard, ports } = rig();
    shard.done.add('q0'); shard.required = ['q0'];
    const chain: ChainSpec = { id: 'c', links: [{ id: 'P', on: 'complete', next: { id: 'Q', step0: 'q0' } }, { id: 'Q', on: null, next: null }] };
    const out = await runChain(chain, new Map([['P', gapPlan()], ['Q', okPlan('Q')]]), ports, { ...base, stopOnFail: true, repeat: 2 });
    expect(out.guides.map((g) => [g.id, g.result])).toEqual([['P', 'data-gap'], ['Q', 'skipped'], ['P', 'data-gap'], ['Q', 'skipped']]);
    expect(out.pending).toEqual([]);
  });

  it('--resume keeps a data-gap record as done: it is not run again, and the exit still counts it', async () => {
    const { shard, world, ports } = rig();
    shard.done.add('q0'); shard.required = ['q0'];
    const prior: GuideRecord = { id: 'P', tier: 'A', mode: 'full', attempt: 1, result: 'data-gap', flaky: false, classification: 'data-gap', ms: 5, steps: [], failure: { step: 's0', reason: 'door-unopenable: x', dumpDir: null } };
    const resume = { schema: 1 as const, runId: 'r', label: '', startedAt: '', server: { guidesSha: SHA, playbookSha: SHA }, clientSha: 'c', character: 'x', guides: [prior], totals: {} as never, aborted: { guide: 'Q', reason: 'lost' }, pending: ['Q'] };
    const out = await runBatch([gapPlan(), okPlan('Q')], ports, { ...base, resume });
    expect(out.guides.map((g) => [g.id, g.result])).toEqual([['P', 'data-gap'], ['Q', 'pass']]);
    expect(world.acts).toEqual([]); // P's plan walks to Edda: nothing was walked, so P did not run again
    expect(out.exit).toBe(EXIT.DATA_GAP);
  });

  it('a chain stops after a data-gap link: the later link is skipped (not failed), and the exit is DATA_GAP', async () => {
    const { shard, ports } = rig();
    shard.done.add('q0'); shard.required = ['q0'];
    const chain: ChainSpec = { id: 'c', links: [{ id: 'P', on: 'complete', next: { id: 'Q', step0: 'q0' } }, { id: 'Q', on: null, next: null }] };
    const out = await runChain(chain, new Map([['P', gapPlan()], ['Q', okPlan('Q')]]), ports, base);
    expect(out.guides.map((g) => [g.id, g.result])).toEqual([['P', 'data-gap'], ['Q', 'skipped']]);
    expect(out.exit).toBe(EXIT.DATA_GAP);
  });

  it('a nested case: a blocking door with no opener, behind a lever door, ends strict opener-beyond-door (not a data-gap)', async () => {
    // The step stops at G; G's only opener S1 lies behind H, which the map does not hold. The inner H is unopenable, so S1 is unreachable.
    const { world, ports } = rig();
    world.blocks.set(hex(S1), [0x70000020]);
    world.addDoor(0x70000020, 'Bronze Gate');
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { strict: true, retries: 0, leverDoors: MAP });
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^stuck:opener-beyond-door: "Iron Door"/);
    expect(rec.failure?.reason).toContain('door-unopenable');
  });
});

describe('the page is told which doors the data has an opener for (AgentApi.setDataOpenerDoors)', () => {
  const LEAF = 0x70000002, TRAPS = 0x70000003;
  const MAP2: LeverDoorMap = { ...MAP, [LEAF]: { leafOf: G }, [TRAPS]: { wcid: 5, reset: 30, openers: [], skipped: 2 } };

  it('openerDoorGuids: a door with an opener, and the second leaf of a double door whose parent has one; not a door with only traps, not a leaf of a door the map lacks', () => {
    expect(openerDoorGuids(MAP2)).toEqual([G, LEAF]);
    expect(openerDoorGuids({ [LEAF]: { leafOf: 0x70009999 } })).toEqual([]);
    expect(openerDoorGuids({})).toEqual([]);
  });

  const SET = JSON.stringify([G, LEAF]);
  type Tell = { guids: number[] | null; walksBefore: number };
  /** A rig whose port records every dataOpenerDoors call with how many walks had happened (`answer` is what the port returns or throws). */
  function tellRig(answer: (g: number[] | null) => number | void = () => undefined) {
    const r = rig();
    const told: Tell[] = [];
    const logs: string[] = [];
    (r.ports.agent as unknown as Record<string, unknown>).dataOpenerDoors = async (guids: number[] | null) => { told.push({ guids, walksBefore: r.world.acts.length }); return answer(guids); };
    (r.ports as unknown as { log: (l: string) => void }).log = (l) => { logs.push(l); };
    return { ...r, told, logs };
  }
  const withSet = (t: Tell[]): Tell[] => t.filter((x) => x.guids !== null);

  it('GUIDE START: the page is told the set before any step runs, even in a guide that never reaches an object (so a walk outside a reach already has it)', async () => {
    const { shard, ports, told } = tellRig();
    const call = shard.call;
    shard.call = async (verb, args) => { if (verb === 'ping') shard.done.add('s0'); return call(verb, args); }; // the step's own action marks it done
    shard.required = ['s0'];
    const rec = await runPlan(planOf([stepOf('s0', [shardAct('ping')])]), ports, { strict: true, retries: 0, leverDoors: MAP2 });
    expect(rec.failure, 'the guide ran').toBeNull();
    expect(told.map((t) => t.guids === null ? null : JSON.stringify(t.guids))).toEqual([SET, null]); // told at the start, cleared at the end; no reach in between
  });

  it('EACH REACH: the page is told again before the next step\'s first walk (a reloaded page forgets the set)', async () => {
    const { shard, world, ports, agent, told } = tellRig();
    shard.required = ['s0', 's1'];
    let uses = 0;
    agent.use = async (t: string) => { if (t === 'Edda') { world.calls.push('use Edda'); shard.done.add(uses++ === 0 ? 's0' : 's1'); return { ok: true, text: 'done' }; } return world.use(t); };
    const rec = await runPlan(planOf([stepOf('s0', [useEdda]), stepOf('s1', [useEdda])]), ports, { strict: true, retries: 0, leverDoors: MAP2 });
    expect(rec.result).toBe('pass');
    expect(withSet(told).every((t) => JSON.stringify(t.guids) === SET)).toBe(true);
    // The guide start told it before any walk; a later call, made after walks had happened, is a reach's.
    expect(withSet(told)[0].walksBefore).toBe(0);
    expect(withSet(told).some((t) => t.walksBefore > 0), 'a call after the first step\'s walks').toBe(true);
  });

  it('CLEARED: the last call after a strict attempt is null, and so is it when the attempt ends by a throw', async () => {
    const a = tellRig();
    a.shard.required = ['s0'];
    expect((await runPlan(planOf([stepOf('s0', [useEdda])]), a.ports, { strict: true, retries: 0, leverDoors: MAP2 })).result).toBe('pass');
    expect(withSet(a.told).length).toBeGreaterThan(0);
    expect(a.told.at(-1)!.guids).toBeNull();
    const b = tellRig();
    b.shard.required = ['s0'];
    b.agent.use = async () => { throw new Error('the daemon went away'); };
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), b.ports, { strict: true, retries: 0, leverDoors: MAP2 });
    expect(rec.result).toBe('fail');
    expect(withSet(b.told).length).toBeGreaterThan(0);
    expect(b.told.at(-1)!.guids).toBeNull();
  });

  it('a run that is not strict, or has no map, sends the page null (never a set), so a set left on a kept page by an earlier run is cleared', async () => {
    for (const o of [{ strict: false, leverDoors: MAP2 }, { strict: true }] as Array<{ strict: boolean; leverDoors?: LeverDoorMap }>) {
      const { shard, ports, told } = tellRig();
      shard.required = ['s0'];
      await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { retries: 0, ...o });
      expect(told.length).toBeGreaterThan(0);
      expect(told.every((t) => t.guids === null)).toBe(true);
      expect(told[0].walksBefore, 'cleared at the start, before any walk, not only when the attempt ends').toBe(0);
    }
  });

  /** A rig whose port records every playtestSearchSlice call (the bigger standing-search slice, AgentApi.setPlaytestSearchSlice) with how many walks had happened. */
  function sliceRig() {
    const r = rig();
    const told: Array<{ on: boolean; walksBefore: number }> = [];
    (r.ports.agent as unknown as Record<string, unknown>).playtestSearchSlice = async (on: boolean) => { told.push({ on, walksBefore: r.world.acts.length }); return on; };
    return { ...r, told };
  }

  it('SEARCH SLICE: a strict run switches the page\'s bigger search slice on at the guide start, before any walk, and off when the attempt ends', async () => {
    const { shard, ports, told } = sliceRig();
    shard.required = ['s0'];
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { strict: true, retries: 0, leverDoors: MAP2 });
    expect(rec.result).toBe('pass');
    expect(told[0]).toEqual({ on: true, walksBefore: 0 });
    expect(told.at(-1)!.on).toBe(false);
    expect(told.filter((t) => t.on).length).toBeGreaterThan(0);
  });

  it('WALKER MEMORY: each attempt tells the page to forget what earlier attempts taught it, once, before any walk', async () => {
    const { shard, ports, world } = rig();
    shard.required = ['s0'];
    const told: number[] = [];
    (ports.agent as unknown as Record<string, unknown>).forgetWalkerMemory = async () => { told.push(world.acts.length); return true; };
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { strict: true, retries: 0, leverDoors: MAP2 });
    expect(rec.result).toBe('pass');
    expect(told).toEqual([0]);
  });

  it('SEARCH SLICE: the clear (off) also runs when the attempt ends by a throw', async () => {
    const { shard, ports, agent, told } = sliceRig();
    shard.required = ['s0'];
    agent.use = async () => { throw new Error('the daemon went away'); };
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { strict: true, retries: 0, leverDoors: MAP2 });
    expect(rec.result).toBe('fail');
    expect(told.some((t) => t.on)).toBe(true);
    expect(told.at(-1)!.on).toBe(false);
  });

  it('SEARCH SLICE: a run that is not strict never switches it on, and clears what an earlier run left', async () => {
    const { shard, ports, told } = sliceRig();
    shard.required = ['s0'];
    await runPlan(planOf([stepOf('s0', [useEdda])]), ports, { retries: 0, strict: false, leverDoors: MAP2 });
    expect(told.length).toBeGreaterThan(0);
    expect(told.every((t) => !t.on)).toBe(true);
  });

  it('the run log shows the count the page answered, and a failure of the call is logged, not swallowed', async () => {
    const ok = tellRig((g) => (g === null ? 0 : g.length));
    ok.shard.required = ['s0'];
    await runPlan(planOf([stepOf('s0', [useEdda])]), ok.ports, { strict: true, retries: 0, leverDoors: MAP2 });
    expect(ok.logs.some((l) => /told the page 2 door\(s\) with an opener in the data/.test(l))).toBe(true);
    const bad = tellRig(() => { throw new Error('unknown method dataOpenerDoors'); });
    bad.shard.required = ['s0'];
    const rec = await runPlan(planOf([stepOf('s0', [useEdda])]), bad.ports, { strict: true, retries: 0, leverDoors: MAP2 });
    expect(rec.result).toBe('pass'); // the run goes on; the walker is as in normal play
    expect(bad.logs.some((l) => /the page was not told the doors with an opener in the data: unknown method dataOpenerDoors; its walker is as in normal play/.test(l))).toBe(true);
  });
});
