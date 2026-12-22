/**
 * Enhanced Graphics - the one install call main.ts makes (DreamWeave edition only).
 *
 * Follows the GfxController: while `active` is 'classic' nothing of the pipeline is attached (no frame hook), so Classic renders
 * exactly as upstream. On the first non-classic state it installs the frame hook; on the way back to classic it removes it.
 * Changes apply synchronously inside the subscribe callback, so a setPreset() takes effect on the very next SceneManager.render().
 *
 * The frame-time shed is wired regardless of the preset: DynamicResolution asks it first, and the
 * controller's shed() returns false at 'classic', which leaves the resolution rules as they were.
 *
 * The effect phases register through one GfxRuntime (runtime.ts), installed once here, and hear the effects in force through one
 * controller subscription fanned out to them (NO_EFFECTS on the way back to Classic and on uninstall). The fan-out also carries
 * `chosenEffects` (onEffects's third argument) and emits when either set changes. Nothing here patches a retail program: acgl2 owns
 * its shaders, so the old retail shader scaffold (a registry of GLSL steps spliced into the lit programs) is gone.
 */
import type { WorldCanvas } from '../../scene/WorldCanvas.js';
import { GFX_DEBUG_HANDLE, NO_EFFECTS, type GfxController, type GfxState } from './contract.js';
import { NULL_ENV, type GfxWorldEnv } from './env.js';
import { GfxPipeline } from './GfxPipeline.js';
import { GfxDebugRegistry, GfxEffectsFanout, type GfxFeatureInstaller, type GfxRuntime } from './runtime.js';
import { installShadows, installSunAim } from '../acgl2/shadowHost.js';
import { installGlow } from '../acgl2/glowHost.js';
import { installDetailFade } from '../acgl2/detailFadeHost.js';
import { installContactShadows } from '../acgl2/contactShadowHost.js';
import { installPlayerRing } from '../acgl2/playerRingHost.js';
import { installMipChain } from '../acgl2/mipChainHost.js';
import { installGrass } from '../acgl2/grassHost.js';
import { installWater } from '../acgl2/waterHost.js';
import { installFarShading } from '../acgl2/farShadingHost.js';
import { installSoftGlow } from '../acgl2/softGlowHost.js';
import { installMultiPassAlpha } from '../acgl2/multiPassAlphaHost.js';
import { installHoverHighlight } from '../hover/hoverHighlightHost.js';
import { installHemi } from '../acgl2/hemiHost.js';
import { installFogOrigin } from '../acgl2/fogOriginHost.js';
import { installFoliage } from '../acgl2/foliageHost.js';
import { installHazeColour } from '../acgl2/hazeColourHost.js';
import { installGrade } from '../acgl2/gradeHost.js';
import { installGodRays } from '../acgl2/godRaysHost.js';
import { installSunGlare } from '../acgl2/sunGlareHost.js';
import { installSky } from './sky/index.js';
import { installClearNights } from './sky/clearNights.js';
import { installClouds } from './clouds/index.js';
import { installSkyDetail } from './skydetail/index.js';
import { installHaze } from './haze/index.js';
import { installHorizon } from './horizon/index.js';

/** The parts of SceneManager install touches (structural, so tests pass a plain object). */
export interface GfxSceneHost {
  frameHook: ((renderer: WorldCanvas, draw: () => void) => void) | null;
  frameShed: { shed(): boolean; restore(): boolean } | null;
}

export interface GfxInstallDeps {
  sceneManager: GfxSceneHost;
  controller: GfxController;
  /** Where `__ac.gfx` is set (main.ts passes debugBag(): a detached object on a deployed page). */
  debugBag?: Record<string, unknown>;
  /** The world state effects read (main.ts: createGfxWorldEnv). Default NULL_ENV. */
  env?: GfxWorldEnv;
  /** Test seam. */
  pipeline?: GfxPipeline;
  /** The effect phases (default GFX_FEATURES). */
  features?: readonly GfxFeatureInstaller[];
}

export interface GfxInstallation {
  readonly pipeline: GfxPipeline;
  readonly runtime: GfxRuntime;
  /** Whether the pipeline is attached now (active is not 'classic'). */
  readonly attached: boolean;
  /** Detach everything and stop following the controller. */
  uninstall(): void;
}

/** Debug handle (`__ac.gfxDebug`, debug pages only: debugBag is a detached object on a deployed page). */
export const GFX_DEBUG_TOOLS = 'gfxDebug';

export interface GfxDebugTools {
  /**
   * A named switch (whatever the phases register through GfxRuntime.debugSwitch).
   * Returns true when applied, false for an unknown name (never throws for one: gfx-ab fails loudly on false). A numeric
   * value (GfxRuntime.debugValue) takes a finite number and refuses anything else (false).
   */
  set(name: string, on: boolean | number): boolean;
  /**
   * Every named report the phases registered (GfxRuntime.debugInfo; the shadows report is `shadows`, absent until it registers).
   */
  info(): Record<string, unknown>;
}

/**
 * The effect phases, in install order: shadows and their High sun aim, the lamp / torch glow gain, far shading, the hemisphere tint, the colour grade and HDR light ceiling, the Enhanced water level (E11), the full mip chain switch, the contact (blob) shadows, the detail-level
 * dither fade, the foliage switch (wind sway and alpha-to-coverage edges), the haze colour tint, cloud detail, sky detail, the Veil night sky, clear
 * nights (after the Veil: both read the star dome), the horizon ring, then far haze (reach only). The non-retail Enhanced
 * effects acgl2 drops (post, look, the weapon lights, smooth, the water mirror) are gone; see
 * docs/acgl2-dropped-enhanced.md. The horizon ring comes right before far haze: haze's `before` reads farState.ringOuterM and
 * farState.ringDrawnM, so the ring publishes this frame's values first and haze never runs a frame behind them. Install order
 * alone does not keep the fog off a dropped ring: haze's ease takes 1 s. What does is ringDrawnM: when a teleport drops the
 * ring, both values are null in the same frame and haze snaps its fog end in to its goal and re-applies the fog at once
 * (haze/index.ts, SkyboxRenderer.reapplyFog). The ring does read what haze writes in `before`, one frame late:
 * farState.fogGoalM and fogGoalRingM decide when a shed ring may hide (horizon/index.ts), which is why its shed check also
 * requires fogGoalRingM to be null (on the first shed frame it still holds last frame's ring).
 */
export const GFX_FEATURES: readonly GfxFeatureInstaller[] = [installShadows, installSunAim, installGlow, installFarShading, installHemi, installGrade, installGodRays, installWater, installMipChain, installContactShadows, installDetailFade, installFogOrigin, installFoliage, installHazeColour, installSunGlare, installClouds, installSkyDetail, installSky, installClearNights, installHorizon, installHaze, installPlayerRing, installGrass, installSoftGlow, installMultiPassAlpha, installHoverHighlight];

export function installEnhancedGraphics(deps: GfxInstallDeps): GfxInstallation {
  const { sceneManager: host, controller } = deps;
  const worldEnv = deps.env ?? NULL_ENV;
  const env = (): GfxWorldEnv => worldEnv;
  const pipeline = deps.pipeline ?? new GfxPipeline({ state: () => controller.get(), env });
  const hook = (renderer: WorldCanvas, draw: () => void): void => pipeline.renderFrame(renderer, draw);
  const fanout = new GfxEffectsFanout(env);
  const debug = new GfxDebugRegistry();
  let attached = false;
  const runtime: GfxRuntime = {
    pipeline,
    env,
    state: () => controller.get(),
    onEffects: (fn) => fanout.subscribe(fn),
    debugSwitch: (name, fn) => debug.addSwitch(name, fn),
    debugValue: (name, fn) => debug.addValue(name, fn),
    debugInfo: (name, fn) => debug.addInfo(name, fn),
  };

  const follow = (s: GfxState): void => {
    const want = s.active !== 'classic';
    if (want !== attached) {
      attached = want;
      if (want) {
        host.frameHook = hook;
      } else {
        try {
          fanout.emit(NO_EFFECTS); // features undo their side effects first
        } finally {
          if (host.frameHook === hook) host.frameHook = null;
          pipeline.dispose();
        }
        return;
      }
    }
    if (attached) fanout.emit(s.effects, s.chosenEffects);
  };

  for (const install of deps.features ?? GFX_FEATURES) install(runtime);

  const debugTools: GfxDebugTools = {
    set: (name, on) => debug.set(name, on),
    info: () => debug.info(),
  };

  host.frameShed = { shed: () => controller.shed(), restore: () => controller.restore() };
  const unsubscribe = controller.subscribe(follow);
  follow(controller.get());
  if (deps.debugBag) {
    deps.debugBag[GFX_DEBUG_HANDLE] = controller;
    deps.debugBag[GFX_DEBUG_TOOLS] = debugTools;
  }

  return {
    pipeline,
    runtime,
    get attached() { return attached; },
    uninstall() {
      unsubscribe();
      follow({ ...controller.get(), active: 'classic' });
      if (host.frameShed) host.frameShed = null;
      if (deps.debugBag && deps.debugBag[GFX_DEBUG_HANDLE] === controller) delete deps.debugBag[GFX_DEBUG_HANDLE];
      if (deps.debugBag && deps.debugBag[GFX_DEBUG_TOOLS] === debugTools) delete deps.debugBag[GFX_DEBUG_TOOLS];
    },
  };
}
