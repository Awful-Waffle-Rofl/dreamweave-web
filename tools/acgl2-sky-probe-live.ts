/**
 * acgl2-sky-probe-live: the live check of the sky probe (F2, packages/acgl2/src/sky/SkyProbe.ts), debug build. The probe has no host consumer, so this tool creates one through
 * `page.evaluate` on the live instance (`__ac.acgl2.debugInstance().createSkyProbe(...)`) and reports two things per scenario:
 *
 *   1. COST of one face per frame, interleaved: arms `off` (no probe), `haze` (16 px, as SKY_PROBE_HAZE) and `water` (128 px with mip levels, as SKY_PROBE_WATER), each with periodS 0 so EVERY
 *      frame draws exactly one face (a cycle is six frames, the last also builds the mip levels): the on-minus-off difference is the per-frame cost of one face. Per frame, in one synchronous
 *      page task (the method of tools/gfx-ab.ts): `cpu` = the time inside `sceneManager.render()`, `sync` = the time a 1 px readPixels then blocks (a GPU PROXY, the wait for the GPU to finish
 *      the frame: it is not a GPU timer), `total` = cpu + sync. Medians and p95 over `--frames` frames, `--rounds` interleaved rounds.
 *   2. the EFFECT: a water probe (128 px) refreshing at its own 0.5 s cadence for a few seconds of real frames, then its six faces read back into a cube-cross PNG (`probe-cube.png`), and
 *      the world frame of the same moment (`world.png`).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-sky-probe-live.ts --scenarios eastham-square-classic,eastham-square-night,inn-a9b4-classic --label f2-live --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/<scenario>/{probe.json,probe-cube.png,world.png}` and a summary line per scenario and arm on stderr. Exit 0 when every scenario ran (a sealed interior draws no sky, so its
 * probe never steps: reported, not a failure), 3 when the page did not load or has no acgl2 contract. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';

type Arm = 'off' | 'haze' | 'water';
const ARMS: readonly Arm[] = ['off', 'haze', 'water'];

/** Page task: `frames` renders (after `warm` unmeasured ones) with the arm's probe alive; per frame the render time and the time a 1 px readback then waits. */
const costJs = (arm: Arm, warm: number, frames: number): string => `(() => {
  const ac = window.__ac, sm = ac.sceneManager, inst = ac.acgl2.debugInstance(), gl = inst.gl;
  const opts = ${JSON.stringify(arm)} === 'haze' ? { size: 16, periodS: 0, stars: 'hide' }
    : ${JSON.stringify(arm)} === 'water' ? { size: 128, periodS: 0, mipmaps: true, stars: 'scaled', excludeWeather: true } : null;
  const p = opts ? inst.createSkyProbe(opts) : null;
  if (p) p.measureWith(() => performance.now());
  const px = new Uint8Array(4), cpu = [], sync = [];
  const f0 = p ? p.state.faces : 0;
  for (let i = 0; i < ${warm} + ${frames}; i++) {
    const t0 = performance.now(); sm.render(); const t1 = performance.now();
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); const t2 = performance.now();
    if (i >= ${warm}) { cpu.push(t1 - t0); sync.push(t2 - t1); }
  }
  const out = { cpu, sync, faces: p ? p.state.faces - f0 : 0, ready: p ? p.ready : false, failed: p ? p.state.failed : false, probeCpuMs: p ? p.cpuMs[0] : 0 };
  if (p) p.dispose();
  return out;
})()`;

/** Page task: a water probe at its own cadence for `ms` of real frames, then the six faces as a cube cross (row 0 of a face's texels at the top, the way a cube image is stored). */
const effectJs = (ms: number): string => `(async () => {
  const ac = window.__ac, inst = ac.acgl2.debugInstance(), gl = inst.gl;
  const p = inst.createSkyProbe({ size: 128, periodS: 0.5, mipmaps: true, stars: 'scaled', excludeWeather: true });
  if (!p) return { error: 'createSkyProbe returned null' };
  await new Promise((r) => setTimeout(r, ${ms}));
  const state = JSON.parse(JSON.stringify(p.state));
  const S = 128, cv = document.createElement('canvas'); cv.width = S * 4; cv.height = S * 3;
  const c2 = cv.getContext('2d'); c2.fillStyle = '#202020'; c2.fillRect(0, 0, cv.width, cv.height);
  // face order of the GL cube: +X -X +Y -Y +Z -Z; the cross: row 0 +Y, row 1 -X +Z +X -Z, row 2 -Y
  const at = [[2, 1], [0, 1], [1, 0], [1, 2], [1, 1], [3, 1]];
  const fb = gl.createFramebuffer(); const prev = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
  const sums = [];
  for (let f = 0; f < 6; f++) {
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + f, p.texture, 0);
    const buf = new Uint8Array(S * S * 4); gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    let s = 0; for (let i = 0; i < S * S; i++) s += buf[i * 4] + buf[i * 4 + 1] + buf[i * 4 + 2];
    sums.push(Math.round(s / (S * S * 3)));
    const img = new ImageData(new Uint8ClampedArray(buf), S, S); c2.putImageData(img, at[f][0] * S, at[f][1] * S);
  }
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prev); gl.deleteFramebuffer(fb);
  const out = { state, ready: p.ready, meanLevelPerFace: sums, url: cv.toDataURL('image/png') };
  p.dispose();
  return out;
})()`;

const median = (a: number[]): number => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1]! : NaN; };
const p95 = (a: number[]): number => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]! : NaN; };
const r3 = (x: number): number => Math.round(x * 1000) / 1000;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const names = flag('scenarios', 'eastham-square-classic').split(',').filter(Boolean);
  const label = flag('label', 'acgl2-sky-probe-live'), runsDir = flag('runs-dir', DEFAULT_RUNS_DIR);
  const settleMs = Number(flag('settle-ms', '8000')), frames = Number(flag('frames', '240')), rounds = Number(flag('rounds', '4')), effectMs = Number(flag('effect-ms', '3500'));
  if (!(frames >= 30 && rounds >= 1 && rounds <= 12)) { log('[sky-probe-live] --frames wants >= 30, --rounds 1..12'); return 2; }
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
        if (!went.arrived) { log(`[sky-probe-live] ${name}: ${gotoFailureText(went)}`); code = 3; continue; }
        await page.waitForTimeout(settleMs);
        await page.evaluate(CAPTURE_CONSOLE_JS);
        const has = await page.evaluate(`!!(window.__ac && window.__ac.acgl2 && typeof window.__ac.acgl2.debugInstance === 'function' && window.__ac.sceneManager)`);
        if (!has) { log(`[sky-probe-live] ${name}: the page has no acgl2 contract (a player build, or acgl2 did not install)`); code = 3; continue; }
        let built = false;
        for (let i = 0; i < 40 && !built; i++) {
          built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
          if (!built) await page.waitForTimeout(1000);
        }
        await page.waitForTimeout(8000); // the world feed streams its blocks in over frames
        const sealed = await page.evaluate(`!!(window.__ac.skybox && window.__ac.skybox.isSealedInterior)`) as boolean;
        // 1. cost, interleaved off / haze / water over the rounds
        const samples: Record<Arm, { cpu: number[]; sync: number[]; faces: number; failed: boolean; probeCpuMs: number[] }> = {
          off: { cpu: [], sync: [], faces: 0, failed: false, probeCpuMs: [] }, haze: { cpu: [], sync: [], faces: 0, failed: false, probeCpuMs: [] }, water: { cpu: [], sync: [], faces: 0, failed: false, probeCpuMs: [] },
        };
        for (let r = 0; r < rounds; r++) {
          for (const arm of (r % 2 === 0 ? ARMS : [...ARMS].reverse())) {
            const o = await page.evaluate(costJs(arm, 30, frames)) as { cpu: number[]; sync: number[]; faces: number; failed: boolean; probeCpuMs: number };
            const s = samples[arm];
            s.cpu.push(...o.cpu); s.sync.push(...o.sync); s.faces += o.faces; s.failed ||= o.failed; s.probeCpuMs.push(o.probeCpuMs);
          }
        }
        const stat = (arm: Arm) => {
          const s = samples[arm]; const total = s.cpu.map((c, i) => c + s.sync[i]!);
          return { frames: s.cpu.length, faces: s.faces, failed: s.failed, cpuMedian: r3(median(s.cpu)), cpuP95: r3(p95(s.cpu)), syncMedian: r3(median(s.sync)), syncP95: r3(p95(s.sync)), totalMedian: r3(median(total)), totalP95: r3(p95(total)), probeOwnCpuMsLastFace: r3(median(s.probeCpuMs)) };
        };
        const res = { off: stat('off'), haze: stat('haze'), water: stat('water') };
        const d = (a: 'haze' | 'water') => ({ cpuMedian: r3(res[a].cpuMedian - res.off.cpuMedian), syncMedian: r3(res[a].syncMedian - res.off.syncMedian), totalMedian: r3(res[a].totalMedian - res.off.totalMedian) });
        // 2. the effect
        const eff = await page.evaluate(effectJs(effectMs)) as { error?: string; state?: unknown; ready?: boolean; meanLevelPerFace?: number[]; url?: string };
        if (typeof eff.url === 'string' && eff.url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, 'probe-cube.png'), Buffer.from(eff.url.slice(22), 'base64'));
        const cap = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null };
        if (typeof cap.url === 'string' && cap.url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, 'world.png'), Buffer.from(cap.url.slice(22), 'base64'));
        const msgs = await page.evaluate(`(window.__acgl2ProbeMsgs || []).filter((m) => m.type === 'error' || m.type === 'pageerror' || m.type === 'rejection').slice(0, 10)`);
        const out = { scenario: name, sealed, rounds, frames, arms: res, deltaHaze: d('haze'), deltaWater: d('water'), effect: { error: eff.error, state: eff.state, ready: eff.ready, meanLevelPerFace: eff.meanLevelPerFace }, pageErrors: msgs };
        writeFileSync(join(dir, 'probe.json'), JSON.stringify(out, null, 2) + '\n');
        log(`[sky-probe-live] ${name} sealed=${sealed}  off cpu ${res.off.cpuMedian} sync ${res.off.syncMedian} total ${res.off.totalMedian} ms (p95 ${res.off.totalP95})`);
        log(`[sky-probe-live] ${name}  haze16 on: cpu ${res.haze.cpuMedian} sync ${res.haze.syncMedian} total ${res.haze.totalMedian} (p95 ${res.haze.totalP95}); delta cpu ${d('haze').cpuMedian} sync ${d('haze').syncMedian} total ${d('haze').totalMedian}; faces ${res.haze.faces}`);
        log(`[sky-probe-live] ${name}  water128 on: cpu ${res.water.cpuMedian} sync ${res.water.syncMedian} total ${res.water.totalMedian} (p95 ${res.water.totalP95}); delta cpu ${d('water').cpuMedian} sync ${d('water').syncMedian} total ${d('water').totalMedian}; faces ${res.water.faces}`);
        log(`[sky-probe-live] ${name}  effect: ready=${eff.ready} state=${JSON.stringify(eff.state)} mean level per face ${JSON.stringify(eff.meanLevelPerFace)} errors=${JSON.stringify(msgs)}`);
      } finally {
        try { await session.close(); } finally { await deps.closeOwnPages(); }
      }
    }
    return code;
  });
}

if (process.argv[1] && /acgl2-sky-probe-live\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[sky-probe-live] ${(e as Error).stack ?? String(e)}`); return 1; }).then((code) => { process.exit(code); });
}
