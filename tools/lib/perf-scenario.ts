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
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GFX_PRESET_ORDER, type GfxPreset } from '../../packages/renderer/src/dreamweave/gfx/contract.ts';
import { TIER_ROWS } from '../../packages/renderer/src/dreamweave/gfx/qualityTiers.ts';
import { acHeadingToYaw } from '../../packages/renderer/src/scene/AcHeading.ts';
import { cameraZoomToJs } from './camera-pins.ts';
import { HIDE_SKY_EMITTERS_JS, TIER_OPTIONS_JS } from './gfx-ab-lib.ts';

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

export interface ScenarioPopulation {
  mode: 'live' | 'hidden';
  expect?: { radiusM: number; byWcid: Record<string, number>; tolerancePct: number };
}

export interface ScenarioMeasure {
  settleMs: number;
  secs: number;
  throttle: number;
  motion: 'still' | 'turn';
}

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
  heading: number;
  pitch: number;
  cameraDistance: number;
  preset: GfxPreset;
  tier: ScenarioTier;
  pins: ScenarioPins;
  population: ScenarioPopulation;
  measure: ScenarioMeasure;
  source: ScenarioSource;
  /** Free text: why the scenario exists and how its numbers were derived. Not read by any tool. */
  notes?: string;
}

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

/** Every problem with `raw` as a schema-v1 scenario (empty = valid). */
export function validateScenario(raw: unknown): string[] {
  const e = new Errors();
  if (!isObj(raw)) return ['scenario: must be a JSON object'];
  checkKeys(e, '', raw, ['schema', 'name', 'teleport', 'heading', 'pitch', 'cameraDistance', 'preset', 'tier', 'pins', 'population', 'measure', 'source', 'notes']);
  if (raw.schema !== SCENARIO_SCHEMA) e.add('schema', `must be ${SCENARIO_SCHEMA} (got ${JSON.stringify(raw.schema)})`);
  if (typeof raw.name !== 'string' || !NAME_RE.test(raw.name)) e.add('name', 'must be lowercase letters, digits and hyphens, starting with a letter or digit');
  if (typeof raw.teleport !== 'string' || !TELEPORT_RE.test(raw.teleport)) e.add('teleport', 'must be "@teleloc 0xLLLLCCCC [x y z] qw qx qy qz"');
  num(e, 'heading', raw.heading, 0, 360);
  if (isNum(raw.heading) && raw.heading === 360) e.add('heading', 'must be below 360 (0 = north)');
  num(e, 'pitch', raw.pitch, -90, 90);
  num(e, 'cameraDistance', raw.cameraDistance, 0, 1000);
  if (typeof raw.preset !== 'string' || !GFX_PRESET_ORDER.includes(raw.preset as GfxPreset)) e.add('preset', `must be one of ${GFX_PRESET_ORDER.join(', ')}`);
  if (raw.notes !== undefined && typeof raw.notes !== 'string') e.add('notes', 'must be a string');

  const tier = section(e, raw, 'tier', ['landscapeDrawDistance', 'degradeDistance', 'adaptiveDegrade', 'adaptiveDegradeBias']);
  if (tier) {
    num(e, 'tier.landscapeDrawDistance', tier.landscapeDrawDistance, 1, 64, true);
    num(e, 'tier.degradeDistance', tier.degradeDistance, 0, 1000);
    if (typeof tier.adaptiveDegrade !== 'boolean') e.add('tier.adaptiveDegrade', 'must be a boolean');
    num(e, 'tier.adaptiveDegradeBias', tier.adaptiveDegradeBias, -1, 1);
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
  const pop = section(e, raw, 'population', ['mode', 'expect']);
  if (pop) {
    if (pop.mode !== 'live' && pop.mode !== 'hidden') e.add('population.mode', 'must be "live" or "hidden"');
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

/**
 * The canonical file text: fixed key order, 2-space indent, one trailing newline. A parsed scenario serializes to the
 * same bytes however its source file ordered the keys, so `import` of a committed file is a no-op.
 */
export function serializeScenario(s: PerfScenario): string {
  const ordered = {
    schema: s.schema, name: s.name, teleport: s.teleport, heading: s.heading, pitch: s.pitch, cameraDistance: s.cameraDistance, preset: s.preset,
    tier: { landscapeDrawDistance: s.tier.landscapeDrawDistance, degradeDistance: s.tier.degradeDistance, adaptiveDegrade: s.tier.adaptiveDegrade, adaptiveDegradeBias: s.tier.adaptiveDegradeBias },
    pins: { degmul: s.pins.degmul, renderAdapt: s.pins.renderAdapt, timeOfDay: s.pins.timeOfDay, dayGroup: s.pins.dayGroup, skyEmitters: s.pins.skyEmitters },
    population: s.population.expect === undefined ? { mode: s.population.mode }
      : { mode: s.population.mode, expect: { radiusM: s.population.expect.radiusM, byWcid: Object.fromEntries(Object.entries(s.population.expect.byWcid).sort(([a], [b]) => Number(a) - Number(b))), tolerancePct: s.population.expect.tolerancePct } },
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
  return s;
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

/** The landblock half (`0xLLLL`, upper-case digits) of a scenario's teleport cell. */
export function teleportLandblock(teleport: string): number {
  const m = /^@teleloc 0x([0-9A-Fa-f]{4})[0-9A-Fa-f]{4} /.exec(teleport);
  if (!m) throw new Error(`not a @teleloc command: ${teleport}`);
  return parseInt(m[1], 16);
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

/** What the page reports after the pins are applied; `judgePins` compares it with the scenario. */
export interface PinState {
  preset: string | null;
  degrade: { degradeDistance: number; adaptiveDegradeBias: number; adaptiveDegrade: boolean } | null;
  ldd: number | null;
  /** controller.pinned (null when not pinned). */
  degMulPinned: number | null;
  /** The page URL's ?renderAdapt= (null when absent). */
  urlRenderAdapt: string | null;
  urlDegmul: string | null;
  tod: { frozen?: boolean; timeOfDay?: number } | null;
  group: { ok?: boolean; name?: string; index?: number } | null;
  /** Sky emitters visible after the pin (null when the page has no emitter list). */
  skyEmittersVisible: number | null;
  boom: number | null;
  yaw: number | null;
  pitch: number | null;
}

export interface PinCheck { pin: string; want: unknown; got: unknown; ok: boolean }
export interface PinReport { held: boolean; checks: PinCheck[]; state: PinState }

const near = (a: number | null | undefined, b: number, tol: number): boolean => typeof a === 'number' && Math.abs(a - b) <= tol;
const wrapPi = (a: number): number => { let r = a % (2 * Math.PI); if (r <= -Math.PI) r += 2 * Math.PI; else if (r > Math.PI) r -= 2 * Math.PI; return r; };

/** Which pins hold: pure, so a test can feed it any page state. */
export function judgePins(s: PerfScenario, st: PinState): PinReport {
  const rows = scenarioTierRows(s);
  const checks: PinCheck[] = [];
  const add = (pin: string, want: unknown, got: unknown, ok: boolean): void => { checks.push({ pin, want, got, ok }); };
  add('preset', s.preset, st.preset, st.preset === s.preset);
  const d = st.degrade;
  add('degradeDistance', rows.degradeDistance, d?.degradeDistance ?? null, near(d?.degradeDistance, rows.degradeDistance as number, 1e-6));
  add('adaptiveDegradeBias', rows.adaptiveDegradeBias, d?.adaptiveDegradeBias ?? null, near(d?.adaptiveDegradeBias, rows.adaptiveDegradeBias as number, 1e-6));
  add('adaptiveDegrade', rows.adaptiveDegrade, d?.adaptiveDegrade ?? null, d?.adaptiveDegrade === rows.adaptiveDegrade);
  add('landscapeDrawDistance', rows.landscapeDrawDistance, st.ldd, st.ldd === rows.landscapeDrawDistance);
  add('degmul', s.pins.degmul, st.degMulPinned, near(st.degMulPinned, s.pins.degmul, 1e-6) && st.urlDegmul === String(s.pins.degmul));
  add('renderAdapt', String(s.pins.renderAdapt), st.urlRenderAdapt, st.urlRenderAdapt === String(s.pins.renderAdapt));
  add('timeOfDay', s.pins.timeOfDay, st.tod, st.tod?.frozen === true && near(st.tod.timeOfDay, s.pins.timeOfDay, 0.01));
  const g = s.pins.dayGroup;
  add('dayGroup', g, st.group, st.group?.ok === true && (typeof g === 'number' ? st.group.index === g : st.group.name === g));
  const wantHidden = s.pins.skyEmitters === 'hidden';
  add('skyEmitters', s.pins.skyEmitters, st.skyEmittersVisible, !wantHidden || st.skyEmittersVisible === 0);
  add('cameraDistance', s.cameraDistance, st.boom, typeof st.boom === 'number' && st.boom >= s.cameraDistance - 1e-6);
  add('heading', s.heading, st.yaw, st.yaw !== null && Math.abs(wrapPi(st.yaw - yawForCompass(s.heading))) < 1e-3);
  add('pitch', s.pitch, st.pitch === null ? null : (st.pitch * 180) / Math.PI, st.pitch !== null && Math.abs((st.pitch * 180) / Math.PI - s.pitch) < 0.1);
  return { held: checks.every((c) => c.ok), checks, state: st };
}

/**
 * The page expression that applies a scenario's pins in order and reads each one back. The order matters: the preset, then the tier
 * rows over it (setPreset alone would put the preset's own rows back), the day group before the sky emitters (a day-group rebuild makes new
 * emitter objects), then the clock, then the camera (the zoom resets the boom, the pitch follows it).
 * The ?degmul= and ?renderAdapt= pins are URL switches read once at page load: the tool builds the URL with them, and the readback
 * here checks the page really carries them.
 */
export function applyPinsJs(s: PerfScenario): string {
  const rows = scenarioTierRows(s);
  return `(() => { ${TIER_OPTIONS_JS} ${HIDE_SKY_EMITTERS_JS}
  const ac = window.__ac, dbg = window.acDebug, rows = ${JSON.stringify(rows)};
  ac.gfx.setPreset(${JSON.stringify(s.preset)}, { persist: false });
  gfxabTierOptions.apply(ac, rows);
  const group = dbg.pinDayGroup(${JSON.stringify(s.pins.dayGroup)});
  hideSkyEmitters(${s.pins.skyEmitters === 'hidden' ? 'true' : 'false'});
  const tod = dbg.freezeTimeOfDay(${JSON.stringify(s.pins.timeOfDay)});
  const boom = ${cameraZoomToJs(s.cameraDistance)};
  const c = ac.cameraController;
  c.pitch = Math.max(c.minPitch, Math.min(c.maxPitch, ${JSON.stringify((s.pitch * Math.PI) / 180)}));
  dbg.setPlayerYaw(${JSON.stringify(yawForCompass(s.heading))});
  const d = ac.degradeLod, p = d.prefs, q = new URLSearchParams(location.search);
  const sky = ac.physicsScriptPlayer && ac.physicsScriptPlayer.skyEmitters;
  return {
    preset: ac.gfx.get().active,
    degrade: { degradeDistance: p.degradeDistance, adaptiveDegradeBias: p.adaptiveDegradeBias, adaptiveDegrade: p.adaptiveDegrade },
    ldd: ac.landscapeDrawDistance, degMulPinned: d.controller.pinned, urlRenderAdapt: q.get('renderAdapt'), urlDegmul: q.get('degmul'),
    tod, group,
    skyEmittersVisible: sky ? [...sky].filter((x) => x.object3D && x.object3D.visible).length : null,
    boom, yaw: c.playerYaw, pitch: c.pitch,
  };
})()`;
}

/** Apply a scenario's pins on the live page and report which hold. A pin that did not hold is the caller's exit 3. */
export async function applyPinsTask(page: PerfPage, s: PerfScenario): Promise<PinReport> {
  const st = (await page.evaluate(applyPinsJs(s))) as PinState;
  return judgePins(s, st);
}

export const GOTO_ARRIVE_TIMEOUT_MS = 60_000;

/** Page expression: the player's last-sent cell, or null. */
const CELL_JS = '(() => { const c = window.acDebug && window.acDebug.collisionState && window.acDebug.collisionState(); return c && c.loginComplete !== false ? c.cellId : null; })()';

/**
 * Teleport to the scenario, wait until the server has the player in its landblock (and past LoginComplete), apply the pins, wait
 * `measure.settleMs`, apply them again and report that read. Returns arrived:false (and no pin report) when the teleport never landed.
 */
export async function gotoScenarioTask(page: PerfPage, s: PerfScenario, opts: { arriveTimeoutMs?: number; settle?: boolean } = {}): Promise<{ arrived: boolean; report: PinReport | null }> {
  await page.evaluate(`window.acDebug.sendChat(${JSON.stringify(s.teleport)})`);
  const want = teleportLandblock(s.teleport);
  const deadline = Date.now() + (opts.arriveTimeoutMs ?? GOTO_ARRIVE_TIMEOUT_MS);
  let arrived = false;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    const cell = (await page.evaluate(CELL_JS)) as number | null;
    if (typeof cell === 'number' && cell >>> 16 === want) { arrived = true; break; }
  }
  if (!arrived) return { arrived: false, report: null };
  // Pin on arrival (the day-group and tier pins restream), wait out the settle, then pin again and judge that read: a pin the
  // settle undid (a re-rolled day group, a camera the arrival reset) is a pin that did not hold.
  await applyPinsTask(page, s);
  if (opts.settle !== false) await page.waitForTimeout(s.measure.settleMs);
  return { arrived: true, report: await applyPinsTask(page, s) };
}
