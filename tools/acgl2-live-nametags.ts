/**
 * acgl2-live-nametags: the live "Nametags draw over objects" check (debug build). It boots a scenario (default: Eastham square), takes a baseline page screenshot, turns on
 * `acDebug.nametagsProbe` (UB's default Nametags settings, no plugin window needed), waits for the 4 Hz chooser and takes a second screenshot. The tags are items in the marker
 * record that acgl2 draws, so the second canvas frame differs by their text. Reads back how many tags the chooser kept and the marker pass's item count.
 * Also the live boot smoke for a main.ts edit: it needs the page to log in, build acgl2 and reach window.__ac.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-nametags.ts --label c6-nt-nametags --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/nametags.json`, `without.png`, `with.png`. Exit 0 when at least one tag is chosen and both canvas captures were taken (read them: the tags are in with.png), 4 when not (a scenario with no
 * tagged object in range shows 0 tags: pick another with --scenario), 3 when the page did not load. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square-classic'), label = flag('label', 'acgl2-nametags');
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
      if (!went.arrived) { log(`[nametags] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && typeof window.acDebug.nametagsProbe === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[nametags] the page has no acgl2 contract or no nametagsProbe (a player build, or acgl2 did not install)'); return 3; }
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
        if (!built) await page.waitForTimeout(1000);
      }
      await page.waitForTimeout(6000);
      // The WebGL canvas (the world, with the tags or the beam); the page has no screenshot seam, so DOM overlays are read back as numbers instead.
      const shot = async (name: string): Promise<boolean> => {
        const r = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null };
        if (typeof r.url !== 'string' || !r.url.startsWith('data:image/png;base64,')) return false;
        writeFileSync(join(dir, name), Buffer.from(r.url.slice(22), 'base64'));
        return true;
      };
      const shot1 = await shot('without.png');
      await page.evaluate(`window.acDebug.nametagsProbe(true)`);
      await page.waitForTimeout(2500);
      const shot2 = await shot('with.png');
      const info = await page.evaluate(`window.acDebug.nametagsInfo()`) as { on: boolean; tags: number };
      const mk = await page.evaluate(`(() => { const m = window.__ac && window.__ac.acgl2 && window.__ac.acgl2.markers; return m && m.stats ? m.stats : null; })()`) as Record<string, number> | null;
      const msgs = await page.evaluate(`(window.__acgl2ProbeMsgs || []).filter((m) => m.type !== 'log').slice(0, 5)`);
      await page.evaluate(`window.acDebug.nametagsProbe(false)`);
      const ok = built && info.on && info.tags > 0 && shot1 && shot2;
      writeFileSync(join(dir, 'nametags.json'), JSON.stringify({ scenario: scenarioName, built, info, markerStats: mk, errors: msgs, screenshots: shot1 && shot2, ok }, null, 2) + '\n');
      log(`[nametags] built=${built} on=${info.on} tags=${info.tags} markers=${JSON.stringify(mk)} errors=${JSON.stringify(msgs)} screenshots=${shot1 && shot2} -> ${ok ? 'OK (look at with.png vs without.png)' : 'NOT OK'}`);
      return ok ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-nametags\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[nametags] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    process.exit(code);
  });
}
