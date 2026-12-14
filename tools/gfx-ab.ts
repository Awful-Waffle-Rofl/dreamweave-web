/**
 * gfx-ab - Enhanced Graphics measurement (Phase 0, Track 3). Per scene (Holtburg noon, Holtburg midnight, a dungeon) and per preset:
 *   1. same-frame pixel A/B against Classic: render + read pixels with classic, switch preset, render + read again in ONE page task,
 *      so nothing else moves between the reads (the method of tools/perf-render-ab.ts); max / mean channel difference and the share of
 *      pixels over a tolerance. A classic-vs-classic control row is the harness noise floor.
 *   2. frame cost: GPU time (EXT_disjoint_timer_query_webgl2 when present), CPU time inside the whole SceneManager.render() (world draw plus every pipeline pass), and the rAF
 *      interval; median and p95; presets interleaved over rounds to cancel drift; optional CDP CPU throttle and pinned render scale.
 * `--expect <table>` judges the pixel rows against an expectation table (tools/lib/gfx-ab-expect): each row names two captures of a scene
 * (a preset, `fx:<effect>`, `fx:none`, or Classic again after everything else, `classic@end`) and whether they must be identical, differ
 * (by at least a share of pixels) or are only reported. `--expect-identical` is the Phase 0 acceptance: every preset must match Classic.
 * All captures of a scene are taken in ONE page task, so nothing moves between them.
 *
 *   npx tsx tools/gfx-ab.ts --help
 * Env as tools/lib/game-session.ts: AC_URL (full URL) or AC_BASE / AC_BRIDGE / AC_ACCOUNT / AC_PASSWORD. Runs as the perf account
 * (role 'perf', tools/lib/account-lock.ts), which must be staff (the scenes use @teleloc): exit 78 prints the console command otherwise.
 * Talks to the game only through page.evaluate: window.__ac.gfx (GfxController, packages/renderer/src/dreamweave/gfx/contract.ts),
 * window.acDebug and window.__ac.sceneManager / skybox.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { adminCommand, enterWorld, REPO, redactSecrets, sessionArgs, waitFor } from './lib/game-session.ts';
import {
  AIM_CAMERA_JS, APPLY_VARIANT_JS, CAPTURE_ONE_JS, HIDE_SKY_EMITTERS_JS, assertDayGroupPin, DEBUG_DEFAULTS, END_OF_RUN_JS, MIRROR_INFO_JS, SKY_INFO_JS, WARM_PENDING_JS, warmCaptureTask, pinSceneTier, RESTORE_CLASSIC_JS, SHADOW_INFO_JS, UsageError, USAGE, requireAttachEndpoint, captureFileStem, captureOrder, captureTasks, costSummary, overallVerdict, parseArgs, pixelDiffStats, planFor, renderMarkdown, rowVerdict,
  newSceneReport, rowsForScene, runScenes, variantJs, variantSpec, warmOrder, warmVariantJs,
  type CaptureMirrorState, type CaptureSkyState, type CostSample, type DayGroupPin, type Options, type PixelDiffStats, type PlanRow, type Report, type RowResult, type SceneDef, type SceneLook, type SceneReport, type VariantSpec,
} from './lib/gfx-ab-lib.ts';
import type { GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.ts';

// tsx's keepNames wraps named functions in __name(); page code built from function source needs the shim.
(globalThis as unknown as { __name: (f: unknown) => unknown }).__name = (f) => f;

const GFX_MISSING = 'window.__ac.gfx is missing. Either this build has no Enhanced Graphics controller (GfxController, packages/renderer/src/dreamweave/gfx/contract.ts: '
  + 'run against a build with the Phase 0 pipeline/settings tracks), or the page did not expose the debug globals: window.__ac only exists behind the '
  + 'debug-globals gate (`?debug` on a URL-overrides build, or the Vite dev server).';

/** Hide every element but the world canvas (the spike's trick); the world canvas is whatever sceneManager.renderer draws into. */
const HIDE_HUD_JS = `(() => {
  const c = window.__ac && window.__ac.sceneManager && window.__ac.sceneManager.renderer && window.__ac.sceneManager.renderer.domElement;
  if (!c) return false;
  c.classList.add('dw-gfxab-world');
  let st = document.getElementById('dw-gfxab-hide');
  if (!st) { st = document.createElement('style'); st.id = 'dw-gfxab-hide'; document.head.appendChild(st); }
  st.textContent = 'body *{visibility:hidden !important} canvas.dw-gfxab-world{visibility:visible !important}';
  return true;
})()`;

const PRECHECK_JS = `(() => {
  const ac = window.__ac;
  const g = ac && ac.gfx;
  if (!g || typeof g.get !== 'function' || typeof g.setPreset !== 'function') return { ok: false, why: 'gfx' };
  if (!ac.sceneManager || !ac.sceneManager.renderer || typeof ac.sceneManager.render !== 'function') return { ok: false, why: 'sceneManager.render' };
  if (!window.acDebug || typeof window.acDebug.freezeTimeOfDay !== 'function' || typeof window.acDebug.pinDayGroup !== 'function') return { ok: false, why: 'acDebug.freezeTimeOfDay/pinDayGroup' };
  const gl = ac.sceneManager.renderer.getContext();
  const e = gl.getExtension('WEBGL_debug_renderer_info');
  return { ok: true, renderer: e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'unknown', dpr: window.devicePixelRatio,
    timer: !!gl.getExtension('EXT_disjoint_timer_query_webgl2'), dynamicRes: !!ac.sceneManager.dynamicResolution, presets: g.get() };
})()`;

/**
 * Every capture of one capture task in ONE task (frozen clock, nothing else moves): per capture, apply the variant, then captureOne
 * (CAPTURE_ONE_JS: one warm render, as a pipeline may allocate on its first frame, then render + read, re-read while the half-rate mirror
 * reused an image from before the task), with the water mirror's report (MIRROR_INFO_JS: did the mirror draw in that capture). Then the pixel stats of every row, computed in the page so the 5 MB buffers never cross the CDP pipe. `pixelDiffStats`
 * is spliced in as source. Leaves Classic with every effect off. Returns { stats, mirrors, skies, w, h } or { err } (skies: SKY_INFO_JS per capture).
 * With `keep`, the buffers stay in window.__gfxabCaps for pngJs. With `look`, every capture uses that fixed view (SceneDef.look).
 */
const capturesJs = (caps: Array<{ name: string; spec: VariantSpec }>, rows: Array<{ a: string; b: string }>, keep: boolean, look: SceneLook | null = null, hideSky = false): string => `(() => {
  const pixelDiffStats = ${pixelDiffStats.toString()};
  ${APPLY_VARIANT_JS}
  ${AIM_CAMERA_JS}
  ${CAPTURE_ONE_JS}
  ${HIDE_SKY_EMITTERS_JS}
  const ac = window.__ac; const sm = ac.sceneManager; const gl = sm.renderer.getContext(); const gfx = ac.gfx;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  let unaim = () => {}; let unhide = () => {};
  const grab = () => { sm.render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const defaults = ${JSON.stringify(DEBUG_DEFAULTS)}; const caps = ${JSON.stringify(caps)}; const rows = ${JSON.stringify(rows)}; const got = {}; const mirrors = {}; const skies = {};
  try {
    unaim = aimCamera(sm.camera, ${JSON.stringify(look)}, w, h, sm); // inside the try: the finally puts the view back even if aiming throws
    unhide = hideSkyEmitters(${hideSky ? 'true' : 'false'}); // SceneDef.skyEmitters: the one part of a frozen sky that differs between runs
    for (const c of caps) { applyVariant(gfx, c.spec, defaults); const r = captureOne(() => sm.render(), grab, () => ${MIRROR_INFO_JS}); got[c.name] = r.px; mirrors[c.name] = r.mirror; skies[c.name] = ${SKY_INFO_JS}; }
    const stats = rows.map((r) => pixelDiffStats(got[r.a], got[r.b]));
    ${keep ? 'window.__gfxabCaps = { got, w, h };' : ''}
    return { stats, mirrors, skies, w, h };
  } catch (e) { return { err: String(e && e.message || e) }; }
  finally { try { unhide(); } catch (_) {} try { unaim(); } catch (_) {} ${RESTORE_CLASSIC_JS} } // the view back, then Classic, every effect off, every debug switch back at its default
})()`;

/** One kept capture as a PNG data URL (readPixels is bottom-up; the canvas is flipped to match what the screen shows). */
const pngJs = (name: string): string => `(() => {
  const k = window.__gfxabCaps; const px = k.got[${JSON.stringify(name)}]; const w = k.w, h = k.h;
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'); const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) img.data.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
})()`;

/**
 * Installs the frame recorder: wraps renderer.render (world scene only, never nested) with CPU timing and a GPU timer query, and runs a rAF
 * counter. window.__gfxab.run(n) resolves with per-frame arrays once n frames have passed and the queries have drained.
 */
/** The saturated-GPU measurement per capture and round: batches of back-to-back renders (see CostSample.busyGpuMs). */
const BUSY_BATCHES = 5;
const BUSY_RENDERS = 60;

const INSTALL_RECORDER_JS = `(() => {
  const ac = window.__ac; const sm = ac.sceneManager; const gl = sm.renderer.getContext();
  if (window.__gfxab) return true;
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const st = { on: false, cur: -1, cpu: [], gpu: [], pending: [], depth: 0 };
  // Time the WHOLE sm.render() (scene pass plus every pipeline pass: composite, AO, bloom ...), not renderer.render, so effect cost counts.
  // One TIME_ELAPSED query may be active at a time, so a nested sm.render() (depth > 0) is just passed through.
  const hadOwn = Object.prototype.hasOwnProperty.call(sm, 'render');
  const orig = sm.render;
  sm.render = function (...args) {
    if (!st.on || st.depth > 0) return orig.apply(this, args);
    st.depth++;
    let q = null;
    if (ext) { try { q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q); } catch (_) { q = null; } }
    const t0 = performance.now();
    try { return orig.apply(this, args); }
    finally {
      const dt = performance.now() - t0;
      if (q) { try { gl.endQuery(ext.TIME_ELAPSED_EXT); st.pending.push({ q, f: st.cur }); } catch (_) {} }
      if (st.cur >= 0) st.cpu[st.cur] = (st.cpu[st.cur] || 0) + dt;
      st.depth--;
    }
  };
  const drain = () => {
    if (!ext) return;
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
    st.pending = st.pending.filter((p) => {
      if (!gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) return true;
      if (!disjoint && p.f >= 0) st.gpu[p.f] = (st.gpu[p.f] || 0) + gl.getQueryParameter(p.q, gl.QUERY_RESULT) / 1e6;
      gl.deleteQuery(p.q); return false;
    });
  };
  window.__gfxab = {
    hasTimer: !!ext,
    // Saturated GPU time: n back-to-back sm.render() calls (no rAF, so no vsync wait) under ONE timer query, per render. Returns
    // null without the timer or on a disjoint result. Resolves once the query lands.
    busy(n) {
      if (!ext) return Promise.resolve(null);
      for (let i = 0; i < 10; i++) orig.call(sm);
      const q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
      for (let i = 0; i < n; i++) orig.call(sm);
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      return new Promise((resolve) => {
        const poll = (left) => {
          if (gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) {
            const ok = !gl.getParameter(ext.GPU_DISJOINT_EXT);
            const ms = ok ? gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6 / n : null;
            gl.deleteQuery(q); resolve(ms);
          } else if (left <= 0) { gl.deleteQuery(q); resolve(null); }
          else requestAnimationFrame(() => poll(left - 1));
        };
        requestAnimationFrame(() => poll(300));
      });
    },
    restore() { if (hadOwn) sm.render = orig; else delete sm.render; },
    run(n) {
      return new Promise((resolve) => {
        st.cpu = []; st.gpu = []; st.pending = []; st.cur = -1; st.on = true;
        const frameMs = []; let last = null; let count = 0;
        const tick = (t) => {
          if (last !== null) { frameMs.push(t - last); st.cur = count; count++; }
          last = t;
          drain();
          if (count >= n) {
            st.on = false;
            const wait = (left) => { drain(); if (st.pending.length === 0 || left <= 0) {
              resolve({ frameMs, renderCpuMs: st.cpu.filter((x) => x > 0), gpuMs: st.gpu.filter((x) => x > 0), unresolved: st.pending.length }); }
              else setTimeout(() => wait(left - 1), 50); };
            wait(60);
          } else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    },
  };
  return true;
})()`;

/** Pin the world buffer to `scale` x devicePixelRatio. Dynamic resolution is off under automation, so nothing fights it. */
const pinScaleJs = (scale: number | null): string => `(() => {
  const sm = window.__ac.sceneManager; const r = sm.renderer; const c = r.domElement;
  if (window.__gfxabDpr === undefined) window.__gfxabDpr = r.getPixelRatio();
  if (sm.dynamicResolution) return { ok: false, why: 'dynamic resolution is active (page loaded with ?renderAdapt=1): it would override the pin' };
  const ratio = ${scale === null ? 'window.__gfxabDpr' : `window.__gfxabDpr * ${scale}`};
  r.setPixelRatio(ratio);
  sm.resize(c.clientWidth, c.clientHeight);
  return { ok: true, ratio: r.getPixelRatio(), buffer: [r.getContext().drawingBufferWidth, r.getContext().drawingBufferHeight] };
})()`;

const log = (m: string): void => console.error(`[gfx-ab] ${m}`);

function originOf(url: string): string {
  try { return new URL(url).origin; } catch { return 'unknown'; }
}

async function teleportTo(page: Page, scene: { teleport: string }, settleMs: number): Promise<void> {
  const before = (await page.evaluate('window.acDebug.collisionState()')) as { x: number; z: number };
  await adminCommand(page, scene.teleport);
  // The position jumps when the teleport lands; poll for it (a teleport to where we already stand never moves, hence the cap).
  const moved = await waitFor(page, `(() => { const c = window.acDebug.collisionState(); return !!c && c.x > 0 && (Math.abs(c.x - ${before.x}) > 5 || Math.abs(c.z - ${before.z}) > 5); })()`, { timeoutMs: 30_000, pollMs: 500, reloadEveryMs: 0 });
  if (!moved) log('position did not change after the teleport (already there?); settling anyway');
  await page.waitForTimeout(settleMs);
}

/** Weather off, the day group pinned (SceneDef.dayGroup, else the first group named Sunny), the clock frozen. Returns the pin result (its `name` is the group the sky now has). */
async function freezeWorld(page: Page, sc: SceneDef): Promise<DayGroupPin> {
  await page.evaluate(`window.__ac.skybox.setWeatherEnabled(false)`);
  const which = sc.dayGroup ?? 'Sunny';
  const pin = (await page.evaluate(`window.acDebug.pinDayGroup(${JSON.stringify(which)})`)) as DayGroupPin | null;
  assertDayGroupPin(pin, sc);
  log(`  day group ${pin.index} "${pin.name}"`);
  await page.evaluate(`window.acDebug.freezeTimeOfDay(${sc.timeOfDay})`);
  return pin;
}

async function main(): Promise<number> {
  const opts: Options = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(USAGE); return 0; }
  requireAttachEndpoint(opts, sessionArgs().attach); // before any browser launch or account claim
  const scenes = runScenes(opts.expect).filter((s) => opts.scenes.includes(s.name));
  const plan = planFor(opts.expect, opts.presets);
  const criteria = { maxDiff: opts.identicalMaxDiff, pctWithin: opts.identicalPct };
  for (const sc of scenes) captureOrder(rowsForScene(plan.rows, sc.name)); // a bad capture name in a table fails before the browser opens

  let browser: Browser | null = null;
  let page: Page | null = null;
  let throttled = false;
  const cleanup = async (): Promise<void> => {
    if (page && throttled) {
      try { const cdp = await page.context().newCDPSession(page); await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }); } catch { /* browser gone */ }
    }
    // With --attach, browser.close() only disconnects: the page this run opened would stay open in the user's browser as a full,
    // unthrottled game client, logging into the same account and rendering on the same GPU as every later run (10 were found
    // open after a day of runs, hanging the browser and skewing every frame-cost number). Close it explicitly.
    // Every debug switch back to its shipped value first (best effort: the page may already be gone).
    if (page) await page.evaluate(END_OF_RUN_JS).catch(() => {});
    if (page) await page.close().catch(() => {});
    page = null;
    if (browser) await browser.close().catch(() => {});
    browser = null;
  };
  const onSignal = (): void => { void cleanup().finally(() => process.exit(130)); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const entered = await enterWorld({ ...sessionArgs(), gpu: opts.gpu, timing: !opts.skipCost, viewport: opts.viewport ?? undefined, timeoutMs: 420_000, settleMs: 5000, createCharacter: process.env.CHAR, role: 'perf', needsStaff: true });
    browser = entered.browser;
    page = entered.page;
    const pre = (await page.evaluate(PRECHECK_JS)) as { ok: boolean; why?: string; renderer: string; dpr: number; timer: boolean; dynamicRes: boolean };
    if (!pre.ok) throw new Error(pre.why === 'gfx' ? GFX_MISSING : `the page lacks ${pre.why}`);
    log(`in world; renderer ${pre.renderer}; GPU timer ${pre.timer ? 'available' : 'NOT available (GPU ms will read n/a)'}`);
    if (pre.dynamicRes && opts.scale !== null) throw new Error('--scale cannot pin: dynamic resolution is active (the page was loaded with ?renderAdapt=1)');
    await page.evaluate(variantJs(variantSpec('classic')));
    if (!opts.keepHud) await page.evaluate(HIDE_HUD_JS);
    // An attached browser keeps its own window: viewportSize() is null there, so ask the page.
    const vp = page.viewportSize() ?? (await page.evaluate('({ width: window.innerWidth, height: window.innerHeight })')) as { width: number; height: number };

    const report: Report = {
      tool: 'gfx-ab', schema: 2, label: opts.label, utc: new Date().toISOString(), origin: originOf(entered.url),
      renderer: pre.renderer, viewport: vp, devicePixelRatio: pre.dpr,
      options: { frames: opts.frames, rounds: opts.rounds, presets: opts.presets, throttle: opts.throttle, scale: opts.scale,
        expect: opts.expect, identicalMaxDiff: opts.identicalMaxDiff, identicalPct: opts.identicalPct, hudHidden: !opts.keepHud, png: opts.png },
      pinnedPixelRatio: null, scenes: [], verdict: { expect: opts.expect, pass: true, failures: [] },
    };
    const outDir = join(REPO, 'verification', 'gfx-ab');

    // Teleport once per place; the two Holtburg scenes share one.
    let here = '';
    for (const sc of scenes) {
      if (here !== sc.teleport) { log(`teleport: ${sc.name}`); await teleportTo(page, sc, opts.settleMs); here = sc.teleport; }
      const pin = await freezeWorld(page, sc);
      // SceneDef.textureTier: the tier's option rows, the restream and any HiFi DAT mount waited out before any warm.
      const pg = page;
      const tierPage = { evaluate: (js: string) => pg.evaluate(js), waitFor: (js: string) => waitFor(pg, js, { timeoutMs: 180_000, pollMs: 1000, reloadEveryMs: 0 }) };
      if (!(await pinSceneTier(tierPage, sc))) throw new Error(`${sc.name}: texture tier ${sc.textureTier} did not settle in 180 s`);
      if (sc.textureTier) log(`  texture tier ${sc.textureTier}`);
      await page.waitForTimeout(2500); // sky / lighting settle after the freeze
      const rep: SceneReport = newSceneReport(sc, pin);

      if (!opts.skipAb) {
        const rows: PlanRow[] = rowsForScene(plan.rows, sc.name);
        const results: RowResult[] = new Array(rows.length);
        const captures: CaptureMirrorState[] = [];
        // One synchronous task per mirror key (captureTasks): the High water mirror only draws in a task entered straight from its own
        // live warm, so each key's mirror captures lead their own task. Without a mirror capture this is the one task it always was.
        const tasks = captureTasks(rows);
        for (let ti = 0; ti < tasks.length; ti++) {
          const task = tasks[ti];
          const taskRows = task.rows.map((i) => rows[i]);
          // Warm until ready: a feature that builds asynchronously (the Veil's bake, the mirror's program compiles) must be ready before
          // the one-task capture, or the capture would take the frame before it. Each variant once, until nothing is pending; the lead
          // LAST, and then straight into the task (a switch through Classic would destroy the mirror the warm just readied). Each warm
          // frame is aimed along the scene's look, as the capture is: the mirror's visibility gate compiles nothing for a view without water.
          const pg = page;
          await warmCaptureTask({ evaluate: (js) => pg.evaluate(js), waitFor: (js) => waitFor(pg, js, { timeoutMs: 60_000, pollMs: 250, reloadEveryMs: 0 }) }, warmOrder(task), sc.look ?? null, sc.name);
          if (task.lead.length === 0) await page.evaluate(variantJs(variantSpec('classic')));
          const r = (await page.evaluate(capturesJs(task.order.map((name) => ({ name, spec: variantSpec(name) })), taskRows.map((x) => ({ a: x.a, b: x.b })), opts.png, sc.look ?? null, sc.skyEmitters === 'hidden'))) as { stats?: PixelDiffStats[]; mirrors?: Record<string, CaptureMirrorState['mirror']>; skies?: Record<string, CaptureSkyState | null>; err?: string };
          if (!r.stats) throw new Error(`${sc.name}: ${r.err ?? 'no result'}`);
          for (const name of task.order) captures.push({ task: ti, name, mirror: r.mirrors?.[name] ?? null, sky: r.skies?.[name] ?? null });
          task.rows.forEach((ri, k) => { results[ri] = rowVerdict(rows[ri], r.stats![k], criteria); });
          if (opts.png) {
            const dir = join(outDir, opts.label);
            mkdirSync(dir, { recursive: true });
            // A capture taken in several tasks gets one file per task (the first task keeps the plain name).
            const file = (c: string): string => `${sc.name}--${captureFileStem(c)}${ti > 0 ? `--t${ti}` : ''}.png`;
            for (const c of task.order) {
              const url = (await page.evaluate(pngJs(c))) as string;
              writeFileSync(join(dir, file(c)), Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
            }
            await page.evaluate('delete window.__gfxabCaps');
            for (const ri of task.rows) { results[ri].aFile = `${opts.label}/${file(rows[ri].a)}`; results[ri].bFile = `${opts.label}/${file(rows[ri].b)}`; }
          }
          for (const c of captures.filter((x) => x.task === ti && x.mirror?.reason === 'compiling')) log(`${sc.name}: WARNING ${c.name} drew no mirror (still compiling inside capture task ${ti})`);
        }
        rep.rows = results;
        rep.captures = captures;
        log(`${sc.name}: A/B done (${results.length} rows, ${tasks.length} capture task${tasks.length === 1 ? '' : 's'}, ${captures.length} captures)`);
      }

      if (!opts.skipCost) {
        await page.evaluate(INSTALL_RECORDER_JS);
        if (opts.scale !== null) {
          const pin = (await page.evaluate(pinScaleJs(opts.scale))) as { ok: boolean; why?: string; ratio?: number; buffer?: number[] };
          if (!pin.ok) throw new Error(`--scale: ${pin.why}`);
          report.pinnedPixelRatio = pin.ratio ?? null;
          await page.waitForTimeout(1500);
        }
        if (opts.throttle !== null) {
          const cdp = await page.context().newCDPSession(page);
          await cdp.send('Emulation.setCPUThrottlingRate', { rate: opts.throttle });
          throttled = true;
        }
        const perRound = Math.ceil(opts.frames / opts.rounds);
        const costCaps: string[] = opts.costVariants ?? opts.presets;
        const samples: Record<string, CostSample[]> = Object.fromEntries(costCaps.map((p) => [p, [] as CostSample[]]));
        for (let round = 0; round < opts.rounds; round++) {
          for (const p of costCaps) {
            // The preset AND its full effect vector: an earlier capture left overrides in force that a bare setPreset would keep.
            const spec = variantSpec(p);
            // The first render after the switch is timed in the same task (warmMs: the compile-time stand-in).
            const sw = (await page.evaluate(warmVariantJs(spec))) as { active: GfxPreset; warmMs: number };
            if (sw.active !== spec.preset) throw new Error(`${sc.name}: ${p}: preset ${spec.preset} did not become active (active is ${sw.active})`);
            await page.waitForTimeout(1500); // pipeline / program warm-up after a switch
            // and until nothing builds asynchronously any more (the mirror's program compiles: it draws nothing until they resolve)
            if (!(await waitFor(page, WARM_PENDING_JS, { timeoutMs: 60_000, pollMs: 250, reloadEveryMs: 0 }))) throw new Error(`${sc.name}: ${p} still pending after 60 s`);
            const s = (await page.evaluate(`window.__gfxab.run(${perRound})`)) as CostSample & { unresolved: number };
            const busy: number[] = [];
            for (let b = 0; b < BUSY_BATCHES; b++) {
              const ms = (await page.evaluate(`window.__gfxab.busy(${BUSY_RENDERS})`)) as number | null;
              if (ms !== null) busy.push(ms);
            }
            const shadowInfo = (await page.evaluate(SHADOW_INFO_JS)) as unknown;
            samples[p].push({ ...s, busyGpuMs: busy, warmMs: sw.warmMs, ...(shadowInfo !== null ? { shadowInfo } : {}) });
          }
          log(`${sc.name}: cost round ${round + 1}/${opts.rounds}`);
        }
        await page.evaluate(variantJs(variantSpec('classic')));
        for (const p of costCaps) rep.cost[p] = costSummary(samples[p]);
        if (throttled) {
          const cdp = await page.context().newCDPSession(page);
          await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
          throttled = false;
        }
        if (opts.scale !== null) await page.evaluate(pinScaleJs(null));
      }
      report.scenes.push(rep);
    }

    report.verdict = overallVerdict(report.scenes, opts.expect);
    mkdirSync(outDir, { recursive: true });
    const file = join(outDir, `${opts.label}.json`);
    writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
    console.log(renderMarkdown(report));
    console.log(`\nreport: ${file}`);
    return opts.expect && !report.verdict.pass ? 3 : 0;
  } finally {
    await cleanup();
  }
}

main().then((code) => process.exit(code), (e) => {
  if (e instanceof UsageError) { console.error(`gfx-ab: ${e.message}\n\n${USAGE}`); process.exit(2); }
  console.error(redactSecrets(e instanceof Error ? e.stack ?? e.message : String(e)));
  process.exit(1);
});
