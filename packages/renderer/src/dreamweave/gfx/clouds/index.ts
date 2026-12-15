/**
 * Enhanced Graphics: cloud detail (effect `clouds`, on from Low). Registers through the GfxRuntime only: one frame hook and one debug report (`clouds`).
 *
 * The retail cloud layers (sky objects that scroll their texture and are not weather; SkyboxRenderer writes them into the three-free sky layer record `@ac/world-geom/records/skyLayers.js`,
 * flagged `cloud`, no three mesh) keep their retail material, colour, coverage and lighting: nothing here patches a material any more. acgl2 draws the sky, and draws the detail (smooth B-spline sampling, noise-eroded edges, a faint forward scatter toward the sun)
 * itself; this feature only decides, per frame, WHETHER and with what, and writes that into the three-free record `@ac/world-geom/records/skyClouds.js` for the acgl2 host adapter
 * (dreamweave/acgl2/skyCloudAdopter.ts) to read.
 *
 * - before (the frame hook's before phase): reads the cloud layers' materials from the sky layer record. The detail is ON (`record.on`) while the effect is wanted, at least
 *   one cloud material exists whose layer is not fogged (the server fog override fogs the material: retail hides those layers under the override, the Veil stands down the same way),
 *   and the viewer is not in a sealed interior. Then it writes the noise drift (by the sky's own cloud clock, so freezeTimeOfDay pins it), the sun as a WORLD direction and its strength
 *   (the sun's height times 5, clamped to 0..1), and, once, the noise bytes. Otherwise it clears the record (the layers draw plain).
 * - Effects without `clouds` (NO_EFFECTS on the way back to Classic, and an override turning it off): the record is cleared.
 * Classic never attaches the pipeline, so none of this runs there (install.ts).
 */
import { skyLayerPartFogged, type SkyLayersRecord } from '@ac/world-geom/records/skyLayers.js';
import { clearSkyCloudsRecord, setSkyCloudsNoise, skyClouds, type SkyCloudsRecord } from '@ac/world-geom/records/skyClouds.js';
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { buildCloudNoise, CLOUD_NOISE_SIZE } from './noise.js';

export const CLOUDS_HOOK_ID = 'clouds';
export const CLOUDS_DEBUG_INFO = 'clouds';
/** Noise drift, noise-texture units per second of the sky's cloud clock (the noise is sampled at 8x the cloud uv). */
export const CLOUD_NOISE_DRIFT: readonly [number, number] = [0.011, 0.007];

export interface CloudsFeature {
  /** Whether the effect is wanted (the last effects heard). */
  readonly wanted: boolean;
}

/** What the sky layer record says about the cloud layers of the sky in force (a pure read of `records/skyLayers`). */
export interface CloudLayerRead {
  /** The textured materials of the cloud layers (one per surface that asks for a map): retail's `mats.length`. */
  materials: number;
  /** Whether any of them draws unfogged: the detail is on while ANY cloud material is not fogged. */
  unfogged: boolean;
}

const sharedRead: CloudLayerRead = { materials: 0, unfogged: false };

/**
 * The cloud layers' materials as the record has them: the layers tagged `cloud`, their surfaces that ask for a texture, and whether any is not fogged (the server fog override fogs a non-additive
 * surface; a layer the override fogs is hidden by retail and the Veil stands down the same way). Writes into `out` (the shared scratch by default): a frame allocates nothing.
 */
export function readCloudLayers(rec: SkyLayersRecord, out: CloudLayerRead = sharedRead): CloudLayerRead {
  let materials = 0;
  let unfogged = false;
  const layers = rec.layers;
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i];
    if (!l.cloud) continue;
    for (let k = 0; k < l.parts.length; k++) {
      const part = l.parts[k];
      if (!part.mapped) continue;
      materials++;
      if (!skyLayerPartFogged(rec, part)) unfogged = true;
    }
  }
  out.materials = materials;
  out.unfogged = unfogged;
  return out;
}

export function createCloudsInstaller(onCreated?: (f: CloudsFeature) => void, record: SkyCloudsRecord = skyClouds): GfxFeatureInstaller {
  return (rt) => {
    let wanted = false;
    let lastReason = 'off';

    const before = (ctx: GfxFrameContext): void => {
      if (!wanted || !ctx.effects.clouds) { lastReason = 'off'; clearSkyCloudsRecord(record); return; }
      const layers = ctx.env.skyLayers();
      const read = readCloudLayers(layers);
      const sealed = ctx.env.sealedInterior();
      // One state for every layer, as the retail sampling flag is per material but the rest is shared: the detail is on while ANY cloud material is not fogged.
      const on = !sealed && read.unfogged;
      lastReason = read.materials === 0 ? (layers.present ? 'no-clouds' : 'no-sky') : sealed ? 'sealed' : on ? 'drawn' : 'fogged';
      if (!on) { clearSkyCloudsRecord(record); return; }
      if (record.noise === null) setSkyCloudsNoise(record, CLOUD_NOISE_SIZE, buildCloudNoise());
      // The noise drift by the sky's own cloud clock, and the sun as a WORLD direction: the sky pass turns it into the camera's view space itself.
      const t = ctx.env.cloudTime();
      record.drift[0] = (t * CLOUD_NOISE_DRIFT[0]) % 1;
      record.drift[1] = (t * CLOUD_NOISE_DRIFT[1]) % 1;
      const sun = ctx.env.sun();
      let sx = 0, sy = 1, sz = 0, strength = 0;
      if (sun) {
        sx = sun.sunDir[0]; sy = sun.sunDir[1]; sz = sun.sunDir[2];
        strength = Math.min(1, Math.max(0, sy * 5));
      }
      record.sunDir[0] = sx; record.sunDir[1] = sy; record.sunDir[2] = sz;
      record.strength = strength;
      record.on = true;
    };

    rt.pipeline.addFrameHook({ id: CLOUDS_HOOK_ID, before });
    rt.onEffects((e: Readonly<GfxEffects>) => {
      wanted = e.clouds;
      if (!e.clouds) clearSkyCloudsRecord(record);
    });
    rt.debugInfo(CLOUDS_DEBUG_INFO, () => ({ wanted, lastReason, on: record.on, noiseVersion: record.noiseVersion }));

    onCreated?.({
      get wanted() { return wanted; },
    });
  };
}

export const installClouds: GfxFeatureInstaller = createCloudsInstaller();
