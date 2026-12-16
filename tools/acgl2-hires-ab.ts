/**
 * acgl2-hires-ab - Very High's highres texture level, measured on the live acgl2 frame: High (portal level) versus Very High (highres level, HiFi dat mounted), the two arms
 * alternating chunk by chunk inside ONE page (a paired A/B), at the standard perf-lab scenes, through sim.
 *
 *   per scene:  1. High capture (A1), Very High capture (B) after the highres level settled, High capture again (A2)   -> PNGs + pixel counts (A1 vs A2 is the noise floor)
 *               2. paired chunks, off = High, on = Very High: CPU and total per frame, median/p95 and the paired change (the gfx-ab cost columns; sync = total - CPU, a GPU proxy)
 *               3. the texture memory each arm holds: the model / surface arrays' bytes and layer counts (`textures.summary()`), the JS heap, and how many surface bindings draw the highres level
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-hires-ab.ts --scenes eastham-square,dungeon-1 --reps 40 --label hires-ab
 * Env as tools/lib/game-session.ts (AC_BASE set by acgl2-live-twin.sh). The perf account must be staff (the scenes use @teleloc). The tool changes only the Environment Texture Detail
 * row (`__ac.setTexturePrefs`) and leaves it at High. It runs unchanged against a parent build (no `lib.highRes`): there both arms draw the High level, which is the "before" the pixels
 * and the cost of this branch are compared with.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { enterWorld, sessionArgs } from './lib/game-session.ts';
import { LIVE_VIEWPORT, ablateGameUrl, defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText, needsLocalOnly, type PerfScenario } from './lib/perf-scenario.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { driverReadiness } from './lib/acgl2-reference-lib.ts';
import { HIDE_SKY_PARTICLES_JS, measureChunk, type BuildPage } from './lib/acgl2-verify-run.ts';
import { armOrder } from './lib/acgl2-ab-lib.ts';
import { ARM_OFF, ARM_ON, COST_COLUMNS, columnStat, measureRefreshPeriod, type CostColumn, type CostRecord } from './lib/gfx-ab-cost.ts';

// tsx's keepNames wraps named functions in __name(); page code built from function source needs the shim.
(globalThis as unknown as { __name: (f: unknown) => unknown }).__name = (f) => f;

interface Opts { scenes: string[]; reps: number; chunk: number; warm: number; settleMs: number; label: string; runsDir: string; budgetMin: number; pixelThreshold: number }

function parseArgs(argv: readonly string[]): Opts {
  const o: Opts = { scenes: ['eastham-square', 'dungeon-1'], reps: 40, chunk: 100, warm: 30, settleMs: 400, label: `hires-ab-${new Date().toISOString().replace(/[:.]/g, '-')}`, runsDir: 'runs-acgl2', budgetMin: 40, pixelThreshold: 4 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = (): string => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    switch (a) {
      case '--scenes': o.scenes = val().split(',').filter(Boolean); break;
      case '--reps': o.reps = Number(val()); break;
      case '--chunk': o.chunk = Number(val()); break;
      case '--warm': o.warm = Number(val()); break;
      case '--settle-ms': o.settleMs = Number(val()); break;
      case '--label': o.label = val(); break;
      case '--runs-dir': o.runsDir = val(); break;
      case '--budget-min': o.budgetMin = Number(val()); break;
      default: throw new Error(`unknown option ${a}`);
    }
  }
  return o;
}

/** Hide every element but the world canvas (as gfx-ab does), so a capture is the world only. */
const HIDE_HUD_JS = `(() => {
  const c = window.__ac && window.__ac.sceneManager && window.__ac.sceneManager.renderer && window.__ac.sceneManager.renderer.domElement;
  if (!c) return false;
  c.classList.add('dw-hiresab-world');
  let st = document.getElementById('dw-hiresab-hide');
  if (!st) { st = document.createElement('style'); st.id = 'dw-hiresab-hide'; document.head.appendChild(st); }
  st.textContent = 'body *{visibility:hidden !important} canvas.dw-hiresab-world{visibility:visible !important}';
  return true;
})()`;

/** The page expression that puts one arm in force: Environment Texture Detail Very High (on, with the HiFi dat mounted) or High (off). Returns what is in force afterwards. */
const switchJs = (on: boolean): string => `(async () => {
  const ac = window.__ac;
  if (!ac || typeof ac.setTexturePrefs !== 'function') return { ok: false, why: 'window.__ac.setTexturePrefs is missing' };
  ${on ? 'await ac.ensureHighResDat();' : ''}
  ac.setTexturePrefs({ environmentTextureDetail: ${on ? 0 : 1} });
  const p = ac.textureSamplerPrefs;
  return { ok: true, usesHighRes: p.usesHighResLevel('environment'), mounted: p.highResMounted, detail: p.environmentTextureDetail };
})()`;

/** Memory and level state of the live instance (read-only; fields a parent build lacks are null). */
const STATE_JS = `(() => {
  const ac = window.__ac; const inst = ac.acgl2 && ac.acgl2.debugInstance ? ac.acgl2.debugInstance() : null;
  const lib = inst && inst.lib; const tex = inst && inst.textures;
  const sum = tex && tex.summary ? tex.summary() : null;
  const mem = performance && performance.memory ? performance.memory.usedJSHeapSize : null;
  let hiBindings = null;
  if (lib && typeof lib.highResBindings === 'number') hiBindings = lib.highResBindings;
  return {
    heldBytes: sum ? sum.heldBytes : null, budgetBytes: sum ? sum.budgetBytes : null,
    buckets: sum ? sum.buckets.map((b) => ({ w: b.w, h: b.h, live: b.live })) : null,
    liveLayers: sum ? sum.buckets.reduce((a, b) => a + b.live, 0) : null,
    liveBytes: sum ? sum.buckets.reduce((a, b) => a + b.live * b.w * b.h * 4, 0) : null,
    jsHeap: mem, libHighRes: lib && typeof lib.highRes === 'boolean' ? lib.highRes : null,
    levelPending: lib && typeof lib.levelPending === 'number' ? lib.levelPending : null,
    hiWanted: lib && typeof lib.highResPending === 'number' ? lib.highResPending : null, hiBindings,
  };
})()`;

/** Wait until the highres level settled (no binding queued or waiting for a streamed leaf) or the budget is spent; returns the last state and whether it settled. */
async function waitSettled(page: BuildPage, maxMs: number, log: (s: string) => void): Promise<{ settled: boolean; waitedMs: number; state: StateRead }> {
  const t0 = Date.now();
  let last = '';
  let stableSince = Date.now();
  for (;;) {
    const s = await page.evaluate(STATE_JS) as StateRead;
    const key = `${s.levelPending}/${s.hiWanted}/${s.hiBindings}/${s.liveLayers}`;
    if (key !== last) { last = key; stableSince = Date.now(); }
    const idle = (s.levelPending ?? 0) === 0 && (s.hiWanted ?? 0) === 0;
    // Settled: nothing queued and nothing waiting for a leaf. A parent build has neither field (null): it settles at once.
    if (idle && Date.now() - stableSince >= 1500) return { settled: true, waitedMs: Date.now() - t0, state: s };
    if (Date.now() - t0 > maxMs) { log(`[hires-ab] NOT settled after ${maxMs} ms: ${key} (levelPending/hiWanted/hiBindings/liveLayers)`); return { settled: false, waitedMs: Date.now() - t0, state: s }; }
    await page.waitForTimeout(500);
  }
}

interface StateRead {
  liveBytes: number | null; heldBytes: number | null; budgetBytes: number | null; buckets: Array<{ w: number; h: number; live: number }> | null; liveLayers: number | null; jsHeap: number | null;
  libHighRes: boolean | null; levelPending: number | null; hiWanted: number | null; hiBindings: number | null;
}

/** One frame rendered and read back, kept in window.__hiresCaps[name]. */
const captureJs = (name: string): string => `(() => {
  const sm = window.__ac.sceneManager; const gl = sm.renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  sm.render(); sm.render();
  const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  const k = window.__hiresCaps || (window.__hiresCaps = { w, h, got: {} });
  k.w = w; k.h = h; k.got[${JSON.stringify(name)}] = px;
  return { w, h };
})()`;

/** Render until two successive frames are identical (streaming and fades done), at most `tries` times; returns the last difference share. */
const stabilizeJs = (tries: number, waitMs: number): string => `(async () => {
  const sm = window.__ac.sceneManager; const gl = sm.renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const grab = () => { sm.render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  let prev = grab(); let share = 1;
  for (let t = 0; t < ${tries}; t++) {
    await new Promise((r) => setTimeout(r, ${waitMs}));
    const cur = grab(); let n = 0;
    for (let i = 0; i < cur.length; i += 4) if (Math.abs(cur[i] - prev[i]) + Math.abs(cur[i + 1] - prev[i + 1]) + Math.abs(cur[i + 2] - prev[i + 2]) > 4) n++;
    share = n / (cur.length / 4); prev = cur;
    if (n === 0) return { stable: true, share, tries: t + 1 };
  }
  return { stable: false, share, tries: ${tries} };
})()`;

const pngJs = (name: string): string => `(() => {
  const k = window.__hiresCaps; const px = k.got[${JSON.stringify(name)}]; const w = k.w, h = k.h;
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'); const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) img.data.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
})()`;

const diffJs = (a: string, b: string, threshold: number): string => `(() => {
  const k = window.__hiresCaps; const A = k.got[${JSON.stringify(a)}], B = k.got[${JSON.stringify(b)}];
  let n = 0, max = 0;
  for (let i = 0; i < A.length; i += 4) {
    const d = Math.max(Math.abs(A[i] - B[i]), Math.abs(A[i + 1] - B[i + 1]), Math.abs(A[i + 2] - B[i + 2]));
    if (d > max) max = d;
    if (d > ${threshold}) n++;
  }
  return { differing: n, total: A.length / 4, share: n / (A.length / 4), maxChannelDelta: max };
})()`;

interface SceneOut {
  scene: string;
  refreshMs: number | null;
  stateOff: StateRead; stateOn: StateRead; stateOffAgain: StateRead;
  settledOn: { settled: boolean; waitedMs: number };
  pixels: { highVsHigh2: unknown; highVsVeryHigh: unknown; w: number; h: number };
  columns: Record<CostColumn, { off: { median: number; p95: number }; on: { median: number; p95: number }; delta: { mean: number; half: number; reps: number } }>;
  switchOn: unknown; switchOff: unknown;
  files: string[];
}

async function main(): Promise<number> {
  const o = parseArgs(process.argv.slice(2));
  const logR = (m: string): void => console.error(redactAll(m));
  const base = process.env.AC_BASE;
  if (!base) { logR('[hires-ab] AC_BASE is not set: run this through tools/acgl2-live-twin.sh (it serves this tree) inside a sim job'); return 2; }
  const argv = process.argv.slice(2);
  const deps = defaultDeps(logR, { argv, attended: false });
  const scenarios: PerfScenario[] = [];
  try { for (const n of o.scenes) scenarios.push(deps.loadScenario(n)); } catch (e) { logR(`[hires-ab] ${(e as Error).message}`); return 2; }
  if (scenarios.some((sc) => needsLocalOnly(sc))) { logR('[hires-ab] a scenario that spawns a crowd or runs prep is refused'); return 2; }
  const startedAt = Date.now();
  const deadline = startedAt + o.budgetMin * 60_000;
  const dir = join(o.runsDir, o.label);
  mkdirSync(dir, { recursive: true });
  const outs: SceneOut[] = [];

  const openScene = async (scenario: PerfScenario): Promise<{ bp: BuildPage; refreshMs: number | null }> => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.AC_URL;
    const url = await ablateGameUrl(scenario.pins, env, argv);
    const { closeOwnPageWithBrowser } = await import('./lib/game-session.ts');
    const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'hires-ab', needsStaff: true, timing: true, viewport: LIVE_VIEWPORT, ...sessionArgs() });
    closeOwnPageWithBrowser(browser, page);
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    const bp: BuildPage = { ...pp, front: async () => { await page.bringToFront().catch(() => undefined); }, close: async () => { await page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); await browser.close().catch(() => undefined); } };
    let refreshMs: number | null = null;
    try {
      const went = await deps.goto(pp, scenario);
      if (!went.arrived || !went.report || !went.report.held) throw new Error(`${scenario.name}: ${gotoFailureText(went)}`);
      await page.waitForTimeout(8000);
      await page.bringToFront().catch(() => undefined);
      refreshMs = await measureRefreshPeriod(bp);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) throw new Error(`${scenario.name}: ${inst.why}`);
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) throw new Error(`${scenario.name}: game loop not found`);
      driverReadiness('acgl2', await prebuildAcgl2(pp, logR));
      if (await page.evaluate(HIDE_SKY_PARTICLES_JS) !== true) logR(`[hires-ab] ${scenario.name}: no acgl2 sky particles to hide`);
    } catch (e) { await bp.close(); throw e; }
    return { bp, refreshMs };
  };

  return deps.runLive(async () => {
    try {
      for (const sc of scenarios) {
        if (Date.now() >= deadline) { logR(`[hires-ab] wall-clock budget spent before ${sc.name}`); break; }
        logR(`[hires-ab] scene ${sc.name}`);
        const { bp: page, refreshMs } = await openScene(sc);
        try {
          await page.evaluate(HIDE_HUD_JS);
          const sw = async (on: boolean): Promise<{ ok: boolean; usesHighRes?: boolean; why?: string }> => {
            const r = await page.evaluate(switchJs(on)) as { ok: boolean; usesHighRes?: boolean; why?: string };
            if (!r.ok) throw new Error(`${sc.name}: ${r.why}`);
            if (r.usesHighRes !== on) throw new Error(`${sc.name}: the ${on ? 'Very High' : 'High'} switch left usesHighResLevel at ${String(r.usesHighRes)} (the HiFi dat is not mounted?)`);
            await page.waitForTimeout(o.settleMs);
            return r;
          };
          // 1. captures. High first (the dat is not even mounted yet), then Very High once the level settled, then High again (the reversibility and noise floor).
          const switchOff = await sw(false);
          const stab0 = await page.evaluate(stabilizeJs(30, 1000)) as { stable: boolean; share: number };
          logR(`[hires-ab] ${sc.name}: High frame stable ${stab0.stable} (last frame-to-frame share ${stab0.share})`);
          const stateOff = await page.evaluate(STATE_JS) as StateRead;
          await page.evaluate(captureJs('high'));
          const switchOn = await sw(true);
          const settledOn = await waitSettled(page, 90_000, logR);
          const stab1 = await page.evaluate(stabilizeJs(20, 1000)) as { stable: boolean; share: number };
          logR(`[hires-ab] ${sc.name}: Very High frame stable ${stab1.stable} (share ${stab1.share})`);
          await page.evaluate(captureJs('veryhigh'));
          await sw(false);
          const settledOff = await waitSettled(page, 60_000, logR);
          await page.evaluate(stabilizeJs(20, 1000));
          await page.evaluate(captureJs('high2'));
          const highVsHigh2 = await page.evaluate(diffJs('high', 'high2', o.pixelThreshold));
          const highVsVeryHigh = await page.evaluate(diffJs('high', 'veryhigh', o.pixelThreshold));
          const files: string[] = [];
          for (const c of ['high', 'veryhigh', 'high2']) {
            const url = (await page.evaluate(pngJs(c))) as string;
            const f = `${sc.name}--${c}.png`;
            writeFileSync(join(dir, f), Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
            files.push(`${o.label}/${f}`);
          }
          const dims = await page.evaluate('({ w: window.__hiresCaps.w, h: window.__hiresCaps.h })') as { w: number; h: number };
          await page.evaluate('delete window.__hiresCaps');
          logR(`[hires-ab] ${sc.name}: High vs High again ${JSON.stringify(highVsHigh2)}; High vs Very High ${JSON.stringify(highVsVeryHigh)}`);
          // 2. paired chunks. Each arm is switched, settled, then timed; the memory of each arm is read once, after its first settle (the state read does not touch the frame).
          const records: CostRecord[] = [];
          let stateOn = settledOn.state;
          for (let rep = 0; rep <= o.reps; rep++) {
            for (const arm of armOrder(rep, [ARM_OFF, ARM_ON])) {
              if (Date.now() >= deadline) { logR(`[hires-ab] wall-clock budget spent at ${sc.name} rep ${rep}`); rep = o.reps + 1; break; }
              await sw(arm === ARM_ON);
              if (arm === ARM_ON) { const st = await waitSettled(page, 15_000, logR); if (rep === 0) stateOn = st.state; } else await waitSettled(page, 15_000, logR);
              const m = await measureChunk(page, 'candidate', { chunk: o.chunk, warm: o.warm, liveTime: false, driver: 'acgl2' });
              if (rep > 0) records.push({ rep, arm, cpu: m.cpu, total: m.total, frames: null });
            }
            if (rep > 0 && rep % 6 === 0) logR(`[hires-ab] ${sc.name}: rep ${rep}/${o.reps}`);
          }
          const switchEnd = await sw(false);
          const stateEnd = await page.evaluate(STATE_JS) as StateRead;
          const columns = {} as SceneOut['columns'];
          for (const c of COST_COLUMNS) {
            const s = columnStat(records, c, 0.1);
            columns[c] = { off: { median: s.off.median, p95: s.off.p95 }, on: { median: s.on.median, p95: s.on.p95 }, delta: { mean: s.delta.mean, half: s.delta.half, reps: s.delta.reps } };
          }
          outs.push({ scene: sc.name, refreshMs, stateOff, stateOn, stateOffAgain: stateEnd, settledOn: { settled: settledOn.settled, waitedMs: settledOn.waitedMs }, pixels: { highVsHigh2, highVsVeryHigh, w: dims.w, h: dims.h }, columns, switchOn, switchOff: switchEnd ?? switchOff, files });
          void settledOff;
        } finally { await page.close().catch(() => undefined); }
      }
    } finally { await deps.closeOwnPages(); }
    const f = (v: number): string => (Number.isFinite(v) ? v.toFixed(2) : 'n/a');
    const mb = (v: number | null): string => (v === null ? 'n/a' : `${(v / 1048576).toFixed(1)} MB`);
    const lines: string[] = [];
    for (const r of outs) {
      lines.push(`${r.scene}: refresh ${r.refreshMs === null ? 'unknown' : `${r.refreshMs.toFixed(2)} ms`}, ${r.columns.cpu.delta.reps} paired reps of ${o.chunk} frames`);
      for (const c of COST_COLUMNS) {
        const k = r.columns[c];
        lines.push(`  ${c}: High ${f(k.off.median)} (p95 ${f(k.off.p95)}) -> Very High ${f(k.on.median)} (p95 ${f(k.on.p95)}) ms, paired change ${k.delta.mean >= 0 ? '+' : ''}${f(k.delta.mean)} +/- ${f(k.delta.half)}`);
      }
      lines.push(`  texture arrays, level 0 of the layers in use: High ${mb(r.stateOff.liveBytes)} / ${r.stateOff.liveLayers} layers -> Very High ${mb(r.stateOn.liveBytes)} / ${r.stateOn.liveLayers} layers; allocated capacity ${mb(r.stateOff.heldBytes)} -> ${mb(r.stateOn.heldBytes)} (budget ${mb(r.stateOn.budgetBytes)}), JS heap ${mb(r.stateOff.jsHeap)} -> ${mb(r.stateOn.jsHeap)}`);
      lines.push(`  highres bindings at Very High: ${r.stateOn.hiBindings === null ? 'n/a (this build has no highres level)' : r.stateOn.hiBindings}, waiting for a leaf ${r.stateOn.hiWanted ?? 'n/a'}; settled ${r.settledOn.settled} after ${r.settledOn.waitedMs} ms`);
      lines.push(`  pixels: High vs High again ${JSON.stringify(r.pixels.highVsHigh2)}; High vs Very High ${JSON.stringify(r.pixels.highVsVeryHigh)}`);
      lines.push(`  files: ${r.files.join(' ')}`);
    }
    const text = lines.join('\n');
    console.log(text);
    writeFileSync(join(dir, 'hires-ab.json'), JSON.stringify({ tool: 'acgl2-hires-ab', schema: 1, label: o.label, at: new Date().toISOString(), options: o, results: outs }) + '\n');
    return outs.length === scenarios.length ? 0 : 1;
  });
}

main().then((c) => process.exit(c), (e) => { console.error(redactAll(e instanceof Error ? (e.stack ?? e.message) : String(e))); process.exit(1); });
