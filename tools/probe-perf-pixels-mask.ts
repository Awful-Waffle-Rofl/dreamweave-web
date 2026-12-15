/**
 * probe-perf-pixels-mask - live proof that the perf-pixels server-object mask (tools/lib/perf-pixels.ts) measures something on acgl2 (C1b-3f-5: a server object
 * is its ObjectRecord, no scene node). One session, one scenario; run it through the live wrapper (acgl2 needs the debug build):
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/probe-perf-pixels-mask.ts --scenario eastham-square
 *
 * Stages, each a frozen single-frame capture of the real canvas:
 *   A, A2, A3  unmasked captures (the repeat floor is the larger of the two repeat diffs)   M, M2  masked captures (the masked repeat must sit below that floor)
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
      // The control floor comes from repeat captures of one frozen frame: two unmasked diffs (three captures) and two masked captures. What the mask is FOR is to take the
      // objects' own motion out of that floor, so the masked repeat must sit below the unmasked one.
      const A = encodeCapture(await raw(false));
      const A2 = encodeCapture(await raw(false));
      const A3 = encodeCapture(await raw(false));
      const floorDiffs = [comparePngs(A.png, A2.png), comparePngs(A2.png, A3.png)];
      const floor = Math.max(...floorDiffs);
      const Mraw = await raw(true);
      const M = encodeCapture(Mraw);
      const M2 = encodeCapture(await raw(true));
      const maskedRepeat = comparePngs(M.png, M2.png);
      const maskedPx = Math.round((M.maskedPct / 100) * Mraw.w * Mraw.h);
      const sizes = Mraw.masks.map(([x0, y0, x1, y1]) => ({ w: x1 - x0, h: y1 - y0 }));
      const degenerate = Mraw.masks.filter((m) => !m.every(Number.isFinite) || !(m[2] > m[0]) || !(m[3] > m[1])).length;
      // The first few objects through the same projection the mask uses, so a rectangle that is wrong (world vs screen, NDC vs pixels) shows its inputs.
      const diag = await page.evaluate(`(() => {
        const ac = window.__ac, sm = ac.sceneManager, cam = sm.camera; cam.updateMatrixWorld();
        const V = cam.matrixWorldInverse.elements, P = cam.projectionMatrix.elements, gl = sm.renderer.getContext();
        const out = { w: gl.drawingBufferWidth, h: gl.drawingBufferHeight, P0: P[0], P5: P[5], rows: [] };
        let n = 0;
        for (const [, o] of ac.serverObjectManager.getAllObjects()) {
          const rc = o && o.record; if (!rc || rc.geometry !== true || !rc.drawn) continue;
          const x = rc.pos[0], y = rc.pos[1], z = rc.pos[2];
          const vx = V[0]*x + V[4]*y + V[8]*z + V[12], vy = V[1]*x + V[5]*y + V[9]*z + V[13], vz = V[2]*x + V[6]*y + V[10]*z + V[14];
          out.rows.push({ pos: [x, y, z].map((v) => Math.round(v * 10) / 10), view: [vx, vy, vz].map((v) => Math.round(v * 10) / 10), ndcX: Math.round((P[0]*vx / -vz) * 100) / 100 });
          if (++n >= 6) break;
        }
        return out;
      })()`);
      console.log(`mask geometry: ${Mraw.masks.length} rectangles on ${Mraw.w}x${Mraw.h}, ${degenerate} degenerate, ${maskedPx} masked px (${M.maskedPct.toFixed(4)} %); sizes (first 8): ${JSON.stringify(sizes.slice(0, 8))}; rects (first 4): ${JSON.stringify(Mraw.masks.slice(0, 4))}`);
      console.log(`projection inputs: ${JSON.stringify(diag)}`);
      await page.evaluate(hide.apply);
      let H: ReturnType<typeof encodeCapture>; let Hmasked: RawCapture;
      try {
        await page.waitForTimeout(500);
        H = encodeCapture(await raw(false));
        Hmasked = await raw(true);
      } finally { await page.evaluate(hide.revert); }
      const hideDiff = comparePngs(A.png, H.png);
      const checks: Array<[string, boolean, string]> = [
        ['the mask rectangles are finite and have area, and cover pixels', Mraw.masks.length > 0 && degenerate === 0 && maskedPx > 0, `${Mraw.masks.length} rectangles, ${degenerate} degenerate, ${maskedPx} masked px`],
        ['the masked repeat sits below the unmasked repeat (the mask takes the objects\' own motion out of the floor)', floor === 0 ? maskedRepeat === 0 : maskedRepeat < floor, `unmasked repeat floor ${floor.toFixed(4)} % (${floorDiffs.map((d) => d.toFixed(4)).join(', ')}), masked repeat ${maskedRepeat.toFixed(4)} %`],
        ['hiding the objects (record gate closed) changes more pixels than the repeat floor', hideDiff > floor, `hide diff ${hideDiff.toFixed(4)} % against floor ${floor.toFixed(4)} % (ratio ${floor > 0 ? (hideDiff / floor).toFixed(2) : 'inf'})`],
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
