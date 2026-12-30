/**
 * PERF.async-luma-check: the black-screen check's canvas sample (BUG.dungeon-login-black) must not wait for the graphics card
 * inside the drawing frame. In the DreamWeave edition SceneManager queues the read right after the world draw (a pixel-pack
 * buffer and a fence, dreamweave/perf/asyncLuma.ts) and `done` is called a few frames later.
 *
 * The fake context records every call that would wait for the card; the drawing frame may make none.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeGL, type Pixel } from './_harness/blackFrameRig.js';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { WorldReporter, LUMA_FIRST_MS, LUMA_EVERY_MS, LUMA_SAMPLE_H, type LumaSample, type WorldEvent, type FirstMinuteEvent } from '../packages/renderer/src/telemetry/WorldReporter.js';

const W = 640;
const H = 360;
/** Longer than any give-up the reader may use. */
const FOREVER_MS = 60_000;

/** The bindings of the context that a borrower could disturb. */
interface State { read: object | null; draw: object | null; pack: object | null }

/** FakeGL plus the binding queries, with every call that waits for the card written to `waits`. */
class WaitingGL extends FakeGL {
  readonly READ_FRAMEBUFFER = 0x8ca8;
  readonly DRAW_FRAMEBUFFER = 0x8ca9;
  readonly FRAMEBUFFER = 0x8d40;
  readonly READ_FRAMEBUFFER_BINDING = 0x8caa;
  readonly DRAW_FRAMEBUFFER_BINDING = 0x8ca6;
  readonly PIXEL_PACK_BUFFER_BINDING = 0x88ed;
  readonly waits: string[] = [];
  readFb: object | null = null;
  drawFb: object | null = null;
  private readonly fences = new Set<unknown>();
  private readonly done = new Set<unknown>();
  private lastFence: unknown = null;
  failWait = false;
  throwOn: 'readPixels' | 'getBufferSubData' | null = null;

  state(): State { return { read: this.readFb, draw: this.drawFb, pack: this.boundBuffer }; }
  getParameter(p: number): unknown {
    if (p === this.READ_FRAMEBUFFER_BINDING) return this.readFb;
    if (p === this.DRAW_FRAMEBUFFER_BINDING) return this.drawFb;
    if (p === this.PIXEL_PACK_BUFFER_BINDING) return this.boundBuffer;
    this.waits.push(`getParameter:${p}`);
    return null;
  }
  bindFramebuffer(target: number, fb: unknown): void {
    this.calls.push('bindFramebuffer');
    if (target === this.READ_FRAMEBUFFER || target === this.FRAMEBUFFER) this.readFb = (fb as object | null) ?? null;
    if (target === this.DRAW_FRAMEBUFFER || target === this.FRAMEBUFFER) this.drawFb = (fb as object | null) ?? null;
  }
  getError(): number { this.waits.push('getError'); return 0; }
  checkFramebufferStatus(): number { this.waits.push('checkFramebufferStatus'); return 0x8cd5; }
  finish(): void { this.waits.push('finish'); }
  override readPixels(x: number, y: number, w: number, h: number, f: number, t: number, offset: number | ArrayBufferView): void {
    if (typeof offset !== 'number') { this.waits.push('readPixels:memory'); return; }
    if (this.readFb !== null) throw new Error('the read must be of the canvas (the default framebuffer)');
    if (this.throwOn === 'readPixels') throw new Error('read refused');
    super.readPixels(x, y, w, h, f, t, offset);
  }
  override fenceSync(): unknown {
    const s = super.fenceSync();
    this.fences.add(s);
    this.lastFence = s;
    if (this.autoSignal) this.done.add(s);
    return s;
  }
  override signalAll(): void { super.signalAll(); for (const s of this.fences) this.done.add(s); }
  override clientWaitSync(s: unknown, flags = 0, timeout = -1): number {
    if (timeout > 0) this.waits.push(`clientWaitSync:${timeout}`);
    if (this.failWait) { this.calls.push('clientWaitSync'); return 0x911d; }
    return super.clientWaitSync(s, flags, timeout);
  }
  override getBufferSubData(t: number, src: number, dst: Uint8Array, dstOffset: number, length: number): void {
    if (!this.done.has(this.lastFence)) this.waits.push('getBufferSubData:before-fence');
    if (this.throwOn === 'getBufferSubData') throw new Error('collect refused');
    super.getBufferSubData(t, src, dst, dstOffset, length);
  }
}

/** A world canvas: size, style and the context-loss listeners. */
function canvas() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    width: W,
    height: H,
    style: { visibility: 'visible' } as { visibility: string },
    addEventListener(t: string, fn: () => void) { (listeners.get(t) ?? listeners.set(t, new Set()).get(t)!).add(fn); },
    removeEventListener(t: string, fn: () => void) { listeners.get(t)?.delete(fn); },
    fire(t: string) { for (const fn of [...(listeners.get(t) ?? [])]) fn(); },
    listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
  };
}

const solid = (v: number): (() => Pixel) => () => [v, v, v, 255];

function rig() {
  const gl = new WaitingGL();
  gl.width = W; gl.height = H;
  const el = canvas();
  const sm = new SceneManager();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (sm as any).renderer = { domElement: el, getContext: () => gl };
  let picture: (x: number, y: number) => Pixel = solid(100);
  let draws = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (sm as any).worldDrawHook = () => { draws++; gl.frame = picture; gl.calls.push('worldDraw'); };
  const answers: Array<LumaSample | null> = [];
  const ask = (into: Array<LumaSample | null> = answers) => sm.requestLumaSample((s) => { into.push(s); });
  return { gl, el, sm, answers, ask, draws: () => draws, paint: (p: (x: number, y: number) => Pixel) => { picture = p; } };
}

/** The 2D canvas the upstream path draws the world canvas into: both of its calls wait for the card. */
function stubDocument(waits: string[]): void {
  vi.stubGlobal('document', {
    createElement: () => ({
      width: 0, height: 0,
      getContext: () => ({
        drawImage: () => { waits.push('drawImage:world-canvas'); },
        getImageData: (_x: number, _y: number, w: number, h: number) => { waits.push('getImageData'); return { data: new Uint8Array(w * h * 4) }; },
      }),
    }),
  });
}

beforeEach(() => { vi.useFakeTimers(); setEdition({ edition: 'dreamweave', features: { automation: false } }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); resetEdition(); });

describe('PERF.async-luma-check - the drawing frame does not wait for the card', () => {
  it('render() with a sample asked for makes no waiting call, and queues the read after the draw', () => {
    const r = rig();
    stubDocument(r.gl.waits);
    r.ask();
    r.sm.render();
    expect(r.gl.waits).toEqual([]);
    expect(r.answers).toEqual([]);
    const draw = r.gl.calls.indexOf('worldDraw');
    expect(draw).toBeGreaterThan(-1);
    expect(r.gl.calls.indexOf('readPixels')).toBeGreaterThan(draw);
    expect(r.gl.calls).toContain('fenceSync');
    expect(r.gl.calls).not.toContain('clientWaitSync');
    expect(r.gl.calls).not.toContain('getBufferSubData');
    vi.advanceTimersByTime(FOREVER_MS);
    expect(r.gl.waits).toEqual([]);
    expect(r.answers).toEqual([{ mean: 100, darkPct: 0 }]);
  });

  it('the bytes are collected only once the fence has signalled, exactly once, and nothing is left behind', () => {
    const r = rig();
    r.gl.autoSignal = false;
    r.ask();
    r.sm.render();
    vi.advanceTimersByTime(500);
    expect(r.answers).toEqual([]);
    expect(r.gl.calls).not.toContain('getBufferSubData');
    r.gl.signalAll();
    vi.advanceTimersByTime(FOREVER_MS);
    for (let i = 0; i < 5; i++) r.sm.render();
    vi.advanceTimersByTime(FOREVER_MS);
    expect(r.answers).toEqual([{ mean: 100, darkPct: 0 }]);
    expect(r.gl.waits).toEqual([]);
    expect([r.gl.liveSyncs, r.gl.deleted.syncs, r.gl.deleted.buffers, r.el.listenerCount()]).toEqual([0, 1, 1, 0]);
  });

  it('the sample is of the frame it was taken on, not of a later one', () => {
    const r = rig();
    r.gl.autoSignal = false;
    r.ask();
    r.sm.render();
    r.paint(solid(0));
    for (let i = 0; i < 3; i++) r.sm.render();
    r.gl.signalAll();
    vi.advanceTimersByTime(FOREVER_MS);
    expect(r.answers).toEqual([{ mean: 100, darkPct: 0 }]);
  });

  it('reads LUMA_SAMPLE_H full-width rows spread down the canvas, and counts every pixel of them', () => {
    const r = rig();
    // The left quarter of the frame is white, the rest black: 25 % lit.
    r.paint((x) => (x < W / 4 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    r.ask();
    r.sm.render();
    vi.advanceTimersByTime(FOREVER_MS);
    expect(r.gl.rowsRead).toHaveLength(LUMA_SAMPLE_H);
    expect(r.gl.rowsRead.map((q) => [q.x, q.w, q.h])).toEqual(Array.from({ length: LUMA_SAMPLE_H }, () => [0, W, 1]));
    expect(r.gl.rowsRead.map((q) => q.y)).toEqual(Array.from({ length: LUMA_SAMPLE_H }, (_v, i) => Math.floor(((i + 0.5) * H) / LUMA_SAMPLE_H)));
    expect(r.answers).toEqual([{ mean: 64, darkPct: 75 }]);
  });

  it('an all-black frame reads mean 0, every sample dark', () => {
    const r = rig();
    r.paint(solid(0));
    r.ask();
    r.sm.render();
    vi.advanceTimersByTime(FOREVER_MS);
    expect(r.answers).toEqual([{ mean: 0, darkPct: 100 }]);
  });

  it('a canvas with fewer rows than the sample grid is still read', () => {
    const r = rig();
    r.el.height = 6; r.gl.height = 6;
    r.ask();
    r.sm.render();
    vi.advanceTimersByTime(FOREVER_MS);
    expect(r.gl.rowsRead).toHaveLength(6);
    expect(r.answers).toEqual([{ mean: 100, darkPct: 0 }]);
  });
});

describe('PERF.async-luma-check - the GL state is left as it was found', () => {
  it('the framebuffer and pack buffer bindings survive the issue and the collect, and nothing else is touched', () => {
    const r = rig();
    const read = {}, draw = {}, pack = r.gl.createBuffer() as object;
    r.gl.autoSignal = false;
    // Whatever the frame leaves bound.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (r.sm as any).worldDrawHook = () => { r.gl.frame = solid(100); r.gl.readFb = read; r.gl.drawFb = draw; r.gl.bindBuffer(r.gl.PIXEL_PACK_BUFFER, pack); };
    r.ask();
    r.sm.render();
    expect(r.gl.state()).toEqual({ read, draw, pack });
    expect(r.gl.state().read).toBe(read);
    expect(r.gl.state().pack).toBe(pack);
    r.gl.signalAll();
    vi.advanceTimersByTime(FOREVER_MS);
    expect(r.answers).toEqual([{ mean: 100, darkPct: 0 }]);
    expect(r.gl.state().read).toBe(read);
    expect(r.gl.state().draw).toBe(draw);
    expect(r.gl.state().pack).toBe(pack);
    const touched = new Set(r.gl.calls.map((c) => c.split(':')[0]));
    expect([...touched].sort()).toEqual(['bindBuffer', 'bindFramebuffer', 'bufferData', 'clientWaitSync', 'createBuffer', 'deleteBuffer', 'deleteSync', 'fenceSync', 'getBufferSubData', 'readPixels']);
  });

  for (const where of ['readPixels', 'getBufferSubData'] as const) {
    it(`a throw from ${where}: null once, the bindings restored, nothing left behind`, () => {
      const r = rig();
      const read = {};
      r.gl.readFb = read;
      r.gl.throwOn = where;
      r.ask();
      expect(() => r.sm.render()).not.toThrow();
      vi.advanceTimersByTime(FOREVER_MS);
      expect(r.answers).toEqual([null]);
      expect(r.gl.state().read).toBe(read);
      expect(r.gl.boundBuffer).toBeNull();
      expect([r.gl.liveSyncs, r.gl.deleted.buffers, r.el.listenerCount()]).toEqual([0, 1, 0]);
    });
  }
});

describe('PERF.async-luma-check - a read that cannot finish', () => {
  it('a context lost while the read is in flight: null once, at once, no delete on the dead context', () => {
    const r = rig();
    r.gl.autoSignal = false;
    r.ask();
    r.sm.render();
    r.gl.lost = true;
    r.el.fire('webglcontextlost');
    expect(r.answers).toEqual([null]);
    vi.advanceTimersByTime(FOREVER_MS);
    expect(r.answers).toEqual([null]);
    expect([r.gl.deleted.buffers, r.gl.deleted.syncs, r.el.listenerCount()]).toEqual([0, 0, 0]);
  });

  it('lost and restored again before the next poll: the dead read is dropped, and the next one works', () => {
    const r = rig();
    r.gl.autoSignal = false;
    r.ask();
    r.sm.render();
    r.gl.lost = true;
    r.el.fire('webglcontextlost');
    r.gl.invalidateObjects();
    r.gl.lost = false;
    r.gl.signalAll();
    vi.advanceTimersByTime(FOREVER_MS);
    expect(r.answers).toEqual([null]);
    expect(r.gl.calls).not.toContain('getBufferSubData');
    r.gl.autoSignal = true;
    r.ask();
    r.sm.render();
    vi.advanceTimersByTime(FOREVER_MS);
    expect(r.answers).toEqual([null, { mean: 100, darkPct: 0 }]);
    expect(r.el.listenerCount()).toBe(0);
  });

  it('a context already lost at the frame: null at once', () => {
    const r = rig();
    r.gl.lost = true;
    r.ask();
    r.sm.render();
    expect(r.answers).toEqual([null]);
    expect(r.el.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a canvas with no size: null at once', () => {
    const r = rig();
    r.el.width = 0; r.gl.width = 0;
    r.ask();
    r.sm.render();
    expect(r.answers).toEqual([null]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a canvas hidden while the read is in flight still gets its sample', () => {
    const r = rig();
    r.gl.autoSignal = false;
    r.ask();
    r.sm.render();
    r.sm.setWorldShown(false);
    r.sm.render();
    r.gl.signalAll();
    vi.advanceTimersByTime(FOREVER_MS);
    expect(r.answers).toEqual([{ mean: 100, darkPct: 0 }]);
    expect([r.gl.liveSyncs, r.el.listenerCount()]).toEqual([0, 0]);
  });

  it('a fence that never signals: null once after the give-up, and no timer or object stays', () => {
    const r = rig();
    r.gl.autoSignal = false;
    r.ask();
    r.sm.render();
    vi.advanceTimersByTime(FOREVER_MS);
    expect(r.answers).toEqual([null]);
    expect(vi.getTimerCount()).toBe(0);
    expect([r.gl.liveSyncs, r.gl.deleted.buffers, r.el.listenerCount()]).toEqual([0, 1, 0]);
  });

  it('a failed wait: null once', () => {
    const r = rig();
    r.gl.failWait = true;
    r.ask();
    r.sm.render();
    vi.advanceTimersByTime(FOREVER_MS);
    expect(r.answers).toEqual([null]);
    expect([r.gl.liveSyncs, r.gl.deleted.buffers]).toEqual([0, 1]);
  });

  it('a newer request while a read is in flight: the older gets null once, its objects are freed, the newer its own frame', () => {
    const r = rig();
    r.gl.autoSignal = false;
    const first: Array<LumaSample | null> = [];
    const second: Array<LumaSample | null> = [];
    r.ask(first);
    r.sm.render();
    r.paint(solid(40));
    r.ask(second);
    expect(first).toEqual([]);
    r.sm.render();
    expect(first).toEqual([null]);
    r.gl.signalAll();
    vi.advanceTimersByTime(FOREVER_MS);
    expect(first).toEqual([null]);
    expect(second).toEqual([{ mean: 40, darkPct: 0 }]);
    expect([r.gl.liveSyncs, r.gl.deleted.syncs, r.gl.deleted.buffers, r.el.listenerCount()]).toEqual([0, 2, 2, 0]);
  });
});

describe('PERF.async-luma-check - the first_minute event', () => {
  function reporter(r: ReturnType<typeof rig>) {
    const events: WorldEvent[] = [];
    const clock = { t: 1000 };
    let asks = 0;
    const rep = new WorldReporter({
      endpoint: 'http://x/client-preworld', build: 'abc1234', trace: 'feedc0de12345678', era: () => 'eor', server: () => 'the-tower',
      now: () => clock.t, send: (_u, b) => { events.push(JSON.parse(b) as WorldEvent); }, cpuProbe: () => 0.8,
      // The full reporter is the one that samples: in the DreamWeave edition that is a `?diag=1` page. Open its gate to read the event.
      allowed: () => true,
    });
    rep.setSources({ screen: () => 'world', canvas: () => r.el, dpr: () => 1, requestLuma: (done) => { asks++; r.sm.requestLumaSample(done); } });
    /** One second: the tick, the frame it asked for, then the collect timers. */
    const second = (collect = true) => { clock.t += 1000; rep.frame(clock.t, true, 5); rep.tick(); r.sm.render(); if (collect) vi.advanceTimersByTime(1000); };
    const minute = () => events.find((e) => e.outcome === 'first_minute') as FirstMinuteEvent;
    return { rep, second, minute, events, asks: () => asks };
  }

  it('sent while a read is in flight, it uses the last finished sample', () => {
    const r = rig();
    const t = reporter(r);
    t.rep.enteredWorld();
    for (let i = 0; i <= LUMA_FIRST_MS / 1000; i++) t.second();
    expect(t.asks()).toBe(1);
    r.gl.autoSignal = false;
    r.paint(solid(0));
    for (let i = 0; i < LUMA_EVERY_MS / 1000; i++) t.second(false);
    expect(t.asks()).toBe(2);
    t.rep.left('logout');
    expect(t.minute()).toMatchObject({ lumaMean: 100, lumaDarkPct: 0 });
    r.gl.signalAll();
    vi.advanceTimersByTime(FOREVER_MS);
    expect([r.gl.liveSyncs, r.el.listenerCount()]).toEqual([0, 0]);
  });

  it('a read that fails does not stop the later samples', () => {
    const r = rig();
    const t = reporter(r);
    t.rep.enteredWorld();
    r.gl.failWait = true;
    for (let i = 0; i <= LUMA_FIRST_MS / 1000; i++) t.second();
    expect(t.asks()).toBe(1);
    r.gl.failWait = false;
    for (let i = 0; i < LUMA_EVERY_MS / 1000; i++) t.second();
    expect(t.asks()).toBe(2);
    t.rep.left('logout');
    expect(t.minute()).toMatchObject({ lumaMean: 100, lumaDarkPct: 0 });
  });

  it('a read that answers after a logout reaches no later session, and the next one still samples', () => {
    const r = rig();
    const t = reporter(r);
    t.rep.enteredWorld();
    r.gl.autoSignal = false;
    for (let i = 0; i <= LUMA_FIRST_MS / 1000; i++) t.second(false);
    expect(t.asks()).toBe(1);
    t.rep.left('logout');
    t.rep.enteredWorld();
    r.gl.signalAll(); // the first session's read answers inside the second one, which has not sampled yet
    vi.advanceTimersByTime(100);
    expect(r.gl.liveSyncs).toBe(0); // it did answer
    t.rep.left('logout');
    t.rep.enteredWorld();
    r.gl.autoSignal = true;
    r.paint(solid(40));
    for (let i = 0; i <= LUMA_FIRST_MS / 1000; i++) t.second();
    expect(t.asks()).toBe(2);
    t.rep.left('logout');
    const minutes = t.events.filter((e) => e.outcome === 'first_minute') as FirstMinuteEvent[];
    expect(minutes.map((m) => m.lumaMean)).toEqual([null, null, 40]);
    expect([r.gl.liveSyncs, r.el.listenerCount()]).toEqual([0, 0]);
  });
});

describe('PERF.async-luma-check - the upstream edition is unchanged', () => {
  it('samples through the 2D canvas inside the frame, with no GL call', () => {
    resetEdition();
    const r = rig();
    const reads: string[] = [];
    stubDocument(reads);
    r.ask();
    r.sm.render();
    expect(reads).toEqual(['drawImage:world-canvas', 'getImageData']);
    expect(r.answers).toEqual([{ mean: 0, darkPct: 100 }]);
    expect(r.gl.calls).toEqual(['worldDraw']);
  });
});
