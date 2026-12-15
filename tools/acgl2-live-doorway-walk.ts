/**
 * acgl2-live-doorway-walk: walk the player through a building doorway and back out in the real client, and record per frame what decides the indoor view: the camera position,
 * the player's cell, whether the indoor view is on, and the viewer cell it draws from. Works on BOTH builds (the acgl2 build and the pre-acgl2 three reference), so the same walk gives
 * the pair of rows to compare. Written for the owner's doorway flash of 2026-12-14 (walking into a building showed one or two frames of the full interior with no exterior).
 *
 *   bash tools/acgl2-milestone.sh shots-cand -- ...    (ACGL2_MILESTONE_TOOL=tools/acgl2-live-doorway-walk.ts; shots-ref serves the three reference)
 *   --scenario owner-bug-cottage-doorway --label walk --runs-dir runs-acgl2 [--reps 2] [--cycles 0] [--step-ms 900] [--pulses 14] [--walk-in-ms 1800]
 *   [--lag <m>] [--zoom <m>]   --lag: acDebug.setStepLagOverride (the drawn player a fixed m behind its body, the controlled stand-in for the step
 *   smoother's lag that put the camera's pivot outside a doorway the body had entered: BUG.doorway-flash; the reference build has no such hook and
 *   logs it skipped); --zoom: the camera boom the walk asks for (camera-pins cameraZoomToJs; a door or wall still clips it).
 *
 * Phase A walks continuously (key held) for `reps` round trips and records a row per animation frame; phase B walks in pulses of one short key press and takes a screenshot after each
 * (a static look at every step of the doorway). Output `<runs-dir>/<label>/walk.json` (rows, flashes, transitions, shot list) and `shot-<n>.jpg`. Exit 0, 3 the page did not arrive.
 * Row: [t ms, camX, camY, camZ, playerCell, playerX, playerZ, indoor (0 | 1), viewerCell, acgl2 cell mode (-1 on the reference), acgl2 landscape (0 | 1 | -1)]. Camera axes are the
 * build's own (three world). Never reads or logs `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { holdKey, teleport } from './lib/acgl2-live-drive.ts';
import { yawOfCompass } from './acgl2-milestone-shots.ts';
import { cameraZoomToJs } from './lib/camera-pins.ts';

export type WalkRow = [number, number, number, number, number, number, number, number, number, number, number];

/**
 * The recorder, one row per animation frame. The reference has no cell frame record (mode -1); its indoor view is `sceneManager.indoorView` (non-null while the viewer's cell draws).
 * Every frame the world canvas is snapshotted (createImageBitmap, a GPU copy; the tick runs after the game's own animation-frame callback, so the drawing buffer holds the frame just
 * rendered) into a ring of the last 3; when the indoor flag or the viewer cell changes between two frames, the ring and the next 3 frames are kept (at most 6 changes), and TAKE_JS
 * hands them back as JPEG data URLs tagged with their row index.
 */
export const RECORD_JS = `(() => {
  const w = window; if (w.__walkRec) w.__walkRec.stop = true;
  const rec = { rows: [], taken: 0, stop: false, err: null, ring: [], keep: [], post: 0, changes: 0, prev: '' }; w.__walkRec = rec;
  const ac = w.__ac, sm = ac.sceneManager;
  const canvas = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];
  const camPos = () => {
    if (sm.cameraRecord && sm.cameraRecord.pos) { const p = sm.cameraRecord.pos; return [p[0], p[1], p[2]]; }
    sm.camera.updateMatrixWorld(); const e = sm.camera.matrixWorld.elements; return [e[12], e[13], e[14]];
  };
  const indoor = () => ('indoorView' in ac && ac.indoorView !== undefined) ? ac.indoorView : (sm.indoorView || null);
  const tick = () => {
    if (rec.stop) return;
    try {
      const c = camPos(), s = w.acDebug.collisionState(), iv = indoor();
      const inst = ac.acgl2 && ac.acgl2.debugInstance && ac.acgl2.debugInstance(), cf = inst && inst.cellFrameRecord;
      const row = rec.rows.length;
      rec.rows.push([+performance.now().toFixed(1), +c[0].toFixed(3), +c[1].toFixed(3), +c[2].toFixed(3), s.cellId >>> 0, +s.x.toFixed(3), +s.z.toFixed(3),
        iv ? 1 : 0, iv ? (iv.viewerCell >>> 0) : 0, cf ? cf.mode : -1, cf ? (cf.landscape ? 1 : 0) : -1]);
      const key = (iv ? 1 : 0) + ':' + (iv ? iv.viewerCell : 0);
      if (canvas) {
        const cap = { row, p: createImageBitmap(canvas) };
        if (rec.prev !== '' && key !== rec.prev && rec.changes < 6) { rec.changes++; for (const r of rec.ring) rec.keep.push(r); rec.ring = []; rec.post = 3; }
        if (rec.post > 0) { rec.keep.push(cap); rec.post--; } else { rec.ring.push(cap); if (rec.ring.length > 3) { const old = rec.ring.shift(); old.p.then((b) => b.close()).catch(() => {}); } }
      }
      rec.prev = key;
    } catch (e) { rec.err = String(e); }
    w.requestAnimationFrame(tick);
  };
  w.requestAnimationFrame(tick);
  return true;
})()`;
export const TAKE_JS = `(() => { const r = window.__walkRec; if (!r) return { rows: [], start: 0, err: null }; const start = r.taken, rows = r.rows.slice(start); r.taken = r.rows.length; return { rows, start, err: r.err || null }; })()`;
/** Convert the kept frames to JPEG data URLs (async: the bitmaps resolve first) and clear them. */
export const TAKE_CAPS_JS = `(async () => {
  const r = window.__walkRec; if (!r) return [];
  const keep = r.keep; r.keep = []; r.changes = 0; r.post = 0;
  const out = [];
  for (const k of keep) {
    try {
      const bmp = await k.p, c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
      c.getContext('2d').drawImage(bmp, 0, 0); bmp.close();
      out.push({ row: k.row, url: c.toDataURL('image/jpeg', 0.7) });
    } catch (e) { out.push({ row: k.row, err: String(e) }); }
  }
  return out;
})()`;

/** Use the nearest door within 12 m (`acDebug.getObjects` and `acDebug.useObject`, on both builds): a closed door stops the walk at the threshold. Answers what it saw, for the log. */
export const OPEN_DOOR_JS = `(() => {
  const d = window.acDebug;
  if (!d || !d.getObjects || !d.useObject) return { err: 'no acDebug.getObjects / useObject' };
  const cs = d.collisionState();
  const near = d.getObjects().filter((o) => o.pos).map((o) => ({ guid: o.guid, name: o.name, dist: +Math.hypot(o.pos.x - cs.x, o.pos.z - cs.z).toFixed(1) })).filter((o) => o.dist <= 12).sort((x, y) => x.dist - y.dist);
  const doors = near.filter((o) => /door/i.test(o.name || ''));
  if (doors.length === 0) return { err: 'no door within 12 m', near: near.slice(0, 8) };
  d.useObject(doors[0].guid);
  return { used: doors[0], doors: doors.length };
})()`;

/** The indoor-view state a row is in: the flag and the viewer cell (a change of either is a switch of the frame's drawing root). */
const stateOf = (r: WalkRow): string => `${r[7]}:${r[8]}:${r[9]}:${r[10]}`;

/** Runs of at most `maxRun` rows whose state differs from the rows on both sides, which agree with each other (the one-frame flash). */
export function findFlashes(rows: readonly WalkRow[], maxRun = 3): Array<{ at: number; frames: number; from: string; to: string; cam: number[]; player: number[] }> {
  const out: Array<{ at: number; frames: number; from: string; to: string; cam: number[]; player: number[] }> = [];
  for (let i = 1; i < rows.length; i++) {
    if (stateOf(rows[i]!) === stateOf(rows[i - 1]!)) continue;
    for (let run = 1; run <= maxRun && i + run < rows.length; run++) {
      if (stateOf(rows[i + run]!) === stateOf(rows[i - 1]!) && stateOf(rows[i + run - 1]!) === stateOf(rows[i]!)) {
        const r = rows[i]!;
        out.push({ at: i, frames: run, from: stateOf(rows[i - 1]!), to: stateOf(r), cam: [r[1], r[2], r[3]], player: [r[4], r[5], r[6]] });
        i += run; break;
      }
    }
  }
  return out;
}

/** Every change of state, in order (a flash is two of them close together; a real entry is one). */
export function transitions(rows: readonly WalkRow[]): Array<{ at: number; from: string; to: string; cam: number[]; playerCell: number }> {
  const out: Array<{ at: number; from: string; to: string; cam: number[]; playerCell: number }> = [];
  for (let i = 1; i < rows.length; i++) if (stateOf(rows[i]!) !== stateOf(rows[i - 1]!)) out.push({ at: i, from: stateOf(rows[i - 1]!), to: stateOf(rows[i]!), cam: [rows[i]![1], rows[i]![2], rows[i]![3]], playerCell: rows[i]![4] });
  return out;
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'owner-bug-cottage-doorway'), label = flag('label', 'doorway-walk');
  const runsDir = flag('runs-dir', 'runs-acgl2'), settleMs = Number(flag('settle-ms', '12000'));
  const reps = Number(flag('reps', '3')), cycles = Number(flag('cycles', '0')), stepMs = Number(flag('step-ms', '900')), pulses = Number(flag('pulses', '0')), inMs = Number(flag('walk-in-ms', '2200')), outMs = Number(flag('walk-out-ms', '2500'));
  const inYaw = yawOfCompass(Number(flag('in-heading', '315'))), outYaw = yawOfCompass(Number(flag('out-heading', '135')));
  const lag = argv.includes('--lag') ? Number(flag('lag', 'NaN')) : null, zoom = argv.includes('--zoom') ? Number(flag('zoom', 'NaN')) : null;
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
      if (!went.arrived) { log(`[doorway-walk] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      if (lag !== null) log(`[doorway-walk] step lag override ${JSON.stringify(await page.evaluate(`window.acDebug.setStepLagOverride ? window.acDebug.setStepLagOverride(${lag}) : 'skipped (no hook)'`))}`);
      await page.evaluate(RECORD_JS);
      let lastStart = 0;
      const take = async (): Promise<WalkRow[]> => { const g = await page.evaluate(TAKE_JS) as { rows: WalkRow[]; start: number; err: string | null }; if (g.err) log(`[doorway-walk] recorder error ${g.err}`); lastStart = g.start; return g.rows; };
      // a closed door blocks the walk: use it, let it swing, then stand at the scenario pose again (the door stays open for a while)
      const openAndReturn = async (): Promise<void> => {
        // the arrival's portal-space tunnel lingers for a few seconds after a teleport and would be what the entry frames show: wait it out, THEN use the door (the player walks to it and opens
        // it) and let it swing; the walk in starts from the doorstep with the camera still trailing outside
        await page.evaluate(`window.acDebug.setPlayerYaw(${inYaw})`);
        await page.waitForTimeout(9000);
        const o = await page.evaluate(OPEN_DOOR_JS);
        log(`[doorway-walk] open door: ${JSON.stringify(o)}`);
        await page.waitForTimeout(3500);
        await page.evaluate(`window.acDebug.setPlayerYaw(${inYaw})`);
        await page.waitForTimeout(800);
      };
      // phase A: walk in through the open door, turn round and walk back out (the door swings shut after a few seconds, so a blocked exit uses it again and retries); every change of the
      // indoor flag or the viewer cell keeps the frames around it (cap-<rep>-<absolute row>.jpg; absolute row = rowsStart + index into rows)
      const walks: Array<{ rep: number; rows: WalkRow[]; rowsStart: number; flashes: ReturnType<typeof findFlashes>; transitions: ReturnType<typeof transitions>; caps: Array<{ row: number; file: string }> }> = [];
      for (let rep = 0; rep < reps; rep++) {
        // the arrival's portal-space tunnel lingers for seconds after a teleport and would be what the entry frames show: wait it out before recording anything
        await teleport(page, scenario.teleport, 9000);
        await page.evaluate(`window.acDebug.setPlayerYaw(${inYaw})`);
        if (zoom !== null) log(`[doorway-walk] rep ${rep}: zoom ${JSON.stringify(await page.evaluate(cameraZoomToJs(zoom, undefined, { exact: true })))}`);
        await page.waitForTimeout(800);
        await take();
        await page.evaluate(TAKE_CAPS_JS);
        await holdKey(page, 'KeyW', 1000); // approach: if the door is shut the player is stopped at it (a door a previous rep left open lets the player straight in)
        const c0 = await page.evaluate('window.acDebug.collisionState().cellId >>> 0') as number;
        if ((c0 & 0xffff) < 0x100) {
          log(`[doorway-walk] rep ${rep}: stopped outside (cell ${c0.toString(16)}): using the door`);
          log(`[doorway-walk] open door: ${JSON.stringify(await page.evaluate(OPEN_DOOR_JS))}`);
          await page.waitForTimeout(3000);
          await page.evaluate(`window.acDebug.setPlayerYaw(${inYaw})`);
        }
        await holdKey(page, 'KeyW', inMs);
        for (let c = 0; c < cycles; c++) {
          await page.evaluate(`window.acDebug.setPlayerYaw(${outYaw})`);
          await holdKey(page, 'KeyW', stepMs);
          await page.evaluate(`window.acDebug.setPlayerYaw(${inYaw})`);
          await holdKey(page, 'KeyW', stepMs);
        }
        await page.evaluate(`window.acDebug.setPlayerYaw(${outYaw})`);
        for (let tryN = 0; tryN < 4; tryN++) {
          await holdKey(page, 'KeyW', outMs);
          const cell = await page.evaluate('window.acDebug.collisionState().cellId >>> 0') as number;
          if ((cell & 0xffff) < 0x100) break;
          log(`[doorway-walk] rep ${rep}: still inside (cell ${cell.toString(16)}) after exit try ${tryN}: using the door again`);
          await page.evaluate(OPEN_DOOR_JS);
          await page.waitForTimeout(1800);
        }
        const rows = await take();
        const rowsStart = lastStart;
        const caps = (await page.evaluate(TAKE_CAPS_JS)) as Array<{ row: number; url?: string; err?: string }>;
        const saved: Array<{ row: number; file: string }> = [];
        for (const k of caps) {
          if (!k.url) { log(`[doorway-walk] capture of row ${k.row} failed: ${k.err}`); continue; }
          const file = `cap-${rep}-${String(k.row).padStart(4, '0')}.jpg`;
          writeFileSync(join(dir, file), Buffer.from(k.url.slice(k.url.indexOf(',') + 1), 'base64'));
          saved.push({ row: k.row, file });
        }
        const w = { rep, rows, rowsStart, flashes: findFlashes(rows), transitions: transitions(rows), caps: saved };
        walks.push(w);
        log(`[doorway-walk] rep ${rep}: ${rows.length} frames, ${w.transitions.length} state changes, flashes ${JSON.stringify(w.flashes)}, captures ${saved.map((x) => x.row).join(',')}`);
        log(`[doorway-walk] rep ${rep} transitions ${JSON.stringify(w.transitions)}`);
      }
      const shots: Array<{ n: number; phase: string; row: WalkRow | null }> = [];
      if (pulses > 0) {
        // phase B: pulses with a screenshot after each

        await teleport(page, scenario.teleport, 6000);
        await openAndReturn();
        await take();
        let n = 0;
        const shot = async (phase: string): Promise<void> => {
          await page.waitForTimeout(350);
          const rows = await take();
          const last = rows.length > 0 ? rows[rows.length - 1]! : null;
          if (raw) writeFileSync(join(dir, `shot-${String(n).padStart(2, '0')}.jpg`), await raw.screenshot({ type: 'jpeg', quality: 70 }));
          shots.push({ n, phase, row: last });
          log(`[doorway-walk] shot ${n} ${phase}: ${last ? `indoor=${last[7]} viewer=${last[8].toString(16)} playerCell=${last[4].toString(16)} mode=${last[9]} landscape=${last[10]} cam=${last[1]},${last[2]},${last[3]}` : 'no row'}`);
          n++;
        };
        await shot('start');
        for (let i = 0; i < pulses; i++) { await holdKey(page, 'KeyW', 250); await shot(`in-${i}`); }
        await page.evaluate(`window.acDebug.setPlayerYaw(${outYaw})`);
        for (let i = 0; i < pulses; i++) { await holdKey(page, 'KeyW', 250); await shot(`out-${i}`); }

      }
      writeFileSync(join(dir, 'walk.json'), JSON.stringify({ scenario: scenarioName, walks, shots }) + '\n');
      return 0;
    } finally { await deps.closeOwnPages(); }
  });
}

if (process.argv[1] && /acgl2-live-doorway-walk\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
