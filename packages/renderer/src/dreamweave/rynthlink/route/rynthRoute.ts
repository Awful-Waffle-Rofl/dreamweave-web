/**
 * RynthLink: Rynth's route in our 3D world (capability `draw3d`), and the camera Rynth needs to place its labels
 * (docs/superpowers/specs/2026-12-28-rynth-windows.md, "The route"). rynthShapes.ts makes the triangles; this decides
 * when they are built and shown, and writes them into the marker record, so hills and walls hide them.
 *
 * A set is kept in two parts with meshes of their own, a front and an end, and a change in the end builds the end alone:
 * RynthAi's guide line moves with every step of the character and comes last in the set.
 *
 * It lives as long as the page (runtime.ts), as the windows do: Rynth does not send a set again, so one that comes while
 * the world is not there yet must be kept. It exists only where the windows do, under their one switch.
 */
import { BLEND_NORMAL, CULL_NONE, SHADE_COLOR, type MarkerRecord } from '@ac/world-geom/records/markers.js';
import type { RynthWindows } from '../windows/rynthWindows.js';
import {
  buildShapes, cameraBody, landblockOf, MAX_BODY_BYTES, readShapes, samePrefix, SHAPE_INTS, ShapeFrameType, type ShapeGroup,
} from './rynthShapes.js';

/** Draw order and depth offset: with Patrol's markers, under them and under pins and Nav. */
export const ROUTE_ORDER = 10;
export const ROUTE_OFFSET = -2;
/** A set is built no sooner than this after the last one, nor than BUILD_COST_FACTOR times what the last one took. */
export const BUILD_GAP_MS = 50;
export const BUILD_COST_FACTOR = 20;
/** CAMERA at most 30 times a second. */
export const CAMERA_GAP_MS = 1000 / 30;

/** Unchanged ints the end may carry: building some hundred lines again costs less than building the front to take them out. */
export const RESPLIT_INTS = 1024;

const LANDBLOCK_M = 192;
const NO_CAMERA = new Float64Array(16);

export interface RynthRouteDeps {
  /** ms. */
  now(): number;
  log(line: string): void;
  /** Rynth's own windows: whether the player wants them, and the size in the last UI_VIEW that showed them (0: none). */
  windows: Pick<RynthWindows, 'wanted' | 'viewWidth' | 'viewHeight'>;
}

/** For a test and for the agent test build's reader (runtime.ts). */
export interface RynthRouteStats {
  /** Meshes of the set, and their vertices. */
  groups: number;
  vertices: number;
  /** Sets built since the page loaded. */
  builds: number;
  lastBuildMs: number;
  /** Vertices the last build made: all of them, or those of the set's end. */
  rebuilt: number;
  /** The last drawn frame wrote the set. */
  shown: boolean;
}

export interface RynthRoute {
  /** The link (runtime.ts): linked, and how to send a frame on it. */
  connected(send: (type: number, body: Uint8Array) => void): void;
  /** A DRAW3D body of the link. */
  receive(body: Uint8Array): void;
  /** The link closed. */
  disconnected(): void;
  /** The world (controller.ts), once a frame: whether the gate is open, and the cell of the last POSE (0: none). */
  world(open: boolean, cell: number): void;
  worldEnded(): void;
  /** main.ts, a drawn frame: builds what has come, writes the items and tells Rynth where the camera is. */
  emit(record: MarkerRecord, camera: { readonly viewProj: ArrayLike<number> }): void;
  stats(): RynthRouteStats;
}

/** One part of a set: its triangles, and the ids of its meshes in the record. */
interface Part { groups: ShapeGroup[]; ids: number[] }

export function createRynthRoute(d: RynthRouteDeps): RynthRoute {
  let send: ((type: number, body: Uint8Array) => void) | null = null;
  let open = false;
  let cell = 0;

  /** The newest body not yet read. */
  let pending: Uint8Array | null = null;
  /** What was built, as read (the front's ints are those the front was built from), and the room the next one is read into; -1: nothing built. */
  let built = new Int32Array(0);
  let spare = new Int32Array(0);
  let builtUsed = -1;
  let landblock = 0;
  /** The front and the end of the built set, and where in `built` the end begins. */
  const front: Part = { groups: [], ids: [] };
  const end: Part = { groups: [], ids: [] };
  const parts = [front, end] as const;
  let split = 0;
  let rebuilt = 0;
  let buildAfter = -Infinity;
  let builds = 0;
  let lastBuildMs = 0;
  let shown = false;
  let told = false;

  /** The record the meshes are on: their ids are kept for as long as it is. */
  let record: MarkerRecord | null = null;

  /** What Rynth was last told of the camera; `live`: it was a real one, so Rynth still places labels by it. */
  const told16 = new Float64Array(16);
  const corner = { x: 0, z: 0 };
  let live = false;
  let cameraAt = -Infinity;
  let cameraLandblock = 0;
  let cameraWidth = 0;
  let cameraHeight = 0;

  const define = (part: Part): void => {
    if (!record) return;
    while (part.ids.length < part.groups.length) part.ids.push(record.allocMeshId());
    for (let i = 0; i < part.ids.length; i++) {
      const g = part.groups[i];
      if (g) record.defineMesh(part.ids[i], g.positions, g.indices, null, g.colors);
      else record.removeMesh(part.ids[i]);
    }
  };

  const verticesOf = (part: Part): number => part.groups.reduce((n, g) => n + g.positions.length / 3, 0);

  /** Builds a part from the shapes of `built` between two ints. */
  const build = (part: Part, from: number, to: number): void => {
    part.groups = buildShapes(built, to, from);
    define(part);
    rebuilt += verticesOf(part);
  };

  const clear = (): void => {
    pending = null;
    builtUsed = -1;
    landblock = 0;
    split = 0;
    shown = false;
    open = false;
    cell = 0;
    for (const part of parts) {
      part.groups = [];
      define(part);
    }
  };

  const take = (body: Uint8Array): void => {
    if (spare.length === 0) spare = new Int32Array(SHAPE_INTS);
    const used = readShapes(body, spare);
    if (used < 0) {
      if (!told) d.log('rynthlink: a set of shapes from Rynth could not be read');
      told = true;
      return;
    }
    const next = landblockOf(body);
    const kept = builtUsed >= 0 && next === landblock;
    const same = kept ? samePrefix(built, builtUsed, spare, used) : 0;
    if (kept && same === used && used === builtUsed) return;
    const from = d.now();
    // The front stands while all of it is unchanged; else, or when the end carries much that is, the split moves.
    const endOnly = same >= split && same - split <= RESPLIT_INTS;
    if (endOnly) {
      // The end's ints only: the front's stay what it was built from, or a slow drift in it would never be seen.
      if (built.length === 0) built = new Int32Array(SHAPE_INTS);
      for (let i = split; i < used; i++) built[i] = spare[i];
    } else {
      split = same;
      const last = built;
      built = spare;
      spare = last;
    }
    builtUsed = used;
    landblock = next;
    rebuilt = 0;
    if (!endOnly) build(front, 0, split);
    build(end, split, used);
    const to = d.now();
    lastBuildMs = to - from;
    builds++;
    buildAfter = to + Math.max(BUILD_GAP_MS, BUILD_COST_FACTOR * lastBuildMs);
  };

  /** An all-zero matrix, so that Rynth places nothing: its labels would else stay where they last were. */
  const blank = (): void => {
    if (!live) return;
    live = false;
    cameraAt = d.now();
    corner.x = corner.z = 0;
    send?.(ShapeFrameType.Camera, cameraBody(cameraLandblock, NO_CAMERA, corner, cameraWidth, cameraHeight));
  };

  /**
   * The camera goes while Rynth's windows are drawn and the gate is open, set or no set: their labels stand over things
   * in the world that need not be in one.
   */
  const tellCamera = (viewProj: ArrayLike<number>): void => {
    const width = d.windows.viewWidth, height = d.windows.viewHeight;
    if (!open || !d.windows.wanted || width === 0 || cell === 0) { blank(); return; }
    const now = d.now();
    if (now - cameraAt < CAMERA_GAP_MS) return;
    const at = (cell & 0xffff0000) >>> 0;
    if (live && at === cameraLandblock && width === cameraWidth && height === cameraHeight) {
      let i = 0;
      while (i < 16 && told16[i] === viewProj[i]) i++;
      if (i === 16) return;
    }
    for (let i = 0; i < 16; i++) told16[i] = viewProj[i];
    live = true;
    cameraAt = now;
    cameraLandblock = at;
    cameraWidth = width;
    cameraHeight = height;
    corner.x = (at >>> 24) * LANDBLOCK_M;
    corner.z = ((at >>> 16) & 0xff) * LANDBLOCK_M;
    send?.(ShapeFrameType.Camera, cameraBody(at, viewProj, corner, width, height));
  };

  /** The set's landblock is the player's or one of the eight around it. */
  const close = (): boolean => cell !== 0
    && Math.abs((landblock >>> 24) - (cell >>> 24)) <= 1 && Math.abs(((landblock >>> 16) & 0xff) - ((cell >>> 16) & 0xff)) <= 1;

  return {
    connected(next) { send = next; },

    receive(body) {
      if (!send) return;
      if (body.length <= MAX_BODY_BYTES) pending = body; // each set is whole, so only the newest matters
      else if (!told) {
        told = true;
        d.log('rynthlink: a set of shapes from Rynth was too big to read');
      }
    },

    disconnected() {
      send = null;
      live = false;
      cameraAt = -Infinity;
      told = false;
      clear();
    },

    world(isOpen, at) {
      open = isOpen;
      cell = at;
    },

    worldEnded() {
      blank();
      clear();
    },

    emit(to, camera) {
      if (!send) return;
      if (to !== record) {
        record = to;
        for (const part of parts) {
          part.ids = [];
          define(part);
        }
      }
      const wanted = open && d.windows.wanted;
      if (wanted && pending && d.now() >= buildAfter) {
        const body = pending;
        pending = null;
        take(body);
      }
      tellCamera(camera.viewProj);
      shown = wanted && front.groups.length + end.groups.length > 0 && close();
      if (!shown) return;
      const x = (landblock >>> 24) * LANDBLOCK_M, z = ((landblock >>> 16) & 0xff) * LANDBLOCK_M;
      for (let p = 0; p < parts.length; p++) {
        const { groups, ids } = parts[p];
        for (let i = 0; i < groups.length; i++) {
          const it = to.next();
          it.mesh = ids[i];
          it.x = x; it.z = z;
          it.a = groups[i].alpha;
          it.blend = BLEND_NORMAL; it.shade = SHADE_COLOR; it.cull = CULL_NONE;
          it.offsetFactor = ROUTE_OFFSET; it.offsetUnits = ROUTE_OFFSET; it.order = ROUTE_ORDER;
        }
      }
    },

    stats() {
      return { groups: front.groups.length + end.groups.length, vertices: verticesOf(front) + verticesOf(end), builds, lastBuildMs, rebuilt, shown };
    },
  };
}
