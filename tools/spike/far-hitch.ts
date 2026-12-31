/**
 * Spike: which step of switching far scenery on stalls a frame, and what it does to frames while running and after a teleport.
 *   bash tools/acgl2-live-twin.sh npx tsx tools/spike/far-hitch.ts --out runs-acgl2/farhitch [--parts stages,fill,run,tele] [--dd 15] [--legs 4] [--run-ms 30000]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { redactAll } from '../lib/acgl2-verify-redact.ts';
import { ablateGameUrl, defaultDeps } from '../perf-ablate.ts';
import { faceYaw, holdKey, outdoorTeleloc, player, teleport } from '../lib/acgl2-live-drive.ts';

/** Records every animation frame: its gap, and the main-thread time of the parts of far scenery and of the whole core frame. */
const REC = `(() => {
  const i = window.__ac.acgl2.debugInstance(), R = window.__fh = { rows: [], cur: null, far: null, on: true };
  const fresh = (t) => ({ t, dt: 0, core: 0, frame: 0, build: 0, bake: 0, sector: 0, draw: 0, flush: 0 });
  R.cur = fresh(performance.now());
  const wrap = (o, name, key) => { if (!o || typeof o[name] !== 'function' || o[name].__fh) return; const f = o[name]; const g = function (...a) { const t = performance.now(); try { return f.apply(this, a); } finally { R.cur[key] += performance.now() - t; } }; g.__fh = true; o[name] = g; };
  wrap(i, 'beginFrame', 'core'); wrap(i, 'drawOpaque', 'core'); wrap(i, 'farFrame', 'frame'); wrap(i, 'farDraw', 'draw');
  const mk = i.makeFar; i.makeFar = function () { const f = mk.call(this); if (f.setUpStep) { const q = f.setUpStep; f.setUpStep = function () { const ui = window.__ac.gameUI; (R.steps ??= []).push({ t: Math.round(performance.now()), owed: this.setUpOwed, tunnel: ui ? ui.portalSpaceState : -1 }); return q.call(this); }; } wrap(f, 'build', 'build'); wrap(f, 'bakeOne', 'bake'); wrap(f, 'rebuildSector', 'sector'); wrap(f.d, 'prepareBake', 'flush'); if (R.stage) R.stage(f); return f; };
  let last = performance.now();
  const tick = () => { const n = performance.now(); R.cur.dt = n - last; last = n; const ui = window.__ac.gameUI; R.cur.s = ui ? ui.portalSpaceState : -1; const s = i.farStats; R.cur.w = s ? s.waiting : -1; R.cur.b = s ? s.bakes : 0; R.rows.push(R.cur); R.cur = fresh(n); if (R.on) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  R.take = () => { const r = R.rows; R.rows = []; return r.map((x) => { const o = {}; for (const k in x) o[k] = Math.round(x[k] * 100) / 100; return o; }); };
  return true; })()`;
const TRIAL = process.argv.includes('--trial');
const KNOB = (v: unknown): string => TRIAL ? `(() => { const k = window.__ac.acgl2.knobs; k.farScenery = true; k.farDetail = ${v ? "'full'" : 'null'}; k.grassRadius = ${v ? 64 : 'null'}; })()` : `(() => { window.__ac.acgl2.knobs.farScenery = ${JSON.stringify(v)}; })()`;
/** One step of the set-up at a time, each followed by quiet frames, so a stall has one possible cause. */
const STAGES = `(async () => {
  const R = window.__fh, i = window.__ac.acgl2.debugInstance(), out = [];
  const frames = (n) => new Promise((r) => { let k = 0; const t = () => (++k >= n ? r() : requestAnimationFrame(t)); requestAnimationFrame(t); });
  const until = async (f, max) => { let k = 0; while (!f() && k++ < max) await frames(1); };
  let far = null, P = null, gate = { build: false, bake: false, draw: false };
  R.stage = (f) => { far = f; P = Object.getPrototypeOf(f); const b = f.build, k = f.bakeOne, d = f.draw; f.build = function (x) { return gate.build ? b.call(this, x) : false; }; f.bakeOne = function () { return gate.bake ? k.call(this) : false; }; f.draw = function (n) { return gate.draw ? d.call(this, n) : 0; }; };
  const step = async (name, go, n) => { R.take(); await go(); await frames(n); const rows = R.take(); const w = rows.reduce((a, b) => (b.dt > a.dt ? b : a)); const s = rows.map((r) => r.dt).sort((a, b) => a - b); out.push({ name, frames: rows.length, worst: w, over25: rows.filter((r) => r.dt > 25).length, median: s[s.length >> 1] }); };
  window.__ac.acgl2.knobs.farScenery = null; await frames(60);
  await step('idle', async () => {}, 120);
  await step('programs', async () => { window.__ac.acgl2.knobs.farScenery = true; await until(() => far !== null, 600); }, 60);
  await step('pictures (64 MB)', async () => { await frames(1); far.makePictures(); i.invalidateGlState(); }, 60);
  await step('bake canvas', async () => { far.makeTargets(); i.invalidateGlState(); }, 60);
  await step('blocks + sectors', async () => { gate.build = true; far.queue.push(...far.late); far.late.clear(); far.queueSorted = -1; await until(() => far.stats.waiting === 0, 1500); }, 60);
  await step('bakes, one a frame', async () => { gate.bake = true; await until(() => far.bakeQueue.length === 0, 600); }, 60);
  await step('first draws', async () => { gate.draw = true; }, 60);
  await step('settled', async () => {}, 120);
  R.stage = null; return out; })()`;
/** The first picture, one GL step at a time, 40 quiet frames after each. */
const MICRO = `(async () => {
  const R = window.__fh, i = window.__ac.acgl2.debugInstance(), gl = i.gl, out = [];
  const frames = (n) => new Promise((r) => { let k = 0; const t = () => (++k >= n ? r() : requestAnimationFrame(t)); requestAnimationFrame(t); });
  const until = async (f, max) => { let k = 0; while (!f() && k++ < max) await frames(1); };
  let far = null, bakes = 0, draw = false;
  R.stage = (f) => { far = f; const k = f.bakeOne, d = f.draw; f.bakeOne = function () { if (bakes <= 0) return false; const ok = k.call(this); if (ok) bakes--; return ok; }; f.draw = function (n) { return draw ? d.call(this, n) : 0; }; };
  const step = async (name, go) => { R.take(); await go(); await frames(40); const rows = R.take(), w = rows.reduce((a, b) => (b.dt > a.dt ? b : a)), at = rows.indexOf(w); out.push({ name, worst: w.dt, at, next: rows.slice(at, at + 3).map((r) => r.dt), js: w.core }); };
  window.__ac.acgl2.knobs.farScenery = null; await frames(60);
  await step('idle', async () => {});
  await step('programs + blocks', async () => { window.__ac.acgl2.knobs.farScenery = true; await until(() => far !== null && far.stats.waiting === 0 && far.bakeQueue.length > 8, 1500); });
  await step('make pictures', async () => { far.makePictures(); i.invalidateGlState(); });
  const clearLayer = (l) => { const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); for (const t of [far.colorTex, far.normalTex]) { gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, t, 0, l); gl.clearBufferfv(gl.COLOR, 0, new Float32Array(4)); } gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteFramebuffer(fb); i.invalidateGlState(); };
  await step('clear layer 95', async () => clearLayer(95));
  await step('clear layer 94', async () => clearLayer(94));
  await step('make bake canvas', async () => { far.makeTargets(); i.invalidateGlState(); });
  const noop = () => {}, own = (n) => { gl[n] = noop; }, back = (n) => { delete gl[n]; };
  await step('bake: model draw only', async () => { own('drawArrays'); own('blitFramebuffer'); bakes = 1; await until(() => bakes === 0, 60); back('drawArrays'); });
  await step('bake: + average down', async () => { bakes = 1; await until(() => bakes === 0, 60); back('blitFramebuffer'); });
  await step('bake: + small sizes', async () => { bakes = 1; await until(() => bakes === 0, 60); });
  await step('bake: whole again', async () => { bakes = 1; await until(() => bakes === 0, 60); });
  await step('first card draw', async () => { draw = true; });
  await step('all other bakes', async () => { bakes = 1e6; await until(() => far.bakeQueue.length === 0, 300); });
  R.stage = null; return out; })()`;
const sum = (rows: Array<Record<string, number>>): Record<string, unknown> => {
  const d = rows.map((r) => r.dt).sort((a, b) => a - b), q = (p: number): number => d[Math.min(d.length - 1, Math.floor(d.length * p))], mx = (k: string): number => Math.max(...rows.map((r) => r[k] ?? 0));
  const worst = [...rows].sort((a, b) => b.dt - a.dt).slice(0, 4);
  return { n: rows.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: d[d.length - 1], over25: d.filter((x) => x > 25).length, over40: d.filter((x) => x > 40).length, farMax: { build: mx('build'), bake: mx('bake'), sector: mx('sector'), draw: mx('draw'), frame: mx('frame') }, worst };
};

async function main(argv: string[]): Promise<number> {
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') ? argv[i + 1]! : d; };
  const log = (s: string): void => { console.error(redactAll(s)); };
  const out = resolve(flag('out', 'runs-acgl2/farhitch')); mkdirSync(out, { recursive: true });
  const parts = flag('parts', 'stages,fill,run,tele').split(','), dd = Number(flag('dd', '15')), legs = Number(flag('legs', '4')), runMs = Number(flag('run-ms', '30000'));
  const deps = defaultDeps(log, { argv, attended: false });
  const base = deps.loadScenario('mountain-owner');
  const sc = { ...base, preset: 'high' as typeof base.preset, tier: { ...base.tier, landscapeDrawDistance: dd } };
  const env: NodeJS.ProcessEnv = { ...process.env }; delete env.AC_URL;
  const url = await ablateGameUrl(sc.pins, env, argv);
  const rep: Record<string, unknown> = { dd };
  const run = async (): Promise<void> => {
    const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('../lib/game-session.ts');
    const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'far', needsStaff: true, timing: true, viewport: { width: 1920, height: 1080 }, ...sessionArgs() });
    closeOwnPageWithBrowser(browser, page);
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) } as never as Parameters<typeof player>[0];
    const SPOT = '@teleloc 0xA9B4000C [24.0 72.0 80.00] 1 0 0 0', FAR = '@teleloc 0x34DA001C [84 84 40] 1.0000 0 0 -0.0000';
    const went = await deps.goto(pp as never, { ...sc, name: 'far-hitch', teleport: argv.includes('--river') ? '@teleloc 0xA6B50030 [120.0 168.0 30.00] 1 0 0 0' : SPOT, heading: 0, measure: { ...sc.measure, settleMs: 8000 } });
    if (!went.arrived) throw new Error('the teleport did not arrive');
    const ev = <T>(js: string): Promise<T> => page.evaluate(js) as Promise<T>;
    await ev(REC); await page.waitForTimeout(1000);
    if (parts.includes('micro')) for (let k = 0; k < 2; k++) { const m = await ev<unknown[]>(MICRO); (rep.micro ??= [] as unknown[]) && (rep.micro as unknown[]).push(m); for (const x of m) log(`[fh] micro ${k} ${JSON.stringify(x)}`); }
    if (parts.includes('stages')) { rep.stages = await ev(STAGES); for (const s of rep.stages as unknown[]) log(`[fh] stage ${JSON.stringify(s)}`); }
    if (parts.includes('fill')) for (let k = 0; k < 3; k++) {
      await ev(KNOB(null)); await page.waitForTimeout(2500); await ev('window.__fh.take().length'); await ev(KNOB(true)); await page.waitForTimeout(6000);
      const r = await ev<Array<Record<string, number>>>('window.__fh.take()'); (rep.fill ??= [] as unknown[]) && (rep.fill as unknown[]).push(sum(r)); log(`[fh] fill ${k} ${JSON.stringify(sum(r))}`);
    }
    const settle = async (on: boolean): Promise<void> => { await ev(KNOB(on ? true : null)); await page.waitForTimeout(6000); };
    if (parts.includes('tele')) for (let k = 0; k < legs; k++) {
      const on = k % 4 === 1 || k % 4 === 2; await settle(on); await ev('window.__fh.take().length');
      await teleport(pp, k % 2 ? SPOT : FAR, 14000);
      const r = await ev<Array<Record<string, number>>>('window.__fh.take()'); (rep.tele ??= [] as unknown[]) && (rep.tele as unknown[]).push({ on, to: k % 2 ? 'river' : 'forest', ...sum(r), rows: r }); log(`[fh] tele ${on ? 'on ' : 'off'} ${k % 2 ? 'river' : 'forest'} ${JSON.stringify(sum(r))}`);
    }
    if (parts.includes('cover')) for (let k = 0; k < 4; k++) {
      // The knob comes on as the tunnel covers the world: a first arrival with far trees on. Off legs are the control.
      const on = k % 4 === 1 || k % 4 === 2; await ev(KNOB(null)); await page.waitForTimeout(2000);
      if (on) await ev(`(() => { const R = window.__fh, k = window.__ac.acgl2.knobs; R.forced = false; R.steps = []; Object.defineProperty(k, 'farScenery', { configurable: true, enumerable: true, get: () => (R.forced || (R.forced = window.__ac.gameUI.portalSpaceState !== 0)) ? true : null, set: () => undefined }); })()`);
      await ev('window.__fh.take().length'); await teleport(pp, k % 2 ? SPOT : FAR, 9000);
      const r = await ev<Array<Record<string, number>>>('window.__fh.take()'), steps = await ev('window.__fh.steps ?? []');
      if (on) await ev(`(() => { const k = window.__ac.acgl2.knobs; delete k.farScenery; k.farScenery = true; })()`);
      const seen = r.slice(r.findIndex((x) => x.s !== 0)).filter((x) => x.s === 0);
      (rep.cover ??= [] as unknown[]) && (rep.cover as unknown[]).push({ on, steps, shown: sum(seen), all: sum(r), rows: r });
      log(`[fh] cover ${on ? 'on ' : 'off'} ${k % 2 ? 'river' : 'forest'} steps ${JSON.stringify(steps)} world shown ${JSON.stringify(sum(seen))}`);
    }
    if (parts.includes('run')) {
      await teleport(pp, '@teleloc 0xA6B50030 [120.0 168.0 30.00] 1 0 0 0'); 
      const walk = async (yaw: number, ms: number): Promise<{ dx: number; dz: number }> => { await faceYaw(pp, yaw, 600); const a = await player(pp); await holdKey(pp, 'KeyW', ms); const b = await player(pp); return { dx: b.x - a.x, dz: b.z - a.z }; };
      const c0 = await walk(0, 800), c1 = await walk(Math.PI / 2, 800), a0 = Math.atan2(c0.dz, c0.dx), a1 = Math.atan2(c1.dz, c1.dx);
      const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a)), sense = wrap(a1 - a0) >= 0 ? 1 : -1, yawFor = (h: number): number => wrap((h - a0) / sense);
      log(`[fh] run speed ${(Math.hypot(c0.dx, c0.dz) / 0.8).toFixed(1)} m/s`);
      const start = await player(pp), tele = outdoorTeleloc(start.x, start.z, start.feetY + 1);
      for (let k = 0; k < legs; k++) {
        const on = k % 4 === 1 || k % 4 === 2; await teleport(pp, tele.text, 7000); await settle(on); await faceYaw(pp, yawFor(0), 1200); await ev('window.__fh.take().length');
        const a = await player(pp); await holdKey(pp, 'KeyW', runMs); const b = await player(pp);
        const r = await ev<Array<Record<string, number>>>('window.__fh.take()'), m = Math.hypot(b.x - a.x, b.z - a.z);
        (rep.run ??= [] as unknown[]) && (rep.run as unknown[]).push({ on, m, ...sum(r), rows: r }); log(`[fh] run ${on ? 'on ' : 'off'} ${m.toFixed(0)} m, blocks ${Math.floor(a.x / 192)} to ${Math.floor(b.x / 192)} ${JSON.stringify(sum(r))}`);
      }
    }
    writeFileSync(join(out, `hitch-dd${dd}.json`), JSON.stringify(rep));
  };
  let exit = 0, ran = false;
  try { const code = await deps.runLive(async () => { ran = true; await run(); return 0; }); exit = code; if (!ran) log(`[fh] FAILED: the preflight did not let the run start (code ${code})`); } catch (e) { log(`[fh] FAILED ${redactAll((e as Error).stack ?? String(e)).slice(0, 900)}`); exit = 1; }
  console.log(`FAR_HITCH dir=${out} exit=${exit}`); return exit;
}
void main(process.argv.slice(2)).catch((e: unknown) => { console.error(redactAll((e as Error).stack ?? String(e))); return 1; }).then(async (code) => { const { exitAfterClosingOwnPages } = await import('../lib/game-session.ts'); await exitAfterClosingOwnPages(code as number); });
