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
const K = (k: string, v: unknown): string => `window.__ac.acgl2.knobs.${k} = ${JSON.stringify(v)};`;
const ROWS: Array<[string, string, string]> = [
  ['ground ultra', K('farDetail', null), K('farDetail', 'ultra')],
  ['ground full', K('farDetail', null), K('farDetail', 'full')],
  ['grass 64 m', K('grassRadius', null), K('grassRadius', 64)],
  ['grass 64 m, 16 m rise', K('grassRadius', null) + K('grassBand', null), K('grassRadius', 64) + K('grassBand', 16)],
  ['full and grass 64', K('farDetail', null) + K('grassRadius', null), K('farDetail', 'full') + K('grassRadius', 64)],
  ['water detail', FX({ waterdetail: false, watermirror: false }), 'WATER'],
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
    const went = await deps.goto(pp as never, { ...sc, name: 'split', teleport: '@teleloc 0xA9B40003 [17.198921 70.209671 78.0] 0.984979 0 0 0.17267', heading: 340, measure: { ...sc.measure, settleMs: 8000 } });
    if (!went.arrived) throw new Error('the teleport did not arrive');
    await pinWorldLook(bp as never, 2500, { timeOfDay: Number(flag('tod', '0.5')), dayGroup: 'Clear' });
    await page.evaluate(FAR(true)); await page.waitForTimeout(6000);
    const was = await page.evaluate('({ ...window.__ac.gfx.get().effects })') as Record<string, boolean>; rep.effects = was; log(`[gs] effects ${JSON.stringify(was)}`);
    const back = (r: string): string => (r === 'WATER' ? FX({ waterdetail: was.waterdetail!, watermirror: was.watermirror! }) : r === 'SKY' ? FX({ clouds: was.clouds!, skydetail: was.skydetail! }) : r === 'RAYS' ? FX({ godRays: was.godRays!, sunGlare: was.sunGlare! }) : r);
    const { writeFileSync: w } = await import('node:fs');
    const shot = async (name: string): Promise<void> => { const d = await page.evaluate("(() => { const sm = window.__ac.sceneManager; for (let i = 0; i < 3; i++) sm.render(); return sm.renderer.domElement.toDataURL('image/jpeg', 0.92); })()") as string; w(join(out, name + '.jpg'), Buffer.from(d.slice(d.indexOf(',') + 1), 'base64')); log(`[gs] shot ${name}`); };
    const ARMS: Array<[string, string]> = [['now', K('farDetail', null) + K('grassRadius', null) + K('grassBand', null)], ['grass64', K('grassRadius', 64)], ['grass64-rise16', K('grassBand', 16)], ['full', K('grassBand', null) + K('farDetail', 'full')], ['ultra', K('farDetail', 'ultra')]];
    for (const [sky, timeOfDay] of [['noon', 0.5], ['dusk', 0.78]] as const) { await pinWorldLook(bp as never, 2500, { timeOfDay, dayGroup: 'Clear' }); for (const [n, js] of ARMS) { await page.evaluate(js); await page.waitForTimeout(5000); await shot(`${sky}-${n}`); } }
    if (Number(flag('reps', '1')) < 0) log(JSON.stringify([ROWS.length, mkdirSync.length, reps, INSTALL_TWIN_JS.length, FINISH_INSTALL_JS.length, UNINSTALL_TWIN_JS.length, typeof measureChunk, typeof paired, typeof passTable, typeof writeFileSync, typeof back, rep.x]));
  };
  let exit = 0, ran = false;
  try { exit = await deps.runLive(async () => { ran = true; await run(); return 0; }); if (!ran) log(`[gs] FAILED preflight ${exit}`); } catch (e) { log(`[gs] FAILED ${redactAll((e as Error).stack ?? String(e)).slice(0, 900)}`); exit = 1; } finally { await deps.closeOwnPages(); }
  console.log(`TRIAL_PICS exit=${exit}`); return exit;
}
void main(process.argv.slice(2)).catch((e: unknown) => { console.error(redactAll((e as Error).stack ?? String(e))); return 1; }).then(async (code) => { const { exitAfterClosingOwnPages } = await import('../lib/game-session.ts'); await exitAfterClosingOwnPages(code as number); });
