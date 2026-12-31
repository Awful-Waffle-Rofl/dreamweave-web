/**
 * Perf lab capture-from-live (docs/superpowers/specs/2026-12-03-perf-lab-plan.md, PR2): `/perfview save <name>` turns the view the
 * player is standing in into a schema-v1 scenario file (tools/lib/perf-scenario.ts: `perf-scenario.ts import` takes it unchanged).
 *
 * main.ts is one boot closure no test can import, so the routing (`perfViewChatHandled`) and the builder (`buildScenario`) live here
 * with every page read passed in. Units follow the schema: `heading` is compass degrees clockwise from north, `pitch` degrees with
 * + up, `cameraDistance` the boom in metres.
 *
 * Who may use it (owner ruling, plan section 7): pages loaded with `?diag=1`, and staff accounts without it. Everyone else gets no
 * answer at all: the line falls through to the next handler as before, with no refusal message.
 */
import { acQuaternionFromYaw, yawToCompassDegrees } from '../../scene/AcHeading.js';
import { GFX_PRESET_ORDER, type GfxPreset } from '../gfx/contract.js';
import { farLimitBoom } from './cameraFarLimit.js';
import { isPlacedObject, type ObjsendObject } from '../../telemetry/ObjsendReporter.js';
import type { CameraController } from '../../scene/CameraController.js';
import type { DegradeLod } from '../../models/DegradeLod.js';
import type { LandblockObjectStreamer } from '../../world/LandblockObjectStreamer.js';
import type { ServerObjectManager } from '../../world/ServerObjectManager.js';
import type { SkyboxRenderer } from '../../effects/SkyboxRenderer.js';
import type { MovementSync, PlayerPosition } from '../../network/MovementSync.js';
import { FAR_LOD_SCHEMES, farLodSchemeFromSetting } from '../../terrain/farLod.js';

/** The census radius, as the scenario's `population.expect.radiusM` (the objsend view radius, ObjsendReporter OBJSEND_VIEW_M). */
export const CAPTURE_CENSUS_RADIUS_M = 60;
/** The census tolerance written to `population.expect.tolerancePct` (the plan's example value). */
export const CAPTURE_CENSUS_TOLERANCE_PCT = 10;

/** The scenario name rule, as tools/lib/perf-scenario.ts NAME_RE. */
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/** What `buildScenario` reads off the page. Each field names the main.ts value it comes from. */
export interface CaptureState {
  name: string;
  /** movementSync.lastSentFrame: the cell and landblock-local origin the server has the player at. */
  frame: { cellId: number; x: number; y: number; z: number };
  /** cameraController.playerYaw (radians). */
  yaw: number;
  /** cameraController.pitch (radians, + up). */
  pitchRad: number;
  /** cameraController.cameraDistance (the boom, metres; 0 in the head view). */
  cameraDistance: number;
  /** gfxForReport.get().chosen: what the player chose. `active` can be lower while the frame-time controller sheds (contract.ts GfxState). */
  preset: string;
  /** gfxForReport.get().active: what rendered when captured. Only compared with `preset`, for the shed note. */
  activePreset: string;
  /** The camera modes a scenario cannot hold (cameraController.isFirstPerson / isLookingDown / cameraYawOffset). */
  camera: { firstPerson: boolean; lookingDown: boolean; yawOffset: number };
  /** degradeLod.prefs. */
  degrade: { degradeDistance: number; adaptiveDegrade: boolean; adaptiveDegradeBias: number };
  /** landblockObjects.loadRadius. */
  landscapeDrawDistance: number;
  /** The far-terrain detail row (0 Retail, 1 Medium, 2 High; main.ts farTerrainSetting). Absent in a state captured by an older page. */
  farTerrainDetail?: number;
  /** The Distant Trees box (main.ts farScenerySetting). Absent in a state captured by an older page. */
  farScenery?: boolean;
  /** skybox.currentTimeOfDay. */
  timeOfDay: number;
  /** skybox.dayGroupIndex (-1 without a SkyDesc). */
  dayGroupIndex: number;
  /** location.search and location.hostname. */
  search: string;
  host: string;
  /** VITE_ACJS_BUILD_ID or DEV_BUILD_ID. */
  buildId: string;
  /** The ServerObjectManager table (the same slice ObjsendReporter.summarizeObjects reads) and the player's three.js x/z and guid. */
  objects: Iterable<CensusObject>;
  viewer: { x: number; z: number; guid: number };
  at: Date;
}

/** The slice of ObjsendObject the census reads. */
export type CensusObject = Pick<ObjsendObject, 'guid' | 'weenieClassId' | 'worldX' | 'worldZ' | 'objCellId' | 'wielderId' | 'outOfWorld'>;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const r2 = (v: number): number => Math.round(v * 100) / 100 + 0;
const r4 = (v: number): number => Math.round(v * 1e4) / 1e4 + 0;
const num = (v: number, fallback: number): number => (Number.isFinite(v) ? v : fallback);

/** Server objects placed in the world within `radiusM` of the viewer (not the viewer, not wielded, not out of the world), by wcid. The summarizeObjects `placed` rule. */
export function censusByWcid(objects: Iterable<CensusObject>, viewer: { x: number; z: number; guid: number }, radiusM = CAPTURE_CENSUS_RADIUS_M): Record<string, number> {
  const out = new Map<number, number>();
  const lim = radiusM * radiusM;
  for (const o of objects) {
    if (!isPlacedObject(o, viewer.guid)) continue;
    const dx = o.worldX - viewer.x;
    const dz = o.worldZ - viewer.z;
    if (!(dx * dx + dz * dz <= lim)) continue;
    const w = o.weenieClassId >>> 0;
    out.set(w, (out.get(w) ?? 0) + 1);
  }
  const rec: Record<string, number> = {};
  for (const w of [...out.keys()].sort((a, b) => a - b)) rec[String(w)] = out.get(w) as number;
  return rec;
}

function urlNumber(search: string, key: string): number | null {
  try {
    const v = new URLSearchParams(search).get(key);
    if (v === null || v.trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}

/** The `@teleloc` command for a cell, a landblock-local position and a camera yaw (the quaternion is the upright one facing it, 4 decimals). */
export function telelocForYaw(frame: { cellId: number; x: number; y: number; z: number }, yaw: number): string {
  const q = acQuaternionFromYaw(yaw);
  const f = (v: number): string => String(r2(v));
  return `@teleloc 0x${(frame.cellId >>> 0).toString(16).toUpperCase().padStart(8, '0')} [${f(frame.x)} ${f(frame.y)} ${f(frame.z)}] ${r4(q.qw)} ${r4(q.qx)} ${r4(q.qy)} ${r4(q.qz)}`;
}

/** The schema-v1 scenario object for the current view (a plain object: the tool's serializer fixes the key order and the file text). */
export function buildScenario(s: CaptureState): Record<string, unknown> {
  let heading = r2(yawToCompassDegrees(s.yaw));
  if (heading >= 360) heading = 0;
  const preset: GfxPreset = (GFX_PRESET_ORDER as readonly string[]).includes(s.preset) ? (s.preset as GfxPreset) : 'high';
  const degmul = urlNumber(s.search, 'degmul');
  const adapt = urlNumber(s.search, 'renderAdapt');
  // The pitch the FILE holds (degrees rounded to 0.01): the far limit, the boom cap and the warning are all computed from it, the way validateScenario
  // reads the file, so a boom capped here is never past the limit validateScenario computes from the rounded pitch.
  const pitchDeg = r2(clamp((num(s.pitchRad, 0) * 180) / Math.PI, -90, 90));
  const pitchRadFile = (pitchDeg * Math.PI) / 180;
  const warnings = cameraWarnings(s.camera, s.cameraDistance, pitchRadFile);
  return {
    schema: 1,
    name: s.name,
    teleport: telelocForYaw(s.frame, s.yaw),
    heading,
    pitch: pitchDeg,
    // Floored: the pin zooms until the boom is AT OR PAST this value, so rounding down never lands short of the captured notch.
    // Capped at the far-limit-reachable boom at this pitch (cameraWarnings says so in the notes): validateScenario refuses a longer one, because the pin could never hold it.
    cameraDistance: clamp(Math.floor(Math.min(num(s.cameraDistance, 0), farLimitBoom(pitchRadFile)) * 100) / 100, 0, 1000),
    preset,
    tier: {
      landscapeDrawDistance: clamp(Math.round(num(s.landscapeDrawDistance, 15)), 1, 64),
      degradeDistance: r2(clamp(s.degrade.degradeDistance, 0, 1000)),
      adaptiveDegrade: s.degrade.adaptiveDegrade,
      adaptiveDegradeBias: r2(clamp(s.degrade.adaptiveDegradeBias, -1, 1)),
      ...(typeof s.farTerrainDetail === 'number' ? { farTerrainDetail: clamp(Math.round(s.farTerrainDetail), 0, 2) } : {}),
      ...(typeof s.farScenery === 'boolean' ? { farScenery: s.farScenery } : {}),
    },
    pins: {
      degmul: degmul === null ? 1 : clamp(degmul, -1, 1),
      renderAdapt: adapt === null || adapt === 0 ? 0 : 1,
      timeOfDay: clamp(r4(num(s.timeOfDay, 0.5)), 0, 0.9999),
      dayGroup: s.dayGroupIndex >= 0 ? s.dayGroupIndex : 0,
      skyEmitters: 'hidden',
    },
    population: {
      mode: 'live',
      expect: { radiusM: CAPTURE_CENSUS_RADIUS_M, byWcid: censusByWcid(s.objects, s.viewer), tolerancePct: CAPTURE_CENSUS_TOLERANCE_PCT },
    },
    measure: { settleMs: 15000, secs: 20, throttle: 1, motion: 'still' },
    source: { capturedFrom: capturedFromHost(s.host), buildId: s.buildId, at: s.at.toISOString() },
    ...(warnings.length ? { notes: warnings.join(' ') } : {}),
  };
}

const PRIVATE_IP = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/;

/**
 * Where a capture came from, by page host. Stage serves from web-stage.acdreamweave.com (deploy/web/env/dreamweave-stage.json), prod from
 * play.acdreamweave.com (dreamweave.json). The schema allows only stage|prod|local, so any other public host (a preview or a tunnel) is
 * recorded as 'prod': treat 'prod' as "not stage, not this machine" rather than proof of the prod host.
 */
export function capturedFromHost(host: string): 'stage' | 'prod' | 'local' {
  const h = host.toLowerCase();
  if (/(^|[.-])stage([.-]|$)/.test(h)) return 'stage';
  if (h === '' || h === 'localhost' || h.endsWith('.localhost') || h === '[::1]' || h === '::1' || PRIVATE_IP.test(h)) return 'local';
  return 'prod';
}

/** Camera states the scenario cannot hold: the pin resets to the default third-person boom, so these replay differently. */
export function cameraWarnings(c: CaptureState['camera'], boom: number, pitchRad: number): string[] {
  const modes: string[] = [];
  if (c.firstPerson) modes.push('first-person view');
  if (c.lookingDown) modes.push('overhead (look-down) view');
  if (Math.abs(c.yawOffset) > 1e-6) modes.push('orbited camera (mouse-look yaw offset)');
  const out = modes.length ? [`Captured in ${modes.join(' and ')}: this camera state replays as the default third-person camera.`] : [];
  // Raise/Lower move the pitch without rechecking retail's far limit, so a boom can be held at a pitch the zoom could not reach.
  const reach = farLimitBoom(pitchRad);
  if (Number.isFinite(boom) && boom > reach) {
    out.push(`Boom ${boom.toFixed(2)} m was reached at a higher camera; it will not replay at this pitch, replay stops at or below ~${reach.toFixed(2)} m (exact notch depends on fps), so the file records that reachable boom instead.`);
  }
  return out;
}

/** What `perfViewChatHandled` needs of the page. */
export interface PerfViewDeps {
  /** Staff (an account the server marks Admin/Arch, or PSR). Read at the time of the command, not at load. */
  isStaff: () => boolean;
  /** diagnosticsOn(): the page loaded with `?diag=1` (DreamWeave) or the upstream edition. */
  diagnosticsOn: () => boolean;
  /** The page's state, without a name; null while the player has no position yet (see readCaptureState). */
  read: () => Omit<CaptureState, 'name' | 'at'> | null;
  now: () => Date;
  /** Offer the text as a browser download. */
  download: (fileName: string, text: string) => void;
  /** One chat line to the player. */
  print: (line: string) => void;
  /**
   * `/perfview blackframes`: the black-frame watcher's summary lines and its export JSON, or null when the page has no watcher
   * (a deployed build). Optional so every existing caller and test stays valid.
   */
  blackFrames?: () => { lines: string[]; json: string } | null;
  /** `/perfview record [label]` and `/perfview recordings` (frameRecorder.ts); null before the frame loop exists. Optional, as above. */
  recorder?: () => { start(label: string | undefined): void; downloadAll(): void } | null;
}

const PERFVIEW_RE = /^\s*\/perfview(?:\s+(.*?))?\s*$/i;
const USAGE = 'Usage: /perfview record [label] | /perfview recordings | /perfview save <name> | /perfview blackframes  (label, name: lowercase letters, digits and hyphens)';

/**
 * Routes `/perfview save <name>`. Returns true when the line was handled; false for any line that is not a /perfview command or
 * when the caller is neither on a `?diag=1` page nor staff (the line then falls through exactly as it did before this command existed).
 */
export function perfViewChatHandled(message: string, deps: PerfViewDeps): boolean {
  const m = PERFVIEW_RE.exec(message);
  if (!m) return false;
  if (!(deps.diagnosticsOn() || deps.isStaff())) return false;
  const words = (m[1] ?? '').split(/\s+/).filter(Boolean);
  const [sub, arg] = words;
  // /perfview blackframes: print the black-frame watcher's incidents to chat and download its JSON, through the same download path as `save`.
  if (sub?.toLowerCase() === 'blackframes' && words.length === 1) {
    const bf = deps.blackFrames?.() ?? null;
    if (!bf) { deps.print('/perfview blackframes: the black-frame watcher is not on this page (open it with ?blackframe=1 on a dev or overrides build).'); return true; }
    for (const line of bf.lines) deps.print(line);
    deps.download(`dwblackframes-${deps.now().toISOString().replace(/[:.]/g, '-')}.json`, bf.json + '\n');
    return true;
  }
  const verb = sub?.toLowerCase();
  if ((verb === 'record' && words.length <= 2) || (verb === 'recordings' && words.length === 1)) {
    if (arg !== undefined && !NAME_RE.test(arg)) { deps.print(`/perfview record: bad label "${arg}". ${USAGE}`); return true; }
    const rec = deps.recorder?.() ?? null;
    if (!rec) deps.print(`/perfview ${verb}: not ready yet (enter the world first).`);
    else if (verb === 'record') rec.start(arg);
    else rec.downloadAll();
    return true;
  }
  if (sub?.toLowerCase() !== 'save' || arg === undefined || words.length > 2) { deps.print(USAGE); return true; }
  if (!NAME_RE.test(arg)) { deps.print(`/perfview save: bad name "${arg}". ${USAGE}`); return true; }
  const state = deps.read();
  if (!state) { deps.print('/perfview save: no position yet (enter the world first).'); return true; }
  const scenario = buildScenario({ ...state, name: arg, at: deps.now() });
  const fileName = `dwscene-${arg}.json`;
  deps.download(fileName, JSON.stringify(scenario, null, 2) + '\n');
  for (const w of cameraWarnings(state.camera, state.cameraDistance, state.pitchRad)) deps.print(w);
  if (state.activePreset !== state.preset) deps.print(`Note: the frame-time controller had shed to ${state.activePreset}; the scenario records the chosen preset ${state.preset}.`);
  deps.print(`Saved ${fileName}: run "npx tsx tools/perf-scenario.ts import ${fileName}" to add it to perf-lab/scenarios.`);
  return true;
}

/** What `readCaptureState` reads, typed as the slices of the real classes main.ts holds (a rename in any of them fails the build here). */
export interface CaptureReadDeps {
  gameStarted: () => boolean;
  movementSync: Pick<MovementSync, 'peekFrame'> | null;
  syncPositionNow: () => PlayerPosition;
  camera: Pick<CameraController, 'playerYaw' | 'pitch' | 'cameraDistance' | 'isFirstPerson' | 'isLookingDown' | 'cameraYawOffset'>;
  gfx: { get(): { chosen: string; active: string } } | null;
  degradeLod: Pick<DegradeLod, 'prefs'>;
  landblockObjects: Pick<LandblockObjectStreamer, 'loadRadius'>;
  /** The far-terrain detail row's stored value (main.ts farTerrainSetting): any stored value, read as an index. */
  farTerrainDetail?: () => unknown;
  /** The Distant Trees box's stored value (main.ts farScenerySetting). */
  farScenery?: () => unknown;
  skybox: Pick<SkyboxRenderer, 'currentTimeOfDay' | 'dayGroupIndex'>;
  serverObjects: Pick<ServerObjectManager, 'getAllObjects'> | null;
  viewer: () => { x: number; z: number; guid: number };
  location: Pick<Location, 'search' | 'hostname'>;
  buildId: string;
}

/** The page's state for `buildScenario`; null before the world has started (no position to name). The position is where the body stands NOW (peekFrame), not the last one sent. */
export function readCaptureState(d: CaptureReadDeps): Omit<CaptureState, 'name' | 'at'> | null {
  if (!d.gameStarted() || !d.movementSync || !d.serverObjects) return null;
  const g = d.gfx?.get();
  return {
    frame: d.movementSync.peekFrame(d.syncPositionNow()),
    yaw: d.camera.playerYaw, pitchRad: d.camera.pitch, cameraDistance: d.camera.cameraDistance,
    camera: { firstPerson: d.camera.isFirstPerson, lookingDown: d.camera.isLookingDown, yawOffset: d.camera.cameraYawOffset },
    preset: g?.chosen ?? 'high', activePreset: g?.active ?? g?.chosen ?? 'high',
    degrade: { ...d.degradeLod.prefs }, landscapeDrawDistance: d.landblockObjects.loadRadius,
    ...(d.farTerrainDetail ? { farTerrainDetail: FAR_LOD_SCHEMES.indexOf(farLodSchemeFromSetting(d.farTerrainDetail())) } : {}),
    ...(d.farScenery ? { farScenery: d.farScenery() === true } : {}),
    timeOfDay: d.skybox.currentTimeOfDay, dayGroupIndex: d.skybox.dayGroupIndex,
    search: d.location.search, host: d.location.hostname, buildId: d.buildId,
    objects: d.serverObjects.getAllObjects().values(), viewer: d.viewer(),
  };
}
