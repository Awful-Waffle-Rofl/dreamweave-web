/**
 * gfx-ab - Enhanced Graphics measurement on the acgl2 frame. Two modes:
 *
 *   cost (default)  per-effect frame COST: for each effect key, on versus off with every other effect off, interleaved chunks of the game loop's own frame,
 *                   CPU and total per frame (sync proxy = total - CPU, a GPU proxy), median and p95, at the standard perf-lab scenes, through sim. One
 *                   PR-body-ready line per scene and key. Positive and negative controls (--expect-diff, --expect-none). The logic is tools/lib/gfx-ab-cost.ts.
 *                     bash tools/acgl2-live-twin.sh npx tsx tools/gfx-ab.ts --scenes eastham-square-night --effects lights --expect-diff lights@eastham-square-night
 *   --mode chain    the post chain's fixed cost (V0): arms none (grade inline, chain off) vs depth (chain on, RGBA16F, separate grade, resolved depth), paired; CPU, total and GPU timer. See tools/lib/chain-tax.ts.
 *   --mode ab       the same-frame pixel A/B against Classic, judged against an expectation table (tools/lib/gfx-ab-expect): each row names two captures of
 *                   a scene (a preset, `fx:<effect>`, `fx:none`, or Classic again after everything else, `classic@end`) and whether they must be identical,
 *                   differ (by at least a share of pixels) or are only reported. `--expect-identical` is the Phase 0 acceptance: every preset must match
 *                   Classic. All captures of a scene are taken in ONE page task, so nothing moves between them.
 *
 *   npx tsx tools/gfx-ab.ts --help
 * Env as tools/lib/game-session.ts: AC_URL (full URL) or AC_BASE / AC_BRIDGE / AC_ACCOUNT / AC_PASSWORD. Both modes run as the perf account
 * (role 'perf', tools/lib/account-lock.ts), which must be staff (the scenes use @teleloc): exit 78 prints the console command otherwise.
 * Talks to the game only through page.evaluate: window.__ac.gfx (GfxController, packages/renderer/src/dreamweave/gfx/contract.ts),
 * window.acDebug and window.__ac.sceneManager / skybox.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { adminCommand, enterWorld, REPO, redactSecrets, sessionArgs, waitFor } from './lib/game-session.ts';
import {
  AIM_CAMERA_JS, APPLY_VARIANT_JS, HIDE_SKY_EMITTERS_JS, assertDayGroupPin, DEBUG_DEFAULTS, END_OF_RUN_JS, WARM_PENDING_JS, warmCaptureTask, pinSceneTier, RESTORE_CLASSIC_JS, UsageError, USAGE, requireAttachEndpoint, captureFileStem, captureOrder, overallVerdict, parseArgs, pixelDiffStats, planFor, renderMarkdown, rowVerdict,
  newSceneReport, rowsForScene, runScenes, variantJs, variantSpec, warmOrder,
  type DayGroupPin, type Options, type PixelDiffStats, type PlanRow, type Report, type RowResult, type SceneDef, type SceneLook, type SceneReport, type VariantSpec,
} from './lib/gfx-ab-lib.ts';
import { LIVE_VIEWPORT, ablateGameUrl, defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText, needsLocalOnly, type PerfScenario } from './lib/perf-scenario.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { driverReadiness } from './lib/acgl2-reference-lib.ts';
import { HIDE_SKY_PARTICLES_JS, type BuildPage } from './lib/acgl2-verify-run.ts';
import { CHAIN_ARMS, formatChainScene, parseArms, runChainTax, type ChainArm, type ChainSceneResult } from './lib/chain-tax.ts';
import type { GfxEffects, GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { BufferSizeError, GPU_USAGE, GpuUsageError, DRAWING_BUFFER_JS, bufferProblem, checkOf, formatGpuScene, parseGpuArgs, runGpuScene, runLiveWindows, summarize, variantsOf, type BufferReading, type GpuSceneResult } from './lib/gfx-ab-gpu.ts';
import { COST_USAGE, CostUsageError, readEffectsJs, costExitCode, runCostScenes, formatCostReport, parseCostArgs, waitFxSettled, preparePresetJs, runKeyCost, measureRefreshPeriod, type CostResult, type CostRun } from './lib/gfx-ab-cost.ts';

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
  return { ok: true, renderer: e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'unknown', dpr: window.devicePixelRatio, presets: g.get() };
})()`;

/**
 * Every capture of one capture task in ONE task (frozen clock, nothing else moves): per capture, apply the variant, then captureOne
 * (one warm render, as a pipeline may allocate on its first frame, then render + read). Then the pixel stats of every row, computed in the page so the 5 MB buffers never cross the CDP pipe. `pixelDiffStats`
 * is spliced in as source. Leaves Classic with every effect off. Returns { stats, w, h } or { err }.
 * With `keep`, the buffers stay in window.__gfxabCaps for pngJs. With `look`, every capture uses that fixed view (SceneDef.look).
 */
const capturesJs = (caps: Array<{ name: string; spec: VariantSpec }>, rows: Array<{ a: string; b: string }>, keep: boolean, look: SceneLook | null = null, hideSky = false): string => `(() => {
  const pixelDiffStats = ${pixelDiffStats.toString()};
  ${APPLY_VARIANT_JS}
  ${AIM_CAMERA_JS}
  ${HIDE_SKY_EMITTERS_JS}
  const ac = window.__ac; const sm = ac.sceneManager; const gl = sm.renderer.getContext(); const gfx = ac.gfx;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  let unaim = () => {}; let unhide = () => {};
  const grab = () => { sm.render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const defaults = ${JSON.stringify(DEBUG_DEFAULTS)}; const caps = ${JSON.stringify(caps)}; const rows = ${JSON.stringify(rows)}; const got = {};
  try {
    unaim = aimCamera(${JSON.stringify(look)}, w, h, sm); // inside the try: the finally puts the view back even if aiming throws
    unhide = hideSkyEmitters(${hideSky ? 'true' : 'false'}); // SceneDef.skyEmitters: the one part of a frozen sky that differs between runs
    for (const c of caps) { applyVariant(gfx, c.spec, defaults); sm.render(); got[c.name] = grab(); } // one warm render (a pipeline may allocate on its first frame), then the capture
    const stats = rows.map((r) => pixelDiffStats(got[r.a], got[r.b]));
    ${keep ? 'window.__gfxabCaps = { got, w, h };' : ''}
    return { stats, w, h };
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

async function mainAb(argv: string[]): Promise<number> {
  const opts: Options = parseArgs(argv);
  if (opts.help) { console.log(USAGE); return 0; }
  requireAttachEndpoint(opts, sessionArgs().attach); // before any browser launch or account claim
  const scenes = runScenes(opts.expect).filter((s) => opts.scenes.includes(s.name));
  const plan = planFor(opts.expect, opts.presets);
  const criteria = { maxDiff: opts.identicalMaxDiff, pctWithin: opts.identicalPct };
  for (const sc of scenes) captureOrder(rowsForScene(plan.rows, sc.name)); // a bad capture name in a table fails before the browser opens

  let browser: Browser | null = null;
  let page: Page | null = null;
  const cleanup = async (): Promise<void> => {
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
    const entered = await enterWorld({ ...sessionArgs(), gpu: opts.gpu, timing: false, viewport: opts.viewport ?? undefined, timeoutMs: 420_000, settleMs: 5000, createCharacter: process.env.CHAR, role: 'perf', needsStaff: true });
    browser = entered.browser;
    page = entered.page;
    const pre = (await page.evaluate(PRECHECK_JS)) as { ok: boolean; why?: string; renderer: string; dpr: number };
    if (!pre.ok) throw new Error(pre.why === 'gfx' ? GFX_MISSING : `the page lacks ${pre.why}`);
    log(`in world; renderer ${pre.renderer}`);
    await page.evaluate(variantJs(variantSpec('classic')));
    if (!opts.keepHud) await page.evaluate(HIDE_HUD_JS);
    // An attached browser keeps its own window: viewportSize() is null there, so ask the page.
    const vp = page.viewportSize() ?? (await page.evaluate('({ width: window.innerWidth, height: window.innerHeight })')) as { width: number; height: number };

    const report: Report = {
      tool: 'gfx-ab', schema: 3, label: opts.label, utc: new Date().toISOString(), origin: originOf(entered.url),
      renderer: pre.renderer, viewport: vp, devicePixelRatio: pre.dpr,
      options: { presets: opts.presets,
        expect: opts.expect, identicalMaxDiff: opts.identicalMaxDiff, identicalPct: opts.identicalPct, hudHidden: !opts.keepHud, png: opts.png },
      scenes: [], verdict: { expect: opts.expect, pass: true, failures: [] },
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

      {
        const rows: PlanRow[] = rowsForScene(plan.rows, sc.name);
        const results: RowResult[] = new Array(rows.length);
        const order = captureOrder(rows);
        // Warm until ready: a feature that builds asynchronously (the Veil's bake) must be ready before the one-task capture, or the capture would take
        // the frame before it. Each variant once, until nothing is pending. Each warm frame is aimed along the scene's look, as the capture is.
        const pg = page;
        await warmCaptureTask({ evaluate: (js) => pg.evaluate(js), waitFor: (js) => waitFor(pg, js, { timeoutMs: 60_000, pollMs: 250, reloadEveryMs: 0 }) }, warmOrder(order), sc.look ?? null, sc.name);
        await page.evaluate(variantJs(variantSpec('classic')));
        const r = (await page.evaluate(capturesJs(order.map((name) => ({ name, spec: variantSpec(name) })), rows.map((x) => ({ a: x.a, b: x.b })), opts.png, sc.look ?? null, sc.skyEmitters === 'hidden'))) as { stats?: PixelDiffStats[]; err?: string };
        if (!r.stats) throw new Error(`${sc.name}: ${r.err ?? 'no result'}`);
        rows.forEach((row, ri) => { results[ri] = rowVerdict(row, r.stats![ri], criteria); });
        if (opts.png) {
          const dir = join(outDir, opts.label);
          mkdirSync(dir, { recursive: true });
          const file = (c: string): string => `${sc.name}--${captureFileStem(c)}.png`;
          for (const c of order) {
            const url = (await page.evaluate(pngJs(c))) as string;
            writeFileSync(join(dir, file(c)), Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
          }
          await page.evaluate('delete window.__gfxabCaps');
          rows.forEach((row, ri) => { results[ri].aFile = `${opts.label}/${file(row.a)}`; results[ri].bFile = `${opts.label}/${file(row.b)}`; });
        }
        rep.rows = results;
        log(`${sc.name}: A/B done (${results.length} rows, ${order.length} captures)`);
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

/** What a scene needs to open: the argv (the perf-lab session args), the deps, the logger, the drawing buffer to run at (null = the lab canvas) and the preset put in force. */
interface OpenSceneOptions { argv: string[]; deps: ReturnType<typeof defaultDeps>; logR: (m: string) => void; viewport: { width: number; height: number } | null; preset: GfxPreset; /** Chain mode (V0): the window to open at when it is not the checked drawing buffer (the chain tax reads the buffer back itself, so `viewport` stays null and no size is enforced). */ enterAt?: { width: number; height: number } }

/** Log in, go to the scene with its pins, wait the login effect out, install the twin, build acgl2, and put the preset in force; the page comes back ready for chunks. Throws (after closing the page) when the drawing buffer is not the requested size. */
async function openSceneOn(scenario: PerfScenario, oo: OpenSceneOptions): Promise<{ bp: BuildPage; refreshMs: number | null }> {
  const { argv, deps, logR } = oo;
  {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.AC_URL;
    const url = await ablateGameUrl(scenario.pins, env, argv);
    const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
    const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'gfx-ab', needsStaff: true, timing: true, viewport: oo.enterAt ?? oo.viewport ?? LIVE_VIEWPORT, ...sessionArgs() });
    closeOwnPageWithBrowser(browser, page);
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    let refreshMs: number | null = null;
    const bp: BuildPage = { ...pp, front: async () => { await page.bringToFront().catch(() => undefined); }, close: async () => { await page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); await browser.close().catch(() => undefined); } };
    try {
      const went = await deps.goto(pp, scenario);
      if (!went.arrived || !went.report || !went.report.held) throw new Error(`${scenario.name}: ${gotoFailureText(went)}`);
      await page.waitForTimeout(8000);
      // The display refresh period, measured once per scene BEFORE the twin is installed (the twin swaps requestAnimationFrame during a chunk): the vsync guard compares totals with it.
      await page.bringToFront().catch(() => undefined);
      refreshMs = await measureRefreshPeriod(bp);
      logR(`[gfx-ab] ${scenario.name}: ${refreshMs === null ? 'refresh unknown (too few animation frames arrived): the vsync lock check cannot run' : `measured refresh period ${refreshMs.toFixed(2)} ms`}`);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) throw new Error(`${scenario.name}: ${inst.why}`);
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) throw new Error(`${scenario.name}: game loop not found`);
      driverReadiness('acgl2', await prebuildAcgl2(pp, logR));
      const fx = await waitFxSettled(bp, Date.now);
      logR(`[gfx-ab] ${scenario.name}: effects ${fx.settled ? 'settled' : 'NOT settled'} after ${(fx.waitedMs / 1000).toFixed(0)} s (${fx.why})`);
      if (!fx.settled) logR(`[gfx-ab] WARNING ${scenario.name}: ${fx.why}`);
      if (await page.evaluate(HIDE_SKY_PARTICLES_JS) !== true) logR(`[gfx-ab] ${scenario.name}: no acgl2 sky particles to hide (indoor scene, or none built)`);
      const prep = await page.evaluate(preparePresetJs(oo.preset)) as { ok: boolean; why?: string };
      if (!prep.ok) throw new Error(`${scenario.name}: ${prep.why}`);
      // The drawing buffer the frames are drawn into, read back from the page: a requested size the game did not follow (a render-scale cap, a window it could not take) would put every number at another resolution.
      const buf = await page.evaluate(DRAWING_BUFFER_JS) as BufferReading | null;
      logR(`[gfx-ab] ${scenario.name}: drawing buffer ${buf ? `${buf.w}x${buf.h} (window ${buf.inner.join('x')}, devicePixelRatio ${buf.dpr})` : 'unknown'}`);
      const bad = bufferProblem(buf, oo.viewport);
      if (bad !== null) throw new BufferSizeError(`${scenario.name}: ${bad}`);
    } catch (e) { await bp.close(); throw e; }
    return { bp, refreshMs };
  }
}

/**
 * Cost mode: per scene, one login (a sim job for each scene keeps a lost job to one scene), the scenario's own pins applied by goto (preset, tier rows, day group, clock,
 * sky emitters, camera), the acgl2 sky particles hidden (they step in real time and would add noise to a frozen frame), then every key in turn through runKeyCost.
 */
async function mainCost(argv: string[], chain: { arms: ChainArm[]; viewport: { width: number; height: number } } | null = null): Promise<number> {
  const o = parseCostArgs(argv);
  if (o.help) { console.log(COST_USAGE); return 0; }
  const logR = (m: string): void => console.error(redactAll(m));
  const base = process.env.AC_BASE;
  if (!base) { logR('[gfx-ab] AC_BASE is not set: run this through tools/acgl2-live-twin.sh (it serves this tree) inside a sim job'); return 2; }
  const deps = defaultDeps(logR, { argv, attended: false });
  const scenarios: PerfScenario[] = [];
  try { for (const n of o.scenes) scenarios.push(deps.loadScenario(n)); } catch (e) { logR(`[gfx-ab] ${(e as Error).message}`); return 2; }
  if (scenarios.some((sc) => needsLocalOnly(sc))) { logR('[gfx-ab] a scenario that spawns a crowd or runs prep is refused'); return 2; }
  const startedAt = Date.now();
  const deadline = startedAt + o.budgetMin * 60_000;
  const dir = join(o.runsDir, o.label);
  mkdirSync(dir, { recursive: true });

  const openScene = (scenario: PerfScenario): Promise<{ bp: BuildPage; refreshMs: number | null }> => openSceneOn(scenario, { argv, deps, logR, viewport: chain ? null : o.viewport, enterAt: chain ? chain.viewport : undefined, preset: o.preset });

  return deps.runLive(async () => {
    const run: CostRun = { results: [] as CostResult[], stopped: null };
    const chainResults: ChainSceneResult[] = [];
    try {
      if (chain) {
        for (const sc of scenarios) {
          if (run.stopped) break;
          logR(`[gfx-ab] scene ${sc.name}`);
          const { bp: page, refreshMs } = await openScene(sc);
          try {
            const vp = await page.evaluate('({ w: window.innerWidth, h: window.innerHeight, bw: window.__ac.sceneManager.renderer.getContext().drawingBufferWidth, bh: window.__ac.sceneManager.renderer.getContext().drawingBufferHeight })') as { w: number; h: number; bw: number; bh: number };
            const cr = await runChainTax(page, sc.name, { arms: chain.arms, reps: o.reps, chunk: o.chunk, warm: o.warm, liveTime: o.liveTime }, deadline, Date.now, logR);
            cr.viewport = { w: vp.bw, h: vp.bh };
            chainResults.push(cr);
            writeFileSync(join(dir, `chain-tax-${sc.name}.json`), JSON.stringify({ tool: 'gfx-ab', mode: 'chain', schema: 1, label: o.label, at: new Date().toISOString(), preset: o.preset, results: [cr] }) + '\n'); // one file per scene: a lost job keeps what it finished
            logR(`[gfx-ab] ${sc.name}: chain tax done (drawing buffer ${vp.bw}x${vp.bh}, window ${vp.w}x${vp.h}, refresh ${refreshMs === null ? 'unknown' : refreshMs.toFixed(2)} ms)`);
            if (cr.stopped) run.stopped = cr.stopped;
          } finally { await page.close().catch(() => undefined); }
        }
      } else {
        const byName = new Map(scenarios.map((sc) => [sc.name, sc]));
        await runCostScenes(run, scenarios.map((sc) => sc.name), o.keys, o, (name) => openScene(byName.get(name)!), deadline, Date.now, logR);
      }
    } finally { await deps.closeOwnPages(); }
    if (chain) {
      console.log(chainResults.map(formatChainScene).join('\n\n'));
      writeFileSync(join(dir, 'chain-tax.json'), JSON.stringify({ tool: 'gfx-ab', mode: 'chain', schema: 1, label: o.label, at: new Date().toISOString(), preset: o.preset, results: chainResults }) + '\n');
      return run.stopped ? 3 : 0;
    }
    const text = formatCostReport(run, o);
    console.log(text);
    writeFileSync(join(dir, 'gfx-ab-cost.json'), JSON.stringify({ tool: 'gfx-ab', mode: 'cost', schema: 1, label: o.label, at: new Date().toISOString(), options: { ...o, expectations: o.expectations }, stopped: run.stopped, results: run.results }) + '\n');
    return costExitCode(run, o);
  });
}

/**
 * Gpu mode: per scene, one login, then the preset as shipped (and with `--check` the validation arms and the live windows) timed per pass on the GPU. Writes
 * <runs-dir>/<label>/gfx-ab-gpu.json and prints the report. Exit 3 when the run stopped early, the drawing buffer was not the requested size, or a check failed.
 */
async function mainGpu(argv: string[]): Promise<number> {
  const o = parseGpuArgs(argv);
  if (o.help) { console.log(GPU_USAGE); return 0; }
  const logR = (m: string): void => console.error(redactAll(m));
  if (!process.env.AC_BASE) { logR('[gfx-ab] AC_BASE is not set: run this through tools/acgl2-live-twin.sh (it serves this tree) inside a sim job'); return 2; }
  const deps = defaultDeps(logR, { argv, attended: false });
  const scenarios: PerfScenario[] = [];
  try { for (const n of o.scenes) scenarios.push(deps.loadScenario(n)); } catch (e) { logR(`[gfx-ab] ${(e as Error).message}`); return 2; }
  if (scenarios.some((sc) => needsLocalOnly(sc))) { logR('[gfx-ab] a scenario that spawns a crowd or runs prep is refused'); return 2; }
  const deadline = Date.now() + o.budgetMin * 60_000;
  const dir = join(o.runsDir, o.label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const results: GpuSceneResult[] = [];
    let code = 0;
    let stopped: string | null = null;
    try {
      for (const sc of scenarios) {
        if (Date.now() >= deadline) { code = 3; stopped = `wall-clock budget spent before ${sc.name}`; logR(`[gfx-ab] ${stopped}`); break; }
        logR(`[gfx-ab] scene ${sc.name}`);
        let page: BuildPage;
        try { ({ bp: page } = await openSceneOn(sc, { argv, deps, logR, viewport: o.viewport, preset: o.preset })); }
        catch (e) { if (e instanceof BufferSizeError) { logR(`[gfx-ab] ${e.message}`); stopped = e.message; code = 3; break; } throw e; }
        try {
          const eff = await page.evaluate(readEffectsJs()) as { ok: boolean; why?: string; effects?: GfxEffects };
          if (!eff.ok || !eff.effects) throw new Error(`${sc.name}: ${eff.why ?? 'the effects in force could not be read'}`);
          const buf = await page.evaluate(DRAWING_BUFFER_JS) as BufferReading | null;
          const ren = await page.evaluate(`(() => { try { const gl = window.__ac.sceneManager.renderer.getContext(); const e = gl.getExtension('WEBGL_debug_renderer_info'); return e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER); } catch (e) { return null; } })()`) as string | null;
          const ran = await runGpuScene(page, sc.name, o, eff.effects, deadline, { now: Date.now, log: logR });
          const live = o.check ? await runLiveWindows(page, o.liveSec, logR) : null;
          const variants = variantsOf(o.check).map((v) => summarize(v.id, ran.chunks, o.chunk));
          const res: GpuSceneResult = { scene: sc.name, preset: o.preset as GfxPreset, viewport: buf ? { w: buf.w, h: buf.h } : null, time: o.liveTime ? 'live' : 'frozen', reps: o.reps, chunk: o.chunk, variants, check: o.check ? checkOf(ran.chunks, live) : null, stopped: ran.stopped, ...(ren ? { renderer: ren } : {}) };
          results.push(res);
          console.log(formatGpuScene(res));
          if (ran.stopped) { code = 3; stopped = ran.stopped; break; }
          if (res.check && !(res.check.aaConsistent && res.check.sumBelowFrame && res.check.sumClose)) code = 3;
        } finally { await page.close().catch(() => undefined); }
      }
    } finally { await deps.closeOwnPages(); }
    writeFileSync(join(dir, 'gfx-ab-gpu.json'), JSON.stringify({ tool: 'gfx-ab', mode: 'gpu', schema: 1, label: o.label, at: new Date().toISOString(), options: o, stopped, results }) + '\n');
    return code;
  });
}

/** `--mode ab` selects the pixel A/B, `--mode gpu` the per-pass GPU baseline; anything else (no `--mode`, or `--mode cost`) is the cost mode. */
function splitMode(argv: string[]): { mode: 'cost' | 'ab' | 'gpu'; rest: string[] } {
  const i = argv.indexOf('--mode');
  if (i < 0) return { mode: 'cost', rest: argv };
  const v = argv[i + 1];
  if (v !== 'cost' && v !== 'ab' && v !== 'gpu') throw new CostUsageError(`--mode is cost, ab or gpu, got '${v ?? ''}'`);
  return { mode: v, rest: [...argv.slice(0, i), ...argv.slice(i + 2)] };
}

/** `--mode chain` (V0): the post chain's fixed cost, paired arms per scene (tools/lib/chain-tax.ts). Own flags: `--arms none,depth[,target,identity]`, `--viewport WxH` (default the standard perf viewport). The rest are the cost mode's (`--scenes --reps --chunk --warm --preset --time --label --runs-dir --budget-min`). */
function chainFlags(argv: string[]): { rest: string[]; chain: { arms: ChainArm[]; viewport: { width: number; height: number } } } {
  const rest: string[] = []; let arms: ChainArm[] = [...CHAIN_ARMS]; let viewport = LIVE_VIEWPORT;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--arms') { try { arms = parseArms(argv[++i] ?? ''); } catch (e) { throw new CostUsageError((e as Error).message); } }
    else if (argv[i] === '--viewport') { const m = /^(\d+)x(\d+)$/.exec(argv[++i] ?? ''); if (!m) throw new CostUsageError('--viewport is WxH'); viewport = { width: Number(m[1]), height: Number(m[2]) }; }
    else if (argv[i] === '--effects' || argv[i] === '--expect-diff' || argv[i] === '--expect-none') throw new CostUsageError(`${argv[i]} belongs to the cost mode; chain mode has no effect keys or controls`);
    else rest.push(argv[i]);
  }
  return { rest, chain: { arms, viewport } };
}

async function main(): Promise<number> {
  const raw = process.argv.slice(2);
  const mi = raw.indexOf('--mode');
  if (mi >= 0 && raw[mi + 1] === 'chain') {
    const { rest, chain } = chainFlags([...raw.slice(0, mi), ...raw.slice(mi + 2)]);
    return mainCost(rest, chain);
  }
  const { mode, rest } = splitMode(raw);
  return mode === 'ab' ? mainAb(rest) : mode === 'gpu' ? mainGpu(rest) : mainCost(rest);
}

main().then((code) => process.exit(code), (e) => {
  if (e instanceof GpuUsageError) { console.error(`gfx-ab: ${e.message}\n\n${GPU_USAGE}`); process.exit(2); }
  if (e instanceof CostUsageError) { console.error(`gfx-ab: ${e.message}\n\n${COST_USAGE}`); process.exit(2); }
  if (e instanceof UsageError) { console.error(`gfx-ab: ${e.message}\n\n${USAGE}`); process.exit(2); }
  console.error(redactAll(e instanceof Error ? e.stack ?? e.message : String(e)));
  process.exit(1);
});
