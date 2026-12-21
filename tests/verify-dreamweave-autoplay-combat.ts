/**
 * DreamWeave fork, auto-play combat behaviour (owner reports 2026-12-04):
 *
 * A. "Fighting should always use the player's preset attack/accuracy bar, not override." The auto profile turns
 *    AutoAttackPower and UseRecklessness off, so a melee swing's power and a missile shot's accuracy are the combat
 *    bar's own value (attackPower.ts answers 'bar'; AgentApi.attack reads the bar, again at every send).
 * B. "Fighting switches targets far too often. Should stick with 1 target until dead or deemed unhittable/blacklisted."
 *    The auto profile sets DreamWeaveStickyTarget (stickyTarget.ts): the monster the macro acted on is the only one it
 *    plans against until it dies, leaves view, is blacklisted or has been out of reach past STICKY_GRACE_MS.
 *
 * Engine tests drive the real AgentApi, RoutineEngine and VtMacro on the FakeHost (tests/_harness/agentFake.ts), through
 * the AutoPlayController so the profile is the one auto-play builds and the engage filter is installed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { HAND_GRACE_MS } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { autoAttackPower, type PowerItem } from '../packages/renderer/src/agent/macro/attackPower.ts';
import { getMaxMissileRange } from '../packages/shared/src/combat/MissileRange.ts';
import { createEngageFilter, currentEngageRangeM } from '../packages/renderer/src/dreamweave/autoplay/engage.ts';
import { buildAutoProfile } from '../packages/renderer/src/dreamweave/autoplay/profile.ts';
import { AutoPlayController } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { STICKY_ACT_GAP_MS, STICKY_GRACE_MS, STICKY_HOLD_CAP_MS, STICKY_NO_PROGRESS_MS, StickyTarget, stickyTargetEnabled } from '../packages/renderer/src/dreamweave/autoplay/stickyTarget.ts';
import type { TargetTracker } from '../packages/renderer/src/agent/macro/targetTracker.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { PropertyFloat, PropertyInt, SkillId } from '../packages/shared/src/index.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const SWORD = 0x50000301;
const BOW = 0x50000302;
const ARROWS = 0x50000303;
const HEAVY = 44, MISSILE = 47, RECKLESSNESS = 50;
const BOW_V = Math.sqrt(588);

const skill = (id: number, name: string) => ({ id, name, training: 'trained' as const, base: 200, buffed: 200 });
const SPELL_TABLE = {
  spells: new Map([
    [27, { name: 'Flame Bolt I', desc: '', category: 120, school: 1, bitfield: 0, power: 1, baseMana: 10 }],
    [6, { name: 'Heal Self I', desc: '', category: 900, school: 2, bitfield: 0x8 | 0x4, power: 1, baseMana: 10 }],
  ]),
};

describe('the auto profile and the power bar (unit)', () => {
  const loadout = { items: [{ name: 'Yaoji', id: SWORD }], consumables: [], unexamined: [] };
  it('sets AutoAttackPower and UseRecklessness off, so the bar is the player\'s', () => {
    const s = buildAutoProfile(loadout).settings ?? {};
    expect(s.AutoAttackPower).toBe(false);
    expect(s.UseRecklessness).toBe(false);
    const sword: PowerItem = { guid: SWORD, name: 'Yaoji', itemType: 0x1, equipped: true, slot: 'MeleeWeapon', ints: { 45: 0x3 } };
    const trained = [{ id: RECKLESSNESS, name: 'Recklessness', training: 'trained' as const, base: 100, buffed: 100 }];
    // Whatever the weapon, element or Recklessness: the bar, never a number.
    for (const element of [null, 'slash', 'pierce'] as const) expect(autoAttackPower({ element, items: [sword], settings: s, skills: trained })).toBe('bar');
    // Control: with VTank's own defaults the same input is a number (a full bar clamped to 0.9 by Recklessness).
    expect(autoAttackPower({ element: null, items: [sword], settings: {}, skills: trained })).toBe(0.9);
  });

  it('is on for the sticky target', () => {
    expect(stickyTargetEnabled(buildAutoProfile(loadout).settings ?? {})).toBe(true);
    expect(stickyTargetEnabled({})).toBe(false);
    expect(stickyTargetEnabled({ DreamWeaveStickyTarget: false })).toBe(false);
  });
});

describe('StickyTarget (unit)', () => {
  let t = 0;
  const mk = () => new StickyTarget(() => t);
  beforeEach(() => { t = 0; });
  it('no commitment: the whole pool', () => {
    expect(mk().assess({ inView: true, excluded: false, eligible: true })).toBe('none');
  });
  it('use while in the pool; let go on leaving view or an exclusion', () => {
    const s = mk();
    s.commit(1, 'A');
    expect(s.assess({ inView: true, excluded: false, eligible: true })).toBe('use');
    expect(s.assess({ inView: false, excluded: false, eligible: false })).toBe('none');
    expect(s.guid).toBeNull();
    s.commit(1, 'A');
    expect(s.assess({ inView: true, excluded: true, eligible: false })).toBe('none');
    expect(s.guid).toBeNull();
  });
  it('out of the pool: held for STICKY_GRACE_MS, then let go; back in the pool restarts the clock', () => {
    const s = mk();
    s.commit(1, 'A');
    expect(s.assess({ inView: true, excluded: false, eligible: false })).toBe('hold');
    t = STICKY_GRACE_MS - 1;
    expect(s.assess({ inView: true, excluded: false, eligible: false })).toBe('hold');
    expect(s.assess({ inView: true, excluded: false, eligible: true })).toBe('use');
    t += STICKY_GRACE_MS - 1;
    expect(s.assess({ inView: true, excluded: false, eligible: false })).toBe('hold');
    t += STICKY_GRACE_MS;
    expect(s.assess({ inView: true, excluded: false, eligible: false })).toBe('none');
    expect(s.guid).toBeNull();
  });
});

describe('StickyTarget caps, progress and the hold note (unit)', () => {
  let t = 0;
  const mk = () => new StickyTarget(() => t);
  const IN = { inView: true, excluded: false, eligible: true } as const;
  const OUT = { inView: true, excluded: false, eligible: false } as const;
  /** An assess in the pool while the macro is acting on the commitment (the gap rule is tested apart). */
  const act = (s: StickyTarget, i: Parameters<StickyTarget['assess']>[0]) => { s.acted(); return s.assess(i); };
  beforeEach(() => { t = 0; });

  it('a target that flaps in and out of the pool is let go once its time out of the pool adds up to STICKY_HOLD_CAP_MS', () => {
    const s = mk();
    s.commit(1, 'A');
    let outFor = 0;
    // 2 s out, 1 s in, over and over: every stint is inside the grace, so only the running total can end it.
    for (let i = 0; i < 20; i++) {
      expect(s.assess(OUT)).toBe('hold');
      t += 2000; outFor += 2000;
      const v = s.assess(OUT);
      if (outFor >= STICKY_HOLD_CAP_MS) { expect(v).toBe('none'); expect(s.guid).toBeNull(); return; }
      expect(v).toBe('hold');
      expect(s.assess(IN)).toBe('use');
      t += 1000;
    }
    throw new Error('never let go');
  });

  it('no progress for STICKY_NO_PROGRESS_MS in the pool: stalled; a health change or a blow restarts the clock', () => {
    const s = mk();
    s.commit(1, 'A');
    expect(act(s, { ...IN, health: 0.5 })).toBe('use');
    t = STICKY_NO_PROGRESS_MS - 1;
    expect(act(s, { ...IN, health: 0.5 })).toBe('use');
    t = STICKY_NO_PROGRESS_MS; // the health moved: progress
    expect(act(s, { ...IN, health: 0.4 })).toBe('use');
    t = 2 * STICKY_NO_PROGRESS_MS - 1;
    expect(act(s, { ...IN, health: 0.4 })).toBe('use');
    t = 2 * STICKY_NO_PROGRESS_MS - 1;
    expect(act(s, { ...IN, health: 0.4, blowAt: t })).toBe('use'); // a blow landed: progress
    t += STICKY_NO_PROGRESS_MS - 1;
    expect(act(s, { ...IN, health: 0.4, blowAt: t - (STICKY_NO_PROGRESS_MS - 1) })).toBe('use');
    t += 1;
    expect(act(s, { ...IN, health: 0.4, blowAt: t - STICKY_NO_PROGRESS_MS })).toBe('stalled');
    expect(s.guid).toBeNull();
  });

  it('with no health ever reported, no progress is told from none (never stalled)', () => {
    const s = mk();
    s.commit(1, 'A');
    t = 5 * STICKY_NO_PROGRESS_MS;
    expect(act(s, IN)).toBe('use');
  });

  it('time out of the pool is not counted against progress', () => {
    const s = mk();
    s.commit(1, 'A');
    act(s, { ...IN, health: 0.5 });
    t = 15_000;
    s.acted();
    expect(s.assess({ ...OUT, health: 0.5 })).toBe('hold');
    t = 17_000;
    expect(act(s, { ...IN, health: 0.5 })).toBe('use'); // 15 s in the pool plus 2 s away
    t = 17_000 + 4000;
    expect(act(s, { ...IN, health: 0.5 })).toBe('use');
    t = 17_000 + 6000;
    expect(act(s, { ...IN, health: 0.5 })).toBe('stalled');
  });

  it('time the macro spent on something else does not count: a gap in its actions longer than STICKY_ACT_GAP_MS restarts the clock', () => {
    const s = mk();
    s.commit(1, 'A');
    s.assess({ ...IN, health: 0.5 });
    t = STICKY_ACT_GAP_MS - 1000; // acting up to 7 s: counted
    s.acted();
    t = 2 * STICKY_ACT_GAP_MS; // then 9 s of something else (a heal, a hand walk)
    expect(s.assess({ ...IN, health: 0.5 })).toBe('use');
    t += STICKY_NO_PROGRESS_MS - 1;
    expect(act(s, { ...IN, health: 0.5 })).toBe('use'); // acting again: the clock runs from the restart
    t += 1;
    expect(act(s, { ...IN, health: 0.5 })).toBe('stalled');
  });

  it('idle() (held by the player, dead) restarts the clock too', () => {
    const s = mk();
    s.commit(1, 'A');
    act(s, { ...IN, health: 0.5 });
    t = STICKY_NO_PROGRESS_MS - 100;
    s.idle();
    t += STICKY_NO_PROGRESS_MS - 100;
    expect(act(s, { ...IN, health: 0.5 })).toBe('use');
    t += 200;
    expect(act(s, { ...IN, health: 0.5 })).toBe('stalled');
  });

  it('the hold is said once per commitment', () => {
    const s = mk();
    expect(s.holdFirstTime()).toBe(false); // no commitment
    s.commit(1, 'A');
    expect(s.holdFirstTime()).toBe(true);
    expect(s.holdFirstTime()).toBe(false);
    s.commit(1, 'A');
    expect(s.holdFirstTime()).toBe(false);
    s.commit(2, 'B');
    expect(s.holdFirstTime()).toBe(true);
  });
});

describe('Auto Fight combat on the real engine', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lof: Map<number, { dist: number; blockedAt: number | null } | null>;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lof = new Map();
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => SPELL_TABLE;
    host.lineOfFire = (g) => (lof.has(g) ? lof.get(g)! : { dist: 0, blockedAt: null });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons'), skill(MISSILE, 'Missile Weapons'), skill(RECKLESSNESS, 'Recklessness')];
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const rangeM = () => currentEngageRangeM({
    items: host.inv, launcherMaxRangeM: (g) => { const v = host.appraisalDatas.get(g)?.maxVelocity; return v === undefined ? null : getMaxMissileRange(v); }, spells: host.spells(),
  });
  const engage = () => createEngageFilter({ lineOfFire: (g) => host.lineOfFire!(g), petOwner: () => 0, now: () => host.now(), rangeM });
  const input = (): LoadoutInput => ({
    items: host.inv.map((i) => ({ guid: i.guid, name: i.name, ...(i.itemType !== undefined ? { itemType: i.itemType } : {}), ...(host.appraisalDatas.get(i.guid) ? { ints: host.appraisalDatas.get(i.guid)!.int } : {}) })),
    skills: api.skillList(),
  });
  const controller = (maxEngageM?: number) => new AutoPlayController({
    engageRangeM: rangeM, startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside' as const, engage: engage(), say: () => {},
    ...(maxEngageM ? { maxEngageM: () => maxEngageM } : {}),
  });
  /** The server answers each swing (done), so the macro swings again; time moves 100 ms at a time. */
  const fight = async (ms: number) => {
    for (let t = 0; t < ms; t += 100) {
      if (host.pending) { host.pending = false; api.pushAttackDone(); }
      run(api, host, 100);
      await vi.advanceTimersByTimeAsync(100);
    }
  };
  const melee = () => {
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    // Slash + pierce, so VTank's own rule would have chosen a number for it too.
    host.appraisalDatas.set(SWORD, { int: { 48: HEAVY, 45: 0x3 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
  };
  const bow = () => {
    host.inv = [
      { guid: BOW, name: 'Yew Longbow', where: 'equipped', type: 'Missile Weapon', slot: 'MissileWeapon', itemType: 0x100 },
      { guid: ARROWS, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', fits: 'MissileAmmo', stack: 500, itemType: 0x100 },
    ] as never;
    host.appraisalDatas.set(BOW, { int: { 48: MISSILE, 50: 1 }, float: {}, string: {}, bool: {}, did: {}, spells: [], maxVelocity: BOW_V });
    host.appraisalDatas.set(ARROWS, { int: { 50: 1, 44: 9, 45: 0x1 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(BOW, ARROWS);
  };
  const monster = (guid: number, y: number, name = 'Drudge Skulker') => host.add({ guid, name, itemType: 0x10, objectDescFlags: 0x10, x: 80, y });
  const swings = (g: number) => host.sent.filter((x) => x.startsWith(`attack ${g.toString(16)} `));
  const kill = (g: number) => { host.dying.add(g); host.objs.delete(g); };

  describe('A: the player\'s bar', () => {
    it('melee: every swing is at the bar (0.37 stays 0.37), though Recklessness is trained and the weapon deals slash + pierce', async () => {
      melee();
      host.barPower = 0.37;
      monster(0x80001001, 26);
      await controller().setFight(true);
      await fight(4000);
      const s = swings(0x80001001);
      expect(s.length, api.routine.history().join('\n')).toBeGreaterThan(1);
      for (const x of s) expect(x.split(' ')[2]).toBe('0.37');
      // The slider is never moved off the player's value either.
      expect(host.sent.filter((x) => x.startsWith('power ') && x !== 'power 0.37')).toEqual([]);
    });

    it('missile: every shot is at the bar (accuracy 0.37 stays 0.37)', async () => {
      bow();
      host.barPower = 0.37;
      monster(0x80001003, 70);
      await controller(70).setFight(true);
      await fight(5000);
      const s = swings(0x80001003);
      expect(s.length, api.routine.history().join('\n')).toBeGreaterThan(0);
      for (const x of s) expect(x.split(' ')[2]).toBe('0.37');
    });

    it('a bar the player moves mid-fight is followed by the next send, and not put back', async () => {
      melee();
      host.barPower = 0.37;
      monster(0x80001010, 26);
      await controller().setFight(true);
      await fight(3000);
      expect(swings(0x80001010).length).toBeGreaterThan(0);
      host.barPower = 0.8;
      host.sent.length = 0;
      await fight(4000);
      const s = swings(0x80001010);
      expect(s.length, api.routine.history().join('\n')).toBeGreaterThan(0);
      for (const x of s) expect(x.split(' ')[2]).toBe('0.8');
      expect(host.sent.filter((x) => x === 'power 0.37')).toEqual([]);
    });
  });

  describe('A2: the player\'s bar height (owner ruling 2026-12-04)', () => {
    const G = 0x80001201;
    const heightOf = (x: string): string => x.split(' ')[3];
    const small = () => { (host as unknown as { bodyHeights: () => { target: number; self: number } }).bodyHeights = () => ({ target: 0.3, self: 1.8 }); };

    it('the auto profile sets DreamWeaveAlwaysArcs', () => {
      expect(buildAutoProfile({ items: [], consumables: [], unexamined: [] }).settings?.DreamWeaveAlwaysArcs).toBe(true);
    });

    it('the auto profile sets DreamWeaveBarHeight', () => {
      expect(buildAutoProfile({ items: [], consumables: [], unexamined: [] }).settings?.DreamWeaveBarHeight).toBe(true);
    });

    it('melee: every swing is at the bar\'s height (High stays High), not DefaultMeleeAttackHeight (Medium)', async () => {
      melee();
      host.barHeight = 'high';
      monster(G, 27);
      await controller().setFight(true);
      await fight(4000);
      const s = swings(G);
      expect(s.length, api.routine.history().join('\n')).toBeGreaterThan(1);
      for (const x of s) expect(heightOf(x)).toBe('high');
    });

    it('melee: a small creature gets no automatic Low swing; the bar\'s Medium stays Medium', async () => {
      melee();
      small();
      host.barHeight = 'medium';
      monster(G, 27);
      await controller().setFight(true);
      await fight(4000);
      const s = swings(G);
      expect(s.length, api.routine.history().join('\n')).toBeGreaterThan(0);
      for (const x of s) expect(heightOf(x)).toBe('medium');
    });

    it('AgentApi.attack with height \'bar\': a small creature (under half your height) is swung at at the bar\'s height, not the automatic Low', async () => {
      melee();
      small();
      host.barHeight = 'high';
      monster(G, 27);
      api.attack(G, { height: 'bar', power: 'bar', far: true });
      await fight(3000);
      const s = swings(G);
      expect(s.length).toBeGreaterThan(0);
      for (const x of s) expect(heightOf(x)).toBe('high');
    });

    it('missile: every shot is at the bar\'s height (High stays High)', async () => {
      bow();
      host.barHeight = 'high';
      monster(G, 70);
      await controller(70).setFight(true);
      await fight(5000);
      const s = swings(G);
      expect(s.length, api.routine.history().join('\n')).toBeGreaterThan(0);
      for (const x of s) expect(heightOf(x)).toBe('high');
    });

    it('a bar height the player changes mid-fight is followed by the next send', async () => {
      melee();
      host.barHeight = 'high';
      monster(G, 27);
      await controller().setFight(true);
      await fight(3000);
      expect(swings(G).length).toBeGreaterThan(0);
      host.barHeight = 'low';
      host.sent.length = 0;
      await fight(4000);
      const s = swings(G);
      expect(s.length, api.routine.history().join('\n')).toBeGreaterThan(0);
      for (const x of s) expect(heightOf(x)).toBe('low');
    });

    it('a routine that is not auto-play is unchanged: the macro swings at DefaultMeleeAttackHeight, and a plain attack on a small creature is Low', async () => {
      melee();
      host.barHeight = 'high';
      monster(G, 27);
      const profile = buildAutoProfile({ items: [], consumables: [], unexamined: [] });
      delete (profile.settings as Record<string, unknown>).DreamWeaveBarHeight;
      api.routine.targetFilter = engage();
      api.routine.start(profile);
      await fight(4000);
      const s = swings(G);
      expect(s.length, api.routine.history().join('\n')).toBeGreaterThan(0);
      for (const x of s) expect(heightOf(x)).toBe('medium');
      api.routine.stop();
      // AgentApi.attack without 'bar': the size-based Low swing at a small creature stays.
      small();
      host.sent.length = 0;
      api.attack(G, { far: true });
      await fight(3000);
      const t = swings(G);
      expect(t.length, api.routine.history().join('\n')).toBeGreaterThan(0);
      expect(heightOf(t[0])).toBe('low');
    });
  });

  describe('B: one target until it is dead or cannot be hit', () => {
    const A = 0x80001101, B = 0x80001102;

    it('a nearer monster that appears mid-fight does not take the target (a regression guard: upstream\'s last-target mark holds this one too); it is fought after the first dies', async () => {
      melee();
      monster(A, 27); // 7 m
      await controller().setFight(true);
      await fight(3000);
      expect(swings(A).length, api.routine.history().join('\n')).toBeGreaterThan(0);
      monster(B, 22); // 2 m: nearer, and a pack's second member
      host.sent.length = 0;
      await fight(8000);
      expect(swings(B), api.routine.history().join('\n')).toEqual([]);
      expect(swings(A).length).toBeGreaterThan(0);
      kill(A);
      host.sent.length = 0;
      await fight(4000);
      expect(swings(B).length, api.routine.history().join('\n')).toBeGreaterThan(0);
    });

    it('a target that is blacklisted is let go for the nearer monster', async () => {
      melee();
      monster(A, 27);
      await controller().setFight(true);
      await fight(3000);
      monster(B, 22);
      await fight(3000);
      expect(swings(B)).toEqual([]);
      const tracker = (api.routine as unknown as { vt: { targets: TargetTracker } }).vt.targets;
      tracker.invalid(A, 'Drudge Skulker', { BlacklistMonsterAttemptCount: 4, BlacklistMonsterTimeoutSeconds: 120, DeleteGhostMonsters: true, GhostMonsterSpellAttemptCount: 200, DeleteGhostMonstersByHPTracker: true, GhostDeleteHPTrackerSeconds: 30 });
      host.sent.length = 0;
      await fight(4000);
      expect(swings(B).length, api.routine.history().join('\n')).toBeGreaterThan(0);
    });

    it('a line of fire that blinks shut and opens again inside the grace keeps the target (no turn on the nearer monster)', async () => {
      melee();
      monster(A, 27);
      await controller().setFight(true);
      await fight(3000);
      monster(B, 22);
      host.sent.length = 0;
      lof.set(A, { dist: 7, blockedAt: 3 });
      await fight(1500);
      lof.delete(A);
      await fight(4000);
      expect(swings(B), api.routine.history().join('\n')).toEqual([]);
      expect(swings(A).length).toBeGreaterThan(0);
    });

    it('a target that steps out of Monster Range (10 m) for a moment and comes back keeps the fight', async () => {
      melee();
      const a = monster(A, 27);
      await controller().setFight(true);
      await fight(3000);
      monster(B, 22);
      host.sent.length = 0;
      a.y = 33; // 13 m
      await fight(1500);
      a.y = 27;
      await fight(4000);
      expect(swings(B), api.routine.history().join('\n')).toEqual([]);
      expect(swings(A).length).toBeGreaterThan(0);
    });

    it('a higher-priority monster that appears mid-fight does not take the target (upstream\'s last-target mark alone loses to priority)', async () => {
      melee();
      const start = api.routine.start.bind(api.routine);
      api.routine.start = ((p: Parameters<typeof start>[0], ...rest: unknown[]) => {
        p.vtank?.monsters.push({ name: 'Drudge Warrior', priority: 4, on: ['A', 'S'], damage: 8, exVuln: 98, weapon: null, offhand: null, petDamage: 0 } as never);
        return (start as (...a: unknown[]) => ReturnType<typeof start>)(p, ...rest);
      }) as typeof api.routine.start;
      monster(A, 27);
      await controller().setFight(true);
      await fight(3000);
      expect(swings(A).length, api.routine.history().join('\n')).toBeGreaterThan(0);
      monster(B, 22, 'Drudge Warrior');
      host.sent.length = 0;
      await fight(6000);
      expect(swings(B), api.routine.history().join('\n')).toEqual([]);
      expect(swings(A).length).toBeGreaterThan(0);
      kill(A);
      host.sent.length = 0;
      await fight(4000);
      expect(swings(B).length, api.routine.history().join('\n')).toBeGreaterThan(0);
    });

    it('a line of fire shut for one decision (0.6 s) while a nearer monster appears keeps the target', async () => {
      melee();
      monster(A, 27);
      await controller().setFight(true);
      await fight(3000);
      monster(B, 22);
      host.sent.length = 0;
      lof.set(A, { dist: 7, blockedAt: 3 });
      await fight(600);
      lof.delete(A);
      await fight(4000);
      expect(swings(B), api.routine.history().join('\n')).toEqual([]);
      expect(swings(A).length).toBeGreaterThan(0);
    });

    it('while the target is out of the pool, a monster hitting you is fought at once (no hold), and the commitment moves to it', async () => {
      melee();
      const a = monster(A, 27);
      await controller().setFight(true);
      await fight(3000);
      monster(B, 22, 'Olthoi Grub');
      host.sent.length = 0;
      a.y = 33; // out of Monster Range
      api.pushChat('Olthoi Grub hits you for 3 points of bludgeoning damage!', 0x15);
      await fight(1500); // well inside STICKY_GRACE_MS
      expect(swings(B).length, api.routine.history().join('\n')).toBeGreaterThan(0);
      // The commitment is B's now: A back in reach does not take it back.
      a.y = 27;
      host.sent.length = 0;
      await fight(4000);
      expect(swings(A)).toEqual([]);
      expect(swings(B).length).toBeGreaterThan(0);
    });

    it('with none hitting you, the out-of-pool target is waited for, and the wait is said once', async () => {
      melee();
      const a = monster(A, 27);
      await controller().setFight(true);
      await fight(3000);
      monster(B, 22);
      host.sent.length = 0;
      a.y = 33;
      await fight(2500);
      expect(swings(B)).toEqual([]);
      a.y = 27;
      await fight(500);
      const holds = api.routine.history().filter((l) => /holding on Drudge Skulker/.test(l));
      expect(holds.length, api.routine.history().join('\n')).toBe(1);
    });

    it('a target the macro rules out (chase-blocked) is let go at once, not held for the grace', async () => {
      melee();
      monster(A, 27);
      const times: Record<number, number[]> = { [A]: [], [B]: [] };
      const attack = host.attack;
      host.attack = (guid, p, h) => { times[guid]?.push(host.t); attack(guid, p, h); };
      await controller().setFight(true);
      await fight(3000);
      monster(B, 22);
      expect(times[A].length).toBeGreaterThan(0);
      // The attack step on A waits for its next slice; the next decision comes when it ends.
      const vt = (api.routine as unknown as { vt: { chaseBlocked: Map<number, number> } }).vt;
      vt.chaseBlocked.set(A, host.t + 60_000);
      await fight(14_000);
      expect(times[B].length, api.routine.history().join('\n')).toBeGreaterThan(0);
      // Ruled out, not out of reach for a moment: no hold on it at all.
      expect(api.routine.history().filter((l) => /holding on/.test(l)), api.routine.history().join('\n')).toEqual([]);
    });

    it('a target that flaps in and out of reach cannot hold the macro for ever (cumulative cap)', async () => {
      melee();
      const a = monster(A, 27);
      await controller().setFight(true);
      await fight(3000);
      monster(B, 22);
      host.sent.length = 0;
      let bAt: number | null = null;
      const start = host.t;
      // 1.5 s out of range, 1.5 s back, over and over: each stint is inside the grace.
      for (let i = 0; i < 20 && bAt === null; i++) {
        a.y = 33;
        await fight(1500);
        a.y = 27;
        await fight(1500);
        if (swings(B).length) bAt = host.t;
      }
      expect(bAt, api.routine.history().join('\n')).not.toBeNull();
      // Not before the time out of the pool had added up to the cap.
      expect(bAt! - start).toBeGreaterThanOrEqual(STICKY_HOLD_CAP_MS);
    });

    it('a target never touched (health unchanged, no blow) for 20 s is let go and blacklisted, and the nearer monster is fought', async () => {
      melee();
      monster(A, 27);
      await controller().setFight(true);
      await fight(3000);
      monster(B, 22);
      host.sent.length = 0;
      await fight(STICKY_NO_PROGRESS_MS - 8000);
      expect(swings(B), 'before the 20 s').toEqual([]);
      await fight(15_000);
      expect(swings(B).length, api.routine.history().join('\n')).toBeGreaterThan(0);
      expect(api.routine.history().some((l) => /Drudge Skulker blacklisted for 120 s: its health did not change and no blow landed in 20 s/.test(l)), api.routine.history().join('\n')).toBe(true);
      const tracker = (api.routine as unknown as { vt: { targets: TargetTracker } }).vt.targets;
      expect(tracker.excluded(A)).toBe(true);
    });

    it('a target whose health moves, or that blows land on, is kept well past 20 s', async () => {
      melee();
      monster(A, 27);
      let h = 0.9;
      (host as unknown as { targetHealth: () => number | undefined }).targetHealth = () => (host.target ? h : undefined);
      await controller().setFight(true);
      await fight(3000);
      monster(B, 22);
      host.sent.length = 0;
      for (let i = 0; i < 8; i++) { h -= 0.05; await fight(5000); }
      expect(swings(B), api.routine.history().join('\n')).toEqual([]);
      // Blows alone (health still): 30 s more.
      for (let i = 0; i < 6; i++) { api.pushChat('You hit Drudge Skulker for 5 points of slashing damage!', 0x14); await fight(5000); }
      expect(swings(B), api.routine.history().join('\n')).toEqual([]);
      expect(swings(A).length).toBeGreaterThan(0);
    });

    it('a 30 s hand walk after a fight that was making progress does not blacklist the target, and it is swung at again', async () => {
      melee();
      monster(A, 27);
      let h = 0.9;
      (host as unknown as { targetHealth: () => number | undefined }).targetHealth = () => (host.target ? h : undefined);
      await controller().setFight(true);
      for (let i = 0; i < 4; i++) { h -= 0.05; await fight(1000); }
      expect(swings(A).length, api.routine.history().join('\n')).toBeGreaterThan(0);
      // The player takes over for 30 s (a walk by hand); nothing is fought, the health stays where it was.
      api.routine.forgetMacroAttack(); // a hand walk cancels the server's attack, as the stop that cancelled it does
      let walkDone!: () => void;
      api.routine.handOver('walk', new Promise<void>((ok) => { walkDone = ok; }));
      await fight(30_000);
      walkDone();
      await fight(HAND_GRACE_MS + 500);
      host.sent.length = 0;
      for (let i = 0; i < 6; i++) { h -= 0.02; await fight(1000); }
      expect(api.routine.history().filter((l) => /blacklisted/.test(l)), api.routine.history().join('\n')).toEqual([]);
      expect(swings(A).length, api.routine.history().join('\n')).toBeGreaterThan(0);
    });

    it('a long step that is no attack (a 30 s heal) does not blacklist the target either', async () => {
      melee();
      const KIT = 0x50000a30;
      host.inv = [...host.inv, { guid: KIT, name: 'Healing Kit', where: 'main pack', stack: 3 }] as never;
      host.appraisalDatas.set(KIT, {
        int: { [PropertyInt.BoosterEnum]: 2, [PropertyInt.BoostValue]: 100, [PropertyInt.ItemUseable]: 2228232, [PropertyInt.Structure]: 50 },
        float: { [PropertyFloat.HealkitMod]: 1.6 }, string: {}, bool: {}, did: {}, spells: [],
      });
      host.appraised.push(KIT);
      (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons'), { ...skill(SkillId.Healing, 'Healing'), base: 400, buffed: 400 }];
      monster(A, 27);
      let h = 0.9;
      (host as unknown as { targetHealth: () => number | undefined }).targetHealth = () => (host.target ? h : undefined);
      api.routine.targetFilter = engage();
      api.routine.start(buildAutoProfile({ items: [], consumables: ['Healing Kit'], unexamined: [] }));
      for (let i = 0; i < 4; i++) { h -= 0.05; await fight(1000); }
      expect(swings(A).length, api.routine.history().join('\n')).toBeGreaterThan(0);
      // The kit takes 30 s to use; health is back up when it is done.
      let kitDone!: () => void;
      api.useCarried = async () => { await new Promise<void>((ok) => { kitDone = ok; }); host.me.health = { current: 50, max: 50 }; return { ok: true, message: 'used' }; };
      host.me.health = { current: 37, max: 50 };
      await fight(3000);
      if (!kitDone) throw new Error(api.routine.history().join('\n'));
      await fight(27_000);
      kitDone();
      await fight(500);
      expect(api.routine.history().some((l) => /recharge:/.test(l)), api.routine.history().join('\n')).toBe(true);
      host.sent.length = 0;
      for (let i = 0; i < 6; i++) { h -= 0.02; await fight(1000); }
      expect(api.routine.history().filter((l) => /blacklisted/.test(l)), api.routine.history().join('\n')).toEqual([]);
      expect(swings(A).length, api.routine.history().join('\n')).toBeGreaterThan(0);
    });

    it('a hand pick on a monster out of range waits for it to come in, then takes the commitment', async () => {
      melee();
      monster(A, 27);
      const b = monster(B, 33); // 13 m: outside the engage range
      await controller().setFight(true);
      await fight(3000);
      expect(swings(A).length).toBeGreaterThan(0);
      host.target = B;
      api.routine.handOver('attack');
      await fight(HAND_GRACE_MS + 2000);
      b.y = 24; // into range, inside the pick's 10 s
      host.sent.length = 0;
      await fight(7000);
      expect(swings(B).length, api.routine.history().join('\n')).toBeGreaterThan(0);
      host.sent.length = 0;
      await fight(4000);
      expect(swings(A), 'A is not fought again while B lives').toEqual([]);
    });

    it('a hand cast on yourself (a buff) is not a pick: the counter does not move, and A stays the target', async () => {
      melee();
      monster(A, 27);
      await controller().setFight(true);
      await fight(3000);
      monster(B, 22);
      const vt = (api.routine as unknown as { vt: { pickedSeq: () => number } }).vt;
      const before = vt.pickedSeq();
      host.target = host.me.guid;
      api.routine.handOver('cast');
      expect(vt.pickedSeq()).toBe(before);
      host.sent.length = 0;
      await fight(HAND_GRACE_MS + 6000);
      expect(swings(B)).toEqual([]);
      expect(swings(A).length).toBeGreaterThan(0);
      // A monster is a pick, and counts.
      host.target = B;
      api.routine.handOver('cast');
      expect(vt.pickedSeq()).toBe(before + 1);
    });

    it('a monster the player attacks by hand takes the commitment (their own pick wins)', async () => {
      melee();
      monster(A, 27);
      await controller().setFight(true);
      await fight(3000);
      monster(B, 22);
      host.sent.length = 0;
      host.target = B;
      api.routine.handOver('attack');
      await fight(HAND_GRACE_MS + 8000);
      expect(swings(B).length, api.routine.history().join('\n')).toBeGreaterThan(0);
      host.sent.length = 0;
      await fight(5000);
      expect(swings(A), 'A is fought again only after B is dead').toEqual([]);
    });

    it('the grace is 5 s (owner ruling 2026-12-04): a 4 s absence keeps the target, and the cap leaves room for a second blink', async () => {
      expect(STICKY_GRACE_MS).toBe(5000);
      expect(STICKY_HOLD_CAP_MS).toBeGreaterThan(STICKY_GRACE_MS * 2);
      melee();
      const a = monster(A, 27);
      await controller().setFight(true);
      await fight(3000);
      monster(B, 22);
      host.sent.length = 0;
      a.y = 33;
      await fight(4000);
      expect(swings(B), api.routine.history().join('\n')).toEqual([]);
      a.y = 27;
      await fight(4000);
      expect(swings(B), api.routine.history().join('\n')).toEqual([]);
      expect(swings(A).length).toBeGreaterThan(0);
    });

    it('a line that stays shut past the grace lets the target go, and the nearer monster is fought', async () => {
      melee();
      monster(A, 27);
      await controller().setFight(true);
      await fight(3000);
      monster(B, 22);
      host.sent.length = 0;
      lof.set(A, { dist: 7, blockedAt: 3 });
      await fight(STICKY_GRACE_MS + 3000);
      expect(swings(B).length, api.routine.history().join('\n')).toBeGreaterThan(0);
    });
  });
});
