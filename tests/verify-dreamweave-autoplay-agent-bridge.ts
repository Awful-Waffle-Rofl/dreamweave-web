/**
 * Strict playtest step 5: the Auto Fight bridge for the agent TEST build (dreamweave/autoplay/agentAutoplay.ts, controller.ts `setRun`'s quest-target
 * rule, automationEntry.ts `guardAgentAutoplay`, the ac_autoplay tool and the AgentPort answers over it).
 *
 *  - the quest-target rule is the AND of the engage filter and the quest list, on the real engine; every stop clears it (a restart that switches modules keeps it);
 *  - the page's `autoplay` reaches the controller through `setRun` (the HUD master button's call), names the stop reason and counts the fought quest
 *    targets that died;
 *  - the method does not exist unless the agent test build allows it (a player build, upstream edition);
 *  - the tool's `data` and the port's answers (autoplay, loot's taken guids).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { READ_METHODS } from '../packages/renderer/src/agent/claudeControl.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { createEngageFilter } from '../packages/renderer/src/dreamweave/autoplay/engage.ts';
import { AutoPlayController, type AutoPlayDeps } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { agentAutoplayMarker, DEATH_POLL_MS, makeAgentAutoplay, questTargetMatch, ZONE_RESUBSCRIBE_WAIT_MS, ZONE_WAIT_MS, type AgentAutoplayDeps } from '../packages/renderer/src/dreamweave/autoplay/agentAutoplay.ts';
import { outdoorPatrolPlan } from '../packages/renderer/src/dreamweave/autoplay/patrolRing.ts';
import { guardAgentAutoplay, guardRynthLink } from '../packages/renderer/src/dreamweave/automationEntry.ts';
import { agentTestApiAllowed, automationAllowed, autoPlayAllowed, resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.ts';
import { autoplayOutput, result, TOOL_BY_NAME, TOOL_CALLER, type ToolCaller } from '../tools/ac-agent/tools.ts';
import { autoplayAnswer, lootAnswer, makeAgentPort } from '../tools/playtest/session.ts';
import { FakeHost, HOLTBURG, run } from './_harness/agentFake.ts';

const SWORD = 0x50000301;
const HEAVY = 44;
const GOLEM = 0x80001101;
const WASP = 0x80001102;
const WCID_GOLEM = 12698;
const WCID_WASP = 12704;
const skill = (id: number, name: string) => ({ id, name, training: 'trained' as const, base: 200, buffed: 200 });
const SPELL_TABLE = {
  spells: new Map([
    [27, { name: 'Flame Bolt I', desc: '', category: 120, school: 1, bitfield: 0, power: 1, baseMana: 10 }],
    [6, { name: 'Heal Self I', desc: '', category: 900, school: 2, bitfield: 0x8 | 0x4, power: 1, baseMana: 10 }],
  ]),
};
const OX = ((HOLTBURG >>> 24) & 0xff) * 192;
const OY = ((HOLTBURG >>> 16) & 0xff) * 192;
const NAMES = new Map<number, { name: string; wcid: number }>([[GOLEM, { name: 'Sparring Golem', wcid: WCID_GOLEM }], [WASP, { name: 'Carpenter Wasp', wcid: WCID_WASP }]]);
const describeGuid = (g: number) => NAMES.get(g >>> 0) ?? null;

describe('questTargetMatch', () => {
  it('a number or numeric string is a weenie class id, any other string a creature name (any case); unknown guids never match; an empty list is null', () => {
    expect(questTargetMatch([], describeGuid)).toBeNull();
    expect(questTargetMatch(['', '  '], describeGuid)).toBeNull();
    const byName = questTargetMatch(['sparring GOLEM'], describeGuid)!;
    expect(byName(GOLEM)).toBe(true);
    expect(byName(WASP)).toBe(false);
    expect(byName(0x80009999)).toBe(false);
    const byWcid = questTargetMatch([12704], describeGuid)!;
    expect(byWcid(WASP)).toBe(true);
    expect(byWcid(GOLEM)).toBe(false);
    expect(questTargetMatch(['12698'], describeGuid)!(GOLEM)).toBe(true);
    expect(questTargetMatch(['Nobody', 12698], describeGuid)!(GOLEM)).toBe(true);
  });
});

describe('the quest-target rule and the page autoplay, on the real engine', () => {
  let host: FakeHost;
  let api: AgentApi;
  let said: string[];
  let zone: 'unknown' | 'outside' | 'inside';
  let lof: Map<number, { dist: number; blockedAt: number | null } | null>;
  let anchor: { x: number; y: number };
  let weapon: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    said = [];
    zone = 'outside';
    lof = new Map();
    weapon = true;
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => SPELL_TABLE;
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
  const input = (): LoadoutInput => (weapon
    ? { items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() }
    : { items: [], skills: api.skillList() });
  const engage = () => createEngageFilter({ lineOfFire: (g) => host.lineOfFire!(g), petOwner: () => 0, now: () => host.now(), rangeM: () => 10 });
  const controller = (over: Partial<AutoPlayDeps> = {}) => new AutoPlayController({
    engageRangeM: () => 8, startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => zone, engage: engage(),
    say: (l) => { said.push(l); }, patrolPlan: async () => outdoorPatrolPlan(anchor), ...over,
  });
  const monster = (guid: number, north: number) => host.add({ guid, name: NAMES.get(guid)?.name ?? 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 96, y: 96 + north });
  const attacked = (g: number) => host.sent.some((x) => x.startsWith(`attack ${g.toString(16)} `));
  const probe = (g: number, dist = 4) => api.routine.targetFilter!({ guid: g, dist, bearing: 0 });
  const bridge = (c: AutoPlayController, over: Partial<AgentAutoplayDeps> = {}) => makeAgentAutoplay({
    controller: () => c, threadState: () => zone, events: api, describe: describeGuid, every: () => () => undefined, ...over,
  });

  describe('AutoPlayController.setRun with a quest-target rule', () => {
    it('the engine\'s filter is the AND of the engage rule and the rule: the monster the rule names is fought, the other is left alone, and why says so', async () => {
      monster(GOLEM, 5);
      monster(WASP, 6);
      const c = controller();
      await c.setRun(true, false, (g) => g === GOLEM);
      expect(c.state.fight).toBe(true);
      expect(c.hasQuestTarget).toBe(true);
      expect(probe(GOLEM)).toBe(true);
      expect(probe(WASP)).toBe(false);
      expect(api.routine.targetWhy!(WASP)).toBe('not the quest target');
      expect(api.routine.targetWhy!(GOLEM)).toBeNull();
      // The engage rule still decides: a named target out of reach, or with no line of fire, is refused.
      expect(probe(GOLEM, 30)).toBe(false);
      // (a creature the filter has not looked at yet: it caches a creature's line for a moment)
      const BLOCKED = 0x80001103;
      NAMES.set(BLOCKED, { name: 'Sparring Golem', wcid: WCID_GOLEM });
      lof.set(BLOCKED, { dist: 4, blockedAt: 2 });
      expect(probe(BLOCKED)).toBe(false);
      expect(api.routine.targetWhy!(BLOCKED)).toMatch(/no line of fire/);
      NAMES.delete(BLOCKED);
      // The real macro, not only the filter: it attacks the golem and never the wasp (the wasp is nearer, so the filter is what keeps it off).
      host.add({ guid: WASP, name: 'Carpenter Wasp', itemType: 0x10, objectDescFlags: 0x10, x: 96, y: 98 });
      await step(5000);
      expect(attacked(GOLEM), host.sent.join(',')).toBe(true);
      expect(attacked(WASP)).toBe(false);
      c.stop('player');
    });

    it('a stop removes the rule: the filter is gone with the run, and the next run (the HUD\'s own call, no rule) fights what the engage rule allows', async () => {
      monster(GOLEM, 5);
      monster(WASP, 6);
      const c = controller();
      await c.setRun(true, false, (g) => g === GOLEM);
      expect(probe(WASP)).toBe(false);
      await c.setRun(false, false);
      expect(c.hasQuestTarget).toBe(false);
      expect(api.routine.targetFilter).toBeNull();
      expect(c.lastStopReason).toBe('player');
      await c.setRun(true, false);
      expect(c.hasQuestTarget).toBe(false);
      expect(probe(WASP)).toBe(true);
      expect(probe(GOLEM)).toBe(true);
      c.stop('player');
    });

    it('every stop reason clears it, also when nothing was running, after a refused start, and when the run stopped itself', async () => {
      const c = controller();
      // Nothing running: a stop is a no-op for the run, not for the rule (a refused start leaves one behind).
      zone = 'inside';
      await c.setRun(true, false, () => true);
      expect(c.state.fight).toBe(false);
      // The controller owns the invariant: a refused start leaves no rule behind, whoever asked.
      expect(c.hasQuestTarget).toBe(false);
      c.stop('player');
      expect(c.hasQuestTarget).toBe(false);
      // The run stops itself: the character dies.
      zone = 'outside';
      await c.setRun(true, false, () => true);
      expect(c.hasQuestTarget).toBe(true);
      api.routine.stop('died', 'died');
      expect(c.state.fight).toBe(false);
      expect(c.lastStopReason).toBe('died');
      expect(c.hasQuestTarget).toBe(false);
      expect(api.routine.targetFilter).toBeNull();
    });

    it('switching modules (Nav only to Attack, Fight to Patrol) stops the old run and starts the new one with the rule still set', async () => {
      monster(GOLEM, 5);
      monster(WASP, 6);
      const c = controller();
      await c.setRun(false, true, (g) => g === GOLEM);
      expect(c.state).toEqual({ fight: false, patrol: true });
      expect(c.hasQuestTarget).toBe(true);
      await c.setRun(true, false, (g) => g === GOLEM);
      expect(c.state.fight).toBe(true);
      expect(c.hasQuestTarget).toBe(true);
      expect(probe(WASP)).toBe(false);
      await c.setRun(true, true, (g) => g === GOLEM);
      expect(c.state).toEqual({ fight: true, patrol: true });
      expect(probe(WASP)).toBe(false);
      expect(probe(GOLEM)).toBe(true);
      await c.setRun(false, true, (g) => g === GOLEM);
      expect(c.state).toEqual({ fight: false, patrol: true });
      expect(c.hasQuestTarget).toBe(true);
      expect(probe(WASP)).toBe(false);
      // Nav only straight to Attack plus Nav (the old run is stopped inside setRun, which clears the rule it must then set again).
      await c.setRun(true, true, (g) => g === GOLEM);
      expect(c.state).toEqual({ fight: true, patrol: true });
      expect(c.hasQuestTarget).toBe(true);
      expect(probe(WASP)).toBe(false);
      c.stop('player');
      expect(c.hasQuestTarget).toBe(false);
    });

    // The strict fight asks the page which creatures Auto Fight's own engage rule would fight (tools/playtest/executor.ts runFight), before aiming it at one.
    it('engageVerdicts: the engage rule alone, by guid: null engages, else the routine\'s own reason; not in view says so; nothing while no run is going', async () => {
      monster(GOLEM, 5);
      monster(WASP, 6);
      const c = controller();
      expect(api.engageVerdicts([GOLEM])).toBeNull();
      // A read method: answered while the player has control, as the other reads are.
      expect(READ_METHODS.has('engageVerdicts')).toBe(true);
      await c.setRun(true, false, (g) => g === GOLEM);
      lof.set(WASP, { dist: 4, blockedAt: 1 });
      const GONE = 0x80009999;
      const v = api.engageVerdicts([GOLEM, WASP, GONE])!;
      expect(v[String(GOLEM)]).toBeNull();
      expect(v[String(WASP)]).toMatch(/^no line of fire \(blocked 1 m along it\)/);
      expect(v[String(GONE)]).toBe('not in view');
      // The very reason the routine logs ("not engaging ...: <why>") for it.
      expect(api.routine.targetWhy!(WASP)).toBe(v[String(WASP)]);
      // The quest-target rule is no part of it: the wasp is not the quest target, and with an open line it engages.
      lof.delete(WASP);
      await step(400);
      expect(api.engageVerdicts([WASP])![String(WASP)]).toBeNull();
      expect(probe(WASP)).toBe(false);
      c.stop('player');
      expect(api.engageVerdicts([GOLEM])).toBeNull();
    });

    // The strict fight reads the melee approach as a value (tools/playtest/executor.ts runFight): out of reach and getting nowhere is a body held off its target.
    it('approachState: the committed target\'s approach as a value while the macro runs a melee approach that gets nowhere; nothing with no run, and nothing once the readings go stale', async () => {
      monster(GOLEM, 5);
      expect(api.approachState()).toBeNull();
      expect(READ_METHODS.has('approachState')).toBe(true);
      const c = controller();
      await c.setRun(true, false, (g) => g === GOLEM);
      // A swing the fake never finishes holds the macro's next order (host.pending): finish each one.
      const fightStep = async (ms: number) => { for (let t = 0; t < ms; t += 100) { if (host.pending) { host.pending = false; api.pushAttackDone(); } await step(100); } };
      await fightStep(5000);
      const s = api.approachState();
      expect(s, JSON.stringify(host.sent)).not.toBeNull();
      expect(s).toMatchObject({ guid: GOLEM, inReach: false });
      expect(s!.dist).toBeGreaterThan(1.58);
      expect(s!.stuckMs).toBeGreaterThanOrEqual(0);
      expect(s!.stuckMs).toBeLessThanOrEqual(6000);
      // It grows with the time nothing improves, so the executor can ask "for how long".
      await fightStep(2000);
      c.stop('player');
      await step(4000);
      expect(api.approachState()).toBeNull();
    });

    // The strict fight re-aims a held run at the creatures holding it off its target by calling the page's autoplay again with another questTarget (tools/playtest/executor.ts runFight).
    it('re-aim: a second setRun with another rule while fighting does not restart the run, flips the filter at once, makes the macro let go of the target it is attacking (keepTarget) and attack the other', async () => {
      monster(GOLEM, 5);
      monster(WASP, 3); // the nearer one: only the rule keeps the macro off it
      const c = controller();
      // A swing the fake never finishes holds the macro's next order (host.pending): finish each one.
      const fightStep = async (ms: number) => { for (let t = 0; t < ms; t += 100) { if (host.pending) { host.pending = false; api.pushAttackDone(); } await step(100); } };
      const keep = (g: number, dist: number) => (api.routine as unknown as { vt: { keepTarget: ((o: { guid: number; dist: number; bearing: number }) => boolean) | null } }).vt.keepTarget!({ guid: g, dist, bearing: 0 });
      await c.setRun(true, false, (g) => g === GOLEM);
      const filter = api.routine.targetFilter;
      await fightStep(3000);
      expect(attacked(GOLEM), host.sent.join(',')).toBe(true);
      expect(attacked(WASP)).toBe(false);
      expect(keep(GOLEM, 5)).toBe(true);
      const starts = host.sent.length;
      await c.setRun(true, false, (g) => g === WASP);
      // Not restarted: the same run, the same installed filter object, no stop in between.
      expect(c.state).toEqual({ fight: true, patrol: false });
      expect(api.routine.targetFilter).toBe(filter);
      expect(c.lastStopReason).toBeNull();
      // The filter reads the new rule at once, and the macro's keep-the-target test with it.
      expect(probe(GOLEM)).toBe(false);
      expect(probe(WASP, 3)).toBe(true);
      expect(keep(GOLEM, 5)).toBe(false);
      expect(keep(WASP, 3)).toBe(true);
      // The real macro: the attack on the golem is broken off ("no longer a target") and the wasp is attacked; a few seconds pass between the two, which a blocker's own clock allows for.
      await fightStep(16_000);
      expect(attacked(WASP), JSON.stringify(host.sent)).toBe(true);
      expect(api.routine.history().join('\n')).toMatch(/no longer a target/);
      c.stop('player');
    });

    it('the HUD\'s call (no rule argument) leaves a rule alone while the run goes', async () => {
      const c = controller();
      await c.setRun(true, false, (g) => g === GOLEM);
      await c.setRun(true, false);
      expect(probe(WASP)).toBe(false);
      c.stop('player');
    });
  });

  describe('the page autoplay', () => {
    it('on: the run goes through setRun with the rule; targetDied counts the quest targets that died; off answers the stop reason and the count', async () => {
      monster(GOLEM, 5);
      monster(WASP, 6);
      const c = controller();
      const setRun = vi.spyOn(c, 'setRun');
      const autoplay = bridge(c);
      const on = await autoplay({ attack: true, nav: false, questTarget: ['Sparring Golem'] });
      expect(on).toMatchObject({ ok: true, targetDied: 0 });
      expect(setRun).toHaveBeenCalledWith(true, false, expect.any(Function));
      expect(c.state).toEqual({ fight: true, patrol: false });
      await step(3000);
      expect(attacked(GOLEM)).toBe(true);
      expect(attacked(WASP)).toBe(false);
      // The wasp dying is not a quest target's death (it was never allowed); the golem's is.
      api.push('target-died', 'Carpenter Wasp died', WASP);
      api.push('target-died', 'Sparring Golem died', GOLEM);
      const off = await autoplay({ attack: false, nav: false });
      expect(off).toMatchObject({ ok: true, stopReason: 'player', targetDied: 1 });
      expect(off.blows, 'no blow line yet').toBe(0);
      expect(setRun).toHaveBeenLastCalledWith(false, false);
      expect(c.hasQuestTarget).toBe(false);
      expect(api.routine.targetFilter).toBeNull();
      // Off again: the same answer, nothing restarted.
      expect(await autoplay({ attack: false, nav: false })).toMatchObject({ ok: true, targetDied: 1 });
    });

    it('blows: the blow lines you land count (the playtest runner reads them as fight progress); a monster\'s own hit on you and other chat do not', async () => {
      monster(GOLEM, 5);
      const c = controller();
      const autoplay = bridge(c);
      await autoplay({ attack: true, nav: false, questTarget: ['Sparring Golem'] });
      await step(1000);
      api.push('chat', '(system) You hit Sparring Golem for 12 points of slashing damage!');
      api.push('chat', 'Sparring Golem hits you for 3 points of slashing damage!');
      api.push('chat', 'You evaded Sparring Golem!');
      api.push('chat', 'You scorch Sparring Golem for 40 points with Flame Bolt VI.');
      api.push('chat', 'You heal yourself for 30 Health points.');
      api.push('chat', 'You restore yourself for 12 points of stamina.');
      api.push('chat', 'You hit Carpenter Wasp for 9 points of slashing damage!'); // a creature this run did not go for
      expect((await autoplay({ attack: true, nav: false, questTarget: ['Sparring Golem'] })).blows).toBe(2);
      expect((await autoplay({ attack: false, nav: false })).blows).toBe(2);
    });

    it('a death counts only for a creature the run went for: one the filter evaluated but nobody attacked does not', async () => {
      const c = controller();
      const autoplay = bridge(c);
      await autoplay({ attack: true, nav: false, questTarget: ['Sparring Golem'] });
      // The filter looks at every monster in reach; it passes this one, and no attack or cast is ever sent at it (a golem another session killed).
      expect(probe(GOLEM)).toBe(true);
      expect(host.sent.some((x) => x.startsWith('attack '))).toBe(false);
      api.push('target-died', 'Sparring Golem died', GOLEM);
      expect(await autoplay({ attack: false, nav: false })).toMatchObject({ ok: true, targetDied: 0 });
      // The same creature, now fought by the run: its death counts.
      monster(GOLEM, 5);
      await autoplay({ attack: true, nav: false, questTarget: ['Sparring Golem'] });
      await step(3000);
      expect(attacked(GOLEM)).toBe(true);
      api.push('target-died', 'Sparring Golem died', GOLEM);
      expect(await autoplay({ attack: false, nav: false })).toMatchObject({ targetDied: 1 });
      // A creature fought by an EARLIER run (before this run started from off) is not this run's either.
      await autoplay({ attack: true, nav: false, questTarget: ['Sparring Golem'] });
      expect(probe(GOLEM)).toBe(true);
      api.push('target-died', 'Sparring Golem died', GOLEM);
      expect(await autoplay({ attack: false, nav: false })).toMatchObject({ targetDied: 0 });
    });

    it('a creature the run attacks counts even when no event lands between the start and the attack (the fight clock, not the event seq)', async () => {
      monster(GOLEM, 5);
      const c = controller();
      const autoplay = bridge(c);
      await step(1000); // the first tick's own events (the world screen) land before the run starts
      const seq0 = api.currentSeq();
      await autoplay({ attack: true, nav: false, questTarget: ['Sparring Golem'] });
      await step(3000);
      expect(attacked(GOLEM)).toBe(true);
      // Nothing in the event ring moved between the start and the attack: only the death below is new.
      expect(api.eventsSince(seq0).filter((e) => e.type !== 'target-died')).toEqual([]);
      api.push('target-died', 'Sparring Golem died', GOLEM);
      expect(await autoplay({ attack: false, nav: false })).toMatchObject({ ok: true, targetDied: 1 });
      // The same golem fought by that run is an earlier run's creature in the next one.
      await autoplay({ attack: true, nav: false, questTarget: ['Sparring Golem'] });
      api.push('target-died', 'Sparring Golem died', GOLEM);
      expect(await autoplay({ attack: false, nav: false })).toMatchObject({ targetDied: 0 });
    });

    it('a start while a run goes keeps the count; a fresh start resets it', async () => {
      monster(GOLEM, 5);
      const c = controller();
      const autoplay = bridge(c);
      await autoplay({ attack: true, nav: false, questTarget: [WCID_GOLEM] });
      await step(3000);
      api.push('target-died', 'Sparring Golem died', GOLEM);
      // Escalating to Attack plus Nav while running (the executor's 20 s rule): the count survives.
      const again = await autoplay({ attack: true, nav: true, questTarget: [WCID_GOLEM] });
      expect(again).toMatchObject({ ok: true, targetDied: 1 });
      expect(c.state).toEqual({ fight: true, patrol: true });
      expect(await autoplay({ attack: false, nav: false })).toMatchObject({ targetDied: 1 });
      expect(await autoplay({ attack: true, nav: false, questTarget: [WCID_GOLEM] })).toMatchObject({ ok: true, targetDied: 0 });
      await autoplay({ attack: false, nav: false });
    });

    it('the count is read while the run goes (the poll), not only when called, so a long fight cannot outrun the 400-event ring', async () => {
      monster(GOLEM, 5);
      let poll: (() => void) | null = null;
      const stops: number[] = [];
      const c = controller();
      const autoplay = bridge(c, { every: (fn, ms) => { expect(ms).toBe(DEATH_POLL_MS); poll = fn; return () => { stops.push(1); poll = null; }; } });
      await autoplay({ attack: true, nav: false, questTarget: ['Sparring Golem'] });
      await step(3000);
      expect(poll).not.toBeNull();
      api.push('target-died', 'Sparring Golem died', GOLEM);
      poll!();
      for (let i = 0; i < 450; i++) api.push('chat', `noise ${i}`);
      expect(api.eventsSince(0).some((e) => e.type === 'target-died')).toBe(false);
      expect(await autoplay({ attack: false, nav: false })).toMatchObject({ targetDied: 1 });
      expect(stops.length).toBeGreaterThan(0);
    });

    it('a run that stops by itself says why: died, and no-weapon (a refused start) with ok false', async () => {
      monster(GOLEM, 5);
      const c = controller();
      const autoplay = bridge(c);
      await autoplay({ attack: true, nav: false, questTarget: ['Sparring Golem'] });
      await step(2000);
      api.push('target-died', 'Sparring Golem died', GOLEM);
      api.routine.stop('died', 'died');
      const off = await autoplay({ attack: false, nav: false });
      expect(off).toMatchObject({ ok: true, stopReason: 'died', targetDied: 1 });
      // No weapon: the controller stops with no-weapon, the answer is ok false with that reason, and the rule is gone.
      weapon = false;
      host.inv = [];
      const none = await autoplay({ attack: true, nav: false, questTarget: ['Sparring Golem'] });
      expect(none).toMatchObject({ ok: false, stopReason: 'no-weapon', targetDied: 0 });
      expect(none.message).toContain('no-weapon');
      expect(c.state).toEqual({ fight: false, patrol: false });
      expect(c.hasQuestTarget).toBe(false);
    });

    it('right after a portal the zone is unknown until the feed answers: the start waits for it and succeeds instead of refusing', async () => {
      const c = controller();
      const autoplay = bridge(c);
      zone = 'unknown';
      setTimeout(() => { zone = 'outside'; }, 300);
      const started = autoplay({ attack: true, nav: false });
      await vi.advanceTimersByTimeAsync(400);
      const r = await started;
      expect(r.ok).toBe(true);
      expect(c.state.fight).toBe(true);
    });

    it('a zone that stays unknown through the wait: the Subscribe is sent again once, then the start is refused with the zone reason; an answer after the re-send is taken', async () => {
      const c = controller();
      let resent = 0;
      const autoplay = bridge(c, { resubscribe: () => { resent++; return true; } });
      zone = 'unknown';
      const refused = autoplay({ attack: true, nav: false });
      await vi.advanceTimersByTimeAsync(ZONE_WAIT_MS + ZONE_RESUBSCRIBE_WAIT_MS + 300);
      expect((await refused).message).toContain('zone');
      expect(resent).toBe(1);
      const late = autoplay({ attack: true, nav: false });
      await vi.advanceTimersByTimeAsync(ZONE_WAIT_MS + 100);
      setTimeout(() => { zone = 'outside'; }, 1000);
      await vi.advanceTimersByTimeAsync(ZONE_RESUBSCRIBE_WAIT_MS + 100);
      expect((await late).ok).toBe(true);
      expect(resent).toBe(2);
    });

    it('a start the zone refuses answers ok false with the reason and leaves no rule behind; an empty list is refused before anything starts', async () => {
      const c = controller();
      const autoplay = bridge(c);
      zone = 'inside';
      const inside = await autoplay({ attack: true, nav: false, questTarget: ['Sparring Golem'] });
      expect(inside.ok).toBe(false);
      expect(inside.message).toContain('Thread');
      expect(c.hasQuestTarget).toBe(false);
      zone = 'unknown';
      const refused = autoplay({ attack: true, nav: false });
      await vi.advanceTimersByTimeAsync(ZONE_WAIT_MS + 200);
      expect((await refused).message).toContain('zone');
      zone = 'outside';
      const setRun = vi.spyOn(c, 'setRun');
      const empty = await autoplay({ attack: true, nav: false, questTarget: [] });
      expect(empty.ok).toBe(false);
      expect(empty.message).toContain('empty');
      expect(setRun).not.toHaveBeenCalled();
      expect((await bridge(c, { controller: () => null })({ attack: true, nav: false })).ok).toBe(false);
    });

    it('logs through the marker the build proof looks for', async () => {
      const lines: string[] = [];
      const c = controller();
      const autoplay = bridge(c, { log: (t) => lines.push(t) });
      await autoplay({ attack: true, nav: false });
      await autoplay({ attack: false, nav: false });
      expect(lines.length).toBe(2);
      expect(lines.every((l) => l.startsWith(`[${agentAutoplayMarker}] `))).toBe(true);
      expect(agentAutoplayMarker).toBe('dwAgentAutoplay');
    });
  });
});

describe('the guard: the method exists only in the agent test build', () => {
  afterEach(() => { resetEdition(); });

  it('a player build (the define off) has no autoplay, although automationAllowed() is false there too: make is never called', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    expect(automationAllowed()).toBe(false);
    expect(autoPlayAllowed()).toBe(true);
    const made: number[] = [];
    expect(guardAgentAutoplay(() => { made.push(1); return () => 1; }, false)).toBeNull();
    // The default is the build's own constant, which is false wherever the define is absent (vitest included).
    expect(guardAgentAutoplay(() => { made.push(2); return () => 1; })).toBeNull();
    expect(made).toEqual([]);
  });

  it('the agent test build has it, with automationAllowed() still false (no plugin surfaces)', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    expect(agentTestApiAllowed(true)).toBe(true);
    const fn = (): number => 1;
    expect(guardAgentAutoplay(() => fn, true)).toBe(fn);
    expect(automationAllowed()).toBe(false);
  });

  it('the upstream edition has none even in a build that exposes the page API', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    expect(autoPlayAllowed()).toBe(false);
    expect(guardAgentAutoplay(() => () => 1, true)).toBeNull();
  });

  it('AgentApi.surface() itself carries no autoplay: only the guarded assignment in main.ts adds it', () => {
    const surface = new AgentApi(new FakeHost()).surface();
    expect('autoplay' in surface).toBe(false);
  });
});

describe('guardRynthLink', () => {
  afterEach(() => resetEdition());

  it('makes the RynthLink part only while the RynthLink switch is on', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const part = { name: 'link' };
    const make = vi.fn(() => part);
    for (const build of [true, false, undefined]) expect(guardRynthLink(make, build)).toBe(part); // released: player builds too
    setEdition({ edition: 'webac', features: { automation: true } });
    for (const build of [true, false, undefined]) expect(guardRynthLink(make, build)).toBeNull();
    expect(make).toHaveBeenCalledTimes(3);
  });
});

describe('the ac_autoplay tool and the AgentPort over it', () => {
  const calls: Array<{ method: string; args: unknown[]; timeoutMs: number | undefined }> = [];
  let answer: unknown = { ok: true, message: 'Auto Fight on' };
  const caller: ToolCaller = { notice: null, call: async <T,>(method: string, args?: unknown[], timeoutMs?: number) => { calls.push({ method, args: args ?? [], timeoutMs }); return answer as T; } };
  beforeEach(() => { calls.length = 0; answer = { ok: true, message: 'Auto Fight on' }; });

  it('autoplayOutput carries ok, the stop reason and the count in data, and an error text for a failure or an unexpected answer', () => {
    expect(autoplayOutput({ ok: true, targetDied: 2, message: 'Auto Fight off' })).toEqual({ text: 'Auto Fight off', isError: false, data: { ok: true, targetDied: 2 } });
    expect(autoplayOutput({ ok: false, stopReason: 'no-weapon', targetDied: 0, message: 'Auto Fight stopped (no-weapon)' })).toEqual({ text: 'Auto Fight stopped (no-weapon)', isError: true, data: { ok: false, stopReason: 'no-weapon', targetDied: 0 } });
    expect(autoplayOutput(null)).toMatchObject({ isError: true, data: { ok: false } });
    expect(autoplayOutput({ result: 'arrived' })).toMatchObject({ isError: true });
  });

  it('autoplayOutput carries the blows count into data (the playtest runner reads it as fight progress), and the port hands it on', async () => {
    expect(autoplayOutput({ ok: true, targetDied: 1, blows: 7, message: 'Auto Fight on' })).toEqual({ text: 'Auto Fight on', isError: false, data: { ok: true, targetDied: 1, blows: 7 } });
    answer = { ok: true, targetDied: 1, blows: 7, message: 'Auto Fight on' };
    expect(await TOOL_CALLER.run(caller, () => makeAgentPort('p').autoplay({ attack: true, nav: false }))).toEqual({ ok: true, targetDied: 1, blows: 7, message: 'Auto Fight on' });
  });

  it('result() carries the guids a loot took into data, and nothing for every other answer', () => {
    expect(result({ ok: true, message: 'took 1: Academy Token', taken: [0x80001234] })).toEqual({ text: 'took 1: Academy Token', isError: false, data: { taken: [0x80001234] } });
    expect(result({ ok: true, message: 'walked' })).toEqual({ text: 'walked', isError: false });
  });

  it('ac_autoplay is a test-build tool: quest_target is comma-separated names or ids, both modules are off by default', async () => {
    const tool = TOOL_BY_NAME.get('ac_autoplay')!;
    expect(tool.description).toContain('AGENT TEST BUILD ONLY');
    await TOOL_CALLER.run(caller, () => tool.run({ profile: 'p', attack: 'true', quest_target: 'Sparring Golem, 12698' }));
    await TOOL_CALLER.run(caller, () => tool.run({ profile: 'p' }));
    expect(calls.map((c) => [c.method, c.args])).toEqual([
      ['autoplay', [{ attack: true, nav: false, questTarget: ['Sparring Golem', 12698] }]],
      ['autoplay', [{ attack: false, nav: false }]],
    ]);
  });

  it('makeAgentPort.autoplay sends the modules and the quest list to the page and answers the stop reason and the count', async () => {
    answer = { ok: true, stopReason: 'player', targetDied: 3, message: 'Auto Fight off (last stop: player); 3 targets died' };
    const port = makeAgentPort('p');
    const r = await TOOL_CALLER.run(caller, () => port.autoplay({ attack: true, nav: false, questTarget: ['Sparring Golem', 12698] }));
    expect(r).toEqual({ ok: true, stopReason: 'player', targetDied: 3, message: 'Auto Fight off (last stop: player); 3 targets died' });
    expect(calls.map((c) => [c.method, c.args])).toEqual([['autoplay', [{ attack: true, nav: false, questTarget: ['Sparring Golem', 12698] }]]]);
    calls.length = 0;
    await TOOL_CALLER.run(caller, () => port.autoplay({ attack: false, nav: false }));
    expect(calls.map((c) => c.args)).toEqual([[{ attack: false, nav: false }]]);
  });

  it('makeAgentPort.autoplay: an empty questTarget is refused at the port, and no autoplay call reaches the page (an empty list would otherwise mean no filter)', async () => {
    const r = await TOOL_CALLER.run(caller, () => makeAgentPort('p').autoplay({ attack: true, nav: false, questTarget: [] }));
    expect(r.ok).toBe(false);
    expect(r.message).toContain('empty');
    expect(calls).toEqual([]);
  });

  it('makeAgentPort.autoplay: a refused start is ok false with the stop reason', async () => {
    answer = { ok: false, stopReason: 'no-weapon', targetDied: 0, message: 'Auto Fight stopped (no-weapon)' };
    expect(await TOOL_CALLER.run(caller, () => makeAgentPort('p').autoplay({ attack: true, nav: false }))).toEqual({ ok: false, stopReason: 'no-weapon', targetDied: 0, message: 'Auto Fight stopped (no-weapon)' });
  });

  it('makeAgentPort.loot names the container by guid, passes the regex, and answers the taken guids', async () => {
    answer = { ok: true, message: 'took 1: Academy Token', taken: [0x80001234] };
    const r = await TOOL_CALLER.run(caller, () => makeAgentPort('p').loot(0x80005678, '^Academy Token$'));
    expect(r).toEqual({ ok: true, taken: [0x80001234], message: 'took 1: Academy Token' });
    expect(calls.map((c) => [c.method, c.args])).toEqual([['loot', [0x80005678, '^Academy Token$']]]);
  });

  it('makeAgentPort.loot with max sends it inside the one options object (a bare number is {max})', async () => {
    answer = { ok: true, message: 'took 1: Academy Token', taken: [0x80001234] };
    await TOOL_CALLER.run(caller, () => makeAgentPort('p').loot(0x80005678, '^Academy Token$', 1));
    await TOOL_CALLER.run(caller, () => makeAgentPort('p').loot(0x80005678, '^Academy Token$', { max: 1 }));
    expect(calls.map((c) => [c.method, c.args])).toEqual([['loot', [0x80005678, '^Academy Token$', { max: 1 }]], ['loot', [0x80005678, '^Academy Token$', { max: 1 }]]]);
  });

  it('makeAgentPort.loot carries expectItem with max in one options object and answers the listing facts', async () => {
    answer = { ok: true, message: 'Corpse is empty', listed: 0, unnamed: 0, notTried: [] };
    const r = await TOOL_CALLER.run(caller, () => makeAgentPort('p').loot(0x80005678, '^Key$', { expectItem: true, max: 2 }));
    expect(r).toEqual({ ok: true, listed: 0, unnamed: 0, notTried: [], message: 'Corpse is empty' });
    expect(calls.map((c) => [c.method, c.args])).toEqual([['loot', [0x80005678, '^Key$', { max: 2, expectItem: true }]]]);
  });

  it('the answer helpers: a failure is ok false, and a page that sent no taken list gives none', () => {
    expect(autoplayAnswer({ text: 'boom', isError: true })).toEqual({ ok: false, message: 'boom' });
    expect(lootAnswer({ text: 'no corpse nearby', isError: true })).toEqual({ ok: false, message: 'no corpse nearby' });
    expect(lootAnswer({ text: 'took 0', data: { taken: [] } })).toEqual({ ok: true, taken: [], message: 'took 0' });
  });
});
