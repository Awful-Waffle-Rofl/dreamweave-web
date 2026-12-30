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

// DreamWeave: a set is built again at every waypoint RynthAi walks to, and upstream's arrays of numbers took a frame or
// two for a long route. So the triangles go into typed arrays that grow and are kept, the corners of the shape being added
// into one of them, and each colour is converted and each ring angle worked out once. What is built is the same.

/** DreamWeave: one opacity's triangles; `vertices` and `used` are how much of the arrays is filled. */
interface Bucket { positions: Float32Array; colors: Float32Array; indices: Uint32Array; vertices: number; used: number }
/** DreamWeave: by opacity step, made on first use and kept for the next set. */
const buckets: Array<Bucket | undefined> = [];
/** DreamWeave: the corners of the shape about to be added, x, y, z each. */
const corners = new Float64Array(12);
/** DreamWeave: the marker record takes linear colours. Bounded, for a peer that sends ever new ones. */
const linear = new Map<number, readonly [number, number, number]>();
const MAX_COLOURS = 1024;

function colourOf(argb: number): readonly [number, number, number] {
  const rgb = argb & 0xffffff;
  let c = linear.get(rgb);
  if (!c) {
    if (linear.size >= MAX_COLOURS) linear.clear();
    linear.set(rgb, c = linearOfHex(rgb));
  }
  return c;
}

// DreamWeave: no function is made inside the loops below. A runner that keeps function names (tsx, which the tools run
// under) names each one as it is made, and that cost several times the geometry.
function wider<T extends Float32Array | Uint32Array>(from: T, to: T): T { to.set(from); return to; }

/** DreamWeave: room for `n` more vertices and their triangles. */
function grow(g: Bucket, n: number): void {
  if ((g.vertices + n) * 3 > g.positions.length) {
    // Both rooms first: with only one of them made, the group would stay out of step for good.
    const positions = new Float32Array(g.positions.length * 2), colors = new Float32Array(g.colors.length * 2);
    g.positions = wider(g.positions, positions);
    g.colors = wider(g.colors, colors);
  }
  if (g.used + n * 3 > g.indices.length) g.indices = wider(g.indices, new Uint32Array(g.indices.length * 2));
}

class Triangles {
  constructor() {
    for (const g of buckets) if (g) g.vertices = g.used = 0;
  }

  /** DreamWeave: the first `n` of `corners`, as a fan. */
  add(argb: number, alpha: number, n: number): void {
    const step = Math.round(Math.min(1, Math.max(0, alpha)) * ALPHA_STEPS);
    if (step === 0) return;
    let g = buckets[step];
    if (!g) buckets[step] = g = { positions: new Float32Array(768), colors: new Float32Array(768), indices: new Uint32Array(512), vertices: 0, used: 0 };
    grow(g, n);
    const base = g.vertices;
    const c = colourOf(argb);
    for (let i = 0; i < n * 3; i += 3) {
      const at = base * 3 + i;
      g.positions[at] = corners[i];
      g.positions[at + 1] = corners[i + 1];
      g.positions[at + 2] = corners[i + 2];
      g.colors[at] = c[0];
      g.colors[at + 1] = c[1];
      g.colors[at + 2] = c[2];
    }
    for (let i = 2; i < n; i++) {
      g.indices[g.used++] = base;
      g.indices[g.used++] = base + i - 1;
      g.indices[g.used++] = base + i;
    }
    g.vertices += n;
  }

  /** A standing wall over the ground line a-b, fading upwards. DreamWeave: the ends are numbers, the corners go to `quad`. */
  wall(argb: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, height: number): void {
    const alpha = (argb >>> 24) / 255;
    for (let i = 0; i < WALL_BANDS; i++) {
      const low = height * i / WALL_BANDS, high = height * (i + 1) / WALL_BANDS;
      const middle = (i + 0.5) / WALL_BANDS;
      quad(ax, ay + low, az, bx, by + low, bz, bx, by + high, bz, ax, ay + high, az);
      this.add(argb, alpha + (Math.min(alpha, WALL_TOP_ALPHA) - alpha) * middle, 4);
    }
  }

  /** DreamWeave: copies of exactly what was filled. The record keeps them, and the buckets are written over next time. */
  take(): ShapeGroup[] {
    const out: ShapeGroup[] = [];
    for (let step = 1; step <= ALPHA_STEPS; step++) {
      const g = buckets[step];
      if (!g || g.vertices === 0) continue;
      out.push({
        alpha: step / ALPHA_STEPS,
        positions: g.positions.slice(0, g.vertices * 3),
        colors: g.colors.slice(0, g.vertices * 3),
        indices: g.indices.slice(0, g.used),
      });
    }
    return out;
  }
}

/** DreamWeave: four corners into `corners`. */
function quad(
  ax: number, ay: number, az: number, bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number, dx: number, dy: number, dz: number,
): void {
  corners[0] = ax; corners[1] = ay; corners[2] = az;
  corners[3] = bx; corners[4] = by; corners[5] = bz;
  corners[6] = cx; corners[7] = cy; corners[8] = cz;
  corners[9] = dx; corners[10] = dy; corners[11] = dz;
}

/** Flat on the ground, `half` to each side, with a low wall along the middle that shows from the side. DreamWeave: by `quad`. */
function line(out: Triangles, argb: number, a: Point, b: Point, half: number): void {
  const dx = b[0] - a[0], dz = b[2] - a[2];
  const length = Math.hypot(dx, dz);
  if (length < 0.001) return;
  const px = -dz / length * half, pz = dx / length * half;
  quad(a[0] - px, a[1], a[2] - pz, a[0] + px, a[1], a[2] + pz, b[0] + px, b[1], b[2] + pz, b[0] - px, b[1], b[2] - pz);
  out.add(argb, (argb >>> 24) / 255, 4);
  out.wall(argb, a[0], a[1], a[2], b[0], b[1], b[2], LINE_WALL_HEIGHT);
}

/** DreamWeave: the directions of a ring's corners. */
const COS = Float64Array.from({ length: RING_SEGMENTS }, (_, n) => Math.cos(n * 2 * Math.PI / RING_SEGMENTS));
const SIN = Float64Array.from({ length: RING_SEGMENTS }, (_, n) => Math.sin(n * 2 * Math.PI / RING_SEGMENTS));

/** A flat band on the ground, `half` to each side of the radius, and a wall of `height` on it. DreamWeave: by `quad`. */
function ring(out: Triangles, argb: number, c: Point, radius: number, half: number, height: number): void {
  const inner = Math.max(0.01, radius - half), outer = radius + half;
  const x = c[0], y = c[1], z = c[2];
  for (let i = 0; i < RING_SEGMENTS; i++) {
    const j = (i + 1) % RING_SEGMENTS;
    quad(
      x + inner * COS[i], y, z + inner * SIN[i], x + outer * COS[i], y, z + outer * SIN[i],
      x + outer * COS[j], y, z + outer * SIN[j], x + inner * COS[j], y, z + inner * SIN[j],
    );
    out.add(argb, (argb >>> 24) / 255, 4);
    out.wall(argb, x + radius * COS[i], y, z + radius * SIN[i], x + radius * COS[j], y, z + radius * SIN[j], Math.max(height, MIN_RING_WALL));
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
 * DreamWeave: how many ints at the front of two readings, ending with a whole shape, are one picture. Kind and colour must
 * be the same; a number may differ by one centimetre step: Rynth works each point out from the player's position, so a
 * point near the middle of two centimetres would else change sides for ever.
 */
export function samePrefix(a: Int32Array, aUsed: number, b: Int32Array, bUsed: number): number {
  let i = 0;
  while (i < aUsed && i < bUsed) {
    const kind = a[i];
    if (kind !== b[i] || a[i + 1] !== b[i + 1]) break;
    const end = i + 2 + FLOATS[kind];
    let n = i + 2;
    while (n < end && Math.abs(a[n] - b[n]) <= 1) n++;
    if (n < end) break;
    i = end;
  }
  return i;
}

/**
 * DreamWeave: the triangles drawn so far in this set, each as ten numbers (its colour, then its corners in order), and a
 * hash table over them. Made on first use.
 */
const SLOTS = 1 << 15;
/** DreamWeave: a peer could aim every triangle at one slot. Past this many it counts as new: at worst it is drawn twice. */
const MAX_TRIES = 64;
let slots: Int32Array | null = null;
let keys: Int32Array | null = null;

/** DreamWeave: whether the corner at `a` of `shapes` sorts after the one at `b`. */
function after(shapes: Int32Array, a: number, b: number): boolean {
  return (shapes[a] - shapes[b] || shapes[a + 1] - shapes[b + 1] || shapes[a + 2] - shapes[b + 2]) > 0;
}

/** DreamWeave: whether the triangle at `i` of `shapes` has been drawn, in either winding; if not it is noted as number `n`. */
function repeated(shapes: Int32Array, i: number, n: number, table: Int32Array, kept: Int32Array): boolean {
  let a = i + 2, b = i + 5, c = i + 8, swap = 0;
  if (after(shapes, a, b)) { swap = a; a = b; b = swap; }
  if (after(shapes, b, c)) { swap = b; b = c; c = swap; }
  if (after(shapes, a, b)) { swap = a; a = b; b = swap; }
  const k = n * 10;
  kept[k] = shapes[i + 1];
  for (let m = 0; m < 3; m++) {
    kept[k + 1 + m] = shapes[a + m];
    kept[k + 4 + m] = shapes[b + m];
    kept[k + 7 + m] = shapes[c + m];
  }
  let hash = 0;
  for (let m = 0; m < 10; m++) hash = Math.imul(hash ^ kept[k + m], 0x9e3779b1);
  for (let slot = hash >>> 17, tries = 0; tries < MAX_TRIES; slot = (slot + 1) & (SLOTS - 1), tries++) {
    const other = table[slot];
    if (other === 0) { table[slot] = n + 1; return false; }
    let m = 0;
    while (m < 10 && kept[(other - 1) * 10 + m] === kept[k + m]) m++;
    if (m === 10) return true;
  }
  return false;
}

/** DreamWeave: the number in metres, and the point, at `at` of `shapes`. */
const metres = (shapes: Int32Array, at: number): number => shapes[at] / 100;
const point = (shapes: Int32Array, at: number): Point => [metres(shapes, at), metres(shapes, at + 1), metres(shapes, at + 2)];

/** DreamWeave: upstream's shapeSet, the other half: what readShapes wrote, from the shape at `from` to `used`, as triangles. */
export function buildShapes(shapes: Int32Array, used: number, from = 0): ShapeGroup[] {
  const out = new Triangles();
  /** DreamWeave: Rynth sends a flat ring's triangles in both windings. Both faces are drawn here, so one is enough. */
  const table = (slots ??= new Int32Array(SLOTS)).fill(0);
  const kept = (keys ??= new Int32Array(MAX_TRIANGLES * 10));
  let drawn = 0;
  for (let i = from; i < used;) {
    const kind = shapes[i], argb = shapes[i + 1] >>> 0;
    const at = i + 2;
    if (kind === LINE) line(out, argb, point(shapes, at), point(shapes, at + 3), metres(shapes, at + 6));
    else if (kind === RING) ring(out, argb, point(shapes, at), metres(shapes, at + 3), metres(shapes, at + 4), metres(shapes, at + 5));
    else if (!repeated(shapes, i, drawn, table, kept)) {
      drawn++;
      for (let n = 0; n < 9; n++) corners[n] = metres(shapes, at + n);
      out.add(argb, (argb >>> 24) / 255, 3);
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
