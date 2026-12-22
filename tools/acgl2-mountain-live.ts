/**
 * acgl2-mountain-live: the live probe of the distant-mountain flicker (owner report 2026-12-21: far peaks appear and disappear, still or moving).
 *
 *   sim submit --class batch --no-page --budget 40m --source worktree:<abs path> --repo dreamweave-web --label mf-scan --pull runs-acgl2 -- \
 *     bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-mountain-live.ts --scenario mountain-owner --scan --out runs-acgl2/mf
 *
 * `--scan`: deterministic aimed shots (the camera aimed in-task, rendered once, read back; nothing moves between the arms) at azimuths 0..359 in steps of `--step` degrees, hfov 90, at each `--alts`
 * elevation, in four arms: `base`, `base2` (the control: the same again), `far2` (the camera far plane doubled: tests whether the far plane clips the ring's far peaks) and `nohz` (the horizon ring
 * hidden: tests which silhouettes the ring draws). Per azimuth it records how many pixels of the horizon band differ base vs base2 (noise), base vs far2 and base vs nohz.
 * `--still <secs>`: the live loop untouched for that long; per second a clip of the horizon band is taken and diffed against the previous one, with the page's per-frame books (draw distance,
 * dynamic resolution, horizon ring sectors, haze far) sampled every animation frame.
 * `--fog-cost` (distance rule: fog from the character): the paired cost of the per-pixel fog against retail's per-vertex fog, arms interleaved in one page, per scene (`--fog-scenes a,b`, `--chunks`, `--chunk-ms`); submit it `--class exclusive --machine midrange1`.
 * Writes <out>/mountain-live.json and a few PNG crops. Never reads or logs `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { LIVE_VIEWPORT, ablateGameUrl, defaultDeps } from './perf-ablate.ts';
import type { PerfScenario } from './lib/perf-scenario.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { HIDE_SKY_PARTICLES_JS, pinWorldLook } from './lib/acgl2-verify-run.ts';
import { AIM_CAMERA_JS } from './lib/gfx-ab-lib.ts';
import { DUSK_DAY_GROUP, DUSK_TOD } from './acgl2-live-haze.ts';

/** Installs the far-plane override: while `window.__mfFarAbs` is a number every `setLens` on the camera record uses it as the far plane (haze rewrites the plane each frame, so the override must sit inside setLens). */
const INSTALL_FAR_JS = `(() => {
  const rec = window.__ac.sceneManager.cameraRecord;
  if (rec.__mfWrapped) return true;
  const orig = rec.setLens.bind(rec);
  rec.setLens = (f, a, n, far) => orig(f, a, n, typeof window.__mfFarAbs === 'number' ? window.__mfFarAbs : far);
  rec.__mfWrapped = true;
  const h = window.__ac.acgl2.debugInstance().horizon;
  if (h && !h.__mfWrapped) {
    const draw = h.draw.bind(h), begin = h.beginFrame.bind(h);
    h.draw = (cam) => (window.__mfNoRing ? 0 : draw(cam));
    h.beginFrame = (v, p) => { begin(v, p); if (window.__mfNoCull) h.frustumKnown = false; };
    h.__mfWrapped = true;
  }
  return !!h;
})()`;
/** Installs the fog arm switch: while `window.__fogArm` is 'vertex' the frame's `fogFromCharacter` is forced off in `World.updateUniforms` (retail's per-vertex fog from the eye), else the build's own (per pixel from the character). `window.__fogW` is the Frame.fogOrigin.w the last frame carried. */
const INSTALL_FOG_JS = `(() => {
  const i = window.__ac.acgl2.debugInstance();
  const w = i && i.world;
  if (!w || typeof w.updateUniforms !== 'function') return false;
  if (w.__fogWrapped) return true;
  const orig = w.updateUniforms.bind(w);
  window.__fogArm = 'pixel';
  w.updateUniforms = (f) => { if (window.__fogArm === 'vertex') f.fogFromCharacter = false; orig(f); const o = w.frameUboInput.fogOrigin; window.__fogW = o ? o[3] : -1; };
  w.__fogWrapped = true;
  return true;
})()`;
const SET_ARM_JS = (far: number | null, noRing: boolean, noCull: boolean): string => `(() => { window.__mfNoRing = ${noRing}; window.__mfNoCull = ${noCull}; window.__mfFarAbs = ${far === null ? 'null' : far}; const r = window.__ac.sceneManager.cameraRecord; r.setLens(r.fovDeg, r.aspect, r.near, r.far); r.update(); return r.far; })()`;
const SHOT_JS = (look: { az: number; alt: number; hfov: number }): string => `(() => {
  ${AIM_CAMERA_JS}
  const sm = window.__ac.sceneManager, gl = sm.renderer.getContext();
  const unaim = aimCamera(${JSON.stringify(look)}, gl.drawingBufferWidth, gl.drawingBufferHeight, sm);
  try { sm.render(); return sm.renderer.domElement.toDataURL('image/png'); } finally { unaim(); }
})()`;
const BOOKS_JS = `(() => {
  const o = {};
  try { const r = window.__ac.sceneManager.cameraRecord; o.camFar = r.far; o.camNear = r.near; o.fov = r.fovDeg; } catch (e) { o.camErr = String(e); }
  try { const g = window.__ac.gfxDebug.info(); o.horizon = g.horizon || null; o.haze = g.haze || null; } catch (e) { o.gfxErr = String(e); }
  try { const i = window.acDebug.acgl2Info(); o.ring = i && i.horizon ? i.horizon : (i ? i.ring || null : null); } catch (e) { o.infoErr = String(e); }
  try { const d = window.__ac.sceneManager.dynamicResolution; o.dyn = d ? { ratio: d.ratio, steps: d.distanceSteps, changes: d.changes, sheds: d.sheds, restores: d.restores, floor: d.atRatioFloor } : null; } catch (e) { o.dynErr = String(e); }
  try { const h = window.__ac.acgl2.debugInstance().horizon; o.ringStats = h ? { active: h.active, stats: h.stats } : null; } catch (e) { o.ringErr = String(e); }
  return o;
})()`;
/** Per animation frame for `ms`: dt and the draw-distance books. A promise. */
const SAMPLER_JS = (ms: number): string => `new Promise((resolve) => {
  const out = []; const t0 = performance.now(); let last = t0;
  const step = () => {
    const now = performance.now();
    let steps = null, ratio = null, ring = null;
    try { const d = window.__ac.sceneManager.dynamicResolution; steps = d ? d.distanceSteps : null; ratio = d ? d.ratio : null; } catch (e) {}
    try { const h = window.__ac.acgl2.debugInstance().horizon; ring = h && h.stats ? [h.stats.sectors, h.stats.drawnTriangles, h.stats.culledSectors] : null; } catch (e) {}
    out.push([Math.round(now - t0), +(now - last).toFixed(1), steps, ratio, ring]); last = now;
    if (now - t0 < ${ms}) requestAnimationFrame(step); else resolve(out);
  };
  requestAnimationFrame(step);
})`;

export function bandDiff(a: PNG, b: PNG, y0: number, y1: number, tol = 12): number {
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = 0; x < a.width; x++) {
    const i = (y * a.width + x) * 4;
    if (Math.abs(a.data[i]! - b.data[i]!) > tol || Math.abs(a.data[i + 1]! - b.data[i + 1]!) > tol || Math.abs(a.data[i + 2]! - b.data[i + 2]!) > tol) n++;
  }
  return n;
}

async function main(argv: string[]): Promise<number> {
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') ? argv[i + 1]! : d; };
  const log = (s: string): void => { console.error(redactAll(s)); };
  const scenario = flag('scenario', 'mountain-owner');
  const step = Math.max(1, Number(flag('step', '8')) || 8);
  const alts = flag('alts', '2').split(',').map(Number);
  const hfovs = flag('hfovs', '90').split(',').map(Number);
  const stillSecs = Number(flag('still', '0')) || 0;
  const doScan = argv.includes('--scan');
  const out = resolve(flag('out', 'runs-acgl2/mf'));
  const base = process.env.AC_BASE;
  if (!base) { log('[mf] AC_BASE is not set: run this through tools/acgl2-live-twin.sh'); return 2; }
  if (!process.env.AC_ACCOUNT) { log('[mf] AC_ACCOUNT is not set'); return 2; }
  const deps = defaultDeps(log, { argv, attended: false });
  mkdirSync(out, { recursive: true });
  let sc: PerfScenario;
  try { sc = deps.loadScenario(scenario); } catch (e) { log(`[mf] ${(e as Error).message}`); return 2; }
  const report: Record<string, unknown> = { scenario, step, alts };
  let exit = 0;
  const env: NodeJS.ProcessEnv = { ...process.env, AC_BASE: base };
  delete env.AC_URL;
  const url = await ablateGameUrl(sc.pins, env, argv);
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'mountain', needsStaff: true, timing: true, viewport: LIVE_VIEWPORT, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
  const bp = { ...pp, front: async () => undefined, close: async () => undefined };
  const run = async (): Promise<void> => {
    const went = await deps.goto(pp, { ...sc, name: `mountain-${sc.name}`, measure: { ...sc.measure, settleMs: 8000 } });
    if (!went.arrived) throw new Error('the teleport did not arrive');
    if (!(await page.evaluate(`!!(window.acDebug && window.acDebug.acgl2Info && window.__ac && window.__ac.gfx && window.__ac.acgl2)`))) throw new Error('no acgl2 contract on the page');
    await pinWorldLook(bp, 2500, { timeOfDay: DUSK_TOD, dayGroup: DUSK_DAY_GROUP });
    await page.evaluate(HIDE_SKY_PARTICLES_JS);
    await page.waitForTimeout(6000);
    report.books0 = await page.evaluate(BOOKS_JS);
    log(`[mf] books0 ${JSON.stringify(report.books0)}`);
    report.gfx = await page.evaluate(`(() => { const g = window.__ac.gfx.get(); return { effects: g.effects, preset: g.preset, tier: g.tier || null }; })()`);
    log(`[mf] gfx ${JSON.stringify(report.gfx)}`);

    if (doScan) {
      const wrapped = await page.evaluate(INSTALL_FAR_JS);
      if (wrapped !== true) throw new Error('the horizon ring is not on the debug instance');
      const H = LIVE_VIEWPORT.height;
      const y0 = Math.floor(H * 0.2), y1 = Math.floor(H * 0.62);
      const read = async (look: { az: number; alt: number; hfov: number }): Promise<PNG> => { const u = (await page.evaluate(SHOT_JS(look))) as string; return PNG.sync.read(Buffer.from(u.slice(u.indexOf(',') + 1), 'base64')); };
      const camFar = (await page.evaluate(`window.__ac.sceneManager.cameraRecord.far`)) as number;
      const rows: Array<Record<string, unknown>> = [];
      const keep: Array<{ key: string; score: number; imgs: Record<string, PNG> }> = [];
      for (const alt of alts) for (const hfov of hfovs) {
        for (let az = 0; az < 360; az += step) {
          const look = { az, alt, hfov };
          await page.evaluate(SET_ARM_JS(null, false, false)); const base = await read(look); const base2 = await read(look);
          await page.evaluate(SET_ARM_JS(null, true, false)); const nohz = await read(look);
          await page.evaluate(SET_ARM_JS(camFar * 2, false, false)); const far2 = await read(look);
          await page.evaluate(SET_ARM_JS(null, false, true)); const nocull = await read(look);
          // The ring's own pixels: where hiding the ring changes the picture a lot (the sky drifts between renders, by far less).
          let ring = 0, noiseIn = 0, far2In = 0, nocullIn = 0;
          for (let y = y0; y < y1; y++) for (let x = 0; x < base.width; x++) {
            const i = (y * base.width + x) * 4;
            const d = (o: PNG): number => Math.max(Math.abs(base.data[i]! - o.data[i]!), Math.abs(base.data[i + 1]! - o.data[i + 1]!), Math.abs(base.data[i + 2]! - o.data[i + 2]!));
            if (d(nohz) > 24) { ring++; if (d(base2) > 12) noiseIn++; if (d(far2) > 12) far2In++; if (d(nocull) > 12) nocullIn++; }
          }
          const row = { alt, hfov, az, ringPx: ring, noiseIn, far2In, nocullIn };
          rows.push(row);
          const score = Math.max(far2In - noiseIn, nocullIn - noiseIn);
          keep.push({ key: `alt${alt}-h${hfov}-az${az}`, score, imgs: { base, far2, nocull, nohz } });
          keep.sort((a, b) => b.score - a.score); if (keep.length > 3) keep.length = 3;
        }
        log(`[mf] scan alt ${alt} hfov ${hfov} done`);
      }
      await page.evaluate(SET_ARM_JS(null, false, false));
      for (const k of keep) for (const [arm, f] of Object.entries(k.imgs)) {
        const crop = new PNG({ width: f.width, height: y1 - y0 });
        PNG.bitblt(f, crop, 0, y0, f.width, y1 - y0, 0, 0);
        writeFileSync(join(out, `scan-${k.key}-${arm}.png`), PNG.sync.write(crop));
      }
      report.scan = rows; report.kept = keep.map((k) => ({ key: k.key, score: k.score }));
      log(`[mf] scan rows ${rows.length}: ${rows.map((r) => `${r.alt}/${r.hfov}/${r.az}:ring${r.ringPx}/n${r.noiseIn}/f${r.far2In}/c${r.nocullIn}`).join(' ')}`);
    }

    if (argv.includes('--ringz')) {
      // Where the ring's vertices stand in view depth per camera yaw: clipped by the far plane, read as "sky" by the god rays (depth >= 0.9999995 at this plane), or ordinary. Analytic, from the ring's own vertices and the camera record.
      const res = await page.evaluate(`(() => {
        const rec = window.__ac.sceneManager.cameraRecord, h = window.__ac.acgl2.debugInstance().horizon;
        const n = rec.near, f = rec.far, eps = 1 - 0.9999995, zSky = 1 / (1 / f + (eps / n) * (1 - n / f));
        const cam = [rec.pos[0], rec.pos[1], rec.pos[2]];
        const out = { near: n, far: f, zSky, cam, yaws: [] };
        for (let a = 0; a < 360; a += 5) {
          const fx = Math.sin(a * Math.PI / 180), fz = Math.cos(a * Math.PI / 180);
          let total = 0, ordinary = 0, sky = 0, clipped = 0, behind = 0;
          for (const s of h.list) { const v = s.verts; for (let i = 0; i < v.length; i += 9) {
            const dx = v[i] - cam[0], dy = v[i + 1] - cam[1], dz = v[i + 2] - cam[2], r = Math.hypot(dx, dy, dz), z = dx * fx + dz * fz;
            if (z <= 0 || Math.abs(dx * fz - dz * fx) / z > 1.0) { behind++; continue; }
            total++; if (z >= f) clipped++; else if (z >= zSky) sky++; else ordinary++;
          } }
          out.yaws.push([a, total, ordinary, sky, clipped]);
        }
        return out;
      })()`);
      report.ringz = res;
      const r = res as { near: number; far: number; zSky: number; yaws: number[][] };
      log(`[mf] ringz near ${r.near} far ${r.far} zSky ${r.zSky.toFixed(1)}; yaw: [total, ordinary, skyClassed, clipped] ${r.yaws.map((y) => `${y[0]}:${y[1]}/${y[2]}/${y[3]}/${y[4]}`).join(' ')}`);
    }

    if (argv.includes('--series')) {
      // Paired before / after of the far-plane change at one pose: per yaw the same render with the far plane forced to the build's value WITHOUT the ring-aware part (`--before-far`, default 6192, what the
      // branch point sets) and with the build's own plane (after). God rays on, level camera. Writes <out>/pair-NN.png (before above after, the horizon band) and per-yaw counts.
      const wrapped = await page.evaluate(INSTALL_FAR_JS);
      if (wrapped !== true) throw new Error('the horizon ring is not on the debug instance');
      const beforeFar = Number(flag('before-far', '6192'));
      const y0n = Number(flag('yfrom', '260')), y1n = Number(flag('yto', '345')), ys = Number(flag('ystep', '5'));
      const H = LIVE_VIEWPORT.height, by0 = Math.floor(H * 0.22), by1 = Math.floor(H * 0.58);
      const read = async (look: { az: number; alt: number; hfov: number }): Promise<PNG> => { const u = (await page.evaluate(SHOT_JS(look))) as string; return PNG.sync.read(Buffer.from(u.slice(u.indexOf(',') + 1), 'base64')); };
      const rowsS: Array<Record<string, unknown>> = [];
      let idx = 0;
      report.gfxGodRays = await page.evaluate(`window.__ac.gfx.get().effects.godRays`);
      for (let az = y0n; az <= y1n; az += ys) {
        const look = { az: az % 360, alt: Number(flag('alt', '2')), hfov: 90 };
        await page.evaluate(SET_ARM_JS(beforeFar, false, false)); const before = await read(look); const before2 = await read(look);
        await page.evaluate(SET_ARM_JS(null, false, false)); const farUsed = (await page.evaluate(`window.__ac.sceneManager.cameraRecord.far`)) as number; await page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`); const after = await read(look);
        const h = by1 - by0, pair = new PNG({ width: before.width, height: h * 2 + 4 });
        pair.data.fill(255);
        PNG.bitblt(before, pair, 0, by0, before.width, h, 0, 0); PNG.bitblt(after, pair, 0, by0, after.width, h, 0, h + 4);
        writeFileSync(join(out, `pair-${String(idx++).padStart(2, '0')}.png`), PNG.sync.write(pair));
        rowsS.push({ az, noiseBeforeVsBefore2: bandDiff(before, before2, by0, by1), beforeVsAfter: bandDiff(before, after, by0, by1), farAfter: farUsed });
      }
      report.series = rowsS;
      log(`[mf] series godRays=${String(report.gfxGodRays)} beforeFar=${beforeFar}: ${rowsS.map((r) => `${r.az}:n${r.noiseBeforeVsBefore2}/d${r.beforeVsAfter}/far${r.farAfter}`).join(' ')}`);
    }

    if (argv.includes('--cost')) {
      // Paired cost of the plane change: the far plane forced to the branch point's value (before) vs the build's own (after), interleaved in short chunks in ONE page, per scene. Submit it exclusive on a perf machine.
      const wrapped = await page.evaluate(INSTALL_FAR_JS);
      if (wrapped !== true) throw new Error('the horizon ring is not on the debug instance');
      const beforeFar = Number(flag('before-far', '6192'));
      const names = flag('cost-scenes', scenario).split(',').filter(Boolean);
      const chunks = Number(flag('chunks', '12')), chunkMs = Number(flag('chunk-ms', '3000'));
      const SAMP = (ms: number): string => `new Promise((resolve) => { const dt = [], fm = []; const t0 = performance.now(); let last = t0; const step = () => { const now = performance.now(); dt.push(now - last); const a = window.__ac && window.__ac.acgl2; fm.push(a && typeof a.frameMs === 'number' ? a.frameMs : 0); last = now; if (now - t0 < ${ms}) requestAnimationFrame(step); else resolve({ dt, fm }); }; requestAnimationFrame(step); })`;
      const q = (xs: number[], f: number): number => { const t = [...xs].sort((a, b) => a - b); return t[Math.min(t.length - 1, Math.floor(f * t.length))]!; };
      const costs: Array<Record<string, unknown>> = [];
      for (const name of names) {
        const sc2 = deps.loadScenario(name);
        if (name !== scenario) { const w2 = await deps.goto(pp, { ...sc2, name: `mountain-cost-${name}`, measure: { ...sc2.measure, settleMs: 8000 } }); if (!w2.arrived) throw new Error(`${name}: the teleport did not arrive`); }
        // The scene's own look (time of day, day group: night and rain have short fog), not the dusk the other modes pin.
        await pinWorldLook(bp, 2500, { timeOfDay: Number(sc2.pins.timeOfDay), dayGroup: sc2.pins.dayGroup as number | string });
        await page.evaluate(HIDE_SKY_PARTICLES_JS);
        await page.waitForTimeout(6000);
        // The plane the unmodified build would have here: the retail 4000 or the fog end plus the margin (192), whichever is further (--before-far forces one value for every scene).
        const fogEndNow = (await page.evaluate(`(window.__ac.gfxDebug.info().haze || {}).fogEnd`)) as number;
        const beforeScene = flag('before-far', '') !== '' ? beforeFar : Math.max(4000, fogEndNow + 192);
        const acc: Record<string, { dt: number[]; fm: number[] }> = { before: { dt: [], fm: [] }, after: { dt: [], fm: [] } };
        const farSeen: Record<string, number> = {};
        for (let c = 0; c < chunks; c++) {
          for (const arm of (c % 2 === 0 ? ['before', 'after'] : ['after', 'before']) as Array<'before' | 'after'>) {
            await page.evaluate(SET_ARM_JS(arm === 'before' ? beforeScene : null, false, false));
            await page.waitForTimeout(700);
            farSeen[arm] = (await page.evaluate(`window.__ac.sceneManager.cameraRecord.far`)) as number;
            const r = (await page.evaluate(SAMP(chunkMs))) as { dt: number[]; fm: number[] };
            acc[arm]!.dt.push(...r.dt.slice(5)); acc[arm]!.fm.push(...r.fm.slice(5));
          }
        }
        await page.evaluate(SET_ARM_JS(null, false, false));
        const row = (a: 'before' | 'after') => ({ frames: acc[a]!.dt.length, far: farSeen[a], medianDtMs: +q(acc[a]!.dt, 0.5).toFixed(3), p95DtMs: +q(acc[a]!.dt, 0.95).toFixed(3), meanCpuFrameMs: +(acc[a]!.fm.reduce((x, y) => x + y, 0) / Math.max(1, acc[a]!.fm.length)).toFixed(3), medianCpuFrameMs: +q(acc[a]!.fm, 0.5).toFixed(3) });
        costs.push({ scene: name, fogEnd: fogEndNow, chunks, chunkMs, before: row('before'), after: row('after') });
        log(`[mf] cost ${name}: ${JSON.stringify(costs[costs.length - 1])}`);
      }
      report.cost = costs;
    }

    if (argv.includes('--fog-cost')) {
      // Paired cost of the distance rule's per-pixel fog (the build's own, from the character) vs retail's per-vertex fog from the eye (the same build with `FrameInput.fogFromCharacter` forced off), the arms interleaved in short
      // chunks in ONE page, per scene. The switch is a wrapper on the world's `updateUniforms` (the frame input's flag is overwritten there), so nothing else differs. Submit it exclusive on a perf machine.
      const wrapped = await page.evaluate(INSTALL_FOG_JS);
      if (wrapped !== true) throw new Error('the acgl2 world is not on the debug instance');
      const names = flag('fog-scenes', 'mountain-owner,mountain-owner-night,mountain-owner-rain,holtburg-town-view').split(',').filter(Boolean);
      const chunks = Number(flag('chunks', '12')), chunkMs = Number(flag('chunk-ms', '3000'));
      const SAMP = (ms: number): string => `new Promise((resolve) => { const dt = [], fm = []; const t0 = performance.now(); let last = t0; const step = () => { const now = performance.now(); dt.push(now - last); const a = window.__ac && window.__ac.acgl2; fm.push(a && typeof a.frameMs === 'number' ? a.frameMs : 0); last = now; if (now - t0 < ${ms}) requestAnimationFrame(step); else resolve({ dt, fm }); }; requestAnimationFrame(step); })`;
      const q = (xs: number[], f: number): number => { const t = [...xs].sort((a, b) => a - b); return t[Math.min(t.length - 1, Math.floor(f * t.length))]!; };
      const costs: Array<Record<string, unknown>> = [];
      for (const name of names) {
        const sc2 = deps.loadScenario(name);
        if (name !== scenario) { const w2 = await deps.goto(pp, { ...sc2, name: `fog-cost-${name}`, measure: { ...sc2.measure, settleMs: 8000 } }); if (!w2.arrived) throw new Error(`${name}: the teleport did not arrive`); }
        await pinWorldLook(bp, 2500, { timeOfDay: Number(sc2.pins.timeOfDay), dayGroup: sc2.pins.dayGroup as number | string });
        await page.evaluate(HIDE_SKY_PARTICLES_JS);
        await page.waitForTimeout(6000);
        const acc: Record<string, { dt: number[]; fm: number[] }> = { perVertex: { dt: [], fm: [] }, perPixel: { dt: [], fm: [] } };
        const wSeen: Record<string, number> = {};
        for (let c = 0; c < chunks; c++) {
          for (const arm of (c % 2 === 0 ? ['perVertex', 'perPixel'] : ['perPixel', 'perVertex']) as Array<'perVertex' | 'perPixel'>) {
            await page.evaluate(`window.__fogArm = ${JSON.stringify(arm === 'perVertex' ? 'vertex' : 'pixel')}`);
            await page.waitForTimeout(700);
            wSeen[arm] = (await page.evaluate(`window.__fogW`)) as number; // Frame.fogOrigin.w the last frame carried: 1 = per pixel, 0 = per vertex
            const r = (await page.evaluate(SAMP(chunkMs))) as { dt: number[]; fm: number[] };
            acc[arm]!.dt.push(...r.dt.slice(5)); acc[arm]!.fm.push(...r.fm.slice(5));
          }
        }
        await page.evaluate(`window.__fogArm = 'pixel'`);
        const row = (a: 'perVertex' | 'perPixel') => ({ frames: acc[a]!.dt.length, originW: wSeen[a], medianDtMs: +q(acc[a]!.dt, 0.5).toFixed(3), p95DtMs: +q(acc[a]!.dt, 0.95).toFixed(3), meanCpuFrameMs: +(acc[a]!.fm.reduce((x, y) => x + y, 0) / Math.max(1, acc[a]!.fm.length)).toFixed(3), medianCpuFrameMs: +q(acc[a]!.fm, 0.5).toFixed(3) });
        costs.push({ scene: name, chunks, chunkMs, perVertex: row('perVertex'), perPixel: row('perPixel') });
        log(`[mf] fog-cost ${name}: ${JSON.stringify(costs[costs.length - 1])}`);
      }
      report.fogCost = costs;
    }

    if (argv.includes('--gr')) {
      // Does the far plane's "sky" depth (god rays) explain the far-plane sensitivity of the ring? Pass 1 god rays ON (base, base2, nohz, far2), pass 2 god rays OFF (gr0, gr0b, gr0far2); per-yaw counts inside the ring's own pixels.
      const wrapped = await page.evaluate(INSTALL_FAR_JS);
      if (wrapped !== true) throw new Error('the horizon ring is not on the debug instance');
      const H = LIVE_VIEWPORT.height;
      const y0 = Math.floor(H * 0.2), y1 = Math.floor(H * 0.62);
      const read = async (look: { az: number; alt: number; hfov: number }): Promise<PNG> => { const u = (await page.evaluate(SHOT_JS(look))) as string; return PNG.sync.read(Buffer.from(u.slice(u.indexOf(',') + 1), 'base64')); };
      const camFar = (await page.evaluate(`window.__ac.sceneManager.cameraRecord.far`)) as number;
      const rows: Array<Record<string, unknown>> = [];
      const keep: Array<{ key: string; score: number; imgs: Record<string, PNG> }> = [];
      for (const alt of alts) {
        const pass1 = new Map<number, { base: PNG; nohz: PNG; noise: number; far2: number }>();
        await page.evaluate(`window.__ac.gfx.setEffects({ godRays: true }, { persist: false })`); await page.waitForTimeout(2000);
        for (let az = 0; az < 360; az += step) {
          const look = { az, alt, hfov: 90 };
          await page.evaluate(SET_ARM_JS(null, false, false)); const base = await read(look); const base2 = await read(look);
          await page.evaluate(SET_ARM_JS(null, true, false)); const nohz = await read(look);
          await page.evaluate(SET_ARM_JS(camFar * 2, false, false)); const far2 = await read(look);
          await page.evaluate(SET_ARM_JS(null, false, false));
          const cnt = (a: PNG, b: PNG, mask: PNG): number => { let n = 0; for (let y = y0; y < y1; y++) for (let x = 0; x < a.width; x++) { const i = (y * a.width + x) * 4; if (Math.max(Math.abs(base.data[i]! - mask.data[i]!), Math.abs(base.data[i + 1]! - mask.data[i + 1]!), Math.abs(base.data[i + 2]! - mask.data[i + 2]!)) <= 24) continue; if (Math.max(Math.abs(a.data[i]! - b.data[i]!), Math.abs(a.data[i + 1]! - b.data[i + 1]!), Math.abs(a.data[i + 2]! - b.data[i + 2]!)) > 12) n++; } return n; };
          let ring = 0; for (let y = y0; y < y1; y++) for (let x = 0; x < base.width; x++) { const i = (y * base.width + x) * 4; if (Math.max(Math.abs(base.data[i]! - nohz.data[i]!), Math.abs(base.data[i + 1]! - nohz.data[i + 1]!), Math.abs(base.data[i + 2]! - nohz.data[i + 2]!)) > 24) ring++; }
          pass1.set(az, { base, nohz, noise: cnt(base, base2, nohz), far2: cnt(base, far2, nohz) });
          rows.push({ alt, az, ringPx: ring, noiseGrOn: pass1.get(az)!.noise, far2GrOn: pass1.get(az)!.far2 });
          void keep;
        }
        await page.evaluate(`window.__ac.gfx.setEffects({ godRays: false }, { persist: false })`); await page.waitForTimeout(2500);
        const stateOff = await page.evaluate(`window.__ac.gfx.get().effects.godRays`);
        log(`[mf] godRays effect now ${String(stateOff)}`);
        for (let az = 0; az < 360; az += step) {
          const look = { az, alt, hfov: 90 };
          const p1 = pass1.get(az)!;
          await page.evaluate(SET_ARM_JS(null, false, false)); const gr0 = await read(look); const gr0b = await read(look);
          await page.evaluate(SET_ARM_JS(camFar * 2, false, false)); const gr0far2 = await read(look);
          await page.evaluate(SET_ARM_JS(null, false, false));
          const cnt = (a: PNG, b: PNG): number => { let n = 0; for (let y = y0; y < y1; y++) for (let x = 0; x < a.width; x++) { const i = (y * a.width + x) * 4; if (Math.max(Math.abs(p1.base.data[i]! - p1.nohz.data[i]!), Math.abs(p1.base.data[i + 1]! - p1.nohz.data[i + 1]!), Math.abs(p1.base.data[i + 2]! - p1.nohz.data[i + 2]!)) <= 24) continue; if (Math.max(Math.abs(a.data[i]! - b.data[i]!), Math.abs(a.data[i + 1]! - b.data[i + 1]!), Math.abs(a.data[i + 2]! - b.data[i + 2]!)) > 12) n++; } return n; };
          const row = rows.find((r) => r.alt === alt && r.az === az)!;
          row.godrays = cnt(p1.base, gr0); row.noiseGrOff = cnt(gr0, gr0b); row.far2GrOff = cnt(gr0, gr0far2);
          const score = (row.far2GrOn as number) - (row.noiseGrOn as number);
          keep.push({ key: `alt${alt}-az${az}`, score, imgs: { base: p1.base, far2: p1.base, gr0, gr0far2 } });
          keep.sort((a, b) => b.score - a.score); if (keep.length > 2) keep.length = 2;
        }
        await page.evaluate(`window.__ac.gfx.setEffects({ godRays: true }, { persist: false })`);
      }
      report.gr = rows;
      log(`[mf] gr rows ${rows.length}: ${rows.map((r) => `${r.alt}/${r.az}:ring${r.ringPx}/nOn${r.noiseGrOn}/far2On${r.far2GrOn}/gr${r.godrays}/nOff${r.noiseGrOff}/far2Off${r.far2GrOff}`).join(' ')}`);
    }

    if (argv.includes('--invar')) {
      // View invariance: a fixed world direction must keep its colour whatever the camera yaw is. Level camera (alt 0), hfov 90, yaw steps; ring pixels only (hiding the ring changes them a lot).
      const wrapped = await page.evaluate(INSTALL_FAR_JS);
      if (wrapped !== true) throw new Error('the horizon ring is not on the debug instance');
      const ystep = Math.max(1, Number(flag('ystep', '2.5')) || 2.5);
      if (argv.includes('--nogr')) { await page.evaluate(`window.__ac.gfx.setEffects({ godRays: false }, { persist: false })`); await page.waitForTimeout(2500); report.godRays = await page.evaluate(`window.__ac.gfx.get().effects.godRays`); }
      const D = Math.PI / 180, W = LIVE_VIEWPORT.width, Hh = LIVE_VIEWPORT.height, tx = Math.tan(45 * D), ty = tx * Hh / W;
      const read = async (look: { az: number; alt: number; hfov: number }): Promise<PNG> => { const u = (await page.evaluate(SHOT_JS(look))) as string; return PNG.sync.read(Buffer.from(u.slice(u.indexOf(',') + 1), 'base64')); };
      type Obs = { a: number; rgb: [number, number, number]; ring: boolean };
      const dirs = new Map<string, Obs[]>();
      const farAbs = argv.includes('--far2') ? ((await page.evaluate(`window.__ac.sceneManager.cameraRecord.far`)) as number) * 2 : null;
      report.farAbs = farAbs;
      const yLo = Number(flag('ymin', '0')), yHi = Number(flag('ymax', '360'));
      for (let a = yLo; a < yHi; a += ystep) {
        await page.evaluate(SET_ARM_JS(farAbs, false, false)); const base = await read({ az: a % 360, alt: 0, hfov: 90 });
        await page.evaluate(SET_ARM_JS(farAbs, true, false)); const nohz = await read({ az: a % 360, alt: 0, hfov: 90 });
        await page.evaluate(SET_ARM_JS(farAbs, true, false)); const nohz2 = await read({ az: a % 360, alt: 0, hfov: 90 });
        await page.evaluate(SET_ARM_JS(farAbs, false, false));
        const ar = a * D, fx = Math.sin(ar), fz = Math.cos(ar), rx = -Math.cos(ar), rz = Math.sin(ar);
        for (let phi = 0; phi < 360; phi += ystep) {
          const off = ((phi - (a % 360) + 540) % 360) - 180;
          if (Math.abs(off) > 38) continue;
          for (let e = 0.5; e <= 7; e += 0.5) {
            const pr = phi * D, er = e * D, wx = Math.cos(er) * Math.sin(pr), wy = Math.sin(er), wz = Math.cos(er) * Math.cos(pr);
            const cz = wx * fx + wz * fz, cx = wx * rx + wz * rz;
            if (cz <= 0.01) continue;
            const nx = cx / cz / tx, ny = wy / cz / ty;
            const px = Math.round((nx + 1) / 2 * (W - 1)), py = Math.round((1 - ny) / 2 * (Hh - 1));
            if (px < 0 || px >= base.width || py < 0 || py >= base.height) continue;
            const i = (py * base.width + px) * 4;
            const ring = Math.max(Math.abs(base.data[i]! - nohz.data[i]!), Math.abs(base.data[i + 1]! - nohz.data[i + 1]!), Math.abs(base.data[i + 2]! - nohz.data[i + 2]!)) > 24 && Math.max(Math.abs(nohz.data[i]! - nohz2.data[i]!), Math.abs(nohz.data[i + 1]! - nohz2.data[i + 1]!), Math.abs(nohz.data[i + 2]! - nohz2.data[i + 2]!)) <= 6;
            const k = `${phi}/${e}`; let l = dirs.get(k); if (!l) { l = []; dirs.set(k, l); }
            l.push({ a: a % 360, rgb: [base.data[i]!, base.data[i + 1]!, base.data[i + 2]!], ring });
          }
        }
      }
      const bins = [0, 10, 20, 30, 40].map(() => ({ n: 0, sum: 0, big: 0 }));
      const worst: Array<{ dir: string; spread: number; series: string }> = [];
      let used = 0;
      for (const [k, l] of dirs) {
        const rl = l.filter((o) => o.ring);
        if (rl.length < 8 || rl.length < l.length * 0.4) continue;
        used++;
        const med = [0, 1, 2].map((c) => { const v = rl.map((o) => o.rgb[c]!).sort((x, y) => x - y); return v[v.length >> 1]!; });
        let spread = 0;
        for (const o of rl) {
          const dv = Math.max(Math.abs(o.rgb[0] - med[0]!), Math.abs(o.rgb[1] - med[1]!), Math.abs(o.rgb[2] - med[2]!));
          spread = Math.max(spread, dv);
          const phi = Number(k.split('/')[0]); const off = Math.abs(((phi - o.a + 540) % 360) - 180);
          const b = bins[Math.min(4, Math.floor(off / 10))]!; b.n++; b.sum += dv; if (dv > 12) b.big++;
        }
        worst.push({ dir: k, spread, series: rl.map((o) => `${o.a}:${o.rgb.join(',')}`).join(' ') });
      }
      worst.sort((x, y) => y.spread - x.spread);
      report.invar = { total: dirs.size, obs: [...dirs.values()].reduce((n, l) => n + l.length, 0), ringObs: [...dirs.values()].reduce((n, l) => n + l.filter((o) => o.ring).length, 0), ringDirsUsed: used, offsetBins: bins.map((b, i) => ({ offDeg: `${i * 10}-${i * 10 + 10}`, n: b.n, meanAbsDev: b.n ? +(b.sum / b.n).toFixed(2) : null, shareOver12: b.n ? +(b.big / b.n).toFixed(4) : null })), worst: worst.slice(0, 15) };
      log(`[mf] invar dirs ${used} bins ${JSON.stringify((report.invar as { offsetBins: unknown }).offsetBins)}`);
      log(`[mf] invar worst ${JSON.stringify(worst.slice(0, 6))}`);
    }

    if (stillSecs > 0) {
      const H = LIVE_VIEWPORT.height, W = LIVE_VIEWPORT.width;
      const clip = { x: 0, y: Math.floor(H * 0.2), width: W, height: Math.floor(H * 0.42) };
      const sampler = page.evaluate(SAMPLER_JS(stillSecs * 1000)) as Promise<unknown>;
      const shots: Array<{ t: number; diff: number; books?: unknown }> = [];
      let prev: PNG | null = null;
      const t0 = Date.now();
      while (Date.now() - t0 < stillSecs * 1000) {
        const png = PNG.sync.read(await page.screenshot({ clip }));
        if (prev) {
          const dv = bandDiff(prev, png, 0, png.height, 10);
          shots.push({ t: Math.round((Date.now() - t0) / 100) / 10, diff: dv });
          if (dv > 40000) { // a large change on a still camera: keep both frames and the books at that moment
            const tag = String(shots[shots.length - 1]!.t).replace('.', '_');
            writeFileSync(join(out, `spike-${tag}-prev.png`), PNG.sync.write(prev)); writeFileSync(join(out, `spike-${tag}-cur.png`), PNG.sync.write(png));
            shots[shots.length - 1]!.books = await page.evaluate(BOOKS_JS);
          }
        }
        if (shots.length % 5 === 0) { const b = await page.evaluate(BOOKS_JS); shots[shots.length - 1] && (shots[shots.length - 1]!.books = b); }
        if (shots.length === 3 || shots.length === 20) writeFileSync(join(out, `still-${shots.length}.png`), PNG.sync.write(png));
        prev = png;
        await page.waitForTimeout(300);
      }
      report.stillShots = shots;
      const samples = (await sampler) as Array<[number, number, number | null, number | null, number[] | null]>;
      const dts = samples.map((s) => s[1]).sort((a, b) => a - b);
      const stepsSeen = [...new Set(samples.map((s) => s[2]))];
      const ringSeen = [...new Set(samples.map((s) => JSON.stringify(s[4])))];
      report.stillSummary = { frames: samples.length, medianDt: dts[dts.length >> 1], p95Dt: dts[Math.floor(dts.length * 0.95)], maxDt: dts[dts.length - 1], distanceStepsSeen: stepsSeen, ringBooksSeen: ringSeen.slice(0, 12), ratioSeen: [...new Set(samples.map((s) => s[3]))].slice(0, 12) };
      log(`[mf] still ${JSON.stringify(report.stillSummary)}`);
      log(`[mf] still diffs ${shots.map((s) => `${s.t}:${s.diff}`).join(' ')}`);
      report.booksEnd = await page.evaluate(BOOKS_JS);
    }
  };
  try { await deps.runLive(async () => { await run(); return exit; }); } catch (e) { log(`[mf] FAILED ${redactAll((e as Error).message).slice(0, 400)}`); exit = exit || 3; } finally { await deps.closeOwnPages(); writeFileSync(join(out, 'mountain-live.json'), JSON.stringify(report, null, 1)); }
  console.log(`MOUNTAIN_LIVE dir=${out} exit=${exit}`);
  return exit;
}

if (process.argv[1] && /acgl2-mountain-live\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[mf] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
