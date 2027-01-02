/**
 * stepAirborneBody over hand-built collision: one case per rule of the airborne sweep. No game files.
 * (Recorded retail jumps over real landblocks: verify-airborne-body-retail.ts.)
 */
import { describe, expect, it } from 'vitest';
import { makePlane, type PhysicsPolygon } from '@ac/shared';
import { clearOfFaces, stepAirborneBody, takeOffBody, type AirBody, type AirStep, type AirWorld } from '../packages/renderer/src/world/AirborneBody.js';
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

const world = (col: DungeonCollision, more: Partial<AirWorld> = {}): AirWorld =>
  ({ collider: col, terrain: null, openSea: null, isCreature: () => false, ...more });

/** A body with its feet at (x, y, height) from the origin, moving (vx, vy, up) in AC axes. */
function body(x: number, y: number, height: number, vx: number, vy: number, up: number, more: Partial<AirBody> = {}): AirBody {
  return {
    x: O + x, y: height, z: O + y, vx, vy: up, vz: vy,
    contact: null, slide: { slidingNormal: null }, stationary: 0, blocked: 0, cell: 0, ...more,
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

  /** A floor at height 0, and a wall across x = 0.6 facing back. */
  const floor = (): PhysicsPolygon => quad([[-9, -9, 0], [9, -9, 0], [9, 9, 0], [-9, 9, 0]], [0, 0, 1]);
  const wall = (): PhysicsPolygon => quad([[0.6, -9, -1], [0.6, 9, -1], [0.6, 9, 4], [0.6, -9, 4]], [-1, 0, 0]);

  // Breaks without the walkable `break` in airTransition.
  it.each([
    ['a long frame', 0.8, 3, -15, 0.1, false],
    ['a fast fall', 0.1, 6, -20, 1 / 30, false],
    ['a fast fall into a wall', 0.1, 6, -20, 1 / 30, true],
  ])('a landing before the last sub-step ends the sweep: %s', (_, height, vx, up, dt, walled) => {
    const w = world(collider(floor(), ...(walled ? [wall()] : [])));
    const s = stepAirborneBody(body(0, 0, height, vx, 0, up), dt, w);
    expect(s.landed).not.toBeNull();
    expect(s.body.y).toBeCloseTo(0, 2);
    expect(s.body.vx).toBeCloseTo(vx, 6);
    expect(s.unusedSeconds).toBeGreaterThan(0);
    expect(s.unusedSeconds).toBeLessThan(dt);
  });

  // Breaks without `if (walkable && vy < 0) vy = 0`, and with impactVy taken only when there is a hit normal.
  it('a landing reports the speed it came down at and keeps only the run', () => {
    const s = fly(world(collider(floor())), body(0, 0, 0.5, 2, 0, -3), landed, 20).at(-1)!;
    expect(s.impactVy).toBeLessThan(-3);
    expect(s.body.vy).toBe(0);
    expect(s.body.vx).toBeCloseTo(2, 6);
    expect(s.hit).toBeNull();
  });

  // Breaks with `share` fixed at 1.
  it('counts the time gone nowhere, not the steps, at a high frame rate', () => {
    // The head sphere is already into the ceiling: every step is refused.
    const w = world(collider(quad([[-5, -5, 1.7], [5, -5, 1.7], [5, 5, 1.7], [-5, 5, 1.7]], [0, 0, -1])));
    let b = body(0, 0, 0, 2, 0, 5);
    const seen: [number, boolean][] = [];
    for (let i = 0; i < 8; i++) { b = stepAirborneBody(b, 1 / 120, w).body; seen.push([b.stationary, b.vx !== 0]); }
    // Four frames to a retail step: the velocity stops after two steps' time, as at 30 Hz.
    expect(seen).toEqual([[0, true], [0, true], [0, true], [1, true], [1, true], [1, true], [1, true], [2, false]]);
  });

  // Breaks with the contact mode off (`s.hadContact = false`): the body bounces off the face instead of running down it.
  it('runs down a steep face it is in contact with, and lands at its foot', () => {
    const across = Math.sqrt(1 - 0.5 * 0.5);
    const slope = quad([[0, -9, 0], [-9 * 0.5 / across, -9, 9], [-9 * 0.5 / across, 9, 9], [0, 9, 0]], [across, 0, 0.5]);
    const steps = fly(world(collider(floor(), slope)), body(-1.2, 0, 3.4, 0, 0, -1), landed, 90);
    const first = steps.findIndex((s) => s.body.contact !== null);
    expect(first).toBeGreaterThanOrEqual(0);
    const down = steps.slice(first, -1);
    expect(down.length).toBeGreaterThan(3);
    for (const s of down) expect(s.body.contact!.y).toBeCloseTo(0.5, 6);
    expect(steps.at(-1)!.landed!.normal.y).toBeCloseTo(1, 6);
  });

  // Breaks without the check_contact block in stepAirborneBody: the body would run along the plane it is leaving.
  it('drops a contact it is moving away from', () => {
    const contact = { x: 0.8, y: 0.6, z: 0, d: -(0.8 * O) };
    const s = stepAirborneBody(body(0.5, 0, 2, 3, 0, 1, { contact }), 1 / HZ, world(collider()));
    expect(s.body.contact).toBeNull();
    expect(s.body.y).toBeGreaterThan(2);
    expect(s.body.vx).toBeCloseTo(3, 6);
  });

  // Breaks with `slope` always null.
  it('hands steep terrain over instead of landing on it', () => {
    const n = { x: -Math.sqrt(1 - 0.4 * 0.4), y: 0.4, z: 0 };
    const terrain = (x: number): { height: number; normal: typeof n } => ({ height: ((x - O) * -n.x) / n.y, normal: n });
    const s = fly(world(collider(), { terrain }), body(0, 0, 1, 0, 0, -2), (q) => q.slope !== null, 30).at(-1)!;
    expect(s.slope).not.toBeNull();
    expect(s.slope!.y).toBeCloseTo(0.4, 6);
    expect(s.landed).toBeNull();
    expect(s.body.contact).toBeNull();
    expect(s.impactVy).toBeLessThan(0);
  });

  // Breaks without the restore in DungeonCollision.bodySources.
  it('leaves the room and the cell hint of the player alone', () => {
    const room = quad([[-5, -5, 0], [5, -5, 0], [5, 5, 0], [-5, 5, 0]], [0, 0, 1]);
    // The fifth vertex is the room's height, for its bounds.
    const vertices = new Map([...room.vertices, { x: 0, y: 0, z: 5 }].map((v, i) => [i, { origin: v }]));
    const col = new DungeonCollision();
    col.addCell(0x00000100, {
      physicsBSP: { rootNode: { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: 0 }, radius: 100 }, inPolys: [0] } },
      physicsPolygons: new Map([[0, { vertexIndices: [0, 1, 2, 3] }]]),
      vertexArray: { vertices },
      cellBSP: { rootNode: { type: 'LEAF', solid: 0 } },
    } as never, { origin: { x: O, y: O, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } } as never);
    const player = col as unknown as { bodyCell: number; lastShellCell: number };
    player.bodyCell = 0x00000155;
    player.lastShellCell = 0x00000177;
    const s = fly(world(col), body(0, 0, 0.5, 0, 0, -2, { cell: 0x00000100 }), landed, 20).at(-1)!;
    expect(s.landed).not.toBeNull();
    expect(s.body.cell).toBe(0x00000100);
    expect([player.bodyCell, player.lastShellCell]).toEqual([0x00000155, 0x00000177]);
  });

  /** A take-off from the floor at height 0. */
  const takeOff = (up: number): AirBody => body(0, 0, 0, 0, 0, up, { contact: { x: 0, y: 1, z: 0, d: 0 } });

  // Breaks without the clearStart call: every step touches the wall and is refused.
  it('moves a take-off out of a wall it was left in, then lets it rise', () => {
    const near = quad([[0.43, -9, -1], [0.43, 9, -1], [0.43, 9, 4], [0.43, -9, 4]], [-1, 0, 0]);
    const s = stepAirborneBody(takeOff(5), 1 / HZ, world(collider(floor(), near)));
    expect(s.body.x - O).toBeCloseTo(0.43 - 0.48 - 0.001, 4);
    expect(s.body.y).toBeGreaterThan(0.15);
  });

  /** A level ledge facing up at `height`, from `x` on. */
  const ledge = (x: number, height: number): PhysicsPolygon =>
    quad([[x, -9, height], [1.5, -9, height], [1.5, 9, height], [x, 9, height]], [0, 0, 1]);
  const cleared = (...polys: PhysicsPolygon[]): { x: number; y: number; z: number } =>
    clearOfFaces(takeOff(0), world(collider(...polys)));

  // Breaks when the walkable branch of deepestOverlap takes the shortest way out: the body is pushed off the tread.
  it('lifts a foot sphere left in a tread straight up onto its plane', () => {
    const p = cleared(ledge(0.3, 0.2));
    expect(p.x).toBeCloseTo(O, 6);
    expect(p.y).toBeGreaterThan(0.19);
  });

  // Breaks when the plane's distance alone moves the body: it is lifted the whole 0.46 m onto a ledge it only nears.
  it('moves no body onto a ledge it does not overlap', () => {
    expect(cleared(ledge(0.48, 0.46))).toEqual({ x: O, y: 0, z: O });
  });

  // Breaks when the head sphere takes the foot's straight-up lift: the body pops 0.45 m onto the ledge.
  it('pushes a head sphere left in a ledge out sideways', () => {
    const p = cleared(ledge(0.47, 1.32));
    expect(p.y).toBeCloseTo(0, 6);
    expect(p.x - O).toBeLessThan(-0.005);
    expect(p.x - O).toBeGreaterThan(-0.03);
  });

  // Breaks when every take-off is moved out of its faces, not only one whose first step gets nowhere.
  it('does not move a take-off whose first step goes', () => {
    const s = stepAirborneBody(takeOff(5), 1 / HZ, world(collider(floor(), ledge(0.3, 0.2))));
    expect(s.body.y).toBeLessThan(0.2);
  });

  // Breaks without pressedWall: the run goes on into the wall the ground path stopped short of.
  it('gives a take-off pressed against a wall it runs into that wall as its sliding normal', () => {
    const wall = quad([[0.54, -9, -1], [0.54, 9, -1], [0.54, 9, 4], [0.54, -9, 4]], [-1, 0, 0]);
    const s = stepAirborneBody({ ...takeOff(4.5), vx: 8 }, 1 / HZ, world(collider(floor(), wall)));
    expect(s.body.x).toBeCloseTo(O, 6);
    expect(s.body.y).toBeGreaterThan(0.1);
  });

  const LAYOUT = { radius: 0.48, heights: [0.475, 1.35] };
  const STILL = { slidingNormal: null };

  /** A jamb's face square to +x at x = 0.1, from 0.5 m to the side on: within reach of the body, never in its way. */
  const jamb = (from: number, to: number): PhysicsPolygon =>
    quad([[0.1, 0.5, from], [0.1, 2, from], [0.1, 2, to], [0.1, 0.5, to]], [-1, 0, 0]);

  // Breaks when the wall is taken before the first step is flown: the run stops at a face it would have passed.
  it('runs a jump past a jamb beside it', () => {
    const s = stepAirborneBody({ ...takeOff(4.5), vx: 8 }, 1 / HZ, world(collider(floor(), jamb(-1, 4))));
    expect(s.body.x - O).toBeCloseTo(8 / HZ, 6);
  });

  // Breaks the same way: the low rail ahead is within reach at take-off, and the jump is over it.
  it('runs a jump over a low rail it clears', () => {
    const rail = quad([[0.5, -9, -1], [0.5, 9, -1], [0.5, 9, 0.2], [0.5, -9, 0.2]], [-1, 0, 0]);
    const s = stepAirborneBody({ ...takeOff(6), vx: 8 }, 1 / HZ, world(collider(floor(), rail)));
    expect(s.body.x - O).toBeCloseTo(8 / HZ, 6);
  });

  // Breaks when a body walking off, still in contact with its floor, is given the jamb's sliding normal.
  it('walks off a ledge past a jamb beside it and falls', () => {
    const top = quad([[-3, -9, 3], [0, -9, 3], [0, 9, 3], [-3, 9, 3]], [0, 0, 1]);
    const off = takeOffBody({ x: O, y: 3, z: O }, { x: 4, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, STILL, 0, LAYOUT);
    const steps = fly(world(collider(top, jamb(2, 5))), off, () => false, 10);
    const last = steps[steps.length - 1];
    expect(last.body.x - O).toBeGreaterThan(1);
    expect(last.body.y).toBeLessThan(2.9);
    expect(last.landed).toBeNull();
  });

  // Breaks when either sign of CSphere::step_sphere_down's walk_interp is turned: the contact is lost on the way down.
  it('keeps its contact stepping down the flank of a sphere', () => {
    const col = collider();
    col.addSphereObstacle('st:1:1:s0', O, 1, O, 2);
    const steps = fly(world(col), body(2.1, 0, 4, 0, 0, 0), () => false, 60);
    const first = steps.findIndex((s) => s.body.contact !== null);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(steps.slice(first, first + 4).map((s) => s.body.contact !== null)).toEqual([true, true, true, true]);
  });

  // Breaks when CCylSphere::step_sphere_down's sign is turned: the step across the top finds nothing.
  it('keeps its contact over a step across the top of a cylinder', () => {
    const col = collider();
    col.addCylinderObstacle('st:1:2:c0', O, O, 1, 0, 1.2);
    const start = takeOffBody({ x: O, y: 1.2, z: O }, { x: 3, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, STILL, 0, LAYOUT);
    const s = stepAirborneBody(start, 1 / HZ, world(col));
    expect(s.body.contact).not.toBeNull();
    expect(s.landed?.support).toEqual({ kind: 'object', key: 'st:1:2:c0' });
  });

  // Breaks without planeLift: a body sunk under the plane it slides on stays sunk.
  it('lifts a body sunk under the steep plane it slides on back onto it', () => {
    const n = { x: 0.8, y: 0.6, z: 0 };
    const start = takeOffBody({ x: O, y: 5, z: O }, { x: 0, y: 0, z: 3 }, n, STILL, 0, LAYOUT);
    const sunk = { ...start, contact: { ...start.contact!, d: start.contact!.d - 0.05 } };
    const s = stepAirborneBody(sunk, 1 / HZ, world(collider()));
    const centre = { x: s.body.x, y: s.body.y + 0.48, z: s.body.z };
    expect(n.x * centre.x + n.y * centre.y + n.z * centre.z + sunk.contact!.d).toBeCloseTo(0.48, 3);
  });

  // Breaks when a failed landing ignores the face the body was on: it bounces off the wall instead of stopping.
  it('stops a body leaving a steep face whose first step ends on a wall with no walkable under it', () => {
    const wall = quad([[0.54, -9, -1], [0.54, 9, -1], [0.54, 9, 4], [0.54, -9, 4]], [-1, 0, 0]);
    const w = world(collider(wall));
    // Too steep to stand on, so this is no take-off.
    const off = takeOffBody({ x: O, y: 0, z: O }, { x: 9, y: 4.5, z: 0 }, { x: 0.8, y: 0.6, z: 0 }, STILL, 0, LAYOUT);
    const s = stepAirborneBody(off, 1 / HZ, w);
    expect([s.body.vx, s.body.vy, s.body.vz]).toEqual([0, 0, 0]);
    // The face it left is not taken up again, and the wall gives no sliding normal.
    expect(s.body.contact).toBeNull();
    expect(s.body.slide.slidingNormal).toBeNull();
    // The same flight with no face left behind bounces off.
    expect(stepAirborneBody({ ...off, contact: null }, 1 / HZ, w).body.vx).toBeLessThan(0);
  });

  // Breaks when a point no cell holds is taken as outdoors.
  it('keeps its room past a corner that reaches no land', () => {
    const west = quad([[-5, -5, 0], [5, -5, 0], [5, 5, 0], [-5, 5, 0]], [0, 0, 1]);
    const vertices = new Map([...west.vertices, { x: 0, y: 0, z: 5 }].map((v, i) => [i, { origin: v }]));
    const col = new DungeonCollision();
    col.addCell(0x00000100, {
      physicsBSP: { rootNode: { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: 0 }, radius: 100 }, inPolys: [0] } },
      physicsPolygons: new Map([[0, { vertexIndices: [0, 1, 2, 3] }]]),
      vertexArray: { vertices },
      // The room holds x <= 0 only.
      cellBSP: { rootNode: { splittingPlane: { normal: { x: -1, y: 0, z: 0 }, distance: 0 } } },
    } as never, { origin: { x: O, y: O, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } } as never, [], []);
    const s = stepAirborneBody(body(-0.1, 0, 2, 6, 0, 0, { cell: 0x00000100 }), 1 / HZ, world(col));
    expect(s.body.x).toBeGreaterThan(O);
    expect(s.body.cell).toBe(0x00000100);
  });

  // Breaks when clearStart runs without a contact: a body in flight would be moved.
  it('moves no body that is not taking off', () => {
    const near = quad([[0.43, -9, -1], [0.43, 9, -1], [0.43, 9, 4], [0.43, -9, 4]], [-1, 0, 0]);
    const s = stepAirborneBody(body(0, 0, 1, 0, 0, 5), 1 / HZ, world(collider(near)));
    expect(s.body.x).toBe(O);
  });
});
