/**
 * DreamWeave world pins: the pure decisions main.ts makes each frame before drawing beams.
 */
import { radarIsIndoors } from '../../ui/RadarBlips.js';

export interface PinBeamGateInput {
  isDreamWeave: boolean;
  /** The pins store exists (a session is built). */
  hasStore: boolean;
  /** PinStore.enabled: false after the server's Disabled message. */
  storeEnabled: boolean;
  gameStarted: boolean;
  hasObjects: boolean;
  worldHiddenByPortalSpace: boolean;
  teleportBusy: boolean;
}

/** Whether beams may draw this frame: the quest markers' gate plus the store being present and enabled. */
export function pinBeamsActive(g: PinBeamGateInput): boolean {
  return g.isDreamWeave && g.hasStore && g.storeEnabled && g.gameStarted && g.hasObjects
    && !g.worldHiddenByPortalSpace && !g.teleportBusy;
}

/** Whether the viewer is indoors: the radar's own test, so pins and radar agree (FAITHFUL.526). */
export function pinViewerIndoors(playerInDungeon: boolean, surfaceCellId: number): boolean {
  return radarIsIndoors(playerInDungeon, surfaceCellId);
}
