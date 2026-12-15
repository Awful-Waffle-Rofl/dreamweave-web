/**
 * acgl2-live-haze: the live look at the haze colour tint (E14, docs/acgl2-dropped-enhanced.md section 14), debug build. ONE login boots a scenario, then for each time of day pins the sky and
 * takes a PNG with the `haze` effect ON and one with it OFF (`__ac.gfx.setEffects`, never persisted): the tint is the only difference between the two on a still scene.
 * Beside each PNG it records what the page's acgl2 holds: whether a haze probe exists, whether it is ready, and the strength the Frame block carried (`world.frameUboInput.haze`), so a
 * "tint on" picture that never reached the shader is visible in the report and not only in the picture.
 *
 * Portal swirls (live jobs share one server, another character logging in at this spot draws a purple swirl that differs between frames): after each capture, when the page's tracked
 * object count changed during the capture window the shot is retaken, at most 2 times; a shot that still changed is kept and flagged (`swirlSuspect`). It never waits for the scene to empty.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-haze.ts --scenario holtburg-town-view --tods 0.5,0.75 --label e14-haze --runs-dir runs-acgl2
 *
 * `--cost 1` adds the cost of the tint: after the pictures, `--rounds` interleaved on/off rounds (alternating which arm goes first) of 120 frames of `sceneManager.render()` each (the first 10 dropped), CPU and
 * CPU + `gl.finish()` per frame; the sync column is total - CPU, a GPU PROXY. Frames are rendered back to back in one page task, so the numbers are not vsync-locked (a total near 16.7 ms on both arms would be).
 *
 * Output: `<runs-dir>/<label>/<scenario>-tod<tod>-{on,off}.png`, `haze-live.json` (with `cost` when asked). Exit 0 when every shot was taken and every ON shot had a ready probe with a strength above 0 while every OFF shot had no
 * probe and strength 0; 4 when not; 3 when the page did not load or has no acgl2 contract. Never reads or logs `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { pinWorldLook } from './lib/acgl2-verify-run.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { COST_ROUND_JS } from './acgl2-live-weapon-glow.ts';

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

const median = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); return s.length === 0 ? NaN : s[(s.length - 1) >> 1]!; };
const p95 = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); return s.length === 0 ? NaN : s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]!; };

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
  const tods = flag('tods', '0.5,0.75').split(',').map(Number), cost = flag('cost', '0') === '1', rounds = Number(flag('rounds', '10'));
  if (!/^[A-Za-z0-9._-]+$/.test(label) || tods.some((t) => !(t >= 0 && t <= 1))) { log('[haze-live] --label is letters, digits, dot, underscore, hyphen; --tods are numbers in 0..1'); return 2; }
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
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
      const shots: Shot[] = [];
      let exit = 0;
      for (const tod of tods) {
        await pinWorldLook({ evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms), front: async () => undefined, close: async () => undefined } as never, 2500, { timeOfDay: tod, dayGroup: scenario.pins.dayGroup });
        for (const arm of ['on', 'off'] as const) {
          await page.evaluate(SET_HAZE_JS(arm === 'on'));
          await page.waitForTimeout(arm === 'on' ? 9000 : 3000); // on: the probe needs its six faces (one per frame) before the strength is above 0
          const tag = `${scenarioName}-tod${String(tod).replace('.', '_')}-${arm}`;
          let retakes = 0, suspect = false, state: Record<string, unknown> = {};
          for (;;) {
            const before = await page.evaluate(HAZE_STATE_JS) as Record<string, unknown>;
            writeFileSync(join(dir, `${tag}.png`), await raw.screenshot({ type: 'png' }));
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
        }
      }
      await page.evaluate(SET_HAZE_JS(true));
      let costRes: unknown = null;
      if (cost) {
        await page.evaluate(SET_HAZE_JS(true));
        // The cost rounds call sceneManager.render() directly: the game loop is handed over the way the weapon-glow tool does it (twin install), and acgl2 is built first.
        await page.waitForTimeout(1000);
        const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
        if (!inst.ok) { log(`[haze-live] ${inst.why}`); return 3; }
        await page.waitForTimeout(1500);
        const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
        if (!fin.found) { log('[haze-live] game loop not found'); return 3; }
        if ((await prebuildAcgl2(page, log)) !== 'built') { log('[haze-live] acgl2 not built'); return 3; }
        await pinWorldLook({ evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms), front: async () => undefined, close: async () => undefined } as never, 2500, { timeOfDay: scenario.pins.timeOfDay, dayGroup: scenario.pins.dayGroup });
        await page.evaluate(SET_HAZE_JS(true)); await page.waitForTimeout(9000); // the probe's six faces
        const arms = { on: { cpu: [] as number[], total: [] as number[] }, off: { cpu: [] as number[], total: [] as number[] } };
        const strengthOn: unknown[] = [];
        for (let r = 0; r < rounds; r++) {
          for (const arm of (r % 2 === 0 ? ['on', 'off'] : ['off', 'on']) as Array<'on' | 'off'>) {
            await page.evaluate(SET_HAZE_JS(arm === 'on')); await page.waitForTimeout(arm === 'on' ? 1500 : 400);
            if (arm === 'on' && r === 0) strengthOn.push(await page.evaluate(HAZE_STATE_JS));
            const o = await page.evaluate(COST_ROUND_JS) as { cpu: number[]; total: number[] };
            arms[arm].cpu.push(...o.cpu); arms[arm].total.push(...o.total);
          }
        }
        const row = (a: { cpu: number[]; total: number[] }) => ({ n: a.cpu.length, cpuMedian: +median(a.cpu).toFixed(3), cpuP95: +p95(a.cpu).toFixed(3), totalMedian: +median(a.total).toFixed(3), totalP95: +p95(a.total).toFixed(3), syncMedian: +median(a.total.map((t, i) => t - a.cpu[i]!)).toFixed(3), syncP95: +p95(a.total.map((t, i) => t - a.cpu[i]!)).toFixed(3) });
        costRes = { scenario: scenarioName, on: row(arms.on), off: row(arms.off), onState: strengthOn[0] ?? null, note: 'cpu = sceneManager.render(); total = render + gl.finish(); sync = total - cpu, a GPU PROXY; interleaved rounds, 110 measured frames per round per arm' };
        log(`[haze-live] cost ${JSON.stringify(costRes)}`);
      }
      writeFileSync(join(dir, 'haze-live.json'), JSON.stringify({ scenario: scenarioName, shots, cost: costRes }, null, 1) + '\n');
      console.log(`HAZE_LIVE shots=${shots.length} ok=${shots.filter((s) => s.ok).length} dir=${dir}`);
      return exit;
    } finally {
      try { if (cost) await session.page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
      }
    }
  });
}

if (process.argv[1] && /acgl2-live-haze\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[haze-live] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
