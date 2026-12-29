/**
 * The portal tunnel without the world: the smallest `ViewportHost` that draws `PortalTunnel`, on a context of its own (a canvas or an OffscreenCanvas in a
 * worker). It is made from `tunnelFiles`' plain data, links the `mesh` program only, and touches no DOM and no `window`. The picture is the full renderer's: the
 * same `Viewport`, `PortalTunnel`, `ModelLib`, shader text and pipeline rows (tests/verify-acgl2-tunnel-core.ts compares the two). A viewport scene is never
 * colour graded or shadowed there either (shaders/gradeInline.ts, `Viewport.render`), so no grade or shadow program is missing here.
 *
 * The textures are decoded by `TextureDecoder`'s synchronous path, which needs no `document` (the async JPEG decode in dat-parser's Texture is not reached: the
 * world renderer never calls it, and the tunnel's textures are not JPEG).
 */
import { assertLimitsUsable, partsPerRow, readCapabilities, surfacesPerRow } from '../gl/Capabilities.js';
import { GlStateCache } from '../gl/GlStateCache.js';
import { ProgramSet, type LinkedProgram } from '../gl/ProgramSet.js';
import { MeshArena } from '../gl/MeshArena.js';
import { TextureArrays, RETAIL_MAX_MIP_LEVELS } from '../gl/TextureArrays.js';
import { PartMatrices, SurfaceRecords } from '../gl/DataTextures.js';
import { LightUbo } from '../gl/Lights.js';
import { FrameUbos } from '../gl/Ubo.js';
import { HighlightUbo } from '../gl/Highlight.js';
import { Executor, type ExecPipeline } from '../draw/Executor.js';
import { ShadowPass } from '../draw/ShadowPass.js';
import { makeMeshPipelines } from '../draw/Pipelines.js';
import { meshFragment, meshVertex } from '../shaders/mesh.js';
import { World } from './World.js';
import type { DynamicParts } from './DynamicParts.js';
import { BatchTable, ModelLib } from './ModelLib.js';
import { Viewport, type ViewportDrawStats, type ViewportHost } from './Viewports.js';
import { PortalTunnel, type PortalTunnelFrame } from './PortalTunnel.js';
import { tunnelDats } from './tunnelFiles.js';
import type { CreateTunnelCore, TunnelCore, TunnelCoreOptions, TunnelFiles } from './tunnelTypes.js';

export type { CreateTunnelCore, TunnelCore, TunnelCoreOptions } from './tunnelTypes.js';

/** Dynamic part rows: the tunnel's object has two parts. */
const TUNNEL_PARTS = 16;
/** The arena's first capacity (it grows): the tunnel's models are a few hundred vertices. */
const TUNNEL_ARENA = { initialVertices: 1 << 12, initialIndices: 1 << 14 };

/** Everything made on the context: one set per context, dropped whole when it is lost. */
class CoreGl implements ViewportHost {
  readonly cache: GlStateCache;
  readonly executor: Executor;
  readonly world: World;
  readonly dyn: DynamicParts;
  readonly lib: ModelLib;
  readonly arena: MeshArena;
  readonly textures: TextureArrays;
  readonly parts: PartMatrices;
  readonly surfaces: SurfaceRecords;
  readonly detail = null;
  readonly lights: LightUbo;
  readonly viewport: Viewport;
  readonly tunnel: PortalTunnel;
  private readonly programs: ProgramSet;
  private readonly pipelines: ExecPipeline[];
  private readonly shadow: ShadowPass;
  private readonly highlight: HighlightUbo;
  private readonly worldUbos: FrameUbos;

  constructor(readonly gl: WebGL2RenderingContext, files: TunnelFiles, opts: TunnelCoreOptions) {
    const caps = readCapabilities(gl);
    assertLimitsUsable(caps);
    this.cache = new GlStateCache(gl);
    this.executor = new Executor(this.cache, caps.multiDraw);
    const params = { partsPerRow: partsPerRow(caps), surfacesPerRow: surfacesPerRow(caps), ...(opts.filterSpace === 'linear' ? { linearTex: true } : {}), multiDraw: false };
    this.programs = new ProgramSet(gl, caps, [{ name: 'mesh', vertex: meshVertex(params), fragment: meshFragment(params) }]);
    const failed = this.programs.finish();
    if (failed) throw new Error(`acgl2: ${failed}`);
    this.pipelines = makeMeshPipelines(gl, { mesh: this.programs.get('mesh') });
    this.arena = new MeshArena(gl, TUNNEL_ARENA);
    this.textures = new TextureArrays(gl, this.cache, caps, opts.filterSpace ? { filterSpace: opts.filterSpace } : {});
    this.textures.setMaxMipLevels(opts.fullMipChain === true ? 0 : RETAIL_MAX_MIP_LEVELS);
    this.textures.setAnisotropy(opts.anisotropy ?? 1);
    this.textures.setMipFilter(opts.mipFilter ?? 'linear');
    this.textures.setBaseShift(opts.environmentTextureShift ?? 0);
    this.parts = new PartMatrices(gl, this.cache, caps);
    this.surfaces = new SurfaceRecords(gl, this.cache, caps);
    this.lights = new LightUbo(gl, this.cache);
    // The mesh program declares the Highlight block and a shadow sampler: each needs something valid bound (all zero; the shadow receiver off).
    this.highlight = new HighlightUbo(gl, this.cache);
    this.shadow = new ShadowPass(gl, this.cache, this.programs);
    this.executor.programHook = (p) => { this.shadow.armProgram(p); };
    // The viewport's objects live in a world's dynamic part band. This world has no blocks and is never drawn.
    this.worldUbos = new FrameUbos(gl, this.cache, 1);
    this.world = new World(this.cache, this.arena, this.parts, this.worldUbos, { batches: new BatchTable(), meshes: [], chains: [] }, { dynamicParts: TUNNEL_PARTS });
    this.dyn = this.world.dyn!;
    const dats = tunnelDats(files);
    this.lib = new ModelLib(dats, this.arena, this.textures, this.surfaces);
    this.world.store = this.lib;
    if (dats.highRes) this.lib.setHighRes(dats.highRes); // before any texture is bound, so the first decode is the high-resolution one
    this.viewport = new Viewport(this, { rect: { x: 0, y: 0, width: opts.width, height: opts.height } });
    this.viewport.mipBias = opts.mipBias ?? 0; // as the world's last frame would give it: the option, 0 when unset
    this.tunnel = new PortalTunnel(this.viewport, dats.portal, () => this.viewport.dispose());
    if (!this.tunnel.ready) throw new Error('acgl2: the tunnel files are incomplete');
  }

  get vao(): WebGLVertexArrayObject | null { return this.arena.vertexArray; }
  markerProgram(): LinkedProgram | null { return null; }
  standardPipelines(): readonly ExecPipeline[] { return this.pipelines; }
  shadowOff(): void { this.shadow.enterOff(); }
  shadowLeave(): void { this.shadow.leave(); }

  dispose(): void {
    this.tunnel.dispose();
    this.shadow.dispose();
    this.highlight.dispose();
    this.lights.dispose();
    this.surfaces.dispose();
    this.parts.dispose();
    this.textures.dispose();
    this.arena.dispose();
    this.worldUbos.dispose();
    this.programs.dispose();
  }
}

class Core implements TunnelCore {
  private core: CoreGl;
  private readonly opts: TunnelCoreOptions;
  private startMs: number | null = null;
  private disposed = false;
  private readonly target = { framebuffer: null };

  constructor(private readonly gl: WebGL2RenderingContext, private readonly files: TunnelFiles, opts: TunnelCoreOptions) {
    this.opts = { ...opts };
    checkSize(opts.width, opts.height);
    this.core = new CoreGl(gl, files, this.opts);
  }

  get host(): ViewportHost { return this.core; }
  get viewport(): Viewport { return this.core.viewport; }

  start(nowMs: number): void {
    this.startMs = nowMs;
    this.core.tunnel.start(nowMs);
  }

  draw(view: PortalTunnelFrame): ViewportDrawStats | null {
    if (this.disposed || this.gl.isContextLost()) return null;
    return this.core.tunnel.render(this.target, view);
  }

  resize(width: number, height: number): void {
    checkSize(width, height);
    this.opts.width = width; this.opts.height = height; // `restore` builds at this size
    if (!this.disposed) this.core.viewport.setRect({ x: 0, y: 0, width, height });
  }

  restore(): void {
    if (this.disposed) return;
    // The old objects died with the context: nothing of them is deleted, everything is made again.
    this.core = new CoreGl(this.gl, this.files, this.opts);
    if (this.startMs !== null) this.core.tunnel.start(this.startMs);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.core.dispose();
  }
}

function checkSize(width: number, height: number): void {
  if (!(width > 0 && height > 0)) throw new Error('acgl2: the tunnel needs a positive width and height');
}

export const createTunnelCore: CreateTunnelCore = (gl, files, opts) => new Core(gl, files, opts);
