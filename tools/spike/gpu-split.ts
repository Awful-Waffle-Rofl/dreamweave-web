/** Spike: where the graphics card's time goes at one outdoor spot: each effect off against everything on, interleaved in one session. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { redactAll } from '../lib/acgl2-verify-redact.ts';
import { ablateGameUrl, defaultDeps } from '../perf-ablate.ts';
import { measureChunk, pinWorldLook } from '../lib/acgl2-verify-run.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from '../lib/pixel-twin-lib.ts';
import { paired, passTable } from '../lib/gpu-pass-lib.ts';

const FX = (o: Record<string, boolean>): string => `window.__ac.gfx.setEffects(${JSON.stringify(o)}, { persist: false });`;
const FAR = (v: unknown): string => `window.__ac.acgl2.knobs.farScenery = ${JSON.stringify(v)};`;
const ROWS: Array<[string, string, string]> = [
  ['far trees', FAR({ maxDist: 0 }), FAR(true)],
  ['grass', FX({ grass: false }), FX({ grass: true })],
  ['shadows', FX({ shadows: false }), FX({ shadows: true })],
  ['water detail', FX({ waterdetail: false, watermirror: false }), 'WATER'],
  ['edge smoothing', FX({ smoothing: false }), FX({ smoothing: true })],
  ['clouds and sky detail', FX({ clouds: false, skydetail: false }), 'SKY'],
  ['sharper ground textures', FX({ aniso: false }), FX({ aniso: true })],
  ['god rays and glare', FX({ godRays: false, sunGlare: false }), 'RAYS'],
];
async function main(argv: string[]): Promise<number> {
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : d; };
  const log = (s: string): void => { console.error(redactAll(s)); };
  const out = resolve(flag('out', 'runs-acgl2/split')), reps = Number(flag('reps', '7')); mkdirSync(out, { recursive: true });
  const deps = defaultDeps(log, { argv, attended: false }), base = deps.loadScenario('mountain-owner');
  const sc = { ...base, preset: 'high' as typeof base.preset, tier: { ...base.tier, landscapeDrawDistance: 15 } };
  const env: NodeJS.ProcessEnv = { ...process.env }; delete env.AC_URL;
  const url = await ablateGameUrl(sc.pins, env, argv), rep: Record<string, unknown> = {};
  const run = async (): Promise<void> => {
    const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('../lib/game-session.ts');
    const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'far', needsStaff: true, timing: true, viewport: { width: 1920, height: 1200 }, ...sessionArgs() });
    closeOwnPageWithBrowser(browser, page);
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) }, bp = { ...pp, front: async () => undefined, close: async () => undefined };
    const went = await deps.goto(pp as never, { ...sc, name: 'split', teleport: '@teleloc 0x33DA001C [73.87 73.20 60.0] 0.985205 0 0 0.171382', heading: 340, measure: { ...sc.measure, settleMs: 8000 } });
    if (!went.arrived) throw new Error('the teleport did not arrive');
    await pinWorldLook(bp as never, 2500, { timeOfDay: 0.78, dayGroup: 'Clear' });
    await page.evaluate(FAR(true)); await page.waitForTimeout(6000);
    const was = await page.evaluate('({ ...window.__ac.gfx.get().effects })') as Record<string, boolean>; rep.effects = was; log(`[gs] effects ${JSON.stringify(was)}`);
    const back = (r: string): string => (r === 'WATER' ? FX({ waterdetail: was.waterdetail!, watermirror: was.watermirror! }) : r === 'SKY' ? FX({ clouds: was.clouds!, skydetail: was.skydetail! }) : r === 'RAYS' ? FX({ godRays: was.godRays!, sunGlare: was.sunGlare! }) : r);
    await page.evaluate(INSTALL_TWIN_JS); await page.waitForTimeout(800); await page.evaluate(FINISH_INSTALL_JS);
    const mean = (a: number[]): number => a.reduce((x, y) => x + y, 0) / a.length, passes: Record<string, number[]> = {};
    const one = async (): Promise<{ gpu: number; cpu: number }> => { const m = await measureChunk(bp as never, 'candidate' as never, { chunk: 40, warm: 15, liveTime: false, driver: 'acgl2', gpuPass: 'passes' }), t = passTable(m.gpu ?? []); for (const [k, s] of Object.entries(t.passes)) (last[k] = s.mean); return { gpu: t.sum.mean, cpu: mean(m.cpu) }; };
    let last: Record<string, number> = {};
    const all: Record<string, { on: number[]; off: number[] }> = {}, cpu: number[] = [], total: number[] = [];
    for (let i = 0; i <= reps; i++) for (const [name, off, on] of ROWS) {
      const keys = ['smoothing', 'aniso', 'grass', 'shadows'].filter((k) => on.includes(`"${k}"`)); if (keys.some((k) => was[k] !== true)) continue;
      const r = (all[name] ??= { on: [], off: [] });
      for (const arm of i % 2 ? ['on', 'off'] : ['off', 'on']) {
        await page.evaluate(arm === 'off' ? off : back(on)); await page.waitForTimeout(i === 0 ? 1500 : 250);
        last = {}; const m = await one(); if (i === 0) continue;
        r[arm as 'on' | 'off'].push(m.gpu); if (arm === 'on') { cpu.push(m.cpu); total.push(m.gpu); for (const [k, v] of Object.entries(last)) (passes[k] ??= []).push(v); }
      }
      await page.evaluate(back(on));
    }
    await page.evaluate(UNINSTALL_TWIN_JS);
    rep.base = { gpu: +mean(total).toFixed(3), cpu: +mean(cpu).toFixed(3), passes: Object.fromEntries(Object.entries(passes).map(([k, v]) => [k, +mean(v).toFixed(3)])) }; log(`[gs] everything on ${JSON.stringify(rep.base)}`);
    for (const [name, r] of Object.entries(all)) { const p = paired(r.off, r.on); rep[name] = { costs: +p.mean.toFixed(3), ci95: +p.half.toFixed(3) }; log(`[gs] ${name} ${JSON.stringify(rep[name])}`); }
    writeFileSync(join(out, 'split.json'), JSON.stringify(rep, null, 1));
  };
  let exit = 0, ran = false;
  try { exit = await deps.runLive(async () => { ran = true; await run(); return 0; }); if (!ran) log(`[gs] FAILED preflight ${exit}`); } catch (e) { log(`[gs] FAILED ${redactAll((e as Error).stack ?? String(e)).slice(0, 900)}`); exit = 1; } finally { await deps.closeOwnPages(); }
  console.log(`GPU_SPLIT exit=${exit}`); return exit;
}
void main(process.argv.slice(2)).catch((e: unknown) => { console.error(redactAll((e as Error).stack ?? String(e))); return 1; }).then(async (code) => { const { exitAfterClosingOwnPages } = await import('../lib/game-session.ts'); await exitAfterClosingOwnPages(code as number); });
