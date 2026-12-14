/**
 * acgl2-live-markers: the live "world markers draw" check (debug build): `--kind quest` (more kinds as the overlays move). It boots a scenario (default: Eastham square), captures one frame, turns on
 * `acDebug.markerProbe(kind)` (the overlay driven through its real record path with probe inputs) and captures a second frame. The two frames differ by the markers.
 * Also serves as the live boot smoke for a main.ts edit: it needs the page to log in, build acgl2 and reach window.__ac.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-markers.ts --label c6-0-markers --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/markers.json`, `without.png`, `with.png`. Exit 0 when the markers change the frame, 4 when not, 3 when the page did not load.
 * Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS, READ_JS } from './lib/acgl2-live-read.ts';

const decode = (url: string): Buffer => Buffer.from(url.slice(22), 'base64');

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square-classic'), label = flag('label', 'acgl2-markers');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const kind = flag('kind', 'quest');
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[markers] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && typeof window.acDebug.markerProbe === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[markers] the page has no acgl2 contract or no markerProbe (a player build, or acgl2 did not install)'); return 3; }
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
        if (!built) await page.waitForTimeout(1000);
      }
      await page.waitForTimeout(8000);
      const without = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
      await page.evaluate(`window.acDebug.markerProbe(${JSON.stringify(kind)})`);
      await page.waitForTimeout(2500);
      const withLines = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
      const reading = await page.evaluate(READ_JS) as { enabled: boolean | null; stats: { draws?: number } | null };
      const mk = await page.evaluate(`(() => { const i = window.acDebug && window.acDebug.acgl2Info && window.acDebug.acgl2Info(); return i && i.markers ? i.markers : null; })()`) as Record<string, number> | null;
      const probe = kind === 'nav' ? await page.evaluate(`(() => { const f = window.acDebug && window.acDebug.navProbeStats; return f ? f() : null; })()`) as Record<string, unknown> | null : null;
      const ok1 = typeof without.url === 'string' && without.url.startsWith('data:image/png;base64,');
      const ok2 = typeof withLines.url === 'string' && withLines.url.startsWith('data:image/png;base64,');
      if (ok1) writeFileSync(join(dir, 'without.png'), decode(without.url as string));
      if (ok2) writeFileSync(join(dir, 'with.png'), decode(withLines.url as string));
      const ok = built && reading.enabled === true && ok1 && ok2;
      const out = { scenario: scenarioName, kind, built, enabled: reading.enabled, draws: reading.stats?.draws ?? 0, markerStats: mk, navProbe: probe, litWithout: without.lit, litWith: withLines.lit, pngs: ok1 && ok2, ok };
      writeFileSync(join(dir, 'markers.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[markers] built=${built} enabled=${reading.enabled} markers=${JSON.stringify(mk)} pngs=${ok1 && ok2} -> ${ok ? 'OK (look at with.png vs without.png)' : 'NOT OK'}`);
      return ok ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-markers\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[markers] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    process.exit(code);
  });
}
