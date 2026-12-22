/**
 * Enhanced Graphics: far haze (effect `haze`, on from Low). Reach: pushes the fog end out by tier, scaled with the retail fog
 * end (fogReach.ts scaledTarget: night keeps its short fog in proportion) and clamped to the terrain actually drawn, eased
 * over 1.0 s, and lets the camera far plane follow. The fog colour tint was dropped under acgl2 (docs/acgl2-dropped-enhanced.md).
 * Registers through the GfxRuntime only: one frame hook (`haze`) and one debug report (`haze`).
 *
 * The fog is changed through SkyboxRenderer's fog extension, so an environs override still wins (Task 3). Haze is
 * active only while the effect is on, outdoors, with distance fog on and not in map view. When any of those turns
 * false the far plane ends at the camera's own retail plane (captured when haze first sees the camera). With the
 * effect off or in map view the fog end eases back to the retail value, then the extension is cleared and, since the
 * sky's next fog tick re-applies retail, the plane is held past the fog still shown for RELEASE_HOLD_S. In a sealed
 * interior or with distance fog off no fog tick runs, so on the first such frame haze releases at once: the sky puts
 * the retail distances back (restoreRetailFog) and the plane drops with no ease and no hold. NO_EFFECTS (Classic or uninstall) does the latter at once
 * inside the listener: frame hooks only run on Enhanced frames, so Classic never waits for one.
 * The colour tint (fog toward the sky behind it) and its sky probe are dropped under acgl2: docs/acgl2-dropped-enhanced.md section 14.
 */
import type { CameraRecord } from '@ac/world-geom/records/camera.js';
import { NO_EFFECTS, type GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import { sameEffects, type GfxFeatureInstaller } from '../runtime.js';
import { BASE_NEAR_M, FogEase, HAZE_FOG_TARGET_M, MARGIN_M, effectiveFogEnd, farPlaneFor, farState, ringReachM, scaledFogNear, scaledTarget } from './fogReach.js';

export const HAZE_HOOK_ID = 'haze';
export const HAZE_DEBUG_INFO = 'haze';

const RETAIL_FAR_M = 2400;
/** The longest step the ease takes in one frame (a stalled tab must not jump the fog). */
const MAX_DT_S = 0.25;
/**
 * After a soft release (effect off, map view) the extension is gone but the fog still shows the last value it returned until
 * SkyboxRenderer's next fog tick (about every 0.8 s) re-applies retail. The far plane is held past that value for this long,
 * then drops to the retail plane (a fixed hold, not a tick signal: with the extension cleared nothing reports the tick).
 */
const RELEASE_HOLD_S = 1.0;

export function createHazeInstaller(now: () => number = () => performance.now() / 1000): GfxFeatureInstaller {
  return (rt) => {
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
     * The world camera record's own far plane, captured the first time haze sees the record (at install when it exists, else on the first
     * plane write), before haze has ever moved it: the retail plane every release returns to, so Classic's never changes.
     */
    let retailPlane: number | null = null;
    const camera = (): CameraRecord | null => {
      const rec = rt.env().cameraRecord?.() ?? null;
      if (rec && retailPlane === null) retailPlane = rec.far;
      return rec;
    };
    camera();
    /** Far plane for a fog end, or the retail plane (null): written to the camera record (lens kept, matrices re-derived). */
    const ringScratch = { reachM: 0, near: BASE_NEAR_M };
    const setPlane = (fogEnd: number | null): void => {
      const rec = camera();
      if (!rec || retailPlane === null) return;
      // The ring's reach (ringReachM) and the base near (the portal-arrival zoom must not swing the plane), written into one scratch record: no allocation per frame.
      let ring: { reachM: number; near: number } | undefined;
      if (farState.ringDrawnM !== null) { ringScratch.reachM = ringReachM(farState.ringDrawnM); ringScratch.near = Math.max(rec.near, BASE_NEAR_M); ring = ringScratch; }
      const far = fogEnd === null ? retailPlane : farPlaneFor(fogEnd, retailPlane, ring);
      if (rec.far === far) return;
      rec.setLens(rec.fovDeg, rec.aspect, rec.near, far);
      rec.update();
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

    const before = (_ctx: GfxFrameContext): void => {
      const env = rt.env();
      const t = now();
      const dt = lastT === null ? 0 : Math.min(MAX_DT_S, Math.max(0, t - lastT));
      lastT = t;
      const host = env.fogHost();
      const guard = !wanted ? 'off' : env.mapView() ? 'mapView' : !env.distanceFogEnabled() ? 'noFog' : env.sealedInterior() ? 'sealed' : null;
      lastReason = guard ?? 'on';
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

    rt.pipeline.addFrameHook({ id: HAZE_HOOK_ID, before });
    rt.onEffects((e: Readonly<GfxEffects>) => {
      wanted = e.haze;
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
        fogEnd: ease.value, fogGoal: farState.fogGoalM, fogGoalRing: farState.fogGoalRingM, far: rt.env().cameraRecord?.()?.far ?? null, retailNear,
      };
    });
  };
}

export const installHaze: GfxFeatureInstaller = createHazeInstaller();
