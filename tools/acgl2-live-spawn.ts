/**
 * acgl2-live-spawn: the live "an object that arrives AFTER login is drawn" check (debug build). It boots a scenario, snapshots the server objects already present, then sends
 * `@create <wcid>` for each wcid (a creature appears next to the player the way a generator spawn does: a CreateObject while the player stands in the landblock) and polls the
 * host's object records every 500 ms for `--watch-ms`. For every NEW guid it prints the timeline of (record, geometry, host drawn flag, feed verdict, drawn stamp) and, at the end, whether
 * the feed drew it. A screenshot is taken before the spawn and after it (spawn-before.png, spawn-after.png).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-spawn.ts --scenario eastham-square --wcids 27280 --label ownspawn --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/spawn.json`. Exit 0 when every new object that has a record and geometry was drawn by the feed within the watch, 4 when one was not, 3 when the page has
 * no acgl2 contract or nothing spawned. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';

const WHY = ['drawn', 'knob-kind', 'recolour', 'part-state', 'bare-translucent', 'not-live', 'backoff', 'dress-cap', 'create-refused', 'copies-incomplete', 'cell-unknown', 'cell-not-held', 'not-filed', 'faulted'];

/** Page task: turn the feed's decline trace on (a probe read). */
const TRACE_ON_JS = `(() => { const h = window.__ac && window.__ac.acgl2, f = h && typeof h.objectFeed === 'function' ? h.objectFeed() : null; if (f && f.traceWhy) f.traceWhy(true); return !!f; })()`;

/** Page task: one row per server object (guid, state of its record and of the feed's last verdict), plus the feed's frame and the player's position. */
const SNAP_JS = `(() => {
  const ac = window.__ac, som = ac.serverObjectManager, h = ac.acgl2, feed = h && typeof h.objectFeed === 'function' ? h.objectFeed() : null;
  const WHY = ${JSON.stringify(WHY)};
  const frame = feed ? feed.frame : -1;
  const rows = [];
  for (const [guid, o] of som.getAllObjects()) {
    const rc = o.record || null;
    const w = feed && feed.whyOf ? feed.whyOf(guid) : -1;
    rows.push({
      guid, name: String(o.name || ''), wcid: typeof o.weenieClassId === 'number' ? o.weenieClassId : null, setupId: typeof o.setupId === 'number' ? o.setupId : null,
      creature: ((o.itemType || 0) & 16) !== 0, hasRecord: !!rc, geometry: !!(rc && rc.geometry), drawnFlag: !!(rc && rc.drawn), parts: rc ? rc.partCount : -1,
      stamp: rc && typeof rc.drawnFrame === 'number' ? rc.drawnFrame : -1, why: w >= 0 ? WHY[w] : null,
      cell: rc ? (rc.cellId >>> 0).toString(16) : null, objCell: typeof o.objCellId === 'number' ? (o.objCellId >>> 0).toString(16) : null,
      pos: rc ? [Math.round(rc.pos[0] * 10) / 10, Math.round(rc.pos[1] * 10) / 10, Math.round(rc.pos[2] * 10) / 10] : null,
      ps: typeof o.physicsState === 'number' ? o.physicsState : 0, culled: o._culledByCell === true, lost: o.lostCell === true, out: o.outOfWorld === true, wielder: o.wielderId || 0,
    });
  }
  const self = som.records && som.records.self ? som.records.self : null;
  const info = h && h.info ? h.info() : null;
  return { frame, rows, self: self ? [Math.round(self.pos[0] * 10) / 10, Math.round(self.pos[1] * 10) / 10, Math.round(self.pos[2] * 10) / 10] : null, objects: info ? info.objects : null, models: info && info.models ? { meshes: info.models.meshes, objects: info.models.objects } : null };
})()`;

interface Row { guid: number; name: string; wcid: number | null; setupId: number | null; creature: boolean; hasRecord: boolean; geometry: boolean; drawnFlag: boolean; parts: number; stamp: number; why: string | null; cell: string | null; objCell: string | null; pos: number[] | null; ps: number; culled: boolean; lost: boolean; out: boolean; wielder: number }
interface Snap { frame: number; rows: Row[]; self: number[] | null; objects: unknown; models: unknown }

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'acgl2-spawn');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000')), watchMs = Number(flag('watch-ms', '20000'));
  const wcids = flag('wcids', '27280').split(',').map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const shot = async (name: string): Promise<boolean> => {
      const cap = await page.evaluate(CAPTURE_LIT_JS(20)) as { url: string | null; lit: number };
      const ok = typeof cap.url === 'string' && cap.url.startsWith('data:image/png;base64,');
      if (ok) writeFileSync(join(dir, `${name}.png`), Buffer.from((cap.url as string).slice(22), 'base64'));
      return ok;
    };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[spawn] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const traced = await page.evaluate(TRACE_ON_JS) as boolean;
      if (!traced) { log('[spawn] the page has no acgl2 object feed (a player build, or acgl2 did not install)'); return 3; }
      await page.waitForTimeout(8000);
      const before = await page.evaluate(SNAP_JS) as Snap;
      const known = new Set(before.rows.map((r) => r.guid));
      const presentDrawn = before.rows.filter((r) => r.creature && r.hasRecord && r.stamp >= 0 && r.stamp === before.frame).length;
      log(`[spawn] present on arrival: ${before.rows.length} objects, ${before.rows.filter((r) => r.creature).length} creatures, ${presentDrawn} creatures drawn this frame; feed ${JSON.stringify(before.objects)}`);
      const shotBefore = await shot('spawn-before');
      const t0 = Date.now();
      for (const w of wcids) { await page.evaluate(`window.acDebug.sendChat(${JSON.stringify(`@create ${w}`)})`); await page.waitForTimeout(1500); }
      const timeline: Array<{ ms: number; frame: number; rows: Row[] }> = [];
      const last = new Map<number, string>();
      let after: Snap = before;
      while (Date.now() - t0 < watchMs) {
        after = await page.evaluate(SNAP_JS) as Snap;
        const fresh = after.rows.filter((r) => !known.has(r.guid));
        const changed = fresh.filter((r) => { const k = `${r.hasRecord}|${r.geometry}|${r.drawnFlag}|${r.why}|${r.stamp === after.frame}|${r.cell}`; const was = last.get(r.guid); last.set(r.guid, k); return was !== k; });
        if (changed.length > 0) { timeline.push({ ms: Date.now() - t0, frame: after.frame, rows: changed }); for (const r of changed) log(`[spawn] +${Date.now() - t0} ms guid=${r.guid.toString(16)} "${r.name}" record=${r.hasRecord} geometry=${r.geometry} parts=${r.parts} hostDrawn=${r.drawnFlag} feedWhy=${r.why} drawnNow=${r.stamp === after.frame} cell=${r.cell} pos=${JSON.stringify(r.pos)} ps=0x${r.ps.toString(16)} culled=${r.culled} lost=${r.lost} out=${r.out}`); }
        await page.waitForTimeout(500);
      }
      const shotAfter = await shot('spawn-after');
      const fresh = after.rows.filter((r) => !known.has(r.guid));
      const verdicts = fresh.map((r) => ({ guid: r.guid, name: r.name, creature: r.creature, hasRecord: r.hasRecord, geometry: r.geometry, drawnNow: r.stamp >= 0 && r.stamp === after.frame, why: r.why, dist: r.pos && after.self ? Math.round(Math.hypot(r.pos[0]! - after.self[0]!, r.pos[2]! - after.self[2]!) * 10) / 10 : null }));
      const msgs = await page.evaluate(`(window.__acgl2ProbeMsgs || []).slice(0, 20)`).catch(() => []);
      for (const v of verdicts) log(`[spawn] FINAL guid=${v.guid.toString(16)} "${v.name}" record=${v.hasRecord} geometry=${v.geometry} drawnNow=${v.drawnNow} why=${v.why} dist=${v.dist}`);
      const creatures = verdicts.filter((v) => v.creature && v.hasRecord);
      const ok = creatures.length > 0 && creatures.every((v) => v.drawnNow);
      writeFileSync(join(dir, 'spawn.json'), JSON.stringify({ scenario: scenarioName, wcids, presentCreatures: before.rows.filter((r) => r.creature).length, presentDrawn, verdicts, timeline, feedAfter: after.objects, models: after.models, screenshots: shotBefore && shotAfter, errors: msgs }, null, 1) + '\n');
      console.log(`SPAWN_${ok ? 'OK' : creatures.length === 0 ? 'NOTHING_SPAWNED' : 'NOT_DRAWN'} new=${verdicts.length} creatures=${creatures.length} drawn=${creatures.filter((v) => v.drawnNow).length} screenshots=${shotBefore && shotAfter}`);
      return ok ? 0 : creatures.length === 0 ? 3 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && process.argv[1].endsWith('acgl2-live-spawn.ts')) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[spawn] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    process.exit(code);
  });
}
