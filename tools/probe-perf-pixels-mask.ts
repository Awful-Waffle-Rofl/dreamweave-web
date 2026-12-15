/**
 * probe-perf-pixels-mask - live proof that the perf-pixels server-object mask (tools/lib/perf-pixels.ts) measures something on acgl2 (C1b-3f-5: a server object
 * is its ObjectRecord, no scene node). One session, one scenario; run it through the live wrapper (acgl2 needs the debug build):
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/probe-perf-pixels-mask.ts --scenario eastham-square
 *
 * Stages, each a frozen single-frame capture of the real canvas:
 *   A   unmasked capture, objects drawn            A2  the same again (the control: identical frames, 0 differing pixels)
 *   M   masked capture, objects drawn              the mask must hold rectangles over the objects (masks > 0, masked % > 0)
 *   H   unmasked capture with objects.hidden applied (the record gate closed): it must differ from A (the objects were drawn pixels), and a masked
 *       capture taken then holds NO rectangle (the mask follows the draw gate, as the old root `visible` did)
 * Exit: 0 every stage held, 4 one did not (the line says which), 3 the page or the scenario was not usable, 2 usage.
 */
import { gotoFailureText } from './lib/perf-scenario.ts';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { ablationByName } from './lib/ablations.ts';
import { capturePixelsTask, comparePngs, encodeCapture, type RawCapture } from './lib/perf-pixels.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

async function main(): Promise<number> {
  const scenarioName = arg('scenario', 'eastham-square');
  const log = (s: string): void => { console.error(s); };
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const scenario = deps.loadScenario(scenarioName);
  const hide = ablationByName('objects.hidden');
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[pixels-mask] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const built = await prebuildAcgl2(page, log);
      if (built !== 'built') { log('[pixels-mask] acgl2 not built'); return 3; }
      await page.waitForTimeout(3000);
      const raw = async (mask: boolean): Promise<RawCapture> => await page.evaluate(capturePixelsTask(mask)) as RawCapture;
      const A = encodeCapture(await raw(false));
      const A2 = encodeCapture(await raw(false));
      const Mraw = await raw(true);
      const M = encodeCapture(Mraw);
      const controlDiff = comparePngs(A.png, A2.png);
      await page.evaluate(hide.apply);
      let H: ReturnType<typeof encodeCapture>; let Hmasked: RawCapture;
      try {
        await page.waitForTimeout(500);
        H = encodeCapture(await raw(false));
        Hmasked = await raw(true);
      } finally { await page.evaluate(hide.revert); }
      const hideDiff = comparePngs(A.png, H.png);
      const checks: Array<[string, boolean, string]> = [
        ['control: two unmasked captures of the same frame are identical', controlDiff === 0, `${controlDiff} differing px`],
        ['the mask holds rectangles over the drawn objects', Mraw.masks.length > 0 && M.maskedPct > 0, `${Mraw.masks.length} rectangles, ${M.maskedPct.toFixed(2)} % of the frame masked`],
        ['hiding the objects (record gate closed) changes the pixels', hideDiff > 0, `${hideDiff} differing px between A and H`],
        ['with the gate closed the mask holds no rectangle (it follows the draw gate)', Hmasked.masks.length === 0, `${Hmasked.masks.length} rectangles`],
      ];
      let bad = 0;
      for (const [name, ok, detail] of checks) { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`); if (!ok) bad++; }
      console.log(`PIXELS_MASK_VERDICT ${bad === 0 ? 'held' : 'FAILED'}`);
      return bad === 0 ? 0 : 4;
    } finally {
      try { await session?.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[pixels-mask] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});
