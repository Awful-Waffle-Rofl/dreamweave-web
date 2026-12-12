/**
 * acgl2-live-probe: drive the REAL client (debug build) into a scenario, switch acgl2 on and off and write what the page says.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-probe.ts [--scenario a9b4-census] [--label acgl2-probe] [--runs-dir runs-acgl2] [--settle-ms 8000]
 *
 * Sequence: goto + settle on the scenario, then (1) OFF reading, (2) acgl2 ON: wait for the lazy module and the world feed
 * (polling `__ac.acgl2.info()`-style state through `acDebug.acgl2Info()` up to 30 s), reading, (3) OFF again, reading.
 * No screenshots (the PerfPage seam has only evaluate; the pixel twin writes the frames). Console errors, warnings and acgl2 log lines from the first reading on are recorded. Output: <runs-dir>/<label>/acgl2-probe.json. Console and page errors are hooked inside the page (the PerfPage seam has only evaluate).
 * It never fails on a pixel difference: it reports (exit 0), and exits 3 only when the page has no acgl2 contract.
 * Run it through tools/acgl2-live-twin.sh so a debug-build Vite is serving the page (the sim page is a player build).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';

interface Reading { enabled: boolean | null; info: unknown; stats: unknown }

const READ_JS = `(() => {
  const d = window.acDebug, ac = window.__ac;
  return { enabled: ac && ac.acgl2 ? !!ac.acgl2.enabled : null,
    info: d && typeof d.acgl2Info === 'function' ? d.acgl2Info() : null,
    stats: ac && ac.acgl2 && ac.acgl2.stats ? JSON.parse(JSON.stringify(ac.acgl2.stats)) : null };
})()`;

const CAPTURE_CONSOLE_JS = `(() => {
  const m = window.__acgl2ProbeMsgs = [];
  for (const k of ['error', 'warn']) { const o = console[k].bind(console); console[k] = (...a) => { try { m.push({ type: k, text: a.map(String).join(' ').slice(0, 600) }); } catch (e) {} o(...a); }; }
  const l = console.log.bind(console); console.log = (...a) => { try { const t = a.map(String).join(' '); if (/acgl2/i.test(t)) m.push({ type: 'log', text: t.slice(0, 600) }); } catch (e) {} l(...a); };
  window.addEventListener('error', (e) => m.push({ type: 'pageerror', text: String(e.message).slice(0, 600) }));
  window.addEventListener('unhandledrejection', (e) => m.push({ type: 'rejection', text: String(e.reason).slice(0, 600) }));
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'a9b4-census'), label = flag('label', 'acgl2-probe');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const out: Record<string, unknown> = { scenario: scenarioName };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[acgl2-probe] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      // The PerfPage seam has only evaluate, so the console is hooked inside the page and read back at the end.
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.setAcgl2 === 'function' && window.__ac)`);
      if (!has) { log('[acgl2-probe] the page has no acDebug.setAcgl2 (a player build, or a build before acgl2)'); return 3; }
      out.off1 = await page.evaluate(READ_JS) as Reading;
      await page.evaluate(`window.acDebug.setAcgl2(true)`);
      const polls: unknown[] = [];
      for (let i = 0; i < 30; i++) {
        await page.waitForTimeout(1000);
        const r = await page.evaluate(READ_JS) as Reading; polls.push(r);
        const st = r.stats as { draws?: number } | null;
        if (st && typeof st.draws === 'number' && st.draws > 0) break;
      }
      out.onPolls = polls; await page.waitForTimeout(20000);
      out.on = await page.evaluate(READ_JS) as Reading;
      await page.evaluate(`window.acDebug.setAcgl2(false)`); await page.waitForTimeout(2500);
      out.off2 = await page.evaluate(READ_JS) as Reading;
      const msgs = await page.evaluate(`window.__acgl2ProbeMsgs.slice(0, 40)`) as unknown[]; out.console = msgs;
      writeFileSync(join(dir, 'acgl2-probe.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[acgl2-probe] wrote ${join(dir, 'acgl2-probe.json')}`);
      log(`[acgl2-probe] off1 ${JSON.stringify(out.off1)}`);
      log(`[acgl2-probe] on ${JSON.stringify(out.on)}`);
      log(`[acgl2-probe] off2 ${JSON.stringify(out.off2)}`);
      log(`[acgl2-probe] console (${msgs.length}): ${JSON.stringify(msgs.slice(0, 20))}`);
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[acgl2-probe] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
