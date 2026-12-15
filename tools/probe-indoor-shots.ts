/**
 * probe-indoor-shots - the pixel proof for an indoor perf switch: at each heading of a scenario, the frame with the switch ON and with it OFF, byte for byte.
 *
 *   npx tsx tools/probe-indoor-shots.ts --scenario drift-hub-wall --on "window.acDebug.setUnreachedEmitters(true)" --off "window.acDebug.setUnreachedEmitters(false)"
 *       [--headings 0,45,90,...] [--warm 4] [--settle-ms 2500] [--retries N] [--out <dir>] [--label L] [--attended]
 *
 * One login (perf account, under runLive), the scenario's own goto, then for each heading (compass degrees; default every 15 deg) ONE synchronous page task, built on
 * the pixel twin's still frame (tools/lib/pixel-twin-lib.ts: clocks stopped, one seeded Math.random stream replayed before every frame, the game loop's own frame run
 * with dt 0, the camera pinned): arms ON, OFF, ON2 (the repeat control: it MUST equal ON, or the frame was not still and the heading proves nothing) and INJ (the
 * positive control: OFF with the three nearest on-screen drawn roots hidden, or, with none, the viewer's own cell group: it MUST differ from OFF by at least
 * INJ_MIN_PIXELS, or the capture cannot see what a wrong hide would change). `--on` / `--off` are page expressions that put the switch in that state (run before the
 * arm's warm frames). The state before the run is not restored by this tool: put the page back with your own `--off`/`--on` pair or reload.
 *
 * A heading whose positive control could not hide its target is asked again, up to `--retries` more times (default 0 = off here; a perf-steps step defaults to 2; tools/lib/perf-pixel-retry.ts), before it is
 * reported untrusted; the row records the attempts and why each earlier one was untrusted. Any other untrusted reason (a repeat control that differs, a frame that rendered twice) is never retried.
 *
 * Writes <out>/<label>/pixel-shots.json (per heading: differing pixels, max channel delta, box, the controls, attempts), `h<NNN>-on.png` and `h<NNN>-off.png` for every heading,
 * and, for each heading that differs, `h<NNN>-diffmap.png` and the worst regions' crops (A | B | |A-B| x20, 12x) as `h<NNN>-region-<n>-crop-12x.png`.
 *
 * Exit codes: 0 every heading identical and trusted; 4 a trusted heading differs; 3 untrusted (a repeat control differed, a positive control was not observed, a frame
 * did not draw the world exactly once, the scenario did not arrive); 2 usage / preflight error; 10 preflight skipped.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadScenario, gotoFailureText, gotoScenarioTask, needsLocalOnly, yawForCompass, type GotoResult, type PerfPage, type PerfScenario } from './lib/perf-scenario.ts';
import { assertLocalCrowdTarget, CrowdTargetError } from './lib/crowd-spawn.ts';
import { idleOverrideProblem, runLive } from './lib/perf-preflight.ts';
import { perfLoginUrl } from './lib/perf-login-url.ts';
import { resetLiveOpts } from './perf-world-reset.ts';
import { COMPARE_JS, FINISH_INSTALL_JS, INJ_COUNT, INJ_MIN_PIXELS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { diffMap, diffPixels, regionsOf, topDown, triptych, type Frame } from './lib/probe-image-diff.ts';
import { PNG } from 'pngjs';
import type { PreparedScenario, StepSessionMarker } from './lib/perf-step-prep.ts';
import { RETRY_WAIT_MS, parseRetries, retrySummary, withProbeRetries } from './lib/perf-pixel-retry.ts';

const LIVE_WINDOW_MS = 4000;
export const EXIT_DIFFERS = 4;
export const EXIT_UNTRUSTED = 3;
/** The window this tool opens (and the step runner sets before a shots step). */
export const SHOTS_VIEWPORT = { width: 1280, height: 800 };

/** The flood rule's phase-2 counters (acDebug.setDungeonCellFlood()) at one instant. */
export interface FloodCounters { applied: number; hideFrames: number; hideMsTotal: number; hideMsMax: number; hideMsLast: number; litKeptLast: number; hiddenLast: number }
export interface FloodCost { frames: number; meanMs: number | null; maxMsSincePageLoad: number; litKeptLast: number; hiddenLast: number }
/** What phase 2 cost over a live window: the frames it ran in (frames with lit hidden cells), its mean per such frame, and the worst frame since the page loaded (a lifetime maximum, not a window one). */
export function floodCostBetween(a: FloodCounters, b: FloodCounters): FloodCost {
  const frames = Math.max(0, b.hideFrames - a.hideFrames);   // a counter that went backwards (the page reloaded inside the window) reads as an empty window
  return { frames, meanMs: frames > 0 ? (b.hideMsTotal - a.hideMsTotal) / frames : null, maxMsSincePageLoad: b.hideMsMax, litKeptLast: b.litKeptLast, hiddenLast: b.hiddenLast };
}
export const READ_FLOOD_JS = `(() => { const f = window.acDebug && typeof window.acDebug.setDungeonCellFlood === 'function' ? window.acDebug.setDungeonCellFlood() : null; return f ? { applied: f.applied, hideFrames: f.hideFrames || 0, hideMsTotal: f.hideMsTotal || 0, hideMsMax: f.hideMsMax || 0, hideMsLast: f.hideMsLast || 0, litKeptLast: f.litKeptLast || 0, hiddenLast: f.hiddenLast || 0 } : null; })()`;

export interface ShotResult {
  ok: boolean; why?: string; w: number; h: number;
  /** World renders in each arm's capture frame (1 expected). */
  renders: Record<string, number>;
  on: { n: number; maxD: number; bbox: number[] | null };
  repeat: { n: number; maxD: number };
  inj: { n: number; maxD: number; what: string };
  /** The arm buffers as base64 RGBA, GL row order (only ON and OFF). */
  onB64?: string; offB64?: string;
}

/** The page task for one heading: the arms, the comparisons, and the ON / OFF buffers. A string: it runs in the game page. */
export function shotTask(onJs: string, offJs: string, warm: number): string {
  return `(() => {
  ${COMPARE_JS}
  const T = window.__twin, ac = window.__ac;
  if (!T || typeof T.loop !== 'function') return { ok: false, why: 'the game loop callback was not found', w: 0, h: 0, renders: {}, on: { n: 0, maxD: 0, bbox: null }, repeat: { n: 0, maxD: 0 }, inj: { n: 0, maxD: 0, what: '' } };
  const sm = ac.sceneManager, gl = sm.renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const perf = window.performance, ownNow = Object.prototype.hasOwnProperty.call(perf, 'now') ? perf.now : null;
  const realDateNow = Date.now, realRandom = Math.random, realRaf = window.requestAnimationFrame;
  const t0 = perf.now(), d0 = Date.now();
  let seed = 0;
  const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const hadOwnRender = Object.prototype.hasOwnProperty.call(sm, 'render'), prevRender = sm.render;
  let renders = 0, grab = null, hidden = [];
  const out = { ok: true, w, h, renders: {}, on: { n: 0, maxD: 0, bbox: null }, repeat: { n: 0, maxD: 0 }, inj: { n: 0, maxD: 0, what: '' } };
  Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true });
  Date.now = () => d0; Math.random = seeded;
  try {
    const cam0 = sm.camera; let pin = null;
    sm.render = function () {
      const c = sm.camera;
      if (c === cam0 && c.position && c.quaternion) {
        if (!pin) pin = { p: c.position.toArray(), q: c.quaternion.toArray(), s: c.scale.toArray() };
        else { c.position.fromArray(pin.p); c.quaternion.fromArray(pin.q); c.scale.fromArray(pin.s); c.updateMatrixWorld(true); }
      }
      const saved = hidden.map((m) => m.visible);
      for (const m of hidden) m.visible = false;
      let r;
      try { r = prevRender.apply(this, arguments); } finally { for (let i = 0; i < hidden.length; i++) hidden[i].visible = saved[i]; }
      renders++;
      if (grab) gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, grab);
      return r;
    };
    const frame = (buf) => {
      renders = 0; grab = buf; reseed();
      window.requestAnimationFrame = () => 0;
      try { T.loop(0); } finally { window.requestAnimationFrame = realRaf; grab = null; }
      return renders;
    };
    // The positive control's victims: the nearest drawn server-object roots on screen, else the viewer's own cell group (a top-level child named envcell_*).
    const pick = () => {
      const som = ac.serverObjectManager; const cam = sm.camera; cam.updateMatrixWorld();
      const V = cam.matrixWorldInverse.elements, P = cam.projectionMatrix.elements; const player = null; const c = []; // C1b-3e-3: the player has no mesh
      if (som && som.getAllObjects) for (const [, so] of som.getAllObjects()) {
        continue; // a server object has no node to hide (C1b-3f-5): only the cell is injected
        let vis = true; for (let q = m.parent; q; q = q.parent) if (!q.visible) { vis = false; break; }
        if (!vis) continue;
        const e = m.matrixWorld.elements, x = e[12], y = e[13] + 1, z = e[14];
        const vx = V[0] * x + V[4] * y + V[8] * z + V[12], vy = V[1] * x + V[5] * y + V[9] * z + V[13], vz = V[2] * x + V[6] * y + V[10] * z + V[14];
        const cx = P[0] * vx + P[4] * vy + P[8] * vz + P[12], cy = P[1] * vx + P[5] * vy + P[9] * vz + P[13], cw = P[3] * vx + P[7] * vy + P[11] * vz + P[15];
        if (!(cw > 0.5) || Math.abs(cx / cw) > 0.8 || Math.abs(cy / cw) > 0.8) continue;
        c.push({ m, depth: cw, name: String(so.name || '') });
      }
      c.sort((p, q) => p.depth - q.depth);
      if (c.length) return { nodes: c.slice(0, ${INJ_COUNT}).map((x) => x.m), what: c.slice(0, ${INJ_COUNT}).map((x) => x.name).join(' + ') };
      const cell = sm.scene.children.find((k) => k.visible && /^envcell_/i.test(k.name || ''));
      return cell ? { nodes: [cell], what: cell.name } : { nodes: [], what: 'none' };
    };
    const bufs = {};
    const setArm = (name) => { if (name === 'OFF' || name === 'INJ') { ${offJs}; } else { ${onJs}; } };
    for (const name of ['ON', 'OFF', 'ON2', 'INJ']) {
      setArm(name);
      if (name === 'INJ') { const p = pick(); hidden = p.nodes; out.inj.what = p.what; }
      for (let i = 0; i < ${Math.max(0, Math.floor(warm))}; i++) frame(null);
      const buf = new Uint8Array(w * h * 4);
      out.renders[name] = frame(buf);
      bufs[name] = buf;
      hidden = [];
    }
    const on = twinCompare(bufs.ON, bufs.OFF, w, h), rep = twinCompare(bufs.ON, bufs.ON2, w, h), inj = twinCompare(bufs.INJ, bufs.OFF, w, h);
    out.on = on; out.repeat = { n: rep.n, maxD: rep.maxD }; out.inj.n = inj.n; out.inj.maxD = inj.maxD;
    const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
    out.onB64 = b64(bufs.ON); out.offB64 = b64(bufs.OFF);
    return out;
  } catch (e) {
    out.ok = false; out.why = String(e && e.stack || e); return out;
  } finally {
    hidden = [];
    if (hadOwnRender) sm.render = prevRender; else delete sm.render;
    window.requestAnimationFrame = realRaf;
    if (ownNow) Object.defineProperty(perf, 'now', { value: ownNow, configurable: true, writable: true }); else delete perf.now;
    Date.now = realDateNow; Math.random = realRandom;
  }
})()`;
}

/** Why a heading proves nothing (empty: it is a trusted answer). */
export function untrustedReasons(s: ShotResult): string[] {
  const why: string[] = [];
  if (!s.ok) return [`the task failed: ${s.why ?? '?'}`];
  for (const [arm, n] of Object.entries(s.renders)) if (n !== 1) why.push(`arm ${arm}: the capture frame rendered the world ${n} times (1 expected)`);
  if (s.repeat.n > 0) why.push(`the repeat control differs (${s.repeat.n} px, ON vs ON2): the frame was not still`);
  if (s.inj.n < INJ_MIN_PIXELS) why.push(`the positive control was not observed: hiding ${s.inj.what} changed ${s.inj.n} px (need ${INJ_MIN_PIXELS})`);
  return why;
}

const save = (png: PNG, file: string): void => writeFileSync(file, PNG.sync.write(png));

/** Writes the heading's PNGs (always ON and OFF; the diff map and region crops when they differ); returns the differing-pixel count. */
export function writeHeading(dir: string, tag: string, s: ShotResult): { diff: number; regions: number } {
  const A: Frame = { w: s.w, h: s.h, px: new Uint8Array(Buffer.from(s.offB64 ?? '', 'base64')) };
  const B: Frame = { w: s.w, h: s.h, px: new Uint8Array(Buffer.from(s.onB64 ?? '', 'base64')) };
  const At = topDown(A), Bt = topDown(B);
  save(Bt, join(dir, `${tag}-on.png`));
  save(At, join(dir, `${tag}-off.png`));
  const diff = diffPixels(A, B);
  if (diff.length === 0) return { diff: 0, regions: 0 };
  const regions = regionsOf(diff, 24);
  save(diffMap(A, diff, regions), join(dir, `${tag}-diffmap.png`));
  regions.slice(0, 6).forEach((r, i) => {
    const cx = (r.x0 + r.x1) / 2, cyTop = A.h - 1 - (r.y0 + r.y1) / 2;
    save(triptych(At, Bt, cx, cyTop, 64, 32, 12, 20).png, join(dir, `${tag}-region-${i + 1}-crop-12x.png`));
  });
  return { diff: diff.length, regions: regions.length };
}

const argv = process.argv.slice(2);
const arg = (k: string): string | undefined => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };

export interface ShotsOptions { headings: number[]; onJs: string; offJs: string; warm: number; settleMs: number; retries: number; stepSession?: StepSessionMarker }
/** What the shots tool needs from outside the page: the scenario entry (the real one is gotoScenarioTask without the crowd spawn) and a log. */
export interface ShotsDeps { goto: (page: PerfPage, s: PerfScenario) => Promise<GotoResult>; log: (s: string) => void }

/**
 * The heading loop on a session already in the world (run's, and tools/perf-steps.ts's for a step). `prepared`: the scenario is already in place (the step runner
 * re-applied and asserted its pins), so the goto is skipped; otherwise the tool does its own goto and reports what it established to `onPrepared`. The twin hooks this
 * installs come off again on every way out. Returns the exit code; the files go to `dir`.
 */
export async function shotsOnSession(
  page: PerfPage, s: PerfScenario, o: ShotsOptions, dir: string, deps: ShotsDeps,
  prepared?: PreparedScenario, onPrepared?: (p: PreparedScenario) => void | Promise<void>, rendererAtLogin?: PreparedScenario['rendererAtLogin'],
): Promise<number> {
  mkdirSync(dir, { recursive: true });
  const rows: unknown[] = [];
  const attemptRows: Array<{ attempts: number; untrusted: boolean }> = [];
  let differs = 0, untrusted = 0;
  let floodCost: FloodCost | null = null;
  try {
    if (prepared) deps.log(`[probe-indoor-shots] ${s.name}: already prepared by the step runner (pins re-applied and held); no goto`);
    else {
      const went = await deps.goto(page, s);
      if (!went.arrived || !went.report) { console.error(`[probe-indoor-shots] ${s.name}: ${gotoFailureText(went)}`); return EXIT_UNTRUSTED; }
      if (onPrepared && rendererAtLogin) await onPrepared({ rendererAtLogin, report: went.report });
    }
    await page.waitForTimeout(o.settleMs);
    // The page's normal frames, switch as the page has it: what the second phase of the flood rule costs at this pose (read before the twin takes over the loop).
    const flood0 = await page.evaluate(READ_FLOOD_JS) as FloodCounters | null;
    await page.waitForTimeout(LIVE_WINDOW_MS);
    const flood1 = await page.evaluate(READ_FLOOD_JS) as FloodCounters | null;
    if (flood0 && flood1) {
      floodCost = floodCostBetween(flood0, flood1);
      console.log(`  flood phase 2 over ${LIVE_WINDOW_MS} ms of live frames: ${floodCost.frames} frames with lit hidden cells, mean ${floodCost.meanMs === null ? 'n/a' : floodCost.meanMs.toFixed(4) + ' ms'}, worst since page load ${floodCost.maxMsSincePageLoad.toFixed(4)} ms, ${floodCost.litKeptLast} lit cells kept, ${floodCost.hiddenLast} cell groups hidden`);
    }
    const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
    if (!inst.ok) { console.error(`[probe-indoor-shots] ${inst.why}`); return EXIT_UNTRUSTED; }
    await page.waitForTimeout(1500);
    const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean; seen: number };
    if (!fin.found) { console.error(`[probe-indoor-shots] the game loop callback was not found (${fin.seen} world renders seen)`); return EXIT_UNTRUSTED; }
    console.log('  heading  differing px  max delta  box                       controls');
    for (const h of o.headings) {
      await page.evaluate(`window.acDebug.setPlayerYaw(${JSON.stringify(yawForCompass(h))})`);
      await page.waitForTimeout(o.settleMs);
      const tried = await withProbeRetries(
        async () => await page.evaluate(shotTask(o.onJs, o.offJs, o.warm)) as ShotResult,
        untrustedReasons, o.retries, () => page.waitForTimeout(RETRY_WAIT_MS),
      );
      const r = tried.value, why = tried.reasons;
      for (const e of tried.earlier) console.log(`  ${String(h).padStart(5)}  attempt ${e.attempt} untrusted: ${e.reasons.join('; ')}; retrying`);
      const tag = `h${String(h).padStart(3, '0')}`;
      const w = r.ok ? writeHeading(dir, tag, r) : { diff: -1, regions: 0 };
      if (why.length) untrusted++; else if (w.diff > 0) differs++;
      attemptRows.push({ attempts: tried.attempts, untrusted: why.length > 0 });
      console.log(`  ${String(h).padStart(5)}  ${String(r.on.n).padStart(12)}  ${String(r.on.maxD).padStart(9)}  ${JSON.stringify(r.on.bbox).padEnd(24)}  repeat ${r.repeat.n} inj ${r.inj.n} (${r.inj.what})${tried.attempts > 1 ? `  attempts ${tried.attempts}` : ''}${why.length ? '  UNTRUSTED: ' + why.join('; ') : ''}`);
      rows.push({ heading: h, diffPixels: r.on.n, maxDelta: r.on.maxD, box: r.on.bbox, repeatPixels: r.repeat.n, injPixels: r.inj.n, injWhat: r.inj.what, untrusted: why, renders: r.renders, attempts: tried.attempts, earlierUntrusted: tried.earlier });
    }
  } finally {
    await page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined);
  }
  writeFileSync(join(dir, 'pixel-shots.json'), JSON.stringify({ scenario: s.name, on: o.onJs, off: o.offJs, warm: o.warm, floodCost, retries: o.retries, ...(o.stepSession ? { stepSession: o.stepSession } : {}), rows }, null, 1));
  console.log(`[probe-indoor-shots] ${o.headings.length} headings: ${o.headings.length - differs - untrusted} identical, ${differs} differ, ${untrusted} untrusted; ${retrySummary(attemptRows)}; wrote ${dir}`);
  return differs > 0 ? EXIT_DIFFERS : untrusted > 0 ? EXIT_UNTRUSTED : 0;
}

async function run(name: string, o: ShotsOptions, dir: string): Promise<number> {
  const s = loadScenario(name);
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const url = await perfLoginUrl('probe-indoor-shots');
  if (needsLocalOnly(s)) assertLocalCrowdTarget(url);
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'probe-indoor-shots', needsStaff: true, viewport: SHOTS_VIEWPORT, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  try {
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    return await shotsOnSession(pp, s, o, dir, { goto: (p, sc) => gotoScenarioTask(p, sc, { spawn: false }), log: (m) => console.error(m) });
  } finally {
    await browser.close().catch(() => undefined);
  }
}

async function main(): Promise<number> {
  const attended = argv.includes('--attended');
  if (!attended) { const bad = idleOverrideProblem(); if (bad) { console.error(`probe-indoor-shots: ${bad}`); return 2; } }
  const name = arg('--scenario'), onJs = arg('--on'), offJs = arg('--off');
  if (!name || !onJs || !offJs) { console.error('usage: probe-indoor-shots --scenario <name> --on "<page expr>" --off "<page expr>" [--headings 0,15,...] [--warm N] [--settle-ms N] [--retries N] [--out dir] [--label L] [--attended]'); return 2; }
  const headings = (arg('--headings') ?? Array.from({ length: 24 }, (_, i) => i * 15).join(',')).split(',').map(Number);
  if (headings.some((h) => !Number.isFinite(h) || h < 0 || h >= 360)) { console.error('--headings: compass degrees in [0, 360)'); return 2; }
  loadScenario(name);
  const dir = resolve(arg('--out') ?? join(homedir(), 'perf-lab', 'probes', 'indoor-shots'), arg('--label') ?? `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  let retries: number;
  try { retries = parseRetries(arg('--retries')); } catch (e) { console.error(`probe-indoor-shots: ${(e as Error).message}`); return 2; }
  const o: ShotsOptions = { headings, onJs, offJs, warm: Number(arg('--warm') ?? 4), settleMs: Number(arg('--settle-ms') ?? 2500), retries };
  try { return await runLive(() => run(name, o, dir), { ...resetLiveOpts(), ...(attended ? { idleMinSecs: 0 } : {}) }); }
  catch (e) { if (e instanceof CrowdTargetError) { console.error(`probe-indoor-shots: refused: ${e.message}`); return 2; } throw e; }
}

if (process.argv[1] && /probe-indoor-shots\.ts$/.test(process.argv[1])) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
