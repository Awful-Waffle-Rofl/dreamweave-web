/**
 * U0b - the per-pass GPU timer (packages/acgl2/src/gl/GpuPassTimer.ts), against a fake query context that enforces the real rules: ONE TIME_ELAPSED query active at a time (a second begin
 * raises), a result is never available in the task that issued the query, reading the disjoint flag clears it.
 * Pinned: OFF issues no GL call at all (not even an extension lookup) and a missing extension leaves it off; per-pass records with their ms; no nesting (an inner pass's time belongs to the outer one);
 * the whole-frame reference frame and the alternating mode; disjoint frames are dropped, never reported (also the ones still in flight when the flag was read); a full ring drops frames and leaks
 * nothing; a pass that was never ended is closed at the frame boundary; query objects are reused; a context loss and restore. Then the REAL PostChain times its resolve, each stage and the composite
 * as separate passes in order, and a stage that throws still ends its query.
 */
import { describe, expect, it } from 'vitest';
import { GPU_PASS, GpuPassTimer, postPassName, type GpuPassRecord, type TimerGl } from '../packages/acgl2/src/gl/GpuPassTimer.ts';
import { PostChain } from '../packages/acgl2/src/post/PostChain.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.js';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const TIME_ELAPSED = 0x88bf, DISJOINT = 0x8fbb, RESULT = 0x8866, AVAILABLE = 0x8867;

interface Q { id: number; task: number; ns: number | null; ended: boolean }

/** A fake context with the timer extension: its own rules are the WebGL ones the timer must respect. */
class QueryGl implements TimerGl {
  readonly QUERY_RESULT = RESULT;
  readonly QUERY_RESULT_AVAILABLE = AVAILABLE;
  calls: string[] = [];
  /** Shared with other fakes so an order can be asserted across them. */
  trace: string[] = [];
  hasExt: boolean;
  task = 0;
  /** Results become available in the task AFTER the one that issued them (the WebGL rule); `true` lifts it. */
  sameTask = false;
  disjointNext = false;
  /** The ns the next queries will report, consumed in begin order; default 1 ms each. */
  nsQueue: number[] = [];
  live = new Set<Q>();
  created = 0;
  deleted = 0;
  activeQ: Q | null = null;
  maxActive = 0;
  throwBegin = false;
  /** Queries begun while this is above 0 land that many tasks later than usual (a slow one). */
  hold = 0;
  private nextId = 1;
  constructor(hasExt = true) { this.hasExt = hasExt; }
  nextTask(): void { this.task++; }
  getExtension(name: string): unknown { this.calls.push(`getExtension:${name}`); return this.hasExt && name === 'EXT_disjoint_timer_query_webgl2' ? { TIME_ELAPSED_EXT: TIME_ELAPSED, GPU_DISJOINT_EXT: DISJOINT } : null; }
  createQuery(): WebGLQuery | null { this.calls.push('createQuery'); this.created++; const q: Q = { id: this.nextId++, task: this.task, ns: null, ended: false }; this.live.add(q); return q as unknown as WebGLQuery; }
  deleteQuery(q: WebGLQuery | null): void { this.calls.push('deleteQuery'); this.deleted++; this.live.delete(q as unknown as Q); }
  beginQuery(target: number, q: WebGLQuery): void {
    this.calls.push('beginQuery');
    if (this.throwBegin) throw new Error('begin refused');
    if (target !== TIME_ELAPSED) throw new Error('wrong target');
    if (this.activeQ !== null) throw new Error('INVALID_OPERATION: a TIME_ELAPSED query is already active');
    const x = q as unknown as Q;
    x.task = this.task + this.hold; x.ns = this.nsQueue.length ? this.nsQueue.shift()! : 1_000_000; x.ended = false;
    this.activeQ = x;
    this.maxActive = Math.max(this.maxActive, 1);
    this.trace.push(`begin#${x.id}`);
  }
  endQuery(target: number): void {
    this.calls.push('endQuery');
    if (target !== TIME_ELAPSED || this.activeQ === null) throw new Error('INVALID_OPERATION: no active query');
    this.activeQ.ended = true;
    this.trace.push(`end#${this.activeQ.id}`);
    this.activeQ = null;
  }
  getQueryParameter(q: WebGLQuery, pname: number): unknown {
    this.calls.push('getQueryParameter');
    const x = q as unknown as Q;
    if (pname === AVAILABLE) return x.ended && (this.sameTask || this.task > x.task);
    if (pname === RESULT) return x.ns;
    throw new Error('bad pname');
  }
  getParameter(pname: number): unknown {
    this.calls.push('getParameter');
    if (pname !== DISJOINT) return null;
    const d = this.disjointNext; this.disjointNext = false; return d; // reading the flag clears it
  }
}

const gpu = (g: QueryGl): TimerGl => g;

/** One PASSES frame with the named passes, each taking `ns` (queued in order). */
function frame(t: GpuPassTimer, names: string[]): void {
  t.beginFrame();
  for (const n of names) { t.begin(n); t.end(); }
  t.frameEnd();
}

describe('off is free', () => {
  it('a timer that was never enabled makes no GL call through a whole frame, a read and a drain', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    for (let i = 0; i < 50; i++) { t.frameBegin(); t.beginFrame(); t.begin(GPU_PASS.opaque); t.end(); t.frameEnd(); }
    t.poll();
    expect(t.latest()).toBeNull();
    expect(t.drain([])).toBe(0);
    expect(g.calls).toEqual([]);
    expect(t.stats()).toMatchObject({ enabled: false, available: false, queries: 0, frames: 0 });
  });

  it('a context without the extension: setEnabled(true) answers false, says why, and still makes no query', () => {
    const g = new QueryGl(false);
    const t = new GpuPassTimer(gpu(g));
    expect(t.setEnabled(true)).toBe(false);
    expect(t.stats().why).toContain('EXT_disjoint_timer_query_webgl2');
    frame(t, ['opaque']);
    expect(g.calls).toEqual(['getExtension:EXT_disjoint_timer_query_webgl2']);
    expect(t.enabled).toBe(false);
  });

  it('turning it off again gives every query back and the passes after it issue nothing', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    frame(t, ['a', 'b']);
    expect(g.created).toBe(2);
    t.setEnabled(false);
    expect(g.live.size).toBe(0);
    const n = g.calls.length;
    frame(t, ['a', 'b']);
    t.poll();
    expect(g.calls.length).toBe(n);
  });
});

describe('off is free: it allocates nothing either', () => {
  /** A context that throws on ANY property read: a timer that is off may not even look at it. */
  const throwingGl = new Proxy({}, { get(_t, k) { throw new Error(`the GL was touched while the timer was off: ${String(k)}`); } }) as unknown as TimerGl;
  const LIMIT = 1; // bytes per frame, as verify-acgl2-alloc-probe.ts
  const NAMES = ['shadow', 'sky0', 'opaque', 'alpha', 'post.composite'];

  it('a hosted frame bracket, beginFrame and five begin/end pairs on a disabled timer allocate 0 bytes a frame and never touch the context', () => {
    const t = new GpuPassTimer(throwingGl);
    const step = (): void => {
      t.frameBegin(); t.beginFrame();
      for (let i = 0; i < 5; i++) { t.begin(NAMES[i]); t.end(); }
      t.frameEnd();
    };
    step(); // would throw here if anything read the context
    const r = allocPerFrame(step, { warmup: 20000 });
    expect(r.bytesPerFrame, describeAlloc(r)).toBeLessThan(LIMIT);
    expect(r.medianBytesPerFrame, describeAlloc(r)).toBeLessThan(LIMIT);
  }, 60_000);

  it('positive control: the probe sees a body that allocates a string per begin (the mutation this pin exists for)', () => {
    const t = new GpuPassTimer(throwingGl);
    let k = 0;
    const leaky = (): void => { for (let i = 0; i < 5; i++) { const n = `pass.${i}.${k++}`; t.begin(n); t.end(); } };
    const r = allocPerFrame(leaky, { warmup: 5000 });
    expect(r.bytesPerFrame, describeAlloc(r)).toBeGreaterThan(LIMIT);
    expect(positiveControl().bytesPerFrame).toBeGreaterThan(100);
  }, 60_000);

  it('the post chain does not even build a stage name while the timer is off, and builds each name once when it is on', () => {
    const fake = createFakeGl({ canvasSamples: 4 });
    const q = new QueryGl();
    const timer = new GpuPassTimer(gpu(q));
    const chain = new PostChain(fake.gl, { log: () => undefined });
    chain.timer = timer;
    chain.register({ id: 'only', order: 0, enabled: () => true, render(c) { c.drawFullscreen(); } });
    const names = (): number => (chain as unknown as { passNames: Map<string, string> }).passNames.size;
    for (let i = 0; i < 3; i++) { chain.active(); chain.begin(64, 32, false); chain.end(); }
    expect(names()).toBe(0);
    timer.setEnabled(true);
    for (let i = 0; i < 3; i++) { timer.frameBegin(); chain.active(); chain.begin(64, 32, false); chain.end(); timer.frameEnd(); }
    expect(names()).toBe(1);
  });
});

describe('frames the host brackets and frames it does not', () => {
  it('a hosted frame the ring has no room for is ONE dropped frame, not two (beginFrame after the host bracket does not reopen it)', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    t.setCapacity(1);
    frame(t, ['a']); // fills the ring: its result cannot land in this task
    t.frameBegin(); t.beginFrame(); t.begin('b'); t.end(); t.frameEnd();
    expect(t.stats()).toMatchObject({ dropped: 1, seen: 2 });
    g.nextTask();
    frame(t, ['c']);
    expect(t.stats()).toMatchObject({ dropped: 1, seen: 3 });
  });

  it('an unbracketed frame (beginFrame only) is readable once the reader asks between frames, its last frame included', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    t.beginFrame(); t.begin('a'); t.end(); // no frameEnd, no next beginFrame
    g.nextTask();
    const out: GpuPassRecord[] = [];
    expect(t.drain(out)).toBe(1);
    expect(Object.keys(out[0].ms)).toEqual(['a']);
  });
});

describe('per-pass records', () => {
  it('each pass is one query; the record lands in a LATER task with its ms per pass and their sum', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    expect(t.setEnabled(true)).toBe(true);
    g.nsQueue = [2_000_000, 3_000_000, 500_000];
    frame(t, ['shadow', 'opaque', 'alpha']);
    expect(t.latest()).toBeNull(); // the same task: WebGL does not make a result available yet
    g.nextTask();
    const r = t.latest()!;
    expect(r.kind).toBe('passes');
    expect(r.ms).toEqual({ shadow: 2, opaque: 3, alpha: 0.5 });
    expect(r.sumMs).toBeCloseTo(5.5, 9);
    expect(r.frameMs).toBeNull();
    expect(g.maxActive).toBe(1);
  });

  it('a pass run twice in a frame adds up, and a pass that was not run is absent (never 0)', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    g.nsQueue = [1_000_000, 4_000_000];
    frame(t, ['markers', 'markers']);
    g.nextTask();
    const r = t.latest()!;
    expect(r.ms).toEqual({ markers: 5 });
    expect('opaque' in r.ms).toBe(false);
  });

  it('drain returns every completed frame since the last drain, oldest first, once', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    t.setCapacity(16);
    for (let i = 0; i < 5; i++) { g.nsQueue = [(i + 1) * 1_000_000]; frame(t, ['opaque']); }
    g.nextTask();
    const out: GpuPassRecord[] = [];
    expect(t.drain(out)).toBe(5);
    expect(out.map((r) => r.ms.opaque)).toEqual([1, 2, 3, 4, 5]);
    expect(out.map((r) => r.frame)).toEqual([1, 2, 3, 4, 5]);
    expect(t.drain([])).toBe(0);
  });

  it('queries are reused: a long run holds no more query objects than the ring needs', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    for (let i = 0; i < 300; i++) { frame(t, ['a', 'b', 'c']); g.nextTask(); }
    expect(g.created).toBeLessThanOrEqual(3 * 2 + 3); // landed one task later: about one frame in flight
    expect(t.stats().completed).toBeGreaterThanOrEqual(298);
  });
});

describe('one query at a time: no nesting', () => {
  it('a pass begun inside another is not timed on its own: the outer pass owns its time, nothing raises, and `nested` counts it', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    t.beginFrame();
    t.begin('outer');
    t.begin('inner');
    t.end(); // inner
    t.begin('inner2');
    t.end();
    t.end(); // outer
    t.begin('after'); t.end();
    t.frameEnd();
    g.nextTask();
    const r = t.latest()!;
    expect(Object.keys(r.ms)).toEqual(['outer', 'after']);
    expect(t.stats().nested).toBe(2);
    expect(g.maxActive).toBe(1);
  });

  it('a pass that is never ended is closed at the frame boundary (counted), and the next frame times normally', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    t.beginFrame(); t.begin('leaky'); t.frameEnd();
    expect(t.stats().abandoned).toBe(1);
    expect(g.activeQ).toBeNull();
    frame(t, ['fine']);
    g.nextTask();
    const out: GpuPassRecord[] = [];
    t.drain(out);
    expect(out.map((r) => Object.keys(r.ms))).toEqual([['leaky'], ['fine']]);
  });

  it('a begin that the driver refuses leaves no query active, the frame is dropped from the results, and the matching end is ignored', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    g.throwBegin = true;
    t.beginFrame(); t.begin('x'); t.end();
    g.throwBegin = false;
    t.begin('y'); t.end();
    t.frameEnd();
    g.nextTask();
    expect(t.latest()).toBeNull();
    expect(t.stats()).toMatchObject({ disjoint: 0, failed: 1 });
    frame(t, ['z']);
    g.nextTask();
    expect(t.latest()!.ms).toEqual({ z: 1 });
  });
});

describe('the whole-frame reference', () => {
  it('a FRAME frame is one query across the bracket, passes inside it are not timed, and its record carries frameMs', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    t.setMode('frame');
    g.nsQueue = [9_000_000];
    t.frameBegin(); t.beginFrame(); t.begin('opaque'); t.end(); t.begin('alpha'); t.end(); t.frameEnd();
    expect(g.created).toBe(1);
    g.nextTask();
    const r = t.latest()!;
    expect(r.kind).toBe('frame');
    expect(r.frameMs).toBe(9);
    expect(r.ms).toEqual({});
  });

  it('alternate mode: odd frames are the whole-frame reading, even frames per pass', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    t.setMode('alternate');
    t.setCapacity(16);
    for (let i = 0; i < 6; i++) { t.frameBegin(); t.beginFrame(); t.begin('opaque'); t.end(); t.frameEnd(); }
    g.nextTask();
    const out: GpuPassRecord[] = [];
    t.drain(out);
    expect(out.map((r) => r.kind)).toEqual(['frame', 'passes', 'frame', 'passes', 'frame', 'passes']);
  });

  it('the host bracket owns the frame: acgl2\'s own beginFrame inside it does not open a second one', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    t.frameBegin(); t.beginFrame(); t.begin('opaque'); t.end(); t.frameEnd();
    g.nextTask();
    expect(t.stats().frames).toBe(1);
    expect(t.latest()!.ms).toEqual({ opaque: 1 });
  });
});

describe('disjoint and a full ring', () => {
  it('a disjoint event drops the frames that landed and the ones still in flight (the flag read clears it, so an unlanded one must not report later), and the next frames are good', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    t.setCapacity(8);
    frame(t, ['a']); // A: lands in task 1
    g.hold = 2;
    frame(t, ['b']); // B: lands in task 3
    g.hold = 0;
    g.nextTask();
    g.disjointNext = true;
    expect(t.latest()).toBeNull();
    expect(t.stats()).toMatchObject({ disjoint: 1, inflight: 1 });
    g.nextTask(); g.nextTask();
    expect(t.latest()).toBeNull(); // B landed after the flag was read and cleared: it is still not reported
    expect(t.stats()).toMatchObject({ disjoint: 2, inflight: 0, completed: 0 });
    frame(t, ['c']);
    g.nextTask();
    expect(t.latest()!.ms).toEqual({ c: 1 });
  });

  it('a disjoint event that came before a frame was issued does not touch that frame', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    frame(t, ['a']);
    g.nextTask();
    g.disjointNext = true;
    frame(t, ['b']); // opening it reads the flag: A is dropped, B (issued after) is good
    g.nextTask();
    expect(t.latest()!.ms).toEqual({ b: 1 });
    expect(t.stats().disjoint).toBe(1);
  });

  it('a full ring does not time the frame (counted) and issues nothing for it', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    t.setCapacity(3);
    for (let i = 0; i < 6; i++) frame(t, ['a', 'b']); // all in one task: none lands
    expect(t.stats()).toMatchObject({ frames: 3, dropped: 3, inflight: 3, queries: 6 });
    g.nextTask();
    const out: GpuPassRecord[] = [];
    t.drain(out);
    expect(out.length).toBe(3);
  });

  it('a tool that runs N frames in ONE task sizes the ring for N and reads them all after the task ends', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    t.setCapacity(120);
    for (let i = 0; i < 100; i++) frame(t, ['a', 'b', 'c']);
    expect(t.stats().dropped).toBe(0);
    g.nextTask();
    const out: GpuPassRecord[] = [];
    expect(t.drain(out)).toBe(100);
  });
});

describe('the context', () => {
  it('a lost context forgets every query without deleting; a restore asks for the extension again and the timer works', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.setEnabled(true);
    frame(t, ['a']);
    const del = g.deleted;
    t.contextLost();
    expect(g.deleted).toBe(del);
    expect(t.enabled).toBe(false);
    g.calls = [];
    expect(t.restore()).toBe(true);
    expect(g.calls).toContain('getExtension:EXT_disjoint_timer_query_webgl2');
    frame(t, ['b']);
    g.nextTask();
    expect(t.latest()!.ms).toEqual({ b: 1 });
  });

  it('a timer that was off before the loss stays off after the restore', () => {
    const g = new QueryGl();
    const t = new GpuPassTimer(gpu(g));
    t.contextLost();
    expect(t.restore()).toBe(false);
    expect(g.calls).toEqual([]);
  });
});

describe('the post chain times its own passes', () => {
  function chainRig(opts: { stageThrows?: boolean } = {}) {
    const fake = createFakeGl({ canvasSamples: 4 });
    const q = new QueryGl();
    const timer = new GpuPassTimer(gpu(q));
    const chain = new PostChain(fake.gl, { log: () => undefined });
    chain.timer = timer;
    const trace = q.trace;
    for (const id of ['first', 'second']) chain.register({ id, order: id === 'first' ? 0 : 1, enabled: () => true, render(c) { trace.push(`render:${id}`); if (opts.stageThrows && id === 'second') throw new Error('stage broke'); c.drawFullscreen(); } });
    return { fake, q, timer, chain, trace };
  }

  it('the resolve, each stage in run order and the composite are separate passes, each inside its own query', () => {
    const { q, timer, chain, trace } = chainRig();
    timer.setEnabled(true);
    timer.beginFrame();
    chain.active(); chain.begin(64, 32, false); chain.end();
    timer.frameEnd();
    q.nextTask();
    const r = timer.latest()!;
    expect(Object.keys(r.ms)).toEqual([GPU_PASS.postResolve, postPassName('first'), postPassName('second'), GPU_PASS.postComposite]);
    // every stage's draw sits between its own begin and end
    const iFirst = trace.indexOf('render:first'), iSecond = trace.indexOf('render:second');
    expect(trace[iFirst - 1]).toMatch(/^begin#/);
    expect(trace[iFirst + 1]).toMatch(/^end#/);
    expect(trace[iSecond - 1]).toMatch(/^begin#/);
    expect(trace[iSecond + 1]).toMatch(/^end#/);
    expect(q.maxActive).toBe(1);
  });

  it('with the timer off the chain makes no query call and the same GL calls as a bare chain', () => {
    const a = chainRig();
    const b = createFakeGl({ canvasSamples: 4 });
    const bare = new PostChain(b.gl, { log: () => undefined });
    for (const id of ['first', 'second']) bare.register({ id, order: id === 'first' ? 0 : 1, enabled: () => true, render(c) { c.drawFullscreen(); } });
    a.chain.active(); a.chain.begin(64, 32, false); a.chain.end();
    bare.active(); bare.begin(64, 32, false); bare.end();
    expect(a.q.calls).toEqual([]);
    expect(a.fake.names()).toEqual(b.names());
  });

  it('a stage that throws still ends its query (no query is left active for the next pass)', () => {
    const { q, timer, chain } = chainRig({ stageThrows: true });
    timer.setEnabled(true);
    timer.beginFrame();
    chain.active(); chain.begin(64, 32, false);
    expect(() => chain.end()).toThrow('stage broke');
    expect(q.activeQ).toBeNull();
    timer.frameEnd();
    expect(timer.stats().abandoned).toBe(0);
  });
});
