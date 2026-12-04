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
import type { ObjsendObject } from '../../telemetry/ObjsendReporter.js';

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
  /** gfxForReport.get().active. */
  preset: string;
  /** degradeLod.prefs. */
  degrade: { degradeDistance: number; adaptiveDegrade: boolean; adaptiveDegradeBias: number };
  /** landblockObjects.loadRadius. */
  landscapeDrawDistance: number;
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
    if (o.guid === viewer.guid || o.wielderId || o.outOfWorld || !o.objCellId) continue;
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
  const host = s.host.toLowerCase();
  // Stage serves from web-stage.acdreamweave.com (deploy/web/env/dreamweave-stage.json).
  const capturedFrom = /(^|[.-])stage([.-]|$)/.test(host) ? 'stage'
    : host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '' ? 'local' : 'prod';
  return {
    schema: 1,
    name: s.name,
    teleport: telelocForYaw(s.frame, s.yaw),
    heading,
    pitch: r2(clamp((num(s.pitchRad, 0) * 180) / Math.PI, -90, 90)),
    // Floored: the pin zooms until the boom is AT OR PAST this value, so rounding down never lands short of the captured notch.
    cameraDistance: clamp(Math.floor(num(s.cameraDistance, 0) * 100) / 100, 0, 1000),
    preset,
    tier: {
      landscapeDrawDistance: clamp(Math.round(num(s.landscapeDrawDistance, 15)), 1, 64),
      degradeDistance: r2(clamp(s.degrade.degradeDistance, 0, 1000)),
      adaptiveDegrade: s.degrade.adaptiveDegrade,
      adaptiveDegradeBias: r2(clamp(s.degrade.adaptiveDegradeBias, -1, 1)),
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
    source: { capturedFrom, buildId: s.buildId, at: s.at.toISOString() },
  };
}

/** What `perfViewChatHandled` needs of the page. */
export interface PerfViewDeps {
  /** Staff (an account the server marks Admin/Arch, or PSR). Read at the time of the command, not at load. */
  isStaff: () => boolean;
  /** diagnosticsOn(): the page loaded with `?diag=1` (DreamWeave) or the upstream edition. */
  diagnosticsOn: () => boolean;
  /** The page's state, without a name; null while the player has no position yet. */
  read: () => Omit<CaptureState, 'name' | 'at'> | null;
  now: () => Date;
  /** Offer the text as a browser download. */
  download: (fileName: string, text: string) => void;
  /** One chat line to the player. */
  print: (line: string) => void;
}

const PERFVIEW_RE = /^\s*\/perfview(?:\s+(.*?))?\s*$/i;
const USAGE = 'Usage: /perfview save <name>  (name: lowercase letters, digits and hyphens)';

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
  if (sub?.toLowerCase() !== 'save' || arg === undefined || words.length > 2) { deps.print(USAGE); return true; }
  if (!NAME_RE.test(arg)) { deps.print(`/perfview save: bad name "${arg}". ${USAGE}`); return true; }
  const state = deps.read();
  if (!state) { deps.print('/perfview save: no position yet (enter the world first).'); return true; }
  const scenario = buildScenario({ ...state, name: arg, at: deps.now() });
  const fileName = `dwscene-${arg}.json`;
  deps.download(fileName, JSON.stringify(scenario, null, 2) + '\n');
  deps.print(`Saved ${fileName}: run "npx tsx tools/perf-scenario.ts import ${fileName}" to add it to perf-lab/scenarios.`);
  return true;
}
