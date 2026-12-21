/**
 * AUTO-PLAY.jump-calc (phase 1) - the jump calculation's golden values, the retail captures, the inverse's round trip
 * and its refusals (packages/renderer/src/agent/jumpCalc.ts).
 *
 * The golden tables were computed by hand from the formulas (not by the module): run rate
 * (S/(S+200) * 11 * LoadMod + 4) / 4, jump height LoadMod * (S/(S+1300) * 22.2 + 0.05), vz = sqrt(19.6 h), and the
 * state velocity of CMotionInterp::get_state_velocity @ 00527d50 (walk 3.12, run 4 x run rate, backward -0.65 of the
 * walk, sidestep 1.25 x the 1.248 rate, a run's rate scaled by the run rate and clamped to 3.0 before the 1.25, the
 * vector capped at 4 x run rate). Each value is pinned to 4 decimals.
 *
 * Parity with the live CameraController / RemoteMotion and the flat-ground flights: tests/verify-jump-calc-parity.ts.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getClientRunRate, getJumpHeight, getPlayerRunRate } from '@ac/shared';
import {
  JUMP_MODES, WHY, canJump, heightAt, jumpStatsFrom, jumpTrajectory, launchUp, modeAngle, modeVelocity, solveJump,
  type Gap, type JumpDir, type JumpMode, type JumpStats, type SolveOptions, type Trajectory,
} from '../packages/renderer/src/agent/jumpCalc.ts';
import { ACE_FALL_MODEL, fallDamage } from '../packages/renderer/src/agent/jumpPlan.ts';
import { MotionStance } from '../packages/renderer/src/animation/MotionCommands.ts';

const G = 9.8;
/** A pinned value to 4 decimals: the rounding of the 4-dp literal is the only slack. */
const at4 = (got: number, want: number): void => { expect(Math.abs(got - want)).toBeLessThanOrEqual(5e-5 + 1e-12); };

type Row = [JumpDir, 'run' | 'walk', number, number, number];

/** Jump 300, Run 300, load 0: run rate 2.65. [dir, pace, side, forward, speed] */
const TABLE_J300: Row[] = [
  ['F', 'run', 0.0000, 10.6000, 10.6000],
  ['B', 'run', 0.0000, -5.3742, 5.3742],
  ['L', 'run', -3.7500, 0.0000, 3.7500],
  ['R', 'run', 3.7500, 0.0000, 3.7500],
  ['FL', 'run', -3.5353, 9.9931, 10.6000],
  ['FR', 'run', 3.5353, 9.9931, 10.6000],
  ['BL', 'run', -3.7500, -5.3742, 6.5532],
  ['BR', 'run', 3.7500, -5.3742, 6.5532],
  ['F', 'walk', 0.0000, 3.1200, 3.1200],
  ['B', 'walk', 0.0000, -2.0280, 2.0280],
  ['L', 'walk', -1.5600, 0.0000, 1.5600],
  ['R', 'walk', 1.5600, 0.0000, 1.5600],
  ['FL', 'walk', -1.5600, 3.1200, 3.4883],
  ['FR', 'walk', 1.5600, 3.1200, 3.4883],
  ['BL', 'walk', -1.5600, -2.0280, 2.5586],
  ['BR', 'walk', 1.5600, -2.0280, 2.5586],
];

/** Jump 100, Run 100, load 1.5 (LoadMod 0.5): run rate 1.4583. */
const TABLE_J100_LOAD15: Row[] = [
  ['F', 'run', 0.0000, 5.8333, 5.8333],
  ['B', 'run', 0.0000, -2.9575, 2.9575],
  ['L', 'run', -2.2750, 0.0000, 2.2750],
  ['R', 'run', 2.2750, 0.0000, 2.2750],
  ['FL', 'run', -2.1195, 5.4347, 5.8333],
  ['FR', 'run', 2.1195, 5.4347, 5.8333],
  ['BL', 'run', -2.2750, -2.9575, 3.7313],
  ['BR', 'run', 2.2750, -2.9575, 3.7313],
  ['F', 'walk', 0.0000, 3.1200, 3.1200],
  ['B', 'walk', 0.0000, -2.0280, 2.0280],
  ['L', 'walk', -1.5600, 0.0000, 1.5600],
  ['R', 'walk', 1.5600, 0.0000, 1.5600],
  ['FL', 'walk', -1.5600, 3.1200, 3.4883],
  ['FR', 'walk', 1.5600, 3.1200, 3.4883],
  ['BL', 'walk', -1.5600, -2.0280, 2.5586],
  ['BR', 'walk', 1.5600, -2.0280, 2.5586],
];

/** Out of stamina (Jump skill 0, run skill 0): run rate 1.0 and the 0.35 m floor. */
const TABLE_EXHAUSTED: Row[] = [
  ['F', 'run', 0.0000, 4.0000, 4.0000],
  ['B', 'run', 0.0000, -2.0280, 2.0280],
  ['L', 'run', -1.5600, 0.0000, 1.5600],
  ['R', 'run', 1.5600, 0.0000, 1.5600],
  ['FL', 'run', -1.4534, 3.7266, 4.0000],
  ['FR', 'run', 1.4534, 3.7266, 4.0000],
  ['BL', 'run', -1.5600, -2.0280, 2.5586],
  ['BR', 'run', 1.5600, -2.0280, 2.5586],
  ['F', 'walk', 0.0000, 3.1200, 3.1200],
  ['B', 'walk', 0.0000, -2.0280, 2.0280],
  ['L', 'walk', -1.5600, 0.0000, 1.5600],
  ['R', 'walk', 1.5600, 0.0000, 1.5600],
  ['FL', 'walk', -1.5600, 3.1200, 3.4883],
  ['FR', 'walk', 1.5600, 3.1200, 3.4883],
  ['BL', 'walk', -1.5600, -2.0280, 2.5586],
  ['BR', 'walk', 1.5600, -2.0280, 2.5586],
];

const NONCOMBAT = MotionStance.NonCombat;
const noDamage = (): number => 0;
const aceDamage = (vz: number): number => fallDamage(vz, ACE_FALL_MODEL);

const stats300 = (): JumpStats => jumpStatsFrom({ jumpSkillCurrent: 300, staminaCurrent: 100, burden: 0, runRate: getPlayerRunRate(0, 300, false), stanceId: NONCOMBAT });
const stats100 = (): JumpStats => jumpStatsFrom({ jumpSkillCurrent: 100, staminaCurrent: 100, burden: 1.5, runRate: getPlayerRunRate(1.5, 100, false), stanceId: NONCOMBAT });
const statsExhausted = (): JumpStats => jumpStatsFrom({ jumpSkillCurrent: 300, staminaCurrent: 0, burden: 0, runRate: getPlayerRunRate(0, 300, true), stanceId: NONCOMBAT });

function checkTable(stats: JumpStats, table: Row[]): void {
  for (const [dir, pace, side, forward, speed] of table) {
    const v = modeVelocity({ dir, pace }, stats.runRate);
    const label = `${pace} ${dir}`;
    expect(Math.abs(v.side - side), `${label} side ${v.side}`).toBeLessThanOrEqual(5e-5 + 1e-12);
    expect(Math.abs(v.forward - forward), `${label} forward ${v.forward}`).toBeLessThanOrEqual(5e-5 + 1e-12);
    expect(Math.abs(Math.hypot(v.side, v.forward) - speed), `${label} speed`).toBeLessThanOrEqual(5e-5 + 1e-12);
    // The trajectory carries the same launch.
    const t = jumpTrajectory(stats, { dir, pace }, 1, 0, noDamage);
    expect(t.v.side).toBe(v.side);
    expect(t.v.forward).toBe(v.forward);
    at4(t.speed, speed);
  }
}

describe('the 16 modes: 8 directions x run and walk, each with its own speed', () => {
  it('JUMP_MODES lists every direction at both paces, then the standing jump', () => {
    expect(JUMP_MODES).toHaveLength(17);
    const moving = JUMP_MODES.filter((m) => m.dir !== 'none');
    expect(moving).toHaveLength(16);
    expect(new Set(moving.map((m) => `${m.dir}/${m.pace}`)).size).toBe(16);
    expect(JUMP_MODES.filter((m) => m.dir === 'none')).toHaveLength(1);
    expect(modeVelocity({ dir: 'none', pace: 'run' }, 2.65)).toEqual({ side: 0, forward: 0 });
  });

  it('Jump 300 / Run 300 / load 0 (run rate 2.65): the speed of every mode', () => {
    const s = stats300();
    at4(s.runRate, 2.65);
    checkTable(s, TABLE_J300);
  });

  it('Jump 100 / Run 100 / load 1.5 (run rate 1.4583): the speed of every mode', () => {
    const s = stats100();
    at4(s.runRate, 1.4583);
    checkTable(s, TABLE_J100_LOAD15);
  });

  it('out of stamina (Jump 0, run rate 1.0): the speed of every mode', () => {
    const s = statsExhausted();
    expect(s.jumpSkill).toBe(0);
    expect(s.runRate).toBe(1);
    checkTable(s, TABLE_EXHAUSTED);
  });

  it('the headline numbers of the first table (Jump 300, Run 300): 4.2125 m, 9.0865 m/s, 1.8544 s', () => {
    const s = stats300();
    at4(getJumpHeight(s.burden, s.jumpSkill, 1), 4.2125);
    at4(launchUp(s, 1), 9.0865);
    const t = jumpTrajectory(s, { dir: 'F', pace: 'run' }, 1, 0, noDamage);
    at4(t.v.up, 9.0865);
    at4(t.landing!.t, 1.8544);
    at4(t.apex, 4.2125);
    at4(t.tApex, 0.9272);
    at4(t.landing!.distance, 19.6566);
    at4(t.landing!.impactVz, -9.0865);
    at4(t.coast, 3.5384);
  });

  it('the second table\'s headline numbers (Jump 100, load 1.5): 0.8179 m, 4.0037 m/s, 0.8171 s', () => {
    const s = stats100();
    at4(getJumpHeight(s.burden, s.jumpSkill, 1), 0.8179);
    at4(launchUp(s, 1), 4.0037);
    at4(jumpTrajectory(s, { dir: 'F', pace: 'walk' }, 1, 0, noDamage).landing!.t, 0.8171);
  });

  it('out of stamina the jump is the 0.35 m floor: 2.6192 m/s and 0.5345 s, whatever the extent', () => {
    const s = statsExhausted();
    for (const e of [0.001, 0.3, 1]) {
      at4(launchUp(s, e), 2.6192);
      const t = jumpTrajectory(s, { dir: 'F', pace: 'run' }, e, 0, noDamage);
      at4(t.landing!.t, 0.5345);
      at4(t.apex, 0.35);
    }
  });

  it('modeAngle: ahead 0, right +pi/2, left -pi/2, back pi; the diagonals between', () => {
    const rr = 2.65;
    expect(modeAngle({ dir: 'F', pace: 'run' }, rr)).toBe(0);
    at4(modeAngle({ dir: 'R', pace: 'walk' }, rr), Math.PI / 2);
    at4(modeAngle({ dir: 'L', pace: 'run' }, rr), -Math.PI / 2);
    at4(Math.abs(modeAngle({ dir: 'B', pace: 'run' }, rr)), Math.PI);
    at4(modeAngle({ dir: 'FR', pace: 'walk' }, rr), Math.atan2(1.56, 3.12));
    at4(modeAngle({ dir: 'FR', pace: 'run' }, rr), Math.atan2(3.5353, 9.9931));
    expect(modeAngle({ dir: 'FL', pace: 'run' }, rr)).toBe(-modeAngle({ dir: 'FR', pace: 'run' }, rr));
    expect(modeAngle({ dir: 'none', pace: 'run' }, rr)).toBe(0);
  });
});

describe('the character state: stamina, stance and load', () => {
  it('no stamina is Jump skill 0; stamina left keeps the skill; run rate and load pass through', () => {
    expect(statsExhausted().jumpSkill).toBe(0);
    expect(stats300().jumpSkill).toBe(300);
    const s = jumpStatsFrom({ jumpSkillCurrent: 77, staminaCurrent: 1, burden: 0.4, runRate: 1.9, stanceId: NONCOMBAT });
    expect(s).toEqual({ jumpSkill: 77, runRate: 1.9, burden: 0.4, chargeSeconds: 1.0 });
  });

  it('the charge takes 0.8 s in the dual-wield stance 0x80000046 and 1.0 s in any other', () => {
    const f = (stanceId: number) => jumpStatsFrom({ jumpSkillCurrent: 100, staminaCurrent: 10, burden: 0, runRate: 1, stanceId }).chargeSeconds;
    expect(f(0x80000046)).toBe(0.8);
    expect(f(MotionStance.NonCombat)).toBe(1.0);
    expect(f(MotionStance.Magic)).toBe(1.0);
    expect(f(0x8000003e)).toBe(1.0);
    expect(f(0)).toBe(1.0);
  });

  it('the hold time is extent x the charge time', () => {
    const dual = jumpStatsFrom({ jumpSkillCurrent: 100, staminaCurrent: 10, burden: 0, runRate: 1, stanceId: 0x80000046 });
    expect(jumpTrajectory(dual, { dir: 'F', pace: 'run' }, 0.5, 0, noDamage).holdMs).toBeCloseTo(400, 9);
    expect(jumpTrajectory(stats300(), { dir: 'F', pace: 'run' }, 0.5, 0, noDamage).holdMs).toBeCloseTo(500, 9);
  });

  it('the extent clamps to [0.0002, 1] and a load of 2 or more cannot jump', () => {
    const s = stats300();
    expect(launchUp(s, 5)).toBe(launchUp(s, 1));
    expect(launchUp(s, -3)).toBe(launchUp(s, 0.0002));
    expect(jumpTrajectory(s, { dir: 'F', pace: 'run' }, 7, 0, noDamage).extent).toBe(1);
    expect(jumpTrajectory(s, { dir: 'F', pace: 'run' }, 0, 0, noDamage).extent).toBe(0.0002);
    expect(canJump({ ...s, burden: 1.99 })).toBe(true);
    expect(canJump({ ...s, burden: 2 })).toBe(false);
    expect(canJump({ ...s, burden: 3 })).toBe(false);
  });

  it('a jump that never reaches the landing height has no landing and no damage', () => {
    const s = stats300();
    const t = jumpTrajectory(s, { dir: 'F', pace: 'run' }, 0.1, 5, () => 99);
    expect(t.landing).toBeNull();
    expect(t.damage).toBe(0);
    expect(t.apex).toBeLessThan(5);
  });

  it('heightAt follows the arc: 0 at take-off, the apex halfway, 0 again at the landing', () => {
    const s = stats300();
    const t = jumpTrajectory(s, { dir: 'F', pace: 'walk' }, 1, 0, noDamage);
    expect(heightAt(t, 0)).toBe(0);
    at4(heightAt(t, t.landing!.distance / 2), t.apex);
    expect(Math.abs(heightAt(t, t.landing!.distance))).toBeLessThan(1e-9);
    expect(heightAt(t, t.landing!.distance + 1)).toBeLessThan(0);
    const up = jumpTrajectory(s, { dir: 'none', pace: 'run' }, 1, 0, noDamage);
    expect(heightAt(up, 0)).toBe(0);
    expect(heightAt(up, 1)).toBe(-Infinity);
  });
});

describe('the retail capture (retail-sweep-2026-10-08.json): the JumpPack velocity of the recorded jumps', () => {
  interface Jump { t: number; extent: number; v: number[] }
  const fixture = JSON.parse(readFileSync(resolve(__dirname, 'fixtures/movement-ab/retail-sweep-2026-10-08.json'), 'utf8')) as { scenarios: Record<string, { jumps: Jump[] }> };
  const jump = (name: string): Jump => fixture.scenarios[name].jumps[0];
  // The mover's Run rate is the capture's own (a W run launches at 6.54 = 4 x 1.635). Its Jump skill is not in the capture:
  // the two long charges (extent 0.908 -> 5.63 m/s, 0.807 -> 5.31 m/s) and the two standing charges (0.25 -> 2.96, 0.282 -> 3.14) all
  // give GetJumpHeight(1) = 1.782 m, which is Jump 110 with no load (110/1410 * 22.2 + 0.05); the Run skill that gives 1.635 is 60.
  const runRate = 6.54 / 4;
  const stats: JumpStats = jumpStatsFrom({ jumpSkillCurrent: 110, staminaCurrent: 50, burden: 0, runRate, stanceId: NONCOMBAT });
  const rows: [string, JumpMode][] = [
    ['sweep-jump-C', { dir: 'R', pace: 'run' }],
    ['sweep-jump-X', { dir: 'B', pace: 'run' }],
    ['sweep-jump-WC', { dir: 'FR', pace: 'run' }],
    ['sweep-jump-walkW', { dir: 'F', pace: 'walk' }],
    ['sweep-jump-W-releaseair', { dir: 'F', pace: 'run' }],
    ['sweep-jump-W-longcharge', { dir: 'F', pace: 'run' }],
    ['sweep-jump-charge-pressW', { dir: 'F', pace: 'run' }],
    ['sweep-jump-WD', { dir: 'F', pace: 'run' }],
  ];

  it('the run rate that launches W at 6.54 m/s is Run 60 (1.6346), within the capture\'s rounding', () => {
    expect(Math.abs(getClientRunRate(0, 60) - runRate)).toBeLessThan(0.001);
  });

  it.each(rows)('%s: the side and forward speed are retail\'s, +-0.01', (name, mode) => {
    const j = jump(name);
    const v = modeVelocity(mode, runRate);
    expect(Math.abs(v.side - j.v[0]), `side ${v.side} vs ${j.v[0]}`).toBeLessThanOrEqual(0.01 + 1e-9);
    expect(Math.abs(v.forward - j.v[1]), `forward ${v.forward} vs ${j.v[1]}`).toBeLessThanOrEqual(0.01 + 1e-9);
  });

  it.each(rows)('%s: the launch speed up is retail\'s at the recorded extent, +-0.01', (name) => {
    const j = jump(name);
    expect(Math.abs(launchUp(stats, j.extent) - j.v[2]), `up ${launchUp(stats, j.extent)} vs ${j.v[2]}`).toBeLessThanOrEqual(0.01 + 1e-9);
  });

  it('the named rows: run strafe right [2.55, 0], run back [0, -3.31], run forward+right [2.38, 6.09], walk forward [0, 3.12], up 2.62', () => {
    const c = modeVelocity({ dir: 'R', pace: 'run' }, runRate);
    expect([c.side, c.forward].map((x) => Math.round(x * 100) / 100)).toEqual([2.55, 0]);
    const x = modeVelocity({ dir: 'B', pace: 'run' }, runRate);
    expect(Math.abs(x.forward + 3.31)).toBeLessThanOrEqual(0.01);
    const wc = modeVelocity({ dir: 'FR', pace: 'run' }, runRate);
    expect([wc.side, wc.forward].map((v) => Math.round(v * 100) / 100)).toEqual([2.38, 6.09]);
    expect(modeVelocity({ dir: 'F', pace: 'walk' }, runRate)).toEqual({ side: 0, forward: 3.12 });
    for (const n of ['sweep-jump-C', 'sweep-jump-X', 'sweep-jump-WC', 'sweep-jump-walkW']) {
      expect(jump(n).v[2]).toBe(2.62);
      at4(launchUp(stats, jump(n).extent), 2.6192);
    }
  });

  it('the long charges: extent 0.908 gives 5.63 m/s up and 0.807 gives 5.31 m/s', () => {
    expect(Math.abs(launchUp(stats, 0.908) - 5.63)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(launchUp(stats, 0.807) - 5.31)).toBeLessThanOrEqual(0.01);
    // The two standing charges are on the same curve.
    expect(Math.abs(launchUp(stats, 0.25) - 2.96)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(launchUp(stats, 0.282) - 3.14)).toBeLessThanOrEqual(0.01);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The inverse: gap -> mode and extent
// ---------------------------------------------------------------------------------------------------------------

/** What a jump must do for `gap`, stated apart from the solver: it lands at or beyond the distance, clears the lip, reaches the height. */
function satisfies(t: Trajectory, gap: Gap): boolean {
  const c = gap.lip !== undefined ? (gap.lipClearance ?? 0) : 0;
  if (!t.landing || t.landing.distance < gap.distance - 1e-9) return false;
  if (t.apex < gap.rise + c - 1e-9) return false;
  if (gap.lip !== undefined && heightAt(t, gap.lip) < gap.rise + c - 1e-9) return false;
  return true;
}

const OPTS: SolveOptions = { maxDamage: 1e9, damageAt: noDamage };

describe('solveJump: every mode\'s least extent, found in closed form', () => {
  const s = stats300();
  const distances = [0.5, 1, 2, 3.5, 5, 8, 12, 16];
  const rises = [-8, -3, -1, 0, 0.4, 1.2, 2.5, 4];

  it('round trip: flying the answer lands at the distance, and a hair less extent does not (every gap, every mode)', () => {
    let solved = 0, minimal = 0;
    for (const distance of distances) for (const rise of rises) {
      const gap: Gap = { distance, rise };
      const r = solveJump(s, gap, OPTS);
      if (!r.ok) continue;
      for (const cand of r.candidates) {
        solved++;
        const t = jumpTrajectory(s, cand.mode, cand.extent, rise, noDamage);
        const { minExtent: least, ...flight } = cand;
        expect(t, `${distance}/${rise} ${cand.mode.pace} ${cand.mode.dir}`).toEqual(flight);
        expect(least, 'no slop: the extent to hold is the least that reaches').toBe(cand.extent);
        expect(satisfies(t, gap), `${distance}/${rise} ${cand.mode.pace} ${cand.mode.dir} extent ${cand.extent}`).toBe(true);
        expect(cand.extent).toBeLessThanOrEqual(1);
        if (cand.extent > 0.0011) {
          minimal++;
          const less = jumpTrajectory(s, cand.mode, cand.extent * (1 - 1e-6), rise, noDamage);
          expect(satisfies(less, gap), `${distance}/${rise} ${cand.mode.pace} ${cand.mode.dir}: not minimal`).toBe(false);
        }
        // When the landing term governs the answer lands exactly on the distance.
        if (rise <= 0 && cand.extent > 0.0011) expect(Math.abs(t.landing!.distance - distance)).toBeLessThan(1e-6);
      }
    }
    expect(solved).toBeGreaterThan(300);
    expect(minimal).toBeGreaterThan(100);
  });

  it('agrees with a brute-force scan of the extent (0.001 steps) on which modes cross, and on each one\'s extent', () => {
    let compared = 0;
    for (const [distance, rise] of [[3, 0], [6, 0], [4, 1], [9, -2], [2, 2.5], [14, 0.4]] as const) {
      const gap: Gap = { distance, rise };
      const r = solveJump(s, gap, OPTS);
      const found = new Map<string, number>();
      if (r.ok) for (const c of r.candidates) found.set(`${c.mode.pace}/${c.mode.dir}`, c.extent);
      for (const mode of JUMP_MODES.filter((m) => m.dir !== 'none')) {
        let brute: number | null = null;
        for (let e = 0.001; e <= 1.0000001; e += 0.001) {
          if (satisfies(jumpTrajectory(s, mode, e, rise, noDamage), gap)) { brute = e; break; }
        }
        const key = `${mode.pace}/${mode.dir}`;
        if (brute === null) expect(found.has(key), `${distance}/${rise} ${key} should not cross`).toBe(false);
        else {
          compared++;
          expect(found.has(key), `${distance}/${rise} ${key} should cross`).toBe(true);
          expect(found.get(key)! - brute, `${distance}/${rise} ${key}`).toBeLessThanOrEqual(1e-9);
          expect(brute - found.get(key)!, `${distance}/${rise} ${key}`).toBeLessThan(0.0011);
        }
      }
    }
    expect(compared).toBeGreaterThan(40);
  });

  it('a lip to clear raises the answer: the body is above the lip\'s top plus the clearance when it passes it', () => {
    const base: Gap = { distance: 4, rise: 1 };
    const walkF: JumpMode[] = [{ dir: 'F', pace: 'walk' }];
    const plain = solveJump(s, base, { ...OPTS, modes: walkF });
    expect(plain.ok).toBe(true);
    // The landing's near lip is 0.5 m from the take-off, 1 m up: the arc that lands 4 m out is still low there (1.0 m), so it needs a stronger jump.
    const gap: Gap = { ...base, lip: 0.5, lipClearance: 0.3 };
    const lipped = solveJump(s, gap, { ...OPTS, modes: walkF });
    expect(lipped.ok).toBe(true);
    if (!plain.ok || !lipped.ok) return;
    expect(lipped.best.extent).toBeGreaterThan(plain.best.extent);
    expect(satisfies(lipped.best, gap)).toBe(true);
    expect(heightAt(lipped.best, 0.5)).toBeGreaterThanOrEqual(1.3 - 1e-9);
    const less = jumpTrajectory(s, { dir: 'F', pace: 'walk' }, lipped.best.extent * (1 - 1e-6), 1, noDamage);
    expect(satisfies(less, gap)).toBe(false);
    // The lip term is what bound it: the plain answer's arc is under the lip's clearance at 0.5 m.
    expect(heightAt(plain.best, 0.5)).toBeLessThan(1.3);
    // The clearance is what makes the lip bind: with none, the arc that lands on the distance already clears the lip's top (1.0 m).
    const bare = solveJump(s, { ...base, lip: 0.5 }, { ...OPTS, modes: walkF });
    expect(bare.ok && bare.best.extent).toBe(plain.best.extent);
  });

  it('a rise the arc must top: the apex is at least the landing height', () => {
    const gap: Gap = { distance: 0.6, rise: 3 };
    const r = solveJump(s, gap, { ...OPTS, modes: [{ dir: 'F', pace: 'walk' }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.best.apex).toBeGreaterThanOrEqual(3 - 1e-9);
    expect(satisfies(r.best, gap)).toBe(true);
    expect(satisfies(jumpTrajectory(s, { dir: 'F', pace: 'walk' }, r.best.extent * (1 - 1e-6), 3, noDamage), gap)).toBe(false);
  });

  it('a drop under the 0.35 m floor takes the smallest extent (the floor already clears it)', () => {
    const r = solveJump(s, { distance: 0.3, rise: -2 }, { ...OPTS, modes: [{ dir: 'L', pace: 'walk' }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.best.extent).toBe(0.001);
    expect(r.best.holdMs).toBeCloseTo(1, 9);
    const r2 = solveJump(s, { distance: 0.3, rise: -2 }, { ...OPTS, modes: [{ dir: 'L', pace: 'walk' }], minExtent: 0.02 });
    expect(r2.ok && r2.best.extent).toBe(0.02);
  });

  it('the extent slop: extent = the least that reaches + slop, so a hold a frame short still reaches (minExtent is the least)', () => {
    const slop = 0.03;
    let checked = 0;
    for (const [distance, rise] of [[3, 0], [5, 0], [4, 1], [9, -2], [2, 2.5], [14, 0.4], [12, 0]] as const) {
      const gap: Gap = { distance, rise };
      const plain = solveJump(s, gap, OPTS);
      const padded = solveJump(s, gap, { ...OPTS, extentSlop: slop });
      expect(plain.ok).toBe(true);
      if (!plain.ok || !padded.ok) continue;
      for (const c of padded.candidates) {
        const base = plain.candidates.find((p) => p.mode.dir === c.mode.dir && p.mode.pace === c.mode.pace);
        if (!base) continue;
        checked++;
        const label = `${distance}/${rise} ${c.mode.pace} ${c.mode.dir}`;
        expect(c.minExtent, label).toBe(base.extent);
        expect(c.extent, label).toBeCloseTo(c.minExtent + slop, 12);
        expect(c.holdMs, label).toBeCloseTo(c.extent * s.chargeSeconds * 1000, 9);
        // A hold anywhere in [extent - slop, extent + slop] reaches (the high end clamps at 1) ...
        for (const e of [c.extent - slop, c.extent - slop / 2, c.extent, Math.min(1, c.extent + slop)]) {
          expect(satisfies(jumpTrajectory(s, c.mode, e, rise, noDamage), gap), `${label} held ${e}`).toBe(true);
        }
        // ... and a hold more than the slop short does not (the least extent is tight).
        if (c.minExtent > 0.0011) expect(satisfies(jumpTrajectory(s, c.mode, c.minExtent * (1 - 1e-6), rise, noDamage), gap), label).toBe(false);
        expect(c.extent).toBeLessThanOrEqual(1);
      }
    }
    expect(checked).toBeGreaterThan(40);
  });

  it('no hold margin: a gap a full-power jump reaches, but not with room for the slop, is its own refusal (not out of reach)', () => {
    const gap: Gap = { distance: 5.72, rise: 0 };
    const walkF: JumpMode[] = [{ dir: 'F', pace: 'walk' }];
    const none = solveJump(s, gap, { ...OPTS, modes: walkF });
    expect(none.ok).toBe(true);
    if (!none.ok) return;
    const room = 1 - none.best.minExtent;
    expect(room).toBeGreaterThan(0.01);
    expect(solveJump(s, gap, { ...OPTS, modes: walkF, extentSlop: room - 1e-6 }).ok).toBe(true);
    const tight = solveJump(s, gap, { ...OPTS, modes: walkF, extentSlop: room + 1e-6 });
    expect(tight).toEqual({ ok: false, why: WHY.noHoldMargin });
    // Beyond a full-power jump it is still out of reach, with the nearest flight, slop or not.
    for (const extentSlop of [0, 0.05]) {
      const far = solveJump(s, { distance: 6, rise: 0 }, { ...OPTS, modes: walkF, extentSlop });
      expect(far.ok).toBe(false);
      if (!far.ok) { expect(far.why).toBe(WHY.outOfReach); expect(far.nearest).toBeDefined(); }
    }
    // A later check outranks it: another mode that has margin but hits the ceiling reports the ceiling.
    const mixed = solveJump(s, { distance: 5.72, rise: 0, headroom: 0.5 }, { ...OPTS, modes: [...walkF, { dir: 'F', pace: 'run' }], extentSlop: room + 1e-6 });
    expect(mixed).toEqual({ ok: false, why: WHY.headroom });
  });

  it('the slop moves the far-limit check to the hard end: the overshoot is measured at extent + slop', () => {
    const gap: Gap = { distance: 5, rise: 0, maxDistance: 5.2 };
    const walkF: JumpMode[] = [{ dir: 'F', pace: 'walk' }];
    expect(solveJump(s, gap, { ...OPTS, modes: walkF }).ok).toBe(true);
    const r = solveJump(s, gap, { ...OPTS, modes: walkF, extentSlop: 0.1 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.why).toBe(WHY.overshoot);
  });

  it('the damage budget is checked at the hard end too: a drop that costs health only above a stronger jump', () => {
    // A 13 m drop on the ACE curve (no damage under 12.66 m, so a few points at the floor jump), costing more the harder the jump:
    // a budget between the two passes the least extent and fails when the hold may land 0.5 higher.
    const gap: Gap = { distance: 2, rise: -13 };
    const mode: JumpMode[] = [{ dir: 'F', pace: 'walk' }];
    const base = solveJump(s, gap, { maxDamage: 1e9, damageAt: aceDamage, modes: mode });
    expect(base.ok).toBe(true);
    if (!base.ok) return;
    const dmg0 = base.best.damage;
    const hard = jumpTrajectory(s, mode[0], Math.min(1, base.best.extent + 0.5), -13, aceDamage);
    expect(hard.damage).toBeGreaterThan(dmg0);
    const budget = (dmg0 + hard.damage) / 2;
    expect(solveJump(s, gap, { maxDamage: budget, damageAt: aceDamage, modes: mode }).ok).toBe(true);
    expect(solveJump(s, gap, { maxDamage: budget, damageAt: aceDamage, modes: mode, extentSlop: 0.5 }).ok).toBe(false);
  });

  it('a mode with no horizontal speed (the standing jump) never crosses a gap', () => {
    const r = solveJump(s, { distance: 1, rise: 0 }, { ...OPTS, modes: [{ dir: 'none', pace: 'run' }] });
    expect(r).toEqual({ ok: false, why: WHY.noModes });
    const all = solveJump(s, { distance: 4, rise: 0 }, OPTS);
    expect(all.ok && all.candidates.some((c) => c.mode.dir === 'none')).toBe(false);
  });
});

describe('solveJump: which of the answers comes first', () => {
  const s = stats300();
  const gap: Gap = { distance: 4, rise: 0 };

  it('slowest (the default): the lowest horizontal speed, then the lowest extent', () => {
    const r = solveJump(s, gap, OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const speeds = r.candidates.map((c) => c.speed);
    expect(speeds).toEqual([...speeds].sort((a, b) => a - b));
    // A 4 m gap: a full jump crosses 1.8544 s x the speed, so the walking sidesteps (1.56 m/s) and the walking back (2.03) fall short;
    // the slowest that make it are the walking back diagonals (2.5586 m/s), BL before BR by the mode order.
    expect(r.best.speed).toBeCloseTo(2.5586, 4);
    expect(r.best.mode).toEqual({ dir: 'BL', pace: 'walk' });
    expect(r.candidates[1].mode).toEqual({ dir: 'BR', pace: 'walk' });
    expect(r.candidates.some((c) => c.mode.pace === 'walk' && ['L', 'R', 'B'].includes(c.mode.dir))).toBe(false);
    for (let i = 1; i < r.candidates.length; i++) {
      if (r.candidates[i].speed === r.candidates[i - 1].speed) expect(r.candidates[i].extent).toBeGreaterThanOrEqual(r.candidates[i - 1].extent);
    }
  });

  it('forwardFirst: the least turned from ahead, then the slowest', () => {
    const r = solveJump(s, gap, { ...OPTS, rank: 'forwardFirst' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Straight ahead at the walking pace is the slowest of the straight-ahead ways.
    expect(r.best.mode).toEqual({ dir: 'F', pace: 'walk' });
    expect(r.candidates[1].mode).toEqual({ dir: 'F', pace: 'run' });
    const turned = r.candidates.map((c) => Math.abs(modeAngle(c.mode, s.runRate)));
    expect(turned).toEqual([...turned].sort((a, b) => a - b));
    // The same set of answers either way.
    const slow = solveJump(s, gap, OPTS);
    expect(slow.ok && new Set(slow.candidates.map((c) => `${c.mode.pace}/${c.mode.dir}`))).toEqual(new Set(r.candidates.map((c) => `${c.mode.pace}/${c.mode.dir}`)));
  });

  it('the answer is stable: the same gap gives the same ordered answers', () => {
    const a = solveJump(s, gap, OPTS);
    const b = solveJump(s, gap, OPTS);
    expect(b).toEqual(a);
  });

  it('modes limits the search', () => {
    const r = solveJump(s, gap, { ...OPTS, modes: [{ dir: 'B', pace: 'run' }, { dir: 'FR', pace: 'run' }] });
    expect(r.ok && r.candidates.map((c) => `${c.mode.pace}/${c.mode.dir}`).sort()).toEqual(['run/B', 'run/FR']);
  });
});

describe('solveJump: the refusals, each with its reason', () => {
  const s = stats300();

  it('a gap that is not a positive finite distance', () => {
    for (const d of [0, -2, NaN, Infinity]) expect(solveJump(s, { distance: d, rise: 0 }, OPTS)).toEqual({ ok: false, why: WHY.badGap });
    expect(solveJump(s, { distance: 3, rise: NaN }, OPTS)).toEqual({ ok: false, why: WHY.badGap });
  });

  it('a load of 2 or more: overloaded', () => {
    expect(solveJump({ ...s, burden: 2 }, { distance: 1, rise: 0 }, OPTS)).toEqual({ ok: false, why: WHY.overloaded });
    expect(solveJump({ ...s, burden: 1.9 }, { distance: 0.5, rise: 0 }, OPTS).ok).toBe(true);
  });

  it('too far for a full-power jump in any mode: out of reach, with the nearest full-power flight', () => {
    const r = solveJump(s, { distance: 60, rise: 0 }, OPTS);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toBe(WHY.outOfReach);
    expect(r.nearest).toBeDefined();
    expect(r.nearest!.extent).toBe(1);
    // The farthest-landing mode flies the farthest at full power: run forward.
    expect(r.nearest!.mode.pace).toBe('run');
    expect(r.nearest!.landing!.distance).toBeLessThan(60);
    at4(r.nearest!.landing!.distance, 19.6566);
  });

  it('too high a rise for the jump: out of reach', () => {
    // Full power rises 4.2125 m.
    const r = solveJump(s, { distance: 1, rise: 4.5 }, OPTS);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.why).toBe(WHY.outOfReach);
    expect(solveJump(s, { distance: 1, rise: 4.1 }, OPTS).ok).toBe(true);
  });

  it('the nearest miss is the same every time: the farthest landing; when the rise is above every apex, the highest apex then the fastest mode', () => {
    const far = solveJump(s, { distance: 60, rise: 0 }, OPTS);
    expect(far.ok).toBe(false);
    if (far.ok) return;
    expect(far.nearest!.mode).toEqual({ dir: 'F', pace: 'run' });
    // 5 m up: no mode reaches (the apex at full power is 4.2125 m), so no mode lands.
    const high = solveJump(s, { distance: 1, rise: 5 }, OPTS);
    expect(high.ok).toBe(false);
    if (high.ok) return;
    expect(high.why).toBe(WHY.outOfReach);
    expect(high.nearest!.landing).toBeNull();
    at4(high.nearest!.apex, 4.2125);
    expect(high.nearest!.mode).toEqual({ dir: 'F', pace: 'run' });
    expect(high.nearest!.extent).toBe(1);
    // Whatever the order the modes are searched in.
    const reversed = solveJump(s, { distance: 1, rise: 5 }, { ...OPTS, modes: [...JUMP_MODES].reverse() });
    expect(reversed.ok).toBe(false);
    if (!reversed.ok) expect(reversed.nearest!.speed).toBe(high.nearest!.speed);
  });

  it('exhausted (the 0.35 m floor, run rate 1.0): 2.0 m crosses at the floor, 2.2 m does not', () => {
    const e = statsExhausted();
    const ok = solveJump(e, { distance: 2.0, rise: 0 }, OPTS);
    expect(ok.ok).toBe(true);
    const far = solveJump(e, { distance: 2.2, rise: 0 }, OPTS);
    expect(far.ok).toBe(false);
    if (!far.ok) expect(far.why).toBe(WHY.outOfReach);
    // The floor makes every extent equal: the cheapest hold is the tap.
    if (ok.ok) expect(ok.best.extent).toBe(0.001);
  });

  it('the head hits a ceiling in every mode that reaches: headroom', () => {
    const r = solveJump(s, { distance: 5, rise: 0, headroom: 0.3 }, OPTS);
    expect(r).toEqual({ ok: false, why: WHY.headroom });
    // The same gap with the ceiling high enough is fine; the answer's apex is within it.
    const fine = solveJump(s, { distance: 5, rise: 0, headroom: 3 }, OPTS);
    expect(fine.ok).toBe(true);
    if (fine.ok) for (const c of fine.candidates) expect(c.apex).toBeLessThanOrEqual(3);
  });

  it('a far limit every mode overshoots: overshoot', () => {
    const r = solveJump(s, { distance: 0.3, rise: 0, maxDistance: 0.4 }, OPTS);
    expect(r).toEqual({ ok: false, why: WHY.overshoot });
  });

  it('a landing that costs more than the budget in every mode: damage; a budget lets it through', () => {
    const gap: Gap = { distance: 2, rise: -30 };
    expect(solveJump(s, gap, { maxDamage: 0, damageAt: aceDamage })).toEqual({ ok: false, why: WHY.damage });
    const cheap = solveJump(s, gap, { maxDamage: 1e9, damageAt: aceDamage });
    expect(cheap.ok).toBe(true);
    if (cheap.ok) expect(cheap.best.damage).toBeGreaterThan(0);
    // A drop the ACE curve does not charge (under 12.66 m) passes with a zero budget.
    expect(solveJump(s, { distance: 2, rise: -8 }, { maxDamage: 0, damageAt: aceDamage }).ok).toBe(true);
  });

  it('the reason is the furthest check any mode got through', () => {
    // Walking sidesteps are slow: only run modes cross this 12 m gap; the ceiling stops those. out-of-reach would be the wrong answer.
    const r = solveJump(s, { distance: 12, rise: 0, headroom: 0.5 }, OPTS);
    expect(r).toEqual({ ok: false, why: WHY.headroom });
  });
});
