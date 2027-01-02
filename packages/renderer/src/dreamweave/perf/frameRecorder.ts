/**
 * `/perfview record [label]` (docs/perf-lab.md section 11): every drawn frame of the live page for 10 seconds, split by part, as one JSON
 * file. For a scene the lab scenes do not reproduce (a World Event), recorded by staff where it happens.
 *
 * OFF COSTS A BOOLEAN. `recorderMarks.on` is the only thing the per-object and per-frame hook points read while nothing records; no clock is
 * read and nothing is allocated. Recording switches on the frame phase timer, the stream-handler tap, the particle clock and the GPU timer,
 * and `restore` puts each back as it was, however the recording ends.
 *
 * NOTHING PERSONAL goes in the file (the repository and the file may both be public): counts, times, camera angles and the machine's own
 * GPU and browser. No name, guid, account, chat text, position or server address. Every field is named here; nothing is copied wholesale
 * from a page object.
 */
import { FRAME_PHASES, PHASE, type FramePhaseTimer, type HandlerMeter } from '../../telemetry/MainThreadCost.js';
import { yawToCompassDegrees } from '../../scene/AcHeading.js';
import { ItemType, ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import { animLodDistance } from './animLod.js';
import { offCameraPoseOn } from './offCameraPose.js';
import { particleDrawCullOn, particleViewFreezeOn } from './particleCull.js';
import { dungeonCellFloodOn } from './dungeonCellFlood.js';
import { unreachedEmittersOn } from './unreachedEmitters.js';
import { effectsFrozenCheapOn } from './frozenEmitters.js';
import { offCameraParticlesOn } from './offCameraParticles.js';
import { gpuParticlesOn } from './gpuParticles.js';
import { crowdShapesOn } from '../world/standingCollision.js';
import { missileCourseOn } from '../world/missileCourse.js';
import { spentMissilesOn } from '../world/spentMissiles.js';

export const RECORD_SECONDS = 10;
/** Rows are sized for this frame rate over the whole recording. */
export const RECORD_MAX_FPS = 240;
export const RECORD_CAPACITY = RECORD_SECONDS * RECORD_MAX_FPS + 64;
export const RECORDINGS_KEPT = 10;
export const SAMPLE_EVERY_MS = 500;
/** Frames waited after the last recorded one for the GPU results still in flight. */
const GPU_TAIL_FRAMES = 8;
const GPU_CAPACITY = 16;

/** The finer parts this module marks itself. */
export const REC_MARK = { animMove: 0, animPose: 1, renderFeed: 2 } as const;

/** The hook points' one object: `begin` / `end` around a part. Off, each is one boolean test. */
export const recorderMarks = {
  on: false,
  ms: new Float64Array(3),
  /** Server messages handled while recording (`recordedDispatch`): time since the last frame, count since the last sample. */
  netMs: 0,
  messages: 0,
  clock: (): number => performance.now(),
  begin(): number { return this.on ? this.clock() : 0; },
  end(mark: number, t0: number): void { if (this.on) this.ms[mark] += this.clock() - t0; },
};

/** A connection-event dispatch timed while a recording runs; otherwise one boolean test. */
export function recordedDispatch<E>(next: (e: E) => void): (e: E) => void {
  return (e: E) => {
    if (!recorderMarks.on) { next(e); return; }
    const t0 = recorderMarks.clock();
    try { next(e); } finally { recorderMarks.netMs += recorderMarks.clock() - t0; recorderMarks.messages++; }
  };
}

/** The page's perf switches as they stand (the ones that change how much of a crowd is worked on). */
export function pageSwitches(): Record<string, boolean | number> {
  return {
    crowdshapes: crowdShapesOn(), missilecourse: missileCourseOn(), spentmissiles: spentMissilesOn(), offcamerapose: offCameraPoseOn(), particlecull: particleDrawCullOn(), particlefreeze: particleViewFreezeOn(),
    dungeoncellflood: dungeonCellFloodOn(), unreachedemitters: unreachedEmittersOn(), effectsfrozen: effectsFrozenCheapOn(), offcameraparticles: offCameraParticlesOn(), gpuparticles: gpuParticlesOn(), animLodDistanceM: animLodDistance(),
  };
}

/** Offer `text` as a browser download. */
export function downloadJsonFile(fileName: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url; a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** The GPU's name as the browser gives it, or null. */
export function gpuName(gl: { getExtension(n: string): unknown; getParameter(p: number): unknown } | null | undefined): string | null {
  try {
    const ext = gl?.getExtension('WEBGL_debug_renderer_info') as { UNMASKED_RENDERER_WEBGL: number } | null | undefined;
    return gl && ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : null;
  } catch { return null; }
}

/** Per-frame columns, one Float32Array each. NaN is written as null. */
const COLUMNS = [
  'intervalMs', 'workMs', 'netHandlerMs', 'streamHandlerMs', 'gpuMs', 'draws',
  'anim.move', 'anim.pose', 'render.feed', 'render.particles', 'render.cull',
  // Not a part of its own: the world lists' submission, already inside render.opaque and render.alpha.
  'render.draw',
  // acgl2's passes, in its CPU_PASS_NAMES order (packages/acgl2 gl/GpuPassTimer.ts).
  'render.shadow', 'render.sky', 'render.opaque', 'render.alpha', 'render.markers', 'render.post',
] as const;
export const REC_PASSES = ['shadow', 'sky', 'opaque', 'alpha', 'markers', 'post'] as const;
const C = { interval: 0, work: 1, net: 2, stream: 3, gpu: 4, draws: 5, move: 6, pose: 7, feed: 8, particles: 9, cull: 10, draw: 11, pass: 12 } as const;

export interface SceneObject {
  guid: number; worldX: number; worldZ: number; itemType: number; physicsState: number; objectDescFlags: number;
  petOwner?: number; wielderId?: number | null; outOfWorld?: boolean;
}
export interface SceneEmitters {
  forEachSystem(visit: (system: {
    activeCount: number;
    /** Where a world emitter stands (ParticleSystem); a system without a parent frame stands at its node's position. */
    anchorWorldPosition(out: { x: number; y: number; z: number }): { x: number; z: number } | null;
  }, node: { position: { x: number; z: number }; visible: boolean; userData: { frozenBy?: string } }) => void): void;
}

/** [within 25 m, within 60 m, in all]. */
export type Near = [number, number, number];
export interface SceneCounts {
  creatures: Near; players: Near; pets: Near; projectiles: Near;
  emitters: Near; emittersDrawing: Near; emittersFrozen: Near; particles: Near;
}

function bump(n: Near, distSq: number, by = 1): void {
  if (distSq <= 625) n[0] += by;
  if (distSq <= 3600) n[1] += by;
  n[2] += by;
}

/** Counts around the player. Reads only; keeps no reference to any object. */
export function countScene(objects: Iterable<SceneObject>, emitters: SceneEmitters | null, viewer: { x: number; z: number; guid: number }): SceneCounts {
  const zero = (): Near => [0, 0, 0];
  const c: SceneCounts = {
    creatures: zero(), players: zero(), pets: zero(), projectiles: zero(),
    emitters: zero(), emittersDrawing: zero(), emittersFrozen: zero(), particles: zero(),
  };
  const distSq = (x: number, z: number): number => (x - viewer.x) * (x - viewer.x) + (z - viewer.z) * (z - viewer.z);
  for (const o of objects) {
    if (o.guid === viewer.guid || o.outOfWorld || o.wielderId) continue;
    const d = distSq(o.worldX, o.worldZ);
    if ((o.physicsState & PhysicsState.Missile) !== 0) bump(c.projectiles, d);
    else if ((o.objectDescFlags & ObjectDescriptionFlag.Player) !== 0) bump(c.players, d);
    else if (o.petOwner) bump(c.pets, d);
    else if ((o.itemType & ItemType.Creature) !== 0) bump(c.creatures, d);
  }
  const at = { x: 0, y: 0, z: 0 };
  emitters?.forEachSystem((system, node) => {
    const p = system.anchorWorldPosition(at) ?? node.position;
    const d = distSq(p.x, p.z);
    bump(c.emitters, d);
    if (node.userData.frozenBy !== undefined) bump(c.emittersFrozen, d);
    else if (node.visible) bump(c.emittersDrawing, d);
    bump(c.particles, d, system.activeCount);
  });
  return c;
}

/** What is written once per recording. */
export interface RecordingInfo {
  buildId: string;
  presetChosen: string;
  presetActive: string;
  canvas: { width: number; height: number; cssWidth: number; cssHeight: number };
  dpr: number;
  gpu: string | null;
  browser: string;
  shadowsEffect: boolean;
  switches: Record<string, boolean | number>;
}

export interface GpuRecord { frame: number; frameMs: number | null; ms: Readonly<Record<string, number>> }

export interface RecorderGpu {
  enable(on: boolean, o?: { mode?: 'passes' | 'frame' | 'alternate'; capacity?: number }): boolean;
  /** Reads what has landed (each record goes to the sink). */
  latest(): unknown;
  hostFrame(): number;
  setSink(fn: ((rec: GpuRecord) => void) | null): void;
  stats(): { enabled: boolean; mode: 'passes' | 'frame' | 'alternate'; capacity: number };
}

/** The acgl2 instance's two CPU clocks (packages/acgl2 index.ts, gl/GpuPassTimer.ts): null = not timed. */
export interface RecorderParticles {
  particleClock: (() => number) | null;
  particlePrepMs: number;
  gpuTimer?: { setCpuClock(clock: (() => number) | null): void; readonly cpuMs: Float64Array };
}

export interface RecorderDeps {
  phases: Pick<FramePhaseTimer, 'frameMs' | 'routineMs' | 'enabled'>;
  streamMeter: Pick<HandlerMeter, 'tap'>;
  gpu: () => RecorderGpu | null | undefined;
  particles: () => RecorderParticles | null | undefined;
  /** acgl2's counters of the last drawn frame (a live object, read in place). */
  drawStats: () => { draws: number; cullMs: number; submitMs: number } | null | undefined;
  shadowDrawn: () => boolean;
  canvas: () => Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | null | undefined;
  objects: () => Iterable<SceneObject>;
  emitters: () => SceneEmitters | null;
  viewer: () => { x: number; z: number; guid: number };
  camera: () => { yaw: number; pitchRad: number; distance: number };
  chatLines: () => number;
  /** A teleport or portal space: the recording ends. */
  leaving: () => boolean;
  hidden: () => boolean;
  info: () => RecordingInfo;
  print: (line: string) => void;
  download: (fileName: string, text: string) => void;
  now?: () => Date;
  clock?: () => number;
}

export interface Sample extends SceneCounts {
  atSec: number; headingDeg: number; pitchDeg: number; cameraDistance: number; messages: number; chatLines: number;
}

export interface Recording {
  format: 'dwperf-1';
  label: string;
  date: string;
  seconds: number;
  endedBy: string;
  tabHidden: boolean;
  shadowFrames: number;
  info: RecordingInfo;
  summary: {
    frames: number; fps: number; maxFps: number; workMs: number; gpuMs: number | null; parts: Record<string, number>;
    /** Mean GPU ms per pass over the `gpuPassFrames` frames timed pass by pass (every other frame); null when none was. */
    gpuPasses: Record<string, number> | null; gpuPassFrames: number;
  };
  frames: Record<string, (number | null)[]>;
  samples: Sample[];
}

interface Run {
  label: string;
  date: Date;
  /** Frames seen: the first only sets the clock (a command sent from inside a frame leaves that frame's marks half timed). */
  armed: boolean;
  /** The per-frame doubles, in one typed array (NUM): passed as arguments or kept in object fields they would be boxed, one allocation each a frame. */
  num: Float64Array;
  rows: number;
  tail: number;
  hidden: boolean;
  shadowFrames: number;
  nextSample: number;
  samples: Sample[];
  chatAt: number;
  /** The timer's frame number each row was drawn in (0 = none): a result is filed on its own row, however late it lands. */
  gpuFrameOf: Int32Array;
  gpuNo: number;
  /** GPU ms per REC_PASSES group, summed over the per-pass frames read. */
  gpuPassMs: Float64Array;
  gpuPassFrames: number;
  t: Float64Array;
  cols: Float32Array[];
  phases: Float32Array;
  phasesWere: boolean;
  gpu: RecorderGpu | null;
  gpuWas: { enabled: boolean; mode: 'passes' | 'frame' | 'alternate'; capacity: number } | null;
  gpuOn: boolean;
  particles: RecorderParticles | null;
  canvas: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | null;
}

const NUM = { frameTime: 0, workMs: 1, lastFrameTime: 2, start: 3, stream: 4 } as const;

const round = (v: number, f = 1000): number => Math.round(v * f) / f;

export class FrameRecorder {
  private run: Run | null = null;
  private readonly kept: Recording[] = [];
  private readonly clock: () => number;
  private readonly now: () => Date;
  private readonly onLost = (): void => { this.stop('lost WebGL context'); };
  private readonly streamTap = (ms: number): void => { if (this.run) this.run.num[NUM.stream] += ms; };

  constructor(private readonly deps: RecorderDeps) {
    this.clock = deps.clock ?? (() => performance.now());
    this.now = deps.now ?? (() => new Date());
  }

  get recording(): boolean { return this.run !== null; }
  get recordings(): readonly Recording[] { return this.kept; }

  start(label: string | undefined): void {
    if (this.run) { this.deps.print(`/perfview record: already recording "${this.run.label}".`); return; }
    if (this.deps.leaving()) { this.deps.print('/perfview record: not during a teleport.'); return; }
    const name = label ?? `rec${this.kept.length + 1}`;
    try {
      const cols = COLUMNS.map(() => new Float32Array(RECORD_CAPACITY));
      const r: Run = {
        label: name, date: this.now(), armed: false, num: new Float64Array(5), rows: 0, tail: -1,
        hidden: this.deps.hidden(), shadowFrames: 0, nextSample: 0, samples: [],
        chatAt: this.deps.chatLines(), gpuFrameOf: new Int32Array(RECORD_CAPACITY), gpuNo: 0, gpuPassMs: new Float64Array(REC_PASSES.length), gpuPassFrames: 0, t: new Float64Array(RECORD_CAPACITY), cols,
        phases: new Float32Array(RECORD_CAPACITY * FRAME_PHASES.length), phasesWere: this.deps.phases.enabled,
        gpu: null, gpuWas: null, gpuOn: false, particles: null, canvas: null,
      };
      r.num[NUM.start] = this.clock();
      this.run = r; // from here `restore` undoes whatever was switched on
      (this.deps.phases as { enabled: boolean }).enabled = true;
      this.clearMarks();
      recorderMarks.clock = this.clock;
      recorderMarks.on = true;
      this.deps.streamMeter.tap = this.streamTap;
      r.particles = this.deps.particles() ?? null;
      if (r.particles) { r.particles.particlePrepMs = 0; r.particles.particleClock = this.clock; r.particles.gpuTimer?.setCpuClock(this.clock); }
      r.gpu = this.deps.gpu() ?? null;
      if (r.gpu) {
        const s = r.gpu.stats();
        r.gpuWas = { enabled: s.enabled, mode: s.mode, capacity: s.capacity };
        r.gpuOn = r.gpu.enable(true, { mode: 'alternate', capacity: GPU_CAPACITY }); // whole frame and per pass on alternate frames
        if (r.gpuOn) { r.gpu.setSink(this.gpuSink); r.gpuNo = r.gpu.hostFrame(); }
      }
      r.canvas = this.deps.canvas() ?? null;
      r.canvas?.addEventListener('webglcontextlost', this.onLost);
    } catch (err) {
      this.fail(err);
      return;
    }
    this.deps.print(`Recording "${name}" for ${RECORD_SECONDS} s. Keep facing the same way until the end line.`);
  }

  /** The end of one frameStep. `frameTime` is the rAF timestamp; a background beat has none and draws nothing. */
  frame(frameTime: number | undefined, workMs: number, draw: boolean): void {
    const r = this.run;
    if (r === null) return;
    try {
      const drawn = draw && frameTime !== undefined;
      if (drawn) r.num[NUM.frameTime] = frameTime;
      r.num[NUM.workMs] = workMs;
      this.step(r, drawn);
    } catch (err) {
      this.fail(err);
    }
  }

  private step(r: Run, drawn: boolean): void {
    if (this.deps.leaving()) { this.stop('teleport'); return; }
    if (this.deps.hidden()) r.hidden = true;
    if (r.tail >= 0) {
      if (r.gpuOn) r.gpu!.latest();
      if (r.tail-- === 0) this.stop('time');
      return;
    }
    const num = r.num;
    const now = this.clock();
    if (drawn) {
      if (!r.armed) {
        r.armed = true;
        num[NUM.start] = now;
        num[NUM.stream] = 0;
        recorderMarks.netMs = 0;
        recorderMarks.messages = 0;
        this.clearFrameParts(r);
      } else {
        this.record(r);
      }
      num[NUM.lastFrameTime] = num[NUM.frameTime];
    } else {
      // A beat that drew nothing: what it marked belongs to no row. The message totals stay: the next row's interval spans the same gap.
      this.clearFrameParts(r);
    }
    const elapsed = now - num[NUM.start];
    if (r.armed && elapsed >= r.nextSample) {
      do r.nextSample += SAMPLE_EVERY_MS; while (r.nextSample <= elapsed); // one sample after a stall, not one a frame until caught up
      this.sample(r, elapsed);
    }
    if (elapsed >= RECORD_SECONDS * 1000 || r.rows >= RECORD_CAPACITY) r.tail = r.gpuOn ? GPU_TAIL_FRAMES : 0;
  }

  private record(r: Run): void {
    const i = r.rows++;
    const cols = r.cols, num = r.num;
    r.t[i] = num[NUM.frameTime];
    cols[C.interval][i] = num[NUM.frameTime] - num[NUM.lastFrameTime];
    cols[C.work][i] = num[NUM.workMs];
    cols[C.net][i] = recorderMarks.netMs;
    cols[C.stream][i] = num[NUM.stream];
    recorderMarks.netMs = 0;
    num[NUM.stream] = 0;
    const src = this.deps.phases.frameMs, base = i * FRAME_PHASES.length;
    for (let p = 0; p < FRAME_PHASES.length; p++) r.phases[base + p] = src[p];
    const marks = recorderMarks.ms;
    cols[C.move][i] = marks[REC_MARK.animMove];
    cols[C.pose][i] = marks[REC_MARK.animPose];
    cols[C.feed][i] = marks[REC_MARK.renderFeed];
    marks.fill(0);
    if (r.particles) {
      cols[C.particles][i] = r.particles.particlePrepMs;
      r.particles.particlePrepMs = 0;
    } else cols[C.particles][i] = NaN;
    const cpu = r.particles?.gpuTimer?.cpuMs;
    for (let p = 0; p < REC_PASSES.length; p++) { cols[C.pass + p][i] = cpu ? cpu[p] : NaN; if (cpu) cpu[p] = 0; }
    const stats = this.deps.drawStats();
    cols[C.draws][i] = stats ? stats.draws : NaN;
    cols[C.cull][i] = stats ? stats.cullMs : NaN;
    cols[C.draw][i] = stats ? stats.submitMs : NaN;
    if (this.deps.shadowDrawn()) r.shadowFrames++;
    cols[C.gpu][i] = NaN;
    if (r.gpuOn) {
      const no = r.gpu!.hostFrame();
      if (no !== r.gpuNo) r.gpuFrameOf[i] = r.gpuNo = no; // unchanged: acgl2 opened no frame for this one
      r.gpu!.latest();
    }
  }

  /** A GPU result lands one to three frames after its frame: it goes to the row that frame wrote, or nowhere. */
  private readonly gpuSink = (rec: GpuRecord): void => {
    const r = this.run;
    if (!r) return;
    for (let i = r.rows - 1; i >= 0 && i >= r.rows - 64; i--) {
      if (r.gpuFrameOf[i] !== rec.frame) continue;
      if (rec.frameMs !== null) { r.cols[C.gpu][i] = rec.frameMs; return; }
      r.gpuPassFrames++;
      for (const name in rec.ms) {
        const p = name === 'sky0' || name === 'sky1' ? 1 : name.startsWith('post.') ? 5 : (REC_PASSES as readonly string[]).indexOf(name);
        if (p >= 0) r.gpuPassMs[p] += rec.ms[name];
      }
      return;
    }
  };

  private sample(r: Run, elapsedMs: number): void {
    const cam = this.deps.camera();
    const chat = this.deps.chatLines();
    r.samples.push({
      atSec: round(elapsedMs / 1000, 100),
      ...countScene(this.deps.objects(), this.deps.emitters(), this.deps.viewer()),
      headingDeg: round(yawToCompassDegrees(cam.yaw), 10),
      pitchDeg: round((cam.pitchRad * 180) / Math.PI, 10),
      cameraDistance: round(cam.distance, 100),
      messages: recorderMarks.messages,
      chatLines: chat - r.chatAt,
    });
    recorderMarks.messages = 0;
    r.chatAt = chat;
  }

  /** Forget the parts marked so far this frame: they belong to no row. */
  private clearFrameParts(r: Run): void {
    recorderMarks.ms.fill(0);
    if (r.particles) { r.particles.particlePrepMs = 0; r.particles.gpuTimer?.cpuMs.fill(0); }
  }

  private clearMarks(): void {
    recorderMarks.ms.fill(0);
    recorderMarks.netMs = 0;
    recorderMarks.messages = 0;
  }

  /** Switch everything back. Each step on its own: one that throws must not leave the rest on. */
  private restore(r: Run): void {
    this.run = null;
    recorderMarks.on = false;
    const tryIt = (f: () => void): void => { try { f(); } catch { /* the rest must still be restored */ } };
    tryIt(() => { (this.deps.phases as { enabled: boolean }).enabled = r.phasesWere; });
    // A timer that is off no longer clears its arrays each frame: leave them as they were, empty.
    tryIt(() => { if (!r.phasesWere) { this.deps.phases.frameMs.fill(0); this.deps.phases.routineMs.fill(0); } });
    tryIt(() => { this.deps.streamMeter.tap = null; });
    tryIt(() => { if (r.particles) r.particles.particleClock = null; });
    tryIt(() => { r.particles?.gpuTimer?.setCpuClock(null); });
    tryIt(() => { r.gpu?.setSink(null); });
    tryIt(() => { if (r.gpu && r.gpuWas) r.gpu.enable(r.gpuWas.enabled, { mode: r.gpuWas.mode, capacity: r.gpuWas.capacity }); });
    tryIt(() => { r.canvas?.removeEventListener('webglcontextlost', this.onLost); });
  }

  private fail(err: unknown): void {
    const r = this.run;
    if (r) this.restore(r);
    try { this.deps.print(`/perfview record: stopped on an error (${err instanceof Error ? err.message : String(err)}).`); } catch { /* the frame goes on */ }
  }

  /**
   * End the running recording, keep what it has and, unless the page is leaving the world, offer it as a download. Safe to call with none
   * running (main.ts teardownWorldState).
   */
  stop(endedBy: string): void {
    const r = this.run;
    if (!r) return;
    this.restore(r);
    try {
      if (r.rows === 0) { this.deps.print(`/perfview record: "${r.label}" ended (${endedBy}) with no frames.`); return; }
      const rec = this.build(r, endedBy);
      this.kept.push(rec);
      if (this.kept.length > RECORDINGS_KEPT) this.kept.shift();
      if (endedBy !== 'left the world') this.deps.download(`dwperf-${rec.label}-${stamp(r.date)}.json`, JSON.stringify(rec) + '\n');
      this.deps.print(endLine(rec));
    } catch (err) {
      this.fail(err);
    }
  }

  /** `/perfview recordings`: every kept recording in one file, straight from the key press. */
  downloadAll(): void {
    if (this.kept.length === 0) { this.deps.print('/perfview recordings: nothing recorded on this page yet.'); return; }
    const fileName = `dwperf-recordings-${stamp(this.now())}.json`;
    this.deps.download(fileName, JSON.stringify({ format: 'dwperf-set-1', recordings: this.kept }) + '\n');
    this.deps.print(`Saved ${fileName}: ${this.kept.length} recording(s): ${this.kept.map((k) => k.label).join(', ')}.`);
  }

  private build(r: Run, endedBy: string): Recording {
    const n = r.rows;
    const frames: Record<string, (number | null)[]> = {};
    const column = (at: (i: number) => number): (number | null)[] => {
      const out = new Array<number | null>(n);
      for (let i = 0; i < n; i++) { const v = at(i); out[i] = Number.isFinite(v) ? round(v) : null; }
      return out;
    };
    frames.atMs = column((i) => r.t[i] - r.t[0]);
    COLUMNS.forEach((name, c) => { frames[name] = column((i) => r.cols[c][i]); });
    FRAME_PHASES.forEach((name, p) => { frames[`phase.${name}`] = column((i) => r.phases[i * FRAME_PHASES.length + p]); });

    const mean = (col: Float32Array): number => {
      let sum = 0, k = 0;
      for (let i = 0; i < n; i++) if (Number.isFinite(col[i])) { sum += col[i]; k++; }
      return k ? sum / k : NaN;
    };
    const phaseMean = (p: number): number => {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += r.phases[i * FRAME_PHASES.length + p];
      return sum / n;
    };
    const or0 = (v: number): number => (Number.isFinite(v) ? v : 0);

    // The parts the file is read by: each phase, with anim and render replaced by their finer parts and what is left of them. They add up to the frame's work.
    const parts: Record<string, number> = {};
    FRAME_PHASES.forEach((name, p) => { if (p !== PHASE.anim && p !== PHASE.render) parts[name] = phaseMean(p); });
    const split = (phase: number, name: string, finer: [string, number][]): void => {
      let left = phaseMean(phase);
      for (const [sub, c] of finer) { const v = or0(mean(r.cols[c])); parts[`${name}.${sub}`] = v; left -= v; }
      parts[`${name}.other`] = Math.max(0, left);
    };
    split(PHASE.anim, 'anim', [['move', C.move], ['pose', C.pose]]);
    split(PHASE.render, 'render', [['feed', C.feed], ['particles', C.particles], ['cull', C.cull],
      ...REC_PASSES.map((n, p): [string, number] => [n, C.pass + p])]);
    for (const k of Object.keys(parts)) parts[k] = round(parts[k]);

    let intervals = 0, work = 0;
    for (let i = 0; i < n; i++) { intervals += r.cols[C.interval][i]; work += r.cols[C.work][i]; }
    const gpu = mean(r.cols[C.gpu]);
    return {
      format: 'dwperf-1',
      label: r.label,
      date: r.date.toISOString(),
      seconds: round((r.t[n - 1] - r.t[0] + r.cols[C.interval][0]) / 1000, 100),
      endedBy,
      tabHidden: r.hidden,
      shadowFrames: r.shadowFrames,
      info: this.deps.info(),
      summary: {
        frames: n,
        fps: intervals > 0 ? round((n * 1000) / intervals, 10) : 0,
        maxFps: work > 0 ? round((n * 1000) / work, 10) : 0,
        workMs: round(work / n, 100),
        gpuMs: Number.isFinite(gpu) ? round(gpu, 100) : null,
        parts,
        gpuPasses: r.gpuPassFrames ? Object.fromEntries(REC_PASSES.map((n, p) => [n, round(r.gpuPassMs[p] / r.gpuPassFrames)])) : null,
        gpuPassFrames: r.gpuPassFrames,
      },
      frames,
      samples: r.samples,
    };
  }
}

const stamp = (d: Date): string => d.toISOString().replace(/[:.]/g, '-');

/** The one line a player reads at the end. */
export function endLine(rec: Recording): string {
  const s = rec.summary;
  const top = Object.entries(s.parts).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(', ');
  const cut = rec.endedBy === 'time' ? '' : ` (cut short: ${rec.endedBy})`;
  return `Recorded "${rec.label}"${cut}: ${s.fps.toFixed(0)} FPS, MaxFPS ${s.maxFps.toFixed(0)}, work ${s.workMs.toFixed(1)} ms, `
    + `GPU ${s.gpuMs === null ? 'n/a' : `${s.gpuMs.toFixed(1)} ms`}; largest (ms): ${top}. /perfview recordings saves all.`;
}
