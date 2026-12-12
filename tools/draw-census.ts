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
 *       [--no-server-objects] [--object-batch] [--far-lod] [--no-doorway-flood] [--check | --update-baseline] [--label L] [--calibrate <live.json>] [--acgl2]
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
 *   --no-doorway-flood  run with the doorway flood OFF (dreamweave/world/doorwayFlood.ts, mirrored in tools/lib/draw-census/frame.ts). The flood is ON by default in the DreamWeave
 *                      edition (owner ruling 2026-12-06), so the census runs it unless told otherwise: the doorway cull tests each room against the rectangles of the retail portal
 *                      walk through its own doorway. `--no-doorway-flood` is the explicit-off path, with its own baseline (baseline-<spot>-floodoff.json), so both paths stay checked.
 *                      `--doorway-flood` is the default and is accepted so old command lines keep working. The two occlusion rules (doorclose, doorwayquery) are not modeled here:
 *                      rule 2 needs a GPU occlusion query and rule 1 the live door state (ServerObjectManager.collectDoors), so the census baseline is the default as far as Node can run it.
 *                      With --calibrate the flood defaults OFF (the committed live recording predates the default); pass --doorway-flood to compare a recording of a flood-on page.
 *   --no-overlay-array  run with the terrain overlay texture-array merge OFF (dreamweave/perf/overlayArray.ts: on by default in the DreamWeave edition, so the census runs it unless told otherwise;
 *                      with --calibrate it defaults off, the committed recording predating the default; `--overlay-array` turns it on there). Counts differ from the baseline by design:
 *                      it excludes --check and --update-baseline (exit 2)
 *   --no-terrain-cull  run with the terrain pools' frustum culling OFF (dreamweave/perf/terrainCull.ts: on by default in the DreamWeave edition, so the census runs it unless told otherwise;
 *                      with --calibrate it defaults off, the committed recording predating the default; `--terrain-cull` turns it on there). Counts differ from the baseline by design:
 *                      it excludes --check and --update-baseline (exit 2)
 *   --no-doorway-planes  run with the doorway planes stage OFF (dreamweave/world/portalViews.ts, mirrored in tools/lib/draw-census/frame.ts: on by default in the DreamWeave edition since PR #312, so the
 *                      census runs it unless told otherwise; with --calibrate it defaults off, the committed recording predating the default; `--doorway-planes` turns it on there).
 *                      Counts differ from the baseline by design: it excludes --check and --update-baseline (exit 2)
 *   --no-far-interior  run with the far-interior rule OFF (dreamweave/world/farBuildingInterior.ts, mirrored in tools/lib/draw-census/frame.ts: on by default in the DreamWeave edition, so the
 *                      census runs it unless told otherwise; with --calibrate it defaults off, the committed recording predating the rule; `--far-interior` turns it on there). Counts differ from
 *                      the baseline by design: it excludes --check and --update-baseline (exit 2)
 *   --far-lod          apply each tier's far-terrain LOD scheme (TIER_ROWS farTerrainDetail: Medium and High draw more terrain pools than Retail's bands; Classic and Low stay retail).
 *                      Off by default so the committed baselines stay the retail-bands counts; it changes the counts by design: it excludes --check and --update-baseline (exit 2)
 *   --object-batch     install the object batch (dreamweave/perf/objectBatch, on by default in the DreamWeave edition) on the replayed server objects,
 *                      to count the draws it would save. Counts differ from the baseline by design: it excludes --check,
 *                      --update-baseline and --calibrate (exit 2)
 *   --check            compare with tests/fixtures/draw-census/baseline-<spot>.json (baseline-<spot>-floodoff.json with --no-doorway-flood); exit 3 on any rise
 *   --update-baseline  write the run as that baseline (the flood-off path writes baseline-<spot>-floodoff.json)
 *   --calibrate F      replay a live recording (tools/draw-census-live.ts) at its recorded camera poses and
 *                      compare per heading and bucket; exit 4 when it is outside tolerance. Named exceptions
 *                      (one heading and bucket each, with the difference granted and a reason) are read from
 *                      tests/fixtures/draw-census/calibration-allow-<spot>.json; an excepted pair still fails
 *                      past 2x its granted difference, and one back in tolerance prints that it can be dropped.
 *                      An entry granted at a gap over max(25% of its live, 10 draws), or whose live value the
 *                      run no longer matches within the bucket tolerance, is refused and fails the calibration
 *   --no-write         with --calibrate: verify only, never write the calibration record
 *   --acgl2            also run what @ac/acgl2 (the three-free renderer) draws for each row: after the three.js row is measured, its streamed landblocks are loaded into an Acgl2
 *                      over the recording fake context (tests/_harness/acgl2FakeGl.ts) and one frame is run per heading at the camera the three.js census used. Prints draws, GL calls,
 *                      program switches, texture binds, triangles, parts tested and drawn and the per-pipeline-kind draws next to the three.js draws, and writes
 *                      verification/perf/draw-census/<label>-acgl2.json. With --acgl2, --check and --update-baseline act on the acgl2 result ONLY, against
 *                      tests/fixtures/draw-census/baseline-<spot>-acgl2.json (the three.js baselines are untouched; check those with the plain --check). Excludes --calibrate.
 *                      The two are NOT like-for-like (three sums every pass, acgl2 is one scene pass and one record per batch; acgl2 places no server objects): the not-modeled list is printed with the run.
 *                      Blocks load nearest-first; a row that requests more than the world's MAX_BLOCKS drops the farthest and is refused by --check / --update-baseline
 *   --label L          run output name: verification/perf/draw-census/<L>.json (default census-<sha8>)
 *
 * Exit codes: 0 ok; 2 bad arguments or missing dats; 3 --check found a rise or a setup mismatch (with --acgl2, also a row that dropped blocks);
 * 4 --calibrate outside tolerance; 5 a budget refusal (spot inside a cell); 6 --acgl2 --update-baseline refused because a row dropped blocks.
 * Determinism: two runs on one commit write byte-identical JSON apart from `label` and `generatedAt`.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  calibrationAgeGitArgs, calibrationAgeWarn, calibrationSince, CENSUS_FRAME_COUNTS, CENSUS_PRESETS, CALIBRATION_STALE_COMMITS, DAT_HEAD_BYTES, applyCalibrationAllow, calibrationNotes, calibrationPassesWithAllow, calibrationRowSpec, defaultCensusFrames, effectGaps, tierConfigRows, DRAW_CENSUS_SCHEMA, RATCHET_LDD, censusRows, checkExitCode, compareCalibrationHeading,
  compareCensus, createVirtualClock, formatRatchet, headingSector, headingYaw, matrixWalkVisits, measureFrame, rowEstimate, rowTotals,
  type CalibrationAllow, type CalibrationRow, type CensusPreset, type CensusResult, type CensusRowSpec, type DatIdentity, type HeadingResult, type LiveRecording, type RowResult,
} from './lib/draw-census-lib.js';
// The acgl2 lib (and with it any acgl2 module) is imported only when --acgl2 runs, so the three.js census never depends on acgl2 code.
import type { Acgl2CensusResult, Acgl2RowResult } from './lib/draw-census-acgl2-lib.js';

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
/** `--object-batch`: set by run() before the rows. */
let censusObjectBatch = false;
/** The flood's state for the rows (the default is on; `--no-doorway-flood` and a plain `--calibrate` turn it off): set by run() before the rows. */
let censusDoorwayFlood = true;
let censusTerrainCull = true;
let censusOverlayArray = false;
/** `--far-lod`: set by run() before the rows. */
let censusFarLod = false;
let censusDoorwayPlanes = true;
/** The far-interior rule's state for the rows (default on; `--no-far-interior` and a plain `--calibrate` turn it off): set by run() before the rows. */
let censusFarInterior = true;
/** `--acgl2`: set by run() before the rows. */
let censusAcgl2 = false;

export type { LiveRecording } from './lib/draw-census-lib.js';

interface Args {
  spot: number; headings: number; frames: number | null; presets: CensusPreset[]; ldd: number; serverObjects: boolean;
  pos: { x: number; y: number } | null;
  check: boolean; updateBaseline: boolean; label: string | null; calibrate: string | null; noWrite: boolean; objectBatch: boolean; farLod: boolean; doorwayFlood: boolean | null; terrainCull: boolean | null; doorwayPlanes: boolean | null; overlayArray: boolean | null; farInterior: boolean | null; acgl2: boolean;
}

function usage(msg: string): never {
  console.error(`[draw-census] ${msg}`);
  console.error('usage: npx tsx tools/draw-census.ts [0xXXYY] [--headings N] [--preset all|classic|low|medium|high] [--ldd N] [--no-server-objects] [--no-doorway-flood] [--check|--update-baseline] [--label L] [--acgl2] [--calibrate live.json [--no-write]]');
  process.exit(2);
}

export function parseArgs(argv: string[]): Args {
  const a: Args = { spot: 0xa9b4, headings: 12, frames: null, presets: [...CENSUS_PRESETS], ldd: RATCHET_LDD, serverObjects: true, pos: null, check: false, updateBaseline: false, label: null, calibrate: null, noWrite: false, objectBatch: false, farLod: false, doorwayFlood: null, terrainCull: null, doorwayPlanes: null, overlayArray: null, farInterior: null, acgl2: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = (): string => { const v = argv[++i]; if (v === undefined) usage(`${k} needs a value`); return v; };
    if (/^0x[0-9a-f]{4}$/i.test(k)) a.spot = parseInt(k, 16);
    else if (k === '--headings') { a.headings = Number(val()); if (!Number.isInteger(a.headings) || a.headings < 1 || a.headings > 72) usage('--headings must be 1..72'); }
    else if (k === '--frames') { const f = Number(val()); if (!(CENSUS_FRAME_COUNTS as readonly number[]).includes(f)) usage(`--frames must be one of ${CENSUS_FRAME_COUNTS.join(', ')}`); a.frames = f; }
    else if (k === '--preset') { const p = val(); if (p === 'all') a.presets = [...CENSUS_PRESETS]; else if ((CENSUS_PRESETS as readonly string[]).includes(p)) a.presets = [p as CensusPreset]; else usage(`unknown preset ${p}`); }
    else if (k === '--ldd') { a.ldd = Number(val()); if (!Number.isInteger(a.ldd) || a.ldd < 1 || a.ldd > 25) usage('--ldd must be 1..25'); }
    else if (k === '--no-server-objects') a.serverObjects = false;
    else if (k === '--pos') { const m = /^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/.exec(val()); if (!m || Number(m[1]) >= 192 || Number(m[2]) >= 192) usage('--pos must be X,Y landblock-local metres (0..192), e.g. 132,180'); a.pos = { x: Number(m[1]), y: Number(m[2]) }; }
    else if (k === '--object-batch') a.objectBatch = true;
    else if (k === '--far-lod') a.farLod = true;
    else if (k === '--doorway-flood') a.doorwayFlood = true;
    else if (k === '--no-doorway-flood') a.doorwayFlood = false;
    else if (k === '--terrain-cull') a.terrainCull = true;
    else if (k === '--no-terrain-cull') a.terrainCull = false;
    else if (k === '--overlay-array') a.overlayArray = true;
    else if (k === '--no-overlay-array') a.overlayArray = false;
    else if (k === '--doorway-planes') a.doorwayPlanes = true;
    else if (k === '--no-doorway-planes') a.doorwayPlanes = false;
    else if (k === '--far-interior') a.farInterior = true;
    else if (k === '--no-far-interior') a.farInterior = false;
    else if (k === '--acgl2') a.acgl2 = true;
    else if (k === '--check') a.check = true;
    else if (k === '--update-baseline') a.updateBaseline = true;
    else if (k === '--label') { a.label = val(); if (!/^[A-Za-z0-9_.-]+$/.test(a.label)) usage('--label: letters, digits, _ . - only'); }
    else if (k === '--calibrate') a.calibrate = val();
    else if (k === '--no-write') a.noWrite = true;
    else usage(`unknown argument ${k}`);
  }
  if (a.check && a.updateBaseline) usage('--check and --update-baseline exclude each other');
  if (a.pos && (a.check || a.updateBaseline || a.calibrate)) usage('--pos excludes --check, --update-baseline and --calibrate (their baselines are parked at the spot centre)');
  if (a.calibrate && (a.check || a.updateBaseline)) usage('--calibrate runs alone');
  if (a.acgl2 && a.calibrate) usage('--acgl2 has no live recording to calibrate against: it cannot be combined with --calibrate');
  if (a.noWrite && !a.calibrate) usage('--no-write applies to --calibrate only');
  if (a.objectBatch && (a.check || a.updateBaseline || a.calibrate)) usage('--object-batch changes the counts by design: it cannot be combined with --check, --update-baseline or --calibrate');
  if (a.farLod && (a.check || a.updateBaseline)) usage('--far-lod changes the counts by design: it cannot be combined with --check or --update-baseline');
  if (a.terrainCull === false && (a.check || a.updateBaseline)) usage('--no-terrain-cull changes the counts by design: it cannot be combined with --check or --update-baseline');
  if (a.overlayArray === false && (a.check || a.updateBaseline)) usage('--no-overlay-array changes the counts by design: it cannot be combined with --check or --update-baseline');
  if (a.doorwayPlanes === false && (a.check || a.updateBaseline)) usage('--no-doorway-planes changes the counts by design: it cannot be combined with --check or --update-baseline');
  if (a.farInterior === false && (a.check || a.updateBaseline)) usage('--no-far-interior changes the counts by design: it cannot be combined with --check or --update-baseline');
  return a;
}

function git(args: string[]): string {
  try { return execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

const spotName = (spot: number): string => `0x${spot.toString(16).padStart(4, '0')}`;
const fixtureBase = (spot: number): string => spot.toString(16).padStart(4, '0');

/** What the census never sees (route these to live runs). */
function notModeled(serverObjects: CensusResult['serverObjects'], why: string | null, gaps: readonly string[]): string[] {
  return [
    ...gaps,
    ...(serverObjects.modeled
      ? ['server objects stand in their CreateObject pose: no animation, movement, spawning, or later appearance updates; object maintenance (cells leaving the world) is not run']
      : [`server objects (${why})`]),
    'the player figure and its wielded items',
    'doorway occlusion rules 1 (closed doors) and 2 (hidden doorways): on by default in the page, not modeled here (the doorway flood is; see --no-doorway-flood)',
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
interface CalibrationRecord { liveLabel: string; liveCommit: string; recordedAt: string; calibratedAt?: string; censusCommit: string; passed: boolean; preset: CensusPreset; ldd: number; exceptions: CalibrationAllow[] }

/**
 * The spot's calibration record, aged by the commits on HEAD since it was taken (by time: calibrationAgeGitArgs)
 * that touch the renderer or the census (CALIBRATION_AGE_PATHS). It validated one preset at one draw distance; other
 * rows are not calibrated.
 */
function calibrationInfo(spot: number): CensusResult['calibration'] {
  const path = join(FIXTURE_DIR, `calibration-${fixtureBase(spot)}.json`);
  if (!existsSync(path)) return null;
  const c = JSON.parse(readFileSync(path, 'utf8')) as CalibrationRecord;
  const since = calibrationSince(c);
  const count = since === null ? '' : git(calibrationAgeGitArgs(since));
  const age = count === '' || !Number.isFinite(Number(count)) ? null : Number(count);
  return { file: `tests/fixtures/draw-census/calibration-${fixtureBase(spot)}.json`, recordedAtCommit: c.censusCommit, since, ageCommits: since === null ? null : age, preset: c.preset, ldd: c.ldd, warn: calibrationAgeWarn(age, since) };
}

/** Size and a hash of the first DAT_HEAD_BYTES of a dat file (the dat symlink is followed). */
function datIdentity(path: string): DatIdentity {
  const bytes = statSync(path).size;
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(Math.min(DAT_HEAD_BYTES, bytes));
    readSync(fd, buf, 0, buf.length, 0);
    return { file: basename(path), bytes, headSha256: createHash('sha256').update(buf).digest('hex') };
  } finally { closeSync(fd); }
}

interface RowRun { row: RowResult; feetY: number; gaps: string[]; acgl2: Acgl2RowResult | null }
let datsCache: import('./lib/draw-census/world.js').Dats | null = null;

/**
 * Build one row's world, stream it, install the gfx preset, replay server objects, and measure each heading.
 * `poses` overrides the rig camera with recorded ones (calibration).
 */
async function runRow(spec: CensusRowSpec, spot: { bx: number; by: number; x: number; z: number }, headings: number, framesOverride: number | null,
  objects: ObjectsFixture | null, recorded: LiveRecording['headings'] | null): Promise<RowRun> {
  const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
  const { assembleCensusWorld, openCensusDats, installCensusGfx } = await import('./lib/draw-census/world.js');
  const { afterDraw, frameStep, placeCamera, streamSettled, terrainHeightAt } = await import('./lib/draw-census/frame.js');
  const config = spec.config ?? tierConfigRows(TIER_ROWS[spec.preset] as Record<string, unknown>);
  const frames = framesOverride ?? defaultCensusFrames(spec.preset);
  // A fresh virtual clock per row: every wall-time budget in the shipped code reads it (determinism), and a row
  // never depends on how long the rows before it ran.
  const clock = createVirtualClock();
  clock.install();
  let gfx: ReturnType<typeof installCensusGfx> | null = null;
  try {
    // The dats are opened once per process (read-only file data; their parsed-file caches are pure).
    datsCache ??= openCensusDats();
    const world = assembleCensusWorld(datsCache, {
      blockX: spot.bx, blockY: spot.by, ldd: spec.ldd, degMul: DEG_MUL, timeOfDay: TIME_OF_DAY, dayGroup: DAY_GROUP,
      degrade: { degradeDistance: config.degradeDistance, adaptiveDegradeBias: config.adaptiveDegradeBias, adaptiveDegrade: config.adaptiveDegrade },
      buildingDetailTextures: config.buildingDetailTextures, terrainCull: censusTerrainCull, overlayArray: censusOverlayArray,
    });
    // `--far-lod`: the tier's far-terrain LOD scheme, as main.ts applies it (the Classic preset stays on retail's bands); before the first stream.
    if (censusFarLod) {
      const { effectiveFarLodScheme } = await import('../packages/renderer/src/terrain/farLod.js');
      world.terrainRenderer.setFarLodScheme(effectiveFarLodScheme(spec.preset !== 'classic', TIER_ROWS[spec.preset].farTerrainDetail));
    }
    streamSettled(world, spot.x, spot.z, 0);
    const feetY = terrainHeightAt(world, spot.x, spot.z);
    let som: InstanceType<typeof import('../packages/renderer/src/world/ServerObjectManager.js').ServerObjectManager> | null = null;
    if (objects) {
      const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');
      // The census runs in no edition, so it states what the DreamWeave edition ships: never-drawn placeholder parts stay out of
      // the graph (?elideparts=, models/ElidedParts.ts). DRAW_CENSUS_ELIDE_PARTS=0 builds them, for an A/B of the node visits.
      const { setElidePartsOverride } = await import('../packages/renderer/src/dreamweave/perf/perfSwitch.js');
      setElidePartsOverride(process.env.DRAW_CENSUS_ELIDE_PARTS !== '0');
      const m = new ServerObjectManager(world.setupModelRenderer, world.appearanceManager, world.sceneManager.scene);
      m.setPortalDb(world.dats.portalDb);
      for (const o of objects.objects) m.createObject(o as never);
      som = m;
    }
    gfx = installCensusGfx(world, spec.preset, () => som);
    if (censusObjectBatch && som) {
      // The spike's hook, as main.ts installs it (DreamWeave default on): runs in SceneManager.render before the frame hook.
      const { installObjectBatch } = await import('../packages/renderer/src/dreamweave/perf/objectBatch/index.js');
      const objects = som;
      installObjectBatch(world.sceneManager, () => objects.getAllObjects().values());
    }
    const st = { playerX: spot.x, playerZ: spot.z, feetY, surfaceCellId: 0, objects: som, ...(censusDoorwayFlood ? { doorwayFlood: 'on' as const } : { doorwayFlood: 'off' as const }), doorwayPlanes: censusDoorwayPlanes ? 'on' as const : 'off' as const, farInterior: censusFarInterior };
    // Enhanced water builds its flow field from the terrain over many frames under a budget; a parked live player
    // has it complete. The game's own `waterFieldSync` debug switch drains it synchronously (water/index.ts).
    if (spec.preset !== 'classic') gfx.set('waterFieldSync', true);
    const first = recorded?.[0];
    placeCamera(world, first ? { kind: 'recorded', x: spot.x, z: spot.z, feetY, matrixWorld: first.matrixWorld, projectionMatrix: first.projectionMatrix } : { kind: 'rig', x: spot.x, z: spot.z, yaw: 0 }, feetY);
    const step = (): void => { clock.advance(FRAME_MS); frameStep(world, st, FRAME_MS / 1000); world.sceneManager.render(); afterDraw(world); };
    for (let i = 0; i < SETTLE_FRAMES; i++) step();
    const out: HeadingResult[] = [];
    const poses: import('./lib/draw-census/acgl2.js').CapturedPose[] = [];
    const { capturePose, runAcgl2Row } = censusAcgl2 ? await import('./lib/draw-census/acgl2.js') : ({} as Partial<typeof import('./lib/draw-census/acgl2.js')>);
    const n = recorded ? recorded.length : headings;
    for (let k = 0; k < n; k++) {
      const rec = recorded?.[k];
      const yaw = rec ? rec.yaw : headingYaw(k, headings);
      placeCamera(world, rec ? { kind: 'recorded', x: spot.x, z: spot.z, feetY, matrixWorld: rec.matrixWorld, projectionMatrix: rec.projectionMatrix } : { kind: 'rig', x: spot.x, z: spot.z, yaw }, feetY);
      const fc = await measureFrame(world.renderer, step, frames);
      if (capturePose) poses.push(capturePose(world, k, yaw));
      // Per heading: with server objects the walk changes with the heading (env-cell objects follow their cells).
      out.push({ heading: rec ? rec.heading : k, yaw: Math.round(yaw * 1e6) / 1e6, sector: headingSector(yaw), ...fc, matrixWalk: matrixWalkVisits(world.sceneManager.scene) });
    }
    const gaps = effectGaps(spec.id, gfx.effects, gfx.info());
    const totals = rowTotals(out);
    const acgl2 = runAcgl2Row ? runAcgl2Row(world, spec, poses, DEG_MUL, config.degradeDistance, totals.meanPasses) : null;
    return {
      row: { id: spec.id, preset: spec.preset, ldd: spec.ldd, ratchet: spec.ratchet, framesPerHeading: frames, config, effects: gfx.effects, headings: out, totals, estimate: rowEstimate(totals.meanDraws) },
      feetY, gaps, acgl2,
    };
  } finally {
    gfx?.installation.uninstall();
    clock.uninstall();
  }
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
  // The builders log to the console (sky day group, detail texturing): keep stdout for the census.
  const log = console.log.bind(console);
  console.log = () => {};
  try { return await run(args, log); } finally { console.log = log; }
}

async function run(args: Args, log: (...a: unknown[]) => void): Promise<number> {
  censusObjectBatch = args.objectBatch;
  censusFarLod = args.farLod;
  censusAcgl2 = args.acgl2;
  // An unset flood follows the edition's default (on); a calibration run defaults it off, the committed recording being of a page that predates the default.
  censusDoorwayFlood = args.doorwayFlood ?? !args.calibrate;
  // The terrain pools cull against the frustum by default (dreamweave/perf/terrainCull.ts); a calibration run defaults it off, the committed recording being of a page that predates it.
  censusTerrainCull = args.terrainCull ?? !args.calibrate;
  // The overlay pool folds its buckets into texture-array draws by default (dreamweave/perf/overlayArray.ts); a calibration run defaults it off, the committed recording being of a page that predates it.
  censusOverlayArray = args.overlayArray ?? !args.calibrate;
  // The doorway planes stage runs by default (dreamweave/world/portalViews.ts); a calibration run defaults it off, the committed recording being of a page that predates it.
  censusDoorwayPlanes = args.doorwayPlanes ?? !args.calibrate;
  // The far-interior rule runs by default (dreamweave/world/farBuildingInterior.ts); a calibration run defaults it off, the committed recording being of a page that predates it.
  censusFarInterior = args.farInterior ?? !args.calibrate;
  const t0 = realNow();
  const bx = (args.spot >> 8) & 0xff, by = args.spot & 0xff;
  let pos = args.spot === 0xa9b4 ? PARK_A9B4 : { x: bx * 192 + 96, z: by * 192 + 96 };
  if (args.pos) pos = { x: bx * 192 + args.pos.x, z: by * 192 + args.pos.y };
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
  let specs: CensusRowSpec[];
  try {
    specs = live ? [calibrationRowSpec(live)] : censusRows(args.presets, (p) => TIER_ROWS[p].landscapeDrawDistance as number, args.ldd);
  } catch (err) { console.error(`[draw-census] ${(err as Error).message}`); return 2; }
  const rows: RowResult[] = [];
  const acgl2Rows: Acgl2RowResult[] = [];
  const gaps: string[] = [];
  let feetY = 0;
  for (const spec of specs) {
    const tr = realNow();
    let rr: RowRun;
    try {
      rr = await runRow(spec, { bx, by, ...pos }, args.headings, args.frames, objects, live?.headings ?? null);
    } catch (err) {
      const msg = (err as Error).message;
      if (/inside interior cell/.test(msg)) { console.error(`[draw-census] ${msg}`); return 5; }
      throw err;
    }
    if (rr.acgl2) acgl2Rows.push(rr.acgl2);
    rows.push(rr.row); feetY = rr.feetY; gaps.push(...rr.gaps);
    console.error(`[draw-census] ${spec.id}: ${Math.round(realNow() - tr)} ms, rss ${Math.round(process.memoryUsage().rss / 1048576)} MB`);
  }

  const commit = git(['rev-parse', 'HEAD']);
  const result: CensusResult = {
    schema: DRAW_CENSUS_SCHEMA, tool: 'draw-census', label: args.label ?? `census-${commit.slice(0, 8)}`, generatedAt: new Date().toISOString(),
    commit, dats: { portal: datIdentity(join(REPO, 'dat', 'client_portal.dat')), cell: datIdentity(join(REPO, 'dat', 'client_cell_1.dat')) },
    spot: { landblock: spotName(args.spot), x: pos.x, z: pos.z, feetY: Math.round(feetY * 1000) / 1000 },
    viewport: { width: 1568, height: 775 }, degMul: DEG_MUL, timeOfDay: TIME_OF_DAY, dayGroup: DAY_GROUP,
    headingCount: live ? live.headings.length : args.headings, framesOverride: args.frames, poses: live ? 'recorded' : 'rig', doorwayFlood: censusDoorwayFlood ? 'on' : 'off', terrainCull: censusTerrainCull ? 'on' : 'off', overlayArray: censusOverlayArray ? 'on' : 'off', doorwayPlanes: censusDoorwayPlanes ? 'on' : 'off', farInterior: censusFarInterior ? 'on' : 'off', serverObjects,
    notModeled: notModeled(serverObjects, whyNoObjects, gaps), calibration: calibrationInfo(args.spot), rows,
  };
  mkdirSync(OUT_DIR, { recursive: true });
  const outPath = join(OUT_DIR, `${result.label}.json`);
  writeFileSync(outPath, JSON.stringify(result, null, 1) + '\n');
  for (const r of rows) log(table(r) + '\n');
  log(`[draw-census] presets: ${rows.map((r) => `${r.id} mean ${r.totals.meanDraws}`).join('; ')}`);
  if (!serverObjects.modeled) log(`[draw-census] NOTE server objects not modeled (${whyNoObjects})`);
  if (result.calibration?.warn) log(`[draw-census] WARNING ${result.calibration.warn}`);
  for (const n of calibrationNotes(result.calibration, rows)) log(`[draw-census] NOTE ${n}`);
  log(`[draw-census] wrote ${outPath.slice(REPO.length + 1)} in ${Math.round(realNow() - t0)} ms`);

  if (args.acgl2) {
    const { ACGL2_CENSUS_SCHEMA, ACGL2_NOT_MODELED, acgl2CheckExitCode, acgl2DroppedRows, acgl2Table, compareAcgl2Census, formatAcgl2Ratchet } = await import('./lib/draw-census-acgl2-lib.js');
    const a2: Acgl2CensusResult = {
      schema: ACGL2_CENSUS_SCHEMA, tool: 'draw-census-acgl2', label: `${result.label}-acgl2`, generatedAt: result.generatedAt, commit, dats: result.dats, spot: result.spot,
      degMul: DEG_MUL, headingCount: args.headings, notModeled: [...ACGL2_NOT_MODELED], rows: acgl2Rows,
    };
    const a2Path = join(OUT_DIR, `${a2.label}.json`);
    writeFileSync(a2Path, JSON.stringify(a2, null, 1) + '\n');
    for (const r of acgl2Rows) {
      const three = rows.find((x) => x.id === r.id)!;
      log(acgl2Table(r, three.headings.map((h) => h.draws), three.totals.meanDraws) + '\n');
    }
    log(`[draw-census] acgl2: ${acgl2Rows.map((r) => `${r.id} mean ${r.totals.meanDraws} (three ${rows.find((x) => x.id === r.id)!.totals.meanDraws})`).join('; ')}`);
    log(`[draw-census] wrote ${a2Path.slice(REPO.length + 1)}`);
    for (const n of ACGL2_NOT_MODELED) log(`[draw-census] NOT MODELED ${n}`);
    const dropped = acgl2DroppedRows(acgl2Rows);
    for (const d of dropped) log(`[draw-census] WARNING TRUNCATED ${d}: the row is a partial world, its counts are not comparable`);
    if (args.check || args.updateBaseline) log(`[draw-census] NOTE three.js baseline NOT checked/updated (--acgl2 acts on baseline-${fixtureBase(args.spot)}-acgl2.json only; run the plain --check for the three.js baseline)`);
    if (args.updateBaseline && dropped.length) { console.error('[draw-census] refusing --update-baseline: a row dropped blocks (acgl2 MAX_BLOCKS), so its counts would pin a partial world'); return 6; }
    const a2Base = join(FIXTURE_DIR, `baseline-${fixtureBase(args.spot)}-acgl2.json`);
    if (args.updateBaseline) {
      mkdirSync(FIXTURE_DIR, { recursive: true });
      writeFileSync(a2Base, JSON.stringify({ ...a2, label: 'baseline', generatedAt: '' }, null, 1) + '\n');
      log(`[draw-census] wrote ${a2Base.slice(REPO.length + 1)}`);
    }
    if (args.check) {
      if (!existsSync(a2Base)) { console.error(`[draw-census] no baseline ${a2Base.slice(REPO.length + 1)}: run --update-baseline --acgl2 first`); return 3; }
      const cmp = compareAcgl2Census(JSON.parse(readFileSync(a2Base, 'utf8')) as Acgl2CensusResult, a2);
      const text = formatAcgl2Ratchet(cmp);
      if (text) log(text);
      if (cmp.verdict === 'same' && !cmp.mismatch.length) log('[draw-census] check --acgl2: identical to baseline');
      else if (acgl2CheckExitCode(cmp) === 0) log('[draw-census] check --acgl2: improved, run --update-baseline --acgl2');
      else log(`[draw-census] check --acgl2 FAILED: ${cmp.rises.length} rise(s)${cmp.mismatch.length ? ', setup mismatch' : ''}`);
      return acgl2CheckExitCode(cmp);
    }
    // The three.js baselines are not touched by an --acgl2 run (check them with the plain --check).
    return 0;
  }

  const baselinePath = join(FIXTURE_DIR, `baseline-${fixtureBase(args.spot)}${censusDoorwayFlood ? '' : '-floodoff'}.json`);
  if (live) {
    const raw: CalibrationRow[] = rows[0].headings.map((h, i) => compareCalibrationHeading(h.heading, live!.headings[i].buckets, h.buckets));
    // Named exceptions (committed, one heading and bucket each): nothing else is loosened.
    const allowPath = join(FIXTURE_DIR, `calibration-allow-${fixtureBase(args.spot)}.json`);
    const allows: CalibrationAllow[] = existsSync(allowPath) ? (JSON.parse(readFileSync(allowPath, 'utf8')) as { allow: CalibrationAllow[] }).allow : [];
    const allowed = applyCalibrationAllow(raw, allows);
    const { rows: cal, applied, notes, errors } = allowed;
    for (const c of cal) {
      log(`h${c.heading} total live ${c.total.live} census ${c.total.census} ${c.total.ok ? 'ok' : 'OUT'}`);
      for (const b of c.buckets) if (b.ok !== null) log(`   ${b.bucket.padEnd(28)} live ${String(b.live).padStart(7)} census ${String(b.census).padStart(7)} ${b.allowed ? `ALLOWED (${b.allowed})` : b.ok ? 'ok' : 'OUT'}`);
    }
    for (const n of notes) log(`[draw-census] NOTE ${n}`);
    for (const e of errors) log(`[draw-census] EXCEPTION REFUSED ${e}`);
    const pass = calibrationPassesWithAllow(allowed);
    log(`[draw-census] calibration ${pass ? 'PASSED' : 'FAILED'} (total within 5%; buckets of >= 20 draws within 10% or 5 draws)`);
    if (pass && args.noWrite) log('[draw-census] --no-write: calibration record not written');
    else if (pass) {
      mkdirSync(FIXTURE_DIR, { recursive: true });
      const rec: CalibrationRecord = { liveLabel: live.label, liveCommit: live.commit, recordedAt: live.recordedAt, calibratedAt: new Date().toISOString(), censusCommit: commit, passed: true, preset: live.preset, ldd: live.ldd,
        exceptions: applied.map((a) => { const b = cal.find((r) => r.heading === a.heading)!.buckets.find((x) => x.bucket === a.bucket)!; return { heading: a.heading, bucket: a.bucket, live: b.live, census: b.census, reason: a.reason }; }) };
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
