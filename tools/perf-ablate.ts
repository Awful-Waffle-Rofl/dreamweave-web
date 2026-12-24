/**
 * perf-ablate - cost attribution by object kind (plan: docs/superpowers/specs/2026-12-03-perf-lab-plan.md section 3 and PR4).
 *
 *   npx tsx tools/perf-ablate.ts --scenario <name> --ablate a,b [--slices 8] [--slice-ms 4000] [--settle-ms 400]
 *                                [--label L] [--runs-dir D] [--seed N] [--settle-population] [--attended] [--json] [--no-refusal-drop]
 *                                [--gpu-flush-at-begin]   (a GPU-timer discriminator for the legacy whole-render query, off by default: see perf-frame-recorder.ts)
 *   npx tsx tools/perf-ablate.ts --list         the catalog (no browser)
 *   --browser edge|firefox (env AC_BROWSER, default edge) and --attach-bidi <ws url> (env AC_ATTACH_BIDI): `firefox` runs in the lab Firefox (tools/perf-firefox.ts start) over BiDi
 *                                (tools/lib/perf-session-firefox.ts). The Firefox lane has no CPU throttle (a scenario with measure.throttle > 1 exits 64), no CPU profile and no GPU timer
 *                                (gpuMs stays absent), and refuses a page whose performance.now() step is over 100 us (exit 3: the lab profile lost its timer pref). ablate.json then carries
 *                                `browser: {name, version}` and `timerStepUs`; an Edge run's ablate.json is unchanged.
 *
 * One login, `gotoScenarioTask` (the scenario's pins), then ONE standing-still session of interleaved slices: base, ablation, base, ablation ...
 * (tools/lib/perf-ablate-lib.ts). Ablation is the only evidence that attributes a shared code path (matrix walk, draw submission) to an object kind;
 * the counts it prints under `context` are never cost. Each ablation row carries the primary metric (per-frame WORK time, the frameStep total), every
 * phase and the render split, each as `deltaMs` (ablated minus base: negative means the ablated work cost that much) with a bootstrap CI over slices
 * and the within-session base/base noise floor, all from tools/lib/perf-stats.ts. A row whose control did not observe the effect, or whose revert did
 * not restore the scene, is REFUSED: it carries the evidence and no deltas.
 *
 * Refusal drop (default on, `--no-refusal-drop` runs the fixed schedule of `--slices` cycles): after each complete cycle a row whose REFUSAL is already settled (a base quantity of 0, a control that did not take
 * effect, a revert that did not restore: each only gets truer with more slices) loses its ablation slice from the remaining cycles and is refused with the same class of reason the full run gives (a vacuous row waits for a second cycle first), so a vacuous row no longer
 * burns the ablation slices it would be refused after. Only ablation slices are dropped: every base slice still runs, so the noise floor of every measured row is built from the same base slices as the full run's. A row that is
 * still measured always runs every cycle: no verdict is decided early and the measurement quantity is not reduced. A run in which every row has been dropped ends there.
 * ablate.json `refusalDrop` says which rows were dropped, after which cycle and why, and how many slices ran. Replay stored runs offline with tools/perf-ablate-replay.ts.
 *
 * Writes <runs-dir>/<label>/ablate.json (default runs dir ~/perf-lab/runs).
 *
 * Exit codes (the perf-lab convention, tools/lib/perf-preflight.ts): 0 every requested row has a verdict; 10 the preflight skipped (a reason, e.g. the owner is
 * active); 2 the preflight could not decide (a check errored); 64 (EX_USAGE) bad arguments or an unknown scenario; 3 the page renders on a software rasteriser
 * (SwiftShader, llvmpipe, Microsoft Basic Render Driver: tools/lib/perf-renderer.ts), the teleport never landed, a pin did not
 * hold, the population did not settle or match, or a row was refused for any reason but being VACUOUS (its base quantity was 0: recorded as data, exit unchanged); 1 an unexpected failure (records.partial.json holds what was recorded); 75 another tool holds the account (game-session).
 *
 * LIVE WIRING (plan section 5): the live path runs under `runLive` (tools/lib/perf-preflight.ts): the live-stack lock and the vitest lock first, then the
 * preflight (Windows idle time, bridge sessions, acclient.exe, ports), then the session; the lock is held until the session is closed. The preflight
 * facts are recorded in ablate.json. `--settle-population` runs the population lib's settle and expectation gate (perf-world-reset's) after the teleport
 * and before the first slice, and records the settled fingerprint. `--attended` is for the OWNER at the machine: the preflight's Windows-idle minimum becomes 0
 * (every other check still runs) and `attended: true` is recorded in ablate.json and the summary, so a number taken with a person at the keyboard is never
 * mistaken for an unattended one. The WebGL renderer string, canvas size and DPR are recorded too, with the base work ms per frame. A live run still needs, from the caller, a muted attached Edge (--mute-audio) and
 * AC_DW_FILES_DIR_BROWSER in Windows spelling.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ABLATIONS, ABLATION_NAMES, ablationBaseParams, ablationByName, type Ablation } from './lib/ablations.ts';
import {
  ABLATE_SCHEMA, FRAME_RATE_NOTE, PRIMARY_METRIC, frameRateHeader, frameRateRowLine, refreshWarning, ScheduleError, analyze, assertFloorSupport, runAdaptive,
  type AblateAnalysis, type AblationRow, type RowDrop,
} from './lib/perf-ablate-lib.ts';
import { DEFAULT_PORTS, EXIT_PREFLIGHT_ERROR, EXIT_PREFLIGHT_SKIP, idleOverrideProblem, runLive, type LockOpts, type PreflightOpts, type PreflightResult } from './lib/perf-preflight.ts';
import { MIN_SESSIONS_PER_ARM } from './lib/perf-stats.ts';
import { formatRenderer, readRenderer, rendererChanges, type RendererRecord } from './lib/perf-renderer.ts';
import { settleAndGate, type Fingerprint, type SettleGateResult } from './lib/population.ts';
import { CrowdSpawnError, CrowdTargetError, assertLocalCrowdTarget, cleanupCrowdIfAny, judgeStationarity, describeEmptySpots, maxMissingPlanned, scenarioOrigin, snapshotCrowdTask, type CrowdSnapshot, type StationarityVerdict } from './lib/crowd-spawn.ts';
import { COMBAT_CHAT_RULE_TEXT, COMBAT_ENGAGE_M, judgeCombat, probeCombat, type CombatVerdict } from './lib/combat-gate.ts';
import { CHAT_METER } from './lib/ablations.ts';
import type { PreparedScenario, StepSessionMarker } from './lib/perf-step-prep.ts';
import { DEFAULT_FIREFOX_PORT } from './perf-firefox.ts';
import { BrowserArgError, BrowserSessionError, attachBidiFrom, browserFrom, firefoxScenarioProblem, ownBidiPort, type BrowserIdentity, type BrowserName } from './lib/perf-browser.ts';
import type { OpenFirefoxPerfSession } from './lib/perf-session-firefox.ts';
import { gotoFailureText, gotoScenarioTask, needsLocalOnly, loadScenario, readPinsTask, type GotoResult, type PerfPage, type PerfScenario, type PinCheck, type PinReport } from './lib/perf-scenario.ts';

export const DEFAULT_RUNS_DIR = join(homedir(), 'perf-lab', 'runs');
export const DEFAULT_SLICES = 8;
export const DEFAULT_SLICE_MS = 4000;
export const DEFAULT_SETTLE_MS = 400;
export const DEFAULT_SEED = 20261204;
export const MIN_SLICE_MS = 500;
/** The window perf-ablate (and the pixel twin, through its session) opens; the step runner sets it before such a step. */
export const LIVE_VIEWPORT = { width: 1568, height: 775 };

export interface AblateOptions {
  scenario: string;
  ablate: string[];
  slices: number;
  sliceMs: number;
  settleMs: number;
  seed: number;
  label: string;
  runsDir: string;
  json: boolean;
  /** Run perf-world-reset's settle and expectation gate after the teleport and before the first slice (the population lib's settleAndGate). */
  settlePopulation: boolean;
  /** Drop a row from the remaining cycles once its refusal is certain (vacuous or dead control and the like): default on, `--no-refusal-drop` runs the fixed schedule. A measured row always runs every cycle. */
  refusalDrop: boolean;
  /** The owner is at the machine: the preflight's idle minimum is 0 (everything else still runs) and the run is marked `attended`. */
  attended: boolean;
  /** --refresh-ms: pin the display refresh interval the slow-frame threshold derives from (default: derived from the intervals). */
  refreshMs?: number;
  /** --gpu-flush-at-begin: gl.flush() right after the whole-frame GPU timer query begins, in every arm (a discriminator for the timer, see perf-frame-recorder.ts). Absent = off. */
  gpuFlushAtBegin?: boolean;
  /** Set by the perf-steps runner only: recorded in ablate.json so a warm, reused session is visible in the result. */
  stepSession?: StepSessionMarker;
  /** `--browser` / AC_BROWSER (parseArgs always sets it, default edge; absent in a hand-built options object means edge). */
  browser?: BrowserName;
  /** A tool that builds its own rows (the reality ladder, tools/perf-ladder.ts) hands them here instead of catalog names; `ablate` then only names them (it is what the summary and the slice count print). */
  rows?: readonly Ablation[];
  /** A node-side read at the end of every slice (the ladder reads document.visibilityState); its answers ride in records.json under `extra`, beside a combat run's own `probe`. */
  sliceProbe?: (page: PerfPage) => Promise<unknown>;
}

/** The two end-of-slice reads a run can carry: a combat scenario's own (`probe`) and a caller's (`extra`). They coexist: a combat run must not lose the caller's read, nor the caller's read replace the combat gate's. */
export function sliceProbeOptions(combatProbe: ((page: PerfPage) => Promise<unknown>) | null, callerProbe: ((page: PerfPage) => Promise<unknown>) | undefined): { sliceProbe?: (page: PerfPage) => Promise<unknown>; extraProbe?: (page: PerfPage) => Promise<unknown> } {
  return { ...(combatProbe ? { sliceProbe: combatProbe } : {}), ...(callerProbe ? { extraProbe: callerProbe } : {}) };
}

export const EXIT_USAGE = 64;
export const EXIT_REFUSED = 3;

export interface LiveSession {
  page: PerfPage;
  /** The Playwright page behind `page` (Edge session only), for a tool that needs CDP (a CPU profile). Absent on the Firefox lane. */
  rawPage?: unknown;
  close(): Promise<void>;
  /** Set by a Firefox session only (the Edge session leaves it out, so an Edge run's ablate.json is unchanged): who measured, and the performance.now() step the timer check saw (us). */
  browser?: BrowserIdentity;
  timerStepUs?: number;
}

/** Runs `fn` under the live-stack lock after a clean preflight, returning the process exit code (perf-preflight's `runLive`: 10 on a skip, 2 on an error, `fn`'s code otherwise). */
export type LiveRunner = (fn: (pf: PreflightResult) => Promise<number>) => Promise<number>;

export interface PerfAblateDeps {
  /** The lock, then the preflight, then `fn`. Default: perf-preflight's `runLive` (see `liveRunner`); tests inject a stub or the real one over temp locks and stubbed commands. */
  runLive: LiveRunner;
  /** Closes every page this process opened (default: game-session's closeOwnPages). Called before the lock is released, even when openSession threw part-way. */
  closeOwnPages: () => Promise<void>;
  /** Logs in and returns the page (default: game-session's enterWorld, the way perf-scenario goto does). */
  openSession: (s: PerfScenario) => Promise<LiveSession>;
  /** Loads a scenario by name (default: perf-lab/scenarios). */
  loadScenario: (name: string) => PerfScenario;
  /** Puts the session into the scenario and applies its pins (default: perf-scenario's gotoScenarioTask, the one pin implementation). */
  goto: (page: PerfPage, s: PerfScenario) => Promise<GotoResult>;
  /** The settle and expectation gate for --settle-population (default: population.ts's settleAndGate, the one implementation perf-world-reset also uses). */
  settle: (page: PerfPage, s: PerfScenario) => Promise<SettleGateResult>;
  /** A pure read of the pins (default: readPinsTask). */
  readPins: (page: PerfPage, s: PerfScenario) => Promise<PinReport>;
  /** End-of-run removal of what the scenario's `population.spawn` created (default: crowd-spawn's cleanupCrowdIfAny; absent = none). Runs before the page closes, also after a failed run. */
  cleanup?: (page: PerfPage, s: PerfScenario) => Promise<unknown>;
  /** The crowd's members as the client holds them now (default: crowd-spawn's snapshotCrowdTask; null = the scenario has no crowd). Read after the settle and again after the last slice: the stationarity gate. Absent = no gate. */
  crowdSnapshot?: (page: PerfPage, s: PerfScenario) => Promise<CrowdSnapshot | null>;
  now: () => Date;
  log: (s: string) => void;
}

/** The real runner, over `runLive` (the options let a test point the locks at temp paths and stub the commands). */
export const liveRunner = (opts: PreflightOpts & LockOpts = {}): LiveRunner => (fn) => runLive(fn, opts);

/** The port of a URL string (the scheme's default when it names none), or null when it does not parse. */
function portOf(url: string): number | null {
  try { const u = new URL(url); return u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80; } catch { return null; }
}

/**
 * The ports this run itself needs pre-started: the game server's (AC_BASE, default http://localhost:3000/, the way game-session's gameUrl reads it) and
 * the attached Edge's debugging endpoint (`--attach [endpoint]` in argv, else AC_ATTACH; a bare --attach means game-session's default http://localhost:9222), and in a
 * `--browser firefox` run the lab Firefox's BiDi port (`--attach-bidi`, AC_ATTACH_BIDI, else 9346).
 */
export function ownPorts(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): number[] {
  const i = argv.indexOf('--attach');
  const attach = i > -1 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : 'http://localhost:9222') : env.AC_ATTACH || undefined;
  // A Firefox run also owns the lab Firefox it attaches to (--attach-bidi, AC_ATTACH_BIDI, else the lab default port). A mistyped value is parseArgs's problem; here it just owns nothing.
  let lab: number | null = null;
  try { lab = ownBidiPort(argv, env); } catch { lab = null; }
  return [portOf(env.AC_BASE ?? 'http://localhost:3000/'), attach ? portOf(attach) : null, lab].filter((p): p is number => p !== null);
}

/**
 * `--preflight-ports <a,b|none>`: the busy-port list stated by the caller, which wins over the one derived from AC_BASE / --attach. `perf-ab --screen` passes the
 * list ITS sessions use (computed from its own environment: the caller's AC_BASE and attach ports exempt), because the child's AC_BASE is perf-ab's static server
 * and could not tell which stack port the caller owns. Null when the flag is absent; a malformed list throws (a mistyped port must not silently check less).
 */
export function preflightPortsFlag(argv: string[]): number[] | null {
  const i = argv.indexOf('--preflight-ports');
  if (i < 0) return null;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('--')) throw new Error('--preflight-ports needs a value (a comma list of ports, or none)');
  if (v === 'none') return [];
  const ports = v.split(',').map((x) => (/^\d+$/.test(x.trim()) ? Number(x) : NaN));
  if (ports.some((n) => !Number.isInteger(n) || n < 1 || n > 65535)) throw new Error(`--preflight-ports must be a comma list of ports or none, got '${v}'`);
  return ports;
}

/**
 * The preflight's busy-port list for THIS run: perf-preflight's DEFAULT_PORTS (Vite 3215, Edge debugging 9345; plus the lab Firefox BiDi 9346 in a Firefox run) minus the ports the run itself needs
 * (CLAUDE.md "Live gfx-ab": the stack is started BEFORE the tool, so those ports are listening by design). Another session on the stack is still
 * caught by the live-stack flock and the bridge session count.
 */
export function preflightPorts(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): number[] {
  const given = preflightPortsFlag(argv);
  if (given) return given;
  const own = new Set(ownPorts(argv, env));
  // The lab Firefox's BiDi port is busy-checked only in a Firefox run (an Edge run is not disturbed by an idle lab Firefox, and must not skip because one is up); there it is
  // exempt when it is the run's own attach endpoint (ownPorts), and busy when it is not (a Firefox run attached elsewhere, with a stranger's lab Firefox on 9346).
  let firefoxRun = false;
  try { firefoxRun = browserFrom(argv, env) === 'firefox'; } catch { firefoxRun = false; }
  return [...DEFAULT_PORTS, ...(firefoxRun ? [DEFAULT_FIREFOX_PORT] : [])].filter((p) => !own.has(p));
}

export const SETTLE_TIMEOUT_MS = 120_000;
export const SETTLE_DEFAULT_RADIUS_M = 60;

/** Parse argv. Throws a one-line message on bad input (exit 2). */
export function parseArgs(argv: string[], now: () => Date = () => new Date(), env: NodeJS.ProcessEnv = process.env): AblateOptions {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument '${a}'`);
    const key = a.slice(2);
    if (['json', 'list', 'settle-population', 'attended', 'no-refusal-drop', 'gpu-flush-at-begin'].includes(key)) { flags.set(key, true); continue; }
    if (!['scenario', 'ablate', 'refresh-ms', 'slices', 'slice-ms', 'settle-ms', 'seed', 'label', 'runs-dir', 'param', 'gpu', 'attach', 'attach-bidi', 'browser', 'preflight-ports'].includes(key)) throw new Error(`unknown flag '${a}'`);
    const v = argv[i + 1];
    if (key === 'gpu') { continue; }
    if (key === 'attach' || key === 'attach-bidi') { if (v !== undefined && !v.startsWith('--')) i++; continue; }
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    i++;
    if (key === 'param' || key === 'preflight-ports' || key === 'browser') continue; // read by game-session's paramArgs / preflightPorts / perf-browser's browserFrom
    flags.set(key, v);
  }
  const refreshRaw = flags.get('refresh-ms');
  const refreshMs = refreshRaw === undefined ? undefined : Number(refreshRaw);
  if (refreshMs !== undefined && !(Number.isFinite(refreshMs) && refreshMs > 0)) throw new Error(`--refresh-ms must be a positive number of milliseconds, got '${String(refreshRaw)}'`);
  const int = (k: string, dflt: number, min: number): number => {
    const raw = flags.get(k);
    if (raw === undefined) return dflt;
    const n = Number(raw);
    if (typeof raw !== 'string' || !Number.isInteger(n) || n < min) throw new Error(`--${k} must be an integer >= ${min}, got '${String(raw)}'`);
    return n;
  };
  preflightPortsFlag(argv); // a malformed list stops here, before any lock
  let browser: BrowserName;
  try { browser = browserFrom(argv, env); attachBidiFrom(argv, env); } catch (e) { if (e instanceof BrowserArgError) throw new Error(e.message); throw e; }
  const scenario = flags.get('scenario');
  if (typeof scenario !== 'string') throw new Error('--scenario <name> is required');
  const ablateRaw = flags.get('ablate');
  if (typeof ablateRaw !== 'string') throw new Error(`--ablate a,b is required (catalog: ${ABLATION_NAMES.join(', ')})`);
  const ablate = ablateRaw.split(',').map((s) => s.trim()).filter(Boolean);
  if (ablate.length === 0) throw new Error('--ablate named no ablation');
  if (new Set(ablate).size !== ablate.length) throw new Error('--ablate names an ablation twice');
  for (const n of ablate) ablationByName(n); // throws for an unknown name
  ablationBaseParams(ablate); // throws when two rows need different page switches (their base arms cannot share a page)
  const slices = int('slices', DEFAULT_SLICES, MIN_SESSIONS_PER_ARM);
  assertFloorSupport(slices, ablate.length);
  const label = typeof flags.get('label') === 'string' ? (flags.get('label') as string) : `ablate-${scenario}-${now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label)) throw new Error(`--label must be letters, digits, . _ - only, got '${label}'`);
  return {
    scenario, ablate, slices,
    sliceMs: int('slice-ms', DEFAULT_SLICE_MS, MIN_SLICE_MS),
    settleMs: int('settle-ms', DEFAULT_SETTLE_MS, 0),
    seed: int('seed', DEFAULT_SEED, 0),
    label,
    runsDir: typeof flags.get('runs-dir') === 'string' ? resolve(flags.get('runs-dir') as string) : DEFAULT_RUNS_DIR,
    json: flags.get('json') === true,
    settlePopulation: flags.get('settle-population') === true,
    attended: flags.get('attended') === true,
    browser,
    refusalDrop: flags.get('no-refusal-drop') !== true,
    ...(refreshMs !== undefined ? { refreshMs } : {}),
    ...(flags.get('gpu-flush-at-begin') === true ? { gpuFlushAtBegin: true } : {}),
  };
}

export interface AblateResult {
  /** Present only when the tool ran as a perf-steps step: whether the page and scenario were warm from an earlier step. */
  stepSession?: StepSessionMarker;
  schema: typeof ABLATE_SCHEMA;
  kind: 'ablate';
  label: string;
  scenario: string;
  at: string;
  options: { ablate: string[]; slices: number; sliceMs: number; settleMs: number; seed: number; settlePopulation: boolean; refusalDrop: boolean; gpuFlushAtBegin?: boolean };
  /** True when the owner was at the machine (--attended): the preflight's idle minimum was 0, so the numbers may carry the owner's own load. */
  attended: boolean;
  /** A Firefox-lane run only (absent for Edge, so an Edge ablate.json is unchanged): the browser and its version from `session.new`, and the performance.now() step the timer check measured, in microseconds (at most 100). */
  browser?: BrowserIdentity;
  timerStepUs?: number;
  /** The WebGL renderer, canvas size and DPR read AFTER the teleport, the pins and the tier settle: the state the slices ran in (a software renderer is refused before any slice). */
  renderer: RendererRecord;
  /** The same read taken right after login, before the teleport (the software check runs on it first). A change between the two is logged as a warning. */
  rendererAtLogin: RendererRecord;
  /** What the numbers mean. */
  notes: string[];
  primaryMetric: string;
  /** What the preflight saw (idle time, bridge sessions, Windows CPU load ...): the session record. */
  preflight: PreflightResult;
  /** The settled population fingerprint when --settle-population ran (null otherwise). */
  population: { settled: boolean; reads: number; fingerprint: Fingerprint | null } | null;
  pins: PinReport;
  pinsHeldAtEnd: boolean;
  /** The pins that no longer held at the end of the run (empty when pinsHeldAtEnd). */
  endPinFailures: PinCheck[];
  /** Which rows were dropped before `options.slices` cycles (refused already, so nothing more to measure), after which cycle and with which reason, and how many slices ran. Rows not listed ran every cycle. */
  refusalDrop: { enabled: boolean; plannedSlices: number; runSlices: number; rows: Record<string, RowDrop> };
  noiseFloors: AblateAnalysis['noiseFloors'];
  baseSlices: number;
  /** Base work ms per frame: the median over the base slices of each slice's median work (perf-stats). The scale the deltas sit against. */
  baseWorkMs: number;
  /** What the player sees, beside work: effective fps and slow-frame % of the base, the derived refresh interval, their floors. Absent in an ablate.json written before this field; `perf-ablate-replay --frame-rate` rebuilds it from records.json. Each row carries `frameRate` too. */
  baseFrameRate?: AblateAnalysis['baseFrameRate'];
  /** The crowd stationarity gate (a scenario with a crowd): the verdict over the start and end snapshots. `stationary: false` makes the run untrusted (exit 3). Null for a scenario with no crowd. */
  crowd: StationarityVerdict | null;
  /** Only for a COMBAT scenario (population.combat): the fight gate that replaces the stationarity refusal. Absent for every standing scenario, so their ablate.json is unchanged. */
  combat?: CombatVerdict;
  ablations: Record<string, AblationRow & { describe: string }>;
}

const NOTES = [
  FRAME_RATE_NOTE,
  'deltaMs is ablated minus base in ms per frame of the primary metric (work = the frame phases summed): NEGATIVE means the ablated work cost that much.',
  'verdict is perf-stats with the ablated arm as the candidate: improved = ablated frames faster than base by more than the floor and a CI excluding 0 (the kind costs measurable time); neutral = not distinguishable from the within-session noise floor, NOT zero cost.',
  'the CI and the floor cover slice-to-slice variation inside this ONE session only; they say nothing about session-to-session variation. Use perf-ab for any cross-session claim.',
  'context holds counts (draw calls, triangles, apply info): never cost.',
  'a refused row failed its control (the effect was not observed, or the base quantity was already 0), did not restore what it touched, or had a stub replaced by the game mid-slice; it has no deltas. A row with vacuous: true was refused only because its base quantity was 0 (nothing to remove at this place): data about the place, and it does not change the exit code.',
  'kinds whose roots are top-level scene children (pooled scenery, statics and buildings, terrain pools, the retail sky) shed their matrix walk AND their draw submission; particles are nested and shed only the submission. Server objects are not scene nodes (C1b-3f-5): objects.hidden closes the draw gate of their records, so acgl2 files and draws none of them (the frame shed is acgl2\'s, not a three matrix walk).',
  'objects.anim stubs ALL of ServerObjectManager.updateAnimations: creature sequences, the local player\'s animation, remote physics, projectiles and default animations. objects.anim.remote keeps the local player\'s.',
  'known limitation: a pooled root that was visible at apply and that the game hides mid-slice is shown again by revert (indistinguishable from the ablation\'s own hide); objects.hidden is protected because its revert has the game re-derive visibility.',
  'objects.hidden replaces ServerObjectManager.applyVisibility while applied: the frame loop re-derives every object\'s draw gate (record.drawn, C1b-3f-5) each frame (updateInteriorVisibility), which opened the gate again in the first live run. For a remote object with parts the replacement closes the gate and skips the real call, so the row sheds acgl2\'s filing and drawing of the object, applyVisibility\'s per-object cost, plus every per-frame consumer that gates on the draw gate (nametags, quest markers, picking, weapon lights). The other hidden kinds rely on the game not rewriting `visible`; their control refuses the row when it does.',
  'renderer is the WebGL renderer string (UNMASKED_RENDERER_WEBGL), canvas size and DPR the run measured on; a software rasteriser is refused. baseWorkMs is the base work ms per frame, the scale the deltas sit against. attended: true means the owner was at the machine (idle minimum 0).',
  'a row with a `meter` (chat.append.off) pays a cost OUTSIDE the frame loop, which the per-frame work metric cannot see: its row carries the meter\'s readings for the base arm beside the ablated arm (lines per second, ms inside the real call, long-animation-frame and long-task totals) and the rAF and frame-interval p50/p95 of both arms; read those, not `work`, for such a row.',
  'a COMBAT scenario (population.combat) is a moving crowd by design: the stationarity refusal is replaced by a combat gate (at least 5 creatures in melee range in every slice, ' + COMBAT_CHAT_RULE_TEXT + ', and the crowd at its planned size throughout), `combat` in ablate.json records it, and `crowd` keeps the standing-crowd reading as information only. A combat number is never comparable with a standing one.',
  'sceneDiff is every scene node that differed between before-apply and after-revert (informational: a live scene changes by itself); restore is the check that refuses.',
];

export interface RunOutcome { result: AblateResult | null; exitCode: number }

/** The whole run against injected deps (the CLI wraps this; the tests call it with a fake page). */
export async function runAblate(opts: AblateOptions, deps: PerfAblateDeps): Promise<RunOutcome> {
  let scenario: PerfScenario;
  // A bad scenario name fails before the lock and the preflight.
  try { scenario = deps.loadScenario(opts.scenario); } catch (e) { deps.log(`[perf-ablate] ${(e as Error).message}`); return { result: null, exitCode: EXIT_USAGE }; }
  // The Firefox lane has no CPU throttle: refuse before the lock and the preflight (exit 64).
  const laneProblem = opts.browser === 'firefox' ? firefoxScenarioProblem([scenario]) : null;
  if (laneProblem) { deps.log(`[perf-ablate] ${laneProblem}`); return { result: null, exitCode: EXIT_USAGE }; }
  let outcome: RunOutcome = { result: null, exitCode: EXIT_PREFLIGHT_SKIP };
  // The lock is taken first, then the preflight, then this body (so the session opens only after both); a skip (10) or an error (2) never reaches it.
  const code = await deps.runLive(async (pre) => { outcome = await liveBody(opts, deps, scenario, pre); return outcome.exitCode; });
  return { result: code === outcome.exitCode ? outcome.result : null, exitCode: code };
}

/**
 * The session's whole life inside the lock: open, run, and ALWAYS close, so the page is gone before runLive releases the lock, on a throwing run
 * (goto, the settle gate, a slice read, readPins) and when openSession itself throws part-way (it never returned a session to close, so the pages this
 * process opened are closed through `closeOwnPages`).
 */
async function liveBody(opts: AblateOptions, deps: PerfAblateDeps, scenario: PerfScenario, pre: PreflightResult): Promise<RunOutcome> {
  let session: LiveSession | null = null;
  try {
    session = await deps.openSession(scenario);
    return await ablateOnSession(opts, deps, scenario, pre, session);
  } catch (e) {
    if (e instanceof CrowdTargetError) { deps.log(`[perf-ablate] ${scenario.name}: refused: ${e.message}`); return { result: null, exitCode: EXIT_REFUSED }; }
    // The lab Firefox did not answer or its session is held (the session is closed already), or the timer check refused the page: the perf-lab code the session error carries.
    if (e instanceof BrowserSessionError) { deps.log(`[perf-ablate] ${scenario.name}: ${e.message}`); return { result: null, exitCode: e.exitCode }; }
    throw e;
  } finally {
    try {
      // The spawned crowd goes before the page does (the cleanup deletes through it); a cleanup problem is logged by the cleanup, never thrown over the run's own result.
      if (session && deps.cleanup) await deps.cleanup(session.page, scenario).catch((e: unknown) => deps.log(`[perf-ablate] crowd cleanup failed: ${(e as Error).message}`));
    } finally {
      try { await session?.close(); } finally { await deps.closeOwnPages(); }
    }
  }
}

/**
 * The measurement on a session that is already in the world (liveBody's, and tools/perf-steps.ts's for a step). With `prepared` the scenario is already in place
 * (the step runner re-applied and asserted its pins): the login renderer read and the goto are skipped and the run starts from the renderer read after it. Without it
 * the tool prepares the scenario itself and hands what it established to `onPrepared`, so the next step on the same scenario can skip it.
 */
export async function ablateOnSession(
  opts: AblateOptions, deps: PerfAblateDeps, scenario: PerfScenario, pre: PreflightResult, session: LiveSession,
  prepared?: PreparedScenario, onPrepared?: (p: PreparedScenario) => void | Promise<void>,
): Promise<RunOutcome> {
  const ablations: Ablation[] = opts.rows ? [...opts.rows] : opts.ablate.map(ablationByName);
  const dir = join(opts.runsDir, opts.label);
  if (session.browser) deps.log(`[perf-ablate] browser ${session.browser.name} ${session.browser.version ?? '(version unknown)'}${session.timerStepUs !== undefined ? `, performance.now() step ${session.timerStepUs.toFixed(0)} us` : ''}; the Firefox lane has no CPU profile and no gpuMs`);
  const refuseSoftware = (r: RendererRecord): boolean => {
    if (!r.software) return false;
    deps.log(`[perf-ablate] the page renders on a software rasteriser (${r.gpu}): frame times say nothing about a real GPU, so the run is refused (attach a hardware-GPU browser)`);
    return true;
  };
  let rendererAtLogin: RendererRecord;
  let report: PinReport;
  if (prepared) {
    rendererAtLogin = prepared.rendererAtLogin;
    report = prepared.report;
    deps.log(`[perf-ablate] ${scenario.name}: already prepared by the step runner (pins re-applied and held); no login read, no goto`);
    if (opts.attended) deps.log('[perf-ablate] ATTENDED: the preflight idle minimum is 0 (the owner is at the machine); every other check still ran');
  } else {
    // The page is in the world after the login: read the renderer FIRST, so a software rasteriser is refused before the teleport and the tier settle.
    rendererAtLogin = await readRenderer(session.page);
    deps.log(`[perf-ablate] renderer ${formatRenderer(rendererAtLogin)}`);
    if (refuseSoftware(rendererAtLogin)) return { result: null, exitCode: EXIT_REFUSED };
    if (rendererAtLogin.gpu === 'unknown') deps.log('[perf-ablate] warning: the context exposes no WEBGL_debug_renderer_info, so the renderer is unverified (a masked renderer is recorded, not refused)');
    if (opts.attended) deps.log('[perf-ablate] ATTENDED: the preflight idle minimum is 0 (the owner is at the machine); every other check still ran');
    let went: GotoResult;
    try { went = await deps.goto(session.page, scenario); } catch (e) {
      if (e instanceof CrowdSpawnError) { deps.log(`[perf-ablate] ${scenario.name}: the spawn step failed: ${e.message}`); return { result: null, exitCode: EXIT_REFUSED }; }
      throw e;
    }
    const { arrived } = went;
    if (!arrived || !went.report) { deps.log(`[perf-ablate] ${scenario.name}: ${gotoFailureText(went)}`); return { result: null, exitCode: EXIT_REFUSED }; }
    report = went.report;
    for (const c of report.checks.filter((x) => !x.ok)) deps.log(`[perf-ablate] pin FAIL ${c.pin}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}`);
    if (!report.held) { deps.log(`[perf-ablate] ${scenario.name}: a pin did not hold`); return { result: null, exitCode: EXIT_REFUSED }; }
    if (onPrepared) await onPrepared({ rendererAtLogin, report });
  }
  // Read again now that the teleport, the pins and the tier settle are done: the canvas size and pixel ratio can change with them (the tier rows, a resize).
  const renderer = await readRenderer(session.page);
  if (refuseSoftware(renderer)) return { result: null, exitCode: EXIT_REFUSED };
  const changed = rendererChanges(rendererAtLogin, renderer);
  if (changed.length) deps.log(`[perf-ablate] warning: the renderer record changed between login and the settled scenario (${changed.join('; ')}); ablate.json carries both reads, the slices ran in the second`);
  else deps.log(`[perf-ablate] renderer unchanged after the tier settle`);
  let population: AblateResult['population'] = null;
  if (opts.settlePopulation) {
    const g = await deps.settle(session.page, scenario);
    population = { settled: g.settled, reads: g.reads, fingerprint: g.fingerprint };
    if (!g.ok) { deps.log(`[perf-ablate] ${scenario.name}: --settle-population gate failed:\n  ${g.reasons.join('\n  ')}`); return { result: null, exitCode: EXIT_REFUSED }; }
    deps.log(`[perf-ablate] population settled after ${g.reads} reads (${g.fingerprint?.total ?? 0} objects within ${g.fingerprint?.radiusM ?? '?'} m)`);
  }
  const crowdStart = deps.crowdSnapshot ? await deps.crowdSnapshot(session.page, scenario) : null;
  const combatRun = scenario.population?.combat === true;
  // A tolerated shortfall of the density crowd (maxMissingPlanned): which planned spots were empty, so the number can be read with it.
  if (crowdStart?.planned !== undefined && crowdStart.members.length < crowdStart.planned) deps.log(`[perf-ablate] ${scenario.name}: ${crowdStart.members.length} of the ${crowdStart.planned} planned creatures found (${crowdStart.planned - crowdStart.members.length} missing, at most ${maxMissingPlanned(crowdStart.planned)} tolerated). Empty spots: ${describeEmptySpots(crowdStart.emptySpots ?? [])}`);
  if (crowdStart) deps.log(combatRun
    ? `[perf-ablate] COMBAT scenario: the stationarity refusal is off, the combat gate is armed (${crowdStart.members.length} member(s), engaged = within ${COMBAT_ENGAGE_M} m of the character, read at the end of every slice)`
    : `[perf-ablate] crowd stationarity gate armed: ${crowdStart.members.length} member(s), position hash ${crowdStart.posHash}`);
  // A combat scenario reads, at the end of every slice, how many crowd members stand in melee range, and runs the chat-append meter over every slice (even one that does not ablate chat): the gate needs both.
  const combatOpts = {
    ...(combatRun ? { meters: [CHAT_METER] } : {}),
    ...sliceProbeOptions(combatRun
      ? async (pg: PerfPage): Promise<unknown> => probeCombat(deps.crowdSnapshot ? await deps.crowdSnapshot(pg, scenario) : null, { wx: scenarioOrigin(scenario).wx, wz: scenarioOrigin(scenario).wz })
      : null, opts.sliceProbe),
  };
  const plannedSlices = opts.slices * (2 * opts.ablate.length + 1);
  deps.log(`[perf-ablate] up to ${plannedSlices} slices of ${opts.sliceMs} ms (about ${Math.round((plannedSlices * (opts.sliceMs + opts.settleMs)) / 1000)} s${opts.refusalDrop ? ', fewer when refused rows are dropped' : ', refusal drop off'}), ablations ${opts.ablate.join(', ')}`);
  let records;
  let stops: Record<string, RowDrop>;
  try {
    ({ records, stops } = await runAdaptive(session.page, ablations, { cycles: opts.slices, refusalDrop: opts.refusalDrop }, { sliceMs: opts.sliceMs, settleMs: opts.settleMs, tolerantFingerprint: true, ...combatOpts, ...(opts.gpuFlushAtBegin ? { recorder: { flushAtBegin: true } } : {}) }, deps.log));
  } catch (e) {
    if (e instanceof ScheduleError) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'records.partial.json'), JSON.stringify(e.records) + '\n');
      deps.log(`[perf-ablate] ${e.message}; the active ablation was reverted, ${e.records.length} slices saved to ${join(dir, 'records.partial.json')}`);
      return { result: null, exitCode: 1 };
    }
    throw e;
  }
  // The raw slices first: an analysis failure must not lose a 10-minute session.
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'records.json'), JSON.stringify(records) + '\n');
  const endPins = await deps.readPins(session.page, scenario);
  // The crowd must be where the run began: a creature that walked or died makes the later slices a different scene than the earlier ones.
  const crowdEnd = crowdStart && deps.crowdSnapshot ? await deps.crowdSnapshot(session.page, scenario) : null;
  const crowd = crowdStart ? judgeStationarity(crowdStart, crowdEnd ?? { members: [], posHash: 'none' }) : null;
  const expectedCrowd = scenario.population?.expect ? Object.values(scenario.population.expect.byWcid).reduce((a, b) => a + b, 0) : undefined;
  const combat = combatRun ? judgeCombat(records, crowd, COMBAT_ENGAGE_M, expectedCrowd) : null;
  const analysis = analyze(records, ablations, { cycles: opts.slices, seed: opts.seed, stops, ...(opts.refreshMs !== undefined ? { refreshMs: opts.refreshMs } : {}) });
  const rows: AblateResult['ablations'] = {};
  for (const a of ablations) rows[a.name] = { ...analysis.ablations[a.name], describe: a.describe };
  const result: AblateResult = {
    schema: ABLATE_SCHEMA, kind: 'ablate', label: opts.label, scenario: scenario.name, at: deps.now().toISOString(),
    options: { ablate: opts.ablate, slices: opts.slices, sliceMs: opts.sliceMs, settleMs: opts.settleMs, seed: opts.seed, settlePopulation: opts.settlePopulation, refusalDrop: opts.refusalDrop, ...(opts.gpuFlushAtBegin ? { gpuFlushAtBegin: true } : {}) },
    attended: opts.attended, ...(session.browser ? { browser: session.browser } : {}), ...(session.timerStepUs !== undefined ? { timerStepUs: session.timerStepUs } : {}), ...(opts.stepSession ? { stepSession: opts.stepSession } : {}), renderer, rendererAtLogin, notes: NOTES, primaryMetric: PRIMARY_METRIC, preflight: pre, population, pins: report, pinsHeldAtEnd: endPins.held, endPinFailures: endPins.checks.filter((c) => !c.ok),
    refusalDrop: { enabled: opts.refusalDrop, plannedSlices, runSlices: records.length, rows: stops },
    noiseFloors: analysis.noiseFloors, baseSlices: analysis.baseSlices, baseWorkMs: analysis.baseWorkMs, baseFrameRate: analysis.baseFrameRate, crowd, ...(combat ? { combat } : {}), ablations: rows,
  };
  writeFileSync(join(dir, 'ablate.json'), JSON.stringify(result, null, 2) + '\n');
  deps.log(`[perf-ablate] wrote ${join(dir, 'ablate.json')} (raw slices in records.json)`);
  // A row refused only because its base quantity was 0 (nothing to remove here: no shadows in a sealed place, no weapon lights where nobody holds a weapon) is DATA about the place: it is in
  // ablate.json and the summary as refused-vacuous, and does not make the session exit 3. Any other refusal (revert did not restore, control not observed, too few slices) does.
  const refused = Object.values(rows).some((r) => r.refused && !r.vacuous);
  for (const [n, r] of Object.entries(rows)) if (r.refused && r.vacuous) deps.log(`[perf-ablate] ${n}: refused as vacuous (nothing to remove here); recorded as data, the exit code is not affected`);
  // The exception: a session in which EVERY row is vacuous measured nothing. A teleport that landed in the wrong place, a crowd that never drew, a throttled page or an observer that
  // does not see the draws all read base 0 on every row, and look exactly like a place with nothing to remove. One measured row makes the others data; none makes the session a hole.
  const allVacuous = Object.keys(rows).length > 0 && Object.values(rows).every((r) => r.refused && r.vacuous);
  if (allVacuous) deps.log('[perf-ablate] every row was vacuous: the place shows nothing to ablate (a wrong teleport, a crowd that did not draw or a page that was throttled reads the same); exit 3');
  const drift = !endPins.held;
  for (const c of endPins.checks.filter((x) => !x.ok)) deps.log(`[perf-ablate] end pin FAIL ${c.pin}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}`);
  if (drift) deps.log('[perf-ablate] a pin no longer held at the end of the run: the numbers are not trustworthy');
  // A combat scenario is judged by the fight gate instead of the stationarity refusal: the pack moving is the point.
  const crowdMoved = crowd !== null && !crowd.stationary && !combatRun;
  if (combat) deps.log(combat.ok
    ? `[perf-ablate] combat gate: the fight kept going (creatures engaged at least ${combat.engagedMin} in every slice, base-slice chat lines median ${combat.baseLinesMedian} fewest ${combat.baseLinesMin}, ${combat.baseSilentSlices} silent of ${combat.baseSilentAllowed} tolerated, longest silent run ${combat.baseSilentRunMax}, last-third median ${combat.baseTailMedian}; the pack moved up to ${combat.movedM === null ? '?' : combat.movedM.toFixed(1)} m, recorded not enforced)`
    : `[perf-ablate] combat gate FAILED, the run is untrusted: ${combat.reasons.join('; ')}`);
  else if (crowd) deps.log(`[perf-ablate] crowd stationarity: ${crowd.stationary ? `stationary (${crowd.endCount} member(s), largest move ${crowd.maxMoveM.toFixed(2)} m, hash ${crowd.hashesEqual ? 'equal' : `${crowd.startHash} -> ${crowd.endHash}`})` : `NOT stationary, the run is untrusted: ${crowd.reasons.join('; ')}`}`);
  return { result, exitCode: refused || allVacuous || drift || crowdMoved || (combat !== null && !combat.ok) ? EXIT_REFUSED : 0 };

}

/**
 * One line of GPU evidence for a row, from its recorder context: the GPU ms per frame of the base arm against the ablated one (median, and the mean beside it, because a pass that
 * runs on some frames only is invisible to a median), the draw calls of every render call of the frame (shadow carrier, world, post), and how many frames the timer answered for.
 * The timer is one EXT_disjoint_timer_query TIME_ELAPSED around the whole `sceneManager.render()` (perf-frame-recorder.ts), so it includes any time the GPU waited for commands. Null when no frame carried a
 * GPU time (no extension, or the results never landed): nothing is printed rather than a 0.
 */
export function gpuLine(context: Record<string, unknown>): string | null {
  const g = context.gpu as { base?: { ms: number | null; measured: number; frames: number }; ablated?: { ms: number | null; measured: number; frames: number } } | undefined;
  if (!g || !g.base || !g.ablated || g.base.ms === null || g.ablated.ms === null) return null;
  const mean = context.gpuMean as { base: number | null; ablated: number | null } | undefined;
  const dc = context.drawCallsTotal as { base: number | null; ablated: number | null } | undefined;
  const f = (x: number | null | undefined): string => (x === null || x === undefined ? '?' : x.toFixed(2));
  const d = (a: number | null | undefined, b: number | null | undefined): string => (typeof a === 'number' && typeof b === 'number' ? (b - a).toFixed(2) : '?');
  const parts = [`gpu median ${f(g.base.ms)} -> ${f(g.ablated.ms)} ms (${d(g.base.ms, g.ablated.ms)})`];
  if (mean) parts.push(`mean ${f(mean.base)} -> ${f(mean.ablated)} ms (${d(mean.base, mean.ablated)})`);
  if (dc) parts.push(`draws/frame ${f(dc.base)} -> ${f(dc.ablated)}`);
  parts.push(`timer answered ${g.base.measured}/${g.base.frames} base, ${g.ablated.measured}/${g.ablated.frames} ablated frames`);
  // Which timer produced it: the per-pass timer's whole-frame query (clear to overlay, every other frame) is not the old whole-sm.render query (every frame).
  const rc = context.recorderContext as { gpuPassTimer?: unknown } | undefined;
  if (rc && typeof rc.gpuPassTimer === 'boolean') parts.push(rc.gpuPassTimer ? 'method: per-pass timer whole-frame query, every other frame' : 'method: whole sm.render query, every frame');
  return parts.join(', ');
}

/**
 * The GPU time of each acgl2 pass of a row (perf-frame-recorder.ts gpuPass, U0b), base against ablated, as medians over the frames that carry a per-pass reading (the recorder alternates per-pass and
 * whole-frame readings, so about half of the frames do), with how many did. A pass absent from one arm is shown as `-` (it was not drawn there), never 0. Null when neither arm has a reading.
 */
export function gpuPassLine(context: Record<string, unknown>): string | null {
  type S = { n: number; frames: number; median: Record<string, number>; counts: Record<string, number>; sum?: number };
  const g = context.gpuPass as { base?: S | null; ablated?: S | null } | undefined;
  if (!g || (!g.base && !g.ablated)) return null;
  const names = [...new Set([...Object.keys(g.base?.median ?? {}), ...Object.keys(g.ablated?.median ?? {})])];
  const f = (x: number | undefined): string => (typeof x === 'number' ? x.toFixed(2) : '-');
  const parts = names.map((k) => `${k} ${f(g.base?.median[k])} -> ${f(g.ablated?.median[k])}`);
  // The whole-frame reading of the same frames (the recorder alternates: the other half of the frames carry `gpuMs`) and what no pass owns: frame minus the passes' sum. A lower bound (see the GpuPassTimer header).
  const fr = context.gpu as { base?: { ms: number | null; measured: number }; ablated?: { ms: number | null; measured: number } } | undefined;
  const arm = (a: 'base' | 'ablated'): string => {
    const frame = fr?.[a]?.ms, sum = g[a]?.sum;
    if (typeof frame !== 'number' || typeof sum !== 'number') return `${a}: frame median not measured`;
    return `${a}: frame median ${frame.toFixed(2)} ms (${fr![a]!.measured} frames), passes sum ${sum.toFixed(2)} ms, unattributed ${(frame - sum).toFixed(2)} ms`;
  };
  return `gpu per pass, median ms base -> ablated: ${parts.join(', ')}; readings ${g.base ? `${g.base.n}/${g.base.frames}` : 'none'} base, ${g.ablated ? `${g.ablated.n}/${g.ablated.frames}` : 'none'} ablated frames; ${arm('base')}; ${arm('ablated')}`;
}

/**
 * What the shadow pass handed the GPU per pass (the caster rows' tally; perf-ablate-lib shadowTallySummary): for each cascade and class the draws, the instances they carry,
 * the triangles they submit (instances x triangles of the draw range), how many draws are alpha-tested, and how often the depth material and the geometry changed from one
 * draw to the next. These are what the pass attempted, counted before a row drops anything. Counts are context, never cost. Null when the row carries no tally.
 */
export function shadowTallyLines(context: Record<string, unknown>): string[] {
  const t = context.shadowTally as { passes: Record<string, number>; perPass: Record<string, Record<string, Record<string, number>>>; errors: number } | null | undefined;
  if (!t) return [];
  const out: string[] = [];
  for (const cascade of Object.keys(t.perPass)) {
    const parts = Object.entries(t.perPass[cascade]).map(([cls, v]) => `${cls} ${v.draws.toFixed(0)} draws ${v.instances.toFixed(0)} inst ${(v.triangles / 1000).toFixed(1)}k tris ${v.clip.toFixed(0)} clip ${v.matSwitches.toFixed(0)} matsw/${v.materials.toFixed(0)} mats/${v.maps.toFixed(0)} maps ${v.geoSwitches.toFixed(0)} geosw`);
    out.push(`shadow ${cascade} per pass (${t.passes[cascade] ?? 0} passes): ${parts.join('; ')}`);
  }
  if (t.errors) out.push(`shadow tally: ${t.errors} draws could not be tallied`);
  return out;
}

/**
 * The one terminal line that says the per-pass GPU timer did not run, and why. The recorder keeps the reason in `context.gpuPassWhy`; without this line the summary just lacks the per-pass line, which
 * reads as "nothing to report". The recorder context is the same for every row of a session, so the first row that carries it speaks for all. Null when the timer ran or no row recorded a context.
 */
export function gpuPassUnavailableLine(r: Pick<AblateResult, 'ablations'>): string | null {
  for (const row of Object.values(r.ablations)) {
    const rc = (row.context as { recorderContext?: { gpuPassTimer?: unknown; gpuPassWhy?: unknown } } | undefined)?.recorderContext;
    if (rc && rc.gpuPassTimer === false) return `  gpu per-pass timer did not run: ${typeof rc.gpuPassWhy === 'string' ? rc.gpuPassWhy : 'reason not recorded'}`;
  }
  return null;
}

/** One line per ablation (and the work-time floor), for the terminal. */
export function formatSummary(r: AblateResult): string[] {
  const f = r.noiseFloors[PRIMARY_METRIC];
  const lines = [
    `perf-ablate ${r.scenario} (${r.label})${r.attended ? ' ATTENDED (the owner was at the machine; preflight idle minimum 0)' : ''}: ${r.options.slices} slices per arm${Object.keys(r.refusalDrop?.rows ?? {}).length ? ` (${r.refusalDrop.runSlices} of ${r.refusalDrop.plannedSlices} planned slices run, rows dropped once refused: ${Object.entries(r.refusalDrop.rows).map(([n, st]) => `${n} after cycle ${st.cycles}`).join(', ')})` : ''}, primary metric ${r.primaryMetric}, within-session floor ${f ? f.value.toFixed(3) : '?'} ms`,
    `  renderer ${formatRenderer(r.renderer)}`,
    `  base work ${r.baseWorkMs.toFixed(3)} ms/frame (median of the ${r.baseSlices} base slices' medians); ${frameRateHeader(r.baseFrameRate)}`,
  ];
  const rw = refreshWarning(r.baseFrameRate);
  if (rw) lines.push(rw);
  if (r.options.gpuFlushAtBegin) lines.push(`  GPU TIMER FLUSH at the query begin (gl.flush in every arm): the GPU numbers are NOT comparable with a run without the flag`);
  const passOff = gpuPassUnavailableLine(r);
  if (passOff) lines.push(passOff);
  if (r.combat) lines.push(`  COMBAT scenario (not comparable with a standing crowd): ${r.combat.ok ? `the fight kept going (engaged at least ${r.combat.engagedMin} within ${r.combat.rangeM} m in every slice, base-slice chat lines median ${r.combat.baseLinesMedian} fewest ${r.combat.baseLinesMin}, ${r.combat.baseSilentSlices} silent of ${r.combat.baseSilentAllowed} tolerated, longest silent run ${r.combat.baseSilentRunMax}, last-third median ${r.combat.baseTailMedian})` : 'GATE FAILED (untrusted): ' + r.combat.reasons.join('; ')}`);
  else if (r.crowd) lines.push(`  crowd ${r.crowd.stationary ? 'stationary' : 'NOT STATIONARY (untrusted): ' + r.crowd.reasons.join('; ')} (${r.crowd.endCount}/${r.crowd.startCount} members, largest move ${r.crowd.maxMoveM.toFixed(2)} m)`);
  for (const [name, row] of Object.entries(r.ablations)) {
    if (row.refused || !row.work) { lines.push(`  ${name.padEnd(18)} REFUSED${row.vacuous ? ' (vacuous: data, not an error)' : ''}: ${row.reason}`); continue; }
    const w = row.work;
    if (row.meter) {
      const k = row.meter.keys; const f = (x: number | null | undefined): string => (x === null || x === undefined ? '?' : x.toFixed(1));
      const iv = row.meter.intervals.frameIntervalMs;
      lines.push(`  ${name.padEnd(18)} OUTSIDE THE FRAME LOOP (work cannot see it): lines/s base ${f(k.linesPerSec?.base)} ablated ${f(k.linesPerSec?.ablated)}, ms inside the call per s base ${f(k.appendMsPerSec?.base)}, long frames (LoAF ms) base ${f(k.loafMs?.base)} ablated ${f(k.loafMs?.ablated)}, frame interval p50/p95 base ${f(iv.base.p50)}/${f(iv.base.p95)} ablated ${f(iv.ablated.p50)}/${f(iv.ablated.p95)} ms`);
    }
    lines.push(`  ${name.padEnd(18)} delta ${w.deltaMs.toFixed(3)} ms  ci95 [${w.ci95[0].toFixed(3)}, ${w.ci95[1].toFixed(3)}]  floor ${w.floorMs.toFixed(3)}  ${w.verdict}${w.lowPower ? ' (low power)' : ''}  control ${row.control.reason}`);
    lines.push(`  ${''.padEnd(18)} ${frameRateRowLine(row.frameRate)}`);
    const gl = gpuLine(row.context);
    if (gl) lines.push(`  ${''.padEnd(18)} ${gl}`);
    const pl = gpuPassLine(row.context);
    if (pl) lines.push(`  ${''.padEnd(18)} ${pl}`);
    for (const tl of shadowTallyLines(row.context)) lines.push(`  ${''.padEnd(18)} ${tl}`);
  }
  return lines;
}

/**
 * The URL one perf-ablate session loads: the perf account's login URL (page origin = AC_BASE, so `perf-ab --screen` points the child at its own static server by
 * setting AC_BASE for it), `diag=1`, `debug=1` and the scenario's pins, then the user's `--param`s. `debug=1` is what a production-shaped build (the static
 * server's) needs to install `window.__ac` / `window.acDebug` (the same reason as perf-ab-session's sessionGameUrl); the Vite dev server always has them, so it
 * changes nothing there. A doorway row's `baseParams` (its rule explicitly off) follow the pins and precede the user's. It sits before the user's params so one can still rewrite the URL text (the page's gate is key presence, so `debug=0` does not turn
 * the globals off).
 */
export async function ablateGameUrl(pins: Pick<PerfScenario, 'pins'>['pins'], env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2)): Promise<string> {
  const { gameUrl, ownFilesBootParams, paramArgs, withToolDiagnostics } = await import('./lib/game-session.ts');
  const base = gameUrl({ role: 'perf', cb: 'perf-ablate', params: [], env });
  const user = paramArgs(argv);
  // The base arm of a doorway row must LACK its rule (the rules are on by default): each named ablation's baseParams, before the caller's own params (a repeated key: the last value wins, gameUrl's withParams).
  const ai = argv.indexOf('--ablate');
  const names = ai >= 0 && argv[ai + 1] !== undefined ? argv[ai + 1].split(',').map((x) => x.trim()).filter(Boolean) : [];
  const fromAblations = ablationBaseParams(names);
  const params = withToolDiagnostics(base, [['debug', '1'], ['degmul', String(pins.degmul)], ['renderAdapt', String(pins.renderAdapt)], ...ownFilesBootParams(env), ...fromAblations, ...user]);
  return gameUrl({ role: 'perf', cb: 'perf-ablate', params, env });
}

async function openLiveSession(s: PerfScenario): Promise<LiveSession> {
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const url = await ablateGameUrl(s.pins);
  // A scenario with population.spawn sends @createliveops / @teleloc / @delete: local server only, no override (throws CrowdTargetError before any login; the page's own connection is judged after it, before the first command).
  if (needsLocalOnly(s)) assertLocalCrowdTarget(url);
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'perf-ablate', needsStaff: true, timing: true, viewport: LIVE_VIEWPORT, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  // close() closes our page and drops the browser connection, so the lock held by runLive outlives the session.
  return { page: { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) }, rawPage: page, close: async () => { await browser.close().catch(() => undefined); } };
}

/** The Firefox lane's session: the lab Firefox over BiDi (perf-session-firefox: the timer check and the exit-code mapping live there), the same URL and viewport as the Edge one. */
async function openFirefoxLiveSession(s: PerfScenario, attach: string | null, open: OpenFirefoxPerfSession | undefined, env: NodeJS.ProcessEnv, argv: string[]): Promise<LiveSession> {
  const url = await ablateGameUrl(s.pins, env, argv);
  if (needsLocalOnly(s)) assertLocalCrowdTarget(url);
  const openFirefoxPerfSession = open ?? (await import('./lib/perf-session-firefox.ts')).openFirefoxPerfSession;
  const ff = await openFirefoxPerfSession({ url, cb: 'perf-ablate', viewport: LIVE_VIEWPORT, attach });
  return { page: ff.page, close: ff.close, browser: ff.browser, timerStepUs: ff.timerStepUs };
}

export interface DefaultDepsContext {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  /** Lock paths and command stubs for runLive (a test points the locks at temp paths); `ports` defaults to `preflightPorts(argv, env)`. */
  live?: PreflightOpts & LockOpts;
  /** --attended: the preflight's idle minimum is 0; every other check stays. */
  attended?: boolean;
  /** Test seam: the Firefox lane's session opener (default perf-session-firefox's openFirefoxPerfSession). */
  openFirefox?: OpenFirefoxPerfSession;
}

export function defaultDeps(log: (s: string) => void, ctx: DefaultDepsContext = {}): PerfAblateDeps {
  const ports = ctx.live?.ports ?? preflightPorts(ctx.argv, ctx.env);
  const argv = ctx.argv ?? process.argv.slice(2), env = ctx.env ?? process.env;
  const firefox = browserFrom(argv, env) === 'firefox';
  const attachBidi = firefox ? attachBidiFrom(argv, env) : null;
  return {
    runLive: liveRunner({ ...ctx.live, ports, ...(ctx.attended ? { idleMinSecs: 0 } : {}), ...(firefox ? { recordFirefoxProcesses: true } : {}) }),
    closeOwnPages: async () => { const { closeOwnPages } = await import('./lib/game-session.ts'); await closeOwnPages(); },
    openSession: firefox ? (s) => openFirefoxLiveSession(s, attachBidi, ctx.openFirefox, env, argv) : openLiveSession, loadScenario: (n) => loadScenario(n), goto: (p, s) => gotoScenarioTask(p, s),
    settle: (p, s) => settleAndGate(p, s.population.expect, { radiusM: s.population.expect?.radiusM ?? SETTLE_DEFAULT_RADIUS_M, timeoutMs: SETTLE_TIMEOUT_MS }),
    readPins: (p, s) => readPinsTask(p, s), now: () => new Date(), log,
    cleanup: (p, s) => cleanupCrowdIfAny(p, s, (m) => log(`[perf-ablate] ${m}`)),
    crowdSnapshot: (p, s) => snapshotCrowdTask(p, s),
  };
}

export async function main(argv: string[], deps?: PerfAblateDeps): Promise<number> {
  if (argv.includes('--list')) {
    for (const a of ABLATIONS) console.log(`${a.name.padEnd(18)} ${a.describe}\n${' '.repeat(18)} control: ${a.control.quantity}, must ${a.control.expect.kind === 'zero' ? 'reach 0' : a.control.expect.kind === 'equals' ? `equal ${a.control.expect.value} (tol ${a.control.expect.tol})` : `drop by ${a.control.expect.frac * 100}%`}`);
    return 0;
  }
  const log = (s: string): void => { console.error(s); };
  let opts: AblateOptions;
  try { opts = parseArgs(argv); } catch (e) { log(`[perf-ablate] ${(e as Error).message}`); log('usage: perf-ablate --scenario <name> --ablate a,b [--slices 8] [--slice-ms 4000] [--settle-population] [--attended] [--json] [--no-refusal-drop] [--refresh-ms <n>] [--browser edge|firefox] [--attach-bidi ws://...] | --list'); return EXIT_USAGE; }
  if (!opts.attended) { const bad = idleOverrideProblem(); if (bad) { log(`[perf-ablate] ${bad}`); return EXIT_USAGE; } } // --attended sets its own minimum, so the variable is never read
  const { result, exitCode } = await runAblate(opts, deps ?? defaultDeps(log, { argv, attended: opts.attended }));
  if (result) {
    if (opts.json) console.log(JSON.stringify(result, null, 2));
    else for (const l of formatSummary(result)) console.log(l);
  }
  return exitCode;
}

// Run only as the entry point: the tests import parseArgs / runAblate.
if (process.argv[1] && /perf-ablate\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[perf-ablate] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    if (process.argv.includes('--list') || code === EXIT_PREFLIGHT_ERROR || code === EXIT_PREFLIGHT_SKIP || code === EXIT_USAGE) process.exit(code);
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
