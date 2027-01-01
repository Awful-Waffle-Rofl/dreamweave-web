/**
 * F1 - the world frame (dreamweave/acgl2/frame.ts) with the post chain, through the REAL frame function, a REAL PostChain and the recording fake context, one log for GL and acgl2 calls.
 * Pinned: with no stage enabled the frame is exactly the canvas frame it was on origin/acgl2 (the golden sequence below is that frame's, written from its code, not from the new code);
 * with a stage enabled the world draws into the scene target, the chain composites onto the canvas before the deferred markers and the overlay hook, and the capture and luma readers (which
 * SceneManager runs right after the world draw) see the finished canvas.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeGl, type FakeCall, type FakeGl } from './_harness/acgl2FakeGl.js';
import { Acgl2FrameError, drawAcgl2Frame, type Acgl2FrameApi, type Acgl2FrameDeps } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { PostChain } from '../packages/acgl2/src/post/PostChain.ts';
import type { PostStage } from '../packages/acgl2/src/post/PostStage.ts';
import { POST_COPY_DEPTH_FRAGMENT } from '../packages/acgl2/src/post/shaders.ts';

const W = 64, H = 32;
const fogOff = { on: false, color: new Float32Array(3), near: 0, far: 0 };

interface Rig {
  /** The drawing-buffer size the fake world reports (default W x H); set it to 0 to model a hidden canvas. */
  size: { w: number; h: number };
  fake: FakeGl; chain: PostChain; stage: PostStage & { on: boolean; throws: boolean }; logs: string[];
  /** The ordered log: GL calls as `name`, acgl2 calls as `acgl2.name`. */
  names(): string[];
  /** Every acgl2 call with its arguments. */
  acgl2Calls(): FakeCall[];
  draw(extra?: Partial<Acgl2FrameDeps>): ReturnType<typeof drawAcgl2Frame>;
}

interface RigOptions { markers?: boolean | 'inactive' | 'absent'; throwIn?: 'drawOpaque' | 'drawMarkers' | 'begin'; sky?: boolean }

function rig(o: RigOptions = {}): Rig {
  const fake = createFakeGl({ canvasSamples: 4 });
  const push = (name: string, ...args: unknown[]): void => { fake.log.push({ name: `acgl2.${name}`, args }); };
  const logs: string[] = [];
  const chain = new PostChain(fake.gl, { log: (m) => { logs.push(m); } });
  const stage: PostStage & { on: boolean; throws: boolean } = { id: 'probe', on: false, throws: false, enabled() { if (stage.throws) throw new Error('enabled broke'); return stage.on; }, render(c) { c.drawFullscreen(); } };
  chain.register(stage);
  const acgl2: Acgl2FrameApi = {
    invalidateGlState: () => push('invalidate'),
    beginFrame: (f) => push('beginFrame', f),
    drawSky: (t, pass) => { push('drawSky', pass, t.framebuffer); return 0; },
    drawOpaque: (t) => { push('drawOpaque', t.framebuffer); if (o.throwIn === 'drawOpaque') throw new Error('boom opaque'); },
    drawAlpha: (...a: unknown[]) => { push('drawAlpha', ...a.map((x) => (x !== null && typeof x === 'object' && 'framebuffer' in x ? (x as { framebuffer: unknown }).framebuffer : x)), a.length); },
  };
  if (o.markers !== 'absent') {
    acgl2.drawMarkers = (t) => { push('drawMarkers', t.framebuffer, t.width, t.height); if (o.throwIn === 'drawMarkers') throw new Error('boom markers'); };
    acgl2.markersActive = () => o.markers !== 'inactive' && o.markers !== false;
  }
  const size = { w: W, h: H };
  const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = size.w; v.y = size.h; return v; }, getContext: () => fake.gl };
  const draw = (extra: Partial<Acgl2FrameDeps> = {}) => drawAcgl2Frame({
    world, background: null, acgl2, sky: o.sky !== false, input: () => ({ frame: 1 }) as never, now: () => 0, fog: fogOff as never, post: chain,
    overlay: (f) => push('overlay', f.target.framebuffer, f.target.width, f.target.height), ...extra,
  });
  return { size, fake, chain, stage, logs, names: () => fake.log.map((c) => c.name), acgl2Calls: () => fake.log.filter((c) => c.name.startsWith('acgl2.')), draw };
}

/** The sequence of acgl2 calls and the frame's own GL clear, with the GL noise taken out: what the host frame does. */
const stepsOf = (r: Rig): string[] => r.names().filter((n) => n.startsWith('acgl2.') || n === 'clear');

describe('no stage enabled: the frame is the canvas frame it was', () => {
  it('golden: clear on the canvas, invalidate, begin, sky0, opaque, sky1, alpha (ONE argument), overlay on the same canvas target; no other GL call', () => {
    const r = rig();
    const res = r.draw();
    // the exact GL calls of the clear (the origin frame's clearTarget) and nothing else, then the acgl2 calls
    expect(r.fake.log.map((c) => [c.name, ...c.args.map((a) => (typeof a === 'object' && a !== null ? 'obj' : a))])).toEqual([
      ['bindFramebuffer', 0x8d40, null],
      ['viewport', 0, 0, W, H],
      ['disable', r.fake.gl.SCISSOR_TEST],
      ['disable', 0x8c89],
      ['colorMask', true, true, true, true],
      ['depthMask', true],
      ['stencilMask', 0xff],
      ['clearDepth', 1],
      ['clearStencil', 0],
      ['clearColor', 0, 0, 0, 1],
      ['clear', r.fake.gl.COLOR_BUFFER_BIT | r.fake.gl.DEPTH_BUFFER_BIT | r.fake.gl.STENCIL_BUFFER_BIT],
      ['acgl2.invalidate'],
      ['acgl2.beginFrame', 'obj'],
      ['acgl2.drawSky', 0, null],
      ['acgl2.drawOpaque', null],
      ['acgl2.drawSky', 1, null],
      ['acgl2.drawAlpha', null, 1], // the canvas, one argument: markers draw inside drawAlpha as always
      ['acgl2.overlay', null, W, H],
    ]);
    expect(res).toEqual({ frameMs: 0 });
    expect(r.fake.created('framebuffer')).toEqual([]);
    expect(r.fake.created('texture')).toEqual([]);
  });

  it('a stage that reads the alpha as coverage: the scene target is cleared to alpha 0 and every world pass is told so; any other frame clears opaque and says nothing (the scene object is reused)', () => {
    const r = rig();
    const told: unknown[] = [];
    const seen = (t: { coverage?: boolean }): void => { told.push(t.coverage === true); };
    const draw = (needs: boolean, on: boolean): { clear: unknown; told: unknown[] } => {
      (r.stage as { needsCoverage?: boolean }).needsCoverage = needs;
      r.stage.on = on;
      told.length = 0;
      const from = r.fake.log.length;
      r.draw({ acgl2: { invalidateGlState() {}, beginFrame() {}, drawSky: (t) => { seen(t); return 0; }, drawOpaque: seen, drawAlpha: seen } });
      return { clear: r.fake.log.slice(from).find((c) => c.name === 'clearColor')!.args[3], told: [...told] };
    };
    expect(draw(true, true)).toEqual({ clear: 0, told: [true, true, true, true] });
    expect(draw(false, true)).toEqual({ clear: 1, told: [false, false, false, false] }); // the chain with another stage
    expect(draw(true, false)).toEqual({ clear: 1, told: [false, false, false, false] }); // the canvas frame
  });

  it('the log is identical with no post dependency at all, over many frames (the chain being there costs nothing while no stage is enabled)', () => {
    const a = rig(), b = rig();
    for (let i = 0; i < 30; i++) { a.draw(); b.draw({ post: undefined }); }
    expect(a.names()).toEqual(b.names());
    expect(a.fake.log.length).toBe(b.fake.log.length);
  });

  it('a registered but disabled stage, or markers present, changes nothing either', () => {
    const a = rig({ markers: true }), b = rig({ markers: 'absent' });
    a.draw(); b.draw();
    expect(a.names().filter((n) => n !== 'acgl2.drawAlpha')).toEqual(b.names().filter((n) => n !== 'acgl2.drawAlpha'));
    expect(a.acgl2Calls().find((c) => c.name === 'acgl2.drawAlpha')!.args).toEqual([null, 1]);
    expect(a.names()).not.toContain('acgl2.drawMarkers');
  });

  it('no acgl2: the clear alone, and the chain is not even asked', () => {
    const r = rig();
    let asked = 0;
    r.draw({ acgl2: null, post: { active: () => { asked++; return true; }, begin: () => { throw new Error('begin'); }, end: () => { throw new Error('end'); } } });
    expect(asked).toBe(0);
    expect(r.names().filter((n) => n.startsWith('acgl2.'))).toEqual([]);
    expect(r.names()).toContain('clear');
    expect(r.fake.created('framebuffer')).toEqual([]);
  });
});

describe('a stage enabled: the world goes through the chain', () => {
  it('order: scene target cleared, acgl2 draws on it, markers DEFERRED out of drawAlpha, the chain composites onto the canvas, THEN the markers and the overlay hook draw on the canvas', () => {
    const r = rig();
    r.stage.on = true;
    r.draw();
    const clearIdx = r.names().indexOf('clear');
    const sceneFb = r.fake.log.slice(0, clearIdx).filter((c) => c.name === 'bindFramebuffer').pop()!.args[1];
    expect(sceneFb).toBeTruthy();
    const steps = stepsOf(r);
    expect(steps).toEqual(['clear', 'acgl2.invalidate', 'acgl2.beginFrame', 'acgl2.drawSky', 'acgl2.drawOpaque', 'acgl2.drawSky', 'acgl2.drawAlpha', 'acgl2.invalidate', 'acgl2.drawMarkers', 'acgl2.overlay']);
    // the clear went to the scene framebuffer (a multisampled one: it has renderbuffer attachments), not the canvas
    expect(r.fake.created('framebuffer')).toContain(sceneFb);
    // every acgl2 draw got the scene target; drawAlpha asked for the markers to be deferred
    const c = r.acgl2Calls();
    for (const n of ['acgl2.drawSky', 'acgl2.drawOpaque']) for (const x of c.filter((y) => y.name === n)) expect(x.args[x.args.length - 1]).toBe(sceneFb);
    expect(c.find((x) => x.name === 'acgl2.drawAlpha')!.args).toEqual([sceneFb, true, 2]);
    // the composite (the last drawArrays) lies between drawAlpha and drawMarkers; markers and overlay get the canvas (framebuffer null) at the full size
    const names = r.names();
    const alpha = names.indexOf('acgl2.drawAlpha'), markers = names.indexOf('acgl2.drawMarkers'), overlay = names.indexOf('acgl2.overlay');
    const draws = names.map((n, i) => (n === 'drawArrays' ? i : -1)).filter((i) => i >= 0);
    expect(draws).toHaveLength(2); // the stage and the composite
    expect(draws.every((i) => i > alpha && i < markers)).toBe(true);
    expect(markers).toBeLessThan(overlay);
    expect(c.find((x) => x.name === 'acgl2.drawMarkers')!.args).toEqual([null, W, H]);
    expect(c.find((x) => x.name === 'acgl2.overlay')!.args).toEqual([null, W, H]);
    // the instance forgot its GL shadow after the chain's raw GL, before anything else drew
    expect(names.slice(draws[1], markers)).toContain('acgl2.invalidate');
    // the last framebuffer bound by the frame is the canvas
    expect(r.fake.log.filter((x) => x.name === 'bindFramebuffer' && x.args[0] === 0x8d40).pop()!.args[1]).toBeNull();
  });

  it('the world markers keep the scene depth only when the marker pass has something to draw: the depth-writing composite is used then, the plain copy otherwise', () => {
    const on = rig({ markers: true });
    on.stage.on = true; on.draw();
    expect(on.fake.shaderSources()).toContain(POST_COPY_DEPTH_FRAGMENT);
    expect(on.chain.info().depthTexture).toBe(true);
    for (const m of ['inactive', 'absent'] as const) {
      const off = rig({ markers: m });
      off.stage.on = true; off.draw();
      expect(off.fake.shaderSources(), String(m)).not.toContain(POST_COPY_DEPTH_FRAGMENT);
      expect(off.chain.info().depthTexture, String(m)).toBe(false);
    }
  });

  it('an instance that cannot defer markers draws them inside drawAlpha, as before (one argument), still on the scene target; the composite follows', () => {
    const r = rig({ markers: 'absent' });
    r.stage.on = true; r.draw();
    const a = r.acgl2Calls().find((x) => x.name === 'acgl2.drawAlpha')!;
    expect(a.args[1]).toBe(1);
    expect(r.names()).not.toContain('acgl2.drawMarkers');
    expect(r.names().indexOf('acgl2.overlay')).toBeGreaterThan(r.names().lastIndexOf('drawArrays'));
  });

  it('the debug modes drive the same path (target: the chain with no stage)', () => {
    const r = rig();
    r.chain.debug = 'target';
    r.draw();
    expect(stepsOf(r)).toContain('acgl2.drawMarkers');
    expect(r.names().filter((n) => n === 'drawArrays')).toHaveLength(1);
  });

  it('frameMs spans the composite (the post time is inside the acgl2 frame), measured by the one clock', () => {
    const r = rig();
    r.stage.on = true;
    let t = 0;
    const clock = (): number => (t += 10);
    const res = r.draw({ now: clock });
    expect(res.frameMs).toBe(10); // one start and one end reading: nothing in between reads the clock
  });

  it('stopAfter ends the frame after the named pass but the canvas still gets the chain\'s picture (no markers, no overlay, as in the canvas frame)', () => {
    for (const stop of ['sky', 'opaque', 'main'] as const) {
      const r = rig();
      r.stage.on = true;
      r.draw({ stopAfter: stop });
      const names = r.names();
      expect(names.filter((n) => n === 'drawArrays'), stop).toHaveLength(2);
      expect(names, stop).not.toContain('acgl2.drawMarkers');
      expect(names, stop).not.toContain('acgl2.overlay');
      expect(names, stop).not.toContain('acgl2.drawAlpha');
      expect(r.fake.log.filter((x) => x.name === 'bindFramebuffer' && x.args[0] === 0x8d40).pop()!.args[1], stop).toBeNull();
    }
  });

  it('the overlay hook runs after the composite on the canvas, and a throwing overlay costs only itself', () => {
    const r = rig();
    r.stage.on = true;
    const errs: unknown[] = [];
    r.draw({ overlay: () => { throw new Error('overlay'); }, onOverlayError: (e) => errs.push(e) });
    expect(errs).toHaveLength(1);
    expect(r.names()).toContain('acgl2.drawMarkers');
  });
});

describe('failures with the chain on: the CANVAS is what is cleared', () => {
  const lastBound = (r: Rig): unknown => r.fake.log.filter((x) => x.name === 'bindFramebuffer' && x.args[0] === 0x8d40).pop()!.args[1];

  it('a throw in the opaque pass is Acgl2FrameError(drawOpaque); the frame is re-cleared on framebuffer null, and the chain never composited', () => {
    const r = rig({ throwIn: 'drawOpaque' });
    r.stage.on = true;
    let err: unknown = null;
    try { r.draw(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Acgl2FrameError);
    expect((err as Acgl2FrameError).phase).toBe('drawOpaque');
    expect(r.names().filter((n) => n === 'clear')).toHaveLength(2);
    expect(lastBound(r)).toBeNull();
    expect(r.names().lastIndexOf('clear')).toBeGreaterThan(r.names().indexOf('acgl2.drawOpaque'));
    expect(r.names()).not.toContain('drawArrays');
  });

  it('a stage whose enabled() throws is Acgl2FrameError(post), before any acgl2 call, and the canvas is cleared last', () => {
    const r = rig();
    r.stage.throws = true;
    let err: unknown = null;
    try { r.draw(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Acgl2FrameError);
    expect((err as Acgl2FrameError).phase).toBe('post');
    expect(((err as Acgl2FrameError).cause as Error).message).toBe('enabled broke');
    expect(r.names().filter((n) => n.startsWith('acgl2.'))).toEqual([]);
    expect(r.names()).toContain('clear');
    expect(lastBound(r)).toBeNull();
  });

  it('a driver that refuses the scene target does not fail acgl2: that frame draws on the canvas, the chain turns itself off (one log line), and the next frames are the canvas frame', () => {
    const r = rig();
    r.stage.on = true;
    r.fake.setOptions({ incompleteFramebuffer: true });
    let res: ReturnType<typeof drawAcgl2Frame> | null = null;
    expect(() => { res = r.draw(); }).not.toThrow();
    expect(res).toEqual({ frameMs: 0 });
    // the frame is the canvas frame: every pass on framebuffer null, one-argument drawAlpha, markers inside it, the overlay after
    const c = r.acgl2Calls();
    for (const n of ['acgl2.drawSky', 'acgl2.drawOpaque']) for (const x of c.filter((y) => y.name === n)) expect(x.args[x.args.length - 1]).toBeNull();
    expect(c.find((x) => x.name === 'acgl2.drawAlpha')!.args).toEqual([null, 1]);
    expect(r.names()).not.toContain('acgl2.drawMarkers');
    expect(r.names()).toContain('acgl2.overlay');
    expect(r.names()).not.toContain('drawArrays');
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toMatch(/incomplete/);
    expect(r.fake.deleted('framebuffer').length).toBe(r.fake.created('framebuffer').length);
    // later frames: the chain is off, the golden canvas frame, nothing built
    const made = r.fake.created('framebuffer').length;
    r.fake.setOptions({ incompleteFramebuffer: false });
    r.draw(); r.draw();
    expect(r.chain.active()).toBe(false);
    expect(r.fake.created('framebuffer').length).toBe(made);
    expect(r.logs).toHaveLength(1);
    expect(r.fake.log.filter((x) => x.name === 'bindFramebuffer' && x.args[0] === 0x8d40).pop()!.args[1]).toBeNull();
  });

  it('a drawing buffer with no pixels (a hidden canvas) is drawn on the canvas for that frame without turning the chain off: the next frame with a size is a chain frame', () => {
    const r = rig();
    r.stage.on = true;
    r.size.w = 0; r.size.h = 0;
    let res: ReturnType<typeof drawAcgl2Frame> | null = null;
    expect(() => { res = r.draw(); }).not.toThrow();
    expect(res).not.toBeNull();
    expect(r.logs).toHaveLength(0); // not a driver refusal: nothing is logged
    expect(r.fake.created('framebuffer')).toHaveLength(0); // no target was attempted
    const c = r.acgl2Calls();
    expect(c.find((x) => x.name === 'acgl2.drawAlpha')!.args).toEqual([null, 1]); // the canvas frame: one argument, framebuffer null
    expect(r.names()).not.toContain('acgl2.drawMarkers');
    expect(r.names()).toContain('acgl2.overlay');
    // the canvas gets its size back: the chain is on, a target is built, the world draws into it
    r.size.w = W; r.size.h = H;
    const from = r.fake.log.length;
    r.draw();
    expect(r.logs).toHaveLength(0);
    expect(r.chain.active()).toBe(true);
    expect(r.fake.created('framebuffer').length).toBeGreaterThan(0);
    expect(r.fake.log.slice(from).some((x) => x.name === 'drawArrays')).toBe(true); // the composite ran
    expect(r.chain.info().active).toBe(true);
  });

  it('a chain that cannot disable itself still fails the frame as phase post when begin throws (the canvas cleared): the old contract for a fake without `disable`', () => {
    const r = rig();
    const post = { active: () => true, begin: () => { throw new Error('no target'); }, end: () => undefined };
    let err: unknown = null;
    try { r.draw({ post }); } catch (e) { err = e; }
    expect((err as Acgl2FrameError).phase).toBe('post');
    expect(r.names().filter((n) => n.startsWith('acgl2.'))).toEqual([]);
    expect(lastBound(r)).toBeNull();
  });

  it('a throw in the deferred markers is Acgl2FrameError(drawMarkers)', () => {
    const r = rig({ throwIn: 'drawMarkers' });
    r.stage.on = true;
    let err: unknown = null;
    try { r.draw(); } catch (e) { err = e; }
    expect((err as Acgl2FrameError).phase).toBe('drawMarkers');
    expect(r.names()).not.toContain('acgl2.overlay');
  });
});

describe('the capture and luma readers read the finished canvas (SceneManager.render runs them right after the world draw)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('a capture requested before the frame reads the canvas only after the composite, and a luma sample too', async () => {
    const r = rig();
    r.stage.on = true;
    const reads: string[] = [];
    const canvasEl = { width: W, height: H, style: { visibility: 'visible' } };
    vi.stubGlobal('document', {
      createElement: () => ({ width: 0, height: 0, getContext: () => ({ getImageData: () => ({ data: new Uint8Array(4096) }), drawImage: (src: unknown) => { reads.push(src === canvasEl ? 'drawImage:canvas' : 'drawImage:other'); r.fake.log.push({ name: 'read', args: [] }); } }), toDataURL: () => 'data:image/jpeg;base64,AAAA' }),
    });
    const { SceneManager } = await import('../packages/renderer/src/scene/SceneManager.js');
    const sm = new SceneManager();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (sm as any).renderer = { domElement: canvasEl, getContext: () => r.fake.gl, getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = W; v.y = H; return v; } };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (sm as any).worldDrawHook = () => { r.draw(); };
    const shot = sm.captureNextFrame();
    let luma: unknown = 'unset';
    sm.requestLumaSample((s) => { luma = s; });
    sm.render();
    expect(await shot).toBe('AAAA');
    expect(luma).not.toBe('unset');
    const names = r.names();
    const lastComposite = names.lastIndexOf('drawArrays');
    expect(lastComposite).toBeGreaterThan(-1);
    const firstRead = names.indexOf('read');
    expect(firstRead).toBeGreaterThan(lastComposite);
    expect(firstRead).toBeGreaterThan(names.indexOf('acgl2.overlay'));
    expect(reads.every((x) => x === 'drawImage:canvas')).toBe(true);
    expect(reads.length).toBeGreaterThanOrEqual(2); // the capture's and the luma sample's
  });
});
