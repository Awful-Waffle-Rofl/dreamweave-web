/**
 * perf-lab realm-baked scenarios (tools/lib/realm-scenes.ts plan and SQL, tools/lib/realm-scenes-db.ts apply, tools/gen-realm-scenes.ts, tools/lib/perf-terrain.ts, the twelve
 * perf-lab/scenarios/*-realm.json files). No browser, no server, no database: the apply is driven against a fake `mysql` runner and a fake spawn.
 */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SQL_OUT, SHIPPING_CONTENT_DIRS, bakedFiles, plansFrom, realCliDeps, runCli, sqlOutProblem, tableLines, type CliDeps } from '../tools/gen-realm-scenes.ts';
import {
  CREATURE_WEENIE_TYPE, GUID_BLOCK_OFFSET, GUID_BLOCK_SIZE, REALM_RANGE, REALM_SCENES, STATEFUL_WEENIE_TYPES, allGuids, bakeSpots, bakedName, bakedScenario, bandBase, guidBlockEnd, guidBlockStart, guidProblems,
  guidsInRanges, isStatefulWeenieType, parseGuidRegistryRow, planRealms, realmCopy, realmSql, tableProblems, type RealmSceneDef,
} from '../tools/lib/realm-scenes.ts';
import { RealmDbError, applyRealmScenes, clientOptionFile, mysqlRunner, parseAceConfig, preflight, readWorldDbConfig, worldDbConfigFrom, type SqlRunner, type WorldDbConfig } from '../tools/lib/realm-scenes-db.ts';
import { TERRAIN_HEIGHTS, groundZAt, hasTerrain } from '../tools/lib/perf-terrain.ts';
import { terrainMismatches } from '../tools/check-perf-terrain.ts';
import { groundZ } from '../tools/lib/ml-fight-terrain.ts';
import { cmdScene } from '../tools/perf-scenario.ts';
import { SCENARIO_DIR, loadScenario, loadSet, needsLocalOnly, parseScenario, parseTeleport, sceneFlagFor, serializeScenario, validateScenario, type PerfScenario } from '../tools/lib/perf-scenario.ts';
import { hasCrowd, hasFixedCrowd, planSpawns, worldToCell } from '../tools/lib/crowd-spawn.ts';
import { restorable } from '../tools/perf-crowd-restore.ts';

const load = (n: string): PerfScenario => loadScenario(n);
const plans = () => planRealms(load);
const SQL = (): string => realmSql(plans());
const hexLb = (n: number): string => `0x${n.toString(16).toUpperCase().padStart(4, '0')}`;

describe('the table', () => {
  it('sits in the documented range above the density (100-115) and particle sweep (120-128) realms, one id and one source per row', () => {
    expect(REALM_RANGE.first).toBeGreaterThan(128);
    expect(tableProblems()).toEqual([]);
    expect(REALM_SCENES.map((d) => d.realm)).toEqual([130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141]);
    expect(REALM_SCENES.every((d) => d.realm >= REALM_RANGE.first && d.realm <= REALM_RANGE.last)).toBe(true);
  });
  it('refuses an id below the range, past it, or used twice, and a source listed twice', () => {
    expect(tableProblems([{ source: 'a', realm: 128 }])[0]).toMatch(/outside the perf scenario range/);
    expect(tableProblems([{ source: 'a', realm: 200 }])[0]).toMatch(/outside the perf scenario range/);
    expect(tableProblems([{ source: 'a', realm: 130 }, { source: 'b', realm: 130 }]).join()).toMatch(/used twice/);
    expect(tableProblems([{ source: 'a', realm: 130 }, { source: 'a', realm: 131 }]).join()).toMatch(/listed twice/);
    expect(() => planRealms(load, [{ source: 'crowd-npcs', realm: 100 }])).toThrow(/outside the perf scenario range/);
  });
  it('every source is a committed spawn scenario and every baked twin is committed, byte for byte what the generator makes', () => {
    const files = bakedFiles();
    expect([...files.keys()]).toEqual(REALM_SCENES.map((d) => bakedName(d.source)));
    for (const d of REALM_SCENES) {
      expect(load(d.source).population.spawn?.length, d.source).toBeGreaterThan(0);
      const name = bakedName(d.source);
      expect(readFileSync(join(SCENARIO_DIR, `${name}.json`), 'utf8'), name).toBe(files.get(name));
    }
  });
});

describe('the plan is deterministic', () => {
  it('two plans of the same scenarios, and two SQL texts, are identical', () => {
    expect(JSON.stringify(plans())).toBe(JSON.stringify(plans()));
    expect(SQL()).toBe(SQL());
    expect([...bakedFiles().values()]).toEqual([...bakedFiles().values()]);
  });
  it('a row appended to the table changes no earlier realm: its guids, its spots and its SQL are the same', () => {
    const extra: RealmSceneDef[] = [...REALM_SCENES, { source: 'crowd-ml-n40-day-again', realm: 150 }];
    const loadAgain = (n: string): PerfScenario => (n === 'crowd-ml-n40-day-again' ? { ...load('crowd-ml-n40-day'), name: n } : load(n));
    const a = planRealms(load), b = planRealms(loadAgain, extra);
    for (let i = 0; i < a.length; i++) expect(JSON.stringify(b[i])).toBe(JSON.stringify(a[i]));
    // ... and the new row's guids continue after every earlier guid of its landblock instead of reusing one
    expect(Math.min(...b[b.length - 1]!.guids)).toBeGreaterThan(Math.max(...a.filter((p) => p.spots[0]!.landblock === 0x1fb5).flatMap((p) => p.guids)));
  });
});

describe('spots: where each object stands', () => {
  it('crowd-ml-n20-day: the first stand is on the 15 m ring due north of the centre, facing in, on flat ground (pinned from the ring formula, not from the generator)', () => {
    const s = load('crowd-ml-n20-day');
    const spots = bakeSpots(s);
    expect(spots).toHaveLength(20);
    // centre (54.5, 100.5), ring 15 m, bearing 0: spot (54.5, 115.5); outdoor cell index = floor(54.5/24) * 8 + floor(115.5/24) + 1 = 21 = 0x15; flat 90 m ground + 5 mm
    expect(spots[0]).toMatchObject({ wcid: 1008454, landblock: 0x1fb5, cell: 0x1fb50015, x: 54.5, y: 115.5, z: 90.005, heading: 180, eastM: 0, northM: 15 });
  });
  it('crowd-exc-n20: the first stand is the corridor spot (18, -546) in cell 0x0291 at the stand height, facing the way the stand faced', () => {
    const spots = bakeSpots(load('crowd-exc-n20'));
    expect(spots[0]).toMatchObject({ landblock: 0x02e7, cell: 0x02e70291, x: 18, y: -546, z: 18.01, heading: 180, eastM: 8, northM: 4 });
    // every corridor cell is one the corridor table knows, and every spot keeps the stand height
    for (const p of spots) { expect([0x02e70291, 0x02e7028d, 0x02e7028c, 0x02e7028b]).toContain(p.cell); expect(p.z).toBe(18.01); }
  });
  it('every spot is exactly where the spawn plan puts the object (world metres), whatever the scenario', () => {
    for (const d of REALM_SCENES) {
      const s = load(d.source);
      const o = parseTeleport(s.teleport);
      const bx0 = o.cell >>> 24, by0 = (o.cell >>> 16) & 0xff;
      const plan = planSpawns(s), spots = bakeSpots(s);
      expect(spots.length, d.source).toBe(plan.length);
      spots.forEach((p, i) => {
        expect(p.eastM, d.source).toBeCloseTo(plan[i]!.eastM, 3);
        expect(p.northM, d.source).toBeCloseTo(plan[i]!.northM, 3);
        expect(p.wcid).toBe(plan[i]!.wcid);
        const indoor = (o.cell & 0xffff) >= 0x100;
        const wx = indoor ? bx0 * 192 + p.x : (p.landblock >> 8) * 192 + p.x, wz = indoor ? by0 * 192 + p.y : (p.landblock & 0xff) * 192 + p.y;
        expect(wx, d.source).toBeCloseTo(plan[i]!.wx, 2);
        expect(wz, d.source).toBeCloseTo(plan[i]!.wz, 2);
      });
    }
  });
  it('an outdoor object stands on the ground table 5 mm above the surface of ITS OWN landblock, in the outdoor cell its position names', () => {
    for (const n of ['crowd-npcs', 'autoplay-fight', 'crowd-ml-n40-night', 'ml-fight-replay-x2']) {
      for (const p of bakeSpots(load(n))) {
        expect(hasTerrain(p.landblock), n).toBe(true);
        expect(Math.abs(p.z - (groundZAt(p.landblock, p.x, p.y) + 0.005)), n).toBeLessThanOrEqual(0.0006); // z is rounded to the millimetre
        expect(p.cell >>> 16, n).toBe(p.landblock);
        expect(p.x).toBeGreaterThanOrEqual(0); expect(p.x).toBeLessThan(192); expect(p.y).toBeGreaterThanOrEqual(0); expect(p.y).toBeLessThan(192);
        const c = worldToCell((p.landblock >> 8) * 192 + p.x, (p.landblock & 0xff) * 192 + p.y);
        expect(c.cell, n).toBe(p.cell);
      }
    }
  });
  it('crowd-npcs reaches across the landblock edge and the objects there take the neighbour\'s ground, not the spot landblock\'s', () => {
    const spots = bakeSpots(load('crowd-npcs'));
    const lbs = [...new Set(spots.map((p) => p.landblock))].sort();
    expect(lbs).toEqual([0xa9b2, 0xa9b3]);
    const south = spots.find((p) => p.landblock === 0xa9b2)!;
    expect(Math.abs(south.z - (groundZAt(0xa9b2, south.x, south.y) + 0.005))).toBeLessThanOrEqual(0.0006);
    expect(south.z).not.toBeCloseTo(groundZAt(0xa9b3, south.x, south.y) + 0.005, 1);
  });
  it('the ground table reproduces the values its sources documented: 0xA9B3 at the crowd-npcs spot is 94 (the dat height the scenario records), 0x15B3 at the capture is 20.283, and 0x15B3 agrees with the older table everywhere on a grid', () => {
    expect(groundZAt(0xa9b3, 48, 30)).toBe(94);
    expect(groundZAt(0x15b3, 131.68, 140.6)).toBeCloseTo(20.283, 3);
    for (let x = 0; x <= 192; x += 7.3) for (let y = 0; y <= 192; y += 6.1) expect(groundZAt(0x15b3, x, y)).toBeCloseTo(groundZ(x, y), 9);
    expect(() => groundZAt(0x1234, 1, 1)).toThrow(/no terrain table/);
  });
  it('the terrain check against the dats names every vertex that differs and passes a table that equals them', () => {
    const lb = 0x15b3, table = TERRAIN_HEIGHTS[lb]!;
    expect(terrainMismatches({ [lb]: table }, () => table)).toEqual([]);
    const off = [...table]; off[40] = table[40]! + 2; off[80] = table[80]! - 0.5;
    expect(terrainMismatches({ [lb]: table }, () => off)).toEqual([{ landblock: lb, vertex: 40, table: table[40], dat: off[40] }, { landblock: lb, vertex: 80, table: table[80], dat: off[80] }]);
    expect(terrainMismatches({ [lb]: table }, () => table.slice(0, 80)).map((m) => m.vertex)).toEqual([80]);
  });
  it('a scenario with nothing to spawn, a ring indoors, or an object on a landblock without a ground table is refused loudly', () => {
    expect(() => bakeSpots(load('ml-fight'))).toThrow(/nothing to bake/);
    const far: PerfScenario = { ...load('crowd-npcs'), teleport: '@teleloc 0x12340012 [48 30 94] 1 0 0 0' };
    expect(() => bakeSpots(far)).toThrow(/no ground table/);
    const ring: PerfScenario = { ...load('crowd-npcs'), teleport: '@teleloc 0x02E70285 [10 -550 18.01] 1 0 0 0' };
    expect(() => bakeSpots(ring)).toThrow(/only explicit stands/);
  });
});

describe('guids', () => {
  it('every guid is in the perf block (0xC00-0xDFF) of the static band of the landblock its object stands on, never twice', () => {
    expect(guidProblems(plans())).toEqual([]);
    for (const p of plans()) p.spots.forEach((sp, i) => {
      const g = p.guids[i]!;
      expect(g >>> 12, p.def.source).toBe(0x70000 + sp.landblock);
      expect((g & 0xfff) >= GUID_BLOCK_OFFSET && (g & 0xfff) < GUID_BLOCK_OFFSET + GUID_BLOCK_SIZE).toBe(true);
      expect(g).toBeGreaterThanOrEqual(guidBlockStart(sp.landblock)); expect(g).toBeLessThanOrEqual(guidBlockEnd(sp.landblock));
    });
    const all = allGuids(plans());
    expect(new Set(all).size).toBe(all.length);
    expect(bandBase(0x15b3)).toBe(0x715b3000);
    expect(bandBase(0xa9b3)).toBe(0x7a9b3000);
  });
  it('they never touch a registered or occupied range: the density block, realm 1\'s top slots, and the three ACE envelope reservations (checked by their slot bands, as the registry README says to)', () => {
    const density: [number, number] = [0x715b33c8, 0x715b37ff];
    const realm1Top: [number, number] = [0x715b3f9f, 0x715b3faf];
    for (const g of allGuids(plans())) {
      expect(g < density[0] || g > density[1]).toBe(true);
      expect(g < realm1Top[0] || g > realm1Top[1]).toBe(true);
    }
    // the three envelope rows (text shortened from Content/wcid-registry.d), whose spans cover the perf bands but whose declared slot bands (low 12 bits) do not
    const rows = [
      'guid\t0x70068F20\t0x72BB5F9B\t1\tbluespire-town\tslot band (0xF20-0xF9B per landblock)\tactive\tNOT a dense range: the unit takes only the SLOT BAND 0xF20-0xF9B inside each landblock',
      'guid\t0x70DB8FAD\t0x72EC0FAF\t1\tmarae-lassel-bestiary\tbestiary\tactive\tNOT a dense range: the unit takes only the SLOT BAND 0xFA6-0xFAF inside each landblock',
      'guid\t0x714B5F00\t0x72CB5F04\t1\tmarae-lassel-realm\tdoors\tactive\tNOT a dense contiguous range: low guids 0xF00-0xF1F in each of those six landblocks',
    ].flatMap((t, i) => parseGuidRegistryRow(t, `env${i}`));
    expect(rows.map((r) => r.slots)).toEqual([[[0xf20, 0xf9b]], [[0xfa6, 0xfaf]], [[0xf00, 0xf1f]]]);
    expect(guidsInRanges(allGuids(plans()), rows)).toEqual([]);
    // and the check is real: a guid IN a slot band inside the span is reported, a dense range reports every guid it spans
    expect(guidsInRanges([0x715b3f20, 0x715b3c00], rows)).toEqual([[0x715b3f20, 'env0']]);
    const dense = parseGuidRegistryRow('guid\t0x715B3C00\t0x715B3C0F\t1\tx\tn\tactive\tdense', 'dense');
    expect(guidsInRanges([0x715b3c00, 0x715b3c0f, 0x715b3c10], dense).map((r) => r[0])).toEqual([0x715b3c00, 0x715b3c0f]);
  });
  it('a landblock whose perf block is full is refused, not wrapped', () => {
    const many: PerfScenario = { ...load('crowd-ml-n40-day') };
    const big = (n: number): PerfScenario => ({ ...many, population: { ...many.population, spawn: [{ wcid: 1008454, stands: Array.from({ length: n }, (_, i) => many.population.spawn![0]!.stands![i % 40]!) }] } });
    const defs: RealmSceneDef[] = Array.from({ length: 14 }, (_, i) => ({ source: `big${i}`, realm: 130 + i }));
    expect(() => planRealms(() => big(40), defs)).toThrow(/needs more than the 512 guids/);
    expect(() => planRealms(() => big(40), defs.slice(0, 12))).not.toThrow();
  });
});

describe('the SQL is scoped to the table\'s realms', () => {
  const ids = REALM_SCENES.map((d) => d.realm);
  it('opens one transaction, deletes ONLY the table\'s realm ids (links, instances, rules, realm rows) before anything is inserted, and never truncates, drops or deletes unscoped', () => {
    const sql = SQL();
    const body = sql.split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(body.startsWith('START TRANSACTION;')).toBe(true);
    expect(body.trimEnd().endsWith('COMMIT;')).toBe(true);
    expect(/\b(TRUNCATE|DROP|ALTER|UPDATE)\b/i.test(body)).toBe(false);
    const deletes = body.match(/DELETE FROM[^;]*;/g)!;
    expect(deletes).toHaveLength(4);
    for (const d of deletes) expect(d).toContain(`IN (${ids.join(', ')})`);
    expect(deletes.map((d) => /`(\w+)`/.exec(d)![1])).toEqual(['landblock_instance_link_realm', 'landblock_instance_realm', 'realm_landblock_rule', 'realm']);
    expect(body.lastIndexOf('DELETE FROM')).toBeLessThan(body.indexOf('INSERT INTO'));
  });
  it('every statement that writes names a realm id of the table and no other (the copy SELECTs read realm 0 or 1 only as their SOURCE)', () => {
    const body = SQL().split('\n').filter((l) => !l.startsWith('--')).join('\n');
    const writes = body.split(';').map((s) => s.trim()).filter((s) => /^(INSERT|DELETE)/.test(s));
    // 4 deletes, then per realm: the realm row, the copy, the links and the baked objects, and (a realm-1 copy only) the landblock rules
    expect(writes.length).toBe(4 + REALM_SCENES.length * 4 + plans().filter((p) => p.copy.srcRealm === 1).length);
    // each baked-object INSERT: every row's first column is the realm of its own statement
    for (const m of body.matchAll(/INSERT INTO `landblock_instance_realm` \(`realm_id`, [^)]*\) VALUES\n([^;]*);/g)) {
      const rowRealms = [...m[1]!.matchAll(/^\s*[ ,] \((\d+),/gm)].map((r) => Number(r[1]));
      expect(rowRealms.length).toBeGreaterThan(0);
      expect(new Set(rowRealms).size).toBe(1);
      expect(ids).toContain(rowRealms[0]);
    }
    for (const m of body.matchAll(/INSERT INTO `realm` [^;]*VALUES \((\d+),/g)) expect(ids).toContain(Number(m[1]));
    for (const m of body.matchAll(/INSERT INTO `(?:landblock_instance_realm|landblock_instance_link_realm)`[^;]*\nSELECT (\d+),/g)) expect(ids).toContain(Number(m[1]));
    // no realm id other than the table's appears as a written realm anywhere
    const written = new Set([...body.matchAll(/INSERT INTO `[a-z_]+`[^;]*?(?:SELECT|VALUES \()\s*(\d+)/g)].map((m) => Number(m[1])));
    for (const w of written) expect(ids).toContain(w);
  });
  it('refuses to write an id outside the perf range, even when a plan names one', () => {
    const p = plans();
    const bad = [{ ...p[0]!, def: { source: p[0]!.def.source, realm: 1 } }];
    expect(() => realmSql(bad)).toThrow(/outside the perf scenario range/);
    expect(() => realmSql([{ ...p[0]!, def: { source: p[0]!.def.source, realm: 128 } }])).toThrow(/outside the perf scenario range/);
    expect(() => realmSql([{ ...p[0]!, def: { source: p[0]!.def.source, realm: 200 } }])).toThrow(/outside the perf scenario range/);
  });
  it('one realm row each: a retail scene keeps the strip defaults clear (the landblocks it does not author inherit retail), a realm-1 scene sets both (realm 1 is empty outside its own rows)', () => {
    const body = SQL();
    for (const p of plans()) {
      const bit = p.copy.strip ? 1 : 0;
      expect(body).toContain(`VALUES (${p.def.realm}, 1, 'Perf Scene ${p.def.source}', NULL, b'${bit}', b'${bit}');`);
    }
    expect(plans().filter((p) => p.copy.srcRealm === 0).map((p) => p.def.source)).toEqual(['crowd-npcs', 'autoplay-fight']);
  });
  it('what each realm copies: retail scenes the base rows of the landblocks that hold objects, realm-1 scenes realm 1\'s rows of the 3x3 around them (one landblock for an indoor scene)', () => {
    const by = new Map(plans().map((p) => [p.def.source, p.copy]));
    expect(by.get('crowd-npcs')).toEqual({ srcRealm: 0, landblocks: [0xa9b2, 0xa9b3], strip: false });
    expect(by.get('autoplay-fight')).toEqual({ srcRealm: 0, landblocks: [0xa9b3], strip: false });
    expect(by.get('crowd-exc-n40')).toEqual({ srcRealm: 1, landblocks: [0x02e7], strip: true });
    expect(by.get('crowd-ml-n20-day')!.landblocks).toEqual([0x1eb4, 0x1eb5, 0x1eb6, 0x1fb4, 0x1fb5, 0x1fb6, 0x20b4, 0x20b5, 0x20b6]);
    expect(by.get('ml-fight-replay-x2-combat')!.landblocks).toEqual([0x14b2, 0x14b3, 0x14b4, 0x15b2, 0x15b3, 0x15b4, 0x16b2, 0x16b3, 0x16b4]);
    const loom: PerfScenario = { ...load('crowd-ml-n20-day'), realm: 2 };
    expect(() => realmCopy(loom, bakeSpots(loom))).toThrow(/only realm 0 and realm 1/);
  });
});

describe('stateful objects', () => {
  it('the copy excludes exactly the weenie types that can hold shard state (Chest, Container, House, SlumLord, Hook, Storage), in every realm\'s statement, filtered on the weenie table', () => {
    expect(Object.values(STATEFUL_WEENIE_TYPES).sort((a, b) => a - b)).toEqual([20, 21, 53, 55, 56, 57]);
    expect(Object.keys(STATEFUL_WEENIE_TYPES).sort()).toEqual(['Chest', 'Container', 'Hook', 'House', 'SlumLord', 'Storage']);
    for (const t of [20, 21, 53, 55, 56, 57]) expect(isStatefulWeenieType(t)).toBe(true);
    for (const t of [1, 10, 12, 19, 7, 13]) expect(isStatefulWeenieType(t)).toBe(false);
    const body = SQL();
    const copies = body.match(/SELECT \d+, l\.`guid`[^;]*;/g)!;
    expect(copies).toHaveLength(REALM_SCENES.length);
    for (const c of copies) expect(c).toContain('NOT IN (SELECT w.`class_Id` FROM `weenie` w WHERE w.`type` IN (20, 21, 53, 55, 56, 57))');
  });
  it('a baked object is a Creature: preflight refuses an unknown wcid and a non-creature one, and a copied static that already has a shard row', () => {
    const ok = fakeDb();
    expect(preflight(plans(), ok.run).problems).toEqual([]);
    const notCreature = fakeDb({ weenieType: (w) => (w === 1008454 ? 20 : CREATURE_WEENIE_TYPE) });
    expect(preflight(plans(), notCreature.run).problems.join('\n')).toMatch(/wcid 1008454 has weenie type 20, not Creature/);
    const missing = fakeDb({ weenieType: (w) => (w === 7 ? null : CREATURE_WEENIE_TYPE) });
    expect(preflight(plans(), missing.run).problems.join('\n')).toMatch(/wcid 7 is not in the weenie table/);
    const bakedPersisted = fakeDb({ bakedShardRows: 2 });
    expect(preflight(plans(), bakedPersisted.run).problems.join('\n')).toMatch(/2 of the baked guids have a shard biota row/);
    const persisted = fakeDb({ shardRows: 3 });
    expect(preflight(plans(), persisted.run).problems.join('\n')).toMatch(/copied static\(s\) have a shard biota row/);
  });
});

describe('the baked scenario files', () => {
  it('each is its source with the objects as world content: same place, pins, prep, measure and expectation; a realm of its own; nothing spawned or ledgered', () => {
    for (const p of plans()) {
      const src = p.scenario, b = load(bakedName(p.def.source));
      expect(validateScenario(JSON.parse(readFileSync(join(SCENARIO_DIR, `${b.name}.json`), 'utf8')))).toEqual([]);
      expect(b.realm).toBe(p.def.realm);
      for (const k of ['teleport', 'heading', 'pitch', 'cameraDistance', 'preset', 'tier', 'pins', 'measure', 'prep', 'source'] as const) expect(b[k], `${b.name}.${k}`).toEqual(src[k]);
      expect(b.population.spawn).toBeUndefined();
      expect(b.population.crowdId).toBeUndefined();
      expect(b.population.expect).toEqual(src.population.expect);
      expect(b.population.combat).toBe(src.population.combat);
      expect(b.population.fixed!.reduce((a, e) => a + e.offsets!.length, 0)).toBe(p.spots.length);
      expect(b.prep ?? []).not.toContain('@reload-realms');
      expect(hasCrowd(b)).toBe(false); expect(hasFixedCrowd(b)).toBe(true);
      expect(needsLocalOnly(b)).toBe(true); expect(restorable(b)).toBe(true);
      expect(serializeScenario(parseScenario(serializeScenario(b), b.name))).toBe(serializeScenario(b));
    }
  });
  it('the fixed offsets are the spots in metres east and north of the scenario position, in the entry order of the source', () => {
    const p = plans().find((x) => x.def.source === 'ml-fight-replay-x2')!;
    const b = bakedScenario(p);
    expect(b.population.fixed!.map((e) => e.wcid)).toEqual(p.scenario.population.spawn!.map((e) => e.wcid));
    const flat = b.population.fixed!.flatMap((e) => e.offsets!);
    expect(flat).toEqual(p.spots.map((s) => ({ eastM: s.eastM, northM: s.northM })));
  });
  it('`perf-scenario scene` prints the baked scenario\'s own realm and landblock, and different realms on one landblock print different keys', () => {
    expect(cmdScene(['crowd-ml-n20-day-realm'])).toBe('--scene 134:0x1FB5');
    expect(cmdScene(['crowd-exc-n20-realm'])).toBe('--scene 132:0x02E7');
    expect(cmdScene(['crowd-npcs-realm'])).toBe('--scene 130:0xA9B3');
    for (const d of REALM_SCENES) expect(sceneFlagFor(load(bakedName(d.source)))).toBe(`--scene ${d.realm}:${hexLb(parseTeleport(load(d.source).teleport).cell >>> 16).replace('0x', '0x')}`);
    const flags = ['ml-fight-replay-realm', 'ml-fight-replay-combat-realm', 'ml-fight-replay-x2-realm', 'ml-fight-replay-x2-combat-realm'].map((n) => cmdScene([n]));
    expect(flags).toEqual(['--scene 138:0x15B3', '--scene 139:0x15B3', '--scene 140:0x15B3', '--scene 141:0x15B3']);
    expect(new Set(flags).size).toBe(4);
    // the spawn originals keep their old, shared keys: the twins are the ones that no longer collide
    expect(cmdScene(['ml-fight-replay', 'ml-fight-replay-x2'])).toBe('--scene 1:0x15B3');
  });
  it('the set `realm-scenes` is the twelve twins, and the one-off reload scenario is a prep-only scenario of its own set', () => {
    expect(loadSet('realm-scenes')).toEqual(REALM_SCENES.map((d) => bakedName(d.source)));
    expect(loadSet('realm-scenes-setup')).toEqual(['realm-reload']);
    expect(load('realm-reload').prep).toEqual(['@reload-realms']);
    expect(load('realm-reload').realm).toBeUndefined();
    expect(loadSet('nightly')).not.toContain('realm-reload');
  });
  it('the table prints one line per twin with its sim scene', () => {
    const lines = tableLines(plansFrom());
    expect(lines).toHaveLength(12);
    expect(lines[4]).toContain('crowd-ml-n20-day-realm  realm 134  --scene 134:0x1FB5  20 objects');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The database side, against a fake `mysql`

interface FakeOpts { weenieType?: (wcid: number) => number | null; shardRows?: number; bakedShardRows?: number; baseClash?: number; realmClash?: number; existing?: Array<[number, string]>; countOf?: (realm: number) => number }
/** A fake `mysql` client: answers each check the preflight sends from its options and records every statement it was handed. */
function fakeDb(o: FakeOpts = {}): { run: SqlRunner; log: string[]; wrote: () => string[] } {
  const log: string[] = [];
  const run: SqlRunner = (sql) => {
    log.push(sql);
    if (/START TRANSACTION/.test(sql)) return '';
    if (/FROM `realm` WHERE `id` IN/.test(sql)) return (o.existing ?? []).map((r) => r.join('\t')).join('\n');
    if (/FROM `landblock_instance` WHERE `guid` IN/.test(sql)) return Array.from({ length: o.baseClash ?? 0 }, (_, i) => String(1000 + i)).join('\n');
    if (/FROM `landblock_instance_realm` WHERE `guid` IN/.test(sql)) return Array.from({ length: o.realmClash ?? 0 }, (_, i) => `1\t${1000 + i}`).join('\n');
    if (/FROM `weenie` WHERE `class_Id` IN/.test(sql)) {
      const ids = /IN \(([^)]*)\)/.exec(sql)![1]!.split(',').map((x) => Number(x.trim()));
      return ids.map((w) => [w, o.weenieType ? o.weenieType(w) : CREATURE_WEENIE_TYPE] as const).filter((r) => r[1] !== null).map((r) => r.join('\t')).join('\n');
    }
    if (/`biota` b JOIN/.test(sql)) return String(o.shardRows ?? 0);
    if (/\.`biota` WHERE `id` IN/.test(sql)) return String(o.bakedShardRows ?? 0);
    if (/GROUP BY w\.`type`/.test(sql)) return '';
    if (/^SELECT COUNT\(\*\) FROM/.test(sql)) return '10';
    if (/GROUP BY `realm_id`/.test(sql)) return REALM_SCENES.map((d) => `${d.realm}\t${o.countOf ? o.countOf(d.realm) : 10 + plans().find((p) => p.def.realm === d.realm)!.spots.length}`).join('\n');
    return '';
  };
  return { run, log, wrote: () => log.filter((s) => /\b(INSERT|DELETE)\b/.test(s)) };
}

/** A Config.js text for the tests: a World block (host, schema, password, port) and a Shard block. `port` null leaves the Port key out. */
const CFG = (host: string, database: string, pw = 's3cr"et\\pw', port: number | string | null = 3306, shard = 'ace_shard'): string => `{\n  // a comment line\n  "MySql": {\n    "World": { "Host": "${host}",${port === null ? '' : ` "Port": ${typeof port === 'number' ? port : JSON.stringify(port)},`} "Database": "${database}", "Username": "root", "Password": ${JSON.stringify(pw)} },\n    "Shard": { "Database": "${shard}" }\n  }\n}`;

describe('apply (against a fake mysql)', () => {
  it('a dry run runs every check and writes nothing', () => {
    const db = fakeDb();
    const r = applyRealmScenes(plans(), db.run, { dryRun: true });
    expect(r).toMatchObject({ applied: false, dryRun: true });
    expect(db.wrote()).toEqual([]);
    expect(db.log.length).toBeGreaterThan(10);
    expect(r.info.join('\n')).toContain('realm 134 crowd-ml-n20-day');
  });
  it('a real apply sends the realm SQL once, in one piece, then reads the counts back and compares them with the plan', () => {
    const db = fakeDb();
    const r = applyRealmScenes(plans(), db.run, { dryRun: false });
    expect(r.applied).toBe(true);
    expect(db.wrote()).toEqual([SQL()]);
    expect(r.counts).toHaveLength(12);
    expect(r.counts.every((c) => c.rows === c.expected)).toBe(true);
  });
  it('applying twice sends the identical SQL both times (the delete-then-insert of exactly these realms is the whole of the second run too)', () => {
    const db = fakeDb();
    applyRealmScenes(plans(), db.run, { dryRun: false });
    applyRealmScenes(plans(), db.run, { dryRun: false });
    const w = db.wrote();
    expect(w).toHaveLength(2);
    expect(w[0]).toBe(w[1]);
  });
  it('the clash check against other realms leaves out the realms being rebuilt (so a re-apply does not refuse itself) and asks about exactly the guids handed out', () => {
    const db = fakeDb();
    preflight(plans(), db.run);
    const q = db.log.find((s) => /FROM `landblock_instance_realm` WHERE `guid` IN/.test(s))!;
    expect(q).toContain(`AND \`realm_id\` NOT IN (${REALM_SCENES.map((d) => d.realm).join(', ')})`);
    const asked = /`guid` IN \(([^)]*)\)/.exec(q)![1]!.split(',').map((x) => Number(x.trim()));
    expect(asked.sort((a, b) => a - b)).toEqual(allGuids(plans()).sort((a, b) => a - b));
  });
  it('a check that fails refuses the apply and nothing is written: another realm in the range, a guid already used by base content or by another realm', () => {
    for (const [opts, re] of [
      [{ existing: [[134, 'Somebody else\'s realm']] }, /realm 134 already exists and is not a perf scene realm/],
      [{ baseClash: 2 }, /already base content/],
      [{ realmClash: 1 }, /already used by another realm/],
    ] as Array<[FakeOpts, RegExp]>) {
      const db = fakeDb(opts);
      expect(() => applyRealmScenes(plans(), db.run, { dryRun: false })).toThrow(re);
      expect(db.wrote()).toEqual([]);
    }
    const ours = fakeDb({ existing: [[134, 'Perf Scene crowd-ml-n20-day']] });
    expect(() => applyRealmScenes(plans(), ours.run, { dryRun: false })).not.toThrow();
  });
  it('a row count that differs from the plan after the apply is an error that says the transaction has committed', () => {
    const db = fakeDb({ countOf: (realm) => (realm === 140 ? 1 : 10 + plans().find((p) => p.def.realm === realm)!.spots.length) });
    expect(() => applyRealmScenes(plans(), db.run, { dryRun: false })).toThrow(/applied \(committed\), but the row counts differ.*realm 140/);
  });
  it('an ACE reservation over a perf guid refuses the apply', () => {
    const db = fakeDb();
    const first = plans()[0]!.guids[0]!;
    expect(() => applyRealmScenes(plans(), db.run, { dryRun: true, aceRanges: [{ start: first, end: first, label: 'guid-test.tsv' }] })).toThrow(/inside the ACE reservation guid-test\.tsv/);
  });
});

describe('credentials and the local-only guard', () => {
  it('reads the world block of an ACE Config.js (whole-line comments allowed) and nothing else', () => {
    expect(parseAceConfig(CFG('127.0.0.1', 'ace_world')).MySql.World.Database).toBe('ace_world');
    const c = worldDbConfigFrom(CFG('localhost', 'ace_world'), 'cfg');
    expect(c.conn).toEqual({ host: '127.0.0.1', port: 3306, user: 'root', database: 'ace_world', shardDatabase: 'ace_shard' });
  });
  it('refuses a host that is not loopback and a schema that is not ace_world, and never puts the password in the message', () => {
    for (const [host, db] of [['db.example.net', 'ace_world'], ['127.0.0.1', 'ace_world_stage'], ['127.0.0.1', 'ace_shard']] as const) {
      let msg = '';
      try { worldDbConfigFrom(CFG(host, db), 'cfg'); } catch (e) { msg = (e as Error).message; }
      expect(msg, `${host} ${db}`).not.toBe('');
      expect(msg).not.toContain('s3cr');
    }
    expect(() => worldDbConfigFrom('not json', 'cfg')).toThrow(RealmDbError);
    expect(() => worldDbConfigFrom('{"MySql":{}}', 'cfg')).toThrow(/no MySql.World block/);
  });
  it('looks at PERF_WORLD_DB_CONFIG first, then ACE_CONFIG_DIR, and says which file it used', () => {
    const seen: string[] = [];
    const reader = (p: string): string | null => { seen.push(p); return p === '/cfg/Config.js' ? CFG('127.0.0.1', 'ace_world') : null; };
    expect(readWorldDbConfig({ PERF_WORLD_DB_CONFIG: '/nope.js', ACE_CONFIG_DIR: '/cfg' }, reader).source).toBe('/cfg/Config.js');
    expect(seen.slice(0, 2)).toEqual(['/nope.js', '/cfg/Config.js']);
    expect(() => readWorldDbConfig({}, () => null)).toThrow(/no ACE Config.js found/);
  });
  it('the mysql client gets the login from a private option file read with --defaults-file (so the user\'s own ~/.my.cnf cannot override it), never on the command line, and the file is gone after the call', () => {
    const cfg = worldDbConfigFrom(CFG('127.0.0.1', 'ace_world'), 'cfg');
    let args: string[] = [], optionFile = '', mode = 0, dirExisted = false, stdin = '';
    const fake = ((cmd: string, a: string[], o: { input: string }) => {
      args = a; stdin = o.input;
      const path = a[0]!.replace('--defaults-file=', '');
      optionFile = readFileSync(path, 'utf8'); mode = statSync(path).mode & 0o777; dirExisted = existsSync(path);
      return { status: 0, stdout: 'ok\n', stderr: '', error: undefined };
    }) as never;
    const out = mysqlRunner(cfg, fake)('SELECT 1;');
    expect(out).toBe('ok\n');
    expect(args[0]).toMatch(/^--defaults-file=/);
    expect(args.some((a) => /^--defaults-extra-file|^-p|--password|MYSQL_PWD/.test(a))).toBe(false);
    expect(args.join(' ')).not.toContain('s3cr');
    expect(args[args.length - 1]).toBe('ace_world');
    expect(stdin).toBe('SELECT 1;');
    expect(optionFile).toBe(clientOptionFile(cfg));
    expect(optionFile).toContain('password="s3cr\\"et\\\\pw"');
    expect(mode).toBe(0o600);
    expect(dirExisted).toBe(true);
    expect(existsSync(args[0]!.replace('--defaults-file=', ''))).toBe(false);
  });
  it('a failing client reports its exit and stderr with the password scrubbed, and still removes the option file', () => {
    const cfg = worldDbConfigFrom(CFG('127.0.0.1', 'ace_world', 'hunter22'), 'cfg');
    let path = '';
    const fake = ((cmd: string, a: string[]) => { path = a[0]!.replace('--defaults-file=', ''); return { status: 1, stdout: '', stderr: 'ERROR 1045 using password hunter22 for root', error: undefined }; }) as never;
    let msg = '';
    try { mysqlRunner(cfg, fake)('SELECT 1;'); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('mysql exited 1');
    expect(msg).not.toContain('hunter22');
    expect(existsSync(path)).toBe(false);
  });
  it('a loopback name on a port other than 3306 (a tunnel to another server?) is refused unless that exact port is allowed by name', () => {
    expect(worldDbConfigFrom(CFG('127.0.0.1', 'ace_world', 'p', 3306), 'cfg', {}).conn.port).toBe(3306);
    expect(worldDbConfigFrom(CFG('127.0.0.1', 'ace_world', 'p', null), 'cfg', {}).conn.port).toBe(3306);
    expect(() => worldDbConfigFrom(CFG('127.0.0.1', 'ace_world', 'p', 3307), 'cfg', {})).toThrow(/port is 3307, not 3306.*PERF_WORLD_DB_ALLOW_PORT=3307/);
    expect(worldDbConfigFrom(CFG('127.0.0.1', 'ace_world', 'p', 3307), 'cfg', { PERF_WORLD_DB_ALLOW_PORT: '3307' }).conn.port).toBe(3307);
    expect(() => worldDbConfigFrom(CFG('127.0.0.1', 'ace_world', 'p', 3307), 'cfg', { PERF_WORLD_DB_ALLOW_PORT: '3308' })).toThrow(/port is 3307/);
    expect(() => worldDbConfigFrom(CFG('127.0.0.1', 'ace_world', 'p', 'abc'), 'cfg', {})).toThrow(/not a port number/);
    expect(() => worldDbConfigFrom(CFG('127.0.0.1', 'ace_world', 'p', 0), 'cfg', {})).toThrow(/not a port number/);
  });
  it('the port rule reaches the config reader: a Config.js on 3307 stops readWorldDbConfig unless the environment allows it', () => {
    const reader = (): string => CFG('localhost', 'ace_world', 'p', 3307);
    expect(() => readWorldDbConfig({ PERF_WORLD_DB_CONFIG: '/c.js' }, reader)).toThrow(/port is 3307/);
    expect(readWorldDbConfig({ PERF_WORLD_DB_CONFIG: '/c.js', PERF_WORLD_DB_ALLOW_PORT: '3307' }, reader).conn.port).toBe(3307);
  });
  it('a passwordless local login (an empty password, a normal dev root) keeps its error text readable instead of having `***` spliced between every character', () => {
    const cfg = worldDbConfigFrom(CFG('127.0.0.1', 'ace_world', ''), 'cfg');
    const fake = ((cmd: string, a: string[]) => ({ status: 1, stdout: '', stderr: 'ERROR 1045 (28000): Access denied', error: undefined })) as never;
    let msg = '';
    try { mysqlRunner(cfg, fake)('SELECT 1;'); } catch (e) { msg = (e as Error).message; }
    expect(msg).toBe('mysql exited 1: ERROR 1045 (28000): Access denied');
  });
  it('the generated SQL is never written under ACE\'s shipping Content dirs: the five apply-content applies and Content/migrations, which generate-manifest pins too', () => {
    expect([...SHIPPING_CONTENT_DIRS].sort()).toEqual(['dungeons', 'migrations', 'outdoor', 'placements', 'realms', 'sql']);
    for (const d of SHIPPING_CONTENT_DIRS) expect(sqlOutProblem(`/x/ACE/Content/${d}/deep/perf.sql`), d).toMatch(/ships to prod/);
    expect(sqlOutProblem('/x/ACE/Content/migrations/perf.sql')).toMatch(/Content\/migrations/);
  });
  it('a symlink into a shipping dir does not get the SQL past the guard, whether the link is a directory above the file or the Content dir itself', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rs-link-'));
    try {
      mkdirSync(join(dir, 'ACE', 'Content', 'migrations'), { recursive: true });
      mkdirSync(join(dir, 'ACE', 'Content', 'preview'), { recursive: true });
      symlinkSync(join(dir, 'ACE', 'Content', 'migrations'), join(dir, 'link'));
      expect(sqlOutProblem(join(dir, 'link', 'perf.sql'))).toMatch(/through a symlink.*ships to prod/);
      expect(sqlOutProblem(join(dir, 'link', 'not-yet', 'perf.sql'))).toMatch(/through a symlink/); // the part that does not exist yet is appended after the resolved link
      symlinkSync(join(dir, 'ACE', 'Content'), join(dir, 'c'));
      mkdirSync(join(dir, 'ACE', 'Content', 'sql'), { recursive: true });
      expect(sqlOutProblem(join(dir, 'c', 'sql', 'perf.sql'))).toMatch(/ships to prod/);
      // controls: a link to a harmless dir, and a plain path, are fine
      symlinkSync(join(dir, 'ACE', 'Content', 'preview'), join(dir, 'ok'));
      expect(sqlOutProblem(join(dir, 'ok', 'perf.sql'))).toBeNull();
      expect(sqlOutProblem(join(dir, 'plain.sql'))).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('the generated SQL is never written under ACE\'s Content/{sql,realms,placements,outdoor,dungeons}', () => {
    for (const d of ['sql', 'realms', 'placements', 'outdoor', 'dungeons']) expect(sqlOutProblem(`/x/ACE/Content/${d}/perf.sql`)).toMatch(/ships to prod/);
    expect(sqlOutProblem('/x/ACE/Content/preview/perf.sql')).toBeNull();
    expect(sqlOutProblem('/work/perf-lab/realm-scenes/realm-scenes.sql')).toBeNull();
    const dir = mkdtempSync(join(tmpdir(), 'rs-test-'));
    try { writeFileSync(join(dir, 'a'), 'x'); expect(sqlOutProblem(join(dir, 'a.sql'))).toBeNull(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});


// ---------------------------------------------------------------------------------------------------------------------
// The command line: runCli with fakes for the config, the mysql runner, the environment and the file writes

interface Cli { code: number; out: string[]; err: string[]; written: Array<{ path: string; text: string }>; dirs: string[]; db: ReturnType<typeof fakeDb>; configsRead: number; runnerFor: WorldDbConfig[] }
async function cli(argv: string[], o: { env?: NodeJS.ProcessEnv; db?: FakeOpts; config?: string } = {}): Promise<Cli> {
  const db = fakeDb(o.db);
  const r: Cli = { code: -1, out: [], err: [], written: [], dirs: [], db, configsRead: 0, runnerFor: [] };
  const deps: CliDeps = {
    readConfig: () => { r.configsRead++; return worldDbConfigFrom(o.config ?? CFG('127.0.0.1', 'ace_world', 'hunter22'), 'cfg'); },
    makeRunner: (cfg) => { r.runnerFor.push(cfg); return db.run; },
    env: o.env ?? {},
    log: (l) => r.out.push(l), err: (l) => r.err.push(l),
    writeFile: (path, text) => { r.written.push({ path, text }); }, mkdirp: (d) => { r.dirs.push(d); },
  };
  r.code = await runCli(argv, deps);
  return r;
}

describe('the command line (what a real invocation does, with the database and the disk faked)', () => {
  it('`--apply --dry-run` runs the checks and writes NOTHING; `--apply` sends the realm SQL exactly once and reads the counts back', async () => {
    const dry = await cli(['--apply', '--dry-run']);
    expect(dry.code).toBe(0);
    expect(dry.db.wrote()).toEqual([]);
    expect(dry.db.log.length).toBeGreaterThan(10);
    expect(dry.out.join('\n')).toContain('dry run: every check passed, nothing written');
    const real = await cli(['--apply']);
    expect(real.code).toBe(0);
    expect(real.db.wrote()).toEqual([SQL()]);
    expect(real.out.join('\n')).toMatch(/realm 130: \d+ rows \(expected \d+\)/);
    expect(real.out.join('\n')).toContain('applied. Next: perf-scenario goto realm-reload');
  });
  it('the login line names the config and the account but never the password', async () => {
    const r = await cli(['--apply', '--dry-run']);
    const text = [...r.out, ...r.err].join('\n');
    expect(text).toContain('root@127.0.0.1:3306/ace_world');
    expect(text).not.toContain('hunter22');
  });
  it('a refused check (a guid already base content) ends the run with exit 2, the reasons on stderr, and no write', async () => {
    const r = await cli(['--apply'], { db: { baseClash: 2 } });
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toMatch(/refused:[\s\S]*already base content/);
    expect(r.db.wrote()).toEqual([]);
  });
  it('a config that is refused (a remote host) ends the run with exit 2 before any SQL runs', async () => {
    const r = await cli(['--apply'], { config: CFG('db.example.net', 'ace_world') });
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toMatch(/not loopback/);
    expect(r.db.log).toEqual([]);
  });
  it('`--dry-run` alone, and an argument nobody knows, are exit 2 with nothing read or written', async () => {
    for (const argv of [['--dry-run'], ['--apply', '--dryrun'], ['--nope']]) {
      const r = await cli(argv);
      expect(r.code, argv.join(' ')).toBe(2);
      expect(r.db.log).toEqual([]); expect(r.written).toEqual([]); expect(r.configsRead).toBe(0);
    }
  });
  it('`--sql` refuses a path inside a shipping Content dir (exit 2, nothing written, no directory made) and writes the SQL anywhere else', async () => {
    for (const d of SHIPPING_CONTENT_DIRS) {
      const r = await cli(['--sql', `/x/ACE/Content/${d}/perf.sql`]);
      expect(r.code, d).toBe(2);
      expect(r.written, d).toEqual([]); expect(r.dirs, d).toEqual([]);
      expect(r.err.join('\n'), d).toMatch(/refused:.*ships to prod/);
    }
    const ok = await cli(['--sql', '/work/out/perf.sql']);
    expect(ok.code).toBe(0);
    expect(ok.written).toEqual([{ path: '/work/out/perf.sql', text: SQL() }]);
    expect(ok.dirs).toEqual(['/work/out']);
    const dflt = await cli(['--sql']);
    expect(dflt.written.map((w) => w.path)).toEqual([DEFAULT_SQL_OUT]);
    expect(dflt.written[0]!.text).toBe(SQL());
    expect(dflt.configsRead).toBe(0);
  });
  it('PERF_ACE_CONTENT_DIR turns the ACE guid registry check on: a reservation over a baked guid refuses the apply; with it unset the log says the registry was NOT checked', async () => {
    const first = plans()[0]!.guids[0]!;
    const dir = mkdtempSync(join(tmpdir(), 'rs-ace-'));
    try {
      mkdirSync(join(dir, 'wcid-registry.d'));
      writeFileSync(join(dir, 'wcid-registry.d', 'guid-test.tsv'), `guid\t0x${first.toString(16)}\t0x${first.toString(16)}\t1\ttest-unit\tn\tactive\tdense\n`);
      const checked = await cli(['--apply', '--dry-run'], { env: { PERF_ACE_CONTENT_DIR: dir } });
      expect(checked.code).toBe(2);
      expect(checked.err.join('\n')).toMatch(/inside the ACE reservation guid-test\.tsv/);
      expect(checked.db.wrote()).toEqual([]);
      const clean = mkdtempSync(join(tmpdir(), 'rs-ace-ok-'));
      try {
        mkdirSync(join(clean, 'wcid-registry.d'));
        const ok = await cli(['--apply', '--dry-run'], { env: { PERF_ACE_CONTENT_DIR: clean } });
        expect(ok.code).toBe(0);
        expect(ok.out.join('\n')).toMatch(/checked 532 guid\(s\) against 0 ACE reservation|ACE guid registry NOT checked/);
      } finally { rmSync(clean, { recursive: true, force: true }); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const unset = await cli(['--apply', '--dry-run']);
    expect(unset.code).toBe(0);
    expect(unset.out.join('\n')).toContain('ACE guid registry NOT checked');
  });
  it('the shard database named in the config is the schema the shard checks query (qualified), not the default', async () => {
    const r = await cli(['--apply', '--dry-run'], { config: CFG('127.0.0.1', 'ace_world', 'p', 3306, 'my_shard') });
    expect(r.code).toBe(0);
    const shardQueries = r.db.log.filter((s) => /\.`biota`/.test(s));
    expect(shardQueries.length).toBe(1 + plans().length); // one for the baked guids, one per realm for the copied rows
    for (const q of shardQueries) { expect(q).toContain('`my_shard`.`biota`'); expect(q).not.toContain('`ace_shard`'); }
    const dflt = await cli(['--apply', '--dry-run']);
    for (const q of dflt.db.log.filter((s) => /\.`biota`/.test(s))) expect(q).toContain('`ace_shard`.`biota`');
  });
  it('`--check` is clean on the committed twins and `--table` prints a line per realm; neither touches the database or writes a file', async () => {
    const c = await cli(['--check']);
    expect(c.code).toBe(0);
    expect(c.out.join('\n')).toMatch(/12 files match the generator/);
    const tb = await cli(['--table']);
    expect(tb.code).toBe(0);
    expect(tb.out).toHaveLength(12);
    for (const r of [c, tb]) { expect(r.db.log).toEqual([]); expect(r.written).toEqual([]); expect(r.configsRead).toBe(0); }
  });
  it('with no flag the generator writes every twin file through the writer, the exact text `--check` compares against', async () => {
    const r = await cli([]);
    expect(r.code).toBe(0);
    expect(r.written.map((w) => w.path.split('/').pop())).toEqual(REALM_SCENES.map((d) => `${bakedName(d.source)}.json`));
    const files = bakedFiles();
    for (const w of r.written) expect(w.text).toBe(files.get(w.path.split('/').pop()!.replace(/\.json$/, '')));
  });
  it('the real dependencies are the console, the process environment, the file system and the mysql runner (the fakes above never touch them)', () => {
    const d = realCliDeps();
    expect(d.env).toBe(process.env);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {}), err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      d.log('out line'); d.err('err line');
      expect(log).toHaveBeenCalledWith('out line');
      expect(err).toHaveBeenCalledWith('err line');
    } finally { log.mockRestore(); err.mockRestore(); }
    const dir = mkdtempSync(join(tmpdir(), 'rs-real-'));
    try {
      d.mkdirp(join(dir, 'a', 'b'));
      d.writeFile(join(dir, 'a', 'b', 'x.sql'), 'SELECT 1;');
      expect(readFileSync(join(dir, 'a', 'b', 'x.sql'), 'utf8')).toBe('SELECT 1;');
    } finally { rmSync(dir, { recursive: true, force: true }); }
    expect(typeof d.makeRunner(worldDbConfigFrom(CFG('127.0.0.1', 'ace_world'), 'cfg'))).toBe('function');
    expect(typeof d.readConfig).toBe('function'); // not called: it would read this machine's own Config.js
  });
});
