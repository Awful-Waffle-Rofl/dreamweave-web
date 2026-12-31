/**
 * The door's turn-taking with the world's early shader links (dreamweave/frontdoor/doorLinks.ts, LinkQueue `hold`, preview/kit.ts, preview/stage.ts). The fake GL's link
 * model is shared by the game's context and the preview's, as the driver is: an answer asked on either while a link of either is unfinished is a violation and throws.
 */
import { linkCostOf, linkTierOf } from '../packages/acgl2/src/gl/LinkQueue.js';
import { describe, expect, it, vi } from 'vitest';
import * as core from '../packages/acgl2/src/index.js';
import { RECOMMENDED_DYNAMIC_PARTS, Acgl2, linkQueueFor, type LinkQueue } from '../packages/acgl2/src/index.js';
import { startEarlyPrograms, type EarlyProgramsDeps } from '../packages/renderer/src/dreamweave/acgl2/earlyPrograms.ts';
import { DoorLinks } from '../packages/renderer/src/dreamweave/frontdoor/doorLinks.ts';
import { createCharacterPreview } from '../packages/renderer/src/dreamweave/frontdoor/preview/kit.ts';
import { buildStage, wrapInstance, type StageHooks } from '../packages/renderer/src/dreamweave/frontdoor/preview/stage.ts';
import { linkClock, selfCheck, storageWith } from './_harness/earlyProgramsRig.ts';
import { createFakeGl, type LinkShare } from './_harness/acgl2FakeGl.ts';

function contexts(mode: 'queued' | 'parallel' = 'queued') {
  const c = linkClock();
  const share: LinkShare = { unfinished: new Set(), end: 0 };
  const make = () => {
    const fake = createFakeGl({
      canvasSamples: 4,
      extensions: mode === 'parallel' ? ['EXT_color_buffer_float', 'WEBGL_lose_context', 'KHR_parallel_shader_compile'] : ['EXT_color_buffer_float', 'WEBGL_lose_context'],
      ...(mode === 'queued' ? { linkModel: { now: c.timers.now, ms: () => 60, exempt: selfCheck, share } } : {}),
    });
    if (mode === 'queued') linkQueueFor(fake.gl, { timers: c.timers, parallel: false });
    return fake;
  };
  return { c, game: make(), preview: make() };
}

/** `n` links of the game's own on its queue. */
function submit(x: ReturnType<typeof contexts>, queue: LinkQueue, n: number) {
  const gl = x.game.gl;
  for (let i = 0; i < n; i++) queue.submit({ name: 'land', issue: () => { const p = gl.createProgram()!; gl.linkProgram(p); }, linked: () => undefined, abandon: () => undefined });
}
const linked = (x: ReturnType<typeof contexts>): number => x.game.count('linkProgram');

function gated(n = 4) {
  const x = contexts(), queue = linkQueueFor(x.game.gl), links = new DoorLinks(), door = { at: true };
  links.open(queue, () => door.at);
  submit(x, queue, n);
  links.planned();
  return { x, queue, links, door };
}

describe('the gate and the queue', () => {
  it('while a lease is held no game link is dispatched; released, they go on', async () => {
    const g = gated();
    const lease = g.links.lease();
    expect(lease.now).toBe(true);
    await g.x.c.run(1000);
    expect(linked(g.x)).toBe(0);
    expect(g.links.remaining()).toBe(true);
    lease.release();
    lease.release();
    await g.x.c.run(1000);
    expect(linked(g.x)).toBe(4);
    expect(g.links.remaining()).toBe(false);
  });

  it('asked while a link is in flight, a lease is granted when it is done and holds the next one back', async () => {
    const g = gated();
    await g.x.c.run(10);
    expect(linked(g.x)).toBe(1);
    const lease = g.links.lease();
    expect(lease.now).toBe(false);
    let granted = false;
    void lease.granted.then(() => { granted = true; });
    await g.x.c.run(30);
    expect(granted).toBe(false);
    await g.x.c.run(500);
    expect([granted, linked(g.x), g.x.game.linksInFlight()]).toEqual([true, 1, 0]);
    lease.release();
    await g.x.c.run(1000);
    expect(linked(g.x)).toBe(4);
  });

  it('Play ends every hold at once, and nothing remains for the door', async () => {
    const g = gated();
    g.links.lease();
    await g.x.c.run(100);
    g.door.at = false;
    expect(g.links.remaining()).toBe(false);
    expect(g.links.lease().now).toBe(true);
    await g.x.c.run(1000);
    expect(linked(g.x)).toBe(4);
  });

  it('a drawing that waits its turn runs once, under a hold; one that throws or is called off leaves no hold', async () => {
    const g = gated();
    await g.x.c.run(10);
    const seen: number[] = [];
    g.links.run(() => { seen.push(g.x.game.linksInFlight()); });
    const off = g.links.run(() => { seen.push(-1); });
    off();
    await g.x.c.run(70);
    expect(seen).toEqual([0]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    g.links.run(() => { throw new Error('boom'); });
    await g.x.c.run(2000);
    warn.mockRestore();
    expect(linked(g.x)).toBe(4);
    expect(() => g.links.run(() => { throw new Error('at once'); })).toThrow('at once');
    submit(g.x, g.queue, 1);
    await g.x.c.run(1000);
    expect(linked(g.x)).toBe(5);
  });

  it('a lost game context grants who waited', async () => {
    const g = gated();
    await g.x.c.run(10);
    const lease = g.links.lease();
    let granted = false;
    void lease.granted.then(() => { granted = true; });
    g.queue.reset();
    g.links.lost();
    await g.x.c.run(1);
    expect(granted).toBe(true);
  });
});

function door(x: ReturnType<typeof contexts>, links: DoorLinks, over: Partial<EarlyProgramsDeps> = {}) {
  const state = { phase: 'door' as 'door' | 'pending' };
  const run = startEarlyPrograms({
    renderer: { getContext: () => x.game.gl, domElement: new EventTarget() },
    door: { inCharge: () => true, state: () => state.phase },
    search: '', softwareGpu: false, farSceneryRow: false, noRender: false, urlLogin: false, fastBoot: false, ac1999World: false,
    switchOn: () => true, linkQueueOn: () => true, oneCopyOn: () => true, particleRecords: () => true, storage: storageWith('high'), timers: x.c.timers,
    load: async () => core, links, ...over,
  });
  return { state, run };
}

/** The door's preview on the second context: the real kit and the real stage. */
function preview(x: ReturnType<typeof contexts>, links: DoorLinks, view?: unknown) {
  const flat = { drawImage: () => x.preview.ask('drawImage'), clearRect: () => undefined };
  const canvas = Object.assign(new EventTarget(), { width: 300, height: 150, clientWidth: 300, clientHeight: 150, style: {}, parentElement: null, setPointerCapture: () => undefined, getContext: () => flat });
  const stageCanvas = Object.assign(new EventTarget(), { width: 0, height: 0, getContext: () => x.preview.gl });
  return createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
    links, fetch: vi.fn(), env: { setTimer: x.c.timers.set, clearTimer: x.c.timers.clear, intentAllowed: () => false }, ResizeObserver: null, input: false,
    frames: { request: (cb) => x.c.timers.set(() => cb(x.c.timers.now()), 16) as number, cancel: (h) => x.c.timers.clear(h) },
    createAnimator: () => ({ bindHeritage: () => undefined, frames: () => [], start: () => true, stop: () => true, update: () => false, playing: false, currentMode: null, dispose: () => undefined }) as never,
    createStage: async (dats, hooks) => {
      const st = await buildStage({ createElement: () => stageCanvas as unknown as HTMLCanvasElement }, async () => ({ Acgl2, RECOMMENDED_DYNAMIC_PARTS }) as never, dats, hooks, () => undefined, true);
      // With `view`, the real stage is built and the figure's view is a stand-in (the fake dats hold no figure).
      return view ? { open: () => view as never, get lost() { return st.lost; }, dispose: () => st.dispose() } : st;
    },
  });
}

describe('the preview is built while the world\'s programs link', () => {
  it('neither context is asked anything while a link of either is in flight, and the plan still links whole', async () => {
    const x = contexts(), links = new DoorLinks();
    door(x, links);
    await x.c.run(30);
    expect(x.game.linksInFlight()).toBe(1);
    const kit = preview(x, links);
    expect(x.preview.log.length).toBe(0); // not even its context's first questions
    await x.c.run(120000);
    await kit.debug.ready;
    expect(x.game.violations.slice(0, 1).join() + x.preview.violations.slice(0, 1).join()).toBe('');
    expect(kit.debug.stage()).not.toBeNull();
    expect(links.remaining()).toBe(false);
    kit.dispose();
  });

  it('the model shows the fault without the turn-taking', async () => {
    const x = contexts();
    door(x, new DoorLinks());
    await x.c.run(30);
    expect(() => x.preview.ask('drawImage')).toThrow(/drawImage/); // the copy to the 2D canvas waits too
    x.preview.violations.length = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const kit = preview(x, new DoorLinks()); // a gate nobody opened
    await x.c.run(120000);
    warn.mockRestore();
    expect(x.preview.violations.length).toBeGreaterThan(0);
    kit.dispose();
  });

  it('a figure is shown and copied only between links, and drawn before another link goes out, also for other hair', async () => {
    const x = contexts(), links = new DoorLinks(), seen: Array<[string, number]> = [];
    door(x, links);
    await x.c.run(30);
    const note = (what: string): void => { seen.push([what, linked(x)]); };
    const view = {
      closed: false,
      setFigure: () => { x.preview.gl.getError(); note('set'); return true; },
      draw: (canvas: HTMLCanvasElement) => { (canvas.getContext('2d') as CanvasRenderingContext2D).drawImage(canvas, 0, 0); note('draw'); return true; },
      attachItem: () => true, setPose: () => true, setCamera: () => undefined, setLight: () => undefined, setPartLighting: () => true,
      startEmitter: () => 0, stopEmitter: () => true, destroyEmitter: () => true, emitterLive: () => false, stepParticles: () => undefined, close: () => undefined,
    };
    const kit = preview(x, links, view);
    Object.assign(kit.debug.controller.figures, {
      prepareAppearance: async () => undefined, buildAppearance: () => ({ figure: { setupId: 1 }, misses: [] }), sex: () => ({ scale: 100, setup: 1, hairStyleList: [] }),
    });
    await x.c.run(600);
    await kit.debug.ready;
    for (const hairStyle of [0, 1]) {
      await x.c.run(500, { stop: () => x.game.linksInFlight() === 1 });
      expect(x.game.linksInFlight()).toBe(1);
      const done = kit.setAppearance(1, 1, { hairStyle } as never);
      await x.c.run(300);
      await done;
    }
    expect(seen.map((s) => s[0])).toEqual(['set', 'draw', 'set', 'draw']);
    expect([seen[1]![1], seen[3]![1]]).toEqual([seen[0]![1], seen[2]![1]]);
    expect(seen[2]![1]).toBeGreaterThan(seen[1]![1]); // the links did go on between the two
    expect(x.game.violations.slice(0, 1).join() + x.preview.violations.slice(0, 1).join()).toBe('');
    expect(links.remaining()).toBe(true);
    kit.dispose();
  });

  /** The real early programs on the game's context, recording the programs in the order they go out. */
  function recorded() {
    const x = contexts(), links = new DoorLinks(), queue = linkQueueFor(x.game.gl), out: string[] = [];
    const submit = queue.submit.bind(queue);
    vi.spyOn(queue, 'submit').mockImplementation((r) => submit({ ...r, issue: () => { out.push(r.name); r.issue(); } }));
    const early = door(x, links);
    /** The costs of what goes out in the next `ms`. */
    const next = async (ms: number): Promise<number[]> => { const from = out.length; await x.c.run(ms); return out.slice(from).map(linkCostOf); };
    return { x, links, queue, out, early, next };
  }
  const falling = (c: number[]): boolean => c.every((v, i) => i === 0 || v <= c[i - 1]!);
  const rising = (c: number[]): boolean => c.every((v, i) => i === 0 || v >= c[i - 1]!);

  it('longest first on the sign-in screen, shortest while a figure is waited for, longest again once it is drawn', async () => {
    const r = recorded();
    const signIn = await r.next(200);
    const done = r.links.expectFigure();
    const select = await r.next(300);
    done();
    done();
    const after = await r.next(300);
    for (const phase of [signIn, select, after]) expect(phase.length).toBeGreaterThan(1);
    expect([falling(signIn), rising(select), falling(after)]).toEqual([true, true, true]);
    expect(Math.max(...select)).toBeLessThan(Math.min(...signIn)); // the figure waits for at most a small one
  });

  it('after Play no link but the tunnel\'s goes out before its picture, and the door stays up until then', async () => {
    const r = recorded(), hide = vi.fn();
    await r.x.c.run(30);
    expect(r.out).toHaveLength(1); // one long link in flight at Play
    r.links.played();
    r.early.state.phase = 'pending';
    r.links.holdDoor(hide);
    await r.x.c.run(2000);
    expect(r.out.slice(1).map(linkTierOf)).toEqual([0]);
    expect(hide).not.toHaveBeenCalled();
    r.links.arrived();
    expect(hide).toHaveBeenCalledTimes(1);
    await r.x.c.run(500);
    expect(r.out.length).toBeGreaterThan(2);
    expect(r.x.game.violations).toEqual([]);
  });

  it('switched off, or with parallel compile, the preview waits for nothing and nothing remains', async () => {
    for (const [mode, over] of [['queued', { switchOn: () => false }], ['parallel', {}]] as const) {
      const x = contexts(mode), links = new DoorLinks(), open = vi.spyOn(links, 'open');
      door(x, links, over);
      await x.c.run(30);
      expect([mode, open.mock.calls.length, links.remaining(), links.lease().now]).toEqual([mode, 0, false, true]);
    }
  });
});

describe('a restored preview context takes its turn', () => {
  const stage = () => {
    const calls: string[] = [];
    let release = 0, grant!: () => void, listener: (() => void) | null = null;
    const events = new EventTarget();
    const hooks: StageHooks = {
      onLost: () => calls.push('lost'), onRestored: () => calls.push('restored'),
      turn: () => ({ now: false, granted: new Promise<void>((r) => { grant = r; }), release: () => { release++; } }),
    };
    const a = { linksAsync: true, restoreContext: () => calls.push('restore'), finishPrograms: () => null, onCoreReady: (fn: () => void) => { listener = fn; }, dispose: () => undefined };
    const s = wrapInstance(a as never, { isContextLost: () => false }, events, hooks);
    const fire = (type: string) => events.dispatchEvent(new Event(type));
    return { s, calls, fire, released: () => release, grant: async () => { grant(); await Promise.resolve(); }, link: () => listener!() };
  };

  it('asks nothing before the grant, is lost until read, and gives the turn back', async () => {
    const t = stage();
    t.fire('webglcontextrestored');
    expect([t.calls, t.s.lost, t.released()]).toEqual([[], true, 0]);
    await t.grant();
    expect(t.calls).toEqual(['restore']);
    t.link();
    expect([t.calls, t.s.lost, t.released()]).toEqual([['restore', 'restored'], false, 1]);
  });

  it('lost again or disposed while it waits, the turn is given back and nothing is asked', async () => {
    for (const end of ['lost', 'dispose'] as const) {
      const t = stage();
      t.fire('webglcontextrestored');
      if (end === 'lost') t.fire('webglcontextlost'); else t.s.dispose();
      expect([end, t.released()]).toEqual([end, 1]);
      await t.grant();
      expect(t.calls).not.toContain('restore');
    }
  });
});
