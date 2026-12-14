import type * as THREE from 'three';
import { applyPlayerModelLighting, lightingLevelsForMode, type LightingCopies, type LightingLevels, type LightingMode } from '../../world/SelectionLighting.js';
import { isEnvCell, type FeedFrame } from './objectFeed.js';
import type { SelfFeedSource, SelfHeldVisual, SelfSourceDeps } from './selfSource.js';

/**
 * The host-side glue of the local player's acgl2 feed (A4.7b), lifted out of main.ts so a test can reach it: what the player source reads from the host
 * (`createSelfSourceDeps`: the guid, model, look, frames, cell and held items) and what the selection blink does (`createSelectionApplier`: three's lit copies
 * AND acgl2's levels). main.ts passes getters for its own variables and nothing else; every decision is here.
 */

/**
 * The env cell the player stands in, for the player record's `cellId`: 0 = outdoors, an env cell id as it is, -1 = the host says it is indoors but holds no env cell id
 * (a dungeon whose cell id is 0 or landblock-form, 0xXXYYFFFF): the feed then leaves the player on three instead of filing it outdoors inside a dungeon.
 */
export function selfCell(inDungeon: boolean, dungeonCell: number, surfaceCell: number): number {
  if (inDungeon) { const d = dungeonCell | 0; return isEnvCell(d) ? d : -1; }
  const s = surfaceCell | 0;
  return isEnvCell(s) ? s : 0;
}

/** What the player source reads from the host: getters on main.ts's own variables. */
export interface SelfHost {
  aceCharGuid(): number | null;
  playerModel(): THREE.Group | null;
  playerSetupId(): number;
  /** The look the MODEL shows (not the latest ObjDesc event: three holds a new look back until its files are resident, and acgl2 follows three). */
  playerAppearanceDrawn(): ReturnType<SelfSourceDeps['appearance']>;
  playerPlacement(): number | undefined;
  playerPhysicsState(): number;
  /** The player's animation player (null before it is built). */
  playerAnimated(): { motionManager: { getPartTransforms(): ArrayLike<FeedFrame | null | undefined> } } | null;
  playerInDungeon(): boolean;
  dungeonLandblockId(): number;
  currentSurfaceCellId(): number;
  /** The equipment, as the host keeps it (`playerState.equipment.getAll()`; it allocates, which `SelfFeedSource` rations). */
  equipment(): ReadonlyArray<{ id: number; visualDesc?: SelfHeldVisual }>;
}

export function createSelfSourceDeps(h: SelfHost): SelfSourceDeps {
  return {
    guid: () => h.aceCharGuid(),
    model: () => h.playerModel(),
    setupId: () => h.playerSetupId(),
    appearance: () => h.playerAppearanceDrawn(),
    placement: () => h.playerPlacement(),
    physicsState: () => h.playerPhysicsState(),
    frames: () => { const a = h.playerAnimated(); return a ? a.motionManager.getPartTransforms() : null; },
    cell: () => selfCell(h.playerInDungeon(), h.dungeonLandblockId(), h.currentSurfaceCellId()),
    heldVisual: (guid) => h.equipment().find((e) => e.id === guid)?.visualDesc,
  };
}

/** What the selection blink reads from the host. */
export interface SelectionHost {
  /** The player's guid for selection (`myPlayerGuid`). */
  myPlayerGuid(): number | null;
  playerModel(): THREE.Object3D | null;
  /** The player's lit material copies, and those of each held item by guid. */
  playerCopies: LightingCopies;
  heldCopies: Map<number, LightingCopies>;
  /** The `wielded_*` copy NODE of an item in the player's own hand, when the item is no ServerObject (undefined otherwise). The selection lighting still reads the node; the feed reads the holder record's `held` list instead. */
  ownHeldCopy(guid: number): THREE.Object3D | undefined;
  /** acgl2's feed of the player (null on a page without acgl2). */
  self(): SelfFeedSource | null;
  /** Another object (a ServerObject): its lighting by levels, null restores. Returns false when the host has no object manager. */
  setWorldLighting(guid: number, levels: LightingLevels | null): boolean;
}

/** `SelectionLighting`'s `applyLighting`: the selected object takes the mode's levels on three AND, for the player and what it holds, on acgl2. */
export function createSelectionApplier(h: SelectionHost): (guid: number, mode: LightingMode) => void {
  return (guid, mode) => {
    const levels = lightingLevelsForMode(mode);
    if (guid !== 0 && guid === h.myPlayerGuid()) {
      applyPlayerModelLighting(h.playerModel(), mode, h.playerCopies);
      h.self()?.setLevels(levels);
      return;
    }
    // An item in our own hand is no ServerObject: its copy on our model blinks.
    const ownCopy = guid ? h.ownHeldCopy(guid) : undefined;
    if (ownCopy || h.heldCopies.has(guid)) {
      const copies = h.heldCopies.get(guid) ?? new Map();
      h.heldCopies.set(guid, copies);
      applyPlayerModelLighting(ownCopy, mode, copies);
      h.self()?.setHeldLevels(guid, levels);
      if (!copies.size) h.heldCopies.delete(guid);
      return;
    }
    h.setWorldLighting(guid, levels);
  };
}

