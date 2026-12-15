/**
 * acgl2-live-gfx-switch: the live "a graphics preset switch is clean under acgl2" check (debug build). It boots a scenario, then moves the
 * graphics controller through low, high, medium, classic and high again (`window.__ac.gfx.setPreset`, never persisted), and after each switch
 * reads the controller, acgl2's health and the frame's draw count. Console errors, page errors and unhandled rejections raised since the boot
 * fail the run; warnings are reported only.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-gfx-switch.ts --scenario eastham-square --label gfx-switch --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/gfx-switch.json`. Exit 0 when every step took (the active preset is the one asked for), acgl2 stayed built and
 * healthy, every step drew, and no error was raised; 4 when not; 3 when the page did not load or has no acgl2 contract. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, READ_JS } from './lib/acgl2-live-read.ts';

const STEPS = ['low', 'high', 'medium', 'classic', 'high'] as const;

interface StepReport { preset: string; active: string | null; built: boolean; healthOk: boolean; draws: number; ok: boolean }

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
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[gfx-switch] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && window.__ac && window.__ac.acgl2 && window.__ac.gfx)`);
      if (!has) { log('[gfx-switch] the page has no acgl2 contract or no gfx controller (a player build, or acgl2 did not install)'); return 3; }
      const steps: StepReport[] = [];
      for (const preset of STEPS) {
        await page.evaluate(`window.__ac.gfx.setPreset(${JSON.stringify(preset)}, { persist: false })`);
        await page.waitForTimeout(stepMs);
        const state = await page.evaluate(`(() => { const s = window.__ac.gfx.get(); const i = window.acDebug.acgl2Info(); return { active: s.active, built: !!(i && i.built), healthOk: !!(i && i.healthOk) }; })()`) as { active: string | null; built: boolean; healthOk: boolean };
        const reading = await page.evaluate(READ_JS) as { stats: { draws?: number } | null };
        const draws = reading.stats?.draws ?? 0;
        steps.push({ preset, active: state.active, built: state.built, healthOk: state.healthOk, draws, ok: state.active === preset && state.built && state.healthOk && draws > 0 });
        log(`[gfx-switch] ${preset}: active=${state.active} built=${state.built} healthOk=${state.healthOk} draws=${draws}`);
      }
      const msgs = await page.evaluate(`window.__acgl2ProbeMsgs || []`) as Array<{ type: string; text: string }>;
      const errors = msgs.filter((m) => m.type === 'error' || m.type === 'pageerror' || m.type === 'rejection');
      const warnings = msgs.filter((m) => m.type === 'warn');
      const ok = steps.every((s) => s.ok) && errors.length === 0;
      writeFileSync(join(dir, 'gfx-switch.json'), JSON.stringify({ scenario: scenarioName, steps, errors, warnings, ok }, null, 2));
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
