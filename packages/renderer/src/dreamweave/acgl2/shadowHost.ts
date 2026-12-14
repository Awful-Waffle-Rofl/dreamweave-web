/**
 * The host half of acgl2's sun shadow: WHEN a shadow is wanted and WHERE the near cascade sits. acgl2 draws the casters and samples the map itself (packages/acgl2/src/draw/ShadowPass.ts,
 * `Acgl2.drawShadowCasters`); this file decides, once per frame and before anything is posed into acgl2, whether a shadow runs and writes the fit into the shadow record
 * (packages/world-geom/src/records/shadow.ts). It replaces the host's old gfx/shadows pass, which fitted the same cascade for three's own shadow map and drew three's casters.
 *
 *   The gate (`ShadowHost.gate`, once per frame): the `shadows` effect is in force (the High tier; `effects()` keeps `sunShadowsLive` for the readers that still ask), the viewer is not in a
 *     sealed interior, the camera is a perspective camera, the strength (the sun's elevation and intensity, faded at dusk: world-geom `shadowStrength`) is above 0, and the indoor skip
 *     (below) does not hold the pass off. The High sun aim (gfx/shadows/sunAim.ts, owned by the lights unit) moves the sun the shadow follows to the visible disc: `aimed` is what that
 *     hook applies to the light, so the shading and the shadow agree.
 *   The fit (`frame`, the frame hook's `before`): only when the acgl2 install asks (`record.takeover`: the knob and acgl2 drawing this frame) and the gate is open. It reads the camera the way
 *     the FrameInput does (`readCameraFrame`: view, projection and position) and fits the near cascade (world-geom `NearCascadeFit`), publishes the near volume, runs the safety net
 *     (`record.onFit`, before any object is posed into acgl2), then publishes the map. A frame that fits nothing leaves `record.valid` false: it is a frame without a shadow.
 *   The indoor skip (perf/indoor-shadow-skip): a frame whose indoor view draws no landscape backdrop has no receiver, so no map is fitted or drawn for it. The DreamWeave edition's default is ON
 *     (`?shadowindoorskip=0` off; `gfxDebug.set('shadowIndoorSkip', false)` for a live A/B; config.json `"shadowIndoorSkip": false` turns it off for a whole deployment).
 *
 * The cascade fit's math is three-free (world-geom). What still reads three here is the INPUT side: the sun light, the sky objects the aim reads and the camera object. Those move with
 * the lights and camera units; this file changes only where they are read.
 */
import * as THREE from 'three';
import { NearCascadeFit, SH_AIM_Y_FADE, SH_STRENGTH_FLOOR, shadowStrength, shadowsActive } from '@ac/world-geom/shadowFit.js';
import { shadowRecord, type ShadowRecord } from '@ac/world-geom/records/shadow.js';
import type { GfxEffects } from '../gfx/contract.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';
import { addSunAimHook, blendAim, SUN_AIM_DEBUG_SWITCH, sunAimFor, type SunAimSource } from '../gfx/shadows/sunAim.js';
import { sunShadowsLive } from '../gfx/shadows/live.js';
import { shadowIndoorSkipConfigOff } from '../edition.js';
import { pagePerfSwitch } from '../perf/perfSwitch.js';
import { readCameraFrame } from './cameraFrame.js';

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
  /** How many times the quantized sun key changed. */
  sunKeyChanges: number;
}

export interface ShadowHostOptions {
  /** The record the fit writes (tests inject their own). Default: the page's. */
  record?: ShadowRecord;
  /** The page switch for the indoor skip (tests inject). Default: the page's `?shadowindoorskip=` / edition default. */
  indoorSkipPage?: () => boolean;
}

export class ShadowHost implements SunAimSource {
  readonly record: ShadowRecord;
  readonly fit = new NearCascadeFit();
  /** The `sunAim` debug switch: false keeps retail's direction for the cascade, the strength and the world draw. */
  aimEnabled = true;
  /** The `shadowIndoorSkip` debug switch (null: the page switch decides). */
  indoorSkipDebug: boolean | null = null;
  /** Frames the indoor skip turned an otherwise live gate off. */
  indoorSkipped = 0;
  private readonly indoorSkipPage: () => boolean;
  private readonly sunRaw = new THREE.Vector3();
  /** The fully aimed direction sunAimFor wrote this frame (blended into sunRaw by its weight). */
  private readonly aimDir = new THREE.Vector3();
  private aimOn = false;
  private gateFrame = -1;
  private gateOn = false;
  private strength = 0;
  private fitted = false;
  private readonly view = new Float64Array(16);
  private readonly proj = new Float32Array(16);
  private readonly pos = new Float64Array(3);
  /** `sunRaw` as the array the world-geom fit reads (a three Vector3 has no indexed elements). */
  private readonly sunArr = new Float64Array(3);

  constructor(opts: ShadowHostOptions = {}) {
    this.record = opts.record ?? shadowRecord;
    this.indoorSkipPage = opts.indoorSkipPage ?? shadowIndoorSkipOn;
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
      this.sunRaw.subVectors(sun.position, sun.target.position);
      if (this.sunRaw.lengthSq() > 0) {
        this.sunRaw.normalize();
        // High aims the sun at the visible disc (sunAim.ts): the cascade, the strength and the world draw all use it. The aimed share fades by the disc (SH_AIM_Y_FADE), the retail share
        // by retail's band, blended by the weight.
        aimW = this.aimEnabled ? sunAimFor(ctx, this.sunRaw, this.aimDir) : 0;
        if (aimW > 0) {
          const s = aimW * shadowStrength(this.aimDir.y, sun.intensity, SH_AIM_Y_FADE) + (1 - aimW) * shadowStrength(this.sunRaw.y, sun.intensity);
          strength = s < SH_STRENGTH_FLOOR ? 0 : s;
          blendAim(this.sunRaw, this.aimDir, aimW, this.sunRaw);
        } else {
          strength = shadowStrength(this.sunRaw.y, sun.intensity);
        }
      }
    }
    this.aimOn = aimW > 0;
    const persp = (ctx.camera as THREE.PerspectiveCamera).isPerspectiveCamera === true;
    this.strength = strength;
    let on = persp && shadowsActive(ctx.effects.shadows, ctx.env.sealedInterior(), strength);
    // An indoor frame with no landscape in it has no receiver: the same state as the gate off, so no map is fitted or drawn.
    if (on && indoorShadowSkip(this.indoorSkipEnabled, () => this.outdoorInView(ctx))) { on = false; this.indoorSkipped++; }
    this.gateOn = on;
    return on;
  }

  /** env.outdoorSurfacesInView reads the camera's matrices: bring them current first. */
  private outdoorInView(ctx: GfxFrameContext): boolean {
    (ctx.camera as THREE.PerspectiveCamera).updateMatrixWorld();
    return ctx.env.outdoorSurfacesInView();
  }

  /** This frame's aimed sun direction (unit, toward the sun), or null when the aim is off. Runs the gate first (idempotent by frame). The SunAimHook applies it to the light. */
  aimed(ctx: GfxFrameContext): THREE.Vector3 | null {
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
    ctx.env.playerRoot()?.updateWorldMatrix(true, true);
    readCameraFrame(ctx.camera, this.view, this.proj, this.pos);
    this.sunArr[0] = this.sunRaw.x; this.sunArr[1] = this.sunRaw.y; this.sunArr[2] = this.sunRaw.z;
    if (!this.fit.fit(this.view, this.proj, this.pos, this.sunArr)) return;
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

  /** The effects in force: the gate needs `shadows`, and the readers that still ask whether casters are live (`sunShadowsLive`) are told. */
  effects(e: Readonly<GfxEffects>): void { sunShadowsLive.on = e.shadows === true; }

  /** `gfxDebug.info().shadows`. */
  report(): ShadowReport {
    return { active: this.gateOn, indoorSkip: this.indoorSkipEnabled, indoorSkipped: this.indoorSkipped, strength: this.strength, fitted: this.fitted, sunKeyChanges: this.fit.sunKeyChanges };
  }
}

/** The shadow host each runtime's installShadows made, for installSunAim. */
const hosts = new WeakMap<object, ShadowHost>();

export const installShadows: GfxFeatureInstaller = (rt) => {
  const host = new ShadowHost();
  hosts.set(rt, host);
  // Not `rendersWithThree`: the fit is data acgl2 reads, and three renders nothing in the frame.
  rt.pipeline.addFrameHook({ id: 'shadows', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.onEffects((e) => host.effects(e));
  rt.debugSwitch(SHADOW_INDOOR_SKIP_DEBUG_SWITCH, (on) => { host.indoorSkipDebug = on; });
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
