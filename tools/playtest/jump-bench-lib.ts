/**
 * jump-bench-lib: the pure parts of tools/playtest/jump-bench.ts (arguments, the config file, the pad's `@teleloc`, resuming from rows.jsonl, the
 * `sim submit` lines and the duration estimate). No page, no clock, no files except the two readers the tool hands a path to.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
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
  /** Earlier run dirs whose Jump skill debt the owner has paid: `--debt-settled <dir>`, repeatable (or comma-separated). */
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
  '         [--debt-settled <run dir>]  (a run that left the Jump skill changed blocks the next one until its owed amount is paid and acknowledged here)',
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
    if (name === 'debt-settled') settled.push(...v.split(',').map((x) => x.trim()).filter(Boolean)); else vals.set(name, v);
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
  constructor(private readonly io: OwedIO) {}

  update(delta: number, why: string): void {
    this.delta = delta;
    this.note = why;
    if (delta === 0) this.unverified = null;
    this.io.writeFile(JSON.stringify({ owedDelta: delta, unverified: this.unverified, why, at: this.io.now(), apply: delta === 0 ? null : `@modifyskill Jump ${delta}` }));
    if (delta !== 0) this.io.log(this.line());
  }

  line(prefix = ''): string {
    const how = this.delta !== 0 ? `apply \`@modifyskill Jump ${this.delta}\` as the character` : 'the amount is unknown: read the base Jump skill and compare it with the one in run.json / the first @modifyskill line';
    return `[jump-bench] SKILL RESTORE OWED${prefix}: ${how} (${this.note})${this.unverified ? `; restore not verified: ${this.unverified}` : ''}`;
  }

  /** Whether something is owed or unknown. */
  get owing(): boolean { return this.delta !== 0 || this.unverified !== null; }

  /** The end of the run, however it ended: print the debt if there is one. */
  finish(restoreError: string | null): void {
    if (restoreError) this.unverified = restoreError;
    this.io.writeFile(JSON.stringify({ owedDelta: this.delta, unverified: this.unverified, why: this.note, at: this.io.now(), apply: this.delta === 0 ? null : `@modifyskill Jump ${this.delta}` }));
    if (this.owing) this.io.log(this.line());
  }

  /** SIGINT / SIGTERM: print the debt NOW (the page may be gone), whatever it is. */
  onSignal(sig: string): void {
    this.io.log(this.owing ? this.line(` (${sig})`) : `[jump-bench] ${sig}: no skill debt recorded (${this.note})`);
  }
}

/** `runBench` with the debt reported on every way out: a normal end, a throw (a dead page, a failed row write). */
export async function runBenchGuarded(host: BenchHost, o: BenchOptions, ledger: OwedLedger): Promise<BenchResult> {
  const opts: BenchOptions = { ...o, onOwed: (d, why) => { ledger.update(d, why); o.onOwed?.(d, why); } };
  try {
    const r = await runBench(host, opts);
    ledger.finish(r.restoreError);
    return r;
  } catch (e) {
    ledger.finish(`the run threw: ${(e as Error)?.message ?? String(e)}`);
    throw e;
  }
}

export interface UnpaidDebt {
  dir: string;
  /** The delta to apply (`@modifyskill Jump <owedDelta>`); null when the file could not be read (the amount is unknown). */
  owedDelta: number | null;
  unverified: string | null;
  why: string;
}

/**
 * Earlier runs that left the character's Jump skill changed: every `<root>/*\/owed.json` that shows a nonzero or an unverified debt (or cannot be
 * read at all, which is a debt of unknown size). A dir listed in `settled` (by path or by its name) has been paid and acknowledged by the owner.
 */
export function findUnpaidDebts(root: string, settled: string[]): UnpaidDebt[] {
  if (!existsSync(root)) return [];
  const paid = new Set(settled.flatMap((d) => [resolve(d), basename(resolve(d))]));
  const out: UnpaidDebt[] = [];
  for (const name of readdirSync(root).sort()) {
    const dir = join(root, name);
    const file = join(dir, 'owed.json');
    if (!existsSync(file)) continue;
    if (paid.has(resolve(dir)) || paid.has(name)) continue;
    try {
      const j = JSON.parse(readFileSync(file, 'utf8')) as { owedDelta?: unknown; unverified?: unknown; why?: unknown };
      const delta = typeof j.owedDelta === 'number' ? j.owedDelta : null;
      const unverified = typeof j.unverified === 'string' ? j.unverified : null;
      if (delta === null) out.push({ dir, owedDelta: null, unverified, why: 'owed.json has no owedDelta number' });
      else if (delta !== 0 || unverified !== null) out.push({ dir, owedDelta: delta, unverified, why: typeof j.why === 'string' ? j.why : '' });
    } catch (e) {
      out.push({ dir, owedDelta: null, unverified: null, why: `owed.json cannot be read: ${(e as Error).message}` });
    }
  }
  return out;
}

/** The refusal printed when an earlier run's debt is unpaid: the amount, the dir, and how to acknowledge it. */
export function debtRefusal(debts: UnpaidDebt[]): string {
  const L = ['[jump-bench] refusing to start: an earlier run left the Jump skill changed and nobody has paid it back:'];
  for (const d of debts) {
    const amount = d.owedDelta === null ? 'amount UNKNOWN' : d.owedDelta !== 0 ? `owed \`@modifyskill Jump ${d.owedDelta}\`` : 'the restore was never verified, so the amount is unknown';
    L.push(`  - ${d.dir}: ${amount}${d.unverified ? ` (restore not verified: ${d.unverified})` : ''}${d.why ? ` [${d.why}]` : ''}`);
  }
  L.push('Pay it as the character (read the base Jump skill first), then re-run with `--debt-settled <run dir>` for each one.');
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
