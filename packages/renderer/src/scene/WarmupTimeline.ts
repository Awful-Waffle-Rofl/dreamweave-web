/**
 * PERF.p1-warm-timeline - a debug-only record of what RendererWarmup did on
 * each frame it did something, so one measured run attributes every warm-up
 * millisecond (covered or not) and says why the warm did it.
 *
 * Exists only behind debugGlobalsEnabled() (RendererWarmup creates it then,
 * and holds null otherwise: one branch per instrumented step, no allocation).
 * A fixed ring of TIMELINE_CAPACITY records, preallocated and overwritten in
 * place; `records()` copies them out in time order (the only allocation).
 *
 * Step times are measured with performance.now(), never with the warm's own
 * (injectable) clock: reading that clock here would advance a stepping fake
 * clock in tests and so change the warm's own decisions.
 */
import type * as THREE from 'three';

export const TIMELINE_CAPACITY = 512;

/** Why a tick did what it did (several can hold at once). */
export const WHY = {
  /** contentVersion moved on this tick. */
  versionMoved: 1 << 0,
  /** A cover warm started: content had been quiet QUIET_MS. */
  quiet: 1 << 1,
  /** A cover warm started: MAX_WAIT_MS since the cover (or requestWarm) without going quiet. */
  waitedOut: 1 << 2,
  /** requestWarm() was called since the previous tick. */
  requestWarm: 1 << 3,
  /** A cover warm started under a cover that had already warmed (content moved, no requestWarm). */
  reWarm: 1 << 4,
  /** The whole-scene catch-up scan was due by QUIET_MS but held by the tick gate or the childadded spacing. */
  tickGate: 1 << 5,
  /** The scene's new direct children (childadded) were merged into the walk. */
  childaddedMerge: 1 << 6,
  /** The whole-scene catch-up scan ran. */
  scan: 1 << 7,
  /** noteAdded subtrees were walked (covered) or warmed (play). */
  noteAdded: 1 << 8,
} as const;
export type WhyName = keyof typeof WHY;
const WHY_NAMES = Object.keys(WHY) as WhyName[];

/** Step times (ms, performance.now) - each is 0 when the step did not run. */
export const STEPS = ['traverseCollect', 'initTextures', 'compileAsyncCall', 'sweepPass', 'textureDrain', 'catchUpScan',
  'catchUpWalk', 'catchUpCompile', 'variantBatch', 'sliceStep', 'precompile', 'playWarm', 'programSignature', 'variantFor'] as const;
export type StepName = typeof STEPS[number];

export interface SceneSize { drawables: number; materials: number; serverObjects: number; textures: number }

export interface TimelineRecord {
  /** tick()'s nowMs (the page clock the frame loop passes). */
  t: number;
  covered: boolean;
  phaseBefore: string;
  phaseAfter: string;
  why: WhyName[];
  ms: Record<StepName, number>;
  /** compileAsync calls (scene, catch-up, variant batch) and the objects they were handed. */
  compileAsyncCalls: number;
  compileAsyncObjects: number;
  programSignatureCalls: number;
  variantForCalls: number;
  textureUploads: number;
  queues: { pendingExtras: number; pendingAdded: number; sceneAdded: number; signatureWaiters: number; asyncPending: number; pendingTextures: number };
  /** Set on a tick that started a cover warm: the scene it traversed, and how long since the cover / the last content change. */
  warmStart: (SceneSize & { sinceCoverMs: number | null; sinceVersionMs: number }) | null;
}

interface Slot {
  t: number; covered: boolean; phaseBefore: string; phaseAfter: string; why: number; ms: Float64Array;
  compileAsyncCalls: number; compileAsyncObjects: number; programSignatureCalls: number; variantForCalls: number; textureUploads: number;
  pendingExtras: number; pendingAdded: number; sceneAdded: number; signatureWaiters: number; asyncPending: number; pendingTextures: number;
  warmStart: boolean; drawables: number; materials: number; serverObjects: number; textures: number; sinceCoverMs: number; sinceVersionMs: number;
}

function newSlot(): Slot {
  return {
    t: 0, covered: false, phaseBefore: '', phaseAfter: '', why: 0, ms: new Float64Array(STEPS.length),
    compileAsyncCalls: 0, compileAsyncObjects: 0, programSignatureCalls: 0, variantForCalls: 0, textureUploads: 0,
    pendingExtras: 0, pendingAdded: 0, sceneAdded: 0, signatureWaiters: 0, asyncPending: 0, pendingTextures: 0,
    warmStart: false, drawables: 0, materials: 0, serverObjects: 0, textures: 0, sinceCoverMs: NaN, sinceVersionMs: 0,
  };
}

const STEP_INDEX = Object.fromEntries(STEPS.map((s, i) => [s, i])) as Record<StepName, number>;

export class WarmupTimeline {
  private readonly slots: Slot[];
  /** Next slot to write (the current tick's). */
  private head = 0;
  /** Records committed so far (capped at the capacity in records()). */
  private count = 0;
  private cur: Slot;
  /** Whether the current tick did work. */
  private worked = false;
  /** requestWarm() since the previous tick. */
  private requested = false;

  constructor(readonly capacity = TIMELINE_CAPACITY) {
    this.slots = Array.from({ length: capacity }, newSlot);
    this.cur = this.slots[0];
  }

  /** Start the record for one tick (reuses the slot in place). */
  begin(t: number, covered: boolean, phase: string): void {
    const s = this.slots[this.head];
    this.cur = s;
    this.worked = this.requested; // a requestWarm is kept even when this tick does nothing yet
    s.t = t; s.covered = covered; s.phaseBefore = phase; s.phaseAfter = phase;
    s.why = this.requested ? WHY.requestWarm : 0;
    this.requested = false;
    s.ms.fill(0);
    s.compileAsyncCalls = 0; s.compileAsyncObjects = 0; s.programSignatureCalls = 0; s.variantForCalls = 0; s.textureUploads = 0;
    s.warmStart = false;
  }

  noteRequestWarm(): void { this.requested = true; }

  setCovered(v: boolean): void { this.cur.covered = v; }

  why(bit: number): void { this.cur.why |= bit; }

  /** Add `ms` to a step; any step that ran counts as work. */
  step(name: StepName, ms: number): void {
    this.cur.ms[STEP_INDEX[name]] += ms;
    this.worked = true;
  }

  compileAsync(objects: number): void { this.cur.compileAsyncCalls++; this.cur.compileAsyncObjects += objects; this.worked = true; }
  signature(ms: number): void { this.cur.ms[STEP_INDEX.programSignature] += ms; this.cur.programSignatureCalls++; }
  variantFor(ms: number): void { this.cur.ms[STEP_INDEX.variantFor] += ms; this.cur.variantForCalls++; }
  textureUpload(): void { this.cur.textureUploads++; }

  warmStart(size: SceneSize, sinceCoverMs: number | null, sinceVersionMs: number): void {
    const s = this.cur;
    s.warmStart = true; s.drawables = size.drawables; s.materials = size.materials; s.serverObjects = size.serverObjects; s.textures = size.textures;
    s.sinceCoverMs = sinceCoverMs ?? NaN; s.sinceVersionMs = sinceVersionMs;
    this.worked = true;
  }

  /** Close the tick: kept only if it did work, changed phase, or follows a requestWarm. */
  end(phase: string, q: { pendingExtras: number; pendingAdded: number; sceneAdded: number; signatureWaiters: number; asyncPending: number; pendingTextures: number }): void {
    const s = this.cur;
    s.phaseAfter = phase;
    if (!this.worked && s.phaseBefore === phase) return;
    s.pendingExtras = q.pendingExtras; s.pendingAdded = q.pendingAdded; s.sceneAdded = q.sceneAdded;
    s.signatureWaiters = q.signatureWaiters; s.asyncPending = q.asyncPending; s.pendingTextures = q.pendingTextures;
    this.head = (this.head + 1) % this.capacity;
    this.count++;
  }

  /** Committed records, oldest first (at most `capacity`). */
  records(): TimelineRecord[] {
    const n = Math.min(this.count, this.capacity);
    const out: TimelineRecord[] = [];
    for (let i = 0; i < n; i++) {
      const s = this.slots[(this.head - n + i + this.capacity) % this.capacity];
      const ms = {} as Record<StepName, number>;
      STEPS.forEach((name, k) => { ms[name] = s.ms[k]; });
      out.push({
        t: s.t, covered: s.covered, phaseBefore: s.phaseBefore, phaseAfter: s.phaseAfter,
        why: WHY_NAMES.filter(w => (s.why & WHY[w]) !== 0), ms,
        compileAsyncCalls: s.compileAsyncCalls, compileAsyncObjects: s.compileAsyncObjects,
        programSignatureCalls: s.programSignatureCalls, variantForCalls: s.variantForCalls, textureUploads: s.textureUploads,
        queues: { pendingExtras: s.pendingExtras, pendingAdded: s.pendingAdded, sceneAdded: s.sceneAdded, signatureWaiters: s.signatureWaiters, asyncPending: s.asyncPending, pendingTextures: s.pendingTextures },
        warmStart: s.warmStart ? { drawables: s.drawables, materials: s.materials, serverObjects: s.serverObjects, textures: s.textures, sinceCoverMs: Number.isNaN(s.sinceCoverMs) ? null : s.sinceCoverMs, sinceVersionMs: s.sinceVersionMs } : null,
      });
    }
    return out;
  }

  /** Records ever committed (the ring keeps the last `capacity`). */
  get committed(): number { return this.count; }
}

/** userData key a server object's root carries (ObjectTranslucency PHYSICS_STATE_KEY); duplicated to keep this module dependency-free. */
export const SERVER_OBJECT_KEY = 'acPhysicsState';

/** Where an object hangs: under a server object, under an env cell, or anything else (landblock statics, terrain, sky). */
export function ancestryKind(o: THREE.Object3D | null | undefined): 'server' | 'cell' | 'static' {
  let cell = false;
  for (let q: THREE.Object3D | null | undefined = o; q; q = q.parent) {
    if (q.userData?.[SERVER_OBJECT_KEY] !== undefined) return 'server';
    if (q.userData?.envCellId !== undefined) cell = true;
  }
  return cell ? 'cell' : 'static';
}
