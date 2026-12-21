/** Auto Play P3 NS1: the walker planner's route cost model (agent/navCost.ts). Pure arithmetic: no clock, no host. */
import { describe, expect, it } from 'vitest';
import {
  DAMAGE_S_PER_HEALTH_FRACTION, DOOR_OPEN_S, DROP_STEP_OFF_S, MAX_DAMAGE_FRACTION, MISS_COST_S,
  damageCost, doorCost, holdSigmaMs, POWER_SLOP, dropCost, heuristicS, jumpCost, missRiskFromWindow, walkCost,
} from '../packages/renderer/src/agent/navCost.ts';

const RUN = 4;
const hop = (pMiss: number, over: Partial<Parameters<typeof jumpCost>[0]> = {}): number =>
  jumpCost({ faceS: 0.3, holdMs: 200, flightS: 0.55, settleS: 0.2, pMiss, damage: 0, maxHealth: 100, ...over });

describe('leg costs', () => {
  it('a door leg is its walk plus the door time', () => {
    expect(doorCost(10, RUN)).toBeCloseTo(walkCost(10, RUN) + DOOR_OPEN_S, 9);
    expect(DOOR_OPEN_S).toBeGreaterThan(1);
    expect(DOOR_OPEN_S).toBeLessThan(2);
  });

  it('a 0.9 m-rise hop (power 0.2, pMiss 0.05) beats 30 m of stairs at 4 m/s', () => {
    const stairs = walkCost(30, RUN); // 7.5 s
    expect(hop(0.05)).toBeLessThan(stairs);
  });

  it('a long thin-margin jump (pMiss 0.5) loses to a 12 m walk', () => {
    const long = jumpCost({ faceS: 0.4, holdMs: 800, flightS: 1.1, settleS: 0.4, pMiss: 0.5, damage: 0, maxHealth: 100 });
    expect(long).toBeGreaterThan(walkCost(12, RUN));
  });

  it('a jump costs exactly its parts (mutation guard: the miss term is pMiss * MISS_COST_S)', () => {
    expect(hop(0.2) - hop(0)).toBeCloseTo(0.2 * MISS_COST_S, 9);
    expect(hop(0)).toBeCloseTo(0.3 + 0.2 + 0.55 + 0.2, 9);
  });

  it('a drop costs step-off + sqrt(2h/9.8) fall + risk', () => {
    expect(dropCost({ stepOffS: DROP_STEP_OFF_S, heightM: 4.9, pMiss: 0, damage: 0, maxHealth: 100 })).toBeCloseTo(DROP_STEP_OFF_S + 1, 9);
    expect(dropCost({ stepOffS: 0, heightM: 4.9, pMiss: 0.1, damage: 0, maxHealth: 100 })).toBeCloseTo(1 + 0.1 * MISS_COST_S, 9);
  });
});

describe('damageCost', () => {
  it('scales with max health: the same damage is cheaper for a bigger health pool', () => {
    expect(damageCost(10, 100)).toBeCloseTo(DAMAGE_S_PER_HEALTH_FRACTION * 0.1, 9);
    expect(damageCost(10, 1000)).toBeCloseTo(DAMAGE_S_PER_HEALTH_FRACTION * 0.01, 9);
    expect(damageCost(10, 100)).toBeCloseTo(10 * damageCost(10, 1000), 9);
  });
  it('is Infinity at or above the cap fraction of max health, and the cap is configurable', () => {
    expect(MAX_DAMAGE_FRACTION).toBe(0.25);
    expect(damageCost(25, 100)).toBe(Infinity);
    expect(damageCost(24, 100)).toBeLessThan(Infinity);
    expect(damageCost(50, 1000)).toBeLessThan(Infinity); // 5% of a god's health
    expect(damageCost(30, 100, 0.5)).toBeLessThan(Infinity);
    expect(damageCost(30, 100, 0.2)).toBe(Infinity);
  });
  it('is free with no damage, and a dead pool is forbidden', () => {
    expect(damageCost(0, 100)).toBe(0);
    expect(damageCost(5, 0)).toBe(Infinity);
    expect(hop(0, { damage: 30 })).toBe(Infinity);
  });
});

describe('guards', () => {
  it('NaN damage is forbidden, not free', () => { expect(damageCost(NaN, 100)).toBe(Infinity); });
  it('pMiss is clamped to [0, 1] in jumpCost and dropCost', () => {
    expect(hop(2)).toBeCloseTo(hop(1), 9);
    expect(hop(-1)).toBeCloseTo(hop(0), 9);
    const d = (pMiss: number) => dropCost({ stepOffS: 0.4, heightM: 3, pMiss, damage: 0, maxHealth: 100 });
    expect(d(5)).toBeCloseTo(d(1), 9);
    expect(d(-5)).toBeCloseTo(d(0), 9);
  });
  it('a NaN pMiss is never cheaper than a certain miss', () => {
    expect(hop(NaN)).toBeGreaterThanOrEqual(hop(1));
    expect(dropCost({ stepOffS: 0.4, heightM: 3, pMiss: NaN, damage: 0, maxHealth: 100 }))
      .toBeGreaterThanOrEqual(dropCost({ stepOffS: 0.4, heightM: 3, pMiss: 1, damage: 0, maxHealth: 100 }));
  });
  it('holdSigmaMs falls back to a full charge for a bad charge time', () => {
    for (const bad of [NaN, Infinity, -Infinity, 0, -1]) expect(holdSigmaMs(bad)).toBeCloseTo(POWER_SLOP * 1000, 9);
  });
  it('walkCost is Infinity when it cannot move and has distance to go', () => {
    expect(walkCost(5, 0)).toBe(Infinity);
    expect(walkCost(5, -1)).toBe(Infinity);
    expect(walkCost(0, 0)).toBe(0);
  });
  it('heuristicS is 0 when vmax <= 0', () => {
    expect(heuristicS(10, 0)).toBe(0);
    expect(heuristicS(10, -3)).toBe(0);
  });
  it('a zero sigma means the window is met only when it has width', () => {
    expect(missRiskFromWindow({ holdWindowMs: 0, sigmaHoldMs: 0, landingDepthM: 1, sigmaPosM: 0 })).toBe(1);
    expect(missRiskFromWindow({ holdWindowMs: 100, sigmaHoldMs: 0, landingDepthM: 1, sigmaPosM: 0 })).toBe(0);
    expect(missRiskFromWindow({ holdWindowMs: 100, sigmaHoldMs: -1, landingDepthM: 1, sigmaPosM: 0.1 })).toBeLessThan(1e-6);
  });
  it('the hold sigma is POWER_SLOP of the charge time, default 1 s', () => {
    expect(holdSigmaMs()).toBeCloseTo(POWER_SLOP * 1000, 9);
    expect(holdSigmaMs(0.4)).toBeCloseTo(20, 9);
    const a = { holdWindowMs: 60, landingDepthM: 1000 };
    expect(missRiskFromWindow({ ...a, chargeSeconds: 0.4 })).toBeCloseTo(missRiskFromWindow({ ...a, sigmaHoldMs: 20 }), 12);
  });
});

describe('missRiskFromWindow', () => {
  const base = { holdWindowMs: 200, sigmaHoldMs: 50, landingDepthM: 1, sigmaPosM: 0.15 };
  it('is a probability, near 0 for a wide window and near 1 for a sliver', () => {
    expect(missRiskFromWindow({ ...base, holdWindowMs: 2000, landingDepthM: 10 })).toBeLessThan(1e-6);
    expect(missRiskFromWindow({ ...base, holdWindowMs: 1, landingDepthM: 0.01 })).toBeGreaterThan(0.95);
  });
  it('rises monotonically as either window shrinks', () => {
    let last = -1;
    for (let w = 400; w >= 0; w -= 20) { const p = missRiskFromWindow({ ...base, holdWindowMs: w }); expect(p).toBeGreaterThanOrEqual(last); last = p; }
    last = -1;
    for (let d = 2; d >= 0; d -= 0.1) { const p = missRiskFromWindow({ ...base, landingDepthM: d }); expect(p).toBeGreaterThanOrEqual(last); last = p; }
  });
  it('rises monotonically as either sigma grows', () => {
    let last = -1;
    for (let s = 5; s <= 200; s += 5) { const p = missRiskFromWindow({ ...base, sigmaHoldMs: s }); expect(p).toBeGreaterThanOrEqual(last); last = p; }
    last = -1;
    for (let s = 0.02; s <= 1; s += 0.02) { const p = missRiskFromWindow({ ...base, sigmaPosM: s }); expect(p).toBeGreaterThanOrEqual(last); last = p; }
  });
  it('matches the normal tail: a window of +-1 sigma misses 31.7%', () => {
    expect(missRiskFromWindow({ holdWindowMs: 100, sigmaHoldMs: 50, landingDepthM: 1000, sigmaPosM: 0.15 })).toBeCloseTo(0.3173, 3);
  });
  it('takes its sigmas from the planner slop when none are given', () => {
    expect(missRiskFromWindow({ holdWindowMs: 100, landingDepthM: 0.3 }))
      .toBeCloseTo(missRiskFromWindow({ holdWindowMs: 100, sigmaHoldMs: 50, landingDepthM: 0.3, sigmaPosM: 0.15 }), 12);
  });
});

describe('heuristicS', () => {
  it('never exceeds the true cost of sample legs when given the fastest horizontal speed', () => {
    const vmax = 8; // the fastest any leg moves horizontally
    const legs = [
      { d: 30, cost: walkCost(30, RUN) },
      { d: 10, cost: doorCost(10, RUN) },
      { d: 3, cost: hop(0.05) },
      { d: 5, cost: dropCost({ stepOffS: DROP_STEP_OFF_S, heightM: 3, pMiss: 0, damage: 0, maxHealth: 100 }) },
      { d: 7, cost: jumpCost({ faceS: 0.4, holdMs: 800, flightS: 0.9, settleS: 0.3, pMiss: 0.1, damage: 5, maxHealth: 100 }) },
    ];
    for (const l of legs) expect(heuristicS(l.d, vmax)).toBeLessThanOrEqual(l.cost);
  });
  it('holds at vmax = 4 for a zero-risk jump and a drop whose distance includes the coast v / ln 20', () => {
    const v = 4, coast = v / Math.log(20), coastS = 1 / Math.log(20);
    const flight = 0.55;
    const jump = jumpCost({ faceS: 0.2, holdMs: 100, flightS: flight, settleS: coastS, pMiss: 0, damage: 0, maxHealth: 100 });
    expect(heuristicS(v * flight + coast, v)).toBeLessThanOrEqual(jump);
    const fall = Math.sqrt((2 * 3) / 9.8);
    const drop = dropCost({ stepOffS: DROP_STEP_OFF_S, heightM: 3, pMiss: 0, damage: 0, maxHealth: 100 });
    expect(DROP_STEP_OFF_S).toBeGreaterThanOrEqual(coastS);
    expect(heuristicS(v * fall + coast, v)).toBeLessThanOrEqual(drop);
  });
  it('is distance over speed and zero at the goal', () => {
    expect(heuristicS(20, 4)).toBe(5);
    expect(heuristicS(0, 4)).toBe(0);
  });
});
