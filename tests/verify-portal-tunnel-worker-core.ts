/**
 * The portal tunnel's worker (dreamweave/acgl2/tunnelWorkerCore.ts) with an injected clock and frame source: what it draws while the main thread sends nothing,
 * when it reports its first frame, and what ends it. The snapshots are the real `TeleportAnimation`'s.
 */
import { describe, expect, it } from 'vitest';
import { TELEPORT_ANIM_FADE_TIME, TeleportAnimation, TeleportAnimState, TRANSITION_VIEW_PLANE_DISTANCE } from '../packages/renderer/src/effects/PortalSpaceModel.ts';
import type { TunnelViewSnapshot } from '../packages/acgl2/src/world/tunnelTypes.ts';
import { FakeClock, FakeCores, FakeWorker, FakeWorkerCanvas } from './_harness/portalTunnelWorkerRig.ts';

const FILES = { portal: new Map<number, ArrayBuffer>(), highRes: null };

/** A teleport driven to `state` on the page clock, as GameUI drives it (one pass every 16 ms). */
function teleport(clock: FakeClock, state: TeleportAnimState): { anim: TeleportAnimation; snapshot: TunnelViewSnapshot } {
  let n = 0;
  const anim = new TeleportAnimation(() => [0.1, 0.25, 0.5, 0.75][n++ % 4]);
  const now = (): number => clock.page / 1000;
  if (state === TeleportAnimState.WorldFadeOut || state === TeleportAnimState.TunnelFadeIn) anim.begin(TeleportAnimState.WorldFadeOut, now());
  else anim.begin(TeleportAnimState.Tunnel, now());
  anim.update(now(), 0);
  if (state === TeleportAnimState.TunnelFadeIn) { clock.page += 1001; anim.update(now(), 0); }
  if (state === TeleportAnimState.TunnelContinue) { anim.end(now()); }
  if (state === TeleportAnimState.TunnelFadeOut || state === TeleportAnimState.WorldFadeIn) {
    anim.end(now());
    clock.page += 400;
    anim.update(now(), 0);
  }
  if (state === TeleportAnimState.WorldFadeIn) { clock.page += 1001; anim.update(now(), 0); }
  expect(anim.state).toBe(state);
  return { anim, snapshot: anim.snapshot(90) };
}

function mounted(state: TeleportAnimState = TeleportAnimState.Tunnel, mount = 1) {
  const clock = new FakeClock();
  const cores = new FakeCores();
  const w = new FakeWorker(clock, cores);
  const { anim, snapshot } = teleport(clock, state);
  const startMs = clock.page;
  w.core.handle({ t: 'init', canvas: w.canvas, antialias: true, pageTimeOrigin: 1_000_000 });
  w.core.handle({ t: 'files', files: FILES, settings: { anisotropy: 4 } });
  w.core.handle({ t: 'start', mount, startMs, width: 800, height: 600, settings: { anisotropy: 4 }, snapshot });
  /** `ms` of worker frames, one every 20 ms, with nothing from the page. */
  const run = (ms: number): void => { for (let t = 0; t < ms; t += 20) { clock.page += 20; w.animationFrame(); } };
  return { clock, cores, w, anim, snapshot, startMs, run };
}

describe('the worker with no main ticks', () => {
  it('advances its frames on its own clock, given in PAGE time', () => {
    const r = mounted();
    const from = r.clock.page;
    r.run(200);
    expect(r.cores.draws).toHaveLength(10);
    expect(r.cores.draws.map((d) => d.view.nowMs)).toEqual(Array.from({ length: 10 }, (_, i) => from + 20 * (i + 1)));
    expect(r.cores.starts).toEqual([r.startMs]);
    expect(r.w.outbox.filter((m) => m.t === 'frame')).toHaveLength(10);
  });

  it('lets the roll finish its segment and rest there', () => {
    const r = mounted();
    r.run(3000); // the longest segment retail draws is 1.8 s
    const rolls = r.cores.draws.map((d) => d.view.rollDeg);
    expect(new Set(rolls.slice(0, 20)).size).toBeGreaterThan(5); // it did move
    expect(rolls.slice(-20)).toEqual(Array(20).fill(r.snapshot.rotEndAngle));
  });

  it('clamps the zoom-out at the fully zoomed view and does not end the tunnel', () => {
    const r = mounted(TeleportAnimState.TunnelFadeOut);
    r.run(TELEPORT_ANIM_FADE_TIME * 1000 + 600);
    const ratios = r.cores.draws.map((d) => d.view.viewDistanceRatio!);
    expect(ratios[0]).toBeLessThan(2);
    for (const ratio of ratios.slice(-20)) expect(ratio).toBeCloseTo(1 / TRANSITION_VIEW_PLANE_DISTANCE, 6);
    expect(r.cores.draws).toHaveLength((TELEPORT_ANIM_FADE_TIME * 1000 + 600) / 20);
    expect(r.w.animating).toBe(true);
  });

  it('clamps a zoom-in at the game\'s own view, and holds the tunnel however long', () => {
    const fadeIn = mounted(TeleportAnimState.TunnelFadeIn);
    fadeIn.run(5000);
    expect(fadeIn.cores.draws.at(-1)!.view.viewDistanceRatio).toBe(1);
    for (const state of [TeleportAnimState.Tunnel, TeleportAnimState.TunnelContinue]) {
      const r = mounted(state);
      r.run(60_000);
      expect(r.cores.draws).toHaveLength(3000);
      expect(r.cores.draws.every((d) => d.view.viewDistanceRatio === null)).toBe(true);
    }
  });

  it('draws nothing in the states that show the world', () => {
    for (const state of [TeleportAnimState.WorldFadeOut, TeleportAnimState.WorldFadeIn]) {
      const r = mounted(state);
      r.run(200);
      expect(r.cores.draws, `state ${state}`).toHaveLength(0);
      expect(r.w.outbox.filter((m) => m.t === 'drawn'), `state ${state}`).toHaveLength(0);
    }
  });
});

describe('the first-frame report', () => {
  it('comes from the frame AFTER the one that drew it, once, with the mount', () => {
    const r = mounted(TeleportAnimState.Tunnel, 7);
    r.w.animationFrame();
    expect(r.w.outbox.map((m) => m.t)).toEqual(['frame']); // drawn, not yet presented: no report
    r.w.animationFrame();
    expect(r.w.outbox.filter((m) => m.t === 'drawn')).toEqual([{ t: 'drawn', mount: 7 }]);
    r.run(200);
    expect(r.w.outbox.filter((m) => m.t === 'drawn')).toHaveLength(1);
  });

  it('is not sent while nothing is drawn (a lost context, a failed restore: the core answers null)', () => {
    const r = mounted();
    r.cores.nothingDrawn = true;
    r.run(200);
    expect(r.w.outbox).toEqual([]);
    r.cores.nothingDrawn = false;
    r.run(20);
    expect(r.w.outbox.map((m) => m.t)).toEqual(['frame']); // the first real frame, still unreported
  });
});

describe('messages during a tunnel', () => {
  it('takes a newer snapshot of its own mount only', () => {
    const r = mounted();
    const out = teleport(new FakeClock(), TeleportAnimState.WorldFadeIn).snapshot;
    r.w.core.handle({ t: 'view', mount: 2, snapshot: out });
    r.run(40);
    expect(r.cores.draws).toHaveLength(2);
    r.w.core.handle({ t: 'view', mount: 1, snapshot: out });
    r.run(40);
    expect(r.cores.draws).toHaveLength(2);
  });

  it('files while a tunnel is up: the new core takes the tunnel\'s clock', () => {
    const r = mounted();
    r.run(40);
    r.w.core.handle({ t: 'files', files: FILES, settings: { anisotropy: 4 } });
    expect([r.cores.made, r.cores.disposed]).toEqual([2, 1]);
    expect(r.cores.starts).toEqual([r.startMs, r.startMs]);
    r.run(40);
    expect(r.cores.draws).toHaveLength(4);
    r.w.core.handle({ t: 'end', mount: 1 });
    r.w.core.handle({ t: 'files', files: FILES, settings: { anisotropy: 4 } });
    expect(r.cores.starts).toHaveLength(2); // no tunnel: nothing to start
  });

  it('end: one frame clears the canvas, the next reports it and shrinks it to 1x1', () => {
    const r = mounted();
    r.run(40);
    r.w.core.handle({ t: 'end', mount: 1 });
    r.w.outbox.splice(0);
    expect(r.cores.cleared).toBe(0);
    r.w.animationFrame();
    expect([r.cores.cleared, r.w.outbox.length, r.w.canvas.width], 'drawn, not yet presented').toEqual([1, 0, 800]);
    r.w.animationFrame();
    expect(r.w.outbox).toEqual([{ t: 'cleared', mount: 1 }]);
    expect([r.w.canvas.width, r.w.canvas.height]).toEqual([1, 1]);
    expect(r.w.animating).toBe(false);
  });

  it('a tunnel started while the clear is pending: cleared first, then drawn', () => {
    const r = mounted();
    r.run(40);
    r.w.core.handle({ t: 'end', mount: 1 });
    r.w.core.handle({ t: 'start', mount: 2, startMs: r.startMs, width: 640, height: 480, settings: { anisotropy: 4 }, snapshot: r.snapshot });
    r.w.outbox.splice(0);
    r.run(100);
    expect(r.cores.cleared).toBe(1);
    expect(r.w.outbox.map((m) => m.t).filter((t) => t !== 'frame')).toEqual(['cleared', 'drawn']);
    expect([r.w.canvas.width, r.w.canvas.height]).toEqual([640, 480]);
  });

  it('a resize while the clear is pending draws nothing: no frame is counted that the clear would wipe', () => {
    const r = mounted();
    r.run(40);
    r.w.core.handle({ t: 'end', mount: 1 });
    r.w.core.handle({ t: 'start', mount: 2, startMs: r.startMs, width: 640, height: 480, settings: { anisotropy: 4 }, snapshot: r.snapshot });
    r.w.outbox.splice(0);
    const before = r.cores.draws.length;
    r.w.core.handle({ t: 'resize', mount: 2, width: 800, height: 500 });
    expect(r.cores.draws).toHaveLength(before);
    r.w.animationFrame(); // the clear
    r.w.animationFrame(); // reported, and the first frame of the new tunnel
    expect(r.w.outbox.map((m) => m.t).filter((t) => t !== 'frame'), 'not presented yet: no `drawn`').toEqual(['cleared']);
    r.w.animationFrame();
    expect(r.w.outbox.map((m) => m.t).filter((t) => t !== 'frame')).toEqual(['cleared', 'drawn']);
  });

  it('resizes the canvas and the core and draws in the same task, so no cleared canvas is presented', () => {
    const r = mounted();
    r.run(40);
    r.w.core.handle({ t: 'resize', mount: 1, width: 1024, height: 512 });
    expect([r.w.canvas.width, r.w.canvas.height]).toEqual([1024, 512]);
    expect(r.cores.draws).toHaveLength(3);
    expect(r.cores.draws.at(-1)).toMatchObject({ width: 1024, height: 512 });
  });

  it('end stops the frames and shrinks the canvas to 1x1; an end for another mount does neither', () => {
    const r = mounted();
    r.w.core.handle({ t: 'end', mount: 9 });
    expect(r.w.animating).toBe(true);
    r.w.core.handle({ t: 'end', mount: 1 });
    r.run(40);
    expect(r.w.animating).toBe(false);
    expect([r.w.canvas.width, r.w.canvas.height]).toEqual([1, 1]);
  });

  it('builds the core once, and again only for other texture settings', () => {
    const r = mounted();
    const start = (mount: number, anisotropy: number): void => { r.w.core.handle({ t: 'start', mount, startMs: 0, width: 800, height: 600, settings: { anisotropy }, snapshot: r.snapshot }); };
    start(2, 4);
    expect([r.cores.made, r.cores.disposed]).toEqual([1, 0]);
    start(3, 16);
    expect([r.cores.made, r.cores.disposed]).toEqual([2, 1]);
    expect(r.cores.settings[1]).toMatchObject({ anisotropy: 16, width: 800, height: 600 });
  });

  it('asks for a context whose tunnel frames are opaque, with a depth buffer and the game canvas\'s antialias', () => {
    const r = mounted();
    expect(r.w.canvas.attributes).toMatchObject({ alpha: true, premultipliedAlpha: true, depth: true, antialias: true });
    expect(r.cores.settings[0]).toMatchObject({ opaqueAlpha: true }); // `createTunnelCore` throws on alpha or no depth
  });
});

describe('what ends the worker', () => {
  const failures: Array<[string, (r: ReturnType<typeof mounted>) => void, string]> = [
    ['a throw while drawing', (r) => { r.cores.throwOnDraw = true; r.w.animationFrame(); }, 'draw broke'],
    ['a core that cannot be built', (r) => { r.cores.throwOnCreate = true; r.w.core.handle({ t: 'files', files: FILES, settings: {} }); }, 'create broke'],
    ['no animation frames', (r) => { r.w.noFrames = true; r.w.animationFrame(); }, 'no requestAnimationFrame in a worker'],
  ];
  for (const [name, act, message] of failures) {
    it(`${name}: reports an error once and draws no more`, () => {
      const r = mounted();
      act(r);
      expect(r.w.outbox.filter((m) => m.t === 'error')).toEqual([{ t: 'error', message }]);
      expect(r.w.animating).toBe(false);
      r.cores.throwOnDraw = r.cores.throwOnCreate = r.w.noFrames = false;
      const draws = r.cores.draws.length;
      r.w.core.handle({ t: 'start', mount: 2, startMs: 0, width: 800, height: 600, settings: {}, snapshot: r.snapshot });
      r.run(100);
      expect(r.cores.draws.length).toBe(draws);
    });
  }

  it('no WebGL2 context', () => {
    const clock = new FakeClock();
    const w = new FakeWorker(clock, new FakeCores());
    w.canvas.context = null;
    w.core.handle({ t: 'init', canvas: w.canvas, antialias: false, pageTimeOrigin: 0 });
    w.core.handle({ t: 'files', files: FILES, settings: {} });
    expect(w.outbox).toEqual([{ t: 'error', message: 'portal tunnel worker: no WebGL2 context' }]);
  });

  it('a lost context: reported as lost, and nothing more is drawn', () => {
    const r = mounted();
    r.w.canvas.loseContext();
    expect(r.w.outbox).toEqual([{ t: 'lost' }]);
    expect(r.w.animating).toBe(false);
  });
});
