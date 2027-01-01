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
 * three.js draws the DreamWeave sky (dreamweave/world/skyFollow.ts for the Setup anchors); without it the placement is retail's, (0, 0, 0) of the viewer's landblock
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
import type { ObjectRec, OverrideBinding } from '../world/ModelLib.js';
import { OVERRIDE_REFUSED } from '../world/ModelLib.js';
import type { RgbaImage } from '@ac/world-geom';
import { TEX_UNIT_ARRAY, TEX_UNIT_SURFACES } from '../gl/Units.js';
import { SkyVeil, type SkyVeilHost, type SkyVeilProbeDraw } from './SkyVeil.js';
import { SkyCloudDetail } from './SkyCloudDetail.js';
import { uniformOf } from '../gl/Locations.js';
import { RAIN_SHEET_GFX } from '../rain/contract.js';

/** What the host passes each frame (SkyboxRenderer owns the clock, the day group and the draw-state switches). */
export interface SkyFrameInput {
  /** Index of the day group in force (SkyboxRenderer.dayGroupIndex); -1 draws nothing. */
  dayGroup: number;
  /** Day phase 0..1 (SkyboxRenderer.currentTimeOfDay). */
  timeOfDay: number;
  /**
   * The day phase the objects' TIMELINE state (keyframe pair, replace columns, the arc window) is evaluated at: the era's cadence (SkyboxRenderer.timelineTimeOfDay, the last 0.8 s tick
   * under the 1999 era's skyObjectsOnTick). The arc angle and the scroll take the live `timeOfDay` / `cloudUvTime` every frame. Omitted = the live phase.
   */
  timelineTimeOfDay?: number;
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

/**
 * What a sky probe's cube-face draw changes about `SkyPass.draw` (`SkyProbe.ts`): the pipelines take CW as the front face (the cube convention reverses the winding), the Frame block bound is the
 * probe's own (`host.ubos`, which also serves the Veil), `excludeWeather` leaves the weather objects out, and `starPixelRatio` is the Veil's star splat scale in the face's texels (0 = no stars).
 * A probe draw never touches the frame's own `stats`.
 */
export interface SkyProbeDraw extends SkyVeilProbeDraw {
  readonly host: SkyVeilHost;
  readonly excludeWeather: boolean;
}

const BASE = 0, ALPHA = 1, ADD = 2;
const ZERO4 = new Float32Array(4);
const ADDITIVE_BATCH: Record<number, true> = { [PIPE_MESH_ALPHA_ADD]: true, [PIPE_MESH_ADD_ONE]: true, [PIPE_MESH_INVALPHA_ADD]: true };

/** A moon or sun disc of the sky detail (M6): the batch row that draws the disc, the override that draws it with the baked image, and the centroid a moon scales about. */
interface SkyDisc { row: number; ob: OverrideBinding | null; cx: number; cy: number; cz: number }

/** What the host hands over for one disc: `kind` picks the batch (a moon's disc is its first non-additive batch, the sun's is its first), `bakeId` names the content (one layer per id). */
export interface SkyDiscSpec { kind: 'moon' | 'sun'; bakeId: string; image: RgbaImage }

interface SkyObject { gfx: number; /** One of the two rain sheets (RAIN_SHEET_GFX). */ rain: boolean; disc: SkyDisc | null; /** The moon scale about the disc centroid (1 = none). */ scale: number; rec: ObjectRec | null; mesh: number; batchStart: number; batchEnd: number; /** Per batch (index = batch row - batchStart), 1 where the batch's SURFACE is an additive arc texture whose border is not black: the fragment stage fades it to black at the quad's edge. Null when no batch is. */ fade: Uint8Array | null }

export class SkyPass {
  private groups: readonly DayGroup[] | null;
  private group = -2;
  private frame: SkyObjectsFrame | null = null;
  private objs: SkyObject[] = [];
  private readonly hide: SkyHideInput = { weatherEnabled: true, playerOutside: true, fogOverrideActive: false };
  private fogOn = 0;
  /** The DreamWeave edition's switches ride on `follow` (placement, cloud counter-scroll and the halo edge fade are one owner ruling, 2026-12-02). */
  private follow = false;
  /** While true `draw` and `hasDraws` leave the rain sheets out (sky probes included): the drops stand in for them (`Acgl2` sets it every frame). */
  hideRainSheets = false;
  /** `rainAmount` as a cell, for the frame path: a double handed over through typed arrays is never boxed. */
  readonly rainCell = new Float64Array(1);
  private readonly m = new Float32Array(16);
  private pipes: ExecPipeline[] | null = null;
  private pipesFor: unknown = null;
  /** `pipes` with CW as the front face (a sky probe's cube faces); built on the first probe draw. */
  private pipesCw: ExecPipeline[] | null = null;
  private pipesCwFor: unknown = null;
  private locFor: WebGLProgram | null = null;
  private uModel: WebGLUniformLocation | null = null;
  private uParams: WebGLUniformLocation | null = null;
  private uUv: WebGLUniformLocation | null = null;
  private uBase: WebGLUniformLocation | null = null;
  /** `u_gradeAdd`, the vivid grade twin's "this draw blends additively" (null on a program with no such twin: the write is then a no-op). */
  private uAdd: WebGLUniformLocation | null = null;
  /** `u_skyBlendAdd` (both sky programs declare it): 1 while the draw's blend is additive, so the fragment's alpha takes colour-derived coverage (GLSL_SKY_OUT_ALPHA). */
  private uBlendAdd: WebGLUniformLocation | null = null;
  private uCloud: WebGLUniformLocation | null = null;
  private uCloudSun: WebGLUniformLocation | null = null;
  private uDome: WebGLUniformLocation | null = null;
  /** u_skyCloud.x / u_skyDome as last set on the located program (kept across passes and frames: a sky that never uses the detail sets neither uniform, ever). */
  private curCloud = -1;
  private curDome = -1;
  private readonly specs = new Map<number, SkyDiscSpec>();
  private readonly scales = new Map<number, number>();
  private readonly centroid = { x: 0, y: 0, z: 0 };
  readonly stats: SkyStats = { objects: 0, modelled: 0, drawn: [0, 0], draws: [0, 0] };
  /** The DreamWeave cloud detail (M6, DreamWeave's `clouds` effect): the host sets its state every frame; while `active` every cloud layer draws with it. */
  readonly cloud = new SkyCloudDetail();
  /** The sky detail's dome (M6, three's `skydetail` effect on the base sky box: B-spline sampling and the output dither): the host sets `active`. Not yet wired to the host: the moons and the sun of that layer are still three's. */
  readonly dome = { active: false };
  /**
   * The Veil (M6, three's `sky` effect, the night sky): while `veil.active` the star dome object (a static-overlay object whose GfxObj is in `veil.domeGfx`) is not drawn, and the Veil's
   * sphere and stars are drawn in its place in the object order. See SkyVeil.ts.
   */
  readonly veil = new SkyVeil();
  /**
   * The sky detail's moons and sun (M6, three's `skydetail` effect): while `active` a disc with a baked image (`setDisc`) draws with it, and a moon with a scale (`setScale`) draws that many
   * times larger about its disc's centroid, as three scales its sub-meshes. The host sets `active` every frame; a frame without it draws the retail discs.
   */
  readonly detail = { active: false };

  /**
   * Draw the sky object whose GfxObj is `gfxId` with `spec.image` on its disc batch. Remembered across day-group rebuilds. False = the arrays refused the image (the host hands the sky back to
   * three); a day group with no such object, or an unreadable surface, is true (nothing to draw differently).
   */
  setDisc(gfxId: number, spec: SkyDiscSpec): boolean {
    const have = this.specs.get(gfxId);
    if (have && have.bakeId === spec.bakeId && have.kind === spec.kind) return this.discsOk;
    this.specs.set(gfxId, spec);
    this.discsOk = true;
    for (const o of this.objs) if (o.gfx === gfxId) this.bindDisc(o);
    return this.discsOk;
  }
  private discsOk = true;

  /** A moon's scale about its disc centroid (1 = retail size). Remembered across rebuilds. */
  setScale(gfxId: number, k: number): void {
    if (this.scales.get(gfxId) === k) return;
    this.scales.set(gfxId, k);
    for (const o of this.objs) if (o.gfx === gfxId) { o.scale = k; this.bindDisc(o); }
  }

  /**
   * Find the object's disc batch (a moon's: its first non-additive batch; the sun's: its first), its centroid (what a scaled moon scales about, with or without a baked image),
   * and take the baked image's override when one was handed over. Called when a spec or a scale arrives and on every rebuild, never per frame.
   */
  private bindDisc(o: SkyObject): void {
    const lib = this.host.lib;
    this.dropDisc(o);
    const spec = this.specs.get(o.gfx);
    if (!lib || !o.rec || (!spec && o.scale === 1)) return;
    const sun = spec?.kind === 'sun';
    let row = -1;
    for (let r = o.batchStart; r < o.batchEnd && row < 0; r++) if (lib.batches.count[r] > 0 && (sun || ADDITIVE_BATCH[lib.batches.pipeline[r]] !== true)) row = r;
    if (row < 0) return;
    const c = this.centroid;
    if (!lib.slotCentroid(o.mesh, lib.batches.slot[row], c)) { c.x = 0; c.y = 0; c.z = 0; }
    let ob: OverrideBinding | null = null;
    if (spec) {
      const r = lib.bakedOverrideFor(lib.batches.slot[row], spec.bakeId, () => spec.image);
      if (r === OVERRIDE_REFUSED) this.discsOk = false; else ob = r;
    }
    o.disc = { row, ob, cx: c.x, cy: c.y, cz: c.z };
  }

  private dropDisc(o: SkyObject): void {
    if (o.disc?.ob && this.host.lib) this.host.lib.releaseOverride(o.disc.ob);
    o.disc = null;
  }

  constructor(private readonly host: ParticleHost, groups: readonly DayGroup[] | null) {
    this.groups = groups;
  }

  /** The state evaluator of the group in force (null before the first `update` and for a region with no sky). */
  get evaluator(): SkyObjectsFrame | null { return this.frame; }

  /** After `update`: the largest opacity (0..1) of a visible rain sheet of the group in force, 0 for a group that does not rain now. */
  get rainAmount(): number { return this.rainCell[0]!; }

  /** Per frame, after the host's `beginFrame` input is known: pick the day group (rebuilding on a change), evaluate every object. */
  update(f: SkyFrameInput, camera: Float64Array): void {
    if (f.dayGroup !== this.group) this.rebuild(f.dayGroup);
    const fr = this.frame;
    this.rainCell[0] = 0;
    if (!fr) return;
    const hide = this.hide;
    hide.weatherEnabled = f.weatherEnabled; hide.playerOutside = f.playerOutside; hide.fogOverrideActive = f.fogOverrideActive;
    this.fogOn = f.fogOverrideActive ? 1 : 0;
    this.follow = f.follow;
    // The doubles go in through the evaluator's typed array, not as call arguments (a boxed heap number per call otherwise: README "Allocation rules").
    const inp = fr.inp;
    inp[0] = f.timeOfDay; inp[5] = f.timelineTimeOfDay ?? f.timeOfDay; inp[1] = f.cloudUvTime; inp[2] = camera[0]; inp[3] = camera[1]; inp[4] = camera[2];
    fr.updateIn(hide);
    fr.scrollIn(f.follow);
    fr.placeIn(f.follow);
    for (let i = 0; i < fr.count; i++) {
      if (this.objs[i]!.rain && fr.visible[i] === 1 && fr.opacity[i]! > this.rainCell[0]!) this.rainCell[0] = Math.min(1, fr.opacity[i]!);
    }
  }

  private release(): void {
    const lib = this.host.lib;
    for (const o of this.objs) { this.dropDisc(o); if (o.rec && lib) lib.releaseObject(o.rec); }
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
      const rain = gfxId === RAIN_SHEET_GFX[0] || gfxId === RAIN_SHEET_GFX[1];
      let entry: SkyObject = { gfx: gfxId, rain, disc: null, scale: 1, rec: null, mesh: -1, batchStart: 0, batchEnd: 0, fade: null };
      // Only a GfxObj (0x01) is a dome: a Setup (0x02) sky object is a script carrier (rain loops, thunder, the sky emitter), drawn by its emitters.
      if (gfxId !== 0 && (gfxId >>> 24) === 0x01) {
        const rec = lib.objectFor(gfxId, false);
        if (rec && rec.parts.length > 0) {
          const chain = lib.chains[rec.parts[0].chain];
          const mesh = chain.levelMesh[0];
          if (mesh >= 0) {
            lib.retainObject(rec);
            const me = lib.meshes[mesh];
            entry = { gfx: gfxId, rain, disc: null, scale: this.scales.get(gfxId) ?? 1, rec, mesh, batchStart: me.batchStart, batchEnd: me.batchEnd, fade: null };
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
    this.discsOk = true;
    for (const o of this.objs) this.bindDisc(o);
    this.stats.objects = g.skyObjects.length;
    this.stats.modelled = modelled;
  }

  /** Whether `draw(pass)` would draw anything this frame (so the host can skip the GL setup). */
  hasDraws(pass: 0 | 1): boolean {
    const fr = this.frame;
    if (!fr) return false;
    for (let i = 0; i < fr.count; i++) if (fr.visible[i] === 1 && fr.flags[i].isForeground === (pass === 1) && !(this.hideRainSheets && this.objs[i]!.rain)) return true;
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

  private pipelinesCw(): ExecPipeline[] | null {
    const pl = this.pipelines();
    if (!pl) return null;
    if (this.pipesCw && this.pipesCwFor === pl) return this.pipesCw;
    this.pipesCw = pl.map((p) => ({ ...p, frontCw: true }));
    this.pipesCwFor = pl;
    return this.pipesCw;
  }

  private locate(handle: WebGLProgram): void {
    if (this.locFor === handle) return;
    const gl = this.host.gl;
    this.uModel = uniformOf(gl, handle, 'u_skyModel');
    this.uParams = uniformOf(gl, handle, 'u_skyParams');
    this.uUv = uniformOf(gl, handle, 'u_skyUv');
    this.uBase = uniformOf(gl, handle, 'u_skyBase');
    this.uAdd = uniformOf(gl, handle, 'u_gradeAdd');
    this.uBlendAdd = uniformOf(gl, handle, 'u_skyBlendAdd');
    this.uCloud = uniformOf(gl, handle, 'u_skyCloud');
    this.uCloudSun = uniformOf(gl, handle, 'u_skyCloudSun');
    this.uDome = uniformOf(gl, handle, 'u_skyDome');
    this.locFor = handle;
    this.curCloud = -1; this.curDome = -1; // unknown: the program is shared, and an earlier SkyPass (or a frame before a rebuild) may have left either uniform set
  }

  /**
   * Draw one pass: 0 = the before-world objects (index order), 1 = the after-world (weather, props & 1) objects. Call after `Acgl2.beginFrame` (the Frame block
   * holds this frame's view, sun, ambient and fog) with the target bound. Returns the draw calls issued.
   * `probe` (a sky probe's cube face, pass 0 only): the Frame block is the probe's, the pipelines take CW as the front face, and `stats` is not written (see `SkyProbeDraw`).
   */
  draw(pass: 0 | 1, probe?: SkyProbeDraw): number {
    const fr = this.frame;
    const h = this.host;
    if (!probe) { this.stats.drawn[pass] = 0; this.stats.draws[pass] = 0; }
    if (!fr || !this.hasDraws(pass)) return 0;
    const pl = probe ? this.pipelinesCw() : this.pipelines();
    if (!pl || !h.arena || !h.textures || !h.surfaces || !h.ubos || !h.lib) return 0;
    const gl = h.gl, cache = h.cache, lib = h.lib;
    h.arena.upload(cache);
    h.textures.flush();
    h.surfaces.flush();
    cache.bindTexture2D(TEX_UNIT_SURFACES, h.surfaces.tex.texture);
    (probe ? probe.host.ubos! : h.ubos).bind();
    cache.bindVertexArray(h.arena.vertexArray);
    const prog = pl[BASE].program;
    this.locate(prog.handle);
    const m = this.m;
    let curPl = BASE, curBucket = -2, draws = 0, drawn = 0;
    let curBlendAdd = -1; // u_skyBlendAdd as last set in this draw (unknown at the start: the program is shared with a probe draw and the last frame)
    let curAdd = -1; // u_gradeAdd as last set in this draw: the blend in force, so the vivid grade twin keeps an additive quad's black black whether or not its surface says additive (the sky blends every arc object additively)
    h.executor.applyPipeline(pl[BASE]); // the program is current before any uniform is set (the three pipelines share it)
    // The cloud detail (M6): the noise on its unit and the sun term, only while the host adopted it this frame; a layer then sets `u_skyCloud.x` per object.
    const cd = this.cloud;
    const detail = cd.ready(gl, cache);
    if (detail) gl.uniform4fv(this.uCloudSun, cd.sun);
    for (let i = 0; i < fr.count; i++) {
      if (fr.visible[i] !== 1 || fr.flags[i].isForeground !== (pass === 1)) continue;
      const o = this.objs[i];
      if (!o.rec || (this.hideRainSheets && o.rain)) continue;
      if (probe && probe.excludeWeather && fr.flags[i].isWeather) continue;
      // Rotation: the renderer's Euler (0, y, z) = Ry * Rz, then the 1/4 sky scale, then the position (and the group's small offset off the eye plane).
      const cy = Math.cos(fr.rotY[i]), sy = Math.sin(fr.rotY[i]), cz = Math.cos(fr.rotZ[i]), sz = Math.sin(fr.rotZ[i]);
      const S = SKY_OBJ_SCALE;
      m[0] = cy * cz * S; m[1] = sz * S; m[2] = -sy * cz * S; m[3] = 0;
      m[4] = -cy * sz * S; m[5] = cz * S; m[6] = sy * sz * S; m[7] = 0;
      m[8] = sy * S; m[9] = 0; m[10] = cy * S; m[11] = 0;
      m[12] = fr.posX[i] + SKY_GROUP_EPS_X; m[13] = fr.posY[i]; m[14] = fr.posZ[i] + SKY_GROUP_EPS_Z; m[15] = 1;
      // The Veil stands in for the star dome: its sphere and stars are drawn here, at the dome's place in the order, and the dome object draws nothing.
      if (this.veil.active && fr.flags[i].isStaticOverlay && this.veil.domeGfx.indexOf(o.gfx) >= 0) {
        if (this.veil.draw(probe ? probe.host : h, probe) > 0) {
          drawn++; draws++;
          cache.bindVertexArray(h.arena.vertexArray);
          h.executor.applyPipeline(pl[BASE]); curPl = BASE; curBucket = -2; // the Veil left its own program, vertex array and blend: back to the sky program for the next object
          continue;
        }
      }
      // The sky detail's moon scale: p' = c + k (p - c) about the disc centroid c in the object's own space, which is the model matrix times T(c (1 - k)) times S(k).
      if (this.detail.active && o.scale !== 1) {
        const k = o.scale, d = o.disc;
        if (d) {
          const ox = (1 - k) * d.cx, oy = (1 - k) * d.cy, oz = (1 - k) * d.cz;
          m[12] += m[0] * ox + m[4] * oy + m[8] * oz; m[13] += m[1] * ox + m[5] * oy + m[9] * oz; m[14] += m[2] * ox + m[6] * oy + m[10] * oz;
        }
        m[0] *= k; m[1] *= k; m[2] *= k; m[4] *= k; m[5] *= k; m[6] *= k; m[8] *= k; m[9] *= k; m[10] *= k;
      }
      gl.uniformMatrix4fv(this.uModel, false, m);
      const fl = fr.flags[i];
      // The renderer's blend per object: the base sky opaque, an arc (sun, moon) additive, the rest alpha; a DAT additive surface adds whatever the object is.
      const kind = fl.isBaseSky ? BASE : fl.isArc ? ADD : ALPHA;
      const wantDome = this.dome.active && fl.isBaseSky ? 1 : 0;
      if (wantDome !== this.curDome) { gl.uniform1f(this.uDome, wantDome); this.curDome = wantDome; }
      const wantCloud = detail && fl.isCloud && !fl.isWeather ? 1 : 0; // the layers three tags `skyCloud` (a scrolling object that is not weather)
      if (wantCloud === 1) { gl.uniform4fv(this.uCloud, cd.state); this.curCloud = 1; } else if (this.curCloud !== 0) { gl.uniform4fv(this.uCloud, ZERO4); this.curCloud = 0; } // -1 (unknown) and 1 both write the zero once
      // Clear nights: a cloud layer's opacity is thinned by the host's factor at night (the three effect scaled the layers' material opacity); a fogged layer, and every other object, stays retail.
      const thin = fl.isCloud && !fl.isWeather && this.fogOn === 0 ? this.veil.cloudScale : 1;
      gl.uniform4f(this.uParams, fr.luminosity[i], fr.diffuse[i], fr.opacity[i] * thin, this.fogOn);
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
        const addNow = p === ADD ? 1 : 0;
        if (addNow !== curBlendAdd) { gl.uniform1f(this.uBlendAdd, addNow); curBlendAdd = addNow; } // the coverage rule follows the blend this draw really uses (an arc on a non-additive surface included)
        if (this.uAdd !== null && addNow !== curAdd) { gl.uniform1f(this.uAdd, addNow); curAdd = addNow; } // only a vivid twin declares it: with the plain program the GL call sequence is exactly what it was
        const baked = this.detail.active && o.disc !== null && o.disc.ob !== null && o.disc.row === r ? o.disc.ob : null;
        const bucket = baked ? baked.bucket : lib.batches.bucket[r];
        if (bucket !== curBucket) { if (bucket >= 0) cache.bindTextureArray(TEX_UNIT_ARRAY, h.textures.texture(bucket)); curBucket = bucket; }
        cache.uniform2i(prog.uDraw, 0, baked ? baked.slot : lib.batches.slot[r]);
        cache.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, lib.batches.first[r] * 4);
        draws++;
      }
    }
    if (!probe) { this.stats.drawn[pass] = drawn; this.stats.draws[pass] = draws; }
    return draws;
  }

  /** The context was lost: the noise texture is gone (the CPU copy re-uploads at the next detail frame). */
  contextLost(): void { this.cloud.contextLost(); this.veil.contextLost(); }

  dispose(): void {
    this.veil.dispose(this.host);
    this.cloud.dispose(this.host.gl);
    this.release();
    this.group = -2;
    this.pipes = null; this.pipesFor = null; this.pipesCw = null; this.pipesCwFor = null; this.locFor = null;
  }
}
