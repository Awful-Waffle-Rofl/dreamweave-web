/**
 * The drivers of tools/acgl2-verify-ab.ts, with the page access injected so tests/verify-acgl2-verify-ab.ts runs them over fake pages (no browser, no server).
 *
 * runPerf: two pages, one per build, measured interleaved chunk by chunk (the rep order alternates, tools/lib/acgl2-verify-lib.ts repOrder), builds swapped
 * between pages after the first half so the page difference cancels (planRounds). runPixels: each build in turn, on one account, the same scenes and
 * the same yaw views, one frozen frame per view (clock, Math.random and camera pinned inside the chunk task), compared byte for byte.
 */
import { chunkTaskJs, type ChunkRecord } from './acgl2-ab-lib.ts';
import { BUILD_ARMS, CANDIDATE, MEASURE_ARM, PARENT, diffRgba, pairViews, perfVerdict, pixelVerdict, planRounds, repOrder, type Capture, type Host, type PerfVerdict, type PerfVerdictOptions, type PixelDiff, type PixelVerdict, type ViewPair, type ViewShot } from './acgl2-verify-lib.ts';

export type Build = 'parent' | 'candidate';

/** A logged-in page of one build, already in the scene with the game loop found and acgl2 built. */
export interface BuildPage {
  evaluate(js: string): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  /** Bring the page's tab to the front (two pages share one browser; the background one must not compete). Absent on a fake. */
  front?(): Promise<void>;
  close(): Promise<void>;
}

export interface PerfRunOptions extends PerfVerdictOptions {
  reps: number; chunk: number; warm: number; liveTime: boolean; rounds: 1 | 2;
  /** Wall-clock ceiling in ms, checked between chunks. */
  budgetMs: number;
  now?: () => number;
}

export interface ChunkResult { ok: boolean; why?: string; cpu: number[]; total: number[]; enabledSeen: boolean | null; capture?: Capture }

export interface PerfRunResult { records: ChunkRecord[]; verdict: PerfVerdict; rounds: Array<{ round: number; host: Record<Build, Host>; reps: number }>; stopped: string | null }

/** Reads one chunk and refuses a chunk where acgl2 was not enabled (it would silently measure three). */
export async function measureChunk(page: BuildPage, build: Build, o: { chunk: number; warm: number; liveTime: boolean }): Promise<{ cpu: number[]; total: number[] }> {
  if (page.front) await page.front();
  const r = await page.evaluate(chunkTaskJs(MEASURE_ARM, o.warm, o.chunk, { liveTime: o.liveTime, timedOnly: true })) as ChunkResult;
  if (!r.ok) throw new Error(`${build}: ${r.why ?? 'chunk failed'}`);
  if (r.enabledSeen !== true) throw new Error(`${build}: acgl2 was not enabled after the chunk (it switched itself off)`);
  if (r.cpu.length !== o.chunk || r.total.length !== o.chunk) throw new Error(`${build}: the chunk returned ${r.cpu.length} timings, expected ${o.chunk}`);
  return { cpu: r.cpu, total: r.total };
}

export async function runPerf(
  open: (host: Host, build: Build) => Promise<BuildPage>, o: PerfRunOptions, log: (s: string) => void = () => undefined,
): Promise<PerfRunResult> {
  const now = o.now ?? Date.now;
  const started = now();
  const records: ChunkRecord[] = [];
  const plan = planRounds(o.reps, o.rounds);
  let stopped: string | null = null;
  for (const round of plan) {
    const pages: Partial<Record<Build, BuildPage>> = {};
    try {
      // Sequential logins: two simultaneous ones contend for the login queue for no gain.
      for (const build of BUILD_ARMS as Build[]) pages[build] = await open(round.host[build], build);
      for (const rep of round.reps) {
        for (const build of repOrder(rep)) {
          if (now() - started >= o.budgetMs) { stopped = `wall-clock budget spent at rep ${rep} ${build}`; break; }
          const m = await measureChunk(pages[build]!, build, o);
          records.push({ rep, arm: build, cpu: m.cpu, total: m.total });
          const mc = m.cpu.reduce((a, b) => a + b, 0) / m.cpu.length, mt = m.total.reduce((a, b) => a + b, 0) / m.total.length;
          log(`[verify] round ${round.round} rep ${rep} ${build} (page ${round.host[build]}): cpu ${mc.toFixed(2)} ms, total ${mt.toFixed(2)} ms`);
          await pages[build]!.waitForTimeout(200);
        }
        if (stopped) break;
      }
    } finally {
      for (const build of BUILD_ARMS as Build[]) await pages[build]?.close().catch(() => undefined);
    }
    if (stopped) break;
  }
  // A stopped run keeps only reps that have both builds; the verdict is then judged on what is paired (and is not judged at all under minReps).
  const verdict = perfVerdict(records, { ...o, perRound: o.rounds === 2 ? plan[0].reps.length : undefined });
  if (stopped) verdict.reasons.push(stopped), verdict.judged = false, verdict.pass = false;
  return { records, verdict, rounds: plan.map((p) => ({ round: p.round, host: p.host, reps: p.reps.length })), stopped };
}

// ---- pixels -------------------------------------------------------------------------------------------------------------------------------------------

export interface PixelRunOptions { scenes: string[]; views: number; warm: number; holdMs: number; sweepRad: number; maxDifferingPixels: number }
export interface PixelRunResult { pairs: ViewPair[]; control: PixelDiff | null; verdict: PixelVerdict; shots: Record<Build, ViewShot[]> }

/**
 * Two fresh logins never share a world look: the time of day follows the server clock and the weather and the sky's day group are rolled per session, so an A/A pair of the SAME tree differed
 * on the whole ground and on the lit player (first A/A demo, 4 of 4 views). Pin all three before any capture, the way tools/capture-overlay-pool-ab.ts does: freezeTimeOfDay twice (the first call
 * is overwritten by the world clock within about a second), weather off, the day group pinned by name.
 */
export async function pinWorldLook(page: BuildPage, holdMs: number): Promise<void> {
  await page.evaluate(`(() => { const a = window.acDebug, k = window.__ac && window.__ac.skybox; if (k && k.setWeatherEnabled) k.setWeatherEnabled(false); a.pinDayGroup('Sunny'); a.freezeTimeOfDay(0.5); })()`);
  await page.waitForTimeout(Math.max(holdMs, 2500));
  await page.evaluate(`window.acDebug.freezeTimeOfDay(0.5)`);
  await page.waitForTimeout(Math.max(holdMs, 1500));
}

/** The positive control's yaw: view 0 is yaw 0, the control is the same frame 0.2 rad round. A fixed angle: with `--views 1` the view step is a whole sweep (2 pi), which would land the control back on view 0. */
export const CONTROL_NUDGE_RAD = 0.2;

export async function captureFrame(page: BuildPage, warm: number): Promise<Capture> {
  if (page.front) await page.front();
  const r = await page.evaluate(chunkTaskJs(MEASURE_ARM, warm, 1, { liveTime: false, capture: true })) as ChunkResult;
  if (!r.ok || !r.capture) throw new Error(r.why ?? 'no capture came back');
  if (r.enabledSeen !== true) throw new Error('acgl2 was not enabled after the capture');
  return r.capture;
}

/**
 * Both builds, the same scenes and yaw views. `open(build, scene)` returns a page already in `scene` (a fresh login per build and scene, on one account, so the character and the world are the
 * ones each build saw at login). The positive control is the PARENT's first view captured again one view-step further round: it must differ from the parent's own first view, or the comparison
 * could not see a change at all.
 */
export async function runPixels(open: (build: Build, scene: string) => Promise<BuildPage>, o: PixelRunOptions, log: (s: string) => void = () => undefined): Promise<PixelRunResult> {
  const shots: Record<Build, ViewShot[]> = { parent: [], candidate: [] };
  let control: PixelDiff | null = null;
  const step = o.views > 0 ? o.sweepRad / o.views : 0;
  for (const build of BUILD_ARMS as Build[]) {
    for (const scene of o.scenes) {
      const page = await open(build, scene);
      try {
        await pinWorldLook(page, o.holdMs);
        for (let v = 0; v < o.views; v++) {
          const yaw = step * v;
          await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`);
          await page.waitForTimeout(o.holdMs);
          const capture = await captureFrame(page, o.warm);
          shots[build].push({ scene, view: v, yawRad: yaw, capture });
          log(`[verify] pixels ${build} ${scene} view ${v}: ${capture.w}x${capture.h}${capture.same ? '' : ' (two renders differ)'}`);
        }
        if (build === PARENT && scene === o.scenes[0] && o.views > 0) {
          await page.evaluate(`window.acDebug.setPlayerYaw(${CONTROL_NUDGE_RAD})`);
          await page.waitForTimeout(o.holdMs);
          const nudged = await captureFrame(page, o.warm);
          const first = shots.parent.find((s) => s.scene === scene && s.view === 0)!.capture;
          control = nudged.w === first.w && nudged.h === first.h ? diffRgba(Buffer.from(first.b64, 'base64'), Buffer.from(nudged.b64, 'base64'), first.w, first.h) : { n: nudged.w * nudged.h, maxD: 255, bbox: null };
        }
      } finally { await page.close().catch(() => undefined); }
    }
  }
  const pairs = pairViews(shots.parent, shots.candidate);
  return { pairs, control, verdict: pixelVerdict(pairs, control, o.maxDifferingPixels), shots };
}

export { CANDIDATE, PARENT };
