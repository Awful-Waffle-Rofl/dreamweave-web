/**
 * The retail sky (A4.5): the sky objects of the day group in force, drawn by acgl2 in the two passes `LScape::draw` @ 00506330 runs around the landscape.
 *
 * Retail (decomp build 11.4186; `Name @ addr`, every rule read in the decomp, see README "Sky"):
 *  - `LScape::draw` @ 00506330 calls `GameSky::Draw(sky, 0)` FIRST, then the landscape blocks, then `GameSky::Draw(sky, 1)` when `LScape::weather_enabled`;
 *    `PView::DrawCells` @ 005a4840 calls `LScape::draw` and then `FlushAlphaList`.
 *  - `GameSky::Draw` @ 00506ff0: pass 0 always runs, pass 1 only while `SmartBox::is_player_outside`. Both set `SetFFFogEnable(LScape::m_override_enabled)`,
 *    `Render::set_zfar(zfar x 4)` and `SetDepthBufferMode(DEPTHTEST_ALWAYS, false)`; pass 0 walks the sky objects in index order and draws those whose
 *    `property_array` bit 0 is clear, that are not weather (bit 2) while `LScape::weather_enabled` is off, and that are not bit 1 while the override is on;
 *    pass 1 draws the objects `GameSky::MakeObject` @ 00506ee0 put in `after_sky_cell` (bit 0 set).
 *  - `GameSky::UpdatePosition` @ 00506dd0 places every sky object at (0, 0, 0) of the viewer's landblock, a weather object (bit 2) at the viewer.
 *  - The sky-draw flag `GameSky::Draw` raises makes `RenderMeshSubset` @ 0059ca10 light every sky surface (`SetFFLighting(true)`).
 *
 * What differs from retail, on purpose: pass 1 runs after three.js's main pass (the host's creatures, drawn there where retail draws its objects in the landblock walk) and
 * before acgl2's alpha list, which is where retail has it (`LScape::draw` @ 00506330 ends with `GameSky::Draw(sky, 1)`, `FlushAlphaList` follows); three's own transparent
 * materials, drawn in its main pass, therefore land before the weather sheet where retail's land after it. Placement: with `follow` (the DreamWeave edition, owner ruling 2026-12-02) a non-weather sky object sits under the
 * viewer, a cloud layer counter-scrolls so its clouds stay fixed over the world, and an additive arc quad whose texture border is not black fades at its edge, exactly as
 * three.js draws the DreamWeave sky (dreamweave/world/skyFollow.ts, skyQuadEdge.ts); without it the placement is retail's, (0, 0, 0) of the viewer's landblock
 * (`GameSky::UpdatePosition` @ 00506dd0), which jumps 192 m at a landblock line.
 * A sky surface is never delayed into the alpha list: `D3DPolyRender::DrawMesh` @ 0059d4a0 takes the delay branch only while the sky-draw flag is clear, so retail draws
 * every sky surface immediately, in object order, which is what the pass does.
 *
 * The state of every object (drawn, Emissive, Diffuse, opacity, rotation, position, texture scroll) is `@ac/world-geom` `SkyObjectsFrame`, the evaluator the
 * three.js renderer's loop was lifted into; this class owns the models (through ModelLib: arena meshes, surface slots, texture layers) and the draw.
 * Nothing allocates per frame once the day group is built.
 */
import type { DayGroup } from '@ac/dat-parser/file-types/RegionDesc.js';
import { SKY_GROUP_EPS_X, SKY_GROUP_EPS_Z, SKY_OBJ_SCALE, SkyObjectsFrame, fitSkyPlanarUv, type SkyHideInput, type SkyPlanarUv } from '@ac/world-geom';
import type { ExecPipeline } from '../draw/Executor.js';
import { PIPE_MESH_ADD_ONE, PIPE_MESH_ALPHA_ADD, PIPE_MESH_INVALPHA_ADD } from '../draw/Pipelines.js';
import type { ParticleHost } from '../particles/Particles.js';
import type { ObjectRec } from '../world/ModelLib.js';
import { TEX_UNIT_ARRAY, TEX_UNIT_SURFACES } from '../gl/Units.js';
import { SkyCloudDetail } from './SkyCloudDetail.js';

/** What the host passes each frame (SkyboxRenderer owns the clock, the day group and the draw-state switches). */
export interface SkyFrameInput {
  /** Index of the day group in force (SkyboxRenderer.dayGroupIndex); -1 draws nothing. */
  dayGroup: number;
  /** Day phase 0..1 (SkyboxRenderer.currentTimeOfDay). */
  timeOfDay: number;
  weatherEnabled: boolean;
  playerOutside: boolean;
  /** A server environs override is active: fog on for the sky, and the props & 2 cloud banks hidden. */
  fogOverrideActive: boolean;
  /** Seconds the texture scroll has run (SkyboxRenderer.cloudTime). */
  cloudUvTime: number;
  /** The DreamWeave edition's smooth-follow sky: non-weather objects take the viewer's horizontal position, cloud layers counter-scroll, an additive arc quad fades at its edge (dreamweave/world/skyFollow.ts; retail anchors them at the landblock corner). */
  follow: boolean;
}

export interface SkyStats {
  /** Objects of the group in force and how many have a model. */
  objects: number;
  modelled: number;
  /** Draw calls and objects drawn by the last `draw` of each pass. */
  drawn: [number, number];
  draws: [number, number];
}

const BASE = 0, ALPHA = 1, ADD = 2;
const ZERO4 = new Float32Array(4);
const ADDITIVE_BATCH: Record<number, true> = { [PIPE_MESH_ALPHA_ADD]: true, [PIPE_MESH_ADD_ONE]: true, [PIPE_MESH_INVALPHA_ADD]: true };

interface SkyObject { rec: ObjectRec | null; mesh: number; batchStart: number; batchEnd: number; /** Per batch (index = batch row - batchStart), 1 where the batch's SURFACE is an additive arc texture whose border is not black: the fragment stage fades it to black at the quad's edge. Null when no batch is. */ fade: Uint8Array | null }

export class SkyPass {
  private groups: readonly DayGroup[] | null;
  private group = -2;
  private frame: SkyObjectsFrame | null = null;
  private objs: SkyObject[] = [];
  private readonly hide: SkyHideInput = { weatherEnabled: true, playerOutside: true, fogOverrideActive: false };
  private fogOn = 0;
  /** The DreamWeave edition's switches ride on `follow` (placement, cloud counter-scroll and the halo edge fade are one owner ruling, 2026-12-02). */
  private follow = false;
  private readonly m = new Float32Array(16);
  private pipes: ExecPipeline[] | null = null;
  private pipesFor: unknown = null;
  private locFor: WebGLProgram | null = null;
  private uModel: WebGLUniformLocation | null = null;
  private uParams: WebGLUniformLocation | null = null;
  private uUv: WebGLUniformLocation | null = null;
  private uBase: WebGLUniformLocation | null = null;
  private uCloud: WebGLUniformLocation | null = null;
  private uCloudSun: WebGLUniformLocation | null = null;
  private uDome: WebGLUniformLocation | null = null;
  /** u_skyCloud.x / u_skyDome as last set on the located program (kept across passes and frames: a sky that never uses the detail sets neither uniform, ever). */
  private curCloud = -1;
  private curDome = -1;
  readonly stats: SkyStats = { objects: 0, modelled: 0, drawn: [0, 0], draws: [0, 0] };
  /** The DreamWeave cloud detail (M6, three's `clouds` effect): the host sets its state every frame; while `active` every cloud layer draws with it. */
  readonly cloud = new SkyCloudDetail();
  /** The sky detail's dome (M6, three's `skydetail` effect on the base sky box: B-spline sampling and the output dither): the host sets `active`. Not yet wired to the host: the moons and the sun of that layer are still three's. */
  readonly dome = { active: false };

  constructor(private readonly host: ParticleHost, groups: readonly DayGroup[] | null) {
    this.groups = groups;
  }

  /** The state evaluator of the group in force (null before the first `update` and for a region with no sky). */
  get evaluator(): SkyObjectsFrame | null { return this.frame; }

  /** Per frame, after the host's `beginFrame` input is known: pick the day group (rebuilding on a change), evaluate every object. */
  update(f: SkyFrameInput, camera: Float64Array): void {
    if (f.dayGroup !== this.group) this.rebuild(f.dayGroup);
    const fr = this.frame;
    if (!fr) return;
    const hide = this.hide;
    hide.weatherEnabled = f.weatherEnabled; hide.playerOutside = f.playerOutside; hide.fogOverrideActive = f.fogOverrideActive;
    this.fogOn = f.fogOverrideActive ? 1 : 0;
    this.follow = f.follow;
    // The doubles go in through the evaluator's typed array, not as call arguments (a boxed heap number per call otherwise: README "Allocation rules").
    const inp = fr.inp;
    inp[0] = f.timeOfDay; inp[1] = f.cloudUvTime; inp[2] = camera[0]; inp[3] = camera[1]; inp[4] = camera[2];
    fr.updateIn(hide);
    fr.scrollIn(f.follow);
    fr.placeIn(f.follow);
  }

  private release(): void {
    const lib = this.host.lib;
    for (const o of this.objs) if (o.rec && lib) lib.releaseObject(o.rec);
    this.objs = [];
    this.frame = null;
  }

  private rebuild(index: number): void {
    this.release();
    this.group = index;
    const lib = this.host.lib;
    const g = this.groups && index >= 0 && index < this.groups.length ? this.groups[index] : null;
    if (!g || !lib) { this.stats.objects = 0; this.stats.modelled = 0; return; }
    const drawable: number[] = [];
    const planar: Array<SkyPlanarUv | null> = [];
    const planarFor: number[] = [];
    let modelled = 0;
    for (const so of g.skyObjects) {
      const gfxId = so.defaultGFXObjectId >>> 0;
      let entry: SkyObject = { rec: null, mesh: -1, batchStart: 0, batchEnd: 0, fade: null };
      // Only a GfxObj (0x01) is a dome: a Setup (0x02) sky object is a script carrier (rain loops, thunder, the sky emitter), drawn by its emitters.
      if (gfxId !== 0 && (gfxId >>> 24) === 0x01) {
        const rec = lib.objectFor(gfxId, false);
        if (rec && rec.parts.length > 0) {
          const chain = lib.chains[rec.parts[0].chain];
          const mesh = chain.levelMesh[0];
          if (mesh >= 0) {
            lib.retainObject(rec);
            const me = lib.meshes[mesh];
            entry = { rec, mesh, batchStart: me.batchStart, batchEnd: me.batchEnd, fade: null };
            const geom = (me as { geom?: { positions: ArrayLike<number>; uvs: ArrayLike<number> } }).geom;
            planar.push(geom ? fitSkyPlanarUv(geom.positions, geom.uvs) : null);
            planarFor.push(this.objs.length);
            modelled++;
          }
        }
      }
      this.objs.push(entry);
      drawable.push(entry.rec ? 1 : 0);
    }
    const fits: Array<SkyPlanarUv | null> = this.objs.map(() => null);
    for (let k = 0; k < planarFor.length; k++) fits[planarFor[k]] = planar[k];
    const fr = new SkyObjectsFrame(g.skyObjects, g.skyTime, drawable, fits);
    // The DreamWeave edition fades an additive arc quad whose texture border is not black (BUG.moon-halo-square): decided once per SURFACE from the decoded texture, as three
    // does per surface map (Moon B is one GfxObj with a disc surface and a halo surface; only the halo fades), then kept per batch.
    for (let i = 0; i < this.objs.length; i++) {
      const o = this.objs[i];
      if (!o.rec || !fr.flags[i].isArc) continue;
      const faded = lib.arcEdgeFadeSurfaces(g.skyObjects[i].defaultGFXObjectId >>> 0);
      if (faded.length === 0) continue;
      const per = new Uint8Array(o.batchEnd - o.batchStart);
      let any = false;
      for (let r = o.batchStart; r < o.batchEnd; r++) {
        const bound = lib.slotSurface(lib.batches.slot[r]);
        if (bound && faded.indexOf(bound.surfaceId) >= 0) { per[r - o.batchStart] = 1; any = true; }
      }
      if (any) o.fade = per;
    }
    this.frame = fr;
    this.stats.objects = g.skyObjects.length;
    this.stats.modelled = modelled;
  }

  /** Whether `draw(pass)` would draw anything this frame (so the host can skip the GL setup). */
  hasDraws(pass: 0 | 1): boolean {
    const fr = this.frame;
    if (!fr) return false;
    for (let i = 0; i < fr.count; i++) if (fr.visible[i] === 1 && fr.flags[i].isForeground === (pass === 1)) return true;
    return false;
  }

  /** The sky's three pipelines (depth test and write off, fog by uniform): opaque base, alpha blend and additive. Built once per program set. */
  private pipelines(): ExecPipeline[] | null {
    const progs = this.host.programs;
    if (!progs) return null;
    const prog = progs.programs.get('sky');
    if (!prog) return null;
    if (this.pipes && this.pipesFor === prog) return this.pipes;
    const gl = this.host.gl;
    const st = { program: prog, depthTest: false, depthWrite: false, depthFunc: gl.ALWAYS, cullBack: true, colorWrite: true, pass: 0 } as const;
    this.pipes = [
      { ...st, blend: null },
      { ...st, blend: { src: gl.SRC_ALPHA, dst: gl.ONE_MINUS_SRC_ALPHA } },
      { ...st, blend: { src: gl.SRC_ALPHA, dst: gl.ONE } },
    ];
    this.pipesFor = prog;
    return this.pipes;
  }

  private locate(handle: WebGLProgram): void {
    if (this.locFor === handle) return;
    const gl = this.host.gl;
    this.uModel = gl.getUniformLocation(handle, 'u_skyModel');
    this.uParams = gl.getUniformLocation(handle, 'u_skyParams');
    this.uUv = gl.getUniformLocation(handle, 'u_skyUv');
    this.uBase = gl.getUniformLocation(handle, 'u_skyBase');
    this.uCloud = gl.getUniformLocation(handle, 'u_skyCloud');
    this.uCloudSun = gl.getUniformLocation(handle, 'u_skyCloudSun');
    this.uDome = gl.getUniformLocation(handle, 'u_skyDome');
    this.locFor = handle;
    this.curCloud = -1; this.curDome = -1; // unknown: the program is shared, and an earlier SkyPass (or a frame before a rebuild) may have left either uniform set
  }

  /**
   * Draw one pass: 0 = the before-world objects (index order), 1 = the after-world (weather, props & 1) objects. Call after `Acgl2.beginFrame` (the Frame block
   * holds this frame's view, sun, ambient and fog) with the target bound. Returns the draw calls issued.
   */
  draw(pass: 0 | 1): number {
    const fr = this.frame;
    const h = this.host;
    this.stats.drawn[pass] = 0; this.stats.draws[pass] = 0;
    if (!fr || !this.hasDraws(pass)) return 0;
    const pl = this.pipelines();
    if (!pl || !h.arena || !h.textures || !h.surfaces || !h.ubos || !h.lib) return 0;
    const gl = h.gl, cache = h.cache, lib = h.lib;
    h.arena.upload(cache);
    h.textures.flush();
    h.surfaces.flush();
    cache.bindTexture2D(TEX_UNIT_SURFACES, h.surfaces.tex.texture);
    h.ubos.bind();
    cache.bindVertexArray(h.arena.vertexArray);
    const prog = pl[BASE].program;
    this.locate(prog.handle);
    const m = this.m;
    let curPl = BASE, curBucket = -2, draws = 0, drawn = 0;
    h.executor.applyPipeline(pl[BASE]); // the program is current before any uniform is set (the three pipelines share it)
    // The cloud detail (M6): the noise on its unit and the sun term, only while the host adopted it this frame; a layer then sets `u_skyCloud.x` per object.
    const cd = this.cloud;
    const detail = cd.ready(gl, cache);
    if (detail) gl.uniform4fv(this.uCloudSun, cd.sun);
    for (let i = 0; i < fr.count; i++) {
      if (fr.visible[i] !== 1 || fr.flags[i].isForeground !== (pass === 1)) continue;
      const o = this.objs[i];
      if (!o.rec) continue;
      // Rotation: the renderer's Euler (0, y, z) = Ry * Rz, then the 1/4 sky scale, then the position (and the group's small offset off the eye plane).
      const cy = Math.cos(fr.rotY[i]), sy = Math.sin(fr.rotY[i]), cz = Math.cos(fr.rotZ[i]), sz = Math.sin(fr.rotZ[i]);
      const S = SKY_OBJ_SCALE;
      m[0] = cy * cz * S; m[1] = sz * S; m[2] = -sy * cz * S; m[3] = 0;
      m[4] = -cy * sz * S; m[5] = cz * S; m[6] = sy * sz * S; m[7] = 0;
      m[8] = sy * S; m[9] = 0; m[10] = cy * S; m[11] = 0;
      m[12] = fr.posX[i] + SKY_GROUP_EPS_X; m[13] = fr.posY[i]; m[14] = fr.posZ[i] + SKY_GROUP_EPS_Z; m[15] = 1;
      gl.uniformMatrix4fv(this.uModel, false, m);
      const fl = fr.flags[i];
      // The renderer's blend per object: the base sky opaque, an arc (sun, moon) additive, the rest alpha; a DAT additive surface adds whatever the object is.
      const kind = fl.isBaseSky ? BASE : fl.isArc ? ADD : ALPHA;
      const wantDome = this.dome.active && fl.isBaseSky ? 1 : 0;
      if (wantDome !== this.curDome) { gl.uniform1f(this.uDome, wantDome); this.curDome = wantDome; }
      const wantCloud = detail && fl.isCloud && !fl.isWeather ? 1 : 0; // the layers three tags `skyCloud` (a scrolling object that is not weather)
      if (wantCloud === 1) { gl.uniform4fv(this.uCloud, cd.state); this.curCloud = 1; } else if (this.curCloud !== 0) { gl.uniform4fv(this.uCloud, ZERO4); this.curCloud = 0; } // -1 (unknown) and 1 both write the zero once
      gl.uniform4f(this.uParams, fr.luminosity[i], fr.diffuse[i], fr.opacity[i], this.fogOn);
      const uvx = fr.uvX[i], uvy = fr.uvY[i], baseF = fl.isBaseSky ? 1 : 0;
      gl.uniform4f(this.uUv, uvx, uvy, baseF, 0);
      let curFade = 0; // u_skyUv.w as last set: the edge fade, per batch (a disc batch and a halo batch of one object differ)
      gl.uniform1f(this.uBase, fl.isBaseSky ? 1 : 0);
      cache.note(4);
      drawn++;
      for (let r = o.batchStart; r < o.batchEnd; r++) {
        const count = lib.batches.count[r];
        if (count === 0) continue;
        const fadeNow = o.fade !== null && this.follow && o.fade[r - o.batchStart] === 1 ? 1 : 0;
        if (fadeNow !== curFade) { gl.uniform4f(this.uUv, uvx, uvy, baseF, fadeNow); curFade = fadeNow; }
        const p = kind === BASE ? BASE : (kind === ADD || ADDITIVE_BATCH[lib.batches.pipeline[r]] === true) ? ADD : ALPHA;
        if (p !== curPl) { h.executor.applyPipeline(pl[p]); curPl = p; }
        const bucket = lib.batches.bucket[r];
        if (bucket !== curBucket) { if (bucket >= 0) cache.bindTextureArray(TEX_UNIT_ARRAY, h.textures.texture(bucket)); curBucket = bucket; }
        cache.uniform2i(prog.uDraw, 0, lib.batches.slot[r]);
        cache.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, lib.batches.first[r] * 4);
        draws++;
      }
    }
    this.stats.drawn[pass] = drawn; this.stats.draws[pass] = draws;
    return draws;
  }

  /** The context was lost: the noise texture is gone (the CPU copy re-uploads at the next detail frame). */
  contextLost(): void { this.cloud.contextLost(); }

  dispose(): void {
    this.cloud.dispose(this.host.gl);
    this.release();
    this.group = -2;
    this.pipes = null; this.pipesFor = null; this.locFor = null;
  }
}
