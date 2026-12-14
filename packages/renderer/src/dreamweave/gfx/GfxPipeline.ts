/**
 * Enhanced Graphics - the per-frame hook pipeline.
 *
 * acgl2 draws the world straight to the canvas (dreamweave/acgl2/install.ts), so the pipeline owns no GPU target, pass or composite:
 * `renderFrame` runs every registered frame hook's `before`, then the world draw (SceneManager hands over its own closure; acgl2's
 * world draw hook is what that closure reaches), then every `after` in reverse, in a finally. What the hooks feed is data acgl2 reads
 * from the scene (the sky layers' uniforms, the horizon ring's build, the haze fog reach, the sun aim, the sun-shadow cascade fit).
 * Nothing here may call `renderer.render`.
 *
 * Frame hooks: `before` runs first in every frame (the shader scaffold's uniforms, then the phases' per-frame state), `after` runs in
 * the frame's finally, latest-registered first. A `before` that throws is logged once per hook id, the remaining hooks are skipped
 * this frame, and the frame still draws.
 */
import type * as THREE from 'three';
import type { GfxEffects, GfxState } from './contract.js';
import { NULL_ENV, type GfxWorldEnv } from './env.js';

/** What a frame hook gets: the frame about to be drawn (or just drawn, in `after`). */
export interface GfxFrameContext {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;
  readonly effects: Readonly<GfxEffects>;
  readonly env: GfxWorldEnv;
  /** Counts frames from 1 (this pipeline's own counter). */
  readonly frame: number;
  /** Always true in a frame this pipeline runs: acgl2 draws the world alone, so a hook must not ask three.js to render. */
  readonly threeOff?: boolean;
}

/** Per-frame work around the world draw. Hooks run in registration order; `after` in reverse. */
export interface GfxFrameHook {
  readonly id: string;
  /** Before the world is drawn (inside the frame's try). */
  before?(ctx: GfxFrameContext): void;
  /** In the frame's finally, whatever threw: undo anything `before` changed on the scene. */
  after?(ctx: GfxFrameContext): void;
}

export interface GfxPipelineOptions {
  scene: () => THREE.Scene;
  camera: () => THREE.Camera;
  state: () => GfxState;
  /** The world env passed to hooks (default NULL_ENV). */
  env?: () => GfxWorldEnv;
}

export class GfxPipeline {
  private readonly hooks: GfxFrameHook[] = [];
  private frameNo = 0;
  private readonly getScene: () => THREE.Scene;
  private readonly getCamera: () => THREE.Camera;
  private readonly getState: () => GfxState;
  private readonly getEnv: () => GfxWorldEnv;

  constructor(opts: GfxPipelineOptions) {
    this.getScene = opts.scene;
    this.getCamera = opts.camera;
    this.getState = opts.state;
    this.getEnv = opts.env ?? (() => NULL_ENV);
  }

  /** Register a frame hook (run order = registration order). Returns its removal. */
  addFrameHook(hook: GfxFrameHook): () => void {
    if (this.hooks.some((h) => h.id === hook.id)) throw new Error(`GfxPipeline: duplicate frame hook id '${hook.id}'`);
    this.hooks.push(hook);
    return () => { const i = this.hooks.indexOf(hook); if (i >= 0) this.hooks.splice(i, 1); };
  }

  /** Hook ids whose `before` already threw (logged once each). */
  private readonly hookErrorsLogged = new Set<string>();

  private reportHookError(id: string, where: string, err: unknown): void {
    if (this.hookErrorsLogged.has(id)) return;
    this.hookErrorsLogged.add(id);
    console.error(`[gfx] frame hook '${id}' ${where} failed`, err);
  }

  /** The registered frame hooks in run order (tests, debug). */
  get frameHookIds(): string[] { return this.hooks.map((h) => h.id); }

  /**
   * One frame: `draw` is the world's own draw (acgl2's hook, through SceneManager). The hooks' `before` run first, in order; a throwing
   * one is logged and the rest are skipped this frame. `after` of every entered hook runs in the finally, latest first; the first
   * `after` error is rethrown.
   */
  renderFrame(renderer: THREE.WebGLRenderer, draw: () => void): void {
    const frameCtx: GfxFrameContext = {
      renderer, scene: this.getScene(), camera: this.getCamera(), effects: this.getState().effects, env: this.getEnv(), frame: ++this.frameNo, threeOff: true,
    };
    const hooks = this.hooks.slice();
    let entered = 0;
    try {
      for (const h of hooks) {
        entered++;
        try { h.before?.(frameCtx); } catch (err) { this.reportHookError(h.id, 'before', err); break; }
      }
      draw();
    } finally {
      let first: { err: unknown } | null = null;
      for (let i = entered - 1; i >= 0; i--) {
        try { hooks[i].after?.(frameCtx); } catch (err) { first ??= { err }; }
      }
      if (first) throw first.err;
    }
  }

  /** Nothing to free: the pipeline holds no GPU resource. Kept so the installation's teardown reads the same. */
  dispose(): void { /* none */ }
}
