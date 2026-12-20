/**
 * jump-bench-lib: the pure parts of tools/playtest/jump-bench.ts (arguments, the config file, the pad's `@teleloc`, resuming from rows.jsonl, the
 * `sim submit` lines and the duration estimate). No page, no clock, no files except the two readers the tool hands a path to.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { launchUp } from '../../packages/renderer/src/agent/jumpCalc.ts';
import { runBench, type BenchHost, type BenchOptions, type BenchPad, type BenchResult } from '../../packages/renderer/src/agent/jumpBench.ts';
import { ALL_MODE_KEYS, DEFAULT_TIMING, DEFAULT_TOLERANCES, POWERS_FULL, QUICK, SKILLS_FULL, matrixCells, modeFromKey, type BenchRow, type BenchTiming, type BenchTolerances, type MatrixSpec } from '../../packages/renderer/src/agent/jumpBench.ts';

export class UsageError extends Error {}

export interface PadConfig {
  /** Free text for the report: where this is and why it was chosen. */
  label: string;
  /** The landblock, hex (`0xF3DA`). The only place a landblock or a cell appears: never in product code. */
  landblock: string;
  /** Landblock-local metres of the start (the middle of the pad) and the feet height to ask for. */
  x: number;
  y: number;
  z: number;
  /** Compass degrees the bench faces for every jump. */
  headingDeg: number;
  /** How far a flight and its slide may go from the start, m. */
  halfExtentM: number;
  /** Lowest ceiling over the pad, m; null = open sky. */
  ceilingM: number | null;
}

export interface CommandTemplates {
  teleport: string;
  modifySkill: string;
  heal: string;
  stamina: string;
}

export interface BenchConfig {
  pad: PadConfig;
  commands: CommandTemplates;
  skills: number[];
  modes: string[];
  powers: number[];
  tolerances: BenchTolerances;
  timing: BenchTiming;
}

const num = (v: unknown, what: string): number => { if (typeof v !== 'number' || !Number.isFinite(v)) throw new UsageError(`${what} must be a number`); return v; };

/** Parse and check a config's text. Unknown keys are an error: a typo in a tolerance must not silently fall back to a default. */
export function parseConfig(text: string): BenchConfig {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(text) as Record<string, unknown>; } catch (e) { throw new UsageError(`the config is not JSON: ${(e as Error).message}`); }
  const known = new Set(['pad', 'commands', 'skills', 'modes', 'powers', 'tolerances', 'timing', '_comment']);
  for (const k of Object.keys(raw)) if (!known.has(k)) throw new UsageError(`unknown config key "${k}"`);
  const p = (raw.pad ?? {}) as Record<string, unknown>;
  const c = (raw.commands ?? {}) as Record<string, unknown>;
  const lb = String(p.landblock ?? '');
  if (!/^0x[0-9a-fA-F]{4}$/.test(lb)) throw new UsageError('pad.landblock must look like 0xF3DA');
  const str = (v: unknown, what: string): string => { if (typeof v !== 'string' || !v) throw new UsageError(`${what} must be a non-empty string`); return v; };
  const pad: PadConfig = {
    label: str(p.label, 'pad.label'), landblock: lb, x: num(p.x, 'pad.x'), y: num(p.y, 'pad.y'), z: num(p.z, 'pad.z'), headingDeg: num(p.headingDeg, 'pad.headingDeg'),
    halfExtentM: num(p.halfExtentM, 'pad.halfExtentM'), ceilingM: p.ceilingM === null || p.ceilingM === undefined ? null : num(p.ceilingM, 'pad.ceilingM'),
  };
  if (pad.x < 0 || pad.x >= 192 || pad.y < 0 || pad.y >= 192) throw new UsageError('pad.x and pad.y are landblock-local metres, 0 to 192');
  const commands: CommandTemplates = { teleport: str(c.teleport, 'commands.teleport'), modifySkill: str(c.modifySkill, 'commands.modifySkill'), heal: str(c.heal, 'commands.heal'), stamina: str(c.stamina, 'commands.stamina') };
  const nums = (v: unknown, what: string, fallback: readonly number[]): number[] => (v === undefined ? [...fallback] : (Array.isArray(v) ? v.map((x) => num(x, what)) : (() => { throw new UsageError(`${what} must be a list of numbers`); })()));
  const tolerances = { ...DEFAULT_TOLERANCES, ...((raw.tolerances ?? {}) as Partial<BenchTolerances>) };
  for (const k of Object.keys((raw.tolerances ?? {}) as object)) if (!(k in DEFAULT_TOLERANCES)) throw new UsageError(`unknown tolerance "${k}"`);
  const timing = { ...DEFAULT_TIMING, ...((raw.timing ?? {}) as Partial<BenchTiming>) };
  for (const k of Object.keys((raw.timing ?? {}) as object)) if (!(k in DEFAULT_TIMING)) throw new UsageError(`unknown timing key "${k}"`);
  const modes = raw.modes === undefined ? [...ALL_MODE_KEYS] : (raw.modes as string[]);
  const cfg: BenchConfig = { pad, commands, skills: nums(raw.skills, 'skills', SKILLS_FULL), modes, powers: nums(raw.powers, 'powers', POWERS_FULL), tolerances, timing };
  matrixCells(cfg); // a bad mode or power throws here, before a browser opens
  return cfg;
}

export function loadConfig(path: string): BenchConfig { return parseConfig(readFileSync(path, 'utf8')); }

/** The outdoor cell of a landblock-local point (the 24 m cells, x major: 1 + 8 * floor(x / 24) + floor(y / 24)). */
export function outdoorCell(landblock: string, x: number, y: number): number {
  return ((parseInt(landblock.slice(2), 16) << 16) | (1 + Math.floor(x / 24) * 8 + Math.floor(y / 24))) >>> 0;
}

const hex8 = (n: number): string => `0x${n.toString(16).toUpperCase().padStart(8, '0')}`;

/** Fill a template's `{name}` slots; a slot with no value throws (an unfilled `{delta}` must never reach the server). */
export function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_m, k: string) => {
    if (!(k in vars)) throw new UsageError(`the command template "${template}" has an unknown slot {${k}}`);
    return String(vars[k]);
  });
}

export const teleportCommand = (cfg: BenchConfig): string => fill(cfg.commands.teleport, {
  cell: hex8(outdoorCell(cfg.pad.landblock, cfg.pad.x, cfg.pad.y)), x: cfg.pad.x.toFixed(2), y: cfg.pad.y.toFixed(2), z: cfg.pad.z.toFixed(2),
});

export interface Args {
  character: string | null;
  config: string;
  /** `quick` = the first watched round, `full` = the config's matrix, null = the config as it stands (flags may narrow it). */
  preset: 'quick' | 'full' | null;
  skills: number[] | null;
  modes: string[] | null;
  powers: number[] | null;
  /** A visible browser, a pause between jumps, a progress line in the page title. */
  watch: boolean;
  pauseMs: number | null;
  refill: 'jump' | 'skill';
  resume: string | null;
  out: string | null;
  /** Earlier debts the owner has paid: `--debt-settled <run dir>@<at>` (the exact token the refusal prints), repeatable (or comma-separated). */
  debtSettled: string[];
  label: string;
  attach: string | undefined;
  port: number;
  profile: string;
  /** Print the plan (the cells, the sim lines, the estimate) and exit without a browser. */
  plan: boolean;
  help: boolean;
}

export const USAGE = [
  'usage: npx tsx tools/playtest/jump-bench.ts --character "<Developer/Admin character>" [--preset quick|full] [--skills 150,300] [--modes F-run,up] [--powers 0.3,1.0]',
  '         [--watch] [--pause-ms 1500] [--refill jump|skill] [--resume <verification/jump-bench/<stamp>>] [--out <dir>] [--label <name>] [--config <file>]',
  '         [--debt-settled <run dir>@<at>]  (a run that left the Jump skill changed blocks the next one until its owed amount is paid and acknowledged here)',
  '         [--attach <cdp url>] [--port <vite port>] [--profile <ac-agent profile>] [--plan] [--help]',
  'This is a LIVE tool: it takes the live-stack lock, so it runs through `sim submit` only (--plan prints the lines).',
].join('\n');

const VALUE = new Set(['character', 'config', 'preset', 'skills', 'modes', 'powers', 'pause-ms', 'refill', 'resume', 'out', 'debt-settled', 'label', 'attach', 'port', 'profile']);
const BOOL = new Set(['watch', 'plan', 'help']);

export const DEFAULT_CONFIG_PATH = 'tools/playtest/jump-bench.config.json';

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): Args {
  const vals = new Map<string, string>();
  const bools = new Set<string>();
  const settled: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) throw new UsageError(`unexpected argument ${a}`);
    const eq = a.indexOf('=');
    const name = (eq < 0 ? a.slice(2) : a.slice(2, eq));
    if (BOOL.has(name)) { bools.add(name); continue; }
    if (!VALUE.has(name)) throw new UsageError(`unknown flag --${name}`);
    const v = eq >= 0 ? a.slice(eq + 1) : argv[++i];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`--${name} needs a value`);
    if (name === 'debt-settled') { for (const tok of v.split(',').map((x) => x.trim()).filter(Boolean)) { parseSettleToken(tok); settled.push(tok); } } else vals.set(name, v);
  }
  const list = <T>(name: string, conv: (s: string) => T): T[] | null => { const v = vals.get(name); return v === undefined ? null : v.split(',').map((s) => s.trim()).filter(Boolean).map(conv); };
  const numOf = (name: string, s: string): number => { const n = Number(s); if (!Number.isFinite(n)) throw new UsageError(`--${name}: "${s}" is not a number`); return n; };
  const preset = vals.get('preset') ?? null;
  if (preset !== null && preset !== 'quick' && preset !== 'full') throw new UsageError('--preset is quick or full');
  const refill = vals.get('refill') ?? 'jump';
  if (refill !== 'jump' && refill !== 'skill') throw new UsageError('--refill is jump or skill');
  const modes = list('modes', (s) => s);
  for (const m of modes ?? []) if (!modeFromKey(m)) throw new UsageError(`unknown mode "${m}" (known: ${ALL_MODE_KEYS.join(', ')})`);
  const watch = bools.has('watch');
  const pause = vals.get('pause-ms');
  return {
    character: vals.get('character') ?? env.AC_CHARACTER ?? null,
    config: vals.get('config') ?? DEFAULT_CONFIG_PATH,
    preset: preset as Args['preset'],
    skills: list('skills', (s) => numOf('skills', s)), modes, powers: list('powers', (s) => numOf('powers', s)),
    watch, pauseMs: pause === undefined ? (watch ? 1500 : null) : numOf('pause-ms', pause), refill: refill as Args['refill'],
    resume: vals.get('resume') ?? null, out: vals.get('out') ?? null, debtSettled: settled, label: vals.get('label') ?? (preset ?? 'bench'),
    attach: vals.get('attach') ?? env.AC_ATTACH ?? undefined, port: vals.get('port') === undefined ? 3231 : numOf('port', vals.get('port')!),
    profile: vals.get('profile') ?? 'jump-bench', plan: bools.has('plan'), help: bools.has('help'),
  };
}

/** The matrix a run covers: the preset, else the config, narrowed by any list flag (a flag replaces that axis outright). */
export function matrixFor(args: Pick<Args, 'preset' | 'skills' | 'modes' | 'powers'>, cfg: Pick<BenchConfig, 'skills' | 'modes' | 'powers'>): MatrixSpec {
  const base: MatrixSpec = args.preset === 'quick' ? QUICK : args.preset === 'full' ? { skills: SKILLS_FULL, modes: ALL_MODE_KEYS, powers: POWERS_FULL } : cfg;
  return { skills: args.skills ?? base.skills, modes: args.modes ?? base.modes, powers: args.powers ?? base.powers };
}

/** Keys of the rows a resume keeps: judged rows and skipped ones. An error row is run again. */
export function doneKeys(rows: readonly Pick<BenchRow, 'key' | 'status'>[]): Set<string> {
  return new Set(rows.filter((r) => r.status !== 'error').map((r) => r.key));
}

/** rows.jsonl text to rows; a torn last line (the run was killed mid-write) is dropped, any other bad line throws. */
export function parseRows(text: string): BenchRow[] {
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  const out: BenchRow[] = [];
  lines.forEach((l, i) => {
    try { out.push(JSON.parse(l) as BenchRow); } catch (e) { if (i !== lines.length - 1) throw new UsageError(`rows.jsonl line ${i + 1} is not JSON: ${(e as Error).message}`); }
  });
  return out;
}

/**
 * Seconds one jump takes, an ESTIMATE from the drive's own phases, not a measurement: the teleport wait and the settle, the charge (power x 1 s), the flight,
 * the coast to rest, the commands, and the pause. The live numbers replace this after the first watched round.
 */
export function estimateJumpSeconds(power: number, flightS: number, pauseMs: number, timing: BenchTiming = DEFAULT_TIMING): number {
  const settle = (timing.teleportWaitMs + timing.settleHoldMs + 2 * timing.pollMs) / 1000;
  return settle + 0.5 /* restore commands */ + 0.3 /* frames to see the press */ + power + flightS + 1.5 /* coast to rest */ + pauseMs / 1000;
}

export function estimateMatrixMinutes(spec: MatrixSpec, pauseMs: number, timing: BenchTiming = DEFAULT_TIMING): number {
  // The flight time is 2 up / g, up from the launch formula at the cell's skill and power (a character with burden 0.3).
  let s = 0;
  for (const c of matrixCells(spec)) {
    const up = launchUp({ jumpSkill: c.skill, burden: 0.3, runRate: 1, chargeSeconds: 1 }, c.power);
    s += estimateJumpSeconds(c.power, (2 * up) / 9.8, pauseMs, timing);
  }
  return Math.round((s / 60) * 10) / 10;
}

/** The `sim submit` line for a run of this tool. `--machine main`: a live run goes there, with the owner watching (owner ruling). */
export function simSubmitLine(o: { worktree: string; budgetMin: number; label: string; toolArgs: string[]; watch: boolean }): string {
  return [
    'sim submit --class batch --no-page', `--budget ${o.budgetMin}m`, '--machine main', `--source worktree:${o.worktree}`, '--repo dreamweave-web', `--label ${o.label}`,
    '--pull verification/jump-bench', '--', 'npx tsx tools/playtest/jump-bench.ts', ...o.toolArgs,
  ].join(' ');
}

/** How far the feet z of the first settle may be from the config's `pad.z`, m (the terrain under a 0.1 m drop, with slack for a slope the dat does not show). */
export const PAD_Z_TOL_M = 1.5;

/** The pad the loop is held to, from the config: the heading, the room, and the cell and height the first settle must find. */
export function padOf(cfg: BenchConfig): BenchPad {
  return {
    headingDeg: cfg.pad.headingDeg, halfExtentM: cfg.pad.halfExtentM, ceilingM: cfg.pad.ceilingM,
    expect: { cell: outdoorCell(cfg.pad.landblock, cfg.pad.x, cfg.pad.y), z: cfg.pad.z, zTolM: PAD_Z_TOL_M },
  };
}

export interface OwedIO {
  /** Write owed.json (synchronously: a signal handler uses this). */
  writeFile(json: string): void;
  /** One console line (synchronously). */
  log(line: string): void;
  now(): string;
}

/**
 * The Jump skill the character still owes, kept where a killed run can still find it: owed.json is rewritten on every change, the line is printed
 * at once, again at the end whatever way the run ended, and again from a SIGINT / SIGTERM handler (which only writes and prints, never awaits the page).
 */
export class OwedLedger {
  delta = 0;
  note = 'no skill change made yet';
  /** Set when the restore could not be verified (so `delta` 0 may mean "unknown"). */
  unverified: string | null = null;
  /** A `@modifyskill Jump <n>` that was about to be sent when the record was made: it may or may not have landed. */
  pending: number | null = null;
  private lastLogged: string | null = null;
  constructor(private readonly io: OwedIO) {}

  private record(): string {
    return JSON.stringify({
      owedDelta: this.delta, pending: this.pending, unverified: this.unverified, why: this.note, at: this.io.now(),
      apply: this.delta === 0 ? null : `@modifyskill Jump ${this.delta}`,
    });
  }

  update(delta: number, why: string, pending: number | null = null): void {
    this.delta = delta;
    this.note = why;
    this.pending = pending;
    if (delta === 0 && pending === null) this.unverified = null;
    this.io.writeFile(this.record());
    if (this.owing) { const l = this.line(); if (l !== this.lastLogged) { this.lastLogged = l; this.io.log(l); } }
  }

  line(prefix = ''): string {
    const parts: string[] = [];
    if (this.delta !== 0) parts.push(`apply \`@modifyskill Jump ${this.delta}\` as the character`);
    if (this.pending !== null) parts.push(`a \`@modifyskill Jump ${this.pending}\` was being sent and may or may not have landed (apply \`@modifyskill Jump ${-this.pending + this.delta}\` only if the base reads changed)`);
    if (!parts.length) parts.push('the amount is unknown: read the base Jump skill and compare it with the one in run.json / the first @modifyskill line');
    return `[jump-bench] SKILL RESTORE OWED${prefix}: ${parts.join('; ')} (${this.note})${this.unverified ? `; restore not verified: ${this.unverified}` : ''}`;
  }

  /** Whether something is owed or unknown. */
  get owing(): boolean { return this.delta !== 0 || this.pending !== null || this.unverified !== null; }

  /** The end of the run, however it ended: print the debt if there is one. */
  finish(restoreError: string | null): void {
    if (restoreError) this.unverified = restoreError;
    this.io.writeFile(this.record());
    if (this.owing) this.io.log(this.line());
  }

  /** SIGINT / SIGTERM: print the debt NOW (the page may be gone), whatever it is. */
  onSignal(sig: string): void {
    this.io.log(this.owing ? this.line(` (${sig})`) : `[jump-bench] ${sig}: no skill debt recorded (${this.note})`);
  }
}

/** `runBench` with the debt reported on every way out: a normal end, a throw (a dead page, a failed row write). */
export async function runBenchGuarded(host: BenchHost, o: BenchOptions, ledger: OwedLedger): Promise<BenchResult> {
  const opts: BenchOptions = { ...o, onOwed: (d, why, pending) => { ledger.update(d, why, pending ?? null); o.onOwed?.(d, why, pending); } };
  try {
    const r = await runBench(host, opts);
    ledger.finish(r.restoreError);
    return r;
  } catch (e) {
    ledger.finish(`the run threw: ${(e as Error)?.message ?? String(e)}`);
    throw e;
  }
}

/** Write `text` to `file` through a temp file in the same dir and a rename: a kill mid-write leaves the old file, never a truncated one. */
export function atomicWriteFileSync(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  try { writeFileSync(tmp, text); renameSync(tmp, file); } catch (e) { try { rmSync(tmp, { force: true }); } catch { /* nothing to clean */ } throw e; }
}

/** The fixed place, outside any worktree and any sim job tree, where each character's debt is kept (`DW_JUMP_BENCH_LEDGER_DIR` overrides the dir). */
export function ledgerFileFor(character: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const dir = env.DW_JUMP_BENCH_LEDGER_DIR ?? join(home, '.cache', 'dw-jump-bench');
  return join(dir, `owed-${character.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
}

/**
 * The writer the ledger's `writeFile` seam uses: the run dir's owed.json and the character's ledger file, each atomic and each tried even when the
 * other fails (a full disk in the run dir must not hide the debt from the ledger, or the reverse).
 */
export function makeOwedWriter(o: { runDir: string; ledgerFile: string; character: string; write?: (file: string, text: string) => void; onError?: (file: string, e: unknown) => void }): (json: string) => void {
  const write = o.write ?? atomicWriteFileSync;
  return (json) => {
    const targets: Array<[string, string]> = [[join(o.runDir, 'owed.json'), json], [o.ledgerFile, JSON.stringify({ ...JSON.parse(json) as object, character: o.character, runDir: o.runDir })]];
    for (const [file, text] of targets) { try { write(file, text); } catch (e) { o.onError?.(file, e); } }
  };
}

export interface UnpaidDebt {
  /** The run dir the debt belongs to (a ledger entry's `runDir`, or the dir holding owed.json). */
  dir: string;
  /** The delta to apply (`@modifyskill Jump <owedDelta>`); null when the file could not be read (the amount is unknown). */
  owedDelta: number | null;
  /** A `@modifyskill` that was about to be sent when the run died: it may not have landed. */
  pending: number | null;
  unverified: string | null;
  why: string;
  /** Where it was found: a run dir's owed.json, or the character's ledger. */
  source: 'dir' | 'ledger';
  file: string;
  /** The `at` of the record (a settled marker is only good for the record it acknowledged). */
  at: string | null;
  /** A record with no `at` (an unreadable file) is told apart by the file's mtime and size: a settled marker is good for that file as it is. */
  fingerprint: string | null;
}

export interface DebtScan { unpaid: UnpaidDebt[]; acknowledged: UnpaidDebt[] }

/** A record with no `at` (an unreadable file) is named `unreadable:<fingerprint>`: the token is good for that file as it is, never for a later one. */
export const UNREADABLE_AT = 'unreadable';
const unreadableAt = (d: Pick<UnpaidDebt, 'fingerprint'>): string => `${UNREADABLE_AT}:${d.fingerprint}`;

/** `<run dir>@<at>`: the record itself, not the dir (a later debt in the same dir has another `at`). The dir may contain `@`; the `at` is after the last one. */
export function parseSettleToken(tok: string): { dir: string; at: string } {
  const i = tok.lastIndexOf('@');
  if (i <= 0 || i === tok.length - 1) throw new UsageError(`--debt-settled "${tok}": name the record as <run dir>@<at> (the refusal prints the exact token), or the <run dir>@${UNREADABLE_AT}:<fingerprint> it prints for a file that cannot be read`);
  const at = tok.slice(i + 1);
  if (at === UNREADABLE_AT) throw new UsageError(`--debt-settled "${tok}": a bare @${UNREADABLE_AT} names no file; copy the whole token the refusal prints (<run dir>@${UNREADABLE_AT}:<fingerprint>)`);
  return { dir: tok.slice(0, i), at };
}

/** The token that acknowledges this record, as the refusal prints it. */
export function settleToken(d: Pick<UnpaidDebt, 'dir' | 'at' | 'fingerprint'>): string { return `${d.dir}@${d.at ?? unreadableAt(d)}`; }

/** A record is acknowledged only by a token naming its FULL dir path and its own `at` (`unreadable:<fingerprint>` for a record with none). */
function isPaid(paid: ReadonlyArray<{ dir: string; at: string }>, d: UnpaidDebt): boolean {
  const at = d.at ?? unreadableAt(d);
  const dir = resolve(d.dir);
  return paid.some((p) => p.dir === dir && p.at === at);
}

function fingerprintOf(file: string): string | null { try { const st = statSync(file); return `${st.mtimeMs}:${st.size}`; } catch { return null; } }

/** One owed.json or ledger file: the debt it shows, or null when it shows none. */
function debtOfFile(file: string, source: 'dir' | 'ledger', dirOf: (j: Record<string, unknown>) => string): UnpaidDebt | null {
  if (!existsSync(file)) return null;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const delta = typeof j.owedDelta === 'number' ? j.owedDelta : null;
    const unverified = typeof j.unverified === 'string' ? j.unverified : null;
    const pending = typeof j.pending === 'number' ? j.pending : null;
    const at = typeof j.at === 'string' ? j.at : null;
    const base = { dir: dirOf(j), pending, unverified, why: typeof j.why === 'string' ? j.why : '', source, file, at, fingerprint: at === null ? fingerprintOf(file) : null };
    if (delta === null) return { ...base, owedDelta: null, why: `${basename(file)} has no owedDelta number` };
    if (delta !== 0 || unverified !== null || pending !== null) return { ...base, owedDelta: delta };
    return null;
  } catch (e) {
    return { dir: dirOf({}), owedDelta: null, pending: null, unverified: null, why: `${basename(file)} cannot be read: ${(e as Error).message}`, source, file, at: null, fingerprint: fingerprintOf(file) };
  }
}

/** A run dir's debt, unless a `settled.json` there acknowledges this very record. */
function debtOfDir(dir: string): UnpaidDebt | null {
  const d = debtOfFile(join(dir, 'owed.json'), 'dir', () => dir);
  if (!d) return null;
  const marker = join(dir, 'settled.json');
  if (existsSync(marker)) {
    // The marker is good for the record it names: its `at`, or for a record with none (an unreadable file) the file's fingerprint (mtime and size).
    try {
      const m = JSON.parse(readFileSync(marker, 'utf8')) as { owedAt?: unknown; fingerprint?: unknown };
      if (d.at !== null ? m.owedAt === d.at : (m.owedAt ?? null) === null && typeof m.fingerprint === 'string' && m.fingerprint === d.fingerprint) return null;
    } catch { /* an unreadable marker settles nothing */ }
  }
  return d;
}

/**
 * Every debt an earlier run left, from three places: the run dirs under the runs root, any other run dir this run will use (`--resume` / `--out`),
 * and the character's ledger outside the tree. A record named by a `settled` token (`<full run dir>@<at>`; relative dirs resolve against `cwd`) is `acknowledged`, not `unpaid`.
 * A dir's record and its ledger twin (the same run dir and `at`) are both returned, so one token acknowledges both; `debtRefusal` shows the pair once.
 */
export function scanDebts(o: { root: string; extraDirs?: string[]; ledgerFile?: string | null; settled: string[]; cwd?: string }): DebtScan {
  const paid = o.settled.map((t) => { const p = parseSettleToken(t); return { dir: resolve(o.cwd ?? process.cwd(), p.dir), at: p.at }; });
  const dirs: string[] = [];
  if (existsSync(o.root)) for (const name of readdirSync(o.root).sort()) dirs.push(join(o.root, name));
  for (const d of o.extraDirs ?? []) if (!dirs.some((x) => resolve(x) === resolve(d))) dirs.push(d);
  const found: UnpaidDebt[] = [];
  for (const dir of dirs) { const d = debtOfDir(dir); if (d) found.push(d); }
  if (o.ledgerFile) {
    const l = debtOfFile(o.ledgerFile, 'ledger', (j) => (typeof j.runDir === 'string' ? j.runDir : o.ledgerFile!));
    if (l) found.push(l);
  }
  const unpaid: UnpaidDebt[] = []; const acknowledged: UnpaidDebt[] = [];
  for (const d of found) (isPaid(paid, d) ? acknowledged : unpaid).push(d);
  return { unpaid, acknowledged };
}

/** Back-compat: the unpaid debts among the run dirs under `root`. */
export function findUnpaidDebts(root: string, settled: string[], cwd?: string): UnpaidDebt[] {
  return scanDebts({ root, settled, ...(cwd ? { cwd } : {}) }).unpaid;
}

/**
 * The owner acknowledged these debts (`--debt-settled`): write the marker that stops them blocking later runs. A run dir gets `settled.json` naming the
 * record it acknowledged (a LATER debt in the same dir has another `at` and blocks again); the ledger is rewritten as paid.
 */
export function markSettled(debts: UnpaidDebt[], now: string, write: (file: string, text: string) => void = atomicWriteFileSync): void {
  for (const d of debts) {
    if (d.source === 'dir') write(join(d.dir, 'settled.json'), JSON.stringify({ owedAt: d.at, fingerprint: d.fingerprint, settledAt: now, owedDelta: d.owedDelta, pending: d.pending, unverified: d.unverified }));
    else write(d.file, JSON.stringify({ owedDelta: 0, pending: null, unverified: null, why: 'settled by the owner (--debt-settled)', at: now, apply: null, runDir: d.dir, settled: { was: { owedDelta: d.owedDelta, pending: d.pending, unverified: d.unverified, at: d.at } } }));
  }
}

/** The refusal printed when an earlier run's debt is unpaid: the amount, the dir, and how to acknowledge it. */
export function debtRefusal(debts: UnpaidDebt[]): string {
  const L = ['[jump-bench] refusing to start: an earlier run left the Jump skill changed and nobody has paid it back:'];
  // A dir's record and its ledger twin (same dir, same `at`) are one debt, shown once; one token acknowledges both.
  const shown = debts.filter((d, i) => !(d.source === 'ledger' && d.at !== null && debts.some((e, k) => k !== i && e.source === 'dir' && e.at === d.at && resolve(e.dir) === resolve(d.dir))));
  for (const d of shown) {
    const amount = d.owedDelta === null ? 'amount UNKNOWN'
      : d.owedDelta !== 0 ? `owed \`@modifyskill Jump ${d.owedDelta}\``
        : d.pending !== null ? 'nothing confirmed, but a change was being sent when the run died' : 'the restore was never verified, so the amount is unknown';
    const pend = d.pending !== null ? `; a \`@modifyskill Jump ${d.pending}\` was being sent and may not have landed: read the base Jump skill first` : '';
    L.push(`  - ${d.dir}${d.source === 'ledger' ? ' (from the character ledger ' + d.file + ')' : ''}: ${amount}${pend}${d.unverified ? ` (restore not verified: ${d.unverified})` : ''}${d.why ? ` [${d.why}]` : ''}`);
    L.push(`      once paid: --debt-settled ${settleToken(d)}`);
  }
  L.push('Pay it as the character (read the base Jump skill first), then re-run with the `--debt-settled` token printed under each one: it names that record only (a later debt in the same dir needs its own token), and writes a marker, so it is asked for once.');
  return L.join('\n');
}

/** The process seam the signal handlers need. */
export interface SignalProc {
  once(ev: 'SIGINT' | 'SIGTERM', fn: () => void): unknown;
  off(ev: 'SIGINT' | 'SIGTERM', fn: () => void): unknown;
}

/** Register the SIGINT / SIGTERM handlers (each prints the debt through `ledger`, then calls `then`); the returned function removes both. */
export function installOwedSignalHandlers(proc: SignalProc, ledger: OwedLedger, then: (sig: string) => void): () => void {
  const onInt = (): void => { ledger.onSignal('SIGINT'); then('SIGINT'); };
  const onTerm = (): void => { ledger.onSignal('SIGTERM'); then('SIGTERM'); };
  proc.once('SIGINT', onInt);
  proc.once('SIGTERM', onTerm);
  return () => { proc.off('SIGINT', onInt); proc.off('SIGTERM', onTerm); };
}
