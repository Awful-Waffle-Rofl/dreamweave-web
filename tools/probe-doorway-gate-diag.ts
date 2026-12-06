/**
 * probe-doorway-gate-diag - live diagnostic for the doorway occlusion candidate (docs/superpowers/specs/2026-12-06-doorway-occlusion-design.md).
 *
 * At each scenario (default town-40fps,town-noon) it turns the doorway queries on (dry, so nothing is hidden), lets a few frames run, and
 * writes, per visible doorway punch: its on-screen rectangle (cut at the eye), whether any of it is on screen, its distance, and what the
 * query rule has read (zeros in a row, hidden, the last answer); plus every door with the raw state the closed-door rule reads (setup, cell,
 * clipped to the punch or not). It answers "why does a doorway's mark draw read zero samples": a doorway not on screen (frustum), or on
 * screen but behind terrain (the mark pass only sees the terrain). With PROXY=1 the late proxy draw is on as well.
 *
 * Output: ~/perf-lab/probes/doorway-gate-diag-<utc>-<TAG>.json. Open the page with `--param debug=1` on a production build.
 * Usage (env): as tools/lib/game-session.ts; SCENARIOS=town-40fps,town-noon; PROXY=0|1; FRAMES_MS=3000; TAG.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { enterWorld, sessionArgs } from './lib/game-session.ts';
import { pinnedSessionUrl, probeOutFile } from './lib/doorway-cull-ab-session.ts';
import { gotoScenarioTask, loadScenario } from './lib/perf-scenario.ts';

const SCENARIOS = (process.env.SCENARIOS ?? 'town-40fps,town-noon').split(',').map((x) => x.trim()).filter(Boolean);
const PROXY = process.env.PROXY === '1';
/** REAL=1: the rules hide for real (not dry), as AB=occlusion's side B does. */
const REAL = process.env.REAL === '1';
const WAIT_MS = Number(process.env.FRAMES_MS ?? 3000);
const TAG = process.env.TAG ?? 'diag';

const scenarios = SCENARIOS.map((n) => loadScenario(n));
const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000, url: pinnedSessionUrl(scenarios[0]) });
const out: Record<string, unknown>[] = [];
let code = 0;
try {
  for (const sc of scenarios) {
    const g = await gotoScenarioTask(page, sc);
    if (!g.arrived) { console.log(`[diag] ${sc.name}: the teleport never landed`); code = 1; continue; }
    // Floods and rules are page switches; the queries are turned on (dry) through acDebug so a production build needs no URL switch.
    await page.evaluate(`window.acDebug.setDoorwayFlood(true, false); window.acDebug.setDoorwayQuery(true, ${REAL ? 'false' : 'true'}, ${PROXY ? 'true' : 'false'}); window.acDebug.setDoorClose(true, ${REAL ? 'false' : 'true'})`);
    await page.waitForTimeout(WAIT_MS);
    const diag = await page.evaluate('window.acDebug.doorwayGateDiag()') as Array<Record<string, unknown>>;
    // Terrain between the camera and each doorway (its centre, and its centre raised 1 m): a ray march against the terrain heights (acDebug.terrainBlocksLine).
    // The mark pass is the first draw after the terrain, so its depth test sees nothing else.
    const pts = diag.map((d) => d.center as number[]);
    const blocked = await page.evaluate(`window.acDebug.terrainBlocksLine(${JSON.stringify(pts)})`) as number[];
    const blockedUp = await page.evaluate(`window.acDebug.terrainBlocksLine(${JSON.stringify(pts.map((p) => [p[0], p[1] + 1.5, p[2]]))})`) as number[];
    diag.forEach((d, i) => { d.terrainBlocksCentre = blocked[i]; d.terrainBlocksCentrePlus1_5 = blockedUp[i]; });
    const doors = await page.evaluate('window.acDebug.doorProbes()') as Array<Record<string, unknown>>;
    const q = await page.evaluate('window.acDebug.setDoorwayQuery()') as Record<string, unknown>;
    const c = await page.evaluate('window.acDebug.setDoorClose()') as Record<string, unknown>;
    const row = { scenario: sc.name, proxy: PROXY, gates: diag, doors, query: q, close: c };
    out.push(row);
    const hidden = diag.filter((d) => d.queryHidden === true).length;
    const off = diag.filter((d) => d.onScreen !== true).length;
    console.log(`[diag] ${sc.name}: ${diag.length} visible doorway punches, ${off} not on screen (rect missing or outside [-1,1]), ${hidden} read zero twice; ${doors.length} doors`);
    for (const d of diag) console.log(`  #${d.i} dist ${d.dist} onScreen ${d.onScreen} inFront ${d.inFront} ndc ${JSON.stringify(d.ndc)} viewDepth ${JSON.stringify(d.viewDepth)} far ${d.far} center ${JSON.stringify(d.center)} cam ${JSON.stringify(d.camera)} terrain ${d.terrainBlocksCentre}/${d.terrainBlocksCentrePlus1_5} complete ${d.complete} zeros ${d.queryZeros} hidden ${d.queryHidden} last ${d.queryLast} doorBlocked ${d.doorBlocked} doorGap ${d.doorGap}`);
    for (const d of doors) console.log(`  door ${d.guid} setup ${d.setupId} substate ${d.substate} moving ${d.moving} ethereal ${d.ethereal} cell ${d.objCellId} clipped ${d.clipped}`);
    await page.evaluate('window.acDebug.setDoorwayQuery(false); window.acDebug.setDoorClose(false); window.acDebug.setDoorwayFlood(null)');
  }
} finally {
  await browser.close();
}
const file = probeOutFile({ stamp: new Date().toISOString().replace(/[:.]/g, '-'), tag: `gate-${TAG}` });
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, JSON.stringify({ rows: out }, null, 1));
console.log('wrote', file);
process.exit(code);
