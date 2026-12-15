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
 * Output: `<runs-dir>/<label>/<scenario>-tod<tod>-{on,off}.png` and `haze-live.json`. Exit 0 when every shot was taken and every ON shot had a ready probe with a strength above 0 while every OFF shot had no
 * probe and strength 0; 4 when not; 3 when the page did not load or has no acgl2 contract. Never reads or logs `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { pinWorldLook } from './lib/acgl2-verify-run.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';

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
      writeFileSync(join(dir, 'haze-live.json'), JSON.stringify({ scenario: scenarioName, shots }, null, 1) + '\n');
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
