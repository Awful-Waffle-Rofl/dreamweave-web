/**
 * Draw census live calibration: records what a live page draws at the census spot, so tools/draw-census.ts
 * --calibrate can check the Node census against it (design: docs/superpowers/specs/2026-12-03-draw-census-design.md,
 * step 5). Logs in through tools/lib/game-session.ts, parks at measure-perf's Holtburg spot, pins what the census
 * pins (deg_mul 1 by ?degmul=1, noon, day group 0, a fixed buffer by ?renderAdapt=0, the gfx preset and Landscape
 * Draw Distance), then at each of 12 yaws settles and runs DRAW_CENSUS_SRC over 30 frames, recording the world
 * camera's matrixWorld and projectionMatrix with the per-bucket means. The player's own figure (and what it
 * wields) draws in the `part` bucket like every server object; its draws are counted separately and taken out,
 * because the census has no player.
 *
 * It also dumps every server object's CreateObject (with its last server position) into the census object fixture,
 * tests/fixtures/draw-census/a9b4-objects.json.gz, after checking each one survives a JSON round trip.
 *
 *   AC_ACCOUNT_WAIT=600 npx tsx tools/draw-census-live.ts --label <L> [--preset classic] [--ldd 8] [--frames 30]
 *       [--settle-ms 1500] [--no-fixture] [--gpu | --attach <cdp>] [--param k=v ...]
 *
 * Output: verification/perf/draw-census/live-<L>.json (the --calibrate input) and the object fixture.
 * Exit codes: 0 ok; 2 bad arguments; 3 the page never reached the park spot or a pin did not hold; 4 an object
 * failed the JSON round trip (the fixture is not written); plus game-session's (75 account held, 78 not staff).
 * Needs a staff account (@telepoi). Run it inside the live-stack lock (CLAUDE.md, live gfx-ab).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import type { Page } from 'playwright';
import { closeOwnPageWithBrowser, enterWorld, exitAfterClosingOwnPages, gameUrl, paramArgs, sessionArgs, withToolDiagnostics } from './lib/game-session.js';
import { DRAW_CENSUS_SRC, CENSUS_CATEGORY_SRC } from './lib/scene-census.js';
import { CENSUS_PRESETS, HEADING_BINS, headingYaw, type CensusPreset } from './lib/draw-census-lib.js';
import type { LiveRecording } from './draw-census.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(REPO, 'verification', 'perf', 'draw-census');
const FIXTURE = join(REPO, 'tests', 'fixtures', 'draw-census', 'a9b4-objects.json.gz');
/** tools/measure-perf.ts:206. */
const PARK = { x: 32532, north: 34567 };
const VIEW = { width: 1568, height: 775 };

interface Args { label: string; preset: CensusPreset; ldd: number; frames: number; settleMs: number; fixture: boolean }

function parse(argv: string[]): Args {
  const a: Args = { label: '', preset: 'classic', ldd: 8, frames: 30, settleMs: 1500, fixture: true };
  const fail = (m: string): never => { console.error(`[draw-census-live] ${m}`); process.exit(2); };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = (): string => argv[++i] ?? fail(`${k} needs a value`);
    if (k === '--label') a.label = v();
    else if (k === '--preset') { const p = v(); if (!(CENSUS_PRESETS as readonly string[]).includes(p)) fail(`unknown preset ${p}`); a.preset = p as CensusPreset; }
    else if (k === '--ldd') a.ldd = Number(v());
    else if (k === '--frames') a.frames = Number(v());
    else if (k === '--settle-ms') a.settleMs = Number(v());
    else if (k === '--no-fixture') a.fixture = false;
    else if (k === '--param') i++; // game-session's paramArgs reads these
    else if (k === '--gpu') { /* sessionArgs */ }
    else if (k === '--attach') { if (argv[i + 1] && !argv[i + 1].startsWith('--')) i++; }
    else fail(`unknown argument ${k}`);
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(a.label)) fail('--label is required: letters, digits, _ . - only');
  if (!Number.isInteger(a.ldd) || a.ldd < 1 || a.ldd > 25) fail('--ldd must be 1..25');
  if (!Number.isInteger(a.frames) || a.frames < 1) fail('--frames must be a positive integer');
  return a;
}

const ev = <T>(page: Page, js: string): Promise<T> => page.evaluate(js) as Promise<T>;

async function worldPos(page: Page): Promise<{ x: number; north: number; feetY: number } | null> {
  return ev(page, `(() => { const c = window.acDebug && window.acDebug.collisionState && window.acDebug.collisionState();
    return c ? { x: c.x, north: c.z, feetY: c.y } : null; })()`);
}

/** measure-perf's park: @telepoi holtburg unless already within 10 m, then wait until the mesh count plateaus. */
async function park(page: Page): Promise<boolean> {
  const p = await worldPos(page);
  if (!p || Math.hypot(p.x - PARK.x, p.north - PARK.north) > 10) {
    await ev(page, `window.acDebug.admin('@telepoi holtburg')`);
    const deadline = Date.now() + 40_000;
    for (;;) {
      await page.waitForTimeout(2000);
      const q = await worldPos(page);
      if (q && Math.hypot(q.x - PARK.x, q.north - PARK.north) < 10) break;
      if (Date.now() > deadline) return false;
    }
  }
  let prev = -1, stable = 0;
  const start = Date.now();
  while (Date.now() - start < 120_000) {
    await page.waitForTimeout(2000);
    const n = await ev<number>(page, `(() => { let n = 0; window.__ac.sceneManager.scene.traverse((o) => { if (o.isMesh) n++; }); return n; })()`);
    stable = prev > 0 && Math.abs(n - prev) <= Math.max(1, prev * 0.01) ? stable + 1 : 0;
    prev = n;
    if (stable >= 3) return true;
  }
  return false;
}

/**
 * One heading: DRAW_CENSUS_SRC over `frames` frames, the player's own draws counted alongside (by bucket) and
 * subtracted, then the camera of the last frame. Runs entirely in the page.
 */
const HEADING_JS = (frames: number): string => `(async () => {
  const sm = window.__ac.sceneManager, r = sm.renderer, player = window.__ac.playerModel;
  const censusCategory = ${CENSUS_CATEGORY_SRC};
  const mine = {}; let counting = false;
  const own = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect');
  const orig = r.renderBufferDirect;
  r.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
    if (counting && player) { for (let o = object; o; o = o.parent) if (o === player) { const c = censusCategory(object); mine[c] = (mine[c] || 0) + 1; break; } }
    return orig.call(this, camera, scene, geometry, material, object, group);
  };
  let calls = 0;
  const next = () => new Promise((res) => requestAnimationFrame(() => { counting = calls++ > 0; res(); }));
  let dc;
  try { dc = await (${DRAW_CENSUS_SRC})(r, ${frames}, next); } finally { if (own) r.renderBufferDirect = orig; else delete r.renderBufferDirect; }
  const buckets = {};
  for (const [k, v] of Object.entries(dc.byCategory)) {
    const left = Math.round((v - (mine[k] || 0) / ${frames}) * 10) / 10;
    if (left > 0) buckets[k] = left;
  }
  const playerDraws = Math.round(Object.values(mine).reduce((a, b) => a + b, 0) / ${frames} * 10) / 10;
  sm.camera.updateMatrixWorld();
  return { draws: Math.round((dc.drawsPerFrame - playerDraws) * 10) / 10, playerDraws, buckets,
    matrixWorld: Array.from(sm.camera.matrixWorld.elements), projectionMatrix: Array.from(sm.camera.projectionMatrix.elements) };
})()`;

/** Every server object's CreateObject at its last server position, and which ones do not survive JSON. */
const OBJECTS_JS = `(() => {
  const som = window.__ac.serverObjectManager;
  const out = [], bad = [];
  for (const o of som.getAllObjects().values()) {
    if (!o.createData) continue;
    const d = { ...o.createData };
    if (o.lastServerPosition && o.lastServerPosition.position) d.position = o.lastServerPosition.position;
    const text = JSON.stringify(d);
    const same = (a, b) => {
      if (a === b) return true;
      // NaN and Infinity become null in JSON: a mismatch, as is any other non-object pair that is not identical.
      if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
      if (ArrayBuffer.isView(a) || a instanceof Map || a instanceof Set) return false;
      const ka = Object.keys(a).filter((k) => a[k] !== undefined), kb = Object.keys(b);
      return ka.length === kb.length && ka.every((k) => same(a[k], b[k]));
    };
    if (!same(d, JSON.parse(text))) bad.push(o.guid >>> 0);
    out.push(d);
  }
  out.sort((a, b) => (a.guid >>> 0) - (b.guid >>> 0));
  return { objects: out, bad };
})()`;

async function main(): Promise<number> {
  const a = parse(process.argv.slice(2));
  const base = gameUrl({ role: 'perf', cb: 'draw-census-live', params: [] });
  const params = withToolDiagnostics(base, [['degmul', '1'], ['renderAdapt', '0'], ...paramArgs()]);
  const url = gameUrl({ role: 'perf', cb: 'draw-census-live', params });
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'draw-census-live', needsStaff: true, timing: true, viewport: VIEW, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);

  // Pins: preset, draw distance, noon, day group 0.
  const pins = await ev<{ preset: string; ldd: number; tod: { frozen: boolean }; group: { index: number }; degMul: number }>(page, `(() => {
    const ac = window.__ac, dbg = window.acDebug;
    ac.gfx.setPreset(${JSON.stringify(a.preset)}, { persist: false });
    ac.setLandscapeDrawDistance(${a.ldd});
    return { preset: ac.gfx.get().active, ldd: ac.landscapeDrawDistance, tod: dbg.freezeTimeOfDay(0.5), group: dbg.pinDayGroup(0),
      degMul: ac.degradeLod.controller.degMul };
  })()`);
  console.log(`[draw-census-live] pins: ${JSON.stringify(pins)}`);
  if (pins.preset !== a.preset || pins.ldd !== a.ldd || !pins.tod.frozen || pins.group.index !== 0 || pins.degMul !== 1) {
    console.error('[draw-census-live] a pin did not hold (preset, draw distance, phase, day group or deg_mul): not recording');
    return 3;
  }
  if (!(await park(page))) { console.error('[draw-census-live] never parked at the Holtburg spot with a settled scene'); return 3; }
  const pos = await worldPos(page);
  if (!pos) return 3;

  const headings: LiveRecording['headings'] = [];
  for (let k = 0; k < HEADING_BINS; k++) {
    const yaw = headingYaw(k, HEADING_BINS);
    await ev(page, `window.acDebug.setPlayerYaw(${yaw})`);
    await page.waitForTimeout(a.settleMs);
    const h = await ev<{ draws: number; playerDraws: number; buckets: Record<string, number>; matrixWorld: number[]; projectionMatrix: number[] }>(page, HEADING_JS(a.frames));
    console.log(`[draw-census-live] h${k} yaw ${yaw.toFixed(3)}: ${h.draws} draws (+${h.playerDraws} player)`);
    headings.push({ heading: k, yaw, matrixWorld: h.matrixWorld, projectionMatrix: h.projectionMatrix, draws: h.draws, buckets: h.buckets });
  }

  const commit = (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim(); } catch { return ''; } })();
  let objectFixture: string | null = null;
  if (a.fixture) {
    const objs = await ev<{ objects: unknown[]; bad: number[] }>(page, OBJECTS_JS);
    if (objs.bad.length) {
      console.error(`[draw-census-live] ${objs.bad.length} object(s) do not survive a JSON round trip (${objs.bad.slice(0, 8).map((g) => '0x' + g.toString(16)).join(', ')}): fixture not written`);
      return 4;
    }
    mkdirSync(dirname(FIXTURE), { recursive: true });
    const body = JSON.stringify({ schema: 1, recordedAt: new Date().toISOString(), commit, spot: '0xa9b4', objects: objs.objects });
    writeFileSync(FIXTURE, gzipSync(Buffer.from(body, 'utf8'), { level: 9 }));
    objectFixture = FIXTURE.slice(REPO.length + 1);
    console.log(`[draw-census-live] wrote ${objectFixture} (${objs.objects.length} objects)`);
  }
  const rec: LiveRecording = {
    schema: 1, tool: 'draw-census-live', label: a.label, commit, recordedAt: new Date().toISOString(),
    spot: { landblock: '0xa9b4', x: pos.x, z: pos.north, feetY: pos.feetY },
    preset: a.preset, ldd: a.ldd, degMul: 1, timeOfDay: 0.5, dayGroup: 0, viewport: VIEW, frames: a.frames, objectFixture, headings,
  };
  mkdirSync(OUT_DIR, { recursive: true });
  const out = join(OUT_DIR, `live-${a.label}.json`);
  writeFileSync(out, JSON.stringify(rec, null, 1) + '\n');
  console.log(`[draw-census-live] wrote ${out.slice(REPO.length + 1)}; next: npx tsx tools/draw-census.ts --calibrate ${out.slice(REPO.length + 1)}`);
  return 0;
}

main().then((code) => exitAfterClosingOwnPages(code), async (err) => { console.error(err); await exitAfterClosingOwnPages(1); });
