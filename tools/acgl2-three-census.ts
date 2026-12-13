/**
 * The three.js residue census: what three.js still draws, draw by draw, while acgl2 is on (and, as the reference, with acgl2 off).
 * Page task and classification: tools/lib/acgl2-three-census-lib.ts. Needs a debug build (acgl2 is installed only there), so run it
 * through the live wrapper, which serves this worktree with Vite:
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-three-census.ts --scenario inn-a9b4 --label census-inn [--runs-dir runs-acgl2] [--arms acgl2,three] [--frames 2] [--warm 30] [--expect-zero] [--nav-waypoint] [--advance 16]
 *
 * --arms accepts only three, acgl2 and acgl2-threeoff (the last sets knobs.threeOff itself and the verdict fails "threeOff not on" if the page reports it off); any other A/B arm name exits 2 before a session
 * opens, because this tool applies no other arm field (use --param for those knobs).
 *
 * M6: every three render in a frame counts (hook-time renders, shadow pass, sky pre-pass, post quads, main pass); only the four tagged overlays
 * are exempt. The acgl2 arm prints the per-source residue and the hooks' own counters. --expect-zero fails closed (exit 1): no acgl2-on arm, fewer measured
 * frames than --frames, a self-test draw the page's wrapper did not see, a frame without a main pass entry, a hook that rendered what the census did not count, or any non-overlay
 * or any non-overlay draw. Under knobs.threeOff (three renders nothing, so no main pass exists) the main-pass rule is replaced by: the self-test draw seen, zero rows,
 * zero three render() calls, and acgl2's own stats.draws above 0 in every measured frame (a clear frame also records zero rows). --advance <ms> moves the frozen clock (and so dt) on by that much per frame instead of holding it still (default 0, frozen). A clean gate
 * means clean in the steady state that was sampled (this scene, this tier, these frames), not that no hook ever renders.
 * Crowd scenarios run through tools/crowd-spot-lock.sh like every crowd job. Output: <runs-dir>/<label>/census.json (every draw of every frame
 * of every arm, plus the per-render() passes and acgl2's stats) and the per-frame table on stdout.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { validateArms, armSpec } from './lib/acgl2-ab-lib.ts';
import { censusTaskJs, expectZeroVerdict, ignoredArmFields, formatCensus, hookVerdict, formatResidue, navWaypointTaskJs, parseTeleloc, residueOf, summarizeCensus, type ArmEvidence, type CensusFrameResult } from './lib/acgl2-three-census-lib.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

async function main(): Promise<number> {
  const scenarioName = arg('scenario', 'a9b4-census');
  const label = arg('label', `census-${scenarioName}`);
  const runsDir = resolve(arg('runs-dir', 'runs-acgl2'));
  const arms = arg('arms', 'acgl2,three').split(',').filter(Boolean);
  const frames = Number(arg('frames', '2')), warm = Number(arg('warm', '30'));
  const expectZero = process.argv.includes('--expect-zero');
  const navWaypoint = process.argv.includes('--nav-waypoint');
  const advance = Number(arg('advance', '0'));
  const evidence: ArmEvidence[] = [];
  validateArms(arms);
  for (const a of arms) {
    const ig = ignoredArmFields(armSpec(a) as unknown as Record<string, unknown>);
    if (ig.length > 0) { console.error(`[census] arm ${a} sets ${ig.join(', ')}, which this tool does not apply (it would measure the plain acgl2 frame under that name); use acgl2, three or acgl2-threeoff, with --param for the rest`); return 2; }
  }
  const log = (s: string): void => { console.error(s); };
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[census] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[census] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean; seen: number };
      if (!fin.found) { log('[census] game loop not found'); return 3; }
      const built = await prebuildAcgl2(page, log);
      if (built !== 'built') { log('[census] acgl2 not built'); return 3; }
      if (navWaypoint) {
        // Show the Nav waypoint: a one-step route 8 m from the scenario's own teleport spot (same cell: indoors it draws the column, outdoors the beam), then let the overlay place it.
        const at = parseTeleloc(String(scenario.teleport ?? ''));
        if (!at) { log('[census] --nav-waypoint: the scenario has no @teleloc line to place the waypoint from'); return 3; }
        const set = await page.evaluate(navWaypointTaskJs(at.cell, at.x + 8, at.y + 8, at.z)) as { ok: boolean; why?: string };
        if (!set.ok) { log(`[census] --nav-waypoint: ${set.why ?? 'the route did not take'}`); return 3; }
        await page.waitForTimeout(1500);
      }
      const dir = join(runsDir, label);
      mkdirSync(dir, { recursive: true });
      const results: Array<CensusFrameResult & { arm: string }> = [];
      for (const arm of arms) {
        const spec = armSpec(arm);
        const r = await page.evaluate(censusTaskJs(spec.on, arm, warm, frames, advance, spec.threeOff === true)) as CensusFrameResult;
        if (!r.ok) { log(`[census] ${arm}: ${r.why ?? 'failed'}`); return 3; }
        if (spec.on && r.enabledSeen !== true) { log(`[census] arm ${arm}: acgl2 was not enabled after the frames`); return 3; }
        results.push({ ...r, arm });
        const rows = r.rows ?? [];
        console.log(`\n## ${scenarioName} arm ${arm} (acgl2 ${r.enabledSeen}): ${rows.length} draws over ${frames} frames; world ${JSON.stringify(r.world)}; info ${JSON.stringify(r.info)}; acgl2 stats ${JSON.stringify(r.stats)}`);
        for (const p of r.passes ?? []) if (p.frame === 0) console.log(`  render() pass frame ${p.frame}: ${p.scene} draws (innermost) ${p.calls} triangles ${p.triangles}`);
        console.log(`\n${formatCensus(summarizeCensus(rows, 0))}`);
        const perFrame = Array.from({ length: frames }, (_, f) => residueOf(rows, f));
        console.log(`\n${scenarioName} arm ${arm}: ${formatResidue(perFrame[0])}`);
        (results[results.length - 1] as { residue?: unknown }).residue = perFrame;
        evidence.push({ arm, on: spec.on, frames: r.frames ?? 0, rows, passes: r.passes ?? [], hooks: r.hooks ?? null, probeSeen: r.probeSeen === true, threeOff: r.threeOff === true, acgl2Draws: r.acgl2Draws ?? [], wantThreeOff: spec.threeOff === true, acgl2Markers: r.acgl2Markers ?? [], navNodes: r.navNodes ?? [] });
        if (navWaypoint) console.log(`  --nav-waypoint ${arm}: visible nav nodes per frame ${JSON.stringify(r.navNodes ?? [])}; acgl2 marker stats per frame ${JSON.stringify(r.acgl2Markers ?? [])}`);
        console.log(`  knobs.threeOff: ${r.threeOff === true}; acgl2 stats.draws per frame: ${JSON.stringify(r.acgl2Draws ?? [])}; self-test draw seen: ${r.probeSeen === true} (${JSON.stringify(r.probeInfo ?? null)}); skybox cloudTime per measured frame: ${JSON.stringify(r.cloudTimes ?? [])}`);
        for (const n of hookVerdict({ passes: r.passes ?? [], hooks: r.hooks ?? null }).notes) console.log(`  hooks ${arm} ${n}`);
        await page.waitForTimeout(300);
      }
      writeFileSync(join(dir, 'census.json'), JSON.stringify({ scenario: scenarioName, preset: scenario.preset, at: new Date().toISOString(), frames, warm, results }) + '\n');
      log(`[census] wrote ${join(dir, 'census.json')}`);
      if (expectZero) {
        const v = expectZeroVerdict(evidence, frames, { expectNavWaypoint: navWaypoint });
        for (const n of v.notes) console.log(`  note: ${n}`);
        if (!v.ok) { for (const f of v.failures) log(`[census] --expect-zero FAIL: ${f}`); return 1; }
        log('[census] --expect-zero: clean in the sampled steady state');
      }
      return 0;
    } finally {
      try { if (session) await session.page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); } finally {
        try { await session?.close(); } finally { await deps.closeOwnPages(); }
      }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[census] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});
