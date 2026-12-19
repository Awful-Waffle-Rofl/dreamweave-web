/**
 * Strict playtest: walking to a baked spawn (tools/playtest/spawn-walk.ts, executor.ts `bakedWalk`, AgentApi.routeLengths).
 *
 * The executor runs `navto npc W` + `travel` as a pair. When the playbook's `spawns` hold a realm-0 spawn of W in the area the body already stands in, the client walks there with
 * its own walker and sends NO navto; otherwise the server's navto and travel run unchanged. Fake shard, fake agent, fake clock: no browser, no server, no daemon.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runPlan, type ExecPorts } from '../tools/playtest/executor.ts';
import { parsePlaybook, PlaybookError, type LeverDoorMap, type PlaybookSpawn, type SpawnMap } from '../tools/playtest/playbook.ts';
import type { Action, Plan, PlannedStep } from '../tools/playtest/planner.ts';
import type { ReplyStatus, ShardResult } from '../tools/playtest/shard-control.ts';
import type { LeverPoint } from '../tools/playtest/lever-doors.ts';
import { bodyPointOf } from '../tools/playtest/session.ts';
import { inArea, navtoNpcWcids, OUTDOOR_REACH_M, rankByRoute, realmAllowsSpawnWalk, spawnsInArea, spawnWalkNote, straightM } from '../tools/playtest/spawn-walk.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { READ_METHODS } from '../packages/renderer/src/agent/claudeControl.ts';
import { FakeHost } from './_harness/agentFake.ts';
import { LeverWorld, hex } from './_harness/leverWorld.ts';

const SHA = '0123456789abcdef';
const res = (verb: string, status: ReplyStatus, reason: string | null = null, kv: Record<string, string> = {}): ShardResult => ({ seq: 'g1', verb, status, reason, kv, lines: [] });

// A dungeon landblock 0x01E2 (cells 0x01E2xxxx, the body's) and another dungeon 0x01E3; open ground in landblocks 0x7202 and 0x7203 (neighbours: 0x7203 is one column east).
const ROOM_A = 0x01e20101, ROOM_B = 0x01e2012f, ROOM_C = 0x01e20140;
const sp = (cell: string, x: number, y: number, z = 0, realm = 0, via: 'direct' | 'generator' = 'direct'): PlaybookSpawn => ({ cell, x, y, z, realm, via });

class Shard {
  sent: string[] = [];
  done = new Set<string>();
  call = async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
    this.sent.push([verb, ...args].join(' '));
    const a = args.map(String);
    switch (verb) {
      case 'ping': return res('ping', 'OK', null, { v: '1', guides: '5', guidesSha: SHA });
      case 'navto': return res('navto', 'OK', null, { cell: '1', steps: '3', wcid: a[1].split(',')[0], name: 'Server Pick' });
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
  navtos = (): string[] => this.sent.filter((l) => l.startsWith('navto '));
}

interface Rig {
  shard: Shard;
  ports: ExecPorts;
  walks: Array<{ point: LeverPoint; within: number; timeoutMs: number | undefined }>;
  trips: number;
  used: string[];
  bodyReads: number;
  routeAsks: LeverPoint[][];
}
interface RigOpts {
  body?: LeverPoint | null;
  routes?: Array<number | null>;
  noRouteLengths?: boolean;
  noBodyAt?: boolean;
  walkAnswers?: Array<{ ok: boolean; text: string }>;
}

function rig(o: RigOpts = {}): Rig {
  const shard = new Shard();
  const r: Rig = { shard, ports: null as never, walks: [], trips: 0, used: [], bodyReads: 0, routeAsks: [] };
  const body = o.body === undefined ? { cell: ROOM_A, x: 10, y: -10, z: 0 } : o.body;
  const answers = [...(o.walkAnswers ?? [])];
  const agent: Record<string, unknown> = {
    walkTo: async () => ({ ok: true, text: 'arrived' }),
    use: async (t: string) => { r.used.push(t); shard.done.add('s0'); return { ok: true, text: 'done' }; },
    give: async () => ({ ok: true, text: 'done' }), attack: async () => ({ ok: true, text: 'done' }), waitChat: async () => ({ ok: true, text: '' }),
    travel: async () => { r.trips++; return { ok: true, text: 'travel arrived after 1.0 s (3 steps)', elapsedMs: 1000 }; },
    walkToPoint: async (point: LeverPoint, within: number, timeoutMs?: number) => { r.walks.push({ point, within, timeoutMs }); return answers.shift() ?? { ok: true, text: 'arrived' }; },
    ...(o.noBodyAt ? {} : { bodyAt: async () => { r.bodyReads++; return body; } }),
    ...(o.noRouteLengths ? {} : { routeLengths: async (pts: readonly LeverPoint[]) => { r.routeAsks.push([...pts]); return o.routes ?? pts.map(() => null); } }),
    pickUp: async () => ({ ok: true, text: 'ok' }), autoplay: async () => ({ ok: true }), loot: async () => ({ ok: true }), scene: async () => null, equip: async () => ({ ok: true, text: 'ok' }), characterSheet: async () => '',
  };
  let t = 0;
  r.ports = { control: shard, agent, log: () => undefined, now: () => t, sleep: async (ms: number) => { t += ms; }, dumpFailure: async () => null } as unknown as ExecPorts;
  return r;
}

const shardAct = (verb: string): Action => ({ kind: 'shard', verb });
const travel: Action = { kind: 'agent', op: 'travel', timeoutMs: 120_000 };
const stepOf = (actions: Action[]): PlannedStep => ({
  id: 's0', idx: 0, mode: 'real', optional: false, actions,
  pre: { kind: 'step', guideId: 'P', stepId: 's0', state: 'notdone' }, post: { kind: 'step', guideId: 'P', stepId: 's0', state: 'done' },
});
const SETUP: Action[] = [shardAct('reset quests P'), shardAct('reset inv'), shardAct('track P'), shardAct('goto step P s0')];
const planOf = (actions: Action[]): Plan => ({ guideId: 'P', tier: 'A', mode: 'full', notes: [], setup: SETUP, steps: [{ ...stepOf(actions), idx: 0 }], final: { kind: 'guide', guideId: 'P', state: 'complete' } });
const targetActions = (navto: string): Action[] => [shardAct(navto), travel, { kind: 'agent', op: 'walkUse', target: { wcid: 1273, name: 'Rat' } }];
const run = (r: Rig, navto: string, o: { spawns?: SpawnMap; guideRealm?: (id: string) => number | undefined; leverDoors?: LeverDoorMap } = {}) =>
  runPlan(planOf(targetActions(navto)), r.ports, { strict: true, retries: 0, ...o });

const RAT: SpawnMap = { '1273': [sp('0x01E2012F', 77.68, -20.2, -17.99)] };
const notes = (rec: { steps: Array<{ actions: string[] }> }): string[] => rec.steps[0].actions;

describe('executor: walking to a baked spawn', () => {
  it('in the area with a spawn: the client walks there with its own walker and no navto is sent', async () => {
    const r = rig();
    const rec = await run(r, 'navto npc 1273', { spawns: RAT });
    expect(rec).toMatchObject({ result: 'pass', failure: null });
    expect(r.shard.navtos()).toEqual([]);
    expect(r.trips).toBe(0);
    expect(r.walks).toHaveLength(1);
    expect(r.walks[0].point).toEqual({ cell: ROOM_B, x: 77.68, y: -20.2, z: -17.99 });
    expect(r.walks[0].within).toBe(3);
    expect(notes(rec).some((l) => /^walked to baked spawn 1273 at 0x01E2012F \(\d+\.\d m straight\)$/.test(l))).toBe(true);
    expect(rec.steps[0].travel).toEqual([{ outcome: 'arrived', reason: null, fallbackUsed: false, elapsedMs: 0 }]);
  });

  it('out of the area (the body stands in another landblock): the server\'s navto and travel run, and the step says so', async () => {
    const r = rig({ body: { cell: 0x01e30101, x: 10, y: -10, z: 0 } });
    const rec = await run(r, 'navto npc 1273', { spawns: RAT });
    expect(rec.result).toBe('pass');
    expect(r.shard.navtos()).toEqual(['navto npc 1273']);
    expect(r.trips).toBe(1);
    expect(r.walks).toEqual([]);
    expect(notes(rec)).toContain('server navto (no baked spawn of the target in this area)');
  });

  it('no `spawns` section (an old playbook): the server is used, nothing about the body is read, and no note is added', async () => {
    const r = rig();
    const rec = await run(r, 'navto npc 1273');
    expect(rec.result).toBe('pass');
    expect(r.shard.navtos()).toEqual(['navto npc 1273']);
    expect(r.trips).toBe(1);
    expect(r.bodyReads).toBe(0);
    expect(r.walks).toEqual([]);
    expect(notes(rec).some((l) => l.includes('baked') || l.startsWith('server navto'))).toBe(false);
  });

  it('a wcid with no spawns in the map: the server is used', async () => {
    const r = rig();
    const rec = await run(r, 'navto npc 999', { spawns: RAT });
    expect(r.shard.navtos()).toEqual(['navto npc 999']);
    expect(r.walks).toEqual([]);
    expect(notes(rec)).toContain('server navto (no baked spawn of the target in this area)');
  });

  it('a realm-1 spawn is never walked to: the server is used', async () => {
    const r = rig();
    const rec = await run(r, 'navto npc 1273', { spawns: { '1273': [sp('0x01E2012F', 77.68, -20.2, -17.99, 1)] } });
    expect(r.shard.navtos()).toEqual(['navto npc 1273']);
    expect(r.walks).toEqual([]);
    expect(notes(rec)).toContain('server navto (no baked spawn of the target in this area)');
  });

  it('a realm-0 spawn of a guide that plays in realm 1: the server is used, the client cannot know its realm', async () => {
    const r = rig();
    const rec = await run(r, 'navto npc 1273', { spawns: RAT, guideRealm: () => 1 });
    expect(r.shard.navtos()).toEqual(['navto npc 1273']);
    expect(r.walks).toEqual([]);
    expect(r.bodyReads).toBe(0);
    expect(notes(rec).some((l) => l.startsWith('server navto (guide realm 1'))).toBe(true);
  });

  it('a guide whose realm is 0 walks by baked spawn', async () => {
    const r = rig();
    await run(r, 'navto npc 1273', { spawns: RAT, guideRealm: () => 0 });
    expect(r.shard.navtos()).toEqual([]);
    expect(r.walks).toHaveLength(1);
  });

  it('several spawns: the nearest by route is walked to, even when another is nearer in a straight line', async () => {
    const r = rig({ routes: [90, 20, 55] });
    const spawns: SpawnMap = { '1273': [sp('0x01E20101', 12, -10), sp('0x01E2012F', 40, -10), sp('0x01E20140', 100, -10)] };
    const rec = await run(r, 'navto npc 1273', { spawns });
    // Straight order is 12, 40, 100 (the routes asked in that order); the measured routes say the second is the shortest.
    expect(r.routeAsks[0].map((p) => p.x)).toEqual([12, 40, 100]);
    expect(r.walks.map((w) => w.point.x)).toEqual([40]);
    expect(notes(rec).some((l) => l === 'walked to baked spawn 1273 at 0x01E2012F (20.0 m by route)')).toBe(true);
    expect(r.shard.navtos()).toEqual([]);
  });

  it('several spawns and no route measured: the nearest in a straight line', async () => {
    const r = rig({ noRouteLengths: true });
    const spawns: SpawnMap = { '1273': [sp('0x01E20140', 100, -10), sp('0x01E20101', 30, -10), sp('0x01E2012F', 60, -10)] };
    await run(r, 'navto npc 1273', { spawns });
    expect(r.walks.map((w) => w.point.x)).toEqual([30]);
  });

  it('a list: the spawns of every wcid count, and the pick is the one whose spawn is nearest', async () => {
    const r = rig({ noRouteLengths: true });
    const spawns: SpawnMap = { '1273': [sp('0x01E20140', 100, -10)], '555': [sp('0x01E2012F', 20, -10)] };
    const rec = await run(r, 'navto npc 1273,555', { spawns });
    expect(r.walks.map((w) => w.point.x)).toEqual([20]);
    expect(notes(rec).some((l) => l.startsWith('walked to baked spawn 555 at '))).toBe(true);
    expect(r.shard.navtos()).toEqual([]);
  });

  it('the pick stands in for the navto reply\'s wcid=: a writer with candidates is used on the spawn the client walked to', async () => {
    const r = rig({ noRouteLengths: true });
    const spawns: SpawnMap = { '1273': [sp('0x01E20140', 100, -10)], '555': [sp('0x01E2012F', 20, -10)] };
    const use: Action = { kind: 'agent', op: 'walkUse', target: { wcid: 1273, name: 'Rat' }, candidates: [{ wcid: 1273, name: 'Rat' }, { wcid: 555, name: 'Owl' }] };
    const rec = await runPlan(planOf([shardAct('navto npc 1273,555'), travel, use]), r.ports, { strict: true, retries: 0, spawns });
    expect(rec.result).toBe('pass');
    expect(r.used).toEqual(['Owl']);
  });

  it('a walk that does not arrive: the server\'s navto and travel run after it, and the step records why', async () => {
    const r = rig({ walkAnswers: [{ ok: false, text: 'stuck 4.0 m short: walls all round' }] });
    const rec = await run(r, 'navto npc 1273', { spawns: RAT });
    expect(rec.result).toBe('pass');
    expect(r.walks).toHaveLength(1);
    expect(r.shard.navtos()).toEqual(['navto npc 1273']);
    expect(r.trips).toBe(1);
    expect(notes(rec).some((l) => l.startsWith('server navto (the walk to baked spawn 1273 at 0x01E2012F did not arrive: stuck 4.0 m short'))).toBe(true);
    expect(notes(rec).some((l) => l.startsWith('walked to baked spawn'))).toBe(false);
  });

  it('a port that cannot read the body (or walk to a point): the server is used', async () => {
    const r = rig({ noBodyAt: true });
    const rec = await run(r, 'navto npc 1273', { spawns: RAT });
    expect(r.shard.navtos()).toEqual(['navto npc 1273']);
    expect(notes(rec).some((l) => l.startsWith('server navto (this agent port cannot'))).toBe(true);
    const r2 = rig({ body: null });
    const rec2 = await run(r2, 'navto npc 1273', { spawns: RAT });
    expect(r2.shard.navtos()).toEqual(['navto npc 1273']);
    expect(notes(rec2)).toContain('server navto (the body position could not be read)');
  });

  it('a walk stopped at a lever door works the lever, as every strict walk does, and walks on to the spawn: still no navto', async () => {
    const G = 0x70000001, S1 = 0x70000010;
    const r = rig();
    const world = new LeverWorld();
    world.addDoor(G, 'Iron Door', 30);
    world.addOpener({ guid: S1, kind: 'use', toggles: [G] });
    world.blocks.set(`point ${ROOM_B} 77.68 -20.2 -17.99`, [G]);
    const agent = r.ports.agent as unknown as Record<string, unknown>;
    const rat = agent.use as (t: string) => Promise<unknown>;
    Object.assign(agent, { walkTo: world.walkTo, walkToPoint: world.walkToPoint, doorOpen: world.doorOpen, use: (t: string) => (t.startsWith('#') ? world.use(t) : rat(t)) });
    Object.assign(r.ports, { now: () => world.now, sleep: world.sleep });
    const map: LeverDoorMap = { [G]: { wcid: 5, reset: 30, openers: [{ guid: S1, wcid: 1001, kind: 'use', cell: 0x01e20114, x: 10, y: 10, z: -6, via: [] }], skipped: 0 } };
    const rec = await run(r, 'navto npc 1273', { spawns: RAT, leverDoors: map });
    expect(rec).toMatchObject({ result: 'pass', failure: null });
    expect(r.shard.navtos()).toEqual([]);
    const spot = `point ${ROOM_B} 77.68 -20.2 -17.99 within 3`;
    expect(world.acts.filter((c) => c.startsWith('point ')).length).toBeGreaterThanOrEqual(2);
    expect(world.acts[0]).toBe(spot);
    expect(world.acts).toContain(`use ${hex(S1)}`);
    expect(world.acts.filter((c) => c === spot)).toHaveLength(2);
    expect(notes(rec).some((l) => l.startsWith('walked to baked spawn 1273 at 0x01E2012F'))).toBe(true);
  });

  it('only a `navto npc` is walked by spawn: a set, a step and an item keep the server', async () => {
    for (const verb of ['navto set Hold', 'navto step P s0', 'navto item 1273', 'navto loc 1 2 3']) {
      const r = rig();
      await run(r, verb, { spawns: RAT });
      expect(r.shard.navtos(), verb).toEqual([verb]);
      expect(r.bodyReads, verb).toBe(0);
    }
  });
});

describe('spawn-walk: the pure rules', () => {
  const body = (cell: number, x = 0, y = 0, z = 0): LeverPoint => ({ cell, x, y, z });

  it('navtoNpcWcids reads only a `navto npc` list of wcids', () => {
    expect(navtoNpcWcids('navto npc 1273')).toEqual([1273]);
    expect(navtoNpcWcids('navto npc 1,22,333')).toEqual([1, 22, 333]);
    for (const v of ['navto set 5', 'navto npc', 'navto npc 1,', 'navto npc 0', 'navto npc a', 'goto npc 5', 'navto item 5', 'navto npc 1 2']) expect(navtoNpcWcids(v), v).toBeNull();
  });

  it('realm: only a guide of realm 0 or none walks by spawn', () => {
    expect(realmAllowsSpawnWalk(undefined)).toBe(true);
    expect(realmAllowsSpawnWalk(0)).toBe(true);
    expect(realmAllowsSpawnWalk(1)).toBe(false);
    expect(realmAllowsSpawnWalk(2)).toBe(false);
  });

  it('the same landblock is one area, indoors or out', () => {
    expect(inArea(body(0x01e20101), body(0x01e2ffff))).toBe(true);
    expect(inArea(body(0x72020001), body(0x720200c4))).toBe(true);
    expect(inArea(body(0x72020101), body(0x72020005))).toBe(true);
  });

  it('another landblock is another area for anything indoors', () => {
    expect(inArea(body(0x01e20101, 5, 5), body(0x01e30101, 5, 5))).toBe(false);
    expect(inArea(body(0x72020001, 190, 5), body(0x73020101, 1, 5))).toBe(false);
    expect(inArea(body(0x72020101, 190, 5), body(0x73020001, 1, 5))).toBe(false);
  });

  it('on the landscape, a neighbouring landblock is in the area within a landblock\'s width, and not beyond', () => {
    expect(OUTDOOR_REACH_M).toBe(192);
    expect(inArea(body(0x72020001, 190, 5), body(0x73020001, 4, 5))).toBe(true); // 6 m across the edge
    expect(inArea(body(0x72020001, 0, 5), body(0x73020001, 0, 5))).toBe(true); // exactly 192 m
    expect(inArea(body(0x72020001, 0, 5), body(0x73020001, 1, 5))).toBe(false); // 193 m
    expect(inArea(body(0x72020001, 0, 5), body(0x74020001, 0, 5))).toBe(false);
  });

  it('straightM works in the global frame across landblocks and counts the floor height', () => {
    expect(straightM(body(0x72020001, 190, 5), body(0x73020001, 4, 5))).toBeCloseTo(6, 6);
    expect(straightM(body(0x01e20101, 0, 0, 0), body(0x01e20101, 3, 0, 4))).toBeCloseTo(5, 6);
  });

  it('spawnsInArea keeps realm 0 in the area, nearest first, at most the limit', () => {
    const map: SpawnMap = { '7': [sp('0x01E20101', 50, 0), sp('0x01E20101', 5, 0), sp('0x01E20101', 9, 0, 0, 1), sp('0x01E30101', 1, 0), sp('0x01E20101', 20, 0)] };
    const near = spawnsInArea(map, [7], body(0x01e20101), 2);
    expect(near.map((c) => c.point.x)).toEqual([5, 20]);
    expect(near.every((c) => c.routeM === null)).toBe(true);
  });

  it('rankByRoute: a measured route beats an unmeasured one, shorter first, straight distance orders the rest', () => {
    const map: SpawnMap = { '7': [sp('0x01E20101', 5, 0), sp('0x01E20101', 10, 0), sp('0x01E20101', 15, 0), sp('0x01E20101', 20, 0)] };
    const c = spawnsInArea(map, [7], body(0x01e20101));
    expect(rankByRoute(c, [40, null, 12, undefined]).map((x) => x.point.x)).toEqual([15, 5, 10, 20]);
    expect(rankByRoute(c, []).map((x) => x.point.x)).toEqual([5, 10, 15, 20]);
    expect(rankByRoute(c, [30, 30, 30, 30]).map((x) => x.point.x)).toEqual([5, 10, 15, 20]);
    expect(spawnWalkNote({ ...rankByRoute(c, [3.04, null, null, null])[0] })).toBe('walked to baked spawn 7 at 0x01E20101 (3.0 m by route)');
  });

  it('bodyPointOf turns the page\'s global `where` into the walker\'s landblock-local frame', () => {
    expect(bodyPointOf({ x: 0x01 * 192 + 12.5, y: 0xe2 * 192 + 3, z: -6, cell: 0x01e20101 })).toEqual({ cell: 0x01e20101, x: 12.5, y: 3, z: -6 });
    expect(bodyPointOf(null)).toBeNull();
    expect(bodyPointOf({ x: 1, y: 1, z: 1, cell: 0 })).toBeNull();
  });
});

describe('playbook: the optional spawns section', () => {
  const base = { schema: 2, guidesSha: SHA, guides: {}, dropped: [], writers: {}, weenies: {}, carriers: {}, items: {} };

  it('a playbook with no spawns loads and has none', () => {
    expect(parsePlaybook(JSON.stringify(base)).spawns).toBeUndefined();
  });

  it('a spawns section loads as given', () => {
    const spawns = { '1273': [{ cell: '0x01E2012F', x: 77.68, y: -20.2, z: -17.99, realm: 0, via: 'direct' }, { cell: '0x01E0010C', x: 24.2, y: -20, z: 0.005, realm: 1, via: 'generator', gen: 1000088 }] };
    expect(parsePlaybook(JSON.stringify({ ...base, spawns })).spawns).toEqual(spawns);
  });

  it('a malformed spawn is named in the issues', () => {
    const bad = { 'x': [], '5': [{ cell: '1234', x: 'a', y: 1, z: 1, realm: -1, via: 'wild', gen: 0 }], '6': 'no' };
    try { parsePlaybook(JSON.stringify({ ...base, spawns: bad })); throw new Error('accepted'); } catch (e) {
      expect(e).toBeInstanceOf(PlaybookError);
      const issues = (e as PlaybookError).issues.join('\n');
      for (const want of ['spawns.x: the key must be a decimal wcid', 'spawns.5[0].cell', 'spawns.5[0].x', 'spawns.5[0].realm', 'spawns.5[0].via', 'spawns.5[0].gen', 'spawns.6: an array of spawns']) expect(issues).toContain(want);
    }
  });
});

describe('AgentApi.routeLengths', () => {
  const LB = 0x01e20000;
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.cell = LB + 0x101; host.me.x = 10; host.me.y = -10; host.me.z = 0;
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('is a read method', () => { expect(READ_METHODS.has('routeLengths')).toBe(true); });

  it('measures the doorway route from where you stand: through the waypoints, which end at the point', () => {
    host.routeTo = [{ x: 10, y: -4, z: 0 }]; // one doorway 6 m north, then the goal
    const [len] = api.routeLengths([{ cell: LB + 0x12f, x: 18, y: -4, z: 0 }]);
    expect(len).toBe(14); // 6 to the doorway, 8 on to the goal
  });

  it('is null for another landblock, with no route, and for two landscape ends', () => {
    expect(api.routeLengths([{ cell: 0x01e30000 + 0x101, x: 1, y: 1, z: 0 }])).toEqual([null]);
    host.routeTo = null;
    expect(api.routeLengths([{ cell: LB + 0x12f, x: 18, y: -4, z: 0 }])).toEqual([null]);
    host.routeTo = [];
    host.me.cell = LB + 0x001;
    expect(api.routeLengths([{ cell: LB + 0x002, x: 18, y: 4, z: 0 }])).toEqual([null]);
  });

  it('answers a list in order, one entry per point', () => {
    host.routeTo = [];
    const out = api.routeLengths([{ cell: LB + 0x12f, x: 13, y: -6, z: 0 }, { cell: 0x01e30101, x: 1, y: 1, z: 0 }, { cell: LB + 0x140, x: 10, y: 10, z: 0 }]);
    expect(out).toEqual([5, null, 20]);
  });
});
