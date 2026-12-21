/**
 * acgl2-doorway-twin: the same-build, same-frame pixel proof of the outdoor doorway cull (world-geom doorwayCull.ts).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-doorway-twin.ts --scenario eastham-square --label dwtwin --runs-dir runs-acgl2 [--warm 3] [--settle-ms 2500] [--save-all]
 *
 * One login, one build. At each of 12 headings (`acDebug.setPlayerYaw`) ONE synchronous page task runs the game loop's own frame (the pixel twin's mechanism,
 * tools/lib/pixel-twin-lib.ts: performance.now and Date.now stopped, one seeded Math.random stream replayed before every frame, the loop called with frameTime 0 so
 * no animation, physics or camera easing advances, the camera pinned) with the doorway cull in a different state per ARM, and reads the canvas back after each arm:
 *   OFF  (acDebug.setDoorwayCull(false)), ON (true), OFF2, ON2 (the repeats), NOPLANES (cull on, the planes stage off).
 * Every arm sees the same world, so ON vs OFF is the cull and nothing else; OFF vs OFF2 and ON vs ON2 are the noise floor (over `--floor-px`, default 64, the frame was not still
 * and the heading is untrusted; a few foliage-dither pixels are normal). ON vs OFF beyond the floor by more than `--floor-px` is a DIFFERS. Nothing is masked: the local player is exempt from the cull, so a difference on it would itself be a finding.
 *
 * Writes <runs-dir>/<label>/doorway-twin.json (per heading: differing pixels, max channel delta and box for each comparison, and the draws each arm submitted). Saves a diff PNG
 * (the OFF frame dimmed, every differing pixel red) and the two frames for every heading whose ON vs OFF differs or whose noise floor does not read zero (all headings with --save-all).
 * Exit: 0 every heading trusted and ON within the floor of OFF; 4 a trusted heading differs (a false cull to trace); 3 untrusted or the loop not found.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { COMPARE_JS, FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';

export const HEADINGS = 12;
export const ARMS = ['OFF', 'ON', 'OFF2', 'ON2', 'NOPLANES'] as const;
export type DwArm = typeof ARMS[number];
/** [name, first arm, second arm]: the claim (`onVsOff`, `on2VsOff2`), the noise floor (`offFloor`, `onFloor`), and the planes stage by itself. */
export const COMPARISONS = [['onVsOff', 'ON', 'OFF'], ['on2VsOff2', 'ON2', 'OFF2'], ['offFloor', 'OFF', 'OFF2'], ['onFloor', 'ON', 'ON2'], ['planesVsOn', 'NOPLANES', 'ON'], ['noPlanesVsOff', 'NOPLANES', 'OFF']] as const;
export type DwComparison = typeof COMPARISONS[number][0];
export interface PixelDiff { n: number; maxD: number; bbox: [number, number, number, number] | null }
export interface DwSample {
  ok: boolean; why?: string; w: number; h: number;
  draws: Partial<Record<DwArm, number>>; renders: Partial<Record<DwArm, number>>; cmp: Partial<Record<DwComparison, PixelDiff>>; camPinDelta: number;
}

/** Page task: every arm of one heading. Buffers stay in window.__twin.bufs for the PNG tasks. */
export function sampleDoorwayTask(warm: number): string {
  return `(() => {
  ${COMPARE_JS}
  const T = window.__twin, ac = window.__ac, dbg = window.acDebug;
  const fail = (why) => ({ ok: false, why, w: 0, h: 0, draws: {}, renders: {}, cmp: {}, camPinDelta: 0 });
  if (!T || typeof T.loop !== 'function') return fail('the game loop callback was not found (install first)');
  if (typeof dbg.setDoorwayCull !== 'function' || typeof dbg.setDoorwayPlanes !== 'function') return fail('acDebug.setDoorwayCull / setDoorwayPlanes are missing (this build predates them)');
  const sm = ac.sceneManager, gl = sm.renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  T.w = w; T.h = h; T.bufs = {};
  const perf = window.performance, ownNow = Object.prototype.hasOwnProperty.call(perf, 'now') ? perf.now : null;
  const realDateNow = Date.now, realRandom = Math.random, realRaf = window.requestAnimationFrame;
  const t0 = perf.now(), d0 = Date.now();
  let seed = 0;
  const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const hadOwnRender = Object.prototype.hasOwnProperty.call(sm, 'render'), prevRender = sm.render;
  const prevOv = [dbg.setDoorwayCull().override, dbg.setDoorwayPlanes().override];
  let renders = 0, grab = null;
  const out = { ok: true, w, h, draws: {}, renders: {}, cmp: {}, camPinDelta: 0 };
  Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true });
  Date.now = () => d0; Math.random = seeded;
  try {
    const rec0 = sm.cameraRecord;
    let pin = null;
    sm.render = function () {
      const c = sm.cameraRecord;
      if (c === rec0 && c.pos && c.quat) {
        if (!pin) pin = { p: Array.from(c.pos), q: Array.from(c.quat) };
        else {
          const p = Array.from(c.pos), q = Array.from(c.quat);
          for (let i = 0; i < 3; i++) out.camPinDelta = Math.max(out.camPinDelta, Math.abs(p[i] - pin.p[i]));
          for (let i = 0; i < 4; i++) out.camPinDelta = Math.max(out.camPinDelta, Math.abs(q[i] - pin.q[i]));
          sm.publishCameraPose(pin.p[0], pin.p[1], pin.p[2], { x: pin.q[0], y: pin.q[1], z: pin.q[2], w: pin.q[3] });
        }
      }
      const r = prevRender.apply(this, arguments);
      renders++;
      if (grab) gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, grab);
      return r;
    };
    const frame = (buf) => {
      renders = 0; grab = buf; reseed();
      window.requestAnimationFrame = () => 0; // the loop re-registers itself first thing: the real pending registration stays the only one
      try { T.loop(0); } finally { window.requestAnimationFrame = realRaf; grab = null; }
      return renders;
    };
    const ARMS = [['OFF', false, true], ['ON', true, true], ['OFF2', false, true], ['ON2', true, true], ['NOPLANES', true, false]];
    for (const [name, cull, planes] of ARMS) {
      dbg.setDoorwayCull(cull); dbg.setDoorwayPlanes(planes);
      for (let i = 0; i < ${Math.max(0, Math.floor(warm))}; i++) frame(null);
      const buf = new Uint8Array(w * h * 4);
      out.renders[name] = frame(buf);
      const st = ac.acgl2 && ac.acgl2.stats;
      out.draws[name] = st && typeof st.draws === 'number' ? st.draws : -1;
      T.bufs[name] = buf;
    }
    for (const [k, a, b] of ${JSON.stringify(COMPARISONS)}) if (T.bufs[a] && T.bufs[b]) out.cmp[k] = twinCompare(T.bufs[a], T.bufs[b], w, h);
    return out;
  } catch (e) {
    out.ok = false; out.why = String(e && e.stack || e); return out;
  } finally {
    try { dbg.setDoorwayCull(prevOv[0] ?? null); } catch (e) { /* reported by the next heading */ }
    try { dbg.setDoorwayPlanes(prevOv[1] ?? null); } catch (e) { /* as above */ }
    if (hadOwnRender) sm.render = prevRender; else delete sm.render;
    window.requestAnimationFrame = realRaf;
    if (ownNow) Object.defineProperty(perf, 'now', { value: ownNow, configurable: true, writable: true }); else delete perf.now;
    Date.now = realDateNow; Math.random = realRandom;
  }
})()`;
}

/** Page task: one kept arm as a PNG data URL (screen orientation, opaque). */
export function armPngTask(arm: DwArm): string {
  return `(() => {
  const T = window.__twin; const px = T && T.bufs[${JSON.stringify(arm)}]; if (!px) return null;
  const w = T.w, h = T.h; const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'); const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) img.data.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
})()`;
}

/** Page task: the diff of two kept arms: the second arm dimmed, every differing pixel pure red. */
export function diffPngTask(a: DwArm, b: DwArm): string {
  return `(() => {
  const T = window.__twin; const A = T && T.bufs[${JSON.stringify(a)}], B = T && T.bufs[${JSON.stringify(b)}]; if (!A || !B) return null;
  const w = T.w, h = T.h; const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'); const img = ctx.createImageData(w, h); const d = img.data;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = ((h - 1 - y) * w + x) * 4, o = (y * w + x) * 4;
    const same = A[i] === B[i] && A[i + 1] === B[i + 1] && A[i + 2] === B[i + 2] && A[i + 3] === B[i + 3];
    if (same) { d[o] = B[i] / 3; d[o + 1] = B[i + 1] / 3; d[o + 2] = B[i + 2] / 3; } else { d[o] = 255; d[o + 1] = 0; d[o + 2] = 0; }
    d[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
})()`;
}

const dataUrlBytes = (u: string): Buffer => Buffer.from(u.replace(/^data:image\/png;base64,/, ''), 'base64');

export interface HeadingVerdict { trusted: boolean; differs: boolean; why: string[] }
/** Pixels of the same-state repeat (OFF vs OFF2, ON vs ON2) the frame may differ by and still count as still: the live runs show a few foliage-dither pixels (up to 13) even with every clock held. */
export const DEFAULT_FLOOR_PX = 64;
/**
 * A heading is trusted when each world draw happened once and both same-state repeats differ by at most `floorPx` pixels. It DIFFERS when ON vs OFF (either pair) or NOPLANES vs OFF (the shipped configuration: cull on, planes stage off since 2026-12-19) exceeds the larger repeat
 * by more than `floorPx`: a false cull removes a part's pixels (hundreds at least), where the foliage dither moves single pixels. The counts are always in the report, so a reader can apply a stricter bar.
 */
export function judgeHeading(s: DwSample, floorPx = DEFAULT_FLOOR_PX): HeadingVerdict {
  const why: string[] = [];
  if (!s.ok) return { trusted: false, differs: false, why: [`the task failed: ${s.why ?? '?'}`] };
  for (const a of ARMS) if (s.renders[a] !== 1) why.push(`arm ${a} rendered the world ${s.renders[a]} times (1 expected)`);
  for (const f of ['offFloor', 'onFloor'] as const) {
    const n = s.cmp[f]?.n;
    if (n === undefined || n > floorPx) why.push(`${f}: ${n ?? '?'} px differ (over ${floorPx}: the frame was not still)`);
  }
  const trusted = why.length === 0;
  const floor = Math.max(s.cmp.offFloor?.n ?? 0, s.cmp.onFloor?.n ?? 0);
  const differs = Math.max(s.cmp.onVsOff?.n ?? 0, s.cmp.on2VsOff2?.n ?? 0, s.cmp.noPlanesVsOff?.n ?? 0) > floor + floorPx;
  return { trusted, differs, why };
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'doorway-twin');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '2500')), warm = Number(flag('warm', '3'));
  const saveAll = argv.includes('--save-all'), floorPx = Number(flag('floor-px', String(DEFAULT_FLOOR_PX)));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[doorway-twin] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const has = await page.evaluate(`!!(window.__ac && window.__ac.acgl2 && window.acDebug && window.acDebug.setDoorwayCull)`);
      if (!has) { log('[doorway-twin] the page has no acgl2 or no acDebug.setDoorwayCull (a player build, or a build without the switch)'); return 3; }
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        await page.waitForTimeout(1000);
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
      }
      if (!built) { log('[doorway-twin] acgl2 never reported built'); return 3; }
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[doorway-twin] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean; seen: number };
      if (!fin.found) { log(`[doorway-twin] the game loop callback was not found (${fin.seen} world renders seen)`); return 3; }
      const rows: { heading: number; yaw: number; sample: DwSample; verdict: HeadingVerdict }[] = [];
      let worst = 0;
      for (let k = 0; k < HEADINGS; k++) {
        const yaw = (k * 2 * Math.PI) / HEADINGS;
        await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`);
        await page.waitForTimeout(settleMs);
        const sample = await page.evaluate(sampleDoorwayTask(warm)) as DwSample;
        const verdict = judgeHeading(sample, floorPx);
        rows.push({ heading: k, yaw, sample, verdict });
        const c = (n: DwComparison): string => (sample.cmp[n] ? String(sample.cmp[n]!.n) : '-');
        log(`[doorway-twin] h${k}: draws off ${sample.draws.OFF} on ${sample.draws.ON} noplanes ${sample.draws.NOPLANES} | px on-off ${c('onVsOff')} on2-off2 ${c('on2VsOff2')} floor off ${c('offFloor')} on ${c('onFloor')} planes-on ${c('planesVsOn')} | ${verdict.trusted ? (verdict.differs ? 'DIFFERS' : 'identical') : 'UNTRUSTED ' + verdict.why.join('; ')}`);
        if (!verdict.trusted) worst = Math.max(worst, 3); else if (verdict.differs) worst = Math.max(worst, 4);
        if (sample.ok && (saveAll || verdict.differs || !verdict.trusted)) {
          const save = async (name: string, task: string): Promise<void> => { const u = await page.evaluate(task) as string | null; if (u) writeFileSync(join(dir, name), dataUrlBytes(u)); };
          await save(`h${k}-off.png`, armPngTask('OFF'));
          await save(`h${k}-on.png`, armPngTask('ON'));
          await save(`h${k}-diff-on-vs-off.png`, diffPngTask('ON', 'OFF'));
          if ((sample.cmp.offFloor?.n ?? 0) > 0) await save(`h${k}-diff-floor-off.png`, diffPngTask('OFF', 'OFF2'));
        }
      }
      await page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined);
      writeFileSync(join(dir, 'doorway-twin.json'), JSON.stringify({ scenario: scenarioName, warm, headings: rows }, null, 1) + '\n');
      log(`[doorway-twin] wrote ${join(dir, 'doorway-twin.json')}; exit ${worst}`);
      return worst;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-doorway-twin\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[doorway-twin] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
