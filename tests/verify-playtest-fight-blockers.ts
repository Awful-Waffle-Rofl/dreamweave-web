/**
 * Strict playtest: a fight held off its target by creatures in the way (the Castle of Baron Nuvillus, 2026-12-19: two non-hostile minions stood in the wedge between the body and
 * the boss; Auto Fight, aimed only at the boss, was held by them and the step ended `fight-stuck`). Owner rulings: a creature is never a route blocker, it is fought and killed (asleep
 * or awake, a non-hostile one too); after every fight the approach is checked again; generic only.
 *
 * The executor half (tools/playtest/executor.ts runFight) runs against a fake shard and a fake Auto Fight on a simulated clock (no real delay). The fake models what the real run does:
 * it fights what its last `questTarget` names, a creature of the target's kind it is aimed at cannot be reached while a clearable creature stands between, and it counts every
 * death it saw as a target death (quest or not), as AgentAutoplay does. The page half pins that the page's own nearby list names a sleeping creature clearable.
 */
import { describe, expect, it } from 'vitest';
import { defaultGuideTimeoutMs, FIGHT_BLOCKERS_S, runPlan, type ExecOptions, type ExecPorts } from '../tools/playtest/executor.ts';
import {
  approachHeld, BlockerClock, corpseName, FIGHT_APPROACH_STUCK_MS, FIGHT_BLOCKER_BODY_M, FIGHT_BLOCKER_REACH_M, FIGHT_BLOCKER_STUCK_MS, FIGHT_BLOCKERS_MAX, FIGHT_BLOCKERS_TOTAL_MS, FIGHT_HELD_MS, FIGHT_STUCK_MS, FightProgress, KillTally, pickBlockers, type FightScene, type NearObject,
} from '../tools/playtest/fight.ts';
import type { Action, Plan, PlannedStep } from '../tools/playtest/planner.ts';
import type { ReplyStatus, ShardResult } from '../tools/playtest/shard-control.ts';
import { approachStateOf, objectsOf, withEngage } from '../tools/playtest/session.ts';
import { ApproachWatch } from '../packages/renderer/src/dreamweave/autoplay/approachWatch.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost } from './_harness/agentFake.ts';

const res = (verb: string, status: ReplyStatus, reason: string | null = null, kv: Record<string, string> = {}): ShardResult => ({ seq: 'g1', verb, status, reason, kv, lines: [] });

const BOSS = 7000;
const ITEM = 7001;
const BOSS_NAME = 'Warden Of The Hall';
const GUARD_NAME = 'Hall Attendant';
const NAMES: Record<number, string> = { [BOSS]: BOSS_NAME, [ITEM]: 'Hall Key' };
const weenieName = (w: number): string | null => NAMES[w] ?? null;

class World {
  now = 0;
  done = new Set<string>();
  inv = new Map<string, number>();
  call = async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
    const a = args.map(String);
    switch (verb) {
      case 'reset': this.done.clear(); return res('reset', 'OK');
      case 'track': case 'goto': case 'navto': return res(verb, 'OK');
      case 'give': this.inv.set(a[0], (this.inv.get(a[0]) ?? 0) + Number(a[1] ?? 1)); return res('give', 'OK');
      case 'snapshot': return res('snapshot', 'OK', null, { stamps: '' });
      case 'assert':
        if (a[0] === 'step') return res('assert-step', this.done.has(a[2]) === (a[3] === 'done') ? 'PASS' : 'FAIL');
        if (a[0] === 'guide') return res('assert-guide', this.done.has('s0') ? 'PASS' : 'FAIL');
        if (a[0] === 'item') return res('assert-item', (this.inv.get(a[1]) ?? 0) >= Number(a[2].replace('>=', '')) ? 'PASS' : 'FAIL');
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

/** One creature of the fake hall. `dist` and `bearing` are from the body (metres, compass degrees); `killMs` is how long Auto Fight aimed at it needs to kill it. */
interface Mob {
  guid: number; wcid: number; name: string; dist: number; bearing: number;
  kind: 'monster' | 'npc';
  /** The page's verdict (AgentApi.clearableMonster): a live attackable creature, no player, pet or vendor. */
  clearable: boolean;
  killMs: number;
  /** Its health fraction as the target line reads it, by the clock (default: a constant 1). */
  health?: (now: number) => number;
  diedAt?: number;
  /** The quest item drops from its corpse. */
  drops?: boolean;
  /** Auto Fight's engage rule, by the clock: null engages it, a string is why not ("no line of fire ..."). Default: engages. */
  engagesAt?: (now: number) => string | null;
  /** Overrides whether it holds the body off the boss (default: in front of it and within a body's reach of the line). */
  inWay?: boolean;
}

const DYING_MS = 2000;

/** The page and Auto Fight in one fake: what Auto Fight fights is its last `questTarget`; the boss cannot be reached while a clearable creature of the hall is alive. */
class Hall {
  autoplays: Array<{ attack: boolean; nav: boolean; questTarget?: Array<string | number> }> = [];
  attacks = 0;
  loots: number[] = [];
  /** Held by something that is no creature to fight (an NPC or a wall): the boss is out of reach whatever the hall holds. */
  held = false;
  /** A blow lands this often (ms) while Auto Fight is aimed at a creature it can reach (not while it is held off the boss); undefined: the answers carry no blow count. */
  blowEveryMs: number | undefined;
  private fightingMs = 0;
  private lastAdvance = 0;
  /** The boss stays the selected target while Auto Fight is aimed at a blocker (stopping an attack does not clear the selection). */
  stickyBoss = false;
  private running = false;
  private startedAt = 0;
  private aim: string | number | undefined;
  private aimSince = 0;
  private lastCall = 0;
  constructor(private readonly w: World, readonly mobs: Mob[]) {}

  /** The page's reading of the melee approach (AgentPort.approachState); absent: an older page. */
  approachState?: () => Promise<{ guid: number; dist: number; inReach: boolean; stuckMs: number; stalls: number } | null>;
  /** Whether Auto Fight's run is going and aimed at this wcid. */
  aimedAt = (wcid: number): boolean => this.running && this.aim === wcid;
  /** The page answers the engage rule for creatures (false: an older page, or no run going). */
  verdicts = true;
  private alive = (m: Mob): boolean => m.diedAt === undefined;
  private why = (m: Mob): string | null => (m.engagesAt ? m.engagesAt(this.w.now) : null);
  private matches = (m: Mob): boolean => this.aim !== undefined && (m.wcid === this.aim || m.name.toLowerCase() === String(this.aim).toLowerCase());
  private boss = (): Mob => this.mobs.find((m) => m.wcid === BOSS)!;
  /** What Auto Fight would hit now, or null when it cannot reach or has nothing. */
  private selected(): Mob | null {
    if (!this.running) return null;
    const aimed = this.mobs.filter((m) => this.alive(m) && m.clearable && this.why(m) === null && this.matches(m)).sort((a, b) => a.dist - b.dist);
    return aimed[0] ?? null;
  }
  /** A live creature of the hall that holds the body off the boss: in front of it and within a body's reach of the line (as the real world would hold a body). */
  private inTheWay = (m: Mob): boolean => m.inWay ?? (m.clearable && m.wcid !== BOSS && m.dist < this.boss().dist && Math.abs(Math.sin((m.bearing * Math.PI) / 180)) * m.dist <= 3);
  private victim(): Mob | null {
    const s = this.selected();
    if (s === null) return null;
    if (s.wcid === BOSS && (this.held || this.mobs.some((m) => this.alive(m) && this.inTheWay(m)))) return null;
    return s;
  }
  /** Runs Auto Fight on to `now`: the aimed creature dies `killMs` after the aim began (or after the last kill). */
  advance(now: number): void {
    if (this.running && this.victim() !== null) this.fightingMs += Math.max(0, now - this.lastAdvance);
    this.lastAdvance = now;
    for (;;) {
      const v = this.victim();
      if (v === null || !Number.isFinite(v.killMs)) return;
      const at = this.aimSince + v.killMs;
      if (at > now) return;
      v.diedAt = at;
      this.aimSince = at;
    }
  }
  private died(): number { return this.running ? this.mobs.filter((m) => m.diedAt !== undefined && m.diedAt > this.startedAt && m.diedAt <= this.w.now).length : 0; }

  walkTo = async () => ({ ok: true, text: 'arrived' });
  use = async () => ({ ok: true, text: 'done' });
  give = async () => ({ ok: true, text: 'done' });
  attack = async () => { this.attacks++; return { ok: true, text: 'done' }; };
  waitChat = async () => ({ ok: true, text: '' });
  travel = async () => ({ ok: true, text: 'arrived', reason: null, elapsedMs: 1 });
  pickUp = async () => ({ ok: true, text: 'ok' });
  characterSheet = async () => '';
  equip = async () => ({ ok: true, text: 'wielded' });
  autoplay = async (o: { attack: boolean; nav: boolean; questTarget?: Array<string | number> }): Promise<{ ok: boolean; stopReason?: string; targetDied?: number; blows?: number; message?: string }> => {
    this.advance(this.w.now);
    this.autoplays.push(o);
    if (!(o.attack || o.nav)) { const targetDied = this.died(); this.running = false; return { ok: true, stopReason: 'player', targetDied }; }
    if (!this.running) { this.running = true; this.startedAt = this.w.now; this.aimSince = this.w.now; }
    const aim = o.questTarget?.[0];
    if (aim !== this.aim) { this.aim = aim; this.aimSince = this.w.now; }
    return { ok: true, targetDied: this.died(), ...(this.blowEveryMs ? { blows: Math.floor(this.fightingMs / this.blowEveryMs) } : {}) };
  };
  loot = async (container: number): Promise<{ ok: boolean; taken?: number[]; message?: string }> => {
    this.loots.push(container);
    const m = this.mobs.find((x) => x.guid === container);
    if (m?.drops) { this.w.inv.set(String(ITEM), 1); this.w.done.add('s0'); return { ok: true, taken: [999] }; }
    return { ok: true, taken: [] };
  };
  scene = async (): Promise<FightScene | null> => {
    this.advance(this.w.now);
    const now = this.w.now;
    if (this.boss().diedAt !== undefined && this.boss().diedAt! <= now) this.w.done.add('s0'); // the server credits the kill step
    const s = this.stickyBoss && this.running && this.alive(this.boss()) ? this.boss() : this.selected();
    return {
      dead: false,
      targetName: s?.name ?? null,
      ...(s ? { targetDist: s.dist, targetHealth: s.health ? s.health(now) : 1 } : {}),
      corpses: this.mobs.filter((m) => m.diedAt !== undefined && m.diedAt + DYING_MS <= now).map((m) => ({ guid: m.guid, name: corpseName(m.name) })),
    };
  };
  objectsNear = async (opts?: { engage?: boolean }): Promise<NearObject[]> => {
    this.advance(this.w.now);
    const now = this.w.now;
    return this.mobs.filter((m) => m.diedAt === undefined || m.diedAt + DYING_MS > now).sort((a, b) => a.dist - b.dist).map((m) => ({
      guid: m.guid, name: m.name, kind: m.kind, wcid: m.wcid, dist: m.dist, bearing: m.bearing, dz: 0,
      ...(m.diedAt !== undefined ? { dying: true } : {}), ...(m.clearable && m.diedAt === undefined ? { clearable: true } : {}),
      ...(opts?.engage && this.verdicts && m.clearable && m.diedAt === undefined ? (this.why(m) === null ? { engages: true } : { engages: false, notEngaging: this.why(m)! }) : {}),
    }));
  };
}

function rig(mobs: Mob[]): { w: World; hall: Hall; ports: ExecPorts; logs: string[] } {
  const w = new World();
  const hall = new Hall(w, mobs);
  const logs: string[] = [];
  const ports: ExecPorts = { control: w, agent: hall, log: (l) => { logs.push(l); }, now: () => w.now, sleep: async (ms) => { w.now += ms; }, dumpFailure: async () => null };
  return { w, hall, ports, logs };
}

const boss = (o: Partial<Mob> = {}): Mob => ({ guid: 0x9000, wcid: BOSS, name: BOSS_NAME, dist: 12, bearing: 0, kind: 'monster', clearable: true, killMs: 6000, drops: true, ...o });
/** A non-hostile minion standing in the wedge between the body and the boss: clearable, never attacks. */
const guard = (n: number, o: Partial<Mob> = {}): Mob => ({ guid: 0x9100 + n, wcid: 7100 + n, name: GUARD_NAME, dist: 3.5 + n * 1.5, bearing: n % 2 === 0 ? 10 : 350, kind: 'monster', clearable: true, killMs: 8000, ...o });
const npc = (o: Partial<Mob> = {}): Mob => ({ guid: 0x9200, wcid: 7200, name: 'Hall Steward', dist: 2, bearing: 0, kind: 'npc', clearable: false, killMs: Number.POSITIVE_INFINITY, ...o });

const shard = (verb: string): Action => ({ kind: 'shard', verb });
const SETUP: Action[] = [shard('reset quests G'), shard('reset inv'), shard('track G'), shard('goto step G s0')];
const stepOf = (id: string, actions: Action[]): PlannedStep => ({
  id, idx: 0, mode: 'real', optional: false, actions,
  pre: { kind: 'step', guideId: 'G', stepId: id, state: 'notdone' }, post: { kind: 'step', guideId: 'G', stepId: id, state: 'done' },
});
const planOf = (actions: Action[]): Plan => ({
  guideId: 'G', tier: 'A', mode: 'full', notes: [], setup: SETUP, steps: [{ ...stepOf('s0', actions), idx: 0 }], final: { kind: 'guide', guideId: 'G', state: 'complete' },
});
const fightLoot = (cap: number): Action => ({ kind: 'fightLoot', creature: BOSS, item: ITEM, cap });
const fight = (count: number): Action => ({ kind: 'fight', creature: BOSS, count });
const OPTS: ExecOptions = { strict: true, retries: 0, weenieName, guideTimeoutMs: 900_000 };
/** The aim of every start and status call of Auto Fight, in order, one entry per CHANGE (the 10 s status call repeats the aim). */
const aims = (h: Hall): Array<string | number | undefined> => h.autoplays.filter((o) => o.attack).map((o) => o.questTarget?.[0]).filter((a, i, all) => i === 0 || a !== all[i - 1]);
/** The wcids of the creatures that died, in the order they died. */
const diedOrder = (h: Hall): number[] => h.mobs.filter((m) => m.diedAt !== undefined).sort((a, b) => a.diedAt! - b.diedAt!).map((m) => m.wcid);
/** The trace lines of the clearing, without the runner's `[run] <guide> ` prefix. */
const clearingLogs = (logs: string[]): string[] => logs.filter((l) => /clearing blocker/.test(l)).map((l) => l.replace(/^\[run\] G /, ''));

// ------------------------------------------------------------------------------------------------------------------------------------ the loop

describe('a fight held off its target by creatures in the way', () => {
  it('two non-hostile minions in the wedge: each is aimed at and killed, nearest first, then the boss is, and the step passes', async () => {
    const { hall, ports, logs, w } = rig([boss(), guard(0), guard(1)]);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass', classification: null, failure: null });
    // The aim: the boss at the start, the nearest minion, the next, the boss again.
    expect(aims(hall).slice(0, 4)).toEqual([BOSS, 7100, 7101, BOSS]);
    expect(diedOrder(hall)).toEqual([7100, 7101, BOSS]);
    // Traced, once per switch, with the name, the distance and the target.
    expect(clearingLogs(logs)).toEqual([
      `step s0: clearing blocker ${GUARD_NAME} 3.5 m between you and ${BOSS_NAME}`,
      `step s0: clearing blocker ${GUARD_NAME} 5.0 m between you and ${BOSS_NAME}`,
    ]);
    // Held for FIGHT_HELD_MS before the first, far under the stuck limit.
    expect(w.now).toBeLessThan(FIGHT_STUCK_MS);
    expect(hall.attacks).toBe(0);
  });

  it('a held fight with only an NPC in the way still ends fight-stuck, aimed at the boss throughout and with no attack on the NPC', async () => {
    const { hall, ports, logs, w } = rig([boss(), npc()]);
    hall.held = true;
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^fight-stuck: Warden Of The Hall selected for 90 s/);
    expect(w.now).toBeGreaterThanOrEqual(FIGHT_STUCK_MS);
    expect(aims(hall)).toEqual([BOSS]);
    expect(hall.attacks).toBe(0);
    expect(clearingLogs(logs)).toEqual([]);
    expect(hall.mobs.find((m) => m.wcid === 7200)?.diedAt).toBeUndefined();
  });

  it('a creature off the line to the boss, and one behind it, are left alone', async () => {
    const { hall, ports, logs } = rig([boss(), guard(0), guard(5, { dist: 9, bearing: 90 }), guard(6, { dist: 15, bearing: 0 })]);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result, JSON.stringify(rec.failure)).toBe('pass');
    expect(aims(hall).slice(0, 3)).toEqual([BOSS, 7100, BOSS]);
    expect(clearingLogs(logs)).toHaveLength(1);
    expect(diedOrder(hall)).toEqual([7100, BOSS]);
  });

  it('blocker kills are not the quest creature\'s: fight 1 does not end at the first minion, and fight 2 reports ONE kill (the boss), not three', async () => {
    const one = rig([boss(), guard(0), guard(1)]);
    const r1 = await runPlan(planOf([fight(1)]), one.ports, OPTS);
    expect(r1.result, JSON.stringify(r1.failure)).toBe('pass');
    // Had the minions counted, the step would have ended with the boss alive.
    expect(one.hall.mobs.find((m) => m.wcid === BOSS)?.diedAt).toBeDefined();
    expect(aims(one.hall)[aims(one.hall).length - 1]).toBe(BOSS);

    const two = rig([boss(), guard(0), guard(1)]);
    const r2 = await runPlan(planOf([fight(2)]), two.ports, OPTS);
    expect(r2).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(r2.failure?.reason).toMatch(/^nodropper: .*\(1 kill\(s\) so far\)/);
  });

  it('blocker corpses are never looted: the one loot is the boss\'s corpse', async () => {
    const { hall, ports } = rig([boss(), guard(0), guard(1)]);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(hall.loots).toEqual([0x9000]);
  });

  it('a blocker that Auto Fight cannot kill is given up after its own no-progress limit, the next is tried, then the boss again, and the step ends fight-stuck', async () => {
    const { hall, ports, logs, w } = rig([boss(), guard(0, { killMs: Number.POSITIVE_INFINITY }), guard(1, { killMs: Number.POSITIVE_INFINITY })]);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^fight-stuck:/);
    expect(aims(hall).slice(0, 4)).toEqual([BOSS, 7100, 7101, BOSS]);
    expect(logs.some((l) => /gave up on blocker/.test(l))).toBe(true);
    expect(clearingLogs(logs)).toHaveLength(2);
    // Held 12 s, two blockers of 30 s each, then the 90 s clock from the return to the boss.
    expect(w.now).toBeGreaterThan(FIGHT_HELD_MS + 2 * FIGHT_BLOCKER_STUCK_MS + FIGHT_STUCK_MS);
  });

  it(`the count cap holds: of ${FIGHT_BLOCKERS_MAX + 4} minions only ${FIGHT_BLOCKERS_MAX} are fought, and the step ends fight-stuck instead of clearing on`, async () => {
    const mobs = [boss(), ...Array.from({ length: FIGHT_BLOCKERS_MAX + 4 }, (_, n) => guard(n, { dist: 3.2 + n * 0.1, killMs: 5000 }))];
    const { hall, ports, logs } = rig(mobs);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^fight-stuck:/);
    expect(clearingLogs(logs)).toHaveLength(FIGHT_BLOCKERS_MAX);
    expect(hall.mobs.filter((m) => m.diedAt !== undefined)).toHaveLength(FIGHT_BLOCKERS_MAX);
  });

  it('the time cap holds: a blocker whose health keeps moving (never idle) is fought for FIGHT_BLOCKERS_TOTAL_MS and no longer, then the step ends fight-stuck', async () => {
    const wall = guard(0, { killMs: Number.POSITIVE_INFINITY, health: (now) => 1 - (Math.floor(now / 4000) % 50) * 0.01 });
    const { hall, ports, w } = rig([boss(), wall]);
    // The switch back to the boss is the autoplay call after the switch to the blocker.
    let toBlocker = -1;
    let backAt = -1;
    const base = hall.autoplay;
    hall.autoplay = async (o) => {
      if (o.questTarget?.[0] === 7100 && toBlocker < 0) toBlocker = w.now;
      if (o.questTarget?.[0] === BOSS && toBlocker >= 0 && backAt < 0) backAt = w.now;
      return base(o);
    };
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^fight-stuck:/);
    expect(toBlocker).toBeGreaterThan(0);
    expect(backAt - toBlocker).toBeGreaterThanOrEqual(FIGHT_BLOCKERS_TOTAL_MS);
    expect(backAt - toBlocker).toBeLessThan(FIGHT_BLOCKERS_TOTAL_MS + 10_000);
    expect(aims(hall).filter((a) => a === 7100)).toHaveLength(1); // no second go at it after the cap
  });
});

const NO_LOF = 'no line of fire (blocked 1 m along it by a wall)';

// ------------------------------------------------------------------------------------------------------------------------------------ held at once

/** Records every Auto Fight call with the time, so a test reads when the aim first moved off the boss. */
function track(hall: Hall, w: World): { t0: () => number; firstAimAt: (wcid: number) => number | null } {
  let t0 = -1;
  const seen: Array<{ aim: unknown; at: number }> = [];
  const base = hall.autoplay;
  hall.autoplay = async (o) => {
    if (t0 < 0 && o.attack) t0 = w.now;
    seen.push({ aim: o.questTarget?.[0], at: w.now });
    return base(o);
  };
  return { t0: () => t0, firstAimAt: (wcid) => { const f = seen.find((x) => x.aim === wcid); return f ? f.at - t0 : null; } };
}

/** The page's approach watch fed by a simulated run-up: the real ApproachWatch, one reading every 500 ms of `distAt(now)` while Auto Fight is aimed at the boss (as the macro's wait loop reads). */
function withApproach(hall: Hall, w: World, distAt: (now: number) => number, blowAt: (now: number) => number | undefined = () => undefined, reach = 1.58): void {
  let t = 0;
  let fed = 0;
  const watch = new ApproachWatch(() => t);
  hall.approachState = async () => {
    while (fed + 500 <= w.now) {
      fed += 500;
      t = fed;
      if (hall.aimedAt(BOSS)) { const b = blowAt(fed); watch.observe({ guid: 0x9000, dist: distAt(fed), inReach: distAt(fed) <= reach, ...(b !== undefined ? { blowAt: b } : {}) }); }
    }
    t = w.now;
    return watch.state();
  };
}

describe('a held body is cleared as soon as the approach shows it (live run 9, Castle: 21 s lost to the 12 s clock and its windows)', () => {
  /** Run 9's shape: the baron 2.8 m off and out of a 1.58 m reach, two engageable minions between. */
  const castle = (): Mob[] => [boss(), guard(0), guard(1)];
  const control = async (): Promise<number> => {
    const { hall, ports, w } = rig(castle());
    const t = track(hall, w);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result, JSON.stringify(rec.failure)).toBe('pass');
    return t.firstAimAt(7100)!;
  };

  it('out of reach with no progress across the approach checks and an engageable minion between: clearing starts within about 6 s, where the 12 s rule alone gives 12 s or more', async () => {
    const old = await control();
    expect(old).toBeGreaterThanOrEqual(FIGHT_HELD_MS);
    const { hall, ports, w, logs } = rig(castle());
    withApproach(hall, w, () => 2.8);
    const t = track(hall, w);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result, JSON.stringify(rec.failure)).toBe('pass');
    const first = t.firstAimAt(7100)!;
    expect(first).toBeGreaterThanOrEqual(FIGHT_APPROACH_STUCK_MS);
    expect(first).toBeLessThanOrEqual(6000);
    // The rest of the clearing is as before: the second minion, then the boss, killed in order.
    expect(aims(hall).slice(0, 4)).toEqual([BOSS, 7100, 7101, BOSS]);
    expect(diedOrder(hall)).toEqual([7100, 7101, BOSS]);
    expect(logs.some((l) => /held off .* by the approach \(out of reach, no progress for 4 s\)/.test(l))).toBe(true);
  });

  it('out of reach but the distance is shrinking: no early start, the 12 s clock decides exactly as without a reading', async () => {
    const old = await control();
    const { hall, ports, w } = rig(castle());
    let t0 = -1;
    withApproach(hall, w, (now) => 14 - 0.8 * ((now - Math.max(t0, 0)) / 1000));
    const t = track(hall, w);
    const base = hall.autoplay;
    hall.autoplay = async (o) => { if (t0 < 0) t0 = w.now; return base(o); };
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(t.firstAimAt(7100)).toBe(old);
  });

  it('the target is being hit (blows landing every 2 s for 10 s): no early start while they land; four seconds after the last one, not four from the start', async () => {
    const old = await control();
    const { hall, ports, w } = rig(castle());
    const t = track(hall, w);
    // The approach is 2.8 m off, out of the 1.58 m reach, all along; the page's own blow time is what keeps its clock moving (the macro's blowAt).
    withApproach(hall, w, () => 2.8, (now) => (now - t.t0() < 10_000 ? now - 100 : t.t0() + 9900));
    const base = hall.autoplay;
    // The fight's own blow count reaches the loop at the 10 s status call.
    hall.autoplay = async (o) => ({ ...(await base(o)), blows: Math.floor(Math.min(w.now - t.t0(), 10_000) / 2000) });
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result, JSON.stringify(rec.failure)).toBe('pass');
    expect(t.firstAimAt(7100)!).toBeGreaterThanOrEqual(10_000 + FIGHT_APPROACH_STUCK_MS - 1000);
    expect(t.firstAimAt(7100)!).toBeLessThan(old + 10_000);
  });

  it('out of reach with no engageable blocker: no early start; the minion is taken up as soon as it can be engaged, which is still before the 12 s clock', async () => {
    let t0 = -1;
    const refused = (now: number): string | null => (t0 >= 0 && now - t0 >= 8000 ? null : NO_LOF);
    const { hall, ports, w } = rig([boss(), guard(0, { engagesAt: refused })]);
    withApproach(hall, w, () => 2.8);
    const t = track(hall, w);
    const base = hall.autoplay;
    hall.autoplay = async (o) => { if (t0 < 0) t0 = w.now; return base(o); };
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result, JSON.stringify(rec.failure)).toBe('pass');
    const first = t.firstAimAt(7100)!;
    expect(first).toBeGreaterThanOrEqual(8000);
    expect(first).toBeLessThan(FIGHT_HELD_MS);
  });

  it('the fight itself shows progress (the target\'s health moving for 10 s): the approach reading alone does not start the clearing', async () => {
    const mobs = castle();
    const { hall, ports, w } = rig(mobs);
    const t = track(hall, w);
    mobs[0].health = (now) => (now - t.t0() < 10_000 ? 1 - Math.floor(now / 2000) * 0.01 : 0.5);
    hall.approachState = async () => ({ guid: 0x9000, dist: 2.8, inReach: false, stuckMs: 9000, stalls: 0 });
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result, JSON.stringify(rec.failure)).toBe('pass');
    expect(t.firstAimAt(7100)!).toBeGreaterThanOrEqual(10_000 + FIGHT_APPROACH_STUCK_MS - 1000);
  });

  it('a reading about another creature (a minion, or nothing in view) is no reading about the target: exactly the 12 s control', async () => {
    const old = await control();
    for (const guid of [0x9100, 0x1234]) {
      const { hall, ports, w } = rig(castle());
      hall.approachState = async () => ({ guid, dist: 2.8, inReach: false, stuckMs: 9000, stalls: 2 });
      const t = track(hall, w);
      const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
      expect(rec.result, JSON.stringify(rec.failure)).toBe('pass');
      expect(t.firstAimAt(7100), `guid ${guid.toString(16)}`).toBe(old);
    }
  });

  it('the approach reports a stall already (stalls 1) with no distance gained: clearing starts once the fight shows no progress for the same four seconds', async () => {
    const { hall, ports, w } = rig(castle());
    hall.approachState = async () => ({ guid: 0x9000, dist: 2.8, inReach: false, stuckMs: 0, stalls: 1 });
    const t = track(hall, w);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(t.firstAimAt(7100)!).toBeGreaterThanOrEqual(FIGHT_APPROACH_STUCK_MS);
    expect(t.firstAimAt(7100)!).toBeLessThanOrEqual(6000);
  });

  it('the target is within melee reach (a miss is not a wall): no early start, however long the approach shows nothing', async () => {
    const old = await control();
    const { hall, ports, w } = rig(castle());
    hall.approachState = async () => ({ guid: 0x9000, dist: 1.2, inReach: true, stuckMs: 9000, stalls: 2 });
    const t = track(hall, w);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(t.firstAimAt(7100)).toBe(old);
  });

  it('no approach state (an older page, a ranged or caster stance, a failed read): the 12 s clock, as before', async () => {
    const old = await control();
    for (const answer of [null, 'throw'] as const) {
      const { hall, ports, w } = rig(castle());
      hall.approachState = async () => { if (answer === 'throw') throw new Error('no such method: approachState'); return null; };
      const t = track(hall, w);
      const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
      expect(rec.result, JSON.stringify(rec.failure)).toBe('pass');
      expect(t.firstAimAt(7100)).toBe(old);
      expect(t.firstAimAt(7100)!).toBeGreaterThanOrEqual(FIGHT_HELD_MS);
    }
  });

  it('approachHeld and approachStateOf: the rule on its own, and what a page answer must hold to count', () => {
    const s = { guid: 1, dist: 2.8, inReach: false, stuckMs: 0, stalls: 0 };
    expect(approachHeld(null)).toBe(false);
    expect(approachHeld(undefined)).toBe(false);
    expect(approachHeld(s)).toBe(false);
    expect(approachHeld({ ...s, stuckMs: FIGHT_APPROACH_STUCK_MS - 1 })).toBe(false);
    expect(approachHeld({ ...s, stuckMs: FIGHT_APPROACH_STUCK_MS })).toBe(true);
    expect(approachHeld({ ...s, stalls: 1 })).toBe(true);
    expect(approachHeld({ ...s, stuckMs: 99_000, stalls: 3, inReach: true })).toBe(false);
    expect(approachStateOf(s)).toEqual(s);
    expect(approachStateOf(null)).toBeNull();
    expect(approachStateOf('no such method')).toBeNull();
    expect(approachStateOf({ ...s, inReach: 'no' })).toBeNull();
    expect(approachStateOf({ ...s, stuckMs: Number.NaN })).toBeNull();
    expect(approachStateOf({ guid: 1 })).toBeNull();
  });
});

describe('only what Auto Fight can engage is a blocker (live run 8, Castle: 62 s lost on two creatures it would not fight)', () => {
  /** Two engageable minions holding the body, and two more nearby that the routine would log "not engaging ... no line of fire" for and that hold nothing. */
  const castle = (): Mob[] => [boss(), guard(0), guard(1), guard(5, { dist: 3, bearing: 20, engagesAt: () => NO_LOF, inWay: false }), guard(6, { dist: 3.2, bearing: 340, engagesAt: () => NO_LOF, inWay: false })];

  it('after the second kill the aim goes back to the baron within seconds and the two unengageable creatures are never aimed at', async () => {
    const { hall, ports, w } = rig(castle());
    const aimedAt: Array<{ wcid: unknown; at: number }> = [];
    const base = hall.autoplay;
    hall.autoplay = async (o) => { if (o.attack) aimedAt.push({ wcid: o.questTarget?.[0], at: w.now }); return base(o); };
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result, JSON.stringify(rec.failure)).toBe('pass');
    expect(aims(hall)).toEqual([BOSS, 7100, 7101, BOSS]);
    expect(diedOrder(hall)).toEqual([7100, 7101, BOSS]);
    const second = hall.mobs.find((m) => m.wcid === 7101)!.diedAt!;
    const back = aimedAt.filter((a) => a.wcid === BOSS && a.at >= second)[0]!.at;
    expect(back - second).toBeLessThan(5000); // main: 2 x 30 s on the two it would not fight, then back
  });

  it('a page that gives no engage verdict (an older build) keeps the old behaviour: the next blocker straight after the first', async () => {
    const { hall, ports } = rig([boss(), guard(0), guard(1)]);
    hall.verdicts = false;
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result, JSON.stringify(rec.failure)).toBe('pass');
    expect(aims(hall).slice(0, 4)).toEqual([BOSS, 7100, 7101, BOSS]);
  });

  it('a blocker the routine stops engaging after it was aimed at is dropped at once, not after its 30 s clock; a refusal that passes does not shut it out: it is picked again and killed', async () => {
    let aimedAt = -1;
    // Refused from 2 s to 6 s after the first aim (the edge of its reach), engageable before and after.
    const flaky = guard(0, { engagesAt: (now) => (aimedAt >= 0 && now >= aimedAt + 2000 && now < aimedAt + 6000 ? NO_LOF : null) });
    const { hall, ports, logs, w } = rig([boss(), flaky]);
    let droppedBack = -1;
    const base = hall.autoplay;
    hall.autoplay = async (o) => {
      if (o.questTarget?.[0] === 7100 && aimedAt < 0) aimedAt = w.now;
      if (o.questTarget?.[0] === BOSS && aimedAt >= 0 && droppedBack < 0) droppedBack = w.now;
      return base(o);
    };
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result, JSON.stringify(rec.failure)).toBe('pass');
    expect(logs.some((l) => /dropped blocker Hall Attendant: Auto Fight will not engage it \(no line of fire \(blocked 1 m along it by a wall\)\)/.test(l))).toBe(true);
    expect(logs.some((l) => /gave up on blocker/.test(l))).toBe(false);
    expect(aims(hall).slice(0, 5)).toEqual([BOSS, 7100, BOSS, 7100, BOSS]);
    expect(clearingLogs(logs)).toHaveLength(2);
    expect(droppedBack - aimedAt).toBeLessThan(5000);
    expect(FIGHT_BLOCKER_STUCK_MS).toBeGreaterThan(5000);
    expect(diedOrder(hall)).toEqual([7100, BOSS]);
  });

  it('a blocker that stays refused is dropped once and not picked again: the step ends fight-stuck as before', async () => {
    let aimedAt = -1;
    const refused = guard(0, { engagesAt: (now) => (aimedAt >= 0 && now >= aimedAt + 2000 ? NO_LOF : null) });
    const { hall, ports, w } = rig([boss(), refused]);
    const base = hall.autoplay;
    hall.autoplay = async (o) => { if (o.questTarget?.[0] === 7100 && aimedAt < 0) aimedAt = w.now; return base(o); };
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(aims(hall)).toEqual([BOSS, 7100, BOSS]);
  });
});

describe('clearing, bounded by its own clocks', () => {
  it('F1: a blocker taking blows is not given up: 50 s to kill, no health reading, a rising blow count, and the blocker dies instead of being skipped', async () => {
    const { hall, ports, logs } = rig([boss(), guard(0, { killMs: 50_000 })]);
    hall.blowEveryMs = 5000; // read at Auto Fight's 10 s status call
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result, JSON.stringify(rec.failure) + logs.filter((l) => /step s0/.test(l)).join('\n')).toBe('pass');
    expect(logs.some((l) => /gave up on blocker/.test(l))).toBe(false);
    expect(diedOrder(hall)).toEqual([7100, BOSS]);
  });

  it('F1 control: the same blocker with no blow count is given up after its 30 s', async () => {
    const { hall, ports, logs } = rig([boss(), guard(0, { killMs: 50_000 })]);
    await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(logs.some((l) => /gave up on blocker/.test(l))).toBe(true);
    expect(hall.mobs.find((m) => m.wcid === 7100)?.diedAt).toBeUndefined();
  });

  it('F3: the boss staying the selected target while a blocker is fought does not end the step as fight-stuck at 90 s: a 100 s blocker (always nearer) is still cleared and the boss killed', async () => {
    const wall = guard(0, { killMs: 100_000 });
    const { hall, ports, w } = rig([boss(), wall]);
    hall.stickyBoss = true;
    // The blocker's own clock needs progress for 100 s: the body closes on it a metre every 25 s.
    let t0 = -1;
    const base = hall.objectsNear;
    hall.objectsNear = async () => {
      if (t0 < 0 && hall.autoplays.some((o) => o.questTarget?.[0] === 7100)) t0 = w.now;
      if (t0 >= 0) wall.dist = Math.max(0.5, 3.5 - Math.floor((w.now - t0) / 25_000));
      return base();
    };
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result, JSON.stringify(rec.failure)).toBe('pass');
    expect(diedOrder(hall)).toEqual([7100, BOSS]);
    expect(w.now).toBeGreaterThan(FIGHT_STUCK_MS); // it went past the point where the target's own clock would have ended it
  });

  it('F5: every fight\'s default budget carries the clearing allowance', () => {
    const plain = defaultGuideTimeoutMs(planOf([shard('navto npc 1')]));
    const withFight = defaultGuideTimeoutMs(planOf([fightLoot(3)]));
    // The same action count, so the difference is the fight's own term: engage and escalation windows, the clearing, and a kill's budget each.
    expect(FIGHT_BLOCKERS_S).toBe(FIGHT_BLOCKERS_TOTAL_MS / 1000);
    expect(withFight - plain).toBe((80 + FIGHT_BLOCKERS_S + 60 * 3) * 1000);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------ the pick

describe('pickBlockers', () => {
  const obj = (o: Partial<NearObject> & { guid: number }): NearObject => ({ name: GUARD_NAME, kind: 'monster', dist: 4, bearing: 0, dz: 0, clearable: true, ...o });
  const target = { wcid: BOSS, name: BOSS_NAME };
  const boss0 = obj({ guid: 1, name: BOSS_NAME, wcid: BOSS, dist: 12, clearable: true });
  const pick = (list: NearObject[], skip: number[] = []): number[] => pickBlockers(list, target, new Set(skip)).map((b) => b.guid);

  it('a sleeping or lying creature (alive, so not dying) on the line is a blocker, as an awake one is', () => {
    expect(pick([boss0, obj({ guid: 2, dist: 5 })])).toEqual([2]);
  });
  it('nearest the body first, and aimed by weenie class id when it has one, else by name', () => {
    const got = pickBlockers([boss0, obj({ guid: 2, dist: 7, wcid: 5 }), obj({ guid: 3, dist: 4 })], target, new Set());
    expect(got.map((b) => [b.guid, b.aim])).toEqual([[3, GUARD_NAME], [2, 5]]);
  });
  it('not clearable (an NPC, a vendor, a pet, a player), dying, skipped, the target\'s own kind by class id or by name, and another floor are all left out', () => {
    expect(pick([boss0, obj({ guid: 2, clearable: false, kind: 'npc' }), obj({ guid: 3, dying: true }), obj({ guid: 4 }), obj({ guid: 5, wcid: BOSS }), obj({ guid: 6, name: BOSS_NAME }), obj({ guid: 7, dz: 9 })], [4])).toEqual([]);
  });
  it('off the line (more than the line distance) and behind the target are left out; just off the line and just in front of the target are kept', () => {
    expect(pick([boss0, obj({ guid: 2, dist: 8, bearing: 90 })])).toEqual([]);
    expect(pick([boss0, obj({ guid: 3, dist: 14, bearing: 0 })])).toEqual([]);
    expect(pick([boss0, obj({ guid: 4, dist: 8, bearing: 20 }), obj({ guid: 5, dist: 7, bearing: 5 })])).toEqual([5, 4]);
  });
  it('a creature Auto Fight\'s own engage rule refuses is left out, one it engages or could not judge is kept', () => {
    expect(pick([boss0, obj({ guid: 2, engages: false, notEngaging: NO_LOF }), obj({ guid: 3, engages: true }), obj({ guid: 4 })])).toEqual([3, 4].sort((a, b) => a - b));
  });
  it('F4: a creature on the line beyond the engage reach is not picked (Auto Fight would be refused it); at the reach it is', () => {
    expect(FIGHT_BLOCKER_REACH_M).toBe(8);
    expect(pick([boss0, obj({ guid: 2, dist: FIGHT_BLOCKER_REACH_M + 1, bearing: 0 })])).toEqual([]);
    expect(pick([boss0, obj({ guid: 3, dist: FIGHT_BLOCKER_REACH_M, bearing: 0 })])).toEqual([3]);
    // Within the body's reach it is picked whatever the line (it holds the body itself).
    expect(pick([boss0, obj({ guid: 4, dist: FIGHT_BLOCKER_BODY_M, bearing: 180 })])).toEqual([4]);
  });
  it('within the body\'s reach counts whatever the line, with the target in view or not', () => {
    expect(pick([boss0, obj({ guid: 2, dist: FIGHT_BLOCKER_BODY_M, bearing: 180 })])).toEqual([2]);
    expect(pick([obj({ guid: 2, dist: 2, bearing: 180 }), obj({ guid: 3, dist: 8, bearing: 0 })])).toEqual([2]);
  });
  it('an object with no bearing is judged by the body\'s reach alone', () => {
    expect(pick([boss0, obj({ guid: 2, dist: 8, bearing: undefined }), obj({ guid: 3, dist: 2, bearing: undefined })])).toEqual([3]);
  });
});

describe('the blocker bookkeeping', () => {
  it('KillTally.setAside: target deaths read while aimed at a blocker are not the quest creature\'s, across a restart of the count and a pause', () => {
    const t = new KillTally();
    t.reading(1); // a quest kill
    t.setAside(true);
    t.reading(3); // two blockers
    t.setAside(false);
    expect(t.died).toBe(1);
    expect(t.kills).toBe(1);
    expect(t.blockerKills).toBe(2);
    t.setAside(true);
    t.reading(0); // the count restarted from zero (Auto Fight stopped itself) ...
    t.reading(1); // ... and a blocker died after it
    t.setAside(false);
    expect(t.died).toBe(1);
    t.paused(2); // paused with one more death (a quest one) since the last reading
    expect(t.died).toBe(2);
    expect(t.kills).toBe(2);
  });
  it('FightProgress.restart counts the stuck clock afresh', () => {
    const p = new FightProgress(0);
    p.reading(1000, true, { targetDist: 10, targetHealth: 1 });
    expect(p.stuckMs(20_000)).toBe(19_000);
    p.restart(20_000);
    expect(p.stuckMs(25_000)).toBe(5000);
  });
  it('BlockerClock: only a blow, a health change on the selected blocker, or a nearer step is progress', () => {
    const c = new BlockerClock(0, 5);
    c.reading(10_000, 5, false, 0.5);
    c.reading(20_000, 5, true, 1);
    c.reading(25_000, 5, true, 1);
    expect(c.idleMs(26_000)).toBe(26_000); // unselected readings and a first health reading are no progress
    c.reading(27_000, 5, true, 0.9);
    expect(c.idleMs(28_000)).toBe(1000);
    c.reading(30_000, 3.9, true, 0.9);
    expect(c.idleMs(31_000)).toBe(1000);
    c.blows(40_000, 1);
    expect(c.idleMs(41_000)).toBe(1000);
  });
});

describe('what the page tells the executor', () => {
  it('withEngage: a null verdict engages, a string refuses with its reason, a missing entry or a non-record answer is unknown', () => {
    const objs = [{ guid: 1 }, { guid: 2 }, { guid: 3 }];
    expect(withEngage(objs, { '1': null, '2': NO_LOF })).toEqual([{ guid: 1, engages: true }, { guid: 2, engages: false, notEngaging: NO_LOF }, { guid: 3 }]);
    expect(withEngage(objs, null)).toEqual(objs);
    expect(withEngage(objs, [1, 2])).toEqual(objs);
  });

  it('objectsOf carries the bearing and the clearable verdict, and leaves them off when the page gave none', () => {
    const got = objectsOf({ nearby: [{ guid: 1, name: 'A', kind: 'monster', dist: 3, bearing: 45, clearable: true }, { guid: 2, name: 'B', kind: 'npc', dist: 4 }] });
    expect(got).toEqual([{ guid: 1, name: 'A', kind: 'monster', dist: 3, bearing: 45, clearable: true }, { guid: 2, name: 'B', kind: 'npc', dist: 4 }]);
  });

  it('the page marks a creature clearable when it is alive and attackable on its own flag: a sleeping one too, a dying one, an NPC, a pet, a player and a vendor not', () => {
    class PetHost extends FakeHost { pets = new Set<number>(); petOwner = (g: number): number => (this.pets.has(g) ? 0x50000007 : 0); }
    const host = new PetHost();
    const api = new AgentApi(host);
    const CREATURE = 0x10, ATTACKABLE = 0x10, PLAYER = 0x8, VENDOR = 0x200;
    const add = (guid: number, name: string, flags: number, x: number): void => { host.add({ guid, name, itemType: CREATURE, objectDescFlags: flags, x: 80 + x, y: 24 }); };
    add(0x80007001, 'Sleeper', ATTACKABLE, 1); // the client has it in its Sleeping motion: isDying (the Dead motion only) is false for it
    add(0x80007002, 'Dying', ATTACKABLE, 2); host.dying.add(0x80007002);
    add(0x80007003, 'Steward', 0, 3);
    add(0x80007004, 'Pet', ATTACKABLE, 4); host.pets.add(0x80007004);
    add(0x80007005, 'Someone', ATTACKABLE | PLAYER, 5);
    add(0x80007006, 'Merchant', ATTACKABLE | VENDOR, 6);
    const seen = new Map(api.nearby(40).map((o) => [o.name, o]));
    expect(seen.get('Sleeper')?.clearable).toBe(true);
    expect(seen.get('Sleeper')?.dying).toBeUndefined();
    for (const n of ['Dying', 'Steward', 'Pet', 'Someone', 'Merchant']) expect(seen.get(n)?.clearable, n).toBeUndefined();
    expect(seen.get('Dying')?.dying).toBe(true);
  });
});
