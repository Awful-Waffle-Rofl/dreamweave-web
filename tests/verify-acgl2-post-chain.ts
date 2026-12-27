/**
 * F1 - the post chain (packages/acgl2/src/post): the offscreen scene target and the ordered stages, against the recording fake context.
 * What is pinned: nothing is allocated and no GL call is made while no stage is enabled; the scene target's sample count follows the canvas's; RGBA16F only for an HDR stage on a context
 * that can render to float; the resolve, the stage order and ping-pong, the composite onto the default framebuffer last; resize, context loss and the idle release.
 */
import { describe, expect, it } from 'vitest';
import { createFakeGl, type FakeCall, type FakeGl, type FakeTexture } from './_harness/acgl2FakeGl.js';
import { PostChain, POST_IDLE_FRAMES } from '../packages/acgl2/src/post/PostChain.ts';
import type { PostStage, PostStageContext } from '../packages/acgl2/src/post/PostStage.ts';
import { POST_COPY_DEPTH_FRAGMENT, POST_COPY_FRAGMENT } from '../packages/acgl2/src/post/shaders.ts';
import { createIdentityStage } from '../packages/acgl2/src/post/IdentityStage.ts';
import type { GpuPassTimer } from '../packages/acgl2/src/gl/GpuPassTimer.ts';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const RGBA8 = 0x8058, RGBA16F = 0x881a, DEPTH24_STENCIL8 = 0x88f0;

interface Rig { fake: FakeGl; chain: PostChain; logs: string[]; gl: WebGL2RenderingContext }

function rig(o: { canvasSamples?: number; formatSamples?: number[]; floatExt?: boolean; idleFrames?: number; floatRefused?: boolean } = {}): Rig {
  const holder: { fake: FakeGl | null } = { fake: null };
  const fake = createFakeGl({
    canvasSamples: o.canvasSamples ?? 4, formatSamples: o.formatSamples, extensions: o.floatExt ? ['EXT_color_buffer_float'] : [],
    framebufferStatus: o.floatRefused ? () => (liveTextures(holder.fake!).some((t) => (t.storage?.[2] as number) === RGBA16F) ? 0x8cd6 : 0x8cd5) : undefined,
  });
  holder.fake = fake;
  const logs: string[] = [];
  const chain = new PostChain(fake.gl, { log: (m) => logs.push(m), idleFrames: o.idleFrames });
  return { fake, chain, logs, gl: fake.gl };
}

/** The textures created and not deleted. */
function liveTextures(f: FakeGl): FakeTexture[] {
  const dead = new Set(f.deleted('texture'));
  return f.textures.filter((t) => !dead.has(t));
}

/** One recording stage: its enabled flag, and what each `render` saw (the colour texture, the framebuffer bound at that moment). */
function stage(f: FakeGl, id: string, o: { order?: number; hdr?: boolean; needsDepth?: boolean; on?: boolean; trace?: string[] } = {}) {
  const seen: Array<{ color: WebGLTexture; fb: unknown; depth: WebGLTexture | null; hdr: boolean; w: number; h: number }> = [];
  const s: PostStage & { on: boolean; seen: typeof seen; lost: number; released: number } = {
    id, order: o.order, hdr: o.hdr, needsDepth: o.needsDepth, on: o.on ?? true, seen, lost: 0, released: 0,
    enabled() { return s.on; },
    render(c: PostStageContext) { seen.push({ color: c.color, fb: boundFb(f.log), depth: c.depth, hdr: c.hdr, w: c.width, h: c.height }); o.trace?.push(id); c.drawFullscreen(); },
    contextLost() { s.lost++; },
    release() { s.released++; },
  };
  return s;
}

/** The framebuffer the last bindFramebuffer(FRAMEBUFFER | DRAW_FRAMEBUFFER) bound. */
function boundFb(log: FakeCall[]): unknown {
  for (let i = log.length - 1; i >= 0; i--) if (log[i].name === 'bindFramebuffer' && (log[i].args[0] === 0x8d40 || log[i].args[0] === 0x8ca9)) return log[i].args[1];
  return undefined;
}

/** Framebuffer -> {colour texture, depth texture} attached, replayed from the log. */
function attachments(f: FakeGl): Map<unknown, { colour?: unknown; depth?: unknown; colourRb?: unknown; depthRb?: unknown }> {
  const m = new Map<unknown, { colour?: unknown; depth?: unknown; colourRb?: unknown; depthRb?: unknown }>();
  let cur: unknown = null;
  for (const c of f.log) {
    if (c.name === 'bindFramebuffer' && c.args[0] === 0x8d40) cur = c.args[1];
    else if (c.name === 'framebufferTexture2D' && cur) {
      const e = m.get(cur) ?? {};
      if (c.args[1] === 0x8ce0) e.colour = c.args[3]; else e.depth = c.args[3];
      m.set(cur, e);
    } else if (c.name === 'framebufferRenderbuffer' && cur) {
      const e = m.get(cur) ?? {};
      if (c.args[1] === 0x8ce0) e.colourRb = c.args[3]; else e.depthRb = c.args[3];
      m.set(cur, e);
    }
  }
  return m;
}

const calls = (f: FakeGl, name: string): FakeCall[] => f.log.filter((c) => c.name === name);
const storages = (f: FakeGl): Array<{ internal: number; w: number; h: number }> => calls(f, 'texStorage2D').map((c) => ({ internal: c.args[2] as number, w: c.args[3] as number, h: c.args[4] as number }));
const frame = (r: Rig, w = 64, h = 32, keepDepth = false): WebGLFramebuffer => { r.chain.active(); const fb = r.chain.begin(w, h, keepDepth); r.chain.end(); return fb; };

describe('PostChain: no stage enabled is no chain', () => {
  it('constructing it and asking active() for hundreds of frames makes not one GL call and allocates nothing', () => {
    const r = rig();
    for (let i = 0; i < 400; i++) expect(r.chain.active()).toBe(false);
    expect(r.fake.log).toEqual([]);
    expect(r.fake.created('framebuffer')).toEqual([]);
    expect(r.fake.created('texture')).toEqual([]);
    expect(r.fake.created('renderbuffer')).toEqual([]);
    expect(r.fake.created('program')).toEqual([]);
    expect(r.chain.info().format).toBeNull();
  });

  it('a registered stage that is not enabled changes nothing (still no GL call, still inactive)', () => {
    const r = rig();
    const s = stage(r.fake, 'grade', { on: false });
    r.chain.register(s);
    for (let i = 0; i < 50; i++) expect(r.chain.active()).toBe(false);
    expect(r.fake.log).toEqual([]);
  });

  it('control: the same chain with that stage enabled is active and does build targets', () => {
    const r = rig();
    const s = stage(r.fake, 'grade');
    r.chain.register(s);
    expect(r.chain.active()).toBe(true);
    r.chain.begin(64, 32, false);
    expect(r.fake.created('framebuffer').length).toBeGreaterThan(0);
  });

  it('the identity stage is built in and off: only the debug modes turn the chain on', () => {
    const r = rig();
    expect(r.chain.stageIds()).toEqual(['identity']);
    expect(r.chain.active()).toBe(false);
    r.chain.debug = 'target';
    expect(r.chain.active()).toBe(true);
    expect(r.chain.info().stages).toEqual([]);
    r.chain.debug = 'identity';
    expect(r.chain.active()).toBe(true);
    expect(r.chain.info().stages).toEqual(['identity']);
    r.chain.debug = 'none';
    expect(r.chain.active()).toBe(false);
  });
});

describe('PostChain: the depth debug mode (the cost arm of a stage that needs the scene depth)', () => {
  it('with an inlineable HDR stage on: none keeps the grade inline and the chain off; target runs it as a stage on RGBA16F with no depth; depth adds the resolved depth texture', () => {
    const r = rig({ floatExt: true });
    const g = stage(r.fake, 'grade', { hdr: true });
    (g as { inlineable?: boolean }).inlineable = true;
    r.chain.register(g);
    expect(r.chain.active()).toBe(false);
    expect(r.chain.gradeInline()).toBe(true);
    r.chain.debug = 'target';
    frame(r);
    expect(g.seen[g.seen.length - 1].depth).toBeNull();
    expect(r.chain.gradeInline()).toBe(false);
    expect(r.chain.info()).toMatchObject({ stages: ['grade'], format: 'rgba16f', depthTexture: false });
    r.chain.debug = 'depth';
    frame(r);
    expect(r.chain.info()).toMatchObject({ stages: ['grade'], format: 'rgba16f', depthTexture: true });
    expect(g.seen[g.seen.length - 1].depth).not.toBeNull(); // the mode alone resolves the depth and hands it to the stages
    r.chain.debug = 'none';
    expect(r.chain.active()).toBe(false);
  });

  it('with no stage on, depth is target plus the depth texture', () => {
    const r = rig();
    r.chain.debug = 'depth';
    expect(r.chain.active()).toBe(true);
    r.chain.begin(64, 32, false); r.chain.end();
    expect(r.chain.info()).toMatchObject({ stages: [], depthTexture: true });
  });
});

describe('PostChain: the scene target', () => {
  it('multisampled with the canvas\'s own sample count, colour RGBA8 and DEPTH24_STENCIL8 (the stencil the portal punches use)', () => {
    const r = rig({ canvasSamples: 4 });
    r.chain.debug = 'target';
    const fb = frame(r);
    const ms = calls(r.fake, 'renderbufferStorageMultisample').map((c) => [c.args[1], c.args[2]]);
    expect(ms).toEqual([[4, RGBA8], [4, DEPTH24_STENCIL8]]);
    expect(r.fake.count('renderbufferStorage')).toBe(0);
    const att = attachments(r.fake).get(fb)!;
    expect(att.colourRb).toBeTruthy();
    expect(att.depthRb).toBeTruthy();
    expect(r.chain.info()).toMatchObject({ format: 'rgba8', samples: 4, width: 64, height: 32 });
  });

  it('the sample count is whatever the canvas has (2 here), and the chain asked the DEFAULT framebuffer', () => {
    const r = rig({ canvasSamples: 2, formatSamples: [4, 2, 1] });
    r.chain.debug = 'target';
    frame(r);
    expect(calls(r.fake, 'renderbufferStorageMultisample').map((c) => c.args[1])).toEqual([2, 2]);
    // the probe is made with framebuffer null bound
    const probe = r.fake.log.findIndex((c) => c.name === 'getParameter');
    expect(r.fake.log.slice(0, probe).filter((c) => c.name === 'bindFramebuffer').pop()?.args).toEqual([0x8d40, null]);
  });

  it('capped by what the formats support, and said once', () => {
    const r = rig({ canvasSamples: 8, formatSamples: [4, 2, 1] });
    r.chain.debug = 'target';
    frame(r); frame(r, 96, 48);
    expect(calls(r.fake, 'renderbufferStorageMultisample').map((c) => c.args[1])).toEqual([4, 4, 4, 4]);
    expect(r.logs.filter((m) => /8 samples/.test(m))).toHaveLength(1);
  });

  it('a canvas with no multisampling gives a single-sample scene target that draws into the resolve texture itself: no multisample storage, no blit', () => {
    const r = rig({ canvasSamples: 0 });
    r.chain.debug = 'target';
    const fb = frame(r);
    expect(r.fake.count('renderbufferStorageMultisample')).toBe(0);
    expect(r.fake.count('blitFramebuffer')).toBe(0);
    const att = attachments(r.fake).get(fb)!;
    expect(att.colour).toBeTruthy(); // texA directly
    expect(att.depthRb).toBeTruthy();
    expect(r.chain.info().samples).toBe(0);
  });

  it('RGBA8 by default and RGBA16F only for an enabled HDR stage on a context with EXT_color_buffer_float', () => {
    const plain = rig({ floatExt: true });
    plain.chain.register(stage(plain.fake, 'a'));
    frame(plain);
    expect(storages(plain.fake).every((s) => s.internal === RGBA8)).toBe(true);

    const hdr = rig({ floatExt: true });
    hdr.chain.register(stage(hdr.fake, 'bloom', { hdr: true }));
    frame(hdr);
    expect(storages(hdr.fake).map((s) => s.internal)).toEqual([RGBA16F, RGBA16F]);
    expect(calls(hdr.fake, 'renderbufferStorageMultisample')[0].args[2]).toBe(RGBA16F);
    expect(hdr.chain.info().format).toBe('rgba16f');
    expect(hdr.logs).toEqual([]);
  });

  it('an HDR stage without EXT_color_buffer_float gets RGBA8 and one log line, however many frames follow', () => {
    const r = rig({ floatExt: false });
    r.chain.register(stage(r.fake, 'bloom', { hdr: true }));
    frame(r); frame(r); frame(r, 96, 48);
    expect(storages(r.fake).every((s) => s.internal === RGBA8)).toBe(true);
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toMatch(/EXT_color_buffer_float/);
  });

  it('a driver that refuses the float framebuffer falls back to RGBA8, frees the refused targets, and never retries', () => {
    const r = rig({ floatExt: true, floatRefused: true });
    r.chain.register(stage(r.fake, 'bloom', { hdr: true }));
    frame(r); frame(r);
    expect(r.chain.info().format).toBe('rgba8');
    expect(liveTextures(r.fake).every((t) => (t.storage?.[2] as number) === RGBA8)).toBe(true);
    expect(storages(r.fake).filter((s) => s.internal === RGBA16F)).toHaveLength(2); // one refused build, not one per frame
    expect(r.logs).toHaveLength(1);
    expect(r.fake.deleted('framebuffer').length).toBeGreaterThan(0);
  });

  it('an incomplete framebuffer on RGBA8 throws, naming the framebuffer, and leaves nothing allocated', () => {
    const r = rig();
    r.chain.debug = 'target';
    r.fake.setOptions({ incompleteFramebuffer: true });
    r.chain.active();
    expect(() => r.chain.begin(64, 32, false)).toThrow(/incomplete/);
    expect(r.fake.created('framebuffer').length).toBe(r.fake.deleted('framebuffer').length);
    expect(r.chain.info().format).toBeNull();
  });

  it('a depth texture exists only when a stage needs depth or the markers keep it, and the resolve blit then carries the depth bit', () => {
    const without = rig();
    without.chain.debug = 'target';
    frame(without);
    expect(storages(without.fake).some((s) => s.internal === DEPTH24_STENCIL8)).toBe(false);
    expect(without.fake.log.find((c) => c.name === 'blitFramebuffer')!.args[8]).toBe(0x4000);

    const keep = rig();
    keep.chain.debug = 'target';
    frame(keep, 64, 32, true);
    expect(storages(keep.fake).filter((s) => s.internal === DEPTH24_STENCIL8)).toHaveLength(1);
    expect(keep.fake.log.find((c) => c.name === 'blitFramebuffer')!.args[8]).toBe(0x4000 | 0x100);
    expect(keep.chain.info().depthTexture).toBe(true);

    const need = rig();
    const s = stage(need.fake, 'ao', { needsDepth: true });
    need.chain.register(s);
    frame(need);
    expect(storages(need.fake).filter((x) => x.internal === DEPTH24_STENCIL8)).toHaveLength(1);
    expect(s.seen[0].depth).toBeTruthy();
  });

  it('a stage that does not ask for depth is handed none even while the markers keep the depth texture', () => {
    const r = rig();
    const s = stage(r.fake, 'grade');
    r.chain.register(s);
    frame(r, 64, 32, true);
    expect(s.seen[0].depth).toBeNull();
  });
});

describe('PostChain: stages and the composite', () => {
  it('stages run in order (ascending `order`, registration order within it), each reading the previous one\'s output, ping-ponging two textures', () => {
    const r = rig();
    const trace: string[] = [];
    const a = stage(r.fake, 'a', { order: 1, trace }), b = stage(r.fake, 'b', { order: 0, trace }), c = stage(r.fake, 'c', { order: 0, trace });
    r.chain.register(a); r.chain.register(b); r.chain.register(c);
    const sceneFb = frame(r);
    expect(trace).toEqual(['b', 'c', 'a']);
    const att = attachments(r.fake);
    // texA = the resolve target (attached to the resolve fb alongside nothing else), texB the other; b reads texA writes B, c reads B writes A, a reads A writes B
    const colourOf = (fb: unknown): unknown => att.get(fb)?.colour;
    const [sb, sc, sa] = [b.seen[0], c.seen[0], a.seen[0]];
    expect(sb.color).not.toBe(colourOf(sb.fb));
    expect(sc.color).toBe(colourOf(sb.fb)); // c reads what b wrote
    expect(sa.color).toBe(colourOf(sc.fb)); // a reads what c wrote
    expect(sb.color).toBe(colourOf(sc.fb)); // two textures: c wrote the one b read
    expect(sb.fb).not.toBe(sc.fb);
    expect(sa.fb).toBe(sb.fb);
    for (const s of [sb, sc, sa]) { expect(s.w).toBe(64); expect(s.h).toBe(32); expect(s.hdr).toBe(false); }
  });

  it('the composite is the last pass: the default framebuffer, an exact copy of the last stage\'s output, after every stage', () => {
    const r = rig();
    const s1 = stage(r.fake, 's1', { order: 0 }), s2 = stage(r.fake, 's2', { order: 1 });
    r.chain.register(s1); r.chain.register(s2);
    frame(r);
    const draws = r.fake.log.map((c, i) => [c, i] as const).filter(([c]) => c.name === 'drawArrays');
    expect(draws).toHaveLength(3); // two stages and the composite
    const last = draws[2][1];
    const fbBefore = r.fake.log.slice(0, last).filter((c) => c.name === 'bindFramebuffer').pop()!;
    expect(fbBefore.args).toEqual([0x8d40, null]);
    const texBefore = r.fake.log.slice(0, last).filter((c) => c.name === 'bindTexture' && c.args[1] !== null).pop()!;
    const att = attachments(r.fake);
    expect(texBefore.args[1]).toBe(att.get(s2.seen[0].fb)!.colour); // the last stage's output
    expect(r.chain.info().lastPasses).toBe(3);
    // the copy shader reads its pixel with texelFetch: no filtering, so the composite cannot change a value
    expect(r.fake.shaderSources()).toContain(POST_COPY_FRAGMENT);
    expect(POST_COPY_FRAGMENT).toMatch(/texelFetch\(u_color, ivec2\(gl_FragCoord\.xy\), 0\)/);
    expect(POST_COPY_FRAGMENT).not.toMatch(/gl_FragDepth/);
    // the framebuffer is left at the default one, viewport the whole buffer
    expect(boundFb(r.fake.log)).toBeNull();
    expect(r.fake.log.filter((c) => c.name === 'viewport').pop()!.args).toEqual([0, 0, 64, 32]);
  });

  it('the multisampled scene is resolved (colour) into the texture the first stage reads, before any stage', () => {
    const r = rig();
    const s = stage(r.fake, 'g');
    r.chain.register(s);
    const sceneFb = frame(r);
    const blit = r.fake.log.findIndex((c) => c.name === 'blitFramebuffer');
    const firstDraw = r.fake.log.findIndex((c) => c.name === 'drawArrays');
    expect(blit).toBeGreaterThan(-1);
    expect(blit).toBeLessThan(firstDraw);
    const rb = r.fake.log.slice(0, blit).filter((c) => c.name === 'bindFramebuffer');
    expect(rb.slice(-2).map((c) => c.args)).toEqual([[0x8ca8, sceneFb], [0x8ca9, expect.anything()]]);
    expect(r.fake.log[blit].args.slice(0, 8)).toEqual([0, 0, 64, 32, 0, 0, 64, 32]);
    expect(r.fake.log[blit].args[9]).toBe(r.gl.NEAREST);
    const att = attachments(r.fake);
    const resolveFb = r.fake.log[blit - 1].args[1];
    expect(s.seen[0].color).toBe(att.get(resolveFb)!.colour);
  });

  it('the fullscreen state is set up before the passes: scissor, blend, cull, stencil, depth test, discard and alpha-to-coverage off, colour mask on', () => {
    const r = rig();
    r.chain.debug = 'target';
    frame(r);
    const g = r.gl;
    const firstBlit = r.fake.log.findIndex((c) => c.name === 'blitFramebuffer');
    const before = r.fake.log.slice(0, firstBlit);
    for (const cap of [g.SCISSOR_TEST, g.BLEND, g.CULL_FACE, g.STENCIL_TEST, g.DEPTH_TEST, g.POLYGON_OFFSET_FILL, g.SAMPLE_ALPHA_TO_COVERAGE, 0x8c89]) {
      expect(before.some((c) => c.name === 'disable' && c.args[0] === cap), `disable 0x${(cap as number).toString(16)}`).toBe(true);
    }
    expect(before.some((c) => c.name === 'colorMask' && c.args.every((a) => a === true))).toBe(true);
  });

  it('with the markers keeping the depth, the composite writes it into the default framebuffer: the depth copy program, test ALWAYS, write on', () => {
    const r = rig();
    r.chain.debug = 'target';
    frame(r, 64, 32, true);
    expect(r.fake.shaderSources()).toContain(POST_COPY_DEPTH_FRAGMENT);
    expect(POST_COPY_DEPTH_FRAGMENT).toMatch(/gl_FragDepth = texelFetch\(u_depth/);
    const lastDraw = r.fake.log.map((c) => c.name).lastIndexOf('drawArrays');
    const before = r.fake.log.slice(0, lastDraw);
    expect(before.filter((c) => c.name === 'enable').pop()!.args[0]).toBe(r.gl.DEPTH_TEST);
    expect(before.filter((c) => c.name === 'depthFunc').pop()!.args[0]).toBe(r.gl.ALWAYS);
    expect(before.filter((c) => c.name === 'depthMask').pop()!.args[0]).toBe(true);
  });

  it('without the markers keeping depth the composite does not touch the default framebuffer\'s depth (no depth program is even compiled)', () => {
    const r = rig();
    r.chain.debug = 'target';
    frame(r);
    expect(r.fake.shaderSources()).not.toContain(POST_COPY_DEPTH_FRAGMENT);
    const lastDraw = r.fake.log.map((c) => c.name).lastIndexOf('drawArrays');
    expect(r.fake.log.slice(0, lastDraw).filter((c) => c.name === 'depthMask').pop()!.args[0]).toBe(false);
  });

  it('the identity stage under the debug mode adds exactly one fullscreen pass to the target-only chain', () => {
    const t = rig(); t.chain.debug = 'target'; frame(t);
    const i = rig(); i.chain.debug = 'identity'; frame(i);
    expect(t.chain.info().lastPasses).toBe(1);
    expect(i.chain.info().lastPasses).toBe(2);
    expect(i.fake.count('drawArrays')).toBe(2);
  });

  it('register: a duplicate id throws, and the returned function takes the stage out', () => {
    const r = rig();
    const s = stage(r.fake, 'x');
    const off = r.chain.register(s);
    expect(() => r.chain.register(stage(r.fake, 'x'))).toThrow(/already registered/);
    expect(r.chain.active()).toBe(true);
    off();
    expect(r.chain.stageIds()).toEqual(['identity']);
    expect(r.chain.active()).toBe(false);
  });
});

describe('PostChain: resize, context loss, idle release', () => {
  it('the same size reuses the targets; a new size frees the old ones and builds new ones at that size', () => {
    const r = rig();
    r.chain.debug = 'target';
    frame(r, 64, 32);
    const made = r.fake.created('framebuffer').length;
    frame(r, 64, 32); frame(r, 64, 32);
    expect(r.fake.created('framebuffer').length).toBe(made);
    expect(r.fake.deleted('framebuffer')).toEqual([]);
    frame(r, 128, 64);
    expect(r.fake.deleted('framebuffer').length).toBe(made);
    expect(r.fake.created('framebuffer').length).toBe(made * 2);
    expect(storages(r.fake).slice(-2).every((s) => s.w === 128 && s.h === 64)).toBe(true);
    expect(calls(r.fake, 'renderbufferStorageMultisample').slice(-2).map((c) => [c.args[3], c.args[4]])).toEqual([[128, 64], [128, 64]]);
    expect(liveTextures(r.fake).every((t) => (t.storage?.[3] as number) === 128)).toBe(true);
  });

  it('a change of the depth need rebuilds once (the depth texture appears), not every frame', () => {
    const r = rig();
    r.chain.debug = 'target';
    frame(r, 64, 32, false);
    frame(r, 64, 32, true);
    const made = r.fake.created('framebuffer').length;
    frame(r, 64, 32, true); frame(r, 64, 32, true);
    expect(r.fake.created('framebuffer').length).toBe(made);
  });

  it('a lost context: the GL objects are forgotten (no delete on a dead context), the stages are told, and the next frame builds new ones', () => {
    const r = rig();
    const s = stage(r.fake, 'g');
    r.chain.register(s);
    frame(r);
    const made = r.fake.created('framebuffer').length;
    r.chain.contextLost();
    expect(r.fake.deleted('framebuffer')).toEqual([]);
    expect(s.lost).toBe(1);
    expect(r.chain.info().format).toBeNull();
    frame(r);
    expect(r.fake.created('framebuffer').length).toBe(made * 2);
    expect(r.fake.created('program').length).toBeGreaterThan(1); // the composite program is compiled again too
  });

  it('with no stage enabled the targets are freed after the idle frames, once; the next enabled frame builds them again', () => {
    const r = rig({ idleFrames: 3 });
    const s = stage(r.fake, 'g');
    r.chain.register(s);
    frame(r);
    const live = r.fake.created('framebuffer').length;
    s.on = false;
    expect(r.chain.active()).toBe(false); expect(r.chain.active()).toBe(false);
    expect(r.fake.deleted('framebuffer')).toEqual([]); // still within the grace
    expect(r.chain.active()).toBe(false);
    expect(r.fake.deleted('framebuffer').length).toBe(live);
    expect(r.fake.deleted('texture').length).toBe(2);
    expect(r.fake.deleted('renderbuffer').length).toBe(2);
    expect(r.fake.deleted('program').length).toBeGreaterThan(0);
    expect(s.released).toBe(1);
    const callsAfter = r.fake.log.length;
    for (let i = 0; i < 50; i++) r.chain.active();
    expect(r.fake.log.length).toBe(callsAfter); // nothing more, ever, while off
    s.on = true;
    frame(r);
    expect(r.fake.created('framebuffer').length).toBe(live * 2);
  });

  it('a stage that flips on again within the grace keeps its targets (a bloom at a sealed doorway does not reallocate)', () => {
    const r = rig({ idleFrames: POST_IDLE_FRAMES });
    const s = stage(r.fake, 'g');
    r.chain.register(s);
    frame(r);
    const live = r.fake.created('framebuffer').length;
    s.on = false;
    for (let i = 0; i < POST_IDLE_FRAMES - 1; i++) r.chain.active();
    s.on = true;
    frame(r);
    expect(r.fake.created('framebuffer').length).toBe(live);
    expect(r.fake.deleted('framebuffer')).toEqual([]);
  });

  it('dispose frees everything and forgets the stages', () => {
    const r = rig();
    const s = stage(r.fake, 'g');
    r.chain.register(s);
    frame(r);
    r.chain.dispose();
    expect(r.fake.deleted('framebuffer').length).toBe(r.fake.created('framebuffer').length);
    expect(r.fake.deleted('texture').length).toBe(r.fake.created('texture').length);
    expect(r.fake.deleted('renderbuffer').length).toBe(r.fake.created('renderbuffer').length);
    expect(r.chain.stageIds()).toEqual([]);
  });

  it('end() before begin() throws rather than drawing into nothing', () => {
    const r = rig();
    expect(() => r.chain.end()).toThrow(/before begin/);
  });
});

describe('PostChain: the depth texture is sticky (marker flips do not rebuild the target set)', () => {
  it('begin(false), then (true), (false), (true): the set is built once, the depth texture is added once and kept, nothing is deleted', () => {
    const r = rig();
    r.chain.debug = 'target';
    frame(r, 64, 32, false);
    const fbs = r.fake.created('framebuffer').length, texs = r.fake.created('texture').length;
    expect(r.chain.info().depthTexture).toBe(false);
    frame(r, 64, 32, true); // the first marker: one rebuild, with the depth texture
    const fbs2 = r.fake.created('framebuffer').length, deleted2 = r.fake.deleted('framebuffer').length;
    expect(deleted2).toBe(fbs);
    expect(r.chain.info().depthTexture).toBe(true);
    for (const keep of [false, true, false, true, true, false]) frame(r, 64, 32, keep);
    expect(r.fake.created('framebuffer').length).toBe(fbs2);
    expect(r.fake.deleted('framebuffer').length).toBe(deleted2);
    expect(r.fake.created('texture').length).toBe(texs + 3);
    expect(r.chain.info().depthTexture).toBe(true);
  });

  it('the composite still writes depth only on the frames that keep it, and a resize or the idle release drops the sticky texture', () => {
    const r = rig({ idleFrames: 2 });
    r.chain.debug = 'target';
    frame(r, 64, 32, true);
    frame(r, 64, 32, false);
    expect(r.fake.log.filter((c) => c.name === 'drawArrays')).toHaveLength(2);
    // the second composite was the plain copy: its last depthMask before the draw is off
    const lastDraw = r.fake.log.map((c) => c.name).lastIndexOf('drawArrays');
    expect(r.fake.log.slice(0, lastDraw).filter((c) => c.name === 'depthMask').pop()!.args[0]).toBe(false);
    frame(r, 128, 64, false); // a new size is a new set: no depth texture until something asks
    expect(r.chain.info().depthTexture).toBe(false);
    frame(r, 128, 64, true);
    expect(r.chain.info().depthTexture).toBe(true);
    r.chain.debug = 'none';
    r.chain.active(); r.chain.active(); // the idle release frees the set
    r.chain.debug = 'target';
    frame(r, 128, 64, false);
    expect(r.chain.info().depthTexture).toBe(false);
  });
});

describe('PostChain: nothing is looked up or allocated per frame', () => {
  it('after one warm frame getUniformLocation is never called again: the composite (colour and depth variants) and the identity stage set their samplers once, at link time', () => {
    for (const keep of [false, true]) {
      const r = rig();
      r.chain.debug = 'identity';
      frame(r, 64, 32, keep);
      const before = r.fake.count('getUniformLocation');
      expect(before).toBeGreaterThan(0); // control: the lookups do happen, once
      for (let i = 0; i < 10; i++) frame(r, 64, 32, keep);
      expect(r.fake.count('getUniformLocation'), `keepDepth ${keep}`).toBe(before);
      expect(r.fake.count('uniform1i')).toBe(before); // and the samplers are set once, not per frame
    }
  });

  for (const mode of ['identity', 'depth'] as const) it(`the whole cycle (active, begin, the stages, end) allocates nothing once warm in debug mode ${mode}; the probe sees an allocation when one is added`, () => {
    const r = rig();
    const noopStage: PostStage = { id: 'alloc-probe', enabled: () => true, render: (c) => { c.drawFullscreen(); } };
    r.chain.register(noopStage);
    r.chain.debug = mode;
    const cycle = (): void => { r.chain.active(); r.chain.begin(64, 32, mode === 'identity'); r.chain.end(); };
    for (let i = 0; i < 4; i++) cycle(); // real fake-GL frames: the targets, the programs and the first binds happen here
    r.fake.setQuiet(true);
    try {
      const res = allocPerFrame(cycle);
      expect(res.bytesPerFrame, describeAlloc(res)).toBeGreaterThan(-1);
      expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
      let keep: Float64Array | null = null;
      const withAlloc = allocPerFrame(() => { cycle(); keep = new Float64Array(4); });
      void keep;
      expect(withAlloc.bytesPerFrame, describeAlloc(withAlloc)).toBeGreaterThan(res.bytesPerFrame + 50);
      expect(positiveControl().bytesPerFrame).toBeGreaterThan(res.bytesPerFrame);
    } finally { r.fake.setQuiet(false); }
  }, 60_000);
});

describe('PostChain: the reused enabled-stage list', () => {
  it('shrinking and regrowing the enabled set runs exactly the enabled stages, in order, never a stale slot', () => {
    const r = rig();
    const a = stage(r.fake, 'a', { order: 1 }), b = stage(r.fake, 'b', { order: 2 }), c = stage(r.fake, 'c', { order: 3 });
    r.chain.register(a); r.chain.register(b); r.chain.register(c);
    const run = (): string[] => { const before = [a, b, c].map((s) => s.seen.length); frame(r); return [a, b, c].filter((s, i) => s.seen.length > before[i]).map((s) => s.id); };
    expect(run()).toEqual(['a', 'b', 'c']);
    b.on = false; c.on = false;
    expect(run()).toEqual(['a']);
    expect(r.chain.info().stages).toEqual(['a']);
    a.on = false; c.on = true;
    expect(run()).toEqual(['c']);
    b.on = true; a.on = true;
    expect(run()).toEqual(['a', 'b', 'c']);
    a.on = b.on = c.on = false;
    expect(r.chain.active()).toBe(false);
    expect(r.chain.info().stages).toEqual([]);
    // a disabled stage is not kept alive in a slot past the count
    expect((r.chain as unknown as { enabledStages: unknown[] }).enabledStages.every((x) => x === null || x === undefined)).toBe(true);
  });
});

describe('PostChain: stage removal, disabling, HDR verdicts', () => {
  it('the remover releases the stage\'s own GL objects (programs created == deleted after remove + dispose), and does nothing on a lost context', () => {
    const r = rig();
    const id = createIdentityStage(() => true);
    const off = r.chain.register({ ...id, id: 'second-identity' });
    frame(r);
    expect(r.fake.created('program').length).toBe(2); // the chain's composite and this stage's program (the built-in identity stage is off: never compiled)
    off();
    expect(r.fake.deleted('program').length).toBe(1); // the removed stage's program, at once
    r.chain.dispose();
    expect(r.fake.deleted('program').length).toBe(r.fake.created('program').length);

    const lost = rig();
    const s = stage(lost.fake, 'g');
    const offLost = lost.chain.register(s);
    lost.fake.setOptions({ contextLost: true });
    offLost();
    expect(s.released).toBe(0);
    expect(lost.chain.stageIds()).toEqual(['identity']);
  });

  it('disable(): active() is false from then on, the targets are freed, one log line; a context restore clears it', () => {
    const r = rig();
    r.chain.debug = 'target';
    frame(r);
    r.chain.disable(new Error('boom'));
    r.chain.disable(new Error('again'));
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toMatch(/boom/);
    for (let i = 0; i < 5; i++) expect(r.chain.active()).toBe(false);
    expect(r.fake.deleted('framebuffer').length).toBe(r.fake.created('framebuffer').length);
    r.chain.contextLost();
    expect(r.chain.active()).toBe(true);
  });

  it('an RGBA16F refusal on a LOST context does not give up float for the session; on a live context it does; a restore forgets that too', () => {
    const lost = rig({ floatExt: true, floatRefused: true });
    lost.chain.register(stage(lost.fake, 'bloom', { hdr: true }));
    lost.fake.setOptions({ contextLost: true });
    frame(lost);
    expect(lost.chain.info().format).toBe('rgba8'); // this frame fell back
    lost.fake.setOptions({ contextLost: false, framebufferStatus: undefined });
    frame(lost, 96, 48); // the context works again: float is tried again
    expect(lost.chain.info().format).toBe('rgba16f');

    const live = rig({ floatExt: true, floatRefused: true });
    live.chain.register(stage(live.fake, 'bloom', { hdr: true }));
    frame(live);
    live.fake.setOptions({ framebufferStatus: undefined });
    frame(live, 96, 48);
    expect(live.chain.info().format).toBe('rgba8'); // a refusal on a live context sticks
    live.chain.contextLost();
    frame(live, 96, 48);
    expect(live.chain.info().format).toBe('rgba16f'); // the new context gets its own try
  });
});

describe('PostChain: the pass brackets with only the CPU clock set', () => {
  it('names each stage for the timer when the GPU timer is off and the CPU clock is on (`/perfview record`), and not when both are off', () => {
    const r = rig();
    r.chain.register(stage(r.fake, 'a'));
    const names: string[] = [];
    const timer = { enabled: false, cpuClock: null as (() => number) | null, begin: (n: string) => { names.push(n); }, end: () => {} };
    r.chain.timer = timer as unknown as GpuPassTimer;
    frame(r);
    expect(names).not.toContain('post.a');
    timer.cpuClock = () => 0;
    names.length = 0;
    frame(r);
    expect(names).toContain('post.a');
  });
});
