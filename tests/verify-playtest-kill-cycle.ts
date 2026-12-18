/**
 * Strict fightLoot kill cycle (Phase 3 F12), executor side (tools/playtest/executor.ts runFight, tools/playtest/fight.ts): a fake agent whose kill, loot and (re)start
 * latencies are scripted on the fake clock, so a change in the cycle's cost shows as a change in the fake time a fightLoot takes.
 *
 *  - the corpse is looked for every FIGHT_CORPSE_POLL_MS, not every FIGHT_POLL_MS, while Auto Fight's own status call keeps its FIGHT_STATUS_MS cadence;
 *  - the loot holds the run and resumes it (page `hold`) instead of stopping and starting it: the cycle shrinks by the start cost, and the order stays kill, loot, resume;
 *  - a page or port without a usable hold, and a run that went while held, take the full stop and start;
 *  - the step record carries the loot's reply, its page phases and the pause, loot and resume times, and the console gets one line per loot.
 */
import { describe, expect, it } from 'vitest';
import { runPlan, type ExecOptions, type ExecPorts } from '../tools/playtest/executor.ts';
import { corpseName, FIGHT_CORPSE_POLL_MS, FIGHT_POLL_MS, FIGHT_STATUS_MS, type FightScene, type LootPhases } from '../tools/playtest/fight.ts';
import type { Action, Plan, PlannedStep } from '../tools/playtest/planner.ts';
import type { ReplyStatus, ShardResult } from '../tools/playtest/shard-control.ts';

const res = (verb: string, status: ReplyStatus, reason: string | null = null, kv: Record<string, string> = {}): ShardResult => ({ seq: 'g1', verb, status, reason, kv, lines: [] });

const GOLEM = 12698;
const ITEM = 12709;
const GOLEM_NAME = 'Sparring Golem';
const NAMES: Record<number, string> = { [GOLEM]: GOLEM_NAME, [ITEM]: 'Academy Token' };
const weenieName = (w: number): string | null => NAMES[w] ?? null;

/** The scripted costs (ms of fake time), taken from the strict run of 2026-12-18 (TrainingAcademy bellows): a loot about 3.3 s, a full start 6 s plus 3.4 s to the first swing. */
const KILL_MS = 8000;
const LOOT_MS = 3300;
const START_MS = 6000;
const START_TO_SWING_MS = 3400;
const HOLD_MS = 40;
const HOLD_TO_SWING_MS = 300;
const PHASES: LootPhases = { peaceMs: 0, settleMs: 0, openMs: 1200, takeMs: 900, closeMs: 600, totalMs: 2700, startedPeaceful: true };

class World {
  now = 0;
  sent: string[] = [];
  done = new Set<string>();
  inv = new Map<string, number>();
  call = async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
    this.sent.push([verb, ...args].join(' '));
    const a = args.map(String);
    switch (verb) {
      case 'reset': this.done.clear(); return res('reset', 'OK');
      case 'track': case 'goto': case 'navto': return res(verb, 'OK');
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

type HoldAnswer = { ok: boolean; held?: boolean; unsupported?: boolean; stopReason?: string; targetDied?: number; message?: string };

/**
 * A fighter that kills a creature KILL_MS after its first swing and again every KILL_MS while the run goes and is not held; a (re)start costs START_MS to answer and
 * START_TO_SWING_MS to the first swing, a resume from a hold HOLD_MS and HOLD_TO_SWING_MS. The corpse it leaves is in the scene from the moment it dies.
 */
class Agent {
  calls: string[] = [];
  callAt: number[] = [];
  lootAt = new Map<number, number>();
  corpses: Array<{ guid: number; at: number }> = [];
  /** The Nth corpse (1-based) carries the item. */
  dropsOn = 3;
  /** Whether the page's hold works; false answers a refusal that is not "unsupported" (like "no run is going"). */
  holdWorks = true;
  /** The page cannot hold at all: the refusal says so (`unsupported`). */
  holdUnsupported = false;
  /** An older page: it does not know `hold`, so the call is a plain on/off answered ok with no `held` field. */
  holdOldPage = false;
  /** A resume answered ok with no `held` field (a page that did not take it as a resume): the run is not going. */
  resumeNoHeld = false;
  /** The first item of the wanted NAME is another weenie's: a loot with max 1 takes it and says the rest were not tried; only a loot without max finds the wanted one. */
  wrongItemFirst = false;
  /** The run went by itself while held (a stop of its own): the resume is refused, with this stop reason. */
  dieWhileHeld = false;
  heldStopReason: string | undefined = 'takeover';
  /** The loot call throws this message. */
  lootThrows: string | null = null;
  /** The phases the page's loot reports (undefined: a page without them). */
  phases: LootPhases | undefined = PHASES;
  lootReply = 'took 1: Academy Token';
  private running = false;
  private held = false;
  private nextKillAt: number | null = null;
  private seq = 0;
  private startedAt = 0;
  private statusCalls = 0;
  constructor(private readonly w: World) {}

  get statusReads(): number { return this.statusCalls; }

  /** Kills that fell due while the run was going and not held. */
  private advance(): void {
    while (this.running && !this.held && this.nextKillAt !== null && this.nextKillAt <= this.w.now) {
      this.corpses.push({ guid: 0x80000 + ++this.seq, at: this.nextKillAt });
      this.nextKillAt += KILL_MS;
    }
  }
  private died(): number { return this.running ? this.corpses.filter((c) => c.at > this.startedAt).length : 0; }
  private log(c: string): void { this.calls.push(c); this.callAt.push(this.w.now); }

  walkTo = async () => ({ ok: true, text: 'arrived' });
  use = async () => ({ ok: true, text: 'done' });
  give = async () => ({ ok: true, text: 'done' });
  attack = async () => ({ ok: true, text: 'done' });
  waitChat = async () => ({ ok: true, text: '' });
  travel = async () => ({ ok: true, text: 'arrived', reason: null, elapsedMs: 1 });
  pickUp = async () => ({ ok: true, text: 'ok' });
  characterSheet = async () => '';
  equip = async () => ({ ok: true, text: 'wielded' });

  autoplay = async (o: { attack: boolean; nav: boolean; questTarget?: Array<string | number> }): Promise<{ ok: boolean; stopReason?: string; targetDied?: number; message?: string }> => {
    this.advance();
    if (!o.attack && !o.nav) {
      this.log('autoplay off');
      const targetDied = this.died();
      this.running = false;
      this.held = false;
      this.nextKillAt = null;
      return { ok: true, stopReason: 'player', targetDied };
    }
    if (this.running) { this.log('autoplay status'); this.statusCalls++; return { ok: true, targetDied: this.died() }; }
    this.log('autoplay attack');
    this.w.now += START_MS;
    this.running = true;
    this.held = false;
    this.startedAt = this.w.now;
    this.nextKillAt = this.w.now + START_TO_SWING_MS + KILL_MS;
    return { ok: true, targetDied: 0 };
  };

  hold = async (mode: 'pause' | 'resume'): Promise<HoldAnswer> => {
    this.advance();
    this.log(`hold ${mode}`);
    if (this.holdOldPage) { this.running = false; this.held = false; this.nextKillAt = null; return { ok: true, targetDied: this.died(), message: 'Auto Fight off' } as HoldAnswer; }
    if (this.holdUnsupported) return { ok: false, held: false, unsupported: true, message: `Auto Fight ${mode} refused: this page cannot hold a run` };
    if (!this.holdWorks) return { ok: false, held: false, message: `Auto Fight ${mode} refused: no run is going` };
    if (!this.running) return { ok: false, held: false, stopReason: 'player', targetDied: 0, message: `Auto Fight ${mode} refused: no run is going` };
    this.w.now += HOLD_MS;
    if (mode === 'pause') { this.held = true; return { ok: true, held: true, targetDied: this.died() }; }
    if (this.dieWhileHeld) { this.running = false; this.held = false; this.nextKillAt = null; return { ok: false, held: false, ...(this.heldStopReason ? { stopReason: this.heldStopReason } : {}), message: `Auto Fight resume refused: no run is going (last stop: ${this.heldStopReason})` }; }
    this.held = false;
    if (this.resumeNoHeld) { this.running = false; this.nextKillAt = null; return { ok: true, targetDied: this.died() }; }
    this.nextKillAt = this.w.now + HOLD_TO_SWING_MS + KILL_MS;
    return { ok: true, held: false, targetDied: this.died() };
  };

  lootMax: Array<number | undefined> = [];
  /** The next N loot calls fail outright (the step asks again after 2 s). */
  failFirstLoot = 0;
  loot = async (container: number, match: string, max?: number): Promise<{ ok: boolean; taken?: number[]; message?: string; phases?: LootPhases }> => {
    this.lootMax.push(max);
    this.log(`loot ${container} ${match}`);
    if (this.failFirstLoot > 0) { this.failFirstLoot--; return { ok: false, message: 'Corpse of Sparring Golem won\'t open: (test)' }; }
    this.lootAt.set(container, this.w.now);
    if (this.lootThrows) throw new Error(this.lootThrows);
    this.w.now += LOOT_MS;
    const n = this.corpses.findIndex((c) => c.guid === container) + 1;
    if (this.wrongItemFirst && n === this.dropsOn && max === 1) return { ok: true, taken: [998], message: 'took 1: Drudge Charm; not tried: Drudge Charm' };
    if (n === this.dropsOn) { this.w.inv.set(String(ITEM), 1); this.w.done.add('s0'); }
    return { ok: true, taken: n === this.dropsOn ? [999] : [], message: n === this.dropsOn ? this.lootReply : 'Corpse of Sparring Golem is empty', ...(this.phases ? { phases: this.phases } : {}) };
  };

  scene = async (): Promise<FightScene | null> => {
    this.advance();
    return { dead: false, targetName: this.running && !this.held ? GOLEM_NAME : null, corpses: this.corpses.map((c) => ({ guid: c.guid, name: corpseName(GOLEM_NAME) })) };
  };
}

function rig(opts: { withHold?: boolean } = {}): { w: World; agent: Agent; ports: ExecPorts; logs: string[] } {
  const w = new World();
  const agent = new Agent(w);
  const logs: string[] = [];
  const agentPort = opts.withHold === false ? withoutHold(agent) : agent;
  const ports: ExecPorts = { control: w, agent: agentPort as ExecPorts['agent'], log: (l) => { logs.push(l); }, now: () => w.now, sleep: async (ms) => { w.now += ms; }, dumpFailure: async () => null };
  return { w, agent, ports, logs };
}

/** `agent` seen through a port that has no `hold` method (an older runner or page). */
function withoutHold(agent: Agent): unknown {
  return new Proxy(agent, { get: (t, k) => (k === 'hold' ? undefined : (t as unknown as Record<string | symbol, unknown>)[k]) });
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
const OPTS: ExecOptions = { strict: true, retries: 0, weenieName };
const noStatus = (calls: string[]): string[] => calls.filter((c) => c !== 'autoplay status');

describe('fightLoot kill cycle: how fast a kill is seen', () => {
  it('the corpse is looted within FIGHT_CORPSE_POLL_MS of the kill, not up to FIGHT_POLL_MS', async () => {
    expect(FIGHT_CORPSE_POLL_MS).toBeLessThan(FIGHT_POLL_MS);
    const { agent, ports } = rig();
    agent.dropsOn = 1;
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    const corpse = agent.corpses[0];
    const waited = agent.lootAt.get(corpse.guid)! - corpse.at;
    // The loop reads the scene after each sleep of FIGHT_CORPSE_POLL_MS, so a kill is seen at the next read: never more than one interval later (plus the status call's own cost, none here).
    expect(waited).toBeGreaterThanOrEqual(0);
    expect(waited).toBeLessThanOrEqual(FIGHT_CORPSE_POLL_MS);
  });

  it('Auto Fight\'s status call keeps its FIGHT_STATUS_MS cadence while the scene is read four times as often', async () => {
    const { w, agent, ports } = rig();
    agent.dropsOn = 3;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    // One status read per FIGHT_STATUS_MS of fake time at most (plus the one the loop makes right after a resume resets its clock): never one per scene read.
    const windows = w.now / FIGHT_STATUS_MS;
    expect(agent.statusReads).toBeGreaterThan(0);
    expect(agent.statusReads).toBeLessThanOrEqual(Math.ceil(windows) + 1);
  });
});

describe('fightLoot kill cycle: hold and resume instead of stop and start', () => {
  it('the order is kill, loot, resume for every corpse, and the run is started once', async () => {
    const { agent, ports } = rig();
    agent.dropsOn = 3;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'pass', classification: null });
    const [c1, c2, c3] = agent.corpses.map((c) => c.guid);
    expect(noStatus(agent.calls)).toEqual([
      'autoplay attack',
      'hold pause', `loot ${c1} ^Academy Token$`, 'hold resume',
      'hold pause', `loot ${c2} ^Academy Token$`, 'hold resume',
      'hold pause', `loot ${c3} ^Academy Token$`,
      'autoplay off',
    ]);
    // Kill, then loot, then resume, in time as well as in call order.
    expect(agent.lootAt.get(c1)!).toBeGreaterThanOrEqual(agent.corpses[0].at);
    expect(agent.lootAt.get(c2)!).toBeGreaterThan(agent.lootAt.get(c1)!);
    expect(agent.lootAt.get(c3)!).toBeGreaterThan(agent.lootAt.get(c2)!);
  });

  it('the cycle shrinks: three kills take the start cost less per resume than with the full stop and start', async () => {
    const held = rig();
    held.agent.dropsOn = 3;
    expect((await runPlan(planOf([fightLoot(5)]), held.ports, OPTS)).result).toBe('pass');
    const full = rig({ withHold: false });
    full.agent.dropsOn = 3;
    expect((await runPlan(planOf([fightLoot(5)]), full.ports, OPTS)).result).toBe('pass');
    // Two resumes: each saves the start's own latency and the start-to-swing wait, less the hold's small costs.
    const saved = full.w.now - held.w.now;
    expect(saved).toBeGreaterThanOrEqual(2 * (START_MS + START_TO_SWING_MS - HOLD_TO_SWING_MS - 2 * HOLD_MS) - 2 * FIGHT_POLL_MS);
    // And the per-kill cycle (corpse to the next corpse) is the kill time plus the loot, not plus a start.
    const gap = (a: Agent): number => a.corpses[1].at - a.corpses[0].at;
    expect(gap(held.agent)).toBeLessThan(gap(full.agent));
  });

  it('a port without `hold` takes the full stop and start, as before', async () => {
    const { agent, ports } = rig({ withHold: false });
    agent.dropsOn = 2;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    const [c1, c2] = agent.corpses.map((c) => c.guid);
    expect(noStatus(agent.calls)).toEqual(['autoplay attack', 'autoplay off', `loot ${c1} ^Academy Token$`, 'autoplay attack', 'autoplay off', `loot ${c2} ^Academy Token$`, 'autoplay off']);
    expect(rec.steps[0].loots?.map((l) => l.mode)).toEqual(['restart', 'restart']);
  });

  it('a page that says it cannot hold (unsupported): asked once, then the full stop and start for this and every later loot', async () => {
    const { agent, ports, logs } = rig();
    agent.holdUnsupported = true;
    agent.dropsOn = 3;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(agent.calls.filter((c) => c === 'hold pause')).toHaveLength(1);
    expect(agent.calls.filter((c) => c === 'hold resume')).toHaveLength(0);
    expect(agent.calls.filter((c) => c === 'autoplay attack')).toHaveLength(3);
    expect(rec.steps[0].loots?.map((l) => l.mode)).toEqual(['restart', 'restart', 'restart']);
    expect(logs.some((l) => /Auto Fight hold refused.*from here/.test(l))).toBe(true);
  });

  it('an older page answers the hold as a plain on/off (ok, no `held`): that is no hold, so it is never asked again and the loot goes round the full stop and start', async () => {
    const { agent, ports, logs } = rig();
    agent.holdOldPage = true;
    agent.dropsOn = 3;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(agent.calls.filter((c) => c === 'hold pause')).toHaveLength(1);
    expect(agent.calls.filter((c) => c === 'hold resume')).toHaveLength(0);
    expect(rec.steps[0].loots?.map((l) => l.mode)).toEqual(['restart', 'restart', 'restart']);
    expect(logs.some((l) => /Auto Fight hold refused.*from here/.test(l))).toBe(true);
  });

  it('a resume answered ok without `held` was no resume: the run is started again and the hold is not asked for again', async () => {
    const { agent, ports } = rig();
    agent.resumeNoHeld = true;
    agent.dropsOn = 3;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(agent.calls.filter((c) => c === 'autoplay attack').length).toBeGreaterThanOrEqual(2);
    expect(agent.calls.filter((c) => c === 'hold pause')).toHaveLength(1);
    expect(agent.calls.filter((c) => c === 'hold resume')).toHaveLength(1);
  });

  it('a refusal that is not "unsupported" (no run is going) takes the full stop and start for THAT loot only: the next loot asks for the hold again', async () => {
    const { agent, ports, logs } = rig();
    agent.holdWorks = false;
    agent.dropsOn = 3;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    // Asked at every loot, refused every time, answered with the full path every time; never latched.
    expect(agent.calls.filter((c) => c === 'hold pause')).toHaveLength(3);
    expect(agent.calls.filter((c) => c === 'autoplay attack')).toHaveLength(3);
    expect(rec.steps[0].loots?.map((l) => l.mode)).toEqual(['restart', 'restart', 'restart']);
    expect(logs.filter((l) => /Auto Fight hold refused/.test(l) && /around this loot/.test(l))).toHaveLength(3);
  });

  it('a run that went while held (the resume is refused, takeover) is started again, and the NEXT loot holds again', async () => {
    const { agent, ports, logs } = rig();
    agent.dieWhileHeld = true;
    agent.dropsOn = 2;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    const [c1, c2] = agent.corpses.map((c) => c.guid);
    // The refused resume is answered with a start, which re-arms the hold: the second loot pauses by hold, not by stop. (A latch on the first refusal gives `autoplay off` here.)
    expect(noStatus(agent.calls)).toEqual(['autoplay attack', 'hold pause', `loot ${c1} ^Academy Token$`, 'hold resume', 'autoplay attack', 'hold pause', `loot ${c2} ^Academy Token$`, 'autoplay off']);
    expect(logs.some((l) => /not going to resume/.test(l))).toBe(true);
  });

  it.each(['teleport', 'logout', 'thread', 'fault'])('a refused resume that names %s ends the step through autoFightFailure; it is not restarted', async (reason) => {
    const { agent, ports } = rig();
    agent.dieWhileHeld = true;
    agent.heldStopReason = reason;
    agent.dropsOn = 5;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(new RegExp(`^autofight-${reason}: Auto Fight stopped while fighting`));
    expect(agent.calls.filter((c) => c === 'autoplay attack')).toHaveLength(1);
    expect(agent.calls[agent.calls.length - 1]).toBe('autoplay off');
  });

  it.each(['takeover', 'player', undefined])('a refused resume with stop reason %s (or none) is started again', async (reason) => {
    const { agent, ports } = rig();
    agent.dieWhileHeld = true;
    agent.heldStopReason = reason;
    agent.dropsOn = 2;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(agent.calls.filter((c) => c === 'autoplay attack').length).toBeGreaterThanOrEqual(2);
  });

  it('a refused PAUSE that names teleport ends the step the same way, with Auto Fight off after it', async () => {
    const { agent, ports } = rig();
    agent.dropsOn = 5;
    agent.hold = async (mode) => { agent.calls.push(`hold ${mode}`); return { ok: false, held: false, stopReason: 'teleport', message: 'Auto Fight pause refused: no run is going (last stop: teleport)' }; };
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^autofight-teleport:/);
    expect(agent.calls.some((c) => c.startsWith('loot '))).toBe(false);
    expect(agent.calls[agent.calls.length - 1]).toBe('autoplay off');
  });

  it('a loot that throws after the hold pause: Auto Fight is turned off last (the held run is not left held)', async () => {
    const { agent, ports } = rig();
    agent.lootThrows = 'loot exploded';
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec.result).toBe('fail');
    const calls = noStatus(agent.calls);
    expect(calls.slice(0, 3)).toEqual(['autoplay attack', 'hold pause', `loot ${agent.corpses[0].guid} ^Academy Token$`]);
    expect(calls[calls.length - 1]).toBe('autoplay off');
    expect(calls.filter((c) => c === 'hold resume')).toHaveLength(0);
  });

  it('a loot that loses the daemon after the hold pause aborts the batch, and Auto Fight is still turned off last', async () => {
    const { agent, ports } = rig();
    agent.lootThrows = 'connect ECONNREFUSED 127.0.0.1:9';
    let aborted: unknown = null;
    try { await runPlan(planOf([fightLoot(5)]), ports, OPTS); } catch (e) { aborted = e; }
    expect((aborted as { name?: string; constructor: { name: string } } | null)?.constructor.name).toBe('AbortBatch');
    expect(agent.calls.some((c) => c === 'hold pause')).toBe(true);
    expect(agent.calls[agent.calls.length - 1]).toBe('autoplay off');
  });

  it('a death reported by the hold is content:died', async () => {
    const { agent, ports } = rig();
    agent.dropsOn = 5;
    const real = agent.hold;
    agent.hold = async (mode) => (mode === 'pause' ? { ok: false, held: false, stopReason: 'died', message: 'you died' } : real(mode));
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'content' });
    expect(rec.failure?.reason).toMatch(/^died:/);
    expect(agent.calls[agent.calls.length - 1]).toBe('autoplay off');
  });
});

describe('fightLoot kill cycle: one item is all the loot takes', () => {
  it('every loot call asks for at most one item (the step needs the item held once; a corpse of five orbs cost 12 s of refused picks)', async () => {
    const { agent, ports } = rig();
    agent.dropsOn = 3;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(agent.lootMax).toEqual([1, 1, 1]);
  });

  it('the asking again after a failed loot asks for one item too', async () => {
    const { agent, ports } = rig();
    agent.dropsOn = 1;
    agent.failFirstLoot = 1;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(agent.lootMax).toEqual([1, 1]);
  });
});

describe('fightLoot kill cycle: a same-name item of another weenie', () => {
  it('max 1 took the wrong item and the reply lists items not tried: the same corpse is looted once more without max, and the step passes without a second kill', async () => {
    const { agent, ports } = rig();
    agent.dropsOn = 1;
    agent.wrongItemFirst = true;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(agent.lootMax).toEqual([1, undefined]);
    const l = rec.steps[0].loots ?? [];
    expect(l).toHaveLength(1);
    expect(l[0].held).toBe(true);
    expect(l[0].reply).toMatch(/^\(second pass, no max\) /);
  });

  it('with nothing left untried the second pass is not made (the wanted item is not on that corpse)', async () => {
    const { agent, ports } = rig();
    agent.dropsOn = 3;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(agent.lootMax).toEqual([1, 1, 1]);
  });
});

describe('fightLoot kill cycle: the record of each loot', () => {
  it('the step record carries the reply, the page phases, the mode and the pause, loot and resume times; one console line per loot', async () => {
    const { agent, ports, logs } = rig();
    agent.dropsOn = 2;
    const rec = await runPlan(planOf([fightLoot(5)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    const loots = rec.steps[0].loots!;
    expect(loots).toHaveLength(2);
    expect(loots[0]).toMatchObject({ kill: 1, ok: true, mode: 'hold', reply: 'Corpse of Sparring Golem is empty', phases: PHASES, held: false, pauseMs: HOLD_MS, lootMs: LOOT_MS, resumeMs: HOLD_MS });
    expect(loots[1]).toMatchObject({ kill: 2, ok: true, mode: 'hold', reply: 'took 1: Academy Token', phases: PHASES, held: true, pauseMs: HOLD_MS, lootMs: LOOT_MS });
    expect(loots[1].resumeMs).toBeUndefined();
    const lines = logs.filter((l) => /: loot #/.test(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/loot #[0-9a-f]+ kill 1 ok via hold: pause 40 ms, loot 3300 ms \[page: peace 0, settle 0, open 1200, take 900, close 600, total 2700 ms \(started in peace\)\], resume 40 ms; reply: Corpse of Sparring Golem is empty/);
    expect(lines[1]).toMatch(/kill 2 ok via hold: .*reply: took 1: Academy Token/);
    // It survives the report's JSON round trip (records.json).
    expect(JSON.parse(JSON.stringify(rec)).steps[0].loots[0].phases).toEqual(PHASES);
  });

  it('a page that reports no phases leaves them out of the record and the line', async () => {
    const { agent, ports, logs } = rig();
    agent.phases = undefined;
    agent.dropsOn = 1;
    const rec = await runPlan(planOf([fightLoot(3)]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(rec.steps[0].loots![0].phases).toBeUndefined();
    expect(logs.find((l) => /: loot #/.test(l))).not.toMatch(/\[page:/);
  });
});
