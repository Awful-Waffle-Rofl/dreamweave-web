/**
 * acgl2-live-sky-rain: the live check that acgl2's SKY particle layers hold emitters in a rain scene (debug build). It boots a scenario (default `eastham-square-rain`: the Rainy
 * day group, time of day 0.45, sky emitters shown), settles, then samples both sky layers (`acgl2.debugInstance().skyParticles[i].stats`) once per animation frame for
 * `--sample-ms` and reports the maximum each layer reached. Two screenshots are saved: the frame with the most after-world sky instances (best effort) and a last lit frame.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-sky-rain.ts --label sky-rain --runs-dir runs-acgl2
 *
 * What a rain scene holds (DAT RegionDesc, every Rainy day group): the always-on drifter Setup 0x2000714 (3 emitters, layer 0 = before the world) and the weather Setups
 * (properties 0xd, layer 1 = after the world, drawn only outdoors with weather on): thunder + lightning 0x2000ba6 (script 0x33000453, emitter 0x320002c2) in the windows
 * 0.03-0.19, 0.91-0.98 and 0.40-0.50 (strictly inside: begin < t < end), re-run every 30 s. The lightning emitter makes two particles of 10 ms life, so its INSTANCES are
 * nearly never on screen at a sampled frame; its EMITTER is. The rain itself is not particles: falling drops with
 * every preset but Classic (`acgl2Info().rain` counts them), sky dome sheets under Classic or `?acgl2rain=0`, where a screenshot is the only check.
 *
 * Output: `<runs-dir>/<label>/sky-rain.json`, `sky-rain-peak.png`, `sky-rain-last.png`. Exit 0 when ok, 4 when not, 3 when the page did not load or has no acgl2 contract.
 * The peak PNG is best effort: a WebGL canvas read outside the frame that drew it (the buffer is not preserved) can come back blank. It showed the full-screen lightning flash on the
 * first live run (job 20261214064935-c7c339), so it worked there, but a blank peak PNG is not a failed check; the layer stats in the json are the verdict.
 * `--min-before-instances` (default 1), `--min-after-emitters` (default 1), `--min-after-instances` (default 0). Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';

/** What one sky layer reached over the sampling window. */
export interface LayerPeak { maxEmitters: number; maxInstances: number; framesWithEmitters: number; framesWithInstances: number; firstEmittersMs: number | null }

export interface SkyState { dayGroup: string | null; timeOfDay: number | null; weatherEnabled: boolean | null; playerOutside: boolean | null }

export interface Sampling { frames: number; layers: LayerPeak[] | null; peakUrl: string | null }

export interface Reading { enabled: boolean | null; healthOk: boolean | null; sky: SkyState; sampling: Sampling }

/** Page task: the sky state the rain depends on (all reads). */
export const SKY_STATE_JS = `(() => {
  const ac = window.__ac, dbg = window.acDebug, sb = ac && ac.skybox;
  let dayGroup = null; try { const g = dbg && dbg.dayGroup && dbg.dayGroup(); dayGroup = g ? g.name + ' #' + g.index + (g.pinned ? ' (pinned)' : '') : null; } catch (e) {}
  return { dayGroup, timeOfDay: sb && typeof sb.currentTimeOfDay === 'number' ? +sb.currentTimeOfDay.toFixed(4) : null,
    weatherEnabled: sb ? !!sb.isWeatherEnabled : null, playerOutside: sb && typeof sb.isPlayerOutside === 'boolean' ? sb.isPlayerOutside : null };
})()`;

/** Page task: sample both sky layers every animation frame for `ms`. The PNG is the canvas read in the frame where the after-world layer held the most instances. */
export const SAMPLE_JS = (ms: number): string => `(async () => {
  const h = window.__ac && window.__ac.acgl2, t0 = performance.now();
  const layersOf = () => { const g = h && typeof h.debugInstance === 'function' ? h.debugInstance() : null; return g && g.skyParticles ? g.skyParticles : null; };
  const peak = () => ({ maxEmitters: 0, maxInstances: 0, framesWithEmitters: 0, framesWithInstances: 0, firstEmittersMs: null });
  let layers = null, frames = 0, bestAfter = 0, peakUrl = null;
  const gl = window.__ac.sceneManager.renderer.getContext(), canvas = gl.canvas;
  while (performance.now() - t0 < ${ms}) {
    // Race each frame against a 1 s timer: a tab that gets no frames (hidden, throttled) still ends at the sample time, with those frames uncounted.
    let timer = 0;
    const fired = await Promise.race([new Promise((r) => requestAnimationFrame(() => r(true))), new Promise((r) => { timer = setTimeout(() => r(false), 1000); })]);
    clearTimeout(timer);
    if (!fired) continue;
    const ls = layersOf(); if (!ls) continue;
    if (!layers) layers = ls.map(peak);
    frames++;
    for (let i = 0; i < ls.length; i++) {
      const s = ls[i].stats, p = layers[i]; if (!s) continue;
      if (s.emitters > 0) { p.framesWithEmitters++; if (p.firstEmittersMs === null) p.firstEmittersMs = Math.round(performance.now() - t0); }
      if (s.instances > 0) p.framesWithInstances++;
      p.maxEmitters = Math.max(p.maxEmitters, s.emitters); p.maxInstances = Math.max(p.maxInstances, s.instances);
    }
    const after = ls[1] && ls[1].stats ? ls[1].stats.instances : 0;
    if (after > bestAfter) { bestAfter = after; try { peakUrl = canvas.toDataURL('image/png'); } catch (e) {} }
  }
  return { frames, layers, peakUrl };
})()`;

export function verdict(r: Reading, minBeforeInstances: number, minAfterEmitters: number, minAfterInstances: number): { ok: boolean; why: string[] } {
  const why: string[] = [];
  if (r.enabled !== true) why.push('acgl2 not enabled');
  if (r.healthOk !== true) why.push('acgl2 instance not healthy');
  if (r.sky.weatherEnabled !== true) why.push(`weather not enabled (${r.sky.weatherEnabled})`);
  if (r.sky.playerOutside !== true) why.push(`player not outside (${r.sky.playerOutside}): the after-world sky pass is skipped`);
  const l = r.sampling.layers;
  if (!l || l.length < 2) { why.push('acgl2 holds no two sky layers'); return { ok: false, why }; }
  if (l[0].maxInstances < minBeforeInstances) why.push(`before-world sky instances peaked at ${l[0].maxInstances} < ${minBeforeInstances}`);
  if (l[1].maxEmitters < minAfterEmitters) why.push(`after-world sky emitters peaked at ${l[1].maxEmitters} < ${minAfterEmitters} (the weather carrier never started: time of day / day group / outdoors / weather)`);
  if (l[1].maxInstances < minAfterInstances) why.push(`after-world sky instances peaked at ${l[1].maxInstances} < ${minAfterInstances}`);
  return { ok: why.length === 0, why };
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square-rain'), label = flag('label', 'acgl2-live-sky-rain');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000')), sampleMs = Number(flag('sample-ms', '40000'));
  const minBefore = Number(flag('min-before-instances', '1')), minAfterE = Number(flag('min-after-emitters', '1')), minAfterI = Number(flag('min-after-instances', '0'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[sky-rain] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[sky-rain] the page has no acgl2 contract (a player build, or acgl2 did not install)'); return 3; }
      const head = await page.evaluate(`({ enabled: window.__ac.acgl2.enabled === undefined ? null : !!window.__ac.acgl2.enabled, healthOk: typeof window.acDebug.acgl2Info === 'function' ? !!(window.acDebug.acgl2Info() || {}).healthOk : null })`) as { enabled: boolean | null; healthOk: boolean | null };
      const skyBefore = await page.evaluate(SKY_STATE_JS) as SkyState;
      const sampling = await page.evaluate(SAMPLE_JS(sampleMs)) as Sampling;
      const sky = await page.evaluate(SKY_STATE_JS) as SkyState;
      const cap = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
      const png = (url: string | null): url is string => typeof url === 'string' && url.startsWith('data:image/png;base64,');
      if (png(sampling.peakUrl)) writeFileSync(join(dir, 'sky-rain-peak.png'), Buffer.from(sampling.peakUrl.slice(22), 'base64'));
      if (png(cap.url)) writeFileSync(join(dir, 'sky-rain-last.png'), Buffer.from(cap.url.slice(22), 'base64'));
      const reading: Reading = { ...head, sky, sampling: { ...sampling, peakUrl: null } };
      const v = verdict(reading, minBefore, minAfterE, minAfterI);
      writeFileSync(join(dir, 'sky-rain.json'), JSON.stringify({ scenario: scenarioName, sampleMs, skyBefore, ...reading, peakPng: png(sampling.peakUrl), lastPng: png(cap.url), litFraction: cap.lit, ok: v.ok, why: v.why }, null, 2) + '\n');
      log(`[sky-rain] ${scenarioName}: sky ${JSON.stringify(sky)}, ${sampling.frames} frames, layers ${JSON.stringify(sampling.layers)} -> ${v.ok ? 'OK' : 'NOT OK: ' + v.why.join('; ')}`);
      return v.ok ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-sky-rain\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[sky-rain] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    process.exit(code);
  });
}
