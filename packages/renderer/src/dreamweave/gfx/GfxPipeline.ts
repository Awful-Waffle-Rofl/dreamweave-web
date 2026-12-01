/**
 * Enhanced Graphics - the off-screen frame pipeline (Phase 0 plumbing).
 *
 * With a non-classic preset active, `renderFrame` redirects the world's own draw (one ordinary pass,
 * or the indoor view's several passes: SceneManager hands over whichever closure it would run) into
 * an off-screen scene target, runs the registered effect passes in order, and composites the result
 * to the canvas through one full-screen draw. With no passes registered (Phase 0) the composite is a
 * passthrough. Classic never reaches this file: install.ts removes the frame hook altogether.
 *
 * Scene target, exactly the approved spike's form (gfx-spike EnhancedGraphics.ts, ensureTargets):
 * HalfFloat, 4x MSAA, a depth-stencil DepthTexture, and `texture.colorSpace = SRGBColorSpace` with
 * `isXRRenderTarget = true`. three.js honours a target's colour space (and the renderer's tone
 * mapping) only for the canvas or an XR target, so the scene target stores DISPLAY-encoded values,
 * byte for byte what the canvas would receive, and every world program keeps the cache key it has
 * in Classic (setProgram's outputColorSpace check). Several world shaders (fog applied after the
 * encode, the sky layers) are authored against the canvas encoding; with a linear target the sky
 * and fog turn lavender. The composite therefore does NOT encode again: its material includes no
 * colorspace or tonemapping chunk and is not tone mapped.
 *
 * Telemetry (renderer.info): three.js resets info.render at every renderer.render() call, so the
 * post passes and the composite would replace the world's draw calls and triangles with their own
 * (one full-screen triangle). The pipeline snapshots info.render after the world draw, lets the post
 * draws run with autoReset off, then writes the snapshot back: WorldReporter's drawStats and
 * RenderStats.getRendererInfo keep reporting the world draw exactly as in Classic. The post draws'
 * own cost is kept separately in `postStats` (calls and triangles of the last frame).
 *
 * Resize: dynamic resolution changes the drawing-buffer size often. Targets are reallocated only
 * once a new size has held for REALLOC_DEBOUNCE_MS; meanwhile the frame renders into the existing
 * targets (stretched by the composite), and a size that returns to the current one reallocates
 * nothing. The very first allocation is immediate.
 */
import * as THREE from 'three';
import type { GfxEffects, GfxState } from './contract.js';

/** A new drawing-buffer size must hold this long before the targets are reallocated (ms). */
export const REALLOC_DEBOUNCE_MS = 500;

/** What an effect pass gets each frame. */
export interface GfxPassContext {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;
  /** The world's own frame: display-encoded colour plus its depth texture. Read-only for passes. */
  readonly sceneTarget: THREE.WebGLRenderTarget;
  /** The size every pipeline target has this frame (pixels). */
  readonly width: number;
  readonly height: number;
  readonly effects: Readonly<GfxEffects>;
}

/**
 * One post effect. Passes run between the scene render and the composite, lowest `order` first
 * (ties by registration order). Each enabled pass reads `input` and writes `output`, a pipeline-owned
 * target of the frame's size; the next pass reads what it wrote, and the composite reads the last one.
 */
export interface GfxPass {
  readonly id: string;
  readonly order: number;
  /** Whether the pass runs this frame (usually one effect flag). */
  enabled(effects: Readonly<GfxEffects>): boolean;
  render(ctx: GfxPassContext, input: THREE.Texture, output: THREE.WebGLRenderTarget): void;
  /** The pipeline's targets were (re)allocated at this size. */
  resize?(width: number, height: number): void;
  /** Free the pass's own GPU resources (the pipeline is going back to Classic). The pass stays registered. */
  dispose?(): void;
}

/** Draw calls and triangles of the last frame's post draws (passes and composite), kept out of renderer.info. */
export interface GfxPostStats { calls: number; triangles: number }

export interface GfxPipelineOptions {
  scene: () => THREE.Scene;
  camera: () => THREE.Camera;
  state: () => GfxState;
  /** Clock (ms); tests inject one. */
  now?: () => number;
}

const COMPOSITE_VERT = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }';
const COMPOSITE_FRAG = `
precision highp float;
uniform sampler2D tColor;
varying vec2 vUv;
void main() {
	gl_FragColor = vec4( texture2D( tColor, vUv ).rgb, 1.0 );
}`;

/** One triangle that covers clip space (uv 0..1 over the visible square). */
function fullScreenGeometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, 3, 0, -1, -1, 0, 3, -1, 0], 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 2, 0, 0, 2, 0], 2));
  return g;
}

interface RenderCounts { calls: number; triangles: number; points: number; lines: number; frame: number }

function readCounts(r: RenderCounts): RenderCounts {
  return { calls: r.calls, triangles: r.triangles, points: r.points, lines: r.lines, frame: r.frame };
}

function writeCounts(r: RenderCounts, c: RenderCounts): void {
  r.calls = c.calls; r.triangles = c.triangles; r.points = c.points; r.lines = c.lines; r.frame = c.frame;
}

export class GfxPipeline {
  private readonly passes: GfxPass[] = [];
  private registered = 0;
  private readonly passSeq = new WeakMap<GfxPass, number>();
  private readonly getScene: () => THREE.Scene;
  private readonly getCamera: () => THREE.Camera;
  private readonly getState: () => GfxState;
  private readonly now: () => number;

  private sceneRT: THREE.WebGLRenderTarget | null = null;
  /** Ping-pong outputs for the passes, allocated only once a pass runs. */
  private passRT: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget] | null = null;
  private quad: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> | null = null;
  private readonly quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly size = new THREE.Vector2();
  /** A size seen that differs from the targets' and when it was first seen. */
  private pending: { w: number; h: number; since: number } | null = null;
  private readonly active: GfxPass[] = [];

  /** The last frame's post draws (not in renderer.info). */
  readonly postStats: GfxPostStats = { calls: 0, triangles: 0 };

  constructor(opts: GfxPipelineOptions) {
    this.getScene = opts.scene;
    this.getCamera = opts.camera;
    this.getState = opts.state;
    this.now = opts.now ?? (() => performance.now());
  }

  /** Register an effect pass. Returns its removal. */
  addPass(pass: GfxPass): () => void {
    if (this.passes.includes(pass)) return () => this.removePass(pass);
    this.passSeq.set(pass, this.registered++);
    this.passes.push(pass);
    this.passes.sort((a, b) => a.order - b.order || this.passSeq.get(a)! - this.passSeq.get(b)!);
    if (this.sceneRT) pass.resize?.(this.sceneRT.width, this.sceneRT.height);
    return () => this.removePass(pass);
  }

  private removePass(pass: GfxPass): void {
    const i = this.passes.indexOf(pass);
    if (i < 0) return;
    this.passes.splice(i, 1);
    pass.dispose?.();
  }

  /** The registered passes in run order (tests, debug). */
  get passIds(): string[] { return this.passes.map((p) => p.id); }

  /** Whether any GPU target is allocated. */
  get allocated(): boolean { return this.sceneRT !== null || this.passRT !== null || this.quad !== null; }

  /** The scene target's size, or null when none is allocated. */
  get targetSize(): { width: number; height: number } | null {
    return this.sceneRT ? { width: this.sceneRT.width, height: this.sceneRT.height } : null;
  }

  /**
   * One Enhanced frame: `draw` is the world's own render (one pass or the indoor view's passes),
   * redirected into the scene target, then the passes, then the composite to whatever target was
   * current (the canvas). The renderer's target, autoClear, toneMapping and info.autoReset are
   * restored whatever throws.
   */
  renderFrame(renderer: THREE.WebGLRenderer, draw: () => void): void {
    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    const prevToneMapping = renderer.toneMapping;
    const info = renderer.info;
    const prevAutoReset = info.autoReset;
    let world: RenderCounts | null = null;
    try {
      const sceneRT = this.ensureTargets(renderer);
      renderer.setRenderTarget(sceneRT);
      renderer.clear(true, true, true);
      draw();
      world = readCounts(info.render);
      info.autoReset = false;
      renderer.autoClear = true;

      const effects = this.getState().effects;
      const active = this.active;
      active.length = 0;
      for (const p of this.passes) if (p.enabled(effects)) active.push(p);
      let input: THREE.Texture = sceneRT.texture;
      if (active.length) {
        const ctx: GfxPassContext = {
          renderer, scene: this.getScene(), camera: this.getCamera(), sceneTarget: sceneRT,
          width: sceneRT.width, height: sceneRT.height, effects,
        };
        const pp = this.ensurePassTargets(sceneRT.width, sceneRT.height);
        for (let i = 0; i < active.length; i++) {
          const out = pp[i & 1];
          active[i].render(ctx, input, out);
          input = out.texture;
        }
      }

      const quad = this.ensureQuad();
      quad.material.uniforms.tColor.value = input;
      renderer.setRenderTarget(prevTarget);
      renderer.render(quad, this.quadCamera);
    } finally {
      if (world) {
        this.postStats.calls = info.render.calls - world.calls;
        this.postStats.triangles = info.render.triangles - world.triangles;
        writeCounts(info.render, world);
      }
      info.autoReset = prevAutoReset;
      renderer.toneMapping = prevToneMapping;
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prevTarget);
    }
  }

  /** The scene target for this frame's drawing-buffer size, reallocating only after the size has held. */
  private ensureTargets(renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget {
    renderer.getDrawingBufferSize(this.size);
    const w = Math.max(1, Math.floor(this.size.x)), h = Math.max(1, Math.floor(this.size.y));
    const cur = this.sceneRT;
    if (cur) {
      if (cur.width === w && cur.height === h) { this.pending = null; return cur; }
      const now = this.now();
      if (!this.pending || this.pending.w !== w || this.pending.h !== h) this.pending = { w, h, since: now };
      if (now - this.pending.since < REALLOC_DEBOUNCE_MS) return cur;
    }
    this.pending = null;
    this.freeTargets();
    const depth = new THREE.DepthTexture(w, h, THREE.UnsignedInt248Type);
    depth.format = THREE.DepthStencilFormat;
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType, samples: 4, depthBuffer: true, stencilBuffer: true, depthTexture: depth,
    });
    // Display-encoded storage, like the canvas (see the header): sky and fog depend on it.
    rt.texture.colorSpace = THREE.SRGBColorSpace;
    (rt as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
    this.sceneRT = rt;
    for (const p of this.passes) p.resize?.(w, h);
    return rt;
  }

  private ensurePassTargets(w: number, h: number): [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget] {
    const pp = this.passRT;
    if (pp && pp[0].width === w && pp[0].height === h) return pp;
    pp?.[0].dispose(); pp?.[1].dispose();
    const make = () => new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false });
    this.passRT = [make(), make()];
    return this.passRT;
  }

  private ensureQuad(): THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> {
    if (!this.quad) {
      const material = new THREE.ShaderMaterial({
        vertexShader: COMPOSITE_VERT, fragmentShader: COMPOSITE_FRAG, uniforms: { tColor: { value: null } },
        depthTest: false, depthWrite: false,
      });
      material.toneMapped = false;
      this.quad = new THREE.Mesh(fullScreenGeometry(), material);
      this.quad.frustumCulled = false;
    }
    return this.quad;
  }

  private freeTargets(): void {
    this.sceneRT?.dispose();
    this.sceneRT = null;
    if (this.passRT) { this.passRT[0].dispose(); this.passRT[1].dispose(); }
    this.passRT = null;
  }

  /** Free every GPU resource (back to Classic). Passes stay registered and free their own. */
  dispose(): void {
    this.freeTargets();
    this.pending = null;
    if (this.quad) { this.quad.geometry.dispose(); this.quad.material.dispose(); }
    this.quad = null;
    for (const p of this.passes) p.dispose?.();
    this.postStats.calls = 0;
    this.postStats.triangles = 0;
  }
}
