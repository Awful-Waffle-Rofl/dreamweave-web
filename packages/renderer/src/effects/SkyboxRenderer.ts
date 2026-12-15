import * as THREE from 'three';
import type { SkyDesc, SkyTimeOfDay, DayGroup, GameTime, SkyObject } from '@ac/dat-parser/file-types/RegionDesc.js';
import { PortalFileType } from '@ac/dat-parser/DatFileType.js';
import type { ModelRenderer } from '../models/ModelRenderer.js';
import { applyRetailLighting, setSkyDiffuse } from '../models/RetailLighting.js';
import { DUNGEON_AMBIENT_COLOR, DUNGEON_LIGHT_MINIMUM, LSCAPE_LIGHT_MINIMUM, setRetailLightLevels, lightColourRule,
  retailObjectAmbientScale } from '@ac/world-geom/lightingMath.js';
import { skyGradient as sharedGradient, type SkyGradientRecord } from '@ac/world-geom/records/skyGradient.js';
import { skyFog as sharedFog, skyLights as sharedLights, setSunDir, resetSkyLightsToStart, type SkyFogRecord, type SkyLightsRecord } from '@ac/world-geom/records/skyLight.js';
import { skyDiscs as sharedDiscs, skyDiscKind, setSkyDiscs, type SkyDisc, type SkyDiscRecord } from '@ac/world-geom/records/skyDisc.js';
import { skyLayers as sharedLayers, setSkyLayers, type SkyLayer, type SkyLayersRecord } from '@ac/world-geom/records/skyLayers.js';
import { SkyObjectsFrame, skyCloudScroll } from '@ac/world-geom/skyFrame.js';
import { isDreamWeave } from '../dreamweave/edition.js';
import { followViewerFrame } from '../dreamweave/world/skyFollow.js';
import { additiveSkyQuadMap } from '../dreamweave/world/skyQuadEdge.js';
import {
  retailDayGroupIndex, absoluteDayFromClock, aceEmuTicksNow, findTimeSlot, skyArgbToRgb, skyLightTick, skyFogTick, skySunDirection,
  skyDirBrightnessAt, skyReplaceAt, applySkyReplace, skyObjectFlags, skyObjectHiddenByState, skyAfterPassDrawn,
  skyObjectHasArc, skyObjectArcAngle, skyObjectStaticRotate, skyObjectDrawState, stepOverrideTransition, skyTickSchedule, skySetupWindowOpen, skyObjectFrameRaw, ENVIRON_OVERRIDE_TRANSITION_STEP,
  RETAIL_INITIAL_SUNLIGHT, RETAIL_INITIAL_SUNLIGHT_BRIGHTNESS, RETAIL_DEFAULT_DEVICE_FOG, ACE_EMU_EPOCH_MS,
  type EnvironOverride, type SkyFogExtension, type SkyMaterialState, type SkyObjectFrameRaw, type SkyTickSchedule, type SkyTickDue, type SkyObjectDrawState,
} from '@ac/world-geom/skyState.js';

/**
 * The sky STATE evaluation (keyframe lighting and fog, the day group, sky object visibility and placement) lives in
 * @ac/world-geom/skyState.ts, three-free, so acgl2 shares it; this file applies its raw results to three.js objects.
 *
 * The colour bytes are stored RAW (no sRGB-to-linear decode): retail multiplied them against 8-bit texels in gamma space, and the
 * RetailLighting shader patch consumes light colours as those same gamma-space factors. Anything that three.js will itself
 * convert to the output colour space (fog, scene background) must go through `setSrgbFromRaw` instead.
 */


/**
 * CORE.17.e - write a raw-byte colour (see above) into a managed THREE.Color so that, after three.js's working-to-output
 * conversion, the DISPLAYED value is the DAT byte. Used for fog + background: D3D8 blended the fog colour bytes straight into
 * the frame.
 */
function setSrgbFromRaw(target: THREE.Color, raw: { r: number; g: number; b: number }): void {
  target.setRGB(raw.r, raw.g, raw.b, THREE.SRGBColorSpace);
}

// The pure sky state moved to @ac/world-geom/skyState.ts; these names stay importable from here.
export type { EnvironOverride, SkyMaterialState };
export {
  ENVIRON_OVERRIDE_TRANSITION_STEP, retailDayGroupIndex, absoluteDayFromClock, ACE_EMU_EPOCH_MS, aceEmuTicksNow,
  RETAIL_INITIAL_SUNLIGHT, RETAIL_INITIAL_SUNLIGHT_BRIGHTNESS, RETAIL_DEFAULT_DEVICE_FOG, skyReplaceAt, applySkyReplace,
};

/**
 * Optional fog-distance rewrite (Enhanced Graphics haze). Receives the
 * keyframe near/far; an environs override still blends over its result.
 */
export type FogExtension = SkyFogExtension;

/**
 * DECOMP.camera-far-plane — retail `GameSky::Draw` @ 00506ff0 draws the sky
 * set alone with `Render::set_zfar(Render::zfar × 4)` (DEPTHTEST_ALWAYS), so
 * native sky domes out to ~10,087 m fit its frustum. We draw the sky in the
 * world camera's zfar frustum instead; the sky set is camera-centred (so a
 * uniform scale is invisible in perspective) and scaling it by 1/4 maps
 * retail's sky frustum exactly onto ours.
 */
const SKY_ZFAR_MULTIPLIER = 4;
const SKY_OBJ_SCALE = 1 / SKY_ZFAR_MULTIPLIER;

/** A lit sky sub-mesh material and its Surface's starting Emissive. */
interface LitSkyMaterial {
  material: THREE.MeshLambertMaterial;
  surfaceLuminosity: number;
}

/** Entry tracking a loaded sky object mesh. */
interface SkyObjectEntry {
  mesh: THREE.Group;
  skyObj: SkyObject;
  index: number;
  /** VISUAL.night-sky-vs-retail — retail-lit materials (every surface, DAT
   *  Additive ones included — BUG.rain-invisible-thunder-audible). */
  litMaterials: LitSkyMaterial[];
  /** VISUAL.night-sky-vs-retail — sticky GameSky::UseTime material state. */
  state: SkyMaterialState;
  /** CORE.9.d — the transparent=-1 sky object (e.g. the Sunny sky box
   *  0x10015ee) IS the sky: retail draws it opaque, unlit, with
   *  Emissive = luminosity/100 (decomp ~399334/253765, GameSky::UseTime).
   *  It replaces the procedural gradient as the base sky layer. */
  isBaseSky: boolean;
  /** CORE.9.d — static overlay dome (no arc, no scroll, replace-driven):
   *  the star dome 0x10015ef layers over the base sky with opacity from
   *  SkyObjectReplace.transparent (0=opaque night .. 100=invisible day)
   *  and lum=0 meaning "draw the texture as-is" (no emissive scaling). */
  isStaticOverlay: boolean;
  /** CORE.9 — SkyObject.properties bit 0x4: weather object (retail draws it
   *  only while LScape::weather_enabled — GameSky::Draw / MakeObject). */
  isWeather: boolean;
  /** CORE.9.a — properties bit 0x2 on a before-sky object: retail skips the
   *  draw while the server's EnvironChange fog override is active
   *  (GameSky::Draw checks LScape::m_override_enabled + props&2 for the
   *  before-sky pass only — cloud banks vanish under admin fog). */
  hideOnFogOverride: boolean;
}

/**
 * CORE.9.a — playback engine for SETUP (0x02) sky objects. The day-group
 * timeline activates/deactivates them; each active one plays its Setup's
 * DefaultScript against the given anchor (retail CPhysicsObj::makeObject →
 * InitDefaults → play_script_internal), which carries the Rainy groups'
 * ambient rain-sound loops, the 30s thunder/lightning cycle, and the
 * always-on sky particle emitters. Wired to PhysicsScriptPlayer in main.ts.
 */
export interface SkySetupScriptEngine {
  /** Called when a Setup sky object's time window opens. */
  start(anchor: THREE.Object3D, setupId: number): void;
  /** Called when the window closes — must cancel loops (CallPES timers). */
  stop(anchor: THREE.Object3D): void;
}

/** CORE.9.a — one SETUP sky object slot from the day-group timeline. */
/**
 * VISUAL.night-sky-vs-retail.a — a sky object's physics frame, as
 * `GameSky::UpdatePosition` @ 00506dd0 sets it on every `SmartBox::
 * set_viewer` (via LScape::set_sky_position): the object takes the VIEWER's
 * cell id, but its origin stays where GameSky::UseTime put it — (0, 0, 0)
 * of that cell's landblock (`Frame::interpolate_origin(…, 0.0)`). Only a
 * weather object (props&0x4) takes the viewer's origin, at z −120 unless
 * props&0x8. Three.js axes: `cell` is the viewer landblock's world origin,
 * `local` the frame origin inside it.
 */
export interface SkyObjectFrame {
  local: THREE.Vector3;
  cell: THREE.Vector3;
}

const scratchFrame: SkyObjectFrameRaw = { cellX: 0, cellY: 0, cellZ: 0, localX: 0, localY: 0, localZ: 0 };

/** GameSky::UpdatePosition @ 00506dd0 for one sky object (see SkyObjectFrame; the math is skyObjectFrameRaw). */
export function skyObjectFrame(properties: number, viewer: THREE.Vector3, out: SkyObjectFrame): SkyObjectFrame {
  const f = skyObjectFrameRaw(properties, viewer.x, viewer.y, viewer.z, scratchFrame);
  out.cell.set(f.cellX, f.cellY, f.cellZ);
  out.local.set(f.localX, f.localY, f.localZ);
  return out;
}

interface SetupSkyEntry {
  /** Empty anchor inside the sky group — scripts fire sounds at its world
   *  position; its userData carries the sky object's frame (skyFrame) and
   *  draw pass (skyPass) for the particle emitters its script creates. */
  anchor: THREE.Group;
  skyObj: SkyObject;
  index: number;
  setupId: number;
  isWeather: boolean;
  /** Whether the engine has an active playback for this slot. */
  active: boolean;
}

/**
 * SkyboxRenderer — DAT-data-driven skybox with day/night cycle.
 *
 * Uses RegionDesc.skyInfo (SkyDesc) for all lighting, fog, and color parameters.
 * Falls back to reasonable defaults if no sky data is provided.
 *
 * timeOfDay: 0.0 = midnight, ~0.5 = noon, 1.0 = midnight.
 */
export class SkyboxRenderer {
  /** The lights record the light tick writes (the shared one the frame reads unless `setLights` links another). */
  private lightsRec: SkyLightsRecord = sharedLights;
  private sceneBackground: THREE.Color | null = null;
  /** The fog record the fog tick writes (the shared one the frame reads unless `setFog` links another). */
  private fogRec: SkyFogRecord = sharedFog;
  private timeOfDay = 0.5;
  /** The gradient's colours (linear, three's working space): the light tick writes them, `publishGradient` copies them into the record acgl2 draws from. */
  private readonly gradTop = new THREE.Color(0x87ceeb);
  private readonly gradBottom = new THREE.Color(0x446688);

  /** The active DayGroup selected from SkyDesc. */
  private activeDayGroup: DayGroup | null = null;
  /** CORE.17.r — DAT index held by pinDayGroup(); null = the day hash rules. */
  private pinnedDayGroup: number | null = null;
  /** CORE.17.r — the absolute Derethian day the active group was hashed from. */
  private absoluteDay = 0;
  /** CORE.17.r — GameTime.daysPerYear / zeroYear for CalcDayBegin (EoL: 360 / 10). */
  private daysPerYear = 360;
  private zeroYear = 10;
  /** GAP.3 — retained so day-boundary re-rolls can reselect a group. */
  private skyDesc: SkyDesc | null = null;

  /** Full day cycle duration in seconds. From GameTime.dayLength or default 3600. */
  private dayDuration = 3600;

  /** BUG.daynight-phase-not-server-synced — GameTime.zeroTimeOfYear from the
   *  DAT (EoL portal.dat: 3600). Retail GameTime::CalcDayBegin (005a6400)
   *  offsets the clock by this before slicing it into days. */
  private zeroTimeOfYear = 0;

  /** BUG.daynight-phase-not-server-synced — the game clock (server
   *  PortalYearTicks, seconds on the Derethian calendar), advanced locally
   *  each frame and corrected by TimeSync headers. null until the first
   *  sync — solo mode free-runs the phase like before. */
  private gameClockTicks: number | null = null;

  /** Sky objects (clouds, sun, moon, stars, weather layers) from DAT. */
  private skyObjectGroup: THREE.Group | null = null;
  private skyObjectEntries: SkyObjectEntry[] = [];
  /**
   * The sun and moon discs (C4-sk layer 1): no three mesh or pivot. Their sky objects are not built into `skyObjectGroup`; `discRec` (records/skyDisc.ts) carries what the readers need, and
   * `discFrame` is the world-geom evaluator (the one acgl2's sky pass runs) over this day group with only the discs drawable, so their state each frame is `SkyObjectsFrame`'s.
   */
  private discFrame: SkyObjectsFrame | null = null;
  private discIndex: number[] = [];
  /** The layers' evaluator (C4-sk layer 3), over the layer objects of the day group; null without layers. */
  private layerFrame: SkyObjectsFrame | null = null;
  /** Accumulated time for cloud UV scrolling. */
  private cloudUvTime = 0;
  /** CORE.9 — retail LScape::weather_enabled: gates properties&0x4 sky
   *  objects (rain domes etc.). Wired to DisableMostWeatherEffects. */
  private weatherEnabled = true;
  /** CORE.9.a — SETUP sky object slots (sound/particle scripts). */
  private setupSkyEntries: SetupSkyEntry[] = [];
  /** SmartBox::is_player_outside @ 00451e80 — the PLAYER's cell (not the
   *  camera's) is an outdoor cell. Gates the after-sky pass (setPlayerOutside). */
  private playerOutside = true;
  /** The last viewer position updateSkyObjectPositions saw (Render::viewer_pos). */
  private readonly skyViewer = new THREE.Vector3();
  /** Scratch frame for placing the sky meshes (updateSkyObjectPositions). */
  private readonly meshFrame: SkyObjectFrame = { local: new THREE.Vector3(), cell: new THREE.Vector3() };
  private setupScriptEngine: SkySetupScriptEngine | null = null;
  /** CORE.9.a — mirrors retail LScape::m_override_enabled (the server's
   *  EnvironChange fog override): hides props&0x2 before-sky cloud banks. */
  private fogOverrideActive = false;

  /** DECOMP.environs-* — LScape::m_override_* (null = m_override_enabled false). */
  private environOverride: EnvironOverride | null = null;
  /** LScape::m_override_transition. */
  private overrideTransition = 0;
  /** Null = retail fog distances. */
  private fogExtension: FogExtension | null = null;
  /** The last fog tick's world_fog, see `worldFogActive`. */
  private worldFogOn = true;
  /**
   * What the last EXTENDED fog tick would have shown without the extension (the keyframe near/far through the same
   * override blend at the same transition), plus what it did show. null when the last fog tick ran with no extension.
   * restoreRetailFog writes it back when no fog tick will run to do so (sealed interior, distance fog off).
   */
  private lastRetailFog: { near: number; far: number; shownNear: number; shownFar: number } | null = null;
  /**
   * DECOMP.lighting-tick-cadence — retail Timer::cur_time (seconds of
   * update() time) and LScape's static next_tick / next_light_tick.
   */
  private tickClock = 0;
  private readonly sched: SkyTickSchedule = { nextTick: 0, nextLightTick: 0 };
  private readonly tickDue: SkyTickDue = { tick: false, light: false };
  /** Scratch for skyObjectHiddenByState / skyObjectDrawState: no per-frame allocation. */
  private readonly hideState = { weatherEnabled: true, playerOutside: true, fogOverrideActive: false };
  private readonly drawState: SkyObjectDrawState = { emissive: 0, diffuse: 1, opacity: 1, visible: true };
  /** The sun brightness the last light tick applied (fallback sky gradient). */
  private litDirBright = 0;

  /** Cached interpolation colors to avoid per-frame allocations. */
  private readonly tmpFogColor = new THREE.Color();
  private readonly tmpFallbackFog = new THREE.Color();

  constructor(skyDesc?: SkyDesc | null, gameTime?: GameTime | null, private readonly gradient: SkyGradientRecord = sharedGradient, private readonly discRec: SkyDiscRecord = sharedDiscs, private readonly layerRec: SkyLayersRecord = sharedLayers) {
    // The gradient sphere is acgl2's draw (records/skyGradient.ts); three keeps only its colours and its place.
    this.publishGradient();
    resetSkyLightsToStart(this.lightsRec); // a new renderer starts from the pre-tick lights, as its own three lights did

    if (gameTime && gameTime.dayLength > 0) {
      this.dayDuration = gameTime.dayLength;
      if (Number.isFinite(gameTime.zeroTimeOfYear)) this.zeroTimeOfYear = gameTime.zeroTimeOfYear;
      if (gameTime.daysPerYear > 0) this.daysPerYear = gameTime.daysPerYear;
      if (Number.isFinite(gameTime.zeroYear)) this.zeroYear = gameTime.zeroYear;
    }

    // Initialize from DAT data. CORE.17.r — the day group is the retail hash
    // of today's absolute day (SkyDesc::CalcPresentDayGroup), seeded from the
    // clock ACE would report now; the first TimeSync re-derives it from the
    // server's own clock (normally the same day).
    this.skyDesc = skyDesc ?? null;
    if (skyDesc && skyDesc.dayGroups.length > 0) {
      this.absoluteDay = this.absoluteDayOf(aceEmuTicksNow());
      this.activeDayGroup = skyDesc.dayGroups[retailDayGroupIndex(this.absoluteDay, skyDesc.dayGroups.length)];
      console.log(`[Sky] Day group for day ${this.absoluteDay}: "${this.activeDayGroup.dayName}" #${this.dayGroupIndex} (${this.activeDayGroup.skyTime.length} time entries, ${this.activeDayGroup.skyObjects.length} sky objects)`);
    }
  }

  /** CORE.17.r — retail GameTime::CalcDayBegin for this region's GameTime. */
  private absoluteDayOf(ticks: number): number {
    return absoluteDayFromClock(ticks, {
      zeroTimeOfYear: this.zeroTimeOfYear, zeroYear: this.zeroYear,
      dayLength: this.dayDuration, daysPerYear: this.daysPerYear,
    });
  }

  /**
   * CORE.17.r — retail SkyDesc::CalcPresentDayGroup for an absolute day: on a
   * new day the group is the day's hash (unless pinned); a CHANGED group
   * fires onDayGroupChange so main.ts recreates the sky object set
   * (GameSky::CreateDeletePhysicsObjects).
   */
  private useDay(absoluteDay: number): void {
    if (absoluteDay === this.absoluteDay) return;
    this.absoluteDay = absoluteDay;
    const groups = this.skyDesc?.dayGroups ?? [];
    if (groups.length === 0 || this.pinnedDayGroup !== null) return;
    const next = groups[retailDayGroupIndex(absoluteDay, groups.length)];
    if (next === this.activeDayGroup) return;
    this.activeDayGroup = next;
    console.log(`[Sky] New day ${absoluteDay} — day group: "${this.dayGroupName}" #${this.dayGroupIndex}`);
    this.onDayGroupChange?.(this.dayGroupName);
  }

  /** CORE.17.r — the absolute Derethian day the active group was hashed from. */
  get currentAbsoluteDay(): number {
    return this.absoluteDay;
  }

  /**
   * BUG.daynight-phase-not-server-synced — sync the game clock to the
   * server's PortalYearTicks (from the TimeSync packet header, sent every
   * ~20s by ACE). Mirrors retail Timer::set_time (0040f840): the clock only
   * moves FORWARD — a server value behind our current estimate is ignored,
   * so the sky never visibly jumps backward on jittery syncs.
   */
  syncGameClock(serverTicks: number, anchor = false): void {
    if (!Number.isFinite(serverTicks) || serverTicks < 0) return;
    // An anchor (the 1999 connect grant's time_zero_start_delta, PW-1) replaces the clock: it is a
    // new session's whole clock, not a sync of the running one.
    if (anchor || this.gameClockTicks === null || serverTicks > this.gameClockTicks) {
      this.gameClockTicks = serverTicks;
    }
    // BUG.login-sky-wrong-day — the server's day takes over at once, not on
    // the next frame: the group seeded from the wall-clock estimate (a local
    // ACE whose clock stopped while its VM slept ran 31 days behind it) had
    // already built its sky objects, and a Rainy one started its thunder
    // script before the re-roll. Retail sets Timer from the server before
    // the sky exists.
    this.useDay(this.absoluteDayOf(this.gameClockTicks));
  }

  /** LScape::min_ambient, the floor on the DAT ambient (end of retail: LSCAPE_LIGHT_MINIMUM). */
  private minAmbient = LSCAPE_LIGHT_MINIMUM;
  /** The era's sky cadence (EraWorldRules.skyObjectsOnTick): sky objects only on the 0.8 s tick. */
  skyObjectsOnTick = false;

  /** LScape::min_ambient (the floor the light tick holds the region ambient to). */
  get landscapeMinAmbient(): number { return this.minAmbient; }

  /**
   * LScape_SetMinBrightness @ 0x441d91 (1999): set the floor and zero both throttle clocks, so the
   * next update re-lights at once.
   */
  setLandscapeMinAmbient(level: number): void {
    if (!Number.isFinite(level) || level === this.minAmbient) return;
    this.minAmbient = level;
    this.sched.nextTick = 0;
    this.sched.nextLightTick = 0;
  }

  /** Current game clock estimate (null before the first server sync). */
  get gameClock(): number | null {
    return this.gameClockTicks;
  }

  /**
   * Day-cycle phase for a game-clock value, per retail GameTime::CalcDayBegin
   * + UseTime: phase = ((ticks + zeroTimeOfYear) mod dayLength) / dayLength.
   */
  private phaseFromClock(ticks: number): number {
    const t = (ticks + this.zeroTimeOfYear) % this.dayDuration;
    return ((t + this.dayDuration) % this.dayDuration) / this.dayDuration;
  }

  /**
   * Load sky object meshes (clouds, sun, moon, stars, sky dome) from DAT.
   * Call after constructor with ModelRenderer/SetupModelRenderer available.
   */
  initSkyObjects(modelRenderer: ModelRenderer): void {
    if (!this.activeDayGroup || this.activeDayGroup.skyObjects.length === 0) return;

    this.skyObjectGroup = new THREE.Group();
    this.skyObjectGroup.name = 'sky_objects';
    const discs: SkyDisc[] = [];
    const layers: SkyLayer[] = [];
    this.layerRec.fogOverride = this.fogOverrideActive;
    const drawable = new Uint8Array(this.activeDayGroup.skyObjects.length);
    const layerDrawable = new Uint8Array(this.activeDayGroup.skyObjects.length);
    this.layerRec.visible = true;

    for (let i = 0; i < this.activeDayGroup.skyObjects.length; i++) {
      const skyObj = this.activeDayGroup.skyObjects[i];
      const gfxId = skyObj.defaultGFXObjectId;
      if (!gfxId) continue;

      const highByte = (gfxId >> 24) & 0xff;

      // CORE.9.a — SETUP (0x02) sky objects are script carriers, not domes:
      // every EoL day group's timeline holds Setups whose single part
      // (0x10001ec, a 3-vertex placeholder tri) exists only to host the
      // Setup's DefaultScript — the Rainy groups' ambient rain-sound loops
      // (0x2000588/0x2000589 → PES 0x33000428/0x3300042c, 2.8s ping-pong
      // CallPES pairs), the 30s self-looping thunder+lightning cycle
      // (0x2000ba6 → 0x33000453), and the always-on sky particle spawner
      // (0x2000714 → 0x330007db). Track them as timeline slots; the wired
      // engine plays/stops the DefaultScript on window transitions (retail
      // CPhysicsObj::makeObject → InitDefaults → play_script_internal;
      // GameSky::CreateDeletePhysicsObjects creates/destroys per window).
      // The placeholder tri itself is not rendered.
      if (highByte === PortalFileType.Setup) {
        const setupProps = (skyObj.properties ?? 0) >>> 0;
        const anchor = new THREE.Group();
        anchor.name = `sky_setup_${i}_0x${gfxId.toString(16).padStart(8, '0')}`;
        // CORE.9.b — mark the anchor as sky-cell-resident so script-spawned
        // particle emitters are parented to it (following the camera like
        // retail's before/after_sky_cell) instead of being dropped into the
        // scene at whatever world position the anchor held at spawn time.
        anchor.userData.skyTracked = true;
        anchor.userData.skyProps = setupProps; // the carrier's properties (afterWorld = & 1, weather = & 4, & 8): the acgl2 weather emitters rebuild its retail frame from them
        // Enhanced clear nights (dreamweave/gfx/sky/clearNights.ts) keeps retail cover on a day group with weather.
        anchor.userData.skyWeather = (setupProps & 0x4) !== 0;
        // VISUAL.night-sky-vs-retail.a — the object's physics frame
        // (updated with the viewer) and the pass its emitters draw in:
        // before_sky_cell objects draw before the world in index order,
        // after_sky_cell (props&0x1) ones after it (GameSky::Draw).
        anchor.userData.skyFrame = skyObjectFrame(setupProps, this.skyViewer, {
          local: new THREE.Vector3(), cell: new THREE.Vector3(),
        });
        anchor.userData.skyPass = {
          renderOrder: (setupProps & 0x1) !== 0 ? 1000 : -50 + i,
          afterWorld: (setupProps & 0x1) !== 0,
          viewScale: SKY_OBJ_SCALE,
        };
        this.skyObjectGroup.add(anchor);
        this.setupSkyEntries.push({
          anchor, skyObj, index: i, setupId: gfxId,
          isWeather: (setupProps & 0x4) !== 0,
          active: false,
        });
        continue;
      }
      // Skip any other non-GfxObj sky object ids.
      if (highByte !== PortalFileType.GraphicsObject) continue;

      // C4-sk layer 1: the sun and the moons are acgl2's draw and the record's data, not three meshes (no pivot, no material). A model renderer without `skyDisc` (a test's stub)
      // or a GfxObj with no geometry leaves the disc out of the record: acgl2 still draws it from the DAT, and nothing aims at it.
      const discKind = skyDiscKind(gfxId);
      if (discKind) {
        const src = modelRenderer.skyDisc?.(gfxId, discKind);
        if (src) {
          drawable[i] = 1;
          discs.push({
            gfxId, kind: discKind, index: i, begin: skyObj.beginTime, end: skyObj.endTime,
            cx: src.centre[0], cy: src.centre[1], cz: src.centre[2], image: src.image,
            shown: false, rotY: 0, rotZ: 0, posX: 0, posY: 0, posZ: 0,
          });
        }
        continue;
      }

      // CORE.9.d — a transparent=-1 replace marks the base sky object (the
      // day group's sky box, e.g. Sunny 0x10015ee): always visible, drawn
      // opaque as THE sky (retail GameSky before_sky_cell; the old code
      // misread it as a star field and drew it additive+inverted).
      const flags = skyObjectFlags(skyObj, this.activeDayGroup?.skyTime ?? [], i);
      const { isBaseSky, isArc, isCloud } = flags;

      // C4-sk layer 2: a cloud layer (a scrolling object that is not weather) is acgl2's draw and the record's data, not a three pivot (no mesh, no material, no scroll offset): the cloud
      // detail reads its surfaces from the sky layer record. A model renderer without `skyLayer` (a test's stub) or a GfxObj with no geometry leaves the layer out of the record.
      // C4-sk layer 3: the base sky box and the static overlay (the star dome) are the same: record layers, no pivot, no material. The weather objects and the arcs that are not discs stay
      // three's until layer 4.
      if ((isCloud || flags.isBaseSky || flags.isStaticOverlay) && !flags.isWeather) {
        let parts: ReturnType<NonNullable<ModelRenderer['skyLayer']>> = null;
        try { parts = modelRenderer.skyLayer?.(gfxId) ?? null; } catch { parts = null; }
        if (parts) {
          layers.push({ index: i, gfxId, cloud: isCloud, base: flags.isBaseSky, dome: flags.isStaticOverlay, parts, shown: true, opacity: 1 });
          layerDrawable[i] = 1;
        }
        continue;
      }

      let mesh: THREE.Group | null = null;
      try {
        mesh = modelRenderer.createMesh(gfxId);
      } catch { continue; }

      if (!mesh) continue;
      // CORE.9 — SkyObject.properties bits (decomp GameSky::MakeObject/Draw):
      //   0x1 = after-sky object: retail adds it to after_sky_cell and draws
      //         it AFTER the landscape with DEPTHTEST_ALWAYS (rain in front
      //         of terrain), vs the before-sky pass behind the world.
      //   0x2 = hidden while the fog override is active (cloud banks).
      //   0x4 = weather object: created/drawn only while
      //         LScape::weather_enabled (DisableMostWeatherEffects gate).
      const { isWeather, isForeground } = flags;
      // CORE.9.d — static replace-driven overlay (the star dome 0x10015ef:
      // no arc, no scroll): layered over the base sky via alpha, opacity
      // from SkyObjectReplace.transparent. Retail creates and draws EVERY
      // sky object in DAT index order (GameSky::MakeObject makes no class
      // distinction) — the old code skipped these entirely, so stars never
      // rendered.
      const { isStaticOverlay } = flags;

      // Blending mode per sky object type:
      // - Base sky (transparent=-1, e.g. the sky box 0x10015ee): OPAQUE,
      //   unlit — it is the sky itself (retail draws it with
      //   Emissive=luminosity/100 and no blending; additive rendering here
      //   was CORE.9.c's V-line seam + day-bright-night root cause).
      // - Static overlays (star dome): alpha blend with driven opacity.
      // - Arc objects (sun/moon): additive (glow on the sky).
      // - Cloud layers (texVelocity!=0): alpha blend (soft cloud edges)
      // - Weather layers (properties&0x4, e.g. the Rainy rain domes
      //   0x1004c42/0x1004c44): additive per their DAT surface bit.
      const useAdditive = isArc;

      const litMaterials: LitSkyMaterial[] = [];
      mesh.traverse(child => {
        if (child instanceof THREE.Mesh && child.material) {
          const origMat = child.material as THREE.MeshStandardMaterial;
          // CORE.9 — honor the DAT surface's Additive bit (0x10000), which
          // MaterialFactory encodes as a ONE destination factor on the
          // source material (AdditiveBlending = SRCALPHA/ONE, or a custom
          // ONE/ONE without the Alpha bit — surfaceDrawState): the Rainy
          // rain-dome surfaces (e.g. 0x80000c5, type 0x10112) are additive
          // in retail — alpha-blending them washes the streaks out to
          // near-invisibility.
          const srcAdditive = origMat.blending === THREE.AdditiveBlending
            || (origMat.blending === THREE.CustomBlending && origMat.blendDst === THREE.OneFactor);
          // CORE.9 — scrolling layers must own their texture instance:
          // TextureManager caches by texture id, so two sky objects
          // scrolling the same texture (both rain domes share one rain
          // texture at different DAT velocities) would fight over one
          // shared offset — last writer wins.
          let map = origMat.map ?? undefined;
          if (map && isBaseSky) {
            // CORE.9.d — the sky box face textures span exactly one UV tile
            // per face; TextureManager's RepeatWrapping default makes the
            // bilinear filter at the UV 0/1 borders wrap around and blend
            // in the texture's OPPOSITE edge — a bright hairline along
            // every face seam. Clamp the (cloned — the cache instance is
            // shared) texture like a cube-map face.
            map = map.clone();
            map.wrapS = THREE.ClampToEdgeWrapping;
            map.wrapT = THREE.ClampToEdgeWrapping;
            map.needsUpdate = true;
          }
          if (map && isWeather) {
            map = map.clone();
            // Scrolling UVs sample outside [0,1] immediately — the wrap
            // mode must be set BEFORE first upload or the edge texels
            // smear into streak bands (clamp is the three.js default).
            map.wrapS = THREE.RepeatWrapping;
            map.wrapT = THREE.RepeatWrapping;
            if (isWeather) {
              // Mipmapped minification averages the sparse rain-streak
              // texels (0x06003882: white streaks on black) into a flat
              // additive wash; sample the top level only so individual
              // streaks survive, like the retail fixed-function path.
              map.generateMipmaps = false;
              map.minFilter = THREE.LinearFilter;
            }
            map.needsUpdate = true;
          }
          // BUG.moon-halo-square - every arc draws additively, so a texture whose border is not black draws its
          // quad as a square (Moon B's halo): DreamWeave fades it to black at the edge (dreamweave/world/skyQuadEdge.ts).
          if (map && isArc && isDreamWeave()) map = additiveSkyQuadMap(map);
          // VISUAL.night-sky-vs-retail — retail lights every sky object
          // (D3DPolyRender::RenderMeshSubset forces SetFFLighting(true) under
          // GameSky::Draw's sky flag): Emissive (luminosity) + the world
          // ambient + Diffuse · the sun, clamped, × the texel. At night the
          // region's purple ambient (Sunny 0xC864FF × 0.40) is what tints the
          // clouds and dims the stars.
          // BUG.rain-invisible-thunder-audible — DAT Additive surfaces are lit
          // too: RenderMeshSubset @ 0059ca10 sets the FF lighting state with no
          // regard to the surface type, and SetSurface @ 0059c4d0 lets the
          // Additive bit (0x10000) choose only the blend (SRCALPHA/ONE) and the
          // fog. They used to take an unlit path whose brightness was the
          // replace luminosity — 0 at every keyframe for the Rainy rain domes
          // (0x1004c42/0x1004c44), which retail reads as "keep the Surface's
          // own" (0.148, GameSky::UseTime) — floored to 0.1: the streaks
          // were near-invisible while the storm's thunder played. The sun and
          // moon glows (Surface lum 1, no replace) light to full, as before.
          const surface = typeof child.userData.surfaceId === 'number'
            ? modelRenderer.getSurface?.(child.userData.surfaceId) ?? null : null;
          const litMat = new THREE.MeshLambertMaterial({
            map,
            transparent: isBaseSky ? false : isForeground,
            // BUG.rain-invisible-thunder-audible — the polygon's own cull mode
            // (GfxObjMesh: SidesType 1 → DoubleSide), as RenderMeshSubset culls
            // per polygon. The rain domes are SidesType 1 cylinders around the
            // viewer; forced FrontSide, every face seen from inside was culled
            // and no rain ever drew while the storm's thunder played.
            side: origMat.side,
            depthWrite: false,
            depthTest: false,
            // BUG.sky-emitters-fog-on-environs — GameSky::Draw @ 00506ff0
            // draws the sky with SetFFFogEnable(LScape::m_override_enabled)
            // and SetSurface keeps fog off for an Additive (0x10000) surface.
            fog: this.fogOverrideActive && !srcAdditive,
            ...(isBaseSky ? { blending: THREE.NormalBlending } : {
              blending: THREE.CustomBlending,
              blendEquation: THREE.AddEquation,
              blendSrc: THREE.SrcAlphaFactor,
              // Additive: src*a + dst (sun/moon arcs and any DAT Additive
              // surface — the rain streaks); alpha: src*a + dst*(1-a).
              blendDst: (useAdditive || srcAdditive) ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor,
            }),
          });
          applyRetailLighting(litMat, 'sky');
          const surfaceLuminosity = surface?.luminosity ?? 0;
          litMat.emissive.setScalar(surfaceLuminosity);
          litMat.userData.skyDatAdditive = srcAdditive;
          child.material = litMat;
          litMaterials.push({ material: litMat, surfaceLuminosity });
          origMat.dispose();
        }
      });

      // Disable frustum culling on sky objects — large cloud domes reach
      // toward the camera far plane (~10087 × ¼ ≈ 2522 of zfar 4000), and a
      // culled dome would drop whole faces at some camera angles.
      mesh.traverse(child => {
        if (child instanceof THREE.Mesh) {
          child.frustumCulled = false;
        }
      });

      // Wrap in a pivot group so arc rotation works from center
      const pivot = new THREE.Group();
      pivot.name = `sky_obj_${i}_0x${gfxId.toString(16).padStart(8, '0')}`;
      pivot.add(mesh);
      pivot.userData.skyGfxId = gfxId;
      // Enhanced clear nights (dreamweave/gfx/sky/clearNights.ts) keeps retail cover on a day group with weather.
      pivot.userData.skyWeather = isWeather;
      mesh.scale.setScalar(SKY_OBJ_SCALE);

      // CORE.9.d — before-sky objects draw in DAT index order (retail's
      // before_sky_cell): base sky box first, star dome over it, then
      // arcs/clouds — all behind the world (negative order, depthWrite
      // off) and after the fallback gradient sphere (renderOrder -100).
      // CORE.9 — after-sky objects (properties&0x1, e.g. the front rain dome
      // 0x1004c44) draw late in the transparent pass instead, over the world.
      const order = isForeground ? 1000 : -50 + i;
      pivot.renderOrder = order;
      mesh.traverse(child => {
        if (child instanceof THREE.Mesh) {
          child.renderOrder = order;
        }
      });

      this.skyObjectEntries.push({
        mesh: pivot, skyObj, index: i, litMaterials, isBaseSky, isStaticOverlay, isWeather,
        state: { luminosity: null, diffuse: null, translucency: null },
        // Retail's GameSky::Draw applies the props&0x2 fog-override hide to
        // the before-sky pass only (after-sky objects have no such check).
        hideOnFogOverride: flags.hideOnFogOverride,
      });
      // CORE.9 — weather objects start hidden while weather is disabled.
      if (isWeather && !this.weatherEnabled) pivot.visible = false;
      this.skyObjectGroup.add(pivot);
    }

    this.discIndex = discs.map((d) => d.index);
    this.discFrame = discs.length > 0 ? new SkyObjectsFrame(this.activeDayGroup.skyObjects, this.activeDayGroup.skyTime, drawable) : null;
    setSkyDiscs(this.discRec, discs);
    this.layerFrame = layers.length > 0 ? new SkyObjectsFrame(this.activeDayGroup.skyObjects, this.activeDayGroup.skyTime, layerDrawable) : null;
    setSkyLayers(this.layerRec, layers, true, this.skyObjectGroup.children.some((c) => c.userData.skyWeather === true));

    console.log(`[Sky] Initialized ${this.skyObjectEntries.length} sky objects`);
  }

  /** The sky layers of the sky in force (records/skyLayers.ts): the cloud layers' surfaces and the server fog override flag. */
  get layers(): SkyLayersRecord {
    return this.layerRec;
  }

  /**
   * The layers' per-frame state (C4-sk layer 3): the loop the three entries' properties ran for the base sky box, the star dome and the cloud layers, now world-geom's `SkyObjectsFrame` over those
   * objects alone, at the era's tick cadence (this runs where the entries' properties do: updateSkyObjectProperties). A frame of its own, not the discs': the replace columns are sticky, so a
   * frame that is updated on another cadence is not the same history.
   */
  private updateLayers(): void {
    const f = this.layerFrame;
    if (!f) return;
    const hide = this.hideState;
    hide.weatherEnabled = this.weatherEnabled;
    hide.playerOutside = this.playerOutside;
    hide.fogOverrideActive = this.fogOverrideActive;
    f.update(this.timeOfDay, hide);
    const ls = this.layerRec.layers;
    for (let k = 0; k < ls.length; k++) {
      const l = ls[k];
      l.shown = f.visible[l.index] === 1;
      l.opacity = f.opacity[l.index];
    }
  }

  /** The sun and moon discs of the sky in force (records/skyDisc.ts): the data their readers need, the state the sky evaluated this frame. */
  get discs(): SkyDiscRecord {
    return this.discRec;
  }

  /**
   * The discs' per-frame state: world-geom's `SkyObjectsFrame` (the loop the three entries' properties and arc motion ran, now over the discs alone) at the current day phase, copied into
   * the record. Every frame, with the arc motion (the era's tick cadence for the properties applies to the three entries only; acgl2 draws the discs every frame).
   */
  private updateDiscs(): void {
    const f = this.discFrame;
    if (!f) return;
    const hide = this.hideState;
    hide.weatherEnabled = this.weatherEnabled;
    hide.playerOutside = this.playerOutside;
    hide.fogOverrideActive = this.fogOverrideActive;
    f.update(this.timeOfDay, hide);
    const ds = this.discRec.discs;
    for (let k = 0; k < ds.length; k++) {
      const i = this.discIndex[k];
      const d = ds[k];
      d.shown = f.visible[i] === 1;
      d.rotY = f.rotY[i];
      d.rotZ = f.rotZ[i];
    }
  }

  /** A server environs override is active (GameSky::Draw's fog switch, LScape::m_override_enabled). */
  get isFogOverrideActive(): boolean { return this.fogOverrideActive; }

  private pivotCache: THREE.Object3D[] = [];
  /**
   * The pivots of the retail sky objects (one per GfxObj entry), in index order; a reused array, rebuilt when the entries change. acgl2 draws these
   * instead of three (dreamweave/acgl2): the host hides them from the pre-pass.
   */
  get skyPivots(): readonly THREE.Object3D[] {
    const es = this.skyObjectEntries;
    let same = this.pivotCache.length === es.length;
    for (let i = 0; same && i < es.length; i++) if (this.pivotCache[i] !== es[i].mesh) same = false;
    if (!same) { this.pivotCache = es.map(e => e.mesh); }
    return this.pivotCache;
  }

  /** Get the sky objects group to add to scene. */
  get skyObjectsGroup(): THREE.Group | null {
    return this.skyObjectGroup;
  }

  /** Update sky object positions to follow the camera. Call each frame. */
  updateSkyObjectPositions(cameraPosition: THREE.Vector3): void {
    if (this.skyObjectGroup) {
      // CORE.9.d — offset the sky set slightly off the camera. A perfectly
      // camera-centered sky BOX (0x10015ee: axis-aligned, round coordinates)
      // puts its horizon-ring vertices EXACTLY in the camera's eye plane
      // (clip w=0) whenever the yaw is a 45° multiple — where SwiftShader's
      // triangle setup degenerates and rasterizes the face with a constant
      // garbage UV (a uniform slab of the texture's clamp-corner texel;
      // diagnosed via uv-debug texture readback, verification/core9d/).
      // Hardware rasterizers clip w=0 exactly, but the epsilon costs nothing
      // visually (~0.4° on a 189-unit box) and keeps every renderer safe.
      this.skyObjectGroup.position.set(
        cameraPosition.x + 1.13, cameraPosition.y, cameraPosition.z + 0.61);
    }
    this.skyViewer.copy(cameraPosition);
    // VISUAL.night-sky-clouds-vs-retail — every sky mesh sits where
    // GameSky::UpdatePosition puts its physics object: (0, 0, 0) of the
    // viewer's landblock (a weather object: the viewer, skyObjectFrame), NOT
    // on the camera. Retail draws it with the ordinary view transform, so a
    // viewer high above sea level looks DOWN at the star dome's z = 0 rim
    // (the Plateau shows olive star-dome sky below the horizon where a
    // camera-centred dome cut off at eye level). Scaled about the camera by
    // SKY_OBJ_SCALE so the ¼-size set keeps retail's exact perspective.
    // (The group keeps the epsilon offset above on top of this.)
    // DreamWeave: non-weather objects follow the viewer horizontally and the
    // cloud layers counter-scroll, so nothing jumps at a landblock line
    // (dreamweave/world/skyFollow.ts).
    const dw = isDreamWeave();
    for (const e of this.skyObjectEntries) {
      const props = (e.skyObj.properties ?? 0) >>> 0;
      const f = skyObjectFrame(props, cameraPosition, this.meshFrame);
      if (dw) followViewerFrame(props, cameraPosition, f);
      e.mesh.position.copy(f.cell).add(f.local).sub(cameraPosition).multiplyScalar(SKY_OBJ_SCALE);
    }
    for (const e of this.setupSkyEntries) {
      const frame = e.anchor.userData.skyFrame as SkyObjectFrame | undefined;
      const props = (e.skyObj.properties ?? 0) >>> 0;
      if (frame) skyObjectFrame(props, cameraPosition, frame);
      if (frame && dw) followViewerFrame(props, cameraPosition, frame);
    }
    const df = this.discFrame;
    if (df) {
      df.place(cameraPosition.x, cameraPosition.y, cameraPosition.z, dw);
      const ds = this.discRec.discs;
      for (let k = 0; k < ds.length; k++) {
        const i = this.discIndex[k];
        ds[k].posX = df.posX[i]; ds[k].posY = df.posY[i]; ds[k].posZ = df.posZ[i];
      }
    }
    // Also keep gradient sphere centered on camera
    this.gradient.x = cameraPosition.x; this.gradient.y = cameraPosition.y; this.gradient.z = cameraPosition.z;
  }

  /** Full day cycle duration in seconds. */
  get DAY_DURATION(): number {
    return this.dayDuration;
  }

  /** The lights record this renderer writes (records/skyLight.ts): the sun, the ambient and the object ambient scale. */
  get lights(): SkyLightsRecord {
    return this.lightsRec;
  }

  /** Link another lights record (tests). Production writes the shared one the frame reads. */
  setLights(rec: SkyLightsRecord): void {
    this.lightsRec = rec;
  }

  /** Seconds of cloud scroll (held by freezeTimeOfDay); Enhanced cloud detail drifts its noise by it. */
  get cloudTime(): number {
    return this.cloudUvTime;
  }

  get currentTimeOfDay(): number {
    return this.timeOfDay;
  }

  get skyColor(): THREE.Color {
    return this.gradTop;
  }

  get horizonColor(): THREE.Color {
    return this.gradBottom;
  }

  /** Get the name of the active day group (e.g. "Sunny", "Rainy"). */
  get dayGroupName(): string {
    return this.activeDayGroup?.dayName ?? 'Unknown';
  }

  /** CORE.17.r — DAT index of the active day group (-1 without a SkyDesc). */
  get dayGroupIndex(): number {
    if (!this.skyDesc || !this.activeDayGroup) return -1;
    return this.skyDesc.dayGroups.indexOf(this.activeDayGroup);
  }

  /** CORE.17.r — every day group the region carries, in DAT order. */
  get dayGroups(): ReadonlyArray<{ index: number; name: string; chanceOfOccur: number }> {
    return (this.skyDesc?.dayGroups ?? []).map((g, index) => ({
      index, name: g.dayName, chanceOfOccur: g.chanceOfOccur,
    }));
  }

  /**
   * CORE.17.r — capture-harness day-group pin. The day group follows the
   * server clock's absolute day through the retail hash (retailDayGroupIndex
   * above; before this task it was a Math.random() roll), and ACE's clock is
   * wall time, so the group steps every 7,620 s of real time and two
   * captures with the phase frozen at the same noon still drew different
   * skies across cycles: the EoL region's 6 Sunny / 3 Clear groups give a
   * blue sky with cirrus, its 3 Cloudy / 8 Rainy groups an overcast-white
   * one (the Rainy rain domes are weather objects the harness already
   * hides). Pin by DAT index or by name (first match in DAT order); the pin
   * survives day changes until pinDayGroup(null) unpins. A changed group
   * fires onDayGroupChange so main.ts rebuilds the sky object set. Returns
   * false (state untouched) when nothing matches. Diagnostic only —
   * nothing in the game path pins.
   */
  pinDayGroup(which: number | string | null): boolean {
    if (which === null) {
      this.pinnedDayGroup = null;
      return true;
    }
    const groups = this.skyDesc?.dayGroups ?? [];
    const index = typeof which === 'number'
      ? (Number.isInteger(which) && which >= 0 && which < groups.length ? which : -1)
      : groups.findIndex((g) => g.dayName === which);
    if (index < 0) return false;
    this.pinnedDayGroup = index;
    if (this.activeDayGroup !== groups[index]) {
      this.activeDayGroup = groups[index];
      console.log(`[Sky] Day group pinned: "${this.dayGroupName}" (#${index})`);
      this.onDayGroupChange?.(this.dayGroupName);
      this.updateTimeOfDay(this.timeOfDay);
    }
    return true;
  }

  get isDayGroupPinned(): boolean {
    return this.pinnedDayGroup !== null;
  }

  /** Link the fog record the fog tick writes (tests; the host writes the shared one). */
  setFog(rec: SkyFogRecord): void {
    this.fogRec = rec;
  }

  /** Link scene background color so it updates with fog for seamless horizon. */
  setSceneBackground(bg: THREE.Color): void {
    this.sceneBackground = bg;
    this.publishBackground();
  }

  /**
   * CORE.17.q — sealed-interior mode (the viewer's cell is an EnvCell with
   * no SeenOutside flag). `SmartBox::RenderNormalMode` @ 00453aa0 draws an
   * interior viewer cell without `LScape::draw`/`GameSky::Draw` (no sky, no
   * sky objects) and `PView::DrawCells` @ 005a4840 renders the cells under
   * `Render::useSunlightSet(0)` (no sun directional; the ambient, the DAT
   * static lights and the viewer light are the only light) after clearing
   * the target to `RGBAColor_Black`. So: the sky dome and the sky objects
   * are hidden and the backdrop is black instead of the fog colour (the sun
   * light stays on for the delayed batches — see below).
   *
   * CORE.17.q.d — the ambient underground is NOT the sky curve: entering a
   * sealed cell `CellManager::ChangePosition` @ 004559b0 releases the
   * landscape (`LScape::release_all`: `loaded_cell_id = 0`) and sets
   * `SmartBox::SetWorldAmbientLight(DUNGEON_LIGHT_MINIMUM, 0xffffffff)` — a
   * constant white 0.2 for the cells and the objects in them. With the
   * landscape released `LScape::UseTime` @ 00505880 returns before its light
   * tick and its fog-state tick (`if (this->loaded_cell_id != 0)`), so the
   * sun / ambient / fog values FREEZE at the last outdoor tick until an
   * outdoor cell reloads the landscape (the CORE.17.q note "the light tick
   * never stops underground" held only for SeenOutside interiors, whose
   * landscape stays loaded through `Position::get_outside_cell_id`). The
   * game CLOCK keeps running (`GameTime::UseTime` is separate), so leaving
   * re-lights at the current time of day on the next tick. See
   * `RetailLighting.DUNGEON_LIGHT_MINIMUM` for the exe evidence.
   *
   * VISUAL.sylsfear-tree-foliage — the frozen sun stays ACTIVE underground.
   * `PView::DrawCells` @ 005a4840 ends with `useSunlightSet(1)` (sun +
   * ambient only) and `SmartBox::RenderNormalMode` @ 00453aa0 then calls
   * `D3DPolyRender::FlushAlphaList` @ 0059d2e0, which draws every delayed
   * clip / alpha batch (s_AlphaDelayMask 14) under that light set — so a
   * dungeon's leaf cards and glass take the frozen sun, not the torches.
   * The cell kinds (`envcell` / `cellobject`) compile the sun loop out
   * (GLSL_SUN_GUARD), so keeping the light on changes only those batches
   * (cellObjectVariantOf keeps them on the `object` kind).
   */
  private sealedInterior = false;

  /**
   * VISUAL.sylsfear-canopy-bright-cards — whether a landscape has been loaded
   * in this client run. Retail lights the sun only from a loaded landscape:
   * `LScape::set_landscape_lighting` @ 005054d0 (the light tick, gated by
   * `loaded_cell_id != 0`) and `CellManager::ChangePosition` @ 004559b0's
   * outdoor / seen_outside arm copy `LScape::sunlight` into
   * `Render::world_lights`. Until then the sun is the one
   * `PrimD3DRender::InitializeLights` @ 0059abf0 set at device init. So a
   * login straight into a sealed cell lights the delayed leaf / glass
   * batches with that sun, not with the pre-world clock's. Nothing resets it
   * at logout (both globals live for the process).
   */
  private landscapeLoaded = false;

  /** The player is in an outdoor or SeenOutside cell (the landscape is loaded). */
  noteLandscapeLoaded(): void {
    this.landscapeLoaded = true;
  }

  setSealedInterior(sealed: boolean): void {
    const was = this.sealedInterior;
    this.sealedInterior = sealed;
    this.gradient.on = !sealed;
    if (this.skyObjectGroup) { this.skyObjectGroup.visible = !sealed; this.layerRec.visible = !sealed; }
    if (sealed) {
      // The sealed arm of CellManager::ChangePosition: ambient_color =
      // white · DUNGEON_LIGHT_MINIMUM, for env cells and objects alike (no
      // calc_object_light factor — the object scale is exactly 1).
      const lr = this.lightsRec;
      const amb = skyArgbToRgb(DUNGEON_AMBIENT_COLOR);
      lr.ambientColor[0] = amb.r; lr.ambientColor[1] = amb.g; lr.ambientColor[2] = amb.b;
      lr.ambientIntensity = DUNGEON_LIGHT_MINIMUM;
      lr.objectAmbientScale = retailObjectAmbientScale(0, DUNGEON_LIGHT_MINIMUM);
      setRetailLightLevels(0, DUNGEON_LIGHT_MINIMUM);
      if (!this.landscapeLoaded) {
        this.applyInitialSunlight();
        this.applyDefaultDeviceFog();
      }
    }
    this.publishBackground();
    if (was && !sealed) {
      // Leaving: the landscape reloads and the next LScape::UseTime tick
      // re-lights from the clock, which never stopped.
      this.updateTimeOfDay(this.timeOfDay);
    }
  }

  /**
   * `PrimD3DRender::InitializeLights` @ 0059abf0: `world_lights.sunlight` =
   * (0, 0, −1) and `sunlight_color` = (1, 1, 1). `UpdateLightsInternal` makes
   * the D3D sun from them (Diffuse = colour · |sunlight| = white 1.0,
   * Direction = −sunlight), so the vector points at the light like the DAT
   * sun's: straight below, lighting the faces that look down.
   */
  private applyInitialSunlight(): void {
    const lr = this.lightsRec;
    lr.sunIntensity = RETAIL_INITIAL_SUNLIGHT_BRIGHTNESS;
    lr.sunColor[0] = 1; lr.sunColor[1] = 1; lr.sunColor[2] = 1;
    // AC (x, y, z) → ours (x, z, y): AC z is our up axis.
    setSunDir(lr, RETAIL_INITIAL_SUNLIGHT.x, RETAIL_INITIAL_SUNLIGHT.z, RETAIL_INITIAL_SUNLIGHT.y);
  }

  /**
   * `SetDefaultDeviceStates`' fog (RETAIL_DEFAULT_DEVICE_FOG): a login
   * straight into a sealed cell never ran a landscape fog tick, so its cells
   * fog toward white from 0 to 1000 m instead of the pre-world clock's fog.
   */
  private applyDefaultDeviceFog(): void {
    const c = skyArgbToRgb(RETAIL_DEFAULT_DEVICE_FOG.color);
    this.setFogRaw(c.r, c.g, c.b);
    this.fogRec.near = RETAIL_DEFAULT_DEVICE_FOG.near;
    this.fogRec.far = RETAIL_DEFAULT_DEVICE_FOG.far;
  }

  get isSealedInterior(): boolean {
    return this.sealedInterior;
  }

  /** The linked scene backdrop: fog colour outdoors, black in a sealed interior. */
  private publishBackground(): void {
    if (!this.sceneBackground) return;
    if (this.sealedInterior) {
      this.sceneBackground.setRGB(0, 0, 0);
    } else if (this.activeDayGroup && this.activeDayGroup.skyTime.length >= 2) {
      setSrgbFromRaw(this.sceneBackground, this.tmpFogColor);
    } else if (this.fogRec.far > 0) {
      // No DAT sky: the backdrop is the fallback fog colour. A record nobody has written (far still 0) paints nothing, as a renderer with no linked fog never did.
      const c = this.fogRec.color;
      this.sceneBackground.setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);
    }
  }

  /**
   * Set time of day: 0.0 = midnight, ~0.5 = noon, 1.0 = midnight, and
   * evaluate the sky, the landscape lighting and the fog for it RIGHT NOW
   * (outside the retail tick cadence — see update()). Used for the initial
   * state, the capture/debug hooks, and the state changes that re-derive the
   * sky at once (weather toggle, day-group pin, leaving a sealed interior).
   * It never advances an environs override's transition.
   */
  updateTimeOfDay(time: number): void {
    this.timeOfDay = ((time % 1.0) + 1.0) % 1.0;

    // CORE.17.q.d — sealed: the clock advances, the light/fog/sky tick does
    // not (LScape::UseTime with loaded_cell_id == 0). The sun, ambient and
    // fog keep their last outdoor values (the ambient is the dungeon
    // constant set by setSealedInterior).
    if (this.sealedInterior) return;

    if (this.hasDatSky()) {
      this.lightTick(false);
      this.fogTick(false);
      this.updateSkyFrame();
      this.updateSkyMotion();
    } else {
      this.updateFallback();
    }
    // CORE.9.a — open/close SETUP sky object script windows for the new time.
    this.updateSetupSkyObjects();
  }

  private hasDatSky(): boolean {
    return this.activeDayGroup !== null && this.activeDayGroup.skyTime.length >= 2;
  }

  /**
   * DECOMP.always-daylight-scope — AlwaysDaylightOutdoors (CharacterOption
   * 0x05 / PersistentAtDay) is retail `LScape::SetDay` @ 005052e0:
   * `m_fAlwaysDaylight = on` and BOTH tick timers reset (`next_tick =
   * next_light_tick = 0`), so the next LScape::UseTime re-lights at once.
   * The flag is read in ONE place, `LScape::set_landscape_lighting` @
   * 005054d0, which swaps the sun + ambient for `GetLighting(0.5)` (ambient
   * floored at min_ambient). The game clock, the sky objects (GameSky::UseTime
   * reads present_time_of_day), the fog (GetWorldFog(present_time_of_day))
   * and the day group all keep the real time. (FAITHFUL.492 clamped the
   * whole sky + clock to noon.)
   */
  private forceDaylight = false;
  /** LScape::m_fAlwaysDaylight. */
  get alwaysDaylight(): boolean { return this.forceDaylight; }
  setForceDaylight(forced: boolean): void {
    this.forceDaylight = forced;
    this.resetTickTimers();
  }

  get isForceDaylight(): boolean {
    return this.forceDaylight;
  }

  /**
   * DECOMP.lighting-tick-cadence — `next_tick = next_light_tick = 0`
   * (LScape::SetDay, run by CPlayerModule::OnInitialize at login and by the
   * PersistentAtDay option toggle): the next frame runs a fog tick and a
   * light tick.
   */
  resetTickTimers(): void {
    this.sched.nextTick = 0;
    this.sched.nextLightTick = 0;
  }

  /**
   * DECOMP.environs-fog-snap — retail `LScape::m_fFogEnabled` (the inverse
   * of the DisableDistanceFog option, CPlayerModule::OnInitialize): false
   * skips LScape::UseTime's whole fog branch — the world fog AND the
   * override's fog-side transition step.
   */
  private fogEnabled = true;
  setFogEnabled(enabled: boolean): void {
    this.fogEnabled = enabled;
  }

  /**
   * CORE.9 — retail LScape::weather_enabled (SmartBox::EnableWeather):
   * gates every properties&0x4 sky object (the Rainy day groups' rain
   * domes). Wired to the DisableMostWeatherEffects character option.
   */
  setWeatherEnabled(enabled: boolean): void {
    this.weatherEnabled = enabled;
    if (!enabled) {
      for (const entry of this.skyObjectEntries) {
        if (entry.isWeather) entry.mesh.visible = false;
      }
    }
    // Re-derive visibility from the timeline immediately (re-shows weather
    // objects on enable when the timeline has them visible).
    this.updateTimeOfDay(this.timeOfDay);
  }

  get isWeatherEnabled(): boolean {
    return this.weatherEnabled;
  }

  /**
   * SWEEP1006B.scene-audio.after-sky-rain-domes-storm — GameSky::Draw @
   * 00506ff0 draws the after_sky_cell (every props&0x1 sky object: the Rainy
   * groups' rain dome 0x1004c44, the storm Setups and their emitters) only
   * while SmartBox::is_player_outside, and LScape::draw @ 00506330 only calls
   * that pass while LScape::weather_enabled. Inside a SeenOutside building
   * the before-sky pass (sky dome, sun, clouds) still draws through the
   * windows; the after-sky objects stay alive (their scripts and sounds keep
   * running), only their draw is skipped.
   */
  setPlayerOutside(outside: boolean): void {
    if (this.playerOutside === outside) return;
    this.playerOutside = outside;
    if (!this.sealedInterior && this.hasDatSky()) this.updateSkyFrame();
    this.updateSetupSkyObjects();
  }

  get isPlayerOutside(): boolean {
    return this.playerOutside;
  }

  /** GameSky::Draw(sky, 1) runs: player outside AND weather enabled. */
  private afterSkyPassDrawn(): boolean {
    return skyAfterPassDrawn(this.playerOutside, this.weatherEnabled);
  }

  /**
   * CORE.9.a — wire the SETUP sky object playback engine (PhysicsScriptPlayer
   * in main.ts). Slots whose windows are already open start immediately.
   */
  setSetupScriptEngine(engine: SkySetupScriptEngine | null): void {
    // Stop anything the previous engine was playing before swapping.
    if (this.setupScriptEngine) {
      for (const e of this.setupSkyEntries) {
        if (e.active) { e.active = false; this.setupScriptEngine.stop(e.anchor); }
      }
    }
    this.setupScriptEngine = engine;
    this.updateSetupSkyObjects();
  }

  /**
   * DECOMP.environs-ambient-additive / DECOMP.environs-fog-snap — the
   * server's EnvironChange fog override, retail `LScape::m_override_*` as
   * `CPlayerSystem::Handle_Admin__Environs` @ 0055de20 sets them: a fog type
   * stores the override fog colour / min / max + ambient colour / level,
   * sets `m_override_enabled` and restarts `m_override_transition` at 0;
   * Clear (null here) drops `m_override_enabled`, so the very next tick is
   * the plain day curve again (no blend back). LScape::UseTime blends
   * toward the override on its ticks (see lightTick / fogTick). The
   * override REPLACES the landscape ambient — it is not a second light.
   *
   * It also drives the sky's override-only draw state (CORE.9.a /
   * BUG.sky-emitters-fog-on-environs): GameSky::Draw @ 00506ff0 hides
   * props&0x2 before-sky cloud banks and fogs non-additive sky surfaces
   * while `m_override_enabled`.
   */
  setEnvironOverride(override: EnvironOverride | null): void {
    this.environOverride = override ? { ...override } : null;
    this.overrideTransition = 0;
    this.setFogOverrideActive(override !== null);
  }

  /** Install or clear (null = retail) the fog-distance extension; takes effect on the next fog tick. */
  setFogExtension(ext: FogExtension | null): void {
    this.fogExtension = ext;
  }

  /**
   * Put the fog distances the last extended fog tick replaced back on the fog object now, without a tick: the values that
   * tick computed for retail (same keyframe, same override blend and transition, which is not stepped again). For a
   * caller that cleared the extension while no fog tick runs (a sealed interior skips the tick, DisableDistanceFog skips
   * the fog branch), so the fog does not keep the extended distances. A no-op when no extended tick is on record (Classic
   * never sets an extension) or when something else has written the fog distances since (a device-fog reset, an
   * unextended tick).
   */
  restoreRetailFog(): void {
    const s = this.lastRetailFog;
    this.lastRetailFog = null;
    if (!s) return;
    if (this.fogRec.near !== s.shownNear || this.fogRec.far !== s.shownFar) return;
    this.fogRec.near = s.near;
    this.fogRec.far = s.far;
  }

  /**
   * Run a fog tick now, out of cadence, without stepping an environs override's transition (updateTimeOfDay does the same):
   * for a fog extension whose new value must reach the fog before the next tick (haze snapping its fog end in when the
   * horizon ring that held it out is gone). A no-op while sealed or without a DAT sky, where no fog tick runs either.
   */
  reapplyFog(): void {
    if (this.sealedInterior || !this.hasDatSky()) return;
    this.fogTick(false);
  }

  /** The active EnvironChange override (null = none). */
  get environOverrideState(): Readonly<EnvironOverride> | null {
    return this.environOverride;
  }

  /**
   * The last fog tick found world fog in both bracketing keyframes (SkyDesc::GetWorldFog yields nothing when either has
   * world_fog = 0, and the tick then leaves the fog as it was). True before any tick. The EoL portal.dat has no
   * world_fog = 0 keyframe in any day group (232 keyframes surveyed, 2026-12-02); era DATs may.
   */
  get worldFogActive(): boolean {
    return this.worldFogOn;
  }

  /** LScape::m_override_transition (0 → ≥1 in 0.04 steps). */
  get environOverrideTransition(): number {
    return this.overrideTransition;
  }

  private setFogOverrideActive(active: boolean): void {
    if (this.fogOverrideActive === active) return;
    this.fogOverrideActive = active;
    this.layerRec.fogOverride = active;
    // BUG.sky-emitters-fog-on-environs — the sky draws with fog =
    // m_override_enabled (GameSky::Draw @ 00506ff0); Additive surfaces stay
    // unfogged (SetSurface @ 0059c4d0).
    for (const e of this.skyObjectEntries) {
      for (const m of e.litMaterials.map(l => l.material)) {
        m.fog = active && m.userData.skyDatAdditive !== true;
        m.needsUpdate = true;
      }
    }
    // Re-derive sky object visibility immediately (GameSky::Draw reads the
    // flag every frame; the lighting/fog blend waits for the next tick).
    if (!this.sealedInterior && this.hasDatSky()) this.updateSkyFrame();
  }

  /**
   * CORE.9.a — create/destroy SETUP sky object playbacks per the day-group
   * timeline, mirroring retail SkyDesc::GetSky (begin==end → always on;
   * otherwise strictly begin < t < end) + GameSky::MakeObject's weather gate
   * (props&0x4 objects never exist while weather is disabled).
   */
  private updateSetupSkyObjects(): void {
    if (this.setupSkyEntries.length === 0) return;
    const t = this.timeOfDay;
    for (const e of this.setupSkyEntries) {
      const inWindow = skySetupWindowOpen(e.skyObj, t);
      const shouldRun = inWindow
        && (this.weatherEnabled || !e.isWeather)
        && this.setupScriptEngine !== null;
      // After-sky Setups (props&0x1) keep running but are not drawn while
      // the after-sky pass is skipped (setPlayerOutside); hiding the anchor
      // hides the emitters parented to it.
      if (e.anchor.userData.skyPass?.afterWorld === true) e.anchor.visible = this.afterSkyPassDrawn();
      if (shouldRun && !e.active) {
        e.active = true;
        this.setupScriptEngine!.start(e.anchor, e.setupId);
      } else if (!shouldRun && e.active) {
        e.active = false;
        this.setupScriptEngine?.stop(e.anchor);
      }
    }
  }

  /**
   * CORE.9 — rebuild the sky object meshes for the CURRENT day group.
   * Retail's GameSky::CreateDeletePhysicsObjects recreates the sky_obj
   * set whenever the day group changes; without this, the group rolled at
   * the day boundary kept the login group's meshes (a post-login "Rainy"
   * roll never showed the DAT rain layers, and a login "Rainy" kept its
   * rain domes up on later sunny days). Preserves scene parent and the
   * group's visibility (hidden while indoors).
   */
  rebuildSkyObjects(modelRenderer: ModelRenderer): void {
    const old = this.skyObjectGroup;
    const parent = old?.parent ?? null;
    const wasVisible = old?.visible ?? true;
    if (old && parent) parent.remove(old);
    this.disposeSkyObjectEntries();
    this.skyObjectGroup = null;
    this.initSkyObjects(modelRenderer);
    if (this.skyObjectGroup) {
      const group = this.skyObjectGroup as THREE.Group;
      group.visible = wasVisible;
      this.layerRec.visible = wasVisible;
      if (parent) parent.add(group);
    }
    // Apply current time-of-day state to the fresh meshes.
    this.updateTimeOfDay(this.timeOfDay);
  }

  /**
   * Capture-harness clock freeze. `updateTimeOfDay()` alone does NOT hold:
   * update() re-derives the phase from the server clock every frame and
   * overwrites it within ~1s (proved by tools/probe-timeofday-pin.ts —
   * set 0.00, sampled 0.4639 one second later). Every tool that claimed to
   * "pin time of day" for lighting-identical A/B frames — the scene capture
   * harness and tools/capture-*-ab.ts — was in fact capturing at whatever
   * the world clock happened to read, which is also why those A/B runs kept
   * explaining large pixel diffs away as "per-session sky reroll".
   *
   * freezeTimeOfDay(t) holds the phase AND the cloud UV scroll, so repeat
   * captures are genuinely comparable. Pass null to resume normal time.
   * Diagnostic only — nothing in the game path sets this.
   */
  private frozenTimeOfDay: number | null = null;

  freezeTimeOfDay(time: number | null): void {
    this.frozenTimeOfDay = time === null ? null : ((time % 1.0) + 1.0) % 1.0;
    // CORE.17.r — a freeze also pins the cloud SCROLL phase: the UV offset is
    // cloudUvTime × texVelocity, and cloudUvTime had accumulated for however
    // long each session took to log in, so two sessions pinned to the same
    // group and frozen at the same noon still differed in 76 % of sky pixels
    // (verification/core17r/metrics.json, sunA vs sunB).
    if (this.frozenTimeOfDay !== null) {
      this.cloudUvTime = 0;
      this.updateTimeOfDay(this.frozenTimeOfDay);
    }
  }

  get isTimeOfDayFrozen(): boolean {
    return this.frozenTimeOfDay !== null;
  }

  /**
   * Advance the day/night cycle by deltaTime seconds — retail
   * `LScape::UseTime` @ 00505880 (DECOMP.lighting-tick-cadence):
   *  - every frame: `GameSky::UseTime` (sky object frames / luminosity /
   *    translucency from present_time_of_day);
   *  - every `sky_info.tick_size` s (EoL DAT 0.8): a fog tick
   *    (GetWorldFog + the environs blend), and — when `next_light_tick <
   *    cur_time`, re-armed every `sky_info.light_tick_size` s (EoL DAT 15)
   *    — a light tick (GetLighting + the environs blend →
   *    set_landscape_lighting) BEFORE the fog in the same tick.
   * Both timers reset to 0 on LScape::SetDay (resetTickTimers).
   */
  update(deltaTime: number): void {
    // Freeze wins over everything: it is an explicit diagnostic override, and
    // it deliberately also holds cloudUvTime so cloud scroll cannot drift
    // between A/B frames.
    if (this.frozenTimeOfDay !== null) {
      this.updateTimeOfDay(this.frozenTimeOfDay);
      return;
    }
    this.cloudUvTime += deltaTime;
    this.tickClock += deltaTime;
    let next: number;
    if (this.gameClockTicks !== null) {
      // BUG.daynight-phase-not-server-synced — server-synced path: advance
      // the PortalYearTicks estimate locally (retail Timer advances off the
      // perf counter between TimeSyncs) and derive the phase from it.
      this.gameClockTicks += deltaTime;
      next = this.phaseFromClock(this.gameClockTicks);
      // CORE.17.r — retail GameSky::UseTime runs CalcDayGroup every tick: the
      // group is the hash of the server clock's absolute day, so it changes
      // exactly at the day boundary and never at login.
      this.useDay(this.absoluteDayOf(this.gameClockTicks));
    } else {
      // Solo mode (no server clock): free-run like before; the timeOfDay
      // wrap is the day boundary, advancing the wall-clock-seeded day.
      next = this.timeOfDay + deltaTime / this.dayDuration;
      if (next >= 1.0) this.useDay(this.absoluteDay + 1);
    }
    this.timeOfDay = ((next % 1.0) + 1.0) % 1.0;

    // CORE.17.q.d — sealed: LScape::UseTime does nothing while the
    // landscape is released (loaded_cell_id == 0); the clock keeps running.
    if (this.sealedInterior) return;

    if (this.hasDatSky()) {
      // 1999 (skyObjectsOnTick): LScape_UseTime @ 0x442242 runs GameSky_UseTime inside the tick gate,
      // so the sky objects' timeline state (luminosity, translucency, arc windows) changes on the
      // tick. Their motion does not (BUG.sky-steps-not-smooth): updateSkyMotion below, every frame.
      if (!this.skyObjectsOnTick) this.updateSkyFrame();
      if (this.skyDesc) {
        const due = skyTickSchedule(this.sched, this.tickClock, this.skyDesc.tickSize, this.skyDesc.lightTickSize, this.tickDue);
        if (due.tick) {
          if (this.skyObjectsOnTick) this.updateSkyFrame();
          if (due.light) this.lightTick(true);
          this.fogTick(true);
        }
      }
      this.updateSkyMotion();
    } else {
      this.updateFallback();
    }
    this.updateSetupSkyObjects();
  }

  /** Fired when a new in-game day hashes to a DIFFERENT day group (CORE.17.r). */
  onDayGroupChange?: (name: string) => void;

  get sunBrightness(): number {
    if (this.activeDayGroup && this.activeDayGroup.skyTime.length >= 2) {
      return skyDirBrightnessAt(this.activeDayGroup.skyTime, this.timeOfDay);
    }
    const dist = Math.abs(this.timeOfDay - 0.5);
    return Math.max(0, 1 - dist * 3);
  }

  /**
   * The light half of `LScape::UseTime` @ 00505880 + `set_landscape_lighting`
   * @ 005054d0 (the evaluation is skyLightTick, in @ac/world-geom/skyState.ts).
   *
   * GetLighting(present_time_of_day), ambient floored at `min_ambient`
   * (LSCAPE_LIGHT_MINIMUM). An environs override then REPLACES the ambient
   * (DECOMP.environs-ambient-additive): at transition ≥ 1 it is the
   * override level / colour; below, level − (level − override) ×
   * transition per value (each colour byte truncated, _ftol2) and the
   * transition steps +0.04. The sun is never overridden.
   *
   * set_landscape_lighting: with m_fAlwaysDaylight the ambient AND the sun
   * are re-read from GetLighting(0.5) (ambient floored again), replacing
   * both the clock's values and any override — the only thing the option
   * touches (DECOMP.always-daylight-scope). The result is the landscape
   * ambient and SetWorldAmbientLight(ambient + 0.2·|sun|) for objects
   * (setRetailLightLevels).
   */
  private lightTick(advanceTransition: boolean): void {
    const tick = skyLightTick(this.activeDayGroup!.skyTime, this.timeOfDay, {
      minAmbient: this.minAmbient, override: this.environOverride, overrideTransition: this.overrideTransition,
      alwaysDaylight: this.forceDaylight,
    });
    if (tick.overrideBlending && advanceTransition) this.overrideTransition = stepOverrideTransition(this.overrideTransition);
    const sun = tick.sun;
    const ambLevel = tick.ambLevel;
    const lr = this.lightsRec;

    // CORE.17.e — retail SkyDesc::GetLighting: the sunlight vector is
    // dir_bright · direction, and PrimD3DRender::UpdateLightsInternal turns
    // it into a directional light with Diffuse = dir_color · |sunlight|. The
    // RetailLighting shader patch sums light colours WITHOUT three.js's 1/PI
    // BRDF, so the DAT brightness is the intensity verbatim.
    lr.sunIntensity = sun.dirBright;
    // 1999 (lightColourRule 'intensityOnly', BUG.ac1999-grey-lighting): the levels only, white.
    const coloured = lightColourRule.value === 'rgb';
    if (coloured) { lr.sunColor[0] = sun.dirColor.r; lr.sunColor[1] = sun.dirColor.g; lr.sunColor[2] = sun.dirColor.b; }
    else { lr.sunColor[0] = 1; lr.sunColor[1] = 1; lr.sunColor[2] = 1; }
    const sunDir = skySunDirection(sun.dirHeading, sun.dirPitch);
    setSunDir(lr, sunDir.x, sunDir.y, sunDir.z);

    // The ambient carries the LANDSCAPE value (amb_color · level);
    // objects scale it by the SetWorldAmbientLight factor
    // (level + 0.2·dir_bright) / level (`objectAmbientScale`; the same factor feeds the retail-lit three materials of the creature views through setRetailLightLevels).
    lr.ambientIntensity = ambLevel;
    if (coloured) { lr.ambientColor[0] = tick.ambColor.r; lr.ambientColor[1] = tick.ambColor.g; lr.ambientColor[2] = tick.ambColor.b; }
    else { lr.ambientColor[0] = 1; lr.ambientColor[1] = 1; lr.ambientColor[2] = 1; }
    lr.objectAmbientScale = retailObjectAmbientScale(sun.dirBright, ambLevel);
    setRetailLightLevels(sun.dirBright, ambLevel);
    this.litDirBright = sun.dirBright;
  }

  /**
   * The fog half of `LScape::UseTime` @ 00505880: skipped entirely while
   * m_fFogEnabled is off. `SkyDesc::GetWorldFog` @ 00500ce0 at
   * present_time_of_day (the real clock, even under Always Daylight) — it
   * yields nothing when either bracketing SkyTimeOfDay has world_fog = 0.
   * An environs override blends min / max / colour toward the override the
   * same way as the ambient (DECOMP.environs-fog-snap: 25 fog ticks of 0.8 s
   * about 20 s to full), stepping the SAME transition +0.04. The evaluation is
   * skyFogTick, in @ac/world-geom/skyState.ts.
   */
  private fogTick(advanceTransition: boolean): void {
    if (!this.fogEnabled) return;
    const tick = skyFogTick(this.activeDayGroup!.skyTime, this.timeOfDay, {
      override: this.environOverride, overrideTransition: this.overrideTransition, extension: this.fogExtension,
    });
    this.worldFogOn = tick.on;
    if (!tick.on) return;
    this.tmpFogColor.setRGB(tick.color.r, tick.color.g, tick.color.b);
    if (tick.overrideBlending && advanceTransition) this.overrideTransition = stepOverrideTransition(this.overrideTransition);
    const fogNear = tick.near;
    const fogFar = tick.far;
    // The retail result, kept alongside the extended one for restoreRetailFog.
    this.lastRetailFog = tick.extended ? { near: tick.retailNear, far: tick.retailFar, shownNear: fogNear, shownFar: fogFar } : null;

    // The fog colour bytes are what D3D8 blended into the frame (gamma space): the record holds them raw, display-encoded, and acgl2 blends toward them as they are.
    this.setFogRaw(this.tmpFogColor.r, this.tmpFogColor.g, this.tmpFogColor.b);
    this.fogRec.near = fogNear;
    this.fogRec.far = fogFar;

    // Scene background must match fog color — visible where no geometry renders
    this.publishBackground();

    // Fallback gradient sphere (behind the DAT sky box): horizon = fog
    // colour for a seamless terrain-to-sky edge, zenith dimmed by the sun.
    this.gradBottom.copy(this.tmpFogColor);
    this.gradTop.copy(this.tmpFogColor).multiplyScalar(0.35 + this.litDirBright * 0.5);
    this.publishGradient();
  }

  /** GameSky::UseTime — per-frame sky object state at present_time_of_day. */
  private updateSkyFrame(): void {
    const { prev, next, frac } = findTimeSlot(this.activeDayGroup!.skyTime, this.timeOfDay);
    this.updateSkyObjectProperties(prev, next, frac);
  }

  /**
   * Update sky object visual properties based on current time.
   * Handles arc positioning, SkyObjectReplace opacity/luminosity, and UV scrolling.
   */
  private updateSkyObjectProperties(prev: SkyTimeOfDay, next: SkyTimeOfDay, frac: number): void {
    this.updateLayers();
    if (this.skyObjectEntries.length === 0) return;

    const t = this.timeOfDay;
    const hide = this.hideState;
    hide.weatherEnabled = this.weatherEnabled;
    hide.playerOutside = this.playerOutside;
    hide.fogOverrideActive = this.fogOverrideActive;
    const draw = this.drawState;

    for (const entry of this.skyObjectEntries) {
      const { mesh, skyObj, index } = entry;

      // CORE.9 — weather objects (properties&0x4) are not drawn while
      // weather is disabled (retail LScape::weather_enabled gate in
      // GameSky::Draw), whatever their timeline says. The after-sky pass
      // (props&0x1) draws nothing while the player is inside or weather is
      // disabled (GameSky::Draw(sky, 1); setPlayerOutside). CORE.9.a - before-sky
      // cloud banks (properties&0x2) are hidden while a server EnvironChange fog
      // override is active (retail GameSky::Draw checks LScape::m_override_enabled
      // + the FF fog toggle + props&2). (skyObjectHiddenByState.)
      if (skyObjectHiddenByState(entry.isWeather, skyObj.properties, entry.hideOnFogOverride, hide)) {
        mesh.visible = false;
        continue;
      }

      // --- Interpolate SkyObjectReplace properties ---
      // VISUAL.night-sky-vs-retail — the lit materials follow GetSky +
      // GameSky::UseTime exactly (skyReplaceAt / applySkyReplace): sticky
      // Emissive / Diffuse / translucency, -1 = keep the last value.
      const { state } = entry;
      applySkyReplace(state, skyReplaceAt(prev, next, index, frac));
      let litVisible = entry.isBaseSky || (state.translucency ?? 0) < 1;
      for (const lit of entry.litMaterials) {
        skyObjectDrawState(state, entry.isBaseSky, lit.surfaceLuminosity, draw);
        lit.material.emissive.setScalar(draw.emissive);
        setSkyDiffuse(lit.material, draw.diffuse);
        lit.material.opacity = draw.opacity;
        litVisible = draw.visible;
      }
      // CPhysicsPart::SetTranslucency(1.0) stops the part drawing; the base
      // sky never takes a translucency (its replace column is -1).

      mesh.visible = entry.litMaterials.length > 0 && litVisible;

      // --- Arc window: sun / moon / celestial bodies are only drawn inside
      // their begin/end time (the arc angle itself is updateSkyMotion's) ---
      if (skyObjectHasArc(skyObj) && Number.isNaN(skyObjectArcAngle(skyObj, t))) {
        mesh.visible = false;
        continue;
      }

      // --- Static rotation from SkyObjectReplace (star field rotation) ---
      // SkyDesc::GetSky @ 00501ec0 (decomp :248376): heading = the PREVIOUS
      // keyframe's replace `rotate` when non-zero - never interpolated
      // (luminosity / max_bright / transparent are; rotate is not).
      const rotate = skyObjectStaticRotate(skyObj, prev, index);
      if (rotate !== 0) {
        mesh.rotation.set(0, rotate * Math.PI / 180, 0);
      }
    }
  }

  /**
   * BUG.sky-steps-not-smooth — the sky objects' MOTION, every frame in every era:
   *
   *  - Texture scroll (clouds, the rain sheet): retail never scrolls these in
   *    GameSky::UseTime. GameSky::MakeObject @ 00506ee0 hands the SkyObject's
   *    tex_velocity to CPhysicsObj::SetTextureVelocity once, and
   *    CPhysics::UpdateTexVelocity @ 00509820 advances it from
   *    CPhysics::UseTime @ 00509950 on every physics quantum. 1999 is the
   *    same: GameSky's MakeObject @ 0x48c70d registers it (0x439890 →
   *    0x444010) and CPhysics UseTime @ 0x443d60 → 0x444160 advances it,
   *    outside LScape_UseTime's 0.8 s gate. (The 1999 rain sheet 0x01001642,
   *    v = −2 /s, jumped 1.6 texture-heights per tick while this ran on it.)
   *  - The arc angle (sun, moons): end of retail sets it every frame
   *    (LScape::UseTime @ 00505880 → GameSky::UseTime @ 005075b0). 1999 sets
   *    it on the 0.8 s tick (GameSky_UseTime @ 0x48c3d2 → CalcFrame
   *    0x48c78d → set_frame 0x438670): a moon's 0.13° step was half a pixel
   *    at 1999's 480-line screens and is 2–5 px on today's, so the moons
   *    hopped across the sky. Ours places it every frame in every era
   *    (a browser-UX exception, CLAUDE.md); the arc WINDOW (show / hide) keeps
   *    the era's cadence in updateSkyObjectProperties, and an object past its
   *    window holds its last angle until that hides it, as retail.
   */
  private updateSkyMotion(): void {
    const t = this.timeOfDay;
    this.updateDiscs();
    for (const entry of this.skyObjectEntries) {
      const { mesh, skyObj } = entry;
      if (skyObjectHasArc(skyObj)) {
        const angle = skyObjectArcAngle(skyObj, t);
        if (Number.isNaN(angle)) continue;
        // Rotate around Z-axis (north-south) for east-west sky arc
        // AC sun geometry is pre-positioned on the sky sphere; rotation moves it across the sky
        mesh.rotation.set(0, 0, angle * Math.PI / 180);
      }
      if (skyObj.texVelocityX !== 0 || skyObj.texVelocityY !== 0) {
        for (const lit of entry.litMaterials) {
          const map = lit.material.map;
          if (!map) continue;
          map.offset.x = skyCloudScroll(this.cloudUvTime, skyObj.texVelocityX);
          map.offset.y = skyCloudScroll(this.cloudUvTime, skyObj.texVelocityY);
          map.wrapS = THREE.RepeatWrapping;
          map.wrapT = THREE.RepeatWrapping;
        }
      }
    }
  }

  /**
   * Fallback when no DAT sky data is available.
   * Uses hardcoded approximations matching a typical AC day.
   */
  private updateFallback(): void {
    const t = this.timeOfDay;
    const topColor = this.gradTop;
    const bottomColor = this.gradBottom;

    // Simple brightness curve
    const dist = Math.abs(t - 0.5);
    const brightness = Math.max(0, 1 - dist * 3);

    // Directional light
    const lr = this.lightsRec;
    lr.sunIntensity = 0.2 + brightness * 0.8;
    lr.sunColor[0] = 1; lr.sunColor[1] = 1; lr.sunColor[2] = 1;
    if (brightness < 0.5) {
      // lerp toward 0xff8844 as three's colour management held it (sRGB to linear), by 1 - 2 * brightness
      const a = 1 - brightness * 2;
      lr.sunColor[1] = 1 + (0.24620132 - 1) * a;
      lr.sunColor[2] = 1 + (0.05780543 - 1) * a;
    }

    // Ambient light
    lr.ambientIntensity = 0.15 + brightness * 0.45;

    // Sun arc
    const angle = t * Math.PI * 2 - Math.PI / 2;
    setSunDir(lr, Math.cos(angle) * 200, Math.max(Math.sin(angle) * 200, -50), 50);

    // Sky colors
    const night = new THREE.Color(0x000822);
    const day = new THREE.Color(0x87ceeb);
    topColor.copy(night).lerp(day, brightness);
    bottomColor.copy(new THREE.Color(0x000411)).lerp(new THREE.Color(0x446688), brightness);

    // The fallback fog colour is the gradient's bottom (a working-space colour), stored raw.
    bottomColor.getRGB(this.tmpFallbackFog, THREE.SRGBColorSpace);
    this.setFogRaw(this.tmpFallbackFog.r, this.tmpFallbackFog.g, this.tmpFallbackFog.b);
    this.publishGradient();
  }

  /** The fog record's colour, in place. */
  private setFogRaw(r: number, g: number, b: number): void {
    const c = this.fogRec.color;
    c[0] = r; c[1] = g; c[2] = b;
  }

  /** Copy the gradient's two colours into the record (in place, no allocation). */
  private publishGradient(): void {
    const g = this.gradient;
    g.top[0] = this.gradTop.r; g.top[1] = this.gradTop.g; g.top[2] = this.gradTop.b;
    g.bottom[0] = this.gradBottom.r; g.bottom[1] = this.gradBottom.g; g.bottom[2] = this.gradBottom.b;
  }

  /** Dispose all loaded sky object meshes/materials and clear the entry list. */
  private disposeSkyObjectEntries(): void {
    for (const entry of this.skyObjectEntries) {
      entry.mesh.traverse(child => {
        if (child instanceof THREE.Mesh) {
          child.geometry?.dispose();
          if (child.material instanceof THREE.Material) child.material.dispose();
        }
      });
    }
    this.skyObjectEntries = [];
    this.discFrame = null;
    this.discIndex = [];
    this.layerFrame = null;
    setSkyDiscs(this.discRec, []);
    setSkyLayers(this.layerRec, [], false);
    // CORE.9.a — stop active SETUP script playbacks (cancels CallPES loop
    // timers + endless particle systems) before dropping the slots; retail
    // destroys the physics objects the same way on group rebuild/teardown.
    for (const e of this.setupSkyEntries) {
      if (e.active) {
        e.active = false;
        this.setupScriptEngine?.stop(e.anchor);
      }
    }
    this.setupSkyEntries = [];
  }

  dispose(): void {
    this.disposeSkyObjectEntries();
  }
}
