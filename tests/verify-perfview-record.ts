/**
 * `/perfview record` (packages/renderer/src/dreamweave/perf/frameRecorder.ts): the command's routing and gate, the numbers of a scripted
 * run of frames, that everything switched on is switched back, that the frame path allocates nothing, that a player page's first_minute
 * event is the same with and without a recording, and that the file holds nothing personal. Every clock is a variable.
 *
 * NOT COVERED: lines no test can import or cheaply mount. main.ts's wiring (the `frameRecorder.frame` and `.stop('left the world')` calls,
 * the `recordedDispatch` wrapper, `info()`), the `renderFeed` mark in dreamweave/acgl2/install.ts, and GameUI's `chatLinesAdded` count.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  FrameRecorder, RECORDINGS_KEPT, REC_MARK, REC_PASSES, countScene, pageSwitches, recordedDispatch, recorderMarks,
  type RecorderDeps, type Recording, type SceneObject,
} from '../packages/renderer/src/dreamweave/perf/frameRecorder.js';
import { missileCourseOn } from '../packages/renderer/src/dreamweave/world/missileCourse.js';
import { spentMissilesOn } from '../packages/renderer/src/dreamweave/world/spentMissiles.js';
import { perfViewChatHandled, type PerfViewDeps } from '../packages/renderer/src/dreamweave/perf/scenarioCapture.js';
import { FRAME_PHASES, HandlerMeter, PHASE, FramePhaseTimer } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { WorldReporter } from '../packages/renderer/src/telemetry/WorldReporter.js';
import { frameSignals } from '../packages/renderer/src/dreamweave/frameSignals.js';
import { ItemType, ObjectDescriptionFlag, PhysicsState } from '../packages/shared/src/index.js';
import { CPU_PASS_NAMES, GpuPassTimer, type TimerGl } from '../packages/acgl2/src/gl/GpuPassTimer.js';
import { makeGpuPassHandle } from '../packages/renderer/src/dreamweave/acgl2/gpuPassHandle.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { frame as worldFrame, rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const SELF = 0x50000001;
const SECRETS = ['Zzyzxname', 'account_zz', 'whisper-zz', '98.51.100.7', '1342177281', '1342182400', '54321', '65432'];

function object(guid: number, dx: number, extra: Partial<SceneObject> & Record<string, unknown> = {}): SceneObject {
  return { guid, worldX: 54321 + dx, worldZ: 65432, itemType: ItemType.Creature, physicsState: 0, objectDescFlags: 0, petOwner: 0, ...extra };
}

/** A page with every dependency faked, and the state the recorder switches. */
function page() {
  const t = { ms: 1000 };
  const clock = (): number => t.ms;
  const phases = new FramePhaseTimer(clock, false);
  const stream = new HandlerMeter(clock);
  stream.enabled = false;
  const lines: string[] = [];
  const files: { name: string; text: string }[] = [];
  // acgl2's real pass timer and page handle over a fake context. A whole-frame query reads as the frame's number in ms; a pass query as what
  // the pass was given. A result is available three frames later. The same timer's brackets time the main thread.
  const gl = { now: 0, cost: null as number | null };
  const timer = new GpuPassTimer({
    QUERY_RESULT: 1, QUERY_RESULT_AVAILABLE: 2,
    getExtension: () => ({ TIME_ELAPSED_EXT: 3, GPU_DISJOINT_EXT: 4 }),
    createQuery: () => ({ at: 0, ms: 0 }),
    deleteQuery: () => {},
    beginQuery: (_target: number, q: { at: number; ms: number }) => { q.at = gl.now; q.ms = gl.cost ?? gl.now; },
    endQuery: () => {},
    getQueryParameter: (q: { at: number; ms: number }, p: number) => (p === 2 ? gl.now > q.at + 2 : q.ms * 1e6), // three frames late, as a driver can be
    getParameter: () => false,
  } as unknown as TimerGl);
  const gpu = makeGpuPassHandle(timer);
  const gpuState = () => { const s = timer.stats(); return { enabled: s.enabled, mode: s.mode, capacity: s.capacity }; };
  const particles = { particleClock: null as (() => number) | null, particlePrepMs: 0, gpuTimer: timer };
  const pass = (name: string, ms: number, gpuMs = 0): void => {
    gl.cost = gpuMs; timer.begin(name); gl.cost = null; t.ms += ms; timer.end();
  };
  const stats = { draws: 0, cullMs: 0, submitMs: 0 };
  const canvas = new EventTarget();
  const listeners = { n: 0 };
  const add = canvas.addEventListener.bind(canvas), remove = canvas.removeEventListener.bind(canvas);
  canvas.addEventListener = (...a: Parameters<typeof add>) => { listeners.n++; add(...a); };
  canvas.removeEventListener = (...a: Parameters<typeof remove>) => { listeners.n--; remove(...a); };
  const flags = { leaving: false, hidden: false, shadow: true, throwStats: false, chat: 100 };
  const objects: SceneObject[] = [
    object(SELF, 0, { objectDescFlags: ObjectDescriptionFlag.Player }),
    object(0x50001400, 10, { name: 'Zzyzxname', account: 'account_zz' }),
    object(0x50001401, 40),
    object(0x50001402, 200),
    object(0x50001403, 5, { objectDescFlags: ObjectDescriptionFlag.Player, name: 'Zzyzxname' }),
    object(0x50001404, 30, { petOwner: SELF }),
    object(0x50001405, 100, { physicsState: PhysicsState.Missile, itemType: ItemType.MissileWeapon }),
    object(0x50001406, 1, { wielderId: SELF }),
    object(0x50001407, 1, { outOfWorld: true }),
  ];
  // A world emitter stands where its parent frame is (its node stays at the origin); the last one has no frame and stands at its node.
  const emitter = (n: number, dx: number, visible: boolean, frozenBy?: string, framed = true) => ({
    system: { activeCount: n, anchorWorldPosition: () => (framed ? { x: 54321 + dx, z: 65432 } : null) },
    node: { position: framed ? { x: 0, z: 0 } : { x: 54321 + dx, z: 65432 }, visible, userData: frozenBy ? { frozenBy } : {} },
  });
  const emitters = [emitter(20, 3, true), emitter(7, 50, true, 'view'), emitter(100, 90, false, undefined, false)];
  const deps: RecorderDeps = {
    phases, streamMeter: stream,
    gpu: () => gpu,
    particles: () => particles,
    drawStats: () => { if (flags.throwStats) throw new Error('boom'); return stats; },
    shadowDrawn: () => flags.shadow,
    canvas: () => canvas,
    objects: () => objects,
    emitters: () => ({ forEachSystem: (v) => { for (const e of emitters) v(e.system, e.node); } }),
    viewer: () => ({ x: 54321, z: 65432, guid: SELF }),
    camera: () => ({ yaw: 0, pitchRad: -Math.PI / 18, distance: 6.5 }),
    chatLines: () => flags.chat,
    leaving: () => flags.leaving,
    hidden: () => flags.hidden,
    info: () => ({
      buildId: 'abc123', presetChosen: 'high', presetActive: 'medium', canvas: { width: 1920, height: 1080, cssWidth: 960, cssHeight: 540 }, dpr: 2,
      gpu: 'Test GPU', browser: 'Test Browser 1', shadowsEffect: true, switches: { crowdshapes: true, offcamerapose: false },
    }),
    print: (l) => lines.push(l),
    download: (name, text) => files.push({ name, text }),
    now: () => new Date('2026-12-27T12:00:00Z'),
    clock,
  };
  const recorder = new FrameRecorder(deps);
  const dispatch = recordedDispatch((_e: string) => { t.ms += 2; });

  /**
   * One frame at 20 ms intervals: 1 ms of nav, 6 ms of anim (2 moving, 3 posing), 9 ms of render (1 feed, 0.5 particles, 2 cull, 4 draw).
   * Between frames one message (2 ms) and one stream landing (1 ms).
   */
  let frameNo = 0;
  function frame(): void {
    const start = t.ms;
    gl.now++;
    timer.frameBegin();
    dispatch('message');
    stream.time('pack', () => { t.ms += 1; });
    phases.begin(t.ms);
    const workStart = t.ms;
    t.ms += 1; phases.mark(PHASE.nav);
    const move = recorderMarks.begin(); t.ms += 2; recorderMarks.end(REC_MARK.animMove, move);
    const pose = recorderMarks.begin(); t.ms += 3; recorderMarks.end(REC_MARK.animPose, pose);
    t.ms += 1; phases.mark(PHASE.anim);
    const feed = recorderMarks.begin(); t.ms += 1; recorderMarks.end(REC_MARK.renderFeed, feed);
    if (particles.particleClock) particles.particlePrepMs = 0.5;
    stats.draws = 500; stats.cullMs = 2; stats.submitMs = 4;
    // The passes, their world lists included (the 4 ms of submission in `stats` is inside opaque and alpha). Sky and post run twice.
    pass('shadow', 0.25, 0.1);
    pass('sky0', 0.125, 0.2);
    pass('opaque', 3.25, 1);
    pass('sky1', 0.125, 0.3);
    pass('alpha', 1.25, 0.4);
    pass('markers', 0.125, 0.05);
    pass('post.resolve', 0.125, 0.25);
    pass('post.composite', 0.125, 0.25);
    t.ms += 8 - 5.375; phases.mark(PHASE.render);
    frameNo++;
    // The GPU result of the frame before lands during this one.
    timer.frameEnd();
    recorder.frame(frameNo * 20, t.ms - workStart, true);
    t.ms = start + 20;
  }
  const frames = (n: number): void => { for (let i = 0; i < n; i++) frame(); };
  const restored = (): void => {
    expect(recorder.recording).toBe(false);
    expect(phases.enabled).toBe(false);
    expect(recorderMarks.on).toBe(false);
    expect(stream.tap).toBeNull();
    expect(particles.particleClock).toBeNull();
    expect(timer.cpuClock).toBeNull();
    expect(gpuState()).toEqual({ enabled: false, mode: 'passes', capacity: 8 });
    expect(timer.sink).toBeNull();
    expect([...phases.frameMs, ...phases.routineMs].every((v) => v === 0)).toBe(true);
    expect(listeners.n).toBe(0);
  };
  return { t, recorder, timer, gpu, pass, phases, stream, lines, files, gpuState, particles, stats, canvas, listeners, flags, frame, frames, restored, deps, dispatch };
}

afterEach(() => { recorderMarks.on = false; });

describe('/perfview record: routing and gate', () => {
  function route(over: Partial<PerfViewDeps> = {}) {
    const calls: unknown[] = [];
    const lines: string[] = [];
    const deps: PerfViewDeps = {
      isStaff: () => true, diagnosticsOn: () => false, read: () => null, now: () => new Date(0), download: () => {}, print: (l) => lines.push(l),
      recorder: () => ({ start: (label) => calls.push(['start', label]), downloadAll: () => calls.push(['all']) }),
      ...over,
    };
    return { calls, lines, say: (m: string) => perfViewChatHandled(m, deps) };
  }

  it('takes record, record <label> and recordings from staff', () => {
    const r = route();
    expect(r.say('/perfview record')).toBe(true);
    expect(r.say(' /PerfView Record facing-fight ')).toBe(true);
    expect(r.say('/perfview recordings')).toBe(true);
    expect(r.calls).toEqual([['start', undefined], ['start', 'facing-fight'], ['all']]);
    expect(r.lines).toEqual([]);
  });

  it('answers nothing to a player, and takes a ?diag=1 page', () => {
    const player = route({ isStaff: () => false });
    for (const m of ['/perfview record', '/perfview record a', '/perfview recordings']) expect(player.say(m)).toBe(false);
    expect(player.calls).toEqual([]);
    expect(player.lines).toEqual([]);
    const diag = route({ isStaff: () => false, diagnosticsOn: () => true });
    expect(diag.say('/perfview record')).toBe(true);
    expect(diag.calls).toEqual([['start', undefined]]);
  });

  it('refuses a bad label and extra words with a line', () => {
    const r = route();
    for (const m of ['/perfview record Facing', '/perfview record a b', '/perfview recordings x']) expect(r.say(m)).toBe(true);
    expect(r.calls).toEqual([]);
    expect(r.lines).toHaveLength(3);
    expect(r.lines[0]).toContain('bad label "Facing"');
    expect(r.lines[1]).toContain('/perfview record [label]');
  });
});

describe('/perfview record: the numbers', () => {
  it('records each frame by part and ends after 10 seconds with one line and one file', () => {
    const p = page();
    p.recorder.start('facing');
    expect(p.lines).toEqual(['Recording "facing" for 10 s. Keep facing the same way until the end line.']);
    p.recorder.start('other');
    expect(p.lines[1]).toBe('/perfview record: already recording "facing".');
    p.flags.chat = 100;
    p.frames(10);
    p.flags.chat = 107;
    p.frames(600);
    p.restored();
    expect(p.files).toHaveLength(1);
    expect(p.files[0].name).toBe('dwperf-facing-2026-12-27T12-00-00-000Z.json');
    const rec = JSON.parse(p.files[0].text) as Recording;
    const n = rec.summary.frames;
    expect(n).toBe(500); // the first frame only arms; 10 s of 20 ms frames follow
    expect(rec.endedBy).toBe('time');
    expect(rec.shadowFrames).toBe(n);
    expect(rec.seconds).toBe(10);
    const at = (name: string): (number | null)[] => { const c = rec.frames[name]; expect(c, name).toHaveLength(n); return c; };
    expect(at('atMs').slice(0, 3)).toEqual([0, 20, 40]);
    expect(new Set(at('intervalMs'))).toEqual(new Set([20]));
    expect(new Set(at('workMs'))).toEqual(new Set([16]));
    expect(new Set(at('netHandlerMs'))).toEqual(new Set([2]));
    expect(new Set(at('streamHandlerMs'))).toEqual(new Set([1]));
    expect(new Set(at('draws'))).toEqual(new Set([500]));
    expect(new Set(at('anim.move'))).toEqual(new Set([2]));
    expect(new Set(at('anim.pose'))).toEqual(new Set([3]));
    expect(new Set(at('render.feed'))).toEqual(new Set([1]));
    expect(new Set(at('render.particles'))).toEqual(new Set([0.5]));
    expect(new Set(at('render.cull'))).toEqual(new Set([2]));
    expect(new Set(at('render.draw'))).toEqual(new Set([4]));
    expect(new Set(at('phase.nav'))).toEqual(new Set([1]));
    expect(new Set(at('phase.anim'))).toEqual(new Set([6]));
    expect(new Set(at('phase.render'))).toEqual(new Set([9]));
    for (const name of FRAME_PHASES) at(`phase.${name}`);
    // Row i was drawn in timer frame i + 2 (the first only arms). Odd frames are whole-frame queries, read back as their own number; the
    // rest are per pass. Each lands on its own row, the last ones during the tail.
    expect(at('gpuMs')).toEqual(Array.from({ length: n }, (_, i) => ((i + 2) % 2 === 1 ? i + 2 : null)));
    expect(rec.summary.gpuPassFrames).toBe(n / 2);
    expect(rec.summary.gpuPasses).toEqual({ shadow: 0.1, sky: 0.5, opaque: 1, alpha: 0.4, markers: 0.05, post: 0.5 });
    for (const [name, v] of [['shadow', 0.25], ['sky', 0.25], ['opaque', 3.25], ['alpha', 1.25], ['markers', 0.125], ['post', 0.25]] as const) {
      expect(new Set(at(`render.${name}`)), name).toEqual(new Set([v]));
    }
    expect(rec.summary).toMatchObject({ fps: 50, maxFps: 62.5, workMs: 16, gpuMs: 252 });
    expect(rec.summary.parts).toMatchObject({
      nav: 1, 'anim.move': 2, 'anim.pose': 3, 'anim.other': 1, 'render.feed': 1, 'render.particles': 0.5, 'render.cull': 2,
      'render.shadow': 0.25, 'render.sky': 0.25, 'render.opaque': 3.25, 'render.alpha': 1.25, 'render.markers': 0.125, 'render.post': 0.25, 'render.other': 0.125,
    });
    expect(Object.values(rec.summary.parts).reduce((a, b) => a + b, 0)).toBeCloseTo(16, 6);
    expect(Object.keys(rec.summary.parts)).not.toContain('render.draw'); // a column only: the lists are counted once, in their passes
    expect(p.lines.at(-1)).toBe('Recorded "facing": 50 FPS, MaxFPS 63, work 16.0 ms, GPU 252.0 ms; largest (ms): render.opaque 3.3, anim.pose 3.0, anim.move 2.0, render.cull 2.0. /perfview recordings saves all.');
    // About twice a second.
    expect(rec.samples.length).toBeGreaterThanOrEqual(19);
    expect(rec.samples.length).toBeLessThanOrEqual(21);
    expect(rec.samples[1]).toMatchObject({ headingDeg: expect.any(Number), pitchDeg: -10, cameraDistance: 6.5, messages: 25, chatLines: 7 });
    expect(rec.samples[2]).toMatchObject({ messages: 25, chatLines: 0 });
    expect(rec.tabHidden).toBe(false);
  });

  it('counts what is around the player within 25 m, 60 m and in all', () => {
    const p = page();
    const c = countScene(p.deps.objects(), p.deps.emitters(), p.deps.viewer());
    expect(c.creatures).toEqual([1, 2, 3]);
    expect(c.players).toEqual([1, 1, 1]);
    expect(c.pets).toEqual([0, 1, 1]);
    expect(c.projectiles).toEqual([0, 0, 1]);
    expect(c.emitters).toEqual([1, 2, 3]);
    expect(c.emittersDrawing).toEqual([1, 1, 1]);
    expect(c.emittersFrozen).toEqual([0, 1, 1]);
    expect(c.particles).toEqual([20, 27, 127]);
  });

  it('notes a hidden tab, ignores background beats as frames and writes null without a GPU timer', () => {
    const p = page();
    p.deps.gpu = () => null;
    p.recorder.start('hid');
    p.frames(3);
    p.flags.hidden = true;
    p.recorder.frame(undefined, 5, false);
    p.flags.hidden = false;
    p.frames(2);
    p.recorder.stop('time');
    const rec = p.recorder.recordings[0];
    expect(rec.summary.frames).toBe(4);
    expect(rec.tabHidden).toBe(true);
    expect(rec.summary.gpuMs).toBeNull();
    expect(rec.frames.gpuMs).toEqual([null, null, null, null]);
    expect(p.lines.at(-1)).toContain('GPU n/a');
  });

  it('keeps the last 10 and saves them all from one command', () => {
    const p = page();
    p.recorder.downloadAll();
    expect(p.lines.at(-1)).toContain('nothing recorded');
    for (let i = 0; i < RECORDINGS_KEPT + 2; i++) { p.recorder.start(undefined); p.frames(3); p.recorder.stop('time'); }
    p.files.length = 0;
    p.recorder.downloadAll();
    expect(p.files).toHaveLength(1);
    const set = JSON.parse(p.files[0].text) as { format: string; recordings: Recording[] };
    expect(set.format).toBe('dwperf-set-1');
    expect(set.recordings).toHaveLength(10);
    expect(set.recordings[0].label).toBe('rec3');
  });
});

describe('/perfview record: the switches it stores', () => {
  it('names the projectile switches', () => {
    expect(pageSwitches().missilecourse).toBe(missileCourseOn());
    expect(pageSwitches().spentmissiles).toBe(spentMissilesOn());
  });
});

describe('/perfview record: everything goes back', () => {
  const running = () => {
    const p = page();
    p.recorder.start('r');
    p.frames(5);
    expect(p.phases.enabled).toBe(true);
    expect(recorderMarks.on).toBe(true);
    expect(p.stream.tap).not.toBeNull();
    expect(p.particles.particleClock).not.toBeNull();
    expect(p.timer.cpuClock).not.toBeNull();
    expect(p.gpuState()).toEqual({ enabled: true, mode: 'alternate', capacity: 16 });
    expect(p.listeners.n).toBe(1);
    return p;
  };

  it('after a normal end', () => {
    const p = running();
    p.frames(600);
    p.restored();
    expect(p.stream.enabled).toBe(false);
  });

  it('with the GPU timer already on, which it stays', () => {
    const p = page();
    p.gpu.enable(true, { mode: 'passes', capacity: 32 });
    p.recorder.start('r');
    p.frames(5);
    p.recorder.stop('time');
    expect(p.gpuState()).toEqual({ enabled: true, mode: 'passes', capacity: 32 });
  });

  it('with no mark or pass time of a beat that drew nothing left in the next row', () => {
    const p = page();
    p.recorder.start('beat');
    p.frames(3);
    const t0 = recorderMarks.begin(); p.t.ms += 4; recorderMarks.end(REC_MARK.animMove, t0);
    p.pass('opaque', 4);
    p.particles.particlePrepMs = 4;
    p.recorder.frame(undefined, 5, false);
    p.frames(2);
    p.recorder.stop('time');
    const f = p.recorder.recordings[0].frames;
    expect(Math.max(...(f['anim.move'] as number[]))).toBe(2);
    expect(Math.max(...(f['render.opaque'] as number[]))).toBe(3.25);
    expect(Math.max(...(f['render.particles'] as number[]))).toBe(0.5);
  });

  it('with one sample after a stall', () => {
    const p = page();
    p.recorder.start('stall');
    p.frames(2);
    p.t.ms += 2000;
    p.frames(10);
    p.recorder.stop('time');
    expect(p.recorder.recordings[0].samples).toHaveLength(2);
  });

  it('after a teleport, keeping the part recorded', () => {
    const p = running();
    p.flags.leaving = true;
    p.frame();
    p.restored();
    expect(p.files).toHaveLength(1);
    expect(p.lines.at(-1)).toContain('(cut short: teleport)');
    p.recorder.start('again');
    expect(p.lines.at(-1)).toContain('not during a teleport');
  });

  it('on a relog, keeping it without a download', () => {
    const p = running();
    p.recorder.stop('left the world');
    p.restored();
    expect(p.files).toHaveLength(0);
    expect(p.recorder.recordings).toHaveLength(1);
    expect(() => p.recorder.stop('left the world')).not.toThrow();
  });

  it('on a lost WebGL context', () => {
    const p = running();
    p.canvas.dispatchEvent(new Event('webglcontextlost'));
    p.restored();
    expect(p.lines.at(-1)).toContain('lost WebGL context');
  });

  it('after an error inside it: one line, nothing thrown into the frame', () => {
    const p = running();
    p.flags.throwStats = true;
    const before = p.lines.length;
    expect(() => p.frame()).not.toThrow();
    p.restored();
    expect(p.lines.slice(before)).toEqual(['/perfview record: stopped on an error (boom).']);
    expect(p.files).toHaveLength(0);
  });

  it('gives a message error to the caller unchanged while recording, and counts its time', () => {
    const p = running();
    const bad = recordedDispatch(() => { p.t.ms += 5; throw new Error('handler'); });
    expect(() => bad(0)).toThrow('handler');
    p.frames(1);
    p.recorder.stop('time');
    expect(p.recorder.recordings[0].frames.netHandlerMs.at(-1)).toBe(7); // 5 here and the frame's own 2
  });
});

describe('/perfview record: cost', () => {
  it('a recorded frame allocates nothing, and off is free', () => {
    const p = page();
    p.deps.gpu = () => null;
    const control = positiveControl();
    expect(control.bytesPerFrame).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    p.recorder.start('alloc');
    p.frames(3);
    const run = (p.recorder as unknown as { run: { rows: number } }).run;
    const times = new Float64Array([100.5, 16.25]);
    const on = allocPerFrame(() => {
      run.rows = 1; // stay inside the arrays; the clock stands still, so no sample and no end
      const t0 = recorderMarks.begin();
      recorderMarks.end(REC_MARK.animMove, t0);
      p.recorder.frame(times[0], times[1], true);
    });
    expect(p.recorder.recording).toBe(true);
    p.recorder.stop('left the world');
    expect(on.bytesPerFrame, describeAlloc(on)).toBeLessThan(8);
    let n = 0;
    const tapped = recordedDispatch((_e: number) => { n++; });
    const off = allocPerFrame(() => {
      const t0 = recorderMarks.begin();
      recorderMarks.end(REC_MARK.animPose, t0);
      tapped(1);
      p.recorder.frame(times[0], times[1], true);
    });
    expect(n).toBeGreaterThan(0);
    expect(off.bytesPerFrame, describeAlloc(off)).toBeLessThan(2);
  }, 60_000);

  it('off reads no clock', () => {
    let reads = 0;
    const clock = recorderMarks.clock;
    recorderMarks.clock = () => { reads++; return 0; };
    try {
      recorderMarks.end(REC_MARK.animMove, recorderMarks.begin());
      recordedDispatch(() => {})(1);
      const meter = new HandlerMeter(() => { reads++; return 0; });
      meter.enabled = false;
      meter.time('x', () => {});
      expect(reads).toBe(0);
    } finally { recorderMarks.clock = clock; }
  });
});

describe('/perfview record: the pass brackets', () => {
  const noGl = { getExtension: () => null } as unknown as TimerGl;
  function timed() {
    let ms = 0, reads = 0;
    const timer = new GpuPassTimer(noGl);
    const clock = (): number => { reads++; return ms; };
    const pass = (name: string, took: number): void => { timer.begin(name); ms += took; timer.end(); };
    return { timer, clock, pass, reads: () => reads, advance: (d: number) => { ms += d; } };
  }

  it('the recorder reads the groups in acgl2 order', () => {
    expect([...REC_PASSES]).toEqual([...CPU_PASS_NAMES]);
  });

  it('adds a pass run twice, puts both sky passes and every post pass together, and counts a nested one in the outer', () => {
    const h = timed();
    h.timer.setCpuClock(h.clock);
    h.pass('opaque', 2); h.pass('opaque', 3);
    h.pass('sky0', 1); h.pass('sky1', 4);
    h.pass('post.fxaa', 1); h.pass('post.composite', 2);
    h.timer.begin('alpha'); h.advance(1); h.pass('markers', 5); h.advance(1); h.timer.end();
    h.pass('unknown', 7);
    expect([...h.timer.cpuMs]).toEqual([0, 5, 5, 7, 0, 3]);
    h.timer.end(); // an end with no begin is ignored
    h.pass('shadow', 2);
    expect(h.timer.cpuMs[0]).toBe(2);
  });

  it('clearing forgets an open bracket and the sums, and off reads no clock', () => {
    const h = timed();
    h.timer.setCpuClock(h.clock);
    h.pass('opaque', 2);
    h.timer.begin('alpha');
    h.timer.setCpuClock(null);
    expect([...h.timer.cpuMs]).toEqual([0, 0, 0, 0, 0, 0]);
    const reads = h.reads();
    h.pass('opaque', 2);
    h.timer.end();
    expect(h.reads()).toBe(reads);
    h.timer.setCpuClock(h.clock);
    h.pass('shadow', 3);
    expect(h.timer.cpuMs[0]).toBe(3);
  });

  it('a bracket allocates nothing, timed or not', () => {
    const timer = new GpuPassTimer(noGl);
    const step = (): void => {
      timer.begin('opaque'); timer.end(); timer.begin('sky1'); timer.end(); timer.begin('post.composite'); timer.end();
    };
    const off = allocPerFrame(step);
    expect(off.bytesPerFrame, describeAlloc(off)).toBeLessThan(2);
    let n = 0;
    timer.setCpuClock(() => ++n);
    const on = allocPerFrame(step);
    expect(n).toBeGreaterThan(0);
    expect(on.bytesPerFrame, describeAlloc(on)).toBeLessThan(2);
  }, 60_000);
});

describe('/perfview record: the hooks in the real code', () => {
  it('updateAnimations marks the remote bodies\' move and every pose', () => {
    let ms = 0;
    const clock = recorderMarks.clock;
    recorderMarks.clock = () => ms;
    recorderMarks.ms.fill(0);
    recorderMarks.on = true;
    try {
      const som = new ServerObjectManager({} as never, {} as never);
      const priv = som as unknown as {
        objects: Map<number, unknown>; animatedObjects: Map<number, unknown>;
        syncRemoteSequence: unknown; syncBodyToMesh: unknown; appliedMotionState: unknown; publishWantedPartFrames: unknown;
      };
      // One body in a cell with a motion table, and one posed entity with no object (the catch-all loop).
      priv.objects.set(7, { guid: 7, record: { geometry: true }, physicsState: 0, wielderId: 0, itemType: 0x80, physics: { inCell: true, update: () => { ms += 2; } } });
      priv.animatedObjects.set(7, { motionManager: { activeMotionTable: null, currentStyleId: 0, animationPlayer: undefined }, update: () => { ms += 3; } });
      priv.animatedObjects.set(8, { update: () => { ms += 4; } });
      priv.syncRemoteSequence = () => ({ physics: () => ({ velocity: null, omega: null }) });
      priv.syncBodyToMesh = () => { ms += 1; };
      priv.publishWantedPartFrames = () => {};
      som.updateAnimations(0.016);
      expect(recorderMarks.ms[REC_MARK.animMove]).toBe(3);
      expect(recorderMarks.ms[REC_MARK.animPose]).toBe(7);
    } finally { recorderMarks.on = false; recorderMarks.clock = clock; recorderMarks.ms.fill(0); }
  });

  it('acgl2\'s beginFrame times the world particles only while a particle clock is set', () => {
    const r = rig();
    r.a.beginFrame(worldFrame([0, 0, 0]));
    expect(r.a.particlePrepMs).toBe(0);
    let ms = 0;
    r.a.particleClock = () => (ms += 4);
    r.a.beginFrame(worldFrame([0, 0, 0]));
    expect(r.a.particlePrepMs).toBe(4);
  });
});

describe('/perfview record: what a player page sends is unchanged', () => {
  /** One light (player page) first_minute body from 30 frames, with or without a recording over them. */
  function firstMinute(record: boolean): { body: string; net: number; stream: number } {
    const p = page();
    const sent: string[] = [];
    let now = 0;
    const reporter = new WorldReporter({
      endpoint: 'https://relay.invalid/client-preworld', build: 'b', trace: 'trace-1', era: () => 'eor', server: () => null, light: true,
      allowed: () => true, send: (_u, body) => { sent.push(String(body)); return undefined; }, now: () => now,
    });
    const net = new HandlerMeter(() => p.t.ms);
    net.enabled = false;
    reporter.setHandlerMeters(net, p.stream);
    reporter.enteredWorld();
    if (record) p.recorder.start('during');
    for (let i = 0; i < 30; i++) {
      p.frame();
      now += 20;
      frameSignals({ world: reporter, dynamicResolution: null, slowPrompt: null }, {
        now, workMs: 16, worldShown: true, worldDrawn: true, phases: p.phases.frameMs, routineParts: p.phases.routineMs,
      });
    }
    if (record) { expect(p.phases.frameMs[PHASE.render]).toBeGreaterThan(0); p.recorder.stop('time'); }
    now = 61_000;
    reporter.tick();
    return { body: sent.join('\n'), net: net.totalMs, stream: p.stream.totalMs };
  }

  it('the light first_minute event is byte for byte the same', () => {
    const without = firstMinute(false), during = firstMinute(true);
    expect(without.body).toContain('first_minute');
    const noId = (b: string): string => b.replace(/"eid":"[0-9a-f]+"/, '"eid":""'); // drawn per event
    expect(noId(during.body)).toBe(noId(without.body));
  });

  it('the stream meter totals stay empty while its time is heard', () => {
    const during = firstMinute(true);
    expect(during.stream).toBe(0);
    expect(during.net).toBe(0);
    const heard: number[] = [];
    const meter = new HandlerMeter((() => { let t = 0; return () => (t += 3); })());
    meter.tap = (ms) => heard.push(ms);
    meter.time('a', () => {});
    expect([heard, meter.totalMs, meter.calls]).toEqual([[3], 3, 1]); // enabled: both
    meter.enabled = false;
    meter.time('a', () => {});
    expect([heard, meter.totalMs, meter.calls]).toEqual([[3, 3], 3, 1]);
  });
});

describe('/perfview record: nothing personal in the file', () => {
  it('holds no name, guid, account, chat text, position or address', () => {
    const p = page();
    p.recorder.start('clean');
    p.dispatch('whisper-zz 98.51.100.7');
    p.frames(600);
    const text = p.files[0].text;
    const rec = JSON.parse(text) as Recording;
    expect(rec.samples.length).toBeGreaterThan(10);
    expect(rec.samples[0].creatures[2]).toBeGreaterThan(0);
    for (const s of SECRETS) expect(text, s).not.toContain(s);
    expect(Object.keys(rec).sort()).toEqual(['date', 'endedBy', 'format', 'frames', 'info', 'label', 'samples', 'seconds', 'shadowFrames', 'summary', 'tabHidden']);
    expect(Object.keys(rec.samples[0]).sort()).toEqual([
      'atSec', 'cameraDistance', 'chatLines', 'creatures', 'emitters', 'emittersDrawing', 'emittersFrozen', 'headingDeg', 'messages',
      'particles', 'pets', 'pitchDeg', 'players', 'projectiles',
    ]);
  });
});
