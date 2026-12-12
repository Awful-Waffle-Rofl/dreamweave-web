/**
 * acgl2-live-objects: the live check of the server-object feed (A3.3). Drives the REAL client (debug build) to a scenario and compares four arms of the
 * SAME frame, interleaved in blocks (the shared machine's load swings, so one arm per run would measure the load):
 *
 *   off          acgl2 off: three draws everything.
 *   nofeed       acgl2 on, `knobs.objects.off = true`: acgl2 draws the world, three draws every object (the state before the feed).
 *   feed         acgl2 on, the feed on: the objects acgl2 takes are drawn by acgl2 (recoloured ones dressed by the appearance layer), the rest stay on three.
 *   norecolour   acgl2 on, the feed on, `knobs.objects.recolour = false` (the kill switch): recoloured objects (NPCs) stay on three.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-objects.ts [--scenario a9b4-census] [--label acgl2-objects] [--runs-dir runs-acgl2]
 *     [--settle-ms 8000] [--rounds 5] [--frames 24]
 *
 * Per arm it reports: the game loop callback's CPU ms per frame (median and mean over the interleaved blocks; JS time, the GPU is not waited for), three's
 * draw calls and triangles (`renderer.info.render`), acgl2's draws (`__ac.acgl2.stats`), the feed's counts (`acDebug.acgl2Info().objects`), the mean RGB level of
 * the whole frame and its mean absolute difference against `off` and against `nofeed`, and, for the nearest server objects, the mean level inside their screen
 * rectangle per arm (the NPC brightness question). With `--lights` it also hooks the draw of every server object's parts on three and records the lights the
 * program is handed (live point lights, ambient, directional) per arm. Output: `<runs-dir>/<label>/acgl2-objects.json`, one PNG per arm. Exit 0, or 3 when
 * the page has no acgl2 contract.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';

export const ARMS = ['off', 'nofeed', 'feed', 'norecolour'] as const;
export type Arm = typeof ARMS[number];

/** Page task: put the page in an arm. acgl2 builds lazily on the first enable: the caller waits for `acgl2Info().built` before the first call with an acgl2 arm. */
const setArmJs = (arm: Arm): string => `(() => {
  const d = window.acDebug, k = window.__ac.acgl2 && window.__ac.acgl2.knobs;
  if ('${arm}' === 'off') { d.setAcgl2(false); return true; }
  d.setAcgl2(true);
  if (!k || !k.objects) return false;
  k.objects.off = '${arm}' === 'nofeed';
  k.objects.recolour = '${arm}' !== 'norecolour';
  return true;
})()`;

/**
 * Page task: run `n` frames of the game loop's own callback, timing each, then capture the last one's pixels into window.__objArm[arm]. Returns the per-frame ms
 * and what the page says (three's info, acgl2's stats, the feed's counts). The caller has put the page in the arm and warmed it.
 */
const runArmJs = (arm: Arm, n: number): string => `(() => {
  const T = window.__twin, sm = window.__ac.sceneManager, gl = sm.renderer.getContext();
  if (!T || typeof T.loop !== 'function') return null;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, realRaf = window.requestAnimationFrame;
  const hadOwn = Object.prototype.hasOwnProperty.call(sm, 'render'), prev = sm.render;
  let buf = null;
  sm.render = function () { const r = prev.apply(this, arguments); if (buf) gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf); return r; };
  const ms = [];
  let three = null;
  try {
    for (let i = 0; i < ${n}; i++) {
      const last = i === ${n - 1};
      if (last) buf = new Uint8Array(w * h * 4);
      window.requestAnimationFrame = () => 0;
      const t0 = performance.now();
      try { T.loop(performance.now()); } finally { window.requestAnimationFrame = realRaf; }
      const dt = performance.now() - t0;
      if (!last) ms.push(dt);
      if (last) { const r = sm.renderer.info.render; three = { calls: r.calls, triangles: r.triangles }; }
    }
  } finally { if (hadOwn) sm.render = prev; else delete sm.render; }
  (window.__objArm || (window.__objArm = {}))['${arm}'] = { buf, w, h };
  const ac = window.__ac.acgl2, info = window.acDebug.acgl2Info();
  return { ms, three, acgl2Draws: ac && ac.stats ? ac.stats.draws : null, acgl2Parts: ac && ac.stats ? ac.stats.partsDrawn : null, objects: info ? info.objects : null, objectFeed: info ? info.objectFeed : null, w, h };
})()`;

/** Page task: the mean RGB level of an arm's capture, and its mean absolute difference against another arm's (top-left origin: rows are bottom-first in both). */
const COMPARE_ARMS_JS = `(() => {
  const A = window.__objArm, out = {};
  const mean = (b) => { let s = 0, n = 0; for (let i = 0; i < b.length; i += 4) { s += b[i] + b[i + 1] + b[i + 2]; n += 3; } return s / n; };
  const mad = (a, b) => { let s = 0, n = 0; for (let i = 0; i < a.length; i += 4) { s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); n += 3; } return s / n; };
  for (const k of Object.keys(A)) {
    out[k] = { level: mean(A[k].buf), vsOff: A.off && k !== 'off' ? mad(A[k].buf, A.off.buf) : null, vsNofeed: A.nofeed && k !== 'nofeed' ? mad(A[k].buf, A.nofeed.buf) : null };
  }
  return out;
})()`;

/**
 * Page task: the server objects nearest the camera that are on screen, as screen rectangles (pixels, readPixels orientation), and each one's mean RGB level
 * inside it for every captured arm. The rectangle is a body-shaped guess around the root (1.9 m tall, 0.7 m wide), so it holds some background: the arms are
 * compared on the SAME rectangle, which is what makes the ratio meaningful.
 */
const OBJECT_LEVELS_JS = `(() => {
  const sm = window.__ac.sceneManager, cam = sm.camera, A = window.__objArm;
  const first = A[Object.keys(A)[0]], w = first.w, h = first.h;
  const roots = [];
  for (const c of sm.scene.children) if (c.name && c.name.startsWith('server_') && c.visible) roots.push(c);
  const V = roots.length ? roots[0].position.constructor : null;
  if (!V) return [];
  const cp = new V(); cam.getWorldPosition(cp);
  const rows = [];
  for (const r of roots) {
    const wp = new V(); r.getWorldPosition(wp);
    const d = wp.distanceTo(cp);
    if (d > 25) continue;
    const foot = wp.clone().project(cam), head = new V(wp.x, wp.y + 1.9, wp.z).project(cam);
    if (foot.z > 1 || head.z > 1) continue;
    const cx = (foot.x * 0.5 + 0.5) * w, y0 = (foot.y * 0.5 + 0.5) * h, y1 = (head.y * 0.5 + 0.5) * h;
    const hh = Math.abs(y1 - y0), half = Math.max(2, hh * 0.18);
    const x0 = Math.max(0, Math.floor(cx - half)), x1 = Math.min(w - 1, Math.ceil(cx + half)), ya = Math.max(0, Math.floor(Math.min(y0, y1))), yb = Math.min(h - 1, Math.ceil(Math.max(y0, y1)));
    if (x1 <= x0 || yb <= ya || hh < 12) continue;
    const row = { name: r.name, dist: Math.round(d * 10) / 10, rect: [x0, ya, x1, yb], levels: {} };
    for (const k of Object.keys(A)) {
      const b = A[k].buf; let s = 0, n = 0;
      for (let y = ya; y <= yb; y++) for (let x = x0; x <= x1; x++) { const i = (y * w + x) * 4; s += b[i] + b[i + 1] + b[i + 2]; n += 3; }
      row.levels[k] = n ? s / n : null;
    }
    rows.push(row);
  }
  rows.sort((a, b) => a.dist - b.dist);
  return rows.slice(0, 12);
})()`;

/** Page task: hook the parts of every server object so the next frame records the lights the program is handed (three's side). */
const HOOK_LIGHTS_JS = `(() => {
  const sm = window.__ac.sceneManager; window.__objLights = {}; let n = 0;
  for (const c of sm.scene.children) {
    if (!c.name || !c.name.startsWith('server_')) continue;
    c.traverse((m) => {
      if (!m.isMesh) return;
      m.onBeforeRender = function (r, sc, cam, geo, mat) {
        const mats = Array.isArray(mat) ? mat : [mat];
        const mm = mats[0], pr = mm && r.properties.get(mm), u = pr && pr.uniforms; if (!u) return;
        const pl = u.pointLights ? u.pointLights.value : [], amb = u.ambientLightColor ? u.ambientLightColor.value : null, dl = u.directionalLights ? u.directionalLights.value : [];
        window.__objLights[c.name] = { kind: mm.type, inCell: c.userData.acInCell === true, live: pl.filter((x) => x.distance > 0).length, slots: pl.length, ambient: amb ? [amb.r, amb.g, amb.b] : null, scale: u.acAmbientScale ? u.acAmbientScale.value : null, sun: dl.length ? { n: dl.length, c: [dl[0].color.r, dl[0].color.g, dl[0].color.b] } : null };
      };
      n++;
    });
  }
  return n;
})()`;
const READ_LIGHTS_JS = `(() => window.__objLights || {})()`;

function median(a: number[]): number { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)]! : 0; }
function mean(a: number[]): number { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0; }

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'a9b4-census'), label = flag('label', 'acgl2-objects');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const rounds = Number(flag('rounds', '5')), frames = Number(flag('frames', '24'));
  const withLights = argv.includes('--lights');
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const out: Record<string, unknown> = { scenario: scenarioName, rounds, frames };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[acgl2-objects] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.setAcgl2 === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[acgl2-objects] the page has no acgl2 contract'); return 3; }
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[acgl2-objects] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[acgl2-objects] the game loop callback was not found'); return 3; }
      // Build acgl2 once (lazy module, program link, the world feed's replay), then leave it off until its arm.
      await page.evaluate(`window.acDebug.setAcgl2(true)`);
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        await page.waitForTimeout(1000);
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
      }
      out.built = built;
      if (!built) { log('[acgl2-objects] acgl2 did not build'); writeFileSync(join(dir, 'acgl2-objects.json'), JSON.stringify(out, null, 2) + '\n'); return 3; }
      await page.waitForTimeout(8000); // the world feed streams its blocks in over frames
      out.knobsHaveObjects = await page.evaluate(`!!(window.__ac.acgl2.knobs && window.__ac.acgl2.knobs.objects)`);
      if (out.knobsHaveObjects !== true) { log('[acgl2-objects] this build has no object feed'); writeFileSync(join(dir, 'acgl2-objects.json'), JSON.stringify(out, null, 2) + '\n'); return 3; }
      type Run = { ms: number[]; three: { calls: number; triangles: number } | null; acgl2Draws: number | null; acgl2Parts: number | null; objects: unknown; objectFeed: unknown };
      const runs: Record<Arm, Run[]> = { off: [], nofeed: [], feed: [], norecolour: [] };
      // Interleaved blocks: every round runs every arm once, so a swing in the machine's load lands on all of them.
      for (let r = 0; r < rounds; r++) {
        for (const arm of ARMS) {
          await page.evaluate(setArmJs(arm));
          await page.waitForTimeout(600);
          if (withLights && r === 0) { await page.evaluate(HOOK_LIGHTS_JS); }
          const res = await page.evaluate(runArmJs(arm, frames)) as (Run & { w: number; h: number }) | null;
          if (!res) { log('[acgl2-objects] the game loop callback vanished'); return 3; }
          runs[arm].push(res);
          if (withLights && r === 0) (out.lights ??= {} as Record<string, unknown>), ((out.lights as Record<string, unknown>)[arm] = await page.evaluate(READ_LIGHTS_JS));
        }
      }
      const arms: Record<string, unknown> = {};
      for (const arm of ARMS) {
        const all = runs[arm].flatMap((x) => x.ms), last = runs[arm][runs[arm].length - 1]!;
        arms[arm] = {
          cpuMsMedian: Math.round(median(all) * 100) / 100, cpuMsMean: Math.round(mean(all) * 100) / 100, samples: all.length,
          blockMedians: runs[arm].map((x) => Math.round(median(x.ms) * 100) / 100),
          threeCalls: last.three?.calls ?? null, threeTriangles: last.three?.triangles ?? null, acgl2Draws: last.acgl2Draws, acgl2PartsDrawn: last.acgl2Parts,
          objects: last.objects, objectFeed: last.objectFeed,
        };
      }
      out.arms = arms;
      out.pixels = await page.evaluate(COMPARE_ARMS_JS);
      out.objectLevels = await page.evaluate(OBJECT_LEVELS_JS);
      for (const arm of ARMS) {
        const url = await page.evaluate(`(() => { const a = window.__objArm['${arm}']; if (!a) return null; const c = document.createElement('canvas'); c.width = a.w; c.height = a.h; const ctx = c.getContext('2d'), img = ctx.createImageData(a.w, a.h);
          for (let y = 0; y < a.h; y++) img.data.set(a.buf.subarray((a.h - 1 - y) * a.w * 4, (a.h - y) * a.w * 4), y * a.w * 4);
          for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255; ctx.putImageData(img, 0, 0); return c.toDataURL('image/png'); })()`) as string | null;
        if (typeof url === 'string' && url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, `${arm}.png`), Buffer.from(url.slice(22), 'base64'));
      }
      await page.evaluate(`window.acDebug.setAcgl2(false)`);
      writeFileSync(join(dir, 'acgl2-objects.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[acgl2-objects] wrote ${join(dir, 'acgl2-objects.json')}`);
      log(`[acgl2-objects] arms ${JSON.stringify(arms)}`);
      log(`[acgl2-objects] pixels ${JSON.stringify(out.pixels)}`);
      log(`[acgl2-objects] objectLevels ${JSON.stringify(out.objectLevels)}`);
      if (out.lights) log(`[acgl2-objects] lights ${JSON.stringify(out.lights)}`);
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-objects\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[acgl2-objects] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
