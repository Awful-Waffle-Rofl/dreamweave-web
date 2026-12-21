/**
 * acgl2-sun-glare-view: the live gallery for the High effect `sunGlare` (W2), debug build. For each scenario it boots the world, pins the Sunny day group and the clock, then takes the
 * same view with the key ON and OFF (High preset, nothing else changed) in one page task per shot, so nothing moves between the pair:
 *
 *   noon        clock 0.5, the camera aimed at the sun disc (az and altitude read from the host's own report, `__ac.gfxDebug.info().sunGlare`)
 *   low         the clock stepped through the morning and the evening until the sun is a few degrees up, aimed at it (the sunset look)
 *   offset      noon again with the sun a quarter of the view off the centre and a wide field of view (the glare must follow the disc, and a sun at the frame edge still glows)
 *   sweep       at the low sun, the camera swung in azimuth steps across the sun so a tree or building edge can cross the disc (the occlusion pairs; each shot is labelled with its offset)
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-sun-glare-view.ts --scenarios eastham-square --plain eastham-square-night,dungeon-1 --label w2-glare --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/<scenario>/<view>-on.png`, `<view>-off.png`, and `views.json` (per shot: the sun direction, the host's drawn flag, the on/off pixel counts that differ and the largest
 * channel difference). Exit 0 when every shot ran, 3 when the page did not load, has no acgl2 or the host never reported a sun, 4 when a shot reported no difference where a glare is expected (noon, offset).
 * Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { AIM_CAMERA_JS } from './lib/gfx-ab-lib.ts';
import { CAPTURE_CONSOLE_JS } from './lib/acgl2-live-read.ts';

/** Page task: the sun's direction as the host last read it (needs one High frame with the key on first), or null. */
const SUN_JS = `(() => {
  const g = window.__ac.gfxDebug; const info = g && g.info ? g.info() : null;
  const s = info && info.sunGlare; if (!s || !s.input) return null;
  const i = s.input; return { shown: !!i.shown, indoor: !!i.indoor, drawn: !!s.drawn, x: i.dirX, y: i.dirY, z: i.dirZ };
})()`;

/** Page task: set the clock and render a few frames so the sky settles, then answer the host's report. */
const SETTLE_JS = (t: number): string => `(async () => {
  window.acDebug.freezeTimeOfDay(${t});
  const sm = window.__ac.sceneManager;
  window.__ac.gfx.setPreset('high', { persist: false });
  window.__ac.gfx.setEffects({ sunGlare: true }, { persist: false });
  for (let i = 0; i < 6; i++) { await new Promise((r) => requestAnimationFrame(() => r(null))); }
  return (${SUN_JS});
})()`;

/** Page task: one pair. Aim along `look`, render with the key on, grab; render with it off, grab; put the view back. Returns the diff counts and both PNGs. */
const PAIR_JS = (look: { az: number; alt: number; hfov: number } | null): string => `(() => {
  ${AIM_CAMERA_JS}
  const ac = window.__ac, sm = ac.sceneManager, gfx = ac.gfx, gl = sm.renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const grab = () => { const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const png = (px) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d'); const img = x.createImageData(w, h);
    for (let y = 0; y < h; y++) img.data.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255; x.putImageData(img, 0, 0); return c.toDataURL('image/png'); };
  const unaim = aimCamera(${JSON.stringify(look)}, w, h, sm);
  try {
    const frame = (on) => { gfx.setEffects({ sunGlare: on }, { persist: false }); if (gfx.get().effects.sunGlare !== on) throw new Error('sunGlare not ' + on); sm.render(); sm.render(); return grab(); };
    const on = frame(true); const dbg = window.__ac.gfxDebug && window.__ac.gfxDebug.info ? window.__ac.gfxDebug.info().sunGlare : null;
    const off = frame(false);
    const off2 = frame(false); // the noise floor: two frames with the key off (animation, particles)
    let floor = 0; for (let i = 0; i < off.length; i += 4) { if (Math.max(Math.abs(off2[i] - off[i]), Math.abs(off2[i + 1] - off[i + 1]), Math.abs(off2[i + 2] - off[i + 2])) > 8) floor++; }
    const dpx = new Uint8Array(w * h * 4); for (let i = 0; i < on.length; i += 4) { for (let c = 0; c < 3; c++) dpx[i + c] = Math.min(255, Math.abs(on[i + c] - off[i + c]) * 4); dpx[i + 3] = 255; }
    let n = 0, max = 0;
    for (let i = 0; i < on.length; i += 4) { const d = Math.max(Math.abs(on[i] - off[i]), Math.abs(on[i + 1] - off[i + 1]), Math.abs(on[i + 2] - off[i + 2])); if (d > 8) n++; if (d > max) max = d; }
    gfx.setEffects({ sunGlare: true }, { persist: false });
    return { w, h, differing: n, floor, max, drawn: dbg ? !!dbg.drawn : null, on: png(on), off: png(off), diff: png(dpx) };
  } catch (e) { return { err: String(e && e.message || e) }; }
  finally { unaim(); }
})()`;

const deg = (r: number): number => r * 180 / Math.PI;

interface Sun { shown: boolean; indoor: boolean; drawn: boolean; x: number; y: number; z: number }
interface Shot { name: string; time: number; look: { az: number; alt: number; hfov: number }; mustDiffer: boolean }

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const names = flag('scenarios', 'eastham-square').split(',').filter(Boolean);
  // --plain: scenarios shot as they are (no clock, day group or camera change): the key must change NOTHING there (night, a dungeon)
  const plain = new Set(flag('plain', '').split(',').filter(Boolean));
  for (const p of plain) if (!names.includes(p)) names.push(p);
  const label = flag('label', 'acgl2-sun-glare-view'), runsDir = flag('runs-dir', DEFAULT_RUNS_DIR);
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
        if (!went.arrived) { log(`[sun-glare-view] ${name}: ${gotoFailureText(went)}`); code = 3; continue; }
        await page.waitForTimeout(settleMs);
        await page.evaluate(CAPTURE_CONSOLE_JS);
        const has = await page.evaluate(`!!(window.__ac && window.__ac.acgl2 && window.__ac.gfx && window.__ac.sceneManager && window.acDebug && window.acDebug.freezeTimeOfDay)`);
        if (!has) { log(`[sun-glare-view] ${name}: the page has no acgl2 / gfx contract (a player build, or acgl2 did not install)`); code = 3; continue; }
        for (let i = 0; i < 40; i++) {
          const ok = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
          if (ok) break;
          await page.waitForTimeout(1000);
        }
        await page.waitForTimeout(8000);
        if (plain.has(name)) {
          await page.evaluate(`window.__ac.gfx.setPreset('high', { persist: false })`);
          await page.waitForTimeout(2000);
          const r = (await page.evaluate(PAIR_JS(null))) as { err?: string; differing?: number; max?: number; floor?: number; drawn?: boolean | null; on?: string; off?: string; diff?: string };
          if (r.err) { log(`[sun-glare-view] ${name} plain: ${r.err}`); code = code || 3; continue; }
          for (const [k, url] of [['on', r.on], ['off', r.off], ['diff', r.diff]] as const) {
            if (typeof url === 'string' && url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, `plain-${k}.png`), Buffer.from(url.slice(22), 'base64'));
          }
          const sun = (await page.evaluate(SUN_JS)) as Sun | null;
          log(`[sun-glare-view] ${name} plain: host drawn=${r.drawn}, ${r.differing} px differ (two key-off frames differ in ${r.floor}), max channel diff ${r.max}, sun ${JSON.stringify(sun)}`);
          writeFileSync(join(dir, 'views.json'), JSON.stringify({ scenario: name, plain: { hostDrawn: r.drawn, differingPx: r.differing, noiseFloorPx: r.floor, maxChannelDiff: r.max, sun } }, null, 2) + '\n');
          if (r.differing && r.differing > 2 * (r.floor ?? 0) + 32) { log(`[sun-glare-view] ${name}: PLAIN SCENE DIFFERS with the key on (expected none beyond twice the key-off noise floor)`); code = 4; }
          continue;
        }
        await page.evaluate(`window.__ac.skybox.setWeatherEnabled(false)`);
        await page.evaluate(`window.acDebug.pinDayGroup('Sunny')`);

        const shots: Shot[] = [];
        const sunAt = async (t: number): Promise<Sun | null> => (await page.evaluate(SETTLE_JS(t))) as Sun | null;
        // noon, aimed at the sun
        const noon = await sunAt(0.5);
        if (!noon || !noon.shown) { log(`[sun-glare-view] ${name}: the host reported no shown sun at noon (${JSON.stringify(noon)})`); code = 3; continue; }
        const az0 = deg(Math.atan2(noon.x, noon.z)), alt0 = deg(Math.asin(noon.y));
        shots.push({ name: 'noon', time: 0.5, look: { az: az0, alt: alt0, hfov: 70 }, mustDiffer: true });
        shots.push({ name: 'offset', time: 0.5, look: { az: az0 + 22, alt: alt0 - 12, hfov: 100 }, mustDiffer: true });
        // low sun: the clock stepped until the disc is 4 to 12 degrees up (morning first, then evening)
        let low: { t: number; sun: Sun } | null = null;
        for (const t of [0.24, 0.255, 0.27, 0.285, 0.3, 0.33, 0.36, 0.4, 0.7, 0.73, 0.76]) {
          const s = await sunAt(t);
          log(`[sun-glare-view] ${name}: clock ${t} sun ${s && s.shown ? `az ${deg(Math.atan2(s.x, s.z)).toFixed(1)} alt ${deg(Math.asin(s.y)).toFixed(1)} deg` : 'hidden'}`);
          if (!low && s && s.shown && s.y > Math.sin(4 * Math.PI / 180) && s.y < Math.sin(12 * Math.PI / 180)) low = { t, sun: s };
        }
        if (low) {
          const az = deg(Math.atan2(low.sun.x, low.sun.z)), alt = deg(Math.asin(low.sun.y));
          shots.push({ name: 'low', time: low.t, look: { az, alt: Math.max(alt, 3), hfov: 70 }, mustDiffer: true });
          // the occlusion pairs: the sun low behind the tree line and the hill, the camera dropped so the horizon sits mid-frame
          for (const [da, dh] of [[-3, 6], [0, 5], [3, 4], [6, 5]] as const) shots.push({ name: `occl${da >= 0 ? '+' : ''}${da}`, time: low.t, look: { az: az + da, alt: alt - dh, hfov: 45 }, mustDiffer: false });
          for (const d of [-30, -15, 15, 30]) shots.push({ name: `sweep${d > 0 ? '+' : ''}${d}`, time: low.t, look: { az: az + d, alt: alt + 3, hfov: 60 }, mustDiffer: false });
        } else log(`[sun-glare-view] ${name}: no clock value gave a sun 4 to 12 degrees up; the low and sweep views are skipped`);

        const out: unknown[] = [];
        let curT = -1;
        for (const sh of shots) {
          if (sh.time !== curT) { await sunAt(sh.time); curT = sh.time; }
          const sun = (await page.evaluate(SUN_JS)) as Sun | null;
          const r = (await page.evaluate(PAIR_JS(sh.look))) as { err?: string; w?: number; h?: number; differing?: number; max?: number; floor?: number; drawn?: boolean | null; on?: string; off?: string; diff?: string };
          if (r.err) { log(`[sun-glare-view] ${name} ${sh.name}: ${r.err}`); code = code || 3; continue; }
          for (const [k, url] of [['on', r.on], ['off', r.off], ['diff', r.diff]] as const) {
            if (typeof url === 'string' && url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, `${sh.name}-${k}.png`), Buffer.from(url.slice(22), 'base64'));
          }
          const pct = r.w && r.h ? (100 * (r.differing ?? 0)) / (r.w * r.h) : 0;
          out.push({ shot: sh.name, time: sh.time, look: sh.look, sun, hostDrawn: r.drawn, differingPx: r.differing, noiseFloorPx: r.floor, differingPct: Number(pct.toFixed(3)), maxChannelDiff: r.max });
          log(`[sun-glare-view] ${name} ${sh.name}: clock ${sh.time} look az ${sh.look.az.toFixed(1)} alt ${sh.look.alt.toFixed(1)} hfov ${sh.look.hfov}: host drawn=${r.drawn}, ${r.differing} px differ (${pct.toFixed(2)}%; two key-off frames differ in ${r.floor}), max channel diff ${r.max}`);
          if (sh.mustDiffer && !(r.differing && r.differing > 0)) { log(`[sun-glare-view] ${name} ${sh.name}: NO DIFFERENCE where a glare is expected`); code = 4; }
        }
        const msgs = await page.evaluate(`(window.__acgl2ProbeMsgs || []).filter((m) => m.type === 'error' || m.type === 'pageerror' || m.type === 'rejection').slice(0, 10)`);
        writeFileSync(join(dir, 'views.json'), JSON.stringify({ scenario: name, shots: out, pageErrors: msgs }, null, 2) + '\n');
        log(`[sun-glare-view] ${name} page errors: ${JSON.stringify(msgs)}`);
      } finally {
        try { await session.close(); } finally { await deps.closeOwnPages(); }
      }
    }
    return code;
  });
}

if (process.argv[1] && /acgl2-sun-glare-view\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[sun-glare-view] ${(e as Error).stack ?? String(e)}`); return 1; }).then((code) => { process.exit(code); });
}
