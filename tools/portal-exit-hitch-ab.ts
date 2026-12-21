/**
 * portal-exit-hitch-ab (PR #853): a PAIRED A/B of the portal-space exit, both arms interleaved inside ONE session so steady background load hits both equally
 * (the repo's perf standard). Arm "retail" = an arrival keeps retail's 2-5 s CONTINUE padding (GameUI.portalFastExitOverride = false); arm "fast" = the
 * fast exit (override true). The same build, the same page, the same two scenarios: only the flag differs, flipped before each hop's goto.
 *
 *   sim submit --class exclusive --machine alt --no-page --budget 40m --source commit:<sha> --repo dreamweave-web --label portal-exit-ab \
 *     --pull runs-acgl2 -- bash tools/acgl2-live-twin.sh npx tsx tools/portal-exit-hitch-ab.ts [--from a9b4-census] [--to eastham-square] [--rounds 4] [--label portal-exit-ab]
 *
 * Sequence: open `--from`, wait for acgl2, install a per-frame sampler (portal state, one row per animation frame) and a long-task observer, then run
 * `--rounds` rounds of four hops (to, from, to, from), the arm order ABBA / BAAB alternating so each arm arrives at each scenario equally often. Per hop:
 * the time in TunnelContinue, TunnelFadeOut and WorldFadeIn, the total from the first CONTINUE row to the first Off row, and the WORST FRAME GAP and the
 * long tasks (>= 50 ms) inside the exit window (the first TunnelFadeOut row through the first Off row): the reviewer's concern is that leaving earlier
 * moves the arrival's object spawns into the fades. Output `<runs-dir>/<label>/portal-exit-ab.json`; a summary per arm and scenario goes to stderr.
 * Exit 0 = the run completed (a measurement, not a verdict). Run it through tools/acgl2-live-twin.sh (a debug-build Vite).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';

const SAMPLER_JS = `(() => {
  const rows = []; const longTasks = [];
  window.__pex = { rows, longTasks, stop: false };
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) longTasks.push({ start: Math.round(e.startTime), dur: Math.round(e.duration) }); }).observe({ entryTypes: ['longtask'] }); } catch (e) { /* no longtask support */ }
  const tick = () => {
    const ui = window.__ac && window.__ac.gameUI;
    rows.push({ t: Math.round(performance.now() * 10) / 10, state: ui ? ui.portalSpaceState : null });
    if (!window.__pex.stop) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return true;
})()`;

export interface Row { t: number; state: number | null }
export interface LongTask { start: number; dur: number }
export interface HopPhases {
  /** ms in TunnelContinue (state 4), TunnelFadeOut (5), WorldFadeIn (6), by the sampler's rows. */
  continueMs: number; fadeOutMs: number; fadeInMs: number;
  /** First CONTINUE row to the first Off row after it. */
  totalMs: number;
  /** Worst gap between consecutive rows landing in the exit window (first state-5 row .. first Off row), and the state of the row that ended it. */
  worstExitGapMs: number; worstExitGapState: number | null;
  /** The same for the CONTINUE window (rows in state 4). */
  worstContinueGapMs: number;
  /** Long tasks that started inside the exit window. */
  exitLongTasks: LongTask[];
  /** False when no complete 4 -> ... -> 0 sequence was seen after `fromT`. */
  complete: boolean;
}

/** Pure: one hop's phases from the sampler rows at or after `fromT` (the record at a tick holds the state AFTER that frame's work). */
export function hopPhases(rows: readonly Row[], longTasks: readonly LongTask[], fromT: number): HopPhases {
  const r = rows.filter((x) => x.t >= fromT);
  const empty: HopPhases = { continueMs: 0, fadeOutMs: 0, fadeInMs: 0, totalMs: 0, worstExitGapMs: 0, worstExitGapState: null, worstContinueGapMs: 0, exitLongTasks: [], complete: false };
  const i4 = r.findIndex((x) => x.state === 4);
  if (i4 < 0) return empty;
  const i0 = r.findIndex((x, i) => i > i4 && x.state === 0);
  if (i0 < 0) return empty;
  const i5 = r.findIndex((x, i) => i > i4 && x.state === 5);
  const span = { continueMs: 0, fadeOutMs: 0, fadeInMs: 0 };
  let worstExit = 0, worstExitState: number | null = null, worstCont = 0;
  for (let i = i4 + 1; i <= i0; i++) {
    const g = r[i]!.t - r[i - 1]!.t, prev = r[i - 1]!.state;
    if (prev === 4) span.continueMs += g; else if (prev === 5) span.fadeOutMs += g; else if (prev === 6) span.fadeInMs += g;
    if (i5 >= 0 && i >= i5) { if (g > worstExit) { worstExit = g; worstExitState = r[i]!.state; } } else if (g > worstCont) worstCont = g;
  }
  const exitStart = i5 >= 0 ? r[i5]!.t : r[i0]!.t, exitEnd = r[i0]!.t;
  const f = (n: number): number => Math.round(n * 10) / 10;
  return {
    continueMs: f(span.continueMs), fadeOutMs: f(span.fadeOutMs), fadeInMs: f(span.fadeInMs), totalMs: f(r[i0]!.t - r[i4]!.t),
    worstExitGapMs: f(worstExit), worstExitGapState: worstExitState, worstContinueGapMs: f(worstCont),
    exitLongTasks: longTasks.filter((l) => l.start >= exitStart && l.start <= exitEnd), complete: true,
  };
}

const median = (v: number[]): number => { const s = [...v].sort((a, b) => a - b); const m = s.length >> 1; return s.length === 0 ? 0 : s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const from = flag('from', 'a9b4-census'), to = flag('to', 'eastham-square'), label = flag('label', 'portal-exit-ab');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '6000')), rounds = Number(flag('rounds', '4'));
  const deps = defaultDeps(log, { argv });
  const fromSc = deps.loadScenario(from), toSc = deps.loadScenario(to);
  for (const sc of [fromSc, toSc]) if (sc.population.spawn?.length || sc.population.fixed?.length || sc.realm !== undefined || sc.prep?.length) { log(`[portal-exit-ab] ${sc.name}: refused (it spawns, sets a realm or sends prep commands)`); return 3; }
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(fromSc);
    const page = session.page;
    try {
      const went = await deps.goto(page, fromSc);
      if (!went.arrived) { log(`[portal-exit-ab] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      if (!(await page.evaluate(`!!(window.__ac && window.__ac.gameUI && 'portalFastExitOverride' in window.__ac.gameUI)`))) { log('[portal-exit-ab] the page has no __ac.gameUI.portalFastExitOverride (a player build, or a build before PR #853)'); return 3; }
      for (let i = 0; i < 40; i++) { if (await page.evaluate(`!!(window.acDebug && window.acDebug.acgl2Info && window.acDebug.acgl2Info().built)`)) break; await page.waitForTimeout(1000); }
      await page.waitForTimeout(settleMs);
      await page.evaluate(SAMPLER_JS);
      const hops: Array<{ hop: number; round: number; arm: 'retail' | 'fast'; to: string } & HopPhases> = [];
      let hop = 0;
      for (let r = 0; r < rounds; r++) {
        const arms: Array<'retail' | 'fast'> = r % 2 === 0 ? ['retail', 'retail', 'fast', 'fast'] : ['fast', 'fast', 'retail', 'retail'];
        for (let k = 0; k < 4; k++) {
          const arm = arms[k]!, target = k % 2 === 0 ? toSc : fromSc;
          hop++;
          await page.evaluate(`window.__ac.gameUI.portalFastExitOverride = ${arm === 'fast'}`);
          const hopFrom = await page.evaluate(`performance.now()`) as number;
          const w = await deps.goto(page, target); // a real teleport
          if (!w.arrived) { log(`[portal-exit-ab] hop ${hop}: ${gotoFailureText(w)}`); return 3; }
          // The retail arm's tunnel can still be up when goto returns: wait for state 0 (bounded), then let the world settle before the next hop.
          for (let i = 0; i < 60; i++) { if ((await page.evaluate(`window.__ac.gameUI.portalSpaceState`)) === 0) break; await page.waitForTimeout(500); }
          await page.waitForTimeout(3000);
          const rows = await page.evaluate(`window.__pex.rows`) as Row[];
          const longTasks = await page.evaluate(`window.__pex.longTasks`) as LongTask[];
          const p = hopPhases(rows, longTasks, hopFrom);
          hops.push({ hop, round: r + 1, arm, to: target.name, ...p });
          log(`[portal-exit-ab] hop ${hop} ${arm} -> ${target.name}: ${p.complete ? `continue ${p.continueMs} ms, fadeOut ${p.fadeOutMs}, fadeIn ${p.fadeInMs}, total ${p.totalMs}, worst exit gap ${p.worstExitGapMs} ms (state ${p.worstExitGapState}), ${p.exitLongTasks.length} long task(s) in the exit` : 'INCOMPLETE'}`);
        }
      }
      await page.evaluate(`window.__pex.stop = true; window.__ac.gameUI.portalFastExitOverride = null`);
      const summary: Record<string, { n: number; totalMedianMs: number; continueMedianMs: number; worstExitGapMaxMs: number; worstExitGapMedianMs: number; exitLongTasks: number }> = {};
      for (const arm of ['retail', 'fast'] as const) for (const dest of [fromSc.name, toSc.name]) {
        const h = hops.filter((x) => x.arm === arm && x.to === dest && x.complete);
        summary[`${arm} -> ${dest}`] = { n: h.length, totalMedianMs: median(h.map((x) => x.totalMs)), continueMedianMs: median(h.map((x) => x.continueMs)), worstExitGapMaxMs: Math.max(0, ...h.map((x) => x.worstExitGapMs)), worstExitGapMedianMs: median(h.map((x) => x.worstExitGapMs)), exitLongTasks: h.reduce((n, x) => n + x.exitLongTasks.length, 0) };
      }
      const incomplete = hops.filter((x) => !x.complete).length;
      writeFileSync(join(dir, 'portal-exit-ab.json'), JSON.stringify({ from, to, rounds, hops, summary, incomplete }, null, 2) + '\n');
      for (const [k, v] of Object.entries(summary)) log(`[portal-exit-ab] ${k}: ${JSON.stringify(v)}`);
      log(incomplete === 0 ? '[portal-exit-ab] DONE' : `[portal-exit-ab] DONE with ${incomplete} incomplete hop(s)`);
      return incomplete === 0 ? 0 : 1;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /portal-exit-hitch-ab\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[portal-exit-ab] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
