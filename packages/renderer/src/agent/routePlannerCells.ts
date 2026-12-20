/**
 * Auto Play P3 NS4: the Level A graph of a dungeon landblock (cellPath's CellGraph) for the route planner (routePlanner.ts).
 *
 * The edges are the ones findRoute already walks: cellPath.buildDoorNet is the one list of which doorways join, which floor openings
 * are falls and which air cells are leaps, so this file copies none of those rules. What it adds is the pricing in seconds
 * (navCost.ts) and the one move findRoute never planned: the JUMP-UP doorway, a wall doorway whose sill is above a step
 * (cellPath.sillRise / sillClass) that solveJump says a jump of this character reaches. Nothing here probes collision: every
 * price is the optimistic one, and the planner's verifier tightens it.
 */
import {
  buildDoorNet, sillClass, sillRise, SILL_PROBE_M, LEAP_LAND_M,
  type CellGraph, type RouteOptions, type RoutePoint, type Vec3,
} from './cellPath.js';
import { JUMP_MODES, modeVelocity, solveJump, type Gap, type JumpStats } from './jumpCalc.js';
import { ACE_FALL_MODEL, dropDamage, expectedFallDamage, type FallModel } from './jumpPlan.js';
import {
  DROP_STEP_OFF_S, MAX_DAMAGE_FRACTION, SIGMA_HOLD_MS, doorCost, dropCost, jumpCost, missRiskFromWindow, walkCost,
} from './navCost.js';
import type { NavPoint } from './navPlanner.js';
import type { EdgeCandidate, PlanGraph } from './routePlanner.js';

/** Seconds to turn and settle before a jump's charge. */
export const JUMP_FACE_S = 0.3;
/** Seconds from the landing until the body stands still. */
export const JUMP_SETTLE_S = 0.2;
/** The hold error a jump is solved to tolerate each way, in hold sigmas (the optimistic price: a 2-sigma window). */
export const OPTIMISTIC_HOLD_SIGMAS = 2;
/** The depth of a landing the optimistic price assumes, m. */
export const OPTIMISTIC_LANDING_DEPTH_M = 1;

export interface CellPlanStats {
  jump: JumpStats;
  maxHealth: number;
  fall?: FallModel;
}

export interface CellPlanOptions extends RouteOptions {
  stats: CellPlanStats;
  /** The Use target of a closed door at this doorway (its route point and key), or undefined for an open frame. */
  doorGuidAt?: (p: RoutePoint, key: string) => number | undefined;
  /** Only openings a body fits through (default true); false lets windows and counters through, as findRoute's fallback does. */
  bodySized?: boolean;
}

/** The speed a body runs at, m/s. */
export const runMpsOf = (jump: JumpStats): number => modeVelocity({ dir: 'F', pace: 'run' }, jump.runRate).forward;

const hdist = (p: Vec3, q: Vec3): number => Math.hypot(p.x - q.x, p.y - q.y);

export function cellPlanGraph(g: CellGraph, fromCell: number, from: Vec3, toCell: number, to: Vec3, o: CellPlanOptions): PlanGraph {
  const net = buildDoorNet(g, fromCell, from, toCell, to, [], o.bodySized ?? true, o);
  const { START, GOAL } = net;
  const fall = o.stats.fall ?? ACE_FALL_MODEL;
  const runMps = runMpsOf(o.stats.jump);
  const maxHealth = o.stats.maxHealth;
  const maxDamage = MAX_DAMAGE_FRACTION * maxHealth * 0.999;
  const holdSlopMs = OPTIMISTIC_HOLD_SIGMAS * SIGMA_HOLD_MS;
  const extentSlop = holdSlopMs / (o.stats.jump.chargeSeconds * 1000);
  const damageAt = (vz: number): number => expectedFallDamage(vz, fall);

  /** The node's point: a fall's node is where the body LANDS (its next leg starts there), a doorway's is its feet. */
  const point = (n: string): NavPoint => {
    const p = net.posOf(n);
    if (n === START || n === GOAL) return { x: p.x, y: p.y, z: p.z };
    if (p.drop !== undefined && p.landing !== undefined) return { x: p.x, y: p.y, z: p.landing };
    return { x: p.x, y: p.y, z: p.feet ?? p.z };
  };

  /** A jump, leap or hop-up edge: the cheapest mode solveJump reaches, priced optimistically. null when none reaches. */
  const jumpEdge = (kind: 'jump' | 'leap', to: string, takeoff: NavPoint, landing: NavPoint, gap: Gap, walkM: number): EdgeCandidate | null => {
    const r = solveJump(o.stats.jump, gap, { maxDamage, damageAt, extentSlop, modes: JUMP_MODES });
    if (!r.ok || !r.best.landing) return null;
    const b = r.best;
    const pMiss = missRiskFromWindow({ holdWindowMs: 2 * holdSlopMs, landingDepthM: OPTIMISTIC_LANDING_DEPTH_M });
    const costS = walkCost(walkM, runMps)
      + jumpCost({ faceS: JUMP_FACE_S, holdMs: b.holdMs, flightS: b.landing!.t, settleS: JUMP_SETTLE_S, pMiss, damage: b.damage, maxHealth });
    if (!Number.isFinite(costS)) return null;
    return { kind, to, costS, missRisk: pMiss, damage: b.damage, jump: { takeoff, landing, mode: `${b.mode.dir}-${b.mode.pace}` } };
  };

  const edgesFrom = (n: string): EdgeCandidate[] => {
    const out: EdgeCandidate[] = [];
    const p = net.posOf(n);
    for (const e of net.edgesFrom(n)) {
      const m = e.to, q = net.posOf(m), dm = net.door.get(m);
      const d = hdist(p, q);
      if (e.leap !== undefined && dm) {
        const dn = net.door.get(n);
        const rise = (dm.bottom ?? dm.at.z) - (dn?.bottom ?? dn?.at.z ?? p.z);
        const c = jumpEdge('leap', m, point(n), point(m), { distance: e.leap + LEAP_LAND_M, rise }, 0);
        if (c) out.push(c);
        continue;
      }
      if (q.drop !== undefined && q.landing !== undefined) {
        const damage = dropDamage(q.drop, fall);
        const costS = walkCost(d, runMps) + dropCost({ stepOffS: DROP_STEP_OFF_S, heightM: q.drop, pMiss: 0, damage, maxHealth });
        if (Number.isFinite(costS)) out.push({ kind: 'drop', to: m, costS, missRisk: 0, damage, jump: { takeoff: { x: q.x, y: q.y, z: q.z }, landing: point(m), mode: 'drop' } });
        continue;
      }
      const guid = m === GOAL ? undefined : o.doorGuidAt?.(q, m);
      const sill = dm ? sillRise(g, dm, e.cell) : null;
      const cls = sill ? sillClass(sill.rise) : 'walk';
      if (cls !== 'jump') {
        out.push(guid !== undefined
          ? { kind: 'door', to: m, costS: doorCost(d, runMps), doorKey: m, doorGuid: guid }
          : { kind: 'walk', to: m, costS: walkCost(d, runMps) });
      }
      if (sill && cls !== 'walk' && guid === undefined) {
        const c = jumpEdge('jump', m, sill.near, sill.far,
          { distance: 2 * SILL_PROBE_M, rise: sill.rise, lip: SILL_PROBE_M, lipClearance: 0.1 }, Math.max(0, d - SILL_PROBE_M));
        if (c) out.push(c);
      }
    }
    return out;
  };

  return { start: START, goal: GOAL, point, edgesFrom };
}
