/**
 * The `@framerate` meter's MaxFPS GPU (packages/renderer/src/dreamweave/perf/gpuMeter.ts): when it takes and gives back acgl2's
 * GPU timer (for the display, and for the card watch behind the slow prompt), and the number it makes. Driven against a fake page handle, the real FrameRecorder (deferral while it records) and
 * the real GpuPassTimer over a fake query context.
 */
import { describe, expect, it } from 'vitest';
import { GpuMeter, GPU_METER_SAMPLES, GPU_METER_STALE_UPDATES } from '../packages/renderer/src/dreamweave/perf/gpuMeter.js';
import { CardWatch, cardFrame } from '../packages/renderer/src/dreamweave/perf/cardWatch.js';
import { makeGpuPassHandle } from '../packages/renderer/src/dreamweave/acgl2/gpuPassHandle.js';
import { FrameRecorder, type RecorderDeps } from '../packages/renderer/src/dreamweave/perf/frameRecorder.js';
import { FramePhaseTimer, HandlerMeter } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { GpuPassTimer, type GpuPassRecord, type GpuTimerMode, type GpuTimerStats, type TimerGl } from '../packages/acgl2/src/gl/GpuPassTimer.js';

/** A page handle that records what it was asked. `record(ms)` lands the next frame's record. */
function fake(o: { available?: boolean } = {}) {
  const state = { enabled: false, mode: 'passes' as GpuTimerMode, capacity: 8 };
  const calls: string[] = [];
  let last: GpuPassRecord | null = null;
  let frame = 0;
  let throws = false;
  let available = o.available ?? true;
  const handle = {
    enable(on: boolean, opt?: { mode?: GpuTimerMode; capacity?: number }): boolean {
      calls.push(`enable:${on}`);
      if (opt?.mode !== undefined) state.mode = opt.mode;
      if (opt?.capacity !== undefined) state.capacity = opt.capacity;
      state.enabled = on && available;
      return state.enabled;
    },
    latest(): GpuPassRecord | null { calls.push('latest'); if (throws) throw new Error('boom'); return last; },
    drain(): GpuPassRecord[] { calls.push('drain'); return []; },
    stats(): GpuTimerStats { calls.push('stats'); return { ...state } as unknown as GpuTimerStats; },
    setSink(): void { calls.push('setSink'); },
    hostFrame(): number { return frame; },
  };
  const record = (ms: number | null): void => {
    last = { frame: ++frame, kind: ms === null ? 'passes' : 'frame', ms: {}, sumMs: 0, frameMs: ms };
  };
  return { handle, state, calls, record, fail: () => { throws = true; }, lose: () => { available = false; state.enabled = false; }, count: (c: string) => calls.filter((x) => x === c).length };
}

/** `n` shown frames, a record of `ms` landing before each. */
function feed(m: GpuMeter, g: ReturnType<typeof fake>, ms: number | null, n: number): void {
  for (let i = 0; i < n; i++) { g.record(ms); m.update(true, g.handle, false); }
}

describe('GpuMeter', () => {
  it('(a) hidden and not owning: no call at all', () => {
    const m = new GpuMeter(), g = fake();
    for (let i = 0; i < 5; i++) m.update(false, g.handle, false);
    expect(g.calls).toEqual([]);
  });

  it('(b) shown with the timer off: takes it once, in frame mode', () => {
    const m = new GpuMeter(), g = fake();
    m.update(true, g.handle, false);
    m.update(true, g.handle, false);
    expect(g.count('enable:true')).toBe(1);
    expect(g.state).toMatchObject({ enabled: true, mode: 'frame' });
    expect(m.reading).toBe('waiting');
  });

  it('(b) a timer someone else turned on is only read, shown or hidden', () => {
    const m = new GpuMeter(), g = fake();
    g.state.enabled = true;
    g.state.mode = 'alternate';
    feed(m, g, 5, 3);
    expect(m.reading).toBeCloseTo(200, 2);
    m.update(false, g.handle, false);
    expect(g.count('enable:true') + g.count('enable:false') + g.count('drain')).toBe(0);
    expect(g.state).toMatchObject({ enabled: true, mode: 'alternate' });
  });

  it('(c) reads with latest, never drain; each record counts once; a per-pass record is skipped, not 0', () => {
    const m = new GpuMeter(), g = fake();
    m.update(true, g.handle, false);
    g.record(4);
    for (let i = 0; i < 5; i++) m.update(true, g.handle, false); // the same record five times
    g.record(8);
    m.update(true, g.handle, false);
    expect(m.reading).toBeCloseTo(2 / 0.012, 2);
    feed(m, g, null, 3);
    expect(m.reading).toBeCloseTo(2 / 0.012, 2);
    expect(g.count('drain')).toBe(0);
  });

  it('(d) averages the last 20 whole-frame records, dividing by the number recorded', () => {
    const m = new GpuMeter(), g = fake();
    m.update(true, g.handle, false); // takes the timer
    feed(m, g, 100, 1);
    expect(m.reading).toBeCloseTo(10, 3);
    feed(m, g, 4, GPU_METER_SAMPLES - 1);
    expect(m.reading).toBeCloseTo(20 / (0.1 + 19 * 0.004), 2);
    feed(m, g, 4, 1);
    expect(m.reading).toBeCloseTo(250, 2);
  });

  it('(d) a sum at or below the epsilon reads 0', () => {
    const m = new GpuMeter(), g = fake();
    feed(m, g, 0.1, 2);
    expect(m.reading).toBe(0);
  });

  it('(e) hidden while owning: disables, drains once, forgets the samples and the old record', () => {
    const m = new GpuMeter(), g = fake();
    feed(m, g, 4, 3);
    for (let i = 0; i < 4; i++) m.update(false, g.handle, false);
    expect(g.count('enable:false')).toBe(1);
    expect(g.count('drain')).toBe(1);
    expect(g.state).toMatchObject({ enabled: false, mode: 'passes' });
    expect(m.reading).toBe('waiting');
    m.update(true, g.handle, false); // the handle still holds the last record from before
    expect(m.reading).toBe('waiting');
  });

  it('(g) enable refused: unsupported, asked once, asked again after a hide or a new handle', () => {
    const m = new GpuMeter(), g = fake({ available: false });
    for (let i = 0; i < 5; i++) m.update(true, g.handle, false);
    expect(m.reading).toBe('unsupported');
    expect(g.count('enable:true')).toBe(1);
    m.update(false, g.handle, false);
    m.update(true, g.handle, false);
    expect(g.count('enable:true')).toBe(2);
    const h = fake();
    m.update(true, h.handle, false);
    expect(h.count('enable:true')).toBe(1);
    expect(m.reading).toBe('waiting');
  });

  it('(g) no handle yet is waiting, not unsupported', () => {
    const m = new GpuMeter(), g = fake();
    m.update(true, undefined, false);
    expect(m.reading).toBe('waiting');
    m.update(true, g.handle, false); // the handle arrives: taken
    feed(m, g, 4, 1);
    expect(m.reading).toBeCloseTo(250, 2);
  });

  it('(h) 120 updates with no new whole-frame record drop the old number', () => {
    const m = new GpuMeter(), g = fake();
    feed(m, g, 4, 3);
    for (let i = 0; i < GPU_METER_STALE_UPDATES - 1; i++) m.update(true, g.handle, false);
    expect(m.reading).toBeCloseTo(250, 2);
    m.update(true, g.handle, false);
    expect(m.reading).toBe('waiting');
    feed(m, g, 8, 1);
    expect(m.reading).toBeCloseTo(125, 2);
  });

  it('(h) a long portal (timer on, no frames timed) stays waiting and is not taken again', () => {
    const m = new GpuMeter(), g = fake();
    feed(m, g, 4, 3);
    const asked = g.count('stats');
    for (let i = 0; i < 5 * GPU_METER_STALE_UPDATES; i++) m.update(true, g.handle, false);
    expect(m.reading).toBe('waiting');
    expect(g.count('enable:true')).toBe(1);
    expect(g.count('enable:false')).toBe(0);
    expect(g.count('stats') - asked).toBe(5); // once per stale point, not once per frame
  });

  it('a timer switched off under the meter is taken again at the stale point', () => {
    const m = new GpuMeter(), g = fake();
    feed(m, g, 4, 3);
    g.state.enabled = false; // a perf tool's enable(false)
    for (let i = 0; i < GPU_METER_STALE_UPDATES - 1; i++) m.update(true, g.handle, false);
    expect(g.count('enable:true')).toBe(1);
    m.update(true, g.handle, false); // the stale point drops ownership
    m.update(true, g.handle, false);
    expect(g.count('enable:true')).toBe(2);
    expect(g.state.enabled).toBe(true);
    feed(m, g, 8, 1);
    expect(m.reading).toBeCloseTo(125, 2);
  });

  it('a timer switched off under the meter that cannot come back reads unsupported', () => {
    const m = new GpuMeter(), g = fake();
    feed(m, g, 4, 3);
    g.lose();
    for (let i = 0; i <= GPU_METER_STALE_UPDATES; i++) m.update(true, g.handle, false);
    expect(m.reading).toBe('unsupported');
    expect(g.count('enable:true')).toBe(2);
  });

  it('a timer found off at the stale point during a recording is left until the recording ends', () => {
    const m = new GpuMeter(), g = fake();
    feed(m, g, 4, 3);
    g.state.enabled = false;
    for (let i = 0; i < 2 * GPU_METER_STALE_UPDATES; i++) m.update(true, g.handle, true);
    expect(g.count('enable:true')).toBe(1);
    g.state.enabled = true; // the recorder puts back what it saved: the meter still owns the timer, so hiding turns it off
    m.update(false, g.handle, false);
    expect(g.state.enabled).toBe(false);
  });

  it('(i) once owning, a frame does not call stats', () => {
    const m = new GpuMeter(), g = fake();
    feed(m, g, 4, 1);
    const before = g.count('stats');
    feed(m, g, 4, 50);
    expect(g.count('stats')).toBe(before);
  });

  it('(j) a throwing handle leaves the frame alone and reads unsupported; hiding still gives the timer back', () => {
    const m = new GpuMeter(), g = fake();
    feed(m, g, 4, 2);
    g.fail();
    expect(() => m.update(true, g.handle, false)).not.toThrow();
    expect(m.reading).toBe('unsupported');
    m.update(false, g.handle, false);
    expect(g.state.enabled).toBe(false);
  });

  it('(k) a new handle: the old one is given back, the new one taken, the samples start over', () => {
    const m = new GpuMeter(), g = fake(), h = fake();
    feed(m, g, 4, 3);
    m.update(true, h.handle, false);
    expect(g.state.enabled).toBe(false);
    expect(h.state.enabled).toBe(true);
    expect(m.reading).toBe('waiting');
    feed(m, h, 8, 1);
    expect(m.reading).toBeCloseTo(125, 2);
  });
});

/** The real recorder over the fake handle: only what `start` and `stop` touch matters here. */
function recorder(gpu: NonNullable<ReturnType<RecorderDeps['gpu']>>): FrameRecorder {
  const clock = (): number => 0;
  const deps: RecorderDeps = {
    phases: new FramePhaseTimer(clock, false), streamMeter: new HandlerMeter(clock),
    gpu: () => gpu,
    particles: () => null, drawStats: () => undefined, shadowDrawn: () => false, canvas: () => undefined,
    objects: () => [], emitters: () => ({ forEachSystem: () => {} }),
    viewer: () => ({ x: 0, z: 0, guid: 1 }), camera: () => ({ yaw: 0, pitchRad: 0, distance: 1 }),
    chatLines: () => 0, leaving: () => false, hidden: () => false,
    info: () => ({} as ReturnType<RecorderDeps['info']>),
    print: () => {}, download: () => {}, now: () => new Date(0), clock,
  };
  return new FrameRecorder(deps);
}

describe('GpuMeter (f) while /perfview record runs', () => {
  it('owning, hidden mid-recording: left alone until the recording ends, then switched off', () => {
    const m = new GpuMeter(), g = fake();
    const r = recorder(g.handle);
    m.update(true, g.handle, r.recording);
    r.start('a');
    expect(r.recording).toBe(true);
    m.update(false, g.handle, r.recording);
    expect(g.state.enabled).toBe(true);
    expect(g.count('drain')).toBe(0);
    r.stop('test'); // the recorder puts back what it found: ON
    expect(g.state.enabled).toBe(true);
    m.update(false, g.handle, r.recording);
    expect(g.state.enabled).toBe(false);
  });

  it('shown mid-recording: not taken until the recording ends, then enabled', () => {
    const m = new GpuMeter(), g = fake();
    const r = recorder(g.handle);
    r.start('a');
    const asks = g.count('enable:true');
    m.update(true, g.handle, r.recording);
    m.update(true, g.handle, r.recording);
    expect(g.count('enable:true')).toBe(asks);
    r.stop('test'); // back to OFF
    expect(g.state.enabled).toBe(false);
    m.update(true, g.handle, r.recording);
    expect(g.state).toMatchObject({ enabled: true, mode: 'frame' });
    m.update(false, g.handle, r.recording);
    expect(g.state.enabled).toBe(false); // it was the meter's own
  });

  it('a timer that is off while a recording runs is not taken', () => {
    const m = new GpuMeter(), g = fake();
    m.update(true, g.handle, true);
    expect(g.count('enable:true')).toBe(0);
  });
});

describe('GpuMeter over the real GpuPassTimer', () => {
  it('a refused take (lost context) is withdrawn: a later restore leaves the timer off, hide and show recovers', () => {
    let lost = true, task = 0;
    const timer = new GpuPassTimer({
      QUERY_RESULT: 1, QUERY_RESULT_AVAILABLE: 2,
      getExtension: () => (lost ? null : { TIME_ELAPSED_EXT: 3, GPU_DISJOINT_EXT: 4 }),
      createQuery: () => ({ at: 0 }),
      deleteQuery: () => {},
      beginQuery: (_t: number, q: { at: number }) => { q.at = task; },
      endQuery: () => {},
      getQueryParameter: (q: { at: number }, p: number) => (p === 2 ? task > q.at : 5e6),
      getParameter: () => false,
    } as unknown as TimerGl);
    const handle = makeGpuPassHandle(timer);
    const m = new GpuMeter();
    const frame = (shown: boolean): void => {
      task++;
      timer.frameBegin();
      timer.frameEnd();
      m.update(shown, handle, false);
    };
    frame(true);
    expect(m.reading).toBe('unsupported');
    lost = false;
    timer.contextLost(); // acgl2 restoreContext calls these two
    timer.restore();
    expect(timer.enabled).toBe(false);
    expect(timer.stats().mode).toBe('passes');
    frame(false);
    for (let i = 0; i < 4; i++) frame(true);
    expect(m.reading).toBeCloseTo(200, 2);
  });

  it('shown then hidden leaves no active query, no live query and the timer off', () => {
    let task = 0, active = 0;
    const live = new Set<object>();
    const timer = new GpuPassTimer({
      QUERY_RESULT: 1, QUERY_RESULT_AVAILABLE: 2,
      getExtension: () => ({ TIME_ELAPSED_EXT: 3, GPU_DISJOINT_EXT: 4 }),
      createQuery: () => { const q = { at: 0 }; live.add(q); return q; },
      deleteQuery: (q: object) => { live.delete(q); },
      beginQuery: (_t: number, q: { at: number }) => { if (active) throw new Error('already active'); active++; q.at = task; },
      endQuery: () => { if (!active) throw new Error('none active'); active--; },
      getQueryParameter: (q: { at: number }, p: number) => (p === 2 ? task > q.at : 5e6),
      getParameter: () => false,
    } as unknown as TimerGl);
    const handle = makeGpuPassHandle(timer);
    const m = new GpuMeter();
    const frame = (): void => {
      task++;
      timer.frameBegin();
      timer.frameEnd();
      m.update(true, handle, false);
    };
    for (let i = 0; i < 10; i++) frame();
    expect(m.reading).toBeCloseTo(200, 2);
    expect(live.size).toBeGreaterThan(0);
    timer.frameBegin(); // hidden while a whole-frame query is open
    expect(active).toBe(1);
    m.update(false, handle, false);
    expect(active).toBe(0);
    expect(live.size).toBe(0);
    expect(timer.enabled).toBe(false);
    expect(handle.drain()).toEqual([]);
  });
});

describe('GpuMeter wanted by the display or the card watch (cardFrame)', () => {
  function rig() {
    const m = new GpuMeter(), g = fake();
    const watch = { wantsTimer: false, seen: [] as unknown[], displayFrame() {}, frame(_n: number, _d: boolean, _w: number, reading: unknown) { this.seen.push(reading); } };
    const frame = (display: boolean, wants: boolean): void => {
      watch.wantsTimer = wants;
      g.record(4);
      cardFrame(m, watch as unknown as CardWatch, display, g.handle, false, 0, true, 1, 0);
    };
    return { m, g, watch, frame };
  }
  it.each([['the display', true, false], ['the watch', false, true], ['both', true, true]])('taken for %s', (_n, display, wants) => {
    const { g, frame } = rig();
    frame(display, wants);
    expect(g.state).toMatchObject({ enabled: true, mode: 'frame' });
  });
  it.each([['the display', false, true], ['the watch', true, false]])('both want it and %s leaves: it stays on', (_n, display, wants) => {
    const { g, frame, m } = rig();
    frame(true, true);
    frame(true, true);
    frame(display, wants);
    expect(g.state.enabled).toBe(true);
    expect(g.count('enable:false')).toBe(0);
    expect(m.reading).toBeCloseTo(250, 2);
    frame(false, false);
    expect(g.state).toMatchObject({ enabled: false, mode: 'passes' });
    expect(g.count('enable:false')).toBe(1);
  });
  it('the watch is fed this frame\'s reading, after the meter', () => {
    const { watch, frame } = rig();
    frame(false, true);
    frame(false, true);
    expect(watch.seen[0]).toBe('waiting');
    expect(watch.seen[1]).toBeCloseTo(250, 2);
  });
});

describe('cardFrame out of the drawn world', () => {
  /** A real watch and meter; `frame` is one 33 ms frame with a 25 ms card record when the timer is on. */
  function rig(telemetry: boolean) {
    const m = new GpuMeter(), g = fake(), watch = new CardWatch({ enabled: true, telemetry });
    let t = 0;
    const frame = (worldDrawn: boolean, display = false): void => {
      t += 33;
      g.record(25);
      cardFrame(m, watch, display, g.handle, false, t, worldDrawn, 5, t);
    };
    const run = (n: number, worldDrawn: boolean, display = false): void => { for (let i = 0; i < n; i++) frame(worldDrawn, display); };
    return { m, g, watch, run };
  }
  it('logout to character select after a slow session leaves the timer off', () => {
    const { g, watch, run } = rig(false);
    watch.onWorldEntered();
    run(200, true);
    expect(g.state.enabled).toBe(true);
    run(500, false);
    expect(watch.wantsTimer).toBe(true); // the window is still the slow one: only the world's absence releases it
    expect(g.state).toMatchObject({ enabled: false, mode: 'passes' });
    expect(g.count('enable:true')).toBe(1);
  });
  it('a logout inside the 20 to 30 s sample leaves it off too', () => {
    const { g, watch, run } = rig(true);
    watch.onWorldEntered();
    run(700, true); // about 23 s
    run(100, false);
    expect(g.state.enabled).toBe(false);
  });
  it('short portals inside the sample window keep the sample', () => {
    const { g, watch, run } = rig(true);
    watch.onWorldEntered();
    run(600, true); // about 20 s
    for (let i = 0; i < 10; i++) { run(5, false); run(5, true); }
    expect(watch.minuteCardMs).toBeCloseTo(25, 6);
    run(5, false);
    run(400, true);
    expect(watch.minuteCardMs).toBeCloseTo(25, 6);
    expect(g.count('enable:true')).toBeGreaterThan(1);
  });
  it('a shown framerate display keeps the timer and its number through a portal', () => {
    const { m, g, run } = rig(false);
    run(100, true, true);
    for (let i = 0; i < 100; i++) { run(1, false, true); expect(m.reading).toBeCloseTo(40, 2); }
    expect(g.count('enable:false')).toBe(0);
  });
  it('over the real GpuPassTimer, portals every few frames still give each entry its card time', () => {
    let task = 0;
    const timer = new GpuPassTimer({
      QUERY_RESULT: 1, QUERY_RESULT_AVAILABLE: 2,
      getExtension: () => ({ TIME_ELAPSED_EXT: 3, GPU_DISJOINT_EXT: 4 }),
      createQuery: () => ({ at: 0 }),
      deleteQuery: () => {},
      beginQuery: (_t: number, q: { at: number }) => { q.at = task; },
      endQuery: () => {},
      getQueryParameter: (q: { at: number }, p: number) => (p === 2 ? task > q.at : 5e6),
      getParameter: () => false,
    } as unknown as TimerGl);
    const handle = makeGpuPassHandle(timer);
    const m = new GpuMeter(), watch = new CardWatch({ enabled: true, telemetry: true });
    watch.onWorldEntered();
    for (let i = 1; i <= 2000; i++) {
      task++;
      timer.frameBegin();
      timer.frameEnd();
      const drawn = i <= 1000 || i % 8 < 4; // from 16 s on, in and out of portals
      cardFrame(m, watch, false, handle, false, i * 16, drawn, 2, i * 16);
    }
    expect(watch.minuteCardMs).toBeCloseTo(5, 2);
  });
});

describe('GpuMeter release after a tool took the timer over', () => {
  it('a changed mode: ownership is dropped, the timer is neither disabled, re-moded nor drained', () => {
    const m = new GpuMeter(), g = fake();
    feed(m, g, 4, 3);
    g.state.mode = 'alternate'; // a perf tool's enable(true, { mode: 'alternate' })
    m.update(false, g.handle, false);
    expect(g.state).toMatchObject({ enabled: true, mode: 'alternate' });
    expect(g.count('enable:false') + g.count('drain')).toBe(0);
    feed(m, g, 4, 3); // wanted again: the tool's timer is only read
    m.update(false, g.handle, false);
    expect(g.count('enable:true')).toBe(1);
    expect(g.state.enabled).toBe(true);
    expect(g.count('enable:false')).toBe(0);
  });
  it('the same for a new handle: the old one is the tool\'s', () => {
    const m = new GpuMeter(), g = fake(), h = fake();
    feed(m, g, 4, 3);
    g.state.mode = 'passes';
    m.update(true, h.handle, false);
    expect(g.state.enabled).toBe(true);
    expect(g.count('drain')).toBe(0);
    expect(h.state.enabled).toBe(true);
  });
  it('one stats call at release, none per frame after it', () => {
    const m = new GpuMeter(), g = fake();
    feed(m, g, 4, 3);
    const before = g.count('stats');
    for (let i = 0; i < 10; i++) m.update(false, g.handle, false);
    expect(g.count('stats')).toBe(before + 1);
  });
  it('a recording that ends puts the meter\'s mode back, so the release after it switches the timer off', () => {
    const m = new GpuMeter(), g = fake();
    const r = recorder(g.handle);
    m.update(true, g.handle, r.recording);
    r.start('a');
    expect(g.state.mode).toBe('alternate');
    m.update(false, g.handle, r.recording); // deferred: nothing is judged by the recorder's mode
    r.stop('test');
    expect(g.state).toMatchObject({ enabled: true, mode: 'frame' });
    m.update(false, g.handle, r.recording);
    expect(g.state).toMatchObject({ enabled: false, mode: 'passes' });
  });
  it('a tool that takes over after a recording keeps the timer', () => {
    const m = new GpuMeter(), g = fake();
    const r = recorder(g.handle);
    m.update(true, g.handle, r.recording);
    r.start('a');
    m.update(true, g.handle, r.recording);
    r.stop('test');
    g.state.mode = 'alternate';
    m.update(false, g.handle, r.recording);
    expect(g.state).toMatchObject({ enabled: true, mode: 'alternate' });
  });
});
