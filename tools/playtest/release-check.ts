/**
 * Release check: log web-client sessions into the LOCAL server, run cases of the release test plan and write pass/fail with evidence.
 *
 *   npx tsx tools/playtest/release-check.ts --list
 *   npx tsx tools/playtest/release-check.ts --cases C-2,I-1 | all  [--out <dir>] [--server-build <text>] [--commit <sha>]
 *
 * Live runs go through the sim queue (docs/agent-play.md, "Release check"). Exit: 0 all pass, 1 any fail, 2 setup, 3 any blocked but no
 * fail. `<out>/report.json` and `<out>/summary.md` are rewritten after every case.
 *
 * TODO (handed over unfinished): never run against a server, so every case's commands, positions and texts are unproven; no vitest file
 * for release/lib.ts and release/cases/route.ts (status rules, restore order and restore-after-throw, dialog pick, line matching).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { REPO } from '../lib/game-session.ts';
import { runLive } from '../lib/perf-preflight.ts';
import { CASES } from './release/cases/index.ts';
import { buildReport, EXIT_SETUP, exitCode, realDeadline, runCases, selectCases, summaryMarkdown, withNotRun, type CaseResult, type ReleaseCase, type ReportMeta } from './release/lib.ts';
import { OpenFailed } from './release/open.ts';
import { LiveProvider, redact } from './release/client.ts';
import { prepareClients } from './release/prepare.ts';
import { xpForLevel } from './release/dat.ts';
import { shardTargetProblem } from './phase0-gate-lib.ts';

const arg = (name: string): string | undefined => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };

function commit(): string {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return 'unknown (no git checkout here; pass --commit)'; }
}

function write(out: string, meta: ReportMeta, results: CaseResult[]): void {
  const report = buildReport(meta, results);
  for (const [name, text] of [['report.json', `${JSON.stringify(report, null, 1)}\n`], ['summary.md', summaryMarkdown(report)]] as const) {
    writeFileSync(join(out, `${name}.tmp`), redact(text));
    renameSync(join(out, `${name}.tmp`), join(out, name));
  }
}

async function run(cases: ReleaseCase[], out: string, meta: ReportMeta): Promise<number> {
  const provider = new LiveProvider((line) => console.log(redact(line)), join(out, 'open'));
  try {
    // A staff client that cannot open is a setup problem, not twelve blocked cases.
    if (cases.some((c) => (c.needs.clients ?? []).length > 0 || c.needs.market)) {
      try {
        const staff = await provider.open({ role: 'staff', as: 'staff' });
        meta.notes = staff.openNotes?.splice(0);
      } catch (e) {
        if (e instanceof OpenFailed) write(out, { ...meta, notes: e.notes }, withNotRun(cases, []));
        console.error(redact(`release check: ${(e as Error).message}`));
        return EXIT_SETUP;
      }
    }
    const results = await runCases(cases, {
      provider,
      prepare: (ctx, specs) => prepareClients(ctx, specs, { xpForLevel }),
      log: (line) => console.log(redact(line)),
      evidence: (id, ports) => { const dir = join(out, id); mkdirSync(dir, { recursive: true }); return provider.evidence(dir, ports); },
    }, (done) => write(out, meta, withNotRun(cases, done)));
    console.log(redact(summaryMarkdown(buildReport(meta, results))));
    console.log(`release check: report in ${out}`);
    return exitCode(results);
  } finally {
    await realDeadline(60_000, () => provider.close().catch(() => undefined), () => undefined);
  }
}

async function main(): Promise<number> {
  if (process.argv.includes('--list')) {
    for (const c of CASES) console.log(`${c.id.padEnd(6)} ${c.title} [${(c.needs.clients ?? []).map((n) => (typeof n === 'string' ? n : JSON.stringify(n))).join('+') || 'no client'}, ${c.timeLimitS} s]`);
    return 0;
  }
  const out = resolve(arg('--out') ?? join(REPO, 'verification', 'release-check'));
  let cases: ReleaseCase[];
  try { cases = selectCases(CASES, arg('--cases') ?? ''); } catch (e) {
    // An older report left in place would read as this run's.
    for (const name of ['report.json', 'summary.md']) rmSync(join(out, name), { force: true });
    console.error((e as Error).message);
    return EXIT_SETUP;
  }
  mkdirSync(out, { recursive: true });
  const meta: ReportMeta = {
    startedAt: new Date().toISOString(),
    clientCommit: arg('--commit') ?? commit(),
    serverBuild: arg('--server-build') ?? 'not told by the server (no in-game version command; pass --server-build)',
  };
  // Before anything can fail: an earlier run's report is gone, and this one says "not run" for every case until it has run.
  write(out, meta, withNotRun(cases, []));
  if (!cases.some((c) => (c.needs.clients ?? []).length > 0)) return run(cases, out, meta);
  const refused = shardTargetProblem([{ label: 'AC_URL', value: process.env.AC_URL }, { label: 'AC_BASE', value: process.env.AC_BASE }, { label: 'AC_BRIDGE', value: process.env.AC_BRIDGE }]);
  if (refused) { console.error(refused); return EXIT_SETUP; }
  return runLive(() => run(cases, out, meta));
}

main().then((c) => process.exit(c), (e) => { console.error(redact(String((e as Error)?.stack ?? e))); process.exit(EXIT_SETUP); });
