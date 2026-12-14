/**
 * acgl2-live-nametag-heights: the live A/B read of the nametag height (C1b-3f-2). It boots a scenario (default: Eastham square), turns on `acDebug.nametagsProbe` (UB's default
 * Nametags settings, no plugin window), waits for the 4 Hz chooser and reads back `acDebug.nametagHeights()`: every drawn tagged object's height as the tag rule took it (the
 * taller of its physics height and its drawn height), and the own character's drawn height. Run once on the parent build and once on the candidate, then compare the two
 * files with `--compare <parent.json> <candidate.json>` (objects matched by guid, within `--eps`, default 1e-3 m).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-nametag-heights.ts --label nt-heights --runs-dir runs-acgl2
 *   npx tsx tools/acgl2-live-nametag-heights.ts --compare runs-acgl2/parent/nametag-heights.json runs-acgl2/cand/nametag-heights.json
 *
 * Output: `<runs-dir>/<label>/nametag-heights.json`. Prints `NTHEIGHTS_READ=ok|fail <n objects>`; the compare prints `NTHEIGHTS_COMPARE=ok|fail`. Exit 0 ok, 4 a read with no
 * tagged object (or a mismatch in compare), 3 when the page did not load. Never reads `location.search`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';

interface Row { guid: number; name: string; base: string; height: number }
interface Read { scenario: string; on: boolean; sources: Row[]; self: number }

export function compareReads(parent: Read, cand: Read, eps: number): { ok: boolean; matched: number; lines: string[] } {
  const byGuid = new Map(cand.sources.map((r) => [r.guid, r]));
  const lines: string[] = [];
  let matched = 0, bad = 0;
  for (const p of parent.sources) {
    const c = byGuid.get(p.guid);
    if (!c) { lines.push(`  ${p.guid} ${p.name} [${p.base}]: parent ${p.height.toFixed(4)}, candidate not drawn in the read`); continue; }
    matched++;
    const d = c.height - p.height;
    if (Math.abs(d) > eps) bad++;
    lines.push(`  ${p.guid} ${p.name} [${p.base}]: parent ${p.height.toFixed(4)} candidate ${c.height.toFixed(4)} diff ${d.toFixed(4)}${Math.abs(d) > eps ? '  <-- DIFFERS' : ''}`);
  }
  const selfBad = Math.abs(cand.self - parent.self) > eps;
  lines.push(`  self (own character): parent ${parent.self.toFixed(4)} candidate ${cand.self.toFixed(4)}${selfBad ? '  <-- DIFFERS' : ''}`);
  return { ok: matched > 0 && bad === 0 && !selfBad, matched, lines };
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const ci = argv.indexOf('--compare');
  if (ci >= 0) {
    const a = JSON.parse(readFileSync(resolve(argv[ci + 1]!), 'utf8')) as Read, b = JSON.parse(readFileSync(resolve(argv[ci + 2]!), 'utf8')) as Read;
    const r = compareReads(a, b, Number(flag('eps', '0.001')));
    for (const l of r.lines) console.log(l);
    console.log(`NTHEIGHTS_COMPARE=${r.ok ? 'ok' : 'fail'} matched=${r.matched} parent=${a.sources.length} candidate=${b.sources.length}`);
    return r.ok ? 0 : 4;
  }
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
      await page.evaluate(`window.acDebug.nametagsProbe(false)`);
      const out: Read = { scenario: scenarioName, ...read };
      writeFileSync(join(dir, 'nametag-heights.json'), JSON.stringify(out, null, 2) + '\n');
      const byBase: Record<string, number> = {};
      for (const r of out.sources) byBase[r.base] = (byBase[r.base] ?? 0) + 1;
      const ok = out.on && out.sources.length > 0 && Number.isFinite(out.self) && out.self > 0;
      log(`[nt-heights] on=${out.on} objects=${out.sources.length} byBase=${JSON.stringify(byBase)} self=${out.self}`);
      console.log(`NTHEIGHTS_READ=${ok ? 'ok' : 'fail'} objects=${out.sources.length}`);
      return ok ? 0 : 4;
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
