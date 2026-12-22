/**
 * Strict playtest, items inside a chest: the playbook says a `generated` source has `where` 8 (the generator profile's RegenLocationType.Contain: the item is created INSIDE
 * the generator) and lists the chest's lock under `containers`. The planner walks to the chest (`navto npc`, so the baked spawn walk applies) and takes the item out
 * (`takeFrom`); the executor finds the chest beside the body, loots it (the agent unlocks a locked one: a key, then a lockpick) and reads the shard for the item.
 * The chain is the Bandit Castle Prison's (a key in each chest opens the next); the fixtures use its real wcids. Pure: no browser, no shard.
 */
import { describe, expect, it } from 'vitest';
import { parsePlaybook, PlaybookError, isContainerSource, isGroundSource, type Condition, type Guide, type GuideStep, type Playbook } from '../tools/playtest/playbook.ts';
import { describeAction, planGuide, type Action, type Plan, type PlannedStep } from '../tools/playtest/planner.ts';
import { runPlan, defaultGuideTimeoutMs, TAKE_CHEST_WITHIN_M, TAKE_FIND_MS, TAKE_BUDGET_S, type ExecOptions, type ExecPorts } from '../tools/playtest/executor.ts';
import type { ReplyStatus, ShardResult } from '../tools/playtest/shard-control.ts';
import { containersOf, lootAnswer } from '../tools/playtest/session.ts';
import { result } from '../tools/ac-agent/tools.ts';
import { planItemWcids } from '../tools/playtest/run-data.ts';

const KEY1 = 1278, KEY2 = 1279, CHEST1 = 1304, CHEST2 = 1305, KILLER = 1273;
const step = (id: string, done: Condition, extra: Partial<GuideStep> = {}): GuideStep => ({ id, text: `step ${id}`, done, ...extra });
const guideOf = (steps: GuideStep[]): Guide => ({ id: 'G', title: 'G', tier: 'A', requires: [], landblockSets: {}, steps, complete: { allSteps: true } });
const spawn = (cell: string) => ({ cell, x: 10, y: 20, z: -12, realm: 0, via: 'direct' as const });

function pbOf(o: { items?: Playbook['items']; spawns?: Playbook['spawns']; containers?: Playbook['containers']; weenies?: Record<string, { type: number; name: string | null }> } = {}): Playbook {
  return {
    schema: 2, guidesSha: '0123456789abcdef', guides: { G: guideOf([step('cell', { hasItem: KEY2 })]) }, dropped: [], writers: {}, carriers: {},
    weenies: { [CHEST1]: { type: 20, name: 'Chest' }, [CHEST2]: { type: 20, name: 'Chest' }, [KEY1]: { type: 22, name: 'Key' }, [KEY2]: { type: 22, name: 'Key' }, [KILLER]: { type: 10, name: 'Giant White Rat' }, ...(o.weenies ?? {}) },
    items: o.items ?? { [KEY2]: [{ kind: 'generated', source: CHEST1, where: 8 }] },
    spawns: o.spawns ?? { [CHEST1]: [spawn('0x01E20179')] },
    containers: o.containers ?? { [CHEST1]: { locked: true, resistLockpick: 150, keys: [KEY1] } },
  };
}
const planCell = (pb: Playbook): PlannedStep => planGuide(pb, 'G', { strict: true }).steps.find((s) => s.id === 'cell')!;
const lines = (s: PlannedStep): string[] => s.actions.map(describeAction);

// ------------------------------------------------------------------------------------------------------------------------------------------ planner

describe('planner: an item inside a chest', () => {
  it('a generated source with where 8 is a container source, not a ground one', () => {
    expect(isContainerSource({ kind: 'generated', source: 1, where: 8 })).toBe(true);
    // ACE's GeneratorProfile.Spawn checks Specific (4), then Scatter (2), then Contain (8): Contain with either of the others spawns on the ground
    for (const where of [12, 10, 14, 9 | 4]) {
      expect(isContainerSource({ kind: 'generated', source: 1, where }), `where ${where}`).toBe(false);
      expect(isGroundSource({ kind: 'generated', source: 1, where }), `where ${where}`).toBe(true);
    }
    expect(isContainerSource({ kind: 'generated', source: 1, where: 9 })).toBe(true); // Contain | OnTop: nothing before Contain
    expect(isContainerSource({ kind: 'generated', source: 1, where: 2 })).toBe(false); // Scatter: on the ground
    expect(isContainerSource({ kind: 'generated', source: 1 })).toBe(false); // an older export: no where, a ground item as before
    expect(isContainerSource({ kind: 'placed', landblock: '0x0001', where: 8 })).toBe(false);
    expect(isGroundSource({ kind: 'generated', source: 1, where: 8 })).toBe(false);
    expect(isGroundSource({ kind: 'generated', source: 1 })).toBe(true);
    expect(isGroundSource({ kind: 'placed', landblock: '0x0001' })).toBe(true);
  });

  it('the chest source plans: walk to the chest by `navto npc` (the baked spawn walk), then take the item out, carrying the lock', () => {
    const s = planCell(pbOf());
    expect(s.mode).toBe('real');
    expect(lines(s)).toEqual(['shard navto npc 1304', 'agent travel (600000ms)', 'takeFrom 1304 "Chest" the item 1279 "Key" (locked, pick 150, keys 1278)']);
    expect(s.actions[2]).toMatchObject({ kind: 'takeFrom', container: { wcid: CHEST1, name: 'Chest' }, item: { wcid: KEY2, name: 'Key' }, lock: { locked: true, resistLockpick: 150, keys: [KEY1] } });
  });

  it('with no containers entry the take still plans (the lock is only a hint), and an unplaced chest is walked by the server navto', () => {
    const s = planCell(pbOf({ containers: {}, spawns: {} }));
    expect(lines(s)).toEqual(['shard navto npc 1304', 'agent travel (600000ms)', 'takeFrom 1304 "Chest" the item 1279 "Key"']);
  });

  it('two chests hold the item: the one with a LIVE baked spawn is taken from, then one with any baked spawn, then the first listed (WaffleACE #2798 eventOnly)', () => {
    const items = (a: number, b: number): Playbook['items'] => ({ [KEY2]: [{ kind: 'generated', source: a, where: 8 }, { kind: 'generated', source: b, where: 8 }] });
    const live = spawn('0x01E20179');
    const evt = { ...spawn('0x01E2017A'), eventOnly: true as const };
    const chest = (pb: Playbook): number => { const a = planCell(pb).actions.find((x) => x.kind === 'takeFrom'); if (a === undefined || a.kind !== 'takeFrom') throw new Error('no takeFrom'); return a.container.wcid; };
    // the event-only chest is listed first and would win the old "first with a spawn" pick
    expect(chest(pbOf({ items: items(CHEST1, CHEST2), spawns: { [CHEST1]: [evt], [CHEST2]: [live] } }))).toBe(CHEST2);
    // a chest with one live and one event-only row is live
    expect(chest(pbOf({ items: items(CHEST1, CHEST2), spawns: { [CHEST1]: [evt], [CHEST2]: [evt, live] } }))).toBe(CHEST2);
    // none live: the first with any row, not the first listed
    expect(chest(pbOf({ items: items(CHEST1, CHEST2), spawns: { [CHEST2]: [evt] } }))).toBe(CHEST2);
    // no rows at all: the first listed; no eventOnly key anywhere: the first with a row, as before
    expect(chest(pbOf({ items: items(CHEST1, CHEST2), spawns: {} }))).toBe(CHEST1);
    expect(chest(pbOf({ items: items(CHEST1, CHEST2), spawns: { [CHEST1]: [live], [CHEST2]: [live] } }))).toBe(CHEST1);
    expect(chest(pbOf({ items: items(CHEST1, CHEST2), spawns: { [CHEST2]: [live] } }))).toBe(CHEST2);
  });

  it('a ground generated source beats a chest source of the same item: the data decides per source', () => {
    const pb = pbOf({ items: { [KEY2]: [{ kind: 'generated', source: CHEST1, where: 8 }, { kind: 'generated', source: 1500 }] }, weenies: { '1500': { type: 1, name: 'Key Spawner' } } });
    expect(lines(planCell(pb))).toEqual(['shard navto item 1279', 'agent travel (600000ms)', 'agent pickUp 1279 "Key"']);
  });

  it('a source with Contain AND Specific (where 12) is a ground pickup: the item spawns on the ground', () => {
    const pb = pbOf({ items: { [KEY2]: [{ kind: 'generated', source: CHEST1, where: 12 }] } });
    expect(lines(planCell(pb))).toEqual(['shard navto item 1279', 'agent travel (600000ms)', 'agent pickUp 1279 "Key"']);
  });

  it('a generated source with no where (an older export, or a ground profile) is the ground pickup it always was', () => {
    expect(lines(planCell(pbOf({ items: { [KEY2]: [{ kind: 'generated', source: 1500 }] } })))).toContain('agent pickUp 1279 "Key"');
  });

  it('two chests: the one with a baked spawn is chosen, whatever the order', () => {
    const pb = pbOf({ items: { [KEY2]: [{ kind: 'generated', source: CHEST2, where: 8 }, { kind: 'generated', source: CHEST1, where: 8 }] }, spawns: { [CHEST1]: [spawn('0x01E20179')] } });
    expect(lines(planCell(pb))[0]).toBe('shard navto npc 1304');
  });

  it('a corpse drop of the same item still wins over a chest (a historic destination), as it beat a ground source', () => {
    const pb = pbOf({ items: { [KEY2]: [{ kind: 'create', source: KILLER, destination: 9, chance: 1 }, { kind: 'generated', source: CHEST1, where: 8 }] } });
    expect(lines(planCell(pb)).some((l) => l.startsWith('fightLoot 1273'))).toBe(true);
  });

  it('the chain: the key one chest holds opens the next (each step is its own take, in guide order)', () => {
    const pb = pbOf({
      items: { [KEY1]: [{ kind: 'create', source: KILLER, destination: 1, chance: 1 }], [KEY2]: [{ kind: 'generated', source: CHEST1, where: 8 }] },
      containers: { [CHEST1]: { locked: true, resistLockpick: 150, keys: [KEY1] } },
    });
    pb.guides.G = guideOf([step('bridge', { hasItem: KEY1 }), step('cell', { hasItem: KEY2 })]);
    const plan: Plan = planGuide(pb, 'G', { strict: true });
    expect(plan.steps.map((s) => [s.id, lines(s)[2]])).toEqual([['bridge', 'fightLoot 1273 for 1278 (cap 3)'], ['cell', 'takeFrom 1304 "Chest" the item 1279 "Key" (locked, pick 150, keys 1278)']]);
  });

  it('the playbook validator takes a containers section and refuses a malformed one', () => {
    const ok = JSON.stringify({ ...pbOf(), guides: { G: guideOf([step('cell', { hasItem: KEY2 })]) } });
    expect(() => parsePlaybook(ok)).not.toThrow();
    const bad = JSON.stringify({ ...pbOf(), containers: { '1304': { locked: 'yes', resistLockpick: -1, keys: ['x'] }, abc: 5 } });
    expect(() => parsePlaybook(bad)).toThrow(PlaybookError);
    try { parsePlaybook(bad); } catch (e) { expect((e as PlaybookError).issues.join('\n')).toMatch(/containers\.1304\.locked[\s\S]*resistLockpick[\s\S]*keys[\s\S]*containers\.abc/); }
  });

  it('the observe list: only `container` objects are chests (a corpse and a monster are not)', () => {
    expect(containersOf({ nearby: [{ guid: 1, name: 'Corpse of Rat', kind: 'corpse', dist: 1 }, { guid: 2, name: 'Chest', kind: 'container', dist: 3.5 }, { guid: 3, name: 'Rat', kind: 'monster', dist: 2 }] })).toEqual([{ guid: 2, name: 'Chest', dist: 3.5 }]);
    // no distance, no way to tell which of two same-named chests it is: left out
    expect(containersOf({ nearby: [{ guid: 2, name: 'Chest', kind: 'container' }] })).toEqual([]);
    expect(containersOf(null)).toEqual([]);
  });
});

describe('run data: the chest item is reset between runs', () => {
  it('planItemWcids lists the item of a takeFrom, so its pickup-quest stamp is erased before the next run', () => {
    const pb = pbOf();
    const plan = planGuide(pb, 'G', { strict: true });
    expect(plan.steps.some((s) => s.actions.some((a) => a.kind === 'takeFrom'))).toBe(true);
    expect(planItemWcids(pb, 'G', plan)).toContain(KEY2);
    // from the plan alone (the guide's own conditions name nothing)
    const bare = { ...pb, guides: { G: { ...pb.guides.G, steps: [], complete: { allSteps: true } as Condition } } };
    expect(planItemWcids(bare as Playbook, 'G', plan)).toEqual([KEY2]);
  });
});

describe('the ac_loot answer carries the lock to the runner', () => {
  it('the page\'s `locked` reaches the tool data and the port answer; a plain failure carries none', () => {
    const out = result({ ok: false, locked: true, message: "Chest won't open: ..." });
    expect(out).toMatchObject({ isError: true, data: { locked: true } });
    expect(lootAnswer(out)).toMatchObject({ ok: false, locked: true });
    expect(result({ ok: false, message: 'never opened' }).data).toBeUndefined();
    expect(lootAnswer(result({ ok: false, message: 'never opened' }))).not.toHaveProperty('locked');
    expect(lootAnswer(result({ ok: true, taken: [5], message: 'took 1' }))).toEqual({ ok: true, taken: [5], message: 'took 1' });
  });
});

// ----------------------------------------------------------------------------------------------------------------------------------------- executor

const res = (verb: string, status: ReplyStatus, reason: string | null = null, kv: Record<string, string> = {}): ShardResult => ({ seq: 'g1', verb, status, reason, kv, lines: [] });
const NAMES: Record<number, string> = { [CHEST1]: 'Chest', [KEY2]: 'Key', [KEY1]: 'Key' };
const weenieName = (w: number): string | null => NAMES[w] ?? null;

class World {
  now = 0;
  sent: string[] = [];
  done = new Set<string>();
  inv = new Map<string, number>();
  /** The server tracks the quest: the step is done as soon as the item is in the pack. */
  doneWithItem = false;
  /** What `snapshot stamps` answers (the executor diffs it across a take). */
  stampList = '';
  call = async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
    this.sent.push([verb, ...args].join(' '));
    const a = args.map(String);
    switch (verb) {
      case 'reset': this.done.clear(); return res('reset', 'OK');
      case 'track': case 'goto': case 'navto': return res(verb, 'OK');
      case 'give': this.inv.set(a[0], (this.inv.get(a[0]) ?? 0) + Number(a[1] ?? 1)); return res('give', 'OK');
      case 'snapshot': return res('snapshot', 'OK', null, { stamps: this.stampList });
      case 'assert':
        if (a[0] === 'step') return res('assert-step', this.done.has(a[2]) === (a[3] === 'done') ? 'PASS' : 'FAIL');
        if (a[0] === 'guide') return res('assert-guide', this.done.has('s0') ? 'PASS' : 'FAIL');
        if (a[0] === 'item') {
          const held = (this.inv.get(a[1]) ?? 0) >= Number(a[2].replace('>=', ''));
          if (held && this.doneWithItem) this.done.add('s0');
          return res('assert-item', held ? 'PASS' : 'FAIL');
        }
        return res('assert', 'ERR', 'badargs');
      default: return res('-', 'ERR', 'badargs');
    }
  };
  until = async (verb: string, args: readonly (string | number)[], o: { timeoutMs?: number } = {}): Promise<ShardResult> => {
    const start = this.now;
    for (;;) {
      const r = await this.call(verb, args);
      if (r.status === 'PASS' || this.now - start >= (o.timeoutMs ?? 20_000)) return r;
      this.now += 1500;
    }
  };
  recentChat = (): string[] => [];
}

const CHEST_GUID = 0x70000123;

/** The agent: a chest beside the body (from `chestAt` ms), a pack, and what a loot of it does. The chest is locked unless `locked` is false; a key in the pack, then a lockpick, opens it (the ladder lives in AgentApi.loot). */
class Agent {
  loots: Array<{ container: number; match: string }> = [];
  lootOpts: Array<{ unlock?: boolean } | undefined> = [];
  pack: Array<'key' | 'pick'> = [];
  locked = true;
  chestAt: number | null = 0;
  chestName = 'Chest';
  /** Further chests round the body (their names and distances), listed after the one the take is for, as observe lists them. */
  others: Array<{ guid: number; name: string; dist: number }> = [];
  /** The distance of the chest the loot works on (CHEST_GUID). */
  chestDist = 2;
  /** The stamp a successful take writes on the shard, when the item stamps. */
  stampOnTake: string | null = null;
  /** What the chest holds is put in the pack by a loot that opens it. */
  holdsItem = true;
  lootOk = true;
  withoutPort = false;
  constructor(private readonly w: World) {
    Object.defineProperty(this, 'containersNear', { get: () => (this.withoutPort ? undefined : async () => (this.chestAt !== null && this.w.now >= this.chestAt ? [...this.others, { guid: CHEST_GUID, name: this.chestName, dist: this.chestDist }] : [])), enumerable: true });
  }
  walkTo = async () => ({ ok: true, text: 'arrived' });
  use = async () => ({ ok: true, text: 'done' });
  give = async () => ({ ok: true, text: 'done' });
  attack = async () => ({ ok: true, text: 'done' });
  waitChat = async () => ({ ok: true, text: '' });
  travel = async () => ({ ok: true, text: 'arrived', reason: null, elapsedMs: 1 });
  pickUp = async () => ({ ok: true, text: 'ok' });
  characterSheet = async () => '';
  autoplay = async () => ({ ok: true });
  scene = async () => null;
  equip = async () => ({ ok: true, text: 'wielded' });
  loot = async (container: number, match: string, opts?: { unlock?: boolean }): Promise<{ ok: boolean; taken?: number[]; message?: string; locked?: boolean }> => {
    this.loots.push({ container, match });
    this.lootOpts.push(opts);
    if (this.locked && this.pack.length === 0) return { ok: false, locked: true, message: `Chest won't open: Chest #${container.toString(16)} is locked and nothing you carry opens it: no key in your pack; no lockpick in your pack` };
    if (!this.lootOk) return { ok: false, message: 'looting timed out; took nothing' };
    if (!this.holdsItem) return { ok: true, taken: [], message: 'Chest is empty' };
    if (container !== CHEST_GUID) return { ok: true, taken: [], message: 'Chest is empty' }; // the wrong chest holds nothing
    this.w.inv.set(String(KEY2), 1);
    this.w.done.add('s0');
    if (this.stampOnTake !== null) this.w.stampList = `${this.stampOnTake}:1`;
    return { ok: true, taken: [999], message: 'took 1: Key' };
  };
}

function rig(): { w: World; agent: Agent; ports: ExecPorts } {
  const w = new World();
  const agent = new Agent(w);
  const ports: ExecPorts = { control: w, agent, log: () => undefined, now: () => w.now, sleep: async (ms) => { w.now += ms; }, dumpFailure: async () => null };
  return { w, agent, ports };
}
const shard = (verb: string): Action => ({ kind: 'shard', verb });
const SETUP: Action[] = [shard('reset quests G'), shard('reset inv'), shard('track G'), shard('goto step G s0')];
const takeFrom: Action = { kind: 'takeFrom', container: { wcid: CHEST1, name: 'Chest' }, item: { wcid: KEY2, name: 'Key' }, lock: { locked: true, resistLockpick: 150, keys: [KEY1] } };
const planOf = (actions: Action[]): Plan => ({
  guideId: 'G', tier: 'A', mode: 'full', notes: [], setup: SETUP, final: { kind: 'guide', guideId: 'G', state: 'complete' },
  steps: [{ id: 's0', idx: 0, mode: 'real', optional: false, actions, pre: { kind: 'step', guideId: 'G', stepId: 's0', state: 'notdone' }, post: { kind: 'step', guideId: 'G', stepId: 's0', state: 'done' } }],
});
const OPTS: ExecOptions = { strict: true, retries: 0, weenieName };

describe('executor: takeFrom', () => {
  it('opens the chest beside the body with the item\'s exact name and the shard confirms it: the step passes', async () => {
    const { w, agent, ports } = rig();
    agent.locked = false;
    const rec = await runPlan(planOf([takeFrom]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'pass', classification: null, failure: null });
    expect(agent.loots).toEqual([{ container: CHEST_GUID, match: '^Key$' }]);
    expect(agent.lootOpts).toEqual([{ unlock: true }]); // the strict take asks for the unlock; a plain loot does not
    expect(w.sent).toContain(`assert item ${KEY2} >=1`);
    expect(w.sent.filter((l) => /^(give|spawn|stamp|regen) /.test(l))).toEqual([]);
    expect(rec.steps[0].pickups?.[0]).toMatchObject({ outcome: 'real', reason: null, fallbackUsed: false });
  });

  it('a locked chest with a key in the pack: the loot opens it and the item is taken', async () => {
    const { agent, ports } = rig();
    agent.pack = ['key'];
    expect(await runPlan(planOf([takeFrom]), ports, OPTS)).toMatchObject({ result: 'pass' });
    expect(agent.loots).toHaveLength(1);
  });

  it('a locked chest with a lockpick in the pack: the loot opens it and the item is taken', async () => {
    const { agent, ports } = rig();
    agent.pack = ['pick'];
    expect(await runPlan(planOf([takeFrom]), ports, OPTS)).toMatchObject({ result: 'pass' });
  });

  it('a locked chest with no key and no lockpick: strict `locked`, naming the chest, what the playbook says of the lock and what was missing, after ONE loot (no retry, no give)', async () => {
    const { w, agent, ports } = rig();
    const rec = await runPlan(planOf([takeFrom]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^locked: Chest #70000123 stays shut \(the playbook: locked, picks at 150, keys 1278\): Chest won't open: .*no key in your pack; no lockpick in your pack/);
    expect(agent.loots).toHaveLength(1);
    expect(w.inv.get(String(KEY2))).toBeUndefined();
    expect(w.sent.filter((l) => /^give /.test(l))).toEqual([]);
  });

  it('no chest of that name beside the body: strict `nocontainer` after the find window', async () => {
    const { w, agent, ports } = rig();
    agent.chestName = 'Barrel';
    const t0 = w.now;
    const rec = await runPlan(planOf([takeFrom]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^nocontainer: no "Chest" \(the container 1304\) within 8 m of the body after 20 s/);
    expect(agent.loots).toEqual([]);
    expect(w.now - t0).toBeGreaterThanOrEqual(TAKE_FIND_MS);
  });

  it('a chest that streams in a few seconds after the walk is found', async () => {
    const { agent, ports } = rig();
    agent.locked = false;
    agent.chestAt = 6000;
    expect(await runPlan(planOf([takeFrom]), ports, OPTS)).toMatchObject({ result: 'pass' });
  });

  it('a port that cannot list containers fails `nocontainer` saying so', async () => {
    const { agent, ports } = rig();
    agent.withoutPort = true;
    const rec = await runPlan(planOf([takeFrom]), ports, OPTS);
    expect(rec.failure?.reason).toMatch(/^nocontainer: this agent port cannot list the containers/);
  });

  it('two chests of one name: the nearest one within reach is opened, though the other is listed first (the Bandit Castle\'s two stand about 31 m apart)', async () => {
    const { agent, ports } = rig();
    agent.locked = false;
    agent.others = [{ guid: 0x70000999, name: 'Chest', dist: 31 }, { guid: 0x70000888, name: 'chest', dist: TAKE_CHEST_WITHIN_M - 0.5 }];
    agent.chestDist = 3;
    const rec = await runPlan(planOf([takeFrom]), ports, OPTS);
    expect(rec.result, JSON.stringify(rec.failure)).toBe('pass');
    expect(agent.loots).toEqual([{ container: CHEST_GUID, match: '^Key$' }]);
  });

  it('only a far chest of that name (31 m off, the other castle chest): strict `nocontainer` after the find window, and it is never looted', async () => {
    const { w, agent, ports } = rig();
    agent.locked = false;
    agent.chestDist = 31;
    const t0 = w.now;
    const rec = await runPlan(planOf([takeFrom]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^nocontainer: no "Chest" \(the container 1304\) within 8 m of the body after 20 s/);
    expect(agent.loots).toEqual([]);
    expect(w.now - t0).toBeGreaterThanOrEqual(TAKE_FIND_MS);
  });

  it('a chest just past the reach is not the one; just inside it is', async () => {
    const out = rig();
    out.agent.chestDist = TAKE_CHEST_WITHIN_M + 0.1;
    expect((await runPlan(planOf([takeFrom]), out.ports, OPTS)).failure?.reason).toMatch(/^nocontainer/);
    const inn = rig();
    inn.agent.locked = false;
    inn.agent.chestDist = TAKE_CHEST_WITHIN_M;
    expect((await runPlan(planOf([takeFrom]), inn.ports, OPTS)).result).toBe('pass');
  });

  it('a stamp-leaf take (expectStamp): the stamp the item writes on the shard passes the step; the item without it fails `nostamp:<name>`', async () => {
    const withStamp: Action = { ...takeFrom, expectStamp: 'KeyStamp' } as Action;
    const a = rig();
    a.agent.locked = false;
    a.agent.stampOnTake = 'KeyStamp';
    const ok = await runPlan(planOf([withStamp]), a.ports, OPTS);
    expect(ok.result, JSON.stringify(ok.failure)).toBe('pass');
    expect(ok.steps[0].stampDiff).toEqual([{ name: 'KeyStamp', from: null, to: 1 }]);
    const b = rig();
    b.agent.locked = false;
    const bad = await runPlan(planOf([withStamp]), b.ports, OPTS);
    expect(bad).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(bad.failure?.reason).toMatch(/^nostamp:KeyStamp: took Key out of Chest but stamp KeyStamp did not appear/);
    expect(b.agent.loots).toHaveLength(1);
  });

  it('an opened chest that does not hold the item (empty, or the loot fails): strict `notaken`, after two tries', async () => {
    const a = rig();
    a.agent.locked = false;
    a.agent.holdsItem = false;
    const rec = await runPlan(planOf([takeFrom]), a.ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^notaken: Key is not in the pack after opening Chest #70000123 .*the last loot said: Chest is empty/);
    expect(a.agent.loots).toHaveLength(2);
    const b = rig();
    b.agent.locked = false;
    b.agent.lootOk = false;
    expect((await runPlan(planOf([takeFrom]), b.ports, OPTS)).failure?.reason).toMatch(/^notaken: .*looting timed out/);
  });

  it('an item already in the pack is not taken again: no loot, outcome held', async () => {
    const { w, agent, ports } = rig();
    w.inv.set(String(KEY2), 1);
    w.doneWithItem = true;
    const rec = await runPlan(planOf([takeFrom]), ports, OPTS);
    expect(rec.result, JSON.stringify(rec.failure)).toBe('pass');
    expect(agent.loots).toEqual([]);
    expect(rec.steps[0].pickups?.[0]).toMatchObject({ outcome: 'held' });
  });

  it('the guide budget grows by TAKE_BUDGET_S for each take in a strict plan only', () => {
    const base = defaultGuideTimeoutMs(planOf([shard('navto npc 1')]), true);
    expect(defaultGuideTimeoutMs(planOf([takeFrom]), true) - base).toBe(TAKE_BUDGET_S * 1000);
    expect(defaultGuideTimeoutMs(planOf([takeFrom]), false)).toBe(base);
  });

  it('a takeFrom cannot run in setup', async () => {
    const { ports } = rig();
    const plan = { ...planOf([shard('navto npc 1')]), setup: [...SETUP, takeFrom] };
    expect((await runPlan(plan, ports, OPTS)).result).toBe('fail');
  });
});
