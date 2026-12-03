/**
 * Node draw census: how many draw calls the shipped world issues at a spot, per preset and per camera heading,
 * without a browser or a GPU (design: docs/superpowers/specs/2026-12-03-draw-census-design.md).
 *
 * The real SceneManager, the shipped builders (terrain, landblock objects, pools, cells, sky, Enhanced Graphics)
 * and a real THREE.WebGLRenderer on the recording stub context (tests/_harness/stubGl.ts) draw each frame; draws
 * are counted with DRAW_CENSUS_SRC, the census measure-perf runs in the page (tools/lib/scene-census.ts).
 * Each row (a preset at a draw distance) gets a fresh world; each heading one warm-up and one measured frame.
 *
 *   npx tsx tools/draw-census.ts [0xXXYY] [--headings 12] [--preset all|classic|low|medium|high] [--ldd N]
 *       [--no-server-objects] [--check | --update-baseline] [--label L] [--calibrate <live.json>]
 *
 *   0xXXYY             spot (default 0xA9B4, measure-perf's Holtburg park spot; another block parks at its centre)
 *   --headings N       camera headings, evenly spaced from yaw 0 (default 12, the ratchet's 30-degree sectors)
 *   --preset P         one preset, or all (default): each at its tier's own draw distance (TIER_ROWS), plus
 *                      the classic preset at the fixed ratchet draw distance
 *   --ldd N            the ratchet row's draw distance (default 8)
 *   --frames N         measured frames per heading for every row: 1, 2, 4, 8 or 16 (after one warm-up frame).
 *                      Default per row: 1 for classic, 4 for low/medium/high, whose far shadow cascade runs every
 *                      4th frame (a one-frame count sees it or not by phase). Counts are the per-frame MEAN over
 *                      the measured frames; a power of two keeps every mean an exact binary fraction
 *   --no-server-objects  do not replay the object fixture (tests/fixtures/draw-census/<spot>-objects.json.gz)
 *   --check            compare with tests/fixtures/draw-census/baseline-<spot>.json; exit 3 on any rise
 *   --update-baseline  write the run as that baseline
 *   --calibrate F      replay a live recording (tools/draw-census-live.ts) at its recorded camera poses and
 *                      compare per heading and bucket; exit 4 when it is outside tolerance
 *   --label L          run output name: verification/perf/draw-census/<L>.json (default census-<sha8>)
 *
 * Exit codes: 0 ok; 2 bad arguments or missing dats; 3 --check found a rise or a setup mismatch;
 * 4 --calibrate outside tolerance; 5 a budget refusal (spot inside a cell).
 * Determinism: two runs on one commit write byte-identical JSON apart from `label` and `generatedAt`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  CENSUS_FRAME_COUNTS, CENSUS_PRESETS, CALIBRATION_STALE_COMMITS, defaultCensusFrames, DRAW_CENSUS_SCHEMA, RATCHET_LDD, censusRows, checkExitCode, compareCalibrationHeading,
  calibrationPasses, compareCensus, createVirtualClock, formatRatchet, headingSector, headingYaw, matrixWalkVisits, measureFrame, rowEstimate, rowTotals,
  type CalibrationRow, type CensusPreset, type CensusResult, type CensusRowSpec, type HeadingResult, type RowResult,
} from './lib/draw-census-lib.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(REPO, 'verification', 'perf', 'draw-census');
const FIXTURE_DIR = join(REPO, 'tests', 'fixtures', 'draw-census');
/** measure-perf's park spot (tools/measure-perf.ts:206): x east, north = three z. */
const PARK_A9B4 = { x: 32532, z: 34567 };
const DEG_MUL = 1;
const TIME_OF_DAY = 0.5;
const DAY_GROUP = 0;
/**
 * Frames run at heading 0 after the gfx preset is installed and before the first measured heading: one second at
 * 60 fps, the longest ease an effect runs (far haze's fog end, haze/index.ts), so the first heading is not measured
 * mid-ease.
 */
const SETTLE_FRAMES = 60;
/** The frame time the census steps every frame by (the virtual clock and the frame step's dt). */
const FRAME_MS = 1000 / 60;
/** performance.now for the tool's own wall-time report, saved before the virtual clock replaces it. */
const realNow = performance.now.bind(performance);
const clock = createVirtualClock();

/** A live recording (tools/draw-census-live.ts output). */
export interface LiveRecording {
  schema: number;
  tool: 'draw-census-live';
  label: string;
  commit: string;
  recordedAt: string;
  spot: { landblock: string; x: number; z: number; feetY: number };
  preset: CensusPreset;
  ldd: number;
  degMul: number;
  timeOfDay: number;
  dayGroup: number;
  viewport: { width: number; height: number };
  frames: number;
  objectFixture: string | null;
  headings: Array<{ heading: number; yaw: number; matrixWorld: number[]; projectionMatrix: number[]; draws: number; buckets: Record<string, number> }>;
}

interface Args {
  spot: number; headings: number; frames: number | null; presets: CensusPreset[]; ldd: number; serverObjects: boolean;
  check: boolean; updateBaseline: boolean; label: string | null; calibrate: string | null;
}

function usage(msg: string): never {
  console.error(`[draw-census] ${msg}`);
  console.error('usage: npx tsx tools/draw-census.ts [0xXXYY] [--headings N] [--preset all|classic|low|medium|high] [--ldd N] [--no-server-objects] [--check|--update-baseline] [--label L] [--calibrate live.json]');
  process.exit(2);
}

export function parseArgs(argv: string[]): Args {
  const a: Args = { spot: 0xa9b4, headings: 12, frames: null, presets: [...CENSUS_PRESETS], ldd: RATCHET_LDD, serverObjects: true, check: false, updateBaseline: false, label: null, calibrate: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = (): string => { const v = argv[++i]; if (v === undefined) usage(`${k} needs a value`); return v; };
    if (/^0x[0-9a-f]{4}$/i.test(k)) a.spot = parseInt(k, 16);
    else if (k === '--headings') { a.headings = Number(val()); if (!Number.isInteger(a.headings) || a.headings < 1 || a.headings > 72) usage('--headings must be 1..72'); }
    else if (k === '--frames') { const f = Number(val()); if (!(CENSUS_FRAME_COUNTS as readonly number[]).includes(f)) usage(`--frames must be one of ${CENSUS_FRAME_COUNTS.join(', ')}`); a.frames = f; }
    else if (k === '--preset') { const p = val(); if (p === 'all') a.presets = [...CENSUS_PRESETS]; else if ((CENSUS_PRESETS as readonly string[]).includes(p)) a.presets = [p as CensusPreset]; else usage(`unknown preset ${p}`); }
    else if (k === '--ldd') { a.ldd = Number(val()); if (!Number.isInteger(a.ldd) || a.ldd < 1 || a.ldd > 25) usage('--ldd must be 1..25'); }
    else if (k === '--no-server-objects') a.serverObjects = false;
    else if (k === '--check') a.check = true;
    else if (k === '--update-baseline') a.updateBaseline = true;
    else if (k === '--label') { a.label = val(); if (!/^[A-Za-z0-9_.-]+$/.test(a.label)) usage('--label: letters, digits, _ . - only'); }
    else if (k === '--calibrate') a.calibrate = val();
    else usage(`unknown argument ${k}`);
  }
  if (a.check && a.updateBaseline) usage('--check and --update-baseline exclude each other');
  if (a.calibrate && (a.check || a.updateBaseline)) usage('--calibrate runs alone');
  return a;
}

function git(args: string[]): string {
  try { return execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

const spotName = (spot: number): string => `0x${spot.toString(16).padStart(4, '0')}`;
const fixtureBase = (spot: number): string => spot.toString(16).padStart(4, '0');

/** What the census never sees (route these to live runs). */
function notModeled(serverObjects: CensusResult['serverObjects'], why: string | null): string[] {
  return [
    ...(serverObjects.modeled ? ['server objects stand in their CreateObject pose: no animation, movement or spawning'] : [`server objects (${why})`]),
    'the player figure and its wielded items',
    'particles, static and scenery scripts, nametags and markers',
    'GC and allocation; game-code JS (animation, physics, network, UI/DOM, picking raycasts)',
    'GPU cost: shader, fill, overdraw, triangles',
    'texture uploads and program link stalls',
    `dynamic resolution and adaptive degrade (deg_mul pinned at ${DEG_MUL})`,
    `time of day and weather (phase ${TIME_OF_DAY}, day group ${DAY_GROUP} pinned)`,
    'the camera collision sweep and the indoor two-pass view (outdoor spot, retail default boom, Align-to-slope off)',
    'streaming in progress: every queued block is built before measuring',
    'each heading follows the previous one in a row: effects that ease over time carry state between headings',
  ];
}

interface ObjectsFixture { objects: Array<Record<string, unknown>> }

function loadObjects(path: string): ObjectsFixture {
  const raw = readFileSync(path);
  const text = path.endsWith('.gz') ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');
  const f = JSON.parse(text) as ObjectsFixture;
  if (!Array.isArray(f.objects)) throw new Error(`${path}: no objects[]`);
  return f;
}

/** Calibration metadata recorded by a passing --calibrate. */
interface CalibrationRecord { liveLabel: string; liveCommit: string; recordedAt: string; censusCommit: string; passed: boolean }

function calibrationInfo(spot: number): CensusResult['calibration'] {
  const path = join(FIXTURE_DIR, `calibration-${fixtureBase(spot)}.json`);
  if (!existsSync(path)) return null;
  const c = JSON.parse(readFileSync(path, 'utf8')) as CalibrationRecord;
  const count = git(['rev-list', '--count', `${c.censusCommit}..HEAD`]);
  const age = count === '' ? null : Number(count);
  const warn = age === null ? `calibration commit ${c.censusCommit} is not an ancestor of HEAD`
    : age > CALIBRATION_STALE_COMMITS ? `calibration is ${age} commits old (over ${CALIBRATION_STALE_COMMITS}): recalibrate (tools/draw-census-live.ts, then --calibrate)` : null;
  return { file: `tests/fixtures/draw-census/calibration-${fixtureBase(spot)}.json`, recordedAtCommit: c.censusCommit, ageCommits: age, warn };
}

interface RowRun { row: RowResult; feetY: number }
let datsCache: import('./lib/draw-census/world.js').Dats | null = null;

/**
 * Build one row's world, stream it, install the gfx preset, replay server objects, and measure each heading.
 * `poses` overrides the rig camera with recorded ones (calibration).
 */
async function runRow(spec: CensusRowSpec, spot: { bx: number; by: number; x: number; z: number }, headings: number, framesOverride: number | null,
  objects: ObjectsFixture | null, recorded: LiveRecording['headings'] | null): Promise<RowRun> {
  const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
  const { assembleCensusWorld, openCensusDats, installCensusGfx } = await import('./lib/draw-census/world.js');
  const { frameStep, placeCamera, streamSettled, terrainHeightAt } = await import('./lib/draw-census/frame.js');
  const tier = TIER_ROWS[spec.preset];
  const frames = framesOverride ?? defaultCensusFrames(spec.preset);
  // The dats are opened once per process (read-only file data; their parsed-file caches are pure).
  datsCache ??= openCensusDats();
  const world = assembleCensusWorld(datsCache, {
    blockX: spot.bx, blockY: spot.by, ldd: spec.ldd, degMul: DEG_MUL, timeOfDay: TIME_OF_DAY, dayGroup: DAY_GROUP,
    degrade: { degradeDistance: tier.degradeDistance as number, adaptiveDegradeBias: tier.adaptiveDegradeBias as number, adaptiveDegrade: tier.adaptiveDegrade as boolean },
    buildingDetailTextures: tier.buildingDetailTextures as boolean,
  });
  streamSettled(world, spot.x, spot.z, 0);
  const feetY = terrainHeightAt(world, spot.x, spot.z);
  let som: { getAllObjects(): Map<number, unknown> } | null = null;
  if (objects) {
    const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');
    const m = new ServerObjectManager(world.setupModelRenderer, world.appearanceManager, world.sceneManager.scene);
    m.setPortalDb(world.dats.portalDb);
    for (const o of objects.objects) m.createObject(o as never);
    som = m as unknown as { getAllObjects(): Map<number, unknown> };
  }
  const gfx = installCensusGfx(world, spec.preset, () => som);
  const st = { playerX: spot.x, playerZ: spot.z, feetY, surfaceCellId: 0 };
  // Enhanced water builds its flow field from the terrain over many frames under a budget; a parked live player
  // has it complete. The game's own `waterFieldSync` debug switch drains it synchronously (water/index.ts).
  if (spec.preset !== 'classic') gfx.set('waterFieldSync', true);
  const first = recorded?.[0];
  placeCamera(world, first ? { kind: 'recorded', x: spot.x, z: spot.z, feetY, matrixWorld: first.matrixWorld, projectionMatrix: first.projectionMatrix } : { kind: 'rig', x: spot.x, z: spot.z, yaw: 0 }, feetY);
  const step = (): void => { clock.advance(FRAME_MS); frameStep(world, st, FRAME_MS / 1000); world.sceneManager.render(); };
  for (let i = 0; i < SETTLE_FRAMES; i++) step();
  const out: HeadingResult[] = [];
  const n = recorded ? recorded.length : headings;
  for (let k = 0; k < n; k++) {
    const rec = recorded?.[k];
    const yaw = rec ? rec.yaw : headingYaw(k, headings);
    placeCamera(world, rec ? { kind: 'recorded', x: spot.x, z: spot.z, feetY, matrixWorld: rec.matrixWorld, projectionMatrix: rec.projectionMatrix } : { kind: 'rig', x: spot.x, z: spot.z, yaw }, feetY);
    const fc = await measureFrame(world.renderer, step, frames);
    out.push({ heading: rec ? rec.heading : k, yaw: Math.round(yaw * 1e6) / 1e6, sector: headingSector(yaw), ...fc, matrixWalk: matrixWalkVisits(world.sceneManager.scene) });
  }
  gfx.installation.uninstall();
  const totals = rowTotals(out);
  return { row: { id: spec.id, preset: spec.preset, ldd: spec.ldd, ratchet: spec.ratchet, framesPerHeading: frames, effects: gfx.effects, headings: out, totals, estimate: rowEstimate(totals.meanDraws) }, feetY };
}

/** A count for the table: a mean k / frames with frames a power of two, so String() prints it exactly (236, 61.25). */
const cell = (x: number): string => String(x);

function table(r: RowResult): string {
  const buckets = [...new Set(r.headings.flatMap((h) => Object.keys(h.buckets)))].sort();
  const lines = [`${r.id}  frames/heading ${r.framesPerHeading}  effects: ${r.effects.join(',') || 'none'}  mean ${r.totals.meanDraws}  min ${r.totals.minDraws}  max ${r.totals.maxDraws}  est ${r.estimate.frameMs} ms (${r.estimate.calibration})`];
  lines.push(['bucket'.padEnd(28), ...r.headings.map((h) => `h${h.heading}`.padStart(7))].join(''));
  for (const b of buckets) lines.push([b.slice(0, 27).padEnd(28), ...r.headings.map((h) => cell(h.buckets[b] ?? 0).padStart(7))].join(''));
  lines.push(['TOTAL'.padEnd(28), ...r.headings.map((h) => cell(h.draws).padStart(7))].join(''));
  lines.push(['passes'.padEnd(28), ...r.headings.map((h) => String(h.passes.length).padStart(7))].join(''));
  return lines.join('\n');
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const t0 = realNow();
  // Every wall-time budget in the shipped code reads the virtual clock from here on (determinism).
  clock.install();
  // The builders log to the console (sky day group, detail texturing): keep stdout for the census.
  const log = console.log.bind(console);
  console.log = () => {};
  const bx = (args.spot >> 8) & 0xff, by = args.spot & 0xff;
  let pos = args.spot === 0xa9b4 ? PARK_A9B4 : { x: bx * 192 + 96, z: by * 192 + 96 };
  if (!existsSync(join(REPO, 'dat', 'client_portal.dat'))) { console.error(`[draw-census] no dat/client_portal.dat in ${REPO}: symlink dat to a client dat folder`); return 2; }

  let live: LiveRecording | null = null;
  if (args.calibrate) {
    live = JSON.parse(readFileSync(args.calibrate, 'utf8')) as LiveRecording;
    if (live.tool !== 'draw-census-live') { console.error(`[draw-census] ${args.calibrate} is not a draw-census-live recording`); return 2; }
    if (live.spot.landblock.toLowerCase() !== spotName(args.spot)) { console.error(`[draw-census] recording is for ${live.spot.landblock}, census spot is ${spotName(args.spot)}`); return 2; }
    // The player stood where the live page parked it (within 10 m of the spot): stream and degrade from there.
    pos = { x: live.spot.x, z: live.spot.z };
    if (live.degMul !== DEG_MUL || live.dayGroup !== DAY_GROUP || live.timeOfDay !== TIME_OF_DAY) log(`[draw-census] WARNING recording pins deg_mul ${live.degMul}, day group ${live.dayGroup}, phase ${live.timeOfDay}; the census pins ${DEG_MUL} / ${DAY_GROUP} / ${TIME_OF_DAY}`);
  }

  const objectsPath = live?.objectFixture ? resolve(REPO, live.objectFixture) : join(FIXTURE_DIR, `${fixtureBase(args.spot)}-objects.json.gz`);
  let objects: ObjectsFixture | null = null;
  let whyNoObjects: string | null = null;
  if (!args.serverObjects) whyNoObjects = '--no-server-objects';
  else if (!existsSync(objectsPath)) whyNoObjects = `no object fixture: ${objectsPath.slice(REPO.length + 1)} absent; record one with tools/draw-census-live.ts`;
  else objects = loadObjects(objectsPath);
  const serverObjects: CensusResult['serverObjects'] = { modeled: objects !== null, fixture: objects ? objectsPath.slice(REPO.length + 1) : null, count: objects?.objects.length ?? 0 };

  const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
  const specs: CensusRowSpec[] = live
    ? [{ id: `${live.preset}@ldd${live.ldd}-recorded`, preset: live.preset, ldd: live.ldd, ratchet: false }]
    : censusRows(args.presets, (p) => TIER_ROWS[p].landscapeDrawDistance as number, args.ldd);
  const rows: RowResult[] = [];
  let feetY = 0;
  for (const spec of specs) {
    const tr = realNow();
    let run: RowRun;
    try {
      run = await runRow(spec, { bx, by, ...pos }, args.headings, args.frames, objects, live?.headings ?? null);
    } catch (err) {
      const msg = (err as Error).message;
      if (/inside interior cell/.test(msg)) { console.error(`[draw-census] ${msg}`); return 5; }
      throw err;
    }
    rows.push(run.row); feetY = run.feetY;
    console.error(`[draw-census] ${spec.id}: ${Math.round(realNow() - tr)} ms, rss ${Math.round(process.memoryUsage().rss / 1048576)} MB`);
  }

  const commit = git(['rev-parse', 'HEAD']);
  const result: CensusResult = {
    schema: DRAW_CENSUS_SCHEMA, tool: 'draw-census', label: args.label ?? `census-${commit.slice(0, 8)}`, generatedAt: new Date().toISOString(),
    commit, spot: { landblock: spotName(args.spot), x: pos.x, z: pos.z, feetY: Math.round(feetY * 1000) / 1000 },
    viewport: { width: 1568, height: 775 }, degMul: DEG_MUL, timeOfDay: TIME_OF_DAY, dayGroup: DAY_GROUP,
    headingCount: live ? live.headings.length : args.headings, framesOverride: args.frames, poses: live ? 'recorded' : 'rig', serverObjects,
    notModeled: notModeled(serverObjects, whyNoObjects), calibration: calibrationInfo(args.spot), rows,
  };
  mkdirSync(OUT_DIR, { recursive: true });
  const outPath = join(OUT_DIR, `${result.label}.json`);
  writeFileSync(outPath, JSON.stringify(result, null, 1) + '\n');
  for (const r of rows) log(table(r) + '\n');
  log(`[draw-census] presets: ${rows.map((r) => `${r.id} mean ${r.totals.meanDraws}`).join('; ')}`);
  if (!serverObjects.modeled) log(`[draw-census] NOTE server objects not modeled (${whyNoObjects})`);
  if (result.calibration?.warn) log(`[draw-census] WARNING ${result.calibration.warn}`);
  else if (!result.calibration) log('[draw-census] NOTE no calibration recorded for this spot: estimated ms are uncalibrated and the mirrored wiring is unverified against a live page');
  log(`[draw-census] wrote ${outPath.slice(REPO.length + 1)} in ${Math.round(realNow() - t0)} ms`);

  const baselinePath = join(FIXTURE_DIR, `baseline-${fixtureBase(args.spot)}.json`);
  if (live) {
    const cal: CalibrationRow[] = rows[0].headings.map((h, i) => compareCalibrationHeading(h.heading, live!.headings[i].buckets, h.buckets));
    for (const c of cal) {
      log(`h${c.heading} total live ${c.total.live} census ${c.total.census} ${c.total.ok ? 'ok' : 'OUT'}`);
      for (const b of c.buckets) if (b.ok !== null) log(`   ${b.bucket.padEnd(28)} live ${String(b.live).padStart(7)} census ${String(b.census).padStart(7)} ${b.ok ? 'ok' : 'OUT'}`);
    }
    const pass = calibrationPasses(cal);
    log(`[draw-census] calibration ${pass ? 'PASSED' : 'FAILED'} (total within 5%; buckets of >= 20 draws within 10% or 5 draws)`);
    if (pass) {
      mkdirSync(FIXTURE_DIR, { recursive: true });
      const rec: CalibrationRecord = { liveLabel: live.label, liveCommit: live.commit, recordedAt: live.recordedAt, censusCommit: commit, passed: true };
      writeFileSync(join(FIXTURE_DIR, `calibration-${fixtureBase(args.spot)}.json`), JSON.stringify(rec, null, 1) + '\n');
      log(`[draw-census] wrote tests/fixtures/draw-census/calibration-${fixtureBase(args.spot)}.json`);
    }
    return pass ? 0 : 4;
  }
  if (args.updateBaseline) {
    mkdirSync(FIXTURE_DIR, { recursive: true });
    writeFileSync(baselinePath, JSON.stringify({ ...result, label: 'baseline', generatedAt: '' }, null, 1) + '\n');
    log(`[draw-census] wrote ${baselinePath.slice(REPO.length + 1)}`);
  }
  if (args.check) {
    if (!existsSync(baselinePath)) { console.error(`[draw-census] no baseline ${baselinePath.slice(REPO.length + 1)}: run --update-baseline first`); return 3; }
    const base = JSON.parse(readFileSync(baselinePath, 'utf8')) as CensusResult;
    const cmp = compareCensus(base, result);
    const text = formatRatchet(cmp);
    if (text) log(text);
    if (cmp.verdict === 'same' && !cmp.mismatch.length) log('[draw-census] check: identical to baseline');
    else if (checkExitCode(cmp) === 0) log('[draw-census] check: improved, run --update-baseline');
    else log(`[draw-census] check FAILED: ${cmp.rises.length} rise(s)${cmp.mismatch.length ? ', setup mismatch' : ''}`);
    return checkExitCode(cmp);
  }
  return 0;
}

if (process.argv[1]?.endsWith('draw-census.ts')) {
  main().then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
}
