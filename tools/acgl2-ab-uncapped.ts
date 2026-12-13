/**
 * The vsync-free acgl2 A/B: three.js against acgl2 on the same scenario, with the acgl2 frame split into stages. Method and arms are
 * in tools/lib/acgl2-ab-lib.ts (pure, pinned by tests/verify-acgl2-ab-uncapped.ts). Needs a debug build (acgl2 is installed only there),
 * so run it through the live wrapper, which serves this worktree with Vite:
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-ab-uncapped.ts --scenario eastham-square --label ab-eastham \
 *     [--runs-dir runs-acgl2] [--reps 24] [--chunk 100] [--warm 20] [--arms three,acgl2,sky,opaque,main,nop] [--profile three,nop] [--budget-min 40]
 *
 * `--reps` is rounded UP to a whole number of Williams squares (a multiple of the arm count, twice that for an odd count), because only
 * then does every arm sit in every position and follow every other arm equally often. `--budget-min` is the wall-clock ceiling, checked
 * between chunks (default reps x arms x 15 s); the run stops with exit 3 when it passes.
 *
 * As a sim job (give it --budget, the tool's own ceiling does not cover a hang inside one chunk): `sim submit --class batch --no-page --budget 40m --source worktree:<abs path> --repo dreamweave-web --pull runs-acgl2 -- bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-ab-uncapped.ts ...`
 * `--verdict`: after the table, print the pass/fail cell row of `acgl2` against `three` (paired per-rep delta, one-sided 95% upper bound, k of n; rule in
 * docs/performance-budgets.md, "acgl2 measurement grid and verdict rule"). Needs both arms in `--arms`. By default only the CPU column decides;
 * `--verdict-gpu` (implies `--verdict`) makes the CPU+GPU-sync column count too (`--gpu-tolerance-ms`, default 0.2). Exit 4 when the verdict fails.
 * Output: <runs-dir>/<label>/uncapped.json (every chunk, frame by frame) and the markdown table on stdout.
 *
 * `--profile <arms>`: after the timing reps, a CDP CPU profile of `--profile-chunks` chunks (default 5) per named arm, written to
 * <runs-dir>/<label>/profile-<arm>.json as the top self and inclusive ms per frame by function. Profiling perturbs timing, so it never
 * shares a window with the timed reps.
 */
import type { Page } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CENSUS_POST_JS, PIXELS_POST_JS, DEFAULT_ARMS, armOrder, balancedReps, budgetSpent, chunkTaskJs, defaultBudgetMin, formatTable, formatGlCensusTable, verdictFor, cellVerdict, formatVerdictTable, mean, parseToleranceMs, validateArms, type ChunkRecord } from './lib/acgl2-ab-lib.ts';
import { inclusiveMsPerFrame, selfMsPerFrame, type CpuProfile } from './lib/perf-profile-lib.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

function topRows(m: Map<string, number>, n: number): Array<{ fn: string; msPerFrame: number }> {
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([fn, ms]) => ({ fn, msPerFrame: Math.round(ms * 1000) / 1000 }));
}

async function main(): Promise<number> {
  const scenarioName = arg('scenario', 'a9b4-census');
  const label = arg('label', `ab-${scenarioName}`);
  const runsDir = resolve(arg('runs-dir', 'runs-acgl2'));
  const chunk = Number(arg('chunk', '100')), reps0 = Number(arg('reps', '24')), warm = Number(arg('warm', '20'));
  const arms = arg('arms', DEFAULT_ARMS.join(',')).split(',').filter(Boolean);
  const profileArms = arg('profile', '').split(',').filter(Boolean);
  const profileChunks = Number(arg('profile-chunks', '5'));
  validateArms(arms);
  const verdictGpu = process.argv.includes('--verdict-gpu');
  const verdict = verdictGpu || process.argv.includes('--verdict');
  if (verdict && !(arms.includes('three') && arms.includes('acgl2'))) { console.error('[ab] --verdict needs the three and acgl2 arms in --arms'); return 2; }
  let gpuToleranceMs = 0.2;
  try { gpuToleranceMs = parseToleranceMs(arg('gpu-tolerance-ms', '0.2')); } catch (e) { console.error(`[ab] ${(e as Error).message}`); return 2; }
  if (profileArms.length > 0) validateArms(profileArms);
  const reps = balancedReps(reps0, arms.length);
  const budgetMin = Number(arg('budget-min', String(defaultBudgetMin(reps, arms.length))));
  const log = (s: string): void => { console.error(s); };
  if (reps !== reps0) log(`[ab] --reps ${reps0} rounded up to ${reps} (a whole number of Williams squares for ${arms.length} arms)`);
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[ab] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[ab] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean; seen: number };
      if (!fin.found) { log('[ab] game loop not found'); return 3; }
      const built = await prebuildAcgl2(page, log);
      if (built !== 'built') { log('[ab] acgl2 not built'); return 3; }
      if (profileArms.length > 0 && !session.rawPage) { log('[ab] --profile needs the Edge session (no raw page on this lane)'); return 3; }
      const records: ChunkRecord[] = [];
      const extras: Array<{ rep: number; arm: string; acc: unknown; stats: unknown; info: unknown }> = [];
      const started = Date.now();
      const overBudget = (): boolean => budgetSpent(Date.now() - started, budgetMin);
      for (let rep = 0; rep < reps; rep++) {
        for (const arm of armOrder(rep, arms)) {
          if (overBudget()) { log(`[ab] wall-clock budget of ${budgetMin} min spent at rep ${rep} ${arm}: stopping (no result written)`); return 3; }
          const r = await page.evaluate(chunkTaskJs(arm, warm, chunk)) as { ok: boolean; why?: string; cpu: number[]; total: number[]; enabledSeen: boolean | null; acc: unknown; stats: unknown; info: unknown; gl?: ChunkRecord['gl'] };
          if (!r.ok) { log(`[ab] ${r.why ?? 'chunk failed'}`); return 3; }
          // An acgl2 arm that did not actually draw with acgl2 would silently measure three: refuse it.
          if (arm !== 'three' && r.enabledSeen !== true) { log(`[ab] arm ${arm}: acgl2 was not enabled after the chunk (it switched itself off)`); return 3; }
          records.push({ rep, arm, cpu: r.cpu, total: r.total, gl: r.gl ?? null, stats: (r.stats as ChunkRecord['stats']) ?? null });
          extras.push({ rep, arm, acc: r.acc, stats: r.stats, info: r.info });
          log(`[ab] rep ${rep} ${arm}: cpu ${mean(r.cpu).toFixed(2)} ms, total ${mean(r.total).toFixed(2)} ms`);
          await page.waitForTimeout(200);
        }
      }
      const dir = join(runsDir, label);
      mkdirSync(dir, { recursive: true });
      // --census / --pixels: one extra untimed chunk with the instanced-part coverage census and the plain-vs-instanced pixel diff (see lib CENSUS_POST_JS / PIXELS_POST_JS).
      if (process.argv.includes('--census') || process.argv.includes('--pixels')) {
        const post = (process.argv.includes('--census') ? CENSUS_POST_JS : '') + (process.argv.includes('--pixels') ? PIXELS_POST_JS : '');
        const r = await page.evaluate(chunkTaskJs('acgl2', 20, 3, post)) as { ok: boolean; why?: string; census?: unknown; pixels?: unknown };
        if (!r.ok) { log(`[ab] census chunk: ${r.why ?? 'failed'}`); return 3; }
        writeFileSync(join(dir, 'census.json'), JSON.stringify({ census: r.census ?? null, pixels: r.pixels ?? null }, null, 1) + '\n');
        console.log(`\nCENSUS ${JSON.stringify(r.census ?? null)}\nPIXELS ${JSON.stringify(r.pixels ?? null)}`);
      }
      writeFileSync(join(dir, 'uncapped.json'), JSON.stringify({ scenario: scenarioName, chunk, reps, warm, arms, at: new Date().toISOString(), chunks: records, extras }) + '\n');
      console.log(`${scenarioName} (${label}): ${reps} reps x ${chunk} frames, warm ${warm}\n\n${formatTable(records)}`);
      const glTable = formatGlCensusTable(records);
      if (glTable) console.log(`\nGL-level census (3 untimed frames at the end of every chunk, mean over chunks):\n\n${glTable}`);
      // The instanced-part arm, when present, is also paired against three and against plain acgl2 (reported, never counted in the exit code).
      if (arms.includes('acgl2-instparts') || arms.includes('acgl2-instparts2')) {
        const rows = (['acgl2-instparts', 'acgl2-instparts2'] as const).filter((b) => arms.includes(b)).flatMap((b) => [['three', b], ['acgl2', b]]).filter(([a]) => arms.includes(a)).map(([a, b]) => ({ cell: `${scenarioName} (${scenario.preset}): ${b} vs ${a}`, verdict: verdictFor(records, a, b, { rule: 'cpuGpu', gpuToleranceMs }) }));
        console.log(`\n${formatVerdictTable(rows)}`);
      }
      let verdictExit = 0;
      if (verdict) {
        const cv = cellVerdict(records, { gpu: verdictGpu, gpuToleranceMs });
        console.log(`\n${formatVerdictTable([{ cell: `${scenarioName} (${scenario.preset})`, verdict: cv.verdict }])}`);
        verdictExit = cv.exitCode;
      }
      for (const arm of profileArms) {
        const real = session.rawPage as Page;
        const cdp = await real.context().newCDPSession(real);
        try {
          await cdp.send('Profiler.enable');
          await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
          await cdp.send('Profiler.start');
          for (let i = 0; i < profileChunks; i++) {
            if (overBudget()) { log(`[ab] wall-clock budget of ${budgetMin} min spent while profiling ${arm}: stopping`); return 3; }
            const r = await page.evaluate(chunkTaskJs(arm, warm, chunk)) as { ok: boolean; why?: string; enabledSeen: boolean | null };
            if (!r.ok) { log(`[ab] profile ${arm}: ${r.why ?? 'chunk failed'}`); return 3; }
            if (arm !== 'three' && r.enabledSeen !== true) { log(`[ab] profile ${arm}: acgl2 was not enabled after the chunk (it switched itself off)`); return 3; }
          }
          const { profile } = await cdp.send('Profiler.stop') as { profile: CpuProfile };
          const frames = profileChunks * (warm + chunk);
          writeFileSync(join(dir, `profile-${arm}.json`), JSON.stringify({ arm, frames, self: topRows(selfMsPerFrame(profile, frames), 60), inclusive: topRows(inclusiveMsPerFrame(profile, frames), 80) }, null, 1) + '\n');
          log(`[ab] profile ${arm}: ${frames} frames -> ${join(dir, `profile-${arm}.json`)}`);
        } finally {
          await cdp.send('Profiler.disable').catch(() => undefined);
          await cdp.detach().catch(() => undefined);
        }
      }
      return verdictExit;
    } finally {
      try { if (session) await session.page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); } finally {
        try { await session?.close(); } finally { await deps.closeOwnPages(); }
      }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[ab] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});
