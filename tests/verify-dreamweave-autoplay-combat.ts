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
import { autoAttackPower, type PowerItem } from '../packages/renderer/src/agent/macro/attackPower.ts';
import { getMaxMissileRange } from '../packages/shared/src/combat/MissileRange.ts';
import { createEngageFilter, currentEngageRangeM } from '../packages/renderer/src/dreamweave/autoplay/engage.ts';
import { buildAutoProfile } from '../packages/renderer/src/dreamweave/autoplay/profile.ts';
import { AutoPlayController } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { STICKY_GRACE_MS, StickyTarget, stickyTargetEnabled } from '../packages/renderer/src/dreamweave/autoplay/stickyTarget.ts';
import type { TargetTracker } from '../packages/renderer/src/agent/macro/targetTracker.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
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
    startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside' as const, engage: engage(), say: () => {},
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

  describe('B: one target until it is dead or cannot be hit', () => {
    const A = 0x80001101, B = 0x80001102;

    it('a nearer monster that appears mid-fight does not take the target; it is fought after the first dies', async () => {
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
