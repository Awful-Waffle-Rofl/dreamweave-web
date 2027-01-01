/**
 * Falling rain drops, the roof cover: a small depth map of what stands between the sky and the ground near the camera, seen from above along the rain's slant. The `rain` vertex shader reads it once per
 * drop (shaders/rain.ts `rainCovered`) and drops the streak when something is above its head.
 *
 * The map is a shear. With `kx = windX / fall` and `kz = windZ / fall`, a point (x, y, z) lands at `u = x + kx * (y - yr)`, `v = z + kz * (y - yr)`, so every point of one drop path lands on one texel,
 * and the depth is the height (0 at the top of the range, 1 at its bottom): LESS keeps the highest thing. Its centre (cu, cv) and reference height yr are the camera snapped to RAIN_COVER_STEP_M, a whole
 * number of texels, so a texel never moves in the world; each of the three keeps its drawn value until the camera is RAIN_COVER_HOLD_M past the step line. Both matrices are worked out in doubles from differences, so no absolute world coordinate reaches float32.
 *
 * The casters are the static parts of 1 m and more (PartCaster.ts far cascade) that are neither scenery nor in the dynamic band, drawn with the sun shadow's caster program: the owner (`Acgl2`) does the
 * uploads and the draw; this class holds the map, the list and the transforms. Nothing allocates per frame once the list has its working size and the map exists.
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import { uniformOf } from '../gl/Locations.js';
import { linkInFlight } from '../gl/LinkQueue.js';
import { RAIN_COVER_UNIT } from '../gl/Units.js';
import { Frustum, sphereVisibleIn } from '../world/Frustum.js';
import { CASCADE_FAR, SURF_CLIP, SURF_NO_CAST } from '../world/PartCaster.js';
import { PART_SCENERY } from '../world/PartFlags.js';
import type { World } from '../world/World.js';
import { REC_INTS } from '../draw/Executor.js';
import { PIPE_SHADOW, PIPE_SHADOW_CLIP } from '../draw/Pipelines.js';
import { RAIN_COVER_DOWN_M, RAIN_COVER_HOLD_M, RAIN_COVER_MIN_MS, RAIN_COVER_SIDE_M, RAIN_COVER_STEP_M, RAIN_COVER_TEXELS, RAIN_COVER_UP_M } from './contract.js';

const IDENTITY = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
/** The cells of `RainCover.map` (and the first five of `want`). */
const CU = 0, CV = 1, YR = 2, KX = 3, KZ = 4, DRAWN_AT = 5;
const RANGE_M = RAIN_COVER_UP_M + RAIN_COVER_DOWN_M;
/** How far the camera may be from a drawn map's centre (or reference height) on an axis before that axis is snapped again. */
const HOLD_M = RAIN_COVER_STEP_M / 2 + RAIN_COVER_HOLD_M;

export class RainCover {
  /** The frame's clock in seconds (NaN: there is none), written by the owner before `stale`. */
  readonly at = new Float64Array(1);
  list = new Int32Array(REC_INTS * 256);
  count = 0;
  /** `records` of the last redraw, `draws` the redraws so far. */
  readonly stats = { records: 0, draws: 0 };
  /** The map holds a finished drawing. */
  drawn = false;
  /** The map cannot be had on this context: no GL call is made to find that out again. Never set by a context that is already lost. */
  dead = false;
  private tex: WebGLTexture | null = null;
  private fb: WebGLFramebuffer | null = null;
  private lightLoc: WebGLUniformLocation | null = null;
  private lightLocFor: WebGLProgram | null = null;
  /** The drawn map: centre u and v, reference height, shear x and z, and the clock it was drawn at. */
  private readonly map = new Float64Array(6);
  private readonly want = new Float64Array(5);
  private drawnRevision = 0;
  private readonly world = new Float64Array(16);
  private readonly rel = new Float32Array(16);
  private readonly frustum = new Frustum();
  private readonly ball = new Float64Array(4);

  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache) {}

  get texture(): WebGLTexture | null { return this.tex; }

  /** Make the map on the first call. False when there is none: with `dead` set it never will be, without it (a program link in flight, a lost context) a later frame asks again. */
  ensureMap(): boolean {
    if (this.tex !== null) return true;
    const gl = this.gl;
    if (this.dead || linkInFlight(gl)) return false; // a framebuffer status is asked of the context
    const t = gl.createTexture(), fb = gl.createFramebuffer();
    let ok = false;
    if (t && fb) {
      this.cache.bindTexture2D(RAIN_COVER_UNIT, t);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT16, RAIN_COVER_TEXELS, RAIN_COVER_TEXELS);
      // Read with texelFetch and no compare; the default minification filter wants mip levels, which would leave the texture incomplete.
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.cache.bindDrawFramebuffer(fb);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, t, 0);
      gl.drawBuffers([gl.NONE]);
      // readBuffer acts on the READ binding (as in ShadowPass.allocMap).
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
      gl.readBuffer(gl.NONE);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      ok = gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      this.cache.note(10);
    }
    if (!ok) {
      this.cache.bindTexture2D(RAIN_COVER_UNIT, null);
      this.cache.bindDrawFramebuffer(null); // the cache must not name a deleted framebuffer
      if (fb) gl.deleteFramebuffer(fb);
      if (t) gl.deleteTexture(t);
      this.dead = !gl.isContextLost?.(); // a context lost before its event arrives refuses everything: not the map's fault
      return false;
    }
    this.tex = t; this.fb = fb;
    return true;
  }

  /**
   * Whether the map must be drawn again for this frame. `vel` is the drops' velocity (falling: vel[1] < 0), `revision` the world's `coverRevision`, `every` draws each frame.
   * A move of the camera's step or of the slant draws at once; a change of the static parts alone waits until RAIN_COVER_MIN_MS after the last drawing.
   */
  stale(revision: number, vel: Float64Array, cam: Float64Array, every: boolean): boolean {
    const w = this.want, m = this.map, fall = -vel[1]!;
    // Each axis on its own: the drawn value while the camera is near it, else the camera snapped.
    const du = cam[0]! - m[CU]!, dv = cam[2]! - m[CV]!, dy = cam[1]! - m[YR]!, drawn = this.drawn;
    w[CU] = drawn && du <= HOLD_M && du >= -HOLD_M ? m[CU]! : Math.round(cam[0]! / RAIN_COVER_STEP_M) * RAIN_COVER_STEP_M;
    w[CV] = drawn && dv <= HOLD_M && dv >= -HOLD_M ? m[CV]! : Math.round(cam[2]! / RAIN_COVER_STEP_M) * RAIN_COVER_STEP_M;
    w[YR] = drawn && dy <= HOLD_M && dy >= -HOLD_M ? m[YR]! : Math.round(cam[1]! / RAIN_COVER_STEP_M) * RAIN_COVER_STEP_M;
    w[KX] = vel[0]! / fall;
    w[KZ] = vel[2]! / fall;
    if (!this.drawn || every) return true;
    for (let k = 0; k < 5; k++) if (w[k] !== m[k]) return true;
    if (revision === this.drawnRevision) return false;
    const since = this.at[0]! - m[DRAWN_AT]!;
    return !(since >= 0 && since * 1000 < RAIN_COVER_MIN_MS); // no clock, or one that wrapped: draw
  }

  /** Take `stale`'s centre and slant, work out the matrices and list the casters: opaque batches first, then the clip ones. */
  build(w: World, cam: Float64Array): void {
    const m = this.map;
    for (let k = 0; k < 5; k++) m[k] = this.want[k]!;
    m[DRAWN_AT] = this.at[0]!;
    this.drawnRevision = w.coverRevision;
    const kx = m[KX]!, kz = m[KZ]!, half = RAIN_COVER_SIDE_M / 2;
    // world -> clip: x = (u - cu) / half, y = (v - cv) / half, z = -1 at the top of the range and 1 at its bottom.
    const a = this.world;
    a.fill(0);
    a[0] = 1 / half;
    a[4] = kx / half; a[5] = kz / half; a[6] = -2 / RANGE_M;
    a[9] = 1 / half;
    a[12] = (-kx * m[YR]! - m[CU]!) / half; a[13] = (-kz * m[YR]! - m[CV]!) / half; a[14] = (2 * (m[YR]! + RAIN_COVER_UP_M)) / RANGE_M - 1; a[15] = 1;
    this.frustum.setFromViewProj(IDENTITY, a);
    const r = this.rel;
    for (let k = 0; k < 12; k++) r[k] = a[k]!;
    r[12] = (cam[0]! - m[CU]! + kx * (cam[1]! - m[YR]!)) / half;
    r[13] = (cam[2]! - m[CV]! + kz * (cam[1]! - m[YR]!)) / half;
    r[14] = (2 * (m[YR]! + RAIN_COVER_UP_M - cam[1]!)) / RANGE_M - 1;
    r[15] = 1;
    this.count = 0;
    const store = w.store, batches = store.batches, chains = store.chains, meshes = store.meshes, caster = store.batchCaster;
    if (!caster) { this.stats.records = 0; return; }
    const cur = w.casters, ball = this.ball, band = w.dynCap, flags = w.flags;
    for (let pass = 0; pass < 2; pass++) {
      cur.begin(CASCADE_FAR);
      for (let i = cur.next(); i >= 0; i = cur.next()) {
        if (i < band || (flags[i]! & PART_SCENERY) !== 0) continue; // server objects and creatures; trees let the rain through
        ball[0] = w.cx[i]!; ball[1] = w.cy[i]!; ball[2] = w.cz[i]!; ball[3] = w.rad[i]!;
        if (!sphereVisibleIn(this.frustum, ball)) continue;
        const ch = chains[w.chainOf[i]!]!;
        const mi = ch.levelMesh.length > 0 && ch.levelMesh[0]! >= 0 ? ch.levelMesh[0]! : ch.boundsMesh;
        const mesh = mi >= 0 ? meshes[mi] : undefined;
        if (!mesh) continue;
        for (let row = mesh.batchStart; row < mesh.batchEnd; row++) {
          const cls = caster.call(store, row);
          if (cls === SURF_NO_CAST || (cls === SURF_CLIP) !== (pass === 1)) continue;
          this.push(pass === 1 ? PIPE_SHADOW_CLIP : PIPE_SHADOW, pass === 1 ? batches.bucket[row]! : -1, i, batches.slot[row]!, batches.first[row]!, batches.count[row]!);
        }
      }
    }
    this.stats.records = this.count;
  }

  private push(pipeline: number, bucket: number, part: number, slot: number, first: number, count: number): void {
    const o = this.count * REC_INTS;
    if (o + REC_INTS > this.list.length) { const g = new Int32Array(this.list.length * 2); g.set(this.list); this.list = g; }
    const l = this.list;
    l[o] = pipeline; l[o + 1] = bucket; l[o + 2] = part; l[o + 3] = slot; l[o + 4] = first; l[o + 5] = count;
    this.count++;
  }

  /** Bind the map's framebuffer and clear it. */
  clear(): void {
    const gl = this.gl, cache = this.cache;
    cache.bindDrawFramebuffer(this.fb);
    cache.viewport(0, 0, RAIN_COVER_TEXELS, RAIN_COVER_TEXELS);
    cache.setScissorTest(false);
    cache.depthMask(true);
    gl.clearDepth(1);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    cache.note(2);
  }

  /** Set `u_lightVP` of the caster program the list draws with (the sun shadow shares it and sets its own before each of its draws). */
  applyLight(program: WebGLProgram): void {
    if (this.lightLocFor !== program) { this.lightLoc = uniformOf(this.gl, program, 'u_lightVP'); this.lightLocFor = program; }
    this.cache.useProgram(program);
    this.gl.uniformMatrix4fv(this.lightLoc, false, this.rel);
    this.cache.note(2);
  }

  /** The list of `build` is in the map. */
  commit(): void { this.drawn = true; this.stats.draws++; }

  /** The drops' side of the drawn map, rebuilt every frame: `at` = what to add to a camera-relative sheared coordinate (x, y) and the depth at the camera's height, `shear` = kx, kz, on. */
  receiver(cam: Float64Array, at: Float32Array, shear: Float32Array): void {
    const m = this.map, kx = m[KX]!, kz = m[KZ]!, dy = cam[1]! - m[YR]!;
    at[0] = (cam[0]! - m[CU]! + kx * dy) / RAIN_COVER_SIDE_M + 0.5;
    at[1] = (cam[2]! - m[CV]! + kz * dy) / RAIN_COVER_SIDE_M + 0.5;
    at[2] = (RAIN_COVER_UP_M - dy) / RANGE_M;
    shear[0] = kx; shear[1] = kz; shear[2] = 1;
  }

  /** Delete the map (its texture is taken off the shared unit first). A lost context needs no call: drop the object. */
  release(): void {
    if (this.tex !== null) this.cache.bindTexture2D(RAIN_COVER_UNIT, null);
    if (this.fb) this.gl.deleteFramebuffer(this.fb);
    if (this.tex) this.gl.deleteTexture(this.tex);
    this.tex = null; this.fb = null; this.drawn = false; this.lightLocFor = null;
  }
}
