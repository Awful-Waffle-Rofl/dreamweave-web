/**
 * perf-lab density realms (tools/gen-ml-fight-replay.ts densityOrder / buildDensityScenario / densitySql, population.fixed in tools/lib/perf-scenario.ts,
 * fixedCrowdMembers in tools/lib/crowd-spawn.ts, perf-lab/scenarios/ml-density-*.json). No browser, no server, no database.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CREATURES, DENSITY_ALL, DENSITY_NEAR_COUNT, DENSITY_STEPS, DENSITY_GUID_BASE, DENSITY_COPY_LANDBLOCKS, densitySpawncheckRows, DENSITY_TOTAL, LAYOUT_DENSITY, X2_NAME, buildDensityScenario, countByWcid, densityName, densityOrder, densityPoints, densityRealm, densityRows,
  densityScenarioFile, densitySql, mlFightReplayFile, scaledByWcid,
} from '../tools/gen-ml-fight-replay.ts';
import { SCENARIO_DIR, loadScenario, loadSet, needsLocalOnly, parseTeleport, quatForCompass, validateScenario, type PerfScenario } from '../tools/lib/perf-scenario.ts';
import { FIXED_MATCH_M, NEW_OBJECT_MATCH_M, crowdSnapshotOf, fixedCrowdMembers, fixedCrowdSnapshotOf, hasCrowd, hasFixedCrowd, judgeStationarity, planSpawns, scenarioOrigin } from '../tools/lib/crowd-spawn.ts';
import { groundZ } from '../tools/lib/ml-fight-terrain.ts';
import type { PopObject } from '../tools/lib/population.ts';

const cap = (): PerfScenario => loadScenario('ml-fight');
const { points, byWcid, player } = densityPoints();
const CAPTURE_COUNTS = cap().population.expect!.byWcid;
const body = (w: number): number => CREATURES[w].bodyRadiusM;

describe('the 100-creature density layout', () => {
  it('has the capture\'s 7 wcids scaled to 100 by largest remainder (ties to the lower wcid), pinned', () => {
    expect(scaledByWcid(CAPTURE_COUNTS)).toEqual({ '1002840': 12, '1002842': 14, '1002843': 8, '1002845': 2, '1002846': 27, '1003650': 16, '1003652': 21 });
    expect(Object.values(byWcid).reduce((a, b) => a + b, 0)).toBe(DENSITY_TOTAL);
    expect(countByWcid(points)).toEqual(byWcid);
    expect(points).toHaveLength(100);
    expect(DENSITY_NEAR_COUNT).toBe(69);
    expect(points.filter((p) => p.band === 'near')).toHaveLength(69);
    expect(LAYOUT_DENSITY.nearBand).toEqual([3.5, 17]);
    expect(LAYOUT_DENSITY.farBand).toEqual([20, 55]);
  });
  it('is deterministic and every spot and stand is inside landblock 0x15B3 (1-191 m) and in its band', () => {
    expect(densityPoints().points.map((p) => [p.wcid, p.spot.x, p.spot.y])).toEqual(points.map((p) => [p.wcid, p.spot.x, p.spot.y]));
    for (const p of points) {
      for (const q of [p.spot, p.stand]) { expect(q.x).toBeGreaterThanOrEqual(1); expect(q.x).toBeLessThanOrEqual(191); expect(q.y).toBeGreaterThanOrEqual(1); expect(q.y).toBeLessThanOrEqual(191); expect(q.cell >>> 16).toBe(0x15b3); }
      const [lo, hi] = p.band === 'near' ? LAYOUT_DENSITY.nearBand : LAYOUT_DENSITY.farBand;
      expect(p.distM).toBeGreaterThanOrEqual(lo); expect(p.distM).toBeLessThanOrEqual(hi);
    }
  });
  it('keeps the spacing rules: clear of the player and of every other spot by both body radii + 1 m, and no stand inside a standing creature', () => {
    for (const a of points) {
      expect(Math.hypot(a.spot.x - player.x, a.spot.y - player.y)).toBeGreaterThanOrEqual(body(a.wcid) + 1.5);
      for (const b of points) {
        if (a === b) continue;
        expect(Math.hypot(a.spot.x - b.spot.x, a.spot.y - b.spot.y)).toBeGreaterThanOrEqual(body(a.wcid) + body(b.wcid) + 1 - 1e-9);
        // the character stands on a.stand after b exists only when b was placed earlier; the generator checks both directions, so it holds for every ordered pair
        if (a.order > b.order) { expect(Math.hypot(a.stand.x - b.spot.x, a.stand.y - b.spot.y)).toBeGreaterThanOrEqual(body(b.wcid) + 1 - 1e-9); expect(Math.hypot(b.stand.x - a.spot.x, b.stand.y - a.spot.y)).toBeGreaterThanOrEqual(body(a.wcid) + 1 - 1e-9); }
      }
    }
  });
});

describe('the density order', () => {
  const prefix = (n: number): ReturnType<typeof densityOrder> => points.slice(0, n);
  it('is a permutation of the placed creatures', () => {
    expect(new Set(points.map((p) => p.order)).size).toBe(100);
  });
  it('makes every density a SUPERSET of the one below it (a prefix), by point identity', () => {
    for (let i = 1; i < DENSITY_STEPS.length; i++) {
      const lo = prefix(DENSITY_STEPS[i - 1]), hi = prefix(DENSITY_STEPS[i]);
      expect(hi.slice(0, lo.length)).toEqual(lo);
      expect(hi.length).toBe(lo.length + 10);
    }
  });
  it('keeps each density near-proportional: every wcid count is within 1 of N * share (all 10 steps)', () => {
    for (const n of DENSITY_STEPS) {
      const have = countByWcid(prefix(n));
      for (const [w, c] of Object.entries(byWcid)) expect(Math.abs((have[w] ?? 0) - (n * c) / DENSITY_TOTAL), `${n} / ${w}`).toBeLessThanOrEqual(1);
    }
  });
  it('spreads near and far: each density holds about 69% near (within 2 creatures of N * 69 / 100 + 1)', () => {
    for (const n of DENSITY_STEPS) {
      const near = prefix(n).filter((p) => p.band === 'near').length;
      expect(Math.abs(near - (n * 69) / 100), `${n}`).toBeLessThanOrEqual(2.5);
      expect(n - near).toBeGreaterThanOrEqual(2);
    }
  });
  it('is pinned: the first 10 creatures (wcid, spot) so a change to the rule shows', () => {
    expect(prefix(10).map((p) => `${p.wcid}:${p.band}:${p.spot.x},${p.spot.y}`)).toMatchSnapshot();
  });
  it('densityOrder is a pure function of the points (reversing the input order of equal placement gives the same order)', () => {
    expect(densityOrder([...points].reverse()).map((p) => p.order)).toEqual(points.map((p) => p.order));
  });
});

describe('the ml-density scenario files', () => {
  const x2 = (): PerfScenario => loadScenario(X2_NAME);
  it('are byte-identical to the generator (so --check covers them), one per density, realm 100 + N / 10 (the control is N = 0, realm 100)', () => {
    for (const n of DENSITY_ALL) {
      expect(readFileSync(join(SCENARIO_DIR, `${densityName(n)}.json`), 'utf8'), String(n)).toBe(densityScenarioFile(n));
      expect(loadScenario(densityName(n)).realm).toBe(100 + n / 10);
    }
    expect(DENSITY_ALL.map(densityRealm)).toEqual([100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110]);
  });
  it('differ from ml-fight-replay-x2 only in name, realm, population and notes; no spawn, no crowdId, no combat', () => {
    for (const n of DENSITY_ALL) {
      const d = loadScenario(densityName(n)), x = x2();
      for (const k of ['teleport', 'heading', 'pitch', 'cameraDistance', 'preset', 'tier', 'pins', 'measure', 'prep', 'source'] as const) expect(d[k], `${n} ${k}`).toEqual(x[k]);
      expect(d.population.spawn).toBeUndefined();
      expect(d.population.crowdId).toBeUndefined();
      expect(d.population.combat).toBeUndefined();
      expect(d.population.mode).toBe('live');
      expect(validateScenario(JSON.parse(readFileSync(join(SCENARIO_DIR, `${densityName(n)}.json`), 'utf8')))).toEqual([]);
      expect(needsLocalOnly(d)).toBe(true);
    }
  });
  it('carry expect.byWcid = the first N creatures\' counts, the capture\'s radius and tolerance; fixed lists exactly those creatures', () => {
    const control = loadScenario('ml-density-0');
    expect(control.population.expect).toEqual({ radiusM: 60, byWcid: {}, tolerancePct: 10 });
    expect(control.population.fixed).toBeUndefined();
    expect(hasFixedCrowd(control)).toBe(false);
    for (const n of DENSITY_STEPS) {
      const d = loadScenario(densityName(n));
      expect(d.population.expect).toEqual({ radiusM: cap().population.expect!.radiusM, byWcid: countByWcid(points.slice(0, n)), tolerancePct: cap().population.expect!.tolerancePct });
      expect(Object.values(d.population.expect!.byWcid).reduce((a, b) => a + b, 0)).toBe(n);
      expect(d.population.fixed!.reduce((a, e) => a + (e.offsets?.length ?? 0), 0)).toBe(n);
    }
  });
  it('the fixed spots are the generator\'s spots (offsets from the player, 0.01 m)', () => {
    const d = loadScenario('ml-density-100');
    const o = scenarioOrigin(d);
    const spots = planSpawns({ teleport: d.teleport, heading: d.heading, population: { ...d.population, spawn: d.population.fixed } });
    const want = points.map((p) => `${p.wcid}:${(Math.round((p.spot.x - player.x) * 100) / 100).toFixed(2)},${(Math.round((p.spot.y - player.y) * 100) / 100).toFixed(2)}`).sort();
    const have = spots.map((s) => `${s.wcid}:${s.eastM.toFixed(2)},${s.northM.toFixed(2)}`).sort();
    expect(have).toEqual(want);
    expect(Math.abs(o.x - player.x)).toBeLessThan(1e-9);
  });
  it('the x1 and x2 replay files are untouched (the density work is additive)', () => {
    expect(readFileSync(join(SCENARIO_DIR, 'ml-fight-replay.json'), 'utf8')).toBe(mlFightReplayFile());
  });
  it('every density note warns against --settle-population (the realm copy adds natural creatures expect does not count) and names the restore command', () => {
    for (const n of DENSITY_ALL) {
      const notes = loadScenario(densityName(n)).notes!;
      expect(notes, String(n)).toContain('--settle-population');
      expect(notes, String(n)).toContain(`perf-crowd-restore --crowd ml-density-${n} --restore`);
    }
  });
  it('are the `density` set, and in no other set', () => {
    expect(loadSet('density')).toEqual(DENSITY_ALL.map(densityName));
    for (const set of ['nightly', 'captures', 'crowd', 'pinned', 'autoplay']) for (const n of DENSITY_ALL) expect(loadSet(set)).not.toContain(densityName(n));
  });
  it('buildDensityScenario refuses a density that is not one of the ten', () => {
    expect(() => buildDensityScenario(15)).toThrow(/not one of/);
  });
});

describe('population.fixed validation', () => {
  const base = (): Record<string, any> => JSON.parse(readFileSync(join(SCENARIO_DIR, 'ml-density-10.json'), 'utf8'));
  it('accepts the density scenario as it is', () => { expect(validateScenario(base())).toEqual([]); });
  it('refuses fixed together with spawn, fixed with a ring, an empty fixed list and a fixed spot within 3 m of the player', () => {
    let s = base(); s.population.spawn = [{ wcid: 1002840, count: 1, ring: { radiusM: 10 } }];
    expect(validateScenario(s).join('\n')).toMatch(/cannot be combined/);
    s = base(); s.population.fixed = [{ wcid: 1002840, count: 1, ring: { radiusM: 10 } }];
    expect(validateScenario(s).join('\n')).toMatch(/offsets/);
    s = base(); s.population.fixed = [];
    expect(validateScenario(s).join('\n')).toMatch(/population\.fixed/);
    s = base(); s.population.fixed = [{ wcid: 1002840, offsets: [{ eastM: 1, northM: 1 }] }];
    expect(validateScenario(s).join('\n')).toMatch(/within 3 m/);
  });
  it('a fixed scenario is not a spawned crowd (hasCrowd false, hasFixedCrowd true)', () => {
    const d = loadScenario('ml-density-30');
    expect(hasCrowd(d)).toBe(false);
    expect(hasFixedCrowd(d)).toBe(true);
  });
});

describe('the stationarity gate on a density crowd (fixedCrowdMembers)', () => {
  const d = loadScenario('ml-density-30');
  const o = scenarioOrigin(d);
  const spots = planSpawns({ teleport: d.teleport, heading: d.heading, population: { ...d.population, spawn: d.population.fixed } });
  const placed = (): PopObject[] => spots.map((sp, i) => ({ guid: 0x7f000000 + i, wcid: sp.wcid, x: sp.wx, z: sp.wz }));
  it('finds every planned creature at its spot, with the plan size recorded', () => {
    const snap = fixedCrowdSnapshotOf(d, placed());
    expect(snap.members).toHaveLength(30);
    expect(snap.planned).toBe(30);
    expect(judgeStationarity(snap, fixedCrowdSnapshotOf(d, placed())).stationary).toBe(true);
  });
  it('does not count a natural creature of the same wcid: each spot takes the NEAREST object, so the density creature beats a natural one 4 m off', () => {
    const naturals: PopObject[] = spots.slice(0, 5).map((sp, i) => ({ guid: 0x80001000 + i, wcid: sp.wcid, x: sp.wx + 4, z: sp.wz }));
    const snap = fixedCrowdSnapshotOf(d, [...naturals, ...placed()]);
    expect(snap.members).toHaveLength(30);
    expect(snap.members.some((m) => m.guid >= 0x80001000)).toBe(false);
    // and a natural creature of a planned wcid far from every spot is ignored
    expect(fixedCrowdMembers(d, [...placed(), { guid: 0x80002000, wcid: spots[0].wcid, x: o.wx + 500, z: o.wz }])).toHaveLength(30);
  });
  it('matches by wcid AND position: an object of another wcid on a spot is not a member, and one beyond FIXED_MATCH_M is not matched', () => {
    const objs = placed();
    objs[0] = { ...objs[0], wcid: 999 };
    objs[1] = { ...objs[1], x: objs[1].x + FIXED_MATCH_M + 0.5 };
    const snap = fixedCrowdSnapshotOf(d, objs);
    expect(snap.members).toHaveLength(28);
    expect(judgeStationarity(snap, snap).reasons.join(' ')).toMatch(/only 28 of the 30 planned/);
  });
  it('a missing density creature is NOT filled by a natural same-wcid creature 4 m away: the planned count is short and the gate fails (reviewer F2)', () => {
    const objs = placed().slice(1); // creature 0 never loaded
    const natural: PopObject = { guid: 0x80003000, wcid: spots[0].wcid, x: spots[0].wx + 4, z: spots[0].wz };
    const snap = fixedCrowdSnapshotOf(d, [...objs, natural]);
    expect(FIXED_MATCH_M).toBe(1);
    expect(snap.members).toHaveLength(29);
    expect(snap.planned).toBe(30);
    const v = judgeStationarity(snap, snap);
    expect(v.stationary).toBe(false);
    expect(v.reasons.join(' ')).toMatch(/only 29 of the 30 planned/);
    // with the old 6 m radius the natural creature would have filled the empty spot (the mutation this test exists to catch)
    expect(Math.hypot(natural.x - spots[0].wx, natural.z - spots[0].wz)).toBeLessThanOrEqual(NEW_OBJECT_MATCH_M);
  });
  it('flags a creature that moved more than the tolerance, and one that vanished', () => {
    const start = fixedCrowdSnapshotOf(d, placed());
    const moved = placed(); moved[3] = { ...moved[3], x: moved[3].x + 0.8 }; // beyond the 0.5 m tolerance, inside the 1 m match radius
    const v = judgeStationarity(start, fixedCrowdSnapshotOf(d, moved));
    expect(v.stationary).toBe(false);
    expect(v.moved).toHaveLength(1);
    // a creature that walked off its spot by more than the match radius no longer matches it: the planned count is short, which also fails
    const walked = placed(); walked[3] = { ...walked[3], x: walked[3].x + 2 };
    expect(judgeStationarity(start, fixedCrowdSnapshotOf(d, walked)).stationary).toBe(false);
    const gone = placed().slice(1);
    expect(judgeStationarity(start, fixedCrowdSnapshotOf(d, gone)).stationary).toBe(false);
  });
  it('an empty world (the density rows are not loaded) is untrusted, not a pass', () => {
    const snap = fixedCrowdSnapshotOf(d, []);
    expect(judgeStationarity(snap, snap).stationary).toBe(false);
  });
  it('a ledger-based scenario is unchanged: crowdSnapshotOf still keys on the ledger', () => {
    expect(crowdSnapshotOf(d, placed(), []).members).toHaveLength(0);
  });
});

describe('--density-sql (densitySql)', () => {
  const sql = (o: Parameters<typeof densitySql>[2] = {}): string => densitySql(points, player, o);
  const text = sql();
  const insertRows = (t: string): string[] => t.split('\n').filter((l) => /^ {2}[ ,] \(1\d\d, 0x/.test(l));
  it('is ONE transaction: DELETE instance rows, DELETE realm rows, INSERT realms 100-110, the realm-1 copy, then the extras, in that order (FK: realm rows before instance rows)', () => {
    const at = (needle: string): number => { const i = text.indexOf(needle); expect(i, needle).toBeGreaterThan(-1); return i; };
    const order = [at('START TRANSACTION;'), at('DELETE FROM `landblock_instance_realm` WHERE `realm_id` BETWEEN 100 AND 110;'), at('DELETE FROM `realm` WHERE `id` BETWEEN 100 AND 110;'), at('INSERT INTO `realm` (`id`, `type`, `name`, `parent_realm_id`, `default_strip_statics`, `default_strip_encounters`) VALUES'), at('SELECT r.`id`, l.`guid`'), at('-- realm 101: 10 extra creatures'), at('COMMIT;')];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text.match(/START TRANSACTION;/g)).toHaveLength(1);
    expect(text).not.toMatch(/PLACEHOLDER/);
  });
  it('inserts eleven realm rows (100 = control ... 110), type 1, no parent, both strip defaults on', () => {
    const realmRows = text.split('\n').filter((l) => /^ {2}[ ,] \(1\d\d, 1, 'Perf Density \d+', NULL, b'1', b'1'\)$/.test(l));
    expect(realmRows).toHaveLength(11);
    expect(realmRows[0]).toContain("(100, 1, 'Perf Density 0'");
    expect(realmRows[10]).toContain("(110, 1, 'Perf Density 100'");
  });
  it('copies realm 1 into every density realm for the eight neighbourhood landblocks, never inserting the generated `landblock` column', () => {
    expect(DENSITY_COPY_LANDBLOCKS.map((b) => b.toString(16))).toEqual(['14b2', '14b3', '14b4', '15b2', '15b3', '15b4', '16b3', '16b4']);
    expect(text).toContain('FROM `landblock_instance_realm` l JOIN `realm` r ON r.`id` BETWEEN 100 AND 110');
    expect(text).toContain('WHERE l.`realm_id` = 1 AND l.`landblock` IN (0x14B2,0x14B3,0x14B4,0x15B2,0x15B3,0x15B4,0x16B3,0x16B4);');
    for (const m of text.matchAll(/INSERT INTO `landblock_instance_realm`\n\s+\(([^)]*)\)/g)) expect(m[1]).not.toMatch(/landblock`/);
    expect(text.match(/INSERT INTO `landblock_instance_realm`/g)).toHaveLength(11); // the copy and ten realms of extras
  });
  it('has N extra rows for realm 100 + N / 10 (550 in all, none for the control), every row is_Link_Child 0 in cell 0x15B3....', () => {
    const rows = insertRows(text);
    expect(rows).toHaveLength(550);
    expect(rows.filter((r) => r.includes('(100, '))).toHaveLength(0);
    for (const n of DENSITY_STEPS) expect(rows.filter((r) => r.includes(`(${densityRealm(n)}, `)), String(n)).toHaveLength(n);
    for (const r of rows) { expect(r).toMatch(/, 0\) \/\*/); expect(r).toMatch(/, 0x15B3[0-9A-F]{4}, /); }
  });
  it('uses the coordinator guid scheme by default: realm 100 + i, creature j -> 0x715B3000 | (0x7FF - (5 i (i - 1) + j))', () => {
    expect(DENSITY_GUID_BASE).toBe(0x715b37ff);
    const rows = densityRows(points, player);
    for (let i = 1; i <= 10; i++) rows.filter((r) => r.realm === 100 + i).forEach((r, j) => expect(r.guid, `${i}/${j}`).toBe((0x715b3000 | (0x7ff - (5 * i * (i - 1) + j))) >>> 0));
    expect(Math.min(...rows.map((r) => r.guid))).toBe(0x715b35da);
    expect(Math.max(...rows.map((r) => r.guid))).toBe(0x715b37ff);
    expect(new Set(rows.map((r) => r.guid)).size).toBe(550);
    expect(rows.every((r) => r.cell >>> 16 === 0x15b3)).toBe(true);
  });
  it('writes the spot position, the ground z + 0.005, and a quaternion facing the player', () => {
    const rows = densityRows(points, player);
    const r = rows.find((x) => x.realm === 101)!;
    expect(r.z).toBeCloseTo(groundZ(r.x, r.y) + 0.005, 3);
    const line = insertRows(text).find((l) => l.includes('(101, 0x715B37FF'))!;
    const q = quatForCompass(r.heading);
    expect(line).toContain(`${q.qw.toFixed(6)}, ${q.qx.toFixed(6)}, ${q.qy.toFixed(6)}, ${q.qz.toFixed(6)}, 0)`);
    expect(line).toContain(`${r.x.toFixed(6)}, ${r.y.toFixed(6)}, ${r.z.toFixed(6)}`);
    const toward = { x: r.x + Math.sin((r.heading * Math.PI) / 180), y: r.y + Math.cos((r.heading * Math.PI) / 180) };
    expect(Math.hypot(toward.x - player.x, toward.y - player.y)).toBeLessThan(Math.hypot(r.x - player.x, r.y - player.y));
    for (const x of rows) expect(Math.abs(((Math.atan2(player.x - x.x, player.y - x.y) * 180) / Math.PI + 360 - x.heading + 540) % 360 - 180)).toBeLessThanOrEqual(0.06);
  });
  it('respects the guid parameters: base, bottom-up, and shared scope (creature k keeps its guid in every realm)', () => {
    const up = densityRows(points, player, { guidBase: 0x7f000000, guidDir: 'up' });
    expect(up[0].guid).toBe(0x7f000000);
    expect(Math.max(...up.map((r) => r.guid))).toBe(0x7f000000 + 549);
    expect(sql({ guidBase: 0x7f000000, guidDir: 'up' })).toContain('bottom-up');
    expect(text).toContain('top-down');
    const shared = densityRows(points, player, { guidBase: 0x7f000000, guidDir: 'up', guidScope: 'shared' });
    expect(new Set(shared.map((r) => r.guid)).size).toBe(100);
    expect(shared.filter((r) => r.guid === 0x7f000003).map((r) => r.realm)).toEqual(DENSITY_STEPS.map(densityRealm));
  });
  it('refuses a guid band that leaves the 32-bit range, and a nonsense base', () => {
    expect(() => sql({ guidBase: 0xfffffff0, guidDir: 'up' })).toThrow(/32-bit/);
    expect(() => sql({ guidBase: 10 })).toThrow(/32-bit/);
    expect(() => sql({ guidBase: 0 })).toThrow(/not a guid/);
  });
  it('ends with the operator notes: /reload-realms after applying, and the @telerealm then @teleloc entry', () => {
    const tail = text.slice(text.indexOf('COMMIT;'));
    expect(tail).toContain('/reload-realms');
    expect(tail).toContain('@telerealm <100 + N / 10>');
    expect(tail).toContain("@teleloc");
    expect(tail).toContain("perf-crowd-restore --crowd <scenario> --restore");
  });
  it('is pinned: the first INSERT row of realm 101 and the last of 110 (golden text)', () => {
    expect(insertRows(text)[0]).toMatchSnapshot();
    expect(insertRows(text)[549]).toMatchSnapshot();
  });
  it('uses only ASCII', () => { expect(/^[\x09\x0a\x20-\x7e]*$/.test(text)).toBe(true); });
});

describe('--density-spawncheck (densitySpawncheckRows)', () => {
  const rows = densitySpawncheckRows(points, player);
  it('has one tab-separated row per extra creature: realm, guid, wcid, setup, scale, state, cell, x, y, z, heading', () => {
    expect(rows).toHaveLength(550);
    const f = rows[0].split('\t');
    expect(f).toHaveLength(11);
    expect(f.slice(0, 3)).toEqual(['101', '0x715B37FF', String(points[0].wcid)]);
    expect(f[3]).toBe(`0x${CREATURES[points[0].wcid].setup.toString(16).toUpperCase().padStart(8, '0')}`);
    expect(Number(f[4])).toBe(CREATURES[points[0].wcid].scale);
    expect(f[6]).toMatch(/^0x15B3[0-9A-F]{4}$/);
    expect(Number(f[9])).toBeCloseTo(groundZ(Number(f[7]), Number(f[8])) + 0.005, 3);
    // the rows match the SQL rows one to one (same guids, same cells)
    expect(rows.map((r) => r.split('\t')[1])).toEqual(densityRows(points, player).map((r) => `0x${r.guid.toString(16).toUpperCase()}`));
  });
});
