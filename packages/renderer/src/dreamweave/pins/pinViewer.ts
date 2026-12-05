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

export interface PinWorldGateInput {
  isDreamWeave: boolean;
  /** The player pins' store exists, and is enabled. */
  playerPinsOn: boolean;
  gameStarted: boolean;
  hasObjects: boolean;
  worldHiddenByPortalSpace: boolean;
  teleportBusy: boolean;
}
export interface PinWorldGate { readonly playerPins: boolean; readonly questPin: boolean }
const GATES: readonly PinWorldGate[] = [
  Object.freeze({ playerPins: false, questPin: false }), Object.freeze({ playerPins: true, questPin: false }),
  Object.freeze({ playerPins: false, questPin: true }), Object.freeze({ playerPins: true, questPin: true }),
];

/**
 * What may draw this frame. The quest pin's gate is the world gate alone: it needs no player-pins store, so it draws with the pins
 * feature off. The player pins also need their store enabled. Returns one of four shared objects (no per-frame allocation).
 */
export function pinWorldGate(g: PinWorldGateInput): PinWorldGate {
  const world = g.isDreamWeave && g.gameStarted && g.hasObjects && !g.worldHiddenByPortalSpace && !g.teleportBusy;
  return GATES[(world && g.playerPinsOn ? 1 : 0) | (world ? 2 : 0)]!;
}

/** Whether the viewer is indoors: the radar's own test, so pins and radar agree (FAITHFUL.526). */
export function pinViewerIndoors(playerInDungeon: boolean, surfaceCellId: number): boolean {
  return radarIsIndoors(playerInDungeon, surfaceCellId);
}
