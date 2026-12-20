/**
 * jump-bench: the flat jump bench, live (design item J4, stage 2). For each Jump skill level it sets the skill, then for each of the 17 jump modes and
 * each power it teleports to the pad, waits until the body is grounded and still, makes one driven jump (`__acAgent.jumpDriven`), reads the record and
 * judges it against the formulas. Writes verification/jump-bench/<stamp>/rows.jsonl (one row per jump, appended as it ends), report.md and run.json.
 *
 * Usage: see USAGE in tools/playtest/jump-bench-lib.ts, or `--help`. `--plan` prints the cells, the estimate and the sim lines and touches nothing.
 *
 * THIS IS A LIVE TOOL. It takes the live-stack lock (perf-preflight runLive, as run-guides does), so it runs through `sim submit` and nothing else; the
 * owner gives a go-ahead for each live run and a live run goes to `--machine main` with the owner watching. A direct run is refused by the guard hook.
 *
 * What it changes on the character: the Jump skill (`@modifyskill` saves it), put back at the end; health and stamina (`@heal`, `@setvital`); its position.
 * A run that is killed before the end leaves the skill changed: owed.json (rewritten after every @modifyskill) and the line `SKILL RESTORE OWED` (printed at once, at the end however it ended, and by the SIGINT / SIGTERM handlers) say by how much.
 *
 * Exit: 0 the matrix ran to the end (failed jumps are data, not a failed run) | 1 it ended early (died, errors in a row, a signal) | 2 usage or setup |
 *       3 not the agent TEST build | 4 nothing was judged | 10 live preflight skip.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { REPO } from '../lib/game-session.ts';
import { runLive } from '../lib/perf-preflight.ts';
import { matrixCells, type BenchProgress, type BenchRow } from '../../packages/renderer/src/agent/jumpBench.ts';
import { renderReport } from '../../packages/renderer/src/agent/jumpBenchReport.ts';
import { EXIT, utcStamp } from './runner-core.ts';
import { playtestUrlParams, openPlaytestSession } from './session.ts';
import { makePageHost, type EvalPage } from './jump-bench-host.ts';
import {
  OwedLedger, USAGE, debtRefusal, installOwedSignalHandlers, ledgerFileFor, makeOwedWriter, markSettled, scanDebts, UsageError, doneKeys, padOf, runBenchGuarded, estimateMatrixMinutes, loadConfig, matrixFor, parseArgs, parseRows, simSubmitLine, teleportCommand, type Args, type BenchConfig,
} from './jump-bench-lib.ts';

const realClock = {
  now: (): number => Date.now(),
  sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)),
  after: (ms: number, fn: () => void): (() => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
};

/** The tool's own flags as they would be typed again (for the printed sim lines). */
function toolArgs(a: Args, extra: string[]): string[] {
  const out: string[] = [`--character "${a.character ?? '<character>'}"`];
  if (a.preset) out.push(`--preset ${a.preset}`);
  if (a.skills) out.push(`--skills ${a.skills.join(',')}`);
  if (a.modes) out.push(`--modes ${a.modes.join(',')}`);
  if (a.powers) out.push(`--powers ${a.powers.join(',')}`);
  if (a.watch) out.push('--watch');
  if (a.pauseMs !== null && !a.watch) out.push(`--pause-ms ${a.pauseMs}`);
  if (a.refill !== 'jump') out.push(`--refill ${a.refill}`);
  out.push(`--label ${a.label}`, ...extra);
  return out;
}

export function planLines(a: Args, cfg: BenchConfig): string[] {
  const spec = matrixFor(a, cfg);
  const cells = matrixCells(spec);
  const pause = a.pauseMs ?? cfg.timing.pauseMs;
  const min = estimateMatrixMinutes(spec, pause, cfg.timing);
  const boot = 4; // login, the game files already in the profile, the daemon: an estimate
  const L: string[] = [];
  L.push(`pad: ${cfg.pad.label}`);
  L.push(`teleport line: ${teleportCommand(cfg)}   heading ${cfg.pad.headingDeg}`);
  L.push(`matrix: ${spec.skills.length} skills x ${spec.modes.length} modes x ${spec.powers.length} powers = ${cells.length} jumps`);
  L.push(`estimate (inference from the drive's phases, not a measurement): ${min} min of jumping + about ${boot} min to boot = about ${Math.round(min + boot)} min`);
  const budget = Math.max(15, Math.ceil((min + boot) * 1.5));
  const watchedExtra = a.attach ? [`--attach ${a.attach}`] : [];
  L.push(`sim line: ${simSubmitLine({ worktree: REPO, budgetMin: budget, label: `jump-bench-${a.label}`, toolArgs: toolArgs(a, watchedExtra), watch: a.watch })}`);
  return L;
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env, runsRoot: string = join(REPO, 'verification', 'jump-bench')): Promise<number> {
  let args: Args;
  try { args = parseArgs(argv, env); } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`${e.message}\n${USAGE}`);
    return EXIT.SETUP;
  }
  if (args.help) { console.log(USAGE); return 0; }
  let cfg: BenchConfig;
  try { cfg = loadConfig(resolve(REPO, args.config)); } catch (e) { console.error(`config ${args.config}: ${(e as Error).message}`); return EXIT.SETUP; }
  let spec;
  try { spec = matrixFor(args, cfg); matrixCells(spec); } catch (e) { console.error((e as Error).message); return EXIT.SETUP; }
  if (args.plan) { for (const l of planLines(args, cfg)) console.log(l); return 0; }
  if (!args.character) { console.error(`--character (or AC_CHARACTER) is required: an Admin character, @modifyskill needs it\n${USAGE}`); return EXIT.SETUP; }
  if (args.watch && !args.attach) console.warn('[jump-bench] --watch without --attach (or AC_ATTACH): a launched browser is headless, so nothing is visible. Attach to the owner\'s browser.');

  const runDir = args.resume !== null ? resolve(REPO, args.resume) : args.out !== null ? resolve(REPO, args.out) : join(runsRoot, `${utcStamp()}-${args.label}`);
  // An earlier run that left the skill changed blocks this one until its debt is paid and acknowledged with --debt-settled. Three places are read: the run
  // dirs under the runs root, the dir this run will use (--resume / --out may point anywhere), and the character's ledger outside the tree, which a sim
  // job's own tree (and so its --pull'd dirs) never shows to the next job.
  const ledgerFile = ledgerFileFor(args.character, env);
  const scan = scanDebts({ root: runsRoot, extraDirs: [runDir], ledgerFile, settled: args.debtSettled.map((d) => resolve(REPO, d)) });
  if (scan.acknowledged.length) {
    try { markSettled(scan.acknowledged, new Date().toISOString()); console.log(`[jump-bench] debt acknowledged by --debt-settled: ${scan.acknowledged.map((d) => d.dir).join(', ')}`); } catch (e) { console.error(`[jump-bench] could not write the settled marker: ${(e as Error).message}`); return EXIT.SETUP; }
  }
  if (scan.unpaid.length) { console.error(debtRefusal(scan.unpaid)); return EXIT.SETUP; }
  console.log(`[jump-bench] skill debt ledger: ${ledgerFile}`);

  mkdirSync(runDir, { recursive: true });
  const rowsPath = join(runDir, 'rows.jsonl');
  const earlier: BenchRow[] = args.resume !== null && existsSync(rowsPath) ? parseRows(readFileSync(rowsPath, 'utf8')) : [];
  const done = doneKeys(earlier);
  if (earlier.length) console.log(`[jump-bench] resuming ${runDir}: ${earlier.length} rows, ${done.size} kept, ${earlier.length - done.size} error rows run again`);
  const startedAt = new Date().toISOString();
  // The Jump skill debt: owed.json is rewritten on every change and the line is printed at once, at the end however the run ends, and by the signal handlers below.
  const ledger = new OwedLedger({
    writeFile: makeOwedWriter({ runDir, ledgerFile, character: args.character, onError: (f, e) => console.error(`[jump-bench] could not write ${f}: ${(e as Error).message}`) }),
    log: (l) => console.error(l), now: () => new Date().toISOString(),
  });

  const body = async (): Promise<number> => {
    const opened = await openPlaytestSession({
      port: args.port, attach: args.attach, profile: args.profile, character: args.character, chatSource: 'page', command: '@test',
      urlParams: playtestUrlParams(1, true), log: (l) => console.log(l),
    });
    if (!opened.ok) return opened.exit;
    const session = opened.session;
    // A kill (the sim budget, Ctrl-C) leaves the skill changed: say how much, synchronously, before anything that could hang.
    const removeSignalHandlers = installOwedSignalHandlers(process, ledger, () => {
      const hard = setTimeout(() => process.exit(130), 10_000); hard.unref();
      void session.close().catch(() => undefined).finally(() => process.exit(130));
    });
    try {
      const page = session.page as unknown as EvalPage & { evaluate(expression: string): Promise<unknown> };
      const ident = await session.readIdentity();
      if (!ident.apiExposed) { console.error('[jump-bench] the page has no agent API: this is not the agent TEST build'); return EXIT.WRONG_BUILD; }

      const host = makePageHost(page, cfg, realClock);

      const total = matrixCells(spec).length;
      const progress = (p: BenchProgress): void => {
        const line = `jump bench ${p.index}/${total} ${p.cell.skill} ${p.cell.modeKey} p${p.cell.power.toFixed(1)} ${p.phase}`;
        console.log(`[jump-bench] ${line}`);
        if (args.watch) void page.evaluate(`document.title = ${JSON.stringify(line)}`).catch(() => undefined);
      };
      const result = await runBenchGuarded(host, {
        matrix: spec, pad: padOf(cfg), tol: cfg.tolerances,
        timing: { ...cfg.timing, ...(args.pauseMs !== null ? { pauseMs: args.pauseMs } : {}) }, done, refill: args.refill,
        onRow: (r) => appendFileSync(rowsPath, `${JSON.stringify(r)}\n`), onProgress: progress,
      }, ledger);

      const rows = [...earlier.filter((r) => !result.rows.some((n) => n.key === r.key)), ...result.rows];
      const report = renderReport(rows, {
        label: args.label, startedAt, pad: `${cfg.pad.label} (landblock ${cfg.pad.landblock}, local ${cfg.pad.x}, ${cfg.pad.y})`, headingDeg: cfg.pad.headingDeg, character: session.character || args.character,
        tol: cfg.tolerances, aborted: result.aborted, skillBefore: result.skillBefore, skillBonus: result.bonus, skillRestoredTo: result.skillRestoredTo, restoreError: result.restoreError, owedDelta: result.owedDelta, preset: args.preset,
      });
      writeFileSync(join(runDir, 'report.md'), report);
      writeFileSync(join(runDir, 'run.json'), JSON.stringify({ startedAt, args: { ...args, character: undefined }, matrix: spec, aborted: result.aborted, start: result.start, skillBefore: result.skillBefore, skillBonus: result.bonus, skillRestoredTo: result.skillRestoredTo, owedDelta: result.owedDelta, restoreError: result.restoreError, rows: rows.length }, null, 1));
      console.log(`[jump-bench] rows ${join(runDir, 'rows.jsonl')}\n[jump-bench] report ${join(runDir, 'report.md')}`);
      const judged = rows.filter((r) => r.status === 'pass' || r.status === 'fail').length;
      if (result.aborted) { console.error(`[jump-bench] ended early: ${result.aborted}`); return 1; }
      return judged === 0 ? EXIT.NOTHING_VERIFIED : 0;
    } finally {
      removeSignalHandlers();
      await session.close();
    }
  };
  return runLive(() => body());
}

if (process.argv[1] && /jump-bench\.ts$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e); process.exit(EXIT.SETUP); });
}
