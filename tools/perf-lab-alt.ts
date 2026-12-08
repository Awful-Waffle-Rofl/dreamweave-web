/**
 * perf-lab-alt - the whole alt-PC lab flow as one command, run INSIDE the alt PC's WSL from the synced work dir (normally by `altpc run`, started from the
 * main PC with `npm run perf:alt`, tools/perf-alt.ts). Steps, in order:
 *
 *   1. sha        a revision for the synced tree (the sync carries no .git)
 *   2. bridge     tools/../services/ws-tcp-bridge to the ACE host, in its own process group (it must be up BEFORE the preflight: a closed port hangs there)
 *   3. preflight  tools/perf-preflight.ts in PERF_HOST=alt mode (exit 10 = skip, 2 = error)
 *   4. edge       tools/perf-edge.ts: headless Edge in session 0 with its CDP port
 *   5. prep       tools/perf-alt-prep.ts: build, dat import, character, exit from the Loom
 *   6. perf-ab    --aa (an A/A floor build; A/B is not supported on the alt PC yet: the synced tree has no git history)
 *
 * Cleanup runs however the run ends (also on SIGTERM/SIGINT): `perf-edge stop` and a TERM then KILL of the bridge's whole process group.
 * Exit code: that of the first step that failed, else perf-ab's. perf-ab exit 3 means the FLOOR IS NOT COMPLETE YET, which is not a failure (the
 * partial pool is saved; run again to extend it). docs/perf-lab.md section 7.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ALT_USAGE, EDGE_START_TIMEOUT_S, EDGE_STOP_SIGNAL_KILL_AFTER_S, EDGE_STOP_SIGNAL_TIMEOUT_S, EDGE_STOP_TIMEOUT_S, EXIT_USAGE, STEP_KILL_AFTER_S, OUT_DIR, PREFLIGHT_TIMEOUT_S, PREP_TIMEOUT_S,
  altEnv, describeExit, finalLines, parseAltArgs, passwordProblem, perfAbArgv, type AltOptions, type StepRecord,
} from './lib/perf-alt.ts';

export const SYNTHETIC_MARKER = 'perf-lab-alt-synthetic';
const SYNTHETIC_DATE = '2026-01-01T00:00:00Z';

export interface StepSpec {
  name: string;
  argv: string[];
  /** Hard ceiling in seconds: `timeout -k <killAfterS> <s>`. */
  timeoutS: number;
  env: NodeJS.ProcessEnv;
  /** Seconds between the TERM at the ceiling and the KILL (default STEP_KILL_AFTER_S). */
  killAfterS?: number;
  /** A cleanup step: runs even after a cancel (a signal). */
  force?: boolean;
}

export interface AltDeps {
  log(line: string): void;
  /** Run one step to its end; resolve with its exit code (a killed step resolves with the signal's 128+n). Output lines go through `log` prefixed by the step name. */
  runStep(spec: StepSpec): Promise<number>;
  /** The synced tree's revision (see syntheticSha). */
  treeSha(): string;
  /** Start the bridge in its own process group and wait until `bridgePort` listens. Returns the group leader's pid, or null when it never came up. */
  startBridge(o: AltOptions, env: NodeJS.ProcessEnv): Promise<number | null>;
  /** TERM then KILL a whole process group. Never throws. */
  killGroup(pid: number): Promise<void>;
  mkdirs(dirs: string[]): void;
  now(): number;
  /** True once a signal asked the run to stop. Cleanup then uses the short signal-path ceilings. */
  cancelled?(): boolean;
}

/** The argv of every step, in one place so a dry run and a real run cannot differ. */
export function stepArgvs(o: AltOptions, sha: string, outDir: string): { preflight: string[]; edge: string[]; edgeStop: string[]; prep: string[]; perfAb: string[]; bridge: string[] } {
  return {
    bridge: ['npx', 'tsx', 'services/ws-tcp-bridge/src/bridge.ts', String(o.bridgePort), o.serverHost, String(o.serverPort)],
    preflight: ['npx', 'tsx', 'tools/perf-preflight.ts'],
    edge: ['npx', 'tsx', 'tools/perf-edge.ts', '--machine', 'alt', '--port', String(o.edgePort), '--profile', o.edgeProfile],
    edgeStop: ['npx', 'tsx', 'tools/perf-edge.ts', 'stop', '--port', String(o.edgePort), '--profile', o.edgeProfile],
    prep: ['npx', 'tsx', 'tools/perf-alt-prep.ts', '--sha', sha, '--character', o.character, '--town', o.town],
    perfAb: ['npx', 'tsx', 'tools/perf-ab.ts', ...perfAbArgv(o, sha, outDir)],
  };
}

/** The plan a dry run prints: what each step would run, with its ceiling. The sha is a placeholder (computing it would write a git repo). */
export function planLines(o: AltOptions): string[] {
  const a = stepArgvs(o, '<tree-sha>', `<cwd>/${OUT_DIR}`);
  const L = [`[perf-lab-alt] plan (A/A floor build, scenario ${o.scenario}, label ${o.label}):`];
  L.push(`  sha        a revision for the synced tree`);
  L.push(`  bridge     ${a.bridge.join(' ')}   (own process group; killed at the end)`);
  L.push(`  preflight  ${a.preflight.join(' ')}   (ceiling ${PREFLIGHT_TIMEOUT_S} s)`);
  L.push(`  edge       ${a.edge.join(' ')}   (ceiling ${EDGE_START_TIMEOUT_S} s; stopped at the end)`);
  L.push(`  prep       ${a.prep.join(' ')}   (ceiling ${PREP_TIMEOUT_S} s)`);
  if (!o.prepOnly) L.push(`  perf-ab    ${a.perfAb.join(' ')}   (ceiling ${o.timeoutMin * 60} s)`);
  else L.push('  perf-ab    skipped (--prep-only)');
  return L;
}

/**
 * Run the steps. Returns the exit code. Cleanup (Edge stop, bridge group kill) always runs, in that order, and never changes the code. Aborts at the
 * first non-zero step before perf-ab; perf-ab's own code is returned as it is.
 */
export async function runAlt(o: AltOptions, deps: AltDeps, base: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): Promise<number> {
  const env = altEnv(o, base);
  const outDir = join(cwd, OUT_DIR);
  const records: StepRecord[] = [];
  let bridgePid: number | null = null;
  let edgeUp = false;
  let code = 0;
  const step = async (name: string, argv: string[], timeoutS: number, extra: NodeJS.ProcessEnv = {}): Promise<number> => {
    deps.log(`[perf-lab-alt] STEP ${name}`);
    const t0 = deps.now();
    const c = await deps.runStep({ name, argv, timeoutS, env: { ...env, ...extra } });
    const seconds = Math.round((deps.now() - t0) / 1000);
    records.push({ step: name, code: c, seconds });
    deps.log(`[perf-lab-alt] ${name} exit ${c} after ${seconds} s${c === 0 ? '' : `: ${describeExit(name, c).text}`}`);
    return c;
  };
  try {
    deps.mkdirs([join(outDir, 'runs'), join(outDir, o.floorsDir)]);
    deps.log(`[perf-lab-alt] STEP sha`);
    const sha = deps.treeSha();
    deps.log(`[perf-lab-alt] sha ${sha}`);
    records.push({ step: 'sha', code: 0, seconds: 0 });
    const a = stepArgvs(o, sha, outDir);

    deps.log(`[perf-lab-alt] STEP bridge ${o.bridgePort} -> ${o.serverHost}:${o.serverPort} (own process group)`);
    const t0 = deps.now();
    bridgePid = await deps.startBridge(o, env);
    const up = bridgePid !== null;
    records.push({ step: 'bridge', code: up ? 0 : 2, seconds: Math.round((deps.now() - t0) / 1000) });
    if (!up) { deps.log(`[perf-lab-alt] bridge did not start listening on ${o.bridgePort}; see ${OUT_DIR}/bridge.log`); code = 2; return code; }

    code = await step('preflight', a.preflight, PREFLIGHT_TIMEOUT_S);
    if (code !== 0) return code;

    code = await step('edge', a.edge, EDGE_START_TIMEOUT_S);
    if (code !== 0) { code = 2; return code; }
    edgeUp = true;

    code = await step('prep', a.prep, PREP_TIMEOUT_S);
    if (code !== 0) return code;
    if (o.prepOnly) { deps.log('[perf-lab-alt] --prep-only: stopping after prep'); return 0; }

    code = await step('perf-ab', a.perfAb, o.timeoutMin * 60);
    return code;
  } catch (e) {
    // A throw (git missing, a spawn failure ...) is a failed run: record it, clean up, and end on a RESULT line with exit 2, never on OK.
    code = 2;
    const msg = (e as Error)?.message ?? String(e);
    records.push({ step: 'error', code: 2, seconds: 0 });
    deps.log(`[perf-lab-alt] error: ${msg}`);
    return code;
  } finally {
    deps.log(`[perf-lab-alt] cleanup (exit so far ${code})`);
    if (edgeUp) {
      const t0 = deps.now();
      const onSignal = deps.cancelled?.() === true;
      const spec: StepSpec = {
        name: 'edge-stop', argv: stepArgvs(o, '', outDir).edgeStop, env, force: true,
        timeoutS: onSignal ? EDGE_STOP_SIGNAL_TIMEOUT_S : EDGE_STOP_TIMEOUT_S, killAfterS: onSignal ? EDGE_STOP_SIGNAL_KILL_AFTER_S : STEP_KILL_AFTER_S,
      };
      const c = await deps.runStep(spec).catch(() => 1);
      deps.log(`[perf-lab-alt] edge-stop exit ${c} after ${Math.round((deps.now() - t0) / 1000)} s`);
    }
    if (bridgePid !== null) { await deps.killGroup(bridgePid); deps.log(`[perf-lab-alt] bridge group ${bridgePid} stopped`); }
    for (const l of finalLines(records, code)) deps.log(l);
  }
}

/**
 * A revision for the synced tree. The alt work dir has no .git (the sync leaves it out), so a parentless commit with fixed dates stands in: the same
 * tree always gets the same sha, so floors keyed by it survive a re-sync. A directory that already has a .git WITHOUT our marker is a real checkout:
 * its own HEAD is returned and nothing in it is touched (moving HEAD of someone's repository is never ours to do).
 */
export function syntheticSha(cwd: string, run: (args: string[], env?: NodeJS.ProcessEnv) => string = gitRun(cwd)): string {
  const gitDir = join(cwd, '.git');
  if (!(existsSync(gitDir) && existsSync(join(gitDir, SYNTHETIC_MARKER)))) {
    // Not our own synthetic repo. Inside ANY real work tree (this directory's own checkout, or one it sits in: running from tools/, say) the answer is that
    // repository's HEAD and nothing is initialised or moved. Only a directory git says is in no repository gets one.
    let top: string | null = null;
    try { top = run(['rev-parse', '--show-toplevel']).trim() || null; } catch (e) {
      if (!/not a git repository/i.test((e as Error).message)) throw e;
    }
    if (top) return run(['rev-parse', 'HEAD']).trim();
    run(['init', '-q']);
    writeFileSync(join(gitDir, SYNTHETIC_MARKER), 'created by tools/perf-lab-alt.ts for the synced tree; safe to delete with the work dir\n');
  }
  mkdirSync(join(gitDir, 'info'), { recursive: true });
  const exclude = join(gitDir, 'info', 'exclude');
  const have = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (!have.split('\n').includes(OUT_DIR)) writeFileSync(exclude, `${have}${have && !have.endsWith('\n') ? '\n' : ''}${OUT_DIR}\n`);
  run(['add', '-A']);
  const tree = run(['write-tree']).trim();
  const id = { GIT_AUTHOR_NAME: 'perf-lab-alt', GIT_AUTHOR_EMAIL: 'perf-lab-alt@localhost', GIT_COMMITTER_NAME: 'perf-lab-alt', GIT_COMMITTER_EMAIL: 'perf-lab-alt@localhost', GIT_AUTHOR_DATE: SYNTHETIC_DATE, GIT_COMMITTER_DATE: SYNTHETIC_DATE };
  const sha = run(['commit-tree', tree, '-m', 'perf-lab-alt sync'], id).trim();
  run(['update-ref', 'HEAD', sha]);
  return sha;
}

function gitRun(cwd: string): (args: string[], env?: NodeJS.ProcessEnv) => string {
  return (args, env) => {
    // GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE and friends from the caller's environment would point git somewhere other than `cwd`: drop every GIT_* variable.
    const clean: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) clean[k] = v;
    const r = spawnSync('git', args, { cwd, env: { ...clean, ...(env ?? {}) }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed (exit ${r.status}): ${(r.stderr ?? '').trim().slice(0, 300)}`);
    return r.stdout;
  };
}

/** TERM then KILL a process group (negative pid); a group already gone is fine. */
export async function killProcessGroup(pid: number, graceMs = 1000, kill: (pid: number, sig: NodeJS.Signals) => void = process.kill.bind(process)): Promise<void> {
  // kill(-0) is kill(0) (this process's own group) and kill(-1) is every process the user may signal: never for those, or a pid that is not one.
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
    try { kill(-pid, sig); } catch { /* ESRCH: gone already */ }
    if (sig === 'SIGTERM') await new Promise((r) => setTimeout(r, graceMs));
  }
}

function listening(port: number): boolean {
  const r = spawnSync('ss', ['-ltn'], { encoding: 'utf8' });
  return (r.stdout ?? '').split('\n').some((l) => new RegExp(`[:*]${port}\\s`).test(l));
}

export interface RealDepsOptions {
  /** Seconds startBridge waits for the listener (default 60). */
  bridgeWaitS?: number;
  /** Where lines go (default stdout with a time stamp). */
  log?: (line: string) => void;
}

/** A line splitter for a stream of chunks: a line cut by a chunk boundary is held until its end arrives. `flush` returns the held tail. */
export function lineSplitter(): { push(chunk: string): string[]; flush(): string[] } {
  let held = '';
  return {
    push(chunk) { const parts = (held + chunk).split('\n'); held = parts.pop() ?? ''; return parts.map((l) => l.replace(/\r$/, '')).filter((l) => l.trim()); },
    flush() { const t = held.replace(/\r$/, ''); held = ''; return t.trim() ? [t] : []; },
  };
}

export function realDeps(cwd: string = process.cwd(), opts: RealDepsOptions = {}): AltDeps & { cancel(): void } {
  let current: ChildProcess | null = null;
  let cancelled = false;
  const log = opts.log ?? ((l: string): void => { console.log(`[${new Date().toTimeString().slice(0, 8)}] ${l}`); });
  const waitS = opts.bridgeWaitS ?? 60;
  return {
    log,
    now: () => Date.now(),
    mkdirs: (dirs) => { for (const d of dirs) mkdirSync(d, { recursive: true }); },
    treeSha: () => syntheticSha(cwd),
    cancelled: () => cancelled,
    cancel: () => { cancelled = true; if (current?.pid) { try { process.kill(-current.pid, 'SIGTERM'); } catch { /* gone */ } } },
    runStep: (spec) => new Promise<number>((res) => {
      // A cancelled run starts nothing new, except its own cleanup (the Edge stop), which must still happen.
      if (cancelled && !spec.force) { res(143); return; }
      const child = spawn('timeout', ['-k', String(spec.killAfterS ?? STEP_KILL_AFTER_S), `${spec.timeoutS}s`, '--', ...spec.argv], { cwd, env: spec.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      current = child;
      const out = lineSplitter(), err = lineSplitter();
      const emit = (ls: string[]): void => { for (const l of ls) log(`  ${spec.name}: ${l}`); };
      child.stdout!.on('data', (b: Buffer) => emit(out.push(b.toString())));
      child.stderr!.on('data', (b: Buffer) => emit(err.push(b.toString())));
      child.once('error', (e) => { log(`  ${spec.name}: could not start: ${e.message}`); res(2); });
      child.once('close', (code, sig) => {
        emit(out.flush()); emit(err.flush());
        if (current === child) current = null;
        // `timeout` reports its own status when it was the one signalled; a step stopped by a cancel is 143 whatever that status was.
        if (cancelled && !spec.force) { res(143); return; }
        res(code ?? (sig === 'SIGTERM' ? 143 : sig === 'SIGINT' ? 130 : 137));
      });
    }),
    startBridge: async (o, env) => {
      // A listener that is already there is not ours: the new bridge would die on EADDRINUSE while the run used the stale one (and cleanup would kill nothing).
      if (listening(o.bridgePort)) { log(`[perf-lab-alt] port ${o.bridgePort} already has a listener: refusing to start a bridge on top of it (a bridge left over from an earlier run? stop it first)`); return null; }
      const outFile = join(cwd, OUT_DIR, 'bridge.log');
      mkdirSync(join(cwd, OUT_DIR), { recursive: true });
      const fd = openSync(outFile, 'a');
      const a = stepArgvs(o, '', '').bridge;
      const child = spawn(a[0]!, a.slice(1), { cwd, env, stdio: ['ignore', fd, fd], detached: true });
      let spawnError: string | null = null;
      child.once('error', (e) => { spawnError = e.message; });
      child.unref();
      const alive = (): boolean => spawnError === null && child.exitCode === null && child.signalCode === null;
      for (let i = 0; i < waitS; i++) {
        if (!alive()) break;
        if (child.pid !== undefined && listening(o.bridgePort)) {
          // Listening, but is it OUR child? Give a dying one (EADDRINUSE from a racing listener) a moment to show it.
          await new Promise((r) => setTimeout(r, 300));
          if (alive() && listening(o.bridgePort)) return child.pid;
          break;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (spawnError) log(`[perf-lab-alt] the bridge could not start: ${spawnError}`);
      if (child.pid !== undefined) await killProcessGroup(child.pid);
      return null;
    },
    killGroup: (pid) => killProcessGroup(pid),
  };
}

export async function main(argv: string[], deps?: AltDeps & { cancel?: () => void }, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let o: AltOptions;
  try { o = parseAltArgs(argv, env); } catch (e) { console.error(`[perf-lab-alt] ${(e as Error).message}\n${ALT_USAGE}`); return EXIT_USAGE; }
  if (o.help) { console.log(ALT_USAGE); return 0; }
  if (o.dryRun) { for (const l of planLines(o)) console.log(l); return 0; }
  const noPassword = passwordProblem(env);
  if (noPassword) { console.error(`[perf-lab-alt] ${noPassword}`); return EXIT_USAGE; }
  const d = deps ?? realDeps();
  const onSignal = (sig: string): void => { d.log(`[perf-lab-alt] ${sig}: stopping the running step, then cleaning up`); d.cancel?.(); };
  const handlers: [NodeJS.Signals, () => void][] = [['SIGTERM', () => onSignal('SIGTERM')], ['SIGINT', () => onSignal('SIGINT')], ['SIGHUP', () => onSignal('SIGHUP')]];
  for (const [s, h] of handlers) process.on(s, h);
  try { return await runAlt(o, d, env); } finally { for (const [s, h] of handlers) process.off(s, h); }
}

if (process.argv[1] && /perf-lab-alt\.ts$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
}
