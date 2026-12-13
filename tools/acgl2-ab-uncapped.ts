/**
 * The vsync-free acgl2 A/B: three.js against acgl2 on the same scenario, with the acgl2 frame split into stages. Method and arms are
 * in tools/lib/acgl2-ab-lib.ts (pure, pinned by tests/verify-acgl2-ab-uncapped.ts). Needs a debug build (`?acgl2=1` installs acgl2 in any build, but the diagnostic knobs and debug hooks this tool reads exist only in the diagnostics build with its debug tools on: `main.ts` `acgl2DiagTools`),
 * so run it through the live wrapper, which serves this worktree with Vite:
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-ab-uncapped.ts --scenario eastham-square --label ab-eastham \
 *     [--runs-dir runs-acgl2] [--reps 24] [--chunk 100] [--warm 20] [--arms three,acgl2,sky,opaque,main,nop] [--profile three,nop] [--budget-min 40]
 *
 * `--reps` is rounded UP to a whole number of Williams squares (a multiple of the arm count, twice that for an odd count), because only
 * then does every arm sit in every position and follow every other arm equally often. `--budget-min` is the wall-clock ceiling, checked
 * between chunks (default reps x arms x 15 s); the run stops with exit 3 when it passes.
 *
 * As a sim job (give it --budget, the tool's own ceiling does not cover a hang inside one chunk): `sim submit --class batch --no-page --budget 40m --source worktree:<abs path> --repo dreamweave-web --pull runs-acgl2 -- bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-ab-uncapped.ts ...`
 * `--verdict`: after the table, print the pass/fail cell row of `acgl2` against `three` (paired per-rep delta, one-sided 95% upper bound, k of n; rule in
 * docs/performance-budgets.md, "acgl2 measurement grid and verdict rule"). Needs the `three` arm and `acgl2` (or a three-off stand-in: `acgl2-threeoff`, `acgl2-threeoff-shadow`, each judged against three) in `--arms`. By default only the CPU column decides;
 * `--verdict-gpu` (implies `--verdict`) makes the CPU+GPU-sync column count too (`--gpu-tolerance-ms`, default 0.2). Exit 4 when the verdict fails, or when the empty-batch pixel proof does (a chunk whose `emptyDiff` exceeds its `emptyCtl`: the hide is meant to change no pixel).
 * `--frames`: before the timed reps (frozen time, so the page is not yet spent), render ONE frozen game state with `knobs.threeOff` off and on and save both frames, a pixel diff and the counts to <runs-dir>/<label>/frames-*.png / frames.json
 * (the threeOff pixel proof: red = a pixel more than 8/255 apart, orange = any other difference).
 * Output: <runs-dir>/<label>/uncapped.json (every chunk, frame by frame) and the markdown table on stdout.
 *
 * `--time frozen|live|both` (default frozen): `live` leaves performance.now / Date.now running in the timed reps (and the profile), so the creatures animate as they do in play; `both` runs the
 * whole rep set twice, frozen then live (uncapped.json, uncapped-live.json). Time is pinned by default (the frame is repeatable), which freezes every pose: a knob that only helps an
 * unchanged pose then shows its best case. `--sample <arms>` (default none): after the timed reps,
 * `--sample-frames` (default 100) frames per arm in each of the two time modes read acgl2's per-frame upload bytes / runs and the dynamic band's posed / skipped / refiled
 * counts; <runs-dir>/<label>/samples.json holds the per-frame means (frozen time, then live time).
 *
 * After a `--time live` (or `both`) run the page is SPENT: the live clock leaves the game's frame clock ahead of the real one, so the page's own loop steps nothing until real
 * time catches up. Open a fresh page (a new job) for any other measurement.
 *
 * `--profile-lines <regex>` (default `(acgl2|world-geom)`): which served files get line-level self time; `--profile-line-rows <n>` (default 120) how many rows.
 * `--profile <arms>`: after the timing reps, a CDP CPU profile of `--profile-chunks` chunks (default 5) per named arm, written to
 * <runs-dir>/<label>/profile-<arm>.json as the top self and inclusive ms per frame by function. Profiling perturbs timing, so it never
 * shares a window with the timed reps.
 */
import type { Page } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { DEFAULT_ARMS, armSpec, armOrder, balancedReps, budgetForModes, budgetSpent, chunkTaskJs, timeModesOf, defaultBudgetMin, formatTable, pairedDelta, verdictRun, VERDICT_STAND_INS, emptyProofFailures, emptyProofNotJudged, formatVerdictTable, mean, parseToleranceMs, validateArms, type ChunkRecord } from './lib/acgl2-ab-lib.ts';
import { inclusiveMsPerFrame, selfMsPerFrame, type CpuProfile } from './lib/perf-profile-lib.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

function topRows(m: Map<string, number>, n: number): Array<{ fn: string; msPerFrame: number }> {
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([fn, ms]) => ({ fn, msPerFrame: Math.round(ms * 1000) / 1000 }));
}

async function main(): Promise<number> {
  const scenarioName = arg('scenario', 'a9b4-census');
  const label = arg('label', `ab-${scenarioName}`);
  const runsDir = resolve(arg('runs-dir', 'runs-acgl2'));
  const chunk = Number(arg('chunk', '100')), reps0 = Number(arg('reps', '24')), warm = Number(arg('warm', '20'));
  const arms = arg('arms', DEFAULT_ARMS.join(',')).split(',').filter(Boolean);
  const profileArms = arg('profile', '').split(',').filter(Boolean);
  const profileChunks = Number(arg('profile-chunks', '5'));
  const timeArg = arg('time', 'frozen');
  const timeModes = timeModesOf(timeArg);
  if (timeModes === null) { console.error('[ab] --time is frozen, live or both'); return 2; }
  const sampleArms = arg('sample', '').split(',').filter(Boolean);
  const sampleFrames = Number(arg('sample-frames', '100'));
  validateArms(arms);
  const verdictGpu = process.argv.includes('--verdict-gpu');
  const verdict = verdictGpu || process.argv.includes('--verdict');
  // The three-off arms stand in for `acgl2` in the verdict (their chunks are judged against three's, below), so a run of only those against three has a verdict too.
  const STAND_INS = VERDICT_STAND_INS;
  if (verdict && !(arms.includes('three') && (arms.includes('acgl2') || arms.some((a) => STAND_INS.includes(a))))) { console.error('[ab] --verdict needs the three arm and an acgl2 arm (acgl2, acgl2-threeoff or acgl2-threeoff-shadow) in --arms'); return 2; }
  let gpuToleranceMs = 0.2;
  try { gpuToleranceMs = parseToleranceMs(arg('gpu-tolerance-ms', '0.2')); } catch (e) { console.error(`[ab] ${(e as Error).message}`); return 2; }
  if (profileArms.length > 0) validateArms(profileArms);
  if (sampleArms.length > 0) validateArms(sampleArms);
  const reps = balancedReps(reps0, arms.length);
  // one rep set per time mode: the default ceiling (and an explicit --budget-min is per mode too) scales with the number of modes
  const budgetMin = budgetForModes(Number(arg('budget-min', String(defaultBudgetMin(reps, arms.length)))), timeModes.length);
  const log = (s: string): void => { console.error(s); };
  if (reps !== reps0) log(`[ab] --reps ${reps0} rounded up to ${reps} (a whole number of Williams squares for ${arms.length} arms)`);
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[ab] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[ab] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean; seen: number };
      if (!fin.found) { log('[ab] game loop not found'); return 3; }
      const built = await prebuildAcgl2(page, log);
      if (built !== 'built') { log('[ab] acgl2 not built'); return 3; }
      if (profileArms.length > 0 && !session.rawPage) { log('[ab] --profile needs the Edge session (no raw page on this lane)'); return 3; }
      const dir = join(runsDir, label);
      mkdirSync(dir, { recursive: true });
      if (process.argv.includes('--frames')) {
        const fr = await page.evaluate(chunkTaskJs('acgl2-threeoff', warm, 1, { liveTime: false, frames: true })) as { ok: boolean; why?: string; frames?: { knobOff: boolean | null; knobOn: boolean | null; threeCallsOff: number | null; threeCallsOn: number | null; w: number; h: number; pixels: number; nDiff: number; nBig: number; maxd: number; meanAbs: number; withThree: string; threeOff: string; diff: string } };
        if (!fr.ok || !fr.frames) { log(`[ab] --frames: ${fr.why ?? 'no frame proof came back'}`); return 3; }
        // The proof is only a proof if the knob was really off for the first capture and on for the second, and three drew in the first and nothing in the second.
        const f0 = fr.frames;
        if (f0.knobOff !== false || f0.knobOn !== true || !(typeof f0.threeCallsOff === 'number' && f0.threeCallsOff > 0) || f0.threeCallsOn !== 0) {
          log(`[ab] --frames: the knob or the three draw calls were not as the proof needs (knob off ${f0.knobOff}, on ${f0.knobOn}; three draw calls off ${f0.threeCallsOff}, on ${f0.threeCallsOn})`); return 3;
        }
        const { withThree, threeOff, diff, ...counts } = fr.frames;
        const png = (name: string, v: string): void => writeFileSync(join(dir, name), Buffer.from(v.replace(/^data:image\/png;base64,/, ''), 'base64'));
        png('frames-acgl2.png', withThree); png('frames-acgl2-threeoff.png', threeOff); png('frames-diff.png', diff);
        writeFileSync(join(dir, 'frames.json'), JSON.stringify({ scenario: scenarioName, frozen: true, ...counts }, null, 1) + '\n');
        log(`[ab] frames: ${JSON.stringify(counts)}`);
      }
      const started = Date.now();
      const overBudget = (): boolean => budgetSpent(Date.now() - started, budgetMin);
      let verdictExit = 0;
      const emptyProof: Array<{ rep: number; arm: string; emptyDiff: number | null | undefined; emptyCtl: number | null | undefined; pixels?: number | null; unsettled?: number | null }> = [];
      for (const live of timeModes) {
        const records: ChunkRecord[] = [];
        const extras: Array<{ rep: number; arm: string; acc: unknown; stats: unknown; info: unknown }> = [];
        for (let rep = 0; rep < reps; rep++) {
          for (const arm of armOrder(rep, arms)) {
            if (overBudget()) { log(`[ab] wall-clock budget of ${budgetMin} min spent at rep ${rep} ${arm}: stopping (no result written)`); return 3; }
            const r = await page.evaluate(chunkTaskJs(arm, warm, chunk, { liveTime: live })) as { ok: boolean; why?: string; cpu: number[]; total: number[]; enabledSeen: boolean | null; worldParticles: number | null; acc: unknown; stats: ({ draws?: number; glCalls?: number } & Record<string, unknown>) | null; info: unknown; split: { scans: number; scanned: number; memoHits: number } | null; particles: { emitters: number; particles: number; instances: number; records: number; culled: number; dropped: number; grown: number } | null };
            if (!r.ok) { log(`[ab] ${r.why ?? 'chunk failed'}`); return 3; }
            const hs = (r as { hash?: { same: string; same2: string; skipOn: string | null; skipOff: string | null; detach?: string | null; emptyOn?: string | null; emptyOff?: string | null; emptyDiff?: number | null; emptyCtl?: number | null; emptyPixels?: number | null; emptyUnsettled?: number | null; emptyShots?: number | null; diff?: unknown; horizon?: unknown; sky?: unknown; fxOn?: string | null; fxOff?: string | null; png?: Record<string, string> | null } }).hash;
            emptyProof.push({ rep, arm, emptyDiff: hs?.emptyDiff, emptyCtl: hs?.emptyCtl, pixels: hs?.emptyPixels, unsettled: hs?.emptyUnsettled });
            log(`[ab] pixel-hash rep ${rep} ${arm} same=${hs?.same} same2=${hs?.same2} skipOn=${hs?.skipOn} skipOff=${hs?.skipOff} detach=${hs?.detach} fxOn=${hs?.fxOn} fxOff=${hs?.fxOff} emptyOn=${hs?.emptyOn} emptyOff=${hs?.emptyOff} emptyDiff=${hs?.emptyDiff} emptyCtl=${hs?.emptyCtl} emptyUnsettled=${hs?.emptyUnsettled} emptyShots=${hs?.emptyShots} diff=${JSON.stringify(hs?.diff ?? null)} horizon=${JSON.stringify(hs?.horizon ?? null)} sky=${JSON.stringify(hs?.sky ?? null)}`);
            log(`[ab] overlap rep ${rep} ${arm} ${JSON.stringify((r.info as { overlap?: unknown } | null)?.overlap ?? null)}`);
            if (hs?.png && arm === 'acgl2') for (const [k, v] of Object.entries(hs.png)) { const d = join(runsDir, label); mkdirSync(d, { recursive: true }); writeFileSync(join(d, `diff-${k}-rep${rep}.png`), Buffer.from(v.replace(/^data:image\/png;base64,/, ''), 'base64')); }
            // An acgl2 arm that did not actually draw with acgl2 would silently measure three: refuse it.
            if (armSpec(arm).on && r.enabledSeen !== true) { log(`[ab] arm ${arm}: acgl2 was not enabled after the chunk (it switched itself off)`); return 3; }
            records.push({ rep, arm, cpu: r.cpu, total: r.total });
            extras.push({ rep, arm, acc: r.acc, stats: r.stats, info: r.info });
            log(`[ab] ${live ? 'live' : 'frozen'} rep ${rep} ${arm}: cpu ${mean(r.cpu).toFixed(2)} ms, total ${mean(r.total).toFixed(2)} ms${r.worldParticles === null ? '' : `, world emitters adopted ${r.worldParticles}`}${r.stats ? `, draws ${r.stats.draws} glCalls ${r.stats.glCalls}` : ''}${r.split ? `, split scans ${r.split.scans} read ${r.split.scanned} memo ${r.split.memoHits}` : ''}${r.particles ? `, particles ${r.particles.instances}/${r.particles.particles} inst, ${r.particles.records} rec, culled ${r.particles.culled}, dropped ${r.particles.dropped}, grown ${r.particles.grown}` : ''}`);
            await page.waitForTimeout(200);
          }
        }
        writeFileSync(join(dir, live ? 'uncapped-live.json' : 'uncapped.json'), JSON.stringify({ scenario: scenarioName, time: live ? 'live' : 'frozen', chunk, reps, warm, arms, at: new Date().toISOString(), chunks: records, extras }) + '\n');
        console.log(`${scenarioName} (${label}, ${live ? 'live time' : 'frozen time'}): ${reps} reps x ${chunk} frames, warm ${warm}\n\n${formatTable(records)}`);
        if (verdict) {
          const vr = verdictRun(records, arms, { gpu: verdictGpu, gpuToleranceMs });
          for (const row of vr.rows) console.log(`\n${formatVerdictTable([{ cell: `${scenarioName} (${scenario.preset}, ${live ? 'live' : 'frozen'})${row.arm === 'acgl2' ? '' : ` ${row.arm} vs three`}`, verdict: row.verdict }])}`);
          for (const m of vr.missing) log(`[ab] --verdict: ${m} or three left no chunk records: nothing to judge (hard failure)`);
          verdictExit = Math.max(verdictExit, vr.exitCode);
        }
        // Every other arm against three.js too (other - three, paired per rep): the number an arm that replaces three's work is judged by.
        for (const other of arms.filter((x) => x !== 'acgl2' && x !== 'three')) {
          if (!arms.includes('three')) continue;
          const d = pairedDelta(records, 'three', other, 'cpu'), t = pairedDelta(records, 'three', other, 'total');
          console.log(`${live ? 'live' : 'frozen'}: ${other} - three paired CPU ${d.mean >= 0 ? '+' : ''}${d.mean.toFixed(3)} ms (sd ${d.sd.toFixed(3)}, ${other} faster in ${d.bFaster}/${d.reps}); CPU+sync ${t.mean >= 0 ? '+' : ''}${t.mean.toFixed(3)} ms (sd ${t.sd.toFixed(3)}, ${other} faster in ${t.bFaster}/${t.reps})`);
        }
        for (const other of arms.filter((x) => x !== 'acgl2' && x !== 'three')) {
          if (arms.includes('acgl2')) {
            const d = pairedDelta(records, 'acgl2', other, 'cpu'), t = pairedDelta(records, 'acgl2', other, 'total');
            console.log(`${live ? 'live' : 'frozen'}: ${other} - acgl2 paired CPU ${d.mean >= 0 ? '+' : ''}${d.mean.toFixed(3)} ms (sd ${d.sd.toFixed(3)}, ${other} faster in ${d.bFaster}/${d.reps}); CPU+sync ${t.mean >= 0 ? '+' : ''}${t.mean.toFixed(3)} ms`);
          }
        }
      }
      if (sampleArms.length > 0) {
        const cols = ['partBytes', 'partRuns', 'partFullUploads', 'posed', 'skipped', 'refiles', 'parts', 'objects'];
        const rows: Array<Record<string, unknown>> = [];
        for (const arm of sampleArms) {
          for (const live of [false, true]) {
            const r = await page.evaluate(chunkTaskJs(arm, warm, sampleFrames, { liveTime: live, sample: true })) as { ok: boolean; why?: string; samples: number[][] };
            if (!r.ok) { log(`[ab] sample ${arm}: ${r.why ?? 'chunk failed'}`); return 3; }
            const row: Record<string, unknown> = { arm, time: live ? 'live' : 'frozen', frames: r.samples.length };
            cols.forEach((c, j) => { row[c] = Math.round(mean(r.samples.map((x) => x[j])) * 100) / 100; });
            rows.push(row);
            log(`[ab] sample ${JSON.stringify(row)}`);
          }
        }
        mkdirSync(join(runsDir, label), { recursive: true });
        writeFileSync(join(runsDir, label, 'samples.json'), JSON.stringify({ scenario: scenarioName, rows }, null, 1) + '\n');
      }
      for (const arm of profileArms) for (const live of timeModes) {
        const real = session.rawPage as Page;
        const cdp = await real.context().newCDPSession(real);
        try {
          await cdp.send('Profiler.enable');
          await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
          await cdp.send('Profiler.start');
          for (let i = 0; i < profileChunks; i++) {
            if (overBudget()) { log(`[ab] wall-clock budget of ${budgetMin} min spent while profiling ${arm}: stopping`); return 3; }
            const r = await page.evaluate(chunkTaskJs(arm, warm, chunk, { liveTime: live, timedOnly: true })) as { ok: boolean; why?: string; enabledSeen: boolean | null };
            if (!r.ok) { log(`[ab] profile ${arm}: ${r.why ?? 'chunk failed'}`); return 3; }
            if (armSpec(arm).on && r.enabledSeen !== true) { log(`[ab] profile ${arm}: acgl2 was not enabled after the chunk (it switched itself off)`); return 3; }
          }
          const { profile } = await cdp.send('Profiler.stop') as { profile: CpuProfile };
          const frames = profileChunks * (warm + chunk);
          writeFileSync(join(dir, `profile-${arm}${live ? '-live' : ''}.json`), JSON.stringify({ arm, time: live ? 'live' : 'frozen', frames, self: topRows(selfMsPerFrame(profile, frames), 120), inclusive: topRows(inclusiveMsPerFrame(profile, frames), 300) }, null, 1) + '\n');
          log(`[ab] profile ${arm}: ${frames} frames -> ${join(dir, `profile-${arm}${live ? '-live' : ''}.json`)}`);
          {
            // Line-level self time inside the acgl2 and world-geom packages: V8 positionTicks, one tick being the mean sample gap. Lines are of the SERVED (esbuild-transformed) file.
            const nodes = profile.nodes as Array<{ callFrame: { functionName: string; url?: string }; positionTicks?: Array<{ line: number; ticks: number }> }>;
            const usPerTick = profile.samples.length > 0 ? profile.timeDeltas.reduce((a, b) => a + b, 0) / profile.samples.length : 0;
            const byLine = new Map<string, number>();
            const linesRe = new RegExp(arg('profile-lines', '(acgl2|world-geom)'));
            for (const n of nodes) {
              const url = n.callFrame.url ?? '';
              if (!n.positionTicks || !linesRe.test(url)) continue;
              for (const t of n.positionTicks) {
                const k = `${(url.split('/').pop() ?? url).replace(/[?#].*$/, '')}:${t.line} ${n.callFrame.functionName}`;
                byLine.set(k, (byLine.get(k) ?? 0) + (t.ticks * usPerTick) / 1000 / frames);
              }
            }
            writeFileSync(join(dir, `profile-${arm}${live ? '-live' : ''}-lines.json`), JSON.stringify({ arm, frames, lines: topRows(byLine, Number(arg('profile-line-rows', '120'))) }, null, 1) + '\n');
          }
        } finally {
          await cdp.send('Profiler.disable').catch(() => undefined);
          await cdp.detach().catch(() => undefined);
        }
      }
      // The empty-batch hide must not change a pixel: emptyDiff above its own noise floor fails the run (exit 4, after the results are written).
      const proof = emptyProofFailures(emptyProof);
      if (proof.checked > 0 || proof.unsettled > 0) log(`[ab] empty-batch pixel proof: ${proof.checked} checked, ${proof.failures.length} with emptyDiff > emptyCtl, ${proof.unsettled} unsettled (not judged)`);
      if (proof.failures.length > 0) {
        for (const f of proof.failures) log(`[ab] PIXEL PROOF FAILED rep ${f.rep} ${f.arm}: emptyDiff ${f.emptyDiff} > emptyCtl ${f.emptyCtl}`);
        verdictExit = Math.max(verdictExit, 4);
      }
      if (emptyProofNotJudged(proof)) {
        log(`[ab] PIXEL PROOF NOT JUDGED: all ${proof.unsettled} chunks that ran it were unsettled, so the empty-batch hide has no verdict`);
        verdictExit = Math.max(verdictExit, 4);
      }
      return verdictExit;
    } finally {
      try { if (session) await session.page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); } finally {
        try { await session?.close(); } finally { await deps.closeOwnPages(); }
      }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[ab] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});
