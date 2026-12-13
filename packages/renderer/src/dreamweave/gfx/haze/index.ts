/**
 * Enhanced Graphics: far haze (effect `haze`, on from Low). Reach: pushes the fog end out by tier, scaled with the retail fog
 * end (fogReach.ts scaledTarget: night keeps its short fog in proportion) and clamped to the terrain actually drawn, eased
 * over 1.0 s, and lets the camera far plane follow. Colour: tints the fog toward the sky behind it (below). Registers
 * through the GfxRuntime only: one shader step (`haze`), one frame hook (`haze`), one debug switch (`hazeProbe`) and one
 * debug report (`haze`).
 *
 * The fog is changed through SkyboxRenderer's fog extension, so an environs override still wins (Task 3). Haze is
 * active only while the effect is on, outdoors, with distance fog on and not in map view. When any of those turns
 * false the far plane ends at the camera's own retail plane (captured when haze first sees the camera). With the
 * effect off or in map view the fog end eases back to the retail value, then the extension is cleared and, since the
 * sky's next fog tick re-applies retail, the plane is held past the fog still shown for RELEASE_HOLD_S. In a sealed
 * interior or with distance fog off no fog tick runs, so on the first such frame haze releases at once: the sky puts
 * the retail distances back (restoreRetailFog) and the plane drops with no ease and no hold. NO_EFFECTS (Classic or uninstall) does the latter at once
 * inside the listener: frame hooks only run on Enhanced frames, so Classic never waits for one.
 *
 * Colour (Task 6): one shader step (shader.ts, `compile: { effect: 'haze' }`) tints the fog toward the sky in the view
 * direction, read from a 16 px sky probe (probe.ts). In the same `before`, while the colour applies, the probe refreshes
 * at most once a second, and at once on a time-of-day jump or a day-group change. The lookup direction comes from the
 * rendering camera's own `viewMatrix` in the shader (shader.ts), so no camera state is copied here.
 * The colour applies (`dwHazeOn` 1) only with the effect on, outdoors, fog on, not in map view, while the sky's keyframes
 * have world fog (env.worldFogActive), and once the probe has rendered. An environs override fades it out with the override's own blend (`dwHazeOn` = 1 - transition, exactly 0 at
 * transition 1 and above, so the override's fog colour then applies unchanged); while one is active the probe is not
 * refreshed (the frame's sky is fogged then, the probe's never is) and the last cube is kept. Clearing an override
 * snaps back, as retail does. `dwHazeProbe` (the `hazeProbe` switch) is gated by `dwHazeOn`, so magenta shows only
 * where the colour path is live. `after` puts `dwHazeOn` and `dwHazeProbe` back to 0, so a retail draw outside an Enhanced frame mixes toward `fogColor`. The probe draws the sky
 * layers as this frame shows them, the Veil included, which is why GFX_FEATURES installs haze after the Veil (its
 * `before` shows the Veil and hides the retail dome). Debug switch `hazeProbe` makes the fog colour flat magenta.
 */
import * as THREE from 'three';
import { NO_EFFECTS, type GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import { sameEffects, type GfxFeatureInstaller } from '../runtime.js';
import { veilRootIn } from '../sky/index.js';
import { FogEase, HAZE_FOG_TARGET_M, effectiveFogEnd, farPlaneFor, farState, scaledFogNear, scaledTarget } from './fogReach.js';
import { HazeProbe, HazeProbeSchedule, HazeSkyView } from './probe.js';
import { createHazeStep, type HazeUniforms } from './shader.js';
import type { RetailShaderStep } from '../shaderRegistry.js';

export const HAZE_HOOK_ID = 'haze';
export const HAZE_DEBUG_INFO = 'haze';
/** gfx-ab probe row (Task 7): the haze fog colour draws flat magenta. */
export const HAZE_DEBUG_SWITCH = 'hazeProbe';

/** Why the colour does or does not apply this frame (debug report). */
export type HazeColourReason = 'on' | 'off' | 'mapView' | 'noFog' | 'sealed' | 'noWorldFog' | 'override' | 'no-sky' | 'no-camera' | 'no-renderer';

const RETAIL_FAR_M = 2400;
/** The longest step the ease takes in one frame (a stalled tab must not jump the fog). */
const MAX_DT_S = 0.25;
/**
 * After a soft release (effect off, map view) the extension is gone but the fog still shows the last value it returned until
 * SkyboxRenderer's next fog tick (about every 0.8 s) re-applies retail. The far plane is held past that value for this long,
 * then drops to the retail plane (a fixed hold, not a tick signal: with the extension cleared nothing reports the tick).
 */
const RELEASE_HOLD_S = 1.0;

export function createHazeInstaller(
  now: () => number = () => performance.now() / 1000,
  parts: { step: RetailShaderStep; uniforms: HazeUniforms } = createHazeStep(),
): GfxFeatureInstaller {
  return (rt) => {
    const { uniforms } = parts;
    let probe: HazeProbe | null = null;
    const view = new HazeSkyView();
    const schedule = new HazeProbeSchedule();
    const at = new THREE.Vector3();
    let probeSwitch = false;
    let refreshes = 0;
    let colourReason: HazeColourReason = 'off';
    const ease = new FogEase(1.0);
    let wanted = false;
    let retailFar = RETAIL_FAR_M;
    let retailNear = 150;
    let target = RETAIL_FAR_M;
    let engaged = false; // extension installed
    // Engaged, retail values not yet seen. Stays true if the extension is never called (fog disabled or worldFog 0), which is
    // harmless: the fog then shows nothing, and the first call after fog returns snaps the ease to the true retail far.
    let fresh = false;
    /** The far the extension last RETURNED: what the fog shows (it updates on the sky's tick cadence, not per frame). */
    let applied = 0;
    let holdLeft = 0;
    let lastT: number | null = null;
    let lastReason = 'off';

    const extension = (r: { near: number; far: number }): { near: number; far: number } => {
      if (fresh) {
        // The ease starts at the Sunny 2400; the first extension call learns the true retail far (night is 400), so start there.
        fresh = false;
        ease.snap(r.far);
        target = r.far;
      }
      retailFar = r.far;
      retailNear = r.near;
      const far = Math.max(0, Number.isFinite(ease.value) ? ease.value : r.far);
      const near = Math.min(far, Math.max(0, scaledFogNear(r.near, r.far, far)));
      const out = Number.isFinite(near) ? { near, far } : { near: r.near, far: r.far };
      applied = out.far;
      farState.fogEndM = applied;
      return out;
    };

    /**
     * The camera's own far plane, captured the first time haze sees the camera (at install when it exists, else on the first
     * plane write), before haze has ever moved it: the retail plane every release returns to, so Classic's never changes.
     */
    let retailPlane: number | null = null;
    const camera = (): THREE.PerspectiveCamera | null => {
      const cam = rt.env().camera();
      if (cam && retailPlane === null) retailPlane = cam.far;
      return cam;
    };
    camera();
    /** Far plane for a fog end, or the retail plane (null). */
    const setPlane = (fogEnd: number | null): void => {
      const cam = camera();
      if (!cam || retailPlane === null) return;
      const far = fogEnd === null ? retailPlane : farPlaneFor(fogEnd, retailPlane);
      if (cam.far === far) return;
      cam.far = far;
      cam.updateProjectionMatrix();
    };

    /**
     * Clear the extension. `now` (Classic, and a guard under which no fog tick runs: a sealed interior, distance fog off): the
     * host puts the retail distances back on the fog at once (restoreRetailFog) and the plane drops to retail now. Otherwise
     * (effect off, map view) the next fog tick re-applies retail, so the plane is held past what the fog still shows for
     * RELEASE_HOLD_S.
     */
    const release = (now: boolean): void => {
      const host = rt.env().fogHost();
      host?.setFogExtension(null);
      engaged = false;
      fresh = false;
      ease.snap(retailFar);
      target = retailFar;
      farState.fogGoalM = retailFar; farState.fogGoalRingM = null;
      if (now) {
        host?.restoreRetailFog?.();
        holdLeft = 0; applied = 0; farState.fogEndM = retailFar; setPlane(null);
      } else holdLeft = RELEASE_HOLD_S;
    };

    const dropProbe = (): void => {
      probe?.dispose();
      probe = null;
      uniforms.dwHazeCube.value = null;
      uniforms.dwHazeOn.value = 0;
      uniforms.dwHazeProbe.value = 0;
      schedule.reset();
    };

    /** The colour half of `before`: probe refresh and uniforms. `guard` is the reach guard (null = haze may apply). */
    const colour = (ctx: Partial<GfxFrameContext>, t: number, guard: HazeColourReason | null): void => {
      const env = rt.env();
      uniforms.dwHazeOn.value = 0;
      uniforms.dwHazeProbe.value = 0;
      // The camera this frame actually renders with (env.camera() is the scene manager's; they are the same today).
      const cam = (ctx.camera as THREE.Camera | undefined) ?? null;
      const sky = env.skyObjects();
      const renderer = ctx.renderer;
      // A keyframe pair without world fog applies no fog this tick (the fog keeps its last values): no sky colour on it either.
      const reason: HazeColourReason | null = guard
        ?? (!env.worldFogActive() ? 'noWorldFog' : !sky ? 'no-sky' : !cam ? 'no-camera' : !renderer ? 'no-renderer' : null);
      colourReason = reason ?? 'on';
      if (reason !== null || !cam || !renderer) return;
      const override = env.fogOverrideActive();
      const fade = override ? Math.max(0, 1 - env.fogOverrideTransition()) : 1;
      // The world draw updates the camera's matrixWorld (through its parents) a moment later; doing it now gives the probe
      // this frame's position instead of the last frame's.
      cam.updateWorldMatrix(true, false);
      // threeOff: the sky probe is three.js rendering the sky into a cube, so no probe refresh (the cube it last drew stays, and the fog reach below does not need it).
      if (!override && ctx.threeOff !== true && schedule.due(t, env.timeOfDay(), env.dayGroup())) {
        const p = (probe ??= new HazeProbe());
        cam.getWorldPosition(at);
        const layers = [env.skyGradient(), sky, ctx.scene ? veilRootIn(ctx.scene) : null];
        view.withSky({ layers, ambient: env.skyAmbient(), sun: env.sun() }, (root) => p.update(renderer, root, at, env.skyBackground()));
        uniforms.dwHazeCube.value = p.texture;
        refreshes++;
      }
      uniforms.dwHazeOn.value = uniforms.dwHazeCube.value ? fade : 0;
      if (fade < 1) colourReason = 'override';
      uniforms.dwHazeProbe.value = wanted && probeSwitch && uniforms.dwHazeOn.value > 0 ? 1 : 0;
    };

    const before = (ctx: GfxFrameContext): void => {
      const env = rt.env();
      const t = now();
      const dt = lastT === null ? 0 : Math.min(MAX_DT_S, Math.max(0, t - lastT));
      lastT = t;
      const host = env.fogHost();
      const guard = !wanted ? 'off' : env.mapView() ? 'mapView' : !env.distanceFogEnabled() ? 'noFog' : env.sealedInterior() ? 'sealed' : null;
      lastReason = guard ?? 'on';
      colour(ctx ?? {}, t, guard);
      if (!host) return;
      if (guard === 'sealed' || guard === 'noFog') {
        // No fog tick runs here, so an ease back would never reach the fog: release on the first guarded frame, with the
        // retail distances restored and the plane dropped at once (also ends a release hold that was still running).
        if (engaged || holdLeft > 0) release(true);
        return;
      }
      if (!engaged && holdLeft > 0) {
        holdLeft -= dt;
        if (holdLeft <= 0) {
          // A guard may have changed during the hold (map view, then a sealed cell): if no tick re-applied retail, put it back now.
          host.restoreRetailFog?.();
          holdLeft = 0; applied = 0; farState.fogEndM = retailFar; setPlane(null);
        }
        else setPlane(applied);
      }
      if (guard === null) {
        const tier = rt.state().active;
        const goal = tier === 'low' || tier === 'medium' || tier === 'high'
          ? effectiveFogEnd({ retailFar, target: scaledTarget(HAZE_FOG_TARGET_M[tier], retailFar), drawDistanceBlocks: env.effectiveDrawDistance(), loadedDrawDistanceBlocks: env.loadedDrawDistance(), ringOuterM: farState.ringOuterM })
          : retailFar;
        if (Math.abs(goal - target) >= 1) { target = goal; ease.set(goal); }
        if (engaged && farState.ringOuterM === null && farState.ringDrawnM === null && ease.value > goal + 1) {
          // No horizon ring is drawn (a teleport dropped it, or none was ever built) and the fog still reaches past the grid
          // edge it now has to hide: snap in, and re-apply the fog now rather than on the next tick. A shed keeps easing,
          // because the ring stays drawn (ringDrawnM set) until the ease is done.
          ease.snap(goal);
          host.reapplyFog?.();
        }
        farState.fogGoalM = target; farState.fogGoalRingM = farState.ringOuterM;
        if (!engaged) { host.setFogExtension(extension); engaged = true; fresh = true; holdLeft = 0; /* applied kept: the fog may still show the last value until the next tick */ }
      } else {
        if (!engaged) { lastReason = guard; return; }
        if (Math.abs(retailFar - target) >= 1) { target = retailFar; ease.set(retailFar); }
        farState.fogGoalM = target; farState.fogGoalRingM = null;
      }
      ease.step(dt);
      if (Math.abs(ease.value - target) < 1) ease.snap(target);
      if (guard !== null && Math.abs(ease.value - retailFar) < 1) {
        // Effect off or map view: the next fog tick re-applies retail; hold the plane past what the fog still shows.
        release(false);
        setPlane(applied);
        return;
      }
      setPlane(Math.max(ease.value, applied));
    };

    const after = (): void => { uniforms.dwHazeOn.value = 0; uniforms.dwHazeProbe.value = 0; };

    rt.shader.add(parts.step);
    rt.pipeline.addFrameHook({ id: HAZE_HOOK_ID, before, after });
    rt.debugSwitch(HAZE_DEBUG_SWITCH, (on) => { probeSwitch = on; });
    rt.onEffects((e: Readonly<GfxEffects>) => {
      wanted = e.haze;
      if (!e.haze) dropProbe();
      if (sameEffects(e, NO_EFFECTS)) {
        if (engaged || holdLeft > 0 || farState.fogEndM !== retailFar) release(true);
        else { setPlane(null); farState.fogGoalM = retailFar; farState.fogGoalRingM = null; }
        applied = 0;
        lastT = null;
      }
    });
    rt.debugInfo(HAZE_DEBUG_INFO, () => {
      const tier = rt.state().active;
      return {
        on: engaged, wanted, reason: lastReason, target: tier === 'low' || tier === 'medium' || tier === 'high' ? scaledTarget(HAZE_FOG_TARGET_M[tier], retailFar) : null,
        fogEnd: ease.value, fogGoal: farState.fogGoalM, fogGoalRing: farState.fogGoalRingM, far: rt.env().camera()?.far ?? null, retailNear,
        colour: colourReason, probeRefreshes: refreshes, hazeProbe: probeSwitch, hazeOn: uniforms.dwHazeOn.value,
      };
    });
  };
}

const DEFAULT_PARTS = createHazeStep();
/** The step the shipped installer registers. */
export const HAZE_STEP: RetailShaderStep = DEFAULT_PARTS.step;
export const installHaze: GfxFeatureInstaller = createHazeInstaller(undefined, DEFAULT_PARTS);
