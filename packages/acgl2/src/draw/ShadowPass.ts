/**
 * The sun-shadow near cascade: its depth map, the casters drawn into it and the receiver state (M6; the host turns it on per frame, nothing here runs without it).
 *
 * acgl2 OWNS the map: a DEPTH_COMPONENT24 texture and its depth-only framebuffer, allocated by the first `drawCasters` and reallocated when the host's size changes. The host fits
 * the cascade (it says WHERE the map sits: packages/world-geom/src/shadowFit.ts) and hands, per frame,
 *  - `drawCasters`: the map's size and the world -> map matrix (world to [0,1]^3, depth included). The map is cleared, then the casters of `world.casters` (PartCaster.ts, NEAR
 *    cascade) that touch the light's box are drawn into it depth-only;
 *  - `setReceiver`: the same matrix, the sun direction, the strength, the normal offset (m) and the depth bias, which the `land` and `mesh` programs sample (shaders/shadow.ts)
 *    against the map. The receiver state is program uniforms, not a uniform block. `texture` is an override for a caller that drew into a map of its own (the GL smoke).
 *
 * Nothing allocates per frame once the record list has reached its working size and the map exists.
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import type { LinkedProgram, ProgramSet } from '../gl/ProgramSet.js';
import { TEX_UNIT_SHADOW } from '../gl/Units.js';
import { Frustum } from '../world/Frustum.js';
import { CASCADE_NEAR, SURF_CLIP, SURF_NO_CAST } from '../world/PartCaster.js';
import type { World } from '../world/World.js';
import { REC_INTS } from './Executor.js';
import type { FrameInput } from '../index.js';
import { SHADOW_CASTER_IN_M, SHADOW_CASTER_OUT_M, SHADOW_COVER_MIN_SUN_Y, SHADOW_COVER_SLACK_M, SHADOW_COVER_TERMS, shadowCoverPrepare, shadowWholeIn } from './ShadowCoverage.js';
import { PIPE_SHADOW, PIPE_SHADOW_CLIP } from './Pipelines.js';
import { uniformOf } from '../gl/Locations.js';
import { linkInFlight } from '../gl/LinkQueue.js';

export interface ShadowReceiverInput {
  /** Override: a depth texture the caller drew into itself (compare mode left to the sampler object this class binds). Absent: the map `drawCasters` filled. */
  texture?: WebGLTexture;
  /** World -> map [0,1]^3, column-major f64 (the host's fit). */
  map: ArrayLike<number>;
  /** Unit vector toward the sun, world space (the cascade's own sun). */
  sun: ArrayLike<number>;
  strength: number;
  /** Normal offset in metres and depth bias in map depth units (the fit's constants times the cascade's texel and depth range). */
  offset: number;
  bias: number;
  /** The soft filter's tent half width in texels (0 or absent: one hardware tap) and the largest receiver slope its plane bias follows (map depth per texel). */
  soft?: number;
  slope?: number;
}

/**
 * `excluded`: caster parts left out because their OBJECT's shadow does not fit the map whole (whole-object mode), or, in the character-anchored mode, because the object is past the caster band of the character;
 * `offScreen`: (anchored mode) in the band but neither the object nor its shadow meets the camera frustum; `inBox` counts the ones drawn.
 */
export interface ShadowStats { casters: number; inBox: number; records: number; clipRecords: number; recordsGrown: number; excluded: number; offScreen: number }

/**
 * The programs that sample the shadow map (the land and mesh fragment shaders; `mesh` is also built in a multi-draw variant, which keeps its own name). `landWater` and `landWater2` are `land` with the Enhanced water
 * terms: with the water effect on (the High tier) one of them draws the WHOLE terrain in place of `land` (Acgl2.waterSwapIn), so they must receive too, or the ground has no shadow at all.
 */
const RECEIVER_PROGRAMS: readonly string[] = ['land', 'landWater', 'landWater2', 'mesh', 'meshMulti', 'meshFade', 'meshMultiFade', 'meshSway', 'meshMultiSway', 'meshFadeSway', 'meshMultiFadeSway']; // the variants of `mesh` receive too: a fading or swaying part keeps its shadow (`cellFade` has no shadow include)

/** The side the map falls back to when the wanted one cannot be had. */
export const SHADOW_FALLBACK_SIDE = 2048;

const IDENTITY = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** A program's receiver uniform locations (null where it has none), and the epoch and on/off state its receiver was last written with. */
interface ProgramLocs { mat: WebGLUniformLocation | null; a: WebGLUniformLocation | null; b: WebGLUniformLocation | null | undefined; program: WebGLProgram; sun: WebGLUniformLocation | null; epoch: number; on: boolean }

export class ShadowPass {
  list = new Int32Array(REC_INTS * 2048);
  count = 0;
  readonly stats: ShadowStats = { casters: 0, inBox: 0, records: 0, clipRecords: 0, recordsGrown: 0, excluded: 0, offScreen: 0 };
  private readonly frustum = new Frustum();
  private readonly lightVP = new Float64Array(16);
  private readonly rel = new Float32Array(16);
  /** The map's whole-object terms (`shadowCoverPrepare`), filled once per `build`. */
  private readonly cover = new Float64Array(SHADOW_COVER_TERMS);
  /** The camera's frustum, for the character-anchored caster rule. */
  private readonly camFrustum = new Frustum();
  /** The unit direction toward the sun (x, y, z) and the character (x, y, z), read once per anchored `build`: typed storage so no double crosses a call. */
  private readonly sunDir = new Float64Array(3);
  /**
   * The character-anchored caster band, per decision row (`World.objRow`): 1 = the object is in (within `SHADOW_CASTER_IN_M` of the character, or within `SHADOW_CASTER_OUT_M` and was in last time); `shGen` is the row's
   * `partGen` when that was written, so a row reused by another object starts out (a row freed and re-made has a new generation).
   */
  private shIn = new Uint8Array(0);
  private shGen = new Uint32Array(0);
  private readonly recvMat = new Float32Array(16);
  private readonly recvA = new Float32Array(4);
  private readonly recvSun = new Float32Array(3);
  private readonly recvB = new Float32Array(2);
  private placeholder: WebGLTexture | null = null;
  private sampler: WebGLSampler | null = null;
  /** The near cascade's map (a depth texture and the depth-only framebuffer it is attached to), or null before the first `ensureMap`. */
  private mapTex: WebGLTexture | null = null;
  private mapFb: WebGLFramebuffer | null = null;
  private mapSide = 0;
  /** The GPU's largest texture side (read at the first `ensureMap`; 0 before it). */
  private maxSide = 0;
  /** The side the map was capped to after a limit or a failed framebuffer (0 = no cap), and whether even that failed (no map is tried again). */
  private cap = 0;
  private dead = false;
  /** Per program: the receiver uniform locations, and the epoch (-1: never) and the on/off state its receiver was last written with. Keyed weakly, so a deleted program's record goes with it. */
  private locs = new WeakMap<WebGLProgram, ProgramLocs>();
  private lightLoc: WebGLUniformLocation | null = null;
  private lightLocFor: WebGLProgram | null = null;
  /** V5: the lazily compiled foliage-sway set (Acgl2.swayProgramsReady), set only while the sway is the program in use: its `shadowSway` is then the caster, and its mesh variants receive. */
  private swayPrograms: ProgramSet | null = null;
  private on = false;
  private applied = -1;
  /** V4: the lazily compiled fade variants (Acgl2.fadeProgramsReady) live in their own set; the receiver state must reach them too. */
  private fadePrograms: ProgramSet | null = null;
  /** The Enhanced water's land variants live in their own sets (Acgl2.waterFrame); set only while linked, so the receiver state reaches `landWater` / `landWater2` whenever one draws the terrain. */
  private waterPrograms: ProgramSet | null = null;
  private water2Programs: ProgramSet | null = null;
  private tex: WebGLTexture | null = null;
  private readonly offA = new Float32Array(4);

  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache, private readonly programs: ProgramSet) {
    this.makeObjects();
  }

  private makeObjects(): void {
    const gl = this.gl;
    const t = gl.createTexture()!;
    this.cache.bindTexture2D(TEX_UNIT_SHADOW, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, 1, 1);
    const s = gl.createSampler()!;
    gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(s, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    gl.samplerParameteri(s, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
    gl.bindSampler(TEX_UNIT_SHADOW, s);
    this.placeholder = t; this.sampler = s;
    this.gl.bindSampler(TEX_UNIT_SHADOW, null);
    this.cache.note(10);
  }

  /** The near map's side in texels (0 before the first `ensureMap`). */
  get mapSize(): number { return this.mapSide; }
  /** The map's framebuffer (depth attachment only), or null before the first `ensureMap`. */
  get mapFramebuffer(): WebGLFramebuffer | null { return this.mapFb; }
  /** The map's depth texture, or null before the first `ensureMap`. */
  get mapTexture(): WebGLTexture | null { return this.mapTex; }

  /**
   * Make sure the map exists, at `size` x `size` or, when this GPU cannot give that, at the fallback side (`SHADOW_FALLBACK_SIDE`, or the largest it can). Two limits are latched, so a failing size is never retried:
   * a side above MAX_TEXTURE_SIZE, and a framebuffer that is not complete at a side (the cap drops to the fallback side for good, and `sizeCap` tells the host so its fit follows). False only when even the fallback
   * cannot be had (then `dead` is latched too: no GL call is made again until the pass is rebuilt). Leaves the new framebuffer as the cache's draw framebuffer.
   */
  ensureMap(size: number): boolean {
    if (!(size >= 1) || !Number.isFinite(size) || this.dead) return false;
    // Making the map asks the context (a limit, a framebuffer status): with a link in flight only a map already of this size is used.
    if (linkInFlight(this.gl) && !(this.mapTex !== null && this.mapSide === Math.floor(size))) return false;
    if (this.maxSide === 0) this.maxSide = (this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) as number) | 0;
    let side = Math.floor(size);
    if (this.cap > 0 && side > this.cap) side = this.cap;
    if (side > this.maxSide) { this.cap = Math.min(SHADOW_FALLBACK_SIDE, this.maxSide); side = this.cap; }
    if (side < 1) { this.dead = true; return false; }
    if (this.mapTex !== null && this.mapFb !== null && this.mapSide === side) return true;
    this.freeMap();
    if (this.allocMap(side)) return true;
    if (side > SHADOW_FALLBACK_SIDE) { // the framebuffer is not complete at this side: latch the fallback and try it once
      this.cap = SHADOW_FALLBACK_SIDE;
      if (this.allocMap(this.cap)) return true;
    }
    this.dead = true; // not even the fallback: no shadow, and no GL call every frame to find out again
    return false;
  }

  /** The side the pass fell back to (0 = it never had to): the host's fit follows it (`ShadowRecord.sizeCap`). */
  get sizeCap(): number { return this.cap; }

  private allocMap(side: number): boolean {
    const gl = this.gl;
    const t = gl.createTexture(), fb = gl.createFramebuffer();
    if (!t || !fb) { if (t) gl.deleteTexture(t); if (fb) gl.deleteFramebuffer(fb); return false; }
    this.cache.bindTexture2D(TEX_UNIT_SHADOW, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, side, side);
    this.cache.bindDrawFramebuffer(fb);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, t, 0);
    gl.drawBuffers([gl.NONE]);
    // readBuffer acts on the READ binding: point it at the map's framebuffer for the call, then back to the default (leaving the default framebuffer's read buffer at NONE would make every later readPixels return zeros).
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
    gl.readBuffer(gl.NONE);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    const ok = gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    this.cache.note(6);
    if (!ok) { this.cache.bindTexture2D(TEX_UNIT_SHADOW, this.placeholder); gl.deleteFramebuffer(fb); gl.deleteTexture(t); return false; }
    this.mapTex = t; this.mapFb = fb; this.mapSide = side;
    return true;
  }

  /** Free the map (its texture is taken off the shadow unit first, so the cache never names a deleted object; `dispose` skips that: the context may be a new one). */
  freeMap(rebind = true): void {
    if (this.mapTex === null && this.mapFb === null) { this.mapSide = 0; return; }
    const gl = this.gl;
    if (rebind) this.cache.bindTexture2D(TEX_UNIT_SHADOW, this.placeholder);
    if (this.mapFb) gl.deleteFramebuffer(this.mapFb);
    if (this.mapTex) gl.deleteTexture(this.mapTex);
    if (this.tex === this.mapTex) this.tex = null;
    this.mapTex = null; this.mapFb = null; this.mapSide = 0;
    this.cache.note(1);
  }

  /** A new frame: no receiver until `setReceiver` says otherwise (a frame the host does not set one for samples nothing). */
  beginFrame(): void { this.on = false; }

  private bindUnit(tex: WebGLTexture | null): void {
    this.cache.bindTexture2D(TEX_UNIT_SHADOW, tex ?? this.placeholder);
    this.gl.bindSampler(TEX_UNIT_SHADOW, this.sampler);
    this.cache.note(1);
  }

  private locsOf(p: LinkedProgram): ProgramLocs {
    let l = this.locs.get(p.handle);
    if (!l) {
      const gl = this.gl;
      l = { mat: uniformOf(gl, p.handle, 'u_shMat'), a: uniformOf(gl, p.handle, 'u_shA'), b: undefined, program: p.handle, sun: uniformOf(gl, p.handle, 'u_shSun'), epoch: -1, on: false };
      this.locs.set(p.handle, l);
      this.cache.note(3); // the three getUniformLocation calls (u_shB is asked for at the first write that turns the receiver on)
    }
    return l;
  }

  /**
   * The receiver of this frame's world draws (`r` null = none). `cam` is the frame's camera position: every position the shaders see is camera-relative, so the map
   * matrix is applied after adding it back (f64 here, f32 on the GPU). Takes effect at the next `enterWorld`.
   */
  setReceiver(r: ShadowReceiverInput | null, cam: ArrayLike<number>): void {
    this.on = r !== null;
    this.applied = -1;
    if (!r) return;
    const m = r.map, o = this.recvMat;
    for (let c = 0; c < 12; c++) o[c] = m[c]; // map * translate(cam): columns 0..2 are the map's, column 3 = map * (cam, 1)
    for (let row = 0; row < 4; row++) o[12 + row] = m[row] * cam[0] + m[4 + row] * cam[1] + m[8 + row] * cam[2] + m[12 + row];
    this.recvSun[0] = r.sun[0]; this.recvSun[1] = r.sun[1]; this.recvSun[2] = r.sun[2];
    const a = this.recvA; a[0] = 1; a[1] = r.strength; a[2] = r.offset; a[3] = r.bias;
    this.recvB[0] = r.soft ?? 0; this.recvB[1] = r.slope ?? 0;
    this.tex = r.texture ?? this.mapTex;
  }

  /** Before a world draw (opaque, alpha): the frame's receiver, or none when the frame set none. */
  enterWorld(): void { this.enter(this.on); }
  /** Before a draw that must not be shadowed (a viewport, a caller's own list): the receiver off. */
  enterOff(): void { this.enter(false); }
  /** The fade variants were (re)built: take them as receivers at the next enter. */
  setFadePrograms(p: ProgramSet | null): void { this.fadePrograms = p; this.applied = -1; }
  /** The water land programs now in play (`landWater`, `landWater2`; null while a set is compiling, failed or released): a change is written to the new programs at the next enter. */
  setWaterPrograms(l1: ProgramSet | null, l2: ProgramSet | null): void {
    if (l1 === this.waterPrograms && l2 === this.water2Programs) return;
    this.waterPrograms = l1; this.water2Programs = l2; this.applied = -1;
  }
  /** The program table now hands out different programs (the inline grade's twins, or the plain ones again): the receiver uniforms must be written to whichever ones are bound next. */
  invalidate(): void { this.applied = -1; this.epoch++; }

  private enter(on: boolean): void {
    this.bindUnit(on ? this.tex : null);
    const want = on ? 1 : 0;
    this.live = true;
    if (this.applied === want) return;
    this.applied = want;
    this.epoch++; // every program armed so far holds the state of an earlier epoch: `armProgram` writes it again the next time the executor binds that program
    // Pre-arm the programs this pass knows by name (the frame's own land and mesh variants). Any other program that samples the map (a water land program, a variant made later) is armed
    // by `armProgram`, whatever set it came from: this list is an optimisation, not the rule.
    for (let k = 0; k < RECEIVER_PROGRAMS.length; k++) {
      const p = this.programs.programs.get(RECEIVER_PROGRAMS[k]) ?? this.fadePrograms?.programs.get(RECEIVER_PROGRAMS[k]) ?? this.swayPrograms?.programs.get(RECEIVER_PROGRAMS[k]) ?? this.waterPrograms?.programs.get(RECEIVER_PROGRAMS[k]) ?? this.water2Programs?.programs.get(RECEIVER_PROGRAMS[k]);
      if (!p) continue;
      this.cache.useProgram(p.handle);
      const l = this.locsOf(p);
      this.writeReceiver(l, on);
      l.epoch = this.epoch;
      l.on = on;
    }
  }

  /** Write the receiver state (`on`) or the off state to the program that is bound now. A program with no `u_shA` is not a receiver: nothing is written. */
  private writeReceiver(l: ProgramLocs, on: boolean): void {
    const gl = this.gl;
    if (l.a) gl.uniform4fv(l.a, on ? this.recvA : this.offA); // u_shA.x 0: the shaders return the light untouched, the rest is never read
    if (on) {
      if (l.mat) gl.uniformMatrix4fv(l.mat, false, this.recvMat);
      if (l.sun) gl.uniform3fv(l.sun, this.recvSun);
      if (l.b === undefined) { l.b = uniformOf(gl, l.program, 'u_shB'); this.cache.note(1); } // a frame without a shadow never asks, so it makes the GL calls it made before
      if (l.b) gl.uniform2fv(l.b, this.recvB);
    }
    this.cache.note(on ? 4 : 1);
  }

  /**
   * THE RULE for receivers: whichever program the executor binds for a draw gets this frame's receiver state before the draw, found by what the program HAS (a `u_shA` uniform), not by a name
   * list or the set it came from. The executor calls this each time it binds a program (`Executor.programHook`, only when the pipeline or program changes), and the program is current. A program
   * already written in this epoch (a bump of `enter` or `invalidate`: the mode, the receiver values or the program table changed) in the state it would get now (`l.on`) costs one lookup. Outside a pass
   * (before `enter`, after `leave`) a program is armed OFF, whatever mode the pass last entered with: a draw nothing entered for must never sample a map that is no longer bound. A program that swaps into a pipeline slot
   * later (the water land program, a link that finished mid-session, a twin) can therefore never keep the GL default `u_shA.x = 0` and silently draw unshadowed.
   */
  armProgram(p: LinkedProgram): void {
    const l = this.locsOf(p), on = this.applied === 1 && this.live;
    if (l.epoch === this.epoch && l.on === on) return;
    l.epoch = this.epoch;
    l.on = on;
    if (l.a) this.writeReceiver(l, on);
  }

  /** The receiver state's generation: a program written at an older one is written again when it is next bound. */
  private epoch = 0;
  /** Between `enter` and `leave`: only then does `armProgram` arm a program ON (the compare sampler is bound on the shadow unit only in that span). */
  private live = false;

  /** The caster program in use changed (V5: the sway set while the foliage switch is on and its variants are linked, null otherwise): `applyLight` targets it, and the receiver uniforms are sent again (a variant linked since has never had them). */
  setSwayPrograms(p: ProgramSet | null): void { this.swayPrograms = p; this.applied = -1; }

  /** After a pass that entered: the compare sampler must not stay on the unit, or any host texture three puts there would sample as a shadow map. */
  leave(): void { this.gl.bindSampler(TEX_UNIT_SHADOW, null); this.live = false; this.cache.note(1); } // `live` is part of what armProgram compares, so a program armed ON in the pass is written OFF at its next bind outside it

  /**
   * Build the caster draw list for the near cascade: opaque batches first, then the clip ones. `map` is world -> [0,1]^3, `cam` the camera position. `whole` (the host's record turns it on; default off): a caster is drawn only when its whole OBJECT's shadow fits the map (draw/ShadowCoverage.ts), so no object casts a part; false is the old per-part box test. Records go into
   * `list` / `count`; `u_lightVP` is set on the shadow program. Returns the record count.
   */
  build(w: World, map: ArrayLike<number>, cam: ArrayLike<number>, whole = false, f: FrameInput | null = null): number {
    const st = this.stats;
    st.casters = 0; st.inBox = 0; st.clipRecords = 0; st.excluded = 0; st.offScreen = 0;
    // The character-anchored rule (a whole-object frame whose input carries `anchorChar`; Map View, before login and the legacy fit have none and keep the map-containment rule below).
    const char = whole && f !== null && f.anchorChar !== undefined ? f.anchorChar : null;
    if (char !== null && f !== null) this.prepareAnchored(w, map, f);
    // clip = 2 * map.xyz - 1 (the map matrix is the ortho projection with the 0.5 bias folded in, w stays 1).
    const v = this.lightVP;
    for (let c = 0; c < 4; c++) {
      const w3 = map[c * 4 + 3];
      v[c * 4] = 2 * map[c * 4] - w3; v[c * 4 + 1] = 2 * map[c * 4 + 1] - w3; v[c * 4 + 2] = 2 * map[c * 4 + 2] - w3; v[c * 4 + 3] = w3;
    }
    this.frustum.setFromViewProj(IDENTITY, v);
    const r = this.rel;
    for (let c = 0; c < 3; c++) for (let row = 0; row < 4; row++) r[c * 4 + row] = v[c * 4 + row];
    for (let row = 0; row < 4; row++) r[12 + row] = v[row] * cam[0] + v[4 + row] * cam[1] + v[8 + row] * cam[2] + v[12 + row];
    const store = w.store, batches = store.batches, chains = store.chains, meshes = store.meshes, caster = store.batchCaster;
    this.count = 0;
    if (!caster) { st.records = 0; return 0; }
    const cur = w.casters, fr = this.frustum, cover = this.cover;
    if (whole && char === null) shadowCoverPrepare(map, cover);
    const cf = this.camFrustum.planes, sunDir = this.sunDir, shIn = this.shIn, shGen = this.shGen, partGen = w.partGen;
    const cx0 = char !== null ? char[0] : 0, cy0 = char !== null ? char[1] : 0, cz0 = char !== null ? char[2] : 0;
    const sunX = sunDir[0], sunY = sunDir[1], sunZ = sunDir[2];
    for (let pass = 0; pass < 2; pass++) {
      cur.begin(CASCADE_NEAR);
      for (let i = cur.next(); i >= 0; i = cur.next()) {
        if (pass === 0) st.casters++;
        if (char !== null) {
          // Distance rule P8: the object's bounds within the band of the CHARACTER, and on screen. Everything is read from the object's decision row, so every part of an object (and a held item with its holder) gets one answer.
          const g = w.objRow[i];
          const own = w.objRad[g] > 0;
          const ox = own ? w.ox[g] : w.cx[g], oy = own ? w.oy[g] : w.cy[g], oz = own ? w.oz[g] : w.cz[g], rad = own ? w.objRad[g] : w.rad[g];
          const ddx = ox - cx0, ddy = oy - cy0, ddz = oz - cz0;
          const cdist = Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
          if (shGen[g] !== partGen[g]) { shGen[g] = partGen[g]; shIn[g] = 0; }
          const dist = cdist - rad;
          const inBand = dist <= SHADOW_CASTER_IN_M ? 1 : dist > SHADOW_CASTER_OUT_M ? 0 : shIn[g];
          shIn[g] = inBand;
          if (inBand === 0) { if (pass === 0) st.excluded++; continue; }
          // On screen: the object's sphere, or the sphere carried along the light to where its shadow meets the ground (the capsule's two ends), meets the camera frustum. An object out of frame whose shadow falls into the
          // frame still casts it (what the pass always did for a caster in the map); an object that is on screen always passes, whatever the yaw.
          const h = own && w.objH[g] > 0 ? w.objH[g] : rad;
          const len = (h + SHADOW_COVER_SLACK_M) / Math.max(sunY, SHADOW_COVER_MIN_SUN_Y);
          const ex = ox - sunX * len, ey = oy - sunY * len, ez = oz - sunZ * len;
          let vis = true;
          for (let k = 0; k < 24; k += 4) {
            const a = cf[k], b = cf[k + 1], c = cf[k + 2], d = cf[k + 3];
            if (a * ox + b * oy + c * oz + d < -rad && a * ex + b * ey + c * ez + d < -rad) { vis = false; break; }
          }
          if (!vis) { if (pass === 0) st.offScreen++; continue; }
        } else if (whole) {
          // All or nothing per OBJECT: every part of an object carries the object's own sphere (`objRad`), read at the object's decision row (`objRow`: its own, or the holder's for a held item, so a creature and
          // its weapon stand or fall together); a part with none (a bare addPart) stands for itself.
          const g = w.objRow[i];
          const inside = w.objRad[g] > 0 ? shadowWholeIn(cover, w.ox, w.oy, w.oz, w.objRad, w.objH, g) : shadowWholeIn(cover, w.cx, w.cy, w.cz, w.rad, w.rad, i);
          if (!inside) { if (pass === 0) st.excluded++; continue; }
        } else if (!fr.sphereVisible(w.cx[i], w.cy[i], w.cz[i], w.rad[i])) continue;
        const ch = chains[w.chainOf[i]];
        const mi = ch.levelMesh.length > 0 && ch.levelMesh[0] >= 0 ? ch.levelMesh[0] : ch.boundsMesh;
        const m = mi >= 0 ? meshes[mi] : undefined;
        if (!m) continue;
        if (pass === 0) st.inBox++;
        for (let row = m.batchStart; row < m.batchEnd; row++) {
          const cls = caster.call(store, row);
          if (cls === SURF_NO_CAST || (cls === SURF_CLIP) !== (pass === 1)) continue;
          this.push(pass === 1 ? PIPE_SHADOW_CLIP : PIPE_SHADOW, pass === 1 ? batches.bucket[row] : -1, i, batches.slot[row], batches.first[row], batches.count[row]);
          if (pass === 1) st.clipRecords++;
        }
      }
    }
    st.records = this.count;
    return this.count;
  }

  /** Once per anchored build: the camera's frustum, the unit direction toward the sun read off the map matrix, and the band arrays sized to the world's rows (grown with the old values kept). */
  private prepareAnchored(w: World, map: ArrayLike<number>, f: FrameInput): void {
    this.camFrustum.setFromViewProj(f.view, f.proj);
    const kw = Math.sqrt(map[2] * map[2] + map[6] * map[6] + map[10] * map[10]) || 1;
    const s = this.sunDir;
    s[0] = -map[2] / kw; s[1] = -map[6] / kw; s[2] = -map[10] / kw;
    const n = w.partGen.length;
    if (this.shIn.length !== n) {
      const a = new Uint8Array(n), b = new Uint32Array(n);
      a.set(this.shIn.subarray(0, Math.min(n, this.shIn.length))); b.set(this.shGen.subarray(0, Math.min(n, this.shGen.length)));
      this.shIn = a; this.shGen = b;
    }
  }

  private push(pipeline: number, bucket: number, part: number, slot: number, first: number, count: number): void {
    const o = this.count * REC_INTS;
    if (o + REC_INTS > this.list.length) { const g = new Int32Array(this.list.length * 2); g.set(this.list); this.list = g; this.stats.recordsGrown++; }
    const l = this.list;
    l[o] = pipeline; l[o + 1] = bucket; l[o + 2] = part; l[o + 3] = slot; l[o + 4] = first; l[o + 5] = count;
    this.count++;
  }

  /** Set `u_lightVP` of the shadow program from the last `build` (the program must be linked). */
  applyLight(): void {
    const p = this.swayPrograms?.programs.get('shadowSway') ?? this.programs.get('shadow'); // the caster program the frame draws with (the foliage-sway variant while the switch is on and linked)
    if (this.lightLocFor !== p.handle) { this.lightLoc = uniformOf(this.gl, p.handle, 'u_lightVP'); this.lightLocFor = p.handle; }
    this.cache.useProgram(p.handle);
    this.gl.uniformMatrix4fv(this.lightLoc, false, this.rel);
    this.cache.note(2);
  }

  dispose(): void {
    this.freeMap(false);
    if (this.placeholder) this.gl.deleteTexture(this.placeholder);
    if (this.sampler) this.gl.deleteSampler(this.sampler);
    this.placeholder = null; this.sampler = null;
  }
}
