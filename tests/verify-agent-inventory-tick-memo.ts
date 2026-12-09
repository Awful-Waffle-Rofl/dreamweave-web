/**
 * The agent builds the host's inventory list once per agent tick, not once per helper (AgentApi's tick memo).
 *
 * Two kinds of test:
 *  - GOLDEN: per-tick traces of the real engine (AgentApi + RoutineEngine + VtMacro + AutoPlayController on FakeHost) recorded
 *    from AgentApi.ts as it is on origin/main dbe4f26f, WITHOUT the memo (the recording is made with that file in place and the
 *    diff of AgentApi.ts against origin/main empty), compared with what the current code does.
 *    A trace holds decision fields only: the actions sent, the route point, the status line, the history lines (distances and
 *    durations in them masked), the macro's wouldEngage answers, the engage range, self()'s vitals, combat mode and pack
 *    slots, inventory() with its appraisal marks, and what the agent's own code reads inside the tick. It holds no position,
 *    heading, coordinates or task text, so a steering change does not break it; a change to WHEN a decision is made does, and
 *    then the file is re-recorded from the memo-free code (ACJS_RECORD_GOLDEN=1, only from code known to be right).
 *  - COUNTS: how many times the host's inventory() runs inside one tick, and what invalidates the memo.
 *
 * What the goldens drive: patrol and engage; a weapon swap the TEST makes between ticks; and `ladderHop`, where the engine
 * itself acts (the routine's tick wields the pack spear) and the same tick reads the inventory again afterwards. Loot, vendor
 * sell and give are not driven: those paths are async (the loot, vendor and trade helpers are awaited), so the reads that
 * follow an action in them run after the tick has returned, outside the memo, and are fresh by construction; only their
 * synchronous prefix runs inside a tick, and it acts through the same invalidating view.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentHost } from '../packages/renderer/src/agent/AgentApi.ts';
import { HOST_READ_ONLY, HostTickMemo } from '../packages/renderer/src/agent/hostTickMemo.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { agentRangeInput, createEngageFilter, currentEngageRangeM } from '../packages/renderer/src/dreamweave/autoplay/engage.ts';
import { AutoPlayController } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { outdoorPatrolPlan } from '../packages/renderer/src/dreamweave/autoplay/patrolRing.ts';
import { FakeHost, HOLTBURG, run } from './_harness/agentFake.ts';

const GOLDEN = resolve(__dirname, 'fixtures/agent-inventory-tick-memo-golden.json');
const RECORD = process.env.ACJS_RECORD_GOLDEN === '1';

const SWORD = 0x50000301;
const WAND = 0x50000399;
const BOW = 0x50000355;
const HEAVY = 44;
const skill = (id: number, name: string) => ({ id, name, training: 'trained' as const, base: 200, buffed: 200 });
const OX = ((HOLTBURG >>> 24) & 0xff) * 192;
const OY = ((HOLTBURG >>> 16) & 0xff) * 192;
const FILLER = ['Training Shortbow', 'Sack', 'Cloak', 'Ring', 'Flaming Battle Axe', 'Leather Boots', 'Round Shield', 'Arrow', 'Training Dirk', 'Letter', 'Ust', 'Bread'];

/** A fresh deep copy of the list, frozen: a reader that edits a row or the array throws (strict mode) instead of leaking into another reader. */
function frozenCopy<T>(v: T): T {
  const c = (x: unknown): unknown => (Array.isArray(x) ? x.map(c) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, c(y)])) : x);
  const f = (x: unknown): void => { if (x && typeof x === 'object') { for (const y of Object.values(x)) f(y); Object.freeze(x); } };
  const out = c(v);
  f(out);
  return out as T;
}

type Rig = { obs: string[]; host: FakeHost; api: AgentApi; c: AutoPlayController; anchor: { x: number; y: number }; step: (ms: number) => Promise<void> };

function rig(opts: { freeze?: boolean; loadoutFromInv?: boolean } = {}): Rig {
  const host = new FakeHost();
  if (opts.freeze) host.inventory = () => frozenCopy(host.inv);
  const api = new AgentApi(host);
  (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({ spells: new Map() });
  host.lineOfFire = () => ({ dist: 0, blockedAt: null });
  (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons'), skill(34, 'War Magic')];
  host.inv = [
    { guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 },
    ...FILLER.map((name, i) => ({ guid: 0x80000000 + i, name, where: 'main pack' })),
  ] as never;
  host.appraisalDatas.set(SWORD, { int: { 48: HEAVY }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
  host.appraisalDatas.set(WAND, { int: { 45: 0x10 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
  host.appraised.push(SWORD, WAND);
  host.me.x = 96;
  host.me.y = 96;
  const anchor = { x: OX + 96, y: OY + 96 };
  const input = (): LoadoutInput => (opts.loadoutFromInv
    ? { items: host.inv.map((i) => ({ guid: i.guid, name: i.name, ...(i.itemType !== undefined ? { itemType: i.itemType } : {}), ...(host.appraisalDatas.get(i.guid) ? { ints: host.appraisalDatas.get(i.guid)!.int } : {}) })), skills: api.skillList() }
    : { items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() });
  const engage = createEngageFilter({ lineOfFire: (g) => host.lineOfFire!(g), petOwner: () => 0, now: () => host.now(), rangeM: () => 8 });
  const c = new AutoPlayController({
    engageRangeM: () => 8, startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside', engage,
    say: () => {}, patrolPlan: async () => outdoorPatrolPlan(anchor),
  } as never);
  // What the agent's own code sees when it asks for the inventory inside a tick: every host.self() call (the tick reads self()
  // at its start and again after the routine has acted, and the snapshot reads it once more after the tick) asks the agent-side
  // host (`api.host`: the raw host in the code before the memo, the memoized one after). A list older than the tick, or older
  // than an action of the same tick, shows here; consecutive identical answers are one entry.
  const obs: string[] = [];
  const origSelf = host.self;
  host.self = () => {
    const rows = (api as unknown as { host: AgentHost }).host.inventory().map((i) => `${i.name}:${i.where}`).join('|');
    if (obs[obs.length - 1] !== rows) obs.push(rows);
    return origSelf();
  };
  const step = async (ms: number) => { for (let t = 0; t < ms; t += 100) { if (host.pending) { host.pending = false; api.pushAttackDone(); } run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  return { obs, host, api, c, anchor, step };
}

const monster = (host: FakeHost, guid: number, x: number, y: number) => host.add({ guid, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x, y });
const strip = (l: string) => l.replace(/^\d\d:\d\d:\d\d /, '');
/** Distances and durations in a history line move with every steering change; the decision it states does not. */
const unmeasured = (l: string) => l.replace(/\b\d+(\.\d+)? (m|s)\b/g, 'N $2');

/** What a decision could depend on, read after each 100 ms tick (outside the tick, so the memo never serves these reads). */
function snapshot(r: Rig, sentFrom: number): Record<string, unknown> {
  const { host, api } = r;
  const eng = api.routine as unknown as { vtReady(): { wouldEngage(s: unknown, me: unknown, range: number): (o: unknown) => boolean }; settings: Record<string, string | number | boolean> };
  const me = api.self();
  const range = Math.max(0, Number(eng.settings.AttackDistance) || 0);
  const nearby = api.nearby(30, undefined, undefined, 'monster');
  const admits = me && range > 0 ? (() => { const pool = eng.vtReady().wouldEngage(eng.settings, me, range); return nearby.map((o) => [o.guid, pool(o)]); })() : null;
  const rangeInput = agentRangeInput({ inventory: () => api.inventory(), itemData: (g) => api.itemData(g), spells: () => api.spells() as never }, () => {}, () => host.now(), new Map());
  return {
    t: host.t,
    acting: api.routine.status().acting ?? null,
    nav: api.routine.status().nav?.point ?? null,
    sent: host.sent.slice(sentFrom),
    self: JSON.stringify(me && { guid: me.guid, name: me.name, level: me.level, health: me.health, stamina: me.stamina, mana: me.mana, combatMode: me.combatMode, dead: me.dead, packSlots: me.packSlots }),
    inventory: JSON.stringify(api.inventory()),
    admits,
    engageRangeM: currentEngageRangeM(rangeInput),
    history: api.routine.history().map(strip).map(unmeasured),
    observed: r.obs.splice(0),
  };
}

async function patrolEngage(opts: { freeze?: boolean } = {}): Promise<unknown[]> {
  const r = rig(opts);
  await r.c.setPatrol(true);
  await r.step(1500);
  const trace: unknown[] = [];
  let sentFrom = r.host.sent.length;
  monster(r.host, 0x80003001, r.host.me.x + 3, r.host.me.y + 5);
  monster(r.host, 0x80003002, r.host.me.x - 12, r.host.me.y + 2);
  for (let i = 0; i < 40; i++) {
    await r.step(100);
    if (i === 20) monster(r.host, 0x80003003, r.host.me.x + 5, r.host.me.y - 4);
    trace.push(snapshot(r, sentFrom));
    sentFrom = r.host.sent.length;
  }
  r.api.routine.stop();
  return trace;
}

/** The wielded weapon changes under the run (sword -> wand with no attack spell -> bow -> sword), and the pack changes with it. */
async function weaponSwap(opts: { freeze?: boolean } = {}): Promise<unknown[]> {
  const r = rig(opts);
  await r.c.setPatrol(true);
  await r.step(1500);
  const trace: unknown[] = [];
  let sentFrom = r.host.sent.length;
  monster(r.host, 0x80003011, r.host.me.x + 3, r.host.me.y + 5);
  for (let i = 0; i < 48; i++) {
    if (i === 10) {
      r.host.objs.delete(0x80003011);
      monster(r.host, 0x80003012, r.host.me.x + 3, r.host.me.y + 5);
      r.host.inv = r.host.inv.map((it) => (it.guid === SWORD ? { ...it, where: 'main pack', slot: undefined } : it)).concat([{ guid: WAND, name: 'Training Wand', where: 'equipped', type: 'Caster', slot: 'Held', itemType: 0x8000 } as never]);
      r.host.spells = () => [{ id: 6, name: 'Heal Self I', school: 'Life', level: 1, self: true }];
    }
    if (i === 22) {
      r.host.objs.delete(0x80003012);
      monster(r.host, 0x80003013, r.host.me.x - 4, r.host.me.y + 5);
      r.host.inv = r.host.inv.filter((it) => it.guid !== WAND).concat([{ guid: BOW, name: 'Training Shortbow', where: 'equipped', slot: 'MissileWeapon', itemType: 0x100 } as never, { guid: 0x80000100, name: 'Arrow', where: 'main pack', stack: 40 } as never]);
    }
    if (i === 34) {
      r.host.objs.delete(0x80003013);
      monster(r.host, 0x80003014, r.host.me.x + 5, r.host.me.y + 2);
      r.host.inv = r.host.inv.filter((it) => it.guid !== BOW).map((it) => (it.guid === SWORD ? { ...it, where: 'equipped', slot: 'MeleeWeapon' } : it));
    }
    await r.step(100);
    trace.push(snapshot(r, sentFrom));
    sentFrom = r.host.sent.length;
  }
  r.api.routine.stop();
  return trace;
}

const SPEAR = 0x50000302;
const SLOT_OF: Record<number, string> = { 0x1: 'MeleeWeapon', 0x100: 'MissileWeapon', 0x8000: 'Held' };

/**
 * The client moves an item at once when it is told to (the optimistic wield and pick-up): FakeHost only records the action, so
 * these make its actions change `inv` the way the page's host does, and an agent action followed by a read in the same tick
 * has a changed list to see.
 */
function clientLike(host: FakeHost): void {
  const wield = host.wield;
  host.wield = (g) => {
    const ok = wield(g);
    const it = host.inv.find((i) => i.guid === g);
    const slot = SLOT_OF[it?.itemType ?? 0];
    if (it && slot) host.inv = host.inv.map((i) => (i.guid === g ? { ...i, where: 'equipped', slot } : i.where === 'equipped' && i.slot === slot ? { ...i, where: 'main pack', slot: undefined } : i));
    return ok;
  };
  const pickUp = host.pickUp;
  host.pickUp = (g) => {
    const ok = pickUp(g);
    const o = host.objs.get(g);
    if (o) { host.objs.delete(g); host.inv = [...host.inv, { guid: g, name: o.name, where: 'main pack', ...(o.stack ? { stack: o.stack } : {}) } as never]; }
    return ok;
  };
}

/**
 * The engine itself acts and reads in one tick: a slashing sword wielded and a piercing spear in the pack, both trained, no weapon
 * pick: VTank's ladder hops to the spear (tests/verify-dreamweave-autoplay-weapon.ts "control"). The hop is a host wield() from
 * inside the routine's tick; the reads that follow it in the same tick (the macro's weapon checks, the end of the tick) must see the
 * spear in hand.
 */
async function ladderHop(opts: { freeze?: boolean } = {}): Promise<unknown[]> {
  const r = rig({ ...opts, loadoutFromInv: true });
  const { host } = r;
  clientLike(host);
  host.inv = [
    { guid: SWORD, name: 'Olthoi Voidclaw Sword', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 },
    { guid: SPEAR, name: 'Spear', where: 'main pack', itemType: 0x1 },
  ] as never;
  host.appraisalDatas.set(SWORD, { int: { 48: HEAVY, 45: 0x1 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
  host.appraisalDatas.set(SPEAR, { int: { 48: HEAVY, 45: 0x2 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
  host.appraised.push(SPEAR);
  const trace: unknown[] = [];
  let sentFrom = host.sent.length;
  await r.c.setFight(true);
  monster(host, 0x80003031, host.me.x + 3, host.me.y + 5);
  for (let i = 0; i < 40; i++) {
    await r.step(100);
    if (i === 24) { host.objs.delete(0x80003031); monster(host, 0x80003032, host.me.x - 4, host.me.y + 5); }
    trace.push(snapshot(r, sentFrom));
    sentFrom = host.sent.length;
  }
  r.api.routine.stop();
  return trace;
}

const SCENARIOS: Record<string, (opts?: { freeze?: boolean }) => Promise<unknown[]>> = { patrolEngage, weaponSwap, ladderHop };

describe('golden traces from the code before the tick memo (origin/main dbe4f26f)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-09T12:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  if (RECORD) {
    it('records the golden file', async () => {
      const out: Record<string, unknown[]> = {};
      for (const [name, f] of Object.entries(SCENARIOS)) out[name] = await f();
      writeFileSync(GOLDEN, JSON.stringify(out, null, 1) + '\n');
    }, 120_000);
    return;
  }

  const golden: Record<string, unknown[]> | null = existsSync(GOLDEN) ? JSON.parse(readFileSync(GOLDEN, 'utf8')) : null;
  for (const name of Object.keys(SCENARIOS)) {
    it(`${name}: every tick's decisions match the recording`, async () => {
      expect(golden, 'the golden file is missing').not.toBeNull();
      const got = await SCENARIOS[name]!();
      const want = golden![name]!;
      expect(got.length).toBe(want.length);
      for (let i = 0; i < want.length; i++) expect(got[i], `tick ${i} of ${name}`).toEqual(want[i]);
    }, 120_000);
  }

  // A reader that edited the shared list or one of its rows would leak into the next reader of the same tick. Here every
  // host inventory() answer is a fresh deep-frozen copy, so such an edit throws; the traces must still equal the recording.
  for (const name of Object.keys(SCENARIOS)) {
    it(`${name}: with a frozen inventory list no reader edits it, and the traces are the same`, async () => {
      expect(golden, 'the golden file is missing').not.toBeNull();
      const got = await SCENARIOS[name]!({ freeze: true });
      const want = golden![name]!;
      expect(got.length).toBe(want.length);
      for (let i = 0; i < want.length; i++) expect(got[i], `tick ${i} of ${name}`).toEqual(want[i]);
    }, 120_000);
  }

  it('positive control: a frozen copy refuses an edit (the check above can fail)', () => {
    const list = frozenCopy([{ guid: 1, name: 'x', nested: { a: 1 } }]);
    expect(() => { (list as unknown as unknown[]).push({}); }).toThrow(TypeError);
    expect(() => { (list[0] as { name: string }).name = 'y'; }).toThrow(TypeError);
    expect(() => { (list[0]!.nested as { a: number }).a = 2; }).toThrow(TypeError);
  });
});

describe('the host inventory() is built once per agent tick', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-09T12:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  /** Counts the host's own inventory() builds (the raw host, under the memo). */
  function counted(host: FakeHost): { n: () => number } {
    const orig = host.inventory;
    let n = 0;
    host.inventory = () => { n++; return orig(); };
    return { n: () => n };
  }
  /** The host as the agent sees it (through the memo): what the agent's own code calls. */
  const agentSide = (api: AgentApi): AgentHost => (api as unknown as { host: AgentHost }).host;
  /** Run `fn` inside the next agent tick (an idle tick reads host.self() last), and return the host builds that tick made. */
  function inTick(host: FakeHost, api: AgentApi, fn: (h: AgentHost) => void): number {
    const c = counted(host);
    const origSelf = host.self;
    host.self = () => { host.self = origSelf; fn(agentSide(api)); return origSelf(); };
    api.tick();
    host.self = origSelf;
    return c.n();
  }

  it('a running tick that reads it builds it once: every tick makes at most one build, and the yield-to-combat check shares it', async () => {
    const r = rig();
    r.host.lineOfFire = () => ({ dist: 0, blockedAt: 3 }); // never an open line: the monster is refused, so the check pays its full cost and the walk is not broken off
    await r.c.setPatrol(true);
    await r.step(1500);
    monster(r.host, 0x80003021, r.host.me.x + 3, r.host.me.y + 5);
    const c = counted(r.host);
    const eng = r.api.routine as unknown as { yieldNavToCombat(p: unknown): void };
    const orig = eng.yieldNavToCombat;
    const checks: number[] = [];
    eng.yieldNavToCombat = function (this: unknown, p: unknown) { const before = c.n(); try { return orig.call(this, p); } finally { checks.push(c.n() - before); } };
    // Per api.tick() call: the awaited continuations that run between ticks are outside the memo and not counted here.
    const perTick: number[] = [];
    const tick = r.api.tick.bind(r.api);
    r.api.tick = (m) => { const before = c.n(); try { tick(m); } finally { perTick.push(c.n() - before); } };
    for (let i = 0; i < 40; i++) await r.step(100);
    expect(Math.max(...perTick), `builds per tick: ${perTick.join(',')}`).toBe(1);
    expect(perTick.filter((x) => x === 1).length, `builds per tick: ${perTick.join(',')}`).toBeGreaterThanOrEqual(15);
    const ran = checks.filter((x) => x > 0);
    expect(ran.length, 'the check ran and read the list').toBeGreaterThanOrEqual(8);
    // Inside a check alone the list is built at most once (it may already be built by an earlier helper of the same tick).
    expect(Math.max(...checks)).toBe(1);
  });

  it('a tick that does not read it builds none', async () => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    const c = counted(host);
    for (let i = 0; i < 5; i++) { host.t += 100; api.tick(); }
    expect(c.n()).toBe(0);
  });

  it('two reads in one tick are one build; a read-only host call between them keeps it', () => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    expect(inTick(host, api, (h) => { h.inventory(); h.inventory(); h.self(); h.now(); h.objects(); h.screen(); h.key('KeyW', false); h.inventory(); })).toBe(1);
  });

  it('the page reads the agent calls around its list (vendor, bodyInAir, lastPlacement, fallServer, serverSwitchPending) keep the memo', () => {
    const host = new FakeHost();
    const loose = host as unknown as Record<string, unknown>;
    loose.bodyInAir = () => false;
    host.lastPlacement = () => null;
    host.fallFamily = 'ace';
    loose.serverSwitchPending = () => false;
    const api = new AgentApi(host);
    expect(inTick(host, api, (h) => { h.inventory(); h.vendor(); h.bodyInAir?.(); h.lastPlacement?.(1); h.fallServer?.(); h.serverSwitchPending?.(); h.inventory(); })).toBe(1);
  });

  it('appraise and spellNotKnown are not read-only: a read after either builds again', () => {
    const host = new FakeHost();
    (host as unknown as Record<string, unknown>).spellNotKnown = () => false;
    const api = new AgentApi(host);
    expect(inTick(host, api, (h) => { h.inventory(); h.appraise(1, true); h.inventory(); h.spellNotKnown?.(1); h.inventory(); })).toBe(3);
  });

  // The memo's own resets, one at a time (a tick never nests, so these are the only places a single missing clear shows).
  it('HostTickMemo: a nested enter() drops what the outer tick read', () => {
    const m = new HostTickMemo();
    m.enter();
    m.read(() => [{ guid: 1, name: 'A', where: 'main pack' }] as never);
    m.enter();
    expect(m.read(() => [{ guid: 2, name: 'B', where: 'main pack' }] as never).map((i) => i.name)).toEqual(['B']);
  });
  it('HostTickMemo: leave() drops the list even while an outer tick is still open', () => {
    const m = new HostTickMemo();
    m.enter();
    m.enter();
    m.read(() => [{ guid: 1, name: 'A', where: 'main pack' }] as never);
    m.leave();
    expect(m.active).toBe(true);
    expect(m.read(() => [{ guid: 2, name: 'B', where: 'main pack' }] as never).map((i) => i.name)).toEqual(['B']);
  });

  it('an inventory-changing action between two reads in one tick makes the second read build again (2 builds)', () => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    expect(inTick(host, api, (h) => { h.inventory(); h.pickUp(0x80000001); h.inventory(); h.inventory(); })).toBe(2);
  });

  const ACTIONS: Array<[string, (h: AgentHost) => unknown]> = [
    ['pickUp', (h) => h.pickUp(0x80000001)],
    ['drop', (h) => h.drop(0x80000001)],
    ['give', (h) => h.give(0x80000002, 0x80000001, 1)],
    ['wield', (h) => h.wield(0x80000001)],
    ['use', (h) => h.use(0x80000001)],
    ['vendorBuy', (h) => h.vendorBuy(0x80000001, 1)],
    ['vendorSell', (h) => h.vendorSell(0x80000001, 1)],
  ];
  it.each(ACTIONS)('%s drops the memo (a read after it is a fresh build), also when the action throws', (_n, act) => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    expect(inTick(host, api, (h) => { h.inventory(); act(h); h.inventory(); })).toBe(2);
    const h2 = new FakeHost();
    const api2 = new AgentApi(h2);
    const boom = (): never => { throw new Error('boom'); };
    for (const k of ['pickUp', 'drop', 'give', 'wield', 'use', 'vendorBuy', 'vendorSell'] as const) (h2 as unknown as Record<string, unknown>)[k] = boom;
    expect(inTick(h2, api2, (h) => { h.inventory(); try { act(h); } catch { /* the action failed after it may have changed things */ } h.inventory(); })).toBe(2);
  });

  it('an action is bracketed: a read the action makes itself sees the list as it is then, and a read after it sees what it left', () => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    const row = (name: string) => [{ guid: 1, name, where: 'main pack' }] as never;
    let seenInside: string[] = [];
    host.inv = row('Before');
    // The action changes the list, looks at it through the agent's own host, and changes it again (an optimistic move in two steps).
    host.wield = () => { host.inv = row('Mid'); seenInside = agentSide(api).inventory().map((i) => i.name); host.inv = row('After'); return true; };
    inTick(host, api, (h) => {
      expect(h.inventory().map((i) => i.name)).toEqual(['Before']);
      h.wield(1);
      expect(seenInside).toEqual(['Mid']);
      expect(h.inventory().map((i) => i.name)).toEqual(['After']);
    });
  });

  it('a host method nobody listed is an action: it drops the memo (deny by default)', () => {
    const host = new FakeHost();
    (host as unknown as Record<string, unknown>).someFutureAction = () => true;
    const api = new AgentApi(host);
    expect(inTick(host, api, (h) => { h.inventory(); (h as unknown as { someFutureAction(): void }).someFutureAction(); h.inventory(); })).toBe(2);
  });

  it('the action list and the read-only list agree with the interface: no action is read-only, every read-only name is a host member', () => {
    const actions = ['pickUp', 'drop', 'give', 'wield', 'wieldAt', 'use', 'useWithTarget', 'placeItem', 'splitStack', 'salvage', 'vendorBuy', 'vendorSell', 'vendorSellMany', 'trade', 'tradeAction', 'press', 'chat', 'answerDialog', 'cast', 'attack', 'setCombatMode', 'clientCommand', 'logout', 'enterCharacter', 'raise', 'trainSkill', 'select', 'appraise', 'spellNotKnown'];
    for (const a of actions) expect(HOST_READ_ONLY.has(a), `${a} must not be read-only`).toBe(false);
    const src = readFileSync(resolve(__dirname, '../packages/renderer/src/agent/AgentApi.ts'), 'utf8');
    const start = src.indexOf('export interface AgentHost {');
    const body = src.slice(start, src.indexOf('\n}\n', start));
    for (const name of HOST_READ_ONLY) expect(new RegExp(`^  ${name}[?]?[(:<]`, 'm').test(body), `${name} is a member of AgentHost`).toBe(true);
  });

  it('outside a tick every read is fresh, and so is the first read of the next tick', () => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    const c = counted(host);
    const h = agentSide(api);
    h.inventory(); h.inventory();
    expect(c.n()).toBe(2);
    host.inv = [{ guid: 1, name: 'First', where: 'main pack' }] as never;
    expect(inTick(host, api, (x) => { expect(x.inventory().map((i) => i.name)).toEqual(['First']); })).toBe(1);
    host.inv = [{ guid: 2, name: 'Second', where: 'main pack' }] as never;
    expect(inTick(host, api, (x) => { expect(x.inventory().map((i) => i.name)).toEqual(['Second']); })).toBe(1);
    // And after a tick that ended, a read from the UI or a debug hook is a build of its own.
    const before = c.n();
    h.inventory();
    expect(c.n()).toBe(before + 1);
  });

  it('a tick that throws still ends the memo (the next outside read is fresh)', () => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    const c = counted(host);
    expect(() => inTick(host, api, (h) => { h.inventory(); throw new Error('tick fault'); })).toThrow('tick fault');
    const before = c.n();
    agentSide(api).inventory();
    agentSide(api).inventory();
    expect(c.n() - before).toBe(2);
  });
});
