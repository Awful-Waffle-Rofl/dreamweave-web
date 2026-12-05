/**
 * perf-lab crowd spawning (tools/lib/crowd-spawn.ts, population.spawn in tools/lib/perf-scenario.ts, perf-lab/scenarios/crowd-npcs.json). No browser, no server:
 * a fake ACE + client (FakeServer) answers the page strings the tools send. Its placement rule is ACE's, written out independently of the tool under test:
 * `@createliveops` puts a Creature 5 m in front of the player by Position.InFrontOf (heading = atan2(2 qw qz, 1 - 2 qz^2), dx = -sin(heading) d,
 * dy = cos(heading) d; ACE.Entity/Position.cs:117), so a spot is only filled when the tool stood in the right place facing the right way.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SCENARIO_DIR, loadScenario, parseTeleport, readPinsJs, serializeScenario, validateScenario, type PerfPage, type PerfScenario, type SpawnEntry,
} from '../tools/lib/perf-scenario.ts';
import { readPopulationJs } from '../tools/lib/population.ts';
import {
  CLEANUP_MARGIN_M, CrowdSpawnError, DEFAULT_LIFESPAN_S, MIN_SPOT_SEPARATION_M, SPAWN_FRONT_M, cleanupCrowdIfAny, cleanupCrowdTask, crowdRadiusM, crowdWcids, expectWithoutSpawn,
  planShortfall, planSpawns, scenarioOrigin, selectCrowdGuids, spawnCommand, spawnCrowdTask, standPoint, unit, worldToCell,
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
    if (js === readPinsJs()) return { position: this.playerCell ? { cellId: this.playerCell, x: this.playerX, y: this.playerY } : null };
    if (js === readPopulationJs()) return { center: this.playerCell ? { x: this.playerWorld.wx, z: this.playerWorld.wz } : null, objects: this.objects.map((o) => ({ ...o })) };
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
    if (ident) { this.appraised = Number(ident[1]); return undefined; }
    if (js.includes("admin('@delete')")) {
      if (this.appraised !== null) { this.deletes.push(this.appraised); this.objects = this.objects.filter((o) => o.guid !== this.appraised); }
      return undefined;
    }
    if (js.includes('hudState.target = null')) { this.appraised = null; return undefined; }
    throw new Error(`FakeServer: unhandled page string ${js.slice(0, 120)}`);
  }
}
const opts = (srv: FakeServer) => ({ now: () => srv.clock, pollMs: 100, log: () => undefined });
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

describe('cleanup', () => {
  const sc = small();
  const o = scenarioOrigin(sc);
  const R = crowdRadiusM(sc);
  it('selects only dynamic objects of the spawned wcids within the crowd radius of the SCENARIO position', () => {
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
  it('removes the spawned crowd through @delete after an appraisal and leaves every other object alone', async () => {
    const srv = at(sc);
    await spawnCrowdTask(srv.page, sc, opts(srv));
    const keep: FakeObj[] = [
      { guid: 0x80009001, wcid: 7, x: o.wx - 12, z: o.wz },               // a different dynamic wcid
      { guid: 0x7a009002, wcid: 31959, x: o.wx - 12, z: o.wz + 1 },       // world content, same wcid
      { guid: 0x80009003, wcid: 31959, x: o.wx + R + 30, z: o.wz },       // far outside the crowd radius
    ];
    srv.objects.push(...keep);
    const r = await cleanupCrowdTask(srv.page, sc, { log: () => undefined });
    expect(r).toMatchObject({ removed: 5, remaining: 0 });
    expect(srv.deletes).toHaveLength(5);
    expect(srv.objects.map((x) => x.guid).sort()).toEqual(keep.map((x) => x.guid).sort());
  });
  it('teleports back to the scenario first when the player is somewhere else (a run that died part-way)', async () => {
    const srv = at(sc);
    await spawnCrowdTask(srv.page, sc, opts(srv));
    srv.commands.length = 0;
    await srv.page.evaluate(`window.acDebug.sendChat(${JSON.stringify('@teleloc 0xA9B30012 [120 120 94] 1 0 0 0')})`);
    await srv.page.waitForTimeout(100);
    srv.commands.length = 0;
    const r = await cleanupCrowdTask(srv.page, sc, { log: () => undefined, now: () => srv.clock, pollMs: 100 });
    expect(srv.commands[0]).toBe(sc.teleport);
    expect(r.remaining).toBe(0);
  });
  it('reports what it could not remove instead of throwing, and cleanupCrowdIfAny honours PERF_CROWD_KEEP and never throws', async () => {
    const srv = at(sc);
    await spawnCrowdTask(srv.page, sc, opts(srv));
    const stubborn = { evaluate: async (js: string) => (js.includes("admin('@delete')") ? undefined : srv.page.evaluate(js)), waitForTimeout: srv.page.waitForTimeout };
    const r = await cleanupCrowdTask(stubborn, sc, { log: () => undefined, passes: 1 });
    expect(r.removed).toBe(0);
    expect(r.remaining).toBe(5);
    const logs: string[] = [];
    expect(await cleanupCrowdIfAny(srv.page, sc, (m) => logs.push(m), { PERF_CROWD_KEEP: '1' })).toBeNull();
    expect(dyn(srv)).toHaveLength(5);
    expect(logs.join('\n')).toMatch(/PERF_CROWD_KEEP=1/);
    const boom = { evaluate: async () => { throw new Error('page closed'); }, waitForTimeout: async () => undefined };
    expect(await cleanupCrowdIfAny(boom, sc, (m) => logs.push(m), {})).toBeNull();
    expect(logs.join('\n')).toMatch(/the cleanup failed \(page closed\)/);
    const plain = clone(sc); delete plain.population.spawn;
    expect(await cleanupCrowdIfAny(boom, plain, () => undefined, {})).toBeNull();
  });
});
