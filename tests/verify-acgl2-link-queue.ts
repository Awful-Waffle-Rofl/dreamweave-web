/**
 * The link queue (acgl2 `gl/LinkQueue.ts`, `Acgl2Init.linkQueue`): on a context without KHR_parallel_shader_compile no call may ask the graphics side anything while a
 * link is unfinished, because it waits for the whole link queue with the page stopped. The fake GL's link model (`linkModel`) records and throws on such a call; every
 * timer and the clock are the test's own.
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS, type ProgramPlan } from '../packages/acgl2/src/index.js';
import { LINK_POLL_MS, LinkQueue, linkQueueFor, peekLinkQueue, linkCostOf, type LinkTimers } from '../packages/acgl2/src/gl/LinkQueue.js';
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
