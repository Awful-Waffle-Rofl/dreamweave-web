/**
 * acgl2-live-nametag-heights: the live read of the nametag height (C1b-3f-2). It boots a scenario (default: Eastham square), turns on `acDebug.nametagsProbe` (UB's default
 * Nametags settings, no plugin window), waits for the 4 Hz chooser and reads back `acDebug.nametagHeights()`: every drawn tagged object's height as the tag rule took it (the
 * taller of its physics height and its drawn height, the drawn part kept from the object's FIRST sight, so it carries whatever pose the object was in then), and the own
 * character's drawn height measured now. Two runs of two builds therefore differ by pose and timing; a parity check needs both numbers in ONE page at ONE moment, which
 * `acDebug.nametagHeightTwin()` gives in a probe build that still holds the old Box3 path (a throwaway build, never committed). When the page has it, its rows are read too and
 * compared (`--eps`, default 1e-3 m).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-nametag-heights.ts --label nt-heights --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/nametag-heights.json`. Prints `NTHEIGHTS_READ=ok|fail <n objects>` and, with a twin hook, `NTHEIGHTS_TWIN=ok|fail`. Exit 0 ok, 4 a read with no tagged
 * object (or a twin mismatch), 3 when the page did not load. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';

interface Row { guid: number; name: string; base: string; height: number }
interface TwinRow { guid: number; name: string; base: string; old: number; now: number; held: number }
interface Read { scenario: string; on: boolean; sources: Row[]; self: number; twin?: { rows: TwinRow[]; self: { old: number; now: number } } }

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square-classic'), label = flag('label', 'acgl2-nametag-heights');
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
      if (!went.arrived) { log(`[nt-heights] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.nametagHeights === 'function' && typeof window.acDebug.nametagsProbe === 'function')`);
      if (!has) { log('[nt-heights] the page has no nametagHeights hook (a player build, or a build without the probe)'); return 3; }
      for (let i = 0; i < 40; i++) {
        const ok = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info && window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
        if (ok) break;
        await page.waitForTimeout(1000);
      }
      await page.evaluate(`window.acDebug.nametagsProbe(true)`);
      // Wait for the chooser to see the objects and for the count to stop growing (streamed NPCs), then read.
      let last = -1, steady = 0;
      for (let i = 0; i < 40 && steady < 4; i++) {
        await page.waitForTimeout(1000);
        const n = await page.evaluate(`window.acDebug.nametagHeights().sources.length`) as number;
        steady = n > 0 && n === last ? steady + 1 : 0;
        last = n;
      }
      await page.waitForTimeout(2000);
      const read = await page.evaluate(`window.acDebug.nametagHeights()`) as Omit<Read, 'scenario'>;
      const twin = await page.evaluate(`typeof window.acDebug.nametagHeightTwin === 'function' ? window.acDebug.nametagHeightTwin() : null`) as Read['twin'] | null;
      await page.evaluate(`window.acDebug.nametagsProbe(false)`);
      const out: Read = { scenario: scenarioName, ...read, ...(twin ? { twin } : {}) };
      writeFileSync(join(dir, 'nametag-heights.json'), JSON.stringify(out, null, 2) + '\n');
      const byBase: Record<string, number> = {};
      for (const r of out.sources) byBase[r.base] = (byBase[r.base] ?? 0) + 1;
      const ok = out.on && out.sources.length > 0 && Number.isFinite(out.self) && out.self > 0;
      log(`[nt-heights] on=${out.on} objects=${out.sources.length} byBase=${JSON.stringify(byBase)} self=${out.self}`);
      console.log(`NTHEIGHTS_READ=${ok ? 'ok' : 'fail'} objects=${out.sources.length}`);
      if (!twin) return ok ? 0 : 4;
      const eps = Number(flag('eps', '0.001'));
      const rows = [...twin.rows.map((r) => ({ ...r, name: `${r.name} [${r.base}]` })), { guid: 0, name: 'self (own character)', base: 'Self', old: twin.self.old, now: twin.self.now, held: 0 }];
      let diff = 0;
      for (const r of rows) {
        const d = r.now - r.old, bad = Math.abs(d) > eps;
        if (bad) diff++;
        console.log(`  ${r.name}: old Box3 ${r.old.toFixed(4)} figure ${r.now.toFixed(4)} diff ${d.toFixed(4)} held-children ${r.held}${bad ? '  <-- DIFFERS' : ''}`);
      }
      const unexplained = rows.filter((r) => Math.abs(r.now - r.old) > eps && r.held === 0).length;
      console.log(`NTHEIGHTS_TWIN=${unexplained === 0 ? 'ok' : 'fail'} rows=${rows.length} differing=${diff} differing-without-held-children=${unexplained}`);
      return ok && unexplained === 0 ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-nametag-heights\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[nt-heights] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    process.exit(code);
  });
}
