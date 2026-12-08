/**
 * DreamWeave fork, auto-play: combat has priority over navigation (owner report 2026-12-07: "I consistently run by enemies
 * without attacking, but sometimes do attack").
 *
 * On the real engine (FakeHost), Patrol on:
 *  - a monster that comes into the engage range MID-LEG (the route walk under way) breaks the walk off within about one agent
 *    tick and the fight starts (RoutineEngine.yieldNavToCombat); the route point is not advanced, so the leg is walked again;
 *  - a monster that is not engageable (no line of fire, past the hold radius) never breaks a walk off;
 *  - a monster that stays in range but that the planner will not act on does not stop the walk over and over (the yield backs off);
 *  - Monster Range is the weapon's NOW (RoutineEngine.monsterRange), not what the profile started with: a bow shoots a monster
 *    at 0.9 x its range though the run began with the melee range, and an unappraised launcher is asked for and uses the server default's range;
 *  - a monster left alone within range is named with its reason (RoutineEngine.skipped, the status line);
 *  - monsters are found even with more than 30 nearer objects (corpses, items) around: the look's `max` cut was by distance
 *    over every kind of object.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { getMaxMissileRange } from '../packages/shared/src/combat/MissileRange.ts';
import {
  APPRAISAL_RETRY_MS, MELEE_ENGAGE_M, MISSILE_DEFAULT_RANGE_M, agentRangeInput, attackSpellRangeM, createEngageFilter, createEngageRange, currentEngageRangeM,
} from '../packages/renderer/src/dreamweave/autoplay/engage.ts';
import { AUTO_STATUS } from '../packages/renderer/src/dreamweave/autoplay/copy.ts';
import { AutoPlayController, type AutoPlayDeps } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { outdoorPatrolPlan } from '../packages/renderer/src/dreamweave/autoplay/patrolRing.ts';
import { FakeHost, HOLTBURG, run } from './_harness/agentFake.ts';

const SWORD = 0x50000301;
const HEAVY = 44;
const skill = (id: number, name: string) => ({ id, name, training: 'trained' as const, base: 200, buffed: 200 });
const OX = ((HOLTBURG >>> 24) & 0xff) * 192;
const OY = ((HOLTBURG >>> 16) & 0xff) * 192;

describe('combat before navigation (Patrol on the real engine)', () => {
  let host: FakeHost;
  let api: AgentApi;
  let anchor: { x: number; y: number };
  let lof: Map<number, { dist: number; blockedAt: number | null } | null>;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lof = new Map();
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({ spells: new Map() });
    host.lineOfFire = (g) => (lof.has(g) ? lof.get(g)! : { dist: 0, blockedAt: null });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons')];
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: HEAVY }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
    host.me.x = 96;
    host.me.y = 96;
    anchor = { x: OX + 96, y: OY + 96 };
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const step = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const fightStep = async (ms: number) => { for (let t = 0; t < ms; t += 100) { if (host.pending) { host.pending = false; api.pushAttackDone(); } await step(100); } };
  const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() });
  const engage = () => createEngageFilter({ lineOfFire: (g) => host.lineOfFire!(g), petOwner: () => 0, now: () => host.now(), rangeM: () => 8 });
  const controller = (over: Partial<AutoPlayDeps> = {}) => new AutoPlayController({
    startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside', engage: engage(),
    say: () => {}, patrolPlan: async () => outdoorPatrolPlan(anchor), ...over,
  });
  const attacked = (g: number) => host.sent.some((x) => x.startsWith(`attack ${g.toString(16)} `));
  const navPoint = () => api.routine.status().nav?.point;
  const monster = (guid: number, x: number, y: number) => host.add({ guid, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x, y });
  const hist = () => api.routine.history().join('\n');

  /** Patrol on, walking: the leg under way for 1.5 s. */
  async function walking(c: AutoPlayController): Promise<void> {
    await c.setPatrol(true);
    await step(1500);
    expect(api.routine.status().acting, hist()).toMatch(/^route /);
  }

  it('a monster that comes into range mid-leg breaks the walk off and is attacked within 1.5 s', async () => {
    const c = controller();
    await walking(c);
    const g = 0x80003001;
    // 6 m ahead of the walker, in range of the melee rule (8 m) and well inside the 40 m hold.
    const m = monster(g, host.me.x + 3, host.me.y + 5);
    const at = host.t;
    let firstAttack = -1;
    for (let t = 0; t < 1500 && firstAttack < 0; t += 100) { await step(100); if (attacked(g)) firstAttack = host.t - at; }
    expect(firstAttack, hist()).toBeGreaterThanOrEqual(0);
    expect(m.guid).toBe(g);
  });

  it('the yielded leg is not counted as walked: the route point stays the same until the walk goes on', async () => {
    const c = controller();
    await walking(c);
    const before = navPoint();
    const g = 0x80003002;
    monster(g, host.me.x + 3, host.me.y + 5);
    await fightStep(2500);
    expect(attacked(g), hist()).toBe(true);
    expect(navPoint(), hist()).toBe(before);
  });

  it('a monster with no line of fire, or past the hold radius, never breaks a walk off', async () => {
    const c = controller();
    await walking(c);
    const blocked = 0x80003003;
    lof.set(blocked, { dist: 6, blockedAt: 3 });
    monster(blocked, host.me.x + 3, host.me.y + 5);
    const far = 0x80003004;
    monster(far, 96 + 60, 96); // 60 m from the anchor: outside the 40 m hold, though not far from the ring
    host.me.x = 96 + 55; host.me.y = 96;
    await step(1500);
    expect(attacked(blocked)).toBe(false);
    expect(attacked(far)).toBe(false);
    expect(/break|yield|broke/i.test(hist()), hist()).toBe(false);
  });

  it('a monster in range that nothing can be done about (a wand, no attack spell) breaks the walk once, then not again for the backoff', async () => {
    const WAND = 0x50000399;
    host.inv = [{ guid: WAND, name: 'Training Wand', where: 'equipped', type: 'Caster', slot: 'Held', itemType: 0x8000 }] as never;
    host.appraisalDatas.set(WAND, { int: { 45: 0x10 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(WAND);
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(34, 'War Magic')];
    host.spells = () => [{ id: 6, name: 'Heal Self I', school: 'Life', level: 1, self: true }];
    const input = (): LoadoutInput => ({ items: [{ guid: WAND, name: 'Training Wand', itemType: 0x8000, ints: { 45: 0x10 } }], skills: api.skillList() });
    const c = controller({ loadout: async () => input() });
    await walking(c);
    monster(0x80003005, host.me.x + 3, host.me.y + 5);
    await step(9000);
    const breaks = hist().split('\n').filter((l) => /route walk broken off/.test(l)).length;
    expect(breaks, hist()).toBeGreaterThanOrEqual(1);
    expect(breaks, hist()).toBeLessThanOrEqual(2);
  });

  it('a monster behind more than 30 nearer objects (corpses) is still found and attacked', async () => {
    const c = controller();
    await c.setFight(true);
    // 40 corpses ring the character at 1-3 m, the monster is 7 m off: past the old 30-object cut.
    for (let i = 0; i < 40; i++) host.add({ guid: 0x80004000 + i, name: 'Corpse of Drudge', itemType: 0x10, objectDescFlags: 0x2000, x: host.me.x + 1 + (i % 3), y: host.me.y + ((i * 7) % 5) - 2 });
    const g = 0x80003006;
    monster(g, host.me.x + 7, host.me.y);
    await fightStep(3000);
    expect(attacked(g), hist()).toBe(true);
  });
});

const BOW = 0x50000302;
const ARROWS = 0x50000303;
const MISSILE = 47;
const BOW_V = Math.sqrt(588); // 60 m

describe('engage range by the weapon in use, live', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({ spells: new Map() });
    host.lineOfFire = () => ({ dist: 0, blockedAt: null });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(MISSILE, 'Missile Weapons')];
    host.inv = [
      { guid: BOW, name: 'Yew Longbow', where: 'equipped', type: 'Missile Weapon', slot: 'MissileWeapon', itemType: 0x100 },
      { guid: ARROWS, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', fits: 'MissileAmmo', stack: 500, itemType: 0x100 },
    ] as never;
    host.appraisalDatas.set(BOW, { int: { 48: MISSILE, 50: 1 }, float: {}, string: {}, bool: {}, did: {}, spells: [], maxVelocity: BOW_V });
    host.appraisalDatas.set(ARROWS, { int: { 50: 1, 44: 9, 45: 0x1 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(BOW, ARROWS);
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });
  const step = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const attacked = (g: number) => host.sent.some((x) => x.startsWith(`attack ${g.toString(16)} `));
  const liveRange = () => currentEngageRangeM({
    items: host.inv, launcherMaxRangeM: (g) => { const v = host.appraisalDatas.get(g)?.maxVelocity; return v === undefined ? null : getMaxMissileRange(v); }, spells: host.spells(),
  });

  it('a run that began with the melee range (the bow was not appraised then) shoots a monster at 50 m once the range is known', async () => {
    const input = (): LoadoutInput => ({ items: host.inv.map((i) => ({ guid: i.guid, name: i.name, ...(i.itemType !== undefined ? { itemType: i.itemType } : {}), ...(host.appraisalDatas.get(i.guid) ? { ints: host.appraisalDatas.get(i.guid)!.int } : {}) })), skills: api.skillList() });
    const engage = createEngageFilter({ lineOfFire: (g) => host.lineOfFire!(g), petOwner: () => 0, now: () => host.now(), rangeM: liveRange });
    const c = new AutoPlayController({
      startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside', engage, say: () => {},
      maxEngageM: () => MELEE_ENGAGE_M, engageRangeM: liveRange,
    });
    host.add({ guid: 0x80005001, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 70 }); // 50 m
    await c.setFight(true);
    expect(api.routine.loadedProfile?.settings?.AttackDistance).toBe(MELEE_ENGAGE_M);
    await step(4000);
    expect(attacked(0x80005001), api.routine.history().join('\n')).toBe(true);
  });

  it('a launcher with no appraisal: the server default velocity\'s range (never melee\'s), and its appraisal asked for, again only after the retry time', () => {
    const asked: number[] = [];
    let t = 0;
    const kept = new Map<number, number>();
    const mk = () => agentRangeInput({
      inventory: () => host.inv as never, itemData: () => null, spells: () => [],
    }, (g) => asked.push(g), () => t, kept);
    expect(currentEngageRangeM(mk())).toBeCloseTo(0.9 * MISSILE_DEFAULT_RANGE_M, 9);
    expect(currentEngageRangeM(mk())).toBeGreaterThan(30);
    expect(asked).toEqual([BOW]);
    t = APPRAISAL_RETRY_MS - 1;
    currentEngageRangeM(mk());
    expect(asked).toEqual([BOW]);
    t = APPRAISAL_RETRY_MS;
    currentEngageRangeM(mk());
    expect(asked).toEqual([BOW, BOW]);
    // Once it has answered, its own range, and no more asking.
    const known = agentRangeInput({ inventory: () => host.inv as never, itemData: () => ({ maxVelocity: BOW_V }), spells: () => [] }, (g) => asked.push(g), () => t, kept);
    expect(currentEngageRangeM(known)).toBeCloseTo(54, 9);
    expect(asked).toEqual([BOW, BOW]);
  });

  it('createEngageRange (what main.ts wires): asks the agent for the unappraised launcher once, follows its answer and a swap, melee with no runtime', () => {
    let t = 0;
    const asked: number[] = [];
    let data: { maxVelocity?: number } | null = null;
    let inv = [...host.inv] as never as Array<{ guid: number; itemType?: number; where?: string; slot?: string }>;
    const agent = { inventory: () => inv, itemData: () => data, spells: () => [], backgroundAppraise: (g: number) => { asked.push(g); return true; } };
    let on = true;
    const r = createEngageRange(() => (on ? agent : null), () => t);
    expect(r.rangeM()).toBeCloseTo(0.9 * MISSILE_DEFAULT_RANGE_M, 9);
    t = 300; r.rangeM(); t = 700; r.rangeM();
    expect(asked).toEqual([BOW]);
    data = { maxVelocity: BOW_V };
    t = 1000;
    expect(r.rangeM()).toBeCloseTo(54, 9);
    expect(r.loadoutMaxM([BOW])).toBeCloseTo(54, 9);
    inv = [{ guid: 0x50000301, itemType: 0x1, where: 'equipped', slot: 'MeleeWeapon' }];
    t = 1300;
    expect(r.rangeM()).toBe(8);
    on = false;
    t = 1600;
    expect(r.rangeM()).toBe(MELEE_ENGAGE_M);
    expect(r.loadoutMaxM([BOW])).toBe(MELEE_ENGAGE_M);
  });

  it('a swap during the run: sword 8 m, then the bow 54 m, then a wand with no attack spell 8 m (read live, nothing cached in the input)', () => {
    const sword = { guid: 0x50000301, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 };
    const bowInv = [...host.inv];
    host.inv = [sword] as never;
    expect(liveRange()).toBe(8);
    host.inv = bowInv;
    expect(liveRange()).toBeCloseTo(54, 9);
    host.inv = [{ guid: 0x50000305, name: 'Wand', where: 'equipped', slot: 'Held', itemType: 0x8000 }] as never;
    expect(currentEngageRangeM({ items: host.inv, launcherMaxRangeM: () => null, spells: [] })).toBe(8);
  });
});

describe('the spell range is the best castable spell of each family', () => {
  const sp = (category: number, power: number, range: number, skillNow: number, over: Record<string, unknown> = {}) => ({ name: `s${category}-${power}`, school: 'War', projectile: true, category, power, range, schoolSkill: skillNow, ...over });
  it('a level the skill cannot cast does not lengthen the range; the longest family wins; a Life spell never counts', () => {
    const spells = [
      sp(1, 50, 40, 200), sp(1, 400, 70, 200), // flame: the 400 is past skill 200 + 25
      sp(2, 150, 50, 200), sp(2, 300, 80, 200), // frost: 150 is castable
      { name: 'Heal', school: 'Life', projectile: true, category: 9, power: 10, range: 99, schoolSkill: 200 },
    ];
    expect(attackSpellRangeM(spells)).toBe(50);
    // A skill that casts everything: the 80.
    expect(attackSpellRangeM(spells.map((x) => ({ ...x, schoolSkill: 500 })))).toBe(80);
    // The host cannot say power or skill: counted as castable.
    expect(attackSpellRangeM([{ name: 'x', school: 'Void', projectile: true, range: 33 }])).toBe(33);
  });
});

describe('why a monster in range is left alone', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lines: string[][];
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lines = [];
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({ spells: new Map() });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons')];
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: HEAVY }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });
  const step = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const mk = (loadLof: FakeHost['lineOfFire'], petOwner = 0) => {
    host.lineOfFire = loadLof;
    const engage = createEngageFilter({ lineOfFire: (g) => host.lineOfFire!(g), petOwner: () => petOwner, now: () => host.now(), rangeM: () => 8 });
    const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() });
    return new AutoPlayController({
      startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside', engage, say: () => {},
      status: (l) => { lines.push(l); },
    });
  };

  it('the filter remembers its reason per monster: line blocked, line unknown, a pet, out of range', () => {
    const lof = new Map<number, { dist: number; blockedAt: number | null } | null>([[1, { dist: 6, blockedAt: 3 }], [2, null], [3, { dist: 6, blockedAt: null }], [4, { dist: 6, blockedAt: null }]]);
    const f = createEngageFilter({ lineOfFire: (g) => lof.get(g) ?? null, petOwner: (g) => (g === 3 ? 0x5000 : 0), now: () => 0, rangeM: () => 8 });
    expect(f({ guid: 1, dist: 6 })).toBe(false);
    expect(f.why(1)).toBe('no line of fire (blocked 3 m along it)');
    expect(f({ guid: 2, dist: 6 })).toBe(false);
    expect(f.why(2)).toBe('no line of fire known');
    expect(f({ guid: 3, dist: 6 })).toBe(false);
    expect(f.why(3)).toBe('another player\'s pet');
    expect(f({ guid: 4, dist: 12 })).toBe(false);
    expect(f.why(4)).toBe('out of range (12 m, reach 8 m)');
    expect(f({ guid: 4, dist: 6 })).toBe(true);
    expect(f.why(4)).toBeNull();
    expect(f.why(99)).toBeNull();
  });

  it('the status section gains one line naming the monster and the reason, and loses it when it is gone', async () => {
    const c = mk((g) => (g === 0x80006001 ? { dist: 6, blockedAt: 3 } : { dist: 0, blockedAt: null }));
    host.add({ guid: 0x80006001, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 26 });
    await c.setFight(true);
    for (let i = 0; i < 40; i++) { await step(100); c.tick({ teleporting: false }); }
    const last = lines[lines.length - 1];
    expect(last, JSON.stringify(lines)).toContain(AUTO_STATUS.skipping('Drudge Skulker', 6, 'no line of fire (blocked 3 m along it)'));
    expect(api.routine.history().join('\n')).toMatch(/not engaging Drudge Skulker 6 m away: no line of fire/);
    host.objs.delete(0x80006001);
    for (let i = 0; i < 40; i++) { await step(100); c.tick({ teleporting: false }); }
    expect(lines[lines.length - 1].some((l) => /^Not attacking/.test(l)), JSON.stringify(lines)).toBe(false);
  });

  it('a refused monster behind more than 30 nearer objects is still named (the engine\'s look is not cut at 30)', async () => {
    const c = mk((g) => (g === 0x80006002 ? { dist: 6, blockedAt: 3 } : { dist: 0, blockedAt: null }));
    for (let i = 0; i < 40; i++) host.add({ guid: 0x80007000 + i, name: 'Corpse of Drudge', itemType: 0x10, objectDescFlags: 0x2000, x: 80 + 1 + (i % 3), y: 20 + ((i * 7) % 5) - 2 });
    host.add({ guid: 0x80006002, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 26 });
    await c.setFight(true);
    for (let i = 0; i < 40; i++) { await step(100); c.tick({ teleporting: false }); }
    expect(api.routine.skipped()?.name, api.routine.history().join('\n')).toBe('Drudge Skulker');
  });
});
