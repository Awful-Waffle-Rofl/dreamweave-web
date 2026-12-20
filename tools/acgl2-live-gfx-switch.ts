/**
 * acgl2-live-gfx-switch: the live "a graphics preset switch is clean under acgl2" check (debug build). It boots a scenario, then moves the
 * graphics controller through low, high, medium, classic and high again (`window.__ac.gfx.setPreset`, never persisted), and after each switch
 * reads the controller, acgl2's health and the frame's draw count. Console errors, page errors and unhandled rejections fail the run; warnings are
 * reported only. The console capture is an init script installed BEFORE the page loads, so boot-time errors count; a session with no Playwright page
 * behind it (no `rawPage`) can only install it after the settle, and the report says so (`bootCaptured: false`).
 *
 * A step is fresh when acgl2's frame stats CHANGED between two reads half a second apart (acgl2 exposes no frame counter to the page, so the per-frame
 * `cullMs` / `submitMs` timings and the call counters stand in: a loop that stalled leaves them frozen). A step is also accepted when dynamic
 * resolution shed it: `active` is lower than the asked preset while `gfx.get().chosen` is the asked preset. A shed is reported, never a failure.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-gfx-switch.ts --scenario eastham-square --label gfx-switch --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/gfx-switch.json`. Exit 0 when every step took (the active preset is the one asked for, or a shed one under the chosen preset), acgl2 stayed built and
 * healthy, every step drew, and no error was raised; 4 when not; 3 when the page did not load or has no acgl2 contract. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, READ_JS } from './lib/acgl2-live-read.ts';

const STEPS = ['low', 'high', 'medium', 'classic', 'high'] as const;

interface StepReport { preset: string; active: string | null; chosen: string | null; shed: boolean; built: boolean; healthOk: boolean; draws: number; fresh: boolean; ok: boolean }

const PRESET_ORDER = ['classic', 'low', 'medium', 'high', 'ultra'];
/** The frame stats that move on every frame; unchanged across a half-second gap means no frame was drawn between the two reads. */
export function statsMoved(a: Record<string, number> | null, b: Record<string, number> | null): boolean {
  if (!a || !b) return false;
  return (['cullMs', 'submitMs', 'glCalls', 'draws', 'triangles', 'programSwitches', 'textureBinds'] as const).some((k) => a[k] !== b[k]);
}

/** One step's verdict. A shed step (the asked preset is still chosen, the active one is a lower non-classic tier) is not a failure. */
export function stepOk(preset: string, active: string | null, chosen: string | null, built: boolean, healthOk: boolean, draws: number, fresh: boolean): boolean {
  const rank = (p: string | null): number => (p === null ? -1 : PRESET_ORDER.indexOf(p));
  const shed = chosen === preset && preset !== 'classic' && rank(active) >= 1 && rank(active) < rank(preset);
  return (active === preset || shed) && built && healthOk && draws > 0 && fresh;
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'acgl2-gfx-switch');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000')), stepMs = Number(flag('step-ms', '3000'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const raw = session.rawPage as { addInitScript?: (script: string) => Promise<void> } | undefined;
    const addInit = raw && typeof raw.addInitScript === 'function' ? raw.addInitScript.bind(raw) : null;
    const bootCaptured = addInit !== null;
    try {
      if (addInit) await addInit(CAPTURE_CONSOLE_JS);
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[gfx-switch] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      if (!bootCaptured) await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && window.__ac && window.__ac.acgl2 && window.__ac.gfx)`);
      if (!has) { log('[gfx-switch] the page has no acgl2 contract or no gfx controller (a player build, or acgl2 did not install)'); return 3; }
      const steps: StepReport[] = [];
      for (const preset of STEPS) {
        await page.evaluate(`window.__ac.gfx.setPreset(${JSON.stringify(preset)}, { persist: false })`);
        await page.waitForTimeout(stepMs);
        const state = await page.evaluate(`(() => { const s = window.__ac.gfx.get(); const i = window.acDebug.acgl2Info(); return { active: s.active, chosen: s.chosen, built: !!(i && i.built), healthOk: !!(i && i.healthOk) }; })()`) as { active: string | null; chosen: string | null; built: boolean; healthOk: boolean };
        const first = await page.evaluate(READ_JS) as { stats: Record<string, number> | null };
        await page.waitForTimeout(500);
        const second = await page.evaluate(READ_JS) as { stats: Record<string, number> | null };
        const draws = Math.min(first.stats?.draws ?? 0, second.stats?.draws ?? 0);
        const fresh = statsMoved(first.stats, second.stats);
        const shed = state.chosen === preset && state.active !== preset;
        steps.push({ preset, active: state.active, chosen: state.chosen, shed, built: state.built, healthOk: state.healthOk, draws, fresh, ok: stepOk(preset, state.active, state.chosen, state.built, state.healthOk, draws, fresh) });
        log(`[gfx-switch] ${preset}: active=${state.active} chosen=${state.chosen}${shed ? ' (shed)' : ''} built=${state.built} healthOk=${state.healthOk} draws=${draws} fresh=${fresh}`);
      }
      const msgs = await page.evaluate(`window.__acgl2ProbeMsgs || []`) as Array<{ type: string; text: string }>;
      const errors = msgs.filter((m) => m.type === 'error' || m.type === 'pageerror' || m.type === 'rejection');
      const warnings = msgs.filter((m) => m.type === 'warn');
      const ok = steps.every((s) => s.ok) && errors.length === 0;
      writeFileSync(join(dir, 'gfx-switch.json'), JSON.stringify({ scenario: scenarioName, bootCaptured, steps, errors, warnings, ok }, null, 2));
      log(`[gfx-switch] steps=${steps.length} errors=${errors.length} warnings=${warnings.length} -> ${ok ? 'OK' : 'FAIL'}`);
      for (const e of errors.slice(0, 8)) log(`[gfx-switch] ${e.type}: ${e.text}`);
      return ok ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-gfx-switch\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[gfx-switch] ${(e as Error).stack ?? String(e)}`); return 1; }).then((code) => {
    process.exit(code);
  });
}
