/**
 * acgl2-frame-cost-probe: where the doorway cull's `update` and acgl2's cull and submit spend their time, under `knobs.threeOff` (M6 frame-cost recon).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-frame-cost-probe.ts [--scenario eastham-square] [--label frame-cost] [--runs-dir runs-acgl2] [--frames 400]
 *
 * Switches acgl2 on with threeOff forced, lets the world stream in, turns on `acDebug.doorwayCullTiming` and acgl2's own `profile` timers, lets the page's own loop run
 * `--frames` frames, and writes the per-update section times of the doorway cull (prelude, union and flood, walls, furniture, parts, restore), its counters, and the means of
 * acgl2's `stats` (cullMs, submitMs, draws and so on). The knob and both timers are put back. Output: <runs-dir>/<label>/frame-cost.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';

const PROBE_JS = (frames: number): string => `(async () => {
  const ac = window.__ac, d = window.acDebug, knobs = ac.acgl2.knobs, inst = ac.acgl2.debugInstance();
  const had = knobs.threeOff, hadProf = inst.profile; knobs.threeOff = true;
  try {
    await new Promise((r) => setTimeout(r, 4000));
    inst.profile = true;
    d.doorwayCullTiming(true);
    const sum = {}; let n = 0;
    await new Promise((resolve) => {
      const tick = () => {
        const st = ac.acgl2.stats;
        if (st) { n++; for (const k of Object.keys(st)) if (typeof st[k] === 'number') sum[k] = (sum[k] || 0) + st[k]; }
        if (n >= ${frames}) resolve(0); else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    const mean = {}; for (const k of Object.keys(sum)) mean[k] = Math.round((sum[k] / n) * 1000) / 1000;
    const dw = d.doorwayCullTiming();
    return { frames: n, acgl2Mean: mean, doorway: dw };
  } finally { try { d.doorwayCullTiming(false); } catch (e) {} inst.profile = hadProf; knobs.threeOff = had; }
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'frame-cost');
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
      if (!went.arrived) { log(`[frame-cost] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.setAcgl2 === 'function' && window.__ac && window.__ac.acgl2 && window.__ac.acgl2.knobs)`);
      if (!has) { log('[frame-cost] the page has no acgl2 knobs (a player build)'); return 3; }
      await page.evaluate(`window.acDebug.setAcgl2(true)`);
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        await page.waitForTimeout(1000);
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
      }
      await page.waitForTimeout(8000);
      const res = await page.evaluate(PROBE_JS(Number(flag('frames', '400'))));
      writeFileSync(join(dir, 'frame-cost.json'), JSON.stringify({ scenario: scenarioName, built, res }, null, 1) + '\n');
      log(`[frame-cost] wrote ${join(dir, 'frame-cost.json')} (built ${built})`);
      return built ? 0 : 3;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-frame-cost-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[frame-cost] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
