/**
 * The three-free acgl2 A/B: a PARENT build against a CANDIDATE build, both with acgl2 alone (`acgl2-threeoff`: three renders nothing), measured in ONE job on ONE machine.
 * The reference is a build, not three.js, so the verification survives three's removal. Statistics: tools/lib/acgl2-verify-lib.ts (the acgl2 verdict's pairedDelta and t bound,
 * a "not worse than parent within a tolerance" rule instead of "strictly faster"); drivers: tools/lib/acgl2-verify-run.ts; docs/acgl2-verify.md has the method and the limits.
 *
 *   sim submit --class batch --no-page --account simb01 --account simb02 --mem 5 --budget 60m --source worktree:<abs path> --repo dreamweave-web --pull runs-acgl2 \
 *     -- bash tools/acgl2-verify-ab.sh --parent "$(cat ab-parent.sha)" -- --mode perf --scenario eastham-square --label verify-eastham
 *
 * The wrapper (tools/acgl2-verify-ab.sh) serves the PARENT tree and this (candidate) tree with two Vite servers and sets AC_BASE_PARENT / AC_BASE_CANDIDATE; everything after its `--` is this tool's:
 *   --mode perf|pixels|both   (default perf; pixels is a GALLERY, not a verdict)
 *   --scenario <name>         the perf scene (default eastham-square); --scenarios a,b the pixel scenes (default: the perf scene)
 *   --reps 96 --chunk 100 --warm 20   perf: reps are paired chunks (rounded up to a whole number per round); every chunk is `chunk` frames after `warm` unmeasured ones
 *   --rounds 2                1, 2 (default) or an even number from 8 to 12; 4 and 6 are refused (they false-FAIL identical builds far above 5%, docs/acgl2-verify.md section 1). 2 swaps which page hosts which
 *                             build after the first half, so the page offset cancels IF it is the same in both logins. Use 8 or more when the printed round means differ from each other by more than the offset you
 *                             expect, or in any doubt (two rounds cannot separate the delta from the offset): each round is a fresh login with the builds swapped, and the bound widens with the between-round variance. 1 keeps the pages
 *   --tolerance-ms 0.3        per column; --tolerance-cpu-ms / --tolerance-total-ms / --tolerance-gpu-ms override one
 *   --time frozen|live        frozen (default): the clock, Math.random and camera held inside each chunk. live: the page clock runs (animation steps; the page is spent afterwards)
 *   --views 6 --sweep-deg 360 --hold-ms 2500   pixels: yaw views per scene, the sweep, the camera settle before each capture
 *   --pixel-threshold 16      pixels: a pixel differs when its largest channel delta (of 255) exceeds this; per view the share over it, their box and a gallery (index.html, parent/candidate/diff PNGs) are written
 *   --max-share F             pixels, same renderer on both sides: a trusted view with a larger share than F fails (exit 4, checked before untrusted views, which give 3). No default: the default share gate is OFF until the sky is pinned (C4 owns that), so without this flag the pixel step is report-only (gallery and shares). A cross-renderer pair is gallery only and ignores it
 *   --repeat-share 0.0005     pixels: the determinism control (two renders of one frozen state) may differ over the threshold in at most this share of the frame, or the view is untrusted
 *   --page-prep vivid-off,stage   pixels: named page preparations run in every page (PAGE_PREPS in lib/acgl2-verify-run.ts): `vivid-off` forces the W1 vividGrade key off, `stage` forces the post chain so the grade is a stage
 *   --time-of-day 0.9533      pixels: pin this time of day (0..1) instead of noon (0.5); --day-group <name|index> pins the sky's day group (default Sunny). A night look compares the Veil and clear nights; --absolute-day N pins the game day (the night number clear nights hash) in both builds; the calibrated share does not apply to a pinned look
 *   --probe-parent|--probe-candidate gradient|objects|veil|veilonly|veildump|skystate|skyemitters   pixels, a debugging aid: that build's page reports the named sky layer hidden (SKY_PROBES in lib/acgl2-verify-run.ts), for a with-and-without night view
 *   --pin-clock               pixels: pin the frozen clock and Date.now to constants instead of the page reading at the capture (the noise probe says whether that helps), and hide the sky particles on BOTH
 *                             builds (the acgl2 layers; on a three-driven page the physicsScriptPlayer sky emitters, SKY_PROBES.skyemitters) in every capture (they step in real time and roll Math.random at birth, so no pin reaches them): logged, written to verify-pixels.json (skyParticlesHidden) and the gallery notes;
 *                             a failed or one-sided hide makes the run untrusted (exit 3). --keep-three-sky-emitters leaves the three page's emitters showing (the old one-sided behaviour)
 *   --parent-driver three     the parent is the pinned pre-acgl2 three.js client (tools/acgl2-verify-ab.sh --parent-dir/--parent fdf0e334): a label only: it is timed and captured through the same plain page frame as any build, and the page must have no acgl2 (a page that has it is refused)
 *   --candidate-driver acgl2  (default acgl2 for both); drivers that differ make perf a MILESTONE REFERENCE table (candidate - reference with 95% intervals, never a verdict) and pixels a gallery
 *   --mode noise              where does an A/A pixel difference come from: per build, one login, captures at fixed gaps (--gap-s 5, --settle-s 30) plus in-task clock-shifted and reseeded renders
 *   --budget-min 50 --label L --runs-dir runs-acgl2
 *
 * Perf needs TWO accounts (`--account` twice on the sim job: AC_ACCOUNT and AC_ACCOUNT_2); pixels use the first only, one build after the other.
 * Exit: 0 pass, 4 the candidate is worse (a perf column's upper bound over its tolerance), 3 not judged (too few reps, the budget ran out), 2 usage. Pixel results never set the exit code, except a blind positive control (exit 3) and, with `--max-share`, a trusted view over it (4).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LIVE_VIEWPORT, ablateGameUrl, defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText, needsLocalOnly, type PerfScenario } from './lib/perf-scenario.ts';
import { armMean, foldExit, formatPerfVerdict, perfExitCode, DEFAULT_REPS, DEFAULT_TOLERANCE_MS, type Column } from './lib/acgl2-verify-lib.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { NOISE_PIN_CLOCK_MS, NOISE_PIN_DATE_MS, SKY_PARTICLES_HIDDEN_NOTE, runNoise, runPerf, runPixels, SKY_PROBES, type Build, type BuildPage, type Drivers, type WorldLook } from './lib/acgl2-verify-run.ts';
import { parseWorldLook, CALIBRATED_MAX_SHARE, CALIBRATION_RUNS, DEFAULT_SHARE_GATE, formatShareRange, pixelDecision, DEFAULT_PIXEL_THRESHOLD, calibrationMismatch, controlFloor, controlSeen, determinismFailure, driverReadiness, diffImage, diffThreshold, formatNoise, pixelFold, formatReferenceReport, parseDriver, pngOfRgba, referenceReport, galleryStem, writeGallery, type Driver, type GalleryView, type ThresholdDiff } from './lib/acgl2-reference-lib.ts';
import type { Host } from './lib/acgl2-verify-lib.ts';

export interface VerifyArgs {
  look: WorldLook | null;
  pagePrep: string[];
  probes: Partial<Record<Build, string>>;
  mode: 'perf' | 'pixels' | 'both' | 'noise'; parentDriver: Driver; candidateDriver: Driver; pixelThreshold: number; keepThreeSkyEmitters: boolean; maxShare: number | null; maxShareSource: 'explicit' | 'calibrated' | 'none'; maxShareNote: string | null; pinClock: boolean; repeatShare: number; gapS: number; settleS: number; scenario: string; scenarios: string[]; reps: number; chunk: number; warm: number; rounds: number; time: 'frozen' | 'live';
  toleranceMs: Partial<Record<Column, number>>; views: number; sweepDeg: number; holdMs: number; budgetMin: number; label: string; runsDir: string;
}

/** Parses this tool's argv (pure, so a test pins the defaults and the refusals). Throws a one-line message on bad input. */
export function parseVerifyArgs(argv: readonly string[], opts: { defaultShareGate?: boolean } = {}): VerifyArgs {
  const get = (name: string, dflt: string): string => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt; };
  const num = (name: string, dflt: number, min: number): number => { const v = Number(get(name, String(dflt))); if (!Number.isFinite(v) || v < min) throw new Error(`--${name} must be a number >= ${min}`); return v; };
  const mode = get('mode', 'perf');
  if (mode !== 'perf' && mode !== 'pixels' && mode !== 'both' && mode !== 'noise') throw new Error('--mode is perf, pixels, both or noise');
  const parentDriver = parseDriver(get('parent-driver', 'acgl2'), 'parent-driver'), candidateDriver = parseDriver(get('candidate-driver', 'acgl2'), 'candidate-driver');
  const maxShareRaw = get('max-share', '');
  const explicitShare = maxShareRaw === '' ? null : Number(maxShareRaw);
  if (explicitShare !== null && !(Number.isFinite(explicitShare) && explicitShare >= 0 && explicitShare <= 1)) throw new Error('--max-share is a fraction between 0 and 1');
  const time = get('time', 'frozen');
  if (time !== 'frozen' && time !== 'live') throw new Error('--time is frozen or live');
  const rounds = num('rounds', 2, 1);
  if (!Number.isInteger(rounds) || (rounds !== 1 && rounds !== 2 && (rounds % 2 !== 0 || rounds < 8 || rounds > 12))) throw new Error('--rounds is 1, 2, or an even number from 8 to 12: 4 and 6 rounds false-FAIL identical builds far above 5% (the false-FAIL table in docs/acgl2-verify.md, section 1)');
  const scenario = get('scenario', 'eastham-square');
  const tol = num('tolerance-ms', DEFAULT_TOLERANCE_MS, 0);
  const toleranceMs: Partial<Record<Column, number>> = { cpu: tol, total: tol, gpu: tol };
  for (const c of ['cpu', 'total', 'gpu'] as const) if (argv.includes(`--tolerance-${c}-ms`)) toleranceMs[c] = num(`tolerance-${c}-ms`, tol, 0);
  const label = get('label', `verify-${scenario}`);
  if (!/^[A-Za-z0-9._-]+$/.test(label)) throw new Error('--label may hold letters, digits, dot, underscore and hyphen only');
  const pixelThreshold = num('pixel-threshold', DEFAULT_PIXEL_THRESHOLD, 0), pinClock = argv.includes('--pin-clock'), keepThreeSkyEmitters = argv.includes('--keep-three-sky-emitters'), probeParent = get('probe-parent', ''), probeCandidate = get('probe-candidate', ''), look = parseWorldLook(get('time-of-day', ''), get('day-group', ''), get('absolute-day', '')), settleS = num('settle-s', 30, 0), pagePrep = get('page-prep', '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const p of [probeParent, probeCandidate]) if (p !== '' && !Object.hasOwn(SKY_PROBES, p)) throw new Error(`unknown sky probe ${p} (${Object.keys(SKY_PROBES).join(', ')})`);
  const scenarios = get('scenarios', scenario).split(',').map((s) => s.trim()).filter(Boolean);
  // Same renderer on both sides: the explicit share, else the calibrated one but ONLY inside the conditions it was measured under (CALIBRATION_SCOPE). Different renderers: no share gate, the gallery is for a
  // human at the milestone (an explicit --max-share is ignored). The frame size is part of the scope too and is checked after the captures.
  let maxShare: number | null = null, maxShareSource: VerifyArgs['maxShareSource'] = 'none', maxShareNote: string | null = null;
  if (parentDriver !== candidateDriver) maxShareNote = 'different renderers on the two sides: gallery only, no share gate';
  else if (explicitShare !== null) { maxShare = explicitShare; maxShareSource = 'explicit'; }
  else if (!(opts.defaultShareGate ?? DEFAULT_SHARE_GATE)) maxShareNote = 'the default share gate is off (the sky differs between logins of one tree): gallery and shares are report-only unless --max-share is given';
  else {
    const out = calibrationMismatch({ scenarios, pixelThreshold, settleS, pinClock, lookPinned: look !== null });
    if (out.length === 0) { maxShare = CALIBRATED_MAX_SHARE[parentDriver]; maxShareSource = 'calibrated'; }
    else maxShareNote = `the calibrated share does not apply (${out.join('; ')}): gallery only unless --max-share is given`;
  }
  return {
    mode, pagePrep, parentDriver, candidateDriver, pixelThreshold, maxShare, maxShareSource, maxShareNote, pinClock, keepThreeSkyEmitters, look, probes: { ...(probeParent ? { parent: probeParent } : {}), ...(probeCandidate ? { candidate: probeCandidate } : {}) }, repeatShare: num('repeat-share', 0.0005, 0), gapS: num('gap-s', 5, 0), settleS, scenario, scenarios, reps: num('reps', DEFAULT_REPS, 2), chunk: num('chunk', 100, 1), warm: num('warm', 20, 0), rounds, time,
    toleranceMs, views: num('views', 6, 1), sweepDeg: num('sweep-deg', 360, 0), holdMs: num('hold-ms', 2500, 0), budgetMin: num('budget-min', 50, 1), label, runsDir: resolve(get('runs-dir', 'runs-acgl2')),
  };
}

interface Account { name: string; password: string | undefined }

function accountsOf(env: NodeJS.ProcessEnv): Record<Host, Account | null> {
  const pick = (nameKey: string, secretKey: string): Account | null => (env[nameKey] ? { name: env[nameKey], password: env[secretKey] } : null);
  return { A: pick('AC_ACCOUNT', 'AC_PASSWORD'), B: pick('AC_ACCOUNT_2', 'AC_PASSWORD_2') };
}

async function main(): Promise<number> {
  let args: VerifyArgs;
  try { args = parseVerifyArgs(process.argv.slice(2)); } catch (e) { console.error(`[verify] ${redactAll((e as Error).message)}`); return 2; }
  const log = (s: string): void => { console.error(redactAll(s)); };
  if ((args.mode === 'pixels' || args.mode === 'both') && args.maxShareNote) log(`[verify] ${args.maxShareNote}`);
  const bases: Record<Build, string | undefined> = { parent: process.env.AC_BASE_PARENT, candidate: process.env.AC_BASE_CANDIDATE };
  if (!bases.parent || !bases.candidate) { log('[verify] AC_BASE_PARENT and AC_BASE_CANDIDATE are not set: run this through tools/acgl2-verify-ab.sh (it serves both builds)'); return 2; }
  const accounts = accountsOf(process.env);
  if (!accounts.A) { log('[verify] AC_ACCOUNT is not set (the sim job gives it)'); return 2; }
  if ((args.mode === 'perf' || args.mode === 'both') && !accounts.B) { log('[verify] perf needs two accounts: submit the sim job with --account twice (AC_ACCOUNT_2 is not set)'); return 2; }
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  let perfScenario: PerfScenario;
  const pixelScenarios: PerfScenario[] = [];
  try {
    perfScenario = deps.loadScenario(args.scenario);
    for (const n of args.scenarios) pixelScenarios.push(deps.loadScenario(n));
  } catch (e) { log(`[verify] ${(e as Error).message}`); return 2; }
  if ([perfScenario, ...pixelScenarios].some((s) => needsLocalOnly(s))) { log('[verify] a scenario that spawns a crowd or runs prep is refused: two logins would each need its own cleanup'); return 2; }
  const dir = join(args.runsDir, args.label);
  mkdirSync(dir, { recursive: true });
  const parentSha = process.env.ACGL2_VERIFY_PARENT_SHA ?? 'unknown', candidateSha = process.env.ACGL2_VERIFY_CANDIDATE_SHA ?? 'unknown';
  const startedAt = Date.now();
  const budgetMs = args.budgetMin * 60_000;

  /** One logged-in page of `build`, in `scenario`, as the pixel twin and the A/B prepare theirs: goto, settle, find the game loop, build acgl2. The URL carries the login: never logged. */
  const drivers: Drivers = { parent: args.parentDriver, candidate: args.candidateDriver };
  const openBuild = async (scenario: PerfScenario, build: Build, host: Host): Promise<BuildPage> => {
    const acct = accounts[host]!;
    const env: NodeJS.ProcessEnv = { ...process.env, AC_BASE: bases[build], AC_ACCOUNT: acct.name };
    if (acct.password !== undefined) env.AC_PASSWORD = acct.password; else delete env.AC_PASSWORD;
    delete env.AC_URL;
    const url = await ablateGameUrl(scenario.pins, env, process.argv.slice(2));
    const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
    const { browser, page } = await enterWorld({ url, role: 'perf', cb: `verify-${build}`, needsStaff: true, timing: true, viewport: LIVE_VIEWPORT, ...sessionArgs() });
    closeOwnPageWithBrowser(browser, page);
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    const bp: BuildPage = { ...pp, front: async () => { await page.bringToFront().catch(() => undefined); }, close: async () => { await page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); await browser.close().catch(() => undefined); } };
    try {
      const went = await deps.goto(pp, scenario);
      if (!went.arrived || !went.report || !went.report.held) throw new Error(`${build} (page ${host}): ${gotoFailureText(went)}${went.report && !went.report.held ? ` (pins not held: ${JSON.stringify(went.report.checks.filter((c) => !c.ok)).slice(0, 400)})` : ''}`);
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) throw new Error(`${build}: ${inst.why}`);
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) throw new Error(`${build}: game loop not found`);
      const built = await prebuildAcgl2(pp, log);
      // The page against its label: an acgl2 build must have built acgl2, a build labelled three must have none (a wrong label would time acgl2 as the reference).
      try { driverReadiness(drivers[build], built); } catch (e) { throw new Error(`${build}: ${(e as Error).message}`); }
    } catch (e) { await bp.close(); throw e; }
    log(`[verify] ${build} ready on page ${host} (${build === 'parent' ? parentSha : candidateSha})`);
    return bp;
  };

  const byNameOf = (scene: string): PerfScenario => { const f = pixelScenarios.find((x) => x.name === scene); if (!f) throw new Error(`scene ${scene} was not loaded`); return f; };
  return deps.runLive(async () => {
    let exit = 0;
    const note = (code: number, source: 'perf' | 'pixels' | 'pixel-gate'): void => { exit = foldExit(exit, code, source); };
    try {
      const cross = drivers.parent !== drivers.candidate;
      const refName = drivers.parent === 'three' ? 'three.js reference' : 'parent';
      if (args.mode === 'perf' || args.mode === 'both') {
        const res = await runPerf((host, build) => openBuild(perfScenario, build, host), { reps: args.reps, chunk: args.chunk, warm: args.warm, liveTime: args.time === 'live', rounds: args.rounds, budgetMs, toleranceMs: args.toleranceMs, drivers }, log);
        const report = referenceReport(res.records, undefined, args.rounds >= 2 ? res.rounds[0].reps : undefined);
        const code = cross ? (report.judged && !res.stopped ? 0 : 3) : perfExitCode(res.verdict);
        writeFileSync(join(dir, 'verify-perf.json'), JSON.stringify({ scenario: args.scenario, parent: parentSha, candidate: candidateSha, drivers, time: args.time, chunk: args.chunk, warm: args.warm, rounds: res.rounds, at: new Date().toISOString(), verdict: cross ? undefined : res.verdict, reference: cross ? report : undefined, stopped: res.stopped, chunks: res.records }) + '\n');
        console.log(`${args.scenario} (${args.label}, ${args.time} time): ${refName} ${parentSha} (${drivers.parent} frame) vs candidate ${candidateSha} (${drivers.candidate} frame), ${res.records.length / 2} paired reps x ${args.chunk} frames\n`);
        console.log(`reference CPU ${armMean(res.records, 'parent', 'cpu').toFixed(2)} ms, CPU+sync ${armMean(res.records, 'parent', 'total').toFixed(2)} ms; candidate CPU ${armMean(res.records, 'candidate', 'cpu').toFixed(2)} ms, CPU+sync ${armMean(res.records, 'candidate', 'total').toFixed(2)} ms\n`);
        console.log(cross ? formatReferenceReport(report, `${args.scenario} ${args.time}`) : formatPerfVerdict(res.verdict, `${args.scenario} ${args.time}`));
        if (cross && res.stopped) console.log(`stopped: ${res.stopped}`);
        note(code, 'perf');
      }
      if ((args.mode === 'pixels' || args.mode === 'both') && Date.now() - startedAt < budgetMs) {
        const byName = new Map(pixelScenarios.map((s) => [s.name, s] as const));
        const res = await runPixels((build, scene) => openBuild(byName.get(scene)!, build, 'A'), { pagePrep: args.pagePrep, settleMs: args.settleS * 1000, preloadMs: 2000, pixelThreshold: args.pixelThreshold, repeatThreshold: args.pixelThreshold, drivers, look: args.look ?? undefined, probes: args.probes, keepThreeSkyEmitters: args.keepThreeSkyEmitters, clockMs: args.pinClock ? NOISE_PIN_CLOCK_MS : undefined, dateMs: args.pinClock ? NOISE_PIN_DATE_MS : undefined, scenes: args.scenarios, views: args.views, warm: args.warm, holdMs: args.holdMs, sweepRad: (args.sweepDeg * Math.PI) / 180, maxDifferingPixels: 0 }, log);
        // The per-pixel channel-delta threshold replaces byte equality: share of pixels over it, their box, a gallery of every view.
        const thr = args.pixelThreshold;
        const views: GalleryView[] = [], images = new Map<string, { ref: Uint8Array; cand: Uint8Array; w: number; h: number }>();
        for (const p of res.pairs) {
          const a = res.shots.parent.find((x) => x.scene === p.scene && x.view === p.view)!.capture, b = res.shots.candidate.find((x) => x.scene === p.scene && x.view === p.view)?.capture;
          let diff: ThresholdDiff | null = null;
          if (b && a.w === b.w && a.h === b.h) {
            const ab = Buffer.from(a.b64, 'base64'), bb = Buffer.from(b.b64, 'base64');
            diff = diffThreshold(ab, bb, a.w, a.h, thr);
            images.set(galleryStem(p.scene, p.view), { ref: ab, cand: bb, w: a.w, h: a.h });
          }
          // The determinism control is threshold-based like the comparison: the two consecutive renders of the frozen state may differ by a few sub-threshold or isolated pixels (three's own frame does) without the view being untrusted.
          const why: string[] = [];
          for (const [side, cap] of [['reference', a], ['candidate', b]] as const) if (cap) {
            const f = determinismFailure(side, cap, args.repeatShare);
            if (f) why.push(f);
          }
          if (!diff) why.push('frame sizes differ or the candidate has no capture');
          if (res.hideProblem) why.push(res.hideProblem);
          views.push({ scene: p.scene, view: p.view, yawRad: p.yawRad, diff, trusted: why.length === 0, why });
        }
        // The gate is judged only inside the conditions its constant was measured under: a different frame size is the one condition known only after the captures.
        let maxShare = args.maxShare, maxShareNote = args.maxShareNote;
        const frame = res.pairs.length > 0 ? { w: res.pairs[0].w, h: res.pairs[0].h } : undefined;
        if (maxShare !== null && args.maxShareSource === 'calibrated') {
          const out = calibrationMismatch({ scenarios: args.scenarios, pixelThreshold: thr, settleS: args.settleS, pinClock: args.pinClock, frame, lookPinned: args.look !== null });
          if (out.length > 0) { maxShare = null; maxShareNote = `the calibrated share does not apply (${out.join('; ')}): gallery only unless --max-share is given`; log(`[verify] ${maxShareNote}`); }
        }
        const { over: overCount, untrusted, controlObserved, code } = pixelDecision(views, res.control, maxShare);
        const fold = pixelFold({ over: overCount, untrusted, controlObserved, code }, maxShare, res.hideProblem);
        const shares = views.filter((v) => v.diff).map((v) => v.diff!.share);
        const prov = args.maxShareSource === 'calibrated' && maxShare !== null ? ` (PROVISIONAL: ${CALIBRATION_RUNS[drivers.parent].pairs} A/A login pair${CALIBRATION_RUNS[drivers.parent].pairs === 1 ? '' : 's'} behind it; the largest view seen was ${(CALIBRATION_RUNS[drivers.parent].maxSeen * 100).toFixed(3)}%)` : '';
        const summary = `${views.length} views, threshold ${thr}/255 per channel: ${formatShareRange(shares)}; ${untrusted} untrusted; positive control ${controlObserved === null ? 'not run' : controlObserved ? `observed (share ${((res.control?.share ?? 0) * 100).toFixed(1)}%, at least ${(controlFloor() * 100).toFixed(1)}%)` : `NOT observed (share ${((res.control?.share ?? 0) * 100).toFixed(2)}% is under the ${(controlFloor() * 100).toFixed(1)}% floor: the comparison is blind)`}${maxShare === null ? `; no allowed share: reported only${maxShareNote ? ` (${maxShareNote})` : ''}` : `; ${overCount} over the allowed ${(maxShare * 100).toFixed(3)}%${prov}`}`;
        writeGallery(dir, views, { title: `${args.label}: ${refName} vs candidate`, reference: `${parentSha} ${drivers.parent}`, candidate: `${candidateSha} ${drivers.candidate}`, threshold: thr, allowedShare: maxShare, summary, notes: [cross ? 'Different renderers: pixel differences are expected; read the images.' : 'Same renderer on both sides (an A/A pair when the trees are the same).', `time of day, weather and day group pinned; clock ${args.pinClock ? 'and Date pinned to constants' : 'frozen at the page reading'}`, ...(args.pinClock ? [res.hideProblem ? `SKY PARTICLES NOT HIDDEN: ${res.hideProblem}` : (res.skyParticlesHidden.parent || res.skyParticlesHidden.candidate) ? `${SKY_PARTICLES_HIDDEN_NOTE} (parent ${res.skyParticlesHidden.parent}, candidate ${res.skyParticlesHidden.candidate})` : 'no acgl2 sky emitters to hide'] : [])] }, images);
        writeFileSync(join(dir, 'verify-pixels.json'), JSON.stringify({ parent: parentSha, candidate: candidateSha, drivers, views: args.views, sweepDeg: args.sweepDeg, threshold: thr, maxShare, maxShareSource: maxShare === null ? 'none' : args.maxShareSource, maxShareNote, provisional: maxShare !== null && args.maxShareSource === 'calibrated', controlFloor: controlFloor(), pinClock: args.pinClock, skyParticlesHidden: res.skyParticlesHidden, hideProblem: res.hideProblem, at: new Date().toISOString(), control: res.control, code: fold.code, decisionCode: code, summary, pairs: views.map((v) => ({ scene: v.scene, view: v.view, yawRad: v.yawRad, trusted: v.trusted, why: v.why, diff: v.diff })) }) + '\n');
        console.log(`\npixels (${args.label}): ${refName} ${parentSha} (${drivers.parent}) vs candidate ${candidateSha} (${drivers.candidate})\n\n| scene | view | share over ${thr} | px | max delta | box | trusted |\n|---|---|---|---|---|---|---|\n${views.map((v) => `| ${v.scene} | ${v.view} | ${v.diff ? (v.diff.share * 100).toFixed(3) + '%' : '-'} | ${v.diff?.n ?? '-'} | ${v.diff?.maxD ?? '-'} | ${v.diff?.bbox ? v.diff.bbox.join(',') : '-'} | ${v.trusted ? 'yes' : 'NO (' + v.why.join('; ') + ')'} |`).join('\n')}\n\n${summary}\ngallery: ${join(dir, 'index.html')}`);
        note(fold.code, fold.source);
      } else if (args.mode === 'pixels' || args.mode === 'both') { log('[verify] pixels skipped: the wall-clock budget was spent by the perf half (the exit code is unchanged)'); }
      if (args.mode === 'noise') {
        // Each build's result is printed and written the moment that build is done (verify-noise.json grows build by build), so a later build failing or the budget ending loses nothing.
        const report: unknown[] = [];
        const writeReport = (): void => writeFileSync(join(dir, 'verify-noise.json'), JSON.stringify({ parent: parentSha, candidate: candidateSha, drivers, scene: args.scenarios[0], gapS: args.gapS, settleS: args.settleS, threshold: args.pixelThreshold, at: new Date().toISOString(), results: report }) + '\n');
        await runNoise((build, scene) => openBuild(byNameOf(scene), build, 'A'), { drivers, scene: args.scenarios[0], warm: args.warm, holdMs: args.holdMs, gapS: args.gapS, settleS: args.settleS }, log, (r) => {
          console.log('\n' + formatNoise(r.build, r.driver, r.variants, r.steps));
          for (const d of r.diffs) writeFileSync(join(dir, `${d.stem}-diff.png`), pngOfRgba(diffImage(d.ref, d.cand, args.pixelThreshold), d.w, d.h));
          report.push({ build: r.build, driver: r.driver, variants: r.variants, steps: r.steps });
          writeReport();
        });
      }
    } finally { await deps.closeOwnPages(); }
    return exit;
  });
}

if (process.argv[1] && /acgl2-verify-ab\.ts$/.test(process.argv[1])) {
  void main().catch((e: unknown) => { console.error(`[verify] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
