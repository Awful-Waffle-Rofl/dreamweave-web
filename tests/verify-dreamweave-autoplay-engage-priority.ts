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
import { VtMacro, isOutOfRangeRefusal } from '../packages/renderer/src/agent/macro/vtMacro.ts';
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
    engageRangeM: () => 8, startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside', engage: engage(),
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
    let firstAttack = -1, firstBreak = -1;
    for (let t = 0; t < 1500 && firstAttack < 0; t += 100) {
      await step(100);
      if (firstBreak < 0 && /route walk broken off/.test(hist())) firstBreak = host.t - at;
      if (attacked(g)) firstAttack = host.t - at;
    }
    expect(firstAttack, hist()).toBeGreaterThanOrEqual(0);
    // The walk is stopped within the check interval (250 ms) plus the loop's 100 ms; a check every second or more would not be.
    expect(firstBreak, hist()).toBeGreaterThanOrEqual(0);
    expect(firstBreak, hist()).toBeLessThanOrEqual(400);
    expect(firstAttack, hist()).toBeLessThanOrEqual(1200);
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

  /** A wand with no attack spell wielded: a monster in range is one the macro will never act on (the planner has nothing to cast). */
  function wandOnly(): AutoPlayController {
    const WAND = 0x50000399;
    host.inv = [{ guid: WAND, name: 'Training Wand', where: 'equipped', type: 'Caster', slot: 'Held', itemType: 0x8000 }] as never;
    host.appraisalDatas.set(WAND, { int: { 45: 0x10 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(WAND);
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(34, 'War Magic')];
    host.spells = () => [{ id: 6, name: 'Heal Self I', school: 'Life', level: 1, self: true }];
    const wandInput = (): LoadoutInput => ({ items: [{ guid: WAND, name: 'Training Wand', itemType: 0x8000, ints: { 45: 0x10 } }], skills: api.skillList() });
    return controller({ loadout: async () => wandInput() });
  }
  const breaks = (name?: string) => hist().split('\n').filter((l) => /route walk broken off/.test(l) && (!name || l.includes(name))).length;

  it('a monster in range that nothing can be done about (a wand, no attack spell) does not break the walk over and over in 60 s', async () => {
    const c = wandOnly();
    await walking(c);
    // A monster that keeps pace with the walker (it stays in range the whole minute), and that the macro will not act on.
    const m = monster(0x80003005, host.me.x + 3, host.me.y + 5);
    for (let t = 0; t < 60_000; t += 100) { m.x = host.me.x + 3; m.y = host.me.y + 5; await step(100); }
    // Not once and never again: the ignore ends (5 s, then 20 s), so a monster that BECAME something the macro can act on would not be walked past for good.
    expect(breaks(), hist()).toBeGreaterThanOrEqual(3);
    // The ignore grows 5 s, 20 s, 60 s: breaks at 0, ~5 and ~25 s (the global 5 s backoff it replaced still allowed 11 in 60 s).
    expect(breaks(), hist()).toBe(3);
  });

  it('a monster the macro declined is ignored, but ANOTHER monster still breaks the walk at once', async () => {
    const c = wandOnly();
    await walking(c);
    monster(0x80003007, host.me.x + 3, host.me.y + 5);
    await step(1500);
    expect(breaks(), hist()).toBe(1);
    // B arrives while A (declined, ignored for 5 s) is still in range: broken off for within a second, not after A's ignore.
    host.add({ guid: 0x80003008, name: 'Drudge Lurker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x - 3, y: host.me.y - 5 });
    await step(1000);
    expect(breaks('Drudge Lurker'), hist()).toBe(1);
  });

  it('A is fought and gone, then B comes into range mid-leg: B is attacked promptly (no backoff left from A)', async () => {
    const c = controller();
    await walking(c);
    const a = 0x80003009, b = 0x8000300a;
    monster(a, host.me.x + 3, host.me.y + 5);
    await fightStep(1500);
    expect(attacked(a), hist()).toBe(true);
    host.objs.delete(a);
    await step(500);
    await walking(c).catch(() => {});
    const at = host.t;
    monster(b, host.me.x + 3, host.me.y + 5);
    let first = -1;
    for (let t = 0; t < 2500 && first < 0; t += 100) { await fightStep(100); if (attacked(b)) first = host.t - at; }
    expect(first, hist()).toBeGreaterThanOrEqual(0);
    expect(first, hist()).toBeLessThanOrEqual(1500);
  });

  it('a monster the pool refuses (an OnlyEngaged-style exclusion by the hold radius) is not even looked at: no break, no ignore entry needed', async () => {
    const c = controller();
    await walking(c);
    const far = 0x8000300b;
    monster(far, 96 + 60, 96);
    host.me.x = 96 + 55;
    await step(3000);
    expect(breaks(), hist()).toBe(0);
  });

  it('the yield asks the macro\'s own pool: a monster a storey up indoors (a melee fighter skips it) never breaks the walk off; one on the same floor does', async () => {
    const c = controller();
    // Indoors: the cell's low word is 0x100 or more (AgentApi.me); the walk goes on over the same coordinates.
    host.me.cell = ((HOLTBURG & 0xffff0000) | 0x0100) >>> 0;
    await walking(c);
    const up = host.add({ guid: 0x8000300e, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, cell: host.me.cell, x: host.me.x + 3, y: host.me.y + 5, z: host.me.z + 6 });
    await step(3000);
    expect(attacked(up.guid), hist()).toBe(false);
    expect(breaks(), hist()).toBe(0);
    host.objs.delete(up.guid);
    const same = host.add({ guid: 0x8000300f, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, cell: host.me.cell, x: host.me.x + 3, y: host.me.y + 5, z: host.me.z });
    await fightStep(3000);
    expect(breaks(), hist()).toBe(1);
    expect(attacked(same.guid), hist()).toBe(true);
  });

  it('a new run forgets what the last one ignored: the monster that was declined is yielded for again at once', async () => {
    const c = wandOnly();
    await walking(c);
    const m = monster(0x80003011, host.me.x + 3, host.me.y + 5);
    const pace = async (ms: number) => { for (let t = 0; t < ms; t += 100) { m.x = host.me.x + 3; m.y = host.me.y + 5; await step(100); } };
    await pace(1500);
    expect(breaks(), hist()).toBe(1);
    await c.setPatrol(false);
    await c.setPatrol(true);
    await pace(1500);
    // Ignored for 5 s by the first run; the second run starts clean.
    expect(breaks(), hist()).toBe(2);
  });

  it('nearby(..., monster) is look()\'s monsters: a player, an NPC, a corpse, a pet and a dying monster are told apart the same way', () => {
    host.add({ guid: 0x80009001, name: 'Some Player', itemType: 0x10, objectDescFlags: 0x8, x: host.me.x + 2, y: host.me.y + 2 });
    host.add({ guid: 0x80009002, name: 'Town Crier', itemType: 0x10, objectDescFlags: 0, x: host.me.x + 3, y: host.me.y + 2 });
    host.add({ guid: 0x80009003, name: 'Corpse of Drudge', itemType: 0x10, objectDescFlags: 0x2000, x: host.me.x + 4, y: host.me.y + 2 });
    host.add({ guid: 0x80009004, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x + 5, y: host.me.y + 2 });
    host.add({ guid: 0x80009005, name: 'Drudge Slinker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x + 6, y: host.me.y + 2 });
    host.add({ guid: 0x80009006, name: 'Healing Kit', itemType: 0x4, x: host.me.x + 1, y: host.me.y + 3 });
    host.dying.add(0x80009005);
    const viaLook = api.look({ radius: 20, max: 120 }).nearby.filter((o) => o.kind === 'monster').map((o) => o.guid);
    const viaNearby = api.nearby(20, undefined, undefined, 'monster').map((o) => o.guid);
    expect(viaLook.sort()).toEqual([0x80009004, 0x80009005]);
    expect(viaNearby.sort()).toEqual(viaLook);
  });

  it('the yield\'s monster list carries the threat marks decide\'s pool reads: OnlyEngaged admits a monster that has hit you, and not one that has not', () => {
    const vt = new VtMacro(api, () => host.now());
    const hitter = host.add({ guid: 0x8000a001, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x + 3, y: host.me.y + 3 });
    const idle = host.add({ guid: 0x8000a002, name: 'Drudge Slinker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x - 3, y: host.me.y + 3 });
    api.pushChat('The Drudge Skulker hits your chest for 3 points of bludgeoning damage!', 0x15);
    const me = api.self()!;
    const pool = vt.wouldEngage({ OnlyEngaged: true }, me, 8);
    const list = api.nearby(20, undefined, undefined, 'monster');
    const byGuid = new Map(list.map((o) => [o.guid, o]));
    expect(byGuid.get(hitter.guid)?.attackingYou, 'the mark the pool reads').toBeTruthy();
    expect(pool(byGuid.get(hitter.guid)!)).toBe(true);
    expect(pool(byGuid.get(idle.guid)!)).toBe(false);
  });

  it('the yield is off while the player holds the run (a hand command), and while paused', async () => {
    const c = controller();
    await walking(c);
    api.routine.handOver('walk', new Promise(() => {})); // never answers: the hand stays on
    monster(0x8000300c, host.me.x + 3, host.me.y + 5);
    await step(2000);
    expect(breaks(), hist()).toBe(0);
    expect(attacked(0x8000300c)).toBe(false);
  });

  /** The walk does not end when told to stop (a slow cancel): what the guards in the yield check do while it is still going. */
  const stubbornWalk = () => { (api as unknown as { stopMoving: () => unknown }).stopMoving = () => ({ ok: true, message: 'ignored' }); };

  it('paused while the walk is still going: a monster coming into range does not note a yield', async () => {
    const c = controller();
    await walking(c);
    stubbornWalk();
    api.routine.pause();
    monster(0x80003010, host.me.x + 3, host.me.y + 5);
    await step(1500);
    expect(breaks(), hist()).toBe(0);
  });

  it('one break per yield: a walk that has not ended yet (a slow cancel) is not broken off and noted again every check (navYielded)', async () => {
    const c = controller();
    await walking(c);
    stubbornWalk();
    monster(0x8000300d, host.me.x + 3, host.me.y + 5);
    await step(2000);
    expect(breaks(), hist()).toBe(1);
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

  const bowControllers = (over: Partial<AutoPlayDeps> = {}) => {
    const input = (): LoadoutInput => ({ items: host.inv.map((i) => ({ guid: i.guid, name: i.name, ...(i.itemType !== undefined ? { itemType: i.itemType } : {}), ...(host.appraisalDatas.get(i.guid) ? { ints: host.appraisalDatas.get(i.guid)!.int } : {}) })), skills: api.skillList() });
    const engage = createEngageFilter({ lineOfFire: (g) => host.lineOfFire!(g), petOwner: () => 0, now: () => host.now(), rangeM: liveRange });
    return new AutoPlayController({
      startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside', engage, say: () => {},
      maxEngageM: () => MELEE_ENGAGE_M, engageRangeM: liveRange, ...over,
    });
  };

  it('swapping the weapon during a Fight run: the sword leaves a 40 m monster alone, the bow shoots it, the sword leaves the next one alone again', async () => {
    const sword = { guid: 0x50000301, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 };
    host.appraisalDatas.set(0x50000301, { int: { 48: 44 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(0x50000301);
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(MISSILE, 'Missile Weapons'), skill(HEAVY, 'Heavy Weapons')];
    const bowInv = [...host.inv];
    host.inv = [sword] as never;
    const c = bowControllers();
    await c.setFight(true);
    expect(api.routine.loadedProfile?.settings?.AttackDistance).toBe(MELEE_ENGAGE_M);
    const a = 0x80005101, b = 0x80005102;
    host.add({ guid: a, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 60 }); // 40 m
    await step(3000);
    expect(attacked(a), api.routine.history().join('\n')).toBe(false);
    host.inv = bowInv; // the bow and its arrows, appraised: 54 m
    await step(4000);
    expect(attacked(a), api.routine.history().join('\n')).toBe(true);
    host.objs.delete(a);
    host.inv = [sword] as never; // and back
    await step(1500);
    host.add({ guid: b, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 60 });
    await step(3000);
    expect(attacked(b), api.routine.history().join('\n')).toBe(false);
  });

  it('Patrol, the bow put on mid-leg: a monster 25 m off (inside 0.9 x the bow\'s range, far past melee) breaks the walk off and is shot', async () => {
    const anchor = { x: ((HOLTBURG >>> 24) & 0xff) * 192 + 80, y: ((HOLTBURG >>> 16) & 0xff) * 192 + 20 };
    host.appraisalDatas.set(0x50000301, { int: { 48: 44 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(0x50000301);
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(MISSILE, 'Missile Weapons'), skill(HEAVY, 'Heavy Weapons')];
    const bowInv = [...host.inv];
    host.inv = [{ guid: 0x50000301, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    const c = bowControllers({ patrolPlan: async () => outdoorPatrolPlan(anchor) });
    await c.setPatrol(true);
    await step(1500);
    expect(api.routine.status().acting, api.routine.history().join('\n')).toMatch(/^route /);
    host.inv = bowInv; // the bow is put on during the leg: the walk's own check reads the range of what is wielded now
    host.add({ guid: 0x80005103, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x, y: host.me.y + 25 });
    await step(3000);
    expect(api.routine.history().join('\n')).toMatch(/route walk broken off: Drudge Skulker 24 m away is within Monster Range \(54 m\)/); // placed 25 m off: the faster turn (hold-run rate) puts the run's first metre in before the break-off
    expect(attacked(0x80005103), api.routine.history().join('\n')).toBe(true);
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

  it('the shortest family: what a monster is engaged at when the planner\'s pick for it is unknown (never a gap of refused casts)', () => {
    const spells = [sp(1, 50, 40, 200), sp(2, 150, 50, 200), sp(3, 100, 80, 200)];
    expect(attackSpellRangeM(spells)).toBe(80);
    expect(attackSpellRangeM(spells, 'shortest')).toBe(40);
  });

  const WAND_ITEM = { guid: 0x50000310, itemType: 0x8000, where: 'equipped', slot: 'Held' };
  const SWORD_ITEM = { guid: 0x50000311, itemType: 0x1, where: 'equipped', slot: 'MeleeWeapon' };
  const castable = [sp(1, 50, 40, 200), sp(3, 100, 80, 200)];

  it('createEngageRange for a caster: the macro\'s Monster Range is the longest family, a monster\'s own range is 0.9 x its spell\'s, else the shortest family', () => {
    let t = 0;
    const picks = new Map<number, number | null>([[1, 60], [2, null]]);
    const agent = { inventory: () => [WAND_ITEM], itemData: () => null, spells: () => castable, backgroundAppraise: () => true, attackSpellRange: (g: number) => picks.get(g) ?? null };
    const r = createEngageRange(() => agent, () => t);
    expect(r.rangeM()).toBeCloseTo(0.9 * 80, 9);
    expect(r.floorM()).toBeCloseTo(0.9 * 40, 9); // the shortest family: the monsters inside it ask no pick
    expect(r.rangeForM(1)).toBeCloseTo(0.9 * 60, 9); // this monster's pick
    expect(r.rangeForM(2)).toBeCloseTo(0.9 * 40, 9); // no pick yet: the shortest family
    expect(r.rangeForM(3)).toBeCloseTo(0.9 * 40, 9);
  });

  it('createEngageRange: a crowd\'s picks are spread, at most a few planner runs in any 250 ms, the others on the shortest family until their turn', () => {
    let t = 0, calls = 0;
    const agent = { inventory: () => [WAND_ITEM], itemData: () => null, spells: () => castable, backgroundAppraise: () => true, attackSpellRange: () => { calls++; return 60; } };
    const r = createEngageRange(() => agent, () => t);
    const guids = Array.from({ length: 30 }, (_, i) => i + 1);
    const reach = () => guids.map((g) => r.rangeForM(g));
    let first = reach();
    expect(calls).toBe(3);
    expect(first.filter((x) => Math.abs(x - 0.9 * 60) < 1e-9)).toHaveLength(3);
    expect(first.filter((x) => Math.abs(x - 0.9 * 40) < 1e-9)).toHaveLength(27); // the shortest family until their turn
    reach();
    expect(calls).toBe(3); // the same instant: nothing more
    for (let k = 1; k <= 20; k++) { const before = calls; t = k * 250; reach(); expect(calls - before, `planner runs in bucket ${k}`).toBeLessThanOrEqual(4); }
    expect(calls).toBeGreaterThanOrEqual(30); // all have had a pick by now (renewals do not starve the new ones)
    expect(reach().every((x) => Math.abs(x - 0.9 * 60) < 1e-9)).toBe(true);
  });

  it('createEngageRange: a non-caster never builds the spell list, and a caster builds it at most once per few seconds', () => {
    let t = 0, lists = 0;
    let inv: Array<typeof WAND_ITEM | typeof SWORD_ITEM> = [SWORD_ITEM];
    const agent = { inventory: () => inv, itemData: () => null, spells: () => { lists++; return castable; }, backgroundAppraise: () => true };
    const r = createEngageRange(() => agent, () => t);
    for (t = 0; t < 3000; t += 100) { r.rangeM(); r.rangeForM(1); }
    expect(lists).toBe(0);
    expect(r.rangeForM(1)).toBe(8);
    inv = [WAND_ITEM];
    for (t = 3000; t < 6000; t += 100) r.rangeM();
    expect(lists, 'spell list built per call, not cached').toBeLessThanOrEqual(2);
    expect(lists).toBeGreaterThanOrEqual(1);
    t = 20_000;
    r.rangeM();
    expect(lists).toBeGreaterThanOrEqual(2);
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
      engageRangeM: () => 8, startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside', engage, say: () => {},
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

  it('the no-line-of-fire reason names what the line hits first when the host says so, and stays as it was when it does not', () => {
    const lof = new Map<number, { dist: number; blockedAt: number | null; blocker?: string } | null>([[1, { dist: 7, blockedAt: 1, blocker: 'Training Pillar' }], [2, { dist: 7, blockedAt: 1, blocker: 'a wall' }], [3, { dist: 7, blockedAt: 1 }]]);
    const f = createEngageFilter({ lineOfFire: (g) => lof.get(g) ?? null, petOwner: () => 0, now: () => 0, rangeM: () => 8 });
    expect(f({ guid: 1, dist: 7 })).toBe(false);
    expect(f.why(1)).toBe('no line of fire (blocked 1 m along it by Training Pillar)');
    expect(f({ guid: 2, dist: 7 })).toBe(false);
    expect(f.why(2)).toBe('no line of fire (blocked 1 m along it by a wall)');
    expect(f({ guid: 3, dist: 7 })).toBe(false);
    expect(f.why(3)).toBe('no line of fire (blocked 1 m along it)');
  });

  it('the filter measures a monster against its OWN range when the deps give one, and asks for it only between the floor and the bound', () => {
    const asked: number[] = [];
    const f = createEngageFilter({
      lineOfFire: () => ({ dist: 20, blockedAt: null }), petOwner: () => 0, now: () => 0, rangeM: () => 30, floorM: () => 8,
      rangeFor: (g) => { asked.push(g); return g === 1 ? 25 : 12; },
    });
    expect(f({ guid: 1, dist: 20 })).toBe(true);
    expect(f({ guid: 2, dist: 20 })).toBe(false);
    expect(f.why(2)).toBe('out of range (20 m, reach 12 m)');
    expect(asked).toEqual([1, 2]);
    // Inside the floor: engaged whatever the pick, no planner run. Beyond the bound: refused whatever the pick, no planner run.
    expect(f({ guid: 3, dist: 5 })).toBe(true);
    expect(f({ guid: 4, dist: 40 })).toBe(false);
    expect(f.why(4)).toBe('out of range (40 m, reach 30 m)');
    expect(asked).toEqual([1, 2]);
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

describe('AgentApi.attackSpellRange: the macro\'s own pick for one monster (what a caster is engaged at)', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    host = new FakeHost();
    api = new AgentApi(host);
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({
      spells: new Map([[27, { name: 'Flame Bolt I', desc: '', category: 120, school: 1, bitfield: 0, power: 1, baseMana: 10 }]]),
    });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(34, 'War Magic')];
    host.inv = [{ guid: 0x50000399, name: 'Training Wand', where: 'equipped', type: 'Caster', slot: 'Held', itemType: 0x8000 }] as never;
    host.add({ guid: 0x80008001, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x, y: host.me.y + 12 });
  });

  it('is the range of the spell casterAttackSpell picks, null with no attack spell known or no spell table', () => {
    host.spells = () => [{ id: 27, name: 'Flame Bolt I', school: 'War', level: 1, category: 120, power: 1, range: 55 }] as never;
    expect(api.attackSpellRange(0x80008001)).toBe(55);
    host.spells = () => [{ id: 6, name: 'Heal Self I', school: 'Life', level: 1, self: true }] as never;
    expect(api.attackSpellRange(0x80008001)).toBeNull();
    host.spells = () => [{ id: 27, name: 'Flame Bolt I', school: 'War', level: 1, category: 120, power: 1, range: 55 }] as never;
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => null;
    expect(api.attackSpellRange(0x80008001)).toBeNull();
  });
});

describe('an elemental wand: the engage range is the range of the spell the macro casts (the wand\'s own element), never a longer family\'s', () => {
  let host: FakeHost;
  let api: AgentApi;
  let anchor: { x: number; y: number };
  const WAND = 0x50000398;
  const FIRE_REACH = 25, COLD_REACH = 62;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({
      spells: new Map([
        [27, { name: 'Flame Bolt I', desc: '', category: 120, school: 1, bitfield: 0, power: 1, baseMana: 10 }],
        [28, { name: 'Frost Bolt I', desc: '', category: 130, school: 1, bitfield: 0, power: 1, baseMana: 10 }],
      ]),
    });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(34, 'War Magic')];
    host.spells = () => [
      { id: 27, name: 'Flame Bolt I', school: 'War', level: 1, category: 120, power: 1, range: FIRE_REACH, projectile: true },
      { id: 28, name: 'Frost Bolt I', school: 'War', level: 1, category: 130, power: 1, range: COLD_REACH, projectile: true },
    ] as never;
    host.lineOfFire = () => ({ dist: 0, blockedAt: null });
    // A fire wand: DamageType 0x10. The planner casts fire (the wand's own element) though a frost bolt reaches farther.
    host.inv = [{ guid: WAND, name: 'Fire Wand', where: 'equipped', type: 'Caster', slot: 'Held', itemType: 0x8000 }] as never;
    host.appraisalDatas.set(WAND, { int: { 45: 0x10 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(WAND);
    host.me.x = 80; host.me.y = 20;
    anchor = { x: ((HOLTBURG >>> 24) & 0xff) * 192 + 80, y: ((HOLTBURG >>> 16) & 0xff) * 192 + 20 };
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const step = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const hist = () => api.routine.history().join('\n');
  const wandInput = (): LoadoutInput => ({ items: [{ guid: WAND, name: 'Fire Wand', itemType: 0x8000, ints: { 45: 0x10 } }], skills: api.skillList() });
  const casts = () => host.sent.filter((x) => /^cast /.test(x));
  const refused = () => hist().split('\n').filter((l) => /not cast: out of range/.test(l)).length;

  /** The engage range as main.ts wires it (createEngageRange over the agent). */
  function wired(over: Partial<AutoPlayDeps> = {}): AutoPlayController {
    const range = createEngageRange(() => api, () => host.now());
    const engage = createEngageFilter({
      lineOfFire: (g) => host.lineOfFire!(g), petOwner: () => 0, now: () => host.now(), rangeM: range.rangeM, rangeFor: range.rangeForM, floorM: range.floorM,
    });
    return new AutoPlayController({
      startRuntime: () => {}, routine: () => api.routine, loadout: async () => wandInput(), threadState: () => 'outside', engage, say: () => {},
      maxEngageM: () => MELEE_ENGAGE_M, engageRangeM: range.rangeM, patrolPlan: async () => outdoorPatrolPlan(anchor), ...over,
    });
  }

  it('the pick for a monster is the wand\'s element: 25 m (fire), not the frost bolt\'s 62 m the element-blind pick gave', async () => {
    const c = wired();
    await c.setFight(true);
    await step(500); // the run is built
    host.add({ guid: 0x8000b001, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 60 });
    expect(api.attackSpellRange(0x8000b001)).toBe(FIRE_REACH);
  });

  it('a monster at 35 m (past the fire bolt\'s 25, inside the frost bolt\'s 62) is not engaged: no refused cast, and Patrol walks on', async () => {
    const c = wired();
    await c.setPatrol(true);
    await step(1500);
    const y0 = host.me.y;
    host.add({ guid: 0x8000b002, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x, y: host.me.y + 35 });
    await step(6000);
    expect(refused(), hist()).toBe(0);
    expect(Math.hypot(host.me.x - 80, host.me.y - y0), 'the character kept walking').toBeGreaterThan(3);
  });

  it('safety net: when the plan and the engage range disagree anyway, a cast refused as out of range sets the monster aside and the walk goes on', async () => {
    // An engage filter that admits at 55 m whatever the spell: the cast is then refused (fire reaches 25).
    const engage = createEngageFilter({ lineOfFire: () => ({ dist: 0, blockedAt: null }), petOwner: () => 0, now: () => host.now(), rangeM: () => 55 });
    const c = wired({ engage, engageRangeM: () => 55 });
    await c.setPatrol(true);
    await step(1500);
    host.add({ guid: 0x8000b003, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x, y: host.me.y + 35 });
    const y0 = host.me.y;
    await step(6000);
    expect(refused(), hist()).toBeGreaterThanOrEqual(1);
    // Refused once (or twice), then set aside 5 s at a time: not once a second for the whole 6 s.
    expect(refused(), hist()).toBeLessThanOrEqual(3);
    expect(Math.hypot(host.me.x - 80, host.me.y - y0), 'the walk went on').toBeGreaterThan(3);
  });

  it('the out-of-range refusal is recognised in all four shapes the cast gives (and not an unrelated refusal)', () => {
    const shapes: Array<[string, boolean]> = [
      ['Flame Bolt I not cast: out of range: it reaches 25 m and Drudge Skulker is 35.0 m away', true],
      ['Flame Bolt I not cast: out of range by the time it could go out: it reaches 25 m', true],
      ['Flame Bolt I not cast (waited 3.2 s for the cast or use already under way, your routine "Hunt"\'s or yours, to finish: sent sooner, the server answers "You\'re too busy!"): out of range by the time it could go out: it reaches 25 m', true],
      ['Flame Bolt I not cast at Drudge Skulker\n  the server refused it: Out of Range! (MissileOutOfRange)\n  (it reaches 25 m)', true],
      ['Flame Bolt I not cast: no line of fire', false],
      ['Flame Bolt I not cast at Drudge Skulker\n  the server refused it: You are too busy!', false],
    ];
    for (const [msg, yes] of shapes) expect(isOutOfRangeRefusal(msg), msg).toBe(yes);
  });

  it('the macro\'s inputs for a crowd are built once a second, not once per monster', async () => {
    const c = wired();
    await c.setFight(true);
    await step(500);
    for (let i = 0; i < 10; i++) host.add({ guid: 0x8000d000 + i, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80 + i, y: 60 });
    let built = 0;
    const real = host.spells;
    host.spells = () => { built++; return real(); };
    const before = built;
    for (let i = 0; i < 10; i++) expect(api.attackSpellRange(0x8000d000 + i)).toBe(FIRE_REACH);
    expect(built - before, 'spell list builds for ten monsters at one moment').toBeLessThanOrEqual(1);
    host.t += 1200; // time passes with nothing else asking
    const mid = built;
    api.attackSpellRange(0x8000d000);
    expect(built - mid, 'a second later the list is rebuilt').toBeGreaterThanOrEqual(1);
  });
});
