/**
 * visibility-sweep - across hundreds of camera poses, which draws contribute zero pixels to the FINAL image, and why.
 *
 *   AC_ATTACH=http://127.0.0.1:9358 AC_BASE=http://127.0.0.1:3231/ npx tsx tools/visibility-sweep.ts [--location town-noon]... [--poses 400] [--yaws 8] [--label L] [--attended]
 *   npx tsx tools/visibility-sweep.ts --help
 *
 * Builds on the visibility census (tools/visibility-census.ts, PR #270): the census counts samples at draw time and has no depth pre-pass, so it cannot see a
 * draw that a LATER draw overdraws. The sweep replays each pose's main render through a depth pre-pass and queries each draw against the final depth, names the
 * stage that first reads zero (outside the frustum, under 1 px, rasterises nothing, hidden by terrain, by terrain + buildings, by other objects), and folds
 * hundreds of poses into per-bucket distributions and per-object visibility frequencies. See tools/lib/visibility-sweep-lib.ts for the method and what it does not say.
 *
 * Per location (a perf-lab scenario) it reaches the scenario spot with the scenario's pins (clock and day group frozen), finds walkable positions (towns:
 * terrain slope and collision, road cells preferred; dungeons: cell floors), teleports to each one with the server's @teleloc, and turns the camera to `--yaws`
 * compass headings at the default chase-camera boom and pitch, capturing one pose per yaw in the same page session.
 *
 * Views from INSIDE buildings: 15% of a town location's pose budget is spent in env cells (the centre of each chosen cell at floor height, 8 yaws); those poses are
 * rendered by the client's indoor view (a landscape backdrop pass, then the viewer's cells under their clip rectangles), which the sweep replays pass by pass (see
 * the method notes in tools/lib/visibility-sweep-report.ts). A pass that cannot be replayed faithfully is reported as unjudged with its draw counts, never dropped. Each
 * pose also records draws and triangles per pass and, where EXT_disjoint_timer_query_webgl2 exists, the GPU time per pass; the report ranks the indoor poses by it.
 * A pinned location (PINNED_LOCATIONS: tent-a1a4, the owner's tent at 21.43 FPS) uses its scenario's own teleport as THE position and takes 16 yaws round its heading.
 * The indoor group is judged apart from the outdoor numbers (own trust, own smoke gate); an outdoor abort skips it, an indoor abort never costs the outdoor numbers.
 *
 * Writes <out-dir>/visibility-sweep-<utc>.json and a self-contained .html report beside it.
 *
 * Exit codes (the perf-lab convention): 0 done; 10 preflight skipped; 2 preflight could not decide; 64 bad arguments or unknown scenario; 3 the page or a teleport
 * refused (no renderer, no queries, a location never reached, no frame); 4 the sweep is not trustworthy (a location held fewer than 95% trusted poses; the file is written);
 * 5 the smoke gate aborted a location (5 consecutive untrusted poses: a systematic failure; the file is written with what was captured);
 * 1 an unexpected failure; 75 another tool holds the account.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { EXIT_PREFLIGHT_ERROR, EXIT_PREFLIGHT_SKIP, idleOverrideProblem } from './lib/perf-preflight.ts';
import { liveRunner, preflightPorts, preflightPortsFlag } from './perf-ablate.ts';
import { formatRenderer, readRenderer, type RendererRecord } from './lib/perf-renderer.ts';
import {
  atTeleportTarget, gotoScenarioTask, loadScenario, parseTeleport, readPinsJs, telelocFor, yawForCompass,
  type PerfPage, type PerfScenario, type PinState,
} from './lib/perf-scenario.ts';
import { cameraZoomToJs } from './lib/camera-pins.ts';
import {
  REASON_SRC, SUBSYSTEM_SRC, SWEEP_PAGE_SRC, aggregateSweep, judgeCapture, judgeControls, judgePixel, pixelTolerated, selectPositions, splitPasses, yawHeadings,
  type Candidate, type PixelControls, type ObjectTable, type PoseRecord, type SweepCapture,
} from './lib/visibility-sweep-lib.ts';
import { METHOD_NOTES, TRUSTED_SHARE, applyPopulationBaseline, describeFalseCulls, formatSweepSummary, renderSweepHtml, summarizePose, type GroupResult, type LocationKind, type LocationResult, type PoseSummary, type SweepFile } from './lib/visibility-sweep-report.ts';

export const DEFAULT_OUT_DIR = join(homedir(), 'perf-lab', 'probes');
export const DEFAULT_LOCATIONS = ['town-noon', 'a9b4-census', 'dungeon-1'];
export const DEFAULT_TOWN_POSES = 400;
export const DEFAULT_DUNGEON_POSES = 200;
export const DEFAULT_YAWS = 8;
/** The share of a town location's pose budget spent inside env cells (building interiors), and the yaws taken at each such position. */
export const INDOOR_SHARE = 0.15;
export const INDOOR_YAWS = 8;
/**
 * Pinned locations: a scenario whose own teleport is THE position (no candidate search). The poses are the scenario heading plus these offsets (degrees), every pose
 * indoors. tent-a1a4 is the owner's tent (cell 0x0165 of landblock 0xA1A4, 21.43 FPS with almost nothing in view but one doorway).
 */
export const PINNED_LOCATIONS: Record<string, { offsets: number[] }> = {
  'tent-a1a4': { offsets: [0, 15, -15, 30, -30, 45, -45, 60, -60, 90, -90, 135, -135, 180, 22.5, -22.5] },
};
export const pinnedHeadings = (base: number, offsets: number[]): number[] => offsets.map((o) => Math.round((((base + o) % 360) + 360) % 360 * 100) / 100);
export const EXIT_USAGE = 64;
export const EXIT_REFUSED = 3;
export const EXIT_UNTRUSTED = 4;
/** A location was aborted by the smoke gate: SMOKE_ABORT_POSES consecutive poses failed a control or a fidelity check (a systematic failure, not a flaky pose). The file is still written. */
export const EXIT_ABORTED = 5;
/** Consecutive untrusted poses after which a location is abandoned. */
export const SMOKE_ABORT_POSES = 5;
/** One capture (seven extra renders, queries, pixel controls) is a few hundred ms; this is the page's ceiling before the sweep gives up on a pose. */
export const CAPTURE_TIMEOUT_MS = 90_000;
export const TELEPORT_TIMEOUT_MS = 45_000;
export const POSITION_SETTLE_MS = 2500;

export interface SweepOptions {
  locations: string[];
  poses: number | null;
  yaws: number;
  radius: number | null;
  step: number | null;
  seed: number;
  doorway: 'keep' | 'dry';
  naive: boolean;
  pixel: boolean;
  keepRows: boolean | null;
  label: string | null;
  outDir: string;
  json: boolean;
  attended: boolean;
  params: string[];
  /** A sweep file whose scene population this run must match (F6): a mismatch is footnoted on every location group and logged. */
  baseline?: string | null;
}

export const USAGE = [
  'usage: visibility-sweep [--location <scenario>]... [--poses N] [--yaws 8] [--radius M] [--step M] [--seed N] [--doorway keep|dry] [--baseline FILE] [--no-naive] [--no-pixel] [--keep-rows|--no-rows] [--param k=v]... [--label L] [--attach [endpoint]] [--attended] [--out-dir D] [--json] | --help',
  `  --location   a perf-lab/scenarios name (repeatable; default ${DEFAULT_LOCATIONS.join(', ')}); a spot whose teleport cell is an interior cell is a dungeon; tent-a1a4 is a pinned location (its exact teleport, 16 yaws, all indoors)`,
  `  --poses      poses per location (default ${DEFAULT_TOWN_POSES} for a town, ${DEFAULT_DUNGEON_POSES} for a dungeon): positions = ceil(poses / yaws); ${INDOOR_SHARE * 100}% of a town's are taken inside env cells at ${INDOOR_YAWS} yaws per cell`,
  `  --yaws       compass headings per position, evenly spaced (default ${DEFAULT_YAWS})`,
  '  --radius     walkable-search radius around the scenario spot, metres (default 90 town, 45 dungeon); --step the grid step (default 6, dungeon 3)',
  '  --seed       the position-selection seed (default 1)',
  '  --doorway    keep: the doorway rules as the page has them; dry: flood, rule 1, rule 2, the planes stage and the indoor backdrop clip only tag (userData.dwWouldCull), hide nothing (default keep)',
  '  --no-naive   skip the old-census comparison stage (one render fewer per pose)',
  '  --no-pixel   skip the pixel controls (four renders and readbacks fewer per pose)',
  '  --keep-rows  keep every pose\'s per-draw rows in the JSON (default: only when the location has 60 poses or fewer)',
  '  --param      URL parameter passed to the game page (repeatable)',
  '  --baseline   an earlier sweep JSON of the SAME locations: each group\'s scene population (server-object draws and object triangles outside the backdrop pass, batched crowds included; draws on poses with no backdrop pass) is compared with it and a difference over 5% is footnoted as POPULATION MISMATCH, because arms that saw a different crowd cannot be compared. A crowd visible only through a backdrop pass is NOT checked. A missing or unreadable file stops the run (exit 3) before any live work',
  '  --attended   the owner is at the machine: the preflight idle minimum is 0',
  '  --out-dir    where visibility-sweep-<utc>.json and .html go (default ~/perf-lab/probes)',
];

export function parseArgs(argv: string[]): SweepOptions {
  const flags = new Map<string, string | true>();
  const multi: Record<string, string[]> = { location: [], param: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument '${a}'`);
    const key = a.slice(2);
    if (['json', 'attended', 'help', 'no-naive', 'no-pixel', 'keep-rows', 'no-rows'].includes(key)) { flags.set(key, true); continue; }
    if (!['location', 'poses', 'yaws', 'radius', 'step', 'seed', 'doorway', 'label', 'out-dir', 'param', 'attach', 'gpu', 'preflight-ports', 'baseline'].includes(key)) throw new Error(`unknown flag '${a}'`);
    const v = argv[i + 1];
    if (key === 'gpu') continue;
    if (key === 'attach') { if (v !== undefined && !v.startsWith('--')) i++; continue; }
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    i++;
    if (key === 'location' || key === 'param') { multi[key].push(v); continue; }
    if (key === 'preflight-ports') continue;
    flags.set(key, v);
  }
  preflightPortsFlag(argv);
  const int = (k: string, lo: number, hi: number, d: number | null): number | null => {
    const raw = flags.get(k);
    if (raw === undefined) return d;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`--${k} must be an integer from ${lo} to ${hi}, got '${String(raw)}'`);
    return n;
  };
  const num = (k: string, lo: number, hi: number): number | null => {
    const raw = flags.get(k);
    if (raw === undefined) return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < lo || n > hi) throw new Error(`--${k} must be a number from ${lo} to ${hi}, got '${String(raw)}'`);
    return n;
  };
  const doorway = flags.get('doorway') ?? 'keep';
  if (doorway !== 'keep' && doorway !== 'dry') throw new Error(`--doorway must be keep or dry, got '${String(doorway)}'`);
  const label = flags.get('label');
  if (label !== undefined && (typeof label !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(label))) throw new Error(`--label must be 1-80 characters of A-Z a-z 0-9 . _ -, got '${String(label)}'`);
  if (flags.get('keep-rows') === true && flags.get('no-rows') === true) throw new Error('--keep-rows and --no-rows contradict');
  return {
    locations: multi.location.length ? multi.location : DEFAULT_LOCATIONS.slice(),
    poses: int('poses', 1, 5000, null), yaws: int('yaws', 1, 64, DEFAULT_YAWS) as number,
    radius: num('radius', 10, 400), step: num('step', 1, 50), seed: int('seed', 0, 0x7fffffff, 1) as number,
    doorway, naive: flags.get('no-naive') !== true, pixel: flags.get('no-pixel') !== true,
    keepRows: flags.get('keep-rows') === true ? true : flags.get('no-rows') === true ? false : null,
    label: typeof label === 'string' ? label : null,
    outDir: typeof flags.get('out-dir') === 'string' ? resolve(flags.get('out-dir') as string) : DEFAULT_OUT_DIR,
    json: flags.get('json') === true, attended: flags.get('attended') === true, params: multi.param,
    baseline: typeof flags.get('baseline') === 'string' ? resolve(flags.get('baseline') as string) : null,
  };
}

export const utcStamp = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/** A scenario spot in an interior cell (low 16 bits of the cell id from 0x100 up, below the landblock-info ids) is a dungeon. */
export function locationKind(s: PerfScenario): LocationKind {
  if (PINNED_LOCATIONS[s.name]) return 'pinned';
  const low = parseTeleport(s.teleport).cell & 0xffff;
  return low >= 0x100 && low < 0xfffe ? 'dungeon' : 'town';
}

export interface Plan {
  kind: LocationKind; poses: number; positions: number; yaws: number; radius: number; step: number;
  /** The poses taken outdoors / indoors (inside env cells), their positions, and the yaws per indoor position. A dungeon's poses are all its own cells' and count as the outdoor group (the original sweep); a pinned location's are all indoor. */
  outdoorPoses: number; outdoorPositions: number; indoorPoses: number; indoorPositions: number; indoorYaws: number;
}
export function planLocation(kind: LocationKind, o: Pick<SweepOptions, 'poses' | 'yaws' | 'radius' | 'step'>, scenarioName = ''): Plan {
  if (kind === 'pinned') {
    const n = (PINNED_LOCATIONS[scenarioName] ?? { offsets: [0] }).offsets.length;
    return { kind, poses: n, positions: 1, yaws: n, radius: 0, step: 0, outdoorPoses: 0, outdoorPositions: 0, indoorPoses: n, indoorPositions: 1, indoorYaws: n };
  }
  const poses = o.poses ?? (kind === 'dungeon' ? DEFAULT_DUNGEON_POSES : DEFAULT_TOWN_POSES);
  const indoorPoses = kind === 'town' ? Math.round(poses * INDOOR_SHARE) : 0;
  const outdoorPoses = poses - indoorPoses;
  return {
    kind, poses, positions: Math.ceil(poses / o.yaws), yaws: o.yaws, radius: o.radius ?? (kind === 'dungeon' ? 45 : 90), step: o.step ?? (kind === 'dungeon' ? 3 : 6),
    outdoorPoses, outdoorPositions: Math.ceil(outdoorPoses / o.yaws), indoorPoses, indoorPositions: Math.ceil(indoorPoses / INDOOR_YAWS), indoorYaws: INDOOR_YAWS,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Page expressions

const FRAME_TIMEOUT_MS = 5000;

/** Installs window.__visSweep (the staged census wrapper) and applies the doorway mode. */
export function installTask(opts: { naive: boolean; pixel: boolean; doorway: 'keep' | 'dry' }): string {
  return `(async () => {
  const sm = window.__ac && window.__ac.sceneManager;
  if (!sm || !sm.renderer || !sm.scene) throw new Error('NO_RENDERER: window.__ac.sceneManager has no renderer (not a debug=1 page?)');
  if (window.__visSweep) { try { window.__visSweep.dispose(); } catch (e) { /* replaced */ } }
  const d = window.acDebug || {};
  const dw = { suspend: null, flood: null, doorclose: null, query: null, planes: null, backdrop: null };
  try { if (typeof d.setDoorwayQuerySuspend === 'function') dw.suspend = d.setDoorwayQuerySuspend(true); } catch (e) { dw.suspend = String(e); }
  ${opts.doorway === 'dry' ? `try { if (typeof d.setDoorwayFlood === 'function') dw.flood = d.setDoorwayFlood(true, true); } catch (e) { dw.flood = String(e); }
  try { if (typeof d.setDoorClose === 'function') dw.doorclose = d.setDoorClose(true, true); } catch (e) { dw.doorclose = String(e); }
  try { if (typeof d.setDoorwayQuery === 'function') dw.query = d.setDoorwayQuery(true, true); } catch (e) { dw.query = String(e); }
  try { if (typeof d.setDoorwayPlanes === 'function') dw.planes = d.setDoorwayPlanes(true, true); } catch (e) { dw.planes = String(e); }
  try { if (typeof d.setBackdropClip === 'function') dw.backdrop = d.setBackdropClip(true, true); } catch (e) { dw.backdrop = String(e); }` : ''}
  const next = () => new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('NO_FRAME: no animation frame in ${FRAME_TIMEOUT_MS} ms (window hidden or occluded?)')), ${FRAME_TIMEOUT_MS});
    requestAnimationFrame(() => { clearTimeout(t); res(undefined); });
  });
  const install = (${SWEEP_PAGE_SRC});
  window.__visSweep = await install(sm.renderer, sm.scene, next, ${JSON.stringify(SUBSYSTEM_SRC)}, ${JSON.stringify(REASON_SRC)}, ${JSON.stringify({ naive: opts.naive, pixel: opts.pixel, shadowFrames: 4 })}, { indoorView: () => !!(window.__ac.sceneManager && window.__ac.sceneManager.indoorView), frameHost: window.__ac.sceneManager });
  return { doorway: dw, hasDoorwayRules: typeof d.setDoorwayQuery === 'function' };
})()`;
}

/** Puts the doorway rules back to following the page (after a dry run) and removes the wrapper. */
export const DISPOSE_TASK = `(() => {
  const d = window.acDebug || {};
  try { if (window.__visSweep) window.__visSweep.dispose(); } catch (e) { /* gone */ }
  window.__visSweep = undefined;
  for (const f of ['setDoorwayFlood', 'setDoorClose', 'setDoorwayQuery', 'setDoorwayPlanes', 'setBackdropClip', 'setDoorwayQuerySuspend']) { try { if (typeof d[f] === 'function') d[f](null); } catch (e) { /* not in this build */ } }
  return true;
})()`;

export const CAPTURE = (seq: number): string => `window.__visSweep.capture(${seq})`;
export const CANDIDATES = (spec: unknown): string => `(() => window.__visSweep.candidates(${JSON.stringify(spec)}))()`;
export const LOCATE_TASK = `(() => {
  const c = window.acDebug.collisionState(), f = c.serverFrame;
  if (!f) return null;
  return { x: c.x, z: c.z, feetY: c.feetY, offX: c.x - f.x, offZ: c.z - f.y, cellId: c.cellId >>> 0, inDungeon: !!c.inDungeon, loginComplete: c.loginComplete !== false };
})()`;
export const CAMERA_SIG_TASK = `(() => {
  const ac = window.__ac, cam = ac.sceneManager.camera;
  let lb = ''; try { lb = JSON.stringify(ac.landblockObjects.census()); } catch (e) { lb = 'n/a'; }
  return { m: Array.from(cam.matrixWorld.elements), lb: lb, tod: ac.skybox ? ac.skybox.isTimeOfDayFrozen : null, boom: ac.cameraController.cameraDistance, pitch: ac.cameraController.pitch, tele: (window.acDebug.cursorState ? !!window.acDebug.cursorState().teleport : null) };
})()`;
export const DOORWAY_TASK = `(() => {
  const d = window.acDebug || {};
  const pick = (r) => (r && typeof r === 'object' ? { on: r.on, dry: r.dry, culled: r.culled, furnitureCulled: r.furnitureCulled, objectPartsCulled: r.objectPartsCulled, clippedMeshes: r.clippedMeshes, castersHidden: r.castersHidden, queries: r.queries ? { suspendedDraws: r.queries.suspendedDraws, issued: r.queries.issued, results: r.queries.results } : undefined } : null);
  const out = {};
  for (const [k, f] of [['flood', 'setDoorwayFlood'], ['doorclose', 'setDoorClose'], ['query', 'setDoorwayQuery'], ['casters', 'setCullCasters']]) { try { out[k] = typeof d[f] === 'function' ? pick(d[f]()) : null; } catch (e) { out[k] = String(e); } }
  return out;
})()`;
export const setYawTask = (yaw: number): string => `window.acDebug.setPlayerYaw(${JSON.stringify(yaw)})`;
export const repinCameraTask = (): string => `(() => { ${cameraZoomToJs(0, 0)}; const c = window.__ac.cameraController; c.pitch = Math.max(c.minPitch, Math.min(c.maxPitch, 0)); return { boom: c.cameraDistance, pitch: c.pitch }; })()`;

// ---------------------------------------------------------------------------------------------------------------------------------
// The run

export interface SweepDeps {
  openSession: (s: PerfScenario) => Promise<{ page: PerfPage; close(): Promise<void> }>;
  closeOwnPages: () => Promise<void>;
  loadScenario: (name: string) => PerfScenario;
  goto: typeof gotoScenarioTask;
  runLive: ReturnType<typeof liveRunner>;
  now: () => Date;
  log: (s: string) => void;
  /** Wall clock in ms (injected so tests can count). */
  clock: () => number;
}

class Refused extends Error {}

async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  try { return await Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error(`TIMEOUT: ${what} did not answer in ${ms} ms`)), ms); })]); }
  finally { if (t) clearTimeout(t); }
}

interface Located { x: number; z: number; feetY: number; offX: number; offZ: number; cellId: number; inDungeon: boolean; loginComplete: boolean }

export interface LocationRun { result: LocationResult; untrusted: string[] }

function abortReason(run: number, problems: string[]): string {
  const first = [...new Set(problems)].slice(0, 4);
  return `${run} consecutive untrusted poses (${first.join('; ')})`;
}

/** One group of a location's poses: the outdoor positions (the sweep as it was), the indoor positions (env-cell centres), or a pinned spot. */
interface Group { name: 'outdoor' | 'indoor'; indoor: boolean; items: Array<{ c: Candidate; headings: number[]; posIndex: number }>; quota: number }

/** The candidate a pinned scenario stands for: its own teleport target, in landblock-global coordinates. */
export function pinnedCandidate(s: PerfScenario): Candidate {
  const t = parseTeleport(s.teleport);
  const bx = (t.cell >>> 24) & 255, by = (t.cell >>> 16) & 255;
  return { x: bx * 192 + t.x, z: by * 192 + t.y, y: t.z, cell: t.cell, lx: t.x, ly: t.y, road: 0, slope: 0, indoor: 1 };
}

/** Runs one location in an open session. Throws Refused when the page cannot be driven. */
export async function runLocation(page: PerfPage, scenario: PerfScenario, opts: SweepOptions, deps: SweepDeps): Promise<LocationRun> {
  const log = (s: string): void => deps.log(`[visibility-sweep] ${scenario.name}: ${s}`);
  const kind = locationKind(scenario);
  const plan = planLocation(kind, opts, scenario.name);
  const t0 = deps.clock();
  const went = await deps.goto(page, scenario);
  if (!went.arrived || !went.report) throw new Refused(`${scenario.name}: the teleport never reached its target cell and position`);
  for (const c of went.report.checks.filter((x) => !x.ok)) log(`pin FAIL ${c.pin}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}`);
  if (!went.report.held) throw new Refused(`${scenario.name}: a pin did not hold`);
  const home = (await page.evaluate(LOCATE_TASK)) as Located | null;
  if (!home) throw new Refused(`${scenario.name}: no server frame for the player (collisionState has no serverFrame)`);
  let installed: { hasDoorwayRules: boolean; doorway: unknown };
  try { installed = (await page.evaluate(installTask({ naive: opts.naive, pixel: opts.pixel, doorway: opts.doorway }))) as typeof installed; }
  catch (e) {
    const msg = (e as Error).message ?? String(e);
    if (/NO_RENDERER|NO_QUERIES|NO_CONTROL_CLASSES|NO_FRAME/.test(msg)) throw new Refused(`${scenario.name}: ${msg}`);
    throw e;
  }
  const notes: string[] = [];
  const indoorNotes: string[] = [];
  if (opts.doorway === 'dry' && !installed.hasDoorwayRules) notes.push('--doorway dry was asked but this build has no doorway rules (acDebug.setDoorwayQuery is absent): nothing was tagged');
  const poses: PoseRecord[] = [];
  const summaries: PoseSummary[] = [];
  const table: ObjectTable = { objects: [], subsystems: [], materials: [] };
  let teleportFailures = 0;
  let cands: { tested: number; found: Candidate[] } = { tested: 0, found: [] };
  let indoorCands: { tested: number; found: Candidate[] } = { tested: 0, found: [] };
  const aborts: Record<'outdoor' | 'indoor', string | null> = { outdoor: null, indoor: null };
  const groups: Group[] = [];
  try {
    if (kind === 'pinned') {
      const c = pinnedCandidate(scenario);
      indoorCands = { tested: 1, found: [c] };
      groups.push({ name: 'indoor', indoor: true, items: [{ c, headings: pinnedHeadings(scenario.heading, PINNED_LOCATIONS[scenario.name].offsets), posIndex: 0 }], quota: plan.indoorPoses });
      log(`pinned at ${scenario.teleport}: ${plan.indoorPoses} yaws round the scenario heading ${scenario.heading}`);
    } else {
      const spec = plan.kind === 'town'
        ? { kind: 'town', cx: home.x, cz: home.z, radius: plan.radius, step: plan.step, maxSlope: 0.35 }
        : { kind: 'dungeon', cx: home.x, cz: home.z, radius: plan.radius, step: plan.step, feetY: home.feetY, cellId: home.cellId, offX: home.offX, offZ: home.offZ };
      cands = (await page.evaluate(CANDIDATES(spec))) as typeof cands;
      const chosen = selectPositions(cands.found, plan.outdoorPositions, opts.seed);
      const road = cands.found.filter((c) => c.road === 1).length;
      log(`${cands.found.length} walkable candidates of ${cands.tested} grid points (${road} on a road cell); ${chosen.length} positions chosen for ${plan.outdoorPoses} poses`);
      if (chosen.length === 0) throw new Refused(`${scenario.name}: no walkable position found within ${plan.radius} m`);
      if (chosen.length < plan.outdoorPositions) notes.push(`only ${chosen.length} of the ${plan.outdoorPositions} wanted positions were found (${cands.found.length} walkable candidates in ${plan.radius} m): ${Math.min(plan.outdoorPoses, chosen.length * plan.yaws)} poses instead of ${plan.outdoorPoses}`);
      const headings = yawHeadings(plan.yaws);
      groups.push({ name: 'outdoor', indoor: false, items: chosen.map((c, i) => ({ c, headings, posIndex: i })), quota: plan.outdoorPoses });
      if (plan.indoorPoses > 0) {
        indoorCands = (await page.evaluate(CANDIDATES({ kind: 'indoor', cx: home.x, cz: home.z, radius: plan.radius }))) as typeof indoorCands;
        const inChosen = selectPositions(indoorCands.found, plan.indoorPositions, opts.seed);
        log(`${indoorCands.found.length} env cells with a standing point of ${indoorCands.tested} within ${plan.radius} m; ${inChosen.length} positions chosen for ${plan.indoorPoses} indoor poses`);
        if (inChosen.length === 0) indoorNotes.push(`no env cell with a standing point within ${plan.radius} m: no indoor poses (found ${indoorCands.found.length} of ${indoorCands.tested} cells)`);
        else {
          if (inChosen.length < plan.indoorPositions) indoorNotes.push(`only ${inChosen.length} of the ${plan.indoorPositions} wanted indoor positions were found (${indoorCands.found.length} env cells in ${plan.radius} m)`);
          const inHeadings = yawHeadings(INDOOR_YAWS);
          groups.push({ name: 'indoor', indoor: true, items: inChosen.map((c, i) => ({ c, headings: inHeadings, posIndex: chosen.length + i })), quota: plan.indoorPoses });
        }
      }
    }
    const keepRows = opts.keepRows ?? plan.poses <= 60;
    const wall0 = deps.clock();
    let poseIdx = 0;
    const totalWanted = groups.reduce((a, g) => a + g.quota, 0);
    for (const g of groups) {
      let done = 0;
      let badRun = 0;
      let badRunProblems: string[] = [];
      const noteBad = (ok: boolean, problems: string[]): void => { if (ok) { badRun = 0; badRunProblems = []; } else { badRun++; badRunProblems.push(...problems); } };
      positions: for (const item of g.items) {
        if (done >= g.quota) break;
        const c = item.c;
        const arrived = await teleportTo(page, c, deps, log);
        if (!arrived) { teleportFailures++; log(`${g.name} position ${item.posIndex + 1} (${c.x.toFixed(0)}, ${c.z.toFixed(0)}, cell 0x${(c.cell >>> 0).toString(16)}): the teleport never landed, skipped`); continue; }
        await page.evaluate(repinCameraTask());
        await settleScene(page);
        for (let k = 0; k < item.headings.length && done < g.quota; k++) {
          const p0 = deps.clock();
          await page.evaluate(setYawTask(yawForCompass(item.headings[k])));
          await settleCamera(page);
          let cap: SweepCapture;
          const base = { location: scenario.name, index: poseIdx, posIndex: item.posIndex, yawDeg: item.headings[k], x: c.x, z: c.z, indoor: g.indoor, cellId: c.cell >>> 0 };
          try { cap = (await withTimeout(page.evaluate(CAPTURE(poseIdx)) as Promise<SweepCapture>, CAPTURE_TIMEOUT_MS, 'the capture')); }
          catch (e) {
            const msg = (e as Error).message ?? String(e);
            if (/NO_FRAME|NO_MAIN_RENDER|NO_RT_CLASS|TIMEOUT/.test(msg)) throw new Refused(`${scenario.name}: ${msg}`);
            log(`pose ${poseIdx + 1}: capture failed: ${msg}`);
            poses.push({ ...base, ok: false, problems: [`capture failed: ${msg.slice(0, 160)}`], rounds: [], shadow: [], shadowDraws: 0, doorway: null, ms: deps.clock() - p0 });
            summaries.push(summarizePose(poses[poses.length - 1], null, false));
            poseIdx++; done++;
            noteBad(false, poses[poses.length - 1].problems);
            if (badRun >= SMOKE_ABORT_POSES) { aborts[g.name] = abortReason(badRun, badRunProblems); break positions; }
            continue;
          }
          table.objects.push(...cap.newObjects); table.materials.push(...cap.newMaterials); table.subsystems = cap.subsystems;
          const doorway = await page.evaluate(DOORWAY_TASK);
          const r = cap.round;
          // a crop is a diagnostic: failing to save one never costs the pose
          if (r.pixel) { try { saveCrops(r.pixel, join(opts.outDir, 'crops'), `${opts.label ?? 'sweep'}-${scenario.name}-pose${poseIdx}`); } catch (e) { r.pixel.notes.push(`crops not saved: ${(e as Error).message.slice(0, 100)}`); r.pixel.crops = []; } }
          // an indoor frame is judged pass by pass: a pass that cannot be replayed faithfully is reported as unjudged with its counts and is left out of the numbers; the frame's controls are those of its passes
          const split = splitPasses(cap);
          const problems = cap.indoorFrame ? [...judgePixel(r.pixel), ...judgeCapture(cap)] : [...judgeControls(r.controls), ...judgePixel(r.pixel), ...judgeCapture(cap)];
          const pose: PoseRecord = {
            ...base, ok: problems.length === 0, problems, rounds: cap.indoorFrame ? split.judged : [r], unjudged: cap.indoorFrame ? split.unjudged : [], passes: split.passes, gpu: cap.gpu, pixel: r.pixel,
            shadow: cap.shadow, shadowDraws: cap.shadowDraws, doorway, ms: deps.clock() - p0, multiPass: cap.multiPass,
          };
          poses.push(pose);
          summaries.push(summarizePose(pose, cap.camera, keepRows));
          poseIdx++; done++;
          noteBad(pose.ok, pose.problems);
          if (badRun >= SMOKE_ABORT_POSES) { aborts[g.name] = abortReason(badRun, badRunProblems); break positions; }
          if (poseIdx % 10 === 0 || poseIdx === totalWanted) log(`pose ${poseIdx}/${totalWanted} (${g.name}), ${(((deps.clock() - wall0) / 1000) / poseIdx).toFixed(2)} s per pose so far`);
        }
      }
      if (aborts[g.name]) { log(`ABORTED (${g.name}): ${aborts[g.name]}`); (g.indoor ? indoorNotes : notes).push(`aborted: ${aborts[g.name]}`); }
      else if (done < g.quota) (g.indoor ? indoorNotes : notes).push(`${done} of ${g.quota} ${g.name} poses were captured (${teleportFailures} positions never landed)`);
      // a systematic failure of the outdoor group (the replay itself) is not worth trying the indoor group on; an indoor failure never stops the outdoor numbers (they ran first)
      if (aborts.outdoor && g.name === 'outdoor') { if (groups.some((x) => x.indoor)) indoorNotes.push('not run: the outdoor group aborted first'); break; }
    }
  } finally {
    try { await page.evaluate(DISPOSE_TASK); } catch (e) { log(`dispose failed: ${(e as Error).message}`); }
  }
  const wallSeconds = (deps.clock() - t0) / 1000;
  const untrusted: string[] = [];
  const groupResult = (indoor: boolean, want: GroupResult['want'], cd: { tested: number; found: Candidate[] }, gnotes: string[], aborted: string | null): GroupResult | null => {
    const mine = poses.filter((p) => (p.indoor === true) === indoor);
    const label = indoor ? 'indoor ' : '';
    const bad = mine.filter((p) => !p.ok);
    const share = mine.length ? (mine.length - bad.length) / mine.length : 0;
    // Trust is decided per group: poses were captured, the smoke gate did not fire, and nearly every pose held every control. The failed poses are left out of the numbers either way (aggregateSweep keeps only ok poses).
    const trusted = mine.length > 0 && aborted === null && share >= TRUSTED_SHARE;
    // every difference the pixel controls tolerated is listed (never silent): how many poses, and the largest
    const tol = mine.map((p) => pixelTolerated(p.pixel ?? null)).filter((t) => t.length > 0);
    if (tol.length) {
      const all = tol.flat();
      gnotes.push(`${scenario.name}: pixel tolerance used on ${tol.length} of ${mine.length} ${label}poses (${all.length} control reads; largest ${Math.max(...all.map((t) => t.n))} px, largest delta ${Math.max(...all.map((t) => t.max))}/255; limits: 16 px at 10/255, 4 px at 32/255, 64 px at 1/255)`);
    }
    // every rescue is listed (never silent): how many poses, draws, bisect renders, and whether a budget ran out
    const resc = mine.map((p) => p.pixel?.negative).filter((n): n is NonNullable<typeof n> => !!n && (n.rescued ?? 0) > 0);
    if (resc.length) {
      const kept = resc.filter((n) => (n.rescuedDraws ?? 0) > 0);
      gnotes.push(`${scenario.name}: zero-set rescue on ${resc.length} of ${mine.length} ${label}poses (${kept.length} kept: ${kept.reduce((a, n) => a + (n.rescuedDraws ?? 0), 0)} draws reclassified visible, ${kept.reduce((a, n) => a + (n.rescued ?? 0), 0)} objects; ${resc.length - kept.length} failed the re-check and the pose with it); bisect renders per rescued pose: most ${Math.max(...resc.map((n) => n.bisectRenders ?? 0))}; budget spent in ${resc.filter((n) => n.budgetSpent).length} poses (${resc.reduce((a, n) => a + (n.unexplained ?? 0), 0)} objects rescued unexplained)`);
    }
    const falseCulls = describeFalseCulls(scenario.name, label, mine, table);
    if (falseCulls) gnotes.push(falseCulls);
    const first = [...new Set(bad.flatMap((p) => p.problems))].slice(0, 4);
    if (bad.length) {
      const msg = `${scenario.name}: ${bad.length} of ${mine.length} ${label}poses failed a control (${first.join('; ')})`;
      if (trusted) gnotes.push(`${msg}; left out of the numbers (${(share * 100).toFixed(1)}% of poses trusted)`);
      else untrusted.push(`${msg}; ${(share * 100).toFixed(1)}% of poses trusted, need ${TRUSTED_SHARE * 100}%`);
    }
    if (aborted) untrusted.push(`${scenario.name}: ${label}aborted, ${aborted}`);
    if (mine.length === 0 && !(indoor && aborts.outdoor)) untrusted.push(`${scenario.name}: no ${label}pose was captured`);
    return {
      want, candidates: { tested: cd.tested, found: cd.found.length, road: cd.found.filter((c) => c.road === 1).length }, positionsUsed: new Set(mine.map((p) => p.posIndex)).size,
      trusted, posesCaptured: mine.length, posesTrusted: mine.length - bad.length, trustedShare: share, aborted, aggregate: aggregateSweep(mine, table), aggregateAll: aggregateSweep(mine, table, { all: true }), notes: gnotes,
    };
  };
  const loopSeconds = poses.reduce((s, p) => s + p.ms, 0) / 1000;
  const wantOut = { poses: plan.outdoorPoses, positions: plan.outdoorPositions, yaws: plan.yaws };
  const wantIn = { poses: plan.indoorPoses, positions: plan.indoorPositions, yaws: plan.indoorYaws };
  const outRes = kind === 'pinned' ? null : groupResult(false, wantOut, cands, notes, aborts.outdoor);
  const inRes = plan.indoorPoses > 0 ? groupResult(true, wantIn, indoorCands, indoorNotes, aborts.indoor) : null;
  const empty = aggregateSweep([], table);
  // A pinned location has no outdoor group: its poses are the indoor group, so the location's own row (poses captured and trusted, aggregate, buckets, candidates) is that group. Left empty, the row read 0/0 poses and n/a buckets while the 16 poses sat in `indoor` only, which read as "the tent captured nothing".
  const main = outRes ?? (kind === 'pinned' ? inRes : null) ?? { want: wantOut, candidates: { tested: 0, found: 0, road: 0 }, positionsUsed: 0, trusted: true, posesCaptured: 0, posesTrusted: 0, trustedShare: 0, aborted: null, aggregate: empty, aggregateAll: empty, notes };
  const result: LocationResult = {
    name: scenario.name, kind, scenario: scenario.name, want: { poses: plan.poses, positions: plan.positions, yaws: plan.yaws },
    candidates: main.candidates, positionsUsed: main.positionsUsed, teleportFailures,
    trusted: main.trusted && (inRes ? inRes.trusted : true), posesCaptured: main.posesCaptured, posesTrusted: main.posesTrusted, trustedShare: main.trustedShare, aborted: main.aborted, aggregate: main.aggregate, aggregateAll: main.aggregateAll,
    indoor: inRes, poses: summaries, notes,
    secondsPerPose: poses.length ? loopSeconds / poses.length : 0, wallSeconds,
  };
  return { result, untrusted };
}

export async function teleportTo(page: PerfPage, c: Candidate, deps: SweepDeps, log: (s: string) => void): Promise<boolean> {
  const cmd = telelocFor(c.cell, c.lx, c.ly, c.y, 0);
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.evaluate(`window.acDebug.sendChat(${JSON.stringify(cmd)})`);
    const deadline = deps.clock() + TELEPORT_TIMEOUT_MS;
    while (deps.clock() < deadline) {
      await page.waitForTimeout(1000);
      const st = (await page.evaluate(readPinsJs())) as PinState;
      const loc = (await page.evaluate(LOCATE_TASK)) as Located | null;
      if (atTeleportTarget(cmd, st.position) && loc?.loginComplete) return true;
    }
    log(`teleport attempt ${attempt + 1} to ${cmd} did not land`);
  }
  return false;
}

/** Wait for the streamed content to stop changing after a teleport (the landblock census unchanged over two reads) and the camera to hold still. */
export async function settleScene(page: PerfPage): Promise<void> {
  await page.waitForTimeout(POSITION_SETTLE_MS);
  let last = '';
  for (let i = 0; i < 20; i++) {
    const s = (await page.evaluate(CAMERA_SIG_TASK)) as { lb: string; m: number[]; tele: boolean | null };
    const sig = `${s.lb}|${s.m.map((v) => v.toFixed(3)).join(',')}|${s.tele}`;
    if (sig === last && s.tele !== true) return;
    last = sig;
    await page.waitForTimeout(400);
  }
}

export async function settleCamera(page: PerfPage): Promise<void> {
  let last = '';
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(150);
    const s = (await page.evaluate(CAMERA_SIG_TASK)) as { m: number[] };
    const sig = s.m.map((v) => v.toFixed(4)).join(',');
    if (sig === last) return;
    last = sig;
  }
}

export interface SweepOutcome { file: SweepFile | null; path: string | null; htmlPath: string | null; exitCode: number }

/** Writes each crop PNG a failed pixel control sent (page base64) under dir and replaces the base64 by the file name, so the JSON stays small. A failed write keeps the crop's coordinates. */
export function saveCrops(px: NonNullable<PixelControls>, dir: string, stem: string, io: { mkdir: (d: string) => void; write: (p: string, b: Buffer) => void } = { mkdir: (d) => { mkdirSync(d, { recursive: true }); }, write: (p, b) => writeFileSync(p, b) }): void {
  if (!px.crops || px.crops.length === 0) return;
  for (const c of px.crops) {
    if (!c.png) continue;
    try {
      io.mkdir(dir);
      const file = join(dir, `${stem}-${c.control}.png`.replace(/[^A-Za-z0-9._-]/g, '_'));
      io.write(file, Buffer.from(c.png, 'base64'));
      c.file = file;
    } catch { /* the coordinates stay in the record */ }
    delete c.png;
  }
}

/** Writes `text` to `path` through a temporary file in the same directory and a rename, so a reader (or a kill) never sees half a file. */
export function writeAtomic(path: string, text: string, io: { write: (p: string, t: string) => void; rename: (from: string, to: string) => void } = { write: writeFileSync, rename: renameSync }): void {
  const tmp = `${path}.tmp`;
  io.write(tmp, text);
  io.rename(tmp, path);
}

/** Reads and parses a `--baseline` sweep file; throws a short message when it cannot be read or is not a sweep file (read at the START of a run, so a mistyped path costs nothing). */
function readBaseline(path: string): SweepFile {
  const f = JSON.parse(readFileSync(path, 'utf8')) as SweepFile;
  if (!f || !Array.isArray(f.locations)) throw new Error('not a sweep file (no locations list)');
  return f;
}

export async function runSweep(opts: SweepOptions, deps: SweepDeps): Promise<SweepOutcome> {
  let baseline: SweepFile | null = null;
  if (opts.baseline) {
    try { baseline = readBaseline(opts.baseline); }
    catch (e) { deps.log(`[visibility-sweep] --baseline ${opts.baseline} could not be read: ${(e as Error).message.slice(0, 120)} (nothing was run)`); return { file: null, path: null, htmlPath: null, exitCode: EXIT_REFUSED }; }
  }
  const scenarios: PerfScenario[] = [];
  for (const n of opts.locations) {
    try { scenarios.push(deps.loadScenario(n)); } catch (e) { deps.log(`[visibility-sweep] ${(e as Error).message}`); return { file: null, path: null, htmlPath: null, exitCode: EXIT_USAGE }; }
  }
  let out = null as { file: SweepFile; path: string; htmlPath: string } | null; // assigned inside the callback below
  const code = await deps.runLive(async () => {
    let session: Awaited<ReturnType<SweepDeps['openSession']>> | null = null;
    const results: LocationResult[] = [];
    const untrusted: string[] = [];
    try {
      session = await deps.openSession(scenarios[0]);
      const renderer = await readRenderer(session.page);
      deps.log(`[visibility-sweep] renderer ${formatRenderer(renderer)}`);
      let buildId = 'unknown';
      try { buildId = String(await session.page.evaluate(`fetch(new URL('build-id.txt', location.href).href, { cache: 'no-store' }).then((r) => r.text()).then((t) => t.trim() || 'unknown').catch(() => 'unknown')`)); } catch { /* keep unknown */ }
      mkdirSync(opts.outDir, { recursive: true });
      const stem = join(opts.outDir, `visibility-sweep-${utcStamp(deps.now())}`);
      const build = (partial: boolean, extra: string[]): SweepFile => ({
        schema: 1, kind: 'visibility-sweep', at: deps.now().toISOString(), label: opts.label, buildId, renderer: renderer as RendererRecord, options: { ...opts, outDir: undefined },
        method: METHOD_NOTES, locations: results, trusted: !partial && untrusted.length === 0, untrustedReasons: [...untrusted, ...extra], partial,
      });
      const write = (file: SweepFile): void => { writeAtomic(`${stem}.json`, JSON.stringify(file) + '\n'); writeAtomic(`${stem}.html`, renderSweepHtml(file)); };
      try {
        for (const s of scenarios) {
          const run = await runLocation(session.page, s, opts, deps);
          results.push(run.result); untrusted.push(...run.untrusted);
          // after EACH location: a pass cut off by a timeout (or a crash) keeps every finished location. The file says it is partial and untrusted, so the night script's done check (top-level "trusted":true) never counts it.
          if (results.length < scenarios.length) {
            try { write(build(true, [`partial: ${results.length} of ${scenarios.length} locations finished`])); deps.log(`[visibility-sweep] partial write after ${s.name} (${results.length} of ${scenarios.length}): ${stem}.json`); }
            catch (we) { deps.log(`[visibility-sweep] partial write failed: ${(we as Error).message}`); }
          }
        }
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        deps.log(`[visibility-sweep] ${e.message}`);
        if (results.length === 0) return EXIT_REFUSED;
        untrusted.push(`stopped early: ${e.message}`);
      }
      if (baseline) {
        try {
          const added = applyPopulationBaseline(results, baseline);
          for (const m of added) deps.log(`[visibility-sweep] ${m}`);
          // the stat leaves the backdrop pass out (a backdrop clip must not read as a different crowd), so a crowd seen only through a backdrop is not covered: say only what was checked
          if (added.length === 0) deps.log(`[visibility-sweep] population outside the backdrop pass matches ${opts.baseline}`);
        } catch (e) { const m = `--baseline ${opts.baseline} could not be compared: ${(e as Error).message.slice(0, 120)}`; deps.log(`[visibility-sweep] ${m}`); untrusted.push(m); }
      }
      const file = build(false, []);
      write(file);
      deps.log(`[visibility-sweep] wrote ${stem}.json and ${stem}.html`);
      out = { file, path: `${stem}.json`, htmlPath: `${stem}.html` };
      for (const u of untrusted) deps.log(`[visibility-sweep] NOT TRUSTED: ${u}`);
      return results.some((r) => r.aborted || r.indoor?.aborted) ? EXIT_ABORTED : untrusted.length ? EXIT_UNTRUSTED : 0;
    } finally {
      try { await session?.close(); } finally { await deps.closeOwnPages(); }
    }
  });
  const wrote = code === 0 || code === EXIT_UNTRUSTED || code === EXIT_ABORTED;
  return { file: wrote ? out?.file ?? null : null, path: wrote ? out?.path ?? null : null, htmlPath: wrote ? out?.htmlPath ?? null : null, exitCode: code };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Entry point

export async function sweepGameUrl(pins: PerfScenario['pins'], env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2)): Promise<string> {
  const { gameUrl, paramArgs, withToolDiagnostics } = await import('./lib/game-session.ts');
  const base = gameUrl({ role: 'perf', cb: 'visibility-sweep', params: [], env });
  const params = withToolDiagnostics(base, [['debug', '1'], ['degmul', String(pins.degmul)], ['renderAdapt', String(pins.renderAdapt)], ...paramArgs(argv)]);
  return gameUrl({ role: 'perf', cb: 'visibility-sweep', params, env });
}

async function openLiveSession(s: PerfScenario): Promise<{ page: PerfPage; close(): Promise<void> }> {
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const url = await sweepGameUrl(s.pins);
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'visibility-sweep', needsStaff: true, timing: true, viewport: { width: 1568, height: 775 }, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  return { page: { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) }, close: async () => { await browser.close().catch(() => undefined); } };
}

export function defaultDeps(log: (s: string) => void, argv: string[], attended: boolean): SweepDeps {
  return {
    openSession: openLiveSession,
    closeOwnPages: async () => { const { closeOwnPages } = await import('./lib/game-session.ts'); await closeOwnPages(); },
    loadScenario: (n) => loadScenario(n), goto: gotoScenarioTask,
    runLive: liveRunner({ ports: preflightPorts(argv), ...(attended ? { idleMinSecs: 0 } : {}) }),
    now: () => new Date(), log, clock: () => Date.now(),
  };
}

export async function main(argv: string[], deps?: SweepDeps): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  if (argv.includes('--help') || argv.includes('-h')) { for (const l of USAGE) console.log(l); return 0; }
  let opts: SweepOptions;
  try { opts = parseArgs(argv); } catch (e) { log(`[visibility-sweep] ${(e as Error).message}`); for (const l of USAGE) log(l); return EXIT_USAGE; }
  if (!opts.attended) { const bad = idleOverrideProblem(); if (bad) { log(`[visibility-sweep] ${bad}`); return EXIT_USAGE; } }
  const { file, exitCode } = await runSweep(opts, deps ?? defaultDeps(log, argv, opts.attended));
  if (file) { if (opts.json) console.log(JSON.stringify(file, null, 2)); else for (const l of formatSweepSummary(file)) console.log(l); }
  return exitCode;
}

if (process.argv[1] && /visibility-sweep\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[visibility-sweep] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    if (process.argv.includes('--help') || code === EXIT_PREFLIGHT_ERROR || code === EXIT_PREFLIGHT_SKIP || code === EXIT_USAGE) process.exit(code);
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
