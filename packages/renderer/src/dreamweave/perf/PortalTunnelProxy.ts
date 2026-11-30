/**
 * DreamWeave perf (worker-drawn portal tunnel): one tunnel mount drawn by the
 * worker, behind the same surface GameUI uses for PortalSpaceRenderer.
 *
 * The animation clock stays here: a PortalAnimClock over the same Animation
 * gives `animFrame` (the CONTINUE release rule) and fires the drone's sound
 * hooks on exactly the main ticks PortalSpaceRenderer.render fired them. Each
 * render() posts a `view`; the worker draws from it.
 *
 * If the worker's context is lost (or it reports a failure) mid-tunnel, the
 * proxy swaps in today's main-thread PortalSpaceRenderer for the rest of this
 * tunnel, started at the same animation start, in the same place in the page.
 */
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { AnimationHook } from '@ac/dat-parser/file-types/AnimationHook.js';
import type { SetupModelRenderer } from '../../models/SetupModelRenderer.js';
import { PortalAnimClock } from '../../effects/PortalSpaceRenderer.js';
import type { TunnelViewSnapshot } from '../../effects/PortalSpaceModel.js';
import type { PortalTunnelHost, TunnelHostListener } from './PortalTunnelHost.js';

/** The surface GameUI drives a portal-space tunnel through (PortalSpaceRenderer satisfies it). */
export interface PortalSpaceTunnel {
  clock: () => number;
  onHook: ((hook: AnimationHook) => void) | null;
  readonly animFrame: number;
  readonly domElement: HTMLCanvasElement;
  startAnimation(nowMs?: number): void;
  setView(rollDeg: number, viewDistanceRatio: number | null): void;
  render(): void;
  resize(width: number, height: number): void;
  rebuildIfIncomplete(): boolean;
  dispose(): void;
}

/** What GameUI knows that the worker needs: the animation state and whether the clock is pinned. */
export interface PortalTunnelGameHooks {
  /** TeleportAnimation.snapshot() now (after this tick's update). */
  snapshot(): TunnelViewSnapshot;
  /** The clock is pinned (GameUI.pinPortalSpace). */
  pinned(): boolean;
}

/** The arguments GameUI builds today's renderer with (the fallback is built from them). */
export interface PortalTunnelMountArgs {
  width: number;
  height: number;
  setupModelRenderer: SetupModelRenderer | null | undefined;
  portalDb: DatDatabase | null | undefined;
  gameFovDeg: number | undefined;
}

export interface PortalTunnelProxyDeps {
  /** RetailLighting.currentObjectAmbientScale. */
  ambientScale(): number;
  dpr(): number;
  /** Today's main-thread renderer (new PortalSpaceRenderer(...)). */
  createFallback(args: PortalTunnelMountArgs): PortalSpaceTunnel;
}

export class PortalTunnelProxy implements PortalSpaceTunnel, TunnelHostListener {
  private readonly animClock: PortalAnimClock;
  private readonly ambientAtMount: number;
  private width: number;
  private height: number;
  private rollDeg = 0;
  private viewDistanceRatio: number | null = null;
  private animStartMs: number | null = null;
  private fallbackValue: PortalSpaceTunnel | null = null;
  private disposed = false;
  readonly domElement: HTMLCanvasElement;

  constructor(
    private readonly host: PortalTunnelHost,
    private readonly args: PortalTunnelMountArgs,
    private readonly game: PortalTunnelGameHooks,
    private readonly deps: PortalTunnelProxyDeps,
  ) {
    this.animClock = new PortalAnimClock(host.anim);
    this.width = args.width;
    this.height = args.height;
    // PortalSpaceRenderer reads the ambient scale once, at construction.
    this.ambientAtMount = deps.ambientScale();
    this.domElement = host.canvas;
    host.attach(this);
  }

  get clock(): () => number { return this.animClock.clock; }
  set clock(fn: () => number) {
    this.animClock.clock = fn;
    if (this.fallbackValue) this.fallbackValue.clock = fn;
  }

  get onHook(): ((hook: AnimationHook) => void) | null { return this.animClock.onHook; }
  set onHook(fn: ((hook: AnimationHook) => void) | null) { this.animClock.onHook = fn; }

  get animFrame(): number { return this.animClock.frame; }

  /** The main-thread renderer this tunnel switched to, if it did. */
  get fallback(): PortalSpaceTunnel | null { return this.fallbackValue; }

  startAnimation(nowMs: number = this.clock()): void {
    this.animClock.start(nowMs);
    this.animStartMs = nowMs;
    if (this.fallbackValue) { this.fallbackValue.startAnimation(nowMs); return; }
    const pinned = this.game.pinned();
    this.host.post({
      type: 'begin', animStartMs: nowMs, gameFovDeg: this.args.gameFovDeg, ambientScaleAtMount: this.ambientAtMount,
      cssW: this.width, cssH: this.height, dpr: this.deps.dpr(),
      clock: pinned ? { kind: 'pinned', ms: this.clock() } : { kind: 'live' },
    });
  }

  /** clear_sequence_anims (PortalSpaceRenderer.stopAnimation): frame 0, no hooks, until the next start. */
  stopAnimation(): void {
    this.animClock.stop();
  }

  setView(rollDeg: number, viewDistanceRatio: number | null): void {
    this.rollDeg = rollDeg;
    this.viewDistanceRatio = viewDistanceRatio;
    this.fallbackValue?.setView(rollDeg, viewDistanceRatio);
  }

  render(): void {
    if (this.disposed) return;
    // PortalSpaceRenderer.render runs the hooks inside its draw; so does this tick.
    this.animClock.runHooks();
    if (this.fallbackValue) { this.fallbackValue.render(); return; }
    this.host.post({
      type: 'view', nowMs: this.clock(), snapshot: this.game.snapshot(),
      frame: { rollDeg: this.rollDeg, viewDistanceRatio: this.viewDistanceRatio },
      ambientScale: this.deps.ambientScale(),
    });
  }

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    if (this.fallbackValue) { this.fallbackValue.resize(width, height); return; }
    this.host.post({ type: 'resize', cssW: width, cssH: height, dpr: this.deps.dpr() });
  }

  rebuildIfIncomplete(): boolean {
    return this.fallbackValue?.rebuildIfIncomplete() ?? false;
  }

  /** TunnelHostListener: the worker cannot draw this tunnel any more. */
  onWorkerUnusable(): void {
    if (this.disposed || this.fallbackValue) return;
    this.swapToFallback();
  }

  private swapToFallback(): void {
    const fb = this.deps.createFallback({ ...this.args, width: this.width, height: this.height });
    this.fallbackValue = fb;
    fb.clock = this.animClock.clock;
    // The hooks stay on this proxy's clock: the fallback must not fire the drone a second time.
    fb.onHook = null;
    if (this.animStartMs !== null) fb.startAnimation(this.animStartMs);
    fb.setView(this.rollDeg, this.viewDistanceRatio);
    const placeholder = this.domElement;
    const parent = placeholder.parentNode;
    if (parent) {
      fb.domElement.style.cssText = placeholder.style.cssText;
      parent.replaceChild(fb.domElement, placeholder);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.animClock.stop();
    this.host.detach(this);
    if (this.fallbackValue) {
      this.fallbackValue.dispose();
    }
    // The worker's loop stops whether or not it drew this tunnel to the end.
    this.host.post({ type: 'end' });
  }
}
