/**
 * perf-world-reset - put the live world around a scenario's point back to a settled, probe-free state before a measurement
 * (plan docs/superpowers/specs/2026-12-03-perf-lab-plan.md section 4, PR5; spawn build-up inflated a ratchet run's draws by 60%).
 *
 *   npx tsx tools/perf-world-reset.ts --scenario <name> [--radius m] [--timeout-s 120]
 *   npx tsx tools/perf-world-reset.ts --crowd <name>                       remove what the scenario's population.spawn created (the ledger's guids)
 *   npx tsx tools/perf-world-reset.ts --crowd <name> --sweep               ... and every other crowd-wcid dynamic object near the spot
 *
 * LIVE: logs in as the perf account, teleports to the scenario (the same arrival wait as `perf-scenario goto`, without the settle
 * wait), removes the probe spawns (the cleanup-probe-spawns wcid list) within the radius, then reads the population fingerprint
 * (tools/lib/population.ts) every 3 s until two consecutive reads are equal. Prints the settled fingerprint as JSON.
 * Exit 0 settled (and, when the scenario has population.expect, matching it); 2 usage or error; 3 the teleport never arrived, the population
 * never settled, or it settled outside the scenario's expectation (the diff is printed); 10 preflight skip (reasons printed; the perf-lab
 * convention, see lib/perf-preflight.ts). The body runs under runLive(): lock first, then preflight, then the reset.
 *
 * `--crowd <name>`: a scenario with `population.spawn` (tools/lib/crowd-spawn.ts) creates server objects (NPCs) on the LOCAL server and a perf run removes
 * them at its end. When a run died first, or by hand: this logs in, teleports to the scenario WITHOUT spawning, and deletes what the LEDGER
 * (~/perf-lab/crowd/<name>.json, one guid per confirmed spawn) lists and the client still holds with the same wcid. An object nobody's ledger lists survives.
 * `--sweep` is the wide net: every dynamic object of the scenario's spawn wcids within the crowd radius of the scenario position (never world content, never
 * another wcid), ledger or not, so it also removes an object somebody else placed. Local server only: a target (the URL, or the bridge the page really holds) that is not loopback exits 2 with nothing
 * sent (no override). Exit 0 nothing is left, 3 some are still listed (the lifespan expires them) or the teleport never arrived. `--scenario` on a scenario that spawns gates the world BEFORE the
 * crowd (the expectation minus the spawned counts).
 */
import { loadScenario } from './lib/perf-scenario.ts';
import { idleOverrideProblem, runLive, type LockOpts, type PreflightOpts } from './lib/perf-preflight.ts';
import { preflightPorts } from './perf-ablate.ts';
import { settleAndGate } from './lib/population.ts';
import { PROBE_SPAWN_WCIDS } from './lib/probe-spawns.ts';
import { CrowdTargetError, assertLocalCrowdTarget, cleanupCrowdTask, expectWithoutSpawn, hasCrowd, sweepCrowdTask } from './lib/crowd-spawn.ts';
import { perfLoginUrl } from './lib/perf-login-url.ts';

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };

async function reset(): Promise<number> {
  const name = arg('--scenario');
  if (!name) { console.error('usage: perf-world-reset --scenario <name> [--radius m] [--timeout-s n]'); return 2; }
  const s = loadScenario(name);
  const radius = Number(arg('--radius') ?? s.population.expect?.radiusM ?? 60);
  const timeoutMs = Number(arg('--timeout-s') ?? 120) * 1000;
  if (!Number.isFinite(radius) || radius <= 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) { console.error('perf-world-reset: --radius and --timeout-s must be positive numbers'); return 2; }

  const { closeOwnPageWithBrowser, deleteSpawnsNear, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const { gotoScenarioTask } = await import('./lib/perf-scenario.ts');
  const url = await perfLoginUrl('perf-world-reset'); // diag=1 and debug=1, like perf-ablate's session (a production-shaped build installs window.__ac only with debug=1)
  if (hasCrowd(s) && refuseNonLocal(name, url)) return 2;
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'perf-world-reset', needsStaff: true, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  try {
    const perfPage = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    const { arrived } = await gotoScenarioTask(perfPage, s, { settle: false, spawn: false });
    if (!arrived) { console.error(`[perf-world-reset] ${name}: the teleport never reached its target`); return 3; }
    // Objects stream in as the view settles: repeat until a pass removes nothing.
    for (let pass = 1; pass <= 4; pass++) {
      const n = await deleteSpawnsNear(page, PROBE_SPAWN_WCIDS, radius);
      console.log(`[perf-world-reset] pass ${pass}: removed ${n} probe spawn(s)`);
      if (n === 0) break;
    }
    const r = await settleAndGate(perfPage, expectWithoutSpawn(s), { radiusM: radius, timeoutMs });
    console.log(JSON.stringify({ scenario: name, settled: r.settled, reads: r.reads, fingerprint: r.fingerprint }, null, 2));
    if (!r.settled) { console.error(`[perf-world-reset] ${name}: the population did not settle within ${timeoutMs / 1000} s`); return 3; }
    if (!r.ok) { console.error(`[perf-world-reset] ${name}: the settled population does not match the scenario's expectation:\n  ${r.reasons.join('\n  ')}`); return 3; }
    return 0;
  } catch (e) {
    if (e instanceof CrowdTargetError) { console.error(`[perf-world-reset] ${name}: refused: ${e.message}`); return 2; }
    throw e;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/** True (after printing why) when the crowd tooling must not run against this URL: not the local server (the page's own connection is checked again after the login). No override. */
function refuseNonLocal(name: string, url: string): boolean {
  try { assertLocalCrowdTarget(url); return false; } catch (e) {
    if (e instanceof CrowdTargetError) { console.error(`[perf-world-reset] ${name}: refused: ${e.message}`); return true; }
    throw e;
  }
}

/** `--crowd <name>`: remove what the scenario's population.spawn created: the ledger's guids (default) or, with `--sweep`, every crowd-wcid dynamic object near the spot (see the header). */
async function crowdReset(name: string, sweep: boolean): Promise<number> {
  const s = loadScenario(name);
  if (!s.population.spawn?.length) { console.error(`perf-world-reset: scenario ${name} has no population.spawn`); return 2; }
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const { gotoScenarioTask } = await import('./lib/perf-scenario.ts');
  const url = await perfLoginUrl('perf-world-reset'); // diag=1 and debug=1, like perf-ablate's session (a production-shaped build installs window.__ac only with debug=1)
  if (refuseNonLocal(name, url)) return 2;
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'perf-world-reset', needsStaff: true, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  try {
    const perfPage = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    const { arrived } = await gotoScenarioTask(perfPage, s, { settle: false, spawn: false });
    if (!arrived) { console.error(`[perf-world-reset] ${name}: the teleport never reached its target`); return 3; }
    const r = await (sweep ? sweepCrowdTask : cleanupCrowdTask)(perfPage, s, { log: (m) => console.log(`[perf-world-reset] ${m}`) });
    console.log(JSON.stringify({ scenario: name, ...r }, null, 2));
    if (r.remaining > 0) { console.error(`[perf-world-reset] ${name}: ${r.remaining} spawned object(s) are still listed (they expire after their lifespan)`); return 3; }
    return 0;
  } catch (e) {
    if (e instanceof CrowdTargetError) { console.error(`[perf-world-reset] ${name}: refused: ${e.message}`); return 2; }
    throw e;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/**
 * The preflight options for a reset: the busy-port list minus the ports this run itself needs, which are pre-started (perf-ablate's `preflightPorts`: the game
 * server's AC_BASE port and the attached Edge's, from `--attach [endpoint]` or AC_ATTACH). Without it the default list flags the attached Edge's debugging port
 * (9345) as busy and the preflight skips (exit 10, "port(s) already listening: 9345"): the morning crowd cleanup after the night of 2026-12-04, which runs while the
 * night's Edge is still up. Run WITHOUT an attach setting, the port stays on the list, so a stranger's Edge there still skips the run.
 */
export function resetLiveOpts(args: string[] = argv, env: NodeJS.ProcessEnv = process.env): PreflightOpts & LockOpts {
  return { ports: preflightPorts(args, env) };
}

async function main(): Promise<number> {
  const idleBad = idleOverrideProblem();
  if (idleBad) { console.error(`perf-world-reset: ${idleBad}`); return 2; }
  const crowd = arg('--crowd');
  if (crowd) {
    loadScenario(crowd); // a bad name fails before the preflight and the lock
    return runLive(() => crowdReset(crowd, argv.includes('--sweep')), resetLiveOpts());
  }
  const name = arg('--scenario');
  if (!name) { console.error('usage: perf-world-reset --scenario <name> [--radius m] [--timeout-s n] | --crowd <name> [--sweep]'); return 2; }
  loadScenario(name); // a bad name fails before the preflight and the lock
  return runLive(reset, resetLiveOpts());
}

// Only as the entry point: a test imports `resetLiveOpts` without running a reset.
if (process.argv[1] && /perf-world-reset\.ts$/.test(process.argv[1])) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
