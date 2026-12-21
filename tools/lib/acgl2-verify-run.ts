/**
 * The drivers of tools/acgl2-verify-ab.ts, with the page access injected so tests/verify-acgl2-verify-ab.ts runs them over fake pages (no browser, no server).
 *
 * runPerf: two pages, one per build, measured interleaved chunk by chunk (the rep order alternates, tools/lib/acgl2-verify-lib.ts repOrder), builds swapped
 * between pages after the first half so the page difference cancels (planRounds). runPixels: each build in turn, on one account, the same scenes and
 * the same yaw views, one frozen frame per view (clock, Math.random and camera pinned inside the chunk task), compared byte for byte.
 */
import { GPU_DRAIN_JS, chunkTaskJs, type ChunkOptions, type ChunkRecord } from './acgl2-ab-lib.ts';
import { measuredRecords, type GpuRec, type GpuTimerReport } from './gpu-pass-lib.ts';
import { diffThreshold, DEFAULT_PIXEL_THRESHOLD, type Driver, type NoiseStep, type ThresholdDiff } from './acgl2-reference-lib.ts';
import { BUILD_ARMS, CANDIDATE, MEASURE_ARM, PARENT, pairViews, perfVerdict, pixelVerdict, planRounds, repOrder, type Capture, type Host, type PerfVerdict, type PerfVerdictOptions, type PixelVerdict, type ViewPair, type ViewShot } from './acgl2-verify-lib.ts';

export type Build = 'parent' | 'candidate';

/** A logged-in page of one build, already in the scene with the game loop found and acgl2 built. */
export interface BuildPage {
  evaluate(js: string): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  /** Bring the page's tab to the front (two pages share one browser; the background one must not compete). Absent on a fake. */
  front?(): Promise<void>;
  close(): Promise<void>;
}

export type Drivers = Record<Build, Driver>;
export const ACGL2_DRIVERS: Drivers = { parent: 'acgl2', candidate: 'acgl2' };

export interface PerfRunOptions extends PerfVerdictOptions {
  reps: number; chunk: number; warm: number; liveTime: boolean; rounds: number;
  /** Wall-clock ceiling in ms, checked between chunks. */
  budgetMs: number;
  now?: () => number;
  /** Which family each build is (default both acgl2): an acgl2-labelled build is checked for an acgl2 failure after every chunk. */
  drivers?: Drivers;
}

export interface ChunkResult { ok: boolean; why?: string; cpu: number[]; total: number[]; capture?: Capture; gpu?: { seen0: number; seen1: number } }

export interface PerfRunResult { records: ChunkRecord[]; verdict: PerfVerdict; rounds: Array<{ round: number; host: Record<Build, Host>; reps: number }>; stopped: string | null }

/** Reads the page's acgl2 state after a chunk: null when the page has no `acDebug.acgl2Info` (the pre-acgl2 reference build, a fake page). */
export const ACGL2_INFO_JS = `(() => { const d = window.acDebug; if (!d || typeof d.acgl2Info !== 'function') return null; const i = d.acgl2Info(); return i ? { failure: i.failure === undefined ? null : i.failure, built: !!i.built, enabled: !!i.enabled } : null; })()`;

/**
 * Why an acgl2-labelled page was not drawing by acgl2 while it was sampled, or null when it was (or when the page has no acgl2 information at all). A failed acgl2 leaves a blank world
 * and every frame is a cheap clear: timed anyway, that candidate would be certified fast.
 */
export function acgl2SamplingFailure(info: unknown): string | null {
  if (info === null || info === undefined || typeof info !== 'object') return null;
  const i = info as { failure?: unknown; built?: unknown; enabled?: unknown };
  if (i.failure !== null && i.failure !== undefined) return String(i.failure);
  if (!i.built) return 'acgl2 is not built';
  if (!i.enabled) return 'acgl2 is not enabled';
  return null;
}

/**
 * Reads one chunk of the page's own frame (the same for the reference build and an acgl2 build: no switch, no enabled proof BEFORE the chunk). For an acgl2-labelled build the page's acgl2 state is read
 * AFTER the chunk and a failure, an unbuilt or a disabled acgl2 throws; a page without `acgl2Info` is not asked.
 */
export async function measureChunk(page: BuildPage, build: Build, o: { chunk: number; warm: number; liveTime: boolean; driver?: Driver; /** U0b: time the passes on the GPU too (the timer mode; the ring is sized for the warm and measured frames here). */ gpuPass?: 'passes' | 'frame' | 'alternate' }): Promise<{ cpu: number[]; total: number[]; gpu?: GpuRec[]; gpuReport?: GpuTimerReport }> {
  if (page.front) await page.front();
  const gpuOpt = o.gpuPass === undefined ? undefined : { mode: o.gpuPass, capacity: o.warm + o.chunk + 16 };
  const r = await page.evaluate(chunkTaskJs(MEASURE_ARM, o.warm, o.chunk, { liveTime: o.liveTime, timedOnly: true, ...(gpuOpt ? { gpuPass: gpuOpt } : {}) })) as ChunkResult;
  if (!r.ok) throw new Error(`${build}: ${r.why ?? 'chunk failed'}`);
  if (r.cpu.length !== o.chunk || r.total.length !== o.chunk) throw new Error(`${build}: the chunk returned ${r.cpu.length} timings, expected ${o.chunk}`);
  if ((o.driver ?? 'three') === 'acgl2') {
    const failure = acgl2SamplingFailure(await page.evaluate(ACGL2_INFO_JS));
    if (failure !== null) throw new Error(`${build}: acgl2 failed during sampling (${failure})`);
  }
  if (gpuOpt) {
    if (!r.gpu) throw new Error(`${build}: the chunk returned no GPU frame range (the timer was not on)`);
    // The results land in a LATER task than the frames that issued the queries: this is one.
    // Draining is destructive, so the records of every read are kept; it stops when nothing is left in flight (a query can land a task or two after the frame's own GPU work finished).
    const all: GpuRec[] = [];
    let stats: GpuTimerReport | undefined;
    for (let i = 0; i < 20; i++) {
      const d = await page.evaluate(GPU_DRAIN_JS) as { ok: boolean; why?: string; records?: GpuRec[]; stats?: GpuTimerReport & { inflight?: number } };
      if (!d.ok || !d.records || !d.stats) throw new Error(`${build}: ${d.why ?? 'the GPU records could not be read'}`);
      all.push(...d.records);
      stats = d.stats;
      if ((d.stats.inflight ?? 0) === 0) break;
      await page.waitForTimeout(100);
    }
    return { cpu: r.cpu, total: r.total, gpu: measuredRecords(all, r.gpu.seen0, r.gpu.seen1), gpuReport: stats };
  }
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
          const m = await measureChunk(pages[build]!, build, { ...o, driver: (o.drivers ?? ACGL2_DRIVERS)[build] });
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
  const verdict = perfVerdict(records, { ...o, perRound: o.rounds >= 2 ? plan[0].reps.length : undefined });
  if (stopped) verdict.reasons.push(stopped), verdict.judged = false, verdict.pass = false;
  return { records, verdict, rounds: plan.map((p) => ({ round: p.round, host: p.host, reps: p.reps.length })), stopped };
}

// ---- pixels -------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Sky layer probes for a gallery run (`--probe-parent <name>` / `--probe-candidate <name>`): a named layer reports hidden on one build's page, so a night view can be compared with and without
 * it. Each probe has a script per renderer family; a layer the family has no object for is not probed (the script returns false and the run says so). The hide is a constant property on the
 * instance, because the sky code rewrites `visible` and `active` every frame.
 */
export const SKY_PROBES: Record<string, Record<'three' | 'acgl2', string>> = {
  gradient: {
    three: `(() => { const m = window.__ac && window.__ac.skybox && window.__ac.skybox.skyObject; if (!m) return false; Object.defineProperty(m, 'visible', { get() { return false; }, set() {}, configurable: true }); return true; })()`,
    acgl2: `(() => { const i = window.__ac && window.__ac.acgl2 && window.__ac.acgl2.debugInstance ? window.__ac.acgl2.debugInstance() : null; const o = i && i.skyGradient; if (!o) return false; Object.defineProperty(o, 'active', { get() { return false; }, set() {}, configurable: true }); return true; })()`,
  },
  veil: {
    three: `(() => { const r = window.__ac && window.__ac.sceneManager && window.__ac.sceneManager.scene.getObjectByName('dw_veil'); if (!r) return false; Object.defineProperty(r, 'visible', { get() { return false; }, set() {}, configurable: true }); return true; })()`,
    acgl2: `(() => { const i = window.__ac && window.__ac.acgl2 && window.__ac.acgl2.debugInstance ? window.__ac.acgl2.debugInstance() : null; const v = i && i.sky && i.sky.veil; if (!v) return false; Object.defineProperty(v, 'active', { get() { return false; }, set() {}, configurable: true }); return true; })()`,
  },
  /** Only the Veil left on acgl2 (the gradient, the retail cloud layers and the sky detail hidden); on three it is the gradient hide, so pair it with `--probe-parent gradient`. */
  veilonly: {
    three: `(() => { const m = window.__ac && window.__ac.skybox && window.__ac.skybox.skyObject; if (!m) return false; Object.defineProperty(m, 'visible', { get() { return false; }, set() {}, configurable: true }); return true; })()`,
    acgl2: `(() => { const i = window.__ac && window.__ac.acgl2 && window.__ac.acgl2.debugInstance ? window.__ac.acgl2.debugInstance() : null; const s = i && i.sky; const g = i && i.skyGradient; if (!s || !g) return false; Object.defineProperty(g, 'active', { get() { return false; }, set() {}, configurable: true }); for (const k of ['cloud', 'detail']) { if (s[k]) Object.defineProperty(s[k], 'active', { get() { return false; }, set() {}, configurable: true }); } return true; })()`,
  },
  /** A dump of what the sky reads (the SkyboxRenderer's day group, pins, clock, key slot, gradient colours and every sky object's sticky material state), the same script for three and acgl2 pages; runPixels logs it per view. */
  skystate: {
    three: `(() => { const k = window.__ac && window.__ac.skybox; if (!k) return 'none'; const r4 = (x) => (typeof x === 'number' ? Math.round(x * 1e4) / 1e4 : x); const g = k.activeDayGroup, st = g ? g.skyTime : [], t = k.timeOfDay; let pi = 0; for (let i = 1; i < st.length; i++) { if (st[i].begin <= t) pi = i; else break; } const col = (c) => (c ? [r4(c.r), r4(c.g), r4(c.b)] : null); const lr = k.layers; const ents = k.skyObjectEntries ? (k.skyObjectEntries || []).map((e) => ({ i: e.index, gfx: e.skyObj.defaultGFXObjectId.toString(16), pr: e.skyObj.properties, base: e.isBaseSky, ov: e.isStaticOverlay, wx: e.isWeather, vis: e.mesh.visible, lum: r4(e.state.luminosity), dif: r4(e.state.diffuse), tr: r4(e.state.translucency), pos: e.mesh.position ? [r4(e.mesh.position.x), r4(e.mesh.position.y), r4(e.mesh.position.z)] : null, rot: e.mesh.rotation ? [r4(e.mesh.rotation.x), r4(e.mesh.rotation.y), r4(e.mesh.rotation.z)] : null })) : (lr ? lr.layers.map((l) => ({ i: l.index, gfx: l.gfxId.toString(16), base: l.base, dome: l.dome, cloud: l.cloud, shown: l.shown, opa: r4(l.opacity) })).concat(k.discs.discs.map((d) => ({ i: d.index, gfx: d.gfxId.toString(16), disc: d.kind, shown: d.shown }))) : null); if (ents === null) throw new Error('skystate: this build has neither skyObjectEntries (before C4-sk layer 4) nor skybox.layers (the sky record)'); const wxs = lr ? lr.weather : null; return JSON.stringify({ group: k.dayGroupName, gi: k.dayGroupIndex, pinned: k.isDayGroupPinned, frozen: k.isTimeOfDayFrozen, tod: r4(t), cloudTime: r4(k.cloudTime), absDay: k.currentAbsoluteDay, weather: k.isWeatherEnabled, clockTicks: k.gameClockTicks === undefined ? null : k.gameClockTicks, groups: (k.dayGroups || []).length, skyTimeN: st.length, slot: [pi, (pi + 1) % Math.max(1, st.length)], top: col(k.skyColor), bottom: col(k.horizonColor), fog: k.worldFogOn, wxs, ents }); })()`,
    acgl2: `(() => { const k = window.__ac && window.__ac.skybox; if (!k) return 'none'; const r4 = (x) => (typeof x === 'number' ? Math.round(x * 1e4) / 1e4 : x); const g = k.activeDayGroup, st = g ? g.skyTime : [], t = k.timeOfDay; let pi = 0; for (let i = 1; i < st.length; i++) { if (st[i].begin <= t) pi = i; else break; } const col = (c) => (c ? [r4(c.r), r4(c.g), r4(c.b)] : null); const lr = k.layers; const ents = k.skyObjectEntries ? (k.skyObjectEntries || []).map((e) => ({ i: e.index, gfx: e.skyObj.defaultGFXObjectId.toString(16), pr: e.skyObj.properties, base: e.isBaseSky, ov: e.isStaticOverlay, wx: e.isWeather, vis: e.mesh.visible, lum: r4(e.state.luminosity), dif: r4(e.state.diffuse), tr: r4(e.state.translucency), pos: e.mesh.position ? [r4(e.mesh.position.x), r4(e.mesh.position.y), r4(e.mesh.position.z)] : null, rot: e.mesh.rotation ? [r4(e.mesh.rotation.x), r4(e.mesh.rotation.y), r4(e.mesh.rotation.z)] : null })) : (lr ? lr.layers.map((l) => ({ i: l.index, gfx: l.gfxId.toString(16), base: l.base, dome: l.dome, cloud: l.cloud, shown: l.shown, opa: r4(l.opacity) })).concat(k.discs.discs.map((d) => ({ i: d.index, gfx: d.gfxId.toString(16), disc: d.kind, shown: d.shown }))) : null); if (ents === null) throw new Error('skystate: this build has neither skyObjectEntries (before C4-sk layer 4) nor skybox.layers (the sky record)'); const wxs = lr ? lr.weather : null; return JSON.stringify({ group: k.dayGroupName, gi: k.dayGroupIndex, pinned: k.isDayGroupPinned, frozen: k.isTimeOfDayFrozen, tod: r4(t), cloudTime: r4(k.cloudTime), absDay: k.currentAbsoluteDay, weather: k.isWeatherEnabled, clockTicks: k.gameClockTicks === undefined ? null : k.gameClockTicks, groups: (k.dayGroups || []).length, skyTimeN: st.length, slot: [pi, (pi + 1) % Math.max(1, st.length)], top: col(k.skyColor), bottom: col(k.horizonColor), fog: k.worldFogOn, wxs, ents }); })()`,
  },
  /** The sky particle emitters hidden on both families (they emit on real time with random spawns even while the clock is frozen, so two logins of a frozen sky differ: gfx-ab-lib.ts HIDE_SKY_EMITTERS_JS, measured 2026-12-02). The three family hides every live sky-cell emitter of the physics script player (and logs how many); the acgl2 family is the sky particle layer hide. The three script also wraps the emitter set's `add`, so an emitter born later (during the warm frames of a capture) is hidden at birth; runPixels also applies it again before EVERY capture. An answer of false is a failed hide (untrusted, exit 3), and so is `hidden:0` on the FIRST application to a page (a build with a sky has emitters); after that `hooked:true` is enough (threeEmittersHidden). The hook and the `visible` override stay for the life of the page: the page is closed after the run, so nothing reads them again, but a page that is reused afterwards keeps its emitters hidden. Pair it on both builds. */
  skyemitters: {
    three: `(() => { const p = window.__ac && window.__ac.physicsScriptPlayer; if (!p || !p.skyEmitters || typeof p.skyEmitters.add !== 'function') return false; const set = p.skyEmitters; const hide = (sys) => { const o = sys && (sys.handle || sys.object3D); if (!o) return false; Object.defineProperty(o, 'visible', { get() { return false; }, set() {}, configurable: true }); return true; }; if (!set.__veilHideAdd) { const add = set.add.bind(set); set.add = (sys) => { hide(sys); return add(sys); }; set.__veilHideAdd = true; } let n = 0; for (const sys of p.skyEmitters) if (hide(sys)) n++; return JSON.stringify({ hidden: n, hooked: true }); })()`,
    acgl2: `(() => { const a = window.__ac && window.__ac.acgl2, i = a && a.debugInstance ? a.debugInstance() : null; if (!i || !i.skyParticles) return false; let n = 0; for (const l of i.skyParticles) { if (l && typeof l.draw === 'function') { l.draw = () => 0; n++; } } return n > 0; })()`,
  },
  /** A dump, not a hide: answers a JSON string (the Veil's rot, opacity, state and the per-face mean colours of its cube), which runPixels logs. */
  veildump: {
    three: `(() => { const r = window.__ac && window.__ac.sceneManager && window.__ac.sceneManager.scene.getObjectByName('dw_veil'); if (!r) return 'none'; const sp = r.children[0], u = sp.material.uniforms, imgs = u.uVeilCube.value.images, faces = []; for (let f = 0; f < 6; f++) { const d = imgs[f].image.data; let a = 0, b = 0, c = 0, n = d.length / 4; for (let i = 0; i < d.length; i += 4) { a += d[i]; b += d[i + 1]; c += d[i + 2]; } faces.push([a / n, b / n, c / n].map((x) => Math.round(x * 10) / 10)); } return JSON.stringify({ rot: Array.from(u.uVeilRot.value.elements).map((x) => Math.round(x * 1e4) / 1e4), opacity: u.uVeilOpacity.value, visible: r.visible, stars: r.children[1].geometry.attributes.position.count, faces }); })()`,
    acgl2: `(() => { const i = window.__ac && window.__ac.acgl2 && window.__ac.acgl2.debugInstance ? window.__ac.acgl2.debugInstance() : null; const v = i && i.sky && i.sky.veil; if (!v || !v.faces) return 'none'; const faces = []; for (let f = 0; f < 6; f++) { const d = v.faces[f]; let a = 0, b = 0, c = 0, n = d.length / 4; for (let k = 0; k < d.length; k += 4) { a += d[k]; b += d[k + 1]; c += d[k + 2]; } faces.push([a / n, b / n, c / n].map((x) => Math.round(x * 10) / 10)); } return JSON.stringify({ rot: Array.from(v.rot).map((x) => Math.round(x * 1e4) / 1e4), opacity: v.opacity, active: v.active, stars: v.starCount, faces }); })()`,
  },
  objects: {
    three: `(() => { const g = window.__ac && window.__ac.skybox && window.__ac.skybox.skyObjectsGroup; if (!g) return false; Object.defineProperty(g, 'visible', { get() { return false; }, set() {}, configurable: true }); return true; })()`,
    acgl2: `(() => { const i = window.__ac && window.__ac.acgl2 && window.__ac.acgl2.debugInstance ? window.__ac.acgl2.debugInstance() : null; const s = i && i.sky; if (!s) return false; for (const k of ['veil', 'cloud', 'detail']) { if (s[k]) Object.defineProperty(s[k], 'active', { get() { return false; }, set() {}, configurable: true }); } return true; })()`,
  },
};

/**
 * The three family's sky emitter hide: whether the page's answer (the SKY_PROBES.skyemitters.three JSON) is a good hide. It must say `hooked:true`. On the FIRST application to a page it must also have hidden at least one emitter (a build with a sky has them, so
 * `hidden:0` there means the sky had not started or the player is not the sky's owner); after that `hooked:true` is enough, because a hook that is in place hides every later birth and `hidden` is only the count of emitters alive just then (it can
 * legitimately be 0 between two captures of a pinned run). Anything that is not that JSON (false, a non-string, bad JSON) is a failed hide.
 */
export function threeEmittersHidden(answer: unknown, first = true): boolean {
  if (typeof answer !== 'string') return false;
  try { const j = JSON.parse(answer) as { hidden?: unknown; hooked?: unknown }; return j.hooked === true && typeof j.hidden === 'number' && (j.hidden > 0 || !first); } catch { return false; }
}

/** The first-application answer that is a hook in place over a sky with no emitters alive (an indoor scene): `hooked:true, hidden:0`. threeEmittersHidden still calls it a failed hide (the A/B pixel runs want an emitter on the first look); the milestone shots report it as "no sky emitters present", and keep "NOT hidden" for an answer that has no hook or that lost emitters it should have hidden. */
export function threeNoSkyEmitters(answer: unknown): boolean {
  if (typeof answer !== 'string') return false;
  try { const j = JSON.parse(answer) as { hidden?: unknown; hooked?: unknown }; return j.hooked === true && j.hidden === 0; } catch { return false; }
}

/**
 * Named page preparations (`--page-prep a,b`), run in EVERY page after the world look is pinned, for an A/A of a feature key that the parent build does not have (W1, vividGrade):
 *   vivid-off  the High preset with `vividGrade` forced off where the build has that key (the parent has none): the grade runs exactly as it did before the key existed
 *   stage      `knobs.post = 'target'`: the post chain is forced on, so the grade is the chain's STAGE and the programs' inline twins stay out of the draw
 * Each answers true when it applied.
 */
export const PAGE_PREPS: Record<string, string> = {
  'vivid-off': `(() => { const g = window.__ac && window.__ac.gfx; if (!g) return false; g.setPreset('high', { persist: false, clearOverrides: true }); const e = { ...g.get().effects }; if ('vividGrade' in e) e.vividGrade = false; g.setEffects(e, { persist: false }); const s = g.get(); return s.active === 'high' && s.effects.grade === true && !s.effects.vividGrade; })()`,
  stage: `(() => { const k = window.__ac && window.__ac.acgl2 && window.__ac.acgl2.knobs; if (!k) return false; k.post = 'target'; return k.post === 'target'; })()`,
};

export interface PixelRunOptions {
  /** Names from PAGE_PREPS, run in every page after the look is pinned; one that does not answer true fails the run. */
  pagePrep?: string[];
  /** Named sky probes per build (SKY_PROBES); a probe that finds nothing to hide is logged. */
  probes?: Partial<Record<Build, string>>;
  /** Under the pinned clock a three-driven page has its sky emitters hidden before every capture too (SKY_PROBES.skyemitters.three), so both sides are free of them; true leaves them showing (the old, one-sided behaviour). */
  keepThreeSkyEmitters?: boolean;
  /** Wait this long after the world look is pinned, before the first capture: textures and models stream in for a while after the scene loads, and a capture taken during that differs from one taken after it (the noise probe: the first pair after login differed by 4677 px over 16, a settled pair by 3550, of which the player alone is most). */
  settleMs?: number;
  /** Visit every yaw once, this long each, before the captures, so what each view looks at has streamed in when its capture is taken. */
  preloadMs?: number;
  /** The per-channel delta a pixel must exceed to count in the positive control (default DEFAULT_PIXEL_THRESHOLD). */
  pixelThreshold?: number;
  /** The world look pinned in every page (default noon, Sunny). A night look makes the sky layers (the Veil, clear nights) the thing compared. */
  look?: WorldLook;
  /** Which renderer drives each build (default both acgl2). Only an acgl2 page has sky emitters to hide. */
  drivers?: Drivers;
  clockMs?: number; dateMs?: number; repeatThreshold?: number; scenes: string[]; views: number; warm: number; holdMs: number; sweepRad: number; maxDifferingPixels: number }
/** `skyParticlesHidden`: per build, whether the hide ran (null: not asked, or a three-driven build run with `keepThreeSkyEmitters`). `hideProblem`: why the pair is not comparable because of it, or null. */
export interface PixelRunResult { pairs: ViewPair[]; control: ThresholdDiff | null; verdict: PixelVerdict; shots: Record<Build, ViewShot[]>; skyParticlesHidden: Record<Build, boolean | null>; hideProblem: string | null }

/** The world look a pixel run pins in every page: the time of day (0..1) and the day group (a name, or an index). The default is the noon, Sunny look every comparison so far used. */
export interface WorldLook { timeOfDay: number; dayGroup: string | number; /** Pins `skybox.currentAbsoluteDay` (the night number clear nights hash): the same cover in both builds. */ absoluteDay?: number }
export const DEFAULT_WORLD_LOOK: WorldLook = { timeOfDay: 0.5, dayGroup: 'Sunny' };

/**
 * Two fresh logins never share a world look: the time of day follows the server clock and the weather and the sky's day group are rolled per session, so an A/A pair of the SAME tree differed
 * on the whole ground and on the lit player (first A/A demo, 4 of 4 views). Pin all three before any capture, the way tools/capture-overlay-pool-ab.ts does: freezeTimeOfDay twice (the first call
 * is overwritten by the world clock within about a second), weather off, the day group pinned by name.
 */
export async function pinWorldLook(page: BuildPage, holdMs: number, look: WorldLook = DEFAULT_WORLD_LOOK): Promise<void> {
  if (!(look.timeOfDay >= 0 && look.timeOfDay <= 1)) throw new Error(`pinWorldLook: timeOfDay ${String(look.timeOfDay)} is not in 0..1`);
  if (typeof look.dayGroup === 'string' && !/^[A-Za-z0-9_ -]+$/.test(look.dayGroup)) throw new Error('pinWorldLook: the day group name must be plain letters, digits, space, hyphen or underscore');
  if (look.absoluteDay !== undefined && !(Number.isInteger(look.absoluteDay) && look.absoluteDay >= 0)) throw new Error('pinWorldLook: absoluteDay is a whole number from 0');
  const dayPin = look.absoluteDay === undefined ? '' : ` if (k) Object.defineProperty(k, 'currentAbsoluteDay', { get() { return ${look.absoluteDay}; }, configurable: true });`;
  const tod = look.timeOfDay, group = typeof look.dayGroup === 'string' ? `'${look.dayGroup}'` : String(look.dayGroup);
  await page.evaluate(`(() => { const a = window.acDebug, k = window.__ac && window.__ac.skybox; if (k && k.setWeatherEnabled) k.setWeatherEnabled(false); a.pinDayGroup(${group}); a.freezeTimeOfDay(${tod});${dayPin} })()`);
  await page.waitForTimeout(Math.max(holdMs, 2500));
  await page.evaluate(`window.acDebug.freezeTimeOfDay(${tod})`);
  await page.waitForTimeout(Math.max(holdMs, 1500));
}

/** The positive control's yaw: view 0 is yaw 0, the control is the same frame 0.2 rad round. A fixed angle: with `--views 1` the view step is a whole sweep (2 pi), which would land the control back on view 0. */
export const CONTROL_NUDGE_RAD = 0.2;

export interface CaptureVariants { w: number; h: number; clock: { thresholds: number[]; n: number[]; maxD: number }; seed: { thresholds: number[]; n: number[]; maxD: number } }

export async function captureFrame(page: BuildPage, warm: number, extra: Pick<ChunkOptions, 'variants' | 'clockMs' | 'dateMs' | 'repeatThreshold'> = {}): Promise<Capture & { variants?: CaptureVariants }> {
  if (page.front) await page.front();
  const r = await page.evaluate(chunkTaskJs(MEASURE_ARM, warm, 1, { liveTime: false, capture: true, ...extra })) as ChunkResult & { variants?: CaptureVariants };
  if (!r.ok || !r.capture) throw new Error(r.why ?? 'no capture came back');
  return r.variants ? { ...r.capture, variants: r.variants } : r.capture;
}

/** The note a run with the pinned clock logs and the gallery carries: the sky emitters are not drawn in its captures. */
export const SKY_PARTICLES_HIDDEN_NOTE = 'sky particles hidden for determinism';

/**
 * Two logins of one tree differed over the whole sky (1-13% of pixels per view, sim A/A pairs 2026-12-14) because the sky's weather emitters (acgl2 `skyParticles`: the layers before and
 * after the world) step in real time and roll `Math.random` at birth: the clock and the seed the capture task pins reach neither, so each login freezes them in a different state. With both
 * layers not drawn the same pair differed on 0.18 to 1.09% of the frame (the rest is the player's pose). The page script replaces each layer's `draw` on the instance, for the page's life
 * (nothing but the capture reads the page afterwards), and returns whether at least one layer was hidden; false when the page has no acgl2 instance or no `skyParticles`.
 */
export const HIDE_SKY_PARTICLES_JS = `(() => { const a = window.__ac && window.__ac.acgl2, i = a && a.debugInstance ? a.debugInstance() : null; if (!i || !i.skyParticles) return false; let n = 0; for (const l of i.skyParticles) { if (l && typeof l.draw === 'function') { l.draw = () => 0; n++; } } return n > 0; })()`;

/**
 * What a run under the pinned clock says about the hide: `hidden` is what each build's page answered (null: not asked, or a three-driven build whose emitters were kept with `--keep-three-sky-emitters`). An acgl2
 * side whose hide returned false has live emitters in its captures (and two acgl2 sides where one hid and one did not differ for that reason alone): the pair is not comparable, so the run is untrusted.
 */
export function skyHideProblem(pinned: boolean, hidden: Record<Build, boolean | null>): string | null {
  if (!pinned) return null;
  const failed = (BUILD_ARMS as Build[]).filter((b) => hidden[b] === false);
  if (failed.length > 0) return `the sky particles were not hidden on the ${failed.join(' and ')} page (no acgl2 instance or no skyParticles, or on a three page no physicsScriptPlayer.skyEmitters), so its captures hold live emitters`;
  return null;
}

/**
 * Both builds, the same scenes and yaw views. `open(build, scene)` returns a page already in `scene` (a fresh login per build and scene, on one account, so the character and the world are the
 * ones each build saw at login). The positive control is the PARENT's first view captured again one view-step further round: it must differ from the parent's own first view, or the comparison
 * could not see a change at all.
 */
export async function runPixels(open: (build: Build, scene: string) => Promise<BuildPage>, o: PixelRunOptions, log: (s: string) => void = () => undefined): Promise<PixelRunResult> {
  const shots: Record<Build, ViewShot[]> = { parent: [], candidate: [] };
  const hidden: Record<Build, boolean | null> = { parent: null, candidate: null };
  const pinned = o.clockMs !== undefined;
  let control: ThresholdDiff | null = null;
  const step = o.views > 0 ? o.sweepRad / o.views : 0;
  for (const build of BUILD_ARMS as Build[]) {
    for (const scene of o.scenes) {
      const page = await open(build, scene);
      try {
        await pinWorldLook(page, o.holdMs, o.look);
        if (pinned && (o.drivers ?? ACGL2_DRIVERS)[build] === 'acgl2') {
          const ok = await page.evaluate(HIDE_SKY_PARTICLES_JS) === true;
          hidden[build] = (hidden[build] ?? true) && ok;
          log(ok ? `[verify] ${build}: ${SKY_PARTICLES_HIDDEN_NOTE}` : `[verify] ${build}: the sky particles could NOT be hidden (the pair will be untrusted)`);
        }
        for (const name of o.pagePrep ?? []) {
          if (!Object.hasOwn(PAGE_PREPS, name)) throw new Error(`unknown page prep ${name} (${Object.keys(PAGE_PREPS).join(', ')})`);
          const got = await page.evaluate(PAGE_PREPS[name]);
          if (got !== true) throw new Error(`page prep ${name} did not apply on the ${build} page (answered ${String(got)})`);
          log(`[verify] ${build}: page prep ${name} applied`);
        }
        const probe = o.probes?.[build];
        const family = (o.drivers ?? ACGL2_DRIVERS)[build] === 'three' ? 'three' : 'acgl2';
        // the three page's emitters: hidden by default under the pinned clock (opt out with keepThreeSkyEmitters) and whenever the skyemitters probe is asked for it
        const threeHide = family === 'three' && ((pinned && !o.keepThreeSkyEmitters) || probe === 'skyemitters');
        // the three page's sky emitter hide: the FIRST application is judged strictly (hidden > 0), later ones by the hook alone; each is ANDed into hidden[build]
        let threeFirst = true;
        const applyThree = async (): Promise<void> => {
          const h = await page.evaluate(SKY_PROBES.skyemitters.three);
          const ok = threeEmittersHidden(h, threeFirst);
          hidden[build] = (hidden[build] ?? true) && ok;
          if (threeFirst) log(ok ? `[verify] ${build}: three sky emitters hidden for determinism ${String(h)}` : `[verify] ${build}: the three sky emitters could NOT be hidden (answer ${String(h)}; the pair will be untrusted)`);
          threeFirst = false;
        };
        if (threeHide) await applyThree();
        if (probe) {
          const spec = SKY_PROBES[probe];
          if (!Object.hasOwn(SKY_PROBES, probe)) throw new Error(`unknown sky probe ${probe} (${Object.keys(SKY_PROBES).join(', ')})`);
          const got = await page.evaluate(spec[(o.drivers ?? ACGL2_DRIVERS)[build] === 'three' ? 'three' : 'acgl2']);
          if (typeof got === 'string') log(`[verify] ${build}: sky probe ${probe} reports ${got}`);
          else log(`[verify] ${build}: sky probe ${probe} ${got === true ? 'applied' : 'found nothing to hide'}`);
        }
        if (o.settleMs) await page.waitForTimeout(o.settleMs);
        if (o.preloadMs) for (let v = 0; v < o.views; v++) { await page.evaluate(`window.acDebug.setPlayerYaw(${step * v})`); await page.waitForTimeout(o.preloadMs); }
        for (let v = 0; v < o.views; v++) {
          const yaw = step * v;
          await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`);
          await page.waitForTimeout(o.holdMs);
          if (threeHide) await applyThree(); // the always-on spawner makes new emitters between captures (the script also hooks the set's add): hide again before EACH capture
          else if (probe === 'skyemitters') {
            const h = await page.evaluate(SKY_PROBES.skyemitters[family]);
            hidden[build] = (hidden[build] ?? true) && h === true; // the acgl2 family: a failed hide is recorded as on the pinned path
            log(`[verify] ${build} view ${v}: skyemitters ${String(h)}`);
          }
          const capture = await captureFrame(page, o.warm, { clockMs: o.clockMs, dateMs: o.dateMs, repeatThreshold: o.repeatThreshold });
          shots[build].push({ scene, view: v, yawRad: yaw, capture });
          log(`[verify] pixels ${build} ${scene} view ${v}: ${capture.w}x${capture.h}${capture.same ? '' : ' (two renders differ)'}`);
          if (probe === 'veildump' || probe === 'skystate') log(`[verify] ${build} ${scene} view ${v}: ${probe} ${String(await page.evaluate(SKY_PROBES[probe][(o.drivers ?? ACGL2_DRIVERS)[build] === 'three' ? 'three' : 'acgl2']))}`);
        }
        if (build === PARENT && scene === o.scenes[0] && o.views > 0) {
          await page.evaluate(`window.acDebug.setPlayerYaw(${CONTROL_NUDGE_RAD})`);
          await page.waitForTimeout(o.holdMs);
          if (threeHide) await applyThree(); // the control capture too
          const nudged = await captureFrame(page, o.warm, { clockMs: o.clockMs, dateMs: o.dateMs, repeatThreshold: o.repeatThreshold });
          const first = shots.parent.find((s) => s.scene === scene && s.view === 0)!.capture;
          // Thresholded like the views: a byte-level diff of two same-login captures already differs by tens of thousands of pixels, so it saw a change in any frame and could never fail.
          control = nudged.w === first.w && nudged.h === first.h ? diffThreshold(Buffer.from(first.b64, 'base64'), Buffer.from(nudged.b64, 'base64'), first.w, first.h, o.pixelThreshold ?? DEFAULT_PIXEL_THRESHOLD) : { w: nudged.w, h: nudged.h, n: nudged.w * nudged.h, share: 1, threshold: o.pixelThreshold ?? DEFAULT_PIXEL_THRESHOLD, bbox: null, maxD: 255, curve: [] };
        }
      } finally { await page.close().catch(() => undefined); }
    }
  }
  const pairs = pairViews(shots.parent, shots.candidate);
  return { pairs, control, verdict: pixelVerdict(pairs, control, o.maxDifferingPixels), shots, skyParticlesHidden: hidden, hideProblem: skyHideProblem(pinned || Object.values(o.probes ?? {}).includes('skyemitters'), hidden) };
}

// ---- noise probe --------------------------------------------------------------------------------------------------------------------------------------------

/** The clock the pinned captures of the noise probe use: a plausible page age and a fixed wall clock, the same in every login. */
export const NOISE_PIN_CLOCK_MS = 600_000;
export const NOISE_PIN_DATE_MS = 1_800_000_000_000;

export interface NoiseRunOptions { /** Labels only (printed with each build's result). */ drivers?: Drivers; scene: string; warm: number; holdMs: number; gapS: number; settleS: number; builds?: Build[] }
export interface NoiseBuildResult { build: Build; driver: Driver; variants: CaptureVariants | null; steps: NoiseStep[]; diffs: Array<{ stem: string; ref: Uint8Array; cand: Uint8Array; w: number; h: number }> }

/**
 * Where does the A/A pixel difference come from? One login per build, one view, a fixed order of frozen captures:
 *   S0 default pins + the in-task variants (clock shifted, Math.random seeded differently, same world state),
 *   S1 `gapS` later (the world has moved on a little: animation, particles, streaming),
 *   S2 `settleS` after S1, S3 `gapS` after S2 (the same pair once the page has had time to settle: does the difference shrink?),
 *   S4 / S5 `gapS` apart with the clock and Date pinned to constants (is what remains independent of the page's clock?).
 * Every step is the difference of two captures of the SAME login, so none of it is a login difference: it bounds what the state drifting between two captures can do.
 */
export async function runNoise(open: (build: Build, scene: string) => Promise<BuildPage>, o: NoiseRunOptions, log: (s: string) => void = () => undefined, onBuild: (r: NoiseBuildResult) => void | Promise<void> = () => undefined): Promise<NoiseBuildResult[]> {
  const out: NoiseBuildResult[] = [];
  for (const build of (o.builds ?? (BUILD_ARMS as Build[]))) {
    const driver = (o.drivers ?? ACGL2_DRIVERS)[build];
    const page = await open(build, o.scene);
    try {
      await pinWorldLook(page, o.holdMs);
      await page.evaluate(`window.acDebug.setPlayerYaw(0)`);
      await page.waitForTimeout(o.holdMs);
      const pins = { clockMs: NOISE_PIN_CLOCK_MS, dateMs: NOISE_PIN_DATE_MS };
      const bytes = (c: Capture): Buffer => Buffer.from(c.b64, 'base64');
      const steps: NoiseStep[] = [], diffs: NoiseBuildResult['diffs'] = [];
      const step = (name: string, a: Capture, b: Capture, gapS: number): void => {
        const d: ThresholdDiff = diffThreshold(bytes(a), bytes(b), a.w, a.h, DEFAULT_PIXEL_THRESHOLD);
        steps.push({ name, a: 'a', b: 'b', gapS, diff: d });
        diffs.push({ stem: `noise-${build}-${name.replace(/[^A-Za-z0-9]+/g, '-')}`, ref: bytes(a), cand: bytes(b), w: a.w, h: a.h });
        log(`[verify] noise ${build} ${name}: ${d.n} px over ${DEFAULT_PIXEL_THRESHOLD}, ${d.curve[0]} px differ at all`);
      };
      const s0 = await captureFrame(page, o.warm, { variants: true });
      await page.waitForTimeout(o.gapS * 1000);
      const s1 = await captureFrame(page, o.warm);
      step('S0 to S1 (default pins)', s0, s1, o.gapS);
      await page.waitForTimeout(o.settleS * 1000);
      const s2 = await captureFrame(page, o.warm);
      await page.waitForTimeout(o.gapS * 1000);
      const s3 = await captureFrame(page, o.warm);
      step('S2 to S3 (default pins, settled)', s2, s3, o.gapS);
      const s4 = await captureFrame(page, o.warm, pins);
      await page.waitForTimeout(o.gapS * 1000);
      const s5 = await captureFrame(page, o.warm, pins);
      step('S4 to S5 (clock and Date pinned)', s4, s5, o.gapS);
      const result: NoiseBuildResult = { build, driver, variants: s0.variants ?? null, steps, diffs };
      out.push(result);
      await onBuild(result); // each build's result is delivered as soon as it is done: a later build failing or timing out must not lose it
    } finally { await page.close().catch(() => undefined); }
  }
  return out;
}

export { CANDIDATE, PARENT };
