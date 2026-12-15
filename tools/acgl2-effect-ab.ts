/**
 * acgl2-effect-ab: the live on / off check of ONE Enhanced effect key on the acgl2 frame (a stopgap until the acgl2 gfx-ab lands). For each scenario it boots, moves the graphics
 * controller to Low with every override cleared (`gfx.setPreset('low', { clearOverrides: true })`, Classic would force every effect off), then sets the one key
 * (`gfx.setEffects({ [effect]: on })`, never persisted) and, per state:
 *   - a PNG of the world canvas alone (the HUD is hidden) and the mean colour of the frame, read in the same task as the render (the page keeps no drawing buffer between tasks);
 *   - with both states in one session, the share of pixels that differ by more than 2 in a channel between the off and the on frame, taken back to back in one task;
 *   - per-frame cost: reps of `--frames` frames, the two states INTERLEAVED (off, on, off, on ...): the CPU time inside `sceneManager.render()` and the rAF-to-rAF total, medians
 *     and p95. total - CPU is a GPU PROXY (the time the frame waited on the display / GPU), not a GPU time.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-effect-ab.ts --effect hemi --scenarios eastham-square,eastham-square-night,inn-a9b4 --label e4 --runs-dir runs-acgl2
 *   (--states off or --states on: ONE state per session, for an effect that only shows on content BUILT after the switch (farShading); --bounce <scenario>: after the key is set, go to that
 *    scenario and come back, once per state, so the scenario's blocks are unloaded and rebuilt with the key in force)
 *
 * Output `<runs-dir>/<label>/effect-ab.json` plus `<scenario>-<state>.png`. Exit 0, 3 when the page has no acgl2 contract, 1 on error. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';

export interface CostStats { median: number; p95: number }
export const pct = (a: readonly number[], p: number): number => { const s = [...a].sort((x, y) => x - y); return s.length === 0 ? NaN : s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
export const stats = (a: readonly number[]): CostStats => ({ median: pct(a, 0.5), p95: pct(a, 0.95) });

const HIDE_HUD_JS = `(() => {
  const c = window.__ac && window.__ac.sceneManager && window.__ac.sceneManager.renderer && window.__ac.sceneManager.renderer.domElement;
  if (!c) return false;
  c.classList.add('dw-effectab-world');
  let st = document.getElementById('dw-effectab-hide');
  if (!st) { st = document.createElement('style'); st.id = 'dw-effectab-hide'; document.head.appendChild(st); }
  st.textContent = 'body *{visibility:hidden !important} canvas.dw-effectab-world{visibility:visible !important}';
  return true;
})()`;

/** Set the one key on top of Low (every override cleared first); returns the effective value so the caller can check it took. */
const setStateJs = (effect: string, on: boolean, first: boolean): string => `(() => {
  const g = window.__ac.gfx;
  ${first ? `g.setPreset('low', { persist: false, clearOverrides: true });` : ''}
  g.setEffects({ ${effect}: ${on} }, { persist: false });
  const s = g.get();
  return { active: s.active, chosen: s.chosen, value: !!s.effects.${effect} };
})()`;

/** Render once and read the frame back in the same task: the mean colour (whole frame, upper half, lower half). `keep` stores the pixels for a later diff. */
const GRAB_JS = (name: string, diffAgainst: string | null): string => `(() => {
  const sm = window.__ac.sceneManager; const gl = sm.renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  for (let i = 0; i < 3; i++) sm.render();
  sm.render();
  const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  const mean = (y0, y1) => { let r = 0, g = 0, b = 0, n = 0; for (let y = y0; y < y1; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; r += px[i]; g += px[i + 1]; b += px[i + 2]; n++; } return [r / n, g / n, b / n].map((v) => Math.round(v * 100) / 100); };
  // readPixels rows run bottom to top: rows [h/2, h) are the UPPER half of the picture.
  const out = { w, h, mean: mean(0, h), upper: mean(h >> 1, h), lower: mean(0, h >> 1), diffShare: null, diffMax: null };
  window.__effectabPx = window.__effectabPx || {}; window.__effectabPx[${JSON.stringify(name)}] = px;
  ${diffAgainst ? `{ const a = window.__effectabPx[${JSON.stringify(diffAgainst)}]; let over = 0, mx = 0; for (let i = 0; i < px.length; i += 4) { const d = Math.max(Math.abs(px[i] - a[i]), Math.abs(px[i + 1] - a[i + 1]), Math.abs(px[i + 2] - a[i + 2])); if (d > 2) over++; if (d > mx) mx = d; } out.diffShare = Math.round((over / (w * h)) * 1e6) / 1e4; out.diffMax = mx; }` : ''}
  return out;
})()`;

/** `frames` frames of the running game: CPU time inside sceneManager.render() and the rAF-to-rAF intervals. */
const MEASURE_JS = (frames: number): string => `(async () => {
  const sm = window.__ac.sceneManager; const orig = sm.render;
  const cpu = [], total = []; let last = null;
  sm.render = function (...a) { const t0 = performance.now(); try { return orig.apply(this, a); } finally { cpu.push(performance.now() - t0); } };
  try {
    await new Promise((res) => { let n = 0; const f = (t) => { if (last !== null) total.push(t - last); last = t; if (++n < ${frames} + 1) requestAnimationFrame(f); else res(); }; requestAnimationFrame(f); });
  } finally { sm.render = orig; }
  return { cpu, total };
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const effect = flag('effect', '');
  if (!/^[A-Za-z]+$/.test(effect)) { log('[effect-ab] --effect <GfxEffects key> is required'); return 2; }
  const scenarios = flag('scenarios', 'eastham-square').split(',').filter(Boolean);
  const states = flag('states', 'both') === 'both' ? ['off', 'on'] : [flag('states', 'both')];
  if (!states.every((s) => s === 'off' || s === 'on')) { log('[effect-ab] --states is both, off or on'); return 2; }
  const label = flag('label', `effect-ab-${effect}`), runsDir = flag('runs-dir', DEFAULT_RUNS_DIR);
  const reps = Number(flag('reps', '6')), frames = Number(flag('frames', '120')), settleMs = Number(flag('settle-ms', '8000')), bounce = flag('bounce', '');
  const deps = defaultDeps(log, { argv });
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  const report: Record<string, unknown> = { effect, states, reps, frames, scenes: {} as Record<string, unknown> };
  let exit = 0;
  const code = await deps.runLive(async () => {
    for (const name of scenarios) {
      const scenario = deps.loadScenario(name);
      const session = await deps.openSession(scenario);
      const page = session.page;
      const raw = session.rawPage as { screenshot?: (o: { path: string }) => Promise<unknown> } | undefined;
      try {
        let went = await deps.goto(page, scenario);
        if (!went.arrived) { log(`[effect-ab] ${gotoFailureText(went)}`); exit = 3; return 3; }
        await page.waitForTimeout(settleMs);
        const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && window.__ac && window.__ac.acgl2 && window.__ac.gfx)`);
        if (!has) { log('[effect-ab] the page has no acgl2 contract or no gfx controller'); exit = 3; return 3; }
        const set = async (st: string, first: boolean): Promise<void> => {
          const r = await page.evaluate(setStateJs(effect, st === 'on', first)) as { active: string; chosen: string; value: boolean };
          if (r.value !== (st === 'on')) throw new Error(`${effect} did not take ${st}: ${JSON.stringify(r)}`);
        };
        await set(states[0]!, true);
        // --bounce: leave for another scenario and come back, so the blocks are unloaded and rebuilt with the key now in force (a key that only applies to content BUILT after the switch).
        const rebuild = async (): Promise<boolean> => {
          if (!bounce) return true;
          await deps.goto(page, deps.loadScenario(bounce)); await page.waitForTimeout(6000);
          went = await deps.goto(page, scenario); await page.waitForTimeout(settleMs);
          if (!went.arrived) { log(`[effect-ab] ${gotoFailureText(went)}`); return false; }
          return true;
        };
        if (!(await rebuild())) { exit = 3; return 3; }
        await page.evaluate(HIDE_HUD_JS);
        const sceneRep: Record<string, unknown> = {};
        const grabs: Record<string, unknown> = {};
        for (const st of states) {
          await set(st, false);
          if (st !== states[0] && !(await rebuild())) { exit = 3; return 3; } // the first state was built by the bounce above
          await page.waitForTimeout(1500);
          grabs[st] = await page.evaluate(GRAB_JS(st, st === 'on' && states.includes('off') ? 'off' : null));
          if (raw && raw.screenshot) await raw.screenshot({ path: join(dir, `${name}-${st}.png`) });
          log(`[effect-ab] ${name} ${st}: ${JSON.stringify(grabs[st])}`);
        }
        sceneRep.frames = grabs;
        const samples: Record<string, { cpu: number[]; total: number[] }> = Object.fromEntries(states.map((s) => [s, { cpu: [], total: [] }]));
        for (let rep = 0; rep < reps; rep++) {
          for (const st of (rep % 2 === 0 ? states : [...states].reverse())) { // alternate the order so a drift hits both alike
            await set(st, false);
            await page.waitForTimeout(800);
            const m = await page.evaluate(MEASURE_JS(frames)) as { cpu: number[]; total: number[] };
            samples[st].cpu.push(...m.cpu); samples[st].total.push(...m.total);
          }
        }
        const cost: Record<string, unknown> = {};
        for (const st of states) {
          const c = stats(samples[st].cpu), t = stats(samples[st].total);
          cost[st] = { frames: samples[st].total.length, cpu: c, total: t, syncProxyMedian: t.median - c.median };
          log(`[effect-ab] ${name} ${st}: CPU median ${c.median.toFixed(2)} p95 ${c.p95.toFixed(2)} ms | total median ${t.median.toFixed(2)} p95 ${t.p95.toFixed(2)} ms | sync proxy (total - CPU) ${(t.median - c.median).toFixed(2)} ms`);
        }
        sceneRep.cost = cost;
        (report.scenes as Record<string, unknown>)[name] = sceneRep;
      } finally {
        try { await session.close(); } finally { await deps.closeOwnPages(); }
      }
    }
    return 0;
  });
  writeFileSync(join(dir, 'effect-ab.json'), JSON.stringify(report, null, 2));
  return code !== 0 ? code : exit;
}

if (process.argv[1] && /acgl2-effect-ab\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[effect-ab] ${(e as Error).stack ?? String(e)}`); return 1; }).then((code) => { process.exit(code); });
}
