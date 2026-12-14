/**
 * acgl2-live-streaming-probe: do env-cell stabs end up drawn by acgl2 (three off) when the dat that holds their models streams in LATE?
 *
 * The cold teleport into a dungeon loads its cells while the models of their stabs (Setups, GfxObjs) are still on their way from the local dat store. Before the miss rule
 * (acgl2 streaming retry, PR 587) a cell built across such a miss kept the stab as an unfiled `noModel` for its whole life, so under `threeOff` the stab was drawn by nobody.
 * Run it twice with the same scenario, once streaming (`--param localStream=1`) and once whole-file (`--param localStream=0`, the control), and compare:
 *
 *   sim submit --class batch --no-page --account simb01 --mem 5 --budget 30m --source commit:<sha> --repo dreamweave-web --label acgl2-stream-live --pull runs-acgl2 -- \
 *     bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-streaming-probe.ts --scenario dungeon-1 --label stream-on --param acgl2=1 --param acgl2threeoff=1 --param localStream=1
 *   (the control: the same with `--label stream-off ... --param localStream=0`)
 *
 * It waits for the store's unresolved misses to drain, then reads, per loaded env cell, the stabs acgl2 filed and the ones it left unfiled, by reason. Output:
 * <runs-dir>/<label>/streaming-probe.json. Exit 0 = cells are loaded, no stab is unfiled for `noModel` beyond `--allow-nomodel` (default 0) and, when streaming, the store
 * reported at least one miss (so the late arrival really happened); 1 = a stab is missing; 3 = inconclusive (no acgl2 handle, no cells, no streaming store, misses never drained).
 * The last line is `STREAM_PROBE verdict=<pass|fail|inconclusive> ...`, a one-line summary with no URL or account in it.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { PROBE_JS, judgeProbe, type ProbeReport } from './lib/acgl2-live-streaming-lib.ts';

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'dungeon-1'), label = flag('label', 'streaming-probe');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '15000')), drainMs = Number(flag('drain-ms', '90000'));
  const allowNoModel = Number(flag('allow-nomodel', '0'));
  const streaming = argv.some((a, i) => a === '--param' && argv[i + 1] === 'localStream=1');
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[streaming-probe] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      let rep = await page.evaluate(PROBE_JS) as ProbeReport;
      // Let the late files land: sample until nothing is unresolved (and the loader count is steady), up to --drain-ms.
      const t0 = Date.now();
      let last = '';
      while (Date.now() - t0 < drainMs) {
        const key = JSON.stringify([rep.unresolved, rep.totals?.cells, rep.totals?.filed, rep.loaderStats?.noData]);
        if ((rep.unresolved === null || rep.unresolved === 0) && key === last) break;
        last = key;
        await page.waitForTimeout(3000);
        rep = await page.evaluate(PROBE_JS) as ProbeReport;
      }
      const j = judgeProbe(rep, streaming, allowNoModel);
      writeFileSync(join(dir, 'streaming-probe.json'), JSON.stringify({ scenario: scenarioName, streaming, verdict: j, report: rep }, null, 1) + '\n');
      const t = rep.totals;
      console.log(`STREAM_PROBE verdict=${j.verdict} streaming=${streaming} cells=${t?.cells ?? 0} filed=${t?.filed ?? 0} noModel=${t?.unfiled.noModel ?? 0} animated=${t?.unfiled.animated ?? 0} cellParts=${t?.cellParts ?? 0} refusedNoData=${rep.loaderStats?.noData ?? 0} unresolved=${rep.unresolved ?? -1} misses=${rep.misses ?? -1} arrivals=${rep.arrivalNotices ?? -1} storeSeen=${rep.storeSeen} threeOff=${rep.knobs?.threeOff ?? 'n/a'} (${j.why})`);
      return j.verdict === 'pass' ? 0 : j.verdict === 'fail' ? 1 : 3;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-streaming-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[streaming-probe] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
