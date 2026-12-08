/**
 * perf-lab PR1: the scenario library (tools/lib/perf-scenario.ts, tools/perf-scenario.ts, perf-lab/). No browser:
 * the page tasks run against a fake page, and applyPinsJs runs in a vm with a fake window (acDebug + __ac) that records its calls.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { goCoordsToCell, goCoordsToGlobal, goCoordsFromGlobal } from '../packages/shared/src/goarrow/coordinates.ts';
import { TIER_ROWS } from '../packages/renderer/src/dreamweave/gfx/qualityTiers.ts';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import { acHeadingFromQuaternion } from '../packages/renderer/src/scene/AcHeading.ts';
import {
  SCENARIO_DIR, SETS_FILE, applyPinsJs, applyPinsTask, gotoScenarioTask, judgePins, parseTeleport, readPinsJs, readPinsTask, listScenarioNames, loadScenario, loadSet, parseScenario, readSets, quatForCompass,
  serializeScenario, telelocFor, validateScenario, yawForCompass, type PerfScenario, type PinState,
} from '../tools/lib/perf-scenario.ts';
import { cmdCheck, cmdImport, cmdList } from '../tools/perf-scenario.ts';
import { CrowdTargetError } from '../tools/lib/crowd-spawn.ts';
import { farLimitBoom } from '../packages/renderer/src/dreamweave/perf/cameraFarLimit.ts';

const SEEDS = ['a9b4-census', 'crowd-npcs', 'dungeon-1', 'holtburg-away', 'holtburg-town-view', 'ml-fight', 'tent-a1a4', 'town-40fps', 'town-noon'];
const seed = (): PerfScenario => JSON.parse(readFileSync(join(SCENARIO_DIR, 'holtburg-town-view.json'), 'utf8')) as PerfScenario;
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const bad = (mut: (s: Record<string, any>) => void): string[] => { const s = clone(seed()) as unknown as Record<string, any>; mut(s); return validateScenario(s); };

describe('seeds', () => {
  it('ship exactly the seed scenarios (the four built here, the spawned-crowd scenario crowd-npcs, the owner stage capture town-40fps, and the tent tent-a1a4 for the visibility sweep) and each validates and is in canonical form', () => {
    expect(listScenarioNames()).toEqual(SEEDS);
    for (const n of SEEDS) {
      const s = loadScenario(n);
      expect(serializeScenario(s)).toBe(readFileSync(join(SCENARIO_DIR, `${n}.json`), 'utf8'));
    }
  });
  it('sets: smoke has 2, town is the two holtburg views plus town-40fps and its noon twin town-noon, nightly is an explicit list WITHOUT the spawned crowd, crowd is its own set', () => {
    expect(loadSet('smoke')).toHaveLength(2);
    expect(loadSet('town')).toEqual(['holtburg-town-view', 'holtburg-away', 'town-40fps', 'town-noon']);
    expect(loadSet('crowd')).toEqual(['crowd-npcs']);
    // nightly is a plain list: a scenario that spawns server objects (and so needs the local server, a Developer account and a cleanup) is never in it by accident
    expect(readSets().sets.nightly).toEqual(['holtburg-town-view', 'holtburg-away', 'town-40fps', 'town-noon', 'a9b4-census', 'dungeon-1']);
    expect(loadSet('nightly')).not.toContain('crowd-npcs');
    // tent-a1a4 (the owner's tent, a pinned location of the visibility sweep) is in no nightly set: it is the sweep's own and is run by name
    expect(loadSet('pinned')).toEqual(['tent-a1a4']);
    expect(loadSet('nightly')).not.toContain('tent-a1a4');
    // ml-fight (the owner's stage capture of a 49-creature fight at Marae Lassel) is in `captures` only: the pack was a passing fight on stage that no local server holds, so it is run by name where that pack stands
    expect(loadSet('captures')).toEqual(['ml-fight']);
    expect(loadSet('nightly')).not.toContain('ml-fight');
    expect([...loadSet('nightly'), ...loadSet('crowd'), ...loadSet('pinned'), ...loadSet('captures')].sort()).toEqual(SEEDS);
    for (const n of loadSet('nightly')) expect(loadScenario(n).population.spawn, n).toBeUndefined();
    expect(() => loadSet('nope')).toThrow(/no set/);
  });
  it('holtburg-town-view teleports to the cell the owner\'s map coordinates (43.1N 32.6E) give, facing the Holtburg POI', () => {
    const c = goCoordsToCell({ ns: 43.1, ew: 32.6 })!;
    const s = loadScenario('holtburg-town-view');
    expect(s.teleport).toBe(telelocFor(c.cell, c.x, c.y, 28, 135));
    expect(s.teleport.startsWith('@teleloc 0xA8B5000B [36 60 28]')).toBe(true);
    expect(loadScenario('holtburg-away').teleport.replace(/ [-\d.]+ 0 0 [-\d.]+$/, '')).toBe(s.teleport.replace(/ [-\d.]+ 0 0 [-\d.]+$/, ''));
    expect(loadScenario('holtburg-away').heading).toBe(315);
    expect(s.teleport).toBe('@teleloc 0xA8B5000B [36 60 28] 0.3827 0 0 -0.9239');
    expect(loadScenario('holtburg-away').teleport).toBe('@teleloc 0xA8B5000B [36 60 28] -0.9239 0 0 -0.3827');
  });
  /** Compass bearing (deg) from a scenario's position to a global (x, north) point. */
  const bearingTo = (teleport: string, poi: { x: number; y: number }): number => {
    const tp = parseTeleport(teleport);
    const gx = (tp.cell >>> 24) * 192 + tp.x, gy = ((tp.cell >>> 16) & 0xff) * 192 + tp.y;
    return ((Math.atan2(poi.x - gx, poi.y - gy) * 180) / Math.PI + 360) % 360;
  };
  const circ = (a: number, b: number): number => Math.abs(((a - b + 540) % 360) - 180);
  // The Holtburg POI (@telepoi holtburg) = the draw-census park spot, global x 32532, north 34567 (tools/draw-census.ts PARK_A9B4).
  const HOLTBURG_POI = { x: 32532, y: 34567 };
  it('the town view faces the Holtburg POI (within 10 degrees) and the away view faces away from it', () => {
    const g = goCoordsToGlobal({ ns: 43.1, ew: 32.6 });
    expect(g.x).toBeCloseTo(32292, 3);
    const town = loadScenario('holtburg-town-view'), away = loadScenario('holtburg-away');
    const b = bearingTo(town.teleport, HOLTBURG_POI);
    expect(b).toBeCloseTo(135.59, 1);
    expect(circ(town.heading, b)).toBeLessThanOrEqual(10);
    expect(circ(away.heading, (b + 180) % 360)).toBeLessThanOrEqual(10);
    expect(goCoordsFromGlobal(HOLTBURG_POI.x, HOLTBURG_POI.y).ns).toBeLessThan(43.1);
  });
  it('every seed\'s quaternion is unit length and faces its heading', () => {
    for (const n of SEEDS) {
      const s = loadScenario(n);
      const q = parseTeleport(s.teleport).q;
      expect(Math.hypot(q.w, q.x, q.y, q.z)).toBeCloseTo(1, 3);
      const compass = (((-acHeadingFromQuaternion(q.w, q.x, q.y, q.z) * 180) / Math.PI) + 720) % 360;
      expect(circ(compass, s.heading), n).toBeLessThanOrEqual(0.5);
    }
  });
  it('town-noon is town-40fps except for its name, notes and the two time pins', () => {
    const strip = (n: string): Record<string, any> => {
      const s = JSON.parse(JSON.stringify(loadScenario(n))) as Record<string, any>;
      delete s.name; delete s.notes; delete s.pins.timeOfDay; delete s.pins.dayGroup;
      return s;
    };
    expect(strip('town-noon')).toEqual(strip('town-40fps'));
    expect(loadScenario('town-noon').pins.timeOfDay).toBe(0.5);
  });
  it('the a9b4 seed sits on the census park spot (global x 32532, north 34567)', () => {
    const m = /^@teleloc 0x([0-9A-F]{4})([0-9A-F]{4}) \[(\S+) (\S+) (\S+)\]/.exec(loadScenario('a9b4-census').teleport)!;
    const lb = parseInt(m[1], 16);
    expect([(lb >> 8) * 192 + Number(m[3]), (lb & 0xff) * 192 + Number(m[4])]).toEqual([32532, 34567]);
  });
  it('the tier rows of each seed are the high tier\'s', () => {
    for (const n of SEEDS) {
      const s = loadScenario(n);
      expect(s.tier).toEqual({ landscapeDrawDistance: TIER_ROWS.high.landscapeDrawDistance, degradeDistance: TIER_ROWS.high.degradeDistance, adaptiveDegrade: TIER_ROWS.high.adaptiveDegrade, adaptiveDegradeBias: TIER_ROWS.high.adaptiveDegradeBias });
    }
  });
});

describe('validateScenario rejects malformed files', () => {
  it('accepts the seed', () => { expect(validateScenario(seed())).toEqual([]); });
  it('not an object', () => { expect(validateScenario([])).toHaveLength(1); });
  it('missing top-level fields', () => {
    for (const k of ['teleport', 'heading', 'pitch', 'cameraDistance', 'preset', 'tier', 'pins', 'population', 'measure', 'source', 'name', 'schema']) {
      expect(bad((s) => { delete s[k]; }).length, k).toBeGreaterThan(0);
    }
  });
  it('missing nested fields', () => {
    expect(bad((s) => { delete s.tier.degradeDistance; })).toEqual(['tier.degradeDistance: must be a number']);
    expect(bad((s) => { delete s.pins.timeOfDay; })).toEqual(['pins.timeOfDay: must be a number']);
    expect(bad((s) => { delete s.measure.secs; })).toEqual(['measure.secs: must be a number']);
    expect(bad((s) => { delete s.source.at; })).toEqual(['source.at: must be an ISO time']);
  });
  it('bad enums', () => {
    expect(bad((s) => { s.preset = 'ultra'; })[0]).toMatch(/^preset:/);
    expect(bad((s) => { s.pins.skyEmitters = 'maybe'; })[0]).toMatch(/^pins.skyEmitters:/);
    expect(bad((s) => { s.population.mode = 'frozen'; })[0]).toMatch(/^population.mode:/);
    expect(bad((s) => { s.measure.motion = 'spin'; })[0]).toMatch(/^measure.motion:/);
    expect(bad((s) => { s.source.capturedFrom = 'dev'; })[0]).toMatch(/^source.capturedFrom:/);
  });
  it('adaptiveDegradeBias outside -1..1', () => {
    expect(bad((s) => { s.tier.adaptiveDegradeBias = 1.5; })[0]).toMatch(/^tier.adaptiveDegradeBias: must be in -1\.\.1/);
    expect(bad((s) => { s.tier.adaptiveDegradeBias = -1.01; })[0]).toMatch(/^tier.adaptiveDegradeBias/);
    expect(bad((s) => { s.tier.adaptiveDegradeBias = -1; })).toEqual([]);
    expect(bad((s) => { s.tier.adaptiveDegradeBias = 1; })).toEqual([]);
  });
  it('other range and shape rules', () => {
    expect(bad((s) => { s.schema = 2; })[0]).toMatch(/^schema:/);
    expect(bad((s) => { s.name = 'Bad Name'; })[0]).toMatch(/^name:/);
    expect(bad((s) => { s.teleport = '@telepoi holtburg'; })[0]).toMatch(/^teleport:/);
    expect(bad((s) => { s.heading = 360; }).some((l) => /^heading:/.test(l))).toBe(true);
    expect(bad((s) => { s.pitch = 91; })[0]).toMatch(/^pitch:/);
    expect(bad((s) => { s.pins.timeOfDay = 1; })[0]).toMatch(/^pins.timeOfDay:/);
    expect(bad((s) => { s.pins.degmul = 2; })[0]).toMatch(/^pins.degmul:/);
    expect(bad((s) => { s.pins.dayGroup = -1; })[0]).toMatch(/^pins.dayGroup:/);
    expect(bad((s) => { s.pins.dayGroup = 'Sunny'; })).toEqual([]);
    expect(bad((s) => { s.tier.landscapeDrawDistance = 7.5; })[0]).toMatch(/must be an integer/);
    expect(bad((s) => { s.tier.adaptiveDegrade = 1; })[0]).toMatch(/^tier.adaptiveDegrade:/);
    expect(bad((s) => { s.population.expect = { radiusM: 60, byWcid: { x: 1 }, tolerancePct: 10 }; })[0]).toMatch(/key must be a decimal wcid/);
    expect(bad((s) => { s.population.expect = { radiusM: 60, byWcid: { 1234: 3 }, tolerancePct: 10 }; })).toEqual([]);
  });
  it('cameraDistance beyond the far-limit-reachable boom at the scenario\'s pitch is refused (the first live run pinned 12 at pitch -8 and got 10.036)', () => {
    const reach = farLimitBoom((-8 * Math.PI) / 180);
    expect(reach).toBeCloseTo(11.007, 3); // the limit; the live zoom stopped a notch short of it, at 10.036
    const refused = bad((s) => { s.cameraDistance = 12; });
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatch(/^cameraDistance: 12 is past the far-limit-reachable boom at pitch -8 \(11\.007 m/);
    expect(bad((s) => { s.cameraDistance = reach + 0.001; })[0]).toMatch(/^cameraDistance:/);
    expect(bad((s) => { s.cameraDistance = reach; })).toEqual([]); // exactly the limit is not refused (the pin tolerates 1e-6)
    expect(bad((s) => { s.cameraDistance = 10; })).toEqual([]);
    expect(bad((s) => { s.cameraDistance = 0; })).toEqual([]); // 0 = the default boom
    // the reach moves with the pitch, and the rule reads the scenario's own pitch: 12 m is past the limit at -8 (11.007) but within it at -20 (12.472) and past it at 0 (10.440)
    expect(bad((s) => { s.pitch = -20; s.cameraDistance = 12; })).toEqual([]);
    expect(bad((s) => { s.pitch = 0; s.cameraDistance = 12; })[0]).toMatch(/^cameraDistance: 12 is past the far-limit-reachable boom at pitch 0 \(10\.440 m/);
  });
  it('a boom the rule accepts is a boom the pin judge accepts when the zoom reaches the limit, and one it refuses fails the pin as far-limit', () => {
    const reach = farLimitBoom((seed().pitch * Math.PI) / 180);
    const base = runApply(seed(), fakeWindow());
    const boomCheck = (boom: number, got: number) => judgePins({ ...seed(), cameraDistance: boom }, { ...base, boom: got }).checks.find((c) => c.pin === 'cameraDistance')!;
    expect(validateScenario({ ...seed(), cameraDistance: 10 })).toEqual([]);
    expect(boomCheck(10, 10.036250030825835).ok).toBe(true); // what the live zoom landed on
    expect(validateScenario({ ...seed(), cameraDistance: 12 })).toHaveLength(1);
    const c = boomCheck(12, reach); // the live run: want 12, the zoom stopped at the far limit
    expect(c.ok).toBe(false);
    expect(c.reason).toBe('far-limit');
  });
  it('every shipped scenario holds a boom the zoom can reach at its own pitch', () => {
    for (const n of SEEDS) {
      const sc = loadScenario(n);
      expect(sc.cameraDistance, n).toBeLessThanOrEqual(farLimitBoom((sc.pitch * Math.PI) / 180) + 1e-6);
    }
    expect(loadScenario('holtburg-town-view').cameraDistance).toBe(10);
    expect(loadScenario('holtburg-away').cameraDistance).toBe(10);
  });
  it('quaternion must be unit length and agree with the heading', () => {
    expect(bad((s) => { s.teleport = '@teleloc 0xA8B5000B [36 60 28] 0.5 0 0 -0.5'; })[0]).toMatch(/unit length/);
    expect(bad((s) => { s.heading = 112.5; })[0]).toMatch(/faces compass 135\.00, but heading is 112\.5/);
    expect(bad((s) => { s.heading = 135.4; })).toEqual([]);
    expect(bad((s) => { s.heading = 135.6; })[0]).toMatch(/must agree within 0\.5/);
  });
  it('unknown fields are refused (a typo must not pass silently)', () => {
    expect(bad((s) => { s.pins.timeofday = 0.5; })).toEqual(['pins.timeofday: unknown field']);
    expect(bad((s) => { s.extra = 1; })).toEqual(['extra: unknown field']);
  });
  it('parseScenario names the file and lists every problem', () => {
    const s = clone(seed()) as any; delete s.teleport; s.preset = 'x';
    expect(() => parseScenario(JSON.stringify(s), 'f.json')).toThrow(/f\.json: 2 problem/);
    expect(() => parseScenario('{', 'f.json')).toThrow(/not JSON/);
  });
  it('a scenario file whose name differs from its file name is refused on load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'perf-scn-'));
    const s = seed(); s.name = 'other-name';
    writeFileSync(join(dir, 'holtburg-town-view.json'), serializeScenario(s));
    expect(() => loadScenario('holtburg-town-view', dir)).toThrow(/must equal the file name/);
  });
});

describe('import and canonical form', () => {
  it('import round-trip is byte-stable, whatever key order the capture used', () => {
    const dir = mkdtempSync(join(tmpdir(), 'perf-scn-'));
    const s = seed();
    const shuffled = JSON.stringify({ source: s.source, measure: s.measure, notes: s.notes, population: s.population, pins: s.pins, tier: s.tier, preset: s.preset, cameraDistance: s.cameraDistance, pitch: s.pitch, heading: s.heading, teleport: s.teleport, name: s.name, schema: 1 });
    const cap = join(dir, 'dwscene-holtburg-town-view.json');
    writeFileSync(cap, shuffled);
    const dest = cmdImport(cap, join(dir, 'scenarios'));
    const first = readFileSync(dest, 'utf8');
    expect(first).toBe(readFileSync(join(SCENARIO_DIR, 'holtburg-town-view.json'), 'utf8'));
    cmdImport(dest, join(dir, 'scenarios'));
    expect(readFileSync(dest, 'utf8')).toBe(first);
    expect(readdirSync(join(dir, 'scenarios'))).toEqual(['holtburg-town-view.json']);
  });
  it('import refuses an invalid capture and writes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'perf-scn-'));
    const s = clone(seed()) as any; s.tier.adaptiveDegradeBias = 3;
    const cap = join(dir, 'dwscene-x.json');
    writeFileSync(cap, JSON.stringify(s));
    expect(() => cmdImport(cap, join(dir, 'out'))).toThrow(/adaptiveDegradeBias/);
    expect(() => readdirSync(join(dir, 'out'))).toThrow();
  });
  it('check passes on the shipped library and fails on a broken file; list prints scenarios and sets', () => {
    expect(cmdCheck('all')).toEqual([]);
    expect(cmdList().filter((l) => l.startsWith('set '))).toHaveLength(6);
    const dir = mkdtempSync(join(tmpdir(), 'perf-scn-'));
    const s = clone(seed()) as any; s.pins.degmul = 9;
    writeFileSync(join(dir, 'holtburg-town-view.json'), JSON.stringify(s));
    expect(cmdCheck('all', dir, SETS_FILE).join('\n')).toMatch(/pins\.degmul/);
  });
});

describe('heading and teleport helpers', () => {
  it('compass 0 faces north: quaternion identity, camera yaw pi (renderer yaw 0 faces south)', () => {
    expect(quatForCompass(0)).toEqual({ qw: 1, qx: 0, qy: 0, qz: 0 });
    expect(yawForCompass(0)).toBeCloseTo(Math.PI, 9);
    expect(yawForCompass(180)).toBeCloseTo(0, 9);
  });
  it('compass 90 (east): AC heading turns counter-clockwise, so qz is negative; yaw agrees with the radar sense (yaw - pi)', () => {
    const q = quatForCompass(90);
    expect(q.qz).toBeLessThan(0);
    expect(q.qz).toBeCloseTo(-Math.SQRT1_2, 4);
    expect(yawForCompass(90)).toBeCloseTo(-Math.PI / 2, 9);
  });
});

/** A fake window recording every write applyPinsJs makes. */
interface FakeOpts { sky?: boolean; dayGroupOk?: boolean; urlQuery?: string; highRes?: boolean; stubbornOverride?: boolean; noopSetters?: boolean; cell?: number; x?: number; y?: number; /** The bridge URL the page's session connection holds (default local; null = no connection object). */ bridge?: string | null }
function fakeWindow(over: FakeOpts = {}) {
  const calls: string[] = [];
  const emitters = [{ object3D: { visible: true } }, { object3D: { visible: true } }];
  const cameraController = {
    minPitch: -1.4, maxPitch: 1.4, pitch: 0, playerYaw: 0, cameraDistance: 5, viewPitch: 0,
    resetZoom() { calls.push('resetZoom'); this.cameraDistance = 5; },
    zoomBy() { calls.push('zoomBy'); this.cameraDistance += 1.5; },
  };
  const prefs = { degradeDistance: 0, adaptiveDegradeBias: 0, adaptiveDegrade: false };
  const values = { textureFiltering: 0, landscapeTextureDetail: 3, environmentTextureDetail: 2 };
  const detail = { isEnabled: false, isLandscapeEnabled: false };
  let ldd = 5;
  const gfxState = { active: 'classic', chosen: 'classic', chosenEffects: { ...presetEffects('classic') } as Record<string, boolean>, override: over.stubbornOverride ? { ...presetEffects('classic'), fakeEffect: true } : null as Record<string, boolean> | null };
  const sync = () => { gfxState.chosenEffects = { ...presetEffects(gfxState.chosen as 'high'), ...(gfxState.override ?? {}) }; };
  sync();
  const setters = (f: () => void) => { if (!over.noopSetters) f(); };
  const ac: any = {
    gfx: {
      setPreset: (p: string, o: any) => { calls.push(`setPreset ${p} ${JSON.stringify(o)}`); gfxState.active = p; gfxState.chosen = p; if (o && o.clearOverrides && !over.stubbornOverride) gfxState.override = null; sync(); },
      get: () => ({ active: gfxState.active, chosen: gfxState.chosen, chosenEffects: gfxState.chosenEffects }),
    },
    textureSamplerPrefs: { values, highResMounted: over.highRes !== false },
    detailTexturing: detail,
    setTexturePrefs: (v: any) => { calls.push(`setTexturePrefs ${JSON.stringify(v)}`); setters(() => Object.assign(values, v)); },
    setDetailTexturing: (v: boolean) => { calls.push(`setDetailTexturing ${v}`); setters(() => { detail.isEnabled = v; }); },
    setLandscapeDetailTexturing: (v: boolean) => { calls.push(`setLandscapeDetailTexturing ${v}`); setters(() => { detail.isLandscapeEnabled = v; }); },
    setDegradePrefs: (v: any) => { calls.push(`setDegradePrefs ${JSON.stringify(v)}`); setters(() => Object.assign(prefs, v)); },
    setLandscapeDrawDistance: (v: number) => { calls.push(`setLandscapeDrawDistance ${v}`); setters(() => { ldd = v; }); },
    get landscapeDrawDistance() { return ldd; },
    degradeLod: { prefs, controller: { pinned: 1 } },
    cameraController,
    skybox: { isTimeOfDayFrozen: false, currentTimeOfDay: 0.1 },
    physicsScriptPlayer: over.sky === false ? null : { skyEmitters: new Set(emitters) },
  };
  let pinnedGroup = false;
  const acDebug = {
    pinDayGroup: (g: unknown) => { calls.push(`pinDayGroup ${JSON.stringify(g)}`); pinnedGroup = over.dayGroupOk !== false; return { ok: pinnedGroup }; },
    dayGroup: () => ({ name: 'Sunny', index: 0, pinned: pinnedGroup }),
    freezeTimeOfDay: (t: number) => { calls.push(`freezeTimeOfDay ${t}`); ac.skybox.isTimeOfDayFrozen = true; ac.skybox.currentTimeOfDay = t; return {}; },
    setPlayerYaw: (y: number) => { calls.push(`setPlayerYaw ${y.toFixed(6)}`); cameraController.playerYaw = y; return y; },
    sendChat: (t: string) => { calls.push(`sendChat ${t}`); },
    collisionState: () => ({ loginComplete: true, cellId: over.cell ?? 0xA8B5000B, serverFrame: { cellId: over.cell ?? 0xA8B5000B, x: over.x ?? 36.5, y: over.y ?? 60.5, z: 28 } }),
  };
  const win = { __ac: ac, acDebug, ...(over.bridge === null ? {} : { __aceConnection: { bridgeUrl: over.bridge ?? 'ws://localhost:9090' } }), location: { search: over.urlQuery ?? '?diag=1&degmul=1&renderAdapt=0' } };
  return { win, calls, emitters, gfxState, ac };
}
type Fake = ReturnType<typeof fakeWindow>;
const ctx = (w: Fake) => ({ window: w.win, location: w.win.location, URLSearchParams, Math });
const pageFor = (w: Fake, onWait?: (ms: number) => void) => ({
  evaluate: async (js: string) => runInNewContext(js, ctx(w)),
  waitForTimeout: async (ms: number) => { onWait?.(ms); },
});
const runApply = (s: PerfScenario, w: Fake): PinState => runInNewContext(applyPinsJs(s), ctx(w)) as PinState;
const failed = (r: { checks: { pin: string; ok: boolean }[] }): string[] => r.checks.filter((c) => !c.ok).map((c) => c.pin).sort();

describe('applyPinsTask', () => {
  it('applies every pin in the planned order and reports all held', async () => {
    const s = seed();
    const w = fakeWindow();
    const rep = await applyPinsTask(pageFor(w), s);
    expect(rep.held, JSON.stringify(rep.checks.filter((c) => !c.ok))).toBe(true);
    expect(rep.checks.map((c) => c.pin)).toEqual(['errors', 'position', 'preset', 'chosenEffects', 'degradeDistance', 'adaptiveDegradeBias', 'adaptiveDegrade', 'landscapeDrawDistance', 'textureFiltering', 'landscapeTextureDetail', 'environmentTextureDetail', 'buildingDetailTextures', 'landscapeDetailTextures', 'highResMounted', 'degmul', 'renderAdapt', 'timeOfDay', 'dayGroup', 'skyEmitters', 'cameraDistance', 'heading', 'pitch']);
    const order = w.calls.map((c) => c.split(' ')[0]);
    expect(order.indexOf('setPreset')).toBeLessThan(order.indexOf('setDegradePrefs'));
    expect(order.indexOf('pinDayGroup')).toBeLessThan(order.indexOf('freezeTimeOfDay'));
    expect(order.indexOf('freezeTimeOfDay')).toBeLessThan(order.indexOf('resetZoom'));
    expect(order.indexOf('resetZoom')).toBeLessThan(order.indexOf('setPlayerYaw'));
    expect(w.calls).toContain('setPreset high {"persist":false,"clearOverrides":true}');
    expect(w.calls).toContain('setLandscapeDrawDistance 15');
    expect(w.calls).toContain('setDegradePrefs {"adaptiveDegrade":true,"adaptiveDegradeBias":1,"degradeDistance":100}');
    expect(w.calls).toContain('pinDayGroup 0');
    expect(w.calls).toContain('freezeTimeOfDay 0.5');
    expect(w.calls).toContain(`setPlayerYaw ${yawForCompass(135).toFixed(6)}`);
    expect(w.emitters.every((e) => !e.object3D.visible)).toBe(true);
    expect(w.ac.cameraController.pitch).toBeCloseTo((-8 * Math.PI) / 180, 9);
  });
  it('skyEmitters "shown" makes every emitter visible and verifies the count', () => {
    const s = seed(); s.pins.skyEmitters = 'shown';
    const w = fakeWindow();
    for (const e of w.emitters) e.object3D.visible = false;
    const st = runApply(s, w);
    expect(st.sky).toEqual({ visible: 2, total: 2 });
    expect(judgePins(s, st).checks.find((c) => c.pin === 'skyEmitters')!.ok).toBe(true);
    for (const e of w.emitters) e.object3D.visible = false;
    expect(judgePins(s, { ...st, sky: { visible: 0, total: 2 } }).checks.find((c) => c.pin === 'skyEmitters')!.ok).toBe(false);
  });
  it('reports which pins do not hold: URL switches missing, day group refused', () => {
    const s = seed();
    const rep = judgePins(s, runApply(s, fakeWindow({ dayGroupOk: false, urlQuery: '?diag=1' })));
    expect(failed(rep)).toEqual(['dayGroup', 'degmul', 'renderAdapt']);
  });
  it('a page with no sky emitter list yields held:false with a recorded error, not a throw', async () => {
    const s = seed();
    const rep = await applyPinsTask(pageFor(fakeWindow({ sky: false })), s);
    expect(rep.held).toBe(false);
    expect(rep.state.errors.join(' ')).toMatch(/skyEmitters: .*skyEmitters is missing/);
    expect(failed(rep)).toEqual(['errors', 'skyEmitters']);
  });
  it('setters that do nothing do not read as held (the prefs are read back, not assumed)', () => {
    const s = seed();
    const rep = judgePins(s, runApply(s, fakeWindow({ noopSetters: true })));
    expect(failed(rep)).toEqual(['adaptiveDegrade', 'adaptiveDegradeBias', 'buildingDetailTextures', 'degradeDistance', 'environmentTextureDetail', 'landscapeDetailTextures', 'landscapeDrawDistance', 'landscapeTextureDetail', 'textureFiltering']);
  });
  it('highResMounted:false fails a Very High environment-texture pin', () => {
    const s = seed();
    expect(TIER_ROWS.high.environmentTextureDetail).toBe(0);
    expect(failed(judgePins(s, runApply(s, fakeWindow({ highRes: false }))))).toEqual(['highResMounted']);
  });
  it('a preset override that survives clearOverrides fails chosenEffects', () => {
    const s = seed();
    const w = fakeWindow({ stubbornOverride: true });
    expect(failed(judgePins(s, runApply(s, w)))).toEqual(['chosenEffects']);
  });
  it('a preset override IS cleared by the pin when the page honours clearOverrides', () => {
    const s = seed();
    const w = fakeWindow();
    w.gfxState.override = { fakeEffect: true };
    expect(failed(judgePins(s, runApply(s, w)))).toEqual([]);
  });
  it('judgePins fails a camera that stopped short (far limit), a drifted heading, and a wrong pitch', () => {
    const s = seed();
    const st = runApply(s, fakeWindow());
    expect(failed(judgePins(s, { ...st, boom: 3 }))).toEqual(['cameraDistance']);
    expect(failed(judgePins(s, { ...st, yaw: (st.yaw ?? 0) + 0.1 }))).toEqual(['heading']);
    expect(failed(judgePins(s, { ...st, pitch: 0.5 }))).toEqual(['pitch']);
  });
});

describe('readPinsTask', () => {
  it('writes nothing', async () => {
    const s = seed();
    const w = fakeWindow();
    const rep = await readPinsTask(pageFor(w), s);
    expect(w.calls).toEqual([]);
    expect(rep.held).toBe(false); // an unpinned page
    expect(readPinsJs()).not.toMatch(/setPreset|pinDayGroup|freezeTimeOfDay|setPlayerYaw|zoomBy|resetZoom|sendChat/);
  });
  it('a read after apply reports held', async () => {
    const s = seed();
    const w = fakeWindow();
    runApply(s, w);
    expect((await readPinsTask(pageFor(w), s)).held).toBe(true);
  });
});

describe('gotoScenarioTask', () => {
  const crowdSeed = (): PerfScenario => loadScenario('crowd-npcs');
  it('a scenario with population.spawn runs the spawn step after the arrival and BEFORE the pins; one without never calls it', async () => {
    const events: string[] = [];
    const w = fakeWindow({ cell: 0xA9B30012, x: 48, y: 30 });
    const page = { evaluate: async (js: string) => { events.push(/^window\.acDebug\.sendChat/.test(js) ? 'sendChat' : /setPreset|gfxabTierOptions/.test(js) ? 'pins' : 'read'); return runInNewContext(js, ctx(w)); }, waitForTimeout: async () => {} };
    const s = crowdSeed();
    const r = await gotoScenarioTask(page, s, { spawn: async (p, sc) => { events.push(`spawn ${sc.name} samePage=${p === page}`); } });
    expect(r.arrived).toBe(true);
    expect(events.filter((e) => e.startsWith('spawn'))).toEqual(['spawn crowd-npcs samePage=true']);
    expect(events.indexOf('spawn crowd-npcs samePage=true')).toBeGreaterThan(events.indexOf('sendChat'));
    expect(events.indexOf('spawn crowd-npcs samePage=true')).toBeLessThan(events.indexOf('pins'));
    const none: string[] = [];
    await gotoScenarioTask(pageFor(fakeWindow()), seed(), { spawn: async () => { none.push('called'); } });
    expect(none).toEqual([]);
  });
  it('a scenario with population.spawn is refused BEFORE its own @teleloc when the page\'s session connection is not local (also with spawn:false, which goes on to @delete); a local one proceeds; a scenario with no spawn never asks', async () => {
    const remote = fakeWindow({ cell: 0xA9B30012, x: 48, y: 30, bridge: 'wss://stage.example.com/ws' });
    await expect(gotoScenarioTask(pageFor(remote), crowdSeed(), { spawn: async () => undefined })).rejects.toThrow(CrowdTargetError);
    await expect(gotoScenarioTask(pageFor(remote), crowdSeed(), { spawn: false })).rejects.toThrow(CrowdTargetError);
    expect(remote.calls).toEqual([]); // not one sendChat, not one pin
    const local = fakeWindow({ cell: 0xA9B30012, x: 48, y: 30, bridge: 'ws://127.0.0.1:9090' });
    expect((await gotoScenarioTask(pageFor(local), crowdSeed(), { spawn: async () => undefined })).arrived).toBe(true);
    // a scenario with no spawn is not judged, whatever its page connects to
    const plainRemote = fakeWindow({ bridge: 'wss://stage.example.com/ws' });
    await expect(gotoScenarioTask(pageFor(plainRemote), seed(), {})).resolves.toBeDefined();
  });
  it('spawn:false skips the step (perf-world-reset removes the crowd instead of making it), and a spawn that throws propagates', async () => {
    const w = fakeWindow({ cell: 0xA9B30012, x: 48, y: 30 });
    await gotoScenarioTask(pageFor(w), crowdSeed(), { spawn: false });
    expect(w.calls.filter((c) => c.startsWith('sendChat'))).toEqual([`sendChat ${crowdSeed().teleport}`]); // the teleport only: no @teleloc to a stand point, no @createliveops
    await expect(gotoScenarioTask(pageFor(fakeWindow({ cell: 0xA9B30012, x: 48, y: 30 })), crowdSeed(), { spawn: async () => { throw new Error('crowd short'); } })).rejects.toThrow('crowd short');
  });
  it('sends the teleport, waits for the cell and position, then judges a pure read taken after frames', async () => {
    const s = seed();
    const w = fakeWindow();
    const waits: number[] = [];
    const page = pageFor(w, (ms) => waits.push(ms));
    const r = await gotoScenarioTask(page, s);
    expect(r.arrived).toBe(true);
    expect(r.report?.held, JSON.stringify(r.report?.checks.filter((c) => !c.ok))).toBe(true);
    expect(w.calls[0]).toBe(`sendChat ${s.teleport}`);
    expect(w.calls.filter((c) => c.startsWith('setPreset'))).toHaveLength(1);
    expect(waits).toContain(s.measure.settleMs);
    expect(waits[waits.length - 1]).toBe(500);
    expect(r.report!.checks.at(-1)).toEqual({ pin: 'tierSettled', want: true, got: true, ok: true });
  });
  it('a tier that flips to medium after a frame is held:false (the verdict is a read, not the setters\' echo)', async () => {
    const s = seed();
    const w = fakeWindow();
    const page = pageFor(w, (ms) => { if (ms === 500) { w.gfxState.active = 'medium'; } });
    const r = await gotoScenarioTask(page, s);
    expect(r.report?.held).toBe(false);
    expect(failed(r.report!)).toEqual(['preset']);
  });
  it('late-spawned sky emitters are re-hidden after the settle', async () => {
    const s = seed();
    const w = fakeWindow();
    const page = pageFor(w, (ms) => { if (ms === s.measure.settleMs) for (const e of w.emitters) e.object3D.visible = true; });
    const r = await gotoScenarioTask(page, s);
    expect(r.report?.held).toBe(true);
    expect(w.emitters.every((e) => !e.object3D.visible)).toBe(true);
  });
  it('same landblock but the wrong cell is not arrived', async () => {
    const s = seed();
    const w = fakeWindow({ cell: 0xA8B50011 });
    const r = await gotoScenarioTask({ evaluate: async (js) => runInNewContext(js, ctx(w)), waitForTimeout: async () => { await new Promise((x) => setTimeout(x, 5)); } }, s, { arriveTimeoutMs: 30 });
    expect(r).toEqual({ arrived: false, report: null });
    expect(w.calls.some((c) => c.startsWith('setPreset'))).toBe(false);
  });
  it('the right cell but 10 m away is not arrived; 1.5 m away is', async () => {
    const s = seed();
    const far = fakeWindow({ x: 46, y: 60 });
    const slow = (w: Fake) => ({ evaluate: async (js: string) => runInNewContext(js, ctx(w)), waitForTimeout: async () => { await new Promise((x) => setTimeout(x, 5)); } });
    expect((await gotoScenarioTask(slow(far), s, { arriveTimeoutMs: 30 })).arrived).toBe(false);
    const close = fakeWindow({ x: 37.5, y: 61 });
    const r = await gotoScenarioTask(pageFor(close), s);
    expect(r.arrived).toBe(true);
    expect(r.report?.held).toBe(true);
  });
  it('judgePins fails a player who is somewhere else', () => {
    const s = seed();
    const st = runApply(s, fakeWindow({ cell: 0xA8B50011 }));
    expect(failed(judgePins(s, st))).toEqual(['position']);
  });
  it('a tier that never settles (HiFi DAT not mounted) is held:false with a tierSettled failure', async () => {
    const s = seed();
    const w = fakeWindow({ highRes: false });
    const page = { evaluate: async (js: string) => runInNewContext(js, ctx(w)), waitForTimeout: async () => { await new Promise((x) => setTimeout(x, 2)); } };
    const r = await gotoScenarioTask(page, s, { settleTimeoutMs: 20 });
    expect(r.arrived).toBe(true);
    expect(failed(r.report!)).toEqual(['highResMounted', 'tierSettled']);
  });
});
