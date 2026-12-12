// @ac/acgl2 - a WebGL2 retail-style Asheron's Call world renderer.
//
// Coordinates are the renderer's world space, Y up: AC (x, y, z) -> (x, z, y), quaternion
// (-x, -z, -y, w), index winding reversed. This package must not import three.js or anything from
// @ac/renderer; tools/check-acgl2-boundary.ts fails CI if either enters the compile graph.

import { assertLimitsUsable, partsPerRow, readCapabilities, runSelfCheck, surfacesPerRow, type Capabilities } from './gl/Capabilities.js';
import { GlStateCache } from './gl/GlStateCache.js';
import { MeshArena } from './gl/MeshArena.js';
import { TextureArrays } from './gl/TextureArrays.js';
import { PartMatrices, SurfaceRecords } from './gl/DataTextures.js';
import { FrameUbos } from './gl/Ubo.js';
import { ProgramSet } from './gl/ProgramSet.js';
import { TEX_UNIT_PARTS, TEX_UNIT_SURFACES } from './gl/Units.js';
import { programSources } from './shaders/index.js';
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
 * (self-check, program compile, buffer and texture creation): the HOST must reset its own GL state cache (three.js:
 * `renderer.resetState()`) after constructing and again whenever it draws in between; `invalidateGlState()` is the matching call
 * for OUR cache. `beginFrame` / `drawOpaque` / `drawAlpha` stay M1-5; until then `drawList` runs a caller-built list.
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
    mutable.programs = new ProgramSet(gl, this.caps, programSources({
      partsPerRow: partsPerRow(this.caps), surfacesPerRow: surfacesPerRow(this.caps), multiDraw: this.caps.multiDraw != null,
    }));
    mutable.arena = new MeshArena(gl);
    mutable.textures = new TextureArrays(gl, this.cache, this.caps);
    mutable.parts = new PartMatrices(gl, this.cache, this.caps);
    mutable.surfaces = new SurfaceRecords(gl, this.cache, this.caps);
    mutable.ubos = new FrameUbos(gl, this.cache);
    this.cache.invalidate();
  }

  /** Whether the GL core is usable: false after a failed self-check, a device under the WebGL2 minimums or a link failure. */
  get health(): Acgl2Health { return this.healthState; }

  /** True when the programs finished linking (poll before the first frame to avoid a blocking link wait). */
  programsReady(): boolean { return this.programs ? this.programs.ready() : false; }

  /** Resolve the program links (blocks if one is still running). Returns the failure reason or null. Idempotent. */
  finishPrograms(): string | null {
    if (!this.programs || this.programsDone) return null;
    const fail = this.programs.finish();
    this.programsDone = true;
    if (fail) { this.healthState = { ok: false, reason: fail }; return fail; }
    this.pipelines = makeStandardPipelines(this.gl, this.programs);
    return null;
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
