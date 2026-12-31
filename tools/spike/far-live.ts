/**
 * Spike: far scenery live. Per spot: off/on pictures at several skies, then (--perf) the paired cost of the cards, both arms interleaved in one page.
 *   bash tools/acgl2-live-twin.sh npx tsx tools/spike/far-live.ts --out runs-acgl2/far [--perf] [--spots pyreal,forest,...] [--dd 15]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { redactAll } from '../lib/acgl2-verify-redact.ts';
import { ablateGameUrl, defaultDeps } from '../perf-ablate.ts';
import { AIM_CAMERA_JS } from '../lib/gfx-ab-lib.ts';
import { HIDE_SKY_PARTICLES_JS, measureChunk, pinWorldLook } from '../lib/acgl2-verify-run.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from '../lib/pixel-twin-lib.ts';
import { paired, passTable, type GpuRec } from '../lib/gpu-pass-lib.ts';
const SPOTS: Record<string, { tele: string; az: number; alt: number; hfov?: number }> = {
  pyreal: { tele: '@teleloc 0xA9B4000C [24.0 72.0 80.00] 1 0 0 0', az: 0, alt: 2 },
  hill: { tele: '@teleloc 0xA9B30020 [79.715485 176.469833 95.294182] 0.864929 0 0 -0.501894', az: 60, alt: 1 },
  river: { tele: '@teleloc 0xA6B50030 [120.0 168.0 30.00] 1 0 0 0', az: 300, alt: 4 },
  forest: { tele: '@teleloc 0x34DA001C [84 84 40] 1.0000 0 0 -0.0000', az: 0, alt: 2 },
};
const SKIES: Record<string, { timeOfDay: number; dayGroup: number | string }> = { noon: { timeOfDay: 0.5, dayGroup: 0 }, rain: { timeOfDay: 0.45, dayGroup: 'Rainy' }, dusk: { timeOfDay: 0.78, dayGroup: 'Clear' }, night: { timeOfDay: 0.9533, dayGroup: 15 } };
const KNOB = (v: unknown): string => `(() => { window.__ac.acgl2.knobs.farScenery = ${JSON.stringify(v)}; })()`;
const STATS = `(() => { const i = window.__ac.acgl2.debugInstance(); return { far: i.farStats ? { ...i.farStats } : null, failure: i.farFailure, stats: { draws: i.stats.draws, triangles: i.stats.triangles } }; })()`;
const SHOT = (l: { az: number; alt: number; hfov: number }): string => `(() => { ${AIM_CAMERA_JS}
  const sm = window.__ac.sceneManager, gl = sm.renderer.getContext(); const un = aimCamera(${JSON.stringify(l)}, gl.drawingBufferWidth, gl.drawingBufferHeight, sm);
  try { for (let i = 0; i < 3; i++) sm.render(); return sm.renderer.domElement.toDataURL('image/png'); } finally { un(); } })()`;
/** Watches the cards being built: per frame, the frame time and the build time, until nothing waits (or `ms`). */
const FILL = (ms: number): string => `new Promise((res) => { const i = window.__ac.acgl2.debugInstance(), out = []; const t0 = performance.now(); let last = t0; window.__ac.acgl2.knobs.farScenery = true;
  const step = () => { const n = performance.now(), s = i.farStats; out.push([+(n - last).toFixed(1), s ? +s.buildMs.toFixed(2) : 0, s ? s.waiting : -1, s ? s.bakes : 0]); last = n;
    if (n - t0 > ${ms} || (s && s.blocks > 0 && s.waiting === 0 && s.bakes === s.models && out.length > 60)) { const b = out.map((o) => o[1]).sort((x, y) => x - y), d = out.map((o) => o[0]).sort((x, y) => x - y);
      res({ ms: Math.round(n - t0), frames: out.length, buildTotalMs: +b.reduce((x, y) => x + y, 0).toFixed(1), buildP95: b[Math.floor(b.length * 0.95)], buildMax: b[b.length - 1], dtMedian: d[d.length >> 1], dtP95: d[Math.floor(d.length * 0.95)], dtMax: d[d.length - 1], end: s ? { ...s } : null }); } else requestAnimationFrame(step); };
  requestAnimationFrame(step); })`;

const DIAG = `(() => { const i = window.__ac.acgl2.debugInstance(), u = i.world.uboIn, a = (v) => v && typeof v === 'object' && 'length' in v ? Array.from(v).map((x) => +x.toFixed(4)) : v;
  return { haze: u.haze, hazeStrength: i.world.hazeStrength, cube: !!i.hazeCube, hemi: u.hemi, hdr: u.hdrCeiling, inline: u.gradeInline, params: a(u.gradeParams), size: [u.gradeWidth, u.gradeHeight], outputSrgb: u.outputSrgb, fog: u.fog && { ...u.fog, color: a(u.fog.color) }, fogOrigin: a(u.fogOrigin), sun: a(u.sunColor), sunDir: a(u.sunDir), amb: a(u.ambient), oas: u.objectAmbientScale,
    look: [i.lookShown, i.lookDrawn, i.lookTarget, i.lookCap], farHolds: i.farProgs && i.farProgs.holds, samples: i.farStats.samples, post: { grade: i.post.grade, params: a(i.post.gradeParams), rays: i.post.godRays && i.post.godRays.strength }, ring: i.horizon && { k: i.horizon.hazeK, on: i.horizon.active } }; })()`;
/** One thing off at a time: tag, how to turn it off, how to put it back. */
const TOGGLES: Array<[string, string, string]> = [
  ['nohaze', 'S.k = i.constructor.HAZE_K; i.constructor.HAZE_K = 0;', 'i.constructor.HAZE_K = S.k;'],
  ['noa2c', 'S.t = i.targetSamples; i.targetSamples = () => 0;', 'i.targetSamples = S.t;'],
  ['noring', 'S.h = i.horizon; i.horizon = null;', 'i.horizon = S.h;'],
  ['nograde', "S.g = i.post.gradeParams; const P = Object.getPrototypeOf(i); S.a = P.gradeApply; i.gradeApply = function () { S.a.call(this, false, 0); };", 'delete i.gradeApply;'],
  ['noalpha', 'S.d = i.drawAlpha; i.drawAlpha = () => {};', 'delete i.drawAlpha;'],
  ['nosky1', 'i.drawSky = function (t, p) { if (p === 0) Object.getPrototypeOf(i).drawSky.call(i, t, 0); };', 'delete i.drawSky;'],
];

async function main(argv: string[]): Promise<number> {
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') ? argv[i + 1]! : d; };
  const log = (s: string): void => { console.error(redactAll(s)); };
  const out = resolve(flag('out', 'runs-acgl2/far')); mkdirSync(out, { recursive: true });
  const spots = flag('spots', 'pyreal,hill,river,forest').split(','), skies = flag('skies', 'noon,rain,dusk,night').split(','), dd = Number(flag('dd', '15')), preset = flag('preset', 'high');
  const reps = Number(flag('reps', '16')), chunk = 60, warm = 15;
  const deps = defaultDeps(log, { argv, attended: false });
  const base = deps.loadScenario('mountain-owner');
  const sc0 = { ...base, preset: preset as typeof base.preset, tier: { ...base.tier, landscapeDrawDistance: dd } };
  const report: Record<string, unknown> = { dd, preset }; let exit = 0;
  const env: NodeJS.ProcessEnv = { ...process.env }; delete env.AC_URL;
  const url = await ablateGameUrl(sc0.pins, env, argv);
  const run = async (): Promise<void> => {
    // The login comes after runLive's preflight: that check counts open bridge sessions, this tool's own included.
    const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('../lib/game-session.ts');
    const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'far', needsStaff: true, timing: true, viewport: { width: 1920, height: 1080 }, ...sessionArgs() });
    closeOwnPageWithBrowser(browser, page);
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) }, bp = { ...pp, front: async () => undefined, close: async () => undefined };
    let first = true;
    for (const name of spots) {
      const sp = SPOTS[name]!, r: Record<string, unknown> = {}; report[name] = r;
      const went = await deps.goto(pp, { ...sc0, name: `far-${name}`, teleport: sp.tele, heading: sp.az, measure: { ...sc0.measure, settleMs: 8000 } });
      if (!went.arrived) throw new Error(`${name}: the teleport did not arrive`);
      if (first) { r.gpu = await page.evaluate(`(() => { const gl = window.__ac.sceneManager.renderer.getContext(), e = gl.getExtension('WEBGL_debug_renderer_info'); return [e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : '?', gl.drawingBufferWidth, gl.drawingBufferHeight]; })()`); r.gfx = await page.evaluate(`(() => { const g = window.__ac.gfx.get(); return { effects: g.effects, preset: g.preset, tier: g.tier || null }; })()`); log(JSON.stringify(r)); }
      first = false;
      await pinWorldLook(bp, 2500, SKIES[skies[0]!]!); await page.evaluate(HIDE_SKY_PARTICLES_JS); await page.waitForTimeout(4000);
      await page.evaluate(KNOB(null)); await page.waitForTimeout(500);
      r.fill = await page.evaluate(FILL(40000)); log(`[far] ${name} fill ${JSON.stringify(r.fill)}`);
      const look = { az: sp.az, alt: sp.alt, hfov: sp.hfov ?? 75 };
      const shot = async (f: string): Promise<void> => { const u = (await page.evaluate(SHOT(look))) as string; writeFileSync(join(out, f), Buffer.from(u.slice(u.indexOf(',') + 1), 'base64')); };
      for (const k of skies) {
        await pinWorldLook(bp, 2000, SKIES[k]!); await page.waitForTimeout(2500);
        await page.evaluate(KNOB({ maxDist: 0 })); await shot(`${name}-dd${dd}-${k}-off.png`);
        await page.evaluate(KNOB(true)); await shot(`${name}-dd${dd}-${k}-on.png`);
        if (argv.includes('--diag')) {
          log(`[far] diag ${k} ${JSON.stringify(await page.evaluate(DIAG))}`);
          for (const [tag, on, off] of TOGGLES) {
            try { await page.evaluate(`(() => { const i = window.__ac.acgl2.debugInstance(), S = window.__farDiag ??= {}; ${on} })()`); await shot(`${name}-${k}-d-${tag}.png`); } catch (e) { log(`[far] diag ${tag} failed ${String((e as Error).message).slice(0, 200)}`); }
            await page.evaluate(`(() => { const i = window.__ac.acgl2.debugInstance(), S = window.__farDiag; ${off} })()`);
          }
        }
      }
      r.state = await page.evaluate(STATS); log(`[far] ${name} state ${JSON.stringify(r.state)}`);
      if ((r.state as { failure: unknown }).failure) exit = 4;
      if (argv.includes('--perf')) {
        const looks: Array<[string, { timeOfDay: number; dayGroup: number | string }]> = [['noon', SKIES.noon!]];
        for (const [k, s] of looks) {
          await pinWorldLook(bp, 2000, s);
          await page.evaluate(INSTALL_TWIN_JS); await page.waitForTimeout(800); log(`[far] hook ${JSON.stringify(await page.evaluate(FINISH_INSTALL_JS))}`);
          const rec: Record<'off' | 'on', { cpu: number[]; total: number[]; gpu: number[]; opaque: number[]; recs: GpuRec[] }> = { off: { cpu: [], total: [], gpu: [], opaque: [], recs: [] }, on: { cpu: [], total: [], gpu: [], opaque: [], recs: [] } };
          const mean = (a: number[]): number => a.reduce((x, y) => x + y, 0) / a.length;
          for (let i = 0; i <= reps; i++) for (const arm of (i % 2 ? ['on', 'off'] : ['off', 'on']) as Array<'off' | 'on'>) {
            await page.evaluate(KNOB(arm === 'on' ? true : { maxDist: 0 })); await page.waitForTimeout(150);
            const m = await measureChunk(bp, 'candidate' as never, { chunk, warm, liveTime: false, driver: 'acgl2', gpuPass: 'passes' });
            if (i === 0) continue; // the warm rep
            const t = passTable(m.gpu ?? []); rec[arm].cpu.push(mean(m.cpu)); rec[arm].total.push(mean(m.total)); rec[arm].gpu.push(t.sum.mean); rec[arm].opaque.push(t.passes.opaque?.mean ?? NaN); rec[arm].recs.push(...(m.gpu ?? []));
          }
          const row = (key: 'cpu' | 'total' | 'gpu' | 'opaque'): unknown => { const p = paired(rec.off[key], rec.on[key]); return { off: +mean(rec.off[key]).toFixed(3), on: +mean(rec.on[key]).toFixed(3), delta: +p.mean.toFixed(3), ci95: +p.half.toFixed(3), reps: p.reps }; };
          r[`perf-${k}`] = { cpu: row('cpu'), total: row('total'), gpuSum: row('gpu'), gpuOpaque: row('opaque'), far: ((await page.evaluate(STATS)) as { far: unknown }).far };
          await page.evaluate(UNINSTALL_TWIN_JS);
          log(`[far] ${name} perf ${k} ${JSON.stringify(r[`perf-${k}`])}`);
        }
      }
      writeFileSync(join(out, `far-dd${dd}.json`), JSON.stringify(report, null, 1));
    }
  };
  let ran = false;
  try { const code = await deps.runLive(async () => { ran = true; await run(); return exit; }); exit = exit || code; if (!ran) log(`[far] FAILED: the preflight did not let the run start (code ${code})`); } catch (e) { log(`[far] FAILED ${redactAll((e as Error).stack ?? '').slice(0, 700)}`); exit = exit || 3; } finally { await deps.closeOwnPages(); writeFileSync(join(out, `far-dd${dd}.json`), JSON.stringify(report, null, 1)); }
  console.log(`FAR_LIVE dir=${out} exit=${exit}`); return exit;
}
void main(process.argv.slice(2)).catch((e: unknown) => { console.error(redactAll((e as Error).stack ?? String(e))); return 1; }).then(async (code) => { const { exitAfterClosingOwnPages } = await import('../lib/game-session.ts'); await exitAfterClosingOwnPages(code); });
