/**
 * The host half of acgl2's sun shadow: WHEN a shadow is wanted and WHERE the near cascade sits. acgl2 draws the casters and samples the map itself (packages/acgl2/src/draw/ShadowPass.ts,
 * `Acgl2.drawShadowCasters`); this file decides, once per frame and before anything is posed into acgl2, whether a shadow runs and writes the fit into the shadow record
 * (packages/world-geom/src/records/shadow.ts). It replaces the host's old gfx/shadows pass, which fitted the same cascade for three's own shadow map and drew three's casters.
 *
 *   The gate (`ShadowHost.gate`, once per frame): the `shadows` effect is in force (the High tier), the viewer is not in a
 *     sealed interior, the camera is a perspective camera, the strength (the sun's elevation and intensity, faded at dusk: world-geom `shadowStrength`) is above 0, and the indoor skip
 *     (below) does not hold the pass off. The High sun aim (gfx/shadows/sunAim.ts, owned by the lights unit) moves the sun the shadow follows to the visible disc: `aimed` is what that
 *     hook applies to the light, so the shading and the shadow agree.
 *   The fit (`frame`, the frame hook's `before`): only when the acgl2 install asks (`record.takeover`: the knob and acgl2 drawing this frame) and the gate is open. It reads the camera the way
 *     the FrameInput does (the camera record's `cellCamera`: view, projection and position) and fits the near cascade (world-geom `NearCascadeFit`), publishes the near volume, runs the safety net
 *     (`record.onFit`, before any object is posed into acgl2), then publishes the map. A frame that fits nothing leaves `record.valid` false: it is a frame without a shadow.
 *   The distance anchor (distance rule P8): with the anchor placed and not suspended (the same test the FrameInput applies to `anchorChar`), the fit is the CHARACTER-anchored region (world-geom `charRegionSphere`:
 *     the part of the view within 64 + 5 m of the character), and acgl2 casts an object when it is on screen and within the same band of the character (draw/ShadowPass.ts). Map View and a page before login have no anchor and
 *     keep the camera slice and the map-containment rule exactly as before.
 *   The indoor skip (perf/indoor-shadow-skip): a frame whose indoor view draws no landscape backdrop has no receiver, so no map is fitted or drawn for it. The DreamWeave edition's default is ON
 *     (`?shadowindoorskip=0` off; `gfxDebug.set('shadowIndoorSkip', false)` for a live A/B; config.json `"shadowIndoorSkip": false` turns it off for a whole deployment).
 *
 * The cascade fit's math is three-free (world-geom). What still reads three here is the INPUT side: the sun light, the sky objects the aim reads and the camera object. Those move with
 * the lights and camera units; this file changes only where they are read.
 */
import { Vec3 } from '@ac/world-geom/math/vec3obj.js';
import { type CascadeFitOptions, NearCascadeFit, SH_AIM_Y_FADE, SH_DEFAULT_FIT, SH_LEGACY_FIT, SH_SOFT_WIDTHS_M, SH_STRENGTH_FLOOR, shadowStrength, shadowsActive } from '@ac/world-geom/shadowFit.js';
import { shadowRecord, type ShadowRecord } from '@ac/world-geom/records/shadow.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';
import { addSunAimHook, blendAim, SUN_AIM_DEBUG_SWITCH, sunAimFor, type SunAimSource } from '../gfx/shadows/sunAim.js';
import { shadowIndoorSkipConfigOff } from '../edition.js';
import { pagePerfSwitch } from '../perf/perfSwitch.js';
import type { CameraRecord } from '@ac/world-geom/records/camera.js';
import { distanceAnchor, type DistanceAnchorView } from '@ac/world-geom/distanceAnchor.js';

export const SHADOW_INDOOR_SKIP_DREAMWEAVE_DEFAULT = true;
const shadowIndoorSkipPage = pagePerfSwitch('shadowindoorskip', SHADOW_INDOOR_SKIP_DREAMWEAVE_DEFAULT);
/**
 * The page switch under the deployment kill switch: config.json `"shadowIndoorSkip": false` (DreamWeave edition only, handed over by setEdition) turns the skip off for every player,
 * whatever the URL says; `?shadowindoorskip=0` turns it off on every build; `=1` is honoured only where URL overrides are (perfSwitch.ts).
 */
export const shadowIndoorSkipOn: () => boolean = () => !shadowIndoorSkipConfigOff() && shadowIndoorSkipPage();

/** The gfxDebug switch name (gfxDebug.set(name, on)); the report is `info().shadows.indoorSkip`. */
export const SHADOW_INDOOR_SKIP_DEBUG_SWITCH = 'shadowIndoorSkip';

/**
 * Whether this frame's pass is skipped for want of a receiver: the switch is on and no outdoor surface is in view. `outdoorSurfacesInView` is the (costly) env
 * question, asked only after the switch is known to be on.
 */
export function indoorShadowSkip(enabled: boolean, outdoorSurfacesInView: () => boolean): boolean {
  return enabled && !outdoorSurfacesInView();
}

/** The gfxDebug switch that turns the character anchor off for the shadow (the A arm of the distance-rule A/B): the camera slice and the map-containment rule, as before P8. */
export const SHADOW_CHAR_ANCHOR_DEBUG_SWITCH = 'shadowCharAnchor';

/** The gfxDebug switch that puts the pre-change fit back (the A arm of the shadow-distance A/B). */
export const SHADOW_LEGACY_FIT_DEBUG_SWITCH = 'shadowLegacyFit';

/** What `gfxDebug.info().shadows` reports. */
export interface ShadowReport {
  /** The gate as it last decided. */
  active: boolean;
  /** The indoor skip is in force: the switch, page default or the debug override. */
  indoorSkip: boolean;
  /** Frames the indoor skip held the pass off (the gate would otherwise have been on), since the page loaded. */
  indoorSkipped: number;
  strength: number;
  /** Whether the last frame that asked fitted a map. */
  fitted: boolean;
  /** How many times the held sun direction moved. */
  sunKeyChanges: number;
  /** The held sun direction (unit, toward the sun) and the rule it follows (`sunStepDeg`: degrees, below 0 the earlier stepped rule). */
  sun: number[];
  sunStepDeg: number;
  /** The soft filter in force: its penumbra width (m, 0 = one tap) and the last published half width in texels. */
  softM: number;
  softTexels: number;
  /** The fit in force: the view depth (m) the map covers, its side in texels, the sphere radius (m), the world size of a texel (m) and the pullback toward the sun (m). */
  reachM: number;
  mapSize: number;
  radius: number;
  texel: number;
  pullback: number;
  /** The last fit was the character-anchored region (distance anchor present), not the camera slice. */
  anchored: boolean;
  /** Half the map's world extent (m), the snapped centre of the map (world) and the map matrix (world -> [0,1]^3, column-major): what the live evidence tool projects a building and its shadow tip through. */
  half: number;
  center: number[];
  map: number[];
}

export interface ShadowHostOptions {
  /** The record the fit writes (tests inject their own). Default: the page's. */
  record?: ShadowRecord;
  /** The page switch for the indoor skip (tests inject). Default: the page's `?shadowindoorskip=` / edition default. */
  indoorSkipPage?: () => boolean;
  /** The world camera record the fit reads (tests inject). Default: the one the gfx env hands the frame (`env.cameraRecord()`); none, no shadow. */
  camera?: () => CameraRecord | null;
  /** The distance anchor the fit reads (tests inject). Default: the shared one. */
  anchor?: DistanceAnchorView;
}

export class ShadowHost implements SunAimSource {
  readonly record: ShadowRecord;
  readonly fit = new NearCascadeFit();
  /** The `sunAim` debug switch: false keeps retail's direction for the cascade, the strength and the world draw. */
  aimEnabled = true;
  /** Replace the fit's map side, reach and pullback (the debug A/B; the next frame fits with them). */
  setFit(o: CascadeFitOptions): void { this.fit.size = o.size; this.fit.reachM = o.reachM; this.fit.casterHeightM = o.casterHeightM; this.fit.wholeObjects = o.wholeObjects; this.fit.texelBias = o.texelBias; this.fit.sunStepDeg = o.sunStepDeg; this.fit.softM = o.softM; }
  /** The `shadowSoft` strength (0 = one hardware tap, 1 = the 4-tap width, 2 = the 9-tap width); any other value is ignored. */
  setSoft(v: number): void { const w = SH_SOFT_WIDTHS_M[v]; if (w !== undefined) this.fit.softM = w; }
  /** The `shadowSoftBias` value: the soft filter's extra bias per texel of half width (0..1). */
  setSoftBias(v: number): void { if (v >= 0 && v <= 1) this.fit.softBiasPerTexel = v; }
  /** The `shadowSunStep` value: degrees (0 = every frame), or -1 for the earlier stepped rule. */
  setSunStep(v: number): void { if (v === -1 || (v >= 0 && v <= 5)) this.fit.sunStepDeg = v; }
  /** The `shadowCharAnchor` debug switch: false puts the camera slice and the containment rule back for a live A/B (null and true: the anchor decides). */
  charAnchorDebug: boolean | null = null;
  /** The `shadowIndoorSkip` debug switch (null: the page switch decides). */
  indoorSkipDebug: boolean | null = null;
  /** Frames the indoor skip turned an otherwise live gate off. */
  indoorSkipped = 0;
  private readonly indoorSkipPage: () => boolean;
  private readonly cameraOf: ((ctx: GfxFrameContext) => CameraRecord | null);
  private readonly anchor: DistanceAnchorView;
  private readonly sunRaw = new Vec3();
  /** The fully aimed direction sunAimFor wrote this frame (blended into sunRaw by its weight). */
  private readonly aimDir = new Vec3();
  private aimOn = false;
  private gateFrame = -1;
  private gateOn = false;
  private strength = 0;
  private fitted = false;
  /** `sunRaw` as the array the world-geom fit reads (a Vec3 has no indexed elements). */
  private readonly sunArr = new Float64Array(3);

  constructor(opts: ShadowHostOptions = {}) {
    this.record = opts.record ?? shadowRecord;
    this.indoorSkipPage = opts.indoorSkipPage ?? shadowIndoorSkipOn;
    this.anchor = opts.anchor ?? distanceAnchor;
    const injected = opts.camera;
    this.cameraOf = injected ? () => injected() : (ctx) => ctx.env.cameraRecord?.() ?? null;
  }

  /** Whether the indoor skip is in force (the debug override, else the page switch). */
  get indoorSkipEnabled(): boolean { return this.indoorSkipDebug ?? this.indoorSkipPage(); }

  /**
   * This frame's gate (idempotent by ctx.frame): the effect is on, the viewer is outdoors, the camera is a perspective camera, the strength (dusk fade) is above 0 and the indoor skip
   * does not hold the pass off. The aim hook and the frame hook both ask; the first decides.
   */
  gate(ctx: GfxFrameContext): boolean {
    if (ctx.frame === this.gateFrame) return this.gateOn;
    this.gateFrame = ctx.frame;
    const sun = ctx.env.sun();
    let strength = 0;
    let aimW = 0;
    if (sun && ctx.effects.shadows) {
      this.sunRaw.set(sun.sunDir[0], sun.sunDir[1], sun.sunDir[2]);
      if (this.sunRaw.lengthSq() > 0) {
        // High aims the sun at the visible disc (sunAim.ts): the cascade, the strength and the world draw all use it. The aimed share fades by the disc (SH_AIM_Y_FADE), the retail share
        // by retail's band, blended by the weight.
        aimW = this.aimEnabled ? sunAimFor(ctx, this.sunRaw, this.aimDir) : 0;
        if (aimW > 0) {
          const s = aimW * shadowStrength(this.aimDir.y, sun.sunIntensity, SH_AIM_Y_FADE) + (1 - aimW) * shadowStrength(this.sunRaw.y, sun.sunIntensity);
          strength = s < SH_STRENGTH_FLOOR ? 0 : s;
          blendAim(this.sunRaw, this.aimDir, aimW, this.sunRaw);
        } else {
          strength = shadowStrength(this.sunRaw.y, sun.sunIntensity);
        }
      }
    }
    this.aimOn = aimW > 0;
    // The world camera record is always a perspective camera; with none (no world camera yet) there is nothing to fit against.
    const persp = this.cameraOf(ctx) !== null;
    this.strength = strength;
    let on = persp && shadowsActive(ctx.effects.shadows, ctx.env.sealedInterior(), strength);
    // An indoor frame with no landscape in it has no receiver: the same state as the gate off, so no map is fitted or drawn.
    if (on && indoorShadowSkip(this.indoorSkipEnabled, () => this.outdoorInView(ctx))) { on = false; this.indoorSkipped++; }
    this.gateOn = on;
    return on;
  }

  /** env.outdoorSurfacesInView reads the camera record, which the frame's pose publish keeps current. */
  private outdoorInView(ctx: GfxFrameContext): boolean {
    return ctx.env.outdoorSurfacesInView();
  }

  /** This frame's aimed sun direction (unit, toward the sun), or null when the aim is off. Runs the gate first (idempotent by frame). The SunAimHook applies it to the light. */
  aimed(ctx: GfxFrameContext): Vec3 | null {
    this.gate(ctx);
    return this.aimOn ? this.sunRaw : null;
  }

  /**
   * The frame hook's `before`: fit the near cascade into the record when acgl2 wants a shadow this frame (`record.takeover`) and the gate is open. Otherwise nothing is fitted: a frame
   * without a shadow, never one handed to three.
   */
  frame(ctx: GfxFrameContext): void {
    const rec = this.record;
    rec.invalidate();
    this.fitted = false;
    if (rec.takeover?.() !== true) return;
    if (!this.gate(ctx)) return;
    const cam = this.cameraOf(ctx);
    if (cam === null) return;
    const cc = cam.cellCamera;
    this.sunArr[0] = this.sunRaw.x; this.sunArr[1] = this.sunRaw.y; this.sunArr[2] = this.sunRaw.z;
    this.fit.sizeCap = rec.sizeCap; // acgl2 fell back from the wanted side (a GPU limit, a failed framebuffer): fit for the side it really has
    // The character-anchored fit goes with the whole-object caster rule (the legacy fit keeps the old rule, so it keeps the camera slice too).
    const an = this.anchor;
    const char = this.fit.wholeObjects && this.charAnchorDebug !== false && an.placed && !an.suspended ? an.char : null;
    if (!this.fit.fit(cc.view, cc.proj, cc.cameraPos, this.sunArr, char)) return;
    this.fit.publishVolume(rec);
    // The offscreen-objects safety net: it wakes a suppressed creature inside the volume just fitted, before the object feed poses anything into acgl2. A throwing listener is logged and dropped.
    const hook = rec.onFit;
    if (hook) {
      try { hook(); } catch (err) {
        rec.onFit = null;
        console.error('[dw] near-caster listener failed; dropped', err);
      }
    }
    this.fit.publishMap(rec, this.strength);
    this.fitted = true;
  }

  /** The frame hook's `after`: this frame's map is spent. */
  endFrame(): void { this.record.invalidate(); }

  /** `gfxDebug.info().shadows`. */
  report(): ShadowReport {
    return { active: this.gateOn, indoorSkip: this.indoorSkipEnabled, indoorSkipped: this.indoorSkipped, strength: this.strength, fitted: this.fitted, sunKeyChanges: this.fit.sunKeyChanges, sun: Array.from(this.fit.sunQ), sunStepDeg: this.fit.sunStepDeg, softM: this.fit.softM, softTexels: this.record.soft, reachM: this.fit.reachM, mapSize: this.fit.mapSide, radius: this.fit.radius, texel: this.fit.texel, pullback: this.fit.pullback, anchored: this.fit.anchored, half: this.fit.radius, center: Array.from(this.fit.center), map: Array.from(this.fit.map) };
  }
}

/** The shadow host each runtime's installShadows made, for installSunAim. */
const hosts = new WeakMap<object, ShadowHost>();

export const installShadows: GfxFeatureInstaller = (rt) => {
  const host = new ShadowHost();
  hosts.set(rt, host);
  // Not `rendersWithThree`: the fit is data acgl2 reads, and three renders nothing in the frame.
  rt.pipeline.addFrameHook({ id: 'shadows', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugSwitch(SHADOW_INDOOR_SKIP_DEBUG_SWITCH, (on) => { host.indoorSkipDebug = on; });
  rt.debugSwitch(SHADOW_CHAR_ANCHOR_DEBUG_SWITCH, (on) => { host.charAnchorDebug = on; });
  // The live A/B and tuning hooks (gfxDebug.set): `shadowLegacyFit` true = the fit from before the shadow-distance change (an 18 m slice in a 2048 map, a fixed pullback), false = the shipped one;
  // `shadowReach` = the view depth (m) the map covers, `shadowMapSize` = its side in texels (the map is reallocated on a change).
  rt.debugSwitch(SHADOW_LEGACY_FIT_DEBUG_SWITCH, (on) => { host.setFit(on ? SH_LEGACY_FIT : SH_DEFAULT_FIT); });
  rt.debugValue?.('shadowReach', (v) => { if (v >= 1) host.fit.reachM = v; });
  rt.debugValue?.('shadowMapSize', (v) => { if (v >= 256 && v <= 8192) host.fit.size = Math.floor(v); });
  // `shadowSoft` = 0 (one hardware tap, the earlier look), 1 or 2 (the soft filter's two widths); `shadowSunStep` = degrees the sun moves before the map follows (0 every frame, -1 the earlier steps).
  rt.debugValue?.('shadowSoft', (v) => host.setSoft(v));
  rt.debugValue?.('shadowSunStep', (v) => host.setSunStep(v));
  rt.debugValue?.('shadowSoftBias', (v) => host.setSoftBias(v));
  rt.debugInfo('shadows', () => host.report());
};

/**
 * The light half of the High sun aim (sunAim.ts): a frame hook that points the sun light at the disc for the rest of the frame and puts it back after. Installed right after
 * installShadows and after installLights (whose daylight gain reads the retail light), before clouds and water; a runtime without installShadows gets nothing.
 */
export const installSunAim: GfxFeatureInstaller = (rt) => {
  const host = hosts.get(rt);
  if (!host) return;
  addSunAimHook(rt, host);
  rt.debugSwitch(SUN_AIM_DEBUG_SWITCH, (on) => { host.aimEnabled = on; });
};
