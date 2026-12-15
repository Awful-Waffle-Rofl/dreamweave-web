/**
 * RECON.transition-stepup-stepdown-port.c: the BSP step up is retail's
 * CTransition::step_up @ 0050b610 (ACE Transition.cs:744), not a raise and
 * retest. step_down runs with step_up set, so BSPTREE::step_sphere_down
 * @ 0053a210 → find_walkable lifts the feet sphere at the destination onto
 * the walkable polygon it overlaps (CPolygon::adjust_sphere_to_plane
 * @ 00538210, capped at 1.5 × the step), and the Placement insert
 * (sphere_intersects_solid on both body spheres) must pass where it lands.
 * Otherwise SPHEREPATH::step_up_slide slides.
 */
import { describe, it, expect } from 'vitest';
import { makePlane, findWalkable, FLOOR_WALKABLE_Z } from '@ac/shared';
import type { PhysicsPolygon, CollisionBSPNode, CollisionSphere } from '@ac/shared';
import { DungeonCollision, terrainStepUpLift } from '@ac/renderer/world/DungeonCollision.js';
import { outdoorGroundY } from '@ac/renderer/world/outdoorGround.js';
import { remoteBodyShape } from '@ac/renderer/world/RemoteTransition.js';
import { resolveArrival } from '@ac/renderer/world/fallPhysics.js';

type V = [number, number, number];

function quad(v0: V, v1: V, v2: V, v3: V): PhysicsPolygon {
  const vertices = [v0, v1, v2, v3].map(([x, y, z]) => ({ x, y, z }));
  return { vertices, plane: makePlane(vertices), numPts: 4 };
}

/** A floor (normal +Z) over [x0, x1] × [-2, 2] at height z. */
const floor = (x0: number, x1: number, z: number) => quad([x0, -2, z], [x1, -2, z], [x1, 2, z], [x0, 2, z]);
/** A ceiling (normal −Z) over [x0, x1] × [-2, 2] at height z. */
const ceiling = (x0: number, x1: number, z: number) => quad([x0, 2, z], [x1, 2, z], [x1, -2, z], [x0, -2, z]);
/** A riser facing −X at x, spanning z0..z1. */
const riser = (x: number, z0: number, z1: number) => quad([x, 2, z0], [x, -2, z0], [x, -2, z1], [x, 2, z1]);

function leaf(polys: PhysicsPolygon[]): CollisionBSPNode {
  return { type: 'LEAF', solid: false, boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 100 }, polygons: polys };
}

/** A GfxObj-shaped physics source holding `polys` in one leaf (addGfxObjCollision input). */
function gfx(polys: PhysicsPolygon[]) {
  const physicsPolygons = new Map<number, unknown>();
  const vertices = new Map<number, unknown>();
  let vi = 0;
  polys.forEach((p, pi) => {
    const ids: number[] = [];
    for (const v of p.vertices) { vertices.set(vi, { origin: v, normal: { x: 0, y: 0, z: 1 }, uvs: [] }); ids.push(vi++); }
    physicsPolygons.set(pi, { vertexIndices: ids, numVertices: ids.length, stippling: 0, sidesType: 0, portalIndex: -1, polyId: pi });
  });
  return {
    physicsBSP: { rootNode: { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: 0 }, radius: 100 }, inPolys: [...physicsPolygons.keys()] } },
    physicsPolygons,
    vertexArray: { vertices },
  } as never;
}

function collider(polys: PhysicsPolygon[]): DungeonCollision {
  const dc = new DungeonCollision();
  dc.addGfxObjCollision(1, gfx(polys), { x: 0, y: 0, z: 0 }, { w: 1, x: 0, y: 0, z: 0 }, 0, 0);
  return dc;
}

const UP = { x: 0, y: 0, z: 1 };
const R = DungeonCollision.BODY_SPHERE_RADIUS;
const H = DungeonCollision.STEP_UP_HEIGHT;
const FEET = DungeonCollision.LOWER_SPHERE_HEIGHT;

describe('findWalkable (BSPLEAF::find_walkable + CPolygon::adjust_sphere_to_plane)', () => {
  it('sets a sphere pushed into a tread down onto its plane and spends walk_interp', () => {
    const path = { walkInterp: 1, walkableAllowance: FLOOR_WALKABLE_Z };
    const sphere: CollisionSphere = { center: { x: 2.5, y: 0, z: FEET }, radius: R };
    const poly = findWalkable(leaf([floor(2, 5, 0.3)]), path, sphere, { x: 0, y: 0, z: -H }, UP);
    expect(poly).not.toBeNull();
    expect(sphere.center.z).toBeCloseTo(0.3 + R, 6);
    // interp = 1 − lift / H
    expect(path.walkInterp).toBeCloseTo(1 - (0.3 + R - FEET) / H, 6);
  });

  it('leaves a sphere resting on the plane (not pushed in) alone', () => {
    const path = { walkInterp: 1, walkableAllowance: FLOOR_WALKABLE_Z };
    const sphere: CollisionSphere = { center: { x: 2.5, y: 0, z: R }, radius: R };
    expect(findWalkable(leaf([floor(0, 5, 0)]), path, sphere, { x: 0, y: 0, z: -H }, UP)).toBeNull();
    expect(sphere.center.z).toBe(R);
    expect(path.walkInterp).toBe(1);
  });

  it('caps the lift at 1.5 × the movement (interp ≥ −0.5)', () => {
    const lift = (tread: number) => {
      const path = { walkInterp: 1, walkableAllowance: FLOOR_WALKABLE_Z };
      const sphere: CollisionSphere = { center: { x: 2.5, y: 0, z: FEET }, radius: R };
      return findWalkable(leaf([floor(2, 5, tread)]), path, sphere, { x: 0, y: 0, z: -H }, UP) ? sphere.center.z - FEET : 0;
    };
    expect(lift(0.85)).toBeCloseTo(0.85 + R - FEET, 6); // under 1.5 × 0.6 = 0.9
    expect(lift(0.92)).toBe(0); // over it
  });

  it('skips a face no flatter than the walkable allowance (FloorZ on the ground)', () => {
    // A 51° ramp: N.z = cos 51° ≈ 0.63 < FloorZ 0.664.
    const t = Math.tan((51 * Math.PI) / 180);
    const ramp = quad([2, -2, 0], [4, -2, 2 * t], [4, 2, 2 * t], [2, 2, 0]);
    expect(ramp.plane.normal.z).toBeLessThan(FLOOR_WALKABLE_Z);
    const path = { walkInterp: 1, walkableAllowance: FLOOR_WALKABLE_Z };
    const sphere: CollisionSphere = { center: { x: 2.5, y: 0, z: FEET }, radius: R };
    expect(findWalkable(leaf([ramp]), path, sphere, { x: 0, y: 0, z: -H }, UP)).toBeNull();
  });
});

describe('DungeonCollision BSP step up = CTransition::step_up', () => {
  it('lifts the body by the tread height it lands on, not the full StepUpHeight', () => {
    const dc = collider([floor(-1, 2, 0), riser(2, 0, 0.3), floor(2, 5, 0.3)]);
    const [dx] = dc.getAdjustedMovement({ x: 1.5, y: 0, z: 0 }, 0.6, 0);
    expect(dx).toBeCloseTo(0.6, 6);
    // Retail feet sphere sits 5 mm into the floor (0.475 centre, 0.48 radius).
    expect(dc.lastStepUp).toBeCloseTo(0.3 + R - FEET, 4);
    expect(dc.lastStepUp).toBeLessThan(H);
  });

  it('steps onto a ledge up to 1.5 × StepUpHeight that the old raise-and-retest refused', () => {
    const dc = collider([floor(-1, 2, 0), riser(2, 0, 0.85), floor(2, 5, 0.85)]);
    const [dx] = dc.getAdjustedMovement({ x: 1.5, y: 0, z: 0 }, 0.6, 0);
    expect(dx).toBeCloseTo(0.6, 6);
    expect(dc.lastStepUp).toBeCloseTo(0.85 + R - FEET, 4);
    // The floor search biased by the lift lands on the ledge (main.ts floorSearchFromY).
    expect(dc.getFloorHeight(2.1, 0, dc.lastStepUp)).toBeCloseTo(0.85, 4);
  });

  it('refuses a ledge above 1.5 × StepUpHeight: the body stays on its floor', () => {
    const dc = collider([floor(-1, 2, 0), riser(2, 0, 0.95), floor(2, 5, 0.95)]);
    const [dx, dz] = dc.getAdjustedMovement({ x: 1.5, y: 0, z: 0 }, 0.6, 0);
    expect(Math.hypot(dx, dz)).toBeLessThan(1e-6);
    expect(dc.lastStepUp).toBe(0);
  });

  it('fails the step when the body does not fit where it lands (Placement: a ceiling over the tread)', () => {
    const open = collider([floor(-1, 2, 0), riser(2, 0, 0.3), floor(2, 5, 0.3)]);
    open.getAdjustedMovement({ x: 1.5, y: 0, z: 0 }, 0.6, 0);
    expect(open.lastStepUp).toBeGreaterThan(0);

    // Head sphere at the landing: 0.305 + 1.35 = 1.655, top 2.135 — a 1.9 m ceiling cuts it.
    // The raise-and-retest never saw it (pos_hits_sphere skips downward faces).
    const low = collider([floor(-1, 2, 0), riser(2, 0, 0.3), floor(2, 5, 0.3), ceiling(2, 5, 1.9)]);
    const [dx, dz] = low.getAdjustedMovement({ x: 1.5, y: 0, z: 0 }, 0.6, 0);
    expect(low.lastStepUp).toBe(0);
    expect(Math.hypot(dx, dz)).toBeLessThan(1e-6); // step_up_slide along a wall met head-on: no motion
  });

  it('step_up_slide: a failed step slides along the riser', () => {
    const dc = collider([floor(-1, 2, 0), riser(2, 0, 0.95), floor(2, 5, 0.95)]);
    const [dx, dz] = dc.getAdjustedMovement({ x: 1.5, y: 0, z: 0 }, 0.4, 0.4);
    expect(dc.lastStepUp).toBe(0);
    expect(dx).toBeCloseTo(0, 6);
    expect(dz).toBeCloseTo(0.4, 6);
  });
});

/**
 * RECON.transition-stepup-stepdown-port.c.a — outside every EnvCell, the
 * step up's step_down also runs the land cell (CheckOtherCells →
 * CLandCell::find_env_collisions → OBJECTINFO::validate_walkable; ACE
 * LandCell.cs:37-66, ObjectInfo.cs:104-155). With step_up set the check
 * position is not lowered, so the terrain only lifts a feet sphere embedded
 * in it, and the Placement insert decides as for a BSP landing. A riser
 * with no walkable top is slid along, not stepped over by a raised retest.
 */
describe('terrainStepUpLift (validate_walkable during the step up)', () => {
  const flat = (height: number, waterDepth = 0) => ({ height, normal: { x: 0, y: 1, z: 0 }, waterDepth });

  it('a sphere above the terrain sets no contact plane: the step fails', () => {
    expect(terrainStepUpLift(0.01, flat(0), H)).toBeNull();
  });

  it('a sphere within EPSILON of the terrain lands without moving', () => {
    expect(terrainStepUpLift(0.0001, flat(0), H)).toBe(0);
    expect(terrainStepUpLift(-0.0001, flat(0), H)).toBe(0);
  });

  it('an embedded sphere is lifted onto the plane by -zDist', () => {
    expect(terrainStepUpLift(0, flat(0.35), H)).toBeCloseTo(0.35, 6);
  });

  it('refuses a lift past 1.1 × StepUpHeight (interp < -0.1)', () => {
    expect(terrainStepUpLift(0, flat(1.1 * H - 0.01), H)).toBeCloseTo(1.1 * H - 0.01, 6);
    expect(terrainStepUpLift(0, flat(1.1 * H + 0.01), H)).toBeNull();
  });

  it('needs a walkable plane (contact_plane.N.z ≥ FloorZ)', () => {
    const steep = { height: 0.2, normal: { x: Math.sqrt(1 - 0.6 * 0.6), y: 0.6, z: 0 } };
    expect(terrainStepUpLift(0, steep, H)).toBeNull();
  });

  it('adds the wading depth to the contact distance', () => {
    // 0.1 m under a flooded cell's 0.45 m depth: dist = -0.1 + 0.45 > EPSILON.
    expect(terrainStepUpLift(-0.1, flat(0, 0.45), H)).toBeNull();
    expect(terrainStepUpLift(-0.5, flat(0, 0.45), H)).toBeCloseTo(0.05, 6);
  });
});

describe('outdoor step up lands on the terrain (no BSP walkable under the feet)', () => {
  function outdoor(polys: PhysicsPolygon[], terrainAt: (x: number) => number | null, normalY = 1): DungeonCollision {
    const dc = collider(polys);
    dc.setTerrainLanding((x) => {
      const height = terrainAt(x);
      return height === null ? null : { height, normal: { x: Math.sqrt(1 - normalY * normalY), y: normalY, z: 0 } };
    });
    return dc;
  }

  it('a bare fence on flat terrain is not stepped over (the old raised retest cleared it)', () => {
    const dc = outdoor([riser(2, 0, 0.3)], () => 0);
    const [dx, dz] = dc.getAdjustedMovement({ x: 1.5, y: 0, z: 0 }, 0.6, 0);
    expect(dc.lastStepUp).toBe(0);
    expect(Math.hypot(dx, dz)).toBeLessThan(1e-6);
  });

  it('step_up_slide: a diagonal step into the bare fence slides along it', () => {
    const dc = outdoor([riser(2, 0, 0.3)], () => 0);
    const [dx, dz] = dc.getAdjustedMovement({ x: 1.5, y: 0, z: 0 }, 0.4, 0.4);
    expect(dc.lastStepUp).toBe(0);
    expect(dx).toBeCloseTo(0, 6);
    expect(dz).toBeCloseTo(0.4, 6);
  });

  it('lifts onto terrain rising past a low riser (a rock buried in a slope), by the terrain lift', () => {
    const dc = outdoor([riser(2, 0, 0.3)], (x) => (x >= 2 ? 0.35 : 0));
    const [dx] = dc.getAdjustedMovement({ x: 1.5, y: 0, z: 0 }, 0.6, 0);
    expect(dx).toBeCloseTo(0.6, 6);
    expect(dc.lastStepUp).toBeCloseTo(0.35 + R - FEET, 4);
  });

  it('refuses terrain more than 1.1 × StepUpHeight above the feet sphere', () => {
    const dc = outdoor([riser(2, 0, 0.3)], (x) => (x >= 2 ? 0.7 : 0));
    const [dx, dz] = dc.getAdjustedMovement({ x: 1.5, y: 0, z: 0 }, 0.6, 0);
    expect(dc.lastStepUp).toBe(0);
    expect(Math.hypot(dx, dz)).toBeLessThan(1e-6);
  });

  it('refuses an unwalkable terrain face at the landing', () => {
    const dc = outdoor([riser(2, 0, 0.3)], (x) => (x >= 2 ? 0.35 : 0), 0.6);
    const [dx, dz] = dc.getAdjustedMovement({ x: 1.5, y: 0, z: 0 }, 0.6, 0);
    expect(dc.lastStepUp).toBe(0);
    expect(Math.hypot(dx, dz)).toBeLessThan(1e-6);
  });

  it('with no terrain source (a dungeon collider outside its cells) the step fails', () => {
    const dc = collider([riser(2, 0, 0.3)]);
    const [dx, dz] = dc.getAdjustedMovement({ x: 1.5, y: 0, z: 0 }, 0.6, 0);
    expect(dc.lastStepUp).toBe(0);
    expect(Math.hypot(dx, dz)).toBeLessThan(1e-6);
  });

  it('a BSP tread still wins over the terrain beneath it', () => {
    const dc = outdoor([floor(-1, 2, 0), riser(2, 0, 0.3), floor(2, 5, 0.3)], () => 0);
    const [dx] = dc.getAdjustedMovement({ x: 1.5, y: 0, z: 0 }, 0.6, 0);
    expect(dx).toBeCloseTo(0.6, 6);
    expect(dc.lastStepUp).toBeCloseTo(0.3 + R - FEET, 4);
  });
});

/**
 * RECON.transition-stepup-stepdown-port.c.b — a CylSphere / Sphere obstacle
 * met by the feet sphere runs the same CTransition::step_up
 * (CCylSphere::step_sphere_up @ 0053b310 / CSphere::step_sphere_up @ 00537900): the
 * step down lands the feet sphere on the cylinder's top
 * (CCylSphere::step_sphere_down @ 0053a9b0: deltaz = Height + r − disp.Z) or
 * on a walkable spot of the sphere (CSphere::step_sphere_down @ 00536d20:
 * contact normal Z above FloorZ), then the Placement insert. The old raise
 * by the full StepUpHeight and retest is gone.
 */
describe('obstacle step up = CTransition::step_up (CylSphere / Sphere)', () => {
  it('lands on a knee-high cylinder top: the lift is Height + r − disp.Z, not StepUpHeight', () => {
    const dc = new DungeonCollision();
    dc.addCylinderObstacle('stump', 10, 10, 0.5, 0, 0.3);
    const [dx, dz] = dc.getAdjustedMovement({ x: 10, y: 0, z: 8.5 }, 0, 0.6);
    expect(dx).toBe(0);
    expect(dz).toBeCloseTo(0.6, 6);
    expect(dc.lastStepUp).toBeCloseTo(0.3 + R - FEET, 5);
    expect(dc.lastStepUp).toBeLessThan(H);
  });

  it('a cylinder raised off the ground lifts by its top above the feet sphere', () => {
    const dc = new DungeonCollision();
    dc.addCylinderObstacle('ledge', 10, 10, 0.5, 0.2, 0.5);
    dc.getAdjustedMovement({ x: 10, y: 0, z: 8.5 }, 0, 0.6);
    expect(dc.lastStepUp).toBeCloseTo(0.5 + R - FEET, 5);
  });

  it('fails the step when the body does not fit on the cylinder (Placement: a ceiling over it)', () => {
    // Head sphere on the top: 0.305 + 1.35 = 1.655, top 2.135 — a 1.9 m ceiling cuts it.
    const dc = collider([ceiling(5, 15, 1.9)]);
    dc.addCylinderObstacle('stump', 10, 0, 0.5, 0, 0.3);
    const [dx, dz] = dc.getAdjustedMovement({ x: 8.5, y: 0, z: 0 }, 0.6, 0);
    expect(dc.lastStepUp).toBe(0);
    expect(Math.hypot(dx, dz)).toBeLessThan(1e-6); // head-on: step_up_slide has no tangent
  });

  it('a body meeting a low sphere at its side finds no walkable spot and slides round it', () => {
    // Boulder radius 0.3 centred on the ground: radsum 0.78, rise 0.305 ≤ StepUpHeight,
    // so the step up is tried. At 0.6 m off its axis the surface normal Z is
    // ~0.64 < FloorZ: no contact plane, the step fails (the raised retest cleared it).
    const dc = new DungeonCollision();
    dc.addSphereObstacle('boulder', 10, 0, 10, 0.3);
    const [dx, dz] = dc.getAdjustedMovement({ x: 10, y: 0, z: 9.35 }, 0, 0.05);
    expect(dc.lastStepUp).toBe(0);
    expect(Math.hypot(dx, dz)).toBeLessThan(1e-6);
    // Met off-centre, the body slides along the tangent instead.
    const [sx, sz] = dc.getAdjustedMovement({ x: 10.3, y: 0, z: 9.35 }, 0, 0.12); // to 0.61 m off: normal Z 0.62
    expect(dc.lastStepUp).toBe(0);
    expect(Math.abs(sx)).toBeGreaterThan(0);
    expect(Math.hypot(sx, sz)).toBeLessThan(0.12);
  });

  it('a step deep enough onto the sphere top lands on its walkable spot by sqrt(reach² − dxy²) − disp.Z', () => {
    const dc = new DungeonCollision();
    dc.addSphereObstacle('boulder', 10, 0, 10, 0.3);
    // 0.65 m off the axis (clear) to 0.4 m: normal Z 0.86 > FloorZ.
    const [, dz] = dc.getAdjustedMovement({ x: 10, y: 0, z: 9.35 }, 0, 0.25);
    expect(dz).toBeCloseTo(0.25, 6);
    const reach = 0.3 + R;
    expect(dc.lastStepUp).toBeCloseTo(Math.sqrt(reach * reach - 0.4 * 0.4) - FEET, 4);
  });

  it('a creature-sized sphere (rise past StepUpHeight) is never stepped onto', () => {
    const dc = new DungeonCollision();
    dc.addSphereObstacle('body', 10, 1.0, 10, 1.0);
    const [dx, dz] = dc.getAdjustedMovement({ x: 10, y: 0, z: 8.4 }, 0, 0.2);
    expect(dc.lastStepUp).toBe(0);
    expect(Math.hypot(dx, dz)).toBeLessThan(1e-6);
  });
});

/**
 * The Drift hub's central platform (own-platform bug, 2026-12-15): Setup 0x020018c5's one CylSphere, radius 4.39, 0.39 m tall, no physics BSP, in an
 * interior cell whose floor is level 0. The human's StepDownHeight is 1.5 m (Setup 0x02000001), so the feet sphere at the lowered step-down position
 * (CTransition::step_down @ 0050b2a0: feet + lowerSphereHeight - 1.5) lies BELOW the cylinder's vertical span. Retail lands the body on it through
 * the second test of CCylSphere::step_sphere_down @ 0053a9b0: the lowered HEAD sphere (global_sphere[1]) still overlaps the cylinder
 * (CCylSphere::collides_with_sphere @ 0053a880), and the lift is taken from the feet sphere. CSphere::step_sphere_down @ 00536d20 makes the same
 * second test. Remote creatures run the same step down with their own shape (DungeonCollision.withBody, RemoteTransition).
 */
describe('a low platform cylinder is a contact for the human step-down height (1.5 m): the lowered head sphere test', () => {
  const HUMAN_DOWN = 1.5;
  const UPPER = DungeonCollision.UPPER_SPHERE_HEIGHT;
  const TOP = 0.39 + R - FEET;
  const platform = (): DungeonCollision => {
    const dc = new DungeonCollision();
    dc.addCylinderObstacle('platform', 10, 10, 4.39, 0, 0.39);
    return dc;
  };
  /** The same body with one sphere (feet = head, as withBody gives a one-sphere Setup): retail's single test. */
  const ONE_SPHERE = { radius: 0.48, height: 1.8, stepUpHeight: H, sphereRadius: R, sphereHeights: [FEET, FEET] as const, cell: 0 };

  it('the body standing on the platform top keeps it as its ground (stepDownContact and getBodyFloorHeight)', () => {
    const dc = platform();
    expect(dc.stepDownContact(10, 10, TOP, HUMAN_DOWN)?.y).toBeCloseTo(TOP, 6);
    expect(dc.getBodyFloorHeight(10, 10, TOP, HUMAN_DOWN)).toBeCloseTo(TOP, 6);
  });

  it('the ground follow over a level floor picks the platform top, not the floor under it', () => {
    const dc = platform();
    const ground = outdoorGroundY({ terrainHeight: () => 0, floorHeight: (x, z, y) => dc.getBodyFloorHeight(x, z, y, HUMAN_DOWN) }, 10, 10, TOP);
    expect(ground).toBeCloseTo(TOP, 6);
  });

  it('it is the head sphere that lands it: a one-sphere body standing there (its lowered feet sphere below the top) finds no contact', () => {
    const dc = platform();
    // The lowered feet sphere misses the cylinder's span; the lowered head sphere overlaps it.
    expect(Math.abs(0.39 / 2 - (TOP + FEET - HUMAN_DOWN))).toBeGreaterThan(R + 0.39 / 2);
    expect(Math.abs(0.39 / 2 - (TOP + UPPER - HUMAN_DOWN))).toBeLessThan(R + 0.39 / 2);
    expect(dc.withBody(ONE_SPHERE, () => dc.stepDownContact(10, 10, TOP, HUMAN_DOWN))).toBeNull();
  });

  it('a body 1 m over the top steps down onto it by the feet sphere (the lowered head sphere is above the top)', () => {
    const dc = platform();
    expect(TOP + 1 + UPPER - HUMAN_DOWN - (0.39 + R)).toBeGreaterThan(0);
    expect(dc.stepDownContact(10, 10, TOP + 1, HUMAN_DOWN)?.y).toBeCloseTo(TOP, 6);
    expect(dc.withBody(ONE_SPHERE, () => dc.stepDownContact(10, 10, TOP + 1, HUMAN_DOWN))?.y).toBeCloseTo(TOP, 6);
  });

  it('a body far above the platform is not caught by it, and one on the floor beside it is not lifted (the step up does that)', () => {
    const dc = platform();
    expect(dc.stepDownContact(10, 10, TOP + 3, HUMAN_DOWN)).toBeNull();
    expect(dc.stepDownContact(10, 10, 0, HUMAN_DOWN)).toBeNull();
  });

  it('an arrival beyond step-down reach over the top falls (resolveArrival on the frame ground), and the fall lands on the top', () => {
    const dc = platform();
    const arrivalZ = 1.9; // the server's z for a teleport 1.5 m over the top (live job 20261215143604-f60d8c)
    expect(dc.stepDownContact(10, 10, arrivalZ, HUMAN_DOWN)).toBeNull(); // nothing in step-down reach: the frame ground is the floor below
    const groundWithFloor = 0; // the cell floor the dungeon floor follow reads under it
    expect(resolveArrival(arrivalZ, groundWithFloor, HUMAN_DOWN, true)).toBe('fall');
    expect(resolveArrival(arrivalZ, groundWithFloor, HUMAN_DOWN, false)).toBe('wait');
    expect(resolveArrival(TOP, groundWithFloor, HUMAN_DOWN, true)).toBe('grounded');
    expect(resolveArrival(null, groundWithFloor, HUMAN_DOWN, true)).toBeNull();
    // The fall's floor follow searches from the falling feet: once within reach the top is the ground it lands on.
    expect(dc.getBodyFloorHeight(10, 10, 1.85, HUMAN_DOWN)).toBeCloseTo(TOP, 6);
  });

  it('walking off the rim: past radius + r the top is no contact, just inside it still is', () => {
    const dc = platform();
    expect(dc.stepDownContact(10 + 4.39 + 0.6, 10, TOP, HUMAN_DOWN)).toBeNull();
    expect(dc.stepDownContact(10 + 4.39 + 0.4, 10, TOP, HUMAN_DOWN)?.y).toBeCloseTo(TOP, 6);
  });

  it('a tall pillar is no floor from its foot, only from its top; a thin slab floating 2 m up is none from the floor', () => {
    const dc = new DungeonCollision();
    dc.addCylinderObstacle('pillar', 30, 10, 0.5, 0, 3);
    dc.addCylinderObstacle('slab', 50, 10, 1, 2, 2.1);
    expect(dc.stepDownContact(30, 10, 0, HUMAN_DOWN)).toBeNull();
    expect(dc.stepDownContact(30, 10, 2.9, HUMAN_DOWN)).toBeNull();
    expect(dc.stepDownContact(30, 10, 3 + R - FEET, HUMAN_DOWN)?.y).toBeCloseTo(3 + R - FEET, 6);
    expect(dc.stepDownContact(50, 10, 0, HUMAN_DOWN)).toBeNull();
  });

  it('a low sphere obstacle (a 0.2 m knob whose crown is 0.5 m up) is landed on by the same head sphere test', () => {
    const dc = new DungeonCollision();
    dc.addSphereObstacle('knob', 10, 0.3, 10, 0.2);
    const rest = 0.3 + 0.2 + R - FEET; // the feet sphere resting on the crown
    expect(Math.abs(rest + FEET - HUMAN_DOWN - 0.3)).toBeGreaterThan(0.2 + R); // the lowered feet sphere misses it
    expect(dc.stepDownContact(10, 10, rest, HUMAN_DOWN)?.y).toBeCloseTo(rest, 6);
    expect(dc.withBody(ONE_SPHERE, () => dc.stepDownContact(10, 10, rest, HUMAN_DOWN))).toBeNull();
  });

  it('a remote creature (the drudge, StepDownHeight 1.4) on an outdoor stump keeps its top through the shared step down', () => {
    const drudge = remoteBodyShape({
      radius: 0.6165971159934998, height: 1.5295000076293945, stepUpHeight: 0.6218000054359436, stepDownHeight: 1.399999976158142,
      spheres: [{ origin: { z: 0.4325000047683716 }, radius: 0.4359999895095825 }, { origin: { z: 1.090000033378601 }, radius: 0.4359999895095825 }],
    })!;
    const dc = new DungeonCollision();
    dc.addCylinderObstacle('sc:1:0', 10, 10, 0.5, 0, 0.3); // a landblock scenery cylinder (outdoor)
    const onTop = 0.3 + drudge.sphereRadius - drudge.sphereHeights[0];
    expect(dc.withBody({ ...drudge, cell: 0 }, () => dc.getBodyFloorHeight(10, 10, onTop, drudge.stepDownHeight))).toBeCloseTo(onTop, 6);
    const oneSphere = { ...drudge, sphereHeights: [drudge.sphereHeights[0], drudge.sphereHeights[0]] as const, cell: 0 };
    expect(dc.withBody(oneSphere, () => dc.stepDownContact(10, 10, onTop, drudge.stepDownHeight))).toBeNull();
  });
});

/**
 * RECON.transition-stepup-stepdown-port.c.b.a — the step down's contact
 * includes the CylSphere / Sphere obstacles (CheckOtherCells): the body that
 * stepped up onto a stump's top or a boulder's walkable crown stands there
 * (CCylSphere::step_sphere_down @ 0053a9b0, CSphere::step_sphere_down
 * @ 00536d20) instead of settling back to the ground inside the obstacle.
 */
describe('obstacle tops are step-down contacts (CylSphere / Sphere step_sphere_down)', () => {
  const DOWN = 0.4;
  const terrain = { terrainHeight: () => 0 };

  it('a body on a stump top stands on it: the ground is Height + r − lowerSphereHeight', () => {
    const dc = new DungeonCollision();
    dc.addCylinderObstacle('stump', 10, 10, 0.5, 0, 0.3);
    const top = 0.3 + R - FEET;
    expect(dc.getBodyFloorHeight(10, 10.2, top, DOWN)).toBeCloseTo(top, 6);
    const contact = dc.stepDownContact(10, 10.2, top, DOWN);
    expect(contact?.normal).toEqual({ x: 0, y: 1, z: 0 });
    expect(contact?.fits).toBe(true);
    // The outdoor ground rule picks the top over the terrain under it.
    const ground = outdoorGroundY({ ...terrain, floorHeight: (x, z, y) => dc.getBodyFloorHeight(x, z, y, DOWN) }, 10, 10.2, top);
    expect(ground).toBeCloseTo(top, 6);
  });

  it('the step up then the floor follow leave the body on the top, and walking across it is not a collision', () => {
    const dc = new DungeonCollision();
    dc.addCylinderObstacle('stump', 10, 10, 0.5, 0, 0.3);
    dc.getAdjustedMovement({ x: 10, y: 0, z: 8.5 }, 0, 0.6);
    const lift = dc.lastStepUp;
    expect(lift).toBeGreaterThan(0);
    const y = dc.getBodyFloorHeight(10, 9.1, lift, DOWN);
    expect(y).toBeCloseTo(lift, 6);
    // Resting r off the top, the feet sphere no longer overlaps the cylinder:
    // the next step across it moves freely, with no step up.
    const [dx, dz] = dc.getAdjustedMovement({ x: 10, y: y!, z: 9.1 }, 0, 0.3);
    expect(dx).toBe(0);
    expect(dz).toBeCloseTo(0.3, 6);
    expect(dc.lastStepUp).toBe(0);
  });

  it('past the top edge (beyond radius − EPSILON + r) there is no contact: the body walks off to the ground', () => {
    const dc = new DungeonCollision();
    dc.addCylinderObstacle('stump', 10, 10, 0.5, 0, 0.3);
    const top = 0.3 + R - FEET;
    expect(dc.getBodyFloorHeight(10, 10 + 0.5 + R + 0.01, top, DOWN)).toBeNull();
    const ground = outdoorGroundY({ ...terrain, floorHeight: (x, z, y) => dc.getBodyFloorHeight(x, z, y, DOWN) }, 10, 11.1, top);
    expect(ground).toBe(0);
  });

  it('a top further below than 1.1 × the step down is no contact (interp < −0.1)', () => {
    const dc = new DungeonCollision();
    dc.addCylinderObstacle('stump', 10, 10, 0.5, 0, 0.3);
    // Feet 1 m above the top: the lowered sphere does not reach it.
    expect(dc.getBodyFloorHeight(10, 10, 1.3, DOWN)).toBeNull();
    // A top higher than the search height is the step up's to climb, not the step down's.
    expect(dc.getBodyFloorHeight(10, 10, 0, DOWN)).toBeNull();
  });

  it('a boulder crown is a contact at sqrt(reach² − dxy²) above its centre; its flank (normal Z ≤ FloorZ) is not', () => {
    const dc = new DungeonCollision();
    dc.addSphereObstacle('boulder', 10, 0, 10, 0.3);
    const reach = 0.3 + R;
    const crown = Math.sqrt(reach * reach - 0.3 * 0.3) - FEET;
    const at = dc.getBodyFloorHeight(10, 10.3, crown, DOWN);
    expect(at).toBeCloseTo(crown, 6);
    const n = dc.stepDownContact(10, 10.3, crown, DOWN)!.normal;
    expect(n.y).toBeCloseTo(Math.sqrt(reach * reach - 0.09) / reach, 6);
    expect(n.y).toBeGreaterThan(FLOOR_WALKABLE_Z);
    // 0.65 m off the axis the surface normal Z is ~0.52: no contact plane.
    const flank = Math.sqrt(reach * reach - 0.65 * 0.65) - FEET;
    expect(dc.getBodyFloorHeight(10, 10.65, flank, DOWN)).toBeNull();
  });

  it('a BSP floor above an obstacle top still wins (the highest landing)', () => {
    const dc = collider([floor(5, 15, 0.5)]);
    dc.addCylinderObstacle('stump', 10, 0, 0.5, 0, 0.3);
    expect(dc.getBodyFloorHeight(10, 0, 0.5, DOWN)).toBeCloseTo(0.5, 4);
  });
});
