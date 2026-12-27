/**
 * Walker meets bodies (strict playtest 2026-12-17, three guides, attempts a1/a2).
 *
 * A. A detour whose first waypoint is nearer than the leg's own arrival radius (TrainingAcademy a2: Training Master 1.0 m ahead on the line to the
 *    Sparring Golem; six legs in 1.6 s, five at one point 0.7 m away) walks the plan's later waypoints.
 * B. Passive monsters hemming a walk in a one-wide corridor (StoneTool a1/a2: three Tumerok Officers 1.1-2.1 m round) are stepped round or fought,
 *    never given up on.
 * C. A walk that stalled among creatures is no topology cut: the route follower does not hop through a portal for it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { RoutineEngine } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { getMaxMissileRange } from '../packages/shared/src/combat/MissileRange.ts';
import { createEngageFilter, currentEngageRangeM } from '../packages/renderer/src/dreamweave/autoplay/engage.ts';
import { AutoPlayController } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { createAgentTravelHost, HEMMED_FIGHTS_MAX, HEMMED_FIGHT_MS } from '../packages/renderer/src/dreamweave/autoplay/travelHost.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { makeAgentBlockerFight } from '../packages/renderer/src/dreamweave/autoplay/blockerFight.ts';
import { TOOL_CALLER } from '../tools/ac-agent/tools.ts';
import { makeAgentPort } from '../tools/playtest/session.ts';

const LB_X = 0xa9 * 192, LB_Y = 0xb4 * 192;

describe('A: detour legs that start inside the arrival radius', () => {
  let host: FakeHost;
  let api: AgentApi;
  const NPC = 0x80002201, GOLEM = 0x80001101;
  beforeEach(() => { vi.useFakeTimers(); host = new FakeHost(); api = new AgentApi(host); });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  // The planner's grid is 0.6 m: a body 1.0-1.2 m behind an NPC that stands on the line is handed a first waypoint 0.6 m off (the trace's 0.7 m).
  it.each([[80, 21], [79.8, 21.2], [80.2, 21.2]])('a Training Master at (%f, %f) on the line to the golem: the legs walk on past a first waypoint already inside the leg radius', async (nx, ny) => {
    host.add({ guid: NPC, name: 'Training Master', itemType: 0x10, objectDescFlags: 0, x: nx, y: ny });
    host.add({ guid: GOLEM, name: 'Sparring Golem', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 27 });
    const goal = () => api.objectGlobal(GOLEM);
    const firstPlan = api.planLocalTo(goal()!, { within: AgentApi.APPROACH_RETRY_WITHIN_M, exclude: GOLEM, goalBodies: 'obstacles' });
    expect(firstPlan.kind).toBe('around');
    if (firstPlan.kind !== 'around') return;
    const me0 = api.selfGlobal()!;
    const first = Math.hypot(firstPlan.waypoints[0]!.x - me0.x, firstPlan.waypoints[0]!.y - me0.y);
    // The premise: the first waypoint is one the leg's walk counts as reached before it moves.
    expect(first).toBeLessThanOrEqual(AgentApi.DETOUR_LEG_WITHIN_M);
    const traces: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { traces.push(String(m)); });
    let done: Awaited<ReturnType<AgentApi['detourTo']>> | undefined;
    void api.detourTo(goal, { within: AgentApi.APPROACH_RETRY_WITHIN_M, exclude: GOLEM, goalBodies: 'obstacles' }).then((r) => { done = r; });
    for (let i = 0; i < 300 && !done; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
    const log = traces.filter((l) => /detour:/.test(l));
    expect(done, log.join('\n')).toMatchObject({ result: 'direct' });
    // Never the same point twice in a row, and never the six-leg exhaustion.
    const targets = log.map((l) => /to \(([-\d.]+), ([-\d.]+)\)/.exec(l)?.slice(1).join(','));
    expect(new Set(targets).size, log.join('\n')).toBe(targets.length);
    expect(done!.legs).toBeLessThan(AgentApi.DETOUR_MAX_LEGS);
    // It got round: it stands beside or past the NPC, off the line, with the way open.
    expect(host.me.y).toBeGreaterThan(ny + 0.5);
  });
});

/** A fake world whose creatures are bodies: the walking body cannot enter a creature's disk (the client's collision; the walk's probe leaves creatures out). */
class BodyHost extends FakeHost {
  pets = new Set<number>();
  petOwner = (g: number): number => (this.pets.has(g) ? 0x50000007 : 0);
  physics(dtMs: number): void {
    const x0 = this.me.x, y0 = this.me.y;
    super.physics(dtMs);
    for (const o of this.objs.values()) {
      if (o.itemType !== 0x10 || this.dying.has(o.guid)) continue;
      const before = Math.hypot(x0 - o.x, y0 - o.y), after = Math.hypot(this.me.x - o.x, this.me.y - o.y);
      if (after < 0.96 && after < before) { this.me.x = x0; this.me.y = y0; return; }
    }
  }
}

const OFFICER = 0x80003301, QUARTER = 0x80003302, GOAL = 0x80003399, PORTAL = 0x80003401;
/** A one-wide corridor (x 79.2 - 80.8) running north from y 12; the body stands in it at (80, 20) with the goal 14 m up it. */
function corridor(host: FakeHost): void {
  host.wall = (x, y) => y >= 12 && (x < 79.2 || x > 80.8);
  host.me.x = 80; host.me.y = 20; host.me.z = 94;
  host.add({ guid: GOAL, name: 'Artifex Vault Beacon', itemType: 0x10, objectDescFlags: 0, x: 80, y: 34 });
}
const SWUNG = 0;

describe('B and C: bodies that only stand in a corridor', () => {
  let host: BodyHost;
  let api: AgentApi;
  beforeEach(() => { vi.useFakeTimers(); host = new BodyHost(); api = new AgentApi(host); corridor(host); vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { api.routine.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });

  const drive = async <T>(p: Promise<T>, maxMs = 240_000): Promise<T> => {
    let out: T | undefined; let got = false;
    void p.then((r) => { out = r; got = true; });
    for (let t = 0; t < maxMs && !got; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
    expect(got, 'the walk ended').toBe(true);
    return out as T;
  };
  /** The server kills what is attacked: one swing, then it is dying and gone. */
  const killOnSwing = (): string[] => {
    const attacked: string[] = [];
    host.attack = (g: number) => {
      host.sent.push(`attack ${g.toString(16)}`);
      attacked.push(host.objs.get(g)?.name ?? '?');
      setTimeout(() => { api.pushChat(`You hit ${host.objs.get(g)?.name ?? 'it'} for 5 points of bludgeoning damage!`, 0x16); host.dying.add(g); host.objs.delete(g); api.pushAttackDone(SWUNG); }, 600);
    };
    host.attackPending = () => false;
    return attacked;
  };
  const th = () => createAgentTravelHost(api, { now: () => host.t, sleep: async (ms) => { run(api, host, ms); await vi.advanceTimersByTimeAsync(ms); } });
  const walkAction = () => ({ kind: 'walk', point: { x: LB_X + 80, y: LB_Y + 34, z: 94 }, within: 2, indoor: false, distanceM: 14 }) as never;

  it('B1: the walk names a passive monster that hems it in, instead of pressing on until it is called stuck', async () => {
    host.add({ guid: OFFICER, name: 'Tumerok Officer', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.1 });
    const r = await drive(api.walkTo(GOAL, { within: 2, timeoutMs: 120_000 }));
    expect(r.ok, r.message).toBe(false);
    expect(r.message).toMatch(/hemmed in, Tumerok Officer/);
    expect(r.hemmedBy?.map((o) => o.name)).toEqual(['Tumerok Officer']);
    expect(r.attacked).toBeUndefined();
  }, 120_000);

  it('B2: the route follower fights the monster that hems the walk in (the attack the Auto Fight macro sends), then walks on and arrives', async () => {
    host.add({ guid: OFFICER, name: 'Tumerok Officer', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.1 });
    const attacked = killOnSwing();
    const r = await drive(th().walk(walkAction(), { alive: () => true } as never));
    expect(attacked).toEqual(['Tumerok Officer']);
    expect(r.result, r.message).toBe('ok');
    expect(Math.hypot(host.me.x - 80, host.me.y - 34)).toBeLessThan(3);
  }, 120_000);

  it('B3: an NPC in the corridor is never attacked: the walk ends stuck, saying who stands there', async () => {
    host.add({ guid: QUARTER, name: 'Tumerok Quartermaster', itemType: 0x10, objectDescFlags: 0, x: 80, y: 21.1 });
    const attacked = killOnSwing();
    const r = await drive(th().walk(walkAction(), { alive: () => true } as never));
    expect(attacked).toEqual([]);
    expect(r.result).toBe('stuck');
  }, 120_000);

  it('F1: a shut door with an NPC standing 1.7 m off the way: the walk still tries the door (an NPC beside is no hemmed-in give-up) and arrives', async () => {
    const DOOR = 0x80004401;
    // A heavy door: it reports open (Ethereal) at the first Use but its leaf clears the doorway only 9 s later, so the walk presses into it and stalls
    // there two or three times with the NPC in reach. The stall ladder (replan, door, dodge) has to run on; an NPC is no give-up.
    let openAt = Infinity;
    host.wall = (x, y) => y >= 25.8 && y <= 26.2 && (x < 79.4 || x > 80.6 || host.t < openAt);
    const door = host.add({ guid: DOOR, name: 'Door', itemType: 128, objectDescFlags: 0x1000, x: 80, y: 26, physicsState: 0 });
    host.use = (g: number) => { host.sent.push(`use ${g.toString(16)}`); if (g === DOOR && openAt === Infinity) { openAt = host.t + 9000; door.physicsState = 0x4; } return true; };
    host.add({ guid: QUARTER, name: 'Tumerok Quartermaster', itemType: 0x10, objectDescFlags: 0, x: 81.6, y: 24.4 });
    const r = await drive(api.walkTo(GOAL, { within: 2, timeoutMs: 120_000 }));
    expect(r.message).not.toMatch(/hemmed in/);
    expect(host.sent.filter((x) => x === `use ${DOOR.toString(16)}`).length, r.message).toBeGreaterThanOrEqual(1);
    expect(r.ok, r.message).toBe(true);
  }, 120_000);

  it('F2: in a FreePK area every creature is a "monster" to the client: an NPC and a pet hem the walk, and neither is ever attacked', async () => {
    host.isAttackable = () => true;
    host.add({ guid: QUARTER, name: 'Tumerok Quartermaster', itemType: 0x10, objectDescFlags: 0, x: 80, y: 21.1 });
    host.add({ guid: OFFICER, name: 'Drudge Pet', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 22.1 });
    host.pets.add(OFFICER);
    const attacked = killOnSwing();
    const r = await drive(th().walk(walkAction(), { alive: () => true } as never));
    expect(attacked).toEqual([]);
    expect(r.result).toBe('stuck');
    expect(api.clearableMonster(QUARTER)).toBe(false);
    expect(api.clearableMonster(OFFICER)).toBe(false);
  }, 120_000);

  /** A monster's hit half a second into the walk: from then on the walk is "under attack" (it walks on: walkThroughHits). */
  const hitSoon = (): void => { host.me.health = { current: 90, max: 100 }; setTimeout(() => { host.me.health = { current: 85, max: 100 }; api.pushChat('Tumerok Officer hits you for 5 points of bludgeoning damage!', 0x15); }, 500); };
  const throughHits = { within: 2, timeoutMs: 120_000, stopOnAggro: false, walkThroughHits: true } as const;

  it('H1: hit on the way and held: the answer says attacked AND names the monster that holds the body', async () => {
    host.add({ guid: OFFICER, name: 'Tumerok Officer', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.1 });
    hitSoon();
    const r = await drive(api.walkTo(GOAL, throughHits));
    expect(r.ok, r.message).toBe(false);
    expect(r.attacked, r.message).toBe(true);
    expect(r.hemmedBy?.map((o) => o.name), r.message).toEqual(['Tumerok Officer']);
  }, 120_000);

  it('H2: hit on the way and NOT held: the walk ends as before, nobody named', async () => {
    hitSoon();
    const r = await drive(api.walkTo(GOAL, throughHits));
    expect(r.ok, r.message).toBe(true);
    expect(r.hemmedBy).toBeUndefined();
  }, 120_000);

  it('H3: hit and held by an NPC only: nobody named, nobody attacked', async () => {
    host.add({ guid: QUARTER, name: 'Tumerok Quartermaster', itemType: 0x10, objectDescFlags: 0, x: 80, y: 21.1 });
    hitSoon();
    const r = await drive(api.walkTo(GOAL, throughHits));
    expect(r.ok, r.message).toBe(false);
    expect(r.hemmedBy).toBeUndefined();
  }, 120_000);

  it('H5: a walk TO a monster, hit and held beside it, never names its own goal', async () => {
    host.add({ guid: OFFICER, name: 'Tumerok Officer', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.1 });
    hitSoon();
    const r = await drive(api.walkTo(OFFICER, { ...throughHits, within: 0.5 }));
    expect(r.ok, r.message).toBe(false);
    expect(r.attacked, r.message).toBe(true);
    expect(r.hemmedBy, r.message).toBeUndefined();
  }, 120_000);

  it('H4: the runner\'s walkTo, hit and held, on the real page surface: the page fights (dwClearBlocker) and the walk arrives', async () => {
    host.add({ guid: OFFICER, name: 'Tumerok Officer', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.1 });
    const attacked = killOnSwing();
    hitSoon();
    const surface = api.surface() as unknown as Record<string, (...a: unknown[]) => unknown>;
    surface.dwClearBlocker = makeAgentBlockerFight(api) as never;
    const asked: string[] = [];
    const caller = { notice: null, call: async (method: string, args: unknown[] = []): Promise<unknown> => { asked.push(method); return surface[method]!(...args); } };
    const r = await drive(TOOL_CALLER.run(caller as never, () => makeAgentPort('p').walkTo(`#${GOAL.toString(16)}`, { within: 2 })));
    expect(attacked, r.text).toEqual(['Tumerok Officer']);
    expect(asked).toEqual(['walkTo', 'dwClearBlocker', 'walkTo']);
    expect(r.ok, r.text).toBe(true);
  }, 120_000);

  it('F2: with Auto Fight running the macro owns the fight: the host sends no attack order (no double order) and the engage rule is asked', async () => {
    host.add({ guid: OFFICER, name: 'Tumerok Officer', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.1 });
    const attacked = killOnSwing();
    const asked: number[] = [];
    // The macro kills it (here: the fake server removes it 5 s after the engage rule was asked about it).
    api.routine.targetFilter = (o) => { if (!asked.length) setTimeout(() => { host.dying.add(OFFICER); host.objs.delete(OFFICER); }, 5000); asked.push(o.guid); return true; };
    api.routine.status = (() => ({ running: true })) as never;
    const r = await drive(th().walk(walkAction(), { alive: () => true } as never));
    expect(attacked).toEqual([]);
    expect(asked).toContain(OFFICER);
    expect(r.result, r.message).toBe('ok');
  }, 120_000);

  it('F2: a monster the macro\'s engage rule refuses is not fought (no order, walk ends stuck)', async () => {
    host.add({ guid: OFFICER, name: 'Tumerok Officer', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.1 });
    const attacked = killOnSwing();
    api.routine.targetFilter = () => false;
    const r = await drive(th().walk(walkAction(), { alive: () => true } as never));
    expect(attacked).toEqual([]);
    expect(r.result).toBe('stuck');
  }, 120_000);

  it('F6: a monster that never dies is fought for HEMMED_FIGHT_MS, then the attack is cancelled and the walk ends stuck', async () => {
    host.add({ guid: OFFICER, name: 'Tumerok Officer', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.1 });
    let at = -1;
    host.attack = (g: number) => { if (at < 0) at = host.t; host.sent.push(`attack ${g.toString(16)}`); };
    host.attackPending = () => false;
    const r = await drive(th().walk(walkAction(), { alive: () => true } as never));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(r.result).toBe('stuck');
    expect(host.t - at).toBeGreaterThanOrEqual(HEMMED_FIGHT_MS);
    expect(host.sent.slice(host.sent.findIndex((x) => x.startsWith('attack '))).includes('cancel')).toBe(true);
    expect(host.sent.slice(host.sent.lastIndexOf('cancel')).filter((x) => x.startsWith('attack ')), 'no swing after the cancel: the walk does not order again').toEqual([]);
  }, 240_000);

  it('F6: six monsters in a line: the walk fights HEMMED_FIGHTS_MAX of them and then ends stuck', async () => {
    for (let i = 0; i < 6; i++) host.add({ guid: OFFICER + 0x10 + i, name: `Tumerok Officer ${i + 1}`, itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.1 + i });
    const attacked = killOnSwing();
    const r = await drive(th().walk(walkAction(), { alive: () => true } as never), 600_000);
    expect(attacked).toHaveLength(HEMMED_FIGHTS_MAX);
    expect(r.result).toBe('stuck');
  }, 600_000);

  it('C: a walk that gives up with monsters beside it is not a topology cut: no portal hop (the nearest portal left the dungeon)', async () => {
    host.add({ guid: OFFICER, name: 'Tumerok Officer', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.1 });
    host.add({ guid: PORTAL, name: 'Inner Courtyard Portal', itemType: 0x10, objectDescFlags: 0x40000, x: 80, y: 14 });
    // The walk's own stall rules are out of this test: a walk that stands still until the host's no-progress watch calls it, as the live one did.
    let walks = 0;
    api.walkTo = (async (_t: unknown, o?: { giveUp?: () => string | null }) => {
      walks++;
      for (let i = 0; i < 400; i++) { host.t += 100; const g = o?.giveUp?.(); if (g) return { ok: false, message: g }; }
      return { ok: false, message: 'timed out' };
    }) as unknown as typeof api.walkTo;
    const action = { kind: 'walk', point: { x: LB_X + 80, y: LB_Y + 34, z: 94 }, within: 2, indoor: true, distanceM: 14 } as never;
    const r = await th().walk(action, { alive: () => true, remainingMs: () => 300_000 } as never);
    expect(r.result).toBe('stuck');
    expect(r.message).toMatch(/no nearer the goal.*creatures beside: Tumerok Officer/);
    expect(walks, 'one walk: no hop, so no second walk').toBe(1);
  }, 60_000);

  it('F3 control: an NPC beside the give-up is a bystander: the host DOES try the portal (a Training Academy room full of NPCs is joined only by one)', async () => {
    host.add({ guid: QUARTER, name: 'Tumerok Quartermaster', itemType: 0x10, objectDescFlags: 0, x: 80, y: 21.1 });
    host.add({ guid: PORTAL, name: 'Inner Courtyard Portal', itemType: 0x10, objectDescFlags: 0x40000, x: 80, y: 14 });
    let walks = 0; let msg = '';
    api.walkTo = (async (_t: unknown, o?: { giveUp?: () => string | null }) => {
      walks++;
      for (let i = 0; i < 400; i++) { host.t += 100; const g = o?.giveUp?.(); if (g) { msg = g; return { ok: false, message: g }; } }
      return { ok: false, message: 'timed out' };
    }) as unknown as typeof api.walkTo;
    const action = { kind: 'walk', point: { x: LB_X + 80, y: LB_Y + 34, z: 94 }, within: 2, indoor: true, distanceM: 14 } as never;
    await th().walk(action, { alive: () => true, remainingMs: () => 300_000 } as never);
    expect(msg).not.toMatch(/creatures beside/);
    expect(walks).toBeGreaterThan(1);
  }, 60_000);

  it('C control: the same give-up with nothing beside it IS hoppable (the host tries the portal, so a second walk is asked for)', async () => {
    host.add({ guid: PORTAL, name: 'Inner Courtyard Portal', itemType: 0x10, objectDescFlags: 0x40000, x: 80, y: 14 });
    let walks = 0;
    api.walkTo = (async (_t: unknown, o?: { giveUp?: () => string | null }) => {
      walks++;
      for (let i = 0; i < 400; i++) { host.t += 100; const g = o?.giveUp?.(); if (g) return { ok: false, message: g }; }
      return { ok: false, message: 'timed out' };
    }) as unknown as typeof api.walkTo;
    const action = { kind: 'walk', point: { x: LB_X + 80, y: LB_Y + 34, z: 94 }, within: 2, indoor: true, distanceM: 14 } as never;
    await th().walk(action, { alive: () => true, remainingMs: () => 300_000 } as never);
    expect(walks).toBeGreaterThan(1);
  }, 60_000);
});

const SWORD = 0x50000301;
const skill = (id: number, name: string) => ({ id, name, training: 'trained' as const, base: 200, buffed: 200 });

describe('E: Auto Fight leaves a trace line for what it is doing, and for why its approach watch is not looking', () => {
  let host: FakeHost; let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers(); host = new FakeHost(); api = new AgentApi(host);
    host.lineOfFire = () => ({ dist: 0, blockedAt: null });
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({ spells: new Map() });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(44, 'Heavy Weapons'), skill(47, 'Missile Weapons'), skill(50, 'Recklessness')];
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: 44, 45: 0x3 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
  });
  afterEach(() => { api.routine.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it('a long walk round holds the approach watch off: the play log says so (once per 5 s), and the routine notes reach the log', async () => {
    const rangeM = () => currentEngageRangeM({ items: host.inv, launcherMaxRangeM: (g) => { const v = host.appraisalDatas.get(g)?.maxVelocity; return v === undefined ? null : getMaxMissileRange(v); }, spells: host.spells() });
    const input = (): LoadoutInput => ({ items: host.inv.map((i) => ({ guid: i.guid, name: i.name, ...(i.itemType !== undefined ? { itemType: i.itemType } : {}), ...(host.appraisalDatas.get(i.guid) ? { ints: host.appraisalDatas.get(i.guid)!.int } : {}) })), skills: api.skillList() });
    const c = new AutoPlayController({ engageRangeM: () => 40, startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside' as const,
      engage: createEngageFilter({ lineOfFire: (g) => host.lineOfFire!(g), petOwner: () => 0, now: () => host.now(), rangeM: () => 40 }), say: () => {} });
    host.add({ guid: 0x80002201, name: 'Training Master', itemType: 0x10, objectDescFlags: 0, x: 80, y: 23.5 });
    host.add({ guid: 0x80001101, name: 'Sparring Golem', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 27 });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
    api.detourTo = (async () => { const from = host.t; while (host.t - from < 14_000) await new Promise<void>((r) => setTimeout(r, 50)); return { result: 'direct' as const, legs: 1, message: 'the way is open' }; }) as typeof api.detourTo;
    await c.setFight(true);
    for (let t = 0; t < 16_000; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
    const skipped = lines.filter((l) => /approach watch skipped for #80001101: the attack's own walk round something is running/.test(l));
    expect(skipped.length, lines.join('\n')).toBeGreaterThanOrEqual(1);
    expect(skipped.length, 'rate limited to one per 5 s').toBeLessThanOrEqual(4);
    expect(lines.some((l) => /\[AC:Agent\] routine: .*going round it first/.test(l)), lines.join('\n')).toBe(true);
  });
});

describe('F5: the routine notes mirrored to the play log are bounded', () => {
  let host: FakeHost; let api: AgentApi;
  beforeEach(() => { vi.useFakeTimers(); host = new FakeHost(); api = new AgentApi(host); });
  afterEach(() => { api.routine.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });
  const note = (s: string): void => { (api.routine as unknown as { note(s: string): void }).note(s); };

  it('100 different notes in one second mirror at most RoutineEngine.TRACE_NOTES_PER_S lines; 100 equal ones one; echo text none', () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
    for (let i = 0; i < 100; i++) note(`step ${i}`);
    expect(lines.filter((l) => /routine: step/.test(l)).length).toBeLessThanOrEqual(RoutineEngine.TRACE_NOTES_PER_S);
    lines.length = 0;
    host.t += 5000;
    for (let i = 0; i < 100; i++) note('same');
    expect(lines.filter((l) => /routine: same/.test(l))).toHaveLength(1);
    api.routine.echo('secret text');
    expect(lines.some((l) => /secret text/.test(l))).toBe(false);
    host.t += 5000;
    note('later');
    expect(lines.some((l) => /\(\+\d+ notes not mirrored/.test(l)), lines.join('\n')).toBe(true);
  });
});
