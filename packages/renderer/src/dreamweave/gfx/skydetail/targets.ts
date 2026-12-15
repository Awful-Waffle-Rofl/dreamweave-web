/**
 * The sky objects skydetail acts on that are not discs: the day dome (the base sky box), found in the sky layer record (a structural read: nothing here builds or changes anything).
 * The sun and the moons are not here (C4-sk layer 1): skydetail reads them from the sky disc record (`@ac/world-geom/records/skyDisc`). Three-free since C4-sk layer 3 (the base sky box is
 * not a three pivot any more).
 */
import type { SkyLayersRecord } from '@ac/world-geom/records/skyLayers.js';
import { SKY_SUN_GFX_ID } from '@ac/world-geom/records/skyDisc.js';

/** The sun's GfxObj: rebuilt ("S3 Rebuilt + crisp", sunBake.ts), size unchanged. */
export const SUN_GFX_ID = SKY_SUN_GFX_ID;
/** Apparent size of the moons relative to retail. */
export const MOON_SCALE = 1.5;

export interface SkyTargets {
  /** The base sky box's textured surfaces (retail materials with a map): what the day-dome detail samples. */
  domes: number;
}

const found: SkyTargets = { domes: 0 };

/** The dome surfaces in `rec` (the textured parts of its base layers). The result is reused: read it before the next call. */
export function skyDetailTargets(rec: SkyLayersRecord | null | undefined): SkyTargets {
  let n = 0;
  if (rec) {
    const ls = rec.layers;
    for (let i = 0; i < ls.length; i++) {
      if (!ls[i].base) continue;
      const ps = ls[i].parts;
      for (let k = 0; k < ps.length; k++) if (ps[k].mapped) n++;
    }
  }
  found.domes = n;
  return found;
}
