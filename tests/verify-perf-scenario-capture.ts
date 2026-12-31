/**
 * perf-lab PR2: `/perfview save <name>` (packages/renderer/src/dreamweave/perf/scenarioCapture.ts). No browser.
 *
 * Fixture shapes come from the real objects the main.ts handler reads, not invented ones:
 *  - `frame` is MovementSync.lastSentFrame's type ({ cellId, x, y, z }, MovementSync.ts `get lastSentFrame`);
 *  - the census objects are ObjsendObject rows (telemetry/ObjsendReporter.ts), the slice summarizeObjects reads off the
 *    ServerObjectManager table that main.ts passes (`getAllObjects().values()`);
 *  - the gate reads diagnosticsFor(true, search), the DreamWeave edition of diagnostics.ts' diagnosticsOn().
 */
import { afterAll, describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnosticsFor } from '../packages/renderer/src/dreamweave/diagnostics.ts';
import { farLimitBoom } from '../packages/renderer/src/dreamweave/perf/cameraFarLimit.ts';
import { yawToCompassDegrees } from '../packages/renderer/src/scene/AcHeading.ts';
import type { ObjsendObject } from '../packages/renderer/src/telemetry/ObjsendReporter.ts';
import { buildScenario, capturedFromHost, censusByWcid, perfViewChatHandled, readCaptureState, type CaptureReadDeps, type PerfViewDeps } from '../packages/renderer/src/dreamweave/perf/scenarioCapture.ts';
import { applyStaffFlagsFromDesc, clearStaffFlags } from '../packages/renderer/src/dreamweave/staffFlags.ts';
import { PlayerState } from '../packages/renderer/src/player/PlayerState.ts';
import { PropertyBool } from '../packages/shared/src/weenie-types.ts';
import { CameraController } from '../packages/renderer/src/scene/CameraController.ts';
import { DEFAULT_VIEWER_ELEVATION, CAMERA_FAR_LIMIT } from '../packages/renderer/src/scene/RetailCamera.ts';
import { isPlacedObject } from '../packages/renderer/src/telemetry/ObjsendReporter.ts';
import { applyPinsJs, judgePins, type PinState, parseScenario, serializeScenario, validateScenario, yawForCompass } from '../tools/lib/perf-scenario.ts';
import { cameraZoomToJs } from '../tools/lib/camera-pins.ts';
import { runInNewContext } from 'node:vm';
import type { PlayerPosition } from '../packages/renderer/src/network/MovementSync.ts';
import type { DegradePrefs } from '@ac/world-geom/degrade.js';
import type { ServerObject } from '../packages/renderer/src/world/ServerObjectManager.ts';
import { cmdCheck, cmdImport } from '../tools/perf-scenario.ts';

const obj = (guid: number, wcid: number, worldX: number, worldZ: number, extra: Partial<ObjsendObject> = {}): ObjsendObject => ({
  guid, weenieClassId: wcid, itemType: 0, setupId: 0x02000001, physicsState: 0, worldX, worldZ, objCellId: 0xa9b40019, ...extra,
});

const VIEWER = { x: 100, z: 200, guid: 0x50000001 };
const OBJECTS: ObjsendObject[] = [
  obj(1, 1234, 110, 200), obj(2, 1234, 100, 230), obj(3, 77, 100, 140), // within 60 m (the last is exactly on the edge)
  obj(4, 77, 100, 261),                                                  // 61 m: out
  obj(5, 500, 101, 200, { wielderId: 9 }),                               // wielded: not placed
  obj(6, 501, 101, 200, { outOfWorld: true }),                           // out of the world
  obj(7, 502, 101, 200, { objCellId: 0 }),                               // no cell
  obj(VIEWER.guid, 1, 100, 200),                                         // the viewer's own object
];
const FRAME = { cellId: 0xa9b40019, x: 84.5, y: 7.25, z: 94 };

const state = (over: Record<string, unknown> = {}): Omit<Parameters<typeof buildScenario>[0], 'name' | 'at'> => ({
  frame: FRAME, yaw: Math.PI, pitchRad: (-10 * Math.PI) / 180, cameraDistance: 6.4, preset: 'high', activePreset: 'high', camera: { firstPerson: false, lookingDown: false, yawOffset: 0 },
  degrade: { degradeDistance: 100, adaptiveDegrade: true, adaptiveDegradeBias: 1 }, landscapeDrawDistance: 15,
  timeOfDay: 0.5, dayGroupIndex: 2, search: '?diag=1', host: 'web-stage.acdreamweave.com', buildId: 'abc1234',
  objects: OBJECTS, viewer: VIEWER, ...over,
});
const AT = new Date('2026-12-04T01:02:03.000Z');

function harness(opts: { diag?: string; staff?: boolean; position?: boolean } = {}) {
  const lines: string[] = [];
  const files: Array<{ name: string; text: string }> = [];
  const deps: PerfViewDeps = {
    isStaff: () => opts.staff === true,
    diagnosticsOn: () => diagnosticsFor(true, opts.diag ?? ''),
    read: () => (opts.position === false ? null : state()),
    now: () => AT,
    download: (name, text) => { files.push({ name, text }); },
    print: (l) => { lines.push(l); },
  };
  return { deps, lines, files };
}

describe('buildScenario', () => {
  it('produces a file the tool accepts, and its serializer reproduces the bytes', () => {
    const text = JSON.stringify(buildScenario({ ...state(), name: 'town-check', at: AT }), null, 2) + '\n';
    expect(validateScenario(JSON.parse(text))).toEqual([]);
    expect(serializeScenario(parseScenario(text))).toBe(text);
  });

  it('fills the view: teleport cell and position, heading, pitch, boom, tier rows, pins, census, source', () => {
    const s = buildScenario({ ...state(), name: 'v', at: AT }) as any;
    expect(s.teleport).toBe('@teleloc 0xA9B40019 [84.5 7.25 94] 1 0 0 0');
    expect(s.heading).toBe(0); // yaw PI faces north
    expect(s.pitch).toBe(-10);
    expect(s.cameraDistance).toBe(6.4);
    expect(s.preset).toBe('high');
    expect(s.tier).toEqual({ landscapeDrawDistance: 15, degradeDistance: 100, adaptiveDegrade: true, adaptiveDegradeBias: 1 });
    expect(s.pins).toEqual({ degmul: 1, renderAdapt: 0, timeOfDay: 0.5, dayGroup: 2, skyEmitters: 'hidden' });
    expect(s.population).toEqual({ mode: 'live', expect: { radiusM: 60, byWcid: { '77': 1, '1234': 2 }, tolerancePct: 10 } });
    expect(s.source).toEqual({ capturedFrom: 'stage', buildId: 'abc1234', at: '2026-12-04T01:02:03.000Z' });
  });

  it('takes degmul and renderAdapt from the page URL, and the source from the host', () => {
    const s = buildScenario({ ...state({ search: '?diag=1&degmul=-0.5&renderAdapt=1', host: 'localhost' }), name: 'v', at: AT }) as any;
    expect(s.pins.degmul).toBe(-0.5);
    expect(s.pins.renderAdapt).toBe(1);
    expect(s.source.capturedFrom).toBe('local');
    expect((buildScenario({ ...state({ host: 'play.acdreamweave.com' }), name: 'v', at: AT }) as any).source.capturedFrom).toBe('prod');
  });

  it('keeps the quaternion within the validator tolerance of the heading at every yaw, including the wrap and rounding edges', () => {
    const yaws: number[] = [];
    for (let i = 0; i <= 720; i++) yaws.push((i / 720) * 2 * Math.PI - Math.PI);
    yaws.push(Math.PI - 1e-9, Math.PI + 1e-9, -Math.PI, 0, 1e-7, Math.PI - 0.00001);
    for (const yaw of yaws) {
      const s = buildScenario({ ...state({ yaw }), name: 'v', at: AT });
      expect(validateScenario(s), `yaw ${yaw}`).toEqual([]);
      const d = Math.abs(((yawToCompassDegrees(yaw) - (s.heading as number) + 540) % 360) - 180);
      expect(d).toBeLessThan(0.01);
    }
  });

  it('survives out-of-range page values (unknown day group, huge pitch, a time of day of 1, a non-finite boom)', () => {
    const s = buildScenario({ ...state({ dayGroupIndex: -1, pitchRad: 5, timeOfDay: 1, cameraDistance: NaN, landscapeDrawDistance: 15.4 }), name: 'v', at: AT }) as any;
    expect(validateScenario(s)).toEqual([]);
    expect(s.pins.dayGroup).toBe(0);
    expect(s.pins.timeOfDay).toBeLessThan(1);
    expect(s.cameraDistance).toBe(0);
  });

  it('a captured file imports, then checks clean, through the tool', () => {
    const dir = mkdtempSync(join(tmpdir(), 'perfcap-'));
    const h = harness({ diag: '?diag=1' });
    expect(perfViewChatHandled('/perfview save town-check', h.deps)).toBe(true);
    const file = join(dir, h.files[0].name);
    writeFileSync(file, h.files[0].text);
    const dest = cmdImport(file, join(dir, 'scenarios'));
    expect(readFileSync(dest, 'utf8')).toBe(h.files[0].text);
    expect(cmdCheck(['town-check'], join(dir, 'scenarios'))).toEqual([]);
  });
});

describe('censusByWcid', () => {
  it('counts placed objects within the radius by wcid, and skips the viewer, wielded, out-of-world and cell-less rows', () => {
    expect(censusByWcid(OBJECTS, VIEWER)).toEqual({ '77': 1, '1234': 2 });
  });
});

describe('perfViewChatHandled', () => {
  it('?diag=1 page, not staff: handles the save and downloads dwscene-<name>.json', () => {
    const h = harness({ diag: '?diag=1' });
    expect(perfViewChatHandled('/perfview save town-check', h.deps)).toBe(true);
    expect(h.files.map((f) => f.name)).toEqual(['dwscene-town-check.json']);
    expect((JSON.parse(h.files[0].text) as { name: string }).name).toBe('town-check');
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toContain('dwscene-town-check.json');
  });

  it('staff without ?diag=1: handled too', () => {
    const h = harness({ staff: true });
    expect(perfViewChatHandled('/perfview save town-check', h.deps)).toBe(true);
    expect(h.files).toHaveLength(1);
  });

  it('neither: not handled, nothing downloaded or printed (falls through as before)', () => {
    const h = harness({});
    expect(perfViewChatHandled('/perfview save town-check', h.deps)).toBe(false);
    expect(perfViewChatHandled('/perfview', h.deps)).toBe(false);
    expect(perfViewChatHandled('/perfview save bad name!', h.deps)).toBe(false);
    expect(h.files).toEqual([]);
    expect(h.lines).toEqual([]);
  });

  it('a page with ?diag=0 is not diag', () => {
    expect(perfViewChatHandled('/perfview save x', harness({ diag: '?diag=0' }).deps)).toBe(false);
  });

  it('other chat lines are not handled', () => {
    const h = harness({ staff: true, diag: '?diag=1' });
    for (const m of ['hello', '/perfviewer save x', 'say /perfview save x', '/automation panel', '']) expect(perfViewChatHandled(m, h.deps)).toBe(false);
  });

  it('bad names are refused with a usage line and nothing is downloaded', () => {
    for (const name of ['Town', 'a_b', '-x', 'a.b', '../x', 'x/y', 'x;y']) {
      const h = harness({ staff: true });
      expect(perfViewChatHandled(`/perfview save ${name}`, h.deps), name).toBe(true);
      expect(h.files, name).toEqual([]);
      expect(h.lines[0], name).toContain('bad name');
    }
  });

  it('missing name, other subcommand or extra words print the usage', () => {
    for (const m of ['/perfview', '/perfview save', '/perfview load x', '/perfview save a b']) {
      const h = harness({ staff: true });
      expect(perfViewChatHandled(m, h.deps), m).toBe(true);
      expect(h.files, m).toEqual([]);
      expect(h.lines[0], m).toContain('Usage');
    }
  });

  it('no position yet: says so and downloads nothing', () => {
    const h = harness({ staff: true, position: false });
    expect(perfViewChatHandled('/perfview save x', h.deps)).toBe(true);
    expect(h.files).toEqual([]);
    expect(h.lines[0]).toContain('no position');
  });
});

const wrapPi = (a: number): number => { let r = a % (2 * Math.PI); if (r <= -Math.PI) r += 2 * Math.PI; else if (r > Math.PI) r -= 2 * Math.PI; return r; };

describe('replay agreement (the judgePins computations)', () => {
  const yaws: number[] = [];
  for (let i = 0; i <= 720; i++) yaws.push((i / 720) * 2 * Math.PI - Math.PI);
  it('the heading the pin sets reads back as the captured yaw: wrapPi(yawForCompass(heading) - yaw) < 1e-3', () => {
    for (const yaw of yaws) {
      const s = buildScenario({ ...state({ yaw }), name: 'v', at: AT }) as any;
      expect(Math.abs(wrapPi(yawForCompass(s.heading) - yaw)), `yaw ${yaw}`).toBeLessThan(1e-3);
    }
  });
  it('asymmetric golden: yaw 3PI/2 faces east (AcHeading.ts: forward = (-sin yaw, -cos yaw) in (east, north) = (1, 0); compass = yaw - PI = 90 degrees) with theta = PI - yaw = -PI/2', () => {
    const s = buildScenario({ ...state({ yaw: Math.PI + Math.PI / 2 }), name: 'v', at: AT }) as any;
    expect(s.heading).toBe(90);
    expect(s.teleport).toBe('@teleloc 0xA9B40019 [84.5 7.25 94] 0.7071 0 0 -0.7071');
    const w = buildScenario({ ...state({ yaw: 0 }), name: 'v', at: AT }) as any; // yaw 0 faces south
    expect(w.heading).toBe(180);
  });
  it('pitch round-trips within 0.1 degrees and the floored boom never exceeds the input', () => {
    for (let d = -80; d <= 80; d += 0.37) {
      const pitchRad = (d * Math.PI) / 180;
      const s = buildScenario({ ...state({ pitchRad }), name: 'v', at: AT }) as any;
      expect(Math.abs((s.pitch * Math.PI) / 180 - pitchRad) * (180 / Math.PI)).toBeLessThan(0.1);
    }
    for (const boom of [0, 0.5, 4.8333333, 6.4, 6.409999, 10.4349, 14.0000001]) {
      // pitch -45 degrees: every boom here is within the far limit there (21.09 m), so the floor is what is under test, not the far-limit cap
      const s = buildScenario({ ...state({ cameraDistance: boom, pitchRad: -Math.PI / 4 }), name: 'v', at: AT }) as any;
      expect(s.cameraDistance).toBeLessThanOrEqual(boom);
      expect(boom - s.cameraDistance).toBeLessThan(0.01 + 1e-9);
    }
  });
});

describe('camera modes and the shed note (no refusal: save, warn, record)', () => {
  it('first-person, overhead and an orbited camera are saved with a warning and recorded in notes', () => {
    for (const [cam, word] of [[{ firstPerson: true }, 'first-person'], [{ lookingDown: true }, 'overhead'], [{ yawOffset: 0.4 }, 'orbited']] as const) {
      const h = harness({ staff: true });
      h.deps.read = () => state({ camera: { yawOffset: 0, ...{ firstPerson: false, lookingDown: false }, ...cam } });
      expect(perfViewChatHandled('/perfview save v', h.deps)).toBe(true);
      expect(h.files).toHaveLength(1);
      const f = JSON.parse(h.files[0].text) as { notes: string };
      expect(f.notes).toContain(word);
      expect(f.notes).toContain('default third-person');
      expect(h.lines.some((l) => l.includes(word) && l.includes('default third-person'))).toBe(true);
      expect(validateScenario(JSON.parse(h.files[0].text))).toEqual([]);
    }
  });
  it('a normal view has no notes and no warning', () => {
    const h = harness({ staff: true });
    perfViewChatHandled('/perfview save v', h.deps);
    expect('notes' in JSON.parse(h.files[0].text)).toBe(false);
    expect(h.lines).toHaveLength(1);
  });
  it('records the CHOSEN preset and prints a note when the frame-time controller had shed', () => {
    const h = harness({ staff: true });
    h.deps.read = () => state({ preset: 'high', activePreset: 'low' });
    perfViewChatHandled('/perfview save v', h.deps);
    expect((JSON.parse(h.files[0].text) as { preset: string }).preset).toBe('high');
    expect(h.lines.some((l) => l.includes('shed') && l.includes('low') && l.includes('high'))).toBe(true);
  });
});

describe('capturedFromHost', () => {
  it('stage, prod hosts (deploy/web/env), localhost and private LAN addresses', () => {
    expect(capturedFromHost('web-stage.acdreamweave.com')).toBe('stage');
    expect(capturedFromHost('play.acdreamweave.com')).toBe('prod');
    for (const h of ['localhost', '127.0.0.1', '192.168.1.20', '10.0.0.5', '172.16.4.1', '172.31.255.1', '']) expect(capturedFromHost(h), h).toBe('local');
    expect(capturedFromHost('172.32.0.1')).toBe('prod');
  });
});

describe('isPlacedObject (shared with the objsend summary)', () => {
  it('is the rule the census applies', () => {
    expect(isPlacedObject(obj(2, 1, 0, 0), 1)).toBe(true);
    expect(isPlacedObject(obj(1, 1, 0, 0), 1)).toBe(false);
    expect(isPlacedObject(obj(2, 1, 0, 0, { wielderId: 3 }), 1)).toBe(false);
    expect(isPlacedObject(obj(2, 1, 0, 0, { outOfWorld: true }), 1)).toBe(false);
    expect(isPlacedObject(obj(2, 1, 0, 0, { objCellId: 0 }), 1)).toBe(false);
  });
});

/** A PlayerPosition (MovementSync.ts) as syncPositionNow builds it: Holtburg, on the ground. */
const PLAYER_POSITION: PlayerPosition = { worldX: 84.5, worldZ: 7.25, groundY: 94, playerYaw: Math.PI, landblock: 0xa9b4ffff, localX: 84.5, localY: 7.25, localZ: 94, inDungeon: false, onGround: true };
const DEGRADE_PREFS: DegradePrefs = { degradeDistance: 100, adaptiveDegradeBias: 1, adaptiveDegrade: true };
/** The ServerObjectManager table: every ServerObject field the interface requires, the census fields from OBJECTS. */
const toServerObject = (o: ObjsendObject): ServerObject => ({
  guid: o.guid, name: `obj${o.guid}`, weenieClassId: o.weenieClassId, setupId: o.setupId, iconId: 0, itemType: o.itemType, physicsState: o.physicsState,
  position: null, worldX: o.worldX, worldY: 0, worldZ: o.worldZ, radarColor: 0, radarBehavior: 0, usable: 0, targetType: 0, useRadius: 0, stackSize: 1,
  basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], motionTableId: 0, soundTableId: 0, objectDescFlags: 0,
  wielderId: o.wielderId ?? 0, wieldedLocation: 0, parentLocation: 0, collisionRadius: 0, blockRadius: 0, collisionHeight: 0,
  cellId: o.objCellId ?? 0, healthCurrent: 0, healthMax: 0, staminaCurrent: 0, staminaMax: 0, manaCurrent: 0, manaMax: 0, lastStateSequence: 0, lastVisualDescSeq: 0,
  objCellId: o.objCellId, outOfWorld: o.outOfWorld,
});
const SERVER_OBJECTS: Map<number, ServerObject> = new Map(OBJECTS.map((o) => [o.guid, toServerObject(o)]));

describe('readCaptureState', () => {
  function rig(over: Partial<CaptureReadDeps> = {}) {
    const camera = new CameraController();
    camera.playerYaw = Math.PI;
    const peeked: unknown[] = [];
    const deps: CaptureReadDeps = {
      gameStarted: () => true,
      movementSync: { peekFrame: (p) => { peeked.push(p); return { cellId: 0xa9b40019, x: 84.5, y: 7.25, z: p.groundY }; } },
      syncPositionNow: () => PLAYER_POSITION,
      camera,
      gfx: { get: () => ({ chosen: 'high', active: 'medium' }) },
      degradeLod: { prefs: DEGRADE_PREFS },
      landblockObjects: { loadRadius: 15 },
      skybox: { currentTimeOfDay: 0.5, dayGroupIndex: 2 },
      serverObjects: { getAllObjects: () => SERVER_OBJECTS },
      viewer: () => VIEWER, location: { search: '?diag=1', hostname: 'localhost' }, buildId: 'dev',
      ...over,
    };
    return { deps, camera, peeked };
  }
  it('reads the body\'s position now (peekFrame), the chosen and active presets, and the real camera', () => {
    const { deps, peeked } = rig();
    const r = readCaptureState(deps)!;
    expect(peeked).toHaveLength(1);
    expect(r.frame).toEqual({ cellId: 0xa9b40019, x: 84.5, y: 7.25, z: 94 });
    expect(r.preset).toBe('high');
    expect(r.activePreset).toBe('medium');
    expect(r.yaw).toBe(Math.PI);
    expect(r.camera).toEqual({ firstPerson: false, lookingDown: false, yawOffset: 0 });
    expect(validateScenario(buildScenario({ ...r, name: 'v', at: AT }))).toEqual([]);
  });
  it('null before the world has started, without movement sync, or without the object table', () => {
    expect(readCaptureState(rig({ gameStarted: () => false }).deps)).toBeNull();
    expect(readCaptureState(rig({ movementSync: null }).deps)).toBeNull();
    expect(readCaptureState(rig({ serverObjects: null }).deps)).toBeNull();
  });
  it('reports the real camera\'s first-person state', () => {
    const { deps, camera } = rig();
    camera.enterHead();
    expect(readCaptureState(deps)!.camera.firstPerson).toBe(true);
  });
});

describe('clearStaffFlags (a character switch on the same page)', () => {
  it('clears PlayerState.isPsr, set through the real server-bool path, and answers false for the IsAdmin/IsArch flag', () => {
    const ps = new PlayerState();
    expect(ps.applyServerBool(PropertyBool.IsPsr, true)).toBe(true);
    expect(ps.isPsr).toBe(true);
    expect(clearStaffFlags(ps)).toBe(false);
    expect(ps.isPsr).toBe(false);
  });
});

describe('the boom pin at a negative pitch (F2)', () => {
  const g = globalThis as { window?: unknown };
  const had = 'window' in g;
  const prev = g.window;
  afterAll(() => { if (had) g.window = prev; else delete g.window; });
  function rig(): CameraController {
    const c = new CameraController();
    for (let i = 0; i < 20; i++) c.frameRate.push(1 / 60);
    g.window = { __ac: { cameraController: c } };
    return c;
  }
  const run = (js: string): unknown => (0, eval)(js);

  it('retail\'s far rule: pitch 0 cannot hold a 14 m boom, pitch -45 degrees can (the real CameraController)', () => {
    const c = rig();
    const atZero = run(cameraZoomToJs(14)) as number;
    expect(atZero * Math.cos(DEFAULT_VIEWER_ELEVATION)).toBeLessThanOrEqual(CAMERA_FAR_LIMIT);
    expect(atZero).toBeLessThan(14);
    const pitch = (-45 * Math.PI) / 180;
    const boom = run(cameraZoomToJs(14, pitch)) as number;
    expect(boom).toBeGreaterThanOrEqual(14);
    expect(boom * Math.cos(DEFAULT_VIEWER_ELEVATION - pitch)).toBeLessThanOrEqual(CAMERA_FAR_LIMIT);
    expect(c.pitch).toBeCloseTo(pitch, 9);
  });

  it('applyPinsJs on a pitch -45, boom 14 scenario ends holding both', () => {
    const c = rig();
    const s = { ...parseScenario(readFileSync(join(__dirname, '..', 'perf-lab', 'scenarios', 'holtburg-town-view.json'), 'utf8')), cameraDistance: 14, pitch: -45 };
    const dbg = { pinDayGroup: () => ({}), freezeTimeOfDay: () => ({}), setPlayerYaw: () => 0 };
    const w = { __ac: { cameraController: c, gfx: { setPreset: () => {} }, physicsScriptPlayer: { skyEmitters: [] } }, acDebug: dbg, location: { search: '' } };
    try { runInNewContext(applyPinsJs(s), { window: w, console }); } catch { /* the page fakes are partial: only the camera step matters here */ }
    expect(Math.abs(c.cameraDistance - 14)).toBeLessThan(1e-6); // the exact zoom lands ON the boom
    expect(c.pitch).toBeCloseTo((-45 * Math.PI) / 180, 9);
  });
});

describe('applyStaffFlagsFromDesc (each login is authoritative)', () => {
  const desc = (entries: Array<[number, boolean]>) => ({ propertiesBool: new Map<number, boolean>(entries) });
  it('a staff login sets both flags, and the next (non-staff) login on the same page clears them though the server sent no IsPsr key', () => {
    const ps = new PlayerState();
    expect(applyStaffFlagsFromDesc(ps, desc([[PropertyBool.IsPsr, true], [PropertyBool.IsAdmin, true]]))).toBe(true);
    expect(ps.isPsr).toBe(true);
    expect(applyStaffFlagsFromDesc(ps, desc([[PropertyBool.IsAdvocate, true]]))).toBe(false);
    expect(ps.isPsr).toBe(false);
  });
  it('IsArch alone is the lead flag; an explicit false IsPsr is false', () => {
    const ps = new PlayerState();
    ps.isPsr = true;
    expect(applyStaffFlagsFromDesc(ps, desc([[PropertyBool.IsArch, true], [PropertyBool.IsPsr, false]]))).toBe(true);
    expect(ps.isPsr).toBe(false);
  });
});

describe('a boom retail could not reach at the captured pitch (F2 residual)', () => {
  it('14.61 m at pitch 0 warns, in the scenario notes and in chat, naming where replay stops (the rule: CAMERA_FAR_LIMIT / cos(DEFAULT_VIEWER_ELEVATION - pitch))', () => {
    const stop = (CAMERA_FAR_LIMIT / Math.cos(DEFAULT_VIEWER_ELEVATION)).toFixed(2);
    const h = harness({ staff: true });
    h.deps.read = () => state({ cameraDistance: 14.61, pitchRad: 0 });
    perfViewChatHandled('/perfview save v', h.deps);
    const notes = (JSON.parse(h.files[0].text) as { notes: string }).notes;
    expect(notes).toContain('will not replay at this pitch');
    expect(notes).toContain(`stops at or below ~${stop} m`);
    expect(h.lines.some((l) => l.includes('will not replay at this pitch') && l.includes(`${stop} m`))).toBe(true);
    expect(validateScenario(JSON.parse(h.files[0].text))).toEqual([]);
    // the file records the reachable boom, not the captured one: validateScenario refuses a boom past the far limit, and the pin could never hold it
    expect((JSON.parse(h.files[0].text) as { cameraDistance: number }).cameraDistance).toBe(Math.floor(farLimitBoom(0) * 100) / 100);
    expect(notes).toContain('the file records that reachable boom instead');
  });
  it('a captured boom past the limit is capped at the reachable one in buildScenario, and a reachable one is kept as captured', () => {
    expect(buildScenario({ ...state({ cameraDistance: 14.61, pitchRad: 0 }), name: 'v', at: AT }).cameraDistance).toBe(10.44);
    expect(buildScenario({ ...state({ cameraDistance: 9.876, pitchRad: 0 }), name: 'v', at: AT }).cameraDistance).toBe(9.87);
    expect(buildScenario({ ...state({ cameraDistance: 14, pitchRad: (-45 * Math.PI) / 180 }), name: 'v', at: AT }).cameraDistance).toBe(14);
  });
  it('sweeping raw pitches (rounding to 0.01 degree moves the far limit) a capped capture always validates, for a far boom and for a boom just inside the limit', () => {
    let capped = 0;
    for (let d = -95; d <= 95; d += 0.0137) {
      const pitchRad = (d * Math.PI) / 180;
      for (const boom of [1000, farLimitBoom(pitchRad) + 0.004, farLimitBoom(pitchRad) - 0.004]) {
        const s = buildScenario({ ...state({ cameraDistance: boom, pitchRad }), name: 'v', at: AT });
        expect(validateScenario(s), `pitch ${d} boom ${boom}`).toEqual([]);
        if ((s.cameraDistance as number) < boom) capped++;
      }
    }
    expect(capped).toBeGreaterThan(1000); // the sweep exercises the cap, not just reachable booms
  });
  it('a reachable boom (14 m at -45 degrees; the default view) has no warning', () => {
    for (const [boom, pitchDeg] of [[14, -45], [6.4, 0], [farLimitBoom(0) - 0.01, 0]]) {
      const s = buildScenario({ ...state({ cameraDistance: boom, pitchRad: (pitchDeg * Math.PI) / 180 }), name: 'v', at: AT });
      expect('notes' in s, `${boom} @ ${pitchDeg}`).toBe(false);
    }
  });
  it('judgePins reports reason far-limit on a failed boom past the limit at the pinned pitch, and none otherwise', () => {
    const base = parseScenario(readFileSync(join(__dirname, '..', 'perf-lab', 'scenarios', 'holtburg-town-view.json'), 'utf8'));
    // A page that read nothing but the camera: every other field is null (the page's own "could not read" value), so only the camera checks are in play.
    const st = (boom: number): PinState => ({
      preset: null, chosenEffects: null, degrade: null, ldd: null, tex: null, detail: null, highResMounted: null, degMulPinned: null, urlRenderAdapt: null, urlDegmul: null,
      tod: null, group: null, sky: null, boom, yaw: null, pitch: 0, viewPitch: null, position: null, errors: [],
    });
    const cam = (s: typeof base, boom: number) => judgePins(s, st(boom)).checks.find((c) => c.pin === 'cameraDistance')!;
    const far = { ...base, cameraDistance: 14.61, pitch: 0 };
    expect(cam(far, 10.04)).toMatchObject({ ok: false, reason: 'far-limit' });
    const near = { ...base, cameraDistance: 8, pitch: 0 };
    expect(cam(near, 6)).toMatchObject({ ok: false });
    expect('reason' in cam(near, 6)).toBe(false);
    expect('reason' in cam(far, 14.61)).toBe(false); // held (landed on the boom): no reason
    expect(cam(far, 14.7).ok).toBe(false); // an overshoot fails too since the exact zoom lands on it
    expect('reason' in judgePins(far, { ...st(0), boom: null }).checks.find((c) => c.pin === 'cameraDistance')!).toBe(false); // unreadable boom: no reason
    expect(farLimitBoom(2)).toBe(farLimitBoom(Math.PI / 2 - 0.1)); // the pitch is clamped to the camera's limits, as the pin does
  });
});

describe('far-terrain detail in a captured scenario', () => {
  const tierOf = (over: Record<string, unknown>) => (buildScenario({ ...state(over), name: 'v', at: AT }) as { tier: Record<string, unknown> }).tier;
  const pinState = (farTerrainDetail?: number | null): PinState => ({
    preset: null, chosenEffects: null, degrade: null, ldd: null, tex: null, detail: null, highResMounted: null, degMulPinned: null, urlRenderAdapt: null, urlDegmul: null,
    tod: null, group: null, sky: null, boom: null, yaw: null, pitch: null, viewPitch: null, position: null, errors: [],
    ...(farTerrainDetail === undefined ? {} : { farTerrainDetail }),
  });
  const scenarioWith = (farTerrainDetail: number | undefined) => parseScenario(JSON.stringify(buildScenario({ ...state(farTerrainDetail === undefined ? {} : { farTerrainDetail }), name: 'v', at: AT })));

  it('records the row in the tier section only when the page reported it, and the file validates and round-trips', () => {
    expect('farTerrainDetail' in tierOf({})).toBe(false);
    expect(tierOf({ farTerrainDetail: 2 }).farTerrainDetail).toBe(2);
    expect(tierOf({ farTerrainDetail: 9 }).farTerrainDetail).toBe(2); // clamped to the three schemes
    const text = JSON.stringify(buildScenario({ ...state({ farTerrainDetail: 1 }), name: 'v', at: AT }), null, 2) + '\n';
    expect(validateScenario(JSON.parse(text))).toEqual([]);
    expect(serializeScenario(parseScenario(text))).toBe(text);
    const bad = JSON.parse(text); bad.tier.farTerrainDetail = 3;
    expect(validateScenario(bad).join('\n')).toMatch(/tier\.farTerrainDetail/);
  });
  it('readCaptureState reads the stored row as a scheme index (garbage reads as Retail); an older page without the dep omits it', () => {
    const base = (): CaptureReadDeps => ({
      gameStarted: () => true,
      movementSync: { peekFrame: (p) => ({ cellId: 0xa9b40019, x: 84.5, y: 7.25, z: p.groundY }) },
      syncPositionNow: () => PLAYER_POSITION,
      camera: new CameraController(),
      gfx: { get: () => ({ chosen: 'high', active: 'high' }) },
      degradeLod: { prefs: DEGRADE_PREFS },
      landblockObjects: { loadRadius: 15 },
      skybox: { currentTimeOfDay: 0.5, dayGroupIndex: 2 },
      serverObjects: { getAllObjects: () => SERVER_OBJECTS },
      viewer: () => VIEWER, location: { search: '?diag=1', hostname: 'localhost' }, buildId: 'dev',
    });
    expect(readCaptureState({ ...base(), farTerrainDetail: () => 2 })!.farTerrainDetail).toBe(2);
    expect(readCaptureState({ ...base(), farTerrainDetail: () => 1 })!.farTerrainDetail).toBe(1);
    expect(readCaptureState({ ...base(), farTerrainDetail: () => 'high' })!.farTerrainDetail).toBe(0);
    expect(readCaptureState({ ...base(), farTerrainDetail: () => undefined })!.farTerrainDetail).toBe(0);
    expect('farTerrainDetail' in readCaptureState(base())!).toBe(false);
  });
  it('replay: the pinned rows carry the captured scheme, and judgePins checks it only for a scenario that sets it', () => {
    const s = scenarioWith(2);
    expect(applyPinsJs(s)).toContain('"farTerrainDetail":2');
    const pin = (st: PinState, sc = s) => judgePins(sc, st).checks.find((c) => c.pin === 'farTerrainDetail');
    expect(pin(pinState(2))).toMatchObject({ ok: true, want: 2, got: 2 });
    expect(pin(pinState(0))).toMatchObject({ ok: false });
    expect(pin(pinState(null))).toMatchObject({ ok: false, got: null });
    expect(pin(pinState(), s)).toMatchObject({ ok: false }); // a page that does not expose the row cannot hold the pin
    const none = scenarioWith(undefined);
    expect(pin(pinState(2), none)).toBeUndefined();
    expect(applyPinsJs(none)).toContain('"farTerrainDetail":2'); // the preset's own row (high = 2) still applies
  });
});

describe('the Distant Trees box in a captured scenario', () => {
  const file = (farScenery?: boolean) => JSON.stringify(buildScenario({ ...state(farScenery === undefined ? {} : { farScenery }), name: 'v', at: AT }), null, 2) + '\n';
  const pinState = (farScenery?: boolean | null): PinState => ({
    preset: null, chosenEffects: null, degrade: null, ldd: null, tex: null, detail: null, highResMounted: null, degMulPinned: null, urlRenderAdapt: null, urlDegmul: null,
    tod: null, group: null, sky: null, boom: null, yaw: null, pitch: null, viewPitch: null, position: null, errors: [],
    ...(farScenery === undefined ? {} : { farScenery }),
  });
  it('is recorded only when the page reported it; the file validates and round-trips; a value that is not a boolean is refused', () => {
    expect('farScenery' in (JSON.parse(file()) as { tier: object }).tier).toBe(false);
    const text = file(false);
    expect((JSON.parse(text) as { tier: { farScenery: unknown } }).tier.farScenery).toBe(false);
    expect(validateScenario(JSON.parse(text))).toEqual([]);
    expect(serializeScenario(parseScenario(text))).toBe(text);
    const bad = JSON.parse(text); bad.tier.farScenery = 1;
    expect(validateScenario(bad).join('\n')).toMatch(/tier\.farScenery/);
  });
  it('replay: the captured value is pinned over the preset\'s; a page from before the box is judged only for a scenario that sets it', () => {
    const off = parseScenario(file(false)), on = parseScenario(file(true)), none = parseScenario(file());
    expect(applyPinsJs(off)).toContain('"farScenery":false');
    expect(applyPinsJs(none)).toContain('"farScenery":true'); // High's own row
    const pin = (sc: typeof off, v?: boolean | null) => judgePins(sc, pinState(v)).checks.find((c) => c.pin === 'farScenery');
    expect([pin(off, false)!.ok, pin(off, true)!.ok, pin(off, null)!.ok, pin(off)!.ok]).toEqual([true, false, true, true]); // an older page draws none, which is what this scenario asks for
    expect([pin(on, true)!.ok, pin(on, null)!.ok, pin(on)!.ok]).toEqual([true, false, false]);
    expect([pin(none, true)!.ok, pin(none, false)!.ok]).toEqual([true, false]);
    expect([pin(none, null), pin(none)]).toEqual([undefined, undefined]);
  });
});
