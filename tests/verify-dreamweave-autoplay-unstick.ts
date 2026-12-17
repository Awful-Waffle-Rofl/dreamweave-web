/**
 * Auto Fight's approach and the route follower's walk legs, on the client's local planner (agent/localPlanner.ts) and the shared no-progress
 * detector (dreamweave/autoplay/approachWatch.ts). Strict TrainingAcademy playtest 2026-12-17, attempt 2: Auto Fight pressed against the Training Master
 * NPC with the Sparring Golem behind him, for minutes.
 *
 * A. ApproachWatch (unit): the stall, the ladder, what counts as progress.
 * B. The real engine on the FakeHost (tests/_harness/agentFake.ts): the fake's attack never moves the body, so a target that never gets nearer is a path
 *    the server's straight run-up cannot walk. The ladder runs: step aside left, step aside right, walk round, set the target aside, fight another.
 * C. An attack with an NPC on the straight line goes round it before the request goes out (and with nothing in the way, attacks at once).
 * D. The route follower (travelHost) walks a leg round a creature standing on it, and round a wall segment.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { getMaxMissileRange } from '../packages/shared/src/combat/MissileRange.ts';
import { createEngageFilter, currentEngageRangeM } from '../packages/renderer/src/dreamweave/autoplay/engage.ts';
import { AutoPlayController } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { APPROACH_ASIDE_MS, APPROACH_GAP_MS, APPROACH_LADDER, APPROACH_MOVED_M, APPROACH_NET_MS, APPROACH_PROGRESS_M, APPROACH_STALL_MS, ApproachWatch } from '../packages/renderer/src/dreamweave/autoplay/approachWatch.ts';
import { createAgentTravelHost } from '../packages/renderer/src/dreamweave/autoplay/travelHost.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const SWORD = 0x50000301;
const HEAVY = 44, MISSILE = 47, RECKLESSNESS = 50;
const skill = (id: number, name: string) => ({ id, name, training: 'trained' as const, base: 200, buffed: 200 });
const LB_X = 0xa9 * 192, LB_Y = 0xb4 * 192;

describe('ApproachWatch (unit)', () => {
  let t = 0;
  const mk = () => new ApproachWatch(() => t);
  beforeEach(() => { t = 0; });
  /** Readings every 500 ms (as the attack wait's slices come) for `ms`; the first stall step asked for, or null. */
  const feed = (w: ApproachWatch, ms: number, read: (ms: number) => Parameters<ApproachWatch['observe']>[0]): string | null => {
    let got: string | null = null;
    for (let i = 0; i < ms / 500; i++) { t += 500; got = w.observe(read(t)) ?? got; if (got) return got; }
    return got;
  };
  const still = (dist = 7, extra: Record<string, unknown> = {}) => () => ({ guid: 1, dist, ...extra });

  it('a target that gets no nearer for APPROACH_STALL_MS is a stall; the ladder is sidestep left, right, walk round, give up', () => {
    const w = mk();
    w.observe({ guid: 1, dist: 7 });
    expect(feed(w, APPROACH_STALL_MS - 500, still())).toBeNull();
    const steps: Array<string | null> = [];
    steps.push(feed(w, 500, still()));
    for (let i = 0; i < 3; i++) steps.push(feed(w, APPROACH_STALL_MS, still()));
    expect(steps).toEqual([...APPROACH_LADDER]);
    expect(APPROACH_LADDER).toEqual(['sidestep-left', 'sidestep-right', 'walk-round', 'give-up']);
  });

  it('a distance that falls by APPROACH_PROGRESS_M, a blow, or a health change is progress and starts the ladder over', () => {
    const w = mk();
    w.observe({ guid: 1, dist: 7 });
    expect(feed(w, APPROACH_STALL_MS, still())).toBe('sidestep-left');
    // Nearer by APPROACH_PROGRESS_M: progress; a full window of nothing more is needed for the ladder to begin again at its first rung.
    expect(feed(w, 500, still(7 - APPROACH_PROGRESS_M))).toBeNull();
    expect(feed(w, APPROACH_STALL_MS - 1000, still(7 - APPROACH_PROGRESS_M))).toBeNull();
    expect(feed(w, 1500, still(7 - APPROACH_PROGRESS_M))).toBe('sidestep-left');
    // A blow landing every few seconds keeps it quiet.
    expect(feed(w, 3 * APPROACH_STALL_MS, (now) => ({ guid: 1, dist: 7, blowAt: now - 100 }))).toBeNull();
    // So does a health that moves.
    let h = 0.9;
    expect(feed(w, 3 * APPROACH_STALL_MS, (now) => ({ guid: 1, dist: 7, health: now % 2000 === 0 ? (h -= 0.01) : h }))).toBeNull();
  });

  it('a creep nearer than APPROACH_PROGRESS_M is no progress', () => {
    const w = mk();
    w.observe({ guid: 1, dist: 7 });
    expect(feed(w, APPROACH_STALL_MS, still(7 - APPROACH_PROGRESS_M + 0.01))).toBe('sidestep-left');
  });

  it('a gap in the readings longer than APPROACH_GAP_MS (the macro was busy elsewhere) restarts the window; another target is a new window', () => {
    const w = mk();
    w.observe({ guid: 1, dist: 7 });
    expect(feed(w, APPROACH_STALL_MS - 500, still())).toBeNull();
    t += APPROACH_GAP_MS + 1; // a heal, a hand walk
    expect(w.observe({ guid: 1, dist: 7 })).toBeNull();
    expect(feed(w, APPROACH_STALL_MS - 1000, still())).toBeNull(); // the clock began again at the gap's end
    expect(w.observe({ guid: 2, dist: 7 })).toBeNull();
    expect(feed(w, APPROACH_STALL_MS - 1000, () => ({ guid: 2, dist: 7 }))).toBeNull();
  });

  it('a walker that moves APPROACH_MOVED_M is under way even when the way leads away from the goal; one held still is a stall (travel legs)', () => {
    const w = mk();
    w.observe({ guid: 0, dist: 20, at: { x: 0, y: 0 } });
    // 4 m/s away from the goal: under way, no stall for APPROACH_NET_MS (a long way round); then one, as no net fall in distance was made.
    expect(feed(w, APPROACH_NET_MS - 1000, (now) => ({ guid: 0, dist: 20 + now / 250, at: { x: now / 250, y: 0 } }))).toBeNull();
    const held = mk();
    held.observe({ guid: 0, dist: 20, at: { x: 5, y: 5 } });
    expect(feed(held, APPROACH_STALL_MS, () => ({ guid: 0, dist: 20, at: { x: 5, y: 5 } }))).toBe('sidestep-left');
    expect(APPROACH_MOVED_M).toBeGreaterThan(0);
  });

  it('displacement alone does not start the ladder over: a body that shuffles aside (a step to the left, 2 m) and is no nearer is asked for the NEXT rung, not the first again', () => {
    const w = mk();
    w.observe({ guid: 1, dist: 7, at: { x: 0, y: 0 } });
    expect(feed(w, APPROACH_STALL_MS, () => ({ guid: 1, dist: 7, at: { x: 0, y: 0 } }))).toBe('sidestep-left');
    // The side step moved the body 2 m; the distance to the target is what it was.
    expect(w.observe({ guid: 1, dist: 7, at: { x: -2, y: 0 } })).toBeNull();
    expect(feed(w, APPROACH_STALL_MS, () => ({ guid: 1, dist: 7, at: { x: -2, y: 0 } }))).toBe('sidestep-right');
    expect(w.observe({ guid: 1, dist: 7, at: { x: 0, y: 0 } })).toBeNull();
    expect(feed(w, APPROACH_STALL_MS, () => ({ guid: 1, dist: 7, at: { x: 0, y: 0 } }))).toBe('walk-round');
  });

  it('R1: a body that goes to and fro 1.6 m at a time for a minute, no nearer, is a stall after APPROACH_NET_MS, and the ladder runs on', () => {
    const w = mk();
    // Every 5 s the body is 1.6 m on the other side of where it was: displacement alone holds the 6 s clock off for ever.
    const fro = (now: number) => ({ guid: 0, dist: 20, at: { x: Math.floor(now / 5000) % 2 === 0 ? 0 : 1.6, y: 0 } });
    w.observe(fro(0));
    const first = feed(w, 60_000, fro);
    expect(first).toBe('sidestep-left');
    expect(t, 'not before the net window').toBeGreaterThanOrEqual(APPROACH_NET_MS);
    expect(t).toBeLessThan(APPROACH_NET_MS + 10_000);
    expect(feed(w, 60_000, fro)).toBe('sidestep-right');
    // The same body, with a net fall of 0.5 m each 20 s, is going somewhere.
    const goer = mk();
    goer.observe({ guid: 0, dist: 40, at: { x: 0, y: 0 } });
    expect(feed(goer, 120_000, (now) => ({ guid: 0, dist: 40 - Math.floor(now / 20_000) * APPROACH_PROGRESS_M, at: { x: Math.floor(now / 5000) % 2 === 0 ? 0 : 1.6, y: 0 } }))).toBeNull();
  });

  it('a target within melee reach is no stalled approach (the run-up is over): misses for half a minute ask for nothing', () => {
    const w = mk();
    w.observe({ guid: 1, dist: 1.2, inReach: true });
    expect(feed(w, 30_000, still(1.2, { inReach: true }))).toBeNull();
    // Out of reach again and held: the clock starts from there, not from before.
    expect(feed(w, APPROACH_STALL_MS - 1000, still(3))).toBeNull();
    expect(feed(w, 1500, still(3))).toBe('sidestep-left');
  });

  it('a target that is hitting you is never given up: the last rung is another walk round for as long as it goes on; one that is not is given up', () => {
    const w = mk();
    w.observe({ guid: 1, dist: 7 });
    const steps: Array<string | null> = [];
    for (let i = 0; i < 6; i++) steps.push(feed(w, APPROACH_STALL_MS, still(7, { attackingYou: true })));
    expect(steps).toEqual(['sidestep-left', 'sidestep-right', 'walk-round', 'walk-round', 'walk-round', 'walk-round']);
    const free = mk();
    free.observe({ guid: 1, dist: 7 });
    const got: Array<string | null> = [];
    for (let i = 0; i < 4; i++) got.push(feed(free, APPROACH_STALL_MS, still(7)));
    expect(got[3]).toBe('give-up');
  });
});

describe('Auto Fight approach and walk legs on the real engine', () => {
  let host: FakeHost;
  let api: AgentApi;
  const A = 0x80001101, B = 0x80001102, NPC = 0x80002201;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    host.lineOfFire = () => ({ dist: 0, blockedAt: null });
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({ spells: new Map() });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons'), skill(MISSILE, 'Missile Weapons'), skill(RECKLESSNESS, 'Recklessness')];
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: HEAVY, 45: 0x3 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const rangeM = () => currentEngageRangeM({ items: host.inv, launcherMaxRangeM: (g) => { const v = host.appraisalDatas.get(g)?.maxVelocity; return v === undefined ? null : getMaxMissileRange(v); }, spells: host.spells() });
  const input = (): LoadoutInput => ({ items: host.inv.map((i) => ({ guid: i.guid, name: i.name, ...(i.itemType !== undefined ? { itemType: i.itemType } : {}), ...(host.appraisalDatas.get(i.guid) ? { ints: host.appraisalDatas.get(i.guid)!.int } : {}) })), skills: api.skillList() });
  const controller = (range?: number) => new AutoPlayController({
    engageRangeM: range === undefined ? rangeM : () => range, startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside' as const,
    engage: createEngageFilter({ lineOfFire: (g) => host.lineOfFire!(g), petOwner: () => 0, now: () => host.now(), rangeM: range === undefined ? rangeM : () => range }), say: () => {},
  });
  const fight = async (ms: number) => {
    for (let t = 0; t < ms; t += 100) {
      if (host.pending) { host.pending = false; api.pushAttackDone(); }
      run(api, host, 100);
      await vi.advanceTimersByTimeAsync(100);
    }
  };
  const monster = (guid: number, x: number, y: number, name = 'Sparring Golem') => host.add({ guid, name, itemType: 0x10, objectDescFlags: 0x10, x, y });
  const swings = (g: number) => host.sent.filter((x) => x.startsWith(`attack ${g.toString(16)} `));
  const pressed = (): string[] => {
    const keys: string[] = [];
    const key = host.key;
    host.key = (k: string, down: boolean) => { if (down) keys.push(k); return key(k, down); };
    return keys;
  };

  describe('B: a target that never gets nearer (an NPC or a wall on the server\'s straight run-up)', () => {
    it('steps aside left, then right, then walks round, then sets the target aside and fights another of its kind', async () => {
      const keys = pressed();
      (host as unknown as { targetHealth: () => number | undefined }).targetHealth = () => undefined; // no health: the sticky no-progress rule has nothing to read
      // The walk planner's run-up to the target gets nowhere either (it is the server's own walk that is held): rung three changes nothing.
      const orig = api.walkTo.bind(api);
      api.walkTo = ((target: string | number, o?: Parameters<AgentApi['walkTo']>[1]) => (typeof target === 'number' ? Promise.resolve({ ok: false, message: 'stuck 2.2 m short' }) : orig(target, o))) as typeof api.walkTo;
      monster(A, 80, 27);
      await controller().setFight(true);
      await fight(3000);
      expect(swings(A).length, api.routine.history().join('\n')).toBeGreaterThan(0);
      monster(B, 78, 26); // another golem, off the line and in reach
      host.sent.length = 0;
      const vt = (api.routine as unknown as { vt: { blocked: Map<number, number> } }).vt;
      await fight(APPROACH_STALL_MS * 3 + 3000);
      const side = keys.filter((k) => k === 'KeyZ' || k === 'KeyC');
      expect(side.slice(0, 2), api.routine.history().join('\n')).toEqual(['KeyZ', 'KeyC']);
      expect(swings(B), 'not yet: the ladder has not run out').toEqual([]);
      await fight(APPROACH_STALL_MS + 12_000);
      expect(vt.blocked.has(A), api.routine.history().join('\n')).toBe(true);
      expect(vt.blocked.get(A)! - host.t).toBeGreaterThan(APPROACH_ASIDE_MS - 20_000);
      expect(swings(B).length, api.routine.history().join('\n')).toBeGreaterThan(0);
      expect(api.routine.history().some((l) => /set aside for 60 s: no nearer in 6 s/.test(l)), api.routine.history().join('\n')).toBe(true);
    });

    it('a target the character does get nearer to is never stepped aside from', async () => {
      const keys = pressed();
      (host as unknown as { targetHealth: () => number | undefined }).targetHealth = () => undefined;
      const a = monster(A, 80, 27);
      await controller().setFight(true);
      for (let i = 0; i < 6; i++) { a.y -= 0.8; await fight(2500); } // it comes toward us 0.8 m per 2.5 s
      expect(keys.filter((k) => k === 'KeyZ' || k === 'KeyC')).toEqual([]);
    });
  });

  describe('B2: a target within melee reach whose blows miss is not a stalled approach', () => {
    it('a monster 1.2 m off, no blow and no health reading for 30 s: no side step, no walk round, not set aside', async () => {
      const keys = pressed();
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      (host as unknown as { targetHealth: () => number | undefined }).targetHealth = () => undefined;
      monster(A, 80, 21.2);
      await controller().setFight(true);
      await fight(30_000);
      expect(swings(A).length).toBeGreaterThan(0);
      expect(keys.filter((k) => k === 'KeyZ' || k === 'KeyC'), api.routine.history().join('\n')).toEqual([]);
      expect(log.mock.calls.map((c) => String(c[0])).filter((l) => /^\[AC:Agent\] approach #80001101: 1\.\d\d m off vs melee reach \d\.\d\d m \(in reach\)/.test(l)).length, 'the stall check writes its line').toBeGreaterThan(2);
      log.mockRestore();
      const vt = (api.routine as unknown as { vt: { blocked: Map<number, number> } }).vt;
      expect(vt.blocked.has(A)).toBe(false);
    });
  });

  describe('C: an attack plans the straight line first', () => {
    it('an NPC on the line: the body goes round before the attack request, and never enters the NPC\'s body', async () => {
      host.add({ guid: NPC, name: 'Training Master', itemType: 0x10, objectDescFlags: 0, x: 80, y: 23.5 });
      monster(A, 80, 27);
      const visited: Array<[number, number]> = [];
      let first: number | null = null;
      const r = api.attack(A, { far: true });
      expect(r.message).toMatch(/Training Master stands between you and Sparring Golem/);
      for (let i = 0; i < 120; i++) {
        run(api, host, 100);
        await vi.advanceTimersByTimeAsync(100);
        visited.push([host.me.x, host.me.y]);
        if (first === null && swings(A).length) first = i;
      }
      expect(first, host.sent.join('\n')).not.toBeNull();
      // Before the request went out the body had left the line: it is beside the NPC, not in front of it.
      expect(Math.max(...visited.slice(0, first!).map(([x]) => Math.abs(x - 80)))).toBeGreaterThan(0.9);
      expect(Math.min(...visited.map(([x, y]) => Math.hypot(x - 80, y - 23.5)))).toBeGreaterThan(0.48 + 0.48 - 0.05);
    });

    it('C2: the exact wedge - the NPC stands 1 m from the target (inside the old 1.7 m "goal\'s own body" slack): the body still goes round him before the attack', async () => {
      host.add({ guid: NPC, name: 'Training Master', itemType: 0x10, objectDescFlags: 0, x: 80, y: 26 });
      monster(A, 80, 27);
      const visited: Array<[number, number]> = [];
      let first: number | null = null;
      const r = api.attack(A, { far: true });
      expect(r.message).toMatch(/Training Master stands between you and Sparring Golem/);
      for (let i = 0; i < 160; i++) {
        run(api, host, 100);
        await vi.advanceTimersByTimeAsync(100);
        visited.push([host.me.x, host.me.y]);
        if (first === null && swings(A).length) first = i;
      }
      expect(first, host.sent.join('\n')).not.toBeNull();
      expect(Math.min(...visited.map(([x, y]) => Math.hypot(x - 80, y - 26)))).toBeGreaterThan(0.48 + 0.48 - 0.05);
      // The request went out from beside the NPC, not from in front of him.
      const at = visited[first!]!;
      expect(Math.abs(at[0] - 80), `${at}`).toBeGreaterThan(0.9);
    });

    it('F3/R3: while the attack\'s own walk round something runs (here a 10 s one) the approach watch leaves the order alone: no side step, no stop, and the swing goes out when the detour ends', async () => {
      host.add({ guid: NPC, name: 'Training Master', itemType: 0x10, objectDescFlags: 0, x: 80, y: 23.5 });
      const keys = pressed();
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      (host as unknown as { targetHealth: () => number | undefined }).targetHealth = () => undefined;
      // Displacement must not be what holds the watch off: the body reports no position, and the detour itself stands still (a slow leg of a long way round).
      api.selfGlobal = () => null;
      let detourStart = 0, detourEnd = 0, calls = 0;
      api.detourTo = (async () => { detourStart ||= host.t; calls++; const from = host.t; while (host.t - from < 10_000) await new Promise<void>((r) => setTimeout(r, 50)); detourEnd = host.t; return { result: 'direct' as const, legs: 1, message: 'the way is open' }; }) as typeof api.detourTo;
      monster(A, 80, 27);
      await controller(40).setFight(true);
      let firstAt: number | null = null;
      for (let i = 0; i < 400 && firstAt === null; i++) {
        await fight(100);
        if (swings(A).length) firstAt = host.t;
      }
      const planned = log.mock.calls.map((c) => String(c[0])).filter((l) => /attack Sparring Golem .*local plan/.test(l));
      log.mockRestore();
      expect(planned.some((l) => /local plan around/.test(l)), `the attack must plan a detour or this test proves nothing: ${planned.join(' | ')}`).toBe(true);
      expect(firstAt, api.routine.history().join('\n')).not.toBeNull();
      expect(firstAt! - detourStart, `the swing waited for the detour: ${host.sent.join(' | ')}\n${api.routine.history().join('\n')}`).toBeGreaterThanOrEqual(10_000);
      expect(detourEnd, `detour calls: ${calls}`).toBeGreaterThan(0);
      expect(calls, "one detour, not one per re-sent order").toBe(1);
      expect(keys.filter((k) => k === 'KeyZ' || k === 'KeyC'), api.routine.history().join('\n')).toEqual([]);
      expect(api.routine.history().some((l) => /no nearer in 6 s/.test(l)), api.routine.history().join('\n')).toBe(false);
    });

    it('trace: every melee attack writes its planner verdict to the play log (direct, or around with what is in the way), not to chat', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        host.add({ guid: NPC, name: 'Training Master', itemType: 0x10, objectDescFlags: 0, x: 80, y: 26 });
        monster(A, 80, 27);
        api.attack(A, { far: true });
        monster(B, 72, 27);
        api.attack(B, { far: true });
        const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[AC:Agent] attack '));
        expect(lines.some((l) => /Sparring Golem #80001101: local plan around \(Training Master; \d+ waypoint/.test(l)), lines.join('\n')).toBe(true);
        expect(lines.some((l) => /Sparring Golem #80001102: local plan direct/.test(l)), lines.join('\n')).toBe(true);
        expect(api.eventsSince(0).some((e) => /local plan/.test(e.text))).toBe(false);
      } finally { log.mockRestore(); }
    });

    it('a monster standing on the line 2 m in front of the target does not delay the attack: it moves and is left to the ladder (only NPCs and vendors are avoided)', async () => {
      host.add({ guid: NPC, name: 'Mosswart', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 25 });
      monster(A, 80, 27);
      const r = api.attack(A, { far: true });
      expect(r.message).toMatch(/^attacking Sparring Golem/);
      run(api, host, 200);
      await vi.advanceTimersByTimeAsync(200);
      expect(swings(A).length).toBeGreaterThan(0);
    });

    it('a corpse on the line is no body: the attack goes out at once (only NPCs, vendors, players and monsters block)', async () => {
      host.add({ guid: NPC, name: 'Corpse of Drudge', itemType: 0x10, objectDescFlags: 0x2000, x: 80, y: 23.5 });
      monster(A, 80, 27);
      const r = api.attack(A, { far: true });
      expect(r.message).toMatch(/^attacking Sparring Golem/);
    });

    it('nothing in the way: the attack goes out at once, with no detour', async () => {
      host.add({ guid: NPC, name: 'Training Master', itemType: 0x10, objectDescFlags: 0, x: 72, y: 23.5 });
      monster(A, 80, 27);
      const r = api.attack(A, { far: true });
      expect(r.message).toMatch(/^attacking Sparring Golem/);
      run(api, host, 200);
      await vi.advanceTimersByTimeAsync(200);
      expect(swings(A).length).toBeGreaterThan(0);
    });
  });

  describe('D: the route follower\'s walk legs', () => {
    const walkTo = (x: number, y: number) => ({ point: { x: LB_X + x, y: LB_Y + y, z: 94 }, within: 1, indoor: false, distanceM: Math.hypot(x - host.me.x, y - host.me.y) });

    it('a leg with a creature standing on it detours round the creature (it is no NPC the walk planner knows) and arrives', async () => {
      host.add({ guid: NPC, name: 'Banderling Elder', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 30 }); // a monster on the line
      const th = createAgentTravelHost(api, { now: () => host.t, sleep: async (ms) => { run(api, host, ms); await vi.advanceTimersByTimeAsync(ms); } });
      const visited: Array<[number, number]> = [];
      const sample = setInterval(() => { visited.push([host.me.x, host.me.y]); }, 50);
      const p = th.walk({ kind: 'walk', ...walkTo(80, 40) } as never, { alive: () => true } as never);
      for (let i = 0; i < 400; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
      clearInterval(sample);
      const r = await p;
      expect(r.result, r.message).toBe('ok');
      expect(visited.length).toBeGreaterThan(20);
      expect(Math.min(...visited.map(([x, y]) => Math.hypot(x - 80, y - 30)))).toBeGreaterThan(0.48 + 0.48 - 0.05);
      expect(Math.max(...visited.map(([x]) => Math.abs(x - 80)))).toBeGreaterThan(0.9);
      expect(Math.hypot(host.me.x - 80, host.me.y - 40)).toBeLessThan(1.6);
    });

    it('a leg with a wall segment on it detours round the wall: the first walk is a detour leg, the body never crosses the wall, and it arrives', async () => {
      host.wall = (x, y) => Math.abs(y - 30) < 0.4 && x > 74 && x < 86;
      const walks: string[] = [];
      const orig = api.walkTo.bind(api);
      api.walkTo = ((target: string | number, o?: Parameters<AgentApi['walkTo']>[1]) => { walks.push(String(target)); return orig(target, o); }) as typeof api.walkTo;
      const th = createAgentTravelHost(api, { now: () => host.t, sleep: async (ms) => { run(api, host, ms); await vi.advanceTimersByTimeAsync(ms); } });
      const visited: Array<[number, number]> = [];
      const sample = setInterval(() => { visited.push([host.me.x, host.me.y]); }, 50);
      const p = th.walk({ kind: 'walk', ...walkTo(80, 40) } as never, { alive: () => true } as never);
      for (let i = 0; i < 600; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
      clearInterval(sample);
      const r = await p;
      expect(r.result, `${r.message}\n${walks.join('\n')}`).toBe('ok');
      expect(walks[0], 'the first walk is an offset leg of the local planner, not the whole way').toMatch(/^\d+(\.\d+)?m \d+°$/);
      expect(visited.every(([x, y]) => !(Math.abs(y - 30) < 0.4 && x > 74 && x < 86))).toBe(true);
      expect(Math.hypot(host.me.x - 80, host.me.y - 40)).toBeLessThan(1.6);
    });

    it('F2: a monster that attacks during a detour leg ends the travel leg as attacked (stop_on_aggro legs), and the leg walks are asked as the route\'s own walks are', async () => {
      host.wall = (x, y) => Math.abs(y - 30) < 0.4 && x > 74 && x < 86;
      const asked: Array<{ target: string; o: Parameters<AgentApi['walkTo']>[1] }> = [];
      const orig = api.walkTo.bind(api);
      api.walkTo = ((target: string | number, o?: Parameters<AgentApi['walkTo']>[1]) => {
        asked.push({ target: String(target), o });
        return /^\d+(\.\d+)?m \d+°$/.test(String(target)) ? Promise.resolve({ ok: false, attacked: true, message: 'stopped 3.0 m short: you\'re under attack (a Drudge hits you)' }) : orig(target, o);
      }) as typeof api.walkTo;
      const th = createAgentTravelHost(api, { now: () => host.t, sleep: async (ms) => { run(api, host, ms); await vi.advanceTimersByTimeAsync(ms); } });
      const r = await th.walk({ kind: 'walk', ...walkTo(80, 40) } as never, { alive: () => true } as never);
      expect(r.result, r.message).toBe('attacked');
      expect(asked).toHaveLength(1);
      expect(asked[0]!.o).toMatchObject({ stopOnAggro: true, stopWhenAttacked: true });

      // A route that runs past attackers asks its detour legs to run on, as its own walks do.
      asked.length = 0;
      const th2 = createAgentTravelHost(api, { now: () => host.t, sleep: async (ms) => { run(api, host, ms); await vi.advanceTimersByTimeAsync(ms); }, runPastAttackers: true });
      await th2.walk({ kind: 'walk', ...walkTo(80, 40) } as never, { alive: () => true } as never);
      expect(asked[0]!.o).toMatchObject({ flee: true, stopOnAggro: false, walkThroughHits: true });
    });

    /** A walkTo stand-in for a body that cannot move: it polls the leg's giveUp every 500 ms (as the real walk does) and ends when it answers or `until` passes. */
    const heldWalk = (waitMs: number | null) => ((target: string | number, o?: Parameters<AgentApi['walkTo']>[1]) => (async () => {
      if (typeof target === 'string' && /^\d+(\.\d+)?m \d+°$/.test(target)) return { ok: true, message: 'arrived' };
      for (let t = 0; t < (waitMs ?? 40_000); t += 500) { // null: held for good (40 s is far past every stall rung)
        await new Promise<void>((r) => setTimeout(r, 500)); // the test's pump advances the clocks
        const why = o?.giveUp?.();
        if (why) return { ok: false, message: `giving up: ${why}` };
      }
      return { ok: true, message: 'arrived' };
    })()) as typeof api.walkTo;

    it('F5: a body held still on a travel leg steps aside left, then right, walks again, and ends the leg stuck, saying how often it tried', async () => {
      const keys = pressed();
      api.walkTo = heldWalk(null);
      const th = createAgentTravelHost(api, { now: () => host.t, sleep: async (ms) => { run(api, host, ms); await vi.advanceTimersByTimeAsync(ms); } });
      const p = th.walk({ kind: 'walk', ...walkTo(80, 40) } as never, { alive: () => true } as never);
      for (let i = 0; i < 700; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
      const r = await p;
      expect(r.result, r.message).toBe('stuck');
      expect(r.message).toMatch(/stepped aside and walked round/);
      expect(keys.filter((k) => k === 'KeyZ' || k === 'KeyC')).toEqual(['KeyZ', 'KeyC']);
    });

    it('F8: a leg that stands still for less than the stall window (a door opening, a short wait) is not given up or stepped aside from', async () => {
      const keys = pressed();
      api.walkTo = heldWalk(5000);
      const th = createAgentTravelHost(api, { now: () => host.t, sleep: async (ms) => { run(api, host, ms); await vi.advanceTimersByTimeAsync(ms); } });
      const p = th.walk({ kind: 'walk', ...walkTo(80, 40) } as never, { alive: () => true } as never);
      for (let i = 0; i < 200; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
      const r = await p;
      expect(r.result, r.message).toBe('ok');
      expect(keys.filter((k) => k === 'KeyZ' || k === 'KeyC')).toEqual([]);
    });

    it('with nothing in the way the leg is one walk to the place (no detour legs)', async () => {
      const walks: string[] = [];
      const orig = api.walkTo.bind(api);
      api.walkTo = ((target: string | number, o?: Parameters<AgentApi['walkTo']>[1]) => { walks.push(String(target)); return orig(target, o); }) as typeof api.walkTo;
      const th = createAgentTravelHost(api, { now: () => host.t, sleep: async (ms) => { run(api, host, ms); await vi.advanceTimersByTimeAsync(ms); } });
      const p = th.walk({ kind: 'walk', ...walkTo(80, 40) } as never, { alive: () => true } as never);
      for (let i = 0; i < 300; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
      const r = await p;
      expect(r.result, r.message).toBe('ok');
      expect(walks).toHaveLength(1);
      expect(walks[0]).toMatch(/N, .*E$/);
    });
  });
});
