/**
 * DreamWeave front door: the character preview kit. A live 3D paper doll on a
 * caller-supplied canvas, running in a DOM page before the game engine
 * exists, fed piece by piece from the hosted character-creation set.
 *
 * The kit owns everything it draws with: its own WebGLRenderer on the canvas,
 * its own renderer stack over a resident DAT (figure.ts), the fetcher
 * (fetcher.ts), the gmCG3DView camera / light / idle animation from the
 * exported Chargen* modules, and the input (drag to rotate, wheel to zoom).
 * `dispose()` frees only what it created. API: ./README.md.
 */
import * as THREE from 'three';
import type { AppearanceInfo } from '@ac/shared';
import { installMirrorAwareCulling, type MirrorCullingRenderer } from '../../../scene/WorldMirror.js';
import { disposeObjectTree } from '../../../models/MaterialOwnership.js';
import {
  APPEARANCE_INITIAL_HEADING, CHARGEN_VIEW_LIGHT_DIRECTION, CHARGEN_VIEW_LIGHT_INTENSITY,
  appearanceZoomedInCamera, appearanceZoomedOutCamera,
} from '../../../ui/ChargenAppearanceView.js';
import { CREATURE_MODE_FOV_DEGREES, CREATURE_MODE_NEAR, placeCreatureModeCamera, type AcVec3 } from '../../../ui/CreatureViewCamera.js';
import { buildCreatureModeScene } from '../../../ui/CreatureViewRender.js';
import { ChargenViewAnimator } from '../../../ui/ChargenViewAnimation.js';
import { ChargenSetFetcher, type FetchFn } from './fetcher.js';
import { PreviewFigures, type CharacterLook, type LookOwner } from './figure.js';
import { PreviewController, type AppearanceDelta, type ControllerEnv, type PreviewStatus, type ShownFigure, type StatusListener } from './controller.js';

export interface PreviewOptions {
  /** Where `chargen/v1/` is served (runtime config). Default: same origin, `/`. */
  baseUrl?: string;
  /** Share one fetcher (and its caches) between several previews. */
  fetcher?: ChargenSetFetcher;
  /** Injected for tests / probes. */
  fetch?: FetchFn;
  /** Attach drag-to-rotate and wheel-to-zoom on the canvas. Default true. */
  input?: boolean;
  /** Start zoomed in on the face (true) or on the full body (false, default). */
  zoomedIn?: boolean;
  /** Controller timers and the intent policy (tests). */
  env?: ControllerEnv;
}

interface PreviewBase {
  /** Turn the figure by `deltaRad` (positive = clockwise seen from above). */
  rotate(deltaRad: number): void;
  /** Zoom by `step` notches: positive towards the face, negative towards the full body. */
  zoom(step: number): void;
  /** Status changes ('loading' after 150 ms in flight, 'ready', 'partial', 'unavailable'). Returns the unsubscribe. */
  onStatus(cb: StatusListener): () => void;
  /** Free what the kit created (renderer, materials, textures, listeners). Idempotent. */
  dispose(): void;
  /** Probe / dev access. */
  readonly debug: { fetcher: ChargenSetFetcher; controller: PreviewController; renderer: THREE.WebGLRenderer; frames(): number };
}

export interface CharacterPreview extends PreviewBase {
  /** Show the creator's choices (dreamweave/onboarding creatorCharacterInfo(...).appearance). */
  setAppearance(heritage: number, gender: number, appearance: AppearanceInfo): Promise<void>;
  /** The pointer / keyboard rests on an option (null = it left): its pieces are fetched after 150 ms. */
  prefetchIntent(delta: AppearanceDelta | null): void;
}

export interface LookPreview extends PreviewBase {
  /**
   * Show a character's summary `look` (contract v1, as received) for its heritage + sex (the summary's
   * character fields). Pieces the set lacks fall back to the base figure ('partial'); null draws the default figure.
   */
  setLook(look: CharacterLook | null, owner: LookOwner): Promise<void>;
}

/** One zoom notch, as a fraction of the full-body -> face travel. */
export const ZOOM_NOTCH = 0.25;
/** Radians of turn per CSS pixel of drag. */
export const DRAG_RADIANS_PER_PX = 0.01;
/** Above this zoom the view holds the rest pose (gmCGAppearancePage: zoomed in = StopAnimation). */
const REST_ZOOM = 0.5;

const lerp3 = (a: AcVec3, b: AcVec3, t: number): AcVec3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

class PreviewView {
  readonly renderer: THREE.WebGLRenderer;
  readonly fetcher: ChargenSetFetcher;
  readonly figures: PreviewFigures;
  readonly controller: PreviewController;
  private readonly ownsFetcher: boolean;
  private readonly holder = new THREE.Group();
  private readonly scene: THREE.Scene;
  private readonly camera = new THREE.PerspectiveCamera(CREATURE_MODE_FOV_DEGREES, 1, CREATURE_MODE_NEAR, 100);
  private readonly animator: ChargenViewAnimator;
  private readonly built = new Set<THREE.Object3D>();
  private heading = APPEARANCE_INITIAL_HEADING;
  private zoomT: number;
  private zoomTarget: number;
  private heritage = 1;
  private mode: 'idle' | 'rest' | null = null;
  private raf = 0;
  private last = 0;
  private lost = false;
  private disposed = false;
  private frameCount = 0;
  private readonly cleanups: Array<() => void> = [];

  constructor(private readonly canvas: HTMLCanvasElement, opts: PreviewOptions) {
    this.ownsFetcher = !opts.fetcher;
    this.fetcher = opts.fetcher ?? new ChargenSetFetcher({ baseUrl: opts.baseUrl, fetch: opts.fetch });
    this.figures = new PreviewFigures(this.fetcher);
    this.controller = new PreviewController(this.figures, (f) => this.showFigure(f), opts.env);
    this.animator = new ChargenViewAnimator(this.figures.db);
    this.zoomT = this.zoomTarget = opts.zoomedIn ? 1 : 0;

    this.renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, premultipliedAlpha: true });
    installMirrorAwareCulling(this.renderer as unknown as MirrorCullingRenderer);
    this.renderer.setClearColor(0x000000, 0);
    // CORE.17.k.b.b.a.e: CreatureMode's ambient 0.3 + ONE distant light of 2.0 along AC (0.3, 1.9, 0.65).
    this.scene = buildCreatureModeScene(this.holder, CHARGEN_VIEW_LIGHT_DIRECTION, CHARGEN_VIEW_LIGHT_INTENSITY);

    this.listen(canvas, 'webglcontextlost', (e) => { e.preventDefault(); this.lost = true; this.stopLoop(); });
    this.listen(canvas, 'webglcontextrestored', () => { this.lost = false; this.resize(); this.startLoop(); });
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => this.resize());
      ro.observe(canvas);
      this.cleanups.push(() => ro.disconnect());
    }
    if (opts.input !== false) this.attachInput();
    this.resize();
    this.startLoop();
  }

  rotate(deltaRad: number): void { if (Number.isFinite(deltaRad)) this.heading = (this.heading + (deltaRad * 180) / Math.PI) % 360; }

  zoom(step: number): void { if (Number.isFinite(step)) this.zoomTarget = clamp01(this.zoomTarget + step * ZOOM_NOTCH); }

  frames(): number { return this.frameCount; }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopLoop();
    this.controller.dispose();
    for (const c of this.cleanups.splice(0)) { try { c(); } catch { /* already gone */ } }
    this.animator.dispose();
    for (const g of this.built) { this.holder.remove(g); disposeObjectTree(g); }
    this.built.clear();
    this.figures.dispose();
    this.renderer.dispose();
    void this.ownsFetcher; // the fetcher holds no GPU or DOM resources: nothing to free either way
  }

  // -- figure -------------------------------------------------------------

  private showFigure(f: ShownFigure): void {
    if (this.disposed) { disposeObjectTree(f.group); return; }
    // The replaced figure's geometry and owned material copies go (shared cached materials stay:
    // MaterialOwnership's rule); a geometry the new figure shares is simply re-uploaded.
    for (const old of [...this.holder.children]) { this.holder.remove(old); this.built.delete(old); disposeObjectTree(old); }
    this.holder.add(f.group);
    this.built.add(f.group);
    if (f.heritage !== this.heritage) this.mode = null;
    this.heritage = f.heritage;
    this.animator.bind(f.group, f.heritage);
    if (this.animator.currentMode === null) this.mode = null;
    this.syncAnimation();
    this.startLoop();
  }

  private syncAnimation(): void {
    const want = this.zoomT >= REST_ZOOM ? 'rest' : 'idle';
    if (want === this.mode && this.animator.currentMode !== null) return;
    if (want === 'idle' ? this.animator.start() : this.animator.stop()) this.mode = want;
  }

  // -- loop ---------------------------------------------------------------

  private startLoop(): void {
    if (this.raf || this.disposed || this.lost || typeof requestAnimationFrame === 'undefined') return;
    this.last = 0;
    const tick = (now: number): void => {
      this.raf = 0;
      if (this.disposed || this.lost) return;
      const dt = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0;
      this.last = now;
      this.zoomT += (this.zoomTarget - this.zoomT) * Math.min(1, dt * 10);
      if (Math.abs(this.zoomTarget - this.zoomT) < 1e-3) this.zoomT = this.zoomTarget;
      if (this.holder.children.length) { this.syncAnimation(); this.animator.update(dt); }
      this.draw();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  private stopLoop(): void {
    if (this.raf && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  private draw(): void {
    const w = this.canvas.width, h = this.canvas.height;
    if (!w || !h) return;
    const pos = lerp3(appearanceZoomedOutCamera(this.heritage), appearanceZoomedInCamera(this.heritage), this.zoomT);
    placeCreatureModeCamera(this.camera, pos, CREATURE_MODE_FOV_DEGREES, w / h);
    this.holder.rotation.set(0, (this.heading * Math.PI) / 180, 0);
    this.renderer.render(this.scene, this.camera);
    this.frameCount++;
  }

  private resize(): void {
    if (this.disposed) return;
    const dpr = typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    const cw = this.canvas.clientWidth || this.canvas.width / dpr;
    const ch = this.canvas.clientHeight || this.canvas.height / dpr;
    const w = Math.max(1, Math.round(cw * dpr)), h = Math.max(1, Math.round(ch * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) this.renderer.setSize(w, h, false);
  }

  // -- input --------------------------------------------------------------

  private attachInput(): void {
    let dragId: number | null = null;
    let lastX = 0;
    this.canvas.style.touchAction = 'none';
    this.listen(this.canvas, 'pointerdown', (e) => {
      const p = e as PointerEvent;
      dragId = p.pointerId; lastX = p.clientX;
      try { this.canvas.setPointerCapture(p.pointerId); } catch { /* synthetic events */ }
    });
    this.listen(this.canvas, 'pointermove', (e) => {
      const p = e as PointerEvent;
      if (p.pointerId !== dragId) return;
      this.rotate((p.clientX - lastX) * DRAG_RADIANS_PER_PX);
      lastX = p.clientX;
    });
    const end = (e: Event): void => { if ((e as PointerEvent).pointerId === dragId) dragId = null; };
    this.listen(this.canvas, 'pointerup', end);
    this.listen(this.canvas, 'pointercancel', end);
    this.listen(this.canvas, 'wheel', (e) => {
      const w = e as WheelEvent;
      if (!w.deltaY) return;
      w.preventDefault();
      this.zoom(w.deltaY < 0 ? 1 : -1);
    }, { passive: false });
  }

  private listen(t: EventTarget, type: string, fn: (e: Event) => void, opts?: AddEventListenerOptions): void {
    t.addEventListener(type, fn, opts);
    this.cleanups.push(() => t.removeEventListener(type, fn, opts));
  }
}

function base(v: PreviewView): PreviewBase {
  return {
    rotate: (d) => v.rotate(d),
    zoom: (s) => v.zoom(s),
    onStatus: (cb) => v.controller.onStatus(cb),
    dispose: () => v.dispose(),
    debug: { fetcher: v.fetcher, controller: v.controller, renderer: v.renderer, frames: () => v.frames() },
  };
}

/** The creator's paper doll on `canvas`. */
export function createCharacterPreview(canvas: HTMLCanvasElement, opts: PreviewOptions = {}): CharacterPreview {
  const v = new PreviewView(canvas, opts);
  return {
    ...base(v),
    setAppearance: (h, g, a) => v.controller.setAppearance(h, g, a),
    prefetchIntent: (d) => v.controller.prefetchIntent(d),
  };
}

/** A character from a server look snapshot (the character-select screen). */
export function createLookPreview(canvas: HTMLCanvasElement, opts: PreviewOptions = {}): LookPreview {
  const v = new PreviewView(canvas, opts);
  return { ...base(v), setLook: (look, owner) => v.controller.setLook(look, owner) };
}

export type { PreviewStatus, AppearanceDelta, CharacterLook, LookOwner };
