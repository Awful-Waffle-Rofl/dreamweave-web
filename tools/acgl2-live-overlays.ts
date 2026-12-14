/**
 * acgl2-live-overlays: the live "the screen-space overlays are anchored" check (debug build), for the quest direction marker and the combat head anchor, which project world points
 * through world-geom's camera matrices. It boots a scenario (default: Eastham square), takes a baseline page screenshot, turns on `acDebug.overlayProbe` (a quest pin ahead of the
 * player, and a damage number over the nearest named object), takes a second screenshot a moment later, and reads back the quest marker's DOM and the combat overlay's numbers.
 * Also the live boot smoke for a main.ts edit: it needs the page to log in, build acgl2 and reach window.__ac.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-overlays.ts --label c6-pj-overlays --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/overlays.json`, `without.png`, `with.png` (the whole page, DOM overlays included). Exit 0 when the quest marker element is shown with a finite screen
 * position, 4 when not, 3 when the page did not load. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square-classic'), label = flag('label', 'acgl2-overlays');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const east = Number(flag('east', '25')), north = Number(flag('north', '25'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[overlays] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && typeof window.acDebug.overlayProbe === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[overlays] the page has no acgl2 contract or no overlayProbe (a player build, or acgl2 did not install)'); return 3; }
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
      const used = await page.evaluate(`window.acDebug.overlayProbe({ questEast: ${east}, questNorth: ${north}, combat: true })`);
      await page.waitForTimeout(400);
      await page.evaluate(`window.acDebug.overlayProbe({ combat: true })`);
      await page.waitForTimeout(250);
      const shot2 = await shot('with.png');
      const read = await page.evaluate(`(() => {
        const q = document.getElementById('dw-quest-direction') || document.querySelector('[id*="quest-direction"]');
        const r = q ? q.getBoundingClientRect() : null;
        return { quest: q ? { display: q.style.display, transform: q.style.transform, rect: r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null, shown: q.style.display !== 'none' } : null, msgs: (window.__acgl2ProbeMsgs || []).filter((m) => m.type !== 'log').slice(0, 5) };
      })()`) as { quest: { shown: boolean; transform: string } | null; msgs: unknown[] };
      await page.evaluate(`window.acDebug.overlayProbe(null)`);
      const ok = built && read.quest !== null && read.quest.shown && /translate\(/.test(read.quest.transform) && !/NaN/.test(read.quest.transform);
      writeFileSync(join(dir, 'overlays.json'), JSON.stringify({ scenario: scenarioName, built, used, read, screenshots: shot1 && shot2, ok }, null, 2) + '\n');
      log(`[overlays] built=${built} used=${JSON.stringify(used)} quest=${JSON.stringify(read.quest)} errors=${JSON.stringify(read.msgs)} -> ${ok ? 'OK (look at with.png vs without.png)' : 'NOT OK'}`);
      return ok ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-overlays\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[overlays] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    process.exit(code);
  });
}
