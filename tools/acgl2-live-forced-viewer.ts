/**
 * acgl2-live-forced-viewer: hold the indoor view's viewer cell at an interior cell while the camera stands OUTSIDE it, and screenshot what each build draws.
 *
 * The state is the one the doorway flash showed for a frame (BUG.doorway-flash): the viewer cell is the doorway cell of a building (Eastham cottage 0xCE95, cell 0x105) and the camera
 * is out on the street. Without a hold it lasts one frame at the threshold; `acDebug.setViewerCellOverride` keeps it, so the frame can be looked at. Works on BOTH builds (the acgl2
 * build and the pre-acgl2 three reference with the same hook, a scratch commit), so one run gives the pair of images.
 *
 *   bash tools/acgl2-milestone.sh shots-cand -- --label forced --runs-dir runs-acgl2 [--cell 0xce950105] [--poses 5.2:1000,4.1:400,5.2:0]
 *   (ACGL2_MILESTONE_TOOL=tools/acgl2-live-forced-viewer.ts; shots-ref --parent <rev with the hook> serves the reference)
 *
 * Per pose (`zoom:walkMs`): a control shot with the hold OFF (the ordinary frame), then the hold ON (`--cell`), at the scenario pose after a walk of `walkMs` toward the door. A pose whose
 * walk takes the player inside is logged with its player cell (a hold there is not the outside-viewer state). Output `<runs-dir>/<label>/forced.json` (the state of every shot) and `shot-z<zoom>-w<walk>-<off|before|after>.jpg` (`before` = the cell clip switched off on the acgl2 build; the reference build has one `before` and one `after` that are the same frame). Exit 0, 3 the page did not arrive. Never reads or logs `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { holdKey, teleport } from './lib/acgl2-live-drive.ts';
import { yawOfCompass } from './acgl2-milestone-shots.ts';
import { cameraZoomToJs } from './lib/camera-pins.ts';
import { OPEN_DOOR_JS } from './acgl2-live-doorway-walk.ts';

/** The frame's state on either build: camera, player cell, the indoor flag, the viewer cell and (acgl2) the cell mode and whether the landscape draws. */
export const STATE_JS = `(() => {
  const w = window, ac = w.__ac, sm = ac.sceneManager;
  const c = sm.cameraRecord && sm.cameraRecord.pos ? sm.cameraRecord.pos : (sm.camera.updateMatrixWorld(), [sm.camera.matrixWorld.elements[12], sm.camera.matrixWorld.elements[13], sm.camera.matrixWorld.elements[14]]);
  const iv = ('indoorView' in ac && ac.indoorView !== undefined) ? ac.indoorView : (sm.indoorView || null);
  const inst = ac.acgl2 && ac.acgl2.debugInstance && ac.acgl2.debugInstance(), cf = inst && inst.cellFrameRecord;
  const s = w.acDebug.collisionState();
  // acgl2: the env-cell (land 0) and land particle records of the latest frame (opaque + alpha lists), to know whether a room behind the wall has emitters at all
  let env = -1, land = -1;
  const ps = inst && inst.particles;
  if (ps && ps.recLand) { env = 0; land = 0; for (const [idx, n] of [[ps.opaqueIdx, ps.opaqueN], [ps.alphaIdx, ps.alphaN]]) for (let i = 0; i < n; i++) { if (ps.recLand[idx[i]] === 0) env++; else land++; } }
  return { envParticles: env, landParticles: land, cam: [+c[0].toFixed(3), +c[1].toFixed(3), +c[2].toFixed(3)], playerCell: s.cellId >>> 0, indoor: iv ? 1 : 0, viewerCell: iv ? (iv.viewerCell >>> 0) : 0, mode: cf ? cf.mode : -1, landscape: cf ? (cf.landscape ? 1 : 0) : -1 };
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'owner-bug-cottage-doorway'), label = flag('label', 'forced-viewer');
  const runsDir = flag('runs-dir', 'runs-acgl2'), settleMs = Number(flag('settle-ms', '12000'));
  const cell = Number(flag('cell', '0xce950105')) >>> 0;
  const poses = flag('poses', '5.2:1000,4.1:400,5.2:0').split(',').map((x) => { const [z, w] = x.split(':'); return { zoom: Number(z), walkMs: Number(w) }; });
  const inYaw = yawOfCompass(Number(flag('in-heading', '315')));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const raw = session.rawPage as { screenshot(o: { type: 'jpeg'; quality: number }): Promise<Buffer> } | undefined;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[forced-viewer] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const hook = await page.evaluate('typeof window.acDebug.setViewerCellOverride');
      log(`[forced-viewer] setViewerCellOverride is ${String(hook)}`);
      if (hook !== 'function') return 4;
      const shots: Array<{ zoom: number; walkMs: number; hold: boolean; state: unknown }> = [];
      for (const { zoom, walkMs } of poses) {
        // the arrival's portal-space tunnel lingers after a teleport: wait it out, open the door, stand at the pose again, walk toward the door
        await teleport(page, scenario.teleport, 9000);
        await page.evaluate(`window.acDebug.setPlayerYaw(${inYaw})`);
        log(`[forced-viewer] open door: ${JSON.stringify(await page.evaluate(OPEN_DOOR_JS))}`);
        await page.waitForTimeout(3500);
        await page.evaluate(`window.acDebug.setPlayerYaw(${inYaw})`);
        await page.evaluate(cameraZoomToJs(zoom, undefined, { exact: true }));
        await page.waitForTimeout(800);
        if (walkMs > 0) await holdKey(page, 'KeyW', walkMs);
        // acgl2 only: the cell clip off is the build before the fix (`World.cellClipEnabled`), so one run gives before and after at the same pose
        const setClip = (on: boolean): Promise<unknown> => page.evaluate(`(() => { const i = window.__ac.acgl2 && window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance(); if (!i || !i.world) return 'n/a'; i.world.cellClipEnabled = ${on}; return ${on}; })()`);
        for (const variant of ['off', 'before', 'after'] as const) {
          const hold = variant !== 'off';
          if (variant === 'before') log(`[forced-viewer] cell clip ${JSON.stringify(await setClip(false))}`);
          if (variant === 'after') log(`[forced-viewer] cell clip ${JSON.stringify(await setClip(true))}`);
          await page.evaluate(`window.acDebug.setViewerCellOverride(${hold ? cell : 'null'})`);
          await page.waitForTimeout(700);
          const state = await page.evaluate(STATE_JS);
          if (raw) writeFileSync(join(dir, `shot-z${zoom}-w${walkMs}-${variant}.jpg`), await raw.screenshot({ type: 'jpeg', quality: 80 }));
          shots.push({ zoom, walkMs, hold, state });
          log(`[forced-viewer] zoom ${zoom} walk ${walkMs} ${variant} hold ${hold ? cell.toString(16) : 'off'}: ${JSON.stringify(state)}`);
        }
        await page.evaluate('window.acDebug.setViewerCellOverride(null)');
      }
      writeFileSync(join(dir, 'forced.json'), JSON.stringify({ scenario: scenarioName, cell, shots }) + '\n');
      return 0;
    } finally { await deps.closeOwnPages(); }
  });
}

if (process.argv[1] && /acgl2-live-forced-viewer\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
