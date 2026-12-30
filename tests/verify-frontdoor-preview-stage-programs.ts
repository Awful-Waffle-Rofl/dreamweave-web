/**
 * The front door doll's programs (preview/stage.ts `buildStage` with `?dollprograms` on): the stage builds only what a creature viewport draws (`Acgl2Init.family`
 * 'viewport') and waits for the links with the page running. The real acgl2 core runs on the fake GL; on a context without KHR_parallel_shader_compile the fake's link
 * model throws on any call that asks the graphics side something while a link is unfinished. Every timer and the clock are the test's own.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS, type Acgl2Dats, type Acgl2Init } from '../packages/acgl2/src/index.js';
import { linkQueueFor, type LinkTimers } from '../packages/acgl2/src/gl/LinkQueue.js';
import { buildStage, wrapInstance, type StageHooks } from '../packages/renderer/src/dreamweave/frontdoor/preview/stage.js';
import { DOLL_PROGRAMS_DREAMWEAVE_DEFAULT, perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { createFakeGl, type FakeGl, type FakeGlOptions } from './_harness/acgl2FakeGl.ts';

function clock() {
  let now = 1000, seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: LinkTimers = {
    now: () => now,
    set: (fn, ms) => { pending.set(++seq, { at: now + ms, fn }); return seq; },
    clear: (h) => { pending.delete(h as number); },
  };
  const advance = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const e of pending) if (next === null || e[1].at < next[1].at) next = e;
      if (next === null || next[1].at > end) break;
      pending.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].fn();
    }
    now = end;
  };
  return { timers, advance, now: () => now };
}

/** The constructor's own driver checks: they link and wait on purpose, before the queue has issued anything. */
const selfCheck = (sources: readonly string[]): boolean => sources.some((s) => s.includes('uniform Check') || s.includes('gl_Position = vec4(0.0, 0.0, 0.0, 1.0)') || s.includes('checkWord'));

const EXT = ['EXT_color_buffer_float', 'WEBGL_lose_context'];
const hooks = (signal?: AbortSignal): StageHooks => ({ onLost: () => undefined, onRestored: () => undefined, signal });
const dats = { getFileData: () => null, hasFile: () => false };

function page(fake: FakeGl) {
  const canvas = Object.assign(new EventTarget(), { width: 0, height: 0, getContext: () => fake.gl });
  return { canvas, doc: { createElement: () => canvas as unknown as HTMLCanvasElement } };
}

/** The real core, recording what the stage asked it for and whether it was disposed. */
function core() {
  const inits: Acgl2Init[] = [];
  const built: Acgl2[] = [];
  class Recorded extends Acgl2 {
    disposals = 0;
    constructor(init: Acgl2Init) { super(init); inits.push(init); built.push(this); }
    override dispose(): void { this.disposals++; super.dispose(); }
  }
  return { inits, built: built as Recorded[], load: async () => ({ Acgl2: Recorded, RECOMMENDED_DYNAMIC_PARTS }) as never };
}

/** A context without the extension, its link queue on the test's clock. */
function firefox(fakeOpts: FakeGlOptions = {}) {
  const c = clock();
  const fake = createFakeGl({ canvasSamples: 4, extensions: EXT, linkModel: { now: c.now, ms: () => 60, exempt: selfCheck }, ...fakeOpts });
  const queue = linkQueueFor(fake.gl, { timers: c.timers, parallel: false });
  const submit = vi.spyOn(queue, 'submit');
  return { c, fake, queue, names: () => submit.mock.calls.map((x) => x[0].name).sort() };
}

/** Where a promise stands after the microtasks have run. */
function watch<T>(p: Promise<T>) {
  const s: { state: 'waiting' | 'done' | 'failed'; value?: T; error?: string } = { state: 'waiting' };
  p.then((v) => { s.state = 'done'; s.value = v; }, (e: unknown) => { s.state = 'failed'; s.error = (e as Error).message; });
  return s;
}
const flush = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

async function start(f: { fake: FakeGl }, signal?: AbortSignal, viewportOnly = true) {
  const k = core();
  const p = page(f.fake);
  const s = watch(buildStage(p.doc, k.load, dats, hooks(signal), () => undefined, viewportOnly));
  await flush();
  return { k, p, s };
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('the doll\'s programs, a context without parallel compile', () => {
  it('links the three programs a viewport draws and no other, and reads nothing before each fence signals', async () => {
    const f = firefox();
    const { k, s } = await start(f);
    expect(k.inits[0]).toMatchObject({ family: 'viewport', linkQueue: true });
    expect(f.names()).toEqual(['marker', 'mesh', 'particle']);
    f.c.advance(0);
    await flush();
    expect(s.state).toBe('waiting'); // the page runs on while the links do
    expect(f.fake.linkStatusReads()).toBe(1); // the driver self-check's own, before the queue issued anything
    for (let i = 0; i < 100; i++) f.c.advance(4);
    await flush();
    expect(s.error).toBeUndefined();
    expect(s.state).toBe('done');
    expect(f.fake.violations).toEqual([]);
    expect(f.names()).toEqual(['marker', 'mesh', 'particle']);
    s.value!.dispose();
  });

  it('closed while waiting: the factory rejects, the context is given up and no further program is linked', async () => {
    const f = firefox();
    const abort = new AbortController();
    const { k, s } = await start(f, abort.signal);
    f.c.advance(0); // the first link is in flight, the others wait
    const linked = f.fake.count('linkProgram');
    abort.abort();
    await flush();
    expect(s.state).toBe('failed');
    expect(s.error).toMatch(/closed/);
    expect(k.built[0]!.disposals).toBe(1);
    f.c.advance(5000);
    expect(f.fake.count('linkProgram')).toBe(linked);
    expect(f.queue.busy).toBe(false);
  });

  it('the context is lost while waiting: the factory rejects and the queue drops its jobs', async () => {
    const f = firefox();
    const { k, p, s } = await start(f);
    f.c.advance(0);
    f.fake.setOptions({ contextLost: true });
    p.canvas.dispatchEvent(new Event('webglcontextlost'));
    await flush();
    expect(s.state).toBe('failed');
    expect(s.error).toMatch(/context was lost/);
    expect(k.built[0]!.disposals).toBe(1);
    f.c.advance(5000);
    expect(f.queue.busy).toBe(false);
  });

  it('a program that fails to link is the same refusal as before', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = firefox({ failLinkContaining: 'i_quat' });
    const { k, s } = await start(f);
    f.c.advance(5000);
    await flush();
    expect(s.state).toBe('failed');
    expect(s.error).toMatch(/^program link failed: program /);
    expect(k.built[0]!.disposals).toBe(1);
  });

  it('a restored context is lost until its programs are linked again, then the kit is told', async () => {
    const f = firefox();
    const k = core(), p = page(f.fake);
    const onRestored = vi.fn();
    const s = watch(buildStage(p.doc, k.load, dats, { onLost: () => undefined, onRestored }, () => undefined, true));
    await flush();
    f.c.advance(5000);
    await flush();
    const stage = s.value!;
    p.canvas.dispatchEvent(new Event('webglcontextlost'));
    p.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(onRestored).not.toHaveBeenCalled();
    expect(stage.lost).toBe(true);
    expect(stage.open()).toBeNull();
    f.c.advance(5000);
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(stage.lost).toBe(false);
    expect(stage.open()).not.toBeNull();
    expect(f.fake.violations).toEqual([]);
    expect(f.names()).toEqual(['marker', 'marker', 'mesh', 'mesh', 'particle', 'particle']);
    stage.dispose();
  });
});

describe('the doll\'s programs, parallel compile', () => {
  it('polls the completion status and reads no link status until it is true', async () => {
    vi.useFakeTimers();
    let complete = false;
    const fake = createFakeGl({ extensions: [...EXT, 'KHR_parallel_shader_compile'], completion: () => complete });
    const { s } = await start({ fake });
    const reads = fake.linkStatusReads();
    await vi.advanceTimersByTimeAsync(40);
    expect(s.state).toBe('waiting');
    expect(fake.linkStatusReads()).toBe(reads);
    complete = true;
    await vi.advanceTimersByTimeAsync(8);
    expect(s.state).toBe('done');
    s.value!.dispose();
  });
});

describe('a viewport on the built stage', () => {
  it('is drawn and read back at the step the three programs are linked: nothing on the context is still in flight', async () => {
    const f = firefox();
    const { k, s } = await start(f);
    let steps = 0;
    while (s.state === 'waiting' && steps < 200) { f.c.advance(4); await flush(); steps++; }
    expect(s.state).toBe('done');
    expect(steps * 4).toBeLessThanOrEqual(220); // three links of 60 ms and their polls
    expect(f.queue.busy).toBe(false);
    const vp = k.built[0]!.viewports!.create({ rect: { x: 0, y: 0, width: 32, height: 32 }, clearColor: [0, 0, 0, 0], outputSrgb: true });
    const off = vp.offscreen(32, 32);
    vp.render(off.target, 0);
    expect(off.read(new Uint8Array(32 * 32 * 4))).toBe(true); // a link in flight would refuse the readback and leave the doll empty
    expect(f.fake.violations).toEqual([]);
    vp.dispose();
    s.value!.dispose();
  });
});

describe('a throw while a link is read ends the build as failed, with no deadline', () => {
  const breakTheRead = (fake: FakeGl): void => {
    (fake.gl as unknown as { getUniformBlockIndex: () => number }).getUniformBlockIndex = () => { throw new Error('boom'); };
  };

  it('a context without parallel compile (the link queue)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = firefox();
    const { k, s } = await start(f);
    breakTheRead(f.fake);
    f.c.advance(5000);
    await flush();
    expect(s.state).toBe('failed');
    expect(s.error).toMatch(/^program link failed: program \w+ failed to link: reading the link of \w+ threw: .*boom/);
    expect(k.built[0]!.disposals).toBe(1);
    expect(f.queue.busy).toBe(false);
  });

  it('parallel compile', async () => {
    vi.useFakeTimers();
    let complete = false;
    const fake = createFakeGl({ extensions: [...EXT, 'KHR_parallel_shader_compile'], completion: () => complete });
    const { s, k } = await start({ fake });
    breakTheRead(fake);
    complete = true;
    await vi.advanceTimersByTimeAsync(8);
    expect(s.state).toBe('failed');
    expect(s.error).toMatch(/boom/);
    expect(vi.getTimerCount()).toBe(0);
    expect(k.built[0]!.disposals).toBe(1);
  });
});

describe('the doll\'s programs, parallel compile, given up while they link', () => {
  const pending = async () => {
    vi.useFakeTimers();
    const fake = createFakeGl({ extensions: [...EXT, 'KHR_parallel_shader_compile'], completion: () => false });
    const abort = new AbortController();
    const r = await start({ fake }, abort.signal);
    await vi.advanceTimersByTimeAsync(40);
    expect(r.s.state).toBe('waiting');
    expect(vi.getTimerCount()).toBe(1); // the poll
    return { fake, abort, ...r };
  };

  it('closed: the factory rejects and the poll stops', async () => {
    const { abort, s, k } = await pending();
    abort.abort();
    await flush();
    expect(s.state).toBe('failed');
    expect(s.error).toMatch(/closed/);
    expect(vi.getTimerCount()).toBe(0);
    expect(k.built[0]!.disposals).toBe(1);
  });

  it('context lost: the factory rejects and the poll stops', async () => {
    const { fake, p, s } = await pending();
    fake.setOptions({ contextLost: true });
    p.canvas.dispatchEvent(new Event('webglcontextlost'));
    await flush();
    expect(s.state).toBe('failed');
    expect(s.error).toMatch(/context was lost/);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a restore that throws while an earlier one is still relinking', () => {
  it('leaves the stage not lost, with no view', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let restores = 0;
    const instance = {
      health: { ok: true }, viewports: null, linksAsync: true,
      onCoreReady: () => undefined,
      restoreContext: () => { if (++restores > 1) throw new Error('boom'); },
      finishPrograms: () => null, attachDats: () => undefined, invalidateGlState: () => undefined, dispose: () => undefined,
    };
    const events = new EventTarget();
    const stage = wrapInstance(instance, { isContextLost: () => false }, events, hooks());
    events.dispatchEvent(new Event('webglcontextrestored'));
    expect(stage.lost).toBe(true);
    events.dispatchEvent(new Event('webglcontextrestored'));
    expect(stage.lost).toBe(false);
    expect(stage.open()).toBeNull();
  });
});

describe('the switch', () => {
  it('?dollprograms=0 builds the whole family and waits in place, as before', async () => {
    const count = async (viewportOnly: boolean) => {
      const fake = createFakeGl({ extensions: EXT });
      const k = core(), p = page(fake);
      const stage = await buildStage(p.doc, k.load, dats, hooks(), () => undefined, viewportOnly);
      stage.dispose();
      return { links: fake.count('linkProgram'), init: k.inits[0]! };
    };
    const on = await count(true), off = await count(false);
    expect(off.links - on.links).toBe(10); // the base family's 13 against 3
    expect('family' in off.init).toBe(false);
    expect('linkQueue' in off.init).toBe(false);
  });

  it('is on by default in the DreamWeave edition and off with =0', () => {
    const i = { dreamWeave: true, urlOverrides: false, dreamWeaveDefault: DOLL_PROGRAMS_DREAMWEAVE_DEFAULT };
    expect(perfSwitchOn('dollprograms', { ...i, search: '' })).toBe(true);
    expect(perfSwitchOn('dollprograms', { ...i, search: '?dollprograms=0' })).toBe(false);
  });
});

describe('an instance built for viewports', () => {
  const attach = (a: Acgl2): void => {
    a.attachDats({ portal: dats, cell: { getFileData: () => null }, region: { terrainInfo: { landSurfaces: { texMerge: null } }, skyInfo: null } } as unknown as Acgl2Dats);
  };
  const viewportOnly = () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: EXT });
    const a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS, family: 'viewport' });
    expect(a.finishPrograms()).toBeNull();
    attach(a);
    return { fake, a };
  };

  it('renders a viewport with its particle layer and its markers', () => {
    const { a } = viewportOnly();
    const vp = a.viewports!.create({ rect: { x: 0, y: 0, width: 64, height: 64 }, clearColor: [0, 0, 0, 0], outputSrgb: true });
    expect(vp.particleLayer()).not.toBeNull();
    expect(vp.markers).toBeTruthy();
    expect(() => vp.render({ framebuffer: null, image: true, width: 64, height: 64 }, 0)).not.toThrow();
    vp.dispose();
  });

  it('refuses a world frame', () => {
    const { a } = viewportOnly();
    expect(() => a.beginFrame({} as never)).toThrow(/viewports only/);
  });

  it('builds no other program when multidraw is switched on or the context is restored', () => {
    const { a, fake } = viewportOnly();
    const links = fake.count('linkProgram');
    a.setExecutorOptions({ multidraw: true });
    expect(fake.count('linkProgram')).toBe(links);
    a.restoreContext();
    expect(a.finishPrograms()).toBeNull();
    expect([...a.programs!.programs.keys()].sort()).toEqual(['marker', 'mesh', 'particle']);
  });
});
