/**
 * acgl2-live-haze: the live look at the haze colour tint (E14, docs/acgl2-dropped-enhanced.md section 14), debug build. ONE login boots a scenario, then for each time of day pins the sky and
 * takes a PNG with the `haze` effect ON and one with it OFF (`__ac.gfx.setEffects`, never persisted): the tint is the only difference between the two on a still scene.
 * Beside each PNG it records what the page's acgl2 holds: whether a haze probe exists, whether it is ready, and the strength the Frame block carried (`world.frameUboInput.haze`), so a
 * "tint on" picture that never reached the shader is visible in the report and not only in the picture.
 *
 * Portal swirls (live jobs share one server, another character logging in at this spot draws a purple swirl that differs between frames): after each capture, when the page's tracked
 * object count changed during the capture window the shot is retaken, at most 2 times; a shot that still changed is kept and flagged (`swirlSuspect`). It never waits for the scene to empty.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-haze.ts --scenario holtburg-town-view --tods 0.5,0.78,0.02 --view far-hill --label e14-haze-far --runs-dir runs-acgl2
 *
 * The cost of the tint is NOT measured here: a page-task loop of `sceneManager.render()` with gl.finish() is a stopgap (it never refreshed the probe and finish() hid GPU time). Cost waits for F0's gfx-ab or a paired tools/acgl2-verify-ab.sh job.
 *
 * Output: `<runs-dir>/<label>/<scenario>-tod<tod>-{on,off}.png`, `haze-live.json` . Each time of day also gets the on-vs-off pixel diff (floor 3 percent over 2/255 from 0.3 to 0.85, night report only; exit 4 below it, so a tint that never reached the picture fails). Exit 0 when every shot was taken and every ON shot had a ready probe with a strength above 0 while every OFF shot had no
 * probe and strength 0; 4 when not; 3 when the page did not load or has no acgl2 contract. Never reads or logs `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText, validateScenario, type PerfScenario } from './lib/perf-scenario.ts';
import { pinWorldLook } from './lib/acgl2-verify-run.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { PNG } from 'pngjs';
import { AIM_CAMERA_JS } from './lib/gfx-ab-lib.ts';
import { HAZE_DIR_Y } from '../packages/acgl2/src/shaders/common.ts';

export const SET_HAZE_JS = (on: boolean): string => `(() => { const g = window.__ac.gfx; g.setEffects({ haze: ${on} }, { persist: false }); return g.get().effects ? g.get().effects.haze : null; })()`;

/** The haze books of the live instance: the probe (private field `hazeProbe`), its readiness and the strength the world's Frame block was last given. */
export const HAZE_STATE_JS = `(() => {
  try {
    const inst = window.__ac.acgl2.debugInstance();
    const p = inst.hazeProbe || null;
    const u = inst.world && inst.world.frameUboInput ? inst.world.frameUboInput : null;
    const i = window.acDebug.acgl2Info ? window.acDebug.acgl2Info() : null;
    return { effectOn: window.__ac.gfx.get().effects.haze, probe: !!p, ready: !!(p && p.ready), faces: p ? p.state.faces : 0, strength: u && typeof u.haze === 'number' ? u.haze : null, tracked: i && i.objects ? i.objects.tracked : null };
  } catch (e) { return { error: String(e) }; }
})()`;

/** The reviewer's far-hill vantage (tools/lib/gfx-ab-expect/far.ts FAR_HILL_*: a hilltop looking east over a long valley, where the fog reaches). `--view far-hill` teleports there and aims the camera like gfx-ab does. */
export const FAR_HILL = { teleport: '@teleloc 0xAAB10027 [96 144 126] 1 0 0 0', heading: 0, look: { az: 80, alt: -2, hfov: 90 } } as const;
/** The day group the dusk shot pins (far.ts DAY_GROUP_SUNSET: Clear turns pink and violet over the hills near 0.78; Sunny stays blue). Other times keep the scenario's own. */
export const DUSK_TOD = 0.78, DUSK_DAY_GROUP = 'Clear';
/** Pixel-diff floor, on vs off: the share of pixels whose largest channel delta exceeds PIXEL_TOL / 255. The old build measured 8 to 11 percent at far-hill noon and 9 percent at sunset (tools/lib/gfx-ab-expect/far.ts); the floor is a third of the low end. Night is report only. */
export const PIXEL_TOL = 2, FLOOR_PCT = 3;
/** The aim check: the camera elevation read back from the frame's view must be the look's alt within this many degrees (a failed aim leaves the chase view, tens of degrees down). */
export const AIM_TOL_DEG = 1.5;
export const floorFor = (tod: number): number | null => (tod >= 0.3 && tod <= 0.85 ? FLOOR_PCT : null);

/**
 * Aims the world camera, renders once and reads the canvas back in the SAME task (no preserveDrawingBuffer needed, the game loop cannot move the camera in between), then restores the view.
 * With the haze probe alive and ready it ALSO reads the probe cube's six faces back and computes, for every pixel column of the far band's middle row, the cube texel the shader samples there: the
 * frame's own view rotation turns the pixel into a world ray, the ray is flattened to (x, 0.05, z) and normalised exactly as `acFogColor` does, and the cube is read with the GL face table and a
 * bilinear blend within the face (seams between faces are not blended). That per-column colour is the REFERENCE the ON frame's far band is held against: the sky colour the tint actually mixes toward.
 * Answers { url, ref, elev } where elev is the camera's elevation in degrees read from the frame's own view (the aim check: it must match look.alt) and ref is an array of [r, g, b] (0..255) per canvas column, or null (no probe, or off).
 */
export const AIMED_SHOT_JS = (look: { az: number; alt: number; hfov: number }, bandMid: number, dirY: number): string => `(() => {
  ${AIM_CAMERA_JS}
  const sm = window.__ac.sceneManager, gl = sm.renderer.getContext();
  const unaim = aimCamera(${JSON.stringify(look)}, gl.drawingBufferWidth, gl.drawingBufferHeight, sm); // (look, w, h, sm): F0 dropped the camera argument; the old five-argument call aimed at NaN and landed on the chase view
  try {
    sm.render();
    const url = sm.renderer.domElement.toDataURL('image/png');
    let ref = null, elev = null;
    try { const v = window.__ac.acgl2.debugInstance().world.frameUboInput.view; elev = Math.asin(-v[6] / Math.hypot(v[2], v[6], v[10])) * 180 / Math.PI; } catch (e) { elev = null; }
    try {
      const inst = window.__ac.acgl2.debugInstance(), p = inst.hazeProbe, u = inst.world.frameUboInput, g = inst.gl;
      if (p && p.ready && p.texture && u && u.view && u.proj) {
        const S = 16, faces = [], prevD = g.getParameter(g.DRAW_FRAMEBUFFER_BINDING), prevR = g.getParameter(g.READ_FRAMEBUFFER_BINDING);
        const fb = g.createFramebuffer();
        g.bindFramebuffer(g.READ_FRAMEBUFFER, fb);
        for (let f = 0; f < 6; f++) {
          g.framebufferTexture2D(g.READ_FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_CUBE_MAP_POSITIVE_X + f, p.texture, 0);
          if (g.checkFramebufferStatus(g.READ_FRAMEBUFFER) !== g.FRAMEBUFFER_COMPLETE) throw new Error('cube face framebuffer incomplete');
          const buf = new Uint8Array(S * S * 4); g.readPixels(0, 0, S, S, g.RGBA, g.UNSIGNED_BYTE, buf); faces.push(buf);
        }
        g.bindFramebuffer(g.READ_FRAMEBUFFER, prevR); g.bindFramebuffer(g.DRAW_FRAMEBUFFER, prevD); g.deleteFramebuffer(fb);
        const texel = (f, x, y) => { x = Math.max(0, Math.min(S - 1, x)); y = Math.max(0, Math.min(S - 1, y)); const i = (y * S + x) * 4; return [faces[f][i], faces[f][i + 1], faces[f][i + 2]]; };
        const sample = (rx, ry, rz) => {
          const ax = Math.abs(rx), ay = Math.abs(ry), az = Math.abs(rz);
          let f, sc, tc, ma;
          if (ax >= ay && ax >= az) { if (rx > 0) { f = 0; sc = -rz; tc = -ry; ma = ax; } else { f = 1; sc = rz; tc = -ry; ma = ax; } }
          else if (ay >= az) { if (ry > 0) { f = 2; sc = rx; tc = rz; ma = ay; } else { f = 3; sc = rx; tc = -rz; ma = ay; } }
          else { if (rz > 0) { f = 4; sc = rx; tc = -ry; ma = az; } else { f = 5; sc = -rx; tc = -ry; ma = az; } }
          const fx = (sc / ma + 1) / 2 * S - 0.5, fy = (tc / ma + 1) / 2 * S - 0.5, x0 = Math.floor(fx), y0 = Math.floor(fy), ax1 = fx - x0, ay1 = fy - y0;
          const a = texel(f, x0, y0), b = texel(f, x0 + 1, y0), c = texel(f, x0, y0 + 1), d = texel(f, x0 + 1, y0 + 1);
          return [0, 1, 2].map((k) => (a[k] * (1 - ax1) + b[k] * ax1) * (1 - ay1) + (c[k] * (1 - ax1) + d[k] * ax1) * ay1);
        };
        const m = u.view, tx = 1 / u.proj[0], ty = 1 / u.proj[5], W = gl.drawingBufferWidth, ndcy = 1 - 2 * ${bandMid};
        ref = [];
        for (let x = 0; x < W; x++) {
          const cx = ((x + 0.5) / W * 2 - 1) * tx, cy = ndcy * ty, cz = -1;
          // view = camera <- camera-relative world (column-major): world = transpose(rotation) * camera ray
          const wx = m[0] * cx + m[1] * cy + m[2] * cz, wy = m[4] * cx + m[5] * cy + m[6] * cz, wz = m[8] * cx + m[9] * cy + m[10] * cz;
          const l = Math.hypot(wx, wy, wz), nx = wx / l, nz = wz / l, dl = Math.hypot(nx, ${dirY}, nz);
          ref.push(sample(nx / dl, ${dirY} / dl, nz / dl));
        }
      }
    } catch (e) { ref = { error: String(e) }; }
    return { url, ref, elev };
  } finally { unaim(); }
})()`;

/** Share (percent) of pixels whose largest RGB channel delta exceeds `tol`, and the largest delta seen. Different sizes: share null. */
export function diffShare(a: Buffer, b: Buffer, tol = PIXEL_TOL, mask: Uint8Array | null = null): { pct: number | null; maxD: number } {
  const pa = PNG.sync.read(a), pb = PNG.sync.read(b);
  if (pa.width !== pb.width || pa.height !== pb.height) return { pct: null, maxD: 0 };
  let n = 0, maxD = 0, kept = 0;
  for (let i = 0; i < pa.data.length; i += 4) {
    if (mask && !mask[i >> 2]) continue;
    kept++;
    const d = Math.max(Math.abs(pa.data[i]! - pb.data[i]!), Math.abs(pa.data[i + 1]! - pb.data[i + 1]!), Math.abs(pa.data[i + 2]! - pb.data[i + 2]!));
    if (d > maxD) maxD = d;
    if (d > tol) n++;
  }
  return { pct: kept === 0 ? null : +(100 * n / kept).toFixed(3), maxD };
}

/** Fractions of the frame height, far-hill view: the far mountains sit at about 0.36 to 0.46 of the height, the open sky above them at 0.20 to 0.30. */
export const FAR_BAND = [0.38, 0.43] as const, SKY_BAND = [0.32, 0.35] as const;
/**
 * The OFF-vs-OFF noise control. Two OFF shots a few seconds apart differ over 28 to 36 percent of the far-hill frame (live, job 20261215232052): the clouds drift in real time even with the
 * time of day frozen, so a raw ON-vs-OFF percentage is mostly sky motion. Every comparison therefore skips the pixels that already moved between the two OFF shots (the noise mask); the control is
 * reported as the moved share, and the run needs it under NOISE_MAX_UNSTABLE_PCT so a mostly-moving frame cannot pass.
 */
export const NOISE_MAX_UNSTABLE_PCT = 60;
/** 1 for each pixel whose largest RGB delta between two equal-size shots is within `tol` (the pixels that held still), or null when the sizes differ. */
export function stableMask(a: Buffer, b: Buffer, tol = PIXEL_TOL): Uint8Array | null {
  const pa = PNG.sync.read(a), pb = PNG.sync.read(b);
  if (pa.width !== pb.width || pa.height !== pb.height) return null;
  const m = new Uint8Array(pa.width * pa.height);
  for (let p = 0, i = 0; p < m.length; p++, i += 4) m[p] = Math.max(Math.abs(pa.data[i]! - pb.data[i]!), Math.abs(pa.data[i + 1]! - pb.data[i + 1]!), Math.abs(pa.data[i + 2]! - pb.data[i + 2]!)) <= tol ? 1 : 0;
  return m;
}
/** The mean RGB of the rows between two fractions of the height, all columns, over the pixels the mask keeps (all when none). */
export function bandMean(buf: Buffer, y0: number, y1: number, mask: Uint8Array | null = null): [number, number, number] {
  const p = PNG.sync.read(buf);
  const r0 = Math.floor(y0 * p.height), r1 = Math.max(r0 + 1, Math.floor(y1 * p.height));
  const sum = [0, 0, 0];
  let n = 0;
  for (let y = r0; y < r1; y++) for (let x = 0; x < p.width; x++) {
    if (mask && !mask[y * p.width + x]) continue;
    const i = (y * p.width + x) * 4; sum[0]! += p.data[i]!; sum[1]! += p.data[i + 1]!; sum[2]! += p.data[i + 2]!; n++;
  }
  return n === 0 ? [NaN, NaN, NaN] : [sum[0]! / n, sum[1]! / n, sum[2]! / n];
}
const dist3 = (a: readonly number[], b: readonly number[]): number => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
const luma = (v: readonly number[]): number => 0.2126 * v[0]! + 0.7152 * v[1]! + 0.0722 * v[2]!;
/**
 * Direction: held against the cube texel the shader actually samples. `ref` is, per pixel column, that texel (read back from the probe cube in the same task as the ON shot, see AIMED_SHOT_JS);
 * the reference colour is its mean over the far-band pixels that held still between two OFF shots. The ON far band must be CLOSER (RGB distance) to it than the OFF far band is, by at least 5
 * percent of the OFF distance. A tint that mixed toward black (an empty cube unit), or toward the wrong direction's texel, does not move the far band toward this colour and fails; "something
 * changed" does not. The luminance distances and the colour of the sky band above the peaks are reported (columns, not the check): the band above the peaks is 5 to 8 degrees up where the cube is
 * sampled 3 degrees up, and a 16 px face blends the sky with the ground below the horizon, so it is not what the shader reads.
 */
export function directionCheck(on: Buffer, off: Buffer, off2: Buffer | null = null, ref: number[][] | null = null): {
  ref: number[] | null; skyBand: number[]; farOn: number[]; farOff: number[]; distOn: number | null; distOff: number | null; lumaDistOn: number | null; lumaDistOff: number | null; ok: boolean | null;
} {
  const mask = off2 ? stableMask(off, off2) : null;
  const pOn = PNG.sync.read(on);
  const farOn = bandMean(on, FAR_BAND[0], FAR_BAND[1], mask), farOff = bandMean(off, FAR_BAND[0], FAR_BAND[1], mask), skyBand = bandMean(off, SKY_BAND[0], SKY_BAND[1], mask);
  const r = (v: readonly number[]): number[] => v.map((x) => +x.toFixed(1));
  let refMean: number[] | null = null;
  if (ref && ref.length === pOn.width) {
    const r0 = Math.floor(FAR_BAND[0] * pOn.height), r1 = Math.max(r0 + 1, Math.floor(FAR_BAND[1] * pOn.height));
    const sum = [0, 0, 0];
    let n = 0;
    for (let y = r0; y < r1; y++) for (let x = 0; x < pOn.width; x++) {
      if (mask && !mask[y * pOn.width + x]) continue;
      const c = ref[x]!; sum[0]! += c[0]!; sum[1]! += c[1]!; sum[2]! += c[2]!; n++;
    }
    if (n > 0) refMean = [sum[0]! / n, sum[1]! / n, sum[2]! / n];
  }
  if (!refMean) return { ref: null, skyBand: r(skyBand), farOn: r(farOn), farOff: r(farOff), distOn: null, distOff: null, lumaDistOn: null, lumaDistOff: null, ok: null };
  const dOn = dist3(farOn, refMean), dOff = dist3(farOff, refMean);
  return {
    ref: r(refMean), skyBand: r(skyBand), farOn: r(farOn), farOff: r(farOff), distOn: +dOn.toFixed(1), distOff: +dOff.toFixed(1),
    lumaDistOn: +Math.abs(luma(farOn) - luma(refMean)).toFixed(1), lumaDistOff: +Math.abs(luma(farOff) - luma(refMean)).toFixed(1), ok: dOn <= dOff * 0.95,
  };
}

interface Shot { tag: string; tod: number; arm: 'on' | 'off'; state: Record<string, unknown>; retakes: number; swirlSuspect: boolean; ok: boolean }

/** One arm's verdict: ON needs a ready probe and a strength above 0; OFF needs no probe and exactly 0. */
export function armOk(arm: 'on' | 'off', s: { probe?: boolean; ready?: boolean; strength?: number | null; effectOn?: boolean }): boolean {
  if (arm === 'on') return s.effectOn === true && s.probe === true && s.ready === true && typeof s.strength === 'number' && s.strength > 0;
  return s.effectOn === false && s.probe === false && s.strength === 0;
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(redactAll(s)); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'holtburg-town-view'), label = flag('label', 'e14-haze'), runsDir = flag('runs-dir', DEFAULT_RUNS_DIR);
  const tods = flag('tods', '0.5,0.75').split(',').map(Number);
  if (!/^[A-Za-z0-9._-]+$/.test(label) || tods.some((t) => !(t >= 0 && t <= 1))) { log('[haze-live] --label is letters, digits, dot, underscore, hyphen; --tods are numbers in 0..1'); return 2; }
  const view = flag('view', '') === 'far-hill';
  const deps = defaultDeps(log, { argv });
  let scenario: PerfScenario = deps.loadScenario(scenarioName);
  if (view) {
    scenario = { ...scenario, teleport: FAR_HILL.teleport, heading: FAR_HILL.heading };
    const bad = validateScenario(scenario);
    if (bad.length > 0) { log(`[haze-live] the far-hill teleport is not a valid scenario: ${bad.join('; ')}`); return 2; }
  }
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const raw = session.rawPage as { screenshot(o: { type: 'png' }): Promise<Buffer> } | undefined;
    if (!raw) { log('[haze-live] the session has no Playwright page to take PNGs with'); return 3; }
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[haze-live] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const has = await page.evaluate(`!!(window.acDebug && window.__ac && window.__ac.acgl2 && window.__ac.gfx && window.__ac.acgl2.debugInstance)`);
      if (!has) { log('[haze-live] the page has no acgl2 contract or no gfx controller (a player build, or acgl2 did not install)'); return 3; }
      if (view) await page.waitForTimeout(12000); // the far landblocks stream in after the teleport
      const shots: Shot[] = [];
      const pairs: Array<Record<string, unknown>> = [];
      const png: Record<string, Buffer> = {};
      const refs: Record<string, number[][] | null> = {};
      /** One shot: the aimed in-task render (far-hill view, with the cube reference when the probe is ready) or a Playwright screenshot. */
      const take = async (): Promise<{ buf: Buffer; ref: number[][] | null; refError: string | null; elev: number | null }> => {
        if (!view) return { buf: await raw.screenshot({ type: 'png' }), ref: null, refError: null, elev: null };
        const r = await page.evaluate(AIMED_SHOT_JS(FAR_HILL.look, (FAR_BAND[0] + FAR_BAND[1]) / 2, HAZE_DIR_Y)) as { url: string; ref: number[][] | { error: string } | null; elev: number | null };
        const bad = r.ref !== null && !Array.isArray(r.ref);
        return { buf: Buffer.from(r.url.slice(22), 'base64'), ref: Array.isArray(r.ref) ? r.ref : null, refError: bad ? (r.ref as { error: string }).error : null, elev: r.elev };
      };
      let exit = 0;
      for (const tod of tods) {
        await pinWorldLook({ evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms), front: async () => undefined, close: async () => undefined } as never, 2500, { timeOfDay: tod, dayGroup: tod === DUSK_TOD ? DUSK_DAY_GROUP : scenario.pins.dayGroup });
        for (const arm of ['on', 'off'] as const) {
          await page.evaluate(SET_HAZE_JS(arm === 'on'));
          await page.waitForTimeout(arm === 'on' ? 9000 : 3000); // on: the probe needs its six faces (one per frame) before the strength is above 0
          const tag = `${scenarioName}-tod${String(tod).replace('.', '_')}-${arm}`;
          let retakes = 0, suspect = false, state: Record<string, unknown> = {};
          for (;;) {
            const before = await page.evaluate(HAZE_STATE_JS) as Record<string, unknown>;
            const shot = await take(), buf = shot.buf;
            if (view && (shot.elev === null || Math.abs(shot.elev - FAR_HILL.look.alt) > AIM_TOL_DEG)) { log(`[haze-live] the far-hill aim did not land: camera elevation ${shot.elev} deg, wanted ${FAR_HILL.look.alt} within ${AIM_TOL_DEG}; the frame is not the far-hill view, no comparison is made`); return 3; }
            if (shot.refError) log(`[haze-live] cube readback failed: ${shot.refError}`);
            writeFileSync(join(dir, `${tag}.png`), buf); png[tag] = buf; refs[tag] = shot.ref;
            state = await page.evaluate(HAZE_STATE_JS) as Record<string, unknown>;
            suspect = before.tracked !== state.tracked;
            if (!suspect || retakes >= 2) break;
            retakes++;
            await page.waitForTimeout(1500);
          }
          const ok = armOk(arm, state as never);
          if (!ok) exit = 4;
          shots.push({ tag, tod, arm, state, retakes, swirlSuspect: suspect, ok });
          log(`[haze-live] ${tag}: ${JSON.stringify(state)} retakes=${retakes}${suspect ? ' SWIRL-SUSPECT' : ''} ok=${ok}`);
          if (arm === 'off') { // the noise control: a second OFF shot of the same scene, a few seconds later, with no retake
            await page.waitForTimeout(3000);
            const b2 = (await take()).buf;
            writeFileSync(join(dir, `${tag}2.png`), b2); png[`${tag}2`] = b2;
          }
        }
        const t = String(tod).replace('.', '_');
        const onB = png[`${scenarioName}-tod${t}-on`]!, offB = png[`${scenarioName}-tod${t}-off`]!, off2B = png[`${scenarioName}-tod${t}-off2`]!;
        const mask = stableMask(offB, off2B);
        const kept = mask ? mask.reduce((n, v) => n + v, 0) : 0;
        const unstablePct = mask ? +(100 * (1 - kept / mask.length)).toFixed(2) : null;
        const d = diffShare(onB, offB, PIXEL_TOL, mask);
        const rawD = diffShare(onB, offB);
        const floor = floorFor(tod);
        const need = floor;
        const noiseOk = floor === null || (unstablePct !== null && unstablePct < NOISE_MAX_UNSTABLE_PCT);
        const dirc = view ? directionCheck(onB, offB, off2B, refs[`${scenarioName}-tod${t}-on`] ?? null) : null;
        const dirOk = dirc === null || floor === null || dirc.ok === true; // a missing cube readback (ok null) fails the gate: the reference is required
        const pok = d.pct !== null && (need === null || d.pct >= need) && noiseOk && dirOk;
        if (!pok) exit = 4;
        const ctl = { pct: unstablePct };
        pairs.push({ tod, pctStable: d.pct, pctRaw: rawD.pct, maxD: d.maxD, floor, offVsOffMovedPct: ctl.pct, direction: dirc, ok: pok });
        log(`[haze-live] tod ${tod}: on vs off ${d.pct}% of the pixels that held still between two OFF shots (raw ${rawD.pct}%) over ${PIXEL_TOL}/255, max delta ${d.maxD}, floor ${floor === null ? 'none (report only)' : `${floor}%`}; OFF-vs-OFF control: ${ctl.pct}% of the frame moved (limit ${NOISE_MAX_UNSTABLE_PCT}); direction ${dirc ? JSON.stringify(dirc) : 'n/a (scenario view)'} ok=${pok}`);
      }
      writeFileSync(join(dir, 'haze-live.json'), JSON.stringify({ scenario: scenarioName, view: view ? 'far-hill' : 'scenario', shots, pairs }, null, 1) + '\n');
      console.log(`HAZE_LIVE shots=${shots.length} ok=${shots.filter((s) => s.ok).length} dir=${dir}`);
      return exit;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-haze\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[haze-live] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
