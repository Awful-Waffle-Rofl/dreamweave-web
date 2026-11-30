/**
 * PERF.p1-warm-misses - the arrival tunnel waits for the cover warm on the
 * KHR_parallel_shader_compile path too (RendererWarmup.tunnelHold), capped by
 * the existing TELEPORT_ANIM_WARM_HOLD_MAX_TIME and never for a logoff.
 *
 * Real GPU, 4x CPU throttle (2026-11-30): in one login the scene's
 * compileAsync was still pending when the tunnel left CONTINUE, so the warm
 * was abandoned with sweepRenders 0 and the world's first draws compiled the
 * programs it had not reached. "Done" therefore means: the arrival's warm
 * compiled the scene AND ran its sweep, and no catch-up / variant compile is
 * still linking - not merely "phase is no longer compiling".
 *
 * These tests drive the REAL RendererWarmup through a fake renderer whose
 * compileAsync resolves when the test (or a fake clock) says, and the REAL
 * TeleportAnimation / GameUI.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as THREE from 'three';
import {
  RendererWarmup, type WarmupRenderer, WARM_HEADINGS, QUIET_MS, MAX_WAIT_MS, PARALLEL_COMPILE_EXT,
} from '../packages/renderer/src/scene/RendererWarmup.js';
import {
  TeleportAnimation, TeleportAnimState, TELEPORT_ANIM_WARM_HOLD_MAX_TIME, TELEPORT_ANIM_MAX_CONTINUE_TIME,
  TELEPORT_ANIM_MIN_CONTINUE_TIME, TELEPORT_ANIM_FPS, TELEPORT_ANIM_FRAMES,
} from '../packages/renderer/src/effects/PortalSpaceModel.js';

/** A WebGLRenderer stand-in: compileAsync settles when resolveCompiles (or the clock) says. */
class FakeRenderer implements WarmupRenderer {
  pending: Array<{ at: number; resolve: () => void }> = [];
  compileDelayMs = Infinity;
  now = 0;
  lost = false;
  renders = 0;
  exts: Set<string>;
  readonly extensions = { has: (n: string) => this.exts.has(n) };
  readonly info = { programs: [] as Array<{ getUniforms(): unknown }> };
  private target: THREE.WebGLRenderTarget | null = null;
  private scissorTest = false;
  private readonly scissor = new THREE.Vector4();
  constructor(parallel = true) { this.exts = new Set(parallel ? [PARALLEL_COMPILE_EXT] : []); }
  compile(): unknown { return new Set(); }
  compileAsync(scene: THREE.Object3D): Promise<unknown> {
    return new Promise(res => this.pending.push({ at: this.now + this.compileDelayMs, resolve: () => res(scene) }));
  }
  initTexture(): void {}
  render(): void { this.renders++; }
  getRenderTarget() { return this.target; }
  setRenderTarget(t: THREE.WebGLRenderTarget | null) { this.target = t; }
  getScissor(v: THREE.Vector4) { return v.copy(this.scissor); }
  setScissor(x: number, y: number, w: number, h: number) { this.scissor.set(x, y, w, h); }
  getScissorTest() { return this.scissorTest; }
  setScissorTest(b: boolean) { this.scissorTest = b; }
  getContext() { return { isContextLost: () => this.lost }; }
  /** Settle every compile due by `now` (all of them by default). */
  resolveCompiles(now = Infinity) {
    const due = this.pending.filter(p => p.at <= now);
    this.pending = this.pending.filter(p => p.at > now);
    for (const p of due) p.resolve();
  }
}

const settle = () => new Promise(res => setImmediate(res));

function harness(opts: { parallel?: boolean } = {}) {
  const r = new FakeRenderer(opts.parallel ?? true);
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial()));
  const camera = new THREE.PerspectiveCamera();
  const env = { covered: false, version: 1 };
  const warm = new RendererWarmup(r, scene, camera, { isCovered: () => env.covered, contentVersion: () => env.version });
  return { r, scene, warm, env };
}

/** Covered ticks from `t` until the warm has started its compile; returns the time reached. */
function untilCompiling(h: ReturnType<typeof harness>, t: number): number {
  h.env.covered = true;
  for (let i = 0; i < 200 && h.warm.phaseName !== 'compiling'; i++) h.warm.tick((t += 16));
  expect(h.warm.phaseName).toBe('compiling');
  return t;
}

describe('PERF.p1-warm-misses RendererWarmup.tunnelHold - the truth table (KHR path)', () => {
  it('nothing asked for a warm: no hold, covered or not', () => {
    const h = harness();
    expect(h.warm.tunnelHold).toBe(false);
    h.env.covered = true;
    for (let t = 0; t < 2000; t += 16) { h.warm.tick(t); expect(h.warm.tunnelHold).toBe(false); }
  });

  it('an arrival holds from requestWarm, through the wait for quiet, the compile and every sweep pass, and not one frame after', async () => {
    const h = harness();
    h.warm.requestWarm();
    expect(h.warm.tunnelHold).toBe(false); // not covered yet
    h.env.covered = true;
    expect(h.warm.tunnelHold).toBe(true); // waiting for QUIET_MS / MAX_WAIT_MS
    let t = untilCompiling(h, 0);
    expect(h.warm.tunnelHold).toBe(true);
    h.warm.tick((t += 16));
    expect(h.warm.tunnelHold).toBe(true); // compile pending: phase compiling
    h.r.resolveCompiles();
    await settle();
    expect(h.warm.phaseName).toBe('sweeping');
    // Compile done but no pass drawn: still held (not merely "phase != compiling").
    expect(h.warm.tunnelHold).toBe(true);
    for (let i = 0; i < WARM_HEADINGS; i++) {
      h.warm.tick((t += 16));
      expect(h.warm.tunnelHold).toBe(true);
    }
    h.warm.tick((t += 16)); // the look-down pass: the sweep is complete
    expect(h.r.renders).toBe(WARM_HEADINGS + 1);
    expect(h.warm.tunnelHold).toBe(false);
    // Content streaming in on the very next frame (a catch-up compile, still linking) does not re-arm it...
    const catchUps = h.warm.stats.catchUpCompiles;
    { const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial({ color: 0x654321 })); h.scene.add(m); h.warm.noteAdded(m); } // a streamed landblock object
    h.env.version++;
    h.warm.tick((t += 16));
    expect(h.warm.stats.catchUpCompiles).toBe(catchUps + 1);
    expect(h.r.pending.length).toBeGreaterThan(0);
    expect(h.warm.tunnelHold).toBe(false);
    // ...nor does the re-warm that streaming starts under the same cover.
    h.env.version++;
    for (let i = 0; i < 40; i++) { h.warm.tick((t += 16)); expect(h.warm.tunnelHold).toBe(false); }
    expect(h.warm.stats.coverWarms).toBe(2);
  });

  it('a catch-up compile still linking after the sweep holds until it settles', async () => {
    const h = harness();
    h.warm.requestWarm();
    let t = untilCompiling(h, 0);
    // Content arrives while the scene compile is pending: the catch-up compileAsyncs it.
    { const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial({ color: 0x123456 })); h.scene.add(m); h.warm.noteAdded(m); } // a streamed landblock object
    h.env.version++;
    h.warm.tick((t += 16));
    expect(h.warm.stats.catchUpCompiles).toBe(1);
    expect(h.r.pending.length).toBe(2);
    h.r.pending.shift()!.resolve(); // the scene compile only
    await settle();
    for (let i = 0; i < WARM_HEADINGS + 1; i++) h.warm.tick((t += 16));
    expect(h.warm.stats.sweepRenders).toBe(WARM_HEADINGS + 1);
    expect(h.warm.tunnelHold).toBe(true);
    h.r.resolveCompiles();
    await settle();
    expect(h.warm.tunnelHold).toBe(false);
    // Done stays done: the next frame's catch-up of newer content does not re-arm it.
    { const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial({ color: 0x0abcde })); h.scene.add(m); h.warm.noteAdded(m); } // a streamed landblock object
    h.env.version++;
    h.warm.tick((t += 16));
    expect(h.r.pending.length).toBe(1);
    expect(h.warm.tunnelHold).toBe(false);
  });

  it('the cover dropping clears it; the next cover holds only after another requestWarm', () => {
    const h = harness();
    h.warm.requestWarm();
    let t = untilCompiling(h, 0);
    h.env.covered = false;
    h.warm.tick((t += 16));
    expect(h.warm.tunnelHold).toBe(false);
    h.env.covered = true;
    h.warm.tick((t += 16));
    expect(h.warm.tunnelHold).toBe(false);
    h.warm.requestWarm();
    expect(h.warm.tunnelHold).toBe(true);
  });

  it('a lost context never holds (its compiles may never settle)', () => {
    const h = harness();
    h.warm.requestWarm();
    untilCompiling(h, 0);
    expect(h.warm.tunnelHold).toBe(true);
    h.r.lost = true;
    expect(h.warm.tunnelHold).toBe(false);
  });

  it('streaming that never goes quiet: the warm starts by MAX_WAIT_MS and the hold ends after its sweep, while versions keep moving', async () => {
    const h = harness();
    h.warm.requestWarm();
    h.env.covered = true;
    let t = 0;
    const tick = () => { h.env.version++; h.warm.tick((t += 16)); };
    for (let i = 0; i < 200 && h.warm.phaseName !== 'compiling'; i++) tick();
    expect(t).toBeLessThanOrEqual(MAX_WAIT_MS + 32);
    h.r.resolveCompiles();
    await settle();
    for (let i = 0; i < WARM_HEADINGS + 1; i++) tick();
    expect(h.warm.tunnelHold).toBe(false);
    for (let i = 0; i < 100; i++) { tick(); expect(h.warm.tunnelHold).toBe(false); }
  });

  it('without KHR_parallel_shader_compile it is exactly the sliced warm\'s `slicing`', async () => {
    const h = harness({ parallel: false });
    h.warm.requestWarm();
    h.env.covered = true;
    let t = 0;
    for (let i = 0; i < 50; i++) {
      h.warm.tick((t += 16));
      expect(h.warm.tunnelHold).toBe(h.warm.slicing);
      await settle();
    }
  });

  it('no renderer warm at all (no WebGL renderer: main.ts leaves rendererWarmup null): portalTunnelHold is false', () => {
    const rendererWarmup = null as RendererWarmup | null;
    expect(rendererWarmup?.tunnelHold ?? false).toBe(false);
  });
});

describe('PERF.p1-warm-misses - the hold is capped by the existing TELEPORT_ANIM_WARM_HOLD_MAX_TIME', () => {
  it('golden: the cap is 30 s, the same constant the sliced hold obeys; retail\'s exits are 2 s / 5 s', () => {
    expect(TELEPORT_ANIM_WARM_HOLD_MAX_TIME).toBe(30);
    expect(TELEPORT_ANIM_MIN_CONTINUE_TIME).toBe(2);
    expect(TELEPORT_ANIM_MAX_CONTINUE_TIME).toBe(5);
  });

  it('a warm whose compile never settles holds CONTINUE until exactly the cap, then the tunnel leaves', () => {
    const h = harness();
    const anim = new TeleportAnimation(() => 0.5);
    anim.begin(TeleportAnimState.Tunnel, 0);
    h.warm.requestWarm();
    h.env.covered = true;
    anim.end(1);
    let leftAt = -1;
    for (let ms = 1000; ms <= 40_000 && leftAt < 0; ms += 50) {
      h.warm.tick(ms);
      const now = ms / 1000;
      anim.update(now, Math.floor(now * TELEPORT_ANIM_FPS) % TELEPORT_ANIM_FRAMES, h.warm.tunnelHold);
      if (anim.state !== TeleportAnimState.TunnelContinue) leftAt = now;
    }
    expect(h.warm.tunnelHold).toBe(true); // still waiting: only the cap released it
    expect(leftAt - 1).toBeCloseTo(TELEPORT_ANIM_WARM_HOLD_MAX_TIME, 5);
  });
});

describe('PERF.p1-warm-misses - GameUI never holds a logoff tunnel, even while the warm would', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let H: any;
  const h = harness();
  beforeAll(async () => {
    const { mountGameUI } = await import('./_harness/gameui.js');
    H = await mountGameUI();
    H.ui.setUIHost({ gameFov: 90, setViewDistanceRatio: () => {}, portalTunnelHold: () => h.warm.tunnelHold });
    H.ui.playUISound = () => {};
  });
  afterAll(() => H?.teardown());

  it('arrival: the warm\'s hold reaches update(); logoff: it does not', () => {
    h.warm.requestWarm();
    untilCompiling(h, 0);
    expect(h.warm.tunnelHold).toBe(true);
    const ui = H.ui;
    const anim = ui['teleportAnim'] as TeleportAnimation;
    const seen: boolean[] = [];
    const update = anim.update.bind(anim);
    anim.update = (now: number, frame: number, hold?: boolean) => { seen.push(!!hold); return update(now, frame, hold); };
    ui.showPortalSpace();
    ui.teleportTick(performance.now() / 1000);
    expect(seen).toEqual([true]);
    ui.hidePortalSpace();

    const anim2 = ui['teleportAnim'] as TeleportAnimation;
    const seen2: boolean[] = [];
    const update2 = anim2.update.bind(anim2);
    anim2.update = (now: number, frame: number, hold?: boolean) => { seen2.push(!!hold); return update2(now, frame, hold); };
    ui.noteLogOffRequested(false);
    expect(ui.pollLogOffRequest(performance.now() / 1000 + 10)).toBe(true);
    ui.teleportTick(performance.now() / 1000 + 10.1);
    expect(h.warm.tunnelHold).toBe(true);
    expect(seen2.length).toBeGreaterThan(0);
    expect(seen2.every(x => x === false)).toBe(true);
    ui.hidePortalSpace();
  });
});

/**
 * Run 1 of the 4x baseline on the model, with its measured timings
 * (login-hitch-...17-34-42-249Z-p1-base-4x.json): state 4 began at 13665 ms
 * and lasted 3.65 s, the one cover warm started 2.8 s into it (the frame at
 * 16472, warm=compiling), and its scene compile was still pending 1.58 s
 * later in state 5; run 2's compile took ~1.4 s. The long rAF frames
 * explain the late start: state 4's first frame took 1950 ms (ending 15615),
 * the next 867 ms (the warm's compile frame). Here the startGame frame
 * (EndTeleportAnimation + requestWarm) costs 1950 ms, and landblocks stream
 * every later frame (never QUIET_MS quiet), so the warm starts MAX_WAIT_MS
 * after its first covered tick. The real TeleportAnimation
 * decides when the cover lifts. Without the hold CONTINUE leaves at retail's
 * window and the warm is abandoned before its sweep; with it the cover stays
 * until the sweep has run.
 */
describe('PERF.p1-warm-misses - a login on a slow CPU: the cover stays until the warm has swept', () => {
  const FRAME_MS = 250;
  const COMPILE_MS = 1400;
  const END_AT_MS = 5 * FRAME_MS;
  /** Run 1's first state-4 frame (startGame's own work) was 1950 ms; 2000 keeps the frames on the tunnel's 40 fps grid. */
  const STARTGAME_FRAME_MS = 2000;

  async function simulate(hold: boolean) {
    const h = harness();
    h.r.compileDelayMs = COMPILE_MS;
    const anim = new TeleportAnimation(() => 0.5);
    const S = TeleportAnimState;
    const covered = () => anim.state === S.TunnelFadeIn || anim.state === S.Tunnel || anim.state === S.TunnelContinue || anim.state === S.TunnelFadeOut;
    const warm = new RendererWarmup(h.r, h.scene, new THREE.PerspectiveCamera(), {
      isCovered: covered, contentVersion: () => h.env.version,
    });
    let sweepsWhenLeft = -1, leftAt = -1, t = 0;
    for (let i = 0; i < 400 && (t < END_AT_MS || anim.state !== S.Off); i++) {
      t += FRAME_MS;
      h.r.now = t;
      h.r.resolveCompiles(t);
      await settle();
      if (t === END_AT_MS) {
        // startGame's own tunnel (show + end back to back: CONTINUE) and the arrival's requestWarm,
        // in one long frame. Run 1 had one cover warm in all: no earlier gate warm.
        anim.begin(S.Tunnel, t / 1000);
        anim.end(t / 1000);
        warm.requestWarm();
        t += STARTGAME_FRAME_MS;
        h.r.now = t;
      }
      h.env.version++; // streaming
      warm.tick(t);
      const now = t / 1000;
      anim.update(now, Math.floor(now * TELEPORT_ANIM_FPS) % TELEPORT_ANIM_FRAMES, hold && warm.tunnelHold);
      if (leftAt < 0 && t > END_AT_MS && anim.state !== S.TunnelContinue) { leftAt = t; sweepsWhenLeft = warm.stats.sweepRenders; }
    }
    return { warm, leftAt, sweepsWhenLeft, endAt: END_AT_MS };
  }

  it('without the hold the tunnel leaves CONTINUE with the warm unswept (run 1: sweepRenders 0)', async () => {
    const { sweepsWhenLeft, warm } = await simulate(false);
    expect(sweepsWhenLeft).toBe(0);
    expect(warm.stats.sweepRenders).toBeLessThan(WARM_HEADINGS + 1); // abandoned when the cover dropped, sweep unfinished
  });

  it('with the hold it leaves only after the whole sweep, within retail\'s 5 s window plus the warm\'s own time, far under the cap', async () => {
    const { sweepsWhenLeft, leftAt, endAt } = await simulate(true);
    expect(sweepsWhenLeft).toBe(WARM_HEADINGS + 1);
    const continueS = (leftAt - endAt) / 1000;
    expect(continueS).toBeGreaterThan(TELEPORT_ANIM_MIN_CONTINUE_TIME);
    // The late request + MAX_WAIT_MS to start + the compile + one sweep pass a frame + a frame to release.
    expect(leftAt - endAt).toBeLessThanOrEqual(STARTGAME_FRAME_MS + MAX_WAIT_MS + COMPILE_MS + (WARM_HEADINGS + 4) * FRAME_MS);
    expect(continueS).toBeLessThan(TELEPORT_ANIM_WARM_HOLD_MAX_TIME);
    expect(QUIET_MS).toBeGreaterThanOrEqual(FRAME_MS); // every frame streams: the warm only starts by MAX_WAIT_MS
  });
});
