/**
 * Strict playtest: a `navto set` + `travel` pair followed by a `navto npc` + `travel` pair (the executor's `nextTargetGoal`, executor.ts).
 *
 * Owner rule: nav plans to the NEXT ACTION TARGET only. When the next pair's target has a baked spawn inside the set the first trip is FOR, the trip is handed that spawn as its
 * goal (AgentPort.travel's third argument), so the route's last walk goes straight there instead of to the server's own spot in the set (live run 9: a loft off a side ramp).
 * Without such a spawn the call is the old shape. Fake shard, fake agent, fake clock: no browser, no server, no daemon.
 */
import { describe, expect, it } from 'vitest';
import { runPlan, type ExecPorts } from '../tools/playtest/executor.ts';
import type { PlaybookSpawn, SpawnMap } from '../tools/playtest/playbook.ts';
import type { Action, Plan, PlannedStep } from '../tools/playtest/planner.ts';
import type { ReplyStatus, ShardResult } from '../tools/playtest/shard-control.ts';
import type { LeverPoint } from '../tools/playtest/lever-doors.ts';

const SHA = '0123456789abcdef';
const res = (verb: string, status: ReplyStatus, reason: string | null = null, kv: Record<string, string> = {}): ShardResult => ({ seq: 'g1', verb, status, reason, kv, lines: [] });
const sp = (cell: string, x: number, y: number, z = 0, realm = 0): PlaybookSpawn => ({ cell, x, y, z, realm, via: 'direct' });

class Shard {
  sent: string[] = [];
  done = new Set<string>();
  call = async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
    this.sent.push([verb, ...args].join(' '));
    const a = args.map(String);
    switch (verb) {
      case 'ping': return res('ping', 'OK', null, { v: '1', guides: '5', guidesSha: SHA });
      case 'navto': return res('navto', 'OK', null, { cell: '1', steps: '3', wcid: a[1]?.split(',')[0] ?? '0', name: 'Server Pick' });
      case 'snapshot': return res('snapshot-stamps', 'OK', null, { stamps: '' });
      case 'assert':
        if (a[0] === 'step') return res('assert-step', this.done.has(a[2]) === (a[3] === 'done') ? 'PASS' : 'FAIL');
        if (a[0] === 'guide') return res('assert-guide', this.done.has('s0') ? 'PASS' : 'FAIL');
        return res('assert', 'ERR', 'badargs');
      default: return res(verb, 'OK');
    }
  };
  until = async (verb: string, args: readonly (string | number)[]): Promise<ShardResult> => this.call(verb, args);
  recentChat = (): string[] => [];
}

interface Rig { ports: ExecPorts; shard: Shard; trips: unknown[][] }

/** The body stands in landblock 0x01E1 (outside the set 0x01E2) unless `body` says otherwise. */
function rig(body: LeverPoint | null = { cell: 0x01e10101, x: 10, y: -10, z: 0 }): Rig {
  const shard = new Shard();
  let t = 0;
  const r: Rig = { shard, ports: null as never, trips: [] };
  const agent: Record<string, unknown> = {
    walkTo: async () => ({ ok: true, text: 'arrived' }),
    use: async () => { shard.done.add('s0'); return { ok: true, text: 'done' }; },
    give: async () => ({ ok: true, text: 'done' }), attack: async () => ({ ok: true, text: 'done' }), waitChat: async () => ({ ok: true, text: '' }),
    travel: async (...args: unknown[]) => { r.trips.push(args); return { ok: true, text: 'travel arrived after 1.0 s (3 steps)', elapsedMs: 1000 }; },
    walkToPoint: async () => ({ ok: true, text: 'arrived' }),
    bodyAt: async () => body,
    stopMoving: async () => undefined,
    pickUp: async () => ({ ok: true, text: 'ok' }), autoplay: async () => ({ ok: true }), loot: async () => ({ ok: true }), scene: async () => null, equip: async () => ({ ok: true, text: 'ok' }), characterSheet: async () => '',
  };
  r.ports = { control: shard, agent, log: () => undefined, now: () => t, sleep: async (ms: number) => { t += ms; }, dumpFailure: async () => null } as unknown as ExecPorts;
  return r;
}

const shardAct = (verb: string): Action => ({ kind: 'shard', verb });
const setTravel: Action = { kind: 'agent', op: 'travel', timeoutMs: 600_000, arriveIn: [0x01e2] };
const npcTravel: Action = { kind: 'agent', op: 'travel', timeoutMs: 120_000 };
const stepOf = (actions: Action[]): PlannedStep => ({
  id: 's0', idx: 0, mode: 'real', optional: false, actions,
  pre: { kind: 'step', guideId: 'P', stepId: 's0', state: 'notdone' }, post: { kind: 'step', guideId: 'P', stepId: 's0', state: 'done' },
});
const SETUP: Action[] = [shardAct('reset quests P'), shardAct('reset inv'), shardAct('track P'), shardAct('goto step P s0')];
const planOf = (actions: Action[]): Plan => ({ guideId: 'P', tier: 'A', mode: 'full', notes: [], setup: SETUP, steps: [{ ...stepOf(actions), idx: 0 }], final: { kind: 'guide', guideId: 'P', state: 'complete' } });
const use: Action = { kind: 'agent', op: 'walkUse', target: { wcid: 1273, name: 'Rat' } };
const withNext: Action[] = [shardAct('navto set G dungeon'), setTravel, shardAct('navto npc 1273'), npcTravel, use];

const IN_SET: SpawnMap = { '1273': [sp('0x01E2012F', 77.68, -20.2, 5)] };
const GOAL = { cell: 0x01e2012f, x: 77.68, y: -20.2, z: 5 };
const run = (r: Rig, actions: Action[], spawns?: SpawnMap, guideRealm?: (id: string) => number | undefined) =>
  runPlan(planOf(actions), r.ports, { strict: true, retries: 0, ...(spawns ? { spawns } : {}), ...(guideRealm ? { guideRealm } : {}) });

describe('executor: the set trip goes straight to the next action\'s target', () => {
  it('run 9 shape: a baked spawn of the next navto npc inside the set becomes the set trip\'s goal (the server\'s spot is not walked to first)', async () => {
    const r = rig();
    const rec = await run(r, withNext, IN_SET);
    expect(r.trips[0]).toEqual([600_000, [0x01e2], GOAL]);
    expect(rec.steps[0].actions.join('\n')).toContain('trip goal: the next action\'s own place, cell 0x01E2012F');
  });

  it('the nearest of several spawns in the set to the body is the goal; one outside the set is never chosen', async () => {
    const r = rig({ cell: 0x01e10101, x: 10, y: 10, z: 0 });
    const spawns: SpawnMap = { '1273': [sp('0x01E2012F', 150, 150, 0), sp('0x01E20140', 12, 12, 0), sp('0x01E30101', 10, 10, 0)] };
    await run(r, withNext, spawns);
    expect(r.trips[0]).toEqual([600_000, [0x01e2], { cell: 0x01e20140, x: 12, y: 12, z: 0 }]);
  });

  it('no next target: the pair is not followed by a navto npc pair, the call is the old shape', async () => {
    const r = rig();
    await run(r, [shardAct('navto set G dungeon'), setTravel, use], IN_SET);
    expect(r.trips[0]).toEqual([600_000, [0x01e2]]);
  });

  it('the next target has no spawn in the set (it is in another landblock, or another realm): unchanged', async () => {
    const r = rig();
    await run(r, withNext, { '1273': [sp('0x01E30101', 10, 10, 0)] });
    expect(r.trips[0]).toEqual([600_000, [0x01e2]]);
    const r2 = rig();
    await run(r2, withNext, { '1273': [sp('0x01E2012F', 77.68, -20.2, 5, 1)] });
    expect(r2.trips[0]).toEqual([600_000, [0x01e2]]);
  });

  it('a run with no playbook spawns, or a guide of another realm: unchanged', async () => {
    const r = rig();
    await run(r, withNext);
    expect(r.trips[0]).toEqual([600_000, [0x01e2]]);
    const r2 = rig();
    await run(r2, withNext, IN_SET, () => 1);
    expect(r2.trips[0]).toEqual([600_000, [0x01e2]]);
  });

  it('a plain navto npc pair (no set) is unchanged: no arriveIn, no goal', async () => {
    const r = rig();
    await run(r, [shardAct('navto npc 1273'), npcTravel, use]);
    expect(r.trips).toEqual([[120_000]]);
  });

  it('a body that cannot be read still gets the goal (the first spawn in the set)', async () => {
    const r = rig(null);
    await run(r, withNext, IN_SET);
    expect(r.trips[0]).toEqual([600_000, [0x01e2], GOAL]);
  });
});
