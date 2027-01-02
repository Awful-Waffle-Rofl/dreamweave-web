/**
 * `?missilecourse` (dreamweave/world/missileCourse.ts): a flying missile lists once what of the buildings and scenery its
 * line can meet, and its moves test only that. It may change no answer, so the main test runs the same move through the
 * course and through `DungeonCollision.sweepSphere` on the same collider and compares exactly: the contact, and the cell
 * hint (lastShellCell) the scope test leaves for later lookups. The real-landblock case needs the DATs.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { makePlane, type PhysicsPolygon } from '@ac/shared';
import { DungeonCollision, type CollisionKey } from '../packages/renderer/src/world/DungeonCollision.js';
import { COURSE_RANGE, courseOf, installMissileCourse, MissileCourse, missileCourseStats, sweepScenery } from '../packages/renderer/src/dreamweave/world/missileCourse.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { DAT_PATHS } from './_harness/dat.js';

type Vec = { x: number; y: number; z: number };
type Rand = () => number;
function rng(seed: number): Rand {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BX = 0x33, BY = 0xd9;
const OX = BX * 192, OY = BY * 192;
/** The arena: the first SIZE m of the landblock both ways (THREE x, z from OX, OY; y = height). */
const SIZE = 150;

// ── Synthetic sources ────────────────────────────────────────────────────

type P = [number, number, number];
function quad(v: P[]): PhysicsPolygon {
  const vertices = v.map(([x, y, z]) => ({ x, y, z }));
  return { vertices, plane: makePlane(vertices), numPts: vertices.length };
}
/** The six faces of a box (AC axes), outward. */
function boxFaces(hx: number, hy: number, z0: number, z1: number): PhysicsPolygon[] {
  return [
    quad([[-hx, -hy, z0], [-hx, -hy, z1], [-hx, hy, z1], [-hx, hy, z0]]),
    quad([[hx, -hy, z0], [hx, hy, z0], [hx, hy, z1], [hx, -hy, z1]]),
    quad([[-hx, -hy, z0], [hx, -hy, z0], [hx, -hy, z1], [-hx, -hy, z1]]),
    quad([[-hx, hy, z0], [-hx, hy, z1], [hx, hy, z1], [hx, hy, z0]]),
    quad([[-hx, -hy, z1], [hx, -hy, z1], [hx, hy, z1], [-hx, hy, z1]]),
    quad([[-hx, -hy, z0], [-hx, hy, z0], [hx, hy, z0], [hx, -hy, z0]]),
  ];
}
/** The GfxObj shape buildCollisionBSP reads: one leaf; `bounded` false = no bounding sphere, `at` its sphere's centre. */
function gfx(polys: PhysicsPolygon[], bounded = true, at: P = [0, 0, 0]) {
  const physicsPolygons = new Map<number, unknown>();
  const vertices = new Map<number, unknown>();
  let vi = 0;
  polys.forEach((p, pi) => {
    const ids: number[] = [];
    for (const v of p.vertices) { vertices.set(vi, { origin: v, normal: { x: 0, y: 0, z: 1 }, uvs: [] }); ids.push(vi++); }
    physicsPolygons.set(pi, { vertexIndices: ids, numVertices: ids.length, stippling: 0, sidesType: 0, portalIndex: -1, polyId: pi });
  });
  const radius = Math.max(...polys.flatMap((p) => p.vertices).map((v) => Math.hypot(v.x - at[0], v.y - at[1], v.z - at[2])));
  const sphere = bounded ? { origin: { x: at[0], y: at[1], z: at[2] }, radius } : undefined;
  return {
    physicsBSP: { rootNode: { type: 'LEAF', solid: 0, sphere, inPolys: [...physicsPolygons.keys()] } },
    physicsPolygons,
    vertexArray: { vertices },
  } as never;
}

/** An env cell: its volume is the box; its physics the faces given. */
function cellStruct(hx: number, hy: number, z1: number, faces: PhysicsPolygon[], sphereAt?: P): never {
  const g = gfx(faces, true, sphereAt) as unknown as { physicsPolygons: Map<number, unknown>; vertexArray: { vertices: Map<number, unknown> }; physicsBSP: unknown };
  // The volume's corners, so the cell's bounds cover the volume whatever the physics covers.
  let vi = g.vertexArray.vertices.size;
  for (const x of [-hx, hx]) for (const y of [-hy, hy]) for (const z of [0, z1]) g.vertexArray.vertices.set(vi++, { origin: { x, y, z } });
  const planes: [P, number][] = [[[1, 0, 0], hx], [[-1, 0, 0], hx], [[0, 1, 0], hy], [[0, -1, 0], hy], [[0, 0, 1], 0], [[0, 0, -1], z1]];
  let node: unknown;
  for (const [[x, y, z], distance] of planes.reverse()) node = { splittingPlane: { normal: { x, y, z }, distance }, posNode: node };
  return { vertexArray: g.vertexArray, polygons: g.physicsPolygons, portals: [], physicsPolygons: g.physicsPolygons, physicsBSP: g.physicsBSP, cellBSP: { rootNode: node }, drawingBSP: null } as never;
}

const yaw = (a: number, tilt = 0) => {
  const cz = Math.cos(a / 2), sz = Math.sin(a / 2), cx = Math.cos(tilt / 2), sx = Math.sin(tilt / 2);
  return { w: cz * cx, x: cz * sx, y: sz * sx, z: sz * cx };
};

const CELL = (i: number) => ((BX << 24) | (BY << 16) | (0x100 + i)) >>> 0;

/** One source of any kind at (x, z) under a key of any scope. */
function addRandom(c: DungeonCollision, rand: Rand, key: CollisionKey, x = rand() * SIZE, z = rand() * SIZE): void {
  const kind = rand();
  if (kind < 0.45) {
    const g = gfx(boxFaces(0.4 + rand() * 3, 0.2 + rand() * 2, 0, 1 + rand() * 3), rand() > 0.03);
    c.addGfxObjCollision(key, g, { x, y: z, z: 0 }, yaw(rand() * 6.283, rand() < 0.2 ? rand() * 0.3 : 0), OX, OY, 0.5 + rand() * 1.5,
      { building: String(key).startsWith('bl:') });
  } else if (kind < 0.75) {
    const bottom = rand() < 0.2 ? -Infinity : rand() * 1.5;
    c.addCylinderObstacle(key, OX + x, OY + z, 0.2 + rand() * (rand() < 0.05 ? 8 : 1.5), bottom, rand() < 0.2 ? Infinity : 2 + rand() * 3);
  } else {
    c.addSphereObstacle(key, OX + x, rand() * 3, OY + z, 0.2 + rand() * 1.8);
  }
}

function randomKey(rand: Rand, i: number): string {
  const r = rand();
  if (r < 0.3) return `sc:1:${i}:p0`;
  if (r < 0.5) return `st:1:${i}:p0`;
  if (r < 0.65) return `bl:1:${i}:p0`;
  if (r < 0.8) return `cs:${CELL(Math.floor(rand() * 5))}:${i}:p0`;
  return `other:${i}`;
}

/**
 * Trees, rocks and walls, and five env cells: 0 and 1 overlap and no portal joins them (each a group of its own), 2 leads
 * outside, 3 joins 0, and 4 is a big volume whose physics is one small floor in a corner.
 */
function world(seed: number): DungeonCollision {
  const rand = rng(seed), c = new DungeonCollision();
  const at = (x: number, y: number) => ({ origin: { x, y, z: 0 }, orientation: yaw(0) }) as never;
  const room = (i: number, x: number, y: number, half: number, neighbors: number[], outside: number[] = []) =>
    c.addCell(CELL(i), cellStruct(half, half, 6, boxFaces(half, half, 0, 6).slice(0, 4)), at(x, y), outside, neighbors.map(CELL));
  room(0, 60, 60, 12, [3]);
  room(1, 72, 66, 12, []);
  room(2, 100, 60, 10, [], [1]);
  room(3, 60, 84, 12, [0]);
  c.addCell(CELL(4), cellStruct(30, 30, 8, [quad([[26, 26, 0.1], [29, 26, 0.1], [29, 29, 0.1], [26, 29, 0.1]])]), at(110, 110), [], []);
  for (let i = 0; i < 260; i++) addRandom(c, rand, randomKey(rand, i));
  return c;
}

// ── Flights and the comparison ───────────────────────────────────────────

const hintOf = (c: DungeonCollision) => (c as unknown as { lastShellCell: number });

type Answer = ReturnType<DungeonCollision['sweepSphere']>;
const same = (a: Answer, b: Answer): boolean => (a === null || b === null ? a === b
  : Object.is(a.t, b.t) && Object.is(a.normal.x, b.normal.x) && Object.is(a.normal.y, b.normal.y) && Object.is(a.normal.z, b.normal.z));

interface Tally { sweeps: number; contacts: number; hints: number; wrong: string[] }
const tally = (): Tally => ({ sweeps: 0, contacts: 0, hints: 0, wrong: [] });

/** One move both ways on the same collider, from the same hint. */
function compare(c: DungeonCollision, course: MissileCourse, from: Vec, to: Vec, radius: number, t: Tally, label = ''): Answer {
  const before = hintOf(c).lastShellCell;
  const want = c.sweepSphere(from, to, radius);
  const wantHint = hintOf(c).lastShellCell;
  hintOf(c).lastShellCell = before;
  const got = course.sweep(c, from, to, radius);
  const gotHint = hintOf(c).lastShellCell;
  t.sweeps++;
  if (want) t.contacts++;
  if (wantHint !== before) t.hints++;
  if (!same(got, want) || gotHint !== wantHint) {
    t.wrong.push(`${label} #${t.sweeps} ${JSON.stringify(from)} -> ${JSON.stringify(to)}: ${JSON.stringify(got)} hint ${gotHint}, want ${JSON.stringify(want)} hint ${wantHint}`);
  }
  return want;
}

type Path = 'straight' | 'arc' | 'bounce' | 'turn' | 'teleport' | 'vertical' | 'long';
const PATHS: Path[] = ['straight', 'straight', 'arc', 'arc', 'bounce', 'turn', 'teleport', 'vertical', 'long'];

/** One flight of `path`; `between` may change the world between two moves. It flies on through what it hits. */
function fly(c: DungeonCollision, rand: Rand, path: Path, t: Tally, between?: (next: Vec, velocity: Vec) => void): void {
  const course = new MissileCourse();
  const radius = [0.15, 0.3, 0.6][Math.floor(rand() * 3)];
  // Some start inside the rooms.
  const indoor = rand() < 0.3;
  let p: Vec = { x: OX + (indoor ? 45 + rand() * 60 : rand() * SIZE), y: 0.3 + rand() * 2.5, z: OY + (indoor ? 50 + rand() * 45 : rand() * SIZE) };
  const heading = rand() * 6.283, speed = path === 'long' ? 48 : 8 + rand() * 30;
  let v: Vec = { x: Math.cos(heading) * speed, y: (rand() - 0.5) * 2, z: Math.sin(heading) * speed };
  if (path === 'vertical') v = { x: 0, y: rand() < 0.5 ? -12 : 12, z: 0 };
  if (path === 'arc') v.y = 2 + rand() * 6;
  const dt = rand() < 0.1 ? 0.2 : 1 / (27 + rand() * 60);
  const moves = path === 'long' ? Math.ceil((COURSE_RANGE * 1.4) / (speed * dt)) : 20 + Math.floor(rand() * 60);
  const change = 3 + Math.floor(rand() * 15);
  for (let i = 0; i < moves; i++) {
    if (i === change) {
      if (path === 'bounce') v = { x: -v.x, y: v.y, z: v.z * 0.3 };
      if (path === 'turn') { const a = rand() * 6.283; v = { x: Math.cos(a) * speed, y: 0, z: Math.sin(a) * speed }; }
      if (path === 'teleport') p = { x: p.x + (rand() - 0.5) * 40, y: p.y, z: p.z + (rand() - 0.5) * 40 };
    }
    const g = path === 'arc' ? -9.8 : 0;
    const q: Vec = { x: p.x + v.x * dt, y: p.y + v.y * dt + 0.5 * g * dt * dt, z: p.z + v.z * dt };
    v.y += g * dt;
    between?.(q, v);
    compare(c, course, p, q, radius, t, path);
    p = q;
  }
}

// ── Tests ────────────────────────────────────────────────────────────────

describe('missile course', () => {
  it('answers every move as sweepSphere does, with the world changing under the flights', () => {
    const t = tally();
    const before = { ...missileCourseStats };
    for (let seed = 1; seed <= 6; seed++) {
      const c = world(seed), rand = rng(seed * 977);
      let next = 1000;
      const added: string[] = [];
      for (let flight = 0; flight < 60; flight++) {
        // The player's own cell, which the scope test prefers when set.
        c.setBodyCell(flight % 7 === 3 ? CELL(1) : 0);
        fly(c, rand, PATHS[flight % PATHS.length], t, (to, velocity) => {
          const r = rand();
          // Right ahead of the missile, so a stale listing would miss it.
          const ax = to.x - OX + velocity.x * 0.05, az = to.z - OY + velocity.z * 0.05;
          if (r < 0.03) { const key = `sc:2:${next++}:c0`; addRandom(c, rand, key, ax, az); added.push(key); }
          else if (r < 0.05 && added.length) c.removeKey(added.splice(Math.floor(rand() * added.length), 1)[0]);
          else if (r < 0.07 && added.length) addRandom(c, rand, added[Math.floor(rand() * added.length)], ax, az);
          else if (r < 0.25) { addRandom(c, rand, 'creature:1:c0', ax, az); c.removeKey('creature:1:c0'); }
        });
      }
    }
    expect(t.wrong.slice(0, 5)).toEqual([]);
    // Not an empty world: the comparison met things, moved the cell hint, and the courses did the answering.
    expect(t.contacts).toBeGreaterThan(1500);
    expect(t.hints).toBeGreaterThan(30);
    expect(missileCourseStats.answered - before.answered).toBeGreaterThan(t.sweeps * 0.7);
  });

  it('a straight flight lists once; a mover coming and going does not list again; real scenery does', () => {
    const c = world(11), course = new MissileCourse(), t = tally();
    const move = (i: number) => compare(c, course, { x: OX + 2 + i * 0.5, y: 1, z: OY + 20 }, { x: OX + 2 + (i + 1) * 0.5, y: 1, z: OY + 20 }, 0.3, t);
    const built = () => missileCourseStats.built;
    let at = built();
    for (let i = 0; i < 40; i++) move(i);
    expect(built() - at).toBe(1);
    at = built();
    c.addCylinderObstacle('creature:9:c0', OX + 23, OY + 20, 0.5);
    c.addSphereObstacle('creature:9:s0', OX + 23, 1, OY + 20, 0.5);
    c.removeKey('creature:9:c0');
    c.removeKey('creature:9:s0');
    move(40);
    expect(built() - at).toBe(0);
    // A tree in the way, then moved aside under the same key, then gone.
    c.addCylinderObstacle('sc:9:tree', OX + 23, OY + 20, 0.5);
    expect(move(41)).not.toBeNull();
    for (let i = 42; i < 48; i++) move(i);
    expect(built() - at).toBe(1);
    c.addCylinderObstacle('sc:9:tree', OX + 27, OY + 20, 0.5);
    for (let i = 48; i < 56; i++) move(i);
    expect(built() - at).toBe(2);
    c.removeKey('sc:9:tree');
    move(56);
    expect(built() - at).toBe(3);
    expect(t.wrong).toEqual([]);
  });

  it('a listing made while a mover is registered is dropped on the next move', () => {
    const c = new DungeonCollision(), course = new MissileCourse(), t = tally();
    c.addCylinderObstacle('creature:9:c0', OX + 5, OY + 20, 0.5);
    const at = missileCourseStats.built;
    expect(compare(c, course, { x: OX + 4, y: 1, z: OY + 20 }, { x: OX + 5, y: 1, z: OY + 20 }, 0.3, t)).not.toBeNull();
    c.removeKey('creature:9:c0');
    expect(compare(c, course, { x: OX + 5, y: 1, z: OY + 20 }, { x: OX + 6, y: 1, z: OY + 20 }, 0.3, t)).toBeNull();
    expect(missileCourseStats.built - at).toBe(2);
    expect(t.wrong).toEqual([]);
  });

  it('a move off the line or past the listed length lists again; another collider does too', () => {
    const c = new DungeonCollision(), other = new DungeonCollision(), course = new MissileCourse(), t = tally();
    c.addCylinderObstacle('sc:1:side', OX + 30, OY + 60, 1);
    c.addCylinderObstacle('sc:1:far', OX + COURSE_RANGE + 40, OY + 20, 1);
    other.addCylinderObstacle('sc:1:there', OX + 12, OY + 20, 1);
    const line = (x: number, z: number, x1: number, z1: number, on = c) => compare(on, course, { x: OX + x, y: 1, z: OY + z }, { x: OX + x1, y: 1, z: OY + z1 }, 0.3, t);
    line(2, 20, 3, 20);
    for (let x = 3; x < 8; x++) line(x, 20, x + 1, 20);
    expect(line(30, 55, 30, 60)).not.toBeNull(); // turned
    for (let x = 2; x < 7; x++) line(x, 20, x + 1, 20);
    expect(line(COURSE_RANGE + 36, 20, COURSE_RANGE + 40, 20)).not.toBeNull(); // past the length
    expect(line(10, 20, 13, 20, other)).not.toBeNull();
    // A single move longer than the listed length has no course at all.
    const fallbacks = missileCourseStats.fallbacks;
    expect(line(2, 20, COURSE_RANGE + 50, 20)).not.toBeNull();
    expect(missileCourseStats.fallbacks - fallbacks).toBe(1);
    expect(t.wrong).toEqual([]);
  });

  it('lists what only a move inside the lateral tolerance reaches', () => {
    const c = new DungeonCollision(), course = new MissileCourse(), t = tally();
    // 2 cm past reach of the line itself: only a move that has drifted toward it meets it.
    c.addCylinderObstacle('sc:1:graze', OX + 10, OY + 20 + 1 + 0.3 + 0.02, 1);
    const move = (x: number, z: number, x1: number, z1: number) => compare(c, course, { x: OX + x, y: 1, z: OY + z }, { x: OX + x1, y: 1, z: OY + z1 }, 0.3, t);
    move(2, 20, 3, 20);
    move(3, 20, 4, 20.04);
    let hit: Answer = null;
    for (let x = 4; x < 12 && !hit; x++) hit = move(x, 20.04, x + 1, 20.04);
    expect(hit).not.toBeNull();
    expect(t.wrong).toEqual([]);
  });

  it('a remove and an add between two moves (same count) lists again', () => {
    const c = new DungeonCollision(), course = new MissileCourse(), t = tally();
    c.addCylinderObstacle('sc:1:old', OX + 30, OY + 60, 1);
    compare(c, course, { x: OX + 4, y: 1, z: OY + 20 }, { x: OX + 5, y: 1, z: OY + 20 }, 0.3, t);
    c.removeKey('sc:1:old');
    c.addCylinderObstacle('sc:1:new', OX + 6, OY + 20, 0.5);
    expect(compare(c, course, { x: OX + 5, y: 1, z: OY + 20 }, { x: OX + 6, y: 1, z: OY + 20 }, 0.3, t)).not.toBeNull();
    expect(t.wrong).toEqual([]);
  });

  it('a sweep goes through the course when there is one, and straight to the collider when not', () => {
    const c = new DungeonCollision(), course = new MissileCourse();
    c.addCylinderObstacle('sc:1:tree', OX + 5, OY + 20, 0.5);
    const from = { x: OX + 4, y: 1, z: OY + 20 }, to = { x: OX + 5, y: 1, z: OY + 20 };
    const want = c.sweepSphere(from, to, 0.3);
    expect(want).not.toBeNull();
    const before = { ...missileCourseStats };
    expect(sweepScenery(c, undefined, from, to, 0.3)).toEqual(want);
    expect(missileCourseStats).toEqual(before);
    expect(sweepScenery(c, course, from, to, 0.3)).toEqual(want);
    expect(missileCourseStats.answered - before.answered).toBe(1);
  });

  it('a curving path stops listing for a while instead of listing every move', () => {
    const c = world(5), course = new MissileCourse(), t = tally();
    const at = missileCourseStats.built;
    let p = { x: OX + 40, y: 1, z: OY + 40 }, a = 0;
    for (let i = 0; i < 300; i++) {
      a += 0.08;
      const q = { x: p.x + Math.cos(a) * 0.6, y: 1, z: p.z + Math.sin(a) * 0.6 };
      compare(c, course, p, q, 0.3, t);
      p = q;
    }
    expect(t.wrong).toEqual([]);
    expect(missileCourseStats.built - at).toBeGreaterThan(3);
    expect(missileCourseStats.built - at).toBeLessThan(40);
  });

  // A room far larger than what stands in it: sweepSphere meets the room's physics through the 24 m grid cell it is filed
  // under, and that scope test leaves the room as the cell hint, though the course does not list the physics.
  it('leaves the cell hint sweepSphere leaves, by a room whose physics the line never comes near', () => {
    const c = new DungeonCollision(), t = tally();
    // A wall of no cell at local (100, 85), registered before the room, so a hit on it ends a step before the room is tested.
    c.addGfxObjCollision('other:wall', gfx(boxFaces(0.5, 3, 0, 4)), { x: 100, y: 85, z: 0 }, yaw(0), OX, OY);
    const floor = quad([[-3, -3, 0.1], [-1, -3, 0.1], [-1, -1, 0.1], [-3, -1, 0.1]]);
    c.addCell(CELL(0), cellStruct(30, 30, 6, [floor], [-2, -2, 0.1]), { origin: { x: 110, y: 110, z: 0 }, orientation: yaw(0) } as never, [], []);
    const pass = (z: number) => {
      hintOf(c).lastShellCell = 0;
      const course = new MissileCourse();
      let hit: Answer = null;
      for (let x = 95; x < 104 && !hit; x += 0.5) hit = compare(c, course, { x: OX + x, y: 2, z: OY + z }, { x: OX + x + 0.5, y: 2, z: OY + z }, 0.3, t, `z ${z}`);
      expect(course.cellCount).toBeLessThan(2);
      return { hit, hint: hintOf(c).lastShellCell };
    };
    expect(pass(100)).toEqual({ hit: null, hint: CELL(0) }); // same grid cell as the floor: the room becomes the hint
    expect(pass(90).hint).toBe(0); // another grid cell: sweepSphere never asks
    expect(pass(85).hit).not.toBeNull();
    expect(pass(85).hint).toBe(0);
    expect(t.wrong).toEqual([]);
  });

  // Three overlapping rooms, one move of three steps. From no hint the scope tests leave room 0, then room 2, and the wall
  // (of no cell) ends the third step before any room is tested. A listed sweep that gives up there must put the hint back:
  // from room 2 the same move ends in room 1.
  it('puts the cell hint back when it hands a move to sweepSphere part way', () => {
    const c = new DungeonCollision(), t = tally();
    c.addGfxObjCollision('other:wall', gfx(boxFaces(0.05, 2, 0, 4)), { x: 101.75, y: 100, z: 0 }, yaw(0), OX, OY);
    const floor = () => [quad([[-0.1, -0.1, 0.1], [0.1, -0.1, 0.1], [0.1, 0.1, 0.1], [-0.1, 0.1, 0.1]])];
    const room = (i: number, x: number, half: number, neighbors: number[]) =>
      c.addCell(CELL(i), cellStruct(half, 3, 6, floor()), { origin: { x, y: 100, z: 0 }, orientation: yaw(0) } as never, [], neighbors.map(CELL));
    room(0, 97.75, 3, [2]); // x 94.75 .. 100.75: the first step
    room(1, 101, 0.75, [2]); // 100.25 .. 101.75: all three
    room(2, 101, 0.25, [1]); // 100.75 .. 101.25: the second
    const fallbacks = missileCourseStats.fallbacks;
    expect(compare(c, new MissileCourse(), { x: OX + 100, y: 2, z: OY + 100 }, { x: OX + 101.5, y: 2, z: OY + 100 }, 0.5, t)).not.toBeNull();
    expect(missileCourseStats.fallbacks - fallbacks).toBe(1);
    expect(hintOf(c).lastShellCell).toBe(CELL(2));
    expect(t.wrong).toEqual([]);
  });

  it('the manager hands a missile its own course only while the switch is on', () => {
    const som = new ServerObjectManager(undefined as never, undefined as never);
    const inner = som as unknown as { projectiles: Map<number, object>; missileSweepFor(guid: number): (a: Vec, b: Vec, r: number) => unknown };
    const body = { state: 0 };
    inner.projectiles.set(7, body);
    const seen: unknown[] = [];
    som.missileEnvironmentSweep = (_from, _to, _radius, course) => { seen.push(course); return null; };
    const sweep = () => inner.missileSweepFor(7)({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, 0.3);
    installMissileCourse(som, false);
    sweep();
    installMissileCourse(som, true);
    sweep();
    sweep();
    expect(seen[0]).toBeUndefined();
    expect(seen[1]).toBe(courseOf(body));
    expect(seen[2]).toBe(seen[1]);
    expect(courseOf({})).not.toBe(seen[1]);
  });
});

// ── A real town ──────────────────────────────────────────────────────────

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('missile course in Holtburg', () => {
  let town: DungeonCollision;
  beforeAll(async () => {
    const { buildA9b4World } = await import('./_harness/a9b4-world.js');
    town = (await buildA9b4World({ interiors: true }))().outdoorCollision as DungeonCollision;
  });

  it('answers as sweepSphere does for missiles in and out of its buildings', () => {
    const rooms = [...(town as unknown as { envCells: Map<number, { cellBox?: { minX: number; maxX: number; minY: number; maxY: number; minZ: number } }> }).envCells.values()]
      .flatMap((cell) => (cell.cellBox ? [cell.cellBox] : []));
    expect(rooms.length).toBeGreaterThan(20);
    const rand = rng(3), t = tally();
    const before = { ...missileCourseStats };
    let startedInside = 0;
    for (let flight = 0; flight < 500; flight++) {
      const room = rooms[Math.floor(rand() * rooms.length)];
      const inside = flight % 2 === 0;
      let p: Vec = inside
        ? { x: room.minX + rand() * (room.maxX - room.minX), y: room.minZ + 0.5 + rand() * 1.5, z: room.minY + rand() * (room.maxY - room.minY) }
        : { x: 0xa9 * 192 + 30 + rand() * 130, y: 94.5 + rand() * 3, z: 0xb4 * 192 + 10 + rand() * 110 };
      if (town.findCellContaining(p.x, p.z, p.y) !== 0) startedInside++;
      const heading = rand() * 6.283, speed = 12 + rand() * 25;
      const v = { x: Math.cos(heading) * speed, y: flight % 5 === 0 ? 4 : 0, z: Math.sin(heading) * speed };
      const course = new MissileCourse();
      for (let i = 0; i < 40; i++) {
        const q = { x: p.x + v.x / 60, y: p.y + v.y / 60, z: p.z + v.z / 60 };
        if (v.y !== 0) v.y -= 9.8 / 60;
        const hit = compare(town, course, p, q, 0.25, t);
        p = q;
        if (hit) break;
      }
    }
    expect(t.wrong.slice(0, 5)).toEqual([]);
    expect(startedInside).toBeGreaterThan(100);
    expect(t.contacts).toBeGreaterThan(150);
    expect(missileCourseStats.answered - before.answered).toBeGreaterThan(t.sweeps * 0.9);
    // Nearly all of a real town has a bounding disc, so the list is a small part of it.
    const probe = new MissileCourse();
    probe.sweep(town, { x: 0xa9 * 192 + 85, y: 95, z: 0xb4 * 192 + 20 }, { x: 0xa9 * 192 + 85, y: 95, z: 0xb4 * 192 + 21 }, 0.25);
    expect(probe.cellCount + probe.cylinderCount + probe.sphereCount).toBeLessThan((town.cellCount + town.cylinderCount + town.sphereCount) / 4);
    console.log(`Holtburg: ${t.sweeps} moves, ${t.contacts} contacts, ${startedInside} flights started in a cell, fallbacks ${missileCourseStats.fallbacks - before.fallbacks}; listed ${probe.cellCount}+${probe.cylinderCount}+${probe.sphereCount} of ${town.cellCount}+${town.cylinderCount}+${town.sphereCount}`);
  });
});
