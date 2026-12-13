/**
 * acgl2-live-probe: drive the REAL client (debug build) into a scenario, switch acgl2 on and off, read what the page says and capture
 * frames of named experiments.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-probe.ts [--scenario a9b4-census] [--label acgl2-probe] [--runs-dir runs-acgl2]
 *     [--settle-ms 8000] [--experiments off,on,on-nofog,...]
 *
 * Sequence: goto + settle, console hooked in the page, then (1) the OFF reading, (2) acgl2 ON: wait for the lazy module and the world
 * feed (`acDebug.acgl2Info().built`, up to 40 s) and a settle, (3) each experiment in order: apply, run frames, capture one as a PNG
 * (`<label>/<experiment>.png`), revert. The capture runs the game loop's own callback (the pixel twin's hook) and reads the default
 * framebuffer after the world draw. Output: `<runs-dir>/<label>/acgl2-probe.json` (readings, the scene's fog and camera, per-experiment
 * stats, console lines). It never fails on a pixel difference (exit 0); exit 3 when the page has no acgl2 contract.
 * Run it through tools/acgl2-live-twin.sh so a debug-build Vite is serving the page (the sim page is a player build).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';

interface Reading { enabled: boolean | null; info: unknown; stats: unknown; threeLights?: unknown }

const READ_JS = `(() => {
  const d = window.acDebug, ac = window.__ac;
  return { enabled: ac && ac.acgl2 ? !!ac.acgl2.enabled : null,
    info: d && typeof d.acgl2Info === 'function' ? d.acgl2Info() : null,
    stats: ac && ac.acgl2 && ac.acgl2.stats ? JSON.parse(JSON.stringify(ac.acgl2.stats)) : null,
    threeLights: d && typeof d.lodCensus === 'function' ? JSON.parse(JSON.stringify(d.lodCensus().lights)) : null };
})()`;

/** The scene's fog, the camera and the canvas as the page has them: what the frame input is built from. */
const WORLD_JS = `(() => {
  const sm = window.__ac.sceneManager, f = sm.scene.fog, c = sm.camera, gl = sm.renderer.getContext();
  return { fog: f ? { type: f.constructor.name, near: f.near, far: f.far, density: f.density, hex: f.color.getHex() } : null,
    stashedFog: sm.savedFog ? { near: sm.savedFog.near, far: sm.savedFog.far } : null,
    camera: { near: c.near, far: c.far, fov: c.fov, aspect: c.aspect, mirrored: c.projectionMatrix.elements[0] < 0, pos: c.matrixWorld.elements.slice(12, 15) },
    canvas: [gl.drawingBufferWidth, gl.drawingBufferHeight], children: sm.scene.children.length,
    rt: (() => { const rt = sm.renderer.getRenderTarget(); return rt ? { w: rt.width, h: rt.height, samples: rt.samples } : null; })(),
    acgl2World: (() => {
      const ac = window.__ac, inst = ac.acgl2 && ac.acgl2.debugInstance ? ac.acgl2.debugInstance() : null, w = inst && inst.world;
      if (!w) return null;
      return { cellMode: w.cellFrameMode, cellFrameActive: w.cellFrameActive, landscapeDraws: w.landscapeDraws, drawnCells: w.drawnCellCount, wideCount: w.wideCount, wideDrawn: w.wideDrawn, wideNoCell: w.wideNoCell,
        dynRejected: w.dyn ? w.dyn.stats.rejected : null, lightStats: inst.objectLightStats ? JSON.parse(JSON.stringify(inst.objectLightStats)) : null, staticPool: inst.staticLights ? inst.staticLights.count : null, dynN: typeof inst.dynN === 'number' ? inst.dynN : null, viewerOn: inst.viewerLightOn === undefined ? null : inst.viewerLightOn,
        dump: (() => { const r = (a, n) => Array.from(a || []).slice(0, n).map((x) => Math.round(x * 100) / 100);
          const sp = inst.staticLights; return { dynSel: r(inst.dynSel, inst.dynN * 4), viewerLight: r(inst.viewerLight, 8), playerPos: r(inst.playerPos, 3), cam: r(inst.frameCamera, 3), maxStatic: inst.maxStatic, maxDynamic: inst.maxDynamic,
            ambientOverride: w.ambientOverride ? r(w.ambientOverride, 3) : null, statFirst: sp ? r(sp.data, 8 * 6) : null, statCount: sp ? sp.count : null, cellMeshLightSet: w.cellMeshLightSet,
            threeAmbient: window.__ac.sceneManager.scene.children.filter((c) => c.isLight).map((c) => ({ t: c.type, i: c.intensity, c: c.color ? c.color.getHex() : null, d: c.distance })).slice(0, 8) }; })(), cellFrameRecord: inst.cellFrameRecord ? JSON.parse(JSON.stringify(inst.cellFrameRecord)) : null,
        nearParts: (() => { const pp = inst.playerPos, sh = w.parts && w.parts.tex ? w.parts.tex.shadow : null, lt = inst.lightTable; if (!sh || !lt) return null;
          const f = new Float32Array(lt.bytes.buffer), iv = new Int32Array(lt.bytes.buffer), out = [], q = (x) => Math.round(x * 100) / 100;
          const nL = iv[0], nS = iv[1];
          for (let i = 0; i < w.partLimit && out.length < 80; i++) { const dx = w.cx[i] - pp[0], dy = w.cy[i] - pp[1], dz = w.cz[i] - pp[2]; if (dx * dx + dy * dy + dz * dz > 144 || !(w.rad[i] > 0)) continue;
            const o = i * 16, ls = sh[o + 13] | 0; let set = ls >= 255 ? ls - 256 : ls; const lights = [];
            if (set >= 0 && set < nS) for (let k = 0; k < 8; k++) { const li = iv[2052 + set * 8 + k]; if (li < 0 || li >= nL) break; const b = 4 + li * 8; lights.push([li, q(f[b] + lt.camera[0]), q(f[b + 1] + lt.camera[1]), q(f[b + 2] + lt.camera[2]), q(f[b + 3]), q(f[b + 4]), q(f[b + 5]), q(f[b + 6]), f[b + 7]]); }
            out.push({ i, c: [q(w.cx[i]), q(w.cy[i]), q(w.cz[i])], r: q(w.rad[i]), lc: [q(w.lcx[i]), q(w.lcy[i]), q(w.lcz[i])], lr: q(w.lrad[i]), fl: w.flags[i], ls, x: sh[o + 12], tr: q(sh[o + 14]), lum: q(sh[o + 15]), lights }); }
          return { nL, nS, parts: out }; })() };
    })() };
})()`;

const CAPTURE_CONSOLE_JS = `(() => {
  const m = window.__acgl2ProbeMsgs = [];
  for (const k of ['error', 'warn']) { const o = console[k].bind(console); console[k] = (...a) => { try { m.push({ type: k, text: a.map(String).join(' ').slice(0, 600) }); } catch (e) {} o(...a); }; }
  const l = console.log.bind(console); console.log = (...a) => { try { const t = a.map(String).join(' '); if (/acgl2/i.test(t)) m.push({ type: 'log', text: t.slice(0, 600) }); } catch (e) {} l(...a); };
  window.addEventListener('error', (e) => m.push({ type: 'pageerror', text: String(e.message).slice(0, 600) }));
  window.addEventListener('unhandledrejection', (e) => m.push({ type: 'rejection', text: String(e.reason).slice(0, 600) }));
})()`;

/** Page task: run `warm` frames of the game loop and return the last one as a PNG data URL (flipped to screen orientation). */
const captureTask = (warm: number): string => `(() => {
  const T = window.__twin, sm = window.__ac.sceneManager, gl = sm.renderer.getContext();
  if (!T || typeof T.loop !== 'function') return null;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, realRaf = window.requestAnimationFrame;
  const hadOwn = Object.prototype.hasOwnProperty.call(sm, 'render'), prev = sm.render;
  let buf = null;
  sm.render = function () { const r = prev.apply(this, arguments); if (buf) gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf); return r; };
  try {
    for (let i = 0; i <= ${warm}; i++) {
      if (i === ${warm}) buf = new Uint8Array(w * h * 4);
      window.requestAnimationFrame = () => 0;
      try { T.loop(performance.now()); } finally { window.requestAnimationFrame = realRaf; }
    }
  } finally { if (hadOwn) sm.render = prev; else delete sm.render; }
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'), img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) img.data.set(buf.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
})()`;

/** An experiment: page JS that changes one thing (and a revert), applied while acgl2 is on (`off`: while it is off). */
interface Experiment { name: string; acgl2: boolean; apply: string; revert: string }
const NO_OP = '0';
export const EXPERIMENTS: readonly Experiment[] = [
  { name: 'off', acgl2: false, apply: NO_OP, revert: NO_OP },
  { name: 'on', acgl2: true, apply: NO_OP, revert: NO_OP },
  { name: 'on-nofog', acgl2: true, apply: `(() => { const sm = window.__ac.sceneManager; window.__probeFog = sm.scene.fog; sm.scene.fog = null; })()`, revert: `(() => { window.__ac.sceneManager.scene.fog = window.__probeFog; delete window.__probeFog; })()` },
  { name: 'on-noPorted', acgl2: true, apply: `(() => { window.__ac.acgl2.knobs.noPorted = true; })()`, revert: `(() => { window.__ac.acgl2.knobs.noPorted = false; })()` },
  { name: 'on-stop-sky', acgl2: true, apply: `(() => { window.__ac.acgl2.knobs.stopAfter = 'sky'; })()`, revert: `(() => { window.__ac.acgl2.knobs.stopAfter = 'none'; })()` },
  { name: 'on-stop-opaque', acgl2: true, apply: `(() => { window.__ac.acgl2.knobs.stopAfter = 'opaque'; })()`, revert: `(() => { window.__ac.acgl2.knobs.stopAfter = 'none'; })()` },
  { name: 'on-stop-main', acgl2: true, apply: `(() => { window.__ac.acgl2.knobs.stopAfter = 'main'; })()`, revert: `(() => { window.__ac.acgl2.knobs.stopAfter = 'none'; })()` },
  // The viewer light off on BOTH sides (the host reads three's light, so one override switches it for three and for acgl2): the gap that is left is not the viewer light.
  { name: 'off-noviewer', acgl2: false, apply: `(() => { window.__ac.viewerLightOverride = false; })()`, revert: `(() => { window.__ac.viewerLightOverride = null; })()` },
  { name: 'on-noviewer', acgl2: true, apply: `(() => { window.__ac.viewerLightOverride = false; })()`, revert: `(() => { window.__ac.viewerLightOverride = null; })()` },
  // A4.6: the "Environment Detail Textures" option forced each way on the page (it drives three's building / environment detail variants AND acgl2's detail path),
  // then put back. Compare `<arm>-detail` with `<arm>-nodetail` for what the option does, and `off-*` with `on-*` for acgl2 against three at the same option.
  { name: 'off-detail', acgl2: false, apply: `(() => { const d = window.__ac.detailTexturing; window.__probeDetail = d.isEnabled; d.setEnabled(true); })()`, revert: `(() => { window.__ac.detailTexturing.setEnabled(window.__probeDetail); delete window.__probeDetail; })()` },
  { name: 'off-nodetail', acgl2: false, apply: `(() => { const d = window.__ac.detailTexturing; window.__probeDetail = d.isEnabled; d.setEnabled(false); })()`, revert: `(() => { window.__ac.detailTexturing.setEnabled(window.__probeDetail); delete window.__probeDetail; })()` },
  { name: 'on-detail', acgl2: true, apply: `(() => { const d = window.__ac.detailTexturing; window.__probeDetail = d.isEnabled; d.setEnabled(true); })()`, revert: `(() => { window.__ac.detailTexturing.setEnabled(window.__probeDetail); delete window.__probeDetail; })()` },
  { name: 'on-nodetail', acgl2: true, apply: `(() => { const d = window.__ac.detailTexturing; window.__probeDetail = d.isEnabled; d.setEnabled(false); })()`, revert: `(() => { window.__ac.detailTexturing.setEnabled(window.__probeDetail); delete window.__probeDetail; })()` },
  // The 2026-12-13 haze / dark-room report: the wide-part (Sky Rift) draw off, and the Enhanced `lights` look step off on both sides.
  { name: 'on-nofeedfx', acgl2: true, apply: `(() => { const k = window.__ac.acgl2.knobs.objects; window.__probeFeedFx = k.feedFx; k.feedFx = false; })()`, revert: `(() => { window.__ac.acgl2.knobs.objects.feedFx = window.__probeFeedFx; delete window.__probeFeedFx; })()` },
  { name: 'off-nolights', acgl2: false, apply: `(() => { window.__ac.gfx.setEffects({ lights: false }, { persist: false }); })()`, revert: `(() => { window.__ac.gfx.setEffects({ lights: true }, { persist: false }); })()` },
  { name: 'on-nolights', acgl2: true, apply: `(() => { window.__ac.gfx.setEffects({ lights: false }, { persist: false }); })()`, revert: `(() => { window.__ac.gfx.setEffects({ lights: true }, { persist: false }); })()` },
  { name: 'on-threeSky', acgl2: true, apply: `(() => { const k = window.__ac.acgl2.knobs; window.__probeK = k.threeSky; k.threeSky = true; })()`, revert: `(() => { window.__ac.acgl2.knobs.threeSky = window.__probeK; delete window.__probeK; })()` },
  { name: 'on-noparticles', acgl2: true, apply: `(() => { const k = window.__ac.acgl2.knobs; window.__probeK = k.particles; k.particles = false; })()`, revert: `(() => { window.__ac.acgl2.knobs.particles = window.__probeK; delete window.__probeK; })()` },
  { name: 'on-nohorizon', acgl2: true, apply: `(() => { const k = window.__ac.acgl2.knobs; window.__probeK = k.horizon; k.horizon = false; })()`, revert: `(() => { window.__ac.acgl2.knobs.horizon = window.__probeK; delete window.__probeK; })()` },
  { name: 'on-allObjects', acgl2: true, apply: `(() => window.__ac.acgl2.forceAllObjects())()`, revert: NO_OP },
];

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'a9b4-census'), label = flag('label', 'acgl2-probe');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const wanted = new Set(flag('experiments', EXPERIMENTS.map((e) => e.name).join(',')).split(','));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const out: Record<string, unknown> = { scenario: scenarioName };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[acgl2-probe] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      // The PerfPage seam has only evaluate, so the console is hooked inside the page and read back at the end.
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.setAcgl2 === 'function' && window.__ac)`);
      if (!has) { log('[acgl2-probe] the page has no acDebug.setAcgl2 (a player build, or a build before acgl2)'); return 3; }
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[acgl2-probe] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[acgl2-probe] the game loop callback was not found'); return 3; }
      out.world = await page.evaluate(WORLD_JS);
      out.off1 = await page.evaluate(READ_JS) as Reading;
      await page.evaluate(`window.acDebug.setAcgl2(true)`);
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        await page.waitForTimeout(1000);
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
      }
      out.built = built;
      await page.waitForTimeout(8000); // the world feed streams its blocks in over frames
      out.on = await page.evaluate(READ_JS) as Reading;
      out.knobsPresent = await page.evaluate(`!!(window.__ac.acgl2 && window.__ac.acgl2.knobs && typeof window.__ac.acgl2.forceAllObjects === 'function')`);
      const exps: Record<string, unknown> = {};
      for (const e of EXPERIMENTS) {
        if (!wanted.has(e.name)) continue;
        if (/^on-(noPorted|stop-sky|stop-opaque|stop-main|allObjects)$/.test(e.name) && out.knobsPresent !== true) { exps[e.name] = { skipped: 'no acgl2.knobs on this build' }; continue; }
        await page.evaluate(`window.acDebug.setAcgl2(${e.acgl2})`);
        await page.evaluate(e.apply);
        await page.waitForTimeout(1500);
        const url = await page.evaluate(captureTask(4)) as string | null;
        const reading = await page.evaluate(READ_JS) as Reading;
        const world = await page.evaluate(WORLD_JS);
        await page.evaluate(e.revert);
        if (typeof url === 'string' && url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, `${e.name}.png`), Buffer.from(url.slice(22), 'base64'));
        else log(`[acgl2-probe] ${e.name}: no capture`);
        exps[e.name] = { stats: (reading.stats as { draws?: number } | null), threeLights: reading.threeLights, world };
      }
      out.experiments = exps;
      await page.evaluate(`window.acDebug.setAcgl2(false)`); await page.waitForTimeout(2000);
      out.off2 = await page.evaluate(READ_JS) as Reading;
      const msgs = await page.evaluate(`window.__acgl2ProbeMsgs.slice(0, 40)`) as unknown[]; out.console = msgs;
      writeFileSync(join(dir, 'acgl2-probe.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[acgl2-probe] wrote ${join(dir, 'acgl2-probe.json')}`);
      log(`[acgl2-probe] world ${JSON.stringify(out.world)}`);
      log(`[acgl2-probe] on ${JSON.stringify(out.on)}`);
      log(`[acgl2-probe] experiments ${JSON.stringify(exps)}`);
      log(`[acgl2-probe] console (${msgs.length}): ${JSON.stringify(msgs.slice(0, 20))}`);
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[acgl2-probe] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
