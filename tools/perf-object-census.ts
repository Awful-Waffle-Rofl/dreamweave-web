/**
 * perf-object-census - which ON-SCREEN server objects still draw themselves in a perf scenario, and why the object batch / cut-out batch refuse their parts.
 *
 *   npx tsx tools/perf-object-census.ts --scenario <name> [--frames 3] [--label <text>] [--attended]
 *
 * One login (the perf account, under runLive), the scenario's own goto (`gotoScenarioTask`: realm, prep, teleport, population.spawn crowd spawn, pins, and the
 * scenario's `measure.settleMs` settle), then for `--frames` frames: the draw-call census of tools/perf-drawcall-probe.ts (the true GL draw count) and, read right
 * after the same frame, `acDebug.objectCensus()` (packages/renderer/src/dreamweave/perf/objectCensus.ts). Per server object root that is not suppressed off-screen and has
 * a visible mesh in the frustum: guid, wcid, name, setup id, crowd member (the scenario's ledger) or natural, its meshes, and how many are drawn by the object batch, by
 * the cut-out batch (clip / plain classes) or unbatched, with the registry's refusal reason (eligibility.ts verdicts, via ObjectBatchRegistry.reasonOf). Totals are grouped
 * by setup and by refusal reason, sorted by unbatched draws. "d" counts one GL draw per unbatched mesh (one per geometry group for a material array): an estimate of the
 * colour-pass draws, to be read next to the true GL count (which also holds the world, batches, sky and the passes of the Enhanced pipeline).
 * The spawned crowd is removed at the end (cleanupCrowdIfAny, as perf-ablate does), also after a failed run; PERF_CROWD_KEEP=1 leaves it.
 * `--attended` is for the OWNER at the machine: the preflight's Windows-idle minimum becomes 0, every other check still runs. Local stack only (a scenario with a spawn refuses a remote target).
 * Writes verification/perf/object-census-<scenario>-<utc>.json. Exits: 0 ok, 1 too few frames, 2 usage / refused / preflight, 3 the teleport never landed.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadScenario, gotoScenarioTask, needsLocalOnly, REPO_ROOT, type PerfScenario } from './lib/perf-scenario.ts';
import { CrowdSpawnError, CrowdTargetError, assertLocalCrowdTarget, cleanupCrowdIfAny, snapshotCrowdTask } from './lib/crowd-spawn.ts';
import { idleOverrideProblem, runLive } from './lib/perf-preflight.ts';
import { perfLoginUrl } from './lib/perf-login-url.ts';
import { resetLiveOpts } from './perf-world-reset.ts';
import { censusSums, installCensusJs, takeCensusJs, type CensusFrame } from './perf-drawcall-probe.ts';
import { buildReport, formatReport, type CensusFrameRead, type ObjectCensus } from './lib/object-census-report.ts';

const argv = process.argv.slice(2);
const arg = (k: string): string | undefined => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };

/** One page read: how many frames the draw census holds now, and the object census right after the last of them. Both in one evaluate, so no frame runs between them. */
const READ_JS = `(() => {
  const C = window.__drawCensus; const d = window.acDebug;
  if (!C) throw new Error('the draw census is not installed');
  if (!d || typeof d.objectCensus !== 'function') throw new Error('window.acDebug.objectCensus is missing (this build predates it, or the page lacks debug=1)');
  return { frames: C.frames.length, sample: d.objectCensus() };
})()`;

async function run(s: PerfScenario, frames: number, label: string | undefined): Promise<number> {
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  // The scenario's pins that are page params, as perf-ablate loads them (the rest are applied live by the goto).
  const url = await perfLoginUrl('perf-object-census', process.env, [['degmul', String(s.pins.degmul)], ['renderAdapt', String(s.pins.renderAdapt)]]);
  if (needsLocalOnly(s)) assertLocalCrowdTarget(url);
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'perf-object-census', needsStaff: true, viewport: { width: 1568, height: 775 }, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
  try {
    const { arrived, report, realmError } = await gotoScenarioTask(pp, s);
    if (!arrived || !report) { console.error(`[perf-object-census] ${s.name}: ${realmError ?? 'the teleport never reached its target'}`); return 3; }
    if (!report.held) console.error(`[perf-object-census] ${s.name}: warning: a pin did not hold (the census is of a scene that differs from the scenario's)`);
    const snap = await snapshotCrowdTask(pp, s);
    const crowd = new Set((snap?.members ?? []).map((m) => m.guid >>> 0));
    await page.evaluate(installCensusJs());
    const reads: Array<{ n: number; sample: ObjectCensus }> = [];
    let lastN = -1;
    // The first two frames after installing are warm-up and dropped; then one read per new frame.
    for (let i = 0; i < 600 && reads.length < frames; i++) {
      const r = (await page.evaluate(READ_JS)) as { frames: number; sample: ObjectCensus };
      if (r.frames > 2 && r.frames !== lastN) { reads.push({ n: r.frames, sample: r.sample }); lastN = r.frames; }
      await page.waitForTimeout(120);
    }
    const all = (await page.evaluate(takeCensusJs())) as CensusFrame[] | null;
    if (!all || reads.length < frames) { console.error(`[perf-object-census] only ${reads.length} of ${frames} frame read(s) taken`); return 1; }
    // The object census was read after frame n (1-based count n), so it pairs with the GL count of frame index n - 1.
    const paired: CensusFrameRead[] = reads.map((r) => ({ gl: all[r.n - 1] ? censusSums(all[r.n - 1]).gl : null, sample: r.sample }));
    const rep = buildReport(s.name, paired, crowd);
    for (const l of formatReport(rep)) console.log(l);
    const dir = resolve(REPO_ROOT, 'verification/perf');
    mkdirSync(dir, { recursive: true });
    const file = resolve(dir, `object-census-${s.name}${label ? '-' + label : ''}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(file, JSON.stringify({ tool: 'tools/perf-object-census.ts', at: new Date().toISOString(), label: label ?? null, ...rep }, null, 1) + '\n');
    console.log('wrote', file);
    return 0;
  } catch (e) {
    if (e instanceof CrowdSpawnError) { console.error(`[perf-object-census] ${s.name}: the spawn step failed: ${e.message}`); return 2; }
    throw e;
  } finally {
    // The spawned crowd goes before the page does (the cleanup deletes through it); it logs its own problems and never throws.
    await cleanupCrowdIfAny(pp, s, (m) => console.error(`[perf-object-census] ${m}`));
    await browser.close().catch(() => undefined);
  }
}

async function main(): Promise<number> {
  const attended = argv.includes('--attended');
  if (!attended) { const idleBad = idleOverrideProblem(); if (idleBad) { console.error(`perf-object-census: ${idleBad}`); return 2; } }
  const name = arg('--scenario');
  const frames = Number(arg('--frames') ?? 3);
  if (!name || !Number.isInteger(frames) || frames < 1 || frames > 30) { console.error('usage: perf-object-census --scenario <name> [--frames 1..30] [--label <text>] [--attended]'); return 2; }
  const s = loadScenario(name); // a bad name fails before the preflight and the lock
  try { return await runLive(() => run(s, frames, arg('--label')), { ...resetLiveOpts(), ...(attended ? { idleMinSecs: 0 } : {}) }); }
  catch (e) { if (e instanceof CrowdTargetError) { console.error(`perf-object-census: refused: ${e.message}`); return 2; } throw e; }
}

if (process.argv[1] && /perf-object-census\.ts$/.test(process.argv[1])) {
  main().then(async (c) => { const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts'); await exitAfterClosingOwnPages(c); }, (e) => { console.error(e); process.exit(2); });
}
