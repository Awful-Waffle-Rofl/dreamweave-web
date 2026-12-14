/**
 * DreamWeave perf (perf/cull-unreached-emitters, `?unreachedemitters=`, default on in DreamWeave): a particle emitter whose parent object stands in an env
 * cell the frame does not draw is not drawn either.
 *
 * Retail has no separate pass for particles. The emitter is a physics object in its parent's cell (CPhysicsObj::set_parent @ 00515b50 calls
 * change_cell(this, parent->cell)), so PView::DrawCells @ 005a4840 draws its parts with that cell's other objects (DrawObjCell @ 005a1a40), and only when
 * the portal walk reached the cell (PView::ConstructView (CEnvCell) @ 005a57b0). A swirling portal in a room behind a wall is therefore not drawn from
 * this side of the wall. (ShouldDrawParticles @ 0050fe60 does not stop an env-cell emitter: its cell's in-view answer is a stub returning 1, see
 * particleCull.ts. That decides whether the emitter UPDATES, not whether its cell is drawn.)
 *
 * Here the emitter's draw node is a scene-level child (SpellEffects: world-space emitters), outside its object's root, so the two rules that already
 * hide the object itself never reached it: the PVS rule (ServerObjectManager.updateInteriorVisibility -> `_culledByCell`, which hides the root) and the
 * camera flood rule (ServerObjectManager.applyFloodCull with unreachedCells.ts, which culls the object's record). An object behind a wall disappeared while its
 * swirl, its flames or its sparkles went on being submitted and blended over the void (owner report 2026-12-10, Facility Hub, a camera in a wall gap
 * with two portal swirls drawn beyond the wall).
 *
 * This module applies the SAME two answers to the emitter's draw node, for the world draw only:
 *   - the owner's cell is one the page's cell renderers say is not drawn (`cellDrawn(cell) === false`: the PVS rule, with last frame's flood showing a
 *     neighbour the PVS hid, the same predicate the objects use); or
 *   - the cells the camera's portal flood draws (`floodCells`: DungeonCellFlood.consumerCells, the one answer per frame the objects and the cell groups share, with the cells whose
 *     statics spill into a reached cell or the player's) do not include the owner's cell, and the
 *     owner's cell is not the player's own (the objects' exemption: the boom behind a wall still draws the player's room).
 * Draw only: the emitter keeps updating (spawning, ageing, following its parent, its sounds and lights are not its draw node), so it is in step the frame its
 * cell is reached again. Nothing is hidden while the surface indoor view is up (it draws the scene several times with top-level children toggled), for an
 * emitter whose owner cell is unknown or outdoors (a land cell is never judged here), or when the draw node was already hidden by someone else.
 *
 * Evaluated at draw time, not with the objects. The object rule reads its cell answer in `updateInteriorVisibility`, before `dungeonCellFlood.apply` and before the
 * surface indoor view shows its PVS cells; this gate reads the same predicate right before the world draw, after both. So the two can differ for a frame, and only ever
 * toward drawing MORE: a cell this frame's cell-group flood shows is drawn by the emitter a frame before its object (the object follows last frame's flood); a surface cell the
 * indoor view shows after the object pass draws its emitters while the object stays culled that frame; a lit group the flood hides keeps `visible` true, so its emitters are judged
 * by the flood alone. Never assume the emitter and its object got frame-identical answers.
 *
 * A projectile's emitters are never judged: `ServerObjectManager.updateInteriorVisibility` stamps `emitterCellId` (what `ownerCell` reads) as 0 for a missile, because a missile's
 * cell stays its launch cell for the whole flight (syncMissileMesh moves the mesh and never re-finds the cell), so a bolt would vanish in a drawn room, or never show.
 *
 * Safe by construction: every missing input answers "draw", exactly as before: the switch off, a flood that answered null (the camera in no cell for longer than
 * its hold, a cell's data not loaded, outdoors), an owner with no cell. The hide is a quiet visibility write around the draw (scene/HiddenSubtreeMatrixSkip.ts
 * setVisibleQuiet) restored in a finally, so no code outside the draw ever reads `visible === false` for it.
 */
import type * as THREE from 'three';
import { pagePerfSwitch } from './perfSwitch.js';
import { isInteriorCellIndex } from '@ac/shared';
import { objectFloodCell } from './dungeonCellFlood.js';

/** DreamWeave default: on. `?unreachedemitters=0` turns it off on every build. */
export const UNREACHED_EMITTERS_DREAMWEAVE_DEFAULT = true;
const unreachedEmittersPage: () => boolean = pagePerfSwitch('unreachedemitters', UNREACHED_EMITTERS_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

/** acDebug live toggle: true / false force the switch, null hands it back to the page switch. */
export function setUnreachedEmittersOverride(on: boolean | null): void { override = on; }
export function unreachedEmittersOverride(): boolean | null { return override; }
export function unreachedEmittersOn(): boolean { return override ?? unreachedEmittersPage(); }

/**
 * Whether an emitter whose parent stands in `ownerCell` (full cell id, 0 unknown) is left out of this frame's draw.
 * `flood`: the cells (low 16 bits) the camera's flood reaches, or null for "no answer". `cellDrawn`: the page's per-cell answer for objects (true / false, or
 * undefined when no renderer holds the cell). `playerCell`: the player's own cell (full id or low 16 bits, 0 when not in a dungeon).
 */
export function emitterCellHidden(
  ownerCell: number,
  flood: ReadonlySet<number> | null,
  cellDrawn: ((cellId: number) => boolean | undefined) | null,
  playerCell: number,
): boolean {
  if (ownerCell === 0 || !isInteriorCellIndex(ownerCell & 0xffff)) return false;
  if (cellDrawn !== null && cellDrawn(ownerCell) === false) return true;
  if (flood === null) return false;
  const judged = objectFloodCell(ownerCell & 0xffff, playerCell);
  return isInteriorCellIndex(judged) && !flood.has(judged);
}

/** What the gate reads of a live emitter (SpellEffects.forEachSystem hands the system and its scene node). */
export interface EmitterSource {
  forEachSystem(visit: (system: { readonly ownerCellId: number }, node: THREE.Object3D) => void): void;
}

export interface UnreachedEmittersDeps {
  /** The live emitters; null/undefined before the effects exist. */
  emitters: () => EmitterSource | null | undefined;
  /** The cells the camera's portal flood reaches (unreachedCells.ts through the page's once-per-frame wrapper), or null. */
  floodCells: (camera: THREE.Camera) => ReadonlySet<number> | null;
  /** The page's cell-drawn answer for objects (cellDrawnWithFlood over the dungeon PVS and the surface cell registry), or undefined when no renderer holds the cell. */
  cellDrawn: (cellId: number) => boolean | undefined;
  /** The player's own cell for the flood's exemption (playerCellForFlood), 0 when not in a dungeon. */
  playerCell: () => number;
  /** scene/HiddenSubtreeMatrixSkip.ts setVisibleQuiet; plain writes when absent. */
  setVisibleQuiet?: (o: THREE.Object3D, v: boolean) => void;
}

/** Counters since construction (acDebug.setUnreachedEmitters reads them). */
export interface UnreachedEmitterStats {
  /** Draws gated (calls of `draw` that ran the rule). */
  frames: number;
  /** Emitter nodes hidden for a draw, summed over frames. */
  hidden: number;
  /** The last gated frame's hidden count. */
  hiddenLast: number;
  /** Emitters examined by the last gated frame. */
  examinedLast: number;
}

export class UnreachedEmitters {
  readonly stats: UnreachedEmitterStats = { frames: 0, hidden: 0, hiddenLast: 0, examinedLast: 0 };
  /** The nodes hidden for the draw in progress. */
  private readonly hiddenNodes: THREE.Object3D[] = [];
  private flood: ReadonlySet<number> | null = null;
  private playerCell = 0;
  private examined = 0;

  constructor(private readonly deps: UnreachedEmittersDeps) {}

  private readonly visit = (system: { readonly ownerCellId: number }, node: THREE.Object3D): void => {
    this.examined++;
    if (!node.visible) return; // hidden by its owner already: not ours to restore
    if (!emitterCellHidden(system.ownerCellId, this.flood, this.deps.cellDrawn, this.playerCell)) return;
    this.write(node, false);
    this.hiddenNodes.push(node);
  };

  private write(node: THREE.Object3D, v: boolean): void {
    if (this.deps.setVisibleQuiet) this.deps.setVisibleQuiet(node, v); else node.visible = v;
  }

  /** Hide the emitters of cells this frame does not draw; call just before the world draw (after the frame's flood answer is taken). `indoorView`: the surface indoor view is up. */
  beforeDraw(camera: THREE.Camera, indoorView: boolean): void {
    if (this.hiddenNodes.length > 0) this.afterDraw(); // a draw that never reached afterDraw
    if (indoorView || !unreachedEmittersOn()) return;
    const source = this.deps.emitters();
    if (!source) return;
    this.flood = this.deps.floodCells(camera);
    this.playerCell = this.deps.playerCell();
    this.examined = 0;
    source.forEachSystem(this.visit);
    this.stats.frames++;
    this.stats.hidden += this.hiddenNodes.length;
    this.stats.hiddenLast = this.hiddenNodes.length;
    this.stats.examinedLast = this.examined;
    this.flood = null;
  }

  /** Right after the world draw (also when it threw): show what beforeDraw hid. */
  afterDraw(): void {
    for (let i = 0; i < this.hiddenNodes.length; i++) this.write(this.hiddenNodes[i], true);
    this.hiddenNodes.length = 0;
  }

  /** The world draw with the emitters of undrawn cells hidden for it only; `afterDraw` runs whatever `render` throws. */
  draw(camera: THREE.Camera, indoorView: boolean, render: () => void): void {
    try {
      this.beforeDraw(camera, indoorView);
    } catch (err) {
      this.afterDraw(); // a throw part-way must not leave a node hidden
      throw err;
    }
    try { render(); } finally { this.afterDraw(); }
  }
}
