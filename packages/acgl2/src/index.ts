// @ac/acgl2 - a WebGL2 retail-style Asheron's Call world renderer.
//
// Coordinates are the renderer's world space, Y up: AC (x, y, z) -> (x, z, y), quaternion
// (-x, -z, -y, w), index winding reversed. This package must not import three.js or anything from
// @ac/renderer; tools/check-acgl2-boundary.ts fails CI if either enters the compile graph.

import { MAX_BLOCKS, assertLimitsUsable, partsPerRow, readCapabilities, runSelfCheck, surfacesPerRow, type Capabilities } from './gl/Capabilities.js';
import { GlStateCache } from './gl/GlStateCache.js';
import { MeshArena, type MeshArenaOptions } from './gl/MeshArena.js';
import { TextureArrays, type FilterSpace, type TextureArraysOptions } from './gl/TextureArrays.js';
import { PartMatrices, SurfaceRecords } from './gl/DataTextures.js';
import { FrameUbos } from './gl/Ubo.js';
import { LightTable, LightUbo } from './gl/Lights.js';
import { ProgramSet } from './gl/ProgramSet.js';
import { TEX_UNIT_CELLS, TEX_UNIT_PARTS, TEX_UNIT_SURFACES } from './gl/Units.js';
import { multiProgramSources, programSources, type ShaderParams } from './shaders/index.js';
import { Executor, type ExecContext, type ExecOptions, type ExecPipeline, type ExecSummary } from './draw/Executor.js';
import { makeStandardPipelines } from './draw/Pipelines.js';
import { World, type ModelStore } from './world/World.js';
import { WorldLoader, type LoaderSources } from './world/WorldLoader.js';
import { BatchTable, ModelLib } from './world/ModelLib.js';
import { CellLib } from './world/CellLib.js';
import { CellLoader, type CellLoaderStats, type CellStabs } from './world/CellLoader.js';
import type { DatFileSource } from '@ac/dat-parser/RangedDat.js';
import { CellLayerTexture, TerrainTextures } from './world/Terrain.js';
import { TEX_UNIT_ALPHA, TEX_UNIT_TERRAIN } from './gl/Units.js';

export * from './gl/Capabilities.js';
export * from './gl/GlStateCache.js';
export * from './gl/MeshArena.js';
export * from './gl/TextureArrays.js';
export * from './gl/DataTextures.js';
export * from './gl/Ubo.js';
export * from './gl/Lights.js';
export * from './gl/ProgramSet.js';
export * from './gl/Units.js';
export * from './shaders/index.js';
export * from './draw/Executor.js';
export * from './draw/Pipelines.js';
export { World, CELL_SIZE, BLOCK_SIZE, PART_BUILDING, PART_CELL, PART_CELL_MESH, DEFAULT_DEGRADE_DISTANCE, STAMP_LIMIT, LOD_BUILDS_PER_FRAME, type ModelStore, type WorldStats, type WorldOptions } from './world/World.js';
export { DynamicParts, SurfaceRemap, MAX_DYNAMIC_RADIUS, PART_DYNAMIC, type PoseFrame, type DynamicStats } from './world/DynamicParts.js';
export { WorldLoader, type LoaderSources, type LoadedBlockInfo } from './world/WorldLoader.js';
export { ModelLib, BatchTable, IDLE_OBJECT_LIMIT, type ChainRec, type MeshEntry, type ObjectRec, type ModelLibStats } from './world/ModelLib.js';
export { CellLib, OUTSIDE_CELL, type CellRec, type CellSource, type CellDats, type PunchRegistry } from './world/CellLib.js';
export { CellLoader, DEFAULT_STAB_POLICY, type CellData, type CellReader, type CellSlots, type CellStabPolicy, type CellLoaderStats, type CellStabs, type UnfiledStab, type UnfiledReason } from './world/CellLoader.js';
export { Frustum } from './world/Frustum.js';
export * from './world/CellBake.js';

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
  /** Landblock slots in use and the capacity (MAX_BLOCKS). */
  blocksLoaded: number;
  blocksCapacity: number;
  /** Cumulative block requests refused for lack of a slot (`loadBlock` returned false), and loaded blocks evicted for a nearer one. Non-zero = terrain is missing. */
  blocksRefused: number;
  blocksEvicted: number;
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
  /** Render.DegradeDistance (the user's Degrade Distance slider, 0..100 m). 50 when omitted. */
  degradeDistance?: number;
  /**
   * Terrain texture coordinates per 24 m cell: the merged cell size over the 512 px terrain image (TextureSamplerPrefs.landscapeMergedSize
   * / 512 on the host): 1 shows the whole image once per cell (retail Medium), 2 twice (High / Very High, the default Landscape Texture
   * Detail of the EoL region), 0.5 the top-left half (Low). 1 when omitted.
   */
  landscapeTexScale?: number;
  /**
   * Anisotropic filtering for every texture array: the model and surface textures and both terrain arrays (colour and alpha maps,
   * which three's TextureSamplerPrefs filters the same way as every registered texture). Retail's Texture Filtering = Anisotropic
   * samples at the device's cap. The max anisotropy wanted, clamped to the device's (EXT_texture_filter_anisotropic; 1 or an absent
   * extension = isotropic). 1 when omitted.
   */
  anisotropy?: number;
  /**
   * true = the target holds display-encoded (sRGB) values: the canvas, or any scene target three.js treats as sRGB whatever its storage format
   * (the Enhanced scene target is tagged sRGB in both its 8-bit and HalfFloat forms). false = only a target three.js treats as linear. The host
   * sets it by three's own encode rule.
   */
  outputSrgb: boolean;
  frameNo: number;
  /** Seconds, for animated surfaces (UV scroll); 0 when omitted. */
  timeSec?: number;
}

/**
 * One frame of env-cell visibility as the host's cell feed hands it over: the host's `CellFrame` (dreamweave/acgl2/cellFeed.ts), restated STRUCTURALLY
 * (this package never imports the renderer). Its sets are `CellIdSet` / `CellRects` classes (typed arrays plus a `count`), not `Set`s: `ids[0 .. count)`
 * lists the members, `CellRects.vals[4i .. 4i+4)` is the rectangle of `ids[i]`. The host REUSES the object and its sets: read it during the call, copy
 * what is kept. `tests/verify-acgl2-cell-filing.ts` pins `Acgl2` to the host's `Acgl2CellFeed`, so a change to either shape fails tsc there.
 */
export interface CellIdListInput { readonly ids: Uint32Array; readonly count: number }
export interface CellRectsInput { readonly ids: Uint32Array; readonly vals: Float64Array; readonly count: number }
export interface CellFrameInput {
  mode: number;
  frameNo: number;
  landscape: boolean;
  readonly drawn: CellIdListInput;
  readonly rects: CellRectsInput;
  readonly openGate: CellIdListInput;
  readonly pool: CellIdListInput;
}

/** What `setCellFrame` last recorded (scalars only: no per-frame allocation). The cell DRAW path (A2.5) replaces this stub. */
export interface CellFrameRecord { frames: number; mode: number; frameNo: number; landscape: boolean; drawn: number; rects: number; openGate: number; pool: number }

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
  /**
   * Part rows reserved for dynamic parts (server objects the host poses per frame: `world.dyn`). Default 0 = no band, so the part rows of an
   * existing host do not move; a host that poses server objects passes RECOMMENDED_DYNAMIC_PARTS or its own size. Static parts take the rows
   * after the band, so this is also where the first static part's row index starts.
   */
  dynamicParts?: number;
}

/** A dynamic band size for a host that poses server objects: 4096 parts (a humanoid is about 25, so roughly 160 of them; 16 rows of the part texture). */
export const RECOMMENDED_DYNAMIC_PARTS = 4096;

export interface Acgl2Health {
  ok: boolean;
  /** Why not (self-check failure, program link failure, device below the WebGL2 minimums). */
  reason?: string;
}

const NOT_READY = 'acgl2: the world is not available (unhealthy GL core, or beginFrame was not called)';

/** The dat access `attachDats` needs: client_portal (0x13000000 region, surfaces, models, textures) and client_cell_1 (landblocks). */
export interface Acgl2Dats extends LoaderSources {
  /** client_highres.dat for TextureDecoder (optional). */
  highRes?: import('@ac/dat-parser/DatDatabase.js').DatDatabase | null;
  portal: LoaderSources['portal'] & import('@ac/dat-parser/RangedDat.js').DatFileSource;
}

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
 *
 * ---- HOST CALL ORDER (M1-6) ------------------------------------------------------------------------------------------------
 *   once:    `new Acgl2({ gl })`, `finishPrograms()`, `attachDats({ cell, portal, region })`, then renderer.resetState().
 *   streaming: `loadBlock(landblockId, objects)` for every terrain block of the grid (objects = inside the object ring),
 *            `unloadBlock(id)`, and `setObjectsLoaded(id, bool)` as the ring moves. `loadBlock` returns false for a block with no file AND for
 *            a full world (MAX_BLOCKS slots): `stats.blocksRefused` counts those, and a non-zero count means terrain is missing.
 *            `setFocus(id)` (optional) says which block "nearest" is measured from when full (default: the last frame's camera block).
 *   per frame: renderer.resetState(); acgl2.invalidateGlState(); `beginFrame(frame)`; `drawOpaque(target)` (terrain, punch, opaque
 *            + clip objects); the host draws what it still owns between the two (sky, creatures, particles); `drawAlpha(target)`;
 *            renderer.resetState(); read `stats`.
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
  /**
   * The `Lights` uniform block (gl/Lights.ts) and its CPU table. Per frame the host fills `lightTable` (`reset(camera)`, `addLight`, `addSet`) and calls
   * `lights.update(lightTable)`; both the draw paths bind the block, so a `cell` draw sees whatever the last update wrote (count 0 before the first).
   */
  readonly lights: LightUbo | null = null;
  readonly lightTable = new LightTable();
  /** The camera `beginFrame` was last given (f64, copied: the Frame block and the light positions must be relative to the SAME camera). */
  private readonly frameCamera = new Float64Array(3);
  private cameraKnown = false;
  readonly programs: ProgramSet | null = null;
  /** The world model (null while the GL core is unhealthy). */
  readonly world: World | null = null;
  /** Dat-backed loading (set by `attachDats`). */
  readonly loader: WorldLoader | null = null;
  readonly lib: ModelLib | null = null;
  /** Env cells (M2): the cell library and the loader that files cells into the world (set by `attachDats`). */
  readonly cellLib: CellLib | null = null;
  readonly cellLoader: CellLoader | null = null;
  private healthState: Acgl2Health = { ok: true };
  private pipelines: ExecPipeline[] | null = null;
  private programsDone = false;
  private programFailure: string | null = null;
  private shaderParams: ShaderParams = { partsPerRow: 0, surfacesPerRow: 0 };
  private filterSpace: FilterSpace = 'gamma';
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
    const mutable = this as { -readonly [K in 'programs' | 'arena' | 'textures' | 'parts' | 'surfaces' | 'ubos' | 'lights']: Acgl2[K] };
    this.filterSpace = init.textures?.filterSpace ?? 'gamma';
    // The linearTex key is present only in the measurement mode, so the default params object is exactly what it was.
    this.shaderParams = { partsPerRow: partsPerRow(this.caps), surfacesPerRow: surfacesPerRow(this.caps), ...(this.filterSpace === 'linear' ? { linearTex: true } : {}) };
    // The gl_DrawID programs are an extra compile and link: build them up front only when multidraw is already switched on,
    // else lazily in setExecutorOptions (multidraw defaults off).
    mutable.programs = new ProgramSet(gl, this.caps, programSources({ ...this.shaderParams, multiDraw: this.wantsMulti(init.executor) }));
    this.multiBuilt = this.wantsMulti(init.executor);
    mutable.arena = new MeshArena(gl, init.arena);
    mutable.textures = new TextureArrays(gl, this.cache, this.caps, init.textures);
    mutable.parts = new PartMatrices(gl, this.cache, this.caps);
    mutable.surfaces = new SurfaceRecords(gl, this.cache, this.caps);
    mutable.ubos = new FrameUbos(gl, this.cache);
    mutable.lights = new LightUbo(gl, this.cache);
    const empty: ModelStore = { batches: new BatchTable(), meshes: [], chains: [] };
    (this as { world: World | null }).world = new World(this.cache, this.arena!, this.parts!, this.ubos!, empty, { dynamicParts: init.dynamicParts ?? 0 });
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
    this.lights?.bind();
    const tex = this.textures;
    return this.executor.execute(list, recordCount, { vao: this.arena.vertexArray, pipelines: pl, bucketTexture: (b) => tex.texture(b) });
  }

  /**
   * Attach the client dats and build the model library, the terrain texture arrays and the loader. Call once, after `finishPrograms()`.
   * Returns the loader (`loadBlock` / `unloadBlock` / `setObjectsLoaded` are also available on `Acgl2` itself).
   */
  attachDats(dats: Acgl2Dats): WorldLoader {
    if (!this.world || !this.arena || !this.textures || !this.surfaces || !this.parts) throw new Error(`acgl2: unusable (${this.healthState.reason ?? 'unhealthy'})`);
    const mutable = this as { -readonly [K in 'loader' | 'lib' | 'cellLib' | 'cellLoader']: Acgl2[K] };
    const lib = new ModelLib({ portal: dats.portal, highRes: dats.highRes ?? null }, this.arena, this.textures, this.surfaces);
    mutable.lib = lib;
    this.world.store = lib;
    const terr = new TextureArrays(this.gl, this.cache, this.caps, { startLayers: 64, filterSpace: this.filterSpace });
    const alpha = new TextureArrays(this.gl, this.cache, this.caps, { startLayers: 64 });
    terr.setAnisotropy(this.wantAniso); alpha.setAnisotropy(this.wantAniso);
    this.terrainArrays = { terr, alpha };
    const tt = new TerrainTextures(terr, alpha, lib.decoder);
    const texMerge = dats.region.terrainInfo.landSurfaces.texMerge;
    if (texMerge) {
      tt.load(texMerge);
      this.world.setTerrainTextures(tt, new CellLayerTexture(this.gl, this.cache), texMerge);
    }
    mutable.loader = new WorldLoader(this.world, lib, dats, this.arena);
    // The cell side reads `getFileData` only; `hasFile` is the DatFileSource contract it never calls.
    mutable.cellLib = new CellLib(lib, { cell: dats.cell as unknown as DatFileSource, portal: dats.portal }, this.world);
    mutable.cellLoader = new CellLoader(this.world, lib, this.cellLib!, this.cellLib!, this.loader!);
    return this.loader!;
  }
  private terrainArrays: { terr: TextureArrays; alpha: TextureArrays } | null = null;

  /**
   * Load a landblock's terrain (and its statics, buildings and scenery when `objects`). Needs `attachDats`.
   * Returns false when the block has no file OR the world is full (MAX_BLOCKS slots, enough for Landscape Draw Distance 25) and the block is
   * not nearer the focus than the farthest loaded block: that is counted in `stats.blocksRefused`, and a host must treat a non-zero count
   * as missing terrain. A nearer block evicts the farthest (`stats.blocksEvicted`).
   */
  loadBlock(landblockId: number, objects: boolean): boolean {
    if (!this.loader) throw new Error('acgl2: attachDats first');
    return this.loader.loadBlock(landblockId, objects) !== null;
  }

  unloadBlock(landblockId: number): void { this.loader?.unloadBlock(landblockId); }

  /**
   * A dynamic object for a Setup or GfxObj: `world.dyn.addObject` over the model library's record for `objId`. Returns the handle, or -1 when the
   * model has no drawable part or the dynamic band is full. Needs `attachDats`. Pose it with `world.dyn.setObjectPose(handle, entry, frames)`.
   */
  addDynamicObject(objId: number): number {
    const w = this.world;
    if (!w || !w.dyn || !this.lib) throw new Error('acgl2: attachDats first (and a non-zero dynamicParts)');
    const rec = this.lib.objectFor(objId, false);
    return rec ? w.dyn.addObject(rec) : -1;
  }

  /** The landblock "nearest" is measured from when the world is full (the player's block). Optional: the last frame's camera block is the default. */
  setFocus(landblockId: number): void { this.loader?.setFocus(landblockId); }

  /** Move a block in or out of the object ring: its objects load or unload, its terrain stays. */
  setObjectsLoaded(landblockId: number, on: boolean): void {
    if (!this.loader) throw new Error('acgl2: attachDats first');
    if (on) this.loader.loadBlock(landblockId, true); else this.loader.unloadObjects(landblockId);
  }

  // ------------------------------------------------------------------------------------------------------------ env cells (M2)
  // The host's `Acgl2CellFeed` (dreamweave/acgl2/cellFeed.ts): loadCell / unloadCell / setCellFrame. Cell ids are FULL ids.

  /**
   * Build env cell `cellId` from the dats and file it (its mesh and its static objects) into the world. False when acgl2 did not take the cell: the dats have
   * no such cell, or the world is full of blocks nearer the focus (counted in `cellStats.refused`); the host asks again later. True also when it already holds it.
   */
  loadCell(cellId: number): boolean {
    if (!this.cellLoader) throw new Error('acgl2: attachDats first');
    return this.cellLoader.loadCell(cellId);
  }

  /** Give a cell back (its parts, its mesh, surfaces and texture layers); a cell that is not held is ignored. */
  unloadCell(cellId: number): void { this.cellLoader?.unloadCell(cellId); }

  /** Which stabs of a loaded cell acgl2 filed (positions in the EnvCell's `staticObjects`) and which it did not, with the reason. Undefined: the cell is not held. */
  cellStabs(cellId: number): CellStabs | undefined { return this.cellLoader?.stabsOf(cellId); }

  /** Cell filing counters. */
  get cellStats(): Readonly<CellLoaderStats> {
    return this.cellLoader?.stats ?? { cells: 0, noData: 0, refused: 0, stabs: 0, animatedSkipped: 0, scriptedSkipped: 0, spilled: 0, spillUnknown: 0, punchOnlyDropped: 0 };
  }

  /** The last `setCellFrame` snapshot, as scalars. A2.5 consumes the frame; until then it is only recorded. */
  readonly cellFrameRecord: CellFrameRecord = { frames: 0, mode: 0, frameNo: 0, landscape: true, drawn: 0, rects: 0, openGate: 0, pool: 0 };

  /** This frame's cell visibility. Stub (A2.2): records the counts; the frame is the host's reused object, so nothing of it is kept. */
  setCellFrame(frame: CellFrameInput): void {
    const r = this.cellFrameRecord;
    r.frames++; r.mode = frame.mode; r.frameNo = frame.frameNo; r.landscape = frame.landscape;
    r.drawn = frame.drawn.count; r.rects = frame.rects.count; r.openGate = frame.openGate.count; r.pool = frame.pool.count;
  }

  /** Time the cull and the draw submission into `stats.cullMs` / `stats.submitMs`. Off by default: reading the clock allocates per frame. */
  get profile(): boolean { return this.world?.profile ?? false; }
  set profile(on: boolean) { if (this.world) this.world.profile = on; if (!on) this.submitMs = 0; }

  /** The executor context, reused every frame; `bucketTexture` reads the CURRENT texture arrays (they are replaced on a context restore). */
  private readonly execCtx: ExecContext = { vao: null, pipelines: [], bucketTexture: (b) => (this.textures ? this.textures.texture(b) : null) };
  private frameBegun = false;
  private submitMs = 0;
  private lastFrame: FrameInput | null = null;

  /** The anisotropy last asked for, so a terrain array made by a later `attachDats` starts at it. */
  private wantAniso = 1;

  /** Every texture array: the model/surface textures and both terrain arrays (colour and alpha maps; three filters its landscape alpha maps like the rest). */
  private setAnisotropy(level: number): void {
    this.wantAniso = level;
    this.textures?.setAnisotropy(level);
    this.terrainArrays?.terr.setAnisotropy(level);
    this.terrainArrays?.alpha.setAnisotropy(level);
  }

  /** Cull, pick levels and fill the lists, then upload the uniforms. CPU work plus the uniform upload. */
  beginFrame(f: FrameInput): void {
    const w = this.world;
    if (!this.healthState.ok || !w || !this.ubos) throw new Error(NOT_READY);
    this.cache.resetFrame();
    this.parts?.tex.resetFrameStats();
    this.submitMs = 0;
    this.setAnisotropy(f.anisotropy ?? 1);
    w.cull(f);
    w.updateUniforms(f);
    this.lastFrame = f;
    this.frameCamera[0] = f.cameraPos[0]; this.frameCamera[1] = f.cameraPos[1]; this.frameCamera[2] = f.cameraPos[2];
    this.cameraKnown = true;
    this.frameBegun = true;
  }

  /** Start this frame's light table: `lightTable.reset` with the camera `beginFrame` was given (call it after `beginFrame`). Then `addLight` / `addSet`, then `updateLights()`. */
  beginLights(): void {
    if (!this.cameraKnown) throw new Error(NOT_READY);
    this.lightTable.reset(this.frameCamera);
  }

  /**
   * Upload `lightTable` to the Lights block. Throws when the table was reset with a camera other than the one `beginFrame` was given (the
   * light positions would be shifted by the difference): use `beginLights()` and this cannot happen.
   */
  updateLights(): void {
    if (!this.lights || !this.cameraKnown) throw new Error(NOT_READY);
    const t = this.lightTable.camera, c = this.frameCamera;
    if (t[0] !== c[0] || t[1] !== c[1] || t[2] !== c[2]) throw new Error('acgl2: lightTable was reset with a camera other than the one beginFrame was given (use beginLights())');
    this.lights.update(this.lightTable);
  }

  private bindTarget(t: DrawTarget): void {
    this.cache.bindDrawFramebuffer(t.framebuffer);
    this.cache.viewport(0, 0, t.width, t.height);
  }

  private runWorldList(list: Int32Array, count: number, t: DrawTarget): void {
    const w = this.world;
    const pl = this.standardPipelines();
    if (!this.healthState.ok || !w || !pl || !this.arena || !this.textures || !this.parts || !this.surfaces || !this.ubos || !this.frameBegun) {
      throw new Error(NOT_READY);
    }
    const prof = w.profile;
    const t0 = prof ? (typeof performance !== 'undefined' ? performance.now() : Date.now()) : 0;
    this.bindTarget(t);
    this.arena.upload(this.cache);
    this.textures.flush();
    this.parts.flush();
    this.surfaces.flush();
    if (w.cellTex && this.terrainArrays) {
      this.terrainArrays.terr.flush();
      this.terrainArrays.alpha.flush();
      w.cellTex.flush();
      this.cache.bindTextureArray(TEX_UNIT_TERRAIN, this.terrainArrays.terr.texture(0));
      this.cache.bindTextureArray(TEX_UNIT_ALPHA, this.terrainArrays.alpha.texture(0));
      this.cache.bindTexture2D(TEX_UNIT_CELLS, w.cellTex.texture);
    }
    this.cache.bindTexture2D(TEX_UNIT_PARTS, this.parts.tex.texture);
    this.cache.bindTexture2D(TEX_UNIT_SURFACES, this.surfaces.tex.texture);
    this.ubos.bind();
    this.lights?.bind();
    const ctx = this.execCtx;
    ctx.vao = this.arena.vertexArray; ctx.pipelines = pl;
    this.executor.execute(list, count, ctx);
    if (prof) this.submitMs += (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  }

  /** Terrain, the portal punch, then opaque and clip (alpha-tested) surfaces. The host clears the target first. */
  drawOpaque(t: DrawTarget): void {
    const w = this.world;
    if (!w) throw new Error(NOT_READY);
    this.runWorldList(w.opaqueList, w.opaqueCount, t);
  }

  /** The alpha list, back to front. Call after everything opaque (including the host's own passes). */
  drawAlpha(t: DrawTarget): void {
    const w = this.world;
    if (!w) throw new Error(NOT_READY);
    this.runWorldList(w.alphaList, w.alphaCount, t);
  }

  /**
   * `webglcontextrestored`: every GL object is gone. Rebuild what is GPU-side from the CPU-side records: recompile the programs, new
   * arena (every model, terrain and punch mesh re-added from its kept geometry; batch rows rewritten in place so draw lists built
   * afterwards address the new ranges), texture arrays and data textures re-created and re-uploaded from their CPU copies, new
   * uniform buffers. Part, surface and texture handles stay valid. Call `finishPrograms()` (or poll `programsReady()`) afterwards.
   */
  restoreContext(init: Pick<Acgl2Init, 'arena'> = {}): void {
    if (!this.world || !this.textures || !this.parts || !this.surfaces) throw new Error(`acgl2: unusable (${this.healthState.reason ?? 'unhealthy'})`);
    const gl = this.gl;
    const mutable = this as { -readonly [K in 'programs' | 'arena' | 'ubos' | 'lights']: Acgl2[K] };
    this.programsDone = false; this.pipelines = null; this.programFailure = null;
    mutable.programs = new ProgramSet(gl, this.caps, programSources({ ...this.shaderParams, multiDraw: this.wantsMulti(this.executor.options) }));
    this.multiBuilt = this.wantsMulti(this.executor.options);
    mutable.arena = new MeshArena(gl, init.arena);
    mutable.ubos = new FrameUbos(gl, this.cache);
    mutable.lights = new LightUbo(gl, this.cache);
    this.lights!.update(this.lightTable); // the CPU table survives the loss: put the last frame's lights back (an empty table uploads count 0)
    this.textures.contextLost();
    this.parts.tex.contextLost();
    this.surfaces.tex.contextLost();
    this.terrainArrays?.terr.contextLost(); this.terrainArrays?.alpha.contextLost();
    this.world.rebuildUbos(this.ubos!);
    this.world.rebuildArena(this.arena!);
    this.loader?.rebuild(this.arena!);
    this.cellLib?.rebuild(); // after `loader.rebuild(arena)` (ModelLib.rebuildArena): re-adds the punch meshes and re-points the World's punch ids
    this.frameBegun = false;
    this.cache.invalidate();
    this.executor.reset();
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
      partsTested: this.world?.stats.partsTested ?? 0,
      partsDrawn: this.world?.stats.partsDrawn ?? 0,
      cullMs: this.world?.stats.cullMs ?? 0,
      submitMs: this.submitMs,
      blocksLoaded: this.world?.liveBlocks ?? 0,
      blocksCapacity: MAX_BLOCKS,
      blocksRefused: this.loader?.refused ?? 0,
      blocksEvicted: this.loader?.evicted ?? 0,
    };
  }

  /**
   * What the part-matrix texture uploaded since `beginFrame`: bytes, `texSubImage2D` calls (contiguous runs of dirty rows; a whole-texture re-upload after
   * growth or a context loss counts as one run) and how many were whole-texture re-uploads. Read it after `drawOpaque` / `drawAlpha` (the uploads
   * happen there). Allocates one small object per read.
   */
  get uploadStats(): { partBytes: number; partRuns: number; partFullUploads: number } {
    const t = this.parts?.tex;
    return { partBytes: t?.frameBytes ?? 0, partRuns: t?.frameRuns ?? 0, partFullUploads: t?.frameFullUploads ?? 0 };
  }

  dispose(): void {
    this.arena?.dispose();
    this.textures?.dispose();
    this.parts?.dispose();
    this.surfaces?.dispose();
    this.ubos?.dispose();
    this.lights?.dispose();
    this.programs?.dispose();
    this.terrainArrays?.terr.dispose(); this.terrainArrays?.alpha.dispose();
    this.world?.cellTex?.dispose();
  }
}
