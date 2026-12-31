/**
 * The link queue (acgl2 `gl/LinkQueue.ts`, `Acgl2Init.linkQueue`): on a context without KHR_parallel_shader_compile no call may ask the graphics side anything while a
 * link is unfinished, because it waits for the whole link queue with the page stopped. The fake GL's link model (`linkModel`) records and throws on such a call; every
 * timer and the clock are the test's own.
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS, type ProgramPlan } from '../packages/acgl2/src/index.js';
import { LINK_POLL_MS, LINK_STIR_MS, LINK_STIR_TINT, LinkQueue, linkQueueFor, peekLinkQueue, linkCostOf, linkTierOf, type LinkTimers } from '../packages/acgl2/src/gl/LinkQueue.js';
import { GRASS_DEFAULTS, GRASS_DEFAULT_STYLE, grassInputForStyle, grassProgramMask } from '../packages/acgl2/src/grass/contract.js';
import { drawAcgl2Frame, type Acgl2FrameApi } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { createFakeGl, type FakeGlOptions } from './_harness/acgl2FakeGl.ts';

/** A clock and timers that only move when told to. */
function clock() {
  let now = 1000, seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: LinkTimers = {
    now: () => now,
    set: (fn, ms) => { pending.set(++seq, { at: now + ms, fn }); return seq; },
    clear: (h) => { pending.delete(h as number); },
  };
  /** Run the timers due, in order, up to `ms` from now. `throttle`: a hidden tab runs no timer sooner than this after it was asked. */
  const advance = (ms: number, each?: () => void, throttle = 0): void => {
    const end = now + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const e of pending) if (next === null || e[1].at < next[1].at) next = e;
      if (next === null) break;
      const at = Math.max(next[1].at, throttle > 0 ? now + throttle : next[1].at);
      if (at > end) break;
      pending.delete(next[0]);
      now = Math.max(now, at);
      next[1].fn();
      each?.();
    }
    now = end;
  };
  return { timers, advance, now: () => now, pending: () => pending.size };
}

/** The constructor's own driver checks: they link and wait on purpose, before the queue has issued anything. */
const selfCheck = (sources: readonly string[]): boolean => sources.some((s) => s.includes('uniform Check') || s.includes('gl_Position = vec4(0.0, 0.0, 0.0, 1.0)') || s.includes('checkWord'));

const EXT = ['EXT_color_buffer_float'];
function setup(fakeOpts: FakeGlOptions = {}, ms: (sources: readonly string[]) => number = () => 60) {
  const c = clock();
  const fake = createFakeGl({ canvasSamples: 4, extensions: EXT, linkModel: { now: c.now, ms, exempt: selfCheck }, ...fakeOpts });
  const queue = linkQueueFor(fake.gl, { timers: c.timers, parallel: false });
  return { c, fake, queue };
}

const PLAN_HIGH = (): ProgramPlan => {
  const grass = { ...GRASS_DEFAULTS, timeSec: 0 };
  grassInputForStyle(GRASS_DEFAULT_STYLE, grass);
  return { sway: true, detailFade: true, softGlow: true, water: 2, grass: { programs: grassProgramMask(grass), receiver: true }, godRays: true };
};

const make = (fake: ReturnType<typeof createFakeGl>) => new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS, linkQueue: true });

const linkOrder = (fake: ReturnType<typeof createFakeGl>): number => fake.count('linkProgram');

describe('LinkQueue', () => {
  const request = (name: string, seen: string[]) => ({ name, issue: () => { seen.push(`issue ${name}`); }, linked: () => { seen.push(`linked ${name}`); }, abandon: () => { seen.push(`abandon ${name}`); } });

  it('submit links nothing itself; then one long program at a time, the tunnel\'s first, then the first frame\'s longest first', () => {
    const { c, queue } = setup();
    const seen: string[] = [];
    for (const n of ['landWater2', 'cell', 'land', 'mesh']) queue.submit(request(n, seen));
    expect(seen).toEqual([]);
    expect(queue.inFlight).toBe(false);
    c.advance(0);
    expect(seen).toEqual(['issue mesh']);
    expect(queue.inFlight).toBe(true);
    c.advance(1000);
    expect(seen.filter((s) => s.startsWith('issue'))).toEqual(['issue mesh', 'issue land', 'issue cell', 'issue landWater2']);
    expect(seen.indexOf('linked mesh')).toBeLessThan(seen.indexOf('issue land'));
    expect(queue.busy).toBe(false);
  });

  it('cheap programs share a fence; long ones are alone and are the ones that hold uploads', () => {
    const { c, queue } = setup();
    const seen: string[] = [];
    for (const n of ['punch', 'shadow', 'contact', 'veilstars']) queue.submit(request(n, seen));
    c.advance(0);
    expect(seen.length).toBeGreaterThan(1);
    expect(queue.longInFlight).toBe(false);
    c.advance(1000);
    expect(queue.groups).toBeLessThan(4);
    queue.submit(request('land', seen));
    c.advance(0);
    expect(queue.longInFlight).toBe(true);
    expect(linkCostOf('landMulti')).toBe(linkCostOf('land'));
  });

  it('with the extension every link is issued at once and nothing is ever in flight', () => {
    const c = clock();
    const fake = createFakeGl();
    const queue = new LinkQueue(fake.gl, { parallel: true, timers: c.timers });
    const seen: string[] = [];
    queue.submit(request('land', seen)); queue.submit(request('cell', seen));
    expect(seen).toEqual(['issue land', 'issue cell']);
    expect(queue.inFlight).toBe(false);
    expect(c.pending()).toBe(0);
  });

  it('dispose takes back what was made ahead and never claimed, and leaves what has an owner', () => {
    const { c, queue } = setup();
    const seen: string[] = [];
    const early = queue.submit({ ...request('land', seen), owned: false });
    const taken = queue.submit({ ...request('cell', seen), owned: false });
    queue.submit({ ...request('sky', seen), owned: false }); // still waiting at dispose
    c.advance(0);
    c.advance(LINK_POLL_MS); // `land` has linked and `cell` is in flight
    queue.claim(taken);
    queue.dispose();
    expect(early.state).toBe('cancelled');
    expect(seen).toContain('abandon land');
    expect(seen).not.toContain('abandon cell');
    c.advance(1000);
    expect(seen).not.toContain('linked sky');
  });
});

describe('Acgl2 on a context with no parallel compile', () => {
  it('a whole login: the constructor returns with the core building, nothing asks while a link is unfinished, and every set links', () => {
    const { c, fake, queue } = setup();
    const a = make(fake);
    let core: string | null | undefined;
    a.onCoreReady((f) => { core = f; });
    expect(a.linksAsync).toBe(true);
    expect(a.coreReady).toBe(false);
    expect(queue.inFlight).toBe(false); // the constructor linked nothing of its own
    expect(a.finishPrograms()).toBeNull(); // never blocks
    expect(a.coreReady).toBe(false);
    a.prepare(PLAN_HIGH());
    expect(a.readiness().programsReady).toBe(false);
    // The tunnel is drawn while the rest links, and the host keeps calling what it calls every frame.
    let tunnelFrames = 0, worst = 0;
    c.advance(20000, () => {
      worst = Math.max(worst, fake.linksInFlight());
      a.settleUploads(); a.readiness(); a.programsReady(); a.standardPipelines();
      if (a.tunnelFrameDue()) { tunnelFrames++; a.tunnelFrameDone(); }
    });
    expect(fake.violations).toEqual([]);
    expect(worst).toBeGreaterThan(0);
    expect(tunnelFrames).toBeGreaterThan(0);
    expect(core).toBeNull();
    expect(a.coreReady).toBe(true);
    expect(a.readiness().programsReady).toBe(true);
    expect(queue.busy).toBe(false);
  });

  it('frames drawn while the late sets link ask nothing: sway, fade, soft glow, water 2, grass, post, sky probe, shadow map', () => {
    const { c, fake, queue } = setup();
    const a = make(fake);
    c.advance(5000);
    expect(a.coreReady).toBe(true);
    const api = a as unknown as Acgl2FrameApi;
    const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 64; v.y = 32; return v; }, getContext: () => fake.gl };
    const identity = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const inp = {
      view: identity, proj: new Float32Array(identity), cameraPos: new Float64Array(3),
      env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
      degMul: 0, outputSrgb: true, frameNo: 1, sway: { timeSec: 1, strength: 1, range: 60 }, detailFade: true, softGlow: 1, water: { level: 2, timeSec: 1 },
      skyOn: true,
    } as never;
    const fog = { on: false, color: new Float32Array(3), near: 0, far: 0 };
    const godRays = { x: 0.5, y: 0.5, strength: 1, aspect: 2, reach: 1, tint: new Float32Array([1, 1, 1]), decay: 0.9, skyShare: 0.5 };
    let inFlightFrames = 0;
    const draw = (): void => {
      if (queue.inFlight) inFlightFrames++;
      a.post.grade = true;
      (a.post as { godRays?: unknown }).godRays = godRays;
      drawAcgl2Frame({ world, background: null, acgl2: api, sky: true, input: () => inp, now: () => 0, fog: fog as never, post: a.post });
      a.drawShadowCasters(1024, identity);
      a.releaseShadowMap();
      a.drawShadowCasters(1024, identity);
      a.settleUploads();
    };
    draw();
    c.advance(30000, draw);
    draw();
    expect(inFlightFrames).toBeGreaterThan(5);
    expect(fake.violations).toEqual([]);
    expect(queue.busy).toBe(false);
  });

  it('a failed link is settled: it holds nothing back', () => {
    const { c, fake } = setup({ failLinkContaining: 'u_waSkyCube' });
    const warns: string[] = []; const w = console.warn; console.warn = (...m: unknown[]) => { warns.push(m.map(String).join(' ')); };
    try {
      const a = make(fake);
      a.prepare(PLAN_HIGH());
      c.advance(20000);
      expect(a.coreReady).toBe(true);
      expect(a.readiness().programsReady).toBe(true);
      expect(fake.violations).toEqual([]);
    } finally { console.warn = w; }
  });

  it('a failed base link reaches the core listener as a failure', () => {
    const { c, fake } = setup({ failLinkContaining: 'u_cells' });
    const a = make(fake);
    let core: string | null | undefined;
    a.onCoreReady((f) => { core = f; });
    c.advance(20000);
    expect(typeof core).toBe('string');
    expect(a.coreReady).toBe(false);
    expect(fake.violations).toEqual([]);
  });

  it('a hidden tab (timers once a second) still gets there', () => {
    const { c, fake } = setup();
    const a = make(fake);
    a.prepare(PLAN_HIGH());
    c.advance(120000, undefined, 1000);
    expect(a.readiness().programsReady).toBe(true);
    expect(fake.violations).toEqual([]);
  });

  it('dispose with a link in flight (logout) asks nothing and issues no further link', () => {
    const { c, fake, queue } = setup();
    const a = make(fake);
    a.prepare(PLAN_HIGH());
    c.advance(100);
    expect(queue.inFlight).toBe(true);
    a.dispose();
    queue.dispose();
    const links = linkOrder(fake);
    c.advance(20000);
    expect(linkOrder(fake)).toBe(links);
    expect(queue.busy).toBe(false);
    expect(fake.violations).toEqual([]);
  });

  it('the context lost with a link in flight: the queue is cleared without a GL call, and a restore links again', () => {
    const { c, fake, queue } = setup();
    const a = make(fake);
    let cores = 0;
    a.onCoreReady(() => { cores++; });
    c.advance(100);
    expect(queue.inFlight).toBe(true);
    const calls = fake.log.length;
    queue.reset();
    expect(fake.log.length).toBe(calls);
    fake.loseLinks();
    expect(queue.busy).toBe(false);
    a.restoreContext();
    a.onCoreReady(() => { cores++; });
    c.advance(20000);
    expect(cores).toBe(1);
    expect(a.coreReady).toBe(true);
  });

  it('the world\'s uploads are held while a long link is in flight, and go once it is done', () => {
    const { c, fake, queue } = setup();
    const a = make(fake);
    c.advance(5000);
    let flushed = 0;
    const textures = a.textures!;
    const flush = textures.flush.bind(textures);
    textures.flush = ((...args: []) => { flushed++; return flush(...args); }) as typeof textures.flush;
    a.prepare({ sway: false, detailFade: false, softGlow: false, water: 2, grass: null, godRays: false });
    c.advance(0);
    expect(queue.longInFlight).toBe(true);
    a.settleUploads();
    expect(flushed).toBe(0);
    c.advance(20000);
    a.settleUploads();
    expect(flushed).toBe(1);
  });

  it('far scenery: the tunnel links its programs, then pays its GPU memory piece by piece, and the first drawn frame has none left', () => {
    const { c, fake } = setup();
    const a = make(fake);
    const plan = { sway: false, detailFade: false, softGlow: false, water: 0, grass: null, godRays: false };
    c.advance(5000);
    a.settleUploads();
    const base = a.readiness().uploadDebt, far = () => (a as unknown as { far: { setUpOwed: number } | null }).far;
    a.prepare({ ...plan, farScenery: true });
    expect(a.readiness().uploadDebt).toBe(base + 1);
    c.advance(20000);
    const owed: number[] = [], from = fake.log.length;
    for (let i = 0; i < 4; i++) { a.invalidateGlState(); a.settleUploads(); owed.push(a.readiness().uploadDebt - base); }
    expect(owed).toEqual([2, 1, 0, 0]);
    expect(far()!.setUpOwed).toBe(0);
    expect(fake.since(from).filter((x) => x.name === 'texStorage3D')).toHaveLength(2);
    expect(a.farFailure).toBeNull();
    expect(fake.violations).toEqual([]);
  });

  it('the tunnel skips a frame while two of its own are unfinished behind a link', () => {
    const { c, fake } = setup({}, () => 500);
    const a = make(fake);
    c.advance(1000); // the mesh program has linked: the tunnel can draw
    expect(a.tunnelFrameDue()).toBe(true);
    a.tunnelFrameDone();
    expect(a.tunnelFrameDue()).toBe(true);
    a.tunnelFrameDone();
    expect(a.tunnelFrameDue()).toBe(false);
    c.advance(2000);
    expect(a.tunnelFrameDue()).toBe(true);
    expect(fake.violations).toEqual([]);
  });

  it('prepare twice starts nothing twice', () => {
    const { c, fake } = setup();
    const a = make(fake);
    a.prepare(PLAN_HIGH());
    c.advance(30000);
    const links = linkOrder(fake);
    a.prepare(PLAN_HIGH());
    c.advance(1000);
    expect(linkOrder(fake)).toBe(links);
    expect(c.now()).toBeGreaterThan(LINK_POLL_MS);
  });
});

describe('with the extension', () => {
  const run = (linkQueue: boolean) => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: [...EXT, 'KHR_parallel_shader_compile'] });
    const a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS, linkQueue });
    expect(a.finishPrograms()).toBeNull();
    return { a, fake };
  };

  it('the build makes the same GL calls in the same order with the switch on and off', () => {
    const on = run(true), off = run(false);
    expect(on.a.linksAsync).toBe(false);
    expect(on.a.coreReady).toBe(true);
    expect(on.fake.names()).toEqual(off.fake.names());
    expect(peekLinkQueue(on.fake.gl)?.busy ?? false).toBe(false);
  });

  it('prepare issues the late sets at once, and nothing with the switch off', () => {
    const on = run(true), off = run(false);
    const before = linkOrder(on.fake);
    on.a.prepare(PLAN_HIGH()); off.a.prepare(PLAN_HIGH());
    expect(linkOrder(on.fake)).toBeGreaterThan(before);
    expect(linkOrder(off.fake)).toBe(before);
    expect(on.a.readiness().programsReady).toBe(true);
  });
});

describe('stir: an unseen canvas is cleared while a link is waited for', () => {
  const K = { DRAW_FRAMEBUFFER: 3, DRAW_FRAMEBUFFER_BINDING: 4, COLOR_CLEAR_VALUE: 5, COLOR_WRITEMASK: 6, SCISSOR_TEST: 7, RASTERIZER_DISCARD: 8 };
  /** A context that only keeps the state a clear depends on; its fence answers once `done` is set. Everything a clear could be spoilt by starts out set. */
  function stateGl(canvas: unknown) {
    const set = () => ({ target: 'theirs' as string | null, colour: [0.25, 0.5, 0.75, 1], mask: [true, true, true, true], scissor: true, discard: true });
    const state = set(), clears: Array<ReturnType<typeof set>> = [], fence = { done: false };
    const waits = (p: number): never => { throw new Error(`asked ${p}: the browser waits for the GPU process to answer it`); };
    const cap = (c: number, on: boolean): void => { if (c === K.SCISSOR_TEST) state.scissor = on; else if (c === K.RASTERIZER_DISCARD) state.discard = on; };
    const gl = {
      ...K, canvas, SYNC_GPU_COMMANDS_COMPLETE: 1, TIMEOUT_EXPIRED: 2, COLOR_BUFFER_BIT: 9,
      fenceSync: () => ({}), flush: () => undefined, deleteSync: () => undefined, isContextLost: () => false, clientWaitSync: () => (fence.done ? 10 : 2),
      getParameter: (p: number) => (p === K.DRAW_FRAMEBUFFER_BINDING ? state.target : p === K.COLOR_CLEAR_VALUE ? Float32Array.from(state.colour) : waits(p)),
      isEnabled: (c: number) => (c === K.SCISSOR_TEST ? state.scissor : state.discard),
      enable: (c: number) => cap(c, true), disable: (c: number) => cap(c, false),
      colorMask: (...m: boolean[]) => { state.mask = m; }, clearColor: (...c: number[]) => { state.colour = c; },
      bindFramebuffer: (_t: number, fb: string | null) => { state.target = fb; },
      clear: () => { clears.push({ ...state, colour: [...state.colour], mask: [...state.mask] }); },
    } as unknown as WebGL2RenderingContext;
    return { gl, state, clears, fence, set };
  }
  function waiting(canvas: unknown, parallel = false) {
    const c = clock(), g = stateGl(canvas);
    const queue = new LinkQueue(g.gl, { parallel, timers: c.timers });
    queue.submit({ name: 'mesh', issue: () => undefined, linked: () => undefined, abandon: () => undefined });
    c.advance(400);
    return { c, queue, ...g };
  }
  const blue = (w: ReturnType<typeof waiting>): number[] => w.clears.map((x) => Math.round(x.colour[2]! * 100) / 100);
  const detached = { isConnected: false };

  it('the clear gets past a scissor test and a discard left on, asks nothing that waits, and puts every state back', () => {
    const w = waiting(detached);
    expect(w.clears.length).toBeGreaterThan(1);
    for (const x of w.clears) expect([x.target, x.mask, x.scissor, x.discard, x.colour[3]]).toEqual([null, [true, true, true, true], false, false, 0]);
    expect(w.state).toEqual(w.set());
  });

  it('another colour each time, no more often than LINK_STIR_MS, and the buffer is left untouched-looking when the wait ends', () => {
    const w = waiting(detached);
    expect(w.clears.length).toBeLessThanOrEqual(400 / LINK_STIR_MS + 1);
    const seen = blue(w);
    for (let i = 1; i < seen.length; i++) expect(seen[i]).not.toBe(seen[i - 1]);
    expect(seen[0]).toBe(LINK_STIR_TINT);
    if (seen.at(-1) === 0) w.c.advance(LINK_STIR_MS); // end on a tint, so that there is something to take back
    expect(blue(w).at(-1)).toBe(LINK_STIR_TINT);
    w.fence.done = true;
    const before = w.clears.length;
    w.c.advance(1000);
    expect(blue(w).slice(before)).toEqual([0]);
    expect(w.state).toEqual(w.set());
  });

  it('a canvas shown while it is tinted is not cleared again', () => {
    const canvas = { isConnected: true, style: { visibility: 'hidden' } };
    const w = waiting(canvas);
    canvas.style.visibility = 'visible';
    const before = w.clears.length;
    w.c.advance(200);
    w.fence.done = true;
    w.c.advance(1000);
    expect(w.clears.length).toBe(before);
  });

  const page = (visibility: string, shown?: boolean) => ({ isConnected: true, style: { visibility }, ...(shown === undefined ? {} : { checkVisibility: () => shown }) });
  it.each([
    ['not in the page (the preview\'s canvas)', detached, true],
    ['hidden by its own style (the game\'s canvas before the world)', page('hidden', false), true],
    ['hidden by its own style, in a browser without checkVisibility', page('hidden'), true],
    ['hidden through a parent, or by display:none', page('', false), true],
    ['on screen', page('', true), false],
    ['on screen, its style set visible', page('visible', true), false],
    ['in the page, in a browser that cannot say', page(''), false],
    ['an OffscreenCanvas, which cannot say', { width: 1, height: 1 }, false],
    ['no canvas', undefined, false],
  ])('%s', (_name, canvas, stirred) => {
    expect(waiting(canvas).clears.length > 0).toBe(stirred);
  });

  it('asks checkVisibility about the visibility a parent gives', () => {
    const asked: unknown[] = [];
    waiting({ isConnected: true, style: { visibility: '' }, checkVisibility: (o: unknown) => { asked.push(o); return true; } });
    expect(asked[0]).toMatchObject({ visibilityProperty: true, checkVisibilityCSS: true });
  });

  it('with the parallel extension nothing is cleared, waiting callbacks or not', () => {
    const w = waiting(detached, true);
    w.queue.soon(() => undefined);
    w.c.advance(400);
    expect(w.clears).toEqual([]);
  });

  /** A whole instance whose programs link a few at a time, on a canvas the page shows or hides: the clears made while a settings change links. */
  function settingsChange(canvas: object) {
    const { c, fake } = setup();
    Object.assign(fake.gl, { canvas });
    const a = make(fake);
    c.advance(5000);
    const clears = fake.count('clear'), links = linkOrder(fake);
    a.prepare(PLAN_HIGH());
    c.advance(5000);
    expect(linkOrder(fake)).toBeGreaterThan(links);
    expect(fake.violations).toEqual([]);
    return fake.count('clear') - clears;
  }

  it('never clears a world on screen while a settings change links programs; the same run unseen does, asking nothing it may not', () => {
    const size = { width: 800, height: 600 };
    expect(settingsChange({ ...size, isConnected: true, style: { visibility: 'visible' }, checkVisibility: () => true })).toBe(0);
    expect(settingsChange({ ...size, isConnected: false })).toBeGreaterThan(0);
  });
});

describe('the order and the tiers the front door asks for', () => {
  const NAMES = ['land', 'mesh', 'sky', 'post', 'grassCard', 'particle'];
  function ordered() {
    const c = clock(), fake = createFakeGl({ canvasSamples: 4, extensions: EXT });
    const queue = new LinkQueue(fake.gl, { parallel: false, timers: c.timers });
    const out: string[] = [];
    const submit = (): void => { for (const n of NAMES) queue.submit({ name: n, issue: () => { out.push(n); }, linked: () => undefined, abandon: () => undefined }); };
    return { c, queue, out, submit, costs: () => out.map(linkCostOf) };
  }

  it.each([false, true])('shortestFirst puts the cheapest out first, whatever the tier (longestFirst also set: %s)', (longest) => {
    const r = ordered();
    r.queue.longestFirst = () => longest;
    r.queue.shortestFirst = () => true;
    r.submit();
    r.c.advance(5000);
    expect(r.costs()).toEqual(NAMES.map(linkCostOf).sort((a, b) => a - b));
  });

  it('topTier 0 lets the tunnel\'s program out and nothing else, a cheap one in its group neither; all go when it lifts', () => {
    const r = ordered();
    let top = 0;
    r.queue.topTier = () => top;
    r.submit();
    r.c.advance(5000);
    expect(r.out.map(linkTierOf)).toEqual([0]);
    expect(r.queue.busy).toBe(true);
    top = Infinity;
    r.c.advance(5000);
    expect(r.out).toHaveLength(NAMES.length);
  });

  it('a canvas the host says is covered is cleared although the page shows it', () => {
    const c = clock(), calls: string[] = [];
    const gl = {
      canvas: { isConnected: true, style: { visibility: 'visible' }, checkVisibility: () => true },
      fenceSync: () => ({}), flush: () => undefined, deleteSync: () => undefined, isContextLost: () => false, clientWaitSync: () => 2, TIMEOUT_EXPIRED: 2,
      getParameter: () => [0, 0, 0, 0], isEnabled: () => false, enable: () => undefined, disable: () => undefined, clearColor: () => undefined, bindFramebuffer: () => undefined,
      clear: () => { calls.push('clear'); },
    } as unknown as WebGL2RenderingContext;
    const queue = new LinkQueue(gl, { parallel: false, timers: c.timers });
    let covered = false;
    queue.covered = () => covered;
    queue.submit({ name: 'mesh', issue: () => undefined, linked: () => undefined, abandon: () => undefined });
    c.advance(200);
    expect(calls).toEqual([]);
    covered = true;
    c.advance(200);
    expect(calls.length).toBeGreaterThan(1);
  });

  it('a canvas on screen is looked at no more often than LINK_STIR_MS', () => {
    const c = clock();
    let looks = 0;
    const gl = {
      canvas: { isConnected: true, style: { visibility: '' }, checkVisibility: () => { looks++; return true; } },
      fenceSync: () => ({}), flush: () => undefined, deleteSync: () => undefined, isContextLost: () => false, clientWaitSync: () => 2, TIMEOUT_EXPIRED: 2,
    } as unknown as WebGL2RenderingContext;
    const queue = new LinkQueue(gl, { parallel: false, timers: c.timers });
    queue.submit({ name: 'mesh', issue: () => undefined, linked: () => undefined, abandon: () => undefined });
    c.advance(400);
    expect(looks).toBeGreaterThan(1);
    expect(looks).toBeLessThanOrEqual(400 / LINK_STIR_MS + 1);
  });
});
