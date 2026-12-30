/**
 * DreamWeave front door preview: the kit's DOM / GPU lifecycle through its
 * seams (the acgl2 stage, frame scheduler, ResizeObserver, devicePixelRatio)
 * with no WebGL: listeners, the frame loop (a frame only when something
 * changes), context loss / restore, dispose, the resize echo guard and cap,
 * the no-WebGL status, and what the doll's view receives (figure, camera,
 * light, pose, emitters, held items). Nothing is fetched (no set calls are made).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  ANIMATION_RETRY_MS, ASSETS_LOOK_MS, ASSETS_MIN_LOOKS, createCharacterPreview, createLookPreview, MAX_BUFFER_SIDE, type FrameScheduler, type PreviewAnimator,
} from '../packages/renderer/src/dreamweave/frontdoor/preview/kit.js';
import { DoorLinks, type DoorQueue } from '../packages/renderer/src/dreamweave/frontdoor/doorLinks.js';
import { PreviewController, type PreviewStatus, type ShownFigure } from '../packages/renderer/src/dreamweave/frontdoor/preview/controller.js';
import type { PreviewStage, StageHooks } from '../packages/renderer/src/dreamweave/frontdoor/preview/stage.js';
import type { CreatureFigure, CreatureView } from '../packages/renderer/src/dreamweave/acgl2/creatureViews.js';
import { appearanceZoomedInCamera, appearanceZoomedOutCamera, APPEARANCE_INITIAL_HEADING, CHARGEN_VIEW_LIGHT_DIRECTION, CHARGEN_VIEW_LIGHT_INTENSITY } from '../packages/renderer/src/ui/ChargenAppearanceView.js';

/** A canvas stand-in: an EventTarget that counts its live listeners and records each size it is given. */
class FakeCanvas extends EventTarget {
  sizes: Array<[number, number]> = [];
  private w = 300;
  private h = 150;
  clientWidth = 300;
  clientHeight = 150;
  style: Record<string, string> = {};
  parentElement: { clientWidth: number; clientHeight: number } | null = null;
  readonly live = new Map<string, number>();
  get width(): number { return this.w; }
  set width(v: number) { this.w = v; }
  get height(): number { return this.h; }
  set height(v: number) { this.h = v; this.sizes.push([this.w, v]); }
  override addEventListener(type: string, fn: EventListenerOrEventListenerObject | null, opts?: AddEventListenerOptions | boolean): void {
    this.live.set(type, (this.live.get(type) ?? 0) + 1);
    super.addEventListener(type, fn, opts);
  }
  override removeEventListener(type: string, fn: EventListenerOrEventListenerObject | null, opts?: EventListenerOptions | boolean): void {
    this.live.set(type, (this.live.get(type) ?? 0) - 1);
    super.removeEventListener(type, fn, opts);
  }
  setPointerCapture(): void { /* no-op */ }
  /** Every `clearRect` of the 2D context, as `x y w h`. */
  cleared: string[] = [];
  getContext(kind: string): { clearRect(x: number, y: number, w: number, h: number): void } | null {
    return kind === '2d' ? { clearRect: (x, y, w, h) => { this.cleared.push(`${x} ${y} ${w} ${h}`); } } : null;
  }
  get listenerCount(): number { return [...this.live.values()].reduce((a, b) => a + b, 0); }
}

/** The doll's view: records what the kit hands it. */
class FakeView {
  closed = false;
  figures: CreatureFigure[] = [];
  items: Array<{ item: CreatureFigure; location: number; placement?: number }> = [];
  poses: Array<{ frames: unknown; heading: number }> = [];
  cameras: Array<readonly number[]> = [];
  lights: Array<{ dir: readonly number[]; intensity: number }> = [];
  draws = 0;
  steps: number[] = [];
  emitters: Array<{ id: number; part: number; offset: unknown }> = [];
  destroyed: number[] = [];
  refuse = false;
  /** Draws answer false (a lost context keeps the last frame). */
  drawOk = true;
  setFigure(f: CreatureFigure): boolean { if (this.refuse) return false; this.figures.push(f); return true; }
  attachItem(item: CreatureFigure, location: number, placement?: number): boolean { this.items.push({ item, location, placement }); return true; }
  setPose(frames: unknown, heading: number): boolean { this.poses.push({ frames, heading }); return true; }
  setCamera(position: readonly number[]): void { this.cameras.push([...position]); }
  setLight(dir: readonly number[], intensity: number): void { this.lights.push({ dir, intensity }); }
  setPartLighting(): boolean { return true; }
  draw(): boolean { if (this.drawOk) this.draws++; return this.drawOk; }
  startEmitter(id: number, part: number, offset: unknown): number { this.emitters.push({ id, part, offset }); return this.emitters.length; }
  stopEmitter(): boolean { return true; }
  destroyEmitter(h: number): boolean { this.destroyed.push(h); return true; }
  emitterLive(): boolean { return false; }
  stepParticles(dt: number): void { this.steps.push(dt); }
  close(): void { this.closed = true; }
}

function fakeStage() {
  const st = { view: new FakeView(), disposed: 0, opens: 0, hooks: null as StageHooks | null, lost: false };
  const stage: PreviewStage = {
    open: () => { st.opens++; return st.view as unknown as CreatureView; },
    get lost() { return st.lost; },
    dispose: () => { st.disposed++; },
  };
  return { st, factory: (_dats: unknown, hooks: StageHooks) => { st.hooks = hooks; return Promise.resolve(stage); } };
}

function fakeFrames() {
  const pending = new Map<number, (now: number) => void>();
  let next = 1, now = 0;
  const sched: FrameScheduler = {
    request: (cb) => { const id = next++; pending.set(id, cb); return id; },
    cancel: (id) => { pending.delete(id); },
  };
  return {
    sched, pending,
    /** Run every pending frame once (16 ms apart). */
    step() { now += 16; const cbs = [...pending.values()]; pending.clear(); for (const cb of cbs) cb(now); },
  };
}

class FakeRO {
  static last: FakeRO | null = null;
  disconnected = false;
  observed: unknown[] = [];
  constructor(readonly cb: (entries: ReadonlyArray<ResizeObserverEntry>) => void) { FakeRO.last = this; }
  observe(t: unknown): void { this.observed.push(t); }
  disconnect(): void { this.disconnected = true; }
  /** Report a CSS content size. */
  fire(w: number, h: number): void { this.cb([{ contentBoxSize: [{ inlineSize: w, blockSize: h }] } as unknown as ResizeObserverEntry]); }
}

const noTimers = { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false };

const FIGURE: CreatureFigure = { setupId: 0x02000001 };

/** A kit with a fake stage; `showFigure` is how the controller hands it a built figure. */
async function make(opts: { dpr?: number; animator?: ReturnType<typeof fakeAnimator>; timers?: ReturnType<typeof manualTimers>; links?: DoorLinks } = {}) {
  const canvas = new FakeCanvas();
  const stage = fakeStage();
  const frames = fakeFrames();
  const timers = opts.timers;
  let show!: (f: ShownFigure) => unknown;
  const animator = opts.animator ?? fakeAnimator();
  const fetch = vi.fn(async () => new Response('', { status: 500 }));
  const kit = createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
    fetch, env: timers ? { ...timers, intentAllowed: () => false } : noTimers, frames: frames.sched, ResizeObserver: FakeRO as never, devicePixelRatio: () => opts.dpr ?? 1,
    createStage: stage.factory as never, ...(opts.links ? { links: opts.links } : {}),
    createAnimator: () => animator as unknown as PreviewAnimator,
    createController: (figures, s, env) => { show = s; return new PreviewController(figures, s, env); },
  });
  await kit.debug.ready;
  const showFigure = (f: Partial<ShownFigure> = {}) => show({ figure: FIGURE, held: [], heritage: 1, gender: 1, kind: 'appearance', ...f });
  return { canvas, stage, frames, fetch, kit, ro: FakeRO.last!, animator, showFigure, view: stage.st.view };
}

/** An animator stand-in: `start` succeeds once `startable` is true; while playing, every update poses. */
function fakeAnimator() {
  const a = {
    startable: true, starts: 0, mode: null as 'idle' | 'rest' | null, heritages: [] as number[], frameList: [{ marker: 1 }] as unknown[],
    bindHeritage(h: number) { a.heritages.push(h); },
    frames() { return a.mode ? a.frameList : []; },
    start() { a.starts++; if (!a.startable) return false; a.mode = 'idle'; return true; },
    stop() { a.mode = 'rest'; return true; },
    update(dt: number) { return a.mode === 'idle' && dt > 0; },
    get playing() { return a.mode === 'idle'; },
    get currentMode() { return a.mode; },
    dispose() { a.mode = null; },
  };
  return a;
}

function manualTimers() {
  let now = 0, next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    timers,
    setTimer: (fn: () => void, ms: number) => { const id = next++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer: (h: unknown) => { timers.delete(h as number); },
    advance(ms: number) { now += ms; for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); } },
  };
}

describe('front door preview kit input', () => {
  const ptr = (type: string, x: number, id = 1): Event => Object.assign(new Event(type), { pointerId: id, clientX: x });

  it('dragging right turns the figure counter-clockwise seen from above (negative heading), dragging left the other way; both views share the kit', async () => {
    const { canvas, kit } = await make();
    const h0 = kit.debug.heading();
    canvas.dispatchEvent(ptr('pointerdown', 100));
    canvas.dispatchEvent(ptr('pointermove', 150)); // 50 px right
    const right = kit.debug.heading() - h0;
    expect(right).toBeCloseTo(-50 * 0.01 * (180 / Math.PI), 6);
    canvas.dispatchEvent(ptr('pointermove', 100)); // back to the start: net zero
    expect(kit.debug.heading()).toBeCloseTo(h0, 6);
    canvas.dispatchEvent(ptr('pointermove', 70)); // 30 px left of the start
    expect(kit.debug.heading() - h0).toBeCloseTo(30 * 0.01 * (180 / Math.PI), 6);
    canvas.dispatchEvent(ptr('pointerup', 70));
    canvas.dispatchEvent(ptr('pointermove', 400)); // no drag in progress: no turn
    expect(kit.debug.heading() - h0).toBeCloseTo(30 * 0.01 * (180 / Math.PI), 6);
    kit.dispose();
  });

  it('the turn buttons\' rotate() is unchanged: positive is clockwise from above', async () => {
    const { kit } = await make();
    const h0 = kit.debug.heading();
    kit.rotate(Math.PI / 8);
    expect(kit.debug.heading() - h0).toBeCloseTo(22.5, 6);
    kit.dispose();
  });
});

describe('front door preview kit lifecycle', () => {
  it('draws only when something changed, and idles the frame loop otherwise', async () => {
    const { frames, kit, view, showFigure, animator } = await make();
    animator.startable = false; // no idle loop: only changes move the doll
    showFigure();
    expect(frames.pending.size).toBe(1); // the first draw
    frames.step();
    expect(view.draws).toBe(1);
    expect(frames.pending.size).toBe(0); // nothing moves: no frame requested
    kit.rotate(0.5);
    expect(frames.pending.size).toBe(1);
    frames.step();
    expect(view.draws).toBe(2);
    expect(frames.pending.size).toBe(0);
    kit.rotate(0); // no change, no frame
    expect(frames.pending.size).toBe(0);
    kit.zoom(1); // the zoom eases in over several frames, then the loop idles again
    let n = 0;
    while (frames.pending.size && n < 200) { frames.step(); n++; }
    expect(n).toBeGreaterThan(2);
    expect(n).toBeLessThan(200);
    kit.dispose();
  });

  it('context loss stops the loop; restore starts it again with a redraw', async () => {
    const { stage, frames, kit, view, showFigure, animator } = await make();
    animator.startable = false;
    showFigure();
    frames.step();
    stage.st.hooks!.onLost();
    kit.rotate(1);
    expect(frames.pending.size).toBe(0);
    stage.st.hooks!.onRestored();
    expect(frames.pending.size).toBe(1);
    const before = view.draws;
    frames.step();
    expect(view.draws).toBe(before + 1);
    kit.dispose();
  });

  it('dispose() removes every listener, closes the view and the stage once, disconnects the observer, leaves no frame; twice is a no-op', async () => {
    const { canvas, stage, frames, kit, ro, view, showFigure } = await make();
    showFigure();
    expect(canvas.listenerCount).toBeGreaterThan(0);
    expect(ro.observed).toEqual([canvas]);
    kit.rotate(1);
    expect(frames.pending.size).toBe(1);
    kit.dispose();
    expect(canvas.listenerCount).toBe(0);
    expect([...canvas.live.values()].every((v) => v === 0)).toBe(true);
    expect(stage.st.disposed).toBe(1);
    expect(view.closed).toBe(true);
    expect(ro.disconnected).toBe(true);
    expect(frames.pending.size).toBe(0);
    kit.dispose();
    expect(stage.st.disposed).toBe(1);
    kit.rotate(1); kit.zoom(1);
    stage.st.hooks!.onRestored();
    expect(frames.pending.size).toBe(0);
  });

  it('a stage that arrives after dispose() is disposed, never kept', async () => {
    const canvas = new FakeCanvas();
    let resolve!: (s: PreviewStage) => void;
    const late = new Promise<PreviewStage>((r) => { resolve = r; });
    const kit = createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
      fetch: vi.fn(), env: noTimers, frames: fakeFrames().sched, ResizeObserver: null, createStage: () => late,
    });
    kit.dispose();
    const stage = fakeStage();
    resolve({ open: () => null, lost: false, dispose: () => { stage.st.disposed++; } });
    await kit.debug.ready;
    expect(stage.st.disposed).toBe(1);
  });

  it('dispose() tells a stage still being built to give up, and its refusal is then nobody\'s status', async () => {
    const canvas = new FakeCanvas();
    let signal: AbortSignal | undefined;
    let refuse!: (e: Error) => void;
    const kit = createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
      fetch: vi.fn(), env: noTimers, frames: fakeFrames().sched, ResizeObserver: null,
      createStage: (_dats, hooks) => { signal = hooks.signal; return new Promise<PreviewStage>((_r, reject) => { refuse = reject; }); },
    });
    expect(signal?.aborted).toBe(false);
    kit.dispose();
    expect(signal?.aborted).toBe(true);
    refuse(new Error('closed'));
    await kit.debug.ready;
    expect(kit.debug.stage()).toBeNull();
  });

  /** A kit closed while its stage is still being built, then refused. */
  function closedWhileBuilding() {
    let refuse!: (e: Error) => void;
    const fetch = vi.fn(async () => new Response('', { status: 500 }));
    const kit = createCharacterPreview(new FakeCanvas() as unknown as HTMLCanvasElement, {
      fetch, env: noTimers, frames: fakeFrames().sched, ResizeObserver: null,
      createStage: () => new Promise<PreviewStage>((_r, reject) => { refuse = reject; }),
    });
    return { kit, fetch, refuse: () => { kit.dispose(); refuse(new Error('closed')); } };
  }

  it('a stage that refuses after dispose() does not turn the kit unavailable', async () => {
    const c = closedWhileBuilding();
    c.refuse();
    await c.kit.debug.ready;
    const status = vi.fn();
    c.kit.onStatus(status);
    expect(status).not.toHaveBeenCalled();
  });

  it('swatch colours asked of a closed preview are all absent and fetch nothing', async () => {
    const c = closedWhileBuilding();
    const colours = c.kit.swatchColors(1, 1, [{ kind: 'hair', index: 0 }]);
    c.refuse();
    await expect(colours).resolves.toEqual([null]);
    expect(c.fetch).not.toHaveBeenCalled();
  });

  it('a figure asked for while the context is lost is held and shown when it is restored', async () => {
    const { stage, showFigure, view } = await make();
    stage.st.hooks!.onLost();
    view.refuse = true; // a lost context takes no figure
    expect(showFigure({ figure: { setupId: 0x02000002 } })).toMatchObject({ ok: true, misses: [] });
    expect(showFigure({ figure: { setupId: 0x02000003 } })).toMatchObject({ ok: true });
    expect(view.figures).toEqual([]);
    view.refuse = false;
    stage.st.hooks!.onRestored();
    expect(view.figures.map((f) => f.setupId)).toEqual([0x02000003]); // the last one asked for
  });

  it('a figure asked for while the context is lost blanks the view: the last character does not stand under the new name', async () => {
    const { canvas, stage, showFigure } = await make();
    showFigure();
    expect(canvas.cleared).toEqual([]);
    stage.st.hooks!.onLost();
    expect(canvas.cleared).toEqual([]); // the loss alone keeps the last good frame
    showFigure({ figure: { setupId: 0x02000002 } });
    expect(canvas.cleared).toEqual([`0 0 ${canvas.width} ${canvas.height}`]);
  });

  it('a held figure whose stage did not come back is reported, not left answered as shown', async () => {
    const { kit, stage, showFigure, view } = await make();
    const status = vi.fn();
    kit.onStatus(status);
    stage.st.hooks!.onLost();
    showFigure();
    view.refuse = true;
    view.closed = true; // the failed restore closed every view
    stage.st.hooks!.onRestored();
    expect(status).toHaveBeenCalledWith(expect.objectContaining({ state: 'unavailable' }));
  });

  it('the look entry has the same lifecycle', async () => {
    const canvas = new FakeCanvas();
    const stage = fakeStage();
    const frames = fakeFrames();
    const kit = createLookPreview(canvas as unknown as HTMLCanvasElement, {
      fetch: vi.fn(), env: noTimers, frames: frames.sched, ResizeObserver: FakeRO as never, createStage: stage.factory as never,
    });
    await kit.debug.ready;
    kit.dispose();
    expect(canvas.listenerCount).toBe(0);
    expect(stage.st.disposed).toBe(1);
    expect(FakeRO.last!.disconnected).toBe(true);
  });
});

describe('front door preview kit sizing', () => {
  it('sizes the buffer to CSS x devicePixelRatio and ignores the echo of an unsized canvas', async () => {
    const { canvas, ro, kit } = await make({ dpr: 2 });
    expect([canvas.width, canvas.height]).toEqual([600, 300]);
    // An unsized canvas: its CSS box follows its own attributes. A ResizeObserver fires only when that box
    // changes, so report it each time it differs from the last report (as the browser would).
    let reported = [300, 150];
    for (let i = 0; i < 6; i++) {
      if (canvas.width === reported[0] && canvas.height === reported[1]) break;
      reported = [canvas.width, canvas.height];
      ro.fire(reported[0], reported[1]);
    }
    expect([canvas.width, canvas.height]).toEqual([600, 300]);
    // A real layout change still resizes.
    ro.fire(400, 200);
    expect([canvas.width, canvas.height]).toEqual([800, 400]);
    // Same size again: no resize at all.
    const calls = canvas.sizes.length;
    ro.fire(400, 200);
    expect(canvas.sizes.length).toBe(calls);
    kit.dispose();
  });

  it('honours a real resize to exactly devicePixelRatio x the buffer (only the callback right after our own resize can be an echo)', async () => {
    const { canvas, ro, kit } = await make({ dpr: 2 });
    expect([canvas.width, canvas.height]).toEqual([600, 300]);
    ro.fire(300, 150); // the observer's first report: the real CSS box, not an echo
    expect([canvas.width, canvas.height]).toEqual([600, 300]);
    ro.fire(600, 300); // a layout change to exactly the old buffer size
    expect([canvas.width, canvas.height]).toEqual([1200, 600]);
    kit.dispose();
  });

  it('caps each side at MAX_BUFFER_SIDE', async () => {
    const { canvas, ro, kit } = await make({ dpr: 3 });
    ro.fire(5000, 100);
    expect([canvas.width, canvas.height]).toEqual([MAX_BUFFER_SIDE, 300]);
    kit.dispose();
  });

  it('falls back to the parent when the canvas has no box yet', () => {
    const canvas = new FakeCanvas();
    canvas.clientWidth = 0; canvas.clientHeight = 0;
    canvas.parentElement = { clientWidth: 320, clientHeight: 480 };
    const kit = createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
      fetch: vi.fn(), env: noTimers, frames: fakeFrames().sched, ResizeObserver: null, devicePixelRatio: () => 1,
      createStage: fakeStage().factory as never,
    });
    expect([canvas.width, canvas.height]).toEqual([320, 480]);
    kit.dispose();
  });
});

describe('front door preview kit without WebGL', () => {
  it('reports unavailable to every subscriber (before and after the stage failed), fetches nothing, and stays inert', async () => {
    const canvas = new FakeCanvas();
    const fetch = vi.fn();
    const frames = fakeFrames();
    const kit = createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
      fetch, env: noTimers, frames: frames.sched, ResizeObserver: FakeRO as never,
      createStage: () => Promise.reject(new Error('Error creating WebGL context.')),
    });
    const early: PreviewStatus[] = [];
    kit.onStatus((s) => early.push(s));
    await kit.debug.ready;
    const reason = 'WebGL is not available (Error creating WebGL context.)';
    expect(early).toEqual([{ state: 'unavailable', reason }]);
    const late: PreviewStatus[] = [];
    kit.onStatus((s) => late.push(s));
    expect(late).toEqual([{ state: 'unavailable', reason }]);
    await kit.setAppearance(1, 1, {} as never);
    kit.prefetchIntent({ shirtStyle: 1 });
    kit.rotate(1);
    await expect(kit.swatchColors(1, 1, [{ kind: 'hair', index: 0 }])).resolves.toEqual([null]);
    expect(fetch).not.toHaveBeenCalled();
    expect(frames.pending.size).toBe(0);
    expect(kit.debug.stage()).toBeNull();
    kit.dispose();
  });
});

describe('front door preview kit animation', () => {
  it('keeps requesting frames while the idle animation plays, and stops in the rest pose', async () => {
    const { frames, kit, view, showFigure } = await make();
    frames.step(); // the stage-ready frame: nothing to draw yet
    expect(frames.pending.size).toBe(0);
    showFigure();
    for (let i = 0; i < 30; i++) {
      expect(frames.pending.size, `frame ${i}`).toBe(1);
      frames.step();
    }
    expect(view.draws).toBeGreaterThanOrEqual(30); // each idle frame is drawn
    kit.zoom(4); // past half zoom: the rest pose
    let n = 0;
    while (frames.pending.size && n < 200) { frames.step(); n++; }
    expect(frames.pending.size).toBe(0);
    expect(n).toBeLessThan(200);
    kit.zoom(-4); // back out: the idle loop resumes
    for (let i = 0; i < 60; i++) frames.step();
    expect(frames.pending.size).toBe(1);
    kit.dispose();
    expect(frames.pending.size).toBe(0);
  });

  it('an animation that cannot start yet is tried again on a timer until it plays', async () => {
    const animator = fakeAnimator();
    animator.startable = false;
    const t = manualTimers();
    const { frames, kit, showFigure } = await make({ animator, timers: t });
    showFigure();
    frames.step();
    expect(frames.pending.size).toBe(0); // nothing plays, nothing moves
    const tried = animator.starts;
    expect(tried).toBeGreaterThanOrEqual(1);
    t.advance(ANIMATION_RETRY_MS);
    expect(animator.starts).toBeGreaterThan(tried); // tried again on the timer, still not startable
    expect(animator.playing).toBe(false);
    animator.startable = true; // its file arrived
    t.advance(ANIMATION_RETRY_MS);
    expect(animator.playing).toBe(true);
    expect(frames.pending.size).toBe(1);
    frames.step();
    expect(frames.pending.size).toBe(1); // playing: the loop keeps going
    kit.dispose();
    expect(t.timers.size).toBe(0);
  });

  it('dispose() cancels a pending animation retry', async () => {
    const animator = fakeAnimator();
    animator.startable = false;
    const t = manualTimers();
    const { kit, showFigure } = await make({ animator, timers: t });
    showFigure();
    expect([...t.timers.values()].length).toBeGreaterThan(0);
    const tried = animator.starts;
    kit.dispose();
    t.advance(10_000);
    expect(animator.starts).toBe(tried);
  });
});

describe('front door preview kit: what the acgl2 view receives', () => {
  it('the figure at the world ObjScale, the retail camera scaled with it, the one light, the animator frames and the heading', async () => {
    const { frames, kit, view, showFigure, animator } = await make();
    const r = showFigure({ heritage: 2, objScale: 1.2, figure: { setupId: 7, desc: { animPartChanges: [{ partIndex: 3, partId: 9 }] } } }) as { ok: boolean };
    expect(r.ok).toBe(true);
    expect(view.figures).toHaveLength(1);
    expect(view.figures[0]).toMatchObject({ setupId: 7, objScale: 1.2, desc: { animPartChanges: [{ partIndex: 3, partId: 9 }] } });
    expect(animator.heritages).toEqual([2]);
    frames.step();
    // Zoomed out: the table's full-body camera, scaled about the origin with the figure.
    const out = appearanceZoomedOutCamera(2);
    expect(view.cameras.at(-1)!.map((v, i) => v)).toEqual([out[0] * 1.2, out[1] * 1.2, out[2] * 1.2]);
    expect(view.lights.at(-1)).toEqual({ dir: CHARGEN_VIEW_LIGHT_DIRECTION, intensity: CHARGEN_VIEW_LIGHT_INTENSITY });
    expect(view.poses.at(-1)).toEqual({ frames: animator.frameList, heading: APPEARANCE_INITIAL_HEADING });
    kit.rotate(Math.PI / 2);
    frames.step();
    expect(view.poses.at(-1)!.heading).toBeCloseTo(APPEARANCE_INITIAL_HEADING + 90, 6);
    // Zoomed in: the face camera.
    kit.zoom(4);
    for (let i = 0; i < 400 && frames.pending.size; i++) frames.step();
    const inn = appearanceZoomedInCamera(2);
    expect(view.cameras.at(-1)!.map((v) => Math.round(v * 1e9) / 1e9)).toEqual([inn[0] * 1.2, inn[1] * 1.2, inn[2] * 1.2].map((v) => Math.round(v * 1e9) / 1e9));
    kit.dispose();
  });

  it('no animation on the sequence poses the rest placement (null frames); particles step with the draw', async () => {
    const { frames, kit, view, showFigure, animator } = await make();
    animator.startable = false;
    showFigure();
    frames.step();
    expect(view.poses.at(-1)!.frames).toBeNull();
    expect(view.steps.length).toBeGreaterThanOrEqual(1);
    kit.dispose();
  });

  it('the held items hang on the new figure, in order, with their location and placement', async () => {
    const { kit, view, showFigure } = await make();
    const sword: CreatureFigure = { setupId: 100 };
    const shield: CreatureFigure = { setupId: 101 };
    showFigure({ held: [{ figure: sword, location: 1, placement: 2 }, { figure: shield, location: 2, placement: 0 }] });
    expect(view.items.map((i) => [i.item.setupId, i.location, i.placement])).toEqual([[100, 1, 2], [101, 2, 0]]);
    kit.dispose();
  });

  it('a figure the view refuses is not shown: the answer is not ok and nothing is drawn', async () => {
    const { frames, kit, view, showFigure } = await make();
    view.refuse = true;
    const r = showFigure() as { ok: boolean };
    expect(r.ok).toBe(false);
    frames.step();
    expect(view.draws).toBe(0);
    kit.dispose();
  });

  it('a view the instance closed leaves the doll absent: the canvas is blanked and every subscriber hears unavailable once', async () => {
    const { frames, kit, view, showFigure } = await make();
    const seen: PreviewStatus[] = [];
    kit.onStatus((s) => seen.push(s));
    showFigure();
    frames.step();
    expect(view.draws).toBe(1);
    view.closed = true;
    kit.rotate(1);
    frames.step();
    expect(seen).toEqual([{ state: 'unavailable', reason: 'The 3D view stopped working.' }]);
    const draws = view.draws;
    kit.rotate(1);
    for (let i = 0; i < 3; i++) frames.step();
    expect(view.draws).toBe(draws); // nothing is drawn any more
    expect(frames.pending.size).toBe(0);
    expect(seen).toHaveLength(1); // and nobody hears it twice
    kit.dispose();
  });

  it('a draw that answers false (a lost context) keeps the last frame and does not stop the doll', async () => {
    const { frames, kit, view, showFigure } = await make();
    showFigure();
    frames.step();
    view.drawOk = false;
    kit.rotate(1);
    frames.step();
    view.drawOk = true;
    kit.rotate(1);
    frames.step();
    expect(view.draws).toBe(2);
    expect(kit.debug.frames()).toBe(2);
    kit.dispose();
  });
});

describe('while the world\'s programs link (frontdoor/doorLinks.ts)', () => {
  /** A game queue the test drives by hand, on a gate at the door. */
  function linking(busy = true) {
    const q = {
      inFlight: false as boolean, busy, quiet: [] as Array<() => void>, hold: null as DoorQueue['hold'], whenQuiet(fn: () => void): void { q.quiet.push(fn); },
      shortestFirst: null as DoorQueue['shortestFirst'], topTier: null as DoorQueue['topTier'], covered: null as DoorQueue['covered'],
    };
    const links = new DoorLinks(), door = { at: true };
    links.open(q, () => door.at);
    links.planned();
    /** Whether the queue may dispatch now. */
    const free = (): boolean => !q.hold!();
    const quieten = (): void => { q.inFlight = false; for (const fn of q.quiet.splice(0)) fn(); };
    return { q, links, door, free, quieten };
  }
  async function shown(busy = true) {
    const l = linking(busy), timers = manualTimers();
    const k = await make({ links: l.links, timers });
    const seen: string[] = [];
    k.kit.onStatus((s) => seen.push(s.state));
    k.showFigure();
    k.frames.step();
    const updates = vi.spyOn(k.animator, 'update');
    const looks = (n: number): void => { for (let i = 0; i < n; i++) timers.advance(ASSETS_LOOK_MS); };
    return { ...l, ...k, seen, updates, looks };
  }

  it('says so, draws one picture for each request and does not move; when the links are done it moves and the text leaves', async () => {
    const t = await shown();
    expect(t.seen).toEqual(['assets']);
    expect(t.view.draws).toBe(1);
    for (let i = 0; i < 5; i++) t.frames.step();
    expect([t.view.draws, t.frames.pending.size, t.updates.mock.calls.length]).toEqual([1, 0, 0]);
    t.kit.rotate(1);
    t.frames.step();
    t.frames.step();
    expect([t.view.draws, t.frames.pending.size]).toEqual([2, 0]);
    expect(t.free()).toBe(true); // a picture holds the queue only while it is drawn
    t.looks(5);
    expect(t.seen).toEqual(['assets']);
    t.q.busy = false;
    t.looks(1);
    expect(t.seen).toEqual(['assets', 'ready']);
    t.frames.step();
    t.frames.step();
    expect(t.updates.mock.calls.length).toBeGreaterThan(0);
    expect(t.view.draws).toBeGreaterThan(2);
  });

  it('the text stays for a few looks even when the links end at once', async () => {
    const t = await shown();
    t.q.busy = false;
    t.looks(ASSETS_MIN_LOOKS - 1);
    expect(t.seen).toEqual(['assets']);
    t.looks(1);
    expect(t.seen).toEqual(['assets', 'ready']);
  });

  it('a picture wanted while a link is in flight is drawn when it is done, under a hold', async () => {
    const t = await shown();
    t.q.inFlight = true;
    t.kit.rotate(1);
    t.frames.step();
    expect([t.view.draws, t.free()]).toEqual([1, false]);
    t.quieten();
    await Promise.resolve();
    await Promise.resolve();
    expect([t.view.draws, t.free()]).toEqual([2, true]);
  });

  it('the stage is not asked for before the link in flight is done, and holds the queue until it is up', async () => {
    const l = linking();
    l.q.inFlight = true;
    let asked = 0, up!: (s: PreviewStage) => void, hooks!: StageHooks;
    const kit = createCharacterPreview(new FakeCanvas() as unknown as HTMLCanvasElement, {
      links: l.links, fetch: vi.fn(), env: noTimers, frames: fakeFrames().sched, ResizeObserver: null,
      createStage: (_dats, h) => { asked++; hooks = h; return new Promise<PreviewStage>((r) => { up = r; }); },
    });
    expect([asked, l.free()]).toEqual([0, false]);
    l.quieten();
    await Promise.resolve();
    await Promise.resolve();
    expect([asked, l.free()]).toEqual([1, false]);
    up({ open: () => null, lost: false, dispose: () => undefined });
    await kit.debug.ready;
    expect(l.free()).toBe(true);
    // The stage's restore takes its turn through the kit, so closing the preview ends it too.
    expect(hooks.turn!().now).toBe(true);
    expect(l.free()).toBe(false);
    kit.dispose();
    expect(l.free()).toBe(true);
  });

  it('the figure\'s files are fetched while the stage waits for its turn, and only while links remain', async () => {
    for (const busy of [true, false]) {
      const l = linking(busy);
      l.q.inFlight = busy;
      const fetch = vi.fn(async () => new Response('', { status: 500 }));
      const kit = createCharacterPreview(new FakeCanvas() as unknown as HTMLCanvasElement, {
        links: l.links, fetch, env: noTimers, frames: fakeFrames().sched, ResizeObserver: null,
        createStage: () => new Promise<PreviewStage>(() => undefined),
      });
      void kit.setAppearance(1, 1, {} as never);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect([busy, fetch.mock.calls.length > 0]).toEqual([busy, busy]);
      kit.dispose();
    }
  });

  it('a stage factory that throws leaves no hold', async () => {
    const l = linking();
    const kit = createCharacterPreview(new FakeCanvas() as unknown as HTMLCanvasElement, {
      links: l.links, fetch: vi.fn(), env: noTimers, frames: fakeFrames().sched, ResizeObserver: null,
      createStage: () => { throw new Error('no'); },
    });
    await kit.debug.ready;
    expect(l.free()).toBe(true);
    kit.dispose();
  });

  it('links queued after the preview was made: it says so at its next frame', async () => {
    const l = linking(false), timers = manualTimers();
    const t = await make({ links: l.links, timers });
    const seen: string[] = [];
    t.kit.onStatus((s) => seen.push(s.state));
    l.q.busy = true;
    t.showFigure();
    t.frames.step();
    t.frames.step();
    expect(seen).toEqual(['assets']);
  });

  it('the text gives way to the loading one when a figure was asked for and nothing has been said', async () => {
    const l = linking(), timers = manualTimers();
    const kit = createCharacterPreview(new FakeCanvas() as unknown as HTMLCanvasElement, {
      links: l.links, fetch: vi.fn(async () => new Response('', { status: 500 })), env: { ...timers, intentAllowed: () => false }, frames: fakeFrames().sched, ResizeObserver: null,
      createStage: () => new Promise<PreviewStage>(() => undefined),
    });
    const seen: string[] = [];
    kit.onStatus((s) => seen.push(s.state));
    void kit.setAppearance(1, 1, {} as never);
    l.q.busy = false;
    for (let i = 0; i < ASSETS_MIN_LOOKS; i++) timers.advance(ASSETS_LOOK_MS);
    expect(seen).toEqual(['assets', 'loading']);
    kit.dispose();
  });

  it('the kit\'s own controller waits for a turn before it shows a figure', async () => {
    const l = linking();
    const stage = fakeStage();
    const kit = createCharacterPreview(new FakeCanvas() as unknown as HTMLCanvasElement, {
      links: l.links, fetch: vi.fn(), env: noTimers, frames: fakeFrames().sched, ResizeObserver: null,
      createStage: stage.factory as never, createAnimator: () => fakeAnimator() as unknown as PreviewAnimator,
    });
    await kit.debug.ready;
    l.q.inFlight = true;
    const present = (kit.debug.controller as unknown as { present(gen: number, f: ShownFigure, s: PreviewStatus): Promise<void> }).present.bind(kit.debug.controller);
    const done = present(0, { figure: FIGURE, held: [], heritage: 1, gender: 1, kind: 'appearance' }, { state: 'ready' });
    await Promise.resolve();
    expect(stage.st.view.figures).toEqual([]);
    l.quieten();
    await done;
    expect(stage.st.view.figures).toEqual([expect.objectContaining(FIGURE)]);
    kit.dispose();
  });

  it('a stage that fails, and a preview closed while it is built, leave no hold', async () => {
    for (const end of ['fails', 'closed'] as const) {
      const l = linking();
      let fail!: (e: Error) => void;
      const kit = createCharacterPreview(new FakeCanvas() as unknown as HTMLCanvasElement, {
        links: l.links, fetch: vi.fn(), env: noTimers, frames: fakeFrames().sched, ResizeObserver: null,
        createStage: () => new Promise<PreviewStage>((_r, j) => { fail = j; }),
      });
      expect([end, l.free()]).toEqual([end, false]);
      if (end === 'fails') { fail(new Error('the context was lost')); await kit.debug.ready; } else kit.dispose();
      expect([end, l.free()]).toEqual([end, true]);
    }
  });

  it('a preview closed while a picture waits for its turn leaves no hold and draws nothing', async () => {
    const t = await shown();
    t.q.inFlight = true;
    t.kit.rotate(1);
    t.frames.step();
    t.kit.dispose();
    expect(t.free()).toBe(true);
    t.quieten();
    await Promise.resolve();
    await Promise.resolve();
    expect(t.view.draws).toBe(1);
  });

  it('a figure the controller shows while a link is in flight waits for its turn, and a show that throws leaves no hold', async () => {
    const l = linking();
    l.q.inFlight = true;
    const calls: boolean[] = [];
    const controller = new PreviewController({} as never, () => { calls.push(l.free()); if (calls.length > 1) throw new Error('boom'); return { ok: true, misses: [] }; }, noTimers, () => l.links.lease());
    const present = (controller as unknown as { present(gen: number, f: ShownFigure, s: PreviewStatus): Promise<void> }).present.bind(controller);
    const first = present(0, {} as ShownFigure, { state: 'ready' });
    await Promise.resolve();
    expect(calls).toEqual([]);
    l.quieten();
    await first;
    expect([calls, l.free()]).toEqual([[false], true]);
    await expect(present(0, {} as ShownFigure, { state: 'ready' })).rejects.toThrow('boom');
    expect(l.free()).toBe(true);
  });

  it('after Play the text leaves, and the figure stands still until the last link is done', async () => {
    const t = await shown();
    t.door.at = false;
    t.kit.rotate(1);
    t.frames.step();
    t.frames.step();
    expect([t.view.draws, t.frames.pending.size, t.updates.mock.calls.length]).toEqual([2, 0, 0]);
    t.looks(ASSETS_MIN_LOOKS + 2);
    for (let i = 0; i < 5; i++) t.frames.step();
    expect(t.seen).toEqual(['assets', 'ready']);
    expect([t.view.draws, t.frames.pending.size, t.updates.mock.calls.length]).toEqual([2, 0, 0]);
    // No frame is pending: only the looks can notice that the last link is done.
    t.q.busy = false;
    t.looks(1);
    t.frames.step();
    t.frames.step();
    expect(t.updates.mock.calls.length).toBeGreaterThan(0);
    expect(t.seen).toEqual(['assets', 'ready']);
  });

  it('with no figure to show there is no text; one asked for later gets it for a few looks', async () => {
    const l = linking(), timers = manualTimers();
    const kit = createCharacterPreview(new FakeCanvas() as unknown as HTMLCanvasElement, {
      links: l.links, fetch: vi.fn(async () => new Response('', { status: 500 })), env: { ...timers, intentAllowed: () => false }, frames: fakeFrames().sched, ResizeObserver: null,
      createStage: () => new Promise<PreviewStage>(() => undefined),
    });
    const seen: string[] = [];
    kit.onStatus((s) => seen.push(s.state));
    const looks = (n: number): void => { for (let i = 0; i < n; i++) timers.advance(ASSETS_LOOK_MS); };
    looks(ASSETS_MIN_LOOKS + 2);
    expect(seen).toEqual([]);
    void kit.setAppearance(1, 1, {} as never);
    expect(seen).toEqual(['assets']);
    l.q.busy = false;
    looks(ASSETS_MIN_LOOKS - 1);
    expect(seen).toEqual(['assets']);
    looks(1);
    expect(seen).toEqual(['assets', 'loading']);
    kit.dispose();
  });

  it('a figure is waited for from the request until it is drawn, or the preview fails or is closed; never without one', async () => {
    const l = linking();
    const waited = (): boolean => l.q.shortestFirst!();
    const still = () => createCharacterPreview(new FakeCanvas() as unknown as HTMLCanvasElement, {
      links: l.links, fetch: vi.fn(async () => new Response('', { status: 500 })), env: noTimers, frames: fakeFrames().sched, ResizeObserver: null,
      createStage: () => new Promise<PreviewStage>(() => undefined),
    });
    const none = still();
    expect(waited()).toBe(false); // an account with no character
    void none.setAppearance(1, 1, {} as never);
    expect(waited()).toBe(true);
    none.dispose();
    expect(waited()).toBe(false);
    const drawn = await make({ links: l.links });
    drawn.showFigure();
    expect([drawn.view.draws, waited()]).toEqual([1, false]);
    drawn.kit.dispose();
    const failed = createCharacterPreview(new FakeCanvas() as unknown as HTMLCanvasElement, {
      links: l.links, fetch: vi.fn(), env: noTimers, frames: fakeFrames().sched, ResizeObserver: null, createStage: () => Promise.reject(new Error('no WebGL2')),
    });
    void failed.setAppearance(1, 1, {} as never);
    await failed.debug.ready;
    expect(waited()).toBe(false);
    void failed.setAppearance(1, 1, {} as never);
    expect(waited()).toBe(false);
    const dead = createCharacterPreview(new FakeCanvas() as unknown as HTMLCanvasElement, {
      links: l.links, fetch: vi.fn(), env: noTimers, frames: fakeFrames().sched, ResizeObserver: null, createStage: () => Promise.reject(new Error('no WebGL2')),
    });
    await dead.debug.ready;
    void dead.setAppearance(1, 1, {} as never); // the first request comes after the failure
    expect(waited()).toBe(false);
    const unbuildable = await make({ links: l.links });
    await unbuildable.kit.setAppearance(1, 1, {} as never);
    expect(waited()).toBe(false); // the figure's files cannot be had: no figure is coming
    unbuildable.kit.dispose();
  });

  it('a preview that fails while links remain stays unavailable, asked for a figure before or after', async () => {
    for (const asked of ['before', 'after'] as const) {
      const l = linking(), timers = manualTimers();
      const kit = createCharacterPreview(new FakeCanvas() as unknown as HTMLCanvasElement, {
        links: l.links, fetch: vi.fn(async () => new Response('', { status: 500 })), env: { ...timers, intentAllowed: () => false }, frames: fakeFrames().sched, ResizeObserver: null,
        createStage: () => Promise.reject(new Error('no WebGL2')),
      });
      const seen: string[] = [];
      kit.onStatus((s) => seen.push(s.state));
      if (asked === 'before') void kit.setAppearance(1, 1, {} as never);
      await kit.debug.ready;
      if (asked === 'after') await kit.setAppearance(1, 1, {} as never);
      l.q.busy = false;
      for (let i = 0; i < ASSETS_MIN_LOOKS + 2; i++) timers.advance(ASSETS_LOOK_MS);
      expect([asked, seen]).toEqual([asked, asked === 'before' ? ['assets', 'unavailable'] : ['unavailable']]);
      kit.dispose();
    }
  });

  it('with nothing left to link there is no text and the doll moves as ever', async () => {
    const idle = await shown(false);
    expect(idle.seen).toEqual([]);
    idle.frames.step();
    expect(idle.frames.pending.size).toBe(1);
  });
});
