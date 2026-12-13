/**
 * The quest-playtest executor: runs a planner `Plan` live. Shard verbs go through ShardControl (ACE's `/test` commands, WaffleACE #2657 and its
 * follow-up), agent operations through the ac-agent tools (AgentPort), and every wait goes through an injected clock, so tests drive it with fakes.
 *
 * Per guide: setup actions, then per step `pre` assertion, actions, and a poll of the `post` assertion until it holds or the step timeout passes; a
 * `manual` step's post is deferred until the step it names has completed; finally `assert guide <id> complete`. A guide that holds is `pass` only when
 * the plan's mode is `full` (every required step real or kill); with any shortcut it is `wired` (owner ruling). See report.ts for the record.
 *
 * Failure classification (each is also pinned by a test):
 *   setup       a setup action failed (reset, requires, give, goto), or a `pre` assertion found the step already done
 *   guide-data  nothing runnable (a planner gap, a plan with no live step), `unknownstep`/`unknownguide`/`noplacement`/`noweenie` from the shard,
 *               a track refused as `locked`, a shard-only step whose post stayed FAIL, or an NPC wrote stamps the guide never reads
 *   content     the agent's action succeeded, no stamp the guide reads was written, and the post assertion stays FAIL; a kill credit that did not
 *               complete its step; the chain did not track the next guide
 *   runner      an exception, an agent tool error, stuck walking after a re-teleport, or the guide timeout
 *   env         the server did not answer a command (but still answers a ping), PEND that never cleared, a track refused as `outofseason` or `notinarea`
 * A server that answers neither the command nor a ping, a closed `/test` gate and a page that cannot send chat abort the whole batch (`AbortBatch`):
 * the report names the guide it was on and `--resume` runs it again.
 *
 * Soft deadlines: the guide timeout is checked between operations and cancels the shard polls; an agent tool that never returns is bounded by its own
 * tool timeout and the run deadline of the CLI, not by the guide timeout.
 */
import { describeResult, SenderUnavailable, ShardTimeout } from './shard-control.ts';
import type { ShardControl, ShardResult } from './shard-control.ts';
import type { AgentPort } from './runner-core.ts';
import { EXIT, redactSecrets } from './runner-core.ts';
import { describeAction } from './planner.ts';
import type { Action, Assertion, Plan, PlannedStep, Target } from './planner.ts';
import { recordKey, writeFailureFiles } from './report.ts';
import type { Classification, FailureInfo, GuideRecord, GuideResult, Report, StampDiffEntry, StepRecord } from './report.ts';

// ------------------------------------------------------------------------------------------------------------------------------------ ports

export interface ExecPorts {
  control: Pick<ShardControl, 'call' | 'until' | 'recentChat'>;
  agent: AgentPort;
  /**
   * Save the screenshot, chat tail and failure text under `key` (`<guideId>/a<attempt>-r<round>`, unique per attempt and round, so a retry never
   * overwrites the first attempt's evidence; the CLI aims it at `<run dir>/<key>/`). `detail` and `chat` arrive already passed through redactSecrets.
   * Returns the directory or null.
   */
  dumpFailure(key: string, step: string, detail: string, chat: string[]): Promise<string | null>;
  log(line: string): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

export interface ExecOptions {
  /** How long one assertion is polled (ms). Default 90 s. */
  stepMs?: number;
  /** The whole guide's budget (ms). Default `defaultGuideTimeoutMs(plan)`. */
  guideTimeoutMs?: number;
  /** Full retries after a failed guide, each with fresh setup. Default 1. */
  retries?: number;
  /** PEND replies (placements still loading) are retried this often, `pendDelayMs` apart. Defaults 5 and 1500. */
  pendRetries?: number;
  pendDelayMs?: number;
  /** Failed walks before a step counts as stuck. Default 6. */
  walkTries?: number;
  /** The stamps a step's condition reads (lowercase or not), or null when unknown: used to tell content from guide-data. */
  readStamps?: (guideId: string, stepId: string) => string[] | null;
  /** Display names the server reported (`name=` on goto npc, give, spawn), by wcid; shared across guides so they are learned once. */
  names?: Map<string, string>;
  /** First attempt only: replaces the plan's setup (chain mode). */
  setupOverride?: Action[];
  /** The stamps the guide's own NPCs write (see run-data.ts gateStampReader): erased in the setup of a plain guide and of a chain's first guide, so a rerun starts clean. */
  gateStamps?: (guideId: string) => string[];
  /** Every stamp a guide's own conditions read (steps, complete, requires), lowercase or not: a chain retry of a later guide must not erase what an EARLIER guide of the chain needs. */
  guideReads?: (guideId: string) => string[];
  /** Runs after `assert guide <id> complete` held (chain mode); it adds the record of what it did with `a.record` (also when it throws). A throw fails the guide. */
  afterFinal?: (a: AttemptApi) => Promise<void>;
  /** The round, when the run repeats the selection. */
  repeat?: number;
}

export const DEFAULT_STEP_MS = 90_000;
export const DEFAULT_WALK_TRIES = 6;
const PING_MS = 8000;

/** `min(1800, 120 + 90 * actions)` seconds, in ms, where actions counts the setup and every step's actions. */
export function defaultGuideTimeoutMs(plan: Plan): number {
  const n = plan.setup.length + plan.steps.reduce((k, s) => k + s.actions.length, 0);
  return Math.min(1800, 120 + 90 * n) * 1000;
}

// ----------------------------------------------------------------------------------------------------------------------------------- errors

/** The whole batch must stop: the server or the page is gone, or the gate is closed. */
export class AbortBatch extends Error {
  constructor(readonly kind: 'env' | 'setup', message: string) { super(redactSecrets(message)); this.name = 'AbortBatch'; }
}

class GuideFailure extends Error {
  /** Every failure message passes through redactSecrets here: it ends up in report.json, summary.md, failure.txt and the console. */
  constructor(readonly step: string, readonly classification: Classification | null, message: string, readonly result: 'fail' | 'skipped' = 'fail') { super(redactSecrets(message)); }
}

class StuckWalking extends Error {}

const GUIDE_DATA_REASONS: ReadonlySet<string> = new Set(['noplacement', 'unknownstep', 'unknownguide', 'unknownset', 'noweenie', 'badtype', 'badindex']);

/**
 * A refused `track`, and what it makes of the guide. `locked` right after the plan's own setup is a FAIL (guide-data: the plan did not satisfy the
 * guide's `requires`, never retried), so a planner regression cannot turn a whole run into quiet skips; the others are skips (not this guide's fault
 * or not runnable now): `unknownguide` guide-data, `outofseason` and `notinarea` env.
 */
export const TRACK_REFUSALS: Readonly<Record<string, { cls: Classification; result: 'fail' | 'skipped' }>> = {
  locked: { cls: 'guide-data', result: 'fail' },
  unknownguide: { cls: 'guide-data', result: 'skipped' },
  outofseason: { cls: 'env', result: 'skipped' },
  notinarea: { cls: 'env', result: 'skipped' },
};

/** Agent errors that mean the daemon or page is gone rather than that one action failed. */
const DAEMON_LOSS = /ECONNREFUSED|ECONNRESET|EPIPE|no daemon|daemon (?:is )?(?:not running|gone|exited|died)|browser has been closed|Target (?:page, context or browser )?has been closed/i;

// ----------------------------------------------------------------------------------------------------------------------------- stamp lists

/** `name:count,name:count` as the server sends it (values are percent-decoded before this sees them, so a name holding a literal comma or colon is not representable). */
export function parseStampList(list: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const item of list.split(',')) {
    if (item === '') continue;
    const i = item.lastIndexOf(':');
    const n = i < 0 ? NaN : Number(item.slice(i + 1));
    if (i <= 0 || !Number.isFinite(n)) continue;
    out.set(item.slice(0, i), n);
  }
  return out;
}

export function diffStamps(before: ReadonlyMap<string, number>, after: ReadonlyMap<string, number>): StampDiffEntry[] {
  const out: StampDiffEntry[] = [];
  for (const [name, to] of after) {
    const from = before.get(name);
    if (from === undefined) out.push({ name, from: null, to });
    else if (from !== to) out.push({ name, from, to });
  }
  for (const [name, from] of before) if (!after.has(name)) out.push({ name, from, to: null });
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Fold a later diff into an earlier one: the first `from` and the last `to` per stamp, dropping a stamp that ended where it started. */
export function mergeDiffs(a: StampDiffEntry[], b: StampDiffEntry[]): StampDiffEntry[] {
  const m = new Map<string, StampDiffEntry>(a.map((e) => [e.name, e]));
  for (const e of b) {
    const prev = m.get(e.name);
    m.set(e.name, prev ? { name: e.name, from: prev.from, to: e.to } : e);
  }
  return [...m.values()].filter((e) => e.from !== e.to).sort((x, y) => x.name.localeCompare(y.name));
}

/** The comparator form ACE parses: `assert item <wcid> >=n` (`give <wcid> [n]` -> `[ '<wcid>', '>=n' ]`). Null for any other verb. */
export function ifMissingAssertArgs(verb: string): (string)[] | null {
  const t = verb.trim().split(/\s+/);
  if (t[0] !== 'give' || t.length < 2 || t.length > 3) return null;
  return ['item', t[1], `>=${t[2] ?? '1'}`];
}

function assertArgs(a: Assertion): string[] | null {
  if (a.kind === 'step') return ['step', a.guideId, a.stepId, a.state];
  if (a.kind === 'guide') return ['guide', a.guideId, a.state];
  return null;
}

// ------------------------------------------------------------------------------------------------------------------------------- server check

export type ServerCheck = { ok: true; guidesSha: string | null; warning: string | null } | { ok: false; message: string };

/**
 * `/test ping` before the first guide: the gate must be open, the server must have guides loaded, and its `guidesSha=` (the fingerprint of the quest-guides
 * folder it loaded, WaffleACE #2664; `none` when the catalog did not come from a folder) must equal the playbook's. Strict by default: a missing key or a
 * `none` is a failure unless `allowUnknownSha`. A mismatch names `guidesDir=` (the folder the server loaded), where a stale copy would show.
 */
export async function checkServer(control: Pick<ShardControl, 'call'>, playbookSha: string, allowUnknownSha = false): Promise<ServerCheck> {
  let r: ShardResult;
  try {
    r = await control.call('ping', [], { timeoutMs: PING_MS });
  } catch (e) {
    if (e instanceof SenderUnavailable) return { ok: false, message: `cannot send /test lines: ${e.message}` };
    if (e instanceof ShardTimeout) return { ok: false, message: `no reply to /test ping: the server has no /test command (WaffleACE #2657), the character is not Developer access, or the chat line never reached it. ${e.message}` };
    throw e;
  }
  if (r.status === 'ERR' && r.reason === 'disabled') return { ok: false, message: 'the /test gate is CLOSED: both the shard bool autotest_commands_enabled and Config.js Server.AutoTestCommandsAllowed=true are needed, and the character must have Developer access' };
  if (r.status !== 'OK') return { ok: false, message: `/test ping answered ${describeResult(r)}` };
  if (r.kv.guides !== undefined && Number(r.kv.guides) === 0) return { ok: false, message: 'the server has no quest guides loaded (guides=0): its content folder lacks Content/quest-guides, so every guide would answer unknownguide' };
  const sha = r.kv.guidesSha;
  const dir = r.kv.guidesDir && r.kv.guidesDir !== 'none' ? r.kv.guidesDir : null;
  if (sha === undefined || sha === 'none') {
    if (!allowUnknownSha) return { ok: false, message: `the server reports no guidesSha (ping: ${describeResult(r)}), so the playbook (${playbookSha}) cannot be matched to what it loaded; pass --allow-unknown-sha to run anyway` };
    return { ok: true, guidesSha: null, warning: `the server reports no guidesSha: the playbook (${playbookSha}) is NOT verified against what the server loaded` };
  }
  if (sha.toLowerCase() !== playbookSha.toLowerCase()) {
    return {
      ok: false,
      message: `guides mismatch: the server loaded guidesSha=${sha}${dir ? ` from ${dir}` : ''} but the playbook is ${playbookSha}. Export the playbook from the same ACE checkout the server runs; a stale Content copy next to the server executable (bin/.../Content/quest-guides) is a possible cause`,
    };
  }
  return { ok: true, guidesSha: sha, warning: null };
}

// ------------------------------------------------------------------------------------------------------------------------------- one attempt

/** What `afterFinal` (chain mode) may do while the attempt is still running. */
export interface AttemptApi {
  /** Send a shard verb (`goto step G S`); throws the same failures a step action would. */
  sh(verb: string, label: string): Promise<ShardResult>;
  /** Poll `assert <args>` until PASS or `timeoutMs`; returns the last reply. */
  until(args: string[], timeoutMs: number, label: string): Promise<ShardResult>;
  /** Add a record to the guide's steps (the chain hand-over does, whether it holds or fails). */
  record(rec: StepRecord): void;
  readonly stepMs: number;
}

interface Outcome {
  result: GuideResult;
  classification: Classification | null;
  failure: FailureInfo | null;
  steps: StepRecord[];
  ms: number;
  latchedBy: string | null;
}

interface Deferred {
  rec: StepRecord;
  stepId: string;
  until: string | null;
}

class Attempt implements AttemptApi {
  readonly steps: StepRecord[] = [];
  private readonly deferred: Deferred[] = [];
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly deadline: number;
  private readonly names: Map<string, string>;
  private lastGotoName: string | null = null;
  readonly stepMs: number;
  private readonly walkTries: number;
  private current: StepRecord | null = null;
  private inSetup = false;
  /** Index (in plan.steps) of the latest step that read done before its turn (an effect the planner does not model), and its id. */
  private latchedUpTo = -1;
  latchedBy: string | null = null;

  constructor(readonly plan: Plan, private readonly ports: ExecPorts, private readonly o: ExecOptions, private readonly setup: Action[]) {
    this.sleep = ports.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.now = ports.now ?? Date.now;
    this.deadline = this.now() + (o.guideTimeoutMs ?? defaultGuideTimeoutMs(plan));
    this.names = o.names ?? new Map();
    this.stepMs = o.stepMs ?? DEFAULT_STEP_MS;
    this.walkTries = o.walkTries ?? DEFAULT_WALK_TRIES;
  }

  private log(line: string): void { this.ports.log(redactSecrets(`[run] ${this.plan.guideId} ${line}`)); }

  private timedOut = (): boolean => this.now() > this.deadline;

  private checkDeadline(label: string): void {
    if (this.timedOut()) throw new GuideFailure(label, 'runner', `guide timeout (${Math.round((this.o.guideTimeoutMs ?? defaultGuideTimeoutMs(this.plan)) / 1000)} s) passed`);
  }

  /** Run a shard call; a timeout is checked against a ping: no ping answer either means the server is gone (abort), otherwise this one command is lost (env). */
  private async guard<T>(label: string, what: string, fn: () => Promise<T>): Promise<T> {
    this.checkDeadline(label);
    try {
      return await fn();
    } catch (e) {
      if (e instanceof SenderUnavailable) throw new AbortBatch('setup', `cannot send /test lines: ${e.message}`);
      if (e instanceof ShardTimeout) {
        const alive = await this.ports.control.call('ping', [], { timeoutMs: PING_MS }).then(() => true, () => false);
        if (!alive) throw new AbortBatch('env', `lost the server: no reply to "${what}" or to a following ping`);
        throw new GuideFailure(label, 'env', `no reply to ${what}: ${e.message}`);
      }
      if (e instanceof Error && e.message === 'cancelled') this.checkDeadline(label);
      throw e;
    }
  }

  private shardCall(label: string, verb: string, args: string[]): Promise<ShardResult> {
    return this.guard(label, [verb, ...args].join(' '), () => this.ports.control.call(verb, args, {
      pendRetries: this.o.pendRetries ?? 5, pendDelayMs: this.o.pendDelayMs ?? 1500, cancelled: this.timedOut,
    }));
  }

  until(args: string[], timeoutMs: number, label: string): Promise<ShardResult> {
    // An ERR (unknownstep, unknownguide) is final: polling it for the whole timeout only floods the chat. PEND is not final (the cache warms), so it keeps polling.
    return this.guard(label, `assert ${args.join(' ')}`, () => this.ports.control.until('assert', args, { timeoutMs, cancelled: this.timedOut, stopOn: ['ERR'] }));
  }

  record(rec: StepRecord): void { this.steps.push(rec); }

  /** The classification of an assert reply that is not PASS and not FAIL: PEND is env (the server is not ready to answer), an ERR reason names guide-data or runner. */
  private notAnswer(label: string, what: string, r: ShardResult): GuideFailure | null {
    if (r.status === 'PEND') return new GuideFailure(label, 'env', `${what}: ${describeResult(r)} (the server's quest rows are still loading); not a verdict on the guide`);
    if (r.status === 'ERR') return new GuideFailure(label, r.reason !== null && GUIDE_DATA_REASONS.has(r.reason) ? 'guide-data' : 'runner', `${what}: ${describeResult(r)}`);
    return null;
  }

  async sh(verb: string, label: string): Promise<ShardResult> {
    const toks = verb.trim().split(/\s+/);
    const r = await this.shardCall(label, toks[0], toks.slice(1));
    if (r.verb === 'gate' && r.status === 'ERR') throw new AbortBatch('setup', `the /test gate closed mid-run (${describeResult(r)})`);
    if (toks[0] === 'track') {
      const refusal = r.status === 'ERR' && r.reason !== null ? TRACK_REFUSALS[r.reason] : undefined;
      if (refusal !== undefined) throw new GuideFailure(label, refusal.cls, `track refused: ${describeResult(r)}`, refusal.result);
    }
    this.learnName(toks, r);
    if (r.status === 'OK' || r.status === 'PASS') return r;
    if (r.status === 'PEND') throw new GuideFailure(label, 'env', `${verb}: still PEND after ${this.o.pendRetries ?? 5} retries (placements not loaded)`);
    const cls: Classification = r.reason !== null && GUIDE_DATA_REASONS.has(r.reason) ? 'guide-data' : this.inSetup ? 'setup' : 'runner';
    throw new GuideFailure(label, cls, `${verb}: ${describeResult(r)}`);
  }

  private learnName(toks: string[], r: ShardResult): void {
    const name = r.kv.name;
    if (!name) return;
    if (toks[0] === 'goto' && toks[1] === 'npc' && toks[2]) this.names.set(toks[2], name);
    else if (toks[0] === 'goto' && toks[1] === 'step') this.lastGotoName = name;
    else if ((toks[0] === 'give' || toks[0] === 'spawn') && toks[1]) this.names.set(toks[1], name);
  }

  private nameOf(t: Target, allowGoto: boolean): string {
    return this.names.get(String(t.wcid)) ?? t.name ?? (allowGoto ? this.lastGotoName : null) ?? String(t.wcid);
  }

  private async stamps(): Promise<Map<string, number> | null> {
    try {
      const r = await this.ports.control.call('snapshot', ['stamps'], { cancelled: this.timedOut });
      return r.status === 'OK' ? parseStampList(r.kv.stamps ?? '') : null;
    } catch { return null; }
  }

  // ------------------------------------------------------------------------------------------------------------------------------- actions

  private note(rec: StepRecord | null, line: string): void { if (rec) rec.actions.push(redactSecrets(line)); }

  private async runShard(a: Extract<Action, { kind: 'shard' }>, label: string, rec: StepRecord | null): Promise<void> {
    if (a.ifMissing) {
      const args = ifMissingAssertArgs(a.verb);
      if (args === null) throw new GuideFailure(label, 'runner', `ifMissing action is not a give: ${a.verb}`);
      const held = await this.shardCall(label, 'assert', args);
      if (held.status === 'PASS') { this.note(rec, `${describeAction(a)} => skipped (already held)`); return; }
    }
    const r = await this.sh(a.verb, label);
    this.note(rec, `${describeAction(a)} => ${describeResult(r)}`);
  }

  /** Walk to `name` and run `act`, up to `walkTries` times. All tries ending in a failed walk is StuckWalking; a failed act is a runner failure. */
  private async reach(label: string, name: string, what: string, act: () => Promise<{ ok: boolean; text: string }>): Promise<string> {
    let failedWalks = 0;
    let last = '';
    for (let i = 0; i < this.walkTries; i++) {
      this.checkDeadline(label);
      const w = await this.agentCall(() => this.ports.agent.walkTo(name));
      if (!w.ok) { failedWalks++; last = `walk_to ${name}: ${w.text}`; await this.sleep(2000); continue; }
      const r = await this.agentCall(act);
      if (r.ok) return r.text.slice(0, 160);
      last = `${what}: ${r.text}`;
      await this.sleep(2000);
    }
    if (failedWalks === this.walkTries) throw new StuckWalking(`${failedWalks} failed walks to ${name}; last: ${last.slice(0, 200)}`);
    throw new GuideFailure(label, 'runner', `${what} did not succeed after ${this.walkTries} tries; last: ${last.slice(0, 300)}`);
  }

  private async agentCall(fn: () => Promise<{ ok: boolean; text: string }>): Promise<{ ok: boolean; text: string }> {
    try {
      const r = await fn();
      // A tool that answers "no daemon" instead of throwing is the same loss: abort, do not fail every later guide one by one.
      if (!r.ok && DAEMON_LOSS.test(r.text)) throw new AbortBatch('env', `lost the agent daemon or page: ${r.text.slice(0, 200)}`);
      return r;
    } catch (e) {
      if (e instanceof AbortBatch) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      if (DAEMON_LOSS.test(msg)) throw new AbortBatch('env', `lost the agent daemon or page: ${msg.slice(0, 200)}`);
      throw e;
    }
  }

  private async runAgent(a: Extract<Action, { kind: 'agent' }>, label: string, rec: StepRecord): Promise<void> {
    // travel / pickUp are planned only with the planner's travel / pickups options; the executor port for them is a later task.
    if (a.op === 'travel' || a.op === 'pickUp') throw new GuideFailure(label, 'runner', `agent ${a.op} is not implemented in the executor yet`);
    const target = this.nameOf(a.target, true);
    const ag = this.ports.agent;
    // Snapshot stamps around the action so a step records what its agent action wrote (and a failure can say who wrote what).
    const before = await this.stamps();
    try {
      let text: string;
      switch (a.op) {
        case 'walkUse': text = await this.reach(label, target, `use ${target}`, () => ag.use(target)); break;
        case 'give': {
          const item = a.item ? this.nameOf(a.item, false) : String(a.target.wcid);
          text = await this.reach(label, target, `give ${item} to ${target}`, () => ag.give(item, target));
          break;
        }
        case 'useItem': {
          const r = await this.agentCall(() => ag.use(target));
          if (!r.ok) throw new GuideFailure(label, 'runner', `use ${target}: ${r.text.slice(0, 300)}`);
          text = r.text.slice(0, 160);
          break;
        }
        case 'attack': {
          const r = await this.agentCall(() => ag.attack(target));
          if (!r.ok) throw new GuideFailure(label, 'runner', `attack ${target}: ${r.text.slice(0, 300)}`);
          text = r.text.slice(0, 160);
          break;
        }
      }
      this.note(rec, `${describeAction(a)} => ok: ${text}`);
    } finally {
      const after = before === null ? null : await this.stamps();
      if (before !== null && after !== null) rec.stampDiff = mergeDiffs(rec.stampDiff, diffStamps(before, after));
    }
  }

  // ---------------------------------------------------------------------------------------------------------------------------------- steps

  // TODO(executor port): the stuck-walk retry below scans for a shard `goto ` before the stuck agent action. A travel plan has none (the goto is the
  // `fallback` of the `travel` action), so it throws "no goto to retry from"; the port must also look inside `travel` fallbacks.
  private async runActions(step: PlannedStep, rec: StepRecord): Promise<void> {
    let reteleported = false;
    for (let i = 0; i < step.actions.length; i++) {
      const a = step.actions[i];
      this.checkDeadline(step.id);
      if (a.kind === 'wait') { this.note(rec, describeAction(a)); await this.sleep(a.ms); continue; }
      if (a.kind === 'shard') { await this.runShard(a, step.id, rec); continue; }
      try {
        await this.runAgent(a, step.id, rec);
      } catch (e) {
        if (!(e instanceof StuckWalking)) throw e;
        // Stuck: put the character back with the step's own goto and try the agent action once more.
        let g = -1;
        for (let j = i - 1; j >= 0 && g < 0; j--) { const b = step.actions[j]; if (b.kind === 'shard' && b.verb.startsWith('goto ')) g = j; }
        if (reteleported || g < 0) throw new GuideFailure(step.id, 'runner', `stuck walking${reteleported ? ' again after a re-teleport' : ' and the step has no goto to retry from'}: ${e.message}`);
        reteleported = true;
        this.log(`step ${step.id}: stuck walking, re-teleporting with "${(step.actions[g] as { verb: string }).verb}"`);
        this.note(rec, `stuck walking: re-teleport`);
        await this.runShard(step.actions[g] as Extract<Action, { kind: 'shard' }>, step.id, rec);
        await this.sleep(2000);
        i--; // the same agent action again
      }
    }
  }

  /** The post assertion stayed FAIL (or errored): whose problem is it? */
  private postFailure(guideId: string, step: PlannedStep, rec: StepRecord, r: ShardResult): GuideFailure {
    const what = `assert step ${step.id} done: ${describeResult(r)} after ${Math.round(this.stepMs / 1000)} s`;
    const unanswered = this.notAnswer(step.id, `assert step ${step.id} done`, r);
    if (unanswered) return unanswered;
    const agentRan = step.actions.some((a) => a.kind === 'agent');
    if (!agentRan) return new GuideFailure(step.id, step.mode === 'kill' ? 'content' : 'guide-data', `${what}; the shard actions all succeeded, so the plan and the guide disagree about what completes this step`);
    const read = this.o.readStamps?.(guideId, step.id) ?? null;
    const lowered = read === null ? null : new Set(read.map((s) => s.toLowerCase()));
    if (lowered !== null && rec.stampDiff.length > 0 && rec.stampDiff.every((d) => !lowered.has(d.name.toLowerCase()))) {
      return new GuideFailure(step.id, 'guide-data', `${what}; the agent's action wrote ${rec.stampDiff.map((d) => d.name).join(', ')} but this step reads ${[...lowered].join(', ') || 'no stamp'}`);
    }
    return new GuideFailure(step.id, 'content', `${what}; the agent's action succeeded but no stamp this step reads was written`);
  }

  private async runStep(step: PlannedStep): Promise<void> {
    const t0 = this.now();
    const rec: StepRecord = { id: step.id, mode: step.mode, pre: 'none', post: 'none', actions: [], stampDiff: [], ms: 0 };
    this.steps.push(rec);
    this.current = rec;
    this.lastGotoName = null;
    try {
      if (step.mode === 'skip') {
        if (step.post.kind === 'deferred') { rec.post = 'deferred-pending'; this.deferred.push({ rec, stepId: step.id, until: step.post.until }); }
        return;
      }
      if (step.mode === 'gap') throw new GuideFailure(step.id, 'guide-data', `planner gap: ${step.note ?? 'no way to complete this step'}`);
      this.log(`step ${step.id} (${step.mode}) ...`);
      const pre = assertArgs(step.pre);
      const at = this.plan.steps.indexOf(step);
      if (pre !== null && at <= this.latchedUpTo) {
        rec.pre = 'latched';
        rec.latchedBy = this.latchedBy ?? undefined;
      } else if (pre !== null) {
        const r = await this.shardCall(step.id, 'assert', pre);
        const unanswered = this.notAnswer(step.id, 'pre assertion', r);
        if (unanswered) { rec.pre = 'fail'; throw unanswered; }
        rec.pre = r.status === 'PASS' ? 'pass' : 'fail';
        if (r.status !== 'PASS') {
          const latcher = await this.findLatch(step, at);
          if (latcher === null) throw new GuideFailure(step.id, 'setup', `pre assertion ${describeResult(r)}: the step was already done before its actions and no later step reads done (stale state: the reset did not clear it, or an earlier step finished it)`);
          rec.pre = 'latched';
          rec.latchedBy = latcher.id;
          this.log(`step ${step.id}: latched-unplanned by ${latcher.id}; pre assertions up to it are skipped and the guide can be at best wired`);
        }
      }
      await this.runActions(step, rec);
      const post = assertArgs(step.post);
      if (post !== null) {
        const r = await this.until(post, this.stepMs, step.id);
        rec.post = r.status === 'PASS' ? 'pass' : 'fail';
        if (r.status !== 'PASS') throw this.postFailure(this.plan.guideId, step, rec, r);
      } else if (step.post.kind === 'deferred') {
        rec.post = 'deferred-pending';
        this.deferred.push({ rec, stepId: step.id, until: step.post.until });
      }
    } finally {
      rec.ms = this.now() - t0;
      this.current = null;
    }
    await this.settleDeferred(step.id);
  }

  /**
   * A `pre notdone` failed. The planner does not model the stamps a writer emote writes, so an earlier real action can have latched a later step
   * (README "Step latches": a held required step makes every earlier required step read done). Ask each later required step whether it reads done; the
   * latest one that does is the latcher, and every pre up to it is skipped from here on. Null when nothing later is done (a genuine failure).
   */
  private async findLatch(step: PlannedStep, at: number): Promise<PlannedStep | null> {
    let latest: PlannedStep | null = null;
    for (const j of this.plan.steps.slice(at + 1)) {
      if (j.mode === 'skip' || j.post.kind !== 'step') continue;
      const r = await this.shardCall(step.id, 'assert', ['step', j.post.guideId, j.post.stepId, 'done']);
      // A PEND or ERR answer says nothing about the step: do not read it as "not done" (that would blame stale state), stop and name it.
      const unanswered = this.notAnswer(step.id, `asking whether ${j.id} is done (the pre assertion of ${step.id} failed)`, r);
      if (unanswered) throw unanswered;
      if (r.status === 'PASS') latest = j;
    }
    if (latest !== null) { this.latchedUpTo = this.plan.steps.indexOf(latest); this.latchedBy = latest.id; }
    return latest;
  }

  /** Check the manual steps whose post waited for `done` (a step id, or null for the end of the guide). */
  private async settleDeferred(done: string | null): Promise<void> {
    for (const d of this.deferred.filter((x) => x.until === done && x.rec.post === 'deferred-pending')) {
      const r = await this.until(['step', this.plan.guideId, d.stepId, 'done'], this.stepMs, d.stepId);
      d.rec.post = r.status === 'PASS' ? 'deferred-pass' : 'deferred-fail';
      const unanswered = this.notAnswer(d.stepId, `manual step ${d.stepId}`, r);
      if (unanswered) throw unanswered;
      if (r.status !== 'PASS') throw new GuideFailure(d.stepId, 'content', `manual step ${d.stepId} was not done after ${done === null ? 'the guide completed' : `step ${done}`}: ${describeResult(r)}`);
    }
  }

  // ------------------------------------------------------------------------------------------------------------------------------ the guide

  async run(): Promise<void> {
    const plan = this.plan;
    if (plan.steps.every((s) => s.mode === 'skip')) throw new GuideFailure('plan', 'guide-data', 'nothing to run: the plan has no live step', 'skipped');
    this.log(`setup (${this.setup.length} actions)`);
    this.inSetup = true;
    const setupRec: StepRecord = { id: 'setup', mode: 'real', pre: 'none', post: 'none', actions: [], stampDiff: [], ms: 0 };
    const s0 = this.now();
    try {
      for (const a of this.setup) {
        if (a.kind === 'wait') { await this.sleep(a.ms); continue; }
        if (a.kind === 'agent') throw new GuideFailure('setup', 'runner', `an agent action in setup: ${describeAction(a)}`);
        await this.runShard(a, 'setup', setupRec);
      }
    } finally { setupRec.ms = this.now() - s0; this.inSetup = false; }
    // The setup record is kept only in the log: the report's steps are the plan's steps.
    this.log(`setup ok: ${setupRec.actions.length} actions`);
    for (const step of plan.steps) await this.runStep(step);
    await this.settleDeferred(null);
    const fin = assertArgs(plan.final);
    if (fin !== null) {
      const r = await this.until(fin, this.stepMs, 'final');
      const unanswered = this.notAnswer('final', `assert guide ${plan.guideId} complete`, r);
      if (unanswered) throw unanswered;
      if (r.status !== 'PASS') throw new GuideFailure('final', 'content', `assert guide ${plan.guideId} complete: ${describeResult(r)} after every step held`);
    }
    if (this.o.afterFinal) await this.o.afterFinal(this);
  }
}

// -------------------------------------------------------------------------------------------------------------------------------- failure dump

/** The dump directory key of one attempt: unique per guide, attempt and round. */
export const dumpKey = (guideId: string, attempt: number, round: number | undefined): string => `${guideId}/a${attempt}-r${round ?? 1}`;

async function dumpFailure(plan: Plan, ports: ExecPorts, key: string, step: string, reason: string): Promise<string | null> {
  let dir: string | null = null;
  try { dir = await ports.dumpFailure(key, step, redactSecrets(reason), ports.control.recentChat(80).map(redactSecrets)); } catch { dir = null; }
  if (dir === null) return null;
  const snap = async (args: string[]): Promise<string> => {
    try {
      const r = await ports.control.call('snapshot', args, { timeoutMs: 5000 });
      const list = r.kv.stamps ?? r.kv.items ?? '';
      return r.status === 'OK' ? list.split(',').filter((x) => x !== '').join('\n') : `snapshot ${args.join(' ')} answered ${describeResult(r)}`;
    } catch (e) { return redactSecrets(`snapshot ${args.join(' ')} failed: ${(e as Error).message}`); }
  };
  try { writeFailureFiles(dir, { stamps: await snap(['stamps']), inv: await snap(['inv']), plan }); } catch { /* the dump is best effort */ }
  return dir;
}

// ----------------------------------------------------------------------------------------------------------------------------------- runPlan

async function attemptOnce(plan: Plan, ports: ExecPorts, o: ExecOptions, setup: Action[], attempt: number): Promise<Outcome> {
  const now = ports.now ?? Date.now;
  const t0 = now();
  const a = new Attempt(plan, ports, o, setup);
  const log = (l: string): void => ports.log(redactSecrets(l));
  log(`[run] ${plan.guideId} attempt ${attempt} (plan mode ${plan.mode})`);
  try {
    await a.run();
    const result: GuideResult = plan.mode === 'full' && a.latchedBy === null ? 'pass' : 'wired';
    log(`[run] ${plan.guideId} ${result.toUpperCase()}`);
    return { result, classification: null, failure: null, steps: a.steps, ms: now() - t0, latchedBy: a.latchedBy };
  } catch (e) {
    if (e instanceof AbortBatch) throw e;
    const f = e instanceof GuideFailure
      ? e
      : new GuideFailure(a.steps[a.steps.length - 1]?.id ?? 'setup', 'runner', `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`);
    log(`[run] ${plan.guideId} ${f.result === 'skipped' ? 'SKIPPED' : 'FAILED'} at ${f.step} [${f.classification}]: ${f.message}`);
    const dumpDir = f.result === 'fail' ? await dumpFailure(plan, ports, dumpKey(plan.guideId, attempt, o.repeat), f.step, f.message) : null;
    return { result: f.result, classification: f.classification, failure: { step: f.step, reason: f.message, dumpDir }, steps: a.steps, ms: now() - t0, latchedBy: a.latchedBy };
  }
}

/** `stamp erase <name>` for each of `names`, put right after the plan's `reset inv` (its `reset quests` when it has no `reset inv`); unchanged when it has neither. */
export function withGateErases(setup: Action[], names: readonly string[]): Action[] {
  if (names.length === 0) return setup;
  let at = setup.findIndex((a) => a.kind === 'shard' && a.verb === 'reset inv');
  if (at < 0) at = setup.findIndex((a) => a.kind === 'shard' && a.verb.startsWith('reset quests '));
  if (at < 0) return setup;
  const erases = names.map((n): Action => ({ kind: 'shard', verb: `stamp erase ${n}` }));
  return [...setup.slice(0, at + 1), ...erases, ...setup.slice(at + 1)];
}

/**
 * Run one plan: the attempt, and after a `fail` (not `skipped`, not guide-data, which a rerun cannot change) up to `retries` full retries with the
 * plan's own fresh setup. A guide that holds on a retry is `flaky`. Throws AbortBatch when the batch cannot go on.
 */
export async function runPlan(plan: Plan, ports: ExecPorts, o: ExecOptions = {}): Promise<GuideRecord> {
  const retries = o.retries ?? 1;
  let first: FailureInfo | undefined;
  let total = 0;
  for (let attempt = 1; ; attempt++) {
    const setup = attempt === 1 && o.setupOverride ? o.setupOverride : withGateErases(plan.setup, o.gateStamps?.(plan.guideId) ?? []);
    const out = await attemptOnce(plan, ports, o, setup, attempt);
    total += out.ms;
    const retry = out.result === 'fail' && out.classification !== 'guide-data' && attempt <= retries;
    if (retry) { first ??= out.failure ?? undefined; ports.log(`[run] ${plan.guideId} retrying with fresh setup`); continue; }
    const held = out.result === 'pass' || out.result === 'wired';
    const rec: GuideRecord = {
      id: plan.guideId, tier: plan.tier, mode: plan.mode, attempt, result: out.result, flaky: held && attempt > 1, classification: out.classification, ms: total, steps: out.steps, failure: out.failure,
    };
    if (o.repeat !== undefined && o.repeat > 1) rec.repeat = o.repeat;
    if (rec.flaky && first) rec.firstFailure = first;
    if (out.latchedBy !== null) rec.latchedBy = out.latchedBy;
    return rec;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------- batches

export interface BatchOptions extends ExecOptions {
  playbookSha: string;
  /** Accept a ping whose guidesSha is missing or `none` (default false: the check is strict). */
  allowUnknownSha?: boolean;
  stopOnFail?: boolean;
  /** Run the whole selection this many rounds (default 1). */
  repeat?: number;
  /** A previous report: its guide records stand, and those guides are not run again. */
  resume?: Report | null;
  /** Called as soon as the server check passed, with the guidesSha it reported (null when unknown): the report header takes it, so even a killed run records it. */
  onServerChecked?: (guidesSha: string | null) => void;
  /** True once the run deadline passed: no further guide starts. */
  shouldStop?: () => boolean;
  /** After every guide (and the abort), with the records so far and the ids still to run: the CLI rewrites report.json here. */
  onProgress?: (guides: GuideRecord[], pending: string[], aborted: Report['aborted']) => void;
}

export interface BatchResult {
  guides: GuideRecord[];
  aborted: Report['aborted'];
  /** Ids selected but not run. */
  pending: string[];
  guidesSha: string | null;
  exit: number;
}

/**
 * 2 aborted | 1 a guide failed | 4 (NOTHING_VERIFIED) guides were selected and none held: every one was skipped, so a green exit would say nothing was
 * checked while looking like a pass | 0 otherwise.
 */
export function exitFor(guides: readonly GuideRecord[], aborted: Report['aborted']): number {
  if (aborted) return EXIT.SETUP;
  if (guides.some((g) => g.result === 'fail')) return EXIT.STEP_FAILED;
  if (guides.length > 0 && !guides.some((g) => g.result === 'pass' || g.result === 'wired')) return EXIT.NOTHING_VERIFIED;
  return EXIT.PASS;
}

interface Job { id: string; repeat: number; plan: Plan }

/**
 * Run `plans` (in order, `repeat` rounds), after `checkServer`. A resumed run keeps the previous report's records and skips their guides. Stops at the
 * first failure with `stopOnFail`. An AbortBatch ends the batch with exit 2 and the guide it was on in `aborted`.
 */
export async function runBatch(plans: readonly Plan[], ports: ExecPorts, o: BatchOptions): Promise<BatchResult> {
  const rounds = Math.max(1, o.repeat ?? 1);
  const guides: GuideRecord[] = o.resume ? [...o.resume.guides] : [];
  const done = new Set(guides.map((g) => recordKey(g.id, g.repeat)));
  const jobs: Job[] = [];
  for (let r = 1; r <= rounds; r++) for (const plan of plans) if (!done.has(recordKey(plan.guideId, r))) jobs.push({ id: plan.guideId, repeat: r, plan });
  const pendingOf = (from: number): string[] => jobs.slice(from).map((j) => recordKey(j.id, j.repeat));

  const check = await checkServer(ports.control, o.playbookSha, o.allowUnknownSha ?? false);
  if (!check.ok) {
    const aborted = { guide: null, reason: redactSecrets(check.message) };
    o.onProgress?.(guides, pendingOf(0), aborted);
    return { guides, aborted, pending: pendingOf(0), guidesSha: null, exit: EXIT.SETUP };
  }
  if (check.warning) ports.log(redactSecrets(`[run] WARNING: ${check.warning}`));
  o.onServerChecked?.(check.guidesSha);

  const names = o.names ?? new Map<string, string>();
  let aborted: Report['aborted'] = null;
  let i = 0;
  for (; i < jobs.length; i++) {
    if (o.shouldStop?.()) { aborted = { guide: null, reason: 'the run deadline passed' }; break; }
    const job = jobs[i];
    try {
      const rec = await runPlan(job.plan, ports, { ...o, names, repeat: job.repeat, setupOverride: undefined, afterFinal: undefined });
      guides.push(rec);
      o.onProgress?.(guides, pendingOf(i + 1), null);
      if (o.stopOnFail && rec.result === 'fail') { i++; break; }
    } catch (e) {
      if (!(e instanceof AbortBatch)) throw e;
      aborted = { guide: recordKey(job.id, job.repeat), reason: e.message };
      break;
    }
  }
  const pending = pendingOf(i);
  o.onProgress?.(guides, pending, aborted);
  return { guides, aborted, pending, guidesSha: check.guidesSha, exit: exitFor(guides, aborted) };
}

// ------------------------------------------------------------------------------------------------------------------------------------ chains

/** One link of a chain: the guide, how it hands over to the next, and the next guide's first step (for `leave`). */
export interface ChainLink {
  id: string;
  on: 'leave' | 'complete' | null;
  next: { id: string; step0: string } | null;
}

export interface ChainSpec {
  id: string;
  links: ChainLink[];
}

const CHAIN_TRACK_MS = 30_000;

/**
 * The setup a chain guide runs. The first one resets EVERY listed guide in one `reset quests` and tracks itself (the plan's own setup otherwise); a later
 * one keeps only its prerequisites (`requires`), because the previous guide's hand-over is what must track it, and the test is that it does.
 */
export function chainSetup(plan: Plan, first: boolean, allIds: readonly string[]): Action[] {
  const isLifecycle = (a: Action): boolean => a.kind === 'shard' && /^(reset quests |reset inv$|track |goto step )/.test(a.verb);
  if (!first) return plan.setup.filter((a) => !isLifecycle(a));
  return plan.setup.map((a): Action => (a.kind === 'shard' && a.verb.startsWith('reset quests ') ? { kind: 'shard', verb: `reset quests ${allIds.join(',')}` } : a));
}

/**
 * Run a chain: the guides in order, each from the state the previous one left. After a guide holds, `leave` links walk to the next guide's step 0
 * (`goto step`), and every link asserts `assert tracked <next>`. A guide that fails stops the chain; the rest are recorded `skipped`.
 */
export async function runChain(chain: ChainSpec, plans: ReadonlyMap<string, Plan>, ports: ExecPorts, o: BatchOptions): Promise<BatchResult> {
  const guides: GuideRecord[] = [];
  const ids = chain.links.map((l) => l.id);
  const rounds = Math.max(1, o.repeat ?? 1);
  const keyOf = (id: string, round: number): string => recordKey(id, rounds > 1 ? round : undefined);
  const pendingFrom = (round: number, link: number): string[] => {
    const out: string[] = [];
    for (let r = round; r <= rounds; r++) for (let k = r === round ? link : 0; k < ids.length; k++) out.push(keyOf(ids[k], r));
    return out;
  };
  const check = await checkServer(ports.control, o.playbookSha, o.allowUnknownSha ?? false);
  if (!check.ok) {
    const aborted = { guide: null, reason: redactSecrets(check.message) };
    const pending = pendingFrom(1, 0);
    o.onProgress?.(guides, pending, aborted);
    return { guides, aborted, pending, guidesSha: null, exit: EXIT.SETUP };
  }
  if (check.warning) ports.log(redactSecrets(`[run] WARNING: ${check.warning}`));
  o.onServerChecked?.(check.guidesSha);
  const names = o.names ?? new Map<string, string>();
  let aborted: Report['aborted'] = null;
  let pending: string[] = [];
  for (let round = 1; round <= rounds && aborted === null; round++) {
    const res = await runChainRound(chain, plans, ports, { ...o, names, repeat: rounds > 1 ? round : undefined }, guides, pendingFrom(round + 1, 0));
    aborted = res.aborted;
    pending = res.aborted ? pendingFrom(round, res.stoppedAt) : [];
    if (aborted === null && o.stopOnFail && !roundHeld(guides, round)) {
      pending = pendingFrom(round + 1, 0);
      break;
    }
  }
  o.onProgress?.(guides, pending, aborted);
  return { guides, aborted, pending, guidesSha: check.guidesSha, exit: exitFor(guides, aborted) };
}

/** True when every record of round `round` held (pass or wired). A record with no `repeat` is round 1. */
function roundHeld(guides: readonly GuideRecord[], round: number): boolean {
  const of = guides.filter((g) => (g.repeat ?? 1) === round);
  return of.length > 0 && of.every((g) => g.result === 'pass' || g.result === 'wired');
}

/** One pass over the chain's links, appending to `guides`. Returns the abort (or null) and the link it stopped at. */
async function runChainRound(
  chain: ChainSpec, plans: ReadonlyMap<string, Plan>, ports: ExecPorts, o: BatchOptions, guides: GuideRecord[],
  laterRounds: string[],
): Promise<{ aborted: Report['aborted']; stoppedAt: number }> {
  const ids = chain.links.map((l) => l.id);
  const names = o.names ?? new Map<string, string>();
  // A retry of link i runs the plan's own setup, which would erase the gate stamps of that guide's NPCs mid-chain: leave out every stamp an EARLIER link reads.
  const retryGate = (i: number): BatchOptions['gateStamps'] => {
    const gate = o.gateStamps;
    if (!gate) return undefined;
    const earlier = new Set(chain.links.slice(0, i).flatMap((l) => o.guideReads?.(l.id) ?? []).map((n) => n.toLowerCase()));
    return (id) => gate(id).filter((n) => !earlier.has(n.toLowerCase()));
  };
  let aborted: Report['aborted'] = null;
  let stoppedBy: string | null = null;
  let i = 0;
  for (; i < chain.links.length; i++) {
    const link = chain.links[i];
    const plan = plans.get(link.id);
    if (!plan) throw new Error(`chain ${chain.id}: no plan for ${link.id}`);
    if (stoppedBy !== null) {
      const skipped: GuideRecord = { id: plan.guideId, tier: plan.tier, mode: plan.mode, attempt: 0, result: 'skipped', flaky: false, classification: null, ms: 0, steps: [], failure: { step: 'chain', reason: `chain stopped after ${stoppedBy}`, dumpDir: null } };
      if (o.repeat !== undefined && o.repeat > 1) skipped.repeat = o.repeat;
      guides.push(skipped);
      continue;
    }
    if (o.shouldStop?.()) { aborted = { guide: null, reason: 'the run deadline passed' }; break; }
    const next = link.next;
    const afterFinal = next === null ? undefined : async (a: AttemptApi): Promise<void> => {
      const now = ports.now ?? Date.now;
      const t0 = now();
      const rec: StepRecord = { id: `->${next.id}`, mode: 'real', pre: 'none', post: 'none', actions: [], stampDiff: [], ms: 0 };
      try {
        if (link.on === 'leave') {
          const r = await a.sh(`goto step ${next.id} ${next.step0}`, rec.id);
          rec.actions.push(redactSecrets(`shard goto step ${next.id} ${next.step0} => ${describeResult(r)}`));
        }
        const r = await a.until(['tracked', next.id], CHAIN_TRACK_MS, rec.id);
        rec.post = r.status === 'PASS' ? 'pass' : 'fail';
        if (r.status === 'PEND') throw new GuideFailure(rec.id, 'env', `assert tracked ${next.id}: ${describeResult(r)} (the server's quest rows are still loading)`);
        if (r.status !== 'PASS') throw new GuideFailure(rec.id, 'content', `after ${plan.guideId} (${link.on}) the server tracks something else than ${next.id}: ${describeResult(r)}`);
      } catch (e) {
        if (rec.post === 'none') rec.post = 'fail';
        throw e;
      } finally {
        rec.ms = now() - t0;
        a.record(rec); // kept on failure too: the report shows which hand-over failed and what it did
      }
    };
    try {
      // The first guide of a chain resets every listed guide, so it erases the gate stamps of every listed guide's NPCs too.
      const chainErases = i === 0 && o.gateStamps ? [...new Set(ids.flatMap((id) => o.gateStamps!(id)))].sort() : [];
      const rec = await runPlan(plan, ports, { ...o, names, gateStamps: retryGate(i), setupOverride: withGateErases(chainSetup(plan, i === 0, ids), chainErases), afterFinal });
      guides.push(rec);
      o.onProgress?.(guides, [...ids.slice(i + 1).map((id) => recordKey(id, o.repeat)), ...laterRounds], null);
      if (rec.result !== 'pass' && rec.result !== 'wired') stoppedBy = `${rec.id} (${rec.result})`;
    } catch (e) {
      if (!(e instanceof AbortBatch)) throw e;
      aborted = { guide: recordKey(link.id, o.repeat), reason: e.message };
      break;
    }
  }
  return { aborted, stoppedAt: i };
}
