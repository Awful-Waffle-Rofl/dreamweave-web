/**
 * acgl2-live-godrays: the live look at the god rays (W4, the `godRays` effect, High), debug build. ONE login boots a scenario, then for each time of day pins the sky and, for each VIEW, takes
 * three renders in ONE page task: the effect OFF, ON, and OFF again (the two OFF shots are the noise control: clouds drift in real time even with the clock frozen, so a pixel that moved between them
 * says nothing about the effect). The views are aimed from the live sun disc, not from numbers written in advance:
 *
 *   sun          the camera looks AT the sun (the disc is centred)
 *   sun-low      the sun stands near the top edge, so the world (trees, buildings) fills the picture below it: the shafts across the occluders
 *   away         the camera looks the other way (the sun is behind it): the effect is off and the frame must be identical to the OFF frame
 *
 * Beside each PNG it records what the page's acgl2 holds: the host's answer (`gfxDebug.info().godRays`: strength and the sun's screen position), the chain's enabled stages and its pass count, and the
 * sun's elevation and azimuth (degrees, AC frame) read from the disc record. A view that should draw rays must show the `godRays` stage in the chain and differ from OFF over a few percent of the
 * pixels that held still between the two OFF shots; a view that should not (away, night, a dungeon) must show no stage and no difference at all.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-godrays.ts --scenario eastham-square --tods 0.5,0.78 --label w4-godrays --runs-dir runs-acgl2
 *   ... --scenario dungeon-1 --tods 0.5 --expect-none      (a sealed interior: no view may draw rays)
 *
 * Output: `<runs-dir>/<label>/<scenario>-tod<tod>-<view>-{off,on}.png` and `godrays-live-<scenario>.json`. Exit 0 when every view met its expectation, 4 when one did not, 3 when the page did not load or has
 * no acgl2 contract. Never reads or logs `location.search`.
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

export const SET_RAYS_JS = (on: boolean): string => `(() => { const g = window.__ac.gfx; g.setEffects({ godRays: ${on} }, { persist: false }); return g.get().effects ? g.get().effects.godRays : null; })()`;

/** The sun disc's direction as the sky draws it this frame (skyDisc.ts skyDiscDirection, transcribed), as AC-frame azimuth (0 = north, 90 = east) and elevation, in degrees; null when there is no shown sun. */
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

export interface View { name: 'sun' | 'sun-low' | 'horizon' | 'away'; rays: boolean; look: { az: number; alt: number; hfov: number } }

/** The views for a sun at (az, alt) degrees. `sun-low` puts the sun SUN_LOW_FROM_TOP degrees below the top edge of a 16:9 picture at hfov 90 (vertical half-angle about 26 degrees). */
export const SUN_LOW_FROM_TOP = 4;
export const VERT_HALF_DEG = 26;
export function viewsFor(az: number, alt: number, sunUp: boolean): View[] {
  const wrap = (a: number): number => ((a % 360) + 540) % 360 - 180;
  return [
    { name: 'sun', rays: sunUp, look: { az, alt, hfov: 90 } },
    { name: 'sun-low', rays: sunUp, look: { az, alt: Math.max(-10, alt - (VERT_HALF_DEG - SUN_LOW_FROM_TOP)), hfov: 90 } },
    // A low sun seen over the tree line: the eye 4 degrees under the sun (clamped near the horizon), so the trees and roofs stand between the camera and the disc. Only for a sun low enough to share the frame with them.
    ...(sunUp && alt < 30 ? [{ name: 'horizon' as const, rays: true, look: { az, alt: Math.min(12, Math.max(-2, alt - 4)), hfov: 90 } }] : []),
    { name: 'away', rays: false, look: { az: wrap(az + 180), alt: Math.min(alt, 20), hfov: 90 } },
  ];
}

/** Three renders in one task (OFF, ON, OFF) along `look`, the camera put back after. Answers the data URLs and what the page's acgl2 held after the ON frame. */
export const TRIPLE_JS = (look: { az: number; alt: number; hfov: number }): string => `(() => {
  ${AIM_CAMERA_JS}
  const ac = window.__ac, sm = ac.sceneManager, gl = sm.renderer.getContext(), g = ac.gfx;
  const unaim = aimCamera(${JSON.stringify(look)}, gl.drawingBufferWidth, gl.drawingBufferHeight, sm);
  // The picture as the screen shows it: the canvas over black. Its own PNG divides the colour by the canvas alpha, which the sky leaves below 1 on a frame without rays and at 1 on one with them.
  const flat = document.createElement('canvas'), shot = () => {
    const c = sm.renderer.domElement;
    flat.width = c.width; flat.height = c.height;
    const x = flat.getContext('2d', { alpha: false });
    x.drawImage(c, 0, 0);
    return flat.toDataURL('image/png');
  };
  try {
    const grab = (on) => { g.setEffects({ godRays: on }, { persist: false }); if (g.get().effects.godRays !== on) throw new Error('the godRays switch did not take'); sm.render(); return shot(); };
    const off1 = grab(false);
    // The picture under the rays: the god rays stage runs (the chain is on, the three passes draw) but adds nothing (debug switch godRaysTintOff). Against OFF (the inline-graded canvas frame) it is the chain's own change
    // to the picture, which must be at the noise floor; ON minus this is the rays alone.
    let ctl = null, ctlPost = null;
    try {
      ac.gfxDebug.set('godRaysTintOff', true);
      g.setEffects({ godRays: true }, { persist: false });
      sm.render();
      ctl = shot();
      try { const p = ac.acgl2.debugInstance().post.info(); ctlPost = { stages: p.stages, active: p.active, format: p.format, lastPasses: p.lastPasses }; } catch (e) { ctlPost = { error: String(e) }; }
    } finally { try { ac.gfxDebug.set('godRaysTintOff', false); } catch (e) {} }
    const on = grab(true);
    let rays = null, post = null;
    try { rays = ac.gfxDebug.info().godRays; } catch (e) { rays = { error: String(e) }; }
    try { const p = ac.acgl2.debugInstance().post.info(); post = { stages: p.stages, active: p.active, format: p.format, samples: p.samples, lastPasses: p.lastPasses }; } catch (e) { post = { error: String(e) }; }
    const off2 = grab(false);
    return { off1, ctl, ctlPost, on, off2, rays, post, w: gl.drawingBufferWidth, h: gl.drawingBufferHeight };
  } finally { unaim(); }
})()`;

const decode = (url: string): Buffer => Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');

/** 1 for each pixel whose largest channel delta between two equal-size shots is within `tol` (the pixels that held still). */
export function stableMask(a: PNG, b: PNG, tol: number): Uint8Array {
  const m = new Uint8Array(a.width * a.height);
  for (let p = 0, i = 0; p < m.length; p++, i += 4) m[p] = Math.max(Math.abs(a.data[i]! - b.data[i]!), Math.abs(a.data[i + 1]! - b.data[i + 1]!), Math.abs(a.data[i + 2]! - b.data[i + 2]!)) <= tol ? 1 : 0;
  return m;
}

/** Share (percent) of the masked pixels whose largest channel delta exceeds `tol`, and the largest delta among them. */
export function diffShare(a: PNG, b: PNG, tol: number, mask: Uint8Array | null): { pct: number; maxD: number; n: number } {
  let n = 0, maxD = 0, kept = 0;
  for (let p = 0, i = 0; p < a.width * a.height; p++, i += 4) {
    if (mask && !mask[p]) continue;
    kept++;
    const d = Math.max(Math.abs(a.data[i]! - b.data[i]!), Math.abs(a.data[i + 1]! - b.data[i + 1]!), Math.abs(a.data[i + 2]! - b.data[i + 2]!));
    if (d > maxD) maxD = d;
    if (d > tol) n++;
  }
  return { pct: kept === 0 ? 0 : +(100 * n / kept).toFixed(3), maxD, n };
}

/** The mean brightness gain (ON minus OFF, 0..255, over the stable pixels) in the 4 x 4 grid cell containing the sun's screen position, and over the whole frame: where the shafts land. */
export function meanGain(on: PNG, off: PNG, mask: Uint8Array): number {
  let s = 0, n = 0;
  for (let p = 0, i = 0; p < on.width * on.height; p++, i += 4) {
    if (!mask[p]) continue;
    s += (on.data[i]! + on.data[i + 1]! + on.data[i + 2]!) - (off.data[i]! + off.data[i + 1]! + off.data[i + 2]!);
    n++;
  }
  return n === 0 ? 0 : +(s / (3 * n)).toFixed(3);
}

/** The thresholds: a rays view must change at least this share of the stable pixels over PIXEL_TOL/255; a no-rays view may change at most 0.1% of the picture, or a fifth of what the noise control found moving, whichever is more (the pixels a cloud or a wave moved between the first and the last shot, the stage being absent from its chain). */
export const PIXEL_TOL = 2, RAYS_FLOOR_PCT = 1, NO_RAYS_MAX_SHARE = 0.001, NOISE_SHARE = 0.2;

interface Shot { tag: string; view: string; tod: number; sun: unknown; rays: unknown; post: unknown; pct: number; maxD: number; px: number; gain: number; chainGain: number; chainPct: number; unstablePct: number; expectRays: boolean; ok: boolean; note: string }

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(redactAll(s)); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'w4-godrays'), runsDir = flag('runs-dir', DEFAULT_RUNS_DIR);
  const tods = flag('tods', '0.5').split(',').map(Number);
  const none = argv.includes('--expect-none'); // a sealed interior: no view may draw rays, whatever the sky record says
  if (!/^[A-Za-z0-9._-]+$/.test(label) || tods.some((t) => !(t >= 0 && t <= 1))) { log('[godrays-live] --label is letters, digits, dot, underscore, hyphen; --tods are numbers in 0..1'); return 2; }
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[godrays-live] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const has = await page.evaluate(`!!(window.acDebug && window.__ac && window.__ac.acgl2 && window.__ac.gfx && window.__ac.acgl2.debugInstance && window.__ac.gfxDebug)`);
      if (!has) { log('[godrays-live] the page has no acgl2 contract or no gfx controller (a player build, or acgl2 did not install)'); return 3; }
      const shots: Shot[] = [];
      let exit = 0;
      for (const tod of tods) {
        await pinWorldLook({ evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms), front: async () => undefined, close: async () => undefined } as never, 2500,
          { timeOfDay: tod, dayGroup: tod >= 0.7 && tod <= 0.92 ? 'Clear' : scenario.pins.dayGroup });
        await page.waitForTimeout(3000);
        const sun = await page.evaluate(SUN_ANGLES_JS) as { shown: boolean; az: number; alt: number } | null;
        log(`[godrays-live] tod ${tod}: sun ${JSON.stringify(sun)}`);
        // No shown sun (night, a dungeon, no sky): the views still render, and none may draw rays.
        const views = sun !== null && sun.shown ? viewsFor(sun.az, sun.alt, true) : viewsFor(0, 10, false);
        for (const v of views) {
          const r = await page.evaluate(TRIPLE_JS(v.look)) as { off1: string; ctl: string | null; ctlPost: { stages?: string[]; format?: string | null } | null; on: string; off2: string; rays: { strength?: number; x?: number; y?: number } | null; post: { stages?: string[] } | null; w: number; h: number };
          const tag = `${scenarioName}-tod${String(tod).replace('.', '_')}-${v.name}`;
          const off1 = decode(r.off1), on = decode(r.on), off2 = decode(r.off2);
          writeFileSync(join(dir, `${tag}-off.png`), off1); writeFileSync(join(dir, `${tag}-on.png`), on);
          const pOff1 = PNG.sync.read(off1), pOn = PNG.sync.read(on), pOff2 = PNG.sync.read(off2);
          const mask = stableMask(pOff1, pOff2, PIXEL_TOL);
          const unstablePx = mask.length - mask.reduce((n, m) => n + m, 0);
          const unstablePct = +(100 * unstablePx / mask.length).toFixed(2);
          // The rays alone are ON against the identity-chain control (the same chain path, no rays); without a control, against OFF.
          const pCtl = r.ctl ? PNG.sync.read(decode(r.ctl)) : null;
          if (r.ctl) writeFileSync(join(dir, `${tag}-chain.png`), decode(r.ctl));
          const d = diffShare(pOn, pCtl ?? pOff1, PIXEL_TOL, mask);
          const gain = meanGain(pOn, pCtl ?? pOff1, mask);
          const chainGain = pCtl ? meanGain(pCtl, pOff1, mask) : 0;
          const chainD = pCtl ? diffShare(pCtl, pOff1, PIXEL_TOL, mask) : { pct: 0, n: 0, maxD: 0 };
          const chainPct = chainD.pct;
          const ctlStages = r.ctlPost?.stages ?? [];
          const allowedPx = Math.max(NO_RAYS_MAX_SHARE * pOn.width * pOn.height, NOISE_SHARE * unstablePx);
          const offPx = diffShare(pOn, pOff1, PIXEL_TOL, mask).n;
          const staged = (r.post?.stages ?? []).includes('godRays');
          const strength = r.rays?.strength ?? 0;
          const expectRays = !none && v.rays && sun !== null && sun.shown && sun.alt > 0.5; // a sun under the horizon is a drawn disc the strength ease has already taken to 0
          let ok: boolean, note: string;
          if (expectRays) {
            // A rays view must have the stage in the chain, a strength above 0 and a visible difference; the sun-low view (the sun just inside the top edge) may be anywhere within the ease.
            // The picture under the rays is the inline-graded frame: the chain with the stage and no tint differs from OFF by no more than the noise allows, and has no separate grade stage and no float target.
            const parity = pCtl !== null && ctlStages.includes('godRays') && !ctlStages.includes('grade') && r.ctlPost?.format === 'rgba8' && chainD.n <= allowedPx;
            ok = staged && strength > 0 && d.pct >= RAYS_FLOOR_PCT && unstablePct < 60 && parity;
            note = `stage ${staged}, strength ${strength}, ${d.pct}% over ${PIXEL_TOL}/255 (floor ${RAYS_FLOOR_PCT}%), noise control moved ${unstablePct}%; under the rays: stages ${JSON.stringify(ctlStages)} ${r.ctlPost?.format ?? 'none'}, ${chainD.n} px differ from the inline frame (allowed ${Math.round(allowedPx)}), parity ${parity}`;
          } else {
            ok = !staged && strength === 0 && offPx <= Math.max(NO_RAYS_MAX_SHARE * pOn.width * pOn.height, NOISE_SHARE * unstablePx) && unstablePct < 60;
            note = `stage ${staged} (want false), strength ${strength} (want 0), ${offPx} px differ over ${PIXEL_TOL}/255 (allowed ${Math.round(Math.max(NO_RAYS_MAX_SHARE * pOn.width * pOn.height, NOISE_SHARE * unstablePx))}), noise control moved ${unstablePct}%`;
          }
          if (!ok) exit = 4;
          shots.push({ tag, view: v.name, tod, sun, rays: r.rays, post: r.post, pct: d.pct, maxD: d.maxD, px: d.n, gain, chainGain, chainPct, unstablePct, expectRays, ok, note });
          log(`[godrays-live] ${tag}: ${note}; mean gain ${gain} /255 over the chain control (the chain alone moved ${chainPct}% of the pixels, mean ${chainGain}); sun screen ${JSON.stringify(r.rays)}; post ${JSON.stringify(r.post)} ok=${ok}`);
        }
      }
      writeFileSync(join(dir, `godrays-live-${scenarioName}.json`), JSON.stringify({ scenario: scenarioName, shots }, null, 1) + '\n');
      console.log(`GODRAYS_LIVE scenario=${scenarioName} shots=${shots.length} ok=${shots.filter((s) => s.ok).length} dir=${dir}`);
      return exit;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-godrays\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[godrays-live] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
