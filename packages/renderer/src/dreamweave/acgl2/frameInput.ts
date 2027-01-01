import type { FrameInput, SkyFrameInput } from '@ac/acgl2';
import type { GrassInput } from '@ac/acgl2/grass/contract.js';
import type { FarInput } from '@ac/acgl2/far/contract.js';
import type { RainInput } from '@ac/acgl2/rain/contract.js';
import { distanceAnchor, type DistanceAnchorView } from '@ac/world-geom/distanceAnchor.js';
import type { OptionSources } from './optionSources.js';
import type { CellCamera } from '@ac/world-geom/records/cellVisibility.js';
import type { CameraRecord } from '@ac/world-geom/records/camera.js';
import { foliageRecord as sharedFoliage, type FoliageRecord } from '@ac/world-geom/records/foliage.js';
import { farShadingRecord as sharedFarShading, type FarShadingRecord } from '@ac/world-geom/records/farShading.js';
import { softGlowRecord as sharedSoftGlow, type SoftGlowRecord } from '@ac/world-geom/records/softGlow.js';
import { multiPassAlphaRecord as sharedMultiPassAlpha, type MultiPassAlphaRecord } from '@ac/world-geom/records/multiPassAlpha.js';
import { glowRecord as sharedGlow, type GlowRecord } from '@ac/world-geom/records/glow.js';
import { detailFadeRecord as sharedDetailFade, type DetailFadeRecord } from '@ac/world-geom/records/detailFade.js';
import { fogOriginRecord as sharedFogOrigin, type FogOriginRecord } from '@ac/world-geom/records/fogOrigin.js';
import { contactShadowRecord as sharedContact, type ContactShadowRecord } from '@ac/world-geom/records/contactShadow.js';
import { mipChainRecord as sharedMipChain, type MipChainRecord } from '@ac/world-geom/records/mipChain.js';
import { waterRecord as sharedWater, type WaterRecord } from '@ac/world-geom/records/water.js';
import { hemiRecord as sharedHemi, type HemiRecord } from '@ac/world-geom/records/hemi.js';
import { hazeRecord as sharedHaze, type HazeRecord } from '@ac/world-geom/records/haze.js';
import { gradeRecord as sharedGrade, type GradeRecord } from '@ac/world-geom/records/grade.js';
import type { GodRaysRecord } from '@ac/world-geom/records/godRays.js';
import { skyFog as sharedFog, skyLights as sharedLights, type SkyFogRecord, type SkyLightsRecord } from '@ac/world-geom/records/skyLight.js';

/** The wrap period of `FrameInput.timeSec` in seconds: the core's `TEXTURE_SCROLL_PERIOD_S` (a test pins them equal; the renderer imports the core's types only). */
export const SCROLL_CLOCK_PERIOD_S = 10000;

/** What the frame input reads from the world (the sun, ambient and object ambient scale are the sky lights record's, the fog the sky fog record's). */
export interface FrameInputSources extends Partial<OptionSources> {
  /** The distance anchor (`distanceAnchor.ts`, written by the host once per frame from the character). Absent: the shared one. */
  anchor?: DistanceAnchorView;
  /** The world camera record (`records/camera`, written by SceneManager.publishCameraPose and applyGameFov). */
  camera: CameraRecord;
  /** The sky fog record (`records/skyLight`). Absent: the shared one SkyboxRenderer and SceneManager write. */
  fog?: SkyFogRecord;
  /** The sky lights record (`records/skyLight`). Absent: the shared one SkyboxRenderer writes. */
  lights?: SkyLightsRecord;
  /** The glow record (`records/glow`): this frame's lamp / torch glow gain (glowHost.ts writes it). Absent: the shared one. */
  glow?: GlowRecord;
  /** The detail-fade record (`records/detailFade`): whether this frame cross-fades degrade-level switches (detailFadeHost.ts writes it). Absent: the shared one. */
  detailFade?: DetailFadeRecord;
  /** The fog origin record (`records/fogOrigin`): whether this frame fogs per pixel from the character (fogOriginHost.ts writes it). Absent: the shared one. */
  fogOrigin?: FogOriginRecord;
  /** The foliage record (`records/foliage`): whether the `foliage` effect is on this frame (foliageHost.ts writes it). Absent: the shared one. */
  foliage?: FoliageRecord;
  /** The contact shadow record (`records/contactShadow`): this frame's blob shadow list (contactShadowHost.ts writes it). Absent: the shared one. */
  contactShadows?: ContactShadowRecord;
  /** The mip chain record (`records/mipChain`): whether the object textures sample their whole chain (mipChainHost.ts writes it). Absent: the shared one. */
  mipChain?: MipChainRecord;
  /** The water record (`records/water`): this frame's Enhanced water level, clock and sky colours (waterHost.ts writes it). Absent: the shared one. */
  water?: WaterRecord;
  /** The far-shading record (`records/farShading`): whether reduced terrain blocks take the full-resolution normals (farShadingHost.ts writes it). Absent: the shared one. */
  farShading?: FarShadingRecord;
  /** The soft glow record (`records/softGlow`): the fade distance of the glow edges this frame, 0 = off (softGlowHost.ts writes it). Absent: the shared one. */
  softGlow?: SoftGlowRecord;
  /** The multi-pass alpha record (`records/multiPassAlpha`): whether the `multiPassAlpha` effect is on this frame (multiPassAlphaHost.ts writes it); joined with the retail Options row. Absent: the shared one. */
  multiPassAlphaEffect?: MultiPassAlphaRecord;
  /** The hemisphere record (`records/hemi`): whether the ambient tint is on this frame (hemiHost.ts writes it). Absent: the shared one. */
  hemi?: HemiRecord;
  /** The haze record (`records/haze`): whether the haze colour tint is wanted this frame and how much of it applies (hazeColourHost.ts writes it). Absent: the shared one. */
  haze?: HazeRecord;
  /** The grade record (`records/grade`): the HDR light ceiling this frame (gradeHost.ts writes it). Absent: the shared one. */
  grade?: GradeRecord;
  /** The god rays record (`records/godRays`): where the sun is on the screen and the rays' strength (godRaysHost.ts writes it; the acgl2 install hands it to the post chain, not to the frame input). Absent: the shared one. */
  godRays?: GodRaysRecord;
  /** The degrade controller's degMul in [-1, 1] (0 when there is none). */
  degMul(): number;
  /** Render::object_distance_2dsq as the degrade controller holds it (A5.4; `FrameInput.objectDistance2dSq`). Absent: acgl2 derives it from `degMul`. */
  objectDistance2dSq?(): number;
  /** Render::particle_distance_2dsq likewise (`FrameInput.particleDistance2dSq`). */
  particleDistance2dSq?(): number;
  /** Render::deg_mul, the controller's value, which the light caps derive from (A5.4; `FrameInput.controllerDegMul`). Absent: acgl2 derives them from `degMul`. */
  controllerDegMul?(): number;
  /** The host's light pool is the 1999 era's, so the light caps use that era's rule (`FrameInput.ac1999LightCaps`). Absent: false. */
  ac1999LightCaps?(): boolean;
  /** Render.DegradeDistance in metres, as the pools select degrade levels with it (DegradeLod.effectiveDegradeDistance). */
  degradeDistance(): number;
  /**
   * Terrain texture coordinates per 24 m cell: TextureSamplerPrefs.landscapeMergedSize() / 512 (2 at the default Landscape Texture Detail).
   * ASSUMES what that call assumes: the EoL region's base_tex_size (1024) and the portal-level terrain image. Three's own path
   * (`TextureSamplerPrefs.applyTo`) uses each registration's `landscape.baseTexSize` and, when the highres level is bound (Very High with the
   * HiFi DAT), draws it at scale 0 with no merged-size crop; a world with another base_tex_size, or highres terrain, would make this differ
   * from three's value. Neither is known to occur on a supported world (the host builds acgl2 only on the ToD / EoL region), but nothing checks it.
   */
  landscapeTexScale(): number;
  /** The anisotropy three samples world textures at: `TextureSamplerPrefs.effectiveAnisotropy()`, the one rule `applyTo` also applies. */
  anisotropy(): number;
  /**
   * The frame clock in seconds (`FrameInput.timeSec`), wrapped at `TEXTURE_SCROLL_PERIOD_S`: what a scrolling texture (a TextureVelocity part, retail `CPhysics::UpdateTexVelocity @ 00509820`)
   * multiplies its velocity by. Absent: the input carries none (0), and nothing scrolls.
   */
  timeSec?(): number;
  /** Particle records on the card (perf/gpuParticles.ts): false = the attribute path for every emitter this frame (`FrameInput.particleRecords`). Absent: the input carries none. */
  particleRecords?(): boolean;
  /** Passive grass (grassHost.ts): this frame's `FrameInput.grass` given the frame clock just read (the sway's `timeSec`), or null. Absent: no grass. */
  grass?(timeSec: number): GrassInput | null;
  /** Far scenery (acgl2 far/FarScenery.ts): this frame's `FrameInput.farScenery`, or null. Absent: none. */
  farScenery?(): FarInput | null;
  /** Falling rain drops (acgl2 rain/RainPass.ts): this frame's `FrameInput.rain`, or null. Absent: none. */
  rain?(): RainInput | null;
  /** The sky clock and draw-state switches (A4.5): a reused object, read each frame acgl2 draws the sky objects. Absent: the input carries no sky. */
  sky?(): SkyFrameInput;
}

/**
 * The camera arrays on their own (no frame input): for the dungeon flood, whose answer the objects and emitters ask for before the cell feed's own frame runs. These are the
 * camera record's own `cellCamera` arrays (acgl2's view, projection and position, derived by `CameraRecord.update`), so there is nothing to write: `write` hands them back.
 */
export class CellCameraArrays {
  write(camera: CameraRecord): CellCamera { return camera.cellCamera; }
}

/**
 * The FrameInput for the world camera. Reused buffers: the object is valid until the next call, which is how acgl2 reads it
 * (beginFrame copies what it keeps). Every colour is RETAIL's raw gamma-space value, as acgl2's Frame block wants:
 *   - sun direction, colour * intensity, ambient colour * intensity and `objectAmbientScale` = the sky lights record (SkyboxRenderer writes dir_color and the level verbatim; the ambient is the LANDSCAPE value, `objectAmbientScale` the object factor);
 *   - fog = the sky fog record's raw display bytes, near and far, or null when the record says the fog is off (the DisableDistanceFog option, Map View).
 * `view`, `proj` and `cameraPos` are the camera record's `cellCamera` arrays: the f64 view from the camera's pose (a Float32 camera position loses metres far from the origin).
 *
 * THE MIRROR. The renderer draws through the CORE.18 world mirror: the record's `projection` carries a clip-x reflection so Dereth is not its own east-west
 * mirror image. acgl2's contract is the other split: the f64 `view` carries the AC -> Y-up mirror (an eye-space x reflection) and `proj` is a plain perspective,
 * and its meshes are wound for that (back faces culled). `CameraRecord.update` converts: view = diag(-1,1,1,1) * (camera view) (row 0 negated) and proj = the
 * projection with its clip reflection taken back out (row 0 negated again). proj * view is then the same clip transform three draws with (exactly, for a symmetric
 * frustum - the renderer sets no view offset), so placement and winding agree with three's frame.
 */
export class FrameInputBuilder {
  private readonly view: Float64Array;
  private readonly proj: Float32Array;
  private readonly cameraPos: Float64Array;
  private readonly sunDir = new Float32Array(3);
  private readonly sunColor = new Float32Array(3);
  private readonly ambient = new Float32Array(3);
  private readonly fogColor = new Float32Array(3);
  private readonly fogRec: SkyFogRecord;
  private readonly lightsRec: SkyLightsRecord;
  private readonly glowRec: GlowRecord;
  private readonly detailFadeRec: DetailFadeRecord;
  private readonly fogOriginRec: FogOriginRecord;
  private readonly foliageRec: FoliageRecord;
  private readonly contactRec: ContactShadowRecord;
  private readonly mipChainRec: MipChainRecord;
  private readonly waterRec: WaterRecord;
  /** The `FrameInput.water` object, reused each frame (the input carries it only while the level is above 0). */
  private readonly waterIn = {
    level: 0, time: 0, loadRadius: 0, skyH: new Float64Array(3), skyZ: new Float64Array(3), skyOk: false,
    sunDir: new Float64Array([0, 1, 0]), sunGlint: new Float64Array(3), night: 0, moonDir0: new Float64Array([0, 1, 0]), moon0: 0, moonDir1: new Float64Array([0, 1, 0]), moon1: 0, rawTime: 0, foamStrength: -1,
  };
  private readonly farShadingRec: FarShadingRecord;
  private readonly softGlowRec: SoftGlowRecord;
  private readonly multiPassAlphaRec: MultiPassAlphaRecord;
  private readonly hemiRec: HemiRecord;
  private readonly hazeRec: HazeRecord;
  private readonly gradeRec: GradeRecord;
  private readonly cam: CellCamera;
  private readonly anchorSrc: DistanceAnchorView;
  private readonly anchorPos = new Float64Array(3);
  private readonly anchorBlock = new Int32Array(2);
  private readonly anchorChar = new Float64Array(3);
  private readonly out: FrameInput;
  private frameNo = 0;

  constructor(private readonly src: FrameInputSources) {
    this.cam = src.camera.cellCamera;
    this.view = this.cam.view; this.proj = this.cam.proj; this.cameraPos = this.cam.cameraPos;
    this.fogRec = src.fog ?? sharedFog;
    this.lightsRec = src.lights ?? sharedLights;
    this.glowRec = src.glow ?? sharedGlow;
    this.detailFadeRec = src.detailFade ?? sharedDetailFade;
    this.fogOriginRec = src.fogOrigin ?? sharedFogOrigin;
    this.foliageRec = src.foliage ?? sharedFoliage;
    this.contactRec = src.contactShadows ?? sharedContact;
    this.mipChainRec = src.mipChain ?? sharedMipChain;
    this.waterRec = src.water ?? sharedWater;
    this.farShadingRec = src.farShading ?? sharedFarShading;
    this.softGlowRec = src.softGlow ?? sharedSoftGlow;
    this.multiPassAlphaRec = src.multiPassAlphaEffect ?? sharedMultiPassAlpha;
    this.hemiRec = src.hemi ?? sharedHemi;
    this.hazeRec = src.haze ?? sharedHaze;
    this.gradeRec = src.grade ?? sharedGrade;
    this.anchorSrc = src.anchor ?? distanceAnchor;
    this.out = {
      view: this.view, proj: this.proj, cameraPos: this.cameraPos,
      env: {
        sunDir: this.sunDir, sunColor: this.sunColor, ambient: this.ambient, objectAmbientScale: 1,
        fog: null,
      },
      degMul: 0, outputSrgb: true, frameNo: 0,
    };
  }

  /**
   * The camera half of `build`, on its own: the `view`, `proj` and `cameraPos` arrays `build` hands acgl2 (the record's own, already current). The cell feed reads them before
   * `build` runs in the frame (the cell sources need the camera arrays first).
   */
  cameraArrays(): CellCamera { return this.cam; }

  /** `sky`: acgl2 draws the sky objects this frame, so the input carries the sky state (the host's `sky` source). */
  build(outputSrgb: boolean, sky = false): FrameInput {
    const lights = this.lightsRec;

    this.sunDir[0] = lights.sunDir[0]; this.sunDir[1] = lights.sunDir[1]; this.sunDir[2] = lights.sunDir[2];
    const si = lights.sunIntensity, ai = lights.ambientIntensity;
    this.sunColor[0] = lights.sunColor[0] * si; this.sunColor[1] = lights.sunColor[1] * si; this.sunColor[2] = lights.sunColor[2] * si;
    this.ambient[0] = lights.ambientColor[0] * ai; this.ambient[1] = lights.ambientColor[1] * ai; this.ambient[2] = lights.ambientColor[2] * ai;

    const env = this.out.env;
    env.objectAmbientScale = lights.objectAmbientScale;
    const fog = this.fogRec;
    if (fog.on) {
      this.fogColor[0] = fog.color[0]; this.fogColor[1] = fog.color[1]; this.fogColor[2] = fog.color[2];
      env.fog = { color: this.fogColor, near: fog.near, far: fog.far };
    } else env.fog = null;

    const an = this.anchorSrc;
    if (an.placed && !an.suspended) {
      this.anchorPos[0] = an.pos[0]; this.anchorPos[1] = an.pos[1]; this.anchorPos[2] = an.pos[2];
      this.anchorBlock[0] = an.block[0]; this.anchorBlock[1] = an.block[1];
      this.anchorChar[0] = an.char[0]; this.anchorChar[1] = an.char[1]; this.anchorChar[2] = an.char[2];
      this.out.anchorPos = this.anchorPos; this.out.anchorBlock = this.anchorBlock; this.out.anchorChar = this.anchorChar;
    } else { this.out.anchorPos = undefined; this.out.anchorBlock = undefined; this.out.anchorChar = undefined; }
    this.out.degMul = this.src.degMul();
    this.out.degradeDistance = this.src.degradeDistance();
    this.out.objectDistance2dSq = this.src.objectDistance2dSq ? this.src.objectDistance2dSq() : undefined;
    this.out.particleDistance2dSq = this.src.particleDistance2dSq ? this.src.particleDistance2dSq() : undefined;
    this.out.controllerDegMul = this.src.controllerDegMul ? this.src.controllerDegMul() : undefined;
    this.out.ac1999LightCaps = this.src.ac1999LightCaps ? this.src.ac1999LightCaps() : undefined;
    this.out.landscapeTexScale = this.src.landscapeTexScale();
    this.out.glowGain = this.glowRec.gain;
    this.out.detailFade = this.detailFadeRec.on;
    this.out.fogFromCharacter = this.fogOriginRec.on; // distance rule: Enhanced presets fog per pixel from the character (the core also needs an anchor); Classic leaves it off
    this.out.foliageA2c = this.foliageRec.on;
    this.out.contactShadows = this.contactRec.active ? this.contactRec : null; // Enhanced V3: the host wrote a list this frame (Low / Medium), else the frame carries none
    const wr = this.waterRec;
    if (wr.level > 0) {
      const w = this.waterIn;
      w.level = wr.level; w.time = wr.time; w.loadRadius = wr.loadRadius; w.skyOk = wr.skyOk;
      for (let i = 0; i < 3; i++) { w.skyH[i] = wr.skyH[i]; w.skyZ[i] = wr.skyZ[i]; }
      if (wr.level >= 2) { // the level 2 inputs (E12)
        for (let i = 0; i < 3; i++) { w.sunDir[i] = wr.sunDir[i]; w.sunGlint[i] = wr.sunGlint[i]; w.moonDir0[i] = wr.moonDir0[i]; w.moonDir1[i] = wr.moonDir1[i]; }
        w.night = wr.night; w.moon0 = wr.moon0; w.moon1 = wr.moon1; w.rawTime = wr.rawTime; w.foamStrength = wr.foamStrength;
      }
      this.out.water = w;
    } else this.out.water = undefined;
    this.out.hemi = this.hemiRec.on;
    this.out.sway = this.foliageRec.on;
    this.out.haze = this.hazeRec.on;
    this.out.hazeFade = this.hazeRec.fade;
    this.out.weaponGlowGain = this.glowRec.weaponGain;
    this.out.hdrCeiling = this.gradeRec.hdrCeiling;
    this.out.gradeParams = this.gradeRec.vivid ? this.gradeRec.params : null; // W1 vividGrade: the inline grade's parameters (the frame drops them with the inline grade)
    this.out.anisotropy = this.src.anisotropy();
    this.out.fullMipChain = this.mipChainRec.full;
    // The retail graphics option rows beyond the four above (optionSources.ts owns what each means); a source the host did not give is the field's default.
    const src = this.src;
    this.out.mipFilter = src.mipFilter ? src.mipFilter() : 'linear';
    this.out.mipBias = src.mipBias ? src.mipBias() : 0;
    this.out.environmentTextureShift = src.environmentTextureShift ? src.environmentTextureShift() : 0;
    this.out.environmentHighRes = src.environmentHighRes ? src.environmentHighRes() : null;
    this.out.farLodScheme = src.farLodScheme ? src.farLodScheme() : 'retail';
    this.out.farShading = this.farShadingRec.on;
    this.out.softGlow = this.softGlowRec.fadeM;
    this.out.particleRecords = src.particleRecords ? src.particleRecords() : undefined;
    this.out.detailTexturing = src.detailTexturing ? src.detailTexturing() : false;
    this.out.landscapeDetailTextures = src.landscapeDetailTextures ? src.landscapeDetailTextures() : true;
    // The retail Options row (Render.MultiPassAlpha) OR the `multiPassAlpha` effect: either draws the clip list blended (acgl2 draw/Pipelines.ts makeMultiPassAlphaPipelines). `||` short-circuits: no call when the effect is on.
    this.out.multiPassAlpha = this.multiPassAlphaRec.on || (src.multiPassAlpha ? src.multiPassAlpha() : false);
    this.out.multiPassAlphaDepthFirst = this.multiPassAlphaRec.depthFirst; // the `mpaDepthFirst` debug switch (default true); acgl2 only reads it while Multiple Pass Alpha is on
    this.out.multiPassAlphaDepthCut = this.multiPassAlphaRec.depthCut; // the `mpaDepthCut` debug value (default MULTI_PASS_ALPHA_DEPTH_CUT)
    if (src.timeSec) this.out.timeSec = src.timeSec();
    this.out.grass = src.grass ? src.grass(this.out.timeSec ?? 0) : null;
    this.out.farScenery = src.farScenery ? src.farScenery() : null;
    this.out.rain = src.rain ? src.rain() : null;
    this.out.sky = sky && src.sky ? src.sky() : undefined;
    this.out.outputSrgb = outputSrgb;
    this.out.frameNo = ++this.frameNo;
    return this.out;
  }
}
