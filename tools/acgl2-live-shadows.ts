/**
 * acgl2-live-shadows: does the High-tier sun shadow still draw, with each of the other High effects toggled? (debug build). ONE login boots a scenario, then for each time of day pins the sky and,
 * for each VIEW (aimed from the live sun disc, as acgl2-live-godrays does), and for each ARM (a set of effects switched off on top of High), renders the frame twice in ONE page task: shadows ON
 * and shadows OFF (both after two warm renders). The shadow's own pixels are the ones that are darker with the effect ON than with it OFF; an arm whose count falls to the noise floor has lost its shadows.
 *
 * Arms: `high` (everything the preset turns on), `no-godRays`, `no-vividGrade`, `no-sunGlare`, `no-playerRing`, `no-water` (the water and waterdetail effects off) and `none` (the four effects off). Beside each PNG it records what the page holds: the host's
 * shadow report (`gfxDebug.info().shadows`: gate, strength, fit), acgl2's last shadow stats (casters drawn into the map), the effects that were on, and the post chain's stages and format.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-shadows.ts --scenario eastham-square --tods 0.78 --arms high,no-water --views down-left,down-right --label shadows --runs-dir runs-acgl2
 *
 * The sun aim (gfxDebug `sunAim`) is switched OFF for the run unless `--sun-aim-on` is given: with it on, the shadows effect also moves the light, and the ON/OFF pair then differs over the whole picture,
 * not by the shadow alone. `--pitch` (default -30) is how far down the ground views look.
 *
 * Output: `<runs-dir>/<label>/<scenario>-tod<tod>-<view>-<arm>-{on,off}.png` and `shadows-live-<scenario>.json`. Exit 0 always when the page loaded (a measurement, not a verdict), 3 when the page
 * did not load or has no acgl2 contract. Never reads or logs `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { pinWorldLook } from './lib/acgl2-verify-run.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { AIM_CAMERA_JS } from './lib/gfx-ab-lib.ts';
import { SKY_GROUP_EPS_X, SKY_GROUP_EPS_Z, SKY_OBJ_SCALE } from '../packages/world-geom/src/skyFrame.ts';

/** The sun disc's direction as the sky draws it this frame (skyDisc.ts skyDiscDirection, transcribed; the same as acgl2-live-godrays.ts), as AC-frame azimuth (0 = north, 90 = east) and elevation in degrees; null when there is no shown sun. */
export const SUN_ANGLES_JS = `(() => {
  const k = window.__ac.skybox;
  if (!k || !k.discs) return null;
  const d = k.discs.discs.find((x) => x.kind === 'sun');
  if (!d) return null;
  const S = ${SKY_OBJ_SCALE}, lx = d.cx * S, ly = d.cy * S, lz = d.cz * S;
  const cz = Math.cos(d.rotZ), sz = Math.sin(d.rotZ), cy = Math.cos(d.rotY), sy = Math.sin(d.rotY);
  const rx = cz * lx - sz * ly, ry = sz * lx + cz * ly, rz = lz;
  const x = cy * rx + sy * rz + d.posX + ${SKY_GROUP_EPS_X}, y = ry + d.posY, z = -sy * rx + cy * rz + d.posZ + ${SKY_GROUP_EPS_Z};
  const len = Math.hypot(x, y, z);
  return { shown: d.shown === true, az: Math.atan2(x, z) * 180 / Math.PI, alt: Math.asin(y / len) * 180 / Math.PI };
})()`;

export const ARMS: ReadonlyArray<{ name: string; off: readonly string[] }> = [
  { name: 'high', off: [] },
  { name: 'no-godRays', off: ['godRays'] },
  { name: 'no-vividGrade', off: ['vividGrade'] },
  { name: 'no-sunGlare', off: ['sunGlare'] },
  { name: 'no-playerRing', off: ['playerRing'] },
  { name: 'no-water', off: ['water', 'waterdetail'] },
  { name: 'none', off: ['godRays', 'vividGrade', 'sunGlare', 'playerRing'] },
];

/** The page task: the effects of one arm, then shadows ON and OFF renders along `look`, the camera put back after. */
export const PAIR_JS = (look: { az: number; alt: number; hfov: number }, off: readonly string[]): string => `(() => {
  ${AIM_CAMERA_JS}
  const ac = window.__ac, sm = ac.sceneManager, gl = sm.renderer.getContext(), g = ac.gfx;
  const unaim = aimCamera(${JSON.stringify(look)}, gl.drawingBufferWidth, gl.drawingBufferHeight, sm);
  const known = Object.assign({}, g.get().effects), patch = {}; // a copy: setEffects must not move what the run restores
  for (const k of ['godRays', 'vividGrade', 'sunGlare', 'playerRing', 'water', 'waterdetail']) if (k in known) patch[k] = true; // an older tree has fewer of them
  for (const k of ${JSON.stringify(off)}) if (k in patch) patch[k] = false;
  try {
    const grab = (shadows) => {
      g.setEffects(Object.assign({ shadows }, patch), { persist: false });
      sm.render(); sm.render();
      const url = sm.renderer.domElement.toDataURL('image/png');
      let sh = null, st = null, post = null, ef = null;
      try { sh = JSON.parse(JSON.stringify(ac.gfxDebug.info().shadows)); } catch (e) { sh = { error: String(e) }; }
      try { const i = ac.acgl2.debugInstance(); st = i.shadowStats ? JSON.parse(JSON.stringify(i.shadowStats)) : null; const p = i.post ? i.post.info() : null; post = p ? { stages: p.stages, active: p.active, format: p.format } : null; } catch (e) { st = { error: String(e) }; }
      try { const e = g.get().effects; ef = { shadows: e.shadows, godRays: e.godRays, vividGrade: e.vividGrade, sunGlare: e.sunGlare, playerRing: e.playerRing, grade: e.grade }; } catch (e) {}
      return { url, sh, st, post, ef };
    };
    const on = grab(true);
    const offShot = grab(false);
    const on2 = grab(true);
    return { on, off: offShot, on2, w: gl.drawingBufferWidth, h: gl.drawingBufferHeight };
  } finally { unaim(); const restore = {}; for (const k of Object.keys(patch)) restore[k] = known[k]; g.setEffects(Object.assign({ shadows: known.shadows }, restore), { persist: false }); }
})()`;

const decode = (url: string): Buffer => Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');

/** Pixels of `a` darker than `b` by more than `tol` (sum of the three channels), and brighter by the same. */
export function darkerCount(a: PNG, b: PNG, tol: number): { darker: number; brighter: number; pct: number } {
  let darker = 0, brighter = 0;
  const n = a.width * a.height;
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    const d = (a.data[i]! + a.data[i + 1]! + a.data[i + 2]!) - (b.data[i]! + b.data[i + 1]! + b.data[i + 2]!);
    if (d < -tol) darker++; else if (d > tol) brighter++;
  }
  return { darker, brighter, pct: +(100 * darker / n).toFixed(3) };
}

interface PairShot { on: { url: string; sh: unknown; st: unknown; post: unknown; ef: unknown }; off: { url: string }; on2: { url: string }; w: number; h: number }

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(redactAll(s)); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'shadows'), runsDir = flag('runs-dir', DEFAULT_RUNS_DIR);
  const tods = flag('tods', '0.78').split(',').map(Number);
  const pitch = Number(flag('pitch', '-30')); // degrees; negative looks down at the ground
  const sunAimOff = !argv.includes('--sun-aim-on'); // the sun aim moves the light with the shadows effect, so it is OFF by default: the ON/OFF pair then differs by the shadow alone (--sun-aim-on keeps the shipped look)
  const viewNames = flag('views', 'sun,down-sun,down-away,down-left,down-right').split(',');
  const armNames = flag('arms', ARMS.map((a) => a.name).join(',')).split(',');
  if (!/^[A-Za-z0-9._-]+$/.test(label) || tods.some((t) => !(t >= 0 && t <= 1))) { log('[shadows-live] --label is letters, digits, dot, underscore, hyphen; --tods are numbers in 0..1'); return 2; }
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[shadows-live] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const has = await page.evaluate(`!!(window.acDebug && window.__ac && window.__ac.acgl2 && window.__ac.gfx && window.__ac.acgl2.debugInstance && window.__ac.gfxDebug)`);
      if (!has) { log('[shadows-live] the page has no acgl2 contract or no gfx controller'); return 3; }
      log(`[shadows-live] gfx state ${JSON.stringify(await page.evaluate(`(() => { const s = window.__ac.gfx.get(); return { chosen: s.chosen, active: s.active, effects: s.effects }; })()`))}`);
      if (sunAimOff) await page.evaluate(`window.__ac.gfxDebug.set('sunAim', false)`);
      const rows: unknown[] = [];
      for (const tod of tods) {
        await pinWorldLook({ evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms), front: async () => undefined, close: async () => undefined } as never, 2500,
          { timeOfDay: tod, dayGroup: tod >= 0.7 && tod <= 0.92 ? 'Clear' : scenario.pins.dayGroup });
        await page.waitForTimeout(3000);
        const sun = await page.evaluate(SUN_ANGLES_JS) as { shown: boolean; az: number; alt: number } | null;
        log(`[shadows-live] tod ${tod}: sun ${JSON.stringify(sun)}`);
        const wrap = (a: number): number => ((a % 360) + 540) % 360 - 180;
        const base = sun !== null && sun.shown ? sun : { az: 0, alt: 10 };
        // The views that look DOWN at the ground (the shadows fall on it): towards the sun, away from it, and to either side.
        const views = [
          { name: 'sun', look: { az: base.az, alt: Math.max(-10, base.alt - 22), hfov: 90 } },
          { name: 'down-sun', look: { az: base.az, alt: pitch, hfov: 90 } },
          { name: 'down-away', look: { az: wrap(base.az + 180), alt: pitch, hfov: 90 } },
          { name: 'down-left', look: { az: wrap(base.az + 90), alt: pitch, hfov: 90 } },
          { name: 'down-right', look: { az: wrap(base.az - 90), alt: pitch, hfov: 90 } },
        ].filter((v) => viewNames.includes(v.name));
        for (const v of views) {
          for (const arm of ARMS.filter((a) => armNames.includes(a.name))) {
            const r = await page.evaluate(PAIR_JS(v.look, arm.off)) as PairShot;
            const tag = `${scenarioName}-tod${String(tod).replace('.', '_')}-${v.name}-${arm.name}`;
            const on = decode(r.on.url), off = decode(r.off.url), on2 = decode(r.on2.url);
            writeFileSync(join(dir, `${tag}-on.png`), on); writeFileSync(join(dir, `${tag}-off.png`), off);
            const pOn = PNG.sync.read(on), pOff = PNG.sync.read(off);
            const dimg = new PNG({ width: pOn.width, height: pOn.height });
            for (let i = 0; i < dimg.data.length; i += 4) { const dd = (pOff.data[i]! + pOff.data[i + 1]! + pOff.data[i + 2]!) - (pOn.data[i]! + pOn.data[i + 1]! + pOn.data[i + 2]!); const v = Math.max(0, Math.min(255, dd * 2)); dimg.data[i] = v; dimg.data[i + 1] = v; dimg.data[i + 2] = v; dimg.data[i + 3] = 255; }
            writeFileSync(join(dir, `${tag}-diff.png`), PNG.sync.write(dimg)); // white = darker with the shadow ON
            const d = darkerCount(pOn, pOff, 10);
            const ctl = darkerCount(PNG.sync.read(on2), PNG.sync.read(on), 10); // the same arm twice: live motion and the clock
            const row = { tag, tod, view: v.name, arm: arm.name, sun, darkerPct: d.pct, darkerPx: d.darker, brighterPx: d.brighter, controlPx: ctl.darker + ctl.brighter, shadows: r.on.sh, stats: r.on.st, post: r.on.post, effects: r.on.ef };
            rows.push(row);
            log(`[shadows-live] ${tag}: shadow pixels ${d.darker} (${d.pct}%), same-arm control ${ctl.darker + ctl.brighter}; host ${JSON.stringify(r.on.sh)}; stats ${JSON.stringify(r.on.st)}; post ${JSON.stringify(r.on.post)}`);
          }
        }
      }
      writeFileSync(join(dir, `shadows-live-${scenarioName}.json`), JSON.stringify({ scenario: scenarioName, rows }, null, 1) + '\n');
      console.log(`SHADOWS_LIVE scenario=${scenarioName} rows=${rows.length} dir=${dir}`);
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-shadows\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[shadows-live] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
