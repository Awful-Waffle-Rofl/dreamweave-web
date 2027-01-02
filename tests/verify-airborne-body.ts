/**
 * stepAirborneBody over hand-built collision: one case per rule of the airborne sweep. No game files.
 * (Recorded retail jumps over real landblocks: verify-airborne-body-retail.ts.)
 */
import { describe, expect, it } from 'vitest';
import { makePlane, type PhysicsPolygon } from '@ac/shared';
import { stepAirborneBody, type AirBody, type AirStep, type AirWorld } from '../packages/renderer/src/world/AirborneBody.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';

type V = [number, number, number];

/** The sources' origin; the cases below are in metres from it (AC axes: z up). */
const O = 1000;
const HZ = 30;

/** A flat quad whose normal points along `facing`. */
function quad(corners: V[], facing: V): PhysicsPolygon {
  const build = (c: V[]): PhysicsPolygon => {
    const vertices = c.map(([x, y, z]) => ({ x, y, z }));
    return { vertices, plane: makePlane(vertices), numPts: vertices.length };
  };
  const p = build(corners);
  const n = p.plane.normal;
  return n.x * facing[0] + n.y * facing[1] + n.z * facing[2] > 0 ? p : build([...corners].reverse());
}

/** A collider holding `polys` as one GfxObj-shaped source. */
function collider(...polys: PhysicsPolygon[]): DungeonCollision {
  const col = new DungeonCollision();
  if (!polys.length) return col;
  const physicsPolygons = new Map<number, unknown>();
  const vertices = new Map<number, unknown>();
  let vi = 0;
  polys.forEach((p, pi) => {
    const ids = p.vertices.map((v) => { vertices.set(vi, { origin: v }); return vi++; });
    physicsPolygons.set(pi, { vertexIndices: ids });
  });
  col.addGfxObjCollision('st:1:0:p0', {
    physicsBSP: { rootNode: { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: 0 }, radius: 100 }, inPolys: [...physicsPolygons.keys()] } },
    physicsPolygons, vertexArray: { vertices },
  } as never, { x: O, y: O, z: 0 }, { w: 1, x: 0, y: 0, z: 0 }, 0, 0);
  return col;
}

const world = (col: DungeonCollision, more: Partial<AirWorld> = {}): AirWorld => ({ collider: col, terrain: null, openSea: null, ...more });

/** A body with its feet at (x, y, height) from the origin, moving (vx, vy, up) in AC axes. */
function body(x: number, y: number, height: number, vx: number, vy: number, up: number, more: Partial<AirBody> = {}): AirBody {
  return {
    x: O + x, y: height, z: O + y, vx, vy: up, vz: vy,
    contact: null, slide: { slidingNormal: null }, stationary: 0, ...more,
  };
}

/** Steps until `stop` or `steps` frames; every step taken. */
function fly(w: AirWorld, start: AirBody, stop: (s: AirStep) => boolean, steps = 60): AirStep[] {
  const out: AirStep[] = [];
  let b = start;
  for (let i = 0; i < steps; i++) {
    const s = stepAirborneBody(b, 1 / HZ, w);
    out.push(s);
    if (stop(s)) break;
    b = s.body;
  }
  return out;
}

const hitSomething = (s: AirStep): boolean => s.hit !== null;
const landed = (s: AirStep): boolean => s.landed !== null;
/** The head sphere's top above the feet. */
const HEAD_TOP = 1.35 + 0.48;

describe('stepAirborneBody', () => {
  it('a flat ceiling turns the rise into a small fall', () => {
    const ceiling = quad([[-5, -5, 3], [5, -5, 3], [5, 5, 3], [-5, 5, 3]], [0, 0, -1]);
    const steps = fly(world(collider(ceiling)), body(0, 0, 0, 0, 0, 8), hitSomething);
    const s = steps[steps.length - 1];
    expect(s.hit!.y).toBeCloseTo(-1, 6);
    expect(s.impactVy).toBeGreaterThan(0);
    expect(s.body.vy).toBeCloseTo(-0.05 * s.impactVy, 6);
    for (const t of steps) expect(t.body.y + HEAD_TOP).toBeLessThanOrEqual(3 + 0.01);
  });

  it('a sloped ceiling turns part of the rise sideways', () => {
    // Lower towards +x: its normal points down and towards -x.
    const ceiling = quad([[-4, -4, 4.6], [4, -4, 1.4], [4, 4, 1.4], [-4, 4, 4.6]], [-0.37, 0, -0.93]);
    const s = fly(world(collider(ceiling)), body(0, 0, 0, 0, 0, 8), hitSomething).at(-1)!;
    expect(s.hit!.x).toBeLessThan(-0.3);
    expect(s.body.vx).toBeLessThan(-1);
    expect(s.body.vy).toBeLessThan(s.impactVy);
  });

  it('a wall takes away the speed into it and keeps the speed along it', () => {
    const wall = quad([[2, -9, -9], [2, 9, -9], [2, 9, 9], [2, -9, 9]], [-1, 0, 0]);
    const steps = fly(world(collider(wall)), body(0, 0, 0, 6, 3, 4), hitSomething);
    const s = steps[steps.length - 1];
    expect(s.hit!.x).toBeCloseTo(-1, 6);
    expect(s.body.vx).toBeCloseTo(-0.3, 6);
    expect(s.body.vz).toBeCloseTo(3, 6);
    expect(s.body.slide.slidingNormal).toEqual({ x: -1, z: 0 });
    for (const t of steps) expect(t.body.x - O).toBeLessThanOrEqual(2 - 0.48 + 0.01);
  });

  it('a body still touching a wall is stopped even while it leaves it, as retail', () => {
    const wall = quad([[0.4, -9, -9], [0.4, 9, -9], [0.4, 9, 9], [0.4, -9, 9]], [-1, 0, 0]);
    const s = stepAirborneBody(body(0, 0, 0, -0.5, 0, 2), 1 / HZ, world(collider(wall)));
    expect(s.hit!.x).toBeCloseTo(-1, 6);
    expect(s.body.x).toBeCloseTo(O, 9);
    expect(s.body.vx).toBe(-0.5);
  });

  it('a body at rest does not move in the step that starts it falling, as retail', () => {
    const s = stepAirborneBody(body(0, 0, 5, 0, 0, 0), 1 / HZ, world(collider()));
    expect(s.body.y).toBeCloseTo(5, 9);
    expect(s.body.vy).toBeCloseTo(-9.8 / HZ, 9);
    expect(s.body.stationary).toBe(0);
  });

  it('the second step in a row that goes nowhere stops the body, the third stands it', () => {
    // The head sphere is already into the ceiling: every step is refused.
    const ceiling = quad([[-5, -5, 1.7], [5, -5, 1.7], [5, 5, 1.7], [-5, 5, 1.7]], [0, 0, -1]);
    const steps = fly(world(collider(ceiling)), body(0, 0, 0, 2, 0, 5), landed, 4);
    // The third frame starts at rest: gravity only, no move, so no transition counts.
    expect(steps.map((s) => s.body.stationary)).toEqual([1, 2, 2, 3]);
    expect(steps[0].body.vx).toBeCloseTo(2, 6);
    expect([steps[1].body.vx, steps[1].body.vy, steps[1].body.vz]).toEqual([0, 0, 0]);
    expect(steps[1].landed).toBeNull();
    expect(steps[3].landed!.support).toEqual({ kind: 'wedged' });
    expect(steps[3].body.y).toBeCloseTo(0, 9);
  });

  it('lands on a sphere', () => {
    const col = collider();
    col.addSphereObstacle('st:1:1:s0', O, 1, O, 1);
    const s = fly(world(col), body(0.3, 0, 3, 0, 0, 0), landed).at(-1)!;
    expect(s.landed!.support).toEqual({ kind: 'object', key: 'st:1:1:s0' });
    expect(s.landed!.normal.y).toBeGreaterThan(0.9);
    // The lower sphere rests on it: centres 1.48 apart (less ACE's epsilon).
    expect(Math.hypot(s.body.x - O, s.body.y + 0.005 + 0.475 - 1)).toBeCloseTo(1.48, 2);
  });

  it('lands on the top of a cylinder', () => {
    const col = collider();
    col.addCylinderObstacle('st:1:2:c0', O, O, 1, 0, 1.2);
    const s = fly(world(col), body(0.5, 0, 3, 0, 0, 0), landed).at(-1)!;
    expect(s.landed!.support).toEqual({ kind: 'object', key: 'st:1:2:c0' });
    expect(s.landed!.normal).toEqual({ x: 0, y: 1, z: 0 });
    expect(s.body.y).toBeCloseTo(1.2, 4);
  });

  /** A face through (1, 0, 0) rising towards +x, its normal's up part `nz`. */
  function face(nz: number): PhysicsPolygon {
    const across = Math.sqrt(1 - nz * nz);
    const at = (up: number): number => 1 + (up * nz) / across;
    return quad([[at(-6), -9, -6], [at(6), -9, 6], [at(6), 9, 6], [at(-6), 9, -6]], [-across, 0, nz]);
  }

  it('comes into contact with a face just above LandingZ, and slides on it instead of landing', () => {
    const steps = fly(world(collider(face(0.12))), body(0, 0, 0, 5, 0, -1), (s) => s.body.contact !== null, 10);
    const s = steps[steps.length - 1];
    expect(s.body.contact!.y).toBeCloseTo(0.12, 6);
    expect(s.landed).toBeNull();
  });

  it('only bounces off a face just below LandingZ', () => {
    const steps = fly(world(collider(face(0.05))), body(0, 0, 0, 5, 0, -1), () => false, 10);
    expect(steps.some(hitSomething)).toBe(true);
    for (const s of steps) {
      expect(s.body.contact).toBeNull();
      expect(s.landed).toBeNull();
    }
  });

  it('a creature sphere blocks but is not landed on', () => {
    const col = collider();
    col.addSphereObstacle('creature:80000001:s0', O, 1, O, 1);
    const w = world(col, { isCreature: (key) => String(key).startsWith('creature:') });
    const steps = fly(w, body(0.3, 0, 3, 0, 0, 0), landed, 20);
    expect(steps.some(hitSomething)).toBe(true);
    expect(steps.every((s) => s.landed?.support.kind !== 'object')).toBe(true);
    // The same shape without the predicate (a lifestone's key has the same prefix) is landed on.
    expect(fly(world(col), body(0.3, 0, 3, 0, 0, 0), landed, 20).at(-1)!.landed!.support.kind).toBe('object');
  });

  it('registers creatures for the step and releases them', () => {
    const col = collider();
    const w = world(col, {
      creatures: (c) => {
        (c as DungeonCollision).addCylinderObstacle('creature:1:c0', O, O, 1, 0, 1.2);
        return () => (c as DungeonCollision).removeKey('creature:1:c0');
      },
    });
    expect(fly(w, body(0.5, 0, 1.25, 0, 0, -3), landed, 5).at(-1)!.landed).not.toBeNull();
    expect(col.cylinderCount).toBe(0);
  });

  it('leaves the collider state of the player alone', () => {
    const col = collider(quad([[-5, -5, 3], [5, -5, 3], [5, 5, 3], [-5, 5, 3]], [0, 0, -1]));
    const normal = { x: 0, z: 1 };
    col.lastStepUp = 0.25;
    col.collisionNormal = normal;
    fly(world(col), body(0, 0, 0, 1, 0, 8), hitSomething);
    expect(col.lastStepUp).toBe(0.25);
    expect(col.collisionNormal).toBe(normal);
  });
});
