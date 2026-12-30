// ============================================================================
//  rynth_shapes.ts - Rynth's shapes in the world (capability `draw3d`) for a game in a browser.
//
//  MIT, like the rest of clients/. One file, no dependencies. It draws nothing itself: a
//  shape has to be hidden by the hills and walls in front of it, and only the game's own
//  renderer knows those. This turns a DRAW3D into triangles the renderer can take, and the
//  game's camera into the CAMERA Rynth needs to put labels in the right place.
//
//    offer "draw3d" in HELLO's capabilities
//    DRAW3D arrives      ->  const set = shapeSet(body);      // null: malformed, keep the last one
//                            draw set.groups in place of the last set, until the next one
//    the camera moved    ->  send FrameType.Camera with cameraBody(...)
//    the link closes     ->  draw nothing
//
//  Points are metres from the south-west corner of set.landblock (0xXXYY0000): x east, y up,
//  z north. Outdoors, corner = (XX * 192, 0, YY * 192) in a world measured in metres.
//
//  How to draw: both faces, alpha blended, depth test on, depth write off, and a small depth
//  offset towards the camera, because the shapes lie on the ground.
// ============================================================================
//
// DreamWeave: third-party, clients/web/rynth_shapes.ts of https://github.com/tombohar/RynthLink at a194997, Copyright (c)
// 2026 Tom Bohar, MIT License (NOTICE.md). Kept close to its source so a newer one can be taken over; our changes are
// marked `DreamWeave:`. route/rynthRoute.ts draws what this makes.
import { linearOfHex } from '../../markerGeometry.js';

/** The frame types this file is about, SPEC.md. */
export const ShapeFrameType = { Camera: 0x0d, Draw3D: 0xc0 } as const;

const LINE = 1;
const RING = 2;
const TRIANGLE = 3;
/** SPEC.md's limits; a peer that sends more is cut off here. */
const MAX_LINES = 512;
const MAX_RINGS = 256;
const MAX_TRIANGLES = 8192;
/** As Rynth draws them in the desktop client. */
const RING_SEGMENTS = 48;
const LINE_WALL_HEIGHT = 0.15;
const MIN_RING_WALL = 0.1;
/** A wall fades to this opacity at its top, in as many flat steps as there are bands. */
const WALL_TOP_ALPHA = 16 / 255;
const WALL_BANDS = 3;
/** Opacities are rounded to this many steps, so a set needs few draws. */
const ALPHA_STEPS = 32;

/** Triangles that share an opacity. */
export interface ShapeGroup {
  /** 0-1. */
  alpha: number;
  /** x, y, z each. */
  positions: Float32Array;
  /** DreamWeave: r, g, b each, 0-1, LINEAR as the marker record takes them (Rynth gives sRGB). */
  colors: Float32Array;
  indices: Uint32Array;
}

/**
 * DreamWeave: limits on what another program sends, beside the protocol's counts. A shape past one is left out and the
 * rest is drawn; a body past MAX_BODY_BYTES is not read.
 */
export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_FROM_CORNER_M = 4000;
export const MAX_RADIUS_M = 200;
export const MAX_HALF_WIDTH_M = 10;
export const MAX_HEIGHT_M = 50;
/** DreamWeave: room for a whole DRAW3D as readShapes keeps it: per shape its kind, its colour and its numbers. */
export const SHAPE_INTS = MAX_LINES * 9 + MAX_RINGS * 8 + MAX_TRIANGLES * 11;
/** DreamWeave: how many numbers each kind has, by kind. */
const FLOATS = [0, 7, 6, 9] as const;

type Point = readonly [number, number, number];

class Triangles {
  private readonly groups = new Map<number, { positions: number[]; colors: number[]; indices: number[] }>();

  add(argb: number, alpha: number, points: readonly Point[]): void {
    const step = Math.round(Math.min(1, Math.max(0, alpha)) * ALPHA_STEPS);
    if (step === 0) return;
    let g = this.groups.get(step);
    if (!g) this.groups.set(step, g = { positions: [], colors: [], indices: [] });
    const base = g.positions.length / 3;
    const [r, green, b] = linearOfHex(argb & 0xffffff);   // DreamWeave: the record's colours are linear
    for (const p of points) {
      g.positions.push(p[0], p[1], p[2]);
      g.colors.push(r, green, b);
    }
    for (let i = 2; i < points.length; i++) g.indices.push(base, base + i - 1, base + i);
  }

  /** A standing wall over the ground line a-b, fading upwards. */
  wall(argb: number, a: Point, b: Point, height: number): void {
    const alpha = (argb >>> 24) / 255;
    for (let i = 0; i < WALL_BANDS; i++) {
      const low = height * i / WALL_BANDS, high = height * (i + 1) / WALL_BANDS;
      const middle = (i + 0.5) / WALL_BANDS;
      this.add(argb, alpha + (Math.min(alpha, WALL_TOP_ALPHA) - alpha) * middle, [
        [a[0], a[1] + low, a[2]], [b[0], b[1] + low, b[2]], [b[0], b[1] + high, b[2]], [a[0], a[1] + high, a[2]],
      ]);
    }
  }

  take(): ShapeGroup[] {
    return [...this.groups].sort((a, b) => a[0] - b[0]).map(([step, g]) => ({
      alpha: step / ALPHA_STEPS,
      positions: Float32Array.from(g.positions),
      colors: Float32Array.from(g.colors),
      indices: Uint32Array.from(g.indices),
    }));
  }
}

/** Flat on the ground, `half` to each side, with a low wall along the middle that shows from the side. */
function line(out: Triangles, argb: number, a: Point, b: Point, half: number): void {
  const dx = b[0] - a[0], dz = b[2] - a[2];
  const length = Math.hypot(dx, dz);
  if (length < 0.001) return;
  const px = -dz / length * half, pz = dx / length * half;
  out.add(argb, (argb >>> 24) / 255, [
    [a[0] - px, a[1], a[2] - pz], [a[0] + px, a[1], a[2] + pz], [b[0] + px, b[1], b[2] + pz], [b[0] - px, b[1], b[2] - pz],
  ]);
  out.wall(argb, a, b, LINE_WALL_HEIGHT);
}

/** A flat band on the ground, `half` to each side of the radius, and a wall of `height` on it. */
function ring(out: Triangles, argb: number, c: Point, radius: number, half: number, height: number): void {
  const inner = Math.max(0.01, radius - half), outer = radius + half;
  for (let i = 0; i < RING_SEGMENTS; i++) {
    const at = (r: number, n: number): Point => {
      const angle = (n % RING_SEGMENTS) * 2 * Math.PI / RING_SEGMENTS;
      return [c[0] + r * Math.cos(angle), c[1], c[2] + r * Math.sin(angle)];
    };
    out.add(argb, (argb >>> 24) / 255, [at(inner, i), at(outer, i), at(outer, i + 1), at(inner, i + 1)]);
    out.wall(argb, at(radius, i), at(radius, i + 1), Math.max(height, MIN_RING_WALL));
  }
}

/** DreamWeave: one shape's numbers while it is read. */
const read = new Float64Array(9);

/** DreamWeave: whether x, y, z at `i` of `read` is within reach of the landblock's corner. */
const near = (i: number): boolean => Math.hypot(read[i], read[i + 1], read[i + 2]) <= MAX_FROM_CORNER_M;
/** DreamWeave: false for a negative size too, and for one that is not a number. */
const within = (value: number, most: number): boolean => value >= 0 && value <= most;

function drawable(kind: number, floats: number): boolean {
  for (let i = 0; i < floats; i++) if (!Number.isFinite(read[i])) return false;
  if (kind === LINE) return near(0) && near(3) && within(read[6], MAX_HALF_WIDTH_M);
  if (kind === RING) return near(0) && within(read[3], MAX_RADIUS_M) && within(read[4], MAX_HALF_WIDTH_M) && within(read[5], MAX_HEIGHT_M);
  return near(0) && near(3) && near(6);
}

/** DreamWeave: 0xXXYY0000 of a DRAW3D body at least 8 bytes long. */
export function landblockOf(body: Uint8Array): number {
  return (new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true) & 0xffff0000) >>> 0;
}

/**
 * DreamWeave: upstream's shapeSet in two halves, so that a set that has not changed costs no geometry. This half reads a
 * DRAW3D body into `into` (SHAPE_INTS long): per shape its kind, its colour and its numbers in whole centimetres. It
 * returns how many ints it wrote, or -1 when the body is malformed or too big. A shape of a kind this file doesn't know
 * ends the set there (its size isn't known); one that cannot be drawn is left out.
 */
export function readShapes(body: Uint8Array, into: Int32Array): number {
  if (body.length < 8 || body.length > MAX_BODY_BYTES) return -1;
  const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const count = v.getUint32(4, true);
  const left = [0, MAX_LINES, MAX_RINGS, MAX_TRIANGLES];
  let at = 8, used = 0;
  for (let i = 0; i < count; i++) {
    if (at + 5 > body.length) return -1;
    const kind = v.getUint8(at);
    const argb = v.getUint32(at + 1, true);
    at += 5;
    const floats = kind === LINE || kind === RING || kind === TRIANGLE ? FLOATS[kind] : 0;
    if (floats === 0) break;
    if (at + floats * 4 > body.length) return -1;
    for (let n = 0; n < floats; n++, at += 4) read[n] = v.getFloat32(at, true);
    if (left[kind]-- <= 0 || !drawable(kind, floats)) continue;
    into[used++] = kind;
    into[used++] = argb | 0;
    for (let n = 0; n < floats; n++) into[used++] = Math.round(read[n] * 100);
  }
  return used;
}

/**
 * DreamWeave: whether two readings are one picture. A number may differ by one centimetre step: Rynth works each point
 * out from the player's position, so a point near the middle of two centimetres would else change sides for ever.
 */
export function sameShapes(a: Int32Array, aUsed: number, b: Int32Array, bUsed: number): boolean {
  if (aUsed !== bUsed) return false;
  for (let i = 0; i < aUsed;) {
    const kind = a[i];
    if (kind !== b[i] || a[i + 1] !== b[i + 1]) return false;
    for (let n = i + 2, end = n + FLOATS[kind]; n < end; n++) if (Math.abs(a[n] - b[n]) > 1) return false;
    i += 2 + FLOATS[kind];
  }
  return true;
}

/** DreamWeave: upstream's shapeSet, the other half: what readShapes wrote, as triangles. */
export function buildShapes(shapes: Int32Array, used: number): ShapeGroup[] {
  const out = new Triangles();
  /** DreamWeave: Rynth sends a flat ring's triangles in both windings. Both faces are drawn here, so one is enough. */
  const drawn = new Set<string>();
  for (let i = 0; i < used;) {
    const kind = shapes[i], argb = shapes[i + 1] >>> 0;
    const f = (n: number): number => shapes[i + 2 + n] / 100;
    const point = (n: number): Point => [f(n), f(n + 1), f(n + 2)];
    if (kind === LINE) line(out, argb, point(0), point(3), f(6));
    else if (kind === RING) ring(out, argb, point(0), f(3), f(4), f(5));
    else {
      const corner = (n: number): string => `${shapes[i + 2 + n]},${shapes[i + 3 + n]},${shapes[i + 4 + n]}`;
      const key = `${argb} ${[corner(0), corner(3), corner(6)].sort().join(' ')}`;
      if (!drawn.has(key)) {
        drawn.add(key);
        out.add(argb, (argb >>> 24) / 255, [point(0), point(3), point(6)]);
      }
    }
    i += 2 + FLOATS[kind];
  }
  return out.take();
}

/**
 * A CAMERA body. `viewProjection` is WebGL's: projection * view for column vectors, 16 numbers column by column, clip
 * depth -w..w, taking the game's own world coordinates (x east, y up, z north, metres). `corner` is where the
 * south-west corner of `landblock` is in those. `width` and `height` are the view in the pixels UI_VIEW counts in.
 */
export function cameraBody(
  landblock: number, viewProjection: ArrayLike<number>, corner: { x: number; z: number }, width: number, height: number,
): Uint8Array {
  // Column vectors stored by column read the same as row vectors stored by row, which is what CAMERA wants.
  const m = Array.from(viewProjection);
  for (let c = 0; c < 4; c++) m[12 + c] += corner.x * m[c] + corner.z * m[8 + c];
  for (let r = 0; r < 4; r++) m[r * 4 + 2] = (m[r * 4 + 2] + m[r * 4 + 3]) / 2; // depth 0..w
  const body = new Uint8Array(76);
  const v = new DataView(body.buffer);
  v.setUint32(0, landblock, true);
  for (let i = 0; i < 16; i++) v.setFloat32(4 + 4 * i, m[i], true);
  v.setFloat32(68, width, true);
  v.setFloat32(72, height, true);
  return body;
}
