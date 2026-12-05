/**
 * Enhanced Graphics: sunset (effect `sunset`, on from Low). Registers through the GfxRuntime only: one frame hook, one debug
 * switch (`sunsetProbe`, for gfx-ab), three debug values (the owner look pass) and one debug report (`sunset`).
 *
 * A glow painted over the retail day dome toward the sun at dusk and dawn (shader.ts), coloured every frame from the live
 * retail sun, fog and ambient (model.ts) and weighted by the strength S of the sun's elevation (sunState.ts reads the
 * disc's own arc, including the stretch after retail has hidden the disc). Nothing is stored per day group.
 * The sun disc itself is tinted toward the same sun colour (kind 'disc', same S, same layer stack) so the setting sun reddens
 * as the sky does; the tint only darkens.
 *
 * - before: S is `S(e) * W(day group) * override factor`, and exactly 0 when the viewer is sealed in, there is no sun arc
 *   (an environs override, Always Daylight, a day group without a sun, the middle of the night), or the sun, ambient or fog
 *   is missing. The dome materials are patched through the sky patch stack (skydetail/patchStack.ts, which owns their
 *   compile hooks next to skydetail's own layer) the first frame they are seen and stay patched, with `dwSunsetS` 0 when the
 *   effect has nothing to draw: the patched shader takes no branch then, so noon and midnight are the retail pixels.
 *   A material that left the group (a day-group rebuild) loses its layer and is forgotten.
 * - Effects without `sunset` (NO_EFFECTS on the way back to Classic, an override turning it off): every layer is cleared
 *   (the stack restores the material's own hooks exactly once the last layer is gone) and the uniforms zeroed.
 * Classic never attaches the pipeline, so none of this runs there (install.ts).
 */
import * as THREE from 'three';
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { skyDetailTargets } from '../skydetail/index.js';
import { clearSkyLayer, setSkyLayer } from '../skydetail/patchStack.js';
import { clearCloudGlow, writeCloudGlow } from './clouds.js';
import { createSunsetColours, deriveSunsetColours, overrideFactor, sunsetStrength, weatherFactor } from './model.js';
import { patchSunsetFragment, type SunsetPatchKind } from './shader.js';
import { createSunsetSun, sunsetSun } from './sunState.js';
import { SUNSET_BELT_MIX, SUNSET_FOG_PULL, SUNSET_SUN_MIX } from './tuning.js';

export const SUNSET_HOOK_ID = 'sunset';
/** gfx-ab `fx:sunset-probe`: every fragment of a patched dome the glow branch shades draws flat magenta. */
export const SUNSET_DEBUG_PROBE = 'sunsetProbe';
export const SUNSET_DEBUG_INFO = 'sunset';
/** Program cache key suffix of a patched dome (after skydetail's, when both layers are on). */
export const SUNSET_DOME_KEY = '|dwSunsetDome';
/** Program cache key suffix of a patched sun disc (after skydetail's disc layer, when both are on). */
export const SUNSET_DISC_KEY = '|dwSunsetDisc';
/** Numeric debug values (GfxRuntime.debugValue) for the owner look pass; their defaults are the tuning.ts constants. */
export const SUNSET_DEBUG_VALUES = { sunMix: 'sunsetSunMix', fogPull: 'sunsetFogPull', beltMix: 'sunsetBeltMix' } as const;

/**
 * The uniforms one material's patched program reads. three.js runs onBeforeCompile only on a program-cache MISS, so a
 * material patched, restored and patched again keeps the uniform objects of its FIRST compile: these are made once per
 * material (a WeakMap, never per patch) and the installer writes every value into them each frame. A type alias, not an
 * interface, so it is assignable to a SkyLayer's `Record<string, IUniform>`.
 */
export type SunsetUniforms = {
  dwSunsetS: { value: number };
  dwSunsetProbe: { value: number };
  dwSunsetSunMix: { value: number };
  dwSunsetBeltMix: { value: number };
  dwSunsetAz: { value: THREE.Vector3 };
  dwSunsetGlow: { value: THREE.Color };
  dwSunsetUpper: { value: THREE.Color };
  dwSunsetBelt: { value: THREE.Color };
  dwSunsetTint: { value: THREE.Color };
};

const materialUniforms = new WeakMap<THREE.Material, SunsetUniforms>();

/** The material's uniform objects, made on first use and the same objects ever after. */
export function sunsetUniformsOf(m: THREE.Material): SunsetUniforms {
  let u = materialUniforms.get(m);
  if (!u) {
    u = {
      dwSunsetS: { value: 0 }, dwSunsetProbe: { value: 0 },
      dwSunsetSunMix: { value: SUNSET_SUN_MIX }, dwSunsetBeltMix: { value: SUNSET_BELT_MIX },
      dwSunsetAz: { value: new THREE.Vector3(0, 0, 1) },
      dwSunsetGlow: { value: new THREE.Color(0, 0, 0) }, dwSunsetUpper: { value: new THREE.Color(0, 0, 0) },
      dwSunsetBelt: { value: new THREE.Color(0, 0, 0) }, dwSunsetTint: { value: new THREE.Color(1, 1, 1) },
    };
    materialUniforms.set(m, u);
  }
  return u;
}

/** The sun disc mesh's (first) material, or null. */
function sunMaterial(mesh: THREE.Mesh): THREE.Material | null {
  const m = mesh.material as THREE.Material | THREE.Material[] | undefined;
  return (Array.isArray(m) ? m[0] : m) ?? null;
}

export interface SunsetFeature {
  /** Patched sky materials now (the dome materials, then the sun disc material). */
  readonly patched: ReadonlyArray<THREE.Material>;
  /** Whether the effect is wanted (the last effects heard). */
  readonly wanted: boolean;
  /** Last frame's strength S(e), the weather-and-override factor W, and the sun elevation in degrees (effective S = s * w). */
  readonly last: Readonly<{ s: number; w: number; elevationDeg: number }>;
}

interface Patched { material: THREE.Material; uniforms: SunsetUniforms; seen: number; kind: SunsetPatchKind }

const R2D = 180 / Math.PI;
const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

export function createSunsetInstaller(onCreated?: (f: SunsetFeature) => void): GfxFeatureInstaller {
  return (rt) => {
    let wanted = false;
    let frame = 0;
    // Per material: the dome and the disc patch separately, and one's success must not erase the other's failure.
    const errors = new Map<THREE.Material, string | null>();
    const firstError = (): string | null => { for (const e of errors.values()) if (e !== null) return e; return null; };
    const cloudTouched = new Set<THREE.Material>();
    let cloudS = 0;
    let cloudCount = 0;
    let lastReason = 'off';
    let probe = 0;
    let sunMix = SUNSET_SUN_MIX;
    let fogPull = SUNSET_FOG_PULL;
    let beltMix = SUNSET_BELT_MIX;
    let effective = 0;
    let groupName = '';
    const last = { s: 0, w: 1, elevationDeg: -90 };
    const patched = new Map<THREE.Material, Patched>();
    const sun = createSunsetSun();
    const cols = createSunsetColours();
    const viewer = new THREE.Vector3();
    const inp = { sun: new THREE.Color(), fog: new THREE.Color(), ambient: new THREE.Color() };

    const restoreMaterial = (p: Patched): void => {
      // The stack restores the material's own hooks once the last layer is gone and drops the programs on every change.
      clearSkyLayer(p.material, 'sunset');
      errors.delete(p.material);
      p.uniforms.dwSunsetS.value = 0;
      p.uniforms.dwSunsetProbe.value = 0;
    };

    const restoreAll = (): void => {
      for (const p of patched.values()) restoreMaterial(p);
      patched.clear();
      errors.clear();
      effective = 0;
      cloudS = 0;
      cloudCount = 0;
      clearCloudGlow(cloudTouched);
    };

    const patch = (m: THREE.Material, kind: SunsetPatchKind): Patched => {
      const uniforms = sunsetUniformsOf(m);
      const p: Patched = { material: m, uniforms, seen: frame, kind };
      setSkyLayer(m, {
        id: 'sunset',
        suffix: kind === 'dome' ? SUNSET_DOME_KEY : SUNSET_DISC_KEY,
        patch: (fs) => {
          const out = patchSunsetFragment(fs, kind);
          errors.set(m, null);   // a patch that applies clears the error an earlier failed patch of THIS material left
          return out;
        },
        uniforms,
        // Unpatched means retail: record why and draw the retail program.
        onError: (err) => { errors.set(m, err instanceof Error ? err.message : String(err)); },
      });
      patched.set(m, p);
      return p;
    };

    // Hoisted so the per-frame sweeps allocate nothing (no iterator, no entry arrays).
    const zeroDrawn = (p: Patched): void => { p.uniforms.dwSunsetS.value = 0; };
    let sweepFrame = 0;
    const sweepStale = (p: Patched, m: THREE.Material): void => {
      if (p.seen !== sweepFrame) { restoreMaterial(p); patched.delete(m); }
    };

    // Writes this frame's values into one patched material's uniforms (closure state, so nothing is allocated per frame).
    const drive = (p: Patched): void => {
      p.seen = frame;
      const u = p.uniforms;
      u.dwSunsetS.value = effective;
      u.dwSunsetProbe.value = probe;
      u.dwSunsetSunMix.value = sunMix;
      u.dwSunsetBeltMix.value = beltMix;
      if (effective > 0) {
        u.dwSunsetAz.value.copy(sun.azimuth);
        u.dwSunsetGlow.value.copy(cols.glow);
        u.dwSunsetUpper.value.copy(cols.upper);
        u.dwSunsetBelt.value.copy(cols.belt);
        u.dwSunsetTint.value.copy(cols.tint);
      }
    };

    const before = (ctx: GfxFrameContext): void => {
      frame++;
      if (!wanted || !ctx.effects.sunset) {
        // Wanted but the frame's effects say off: draw retail, never leave the last values live.
        lastReason = 'off'; effective = 0; cloudS = 0; cloudCount = 0;
        patched.forEach(zeroDrawn);
        clearCloudGlow(cloudTouched);
        return;
      }
      const env = ctx.env;
      const group = env.skyObjects();
      const targets = skyDetailTargets(group);
      const domes = targets.domes;
      const suns = targets.suns;
      groupName = env.dayGroupName();

      let s = 0;
      let w = 1;
      let ov = 1;
      let reason = 'day';
      // Always asked (it answers sealed / no group itself), so the report's elevation never goes stale.
      viewer.setFromMatrixPosition(ctx.camera.matrixWorld);
      sunsetSun(env, viewer, sun);
      last.elevationDeg = sun.elevationDeg;
      if (!group) reason = 'no-sky';
      else if (env.sealedInterior()) reason = 'sealed';
      else if (!sun.arc) reason = 'no-arc';
      else {
        s = sunsetStrength(sun.elevationDeg);
        ov = overrideFactor(env.fogOverrideActive(), env.fogOverrideTransition());
        w = weatherFactor(groupName) * ov;
        if (s > 0 && ov === 0) reason = 'override';
        else if (s * w > 0) {
          const sunLight = env.sun();
          const ambient = env.ambient();
          const sky = env.skyColors();
          if (!sunLight || !ambient || !sky) { reason = 'no-sky'; s = 0; }
          else {
            inp.sun.copy(sunLight.color); inp.fog.copy(sky.horizon); inp.ambient.copy(ambient.color);
            if (deriveSunsetColours(inp, s, cols, clamp01(fogPull))) reason = 'drawn';
            else { reason = 'no-sky'; s = 0; }
          }
        }
      }
      last.s = s;
      last.w = w;
      effective = reason === 'drawn' ? s * w : 0;
      // Clouds keep their colour on an overcast day: S x override factor, no weather factor (sunset/clouds.ts).
      cloudS = reason === 'drawn' ? s * ov : 0;

      for (let i = 0; i < domes.length; i++) drive(patched.get(domes[i]) ?? patch(domes[i], 'dome'));
      for (let i = 0; i < suns.length; i++) {
        const m = sunMaterial(suns[i].mesh);
        if (m) drive(patched.get(m) ?? patch(m, 'disc'));
      }
      // A material that left the group (a day-group rebuild) is restored and forgotten.
      sweepFrame = frame;
      patched.forEach(sweepStale);
      lastReason = reason;
      if (ctx.effects.clouds) cloudCount = writeCloudGlow(group, cloudS, sun.azimuth, cols, cloudTouched);
      else { cloudCount = 0; clearCloudGlow(cloudTouched); }
    };

    rt.pipeline.addFrameHook({ id: SUNSET_HOOK_ID, before });
    rt.onEffects((e: Readonly<GfxEffects>) => {
      wanted = e.sunset;
      if (!e.sunset) restoreAll();
    });
    rt.debugSwitch(SUNSET_DEBUG_PROBE, (v) => {
      probe = v ? 1 : 0;
      for (const p of patched.values()) p.uniforms.dwSunsetProbe.value = probe;
    });
    rt.debugValue?.(SUNSET_DEBUG_VALUES.sunMix, (v) => { sunMix = clamp01(v); });
    rt.debugValue?.(SUNSET_DEBUG_VALUES.fogPull, (v) => { fogPull = clamp01(v); });
    rt.debugValue?.(SUNSET_DEBUG_VALUES.beltMix, (v) => { beltMix = clamp01(v); });
    const countKind = (kind: SunsetPatchKind): number => { let n = 0; patched.forEach((p) => { if (p.kind === kind) n++; }); return n; };
    rt.debugInfo(SUNSET_DEBUG_INFO, () => ({
      wanted, lastReason, error: firstError(), probe: probe === 1,
      s: last.s, w: last.w, effective, elevationDeg: last.elevationDeg,
      azimuthDeg: (Math.atan2(sun.azimuth.x, sun.azimuth.z) * R2D + 360) % 360,
      group: groupName,
      cloudGlowS: cloudS, cloudMaterials: cloudCount,
      domes: countKind('dome'),
      suns: countKind('disc'),
      sunMix, fogPull, beltMix,
    }));

    onCreated?.({
      get patched() { return [...patched.keys()]; },
      get wanted() { return wanted; },
      get last() { return last; },
    });
  };
}

export const installSunset: GfxFeatureInstaller = createSunsetInstaller();
