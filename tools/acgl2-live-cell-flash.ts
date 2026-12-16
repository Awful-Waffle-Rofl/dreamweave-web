/**
 * acgl2-live-cell-flash: walk the player through a scenario's surroundings and record, FRAME BY FRAME, the cell frame acgl2 was handed (mode, landscape flag, drawn cells), the
 * player's cell and the camera and player positions. A frame whose cell mode differs from both neighbours is a flash: the one-frame outdoor <-> indoor-view switch the owner saw when
 * walking into a building (2026-12-14). Runs on the acgl2 build only (the record is acgl2's).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-cell-flash.ts --scenario door-hill-a9b4 --label flash --runs-dir runs-acgl2 --headings 40,60,80,100 --walk-ms 3500
 *
 * Output: `<runs-dir>/<label>/flash.json`: per walk the frame rows [frameNo, mode, landscape, drawn, playerCell, px, pz, camX, camY, camZ] and the flashes found. Exit 0, 3 the page did not arrive.
 * Never reads or logs `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { holdKey, teleport } from './lib/acgl2-live-drive.ts';
import { yawOfCompass } from './acgl2-milestone-shots.ts';

/** One frame's record: [frameNo, mode, landscape (0 | 1), drawn, playerCell, px, pz, camX, camY, camZ]. */
export type FlashRow = [number, number, number, number, number, number, number, number, number, number];

/** The recorder: one row per acgl2 cell frame (the record's own frame counter), appended from a requestAnimationFrame loop. */
export const RECORD_JS = `(() => {
  const w = window; if (w.__flashRec) w.__flashRec.stop = true;
  const rec = { rows: [], stop: false, last: -1 }; w.__flashRec = rec;
  const tick = () => {
    if (rec.stop) return;
    try {
      const a = w.__ac.acgl2 && w.__ac.acgl2.debugInstance && w.__ac.acgl2.debugInstance(), r = a && a.cellFrameRecord, s = w.acDebug.collisionState(), c = w.__ac.sceneManager.cameraRecord;
      if (r && r.frames !== rec.last) {
        rec.last = r.frames;
        rec.rows.push([r.frames, r.mode, r.landscape ? 1 : 0, r.drawn, s.cellId >>> 0, +s.x.toFixed(2), +s.z.toFixed(2), +c.pos[0].toFixed(2), +c.pos[1].toFixed(2), +c.pos[2].toFixed(2)]);
      }
    } catch (e) { rec.err = String(e); }
    w.requestAnimationFrame(tick);
  };
  w.requestAnimationFrame(tick);
  return true;
})()`;
export const TAKE_JS = `(() => { const r = window.__flashRec; const rows = r ? r.rows : []; if (r) { r.rows = []; } return { rows, err: r && r.err || null }; })()`;

/** A frame's draw shape: the cell mode and whether the landscape drew (mode 1 without landscape is the interior with no exterior). */
const shape = (r: FlashRow): number => r[1] * 2 + r[2];

/** The flashes in a row list: a run of at most `maxRun` frames whose draw shape differs from the frames on both sides, which agree with each other. */
export function findFlashes(rows: readonly FlashRow[], maxRun = 3): Array<{ at: number; frames: number; from: number; to: number }> {
  const out: Array<{ at: number; frames: number; from: number; to: number }> = [];
  for (let i = 1; i < rows.length; i++) {
    if (shape(rows[i]!) === shape(rows[i - 1]!)) continue;
    for (let run = 1; run <= maxRun && i + run < rows.length; run++) {
      if (shape(rows[i + run]!) === shape(rows[i - 1]!) && shape(rows[i + run - 1]!) === shape(rows[i]!)) { out.push({ at: rows[i]![0], frames: run, from: shape(rows[i - 1]!), to: shape(rows[i]!) }); i += run; break; }
    }
  }
  return out;
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'door-hill-a9b4'), label = flag('label', 'cell-flash');
  const runsDir = flag('runs-dir', 'runs-acgl2'), settleMs = Number(flag('settle-ms', '10000')), walkMs = Number(flag('walk-ms', '3500'));
  const headings = flag('headings', '40,60,80,100').split(',').map(Number).filter(Number.isFinite);
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[cell-flash] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(RECORD_JS);
      const walks: Array<{ heading: number; rows: FlashRow[]; flashes: ReturnType<typeof findFlashes> }> = [];
      for (const h of headings) {
        await teleport(page, scenario.teleport, 6000);
        await page.evaluate(`window.acDebug.setPlayerYaw(${yawOfCompass(h)})`);
        await page.waitForTimeout(1200);
        await page.evaluate(TAKE_JS);
        await holdKey(page, 'KeyW', walkMs);
        const got = await page.evaluate(TAKE_JS) as { rows: FlashRow[]; err: string | null };
        const flashes = findFlashes(got.rows);
        const modes = [...new Set(got.rows.map(shape))];
        walks.push({ heading: h, rows: got.rows, flashes });
        log(`[cell-flash] heading ${h}: ${got.rows.length} frames, modes ${JSON.stringify(modes)}, flashes ${JSON.stringify(flashes)}${got.err ? ` err=${got.err}` : ''}`);
      }
      writeFileSync(join(dir, 'flash.json'), JSON.stringify({ scenario: scenarioName, walks }) + '\n');
      return 0;
    } finally { await deps.closeOwnPages(); }
  });
}

if (process.argv[1] && /acgl2-live-cell-flash\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
