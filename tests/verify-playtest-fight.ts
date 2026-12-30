/**
 * Strict playtest step 6: the `fight` / `fightLoot` loop of the executor (tools/playtest/executor.ts runFight) and the kit the runner picks (tools/playtest/fight.ts),
 * against a fake shard and a fake agent on a fake clock. No browser, no server, no daemon. Each test pins one rule of the loop: where the item drops, what the cap
 * does, how a death and a missing weapon are classified, that Auto Fight is turned off on every way out, and that Auto Fight's kill count is summed across pauses.
 */
import type { WalkHooks } from '../tools/playtest/runner-core.js';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runPlan, defaultGuideTimeoutMs, TRAVEL_BUDGET_CAP_S, type ExecOptions, type ExecPorts } from '../tools/playtest/executor.ts';
import {
  isRemainsOf, decideKit, engageRefusal, FIGHT_WALKIN_MAX, FIGHT_WALKIN_WITHIN_M, FIGHT_BLOCKERS_TOTAL_MS, FIGHT_ENGAGE_MS, FIGHT_ESCALATED_ENGAGE_MS, FIGHT_OFF_RETRY_MS, FIGHT_PROGRESS_WINDOW_MS, FIGHT_SCENE_WAIT_MS, FIGHT_STUCK_MS, FIGHT_STUCK_NEAR_M, FightProgress, itemMatch, planHasFight, KIT_TABLE, kitGiveVerbs, kitOptions, KillTally, parseTrainedSkills, pickKit, type FightScene,
} from '../tools/playtest/fight.ts';
import type { Action, Plan, PlannedStep } from '../tools/playtest/planner.ts';
import { SenderUnavailable, ShardTimeout, type ReplyStatus, type ShardResult } from '../tools/playtest/shard-control.ts';
import { sceneOf } from '../tools/playtest/session.ts';
import { buildReport, renderSummary } from '../tools/playtest/report.ts';

const res = (verb: string, status: ReplyStatus, reason: string | null = null, kv: Record<string, string> = {}): ShardResult => ({ seq: 'g1', verb, status, reason, kv, lines: [] });

const GOLEM = 12698;
const ITEM = 12709;
const GOLEM_NAME = 'Sparring Golem';
const TOKEN_NAME = 'Academy Token';
const NAMES: Record<number, string> = { [GOLEM]: GOLEM_NAME, [ITEM]: TOKEN_NAME };
const weenieName = (w: number): string | null => NAMES[w] ?? null;

class World {
  now = 0;
  sent: string[] = [];
  done = new Set<string>();
  inv = new Map<string, number>();
  reloads: string[] = [];
  onReload: (() => void) | null = null;
  reloadReply: ShardResult = res('reload', 'OK');
  /** How `give` answers: it puts the item in the pack (`ok`), is refused (`err`), or says OK and gives nothing (`noop`). */
  giveMode: 'ok' | 'err' | 'noop' = 'ok';
  call = async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
    this.sent.push([verb, ...args].join(' '));
    const a = args.map(String);
    switch (verb) {
      case 'reset': this.done.clear(); return res('reset', 'OK');
      case 'track': case 'goto': case 'navto': return res(verb, 'OK');
      case 'give':
        if (this.giveMode === 'err') return res('give', 'ERR', 'noweenie');
        if (this.giveMode === 'noop') return res('give', 'OK');
        this.inv.set(a[0], (this.inv.get(a[0]) ?? 0) + Number(a[1] ?? 1));
        if (a[0] === String(ITEM)) this.done.add('s0'); // the step's hasItem leaf is true once the item is in the pack
        return res('give', 'OK');
      case 'reload': this.reloads.push(a.join(' ')); this.onReload?.(); return this.reloadReply;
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

/** One corpse that appears in the scene at `at` ms; `drops` puts the quest item in the pack when it is looted; `visible: false` keeps it out of the scene (Auto Fight still counts the kill). */
interface Kill { at: number; guid: number; drops?: boolean; visible?: boolean; /** The server credits the step when this kill is seen (a kill-quest stamp). */ credit?: boolean }

class Agent {
  calls: string[] = [];
  autoplays: Array<{ attack: boolean; nav: boolean; questTarget?: Array<string | number> }> = [];
  loots: Array<{ container: number; match: string }> = [];
  equips: Array<{ item: string; slot?: string }> = [];
  kills: Kill[] = [];
  /** Corpses lying there before the fight starts. */
  oldCorpses: Array<{ guid: number; name: string }> = [];
  /** When the creature is first the selected target (null: never). */
  targetFrom: number | null = 0;
  deadAt: number | null = null;
  noWeapon = false;
  equipOk = true;
  /** How the fought creature's remains are named. */
  remains = 'Corpse of';
  lootThrows = false;
  sceneAnswer: 'ok' | 'null' | 'throw' = 'ok';
  /** The target's distance and health as the observe answer gives them (null: not given), by the fake clock. */
  targetDist: ((now: number) => number) | null = null;
  targetHealth: ((now: number) => number) | null = null;
  /** Blows landed since Auto Fight was started, by the fake clock (null: the answer carries no count). */
  blows: ((now: number) => number) | null = null;
  /** The live creatures the page lists near the body, by the fake clock (null: the port is absent). */
  near: ((now: number) => Array<{ name: string; kind: string; dying?: boolean }>) | null = null;
  private running = false;
  private startedAt = 0;
  constructor(private readonly w: World) {
    // The port exists only when a test gives `near` (an agent without it cannot tell whether the creature is there).
    Object.defineProperty(this, 'creaturesNear', { get: () => (this.near === null ? undefined : async () => this.near!(this.w.now)), enumerable: true });
  }

  /** Kills since Auto Fight was last started from off. */
  private died(): number { return this.running ? this.kills.filter((k) => k.at > this.startedAt && k.at <= this.w.now).length : 0; }
  private lastFinal = 0;

  walkTo = async () => ({ ok: true, text: 'arrived' });
  use = async () => ({ ok: true, text: 'done' });
  give = async () => ({ ok: true, text: 'done' });
  attack = async () => ({ ok: true, text: 'done' });
  waitChat = async () => ({ ok: true, text: '' });
  travel = async () => ({ ok: true, text: 'arrived', reason: null, elapsedMs: 1 });
  pickUp = async () => ({ ok: true, text: 'ok' });
  characterSheet = async () => '';
  autoplay = async (o: { attack: boolean; nav: boolean; questTarget?: Array<string | number> }): Promise<{ ok: boolean; stopReason?: string; targetDied?: number; blows?: number; message?: string }> => {
    this.autoplays.push(o);
    this.calls.push(`autoplay ${o.attack ? 'attack' : 'off'}${o.nav ? '+nav' : ''}`);
    const on = o.attack || o.nav;
    if (!on) {
      const targetDied = this.died();
      this.running = false;
      this.lastFinal = targetDied;
      return { ok: true, stopReason: this.deadAt !== null && this.w.now >= this.deadAt ? 'died' : 'player', targetDied };
    }
    if (this.noWeapon) return { ok: false, stopReason: 'no-weapon', message: 'no weapon' };
    if (this.deadAt !== null && this.w.now >= this.deadAt) return { ok: false, stopReason: 'died', message: 'you died' };
    if (!this.running) { this.running = true; this.startedAt = this.w.now; }
    return { ok: true, targetDied: this.died(), ...(this.blows ? { blows: this.blows(this.w.now) } : {}) };
  };
  loot = async (container: number, match: string): Promise<{ ok: boolean; taken?: number[]; message?: string; unnamed?: number; notTried?: string[] }> => {
    this.calls.push(`loot ${container} ${match}`);
    this.loots.push({ container, match });
    if (this.lootThrows) throw new Error('loot exploded');
    const k = this.kills.find((x) => x.guid === container);
    if (k?.drops) { this.w.inv.set(String(ITEM), 1); this.w.done.add('s0'); return { ok: true, taken: [999] }; }
    return { ok: true, taken: [] };
  };
  scene = async (): Promise<FightScene | null> => {
    if (this.sceneAnswer === 'throw') throw new Error('page gone');
    if (this.sceneAnswer === 'null') return null;
    const now = this.w.now;
    if (this.kills.some((k) => k.credit && k.at <= now)) this.w.done.add('s0');
    return {
      dead: this.deadAt !== null && now >= this.deadAt,
      targetName: this.targetFrom !== null && now >= this.targetFrom ? GOLEM_NAME : null,
      ...(this.targetDist ? { targetDist: this.targetDist(now) } : {}),
      ...(this.targetHealth ? { targetHealth: this.targetHealth(now) } : {}),
      corpses: [
        ...this.oldCorpses,
        ...this.kills.filter((k) => k.visible !== false && k.at <= now).map((k) => ({ guid: k.guid, name: `${this.remains} ${GOLEM_NAME}` })),
      ],
    };
  };
  equip = async (item: string, slot?: string): Promise<{ ok: boolean; text: string }> => {
    this.calls.push(`equip ${item}${slot ? ` ${slot}` : ''}`);
    this.equips.push({ item, ...(slot !== undefined ? { slot } : {}) });
    return this.equipOk ? { ok: true, text: 'wielded' } : { ok: false, text: 'cannot wield' };
  };
}

function rig(): { w: World; agent: Agent; ports: ExecPorts } {
  const w = new World();
  const agent = new Agent(w);
  const ports: ExecPorts = { control: w, agent, log: () => undefined, now: () => w.now, sleep: async (ms) => { w.now += ms; }, dumpFailure: async () => null };
  return { w, agent, ports };
}

const shard = (verb: string): Action => ({ kind: 'shard', verb });
const SETUP: Action[] = [shard('reset quests G'), shard('reset inv'), shard('track G'), shard('goto step G s0')];
const stepOf = (id: string, actions: Action[]): PlannedStep => ({
  id, idx: 0, mode: 'real', optional: false, actions,
  pre: { kind: 'step', guideId: 'G', stepId: id, state: 'notdone' }, post: { kind: 'step', guideId: 'G', stepId: id, state: 'done' },
});
const planOf = (actions: Action[]): Plan => ({
  guideId: 'G', tier: 'A', mode: 'full', notes: [], setup: SETUP, steps: [{ ...stepOf('s0', actions), idx: 0 }], final: { kind: 'guide', guideId: 'G', state: 'complete' },
});
const fightLoot = (cap: number): Action => ({ kind: 'fightLoot', creature: GOLEM, item: ITEM, cap });
const fight = (count: number): Action => ({ kind: 'fight', creature: GOLEM, count });
const OPTS: ExecOptions = { strict: true, retries: 0, weenieName };
const lastAutoplay = (a: Agent) => a.autoplays[a.autoplays.length - 1];
const afterSetup = (w: World): string[] => w.sent.slice(w.sent.indexOf('goto step G s0') + 1);

// ------------------------------------------------------------------------------------------------------------------------------------ the loop

describe('fightLoot', () => {
  it('the item drops on the first kill: Auto Fight is paused for the loot, the exact name is matched, the shard confirms, and Auto Fight ends off', async () => {
    const { w, agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 0x80001, drops: true }];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'pass', classification: null, failure: null });
    expect(agent.calls).toEqual(['autoplay attack', 'autoplay off', `loot ${0x80001} ^Academy Token$`, 'autoplay off']);
    expect(agent.autoplays[0]).toEqual({ attack: true, nav: false, questTarget: [GOLEM] });
    expect(lastAutoplay(agent)).toEqual({ attack: false, nav: false });
    expect(w.inv.get(String(ITEM))).toBe(1);
    expect(afterSetup(w).filter((l) => /^(goto|give|spawn|stamp|kill|regen|reset|track) /.test(l))).toEqual([]);
    expect(afterSetup(w)).toContain(`assert item ${ITEM} >=1`);
  });

  it('a 30% item that drops on the third kill: two empty corpses resume Auto Fight, the third is looted, one resume per empty corpse', async () => {
    const { agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 1 }, { at: 12_000, guid: 2 }, { at: 20_000, guid: 3, drops: true }];
    const rec = await runPlan(planOf([fightLoot(12)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(agent.loots.map((l) => l.container)).toEqual([1, 2, 3]);
    expect(agent.calls.filter((c) => c === 'autoplay attack')).toHaveLength(3); // the start and one resume after each empty corpse
    expect(agent.calls.filter((c) => c === 'autoplay off')).toHaveLength(4); // a pause for each of the three loots, and the finally
    expect(agent.calls[agent.calls.length - 1]).toBe('autoplay off');
  });

  it('the cap exhausted without the item is strict:notdropped after exactly cap corpses were looted, and Auto Fight ends off', async () => {
    const { agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 1 }, { at: 12_000, guid: 2 }, { at: 20_000, guid: 3 }];
    const rec = await runPlan(planOf([fightLoot(2)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^notdropped: 2 kill\(s\) of Sparring Golem \(cap 2\)/);
    expect(agent.loots.map((l) => l.container)).toEqual([1, 2]);
    expect(lastAutoplay(agent)).toEqual({ attack: false, nav: false });
  });

  it('death is content:died, and Auto Fight ends off', async () => {
    const { agent, ports } = rig();
    agent.deadAt = 6000;
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'content' });
    expect(rec.failure?.reason).toMatch(/^died: /);
    expect(lastAutoplay(agent)).toEqual({ attack: false, nav: false });
  });

  it('death noticed by the pause that precedes a loot is content:died too', async () => {
    const { agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 1 }];
    agent.targetFrom = null; // the death is read from Auto Fight's pause reply, not from the scene
    agent.deadAt = 4000;
    agent.scene = async () => ({ dead: false, targetName: null, corpses: [{ guid: 1, name: `Corpse of ${GOLEM_NAME}` }] });
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'content' });
    expect(rec.failure?.reason).toMatch(/^died: /);
    expect(agent.loots).toEqual([]);
  });

  it('no-weapon is a setup failure, named as such', async () => {
    const { agent, ports } = rig();
    agent.noWeapon = true;
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'setup' });
    expect(rec.failure?.reason).toMatch(/^no-weapon: /);
    expect(lastAutoplay(agent)).toEqual({ attack: false, nav: false });
  });

  it('fight-stuck: the golem stays the selected target, nothing is killed, its health and distance never change: a runner failure after FIGHT_STUCK_MS, Auto Fight ends off', async () => {
    const { w, agent, ports } = rig();
    agent.targetDist = () => 6.2; // pressed against the NPC, the golem behind him
    agent.targetHealth = () => 1;
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason, JSON.stringify(rec.failure)).toMatch(/^fight-stuck: Sparring Golem selected for 90 s with no blow landed, no kill, no change to its health and no nearer to it \(0 kill\(s\) so far\).*\(6\.2 m off\)/);
    expect(w.now).toBeGreaterThanOrEqual(FIGHT_STUCK_MS);
    expect(w.now).toBeLessThan(FIGHT_STUCK_MS + 30_000);
    expect(lastAutoplay(agent)).toEqual({ attack: false, nav: false });
  });

  it('F10: a target that stays selected for 30 s at a constant distance with no blow escalates to Attack plus Nav at about FIGHT_ENGAGE_MS, long before the 90 s stuck rule', async () => {
    const { w, agent, ports } = rig();
    agent.targetDist = () => 6.2; // the engage filter refused it (no line of fire): selected, never fought
    agent.targetHealth = () => 1;
    agent.blows = () => 0;
    // 300 ms of latency per scene read: with exact 2 s polls nodropper (escalation + 60 s) and fight-stuck (90 s) tie and fight-stuck wins on statement order, which would hide
    // whether the post-escalation `escalated ||` in the loop is doing its job. With latency a loop that lets progress alone decide ends as strict nodropper instead.
    const realScene = agent.scene;
    agent.scene = async () => { w.now += 300; return realScene(); };
    const navAt: number[] = [];
    const base = agent.autoplay;
    agent.autoplay = async (o) => { if (o.nav) navAt.push(w.now); return base(o); };
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(navAt.length).toBeGreaterThan(0);
    // Escalation: no progress since the first reading (a first distance counts as a step), so nav goes on within the engage window plus the progress window plus a poll or two.
    expect(navAt[0]).toBeGreaterThan(FIGHT_ENGAGE_MS);
    expect(navAt[0]).toBeLessThanOrEqual(FIGHT_ENGAGE_MS + FIGHT_PROGRESS_WINDOW_MS + 6000);
    expect(navAt[0]).toBeLessThan(FIGHT_ENGAGE_MS + 2 * FIGHT_PROGRESS_WINDOW_MS);
    expect(navAt[0]).toBeLessThan(FIGHT_STUCK_MS);
    // Selection counts again once escalated, so a held character still ends as the runner's fight-stuck, not as the drop table's nodropper.
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^fight-stuck:/);
  });

  it('F10 control: a target taking a blow every 5 s keeps counting as engaged: no escalation to nav while it is fought', async () => {
    const { agent, ports } = rig();
    agent.targetDist = () => 1.2;
    agent.targetHealth = () => 1; // the bar never reads a change
    agent.blows = (now) => Math.floor(now / 5000); // read at the start, at the 10 s status call and at an escalation (not at every 2 s poll)
    agent.kills = [{ at: 100_000, guid: 0x80001, drops: true }];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, guideTimeoutMs: 900_000 });
    expect(rec).toMatchObject({ result: 'pass' });
    expect(agent.autoplays.some((o) => o.nav), JSON.stringify(agent.autoplays)).toBe(false);
  });

  it('F10 control: a health that moves keeps counting as engaged with no blow count at all', async () => {
    const { agent, ports } = rig();
    agent.targetDist = () => 1.2;
    agent.targetHealth = (now) => 1 - Math.floor(now / 4000) * 0.01;
    agent.kills = [{ at: 80_000, guid: 0x80001, drops: true }];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, guideTimeoutMs: 900_000 });
    expect(rec).toMatchObject({ result: 'pass' });
    expect(agent.autoplays.some((o) => o.nav)).toBe(false);
  });

  it('no fight-stuck while the fight makes progress: a distance that closes, or a health that moves, each inside FIGHT_STUCK_MS, then the kill and the loot', async () => {
    const { agent, ports } = rig();
    agent.targetDist = (now) => 20 - Math.floor(now / 60_000) * 2 * FIGHT_STUCK_NEAR_M; // 2 m nearer a minute
    agent.targetHealth = (now) => 1 - Math.floor(now / 50_000) * 0.1;
    agent.kills = [{ at: 400_000, guid: 0x80001, drops: true }];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, guideTimeoutMs: 900_000 });
    expect(rec).toMatchObject({ result: 'pass', classification: null, failure: null });
  });

  it('F7: no fight-stuck while blows land: the target stays 6.2 m off at a health that never reads, but a blow lands every 20 s', async () => {
    const { agent, ports } = rig();
    agent.targetDist = () => 1.2; // in reach: the distance is no progress to measure
    agent.targetHealth = () => 1; // and its health reads the same (a blow that did not move the bar)
    agent.blows = (now) => Math.floor(now / 20_000);
    agent.kills = [{ at: 300_000, guid: 0x80001, drops: true }];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, guideTimeoutMs: 900_000 });
    expect(rec.failure?.reason ?? '', JSON.stringify(rec.failure)).not.toMatch(/fight-stuck/);
    expect(rec).toMatchObject({ result: 'pass' });
  });

  it('F7 control: the same fight with no blow count is stuck after FIGHT_STUCK_MS', async () => {
    const { agent, ports } = rig();
    agent.targetDist = () => 1.2;
    agent.targetHealth = () => 1;
    agent.kills = [{ at: 300_000, guid: 0x80001, drops: true }];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, guideTimeoutMs: 900_000 });
    expect(rec.failure?.reason ?? '').toMatch(/^fight-stuck:/);
  });

  it('no fight-stuck when the observe answer gives no distance or health (nothing to measure): the old rules decide', async () => {
    const { agent, ports } = rig();
    agent.kills = [{ at: 150_000, guid: 0x80001, drops: true }];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, guideTimeoutMs: 900_000 });
    expect(rec.failure?.reason ?? '').not.toMatch(/fight-stuck/);
  });

  it('nothing engaged: Attack only for 20 s, then Attack plus Nav, then nodropper (strict) after the 60 s escalation window', async () => {
    const { w, agent, ports } = rig();
    agent.targetFrom = null;
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^nodropper: no Sparring Golem found or engaged within 80 s/);
    expect(agent.autoplays[0]).toEqual({ attack: true, nav: false, questTarget: [GOLEM] });
    const firstNav = agent.autoplays.findIndex((o) => o.nav);
    expect(firstNav).toBeGreaterThan(0);
    expect(agent.autoplays.slice(0, firstNav).every((o) => o.attack && !o.nav)).toBe(true); // Attack only until the escalation (the 10 s status reads repeat the same options)
    expect(agent.autoplays[firstNav]).toEqual({ attack: true, nav: true, questTarget: [GOLEM] });
    expect(lastAutoplay(agent)).toEqual({ attack: false, nav: false });
    expect(w.now).toBeGreaterThanOrEqual(FIGHT_ENGAGE_MS + FIGHT_ESCALATED_ENGAGE_MS);
    expect(w.now).toBeLessThan(FIGHT_ENGAGE_MS + FIGHT_ESCALATED_ENGAGE_MS + 30_000);
  });

  it('a creature engaged only after the escalation is fought and the item looted', async () => {
    const { agent, ports } = rig();
    agent.targetFrom = 30_000;
    agent.kills = [{ at: 40_000, guid: 7, drops: true }];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(agent.autoplays.some((o) => o.nav)).toBe(true);
    expect(agent.autoplays[0].nav).toBe(false);
  });

  it('an item already in the pack is not fought for: no Auto Fight call at all, and the step says why', async () => {
    const { w, agent, ports } = rig();
    w.inv.set(String(ITEM), 1);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, stepMs: 3000 });
    expect(agent.calls.filter((c) => c.startsWith('autoplay'))).toEqual([]);
    expect(rec.steps[0].actions.join('\n')).toContain('skipped (already held)');
  });

  it('corpses already on the ground when the fight starts are not kills', async () => {
    const { agent, ports } = rig();
    agent.oldCorpses = [{ guid: 50, name: `Corpse of ${GOLEM_NAME}` }];
    agent.kills = [{ at: 4000, guid: 51, drops: true }];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(agent.loots.map((l) => l.container)).toEqual([51]);
  });

  it('a corpse of another creature is not a kill', async () => {
    const { agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 1, drops: true }];
    agent.scene = async () => ({ dead: false, targetName: GOLEM_NAME, corpses: [{ guid: 1, name: 'Corpse of Carpenter Wasp' }] });
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, guideTimeoutMs: 120_000 });
    expect(agent.loots).toEqual([]);
    expect(rec.result).toBe('fail');
  });

  it('a scene that cannot be read is a missed poll, not a failure', async () => {
    const { agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 1, drops: true }];
    let n = 0;
    const real = agent.scene;
    agent.scene = async () => (n++ >= 1 && n <= 3 ? null : real()); // the baseline read works, the next two polls miss
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result).toBe('pass');
  });

  it('the guide budget grows with a fight: engage windows once, the blocker-clearing allowance once, 60 s per kill the cap allows', () => {
    const plain = defaultGuideTimeoutMs(planOf([shard('ping')]), true);
    const loot = defaultGuideTimeoutMs(planOf([fightLoot(12)]), true);
    expect(loot - plain).toBe(FIGHT_ENGAGE_MS + FIGHT_ESCALATED_ENGAGE_MS + FIGHT_BLOCKERS_TOTAL_MS + 12 * 60_000);
  });
});

describe('fightLoot, more', () => {
  it('the first scene read is retried while the page answers nothing: an old corpse it then shows is not looted', async () => {
    const { agent, ports } = rig();
    agent.oldCorpses = [{ guid: 50, name: `Corpse of ${GOLEM_NAME}` }];
    agent.kills = [{ at: 12_000, guid: 51, drops: true }];
    const real = agent.scene;
    let n = 0;
    agent.scene = async () => (n++ < 2 ? null : real());
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(agent.loots.map((l) => l.container)).toEqual([51]);
  });

  it('a page that never answers fails runner:fight-no-scene after FIGHT_SCENE_WAIT_MS, before Auto Fight starts', async () => {
    const { w, agent, ports } = rig();
    agent.sceneAnswer = 'null';
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^fight-no-scene: /);
    expect(agent.autoplays.filter((o) => o.attack)).toEqual([]);
    expect(w.now).toBeGreaterThanOrEqual(FIGHT_SCENE_WAIT_MS);
  });

  it('a corpse that could not be opened is named, and the cap ends as runner:loot-failed, not strict:notdropped', async () => {
    const { agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 0x10, drops: false }, { at: 12_000, guid: 0x11, drops: true }];
    const real = agent.loot;
    agent.loot = async (c, m) => (c === 0x11 ? (agent.loots.push({ container: c, match: m }), { ok: false, message: 'too far' }) : real(c, m));
    const rec = await runPlan(planOf([fightLoot(2)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^loot-failed: 1 corpse\(s\) of Sparring Golem could not be opened \(#11\)/);
    expect(agent.loots.filter((l) => l.container === 0x11)).toHaveLength(2); // both attempts
  });

  it('no-weapon is not retried (a fresh setup gives the same kit); a death is', async () => {
    const a = rig();
    a.agent.noWeapon = true;
    const rec = await runPlan(planOf([fightLoot(3)]), a.ports, { ...OPTS, retries: 1 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'setup', attempt: 1 });
    expect(a.agent.autoplays.filter((o) => o.attack)).toHaveLength(1);
    const b = rig();
    b.agent.deadAt = 6000;
    const died = await runPlan(planOf([fightLoot(3)]), b.ports, { ...OPTS, retries: 1 });
    expect(died).toMatchObject({ result: 'fail', classification: 'content', attempt: 2 });
  });

  it('the guide budget never grows past the cap, however many fights the plan has', () => {
    const many = planOf(Array.from({ length: 8 }, () => fightLoot(12)));
    expect(defaultGuideTimeoutMs(many, true)).toBe(TRAVEL_BUDGET_CAP_S * 1000);
    expect(defaultGuideTimeoutMs(planOf([fightLoot(12)]), true)).toBeLessThan(TRAVEL_BUDGET_CAP_S * 1000);
  });
});

describe('fight', () => {
  it('count kills end it with no pause and no loot, Auto Fight ends off', async () => {
    const { agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 1, credit: true }, { at: 12_000, guid: 2, credit: true }, { at: 20_000, guid: 3 }];
    const rec = await runPlan(planOf([fight(2)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'pass', failure: null });
    expect(agent.loots).toEqual([]);
    // Attack on (repeated by the 10 s status reads, same options), no pause between kills, and one off: the finally.
    expect(agent.calls.filter((c) => c !== 'autoplay attack')).toEqual(['autoplay off']);
    expect(agent.calls[0]).toBe('autoplay attack');
    expect(agent.calls[agent.calls.length - 1]).toBe('autoplay off');
  });

  it('a creature with no name in the playbook or from the server fails as guide-data before Auto Fight starts', async () => {
    const { agent, ports } = rig();
    const rec = await runPlan(planOf([fight(1)]), ports, { strict: true, retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'guide-data' });
    expect(agent.calls).toEqual([]);
  });
});

describe('Auto Fight is always off in the finally', () => {
  it.each([
    ['a guide deadline', (a: Agent) => { a.targetFrom = 0; }],
    ['a scene read that loses the daemon mid-fight', (a: Agent) => { let n = 0; a.scene = async () => { if (n++ > 0) throw new Error('ECONNREFUSED'); return { dead: false, targetName: null, corpses: [] }; }; }],
  ] as const)('%s', async (_name, setUp) => {
    const { agent, ports } = rig();
    setUp(agent);
    let aborted = false;
    try { await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, guideTimeoutMs: 30_000 }); } catch { aborted = true; }
    expect(aborted || agent.autoplays.length > 0).toBe(true);
    expect(lastAutoplay(agent)).toEqual({ attack: false, nav: false });
  });

  it('a loot call that throws: the pause is off #1, the finally is off #2 and comes after the loot (the pause alone cannot satisfy this)', async () => {
    const { agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 1 }];
    agent.lootThrows = true;
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result).toBe('fail');
    expect(agent.calls.filter((c) => c === 'autoplay off')).toHaveLength(2);
    expect(agent.calls.lastIndexOf('autoplay off')).toBeGreaterThan(agent.calls.findIndex((c) => c.startsWith('loot ')));
    expect(agent.calls[agent.calls.length - 1]).toBe('autoplay off');
  });

  it('a turn-off that throws every time does not hide the failure that brought us there, and is tried twice', async () => {
    const { w, agent, ports } = rig();
    agent.deadAt = 6000;
    const real = agent.autoplay;
    let offs = 0;
    agent.autoplay = async (o) => { if (!o.attack && !o.nav) { offs++; throw new Error('off failed'); } return real(o); };
    const t0 = w.now;
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.failure?.reason).toMatch(/^died: /);
    expect(offs).toBe(2);
    expect(w.now - t0).toBeGreaterThanOrEqual(FIGHT_OFF_RETRY_MS);
  });

  it('a turn-off the page refuses (ok:false) is logged and tried once more; the second try can succeed', async () => {
    const { agent, ports } = rig();
    const logs: string[] = [];
    ports.log = (l) => { logs.push(l); };
    agent.deadAt = 6000;
    const real = agent.autoplay;
    let offs = 0;
    agent.autoplay = async (o) => { if (!o.attack && !o.nav) { offs++; if (offs === 1) { agent.autoplays.push(o); return { ok: false, message: 'Auto Fight off failed: x' }; } } return real(o); };
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.failure?.reason).toMatch(/^died: /);
    expect(offs).toBe(2);
    expect(logs.some((l) => /Auto Fight off was refused \(try 1\).*off failed/.test(l))).toBe(true);
    expect(logs.some((l) => /MAY STILL BE RUNNING/.test(l))).toBe(false);
  });

  it('an off refused both times says Auto Fight may still be running', async () => {
    const { agent, ports } = rig();
    const logs: string[] = [];
    ports.log = (l) => { logs.push(l); };
    agent.deadAt = 6000;
    const real = agent.autoplay;
    agent.autoplay = async (o) => (!o.attack && !o.nav ? { ok: false, message: 'nope' } : real(o));
    await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(logs.some((l) => /AUTO FIGHT MAY STILL BE RUNNING/.test(l))).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------ the tally

describe('KillTally', () => {
  it('Auto Fight restarts its count at every pause: the tally sums the runs', () => {
    const t = new KillTally();
    t.reading(0);
    t.reading(1);
    expect(t.kills).toBe(1);
    t.paused(1); // paused: the run's final count joins the base
    expect(t.kills).toBe(1);
    t.reading(0); // resumed: restarts from zero
    expect(t.kills).toBe(1);
    t.reading(2);
    expect(t.kills).toBe(3);
    t.paused(2);
    t.reading(1);
    expect(t.kills).toBe(4);
  });

  it('a reading lower than the last one is a silent restart: what it had counted is kept', () => {
    const t = new KillTally();
    t.reading(2);
    t.reading(0); // Auto Fight stopped by itself and the same-options call started it again
    expect(t.kills).toBe(2);
    t.reading(1);
    expect(t.kills).toBe(3);
    t.paused(1);
    expect(t.kills).toBe(3);
  });

  it('a pause reply with no count keeps what the last reading said', () => {
    const t = new KillTally();
    t.reading(2);
    t.paused(undefined);
    t.reading(0);
    expect(t.kills).toBe(2);
  });

  it('corpses count once each, the larger of corpses and Auto Fight wins, and old corpses are ignored', () => {
    const t = new KillTally();
    t.ignore([9]);
    expect(t.newCorpses([9, 1, 2])).toEqual([1, 2]);
    expect(t.newCorpses([9, 1, 2])).toEqual([]);
    expect(t.kills).toBe(2);
    t.reading(3);
    expect(t.kills).toBe(3);
    expect(t.corpses).toBe(2);
  });

  it('through the executor: kills only Auto Fight saw (no corpse in the scene) still reach the cap after a pause, as notdropped with the SUMMED count', async () => {
    const { agent, ports } = rig();
    // Kill 1 leaves a visible, empty corpse (so Auto Fight is paused: its count of 1 joins the base); kills 2 and 3 are counted by Auto Fight alone.
    agent.kills = [{ at: 4000, guid: 1 }, { at: 12_000, guid: 2, visible: false }, { at: 20_000, guid: 3, visible: false }];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.classification).toBe('strict');
    expect(rec.failure?.reason).toMatch(/^notdropped: 3 kill\(s\)/);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------ the kit

const SHEET = [
  'Claude Tester  level 5  Aluvian Male  NPK',
  'XP 1,000 total, 20 unassigned, 300 to next level; 2 skill credits',
  'Attributes: Strength 50, Endurance 60',
  'Vitals: health 60/60',
  'Specialized skills: Light Weapons 120 (base 100, from a spell) [+1: 1,660 xp, then 2,000], Melee Defense 90 [+1: 100 xp]',
  'Trained skills: Missile Defense 40 [+1: 1,200 xp], War Magic 55 (base 50) [+1: 800 xp], Healing 30',
  '[+1: N xp] is what one more raise costs.',
  'Untrained skills (credits to train): Heavy Weapons [4 cr], Finesse Weapons 12 [6 cr]',
].join('\n');

describe('the kit', () => {
  it('reads the trained and specialized skill names off the character sheet, dropping numbers, buff notes and raise costs; untrained skills are not read', () => {
    expect(parseTrainedSkills(SHEET)).toEqual(['Light Weapons', 'Melee Defense', 'Missile Defense', 'War Magic', 'Healing']);
    expect(parseTrainedSkills('')).toEqual([]);
  });

  it.each([
    [['Heavy Weapons'], 'Heavy Weapons', [48041]],
    [['Light Weapons'], 'Light Weapons', [45446]],
    [['Finesse Weapons'], 'Finesse Weapons', [45437]],
    [['Missile Weapons'], 'Missile Weapons', [24558, 15431]],
    [['War Magic'], 'War Magic', [2472]],
    [['Light Weapons', 'Missile Weapons', 'War Magic'], 'Light Weapons', [45446]],
    [['Healing', 'Missile Weapons', 'War Magic'], 'Missile Weapons', [24558, 15431]],
  ] as const)('trained %j gets the %s kit %j', (skills, skill, wcids) => {
    const k = pickKit(skills);
    expect(k?.skill).toBe(skill);
    expect(k?.items.map((i) => i.wcid)).toEqual(wcids);
  });

  it('no trained skill the table covers: no kit', () => {
    expect(pickKit(['Healing', 'Melee Defense', 'Two Handed Combat'])).toBeNull();
    expect(pickKit([])).toBeNull();
  });

  it('the Simb sheet above picks Light Weapons (specialized wins by table order), the give verbs and equips follow the kit', () => {
    const k = pickKit(parseTrainedSkills(SHEET))!;
    expect(kitGiveVerbs(k)).toEqual(['give 45446', 'give 314']);
    const bow = pickKit(['Missile Weapons'])!;
    const verbs = ['give 24558', 'give 15431 1000', 'give 307', 'give 300 150'];
    expect(kitGiveVerbs(bow)).toEqual(verbs);
    expect(kitOptions(bow).extraSetup).toEqual(verbs.map((verb) => ({ kind: 'shard', verb })));
    expect(kitOptions(bow).kitEquip).toEqual([{ wcid: 24558, name: 'Renegade Bow' }, { wcid: 15431, name: 'Deadly Armor Piercing Arrow', count: 1000, slot: 'ammo' }]);
    expect(kitOptions(bow).kitFallback).toEqual([{ wcid: 307, name: 'Shortbow' }, { wcid: 300, name: 'Arrow', count: 150, slot: 'ammo' }]);
  });

  it('every kit skill is unique and every item has a wcid and a name', () => {
    expect(new Set(KIT_TABLE.map((k) => k.skill)).size).toBe(KIT_TABLE.length);
    for (const k of KIT_TABLE) for (const i of k.items) { expect(i.wcid).toBeGreaterThan(0); expect(i.name).not.toBe(''); }
  });

  it('the kit is given in every attempt\'s setup before the goto and equipped after setup, before the first step; a refused equip is a setup failure', async () => {
    const { w, agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 1, drops: true }];
    const kit = kitOptions(pickKit(['Missile Weapons'])!);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, ...kit });
    expect(rec.result).toBe('pass');
    expect(w.sent.indexOf('give 307')).toBeGreaterThan(w.sent.indexOf('reset inv'));
    expect(w.sent.indexOf('give 307')).toBeLessThan(w.sent.indexOf('goto step G s0'));
    expect(agent.equips).toEqual([{ item: 'Renegade Bow' }, { item: 'Deadly Armor Piercing Arrow', slot: 'ammo' }]);
    expect(agent.calls.indexOf('equip Renegade Bow')).toBeLessThan(agent.calls.indexOf('autoplay attack'));
    const bad = rig();
    bad.agent.equipOk = false;
    const failed = await runPlan(planOf([fightLoot(3)]), bad.ports, { ...OPTS, ...kitOptions(pickKit(['Light Weapons'])!) });
    expect(failed).toMatchObject({ result: 'fail', classification: 'setup' });
    expect(failed.failure?.reason).toMatch(/^equip Dagger: /);
    expect(bad.agent.autoplays).toEqual([]);
  });

  it('an equip asked while the last is still out is asked again and never brings out the starter weapon', async () => {
    const { agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 1, drops: true }];
    const real = ports.agent.equip.bind(ports.agent);
    const asked: string[] = [];
    ports.agent.equip = async (item: string, slot?: string) => {
      asked.push(item);
      return asked.length === 1 ? { ok: false, text: `not equipped: ${item}: You can only move or use one item at a time!; The ${item} can't be wielded` } : real(item, slot);
    };
    const kit = kitOptions(pickKit(['Missile Weapons'])!);
    expect((await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, ...kit })).result).toBe('pass');
    expect(asked).toEqual(['Renegade Bow', 'Renegade Bow', 'Deadly Armor Piercing Arrow']);
  });

  it('an equip never answered is a setup failure, not the starter weapon', async () => {
    const { ports } = rig();
    const asked: string[] = [];
    ports.agent.equip = async (item: string) => { asked.push(item); return { ok: false, text: `not equipped: ${item} yet: the client shows it, but the server has not confirmed it in 4 s` }; };
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, ...kitOptions(pickKit(['Missile Weapons'])!) });
    expect(rec).toMatchObject({ result: 'fail', classification: 'setup' });
    expect(asked).toEqual(['Renegade Bow', 'Renegade Bow']);
  });

  it('"can\'t be wielded" with a cause after it is no refusal of the weapon; without one it is', async () => {
    const asked = async (ending: string) => {
      const { ports } = rig();
      const items: string[] = [];
      ports.agent.equip = async (item: string) => { items.push(item); return { ok: false, text: `not equipped: ${item}: The ${item} can't be wielded${ending}` }; };
      const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, ...kitOptions(pickKit(['Missile Weapons'])!) });
      expect(rec).toMatchObject({ result: 'fail', classification: 'setup' });
      return items;
    };
    expect(await asked(' - action cancelled')).toEqual(['Renegade Bow', 'Renegade Bow']);
    expect(await asked('')).toEqual(['Renegade Bow', 'Shortbow']);
  });

  it('a strong weapon the character cannot wield gives way to the starter weapon, and the fight goes on', async () => {
    const { agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 1, drops: true }];
    const equip = agent.equip.bind(agent);
    agent.equip = async (item: string, slot?: string) => { const r = await equip(item, slot); return item === 'Renegade Bow' ? { ok: false, text: 'not equipped: Renegade Bow: You are not skilled enough to use that!' } : r; };
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, ...kitOptions(pickKit(['Missile Weapons'])!) });
    expect(rec.result).toBe('pass');
    expect(agent.equips).toEqual([{ item: 'Renegade Bow' }, { item: 'Shortbow' }, { item: 'Arrow', slot: 'ammo' }]);
  });

  it('the item the server named on the give is what is equipped', async () => {
    const { agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 1, drops: true }];
    const names = new Map([['48041', 'Nekode']]);
    await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, names: new Map([['48041', 'Old Nekode']]), ...kitOptions(pickKit(['Heavy Weapons'])!) });
    expect(agent.equips).toEqual([{ item: 'Old Nekode' }]);
    expect(names.size).toBe(1);
  });
});

describe('the kit decision of a strict run', () => {
  const fights = planOf([fightLoot(3)]);
  const quiet = planOf([shard('ping')]);

  it('knows which plans fight', () => {
    expect(planHasFight(fights)).toBe(true);
    expect(planHasFight(quiet)).toBe(false);
  });

  it('a sheet with a trained table skill gives the kit and no failure', () => {
    const d = decideKit({ sheet: SHEET }, true);
    expect(d).toMatchObject({ fail: null, warn: null });
    expect(d.kit?.skill).toBe('Light Weapons');
  });

  it('a sheet read that failed fails a session that fights, naming the read error (not "no trained skill"); a session that never fights goes on', () => {
    const d = decideKit({ error: 'page gone' }, true);
    expect(d.fail).toMatch(/could not read the character sheet.*page gone/);
    expect(d.fail).not.toMatch(/no trained skill/);
    expect(decideKit({ error: 'page gone' }, false).fail).toBeNull();
  });

  it('no trained table skill fails a session that fights, naming what was read; one that never fights goes on with a note', () => {
    const sheet = 'Trained skills: Healing 30, Melee Defense 40';
    const d = decideKit({ sheet }, true);
    expect(d.fail).toMatch(/no trained skill the kit table covers.*trained: Healing, Melee Defense/);
    expect(d.fail).not.toMatch(/could not read/);
    expect(decideKit({ sheet }, false)).toMatchObject({ fail: null, kit: null });
    expect(decideKit({ sheet: '' }, true).fail).toMatch(/none read from the sheet/);
  });

  it('a magic-only character is let through (Auto Fight uses a pack wand), with a note', () => {
    const d = decideKit({ sheet: 'Trained skills: Life Magic 60, Healing 30' }, true);
    expect(d).toMatchObject({ kit: null, fail: null });
    expect(d.warn).toMatch(/magic school is trained/);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------ small helpers

describe('helpers', () => {
  it('the loot match is the exact item name, regex-safe', () => {
    expect(itemMatch('Academy Token')).toBe('^Academy Token$');
    expect(itemMatch(' Wasp Wing (rare) ')).toBe('^Wasp Wing \\(rare\\)$');
    expect(new RegExp(itemMatch('Academy Token')).test('Academy Token')).toBe(true);
    expect(new RegExp(itemMatch('Academy Token')).test('Academy Token Bag')).toBe(false);
  });

  it('the observe answer becomes a scene: corpses by kind, the target name, death; nothing without `me`', () => {
    expect(sceneOf(null)).toBeNull();
    expect(sceneOf({ me: null })).toBeNull();
    expect(sceneOf({
      me: { dead: true }, target: { name: 'Sparring Golem' },
      nearby: [{ guid: 1, name: 'Corpse of Sparring Golem', kind: 'corpse' }, { guid: 2, name: 'Sparring Golem', kind: 'monster' }],
    })).toEqual({ dead: true, targetName: 'Sparring Golem', corpses: [{ guid: 1, name: 'Corpse of Sparring Golem' }] });
    expect(sceneOf({ me: {} })).toEqual({ dead: false, targetName: null, corpses: [] });
  });

  it('remains are "Corpse of <name>" or "Treasure of <name>", of that creature only', () => {
    expect(isRemainsOf('Corpse of Carpenter Wasp', 'Carpenter Wasp')).toBe(true);
    expect(isRemainsOf('Treasure of Lord Rytheran', 'Lord Rytheran')).toBe(true);
    expect(isRemainsOf('Treasure of Lord Rytheran', 'Rytheran')).toBe(false);
    expect(isRemainsOf('Lord Rytheran', 'Lord Rytheran')).toBe(false);
  });

  it('a boss that leaves a treasure pile is counted and looted like one that leaves a corpse', async () => {
    const { agent, ports } = rig();
    agent.remains = 'Treasure of';
    agent.kills = [{ at: 4000, guid: 1, drops: true }];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(rec.steps.flatMap((s) => s.loots ?? []).map((l) => l.held)).toEqual([true]);
  });
});

describe('FightProgress (unit)', () => {
  it('sceneOf carries the target\'s distance and health when the observe answer has them, and leaves them out otherwise', () => {
    expect(sceneOf({ me: {}, target: { name: GOLEM_NAME, dist: 3.5, health: 0.5 } })).toEqual({ dead: false, targetName: GOLEM_NAME, corpses: [], targetDist: 3.5, targetHealth: 0.5 });
    expect(sceneOf({ me: {}, target: { name: GOLEM_NAME } })).toEqual({ dead: false, targetName: GOLEM_NAME, corpses: [] });
  });

  it('a kill, a health change or a distance that falls FIGHT_STUCK_NEAR_M is progress; only engaged time counts; not engaged holds the clock at zero', () => {
    const p = new FightProgress(0);
    p.reading(1000, true, { targetDist: 8, targetHealth: 1 });
    expect(p.stuckMs(60_000)).toBe(59_000);
    p.reading(60_000, true, { targetDist: 8 - FIGHT_STUCK_NEAR_M, targetHealth: 1 });
    expect(p.stuckMs(60_000)).toBe(0);
    p.reading(90_000, true, { targetDist: 7.5 - FIGHT_STUCK_NEAR_M, targetHealth: 1 }); // 0.5 m nearer than the best: not enough
    expect(p.stuckMs(90_000)).toBe(30_000);
    p.reading(95_000, true, { targetDist: 7, targetHealth: 0.9 });
    expect(p.stuckMs(95_000)).toBe(0);
    p.kill(100_000);
    expect(p.stuckMs(150_000)).toBe(50_000);
    p.reading(160_000, false, {});
    expect(p.stuckMs(160_000)).toBe(0);
    p.reading(170_000, true, {}); // engaged, but nothing to measure
    expect(p.stuckMs(170_000)).toBe(0);
    p.reading(300_000, true, {});
    expect(p.stuckMs(300_000)).toBe(0);
  });

  it('movedWithin: a blow, a kill, a health change or a nearer step each keep it true for the window; selection alone does not', () => {
    const p = new FightProgress(0);
    expect(p.movedWithin(FIGHT_PROGRESS_WINDOW_MS, FIGHT_PROGRESS_WINDOW_MS)).toBe(true);
    expect(p.movedWithin(FIGHT_PROGRESS_WINDOW_MS + 1, FIGHT_PROGRESS_WINDOW_MS)).toBe(false);
    p.reading(10_000, true, { targetDist: 6, targetHealth: 1 }); // first distance reading counts as a step
    expect(p.movedWithin(10_000, FIGHT_PROGRESS_WINDOW_MS)).toBe(true);
    p.reading(20_000, true, { targetDist: 6, targetHealth: 1 }); // selected, nothing moved
    expect(p.movedWithin(20_000, FIGHT_PROGRESS_WINDOW_MS)).toBe(false);
    p.blows(30_000, 1);
    expect(p.movedWithin(30_000 + FIGHT_PROGRESS_WINDOW_MS, FIGHT_PROGRESS_WINDOW_MS)).toBe(true);
    p.reading(40_000, true, { targetDist: 6, targetHealth: 0.9 });
    expect(p.movedWithin(40_000, FIGHT_PROGRESS_WINDOW_MS)).toBe(true);
    p.reading(50_000, true, { targetDist: 6 - FIGHT_STUCK_NEAR_M, targetHealth: 0.9 });
    expect(p.movedWithin(50_000, FIGHT_PROGRESS_WINDOW_MS)).toBe(true);
    expect(p.movedWithin(60_000, FIGHT_PROGRESS_WINDOW_MS)).toBe(false);
    p.kill(70_000);
    expect(p.movedWithin(70_000, FIGHT_PROGRESS_WINDOW_MS)).toBe(true);
  });

  it('an engaged reading with neither distance nor health measures nothing: no verdict, so movedWithin stays true (the old rules decide)', () => {
    const p = new FightProgress(0);
    p.reading(100_000, true, {});
    expect(p.movedWithin(100_000, FIGHT_PROGRESS_WINDOW_MS)).toBe(true);
    p.reading(200_000, true, {});
    expect(p.movedWithin(200_000, FIGHT_PROGRESS_WINDOW_MS)).toBe(true);
  });

  it('a rising blow count is progress; the same count, or a count that restarted lower (a new run), is not', () => {
    const p = new FightProgress(0);
    p.reading(1000, true, { targetDist: 2, targetHealth: 1 });
    p.blows(40_000, 1);
    expect(p.stuckMs(60_000)).toBe(20_000);
    p.blows(70_000, 1);
    expect(p.stuckMs(80_000)).toBe(40_000);
    p.blows(80_000, 0);
    expect(p.stuckMs(80_000)).toBe(40_000);
    p.blows(90_000, 0);
    expect(p.stuckMs(90_000)).toBe(50_000);
    p.blows(95_000, 1); // a blow in the new run
    expect(p.stuckMs(95_000)).toBe(0);
    p.blows(99_000, undefined);
    expect(p.stuckMs(99_000)).toBe(4000);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------ F23: own kills

describe('F23: a fightLoot loots the corpse this attempt made itself', () => {
  const G = 0x80001;
  const G2 = 0x80002;

  it('fight x1 then fightLoot: the second action loots the corpse the first one made (and no Auto Fight is started for it), and the step passes', async () => {
    const { w, agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: G, drops: true }];
    const rec = await runPlan(planOf([fight(1), fightLoot(3)]), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass', classification: null, failure: null });
    expect(agent.loots.map((l) => l.container)).toEqual([G]);
    expect(agent.calls.filter((c) => c === 'autoplay attack')).toHaveLength(1); // the fight's start; the fightLoot found the item without fighting
    expect(w.inv.get(String(ITEM))).toBe(1);
    expect(rec.steps[0].actions.join('\n')).toMatch(/own unlooted corpse #80001 of Sparring Golem/);
    expect(rec.steps[0].actions.join('\n')).toMatch(/item held from an earlier kill/);
  });

  it('control: a corpse that was there before (not made by this attempt) stays ignored; only the own one is looted, then the fight goes on', async () => {
    const { agent, ports } = rig();
    agent.targetFrom = null; // no golem to engage: the fight after the own loot ends as nodropper
    agent.kills = [{ at: -5000, guid: G2, drops: true }, { at: 4000, guid: G }]; // G2 lay there at the start and would give the item; G is ours and gives nothing
    const rec = await runPlan(planOf([fight(1), fightLoot(1)]), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^nodropper: /);
    expect(agent.loots.map((l) => l.container)).toEqual([G]);
  });

  it('a new attempt starts with a fresh ledger: the corpse an earlier attempt made is just an old corpse and is not looted', async () => {
    const { agent, ports } = rig();
    agent.targetFrom = null;
    agent.kills = [{ at: 4000, guid: G, drops: true, credit: true }];
    const first = await runPlan(planOf([fight(1)]), ports, { ...OPTS, retries: 0 });
    expect(first.result).toBe('pass');
    expect(agent.loots).toEqual([]);
    const second = await runPlan(planOf([fightLoot(1)]), ports, { ...OPTS, retries: 0 });
    expect(second).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(second.failure?.reason).toMatch(/^nodropper: /);
    expect(agent.loots).toEqual([]);
  });

  it('a kill Auto Fight counted before the scene showed its corpse is still in the ledger: the last corpse is given CORPSE_GRACE_MS to show, so a fightLoot later loots it', async () => {
    const { w, agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: G, drops: true }];
    const sceneOf1 = agent.scene;
    // The page's nearby list lags Auto Fight's own count: the corpse is not in the scene until 12 s, 2 s after the fight action's own count (read at its 10 s status call) ended it.
    agent.scene = async () => { const s = await sceneOf1(); return s !== null && w.now < 12_000 ? { ...s, corpses: s.corpses.filter((c) => c.guid !== G) } : s; };
    // The wait stands for the walk to the next place: the corpse is in the scene when the fightLoot reads its baseline.
    const rec = await runPlan(planOf([fight(1), { kind: 'wait', ms: 5000 }, fightLoot(3)]), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass' });
    expect(agent.loots.map((l) => l.container)).toEqual([G]);
  });
});

describe('F23: an absent creature at its spawn waits for a respawn when the playbook says how long', () => {
  const SPAWN = { cell: '0x01E20103', x: 1, y: 2, z: 3, realm: 0, via: 'direct' as const };
  const withSpawns = (respawnS?: number, realm = 0): ExecOptions => ({ ...OPTS, spawns: { [String(GOLEM)]: [{ ...SPAWN, realm, ...(respawnS === undefined ? {} : { respawnS }) }] } });
  const navOn = (a: Agent): boolean => a.autoplays.some((o) => o.nav);

  it('respawnS 30: Attack only keeps polling past the engage window, the creature appears at 45 s, is fought and looted: no escalation, a log line says how long it waits', async () => {
    const { w, agent, ports } = rig();
    agent.targetFrom = 45_000;
    agent.kills = [{ at: 50_000, guid: G_RESP, drops: true }];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, withSpawns(30));
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass', classification: null });
    expect(navOn(agent)).toBe(false);
    expect(w.now).toBeGreaterThan(FIGHT_ENGAGE_MS);
    expect(rec.steps[0].actions.join('\n')).toMatch(/no Sparring Golem at its spawn; waiting up to 30 s for a respawn/);
  });

  it('control: without respawnS (or without spawns at all) the behaviour is as before: Attack plus Nav after the engage window, and the failure text is unchanged', async () => {
    for (const o of [withSpawns(undefined), OPTS]) {
      const { agent, ports } = rig();
      agent.targetFrom = null;
      const rec = await runPlan(planOf([fightLoot(3)]), ports, o);
      expect(navOn(agent)).toBe(true);
      expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
      expect(rec.failure?.reason).toBe(`nodropper: no ${GOLEM_NAME} found or engaged within ${(FIGHT_ENGAGE_MS + FIGHT_ESCALATED_ENGAGE_MS) / 1000} s with Attack plus Nav (0 kill(s) so far)`);
    }
  });

  it('a respawn that never comes: the wait ends after respawnS, then the old escalation and nodropper run, and the failure says it waited', async () => {
    const { agent, ports } = rig();
    agent.targetFrom = null;
    const rec = await runPlan(planOf([fightLoot(3)]), ports, withSpawns(30));
    expect(navOn(agent)).toBe(true);
    expect(rec.failure?.reason).toMatch(/^nodropper: .*; waited 30 s for a respawn first$/);
  });

  it('respawnS beyond the guide budget: no wait, the old behaviour, and the failure says the respawn does not fit', async () => {
    const { agent, ports } = rig();
    agent.targetFrom = null;
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...withSpawns(420), guideTimeoutMs: 200_000 });
    expect(navOn(agent)).toBe(true);
    expect(rec.failure?.reason).toMatch(/^nodropper: .*; absent at spawn; respawn 420 s does not fit the \d+ s of budget left$/);
    expect(rec.steps[0].actions.join('\n')).not.toMatch(/waiting up to/);
  });

  it('only the guide realm counts: a realm 1 spawn with respawnS is ignored by a realm 0 guide and read by a realm 1 guide', async () => {
    const a = rig();
    a.agent.targetFrom = 45_000; // it would appear while a wait is on: a realm 0 guide must not wait on the realm 1 row, so it escalates at 20 s
    a.agent.kills = [{ at: 50_000, guid: G_RESP, drops: true }];
    await runPlan(planOf([fightLoot(3)]), a.ports, withSpawns(30, 1));
    expect(navOn(a.agent)).toBe(true);
    const b = rig();
    b.agent.targetFrom = 45_000;
    b.agent.kills = [{ at: 50_000, guid: G_RESP, drops: true }];
    const rec = await runPlan(planOf([fightLoot(3)]), b.ports, { ...withSpawns(30, 1), guideRealm: () => 1 });
    expect(rec.result).toBe('pass');
    expect(navOn(b.agent)).toBe(false);
  });
});


describe('F23 review: a creature that is present is not absent, and the wait follows the spawn walked to', () => {
  const NEAR = { name: GOLEM_NAME, kind: 'monster' };
  const row = (cell: string, x: number, respawnS?: number) => ({ cell, x, y: 10, z: 0, realm: 0, via: 'direct' as const, ...(respawnS === undefined ? {} : { respawnS }) });
  const spawnsOf = (...rows: ReturnType<typeof row>[]): ExecOptions => ({ ...OPTS, spawns: { [String(GOLEM)]: rows } });
  const navOn = (a: Agent): boolean => a.autoplays.some((o) => o.nav);
  const notes = (rec: { steps: Array<{ actions: string[] }> }): string => rec.steps[0].actions.join('\n');

  it('present but not engaged at the decision: no respawn wait, the old Attack plus Nav escalation still runs when no verdict can be read (control: the same scene without the creature waits)', async () => {
    const here = rig();
    here.agent.targetFrom = null;
    here.agent.near = () => [NEAR];
    const rec = await runPlan(planOf([fightLoot(3)]), here.ports, spawnsOf(row('0x01E20010', 1, 30)));
    expect(navOn(here.agent)).toBe(true);
    expect(notes(rec)).toMatch(/Sparring Golem is present but not engaged: no respawn wait/);
    expect(notes(rec)).not.toMatch(/waiting up to/);
    const gone = rig();
    gone.agent.targetFrom = null;
    gone.agent.near = () => [{ name: 'Someone Else', kind: 'monster' }, { ...NEAR, dying: true }];
    const rec2 = await runPlan(planOf([fightLoot(3)]), gone.ports, spawnsOf(row('0x01E20010', 1, 30)));
    expect(notes(rec2)).toMatch(/waiting up to 30 s for a respawn/);
  });

  it('a creaturesNear read that fails is unknown, not absent: no respawn wait, the escalation to Attack plus Nav still runs (at the decision and in the middle of a wait)', async () => {
    const a = rig();
    a.agent.targetFrom = null;
    a.agent.near = () => { throw new Error('observe timed out'); };
    const rec = await runPlan(planOf([fightLoot(3)]), a.ports, spawnsOf(row('0x01E20010', 1, 300)));
    expect(navOn(a.agent)).toBe(true);
    expect(notes(rec)).toMatch(/could not read what is near .*: no respawn wait/);
    expect(notes(rec)).not.toMatch(/waiting up to/);
    const b = rig();
    b.agent.targetFrom = null;
    b.agent.near = (now) => { if (now >= 40_000) throw new Error('observe timed out'); return []; };
    const rec2 = await runPlan(planOf([fightLoot(3)]), b.ports, spawnsOf(row('0x01E20010', 1, 300)));
    expect(notes(rec2)).toMatch(/waiting up to 300 s/);
    expect(notes(rec2)).toMatch(/could not read what is near: the wait ends/);
    expect(navOn(b.agent)).toBe(true);
  });

  it('a creature that shows up during the wait without being engaged ends the wait, and the escalation to Attack plus Nav runs', async () => {
    const { w, agent, ports } = rig();
    agent.targetFrom = null;
    agent.near = (now) => (now >= 40_000 ? [NEAR] : []);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, spawnsOf(row('0x01E20010', 1, 300)));
    expect(notes(rec)).toMatch(/waiting up to 300 s/);
    expect(notes(rec)).toMatch(/appeared but is not engaged: the wait ends/);
    expect(navOn(agent)).toBe(true);
    expect(w.now).toBeLessThan(120_000);
  });

  it('with no walked-to spawn the wait needs respawnS on EVERY realm row: one static row means no wait', async () => {
    const a = rig();
    a.agent.targetFrom = null;
    const rec = await runPlan(planOf([fightLoot(3)]), a.ports, spawnsOf(row('0x01E20010', 1, 30), row('0x01E20011', 2)));
    expect(notes(rec)).not.toMatch(/waiting up to/);
    expect(navOn(a.agent)).toBe(true);
    expect(rec.failure?.reason).not.toMatch(/waited/);
    const b = rig();
    b.agent.targetFrom = null;
    const rec2 = await runPlan(planOf([fightLoot(3)]), b.ports, spawnsOf(row('0x01E20010', 1, 30), row('0x01E20011', 2, 50)));
    expect(notes(rec2)).toMatch(/waiting up to 50 s/); // the longest
  });

  /** A plan that walks (navto + travel) with a baked walk to the spawn nearest the body, then fights. */
  const walked = async (rows: ReturnType<typeof row>[]) => {
    const { agent, ports } = rig();
    agent.targetFrom = null;
    (agent as unknown as Record<string, unknown>).bodyAt = async () => ({ cell: 0x01E20010, x: 1, y: 10, z: 0 });
    (agent as unknown as Record<string, unknown>).walkToPoint = async () => ({ ok: true, text: 'arrived' });
    const rec = await runPlan(planOf([shard('navto npc 12698'), { kind: 'agent', op: 'travel', timeoutMs: 60_000 }, fightLoot(3)]), ports, spawnsOf(...rows));
    return { agent, rec };
  };

  it('with a baked walk the row nearest the spawn walked to decides: a static nearest row means no wait, a respawning nearest row waits for its own respawnS', async () => {
    // The walk goes to the row at x=1 (nearest the body). Its neighbour at x=200 respawns; the one it walked to does not.
    const staticHere = await walked([row('0x01E20010', 1), row('0x01E20011', 200, 30)]);
    expect(notes(staticHere.rec)).toMatch(/walked to baked spawn/);
    expect(notes(staticHere.rec)).not.toMatch(/waiting up to/);
    expect(navOn(staticHere.agent)).toBe(true);
    // The reverse: the walked-to row respawns in 30 s, the far one is static (the every-row rule alone would not wait).
    const respawnHere = await walked([row('0x01E20010', 1, 30), row('0x01E20011', 200)]);
    expect(notes(respawnHere.rec)).toMatch(/waiting up to 30 s for a respawn/);
  });

  it('a kill ends the absence: a fightLoot with a cap above 1 decides afresh and waits again for the next one', async () => {
    const { w, agent, ports } = rig();
    // Engaged 45-52 s (kill 1 at 50 s, no item), gone again, back at 95 s (kill 2 at 100 s, the item).
    agent.kills = [{ at: 50_000, guid: 0x80021 }, { at: 100_000, guid: 0x80022, drops: true }];
    const sceneOf1 = agent.scene;
    agent.scene = async () => { const sc = await sceneOf1(); const t = w.now; return sc === null ? null : { ...sc, targetName: (t >= 45_000 && t < 52_000) || t >= 95_000 ? GOLEM_NAME : null }; };
    const rec = await runPlan(planOf([fightLoot(3)]), ports, spawnsOf(row('0x01E20010', 1, 30)));
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass' });
    expect(navOn(agent)).toBe(false);
    expect((notes(rec).match(/waiting up to 30 s/g) ?? []).length).toBe(2);
  });
});

describe('F23 review: a server without the reload verb fails setup with a readable reason', () => {
  it('an ERR reply to `reload lb` is a setup failure that names --no-reload-lb and WaffleACE#2736 (the fake shard answers ERR badargs for a verb it does not know)', async () => {
    const { w, agent, ports } = rig();
    w.reloadReply = res('reload', 'ERR', 'badargs');
    const plan = { ...planOf([fight(1)]), setup: [shard('reset quests G'), shard('reload lb 01E3'), shard('track G')] };
    const rec = await runPlan(plan, ports, { ...OPTS, retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'setup' });
    expect(rec.failure?.reason).toMatch(/^reload lb 01E3: .*--no-reload-lb/);
    expect(rec.failure?.reason).toMatch(/WaffleACE#2736/);
    expect(agent.autoplays).toEqual([]);
  });
});

const G_RESP = 0x80009;

describe('a kill target dead at its spawn: the landblock is reloaded before any respawn wait', () => {
  const NEAR = { name: GOLEM_NAME, kind: 'monster' };
  const row = (cell: string, x: number, respawnS?: number) => ({ cell, x, y: 10, z: 0, realm: 0, via: 'direct' as const, ...(respawnS === undefined ? {} : { respawnS }) });
  const spawnsOf = (...rows: ReturnType<typeof row>[]): ExecOptions => ({ ...OPTS, spawns: { [String(GOLEM)]: rows } });
  const notes = (rec: { steps: Array<{ actions: string[] }> }): string => rec.steps[0].actions.join('\n');
  /** A plan that walks to the baked spawn (landblock 01E2) and then fights; the creature is dead until `respawns` says the reload brings it back. */
  const run = async (respawns: boolean, rows = [row('0x01E20010', 1, 480)], present = false) => {
    const { w, agent, ports } = rig();
    agent.targetFrom = null;
    (agent as unknown as Record<string, unknown>).bodyAt = async () => ({ cell: 0x01E20010, x: 1, y: 10, z: 0 });
    (agent as unknown as Record<string, unknown>).walkToPoint = async () => ({ ok: true, text: 'arrived' });
    let back = present;
    agent.near = () => (back ? [NEAR] : []);
    w.onReload = () => { if (respawns) { back = true; agent.targetFrom = w.now; agent.kills = [{ at: w.now + 5000, guid: G_RESP, drops: true }]; } };
    const rec = await runPlan(planOf([shard('navto npc 12698'), { kind: 'agent', op: 'travel', timeoutMs: 60_000 }, fightLoot(3)]), ports, spawnsOf(...rows));
    return { w, agent, rec };
  };

  it('absent, the reload brings it back: one reload of the spawn landblock, the fight goes on, no 480 s wait, and the note says it was respawned by landblock reload', async () => {
    const { w, rec } = await run(true);
    expect(w.reloads).toEqual(['lb 01E2']);
    expect(notes(rec)).toMatch(/shard reload lb 01E2 => /);
    expect(notes(rec)).toMatch(/Sparring Golem respawned by landblock reload/);
    expect(notes(rec)).not.toMatch(/waiting up to/);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass' });
    expect(w.now).toBeLessThan(120_000);
  });

  it('still absent after the reload: one reload only, then today\'s respawn wait', async () => {
    const { w, rec } = await run(false);
    expect(w.reloads).toEqual(['lb 01E2']);
    expect(notes(rec)).toMatch(/still absent after the landblock reload: the respawn wait applies/);
    expect(notes(rec)).toMatch(/waiting up to 480 s for a respawn/);
  });

  it('target present: no reload', async () => {
    const { w, rec } = await run(true, [row('0x01E20010', 1, 480)], true);
    expect(w.reloads).toEqual([]);
    expect(notes(rec)).toMatch(/is present but not engaged: no respawn wait/);
  });

  it('a refused reload (ERR) is noted, the look after a reload never runs (a look would leave an `after the landblock reload` note) and the respawn wait applies as before', async () => {
    const { w, agent, ports } = rig();
    w.reloadReply = res('reload', 'ERR', 'badargs');
    agent.targetFrom = null;
    (agent as unknown as Record<string, unknown>).bodyAt = async () => ({ cell: 0x01E20010, x: 1, y: 10, z: 0 });
    (agent as unknown as Record<string, unknown>).walkToPoint = async () => ({ ok: true, text: 'arrived' });
    agent.near = () => [];
    const rec = await runPlan(planOf([shard('navto npc 12698'), { kind: 'agent', op: 'travel', timeoutMs: 60_000 }, fightLoot(3)]), ports, spawnsOf(row('0x01E20010', 1, 30)));
    expect(w.reloads).toEqual(['lb 01E2']);
    expect(notes(rec)).toMatch(/reload lb 01E2 => .*ERR/);
    expect(notes(rec)).not.toMatch(/after the landblock reload/);
    expect(notes(rec)).toMatch(/waiting up to 30 s for a respawn/);
  });

  it('the server routed the body there (no walked spawn): the landblock the body stands in is reloaded', async () => {
    const { w, agent, ports } = rig();
    agent.targetFrom = null;
    (agent as unknown as Record<string, unknown>).bodyAt = async () => ({ cell: 0xD85D0021, x: 1, y: 10, z: 0 });
    let back = false;
    agent.near = () => (back ? [NEAR] : []);
    w.onReload = () => { back = true; agent.targetFrom = w.now; agent.kills = [{ at: w.now + 5000, guid: G_RESP, drops: true }]; };
    const rec = await runPlan(planOf([fightLoot(3)]), ports, spawnsOf(row('0x01E20010', 1, 480)));
    expect(w.reloads).toEqual(['lb D85D']);
    expect(notes(rec)).toMatch(/respawned by landblock reload/);
    expect(notes(rec)).not.toMatch(/waiting up to/);
  });

  it('neither a walked spawn nor a readable body: no reload', async () => {
    const { w, agent, ports } = rig();
    agent.targetFrom = null;
    agent.near = () => [];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, spawnsOf(row('0x01E20010', 1, 30)));
    expect(w.reloads).toEqual([]);
    expect(notes(rec)).toMatch(/waiting up to 30 s for a respawn/);
  });

  it('after a kill of this step (an unlooted corpse of its own) the reload never runs: it would destroy the corpse a later fightLoot needs', async () => {
    const { w, agent, ports } = rig();
    (agent as unknown as Record<string, unknown>).bodyAt = async () => ({ cell: 0x01E20010, x: 1, y: 10, z: 0 });
    (agent as unknown as Record<string, unknown>).walkToPoint = async () => ({ ok: true, text: 'arrived' });
    agent.kills = [{ at: 4000, guid: 0x80031 }];
    const sceneOf1 = agent.scene;
    agent.scene = async () => { const sc = await sceneOf1(); return sc === null ? null : { ...sc, targetName: w.now < 5000 ? GOLEM_NAME : null }; };
    agent.near = () => [];
    const rec = await runPlan(planOf([shard('navto npc 12698'), { kind: 'agent', op: 'travel', timeoutMs: 60_000 }, fight(2)]), ports, spawnsOf(row('0x01E20010', 1, 30)));
    expect(w.reloads).toEqual([]);
    expect(notes(rec)).toMatch(/waiting up to 30 s for a respawn/);
  });

  it('a guide of realm 1 never reloads (the verb reloads the base world only)', async () => {
    const { w, agent, ports } = rig();
    agent.targetFrom = null;
    (agent as unknown as Record<string, unknown>).bodyAt = async () => ({ cell: 0x01E20010, x: 1, y: 10, z: 0 });
    agent.near = () => [];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...spawnsOf(row('0x01E20010', 1, 30)), guideRealm: () => 1 });
    expect(w.reloads).toEqual([]);
    expect(notes(rec)).not.toMatch(/reload/);
    const b = rig();
    b.agent.targetFrom = null;
    (b.agent as unknown as Record<string, unknown>).bodyAt = async () => ({ cell: 0x01E20010, x: 1, y: 10, z: 0 });
    b.agent.near = () => [];
    await runPlan(planOf([fightLoot(3)]), b.ports, { ...spawnsOf(row('0x01E20010', 1, 30)), guideRealm: () => 0 });
    expect(b.w.reloads).toEqual(['lb 01E2']); // control: the same run in realm 0 reloads
  });

  it('guard A alone: a kill of this step whose corpse is already looted (empty) still blocks the reload', async () => {
    const { w, agent, ports } = rig();
    (agent as unknown as Record<string, unknown>).bodyAt = async () => ({ cell: 0x01E20010, x: 1, y: 10, z: 0 });
    agent.kills = [{ at: 4000, guid: 0x80041 }]; // no drop: looted empty, so no unlooted corpse is left
    const sceneOf1 = agent.scene;
    agent.scene = async () => { const sc = await sceneOf1(); return sc === null ? null : { ...sc, targetName: w.now < 5000 ? GOLEM_NAME : null }; };
    agent.near = () => [];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, spawnsOf(row('0x01E20010', 1, 30)));
    expect(agent.loots.map((l) => l.container)).toEqual([0x80041]);
    expect(w.reloads).toEqual([]);
    expect(notes(rec)).toMatch(/waiting up to 30 s for a respawn/);
  });

  it('guard B alone: fight then fightLoot, the fight\'s corpse is unlooted and out of sight, the loot step has made 0 kills: no reload', async () => {
    const { w, agent, ports } = rig();
    (agent as unknown as Record<string, unknown>).bodyAt = async () => ({ cell: 0x01E20010, x: 1, y: 10, z: 0 });
    agent.kills = [{ at: 4000, guid: 0x80051 }];
    const sceneOf1 = agent.scene;
    // The corpse leaves the scene after the fight step (so the loot step never loots it) and the creature is gone from the second step on.
    agent.scene = async () => { const sc = await sceneOf1(); return sc === null ? null : { ...sc, corpses: w.now >= 14_000 ? [] : sc.corpses, targetName: w.now < 5000 ? GOLEM_NAME : null }; };
    agent.near = () => [];
    const rec = await runPlan(planOf([fight(1), { kind: 'wait', ms: 10_000 }, fightLoot(3)]), ports, spawnsOf(row('0x01E20010', 1, 30)));
    expect(agent.loots).toEqual([]);
    expect(w.reloads).toEqual([]);
    expect(rec.steps[0].actions.join('\n')).toMatch(/waiting up to 30 s for a respawn/);
  });

  it('an AbortBatch that is not "lost the server" (here: the sender went away) still propagates out of the reload', async () => {
    const { w, agent, ports } = rig();
    agent.targetFrom = null;
    (agent as unknown as Record<string, unknown>).bodyAt = async () => ({ cell: 0x01E20010, x: 1, y: 10, z: 0 });
    agent.near = () => [];
    const call = w.call;
    w.call = async (verb, args = []) => { if (verb === 'reload') throw new SenderUnavailable('no chat sender'); return call(verb, args); };
    await expect(runPlan(planOf([fightLoot(3)]), ports, spawnsOf(row('0x01E20010', 1, 30)))).rejects.toThrow(/cannot send \/test lines: no chat sender/);
  });

  it('`--no-reload-lb` (respawnReload: false) turns this reload off as well: the respawn wait applies', async () => {
    const { w, agent, ports } = rig();
    agent.targetFrom = null;
    (agent as unknown as Record<string, unknown>).bodyAt = async () => ({ cell: 0x01E20010, x: 1, y: 10, z: 0 });
    agent.near = () => [];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...spawnsOf(row('0x01E20010', 1, 30)), respawnReload: false });
    expect(w.reloads).toEqual([]);
    expect(notes(rec)).toMatch(/waiting up to 30 s for a respawn/);
  });

  it('a server too busy to answer the ping after the reload is not "lost": the respawn wait applies', async () => {
    const { w, agent, ports } = rig();
    agent.targetFrom = null;
    (agent as unknown as Record<string, unknown>).bodyAt = async () => ({ cell: 0x01E20010, x: 1, y: 10, z: 0 });
    agent.near = () => [];
    const call = w.call;
    let reloadTried = false;
    w.call = async (verb, args = []) => {
      if (verb === 'reload') { reloadTried = true; throw new ShardTimeout('reload', 30_000, []); }
      if (verb === 'ping' && reloadTried) throw new ShardTimeout('ping', 5_000, []);
      return call(verb, args);
    };
    const rec = await runPlan(planOf([fightLoot(3)]), ports, spawnsOf(row('0x01E20010', 1, 30)));
    expect(notes(rec)).toMatch(/waiting up to 30 s for a respawn/);
    expect(rec.failure?.reason ?? '').not.toMatch(/lost the server/);
  });

  it('strict mode (OPTS.strict) lets the reload through in the play phase: no skip refusal', async () => {
    const { w, rec } = await run(true);
    expect(w.reloads).toHaveLength(1);
    expect(notes(rec)).not.toMatch(/skip:/);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------ granted drops (owner ruling 2026-12-22)

describe('a probabilistic creature drop is granted after a looted corpse without the item', () => {
  const G = 0x80001;
  const grantLoot = (cap = 12, chance = 0.2): Action => ({ kind: 'fightLoot', creature: GOLEM, item: ITEM, cap, chance });
  const gives = (w: World): string[] => afterSetup(w).filter((l) => l.startsWith('give '));
  const NOTE = `${TOKEN_NAME} (${ITEM}) granted by the test after 1 kill(s): drop chance 20% from ${GOLEM_NAME}`;

  it('the first looted kill without the item: the shard gives it, the step passes, and the note and the guide record name the grant', async () => {
    const { w, agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: G }, { at: 12_000, guid: 2 }];
    const rec = await runPlan(planOf([grantLoot()]), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass', classification: null, failure: null });
    expect(agent.loots.map((l) => l.container)).toEqual([G]); // one kill, one looted corpse: the second kill is never waited for
    expect(gives(w)).toEqual([`give ${ITEM}`]);
    expect(w.inv.get(String(ITEM))).toBe(1);
    expect(rec.steps[0].actions.join('\n')).toContain(NOTE);
    expect(rec.granted).toEqual([{ step: 's0', item: { wcid: ITEM, name: TOKEN_NAME }, creature: { wcid: GOLEM, name: GOLEM_NAME }, chance: 0.2, kills: 1 }]);
    expect(lastAutoplay(agent)).toEqual({ attack: false, nav: false });
  });

  it('report.json carries the granted list and summary.md says a drop was granted, so the pass is not read as a natural drop', async () => {
    const { agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: G }];
    const rec = await runPlan(planOf([grantLoot()]), ports, OPTS);
    const report = buildReport({ runId: 'r', label: 'l', startedAt: 't', guidesSha: 'a'.repeat(16), playbookSha: 'a'.repeat(16), clientSha: 'c', character: 'Ch', strict: true }, [rec], null, []);
    expect(JSON.parse(JSON.stringify(report)).guides[0].granted).toEqual(rec.granted);
    const text = renderSummary(report).join('\n');
    expect(text).toContain(`creature drops granted by the test`);
    expect(text).toContain(`G: ${TOKEN_NAME} (${ITEM}) at s0 from ${GOLEM_NAME} (${GOLEM}), chance 20%, after 1 kill(s)`);
    expect(text).toContain('(test granted 1 drop)');
    expect(text).toMatch(/\| G \| A \| full \| pass \(test granted 1 drop\) \|/); // still a pass: the exit code does not change
  });

  it('the item dropping naturally on kill 1 wins: no give, no grant record', async () => {
    const { w, agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: G, drops: true }];
    const rec = await runPlan(planOf([grantLoot()]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'pass', failure: null });
    expect(gives(w)).toEqual([]);
    expect(rec.granted).toBeUndefined();
    expect(rec.steps[0].actions.join('\n')).toMatch(/item held after 1 kill\(s\)/);
    expect(rec.steps[0].actions.join('\n')).not.toMatch(/granted by the test/);
  });

  it('a guaranteed drop (no chance on the action) that does not drop is still strict:notdropped, and nothing is given', async () => {
    const { w, agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 1 }, { at: 12_000, guid: 2 }, { at: 20_000, guid: 3 }];
    const rec = await runPlan(planOf([fightLoot(2)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^notdropped: 2 kill\(s\) of Sparring Golem \(cap 2\)/);
    expect(gives(w)).toEqual([]);
    expect(rec.granted).toBeUndefined();
  });

  it('a failed grant (the shard refuses the give) is runner:grant-failed, not strict:notdropped, and nothing is recorded as granted', async () => {
    const { w, agent, ports } = rig();
    w.giveMode = 'err';
    agent.kills = [{ at: 4000, guid: G }];
    const rec = await runPlan(planOf([grantLoot()]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^grant-failed: give 12709 for Academy Token after 1 kill\(s\) of Sparring Golem: /);
    expect(rec.failure?.reason).toContain('noweenie');
    expect(rec.granted).toBeUndefined();
    expect(lastAutoplay(agent)).toEqual({ attack: false, nav: false });
  });

  it('a give the shard answers OK but that leaves the item unheld is also runner:grant-failed', async () => {
    const { w, agent, ports } = rig();
    w.giveMode = 'noop';
    agent.kills = [{ at: 4000, guid: G }];
    const rec = await runPlan(planOf([grantLoot()]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^grant-failed: give 12709 .* still not held after 1 kill\(s\)/);
    expect(rec.granted).toBeUndefined();
  });

  it('no grant happens before a kill: nothing engaged is nodropper with no give', async () => {
    const { w, agent, ports } = rig();
    agent.targetFrom = null;
    const rec = await runPlan(planOf([grantLoot()]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^nodropper: /);
    expect(gives(w)).toEqual([]);
    expect(rec.granted).toBeUndefined();
  });

  it('a corpse that was already there is not this fight\'s kill: no loot of it and no grant', async () => {
    const { w, agent, ports } = rig();
    agent.targetFrom = null;
    agent.oldCorpses = [{ guid: 0x77, name: `Corpse of ${GOLEM_NAME}` }];
    const rec = await runPlan(planOf([grantLoot()]), ports, OPTS);
    expect(rec.failure?.reason).toMatch(/^nodropper: /);
    expect(agent.loots).toEqual([]);
    expect(gives(w)).toEqual([]);
  });

  it('a loot read that was not clean (a name left unresolved, or an item left untried) may have missed the item: no grant, the cap ends as strict:notdropped as before', async () => {
    for (const reply of [{ unnamed: 1 }, { notTried: ['Academy Token'] }]) {
      const { w, agent, ports } = rig();
      agent.kills = [{ at: 4000, guid: 0x10 }];
      agent.loot = async (c, m) => (agent.loots.push({ container: c, match: m }), { ok: true, taken: [], ...reply });
      const rec = await runPlan(planOf([grantLoot(1)]), ports, OPTS);
      expect(rec, JSON.stringify(reply)).toMatchObject({ result: 'fail', classification: 'strict' });
      expect(rec.failure?.reason).toMatch(/^notdropped: 1 kill\(s\)/);
      expect(gives(w), JSON.stringify(reply)).toEqual([]);
      expect(rec.granted).toBeUndefined();
    }
    // Control: the same stub with a clean read (unnamed 0, nothing untried) is granted.
    const { w, agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 0x10 }];
    agent.loot = async (c, m) => (agent.loots.push({ container: c, match: m }), { ok: true, taken: [], unnamed: 0, notTried: [] });
    const rec = await runPlan(planOf([grantLoot(1)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(gives(w)).toEqual([`give ${ITEM}`]);
  });

  it('the [run] result line marks a granted pass, and a natural pass is unmarked', async () => {
    const lines: string[] = [];
    const a = rig();
    a.ports.log = (l) => { lines.push(l); };
    a.agent.kills = [{ at: 4000, guid: G }];
    await runPlan(planOf([grantLoot()]), a.ports, OPTS);
    expect(lines).toContain('[run] G PASS (test granted 1 drop)');
    lines.length = 0;
    const b = rig();
    b.ports.log = (l) => { lines.push(l); };
    b.agent.kills = [{ at: 4000, guid: G, drops: true }];
    await runPlan(planOf([grantLoot()]), b.ports, OPTS);
    expect(lines).toContain('[run] G PASS');
  });

  it('the STRICT banner says the test gave drops when it did, and keeps its old claim when it did not', async () => {
    const hdr = { runId: 'r', label: 'l', startedAt: 't', guidesSha: 'a'.repeat(16), playbookSha: 'a'.repeat(16), clientSha: 'c', character: 'Ch', strict: true };
    const a = rig();
    a.agent.kills = [{ at: 4000, guid: G }];
    const granted = await runPlan(planOf([grantLoot()]), a.ports, OPTS);
    const withGrant = renderSummary(buildReport(hdr, [granted], null, [])).join('\n');
    expect(withGrant).toMatch(/STRICT RUN\*\*: .* EXCEPT 1 probabilistic creature drop the test gave after a looted corpse without the item/);
    expect(withGrant).not.toContain('a pass here means the guide was played for real');
    const b = rig();
    b.agent.kills = [{ at: 4000, guid: G, drops: true }];
    const natural = await runPlan(planOf([grantLoot()]), b.ports, OPTS);
    const plain = renderSummary(buildReport(hdr, [natural], null, [])).join('\n');
    expect(plain).toContain('a pass here means the guide was played for real.');
    expect(plain).not.toContain('EXCEPT');
  });

  it('a corpse that could not be opened may have held the item: no grant, the cap ends as runner:loot-failed', async () => {
    const { w, agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: 0x10 }];
    agent.loot = async (c, m) => (agent.loots.push({ container: c, match: m }), { ok: false, message: 'too far' });
    const rec = await runPlan(planOf([grantLoot(1)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^loot-failed: /);
    expect(gives(w)).toEqual([]);
    expect(rec.granted).toBeUndefined();
  });

  it('the corpse an earlier fight step made is looted first, and an empty one grants after "1 kill"', async () => {
    const { w, agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: G }];
    const rec = await runPlan(planOf([fight(1), grantLoot()]), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass', failure: null });
    expect(agent.loots.map((l) => l.container)).toEqual([G]);
    expect(gives(w)).toEqual([`give ${ITEM}`]);
    expect(rec.granted).toEqual([{ step: 's0', item: { wcid: ITEM, name: TOKEN_NAME }, creature: { wcid: GOLEM, name: GOLEM_NAME }, chance: 0.2, kills: 1 }]);
  });

  it('the gate stays shut for everything else: the grant opens `give` only inside its own window, and the very next give is refused', async () => {
    const { w, agent, ports } = rig();
    agent.kills = [{ at: 4000, guid: G }];
    const rec = await runPlan(planOf([grantLoot(), shard(`give ${ITEM}`)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^skip:give: /);
    expect(gives(w)).toEqual([`give ${ITEM}`]); // the grant's; the planned one never reached the shard
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------ the walk-in

describe('walk-in: a creature that stands there but that Auto Fight\'s engage rule refuses is walked to by the runner', () => {
  const LOS = 'no line of fire (blocked 2 m along it by a wall)';
  const RANGE = 'out of range (12 m, reach 8 m)';
  const TARGET = 0x500;
  const NEAR = { name: GOLEM_NAME, kind: 'monster' };
  const notes = (rec: { steps: Array<{ actions: string[] }> }): string => rec.steps[0].actions.join('\n');
  interface Walk { target: string; within?: number; timeoutS?: number; line?: boolean; clear?: boolean; at: number }

  /**
   * A scene with the golem standing 6 m off, never engaged by Auto Fight. `verdict(now)` is the page's engage verdict for it (a refusal text, or null for "would engage"). A walk to it
   * (recorded in `walks` and, in order with the Auto Fight calls, in `agent.calls`) takes 4 s, brings it to 1.5 m, and lets Auto Fight kill it 3 s later (the item drops), unless `failText`.
   */
  const scene = (verdict: (now: number, guid: number) => string | null, o: { failText?: string; throwText?: string; hold?: boolean; objects?: (walked: boolean) => Array<Record<string, unknown>>; noVerdictPort?: boolean; wholeNull?: boolean; noLineText?: string; onWalk?: () => void } = {}) => {
    const { w, agent, ports } = rig();
    agent.targetFrom = null;
    agent.near = () => [NEAR]; // creaturesNear: present, for the respawn decision
    const a = agent as unknown as Record<string, unknown>;
    let walked = false;
    const walks: Walk[] = [];
    const asked: number[][] = [];
    /** The page has an engage rule to ask only while a run is installed: stopped by the fallback pause (`autoplay off`), it answers null for the whole call (AgentApi.engageVerdicts). A `hold` pause keeps it. */
    const runOff = (): boolean => [...agent.calls].reverse().find((c) => c.startsWith('autoplay '))?.startsWith('autoplay off') === true;
    if (o.hold) a.hold = async (mode: 'pause' | 'resume') => { agent.calls.push(`hold ${mode}`); return { ok: true, held: mode === 'pause' }; };
    a.objectsNear = async () => (o.objects ? o.objects(walked) : [{ guid: TARGET, name: GOLEM_NAME, kind: 'monster', dist: walked ? 1.5 : 6 }]);
    if (!o.noVerdictPort) {
      a.engageVerdicts = async (g: number[]) => { asked.push(g); return o.wholeNull || runOff() ? null : Object.fromEntries(g.map((x) => [String(x), verdict(w.now, x)])); };
    }
    a.walkTo = async (target: string, opts?: { within?: number; timeoutS?: number; line?: boolean; clear?: boolean }) => {
      agent.calls.push(`walk ${target}`);
      walks.push({ target, ...(opts?.within !== undefined ? { within: opts.within } : {}), ...(opts?.timeoutS !== undefined ? { timeoutS: opts.timeoutS } : {}), ...(opts?.line !== undefined ? { line: opts.line } : {}), ...(opts?.clear !== undefined ? { clear: opts.clear } : {}), at: w.now });
      w.now += 4000;
      if (o.throwText !== undefined) throw new Error(o.throwText);
      if (o.failText !== undefined) return { ok: false, text: o.failText };
      o.onWalk?.();
      // The walker arrived within reach (ok) but the creature still cannot be hit from there (a house wall between): it did not come nearer for the fight, so no kill follows.
      if (o.noLineText !== undefined) return { ok: true, noLine: true, text: o.noLineText };
      walked = true;
      agent.targetFrom = w.now;
      agent.kills = [...agent.kills, { at: w.now + 3000, guid: 0x80001, drops: true }];
      return { ok: true, text: 'arrived' };
    };
    return { w, agent, ports, walks, asked };
  };
  const navOn = (a: Agent): boolean => a.autoplays.some((o) => o.nav);

  it('a line-of-fire refusal at the first status poll walks in at once (before the engage window), Auto Fight paused during the walk and resumed after, and the kill then proceeds', async () => {
    const { agent, ports, walks, asked } = scene(() => LOS);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass', classification: null });
    expect(walks).toHaveLength(1);
    expect(walks[0].target).toBe(`#${TARGET.toString(16)}`);
    expect(walks[0].within).toBe(FIGHT_WALKIN_WITHIN_M);
    expect(FIGHT_WALKIN_WITHIN_M).toBe(2);
    expect(walks[0].at).toBeGreaterThanOrEqual(10_000); // the first status poll
    expect(walks[0].at).toBeLessThan(FIGHT_ENGAGE_MS); // not the window
    expect(asked).toEqual([[TARGET]]);
    const i = agent.calls.indexOf(`walk #${TARGET.toString(16)}`);
    expect(agent.calls[i - 1]).toBe('autoplay off'); // paused for the walk
    expect(agent.calls[i + 1]).toBe('autoplay attack'); // resumed after it
    expect(agent.autoplays.filter((o) => o.attack).every((o) => !o.nav)).toBe(true); // no escalation
    expect(notes(rec)).toMatch(/Sparring Golem is present but not engaged: no line of fire \(blocked 2 m along it by a wall\); walked in \(1\.5 m from it\)/);
  });

  it('an out-of-range refusal at the start does not walk in until the engage window expires, then does', async () => {
    const { w, ports, walks } = scene(() => RANGE);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass' });
    expect(walks).toHaveLength(1);
    expect(walks[0].at).toBeGreaterThan(FIGHT_ENGAGE_MS); // the 10 s poll saw the refusal and waited
    expect(walks[0].at).toBeLessThan(FIGHT_ENGAGE_MS + 5000);
    expect(notes(rec)).toMatch(/is present but not engaged: out of range \(12 m, reach 8 m\); walked in/);
    expect(w.now).toBeGreaterThan(FIGHT_ENGAGE_MS);
  });

  it('at the window the walk-in does not depend on the playbook naming a respawnS (a respawning spawn row and none), and it replaces the old Nav escalation', async () => {
    const spawns = { ...OPTS, spawns: { [String(GOLEM)]: [{ cell: '0x01E20010', x: 1, y: 10, z: 0, realm: 0, via: 'direct' as const, respawnS: 30 }] } };
    for (const o of [OPTS, spawns]) {
      // The first poll (10 s) sees no refusal; the refusal comes later, so only the window can walk.
      const { ports, walks, agent } = scene((now) => (now < 15_000 ? null : LOS));
      const rec = await runPlan(planOf([fightLoot(3)]), ports, o);
      expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass' });
      expect(walks).toHaveLength(1);
      expect(walks[0].at).toBeGreaterThan(FIGHT_ENGAGE_MS);
      expect(navOn(agent)).toBe(false);
      expect(notes(rec)).not.toMatch(/waiting up to/);
    }
  });

  it('a null verdict (the rule would engage it) never walks: the old escalation runs and the failure says what the rule said', async () => {
    const { ports, walks, agent } = scene(() => null);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(walks).toEqual([]);
    expect(navOn(agent)).toBe(true);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^nodropper: no Sparring Golem found or engaged within 80 s with Attack plus Nav \(0 kill\(s\) so far\); Sparring Golem was there, last engage verdict: none \(its engage rule would accept it\)$/);
  });

  it('an "other" refusal (another player\'s pet, not in view, not a target) is noted and never walked to', async () => {
    for (const why of ['another player\'s pet', 'not in view', 'not a target']) {
      const { ports, walks, asked } = scene(() => why);
      const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
      expect(asked.length, why).toBeGreaterThan(0); // the verdict WAS read (the positive control: only the classification stops the walk)
      expect(walks, why).toEqual([]);
      expect(notes(rec), why).toContain(`Sparring Golem is present but not engaged: ${why}; not walking in`);
      expect(rec.failure?.reason, why).toContain(`last engage verdict: ${why}`);
    }
  });

  it('a failed walk carries the walker\'s text in the note and in the final failure, Auto Fight is resumed after it, and at most FIGHT_WALKIN_MAX walk-ins are made however long the refusal lasts', async () => {
    const text = 'stopped: a door only a lever opens (the Hall Door)';
    const { ports, walks, agent } = scene(() => LOS, { failText: text });
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(FIGHT_WALKIN_MAX).toBe(2);
    expect(walks).toHaveLength(2); // the first poll, then the window; the escalated window's end finds the cap
    expect(notes(rec)).toContain(`is present but not engaged: ${LOS}; walk-in failed: ${text}`);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toContain(`last engage verdict: ${LOS} (2 walk-in(s), the last failed: ${text})`);
    for (const g of walks.map((x) => agent.calls.indexOf(`walk ${x.target}`))) expect(agent.calls[g - 1]).toBe('autoplay off');
    expect(agent.calls.filter((c) => c.startsWith('walk ')).length).toBe(2);
    // Each walk was followed by a resume (an `autoplay attack` call straight after it).
    agent.calls.forEach((c, i) => { if (c.startsWith('walk ')) expect(agent.calls[i + 1]).toBe('autoplay attack'); });
    expect(navOn(agent)).toBe(true); // the old escalation still runs after the walk-ins
  });

  describe('the walk-in asks for the line of fire and does not count an arrival outside it (strict FacilityHubColier run 7)', () => {
    const OUTSIDE = 'arrived (2.0 m from Heavy Drudge Prowler), but it can\'t be hit from here; no line of fire to it (blocked 1 m along it by a wall)';

    it('the walk-in passes line: true (and nothing else of the kind: the other walks of the runner carry no line)', async () => {
      const { ports, walks } = scene(() => LOS);
      await runPlan(planOf([fightLoot(3)]), ports, OPTS);
      expect(walks[0].line).toBe(true);
      // The walk-in clears nothing on the way: the fight step counts its own kills (AgentPort.walkHooks).
      expect(walks[0].clear).toBe(false);
      // The runner's other walkTo calls (executor.ts: a guide's walk, the lever doors, the npc walk) pass no options at all, so no `line`.
      const src = readFileSync(new URL('../tools/playtest/executor.ts', import.meta.url), 'utf8');
      const withLine = src.split('\n').filter((l) => /walkTo\(/.test(l) && /line:\s*true/.test(l));
      expect(withLine).toHaveLength(1);
      expect(withLine[0]).toContain('FIGHT_WALKIN_WITHIN_M');
    });

    it('an arrival the walker marks noLine whose engage verdict is still a refusal is NOT walked in: the note and the final failure say it ended outside the line of fire, and the cap of 2 still applies', async () => {
      const { ports, walks, agent } = scene(() => LOS, { noLineText: OUTSIDE });
      const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
      expect(walks).toHaveLength(FIGHT_WALKIN_MAX);
      expect(notes(rec)).toContain(`is present but not engaged: ${LOS}; walk-in ended outside the line of fire: ${OUTSIDE}`);
      expect(notes(rec)).not.toMatch(/walked in \(/);
      expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
      expect(rec.failure?.reason).toContain(`last engage verdict: ${LOS} (2 walk-in(s), the last failed: ended outside the line of fire: ${OUTSIDE.slice(0, 120)}`);
      agent.calls.forEach((c, i) => { if (c.startsWith('walk ')) expect(agent.calls[i + 1]).toBe('autoplay attack'); });
    });

    it('a noLine arrival counts as walked in when the engage verdict read after the walk has cleared (the page\'s own rule accepts the creature now)', async () => {
      let cleared = false;
      const { ports, walks, asked } = scene(() => (cleared ? null : LOS), { noLineText: OUTSIDE, onWalk: () => { cleared = true; } });
      const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
      expect(notes(rec)).toMatch(/is present but not engaged: no line of fire \(blocked 2 m along it by a wall\); walked in \(/);
      expect(notes(rec)).not.toContain('ended outside the line of fire');
      expect(walks).toHaveLength(1);
      // The first read (before the pause) and the re-read after the walk.
      expect(asked.length).toBeGreaterThanOrEqual(2);
      void rec;
    });
  });

  it('the creature is the nearest live one of that name: another name, a dying one and a corpse nearer are ignored, and the first poll asks for every live one of that name, nearest first', async () => {
    const objects = () => [
      { guid: 0x401, name: 'Someone Else', kind: 'monster', dist: 1 },
      { guid: 0x402, name: GOLEM_NAME, kind: 'monster', dist: 2, dying: true },
      { guid: 0x403, name: GOLEM_NAME, kind: 'corpse', dist: 3 },
      { guid: 0x501, name: GOLEM_NAME, kind: 'monster', dist: 9 },
      { guid: TARGET, name: GOLEM_NAME, kind: 'monster', dist: 6 },
    ];
    const { ports, walks, asked } = scene(() => LOS, { objects });
    await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(asked[0]).toEqual([TARGET, 0x501]); // the first poll asks for every one of that name, nearest first
    expect(walks[0].target).toBe(`#${TARGET.toString(16)}`);
  });

  it('no verdict to read (a port without engageVerdicts, or a page with no run going) means no walk-in and no change to the failure text', async () => {
    for (const o of [{ noVerdictPort: true }, { wholeNull: true }]) {
      const { ports, walks, agent } = scene(() => LOS, o);
      const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
      expect(walks).toEqual([]);
      expect(navOn(agent)).toBe(true);
      expect(rec.failure?.reason).toBe(`nodropper: no ${GOLEM_NAME} found or engaged within ${(FIGHT_ENGAGE_MS + FIGHT_ESCALATED_ENGAGE_MS) / 1000} s with Attack plus Nav (0 kill(s) so far)`);
    }
  });

  it('an ABSENT creature keeps today\'s behaviour exactly: the landblock reload, then the respawn wait, no verdict asked, no walk, and the failure text has no walk-in tail', async () => {
    const { w, agent, ports, walks, asked } = scene(() => LOS, { objects: () => [] });
    agent.near = () => [];
    const a = agent as unknown as Record<string, unknown>;
    a.bodyAt = async () => ({ cell: 0x01E20010, x: 1, y: 10, z: 0 });
    a.walkToPoint = async () => ({ ok: true, text: 'arrived' });
    const spawns = { ...OPTS, spawns: { [String(GOLEM)]: [{ cell: '0x01E20010', x: 1, y: 10, z: 0, realm: 0, via: 'direct' as const, respawnS: 30 }] } };
    const rec = await runPlan(planOf([shard('navto npc 12698'), { kind: 'agent', op: 'travel', timeoutMs: 60_000 }, fightLoot(3)]), ports, spawns);
    expect(w.reloads).toEqual(['lb 01E2']);
    expect(notes(rec)).toMatch(/shard reload lb 01E2 => /);
    expect(notes(rec)).toMatch(/still absent after the landblock reload: the respawn wait applies/);
    expect(notes(rec)).toMatch(/waiting up to 30 s for a respawn/);
    expect(asked).toEqual([]);
    expect(walks).toEqual([]);
    expect(rec.failure?.reason).toMatch(/^nodropper: .*; waited 30 s for a respawn first$/);
  });

  // ---- review of #887 (F1 to F5)

  it('F1: `no line of fire known` (the client cannot say yet) does not walk at the first poll; the window does', async () => {
    const { ports, walks } = scene(() => 'no line of fire known');
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass' });
    expect(walks).toHaveLength(1);
    expect(walks[0].at).toBeGreaterThan(FIGHT_ENGAGE_MS);
  });

  it('F1: the first poll walks only when EVERY creature of that name is refused: one that Auto Fight would fight (null) stops the walk, the window still walks to the nearest', async () => {
    const objects = () => [{ guid: TARGET, name: GOLEM_NAME, kind: 'monster', dist: 6 }, { guid: 0x501, name: GOLEM_NAME, kind: 'monster', dist: 9 }];
    const { ports, walks, asked } = scene((_now, guid) => (guid === TARGET ? LOS : null), { objects });
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass' });
    expect(asked[0]).toEqual([TARGET, 0x501]); // the poll asked about both
    expect(walks).toHaveLength(1);
    expect(walks[0].at).toBeGreaterThan(FIGHT_ENGAGE_MS); // not at the poll
    expect(asked[asked.length - 1]).toEqual([TARGET]); // the window asks the nearest only, as before
    // control: when both are refused the poll walks.
    const both = scene(() => LOS, { objects });
    await runPlan(planOf([fightLoot(3)]), both.ports, OPTS);
    expect(both.walks[0].at).toBeLessThan(FIGHT_ENGAGE_MS);
  });

  it('F1: a fight that is going is not interrupted at the first poll (target engaged, its health changing): no walk even with the nearest of that name refused', async () => {
    const { agent, ports, walks } = scene(() => LOS);
    agent.targetFrom = 0;
    agent.targetHealth = (now) => 1 - now / 100_000;
    agent.kills = [{ at: 25_000, guid: 0x80002, drops: true }];
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass' });
    expect(walks).toEqual([]);
  });

  it('F1: after a kill of this action the first poll does not walk (the next one is walked to at the window, if still refused)', async () => {
    const { agent, ports, walks } = scene(() => LOS);
    agent.kills = [{ at: 2000, guid: 0x80003 }]; // a kill with no drop: the fight goes on
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass' });
    expect(walks).toHaveLength(1);
    expect(walks[0].at).toBeGreaterThan(FIGHT_ENGAGE_MS);
  });

  it('F1: blows landing (Auto Fight is fighting something) stop the window walk-in too: the escalation runs as it did, and no walk is made', async () => {
    const { agent, ports, walks } = scene(() => LOS);
    agent.blows = (now) => Math.floor(now / 2000);
    const rec = await runPlan(planOf([fightLoot(3)]), ports, { ...OPTS, guideTimeoutMs: 300_000 });
    expect(walks).toEqual([]);
    expect(navOn(agent)).toBe(true);
    expect(rec.failure?.reason ?? '').not.toMatch(/walk-in/);
  });

  it('F2: with less than 20 s of the step\'s budget left a walk-in is not started; with the budget it is (control)', async () => {
    const verdict = (now: number): string | null => (now < 15_000 ? null : LOS); // only the window can walk
    const tight = scene(verdict);
    await runPlan(planOf([fightLoot(3)]), tight.ports, { ...OPTS, guideTimeoutMs: 30_000 });
    expect(tight.walks).toEqual([]);
    const roomy = scene(verdict);
    const rec = await runPlan(planOf([fightLoot(3)]), roomy.ports, { ...OPTS, guideTimeoutMs: 120_000 });
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass' });
    expect(roomy.walks).toHaveLength(1);
  });

  it('F2: the walk\'s timeout is the 60 s default, and is capped to the step\'s remaining time less 5 s', async () => {
    const verdict = (now: number): string | null => (now < 15_000 ? null : LOS);
    const roomy = scene(verdict);
    await runPlan(planOf([fightLoot(3)]), roomy.ports, { ...OPTS, guideTimeoutMs: 600_000 });
    expect(roomy.walks[0].timeoutS).toBe(60);
    const capped = scene(verdict);
    await runPlan(planOf([fightLoot(3)]), capped.ports, { ...OPTS, guideTimeoutMs: 50_000 });
    const at = capped.walks[0].at;
    expect(capped.walks[0].timeoutS).toBe(Math.floor((50_000 - at) / 1000) - 5);
    expect(capped.walks[0].timeoutS).toBeLessThan(60);
  });

  it('F3: the verdicts are read before Auto Fight is paused: on a port without `hold` the page has no engage rule once the run is stopped (the fake then answers null), and the walk still happens', async () => {
    const { agent, ports, walks, asked } = scene(() => LOS); // the default fake agent has no `hold`: the pause is `autoplay off`
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass' });
    expect(walks).toHaveLength(1);
    expect(asked).toHaveLength(1);
    const i = agent.calls.indexOf(`walk #${TARGET.toString(16)}`);
    expect(agent.calls[i - 1]).toBe('autoplay off');
  });

  it('F3: on a port WITH `hold` the pause and resume are the hold calls, and the verdict is still readable while held', async () => {
    const { agent, ports, walks } = scene(() => LOS, { hold: true });
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass' });
    expect(walks).toHaveLength(1);
    const i = agent.calls.indexOf(`walk #${TARGET.toString(16)}`);
    expect(agent.calls[i - 1]).toBe('hold pause');
    expect(agent.calls[i + 1]).toBe('hold resume');
  });

  it('F4: after a walk-in the failure does not claim "within 80 s": it says the elapsed time, the engage windows and the walk-ins', async () => {
    const { ports } = scene(() => LOS, { failText: 'stopped: a door only a lever opens' });
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    const reason = rec.failure?.reason ?? '';
    expect(reason).not.toMatch(/within 80 s/);
    const m = /^nodropper: no Sparring Golem found or engaged in (\d+) s \(the 80 s of engage windows plus 2 walk-in\(s\)\) with Attack plus Nav/.exec(reason);
    expect(m, reason).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThan(80); // the two 4 s walks and the 10 s poll's lead are in it
  });

  it('F5: an error the walk THROWS ends the step like any agent-call error (a failed step, the message kept, no "walk-in failed" note), with Auto Fight resumed once and ended off; only a not-ok answer is a failed walk', async () => {
    const { agent, ports, walks } = scene(() => LOS, { throwText: 'the walker exploded' });
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(walks).toHaveLength(1);
    expect(rec.result).toBe('fail');
    expect(JSON.stringify(rec.failure)).toContain('the walker exploded');
    expect(notes(rec)).not.toMatch(/walk-in failed/);
    const i = agent.calls.indexOf(`walk #${TARGET.toString(16)}`);
    expect(agent.calls[i + 1]).toBe('autoplay attack'); // the resume was still tried
    expect(agent.calls[agent.calls.length - 1]).toBe('autoplay off');
  });

  it('engageRefusal classifies every reason the engage rule can give: line of fire and range walk, everything else does not', () => {
    expect(engageRefusal('no line of fire (blocked 2 m along it by a wall)')).toBe('line');
    expect(engageRefusal('no line of fire (blocked 6 m along it)')).toBe('line');
    expect(engageRefusal('no line of fire known')).toBe('line');
    expect(engageRefusal('out of range (12 m, reach 8 m)')).toBe('range');
    expect(engageRefusal('another player\'s pet')).toBe('other');
    expect(engageRefusal('not in view')).toBe('other');
    expect(engageRefusal('not a target')).toBe('other');
    expect(engageRefusal('not the quest target')).toBe('other');
    expect(engageRefusal('something the page says tomorrow')).toBe('other');
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------ walk kills

describe('a creature the step\'s own walk killed belongs to the step\'s fight (WalkHooks.killed)', () => {
  const CORPSE = 0x90001;
  /** The server's navto and the trip it starts: two actions of one step. */
  const trip: Action[] = [shard('navto npc 12698'), { kind: 'agent', op: 'travel', timeoutMs: 60_000 }];
  /** A rig whose trip fights: it kills `name` on the way, leaving CORPSE (listed in the scene; `drops` puts the item on it). `credit` marks the step done with the trip. */
  const walking = (o: { name?: string; wcid?: number; drops?: boolean; credit?: boolean; /** The corpse the walk reports; null: none was seen. */ corpse?: number | null; /** false: the scene at the fight lists no corpse of it. */ listed?: boolean } = {}) => {
    const r = rig();
    let hooks: WalkHooks | null = null;
    r.agent.kills = o.listed === false ? [] : [{ at: 0, guid: CORPSE, drops: o.drops === true }];
    const corpse = o.corpse === null ? {} : { corpse: o.corpse ?? CORPSE };
    const a = r.agent as unknown as { walkHooks: (h: WalkHooks) => void; travel: () => Promise<unknown> };
    a.walkHooks = (h) => { hooks = h; };
    a.travel = async () => { hooks!.killed!({ name: o.name ?? GOLEM_NAME, guid: 0x500, ...(o.wcid !== undefined ? { wcid: o.wcid } : {}), ...corpse }); if (o.credit) r.w.done.add('s0'); return { ok: true, text: 'arrived', reason: null, elapsedMs: 1 }; };
    return r;
  };
  const notesOf = (rec: Awaited<ReturnType<typeof runPlan>>): string => rec.steps.flatMap((s) => s.actions).join('\n');

  it('a loot fight loots that corpse first and never starts Auto Fight when the item is on it', async () => {
    const { agent, ports } = walking({ drops: true });
    const rec = await runPlan(planOf([...trip, fightLoot(3)]), ports, OPTS);
    expect(rec.failure).toBeNull();
    expect(agent.loots.map((l) => l.container)).toEqual([CORPSE]);
    expect(agent.calls).not.toContain('autoplay attack');
    expect(notesOf(rec)).toContain('1 Sparring Golem killed by this step\'s own walk(s) counted');
  });

  it('a fight step that has its kills from the walk goes on without looking for another creature', async () => {
    const { agent, ports } = walking({ credit: true });
    const rec = await runPlan(planOf([...trip, fight(1)]), ports, OPTS);
    expect(rec.failure).toBeNull();
    expect(agent.calls).not.toContain('autoplay attack');
    expect(notesOf(rec)).toContain('=> 1 kill(s)');
  });

  it('the walk\'s kill adds to Auto Fight\'s own: a fight for 2 needs one more', async () => {
    const { agent, ports } = walking();
    agent.kills.push({ at: 4000, guid: 0x80002, credit: true });
    const rec = await runPlan(planOf([...trip, fight(2)]), ports, OPTS);
    expect(rec.failure).toBeNull();
    expect(notesOf(rec)).toContain('=> 2 kill(s)');
    // The walk's corpse, still lying there, is not counted a second time: Auto Fight has to make the other kill.
    expect(agent.calls).toContain('autoplay attack');
  });

  it('a loot fight whose whole cap the walk killed is notdropped, with no Auto Fight', async () => {
    const { agent, ports } = walking();
    const rec = await runPlan(planOf([...trip, fightLoot(1)]), ports, OPTS);
    expect(rec.failure?.reason).toMatch(/^notdropped: 1 kill\(s\) of Sparring Golem \(cap 1\)/);
    expect(agent.loots.map((l) => l.container)).toEqual([CORPSE]);
    expect(agent.calls).not.toContain('autoplay attack');
  });

  it('a namesake with another class id is not counted', async () => {
    const { agent, ports } = walking({ wcid: GOLEM + 1, drops: true });
    agent.kills.push({ at: 4000, guid: 0x80002, drops: true });
    const rec = await runPlan(planOf([...trip, fightLoot(3)]), ports, OPTS);
    expect(rec.failure).toBeNull();
    expect(agent.loots.map((l) => l.container)).toEqual([0x80002]);
  });

  it('the class ids decide alone when both are known: the fought one under another name is counted', async () => {
    const { agent, ports } = walking({ wcid: GOLEM, name: 'Golem of Another Name', drops: true });
    const rec = await runPlan(planOf([...trip, fightLoot(3)]), ports, OPTS);
    expect(rec.failure).toBeNull();
    expect(agent.loots.map((l) => l.container)).toEqual([CORPSE]);
  });

  it('a kill with no class id is matched by its name', async () => {
    const { agent, ports } = walking({ credit: true });
    const rec = await runPlan(planOf([...trip, fight(1)]), ports, OPTS);
    expect(notesOf(rec)).toContain('1 Sparring Golem killed by this step\'s own walk(s) counted');
  });

  it('a kill whose corpse was not seen is not counted at the handover', async () => {
    const { agent, ports } = walking({ corpse: null, listed: false });
    agent.kills.push({ at: 4000, guid: 0x80002, credit: true });
    const rec = await runPlan(planOf([...trip, fight(1)]), ports, OPTS);
    expect(agent.calls).toContain('autoplay attack');
    expect(notesOf(rec)).not.toContain('own walk(s) counted');
  });

  it('a walk corpse that comes into view only later is counted once', async () => {
    const { agent, ports } = walking({ listed: false });
    agent.kills.push({ at: 4000, guid: CORPSE });
    const rec = await runPlan(planOf([...trip, fight(2)]), ports, OPTS);
    expect(rec.failure).not.toBeNull();
    expect(notesOf(rec)).not.toContain('=> 2 kill(s)');
  });

  it('a loot step: a kill whose corpse is not listed neither counts nor blocks the spawn reload', async () => {
    const { w, agent, ports } = walking({ listed: false });
    agent.targetFrom = null;
    (agent as unknown as Record<string, unknown>).bodyAt = async () => ({ cell: 0x01E20010, x: 1, y: 10, z: 0 });
    agent.near = () => [];
    const spawns = { [String(GOLEM)]: [{ cell: '0x01E20010', x: 1, y: 10, z: 0, realm: 0, via: 'direct' as const, respawnS: 30 }] };
    await runPlan(planOf([...trip, fightLoot(3)]), ports, { ...OPTS, spawns });
    expect(w.reloads).toHaveLength(1);
  });

  it('a creature of another kind changes nothing', async () => {
    const { agent, ports } = walking({ name: 'Drudge Prowler', drops: true });
    agent.kills.push({ at: 4000, guid: 0x80002, drops: true });
    const rec = await runPlan(planOf([...trip, fightLoot(3)]), ports, OPTS);
    expect(rec.failure).toBeNull();
    expect(agent.loots.map((l) => l.container)).toEqual([0x80002]);
  });

  it('a kill an earlier step\'s walk made is not this step\'s', async () => {
    const { agent, ports, w } = walking({ credit: true });
    agent.kills.push({ at: 4000, guid: 0x80002, credit: false, drops: true });
    const plan = planOf(trip);
    plan.steps.push({ ...stepOf('s1', [fight(1)]), idx: 1 });
    const loot = agent.scene;
    agent.scene = async () => { if (w.now >= 4000) w.done.add('s1'); return loot(); };
    const rec = await runPlan(plan, ports, OPTS);
    expect(agent.calls).toContain('autoplay attack');
    expect(notesOf(rec)).not.toContain('own walk(s) counted');
  });
});
