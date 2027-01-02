/**
 * Nav-to: how far along the bends of the current leg the player is. The server sends the bends of a walk that cannot be made in a
 * straight line (navWire.ts NavStep.vias); the marker, the radar and the map point at the next one still ahead. Drawing only: the
 * trip watch (navWatch.ts) and the follower (navFollow.ts) never read this. Pure: no DOM, no clock.
 *
 * The walk is the polyline start -> bend 1 .. bend n -> the step's place. `start` is where the previous step landed, else the
 * place the player was first seen on this leg. The next bend is passed when
 *  - the player is within BEND_NEAR_M of it, or
 *  - the player's distance to the polyline after the bend is under half their distance to the polyline before it.
 * BEND_NEAR_M is small because the server's line runs close round cliffs and water (ACE NavLine.HandoverMetres is this number):
 * handing over earlier would aim the player at the cliff, and the place is sampled four times a second. The second rule lets a player who takes
 * their own line, cutting a corner well wide of the bend, move on. It asks for a clear margin (half) because the count never goes
 * back: where the walk doubles back, being only a little nearer its far side must not skip it. It compares against everything
 * before the bend, so walking back along an earlier part of the walk skips nothing. Outside a corner the parts before and after
 * are both nearest at the bend itself; BEND_TIE_M keeps rounding there from ever counting.
 * The count only grows while the leg is held, so the marker never flips back and forth at a boundary. It starts again when the
 * step changes (`current`) or a new route arrives (a new `steps` array).
 */
import { LANDBLOCK_M } from './navFollow.js';
import type { NavState } from './navStore.js';
import { NavStepFlag, NavStepKind, type NavStep } from './navWire.js';

/** This near a bend the player has passed it. */
export const BEND_NEAR_M = 15;
/** The part after a bend counts as clearly nearer when this many times its distance is still less than the part before's. */
export const BEND_CLEARER = 2;
/** Rounding guard on that comparison. */
export const BEND_TIE_M = 1;
/** A bend's ground height replaces the held one when it differs by more than this. */
const HEIGHT_STEP_M = 0.5;

const globalX = (cell: number, x: number): number => ((cell >>> 24) & 0xff) * LANDBLOCK_M + x;
const globalY = (cell: number, y: number): number => ((cell >>> 16) & 0xff) * LANDBLOCK_M + y;

/** Distance from (x, y) to the segment from point `i` to point `i + 1` of `points` (x, y pairs). */
function segmentDistance(points: ArrayLike<number>, i: number, x: number, y: number): number {
  const ax = points[i * 2]!, ay = points[i * 2 + 1]!;
  const dx = points[i * 2 + 2]! - ax, dy = points[i * 2 + 3]! - ay;
  const length2 = dx * dx + dy * dy;
  const t = length2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / length2)) : 0;
  const ex = x - ax - dx * t, ey = y - ay - dy * t;
  return Math.sqrt(ex * ex + ey * ey);
}

/**
 * How many bends are passed with the player at (x, y), given `passed` already are. `points` is x, y pairs: the start, the bends,
 * the place. Never less than `passed`. Allocates nothing.
 */
export function bendsPassed(points: ArrayLike<number>, passed: number, x: number, y: number): number {
  const segments = points.length / 2 - 1;
  const bends = segments - 1;
  let n = passed;
  while (n < bends) {
    const bend = n + 1;
    const near = Math.hypot(x - points[bend * 2]!, y - points[bend * 2 + 1]!) <= BEND_NEAR_M;
    if (!near) {
      let before = Infinity, after = Infinity;
      for (let i = 0; i < segments; i++) {
        const d = segmentDistance(points, i, x, y);
        if (i < bend) before = Math.min(before, d);
        else after = Math.min(after, d);
      }
      if (!(after * BEND_CLEARER < before - BEND_TIE_M)) break;
    }
    n = bend;
  }
  return n;
}

/** Metres along the walk from bend `passed` (the marker's, 0-based in `vias`) to the step's place; 0 with no such bend. */
export function metresBeyond(step: NavStep, passed: number): number {
  const vias = step.vias;
  if (!vias || passed >= vias.length) return 0;
  let sum = 0;
  for (let i = passed; i < vias.length; i++) {
    const a = vias[i]!, b = vias[i + 1] ?? step;
    sum += Math.hypot(globalX(b.cell, b.x) - globalX(a.cell, a.x), globalY(b.cell, b.y) - globalY(a.cell, a.y));
  }
  return sum;
}

interface Progress {
  current: number;
  passed: number;
  /** x, y pairs: the start, the bends, the place. */
  readonly points: Float64Array;
  /** The height of a bend whose terrain has not been seen. */
  readonly fallbackZ: number;
  /** The next bend's height. */
  z: number;
  /** Unique to this place of the marker, for nextWaypoint's cache. */
  revision: number;
}

/** Keyed on the route's own step list, so a new route starts over and an old one is forgotten with it. */
const held = new WeakMap<readonly NavStep[], Progress>();
let revisions = 0;

function progressOf(state: NavState): Progress | null {
  if (state.kind !== 'route') return null;
  const p = held.get(state.steps);
  return p !== undefined && p.current === state.current ? p : null;
}

/** Bends of the current leg already passed. */
export const passedBends = (state: NavState): number => progressOf(state)?.passed ?? 0;
/** The height of the next bend, or null before the player was ever seen on this leg. */
export const bendHeight = (state: NavState): number | null => progressOf(state)?.z ?? null;
/** Moves whenever the next bend or its height does; 0 before the player was ever seen on this leg. */
export const bendRevision = (state: NavState): number => progressOf(state)?.revision ?? 0;

/** Where the step before `current` landed, when that is an outdoor place. */
function startOfLeg(steps: readonly NavStep[], current: number): { x: number; y: number } | null {
  const prev = steps[current - 1];
  if (!prev || prev.kind === NavStepKind.Walk || prev.toCell === 0 || (prev.flags & NavStepFlag.ToIndoor) !== 0) return null;
  return { x: globalX(prev.toCell, prev.toX), y: globalY(prev.toCell, prev.toY) };
}

function begin(steps: readonly NavStep[], current: number, step: NavStep, x: number, y: number, z: number): Progress {
  const vias = step.vias!;
  const points = new Float64Array((vias.length + 2) * 2);
  const start = startOfLeg(steps, current);
  points[0] = start ? start.x : x;
  points[1] = start ? start.y : y;
  for (let i = 0; i <= vias.length; i++) {
    const p = vias[i] ?? step;
    points[i * 2 + 2] = globalX(p.cell, p.x);
    points[i * 2 + 3] = globalY(p.cell, p.y);
  }
  // A bend has no height. Until its terrain is loaded it takes the higher of the step's place and the player, so that the beam
  // does not start far under the ground it belongs on.
  const fallbackZ = Math.max(step.z, z);
  const p: Progress = { current, passed: 0, points, fallbackZ, z: fallbackZ, revision: ++revisions };
  held.set(steps, p);
  return p;
}

/**
 * The player is at world (x east, y north, z up), outdoors: moves the current leg's next bend on, and gives it the ground's height
 * once `groundAt` knows it. True when either changed (or the leg was first seen). Allocates nothing while nothing changes.
 */
export function trackBends(
  state: NavState, x: number, y: number, z: number, groundAt?: (x: number, y: number) => number | null,
): boolean {
  if (state.kind !== 'route') return false;
  const step = state.steps[state.current];
  if (!step?.vias || step.vias.length === 0 || (step.flags & NavStepFlag.NoWaypoint) !== 0) return false;
  let p = progressOf(state);
  let changed = p === null;
  p ??= begin(state.steps, state.current, step, x, y, z);
  const passed = bendsPassed(p.points, p.passed, x, y);
  if (passed !== p.passed) {
    p.passed = passed;
    p.z = p.fallbackZ;
    changed = true;
  }
  if (p.passed < step.vias.length) {
    const ground = groundAt?.(p.points[p.passed * 2 + 2]!, p.points[p.passed * 2 + 3]!) ?? null;
    if (ground !== null && Math.abs(ground - p.z) > HEIGHT_STEP_M) {
      p.z = ground;
      changed = true;
    }
  }
  if (changed) p.revision = ++revisions;
  return changed;
}
