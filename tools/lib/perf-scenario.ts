/**
 * perf-scenario - the perf lab's scenario library (docs/superpowers/specs/2026-12-03-perf-lab-plan.md section 4, PR1): the schema (v1),
 * validation, the canonical file form, loading scenarios and sets from perf-lab/, and the page-side tasks that put a live
 * session into a scenario (`gotoScenarioTask`) and pin its settings (`applyPinsTask`).
 *
 * `applyPinsTask` is THE pin implementation: every later live perf tool calls it and never carries pin code of its own
 * (plan section 5). It reuses the census and gfx-ab helpers rather than re-implementing them: the tier rows go through
 * gfx-ab's TIER_OPTIONS_JS, the camera boom through camera-pins' cameraZoomToJs, the sky emitters through
 * HIDE_SKY_EMITTERS_JS, and the clock and day group through the same acDebug calls draw-census-live makes.
 *
 * Units: `heading` is compass degrees (0 = north, 90 = east, clockwise: the radar's sense), `pitch` is degrees with + up,
 * `cameraDistance` is the boom length in metres (the player's wheel-notch zoom, so it lands on the first notch at or past it).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GFX_PRESET_ORDER, type GfxPreset } from '../../packages/renderer/src/dreamweave/gfx/contract.ts';
import { TIER_ROWS } from '../../packages/renderer/src/dreamweave/gfx/qualityTiers.ts';
import { acHeadingFromQuaternion, acHeadingToYaw } from '../../packages/renderer/src/scene/AcHeading.ts';
import { cameraZoomToJs } from './camera-pins.ts';
import { farLimitBoom } from '../../packages/renderer/src/dreamweave/perf/cameraFarLimit.ts';
import { presetEffects } from '../../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
// crowd-spawn imports this file back; every use is inside a function, so the cycle never reads a binding before it exists.
import { applyCrowdSpot, crowdSpotFromEnv } from './crowd-spots.ts';
import { CrowdTargetError, assertLocalCrowdPage, crowdPlanProblems, godOwedPath, restoreOwedPath } from './crowd-spawn.ts';
import { HIDE_SKY_EMITTERS_JS, TIER_OPTIONS_JS, textureTierSettledJs } from './gfx-ab-lib.ts';
import { RealmError, enterRealmTask, readRealmTask, restoreRealmTask, runPrepTask, uninstallChatTapJs } from './perf-realm.ts';

export const SCENARIO_SCHEMA = 1;
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const PERF_LAB_DIR = join(REPO_ROOT, 'perf-lab');
export const SCENARIO_DIR = join(PERF_LAB_DIR, 'scenarios');
export const SETS_FILE = join(PERF_LAB_DIR, 'sets.json');

export interface ScenarioTier {
  landscapeDrawDistance: number;
  degradeDistance: number;
  adaptiveDegrade: boolean;
  /** -1..1 */
  adaptiveDegradeBias: number;
  /** The far-terrain LOD row (0 Retail, 1 Medium, 2 High; qualityTiers.ts `farTerrainDetail`). Absent: the preset's own value. */
  farTerrainDetail?: number;
  /** The Distant Trees box (qualityTiers.ts `farScenery`). Absent: the preset's own value. */
  farScenery?: boolean;
}

export interface ScenarioPins {
  /** ?degmul= (the degrade controller pinned to this value; -1..1). A URL switch: the tool puts it in the page URL and the pin check reads it back. */
  degmul: number;
  /** ?renderAdapt= (0 = off). Also a URL switch, checked from the page URL. */
  renderAdapt: number;
  /** Fraction of the day the clock is frozen at (0.5 noon). */
  timeOfDay: number;
  /** A DAT day-group index or name (acDebug.pinDayGroup). */
  dayGroup: number | string;
  skyEmitters: 'hidden' | 'shown';
}

/**
 * A ring of spawned objects around the scenario position, in compass terms: `radiusM` from the player, +-`jitterM` (deterministic, no random
 * draw), spread over `arcDeg` degrees centred on the scenario heading (360 = all the way round; default 360).
 */
export interface SpawnRing { radiusM: number; jitterM?: number; arcDeg?: number }
/** A spot in metres from the scenario position: east and north (the compass axes). */
export interface SpawnOffset { eastM: number; northM: number }
/**
 * One group of server objects the perf session creates around the scenario position (tools/lib/crowd-spawn.ts): `count` of weenie `wcid` on a `ring`,
 * or one per explicit offset. Local server only; they are real (persisted until deleted or expired) creatures, removed by the session's cleanup.
 */
export interface SpawnEntry { wcid: number; count?: number; ring?: SpawnRing; offsets?: SpawnOffset[]; stands?: SpawnStand[] }
/**
 * An explicit stand point: the `@teleloc` the character stands on to create ONE object, and the compass heading it faces there. ACE puts the object 5 m ahead
 * along that heading (`@createliveops`: Position.InFrontOf), so the spot the object fills is the stand point plus 5 m along `heading`. A stand skips the terrain
 * height and landblock checks the ring and offsets forms need (the teleloc already says the cell and the height: indoors there is no terrain), and each stand has
 * its own heading, so a crowd can be created from outside it. The teleloc's quaternion must agree with `heading` within 0.5 degrees.
 */
export interface SpawnStand { teleloc: string; heading: number }

/** `spawn` is read by crowd-spawn (goto / perf-ablate / perf-ab); `expect` by the settle gate (perf-world-reset, perf-ablate --settle-population). */
export interface ScenarioPopulation {
  mode: 'live' | 'hidden';
  /**
   * The crowd's identity: the name of its ledger (~/perf-lab/crowd/<crowdId>.json) instead of the scenario's own name, so every variant of one location (day, night, N=20,
   * N=40) shares ONE ledger and one crowd. With it, the spawn step counts as crowd members only the ledger's guids that are still present (a natural creature of the same
   * wcid in the area is not the crowd), and the crowd is judged for movement across a run (crowd-spawn's stationarity gate). A scenario with a crowdId and NO spawn is the
   * location with an empty crowd (the N=0 variant): it spawns nothing, and its `expect` is what judges that no crowd member is left standing.
   */
  crowdId?: string;
  /** Objects the session spawns after the teleport arrives and before the pins (mode must be 'live'); `expect.byWcid` then counts them too. */
  spawn?: SpawnEntry[];
  /**
   * Creatures that are ALREADY world content at planned spots (a density realm, tools/gen-ml-fight-replay.ts --density-sql): nothing is spawned, deleted or ledgered. Each entry is the
   * `offsets` form of a spawn entry (metres east/north of the scenario position). Its only consumer is the stationarity gate (crowd-spawn fixedCrowdMembers): the members are the
   * objects the client holds whose wcid matches and that stand nearest a planned spot of that wcid, within FIXED_MATCH_M (1 m). Mutually exclusive with `spawn`.
   */
  fixed?: SpawnEntry[];
  expect?: { radiusM: number; byWcid: Record<string, number>; tolerancePct: number };
  /**
   * The spawned crowd FIGHTS the character for the whole measurement (perf-ablate's `ml-fight-replay-combat`): the stationarity gate does not apply (a fighting pack moves by design),
   * and perf-ablate holds the run to a combat gate instead (tools/lib/combat-gate.ts: creatures engaged in every slice and a fight that keeps talking over the run: COMBAT_CHAT_RULE_TEXT). Needs `spawn` or `fixed` (a density realm's static creatures: goto sends the fight start after the arrival). The
   * scenario's prep must make the character attackable and survivable, and the restore tool undoes it (COMBAT_PREP / COMBAT_RESTORE in the same file).
   */
  combat?: true;
}

/** Most objects one scenario may spawn: every one is a teleport, a command and a delete. */
export const MAX_SPAWN_TOTAL = 120;
/** The furthest a spawned object may sit from the scenario position, m (the spawn step reads terrain around the player for its stand points). */
export const MAX_SPAWN_RADIUS_M = 120;

export interface ScenarioMeasure {
  /** Read by `goto` / gotoScenarioTask. */
  settleMs: number;
  /** NO CONSUMER YET (the recorder PRs read secs, throttle and motion). */
  secs: number;
  throttle: number;
  motion: 'still' | 'turn';
}

/** NO CONSUMER YET: provenance only. */
export interface ScenarioSource {
  capturedFrom: 'stage' | 'prod' | 'local';
  buildId: string;
  /** ISO time. */
  at: string;
}

export interface PerfScenario {
  schema: 1;
  name: string;
  /** A full admin command: `@teleloc 0xLLLLCCCC [x y z] qw qx qy qz`. */
  teleport: string;
  /**
   * The realm the scenario stands in (ACE realm id, 0 = retail). Optional: a scenario that omits it means retail realm 0: goto reads `@realm` and, when the account
   * is left in another realm by an earlier run, returns it to realm 0 (verified) before the teleport (`@teleloc` keeps the instance, so a stale realm lands the character
   * in an empty copy of the landblock). A server that never answers `@realm` is left alone (the pre-realm behaviour).
   * With it, goto sends `@telerealm <realm>` BEFORE the teleport (`@teleloc` keeps the instance) and VERIFIES the realm from the server's `@realm` reply
   * (`[REALM] id=<n> ...`), before the teleport and again after the arrival; a realm that never reads back fails the run (a leaked realm skews every later run).
   */
  realm?: number;
  /**
   * Admin commands sent, in order, BEFORE the teleport (and before the realm switch): `["@attackable off"]`. Each starts with `@` and is one line; the
   * tool-owned commands (@teleloc, @telerealm, @createliveops, @delete) are refused, because goto and the crowd step own them.
   */
  prep?: string[];
  /**
   * Facing, in compass degrees clockwise from north (0 = N, 90 = E, 180 = S), [0, 360). The teleport's quaternion must agree
   * (validated within 0.5 degrees); the pin sets the camera yaw from this field.
   */
  heading: number;
  /** Camera pitch in degrees, + = looking up, 0 = the retail default view: written to CameraController.pitch and read back after frames have run. */
  pitch: number;
  /**
   * Camera boom in metres. The pin resets the zoom, sets the pitch, then zooms out by wheel notches until the boom is AT OR PAST this value
   * (retail's far limit depends on the pitch, so the pitch goes first), so the result is the first notch at or beyond it, never short of it. 0 = the default boom (no notches). When retail's far limit stops the
   * zoom short of the asked value the pin FAILS (it is not silently accepted).
   */
  cameraDistance: number;
  preset: GfxPreset;
  tier: ScenarioTier;
  pins: ScenarioPins;
  population: ScenarioPopulation;
  measure: ScenarioMeasure;
  source: ScenarioSource;
  /** Free text: why the scenario exists and how its numbers were derived (name the reference point). Not read by any tool. */
  notes?: string;
}

/** Most prep commands a scenario may list. */
export const MAX_PREP = 8;
/** A prep command: `@name` then optional arguments, one line, at most 120 characters. */
export const PREP_RE = /^@[A-Za-z][A-Za-z0-9_-]*(?: [^\r\n]*)?$/;
/** Commands the tools own (goto's teleport and realm switch, the crowd step's create and delete): a prep list may not carry them. */
export const PREP_FORBIDDEN = ['@teleloc', '@telerealm', '@createliveops', '@create', '@delete'];

/** The slack the boom pin allows below the wanted boom (judgePins), and the check rule allows above the far-limit-reachable one. */
export const BOOM_TOLERANCE_M = 1e-6;
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const NUM = '-?\\d+(?:\\.\\d+)?';
export const TELEPORT_RE = new RegExp(`^@teleloc 0x[0-9A-Fa-f]{8} \\[${NUM} ${NUM} ${NUM}\\] ${NUM} ${NUM} ${NUM} ${NUM}$`);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Collects errors with a path prefix. */
class Errors {
  readonly list: string[] = [];
  add(path: string, msg: string): void { this.list.push(`${path}: ${msg}`); }
}

function checkKeys(e: Errors, path: string, o: Record<string, unknown>, allowed: readonly string[]): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) e.add(path ? `${path}.${k}` : k, 'unknown field');
}

function num(e: Errors, path: string, v: unknown, lo: number, hi: number, integer = false): void {
  if (!isNum(v)) { e.add(path, 'must be a number'); return; }
  if (v < lo || v > hi) e.add(path, `must be in ${lo}..${hi} (got ${v})`);
  else if (integer && !Number.isInteger(v)) e.add(path, `must be an integer (got ${v})`);
}

function section(e: Errors, root: Record<string, unknown>, key: string, keys: readonly string[]): Record<string, unknown> | null {
  const v = root[key];
  if (!isObj(v)) { e.add(key, 'missing or not an object'); return null; }
  checkKeys(e, key, v, keys);
  return v;
}

function validateSpawn(e: Errors, spawn: unknown, mode: unknown, field = 'population.spawn'): void {
  if (!Array.isArray(spawn) || spawn.length === 0) { e.add(field, 'must be a non-empty list of { wcid, count, ring }, { wcid, offsets } or { wcid, stands }'); return; }
  if (mode === 'hidden') e.add(field, 'needs population.mode "live" (a hidden population shows nothing to measure)');
  let total = 0;
  spawn.forEach((raw, i) => {
    const p = `${field}[${i}]`;
    if (!isObj(raw)) { e.add(p, 'must be an object'); return; }
    checkKeys(e, p, raw, ['wcid', 'count', 'ring', 'offsets', 'stands']);
    num(e, `${p}.wcid`, raw.wcid, 1, 0x7fffffff, true);
    const hasRing = raw.ring !== undefined, hasOffsets = raw.offsets !== undefined, hasStands = raw.stands !== undefined;
    if ([hasRing, hasOffsets, hasStands].filter(Boolean).length !== 1) { e.add(p, 'needs exactly one of "ring" (with "count"), "offsets" or "stands"'); return; }
    if (hasStands) {
      if (raw.count !== undefined) e.add(`${p}.count`, 'is only for a ring (stands list their own points)');
      if (!Array.isArray(raw.stands) || raw.stands.length === 0) { e.add(`${p}.stands`, 'must be a non-empty list of { teleloc, heading }'); return; }
      total += raw.stands.length;
      raw.stands.forEach((st: unknown, j: number) => {
        const q = `${p}.stands[${j}]`;
        if (!isObj(st)) { e.add(q, 'must be { teleloc, heading }'); return; }
        checkKeys(e, q, st, ['teleloc', 'heading']);
        if (typeof st.teleloc !== 'string' || !TELEPORT_RE.test(st.teleloc)) { e.add(`${q}.teleloc`, 'must be "@teleloc 0xLLLLCCCC [x y z] qw qx qy qz"'); return; }
        if (!isNum(st.heading) || st.heading < 0 || st.heading >= 360) { e.add(`${q}.heading`, 'must be compass degrees in [0, 360)'); return; }
        const quat = parseTeleport(st.teleloc).q;
        const len = Math.hypot(quat.w, quat.x, quat.y, quat.z);
        if (Math.abs(len - 1) > 1e-3) { e.add(`${q}.teleloc`, `quaternion must have unit length within 1e-3 (got ${len.toFixed(4)})`); return; }
        const compass = ((-acHeadingFromQuaternion(quat.w, quat.x, quat.y, quat.z) * 180) / Math.PI + 720) % 360;
        if (Math.abs(((compass - st.heading + 540) % 360) - 180) > 0.5) e.add(`${q}.teleloc`, `quaternion faces compass ${compass.toFixed(2)}, but heading is ${st.heading} (must agree within 0.5 degrees)`);
      });
      return;
    }
    if (hasRing) {
      num(e, `${p}.count`, raw.count, 1, MAX_SPAWN_TOTAL, true);
      if (isNum(raw.count)) total += raw.count;
      if (!isObj(raw.ring)) { e.add(`${p}.ring`, 'must be an object { radiusM, jitterM?, arcDeg? }'); return; }
      checkKeys(e, `${p}.ring`, raw.ring, ['radiusM', 'jitterM', 'arcDeg']);
      num(e, `${p}.ring.radiusM`, raw.ring.radiusM, 6, MAX_SPAWN_RADIUS_M);
      if (raw.ring.jitterM !== undefined) {
        num(e, `${p}.ring.jitterM`, raw.ring.jitterM, 0, 50);
        if (isNum(raw.ring.jitterM) && isNum(raw.ring.radiusM) && raw.ring.jitterM * 1.5 > raw.ring.radiusM - 1) e.add(`${p}.ring.jitterM`, 'is too large for the radius (the ring would reach the player)');
        if (isNum(raw.ring.jitterM) && isNum(raw.ring.radiusM) && raw.ring.radiusM + raw.ring.jitterM * 1.12 > MAX_SPAWN_RADIUS_M) e.add(`${p}.ring.radiusM`, `radius plus jitter must stay within ${MAX_SPAWN_RADIUS_M} m`);
      }
      if (raw.ring.arcDeg !== undefined) num(e, `${p}.ring.arcDeg`, raw.ring.arcDeg, 10, 360);
    } else {
      if (raw.count !== undefined) e.add(`${p}.count`, 'is only for a ring (offsets list their own spots)');
      if (!Array.isArray(raw.offsets) || raw.offsets.length === 0) { e.add(`${p}.offsets`, 'must be a non-empty list of { eastM, northM }'); return; }
      total += raw.offsets.length;
      raw.offsets.forEach((o: unknown, j: number) => {
        const q = `${p}.offsets[${j}]`;
        if (!isObj(o)) { e.add(q, 'must be { eastM, northM }'); return; }
        checkKeys(e, q, o, ['eastM', 'northM']);
        num(e, `${q}.eastM`, o.eastM, -MAX_SPAWN_RADIUS_M, MAX_SPAWN_RADIUS_M);
        num(e, `${q}.northM`, o.northM, -MAX_SPAWN_RADIUS_M, MAX_SPAWN_RADIUS_M);
        if (isNum(o.eastM) && isNum(o.northM) && Math.hypot(o.eastM, o.northM) > MAX_SPAWN_RADIUS_M) e.add(q, `is further than ${MAX_SPAWN_RADIUS_M} m from the scenario position`);
        if (isNum(o.eastM) && isNum(o.northM) && Math.hypot(o.eastM, o.northM) < 3) e.add(q, 'is within 3 m of the player');
      });
    }
  });
  if (total > MAX_SPAWN_TOTAL) e.add(field, `${field === 'population.spawn' ? 'spawns' : 'lists'} ${total} objects; at most ${MAX_SPAWN_TOTAL}`);
}

/** Every problem with `raw` as a schema-v1 scenario (empty = valid). */
export function validateScenario(raw: unknown): string[] {
  const e = new Errors();
  if (!isObj(raw)) return ['scenario: must be a JSON object'];
  checkKeys(e, '', raw, ['schema', 'name', 'teleport', 'realm', 'prep', 'heading', 'pitch', 'cameraDistance', 'preset', 'tier', 'pins', 'population', 'measure', 'source', 'notes']);
  if (raw.schema !== SCENARIO_SCHEMA) e.add('schema', `must be ${SCENARIO_SCHEMA} (got ${JSON.stringify(raw.schema)})`);
  if (typeof raw.name !== 'string' || !NAME_RE.test(raw.name)) e.add('name', 'must be lowercase letters, digits and hyphens, starting with a letter or digit');
  if (typeof raw.teleport !== 'string' || !TELEPORT_RE.test(raw.teleport)) e.add('teleport', 'must be "@teleloc 0xLLLLCCCC [x y z] qw qx qy qz"');
  if (raw.realm !== undefined) num(e, 'realm', raw.realm, 0, 65535, true);
  if (raw.prep !== undefined) {
    if (!Array.isArray(raw.prep) || raw.prep.length === 0 || raw.prep.length > MAX_PREP) e.add('prep', `must be a list of 1 to ${MAX_PREP} admin commands`);
    else raw.prep.forEach((c: unknown, i: number) => {
      if (typeof c !== 'string' || c.length > 120 || !PREP_RE.test(c)) e.add(`prep[${i}]`, 'must be one admin command line starting with "@" (at most 120 characters)');
      else if (PREP_FORBIDDEN.includes(c.split(' ')[0].toLowerCase())) e.add(`prep[${i}]`, `${c.split(' ')[0]} is owned by the tools (goto's teleport and realm switch, the crowd step), so it cannot be a prep command`);
    });
  }
  num(e, 'heading', raw.heading, 0, 360);
  if (typeof raw.teleport === 'string' && TELEPORT_RE.test(raw.teleport) && isNum(raw.heading)) {
    const q = parseTeleport(raw.teleport).q;
    const len = Math.hypot(q.w, q.x, q.y, q.z);
    if (Math.abs(len - 1) > 1e-3) e.add('teleport', `quaternion must have unit length within 1e-3 (got ${len.toFixed(4)})`);
    else {
      const compass = ((-acHeadingFromQuaternion(q.w, q.x, q.y, q.z) * 180) / Math.PI + 720) % 360;
      const diff = Math.abs(((compass - raw.heading + 540) % 360) - 180);
      if (diff > 0.5) e.add('teleport', `quaternion faces compass ${compass.toFixed(2)}, but heading is ${raw.heading} (must agree within 0.5 degrees)`);
    }
  }
  if (isNum(raw.heading) && raw.heading === 360) e.add('heading', 'must be below 360 (0 = north)');
  num(e, 'pitch', raw.pitch, -90, 90);
  num(e, 'cameraDistance', raw.cameraDistance, 0, 1000);
  if (isNum(raw.pitch) && isNum(raw.cameraDistance) && raw.pitch >= -90 && raw.pitch <= 90) {
    // The pin zooms by wheel notches and retail's far limit stops it (judgePins' 'far-limit'): a boom past farLimitBoom at this pitch can never be pinned.
    // That is the limit itself; the notches stop at or below it (the first live run's zoom stopped at 10.036 m of 11.007 m), so a boom just under it may still fall short.
    const reach = farLimitBoom((raw.pitch * Math.PI) / 180);
    if (raw.cameraDistance > reach + BOOM_TOLERANCE_M) e.add('cameraDistance', `${raw.cameraDistance} is past the far-limit-reachable boom at pitch ${raw.pitch} (${reach.toFixed(3)} m, retail's CAMERA_FAR_LIMIT): the zoom stops short of it, so the pin could never hold it`);
  }
  if (typeof raw.preset !== 'string' || !GFX_PRESET_ORDER.includes(raw.preset as GfxPreset)) e.add('preset', `must be one of ${GFX_PRESET_ORDER.join(', ')}`);
  if (raw.notes !== undefined && typeof raw.notes !== 'string') e.add('notes', 'must be a string');

  const tier = section(e, raw, 'tier', ['landscapeDrawDistance', 'degradeDistance', 'adaptiveDegrade', 'adaptiveDegradeBias', 'farTerrainDetail', 'farScenery']);
  if (tier) {
    num(e, 'tier.landscapeDrawDistance', tier.landscapeDrawDistance, 1, 64, true);
    num(e, 'tier.degradeDistance', tier.degradeDistance, 0, 1000);
    if (typeof tier.adaptiveDegrade !== 'boolean') e.add('tier.adaptiveDegrade', 'must be a boolean');
    num(e, 'tier.adaptiveDegradeBias', tier.adaptiveDegradeBias, -1, 1);
    if (tier.farTerrainDetail !== undefined) num(e, 'tier.farTerrainDetail', tier.farTerrainDetail, 0, 2, true);
    if (tier.farScenery !== undefined && typeof tier.farScenery !== 'boolean') e.add('tier.farScenery', 'must be a boolean');
  }
  const pins = section(e, raw, 'pins', ['degmul', 'renderAdapt', 'timeOfDay', 'dayGroup', 'skyEmitters']);
  if (pins) {
    num(e, 'pins.degmul', pins.degmul, -1, 1);
    num(e, 'pins.renderAdapt', pins.renderAdapt, 0, 1, true);
    num(e, 'pins.timeOfDay', pins.timeOfDay, 0, 1);
    if (isNum(pins.timeOfDay) && pins.timeOfDay === 1) e.add('pins.timeOfDay', 'must be below 1 (a day fraction)');
    const g = pins.dayGroup;
    if (!((isNum(g) && Number.isInteger(g) && g >= 0) || (typeof g === 'string' && g.length > 0))) e.add('pins.dayGroup', 'must be a DAT index (integer >= 0) or a non-empty group name');
    if (pins.skyEmitters !== 'hidden' && pins.skyEmitters !== 'shown') e.add('pins.skyEmitters', 'must be "hidden" or "shown"');
  }
  const pop = section(e, raw, 'population', ['mode', 'crowdId', 'spawn', 'fixed', 'expect', 'combat']);
  if (pop) {
    if (pop.mode !== 'live' && pop.mode !== 'hidden') e.add('population.mode', 'must be "live" or "hidden"');
    if (pop.crowdId !== undefined) {
      if (typeof pop.crowdId !== 'string' || !NAME_RE.test(pop.crowdId)) e.add('population.crowdId', 'must be lowercase letters, digits and hyphens, starting with a letter or digit');
    }
    if (pop.spawn !== undefined) validateSpawn(e, pop.spawn, pop.mode);
    if (pop.fixed !== undefined) {
      validateSpawn(e, pop.fixed, pop.mode, 'population.fixed');
      if (pop.spawn !== undefined) e.add('population.fixed', 'cannot be combined with population.spawn (fixed creatures are world content, spawned ones are the session\'s own)');
      if (Array.isArray(pop.fixed)) pop.fixed.forEach((f: unknown, i: number) => { if (isObj(f) && f.offsets === undefined) e.add(`population.fixed[${i}]`, 'must use the "offsets" form (a planned spot, not a ring or a stand)'); });
    }
    if (pop.combat !== undefined) {
      if (pop.combat !== true) e.add('population.combat', 'must be true when present (omit it for a standing crowd)');
      else if (pop.spawn === undefined && pop.fixed === undefined) e.add('population.combat', 'needs population.spawn or population.fixed (a fight needs a crowd to fight)');
    }
    if (pop.expect !== undefined) {
      if (!isObj(pop.expect)) e.add('population.expect', 'must be an object');
      else {
        checkKeys(e, 'population.expect', pop.expect, ['radiusM', 'byWcid', 'tolerancePct']);
        num(e, 'population.expect.radiusM', pop.expect.radiusM, 1, 1000);
        num(e, 'population.expect.tolerancePct', pop.expect.tolerancePct, 0, 100);
        if (!isObj(pop.expect.byWcid)) e.add('population.expect.byWcid', 'must be an object of wcid -> count');
        else for (const [k, v] of Object.entries(pop.expect.byWcid)) {
          if (!/^\d+$/.test(k)) e.add(`population.expect.byWcid.${k}`, 'key must be a decimal wcid');
          if (!isNum(v) || !Number.isInteger(v) || v < 0) e.add(`population.expect.byWcid.${k}`, 'must be a non-negative integer');
        }
      }
    }
  }
  const m = section(e, raw, 'measure', ['settleMs', 'secs', 'throttle', 'motion']);
  if (m) {
    num(e, 'measure.settleMs', m.settleMs, 0, 600_000, true);
    num(e, 'measure.secs', m.secs, 1, 3600);
    num(e, 'measure.throttle', m.throttle, 1, 64);
    if (m.motion !== 'still' && m.motion !== 'turn') e.add('measure.motion', 'must be "still" or "turn"');
  }
  // The plan checks need the spots themselves, so they run only on a scenario whose own fields are sound (a bad teleport has no origin to plan from).
  if (e.list.length === 0 && pop && pop.spawn !== undefined) e.list.push(...crowdPlanProblems(raw as unknown as PerfScenario));
  const src = section(e, raw, 'source', ['capturedFrom', 'buildId', 'at']);
  if (src) {
    if (src.capturedFrom !== 'stage' && src.capturedFrom !== 'prod' && src.capturedFrom !== 'local') e.add('source.capturedFrom', 'must be "stage", "prod" or "local"');
    if (typeof src.buildId !== 'string') e.add('source.buildId', 'must be a string');
    if (typeof src.at !== 'string' || !Number.isFinite(Date.parse(src.at))) e.add('source.at', 'must be an ISO time');
  }
  return e.list;
}

/** Parse + validate scenario text; throws one Error listing every problem. */
export function parseScenario(text: string, what = 'scenario'): PerfScenario {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (err) { throw new Error(`${what}: not JSON (${(err as Error).message})`); }
  const errs = validateScenario(raw);
  if (errs.length) throw new Error(`${what}: ${errs.length} problem(s)\n  ${errs.join('\n  ')}`);
  return raw as PerfScenario;
}

function serializeSpawnEntry(e: SpawnEntry): Record<string, unknown> {
  return {
    wcid: e.wcid,
    ...(e.count === undefined ? {} : { count: e.count }),
    ...(e.ring === undefined ? {} : { ring: { radiusM: e.ring.radiusM, ...(e.ring.jitterM === undefined ? {} : { jitterM: e.ring.jitterM }), ...(e.ring.arcDeg === undefined ? {} : { arcDeg: e.ring.arcDeg }) } }),
    ...(e.offsets === undefined ? {} : { offsets: e.offsets.map((o) => ({ eastM: o.eastM, northM: o.northM })) }),
    ...(e.stands === undefined ? {} : { stands: e.stands.map((st) => ({ teleloc: st.teleloc, heading: st.heading })) }),
  };
}

/**
 * The canonical file text: fixed key order, 2-space indent, one trailing newline. A parsed scenario serializes to the
 * same bytes however its source file ordered the keys, so `import` of a committed file is a no-op.
 */
export function serializeScenario(s: PerfScenario): string {
  const ordered = {
    schema: s.schema, name: s.name, teleport: s.teleport, ...(s.realm === undefined ? {} : { realm: s.realm }), ...(s.prep === undefined ? {} : { prep: [...s.prep] }), heading: s.heading, pitch: s.pitch, cameraDistance: s.cameraDistance, preset: s.preset,
    tier: { landscapeDrawDistance: s.tier.landscapeDrawDistance, degradeDistance: s.tier.degradeDistance, adaptiveDegrade: s.tier.adaptiveDegrade, adaptiveDegradeBias: s.tier.adaptiveDegradeBias, ...(s.tier.farTerrainDetail === undefined ? {} : { farTerrainDetail: s.tier.farTerrainDetail }), ...(s.tier.farScenery === undefined ? {} : { farScenery: s.tier.farScenery }) },
    pins: { degmul: s.pins.degmul, renderAdapt: s.pins.renderAdapt, timeOfDay: s.pins.timeOfDay, dayGroup: s.pins.dayGroup, skyEmitters: s.pins.skyEmitters },
    population: {
      mode: s.population.mode,
      ...(s.population.crowdId === undefined ? {} : { crowdId: s.population.crowdId }),
      ...(s.population.spawn === undefined ? {} : { spawn: s.population.spawn.map(serializeSpawnEntry) }),
      ...(s.population.fixed === undefined ? {} : { fixed: s.population.fixed.map(serializeSpawnEntry) }),
      ...(s.population.combat === true ? { combat: true } : {}),
      ...(s.population.expect === undefined ? {} : { expect: { radiusM: s.population.expect.radiusM, byWcid: Object.fromEntries(Object.entries(s.population.expect.byWcid).sort(([a], [b]) => Number(a) - Number(b))), tolerancePct: s.population.expect.tolerancePct } }),
    },
    measure: { settleMs: s.measure.settleMs, secs: s.measure.secs, throttle: s.measure.throttle, motion: s.measure.motion },
    source: { capturedFrom: s.source.capturedFrom, buildId: s.source.buildId, at: s.source.at },
    ...(s.notes === undefined ? {} : { notes: s.notes }),
  };
  return JSON.stringify(ordered, null, 2) + '\n';
}

export function scenarioPath(name: string, dir = SCENARIO_DIR): string {
  if (!NAME_RE.test(name)) throw new Error(`bad scenario name ${JSON.stringify(name)}: lowercase letters, digits and hyphens only`);
  return join(dir, `${name}.json`);
}

/** Every scenario name under `dir`, sorted. */
export function listScenarioNames(dir = SCENARIO_DIR): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
}

/** Load + validate `perf-lab/scenarios/<name>.json`; the file's `name` must equal its file name. */
export function loadScenario(name: string, dir = SCENARIO_DIR): PerfScenario {
  const p = scenarioPath(name, dir);
  if (!existsSync(p)) throw new Error(`no scenario "${name}" (${listScenarioNames(dir).join(', ') || 'none present'})`);
  const s = parseScenario(readFileSync(p, 'utf8'), `scenario ${name}`);
  if (s.name !== name) throw new Error(`scenario ${name}: the file's "name" is ${JSON.stringify(s.name)}, it must equal the file name`);
  // CROWD_SPOT=1..3 moves a crowd-ml scenario to another spot of the plateau (crowd-spots.ts); unset or 0 returns the committed scenario unchanged.
  return applyCrowdSpot(s, crowdSpotFromEnv());
}

export interface SetsFile { schema: 1; sets: Record<string, string[] | '*'> }

export function readSets(file = SETS_FILE): SetsFile {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  if (!isObj(raw) || raw.schema !== 1 || !isObj(raw.sets)) throw new Error(`${file}: expected {"schema":1,"sets":{...}}`);
  for (const [k, v] of Object.entries(raw.sets)) {
    if (!NAME_RE.test(k)) throw new Error(`${file}: bad set name ${JSON.stringify(k)}`);
    if (v !== '*' && !(Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string'))) throw new Error(`${file}: set "${k}" must be a non-empty list of scenario names or "*"`);
  }
  return raw as unknown as SetsFile;
}

/** The scenario names of a set; "*" means every scenario file. Every name must exist. */
export function loadSet(name: string, file = SETS_FILE, dir = SCENARIO_DIR): string[] {
  const sets = readSets(file).sets;
  const v = sets[name];
  if (v === undefined) throw new Error(`no set "${name}" (${Object.keys(sets).join(', ')})`);
  const names = v === '*' ? listScenarioNames(dir) : v;
  const missing = names.filter((n) => !existsSync(scenarioPath(n, dir)));
  if (missing.length) throw new Error(`set "${name}" names scenarios with no file: ${missing.join(', ')}`);
  return names;
}

// ---------------------------------------------------------------------------------------------------------------------
// Teleport helpers

/** The upright AC orientation quaternion for a compass heading (degrees clockwise from north), 4 decimals: AC headings turn counter-clockwise. */
export function quatForCompass(deg: number): { qw: number; qx: number; qy: number; qz: number } {
  const half = (-deg * Math.PI) / 360;
  const r = (v: number): number => Math.round(v * 1e4) / 1e4 + 0;
  return { qw: r(Math.cos(half)), qx: 0, qy: 0, qz: r(Math.sin(half)) };
}

/** `@teleloc 0xLLLLCCCC [x y z] qw qx qy qz` for a cell, a landblock-local position and a compass heading. */
export function telelocFor(cell: number, x: number, y: number, z: number, headingDeg: number): string {
  const q = quatForCompass(headingDeg);
  const f = (v: number): string => String(Math.round(v * 100) / 100);
  return `@teleloc 0x${(cell >>> 0).toString(16).toUpperCase().padStart(8, '0')} [${f(x)} ${f(y)} ${f(z)}] ${q.qw} ${q.qx} ${q.qy} ${q.qz}`;
}

/** A parsed `@teleloc` command: the cell, the landblock-local position and the quaternion. */
export function parseTeleport(teleport: string): { cell: number; x: number; y: number; z: number; q: { w: number; x: number; y: number; z: number } } {
  const m = new RegExp(`^@teleloc 0x([0-9A-Fa-f]{8}) \\[(${NUM}) (${NUM}) (${NUM})\\] (${NUM}) (${NUM}) (${NUM}) (${NUM})$`).exec(teleport);
  if (!m) throw new Error(`not a @teleloc command: ${teleport}`);
  const n = m.slice(2).map(Number);
  return { cell: parseInt(m[1], 16) >>> 0, x: n[0], y: n[1], z: n[2], q: { w: n[3], x: n[4], y: n[5], z: n[6] } };
}

/** The landblock half (`0xLLLL`, upper-case digits) of a scenario's teleport cell. */
export function teleportLandblock(teleport: string): number {
  const m = /^@teleloc 0x([0-9A-Fa-f]{4})[0-9A-Fa-f]{4} /.exec(teleport);
  if (!m) throw new Error(`not a @teleloc command: ${teleport}`);
  return parseInt(m[1], 16);
}

/**
 * The scheduler flag that names the place a scenario runs in: `--scene <realm>:0x<LLLL>` (the scenario's realm, 0 when it names none, and the landblock of its teleport,
 * upper-case four-digit hex). A scenario that spawns across a landblock edge is named by the landblock it stands in.
 */
export function sceneFlagFor(s: Pick<PerfScenario, 'teleport' | 'realm'>): string {
  return `--scene ${s.realm ?? 0}:0x${teleportLandblock(s.teleport).toString(16).toUpperCase().padStart(4, '0')}`;
}

/** The camera yaw (CameraController.playerYaw) that faces a compass heading in degrees. */
export function yawForCompass(deg: number): number {
  return acHeadingToYaw((-deg * Math.PI) / 180);
}

// ---------------------------------------------------------------------------------------------------------------------
// Page-side tasks

/** What the pin tasks need of a page (Playwright's Page satisfies it; the tests fake it). */
export interface PerfPage {
  evaluate(js: string): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
}

/** The rows a scenario pins: its preset's tier rows with the scenario's own overrides. */
export function scenarioTierRows(s: Pick<PerfScenario, 'preset' | 'tier'>): Record<string, number | boolean> {
  return { ...TIER_ROWS[s.preset], ...s.tier };
}

/** What the page reports; `judgePins` compares it with the scenario. A field the page could not read is null. */
export interface PinState {
  preset: string | null;
  /** gfx.get().chosenEffects: the effects the chosen preset compiles (an override left behind shows here). */
  chosenEffects: Record<string, boolean> | null;
  degrade: { degradeDistance: number; adaptiveDegradeBias: number; adaptiveDegrade: boolean } | null;
  ldd: number | null;
  tex: { textureFiltering: number; landscapeTextureDetail: number; environmentTextureDetail: number } | null;
  detail: { building: boolean; landscape: boolean } | null;
  highResMounted: boolean | null;
  /** controller.pinned (null when not pinned). */
  degMulPinned: number | null;
  /** The page URL's ?renderAdapt= / ?degmul= (null when absent). */
  urlRenderAdapt: string | null;
  urlDegmul: string | null;
  tod: { frozen?: boolean; timeOfDay?: number } | null;
  group: { name?: string; index?: number; pinned?: boolean } | null;
  /** Sky emitters with an handle: how many are visible, of how many. Null when the page has no emitter list. */
  sky: { visible: number; total: number } | null;
  boom: number | null;
  /** The camera controller's measured frame rate (SceneTool::m_FramesPerSecond), for the short-boom reason; absent when the page does not expose it. */
  fps?: number | null;
  yaw: number | null;
  /** CameraController.pitch (radians, + up), read after frames have run. */
  pitch: number | null;
  /** CameraController.viewPitch (the pitch rendered last frame): context, not judged. */
  viewPitch: number | null;
  /** The server's view of where the player is: the last-sent cell and the landblock-local x/y. */
  position: { cellId: number; x: number; y: number } | null;
  /** `__ac.farTerrainDetail` (the row's stored value); absent when the page does not expose it. Judged only for a scenario that sets tier.farTerrainDetail. */
  farTerrainDetail?: number | null;
  /** `__ac.farScenery` (the Distant Trees box); absent or null on a page from before the box, which draws no far trees: judged there, as false, only for a scenario that sets tier.farScenery. */
  farScenery?: boolean | null;
  /** Errors the apply step caught (a setter that threw, a missing sky emitter list). Always empty on a pure read. */
  errors: string[];
}

/** `reason` names a known cause of a failed check (cameraDistance: 'far-limit' = the boom is past what retail's far limit allows at the pinned pitch). */
export interface PinCheck { pin: string; want: unknown; got: unknown; ok: boolean; reason?: string }
export interface PinReport { held: boolean; checks: PinCheck[]; state: PinState }

/** How close (metres, landblock-local) the server's position must be to the teleport target. */
export const ARRIVE_TOLERANCE_M = 2;

const near = (a: number | null | undefined, b: number, tol: number): boolean => typeof a === 'number' && Math.abs(a - b) <= tol;
const wrapPi = (a: number): number => { let r = a % (2 * Math.PI); if (r <= -Math.PI) r += 2 * Math.PI; else if (r > Math.PI) r -= 2 * Math.PI; return r; };

/** Whether the server's position is at the scenario's teleport target: the same cell, x and y within ARRIVE_TOLERANCE_M. */
export function atTeleportTarget(teleport: string, pos: PinState['position']): boolean {
  if (!pos) return false;
  const t = parseTeleport(teleport);
  return pos.cellId >>> 0 === t.cell && Math.abs(pos.x - t.x) <= ARRIVE_TOLERANCE_M && Math.abs(pos.y - t.y) <= ARRIVE_TOLERANCE_M;
}

/** Which pins hold: pure, so a test can feed it any page state. Every pin the scenario sets is judged from a value the page read. */
export function judgePins(s: PerfScenario, st: PinState): PinReport {
  const rows = scenarioTierRows(s);
  const checks: PinCheck[] = [];
  const add = (pin: string, want: unknown, got: unknown, ok: boolean, reason?: string): void => { checks.push(reason === undefined || ok ? { pin, want, got, ok } : { pin, want, got, ok, reason }); };
  add('errors', [], st.errors, st.errors.length === 0);
  add('position', s.teleport, st.position, atTeleportTarget(s.teleport, st.position));
  add('preset', s.preset, st.preset, st.preset === s.preset);
  const want = presetEffects(s.preset) as Record<string, boolean>;
  const ce = st.chosenEffects;
  add('chosenEffects', want, ce, ce !== null && Object.keys(want).every((k) => !!ce[k] === !!want[k]) && Object.keys(ce).every((k) => k in want));
  const d = st.degrade;
  add('degradeDistance', rows.degradeDistance, d?.degradeDistance ?? null, near(d?.degradeDistance, rows.degradeDistance as number, 1e-6));
  add('adaptiveDegradeBias', rows.adaptiveDegradeBias, d?.adaptiveDegradeBias ?? null, near(d?.adaptiveDegradeBias, rows.adaptiveDegradeBias as number, 1e-6));
  add('adaptiveDegrade', rows.adaptiveDegrade, d?.adaptiveDegrade ?? null, d?.adaptiveDegrade === rows.adaptiveDegrade);
  add('landscapeDrawDistance', rows.landscapeDrawDistance, st.ldd, st.ldd === rows.landscapeDrawDistance);
  if (s.tier.farTerrainDetail !== undefined) add('farTerrainDetail', s.tier.farTerrainDetail, st.farTerrainDetail ?? null, st.farTerrainDetail === s.tier.farTerrainDetail);
  if (s.tier.farScenery !== undefined || typeof st.farScenery === 'boolean') add('farScenery', rows.farScenery, st.farScenery ?? false, (st.farScenery ?? false) === rows.farScenery);
  for (const k of ['textureFiltering', 'landscapeTextureDetail', 'environmentTextureDetail'] as const) add(k, rows[k], st.tex?.[k] ?? null, st.tex?.[k] === rows[k]);
  add('buildingDetailTextures', rows.buildingDetailTextures, st.detail?.building ?? null, st.detail?.building === rows.buildingDetailTextures);
  add('landscapeDetailTextures', rows.landscapeDetailTextures, st.detail?.landscape ?? null, st.detail?.landscape === rows.landscapeDetailTextures);
  // Very High environment textures need the HiFi DAT mounted (the setter starts the mount): a pin without it is a lower tier's textures.
  if (rows.environmentTextureDetail === 0) add('highResMounted', true, st.highResMounted, st.highResMounted === true);
  add('degmul', s.pins.degmul, st.degMulPinned, near(st.degMulPinned, s.pins.degmul, 1e-6) && st.urlDegmul === String(s.pins.degmul));
  add('renderAdapt', String(s.pins.renderAdapt), st.urlRenderAdapt, st.urlRenderAdapt === String(s.pins.renderAdapt));
  add('timeOfDay', s.pins.timeOfDay, st.tod, st.tod?.frozen === true && near(st.tod.timeOfDay, s.pins.timeOfDay, 0.01));
  const g = s.pins.dayGroup;
  add('dayGroup', g, st.group, st.group?.pinned === true && (typeof g === 'number' ? st.group.index === g : st.group.name === g));
  const wantVisible = (total: number): number => (s.pins.skyEmitters === 'hidden' ? 0 : total);
  add('skyEmitters', s.pins.skyEmitters, st.sky, st.sky !== null && st.sky.visible === wantVisible(st.sky.total));
  // The exact zoom lands on the boom, so a boom ABOVE it is a regression to overshoot (a different cull and draw set) and fails too. Not for the default-boom pins (0 / 2.87: the reset boom is 2.871).
  const boomOk = typeof st.boom === 'number' && st.boom >= s.cameraDistance - BOOM_TOLERANCE_M && (s.cameraDistance <= BOOM_EXACT_FROM_M || st.boom <= s.cameraDistance + BOOM_UPPER_TOLERANCE_M);
  add('cameraDistance', s.cameraDistance, st.boom, boomOk, typeof st.boom === 'number' && s.cameraDistance > farLimitBoom((s.pitch * Math.PI) / 180) ? 'far-limit' : undefined);
  add('heading', s.heading, st.yaw, st.yaw !== null && Math.abs(wrapPi(st.yaw - yawForCompass(s.heading))) < 1e-3);
  add('pitch', s.pitch, st.pitch === null ? null : (st.pitch * 180) / Math.PI, st.pitch !== null && Math.abs((st.pitch * 180) / Math.PI - s.pitch) < 0.1);
  return { held: checks.every((c) => c.ok), checks, state: st };
}

/** Page code: `pinSky(mode)` sets every sky emitter's visibility ('hidden' | 'shown'); throws when the page has no emitter list. */
const PIN_SKY_JS = `${HIDE_SKY_EMITTERS_JS}
  const pinSky = (mode) => {
    if (mode === 'hidden') { hideSkyEmitters(true); return; }
    const p = window.__ac.physicsScriptPlayer;
    if (!p || !p.skyEmitters) throw new Error('skyEmitters shown: window.__ac.physicsScriptPlayer.skyEmitters is missing');
    for (const s of [...p.skyEmitters]) if (s.handle) s.handle.visible = true;
  };`;

/**
 * Page code: `readPins()` reads every pin back WITHOUT writing anything (a getter that throws or a missing handle reads as null, so the
 * pin fails instead of the task throwing). `acDebug.dayGroup()`, `skybox.isTimeOfDayFrozen` and the prefs getters are all reads.
 */
const READ_PINS_FN_JS = `const readPins = () => {
  const safe = (f) => { try { const v = f(); return v === undefined ? null : v; } catch (_) { return null; } };
  const ac = window.__ac, dbg = window.acDebug;
  const q = safe(() => new URLSearchParams(location.search));
  const sky = safe(() => { const l = ac.physicsScriptPlayer.skyEmitters; return l ? [...l].filter((x) => x.handle) : null; });
  return {
    preset: safe(() => ac.gfx.get().active),
    chosenEffects: safe(() => ({ ...ac.gfx.get().chosenEffects })),
    degrade: safe(() => { const p = ac.degradeLod.prefs; return { degradeDistance: p.degradeDistance, adaptiveDegradeBias: p.adaptiveDegradeBias, adaptiveDegrade: p.adaptiveDegrade }; }),
    ldd: safe(() => ac.landscapeDrawDistance),
    farTerrainDetail: safe(() => ac.farTerrainDetail),
    farScenery: safe(() => ac.farScenery),
    tex: safe(() => { const v = ac.textureSamplerPrefs.values; return { textureFiltering: v.textureFiltering, landscapeTextureDetail: v.landscapeTextureDetail, environmentTextureDetail: v.environmentTextureDetail }; }),
    detail: safe(() => ({ building: ac.detailTexturing.isEnabled, landscape: ac.detailTexturing.isLandscapeEnabled })),
    highResMounted: safe(() => ac.textureSamplerPrefs.highResMounted),
    degMulPinned: safe(() => ac.degradeLod.controller.pinned),
    urlRenderAdapt: safe(() => q.get('renderAdapt')), urlDegmul: safe(() => q.get('degmul')),
    tod: safe(() => ({ frozen: ac.skybox.isTimeOfDayFrozen, timeOfDay: ac.skybox.currentTimeOfDay })),
    group: safe(() => { const g = dbg.dayGroup(); return { name: g.name, index: g.index, pinned: g.pinned }; }),
    sky: sky === null ? null : { visible: sky.filter((x) => x.handle.visible).length, total: sky.length },
    boom: safe(() => ac.cameraController.cameraDistance),
    fps: safe(() => ac.cameraController.frameRate.fps),
    yaw: safe(() => ac.cameraController.playerYaw),
    pitch: safe(() => ac.cameraController.pitch),
    viewPitch: safe(() => ac.cameraController.viewPitch),
    position: safe(() => { const c = dbg.collisionState(), f = c && c.serverFrame; if (!c || c.loginComplete === false || !f) return null;
      const x = f.x, y = f.y;
      return typeof x === 'number' && typeof y === 'number' ? { cellId: c.cellId >>> 0, x, y } : null; }),
    errors: [],
  };
};`;

/** The page expression that reads every pin (no writes). */
export function readPinsJs(): string {
  return `(() => { ${READ_PINS_FN_JS} return readPins(); })()`;
}

/** Read the live page's pins and judge them. Nothing is written, so what it reports is what the page holds now. */
export async function readPinsTask(page: PerfPage, s: PerfScenario): Promise<PinReport> {
  return judgePins(s, (await page.evaluate(readPinsJs())) as PinState);
}

/**
 * The page expression that applies a scenario's pins in order, each in its own try (a setter that throws is recorded in `errors`, the
 * rest still run), and returns a read of every pin. The order matters: the preset (overrides cleared, as gfx-ab's applyVariant does) then
 * the tier rows over it (setPreset alone would put the preset's own rows back), the day group before the sky emitters (a day-group
 * rebuild makes new emitter objects), then the clock, then the camera (the zoom resets the boom, the pitch follows it).
 * ?degmul= and ?renderAdapt= are URL switches read once at page load: the tool builds the URL with them and the read checks the page has them.
 */
export function applyPinsJs(s: PerfScenario): string {
  const rows = scenarioTierRows(s);
  return `(() => { ${TIER_OPTIONS_JS} ${PIN_SKY_JS} ${READ_PINS_FN_JS}
  const ac = window.__ac, dbg = window.acDebug, rows = ${JSON.stringify(rows)}, errors = [];
  const step = (name, f) => { try { f(); } catch (e) { errors.push(name + ': ' + (e && e.message ? e.message : String(e))); } };
  step('preset', () => ac.gfx.setPreset(${JSON.stringify(s.preset)}, { persist: false, clearOverrides: true }));
  step('tier rows', () => { gfxabTierOptions.apply(ac, rows); delete window.__gfxabTierBlocks; });
  step('dayGroup', () => dbg.pinDayGroup(${JSON.stringify(s.pins.dayGroup)}));
  step('skyEmitters', () => pinSky(${JSON.stringify(s.pins.skyEmitters)}));
  step('timeOfDay', () => dbg.freezeTimeOfDay(${JSON.stringify(s.pins.timeOfDay)}));
  step('camera', () => { ${cameraStepJs(s)} });
  step('heading', () => dbg.setPlayerYaw(${JSON.stringify(yawForCompass(s.heading))}));
  const r = readPins(); r.errors = errors; return r;
})()`;
}

/** The camera pin's page statements: reset, zoom to the boom (exact: fractional notches finish the approach), then the pitch. Shared by the first apply and every re-zoom. */
function cameraStepJs(s: PerfScenario): string {
  return `${cameraZoomToJs(s.cameraDistance, (s.pitch * Math.PI) / 180, { exact: true })}; const c = ac.cameraController;
    c.pitch = Math.max(c.minPitch, Math.min(c.maxPitch, ${JSON.stringify((s.pitch * Math.PI) / 180)}));`;
}

/** The page expression that re-applies the camera pin alone (the boom read short after the settle). Answers null, or the message of what threw. */
export function rezoomJs(s: PerfScenario): string {
  return `(() => { const ac = window.__ac; try { ${cameraStepJs(s)} return null; } catch (e) { return String(e && e.message ? e.message : e); } })()`;
}

/** Above this a pinned boom is a zoomed one (the default boom is 2.871), and the exact zoom lands on it: the pin then also has an upper bound. */
export const BOOM_EXACT_FROM_M = 3;
export const BOOM_UPPER_TOLERANCE_M = 1e-3;

/** How long goto waits for a density realm's creatures to be present on their spots before the fight starts (the pre-fight member read). */
export const FIXED_SEED_WAIT_MS = 10_000;

/** The boom retry: how many times and how far apart goto re-zooms and re-reads a boom that reads short (16 x 500 ms = 8 s). The tolerance is NOT loosened: it must hold. */
export const BOOM_RETRY_ATTEMPTS = 16;
export const BOOM_RETRY_INTERVAL_MS = 500;

/** Whether the camera pin is short but reachable: the page read a boom below the pin (beyond the tolerance) for a boom retail's far limit allows at the pinned pitch. */
export function boomShort(s: PerfScenario, st: Pick<PinState, 'boom'>): boolean {
  return typeof st.boom === 'number' && st.boom < s.cameraDistance - BOOM_TOLERANCE_M && s.cameraDistance <= farLimitBoom((s.pitch * Math.PI) / 180);
}

/** The reason text of a boom that stayed short through every re-zoom: what was measured, and what it is NOT (camera collision does not touch this reading). */
export function boomShortReason(want: number, got: number, rezooms: number, intervalMs: number, fps: number | null | undefined): string {
  return `boom-short: still ${got} m after ${rezooms} re-zoom(s) over ${(rezooms * intervalMs) / 1000} s (wanted ${want} m, reachable under the far limit). The pin reads CameraController.cameraDistance, the COMMANDED zoom: camera collision (the boom sweep against terrain and server objects) is a separate render-time value and cannot shorten it, so this is not an obstruction. Each zoom notch scales the boom by a frame-rate-dependent factor${typeof fps === 'number' ? ` (measured ${fps.toFixed(1)} fps)` : ''}; the zoom is being refused or not reaching it`;
}

/** The page expression for the sky-emitter pin alone (it is re-applied after the settle: late-spawned emitters appear visible). Answers an error message or null. */
export function skyPinJs(s: PerfScenario): string {
  return `(() => { ${PIN_SKY_JS} try { pinSky(${JSON.stringify(s.pins.skyEmitters)}); return null; } catch (e) { return String(e && e.message ? e.message : e); } })()`;
}

/** Apply a scenario's pins on the live page and judge what the page reports straight after the writes. Use readPinsTask for a verdict that is not the setters' own echo. */
export async function applyPinsTask(page: PerfPage, s: PerfScenario): Promise<PinReport> {
  return judgePins(s, (await page.evaluate(applyPinsJs(s))) as PinState);
}

export const GOTO_ARRIVE_TIMEOUT_MS = 60_000;
export const GOTO_TIER_SETTLE_TIMEOUT_MS = 60_000;
/** Frames pass between the last write and the judging read. */
export const GOTO_FRAMES_MS = 500;

/** How long goto waits for the position to read back after returning the account to realm 0. */
export const REALM_ARRIVE_TIMEOUT_MS = 15_000;

/** After a realm switch (a teleport to the same coordinates): poll the server position until it is at `spot` again (the same arrival test goto uses), bounded by `timeoutMs`. Returns whether it arrived; a miss is not an error (the scenario's own teleport and arrival check follow). */
export async function waitForRealmArrival(page: PerfPage, spot: NonNullable<PinState['position']>, timeoutMs: number, now: () => number = Date.now): Promise<boolean> {
  const target = `@teleloc 0x${(spot.cellId >>> 0).toString(16).padStart(8, '0')} [${spot.x} ${spot.y} 0] 1 0 0 0`;
  const deadline = now() + timeoutMs;
  for (;;) {
    await page.waitForTimeout(1000);
    const st = (await page.evaluate(readPinsJs())) as PinState;
    if (atTeleportTarget(target, st.position)) return true;
    if (now() >= deadline) return false;
  }
}

/** What to print when goto did not arrive: a refusal after the arrival (its own text), the realm that could not be entered, or the teleport that never landed. One copy for every caller (four had drifted). */
export function gotoFailureText(went: Pick<GotoResult, 'refusal' | 'realmError'>): string {
  return went.refusal ?? (went.realmError ? `the realm could not be entered: ${went.realmError}` : 'the teleport never reached its target cell and position');
}

export interface GotoResult {
  arrived: boolean; report: PinReport | null;
  /** Why the run stopped before the teleport: the scenario's realm could not be entered or confirmed (arrived is false, nothing past the realm switch ran). */
  realmError?: string;
  /** Why the run was refused after the arrival, before the fight (a density combat scenario whose pre-fight crowd read found too few creatures). arrived is false. */
  refusal?: string;
}

/**
 * Whether a scenario's commands are crowd-matrix commands that must reach the LOCAL server only: it spawns, it sets a realm, it sends prep commands (`@attackable off` persists on
 * the character), or it names a crowd ledger (the N=0 variants carry no spawn). One predicate for every guard site (goto, perf-ablate's login, perf-ab's session guard).
 */
export function needsLocalOnly(s: Pick<PerfScenario, 'population' | 'prep' | 'realm'>): boolean {
  return !!s.population.spawn?.length || !!s.prep?.length || s.realm !== undefined || s.population.crowdId !== undefined;
}

/**
 * Teleport to the scenario and wait until the server has the player at the target (the same cell, x and y within ARRIVE_TOLERANCE_M),
 * apply the pins, poll the tier settle (draw-distance restream, HiFi mount), wait `measure.settleMs`, re-apply the sky-emitter pin only
 * (the one pin late spawns undo), let ~500 ms of frames pass, and judge a PURE read: what the page holds after frames ran, not what the
 * setters answered. Returns arrived:false (no report) when the teleport never landed. A scenario with `population.spawn` runs the spawn step
 * (tools/lib/crowd-spawn.ts) right after the arrival; a spawn that fails throws CrowdSpawnError.
 * Before anything else, a RESTORE-OWED marker (restoreOwedPath: the night step could not restore the account) is repaired first, for EVERY scenario: see `repairOwedAccount`.
 */
export async function gotoScenarioTask(
  page: PerfPage, s: PerfScenario,
  opts: Parameters<typeof gotoScenarioInner>[2] = {},
): Promise<GotoResult> {
  try { return await gotoScenarioInner(page, s, opts); }
  finally {
    // The realm check taps the chat sink; the tap comes off on EVERY way out (a realm that never confirmed, a teleport that never arrived, a throw), not only the happy one.
    try { await page.evaluate(uninstallChatTapJs()); } catch { /* the page may be gone */ }
  }
}

/** Whether a scenario's prep sends `@god` (the combat scenario): the character is then owed an `@ungod`, recorded in the GOD-OWED marker (crowd-spawn godOwedPath). */
export function wantsGod(s: Pick<PerfScenario, 'prep'>): boolean { return (s.prep ?? []).some((c) => c.trim().toLowerCase() === '@god'); }

/** Write the GOD-OWED marker BEFORE `@god` is sent (a run that dies between the two leaves a harmless extra `@ungod`, never a god nobody knows about). A marker that cannot be written refuses the scenario: no `@god` without a record. */
function markGodOwed(s: Pick<PerfScenario, 'name'>): void {
  const marker = godOwedPath();
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, `GOD OWED since ${new Date().toISOString()}\nscenario=${s.name}\nundo: perf-crowd-restore --restore (sends @ungod)\n`);
}

/**
 * The RESTORE-OWED repair. When the marker file exists (the night step writes it when its end-of-run restore was refused), the account may be in realm 1 and
 * unattackable, and a measurement taken there is a different world: so, whatever the scenario, send `@attackable on` and `@telerealm 0` (verified from the
 * `@realm` reply, restoreRealmTask) BEFORE the scenario's own prep, realm and teleport, then delete the marker. A page that is not connected to the LOCAL server is left
 * alone (no admin command goes to it) and the marker stays. A realm that does not read back keeps the marker and answers the error text, which goto returns as `realmError`
 * (nothing past the repair ran). Null when there was nothing owed or the repair is done.
 * The GOD-OWED marker (a combat scenario's `@god`) is repaired the same way, with `@ungod` first, UNLESS the scenario being entered sends `@god` itself (the server answers "You are already a god",
 * and a perf-ab session that enters the combat scenario once per session must not cycle the character through `@ungod` and `@god` each time); a RESTORE-OWED marker repairs both.
 */
async function repairOwedAccount(page: PerfPage, opts: { realm?: { switchTimeoutMs?: number; now?: () => number }; log?: (m: string) => void }, s: Pick<PerfScenario, 'prep'> = {}): Promise<string | null> {
  const marker = restoreOwedPath();
  const godMarker = godOwedPath();
  const restoreOwed = existsSync(marker);
  // A scenario whose prep wants god keeps god on through the repair: no @ungod (the prep's @god would only be answered 'already a god') and no @attackable on before that @god is in place (the prep says @attackable off next).
  const godWanted = wantsGod(s);
  const godOwed = existsSync(godMarker) && !godWanted;
  if (!restoreOwed && !godOwed) return null;
  const log = opts.log ?? ((m: string) => console.log(`[perf-scenario] ${m}`));
  const what = [restoreOwed ? `RESTORE-OWED marker ${marker}` : '', godOwed ? `GOD-OWED marker ${godMarker}` : ''].filter(Boolean).join(' and ');
  try { await assertLocalCrowdPage(page); } catch (e) {
    if (e instanceof CrowdTargetError) { log(`${what} found but this page is not on the local server: nothing was sent, the marker stays`); return null; }
    throw e;
  }
  const before = godOwed ? (await import('./combat-gate.ts')).COMBAT_RESTORE : undefined;
  log(`${what} found: sending ${godWanted ? '' : `${before ? 'then ' : ''}@attackable on `}@telerealm 0${before ? `, ${before.join(', ')}` : ''} before the scenario`);
  try { await restoreRealmTask(page, { log, ...(before ? { afterRealm: before } : {}), ...(godWanted ? { skipAttackable: true } : {}), ...opts.realm }); } catch (e) {
    if (e instanceof RealmError) return `RESTORE-OWED repair: ${e.message} (the marker ${godOwed && !restoreOwed ? godMarker : marker} stays)`;
    throw e;
  }
  for (const m of [restoreOwed ? marker : null, godOwed ? godMarker : null]) {
    if (m === null) continue;
    try { unlinkSync(m); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
  log(`${restoreOwed ? 'RESTORE-OWED' : 'GOD-OWED'} repaired, marker removed`);
  return null;
}

/**
 * The tail of a goto, on its own: apply the pins, poll the tier settle, wait `measure.settleMs` (unless `settle: false`), re-apply the sky pin, let frames pass, re-zoom a short boom,
 * and judge a PURE read; `tierSettled` is one of the report's checks. goto calls it right after the arrival (and the spawn); the step runner (tools/perf-steps.ts) calls it with
 * `settle: false` to put a scenario's pins back between two steps on the same scenario, without a teleport. `held` covers every check so far; goto adds the realm check after it.
 */
export async function applyPinsAndSettle(
  page: PerfPage, s: PerfScenario,
  opts: { settleTimeoutMs?: number; settle?: boolean; boomRetry?: { attempts: number; intervalMs: number } } = {},
): Promise<PinReport> {
  const applied = (await page.evaluate(applyPinsJs(s))) as PinState;
  const tierDeadline = Date.now() + (opts.settleTimeoutMs ?? GOTO_TIER_SETTLE_TIMEOUT_MS);
  let tierSettled = false;
  for (;;) {
    if ((await page.evaluate(textureTierSettledJs(s.preset))) === true) { tierSettled = true; break; }
    if (Date.now() >= tierDeadline) break;
    await page.waitForTimeout(1000);
  }
  if (opts.settle !== false) await page.waitForTimeout(s.measure.settleMs);
  const skyErr = (await page.evaluate(skyPinJs(s))) as string | null;
  await page.waitForTimeout(GOTO_FRAMES_MS);
  let read = (await page.evaluate(readPinsJs())) as PinState;
  read.errors = [...applied.errors, ...(skyErr ? [`skyEmitters: ${skyErr}`] : [])];
  // A boom that reads short (9.34 or 8.86 for 9.36, seen under load) is re-zoomed and re-read every BOOM_RETRY_INTERVAL_MS until it holds, for up to BOOM_RETRY_ATTEMPTS tries. A boom past
  // retail's far limit is not retried (it can never hold), and the tolerance is never loosened.
  const retry = opts.boomRetry ?? { attempts: BOOM_RETRY_ATTEMPTS, intervalMs: BOOM_RETRY_INTERVAL_MS };
  let rezooms = 0;
  while (boomShort(s, read) && rezooms < retry.attempts) {
    await page.waitForTimeout(retry.intervalMs);
    await page.evaluate(rezoomJs(s));
    rezooms++;
    const again = (await page.evaluate(readPinsJs())) as PinState;
    again.errors = read.errors;
    read = again;
  }
  const report = judgePins(s, read);
  if (rezooms > 0 && boomShort(s, read)) {
    const c = report.checks.find((x) => x.pin === 'cameraDistance');
    if (c && !c.ok && c.reason === undefined) c.reason = boomShortReason(s.cameraDistance, read.boom as number, rezooms, retry.intervalMs, read.fps);
  }
  report.checks.push({ pin: 'tierSettled', want: true, got: tierSettled, ok: tierSettled });
  report.held = report.checks.every((c) => c.ok);
  return report;
}

async function gotoScenarioInner(
  page: PerfPage, s: PerfScenario,
  opts: {
    arriveTimeoutMs?: number; settleTimeoutMs?: number; settle?: boolean;
    /** The spawn step for a scenario with `population.spawn` (default: crowd-spawn's spawnCrowdTask); `false` skips it (perf-world-reset removes spawns instead). */
    spawn?: false | ((page: PerfPage, s: PerfScenario) => Promise<unknown>);
    /** The realm switch's wait (tests give it a fake clock): switchTimeoutMs bounds the confirmation loop. */
    realm?: { switchTimeoutMs?: number; now?: () => number };
    /** Where the RESTORE-OWED repair reports (default: console.log). */
    log?: (m: string) => void;
    /** The short-boom retry (tests set attempts: 0 to see the pin without it). */
    boomRetry?: { attempts: number; intervalMs: number };
  } = {},
): Promise<GotoResult> {
  // A scenario that spawns (and so sends @createliveops / @teleloc / @delete): the page must be connected to the LOCAL server before the first command, the
  // scenario's own @teleloc included (also with spawn:false, which goes on to delete). Judged on what the page really connects to, so an attached browser is fine. Throws CrowdTargetError.
  if (needsLocalOnly(s)) await assertLocalCrowdPage(page);
  // The night step leaves a RESTORE-OWED marker when it could not put the account back (realm 0, attackable): every lab step repairs that before it measures anything.
  const owed = await repairOwedAccount(page, opts, s);
  if (owed) return { arrived: false, report: null, realmError: owed };
  // Prep commands first (`@attackable off`), then the realm switch; @teleloc keeps the instance it finds, so the realm must already be right when it is sent.
  // `@god` outlives the run (nothing in a scenario's prep undoes it): record the debt BEFORE sending it.
  if (wantsGod(s)) markGodOwed(s);
  if (s.prep?.length) await runPrepTask(page, s.prep);
  if (s.realm !== undefined) {
    try { await enterRealmTask(page, s.realm, opts.realm); } catch (e) {
      if (e instanceof RealmError) return { arrived: false, report: null, realmError: e.message };
      throw e;
    }
  }
  else {
    // No realm named = retail realm 0. An earlier live job may have left the account in a scene realm (@telerealm is never undone by a run that ends), and @teleloc keeps that instance.
    try {
      await assertLocalCrowdPage(page); // never a command to a stage or prod page
      const have = await readRealmTask(page);
      if (have && have.id !== 0) {
        (opts.log ?? console.log)(`[realm] account left in realm ${have.id}, returning it to realm 0`);
        const before = ((await page.evaluate(readPinsJs())) as PinState).position;
        await enterRealmTask(page, 0, opts.realm);
        // `@telerealm 0` is a teleport to the CURRENT coordinates: give the server up to REALM_ARRIVE_TIMEOUT_MS to report the character there again before the scenario's own @teleloc.
        // A miss is not fatal (the scenario's teleport and its own arrival check follow), but it is logged.
        if (before && !(await waitForRealmArrival(page, before, REALM_ARRIVE_TIMEOUT_MS))) (opts.log ?? console.log)('[realm] back in realm 0 but position did not read back; teleporting anyway');
      }
    } catch (e) {
      if (e instanceof RealmError) return { arrived: false, report: null, realmError: e.message };
      // A page that cannot tap the chat (no gameUI) cannot answer `@realm`: no answer, leave the realm alone (the pre-realm behaviour).
      { const msg = String((e as { message?: unknown } | null)?.message ?? ''); if (msg.includes('chat tap:')) (opts.log ?? console.log)(`[realm] cannot read @realm (${msg}); leaving the realm alone`); else if (!(e instanceof CrowdTargetError)) throw e; }
    }
  }
  await page.evaluate(`window.acDebug.sendChat(${JSON.stringify(s.teleport)})`);
  const deadline = Date.now() + (opts.arriveTimeoutMs ?? GOTO_ARRIVE_TIMEOUT_MS);
  let arrived = false;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    const st = (await page.evaluate(readPinsJs())) as PinState;
    if (atTeleportTarget(s.teleport, st.position)) { arrived = true; break; }
  }
  if (!arrived) return { arrived: false, report: null };
  // Spawned objects (population.spawn) come after the arrival and before the pins: the spawn step teleports around the spot and back, and the pins
  // (camera, clock, tier) must be the last writes. A dynamic import, because crowd-spawn imports this file.
  if (s.population.spawn?.length && opts.spawn !== false) {
    const step = opts.spawn ?? (await import('./crowd-spawn.ts')).spawnCrowdTask;
    await step(page, s);
    // A COMBAT scenario's pack was created standing (its prep says `@attackable off`); the fight starts now, after the spawn step has walked the character from stand to stand and before the pins.
    if (s.population.combat === true) await runPrepTask(page, (await import('./combat-gate.ts')).COMBAT_START);
  } else if (s.population.combat === true && s.population.fixed?.length) {
    // A density realm's creatures are world content, already standing and already there when the character arrives: the fight starts the moment the character is in place (the prep said `@attackable off` for the realm switch and the teleport).
    // The member set is fixed BEFORE the fight: every creature still stands on its planned spot now (matched within 1 m, guid remembered); after the settle the pack has walked to the character and could not be matched.
    // The client may still be streaming the realm's creatures in, so the read is repeated for up to FIXED_SEED_WAIT_MS until the planned count is there; fewer than planned refuses the run before the fight starts.
    const cs = await import('./crowd-spawn.ts');
    const { readPopulationTask } = await import('./population.ts');
    let seeded = cs.seedFixedCrowdMemory(s, (await readPopulationTask(page)).objects);
    const tol = cs.maxMissingPlanned(seeded.planned ?? 0);
    // Wait while creatures are still streaming in: stop at once when none is missing, or when the shortfall is within the tolerance and the next read (a second later) found the same count (settled), so a
    // run with 1-3 permanently empty spots costs one extra second, not the whole FIXED_SEED_WAIT_MS. A shortfall beyond the tolerance keeps waiting the full time before it refuses.
    let prevMissing = -1;
    for (let waited = 0; waited < FIXED_SEED_WAIT_MS; waited += 1000) {
      const miss = (seeded.planned ?? 0) - seeded.members.length;
      if (miss <= 0 || (miss <= tol && miss === prevMissing)) break;
      prevMissing = miss;
      await page.waitForTimeout(1000);
      seeded = cs.seedFixedCrowdMemory(s, (await readPopulationTask(page)).objects);
    }
    const missing = (seeded.planned ?? 0) - seeded.members.length;
    if (missing > tol) return { arrived: false, report: null, refusal: `pre-fight crowd read: only ${seeded.members.length} of the ${seeded.planned} planned creatures stand on their spots (${missing} missing, at most ${tol} are tolerated), the fight was not started (empty: ${cs.describeEmptySpots(seeded.emptySpots ?? [])})` };
    if (missing > 0) (opts.log ?? ((m: string) => console.log(`[perf-scenario] ${m}`)))(`pre-fight crowd read: ${seeded.members.length} of the ${seeded.planned} planned creatures found, ${missing} missing (tolerated, at most ${tol}); proceeding with the ${seeded.members.length} found. Empty spots: ${cs.describeEmptySpots(seeded.emptySpots ?? [])}`);
    await runPrepTask(page, (await import('./combat-gate.ts')).COMBAT_START);
  }
  const report = await applyPinsAndSettle(page, s, opts);
  // The realm is read back from the server again AFTER the arrival and the spawn: the teleport must not have left it.
  if (s.realm !== undefined) {
    const r = await readRealmTask(page);
    report.checks.push({ pin: 'realm', want: s.realm, got: r ? r.id : null, ok: r !== null && r.id === s.realm });
    await page.evaluate(uninstallChatTapJs());
  }
  report.held = report.checks.every((c) => c.ok);
  return { arrived: true, report };
}
