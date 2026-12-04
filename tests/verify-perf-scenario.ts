/**
 * perf-lab PR1: the scenario library (tools/lib/perf-scenario.ts, tools/perf-scenario.ts, perf-lab/). No browser:
 * the page tasks run against a fake page, and applyPinsJs runs in a vm with a fake window (acDebug + __ac) that records its calls.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { goCoordsToCell } from '../packages/shared/src/goarrow/coordinates.ts';
import { TIER_ROWS } from '../packages/renderer/src/dreamweave/gfx/qualityTiers.ts';
import {
  SCENARIO_DIR, SETS_FILE, applyPinsJs, applyPinsTask, gotoScenarioTask, judgePins, listScenarioNames, loadScenario, loadSet, parseScenario, quatForCompass,
  serializeScenario, telelocFor, validateScenario, yawForCompass, type PerfScenario, type PinState,
} from '../tools/lib/perf-scenario.ts';
import { cmdCheck, cmdImport, cmdList } from '../tools/perf-scenario.ts';

const SEEDS = ['a9b4-census', 'dungeon-1', 'holtburg-away', 'holtburg-town-view'];
const seed = (): PerfScenario => JSON.parse(readFileSync(join(SCENARIO_DIR, 'holtburg-town-view.json'), 'utf8')) as PerfScenario;
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const bad = (mut: (s: Record<string, any>) => void): string[] => { const s = clone(seed()) as unknown as Record<string, any>; mut(s); return validateScenario(s); };

describe('seeds', () => {
  it('ship exactly the four seed scenarios and each validates and is in canonical form', () => {
    expect(listScenarioNames()).toEqual(SEEDS);
    for (const n of SEEDS) {
      const s = loadScenario(n);
      expect(serializeScenario(s)).toBe(readFileSync(join(SCENARIO_DIR, `${n}.json`), 'utf8'));
    }
  });
  it('sets: smoke has 2, town is the two holtburg views, nightly is all', () => {
    expect(loadSet('smoke')).toHaveLength(2);
    expect(loadSet('town')).toEqual(['holtburg-town-view', 'holtburg-away']);
    expect(loadSet('nightly')).toEqual(SEEDS);
    expect(() => loadSet('nope')).toThrow(/no set/);
  });
  it('holtburg-town-view teleports to the cell the owner\'s map coordinates (43.1N 32.6E) give, facing ESE', () => {
    const c = goCoordsToCell({ ns: 43.1, ew: 32.6 })!;
    const s = loadScenario('holtburg-town-view');
    expect(s.teleport).toBe(telelocFor(c.cell, c.x, c.y, 28, 112.5));
    expect(s.teleport.startsWith('@teleloc 0xA8B5000B [36 60 28]')).toBe(true);
    expect(loadScenario('holtburg-away').teleport.replace(/ [-\d.]+ 0 0 [-\d.]+$/, '')).toBe(s.teleport.replace(/ [-\d.]+ 0 0 [-\d.]+$/, ''));
    expect(loadScenario('holtburg-away').heading).toBe(292.5);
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
    expect(bad((s) => { s.heading = 360; })[0]).toMatch(/^heading:/);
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
    expect(cmdList().filter((l) => l.startsWith('set '))).toHaveLength(3);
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

/** A fake window recording every call applyPinsJs makes. */
function fakeWindow(over: { sky?: boolean; dayGroupOk?: boolean; urlQuery?: string } = {}) {
  const calls: string[] = [];
  const emitters = [{ object3D: { visible: true } }, { object3D: { visible: true } }];
  const cameraController = {
    minPitch: -1.4, maxPitch: 1.4, pitch: 0, playerYaw: 0, cameraDistance: 5,
    resetZoom() { calls.push('resetZoom'); this.cameraDistance = 5; },
    zoomBy() { calls.push('zoomBy'); this.cameraDistance += 1.5; },
  };
  const prefs = { degradeDistance: 0, adaptiveDegradeBias: 0, adaptiveDegrade: false };
  let active = 'classic';
  let ldd = 5;
  const ac: any = {
    gfx: { setPreset: (p: string, o: any) => { calls.push(`setPreset ${p} ${JSON.stringify(o)}`); active = p; }, get: () => ({ active }) },
    textureSamplerPrefs: { values: {} }, detailTexturing: { isEnabled: false, isLandscapeEnabled: false },
    setTexturePrefs: (v: any) => calls.push(`setTexturePrefs ${JSON.stringify(v)}`),
    setDetailTexturing: (v: boolean) => calls.push(`setDetailTexturing ${v}`),
    setLandscapeDetailTexturing: (v: boolean) => calls.push(`setLandscapeDetailTexturing ${v}`),
    setDegradePrefs: (v: any) => { calls.push(`setDegradePrefs ${JSON.stringify(v)}`); Object.assign(prefs, v); },
    setLandscapeDrawDistance: (v: number) => { calls.push(`setLandscapeDrawDistance ${v}`); ldd = v; },
    get landscapeDrawDistance() { return ldd; },
    degradeLod: { prefs, controller: { pinned: 1 } },
    cameraController,
    physicsScriptPlayer: over.sky === false ? null : { skyEmitters: new Set(emitters) },
  };
  const acDebug = {
    pinDayGroup: (g: unknown) => { calls.push(`pinDayGroup ${JSON.stringify(g)}`); return { ok: over.dayGroupOk !== false, name: 'Sunny', index: 0, pinned: true }; },
    freezeTimeOfDay: (t: number) => { calls.push(`freezeTimeOfDay ${t}`); return { frozen: true, timeOfDay: t }; },
    setPlayerYaw: (y: number) => { calls.push(`setPlayerYaw ${y.toFixed(6)}`); cameraController.playerYaw = y; return y; },
    sendChat: (t: string) => calls.push(`sendChat ${t}`),
  };
  const win = { __ac: ac, acDebug, location: { search: over.urlQuery ?? '?diag=1&degmul=1&renderAdapt=0' } };
  return { win, calls, emitters };
}
const runPins = (s: PerfScenario, w: ReturnType<typeof fakeWindow>): PinState =>
  runInNewContext(applyPinsJs(s), { window: w.win, location: w.win.location, URLSearchParams, Math }) as PinState;

describe('applyPinsTask', () => {
  it('applies every pin in the planned order against a fake page and reports all held', async () => {
    const s = seed();
    const w = fakeWindow();
    const page = { evaluate: async (js: string) => runInNewContext(js, { window: w.win, location: w.win.location, URLSearchParams, Math }), waitForTimeout: async () => {} };
    const rep = await applyPinsTask(page, s);
    expect(rep.held, JSON.stringify(rep.checks.filter((c) => !c.ok))).toBe(true);
    expect(rep.checks.map((c) => c.pin)).toEqual(['preset', 'degradeDistance', 'adaptiveDegradeBias', 'adaptiveDegrade', 'landscapeDrawDistance', 'degmul', 'renderAdapt', 'timeOfDay', 'dayGroup', 'skyEmitters', 'cameraDistance', 'heading', 'pitch']);
    const order = w.calls.map((c) => c.split(' ')[0]);
    expect(order.indexOf('setPreset')).toBeLessThan(order.indexOf('setDegradePrefs'));
    expect(order.indexOf('pinDayGroup')).toBeLessThan(order.indexOf('freezeTimeOfDay'));
    expect(order.indexOf('freezeTimeOfDay')).toBeLessThan(order.indexOf('resetZoom'));
    expect(order.indexOf('resetZoom')).toBeLessThan(order.indexOf('setPlayerYaw'));
    expect(w.calls).toContain('setPreset high {"persist":false}');
    expect(w.calls).toContain('setLandscapeDrawDistance 15');
    expect(w.calls).toContain('setDegradePrefs {"adaptiveDegrade":true,"adaptiveDegradeBias":1,"degradeDistance":100}');
    expect(w.calls).toContain('pinDayGroup 0');
    expect(w.calls).toContain('freezeTimeOfDay 0.5');
    expect(w.calls).toContain(`setPlayerYaw ${yawForCompass(112.5).toFixed(6)}`);
    expect(w.emitters.every((e) => !e.object3D.visible)).toBe(true);
    expect(w.win.__ac.cameraController.pitch).toBeCloseTo((-8 * Math.PI) / 180, 9);
  });
  it('a scenario with skyEmitters "shown" leaves the emitters visible', () => {
    const s = seed(); s.pins.skyEmitters = 'shown';
    const w = fakeWindow();
    runPins(s, w);
    expect(w.emitters.every((e) => e.object3D.visible)).toBe(true);
  });
  it('reports which pins do not hold: URL switches missing, day group refused', () => {
    const s = seed();
    const w = fakeWindow({ dayGroupOk: false, urlQuery: '?diag=1' });
    const rep = judgePins(s, runPins(s, w));
    expect(rep.held).toBe(false);
    expect(rep.checks.filter((c) => !c.ok).map((c) => c.pin).sort()).toEqual(['dayGroup', 'degmul', 'renderAdapt']);
  });
  it('a page with no sky emitter list cannot hold a hidden-emitters pin', () => {
    const s = seed();
    const w = fakeWindow({ sky: false });
    expect(() => runPins(s, w)).toThrow(/skyEmitters is missing/);
  });
  it('judgePins fails a camera that stopped short of the asked boom and a heading that drifted', () => {
    const s = seed();
    const st = runPins(s, fakeWindow());
    expect(judgePins(s, { ...st, boom: 3 }).checks.find((c) => c.pin === 'cameraDistance')!.ok).toBe(false);
    expect(judgePins(s, { ...st, yaw: (st.yaw ?? 0) + 0.1 }).checks.find((c) => c.pin === 'heading')!.ok).toBe(false);
  });
});

describe('gotoScenarioTask', () => {
  it('sends the teleport, waits for the landblock, then pins twice around the settle', async () => {
    const s = seed();
    const w = fakeWindow();
    let polls = 0;
    const waits: number[] = [];
    const page = {
      evaluate: async (js: string) => {
        if (js.includes('collisionState')) return ++polls < 3 ? 0xA9B40019 : 0xA8B5000B;
        return runInNewContext(js, { window: w.win, location: w.win.location, URLSearchParams, Math });
      },
      waitForTimeout: async (ms: number) => { waits.push(ms); },
    };
    const r = await gotoScenarioTask(page, s);
    expect(r.arrived).toBe(true);
    expect(r.report?.held).toBe(true);
    expect(w.calls[0]).toBe(`sendChat ${s.teleport}`);
    expect(w.calls.filter((c) => c.startsWith('setPreset'))).toHaveLength(2);
    expect(waits).toContain(s.measure.settleMs);
    expect(polls).toBe(3);
  });
  it('reports not arrived when the landblock is never reached', async () => {
    const s = seed();
    const page = { evaluate: async (js: string) => (js.includes('collisionState') ? 0 : undefined), waitForTimeout: async () => { await new Promise((r) => setTimeout(r, 5)); } };
    const r = await gotoScenarioTask(page, s, { arriveTimeoutMs: 30 });
    expect(r).toEqual({ arrived: false, report: null });
  });
});
