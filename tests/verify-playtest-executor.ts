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
  chainSetup, checkServer, defaultGuideTimeoutMs, diffStamps, ifMissingAssertArgs, mergeDiffs, parseStampList, runBatch, runChain, runPlan,
  type BatchOptions, type ChainSpec, type ExecPorts,
} from '../tools/playtest/executor.ts';
import type { Action, Plan, PlannedStep } from '../tools/playtest/planner.ts';
import { buildReport, renderSummary, writeReport, type GuideRecord } from '../tools/playtest/report.ts';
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

  private rules(verb: string, a: string[]): ShardResult {
    switch (verb) {
      case 'ping': return res('ping', 'OK', null, { v: '1', guides: this.guides, ...(this.guidesSha === undefined ? {} : { guidesSha: this.guidesSha }), ...(this.guidesDir === undefined ? {} : { guidesDir: this.guidesDir }) });
      case 'reset':
        if (a[0] === 'quests') { this.done.clear(); this.tracked = 'none'; return res('reset-quests', 'OK'); }
        this.inv.clear();
        return res('reset-inv', 'OK');
      case 'track': this.tracked = a[0]; return res('track', 'OK', null, { guide: a[0] });
      case 'goto': return res(`goto-${a[0]}`, 'OK');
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
  throwOn: string | null = null;
  walks = 0;
  walkTo = async (t: string) => { this.calls.push(`walk ${t}`); if (this.throwOn === 'walk') throw new Error('boom'); const ok = this.walkOk(this.walks++, t); return { ok, text: ok ? 'arrived' : 'no path' }; };
  use = async (t: string) => this.act('use', t);
  give = async (i: string, t: string) => this.act('give', `${i}>${t}`);
  attack = async (t: string) => this.act('attack', t);
  waitChat = async () => ({ ok: true, text: '' });
  private async act(kind: string, name: string) {
    this.calls.push(`${kind} ${name}`);
    if (this.throwOn === kind) throw new Error('daemon exploded');
    const ok = this.actOk(kind);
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
    expect((await guideOf(r, planOf([stepOf('s0', [use(1, 'A')])]), { readStamps: () => null })).classification).toBe('content');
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
    expect(r.w.sent.filter((l) => l === 'assert step G s0 done')).toHaveLength(1);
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
