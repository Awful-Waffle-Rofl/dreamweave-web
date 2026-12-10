/**
 * perf-lab particle sweep (tools/gen-particle-sweep.ts, perf-lab/scenarios/particles-*.json, the `particle-sweep` set). No browser, no server, no database.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  POSES, SWEEP_FIRST_REALM, SWEEP_GUID_BASE, SWEEP_MAX, SWEEP_ORIGINAL_BAND_LO, VARIANTS, WEDGE_GAP_M, WEDGE_HALF_DEG, basePlayer, buildSweepScenario, placements, sweepName, sweepNames, sweepRealms, sweepRows,
  sweepScenarioFile, sweepSql,
} from '../tools/gen-particle-sweep.ts';
import { SCENARIO_DIR, loadScenario, loadSet, parseTeleport, validateScenario } from '../tools/lib/perf-scenario.ts';
import { TERRAIN_BLOCK_M } from '../tools/lib/ml-fight-terrain.ts';

const all = placements();
const player = basePlayer();

describe('the particle sweep layout', () => {
  it('holds 100 placements, each in the wedge ahead of the base heading, in the landblock, at least the gap from every other', () => {
    expect(all).toHaveLength(SWEEP_MAX);
    for (const m of all) {
      const off = Math.abs(((m.bearingDeg - player.heading + 540) % 360) - 180);
      expect(off, `bearing ${m.bearingDeg}`).toBeLessThanOrEqual(WEDGE_HALF_DEG + 0.5);
      expect(m.x).toBeGreaterThan(0); expect(m.x).toBeLessThan(TERRAIN_BLOCK_M);
      expect(m.y).toBeGreaterThan(0); expect(m.y).toBeLessThan(TERRAIN_BLOCK_M);
    }
    let min = Infinity;
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) min = Math.min(min, Math.hypot(all[i].x - all[j].x, all[i].y - all[j].y));
    expect(min).toBeGreaterThanOrEqual(WEDGE_GAP_M * 0.95);
  });

  it('every count is a superset of the one below: the offsets of N are the first N of the 100', () => {
    const offsets = (name: string): unknown[] => loadScenario(name).population.fixed![0].offsets!;
    const full = offsets('particles-moarsman-n100-face');
    expect(full).toHaveLength(100);
    for (const n of [10, 25, 50]) expect(offsets(`particles-moarsman-n${n}-face`)).toEqual(full.slice(0, n));
  });

  it('spreads the first ten over the depth of the wedge rather than the first rows (an R2 ranking, not row order)', () => {
    const d = all.slice(0, 10).map((m) => m.distM);
    expect(Math.max(...d) - Math.min(...d)).toBeGreaterThan(25);
  });
});

describe('the particle sweep scenarios', () => {
  it('are 2 poses per realm over 9 realms (control, Moarsman 10/25/50/100, four other kinds at 100), all valid and in the set', () => {
    expect(sweepRealms().map((r) => r.realm)).toEqual([120, 121, 122, 123, 124, 125, 126, 127, 128]);
    expect(sweepNames()).toHaveLength(18);
    expect(loadSet('particle-sweep')).toEqual(sweepNames());
    for (const n of sweepNames()) expect(validateScenario(JSON.parse(readFileSync(join(SCENARIO_DIR, `${n}.json`), 'utf8'))), n).toEqual([]);
  });

  it('match what the generator makes byte for byte', () => {
    for (const r of sweepRealms()) for (const pose of POSES) {
      expect(readFileSync(join(SCENARIO_DIR, `${sweepName(r, pose)}.json`), 'utf8'), sweepName(r, pose)).toBe(sweepScenarioFile(r, pose));
    }
  });

  it('differ between poses only by heading, teleport quaternion and name: away is the face heading turned 180 degrees, the position is the same', () => {
    for (const r of sweepRealms()) {
      const face = buildSweepScenario(r, 'face'), away = buildSweepScenario(r, 'away');
      expect(Math.abs(((away.heading - face.heading + 540) % 360) - 180)).toBeCloseTo(180, 1);
      const a = parseTeleport(face.teleport), b = parseTeleport(away.teleport);
      expect([b.cell, b.x, b.y, b.z]).toEqual([a.cell, a.x, a.y, a.z]);
      expect({ ...away, name: '', heading: 0, teleport: '', notes: '' }).toEqual({ ...face, name: '', heading: 0, teleport: '', notes: '' });
    }
  });

  it('the control has no creatures and no fixed crowd; a count scenario plans exactly its count of the variant wcid and expects it', () => {
    const c = loadScenario('particles-n0-face');
    expect(c.population.fixed).toBeUndefined();
    expect(c.population.expect!.byWcid).toEqual({});
    for (const v of VARIANTS) for (const n of v.counts) {
      const s = loadScenario(`particles-${v.tag}-n${n}-face`);
      expect(s.population.fixed).toHaveLength(1);
      expect(s.population.fixed![0].wcid).toBe(v.wcid);
      expect(s.population.fixed![0].offsets).toHaveLength(n);
      expect(s.population.expect!.byWcid).toEqual({ [String(v.wcid)]: n });
    }
  });

  it('first prep command reloads the realms and the character stays unattackable (no combat)', () => {
    for (const n of sweepNames()) {
      const s = loadScenario(n);
      expect(s.prep).toEqual(['@reload-realms', '@attackable off']);
      expect(s.population.combat).toBeUndefined();
    }
  });
});

describe('the particle sweep SQL', () => {
  const sql = sweepSql();
  const rows = sweepRows();

  it('touches only realms 120-128, one creature row per planned creature, unique guids below the density duplicates', () => {
    expect(rows).toHaveLength(10 + 25 + 50 + 100 + 4 * 100);
    expect(new Set(rows.map((r) => r.guid)).size).toBe(rows.length);
    expect(Math.max(...rows.map((r) => r.guid))).toBe(SWEEP_GUID_BASE);
    expect(Math.max(...rows.map((r) => r.guid))).toBeLessThan(SWEEP_ORIGINAL_BAND_LO);
    expect(sql).toContain(`DELETE FROM \`landblock_instance_realm\` WHERE \`realm_id\` BETWEEN ${SWEEP_FIRST_REALM} AND ${SWEEP_FIRST_REALM + 8};`);
    expect(sql).toContain(`DELETE FROM \`realm\` WHERE \`id\` BETWEEN ${SWEEP_FIRST_REALM} AND ${SWEEP_FIRST_REALM + 8};`);
    for (const line of sql.split('\n')) expect(line).not.toMatch(/\bDELETE\b.*\b1[01][0-9]\b/);
  });

  it('puts each realm\'s rows at the positions its scenario plans (cell, x, y)', () => {
    const real = sweepRealms().find((r) => r.variant?.tag === 'moarsman' && r.count === 25)!;
    const mine = rows.filter((r) => r.realm === real.realm);
    expect(mine).toHaveLength(25);
    expect(mine.map((r) => r.m.eastM)).toEqual(loadScenario('particles-moarsman-n25-face').population.fixed![0].offsets!.map((o) => o.eastM));
  });
});
