/**
 * acgl2-live-pose-probe: stand at a scenario pose in the real client and take full-page screenshots (the owner's view, UI included), one per EXPERIMENT. An experiment is a page
 * snippet run before the shot (a draw-state change on the live acgl2 instance); `base` runs nothing. Works on either build (a screenshot needs no renderer hook), so it also takes the
 * pre-acgl2 reference's picture of the same pose. Written for the depth bug of 2026-12-14 (doors, steps and crates drawn over the hill in front of them).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-pose-probe.ts --scenario door-hill-a9b4 --label depth-probe --runs-dir runs-acgl2 [--exp base,punchless] [--settle-ms 12000]
 *
 * Output: `<runs-dir>/<label>/<experiment>.png` and `probe.json` (the experiments run and the cell frame record each saw). Exit 0 every shot taken, 3 the page did not arrive.
 * Never reads or logs `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { teleport } from './lib/acgl2-live-drive.ts';
import { yawOfCompass } from './acgl2-milestone-shots.ts';

const INSTANCE = `(window.__ac.acgl2 && window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance())`;
/** Page snippets by experiment name. Each answers true when it applied. */
export const EXPERIMENTS: Readonly<Record<string, string>> = {
  base: 'true',
  // the portal punch tests depth like every other draw (LESS) instead of ALWAYS: the doorway no longer erases the terrain's depth where the terrain is nearer
  punchless: `(() => { const i = ${INSTANCE}; if (!i || !i.pipelines) return false; i.pipelines[3].depthFunc = 0x201; return true; })()`,
  // the pre-fix punch: the erase without its stencil test, so it erases the whole doorway polygon whether or not the terrain hides it (the single retail pass, the owner's depth bug)
  oldpunch: `(() => { const i = ${INSTANCE}; if (!i || !i.pipelines) return false; i.pipelines[3].stencil = undefined; return true; })()`,
  // the punch writes nothing (colour off already): the doorway never erases depth
  punchoff: `(() => { const i = ${INSTANCE}; if (!i || !i.pipelines) return false; i.pipelines[3].depthWrite = false; i.pipelines[3].depthFunc = 0x200; return true; })()`,
};

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'door-hill-a9b4'), label = flag('label', 'pose-probe');
  const runsDir = flag('runs-dir', 'runs-acgl2'), settleMs = Number(flag('settle-ms', '12000'));
  const also = flag('also', '').split(',').map((x) => x.trim()).filter(Boolean); // more scenarios shot from the same session (same camera distance and pitch as the first)
  const exps = flag('exp', 'base').split(',').map((s) => s.trim()).filter(Boolean);
  for (const e of exps) if (!(e in EXPERIMENTS)) { log(`[pose-probe] unknown experiment ${e} (${Object.keys(EXPERIMENTS).join(', ')})`); return 2; }
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const raw = session.rawPage as { screenshot(o: { type: 'png' }): Promise<Buffer> } | undefined;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[pose-probe] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const report: Array<{ exp: string; applied: unknown; cellFrame: unknown }> = [];
      for (const e of exps) {
        const applied = await page.evaluate(EXPERIMENTS[e]!);
        await page.waitForTimeout(2500);
        const cellFrame = await page.evaluate(`(() => { const a = window.__ac && window.__ac.acgl2 && window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance(); const r = a && a.cellFrameRecord; return r ? { mode: r.mode, landscape: r.landscape, drawn: r.drawn } : null; })()`);
        if (raw) writeFileSync(join(dir, `${e}.png`), await raw.screenshot({ type: 'png' }));
        else log('[pose-probe] no raw page: no screenshot');
        report.push({ exp: e, applied, cellFrame });
        log(`[pose-probe] ${e}: applied=${String(applied)} cellFrame=${JSON.stringify(cellFrame)}`);
      }
      for (const name of also) {
        const sc = deps.loadScenario(name);
        await teleport(page, sc.teleport, 6000);
        await page.evaluate(`window.acDebug.setPlayerYaw(${yawOfCompass(sc.heading)})`);
        await page.waitForTimeout(3500);
        const cellFrame = await page.evaluate(`(() => { const a = window.__ac && window.__ac.acgl2 && window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance(); const r = a && a.cellFrameRecord; const iv = ('indoorView' in window.__ac && window.__ac.indoorView !== undefined) ? window.__ac.indoorView : (window.__ac.sceneManager.indoorView || null); const s = window.acDebug.collisionState(); return { mode: r ? r.mode : -1, landscape: r ? r.landscape : null, indoor: !!iv, viewer: iv ? iv.viewerCell : 0, playerCell: s.cellId }; })()`);
        if (raw) writeFileSync(join(dir, `${name}.png`), await raw.screenshot({ type: 'png' }));
        report.push({ exp: name, applied: 'scenario', cellFrame });
        log(`[pose-probe] ${name}: ${JSON.stringify(cellFrame)}`);
      }
      writeFileSync(join(dir, 'probe.json'), JSON.stringify({ scenario: scenarioName, report }, null, 2) + '\n');
      return 0;
    } finally { await deps.closeOwnPages(); }
  });
}

if (process.argv[1] && /acgl2-live-pose-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
