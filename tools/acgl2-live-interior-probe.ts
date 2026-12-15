/**
 * acgl2-live-interior-probe: what acgl2 does with the local player and the cell it stands in, at an interior scenario (debug build). It boots a scenario (for example ms-drift-021e), settles,
 * reads the host's and acgl2's own state, captures the frame as a PNG and prints one verdict line:
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-interior-probe.ts --scenario ms-drift-021e --label drift-int --runs-dir runs-acgl2
 *
 * Read: the player record (cell id as int32, drawn, hidden, viewer fade, pose), why the object feed left the player out (`info().objects.declined` by reason), the cell counters, the collision
 * state (the cell the host thinks the player is in), the camera position, the sealed-interior flag, and how many distinct byte values the captured frame holds.
 * Verdict INTERIOR_PLAYER (`interiorVerdict`): the acgl2 host is on, the page state read cleanly, the PLAYER's own record was posed by the object feed (its `drawnFrame` stamp is set and still advances 300 ms later: a declined
 * record keeps -1), no object was declined for CellUnknown or CellNotHeld, acgl2 holds the player's cell, AND the frame holds a lit scene (at least 64 distinct byte values, 1000 colours, 10000 non-background pixels;
 * the flat frame this probe was written for held 3 byte values and 1 colour).
 * Output: `<runs-dir>/<label>/interior.json`, `interior.png`. Exit 0 verdict ok, 4 verdict failed, 3 the page did not load or has no acgl2. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS, READ_JS } from './lib/acgl2-live-read.ts';

/** Page task: the host's view of the interior the player stands in. Plain numbers and strings only. */
export const INTERIOR_STATE_JS = `(() => {
  const ac = window.__ac, d = window.acDebug, som = ac && ac.serverObjectManager;
  const hex = (n) => (typeof n === 'number' ? '0x' + (n >>> 0).toString(16) : null);
  const r = som && som.records ? som.records.self : null;
  const self = r ? { cellId: r.cellId, cellHex: hex(r.cellId), drawn: !!r.drawn, hidden: !!r.hidden, viewerFadeQ: r.viewerFadeQ, pos: [r.pos[0], r.pos[1], r.pos[2]], partCount: r.partCount, drawnFrame: r.drawnFrame } : null;
  let coll = null; try { const c = d.collisionState(); coll = { cell: hex(c.cellId), inDungeon: c.inDungeon === undefined ? null : !!c.inDungeon, cells: c.cells, frame: c.serverFrame ? { x: c.serverFrame.x, y: c.serverFrame.y, z: c.serverFrame.z } : null }; } catch (e) { coll = String(e); }
  const camRec = ac && ac.sceneManager ? ac.sceneManager.cameraRecord : null; // C14z: the camera is the record (there is no three camera)
  const cam = camRec && camRec.pos ? { x: camRec.pos[0], y: camRec.pos[1], z: camRec.pos[2] } : null;
  const sealed = !!(ac && ac.skybox && ac.skybox.isSealedInterior);
  // acgl2's own books for the cells: whether it holds the player's cell and its neighbours, and the last cell frame it was handed (mode 2 = dungeon).
  const inst = ac && ac.acgl2 && typeof ac.acgl2.debugInstance === 'function' ? ac.acgl2.debugInstance() : null;
  const held = {};
  if (inst && typeof inst.cellStabs === 'function') for (const id of [0x7021e, 0x7026e, 0x70279, 0x70178, 0x70216]) held[hex(id)] = inst.cellStabs(id) !== undefined;
  // The host's dungeon record: true/false = the cell is streamed (and the flood's answer), undefined = no dungeon stream or the cell is not in it.
  const dungeon = {};
  if (typeof d.dungeonCellDrawn === 'function') for (const id of [0x7021e, 0x7026e, 0x70279, 0x70178, 0x70216]) dungeon[hex(id)] = d.dungeonCellDrawn(id);
  // What DungeonRenderer.updateStream needs for each cell: the EnvCell, its Environment and CellStruct (a null = it never joins the stream), and whether the record holds it.
  const stream = { recordCells: ac && ac.dungeonRenderer ? ac.dungeonRenderer.record.cells.size : null, streamCellCount: ac && ac.dungeonRenderer ? ac.dungeonRenderer.streamCellCount : null, cells: {} };
  if (ac && ac.envCellRenderer && ac.dungeonRenderer) for (const id of [0x7021e, 0x7026e, 0x70279, 0x70178, 0x70216, 0x7017e, 0x7021d, 0x7021f]) {
    let cell = null, env = null, struct = null, err = null;
    try { cell = ac.envCellRenderer.loadEnvCell(id); env = cell ? ac.envCellRenderer.loadEnvironment(cell.environmentId) : null; struct = cell && env ? ac.envCellRenderer.getCellStruct(cell) : null; } catch (e) { err = String(e).slice(0, 160); }
    stream.cells[hex(id)] = { inRecord: ac.dungeonRenderer.record.cells.has(id), cell: !!cell, env: cell ? hex(cell.environmentId) + ':' + !!env : null, structIdx: cell ? cell.cellStructure : null, struct: !!struct, err };
  }
  // The stream's own books (private fields, read by name): the interior cells the landblock scan found, the ones it has an origin for, the deferred ones, and which ids the record holds.
  if (ac && ac.dungeonRenderer) {
    const dr = ac.dungeonRenderer;
    let found = null; try { found = dr.findInteriorCells(0x0007ffff); } catch (e) { found = String(e); }
    const ids = Array.isArray(found) ? found : [];
    stream.scan = { found: Array.isArray(found) ? found.length : found, hasTarget: ids.includes(0x7021e), cellInfos: dr.cellInfos ? dr.cellInfos.length : null, unscanned: dr.unscannedCellIds ? dr.unscannedCellIds.length : null, incomplete: dr.incompleteCells ? dr.incompleteCells.size : null,
      info021e: dr.cellInfoById && dr.cellInfoById.get(0x7021e) ? dr.cellInfoById.get(0x7021e) : null, offset: [dr.streamOffsetX, dr.streamOffsetY], maxFound: ids.length ? hex(Math.max(...ids)) : null };
    const rec = [...dr.record.cells.keys()].sort((a, b) => a - b);
    stream.recordIds = { first: rec.slice(0, 6).map(hex), last: rec.slice(-6).map(hex), n: rec.length };
  }
  const cellFrame = inst && inst.cellFrameRecord ? { ...inst.cellFrameRecord } : null;
  return { self, coll, cam, sealed, held, dungeon, stream, cellFrame };
})()`;

/** The numbers the verdict reads. */
export interface InteriorReading {
  enabled: boolean | null;
  declined: readonly number[];
  state: { self?: { cellId?: number; drawnFrame?: number } | null; held?: Record<string, boolean>; coll?: unknown; err?: unknown; stream?: { scan?: { err?: unknown } } } | null;
  /** The self record's `drawnFrame` re-read after a pause. */
  selfFrameLater: number | null;
  frame: { byteValues: number; colours: number; nonBackground: number } | null;
}
export const FLOOR_BYTE_VALUES = 64, FLOOR_COLOURS = 1000, FLOOR_NON_BACKGROUND = 10000;
/** Why the interior frame is not the player lit in its room (empty = pass). Each reason is one check, so a failing run says which. */
export function interiorVerdict(r: InteriorReading): string[] {
  const why: string[] = [];
  if (r.enabled !== true) why.push('acgl2 is not enabled');
  const st = r.state;
  if (st === null || typeof st !== 'object') { why.push('the page state was not read'); return why; }
  if (typeof st.coll === 'string' || st.err !== undefined || (st.stream?.scan !== undefined && typeof st.stream.scan.err === 'string')) why.push('the page state read reported an error');
  const self = st.self;
  if (!self) why.push('no player record');
  else {
    const f = self.drawnFrame;
    if (typeof f !== 'number' || f < 0) why.push('the player record was not posed by the object feed (drawnFrame unset)');
    else if (typeof r.selfFrameLater !== 'number' || r.selfFrameLater <= f) why.push('the player record is no longer posed (drawnFrame did not advance)');
    const cell = typeof self.cellId === 'number' ? self.cellId >>> 0 : 0;
    if ((cell & 0xffff) < 0x100) why.push('the player is not in an env cell');
    else if (st.held && st.held['0x' + cell.toString(16)] !== true) why.push('acgl2 does not hold the player\'s cell');
  }
  if ((r.declined[10] ?? 0) > 0) why.push('an object was declined for CellUnknown');
  if ((r.declined[11] ?? 0) > 0) why.push('an object was declined for CellNotHeld');
  const fr = r.frame;
  if (fr === null) why.push('no frame was captured');
  else {
    if (fr.byteValues < FLOOR_BYTE_VALUES) why.push(`the frame holds ${fr.byteValues} byte values (floor ${FLOOR_BYTE_VALUES})`);
    if (fr.colours < FLOOR_COLOURS) why.push(`the frame holds ${fr.colours} colours (floor ${FLOOR_COLOURS})`);
    if (fr.nonBackground < FLOOR_NON_BACKGROUND) why.push(`the frame has ${fr.nonBackground} non-background pixels (floor ${FLOOR_NON_BACKGROUND})`);
  }
  return why;
}

/** Distinct byte values (over R, G, B, A together) and distinct RGB triples of a PNG, to tell "one flat colour" from a frame with something in it. */
export function frameDistinct(png: Buffer): { w: number; h: number; byteValues: number; colours: number; nonBackground: number } {
  const p = PNG.sync.read(png);
  const vals = new Set<number>(), cols = new Set<number>();
  const counts = new Map<number, number>();
  for (let i = 0; i < p.data.length; i += 4) {
    const c = (p.data[i]! << 16) | (p.data[i + 1]! << 8) | p.data[i + 2]!;
    cols.add(c);
    counts.set(c, (counts.get(c) ?? 0) + 1);
    vals.add(p.data[i]!); vals.add(p.data[i + 1]!); vals.add(p.data[i + 2]!); vals.add(p.data[i + 3]!);
  }
  let top = 0; for (const n of counts.values()) if (n > top) top = n;
  return { w: p.width, h: p.height, byteValues: vals.size, colours: cols.size, nonBackground: p.width * p.height - top };
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'ms-drift-021e'), label = flag('label', 'acgl2-interior');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '12000'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[interior] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[interior] the page has no acgl2 contract'); return 3; }
      for (let i = 0; i < 40; i++) {
        const built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
        if (built) break;
        await page.waitForTimeout(1000);
      }
      await page.waitForTimeout(6000);
      const yaw = flag('yaw', '');
      if (yaw !== '') { await page.evaluate(`window.acDebug.setPlayerYaw(${Number(yaw)})`); await page.waitForTimeout(2500); }
      const cap = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
      const reading = await page.evaluate(READ_JS) as { enabled: boolean | null; info: { objects?: { drawn?: number; declined?: number[] } } | null; stats: { draws?: number } | null };
      const state = await page.evaluate(INTERIOR_STATE_JS);
      const msgs = await page.evaluate(`window.__acgl2ProbeMsgs || []`);
      await page.waitForTimeout(300);
      const selfFrameLater = await page.evaluate(`(() => { const r = window.__ac && window.__ac.serverObjectManager && window.__ac.serverObjectManager.records ? window.__ac.serverObjectManager.records.self : null; return r && typeof r.drawnFrame === 'number' ? r.drawnFrame : null; })()`) as number | null;
      let frame = null as ReturnType<typeof frameDistinct> | null;
      if (typeof cap.url === 'string' && cap.url.startsWith('data:image/png;base64,')) {
        const buf = Buffer.from(cap.url.slice(22), 'base64');
        writeFileSync(join(dir, 'interior.png'), buf);
        frame = frameDistinct(buf);
      }
      const drawn = reading.info?.objects?.drawn ?? 0;
      const declined = reading.info?.objects?.declined ?? [];
      const why = interiorVerdict({ enabled: reading.enabled, declined, state: state as InteriorReading['state'], selfFrameLater, frame });
      const ok = why.length === 0;
      writeFileSync(join(dir, 'interior.json'), JSON.stringify({ scenario: scenarioName, ok, why, selfFrameLater, frame, state, info: reading.info, stats: reading.stats, msgs }, null, 2) + '\n');
      log(`[interior] drawn=${drawn} declined=${JSON.stringify(declined)} draws=${reading.stats?.draws ?? 0} frame=${JSON.stringify(frame)}`);
      log(`[interior] state=${JSON.stringify(state)}`);
      for (const w of why) log(`[interior] FAIL: ${w}`);
      console.log(`INTERIOR_PLAYER ${ok ? 'PASS' : 'FAIL'} scenario=${scenarioName} drawn=${drawn} distinctBytes=${frame?.byteValues ?? 'n/a'} nonBackground=${frame?.nonBackground ?? 'n/a'}`);
      return ok ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-interior-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[interior] ${(e as Error).stack ?? String(e)}`); return 1; }).then((code) => { process.exit(code); });
}
