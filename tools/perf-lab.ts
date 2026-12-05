/**
 * perf-lab: the backlog, the ledger, the overnight runner and the morning report (plan: docs/superpowers/specs/2026-12-03-perf-lab-plan.md, PR7).
 *
 *   npx tsx tools/perf-lab.ts backlog check
 *   npx tsx tools/perf-lab.ts ledger check <id|text> [--retry --why "<reason>"]
 *   npx tsx tools/perf-lab.ts ledger decide <id> accepted|rejected|shelved --reason "<text>"
 *   npx tsx tools/perf-lab.ts night [--until HH:MM] [--dry-run] [--runs-dir D] [--max-candidates N] [--skip-wait-min M] [--no-floors]
 *   npx tsx tools/perf-lab.ts report --night <yyyy-mm-dd>
 *
 * The runner takes NO live-stack lock and runs no preflight: each perf-ab child does both per session, and a nested flock would
 * deadlock for 600 s (plan section 5). One candidate runs at a time. Exit codes: 0 ok, 3 check failed, 4 already filed, 64 usage.
 * ledger check searches ledger.d AND perf-lab/backlog.json: 3 = shelved or rejected (ledger decision, or a backlog entry with status shelved),
 * 4 = a backlog entry with any other status (idea, queued, done) already holds the idea; the message gives its id, status, branch and PR.
 * night reads each child's result.json for every exit code except 10 (preflight skip: wait --skip-wait-min and retry the same candidate).
 * An attempt is FAILED when there is no readable result (verdict "error"), the run was interrupted, or the verdict is not-comparable or
 * undecidable (nothing was measured about the idea): its ledger entry is written, its backlog entry stays queued for the next night, and
 * two failed attempts in a row stop the night. Any other verdict closes the entry (status done). A signal stops the night: the cut
 * candidate gets no ledger entry and stays queued.
 *
 * FLOORS: perf-ab never builds an A/A floor inside a candidate run (a missing or stale one is `not-comparable`), so before the first candidate
 * `night` runs `perf-ab --aa --base <base> --scenarios <s>` once per distinct (base, scenario) of the candidates that will run. It does NOT look
 * in the floor store itself: a floor's key holds the machine fingerprint (host, GPU, driver, Edge version), the build env, the settings hash and
 * the static-server origin, and most of that is only known live inside perf-ab (powershell.exe, the attached Edge, the port it binds), so a copy of
 * the key logic here could disagree with perf-ab and read a floor as present that perf-ab then rejects. perf-ab's own store decides: `--aa` on a
 * fresh, complete floor (same origin) schedules no sessions, takes no lock and writes nothing, so it costs a few seconds. A floor run counts against
 * --until at perf-ab's --aa budget (70 min, the worst case) and is not started when that would overrun. Exit 10 waits and retries as for a candidate.
 * A floor run that fails (any exit but 0 or 10: 3 means the pool is still short of a floor) or is cut off stops the floor step for that scenario;
 * the candidates that need it are skipped this night, stay queued and are reported as Re-queued "no floor". --no-floors skips the whole step.
 * The floors are recorded in <nights dir>/<date>-floors.json for the report's Floors section.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DEFAULT_AA_BUDGET_MIN, DEFAULT_BUDGET_MIN } from './lib/perf-ab-lib.ts';
import { EXIT_PREFLIGHT_SKIP, IDLE_MIN_ENV } from './lib/perf-preflight.ts';
import { BACKLOG_FILE, readBacklog, realNames, validateBacklog, writeBacklogAtomic, type BacklogEntry, type BacklogFile } from './lib/perf-lab-backlog.ts';
import { PERF_LAB_DIR } from './lib/perf-scenario.ts';

export const EXIT_CHECK_FAILED = 3;
export const EXIT_ALREADY_FILED = 4;
export const EXIT_USAGE = 64;
export const LEDGER_DIR = join(PERF_LAB_DIR, 'ledger.d');
export const LAB_HOME = join(homedir(), 'perf-lab');
export const DEFAULT_RUNS_DIR = join(LAB_HOME, 'runs');
export const DEFAULT_NIGHTS_DIR = join(LAB_HOME, 'nights');
export const DEFAULT_UNTIL = '07:00';
export const DEFAULT_SKIP_WAIT_MIN = 10;
export const CANDIDATE_BUDGET_MIN = DEFAULT_BUDGET_MIN;
export const MAX_PNGS_PER_CARD = 2;
export const MAX_WINDOW_H = 14;
export const MAX_CONSECUTIVE_ERRORS = 2;
const MAX_PNG_BYTES = 1_500_000;
const LOG_TAIL_CHARS = 2000;
const REPO_ROOT = resolve(import.meta.dirname, '..');

export const DECISIONS = ['pending', 'accepted', 'rejected', 'shelved'] as const;
export type Decision = (typeof DECISIONS)[number];
export type EntryVerdict = string;

export interface ScenarioSummary {
  verdict: string;
  reason?: string;
  deltaMs?: number;
  ci95?: [number, number];
  minDetectableMs?: number;
  sessionsPerArm?: number;
}
export interface LedgerEntry {
  id: string;
  /** Local calendar date of the night this ran (yyyy-mm-dd). */
  date: string;
  at: string;
  hypothesis: string;
  evidence: string[];
  branch: string | null;
  pr: string | null;
  base: string | null;
  cand: string | null;
  /** Path of result.json relative to the perf-lab home (the parent of the runs dir), or null when none was written. */
  result: string | null;
  label: string;
  verdict: EntryVerdict;
  perScenario: Record<string, ScenarioSummary>;
  decision: Decision;
  reason: string;
  exitCode?: number;
  /** Copied from result.json: the run was cut short (preflight skip or error mid-run) even though its verdict may be a decided one. */
  interrupted?: { reason: string; exitCode: number };
  /** Set when the attempt measured nothing usable (error, interrupted, not-comparable, undecidable): why. The backlog entry stays queued and the report asks for no decision. */
  requeued?: string;
  logTail?: string;
  retryWhy?: string;
}

// ---------------------------------------------------------------- small utilities
export function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
export function localTime(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${localDate(d)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The next local HH:MM strictly after `now`. */
export function parseUntil(hhmm: string, now: Date): Date {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m || +m[1] > 23 || +m[2] > 59) throw new Error(`--until must be HH:MM (local), got '${hhmm}'`);
  const d = new Date(now);
  d.setHours(+m[1], +m[2], 0, 0);
  if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
  return d;
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

// ---------------------------------------------------------------- ledger
export function readLedger(dir = LEDGER_DIR): { file: string; entry: LedgerEntry }[] {
  if (!existsSync(dir)) return [];
  const out: { file: string; entry: LedgerEntry }[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    try { out.push({ file: join(dir, f), entry: JSON.parse(readFileSync(join(dir, f), 'utf8')) as LedgerEntry }); } catch (e) { console.error(`[perf-lab] ledger: skipping unreadable ${join(dir, f)}: ${(e as Error).message}`); }
  }
  return out;
}

/** Newest entry per id (by `at`). */
export function newestById(all: readonly { file: string; entry: LedgerEntry }[]): Map<string, { file: string; entry: LedgerEntry }> {
  const m = new Map<string, { file: string; entry: LedgerEntry }>();
  for (const x of all) {
    const cur = m.get(x.entry.id);
    if (!cur || x.entry.at >= cur.entry.at) m.set(x.entry.id, x);
  }
  return m;
}

let ledgerTmpCounter = 0;
export function writeLedgerEntry(e: LedgerEntry, dir = LEDGER_DIR): string {
  mkdirSync(dir, { recursive: true });
  // Write a temp file completely, then hard-link it to the final name: link fails with EEXIST rather than replacing, and the final name
  // never shows a partial file. EEXIST takes the next suffix.
  const tmp = join(dir, `.${e.id}.${process.pid}.${++ledgerTmpCounter}.tmp`);
  writeFileSync(tmp, JSON.stringify(e, null, 2) + '\n');
  try {
    for (let n = 1; ; n++) {
      const file = join(dir, n === 1 ? `${e.date}-${e.id}.json` : `${e.date}-${e.id}-${n}.json`);
      try { linkSync(tmp, file); return file; } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
    }
  } finally { unlinkSync(tmp); }
}

export interface CheckResult { code: number; blocking: LedgerEntry[]; message: string }

/** Refuse a hypothesis whose newest entry is shelved or rejected, matched by id or by statement text. */
export function ledgerCheck(query: string, opts: { retry?: boolean; why?: string; dir?: string; exact?: boolean } = {}): CheckResult {
  if (!query.trim()) return { code: EXIT_USAGE, blocking: [], message: 'ledger check needs a non-empty id or text' };
  const newest = [...newestById(readLedger(opts.dir)).values()].map((x) => x.entry);
  const q = query.toLowerCase();
  const hits = newest.filter((e) => e.id === query || (!opts.exact && e.hypothesis.toLowerCase().includes(q)));
  const blocking = hits.filter((e) => e.decision === 'shelved' || e.decision === 'rejected');
  if (blocking.length === 0) return { code: 0, blocking: [], message: hits.length ? `ok: ${hits.length} prior entr${hits.length === 1 ? 'y' : 'ies'}, none shelved or rejected` : 'ok: no prior entry' };
  if (opts.retry) {
    if (!opts.why || !opts.why.trim()) return { code: EXIT_USAGE, blocking, message: '--retry needs --why "<reason>"' };
    return { code: 0, blocking, message: `retrying (${opts.why}); prior: ${blocking.map((e) => `${e.id} ${e.decision} on ${e.date}: ${e.reason}`).join(' | ')}` };
  }
  return { code: EXIT_CHECK_FAILED, blocking, message: `refused: ${blocking.map((e) => `${e.id} was ${e.decision} on ${e.date}: ${e.reason || '(no reason)'}`).join(' | ')} (use --retry --why "<reason>" to run it again)` };
}

/**
 * ledgerCheck plus perf-lab/backlog.json: a shelved backlog entry blocks like a ledger one (3; --retry --why lifts it), and any idea, queued or done
 * entry that matches is reported with 4 even when a retry lifted a shelved match, because --retry only lifts blocks, never the already-filed report.
 * An unreadable or malformed backlog.json is EXIT_USAGE: the check cannot be trusted without it.
 */
export function ledgerBacklogCheck(query: string, opts: { retry?: boolean; why?: string; dir?: string; exact?: boolean; backlogFile?: string } = {}): CheckResult & { filed: BacklogEntry[] } {
  const led = ledgerCheck(query, opts);
  if (!query.trim()) return { ...led, filed: [] };
  const file = opts.backlogFile ?? BACKLOG_FILE;
  let entries: BacklogEntry[];
  try {
    const raw = readBacklog(file) as Partial<BacklogFile> | null;
    if (!raw || !Array.isArray(raw.entries)) throw new Error('no entries array');
    entries = raw.entries;
  } catch (e) { return { code: EXIT_USAGE, blocking: [], filed: [], message: `backlog unreadable: ${file}: ${(e as Error).message}` }; }
  const q = query.toLowerCase();
  const hits = entries.filter((e) => e.id === query || (!opts.exact && typeof e.statement === 'string' && e.statement.toLowerCase().includes(q)));
  if (hits.length === 0) return { ...led, filed: [] };
  const describe = (e: BacklogEntry): string => `${e.id} is in the backlog as ${e.status} (branch ${e.branch ?? 'n/a'}, PR ${e.pr ?? 'n/a'})`;
  const shelved = hits.filter((e) => e.status === 'shelved');
  const filed = hits.filter((e) => e.status !== 'shelved');
  const note = hits.map(describe).join(' | ');
  if (led.code === EXIT_USAGE) return { ...led, filed };
  if (led.code === EXIT_CHECK_FAILED) return { ...led, filed, message: `${led.message} | ${note}` };
  if (shelved.length && !opts.retry) return { code: EXIT_CHECK_FAILED, blocking: led.blocking, filed, message: `refused: ${note} (use --retry --why "<reason>" to run it again)` };
  if (shelved.length && !opts.why?.trim()) return { code: EXIT_USAGE, blocking: led.blocking, filed, message: '--retry needs --why "<reason>"' };
  const retried = shelved.length || led.blocking.length ? `retrying (${opts.why}); ` : '';
  if (filed.length) {
    const advice = filed.every((e) => e.status === 'done')
      ? 'already built and measured (see its PR/ledger verdict); file a new idea only with a reason the earlier run did not have (retryWhy)'
      : 'already filed; extend that entry instead of filing a duplicate';
    return { code: EXIT_ALREADY_FILED, blocking: led.blocking, filed, message: `${retried}${advice}: ${note}; ledger: ${led.message}` };
  }
  return { code: 0, blocking: led.blocking, filed, message: `retrying (${opts.why}); prior: ${note}` };
}

export function ledgerDecide(id: string, decision: string, reason: string, dir = LEDGER_DIR): { code: number; message: string } {
  if (!['accepted', 'rejected', 'shelved'].includes(decision)) return { code: EXIT_USAGE, message: `decision must be accepted, rejected or shelved, got '${decision}'` };
  if (!reason.trim()) return { code: EXIT_USAGE, message: '--reason "<text>" is required' };
  const cur = newestById(readLedger(dir)).get(id);
  if (!cur) return { code: EXIT_CHECK_FAILED, message: `no ledger entry for '${id}'` };
  const next: LedgerEntry = { ...cur.entry, decision: decision as Decision, reason };
  writeAtomic(cur.file, JSON.stringify(next, null, 2) + '\n');
  return { code: 0, message: `${id}: ${decision} (${cur.file})` };
}

// ---------------------------------------------------------------- result.json reading
interface AbScenarioLike {
  verdict?: string; reason?: string; sessionsPerArm?: number; minDetectableMs?: number;
  frame?: { deltaMs: number; ci95: [number, number]; noiseFloorMs?: number };
  floor?: { value: number };
  floorScale?: number;
  pixels?: { diffPct: number; aaFloorPct: number | null };
  decidedAtSessionsPerArm?: number;
}
interface AbResultLike {
  base?: string; cand?: string; verdict?: string; origin?: string;
  scenarios?: Record<string, AbScenarioLike>;
  budget?: { budgetMs: number; spentMs: number; stoppedBy: string };
  interrupted?: { reason: string; exitCode: number } | null;
  notes?: string[];
}

/** Verdicts that say nothing about the idea: a missing or stale floor, the regime guard, or no pixel floor. */
export const UNMEASURED_VERDICTS = ['not-comparable', 'undecidable'];

export function requeueReason(e: LedgerEntry): string | undefined {
  return e.requeued ?? (e.verdict === 'error' ? e.reason || 'error' : undefined);
}

export function summariseResult(r: AbResultLike): Record<string, ScenarioSummary> {
  const out: Record<string, ScenarioSummary> = {};
  for (const [n, s] of Object.entries(r.scenarios ?? {})) {
    out[n] = { verdict: s.verdict ?? 'unknown', reason: s.reason, deltaMs: s.frame?.deltaMs, ci95: s.frame?.ci95, minDetectableMs: s.minDetectableMs, sessionsPerArm: s.sessionsPerArm };
  }
  return out;
}

// ---------------------------------------------------------------- night
export interface SpawnResult { code: number; tail: string }
/** `o.budgetMin` is the child's own time budget (a floor run's 70 min): its hard kill is that plus KILL_MARGIN_MIN, not the spawner's default. */
export type Spawner = (cmd: string, args: string[], o?: { budgetMin?: number }) => Promise<SpawnResult>;
export const KILL_MARGIN_MIN = 25;
/** The hard-kill timeout for a child with this budget. */
export const spawnTimeoutMs = (budgetMin: number): number => (budgetMin + KILL_MARGIN_MIN) * 60_000;
export interface Clock { now(): Date; sleep(ms: number): Promise<void> }

export interface NightOptions {
  until: string;
  dryRun: boolean;
  runsDir: string;
  maxCandidates: number;
  skipWaitMin: number;
  budgetMin: number;
  /** Allow a --until window longer than MAX_WINDOW_H. */
  yes?: boolean;
  backlogFile: string;
  ledgerDir: string;
  /** Skip the A/A floor step (default: build missing floors first). */
  noFloors?: boolean;
  /** perf-ab --aa budget used for the floor time check, minutes (default DEFAULT_AA_BUDGET_MIN, 70). */
  floorBudgetMin?: number;
  /** Where the night's floors record is written for the report (default: not written). */
  nightsDir?: string;
}
export interface NightDeps { spawn: Spawner; clock: Clock; log: (s: string) => void; /** True once a shutdown signal arrived (default: isShuttingDown). */ stop?: () => boolean; /** Exit code when stop() ended the night (default: shutdownCode). */ stopCode?: () => number }

export interface PlanItem { id: string; label: string; args: string[]; startsAfter: string; fits: boolean; skipped?: string }
export interface NightOutcome {
  code: number;
  plan: PlanItem[];
  recorded: string[];
  stopped: string | null;
  spawned: number;
}

// ---------------------------------------------------------------- floors
export interface FloorStep { base: string; scenario: string; label: string; args: string[] }
export type FloorStatus = 'built' | 'extended' | 'present' | 'failed' | 'skipped';
export interface FloorRecord { base: string; scenario: string; label: string; status: FloorStatus; detail: string; /** aa.json relative to the perf-lab home, or null. */ result: string | null; exitCode?: number }
export interface SkippedCandidate { id: string; scenarios: string[]; reason: string }
export interface FloorsFile { schema: 1; date: string; floors: FloorRecord[]; skippedCandidates: SkippedCandidate[] }

const floorLabel = (date: string, base: string, scenario: string): string => `night-${date}-floor-${base.replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'base'}-${createHash('sha1').update(base).digest('hex').slice(0, 6)}-${scenario}`;
export function floorArgs(base: string, scenario: string, label: string, runsDir: string): string[] {
  return ['tsx', 'tools/perf-ab.ts', '--aa', '--base', base, '--scenarios', scenario, '--label', label, '--runs-dir', runsDir];
}
/** The distinct (base, scenario) floors the candidates that will run need, in first-appearance order. */
export function planFloors(entries: readonly BacklogEntry[], date: string, runsDir: string): FloorStep[] {
  const seen = new Set<string>();
  const out: FloorStep[] = [];
  for (const e of entries) {
    for (const scenario of e.scenarios) {
      const k = `${e.base}\u0000${scenario}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const label = floorLabel(date, e.base!, scenario);
      out.push({ base: e.base!, scenario, label, args: floorArgs(e.base!, scenario, label, runsDir) });
    }
  }
  return out;
}
const floorKeyOf = (base: string | undefined, scenario: string): string => `${base}\u0000${scenario}`;

function floorsFilePath(nightsDir: string, date: string): string { return join(nightsDir, `${date}-floors.json`); }
export function readFloorsFile(nightsDir: string, date: string): FloorsFile | null {
  try { const f = JSON.parse(readFileSync(floorsFilePath(nightsDir, date), 'utf8')) as FloorsFile; return f && Array.isArray(f.floors) ? { ...f, skippedCandidates: f.skippedCandidates ?? [] } : null; } catch { return null; }
}
/** Merge this run's records into the night's file: a later run of the same night replaces records of the same (base, scenario) and of the same candidate id. */
function persistFloors(nightsDir: string | undefined, date: string, floors: FloorRecord[], skipped: SkippedCandidate[], attemptedIds: readonly string[]): void {
  if (!nightsDir) return;
  const prev = readFloorsFile(nightsDir, date);
  const mine = new Set(floors.map((f) => floorKeyOf(f.base, f.scenario)));
  const mineIds = new Set([...skipped.map((c) => c.id), ...attemptedIds]);
  const next: FloorsFile = {
    schema: 1, date,
    floors: [...(prev?.floors ?? []).filter((f) => !mine.has(floorKeyOf(f.base, f.scenario))), ...floors],
    skippedCandidates: [...(prev?.skippedCandidates ?? []).filter((c) => !mineIds.has(c.id)), ...skipped],
  };
  mkdirSync(nightsDir, { recursive: true });
  writeAtomic(floorsFilePath(nightsDir, date), JSON.stringify(next, null, 2) + '\n');
}

/** What a finished `--aa` run did, from its aa.json: built (new pool), extended (a fresh pool grew) or present (nothing needed measuring). */
function classifyFloor(step: FloorStep, runsDir: string): { status: 'built' | 'extended' | 'present'; detail: string; result: string | null } {
  const file = join(runsDir, step.label, 'aa.json');
  const rel = join(basename(runsDir), step.label, 'aa.json');
  try {
    const r = JSON.parse(readFileSync(file, 'utf8')) as { sessions?: unknown[]; floors?: Record<string, { sessions?: number; extended?: boolean; floor?: { value?: number } | null }> };
    const f = r.floors?.[step.scenario];
    const measured = r.sessions?.length ?? 0;
    const pool = f?.sessions ?? 0;
    const floor = typeof f?.floor?.value === 'number' ? `, floor ${f.floor.value.toFixed(3)} ms` : '';
    if (measured === 0) return { status: 'present', detail: `already complete, nothing measured (${pool} pooled sessions${floor})`, result: rel };
    return { status: f?.extended ? 'extended' : 'built', detail: `${measured} session(s) measured, ${pool} pooled${floor}`, result: rel };
  } catch { return { status: 'present', detail: 'exit 0 (aa.json unreadable)', result: null }; }
}

export function abArgs(e: BacklogEntry, label: string, runsDir: string): string[] {
  const a = ['tsx', 'tools/perf-ab.ts', '--base', e.base!, '--cand', e.branch!, '--scenarios', e.scenarios.join(','), '--label', label, '--runs-dir', runsDir];
  if (e.screen) a.push('--screen', e.screen);
  return a;
}

export function buildPlan(b: BacklogFile, o: NightOptions, now: Date, deadline: Date, ledgerDir: string): PlanItem[] {
  const plan: PlanItem[] = [];
  let t = now.getTime();
  let n = 0;
  const date = localDate(now);
  for (const e of b.entries) {
    if (e.status !== 'queued') continue;
    const label = `night-${date}-${e.id}`;
    const chk = ledgerCheck(e.id, { retry: !!e.retryWhy, why: e.retryWhy, dir: ledgerDir, exact: true });
    if (chk.code !== 0) { plan.push({ id: e.id, label, args: [], startsAfter: '', fits: false, skipped: chk.message }); continue; }
    if (n >= o.maxCandidates) { plan.push({ id: e.id, label, args: [], startsAfter: '', fits: false, skipped: `over --max-candidates ${o.maxCandidates}` }); continue; }
    const fits = t + o.budgetMin * 60_000 <= deadline.getTime();
    plan.push({ id: e.id, label, args: abArgs(e, label, o.runsDir), startsAfter: localTime(new Date(t)), fits, skipped: fits ? undefined : 'its budget would overrun --until' });
    if (fits) { t += o.budgetMin * 60_000; n++; }
  }
  return plan;
}

export async function runNight(o: NightOptions, deps: NightDeps): Promise<NightOutcome> {
  const { clock, log } = deps;
  const stop = deps.stop ?? isShuttingDown;
  const start = clock.now();
  const deadline = parseUntil(o.until, start);
  const windowH = (deadline.getTime() - start.getTime()) / 3_600_000;
  log(`perf-lab night: now ${localTime(start)}, deadline ${localTime(deadline)} (${windowH.toFixed(1)} h window)`);
  if (windowH > MAX_WINDOW_H && !o.yes) { log(`refused: starting ${localTime(start)}, --until ${o.until} gives deadline ${localTime(deadline)}, a ${windowH.toFixed(1)} h window, longer than ${MAX_WINDOW_H} h; pass --yes if that is intended`); return { code: EXIT_USAGE, plan: [], recorded: [], stopped: 'window too long', spawned: 0 }; }
  if (!(o.skipWaitMin >= 1)) { log('refused: --skip-wait-min must be >= 1'); return { code: EXIT_USAGE, plan: [], recorded: [], stopped: 'bad skip-wait', spawned: 0 }; }
  const nightDate = localDate(start);
  const backlog = readBacklog(o.backlogFile);
  const problems = validateBacklog(backlog, realNamesOrLoose(backlog));
  if (problems.length) { for (const p of problems) log(`backlog: ${p}`); return { code: EXIT_CHECK_FAILED, plan: [], recorded: [], stopped: 'invalid backlog', spawned: 0 }; }
  const plan = buildPlan(backlog, o, start, deadline, o.ledgerDir);
  log(`perf-lab night: until ${localTime(deadline)}, ${plan.filter((p) => p.fits).length} candidate(s), est. end ${localTime(new Date(start.getTime() + plan.filter((p) => p.fits).length * o.budgetMin * 60_000))}`);
  for (const p of plan) log(`  ${p.id}: ${p.fits ? `start ~${p.startsAfter}: npx ${p.args.join(' ')}` : `skip (${p.skipped})`}`);
  const out: NightOutcome = { code: 0, plan, recorded: [], stopped: null, spawned: 0 };
  const floorBudgetMin = o.floorBudgetMin ?? DEFAULT_AA_BUDGET_MIN;
  const wanted = backlog.entries.filter((e) => e.status === 'queued' && plan.some((p) => p.id === e.id && p.fits && p.args.length > 0));
  const floorSteps = o.noFloors ? [] : planFloors(wanted, nightDate, o.runsDir);
  if (o.noFloors) log('perf-lab night: floors: skipped (--no-floors); a candidate whose floor is missing or stale will be not-comparable');
  else {
    log(`perf-lab night: floors: ${floorSteps.length} step(s) before the first candidate, worst case ${floorSteps.length * floorBudgetMin} min (${floorBudgetMin} min each; one that finds its floor complete takes seconds)`);
    for (const f of floorSteps) log(`  floor ${f.base} / ${f.scenario}: npx ${f.args.join(' ')}`);
    if (floorSteps.length) log(`perf-lab night: the candidate times above assume every floor is already complete; the real run follows the clock`);
  }
  if (o.dryRun) return out;

  const floorRecords: FloorRecord[] = [];
  const skippedCands: SkippedCandidate[] = [];
  const attemptedIds: string[] = [];
  const floorOk = new Map<string, boolean>();
  const failedScenarios = new Set<string>();
  const persist = (): void => persistFloors(o.nightsDir, nightDate, floorRecords, skippedCands, attemptedIds);
  const record = (step: FloorStep, status: FloorStatus, detail: string, result: string | null, exitCode?: number): void => {
    floorRecords.push({ base: step.base, scenario: step.scenario, label: step.label, status, detail, result, ...(exitCode === undefined ? {} : { exitCode }) });
    floorOk.set(floorKeyOf(step.base, step.scenario), status === 'built' || status === 'extended' || status === 'present');
    log(`floor ${step.base} / ${step.scenario}: ${status}${detail ? ` (${detail})` : ''}`);
  };
  for (const step of floorSteps) {
    if (stop()) { out.stopped = 'shutdown signal'; break; }
    if (failedScenarios.has(step.scenario)) { record(step, 'skipped', `an earlier floor run for ${step.scenario} failed`, null); continue; }
    let res: SpawnResult | null = null;
    let why = '';
    for (;;) {
      if (stop()) { out.stopped = 'shutdown signal'; break; }
      if (clock.now().getTime() + floorBudgetMin * 60_000 > deadline.getTime()) { why = `its ${floorBudgetMin} min budget would overrun --until ${o.until}`; break; }
      rmSync(join(o.runsDir, step.label, 'aa.json'), { force: true });
      res = await deps.spawn('npx', step.args, { budgetMin: floorBudgetMin });
      out.spawned++;
      if (stop()) { out.stopped = 'shutdown signal'; res = null; break; }
      if (res.code !== EXIT_PREFLIGHT_SKIP) break;
      const wait = o.skipWaitMin * 60_000;
      if (clock.now().getTime() + wait + floorBudgetMin * 60_000 > deadline.getTime()) { why = `preflight skip and no time left to retry before --until ${o.until}`; res = null; break; }
      log(`floor ${step.base} / ${step.scenario}: preflight skip (exit ${EXIT_PREFLIGHT_SKIP}); waiting ${o.skipWaitMin} min`);
      await clock.sleep(wait);
    }
    if (out.stopped) break;
    if (!res) { record(step, 'skipped', why, null); continue; }
    if (res.code === 0) { const c = classifyFloor(step, o.runsDir); record(step, c.status, c.detail, c.result, 0); continue; }
    failedScenarios.add(step.scenario);
    record(step, 'failed', `perf-ab --aa exited ${res.code}${res.code === EXIT_CHECK_FAILED ? ' (floor still incomplete)' : ''}; ${res.tail.replace(/\s+/g, ' ').trim().slice(-300)}`, null, res.code);
  }
  persist();
  if (out.stopped) { log(`perf-lab night: stopped, ${out.stopped}`); if (stop()) out.code = (deps.stopCode ?? shutdownCode)(); return out; }

  let attempted = 0;
  let errorsInARow = 0;
  for (const e of backlog.entries) {
    if (e.status !== 'queued') continue;
    const item = plan.find((p) => p.id === e.id);
    if (!item || (!item.fits && item.args.length === 0)) continue;
    if (attempted >= o.maxCandidates) break;
    if (!o.noFloors) {
      const missing = e.scenarios.filter((sc) => floorOk.get(floorKeyOf(e.base, sc)) !== true);
      if (missing.length) {
        const why = missing.map((sc) => { const r = floorRecords.find((f) => f.base === e.base && f.scenario === sc); return `${sc}: ${r ? `${r.status}, ${r.detail}` : 'no floor step ran'}`; }).join('; ');
        skippedCands.push({ id: e.id, scenarios: missing, reason: `no floor (${why})` });
        log(`${e.id}: skipped this night, no floor (${why}); it stays queued`);
        persist();
        continue;
      }
    }
    attemptedIds.push(e.id);
    const label = item.label;
    let res: SpawnResult | null = null;
    for (;;) {
      if (stop()) { out.stopped = 'shutdown signal'; res = null; break; }
      if (clock.now().getTime() + o.budgetMin * 60_000 > deadline.getTime()) { out.stopped = `${e.id}: its ${o.budgetMin} min budget would overrun --until ${o.until}`; res = null; break; }
      // a result.json left by an earlier attempt with this label must not be read as this attempt's
      rmSync(join(o.runsDir, label, 'result.json'), { force: true });
      res = await deps.spawn('npx', abArgs(e, label, o.runsDir));
      out.spawned++;
      if (stop()) { out.stopped = 'shutdown signal'; res = null; break; }
      if (res.code !== EXIT_PREFLIGHT_SKIP) break;
      const wait = o.skipWaitMin * 60_000;
      if (clock.now().getTime() + wait + o.budgetMin * 60_000 > deadline.getTime()) { out.stopped = `${e.id}: preflight skip and no time left to retry before --until ${o.until}`; res = null; break; }
      log(`${e.id}: preflight skip (exit ${EXIT_PREFLIGHT_SKIP}); waiting ${o.skipWaitMin} min`);
      await clock.sleep(wait);
    }
    if (!res) break;
    attempted++;
    const entry = ledgerFromRun(e, label, res, o.runsDir, clock.now(), nightDate);
    const file = writeLedgerEntry(entry, o.ledgerDir);
    out.recorded.push(file);
    persist();
    log(`${e.id}: ${entry.verdict} (exit ${res.code}) -> ${file}`);
    const fresh = readBacklog(o.backlogFile);
    const target = fresh.entries.find((x) => x.id === e.id);
    // a failed attempt (no readable result, interrupted, or nothing measured) leaves the entry queued for the next night; any other verdict closes it
    const failed = !!requeueReason(entry);
    if (target && !failed) { target.status = 'done'; writeBacklogAtomic(fresh, o.backlogFile); }
    errorsInARow = failed ? errorsInARow + 1 : 0;
    if (errorsInARow >= MAX_CONSECUTIVE_ERRORS) { out.stopped = `${errorsInARow} consecutive failed attempts (error, interrupted or not measured) (last: ${e.id}, exit ${res.code}); the stack is probably broken`; break; }
  }
  if (out.stopped) log(`perf-lab night: stopped, ${out.stopped}`);
  // a signal ends the night with the conventional 128+n code (main's process.exit would otherwise win the race against the handler's)
  if (stop()) out.code = (deps.stopCode ?? shutdownCode)();
  return out;
}

// Backlog names for the runner: the real catalogs. (A test passes a backlog that uses real scenario names.)
function realNamesOrLoose(_b: BacklogFile): ReturnType<typeof realNames> { return realNames(); }

export function ledgerFromRun(e: BacklogEntry, label: string, res: SpawnResult, runsDir: string, now: Date, nightDate = localDate(now)): LedgerEntry {
  const base: LedgerEntry = {
    id: e.id, date: nightDate, at: now.toISOString(), hypothesis: e.statement, evidence: e.evidence,
    branch: e.branch ?? null, pr: e.pr ?? null, base: e.base ?? null, cand: null, result: null, label,
    verdict: 'error', perScenario: {}, decision: 'pending', reason: '', exitCode: res.code,
  };
  if (e.retryWhy) base.retryWhy = e.retryWhy;
  const resultPath = join(runsDir, label, 'result.json');
  let r: AbResultLike | null = null;
  if (res.code !== EXIT_PREFLIGHT_SKIP && existsSync(resultPath)) {
    try { r = JSON.parse(readFileSync(resultPath, 'utf8')) as AbResultLike; } catch { r = null; }
  }
  if (r) {
    const intr = r.interrupted ? { interrupted: r.interrupted } : {};
    const verdict = r.verdict ?? 'unknown';
    const per = summariseResult(r);
    let requeued: string | undefined;
    if (r.interrupted) requeued = `interrupted: ${r.interrupted.reason} (exit ${r.interrupted.exitCode})`;
    else {
      // ANY unmeasured scenario re-queues the entry: the overall verdict ranks a decided scenario above it
      const bad = Object.entries(per).filter(([, x]) => UNMEASURED_VERDICTS.includes(x.verdict));
      if (bad.length || UNMEASURED_VERDICTS.includes(verdict)) {
        const why = (bad.length ? bad : Object.entries(per)).map(([n, x]) => `${n}: ${x.verdict}, ${x.reason ?? 'no reason given'}`).join('; ');
        requeued = `nothing measured for ${bad.length ? bad.map(([n]) => n).join(', ') : 'the run'} (${why})`;
      }
    }
    return { ...base, ...intr, ...(requeued ? { requeued } : {}), base: r.base ?? base.base, cand: r.cand ?? null, result: join(basename(runsDir), label, 'result.json'), verdict, perScenario: per };
  }
  const why = `perf-ab exited ${res.code}${res.code === 0 || res.code === EXIT_CHECK_FAILED ? ' without a readable result.json' : ' and wrote no readable result.json'}`;
  return { ...base, reason: why, requeued: why, logTail: res.tail.slice(-LOG_TAIL_CHARS) };
}

export const KILL_GRACE_MS = 30_000;
export const PIPE_GRACE_MS = 2_000;

/**
 * Runs a child in its own process group. The hard timeout (default budget + 25 min) signals the whole group, so a grandchild (npx -> tsx -> node
 * -> Edge) dies too, and the result resolves on 'exit', not 'close': 'close' waits for every holder of the stdio pipes, which a surviving
 * grandchild keeps open. After the exit the pipes get PIPE_GRACE_MS to drain and are then destroyed.
 */
const liveGroups = new Set<number>();
let stderrGuarded = false;

/** Ctrl-C or a kill of the runner no longer reaches a detached child, so on a signal: TERM every live group, KILL after the grace, then exit 130/143. */
let shutdownSignal: 'SIGINT' | 'SIGTERM' | null = null;
export const isShuttingDown = (): boolean => shutdownSignal !== null;
/** The exit code of a night stopped by a signal: 143 for SIGTERM, else 130. */
export const shutdownCode = (): number => (shutdownSignal === 'SIGTERM' ? 143 : 130);
/** Tests only: the flag is process-wide and a real shutdown ends in process.exit. */
export function resetShutdownForTest(): void { shutdownSignal = null; }

export async function shutdownOnSignal(sig: 'SIGINT' | 'SIGTERM', o: { graceMs?: number; exit?: (code: number) => void } = {}): Promise<void> {
  const signal = (x: NodeJS.Signals) => { for (const g of liveGroups) { try { process.kill(-g, x); } catch { /* gone */ } } };
  const exit = o.exit ?? ((c: number) => process.exit(c));
  const code = sig === 'SIGINT' ? 130 : 143;
  // a second signal skips the grace: SIGKILL every group now and leave
  if (shutdownSignal) { signal('SIGKILL'); exit(code); return; }
  shutdownSignal = sig;
  signal('SIGTERM');
  await new Promise((r) => setTimeout(r, o.graceMs ?? KILL_GRACE_MS));
  signal('SIGKILL');
  exit(code);
}
export function installSignalHandlers(): void {
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { void shutdownOnSignal(sig); });
}

export function realSpawner(budgetMin: number, opts: { timeoutMs?: number; killGraceMs?: number; pipeGraceMs?: number; cwd?: string; quiet?: boolean } = {}): Spawner {
  const defaultTimeoutMs = opts.timeoutMs ?? spawnTimeoutMs(budgetMin);
  const killGrace = opts.killGraceMs ?? KILL_GRACE_MS;
  const pipeGrace = opts.pipeGraceMs ?? PIPE_GRACE_MS;
  if (!stderrGuarded) { stderrGuarded = true; process.stderr.on('error', () => { /* a closed log pipe must not crash a night */ }); }
  return (cmd, args, o) => new Promise((resolveRun) => {
    const timeoutMs = o?.budgetMin !== undefined && opts.timeoutMs === undefined ? spawnTimeoutMs(o.budgetMin) : defaultTimeoutMs;
    if (shutdownSignal) { resolveRun({ code: 130, tail: 'shutdown' }); return; }
    const child = nodeSpawn(cmd, args, { cwd: opts.cwd ?? REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    if (child.pid) liveGroups.add(child.pid);
    let tail = '';
    let done = false;
    const timers: NodeJS.Timeout[] = [];
    const take = (b: Buffer) => {
      if (!opts.quiet) { try { process.stderr.write(b); } catch { /* EPIPE etc: the log is best effort */ } }
      tail = (tail + b.toString()).slice(-LOG_TAIL_CHARS * 2);
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    const killGroup = (sig: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, sig); } catch { /* group already gone */ } };
    const finish = (code: number, extra = '') => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      // reap anything still in the group (a grandchild that ignored SIGTERM, or one left behind by a normal exit): it would keep the live-stack lock
      killGroup('SIGKILL');
      if (child.pid) liveGroups.delete(child.pid);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolveRun({ code, tail: tail + extra });
    };
    timers.push(setTimeout(() => {
      tail += '\n[perf-lab] hard timeout, killing the process group';
      killGroup('SIGTERM');
      timers.push(setTimeout(() => killGroup('SIGKILL'), killGrace));
    }, timeoutMs));
    child.on('exit', (code) => {
      // the group may still hold grandchildren; give the pipes a moment, then stop waiting for them
      timers.push(setTimeout(() => finish(code ?? 1), pipeGrace));
      if (!child.stdout || child.stdout.destroyed) finish(code ?? 1);
    });
    child.on('close', (code) => finish(code ?? 1));
    child.on('error', (e) => finish(1, String(e)));
  });
}

// ---------------------------------------------------------------- report
const esc = (s: unknown): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const slug = (v: string): string => v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
const f2 = (n: number | undefined | null): string => (typeof n === 'number' && Number.isFinite(n) ? n.toFixed(2) : 'n/a');

export interface Card {
  entry: LedgerEntry;
  result: AbResultLike | null;
  pngs: { name: string; dataUri: string }[];
}

export function pixelsText(p: AbScenarioLike['pixels'] | undefined): string {
  if (!p) return 'not captured';
  if (p.aaFloorPct === null || p.aaFloorPct === undefined) return `not decidable (diff ${f2(p.diffPct)}%, no A/A pixel floor)`;
  return p.diffPct <= p.aaFloorPct ? `identical within the A/A floor (diff ${f2(p.diffPct)}% <= ${f2(p.aaFloorPct)}%)` : `changed (diff ${f2(p.diffPct)}% > A/A floor ${f2(p.aaFloorPct)}%)`;
}

export function loadCards(date: string, o: { ledgerDir: string; runsDir: string }): Card[] {
  const home = dirname(o.runsDir);
  const cards: Card[] = [];
  for (const { entry } of readLedger(o.ledgerDir)) {
    if (entry.date !== date) continue;
    let result: AbResultLike | null = null;
    const pngs: Card['pngs'] = [];
    if (entry.result) {
      const p = join(home, entry.result);
      if (existsSync(p)) {
        try { result = JSON.parse(readFileSync(p, 'utf8')) as AbResultLike; } catch { result = null; }
        const pdir = join(dirname(p), 'png');
        if (existsSync(pdir)) {
          const names = readdirSync(pdir).filter((n) => n.endsWith('.png')).sort();
          // one base and one candidate capture of the same scenario, at most MAX_PNGS_PER_CARD
          const firstBase = names.find((n) => n.startsWith('base-'));
          const firstCand = names.find((n) => n.startsWith('cand-'));
          for (const n of [firstBase, firstCand]) {
            if (!n || pngs.length >= MAX_PNGS_PER_CARD) continue;
            const fp = join(pdir, n);
            if (statSync(fp).size > MAX_PNG_BYTES) continue;
            pngs.push({ name: n, dataUri: `data:image/png;base64,${readFileSync(fp).toString('base64')}` });
          }
        }
      }
    }
    cards.push({ entry, result, pngs });
  }
  return cards;
}

function scenarioRows(c: Card): { name: string; verdict: string; delta: string; ci: string; floor: string; mdm: string; sessions: string; pixels: string; note: string }[] {
  const rs = c.result?.scenarios;
  const names = new Set([...Object.keys(rs ?? {}), ...Object.keys(c.entry.perScenario)]);
  return [...names].map((name) => {
    const s = rs?.[name];
    const p = c.entry.perScenario[name];
    const delta = s?.frame?.deltaMs ?? p?.deltaMs;
    const ci = s?.frame?.ci95 ?? p?.ci95;
    const mdm = s?.minDetectableMs ?? p?.minDetectableMs;
    const verdict = s?.verdict ?? p?.verdict ?? 'unknown';
    const resolvable = typeof mdm === 'number' ? `this run could resolve effects of about ${f2(mdm)} ms or more; ${verdict === 'neutral' || verdict.startsWith('undecided') ? 'a smaller effect is NOT ruled out' : 'smaller effects were not tested'}` : '';
    return {
      name, verdict, delta: f2(delta), ci: ci ? `[${f2(ci[0])}, ${f2(ci[1])}]` : 'n/a',
      floor: f2(s?.floor?.value ?? s?.frame?.noiseFloorMs), mdm: f2(mdm), sessions: String(s?.sessionsPerArm ?? p?.sessionsPerArm ?? 'n/a'),
      pixels: s ? pixelsText(s.pixels) : 'n/a', note: resolvable,
    };
  });
}

function budgetNote(c: Card): string {
  const r = c.result;
  if (!r) return c.entry.verdict === 'error' ? `no result: ${c.entry.reason}` : 'no result.json';
  const parts: string[] = [];
  if (r.budget) parts.push(`stopped by ${r.budget.stoppedBy}, ${f2(r.budget.spentMs / 60_000)} of ${f2(r.budget.budgetMs / 60_000)} min spent`);
  const decided = Object.entries(r.scenarios ?? {}).filter(([, s]) => s.decidedAtSessionsPerArm !== undefined).map(([n, s]) => `${n} decided at ${s.decidedAtSessionsPerArm}/arm`);
  if (decided.length) parts.push(`early stop: ${decided.join(', ')}`);
  return parts.join('; ') || 'n/a';
}

/** The delta the card line quotes: the scenario with the largest |delta|. */
function headline(c: Card): { delta: string; ci: string } {
  let best: { d: number; ci: [number, number] } | null = null;
  for (const [n, p] of Object.entries(c.entry.perScenario)) {
    const s = c.result?.scenarios?.[n];
    const d = s?.frame?.deltaMs ?? p.deltaMs;
    const ci = s?.frame?.ci95 ?? p.ci95;
    if (typeof d === 'number' && ci && (!best || Math.abs(d) > Math.abs(best.d))) best = { d, ci };
  }
  return best ? { delta: f2(best.d), ci: `[${f2(best.ci[0])}, ${f2(best.ci[1])}]` } : { delta: 'n/a', ci: '[n/a, n/a]' };
}

export function floorLines(f: FloorsFile | null | undefined): string[] {
  if (!f || f.floors.length === 0) return [];
  return f.floors.map((x) => `- ${x.base} / ${x.scenario}: ${x.status}${x.detail ? `; ${x.detail}` : ''}${x.result ? `; ${x.result}` : ''}`);
}

export function renderMarkdown(date: string, cards: Card[], floors?: FloorsFile | null): string {
  const L: string[] = [`# perf-lab night ${date}`, '', `${cards.length} experiment(s). Delta is candidate minus base in ms per frame of per-frame work: negative is faster.`, ''];
  const fl = floorLines(floors);
  if (fl.length) L.push('## Floors', '', ...fl, '');
  for (const c of cards) {
    const e = c.entry;
    L.push(`## ${e.id}: ${e.verdict} (${e.decision})`, '', ...(e.interrupted ? [`**interrupted: ${e.interrupted.reason}** (exit ${e.interrupted.exitCode}); the entry stays queued`, ''] : []), `- Hypothesis: ${e.hypothesis}`, `- Evidence: ${e.evidence.join('; ')}`, `- Branch / PR: ${e.branch ?? 'n/a'} / ${e.pr ?? 'n/a'}`, `- Base ${e.base ?? 'n/a'}, candidate ${e.cand ?? 'n/a'}`, `- Budget: ${budgetNote(c)}`);
    for (const r of scenarioRows(c)) {
      L.push(`- ${r.name}: ${r.verdict}, delta ${r.delta} ms (ci95 ${r.ci}), floor ${r.floor} ms, minDetectableMs ${r.mdm}, ${r.sessions} sessions/arm, pixels ${r.pixels}${r.note ? `. ${r.note}` : ''}`);
    }
    if (e.decision !== 'pending') L.push(`- Decision: ${e.decision}${e.reason ? ` - ${e.reason}` : ''}`);
    L.push('');
  }
  const requeued = cards.filter((c) => requeueReason(c.entry));
  const pending = cards.filter((c) => c.entry.decision === 'pending' && !requeueReason(c.entry));
  const noFloor = (floors?.skippedCandidates ?? []).filter((c) => !cards.some((x) => x.entry.id === c.id));
  L.push('## Re-queued (no decision needed)', '');
  if (!requeued.length && !noFloor.length) L.push('(none)');
  for (const c of requeued) L.push(`- ${c.entry.id}: ${c.entry.verdict}; ${requeueReason(c.entry)}`);
  for (const c of noFloor) L.push(`- ${c.id}: not run; ${c.reason}`);
  L.push('', '## Pending', '');
  if (!pending.length) L.push('(none)');
  for (const c of pending) { const h = headline(c); L.push(`- ${c.entry.id}: ${c.entry.verdict} ${h.delta} ms (ci95 ${h.ci}); Choices: Accept | Reject`); }
  return L.join('\n') + '\n';
}

const CSS = 'body{font:14px/1.45 system-ui,sans-serif;margin:1.5rem auto;max-width:60rem;padding:0 1rem;color:#1b1b1b}.card{border:1px solid #bbb;border-radius:6px;padding:.8rem 1rem;margin:1rem 0}h2{margin:.1rem 0}table{border-collapse:collapse;width:100%;margin:.5rem 0}td,th{border:1px solid #ccc;padding:.2rem .45rem;text-align:left;vertical-align:top}.v-improved{color:#0a6b2a}.v-regressed,.v-error,.v-pixels-changed{color:#b00020}.v-undecided,.v-undecided-budget,.v-undecided-interrupted,.v-not-comparable{color:#9a6700}.neutral,.v-neutral{color:#555}.note{background:#fff7d6;padding:.3rem .5rem;margin:.3rem 0}img{max-width:48%;border:1px solid #ccc}code{background:#f2f2f2;padding:0 .2rem}';

export function renderHtml(date: string, cards: Card[], floors?: FloorsFile | null): string {
  const fl = floorLines(floors);
  const noFloor = (floors?.skippedCandidates ?? []).filter((c) => !cards.some((x) => x.entry.id === c.id));
  const floorHtml = fl.length ? `<section class="card"><h2>Floors</h2><ul>${fl.map((l) => `<li>${esc(l.slice(2))}</li>`).join('')}</ul></section>\n` : '';
  const noFloorHtml = noFloor.map((c) => `<section class="card"><h2>${esc(c.id)} <span class="v-not-comparable">not run</span></h2><div class="note"><b>Re-queued (no decision needed):</b> ${esc(c.reason)}</div></section>`).join('\n');
  const body = cards.map((c) => {
    const e = c.entry;
    const rows = scenarioRows(c);
    const notes = rows.filter((r) => r.note).map((r) => `<div class="note">${esc(r.name)}: ${esc(r.note)}</div>`).join('');
    return `<section class="card"><h2>${esc(e.id)} <span class="v-${slug(e.verdict)}">${esc(e.verdict)}</span></h2>
${requeueReason(e) ? `<div class="note"><b>Re-queued (no decision needed):</b> ${esc(requeueReason(e))}</div>` : ''}${e.interrupted ? `<div class="note"><b>interrupted: ${esc(e.interrupted.reason)}</b> (exit ${esc(e.interrupted.exitCode)}); the entry stays queued</div>` : ''}
<p><b>Hypothesis:</b> ${esc(e.hypothesis)}</p>
<p><b>Evidence:</b> ${e.evidence.map(esc).join('; ')}</p>
<p><b>Branch / PR:</b> ${esc(e.branch ?? 'n/a')} / ${esc(e.pr ?? 'n/a')}<br><b>Base</b> <code>${esc(e.base ?? 'n/a')}</code> <b>candidate</b> <code>${esc(e.cand ?? 'n/a')}</code></p>
<table><tr><th>scenario</th><th>verdict</th><th>delta ms</th><th>ci95</th><th>floor</th><th>minDetectableMs</th><th>sessions/arm</th><th>pixels</th></tr>
${rows.map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.verdict)}</td><td>${esc(r.delta)}</td><td>${esc(r.ci)}</td><td>${esc(r.floor)}</td><td>${esc(r.mdm)}</td><td>${esc(r.sessions)}</td><td>${esc(r.pixels)}</td></tr>`).join('\n')}</table>
${notes}
<p><b>Budget:</b> ${esc(budgetNote(c))}</p>
${c.pngs.map((p) => `<img alt="${esc(p.name)}" src="${p.dataUri}">`).join('')}
<p><b>Decision:</b> ${esc(e.decision)}${e.reason ? ` - ${esc(e.reason)}` : ''}</p></section>`;
  }).join('\n');
  return `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>perf-lab night ${esc(date)}</title><style>${CSS}</style></head><body>\n<h1>perf-lab night ${esc(date)}</h1>\n<p>${cards.length} experiment(s). Delta is candidate minus base, ms per frame of per-frame work: negative is faster. Neutral means "no effect at or above minDetectableMs", never "no effect".</p>\n${floorHtml}${body}\n${noFloorHtml}\n</body></html>\n`;
}

export function writeReport(date: string, o: { ledgerDir: string; runsDir: string; nightsDir: string }): { md: string; html: string; cards: number } {
  const cards = loadCards(date, o);
  mkdirSync(o.nightsDir, { recursive: true });
  const md = join(o.nightsDir, `${date}.md`);
  const html = join(o.nightsDir, `${date}.html`);
  const floors = readFloorsFile(o.nightsDir, date);
  writeAtomic(md, renderMarkdown(date, cards, floors));
  writeAtomic(html, renderHtml(date, cards, floors));
  return { md, html, cards: cards.length };
}

// ---------------------------------------------------------------- CLI
function parseFlags(argv: string[], boolFlags: string[]): { pos: string[]; flags: Map<string, string | true> } {
  const pos: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const k = a.slice(2);
    if (boolFlags.includes(k)) { flags.set(k, true); continue; }
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    flags.set(k, v);
    i++;
  }
  return { pos, flags };
}

/**
 * A night is unattended, so it must not inherit the owner-present idle override: a PERF_IDLE_MIN_SECS left exported from a daytime A/B would switch the owner
 * guard off for every child of the whole night (they inherit the environment). The night refuses to start while it is set, whatever its value.
 */
export function nightIdleOverrideRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env[IDLE_MIN_ENV] === undefined) return null;
  return `refused: ${IDLE_MIN_ENV} is set (${JSON.stringify(env[IDLE_MIN_ENV])}). It lowers the owner-present idle check for one command and would reach every child of this unattended night. Unset it (\`unset ${IDLE_MIN_ENV}\`) and start the night again`;
}

export async function main(argv: string[], deps: Partial<NightDeps> = {}, dirs: { backlogFile?: string; ledgerDir?: string; nightsDir?: string } = {}, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const log = deps.log ?? ((s: string) => console.log(s));
  const backlogFile = dirs.backlogFile ?? BACKLOG_FILE;
  const ledgerDir = dirs.ledgerDir ?? LEDGER_DIR;
  const nightsDir = dirs.nightsDir ?? DEFAULT_NIGHTS_DIR;
  try {
    const [cmd, ...rest] = argv;
    if (cmd === 'backlog' && rest[0] === 'check') {
      const probs = validateBacklog(JSON.parse(readFileSync(backlogFile, 'utf8')), realNames());
      if (probs.length) { for (const p of probs) log(`backlog: ${p}`); return EXIT_CHECK_FAILED; }
      log('backlog: ok');
      return 0;
    }
    if (cmd === 'ledger' && rest[0] === 'check') {
      const { pos, flags } = parseFlags(rest.slice(1), ['retry']);
      if (pos.length !== 1) throw new Error('ledger check <id|text>');
      const r = ledgerBacklogCheck(pos[0], { retry: flags.has('retry'), why: typeof flags.get('why') === 'string' ? (flags.get('why') as string) : undefined, dir: ledgerDir, backlogFile });
      log(r.message);
      if (r.code === 0) for (const b of r.blocking) log(JSON.stringify(b, null, 2));
      return r.code;
    }
    if (cmd === 'ledger' && rest[0] === 'decide') {
      const { pos, flags } = parseFlags(rest.slice(1), []);
      if (pos.length !== 2) throw new Error('ledger decide <id> accepted|rejected|shelved --reason "<text>"');
      const r = ledgerDecide(pos[0], pos[1], typeof flags.get('reason') === 'string' ? (flags.get('reason') as string) : '', ledgerDir);
      log(r.message);
      return r.code;
    }
    if (cmd === 'night') {
      const refusal = nightIdleOverrideRefusal(env);
      if (refusal) { log(`perf-lab night: ${refusal}`); return EXIT_USAGE; }
      const { pos, flags } = parseFlags(rest, ['dry-run', 'yes', 'no-floors']);
      if (pos.length) throw new Error(`unexpected argument '${pos[0]}'`);
      const num = (k: string, d: number): number => { const v = flags.get(k); if (v === undefined) return d; const n = Number(v); if (!Number.isFinite(n) || n < 0) throw new Error(`--${k} must be a non-negative number`); return n; };
      const o: NightOptions = {
        until: typeof flags.get('until') === 'string' ? (flags.get('until') as string) : DEFAULT_UNTIL,
        dryRun: flags.has('dry-run'),
        yes: flags.has('yes'),
        runsDir: typeof flags.get('runs-dir') === 'string' ? resolve(flags.get('runs-dir') as string) : DEFAULT_RUNS_DIR,
        maxCandidates: num('max-candidates', Infinity), skipWaitMin: num('skip-wait-min', DEFAULT_SKIP_WAIT_MIN), budgetMin: CANDIDATE_BUDGET_MIN,
        backlogFile, ledgerDir, noFloors: flags.has('no-floors'), nightsDir,
      };
      parseUntil(o.until, new Date());
      const full: NightDeps = {
        log,
        spawn: deps.spawn ?? realSpawner(o.budgetMin),
        clock: deps.clock ?? { now: () => new Date(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
      };
      installSignalHandlers();
      return (await runNight(o, full)).code;
    }
    if (cmd === 'report') {
      const { flags } = parseFlags(rest, []);
      const date = flags.get('night');
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('report --night <yyyy-mm-dd>');
      const runsDir = typeof flags.get('runs-dir') === 'string' ? resolve(flags.get('runs-dir') as string) : DEFAULT_RUNS_DIR;
      const r = writeReport(date, { ledgerDir, runsDir, nightsDir });
      log(`report: ${r.cards} card(s) -> ${r.md}, ${r.html}`);
      return 0;
    }
    throw new Error('usage: perf-lab.ts backlog check | ledger check <id|text> [--retry --why R] | ledger decide <id> <decision> --reason R | night [...] | report --night <date>');
  } catch (e) {
    log(`perf-lab: ${(e as Error).message}`);
    return EXIT_USAGE;
  }
}

if (process.argv[1] && /perf-lab\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).then((c) => process.exit(c), (e: unknown) => { console.error(`[perf-lab] ${(e as Error).stack ?? String(e)}`); process.exit(2); });
}
