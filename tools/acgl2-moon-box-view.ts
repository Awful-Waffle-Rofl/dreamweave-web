/**
 * acgl2-moon-box-view: the live look at the moon discs and the square a moon quad can leave around them (debug build). At night, with the High preset, it aims the camera at each shown moon and,
 * for every shot, in ONE page task per step (nothing moves between the frames):
 *
 *   1. the key toggles (skipped with --halo-only): the same view with each effect key off in turn and with every key off, as how many pixels differ from the baseline. A coarse look: the frames
 *      also move (clouds, stars), so a toggle shows WHICH key changes the picture, not a quad edge;
 *   2. the halo experiment (the evidence for the moon box, PR #849): for a moon whose sky object has an edge-faded halo batch, the frame with the halo batch hidden is subtracted from the frame with it,
 *      with the vivid grade on and off, x10 amplified (`halo-vividOn-diff10x.png`, `halo-vividOff-diff10x.png`). A square in the "on" difference and none in the "off" one is the vivid-grade box.
 *      `<shot>-halo.json` holds the luminance of that difference along eight rays and the grade-mode frame counters (`gradeFrames`: the inline path must be the one in use).
 *   --sun looks at the sun disc instead (clock 0.78 is a low evening sun; `--times 0.78`): the experiment then hides the whole sun object, so the difference is the sun quad's own draw (the pale
 *   rectangle seen around the sun with vividGrade on, `halo-vividOn-diff10x.png`).
 *   Also per shot: the sky pass's own state for the moon (`sky.objs`: edge-fade rows, scale, disc batch) and the luminance along eight rays of the baseline frame.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-moon-box-view.ts --halo-only --times 0.04,0.09,0.2 --scenarios eastham-square-night --label moon-box --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/<scenario>/<shot>-base.png`, `<shot>-<variant>.png` for the saved variants, and `views.json`. Exit 0 when every shot ran, 3 when the page did not load, has no acgl2 or no moon
 * was shown at any clock value tried. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { AIM_CAMERA_JS } from './lib/gfx-ab-lib.ts';
import { CAPTURE_CONSOLE_JS } from './lib/acgl2-live-read.ts';
import { skyDiscDirection, type SkyDisc } from '../packages/world-geom/src/records/skyDisc.ts';

const KEYS = ['vividGrade', 'grade', 'sunGlare', 'godRays', 'skydetail', 'sky', 'clouds', 'hemi', 'haze'] as const;
const KEYS_RUN: string[] = process.argv.includes('--halo-only') ? [] : [...KEYS];
const SAVE = new Set(['allOff', 'vividGrade', 'grade', 'skydetail']);

/** Page task: set the clock and High, settle, answer the shown discs (the fields skyDiscDirection reads). */
const DISCS_JS = (t: number): string => `(async () => {
  window.acDebug.freezeTimeOfDay(${t});
  window.__ac.gfx.setPreset('high', { persist: false });
  for (let i = 0; i < 8; i++) { await new Promise((r) => requestAnimationFrame(() => r(null))); }
  return window.__ac.skybox.discs.discs.map((d) => ({ gfxId: d.gfxId, kind: d.kind, shown: d.shown, cx: d.cx, cy: d.cy, cz: d.cz, rotY: d.rotY, rotZ: d.rotZ, posX: d.posX, posY: d.posY, posZ: d.posZ }));
})()`;

/** Page task: the sky pass's state for one gfx object. */
const STATE_JS = (gfx: number): string => `(() => {
  const i = window.__ac.acgl2.debugInstance(); const s = i && i.sky; if (!s) return null;
  const o = (s.objs || []).filter((x) => x.gfx === ${gfx}).map((x) => ({ gfx: x.gfx, scale: x.scale, fade: x.fade ? Array.from(x.fade) : null, batchStart: x.batchStart, batchEnd: x.batchEnd, discRow: x.disc ? x.disc.row : null, baked: !!(x.disc && x.disc.ob) }));
  return { follow: s.follow === true, detailActive: !!(s.detail && s.detail.active), objs: o };
})()`;

/** Page task: one shot. Aim, grab the baseline, then each variant, restoring the High preset between them; the ray profile of the baseline and of the all-off frame. */
const SHOT_JS = (look: { az: number; alt: number; hfov: number }): string => `(() => {
  ${AIM_CAMERA_JS}
  const ac = window.__ac, sm = ac.sceneManager, gfx = ac.gfx, gl = sm.renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const grab = () => { const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const png = (px) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d'); const img = x.createImageData(w, h);
    for (let y = 0; y < h; y++) img.data.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255; x.putImageData(img, 0, 0); return c.toDataURL('image/png'); };
  const lum = (px, x, y) => { x = Math.max(1, Math.min(w - 2, Math.round(x))); y = Math.max(1, Math.min(h - 2, Math.round(y))); let s = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const k = ((y + dy) * w + (x + dx)) * 4; s += px[k] + px[k + 1] + px[k + 2]; } return Math.round(s / 27); };
  const rays = (px) => { const out = []; const cx = w / 2, cy = h / 2, R = Math.min(w, h) / 2 - 2;
    for (let a = 0; a < 8; a++) { const th = a * Math.PI / 4, row = []; for (let r = 0; r <= R; r += 8) row.push(lum(px, cx + Math.cos(th) * r, cy - Math.sin(th) * r)); out.push(row); } return out; };
  const settle = () => { sm.render(); sm.render(); };
  const unaim = aimCamera(${JSON.stringify(look)}, w, h, sm);
  try {
    gfx.setPreset('high', { persist: false }); settle();
    const base = grab(); const baseRays = rays(base);
    const variants = {};
    const run = (name, apply) => { apply(); settle(); const px = grab(); let n = 0, max = 0;
      for (let i = 0; i < base.length; i += 4) { const d = Math.max(Math.abs(px[i] - base[i]), Math.abs(px[i + 1] - base[i + 1]), Math.abs(px[i + 2] - base[i + 2])); if (d > 2) n++; if (d > max) max = d; }
      variants[name] = { differing: n, max, rays: name === 'allOff' ? rays(px) : undefined, png: ${JSON.stringify([...SAVE])}.indexOf(name) >= 0 ? png(px) : undefined };
      gfx.setPreset('high', { persist: false }); };
    const frame2 = (() => { settle(); return grab(); })(); let floor = 0;
    for (let i = 0; i < base.length; i += 4) { if (Math.max(Math.abs(frame2[i] - base[i]), Math.abs(frame2[i + 1] - base[i + 1]), Math.abs(frame2[i + 2] - base[i + 2])) > 2) floor++; }
    for (const k of ${JSON.stringify(KEYS_RUN)}) run(k, () => gfx.setEffects({ [k]: false }, { persist: false }));
    if (${JSON.stringify(KEYS_RUN.length > 0)}) run('allOff', () => gfx.setPreset('classic', { persist: false }));
    return { w, h, floor, baseRays, variants, base: png(base) };
  } catch (e) { return { err: String(e && e.message || e) }; }
  finally { unaim(); gfx.setPreset('high', { persist: false }); }
})()`;


/** Page task: the halo's own contribution. The sky object's batches from `haloIdx` on (the halo batch) are hidden for one frame (batchEnd cut), and the frame with them minus the frame without is the halo's draw. Run with the vivid grade on and off. */
const HALO_JS = (gfx: number, haloIdx: number, look: { az: number; alt: number; hfov: number }): string => `(() => {
  ${AIM_CAMERA_JS}
  const ac = window.__ac, sm = ac.sceneManager, gfx = ac.gfx, gl = sm.renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const grab = () => { const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const png = (px) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d'); const img = x.createImageData(w, h);
    for (let y = 0; y < h; y++) img.data.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255; x.putImageData(img, 0, 0); return c.toDataURL('image/png'); };
  const settle = () => { sm.render(); sm.render(); };
  const inst = ac.acgl2.debugInstance(); const o = inst.sky.objs.find((x) => x.gfx === ${gfx});
  if (!o) return { err: 'no sky object for gfx ${gfx}' };
  const end0 = o.batchEnd;
  const unaim = aimCamera(${JSON.stringify(look)}, w, h, sm);
  try {
    const out = {};
    for (const vivid of [true, false]) {
      gfx.setPreset('high', { persist: false }); gfx.setEffects({ vividGrade: vivid }, { persist: false }); settle();
      const A = grab(); settle(); const A2 = grab();
      o.batchEnd = o.batchStart + ${haloIdx}; settle(); const B = grab(); o.batchEnd = end0; settle();
      const cx = w / 2, cy = h / 2, R = Math.min(w, h) / 2 - 2;
      const chan = (px, x, y) => { x = Math.round(x); y = Math.round(y); const k = (y * w + x) * 4; return [px[k], px[k + 1], px[k + 2]]; };
      // per diagonal and per axis ray: the halo's draw (with minus without) and the noise (two frames with it), mean of the 3 channels, every 8 px
      const prof = {};
      for (let a = 0; a < 8; a++) { const th = a * Math.PI / 4, d = [], nz = []; for (let r = 0; r <= R; r += 8) { const x = cx + Math.cos(th) * r, y = cy - Math.sin(th) * r;
        const p = chan(A, x, y), q = chan(B, x, y), n2 = chan(A2, x, y); d.push(Math.round(((p[0] - q[0]) + (p[1] - q[1]) + (p[2] - q[2])) / 3 * 10) / 10); nz.push(Math.round(((p[0] - n2[0]) + (p[1] - n2[1]) + (p[2] - n2[2])) / 3 * 10) / 10); } prof[a * 45] = { halo: d, noise: nz }; }
      const dpx = new Uint8Array(w * h * 4); for (let i = 0; i < A.length; i += 4) { for (let c = 0; c < 3; c++) dpx[i + c] = Math.max(0, Math.min(255, (A[i + c] - B[i + c]) * 10 + 0)); dpx[i + 3] = 255; }
      out[vivid ? 'vividOn' : 'vividOff'] = { prof, diffPng: png(dpx), withPng: png(A), withoutPng: png(B) };
    }
    return { w, h, gradeFrames: window.__ac.gfxDebug && window.__ac.gfxDebug.info ? window.__ac.gfxDebug.info().gradeFrames : null, out };
  } catch (e) { o.batchEnd = end0; return { err: String(e && e.message || e) }; }
  finally { o.batchEnd = end0; unaim(); gfx.setPreset('high', { persist: false }); }
})()`;

const deg = (r: number): number => r * 180 / Math.PI;
interface DiscJson { gfxId: number; kind: 'sun' | 'moon'; shown: boolean; cx: number; cy: number; cz: number; rotY: number; rotZ: number; posX: number; posY: number; posZ: number }

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const names = flag('scenarios', 'eastham-square-night').split(',').filter(Boolean);
  const label = flag('label', 'acgl2-moon-box-view'), runsDir = flag('runs-dir', DEFAULT_RUNS_DIR);
  const times = flag('times', '0.04,0.09,0.15,0.2').split(',').map(Number);
  const sunMode = argv.includes('--sun'); // the sun disc instead of the moons (the sun's whole object is the halo experiment's "hidden" part)
  const hfov = Number(flag('hfov', sunMode ? '70' : '40'));
  const settleMs = Number(flag('settle-ms', '8000'));
  const deps = defaultDeps(log, { argv });
  const root = join(resolve(runsDir), label);
  mkdirSync(root, { recursive: true });
  return deps.runLive(async () => {
    let code = 0;
    for (const name of names) {
      const scenario = deps.loadScenario(name);
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      const session = await deps.openSession(scenario);
      const page = session.page;
      try {
        const went = await deps.goto(page, scenario);
        if (!went.arrived) { log(`[moon-box] ${name}: ${gotoFailureText(went)}`); code = 3; continue; }
        await page.waitForTimeout(settleMs);
        await page.evaluate(CAPTURE_CONSOLE_JS);
        const has = await page.evaluate(`!!(window.__ac && window.__ac.acgl2 && window.__ac.gfx && window.__ac.sceneManager && window.acDebug && window.acDebug.freezeTimeOfDay && window.__ac.skybox)`);
        if (!has) { log(`[moon-box] ${name}: the page has no acgl2 / gfx contract`); code = 3; continue; }
        for (let i = 0; i < 40; i++) {
          const ok = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
          if (ok) break;
          await page.waitForTimeout(1000);
        }
        await page.waitForTimeout(8000);
        await page.evaluate(`window.__ac.skybox.setWeatherEnabled(false)`);
        await page.evaluate(`window.acDebug.pinDayGroup('Sunny')`);
        await page.evaluate(`window.acDebug.pinDayGroup('Sunny')`);
        const out: unknown[] = [];
        let shots = 0;
        for (const t of times) {
          await page.evaluate(`window.acDebug.freezeTimeOfDay(${t})`);
          await page.waitForTimeout(2500);
          const discs = (await page.evaluate(DISCS_JS(t))) as DiscJson[];
          for (const d of discs) {
            if (d.kind !== (sunMode ? 'sun' : 'moon') || !d.shown) continue;
            const v = [0, 0, 0] as number[];
            if (!skyDiscDirection(d as unknown as SkyDisc, v)) continue;
            const az = deg(Math.atan2(v[0]!, v[2]!)), alt = deg(Math.asin(v[1]!));
            const shot = `t${t}-gfx${d.gfxId.toString(16)}`;
            const state = await page.evaluate(STATE_JS(d.gfxId));
            const r = (await page.evaluate(SHOT_JS({ az, alt, hfov }))) as { err?: string; w?: number; h?: number; floor?: number; baseRays?: number[][]; variants?: Record<string, { differing: number; max: number; rays?: number[][]; png?: string }>; base?: string };
            if (r.err) { log(`[moon-box] ${name} ${shot}: ${r.err}`); code = code || 3; continue; }
            const save = (suffix: string, url: string | undefined): void => { if (typeof url === 'string' && url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, `${shot}-${suffix}.png`), Buffer.from(url.slice(22), 'base64')); };
            save('base', r.base);
            const summary: Record<string, { differing: number; max: number; rays?: number[][] }> = {};
            for (const [k, vv] of Object.entries(r.variants ?? {})) { save(k, vv.png); summary[k] = { differing: vv.differing, max: vv.max, rays: vv.rays }; }
            out.push({ shot, time: t, gfxId: d.gfxId, az, alt, hfov, state, noiseFloorPx: r.floor, baseRays: r.baseRays, variants: summary });
            log(`[moon-box] ${name} ${shot}: az ${az.toFixed(1)} alt ${alt.toFixed(1)}; state ${JSON.stringify(state)}; differing px per variant ${Object.entries(summary).map(([k, s]) => `${k}=${s.differing}/${s.max}`).join(' ')} (noise floor ${r.floor})`);
            // the halo experiment, for a moon whose sky object has a faded (halo) batch
            const st = state as { objs?: Array<{ fade: number[] | null }> } | null;
            const haloIdx = sunMode ? 0 : st?.objs?.[0]?.fade ? st.objs[0].fade.indexOf(1) : -1;
            if (haloIdx >= 0) {
              const hr = (await page.evaluate(HALO_JS(d.gfxId, haloIdx, { az, alt, hfov }))) as { err?: string; gradeFrames?: unknown; out?: Record<string, { prof: unknown; diffPng: string; withPng: string; withoutPng: string }> };
              if (hr.err) log(`[moon-box] ${name} ${shot} halo: ${hr.err}`);
              else {
                for (const [k, v] of Object.entries(hr.out ?? {})) { save(`halo-${k}-diff10x`, v.diffPng); save(`halo-${k}-with`, v.withPng); save(`halo-${k}-without`, v.withoutPng); }
                writeFileSync(join(dir, `${shot}-halo.json`), JSON.stringify({ gradeFrames: hr.gradeFrames, prof: Object.fromEntries(Object.entries(hr.out ?? {}).map(([k, v]) => [k, v.prof])) }));
                log(`[moon-box] ${name} ${shot} halo: gradeFrames ${JSON.stringify(hr.gradeFrames)}`);
              }
            }
            shots++;
          }
        }
        if (shots === 0) { log(`[moon-box] ${name}: no moon was shown at any clock value tried (${times.join(', ')})`); code = 3; }
        const msgs = await page.evaluate(`(window.__acgl2ProbeMsgs || []).filter((m) => m.type === 'error' || m.type === 'pageerror' || m.type === 'rejection').slice(0, 10)`);
        writeFileSync(join(dir, 'views.json'), JSON.stringify({ scenario: name, shots: out, pageErrors: msgs }, null, 2) + '\n');
        log(`[moon-box] ${name} page errors: ${JSON.stringify(msgs)}`);
      } finally {
        try { await session.close(); } finally { await deps.closeOwnPages(); }
      }
    }
    return code;
  });
}

if (process.argv[1] && /acgl2-moon-box-view\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[moon-box] ${(e as Error).stack ?? String(e)}`); return 1; }).then((code) => { process.exit(code); });
}
