/**
 * Enhanced passive grass (PoC): the pass. One attribute-less instanced draw of short blades on grassy terrain near the camera (shaders/grass.ts has the program and what it does per point;
 * grass/contract.ts the shared contract). NOT retail.
 *
 * `stage` (called by `Acgl2.beginFrame` once the `grass` program has linked) repacks the terrain window when its centre cell moved or a block attached or dropped (`GrassField.update`) and
 * works out the per-frame uniforms: the lattice centre's tile as an integer pair and its fraction of a tile past it, the window origin relative to the centre, the centre relative to the camera and the tunables.
 *
 * The distance rule ("decide on far-distance rendering based on character location and not camera location"): the CENTRE is the character (`FrameInput.anchorChar`), not the camera. The lattice, the draw radius, the
 * density thinning, the edge fade and the terrain window all measure from it, so turning the camera on its boom changes none of them; only the blades' positions are made camera-relative (`u_g` anchorX / anchorZ).
 * The window centre cell follows the character with one cell of hysteresis (GRASS_WIN_HYST_CELLS). No anchor (before login, Map View): the centre is the camera and the window follows its cell exactly, as before. All of that is
 * done in doubles here, so big world coordinates never reach float32 and a blade's hash stays the same as the camera moves. `draw` (in `drawOpaque`, after the opaque world and before the contact
 * shadows) binds the pipeline, uploads the `Grass` block only when the window changed (or after a context loss), writes the uniforms and issues the one `drawArraysInstanced`.
 *
 * Ground cover (program `grassCover`, shaders/groundCover.ts) is three programs: `stage` first has the plant pictures drawn, a few a frame (grass/PlantPictures.ts; nothing of the look draws until they are all
 * there); `draw` then works every plant out once into a buffer (`grassPlace`, grass/CoverCapture.ts) and draws that buffer with one instanced draw (`grassCover`). A throw in either is the owner's to catch.
 *
 * Off = nothing: no input to `stage` (or a failed program) means `n` stays 0 and `draw` returns before it binds a program, a buffer, a VAO or any state. The owner (`Acgl2`) does not even
 * make this object until a frame asks.
 *
 * Opaque: depth test LESS and write, no blend, no cull. Allocation: nothing per frame (preallocated typed arrays hold the uniforms).
 *
 * DEV look switch (`GrassInput.style`, grass/contract.ts GRASS_STYLES): a frame that carries a style stages one layer per draw (two for the hybrid) with the styled program family
 * (shaders/grassStyles.ts): the layer's lattice, its vertex count per instance and the extra uniforms (`u_gW` the window origin, `u_gS` the style's tunables). A style with a soft edge (wispy tips, cards)
 * is drawn with alpha-to-coverage when the target is multisampled (the pipeline has SAMPLE_ALPHA_TO_COVERAGE on and the foliage clip draw's ONE / ZERO blend), else with a bayer dither; `draw(samples)`
 * is told the target's sample count. No style: today's single draw, no extra GL call.
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import type { LinkedProgram } from '../gl/ProgramSet.js';
import type { Executor, ExecPipeline } from '../draw/Executor.js';
import {
  GRASS_BLOCK_FLOATS, GRASS_CELL_M, GRASS_MAX_RADIUS_M, GRASS_STYLES, GRASS_WIN_HYST_CELLS, UBO_BINDING_GRASS, grassStyleDef,
  type GrassFieldApi, type GrassInput, type GrassStats, type GrassStyleDef, type GrassStyleProgram, type GrassTerrainSource,
} from './contract.js';
import { GRASS_I, GRASS_MAX_INSTANCES, GRASS_U, GRASS_VERTS_PER_BLADE } from '../shaders/grass.js';
import { GRASS_S, GRASS_W, grassBladeVerts, grassCardVerts, grassShellVerts } from '../shaders/grassStyles.js';
import { writeAnchorRel } from '../anchorRel.js';
import { uniformOf } from '../gl/Locations.js';
import { PLANT_PICTURE_UNIT } from '../gl/Units.js';
import { coverExtraGround, coverNothing } from '../shaders/coverPlants.js';
import { CoverCapture } from './CoverCapture.js';
import { PlantPictures } from './PlantPictures.js';

/** The lowest density the pass honours (blades per square metre): a knob of 0 or less would otherwise make an infinite spacing. */
export const GRASS_MIN_DENSITY = 0.05;
/** The smallest radius the pass honours, metres. */
export const GRASS_MIN_RADIUS_M = 1;
/** The widest lattice side: 2 * maxHalf + 1 <= sqrt(GRASS_MAX_INSTANCES). */
const MAX_HALF = Math.floor((Math.floor(Math.sqrt(GRASS_MAX_INSTANCES)) - 1) / 2);

/** A program the pass asks its owner for: a look's own (`grassCover` is the draw of ground cover), ground cover's capture, or its picture bake. */
export type GrassProgramName = GrassStyleProgram | 'grassPlace' | 'grassBake';

export interface GrassDeps {
  gl: WebGL2RenderingContext;
  cache: GlStateCache;
  executor: Executor;
  /** The terrain window (GrassField, or a test's stand-in): repacked in `stage`, uploaded in `draw` when it changed. */
  field: GrassFieldApi;
  /** The linked grass program of that name (default `grass`; replaced when the context is restored), or null while it is not linked. */
  program(name?: GrassProgramName): LinkedProgram | null;
  /** Bind the Frame block (the world's uniform buffers). */
  bindFrame(): void;
}

/** The lattice for a request: spacing between points and the half side in points (the draw covers (2 * half + 1)^2 points). */
export interface GrassLattice { spacing: number; half: number; side: number; radius: number }

/**
 * The lattice a `GrassInput` asks for: spacing `1 / sqrt(density)`, radius clamped to [GRASS_MIN_RADIUS_M, GRASS_MAX_RADIUS_M], half = ceil(radius / spacing). A request that would submit more
 * than GRASS_MAX_INSTANCES points widens the spacing (a lower density) instead, so the draw cannot grow without bound. Non-finite fields fall back to the defaults' values. Writes into `out`.
 */
export function grassLattice(density: number, radiusM: number, out: GrassLattice): GrassLattice {
  return latticeOf({ density, radius: radiusM }, out);
}

/** What `latticeOf` reads: a density and a radius, in an object so the per-frame caller (`GrassPass`) hands them over through a field, never as call arguments (a double argument to a non-inlined call is a boxed 16 B HeapNumber). */
interface LatticeRequest { density: number; radius: number }

/** `grassLattice` over a request object (the same arithmetic). */
function latticeOf(req: LatticeRequest, out: GrassLattice): GrassLattice {
  const density = req.density, radiusM = req.radius;
  const d = Number.isFinite(density) ? Math.max(density, GRASS_MIN_DENSITY) : GRASS_MIN_DENSITY;
  const r = Number.isFinite(radiusM) ? Math.min(Math.max(radiusM, GRASS_MIN_RADIUS_M), GRASS_MAX_RADIUS_M) : GRASS_MIN_RADIUS_M;
  let spacing = 1 / Math.sqrt(d);
  if (r / spacing > MAX_HALF) spacing = r / MAX_HALF;
  const half = Math.min(MAX_HALF, Math.ceil(r / spacing - 1e-9)); // the epsilon: r / (r / MAX_HALF) can land a hair above MAX_HALF
  out.spacing = spacing; out.half = half; out.side = 2 * half + 1; out.radius = r;
  return out;
}

/** A height range (metres either way) that holds any ground: a field that gives none. */
const GRASS_ANY_HEIGHT_M = 100_000;

const clamp01 = (v: number): number => (v > 0 ? (v < 1 ? v : 1) : 0);

/** Where each program the pass binds keeps its pipelines and uniform locations. Every name is listed: a new one does not compile until it has a slot of its own. (`grassBake` is bound by PlantPictures.) */
const PROG_SLOT: Readonly<Record<Exclude<GrassProgramName, 'grassBake'>, number>> = { grass: 0, grassBlade: 1, grassCard: 2, grassShell: 3, grassCover: 4, grassPlace: 5 };
const PROG_SLOTS = Object.keys(PROG_SLOT).length;

/** One draw of a frame: its lattice (u_gI, u_g), the style uniforms (u_gW, u_gS; written only for a styled draw), and what to submit. */
interface Layer {
  prog: GrassStyleProgram;
  styled: boolean;
  /** A soft edge (alpha-to-coverage or dither) is wanted. */
  soft: boolean;
  /** Instances and vertices per instance of the draw. */
  n: number;
  verts: number;
  readonly uni: Float32Array;
  readonly ints: Int32Array;
  readonly win: Int32Array;
  readonly sty: Float32Array;
}
const newLayer = (): Layer => ({ prog: 'grass', styled: false, soft: false, n: 0, verts: GRASS_VERTS_PER_BLADE, uni: new Float32Array(16), ints: new Int32Array(4), win: new Int32Array(4), sty: new Float32Array(16) });

/** The uniform locations of one program (looked up once per program handle). */
interface Locs { handle: WebGLProgram; i: WebGLUniformLocation | null; g: WebGLUniformLocation | null; s: WebGLUniformLocation | null; w: WebGLUniformLocation | null }

export class GrassPass {
  private readonly layers: Layer[] = [newLayer(), newLayer()];
  private layerCount = 0;
  private readonly lat: GrassLattice = { spacing: 1, half: 0, side: 1, radius: 1 };
  private n = 0;
  private draws = 0;
  private styleId = 0;
  private samples = 0;
  /** The lattice centre this frame, [x, y, z] (f64): the character (`anchorChar`) or, with no anchor, the camera. */
  private readonly ctr = new Float64Array(3);
  /** The centre minus the camera, [x, y, z] (f64): zero with no anchor. */
  private readonly rel = new Float64Array(3);
  /** The window centre cell (whole numbers; `wSet` false until the first frame). It follows the character's cell with GRASS_WIN_HYST_CELLS of hysteresis. */
  private wcx = 0;
  private wcz = 0;
  private wSet = false;
  private edge: 'none' | 'a2c' | 'dither' = 'none';
  private soft = false;
  private dirty = true;
  /** The window holds road, bare rock or sand: ground cover then reads the drawn ground for the cells that do (shaders/coverPlants.ts). */
  private extraGround = false;
  /** Nothing can grow anywhere in the window (coverNothing): ground cover neither captures nor draws. */
  private nothing = false;
  private vao: WebGLVertexArrayObject | null = null;
  private ubo: WebGLBuffer | null = null;
  /** The pipelines by program (index) and alpha-to-coverage (0 = off, 1 = on), rebuilt only when that program's handle changes. */
  private readonly pipes: Array<ExecPipeline | null> = new Array<ExecPipeline | null>(PROG_SLOTS * 2).fill(null);
  private readonly pipeProg: Array<WebGLProgram | null> = new Array<WebGLProgram | null>(PROG_SLOTS * 2).fill(null);
  private readonly locs: Array<Locs | null> = new Array<Locs | null>(PROG_SLOTS).fill(null);
  /** Ground cover's pictures and capture: made on the first frame that stages the look, kept through a look switch, freed by `dispose`. */
  private pictures: PlantPictures | null = null;
  private capture: CoverCapture | null = null;
  /** The points of the capture being run, and the draw it runs (one function, made once: a closure a frame would be a per-frame allocation). */
  private capturePoints = 0;
  private readonly drawPoints = (): void => { const gl = this.d.gl; gl.drawArrays(gl.POINTS, 0, this.capturePoints); this.d.cache.note(); };
  /** Block uploads since creation (tests). */
  uploads = 0;

  constructor(private readonly d: GrassDeps) {}

  private readonly statsOut: GrassStats = { instances: 0, draws: 0, style: 0, samples: 0, edge: 'none', rebuilds: 0, groundCells: 0, loadedCells: 0, groundArmed: false };
  /** The counters (one object, refreshed in place on each read: it allocates nothing, so do not keep it across frames). */
  get stats(): GrassStats {
    const s = this.statsOut;
    s.instances = this.n; s.draws = this.draws; s.rebuilds = this.d.field.rebuilds; s.groundCells = this.d.field.groundCells ?? 0; s.loadedCells = this.d.field.loadedCells ?? 0; s.groundArmed = this.d.field.groundArmed ?? false;
    s.style = this.styleId; s.samples = this.samples; s.edge = this.edge;
    return s;
  }

  /** True when a staged layer has a soft edge: `Acgl2` then tells `draw` the target's sample count (one cached GL query). */
  get wantsSamples(): boolean { return this.soft; }

  /**
   * The tunables of the layer being staged. They travel in this object, never as call arguments: a double passed to a function V8 does not inline is boxed into a 16 byte HeapNumber on every call (measured: five of
   * them, 80 B per frame, in the old `fillLattice(l, sp, lat, cam, tx, tz, height, width, farDensity, wind, fade, time)`), while a store into a double field of a long-lived object allocates nothing. Initialised with
   * non-integers so the fields are double from the start.
   */
  private readonly tun = { height: 0.5, width: 0.5, farDensity: 0.5, wind: 0.5, fade: 0.5, time: 0.5, density: 0.5, radius: 0.5, band: 0.5 };

  /**
   * Fill the lattice part of a layer (the same numbers whatever the program): tile, fraction, spacing, radius, window offset, the centre's offset from the camera and the tunables (`this.tun`). The tile and
   * fraction are the lattice CENTRE's (`this.ctr`: the character, or the camera with no anchor), the window offset is the window origin minus that centre, `cam` supplies only the height. Takes only integers and objects: it allocates nothing.
   */
  private fillLattice(l: Layer, lat: GrassLattice, cam: ArrayLike<number>, tx: number, tz: number): void {
    const field = this.d.field, ctr = this.ctr, rel = this.rel;
    const sp = lat.spacing;
    const { height, width, farDensity, wind, fade, time, band } = this.tun;
    const u = l.uni, i = l.ints;
    i[GRASS_I.tileX] = tx; i[GRASS_I.tileZ] = tz; i[GRASS_I.side] = lat.side; i[GRASS_I.half] = lat.half;
    u[GRASS_U.fracX] = ctr[0] / sp - tx; u[GRASS_U.fracZ] = ctr[2] / sp - tz; u[GRASS_U.spacing] = sp; u[GRASS_U.radius] = lat.radius;
    u[GRASS_U.winX] = field.originVx * GRASS_CELL_M - ctr[0]; u[GRASS_U.winZ] = field.originVz * GRASS_CELL_M - ctr[2];
    u[GRASS_U.camY] = cam[1]; u[GRASS_U.time] = time;
    u[GRASS_U.height] = Number.isFinite(height) ? Math.max(height, 0) : 0; u[GRASS_U.width] = Number.isFinite(width) ? Math.max(width, 0) : 0;
    u[GRASS_U.farDensity] = clamp01(farDensity); u[GRASS_U.wind] = Number.isFinite(wind) ? Math.max(wind, 0) : 0;
    u[GRASS_U.fade] = clamp01(fade); u[GRASS_U.anchorX] = rel[0]; u[GRASS_U.anchorZ] = rel[2];
    u[GRASS_U.band] = Number.isFinite(band) ? Math.max(band, 0) : 0;
  }

  /** Fill the style part of a styled layer (u_gW, u_gS) from the table entry; the alpha mode (slot 0) is written at draw time. */
  private fillStyle(l: Layer, d: Readonly<GrassStyleDef>): void {
    const s = l.sty, w = l.win, field = this.d.field;
    w[GRASS_W.originVx] = field.originVx; w[GRASS_W.originVz] = field.originVz; w[GRASS_W.minY] = field.minY ?? -GRASS_ANY_HEIGHT_M; w[GRASS_W.maxY] = field.maxY ?? GRASS_ANY_HEIGHT_M;
    s.fill(0);
    s[GRASS_S.pairs] = d.pairs; s[GRASS_S.tuftMin] = d.tuftMin; s[GRASS_S.tuftMax] = d.tuftMax;
    s[GRASS_S.curve] = d.curve; s[GRASS_S.tipFade] = clamp01(d.tipFade); s[GRASS_S.heightVar] = d.heightVar; s[GRASS_S.jitter] = d.colorJitter;
    s[GRASS_S.patchPeriod] = d.patchPeriodM; s[GRASS_S.patchLow] = d.patchLow; s[GRASS_S.patchHigh] = d.patchHigh;
    if (d.program === 'grassCard' || d.program === 'grassCover') {
      s[GRASS_S.k0] = d.cardQuads; s[GRASS_S.k1] = d.cardWidthM; s[GRASS_S.k2] = d.cardBlades;
      if (d.program === 'grassCover') { s[GRASS_S.coverFar] = d.coverFarM; s[GRASS_S.coverExtra] = this.extraGround ? 1 : 0; } // over cardBlades, which only the card fragment reads
      s[GRASS_S.varyHeight] = d.varyHeight; s[GRASS_S.varyPeriod] = d.varyPeriodM; s[GRASS_S.varyShift] = d.varyShiftM; s[GRASS_S.varyPull] = d.varyPull; // over the patch slots, which the card program does not read
    }
    else if (d.program === 'grassShell') { s[GRASS_S.k0] = d.shells; s[GRASS_S.k1] = d.shellStepM; s[GRASS_S.k2] = d.strandM; }
  }

  /**
   * Repack the window (when its centre cell or the source's generation changed) and compute this frame's uniforms. `cam` is the frame's camera position (f64); `anchor` the frame's `anchorChar` (the
   * character, f64) or undefined: the lattice centre is the character when it is given (placed by `writeAnchorRel`: the character, or at its x and z with the height pulled in to ANCHOR_REL_MAX_M past that, and not at all beyond ANCHOR_MISMATCH_MAX_M), else the camera. Returns the instances that will draw (0 for no input). Allocates nothing.
   */
  stage(input: GrassInput | null | undefined, cam: ArrayLike<number>, src: GrassTerrainSource, anchor?: ArrayLike<number>): number {
    this.n = 0; this.layerCount = 0; this.soft = false;
    if (!input) return 0;
    const field = this.d.field;
    field.setGround?.(input.ground !== false);
    const ctr = this.ctr, rel = this.rel;
    const anchored = writeAnchorRel(anchor, cam, rel, 0);
    ctr[0] = cam[0] + rel[0]; ctr[1] = cam[1] + rel[1]; ctr[2] = cam[2] + rel[2];
    // The window centre cell: the character's cell, moving only when the character is more than GRASS_WIN_HYST_CELLS cells from it on an axis (a Schmitt band: walking back and forth over a cell line never re-packs).
    // With no anchor there is no band: the window follows the camera's cell as it always did.
    const cx = Math.floor(ctr[0] / GRASS_CELL_M) | 0, cz = Math.floor(ctr[2] / GRASS_CELL_M) | 0; // int32: the window centre cell is a whole number everywhere it travels (no double field, no boxed argument)
    const h = anchored ? GRASS_WIN_HYST_CELLS : 0;
    if (!this.wSet || Math.abs(cx - this.wcx) > h || Math.abs(cz - this.wcz) > h) { this.wcx = cx; this.wcz = cz; this.wSet = true; }
    if (field.updateCell(this.wcx, this.wcz, src)) { this.dirty = true; this.extraGround = coverExtraGround(field.data); this.nothing = coverNothing(field.data, this.extraGround); } // cells, not the camera's doubles: see GrassField.updateCell
    const time = Number.isFinite(input.timeSec) ? input.timeSec : 0;
    const styled = input.style !== undefined;
    const def = styled ? grassStyleDef(input.style) : GRASS_STYLES[0]!;
    this.styleId = styled ? GRASS_STYLES.indexOf(def) : 0;
    const lat = this.lat;
    const l0 = this.layers[0]!;
    const tun = this.tun;
    tun.time = time;
    if (!styled || def.program === 'grass') {
      // Today's blades: one draw of the `grass` program, the frame's own tunables.
      tun.density = input.density; tun.radius = input.radiusM;
      latticeOf(tun, lat);
      const sp = lat.spacing;
      tun.height = input.heightM; tun.width = input.widthM; tun.farDensity = input.farDensity; tun.wind = input.wind; tun.fade = input.fadeFraction; tun.band = input.fadeBandM;
      this.fillLattice(l0, lat, cam, Math.floor(ctr[0] / sp) | 0, Math.floor(ctr[2] / sp) | 0);
      l0.prog = 'grass'; l0.styled = false; l0.soft = false; l0.verts = GRASS_VERTS_PER_BLADE; l0.n = lat.side * lat.side;
      this.layerCount = 1;
    } else {
      this.stageStyled(l0, def, input, cam, null);
      this.layerCount = 1;
      if (def.layer2Style >= 0) {
        const d2 = grassStyleDef(def.layer2Style);
        if (d2.program !== 'grass') { this.stageStyled(this.layers[1]!, d2, null, cam, def); this.layerCount = 2; }
      }
    }
    // staged, and nothing to draw: `n` stays 0 until the pictures are all there, and where nothing can grow (snow, open water) the whole lattice would be empty records
    if (l0.prog === 'grassCover' && (!this.picturesReady() || this.nothing)) return 0;
    for (let k = 0; k < this.layerCount; k++) { const l = this.layers[k]!; this.n += l.n; if (l.soft) this.soft = true; }
    return this.n;
  }

  /**
   * Stage one styled layer: the lattice of the style's own program (a shell draw's lattice is its quad grid) and the style uniforms. `input` null = the table's own tunables (the hybrid's second layer), whose density
   * and radius are the parent style's `layer2Density` / `layer2RadiusM` (`parent`). No double is a parameter (see `tun`).
   */
  private stageStyled(l: Layer, d: Readonly<GrassStyleDef>, input: GrassInput | null, cam: ArrayLike<number>, parent: Readonly<GrassStyleDef> | null): void {
    const lat = this.lat;
    const shell = d.program === 'grassShell';
    const tun = this.tun;
    tun.density = shell ? 1 / (d.shellGridM * d.shellGridM) : parent ? parent.layer2Density : input!.density; tun.radius = parent ? parent.layer2RadiusM : input!.radiusM;
    latticeOf(tun, lat);
    const sp = lat.spacing;
    if (input) { tun.height = input.heightM; tun.width = input.widthM; tun.farDensity = input.farDensity; tun.wind = input.wind; tun.fade = input.fadeFraction; tun.band = input.fadeBandM; }
    else { tun.height = d.heightM; tun.width = d.widthM; tun.farDensity = d.farDensity; tun.wind = d.wind; tun.fade = d.fadeFraction; tun.band = d.fadeBandM; }
    this.fillLattice(l, lat, cam, Math.floor(this.ctr[0] / sp) | 0, Math.floor(this.ctr[2] / sp) | 0);
    this.fillStyle(l, d);
    l.prog = d.program; l.styled = true;
    const cards = d.program === 'grassCard' || d.program === 'grassCover';
    l.soft = cards || d.tipFade > 0;
    if (shell) { l.n = Math.max(1, Math.floor(d.shells)); l.verts = grassShellVerts(lat.side); }
    else { l.n = lat.side * lat.side; l.verts = cards ? grassCardVerts(d) : grassBladeVerts(d); }
  }

  /** Draw some more of the plant pictures, if any are missing. True once all are there. */
  private picturesReady(): boolean {
    const bake = this.d.program('grassBake');
    if (!bake) return false;
    this.pictures ??= new PlantPictures(this.d);
    return this.pictures.step(bake);
  }

  private build(): void {
    const gl = this.d.gl, cache = this.d.cache;
    this.vao = gl.createVertexArray();
    this.ubo = gl.createBuffer();
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.ubo);
    gl.bufferData(gl.COPY_WRITE_BUFFER, GRASS_BLOCK_FLOATS * 4, gl.DYNAMIC_DRAW);
    cache.note(3);
    this.dirty = true;
  }

  private pipelineFor(prog: LinkedProgram, p: keyof typeof PROG_SLOT, a2c: boolean): ExecPipeline {
    const k = PROG_SLOT[p] * 2 + (a2c ? 1 : 0);
    const have = this.pipes[k];
    if (have && this.pipeProg[k] === prog.handle) return have;
    const gl = this.d.gl;
    this.pipeProg[k] = prog.handle;
    // Opaque: depth test LESS and write, no cull. Alpha-to-coverage (a multisampled target, a soft edge): the same state with the foliage clip draw's blend, ONE / ZERO colour and the coverage in alpha.
    return this.pipes[k] = a2c
      ? { program: prog, blend: { src: gl.ONE, dst: gl.ZERO, srcA: gl.ONE, dstA: gl.ONE_MINUS_SRC_ALPHA }, depthTest: true, depthWrite: true, depthFunc: gl.LESS, cullBack: false, colorWrite: true, pass: 0, alphaToCoverage: true }
      : { program: prog, blend: null, depthTest: true, depthWrite: true, depthFunc: gl.LESS, cullBack: false, colorWrite: true, pass: 0 };
  }

  private locsFor(prog: LinkedProgram, p: keyof typeof PROG_SLOT): Locs {
    const k = PROG_SLOT[p];
    let c = this.locs[k] ?? null;
    if (c && c.handle === prog.handle) return c;
    const gl = this.d.gl;
    c = { handle: prog.handle, i: uniformOf(gl, prog.handle, 'u_gI'), g: uniformOf(gl, prog.handle, 'u_g'), s: p === 'grass' ? null : uniformOf(gl, prog.handle, 'u_gS'), w: p === 'grass' ? null : uniformOf(gl, prog.handle, 'u_gW') };
    this.locs[k] = c;
    return c;
  }

  /**
   * Draw the staged layers (after the opaque world, the target still bound). `samples` is the sample count of the bound target, used only when a layer has a soft edge (>= 2: alpha-to-coverage, else a dither).
   * Returns the draw calls made (0 to 2). Binds nothing when there is nothing to draw.
   */
  draw(samples = 0): number {
    this.draws = 0;
    if (this.n === 0) return 0;
    const first = this.d.program(this.layers[0]!.prog);
    if (!first) return 0;
    const gl = this.d.gl, cache = this.d.cache;
    if (!this.vao) this.build();
    this.d.bindFrame();
    let anyA2c = false;
    this.samples = samples; this.edge = 'none';
    for (let k = 0; k < this.layerCount; k++) {
      const l = this.layers[k]!;
      const prog = k === 0 ? first : this.d.program(l.prog);
      if (!prog) continue;
      const mode = l.soft ? (samples >= 2 ? 1 : 2) : 0;
      const a2c = mode === 1;
      if (l.soft) { this.edge = a2c ? 'a2c' : 'dither'; anyA2c = anyA2c || a2c; }
      if (l.styled) l.sty[GRASS_S.alphaMode] = mode;
      if (l.prog === 'grassCover') {
        const place = this.d.program('grassPlace');
        if (!place) continue;
        this.captureCover(l, place);
        this.d.executor.applyPipeline(this.pipelineFor(prog, l.prog, a2c));
        cache.bindVertexArray(this.capture!.vao);
        cache.bindTextureArray(PLANT_PICTURE_UNIT, this.pictures!.texture);
        this.uniforms(l, this.locsFor(prog, l.prog));
      } else {
        this.d.executor.applyPipeline(this.pipelineFor(prog, l.prog, a2c));
        cache.bindVertexArray(this.vao);
        this.bindBlock();
        this.uniforms(l, this.locsFor(prog, l.prog));
      }
      cache.drawArraysInstanced(l.prog === 'grassShell' ? gl.TRIANGLES : gl.TRIANGLE_STRIP, 0, l.verts, l.n);
      this.draws++;
    }
    if (anyA2c) cache.setAlphaToCoverage(false); // a state of the draw: nothing after this one asked for it
    return this.draws;
  }

  /** Bind the `Grass` block and upload the window into it if it changed. */
  private bindBlock(): void {
    const gl = this.d.gl, cache = this.d.cache;
    cache.bindBufferBase(UBO_BINDING_GRASS, this.ubo);
    if (!this.dirty) return;
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.ubo);
    gl.bufferSubData(gl.COPY_WRITE_BUFFER, 0, this.d.field.data);
    cache.note(2);
    this.dirty = false;
    this.uploads++;
  }

  /** The layer's uniforms on the current program; a location the program does not have is null and GL ignores it. */
  private uniforms(l: Layer, c: Locs): void {
    const gl = this.d.gl;
    if (l.styled) {
      gl.uniform4iv(c.w, l.win);
      gl.uniform4fv(c.s, l.sty);
    }
    gl.uniform4iv(c.i, l.ints);
    gl.uniform4fv(c.g, l.uni);
    this.d.cache.note(2);
  }

  /** Ground cover, first half: work out every plant of the lattice once into the record buffer (the rasteriser off). */
  private captureCover(l: Layer, place: LinkedProgram): void {
    const capture = this.capture ??= new CoverCapture(this.d);
    capture.ensure(l.n);
    this.d.executor.applyPipeline(this.pipelineFor(place, 'grassPlace', false));
    this.bindBlock();
    this.uniforms(l, this.locsFor(place, 'grassPlace'));
    this.capturePoints = l.n;
    capture.run(this.drawPoints);
  }

  /** This frame's draw is skipped on purpose (the indoor split): nothing is drawn, and the counters say so. */
  idle(): void { this.draws = 0; }

  /** The context was lost and restored: the GL objects are gone, the next draw rebuilds them and uploads the window again. */
  contextLost(): void {
    this.vao = this.ubo = null;
    this.pipes.fill(null); this.pipeProg.fill(null); this.locs.fill(null);
    this.pictures?.contextLost();
    this.capture?.contextLost();
    this.dirty = true;
    this.n = 0; this.layerCount = 0; this.soft = false;
  }

  dispose(): void {
    const gl = this.d.gl;
    if (this.ubo) { this.d.cache.bindBufferBase(UBO_BINDING_GRASS, null); gl.deleteBuffer(this.ubo); }
    if (this.vao) { this.d.cache.bindVertexArray(null); gl.deleteVertexArray(this.vao); }
    this.capture?.dispose();
    this.pictures?.dispose();
    this.capture = null; this.pictures = null;
    this.contextLost();
  }
}
