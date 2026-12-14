/**
 * tools/playtest popups: the executor sweeps the page's dialog policy after every action (tools/playtest/popups.ts), records the dialogs it answered on the
 * step record, and fails a guide `runner` with exactly `modal-left-open:<kind>` when a blocking window stays open past the settle time. Fake shard, fake agent,
 * fake popup port, fake clock: no browser.
 */
import { describe, expect, it } from 'vitest';
import { runPlan, type ExecPorts } from '../tools/playtest/executor.ts';
import type { Action, Plan, PlannedStep } from '../tools/playtest/planner.ts';
import { makePopupPort, MODAL_POLL_MS, MODAL_SETTLE_MS, modalLeftOpenReason, parseDialogRules, type PopupPort, type PopupSweep } from '../tools/playtest/popups.ts';
import { computeTotals, renderSummary, buildReport } from '../tools/playtest/report.ts';
import { wantsDialogPolicy } from '../tools/playtest/run-guides.ts';
import type { ReplyStatus, ShardResult } from '../tools/playtest/shard-control.ts';

const res = (verb: string, status: ReplyStatus, kv: Record<string, string> = {}): ShardResult => ({ seq: 'g1', verb, status, reason: null, kv, lines: [] });

/** A shard where step `s0` becomes done once the agent has used something. */
function rig(sweeps: Array<PopupSweep | Error>) {
  let done = false;
  let now = 0;
  const swept: number[] = [];
  const slept: number[] = [];
  const order: string[] = [];
  const call = async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
    order.push(`shard ${verb} ${args.join(' ')}`.trim());
    if (verb === 'ping') return res('ping', 'OK', { v: '1' });
    if (verb === 'assert' && args[0] === 'step') return res('assert-step', done === (args[3] === 'done') ? 'PASS' : 'FAIL');
    if (verb === 'assert' && args[0] === 'guide') return res('assert-guide', done ? 'PASS' : 'FAIL');
    return res(verb, 'OK');
  };
  const popups: PopupPort = {
    setPolicy: async () => undefined,
    sweep: async () => {
      swept.push(now);
      order.push('sweep');
      const next = sweeps.length > 1 ? sweeps.shift()! : sweeps[0]!;
      if (next instanceof Error) throw next;
      return next;
    },
  };
  const ports: ExecPorts = {
    control: { call, until: async (verb, args) => call(verb, args), recentChat: () => [] },
    agent: {
      walkTo: async () => ({ ok: true, text: 'arrived' }),
      use: async () => { order.push('agent use'); done = true; return { ok: true, text: 'done' }; },
      give: async () => ({ ok: true, text: 'done' }), attack: async () => ({ ok: true, text: 'done' }),
      travel: async () => ({ ok: true, text: 'arrived' }), pickUp: async () => ({ ok: true, text: 'ok' }), waitChat: async () => ({ ok: true, text: '' }), autoplay: async () => ({ ok: true }), loot: async () => ({ ok: true }), scene: async () => null, equip: async () => ({ ok: true, text: '' }), characterSheet: async () => '',
    },
    popups,
    dumpFailure: async () => null,
    log: () => undefined,
    now: () => now,
    sleep: async (ms) => { slept.push(ms); now += ms; },
  };
  return { ports, swept, slept, order };
}

const useAct: Action = { kind: 'agent', op: 'walkUse', target: { wcid: 11, name: 'Edda' } };
const step = (id: string, actions: Action[]): PlannedStep => ({
  id, idx: 0, mode: 'real', optional: false, actions,
  pre: { kind: 'step', guideId: 'G', stepId: id, state: 'notdone' }, post: { kind: 'step', guideId: 'G', stepId: id, state: 'done' },
});
const plan = (): Plan => ({
  guideId: 'G', tier: 'A', mode: 'full', notes: [],
  setup: [{ kind: 'shard', verb: 'reset quests G' }, { kind: 'shard', verb: 'track G' }],
  steps: [step('s0', [useAct])],
  final: { kind: 'guide', guideId: 'G', state: 'complete' },
});

const clean: PopupSweep = { answered: [], modal: null };

describe('the executor sweeps popups after every action', () => {
  it('sweeps after each setup action and around the step\'s action: before it, after it, and after the post assertion', async () => {
    const r = rig([clean]);
    const rec = await runPlan(plan(), r.ports, { retries: 0 });
    expect(rec).toMatchObject({ result: 'pass', classification: null });
    const use = r.order.indexOf('agent use');
    const post = r.order.indexOf('shard assert step G s0 done', use);
    expect(r.order.slice(use, post)).toContain('sweep'); // swept after the action, before the post assertion
    expect(r.order.filter((l) => l === 'sweep').length).toBeGreaterThanOrEqual(5); // 2 setup + before + after the action + after the post
    // The sweep after the post assertion comes after `assert step G s0 done`.
    const lastPost = r.order.lastIndexOf('shard assert step G s0 done');
    expect(r.order.indexOf('sweep', lastPost)).toBeGreaterThan(lastPost);
  });

  it('records the answered dialogs on the step record, text and button, and totals them in the summary', async () => {
    const popup: PopupSweep = { answered: [{ text: 'If you wish to skip   this tutorial, talk to Jonathan.', button: 'OK', why: 'ok-only' }], modal: null };
    const r = rig([clean, clean, clean, popup, clean]); // two setup actions, the step's top sweep, then the sweep after its action
    const rec = await runPlan(plan(), r.ports, { retries: 0 });
    expect(rec.result).toBe('pass');
    const answered = rec.steps.flatMap((s) => s.dialogs ?? []);
    expect(answered).toEqual([{ text: 'If you wish to skip this tutorial, talk to Jonathan.', button: 'OK', why: 'ok-only' }]);
    const t = computeTotals([rec]);
    expect(t.dialogs).toBe(1);
    const summary = renderSummary(buildReport({ runId: 'r', label: 'x', startedAt: 'now', guidesSha: null, playbookSha: 'p', clientSha: 'c', character: 'c' }, [rec], null, [])).join('\n');
    expect(summary).toContain('dialogs answered by the page');
  });

  it('a window still open after the settle time fails the guide runner with exactly modal-left-open:<kind>', async () => {
    const r = rig([{ answered: [], modal: 'confirm' }]);
    const rec = await runPlan(plan(), r.ports, { retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toBe('modal-left-open:confirm');
    expect(rec.failure?.reason).toBe(modalLeftOpenReason('confirm'));
    // It polled for the settle window before giving up: MODAL_SETTLE_MS / MODAL_POLL_MS more sweeps, MODAL_POLL_MS apart.
    expect(r.slept.filter((ms) => ms === MODAL_POLL_MS).length).toBe(MODAL_SETTLE_MS / MODAL_POLL_MS);
  });

  it('every blocking kind keeps its own token', async () => {
    for (const kind of ['popup', 'message', 'confirm', 'dialog', 'book']) {
      const rec = await runPlan(plan(), rig([{ answered: [], modal: kind }]).ports, { retries: 0 });
      expect(rec.failure?.reason, kind).toBe(`modal-left-open:${kind}`);
    }
  });

  it('a window that goes within the settle time is not a failure (a dialog that was closing, the next of a chain)', async () => {
    const r = rig([{ answered: [], modal: 'popup' }, { answered: [], modal: 'popup' }, clean]);
    const rec = await runPlan(plan(), r.ports, { retries: 0 });
    expect(rec).toMatchObject({ result: 'pass', classification: null });
  });

  it('a window open at setup fails the guide at setup, runner, with the same token', async () => {
    const r = rig([{ answered: [], modal: 'message' }]);
    const rec = await runPlan(plan(), r.ports, { retries: 0 });
    expect(rec.failure).toMatchObject({ step: 'setup', reason: 'modal-left-open:message' });
    expect(rec.classification).toBe('runner');
  });

  it('a page that cannot be read (the sweep throws) fails the guide runner, never passes it quietly', async () => {
    const rec = await runPlan(plan(), rig([new Error('page closed')]).ports, { retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toContain('page closed');
  });

  it('without a popup port nothing is swept and the run is as before', async () => {
    const r = rig([clean]);
    delete (r.ports as { popups?: PopupPort }).popups;
    expect(await runPlan(plan(), r.ports, { retries: 0 })).toMatchObject({ result: 'pass' });
    expect(r.order).not.toContain('sweep');
  });
});

describe('dialog rules from a file', () => {
  it('parses an array of { text, button }', () => {
    expect(parseDialogRules([{ text: 'abandon', button: 'Yes' }])).toEqual([{ text: 'abandon', button: 'Yes' }]);
  });
  it('names the rule that is wrong', () => {
    expect(() => parseDialogRules({})).toThrow(/expected an array/);
    expect(() => parseDialogRules([{ text: 'x' }])).toThrow(/rule 0 needs/);
    expect(() => parseDialogRules([{ text: 'ok', button: 'Yes' }, { text: '(', button: 'Yes' }])).toThrow(/rule 1: bad regex/);
  });
});

/** A page whose `evaluate` runs the callback against a stub `window` (what Playwright does in the page). */
function fakeEvalPage(agent: unknown) {
  return {
    evaluate: async <R, A>(fn: (arg: A) => R, arg: A): Promise<R> => {
      const saved = (globalThis as { window?: unknown }).window;
      (globalThis as { window?: unknown }).window = { __acAgent: agent };
      try { return fn(arg); } finally { (globalThis as { window?: unknown }).window = saved; }
    },
  };
}

describe('makePopupPort: the page shim', () => {
  it('setPolicy hands the rules to __acAgent.dwDialogPolicy, and sweep returns dwPopupSweep\'s answer', async () => {
    const got: unknown[] = [];
    const agent = {
      dwDialogPolicy: (r: unknown) => { got.push(r); return { ok: true }; },
      dwPopupSweep: () => ({ answered: [{ text: 'hi', button: 'OK', why: 'ok-only' }], modal: 'popup' }),
    };
    const port = makePopupPort(fakeEvalPage(agent));
    await port.setPolicy([{ text: 'x', button: 'Yes' }]);
    expect(got).toEqual([[{ text: 'x', button: 'Yes' }]]);
    expect(await port.sweep()).toEqual({ answered: [{ text: 'hi', button: 'OK', why: 'ok-only' }], modal: 'popup' });
  });
  it('a page without the policy (no __acAgent, or no dwDialogPolicy): setPolicy throws a clear error, sweep reports nothing open', async () => {
    for (const agent of [undefined, {}]) {
      const port = makePopupPort(fakeEvalPage(agent));
      await expect(port.setPolicy([])).rejects.toThrow(/no dialog policy/);
      expect(await port.sweep()).toEqual({ answered: [], modal: null });
    }
  });
  it('a refusal from the page (a bad rule) is an Error naming it', async () => {
    const port = makePopupPort(fakeEvalPage({ dwDialogPolicy: () => ({ ok: false, message: 'dialog rule 0: bad regex' }) }));
    await expect(port.setPolicy([{ text: '(', button: 'Yes' }])).rejects.toThrow(/dialog rule 0: bad regex/);
  });
});

describe('the run sets the policy only when asked', () => {
  it('--dialog-rules and --strict ask; nothing else does', () => {
    expect(wantsDialogPolicy({ dialogRules: null, strict: false })).toBe(false);
    expect(wantsDialogPolicy({ dialogRules: 'rules.json', strict: false })).toBe(true);
    expect(wantsDialogPolicy({ dialogRules: null, strict: true })).toBe(true);
  });
});
