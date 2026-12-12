/**
 * perf-lab crowd spawning (tools/lib/crowd-spawn.ts, population.spawn in tools/lib/perf-scenario.ts, perf-lab/scenarios/crowd-npcs.json). No browser, no server:
 * a fake ACE + client (FakeServer) answers the page strings the tools send. Its placement rule is ACE's, written out independently of the tool under test:
 * `@createliveops` puts a Creature 5 m in front of the player by Position.InFrontOf (heading = atan2(2 qw qz, 1 - 2 qz^2), dx = -sin(heading) d,
 * dy = cos(heading) d; ACE.Entity/Position.cs:117), so a spot is only filled when the tool stood in the right place facing the right way.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  SCENARIO_DIR, gotoScenarioTask, loadScenario, parseTeleport, readPinsJs, serializeScenario, telelocFor, validateScenario, type PerfPage, type PerfScenario, type SpawnEntry,
} from '../tools/lib/perf-scenario.ts';
import { readPopulationJs } from '../tools/lib/population.ts';
import {
  CLEANUP_MARGIN_M, CrowdPlanError, CrowdSpawnError, CrowdTargetError, DEFAULT_LIFESPAN_S, KEEP_LIFESPAN_S, MIN_SPOT_SEPARATION_M, SPAWN_FRONT_M, assertLocalCrowdPage, assertLocalCrowdTarget, bridgeTargetJs, cleanupCrowdIfAny,
  cleanupCrowdTask, crowdBridgeError, crowdLifespanS, crowdPlanProblems, crowdRadiusM, crowdWcids, deleteGuidsTask, expectWithoutSpawn, ledgerDirOf, ledgerPath, planShortfall, planSpawns, readLedger,
  scenarioOrigin, selectCrowdGuids, spawnCommand, spawnCrowdTask, standPoint, sweepCrowdTask, unit, worldToCell, writeLedger,
} from '../tools/lib/crowd-spawn.ts';

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const crowd = (): PerfScenario => loadScenario('crowd-npcs');
/** A small scenario on the crowd spot: 5 objects of two wcids, two of them explicit offsets. */
function small(): PerfScenario {
  const s = clone(crowd());
  s.population.spawn = [
    { wcid: 31959, count: 3, ring: { radiusM: 14, jitterM: 3, arcDeg: 100 } },
    { wcid: 31960, offsets: [{ eastM: -10, northM: -4 }, { eastM: -25, northM: 3 }] },
  ];
  s.population.expect = { radiusM: 60, byWcid: { '31959': 3, '31960': 2 }, tolerancePct: 10 };
  return s;
}

// ---------------------------------------------------------------------------------------------------------------------
// The fake server

interface FakeObj { guid: number; wcid: number; x: number; z: number }
interface FakeOpts {
  /** Ignore `@createliveops` (the account is not Developer, or the wcid is refused): nothing is created. */
  ignoreCreate?: boolean;
  /** Never move the player on a `@teleloc`. */
  noTeleport?: boolean;
  /** The terrain is not loaded. */
  noTerrain?: boolean;
  /** Static world objects (guid below 0x80000000). */
  statics?: FakeObj[];
  /** Created objects vanish from the client list again (a landblock that drops them). */
  dropCreated?: boolean;
  /** Objects the server already has but the client has not streamed in yet: each batch appears on the population read after its `afterReads` reads (batches model a staged stream-in). */
  lateExisting?: { objects: FakeObj[]; afterReads: number }[];
  /** `identifyObject` lands on THIS guid whatever was asked (the server's appraisal target is not the one the tool selected). */
  identifyLands?: number;
  /** The build exposes no examined guid at all. */
  noExamineApi?: boolean;
  /** The bridge URL the page's session connection holds (window.__aceConnection.bridgeUrl); default the local one. `null` = the page has no connection object. */
  bridge?: string | null;
  /** The page's own URL (the fallback when there is no connection object). */
  href?: string | null;
}

class FakeServer {
  clock = 0;
  commands: string[] = [];
  objects: FakeObj[] = [];
  playerCell = 0; playerX = 0; playerY = 0;
  private pendingTeleport: string | null = null;
  private pendingCreate: { guid: number; wcid: number; wx: number; wz: number }[] = [];
  private nextGuid = 0x80000100;
  private appraised: number | null = null;
  private examined: number | null = null;
  popReads = 0;
  /** Every page string the tool sent, in order, shortened to a kind (for ordering tests). */
  trace: string[] = [];
  deletes: number[] = [];
  constructor(public opts: FakeOpts = {}, start?: string) {
    this.objects.push(...(opts.statics ?? []));
    if (start) this.apply(start);
  }
  get playerWorld(): { wx: number; wz: number } { return { wx: (this.playerCell >>> 24) * 192 + this.playerX, wz: ((this.playerCell >>> 16) & 0xff) * 192 + this.playerY }; }
  private heading = { qw: 1, qz: 0 };
  private apply(cmd: string): void {
    const t = parseTeleport(cmd);
    this.playerCell = t.cell; this.playerX = t.x; this.playerY = t.y; this.heading = { qw: t.q.w, qz: t.q.z };
  }
  /** ACE's Position.InFrontOf(distance): the heading from the quaternion, then dx = -sin, dy = cos. */
  private inFront(d: number): { wx: number; wz: number } {
    const { qw, qz } = this.heading;
    const h = Math.atan2(2 * qw * qz, 1 - 2 * qz * qz);
    const p = this.playerWorld;
    return { wx: p.wx - Math.sin(h) * d, wz: p.wz + Math.cos(h) * d };
  }
  /** Time passes: queued teleports and creations land. */
  private tick(ms: number): void {
    this.clock += ms;
    if (this.pendingTeleport && !this.opts.noTeleport) this.apply(this.pendingTeleport);
    this.pendingTeleport = null;
    for (const c of this.pendingCreate) this.objects.push({ guid: c.guid, wcid: c.wcid, x: c.wx, z: c.wz });
    this.pendingCreate = [];
    if (this.opts.dropCreated) this.objects = this.objects.filter((o) => o.guid < 0x80000000);
  }
  readonly page: PerfPage = {
    evaluate: async (js: string): Promise<unknown> => this.evaluate(js),
    waitForTimeout: async (ms: number): Promise<void> => { this.tick(ms); },
  };
  private evaluate(js: string): unknown {
    this.trace.push(js === readPopulationJs() ? 'pop' : js === readPinsJs() ? 'pins' : js === bridgeTargetJs() ? 'bridge' : js.startsWith('window.acDebug.sendChat(') ? (JSON.parse(/^window\.acDebug\.sendChat\((.*)\)$/s.exec(js)![1]) as string).split(' ')[0] : js.includes('identifyObject') ? 'identify' : js.includes("admin('@delete')") ? 'delete' : 'other');
    if (js === bridgeTargetJs()) return { bridge: this.opts.bridge === undefined ? 'ws://localhost:9090/?bid=abc' : this.opts.bridge, href: this.opts.href ?? null };
    if (js === readPinsJs()) return { position: this.playerCell ? { cellId: this.playerCell, x: this.playerX, y: this.playerY } : null };
    if (js === readPopulationJs()) {
      this.popReads++;
      for (const late of this.opts.lateExisting ?? []) if (this.popReads === late.afterReads + 1) this.objects.push(...late.objects);
      return { center: this.playerCell ? { x: this.playerWorld.wx, z: this.playerWorld.wz } : null, objects: this.objects.map((o) => ({ ...o })) };
    }
    if (js.includes('terrainCollision')) {
      if (this.opts.noTerrain) return null;
      const m = /getHeightAt\((-?[\d.]+), (-?[\d.]+)\)/.exec(js)!;
      return 90 + Number(m[1]) * 0 + Number(m[2]) * 0; // flat ground: the height is not what is under test
    }
    const chat = /^window\.acDebug\.sendChat\((.*)\)$/s.exec(js);
    if (chat) {
      const cmd = JSON.parse(chat[1]) as string;
      this.commands.push(cmd);
      if (cmd.startsWith('@teleloc ')) this.pendingTeleport = cmd;
      else if (cmd.startsWith('@createliveops ') && !this.opts.ignoreCreate) {
        const [, wcid, amount] = cmd.split(' ');
        expect(Number(amount)).toBe(1);
        const at = this.inFront(SPAWN_FRONT_M);
        this.pendingCreate.push({ guid: this.nextGuid++, wcid: Number(wcid), wx: at.wx, wz: at.wz });
      }
      return undefined;
    }
    const present = /getObject\((\d+)\)/.exec(js);
    if (present) return this.objects.some((o) => o.guid === Number(present[1]));
    const ident = /identifyObject\((\d+)\)/.exec(js);
    if (ident) { this.appraised = this.opts.identifyLands ?? Number(ident[1]); this.examined = this.appraised; return undefined; }
    if (js.includes('examinedGuid')) return this.opts.noExamineApi ? 'n/a' : this.examined;
    if (js.includes("admin('@delete')")) {
      if (this.appraised !== null) { this.deletes.push(this.appraised); this.objects = this.objects.filter((o) => o.guid !== this.appraised); }
      return undefined;
    }
    if (js.includes('hudState.target = null')) { this.appraised = null; return undefined; }
    throw new Error(`FakeServer: unhandled page string ${js.slice(0, 120)}`);
  }
}
let ledgerDir = '';
const tmpDirs: string[] = [];
beforeEach(() => { ledgerDir = mkdtempSync(join(tmpdir(), 'crowd-ledger-')); tmpDirs.push(ledgerDir); });
afterAll(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });
const opts = (srv: FakeServer, extra: Record<string, unknown> = {}) => ({ now: () => srv.clock, pollMs: 100, settleMs: 100, ledgerDir, log: () => undefined, env: {}, ...extra });
const at = (s: PerfScenario) => new FakeServer({}, s.teleport);
const dyn = (srv: FakeServer) => srv.objects.filter((o) => o.guid >= 0x80000000);

// ---------------------------------------------------------------------------------------------------------------------

describe('population.spawn schema', () => {
  const base = (): Record<string, any> => clone(crowd()) as unknown as Record<string, any>;
  const bad = (mut: (s: Record<string, any>) => void): string[] => { const s = base(); mut(s); return validateScenario(s); };
  it('the shipped crowd scenario is valid and in canonical form (parse -> serialize is the file, byte for byte)', () => {
    expect(validateScenario(base())).toEqual([]);
    expect(serializeScenario(crowd())).toBe(readFileSync(join(SCENARIO_DIR, 'crowd-npcs.json'), 'utf8'));
  });
  it('serialization keeps mode, spawn, expect in that order and drops nothing', () => {
    const s = small();
    const text = serializeScenario(s);
    expect(Object.keys(JSON.parse(text).population)).toEqual(['mode', 'spawn', 'expect']);
    expect(JSON.parse(text).population.spawn).toEqual(s.population.spawn);
    // a scenario with no spawn still serializes without the key (every pre-existing seed is unchanged)
    const t = clone(s); delete t.population.spawn;
    expect(Object.keys(JSON.parse(serializeScenario(t)).population)).toEqual(['mode', 'expect']);
  });
  it('refuses a malformed spawn, naming the field', () => {
    expect(bad((s) => { s.population.spawn = []; })[0]).toMatch(/^population\.spawn: must be a non-empty list/);
    expect(bad((s) => { s.population.spawn = [{ wcid: 5, count: 2, ring: { radiusM: 12 }, offsets: [{ eastM: 5, northM: 5 }] }]; })[0]).toMatch(/needs exactly one of "ring"/);
    expect(bad((s) => { s.population.spawn = [{ wcid: 5 }]; })[0]).toMatch(/needs exactly one of "ring"/);
    expect(bad((s) => { s.population.spawn = [{ wcid: 5, ring: { radiusM: 12 } }]; })[0]).toMatch(/^population\.spawn\[0\]\.count: must be a number/);
    expect(bad((s) => { s.population.spawn = [{ wcid: 5, count: 2, ring: { radiusM: 12, bogus: 1 } }]; })[0]).toMatch(/^population\.spawn\[0\]\.ring\.bogus: unknown field/);
    expect(bad((s) => { s.population.spawn = [{ wcid: 5, count: 2, ring: { radiusM: 2 } }]; })[0]).toMatch(/ring\.radiusM: must be in 6\.\.120/);
    expect(bad((s) => { s.population.spawn = [{ wcid: 5, count: 2, ring: { radiusM: 12, jitterM: 9 } }]; })[0]).toMatch(/jitterM: is too large/);
    expect(bad((s) => { s.population.spawn = [{ wcid: 5, count: 2, ring: { radiusM: 118, jitterM: 8 } }]; })[0]).toMatch(/radius plus jitter/);
    expect(bad((s) => { s.population.spawn = [{ wcid: 5, offsets: [{ eastM: 1, northM: 1 }] }]; })[0]).toMatch(/within 3 m of the player/);
    expect(bad((s) => { s.population.spawn = [{ wcid: 5, offsets: [{ eastM: 100, northM: 100 }] }]; }).some((l) => /further than 120 m/.test(l))).toBe(true);
    expect(bad((s) => { s.population.spawn = [{ wcid: 5, count: 100, ring: { radiusM: 40 } }, { wcid: 6, count: 30, ring: { radiusM: 40 } }]; })[0]).toMatch(/spawns 130 objects; at most 120/);
    expect(bad((s) => { s.population.spawn[0].extra = 1; })[0]).toMatch(/spawn\[0\]\.extra: unknown field/);
    expect(bad((s) => { s.population.mode = 'hidden'; })[0]).toMatch(/needs population\.mode "live"/);
  });
});

describe('planSpawns (placement math)', () => {
  it('is deterministic and independent of any random stream', () => {
    const a = planSpawns(crowd()), b = planSpawns(crowd());
    expect(a).toEqual(b);
    expect(a).toHaveLength(42);
    const orig = Math.random; Math.random = () => { throw new Error('planSpawns drew a random number'); };
    try { expect(planSpawns(crowd())).toEqual(a); } finally { Math.random = orig; }
    for (let i = 0; i < 50; i++) expect(unit(3, i, 1)).toBeGreaterThanOrEqual(0);
  });
  it('crowd-npcs: 21 within 20 m of the player and 21 between 20 and 60 m, 14 of each wcid, never 2 m or less apart', () => {
    const s = crowd();
    const spots = planSpawns(s);
    const r = (p: { eastM: number; northM: number }) => Math.hypot(p.eastM, p.northM);
    expect(spots.filter((p) => r(p) <= 20)).toHaveLength(21);
    expect(spots.filter((p) => r(p) > 20 && r(p) <= 60)).toHaveLength(21);
    expect(spots.filter((p) => r(p) > 60)).toHaveLength(0);
    for (const w of [31839, 31959, 31960]) expect(spots.filter((p) => p.wcid === w)).toHaveLength(14);
    for (let i = 0; i < spots.length; i++) for (let j = i + 1; j < spots.length; j++) {
      expect(Math.hypot(spots[i].wx - spots[j].wx, spots[i].wz - spots[j].wz), `${i} vs ${j}`).toBeGreaterThanOrEqual(MIN_SPOT_SEPARATION_M);
    }
    // the expectation counts exactly what is spawned (the area holds nothing else)
    for (const [w, n] of Object.entries(s.population.expect!.byWcid)) expect(spots.filter((p) => String(p.wcid) === w).length).toBe(n);
  });
  it('a ring covers its arc about the scenario heading and its radius band (compass: east = sin, north = cos)', () => {
    const s = crowd();
    for (const p of planSpawns(s)) {
      const e = s.population.spawn![p.entry];
      const bearing = ((Math.atan2(p.eastM, p.northM) * 180) / Math.PI + 360) % 360;
      const off = Math.abs(((bearing - s.heading + 540) % 360) - 180);
      expect(off, `entry ${p.entry}.${p.index}`).toBeLessThanOrEqual(e.ring!.arcDeg! / 2 + 8);
      const rr = Math.hypot(p.eastM, p.northM);
      expect(rr).toBeGreaterThanOrEqual(e.ring!.radiusM - e.ring!.jitterM! * 1.2);
      expect(rr).toBeLessThanOrEqual(e.ring!.radiusM + e.ring!.jitterM! * 1.2);
    }
  });
  it('a full ring with no jitter is exactly even and explicit offsets are taken as written', () => {
    const s = clone(crowd());
    s.heading = 0; s.teleport = '@teleloc 0xA9B30012 [48 30 94] 1 0 0 0';
    s.population.spawn = [{ wcid: 7, count: 4, ring: { radiusM: 10 } }, { wcid: 8, offsets: [{ eastM: -6, northM: 8 }] }];
    const spots = planSpawns(s);
    // entry 0 has phase 0: slots at 0, 90, 180, 270 degrees from north
    expect(spots.slice(0, 4).map((p) => [Math.round(p.eastM * 1000) / 1000 + 0, Math.round(p.northM * 1000) / 1000 + 0])).toEqual([[0, 10], [10, 0], [0, -10], [-10, 0]]);
    expect(spots[4]).toMatchObject({ wcid: 8, eastM: -6, northM: 8 });
    const o = scenarioOrigin(s);
    expect(spots[4].wx).toBeCloseTo(o.wx - 6, 9);
    expect(spots[4].wz).toBeCloseTo(o.wz + 8, 9);
  });
  it('pins the first spots of the shipped crowd (a different hash, phase or arc would move every spot)', () => {
    const p = planSpawns(crowd());
    const r3 = (v: number): number => Math.round(v * 1000) / 1000;
    expect([p[0], p[1], p[7], p[21]].map((x) => [x.wcid, r3(x.eastM), r3(x.northM)])).toEqual(GOLDEN_FIRST_SPOTS);
  });
  it('the cell of a world point is the one the client\'s own landblock * 192 + local arithmetic names (the inverse), including across a landblock edge', () => {
    const o = scenarioOrigin(crowd());
    expect(worldToCell(o.wx, o.wz)).toMatchObject({ cell: 0xA9B30012, bx: 0xA9, by: 0xB3, x: 48, y: 30 });
    const west = worldToCell(o.wx - 60, o.wz); // 48 - 60 = -12 -> the landblock to the west, x 180
    expect(west).toMatchObject({ bx: 0xA8, by: 0xB3, x: 180, y: 30 });
    expect(west.cell).toBe(0xA8B3_0000 + 8 * 7 + 1 + 1); // x 180 -> index 7 -> 7*8, y 30 -> 1, +1
    expect(worldToCell(0, 0).cell).toBe(1);
  });
  it('the stand point is SPAWN_FRONT_M behind the spot along the heading, and the command carries wcid, one object and a lifespan', () => {
    expect(SPAWN_FRONT_M).toBe(5);
    const sp = { wx: 1000, wz: 2000 };
    const e = standPoint(sp, 90); // facing east: stand 5 m west of the spot
    expect(e.wx).toBeCloseTo(995, 9); expect(e.wz).toBeCloseTo(2000, 9);
    const n = standPoint(sp, 0);
    expect(n.wx).toBeCloseTo(1000, 9); expect(n.wz).toBeCloseTo(1995, 9);
    expect(spawnCommand(31959)).toBe(`@createliveops 31959 1 ${DEFAULT_LIFESPAN_S}`);
    expect(spawnCommand(7, 60)).toBe('@createliveops 7 1 60');
  });
});
/** Regression pin of the shipped plan (spots 0, 1, 7 and 21: east and north metres, 3 decimals), taken from this code on 2026-12-04: it catches a changed hash, phase or arc, it does not prove the numbers right (the geometry tests above do). */
const GOLDEN_FIRST_SPOTS: number[][] = [[31959, -3.184, -7.645], [31959, -8.631, -7.471], [31960, -7.036, -10.867], [31959, -27.592, -40.011]];

describe('spawnCrowdTask', () => {
  it('fills every spot: each created object lands on its planned spot (stand point, heading and the 5 m front agree with ACE\'s InFrontOf), then the player is back at the scenario position', async () => {
    const s = crowd();
    const srv = at(s);
    const r = await spawnCrowdTask(srv.page, s, opts(srv));
    expect(r).toMatchObject({ planned: 42, already: 0, spawned: 42 });
    const spots = planSpawns(s);
    const made = dyn(srv);
    expect(made).toHaveLength(42);
    for (const p of spots) {
      const near = made.filter((o) => o.wcid === p.wcid && Math.hypot(o.x - p.wx, o.z - p.wz) < 0.1);
      expect(near.length, `spot ${p.entry}.${p.index}`).toBeGreaterThanOrEqual(1);
    }
    expect(srv.commands.filter((c) => c.startsWith('@createliveops'))).toHaveLength(42);
    expect(srv.commands.filter((c) => c.startsWith('@createliveops')).every((c) => c.endsWith(` 1 ${DEFAULT_LIFESPAN_S}`))).toBe(true);
    // 42 stand-point teleports, then the scenario teleport last
    expect(srv.commands.filter((c) => c.startsWith('@teleloc'))).toHaveLength(43);
    expect(srv.commands.at(-1)).toBe(s.teleport);
    expect([srv.playerCell, srv.playerX, srv.playerY]).toEqual([0xA9B30012, 48, 30]);
  });
  it('is idempotent: a complete crowd spawns nothing and sends no command at all', async () => {
    const s = small();
    const srv = at(s);
    await spawnCrowdTask(srv.page, s, opts(srv));
    const before = srv.commands.length;
    const r = await spawnCrowdTask(srv.page, s, opts(srv));
    expect(r).toMatchObject({ planned: 5, already: 5, spawned: 0 });
    expect(srv.commands).toHaveLength(before);
    expect(dyn(srv)).toHaveLength(5);
  });
  it('spawns only the shortfall: remove two of the five and exactly two are created, on the spots that emptied', async () => {
    const s = small();
    const srv = at(s);
    await spawnCrowdTask(srv.page, s, opts(srv));
    const spots = planSpawns(s);
    const gone = [dyn(srv).find((o) => o.wcid === 31959)!, dyn(srv).find((o) => o.wcid === 31960)!];
    srv.objects = srv.objects.filter((o) => !gone.includes(o));
    const mark = srv.commands.length;
    const r = await spawnCrowdTask(srv.page, s, opts(srv));
    expect(r).toMatchObject({ planned: 5, already: 3, spawned: 2 });
    const sent = srv.commands.slice(mark).filter((c) => c.startsWith('@createliveops')).map((c) => Number(c.split(' ')[1])).sort();
    expect(sent).toEqual([31959, 31960]);
    expect(dyn(srv)).toHaveLength(5);
    for (const p of spots) expect(dyn(srv).some((o) => o.wcid === p.wcid && Math.hypot(o.x - p.wx, o.z - p.wz) < 0.1), `spot ${p.entry}.${p.index}`).toBe(true);
  });
  it('objects that wandered off their spots still count (the shortfall is by count, so a rerun never doubles a crowd that moved)', async () => {
    const s = small();
    const srv = at(s);
    await spawnCrowdTask(srv.page, s, opts(srv));
    for (const o of dyn(srv)) { o.x += 9; o.z -= 9; } // every object 12 m from its spot, still inside the crowd radius
    const mark = srv.commands.length;
    const r = await spawnCrowdTask(srv.page, s, opts(srv));
    expect(r.spawned).toBe(0);
    expect(srv.commands).toHaveLength(mark);
    expect(dyn(srv)).toHaveLength(5);
  });
  it('static world objects of the same wcid do not count as spawned (only dynamic guids fill a spot)', async () => {
    const s = small();
    const o = scenarioOrigin(s);
    const srv = new FakeServer({ statics: [{ guid: 0x7a9b3001, wcid: 31959, x: o.wx - 14, z: o.wz + 2 }] }, s.teleport);
    const r = await spawnCrowdTask(srv.page, s, opts(srv));
    expect(r.spawned).toBe(5);
    expect(srv.objects.filter((x) => x.guid === 0x7a9b3001)).toHaveLength(1);
  });
  it('fails loudly when a spawn never arrives: the error names the spot, the command and the likely cause', async () => {
    const s = small();
    const srv = new FakeServer({ ignoreCreate: true }, s.teleport);
    const err = await spawnCrowdTask(srv.page, s, opts(srv)).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(CrowdSpawnError);
    expect((err as Error).message).toMatch(/spot 0\.0 \(wcid 31959\): no new object of wcid 31959 appeared within 6 m of \(/);
    expect((err as Error).message).toMatch(/@createliveops 31959 1 3600/);
    expect((err as Error).message).toMatch(/Developer or Admin/);
  });
  it('fails loudly when a stand-point teleport never lands, when the terrain is not loaded, and when the crowd is short at the end', async () => {
    const s = small();
    await expect(spawnCrowdTask(new FakeServer({ noTeleport: true }, s.teleport).page, s, { now: (() => { let t = 0; return () => (t += 7000); })(), pollMs: 10, log: () => undefined })).rejects.toThrow(/the teleport never arrived/);
    const a = new FakeServer({ noTerrain: true }, s.teleport);
    await expect(spawnCrowdTask(a.page, s, opts(a))).rejects.toThrow(/no terrain height at the stand point/);
    const b = new FakeServer({ dropCreated: true }, s.teleport);
    // objects vanish as soon as time passes: the first spawn is never seen, so it fails at the spot, not silently
    await expect(spawnCrowdTask(b.page, s, opts(b))).rejects.toThrow(CrowdSpawnError);
  });
  it('a scenario with no spawn does nothing and touches no page', async () => {
    const s = clone(crowd()); delete s.population.spawn;
    const srv = at(s);
    expect(await spawnCrowdTask({ evaluate: async () => { throw new Error('touched'); }, waitForTimeout: async () => undefined }, s)).toEqual({ planned: 0, already: 0, spawned: 0, ms: 0 });
    expect(srv.commands).toEqual([]);
  });
});

describe('planShortfall / expectWithoutSpawn', () => {
  it('counts have per wcid within the crowd radius, reports extras, and never plans more than the shortfall', () => {
    const s = small();
    const spots = planSpawns(s);
    const objs = spots.slice(0, 3).map((p, i) => ({ guid: 0x80000001 + i, wcid: p.wcid, x: p.wx, z: p.wz }));
    const sf = planShortfall(s, objs);
    expect(sf.need).toEqual({ 31959: 3, 31960: 2 });
    expect(sf.have).toEqual({ 31959: 3, 31960: 0 });
    expect(sf.missing.map((p) => p.wcid)).toEqual([31960, 31960]);
    const extra = planShortfall(s, [...objs, { guid: 0x80000999, wcid: 31959, x: spots[0].wx + 1, z: spots[0].wz }]);
    expect(extra.extra[31959]).toBe(1);
    expect(extra.missing.map((p) => p.wcid)).toEqual([31960, 31960]);
  });
  it('the expectation before the crowd is the expectation minus the spawned counts', () => {
    expect(expectWithoutSpawn(crowd())).toEqual({ radiusM: 60, byWcid: { '31839': 0, '31959': 0, '31960': 0 }, tolerancePct: 10 });
    const s = small(); s.population.expect = { radiusM: 60, byWcid: { '31959': 5, '99': 2 }, tolerancePct: 10 };
    expect(expectWithoutSpawn(s)!.byWcid).toEqual({ '31959': 2, '99': 2 });
    const none = clone(crowd()); delete none.population.expect;
    expect(expectWithoutSpawn(none)).toBeUndefined();
  });
});

describe('cleanup (by ledger)', () => {
  const sc = small();
  const o = scenarioOrigin(sc);
  const R = crowdRadiusM(sc);
  it('selectCrowdGuids (the --sweep selection) takes only dynamic objects of the spawned wcids within the crowd radius of the SCENARIO position', () => {
    const near = { x: o.wx - 14, z: o.wz + 3 };
    const objs = [
      { guid: 0x80000001, wcid: 31959, ...near },                       // spawned wcid, inside: yes
      { guid: 0x80000002, wcid: 31960, x: o.wx - 24, z: o.wz + 2 },     // spawned wcid, inside: yes
      { guid: 0x80000003, wcid: 31959, x: o.wx + R + 1, z: o.wz },       // spawned wcid, past the radius: no
      { guid: 0x80000004, wcid: 7, ...near },                           // another wcid (a probe chest, a player's pet): no
      { guid: 0x7a000005, wcid: 31959, ...near },                       // world content with a spawned wcid: no
      { guid: 0x50000006, wcid: 31960, ...near },                       // a player-range guid: no
    ];
    expect(selectCrowdGuids(objs, sc)).toEqual([0x80000001, 0x80000002]);
    expect(R).toBeCloseTo(Math.max(...planSpawns(sc).map((p) => Math.hypot(p.eastM, p.northM))) + CLEANUP_MARGIN_M, 9);
    expect(crowdWcids(sc)).toEqual([31959, 31960]);
    const none = clone(sc); delete none.population.spawn;
    expect(selectCrowdGuids(objs, none)).toEqual([]);
  });
  it('the spawn writes each confirmed guid to the ledger (scenario name, wcid, guid), and a second run adds nothing', async () => {
    const srv = at(sc);
    await spawnCrowdTask(srv.page, sc, opts(srv));
    expect(ledgerPath(sc.name, ledgerDir)).toBe(join(ledgerDir, 'crowd-npcs.json'));
    const led = readLedger(sc.name, ledgerDir);
    expect(led.map((e) => e.guid).sort()).toEqual(dyn(srv).map((x) => x.guid).sort());
    expect(led.every((e) => e.wcid === dyn(srv).find((x) => x.guid === e.guid)!.wcid)).toBe(true);
    await spawnCrowdTask(srv.page, sc, opts(srv));
    expect(readLedger(sc.name, ledgerDir)).toHaveLength(5);
  });
  it('the ledger is written BEFORE the next spot: a throw on the 3rd spot still leaves the first two guids on disk', async () => {
    const srv = at(sc);
    // the third create is ignored: the spawn throws at spot 2, after two confirmed spawns
    let creates = 0;
    const page: PerfPage = {
      evaluate: async (js) => { if (js.includes('@createliveops') && ++creates === 3) return undefined; return srv.page.evaluate(js); },
      waitForTimeout: srv.page.waitForTimeout,
    };
    await expect(spawnCrowdTask(page, sc, opts(srv))).rejects.toThrow(/spot 0\.2/);
    expect(readLedger(sc.name, ledgerDir).map((e) => e.guid).sort()).toEqual(dyn(srv).map((x) => x.guid).sort());
    expect(readLedger(sc.name, ledgerDir)).toHaveLength(2);
  });
  it('removes the spawned crowd through @delete after an appraisal and leaves every other object alone', async () => {
    const srv = at(sc);
    await spawnCrowdTask(srv.page, sc, opts(srv));
    const keep: FakeObj[] = [
      { guid: 0x80009001, wcid: 7, x: o.wx - 12, z: o.wz },               // a different dynamic wcid
      { guid: 0x7a009002, wcid: 31959, x: o.wx - 12, z: o.wz + 1 },       // world content, same wcid
      { guid: 0x80009003, wcid: 31959, x: o.wx + R + 30, z: o.wz },       // far outside the crowd radius
    ];
    srv.objects.push(...keep);
    const r = await cleanupCrowdTask(srv.page, sc, opts(srv));
    expect(r).toMatchObject({ removed: 5, remaining: 0, unledgered: 0 });
    expect(srv.deletes).toHaveLength(5);
    expect(srv.objects.map((x) => x.guid).sort()).toEqual(keep.map((x) => x.guid).sort());
    expect(readLedger(sc.name, ledgerDir)).toEqual([]);
  });
  it('a same-wcid dynamic object that is NOT in the ledger survives the cleanup (somebody else\'s object), and --sweep is the way to take it', async () => {
    const srv = at(sc);
    await spawnCrowdTask(srv.page, sc, opts(srv));
    // inside the crowd radius, a spawned wcid, a dynamic guid: exactly what the old wcid-plus-radius selection deleted
    const stranger: FakeObj = { guid: 0x80009004, wcid: 31959, x: o.wx - 12, z: o.wz + 1 };
    srv.objects.push(stranger);
    // ... and a ledger entry whose guid was recycled onto a DIFFERENT wcid: guid alone must not be enough
    const recycled: FakeObj = { guid: 0x80009005, wcid: 7, x: o.wx - 12, z: o.wz + 2 };
    srv.objects.push(recycled);
    writeLedger(sc.name, ledgerDir, [...readLedger(sc.name, ledgerDir), { guid: recycled.guid, wcid: 31960 }]);
    const r = await cleanupCrowdTask(srv.page, sc, opts(srv));
    expect(r.removed).toBe(5);
    expect(r.unledgered).toBe(1);
    expect(srv.objects.map((x) => x.guid)).toContain(stranger.guid);
    expect(srv.objects.map((x) => x.guid)).toContain(recycled.guid);
    expect(srv.deletes).not.toContain(stranger.guid);
    expect(srv.deletes).not.toContain(recycled.guid);
    const w = await sweepCrowdTask(srv.page, sc, opts(srv));
    expect(w.removed).toBe(1);
    expect(srv.objects.map((x) => x.guid)).not.toContain(stranger.guid);
    expect(srv.objects.map((x) => x.guid)).toContain(recycled.guid); // another wcid: never swept
  });
  it('an entry the client no longer holds (expired by its lifespan) is dropped from the ledger, and an empty or missing ledger deletes nothing', async () => {
    const srv = at(sc);
    await spawnCrowdTask(srv.page, sc, opts(srv));
    srv.objects = srv.objects.filter((x) => x.guid < 0x80000000); // every spawn expired
    const r = await cleanupCrowdTask(srv.page, sc, opts(srv));
    expect(r).toMatchObject({ removed: 0, remaining: 0 });
    expect(readLedger(sc.name, ledgerDir)).toEqual([]);
    expect(readLedger('no-such-scenario', ledgerDir)).toEqual([]);
    writeFileSync(ledgerPath('broken', ledgerDir), '{not json');
    expect(() => readLedger('broken', ledgerDir)).toThrow(/ledger is not JSON/);
    expect(ledgerDirOf({})).toMatch(/perf-lab[\\/]crowd$/);
    expect(ledgerDirOf({ PERF_CROWD_LEDGER_DIR: '/x/y' })).toBe('/x/y');
  });
  it('teleports back to the scenario first when the player is somewhere else (a run that died part-way)', async () => {
    const srv = at(sc);
    await spawnCrowdTask(srv.page, sc, opts(srv));
    await srv.page.evaluate(`window.acDebug.sendChat(${JSON.stringify('@teleloc 0xA9B30012 [120 120 94] 1 0 0 0')})`);
    await srv.page.waitForTimeout(100);
    srv.commands.length = 0;
    const r = await cleanupCrowdTask(srv.page, sc, opts(srv));
    expect(srv.commands[0]).toBe(sc.teleport);
    expect(r.remaining).toBe(0);
  });
  it('settles the crowd area before it reads what to delete (three equal reads), so a late-streaming crowd is not missed', async () => {
    const srv = at(sc);
    await spawnCrowdTask(srv.page, sc, opts(srv));
    const made = dyn(srv);
    srv.objects = srv.objects.filter((x) => x.guid < 0x80000000); // not streamed back in yet ...
    srv.opts.lateExisting = [{ objects: made, afterReads: srv.popReads + 2 }]; // ... they arrive 3 reads from now
    const r = await cleanupCrowdTask(srv.page, sc, opts(srv));
    expect(r.removed).toBe(5);
  });
  it('reports what it could not remove instead of throwing, and cleanupCrowdIfAny honours PERF_CROWD_KEEP and never throws', async () => {
    const srv = at(sc);
    await spawnCrowdTask(srv.page, sc, opts(srv));
    const stubborn = { evaluate: async (js: string) => (js.includes("admin('@delete')") ? undefined : srv.page.evaluate(js)), waitForTimeout: srv.page.waitForTimeout };
    const r = await cleanupCrowdTask(stubborn, sc, opts(srv, { passes: 1 }));
    expect(r.removed).toBe(0);
    expect(r.remaining).toBe(5);
    const logs: string[] = [];
    const env = { PERF_CROWD_LEDGER_DIR: ledgerDir };
    expect(await cleanupCrowdIfAny(srv.page, sc, (m) => logs.push(m), { ...env, PERF_CROWD_KEEP: '1' })).toBeNull();
    expect(dyn(srv)).toHaveLength(5);
    expect(logs.join('\n')).toMatch(/PERF_CROWD_KEEP=1/);
    const boom = { evaluate: async () => { throw new Error('page closed'); }, waitForTimeout: async () => undefined };
    expect(await cleanupCrowdIfAny(boom, sc, (m) => logs.push(m), env)).toBeNull();
    expect(logs.join('\n')).toMatch(/the cleanup failed \(page closed\)/);
    const plain = clone(sc); delete plain.population.spawn;
    expect(await cleanupCrowdIfAny(boom, plain, () => undefined, env)).toBeNull();
  });
});

describe('deleteGuidsTask confirms the appraisal target before @delete', () => {
  it('skips a guid whose appraisal landed on another object: no @delete is sent and nothing is deleted', async () => {
    const sc = small();
    const srv = at(sc);
    await spawnCrowdTask(srv.page, sc, opts(srv));
    const [a, b] = dyn(srv);
    srv.opts.identifyLands = b.guid; // whatever is asked, the server appraises b
    const logs: string[] = [];
    const n = await deleteGuidsTask(srv.page, [a.guid], (m) => logs.push(m));
    expect(n).toBe(0);
    expect(srv.deletes).toEqual([]);
    expect(srv.trace).not.toContain('delete');
    expect(dyn(srv)).toHaveLength(5);
    expect(logs.join('\n')).toMatch(/skipped: the appraised object is 0x[0-9a-f]+, not the target \(no @delete sent\)/);
  });
  it('deletes when the appraisal is the target, and falls back to the fixed wait (saying so once) when the build exposes no examined guid', async () => {
    const sc = small();
    const srv = at(sc);
    await spawnCrowdTask(srv.page, sc, opts(srv));
    const [a, b, c] = dyn(srv);
    expect(await deleteGuidsTask(srv.page, [a.guid])).toBe(1);
    expect(srv.deletes).toEqual([a.guid]);
    srv.opts.noExamineApi = true;
    const logs: string[] = [];
    expect(await deleteGuidsTask(srv.page, [b.guid, c.guid], (m) => logs.push(m))).toBe(2);
    expect(logs.filter((m) => /exposes no examined guid/.test(m))).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Review round: safety, idempotence, lifespan, plan soundness

describe('assertLocalCrowdTarget (the URL: local only, no override)', () => {
  const url = (page: string, bridge?: string): string => `${page}?ace${bridge ? `&bridge=${bridge}` : ''}&account=perf&password=secret`;
  it('accepts a loopback page with a loopback bridge, and a loopback page with none', () => {
    expect(() => assertLocalCrowdTarget(url('http://localhost:3000/', 'ws://localhost:9090'))).not.toThrow();
    expect(() => assertLocalCrowdTarget(url('http://127.0.0.1:3290/', 'ws://127.0.0.1:9090'))).not.toThrow();
    expect(() => assertLocalCrowdTarget(url('http://localhost:3000/'))).not.toThrow();
  });
  it('refuses a remote bridge behind a local page, a remote page, and an unparseable URL, with the password redacted', () => {
    const e = (u: string): Error => { try { assertLocalCrowdTarget(u); } catch (x) { return x as Error; } throw new Error('did not throw'); };
    expect(e(url('http://localhost:3000/', 'wss://stage.example.com/ws'))).toBeInstanceOf(CrowdTargetError);
    expect(e(url('http://localhost:3000/', 'wss://stage.example.com/ws')).message).toMatch(/local only.*"stage\.example\.com"/);
    expect(e(url('https://play.example.com/')).message).toMatch(/"play\.example\.com"/);
    expect(e('not a url').message).toMatch(/"unknown"/);
    expect(e(url('http://localhost:3000/', 'wss://stage.example.com/ws')).message).not.toContain('secret');
  });
  it('AC_ALLOW_REMOTE does NOT override it (owner rule: crowd spawning is local only): the guard takes no environment at all', () => {
    const saved = process.env.AC_ALLOW_REMOTE;
    process.env.AC_ALLOW_REMOTE = '1';
    try { expect(() => assertLocalCrowdTarget(url('http://localhost:3000/', 'wss://stage.example.com/ws'))).toThrow(CrowdTargetError); } finally { if (saved === undefined) delete process.env.AC_ALLOW_REMOTE; else process.env.AC_ALLOW_REMOTE = saved; }
    expect(assertLocalCrowdTarget.length).toBe(1);
  });
});

describe('assertLocalCrowdPage (what the page actually connects to, attached or not)', () => {
  it('crowdBridgeError: the held bridge URL decides; the page URL is the fallback; neither is refused', () => {
    expect(crowdBridgeError({ bridge: 'ws://localhost:9090/?bid=1', href: null })).toBeNull();
    expect(crowdBridgeError({ bridge: 'wss://[::1]:9090', href: null })).toBeNull();
    expect(crowdBridgeError({ bridge: 'wss://stage.example.com/ws', href: null })).toMatch(/points at "stage\.example\.com"/);
    // a local page URL does not vouch for a remote connection (a launcher world switch, or an attached browser's own state)
    expect(crowdBridgeError({ bridge: 'wss://stage.example.com/ws', href: 'http://localhost:3000/?bridge=ws://localhost:9090' })).not.toBeNull();
    expect(crowdBridgeError({ bridge: 'not a url', href: 'http://localhost:3000/' })).not.toBeNull();
    expect(crowdBridgeError({ bridge: null, href: 'http://localhost:3000/?ace&bridge=ws://localhost:9090' })).toBeNull();
    expect(crowdBridgeError({ bridge: null, href: 'http://localhost:3000/?ace&bridge=wss://stage.example.com/ws' })).toMatch(/holds no session connection/);
    expect(crowdBridgeError({ bridge: null, href: null })).toMatch(/cannot be verified/);
    expect(crowdBridgeError(null)).toMatch(/cannot be verified/);
  });
  it('the page-URL fallback needs an explicit, non-empty, parseable bridge=: an empty, missing or unparseable one is refused, never read as the page host', () => {
    const f = (href: string): string | null => crowdBridgeError({ bridge: null, href });
    expect(f('http://localhost:3000/?ace&bridge=ws://localhost:9090')).toBeNull();
    expect(f('http://localhost:3000/?ace&bridge=')).toMatch(/names no bridge=/);
    expect(f('http://localhost:3000/?ace&bridge')).toMatch(/names no bridge=/);
    expect(f('http://localhost:3000/?ace')).toMatch(/names no bridge=/);
    expect(f('http://localhost:3000/?ace&bridge=not%20a%20url')).toMatch(/bridge= is not parseable/);
    expect(f('http://localhost:3000/?ace&bridge=localhost:9090')).not.toBeNull(); // no scheme: parses as a "localhost:" URL, whose host is empty, so it is not loopback
    expect(f('http://localhost:3000/?ace&bridge=wss://stage.example.com/ws')).toMatch(/bridge= points at "stage\.example\.com"/);
    expect(f('::not a url::')).toMatch(/not parseable/);
  });
  const SPOOFS = ['ws://127.0.0.1.evil.com', 'ws://localhost.example', 'ws://localhost@evil.com', 'wss://127.0.0.1.evil.com:9090/ws', 'ws://evil.com#@localhost'];
  it('spoofed loopback hosts are refused by the URL guard and by the page check (the held bridge and the fallback)', () => {
    for (const bad of SPOOFS) {
      expect(() => assertLocalCrowdTarget(`http://localhost:3000/?ace&bridge=${encodeURIComponent(bad)}&account=perf&password=pw`), bad).toThrow(CrowdTargetError);
      expect(() => assertLocalCrowdTarget(`${bad.replace(/^ws/, 'http')}/?ace&account=perf&password=pw`), `page host ${bad}`).toThrow(CrowdTargetError);
      expect(crowdBridgeError({ bridge: bad, href: null }), `held ${bad}`).not.toBeNull();
      expect(crowdBridgeError({ bridge: null, href: `http://localhost:3000/?ace&bridge=${encodeURIComponent(bad)}` }), `fallback ${bad}`).not.toBeNull();
    }
    // the genuine loopback spellings still pass
    for (const good of ['ws://127.0.0.1:9090', 'ws://localhost:9090', 'ws://[::1]:9090']) expect(crowdBridgeError({ bridge: good, href: null }), good).toBeNull();
  });
  const REMOTE = 'wss://stage.example.com/ws';
  it('an ATTACHED session whose page reports a remote bridge is refused before any command: spawn, cleanup, sweep and delete all send nothing', async () => {
    const s = small();
    const srv = new FakeServer({ bridge: REMOTE }, s.teleport);
    await expect(spawnCrowdTask(srv.page, s, opts(srv))).rejects.toThrow(CrowdTargetError);
    await expect(cleanupCrowdTask(srv.page, s, opts(srv))).rejects.toThrow(CrowdTargetError);
    await expect(sweepCrowdTask(srv.page, s, opts(srv))).rejects.toThrow(CrowdTargetError);
    await expect(deleteGuidsTask(srv.page, [0x80000001])).rejects.toThrow(CrowdTargetError);
    await expect(assertLocalCrowdPage(srv.page)).rejects.toThrow(/nothing was sent \(there is no override\)/);
    expect(srv.commands).toEqual([]);
    expect(srv.trace.filter((t) => t !== 'bridge')).toEqual([]); // not even a read: the check is the FIRST thing the page is asked
    expect(srv.deletes).toEqual([]);
    // cleanupCrowdIfAny logs the refusal and sends nothing (it never throws)
    const logs: string[] = [];
    expect(await cleanupCrowdIfAny(srv.page, s, (m) => logs.push(m), { PERF_CROWD_LEDGER_DIR: ledgerDir })).toBeNull();
    expect(logs.join('\n')).toMatch(/the cleanup failed \(crowd spawning is local only/);
    expect(srv.commands).toEqual([]);
  });
  it('a LOCAL page proceeds (attached or not: the session is never asked how the browser was started), also when its URL is not the held connection', async () => {
    const s = small();
    const srv = new FakeServer({ bridge: 'ws://127.0.0.1:9090/?bid=7' }, s.teleport);
    expect(await spawnCrowdTask(srv.page, s, opts(srv))).toMatchObject({ spawned: 5 });
    expect(srv.trace[0]).toBe('bridge');
    const noConn = new FakeServer({ bridge: null, href: 'http://localhost:3000/?ace&bridge=ws://localhost:9090' }, s.teleport);
    expect(await spawnCrowdTask(noConn.page, s, opts(noConn))).toMatchObject({ spawned: 5 });
    const noInfo = new FakeServer({ bridge: null }, s.teleport);
    await expect(spawnCrowdTask(noInfo.page, s, opts(noInfo))).rejects.toThrow(/cannot be verified/);
    expect(noInfo.commands).toEqual([]);
  });
  it('the cleanup checks the page BEFORE its teleport home and before any @delete', async () => {
    const s = small();
    const srv = at(s);
    await spawnCrowdTask(srv.page, s, opts(srv));
    srv.trace.length = 0;
    srv.opts.bridge = REMOTE; // the page's connection changed under the run
    await expect(cleanupCrowdTask(srv.page, s, opts(srv))).rejects.toThrow(CrowdTargetError);
    expect(srv.trace).toEqual(['bridge']);
    expect(srv.deletes).toEqual([]);
  });
});

/** The .ts files under tools/ (relative paths, forward slashes). */
function toolFiles(): { rel: string; text: string }[] {
  const root = join(__dirname, '..', 'tools');
  const out: { rel: string; text: string }[] = [];
  const walk = (dir: string): void => {
    for (const n of readdirSync(dir)) {
      const full = join(dir, n);
      if (statSync(full).isDirectory()) { if (n !== 'node_modules') walk(full); } else if (n.endsWith('.ts')) out.push({ rel: relative(root, full).split('\\').join('/'), text: readFileSync(full, 'utf8') });
    }
  };
  walk(root);
  return out;
}
const IMPORTS_CROWD = /from '\.{1,2}\/(?:lib\/)?crowd-spawn\.ts'|import\('\.\/crowd-spawn\.ts'\)/;
/** A CALL of the guard (a definition, `function name(`, is not one). */
const GUARD = /(?<!function )(?:assertLocalCrowdTarget|guardCrowdSession|refuseNonLocal)\(/g;

describe('wiring (source scans: the live tools cannot drift from the rules)', () => {
  /** Files that import crowd-spawn but never log in: crowd-spawn itself, and perf-scenario's lib, which only asks crowdPlanProblems for the schema check. */
  const NEVER_LOGS_IN = ['lib/crowd-spawn.ts', 'lib/perf-scenario.ts', 'gen-crowd-scenarios.ts', 'lib/realm-scenes.ts']; // the generator imports worldToCell only and writes files; realm-scenes is a pure plan (planSpawns, scenarioOrigin, worldToCell)
  /** Files that import crowd-spawn for its error classes only and log in through perf-ablate's openSession (which carries the guard), never by their own enterWorld. */
  const LOGS_IN_VIA_ABLATE = ['perf-pixel-twin.ts'];
  it('exactly the known tools import crowd-spawn, so a NEW one has to be looked at here', () => {
    const importers = toolFiles().filter((f) => IMPORTS_CROWD.test(f.text)).map((f) => f.rel).sort();
    expect(importers).toEqual(['gen-crowd-scenarios.ts', 'lib/perf-ab-session.ts', 'lib/perf-scenario.ts', 'lib/realm-scenes.ts', 'perf-ablate.ts', 'perf-crowd-restore.ts', 'perf-drawcall-probe.ts', 'perf-ladder.ts', 'perf-pixel-twin.ts', 'perf-scenario.ts', 'perf-steps.ts', 'perf-trace.ts', 'perf-world-reset.ts', 'probe-door-threshold.ts', 'probe-indoor-backdrop.ts', 'probe-indoor-hidden-objects.ts', 'probe-indoor-shots.ts']);
  });
  it('a tool that logs in through perf-ablate\'s session has no enterWorld of its own and opens the session only through perf-ablate\'s deps', () => {
    for (const rel of LOGS_IN_VIA_ABLATE) {
      const f = toolFiles().find((x) => x.rel === rel)!;
      expect(f, rel).toBeDefined();
      expect(f.text, rel).not.toMatch(/enterWorld\(/);
      expect(f.text, rel).toMatch(/import \{[^}]*\bdefaultDeps\b[^}]*\} from '\.\/perf-ablate\.ts'/);
      expect(f.text, rel).toMatch(/deps\.openSession\(/);
      expect(f.text, rel).not.toMatch(/from '[^']*game-session\.ts'/); // enterWorld's module: the login is perf-ablate's, not its own
    }
  });
  it('every tool that imports crowd-spawn and logs in calls the local-target guard, and every enterWorld( is preceded by a guard CALL in the same function', () => {
    for (const f of toolFiles().filter((x) => IMPORTS_CROWD.test(x.text) && !NEVER_LOGS_IN.includes(x.rel) && !LOGS_IN_VIA_ABLATE.includes(x.rel))) {
      expect(f.text, f.rel).toMatch(/assertLocalCrowdTarget\(/);
      const worlds = [...f.text.matchAll(/await enterWorld\(/g)].map((m) => m.index!);
      expect(worlds.length, `${f.rel} has no enterWorld( call`).toBeGreaterThan(0);
      for (const at of worlds) {
        const start = Math.max(f.text.lastIndexOf('\nasync function ', at), f.text.lastIndexOf('\nexport async function ', at), f.text.lastIndexOf('\nfunction ', at));
        expect([...f.text.slice(start, at).matchAll(GUARD)].length, `${f.rel}: the enterWorld( at offset ${at} has no guard call earlier in its function`).toBeGreaterThan(0);
      }
    }
  });
  it('the guard never reads AC_ALLOW_REMOTE (crowd spawning is local only, no override)', () => {
    const src = toolFiles().find((f) => f.rel === 'lib/crowd-spawn.ts')!.text;
    const body = /export function assertLocalCrowdTarget[\s\S]*?\n}\n/.exec(src)![0];
    expect(body).not.toMatch(/ALLOW_REMOTE/);
    expect(body).toMatch(/serverTargetOf\(url\) *[!=]==|target !== 'local'/);
    expect(src.match(/ALLOW_REMOTE/g) ?? []).toEqual(['ALLOW_REMOTE', 'ALLOW_REMOTE']); // only the two doc comments say it exists
    expect(src).not.toMatch(/includes\('--attach'\)|env\.AC_ATTACH/); // an attached browser is judged by what its page connects to, not refused
  });
  it('every command-sending task checks the page first: goto before its @teleloc, spawn, cleanup, sweep and delete before anything', () => {
    const cs = toolFiles().find((f) => f.rel === 'lib/crowd-spawn.ts')!.text;
    for (const fn of ['spawnCrowdTask', 'cleanupCrowdTask', 'sweepCrowdTask', 'deleteGuidsTask']) {
      const at = cs.indexOf(`export async function ${fn}(`);
      expect(at, fn).toBeGreaterThan(-1);
      const body = cs.slice(at, cs.indexOf('\n}\n', at));
      const check = body.indexOf('await assertLocalCrowdPage(page)');
      expect(check, `${fn} has no page check`).toBeGreaterThan(-1);
      const firstSend = body.search(/sendJs\(|teleportAndWait\(|returnToScenario\(|settleCrowd\(|readPopulationTask\(|page\.evaluate\(/);
      expect(check, `${fn}: the page check must come before its first page call`).toBeLessThan(firstSend);
    }
    const goto = toolFiles().find((f) => f.rel === 'lib/perf-scenario.ts')!.text;
    const at = goto.indexOf('async function gotoScenarioInner('); // gotoScenarioTask is the thin wrapper that removes the chat tap; the body, guard included, is the inner function
    const body = goto.slice(at, goto.indexOf('\n}\n', at));
    expect(body.indexOf('await assertLocalCrowdPage(page)')).toBeGreaterThan(-1);
    expect(body.indexOf('await assertLocalCrowdPage(page)')).toBeLessThan(body.indexOf('sendChat'));
  });
  const finallyCalls = (text: string, call: RegExp): boolean => [...text.matchAll(/finally \{([\s\S]*?)\n  \}/g)].some((m) => call.test(m[1]));
  it('each live tool runs its cleanup in a finally: perf-scenario goto, perf-ablate (the session), perf-ab (per scenario)', () => {
    const by = (rel: string): string => toolFiles().find((f) => f.rel === rel)!.text;
    expect(finallyCalls(by('perf-scenario.ts'), /cleanupCrowdIfAny\(/)).toBe(true);
    expect(by('perf-ablate.ts')).toMatch(/finally \{[\s\S]{0,600}deps\.cleanup\(session\.page, scenario\)/);
    expect(by('perf-ablate.ts')).toMatch(/cleanup: \(p, s\) => cleanupCrowdIfAny\(/);
    expect(by('lib/perf-ab-session.ts')).toMatch(/finally \{\s*const cleaned[^\n]*await cleanupCrowdIfAny\(/);
  });
  it('perf-ab: the drift fingerprint is taken after the recorder window, and spawnMs / cleanupMs reach the session context', () => {
    const src = toolFiles().find((f) => f.rel === 'lib/perf-ab-session.ts')!.text;
    expect(src.indexOf('readFrameRecorderTask()')).toBeGreaterThan(-1);
    expect(src.indexOf('confirmedWindowDrift(settled.fingerprint, readAfter, s')).toBeGreaterThan(src.indexOf('readFrameRecorderTask()'));
    expect(src).toMatch(/spawnMs: crowd\.ms/);
    expect(src).toMatch(/\.cleanupMs = cleaned\.ms/);
  });
});

describe('idempotence against a client that has not streamed the area in yet', () => {
  it('a rerun against a FULL crowd that streams in late sends 0 creates (two equal EMPTY reads must not be taken for an empty area)', async () => {
    const s = small();
    const first = at(s);
    await spawnCrowdTask(first.page, s, opts(first));
    const crowdNow = dyn(first);
    // a new session: the server holds the crowd, the client shows it only from its 3rd population read
    const srv = new FakeServer({ lateExisting: [{ objects: crowdNow, afterReads: 2 }] }, s.teleport);
    const r = await spawnCrowdTask(srv.page, s, opts(srv));
    expect(r).toMatchObject({ planned: 5, already: 5, spawned: 0 });
    expect(srv.commands.filter((c) => c.startsWith('@createliveops'))).toEqual([]);
    expect(dyn(srv)).toHaveLength(5);
  });
  it('a crowd that streams in in STAGES is not doubled: the settle needs three equal reads, so a partial crowd is not planned on', async () => {
    const s = small();
    const first = at(s);
    await spawnCrowdTask(first.page, s, opts(first));
    const all = dyn(first);
    // 2 objects at the 3rd population read, the other 3 at the 5th: two equal reads in a row (reads 3 and 4) already show a PARTIAL crowd
    const srv = new FakeServer({ lateExisting: [{ objects: all.slice(0, 2), afterReads: 2 }, { objects: all.slice(2), afterReads: 4 }] }, s.teleport);
    const r = await spawnCrowdTask(srv.page, s, opts(srv));
    expect(r).toMatchObject({ already: 5, spawned: 0 });
    expect(srv.commands.filter((c) => c.startsWith('@createliveops'))).toEqual([]);
  });
  it('a population that never stops changing fails loudly instead of planning on a moving count', async () => {
    const s = small();
    const srv = at(s);
    // every population read brings another dynamic object of a spawned wcid into the crowd area
    const o = scenarioOrigin(s);
    let n = 0;
    const page: PerfPage = { evaluate: async (js) => { if (js === readPopulationJs()) srv.objects.push({ guid: 0x80100000 + n++, wcid: 31959, x: o.wx - 12, z: o.wz }); return srv.page.evaluate(js); }, waitForTimeout: srv.page.waitForTimeout };
    await expect(spawnCrowdTask(page, s, opts(srv, { settleTimeoutMs: 2000 }))).rejects.toThrow(/before planning: the crowd area never settled/);
    expect(srv.commands.filter((c) => c.startsWith('@createliveops'))).toEqual([]);
  });
  it('settles at the stand point before each "seen" snapshot: at least two population reads separate every stand-point teleport from its create', async () => {
    const s = small();
    const srv = at(s);
    await spawnCrowdTask(srv.page, s, opts(srv));
    const t = srv.trace;
    let checked = 0;
    for (let i = 0; i < t.length; i++) {
      if (t[i] !== '@createliveops') continue;
      const tele = t.lastIndexOf('@teleloc', i);
      expect(t.slice(tele, i).filter((x) => x === 'pop').length, `create at trace ${i}`).toBeGreaterThanOrEqual(3); // 2 settle reads + the snapshot
      checked++;
    }
    expect(checked).toBe(5);
  });
  it('the end check is TWO-SIDED: a crowd with one object too many fails, naming the wcid', async () => {
    const s = small();
    const srv = at(s);
    await spawnCrowdTask(srv.page, s, opts(srv));
    const o = scenarioOrigin(s);
    srv.objects.push({ guid: 0x80009100, wcid: 31959, x: o.wx - 20, z: o.wz + 2 }); // inside the crowd radius, on no spot
    const err = await spawnCrowdTask(srv.page, s, opts(srv)).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(CrowdSpawnError);
    expect((err as Error).message).toMatch(/wcid 31959 4\/3 \(too many\)/);
  });
});

describe('lifespan', () => {
  it('crowdLifespanS: the default without KEEP; with KEEP=1 PERF_CROWD_LIFESPAN_S or 28800; a bad value falls back; the override means nothing without KEEP', () => {
    expect(KEEP_LIFESPAN_S).toBe(28_800);
    expect(crowdLifespanS({})).toBe(DEFAULT_LIFESPAN_S);
    expect(crowdLifespanS({ PERF_CROWD_KEEP: '1' })).toBe(28_800);
    expect(crowdLifespanS({ PERF_CROWD_KEEP: '1', PERF_CROWD_LIFESPAN_S: '7200' })).toBe(7200);
    expect(crowdLifespanS({ PERF_CROWD_KEEP: '1', PERF_CROWD_LIFESPAN_S: 'soon' })).toBe(28_800);
    expect(crowdLifespanS({ PERF_CROWD_KEEP: '1', PERF_CROWD_LIFESPAN_S: '-5' })).toBe(28_800);
    expect(crowdLifespanS({ PERF_CROWD_LIFESPAN_S: '7200' })).toBe(DEFAULT_LIFESPAN_S);
  });
  it('with PERF_CROWD_KEEP=1 every create carries the long lifespan, it is logged, and the result reports it', async () => {
    const s = small();
    const srv = at(s);
    const logs: string[] = [];
    const r = await spawnCrowdTask(srv.page, s, opts(srv, { env: { PERF_CROWD_KEEP: '1' }, log: (m: string) => logs.push(m) }));
    expect(srv.commands.filter((c) => c.startsWith('@createliveops')).every((c) => c.endsWith(' 1 28800'))).toBe(true);
    expect(logs.join('\n')).toMatch(/lifespan 28800 s/);
    expect(r.lifespanS).toBe(28_800);
    const plain = at(s);
    await spawnCrowdTask(plain.page, s, opts(plain));
    expect(plain.commands.filter((c) => c.startsWith('@createliveops')).every((c) => c.endsWith(` 1 ${DEFAULT_LIFESPAN_S}`))).toBe(true);
  });
});

describe('plan soundness (landblock edge, spawn radius)', () => {
  const lb = (v: number): number => Math.floor(v / 192);
  it('the shipped crowd has 0 landblock crossings (independent arithmetic) and no plan problem', () => {
    const s = crowd();
    let crossings = 0;
    for (const p of planSpawns(s)) {
      const st = standPoint(p, s.heading);
      if (lb(st.wx) !== lb(p.wx) || lb(st.wz) !== lb(p.wz)) crossings++;
    }
    expect(crossings).toBe(0);
    expect(crowdPlanProblems(s)).toEqual([]);
  });
  /** Facing east at x = 1 with one object 3.5 m ahead: the spot is local x 4.5 and the stand point x -0.5, the landblock to the west. */
  function edge(): PerfScenario {
    const s = clone(crowd());
    s.heading = 90;
    s.teleport = telelocFor(0xA9B30002, 1, 30, 94, 90);
    s.population.spawn = [{ wcid: 31959, offsets: [{ eastM: 3.5, northM: 0 }] }];
    s.population.expect = { radiusM: 60, byWcid: { '31959': 1 }, tolerancePct: 10 };
    return s;
  }
  it('refuses a plan whose stand point is in another landblock than its spot: crowdPlanProblems, validateScenario and spawnCrowdTask (which touches no page)', async () => {
    const s = edge();
    const probs = crowdPlanProblems(s);
    expect(probs).toHaveLength(1);
    expect(probs[0]).toMatch(/population\.spawn\[0\] object 0 \(wcid 31959\).*different landblocks/);
    expect(validateScenario(s).some((l) => /different landblocks/.test(l))).toBe(true);
    const touched: string[] = [];
    await expect(spawnCrowdTask({ evaluate: async (js) => { touched.push(js); return null; }, waitForTimeout: async () => undefined }, s)).rejects.toThrow(CrowdPlanError);
    expect(touched).toEqual([]);
    // the same offset one landblock-width of margin away is fine
    const ok = edge(); ok.teleport = telelocFor(0xA9B30012, 48, 30, 94, 90);
    expect(crowdPlanProblems(ok)).toEqual([]);
  });
  it('requires every planned spot within population.expect.radiusM: a spot past it is a problem, the edge itself is not', () => {
    const s = small();
    s.population.expect = { radiusM: 20, byWcid: { '31959': 3, '31960': 2 }, tolerancePct: 10 };
    const probs = crowdPlanProblems(s);
    expect(probs.length).toBeGreaterThan(0);
    expect(probs.every((l) => /outside population\.expect\.radiusM 20/.test(l))).toBe(true);
    expect(validateScenario(s).some((l) => /outside population\.expect\.radiusM 20/.test(l))).toBe(true);
    const far = Math.max(...planSpawns(s).map((p) => Math.hypot(p.eastM, p.northM)));
    s.population.expect.radiusM = far; // exactly on the edge: inside
    expect(crowdPlanProblems(s)).toEqual([]);
    const none = small(); delete none.population.expect;
    expect(crowdPlanProblems(none)).toEqual([]);
  });
});

describe('perf-ab session helpers', () => {
  it('confirmedWindowDrift: an expected wcid absent for ONE read and back at the confirming read is no drift; still absent is drift; an unchanged first read takes no second read', async () => {
    const { confirmedWindowDrift } = await import('../tools/lib/perf-ab-session.ts');
    const { fingerprint } = await import('../tools/lib/population.ts');
    // town-40fps-like: eight expected wcids at exactly 1 each
    const s = clone(crowd()); s.population.expect = { radiusM: 60, byWcid: Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((w) => [String(w), 1])), tolerancePct: 10 };
    const objs = (skip: number[] = []) => [1, 2, 3, 4, 5, 6, 7, 8].filter((w) => !skip.includes(w)).map((w) => ({ guid: 0x80000000 + w, wcid: w, x: w, z: 0 }));
    const fp = (skip: number[] = []) => fingerprint(objs(skip), { x: 0, z: 0 }, 60);
    const seq = (...reads: (ReturnType<typeof fp> | null)[]) => { let i = 0; const slept: number[] = []; return { read: async () => reads[Math.min(i++, reads.length - 1)], slept, sleep: async (ms: number) => { slept.push(ms); }, count: () => i }; };
    // the rule alone WOULD flag a single missing expected wcid (the premise of the confirming read)
    const { populationDriftOf } = await import('../tools/lib/perf-ab-session.ts');
    expect(populationDriftOf(fp(), fp([5]), s).length).toBeGreaterThan(0);
    const blip = seq(fp([5]), fp());
    expect((await confirmedWindowDrift(fp(), blip.read, s, blip.sleep)).drift).toEqual([]);
    expect(blip.slept).toEqual([1500]);
    expect(blip.count()).toBe(2);
    const gone = seq(fp([5]), fp([5]));
    const r = await confirmedWindowDrift(fp(), gone.read, s, gone.sleep);
    expect(r.drift.join(';')).toMatch(/wcid 5: 1 vs 0/);
    const steady = seq(fp());
    expect((await confirmedWindowDrift(fp(), steady.read, s, steady.sleep)).drift).toEqual([]);
    expect(steady.slept).toEqual([]);
    expect(steady.count()).toBe(1);
    // unreadable first, readable on the confirm: fine; unreadable twice: drift
    const flaky = seq(null, fp());
    expect((await confirmedWindowDrift(fp(), flaky.read, s, flaky.sleep)).drift).toEqual([]);
    const dead = seq(null, null);
    expect((await confirmedWindowDrift(fp(), dead.read, s, dead.sleep)).drift).toEqual(['the population could not be read after the recorder window']);
  });
  it('measureScenario takes the drift verdict through confirmedWindowDrift (source scan)', () => {
    const src = toolFiles().find((f) => f.rel === 'lib/perf-ab-session.ts')!.text;
    expect(src).toMatch(/await confirmedWindowDrift\(settled\.fingerprint, readAfter, s,/);
    expect(src).not.toMatch(/populationDriftOf\(settled\.fingerprint, after, s\)/);
  });
  it('populationDriftOf: the same crowd is no drift; a crowd that lost most of a wcid, or an unreadable end read, is', async () => {
    const { populationDriftOf } = await import('../tools/lib/perf-ab-session.ts');
    const { fingerprint } = await import('../tools/lib/population.ts');
    const s = crowd();
    const mk = (n31959: number, n31960: number) => fingerprint([
      ...Array.from({ length: n31959 }, (_, i) => ({ guid: 0x80000000 + i, wcid: 31959, x: i, z: 0 })),
      ...Array.from({ length: n31960 }, (_, i) => ({ guid: 0x80001000 + i, wcid: 31960, x: i, z: 3 })),
    ], { x: 0, z: 0 }, 60);
    expect(populationDriftOf(mk(14, 14), mk(14, 14), s)).toEqual([]);
    expect(populationDriftOf(mk(14, 14), mk(13, 14), s)).toEqual([]); // within tolerance and the absolute floor
    const drift = populationDriftOf(mk(14, 14), mk(3, 14), s);
    expect(drift.join(';')).toMatch(/wcid 31959: 14 vs 3/);
    expect(populationDriftOf(mk(14, 14), null, s)).toEqual(['the population could not be read after the recorder window']);
    expect(populationDriftOf(null, null, s)).toEqual([]);
    // every scenario, not only crowds: a scenario with no spawn and no expectation drifts the same way
    const plain = clone(s); delete plain.population.spawn; delete plain.population.expect;
    expect(populationDriftOf(mk(30, 0), mk(5, 0), plain).length).toBeGreaterThan(0);
  });
  it('guardCrowdSession: refuses a remote URL when any scenario spawns (RunStop 3), allows a local one, and ignores scenarios with no spawn', async () => {
    const { guardCrowdSession } = await import('../tools/lib/perf-ab-session.ts');
    const { RunStop } = await import('../tools/lib/perf-ab-lib.ts');
    const plain = clone(crowd()); delete plain.population.spawn; delete plain.population.expect;
    const remote = 'http://localhost:3000/?ace&bridge=wss://stage.example.com/ws&account=perf&password=pw';
    const local = 'http://127.0.0.1:3290/?ace&bridge=ws://localhost:9090&account=perf&password=pw';
    expect(() => guardCrowdSession([plain], remote)).not.toThrow();
    expect(() => guardCrowdSession([crowd()], local)).not.toThrow();
    const e = (() => { try { guardCrowdSession([plain, crowd()], remote); } catch (x) { return x; } return null; })();
    expect(e).toBeInstanceOf(RunStop);
    expect((e as InstanceType<typeof RunStop>).message).toMatch(/refused: crowd spawning is local only/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// stands, crowdId, the nested plan and the stationarity gate (the crowd perf matrix)

import {
  STATIONARY_TOL_M, crowdScope, crowdSnapshotOf, judgeStationarity, ledgerNameOf, snapshotCrowdTask, type CrowdSnapshot,
} from '../tools/lib/crowd-spawn.ts';
import { CROWD_ML_ID, CROWD_WCID, buildCrowdScenarios, excStands, indoorCellAt, mlStands } from '../tools/gen-crowd-scenarios.ts';

/** The corridor scenario, N stands: a hand-built scenario on the excavation drop (realm 1), independent of the generator. */
function excSmall(): PerfScenario {
  const s = clone(crowd());
  s.name = 'exc-small'; s.realm = 1;
  s.teleport = telelocFor(0x02E70285, 10, -550, 18.01, 32); s.heading = 32;
  s.population = {
    mode: 'live', crowdId: 'exc-small-crowd',
    spawn: [{ wcid: 1008454, stands: [
      { teleloc: telelocFor(0x02E7028D, 18, -541, 18.01, 180), heading: 180 },
      { teleloc: telelocFor(0x02E7028D, 20, -541, 18.01, 180), heading: 180 },
      { teleloc: telelocFor(0x02E7028C, 22, -527, 18.01, 0), heading: 0 },
    ] }],
    expect: { radiusM: 40, byWcid: { '1008454': 3 }, tolerancePct: 10 },
  };
  return s;
}
const ownRealmFree = (s: PerfScenario): PerfScenario => s;

describe('stands (explicit stand points) and crowdId: schema', () => {
  const base = (): Record<string, any> => clone(excSmall()) as unknown as Record<string, any>;
  const bad = (mut: (s: Record<string, any>) => void): string[] => { const s = base(); mut(s); return validateScenario(s); };
  it('a stands scenario with a crowdId is valid and serializes with the stands after the wcid and the crowdId right after mode', () => {
    expect(validateScenario(base())).toEqual([]);
    const j = JSON.parse(serializeScenario(excSmall()));
    expect(Object.keys(j.population)).toEqual(['mode', 'crowdId', 'spawn', 'expect']);
    expect(Object.keys(j.population.spawn[0])).toEqual(['wcid', 'stands']);
    expect(j.population.spawn[0].stands[0]).toEqual({ teleloc: '@teleloc 0x02E7028D [18 -541 18.01] 0 0 0 -1', heading: 180 });
  });
  it('a crowdId without a spawn is valid (the N=0 variant of a location), and a malformed one is refused', () => {
    expect(bad((s) => { delete s.population.spawn; })).toEqual([]);
    expect(bad((s) => { s.population.crowdId = 'Not Valid'; })[0]).toMatch(/^population\.crowdId: must be lowercase letters/);
    expect(bad((s) => { s.population.crowdId = 7; })[0]).toMatch(/^population\.crowdId: must be lowercase letters/);
  });
  it('refuses a stands entry that also has a ring or offsets or a count, an empty list, and a stand with a bad teleloc or heading', () => {
    expect(bad((s) => { s.population.spawn[0].ring = { radiusM: 12 }; })[0]).toMatch(/needs exactly one of "ring" \(with "count"\), "offsets" or "stands"/);
    expect(bad((s) => { s.population.spawn[0].offsets = [{ eastM: 5, northM: 5 }]; })[0]).toMatch(/needs exactly one of/);
    expect(bad((s) => { s.population.spawn[0].count = 3; })[0]).toMatch(/spawn\[0\]\.count: is only for a ring/);
    expect(bad((s) => { s.population.spawn[0].stands = []; })[0]).toMatch(/spawn\[0\]\.stands: must be a non-empty list/);
    expect(bad((s) => { s.population.spawn[0].stands[0].teleloc = 'nowhere'; })[0]).toMatch(/stands\[0\]\.teleloc: must be "@teleloc/);
    expect(bad((s) => { s.population.spawn[0].stands[0].heading = 360; })[0]).toMatch(/stands\[0\]\.heading: must be compass degrees in \[0, 360\)/);
    expect(bad((s) => { s.population.spawn[0].stands[0].extra = 1; })[0]).toMatch(/stands\[0\]\.extra: unknown field/);
  });
  it('a stand\'s quaternion must be unit length and face its heading (within 0.5 degrees)', () => {
    expect(bad((s) => { s.population.spawn[0].stands[0].teleloc = '@teleloc 0x02E7028D [18 -541 18.01] 0.5 0 0 -0.5'; })[0]).toMatch(/stands\[0\]\.teleloc: quaternion must have unit length/);
    expect(bad((s) => { s.population.spawn[0].stands[0].heading = 90; })[0]).toMatch(/stands\[0\]\.teleloc: quaternion faces compass 180\.00, but heading is 90/);
    expect(bad((s) => { s.population.spawn[0].stands[0].heading = 180.4; })).toEqual([]);
  });
  it('the stands count toward the 120-object limit', () => {
    expect(bad((s) => { s.population.spawn[0].stands = Array.from({ length: 121 }, () => ({ teleloc: telelocFor(0x02E7028D, 20, -541, 18.01, 180), heading: 180 })); }).some((l) => /spawns 121 objects; at most 120/.test(l))).toBe(true);
  });
});

describe('stands: planning and spawning', () => {
  it('the spot of a stand is the stand point plus 5 m along its own heading (ACE puts the object in front of the character)', () => {
    const s = excSmall();
    const spots = planSpawns(s);
    const lbx = 0x02, lby = 0xE7;
    // stand 0: (18, -541) facing south -> spot (18, -546); stand 2: (22, -527) facing north -> spot (22, -522)
    expect([spots[0].wx - (lbx * 192 + 18), spots[0].wz - (lby * 192 - 546)].map((v) => Math.abs(v) < 1e-6)).toEqual([true, true]);
    expect([spots[2].wx - (lbx * 192 + 22), spots[2].wz - (lby * 192 - 522)].map((v) => Math.abs(v) < 1e-6)).toEqual([true, true]);
    expect(spots[0].stand).toEqual({ teleloc: '@teleloc 0x02E7028D [18 -541 18.01] 0 0 0 -1', heading: 180 });
    const o = scenarioOrigin(s);
    expect(spots[0].eastM).toBeCloseTo(spots[0].wx - o.wx, 9);
    expect(spots[0].northM).toBeCloseTo(spots[0].wz - o.wz, 9);
  });
  it('a sound plan has no problems; a stand outside the scenario landblock, or one whose spot is too far or too close, is named', () => {
    expect(crowdPlanProblems(excSmall())).toEqual([]);
    const other = excSmall(); other.population.spawn![0].stands![0] = { teleloc: telelocFor(0x02E80101, 18, -541, 18.01, 180), heading: 180 };
    expect(crowdPlanProblems(other).join('\n')).toMatch(/stand 0 \(wcid 1008454\): .* is not in the scenario's landblock 0x02E7/);
    const far = excSmall(); far.population.spawn![0].stands![1] = { teleloc: telelocFor(0x02E7028D, 190, -541, 18.01, 180), heading: 180 };
    expect(crowdPlanProblems(far).join('\n')).toMatch(/stand 1 .* from the scenario position \(at most 120 m\)/);
    const near = excSmall(); near.population.spawn![0].stands![1] = { teleloc: telelocFor(0x02E70285, 10, -545, 18.01, 180), heading: 180 };
    expect(crowdPlanProblems(near).join('\n')).toMatch(/stand 1 .* within 3 m of the player/);
  });
  it('spawnCrowdTask stands at the stand\'s own teleloc, VERBATIM, with no terrain read (an interior has none), and each object lands on its spot', async () => {
    const s = excSmall();
    const srv = new FakeServer({ noTerrain: true }, s.teleport); // a ring plan would throw "no terrain height"; stands never ask
    const r = await spawnCrowdTask(srv.page, s, opts(srv));
    expect(r).toMatchObject({ planned: 3, spawned: 3 });
    const tele = srv.commands.filter((c) => c.startsWith('@teleloc'));
    expect(tele).toEqual([...s.population.spawn![0].stands!.map((st) => st.teleloc), s.teleport]);
    for (const p of planSpawns(s)) expect(dyn(srv).some((o) => Math.hypot(o.x - p.wx, o.z - p.wz) < 0.05), `spot ${p.index}`).toBe(true);
    expect(srv.trace.some((t) => t.includes('terrainCollision'))).toBe(false);
  });
  it('a ring plan on a world with no terrain still fails the old way (the stands path did not loosen it)', async () => {
    const s = small();
    const srv = new FakeServer({ noTerrain: true }, s.teleport);
    await expect(spawnCrowdTask(srv.page, s, opts(srv))).rejects.toThrow(/no terrain height at the stand point/);
  });
});

describe('crowdId: one ledger for every variant at a location', () => {
  const variant = (n: number): PerfScenario => {
    const s = excSmall(); s.name = `exc-small-n${n}`;
    s.population.spawn![0].stands = s.population.spawn![0].stands!.slice(0, n);
    s.population.expect = { radiusM: 40, byWcid: { '1008454': n }, tolerancePct: 10 };
    return s;
  };
  it('the ledger is named by the crowdId (not the scenario), and defaults to the scenario name without one', () => {
    expect(ledgerNameOf(excSmall())).toBe('exc-small-crowd');
    expect(ledgerNameOf(small())).toBe('crowd-npcs');
  });
  it('growing the crowd from 2 to 3 (two variants, one ledger) spawns only the missing one and leaves the first two objects as they were', async () => {
    const a = variant(2), b = variant(3);
    const srv = new FakeServer({}, a.teleport);
    await spawnCrowdTask(srv.page, a, opts(srv));
    const first = dyn(srv).map((o) => o.guid).sort();
    expect(first).toHaveLength(2);
    expect(readLedger('exc-small-crowd', ledgerDir).map((e) => e.guid).sort()).toEqual(first);
    expect(existsSync(ledgerPath('exc-small-n2', ledgerDir))).toBe(false);
    const mark = srv.commands.length;
    const r = await spawnCrowdTask(srv.page, b, opts(srv));
    expect(r).toMatchObject({ planned: 3, already: 2, spawned: 1 });
    expect(srv.commands.slice(mark).filter((c) => c.startsWith('@createliveops'))).toHaveLength(1);
    expect(dyn(srv)).toHaveLength(3);
    expect(first.every((g) => dyn(srv).some((o) => o.guid === g))).toBe(true);
    expect(readLedger('exc-small-crowd', ledgerDir)).toHaveLength(3);
  });
  it('a natural creature of the crowd\'s own wcid in the area is not the crowd: it fills no spot, is not counted extra, and survives the cleanup', async () => {
    const s = variant(3);
    const o = scenarioOrigin(s);
    // a natural Gigas standing right on the second spot: without a crowdId it would be taken for the crowd member there
    const spots = planSpawns(s);
    const natural: FakeObj = { guid: 0x80004444, wcid: 1008454, x: spots[1].wx + 0.5, z: spots[1].wz };
    const srv = new FakeServer({ statics: [] }, s.teleport);
    srv.objects.push(natural);
    const r = await spawnCrowdTask(srv.page, s, opts(srv));
    expect(r).toMatchObject({ planned: 3, already: 0, spawned: 3 });
    expect(dyn(srv)).toHaveLength(4);
    expect(readLedger('exc-small-crowd', ledgerDir).map((e) => e.guid)).not.toContain(natural.guid);
    expect(crowdScope(s, srv.objects, readLedger('exc-small-crowd', ledgerDir)).map((x) => x.guid)).not.toContain(natural.guid);
    // the old behaviour, for contrast: with no crowdId the natural creature counts as present and one spawn fewer is made
    const plain = variant(3); delete plain.population.crowdId; plain.name = 'exc-small-plain';
    const srv2 = new FakeServer({}, plain.teleport); srv2.objects.push({ ...natural });
    const r2 = await spawnCrowdTask(srv2.page, plain, opts(srv2)).catch((e: Error) => e);
    expect(r2 instanceof Error ? 'threw' : (r2 as { spawned: number }).spawned).not.toBe(3);
    // cleanup removes the ledger's guids and only those
    const c = await cleanupCrowdTask(srv.page, s, opts(srv));
    expect(c).toMatchObject({ removed: 3, remaining: 0 });
    expect(dyn(srv).map((x) => x.guid)).toEqual([natural.guid]);
    void o;
  });
  it('the cleanup of ANY variant removes the whole shared crowd', async () => {
    const small2 = variant(2), big = variant(3);
    const srv = new FakeServer({}, big.teleport);
    await spawnCrowdTask(srv.page, big, opts(srv));
    const c = await cleanupCrowdTask(srv.page, small2, opts(srv));
    expect(c.removed).toBe(3);
    expect(dyn(srv)).toHaveLength(0);
    expect(readLedger('exc-small-crowd', ledgerDir)).toEqual([]);
  });
  it('a scenario with a crowdId and no spawn (N=0) spawns nothing and sends no command', async () => {
    const s = variant(2); delete s.population.spawn; s.population.expect = { radiusM: 40, byWcid: { '1008454': 0 }, tolerancePct: 10 };
    const srv = new FakeServer({}, s.teleport);
    expect(await spawnCrowdTask(srv.page, s, opts(srv))).toEqual({ planned: 0, already: 0, spawned: 0, ms: 0 });
    expect(srv.commands).toEqual([]);
  });
});

describe('the stationarity gate (judgeStationarity, snapshotCrowdTask)', () => {
  const m = (guid: number, x: number, z: number, wcid = 7) => ({ guid, wcid, x, z });
  const snap = (members: ReturnType<typeof m>[]): CrowdSnapshot => ({ members, posHash: members.map((x) => `${x.guid}:${Math.round(x.x)}`).join(',') });
  it('the same members within the tolerance are stationary; the verdict carries counts, the hashes and the largest move', () => {
    const a = snap([m(1, 100, 100), m(2, 110, 100)]);
    const b = snap([m(1, 100.2, 100), m(2, 110, 100.3)]);
    const v = judgeStationarity(a, b);
    expect(v).toMatchObject({ stationary: true, startCount: 2, endCount: 2, moved: [], missing: [], added: [], reasons: [] });
    expect(v.maxMoveM).toBeCloseTo(0.3, 9);
    expect(STATIONARY_TOL_M).toBe(0.5);
  });
  it('a member that moved more than the tolerance makes the run not stationary and is named with its distance', () => {
    const v = judgeStationarity(snap([m(1, 100, 100), m(2, 110, 100)]), snap([m(1, 100, 100), m(2, 110.6, 100)]));
    expect(v.stationary).toBe(false);
    expect(v.moved).toEqual([{ guid: 2, wcid: 7, distM: expect.closeTo(0.6, 9) }]);
    expect(v.reasons[0]).toMatch(/1 member\(s\) moved more than 0\.5 m \(largest 0\.60 m, guid 0x2\)/);
  });
  it('the tolerance is exact: 0.5 m is still, 0.51 m is moved', () => {
    expect(judgeStationarity(snap([m(1, 0, 0)]), snap([m(1, 0.5, 0)])).stationary).toBe(true);
    expect(judgeStationarity(snap([m(1, 0, 0)]), snap([m(1, 0.51, 0)])).stationary).toBe(false);
  });
  it('a member gone, one that appeared, and an empty start each make the run not stationary', () => {
    const a = snap([m(1, 0, 0), m(2, 5, 0)]);
    expect(judgeStationarity(a, snap([m(1, 0, 0)]))).toMatchObject({ stationary: false, missing: [2] });
    expect(judgeStationarity(a, snap([m(1, 0, 0), m(2, 5, 0), m(3, 9, 9)]))).toMatchObject({ stationary: false, added: [3] });
    const e = judgeStationarity(snap([]), snap([]));
    expect(e.stationary).toBe(false);
    expect(e.reasons[0]).toMatch(/empty at the start/);
  });
  it('a half-metre rounding flip of the position hash is NOT movement (the verdict is the displacement, the hash is only reported)', () => {
    const a = snap([m(1, 100.49, 0)]), b = snap([m(1, 100.51, 0)]);
    expect(a.posHash).not.toBe(b.posHash);
    const v = judgeStationarity(a, b);
    expect([v.stationary, v.hashesEqual]).toEqual([true, false]);
  });
  it('snapshotCrowdTask reads only the ledger\'s members (a same-wcid creature that is not in the ledger is not in it), and null for a scenario with no spawn', async () => {
    const s = excSmall();
    const srv = new FakeServer({}, s.teleport);
    await spawnCrowdTask(srv.page, s, opts(srv));
    const spots = planSpawns(s);
    srv.objects.push({ guid: 0x80004445, wcid: 1008454, x: spots[0].wx + 1, z: spots[0].wz });
    const snapNow = (await snapshotCrowdTask(srv.page, s, { ledgerDir }))!;
    expect(snapNow.members).toHaveLength(3);
    expect(snapNow.members.map((x) => x.guid)).not.toContain(0x80004445);
    const none = excSmall(); delete none.population.spawn;
    expect(await snapshotCrowdTask(srv.page, none, { ledgerDir })).toBeNull();
    // the live crowd, judged against itself later: unchanged is stationary, a creature that walked 2 m is not
    const later = (await snapshotCrowdTask(srv.page, s, { ledgerDir }))!;
    expect(judgeStationarity(snapNow, later).stationary).toBe(true);
    dyn(srv).find((o) => o.guid === snapNow.members[0].guid)!.x += 2;
    const walked = (await snapshotCrowdTask(srv.page, s, { ledgerDir }))!;
    expect(judgeStationarity(snapNow, walked)).toMatchObject({ stationary: false, moved: [expect.objectContaining({ guid: snapNow.members[0].guid })] });
    void crowdSnapshotOf; void ownRealmFree;
  });
});

describe('the generated crowd scenarios (tools/gen-crowd-scenarios.ts): the nested plan and what the spawn step receives', () => {
  const all = (): Map<string, PerfScenario> => new Map(buildCrowdScenarios().map((s) => [s.name, s]));
  const spotKey = (p: ReturnType<typeof planSpawns>[number]): string => `${p.wcid}|${p.stand?.teleloc}|${p.stand?.heading}|${p.wx.toFixed(6)}|${p.wz.toFixed(6)}`;
  it('the N=40 plan\'s first 20 spots ARE the N=20 plan (same wcid, same stand, same spot, same order), at both locations', () => {
    const m = all();
    for (const [n20, n40] of [['crowd-ml-n20-day', 'crowd-ml-n40-day'], ['crowd-ml-n20-night', 'crowd-ml-n40-night'], ['crowd-exc-n20', 'crowd-exc-n40']]) {
      const p20 = planSpawns(m.get(n20)!), p40 = planSpawns(m.get(n40)!);
      expect(p20, n20).toHaveLength(20);
      expect(p40, n40).toHaveLength(40);
      expect(p40.slice(0, 20).map(spotKey), n40).toEqual(p20.map(spotKey));
    }
  });
  it('the nested plan holds across the day and night variants too (one crowd serves both), and no spot repeats', () => {
    const m = all();
    expect(planSpawns(m.get('crowd-ml-n40-night')!).map(spotKey)).toEqual(planSpawns(m.get('crowd-ml-n40-day')!).map(spotKey));
    for (const n of ['crowd-ml-n40-day', 'crowd-exc-n40']) {
      const keys = planSpawns(m.get(n)!).map(spotKey);
      expect(new Set(keys).size).toBe(40);
    }
  });
  it('growing a live crowd 20 -> 40 creates exactly the 20 new stands and keeps the first 20 guids (ML ring, fake ACE)', async () => {
    const m = all();
    const a = m.get('crowd-ml-n20-day')!, b = m.get('crowd-ml-n40-day')!;
    const srv = new FakeServer({}, a.teleport);
    await spawnCrowdTask(srv.page, a, opts(srv));
    const first = dyn(srv).map((o) => o.guid).sort();
    expect(first).toHaveLength(20);
    const mark = srv.commands.length;
    const r = await spawnCrowdTask(srv.page, b, opts(srv));
    expect(r).toMatchObject({ planned: 40, already: 20, spawned: 20 });
    const sentStands = srv.commands.slice(mark).filter((c) => c.startsWith('@teleloc')).slice(0, -1);
    expect(sentStands).toEqual(b.population.spawn![0].stands!.slice(20).map((st) => st.teleloc));
    expect(first.every((g) => dyn(srv).some((o) => o.guid === g))).toBe(true);
    expect(readLedger(CROWD_ML_ID, ledgerDir)).toHaveLength(40);
    for (const p of planSpawns(b)) expect(dyn(srv).some((o) => Math.hypot(o.x - p.wx, o.z - p.wz) < 0.05), `spot ${p.index}`).toBe(true);
  });
  it('the ML ring: every spot is 15 m from the centre, facing in; the first spots are the ones the spawncheck recorded (54.5,115.5), (56.85,115.32)', () => {
    const s = all().get('crowd-ml-n40-day')!;
    const o = scenarioOrigin(s);
    const spots = planSpawns(s);
    for (const p of spots) expect(Math.hypot(p.eastM, p.northM), `${p.index}`).toBeCloseTo(15, 1);
    const local = (p: (typeof spots)[number]) => [Math.round((p.wx - 0x1F * 192) * 100) / 100, Math.round((p.wz - 0xB5 * 192) * 100) / 100];
    expect(local(spots[0])).toEqual([54.5, 115.5]);           // ring point 0 (north)
    const p1 = local(spots.find((p) => p.stand!.heading === 189)!);
    expect(p1[0]).toBeCloseTo(56.85, 1); expect(p1[1]).toBeCloseTo(115.32, 1); // ring point 1 (9 degrees): the odd points come after the 20 even ones
    expect(spots.findIndex((p) => p.stand!.heading === 189)).toBe(20);
    expect(o.wx).toBeCloseTo(0x1F * 192 + 54.5, 6);
  });
  it('the excavation spots are the recorded corridor spots: every one within 0.26 m of a recorded row/column point, all 40 distinct, 33 exact', () => {
    const s = all().get('crowd-exc-n40')!;
    const rows = [...Array.from({ length: 13 }, (_, k) => -546 + 2 * k)];
    const rec = [...rows.flatMap((y) => [18, 20, 22].map((x) => [x, y])), [20, -520]];
    const spots = planSpawns(s).map((p) => [Math.round((p.wx - 2 * 192) * 100) / 100, Math.round((p.wz - 0xE7 * 192) * 100) / 100]);
    const used = new Set<string>();
    let exact = 0;
    for (const [x, y] of spots) {
      const best = rec.map(([rx, ry]) => ({ k: `${rx},${ry}`, d: Math.hypot(x - rx, y - ry) })).sort((a, b) => a.d - b.d)[0];
      expect(best.d, `${x},${y}`).toBeLessThanOrEqual(0.26);
      if (best.d < 1e-9) exact++;
      used.add(best.k);
    }
    expect(used.size).toBe(40);
    expect(exact).toBe(33);
  });
  it('every excavation stand carries a cell the recorded rows say is right: a stand between two rows of one cell is in that cell', () => {
    for (const st of excStands()) {
      const t = parseTeleport(st.teleloc);
      expect(t.cell >>> 16).toBe(0x02E7);
      expect(indoorCellAt(t.y).cell).toBe(t.cell);
    }
    expect(excStands().filter((s) => !s.certain)).toHaveLength(7); // rows -540, -530 (3 each) and the centre spot: the assumed-grid stands, named so they can be checked live
    expect(mlStands()).toHaveLength(40);
    expect(CROWD_WCID).toBe(1008454);
  });
});

describe('ml-fight-replay (perf-lab/scenarios/ml-fight-replay.json): the 49-creature plan through spawnCrowdTask', () => {
  const replay = (): PerfScenario => loadScenario('ml-fight-replay');
  const capture = (): PerfScenario => loadScenario('ml-fight');
  it('creates 49 objects with the capture\'s wcid counts, each on the spot the plan puts it, and reads no terrain (the stands carry their own heights)', async () => {
    const s = replay();
    const srv = new FakeServer({ noTerrain: true }, s.teleport);
    const r = await spawnCrowdTask(srv.page, s, opts(srv));
    expect(r).toMatchObject({ planned: 49, already: 0, spawned: 49 });
    const made = dyn(srv);
    expect(made).toHaveLength(49);
    const counts: Record<string, number> = {};
    for (const o of made) counts[String(o.wcid)] = (counts[String(o.wcid)] ?? 0) + 1;
    expect(counts).toEqual(capture().population.expect!.byWcid);
    // every planned spot is filled by an object of ITS wcid, and no object is claimed twice
    const taken = new Set<number>();
    for (const p of planSpawns(s)) {
      const i = made.findIndex((o, k) => !taken.has(k) && o.wcid === p.wcid && Math.hypot(o.x - p.wx, o.z - p.wz) < 0.05);
      expect(i, `wcid ${p.wcid} spot ${p.index} at ${p.wx.toFixed(2)},${p.wz.toFixed(2)}`).toBeGreaterThanOrEqual(0);
      taken.add(i);
    }
    expect(taken.size).toBe(49);
    expect(srv.trace.some((t) => t.includes('terrainCollision'))).toBe(false);
    // the character stood at each stand's own teleloc, verbatim, in plan order, and went back to the scenario position
    const tele = srv.commands.filter((c) => c.startsWith('@teleloc'));
    expect(tele).toEqual([...s.population.spawn!.flatMap((e) => e.stands!.map((st) => st.teleloc)), s.teleport]);
    expect(srv.commands.filter((c) => c.startsWith('@createliveops'))).toHaveLength(49);
    // the ledger is the replay's own (crowdId), not the scenario-name or the crowd-ml one
    expect(readLedger('ml-fight-replay', ledgerDir)).toHaveLength(49);
    expect(existsSync(ledgerPath('crowd-ml', ledgerDir))).toBe(false);
  });
  it("a server that creates nothing is refused: the spawn step throws instead of reporting a crowd that is not there", async () => {
    const s = replay();
    // the fake server ignores every create: 0 of 49 confirm
    const none = new FakeServer({ noTerrain: true, ignoreCreate: true }, s.teleport);
    await expect(spawnCrowdTask(none.page, s, opts(none))).rejects.toThrow(CrowdSpawnError);
    expect(dyn(none)).toHaveLength(0);
  });
});
