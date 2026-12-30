/**
 * tools/playtest executor: runs hand-built plans against a fake shard (a small world of done steps, stamps, items and a tracked guide) and a fake agent,
 * on a fake clock. No browser, no server, no daemon. Each test pins one rule of the executor's contract (pass versus wired, each classification, retry
 * and flaky, ifMissing, deferred manual posts, the sha check, track refusals, resume, chains, stuck walking, unplanned latches).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ASSUMED_REWARD_POLL_MS, chainSetup, checkServer, defaultGuideTimeoutMs, diffStamps, ifMissingAssertArgs, mergeDiffs, navtoOf, parseStampList, plannerGapMessage, runBatch, runChain, runPlan, TRAVEL_BUDGET_CAP_S, TRAVEL_BUDGET_S,
  type BatchOptions, type ChainSpec, type ExecPorts,
} from '../tools/playtest/executor.ts';
import type { Action, Plan, PlannedStep } from '../tools/playtest/planner.ts';
import type { Guide, Playbook } from '../tools/playtest/playbook.ts';
import { gateStampReader } from '../tools/playtest/run-data.ts';
import { buildReport, computeTotals, renderSummary, writeReport, type GuideRecord } from '../tools/playtest/report.ts';
import type { PageEvidence } from '../tools/playtest/evidence.ts';
import { AttemptFlush } from '../tools/playtest/walk-trace.ts';
import { objectsOf } from '../tools/playtest/session.ts';
import { ShardTimeout, type ReplyStatus, type ShardResult } from '../tools/playtest/shard-control.ts';

const SHA = '0123456789abcdef';

const res = (verb: string, status: ReplyStatus, reason: string | null = null, kv: Record<string, string> = {}): ShardResult => ({ seq: 'g1', verb, status, reason, kv, lines: [] });

/** The reply a world gives, 'timeout' to lose the reply, or undefined to fall through to the world's own rules. */
type Override = (line: string, w: World) => ShardResult | 'timeout' | undefined;

class World {
  now = 0;
  sent: string[] = [];
  done = new Set<string>();
  /** Steps that must be done for `assert guide complete` to pass. */
  required: string[] = [];
  tracked = 'none';
  inv = new Map<string, number>();
  stamps = new Map<string, number>();
  guidesSha: string | undefined = SHA;
  guides = '5';
  guidesDir: string | undefined = 'C%3A/ace/Content/quest-guides';
  pingDead = false;
  override?: Override;
  chat: string[] = ['chat line'];
  /** Ground items by wcid: what `locate item` answers (kind) and whether the item is lying in a loaded landblock now. `regen item` makes a generator or linked item live. */
  ground = new Map<string, { kind: 'live' | 'generator' | 'linked' | 'plain'; live: boolean; name?: string; nostamp?: boolean }>();

  call = async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
    const line = [verb, ...args].join(' ');
    this.sent.push(line);
    if (verb === 'ping' && this.pingDead) throw new ShardTimeout(line, 8000, []);
    const o = this.override?.(line, this);
    if (o === 'timeout') throw new ShardTimeout(line, 8000, []);
    if (o) return o;
    return this.rules(verb, args.map(String));
  };

  until = async (verb: string, args: readonly (string | number)[], o: { timeoutMs?: number; stopOn?: readonly string[] } = {}): Promise<ShardResult> => {
    const start = this.now;
    for (;;) {
      const r = await this.call(verb, args);
      if (r.status === 'PASS' || o.stopOn?.includes(r.status) || this.now - start >= (o.timeoutMs ?? 20_000)) return r;
      this.now += 1500;
    }
  };

  recentChat = (n = 30): string[] => this.chat.slice(-n);
  /** drainChat polls the chat source once: a test makes it add the lines that arrived while a long agent action ran. */
  drains = 0;
  onDrain: () => void = () => undefined;
  drainChat = async (): Promise<void> => { this.drains++; this.onDrain(); };

  private rules(verb: string, a: string[]): ShardResult {
    switch (verb) {
      case 'ping': return res('ping', 'OK', null, { v: '1', guides: this.guides, ...(this.guidesSha === undefined ? {} : { guidesSha: this.guidesSha }), ...(this.guidesDir === undefined ? {} : { guidesDir: this.guidesDir }) });
      case 'reset':
        if (a[0] === 'quests') { this.done.clear(); this.tracked = 'none'; return res('reset-quests', 'OK'); }
        this.inv.clear();
        return res('reset-inv', 'OK');
      case 'track': this.tracked = a[0]; return res('track', 'OK', null, { guide: a[0] });
      case 'goto': return res(`goto-${a[0]}`, 'OK');
      case 'navto': return res('navto', 'OK', null, { cell: '1', steps: '3' });
      case 'locate': {
        const g = this.ground.get(a[1]);
        if (!g) return res('locate-item', 'ERR', 'noplacement');
        return res('locate-item', 'OK', null, { kind: g.live ? 'live' : g.kind, n: '1', i: '0', ...(g.nostamp ? { nostamp: '1' } : {}), name: g.name ?? `Item ${a[1]}` });
      }
      case 'regen': {
        const g = this.ground.get(a[1]);
        if (!g || (g.kind !== 'generator' && g.kind !== 'linked')) return res('regen-item', 'ERR', 'nogenerator');
        g.live = true;
        return res('regen-item', 'OK', null, { spawned: '1', present: '1' });
      }
      case 'stamp': this.stamps.set(a[2], Number(a[3] ?? 1)); return res('stamp-set', 'OK');
      case 'give': this.inv.set(a[0], (this.inv.get(a[0]) ?? 0) + Number(a[1] ?? 1)); return res('give', 'OK');
      case 'kill': return res('kill', 'OK', null, { killed: '1' });
      case 'snapshot':
        if (a[0] === 'stamps') return res('snapshot-stamps', 'OK', null, { n: String(this.stamps.size), stamps: [...this.stamps].map(([k, v]) => `${k}:${v}`).join(',') });
        return res('snapshot-inv', 'OK', null, { items: [...this.inv].map(([k, v]) => `${k}:${v}`).join(',') });
      case 'assert':
        if (a[0] === 'step') return res('assert-step', this.done.has(a[2]) === (a[3] === 'done') ? 'PASS' : 'FAIL');
        if (a[0] === 'guide') return res('assert-guide', this.required.every((s) => this.done.has(s)) ? 'PASS' : 'FAIL');
        if (a[0] === 'tracked') return res('assert-tracked', this.tracked === a[1] ? 'PASS' : 'FAIL', null, { have: this.tracked });
        if (a[0] === 'item') return res('assert-item', (this.inv.get(a[1]) ?? 0) >= Number(a[2].replace('>=', '')) ? 'PASS' : 'FAIL');
        return res('assert', 'ERR', 'badargs');
      default: return res('-', 'ERR', 'badargs');
    }
  }
}

class Agent {
  calls: string[] = [];
  /** Called for every use/give/attack: mutate the world to make a step done (or not). */
  onAct: (kind: string, name: string) => void = () => undefined;
  walkOk: (n: number, name: string) => boolean = () => true;
  actOk: (kind: string) => boolean = () => true;
  /** Like `actOk`, but sees the target: lets a test fail one act of a step and not another. */
  actOkNamed: (kind: string, name: string) => boolean = () => true;
  throwOn: string | null = null;
  walks = 0;
  walkTo = async (t: string) => { this.calls.push(`walk ${t}`); if (this.throwOn === 'walk') throw new Error('boom'); const ok = this.walkOk(this.walks++, t); return { ok, text: ok ? 'arrived' : 'no path' }; };
  use = async (t: string) => this.act('use', t);
  give = async (i: string, t: string) => this.act('give', `${i}>${t}`);
  attack = async (t: string) => this.act('attack', t);
  waitChat = async () => ({ ok: true, text: '' });
  /** The Auto Fight bridge calls, in order (the executor does not plan them yet: strict fight steps do). */
  autoplays: Array<{ attack: boolean; nav: boolean; questTarget?: Array<string | number> }> = [];
  autoplay = async (o: { attack: boolean; nav: boolean; questTarget?: Array<string | number> }): Promise<{ ok: boolean; stopReason?: string; targetDied?: number; message?: string }> => { this.calls.push(`autoplay ${o.attack ? 'attack' : ''}${o.nav ? ' nav' : ''}`.trimEnd()); this.autoplays.push(o); return { ok: true, targetDied: 0 }; };
  loots: Array<{ container: number; match: string }> = [];
  loot = async (container: number, match: string): Promise<{ ok: boolean; taken?: number[]; message?: string }> => { this.calls.push(`loot ${container.toString(16)} ${match}`); this.loots.push({ container, match }); return { ok: true, taken: [] }; };
  scene = async (): Promise<null> => null;
  /** The page's object list (AgentPort.objectsNear). Undefined unless a test sets it: a port without it resolves by name, as before. */
  objectsNear?: () => Promise<Array<{ guid: number; name: string; kind: string; wcid?: number; dist: number; dz?: number; dying?: boolean }> | undefined>;
  equip = async (): Promise<{ ok: boolean; text: string }> => ({ ok: true, text: 'wielded' });
  characterSheet = async (): Promise<string> => '';
  /** What `travel` answers: ok, or a typed failure reason. */
  travelAnswer: { ok: boolean; reason?: string } = { ok: true };
  travels: number[] = [];
  /** The `arriveIn` argument of each travel call (undefined when the call carried none). */
  arriveIns: Array<number[] | undefined> = [];
  travel = async (timeoutMs: number, arriveIn?: number[]): Promise<{ ok: boolean; text: string; reason?: string | null; elapsedMs?: number }> => {
    this.calls.push('travel');
    this.travels.push(timeoutMs);
    this.arriveIns.push(arriveIn);
    if (this.throwOn === 'travel') throw new Error('daemon exploded');
    return this.travelAnswer.ok
      ? { ok: true, text: 'travel arrived after 12.0 s (3 steps)', reason: null, elapsedMs: 12_000 }
      : { ok: false, text: `travel failed (${this.travelAnswer.reason ?? 'stuck'}) after 5.0 s (1 step): x`, reason: this.travelAnswer.reason ?? 'stuck', elapsedMs: 5000 };
  };
  /** Called by every pickUp that succeeds (a test makes the world react: item carried, stamp written). */
  onPickUp: (item: string) => void = () => undefined;
  pickOk = true;
  pickUp = async (item: string) => {
    this.calls.push(`pickUp ${item}`);
    if (this.pickOk) this.onPickUp(item);
    return { ok: this.pickOk, text: this.pickOk ? 'in your pack' : 'refused' };
  };
  private async act(kind: string, name: string) {
    this.calls.push(`${kind} ${name}`);
    if (this.throwOn === kind) throw new Error('daemon exploded');
    const ok = this.actOk(kind) && this.actOkNamed(kind, name);
    if (ok) this.onAct(kind, name);
    return { ok, text: ok ? 'done' : 'refused' };
  }
}

interface Rig { w: World; agent: Agent; ports: ExecPorts; logs: string[]; dumps: Array<{ guideId: string; step: string; detail: string; chat: string[] }>; dumpDir: string | null }
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function rig(): Rig {
  const w = new World();
  const agent = new Agent();
  const logs: string[] = [];
  const r: Rig = { w, agent, logs, dumps: [], dumpDir: null, ports: undefined as unknown as ExecPorts };
  r.ports = {
    control: w, agent, log: (l) => logs.push(l), now: () => w.now, sleep: async (ms) => { w.now += ms; },
    dumpFailure: async (guideId, step, detail, chat) => { r.dumps.push({ guideId, step, detail, chat }); return r.dumpDir; },
  };
  return r;
}

const shard = (verb: string, ifMissing?: boolean): Action => (ifMissing ? { kind: 'shard', verb, ifMissing: true } : { kind: 'shard', verb });
const use = (wcid: number, name?: string): Action => ({ kind: 'agent', op: 'walkUse', target: name ? { wcid, name } : { wcid } });
const stepOf = (id: string, actions: Action[], o: Partial<PlannedStep> = {}): PlannedStep => ({
  id, idx: 0, mode: 'real', optional: false, actions,
  pre: { kind: 'step', guideId: 'G', stepId: id, state: 'notdone' }, post: { kind: 'step', guideId: 'G', stepId: id, state: 'done' }, ...o,
});
function planOf(steps: PlannedStep[], o: Partial<Plan> = {}): Plan {
  return {
    guideId: 'G', tier: 'A', mode: 'full', notes: [],
    setup: [shard('reset quests G'), shard('reset inv'), shard('track G')],
    steps: steps.map((s, i) => ({ ...s, idx: i })),
    final: { kind: 'guide', guideId: 'G', state: 'complete' },
    ...o,
  };
}

/** The agent's act completes the step whose id is the part of the name before a space (`s1 npc` completes s1), or every step in `ids`. */
function completes(r: Rig, ...ids: string[]): void {
  r.w.required = ids.length > 0 ? ids : r.w.required;
  r.agent.onAct = (_k, name) => { for (const id of ids.length > 0 ? ids : [name.split(' ')[0]]) r.w.done.add(id); };
}

const NO_RETRY: BatchOptions = { playbookSha: SHA, retries: 0 };
const idx = (w: World, line: string, from = 0): number => w.sent.findIndex((l, i) => i >= from && l === line);

// ---------------------------------------------------------------------------------------------------------------------------------------------

describe('pass, wired and the order of a step', () => {
  it('a full plan whose assertions all hold is pass; pre runs before the actions and post after them, then the final assertion', async () => {
    const r = rig();
    r.w.required = ['s0', 's1'];
    r.agent.onAct = (_k, name) => { r.w.done.add(name === 'Edda' ? 's0' : 's1'); };
    const plan = planOf([stepOf('s0', [shard('goto npc 11'), use(11, 'Edda')]), stepOf('s1', [shard('goto npc 12'), use(12, 'Bram')])]);
    const rec = await runPlan(plan, r.ports, { retries: 0 });
    expect(rec).toMatchObject({ id: 'G', result: 'pass', flaky: false, classification: null, failure: null, attempt: 1, mode: 'full' });
    expect(rec.steps.map((s) => [s.id, s.pre, s.post])).toEqual([['s0', 'pass', 'pass'], ['s1', 'pass', 'pass']]);
    const pre0 = idx(r.w, 'assert step G s0 notdone');
    const goto0 = idx(r.w, 'goto npc 11');
    const post0 = idx(r.w, 'assert step G s0 done');
    const pre1 = idx(r.w, 'assert step G s1 notdone');
    expect([pre0, goto0, post0, pre1].every((i) => i >= 0)).toBe(true);
    expect(pre0).toBeLessThan(goto0);
    expect(goto0).toBeLessThan(post0);
    expect(post0).toBeLessThan(pre1);
    expect(r.w.sent[r.w.sent.length - 1]).toBe('assert guide G complete');
    expect(r.w.sent.slice(0, 3)).toEqual(['reset quests G', 'reset inv', 'track G']);
    expect(r.agent.calls).toEqual(['walk Edda', 'use Edda', 'walk Bram', 'use Bram']);
  });

  it('a plan with a shortcut that holds is wired, never pass', async () => {
    const r = rig();
    r.w.required = ['s0'];
    const plan = planOf([stepOf('s0', [shard('stamp set X')], { mode: 'shortcut' })], { mode: 'wired' });
    // the shard's stamp set completes the step
    r.w.override = (line, w) => { if (line === 'stamp set X') { w.done.add('s0'); return res('stamp-set', 'OK'); } return undefined; };
    expect(await runPlan(plan, r.ports, { retries: 0 })).toMatchObject({ result: 'wired', classification: null, mode: 'wired' });
  });

  it('a guide whose final assertion fails is a content failure even though every step held', async () => {
    const r = rig();
    completes(r, 's0');
    r.w.required = ['s0', 'never'];
    const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 0, stepMs: 3000 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'content', failure: { step: 'final' } });
  });

  it('a plan with no live step is skipped as guide-data without touching the shard', async () => {
    const r = rig();
    const rec = await runPlan(planOf([stepOf('s0', [], { mode: 'skip', pre: { kind: 'none' }, post: { kind: 'none' } })]), r.ports, { retries: 0 });
    expect(rec).toMatchObject({ result: 'skipped', classification: 'guide-data' });
    expect(r.w.sent).toEqual([]);
  });

  it('the default guide timeout is min(1800, 120 + 90 per action) seconds', () => {
    const p = planOf([stepOf('s0', [shard('a'), shard('b'), shard('c')])]);
    expect(defaultGuideTimeoutMs(p)).toBe((120 + 90 * (3 + 3)) * 1000);
    const big = planOf([stepOf('s0', Array.from({ length: 100 }, () => shard('a')))]);
    expect(defaultGuideTimeoutMs(big)).toBe(1_800_000);
  });
});

describe('classification', () => {
  const guideOf = async (r: Rig, plan: Plan, o: Parameters<typeof runPlan>[2] = {}) => runPlan(plan, r.ports, { retries: 0, stepMs: 3000, ...o });

  it('content: the agent action succeeded, no stamp the step reads was written, the post stays FAIL', async () => {
    const r = rig();
    const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]), { readStamps: () => ['Needed'] });
    expect(rec).toMatchObject({ result: 'fail', classification: 'content', failure: { step: 's0' } });
    expect(rec.failure?.reason).toContain('no stamp this step reads was written');
  });

  it('guide-data: the NPC wrote a stamp the guide does not read (the stamp diff names it)', async () => {
    const r = rig();
    r.agent.onAct = () => { r.w.stamps.set('Other', 1); };
    const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]), { readStamps: () => ['Needed'] });
    expect(rec).toMatchObject({ result: 'fail', classification: 'guide-data' });
    expect(rec.failure?.reason).toContain('Other');
    expect(rec.steps[0].stampDiff).toEqual([{ name: 'Other', from: null, to: 1 }]);
  });

  it('control: the NPC wrote a stamp the guide DOES read and the post still fails: content, not guide-data', async () => {
    const r = rig();
    r.agent.onAct = () => { r.w.stamps.set('Needed', 1); };
    const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]), { readStamps: () => ['Needed'] });
    expect(rec.classification).toBe('content');
  });

  it('control: with no stamp table (a detector step) a changed stamp does not make it guide-data', async () => {
    const r = rig();
    r.agent.onAct = () => { r.w.stamps.set('Other', 1); };
    expect((await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]), { readStamps: () => null })).classification).not.toBe('guide-data');
  });

  it('runner, not content: a step that is positively a detector (readsDetector) whose post stays FAIL is never blamed on stamps', async () => {
    const r = rig();
    const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]), { readStamps: () => null, readsDetector: () => true });
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner', failure: { step: 's0' } });
    expect(rec.failure?.reason).toContain('completes by a detector');
    expect(rec.failure?.reason).not.toContain('no stamp');
  });

  it('content, not runner: a wrapper step or an unknown step id (readStamps null, not a detector) keeps the stamp reading', async () => {
    const r = rig();
    const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]), { readStamps: () => null, readsDetector: () => false });
    expect(rec).toMatchObject({ result: 'fail', classification: 'content' });
    expect(rec.failure?.reason).toContain('no stamp this step reads was written');
  });

  it('control: with no stamp reader at all the old reading stands (content), and a stamp step stays content too', async () => {
    const r = rig();
    expect((await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]))).classification).toBe('content');
    const r2 = rig();
    expect((await guideOf(r2, planOf([stepOf('s0', [use(1, 'A')])]), { readStamps: () => [] })).classification).toBe('content');
  });

  it('guide-data: unknownstep, noplacement, unknownguide and a planner gap', async () => {
    let r = rig();
    r.w.override = (l) => (l.startsWith('assert step G s0 done') ? res('assert-step', 'ERR', 'unknownstep') : undefined);
    expect(await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]))).toMatchObject({ classification: 'guide-data', failure: { step: 's0' } });
    r = rig();
    r.w.override = (l) => (l.startsWith('goto npc') ? res('goto-npc', 'ERR', 'noplacement', { wcid: '9' }) : undefined);
    expect(await guideOf(r, planOf([stepOf('s0', [shard('goto npc 9'), use(9, 'A')])]))).toMatchObject({ classification: 'guide-data' });
    r = rig();
    r.w.override = (l) => (l.startsWith('reset quests') ? res('reset-quests', 'ERR', 'unknownguide', { id: 'G' }) : undefined);
    expect(await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]))).toMatchObject({ classification: 'guide-data', failure: { step: 'setup' } });
    r = rig();
    const rec = await guideOf(r, planOf([stepOf('s0', [], { mode: 'gap', note: 'enter k: no pin' })], { mode: 'partial-gap' }));
    expect(rec).toMatchObject({ result: 'fail', classification: 'guide-data' });
    expect(rec.failure?.reason).toContain('enter k: no pin');
  });

  it('a wrapped step that is a gap names the sub-step that is the gap, with its reason (no "unasserted" marker)', async () => {
    const sub = (id: string, mode: PlannedStep['mode'], note: string): PlannedStep => stepOf(id, [], { mode, note, pre: { kind: 'none' }, post: { kind: 'none' } });
    const wrapped = stepOf('item', [], {
      mode: 'gap', note: 'wraps Inner through return',
      sub: [sub('item/talk', 'real', 'unasserted'), sub('item/return', 'gap', 'unasserted; item 31363 "Axe": only given by npc 31364, and it is not in the pack from an earlier step')],
    });
    expect(plannerGapMessage(wrapped)).toBe('planner gap: wraps Inner through return; item/return: item 31363 "Axe": only given by npc 31364, and it is not in the pack from an earlier step');
    // A step with no sub-steps keeps the old message exactly, and a wrapper with no gap sub-step adds nothing.
    expect(plannerGapMessage(stepOf('s0', [], { mode: 'gap', note: 'enter k: no pin' }))).toBe('planner gap: enter k: no pin');
    expect(plannerGapMessage(stepOf('s0', [], { mode: 'gap', sub: [sub('s0/a', 'real', 'unasserted')] }))).toBe('planner gap: no way to complete this step');
    // The run's failure reason carries it.
    const rec = await guideOf(rig(), planOf([wrapped], { mode: 'partial-gap' }));
    expect(rec).toMatchObject({ result: 'fail', classification: 'guide-data', failure: { step: 'item' } });
    expect(rec.failure?.reason).toContain('item/return: item 31363 "Axe": only given by npc 31364');
  });

  describe('the assert of an assumed NPC reward is polled, and a miss is guide-data', () => {
    const withAssert = (): Plan => planOf([stepOf('s0', [shard('assert item 802 >=1'), use(1, 'A')])]);

    it('a reward that lands late (within the window) passes: the assert is polled, not read once', async () => {
      const r = rig();
      r.w.required = ['s0'];
      r.agent.onAct = () => { r.w.done.add('s0'); };
      r.w.override = (l, w) => { if (l.startsWith('assert item') && w.now >= 4500) w.inv.set('802', 1); return undefined; };
      const rec = await guideOf(r, withAssert());
      expect(rec).toMatchObject({ result: 'pass' });
      const asserts = r.w.sent.filter((l) => l === 'assert item 802 >=1');
      expect(asserts.length).toBeGreaterThan(1);
      expect(r.agent.calls.length).toBeGreaterThan(0);
    });

    it('a reward that never arrives is guide-data after the window, naming the reward, and runBatch does not retry it', async () => {
      const r = rig();
      const t0 = r.w.now;
      const out = await runBatch([withAssert()], r.ports, { playbookSha: SHA, retries: 1 });
      const rec = out.guides[0];
      expect(rec).toMatchObject({ result: 'fail', classification: 'guide-data', failure: { step: 's0', reason: 'planner assumed npc reward 802 after a hand-in; it did not arrive' } });
      expect(r.logs.some((l) => l.includes('retrying with fresh setup'))).toBe(false);
      expect(r.w.sent.filter((l) => l === 'assert item 802 >=1').length).toBeGreaterThan(3);
      expect(r.w.now - t0).toBeGreaterThanOrEqual(ASSUMED_REWARD_POLL_MS);
      expect(r.agent.calls).toEqual([]);
    });

    it('an ERR reply is classed by its reason: a guide-data reason is guide-data, any other is runner (and ERR is final: no polling for the window)', async () => {
      for (const [reason, cls] of [['noweenie', 'guide-data'], ['badindex', 'guide-data'], ['nospace', 'runner'], [null, 'runner']] as const) {
        const r = rig();
        r.w.override = (l) => (l.startsWith('assert item') ? res('assert', 'ERR', reason) : undefined);
        const rec = await guideOf(r, withAssert());
        expect(rec, `reason ${String(reason)}`).toMatchObject({ result: 'fail', classification: cls, failure: { step: 's0' } });
        expect(rec.failure?.reason).not.toContain('it did not arrive');
        expect(r.w.sent.filter((l) => l === 'assert item 802 >=1').length).toBe(1);
      }
    });

    it('a PEND that lasts the whole window is env (the quest rows are still loading), not guide-data, and names the PEND', async () => {
      const r = rig();
      r.w.override = (l) => (l.startsWith('assert item') ? res('assert', 'PEND') : undefined);
      const rec = await guideOf(r, withAssert());
      expect(rec).toMatchObject({ result: 'fail', classification: 'env', failure: { step: 's0' } });
      expect(rec.failure?.reason).toContain('PEND');
      expect(rec.failure?.reason).not.toContain('it did not arrive');
      expect(r.w.sent.filter((l) => l === 'assert item 802 >=1').length).toBeGreaterThan(3);
    });

    it('a miss on a MAPPED reward (the planner marks the assert) adds that the NPC\'s branch may be gated by level/skill; an unmapped one keeps the exact old reason', async () => {
      const mapped: Plan = planOf([stepOf('s0', [{ kind: 'shard', verb: 'assert item 802 >=1', mappedReward: true }, use(1, 'A')])]);
      const rec = await runBatch([mapped], rig().ports, { playbookSha: SHA, retries: 1 }).then((o) => o.guides[0]);
      expect(rec).toMatchObject({ result: 'fail', classification: 'guide-data', failure: { step: 's0' } });
      expect(rec.failure?.reason).toBe("planner assumed npc reward 802 after a hand-in; it did not arrive (may be gated by level/skill on the NPC's branch)");
    });

    it('control: a plain shard verb that is not an assert item keeps the old single call', async () => {
      const r = rig();
      await guideOf(r, planOf([stepOf('s0', [shard('track G'), use(1, 'A')])]));
      expect(r.w.sent.filter((l) => l.startsWith('assert item')).length).toBe(0);
    });
  });

  it('a shard-only step whose post stays FAIL is guide-data, except a kill, which is content', async () => {
    let r = rig();
    expect((await guideOf(r, planOf([stepOf('s0', [shard('stamp set X')], { mode: 'shortcut' })], { mode: 'wired' }))).classification).toBe('guide-data');
    r = rig();
    expect((await guideOf(r, planOf([stepOf('s0', [shard('kill 77')], { mode: 'kill' })]))).classification).toBe('content');
  });

  it('setup: a failed reset or give in the setup, and a pre assertion that finds the step done with nothing later done', async () => {
    let r = rig();
    r.w.override = (l) => (l.startsWith('reset inv') ? res('reset-inv', 'ERR', 'nospace') : undefined);
    expect(await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]))).toMatchObject({ classification: 'setup', failure: { step: 'setup' } });
    r = rig();
    r.w.done.add('s0');
    r.w.override = (l) => (l.startsWith('reset quests') ? res('reset-quests', 'OK') : undefined); // the reset does not clear it
    const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')]), stepOf('s1', [use(2, 'B')])]));
    expect(rec).toMatchObject({ result: 'fail', classification: 'setup', failure: { step: 's0' } });
    expect(rec.steps[0].pre).toBe('fail');
  });

  it('runner: an agent exception, a refused use, and the guide timeout', async () => {
    let r = rig();
    r.agent.throwOn = 'use';
    const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]));
    expect(rec).toMatchObject({ classification: 'runner' });
    expect(rec.failure?.reason).toContain('daemon exploded');
    r = rig();
    r.agent.actOk = () => false;
    const refused = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]));
    expect(refused).toMatchObject({ classification: 'runner' });
    expect(refused.failure?.reason).toContain('did not succeed after 6 tries');
    r = rig();
    r.w.override = (_l, w) => { w.now += 5000; return undefined; };
    const slow = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]), { guideTimeoutMs: 8000 });
    expect(slow).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(slow.failure?.reason).toContain('guide timeout');
  });

  describe('reach: an act the agent calls failed but the shard says the step is done (a door that teleports mid-use)', () => {
    /** Reads of `assert step G s0 done`, with a hook to answer each one (default: the world's own rules). */
    const watchDone = (r: Rig, answer: (n: number) => ShardResult | 'timeout' | undefined = () => undefined): { n: number } => {
      const c = { n: 0 };
      r.w.override = (l) => (l === 'assert step G s0 done' ? answer(++c.n) : undefined);
      return c;
    };
    const useCalls = (r: Rig, name: string): number => r.agent.calls.filter((c) => c === `use ${name}`).length;

    it('trusts the shard when the step was NOT done before the act: 1 walk, 1 use, a note that does not say ok, a flag and a total; the result stays pass', async () => {
      const r = rig();
      r.agent.actOk = () => { r.w.done.add('s0'); return false; };
      r.w.required = ['s0'];
      const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]));
      expect(rec).toMatchObject({ result: 'pass' });
      expect(rec.steps[0].post).toBe('pass');
      expect(useCalls(r, 'A')).toBe(1);
      expect(r.agent.calls.filter((c) => c.startsWith('walk '))).toHaveLength(1);
      expect(rec.steps[0].actErrorButDone).toBe(true);
      const note = rec.steps[0].actions.join('\n');
      expect(note).toContain('act reported failure; shard confirms the step done');
      expect(note).not.toContain('=> ok:');
      expect(computeTotals([rec]).actErrorButDone).toBe(1);
    });

    it('a failed act of a step that is not done still makes all six tries and names the FIRST failure', async () => {
      const r = rig();
      r.agent.actOk = () => false;
      const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]));
      expect(rec).toMatchObject({ classification: 'runner' });
      expect(useCalls(r, 'A')).toBe(6);
      expect(rec.failure?.reason).toContain('first failure: use A (try 1): refused');
      expect(rec.steps[0].actErrorButDone).toBeUndefined();
      expect(computeTotals([rec]).actErrorButDone).toBeUndefined();
    });

    it('a LATCHED step (its post already held before its own act) is not credited: B really fails, six tries, runner', async () => {
      const r = rig();
      r.w.required = ['s0', 's1', 's2'];
      r.agent.onAct = (_k, name) => { if (name === 'A') { r.w.done.add('s0'); r.w.done.add('s1'); r.w.done.add('s2'); } };
      r.agent.actOkNamed = (_k, name) => name !== 'B';
      const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')]), stepOf('s1', [use(2, 'B')]), stepOf('s2', [use(3, 'C')])]), r.ports, { retries: 0, stepMs: 3000 });
      expect(rec).toMatchObject({ result: 'fail', classification: 'runner', failure: { step: 's1' } });
      expect(useCalls(r, 'B')).toBe(6);
      expect(rec.steps.find((x) => x.id === 's1')?.actErrorButDone).toBeUndefined();
    });

    it('a two-action step is not credited for its second act when the first act finished the step: B really fails, six tries, runner', async () => {
      const r = rig();
      r.agent.onAct = (_k, name) => { if (name === 'A') r.w.done.add('s0'); };
      r.agent.actOkNamed = (_k, name) => name !== 'B';
      const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A'), use(2, 'B')])]));
      expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
      expect(useCalls(r, 'A')).toBe(1);
      expect(useCalls(r, 'B')).toBe(6);
    });

    it('a step with no post assertion has nothing to ask: the old failure path, and no assert is sent for it', async () => {
      const r = rig();
      r.agent.actOk = () => false;
      const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')], { pre: { kind: 'none' }, post: { kind: 'none' } })], { final: { kind: 'none' } }));
      expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
      expect(useCalls(r, 'A')).toBe(6);
      expect(r.w.sent.filter((l) => l.startsWith('assert step'))).toEqual([]);
    });

    it('a lost reply for the read before the act means no pre-state: the failed act is not credited (old path)', async () => {
      const r = rig();
      watchDone(r, (n) => (n === 1 ? 'timeout' : undefined));
      r.agent.actOk = () => { r.w.done.add('s0'); return false; };
      const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]));
      expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
      expect(useCalls(r, 'A')).toBe(6);
    });

    it('a stamp that lands a second after the failed act is still credited (two reads, one second apart), with one act only', async () => {
      const r = rig();
      r.w.required = ['s0'];
      // reads: 1 = before the act, 2 = right after (still false), 3 = a second later (true)
      watchDone(r, (n) => (n >= 3 ? res('assert-step', 'PASS') : res('assert-step', 'FAIL')));
      r.agent.actOk = () => false;
      const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]));
      expect(useCalls(r, 'A')).toBe(1);
      expect(rec.steps[0].actErrorButDone).toBe(true);
    });

    it('after a failed act, a later try whose WALK fails (the act moved the player) still asks the shard and credits the step', async () => {
      const r = rig();
      r.w.required = ['s0'];
      // reads: 1 before the act, 2 and 3 after it (false), 4 after the failed walk (true)
      watchDone(r, (n) => (n >= 4 ? res('assert-step', 'PASS') : res('assert-step', 'FAIL')));
      r.agent.actOk = () => false;
      r.agent.walkOk = (n) => n === 0;
      const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]));
      expect(useCalls(r, 'A')).toBe(1);
      expect(rec.steps[0].actErrorButDone).toBe(true);
    });

    it('the guide deadline is not swallowed by the check: it ends the guide as a timeout, not as "did not succeed"', async () => {
      const r = rig();
      watchDone(r, () => { r.w.now += 5000; return undefined; });
      r.agent.actOk = () => false;
      const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]), { guideTimeoutMs: 8000 });
      expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
      expect(rec.failure?.reason).toContain('guide timeout');
    });
  });

  it('env: a command with no reply while the server still answers a ping', async () => {
    const r = rig();
    r.w.override = (l) => (l === 'goto npc 5' ? 'timeout' : undefined);
    const rec = await guideOf(r, planOf([stepOf('s0', [shard('goto npc 5'), use(5, 'A')])]));
    expect(rec).toMatchObject({ result: 'fail', classification: 'env' });
    expect(r.w.sent).toContain('ping');
  });

  it('a failure dumps the chat tail (80 lines), snapshots and the plan into the directory the dump port returns', async () => {
    const r = rig();
    r.dumpDir = mkdtempSync(join(tmpdir(), 'p1exec-dump-'));
    dirs.push(r.dumpDir);
    r.w.stamps.set('A', 2);
    r.agent.onAct = () => { r.w.inv.set('77', 3); }; // after the setup's reset inv
    const plan = planOf([stepOf('s0', [use(1, 'A')])]);
    const rec = await guideOf(r, plan);
    expect(rec.failure?.dumpDir).toBe(r.dumpDir);
    expect(r.dumps).toHaveLength(1);
    expect(r.dumps[0]).toMatchObject({ guideId: 'G/a1-r1', step: 's0', chat: ['chat line'] });
    expect(readFileSync(join(r.dumpDir, 'snapshot-stamps.txt'), 'utf8')).toBe('A:2\n');
    expect(readFileSync(join(r.dumpDir, 'snapshot-inv.txt'), 'utf8')).toBe('77:3\n');
    expect(JSON.parse(readFileSync(join(r.dumpDir, 'plan.json'), 'utf8')).guideId).toBe('G');
  });
});

describe('unplanned latches (the planner does not model the stamps a writer writes)', () => {
  const threeSteps = (): Plan => planOf([stepOf('s0', [use(1, 'A')]), stepOf('s1', [use(2, 'B')]), stepOf('s2', [use(3, 'C')])]);

  it('s0\'s action latches s2 (so s1 reads done too): s1\'s pre is latched-unplanned, s2\'s pre is skipped, posts and the final still run, the guide is wired', async () => {
    const r = rig();
    r.w.required = ['s0', 's1', 's2'];
    r.agent.onAct = (_k, name) => {
      if (name === 'A') { r.w.done.add('s0'); r.w.done.add('s1'); r.w.done.add('s2'); }
    };
    const rec = await runPlan(threeSteps(), r.ports, { retries: 0, stepMs: 3000 });
    expect(rec).toMatchObject({ result: 'wired', classification: null, failure: null, latchedBy: 's2', mode: 'full' });
    expect(rec.steps.map((s) => [s.id, s.pre, s.post])).toEqual([['s0', 'pass', 'pass'], ['s1', 'latched', 'pass'], ['s2', 'latched', 'pass']]);
    expect(rec.steps[1].latchedBy).toBe('s2');
    expect(r.w.sent).not.toContain('assert step G s2 notdone');
    expect(r.w.sent).toContain('assert step G s1 done');
    expect(r.w.sent).toContain('assert step G s2 done');
    expect(r.w.sent[r.w.sent.length - 1]).toBe('assert guide G complete');
    // the steps' own actions still ran
    expect(r.agent.calls).toContain('use B');
    expect(r.agent.calls).toContain('use C');
  });

  it('control: s1 reads done at its pre but nothing later does: a genuine setup failure, not a latch', async () => {
    const r = rig();
    r.w.required = ['s0', 's1', 's2'];
    r.agent.onAct = (_k, name) => { if (name === 'A') { r.w.done.add('s0'); r.w.done.add('s1'); } };
    const rec = await runPlan(threeSteps(), r.ports, { retries: 0, stepMs: 3000 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'setup', failure: { step: 's1' } });
    expect(rec.latchedBy).toBeUndefined();
  });

  it('a skipped (manual) step in between is not asked about', async () => {
    const r = rig();
    r.w.required = ['s0', 's2'];
    r.agent.onAct = (_k, name) => { if (name === 'A') { r.w.done.add('s0'); r.w.done.add('s1'); r.w.done.add('s2'); } };
    const plan = planOf([stepOf('s0', [use(1, 'A')]), stepOf('s1', [use(2, 'B')]), stepOf('m', [], { mode: 'skip', pre: { kind: 'none' }, post: { kind: 'deferred', guideId: 'G', stepId: 'm', until: null } }), stepOf('s2', [use(3, 'C')])]);
    const act = r.agent.onAct;
    r.agent.onAct = (k, n) => { act(k, n); r.w.done.add('m'); };
    const rec = await runPlan(plan, r.ports, { retries: 0, stepMs: 3000 });
    expect(rec.result).toBe('wired');
    expect(rec.steps.find((x) => x.id === 'm')?.post).toBe('deferred-pass');
  });
});

describe('retry and flaky', () => {
  it('a guide that fails once and then holds is flaky, attempt 2, with the first failure kept and a fresh setup each time', async () => {
    const r = rig();
    r.w.required = ['s0'];
    let acts = 0;
    r.agent.onAct = () => { if (++acts >= 2) r.w.done.add('s0'); };
    const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 1, stepMs: 3000 });
    expect(rec).toMatchObject({ result: 'pass', flaky: true, attempt: 2, failure: null, classification: null });
    expect(rec.firstFailure).toMatchObject({ step: 's0' });
    expect(r.w.sent.filter((l) => l === 'reset quests G')).toHaveLength(2);
    expect(r.w.sent.filter((l) => l === 'track G')).toHaveLength(2);
  });

  it('a guide that fails on both tries stays fail with attempt 2 and one retry only', async () => {
    const r = rig();
    const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 1, stepMs: 3000 });
    expect(rec).toMatchObject({ result: 'fail', flaky: false, attempt: 2 });
    expect(r.w.sent.filter((l) => l === 'reset quests G')).toHaveLength(2);
  });

  it('guide-data is not retried: a rerun cannot change it', async () => {
    const r = rig();
    const rec = await runPlan(planOf([stepOf('s0', [], { mode: 'gap' })], { mode: 'partial-gap' }), r.ports, { retries: 3 });
    expect(rec).toMatchObject({ result: 'fail', attempt: 1, classification: 'guide-data' });
  });

  it('a wired guide that holds on retry is flaky and still wired', async () => {
    const r = rig();
    r.w.required = ['s0'];
    let acts = 0;
    r.agent.onAct = () => { if (++acts >= 2) r.w.done.add('s0'); };
    const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')])], { mode: 'wired' }), r.ports, { retries: 1, stepMs: 3000 });
    expect(rec).toMatchObject({ result: 'wired', flaky: true, attempt: 2 });
  });
});

describe('actions', () => {
  it('ifMissing: a give is skipped when assert item already passes, sent when it does not', async () => {
    let r = rig();
    r.w.inv.set('5', 2);
    r.w.required = ['s0'];
    const plan = planOf([stepOf('s0', [shard('give 5 2', true)], { mode: 'shortcut' })], { mode: 'wired', setup: [] });
    await runPlan(plan, r.ports, { retries: 0, stepMs: 2000 });
    expect(r.w.sent).toContain('assert item 5 >=2');
    expect(r.w.sent).not.toContain('give 5 2');
    r = rig();
    await runPlan(plan, r.ports, { retries: 0, stepMs: 2000 });
    expect(r.w.sent).toContain('assert item 5 >=2');
    expect(r.w.sent).toContain('give 5 2');
    expect(ifMissingAssertArgs('give 5')).toEqual(['item', '5', '>=1']);
    expect(ifMissingAssertArgs('kill 5')).toBeNull();
  });

  it('agent ops map onto the agent tools; names the server reported win over the playbook, and the goto step name stands in for a pin target', async () => {
    const r = rig();
    r.w.override = (l) => {
      if (l === 'goto npc 11') return res('goto-npc', 'OK', null, { name: 'Edda Coleward' });
      if (l === 'give 84') return res('give', 'OK', null, { name: 'Doorwright Hand' });
      if (l === 'goto step G s0') return res('goto-step', 'OK', null, { name: 'Gem Pedestal' });
      return undefined;
    };
    r.w.required = ['s0'];
    r.agent.onAct = () => { r.w.done.add('s0'); };
    const handIn: Action = { kind: 'agent', op: 'give', target: { wcid: 11, name: 'edda (playbook)' }, item: { wcid: 84, name: 'hand (playbook)' } };
    const plan = planOf([stepOf('s0', [shard('give 84'), shard('goto npc 11'), handIn, shard('goto step G s0'), use(500), { kind: 'agent', op: 'attack', target: { wcid: 9, name: 'Drudge' } }, { kind: 'agent', op: 'useItem', target: { wcid: 84 } }])]);
    r.w.required = ['s0'];
    await runPlan(plan, r.ports, { retries: 0, stepMs: 2000 });
    expect(r.agent.calls).toEqual(['walk Edda Coleward', 'give Doorwright Hand>Edda Coleward', 'walk Gem Pedestal', 'use Gem Pedestal', 'attack Drudge', 'use Doorwright Hand']);
  });

  it('stuck walking: six failed walks re-teleport with the step\'s goto and retry once; a second stuck is a runner failure', async () => {
    let r = rig();
    r.w.required = ['s0'];
    r.agent.walkOk = (n) => n >= 6; // the first six walks fail, then the re-teleported character can walk
    completes(r, 's0');
    const plan = planOf([stepOf('s0', [shard('goto npc 11'), use(11, 'Edda')])]);
    const rec = await runPlan(plan, r.ports, { retries: 0, stepMs: 2000 });
    expect(rec.result).toBe('pass');
    expect(r.w.sent.filter((l) => l === 'goto npc 11')).toHaveLength(2);
    expect(r.agent.calls.filter((c) => c.startsWith('walk'))).toHaveLength(7);

    r = rig();
    r.agent.walkOk = () => false;
    const stuck = await runPlan(plan, r.ports, { retries: 0, stepMs: 2000 });
    expect(stuck).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(stuck.failure?.reason).toContain('stuck walking again after a re-teleport');
    expect(r.w.sent.filter((l) => l === 'goto npc 11')).toHaveLength(2);
    expect(r.agent.calls.filter((c) => c.startsWith('walk'))).toHaveLength(12);

    r = rig();
    r.agent.walkOk = () => false;
    const nogoto = await runPlan(planOf([stepOf('s0', [use(11, 'Edda')])]), r.ports, { retries: 0 });
    expect(nogoto.failure?.reason).toContain('no goto to retry from');
  });

  it('a walk that works but a use that never does is NOT stuck walking', async () => {
    const r = rig();
    r.agent.actOk = () => false;
    const rec = await runPlan(planOf([stepOf('s0', [shard('goto npc 11'), use(11, 'Edda')])]), r.ports, { retries: 0 });
    expect(rec.failure?.reason).toContain('did not succeed');
    expect(r.w.sent.filter((l) => l === 'goto npc 11')).toHaveLength(1);
  });

  it('stamp diff: snapshot stamps before and after each agent action, stored per step', async () => {
    const r = rig();
    r.w.stamps.set('Old', 1);
    r.w.required = ['s0'];
    r.agent.onAct = () => { r.w.stamps.set('Old', 2); r.w.stamps.set('New', 1); r.w.done.add('s0'); };
    const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 0 });
    expect(rec.steps[0].stampDiff).toEqual([{ name: 'New', from: null, to: 1 }, { name: 'Old', from: 1, to: 2 }]);
    expect(r.w.sent.filter((l) => l === 'snapshot stamps')).toHaveLength(2);
  });
});

describe('deferred manual posts', () => {
  const manual = (until: string | null): PlannedStep => stepOf('m', [], { mode: 'skip', pre: { kind: 'none' }, post: { kind: 'deferred', guideId: 'G', stepId: 'm', until } });

  it('a manual step is asserted after the step it waits for, not before, and not at all while that step is pending', async () => {
    const r = rig();
    r.w.required = ['a', 'b'];
    r.agent.onAct = (_k, name) => { if (name === 'A') r.w.done.add('a'); if (name === 'B') { r.w.done.add('b'); r.w.done.add('m'); } };
    const rec = await runPlan(planOf([stepOf('a', [use(1, 'A')]), manual('b'), stepOf('b', [use(2, 'B')])]), r.ports, { retries: 0, stepMs: 2000 });
    expect(rec.result).toBe('pass');
    expect(rec.steps.find((s) => s.id === 'm')).toMatchObject({ mode: 'skip', pre: 'none', post: 'deferred-pass' });
    const m = idx(r.w, 'assert step G m done');
    expect(m).toBeGreaterThan(idx(r.w, 'assert step G b done'));
    expect(m).toBeLessThan(idx(r.w, 'assert guide G complete'));
    expect(r.w.sent.filter((l) => l === 'assert step G m done')).toHaveLength(1);
  });

  it('until null: checked once the last step is done, and a manual step that is not done then fails the guide as content', async () => {
    const r = rig();
    r.w.required = ['a'];
    completes(r, 'a');
    const rec = await runPlan(planOf([stepOf('a', [use(1, 'a')]), manual(null)]), r.ports, { retries: 0, stepMs: 2000 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'content', failure: { step: 'm' } });
    expect(rec.steps.find((s) => s.id === 'm')?.post).toBe('deferred-fail');
  });
});

describe('track refusals', () => {
  it.each([
    ['unknownguide', 'guide-data'],
    ['outofseason', 'env'],
    ['notinarea', 'env'],
  ] as const)('ERR %s on track skips the guide as %s, after its setup ran, with no retry', async (reason, cls) => {
    const r = rig();
    r.w.override = (l) => (l.startsWith('track ') ? res('track', 'ERR', reason, { id: 'G' }) : undefined);
    const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 2 });
    expect(rec).toMatchObject({ result: 'skipped', classification: cls, attempt: 1, failure: { step: 'setup' } });
    expect(r.w.sent).toEqual(['reset quests G', 'reset inv', 'track G']);
    expect(r.dumps).toHaveLength(0);
  });

  it('ERR locked after the plan\'s own setup is a FAIL (guide-data: the plan did not satisfy requires), never retried, and it is dumped', async () => {
    const r = rig();
    r.w.override = (l) => (l.startsWith('track ') ? res('track', 'ERR', 'locked', { id: 'G' }) : undefined);
    const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 2 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'guide-data', attempt: 1, failure: { step: 'setup' } });
    expect(r.w.sent.filter((l) => l === 'track G')).toHaveLength(1);
    expect(r.dumps).toHaveLength(1);
  });

  it('track ERR disabled (the tracker kill switch) is a setup failure, not a skip', async () => {
    const r = rig();
    r.w.override = (l) => (l.startsWith('track ') ? res('track', 'ERR', 'disabled') : undefined);
    expect(await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 0 })).toMatchObject({ result: 'fail', classification: 'setup' });
  });

  it('PEND on track is retried by the shard call, then env if it never clears', async () => {
    const r = rig();
    r.w.override = (l) => (l.startsWith('track ') ? res('track', 'PEND') : undefined);
    expect(await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 0 })).toMatchObject({ result: 'fail', classification: 'env' });
  });
});

describe('the server check and batches', () => {
  const planA = (id: string): Plan => ({ ...planOf([stepOf('s0', [use(1, 'A')])]), guideId: id, setup: [shard(`reset quests ${id}`), shard(`track ${id}`)], steps: [stepOf('s0', [use(1, 'A')], { pre: { kind: 'step', guideId: id, stepId: 's0', state: 'notdone' }, post: { kind: 'step', guideId: id, stepId: 's0', state: 'done' } })], final: { kind: 'guide', guideId: id, state: 'complete' } });
  const doAll = (r: Rig): void => { r.agent.onAct = () => { r.w.done.add('s0'); }; };

  it('a guidesSha that differs from the playbook aborts with exit 2, names the stale Content copy and the folder, and runs nothing', async () => {
    const r = rig();
    r.w.guidesSha = 'ffffffffffffffff';
    const out = await runBatch([planA('A')], r.ports, NO_RETRY);
    expect(out.exit).toBe(2);
    expect(out.guides).toEqual([]);
    expect(out.aborted?.reason).toContain('stale Content copy');
    expect(out.aborted?.reason).toContain('ffffffffffffffff');
    expect(out.aborted?.reason).toContain('C%3A/ace/Content/quest-guides');
    expect(out.pending).toEqual(['A']);
    expect(r.w.sent).toEqual(['ping']);
  });

  it('a matching sha runs, case-insensitively', async () => {
    const r = rig();
    doAll(r);
    r.w.guidesSha = SHA.toUpperCase();
    const out = await runBatch([planA('A')], r.ports, NO_RETRY);
    expect(out.exit).toBe(0);
    expect(out.guidesSha).toBe(SHA.toUpperCase());
  });

  it.each([['missing', undefined], ['none', 'none']])('a ping with guidesSha %s is exit 2 by default and a warning only with allowUnknownSha', async (_n, sha) => {
    let r = rig();
    r.w.guidesSha = sha;
    const strict = await runBatch([planA('A')], r.ports, NO_RETRY);
    expect(strict.exit).toBe(2);
    expect(strict.aborted?.reason).toContain('--allow-unknown-sha');
    expect(r.w.sent).toEqual(['ping']);
    r = rig();
    doAll(r);
    r.w.guidesSha = sha;
    const lax = await runBatch([planA('A')], r.ports, { ...NO_RETRY, allowUnknownSha: true });
    expect(lax.exit).toBe(0);
    expect(lax.guidesSha).toBeNull();
    expect(r.logs.some((l) => l.includes('WARNING') && l.includes('NOT verified'))).toBe(true);
  });

  it('no guides loaded (guides=0), a closed gate and a dead server are exit 2 before any guide', async () => {
    let r = rig();
    r.w.guides = '0';
    expect((await runBatch([planA('A')], r.ports, NO_RETRY)).aborted?.reason).toContain('guides=0');
    r = rig();
    r.w.override = (l) => (l === 'ping' ? res('gate', 'ERR', 'disabled') : undefined);
    expect((await runBatch([planA('A')], r.ports, NO_RETRY)).aborted?.reason).toContain('CLOSED');
    r = rig();
    r.w.pingDead = true;
    const dead = await runBatch([planA('A')], r.ports, NO_RETRY);
    expect(dead.exit).toBe(2);
    expect(dead.aborted?.reason).toContain('no reply to /test ping');
  });

  it('a server lost mid-batch (no reply to a command and none to a ping) aborts: exit 2, the guide it was on is NOT recorded and is pending, earlier guides are kept', async () => {
    const r = rig();
    doAll(r);
    r.w.override = (l, w) => { if (l === 'reset quests B') { w.pingDead = true; return 'timeout'; } return undefined; };
    const out = await runBatch([planA('A'), planA('B'), planA('C')], r.ports, NO_RETRY);
    expect(out.exit).toBe(2);
    expect(out.guides.map((g) => g.id)).toEqual(['A']);
    expect(out.aborted).toMatchObject({ guide: 'B' });
    expect(out.aborted?.reason).toContain('lost the server');
    expect(out.pending).toEqual(['B', 'C']);
  });

  it('an agent daemon that is gone aborts the batch as well', async () => {
    const r = rig();
    r.agent.throwOn = 'use';
    r.agent.use = async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:9360'); };
    const out = await runBatch([planA('A'), planA('B')], r.ports, NO_RETRY);
    expect(out.exit).toBe(2);
    expect(out.aborted).toMatchObject({ guide: 'A' });
    expect(out.guides).toEqual([]);
  });

  it('resume: guides already in the report are kept and not run again; the rest run; the exit counts both', async () => {
    const r = rig();
    doAll(r);
    const prior: GuideRecord = { id: 'A', tier: 'A', mode: 'full', attempt: 1, result: 'fail', flaky: false, classification: 'content', ms: 5, steps: [], failure: { step: 's0', reason: 'x', dumpDir: null } };
    const out = await runBatch([planA('A'), planA('B')], r.ports, { ...NO_RETRY, resume: { schema: 1, runId: 'r', label: '', startedAt: '', server: { guidesSha: SHA, playbookSha: SHA }, clientSha: 'c', character: 'x', guides: [prior], totals: {} as never, aborted: { guide: 'B', reason: 'lost' }, pending: ['B'] } });
    expect(out.guides.map((g) => [g.id, g.result])).toEqual([['A', 'fail'], ['B', 'pass']]);
    expect(r.w.sent).not.toContain('reset quests A');
    expect(r.w.sent).toContain('reset quests B');
    expect(out.exit).toBe(1);
    expect(out.aborted).toBeNull();
  });

  it('repeat runs the selection N rounds and keys each record by round; stopOnFail stops at the first failed guide and lists the rest as pending', async () => {
    let r = rig();
    doAll(r);
    const rep = await runBatch([planA('A')], r.ports, { ...NO_RETRY, repeat: 3 });
    expect(rep.guides.map((g) => g.repeat)).toEqual([undefined, 2, 3]);
    r = rig();
    const stop = await runBatch([planA('A'), planA('B'), planA('C')], r.ports, { ...NO_RETRY, stopOnFail: true, stepMs: 2000 });
    expect(stop.guides.map((g) => g.id)).toEqual(['A']);
    expect(stop.exit).toBe(1);
    expect(stop.pending).toEqual(['B', 'C']);
  });

  it('a failed guide does not stop the batch without stopOnFail, and the exit is 1; a skip beside a held guide is exit 0', async () => {
    let r = rig();
    r.w.override = (l) => (l === 'track A' ? res('track', 'ERR', 'outofseason') : undefined);
    doAll(r);
    const out = await runBatch([planA('A'), planA('B')], r.ports, NO_RETRY);
    expect(out.guides.map((g) => g.result)).toEqual(['skipped', 'pass']);
    expect(out.exit).toBe(0);
    // locked is a failure now: it does not stop the batch either
    r = rig();
    r.w.override = (l) => (l === 'track A' ? res('track', 'ERR', 'locked') : undefined);
    doAll(r);
    const locked = await runBatch([planA('A'), planA('B')], r.ports, NO_RETRY);
    expect(locked.guides.map((g) => g.result)).toEqual(['fail', 'pass']);
    expect(locked.exit).toBe(1);
    r = rig();
    const bad = await runBatch([planA('A')], r.ports, { ...NO_RETRY, stepMs: 2000 });
    expect(bad.exit).toBe(1);
  });

  it('the run deadline (shouldStop) stops the batch before the next guide, resumably', async () => {
    const r = rig();
    doAll(r);
    let n = 0;
    const out = await runBatch([planA('A'), planA('B')], r.ports, { ...NO_RETRY, shouldStop: () => n++ >= 1 });
    expect(out.guides.map((g) => g.id)).toEqual(['A']);
    expect(out.aborted?.reason).toContain('deadline');
    expect(out.exit).toBe(2);
    expect(out.pending).toEqual(['B']);
  });

  it('onProgress sees the records after every guide, so a killed run leaves a report', async () => {
    const r = rig();
    doAll(r);
    const seen: number[] = [];
    await runBatch([planA('A'), planA('B')], r.ports, { ...NO_RETRY, onProgress: (g) => seen.push(g.length) });
    expect(seen.slice(0, 2)).toEqual([1, 2]);
  });

  it('checkServer reads the strictness from its own argument', async () => {
    const r = rig();
    r.w.guidesSha = undefined;
    expect((await checkServer(r.w, SHA)).ok).toBe(false);
    expect(await checkServer(r.w, SHA, true)).toMatchObject({ ok: true, guidesSha: null });
  });
});

describe('chains', () => {
  const g = (id: string, steps: string[]): Plan => ({
    ...planOf(steps.map((st) => stepOf(st, [use(1, `${id}.${st}`)], { pre: { kind: 'step', guideId: id, stepId: st, state: 'notdone' }, post: { kind: 'step', guideId: id, stepId: st, state: 'done' } }))),
    guideId: id,
    setup: [shard(`reset quests ${id}`), shard('reset inv'), shard('stamp set Req'), ...(id === 'A' ? [shard('goto step A a0')] : []), shard(`track ${id}`)],
    final: { kind: 'guide', guideId: id, state: 'complete' },
  });
  const chain: ChainSpec = {
    id: 'c',
    links: [
      { id: 'A', on: 'leave', next: { id: 'B', step0: 'b0' } },
      { id: 'B', on: 'complete', next: { id: 'C', step0: 'c0' } },
      { id: 'C', on: null, next: null },
    ],
  };
  const plans = (): Map<string, Plan> => new Map([['A', g('A', ['a0'])], ['B', g('B', ['b0'])], ['C', g('C', ['c0'])]]);

  /** The server side of a healthy chain: completing a guide's step completes its guide; `goto step B b0` leaves A's area and the tracker tracks B; B completing tracks C. */
  function healthy(r: Rig, o: { trackNextOnComplete?: boolean; trackOnLeave?: boolean } = {}): void {
    r.w.required = [];
    r.agent.onAct = (_k, name) => { const [gid, sid] = name.split('.'); r.w.done.add(sid); if (gid === 'B' && o.trackNextOnComplete !== false) r.w.tracked = 'C'; };
    r.w.override = (l, w) => {
      if (l === 'goto step B b0' && o.trackOnLeave !== false) { w.tracked = 'B'; return res('goto-step', 'OK'); }
      return undefined;
    };
  }

  it('chainSetup: the first guide resets EVERY listed guide in one call and keeps its own track; later ones keep only their requires', () => {
    const p = plans();
    const first = chainSetup(p.get('A')!, true, ['A', 'B', 'C']).map((a) => (a.kind === 'shard' ? a.verb : '?'));
    expect(first).toEqual(['reset quests A,B,C', 'reset inv', 'stamp set Req', 'goto step A a0', 'track A']);
    const later = chainSetup(p.get('B')!, false, ['A', 'B', 'C']).map((a) => (a.kind === 'shard' ? a.verb : '?'));
    expect(later).toEqual(['stamp set Req']);
  });

  it('a healthy chain: tracks only the first, leaves A by goto step onto B\'s step 0, asserts tracked after each guide, and passes', async () => {
    const r = rig();
    healthy(r);
    const out = await runChain(chain, plans(), r.ports, { ...NO_RETRY, stepMs: 3000 });
    expect(out.exit).toBe(0);
    expect(out.guides.map((x) => [x.id, x.result])).toEqual([['A', 'pass'], ['B', 'pass'], ['C', 'pass']]);
    expect(r.w.sent.filter((l) => l.startsWith('track '))).toEqual(['track A']);
    expect(r.w.sent.filter((l) => l.startsWith('reset quests'))).toEqual(['reset quests A,B,C']);
    const completeA = idx(r.w, 'assert guide A complete');
    const gotoB = idx(r.w, 'goto step B b0');
    const trackedB = idx(r.w, 'assert tracked B');
    expect(completeA).toBeGreaterThan(-1);
    expect(gotoB).toBeGreaterThan(completeA);
    expect(trackedB).toBeGreaterThan(gotoB);
    expect(idx(r.w, 'assert tracked C')).toBeGreaterThan(idx(r.w, 'assert guide B complete'));
    // a complete-link does not walk anywhere: no goto step for C
    expect(r.w.sent).not.toContain('goto step C c0');
    expect(out.guides[0].steps.map((s) => s.id)).toEqual(['a0', '->B']);
    expect(out.guides[0].steps[1]).toMatchObject({ post: 'pass' });
  });

  it('when the server does not track the next guide the guide before it fails as content naming the transition, and the rest are skipped', async () => {
    const r = rig();
    healthy(r, { trackOnLeave: false });
    const out = await runChain(chain, plans(), r.ports, { ...NO_RETRY, stepMs: 3000 });
    expect(out.exit).toBe(1);
    expect(out.guides[0]).toMatchObject({ id: 'A', result: 'fail', classification: 'content', failure: { step: '->B' } });
    expect(out.guides[1]).toMatchObject({ id: 'B', result: 'skipped', classification: null, failure: { step: 'chain' } });
    expect(out.guides[2]).toMatchObject({ id: 'C', result: 'skipped' });
    expect(r.agent.calls.some((c) => c.startsWith('walk B.'))).toBe(false);
    // the failed hand-over is in the record, with what it did
    expect(out.guides[0].steps.map((x) => [x.id, x.post])).toEqual([['a0', 'pass'], ['->B', 'fail']]);
    expect(out.guides[0].steps[1].actions[0]).toContain('goto step B b0');
  });

  it('a complete-link whose next guide is not tracked fails the same way', async () => {
    const r = rig();
    healthy(r, { trackNextOnComplete: false });
    const out = await runChain(chain, plans(), r.ports, { ...NO_RETRY, stepMs: 3000 });
    expect(out.guides.map((x) => x.result)).toEqual(['pass', 'fail', 'skipped']);
    expect(out.guides[1].failure?.step).toBe('->C');
  });

  it('chain retries use the plan\'s own fresh setup (reset and track that guide)', async () => {
    const r = rig();
    healthy(r);
    let first = true;
    const base = r.agent.onAct;
    r.agent.onAct = (k, n) => { if (n === 'B.b0' && first) { first = false; return; } base(k, n); };
    const out = await runChain(chain, plans(), r.ports, { playbookSha: SHA, retries: 1, stepMs: 3000 });
    expect(out.guides[1]).toMatchObject({ id: 'B', result: 'pass', flaky: true, attempt: 2 });
    expect(r.w.sent).toContain('reset quests B');
    expect(r.w.sent).toContain('track B');
  });

  const erased = (r: Rig): string[] => r.w.sent.filter((l) => l.startsWith('stamp erase '));
  const gates: Record<string, string[]> = { A: ['a1', 'shared'], B: ['b1', 'shared'], C: [] };

  it('gate stamps: the chain\'s first guide erases the union once, after reset inv; guide 2\'s first attempt sends none', async () => {
    const r = rig();
    healthy(r);
    await runChain(chain, plans(), r.ports, { ...NO_RETRY, stepMs: 3000, gateStamps: (id) => gates[id] ?? [] });
    expect(erased(r)).toEqual(['stamp erase a1', 'stamp erase b1', 'stamp erase shared']);
    const first = r.w.sent.indexOf('stamp erase a1');
    expect(first).toBeGreaterThan(idx(r.w, 'reset inv'));
    expect(first).toBeLessThan(idx(r.w, 'stamp set Req'));
    expect(first).toBeLessThan(idx(r.w, 'assert guide A complete'));
  });

  it('gate stamps: a retry of a later guide erases its own NPC stamps, but never one an EARLIER guide of the chain reads', async () => {
    const r = rig();
    healthy(r);
    let skip = true;
    const base = r.agent.onAct;
    r.agent.onAct = (k, n) => { if (n === 'B.b0' && skip) { skip = false; return; } base(k, n); };
    const out = await runChain(chain, plans(), r.ports, { playbookSha: SHA, retries: 1, stepMs: 3000, gateStamps: (id) => gates[id] ?? [], guideReads: (id) => (id === 'A' ? ['Shared', 'a-done'] : []) });
    expect(out.guides[1]).toMatchObject({ id: 'B', result: 'pass', flaky: true, attempt: 2 });
    expect(erased(r)).toEqual(['stamp erase a1', 'stamp erase b1', 'stamp erase shared', 'stamp erase b1']);
  });

  it('gate stamps: a retry of the FIRST guide erases its own stamps (nothing earlier to protect)', async () => {
    const r = rig();
    healthy(r);
    let skip = true;
    const base = r.agent.onAct;
    r.agent.onAct = (k, n) => { if (n === 'A.a0' && skip) { skip = false; return; } base(k, n); };
    await runChain(chain, plans(), r.ports, { playbookSha: SHA, retries: 1, stepMs: 3000, gateStamps: (id) => gates[id] ?? [], guideReads: () => ['shared'] });
    expect(erased(r)).toEqual(['stamp erase a1', 'stamp erase b1', 'stamp erase shared', 'stamp erase a1', 'stamp erase shared']);
  });

  it('runPlan with gateStamps: erases after reset inv and before track, on the first attempt and again on a retry', async () => {
    const r = rig();
    r.w.required = ['s0'];
    let acts = 0;
    r.agent.onAct = () => { if (++acts >= 2) r.w.done.add('s0'); };
    const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 1, stepMs: 2000, gateStamps: () => ['x', 'y'] });
    expect(rec.attempt).toBe(2);
    expect(erased(r)).toEqual(['stamp erase x', 'stamp erase y', 'stamp erase x', 'stamp erase y']);
    const firstTrack = r.w.sent.indexOf('track G');
    expect(r.w.sent.indexOf('stamp erase x')).toBeGreaterThan(r.w.sent.indexOf('reset inv'));
    expect(r.w.sent.indexOf('stamp erase y')).toBeLessThan(firstTrack);
  });

  it('runPlan without gateStamps sends no erase', async () => {
    const r = rig();
    r.agent.onAct = () => { r.w.done.add('s0'); };
    await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, NO_RETRY);
    expect(erased(r)).toEqual([]);
  });

  // ---- pickup quests: the gate list comes from the playbook's data (gateStampReader) and flows through the same hooks ----
  const gq = (id: string, ...items: number[]): Guide => ({ id, title: id, tier: 'A', requires: [], landblockSets: {}, steps: items.map((w, i) => ({ id: `${id}${i}`, text: 't', done: { hasItem: w } })), complete: { allSteps: true } });
  const pbQ = (withField = true): Playbook => ({
    schema: 2, guidesSha: '0'.repeat(16), dropped: [], writers: {}, weenies: {}, guides: { A: gq('A', 10), B: gq('B', 10, 11), C: gq('C'), G: gq('G', 10, 11) },
    ...(withField ? { pickupQuests: { '10': 'Shared@note', '11': 'QuestB' } } : {}),
  });

  it('pickup quests: setup erases them after reset inv and before goto, on the first attempt and again on a retry', async () => {
    const r = rig();
    r.w.required = ['s0'];
    let acts = 0;
    r.agent.onAct = () => { if (++acts >= 2) r.w.done.add('s0'); };
    const plan = planOf([stepOf('s0', [use(1, 'A')])], { setup: [shard('reset quests G'), shard('reset inv'), shard('goto step G s0'), shard('track G')] });
    const pb = pbQ();
    const rec = await runPlan(plan, r.ports, { retries: 1, stepMs: 2000, gateStamps: gateStampReader(pb, new Map([['G', plan]])) });
    expect(rec.attempt).toBe(2);
    expect(erased(r)).toEqual(['stamp erase questb', 'stamp erase shared', 'stamp erase questb', 'stamp erase shared']);
    expect(r.w.sent.indexOf('stamp erase questb')).toBeGreaterThan(r.w.sent.indexOf('reset inv'));
    expect(r.w.sent.indexOf('stamp erase shared')).toBeLessThan(r.w.sent.indexOf('goto step G s0'));
  });

  it('pickup quests: strict and non-strict runs both erase, and a playbook without the field sends no erase', async () => {
    for (const strict of [true, false]) {
      const r = rig();
      r.agent.onAct = () => { r.w.done.add('s0'); };
      const plan = planOf([stepOf('s0', [use(1, 'A')])]);
      await runPlan(plan, r.ports, { ...NO_RETRY, strict, gateStamps: gateStampReader(pbQ(), new Map([['G', plan]])) });
      expect(erased(r), `strict=${strict}`).toEqual(['stamp erase questb', 'stamp erase shared']);
      const r2 = rig();
      r2.agent.onAct = () => { r2.w.done.add('s0'); };
      await runPlan(plan, r2.ports, { ...NO_RETRY, strict, gateStamps: gateStampReader(pbQ(false), new Map([['G', plan]])) });
      expect(erased(r2), `no field, strict=${strict}`).toEqual([]);
    }
  });

  it('pickup quests in a chain: the first guide erases the union once; a retry of a later guide never erases a quest an EARLIER guide reads', async () => {
    const r = rig();
    healthy(r);
    let skip = true;
    const base = r.agent.onAct;
    r.agent.onAct = (k, n) => { if (n === 'B.b0' && skip) { skip = false; return; } base(k, n); };
    const out = await runChain(chain, plans(), r.ports, { playbookSha: SHA, retries: 1, stepMs: 3000, gateStamps: gateStampReader(pbQ(), plans()), guideReads: (id) => (id === 'A' ? ['Shared'] : []) });
    expect(out.guides[1]).toMatchObject({ id: 'B', result: 'pass', flaky: true, attempt: 2 });
    expect(erased(r)).toEqual(['stamp erase questb', 'stamp erase shared', 'stamp erase questb']);
  });

  it('repeat: each round resets and erases afresh, records carry the round, pending keys name the rounds, and the summary has the streak', async () => {
    const r = rig();
    healthy(r);
    const out = await runChain(chain, plans(), r.ports, { ...NO_RETRY, stepMs: 3000, repeat: 3, gateStamps: (id) => gates[id] ?? [] });
    expect(out.exit).toBe(0);
    expect(out.guides.map((x) => [x.id, x.repeat ?? 1, x.result])).toEqual([
      ['A', 1, 'pass'], ['B', 1, 'pass'], ['C', 1, 'pass'], ['A', 2, 'pass'], ['B', 2, 'pass'], ['C', 2, 'pass'], ['A', 3, 'pass'], ['B', 3, 'pass'], ['C', 3, 'pass'],
    ]);
    expect(r.w.sent.filter((l) => l.startsWith('reset quests'))).toEqual(['reset quests A,B,C', 'reset quests A,B,C', 'reset quests A,B,C']);
    expect(erased(r)).toHaveLength(9);
    expect(out.pending).toEqual([]);
    const header = { runId: 'r', label: 'x', startedAt: 's', guidesSha: SHA, playbookSha: SHA, clientSha: 'c', character: 'c' };
    expect(renderSummary(buildReport(header, out.guides, out.aborted, out.pending)).join('\n')).toContain('- rounds: 3  held 3  streak 3');
  });

  it('repeat with stopOnFail stops after the first round that did not hold; without it the next round still runs', async () => {
    const mk = async (stopOnFail: boolean) => {
      const r = rig();
      healthy(r);
      let round = 0;
      r.w.override = (l, w) => {
        if (l === 'reset quests A,B,C') round++;
        if (l === 'goto step B b0') { if (round === 2) return res('goto-step', 'OK'); w.tracked = 'B'; return res('goto-step', 'OK'); }
        return undefined;
      };
      return { r, out: await runChain(chain, plans(), r.ports, { ...NO_RETRY, stepMs: 3000, repeat: 3, stopOnFail }) };
    };
    const stop = await mk(true);
    expect(stop.out.guides.map((x) => [x.id, x.repeat ?? 1, x.result])).toEqual([
      ['A', 1, 'pass'], ['B', 1, 'pass'], ['C', 1, 'pass'], ['A', 2, 'fail'], ['B', 2, 'skipped'], ['C', 2, 'skipped'],
    ]);
    expect(stop.out.pending).toEqual(['A#3', 'B#3', 'C#3']);
    expect(stop.out.exit).toBe(1);
    const header = { runId: 'r', label: 'x', startedAt: 's', guidesSha: SHA, playbookSha: SHA, clientSha: 'c', character: 'c' };
    expect(renderSummary(buildReport(header, stop.out.guides, stop.out.aborted, stop.out.pending)).join('\n')).toContain('- rounds: 3  held 1  streak 1');
    const go = await mk(false);
    expect(go.out.guides.filter((x) => (x.repeat ?? 1) === 3).map((x) => x.result)).toEqual(['pass', 'pass', 'pass']);
    expect(go.out.pending).toEqual([]);
  });

  it('repeat: a deadline abort in round 2 names the rest of round 2 and all of round 3 as pending', async () => {
    const r = rig();
    healthy(r);
    let calls = 0;
    const out = await runChain(chain, plans(), r.ports, { ...NO_RETRY, stepMs: 3000, repeat: 3, shouldStop: () => ++calls > 4 });
    expect(out.aborted?.reason).toContain('deadline');
    expect(out.guides.length).toBeLessThan(9);
    const ran = out.guides.map((x) => `${x.id}${(x.repeat ?? 1) > 1 ? '#' + x.repeat : ''}`);
    const all = ['A', 'B', 'C', 'A#2', 'B#2', 'C#2', 'A#3', 'B#3', 'C#3'];
    expect([...ran, ...out.pending]).toEqual(all);
  });

  it('the server check applies to a chain too', async () => {
    const r = rig();
    r.w.guidesSha = '0000000000000000';
    expect((await runChain(chain, plans(), r.ports, NO_RETRY)).exit).toBe(2);
    expect(r.w.sent).toEqual(['ping']);
  });
});

describe('stamp list helpers', () => {
  it('parseStampList reads name:count items, ignores empties and junk, keeps colons inside a name via the last colon', () => {
    expect(parseStampList('')).toEqual(new Map());
    expect(parseStampList('A:1,B:22,,bad,:3,C:x')).toEqual(new Map([['A', 1], ['B', 22]]));
    expect(parseStampList('Quest:Part:4')).toEqual(new Map([['Quest:Part', 4]]));
  });

  it('diffStamps reports added, changed and removed stamps, sorted', () => {
    expect(diffStamps(new Map([['a', 1], ['b', 2], ['c', 3]]), new Map([['a', 1], ['b', 5], ['d', 1]]))).toEqual([
      { name: 'b', from: 2, to: 5 }, { name: 'c', from: 3, to: null }, { name: 'd', from: null, to: 1 },
    ]);
  });

  it('mergeDiffs keeps the first from and the last to, and drops a stamp that ended where it started', () => {
    expect(mergeDiffs([{ name: 'a', from: null, to: 1 }, { name: 'b', from: 1, to: 2 }], [{ name: 'a', from: 1, to: 3 }, { name: 'b', from: 2, to: 1 }, { name: 'c', from: 0, to: 1 }])).toEqual([
      { name: 'a', from: null, to: 3 }, { name: 'c', from: 0, to: 1 },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------

describe('secrets never reach a record, a dump, a log line or a written report', () => {
  const SECRET = ['fake', 'pw', 'value'].join('-'); // built from pieces: a literal would trip the privacy scan

  it('a password inside an agent error, a shard chat line and an agent reply is absent from every output', async () => {
    const r = rig();
    r.dumpDir = mkdtempSync(join(tmpdir(), 'p1exec-secret-'));
    dirs.push(r.dumpDir);
    r.w.chat = [`line http://h/?account=a&password=${SECRET}&x=1`, `again password%3D${SECRET}`];
    r.agent.use = async () => { throw new Error(`goto http://h/?password=${SECRET}&y failed`); };
    const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 1, stepMs: 2000 });
    expect(rec.result).toBe('fail');
    expect(rec.failure?.reason).toContain('password=***');
    const all = JSON.stringify({ rec, dumps: r.dumps, logs: r.logs });
    expect(all).not.toContain(SECRET);
    expect(r.dumps.length).toBeGreaterThan(0);
    expect(r.dumps[0].chat).toEqual(['line http://h/?account=a&password=***&x=1', 'again password%3D***']);
    const dir = mkdtempSync(join(tmpdir(), 'p1exec-secret-rep-'));
    dirs.push(dir);
    writeReport(dir, buildReport({ runId: 'r', label: 'x', startedAt: 's', guidesSha: SHA, playbookSha: SHA, clientSha: 'c', character: 'c' }, [rec], null, []));
    expect(readFileSync(join(dir, 'report.json'), 'utf8')).not.toContain(SECRET);
    expect(readFileSync(join(dir, 'summary.md'), 'utf8')).not.toContain(SECRET);
    // the failure.txt / chat-tail.txt analogue is the dump port's args, asserted above; the executor-written files carry no secret either
    for (const f of ['snapshot-stamps.txt', 'snapshot-inv.txt', 'plan.json']) expect(readFileSync(join(r.dumpDir, f), 'utf8')).not.toContain(SECRET);
  });

  it('a secret that reaches writeReport raw (a record built outside the executor) is still masked in both files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p1exec-secret-raw-'));
    dirs.push(dir);
    const g: GuideRecord = { id: 'A', tier: 'A', mode: 'full', attempt: 1, result: 'fail', flaky: false, classification: 'runner', ms: 1, steps: [], failure: { step: 's', reason: `x password=${SECRET} y`, dumpDir: null } };
    writeReport(dir, buildReport({ runId: 'r', label: 'x', startedAt: 's', guidesSha: SHA, playbookSha: SHA, clientSha: 'c', character: 'c' }, [g], null, []));
    for (const f of ['report.json', 'summary.md']) expect(readFileSync(join(dir, f), 'utf8')).not.toContain(SECRET);
  });
});

describe('PEND is not an answer', () => {
  const one = (): Plan => planOf([stepOf('s0', [use(1, 'A')])]);
  const pend = (prefix: string): ((line: string) => ShardResult | undefined) => (line) => (line.startsWith(prefix) ? res('assert-step', 'PEND') : undefined);

  it('a PEND pre assertion is env, not "the step was already done" (setup)', async () => {
    const r = rig();
    r.w.override = pend('assert step G s0 notdone');
    const rec = await runPlan(one(), r.ports, { retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'env', failure: { step: 's0' } });
    expect(r.agent.calls).toEqual([]);
  });

  it('a PEND post assertion is env, not content', async () => {
    const r = rig();
    r.w.override = pend('assert step G s0 done');
    const rec = await runPlan(one(), r.ports, { retries: 0, stepMs: 3000 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'env' });
    expect(rec.failure?.reason).toContain('still loading');
  });

  it('a PEND final assertion is env, not content', async () => {
    const r = rig();
    completes(r, 's0');
    r.w.override = (l) => (l.startsWith('assert guide') ? res('assert-guide', 'PEND') : undefined);
    expect(await runPlan(one(), r.ports, { retries: 0, stepMs: 3000 })).toMatchObject({ classification: 'env', failure: { step: 'final' } });
  });

  it('a PEND deferred manual post is env', async () => {
    const r = rig();
    r.w.required = ['a'];
    completes(r, 'a');
    r.w.override = pend('assert step G m done');
    const plan = planOf([stepOf('a', [use(1, 'a')]), stepOf('m', [], { mode: 'skip', pre: { kind: 'none' }, post: { kind: 'deferred', guideId: 'G', stepId: 'm', until: null } })]);
    expect(await runPlan(plan, r.ports, { retries: 0, stepMs: 3000 })).toMatchObject({ classification: 'env', failure: { step: 'm' } });
  });

  it('findLatch bails on a PEND answer about a later step: env naming the question, not a setup failure that blames stale state', async () => {
    const r = rig();
    r.w.required = ['s0', 's1', 's2'];
    r.agent.onAct = (_k, name) => { if (name === 'A') { r.w.done.add('s0'); r.w.done.add('s1'); } };
    r.w.override = pend('assert step G s2 done');
    const plan = planOf([stepOf('s0', [use(1, 'A')]), stepOf('s1', [use(2, 'B')]), stepOf('s2', [use(3, 'C')])]);
    const rec = await runPlan(plan, r.ports, { retries: 0, stepMs: 3000 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'env', failure: { step: 's1' } });
    expect(rec.failure?.reason).toContain('asking whether s2 is done');
  });

  it('findLatch bails on an ERR answer about a later step as well (guide-data for unknownstep)', async () => {
    const r = rig();
    r.agent.onAct = (_k, name) => { if (name === 'A') { r.w.done.add('s0'); r.w.done.add('s1'); } };
    r.w.override = (l) => (l.startsWith('assert step G s2 done') ? res('assert-step', 'ERR', 'unknownstep') : undefined);
    const plan = planOf([stepOf('s0', [use(1, 'A')]), stepOf('s1', [use(2, 'B')]), stepOf('s2', [use(3, 'C')])]);
    expect(await runPlan(plan, r.ports, { retries: 0, stepMs: 3000 })).toMatchObject({ classification: 'guide-data' });
  });

  it('an ERR post answer ends the poll at once: one assert call, not a minute of them', async () => {
    const r = rig();
    r.w.override = (l) => (l.startsWith('assert step G s0 done') ? res('assert-step', 'ERR', 'unknownstep') : undefined);
    const rec = await runPlan(one(), r.ports, { retries: 0 });
    expect(rec).toMatchObject({ classification: 'guide-data' });
    // Two reads in all: the one `reach` makes just before the step's act (its pre-state, see the reach describe) and the poll's single answer.
    expect(r.w.sent.filter((l) => l === 'assert step G s0 done')).toHaveLength(2);
  });

  it('control: a FAIL post answer IS polled until the step timeout', async () => {
    const r = rig();
    await runPlan(one(), r.ports, { retries: 0, stepMs: 9000 });
    expect(r.w.sent.filter((l) => l === 'assert step G s0 done').length).toBeGreaterThan(3);
  });
});

describe('a run where nothing held', () => {
  const planA = (id: string): Plan => ({ ...planOf([stepOf('s0', [use(1, 'A')], { pre: { kind: 'step', guideId: id, stepId: 's0', state: 'notdone' }, post: { kind: 'step', guideId: id, stepId: 's0', state: 'done' } })]), guideId: id, setup: [shard(`track ${id}`)], final: { kind: 'guide', guideId: id, state: 'complete' } });
  const header = { runId: 'r', label: 'x', startedAt: 's', guidesSha: SHA, playbookSha: SHA, clientSha: 'c', character: 'c' };

  it('every guide skipped: exit 4 (nothing verified), and summary.md opens with a warning', async () => {
    const r = rig();
    r.w.override = (l) => (l.startsWith('track ') ? res('track', 'ERR', 'outofseason') : undefined);
    const out = await runBatch([planA('A'), planA('B')], r.ports, NO_RETRY);
    expect(out.guides.map((g) => g.result)).toEqual(['skipped', 'skipped']);
    expect(out.exit).toBe(4);
    const md = renderSummary(buildReport(header, out.guides, out.aborted, out.pending));
    expect(md[0]).toBe('# Playtest run r');
    expect(md[2]).toContain('WARNING: no guide held');
    expect(md[2]).toContain('NOTHING WAS VERIFIED');
  });

  it('control: one guide that held makes it exit 0 and the summary has no warning', async () => {
    const r = rig();
    r.agent.onAct = () => { r.w.done.add('s0'); };
    r.w.override = (l) => (l === 'track A' ? res('track', 'ERR', 'outofseason') : undefined);
    const out = await runBatch([planA('A'), planA('B')], r.ports, NO_RETRY);
    expect(out.exit).toBe(0);
    expect(renderSummary(buildReport(header, out.guides, null, [])).join('\n')).not.toContain('WARNING');
  });

  it('locked on every guide is a failed run: exit 1, never 0', async () => {
    const r = rig();
    r.w.override = (l) => (l.startsWith('track ') ? res('track', 'ERR', 'locked') : undefined);
    const out = await runBatch([planA('A'), planA('B')], r.ports, NO_RETRY);
    expect(out.guides.map((g) => g.result)).toEqual(['fail', 'fail']);
    expect(out.exit).toBe(1);
  });

  it('a chain whose first guide is skipped stops there: the rest are skipped, exit 4, the warning is in the summary', async () => {
    const r = rig();
    r.w.override = (l) => (l === 'track A' ? res('track', 'ERR', 'notinarea') : undefined);
    const chain: ChainSpec = { id: 'c', links: [{ id: 'A', on: 'complete', next: { id: 'B', step0: 's0' } }, { id: 'B', on: null, next: null }] };
    const out = await runChain(chain, new Map([['A', planA('A')], ['B', planA('B')]]), r.ports, NO_RETRY);
    expect(out.guides.map((g) => g.result)).toEqual(['skipped', 'skipped']);
    expect(out.guides[1].failure?.reason).toContain('chain stopped after A (skipped)');
    expect(out.exit).toBe(4);
    expect(renderSummary(buildReport(header, out.guides, null, [])).join('\n')).toContain('NOTHING WAS VERIFIED');
    expect(r.agent.calls).toEqual([]);
  });
});

describe('agent failures fail the step', () => {
  const via = (a: Action): Plan => planOf([stepOf('s0', [a])]);

  it('useItem with ok:false fails the step as runner, naming the use', async () => {
    const r = rig();
    r.agent.actOk = () => false;
    const rec = await runPlan(via({ kind: 'agent', op: 'useItem', target: { wcid: 5, name: 'Gem' } }), r.ports, { retries: 0, stepMs: 2000 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner', failure: { step: 's0' } });
    expect(rec.failure?.reason).toContain('use Gem: refused');
  });

  it('attack with ok:false (a real refusal) fails the step as runner; a targetGone attack reaches the port as ok:true, so the post assertion decides', async () => {
    const r = rig();
    r.agent.actOk = (k) => k !== 'attack';
    const rec = await runPlan(via({ kind: 'agent', op: 'attack', target: { wcid: 9, name: 'Drudge' } }), r.ports, { retries: 0, stepMs: 2000 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toContain('attack Drudge');
  });

  it('control: both ops with ok:true go on to the post assertion', async () => {
    const r = rig();
    r.w.required = ['s0'];
    r.agent.onAct = () => { r.w.done.add('s0'); };
    expect((await runPlan(planOf([stepOf('s0', [{ kind: 'agent', op: 'useItem', target: { wcid: 5, name: 'Gem' } }, { kind: 'agent', op: 'attack', target: { wcid: 9, name: 'Drudge' } }])]), r.ports, { retries: 0 })).result).toBe('pass');
  });

  it('a tool that answers "no daemon" (not thrown) aborts the batch like a thrown ECONNREFUSED', async () => {
    const r = rig();
    r.agent.use = async () => ({ ok: false, text: 'no daemon is running for profile playtest-run' });
    const plan: Plan = { ...planOf([stepOf('s0', [use(1, 'A')])]), guideId: 'G' };
    const out = await runBatch([plan], r.ports, NO_RETRY);
    expect(out.exit).toBe(2);
    expect(out.aborted?.reason).toContain('lost the agent daemon');
  });
});

describe('records, dump directories and the report header', () => {
  const planA = (id: string): Plan => ({ ...planOf([stepOf('s0', [use(1, 'A')], { pre: { kind: 'step', guideId: id, stepId: 's0', state: 'notdone' }, post: { kind: 'step', guideId: id, stepId: 's0', state: 'done' } })]), guideId: id, setup: [shard(`track ${id}`)], final: { kind: 'guide', guideId: id, state: 'complete' } });

  it('each attempt and each round dumps into its own directory key, so a retry never overwrites the first attempt', async () => {
    const r = rig();
    const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 1, stepMs: 2000 });
    expect(r.dumps.map((d) => d.guideId)).toEqual(['G/a1-r1', 'G/a2-r1']);
    expect(rec.attempt).toBe(2);
    const r2 = rig();
    await runBatch([planA('A')], r2.ports, { ...NO_RETRY, repeat: 2, stepMs: 2000 });
    expect(r2.dumps.map((d) => d.guideId)).toEqual(['A/a1-r1', 'A/a1-r2']);
  });

  it('a flaky guide keeps the first attempt\'s failure with its own dump directory', async () => {
    const r = rig();
    r.dumpDir = mkdtempSync(join(tmpdir(), 'p1exec-flaky-'));
    dirs.push(r.dumpDir);
    r.w.required = ['s0'];
    let acts = 0;
    r.agent.onAct = () => { if (++acts >= 2) r.w.done.add('s0'); };
    const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 1, stepMs: 2000 });
    expect(rec.firstFailure?.dumpDir).toBe(r.dumpDir);
    expect(r.dumps.map((d) => d.guideId)).toEqual(['G/a1-r1']);
  });

  it('onServerChecked reports the verified sha before any guide runs (and null when it was accepted unknown)', async () => {
    let r = rig();
    const seen: Array<[string | null, number]> = [];
    await runBatch([planA('A')], r.ports, { ...NO_RETRY, onServerChecked: (sha) => seen.push([sha, r.w.sent.length]) });
    expect(seen).toEqual([[SHA, 1]]); // after the ping, before the first guide command
    r = rig();
    r.w.guidesSha = undefined;
    const seen2: Array<string | null> = [];
    await runBatch([planA('A')], r.ports, { ...NO_RETRY, allowUnknownSha: true, onServerChecked: (sha) => seen2.push(sha) });
    expect(seen2).toEqual([null]);
    r = rig();
    r.w.guidesSha = 'ffffffffffffffff';
    const none: Array<string | null> = [];
    await runBatch([planA('A')], r.ports, { ...NO_RETRY, onServerChecked: (sha) => none.push(sha) });
    expect(none).toEqual([]);
  });

  it('a chain reports the sha too', async () => {
    const r = rig();
    const seen: Array<string | null> = [];
    const chain: ChainSpec = { id: 'c', links: [{ id: 'A', on: null, next: null }] };
    await runChain(chain, new Map([['A', planA('A')]]), r.ports, { ...NO_RETRY, onServerChecked: (sha) => seen.push(sha) });
    expect(seen).toEqual([SHA]);
  });
});


// ---------------------------------------------------------------------------------------------------------------------------------------------
// Phase 2: travel and pickups (planner --travel / --pickups, WaffleACE #2672 verbs, dreamweave-web #513 follower)

const GOTO11: Action = shard('goto npc 11');
const travelTo = (fallback: Action = GOTO11, timeoutMs = 120000): Action => ({ kind: 'agent', op: 'travel', timeoutMs, fallback });
const pickUp = (wcid: number, o: { fallback?: Action; expectStamp?: string; ifMissing?: true; name?: string } = {}): Action => ({
  kind: 'agent', op: 'pickUp', target: o.name ? { wcid, name: o.name } : { wcid }, ...(o.fallback ? { fallback: o.fallback } : {}), ...(o.expectStamp ? { expectStamp: o.expectStamp } : {}), ...(o.ifMissing ? { ifMissing: true as const } : {}),
});
/** The planner's travel shape: `navto <args>`, `travel` carrying the goto, then the step's own agent action. */
const travelSteps = (): Action[] => [shard('navto npc 11'), travelTo(), use(11, 'Edda')];

describe('travel: navto, then the agent follows the route', () => {
  it('an arriveIn travel hands its landblocks to the port; a plain travel hands none; an arrival inside the set is an arrival', async () => {
    const r = rig();
    completes(r, 's0');
    const inSet: Action = { kind: 'agent', op: 'travel', timeoutMs: 600000, arriveIn: [0x01e2] };
    const rec = await runPlan(planOf([stepOf('s0', [shard('navto set G in'), inSet, use(11, 'Edda')], { travel: true })]), r.ports, { retries: 0 });
    expect(rec).toMatchObject({ result: 'pass' });
    expect(r.agent.arriveIns).toEqual([[0x01e2]]);
    expect(rec.steps[0].travel).toEqual([{ outcome: 'arrived', reason: null, fallbackUsed: false, elapsedMs: 12000 }]);
    const r2 = rig();
    completes(r2, 's0');
    await runPlan(planOf([stepOf('s0', travelSteps(), { travel: true })]), r2.ports, { retries: 0 });
    expect(r2.agent.arriveIns).toEqual([undefined]);
  });

  it('arrives: the goto fallback never runs, the step is recorded arrived, and a full plan stays PASS', async () => {
    const r = rig();
    completes(r, 's0');
    const rec = await runPlan(planOf([stepOf('s0', travelSteps(), { travel: true })]), r.ports, { retries: 0 });
    expect(rec).toMatchObject({ result: 'pass', classification: null });
    expect(rec.fallbackSteps).toBeUndefined();
    expect(r.w.sent).toContain('navto npc 11');
    expect(r.w.sent).not.toContain('goto npc 11');
    expect(r.agent.calls).toEqual(['travel', 'walk Edda', 'use Edda']);
    expect(r.agent.travels).toEqual([120000]);
    expect(rec.steps[0].travel).toEqual([{ outcome: 'arrived', reason: null, fallbackUsed: false, elapsedMs: 12000 }]);
    expect(idx(r.w, 'navto npc 11')).toBeLessThan(idx(r.w, 'assert step G s0 done'));
    expect(computeTotals([rec]).travel).toEqual({ arrived: 1, failed: 0 });
  });

  it('the follower fails: the fallback goto runs, the step is recorded failed with the reason, and the guide is WIRED not pass', async () => {
    const r = rig();
    completes(r, 's0');
    r.agent.travelAnswer = { ok: false, reason: 'stuck' };
    const rec = await runPlan(planOf([stepOf('s0', travelSteps(), { travel: true })]), r.ports, { retries: 0 });
    expect(rec).toMatchObject({ result: 'wired', classification: null, fallbackSteps: ['s0'] });
    expect(r.w.sent.filter((l) => l === 'goto npc 11')).toHaveLength(1);
    expect(idx(r.w, 'navto npc 11')).toBeLessThan(idx(r.w, 'goto npc 11'));
    expect(rec.steps[0].travel).toEqual([{ outcome: 'failed', reason: 'stuck', fallbackUsed: true, elapsedMs: 5000 }]);
    expect(rec.steps[0].actions.some((l) => l.includes('failed (stuck)'))).toBe(true);
    expect(computeTotals([rec]).travel).toEqual({ arrived: 0, failed: 1 });
    const summary = renderSummary(buildReport({ runId: 'r', label: 'l', startedAt: 't', guidesSha: SHA, playbookSha: SHA, clientSha: 'c', character: 'Ch' }, [rec], null, [])).join('\n');
    expect(summary).toContain('- travel: 0 arrived, 1 failed (the goto fallback ran)');
    expect(summary).toContain('fallback ran at s0');
  });

  it('a navto ERR runs the fallback without calling the follower; each ERR reason is recorded', async () => {
    for (const reason of ['noroute', 'otherrealm', 'graphfailed', 'targetgone', 'nothere', 'navdisabled', 'stopped']) {
      const r = rig();
      completes(r, 's0');
      r.w.override = (line) => (line.startsWith('navto ') ? res('navto', 'ERR', reason, { cell: '1' }) : undefined);
      const rec = await runPlan(planOf([stepOf('s0', travelSteps(), { travel: true })]), r.ports, { retries: 0 });
      expect(rec.result, reason).toBe('wired');
      expect(r.agent.calls, reason).toEqual(['walk Edda', 'use Edda']); // no travel call
      expect(r.w.sent.filter((l) => l === 'goto npc 11'), reason).toHaveLength(1);
      expect(rec.steps[0].travel, reason).toEqual([{ outcome: 'failed', reason, fallbackUsed: true, elapsedMs: expect.any(Number) }]);
    }
  });

  it('a navto that gets no reply (server alive) is a travel failure too: noreply, fallback runs; a dead server still aborts the batch', async () => {
    let r = rig();
    completes(r, 's0');
    r.w.override = (line) => (line.startsWith('navto ') ? 'timeout' : undefined);
    const rec = await runPlan(planOf([stepOf('s0', travelSteps(), { travel: true })]), r.ports, { retries: 0 });
    expect(rec.result).toBe('wired');
    expect(rec.steps[0].travel?.[0]).toMatchObject({ outcome: 'failed', reason: 'noreply', fallbackUsed: true });

    r = rig();
    r.w.pingDead = true;
    r.w.override = (line) => (line.startsWith('navto ') ? 'timeout' : undefined);
    await expect(runPlan(planOf([stepOf('s0', travelSteps(), { travel: true })]), r.ports, { retries: 0 })).rejects.toThrow(/lost the server/);
  });

  it('a navto answered PEND until the retries run out is a failure that runs the fallback', async () => {
    const r = rig();
    completes(r, 's0');
    r.w.override = (line) => (line.startsWith('navto ') ? res('navto', 'PEND') : undefined);
    const rec = await runPlan(planOf([stepOf('s0', travelSteps(), { travel: true })]), r.ports, { retries: 0, pendRetries: 1 });
    expect(rec.steps[0].travel?.[0]).toMatchObject({ outcome: 'failed', reason: 'pend' });
    expect(rec.result).toBe('wired');
  });

  it('a closed gate on navto aborts the batch, as it does on any verb', async () => {
    const r = rig();
    r.w.override = (line) => (line.startsWith('navto ') ? res('gate', 'ERR', 'disabled') : undefined);
    await expect(runPlan(planOf([stepOf('s0', travelSteps(), { travel: true })]), r.ports, { retries: 0 })).rejects.toThrow(/gate closed/);
  });

  it('a travel with no navto before it derives the navto from its fallback goto; one with no twin runs the fallback at once', async () => {
    let r = rig();
    completes(r, 's0');
    await runPlan(planOf([stepOf('s0', [travelTo(), use(11, 'Edda')], { travel: true })]), r.ports, { retries: 0 });
    expect(r.w.sent).toContain('navto npc 11');
    expect(r.agent.calls[0]).toBe('travel');

    r = rig();
    completes(r, 's0');
    const rec = await runPlan(planOf([stepOf('s0', [travelTo(shard('give 5')), use(11, 'Edda')], { travel: true })]), r.ports, { retries: 0 });
    expect(r.w.sent.some((l) => l.startsWith('navto'))).toBe(false);
    expect(r.w.sent).toContain('give 5');
    expect(rec.steps[0].travel?.[0]).toMatchObject({ outcome: 'failed', reason: 'nonavto' });
    expect(navtoOf(shard('goto item 7'))).toBe('navto item 7');
    expect(navtoOf(shard('give 5'))).toBeNull();
  });

  it('an agent travel that throws a daemon loss aborts the batch; a travel error that is not a loss is a failed travel', async () => {
    let r = rig();
    r.agent.throwOn = 'travel';
    r.agent.travel = async () => { throw new Error('ECONNREFUSED'); };
    await expect(runPlan(planOf([stepOf('s0', travelSteps(), { travel: true })]), r.ports, { retries: 0 })).rejects.toThrow(/lost the agent daemon/);

    r = rig();
    completes(r, 's0');
    r.agent.travel = async () => ({ ok: false, text: 'unknown agent method: travel' });
    const rec = await runPlan(planOf([stepOf('s0', travelSteps(), { travel: true })]), r.ports, { retries: 0 });
    expect(rec.steps[0].travel?.[0]).toMatchObject({ outcome: 'failed', reason: 'error', fallbackUsed: true });
    expect(rec.result).toBe('wired');
  });

  it('the real port THROWS when the daemon answers an error (unknown agent method on an attached tab): that is a failed travel, the fallback runs, the step is wired', async () => {
    const r = rig();
    completes(r, 's0');
    r.agent.travel = async () => { throw new Error('unknown agent method: travel'); };
    const rec = await runPlan(planOf([stepOf('s0', travelSteps(), { travel: true })]), r.ports, { retries: 0 });
    expect(rec.steps[0].travel?.[0]).toMatchObject({ outcome: 'failed', reason: 'error', fallbackUsed: true });
    expect(r.w.sent.filter((l) => l.startsWith('goto '))).not.toEqual([]);
    expect(rec).toMatchObject({ result: 'wired', fallbackSteps: ['s0'] });
  });

  it('stuck walking after a travel re-teleports with the travel\'s fallback goto (the step has no goto of its own), once; the guide is wired', async () => {
    let r = rig();
    r.w.required = ['s0'];
    r.agent.walkOk = (n) => n >= 6;
    completes(r, 's0');
    const plan = planOf([stepOf('s0', travelSteps(), { travel: true })]);
    const rec = await runPlan(plan, r.ports, { retries: 0, stepMs: 2000 });
    expect(rec).toMatchObject({ result: 'wired', fallbackSteps: ['s0'] });
    expect(r.w.sent.filter((l) => l === 'goto npc 11')).toHaveLength(1);
    expect(r.agent.calls.filter((c) => c.startsWith('walk'))).toHaveLength(7);
    expect(rec.steps[0].actions).toContain('stuck walking: re-teleport');

    r = rig();
    r.agent.walkOk = () => false;
    const stuck = await runPlan(plan, r.ports, { retries: 0, stepMs: 2000 });
    expect(stuck).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(stuck.failure?.reason).toContain('stuck walking again after a re-teleport');
    expect(stuck.failure?.reason).not.toContain('no goto to retry from');
    expect(r.w.sent.filter((l) => l === 'goto npc 11')).toHaveLength(1);
  });

  it('a step\'s own goto still wins as before when it is the nearest: no travel, no fallback mark', async () => {
    const r = rig();
    r.w.required = ['s0'];
    r.agent.walkOk = (n) => n >= 6;
    completes(r, 's0');
    const rec = await runPlan(planOf([stepOf('s0', [shard('goto npc 11'), use(11, 'Edda')])]), r.ports, { retries: 0, stepMs: 2000 });
    expect(rec.result).toBe('pass');
    expect(rec.fallbackSteps).toBeUndefined();
  });

  it('the guide budget grows by 600 s per travel action, capped at 3600 s; a plan without travel keeps its budget', () => {
    const plain = planOf([stepOf('s0', [shard('a'), use(1, 'A')])]);
    expect(defaultGuideTimeoutMs(plain)).toBe((120 + 90 * (plain.setup.length + 2)) * 1000);
    const one = planOf([stepOf('s0', [shard('navto npc 11'), travelTo(), use(1, 'A')])]);
    const n1 = one.setup.length + 3;
    expect(defaultGuideTimeoutMs(one)).toBe((120 + 90 * n1 + TRAVEL_BUDGET_S) * 1000);
    expect(TRAVEL_BUDGET_S).toBe(600);
    expect(TRAVEL_BUDGET_CAP_S).toBe(3600);
    // many travel actions: the base is capped at 1800 s and the whole at 3600 s
    const many = planOf([stepOf('s0', Array.from({ length: 12 }, () => travelTo()))]);
    expect(defaultGuideTimeoutMs(many)).toBe(3600 * 1000);
    const three = planOf([stepOf('s0', [travelTo(), travelTo(), travelTo()])]);
    expect(defaultGuideTimeoutMs(three)).toBe((120 + 90 * (three.setup.length + 3) + 1800) * 1000);
  });
});

describe('pickups: locate, respawn once, pick up for real, check the stamp', () => {
  /** The planner's hasItem pickup shape: navto + travel to the item, then the ifMissing pickup whose fallback is `give`. */
  const itemSteps = (wcid: number, o: { name?: string } = {}): Action[] => [
    shard(`navto item ${wcid}`), travelTo(shard(`goto item ${wcid}`)), pickUp(wcid, { fallback: shard(`give ${wcid}`, true), ifMissing: true, ...(o.name ? { name: o.name } : {}) }),
  ];
  const stampSteps = (wcid: number, stamp: string): Action[] => [
    shard(`navto item ${wcid}`), travelTo(shard(`goto item ${wcid}`)), pickUp(wcid, { fallback: shard(`stamp set ${stamp}`), expectStamp: stamp }),
  ];
  const doneWhenHeld = (r: Rig, wcid: string, step = 's0'): void => { r.w.required = [step]; r.agent.onPickUp = () => { r.w.inv.set(wcid, 1); r.w.done.add(step); }; };

  it('ifMissing and the item is already held: the whole walk group and the pickup are skipped, recorded as held, nothing is a fallback', async () => {
    const r = rig();
    r.w.required = ['s0'];
    // the plan's own setup runs `reset inv`, so the item is held from the shard's point of view only through its assert reply
    r.w.override = (line, w) => { if (line === 'assert item 5 >=1') return res('assert-item', 'PASS'); if (line === 'assert step G s0 done') { w.done.add('s0'); } return undefined; };
    const rec = await runPlan(planOf([stepOf('s0', itemSteps(5), { pickup: true, travel: true })]), r.ports, { retries: 0 });
    expect(r.w.sent.some((l) => l.startsWith('navto') || l.startsWith('locate') || l.startsWith('regen') || l.startsWith('goto'))).toBe(false);
    expect(r.agent.calls).toEqual([]);
    expect(rec.steps[0].pickups).toEqual([{ outcome: 'held', reason: null, fallbackUsed: false, regen: false, elapsedMs: 0 }]);
    expect(rec.fallbackSteps).toBeUndefined();
    expect(rec.result).toBe('pass');
    expect(computeTotals([rec]).pickups).toEqual({ real: 0, fallback: 0, held: 1 });
  });

  it('a STRICT pickUp (no fallback) of an item the pack already holds is a no-op: no locate, no pickUp call, recorded held (Catacombs return step, 2026-12-20)', async () => {
    const strictSteps = (wcid: number): Action[] => [shard(`navto item ${wcid}`), travelTo(shard(`goto item ${wcid}`)), pickUp(wcid)];
    const held = rig();
    held.w.required = ['s0'];
    held.w.ground.set('5', { kind: 'live', live: true, name: 'Mi Krau-Li\'s Jitte' });
    held.w.override = (line, w) => { if (line === 'assert item 5 >=1') return res('assert-item', 'PASS'); if (line === 'assert step G s0 done') w.done.add('s0'); return undefined; };
    const rec = await runPlan(planOf([stepOf('s0', strictSteps(5), { pickup: true, travel: true })]), held.ports, { retries: 0, strict: true });
    expect(held.agent.calls.filter((c) => c.startsWith('pickUp'))).toEqual([]);
    expect(held.w.sent.some((l) => l.startsWith('locate') || l.startsWith('regen'))).toBe(false);
    expect(rec.steps[0].pickups).toEqual([{ outcome: 'held', reason: null, fallbackUsed: false, regen: false, elapsedMs: expect.any(Number) }]);
    expect(rec.fallbackSteps).toBeUndefined();
    // control: the same plan with nothing in the pack picks the item up
    const empty = rig();
    empty.w.ground.set('5', { kind: 'live', live: true, name: 'Mi Krau-Li\'s Jitte' });
    doneWhenHeld(empty, '5');
    await runPlan(planOf([stepOf('s0', strictSteps(5), { pickup: true, travel: true })]), empty.ports, { retries: 0, strict: true });
    expect(empty.agent.calls.filter((c) => c.startsWith('pickUp'))).toEqual(["pickUp Mi Krau-Li's Jitte"]);
  });

  it('a strict STAMP pickUp of an item already held still runs and the missing stamp is diagnosed (nostamp), not skipped as held', async () => {
    const r = rig();
    r.w.required = ['s0'];
    r.w.ground.set('5', { kind: 'live', live: true, name: 'Mi Krau-Li\'s Jitte' });
    r.w.override = (line) => { if (line === 'assert item 5 >=1') return res('assert-item', 'PASS'); return undefined; };
    const stamped: Action[] = [shard('navto item 5'), travelTo(shard('goto item 5')), pickUp(5, { expectStamp: 'Q' })];
    const rec = await runPlan(planOf([stepOf('s0', stamped, { pickup: true, travel: true })]), r.ports, { retries: 0, strict: true });
    expect(r.agent.calls.filter((c) => c.startsWith('pickUp'))).toHaveLength(1);
    expect(rec.steps[0].pickups?.[0]).toMatchObject({ outcome: 'fallback' });
    expect(rec.steps[0].pickups?.some((x) => x.outcome === 'held')).toBe(false);
    expect(rec.result).toBe('fail');
  });

  it('the held check comes AFTER the plan\'s own wait, and a wait before the group is kept', async () => {
    const r = rig();
    r.w.required = ['s0'];
    r.w.override = (line, w) => { if (line === 'assert item 5 >=1') return res('assert-item', 'PASS'); if (line === 'assert step G s0 done') w.done.add('s0'); return undefined; };
    await runPlan(planOf([stepOf('s0', [{ kind: 'wait', ms: 5000 }, ...itemSteps(5)], { pickup: true })]), r.ports, { retries: 0 });
    expect(r.w.now).toBeGreaterThanOrEqual(5000);
    expect(r.w.sent.some((l) => l.startsWith('navto'))).toBe(false);
  });

  it('the item lies on the ground (live): locate, then pickUp; recorded real, no regen, no second walk', async () => {
    const r = rig();
    r.w.ground.set('5', { kind: 'live', live: true, name: 'A torn note' });
    doneWhenHeld(r, '5');
    const rec = await runPlan(planOf([stepOf('s0', itemSteps(5, { name: 'A note' }), { pickup: true })]), r.ports, { retries: 0 });
    expect(r.w.sent.filter((l) => l.startsWith('locate'))).toEqual(['locate item 5']);
    expect(r.w.sent.some((l) => l.startsWith('regen'))).toBe(false);
    expect(r.agent.calls).toEqual(['travel', 'pickUp A torn note']); // the name locate-item reported wins over the plan's
    expect(rec.steps[0].pickups).toEqual([{ outcome: 'real', reason: null, fallbackUsed: false, regen: false, elapsedMs: expect.any(Number) }]);
    expect(rec.fallbackSteps).toBeUndefined();
    expect(computeTotals([rec]).pickups).toEqual({ real: 1, fallback: 0, held: 0 });
  });

  it('a generator item not on the ground: regen once, locate again, walk to it again (navto + travel), then pickUp', async () => {
    const r = rig();
    r.w.ground.set('5', { kind: 'generator', live: false, name: 'Rusty Key' });
    doneWhenHeld(r, '5');
    const rec = await runPlan(planOf([stepOf('s0', itemSteps(5), { pickup: true })]), r.ports, { retries: 0 });
    const verbs = r.w.sent.filter((l) => /^(navto|locate|regen|goto)/.test(l));
    expect(verbs).toEqual(['navto item 5', 'locate item 5', 'regen item 5', 'locate item 5', 'navto item 5']);
    expect(r.agent.calls).toEqual(['travel', 'travel', 'pickUp Rusty Key']);
    expect(rec.steps[0].pickups?.[0]).toMatchObject({ outcome: 'real', regen: true });
    expect(rec.steps[0].travel).toHaveLength(2);
    expect(rec.fallbackSteps).toBeUndefined();
  });

  it('a linked item regens too; with no travel in the plan the second walk is the teleporting goto item', async () => {
    const r = rig();
    r.w.ground.set('5', { kind: 'linked', live: false });
    doneWhenHeld(r, '5');
    await runPlan(planOf([stepOf('s0', [shard('goto item 5'), pickUp(5, { fallback: shard('give 5', true), ifMissing: true })], { pickup: true })]), r.ports, { retries: 0 });
    expect(r.w.sent.filter((l) => /^(navto|locate|regen|goto)/.test(l))).toEqual(['goto item 5', 'locate item 5', 'regen item 5', 'locate item 5', 'goto item 5']);
    expect(r.agent.calls).toEqual(['pickUp Item 5']);
  });

  it('regen refused (nogenerator, notloaded, noprofile, spawnfailed): the fallback give runs, the step is wired, regen is recorded', async () => {
    for (const reason of ['nogenerator', 'notloaded', 'noprofile', 'spawnfailed']) {
      const r = rig();
      r.w.ground.set('5', { kind: 'generator', live: false });
      r.w.required = ['s0'];
      r.w.override = (line, w) => {
        if (line === 'regen item 5') return res('regen-item', 'ERR', reason);
        if (line === 'give 5') w.done.add('s0');
        return undefined;
      };
      const rec = await runPlan(planOf([stepOf('s0', itemSteps(5), { pickup: true })]), r.ports, { retries: 0 });
      expect(rec.result, reason).toBe('wired');
      expect(rec.fallbackSteps, reason).toEqual(['s0']);
      expect(r.w.sent, reason).toContain('give 5');
      expect(r.agent.calls.some((c) => c.startsWith('pickUp')), reason).toBe(false);
      expect(rec.steps[0].pickups?.[0], reason).toMatchObject({ outcome: 'fallback', reason: `regen:${reason}`, fallbackUsed: true, regen: true });
    }
  });

  it('regen runs at most once: still not on the ground after it is a fallback, not a second regen', async () => {
    const r = rig();
    r.w.ground.set('5', { kind: 'generator', live: false });
    r.w.required = ['s0'];
    r.w.override = (line, w) => {
      if (line === 'regen item 5') return res('regen-item', 'OK', null, { spawned: '0', present: '0' });
      if (line === 'give 5') w.done.add('s0');
      return undefined;
    };
    const rec = await runPlan(planOf([stepOf('s0', itemSteps(5), { pickup: true })]), r.ports, { retries: 0 });
    expect(r.w.sent.filter((l) => l === 'regen item 5')).toHaveLength(1);
    expect(rec.steps[0].pickups?.[0]).toMatchObject({ outcome: 'fallback', reason: 'notpresent', regen: true });
    expect(rec.result).toBe('wired');
  });

  it('a plain placement that is not on the ground cannot be respawned: fallback at once, no regen; locate ERR is a fallback too', async () => {
    let r = rig();
    r.w.ground.set('5', { kind: 'plain', live: false });
    r.w.required = ['s0'];
    r.w.override = (line, w) => { if (line === 'give 5') w.done.add('s0'); return undefined; };
    let rec = await runPlan(planOf([stepOf('s0', itemSteps(5), { pickup: true })]), r.ports, { retries: 0 });
    expect(r.w.sent.some((l) => l.startsWith('regen'))).toBe(false);
    expect(rec.steps[0].pickups?.[0]).toMatchObject({ outcome: 'fallback', reason: 'notpresent', regen: false });

    r = rig(); // no ground entry: locate answers ERR noplacement
    r.w.required = ['s0'];
    r.w.override = (line, w) => { if (line === 'give 5') w.done.add('s0'); return undefined; };
    rec = await runPlan(planOf([stepOf('s0', itemSteps(5), { pickup: true })]), r.ports, { retries: 0 });
    expect(rec.steps[0].pickups?.[0]).toMatchObject({ outcome: 'fallback', reason: 'locate:noplacement' });
    expect(rec.result).toBe('wired');
  });

  it('the agent pickup is refused: the fallback runs and the step is wired', async () => {
    const r = rig();
    r.w.ground.set('5', { kind: 'live', live: true });
    r.agent.pickOk = false;
    r.w.required = ['s0'];
    r.w.override = (line, w) => { if (line === 'give 5') w.done.add('s0'); return undefined; };
    const rec = await runPlan(planOf([stepOf('s0', itemSteps(5), { pickup: true })]), r.ports, { retries: 0 });
    expect(rec.steps[0].pickups?.[0]).toMatchObject({ outcome: 'fallback', reason: 'pickup' });
    expect(r.w.sent).toContain('give 5');
    expect(rec).toMatchObject({ result: 'wired', fallbackSteps: ['s0'] });
    expect(computeTotals([rec]).pickups).toEqual({ real: 0, fallback: 1, held: 0 });
  });

  it('the agent pickup THROWS (the daemon answered an error): the fallback runs and the step is wired, as for a refused pickup', async () => {
    const r = rig();
    r.w.ground.set('5', { kind: 'live', live: true });
    r.agent.pickUp = async () => { throw new Error('agent API not loaded'); };
    r.w.required = ['s0'];
    r.w.override = (line, w) => { if (line === 'give 5') w.done.add('s0'); return undefined; };
    const rec = await runPlan(planOf([stepOf('s0', itemSteps(5), { pickup: true })]), r.ports, { retries: 0 });
    expect(rec.steps[0].pickups?.[0]).toMatchObject({ outcome: 'fallback', reason: 'pickup', fallbackUsed: true });
    expect(r.w.sent).toContain('give 5');
    expect(rec).toMatchObject({ result: 'wired', fallbackSteps: ['s0'] });
  });

  it('a pickup that throws a daemon loss still aborts the batch', async () => {
    const r = rig();
    r.w.ground.set('5', { kind: 'live', live: true });
    r.agent.pickUp = async () => { throw new Error('ECONNREFUSED'); };
    await expect(runPlan(planOf([stepOf('s0', itemSteps(5), { pickup: true })]), r.ports, { retries: 0 })).rejects.toThrow(/lost the agent daemon/);
  });

  it('expectStamp: the pickup works and the stamp appears: real, no fallback; the stamp diff is recorded', async () => {
    const r = rig();
    r.w.ground.set('7', { kind: 'live', live: true, name: 'Glowing Shard' });
    r.w.required = ['s0'];
    r.agent.onPickUp = () => { r.w.stamps.set('ShardTaken', 1); r.w.done.add('s0'); };
    const rec = await runPlan(planOf([stepOf('s0', stampSteps(7, 'ShardTaken'), { pickup: true })]), r.ports, { retries: 0 });
    expect(rec.steps[0].pickups?.[0]).toMatchObject({ outcome: 'real' });
    expect(r.w.sent.some((l) => l.startsWith('stamp set'))).toBe(false);
    expect(rec.steps[0].stampDiff).toEqual([{ name: 'ShardTaken', from: null, to: 1 }]);
    expect(rec.fallbackSteps).toBeUndefined();
  });

  it('expectStamp ABSENT after a successful pickup: the stamp-set fallback runs too and the step is wired', async () => {
    const r = rig();
    r.w.ground.set('7', { kind: 'live', live: true, name: 'Glowing Shard', nostamp: true });
    r.w.required = ['s0'];
    r.agent.onPickUp = () => { /* the server stamps nothing: a plain placement */ };
    r.w.override = (line, w) => { if (line === 'stamp set ShardTaken') w.done.add('s0'); return undefined; };
    const rec = await runPlan(planOf([stepOf('s0', stampSteps(7, 'ShardTaken'), { pickup: true })]), r.ports, { retries: 0 });
    expect(r.agent.calls).toContain('pickUp Glowing Shard');
    expect(r.w.sent.filter((l) => l.startsWith('stamp set'))).toEqual(['stamp set ShardTaken']);
    expect(rec.steps[0].pickups?.[0]).toMatchObject({ outcome: 'fallback', reason: 'nostamp:shardtaken', fallbackUsed: true });
    expect(rec.steps[0].actions.some((l) => l.includes('nostamp=1'))).toBe(true);
    expect(rec).toMatchObject({ result: 'wired', fallbackSteps: ['s0'] });
  });

  it('expectStamp already present before and unchanged by the pickup counts as absent (the diff is what proves the pickup wrote it)', async () => {
    const r = rig();
    r.w.ground.set('7', { kind: 'live', live: true });
    r.w.stamps.set('ShardTaken', 1);
    r.w.required = ['s0'];
    r.w.override = (line, w) => { if (line.startsWith('stamp set')) w.done.add('s0'); return undefined; };
    const rec = await runPlan(planOf([stepOf('s0', stampSteps(7, 'ShardTaken'), { pickup: true })]), r.ports, { retries: 0 });
    expect(rec.steps[0].pickups?.[0]).toMatchObject({ outcome: 'fallback', reason: 'nostamp:shardtaken' });
  });

  it('a travel that failed inside a pickup group marks the step wired even when the pickup itself is real', async () => {
    const r = rig();
    r.w.ground.set('5', { kind: 'live', live: true });
    r.agent.travelAnswer = { ok: false, reason: 'timeout' };
    doneWhenHeld(r, '5');
    const rec = await runPlan(planOf([stepOf('s0', itemSteps(5), { pickup: true, travel: true })]), r.ports, { retries: 0 });
    expect(rec.steps[0].travel?.[0]).toMatchObject({ outcome: 'failed', reason: 'timeout' });
    expect(rec.steps[0].pickups?.[0]).toMatchObject({ outcome: 'real' });
    expect(r.w.sent).toContain('goto item 5');
    expect(rec).toMatchObject({ result: 'wired', fallbackSteps: ['s0'] });
  });

  it('a fallback that is absent is a runner failure naming the cause, not a silent pass', async () => {
    const r = rig();
    r.w.ground.set('5', { kind: 'live', live: true });
    r.agent.pickOk = false;
    const rec = await runPlan(planOf([stepOf('s0', [pickUp(5)], { pickup: true })]), r.ports, { retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toContain('has no fallback');
  });

  it('summary.md and report.json carry the totals, and a report without travel or pickups is unchanged', async () => {
    const r = rig();
    r.w.ground.set('5', { kind: 'live', live: true });
    doneWhenHeld(r, '5');
    const rec = await runPlan(planOf([stepOf('s0', itemSteps(5), { pickup: true, travel: true })]), r.ports, { retries: 0 });
    const report = buildReport({ runId: 'r', label: 'l', startedAt: 't', guidesSha: SHA, playbookSha: SHA, clientSha: 'c', character: 'Ch' }, [rec], null, []);
    expect(report.totals.travel).toEqual({ arrived: 1, failed: 0 });
    expect(report.totals.pickups).toEqual({ real: 1, fallback: 0, held: 0 });
    const text = renderSummary(report).join('\n');
    expect(text).toContain('- travel: 1 arrived, 0 failed');
    expect(text).toContain('- pickups: 1 real, 0 fallback');
    const plain = buildReport({ runId: 'r', label: 'l', startedAt: 't', guidesSha: SHA, playbookSha: SHA, clientSha: 'c', character: 'Ch' }, [{ ...rec, steps: [{ ...rec.steps[0], travel: undefined, pickups: undefined }] }], null, []);
    expect('travel' in plain.totals).toBe(false);
    expect('pickups' in plain.totals).toBe(false);
    expect(renderSummary(plain).join('\n')).not.toContain('- travel:');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Placed writers with several copies: the plan's `navto npc W1,W2,..` lets the server pick the copy, the reply's `wcid=` says which

describe('agent give / walkUse with candidates (one writer, several placed copies)', () => {
  const A = 30990;
  const B = 30992;
  const cands = [{ wcid: A, name: 'Sentry' }, { wcid: B, name: 'Sentry' }];
  const give: Action = { kind: 'agent', op: 'give', target: { wcid: A, name: 'Sentry' }, item: { wcid: 29336, name: 'Orb' }, candidates: cands };
  const walkUse: Action = { kind: 'agent', op: 'walkUse', target: { wcid: A, name: 'Sentry' }, candidates: cands };
  const TRAVEL: Action = { kind: 'agent', op: 'travel', timeoutMs: 120000 };
  const plan = (act: Action): Plan => planOf([stepOf('s0', [shard(`navto npc ${A},${B}`), TRAVEL, act], { travel: true })]);
  const navtoReplies = (r: Rig, kv: Record<string, string>): void => {
    r.w.override = (line) => (line.startsWith('navto ') ? res('navto', 'OK', null, kv) : undefined);
  };

  it('the give goes to the copy the navto reply named (the SECOND candidate here), not the first', async () => {
    const r = rig();
    completes(r, 's0');
    navtoReplies(r, { wcid: String(B), name: 'Sentry' });
    const rec = await runPlan(plan(give), r.ports, { retries: 0 });
    expect(rec).toMatchObject({ result: 'pass', classification: null, failure: null });
    expect(r.agent.calls).toEqual(['travel', 'walk Sentry', 'give Orb>Sentry']);
    expect(r.w.sent).toContain(`navto npc ${A},${B}`);
    expect(rec.steps[0].actions.some((l) => l.includes(`picked ${B}`))).toBe(true);
  });

  it('the pick decides the target wcid, not just the name: two copies with different names are told apart', async () => {
    const r = rig();
    completes(r, 's0');
    navtoReplies(r, { wcid: String(B) });
    const named: Action = { ...give, candidates: [{ wcid: A, name: 'Sentry North' }, { wcid: B, name: 'Sentry South' }] } as Action;
    await runPlan(plan(named), r.ports, { retries: 0 });
    expect(r.agent.calls).toEqual(['travel', 'walk Sentry South', 'give Orb>Sentry South']);
  });

  it('a walkUse resolves the same way', async () => {
    const r = rig();
    completes(r, 's0');
    navtoReplies(r, { wcid: String(B) });
    const rec = await runPlan(plan(walkUse), r.ports, { retries: 0 });
    expect(rec.result).toBe('pass');
    expect(r.agent.calls).toEqual(['travel', 'walk Sentry', 'use Sentry']);
  });

  it('a reply with no wcid= fails the step clearly (runner) and never guesses the first candidate', async () => {
    const r = rig();
    completes(r, 's0');
    navtoReplies(r, { name: 'Sentry' });
    const rec = await runPlan(plan(give), r.ports, { retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^navto-no-wcid: .*wcid=.*accepted the list.*fallback:badargs/);
    expect(r.agent.calls).toEqual(['travel']); // walked the route, then refused to act on a guess
  });

  it('a reply naming a wcid that is not a candidate refuses it', async () => {
    const r = rig();
    completes(r, 's0');
    navtoReplies(r, { wcid: '555' });
    const rec = await runPlan(plan(give), r.ports, { retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^navto-wcid-unlisted: .*wcid=555.*30990, 30992/);
    expect(r.agent.calls).toEqual(['travel']);
  });

  it('control: a plain give with no candidates needs no wcid= and acts on its own target', async () => {
    const r = rig();
    completes(r, 's0');
    navtoReplies(r, {});
    const plain: Action = { kind: 'agent', op: 'give', target: { wcid: A, name: 'Sentry' }, item: { wcid: 29336, name: 'Orb' } };
    const rec = await runPlan(plan(plain), r.ports, { retries: 0 });
    expect(rec.result).toBe('pass');
    expect(r.agent.calls).toEqual(['travel', 'walk Sentry', 'give Orb>Sentry']);
  });
});

describe('attempt evidence: records.json, console.txt and travel-trace.jsonl at the end of every attempt', () => {
  /** An evidence port over lists the test fills; `mark()` is the lengths when the attempt starts. */
  function evidenceRig(r: Rig) {
    const consoleLines: string[] = [];
    const traceLines: string[] = [];
    const marks: number[] = [];
    let traceFrom = 0; // the trace stream's own position at the last mark(): PageLog has one sequence for both streams, the fake keeps two
    const evidence: PageEvidence = {
      mark: () => { marks.push(consoleLines.length); traceFrom = traceLines.length; return consoleLines.length; },
      console: (m) => ({ lines: consoleLines.slice(m), dropped: 0 }),
      trace: () => ({ lines: traceLines.slice(traceFrom), dropped: 0 }),
    };
    const saved: Array<{ key: string; files: Record<string, string> }> = [];
    r.ports.evidence = evidence;
    r.ports.saveAttemptFiles = async (key, files) => { saved.push({ key, files }); return `/run/${key}`; };
    return { consoleLines, traceLines, saved, marks };
  }
  const guideOf = async (r: Rig, plan: Plan, o: Parameters<typeof runPlan>[2] = {}) => runPlan(plan, r.ports, { retries: 0, stepMs: 3000, ...o });

  it('a PASSED attempt saves records.json with its steps, the console lines it produced, and its trip trace', async () => {
    const r = rig();
    const e = evidenceRig(r);
    completes(r, 's0');
    r.agent.travel = async () => { e.consoleLines.push('T1 [AC:Agent] [dwAgentTravel] travel: arrived after 12 s'); e.traceLines.push('{"k":"trip","ev":"start","ms":0}'); return { ok: true, text: 'travel arrived after 12.0 s (3 steps)', reason: null, elapsedMs: 12_000 }; };
    e.consoleLines.push('BEFORE the attempt');
    const rec = await guideOf(r, planOf([stepOf('s0', travelSteps(), { travel: true })]));
    expect(rec.result).toBe('pass');
    expect(e.saved).toHaveLength(1);
    expect(e.saved[0]!.key).toBe('G/a1-r1');
    const files = e.saved[0]!.files;
    expect(Object.keys(files).sort()).toEqual(['console.txt', 'records.json', 'travel-trace.jsonl']);
    const records = JSON.parse(files['records.json']!) as { guide: string; result: string; steps: Array<{ id: string }> };
    expect(records).toMatchObject({ guide: 'G', attempt: 1, round: 1, result: 'pass', failure: null });
    expect(records.steps.map((s) => s.id)).toEqual(['s0']);
    expect(files['console.txt']).toBe('T1 [AC:Agent] [dwAgentTravel] travel: arrived after 12 s\n'); // not the line from before the attempt
    expect(files['travel-trace.jsonl']).toBe('{"k":"trip","ev":"start","ms":0}\n');
    expect(r.dumps).toHaveLength(0); // no failure dump for a pass: the evidence files are all it writes
  });

  it('every attempt of a retried guide saves its own files under its own key, and the failed one records why', async () => {
    const r = rig();
    const e = evidenceRig(r);
    let tries = 0;
    r.agent.travel = async () => {
      tries++;
      e.consoleLines.push(`walk stall in attempt ${tries}`);
      return tries === 1 ? { ok: false, text: 'travel failed (stuck) after 5.0 s (1 step): x', reason: 'stuck', elapsedMs: 5000 } : { ok: true, text: 'travel arrived after 1.0 s (1 step)', reason: null, elapsedMs: 1000 };
    };
    completes(r, 's0');
    const rec = await runPlan(planOf([stepOf('s0', travelSteps(), { travel: true })]), r.ports, { retries: 1, stepMs: 3000, strict: true });
    expect(rec).toMatchObject({ result: 'pass', attempt: 2, flaky: true });
    expect(e.saved.map((s) => s.key)).toEqual(['G/a1-r1', 'G/a2-r1']);
    const first = JSON.parse(e.saved[0]!.files['records.json']!) as { result: string; classification: string; failure: { step: string; reason: string }; steps: unknown[] };
    expect(first).toMatchObject({ attempt: 1, result: 'fail', classification: 'strict', failure: { step: 's0' } });
    expect(first.failure.reason).toContain('travel failed (stuck)');
    expect(e.saved[0]!.files['console.txt']).toBe('walk stall in attempt 1\n');
    expect(e.saved[1]!.files['console.txt']).toBe('walk stall in attempt 2\n'); // the second attempt's file does not carry the first one's line
    expect(JSON.parse(e.saved[1]!.files['records.json']!)).toMatchObject({ attempt: 2, result: 'pass' });
  });

  it('a repeated round names its round in the key', async () => {
    const r = rig();
    const e = evidenceRig(r);
    completes(r, 's0');
    await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 0, repeat: 3 });
    expect(e.saved.map((s) => s.key)).toEqual(['G/a1-r3']);
  });

  it('a port without evidence saves records.json alone; a port that cannot save, or that throws, never fails the guide', async () => {
    const r = rig();
    const saved: Array<Record<string, string>> = [];
    r.ports.saveAttemptFiles = async (_k, files) => { saved.push(files); return null; };
    completes(r, 's0');
    expect((await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]))).result).toBe('pass');
    expect(Object.keys(saved[0]!)).toEqual(['records.json']);
    const r2 = rig();
    r2.ports.saveAttemptFiles = async () => { throw new Error('disk full'); };
    completes(r2, 's0');
    expect((await guideOf(r2, planOf([stepOf('s0', [use(1, 'A')])]))).result).toBe('pass');
    const r3 = rig(); // the old port shape (no saveAttemptFiles at all) still runs
    completes(r3, 's0');
    expect((await guideOf(r3, planOf([stepOf('s0', [use(1, 'A')])]))).result).toBe('pass');
  });

  it('a password in a step note or the console never reaches a saved file', async () => {
    const r = rig();
    const e = evidenceRig(r);
    const SECRET = ['fake', 'pw', 'value'].join('-'); // built from pieces: a literal would trip the privacy scan
    e.consoleLines.push(`url ?password=${SECRET}&x=1`);
    completes(r, 's0');
    r.agent.travel = async () => ({ ok: true, text: `travel arrived after 1.0 s (1 step) ?password=${SECRET}`, reason: null, elapsedMs: 1000 });
    await guideOf(r, planOf([stepOf('s0', travelSteps(), { travel: true })]));
    for (const text of Object.values(e.saved[0]!.files)) expect(text).not.toContain(SECRET);
  });

  it('a failure polls the chat once more BEFORE it captures the chat tail, so the tail has the lines that arrived while the travel ran', async () => {
    const r = rig();
    r.w.onDrain = () => { r.w.chat.push('[TEST] navto: you are stuck at the lintel'); };
    const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]));
    expect(rec.result).toBe('fail');
    expect(r.w.drains).toBe(1);
    expect(r.dumps[0]!.chat).toEqual(['chat line', '[TEST] navto: you are stuck at the lintel']);
  });

  it('the failure dump waits 250 ms (the console path\'s settle) before it polls the chat, and a passing attempt waits for nothing', async () => {
    const r = rig();
    const order: string[] = [];
    const sleep = r.ports.sleep!;
    r.ports.sleep = async (ms) => { order.push(`sleep ${ms}`); await sleep(ms); };
    r.w.onDrain = () => { order.push('drain'); };
    await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]));
    expect(order.indexOf('drain')).toBeGreaterThan(0);
    expect(order[order.indexOf('drain') - 1]).toBe('sleep 250');
    const r2 = rig();
    completes(r2, 's0');
    await guideOf(r2, planOf([stepOf('s0', [use(1, 'A')])]));
    expect(r2.w.drains).toBe(0);
  });

  it('a control without drainChat (an older port) still dumps; a drain that throws does not lose the dump', async () => {
    const r = rig();
    r.w.onDrain = () => { throw new Error('chat log vanished'); };
    const rec = await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]));
    expect(rec.result).toBe('fail');
    expect(r.dumps).toHaveLength(1);
    const r2 = rig();
    (r2.w as { drainChat?: unknown }).drainChat = undefined;
    expect((await guideOf(r2, planOf([stepOf('s0', [use(1, 'A')])]))).result).toBe('fail');
    expect(r2.dumps).toHaveLength(1);
  });
});

describe('an action that names its target by wcid aims at that object, not at the nearest of its name', () => {
  // The FacilityHub case: three NPCs named Warden within 6 m of each other; the plan's target is the FARTHEST of them (wcid 42124).
  const WARDEN = 'Warden';
  const world = (extra: Array<{ guid: number; name: string; kind: string; wcid?: number; dist: number; dz?: number; dying?: boolean }> = []) => [
    { guid: 0x80001001, name: WARDEN, kind: 'npc', wcid: 42122, dist: 2.1 },
    { guid: 0x80001002, name: WARDEN, kind: 'npc', wcid: 42123, dist: 4.0 },
    { guid: 0x80001003, name: WARDEN, kind: 'npc', wcid: 42124, dist: 5.8 },
    ...extra,
  ];
  const handIn = (wcid: number): Action => ({ kind: 'agent', op: 'give', target: { wcid, name: WARDEN }, item: { wcid: 84, name: 'Orb' } });

  /** A name resolves to the NEAREST of that name (AgentApi.resolve's rule); a `#guid` to that object. The step is done only when the wcid-42124 Warden was the recipient. */
  function nameBlindWorld(r: Rig, list: ReturnType<typeof world> | null): void {
    if (list !== null) r.agent.objectsNear = async () => list;
    r.w.required = ['s0'];
    r.agent.onAct = (_k, name) => {
      const to = name.split('>')[1] ?? name;
      const hit = to.startsWith('#') ? (list ?? []).find((o) => o.guid === parseInt(to.slice(1), 16)) : [...(list ?? [])].filter((o) => o.name === to).sort((a, b) => a.dist - b.dist)[0];
      if (hit === undefined || hit.wcid === 42124 || list === null) r.w.done.add('s0');
    };
  }

  it('MAIN: three same-named Wardens, the target wcid is the farthest: walk and give go to its guid, and the trace says by wcid', async () => {
    const r = rig();
    nameBlindWorld(r, world());
    const rec = await runPlan(planOf([stepOf('s0', [handIn(42124)])]), r.ports, { retries: 0, stepMs: 2000 });
    expect(r.agent.calls).toEqual(['walk #80001003', 'give Orb>#80001003']);
    expect(rec.result).toBe('pass');
    const trace = rec.steps[0].actions.find((l) => l.startsWith('give Orb -> '));
    expect(trace).toBeDefined();
    expect(trace).toContain('#80001003');
    expect(trace).toContain('wcid=42124');
    expect(trace).toContain('"Warden"');
    expect(trace).toContain('5.8 m');
    expect(trace).toContain('by wcid');
    expect(trace).not.toContain('fallback');
  });

  it('MAIN, use: a walkUse of the farthest wcid goes to its guid too', async () => {
    const r = rig();
    nameBlindWorld(r, world());
    const rec = await runPlan(planOf([stepOf('s0', [use(42124, WARDEN)])]), r.ports, { retries: 0, stepMs: 2000 });
    expect(r.agent.calls).toEqual(['walk #80001003', 'use #80001003']);
    expect(rec.steps[0].actions.find((l) => l.startsWith('use -> '))).toContain('by wcid');
  });

  it('the nearest of several objects with the SAME wcid wins, and a dying one is passed over for a live one', async () => {
    const r = rig();
    nameBlindWorld(r, world([{ guid: 0x80001009, name: WARDEN, kind: 'npc', wcid: 42124, dist: 3.0, dying: true }, { guid: 0x8000100a, name: WARDEN, kind: 'npc', wcid: 42124, dist: 9.5 }]));
    await runPlan(planOf([stepOf('s0', [handIn(42124)])]), r.ports, { retries: 0, stepMs: 2000 });
    expect(r.agent.calls).toEqual(['walk #80001003', 'give Orb>#80001003']);
  });

  it('CONTROL name fallback: no visible object has the wcid -> the name is used, and the trace says so', async () => {
    const r = rig();
    nameBlindWorld(r, world());
    r.w.done.add('s0'); // the name-blind act cannot tell; this control reads the calls and the trace, not the verdict
    const rec = await runPlan(planOf([stepOf('s0', [handIn(99999)])], {}), r.ports, { retries: 0, stepMs: 2000 });
    expect(r.agent.calls.slice(0, 2)).toEqual(['walk Warden', 'give Orb>Warden']);
    const trace = rec.steps[0].actions.find((l) => l.startsWith('give Orb -> '));
    expect(trace).toContain('by name fallback');
    expect(trace).toContain('no visible object has wcid 99999');
    expect(trace).toContain('wcid=99999');
  });

  it('CONTROL no wcid on the plan (0) behaves as before: by name, no list asked, the trace says the plan carries none', async () => {
    const r = rig();
    let asked = 0;
    nameBlindWorld(r, world());
    const list = r.agent.objectsNear!;
    r.agent.objectsNear = async () => { asked++; return list(); };
    const rec = await runPlan(planOf([stepOf('s0', [handIn(0)])]), r.ports, { retries: 0, stepMs: 2000 });
    expect(asked).toBe(0);
    expect(r.agent.calls.slice(0, 2)).toEqual(['walk Warden', 'give Orb>Warden']);
    expect(rec.steps[0].actions.find((l) => l.startsWith('give Orb -> '))).toContain('the plan carries no wcid');
  });

  it('CONTROL a port that cannot list objects (an older page) behaves as before', async () => {
    const r = rig();
    nameBlindWorld(r, null);
    const rec = await runPlan(planOf([stepOf('s0', [handIn(42124)])]), r.ports, { retries: 0, stepMs: 2000 });
    expect(rec.result).toBe('pass');
    expect(r.agent.calls).toEqual(['walk Warden', 'give Orb>Warden']);
    expect(rec.steps[0].actions.find((l) => l.startsWith('give Orb -> '))).toContain('the port cannot list objects');
  });

  it('a wcid out of view before the walk is resolved after it: the walk goes by name, the give by guid', async () => {
    const r = rig();
    let walked = false;
    const visible = world();
    nameBlindWorld(r, visible);
    r.agent.objectsNear = async () => (walked ? visible : visible.filter((o) => o.wcid !== 42124));
    const walkTo = r.agent.walkTo;
    r.agent.walkTo = async (t: string) => { const a = await walkTo(t); walked = true; return a; };
    const rec = await runPlan(planOf([stepOf('s0', [handIn(42124)])]), r.ports, { retries: 0, stepMs: 2000 });
    expect(r.agent.calls).toEqual(['walk Warden', 'give Orb>#80001003']);
    expect(rec.result).toBe('pass');
  });

  it('a list that throws is data, not a failure: the name is used and the trace carries the error', async () => {
    const r = rig();
    nameBlindWorld(r, world());
    r.agent.objectsNear = async () => { throw new Error('observe unavailable'); };
    r.w.done.add('s0');
    const rec = await runPlan(planOf([stepOf('s0', [handIn(42124)])]), r.ports, { retries: 0, stepMs: 2000 });
    expect(r.agent.calls.slice(0, 2)).toEqual(['walk Warden', 'give Orb>Warden']);
    expect(rec.steps[0].actions.find((l) => l.startsWith('give Orb -> '))).toContain('observe unavailable');
  });

  const walkFlag = (r: Rig): { walked: () => boolean } => {
    let walked = false;
    const walkTo = r.agent.walkTo;
    r.agent.walkTo = async (t: string) => { const a = await walkTo(t); walked = true; return a; };
    return { walked: () => walked };
  };

  it('F2: the post-walk list is empty: the step still acts on the pre-walk guid, and the trace says it was kept', async () => {
    const r = rig();
    const visible = world();
    nameBlindWorld(r, visible);
    const f = walkFlag(r);
    r.agent.objectsNear = async () => (f.walked() ? [] : visible);
    const rec = await runPlan(planOf([stepOf('s0', [handIn(42124)])]), r.ports, { retries: 0, stepMs: 2000 });
    expect(r.agent.calls).toEqual(['walk #80001003', 'give Orb>#80001003']);
    expect(rec.result).toBe('pass');
    expect(rec.steps[0].actions.find((l) => l.startsWith('give Orb -> '))).toContain('kept pre-walk guid');
  });

  it('F3: a nearer object of the same wcid appears after the walk: the step still acts on the one it walked to', async () => {
    const r = rig();
    const before = world();
    const after = world([{ guid: 0x8000100b, name: WARDEN, kind: 'npc', wcid: 42124, dist: 0.5 }]);
    nameBlindWorld(r, after);
    const f = walkFlag(r);
    r.agent.objectsNear = async () => (f.walked() ? after : before);
    const rec = await runPlan(planOf([stepOf('s0', [handIn(42124)])]), r.ports, { retries: 0, stepMs: 2000 });
    expect(r.agent.calls).toEqual(['walk #80001003', 'give Orb>#80001003']);
    expect(rec.steps[0].actions.find((l) => l.startsWith('give Orb -> '))).toContain('kept pre-walk guid');
  });

  it('F2 control: the walked-to object is dying after the walk, or gone from a non-empty list: the act moves to the live one of that wcid', async () => {
    const extra = { guid: 0x8000100c, name: WARDEN, kind: 'npc', wcid: 42124, dist: 3 };
    for (const afterList of [
      world([extra]).map((o) => (o.guid === 0x80001003 ? { ...o, dying: true } : o)),
      world([extra]).filter((o) => o.guid !== 0x80001003),
    ]) {
      const r = rig();
      nameBlindWorld(r, world());
      const f = walkFlag(r);
      r.agent.objectsNear = async () => (f.walked() ? afterList : world());
      await runPlan(planOf([stepOf('s0', [handIn(42124)])]), r.ports, { retries: 0, stepMs: 2000 });
      expect(r.agent.calls.slice(0, 2)).toEqual(['walk #80001003', 'give Orb>#8000100c']);
    }
  });

  it('F4: another floor does not win on horizontal distance: the same-floor object of the wcid is picked by 3D distance', async () => {
    const r = rig();
    nameBlindWorld(r, [
      { guid: 0x80002001, name: WARDEN, kind: 'npc', wcid: 42124, dist: 1.0, dz: 6.0 },
      { guid: 0x80002002, name: WARDEN, kind: 'npc', wcid: 42124, dist: 4.0, dz: 0.2 },
    ]);
    r.w.done.add('s0');
    await runPlan(planOf([stepOf('s0', [handIn(42124)])]), r.ports, { retries: 0, stepMs: 2000 });
    expect(r.agent.calls).toEqual(['walk #80002002', 'give Orb>#80002002']);
  });

  it('F5: every object of the wcid in view is dying: the name is used, and the trace says why', async () => {
    const r = rig();
    nameBlindWorld(r, [{ guid: 0x80003001, name: WARDEN, kind: 'npc', wcid: 42124, dist: 2, dying: true }]);
    r.w.done.add('s0');
    const rec = await runPlan(planOf([stepOf('s0', [handIn(42124)])]), r.ports, { retries: 0, stepMs: 2000 });
    expect(r.agent.calls.slice(0, 2)).toEqual(['walk Warden', 'give Orb>Warden']);
    const trace = rec.steps[0].actions.find((l) => l.startsWith('give Orb -> '));
    expect(trace).toContain('by name fallback');
    expect(trace).toContain('is dying');
  });

  it('F6: no agent daemon (the list answers undefined): the name is used and the trace says "no agent daemon"', async () => {
    const r = rig();
    nameBlindWorld(r, world());
    r.agent.objectsNear = async () => undefined;
    r.w.done.add('s0');
    const rec = await runPlan(planOf([stepOf('s0', [handIn(42124)])]), r.ports, { retries: 0, stepMs: 2000 });
    expect(r.agent.calls.slice(0, 2)).toEqual(['walk Warden', 'give Orb>Warden']);
    expect(rec.steps[0].actions.find((l) => l.startsWith('give Orb -> '))).toContain('no agent daemon');
  });

  it('objectsOf: the observe answer as the port list: guid, name, kind, dist, and the wcid only when the page sent a real one', () => {
    expect(objectsOf({ nearby: [
      { guid: 1, name: 'Warden', kind: 'npc', wcid: 42124, dist: 5.8 },
      { guid: 2, name: 'Warden', kind: 'npc', dist: 2.1 },
      { guid: 3, name: 'Rat', kind: 'monster', wcid: 0, dist: 3, dying: true },
      { guid: 4, name: 'No distance', kind: 'npc', wcid: 7 },
    ] })).toEqual([
      { guid: 1, name: 'Warden', kind: 'npc', dist: 5.8, wcid: 42124 },
      { guid: 2, name: 'Warden', kind: 'npc', dist: 2.1 },
      { guid: 3, name: 'Rat', kind: 'monster', dist: 3, dying: true },
    ]);
    expect(objectsOf(null)).toEqual([]);
  });
});

describe('walk trace wiring: the step and attempt watches the executor calls', () => {
  it('stepWatch begins and ends around every step (also one that fails), and attemptWatch starts with the evidence mark and ends when the attempt saves', async () => {
    const r = rig();
    const calls: string[] = [];
    r.ports.stepWatch = { begin: (l) => calls.push(`begin ${l}`), end: () => calls.push('end') };
    r.ports.attemptWatch = { start: (k, m) => calls.push(`attempt ${k} ${m}`), end: () => calls.push('attempt-end') };
    r.ports.evidence = { mark: () => 7, console: () => ({ lines: [], dropped: 0 }), trace: () => ({ lines: [], dropped: 0 }) };
    r.ports.saveAttemptFiles = async () => '/x';
    completes(r, 's0');
    const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 0, stepMs: 3000 });
    expect(rec.result).toBe('pass');
    expect(calls).toEqual(['attempt G/a1-r1 7', 'begin s0', 'end', 'attempt-end']);
  });

  it('a death in a failed setup keeps the reason setup gave, which no step record holds', async () => {
    const r = rig();
    r.ports.agent.deathMark = async () => 41;
    r.ports.agent.diedSince = async () => true;
    r.ports.agent.equip = async (item: string) => ({ ok: false, text: `not equipped: ${item}: You are not skilled enough to use that!` });
    const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 0, stepMs: 3000, kitEquip: [{ wcid: 1, name: 'X' }] });
    expect(rec.failure?.reason).toMatch(/^died: the character died during this attempt, at step setup; the step reported: equip X: /);
  });

  it('a run cut off in a step still writes records.json for the attempt (the real flush, on a port that reads deaths)', async () => {
    const r = rig();
    const written: Array<Record<string, string>> = [];
    const evidence = { mark: () => 7, console: () => ({ lines: [], dropped: 0 }), trace: () => ({ lines: [], dropped: 0 }) };
    const flush = new AttemptFlush({ evidence, console: false, write: (_key, files) => { written.push(files); } });
    r.ports.evidence = evidence;
    r.ports.attemptWatch = flush;
    r.ports.saveAttemptFiles = async () => '/x';
    r.ports.agent.deathMark = async () => 41;
    r.ports.agent.diedSince = async () => false;
    r.ports.stepWatch = { begin: () => undefined, end: () => { flush.flushPartial('the run reached its time limit'); } };
    completes(r, 's0');
    await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 0, stepMs: 3000 });
    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0]!['records.json'] ?? 'null')).toMatchObject({ result: 'unfinished', failure: { reason: 'the run reached its time limit' } });
  });

  it('a failure after a death in the attempt says the character died, not what the step read', async () => {
    const run = async (died: boolean) => {
      const r = rig();
      r.ports.agent.deathMark = async () => 41;
      r.ports.agent.diedSince = async (mark) => died && mark === 41;
      return runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 0, stepMs: 3000 });
    };
    const dead = await run(true);
    expect(dead).toMatchObject({ result: 'fail', classification: 'content' });
    expect(dead.failure?.reason).toMatch(/^died: the character died during this attempt, at step s0;/);
    expect(dead.steps[0].actions.join('\n')).toMatch(/before the death was read, the step reported: /);
    const alive = await run(false);
    expect(alive.result).toBe('fail');
    expect(alive.failure?.reason).not.toMatch(/died/);
  });

  it('attemptWatch is handed the records of the attempt in flight: its steps, actions and notes so far', async () => {
    const r = rig();
    let records: ((why: string) => string) | undefined;
    let cut = '';
    r.ports.attemptWatch = { start: (_k, _m, f) => { records = f; }, end: () => undefined };
    r.ports.evidence = { mark: () => 7, console: () => ({ lines: [], dropped: 0 }), trace: () => ({ lines: [], dropped: 0 }) };
    r.ports.saveAttemptFiles = async () => '/x';
    r.ports.stepWatch = { begin: () => undefined, end: () => { cut = records!('the run reached its time limit'); } };
    completes(r, 's0');
    await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 0, stepMs: 3000 });
    const got = JSON.parse(cut) as { result: string; failure: { reason: string }; steps: Array<{ id: string; actions: unknown[] }> };
    expect(got).toMatchObject({ result: 'unfinished', failure: { reason: 'the run reached its time limit' } });
    expect(got.steps.map((s) => s.id)).toEqual(['s0']);
    expect(got.steps[0].actions.length).toBeGreaterThan(0);
  });

  it('a step that throws still ends its watch', async () => {
    const r = rig();
    const calls: string[] = [];
    r.ports.stepWatch = { begin: (l) => calls.push(`begin ${l}`), end: () => calls.push('end') };
    r.agent.throwOn = 'walk';
    const rec = await runPlan(planOf([stepOf('s0', [use(1, 'A')])]), r.ports, { retries: 0, stepMs: 3000 });
    expect(rec.result).not.toBe('pass');
    expect(calls).toEqual(['begin s0', 'end']);
  });
});
