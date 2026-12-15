/**
 * Reads the retail star dome's state from the sky layer record so the Veil can stand in for it with the dome's own opacity and draw order. The dome is the record's static-overlay layer whose GfxObj
 * the Veil replaces (`REPLACED_GFX_IDS`); an absent dome reads as null and the retail dome keeps drawing. Three-free since C4-sk layer 3 (the dome is not a three pivot any more).
 */
import { findSkyDomeLayer, skyLayerPartFogged, type SkyLayersRecord } from '@ac/world-geom/records/skyLayers.js';
import { REPLACED_GFX_IDS } from './constants.js';

export interface DomeState {
  /** The dome is drawn this frame (false while its translucency is 1, outside an arc window, or by any other draw-state rule). */
  visible: boolean;
  /** The dome's driven opacity (1 - translucency). */
  opacity: number;
  /** The dome's draw order in the sky pass (-50 + its sky object index: before-sky objects draw in DAT index order). */
  renderOrder: number;
  /** The server fog override is on for the dome (any of its surfaces is fogged): the Veil stands down. */
  fogged: boolean;
}

const shared: DomeState = { visible: false, opacity: 1, renderOrder: 0, fogged: false };

/** The dome's state in `rec`, or null. The result is `out` (reused, never allocated per frame): read it before the next call. */
export function readDome(rec: SkyLayersRecord, out: DomeState = shared): DomeState | null {
  const l = findSkyDomeLayer(rec, REPLACED_GFX_IDS);
  if (!l) return null;
  let fogged = false;
  for (let i = 0; i < l.parts.length; i++) if (skyLayerPartFogged(rec, l.parts[i])) { fogged = true; break; }
  out.visible = l.shown;
  out.opacity = l.opacity;
  out.renderOrder = -50 + l.index;
  out.fogged = fogged;
  return out;
}
