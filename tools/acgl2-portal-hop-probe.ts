/**
 * acgl2-portal-hop-probe (C0w): drive the REAL client through a portal hop with acgl2 on and show the portal tunnel's acgl2 hold working:
 * the gate arms at the arrival, the tunnel releases, and the world is drawn by acgl2 on arrival.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-portal-hop-probe.ts [--from a9b4-census] [--to eastham-square] [--label acgl2-hop] [--runs-dir runs-acgl2]
 *
 * Sequence: open the `--from` scenario, switch acgl2 on, wait for it to be built, install a per-frame sampler in the page (tunnel state, covering,
 * the world-ready gate, acgl2's readiness), then hop to `--to` (the scenario goto is a real teleport: the arrival tunnel). The sampler's rows give the
 * moment the tunnel came up, the moment the gate armed, the moment acgl2 first reported ready, the moment the tunnel went away, and the longest
 * the tunnel was held after the gate armed. After the release one frame is captured (`<label>/arrived.png`).
 * Verdict (exit 0 = pass): the tunnel came up and went away, the gate armed, acgl2 was enabled and had drawn the world on arrival (draws > 0), and the
 * hold never ran past WORLD_READY_CAP_MS. Output: `<runs-dir>/<label>/acgl2-hop.json`.
 * Run it through tools/acgl2-live-twin.sh so a debug-build Vite is serving the page.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { captureTask } from './acgl2-live-probe.ts';
import { milestones, type HopRow as Row } from './lib/acgl2-hop-milestones.ts';
import { WORLD_READY_CAP_MS } from '../packages/renderer/src/dreamweave/acgl2/worldReady.ts';

/** Installs window.__hop: one row per animation frame while the sampler runs. */
const SAMPLER_JS = `(() => {
  const rows = []; const t0 = performance.now();
  window.__hop = { rows, stop: false, t0 };
  const ac = () => window.__ac;
  const tick = () => {
    const a = ac(); const gate = a && a.worldReadyGate; const ui = a && a.gameUI;
    let ready = null;
    try { const inst = a && a.acgl2 && a.acgl2.debugInstance && a.acgl2.debugInstance(); const r = inst && inst.readiness && inst.readiness(); ready = r ? { p: r.programsReady, d: r.uploadDebt, w: r.waitingBlocks } : null; } catch (e) { ready = null; }
    rows.push({ t: Math.round(performance.now() - t0), state: ui ? ui.portalSpaceState : null, cover: ui ? !!ui.portalSpaceCovering : null, hidden: ui ? !!ui.worldHiddenByPortalSpace : null, armed: gate ? !!gate.armed : null, ready });
    if (!window.__hop.stop) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return true;
})()`;

const READ_STATS_JS = `(() => { const h = window.__ac && window.__ac.acgl2; return h ? { enabled: !!h.enabled, frameMs: h.frameMs, stats: h.stats } : null; })()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const from = flag('from', 'a9b4-census'), to = flag('to', 'eastham-square'), label = flag('label', 'acgl2-hop');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '6000'));
  const deps = defaultDeps(log, { argv });
  const fromSc = deps.loadScenario(from), toSc = deps.loadScenario(to);
  for (const sc of [fromSc, toSc]) if (sc.population.spawn?.length || sc.population.fixed?.length || sc.realm !== undefined || sc.prep?.length) { log(`[acgl2-hop] ${sc.name}: refused (it spawns, sets a realm or sends prep commands)`); return 3; }
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(fromSc);
    const page = session.page;
    try {
      const went = await deps.goto(page, fromSc);
      if (!went.arrived) { log(`[acgl2-hop] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.setAcgl2 === 'function' && window.__ac && window.__ac.worldReadyGate)`);
      if (!has) { log('[acgl2-hop] the page has no acDebug.setAcgl2 / __ac.worldReadyGate (a player build, or a build before C0w)'); return 3; }
      await page.evaluate(`window.acDebug.setAcgl2(true)`);
      for (let i = 0; i < 40; i++) { if (await page.evaluate(`!!(window.acDebug.acgl2Info && window.acDebug.acgl2Info().built)`)) break; await page.waitForTimeout(1000); }
      await page.waitForTimeout(settleMs);
      const before = await page.evaluate(READ_STATS_JS);
      await page.evaluate(SAMPLER_JS);
      const hopStart = await page.evaluate(`performance.now() - window.__hop.t0`) as number;
      const w2 = await deps.goto(page, toSc);
      if (!w2.arrived) { log(`[acgl2-hop] hop: ${gotoFailureText(w2)}`); return 3; }
      // The tunnel may still be up when goto returns: wait for it to go (bounded), then let the world draw a while.
      for (let i = 0; i < 40; i++) { if (!(await page.evaluate(`!!(window.__ac.gameUI && window.__ac.gameUI.portalSpaceCovering)`))) break; await page.waitForTimeout(500); }
      await page.waitForTimeout(3000);
      const url = await page.evaluate(captureTask(4)) as string | null;
      if (typeof url === 'string' && url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, 'arrived.png'), Buffer.from(url.slice(22), 'base64'));
      await page.evaluate(`window.__hop.stop = true`);
      const rows = await page.evaluate(`window.__hop.rows`) as Row[];
      const after = await page.evaluate(READ_STATS_JS) as { enabled: boolean; frameMs: number; stats: Record<string, number> } | null;
      const m = milestones(rows);
      const failures: string[] = [];
      if (m.upAt === null) failures.push('the tunnel never came up during the hop');
      if (m.upAt !== null && m.downAt === null) failures.push('the tunnel never went away');
      if (m.armedAt === null) failures.push('the world-ready gate never armed');
      if (!after || !after.enabled) failures.push('acgl2 is not enabled after the hop');
      if (after && after.enabled && !(after.stats.draws > 0)) failures.push('acgl2 reports no draws after the arrival');
      // The gate must have been released by acgl2 reporting ready, not by its cap: a gate stuck to the cap on every hop (a debt that never reaches 0) fails here.
      if (m.armedAt !== null && m.readyAt === null) failures.push('acgl2 never reported ready after the gate armed (the gate released by its cap, or never)');
      if (m.armedAt !== null && m.readyAt !== null && m.readyAt >= m.armedAt + WORLD_READY_CAP_MS) failures.push(`acgl2 reported ready ${m.readyAt - m.armedAt} ms after the gate armed (cap ${WORLD_READY_CAP_MS} ms)`);
      const releasedBy = m.armedAt === null ? 'never armed' : m.readyAt !== null && m.readyAt < m.armedAt + WORLD_READY_CAP_MS ? 'ready' : 'cap';
      const out = { from, to, hopStartMs: hopStart, milestones: m, releasedBy, before, after, samples: rows.length, failures, rows: rows.filter((_, i) => i % 5 === 0 || rows[i]!.armed !== rows[Math.max(0, i - 1)]!.armed || rows[i]!.cover !== rows[Math.max(0, i - 1)]!.cover).slice(0, 400) };
      writeFileSync(join(dir, 'acgl2-hop.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[acgl2-hop] gate released by ${releasedBy}; milestones ${JSON.stringify(m)} after ${JSON.stringify(after)}`);
      log(failures.length === 0 ? '[acgl2-hop] PASS' : `[acgl2-hop] FAIL: ${failures.join('; ')}`);
      return failures.length === 0 ? 0 : 1;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-portal-hop-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[acgl2-hop] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
