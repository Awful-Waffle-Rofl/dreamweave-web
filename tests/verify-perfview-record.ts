/**
 * `/perfview record` (packages/renderer/src/dreamweave/perf/frameRecorder.ts): the command's routing and gate, the numbers of a scripted
 * run of frames, that everything switched on is switched back, that the frame path allocates nothing, that a player page's first_minute
 * event is the same with and without a recording, and that the file holds nothing personal. Every clock is a variable.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  FrameRecorder, RECORDINGS_KEPT, REC_MARK, REC_PASSES, countScene, recordedDispatch, recorderMarks,
  type RecorderDeps, type RecorderGpu, type Recording, type SceneObject,
} from '../packages/renderer/src/dreamweave/perf/frameRecorder.js';
import { perfViewChatHandled, type PerfViewDeps } from '../packages/renderer/src/dreamweave/perf/scenarioCapture.js';
import { FRAME_PHASES, HandlerMeter, PHASE, FramePhaseTimer } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { WorldReporter } from '../packages/renderer/src/telemetry/WorldReporter.js';
import { frameSignals } from '../packages/renderer/src/dreamweave/frameSignals.js';
import { ItemType, ObjectDescriptionFlag, PhysicsState } from '../packages/shared/src/index.js';
import { CPU_PASS_NAMES, GpuPassTimer, type TimerGl } from '../packages/acgl2/src/gl/GpuPassTimer.js';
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
  const gpuState = { enabled: false, mode: 'passes' as 'passes' | 'frame' | 'alternate', capacity: 8 };
  const gpuRec = { frame: 0, frameMs: null as number | null, ms: {} as Record<string, number> };
  const gpu: RecorderGpu = {
    enable(on, o) { gpuState.enabled = on; if (o?.mode) gpuState.mode = o.mode; if (o?.capacity) gpuState.capacity = o.capacity; return on; },
    latest: () => (gpuRec.frame ? gpuRec : null),
    stats: () => ({ ...gpuState }),
  };
  // acgl2's real pass timer, on a context without the GPU extension: its brackets still time the main thread.
  const timer = new GpuPassTimer({ getExtension: () => null } as unknown as TimerGl);
  const particles = { particleClock: null as (() => number) | null, particlePrepMs: 0, gpuTimer: timer };
  const pass = (name: string, ms: number, submit = 0): void => { timer.begin(name); t.ms += ms; if (submit) timer.cpuExclude(submit); timer.end(); };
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
    // The passes: 3 of opaque's and 1 of alpha's bracket are the submission reported as render.draw. Sky and post run twice.
    pass('shadow', 0.25);
    pass('sky0', 0.125);
    pass('opaque', 3.25, 3);
    pass('sky1', 0.125);
    pass('alpha', 1.25, 1);
    pass('markers', 0.125);
    pass('post.resolve', 0.125);
    pass('post.composite', 0.125);
    t.ms += 8 - 5.375; phases.mark(PHASE.render);
    frameNo++;
    // The GPU result of the frame before lands during this one.
    // Odd GPU frames are whole-frame queries, even ones per pass (the timer's `alternate` mode).
    if (frameNo > 1) {
      gpuRec.frame = frameNo - 1;
      const whole = gpuRec.frame % 2 === 1;
      gpuRec.frameMs = whole ? 3 : null;
      gpuRec.ms = whole ? {} : { shadow: 0.1, sky0: 0.2, sky1: 0.3, opaque: 1, alpha: 0.4, markers: 0.05, 'post.fxaa': 0.25, 'post.composite': 0.25, other: 9 };
    }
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
    expect(gpuState).toEqual({ enabled: false, mode: 'passes', capacity: 8 });
    expect(listeners.n).toBe(0);
  };
  return { t, recorder, timer, pass, phases, stream, lines, files, gpuState, particles, stats, canvas, listeners, flags, frame, frames, restored, deps, dispatch };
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
    // The whole-frame GPU reading lands on every other frame; the rest are the per-pass ones.
    expect(Math.abs(at('gpuMs').filter((v) => v === 3).length - n / 2)).toBeLessThanOrEqual(1);
    // Results still land in the 8 tail frames after the last recorded one, so the per-pass count can run up to 4 past half.
    expect(rec.summary.gpuPassFrames).toBeGreaterThanOrEqual(n / 2 - 1);
    expect(rec.summary.gpuPassFrames).toBeLessThanOrEqual(n / 2 + 4);
    expect(rec.summary.gpuPasses).toEqual({ shadow: 0.1, sky: 0.5, opaque: 1, alpha: 0.4, markers: 0.05, post: 0.5 });
    for (const [name, v] of [['shadow', 0.25], ['sky', 0.25], ['opaque', 0.25], ['alpha', 0.25], ['markers', 0.125], ['post', 0.25]] as const) {
      expect(new Set(at(`render.${name}`)), name).toEqual(new Set([v]));
    }
    expect(rec.summary).toMatchObject({ fps: 50, maxFps: 62.5, workMs: 16, gpuMs: 3 });
    expect(rec.summary.parts).toMatchObject({
      nav: 1, 'anim.move': 2, 'anim.pose': 3, 'anim.other': 1, 'render.feed': 1, 'render.particles': 0.5, 'render.cull': 2, 'render.draw': 4,
      'render.shadow': 0.25, 'render.sky': 0.25, 'render.opaque': 0.25, 'render.alpha': 0.25, 'render.markers': 0.125, 'render.post': 0.25, 'render.other': 0.125,
    });
    expect(Object.values(rec.summary.parts).reduce((a, b) => a + b, 0)).toBeCloseTo(16, 6);
    expect(p.lines.at(-1)).toBe('Recorded "facing": 50 FPS, MaxFPS 63, work 16.0 ms, GPU 3.0 ms; largest (ms): render.draw 4.0, anim.pose 3.0, anim.move 2.0, render.cull 2.0. /perfview recordings saves all.');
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
    expect(p.gpuState).toEqual({ enabled: true, mode: 'alternate', capacity: 16 });
    expect(p.listeners.n).toBe(1);
    return p;
  };

  it('after a normal end', () => {
    const p = running();
    p.frames(600);
    p.restored();
    expect(p.stream.enabled).toBe(false);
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

  it('gives a message error to the caller unchanged while recording', () => {
    const p = running();
    const bad = recordedDispatch(() => { throw new Error('handler'); });
    expect(() => bad(0)).toThrow('handler');
    p.recorder.stop('time');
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
    h.timer.cpuExclude(100); // outside a bracket: nothing to take it from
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
