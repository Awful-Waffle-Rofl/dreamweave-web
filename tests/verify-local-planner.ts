/**
 * The client's local route planner (agent/localPlanner.ts): direct when nothing blocks, round an NPC standing on the line, round a wall.
 * The world is a fake collision probe: walls are segments, and a step stops where it would cross one (as the client's own collision stops a body).
 */
import { describe, expect, it } from 'vitest';
import { LocalPlanCache, bodiesOnLine, planLocal, simplify, type PlanBody } from '../packages/renderer/src/agent/localPlanner.ts';
import { straightWalk, type NavPoint, type NavProbe } from '../packages/renderer/src/agent/navPlanner.ts';

type Wall = { a: { x: number; y: number }; b: { x: number; y: number } };

/** Where the segment p->q meets the wall, as a share of p->q; null for none. */
function hit(p: { x: number; y: number }, q: { x: number; y: number }, w: Wall): number | null {
  const rx = q.x - p.x, ry = q.y - p.y, sx = w.b.x - w.a.x, sy = w.b.y - w.a.y;
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-9) return null;
  const t = ((w.a.x - p.x) * sy - (w.a.y - p.y) * sx) / den;
  const u = ((w.a.x - p.x) * ry - (w.a.y - p.y) * rx) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? t : null;
}

/** A body walks from `from` toward `to` and stops 0.02 m short of the first wall in the way (and 0.48 m is its radius: walls are thickened by it). */
const probeOf = (walls: Wall[]): NavProbe => (from, to) => {
  let t = 1;
  for (const w of walls) {
    const h = hit(from, to, w);
    if (h !== null) t = Math.min(t, Math.max(0, h - 0.02 / Math.max(1e-6, Math.hypot(to.x - from.x, to.y - from.y))));
  }
  return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, z: from.z };
};

const me: NavPoint = { x: 0, y: 0, z: 0 };
const goal = { x: 10, y: 0, z: 0 };
const npc = (x: number, y: number, label = 'Training Master'): PlanBody => ({ x, y, z: 0, r: 0.93, label, guid: 1 });
/** The polyline me -> waypoints stays clear of every body's disk and crosses no wall. */
function clear(way: NavPoint[], bodies: PlanBody[], walls: Wall[]): boolean {
  let p: { x: number; y: number } = me;
  for (const q of way) {
    for (const b of bodies) {
      const dx = q.x - p.x, dy = q.y - p.y, len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, ((b.x - p.x) * dx + (b.y - p.y) * dy) / len2)) : 0;
      if (Math.hypot(b.x - (p.x + t * dx), b.y - (p.y + t * dy)) < b.r - 0.02) return false;
    }
    for (const w of walls) if (hit(p, q, w) !== null) return false;
    p = q;
  }
  return true;
}

describe('planLocal (unit)', () => {
  it('the direct path is used when nothing blocks it', () => {
    const plan = planLocal({ probe: probeOf([]), from: me, goal, bodies: [npc(5, 6)] });
    expect(plan.kind).toBe('direct');
  });

  it('an NPC on the straight line: the plan goes round it, ends at the goal, and never enters its disk', () => {
    const bodies = [npc(5, 0)];
    expect(bodiesOnLine(me, goal, bodies)).toHaveLength(1);
    const plan = planLocal({ probe: probeOf([]), from: me, goal, bodies, within: 0.6 });
    expect(plan.kind).toBe('around');
    if (plan.kind !== 'around') return;
    expect(plan.blockers.map((b) => b.label)).toEqual(['Training Master']);
    expect(plan.staticBlock).toBe(false);
    expect(plan.waypoints.length).toBeGreaterThanOrEqual(1);
    const last = plan.waypoints[plan.waypoints.length - 1]!;
    expect(Math.hypot(last.x - goal.x, last.y - goal.y)).toBeLessThan(0.7);
    expect(clear(plan.waypoints, bodies, [])).toBe(true);
  });

  it('a wall segment on the line: the plan goes round its end', () => {
    const walls: Wall[] = [{ a: { x: 5, y: -3 }, b: { x: 5, y: 3 } }];
    const plan = planLocal({ probe: probeOf(walls), from: me, goal, bodies: [], within: 0.6 });
    expect(plan.kind).toBe('around');
    if (plan.kind !== 'around') return;
    expect(plan.staticBlock).toBe(true);
    expect(plan.blockers).toEqual([]);
    expect(clear(plan.waypoints, [], walls)).toBe(true);
    // Round the end of the wall, not through it.
    expect(plan.waypoints.some((w) => Math.abs(w.y) >= 3)).toBe(true);
  });

  it('an NPC and a wall together: round both', () => {
    const walls: Wall[] = [{ a: { x: 7, y: -3 }, b: { x: 7, y: 3 } }];
    const bodies = [npc(3, 0)];
    const plan = planLocal({ probe: probeOf(walls), from: me, goal, bodies, within: 0.6 });
    expect(plan.kind).toBe('around');
    if (plan.kind !== 'around') return;
    expect(clear(plan.waypoints, bodies, walls)).toBe(true);
  });

  it('pressed against the NPC (inside its clearance disk): still plans, leaving the body', () => {
    const bodies = [npc(0.8, 0)];
    const plan = planLocal({ probe: probeOf([]), from: me, goal, bodies, within: 0.6 });
    expect(plan.kind).toBe('around');
  });

  it('the goal\'s own body is left out (the target itself is no obstacle)', () => {
    const plan = planLocal({ probe: probeOf([]), from: me, goal, bodies: [npc(10, 0, 'Sparring Golem')] });
    expect(plan.kind).toBe('direct');
  });

  it('a closed room has no way: none', () => {
    const walls: Wall[] = [
      { a: { x: 5, y: -30 }, b: { x: 5, y: 30 } }, { a: { x: -30, y: 30 }, b: { x: 30, y: 30 } }, { a: { x: -30, y: -30 }, b: { x: 30, y: -30 } },
      { a: { x: -30, y: -30 }, b: { x: -30, y: 30 } }, { a: { x: 30, y: -30 }, b: { x: 30, y: 30 } },
    ];
    const plan = planLocal({ probe: probeOf(walls), from: me, goal, bodies: [], within: 0.6 });
    expect(plan.kind).toBe('none');
  });

  it('simplify keeps only the corners a straight walk cannot skip', () => {
    const probe = probeOf([]);
    const path: NavPoint[] = [1, 2, 3, 4, 5].map((x) => ({ x, y: 0, z: 0 }));
    expect(simplify(probe, me, path)).toEqual([{ x: 5, y: 0, z: 0 }]);
    expect(straightWalk(probe, me, { x: 5, y: 0 })).toBe(true);
  });
});

describe('LocalPlanCache (unit)', () => {
  it('keeps a plan while the world stands, replans when the goal or a body moves, or one appears', () => {
    const cache = new LocalPlanCache();
    const probe = probeOf([]);
    const body = npc(5, 0);
    const a = cache.plan({ probe, from: me, goal, bodies: [body] });
    expect(cache.plan({ probe, from: me, goal, bodies: [body] })).toBe(a);
    expect(cache.plan({ probe, from: me, goal: { x: 10.4, y: 0 }, bodies: [body] })).toBe(a);
    // The NPC walks off the line: replanned, now direct.
    const b = cache.plan({ probe, from: me, goal, bodies: [npc(5, 4)] });
    expect(b).not.toBe(a);
    expect(b.kind).toBe('direct');
    // A new obstacle appears on the line: replanned, now around.
    const c = cache.plan({ probe, from: me, goal, bodies: [npc(5, 4), { ...npc(6, 0, 'Golem'), guid: 2 }] });
    expect(c.kind).toBe('around');
    // The goal moves meaningfully: replanned.
    const d = cache.plan({ probe, from: me, goal: { x: 10, y: 5 }, bodies: [npc(5, 4), { ...npc(6, 0, 'Golem'), guid: 2 }] });
    expect(d).not.toBe(c);
  });
});

describe('planLocal: an attack target with an NPC standing beside it (the Training Master 1 m from the Sparring Golem)', () => {
  // An NPC's disk is its reach + the walker's + the margin: 1.18 m. The golem is the goal; the master stands `gap` m short of it, on the line.
  const master = (gap: number): PlanBody => ({ x: goal.x - gap, y: 0, z: 0, r: 1.18, label: 'Training Master', guid: 1, fixed: true });

  for (const gap of [0.5, 1.0, 1.5]) {
    it(`the master ${gap} m from the golem is a body to go round, and the plan ends outside his disk, within reach of the golem`, () => {
      const bodies = [master(gap)];
      const plan = planLocal({ probe: probeOf([]), from: me, goal, bodies, within: 1.5, goalBodies: 'obstacles' });
      expect(plan.kind).toBe('around');
      if (plan.kind !== 'around') return;
      expect(plan.blockers.map((b) => b.label)).toEqual(['Training Master']);
      const last = plan.waypoints[plan.waypoints.length - 1]!;
      expect(Math.hypot(last.x - bodies[0]!.x, last.y - bodies[0]!.y)).toBeGreaterThanOrEqual(1.18 - 0.02);
      expect(Math.hypot(last.x - goal.x, last.y - goal.y)).toBeLessThanOrEqual(1.5 + 1e-6);
      expect(clear(plan.waypoints, bodies, [])).toBe(true);
    });
  }

  it('a MONSTER beside the target (a pack-mate: it moves) is still the goal\'s own for an attack: no detour round every neighbour', () => {
    const mate: PlanBody = { ...master(1.0), label: 'Sparring Golem', fixed: false };
    expect(planLocal({ probe: probeOf([]), from: me, goal, bodies: [mate], within: 1.5, goalBodies: 'obstacles' }).kind).toBe('direct');
  });

  it('a walk TO a body (the default) still leaves the body at the goal out: it is the one being walked to', () => {
    expect(planLocal({ probe: probeOf([]), from: me, goal, bodies: [master(1.0)], within: 1.5 }).kind).toBe('direct');
  });
});
