/**
 * perf-material-census - parts ("meshes") and distinct surface slots ("materials") per drawn server object
 * (Phase 0 item 6: the go/no-go input for merging creature parts into fewer draws).
 *
 * C1b-3f-5: a server object is its ObjectRecord and acgl2 draws it, so it has no three meshes or materials to count. The same question is answered from acgl2's books
 * (tools/lib/server-object-records.ts ACGL2_OBJECT_MODEL_JS): "meshes" = the parts of the object's model record in acgl2's dynamic band, "materials" = the distinct surface
 * slots those parts bind after the object's own surface remap (an ObjDesc recolour or texture change adds distinct ones). "Visible" = the record's `drawn` gate is open.
 *
 * Parks the character at the Holtburg POI (@telepoi holtburg), waits for the scene to
 * settle, then for each drawn server object counts its parts and its distinct surface slots.
 * Two views are reported per heading: "loaded" (every server object whose record is drawn) and "inFrustum" (the subset whose 2 m sphere at the record's
 * place, 0.9 m up, intersects the camera frustum, i.e. what the player actually sees from that heading).
 * Headings: 0 (what measure-perf uses) and 210 (what perf-profile uses, the draw-heavy
 * view into town).
 *
 * Counting rules: parts of the model record acgl2 holds for the object, slots after the object's remap; an object acgl2 holds no model for reads 0 parts. Refuses --attach (unmuted) and non-local targets (exit 2; AC_ALLOW_REMOTE=1 overrides).
 * Usage: npx tsx tools/perf-material-census.ts [--gpu] [--tag name]
 * Writes verification/perf/material-census-<utc>[-tag].json. Account: AC_ACCOUNT
 * (default PERF_ACCOUNT, tools/lib/account-lock.ts), needs admin for @telepoi. Local stack only.
 * Exits (tools/lib/game-session.ts header): 75 = the account is held by another tool, 78 = the account is not
 * Developer / Admin (the line names the console command), 73 = the lock directory cannot be created, 64 = bad AC_ACCOUNT_WAIT.
 */
import { ACGL2_OBJECT_MODEL_JS, SERVER_OBJECT_RECORDS_JS } from './lib/server-object-records.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO, adminCommand, enterWorld, gameUrl, launchOnlySessionArgs } from './lib/game-session.ts';
import { assertLocalTarget, refuseAttach } from './lib/perf-measure-lib.ts';

const args = process.argv.slice(2);
const tagI = args.indexOf('--tag');
const TAG = tagI > -1 ? args[tagI + 1] : undefined;
refuseAttach('perf-material-census', args);
const sess = launchOnlySessionArgs(args);
const TARGET_URL = gameUrl({ role: 'perf' });
assertLocalTarget('perf-material-census', TARGET_URL);

const { browser, page } = await enterWorld({ gpu: sess.gpu, url: TARGET_URL, timeoutMs: 420000, role: 'perf', needsStaff: true });
let done = false;
page.on('console', (m) => { if (/Sent LoginComplete/.test(m.text())) done = true; });
await adminCommand(page, '@telepoi holtburg');
for (let i = 0; i < 120 && !done; i++) await page.waitForTimeout(500);
if (!done) console.warn('[perf-material-census] WARNING: LoginComplete was not seen within 60 s of @telepoi; the census may be of the wrong place (arrived=false in the JSON)');
await page.waitForTimeout(10000);
// Plateau: the count of server objects with parts stable within 1% across 4 polls, 120 s cap.
let prev = -1; let stable = 0;
for (let i = 0; i < 40 && stable < 4; i++) {
  const n = await page.evaluate(`(() => { ${SERVER_OBJECT_RECORDS_JS} const som = window.__ac.serverObjectManager; return som ? remoteObjects(som).length : 0; })()`) as number;
  stable = prev > 0 && Math.abs(n - prev) / prev <= 0.01 ? stable + 1 : 0; prev = n;
  await page.waitForTimeout(3000);
}
await page.mouse.click(780, 250);

const CENSUS = `(() => {
  ${SERVER_OBJECT_RECORDS_JS}
  ${ACGL2_OBJECT_MODEL_JS}
  const sm = window.__ac.sceneManager; const camera = sm.camera; const som = window.__ac.serverObjectManager;
  camera.updateMatrixWorld(true);
  const rows = [];
  const m4 = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse);
  const e = m4.elements;
  const planes = [[e[3]+e[0],e[7]+e[4],e[11]+e[8],e[15]+e[12]],[e[3]-e[0],e[7]-e[4],e[11]-e[8],e[15]-e[12]],[e[3]+e[1],e[7]+e[5],e[11]+e[9],e[15]+e[13]],[e[3]-e[1],e[7]-e[5],e[11]-e[9],e[15]-e[13]],[e[3]+e[2],e[7]+e[6],e[11]+e[10],e[15]+e[14]],[e[3]-e[2],e[7]-e[6],e[11]-e[10],e[15]-e[14]]];
  const inFrustum = (b) => { if (!b) return false; for (const p of planes) { if (p[0]*b.cx + p[1]*b.cy + p[2]*b.cz + p[3] < -b.r * Math.hypot(p[0],p[1],p[2])) return false; } return true; };
  const inst = acgl2Inst(); const feed = objectFeed();
  for (const o of remoteObjects(som)) {
    const rc = o.record; if (!rc.drawn) continue;
    // An object acgl2 holds no model for (not created yet, or declined by the feed) is a row with 0 parts: summarize() counts it in `objects` and not in `objectsWithMeshes`.
    const m = modelOf(inst, feed, o);
    rows.push({ name: String(o.name || ''), meshes: m ? m.parts : 0, materials: m ? m.slots.length : 0, inFrustum: inFrustum({ cx: rc.pos[0], cy: rc.pos[1] + 0.9, cz: rc.pos[2], r: 2 }) });
  }
  return rows;
})()`;

interface Row { name: string; meshes: number; materials: number; inFrustum: boolean }
const median = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
function summarize(rows: Row[]) {
  const withMesh = rows.filter((r) => r.meshes > 0);
  const m = withMesh.map((r) => r.meshes); const t = withMesh.map((r) => r.materials);
  const dist = (a: number[]) => { const d: Record<string, number> = {}; for (const v of a) { const k = v >= 20 ? '20+' : String(v); d[k] = (d[k] ?? 0) + 1; } return d; };
  return {
    objects: rows.length, objectsWithMeshes: withMesh.length,
    totalMeshes: m.reduce((a, b) => a + b, 0),
    totalDistinctMaterialsSummedPerObject: t.reduce((a, b) => a + b, 0),
    meshesPerObject: { median: median(m), max: Math.max(0, ...m), mean: +(m.reduce((a, b) => a + b, 0) / Math.max(1, m.length)).toFixed(2), histogram: dist(m) },
    materialsPerObject: { median: median(t), max: Math.max(0, ...t), mean: +(t.reduce((a, b) => a + b, 0) / Math.max(1, t.length)).toFixed(2), histogram: dist(t) },
    top10ByMaterials: [...withMesh].sort((a, b) => b.materials - a.materials).slice(0, 10).map((r) => `${r.name}: ${r.meshes} meshes, ${r.materials} materials`),
  };
}

const result: Record<string, unknown> = { tool: 'tools/perf-material-census.ts', at: new Date().toISOString(), arrived: done, gpu: sess.gpu, attach: sess.attach ?? null };
for (const yaw of [0, 210]) {
  await page.evaluate(`window.acDebug.setPlayerYaw(${(yaw * Math.PI) / 180})`);
  await page.waitForTimeout(3000);
  const rows = await page.evaluate(CENSUS) as Row[];
  result[`yaw${yaw}`] = { loaded: summarize(rows), inFrustum: summarize(rows.filter((r) => r.inFrustum)) };
}
result.location = await page.evaluate('window.acDebug.collisionState()');
console.log(JSON.stringify(result, null, 1));
mkdirSync(resolve(REPO, 'verification/perf'), { recursive: true });
const file = resolve(REPO, `verification/perf/material-census-${new Date().toISOString().replace(/[:.]/g, '-')}${TAG ? '-' + TAG : ''}.json`);
writeFileSync(file, JSON.stringify(result, null, 1) + '\n');
console.log('wrote', file);
await browser.close();
