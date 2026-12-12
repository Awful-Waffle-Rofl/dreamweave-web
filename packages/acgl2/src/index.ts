// @ac/acgl2 - a WebGL2 retail-style Asheron's Call world renderer.
//
// Coordinates are the renderer's world space, Y up: AC (x, y, z) -> (x, z, y), quaternion
// (-x, -z, -y, w), index winding reversed. This package must not import three.js or anything from
// @ac/renderer; tools/check-acgl2-boundary.ts fails CI if either enters the compile graph.

import { assertLimitsUsable, partsPerRow, readCapabilities, runSelfCheck, surfacesPerRow, type Capabilities } from './gl/Capabilities.js';
import { GlStateCache } from './gl/GlStateCache.js';
import { MeshArena, type MeshArenaOptions } from './gl/MeshArena.js';
import { TextureArrays, type TextureArraysOptions } from './gl/TextureArrays.js';
import { PartMatrices, SurfaceRecords } from './gl/DataTextures.js';
import { FrameUbos } from './gl/Ubo.js';
import { ProgramSet } from './gl/ProgramSet.js';
import { TEX_UNIT_PARTS, TEX_UNIT_SURFACES } from './gl/Units.js';
import { multiProgramSources, programSources, type ShaderParams } from './shaders/index.js';
import { Executor, type ExecOptions, type ExecPipeline, type ExecSummary } from './draw/Executor.js';
import { makeStandardPipelines } from './draw/Pipelines.js';

export * from './gl/Capabilities.js';
export * from './gl/GlStateCache.js';
export * from './gl/MeshArena.js';
export * from './gl/TextureArrays.js';
export * from './gl/DataTextures.js';
export * from './gl/Ubo.js';
export * from './gl/ProgramSet.js';
export * from './gl/Units.js';
export * from './shaders/index.js';
export * from './draw/Executor.js';
export * from './draw/Pipelines.js';

export interface FrameStats {
  draws: number;
  glCalls: number;
  programSwitches: number;
  textureBinds: number;
  triangles: number;
  partsTested: number;
  partsDrawn: number;
  cullMs: number;
  submitMs: number;
}

export interface FrameInput {
  view: Float64Array;
  proj: Float32Array;
  cameraPos: Float64Array;
  env: {
    sunDir: Float32Array;
    sunColor: Float32Array;
    ambient: Float32Array;
    objectAmbientScale: number;
    fog: { color: Float32Array; near: number; far: number } | null;
  };
  degMul: number;
  /** true = the target stores display-encoded values (canvas, or the 8-bit RGBA8 scene target); false = a linear HalfFloat HDR target only. */
  outputSrgb: boolean;
  frameNo: number;
}

export interface DrawTarget {
  framebuffer: WebGLFramebuffer | null;
  width: number;
  height: number;
}

export interface PlacedObject {
  objId: number;
  /** 16 floats, column-major, world space. */
  m: Float64Array;
}

export type StaticKind = 'static' | 'building' | 'scenery';

export interface Acgl2Init {
  gl: WebGL2RenderingContext;
  /** Run the startup driver self-check (default true). See Acgl2.health. */
  selfCheck?: boolean;
  /** Draw-list executor switches (default both off). */
  executor?: Partial<ExecOptions>;
  /** Arena starting capacities (tests and the smoke tool shrink them to exercise growth). */
  arena?: MeshArenaOptions;
  /** Texture-array limits and starting layers. */
  textures?: TextureArraysOptions;
}

export interface Acgl2Health {
  ok: boolean;
  /** Why not (self-check failure, program link failure, device below the WebGL2 minimums). */
  reason?: string;
}

const NOT_IMPLEMENTED = 'acgl2: not implemented until M1-5 (world model); use drawList() for a caller-built list';

/**
 * The GL core. The constructor reads the device limits, runs the self-check, starts compiling the program family (all at once,
 * KHR_parallel_shader_compile when present) and builds the arenas, data textures and uniform buffers. It issues raw GL calls
 * (self-check, program compile, buffer and texture creation).
 *
 * ---- HOST CONTRACT (the GL context is shared with three.js) -----------------------------------------------------------------
 * three.js keeps a shadow of GL state and changes state our cache does not own (frontFace after a mirrored object,
 * alpha-to-coverage, depth func, FLIP_Y / PREMULTIPLY pixel-store values, bound textures and buffers ...). Around every acgl2
 * pass the host must therefore:
 *   1. BEFORE our passes: `renderer.resetState()` (so three's leftovers are reset to defaults and its shadow is truthful) AND
 *      `acgl2.invalidateGlState()` (forget OUR shadow, because three drew in between). The executor and the uploads also set
 *      the state they depend on explicitly (depth func, frontFace, alpha-to-coverage, stencil, pixel store), so this is belt and
 *      braces for everything NOT shadowed here (framebuffer, viewport, scissor box, bound buffers ...).
 *   2. AFTER our passes: `renderer.resetState()` so three re-issues every call against what we left.
 * Also after constructing `Acgl2` (the constructor issued raw GL) call `renderer.resetState()`.
 * `beginFrame` / `drawOpaque` / `drawAlpha` stay M1-5; until then `drawList` runs a caller-built list.
 */
export class Acgl2 {
  readonly gl: WebGL2RenderingContext;
  readonly caps: Capabilities;
  readonly cache: GlStateCache;
  readonly executor: Executor;
  readonly arena: MeshArena | null = null;
  readonly textures: TextureArrays | null = null;
  readonly parts: PartMatrices | null = null;
  readonly surfaces: SurfaceRecords | null = null;
  readonly ubos: FrameUbos | null = null;
  readonly programs: ProgramSet | null = null;
  private healthState: Acgl2Health = { ok: true };
  private pipelines: ExecPipeline[] | null = null;
  private programsDone = false;
  private programFailure: string | null = null;
  private shaderParams: ShaderParams = { partsPerRow: 0, surfacesPerRow: 0 };
  private multiBuilt = false;

  constructor(init: Acgl2Init) {
    const gl = init.gl;
    this.gl = gl;
    this.caps = readCapabilities(gl);
    this.cache = new GlStateCache(gl);
    this.executor = new Executor(this.cache, this.caps.multiDraw, init.executor);
    try { assertLimitsUsable(this.caps); } catch (e) {
      this.healthState = { ok: false, reason: e instanceof Error ? e.message : String(e) };
      return;
    }
    const check = init.selfCheck === false ? { ok: true } : runSelfCheck(gl);
    if (!check.ok) { this.healthState = { ok: false, reason: check.reason }; return; }
    const mutable = this as { -readonly [K in 'programs' | 'arena' | 'textures' | 'parts' | 'surfaces' | 'ubos']: Acgl2[K] };
    this.shaderParams = { partsPerRow: partsPerRow(this.caps), surfacesPerRow: surfacesPerRow(this.caps) };
    // The gl_DrawID programs are an extra compile and link: build them up front only when multidraw is already switched on,
    // else lazily in setExecutorOptions (multidraw defaults off).
    mutable.programs = new ProgramSet(gl, this.caps, programSources({ ...this.shaderParams, multiDraw: this.wantsMulti(init.executor) }));
    this.multiBuilt = this.wantsMulti(init.executor);
    mutable.arena = new MeshArena(gl, init.arena);
    mutable.textures = new TextureArrays(gl, this.cache, this.caps, init.textures);
    mutable.parts = new PartMatrices(gl, this.cache, this.caps);
    mutable.surfaces = new SurfaceRecords(gl, this.cache, this.caps);
    mutable.ubos = new FrameUbos(gl, this.cache);
    this.cache.invalidate();
  }

  /** Whether the GL core is usable: false after a failed self-check, a device under the WebGL2 minimums or a link failure. */
  get health(): Acgl2Health { return this.healthState; }

  /** True when the programs finished linking (poll before the first frame to avoid a blocking link wait). */
  programsReady(): boolean { return this.programs ? this.programs.ready() : false; }

  /** Resolve the program links (blocks if one is still running). Returns the failure reason or null; the same answer on every call. */
  finishPrograms(): string | null {
    if (!this.programs) return this.programFailure;
    if (this.programsDone) return this.programFailure;
    const fail = this.programs.finish();
    this.programsDone = true;
    if (fail) { this.programFailure = fail; this.healthState = { ok: false, reason: fail }; return fail; }
    this.pipelines = makeStandardPipelines(this.gl, this.programs);
    return null;
  }

  private wantsMulti(o?: Partial<ExecOptions>): boolean {
    return !!(o?.multidraw && this.caps.multiDraw);
  }

  /**
   * Change the executor switches. Switching multidraw on compiles the gl_DrawID programs the first time (a normal compile and
   * link; poll `programsReady()` or call `finishPrograms()`), and rebuilds the standard pipeline table: a table obtained earlier
   * from `standardPipelines()` does not gain the multi programs.
   */
  setExecutorOptions(o: Partial<ExecOptions>): void {
    this.executor.setOptions(o);
    if (this.wantsMulti(this.executor.options) && !this.multiBuilt && this.programs) {
      this.multiBuilt = true;
      this.programs.compile(multiProgramSources(this.shaderParams));
      this.programsDone = false;
      this.pipelines = null;
    }
  }

  /** The standard pipeline table (finishes the programs first); null when unhealthy. */
  standardPipelines(): readonly ExecPipeline[] | null {
    this.finishPrograms();
    return this.healthState.ok ? this.pipelines : null;
  }

  /**
   * Execute a caller-built draw list (Executor.ts layout) against the arena, the data textures and the texture arrays: uploads
   * whatever is dirty, binds the data textures and the uniform buffers through the cache, then runs the list.
   */
  drawList(list: Int32Array, recordCount: number, pipelines?: readonly ExecPipeline[]): ExecSummary {
    const pl = pipelines ?? this.standardPipelines();
    if (!this.healthState.ok || !pl || !this.arena || !this.textures || !this.parts || !this.surfaces || !this.ubos) {
      throw new Error(`acgl2: unusable (${this.healthState.reason ?? 'unhealthy'})`);
    }
    this.arena.upload(this.cache);
    this.textures.flush();
    this.parts.flush();
    this.surfaces.flush();
    this.cache.bindTexture2D(TEX_UNIT_PARTS, this.parts.tex.texture);
    this.cache.bindTexture2D(TEX_UNIT_SURFACES, this.surfaces.tex.texture);
    this.ubos.bind();
    const tex = this.textures;
    return this.executor.execute(list, recordCount, { vao: this.arena.vertexArray, pipelines: pl, bucketTexture: (b) => tex.texture(b) });
  }

  beginFrame(_f: FrameInput): void {
    throw new Error(NOT_IMPLEMENTED);
  }

  drawOpaque(_t: DrawTarget): void {
    throw new Error(NOT_IMPLEMENTED);
  }

  drawAlpha(_t: DrawTarget): void {
    throw new Error(NOT_IMPLEMENTED);
  }

  /** Forget our GL state shadow: call after anything else (three.js) touched the context. */
  invalidateGlState(): void {
    this.cache.invalidate();
    this.executor.reset();
  }

  get stats(): FrameStats {
    const s = this.cache.stats;
    return {
      draws: s.draws,
      glCalls: s.glCalls,
      programSwitches: s.programSwitches,
      textureBinds: s.textureBinds,
      triangles: s.triangles,
      partsTested: 0,
      partsDrawn: 0,
      cullMs: 0,
      submitMs: 0,
    };
  }

  dispose(): void {
    this.arena?.dispose();
    this.textures?.dispose();
    this.parts?.dispose();
    this.surfaces?.dispose();
    this.ubos?.dispose();
    this.programs?.dispose();
  }
}
