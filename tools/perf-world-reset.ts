/**
 * perf-world-reset - put the live world around a scenario's point back to a settled, probe-free state before a measurement
 * (plan docs/superpowers/specs/2026-12-03-perf-lab-plan.md section 4, PR5; spawn build-up inflated a ratchet run's draws by 60%).
 *
 *   npx tsx tools/perf-world-reset.ts --scenario <name> [--radius m] [--timeout-s 120]
 *
 * LIVE: logs in as the perf account, teleports to the scenario (the same arrival wait as `perf-scenario goto`, without the settle
 * wait), removes the probe spawns (the cleanup-probe-spawns wcid list) within the radius, then reads the population fingerprint
 * (tools/lib/population.ts) every 3 s until two consecutive reads are equal. Prints the settled fingerprint as JSON.
 * Exit 0 settled; 2 usage; 3 the teleport never arrived, or the population never settled within the wait.
 * The caller holds the live-stack lock (withLiveLock) and has passed preflight; this tool does neither.
 */
import { loadScenario } from './lib/perf-scenario.ts';
import { fingerprint, readPopulationTask, settlePopulation } from './lib/population.ts';

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };

async function main(): Promise<number> {
  const name = arg('--scenario');
  if (!name) { console.error('usage: perf-world-reset --scenario <name> [--radius m] [--timeout-s n]'); return 2; }
  const s = loadScenario(name);
  const radius = Number(arg('--radius') ?? s.population.expect?.radiusM ?? 60);
  const timeoutMs = Number(arg('--timeout-s') ?? 120) * 1000;
  if (!Number.isFinite(radius) || radius <= 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) { console.error('perf-world-reset: --radius and --timeout-s must be positive numbers'); return 2; }

  const { closeOwnPageWithBrowser, deleteSpawnsNear, enterWorld, gameUrl, sessionArgs } = await import('./lib/game-session.ts');
  const { PROBE_SPAWN_WCIDS } = await import('./cleanup-probe-spawns.ts');
  const { gotoScenarioTask } = await import('./lib/perf-scenario.ts');
  const url = gameUrl({ role: 'perf', cb: 'perf-world-reset' });
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'perf-world-reset', needsStaff: true, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  try {
    const perfPage = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    const { arrived } = await gotoScenarioTask(perfPage, s, { settle: false });
    if (!arrived) { console.error(`[perf-world-reset] ${name}: the teleport never reached its target`); return 3; }
    // Objects stream in as the view settles: repeat until a pass removes nothing.
    for (let pass = 1; pass <= 4; pass++) {
      const n = await deleteSpawnsNear(page, PROBE_SPAWN_WCIDS, radius);
      console.log(`[perf-world-reset] pass ${pass}: removed ${n} probe spawn(s)`);
      if (n === 0) break;
    }
    const r = await settlePopulation({
      read: async () => { const p = await readPopulationTask(perfPage); if (!p.center) throw new Error('no player position'); return fingerprint(p.objects, p.center, radius); },
      sleep: (ms) => page.waitForTimeout(ms),
      timeoutMs,
    });
    console.log(JSON.stringify({ scenario: name, settled: r.settled, reads: r.reads, fingerprint: r.fingerprint }, null, 2));
    if (!r.settled) { console.error(`[perf-world-reset] ${name}: the population did not settle within ${timeoutMs / 1000} s`); return 3; }
    return 0;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
