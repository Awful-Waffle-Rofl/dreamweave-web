/**
 * The world markers (M6): DreamWeave's world-space overlays (quest glyphs, pin and Nav beams and ground pools, Patrol rings and route ribbon, text labels) drawn by acgl2 after
 * the alpha pass, so the markers need no three.js overlay pass. NOT retail.
 *
 * The interface is DATA ONLY, and the host (dreamweave/acgl2/markerAdopter.ts) owns every decision: which marker exists, where, in what colour and with which label. This class
 * knows meshes, textures and a list of items to draw this frame:
 *
 *  - `defineMesh(id, positions, indices, normals?, colors?)`: a shared mesh (copied; call again with the same id to replace it, which is how the host's dynamic ribbon updates).
 *    The indices are wound for three's UNMIRRORED right-handed view (as the host's overlays build them) and are swapped here, like `HorizonRing.set`.
 *  - `defineTexture(id, source)`: a picture (a canvas, or raw RGBA bytes) for a matcap or a label. The upload happens inside `draw`, so a host may call this at any time.
 *  - `begin()` then `next()` per item the host wants drawn (a reused scratch object: set its fields, call nothing else), then `active = true`.
 *
 * `draw` (run by `Acgl2.drawAlpha` after the world list, inside the host's reset bracket) sorts and draws: opaque items first, then the blended ones by `order` and then far to near,
 * as three sorts its transparent list. Every item is depth-tested; only opaque items write depth. The state three's materials carried is in the item: blend (normal, additive,
 * opaque), cull (none, back, front: three's DoubleSide, FrontSide, BackSide), a polygon offset, and the far-plane depth for a far beam.
 *
 * Every GL call happens inside `draw`; `defineMesh`, `defineTexture` and `next` only touch CPU memory. A frame allocates nothing once the meshes and textures are uploaded.
 * Known differences from three's draw (README "World markers"): this runs after the alpha pass, so an opaque marker is no longer under an acgl2 translucent surface; textures are
 * RGBA8 filtered in gamma space (three's sRGB8 filters in linear light); no tone mapping.
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import type { LinkedProgram } from '../gl/ProgramSet.js';
import type { Executor, ExecPipeline } from '../draw/Executor.js';
import { TEX_UNIT_MARKER } from '../gl/Units.js';
import { SOFT_DECAL } from '../draw/Pipelines.js';
import { uniformOf } from '../gl/Locations.js';

/** Floats per vertex: position, normal, colour. */
const FLOATS = 9;
const STRIDE = FLOATS * 4;
/** The built-in camera-facing quad's mesh id (never a host id). */
export const MARKER_QUAD = -1;

export const MARKER_BLEND_NORMAL = 0;
export const MARKER_BLEND_ADDITIVE = 1;
export const MARKER_BLEND_OPAQUE = 2;
export const MARKER_SHADE_COLOR = 0;
export const MARKER_SHADE_MATCAP = 1;
export const MARKER_SHADE_SPRITE = 2;
/** Lambert (a viewport scene, `Viewport.markers`): vertex colour * tint * (hemisphere + the Frame block's sun) / PI, on a flat face normal taken from screen derivatives (so a mesh needs no normals and no winding). */
export const MARKER_SHADE_LIT = 3;
export const MARKER_CULL_NONE = 0;
export const MARKER_CULL_BACK = 1;
export const MARKER_CULL_FRONT = 2;
/** `MarkerItem.depth`: the depth test and write the item's blend gives (opaque writes, the others only test), the same plus a depth write for a blended item, or neither test nor write. */
export const MARKER_DEPTH_DEFAULT = 0;
export const MARKER_DEPTH_WRITE = 1;
export const MARKER_DEPTH_OFF = 2;
/** A texture left unused this many frames is freed on the GPU (its CPU source stays, so drawing it again re-uploads). */
export const MARKER_TEXTURE_IDLE_FRAMES = 600;

/** One item to draw. The pass hands out a reused object per `next()`: every field is reset to its default there. */
export interface MarkerItem {
  /** A `defineMesh` id, or MARKER_QUAD for the camera-facing quad (a label). */
  mesh: number;
  /** World position (the host's coordinates, f64) and the yaw about +Y in radians (three's `rotation.y`). */
  x: number; y: number; z: number; yaw: number;
  /** Scale per axis (a quad: x and y are the width and height in metres). Uniform for lit shades. */
  sx: number; sy: number; sz: number;
  /** Linear tint (a THREE.Color's r, g, b) and opacity. */
  r: number; g: number; b: number; a: number;
  /** MARKER_BLEND_*. */
  blend: number;
  /** MARKER_SHADE_*: colour (vertex colour * tint), matcap (`tex`), sprite (`tex`; needs MARKER_QUAD), lit (a flat Lambert face; see `setHemisphere`). */
  shade: number;
  /** A `defineTexture` id for the matcap and sprite shades. An unknown id draws nothing. */
  tex: number;
  /** MARKER_CULL_*. */
  cull: number;
  /** Draw at the far plane (a far beam). */
  far: boolean;
  /** MARKER_DEPTH_*: default = test always, write only when opaque (the markers' own rule); WRITE = a blended item that also writes depth; OFF = drawn over everything. */
  depth: number;
  /** The three material's polygon offset (factor, units), 0 and 0 for none. */
  offsetFactor: number; offsetUnits: number;
  /** three's `renderOrder`: blended items sort by it first. */
  order: number;
  /** Indices to draw (a mesh's drawRange); 0 = all. */
  count: number;
  /** Soft glow edges (shaders/softDepth.ts), while the frame has a depth snapshot live (`Acgl2.drawAlpha` / `drawMarkers`): 1 = the alpha fades where the item sinks into the opaque world (a soft particle); 3 = a ground DECAL: depth test off and the alpha follows a window around the surface (SOFT_DECAL, softDepth.ts), so a decal a little under or over the terrain fades instead of being cut on a line; 0 = the hard depth-tested edge. */
  soft: number;
}

function resetItem(it: MarkerItem): MarkerItem {
  it.mesh = MARKER_QUAD; it.x = it.y = it.z = it.yaw = 0; it.sx = it.sy = it.sz = 1;
  it.r = it.g = it.b = it.a = 1; it.blend = MARKER_BLEND_NORMAL; it.shade = MARKER_SHADE_COLOR; it.tex = -1; it.cull = MARKER_CULL_NONE;
  it.far = false; it.depth = MARKER_DEPTH_DEFAULT; it.offsetFactor = it.offsetUnits = 0; it.order = 0; it.count = 0; it.soft = 0;
  return it;
}

interface Mesh {
  verts: Float32Array;
  idx: Uint32Array;
  vao: WebGLVertexArrayObject | null;
  vbo: WebGLBuffer | null;
  ibo: WebGLBuffer | null;
  dirty: boolean;
  dynamic: boolean;
}

/** The pixels of a marker texture: a canvas or image (anything `texImage2D` takes), or raw RGBA8 bytes (tests). Straight (not premultiplied) alpha. */
export type MarkerTextureSource = TexImageSource | { width: number; height: number; data: Uint8Array };

interface Texture {
  source: MarkerTextureSource;
  gl: WebGLTexture | null;
  dirty: boolean;
  lastUsed: number;
}

export interface MarkerPassDeps {
  gl: WebGL2RenderingContext;
  cache: GlStateCache;
  executor: Executor;
  /** The linked `marker` program (replaced when the context is restored), or null while the programs are not linked. */
  program(): LinkedProgram | null;
  /** Bind the Frame block (the world's uniform buffers). */
  bindFrame(): void;
  /** The frame has a depth snapshot live (soft glow edges): an item with `soft` set fades against it. Absent: never. */
  softLive?(): boolean;
}

export interface MarkerStats {
  meshes: number;
  textures: number;
  /** Items the host queued for the last `draw`, and the draw calls it made. */
  items: number;
  draws: number;
  /** Mesh and texture uploads, cumulative. */
  meshUploads: number;
  textureUploads: number;
  /** Items skipped for a missing mesh or texture. */
  skipped: number;
}

export class MarkerPass {
  /** The host's word for this frame: true = `draw` draws the items; false = three.js still draws the markers. Set every frame the host adopts. */
  active = false;
  private readonly meshes = new Map<number, Mesh>();
  private readonly textures = new Map<number, Texture>();
  private readonly garbageMeshes: Mesh[] = [];
  private readonly garbageTextures: WebGLTexture[] = [];
  private items: MarkerItem[] = [];
  private count = 0;
  private order: number[] = [];
  private depth: number[] = [];
  private readonly vx = new Float32Array(3);
  private readonly vy = new Float32Array(3);
  private readonly vz = new Float32Array(3);
  private readonly pos = new Float32Array(4);
  private readonly scale = new Float32Array(4);
  private readonly tint = new Float32Array(4);
  private readonly mode = new Float32Array(4);
  private locProgram: WebGLProgram | null = null;
  private loc: Record<'pos' | 'scale' | 'tint' | 'mode' | 'vx' | 'vy' | 'vz' | 'litSky' | 'litGround', WebGLUniformLocation | null> = { pos: null, scale: null, tint: null, mode: null, vx: null, vy: null, vz: null, litSky: null, litGround: null };
  /** The lit shade's hemisphere light (linear radiance: colour * intensity), set by `setHemisphere`. Default: none. */
  private readonly litSky = new Float32Array(4);
  private readonly litGround = new Float32Array(4);
  private pipelines = new Map<number, ExecPipeline>();
  private viewKnown = false;
  private frameNo = 0;
  private uploads = 0;
  private texUploads = 0;
  private drawn = 0;
  private skipped = 0;
  private lastItems = 0;

  constructor(private readonly d: MarkerPassDeps) {
    this.meshes.set(MARKER_QUAD, {
      verts: new Float32Array([-0.5, 0, 0, 0, 0, 1, 1, 1, 1, 0.5, 0, 0, 0, 0, 1, 1, 1, 1, 0.5, 1, 0, 0, 0, 1, 1, 1, 1, -0.5, 1, 0, 0, 0, 1, 1, 1, 1]),
      idx: new Uint32Array([0, 2, 1, 0, 3, 2]), vao: null, vbo: null, ibo: null, dirty: true, dynamic: false,
    });
  }

  /** The frame's view (world to camera, f64, carrying the AC mirror): its rows are the eye axes the billboards and the matcap are built on (called from `Acgl2.beginFrame`). */
  beginFrame(view: ArrayLike<number> | undefined): void {
    this.frameNo++;
    this.viewKnown = view !== undefined;
    if (!view) return;
    // Column-major: row i is elements i, 4 + i, 8 + i.
    this.vx[0] = view[0]; this.vx[1] = view[4]; this.vx[2] = view[8];
    this.vy[0] = view[1]; this.vy[1] = view[5]; this.vy[2] = view[9];
    this.vz[0] = view[2]; this.vz[1] = view[6]; this.vz[2] = view[10];
  }

  /**
   * Define or replace mesh `id` (positions, normals and colours: float triples; indices: triangles wound for the unmirrored view). A mesh with no normals shades
   * flat-forward (matcap needs them), one with no colours is white. Copies everything. `dynamic` marks a buffer the host rewrites often. False = unusable data (nothing is kept).
   */
  defineMesh(id: number, positions: ArrayLike<number>, indices: ArrayLike<number>, normals?: ArrayLike<number> | null, colors?: ArrayLike<number> | null, dynamic = false): boolean {
    if (id === MARKER_QUAD) return false;
    const n = (positions.length / 3) | 0;
    if (n === 0 || indices.length === 0 || indices.length % 3 !== 0 || (normals && normals.length < n * 3) || (colors && colors.length < n * 3)) { this.removeMesh(id); return false; }
    const verts = new Float32Array(n * FLOATS);
    for (let i = 0, o = 0; i < n; i++, o += FLOATS) {
      const p = i * 3;
      verts[o] = positions[p]; verts[o + 1] = positions[p + 1]; verts[o + 2] = positions[p + 2];
      if (normals) { verts[o + 3] = normals[p]; verts[o + 4] = normals[p + 1]; verts[o + 5] = normals[p + 2]; } else verts[o + 5] = 1;
      if (colors) { verts[o + 6] = colors[p]; verts[o + 7] = colors[p + 1]; verts[o + 8] = colors[p + 2]; } else { verts[o + 6] = 1; verts[o + 7] = 1; verts[o + 8] = 1; }
    }
    const idx = new Uint32Array(indices.length);
    for (let i = 0; i < indices.length; i += 3) { idx[i] = indices[i]; idx[i + 1] = indices[i + 2]; idx[i + 2] = indices[i + 1]; }
    const m = this.meshes.get(id);
    if (m) { m.verts = verts; m.idx = idx; m.dirty = true; m.dynamic = dynamic; } else this.meshes.set(id, { verts, idx, vao: null, vbo: null, ibo: null, dirty: true, dynamic });
    return true;
  }

  removeMesh(id: number): boolean {
    if (id === MARKER_QUAD) return false;
    const m = this.meshes.get(id);
    if (!m) return false;
    this.meshes.delete(id);
    if (m.vao || m.vbo || m.ibo) this.garbageMeshes.push(m);
    return true;
  }

  hasMesh(id: number): boolean { return this.meshes.has(id); }
  hasTexture(id: number): boolean { return this.textures.has(id); }

  /** Define or replace texture `id`. The source is kept (not copied) for the next upload and for a lost context: do not draw into a canvas after handing it over. */
  defineTexture(id: number, source: MarkerTextureSource): boolean {
    const size = source as { width?: number; height?: number }; // a canvas, image or bitmap has them; a VideoFrame is not a supported source
    if (!((size.width ?? 0) > 0 && (size.height ?? 0) > 0)) { this.removeTexture(id); return false; }
    const t = this.textures.get(id);
    if (t) { t.source = source; t.dirty = true; } else this.textures.set(id, { source, gl: null, dirty: true, lastUsed: this.frameNo });
    return true;
  }

  removeTexture(id: number): boolean {
    const t = this.textures.get(id);
    if (!t) return false;
    this.textures.delete(id);
    if (t.gl) this.garbageTextures.push(t.gl);
    return true;
  }

  /** The lit shade's hemisphere light: `sky` for a face looking up, `ground` for one looking down (renderer +Y is up), each a linear colour already multiplied by its intensity. */
  setHemisphere(sky: readonly [number, number, number], ground: readonly [number, number, number]): void {
    this.litSky[0] = sky[0]; this.litSky[1] = sky[1]; this.litSky[2] = sky[2];
    this.litGround[0] = ground[0]; this.litGround[1] = ground[1]; this.litGround[2] = ground[2];
  }

  /** How many of this frame's queued items ask for the soft glow fade (the frame takes a depth snapshot only when some do or the alpha list can fade). */
  softItems(): number {
    let n = 0;
    for (let i = 0; i < this.count; i++) if (this.items[i].soft !== 0) n++;
    return n;
  }

  /** Start this frame's list (the host calls it once per frame it adopts, before the `next()` calls). */
  begin(): void { this.count = 0; }

  /** The next item of this frame, reset to its defaults: the host sets the fields it needs. */
  next(): MarkerItem {
    if (this.count === this.items.length) this.items.push(resetItem({} as MarkerItem));
    return resetItem(this.items[this.count++]);
  }

  get stats(): MarkerStats {
    return { meshes: this.meshes.size - 1, textures: this.textures.size, items: this.lastItems, draws: this.drawn, meshUploads: this.uploads, textureUploads: this.texUploads, skipped: this.skipped };
  }

  /** `Map.forEach` callbacks, made once (a per-frame closure or iterator is an allocation the pass promises not to make). */
  private readonly uploadIfDirty = (m: Mesh): void => { if (m.dirty) this.uploadMesh(m); };
  private readonly idleFree = (t: Texture): void => {
    if (t.gl && this.frameNo - t.lastUsed > MARKER_TEXTURE_IDLE_FRAMES) { this.garbageTextures.push(t.gl); t.gl = null; t.dirty = true; }
  };

  private freeMesh(m: Mesh): void {
    const gl = this.d.gl;
    if (m.vao) { this.d.cache.bindVertexArray(null); gl.deleteVertexArray(m.vao); }
    if (m.vbo) gl.deleteBuffer(m.vbo);
    if (m.ibo) gl.deleteBuffer(m.ibo);
    m.vao = m.vbo = m.ibo = null;
  }

  private uploadMesh(m: Mesh): void {
    const gl = this.d.gl, cache = this.d.cache;
    if (!m.vao) { m.vao = gl.createVertexArray(); m.vbo = gl.createBuffer(); m.ibo = gl.createBuffer(); }
    cache.bindVertexArray(m.vao);
    const usage = m.dynamic ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW;
    gl.bindBuffer(gl.ARRAY_BUFFER, m.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, m.verts, usage);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, STRIDE, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, STRIDE, 12);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 3, gl.FLOAT, false, STRIDE, 24);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, m.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, m.idx, usage);
    cache.note(9);
    m.dirty = false;
    this.uploads++;
  }

  private uploadTexture(t: Texture): void {
    const gl = this.d.gl, cache = this.d.cache;
    if (!t.gl) t.gl = gl.createTexture();
    cache.bindTexture2D(TEX_UNIT_MARKER, t.gl);
    // Three leaves pixel-store state behind: set what an upload depends on.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    const s = t.source;
    if ('data' in s) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, s.width, s.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, s.data);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, s);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    cache.note(8);
    t.dirty = false;
    this.texUploads++;
  }

  /** Distinct polygon offsets seen, flat (factor, units) pairs: slot 0 is none, slot k is the pair at 2 * (k - 1). Few exist (Patrol's), so a linear scan; no allocation once a pair is known. */
  private readonly offsets: number[] = [];
  private offsetSlot(want: boolean, factor: number, units: number): number {
    if (!want) return 0;
    const o = this.offsets;
    for (let i = 0; i < o.length; i += 2) if (o[i] === factor && o[i + 1] === units) return (i >> 1) + 1;
    o.push(factor, units);
    return o.length >> 1;
  }

  /** The pipeline for a blend, cull and polygon offset (built once per combination; `applyPipeline` sets every state it names). */
  private pipelineFor(it: MarkerItem, prog: LinkedProgram, soft: number): ExecPipeline {
    const gl = this.d.gl;
    const wantOffset = it.offsetFactor !== 0 || it.offsetUnits !== 0;
    // A decal (soft 3) draws with the depth test OFF: the shader's depth window decides what shows, so the terrain in front of it fades the decal instead of cutting it on a line.
    const depthMode = soft === SOFT_DECAL ? MARKER_DEPTH_OFF : it.depth;
    const key = it.blend | (it.cull << 2) | (depthMode << 4) | (this.offsetSlot(wantOffset, it.offsetFactor, it.offsetUnits) << 6) | (soft << 24);
    let p = this.pipelines.get(key);
    if (!p) {
      p = {
        program: prog, depthTest: depthMode !== MARKER_DEPTH_OFF, depthWrite: depthMode === MARKER_DEPTH_WRITE || (depthMode === MARKER_DEPTH_DEFAULT && it.blend === MARKER_BLEND_OPAQUE), depthFunc: gl.LESS, cullBack: it.cull !== MARKER_CULL_NONE, colorWrite: true, pass: 0,
        blend: it.blend === MARKER_BLEND_OPAQUE ? null
          : it.blend === MARKER_BLEND_ADDITIVE ? { src: gl.SRC_ALPHA, dst: gl.ONE, srcA: gl.ONE, dstA: gl.ONE }
            : { src: gl.SRC_ALPHA, dst: gl.ONE_MINUS_SRC_ALPHA, srcA: gl.ONE, dstA: gl.ONE_MINUS_SRC_ALPHA },
        polygonOffset: wantOffset ? { factor: it.offsetFactor, units: it.offsetUnits } : undefined,
        soft,
      };
      this.pipelines.set(key, p);
    }
    return p;
  }

  /** Whether item `a` draws before item `b`: opaque first, then by renderOrder, then far to near (`depth` is the squared camera distance). */
  private earlier(a: number, b: number): boolean {
    const ia = this.items[a], ib = this.items[b];
    const oa = ia.blend === MARKER_BLEND_OPAQUE ? 0 : 1, ob = ib.blend === MARKER_BLEND_OPAQUE ? 0 : 1;
    if (oa !== ob) return oa < ob;
    if (oa === 0) return false; // opaque: draw order does not matter, keep the host's
    if (ia.order !== ib.order) return ia.order < ib.order;
    return this.depth[a] > this.depth[b];
  }

  /**
   * Draw the queued items (after the world's alpha list, inside the host's reset bracket). `cam` is the frame's camera position (f64). Returns the draw calls made.
   * Frees queued GPU objects and uploads dirty meshes and textures first, whether or not the pass is active, so no GL object outlives its record.
   */
  draw(cam: Float64Array): number {
    const gl = this.d.gl, cache = this.d.cache;
    for (let i = this.garbageMeshes.length - 1; i >= 0; i--) this.freeMesh(this.garbageMeshes.pop()!);
    for (let i = this.garbageTextures.length - 1; i >= 0; i--) { gl.deleteTexture(this.garbageTextures.pop()!); cache.note(); }
    // Free the pictures nobody has drawn for a long while (the CPU sources stay), also while the pass is idle (the last marker gone must not keep its textures resident).
    if ((this.frameNo & 63) === 0) this.textures.forEach(this.idleFree);
    this.drawn = 0; this.skipped = 0; this.lastItems = 0;
    if (!this.active || this.count === 0 || !this.viewKnown) { this.count = 0; return 0; }
    const prog = this.d.program();
    if (!prog) { this.count = 0; return 0; }
    this.lastItems = this.count;
    if (this.locProgram !== prog.handle) {
      this.locProgram = prog.handle;
      const L = this.loc;
      for (const k of ['pos', 'scale', 'tint', 'mode', 'vx', 'vy', 'vz', 'litSky', 'litGround'] as const) L[k] = uniformOf(gl, prog.handle, `u_${k}`);
      this.pipelines.clear();
    }
    // The draw order: opaque first (any order), then blended by renderOrder and far to near (three's transparent list).
    const n = this.count;
    const order = this.order, depth = this.depth;
    for (let i = 0; i < n; i++) {
      const it = this.items[i];
      order[i] = i;
      const dx = it.x - cam[0], dy = it.y - cam[1], dz = it.z - cam[2];
      depth[i] = dx * dx + dy * dy + dz * dz;
    }
    for (let i = 1; i < n; i++) { // a stable insertion sort: a frame holds a few dozen items
      const v = order[i];
      let j = i - 1;
      while (j >= 0 && this.earlier(v, order[j])) { order[j + 1] = order[j]; j--; }
      order[j + 1] = v;
    }
    this.meshes.forEach(this.uploadIfDirty);
    this.d.bindFrame();
    const L = this.loc;
    cache.useProgram(prog.handle); // the per-frame uniforms below belong to this program
    cache.uniform3fv(L.vx, this.vx); cache.uniform3fv(L.vy, this.vy); cache.uniform3fv(L.vz, this.vz);
    cache.uniform4fv(L.litSky, this.litSky); cache.uniform4fv(L.litGround, this.litGround);
    const softOn = this.d.softLive?.() === true;
    let boundTex: WebGLTexture | null = null;
    let lastPipe: ExecPipeline | null = null;
    for (let k = 0; k < n; k++) {
      const it = this.items[order[k]];
      const mesh = this.meshes.get(it.mesh);
      if (!mesh || !mesh.vao) { this.skipped++; continue; }
      let tex: WebGLTexture | null = null;
      if (it.shade === MARKER_SHADE_MATCAP || it.shade === MARKER_SHADE_SPRITE) { // COLOR and LIT shade from the item alone
        const t = this.textures.get(it.tex);
        if (!t) { this.skipped++; continue; }
        t.lastUsed = this.frameNo;
        if (t.dirty || !t.gl) this.uploadTexture(t);
        tex = t.gl;
      }
      // The fade runs only while the frame has a depth snapshot live; without one (the effect off, or the blit refused) an item that asked draws as it always did: depth-tested, hard edge.
      const soft = softOn ? it.soft : 0;
      const pipe = this.pipelineFor(it, prog, soft);
      if (pipe !== lastPipe) {
        this.d.executor.applyPipeline(pipe);
        if (it.cull === MARKER_CULL_FRONT) cache.cullFace(gl.FRONT);
        lastPipe = pipe;
      }
      if (tex !== null && tex !== boundTex) { cache.bindTexture2D(TEX_UNIT_MARKER, tex); boundTex = tex; }
      this.pos[0] = it.x - cam[0]; this.pos[1] = it.y - cam[1]; this.pos[2] = it.z - cam[2]; this.pos[3] = it.yaw;
      this.scale[0] = it.sx; this.scale[1] = it.sy; this.scale[2] = it.sz; this.scale[3] = 0;
      this.tint[0] = it.r; this.tint[1] = it.g; this.tint[2] = it.b; this.tint[3] = it.a;
      this.mode[0] = it.shade; this.mode[1] = it.far ? 1 : 0; this.mode[2] = 0; this.mode[3] = 0;
      cache.uniform4fv(L.pos, this.pos); cache.uniform4fv(L.scale, this.scale); cache.uniform4fv(L.tint, this.tint); cache.uniform4fv(L.mode, this.mode);
      cache.bindVertexArray(mesh.vao);
      const total = mesh.idx.length;
      const cnt = it.count > 0 && it.count < total ? it.count - (it.count % 3) : total;
      if (cnt > 0) { cache.drawElements(gl.TRIANGLES, cnt, gl.UNSIGNED_INT, 0); this.drawn++; }
    }
    this.count = 0;
    return this.drawn;
  }

  /** The context was lost and restored: every GPU object is gone; the CPU copies re-upload on the next `draw`. */
  contextLost(): void {
    this.garbageMeshes.length = 0; this.garbageTextures.length = 0;
    for (const m of this.meshes.values()) { m.vao = m.vbo = m.ibo = null; m.dirty = true; }
    for (const t of this.textures.values()) { t.gl = null; t.dirty = true; }
    this.locProgram = null; this.pipelines.clear();
  }

  dispose(): void {
    const gl = this.d.gl;
    for (const m of this.meshes.values()) this.freeMesh(m);
    for (const m of this.garbageMeshes) this.freeMesh(m);
    for (const t of this.textures.values()) if (t.gl) gl.deleteTexture(t.gl);
    for (const g of this.garbageTextures) gl.deleteTexture(g);
    this.meshes.clear(); this.textures.clear(); this.garbageMeshes.length = 0; this.garbageTextures.length = 0;
    this.count = 0;
  }
}
