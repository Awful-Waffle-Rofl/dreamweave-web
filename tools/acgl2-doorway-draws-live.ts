/**
 * acgl2-doorway-draws-live: the draws, drawn parts and drawn cells acgl2 submits at 12 headings of a scenario spot, to measure what the outdoor doorway cull saves.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-doorway-draws-live.ts --scenario eastham-square --label dd-on --runs-dir runs-acgl2 [--param doorwaycull=0] [--frames 30]
 *
 * Run it twice on the same build, once as is and once with `--param doorwaycull=0` (the cull stood down), and diff the two files. At each heading
 * (`acDebug.setPlayerYaw(k * 2 pi / 12)`) it settles, then lets the page's own loop run `--frames` frames and writes the means of acgl2's `stats`
 * (draws, partsDrawn, cellsDrawn, ...). Output: <runs-dir>/<label>/doorway-draws.json (numbers only).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';

const HEADINGS = 12;
const HEADING_JS = (yaw: number, frames: number, settleMs: number): string => `(async () => {
  const ac = window.__ac;
  window.acDebug.setPlayerYaw(${yaw});
  await new Promise((r) => setTimeout(r, ${settleMs}));
  const sum = {}; let n = 0;
  await new Promise((resolve) => {
    const tick = () => {
      const st = ac.acgl2.stats;
      if (st) { n++; for (const k of Object.keys(st)) if (typeof st[k] === 'number') sum[k] = (sum[k] || 0) + st[k]; }
      if (n >= ${frames}) resolve(0); else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const mean = {}; for (const k of Object.keys(sum)) mean[k] = Math.round((sum[k] / n) * 100) / 100;
  return { frames: n, mean };
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'doorway-draws');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[doorway-draws] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const has = await page.evaluate(`!!(window.__ac && window.__ac.acgl2 && window.__ac.acgl2.knobs)`);
      if (!has) { log('[doorway-draws] the page has no acgl2 knobs (a player build)'); return 3; }
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        await page.waitForTimeout(1000);
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
      }
      await page.waitForTimeout(8000);
      const frames = Number(flag('frames', '30'));
      const headings: { heading: number; yaw: number; frames: number; mean: Record<string, number> }[] = [];
      for (let k = 0; k < HEADINGS; k++) {
        const yaw = (k * 2 * Math.PI) / HEADINGS;
        const h = await page.evaluate(HEADING_JS(yaw, frames, Number(flag('heading-settle-ms', '2500')))) as { frames: number; mean: Record<string, number> };
        headings.push({ heading: k, yaw, ...h });
        log(`[doorway-draws] h${k}: ${h.mean.draws} draws, ${h.mean.partsDrawn} parts, ${h.mean.cellsDrawn} cells`);
      }
      writeFileSync(join(dir, 'doorway-draws.json'), JSON.stringify({ scenario: scenarioName, built, headings }, null, 1) + '\n');
      log(`[doorway-draws] wrote ${join(dir, 'doorway-draws.json')} (built ${built})`);
      return built ? 0 : 3;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-doorway-draws-live\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[doorway-draws] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
