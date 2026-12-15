/**
 * acgl2-live-light-walk: log the ACTIVE LIGHT SET as the player walks, in the real client (the Drift hub portal hallway and candle rooms, owner playtest 2026-12-15).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-light-walk.ts --scenario drift-hub-east --label lightwalk --runs-dir runs-acgl2 [--steps 14] [--step-ms 700] [--heading 90]
 *
 * One session. Stage A: a census of the host's lit objects (a Setup with LightInfo and LightingOn) by distance from the player, with the physics state (Static decides pool vs
 * dynamic list). Stage B: walk forward in steps; at every step stand still and record the light selection acgl2 made that frame: the pool cells, the pooled static lights
 * (and the farthest one's distance), the lights server objects add (static / dynamic), the dynamic list kept (distances) against its cap, and the cell bake counters.
 * Stage C: `--reps` teleports back to the start and forward again: the number of baked cells whose own lights are in the pool at the end of each entry (walls dark when 0).
 * Output `<runs-dir>/<label>/light-walk.json` (counts and distances only: no account, URL or guid) and `entry-<k>.jpg`, a screenshot of the live client after each entry: it can show the character name, chat and HUD text, so it stays in the gitignored runs dir and is never attached to a public PR or comment. Exit 0, 3 the page or acgl2 did not come up.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { holdKey, teleport } from './lib/acgl2-live-drive.ts';
import { yawOfCompass } from './acgl2-milestone-shots.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';

/** What the page reports for one standing point. No backtick may appear in this string. */
export const LIGHT_SAMPLE_JS = `(() => {
  const ac = window.__ac, T = window.__twin, realRaf = window.requestAnimationFrame;
  for (let i = 0; i < 6; i++) { window.requestAnimationFrame = () => 0; try { T.loop(0); } finally { window.requestAnimationFrame = realRaf; } }
  const inst = ac.acgl2 && ac.acgl2.debugInstance && ac.acgl2.debugInstance();
  if (!inst) return { ok: false };
  const s = window.acDebug.collisionState();
  const pp = inst.playerPos, pool = inst.staticLights;
  let far = 0; for (let i = 0; i < pool.count; i++) { const o = i * 8; const d = Math.hypot(pool.data[o] - pp[0], pool.data[o + 1] - pp[1], pool.data[o + 2] - pp[2]); if (d > far) far = d; }
  const dyn = []; for (let j = 0; j < inst.dynN; j++) dyn.push(+Math.hypot(inst.dynSel[j * 4] - pp[0], inst.dynSel[j * 4 + 1] - pp[1], inst.dynSel[j * 4 + 2] - pp[2]).toFixed(1));
  const od = inst.objDynamic, odD = []; for (let i = 0; i < od.count; i++) odD.push(+Math.hypot(od.data[i * 8] - pp[0], od.data[i * 8 + 1] - pp[1], od.data[i * 8 + 2] - pp[2]).toFixed(1));
  odD.sort((a, b) => a - b);
  const os = inst.objStatic, osD = []; for (let i = 0; i < os.count; i++) osD.push(+Math.hypot(os.data[i * 8] - pp[0], os.data[i * 8 + 1] - pp[1], os.data[i * 8 + 2] - pp[2]).toFixed(1));
  osD.sort((a, b) => a - b);
  // Baked walls: cells whose colours are all black while a pooled light stands within 6 m of the cell's frame origin (the same reading on both builds; a lit room has a light that close).
  let darkNearLight = 0, nearLight = 0;
  for (const e of inst.cellBake.entries.values()) {
    const o = e.src.origin; let near = false;
    for (let i = 0; i < pool.count && !near; i++) if (Math.hypot(pool.data[i * 8] - o[0], pool.data[i * 8 + 1] - o[1], pool.data[i * 8 + 2] - o[2]) < 6) near = true;
    if (!near) continue; nearLight++;
    let black = true; const c = e.result.colors; for (let v = 0; v < c.length; v++) if ((c[v] >>> 0) !== 0xff000000) { black = false; break; }
    if (black) darkNearLight++;
  }
  const bs = inst.cellBake.stats;
  return { ok: true, cell: s.cellId >>> 0, x: +s.x.toFixed(1), z: +s.z.toFixed(1), poolCells: inst.poolN, poolStatic: pool.count, poolFarthest: +far.toFixed(1), maxStatic: inst.maxStatic, maxDynamic: inst.maxDynamic,
    objStatic: os.count, objDynamic: od.count, dynKept: inst.dynN, dynKeptDist: dyn, objDynamicDist: odD.slice(0, 40), objStaticDist: osD.slice(0, 40), drawnCells: inst.cellsDrawnN,
    bake: { cells: bs.cells, bakes: bs.bakes, rebakes: bs.rebakes }, nearLight, darkNearLight, litObjects: inst.serverObjects ? inst.serverObjects.litObjects : -1 };
})()`;

/** The host's lit objects, nearest first: physics state and distance from the player (the guid and name are left out). */
export const LIT_CENSUS_JS = `(() => {
  const ac = window.__ac, all = ac.serverObjectManager.getAllObjects(), s = window.acDebug.collisionState(), out = [];
  for (const o of all.values()) {
    if (!(o.setupHasLights === true && (o.physicsState & 0x800) !== 0)) continue;
    const p = o.position || o.pos || (o.record && o.record.pos) || null;
    const d = p ? Math.hypot((p.x !== undefined ? p.x : p[0]) - s.x, (p.z !== undefined ? p.z : p[2]) - s.z) : -1;
    out.push({ state: o.physicsState >>> 0, wtype: o.itemType !== undefined ? o.itemType : -1, d: +d.toFixed(1), drawn: !!(o.record && o.record.drawn), keys: out.length === 0 ? Object.keys(o).slice(0, 40).join(',') : undefined });
  }
  out.sort((a, b) => a.d - b.d);
  return out;
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(redactAll(s)); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'drift-hub-east'), label = flag('label', 'light-walk'), runsDir = flag('runs-dir', 'runs-acgl2');
  const steps = Number(flag('steps', '14')), stepMs = Number(flag('step-ms', '700')), reps = Number(flag('reps', '3')), heading = Number(flag('heading', 'NaN'));
  if (!/^[A-Za-z0-9._-]+$/.test(label)) { log('[light-walk] --label may hold letters, digits, dot, underscore and hyphen only'); return 2; }
  const deps = defaultDeps(log, { argv, attended: false });
  const scenario = deps.loadScenario(scenarioName);
  const yaw = yawOfCompass(Number.isFinite(heading) ? heading : scenario.heading ?? 0);
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const raw = session.rawPage as { screenshot(o: { type: 'jpeg'; quality: number }): Promise<Buffer> } | undefined;
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[light-walk] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(9000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[light-walk] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[light-walk] game loop not found'); return 3; }
      if ((await prebuildAcgl2(page, log)) !== 'built') { log('[light-walk] acgl2 not built'); return 3; }
      const census = await page.evaluate(LIT_CENSUS_JS) as unknown[];
      log(`[light-walk] census: ${census.length} lit host objects`);
      const walk: unknown[] = [];
      await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`);
      for (let i = 0; i <= steps; i++) {
        const r = await page.evaluate(LIGHT_SAMPLE_JS) as { ok: boolean };
        if (!r.ok) { log('[light-walk] acgl2 instance missing'); return 3; }
        walk.push({ step: i, ...r });
        log(`[light-walk] step ${i} ${JSON.stringify(r)}`);
        if (i < steps) await holdKey(page, 'KeyW', stepMs);
      }
      const entries: unknown[] = [];
      for (let k = 0; k < reps; k++) {
        await teleport(page, scenario.teleport, 9000);
        await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`);
        await page.waitForTimeout(800);
        await holdKey(page, 'KeyW', stepMs * 3);
        const r = await page.evaluate(LIGHT_SAMPLE_JS);
        entries.push({ rep: k, ...(r as object) });
        if (raw) { mkdirSync(join(resolve(runsDir), label), { recursive: true }); writeFileSync(join(resolve(runsDir), label, `entry-${k}.jpg`), await raw.screenshot({ type: 'jpeg', quality: 70 })); }
        log(`[light-walk] entry ${k} ${JSON.stringify(r)}`);
      }
      const dir = join(resolve(runsDir), label);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'light-walk.json'), JSON.stringify({ scenario: scenarioName, census, walk, entries }, null, 1) + '\n');
      return 0;
    } finally {
      try { if (session) await session.page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); } finally {
        try { await session?.close(); } finally { await deps.closeOwnPages(); }
      }
    }
  });
}

if (process.argv[1] && /acgl2-live-light-walk\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[light-walk] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
