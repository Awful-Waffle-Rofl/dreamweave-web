/**
 * Strict playtest, an item bought from a shop: the playbook lists a `create` source whose destination is Shop (4) on a Vendor weenie (12). The planner walks to the
 * seller (`navto npc`, several sellers in one list so the server picks the nearest) and buys ONE (`buy`); the executor opens the shop, reads price and currency from
 * the window, buys once through the page's own buy and reads the shard for the item. Money is part of the run setup: given only when the purse is short.
 * Literals here are fixtures. Pure: no browser, no shard, a simulated clock.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost } from './_harness/agentFake.ts';
import type { Condition, Guide, GuideStep, ItemSource, Playbook } from '../tools/playtest/playbook.ts';
import { describeAction, planGuide, type Action, type Plan, type PlannedStep } from '../tools/playtest/planner.ts';
import { runPlan, defaultGuideTimeoutMs, BUY_BUDGET_S, BUY_CONFIRM_MS, type ExecOptions, type ExecPorts } from '../tools/playtest/executor.ts';
import type { ReplyStatus, ShardResult } from '../tools/playtest/shard-control.ts';
import type { ShopView } from '../tools/playtest/runner-core.ts';
import { makeAgentPort } from '../tools/playtest/session.ts';
import { loadRunSetup, parseRunSetup, withRunSetup } from '../tools/playtest/run-setup.ts';
import { TOOL_CALLER, type ToolCaller } from '../tools/ac-agent/tools.ts';
import { planItemWcids } from '../tools/playtest/run-data.ts';

const ITEM = 700, SELLER = 800, SELLER2 = 801, MOB = 900, CHEST = 950, KEY = 960, NPC = 970, COIN = 273, OTHER = 701;
const step = (id: string, done: Condition, extra: Partial<GuideStep> = {}): GuideStep => ({ id, text: `step ${id}`, done, ...extra });
const guideOf = (steps: GuideStep[]): Guide => ({ id: 'G', title: 'G', tier: 'A', requires: [], landblockSets: {}, steps, complete: { allSteps: true } });
const spawn = (cell: string, extra: { eventOnly?: boolean } = {}) => ({ cell, x: 10, y: 20, z: 0, realm: 0, via: 'direct' as const, ...extra });
const shop = (source: number): ItemSource => ({ kind: 'create', source, destination: 4, chance: 1 });

function pbOf(o: { items?: Playbook['items']; spawns?: Playbook['spawns']; steps?: GuideStep[] } = {}): Playbook {
  return {
    schema: 2, guidesSha: '0123456789abcdef', guides: { G: guideOf(o.steps ?? [step('s0', { hasItem: ITEM })]) }, dropped: [], writers: {}, carriers: {},
    weenies: {
      [ITEM]: { type: 22, name: 'Rest Key' }, [OTHER]: { type: 22, name: 'Other Key' }, [KEY]: { type: 22, name: 'Chest Key' }, [SELLER]: { type: 12, name: 'Apple Seller' }, [SELLER2]: { type: 12, name: 'Pear Seller' },
      [MOB]: { type: 10, name: 'Rat' }, [CHEST]: { type: 20, name: 'Chest' }, [NPC]: { type: 10, name: 'Giver' },
    },
    items: o.items ?? { [ITEM]: [shop(SELLER)] },
    spawns: o.spawns ?? { [SELLER]: [spawn('0xBE900102')], [SELLER2]: [spawn('0xA9B40020')] },
    containers: {},
  };
}
const stepOf = (pb: Playbook, id = 's0'): PlannedStep => planGuide(pb, 'G', { strict: true }).steps.find((s) => s.id === id)!;
const lines = (pb: Playbook): string[] => stepOf(pb).actions.map(describeAction);
const BUY = 'buy 700 "Rest Key" from 800 "Apple Seller"';

// ------------------------------------------------------------------------------------------------------------------------------------------ planner

describe('planner: an item a shop sells', () => {
  it('a Shop create row on a Vendor is a real source: walk to the seller and buy', () => {
    const s = stepOf(pbOf());
    expect(s.mode).toBe('real');
    expect(s.actions.map(describeAction)).toEqual(['shard navto npc 800', 'agent travel (600000ms)', BUY]);
    expect(planGuide(pbOf(), 'G', { strict: true }).mode).toBe('full');
  });

  it('a Shop row on a weenie that is no Vendor, and a Vendor row with another destination, stay gaps', () => {
    expect(stepOf(pbOf({ items: { [ITEM]: [shop(MOB)] } })).mode).toBe('gap');
    expect(stepOf(pbOf({ items: { [ITEM]: [{ kind: 'create', source: SELLER, destination: 16, chance: 1 }] } })).mode).toBe('gap');
    expect(stepOf(pbOf({ items: { [ITEM]: [{ kind: 'treasure', source: SELLER }] } })).mode).toBe('gap');
  });

  it('comes after a corpse drop, a ground item and a container', () => {
    expect(lines(pbOf({ items: { [ITEM]: [shop(SELLER), { kind: 'create', source: MOB, destination: 8, chance: 1 }] } }))).toContain('fightLoot 900 for 700 (cap 3)');
    expect(lines(pbOf({ items: { [ITEM]: [shop(SELLER), { kind: 'placed', landblock: '0x0001' }] } })).join(';')).toContain('pickUp');
    expect(lines(pbOf({ items: { [ITEM]: [shop(SELLER), { kind: 'generated', source: CHEST, where: 8 }] } })).join(';')).toContain('takeFrom 950');
  });

  it('comes before the gap of a give that was never earned, and before the gap of a source the planner cannot walk', () => {
    expect(lines(pbOf({ items: { [ITEM]: [shop(SELLER), { kind: 'give', source: NPC }] } }))).toContain(BUY);
    expect(lines(pbOf({ items: { [ITEM]: [{ kind: 'treasure', source: MOB }, shop(SELLER)] } }))).toContain(BUY);
  });

  it('a give the NPC hands back for a hand-in still wins over the shop: the reward is assumed, not bought', () => {
    const items: Playbook['items'] = { [ITEM]: [shop(SELLER), { kind: 'give', source: NPC }], [OTHER]: [] };
    const steps = [step('hand', { handIn: OTHER, npc: NPC }), step('s0', { hasItem: ITEM })];
    const plan = planGuide(pbOf({ items, steps }), 'G', { strict: true });
    expect(plan.steps.flatMap((s) => s.actions).filter((a) => a.kind === 'buy')).toEqual([]);
  });

  it('a held item buys nothing', () => {
    const steps = [step('first', { hasItem: ITEM }), step('s0', { hasItem: ITEM })];
    expect(stepOf(pbOf({ steps })).actions).toEqual([]);
  });

  it('several sellers: one `navto npc` list, the server picks, and the buy carries the candidates', () => {
    const s = stepOf(pbOf({ items: { [ITEM]: [shop(SELLER), shop(SELLER2)] } }));
    expect(s.actions[0]).toMatchObject({ verb: 'navto npc 800,801' });
    expect(s.actions[2]).toMatchObject({ kind: 'buy', candidates: [{ wcid: SELLER }, { wcid: SELLER2 }] });
  });

  it('the seller the step names or pins is used even when other sources exist', () => {
    const items: Playbook['items'] = { [ITEM]: [shop(SELLER), shop(SELLER2), { kind: 'create', source: MOB, destination: 8, chance: 1 }, { kind: 'placed', landblock: '0x0001' }] };
    for (const extra of [{ npc: SELLER2 }, { pin: { wcid: SELLER2 } }]) {
      const s = stepOf(pbOf({ items, steps: [step('s0', { hasItem: ITEM }, extra)] }));
      expect(s.actions.map(describeAction)).toEqual(['shard navto npc 801', 'agent travel (600000ms)', 'buy 700 "Rest Key" from 801 "Pear Seller"']);
    }
    // with no seller named, the drop wins as ever
    expect(lines(pbOf({ items })).join(';')).toContain('fightLoot 900');
  });

  it('a seller that only spawns during a world event, or nowhere, ranks after a live one, and is still planned when it is the only one', () => {
    const items: Playbook['items'] = { [ITEM]: [shop(SELLER), shop(SELLER2)] };
    const spawns: Playbook['spawns'] = { [SELLER]: [spawn('0xBE900102', { eventOnly: true })], [SELLER2]: [spawn('0xA9B40020')] };
    expect(stepOf(pbOf({ items, spawns })).actions[0]).toMatchObject({ verb: 'navto npc 801,800' });
    expect(stepOf(pbOf({ items, spawns: { [SELLER2]: [spawn('0xA9B40020')] } })).actions[0]).toMatchObject({ verb: 'navto npc 801,800' });
    expect(lines(pbOf({ spawns: { [SELLER]: [spawn('0xBE900102', { eventOnly: true })] } }))).toContain(BUY);
    expect(lines(pbOf({ spawns: {} }))).toContain(BUY);
  });

  it('the bought item counts among the plan items', () => {
    const pb = pbOf({ steps: [step('s0', { stamp: 'x' })] });
    const plan = planOf([buy]);
    expect(planItemWcids(pb, 'G', plan)).toEqual([ITEM]);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------ executor

const res = (verb: string, status: ReplyStatus, reason: string | null = null, kv: Record<string, string> = {}): ShardResult => ({ seq: '1', verb, status, reason, kv, lines: [] });

class World {
  now = 0;
  sent: string[] = [];
  done = new Set<string>();
  inv = new Map<string, number>();
  navtoPick: number | null = null;
  /** `reset inv` empties the pack, coins too (attempts after the first start from nothing). */
  clearOnReset = false;
  /** A server whose `assert item` does not add the stacks up: it answers for one stack of 250 only. */
  countsOneStack = false;
  call = async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
    this.sent.push([verb, ...args].join(' '));
    const a = args.map(String);
    switch (verb) {
      case 'reset': this.done.clear(); if (this.clearOnReset && a[0] === 'inv') this.inv.clear(); return res('reset', 'OK');
      case 'track': case 'goto': return res(verb, 'OK');
      case 'navto': return res(verb, 'OK', null, this.navtoPick !== null ? { wcid: String(this.navtoPick) } : {});
      case 'give': this.inv.set(a[0], (this.inv.get(a[0]) ?? 0) + Number(a[1] ?? 1)); return res('give', 'OK');
      case 'snapshot': return res('snapshot', 'OK', null, { stamps: '' });
      case 'assert':
        if (a[0] === 'step') return res('assert-step', this.done.has(a[2]) === (a[3] === 'done') ? 'PASS' : 'FAIL');
        if (a[0] === 'guide') return res('assert-guide', this.done.has('s0') ? 'PASS' : 'FAIL');
        if (a[0] === 'item') {
          const have = this.countsOneStack ? Math.min(250, this.inv.get(a[1]) ?? 0) : this.inv.get(a[1]) ?? 0;
          if (have >= 1 && a[1] === String(ITEM)) this.done.add('s0');
          return res('assert-item', have >= Number(a[2].replace('>=', '')) ? 'PASS' : 'FAIL', null, { have: String(have) });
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

/** The agent: a seller whose window lists `rows` at a price, and what a buy does to the pack. */
class Agent {
  opened: string[] = [];
  buys: Array<{ item: string; amount: number; vendor: string }> = [];
  view: ShopView = { name: 'Apple Seller', guid: 0x70000800, currency: 'Pyreals', items: [{ guid: 0x80000001, name: 'Apple', price: 2 }, { guid: 0x80000002, name: 'Rest Key', price: 233 }] };
  purse: number | undefined = 1000;
  openOk = true;
  /** What the buy answers, and whether the item reaches the pack. */
  buyOk = true;
  buyText = 'bought Rest Key for 233 pyreals';
  lands = true;
  /** ms the clock moves while the shop opens. */
  openTakesMs = 0;
  withoutPort = false;
  constructor(private readonly w: World) {
    const open = async (target: string) => {
      this.opened.push(target);
      this.w.now += this.openTakesMs;
      return this.openOk ? { ok: true, text: 'window open', shop: this.view, ...(this.purse !== undefined ? { purse: this.purse } : {}) } : { ok: false, text: "Apple Seller's vendor window did not open (ac_use Apple Seller answered): you are too busy" };
    };
    Object.defineProperty(this, 'openShop', { get: () => (this.withoutPort ? undefined : open) });
  }
  buy = async (item: string, amount: number, vendor: string) => {
    this.buys.push({ item, amount, vendor });
    if (this.lands) this.w.inv.set(String(item === '#80000003' ? OTHER : ITEM), amount);
    return { ok: this.buyOk, text: this.buyText };
  };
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
  loot = async () => ({ ok: false });
}

function rig(): { w: World; agent: Agent; ports: ExecPorts } {
  const w = new World();
  const agent = new Agent(w);
  const ports: ExecPorts = { control: w, agent, log: () => undefined, now: () => w.now, sleep: async (ms) => { w.now += ms; }, dumpFailure: async () => null };
  return { w, agent, ports };
}
const shard = (verb: string): Action => ({ kind: 'shard', verb });
const SETUP: Action[] = [shard('reset quests G'), shard('reset inv'), shard('track G'), shard('goto step G s0')];
const buy: Action = { kind: 'buy', target: { wcid: SELLER, name: 'Apple Seller' }, item: { wcid: ITEM, name: 'Rest Key' } };
function planOf(actions: Action[]): Plan {
  return {
    guideId: 'G', tier: 'A', mode: 'full', notes: [], setup: SETUP, final: { kind: 'guide', guideId: 'G', state: 'complete' },
    steps: [{ id: 's0', idx: 0, mode: 'real', optional: false, actions, pre: { kind: 'step', guideId: 'G', stepId: 's0', state: 'notdone' }, post: { kind: 'step', guideId: 'G', stepId: 's0', state: 'done' } }],
  };
}
const OPTS: ExecOptions = { strict: true, retries: 0, weenieName: (w) => ({ [ITEM]: 'Rest Key', [OTHER]: 'Other Key', [SELLER]: 'Apple Seller', [SELLER2]: 'Pear Seller' })[w] ?? null };
const gives = (w: World): string[] => w.sent.filter((l) => /^give /.test(l));
const notes = (rec: Awaited<ReturnType<typeof runPlan>>): string => (rec.steps.find((s) => s.id === 's0')?.actions ?? []).join('\n');

describe('executor: buy', () => {
  it('opens the shop, buys exactly one by its row, the shard confirms it, and the record says what, from whom and for how much', async () => {
    const { w, agent, ports } = rig();
    const rec = await runPlan(planOf([buy]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'pass', classification: null, failure: null });
    expect(agent.opened).toEqual(['Apple Seller']);
    expect(agent.buys).toEqual([{ item: '#80000002', amount: 1, vendor: '#70000800' }]);
    expect(notes(rec)).toContain('bought "Rest Key" (700) from "Apple Seller" (800) for 233 pyreals (purse before: 1000)');
    expect(gives(w)).toEqual([]);
  });

  it('a held item is not bought again', async () => {
    const { w, agent, ports } = rig();
    w.inv.set(String(ITEM), 1);
    const plan = planOf([buy]);
    await runPlan(plan, ports, OPTS);
    expect(agent.opened).toEqual([]);
    expect(agent.buys).toEqual([]);
  });

  it('not enough money: fails naming the price and the purse, buys nothing and gives nothing', async () => {
    const { w, agent, ports } = rig();
    agent.purse = 10;
    const rec = await runPlan(planOf([buy]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^nomoney: "Rest Key" \(700\) costs 233 pyreals at "Apple Seller" \(800\) and the purse holds 10/);
    expect(agent.buys).toEqual([]);
    expect(gives(w)).toEqual([]);
  });

  it('a shop that takes another currency is a gap that names the currency', async () => {
    const { agent, ports } = rig();
    agent.view = { ...agent.view, currency: 'Colosseum Coins' };
    const rec = await runPlan(planOf([buy]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'data-gap', classification: 'data-gap' });
    expect(rec.failure?.reason).toMatch(/^currency: "Apple Seller" \(800\) trades in Colosseum Coins/);
    expect(agent.buys).toEqual([]);
  });

  it('a shop that does not sell it is missing data, with what the shop does list', async () => {
    const { agent, ports } = rig();
    agent.view = { ...agent.view, items: [{ guid: 0x80000001, name: 'Apple', price: 2 }] };
    const rec = await runPlan(planOf([buy]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'data-gap', classification: 'data-gap' });
    expect(rec.failure?.reason).toMatch(/^notsold: "Apple Seller" \(800\) does not sell "Rest Key" \(700\).*its shop lists 1: Apple/);
    expect(agent.buys).toEqual([]);
  });

  it('a refused buy is a step failure with the shop\'s own words, after ONE buy', async () => {
    const { w, agent, ports } = rig();
    agent.buyOk = false;
    agent.lands = false;
    agent.buyText = 'Rest Key was not bought (no money taken)\n  You do not have enough pack space.';
    const rec = await runPlan(planOf([buy]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^notbought: .*You do not have enough pack space\./s);
    expect(agent.buys).toHaveLength(1);
    expect(w.now).toBeLessThan(BUY_BUDGET_S * 1000);
  });

  it('a reply that says nothing was sent because the shop window is not there ends at once', async () => {
    for (const text of ["Apple Seller's vendor window did not open (ac_use Apple Seller answered):\ntoo far", 'Apple Seller #70000800 is no vendor (vendor= names the shopkeeper whose window to open)']) {
      const { w, agent, ports } = rig();
      agent.buyOk = false;
      agent.lands = false;
      agent.buyText = text;
      const rec = await runPlan(planOf([buy]), ports, OPTS);
      expect(rec.failure?.reason).toMatch(/^notbought: /);
      expect(w.now).toBeLessThan(BUY_BUDGET_S * 1000);
      expect(agent.buys).toHaveLength(1);
    }
  });

  it('the pack decides, not the reply: an ok reply with nothing in the pack fails', async () => {
    const { w, agent, ports } = rig();
    agent.lands = false;
    const rec = await runPlan(planOf([buy]), ports, OPTS);
    expect(rec.failure?.reason).toMatch(/^notbought: /);
    expect(w.now).toBeGreaterThanOrEqual(BUY_CONFIRM_MS);
    expect(agent.buys).toHaveLength(1);
  });

  it('the pack decides, not the reply: a failed reply with the item in the pack passes', async () => {
    const { agent, ports } = rig();
    agent.buyOk = false;
    agent.buyText = 'no answer from Apple Seller';
    expect(await runPlan(planOf([buy]), ports, OPTS)).toMatchObject({ result: 'pass' });
    expect(agent.buys).toHaveLength(1);
  });

  it('a shop that will not open fails with what the use answered', async () => {
    const { agent, ports } = rig();
    agent.openOk = false;
    const rec = await runPlan(planOf([buy]), ports, { ...OPTS, walkTries: 1 });
    expect(rec).toMatchObject({ result: 'fail' });
    expect(rec.failure?.reason).toContain('you are too busy');
    expect(agent.buys).toEqual([]);
  });

  it('a port with no shop call fails by name', async () => {
    const { agent, ports } = rig();
    agent.withoutPort = true;
    expect((await runPlan(planOf([buy]), ports, OPTS)).failure?.reason).toMatch(/^noshop: /);
  });

  it('the buy has its own time limit: a shop that opens after it is not bought from', async () => {
    const { agent, ports } = rig();
    agent.openTakesMs = BUY_BUDGET_S * 1000 + 1;
    const rec = await runPlan(planOf([buy]), ports, OPTS);
    expect(rec.failure?.reason).toMatch(/^buytimeout: /);
    expect(agent.buys).toEqual([]);
  });

  it('the guide budget grows by the buy limit', () => {
    const without = defaultGuideTimeoutMs(planOf([{ kind: 'wait', ms: 1 }]), true);
    expect(defaultGuideTimeoutMs(planOf([buy]), true) - without).toBe(BUY_BUDGET_S * 1000);
  });

  it('several sellers: the one the server picked is named in the record; no pick is a failure, not a guess', async () => {
    const two: Action = { ...(buy as Extract<Action, { kind: 'buy' }>), candidates: [{ wcid: SELLER, name: 'Apple Seller' }, { wcid: SELLER2, name: 'Pear Seller' }] };
    const actions = [shard('navto npc 800,801'), { kind: 'agent', op: 'travel', timeoutMs: 1000 } as Action, two];
    const a = rig();
    a.w.navtoPick = SELLER2;
    const rec = await runPlan(planOf(actions), a.ports, OPTS);
    expect(rec).toMatchObject({ result: 'pass' });
    expect(a.agent.opened).toEqual(['Pear Seller']);
    expect(notes(rec)).toContain('from "Pear Seller" (801)');
    const b = rig();
    expect((await runPlan(planOf(actions), b.ports, OPTS)).failure?.reason).toMatch(/navto-no-wcid/);
    expect(b.agent.buys).toEqual([]);
  });
});

describe('executor: money in setup', () => {
  const PURSE = { wcid: COIN, name: 'Pyreal', perBuy: 600 };

  it('a short purse is topped up in setup, in gives the server takes, and listed as given', async () => {
    const { w, ports } = rig();
    w.inv.set(String(COIN), 40);
    const rec = await runPlan(planOf([buy]), ports, { ...OPTS, purse: PURSE });
    expect(rec).toMatchObject({ result: 'pass' });
    expect(gives(w)).toEqual(['give 273 250', 'give 273 250', 'give 273 60']);
    expect(w.sent.indexOf('give 273 60')).toBeLessThan(w.sent.indexOf('goto step G s0'));
    expect(rec.setupItems).toEqual([{ wcid: COIN, name: 'Pyreal x560', step: 's0' }]);
  });

  it('a full purse gets nothing and nothing is listed', async () => {
    const { w, ports } = rig();
    w.inv.set(String(COIN), 600);
    const rec = await runPlan(planOf([buy]), ports, { ...OPTS, purse: PURSE });
    expect(gives(w)).toEqual([]);
    expect(rec.setupItems).toBeUndefined();
  });

  it('a plan with no buy reads and gives no money', async () => {
    const { w, ports } = rig();
    await runPlan(planOf([{ kind: 'wait', ms: 1 }]), ports, { ...OPTS, purse: PURSE });
    expect(w.sent.filter((l) => l.includes('273'))).toEqual([]);
  });

  it('the run setup carries the money, and hands it to the executor', () => {
    const cfg = parseRunSetup('{"money": {"wcid": 273, "name": "Pyreal", "perBuy": 600}}');
    expect(withRunSetup(null, cfg)).toEqual({ extraSetup: [], kitEquip: [], purse: PURSE });
    expect(() => parseRunSetup('{"money": {"wcid": 273}}')).toThrow(/money/);
    expect(loadRunSetup().money?.perBuy).toBeGreaterThan(0);
  });
});

describe('review 936', () => {
  const PURSE = { wcid: COIN, name: 'Pyreal', perBuy: 600 };
  const two = (agent: Agent): void => { agent.view = { ...agent.view, items: [...agent.view.items, { guid: 0x80000003, name: 'Other Key', price: 5 }] }; };

  it('two rows of the name: data-gap naming the count, before paying', async () => {
    const { agent, ports } = rig();
    agent.view = { ...agent.view, items: [...agent.view.items, { guid: 0x80000009, name: 'Rest Key', price: 9 }] };
    const rec = await runPlan(planOf([buy]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'data-gap', classification: 'data-gap' });
    expect(rec.failure?.reason).toMatch(/^ambiguous: "Apple Seller" \(800\) lists 2 rows named "Rest Key"/);
    expect(agent.buys).toEqual([]);
  });

  it('nomoney is not retried', async () => {
    const { agent, ports } = rig();
    agent.purse = 10;
    const rec = await runPlan(planOf([buy]), ports, { ...OPTS, retries: 2 });
    expect(rec).toMatchObject({ result: 'fail', attempt: 1 });
    expect(agent.opened).toHaveLength(1);
  });

  it('a currency gap and a not-sold gap are not retried', async () => {
    for (const change of [{ currency: 'Colosseum Coins' }, { items: [] }]) {
      const { agent, ports } = rig();
      agent.view = { ...agent.view, ...change };
      expect(await runPlan(planOf([buy]), ports, { ...OPTS, retries: 2 })).toMatchObject({ result: 'data-gap', attempt: 1 });
      expect(agent.opened).toHaveLength(1);
    }
  });

  it('four gives of 250 are counted as 1000 by the check that follows them', async () => {
    const { w, ports } = rig();
    const rec = await runPlan(planOf([buy]), ports, { ...OPTS, purse: { ...PURSE, perBuy: 1000 } });
    expect(rec).toMatchObject({ result: 'pass' });
    const money = w.sent.filter((l) => l.includes(' 273 '));
    expect(money).toEqual(['assert item 273 >=1000', 'give 273 250', 'give 273 250', 'give 273 250', 'give 273 250', 'assert item 273 >=1000']);
  });

  it('a server that does not add the stacks up fails setup, before anything is bought', async () => {
    const { w, agent, ports } = rig();
    w.countsOneStack = true;
    const rec = await runPlan(planOf([buy]), ports, { ...OPTS, purse: PURSE });
    expect(rec).toMatchObject({ result: 'fail', classification: 'setup' });
    expect(rec.failure?.reason).toMatch(/^purse: still short of 600 of 273 after the gives/);
    expect(agent.opened).toEqual([]);
  });

  it('attempt 2 tops the purse up again and reports it once', async () => {
    const { w, agent, ports } = rig();
    w.clearOnReset = true;
    agent.lands = false;
    agent.buyText = 'Rest Key was not bought (no money taken)';
    const buyOnce = agent.buy;
    agent.buy = async (...args) => { agent.lands = agent.buys.length > 0; return buyOnce(...args); };
    const rec = await runPlan(planOf([buy]), ports, { ...OPTS, retries: 1, purse: PURSE });
    expect(rec).toMatchObject({ result: 'pass', attempt: 2, flaky: true });
    expect(gives(w)).toEqual(['give 273 250', 'give 273 250', 'give 273 100', 'give 273 250', 'give 273 250', 'give 273 100']);
    expect(rec.setupItems).toEqual([{ wcid: COIN, name: 'Pyreal x600', step: 's0' }]);
  });

  it('two buys in one plan: money for both, each bought once', async () => {
    const { w, agent, ports } = rig();
    two(agent);
    const second: Action = { kind: 'buy', target: { wcid: SELLER, name: 'Apple Seller' }, item: { wcid: OTHER, name: 'Other Key' } };
    const rec = await runPlan(planOf([buy, second]), ports, { ...OPTS, purse: PURSE });
    expect(rec).toMatchObject({ result: 'pass' });
    expect(rec.setupItems).toEqual([{ wcid: COIN, name: 'Pyreal x1200', step: 's0' }]);
    expect(agent.buys.map((b) => [b.item, b.amount])).toEqual([['#80000002', 1], ['#80000003', 1]]);
    expect(w.inv.get(String(OTHER))).toBe(1);
  });

  it('a travel right after a buy runs, and the action after it', async () => {
    const { agent, ports } = rig();
    const after: string[] = [];
    agent.travel = async () => { after.push(`travel after ${agent.buys.length} buy`); return { ok: true, text: 'arrived', reason: null, elapsedMs: 1 }; };
    agent.use = async () => { after.push('use'); return { ok: true, text: 'done' }; };
    const actions: Action[] = [buy, shard('navto npc 970'), { kind: 'agent', op: 'travel', timeoutMs: 1000 }, { kind: 'agent', op: 'walkUse', target: { wcid: NPC, name: 'Giver' } }];
    expect(await runPlan(planOf(actions), ports, OPTS)).toMatchObject({ result: 'pass' });
    expect(after).toEqual(['travel after 1 buy', 'use']);
  });

  it('the give-only scan ignores the seller the current step names: two unmapped gives stay unassumed', () => {
    const items: Playbook['items'] = { [ITEM]: [shop(SELLER), { kind: 'give', source: NPC }], [OTHER]: [{ kind: 'give', source: NPC }], [KEY]: [] };
    const steps = [step('s0', { allOf: [{ handIn: KEY, npc: NPC }, { hasItem: ITEM }] }, { pin: { wcid: SELLER } }), step('s1', { hasItem: OTHER })];
    expect(stepOf(pbOf({ items, steps }), 's1').mode).toBe('gap');
  });
});

describe('wire: the runner\'s buy through the page\'s own ac_buy and buyAt', () => {
  afterEach(() => { vi.useRealTimers(); });

  /** The server answers the one buy message `answersAfterMs` later (null: never). */
  async function wire(answersAfterMs: number | null, chat?: string, chatType?: number) {
    vi.useFakeTimers();
    const VENDOR = 0x70000800, ROW = 0x80000002;
    const host = new FakeHost();
    const api = new AgentApi(host);
    const w = new World();
    const agent = new Agent(w);
    const view = { name: 'Apple Seller', guid: VENDOR, currency: 'Pyreals', items: [{ guid: ROW, name: 'Rest Key', price: 233 }] };
    host.add({ guid: VENDOR, name: 'Apple Seller', objectDescFlags: 0x200 });
    host.me.pyreals = 1000;
    host.vendorOpen = view;
    host.vendorBuy = (g, n) => {
      host.sent.push(`buy ${g.toString(16)} x${n}`);
      if (chat !== undefined) setTimeout(() => api.pushChat(chat, chatType), 500);
      if (answersAfterMs !== null) setTimeout(() => { w.inv.set(String(ITEM), (w.inv.get(String(ITEM)) ?? 0) + n); host.me.pyreals! -= 233 * n; }, answersAfterMs);
      return true;
    };
    agent.view = view;
    const replies: string[] = [];
    const caller = {
      notice: null,
      call: async <T>(method: string, args: unknown[] = []) => {
        if (method !== 'buy') throw new Error(`unexpected ${method}`);
        const [i, n, v] = args as [number, number | null, number];
        const r = await api.buyAt(i, n, v);
        replies.push(r.message);
        return r as T;
      },
    } as ToolCaller;
    agent.buy = async (item: string, amount: number, vendor: string) => TOOL_CALLER.run(caller, () => makeAgentPort('wire').buy!(item, amount, vendor));
    const ports: ExecPorts = { control: w, agent, log: () => undefined, now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), dumpFailure: async () => null };
    const t0 = Date.now();
    let done: Awaited<ReturnType<typeof runPlan>> | null = null;
    void runPlan(planOf([buy]), ports, OPTS).then((r) => { done = r; });
    for (let t = 0; t < 2 * BUY_BUDGET_S * 1000 && done === null; t += 200) await vi.advanceTimersByTimeAsync(200);
    return { rec: done!, host, w, replies, tookMs: Date.now() - t0 };
  }

  it('an answer after 8 s: one buy message, one item, one price paid, and the step passes; the reply claims nothing', async () => {
    const { rec, host, w, replies } = await wire(8000);
    expect(host.sent).toEqual(['buy 80000002 x1']);
    expect(w.inv.get(String(ITEM))).toBe(1);
    expect(host.me.pyreals).toBe(767);
    expect(rec).toMatchObject({ result: 'pass' });
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatch(/^Apple Seller has not answered about Rest Key yet: it may still sell it\. Check your pack and purse/);
    expect(replies[0]).not.toMatch(/not bought|no money taken/);
  });

  it('goods are never resent, whatever the reply text holds: a passing chat line with the resend\'s words buys once', async () => {
    const { rec, host, replies } = await wire(8000, 'Ann says, "no answer from the smith"');
    expect(replies[0]).toContain('no answer from the smith');
    expect(host.sent).toEqual(['buy 80000002 x1']);
    expect(rec).toMatchObject({ result: 'pass' });
  });

  it('a bystander\'s refusal words are no answer: one buy, the item arrives, and nothing is claimed', async () => {
    const { rec, host, w, replies } = await wire(8000, 'Ann says, "I can\'t find it"', 0x02);
    expect(replies[0]).toMatch(/has not answered about Rest Key yet/);
    expect(replies[0]).toContain("I can't find it");
    expect(replies[0]).not.toMatch(/not bought|no money taken/);
    expect(host.sent).toEqual(['buy 80000002 x1']);
    expect(w.inv.get(String(ITEM))).toBe(1);
    expect(rec).toMatchObject({ result: 'pass' });
  });

  it('the server\'s own refusal still ends the buy at once', async () => {
    const { rec, host, replies, tookMs } = await wire(null, 'You do not have enough pack space to buy that!', 0x00);
    expect(replies[0]).toMatch(/Rest Key was not bought \(no money taken\)/);
    expect(rec.failure?.reason).toMatch(/^notbought: .*not have enough pack space/s);
    expect(host.sent).toEqual(['buy 80000002 x1']);
    expect(tookMs).toBeLessThan(60_000);
  });

  it('an answer after 40 s is still waited for, with no second buy', async () => {
    const { rec, host } = await wire(40_000);
    expect(rec).toMatchObject({ result: 'pass' });
    expect(host.sent).toEqual(['buy 80000002 x1']);
  });

  it('no answer at all: watched to the buy\'s own limit, then notbought, still one buy message', async () => {
    const { rec, host, tookMs } = await wire(null);
    expect(rec.failure?.reason).toMatch(/^notbought: .*has not answered/s);
    expect(host.sent).toEqual(['buy 80000002 x1']);
    expect(tookMs).toBeGreaterThanOrEqual(BUY_BUDGET_S * 1000);
  });
});

describe('session: the shop through the page\'s own tools', () => {
  it('openShop is ac_vendor plus the window data and the purse; buy is the page\'s buy with the vendor named', async () => {
    const calls: Array<[string, unknown[]]> = [];
    const view = { name: 'Apple Seller', guid: 0x70000800, currency: 'Pyreals', items: [{ guid: 0x80000002, name: 'Rest Key', price: 233 }] };
    const caller: ToolCaller = {
      notice: null,
      call: async <T>(method: string, args: unknown[] = []) => {
        calls.push([method, args]);
        if (method === 'vendorData') return view as T;
        if (method === 'observe') return { me: { pyreals: 1000 } } as T;
        return { ok: true, message: `${method} done` } as T;
      },
    } as ToolCaller;
    await TOOL_CALLER.run(caller, async () => {
      const port = makeAgentPort('test-profile');
      expect(await port.openShop!('#70000800')).toEqual({ ok: true, text: 'vendorAt done', shop: view, purse: 1000 });
      expect(await port.buy!('#80000002', 1, '#70000800')).toEqual({ ok: true, text: 'buy done' });
    });
    expect(calls.filter(([m]) => m === 'buy')).toEqual([['buy', [0x80000002, 1, 0x70000800]]]);
    expect(calls[0]).toEqual(['vendorAt', [0x70000800]]);
  });
});
