/**
 * Enhanced Graphics: far haze reach (effect `haze`, on from Low). Pushes the fog end out by tier (fogReach.ts), eased
 * over 1.0 s, and lets the camera far plane follow. Registers through the GfxRuntime only: one frame hook (`haze`) and
 * one debug report (`haze`).
 *
 * The fog is changed through SkyboxRenderer's fog extension, so an environs override still wins (Task 3). Haze is
 * active only while the effect is on, outdoors, with distance fog on and not in map view. When any of those turns
 * false the fog end eases back to the retail value, then the extension is cleared and the far plane is exactly 4000.
 * NO_EFFECTS (Classic or uninstall) restores all of that at once inside the listener: frame hooks only run on
 * Enhanced frames, so Classic never waits for one.
 */
import { NO_EFFECTS, type GfxEffects } from '../contract.js';
import { sameEffects, type GfxFeatureInstaller } from '../runtime.js';
import { FogEase, HAZE_FOG_TARGET_M, effectiveFogEnd, farPlaneFor, farState, scaledFogNear } from './fogReach.js';

export const HAZE_HOOK_ID = 'haze';
export const HAZE_DEBUG_INFO = 'haze';

const RETAIL_FAR_M = 2400;
const RETAIL_PLANE = 4000;
/** The longest step the ease takes in one frame (a stalled tab must not jump the fog). */
const MAX_DT_S = 0.25;

export function createHazeInstaller(now: () => number = () => performance.now() / 1000): GfxFeatureInstaller {
  return (rt) => {
    const ease = new FogEase(1.0);
    let wanted = false;
    let retailFar = RETAIL_FAR_M;
    let retailNear = 150;
    let target = RETAIL_FAR_M;
    let engaged = false; // extension installed
    let fresh = false; // engaged, retail values not yet seen
    let lastT: number | null = null;
    let lastReason = 'off';

    const extension = (r: { near: number; far: number }): { near: number; far: number } => {
      if (fresh) {
        // The ease starts at the Sunny 2400; the first extension call learns the true retail far (night is 400), so start there.
        fresh = false;
        ease.snap(r.far);
        target = r.far;
        farState.fogEndM = r.far;
      }
      retailFar = r.far;
      retailNear = r.near;
      const far = Math.max(0, Number.isFinite(ease.value) ? ease.value : r.far);
      const near = Math.min(far, Math.max(0, scaledFogNear(r.near, r.far, far)));
      return Number.isFinite(near) ? { near, far } : { near: r.near, far: r.far };
    };

    const setPlane = (far: number): void => {
      const cam = rt.env().camera();
      if (!cam || cam.far === far) return;
      cam.far = far;
      cam.updateProjectionMatrix();
    };

    const release = (): void => {
      rt.env().fogHost()?.setFogExtension(null);
      engaged = false;
      fresh = false;
      ease.snap(retailFar);
      target = retailFar;
      farState.fogEndM = retailFar;
      setPlane(RETAIL_PLANE);
    };

    const before = (): void => {
      const env = rt.env();
      const t = now();
      const dt = lastT === null ? 0 : Math.min(MAX_DT_S, Math.max(0, t - lastT));
      lastT = t;
      const host = env.fogHost();
      const guard = !wanted ? 'off' : env.mapView() ? 'mapView' : !env.distanceFogEnabled() ? 'noFog' : env.sealedInterior() ? 'sealed' : null;
      lastReason = guard ?? 'on';
      if (!host) return;
      if (guard === null) {
        const tier = rt.state().active;
        const goal = tier === 'low' || tier === 'medium' || tier === 'high'
          ? effectiveFogEnd({ retailFar, target: HAZE_FOG_TARGET_M[tier], drawDistanceBlocks: env.effectiveDrawDistance(), ringOuterM: farState.ringOuterM })
          : retailFar;
        if (Math.abs(goal - target) >= 1) { target = goal; ease.set(goal); }
        if (!engaged) { host.setFogExtension(extension); engaged = true; fresh = true; }
      } else {
        if (!engaged) { lastReason = guard; return; }
        if (Math.abs(retailFar - target) >= 1) { target = retailFar; ease.set(retailFar); }
      }
      ease.step(dt);
      if (Math.abs(ease.value - target) < 1) ease.snap(target);
      farState.fogEndM = ease.value;
      if (guard !== null && Math.abs(ease.value - retailFar) < 1) { release(); return; }
      setPlane(farPlaneFor(ease.value));
    };

    rt.pipeline.addFrameHook({ id: HAZE_HOOK_ID, before });
    rt.onEffects((e: Readonly<GfxEffects>) => {
      wanted = e.haze;
      if (sameEffects(e, NO_EFFECTS)) {
        if (engaged || farState.fogEndM !== retailFar) release();
        else setPlane(RETAIL_PLANE);
        lastT = null;
      }
    });
    rt.debugInfo(HAZE_DEBUG_INFO, () => {
      const tier = rt.state().active;
      return {
        on: engaged, wanted, reason: lastReason, target: tier === 'low' || tier === 'medium' || tier === 'high' ? HAZE_FOG_TARGET_M[tier] : null,
        fogEnd: ease.value, far: rt.env().camera()?.far ?? null, retailNear,
      };
    });
  };
}

export const installHaze: GfxFeatureInstaller = createHazeInstaller();
