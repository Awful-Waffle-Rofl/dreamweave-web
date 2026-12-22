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
import { buildReport, computeTotals, renderSummary } from '../tools/playtest/report.ts';
import type { ReplyStatus, ShardResult } from '../tools/playtest/shard-control.ts';
import { pointTarget, type LeverPoint } from '../tools/playtest/lever-doors.ts';
import { bodyPointOf } from '../tools/playtest/session.ts';
import { EVENT_ONLY_NOTE, inArea, liveNavto, navtoNpcWcids, OUTDOOR_REACH_M, rankByRoute, realmAllowsSpawnWalk, spawnPool, spawnsInArea, spawnWalkNote, straightM, ROUTE_UNREACHABLE, UNMEASURED_DZ_M, waitSettled, walkableUnmeasured } from '../tools/playtest/spawn-walk.ts';
import { AgentApi, ROUTE_UNREACHABLE as PAGE_UNREACHABLE } from '../packages/renderer/src/agent/AgentApi.ts';
import { READ_METHODS } from '../packages/renderer/src/agent/claudeControl.ts';
import { FakeHost, run as tick } from './_harness/agentFake.ts';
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
  /** Every call that matters to order, in order: settle, body, route, walk. */
  order: string[];
  walkOpts: Array<{ avoidMonsters?: boolean } | undefined>;
  stops: number;
}
interface RigOpts {
  body?: LeverPoint | null;
  routes?: Array<number | null>;
  noRouteLengths?: boolean;
  /** routeLengths' answers by ask (the last one repeats); wins over `routes`. */
  routeSeq?: Array<Array<number | null>>;
  noBodyAt?: boolean;
  /** waitSettled's answer (a port without it when absent). */
  settled?: { ready: true } | { ready: false; why: string };
  walkAnswers?: Array<{ ok: boolean; text: string }>;
  /** What the page sees around the body (observe's nearby, monsters and NPCs); absent: the port cannot say. */
  /** How long each walk takes on the fake clock (ms). */
  walkMs?: number;
  creatures?: Array<{ name: string; kind: string; dying?: boolean }>;
  /** The server travel's answers in order; once used up it arrives. */
  travelAnswers?: Array<Record<string, unknown>>;
}

function rig(o: RigOpts = {}): Rig {
  const shard = new Shard();
  let t = 0;
  const r: Rig = { shard, ports: null as never, walks: [], trips: 0, used: [], bodyReads: 0, routeAsks: [], order: [], walkOpts: [], stops: 0 };
  const body = o.body === undefined ? { cell: ROOM_A, x: 10, y: -10, z: 0 } : o.body;
  const answers = [...(o.walkAnswers ?? [])];
  const trips = [...(o.travelAnswers ?? [])];
  const agent: Record<string, unknown> = {
    walkTo: async () => ({ ok: true, text: 'arrived' }),
    use: async (t: string) => { r.used.push(t); shard.done.add('s0'); return { ok: true, text: 'done' }; },
    give: async () => ({ ok: true, text: 'done' }), attack: async () => ({ ok: true, text: 'done' }), waitChat: async () => ({ ok: true, text: '' }),
    travel: async () => { r.trips++; return trips.shift() ?? { ok: true, text: 'travel arrived after 1.0 s (3 steps)', elapsedMs: 1000 }; },
    walkToPoint: async (point: LeverPoint, within: number, timeoutMs?: number, opts?: { avoidMonsters?: boolean }) => { r.order.push('walk'); r.walkOpts.push(opts); r.walks.push({ point, within, timeoutMs }); t += o.walkMs ?? 0; return answers.shift() ?? { ok: true, text: 'arrived' }; },
    ...(o.noBodyAt ? {} : { bodyAt: async () => { r.order.push('body'); r.bodyReads++; return body; } }),
    ...(o.settled ? { waitSettled: async () => { r.order.push('settle'); return o.settled; } } : {}),
    stopMoving: async () => { r.stops++; },
    ...(o.creatures ? { creaturesNear: async () => o.creatures } : {}),
    ...(o.noRouteLengths ? {} : { routeLengths: async (pts: readonly LeverPoint[]) => { r.order.push('route'); r.routeAsks.push([...pts]); if (o.routeSeq) return o.routeSeq[Math.min(r.routeAsks.length - 1, o.routeSeq.length - 1)]; return o.routes ?? pts.map((p) => Math.round(Math.hypot(p.x - body!.x, p.y - body!.y))); } }),
    pickUp: async () => ({ ok: true, text: 'ok' }), autoplay: async () => ({ ok: true }), loot: async () => ({ ok: true }), scene: async () => null, equip: async () => ({ ok: true, text: 'ok' }), characterSheet: async () => '',
  };
  r.ports = { control: shard, agent, log: () => undefined, now: () => t, sleep: async (ms: number) => { t += ms; }, dumpFailure: async () => null } as unknown as ExecPorts;
  return r;
}

const shardAct = (verb: string): Action => ({ kind: 'shard', verb });
const travel: Action = { kind: 'agent', op: 'travel', timeoutMs: 120_000 };
const travel600: Action = { kind: 'agent', op: 'travel', timeoutMs: 600_000 };
const stepOf = (actions: Action[]): PlannedStep => ({
  id: 's0', idx: 0, mode: 'real', optional: false, actions,
  pre: { kind: 'step', guideId: 'P', stepId: 's0', state: 'notdone' }, post: { kind: 'step', guideId: 'P', stepId: 's0', state: 'done' },
});
const SETUP: Action[] = [shardAct('reset quests P'), shardAct('reset inv'), shardAct('track P'), shardAct('goto step P s0')];
const planOf = (actions: Action[]): Plan => ({ guideId: 'P', tier: 'A', mode: 'full', notes: [], setup: SETUP, steps: [{ ...stepOf(actions), idx: 0 }], final: { kind: 'guide', guideId: 'P', state: 'complete' } });
const targetActions = (navto: string): Action[] => [shardAct(navto), travel, { kind: 'agent', op: 'walkUse', target: { wcid: 1273, name: 'Rat' } }];
type RunOpts = { spawns?: SpawnMap; guideRealm?: (id: string) => number | undefined; leverDoors?: LeverDoorMap; weenieName?: (wcid: number) => string | null };
const run = (r: Rig, navto: string, o: RunOpts = {}) => runPlan(planOf(targetActions(navto)), r.ports, { strict: true, retries: 0, ...o });

const LAND_BODY: LeverPoint = { cell: 0x72020001, x: 10, y: 10, z: 0 };
const RAT: SpawnMap = { '1273': [sp('0x01E2012F', 77.68, -20.2, 0)] };
const notes = (rec: { steps: Array<{ actions: string[] }> }): string[] => rec.steps[0].actions;

describe('executor: walking to a baked spawn', () => {
  it('in the area with a spawn: the client walks there with its own walker and no navto is sent', async () => {
    const r = rig();
    const rec = await run(r, 'navto npc 1273', { spawns: RAT });
    expect(rec).toMatchObject({ result: 'pass', failure: null });
    expect(r.shard.navtos()).toEqual([]);
    expect(r.trips).toBe(0);
    expect(r.walks).toHaveLength(1);
    expect(r.walks[0].point).toEqual({ cell: ROOM_B, x: 77.68, y: -20.2, z: 0 });
    expect(r.walks[0].within).toBe(3);
    expect(notes(rec).some((l) => /^walked to baked spawn 1273 at 0x01E2012F \(\d+\.\d m by route\)$/.test(l))).toBe(true);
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
    const rec = await run(r, 'navto npc 1273', { spawns: { '1273': [sp('0x01E2012F', 77.68, -20.2, 0, 1)] } });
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

  it('on the landscape a spawn with no measured route is walked as a straight line: the nearest in a straight line', async () => {
    const r = rig({ body: LAND_BODY, noRouteLengths: true });
    const spawns: SpawnMap = { '1273': [sp('0x72020012', 100, 10), sp('0x72020010', 30, 10), sp('0x72020011', 60, 10)] };
    await run(r, 'navto npc 1273', { spawns });
    expect(r.walks.map((w) => w.point.x)).toEqual([30]);
    expect(r.shard.navtos()).toEqual([]);
  });

  it('every indoor candidate unmeasured (a part-loaded graph): one more ask after a second, and the walk goes by the route it then gets', async () => {
    const r = rig({ routeSeq: [[null], [15]] });
    await run(r, 'navto npc 1273', { spawns: RAT });
    expect(r.order).toEqual(['body', 'route', 'route', 'walk']);
    expect(r.walks).toHaveLength(1);
    expect(r.shard.navtos()).toEqual([]);
  });

  it('still unmeasured on the second ask: the server\'s navto, after exactly two asks; a landscape pair or an answered ask is not asked twice', async () => {
    const r = rig({ routeSeq: [[null]] });
    await run(r, 'navto npc 1273', { spawns: RAT });
    expect(r.routeAsks).toHaveLength(2);
    expect(r.walks).toEqual([]);
    expect(r.shard.navtos()).toEqual(['navto npc 1273']);
    const land = rig({ body: LAND_BODY, routeSeq: [[null]] });
    await run(land, 'navto npc 1273', { spawns: { '1273': [sp('0x72020010', 40, 10)] } });
    expect(land.routeAsks).toHaveLength(1);
    const measured = rig({ routeSeq: [[15]] });
    await run(measured, 'navto npc 1273', { spawns: RAT });
    expect(measured.routeAsks).toHaveLength(1);
  });

  it('indoors a spawn with no measured route is left to the server', async () => {
    const r = rig({ routes: [null] });
    const rec = await run(r, 'navto npc 1273', { spawns: RAT });
    expect(r.walks).toEqual([]);
    expect(r.shard.navtos()).toEqual(['navto npc 1273']);
    expect(notes(rec).some((l) => l.startsWith('server navto (no nearby baked spawn is reachable on foot'))).toBe(true);
  });

  it('a list: the spawns of every wcid count, and the pick is the one whose spawn is nearest', async () => {
    const r = rig();
    const spawns: SpawnMap = { '1273': [sp('0x01E20140', 100, -10)], '555': [sp('0x01E2012F', 20, -10)] };
    const rec = await run(r, 'navto npc 1273,555', { spawns });
    expect(r.walks.map((w) => w.point.x)).toEqual([20]);
    expect(notes(rec).some((l) => l.startsWith('walked to baked spawn 555 at '))).toBe(true);
    expect(r.shard.navtos()).toEqual([]);
  });

  it('the pick stands in for the navto reply\'s wcid=: a writer with candidates is used on the spawn the client walked to', async () => {
    const r = rig();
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
    // The failed baked walk is a travel entry of its own, then the server's travel arrived.
    expect(rec.steps[0].travel?.map((t) => [t.outcome, t.reason])).toEqual([['failed', 'bakedwalk'], ['arrived', null]]);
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
    world.blocks.set(`point ${ROOM_B} 77.68 -20.2 0`, [G]);
    const agent = r.ports.agent as unknown as Record<string, unknown>;
    const rat = agent.use as (t: string) => Promise<unknown>;
    Object.assign(agent, { walkTo: world.walkTo, walkToPoint: world.walkToPoint, doorOpen: world.doorOpen, use: (t: string) => (t.startsWith('#') ? world.use(t) : rat(t)) });
    Object.assign(r.ports, { now: () => world.now, sleep: world.sleep });
    const map: LeverDoorMap = { [G]: { wcid: 5, reset: 30, openers: [{ guid: S1, wcid: 1001, kind: 'use', cell: 0x01e20114, x: 10, y: 10, z: -6, via: [] }], skipped: 0 } };
    const rec = await run(r, 'navto npc 1273', { spawns: RAT, leverDoors: map });
    expect(rec).toMatchObject({ result: 'pass', failure: null });
    expect(r.shard.navtos()).toEqual([]);
    const spot = `point ${ROOM_B} 77.68 -20.2 0 within 3`;
    expect(world.acts.filter((c) => c.startsWith('point ')).length).toBeGreaterThanOrEqual(2);
    expect(world.acts[0]).toBe(spot);
    expect(world.acts).toContain(`use ${hex(S1)}`);
    expect(world.acts.filter((c) => c === spot)).toHaveLength(2);
    expect(notes(rec).some((l) => l.startsWith('walked to baked spawn 1273 at 0x01E2012F'))).toBe(true);
  });

  const TWO_AT_ONE_SPOT: SpawnMap = { '1273': [sp('0x01E2012F', 40, -10, 0, 0, 'generator')], '555': [sp('0x01E2012F', 40, -10, 0, 0, 'generator')] };
  const NAMES = (w: number): string | null => (w === 1273 ? 'Rat' : w === 555 ? 'Owl' : null);
  const useOwl: Action = { kind: 'agent', op: 'walkUse', target: { wcid: 1273, name: 'Rat' }, candidates: [{ wcid: 1273, name: 'Rat' }, { wcid: 555, name: 'Owl' }] };

  it('two wcids share a spot and B is the one in view: B is the pick, not the first of the list', async () => {
    const r = rig({ creatures: [{ name: 'Owl', kind: 'monster' }] });
    const rec = await runPlan(planOf([shardAct('navto npc 1273,555'), travel, useOwl]), r.ports, { strict: true, retries: 0, spawns: TWO_AT_ONE_SPOT, weenieName: NAMES });
    expect(rec.result).toBe('pass');
    expect(r.shard.navtos()).toEqual([]);
    expect(r.used).toEqual(['Owl']);
    expect(notes(rec).some((l) => l.includes('the target in view at the spot is 555, not 1273'))).toBe(true);
  });

  it('two wcids share a spot and neither is in view (or the one is dying, or it is not a creature): the spawn pick stands, and the server is not asked', async () => {
    for (const creatures of [[], [{ name: 'Owl', kind: 'monster', dying: true }], [{ name: 'Owl', kind: 'item' }]]) {
      const r = rig({ creatures });
      const rec = await runPlan(planOf([shardAct('navto npc 1273,555'), travel, useOwl]), r.ports, { strict: true, retries: 0, spawns: TWO_AT_ONE_SPOT, weenieName: NAMES });
      expect(rec.result).toBe('pass');
      expect(r.shard.navtos()).toEqual([]);
      expect(r.used).toEqual(['Rat']);
    }
  });

  it('both in view: the spawn pick stands; a port that cannot list creatures keeps it too', async () => {
    const both = rig({ creatures: [{ name: 'Owl', kind: 'monster' }, { name: 'Rat', kind: 'monster' }] });
    await runPlan(planOf([shardAct('navto npc 1273,555'), travel, useOwl]), both.ports, { strict: true, retries: 0, spawns: TWO_AT_ONE_SPOT, weenieName: NAMES });
    expect(both.used).toEqual(['Rat']);
    const blind = rig();
    await runPlan(planOf([shardAct('navto npc 1273,555'), travel, useOwl]), blind.ports, { strict: true, retries: 0, spawns: TWO_AT_ONE_SPOT, weenieName: NAMES });
    expect(blind.used).toEqual(['Rat']);
  });

  it('a lever stop in the server travel after a failed baked walk does not re-run the baked walk: one walk, not two', async () => {
    const G = 0x70000001, S1 = 0x70000010;
    const blocker = { kind: 'lever-only', doors: [{ guid: G, name: 'Iron Door' }] };
    const r = rig({ walkAnswers: [{ ok: false, text: 'stuck 4.0 m short' }], travelAnswers: [{ ok: false, text: 'travel failed (stuck) after 1.0 s (1 step): no way on', reason: 'stuck', blocker }] });
    const world = new LeverWorld();
    world.addDoor(G, 'Iron Door', 30);
    world.addOpener({ guid: S1, kind: 'use', toggles: [G] });
    const agent = r.ports.agent as unknown as Record<string, unknown>;
    const rat = agent.use as (t: string) => Promise<unknown>;
    Object.assign(agent, { walkTo: world.walkTo, doorOpen: world.doorOpen, use: (t: string) => (t.startsWith('#') ? world.use(t) : rat(t)) });
    Object.assign(r.ports, { now: () => world.now, sleep: world.sleep });
    const map: LeverDoorMap = { [G]: { wcid: 5, reset: 30, openers: [{ guid: S1, wcid: 1001, kind: 'use', cell: 0x01e20114, x: 10, y: 10, z: -6, via: [] }], skipped: 0 } };
    const rec = await run(r, 'navto npc 1273', { spawns: RAT, leverDoors: map });
    expect(rec).toMatchObject({ result: 'pass', failure: null });
    expect(r.walks).toHaveLength(1);
    expect(r.trips).toBe(2);
    expect(r.shard.navtos()).toEqual(['navto npc 1273', 'navto npc 1273']);
    expect(notes(rec).filter((l) => l.startsWith('server navto (the walk to baked spawn'))).toHaveLength(1);
  });

  it('a walk to a spawn with no measured route gets the short timeout; a measured one keeps the long one, capped', async () => {
    const landRat: SpawnMap = { '1273': [sp('0x72020010', 40, 10)] };
    const unmeasured = rig({ body: LAND_BODY, noRouteLengths: true });
    await runPlan(planOf([shardAct('navto npc 1273'), travel600]), unmeasured.ports, { strict: true, retries: 0, spawns: landRat });
    expect(unmeasured.walks.map((w) => w.timeoutMs)).toEqual([60_000]);
    const measured = rig({ routes: [30] });
    await runPlan(planOf([shardAct('navto npc 1273'), travel600]), measured.ports, { strict: true, retries: 0, spawns: RAT });
    expect(measured.walks.map((w) => w.timeoutMs)).toEqual([140_000]);
    const shortTrip = rig({ routes: [30] });
    await run(shortTrip, 'navto npc 1273', { spawns: RAT });
    expect(shortTrip.walks.map((w) => w.timeoutMs)).toEqual([120_000]);
  });

  it('an unmeasured landscape spawn far above or below the body is left to the server, a measured one at the same height is walked', async () => {
    const high: SpawnMap = { '1273': [sp('0x72020010', 40, 10, 25)] };
    const r = rig({ body: LAND_BODY, noRouteLengths: true });
    const rec = await run(r, 'navto npc 1273', { spawns: high });
    expect(r.walks).toEqual([]);
    expect(r.shard.navtos()).toEqual(['navto npc 1273']);
    expect(notes(rec).some((l) => l.startsWith('server navto (no nearby baked spawn is reachable on foot') && l.includes('more than 6 m above or below'))).toBe(true);
    const measured = rig({ body: LAND_BODY, routes: [60] });
    await run(measured, 'navto npc 1273', { spawns: high });
    expect(measured.walks).toHaveLength(1);
    const flat = rig({ body: LAND_BODY, noRouteLengths: true });
    await run(flat, 'navto npc 1273', { spawns: { '1273': [sp('0x72020010', 40, 10, 5.5)] } });
    expect(flat.walks).toHaveLength(1);
  });

  it('a walk that does not arrive: the next-ranked spawn is tried once, and the server is not asked when it arrives', async () => {
    const spawns: SpawnMap = { '1273': [sp('0x01E20101', 30, -10), sp('0x01E2012F', 60, -10), sp('0x01E20140', 90, -10)] };
    const r = rig({ walkAnswers: [{ ok: false, text: 'stuck 4.0 m short' }] });
    const rec = await run(r, 'navto npc 1273', { spawns });
    expect(rec.result).toBe('pass');
    expect(r.walks.map((w) => w.point.x)).toEqual([30, 60]);
    expect(r.shard.navtos()).toEqual([]);
    expect(rec.steps[0].travel?.map((t) => [t.outcome, t.reason])).toEqual([['failed', 'bakedwalk'], ['arrived', null]]);
  });

  it('both tries fail: exactly two walks, then the server navto and travel, with a failed entry for each walk', async () => {
    const spawns: SpawnMap = { '1273': [sp('0x01E20101', 30, -10), sp('0x01E2012F', 60, -10), sp('0x01E20140', 90, -10)] };
    const r = rig({ walkAnswers: [{ ok: false, text: 'stuck A' }, { ok: false, text: 'stuck B' }] });
    const rec = await run(r, 'navto npc 1273', { spawns });
    expect(rec.result).toBe('pass');
    expect(r.walks).toHaveLength(2);
    expect(r.shard.navtos()).toEqual(['navto npc 1273']);
    expect(rec.steps[0].travel?.map((t) => [t.outcome, t.reason])).toEqual([['failed', 'bakedwalk'], ['failed', 'bakedwalk'], ['arrived', null]]);
    expect(notes(rec).some((l) => l.startsWith('server navto (') && l.includes('stuck A') && l.includes('stuck B'))).toBe(true);
  });

  it('both tries share one 140 s budget: the second walk gets what the first left, and none when nothing is left', async () => {
    const spawns: SpawnMap = { '1273': [sp('0x01E20101', 30, -10), sp('0x01E2012F', 60, -10)] };
    const split = rig({ routes: [10, 20], walkMs: 100_000, walkAnswers: [{ ok: false, text: 'stuck A' }, { ok: false, text: 'stuck B' }] });
    await runPlan(planOf([shardAct('navto npc 1273'), travel600]), split.ports, { strict: true, retries: 0, spawns, guideTimeoutMs: 10_000_000 });
    expect(split.walks.map((w) => w.timeoutMs)).toEqual([140_000, 40_000]);
    const spent = rig({ routes: [10, 20], walkMs: 140_000, walkAnswers: [{ ok: false, text: 'stuck A' }] });
    const rec = await runPlan(planOf([shardAct('navto npc 1273'), travel600]), spent.ports, { strict: true, retries: 0, spawns, guideTimeoutMs: 10_000_000 });
    expect(spent.walks).toHaveLength(1);
    expect(spent.shard.navtos()).toEqual(['navto npc 1273']);
    expect(rec.steps[0].travel?.[0]).toMatchObject({ outcome: 'failed', reason: 'bakedwalk' });
  });

  it('the run summary says a failed baked walk failed, without the goto fallback wording', async () => {
    const spawns: SpawnMap = { '1273': [sp('0x01E20101', 30, -10), sp('0x01E2012F', 60, -10)] };
    const r = rig({ walkAnswers: [{ ok: false, text: 'stuck A' }, { ok: false, text: 'stuck B' }] });
    const rec = await run(r, 'navto npc 1273', { spawns });
    expect(computeTotals([rec]).travel).toEqual({ arrived: 1, failed: 2, bakedFailed: 2 });
    const head = { runId: 'r', label: 'l', startedAt: 't', guidesSha: SHA, playbookSha: SHA, clientSha: 'c', character: 'Ch' };
    const summary = renderSummary(buildReport(head, [rec], null, [])).join('\n');
    expect(summary).toContain('- travel: 1 arrived, 2 failed\n');
    expect(summary).not.toContain('2 failed (the goto fallback ran)');
    // A mix: one failed goto-fallback travel besides the baked ones names how many were baked.
    const mixed = { ...rec, steps: [{ ...rec.steps[0], travel: [...rec.steps[0].travel!, { outcome: 'failed' as const, reason: 'stuck', fallbackUsed: true, elapsedMs: 1 }] }] };
    expect(renderSummary(buildReport(head, [mixed], null, [])).join('\n')).toContain('- travel: 1 arrived, 3 failed (2 baked spawn walks; the goto fallback ran for the rest)');
    // No baked failure: the old wording stays.
    const plain = { ...rec, steps: [{ ...rec.steps[0], travel: [{ outcome: 'failed' as const, reason: 'stuck', fallbackUsed: true, elapsedMs: 1 }] }] };
    expect(renderSummary(buildReport(head, [plain], null, [])).join('\n')).toContain('- travel: 0 arrived, 1 failed (the goto fallback ran)');
  });

  it('two components joined only by a portal: the spawn in the other component is dropped and the walk goes to the reachable one; with only the other one, the server\'s navto is used', async () => {
    const both: SpawnMap = { '1273': [sp('0x01E2012F', 20, -10), sp('0x01E20140', 30, -10)] };
    // The body stands in component A; the first spawn is in A (route 15 m), the second in B (the page says -1: no walk joins them).
    const r = rig({ routes: [15, -1] });
    await run(r, 'navto npc 1273', { spawns: both });
    expect(r.walks.map((w) => w.point.x)).toEqual([20]);
    expect(r.shard.navtos()).toEqual([]);
    const onlyB: SpawnMap = { '1273': [sp('0x01E20140', 30, -10)] };
    const b = rig({ routes: [-1] });
    const rec = await run(b, 'navto npc 1273', { spawns: onlyB });
    expect(b.walks).toEqual([]);
    expect(b.shard.navtos()).toEqual(['navto npc 1273']);
    expect(b.trips).toBe(1);
    expect(notes(rec).some((l) => l.startsWith('server navto (no nearby baked spawn is reachable on foot (1 with no route this body can take (none in the cell graph, or one that needs a drop or leap it cannot make)'))).toBe(true);
  });

  it('an answer of "still in progress" is not an arrival: the walk is stopped and the server\'s navto runs', async () => {
    const r = rig({ walkAnswers: [{ ok: true, text: 'walkTo is still in progress after 240 s and keeps going: ac_wait types=task-done to hear when it finishes, or ac_observe to see where you are' }] });
    const rec = await run(r, 'navto npc 1273', { spawns: RAT });
    expect(r.stops).toBe(1);
    expect(r.shard.navtos()).toEqual(['navto npc 1273']);
    expect(notes(rec).some((l) => l.startsWith('walked to baked spawn'))).toBe(false);
    expect(notes(rec).some((l) => l.startsWith('server navto (the walk to baked spawn 1273') && l.includes('still running'))).toBe(true);
    expect(rec.steps[0].travel?.map((t) => [t.outcome, t.reason])).toEqual([['failed', 'bakedwalk'], ['arrived', null]]);
  });

  it('the world is waited for before anything is read or walked: settled first, then the body, the routes and the walk', async () => {
    const r = rig({ settled: { ready: true } });
    await run(r, 'navto npc 1273', { spawns: RAT });
    expect(r.order).toEqual(['settle', 'body', 'route', 'walk']);
  });

  it('the body still in portal space (or the zone unknown): no body read, no route read, no walk; the server\'s navto runs', async () => {
    const r = rig({ settled: { ready: false, why: 'the screen is portal-space, not the world' } });
    const rec = await run(r, 'navto npc 1273', { spawns: RAT });
    expect(r.order).toEqual(['settle']);
    expect(r.walks).toEqual([]);
    expect(r.shard.navtos()).toEqual(['navto npc 1273']);
    expect(notes(rec)).toContain('server navto (the world is not settled: the screen is portal-space, not the world)');
  });

  it('a baked walk to a creature does not stop short of a sleeping pack: avoidMonsters is off', async () => {
    const r = rig();
    await run(r, 'navto npc 1273', { spawns: RAT });
    expect(r.walkOpts).toEqual([{ avoidMonsters: false }]);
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

  it('walkableUnmeasured: a measured route always passes; an unmeasured one only on the landscape, within 6 m of the body\'s height', () => {
    const c = (cell: number, z: number, routeM: number | null) => ({ wcid: 1, spawn: sp('0x01E20101', 0, 0, z), point: body(cell, 0, 0, z), straightM: 1, routeM });
    const IN = 0x01e20101, OUT = 0x72020010;
    expect(walkableUnmeasured(body(IN, 0, 0, 0), c(IN, 50, 70))).toBe(true);
    expect(walkableUnmeasured(body(OUT, 0, 0, 0), c(OUT, 6, null))).toBe(true);
    expect(walkableUnmeasured(body(OUT, 0, 0, 0), c(OUT, -6, null))).toBe(true);
    expect(walkableUnmeasured(body(OUT, 0, 0, 0), c(OUT, 6.1, null))).toBe(false);
    expect(walkableUnmeasured(body(OUT, 0, 0, 10), c(OUT, -1, null))).toBe(false);
    // indoors, no verdict is not "no walls": the server decides
    expect(walkableUnmeasured(body(IN, 0, 0, 0), c(IN, 0, null))).toBe(false);
    expect(walkableUnmeasured(body(OUT, 0, 0, 0), c(IN, 0, null))).toBe(false);
    expect(walkableUnmeasured(body(IN, 0, 0, 0), c(OUT, 0, null))).toBe(false);
    expect(UNMEASURED_DZ_M).toBe(6);
  });

  it('rankByRoute drops a spawn no walk reaches (ROUTE_UNREACHABLE), keeps the rest in order', () => {
    const map: SpawnMap = { '7': [sp('0x01E20101', 5, 0), sp('0x01E20101', 10, 0), sp('0x01E20101', 15, 0)] };
    const c = spawnsInArea(map, [7], body(0x01e20101));
    expect(ROUTE_UNREACHABLE).toBe(-1);
    expect(rankByRoute(c, [-1, 30, 20]).map((x) => x.point.x)).toEqual([15, 10]);
    expect(rankByRoute(c, [-1, -1, -1])).toEqual([]);
    expect(rankByRoute(c, [-1, null, undefined]).map((x) => x.point.x)).toEqual([10, 15]);
  });

  it('bodyPointOf turns the page\'s global `where` into the walker\'s landblock-local frame', () => {
    expect(bodyPointOf({ x: 0x01 * 192 + 12.5, y: 0xe2 * 192 + 3, z: -6, cell: 0x01e20101 })).toEqual({ cell: 0x01e20101, x: 12.5, y: 3, z: -6 });
    expect(bodyPointOf(null)).toBeNull();
    expect(bodyPointOf({ x: 1, y: 1, z: 1, cell: 0 })).toBeNull();
  });
});

describe('waitSettled', () => {
  const probe = (script: { screens: string[]; zones: string[]; wheres: Array<{ x: number; y: number; z: number; cell: number } | null> }) => {
    let t = 0;
    const log: string[] = [];
    const next = <T,>(a: T[], i: { n: number }): T => a[Math.min(i.n++, a.length - 1)];
    const si = { n: 0 }, zi = { n: 0 }, wi = { n: 0 };
    return {
      log,
      p: {
        screen: async () => { log.push('screen'); return next(script.screens, si); },
        where: async () => { log.push('where'); return next(script.wheres, wi); },
        zone: async () => { log.push('zone'); return next(script.zones, zi); },
        sleep: async (ms: number) => { t += ms; },
        now: () => t,
      },
    };
  };
  const at = (x: number, cell = 0x01e20101) => ({ x, y: 0, z: 0, cell });

  it('portal space, then the world with a moving body, then still with the zone unknown, then ready', async () => {
    const f = probe({ screens: ['portal-space', 'portal-space', 'world'], wheres: [at(0), at(5), at(5), at(5), at(5), at(5)], zones: ['unknown', 'outside'] });
    expect(await waitSettled(f.p, 15_000)).toEqual({ ready: true });
  });

  it('the zone never answers: not ready, and it says why, after the budget', async () => {
    const f = probe({ screens: ['world'], wheres: [at(1)], zones: ['unknown'] });
    expect(await waitSettled(f.p, 3000)).toEqual({ ready: false, why: 'the server has not said which zone this is yet' });
  });

  it('stuck in portal space: not ready; a body that moves 0.5 m or less counts as still, one that changes cell does not', async () => {
    expect(await waitSettled(probe({ screens: ['portal-space'], wheres: [at(1)], zones: ['outside'] }).p, 2000)).toEqual({ ready: false, why: 'the screen is portal-space, not the world' });
    expect(await waitSettled(probe({ screens: ['world'], wheres: [at(1), at(1.4)], zones: ['outside'] }).p, 2000)).toEqual({ ready: true });
    const f = probe({ screens: ['world'], wheres: [at(1, 0x01e20101), at(1, 0x01e20102)], zones: ['outside'] });
    expect(await waitSettled(f.p, 300)).toMatchObject({ ready: false, why: 'the position is still changing' });
  });
});

describe('playbook: the optional spawns section', () => {
  const base = { schema: 2, guidesSha: SHA, guides: {}, dropped: [], writers: {}, weenies: {}, carriers: {}, items: {} };

  it('a playbook with no spawns loads and has none', () => {
    expect(parsePlaybook(JSON.stringify(base)).spawns).toBeUndefined();
  });

  it('a spawns section loads as given', () => {
    const spawns = { '1273': [{ cell: '0x01E2012F', x: 77.68, y: -20.2, z: 0, realm: 0, via: 'direct' }, { cell: '0x01E0010C', x: 24.2, y: -20, z: 0.005, realm: 1, via: 'generator', gen: 1000088 }] };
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

  it('plans with the body\'s own fall limits, never an unlimited drop', () => {
    const asked: Array<Record<string, unknown> | undefined> = [];
    (host as unknown as { route: (...a: unknown[]) => unknown }).route = (...a) => { asked.push(a[4] as Record<string, unknown>); return [a[3]]; };
    api.routeLengths([{ cell: LB + 0x12f, x: 18, y: -4, z: 0 }]);
    expect(asked).toHaveLength(1);
    expect(Number.isFinite(asked[0]?.maxDrop)).toBe(true);
  });

  it('no route between two rooms of one landblock on a whole graph is ROUTE_UNREACHABLE; on a part-loaded graph, or a host that cannot say, it is no verdict', () => {
    host.routeTo = null;
    const farRoom = [{ cell: LB + 0x140, x: 30, y: 10, z: 0 }];
    host.cellGraphComplete = () => true;
    expect(api.routeLengths(farRoom)).toEqual([ROUTE_UNREACHABLE]);
    expect(ROUTE_UNREACHABLE).toBe(PAGE_UNREACHABLE);
    host.cellGraphComplete = () => false;
    expect(api.routeLengths(farRoom)).toEqual([null]);
    host.cellGraphComplete = undefined;
    expect(api.routeLengths(farRoom)).toEqual([null]);
  });

  it('two components joined only by a portal: the room of the body\'s component has a length, the other is unreachable', () => {
    host.cellGraphComplete = () => true;
    const A = LB + 0x12f, B = LB + 0x140;
    (host as unknown as { route: (...a: unknown[]) => unknown }).route = (...a) => ((a[2] as number) === B ? null : [a[3]]);
    expect(api.routeLengths([{ cell: A, x: 13, y: -6, z: 0 }, { cell: B, x: 30, y: 10, z: 0 }])).toEqual([5, ROUTE_UNREACHABLE]);
  });

  it('answers a list in order, one entry per point', () => {
    host.routeTo = [];
    const out = api.routeLengths([{ cell: LB + 0x12f, x: 13, y: -6, z: 0 }, { cell: 0x01e30101, x: 1, y: 1, z: 0 }, { cell: LB + 0x140, x: 10, y: 10, z: 0 }]);
    expect(out).toEqual([5, null, 20]);
  });
});

/**
 * A baked spawn in a dungeon sits in the landblock frame, which runs outside 0-192 (the academy's rooms sit at local y -50..-20). The spawn goes through the real chain: `pointTarget`
 * (the walker's map-coordinate text and height) into the page's own `walkTo`, whose `coordsCell` must land in the room whose floor is under it, on the spawn's own storey.
 */
/** The page's surface walkTo, the call the daemon makes (not AgentApi.walkTo itself). */
const surfaceWalk = (a: AgentApi, target: string, o: Record<string, unknown>): ReturnType<AgentApi['walkTo']> => (a.surface().walkTo as (t: string, o: Record<string, unknown>) => ReturnType<AgentApi['walkTo']>)(target, o);

describe('the surface walkTo (the daemon\'s path) forwards the storey height', () => {
  it('z reaches AgentApi.walkTo (a non-finite z is dropped); the other options still go through', () => {
    const api = new AgentApi(new FakeHost());
    const spy = vi.spyOn(api, 'walkTo').mockResolvedValue({ ok: true, message: '' } as never);
    const walkTo = api.surface().walkTo as (t: string, o?: Record<string, unknown>) => unknown;
    void walkTo('10.0N, 20.0E', { within: 3, z: 12.5, timeoutMs: 5000, avoidMonsters: false });
    expect(spy.mock.calls[0][1]).toMatchObject({ within: 3, z: 12.5, timeoutMs: 5000, avoidMonsters: false });
    void walkTo('10.0N, 20.0E', { within: 3, z: Number.NaN });
    expect(spy.mock.calls[1][1]).not.toHaveProperty('z');
    void walkTo('10.0N, 20.0E', { within: 3 });
    expect(spy.mock.calls[2][1]).not.toHaveProperty('z');
  });
});

describe('a negative-local dungeon spawn through the real walkTo', () => {
  const ACADEMY = 0x72020000, HALL_A = 0x72020273, HALL_B = 0x72020274, LOFT = 0x72020310;
  const floors = (lb: number, x: number, y: number): Array<{ cell: number; z: number }> => {
    if (lb !== ACADEMY || y < -50 || y > -20 || x < 60 || x > 90) return [];
    return x < 75 ? [{ cell: HALL_A, z: 0 }] : [{ cell: LOFT, z: 6.8 }, { cell: HALL_B, z: 0 }];
  };
  let host: FakeHost;
  let api: AgentApi;
  let routedTo: number[];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.cell = HALL_A; host.me.x = 66.8; host.me.y = -38.1; host.me.z = 0;
    host.cellSealed = (c) => ((c & 0xffff) < 0x100 ? false : (c >>> 16) === 0x7202);
    host.floorsAt = floors;
    host.routeTo = [];
    routedTo = [];
    const route = host.route;
    host.route = (fc, f, tc, to) => { routedTo.push(tc >>> 0); return route(fc, f, tc, to); };
  });
  afterEach(() => { api.stopMoving(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('a spawn at y -30 in the next hall is walked as that hall (routed to it, not the loft over it)', async () => {
    const spawn = sp('0x72020274', 82, -30, 0);
    const { target, z } = pointTarget({ cell: 0x72020274, x: spawn.x, y: spawn.y, z: spawn.z });
    const p = surfaceWalk(api, target, { within: 3, z });
    let out: Awaited<typeof p> | null = null;
    void p.then((r) => { out = r; });
    for (let t = 0; t < 15_000 && out === null; t += 100) { tick(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
    expect(out).toMatchObject({ ok: true });
    expect(routedTo).toContain(HALL_B);
    expect(routedTo).not.toContain(LOFT);
    expect(Math.hypot(host.me.x - 82, host.me.y + 30)).toBeLessThan(3.5);
  });

  it('the same spot on the loft\'s storey (z 6.8) is walked as the loft', async () => {
    const { target, z } = pointTarget({ cell: LOFT, x: 82, y: -30, z: 6.8 });
    void surfaceWalk(api, target, { within: 3, z });
    tick(api, host, 300);
    expect(routedTo).toContain(LOFT);
    expect(routedTo).not.toContain(HALL_B);
  });
});

describe('live spawns outrank event-only ones (WaffleACE #2798 eventOnly)', () => {
  const ev = (cell: string, x: number, y: number, z = 0): PlaybookSpawn => ({ ...sp(cell, x, y, z), eventOnly: true });
  // 1273 is live far down the dungeon (x 90); 1274 is event-only and much nearer (x 12). Two wcids of one `navto npc` list.
  const MIXED: SpawnMap = { '1273': [sp('0x01E2012F', 90, -10)], '1274': [ev('0x01E20101', 12, -10)] };

  it('a nearer event-only spawn loses to a farther live one: the walk goes to the live one, and the note does not call it event-only', async () => {
    const r = rig();
    const rec = await run(r, 'navto npc 1273,1274', { spawns: MIXED });
    expect(r.walks.map((w) => w.point.x)).toEqual([90]);
    expect(r.routeAsks[0].map((p) => p.x)).toEqual([90]);
    expect(r.shard.navtos()).toEqual([]);
    expect(notes(rec).some((l) => l.startsWith('walked to baked spawn 1273 at 0x01E2012F') && !l.includes('event-only'))).toBe(true);
  });

  it('within ONE wcid: its live spawn is walked to, not its nearer event-only one', async () => {
    const r = rig();
    await run(r, 'navto npc 1273', { spawns: { '1273': [ev('0x01E20101', 12, -10), sp('0x01E2012F', 90, -10)] } });
    expect(r.walks.map((w) => w.point.x)).toEqual([90]);
  });

  it('the live one is in another landblock: the server navto runs, WITHOUT the event-only wcid in its list, and the step says so', async () => {
    const r = rig();
    const rec = await run(r, 'navto npc 1273,1274', { spawns: { '1273': [sp('0x01E30101', 10, 10)], '1274': [ev('0x01E20101', 12, -10)] } });
    expect(r.walks).toEqual([]);
    expect(r.shard.navtos()).toEqual(['navto npc 1273']);
    expect(notes(rec).some((l) => l.startsWith('navto without event-only 1274'))).toBe(true);
  });

  it('all candidates event-only: kept, the nearest is walked to, and the action line says it is event-only', async () => {
    const r = rig();
    const rec = await run(r, 'navto npc 1273,1274', { spawns: { '1273': [ev('0x01E2012F', 90, -10)], '1274': [ev('0x01E20101', 12, -10)] } });
    expect(r.walks.map((w) => w.point.x)).toEqual([12]);
    expect(r.shard.navtos()).toEqual([]);
    expect(notes(rec).some((l) => l === `walked to baked spawn 1274 at 0x01E20101 (2.0 m by route)${EVENT_ONLY_NOTE}`)).toBe(true);
  });

  it('all event-only and none in the area: the server navto keeps the whole list and the step says every candidate is event-only', async () => {
    const r = rig({ body: { cell: 0x01e30101, x: 10, y: -10, z: 0 } });
    const rec = await run(r, 'navto npc 1273,1274', { spawns: { '1273': [ev('0x01E2012F', 90, -10)], '1274': [ev('0x01E20101', 12, -10)] } });
    expect(r.shard.navtos()).toEqual(['navto npc 1273,1274']);
    expect(notes(rec).some((l) => l.includes('event-only') && l.includes('world event'))).toBe(true);
  });

  it('an old playbook (no eventOnly key anywhere) walks and navtos exactly as before', async () => {
    const r = rig();
    const rec = await run(r, 'navto npc 1273,1274', { spawns: { '1273': [sp('0x01E2012F', 90, -10)], '1274': [sp('0x01E20101', 12, -10)] } });
    expect(r.walks.map((w) => w.point.x)).toEqual([12]);
    expect(notes(rec).some((l) => l.includes('event-only') || l.startsWith('navto without'))).toBe(false);
  });

  it('spawnPool: the live spawns when any is live (in wcid then playbook order), else all of them; other realms never count', () => {
    expect(spawnPool(MIXED, [1274, 1273], 0).map((x) => x.wcid)).toEqual([1273]);
    // The spawn choice itself (what the executor ranks by route): the nearer event-only spawn of 1274 is not a candidate while 1273 has a live one.
    expect(spawnsInArea(MIXED, [1273, 1274], { cell: ROOM_A, x: 10, y: -10, z: 0 }).map((c) => c.wcid)).toEqual([1273]);
    expect(spawnPool({ '1': [ev('0x01E20101', 1, 1), ev('0x01E20101', 2, 2)] }, [1], 0)).toHaveLength(2);
    expect(spawnPool({ '1': [ev('0x01E20101', 1, 1), sp('0x01E20101', 2, 2, 0, 1)] }, [1], 0).map((x) => x.spawn.x)).toEqual([1]);
    expect(spawnPool({ '1': [ev('0x01E20101', 1, 1), sp('0x01E20101', 2, 2, 0, 1)] }, [1], 1).map((x) => x.spawn.x)).toEqual([2]);
  });

  it('liveNavto: drops the event-only wcids only when another is live; keeps a wcid with no spawn row; leaves other verbs alone', () => {
    const map: SpawnMap = { '1': [sp('0x01E20101', 1, 1)], '2': [ev('0x01E20101', 2, 2)], '4': [ev('0x01E20101', 4, 4), sp('0x01E20101', 5, 5)] };
    expect(liveNavto('navto npc 1,2,3,4', map, 0)).toEqual({ verb: 'navto npc 1,3,4', dropped: [2], eventOnlyAll: false });
    expect(liveNavto('navto npc 2,3', map, 0)).toEqual({ verb: 'navto npc 2,3', dropped: [], eventOnlyAll: true });
    expect(liveNavto('navto npc 3', map, 0)).toEqual({ verb: 'navto npc 3', dropped: [], eventOnlyAll: false });
    expect(liveNavto('navto set 5', map, 0)).toEqual({ verb: 'navto set 5', dropped: [], eventOnlyAll: false });
    expect(liveNavto('navto npc 1,2', map, 1)).toEqual({ verb: 'navto npc 1,2', dropped: [], eventOnlyAll: false });
  });

  it('spawnWalkNote: only an event-only spawn carries the event-only wording', () => {
    const cand = (spawn: PlaybookSpawn) => ({ wcid: 7, spawn, point: { cell: 0x01e20101, x: 1, y: 1, z: 0 }, straightM: 5, routeM: 6 });
    expect(spawnWalkNote(cand(sp('0x01E20101', 1, 1)))).toBe('walked to baked spawn 7 at 0x01E20101 (6.0 m by route)');
    expect(spawnWalkNote(cand(ev('0x01E20101', 1, 1)))).toBe(`walked to baked spawn 7 at 0x01E20101 (6.0 m by route)${EVENT_ONLY_NOTE}`);
  });

  it('the validator accepts eventOnly true and false and names a non-boolean', () => {
    const base = { schema: 2, guidesSha: SHA, guides: {}, dropped: [], writers: {}, weenies: {}, carriers: {}, items: {} };
    const good = { '1273': [{ cell: '0x01E2012F', x: 1, y: 2, z: 0, realm: 0, via: 'direct', eventOnly: true }, { cell: '0x01E2012F', x: 1, y: 2, z: 0, realm: 0, via: 'direct', eventOnly: false }] };
    expect(parsePlaybook(JSON.stringify({ ...base, spawns: good })).spawns).toEqual(good);
    for (const bad of ['yes', 1, null, 'true']) {
      try { parsePlaybook(JSON.stringify({ ...base, spawns: { '1273': [{ ...good['1273'][0], eventOnly: bad }] } })); throw new Error('accepted'); } catch (e) {
        expect(e).toBeInstanceOf(PlaybookError);
        expect((e as PlaybookError).issues.join('\n')).toContain('spawns.1273[0].eventOnly: a boolean is required');
      }
    }
  });
});
