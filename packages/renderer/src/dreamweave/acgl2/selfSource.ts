import { ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import type { LightingLevels } from '../../world/SelectionLighting.js';
import type { FeedFrame, FeedObject, FeedPlayer } from './objectFeed.js';

/**
 * The local player as the acgl2 object feed's `sources.player` (A4.7b).
 *
 * The player has no ServerObject (its own CreateObject never reaches ServerObjectManager), so the host's world walk never meets it. This class turns the host's
 * own player state (whether the model is built, the appearance the model was built from, the animation player's part frames, the env cell the movement code knows, the
 * physics state) into the one `FeedPlayer` the feed reads every frame, and the held items on its model into the `FeedObject` slices the feed's held path
 * reads (a held item is not a ServerObject either: the host keeps its CreateObject desc in its equipment).
 *
 * `read` allocates nothing once warm: the player's FeedObject and the FeedPlayer are two objects rewritten in place (a field is written only when it
 * changed), and a held item's slice is built once per desc. Selection lighting is told in by `setLevels` / `setHeldLevels` (the same `LightingLevels` constants
 * three's lit copies use, compared by reference downstream), so the feed's `setLuminosity` / `setDiffuse` path sees the blink.
 */

/** The ObjDesc slice of an equipped item the host keeps (`InventoryItem.visualDesc`, `ItemVisualDesc`): all the held path needs. */
export interface SelfHeldVisual {
  readonly setupId: number;
  readonly objScale: number;
  readonly basePalette: number;
  readonly subPalettes: ReadonlyArray<{ paletteId: number; offset: number; length: number }>;
  readonly textureChanges: ReadonlyArray<{ partIndex: number; oldTexture: number; newTexture: number }>;
  readonly animPartChanges: ReadonlyArray<{ partIndex: number; partId: number }>;
  readonly physicsState?: number;
  readonly translucency?: number;
  readonly placement?: number;
}

/** What the host knows of the local player; each is read once per frame (`read`), none is kept. */
export interface SelfSourceDeps {
  /** The player's guid, or null before the world entry / after logout. */
  guid(): number | null;
  /** Whether the host has built the player's model (its parts are filed on the self record); false before the build and after logout. */
  built(): boolean;
  /** The player's Setup (the CreateObject's, not the model's). */
  setupId(): number;
  /** The ObjDesc the model was built from: arrays are replaced (not edited) by an appearance change, which is what rebuilds acgl2's copy. */
  appearance(): { basePalette: number; subPalettes: FeedObject['subPalettes']; textureChanges: FeedObject['textureChanges']; animPartChanges: FeedObject['animPartChanges'] } | null;
  /** The placement the model was built at (`serverObjectPlacement`). */
  placement(): number | undefined;
  /** The player's PhysicsState. */
  physicsState(): number;
  /** The animation player's part frames now (the same `getPartTransforms()` that poses three's part nodes). The array is the player's own, rewritten by its next step: read it, never keep it. */
  frames(): ArrayLike<FeedFrame | null | undefined> | null;
  /** The env cell the player stands in (the full id, 0 / a land cell outdoors). */
  cell(): number;
  /** The held item's desc by guid (the host's equipment), or undefined. */
  heldVisual(guid: number): SelfHeldVisual | undefined;
}

/** How many frames a looked-up desc (or a miss) is trusted before the host is asked again: the host's lookup scans its equipment and allocates, so it is not run every frame. Counted in frames on purpose (a clock read boxed 16 B a frame, and this handoff lookup goes away with three). */
export const HELD_REFRESH_FRAMES = 30;

interface HeldEntry { visual: SelfHeldVisual | null; obj: Mutable<FeedObject> | null; at: number }
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export class SelfFeedSource {
  private readonly obj: Mutable<FeedObject>;
  private readonly player: { guid: number; obj: FeedObject; record: ObjectRecord; frames: ArrayLike<FeedFrame | null | undefined> | null; heldItem: (guid: number) => FeedObject | undefined };
  private readonly held = new Map<number, HeldEntry>();
  /** Selection levels told in before the item's entry existed (a selection can come first). */
  private readonly heldLevels = new Map<number, LightingLevels | undefined>();
  private levelsNow: LightingLevels | undefined = undefined;
  /** Frames read so far (`read` is called once per frame; the held refresh counts them). */
  private tick = 0;
  /** Whether `read` last answered a player (a switch to null drops every held slice and level, so a logout needs no call from the host). */
  private live = false;

  /** `record` is the local player's object record: the host writes its pose, scale and viewer fade; `read` writes its cell, drawn and hidden state. */
  constructor(private readonly record: ObjectRecord, private readonly deps: SelfSourceDeps) {
    this.obj = {
      guid: 0, setupId: 0, itemType: 0, objectDescFlags: ObjectDescriptionFlag.Player, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
      wielderId: 0, placement: undefined, translucency: 0, lostCell: false, outOfWorld: false, _culledByCell: false, lightLevels: undefined, physics: undefined, physicsState: 0,
    } as unknown as Mutable<FeedObject>;
    this.player = { guid: 0, obj: this.obj, record, frames: null, heldItem: this.heldItem };
  }

  /** The selection lighting of the player itself (`lightingLevelsForMode`: null = none). */
  setLevels(levels: LightingLevels | null): void { this.levelsNow = levels ?? undefined; this.obj.lightLevels = this.levelsNow; }

  /** The selection lighting of an item in the player's hand. */
  setHeldLevels(guid: number, levels: LightingLevels | null): void {
    const v = levels ?? undefined;
    this.heldLevels.set(guid, v);
    const e = this.held.get(guid);
    if (e && e.obj) e.obj.lightLevels = v;
  }

  /** `ObjectFeedSources.player`. */
  readonly read = (): FeedPlayer | null => {
    const d = this.deps;
    const guid = d.guid(), app = d.appearance();
    if (guid === null || !d.built() || !app) {
      if (this.live) { this.live = false; this.reset(); }
      return null;
    }
    this.live = true;
    this.tick++;
    const o = this.obj;
    if (o.guid !== guid) o.guid = guid;
    const setup = d.setupId();
    if (o.setupId !== setup) o.setupId = setup;
    if (o.basePalette !== app.basePalette) o.basePalette = app.basePalette;
    if (o.subPalettes !== app.subPalettes) o.subPalettes = app.subPalettes;
    if (o.textureChanges !== app.textureChanges) o.textureChanges = app.textureChanges;
    if (o.animPartChanges !== app.animPartChanges) o.animPartChanges = app.animPartChanges;
    const pl = d.placement();
    if (o.placement !== pl) o.placement = pl;
    const ps = d.physicsState();
    if (o.physicsState !== ps) o.physicsState = ps;
    const p = this.player;
    if (p.guid !== guid) p.guid = guid;
    p.frames = d.frames();
    const rec = this.record;
    // The env cell the player stands in as an int32: 0 outdoors, -1 = indoors with no env cell id (the feed then keeps the player out of acgl2).
    const cell = d.cell() | 0;
    if (rec.cellId !== cell) rec.cellId = cell;
    // The player is drawn whenever it has a model; the camera's fade is the record's `viewerFadeQ`, not a reason to unfile it.
    if (!rec.drawn) rec.drawn = true;
    const hidden = (ps & PhysicsState.Hidden) !== 0;
    if (rec.hidden !== hidden) rec.hidden = hidden;
    return p;
  };

  /**
   * A held item's slice. The host's desc is looked up when the item is new and then every HELD_REFRESH_FRAMES frames (a miss is remembered for as long), so an
   * ObjDescEvent on the held item reaches acgl2 within that many frames; the slice is made again when the desc object changed. (Unequip is not delayed: the copy's record leaves the
   * player record's `held` list at once, when the host takes the `wielded_*` node off the model.)
   */
  private readonly heldItem = (guid: number): FeedObject | undefined => {
    let e = this.held.get(guid);
    if (e !== undefined && this.tick - e.at < HELD_REFRESH_FRAMES) return e.obj ?? undefined;
    const visual = this.deps.heldVisual(guid) ?? null;
    if (e === undefined) { e = { visual: null, obj: null, at: this.tick }; this.held.set(guid, e); }
    e.at = this.tick;
    if (visual === null) { e.visual = null; e.obj = null; return undefined; }
    if (e.visual !== visual || e.obj === null) {
      e.visual = visual;
      e.obj = {
        guid, setupId: visual.setupId, itemType: 0, objectDescFlags: 0, basePalette: visual.basePalette, subPalettes: visual.subPalettes,
        textureChanges: visual.textureChanges, animPartChanges: visual.animPartChanges, wielderId: this.player.guid, placement: visual.placement,
        translucency: visual.translucency ?? 0, lostCell: false, outOfWorld: false, _culledByCell: false, lightLevels: this.heldLevels.get(guid), physics: { scale: visual.objScale || 1 },
        physicsState: visual.physicsState ?? 0,
      } as unknown as Mutable<FeedObject>;
    }
    return e.obj;
  };

  /** Logout: every slice goes, and the record forgets the frame it was last posed in (the record outlives the session; the census reads the stamp). */
  reset(): void { this.held.clear(); this.heldLevels.clear(); this.levelsNow = undefined; this.obj.lightLevels = undefined; this.record.drawn = false; this.record.drawnFrame = -1; }
}
