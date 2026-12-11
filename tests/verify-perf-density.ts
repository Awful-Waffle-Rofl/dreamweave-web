/**
 * perf-lab density realms (tools/gen-ml-fight-replay.ts densityOrder / buildDensityScenario / densitySql, population.fixed in tools/lib/perf-scenario.ts,
 * fixedCrowdMembers in tools/lib/crowd-spawn.ts, perf-lab/scenarios/ml-density-*.json). No browser, no server, no database.
 */
import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CREATURES, DENSITY_ALL, DENSITY_NEAR_COUNT, DENSITY_STEPS, DENSITY_GUID_BASE, DENSITY_COPY_LANDBLOCKS, densitySpawncheckRows, DENSITY_BASE_TOTAL, COMBAT_SETTLE_MS, DENSITY_COMBAT_STEPS, DENSITY_WAKE_RANGE_M, buildDensityCombatScenario, densityCombatName, densityCombatScenarioFile, DENSITY_EXTRA_NEAR_BAND_M, DENSITY_RELOAD_PREP, DENSITY_TOTAL, LAYOUT_DENSITY, X2_NAME, buildDensityScenario, countByWcid, densityName, densityOrder, densityPoints, densityRealm, densityRows,
  densityScenarioFile, densitySql, mlFightReplayFile, scaledByWcid,
} from '../tools/gen-ml-fight-replay.ts';
import {
  DENSITY_ORIGINAL_BAND_HI, DENSITY_ORIGINAL_BAND_LO, DENSITY_DUP_COUNT, DENSITY_DUP_FIRST_REALM, DENSITY_DUP_GUID_BASE, DENSITY_DUP_N, buildDensityDupCombatScenario, densityDupCombatName, densityDupCombatScenarioFile, densityDupRealms, densityDupRows, densityDupSql,
} from '../tools/gen-ml-fight-replay.ts';
import { SCENARIO_DIR, loadScenario, loadSet, needsLocalOnly, parseTeleport, quatForCompass, validateScenario, type PerfScenario } from '../tools/lib/perf-scenario.ts';
import { COMBAT_PREP, combatMaxMissing, judgeCombat } from '../tools/lib/combat-gate.ts';
import { maxMissingPlanned, fixedSnapshotFor, resetFixedCrowdMemory, FIXED_MATCH_M, NEW_OBJECT_MATCH_M, crowdSnapshotOf, fixedCrowdMembers, fixedCrowdSnapshotOf, hasCrowd, hasFixedCrowd, judgeStationarity, planSpawns, scenarioOrigin } from '../tools/lib/crowd-spawn.ts';
import { main as genMain } from '../tools/gen-ml-fight-replay.ts';
import { groundZ } from '../tools/lib/ml-fight-terrain.ts';
import type { PopObject } from '../tools/lib/population.ts';

const cap = (): PerfScenario => loadScenario('ml-fight');
const { points, byWcid, byWcid120, player } = densityPoints();
/** The frozen block: the first 100 placements, whose densities 0-100 may never change (110 and 120 append after them). */
const first100 = points.slice(0, 100);
const sha = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex');
/** sha256 of the JSON of the frozen block, computed from the generator at commit 57066604 (before 110 and 120 existed): the first 100 placements, each density 10-100's population.fixed / population.expect, and each realm's SQL extras (guid, wcid, cell, x, y, z, heading). Any change here means densities 0-100 moved. */
const GOLDEN_POINTS_100 = '4f0d23e87f0ea9542b567c916a4f074318b8790f8a7cfe65f7732d91df304d32';
const GOLDEN: Record<number, { fixed: string; expect: string; rows: string }> = {
  10: { fixed: 'af50860874ee70d5e1040c0f031700060e8338c35009abdb47ca60607d0cbf4f', expect: 'b821a3db5b03915fe2a8a0a8ff19325d9fc80cb2efd7616cb4f821f7236f0c2b', rows: 'b8180422fd2947652da82a05c3f1843afad845eac02c63ce73bd828ead544be1' },
  20: { fixed: '386d79d7e4b1eeb93a64a046318ea7bec77703d50a32fd9bbfa0e8c1bbf923e6', expect: '0a8303c0c87f8a372fec568efee65a18455d160c1cd1e6d4b8503669dc34afaf', rows: 'd089cc96498485945f8d4f07d9f13718fa4cc7a54db6413d4df22d69d01f6e66' },
  30: { fixed: '3010b884b13ef517de99c759de65408e1f295fd309b5cfbe041e007586ee795a', expect: 'ded164eaecd78913222d4e9b5cac2de5086687a7b0a8e187426e67e7032c96c4', rows: 'ef4d3fefda851edde9734422e87009903e5c301f0178c505568e32655c902914' },
  40: { fixed: '7fa5259d7ccf983f40b6434da43e329f3cd5ff0817345e93cd010b8bf0734df8', expect: '17df3a62c621fb873a25a21e608213463d58168dc87dce9f76797250c9af069f', rows: '548b6100d3c366b6ad0a5777c606c3ea1313a66152778dc15415e2bfa1a45c77' },
  50: { fixed: '9395b031f573ee242331ba80ad385913d6a65c8d44a5f5278dd42fad9eb95264', expect: '77970ec39bfa2fcef5d35d23d0f2bf4d1fdef49d09ba7fbf69124292089256eb', rows: '0c0b7d9adfde10f8f5b26318ad305c0cf4f1325f9264193be278e45f1998d986' },
  60: { fixed: '5824840ba57fedba9914944892c835439284cbddadd672c2a2dbdb7aeb291066', expect: 'b27bf9e95aafce31d3bdda7f084040704dda94e8657d0af66ca6e2a993444238', rows: 'f34878ea6a5cef4688e2e1317a6780b357c71e62e9bc2abe06eefd4c06d9aad7' },
  70: { fixed: '2e402e919246a01601c5f26632698edaa1545223b5c8535836da104b5b26d42f', expect: 'cf9d7459193934b77641ce19d82a6628b8c6e2386a9fe4ebbb0e4a21dab20ccc', rows: '17817d556132ced4981d82eec76f87302a50f3c8b65b14835af41a380928dd12' },
  80: { fixed: '37f64438756eefbae780633a3570b8cda6799fe0305890044c3638b66c0aafd2', expect: '773b00bccdb1f94bde959a0baef158de8133d2f666206acb9112afedacec7112', rows: '8a51d5c8a6224f88aae4defa1e10515bb667d8c23997bdd3fe603e938e870e53' },
  90: { fixed: '5270438dad4e2ac1aad09ec78ac829dac65648d2c96f60dc35b516155d49cb96', expect: 'd67691de0de69a6ed12990231bfd6bab510fbaed3b48a992db53fe3e2685af61', rows: 'a3c16702a65c94f3a1d2739be49a76be3f762d0120d4b9eac8267f4759fb0146' },
  100: { fixed: 'b96b15caff79ff8183ba6d406f14df0b84dc91c730f1d7272c524183e9892d46', expect: 'c4c3d0452816934043c1229177c1880544a632da59a6e5a964ecfcd872c30bf8', rows: '91cd8d64dc63a9cf9927ba92f56612942f1b0ee0fd43a41a840569be1c7c6c63' },
};

const CAPTURE_COUNTS = cap().population.expect!.byWcid;
const body = (w: number): number => CREATURES[w].bodyRadiusM;

describe('the 120-creature density layout (a frozen first 100 plus 20 appended)', () => {
  it('has the capture\'s 7 wcids scaled to 100 by largest remainder (ties to the lower wcid), pinned', () => {
    expect(scaledByWcid(CAPTURE_COUNTS)).toEqual({ '1002840': 12, '1002842': 14, '1002843': 8, '1002845': 2, '1002846': 27, '1003650': 16, '1003652': 21 });
    expect(Object.values(byWcid).reduce((a, b) => a + b, 0)).toBe(DENSITY_BASE_TOTAL);
    expect(countByWcid(first100)).toEqual(byWcid);
    expect(scaledByWcid(CAPTURE_COUNTS, DENSITY_TOTAL)).toEqual({ '1002840': 15, '1002842': 17, '1002843': 10, '1002845': 2, '1002846': 32, '1003650': 20, '1003652': 24 });
    expect(byWcid120).toEqual(scaledByWcid(CAPTURE_COUNTS, 120));
    expect(countByWcid(points)).toEqual(byWcid120);
    expect(points).toHaveLength(120);
    expect(DENSITY_NEAR_COUNT).toBe(69);
    expect(first100.filter((p) => p.band === 'near')).toHaveLength(69);
    expect(points.filter((p) => p.band === 'near')).toHaveLength(83);
    expect(DENSITY_EXTRA_NEAR_BAND_M).toEqual([3.5, 20]);
    expect(LAYOUT_DENSITY.nearBand).toEqual([3.5, 17]);
    expect(LAYOUT_DENSITY.farBand).toEqual([20, 55]);
  });
  it('is deterministic and every spot and stand is inside landblock 0x15B3 (1-191 m) and in its band', () => {
    expect(densityPoints().points.map((p) => [p.wcid, p.spot.x, p.spot.y])).toEqual(points.map((p) => [p.wcid, p.spot.x, p.spot.y]));
    points.forEach((p, i) => {
      for (const q of [p.spot, p.stand]) { expect(q.x).toBeGreaterThanOrEqual(1); expect(q.x).toBeLessThanOrEqual(191); expect(q.y).toBeGreaterThanOrEqual(1); expect(q.y).toBeLessThanOrEqual(191); expect(q.cell >>> 16).toBe(0x15b3); }
      const [lo, hi] = p.band === 'near' ? (i < 100 ? LAYOUT_DENSITY.nearBand : DENSITY_EXTRA_NEAR_BAND_M) : LAYOUT_DENSITY.farBand;
      expect(p.distM).toBeGreaterThanOrEqual(lo); expect(p.distM).toBeLessThanOrEqual(hi);
    });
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

describe('densities 0-100 are frozen (110 and 120 APPEND)', () => {
  it('the first 100 placements are byte-identical to the pre-110/120 generator (golden hash from commit 57066604)', () => {
    expect(sha(first100)).toBe(GOLDEN_POINTS_100);
  });
  it('every density 10-100: population.fixed, population.expect and the realm\'s SQL rows (guids included) are unchanged', () => {
    const rows = densityRows(points, player);
    for (const n of DENSITY_STEPS.filter((x) => x <= 100)) {
      const s = buildDensityScenario(n);
      expect(sha(s.population.fixed), `${n} fixed`).toBe(GOLDEN[n].fixed);
      expect(sha(s.population.expect), `${n} expect`).toBe(GOLDEN[n].expect);
      expect(sha(rows.filter((r) => r.realm === 100 + n / 10).map((r) => [r.guid, r.point.wcid, r.cell, r.x, r.y, r.z, r.heading])), `${n} rows`).toBe(GOLDEN[n].rows);
    }
  });
  it('the appended 20: counts are the 120 table less the first block, 14 near / 6 far, every spot clear of the frozen 100 (spacing and stand rules, checked pairwise)', () => {
    const extra = points.slice(100);
    expect(extra).toHaveLength(20);
    expect(countByWcid(extra)).toEqual(Object.fromEntries(Object.keys(byWcid).map((w) => [w, byWcid120[w] - byWcid[w]]).filter(([, c]) => (c as number) > 0)));
    expect(extra.filter((p) => p.band === 'near')).toHaveLength(14);
    expect(extra.map((p) => p.order).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, k) => 100 + k));
    for (const a of extra) for (const b of first100) {
      expect(Math.hypot(a.spot.x - b.spot.x, a.spot.y - b.spot.y)).toBeGreaterThanOrEqual(body(a.wcid) + body(b.wcid) + 1 - 1e-9);
      expect(Math.hypot(a.stand.x - b.spot.x, a.stand.y - b.spot.y)).toBeGreaterThanOrEqual(body(b.wcid) + 1 - 1e-9);
      expect(Math.hypot(b.stand.x - a.spot.x, b.stand.y - a.spot.y)).toBeGreaterThanOrEqual(body(a.wcid) + 1 - 1e-9);
    }
  });
  it('densities 110 and 120 are pinned: counts and the 20 appended (wcid, band, spot) in order', () => {
    expect(countByWcid(points.slice(0, 110))).toEqual({ '1002840': 14, '1002842': 16, '1002843': 9, '1002845': 2, '1002846': 29, '1003650': 18, '1003652': 22 });
    expect(countByWcid(points)).toEqual({ '1002840': 15, '1002842': 17, '1002843': 10, '1002845': 2, '1002846': 32, '1003650': 20, '1003652': 24 });
    expect(points.slice(100).map((p) => `${p.wcid}:${p.band}:${p.spot.x},${p.spot.y}`)).toMatchSnapshot();
  });
});

describe('the density order', () => {
  const prefix = (n: number): ReturnType<typeof densityOrder> => points.slice(0, n);
  it('is a permutation of the placed creatures', () => {
    expect(new Set(points.map((p) => p.order)).size).toBe(120);
  });
  it('makes every density a SUPERSET of the one below it (a prefix), by point identity', () => {
    for (let i = 1; i < DENSITY_STEPS.length; i++) {
      const lo = prefix(DENSITY_STEPS[i - 1]), hi = prefix(DENSITY_STEPS[i]);
      expect(hi.slice(0, lo.length)).toEqual(lo);
      expect(hi.length).toBe(lo.length + 10);
    }
  });
  it('keeps each density near-proportional: every wcid count is within 1 of N * share for 10-100, within 1.5 for 110 and 120 (share of the 120 table)', () => {
    for (const n of DENSITY_STEPS) {
      const have = countByWcid(prefix(n));
      const [table, total, tol] = n <= 100 ? [byWcid, DENSITY_BASE_TOTAL, 1] as const : [byWcid120, DENSITY_TOTAL, 1.5] as const;
      for (const [w, c] of Object.entries(table)) expect(Math.abs((have[w] ?? 0) - (n * c) / total), `${n} / ${w}`).toBeLessThanOrEqual(tol);
    }
  });
  it('spreads near and far: each density holds about 69% near (within 2 creatures of N * 69 / 100 + 1); 110 and 120 about 69% of 110 / 120 (77 and 83 near)', () => {
    expect(prefix(110).filter((p) => p.band === 'near')).toHaveLength(77);
    for (const n of DENSITY_STEPS.filter((x) => x <= 100)) {
      const near = prefix(n).filter((p) => p.band === 'near').length;
      expect(Math.abs(near - (n * 69) / 100), `${n}`).toBeLessThanOrEqual(2.5);
      expect(n - near).toBeGreaterThanOrEqual(2);
    }
  });
  it('is pinned: the first 10 creatures (wcid, spot) so a change to the rule shows', () => {
    expect(prefix(10).map((p) => `${p.wcid}:${p.band}:${p.spot.x},${p.spot.y}`)).toMatchSnapshot();
  });
  it('densityOrder is a pure function of the points (reversing the input order of equal placement gives the same order)', () => {
    expect(densityOrder([...first100].reverse()).map((p) => p.order)).toEqual(first100.map((p) => p.order));
  });
});

describe('the ml-density scenario files', () => {
  const x2 = (): PerfScenario => loadScenario(X2_NAME);
  it('are byte-identical to the generator (so --check covers them), one per density, realm 100 + N / 10 (the control is N = 0, realm 100)', () => {
    for (const n of DENSITY_ALL) {
      expect(readFileSync(join(SCENARIO_DIR, `${densityName(n)}.json`), 'utf8'), String(n)).toBe(densityScenarioFile(n));
      expect(loadScenario(densityName(n)).realm).toBe(100 + n / 10);
    }
    expect(DENSITY_ALL.map(densityRealm)).toEqual([100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112]);
  });
  it('differ from ml-fight-replay-x2 only in name, realm, prep (@reload-realms FIRST, then the x2 prep), population and notes; no spawn, no crowdId, no combat', () => {
    for (const n of DENSITY_ALL) {
      const d = loadScenario(densityName(n)), x = x2();
      for (const k of ['teleport', 'heading', 'pitch', 'cameraDistance', 'preset', 'tier', 'pins', 'measure', 'source'] as const) expect(d[k], `${n} ${k}`).toEqual(x[k]);
      expect(d.prep, `${n} prep`).toEqual([DENSITY_RELOAD_PREP, ...x.prep!]);
      expect(d.prep![0]).toBe('@reload-realms');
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
    const want = first100.map((p) => `${p.wcid}:${(Math.round((p.spot.x - player.x) * 100) / 100).toFixed(2)},${(Math.round((p.spot.y - player.y) * 100) / 100).toFixed(2)}`).sort();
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
    const objs = placed().slice(2); // creatures 0 and 1 never loaded: 2 missing of 30, more than the 1 that is tolerated (max(1, floor(3 percent)))
    const natural: PopObject = { guid: 0x80003000, wcid: spots[0].wcid, x: spots[0].wx + 4, z: spots[0].wz };
    const snap = fixedCrowdSnapshotOf(d, [...objs, natural]);
    expect(FIXED_MATCH_M).toBe(1);
    expect(snap.members).toHaveLength(28);
    expect(snap.planned).toBe(30);
    expect(snap.emptySpots!.map((e) => e.index)).toEqual([0, 1]);
    const v = judgeStationarity(snap, snap);
    expect(v.stationary).toBe(false);
    expect(v.reasons.join(' ')).toMatch(/only 28 of the 30 planned/);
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
  it('is ONE transaction: DELETE instance rows, DELETE realm rows, INSERT realms 100-112, the realm-1 copy, then the extras, in that order (FK: realm rows before instance rows)', () => {
    const at = (needle: string): number => { const i = text.indexOf(needle); expect(i, needle).toBeGreaterThan(-1); return i; };
    const order = [at('START TRANSACTION;'), at('DELETE FROM `landblock_instance_realm` WHERE `realm_id` BETWEEN 100 AND 112;'), at('DELETE FROM `realm` WHERE `id` BETWEEN 100 AND 112;'), at('INSERT INTO `realm` (`id`, `type`, `name`, `parent_realm_id`, `default_strip_statics`, `default_strip_encounters`) VALUES'), at('SELECT r.`id`, l.`guid`'), at('-- realm 101: 10 extra creatures'), at('COMMIT;')];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text.match(/START TRANSACTION;/g)).toHaveLength(1);
    expect(text).not.toMatch(/PLACEHOLDER/);
  });
  it('inserts thirteen realm rows (100 = control ... 112), type 1, no parent, both strip defaults on', () => {
    const realmRows = text.split('\n').filter((l) => /^ {2}[ ,] \(1\d\d, 1, 'Perf Density \d+', NULL, b'1', b'1'\)$/.test(l));
    expect(realmRows).toHaveLength(13);
    expect(realmRows[0]).toContain("(100, 1, 'Perf Density 0'");
    expect(realmRows[10]).toContain("(110, 1, 'Perf Density 100'");
    expect(realmRows[12]).toContain("(112, 1, 'Perf Density 120'");
  });
  it('copies realm 1 into every density realm for the eight neighbourhood landblocks, never inserting the generated `landblock` column', () => {
    expect(DENSITY_COPY_LANDBLOCKS.map((b) => b.toString(16))).toEqual(['14b2', '14b3', '14b4', '15b2', '15b3', '15b4', '16b3', '16b4']);
    expect(text).toContain('FROM `landblock_instance_realm` l JOIN `realm` r ON r.`id` BETWEEN 100 AND 112');
    expect(text).toContain('WHERE l.`realm_id` = 1 AND l.`landblock` IN (0x14B2,0x14B3,0x14B4,0x15B2,0x15B3,0x15B4,0x16B3,0x16B4);');
    for (const m of text.matchAll(/INSERT INTO `landblock_instance_realm`\n\s+\(([^)]*)\)/g)) expect(m[1]).not.toMatch(/landblock`/);
    expect(text.match(/INSERT INTO `landblock_instance_realm`/g)).toHaveLength(13); // the copy and twelve realms of extras
  });
  it('has N extra rows for realm 100 + N / 10 (780 in all, none for the control), every row is_Link_Child 0 in cell 0x15B3....', () => {
    const rows = insertRows(text);
    expect(rows).toHaveLength(780);
    expect(rows.filter((r) => r.includes('(100, '))).toHaveLength(0);
    for (const n of DENSITY_STEPS) expect(rows.filter((r) => r.includes(`(${densityRealm(n)}, `)), String(n)).toHaveLength(n);
    for (const r of rows) { expect(r).toMatch(/, 0\) \/\*/); expect(r).toMatch(/, 0x15B3[0-9A-F]{4}, /); }
  });
  it('uses the coordinator guid scheme by default: realm 100 + i, creature j -> 0x715B3000 | (0x7FF - (5 i (i - 1) + j))', () => {
    expect(DENSITY_GUID_BASE).toBe(0x715b37ff);
    const rows = densityRows(points, player);
    for (let i = 1; i <= 12; i++) rows.filter((r) => r.realm === 100 + i).forEach((r, j) => expect(r.guid, `${i}/${j}`).toBe((0x715b3000 | (0x7ff - (5 * i * (i - 1) + j))) >>> 0));
    expect(Math.min(...rows.map((r) => r.guid))).toBe(0x715b34f4);
    expect(Math.max(...rows.map((r) => r.guid))).toBe(0x715b37ff);
    // slot 0x7FF - 779 = 0x4F4 (realm 112, j 119). Slots 0x4F4-0x5D9 are free locally [obs 2026-12-09 mysql count query: 0 rows in ace_world.landblock_instance, landblock_instance_realm and ace_shard.biota for 0x715B34F4-0x715B35D9]
    expect(new Set(rows.map((r) => r.guid)).size).toBe(780);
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
    expect(Math.max(...up.map((r) => r.guid))).toBe(0x7f000000 + 779);
    expect(sql({ guidBase: 0x7f000000, guidDir: 'up' })).toContain('bottom-up');
    expect(text).toContain('top-down');
    const shared = densityRows(points, player, { guidBase: 0x7f000000, guidDir: 'up', guidScope: 'shared' });
    expect(new Set(shared.map((r) => r.guid)).size).toBe(120);
    expect(shared.filter((r) => r.guid === 0x7f000003).map((r) => r.realm)).toEqual(DENSITY_STEPS.map(densityRealm));
  });
  it('refuses a guid band that leaves the 32-bit range, and a nonsense base', () => {
    expect(() => sql({ guidBase: 0xfffffff0, guidDir: 'up' })).toThrow(/32-bit/);
    expect(() => sql({ guidBase: 10 })).toThrow(/32-bit/);
    expect(() => sql({ guidBase: 0 })).toThrow(/not a guid/);
  });
  it('ends with the operator notes: /reload-realms after applying, and the @telerealm then @teleloc entry', () => {
    const tail = text.slice(text.indexOf('COMMIT;'));
    expect(tail).toContain('@reload-realms');
    expect(tail).toContain('@telerealm <100 + N / 10>');
    expect(tail).toContain("@teleloc");
    expect(tail).toContain("perf-crowd-restore --crowd <scenario> --restore");
  });
  it('is pinned: the first INSERT row of realm 101 and the last of realm 112 (golden text)', () => {
    expect(insertRows(text)[0]).toMatchSnapshot();
    expect(insertRows(text)[779]).toMatchSnapshot();
  });
  it('uses only ASCII', () => { expect(/^[\x09\x0a\x20-\x7e]*$/.test(text)).toBe(true); });
});

describe('--density-spawncheck (densitySpawncheckRows)', () => {
  const rows = densitySpawncheckRows(points, player);
  it('has one tab-separated row per extra creature: realm, guid, wcid, setup, scale, state, cell, x, y, z, heading', () => {
    expect(rows).toHaveLength(780);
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

describe('the density combat scenarios (ml-density-<N>-combat, N = 50, 100, 120)', () => {
  const combat = (n: number): PerfScenario => loadScenario(densityCombatName(n));
  it('exist for 50, 100 and 120 only, byte-identical to the generator; N = 0 has none (the combat gate has no planned creatures to key on)', () => {
    expect(DENSITY_COMBAT_STEPS).toEqual([50, 100, 120]);
    for (const n of DENSITY_COMBAT_STEPS) expect(readFileSync(join(SCENARIO_DIR, `${densityCombatName(n)}.json`), 'utf8'), String(n)).toBe(densityCombatScenarioFile(n));
    expect(() => buildDensityCombatScenario(0)).toThrow(/has no combat scenario/);
    expect(() => buildDensityCombatScenario(10)).toThrow(/has no combat scenario/);
    expect(loadSet('density-combat')).toEqual(['ml-density-50-combat', 'ml-density-100-combat', 'ml-density-120-combat']);
    for (const set of ['density', 'nightly', 'captures']) for (const n of DENSITY_COMBAT_STEPS) expect(loadSet(set)).not.toContain(densityCombatName(n));
  });
  it('are the standing density scenario with the fight on: realm 100 + N / 10, prep @reload-realms then the combat prep, combat true, fixed and expect unchanged, settleMs >= the combat settle, no spawn', () => {
    for (const n of DENSITY_COMBAT_STEPS) {
      const c = combat(n), d = loadScenario(densityName(n));
      expect(c.realm).toBe(100 + n / 10);
      expect(c.prep).toEqual(['@god', '@reload-realms', '@attackable off']); // owner rule: god FIRST
      expect(c.prep!.indexOf('@god')).toBe(0);
      expect(c.prep!.indexOf('@god')).toBeLessThan(c.prep!.findIndex((x) => x.startsWith('@attackable')));
      expect(COMBAT_PREP).toContain('@god');
      expect(c.population.combat).toBe(true);
      expect(c.population.spawn).toBeUndefined();
      expect(c.population.fixed).toEqual(d.population.fixed);
      expect(c.population.expect).toEqual(d.population.expect);
      expect(c.measure.settleMs).toBe(Math.max(d.measure.settleMs ?? 0, COMBAT_SETTLE_MS));
      for (const k of ['teleport', 'heading', 'pitch', 'cameraDistance', 'preset', 'tier', 'pins', 'source'] as const) expect(c[k], `${n} ${k}`).toEqual(d[k]);
      expect(needsLocalOnly(c)).toBe(true);
    }
  });
  it('the notes carry the engagement estimate computed from the frozen spots, and the restore command', () => {
    const within = (n: number, m: number): number => points.slice(0, n).filter((p) => Math.hypot(p.spot.x - player.x, p.spot.y - player.y) <= m).length;
    expect([50, 100, 120].map((n) => within(n, DENSITY_WAKE_RANGE_M))).toEqual([11, 12, 12]);
    expect([50, 100, 120].map((n) => within(n, 4))).toEqual([1, 1, 1]);
    for (const n of DENSITY_COMBAT_STEPS) {
      const notes = combat(n).notes!;
      expect(notes).toContain(`${within(n, DENSITY_WAKE_RANGE_M)} of the ${n} spots are within ${DENSITY_WAKE_RANGE_M} m`);
      expect(notes).toContain(`perf-crowd-restore --crowd ml-density-${n}-combat --restore`);
      expect(notes).toContain('--settle-population');
    }
  });
  it('validation: combat needs a spawn OR fixed; a density scenario with combat and no crowd is refused', () => {
    const raw = (): Record<string, any> => JSON.parse(readFileSync(join(SCENARIO_DIR, 'ml-density-50-combat.json'), 'utf8'));
    expect(validateScenario(raw())).toEqual([]);
    const bad = raw(); delete bad.population.fixed;
    expect(validateScenario(bad).join('\n')).toMatch(/needs population\.spawn or population\.fixed/);
  });
  describe('the gate follows the pack by guid once it moves', () => {
    const d = combat(50);
    const spots = planSpawns({ teleport: d.teleport, heading: d.heading, population: { ...d.population, spawn: d.population.fixed } });
    const placed = (): PopObject[] => spots.map((sp, i) => ({ guid: 0x715b3000 + i, wcid: sp.wcid, x: sp.wx, z: sp.wz }));
    const walked = (): PopObject[] => placed().map((o) => ({ ...o, x: o.x + 400, z: o.z - 300 })); // the whole pack walked far from every planned spot
    it('the first read matches the planned spots; later reads are the same guids wherever they stand: 50 members, none lost', () => {
      resetFixedCrowdMemory(d);
      const start = fixedSnapshotFor(d, placed());
      expect(start.members).toHaveLength(50);
      const later = fixedSnapshotFor(d, walked());
      expect(later.members).toHaveLength(50);
      expect(later.members.map((m) => m.guid).sort()).toEqual(start.members.map((m) => m.guid).sort());
      expect(later.planned).toBe(50);
    });
    it('a creature that is gone by the end is missing (not silently replaced by a natural one): the same guids, one fewer', () => {
      resetFixedCrowdMemory(d);
      const start = fixedSnapshotFor(d, placed());
      const end = fixedSnapshotFor(d, [...walked().slice(1), { guid: 0x80000001, wcid: spots[0].wcid, x: spots[0].wx + 400, z: spots[0].wz - 300 }]);
      expect(end.members).toHaveLength(49);
      expect(start.members.filter((m) => !end.members.some((e) => e.guid === m.guid))).toHaveLength(1);
    });
    it('the STANDING scenario is unchanged: matching by planned spot, so the walked pack reads as 0 members', () => {
      const standing = loadScenario('ml-density-50');
      expect(fixedSnapshotFor(standing, placed()).members).toHaveLength(50);
      expect(fixedSnapshotFor(standing, walked()).members).toHaveLength(0);
    });
    it('resetFixedCrowdMemory makes a reused scenario object start over', () => {
      resetFixedCrowdMemory(d);
      fixedSnapshotFor(d, placed());
      resetFixedCrowdMemory(d);
      expect(fixedSnapshotFor(d, walked()).members).toHaveLength(0); // matched by spot again, and the pack is not on its spots
    });
    it('judgeCombat on a fixed pack: 50 found at the start (= expect total) and engaged >= 5 in every slice passes; 49 found is a tolerated shortfall, 48 fails on the planned size', () => {
      const total = Object.values(d.population.expect!.byWcid).reduce((a, b) => a + b, 0);
      expect(total).toBe(50);
      const rec = (engaged: number) => ({ step: { kind: 'base', ablation: null }, probe: { members: 50, engaged, nearestM: 1 }, meters: { 'chat-append': { lines: 9 } } }) as any;
      expect(judgeCombat([rec(8), rec(9)], { startCount: 50, endCount: 50, missing: [], maxMoveM: 9 }, 4, total).ok).toBe(true);
      const short = judgeCombat([rec(8)], { startCount: 49, endCount: 49, missing: [], maxMoveM: 9 }, 4, total);
      expect(short.ok).toBe(true); // 1 missing of 50 is tolerated (max(1, floor(3 percent)) = 1)
      expect(short.found).toBe(49); expect(short.planned).toBe(50);
      const tooShort = judgeCombat([rec(8)], { startCount: 48, endCount: 48, missing: [], maxMoveM: 9 }, 4, total);
      expect(tooShort.ok).toBe(false);
      expect(tooShort.reasons.join(' ')).toMatch(/48 member\(s\) at the start, the scenario expects 50/);
      expect(judgeCombat([rec(2)], { startCount: 50, endCount: 50, missing: [], maxMoveM: 9 }, 4, total).ok).toBe(false);
    });
  });
});

describe('the tolerated shortfall of density creatures (owner ruling 2026-12-09: max(1, floor(3 percent)) missing is not an invalid run)', () => {
  it('maxMissingPlanned: 1 for 30 and 50, 3 for 100 and 120; the combat gate has the same numbers', () => {
    expect([30, 50, 100, 120].map(maxMissingPlanned)).toEqual([1, 1, 3, 3]);
    expect([34, 66, 99, 120].map(maxMissingPlanned)).toEqual([1, 1, 2, 3]); // floor(3 percent): 1.02, 1.98, 2.97, 3.6
    expect([30, 50, 100, 120].map(combatMaxMissing)).toEqual([1, 1, 3, 3]);
  });
  const sc = (n: number): PerfScenario => loadScenario(`ml-density-${n}`);
  const world = (s: PerfScenario, drop: number): { objs: PopObject[]; planned: number } => {
    const sp = planSpawns({ teleport: s.teleport, heading: s.heading, population: { ...s.population, spawn: s.population.fixed } });
    return { objs: sp.slice(drop).map((p, i) => ({ guid: 0x715b3000 + drop + i, wcid: p.wcid, x: p.wx, z: p.wz })), planned: sp.length };
  };
  it('the standing stationarity gate at the boundary: 100 planned, 3 missing passes (found/planned and the empty spot indices recorded), 4 missing refuses', () => {
    const s = sc(100);
    const ok = fixedCrowdSnapshotOf(s, world(s, 3).objs);
    expect(ok.planned).toBe(100);
    const v = judgeStationarity(ok, ok);
    expect(v.stationary).toBe(true);
    expect([v.found, v.planned]).toEqual([97, 100]);
    expect(v.emptySpots!.map((e) => e.index)).toEqual([0, 1, 2]);
    expect(v.emptySpots![0]).toMatchObject({ index: 0, wcid: expect.any(Number), x: expect.any(Number), z: expect.any(Number) });
    const bad = fixedCrowdSnapshotOf(s, world(s, 4).objs);
    const w = judgeStationarity(bad, bad);
    expect(w.stationary).toBe(false);
    expect(w.reasons.join(' ')).toMatch(/only 96 of the 100 planned.*more than the 3 missing/);
  });
  it('120 planned: 3 missing passes, 4 refuse (floor(3.6) = 3)', () => {
    const s = sc(120);
    const three = fixedCrowdSnapshotOf(s, world(s, 3).objs), four = fixedCrowdSnapshotOf(s, world(s, 4).objs);
    expect(judgeStationarity(three, three).stationary).toBe(true);
    expect(judgeStationarity(four, four).stationary).toBe(false);
  });
  it('50 planned: 1 missing passes, 2 refuse (floor(3 percent) is 1)', () => {
    const s = sc(50);
    const one = fixedCrowdSnapshotOf(s, world(s, 1).objs), two = fixedCrowdSnapshotOf(s, world(s, 2).objs);
    expect(judgeStationarity(one, one).stationary).toBe(true);
    expect(judgeStationarity(two, two).stationary).toBe(false);
  });
  it('a scenario that lists no density plan records no found/planned (ablate.json of a spawn crowd is unchanged)', () => {
    const v = judgeStationarity({ members: [{ guid: 1, wcid: 1, x: 0, z: 0 }], posHash: 'a' }, { members: [{ guid: 1, wcid: 1, x: 0, z: 0 }], posHash: 'a' });
    expect('found' in v).toBe(false);
  });
  it('the combat verdict at the boundary: 120 expected, 117 found passes and records 117/120, 116 refuses', () => {
    const rec = (e: number) => ({ step: { kind: 'base', ablation: null }, probe: { members: 117, engaged: e, nearestM: 1 }, meters: { 'chat-append': { lines: 9 } } }) as any;
    const ok = judgeCombat([rec(8)], { startCount: 117, endCount: 117, missing: [], maxMoveM: 5 }, 4, 120);
    expect(ok.ok).toBe(true); expect([ok.found, ok.planned]).toEqual([117, 120]);
    const bad = judgeCombat([rec(8)], { startCount: 116, endCount: 116, missing: [], maxMoveM: 5 }, 4, 120);
    expect(bad.ok).toBe(false);
    expect(bad.reasons.join(' ')).toMatch(/116 member\(s\) at the start, the scenario expects 120 \(at most 3 missing/);
    expect(judgeCombat([rec(8)], { startCount: 121, endCount: 121, missing: [], maxMoveM: 5 }, 4, 120).ok).toBe(false); // more than planned is not a shortfall
  });
});

describe('the duplicate density-100 realms (113-115, for rotating combat runs)', () => {
  const dups = densityDupRows(points, player);
  const orig = densityRows(points, player).filter((r) => r.realm === densityRealm(DENSITY_DUP_N));
  const text = densityDupSql(points, player);
  it('are realms 113, 114, 115, past every original density realm (100-112)', () => {
    expect(DENSITY_DUP_COUNT).toBe(3);
    expect(densityDupRealms()).toEqual([113, 114, 115]);
    expect(DENSITY_DUP_FIRST_REALM).toBeGreaterThan(Math.max(...DENSITY_ALL.map(densityRealm)));
    expect(densityRealm(DENSITY_DUP_N)).toBe(110); // the original density-100 realm they copy
  });
  it('hold the SAME 100 creatures as density 100 (wcid, cell, x, y, z, heading), in the same order, in every duplicate', () => {
    expect(orig).toHaveLength(100);
    const key = (r: { point: { wcid: number }; cell: number; x: number; y: number; z: number; heading: number }): unknown[] => [r.point.wcid, r.cell, r.x, r.y, r.z, r.heading];
    for (const realm of densityDupRealms()) {
      const mine = dups.filter((r) => r.realm === realm);
      expect(mine, String(realm)).toHaveLength(100);
      expect(mine.map(key), String(realm)).toEqual(orig.map(key));
    }
  });
  it('have their own guids: 0x715B33C8-0x715B34F3 (creature j of duplicate i = 0x715B34F3 - (100 i + j)), 300 distinct, none inside the originals\' 0x715B34F4-0x715B37FF band', () => {
    expect(DENSITY_DUP_GUID_BASE).toBe(0x715b34f3);
    dups.forEach((r, n) => expect(r.guid, String(n)).toBe(0x715b34f3 - n));
    expect(Math.min(...dups.map((r) => r.guid))).toBe(0x715b33c8);
    expect(Math.max(...dups.map((r) => r.guid))).toBe(0x715b34f3);
    expect(new Set(dups.map((r) => r.guid)).size).toBe(300);
    const originals = new Set(densityRows(points, player).map((r) => r.guid));
    expect(originals.size).toBe(780);
    expect(dups.filter((r) => originals.has(r.guid))).toEqual([]);
    expect(Math.min(...originals)).toBe(0x715b34f4);
  });
  it('the SQL rebuilds ONLY realms 113-115 (never 100-112), one transaction, 3 realm rows, 300 creature rows with the realm and guid of densityDupRows', () => {
    expect(text).toContain('DELETE FROM `landblock_instance_realm` WHERE `realm_id` BETWEEN 113 AND 115;');
    expect(text).toContain('DELETE FROM `realm` WHERE `id` BETWEEN 113 AND 115;');
    expect(text.match(/^DELETE FROM/gm)).toHaveLength(2);
    const delLines = text.split('\n').filter((l) => l.includes('DELETE'));
    expect(delLines).toHaveLength(2);
    for (const l of delLines) expect(l, l).toMatch(/BETWEEN 113 AND 115;$/);
    // every realm predicate in the file: the scoped DELETEs, the join, and the realm-1 SOURCE of the copy
    const preds = [...text.matchAll(/(?:`realm_id`|r\.`id`|`id`)\s*(=|BETWEEN|>=|<=|<|>|IN)\s*(\d+(?: AND \d+)?)/g)].map((m) => `${m[1]} ${m[2]}`);
    expect([...new Set(preds)].sort()).toEqual(['= 1', 'BETWEEN 113 AND 115']);
    expect(text).not.toMatch(/BETWEEN 1(00|0\d|1[0-2]) AND/);
    expect(text.match(/^START TRANSACTION;$/gm)).toHaveLength(1);
    expect(text.match(/^COMMIT;$/gm)).toHaveLength(1);
    const realmRows = text.split('\n').filter((l) => /^ {2}[ ,] \(11[345], 1, 'Perf Density 100 copy 11[345]', NULL, b'1', b'1'\)$/.test(l));
    expect(realmRows).toHaveLength(3);
    const rows = text.split('\n').filter((l) => /^ {2}[ ,] \(11[345], 0x/.test(l));
    expect(rows).toHaveLength(300);
    rows.forEach((l, i) => expect(l.startsWith(`  ${i % 100 === 0 ? ' ' : ','} (${dups[i].realm}, 0x${dups[i].guid.toString(16).toUpperCase()}, ${dups[i].point.wcid}, `), l).toBe(true));
    expect(text).toContain('FROM `landblock_instance_realm` l JOIN `realm` r ON r.`id` BETWEEN 113 AND 115');
    expect(text).toContain(`WHERE l.\`realm_id\` = 1 AND l.\`landblock\` IN (${DENSITY_COPY_LANDBLOCKS.map((b) => '0x' + b.toString(16).toUpperCase()).join(',')});`);
    expect(/^[\x09\x0a\x20-\x7e]*$/.test(text)).toBe(true);
  });
  it('refuses a guid band that leaves the 32-bit range', () => {
    expect(() => densityDupSql(points, player, { guidBase: 0xfffffff0, guidDir: 'up' })).toThrow(/32-bit/);
  });
  it('refuses any guid inside the originals\' band 0x715B34F4-0x715B37FF (--guid-dir up from the default base, or a base inside the band), and the header states the computed band', () => {
    expect(DENSITY_ORIGINAL_BAND_LO).toBe(0x715b34f4);
    expect(DENSITY_ORIGINAL_BAND_HI).toBe(0x715b37ff);
    expect(() => densityDupSql(points, player, { guidDir: 'up' })).toThrow(/overlap/);
    expect(() => densityDupSql(points, player, { guidBase: 0x715b3600 })).toThrow(/overlap/);
    expect(() => densityDupSql(points, player, { guidBase: 0x715b3500, guidDir: 'up' })).toThrow(/overlap/);
    expect(() => densityDupSql(points, player, { guidBase: 0x715b34f3 + 1 })).toThrow(/overlap/); // one guid of the first duplicate lands on the band's low edge
    expect(() => densityDupSql(points, player, { guidBase: 0x715b34f3 })).not.toThrow();
    expect(() => densityDupSql(points, player, { guidBase: 0x715b30ff })).not.toThrow(); // wholly below the band
    expect(text).toContain("disjoint from --density-sql's 0x715B34F4-0x715B37FF");
  });
  it('the CLI accepts no guid flags for --density-dup-sql (exit 2, nothing written)', () => {
    // One real process proves the exit code reaches the shell; the other flags run main() in-process on a swapped argv (each spawn cost ~4 s of tsx start-up).
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'tools/gen-ml-fight-replay.ts', '--density-dup-sql', '--guid-dir', 'up'], { encoding: 'utf8' });
    expect(r.status, '--guid-dir up').toBe(2);
    expect(r.stderr, '--guid-dir up').toContain('not accepted');
    const argv = process.argv;
    const errs: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
    try {
      for (const f of ['--guid-dir up', '--guid-base 0x715B3000', '--guid-scope shared']) {
        errs.length = 0;
        process.argv = [argv[0], 'tools/gen-ml-fight-replay.ts', '--density-dup-sql', ...f.split(' ')];
        expect(genMain(), f).toBe(2);
        expect(errs.join('\n'), f).toContain('not accepted');
      }
    } finally { process.argv = argv; spy.mockRestore(); }
  });
  it('combat scenario files are byte-identical to the generator, and are ml-density-100-combat with only name, realm and notes changed', () => {
    const o = loadScenario(densityCombatName(DENSITY_DUP_N));
    for (const realm of densityDupRealms()) {
      expect(densityDupCombatName(realm)).toBe(`ml-density-100-combat-r${realm}`);
      expect(readFileSync(join(SCENARIO_DIR, `${densityDupCombatName(realm)}.json`), 'utf8'), String(realm)).toBe(densityDupCombatScenarioFile(realm));
      const d = loadScenario(densityDupCombatName(realm));
      expect(d.name).toBe(densityDupCombatName(realm));
      expect(d.realm).toBe(realm);
      expect(d.notes).not.toBe(o.notes);
      expect({ ...d, name: '', realm: 0, notes: '' }).toEqual({ ...o, name: '', realm: 0, notes: '' });
      expect(d.prep).toEqual(['@god', '@reload-realms', '@attackable off']); // the reload is what teaches the server the duplicate realm
      expect(d.population.combat).toBe(true);
      expect(d.population.fixed).toEqual(o.population.fixed);
      expect(d.notes).toContain(`realm ${realm}`);
      expect(d.notes).toContain(`perf-crowd-restore --crowd ${densityDupCombatName(realm)} --restore`);
      expect(d.notes).not.toContain('--crowd ml-density-100-combat --restore');
    }
    expect(() => buildDensityDupCombatScenario(110)).toThrow(/not a duplicate/);
    expect(() => buildDensityDupCombatScenario(116)).toThrow(/not a duplicate/);
  });
  it('the set density-100-combat-rotation lists the three and no other set does', () => {
    expect(loadSet('density-100-combat-rotation')).toEqual(densityDupRealms().map(densityDupCombatName));
    for (const set of ['density', 'density-combat', 'nightly', 'captures', 'crowd', 'pinned', 'autoplay']) for (const r of densityDupRealms()) expect(loadSet(set)).not.toContain(densityDupCombatName(r));
  });
  it('the originals are untouched by the duplicate work: densitySql still deletes 100-112 and keeps its 780 guids', () => {
    const t = densitySql(points, player);
    expect(t).toContain('DELETE FROM `realm` WHERE `id` BETWEEN 100 AND 112;');
    expect(densityRows(points, player)).toHaveLength(780);
  });
});
