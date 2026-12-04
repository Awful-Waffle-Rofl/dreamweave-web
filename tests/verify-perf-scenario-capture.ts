/**
 * perf-lab PR2: `/perfview save <name>` (packages/renderer/src/dreamweave/perf/scenarioCapture.ts). No browser.
 *
 * Fixture shapes come from the real objects the main.ts handler reads, not invented ones:
 *  - `frame` is MovementSync.lastSentFrame's type ({ cellId, x, y, z }, MovementSync.ts `get lastSentFrame`);
 *  - the census objects are ObjsendObject rows (telemetry/ObjsendReporter.ts), the slice summarizeObjects reads off the
 *    ServerObjectManager table that main.ts passes (`getAllObjects().values()`);
 *  - the gate reads diagnosticsFor(true, search), the DreamWeave edition of diagnostics.ts' diagnosticsOn().
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnosticsFor } from '../packages/renderer/src/dreamweave/diagnostics.ts';
import { yawToCompassDegrees } from '../packages/renderer/src/scene/AcHeading.ts';
import type { ObjsendObject } from '../packages/renderer/src/telemetry/ObjsendReporter.ts';
import { buildScenario, censusByWcid, perfViewChatHandled, type PerfViewDeps } from '../packages/renderer/src/dreamweave/perf/scenarioCapture.ts';
import { parseScenario, serializeScenario, validateScenario } from '../tools/lib/perf-scenario.ts';
import { cmdCheck, cmdImport } from '../tools/perf-scenario.ts';

const obj = (guid: number, wcid: number, worldX: number, worldZ: number, extra: Partial<ObjsendObject> = {}): ObjsendObject => ({
  guid, weenieClassId: wcid, itemType: 0, setupId: 0x02000001, physicsState: 0, worldX, worldZ, objCellId: 0xa9b40019, mesh: null, ...extra,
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
  frame: FRAME, yaw: Math.PI, pitchRad: (-10 * Math.PI) / 180, cameraDistance: 6.4, preset: 'high',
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
    expect((buildScenario({ ...state({ host: 'web.acdreamweave.com' }), name: 'v', at: AT }) as any).source.capturedFrom).toBe('prod');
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
