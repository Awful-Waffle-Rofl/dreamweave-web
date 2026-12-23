/**
 * acgl2-live-shadow-soft: the live evidence for the softer, smoothly moving sun shadow. ONE login, High preset, the clock pinned:
 *   1. a big tree of the wooded scenario: its leaf cards' texel size on the surface (read back from the mesh buffers) beside the shadow map's texel;
 *   2. the same frame of that tree's shadow, close and mid-range, under `old` (stepped sun, one tap), the same in an 8192 map, both soft strengths, the soft filter in a 2048 map and with
 *      Multiple Pass Alpha on (the water land variant draws the ground on High);
 *   3. the shimmer run: camera fixed, foliage sway and grass off, the clock stepped frame by frame at its own measured speed, counting the pixels of a crop that change from one frame to the next,
 *      for the old steps and for each `shadowSunStep`, with a shadows-off control;
 *   4. close views of the character's own shadow (and, with `--town`, of a town).
 *
 *   sim submit --class batch ... -- npx tsx tools/acgl2-live-shadow-soft.ts --param fastboot=0 --label shadow-soft --runs-dir runs-acgl2
 *
 * A measurement, not a verdict: exit 0 when the page loaded, 3 when it did not or has no acgl2 contract. Never reads or logs `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { pinWorldLook } from './lib/acgl2-verify-run.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { AIM_CAMERA_JS } from './lib/gfx-ab-lib.ts';
import { SURF_CLIP } from '../packages/acgl2/src/world/PartCaster.ts';

/** The biggest near trees: casters with a cut-out batch, with the leaf texel on their surface (m) read back from the arena buffers. */
const TREES_JS = `(() => {
  const ac = window.__ac, i = ac.acgl2.debugInstance(), w = i.world, st = w.store, ar = i.arena, gl = ac.sceneManager.renderer.getContext();
  const cam = ac.sceneManager.cameraRecord.pos, cur = w.casters, out = [];
  cur.begin(0);
  for (let r = cur.next(); r >= 0; r = cur.next()) {
    if (!(w.rad[r] >= 3)) continue;
    const d = Math.hypot(w.cx[r] - cam[0], w.cz[r] - cam[2]);
    if (d > 45 || d < 6) continue;
    const ch = st.chains[w.chainOf[r]], mi = ch.levelMesh.length > 0 && ch.levelMesh[0] >= 0 ? ch.levelMesh[0] : ch.boundsMesh, m = st.meshes[mi];
    if (!m) continue;
    const clips = [];
    for (let b = m.batchStart; b < m.batchEnd; b++) if (st.batchCaster(b) === ${SURF_CLIP}) clips.push(b);
    if (!clips.length) continue;
    out.push({ row: r, d, rad: w.rad[r], meshRad: m.radius, c: [w.cx[r], w.cy[r], w.cz[r]], clips });
  }
  out.sort((a, b) => b.rad - a.rad);
  const top = out.slice(0, 6);
  for (const t of top) {
    const scale = t.rad / t.meshRad; let wa = 0, ta = 0; const sizes = [];
    for (const b of t.clips) {
      const first = st.batches.first[b], count = st.batches.count[b], bk = i.textures.buckets[st.batches.bucket[b]];
      if (!bk) continue;
      sizes.push(bk.width + 'x' + bk.height);
      const idx = new Uint32Array(count);
      gl.bindBuffer(gl.COPY_READ_BUFFER, ar.indexBuffer); gl.getBufferSubData(gl.COPY_READ_BUFFER, first * 4, idx);
      let lo = Infinity, hi = 0; for (const v of idx) { if (v < lo) lo = v; if (v > hi) hi = v; }
      const f = new Float32Array((hi - lo + 1) * 9);
      gl.bindBuffer(gl.COPY_READ_BUFFER, ar.vertexBuffer); gl.getBufferSubData(gl.COPY_READ_BUFFER, lo * 36, f);
      for (let k = 0; k + 2 < count; k += 3) {
        const p = [0, 1, 2].map((j) => (idx[k + j] - lo) * 9);
        const e = (a, o) => f[p[a] + o] - f[p[0] + o];
        const ax = e(1, 0), ay = e(1, 1), az = e(1, 2), bx = e(2, 0), by = e(2, 1), bz = e(2, 2);
        wa += Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx) * 0.5 * scale * scale;
        ta += Math.abs(e(1, 6) * e(2, 7) - e(1, 7) * e(2, 6)) * 0.5 * bk.width * bk.height;
      }
      gl.bindBuffer(gl.COPY_READ_BUFFER, null);
    }
    t.leafTexelM = ta > 0 ? Math.sqrt(wa / ta) : null; t.sizes = sizes; delete t.clips;
  }
  return { cam: [cam[0], cam[1], cam[2]], trees: top, total: out.length };
})()`;

interface Pose { pos: number[]; az: number; alt: number; hfov: number }
interface Arm { name: string; soft: number; step: number; size: number; bias?: number; effects?: Record<string, boolean> }

const ARMS: readonly Arm[] = [
  { name: 'old', soft: 0, step: -1, size: 4096 },
  { name: 'old8192', soft: 0, step: -1, size: 8192 },
  { name: 'soft1', soft: 1, step: 0, size: 4096 },
  { name: 'soft2', soft: 2, step: 0, size: 4096 },
  { name: 'soft2-2048', soft: 2, step: 0, size: 2048 },
  { name: 'soft2-mpa', soft: 2, step: 0, size: 4096, effects: { multiPassAlpha: true } },
];

const POSE_JS = (p: Pose): string => `
  ${AIM_CAMERA_JS}
  const ac = window.__ac, sm = ac.sceneManager, gl = sm.renderer.getContext(), g = ac.gfxDebug, rec = sm.cameraRecord;
  const home = [rec.pos[0], rec.pos[1], rec.pos[2]], hq = { x: rec.quat[0], y: rec.quat[1], z: rec.quat[2], w: rec.quat[3] };
  sm.publishCameraPose(${p.pos.join(',')}, hq);
  const unaim = aimCamera(${JSON.stringify({ az: p.az, alt: p.alt, hfov: p.hfov })}, gl.drawingBufferWidth, gl.drawingBufferHeight, sm);
  const restore = () => { unaim(); sm.publishCameraPose(home[0], home[1], home[2], hq); };
  const arm = (a) => { g.set('shadowSunStep', a.step); g.set('shadowSoft', a.soft); g.set('shadowMapSize', a.size); g.set('shadowSoftBias', a.bias === undefined ? 0 : a.bias); };`;

/** The arms of the contact-bias shots: the one-tap state before the change, then the shipped filter at each extra bias. */
const BIAS_ARMS: readonly Arm[] = [{ name: 'old', soft: 0, step: -1, size: 4096 }, { name: 'narrow', soft: 1, step: 0, size: 4096 }, ...[0, 0.1, 0.25].map((b) => ({ name: `bias${String(b).replace('.', '_')}`, soft: 2, step: 0, size: 4096, bias: b }))];

/** Thin standing things near the camera (a torch, a post, a fence): small casters, nearest first. */
const POSTS_JS = `(() => {
  const ac = window.__ac, w = ac.acgl2.debugInstance().world, cam = ac.sceneManager.cameraRecord.pos, cur = w.casters, out = [];
  cur.begin(0);
  for (let r = cur.next(); r >= 0; r = cur.next()) {
    const d = Math.hypot(w.cx[r] - cam[0], w.cz[r] - cam[2]);
    if (d < 3.5 || d > 16 || w.rad[r] > 2.2 || w.rad[r] < 0.5) continue;
    out.push({ d, rad: w.rad[r], c: [w.cx[r], w.cy[r], w.cz[r]] });
  }
  return out.sort((a, b) => a.d - b.d).slice(0, 3);
})()`;

const SHOT_JS = (p: Pose, a: Arm): string => `(() => {
  ${POSE_JS(p)}
  const G = ac.gfx, known = Object.assign({}, G.get().effects);
  try {
    arm(${JSON.stringify(a)});
    ${a.effects ? `G.setEffects(${JSON.stringify(a.effects)}, { persist: false });` : ''}
    sm.render(); sm.render(); sm.render();
    const url = sm.renderer.domElement.toDataURL('image/png');
    const sh = JSON.parse(JSON.stringify(g.info().shadows)); delete sh.map; delete sh.center;
    return { url, sh };
  } finally { ${a.effects ? 'G.setEffects(known, { persist: false });' : ''} restore(); }
})()`;

/** One chunk of the shimmer run: frames k0..k1 of the time series, each compared with the one before it over the centre crop. */
const SHIMMER_JS = (p: Pose, a: Arm, t0: number, perFrame: number, k0: number, k1: number, shadows: boolean): string => `(() => {
  ${POSE_JS(p)}
  const sky = ac.skybox, W = Math.min(640, gl.drawingBufferWidth), H = Math.min(400, gl.drawingBufferHeight);
  const x = (gl.drawingBufferWidth - W) >> 1, y = (gl.drawingBufferHeight - H) >> 1;
  let prev = new Uint8Array(W * H * 4), cur = new Uint8Array(W * H * 4);
  const changed = [], strong = [], follows = [];
  const draw = (k, into) => { window.acDebug.freezeTimeOfDay(${t0} + k * ${perFrame}); sm.render(); gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null); gl.readPixels(x, y, W, H, gl.RGBA, gl.UNSIGNED_BYTE, into); };
  try {
    arm(${JSON.stringify(a)}); window.__ac.gfx.setEffects({ shadows: ${shadows} }, { persist: false });
    draw(${k0}, prev); draw(${k0}, prev);
    let n0 = g.info().shadows.sunKeyChanges;
    for (let k = ${k0} + 1; k <= ${k1}; k++) {
      draw(k, cur);
      let c = 0, s = 0;
      for (let i = 0; i < cur.length; i += 4) {
        const d = Math.abs(cur[i] - prev[i]) + Math.abs(cur[i + 1] - prev[i + 1]) + Math.abs(cur[i + 2] - prev[i + 2]);
        if (d > 12) { c++; if (d > 36) s++; }
      }
      changed.push(c); strong.push(s);
      const n = g.info().shadows.sunKeyChanges; follows.push(n - n0); n0 = n;
      const t = prev; prev = cur; cur = t;
    }
    return { changed, strong, follows, sun: g.info().shadows.sun, px: W * H };
  } finally { window.__ac.gfx.setEffects({ shadows: true }, { persist: false }); restore(); }
})()`;

export function summarize(changed: readonly number[], strong: readonly number[], follows: readonly number[]): Record<string, number> {
  const sorted = [...changed].sort((a, b) => a - b), at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  const sum = (v: readonly number[]): number => v.reduce((a, b) => a + b, 0);
  return { frames: changed.length, mean: Math.round(sum(changed) / Math.max(1, changed.length)), p50: at(0.5), p95: at(0.95), max: at(1), strongMean: Math.round(sum(strong) / Math.max(1, strong.length)), strongMax: Math.max(0, ...strong), follows: sum(follows) };
}

const decode = (url: string): Buffer => Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(redactAll(s)); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'forest-34da-n'), label = flag('label', 'shadow-soft'), runsDir = flag('runs-dir', DEFAULT_RUNS_DIR);
  const tod = Number(flag('tod', '0.68')), frames = Number(flag('frames', '900')), town = flag('town', 'eastham-square');
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  const report: Record<string, unknown> = { scenario: scenarioName, tod };
  const save = (): void => writeFileSync(join(dir, 'shadow-soft.json'), JSON.stringify(report, null, 1) + '\n');
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const ev = <T,>(js: string): Promise<T> => page.evaluate(js) as Promise<T>;
    const shots = async (tag: string, pose: Pose, arms: readonly Arm[]): Promise<void> => {
      for (const a of arms) {
        const r = await ev<{ url: string; sh: unknown }>(SHOT_JS(pose, a));
        writeFileSync(join(dir, `${tag}-${a.name}.png`), decode(r.url));
        report[`${tag}-${a.name}`] = r.sh;
        log(`[shadow-soft] ${tag}-${a.name} ${JSON.stringify(r.sh)}`);
      }
      save();
    };
    const look = async (): Promise<void> => {
      await pinWorldLook({ evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms), front: async () => undefined, close: async () => undefined } as never, 2500, { timeOfDay: tod, dayGroup: 0 });
      await page.waitForTimeout(3000);
    };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[shadow-soft] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(10000);
      if (!await ev<boolean>(`!!(window.acDebug && window.__ac && window.__ac.acgl2 && window.__ac.gfx && window.__ac.gfxDebug && window.__ac.acgl2.debugInstance)`)) { log('[shadow-soft] no acgl2 contract'); return 3; }
      // The clock's own speed, before it is pinned.
      const rate = await ev<number>(`new Promise((ok) => { const k = window.__ac.skybox; window.acDebug.freezeTimeOfDay(null); setTimeout(() => { const a = k.timeOfDay, t = performance.now(); setTimeout(() => { let d = k.timeOfDay - a; if (d < 0) d += 1; ok(d / ((performance.now() - t) / 1000)); }, 6000); }, 500); })`);
      report.todPerSecond = rate;
      log(`[shadow-soft] clock: ${rate} of a day per second (${(1 / rate / 60).toFixed(1)} min a day)`);
      await look();
      if (flag('mode', 'all') !== 'shimmer') {
        const ts = deps.loadScenario(town);
        const tw = await deps.goto(page, ts);
        if (tw.arrived) {
          await page.waitForTimeout(8000);
          await look();
          await ev(`(() => window.__ac.gfx.setEffects({ grass: false, foliage: false }, { persist: false }))()`);
          await page.waitForTimeout(1500);
          const c = await ev<number[]>(`(() => { const p = window.__ac.sceneManager.cameraRecord.pos; return [p[0], p[1], p[2]]; })()`);
          report.townSun = await ev(`window.__ac.gfxDebug.info().shadows.sun`);
          const ground = c[1]! - 2.2;
          // The character in the open (the chase camera stands about 2.9 m south of it), from above and behind; then the square's torch post about 5 m to one side and 7 m ahead.
          await shots('bias-feet', { pos: [c[0]! + 0.3, ground + 2.7, c[2]! + 0.7], az: 0, alt: -48, hfov: 55 }, BIAS_ARMS);
          if (flag('mode', 'all') === 'feet') {
            await shots('bias-torchW', { pos: [c[0]! - 4.6, ground + 2.4, c[2]! + 4.0], az: 0, alt: -34, hfov: 60 }, BIAS_ARMS);
            await shots('bias-torchE', { pos: [c[0]! + 4.6, ground + 2.4, c[2]! + 4.0], az: 0, alt: -34, hfov: 60 }, BIAS_ARMS);
            report.cam = c;
            save();
            return 0;
          }
          const posts = await ev<Array<{ d: number; rad: number; c: number[] }>>(POSTS_JS);
          report.posts = posts;
          log(`[shadow-soft] posts ${JSON.stringify(posts)}`);
          let n = 0;
          for (const q of posts) await shots(`bias-post${n++}`, { pos: [q.c[0]! + 0.3, ground + 2.2, q.c[2]! - 3], az: 0, alt: -32, hfov: 55 }, BIAS_ARMS);
        } else log(`[shadow-soft] town: ${gotoFailureText(tw)}`);
        const back = await deps.goto(page, scenario);
        if (back.arrived) {
          await page.waitForTimeout(8000);
          await pinWorldLook({ evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms), front: async () => undefined, close: async () => undefined } as never, 2500, { timeOfDay: Number(flag('low-tod', '0.79')), dayGroup: 0 });
          await page.waitForTimeout(3000);
          await ev(`(() => window.__ac.gfx.setEffects({ grass: false, foliage: false }, { persist: false }))()`);
          await page.waitForTimeout(1500);
          report.lowSun = await ev(`window.__ac.gfxDebug.info().shadows.sun`);
          log(`[shadow-soft] low sun ${JSON.stringify(report.lowSun)}`);
          const c = await ev<number[]>(`(() => { const p = window.__ac.sceneManager.cameraRecord.pos; return [p[0], p[1], p[2]]; })()`);
          await shots('bias-slope', { pos: [c[0]!, c[1]! + 2, c[2]!], az: 0, alt: -28, hfov: 85 }, BIAS_ARMS);
          await shots('bias-slope-w', { pos: [c[0]!, c[1]! + 2, c[2]!], az: 270, alt: -28, hfov: 85 }, BIAS_ARMS);
        }
        save();
        await look();
      }
      const noGrass = `(() => { window.__ac.gfx.setEffects({ grass: false, foliage: false }, { persist: false }); const e = window.__ac.gfx.get().effects; return e; })()`;
      report.effects = await ev(`(() => window.__ac.gfx.get().effects)()`);
      const trees = await ev<{ cam: number[]; trees: Array<{ row: number; d: number; rad: number; c: number[]; leafTexelM: number | null; sizes: string[] }>; total: number }>(TREES_JS);
      report.trees = trees;
      log(`[shadow-soft] trees ${JSON.stringify(trees)}`);
      const sun = await ev<number[]>(`(() => window.__ac.gfxDebug.info().shadows.sun)()`);
      report.sun = sun;
      log(`[shadow-soft] sun ${JSON.stringify(sun)}`);
      save();
      const tree = trees.trees[0];
      if (!tree || !(sun[1]! > 0)) { log('[shadow-soft] no tree with a cut-out crown in range, or no sun'); return 3; }
      const groundY = await ev<number>(`window.__ac.gfxDebug && window.__ac.sceneManager.cameraRecord.pos[1] - 2.2`);
      const h = Math.max(1, tree.c[1]! - groundY), shadowAt = [tree.c[0]! - (sun[0]! * h) / sun[1]!, groundY, tree.c[2]! - (sun[2]! * h) / sun[1]!];
      report.shadowAt = shadowAt;
      // Camera poses looking at the shadow centre from the north or south of it (the sun's side is east or west, so the trunk is not in the way).
      const pose = (back: number, up: number, hfov: number): Pose => ({ pos: [shadowAt[0]!, groundY + up, shadowAt[2]! - back], az: 0, alt: -Math.atan2(up, back) * 180 / Math.PI, hfov });
      const close = pose(5, 5, 70), mid = pose(16, 8, 70);
      if (flag('mode', 'all') === 'all') {
      await ev(noGrass);
      await page.waitForTimeout(1500);
      await shots('tree-close', close, ARMS);
      await shots('tree-mid', mid, ARMS.filter((a) => a.name !== 'soft2-2048'));
      // The shipped look (grass and sway on).
      await ev(`(() => window.__ac.gfx.setEffects({ grass: true, foliage: true }, { persist: false }))()`);
      await page.waitForTimeout(2500);
      await shots('tree-mid-grass', mid, ARMS.filter((a) => a.name === 'old' || a.name === 'soft2'));
      // The character's own shadow (feet, shape).
      const me: Pose = { pos: [trees.cam[0]!, groundY + 2.6, trees.cam[2]! - 0.5], az: 0, alt: -45, hfov: 70 };
      await shots('self', me, ARMS.filter((a) => a.name === 'old' || a.name === 'soft1' || a.name === 'soft2'));
      }
      // Shimmer.
      await ev(noGrass);
      await page.waitForTimeout(1500);
      const perFrame = rate / 60;
      const runs: Array<{ name: string; arm: Arm; shadows: boolean }> = [
        { name: 'old-steps-one-tap', arm: { name: '', soft: 0, step: -1, size: 4096 }, shadows: true },
        { name: 'old-steps-soft2', arm: { name: '', soft: 2, step: -1, size: 4096 }, shadows: true },
        { name: 'every-frame-soft2', arm: { name: '', soft: 2, step: 0, size: 4096 }, shadows: true },
        { name: 'step0.02-soft2', arm: { name: '', soft: 2, step: 0.02, size: 4096 }, shadows: true },
        { name: 'step0.05-soft2', arm: { name: '', soft: 2, step: 0.05, size: 4096 }, shadows: true },
        { name: 'every-frame-one-tap', arm: { name: '', soft: 0, step: 0, size: 4096 }, shadows: true },
        { name: 'control-shadows-off', arm: { name: '', soft: 0, step: -1, size: 4096 }, shadows: false },
      ];
      const shimmer: Record<string, unknown> = {};
      report.shimmer = shimmer;
      for (const run of runs) {
        const changed: number[] = [], strong: number[] = [], follows: number[] = [];
        let px = 0;
        for (let k = 0; k < frames; k += 150) {
          const r = await ev<{ changed: number[]; strong: number[]; follows: number[]; px: number }>(SHIMMER_JS(close, run.arm, tod, perFrame, k, Math.min(frames, k + 150), run.shadows));
          changed.push(...r.changed); strong.push(...r.strong); follows.push(...r.follows); px = r.px;
        }
        shimmer[run.name] = { ...summarize(changed, strong, follows), px, changed, strong };
        log(`[shadow-soft] shimmer ${run.name} ${JSON.stringify(summarize(changed, strong, follows))} of ${px} px`);
        save();
      }
      await ev(`(() => { window.__ac.gfx.setEffects({ grass: true, foliage: true }, { persist: false }); window.__ac.gfxDebug.set('shadowSoft', 2); window.__ac.gfxDebug.set('shadowSunStep', 0); window.__ac.gfxDebug.set('shadowMapSize', 4096); })()`);
      // The town scene.
      if (town !== 'none' && flag('mode', 'all') === 'all') {
        const ts = deps.loadScenario(town);
        const tw = await deps.goto(page, ts);
        if (tw.arrived) {
          await page.waitForTimeout(8000);
          await look();
          const c = await ev<number[]>(`(() => { const p = window.__ac.sceneManager.cameraRecord.pos; return [p[0], p[1], p[2]]; })()`);
          await shots('town-self', { pos: [c[0]!, c[1]! + 1.5, c[2]! - 1], az: 0, alt: -32, hfov: 80 }, ARMS.filter((a) => a.name === 'old' || a.name === 'soft1' || a.name === 'soft2'));
          await shots('town-wide', { pos: [c[0]!, c[1]! + 8, c[2]! - 6], az: 0, alt: -22, hfov: 90 }, ARMS.filter((a) => a.name === 'old' || a.name === 'soft2'));
        } else log(`[shadow-soft] town: ${gotoFailureText(tw)}`);
      }
      save();
      console.log(`SHADOW_SOFT scenario=${scenarioName} dir=${dir}`);
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-shadow-soft\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[shadow-soft] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
