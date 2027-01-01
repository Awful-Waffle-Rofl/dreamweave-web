/**
 * Release check: the pure part of tools/playtest/release-check.ts. Types of a case, the client a case drives, the runner (status rules,
 * restores, time limits), line matching and the report. Nothing here opens a browser or talks to a server: the live side is ./client.ts,
 * and tests/verify-release-check.ts drives this file with fakes. How to add a case: docs/agent-play.md, "Release check".
 */
import type { AgentPort } from '../runner-core.ts';
import { OpenFailed, type OpenNote } from './open.ts';

export type Role = 'staff' | 'plain';
export type Status = 'pass' | 'fail' | 'blocked';

/** A character a case asks for with more than its role. */
export interface ClientSpec {
  role: Role;
  /** The case's own name for it (`ctx.client(as)`). Default: `staff`, `staff2`, `plain`, `plain2`, ... in the order listed. */
  as?: string;
  /** At least this level (plain only, at most 275). */
  level?: number;
  /** At most this level (plain only): a ready-made character above it is passed over, and a new one is made when none is left. */
  maxLevel?: number;
  /** A mule (plain only, level 50 or below). */
  mule?: boolean;
  /** A character made for this case, never a ready-made one (plain only): for a check of what a new character starts with. */
  fresh?: boolean;
  /** Sworn to the client with this `as`, which is listed earlier. */
  allegianceWith?: string;
}
export type ClientNeed = Role | ClientSpec;
export type ResolvedSpec = ClientSpec & { as: string };

/** Every need as a named spec, checked. A wrong need is a fault of the case, so it throws Blocked. */
export function resolveSpecs(needs: readonly ClientNeed[]): ResolvedSpec[] {
  const out: ResolvedSpec[] = [];
  for (const n of needs) {
    const spec: ClientSpec = typeof n === 'string' ? { role: n } : n;
    const nth = out.filter((s) => s.role === spec.role).length + 1;
    const as = spec.as ?? (nth === 1 ? spec.role : `${spec.role}${nth}`);
    if (out.some((s) => s.as === as)) throw new Blocked(`two clients of the case are named ${as}`);
    if (spec.role === 'staff' && (spec.level !== undefined || spec.mule)) throw new Blocked(`${as}: only a plain client takes a level or mule option`);
    if (spec.level !== undefined && (!Number.isInteger(spec.level) || spec.level < 1 || spec.level > 275)) throw new Blocked(`${as}: level ${spec.level} is not 1-275`);
    if (spec.maxLevel !== undefined && (spec.role === 'staff' || spec.maxLevel < (spec.level ?? 1))) throw new Blocked(`${as}: maxLevel ${spec.maxLevel} fits no plain character`);
    if (spec.mule && (spec.level ?? 1) > 50) throw new Blocked(`${as}: a mule is made at level 50 or below`);
    if (spec.allegianceWith !== undefined && !out.some((s) => s.as === spec.allegianceWith)) throw new Blocked(`${as}: allegianceWith ${spec.allegianceWith} is not a client listed before it`);
    out.push({ ...spec, as });
  }
  if (out.some((s) => s.level !== undefined || s.mule) && !out.some((s) => s.role === 'staff')) throw new Blocked('a level or mule option needs a staff client in the case');
  return out;
}

export interface Check { label: string; state: Status; evidence: string }

export interface Dialog { text: string; buttons: string[] }
export interface Item { guid: number; name: string; wcid?: number; stack?: number; where: string }
export interface Self { guid: number; name: string; level: number; cell: number; dead: boolean; combatMode: string }

/** What the live side (./client.ts) gives for one logged-in character. */
export interface ClientPort {
  /** What it took to open this client, when it took more than one try; taken by the first case that gets the client. */
  openNotes?: OpenNote[];
  role: Role;
  name: string;
  /** Set when the character was handed out ready-made: what it already is, so nothing is done to it again. */
  ready?: { level: number; mule: boolean };
  /** Set by `logOut`: nothing is left to reset, and the tab is closed at the end of the case, a staff one too. */
  gone?: boolean;
  /** walkTo / use / give / useOn / appraise / equip and the rest of the playtest's agent port. */
  agent: AgentPort;
  /** The newest page event: `linesSince(mark)` gives the chat that came after it. */
  mark(): Promise<number>;
  linesSince(mark: number): Promise<string[]>;
  /** One line of chat, a `/` or `@` command included. */
  sendRaw(text: string): Promise<void>;
  self(): Promise<Self>;
  inventory(): Promise<Item[]>;
  dialogs(): Promise<Dialog[]>;
  press(button: string): Promise<boolean>;
  /** Run a JavaScript expression (or an async IIFE) in the page: DOM reads and the rest of `window.__acAgent`. */
  evaluate<T>(js: string): Promise<T>;
  screenshot(path: string): Promise<void>;
}

export interface Clock { now(): number; sleep(ms: number): Promise<void> }
export const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** A case that cannot reach its starting point throws this: the case ends `blocked`, never `fail` or `pass`. */
export class Blocked extends Error {
  constructor(reason: string) { super(reason); this.name = 'Blocked'; }
}

export interface SendOptions {
  /** Stop collecting as soon as a line matches. */
  until?: RegExp;
  /** Longest wait (default 8000 ms). */
  timeoutMs?: number;
  /** Without `until`: stop once lines have arrived and none for this long (default 1200 ms). */
  quietMs?: number;
}

const POLL_MS = 250;

/** A chat line without its channel: the page gives "(system) 1/3 Take ...", and every check reads the line itself. */
export const unprefixed = (line: string): string => line.replace(/^\([\w-]+\)\s+/, '');

/** A ClientPort with the waiting built on top. `alive` throws once the case's time is up, so an abandoned case stops driving the game. */
export class ReleaseClient {
  constructor(private readonly port: ClientPort, private readonly clock: Clock = realClock, private readonly alive: () => void = () => {}, readonly as: string = port.role) {}

  get role(): Role { return this.port.role; }
  get name(): string { return this.port.name; }
  get raw(): ClientPort { return this.port; }

  get agent(): AgentPort {
    const alive = this.alive;
    const inner = this.port.agent;
    return new Proxy(inner, { get: (t, p) => { const v = Reflect.get(t, p) as unknown; return typeof v === 'function' ? (...a: unknown[]) => { alive(); return (v as (...x: unknown[]) => unknown).apply(t, a); } : v; } });
  }

  mark(): Promise<number> { this.alive(); return this.port.mark(); }
  /** Chat since `mark`, channel prefixes removed: the one place, for every reader. */
  linesSince(mark: number): Promise<string[]> { this.alive(); return this.lines(mark); }
  private async lines(mark: number): Promise<string[]> { return (await this.port.linesSince(mark)).map(unprefixed); }
  self(): Promise<Self> { this.alive(); return this.port.self(); }
  inventory(): Promise<Item[]> { this.alive(); return this.port.inventory(); }
  dialogs(): Promise<Dialog[]> { this.alive(); return this.port.dialogs(); }
  evaluate<T>(js: string): Promise<T> { this.alive(); return this.port.evaluate<T>(js); }
  sleep(ms: number): Promise<void> { this.alive(); return this.clock.sleep(ms); }

  /** Log the character out for good (to character select). A later case that asks for this client gets a new one. */
  async logOut(): Promise<void> {
    this.alive();
    // Rejected when the character is already out; the screen below is what counts.
    await this.port.evaluate('window.__acAgent.logout()').catch(() => undefined);
    this.port.gone = true;
    const out = await this.waitFor(async () => (await this.port.evaluate<string>('String(window.__ac?.gameUI?.uiManager?.currentScreen)')) === 'character-select', 40_000);
    if (out === null) throw new Error(`${this.name} did not reach character select`);
  }

  /** The case logged this character out. */
  get loggedOut(): boolean { return this.port.gone === true; }

  /** How many of `wcid` the character holds, stacks added up. */
  async count(wcid: number): Promise<number> { return countWcid(await this.inventory(), wcid); }

  /** Poll `probe` until it gives something (not null / undefined / false) or the time runs out (null). */
  async waitFor<T>(probe: () => Promise<T | null | undefined | false>, timeoutMs: number): Promise<T | null> {
    const end = this.clock.now() + timeoutMs;
    for (;;) {
      this.alive();
      const v = await probe();
      if (v !== null && v !== undefined && v !== false) return v as T;
      if (this.clock.now() >= end) return null;
      await this.clock.sleep(POLL_MS);
    }
  }

  /** The first chat line after `since` that matches, with every line seen up to then. */
  async waitLine(re: RegExp, since: number, timeoutMs = 8000): Promise<{ line: string | null; lines: string[] }> {
    let lines: string[] = [];
    const line = await this.waitFor(async () => { lines = await this.lines(since); return firstMatch(lines, re) ?? null; }, timeoutMs);
    return { line, lines };
  }

  /** Send a chat line or a command and give the lines that follow. */
  async send(text: string, o: SendOptions = {}): Promise<string[]> {
    this.alive();
    const since = await this.port.mark();
    await this.port.sendRaw(text);
    if (o.until) return (await this.waitLine(o.until, since, o.timeoutMs ?? 8000)).lines;
    const end = this.clock.now() + (o.timeoutMs ?? 8000);
    const quiet = o.quietMs ?? 1200;
    let lines: string[] = [];
    let changed = this.clock.now();
    for (;;) {
      this.alive();
      await this.clock.sleep(POLL_MS);
      const next = await this.lines(since);
      if (next.length !== lines.length) { lines = next; changed = this.clock.now(); }
      if ((lines.length > 0 && this.clock.now() - changed >= quiet) || this.clock.now() >= end) return lines;
    }
  }

  /** Press every open one-button popup (a welcome text, an NPC's message); gives their texts. */
  async dismissPopups(): Promise<string[]> {
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      const d = (await this.dialogs()).find((x) => x.buttons.length === 1);
      if (!d || !(await this.port.press(d.buttons[0]!))) break;
      seen.push(d.text);
      await this.clock.sleep(300);
    }
    return seen;
  }

  /**
   * Wait for the server's dialog, record its text and press `button`. A dialog that never opens, or one without that button, is Blocked
   * (a one-button popup in the way is closed first).
   * `after` is the text of the dialog answered just before, so a chain of two dialogs is not answered twice.
   */
  async answerDialog(button: string, o: { timeoutMs?: number; after?: string } = {}): Promise<string> {
    const d = await this.waitFor(async () => {
      const next = pickDialog(await this.port.dialogs(), o.after);
      if (next && next.buttons.length === 1 && pickButton(next, button) === null) { await this.port.press(next.buttons[0]!); return null; }
      return next;
    }, o.timeoutMs ?? 8000);
    if (!d) throw new Blocked(`no dialog opened to answer "${button}"`);
    const label = pickButton(d, button);
    if (label === null) throw new Blocked(`the dialog has no "${button}" button (${d.buttons.join(', ')}): ${d.text}`);
    this.alive();
    if (!(await this.port.press(label))) throw new Blocked(`pressing "${label}" failed: ${d.text}`);
    await this.waitFor(async () => !(await this.port.dialogs()).some((x) => x.text === d.text), 3000);
    return d.text;
  }
}

export function countWcid(items: readonly Item[], wcid: number): number {
  return items.filter((i) => i.wcid === wcid).reduce((n, i) => n + (i.stack ?? 1), 0);
}

export function firstMatch(lines: readonly string[], re: RegExp): string | undefined {
  return lines.find((l) => { re.lastIndex = 0; return re.test(l); });
}

/** The newest open dialog that is not `after`, or null. */
export function pickDialog(dialogs: readonly Dialog[], after?: string): Dialog | null {
  for (let i = dialogs.length - 1; i >= 0; i--) if (dialogs[i]!.text !== after) return dialogs[i]!;
  return null;
}

/** The dialog's own spelling of `button`, or null. */
export function pickButton(d: Dialog, button: string): string | null {
  return d.buttons.find((b) => b.trim().toLowerCase() === button.trim().toLowerCase()) ?? null;
}

export interface CaseNeeds {
  /**
   * The characters the case drives. `staff` is a granted pool character (kept for the run; a second one needs `--accounts 2`); `plain` is a
   * character made for this case (or a ready-made one the environment names). A ClientSpec adds a name, level, mule or allegiance.
   */
  clients?: readonly ClientNeed[];
  /** The market must be switched on (checked by the staff character before the case). */
  market?: boolean;
}

export interface HttpAnswer { status: number; headers: Record<string, string>; body: string }

/** The clients a restore is given: without the case's time guard, so an undo still runs after a time-out. */
export interface CaseClients {
  all: ReleaseClient[];
  /** The first staff client, the first plain client. */
  staff: ReleaseClient;
  plain: ReleaseClient;
  /** Every plain client, in the order listed. */
  plains: ReleaseClient[];
  client(as: string): ReleaseClient;
}

export interface CaseContext extends CaseClients {
  /** One expectation of the case. */
  check(label: string, ok: boolean, evidence: string): void;
  /** One part of the case that could not reach its starting point; the rest goes on. */
  skip(label: string, reason: string): void;
  /** The whole case cannot go on. */
  blocked(reason: string): never;
  /** `blocked(reason)` unless `cond`. */
  require(cond: unknown, reason: string): asserts cond;
  /** A part of the case no script can check: listed in the result, does not change the status. */
  person(what: string): void;
  /** A failure of a part that is already a known fault: listed and marked in the result, does not decide the status. */
  known(what: string): void;
  /** An undo that ALWAYS runs after the case, in reverse order of registration. */
  restore(label: string, fn: (c: CaseClients) => Promise<unknown>, limitMs?: number): void;
  http(url: string, init?: { method?: string }): Promise<HttpAnswer>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

export interface ReleaseCase {
  id: string;
  title: string;
  needs: CaseNeeds;
  timeLimitS: number;
  run(ctx: CaseContext): Promise<void>;
}

export interface CaseResult {
  id: string;
  title: string;
  status: Status;
  reason: string | null;
  checks: Check[];
  restoreErrors: string[];
  /** Parts left for a person. */
  forPerson: string[];
  /** Failures already known, which did not decide the status. */
  knownFaults?: string[];
  /** Clients that needed a second try to open, or never opened. */
  notes?: OpenNote[];
  artifacts: string[];
  durationMs: number;
}

/** Fail beats blocked beats pass; a case with no passing check, or with any part it could not reach, is never a pass. */
export function caseStatus(checks: readonly Check[], stopped: string | null): { status: Status; reason: string | null } {
  const failed = checks.filter((c) => c.state === 'fail');
  if (failed.length > 0) return { status: 'fail', reason: `${failed.length} check(s) failed: ${failed[0]!.label}${stopped ? `; then stopped: ${stopped}` : ''}` };
  if (stopped) return { status: 'blocked', reason: stopped };
  const skipped = checks.filter((c) => c.state === 'blocked');
  if (skipped.length > 0) return { status: 'blocked', reason: `${skipped.length} part(s) could not be checked: ${skipped[0]!.label}: ${skipped[0]!.evidence}` };
  if (checks.length === 0) return { status: 'blocked', reason: 'the case made no check' };
  return { status: 'pass', reason: null };
}

export interface ClientProvider {
  /** `staff`: the same character per `as` for the whole run. `plain`: a new account and character, or a ready-made one. */
  open(spec: ResolvedSpec): Promise<ClientPort>;
  /** The case is over: close a `plain` client, keep the staff one. */
  done(port: ClientPort): Promise<void>;
}

/** Run `fn`; give `onDeadline` when `ms` pass first. */
export type Deadline = <T>(ms: number, fn: () => Promise<T>, onDeadline: () => T) => Promise<T>;
export const realDeadline: Deadline = async (ms, fn, onDeadline) => {
  let t: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((r) => { t = setTimeout(() => r('late'), ms); });
  const work = fn();
  work.catch(() => {});
  try {
    const first = await Promise.race([work.then((v) => ({ v })), late]);
    return first === 'late' ? onDeadline() : first.v;
  } finally { clearTimeout(t); }
};

export interface RunDeps {
  provider: ClientProvider;
  /** Make the opened characters what their specs say (./prepare.ts), before the case runs. */
  prepare?: (ctx: CaseContext, specs: readonly ResolvedSpec[]) => Promise<void>;
  clock?: Clock;
  deadline?: Deadline;
  http?: (url: string, init?: { method?: string }) => Promise<HttpAnswer>;
  log?: (line: string) => void;
  /** Screenshot and chat tail of a case that did not pass; gives the files written. */
  evidence?: (caseId: string, ports: ClientPort[]) => Promise<string[]>;
}

export const RESTORE_LIMIT_MS = 60_000;

export const httpGet: NonNullable<RunDeps['http']> = async (url, init) => {
  const r = await fetch(url, { method: init?.method ?? 'GET', redirect: 'manual', signal: AbortSignal.timeout(20_000) });
  return { status: r.status, headers: Object.fromEntries(r.headers.entries()), body: init?.method === 'HEAD' ? '' : (await r.text()).slice(0, 20_000) };
};

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 600);

/** Leave the character usable for the next case: no dialog, peace mode, alive. Gives what could not be put right. */
export async function resetClient(c: ReleaseClient): Promise<string[]> {
  const problems: string[] = [];
  if (c.loggedOut) return problems;
  for (let i = 0; i < 5; i++) {
    const d = pickDialog(await c.dialogs());
    if (!d) break;
    const b = pickButton(d, 'No') ?? pickButton(d, 'Cancel') ?? d.buttons[0];
    if (b === undefined || !(await c.raw.press(b))) break;
    await c.sleep(300);
  }
  if ((await c.dialogs()).length > 0) problems.push(`${c.name}: a dialog stayed open`);
  const me = await c.self();
  if (me.dead) problems.push(`${c.name}: the character is dead`);
  else if (me.combatMode !== 'peace') await c.agent.peace?.();
  return problems;
}

export async function runCase(kase: ReleaseCase, deps: RunDeps): Promise<CaseResult> {
  const clock = deps.clock ?? realClock;
  const deadline = deps.deadline ?? realDeadline;
  const log = deps.log ?? (() => {});
  const started = clock.now();
  const checks: Check[] = [];
  const restores: Array<{ label: string; fn: (c: CaseClients) => Promise<unknown>; limitMs: number }> = [];
  const restoreErrors: string[] = [];
  const forPerson: string[] = [];
  const knownFaults: string[] = [];
  const notes: OpenNote[] = [];
  const ports: ClientPort[] = [];
  let artifacts: string[] = [];
  let stopped: string | null = null;
  let expired = false;
  let closed = false;
  const alive = (): void => { if (expired) throw new Blocked('the case is out of time'); };
  let specs: ResolvedSpec[] = [];
  const clients = (guard: () => void): CaseClients => {
    const all = ports.map((p, i) => new ReleaseClient(p, clock, guard, specs[i]!.as));
    const of = (role: Role): ReleaseClient => {
      const c = all.find((x) => x.role === role);
      if (!c) throw new Blocked(`the case has no ${role} client (its needs do not name one)`);
      return c;
    };
    const client = (as: string): ReleaseClient => {
      const c = all.find((x) => x.as === as);
      if (!c) throw new Blocked(`the case has no client named ${as}`);
      return c;
    };
    return { all, client, plains: all.filter((c) => c.role === 'plain'), get staff() { return of('staff'); }, get plain() { return of('plain'); } };
  };

  try {
    specs = resolveSpecs(kase.needs.clients ?? []);
    for (const spec of specs) {
        const port = await deps.provider.open(spec);
        ports.push(port);
        notes.push(...(port.openNotes?.splice(0) ?? []));
      }
    const run = clients(alive);
    if (kase.needs.market) {
      const lines = await run.staff.send('@fetchbool market_enabled', { until: /market_enabled/i });
      if (!firstMatch(lines, /market_enabled.*true/i)) throw new Blocked(`the market is not switched on: ${lines.join(' | ') || 'no answer'}`);
    }
    const ctx: CaseContext = {
      all: run.all,
      plains: run.plains,
      client: run.client,
      get staff() { return run.staff; },
      get plain() { return run.plain; },
      check: (label, ok, evidence) => { if (closed || expired) return; checks.push({ label, state: ok ? 'pass' : 'fail', evidence }); log(`  [${ok ? 'pass' : 'FAIL'}] ${label}: ${evidence}`); },
      skip: (label, reason) => { if (closed || expired) return; checks.push({ label, state: 'blocked', evidence: reason }); log(`  [blocked] ${label}: ${reason}`); },
      blocked: (reason) => { throw new Blocked(reason); },
      require: (cond, reason) => { if (!cond) throw new Blocked(reason); },
      person: (what) => { forPerson.push(what); },
      known: (what) => { if (closed || expired) return; knownFaults.push(what); log(`  [known fault] ${what}`); },
      restore: (label, fn, limitMs = RESTORE_LIMIT_MS) => { restores.push({ label, fn, limitMs }); },
      http: deps.http ?? httpGet,
      sleep: (ms) => { alive(); return clock.sleep(ms); },
      log,
    };
    stopped = await deadline<string | null>(kase.timeLimitS * 1000, async () => { await deps.prepare?.(ctx, specs); await kase.run(ctx); return null; }, () => `time limit of ${kase.timeLimitS} s reached`);
  } catch (e) {
    if (e instanceof OpenFailed) notes.push(...e.notes);
    stopped = e instanceof Blocked ? e.message : `error: ${message(e)}`;
  }
  expired = true;
  closed = true;

  if (caseStatus(checks, stopped).status !== 'pass' && deps.evidence) {
    const gather = deps.evidence;
    artifacts = await deadline<string[]>(RESTORE_LIMIT_MS, () => gather(kase.id, ports), () => { restoreErrors.push('evidence: not finished in time'); return []; }).catch((e) => { restoreErrors.push(`evidence: ${message(e)}`); return []; });
  }

  const raw = clients(() => {});
  for (const r of restores.reverse()) {
    try {
      const late = await deadline<boolean>(r.limitMs, async () => { await r.fn(raw); return false; }, () => true);
      if (late) restoreErrors.push(`${r.label}: not finished in ${r.limitMs / 1000} s`);
    } catch (e) { restoreErrors.push(`${r.label}: ${message(e)}`); }
  }
  for (const c of raw.all) {
    try { restoreErrors.push(...await deadline<string[]>(RESTORE_LIMIT_MS, () => resetClient(c), () => [`${c.name}: reset not finished in time`])); } catch (e) { restoreErrors.push(`${c.name}: reset failed: ${message(e)}`); }
  }
  for (const p of ports) {
    await deadline<boolean>(RESTORE_LIMIT_MS, async () => { await deps.provider.done(p); return true; }, () => { restoreErrors.push(`${p.name}: close not finished in time`); return false; })
      .catch((e) => restoreErrors.push(`${p.name}: close failed: ${message(e)}`));
  }

  const s = caseStatus(checks, stopped);
  return { id: kase.id, title: kase.title, ...s, checks, restoreErrors, forPerson, knownFaults, notes, artifacts, durationMs: clock.now() - started };
}

/** Every case runs, whatever the one before it did. `after` is called with each result, so a killed run keeps what it had. */
export async function runCases(cases: readonly ReleaseCase[], deps: RunDeps, after?: (done: CaseResult[]) => void): Promise<CaseResult[]> {
  const out: CaseResult[] = [];
  for (const c of cases) {
    deps.log?.(`case ${c.id}: ${c.title}`);
    out.push(await runCase(c, deps));
    deps.log?.(`case ${c.id}: ${out.at(-1)!.status}${out.at(-1)!.reason ? ` (${out.at(-1)!.reason})` : ''}`);
    after?.(out);
  }
  return out;
}

export const EXIT_PASS = 0;
export const EXIT_FAIL = 1;
export const EXIT_SETUP = 2;
export const EXIT_BLOCKED = 3;

export function exitCode(results: readonly CaseResult[]): number {
  if (results.length === 0) return EXIT_SETUP;
  if (results.some((r) => r.status === 'fail')) return EXIT_FAIL;
  // A restore that failed leaves something behind in the world, so the run is not a clean pass.
  return results.some((r) => r.status === 'blocked' || (r.restoreErrors?.length ?? 0) > 0) ? EXIT_BLOCKED : EXIT_PASS;
}

export const NOT_RUN = 'not run';

/** Every selected case, in order: its result, or `blocked: not run`. The report always holds all of them, so a killed run cannot read as green. */
export function withNotRun(selected: readonly ReleaseCase[], done: readonly CaseResult[]): CaseResult[] {
  return selected.map((c) => done.find((r) => r.id === c.id) ?? { id: c.id, title: c.title, status: 'blocked', reason: NOT_RUN, checks: [], restoreErrors: [], forPerson: [], artifacts: [], durationMs: 0 });
}

/** `all`, or a comma list of ids (any case), in the order the case list has them. An unknown id is an error. */
export function selectCases(all: readonly ReleaseCase[], want: string): ReleaseCase[] {
  const ids = want.split(',').map((s) => s.trim().toUpperCase()).filter((s) => s.length > 0);
  if (ids.includes('ALL')) return [...all];
  const unknown = ids.filter((i) => !all.some((c) => c.id.toUpperCase() === i));
  if (unknown.length > 0 || ids.length === 0) throw new Error(`unknown case id(s): ${unknown.join(', ') || '(none given)'}. --list names them.`);
  return all.filter((c) => ids.includes(c.id.toUpperCase()));
}

export interface ReportMeta { startedAt: string; clientCommit: string; serverBuild: string; /** Setup that needed a second try, outside any case. */ notes?: OpenNote[] }
export interface Report extends ReportMeta { schema: 1; exitCode: number; cases: CaseResult[] }

export const buildReport = (meta: ReportMeta, cases: CaseResult[]): Report => ({ schema: 1, ...meta, exitCode: exitCode(cases), cases });

const cell = (s: string): string => s.replace(/\s+/g, ' ').replace(/\|/g, '/');

export function summaryMarkdown(r: Report): string {
  const n = (s: Status): number => r.cases.filter((c) => c.status === s).length;
  const lines = [
    '# Release check',
    '',
    `Started ${r.startedAt}. Client commit ${r.clientCommit}. Server build: ${r.serverBuild}.`,
    `${n('pass')} pass, ${n('fail')} fail, ${n('blocked')} blocked.`,
    '',
    '| Case | Result | Checks | Seconds | Title | Why |',
    '|---|---|---|---|---|---|',
    ...r.cases.map((c) => `| ${c.id} | ${c.status.toUpperCase()}${(c.restoreErrors?.length ?? 0) > 0 ? ' + RESTORE PROBLEM' : ''}${(c.forPerson?.length ?? 0) > 0 ? ' + FOR A PERSON' : ''}${(c.knownFaults?.length ?? 0) > 0 ? ' + KNOWN FAULT' : ''}${c.notes?.some((n) => n.text.includes('second try')) ? ' + SECOND TRY' : ''} | ${c.checks.filter((x) => x.state === 'pass').length}/${c.checks.length} | ${Math.round(c.durationMs / 1000)} | ${cell(c.title)} | ${cell(c.reason ?? '')} |`),
  ];
  for (const n of r.notes ?? []) lines.push(`- NOTE: ${n.text.replace(/\n/g, ' ')}`);
  for (const c of r.cases) {
    lines.push('', `## ${c.id} ${c.status.toUpperCase()}`, '');
    for (const k of c.checks) lines.push(`- ${k.state.toUpperCase()} ${cell(k.label)}: ${cell(k.evidence)}`);
    if (c.checks.length === 0) lines.push(`- ${cell(c.reason ?? '')}`);
    for (const n of c.notes ?? []) lines.push(`- NOTE: ${cell(n.text)}`);
    for (const k of c.knownFaults ?? []) lines.push(`- KNOWN FAULT: ${cell(k)}`);
    for (const p of c.forPerson ?? []) lines.push(`- FOR A PERSON: ${cell(p)}`);
    for (const e of c.restoreErrors) lines.push(`- RESTORE PROBLEM: ${cell(e)}`);
    if (c.artifacts.length > 0) lines.push(`- Evidence files: ${c.artifacts.join(', ')}`);
  }
  return `${lines.join('\n')}\n`;
}
