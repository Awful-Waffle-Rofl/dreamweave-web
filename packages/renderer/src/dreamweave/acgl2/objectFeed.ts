import { ItemType, ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import type { ServerObject } from '../../world/ServerObjectManager.js';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import type { LightingLevels } from '../../world/SelectionLighting.js';
import type { Acgl2ObjectKnobs } from './switch.js';
import { bodyOffCamera, offCameraPoseStats, type OffCameraView } from '../perf/offCameraPose.js';
import type { PoseEnds } from '@ac/world-geom';
import { datMissEpoch, noDatMissSince, onDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';

/**
 * The host's server-object feed for acgl2 (M3, A3.3): creatures, NPCs, players, items on the ground and the items they hold are POSED into acgl2's
 * dynamic band every frame from the three.js objects the host already runs, and three stops drawing exactly the ones acgl2 took.
 *
 * Nothing here moves or animates anything: the object's place is its record's (`ObjectRecord`: pos, quat, objScale; the host's server-object manager writes them),
 * the part frames are the animation player's own (`frames(guid)`: the same `getPartTransforms()` that poses three's part nodes), the env cell is the record's
 * `cellId`, and whether the object is drawn at all is the record's `drawn` as the host's cell, dungeon-flood (ServerObjectManager.applyFloodCull) and hide rules left it (C1a-1: the feed reads no three
 * transform, `visible` or `userData.objCellId` any more). A held item is a copy the host files on the holder record's `held` list (C1b-1; the feed reads no `wielded_*` node): acgl2 attaches
 * its own copy to the holder's holding location (the layer follows the holder from then on).
 *
 * TIME BUDGET (`sources.workBudgetMs`, `?buildbudget=`, `setFrameBudgetMs`): builds and dresses of a crowd are spread over frames by time. The walk poses what is built and queues
 * what is not; `runWork` then does the local player whole, builds the queued bodies (undressed) and dresses them, in the order: selected / attacker,
 * work that waited long (oldest first), objects that are not characters within FEED_WORK_NEAR_M, the rest nearest first. A body has waited long at FEED_WORK_STARVE_MS; a dress at
 * FEED_WORK_DRESS_STARVE_MS, so a crowd that arrives over several frames is still dressed nearest first. A character that appears alone is never split. Missiles are never queued.
 * 0 / absent: DRESSES_PER_FRAME alone, builds unlimited.
 *
 * WHAT STAYS ON THREE (never hidden, so never lost):
 *   - an object acgl2 refused (`create` returned -1 or threw: unknown Setup, no drawable part, band full), retried on a backoff (a character's wait is capped at
 *     CHARACTER_REFUSED_RETRY_MAX until RETRY_STORM_AFTER refusals of the same Setup in a row, then it is OBJECT_REFUSED_RETRY_MAX: a Setup that is not in the dats
 *     is not asked every two seconds for the rest of the session). A refused create is the one capability gap a character has: acgl2 cannot draw what it cannot build;
 *   - an object whose pose acgl2 could not file (its sphere touches no loaded block, or the env cell it stands in is not one acgl2 holds);
 *   - an ITEM that holds a copy acgl2 did not take (the copy is drawn by hanging under the item's part: hiding the part hides the copy). A creature or player
 *     is never kept on three for that: it is drawn and the copy it holds is left out (retried on the held backoff), except under `?acgl2skip=held` /
 *     `?acgl2recolour=0`, the owner's switches, which keep the holder on three;
 *   - an object whose look acgl2 cannot reproduce: one whose dress the appearance layer refused (a recoloured / retextured one; `?acgl2recolour=0` keeps all
 *     of them on three), and an ITEM it only partly dressed. A creature or player (and what it holds) dressed in part is DRAWN, the refused surfaces in the
 *     model's own colours, and dressed again on a doubling wait until the layer reports it complete (zero missing characters, in every frame).
 *   PER-PART STATE (the record's part slots, written by the part writers: an object's, the player's and each held copy's own) is NOT one of them (M6 creatures): a part with no draw, script-set luminosity / diffusion, parts at different translucencies, and a root
 *   with no `part_N` child that carries its own translucency are all drawn by acgl2, written through its per-part `setTranslucency` / `setLuminosity` /
 *   `setDiffuse` (`syncPartsOf`, retail `CPhysicsPart::SetTranslucency @ 0050e670`, `SetLuminosity @ 0050e5f0`, `SetLighting @ 0050e400`), so a creature mid
 *   fade, mid script or cloaked never goes missing under a frame that has no three fallback. A held copy that carries a light, a translucent item or per-part
 *   state is attached the same way (its Setup lights are acgl2's and stay while the part is hidden).
 *   - every kind the knobs turned off.
 *
 * WHAT ACGL2 DRAWS WITH ITS OWN MATERIAL STATE (A4.7, retail-matched; the rules and addresses are in tests/verify-acgl2-object-state.ts):
 *   - the selection highlight: the host's `lightLevels` (SelectionLighting's LIGHT_HIGH / LIGHT_LOW while the blink is on) become the object's part luminosity
 *     and diffuse (`setLuminosity` / `setDiffuse`, every part of that object, a held item is its own object), written only when the levels change;
 *   - a whole-object fade: when every part of the object is at one translucency (what `CPhysicsObj::SetTranslucencyInternal @ 0050f960` leaves, the server's
 *     Translucency, a fade script, a cloak) that value is written with `setTranslucency`, combined with the camera's viewer fade on the root
 *     (`CameraSet::UpdateCamera @ 00458ae0`, the player only: the LOCAL player, which the host feeds through `sources.player`, A4.7b);
 *   - hidden state, as retail has it (`CPhysicsObj::set_state @ 00514dd0`): a NoDraw root draws nothing (`set_nodraw @ 0050fca0` sets the object's own parts'
 *     no-draw bit), the root is unfiled. A Hidden-only root (0x4000) is still DRAWN (`set_hidden @ 00514c60` gives only its CHILDREN, the held items, NoDraw), so
 *     its held copies are taken out of acgl2 and the holder stays; three's `mesh.visible` is ignored for it (since #495 three draws a Hidden-only object too, frozen, via PHYSICS_NODRAW_MASK).
 *
 * THE LOCAL PLAYER (A4.7b): it has no ServerObject, so `sources.player` hands the feed its model root, its own part-frame array, its env cell and a held-item lookup
 * (its held copies hang under the model like any holder's, but the items are not ServerObjects). It is ONE record, created once, posed every frame from the
 * frames the source gives that frame (never kept), rebuilt when its appearance changes and removed when the source answers null (logout). Every rule above applies
 * to it, with these differences: the player kind knob (`skipPlayer`, other players) is not consulted, `skipSelf` is; the record's `viewerFadeQ` is 1000000 at a full viewer
 * fade, which acgl2 reads as the fade (translucency 1: parts not drawn, not picked), not as a reason to unfile; and the held copies take the PLAYER's viewer fade
 * (`SetTranslucencyHierarchical` fades the children with it). A held torch, a translucent held item or a part state is drawn by acgl2 (the player stays on three only for the
 * reasons in the list above), three still posing its meshes (picking reads them) and still running its own viewer fade.
 *
 * Allocation: measured in isolation by tests/verify-acgl2-object-feed-alloc.ts (80 objects, outdoor, indoor, animated, held copies: 0.04 to 0.09 B per
 * object per frame, pinned under 8 B), not proven zero. The maps are walked with member callbacks, the pose matrix and cell id are scratch buffers, the cell
 * lookup is cached per object (`cellVersion`), and the drawn list is written by index.
 */

/** Part rows to reserve in acgl2's dynamic band when the host feeds objects: `RECOMMENDED_DYNAMIC_PARTS` of @ac/acgl2 (a test pins them equal; this package cannot import it at runtime). */
export const ACGL2_DYNAMIC_PARTS = 4096;

/** Frames before an object acgl2 refused is asked again; the wait doubles after each refusal up to OBJECT_REFUSED_RETRY_MAX. */
export const OBJECT_REFUSED_RETRY_FRAMES = 30;
export const OBJECT_REFUSED_RETRY_MAX = 960;
/** The longest wait for a creature, a player (and what they hold): a character acgl2 refused (a full band, a texture room that frees) is asked again within this many frames, not up to OBJECT_REFUSED_RETRY_MAX. */
export const CHARACTER_REFUSED_RETRY_MAX = 120;
/** A character refused this many times in a row (a Setup that is not in the dats, a part the layer will not draw) is a permanent refusal, not a full band: it falls back to OBJECT_REFUSED_RETRY_MAX. */
export const RETRY_STORM_AFTER = 8;
/** A refusal counts toward RETRY_STORM_AFTER only when some create succeeded within this many frames: a full band refuses everything alike, and says nothing about one Setup. */
export const STORM_EVIDENCE_FRAMES = 120;
/**
 * A create (or a held copy's attach) refused because a streamed file it read is not resident YET (the dat's miss epoch moved during the call) is asked again on the first frame after
 * the next arrival signal (`sources.onFilesArrived`), whatever its backoff says, for this many FEED FRAMES after its first such refusal. Frames, not time: 120 s at 60 fps, 240 s at
 * 30 fps, far longer in a background tab whose frames are throttled (MISS_GIVE_UP_MS of acgl2's loaders is wall time). The window only bounds extra work: past it the backoff alone
 * asks again, so a file that never arrives cannot cost a create per arrival for the rest of the session.
 */
export const MISS_ARRIVAL_WINDOW_FRAMES = 7200;
/** At most this many arrival-driven retries per frame (a cold crowd after one arrival signal); the rest are asked on the following frames. */
export const ARRIVAL_RETRIES_PER_FRAME = 16;
/** A record's fault counter starts again after this many frames without a fault. */
export const FAULT_QUIET_FRAMES = 600;
/** At most this many recoloured objects are dressed per frame (each decodes its palette-indexed textures on first sight); the rest stay on three until a later frame. */
export const DRESSES_PER_FRAME = 3;
/**
 * The DreamWeave time budget (ms) for builds and dresses in one frame: queued work is started only while the frame's work is under it, except that a frame always starts one
 * queued body and, when a dress has waited FEED_WORK_STARVE_MS, one such dress: queued work costs at most this plus one body plus one dress. Outside the budget (charged to it,
 * never refused): the local player and a character that appears alone, done whole, and what the walk does at once (missiles, lit hidden objects, and swapped items and new looks of
 * drawn objects, whose dresses are at once for DRESSES_PER_FRAME a frame and wait for a later frame past that; the local player's own are never held back).
 * Measured on an RX 570 PC with 30 characters: a first-time build is 2.0 ms (median, 6.0 worst), a dress 6.8 ms (median, 19.8 worst), a repeat build under 0.2 ms.
 */
export const FEED_WORK_BUDGET_MS = 6;
/** Work waiting this long (ms) goes before nearer work, and one such dress a frame runs even when the builds used the budget up. */
export const FEED_WORK_STARVE_MS = 400;
/** A queued dress this old (ms) goes before nearer ones. Bodies arrive over several frames, so at FEED_WORK_STARVE_MS the oldest first would be the order they came in. */
export const FEED_WORK_DRESS_STARVE_MS = 2000;
/** An object that is not a character (door, portal, chest, item on the ground) within this many metres of the local player is built before strangers. */
export const FEED_WORK_NEAR_M = 20;
/** A host budget of 0: the budget is on (not 0, which is off) and nothing fits in it, however coarse the clock. */
const NO_BUDGET_LEFT = Number.MIN_VALUE;
/** What a held copy has queued for `runWork`. */
const COPY_ATTACH = 1, COPY_REDRESS = 2;

export type ObjectKind = 'player' | 'creature' | 'item' | 'held';
export const OBJECT_KINDS: readonly ObjectKind[] = ['player', 'creature', 'item', 'held'];

/** A part frame as the animation player gives it (AC axes). Structural: `@ac/dat-parser` `Frame` and acgl2's `PoseFrame` both satisfy it. */
export interface FeedFrame {
  readonly origin: { readonly x: number; readonly y: number; readonly z: number };
  readonly orientation: { readonly x: number; readonly y: number; readonly z: number; readonly w: number };
}

/** The ObjDesc slice the feed hands acgl2's `create` (the host's `ServerObject` is assignable). */
export interface FeedDesc {
  readonly animPartChanges?: ReadonlyArray<{ readonly partIndex: number; readonly partId: number }>;
  readonly textureChanges?: ReadonlyArray<{ readonly partIndex: number; readonly oldTexture: number; readonly newTexture: number }>;
  readonly basePalette?: number;
  readonly subPalettes?: ReadonlyArray<{ readonly paletteId: number; readonly offset: number; readonly length: number }>;
}

/** What the feed calls on acgl2 (`Acgl2.serverObjects` satisfies it; tests give a recording fake). */
export interface Acgl2ObjectTarget {
  /** `physicsState`: the host's PhysicsState (LightingOn / Static decide the Setup lights acgl2 builds, #482; a layer without it ignores the field). */
  /** `noDegrade` (A5.4): the object's parts never degrade (the local player's own model: CPhysicsPart::UpdateViewerDistance @ 0050e030). */
  create(init: { setupId: number; objScale?: number; placement?: number; desc?: FeedDesc | null; physicsState: number; noDegrade?: boolean; lightTint?: readonly [number, number, number] | null }): number;
  setPose(h: number, entry: ArrayLike<number>, frames?: ArrayLike<FeedFrame | null | undefined> | null, cells?: ArrayLike<number> | null, nCells?: number): boolean;
  attach(holder: number, item: number, location: number, placement?: number): boolean;
  detach(item: number): boolean;
  /**
   * Unfile the object. Its Setup lights STAY (retail `set_hidden @ 00514c60` / `set_nodraw @ 0050fca0` leave the LIGHTLIST in its cell) unless `leaveWorld` is true: the
   * object is in no cell (`leave_cell @ 00510f50` -> `RemoveLightsFromCell @ 00517ef0`), or acgl2 does not hold it. A target without the argument leaves the lights as it always did.
   */
  hide(h: number, leaveWorld?: boolean): boolean;
  /**
   * Draw the object's parts when it is posed (true, the default) or leave them undrawn (false): an undrawn object is still posed into its cells, so its Setup lights follow it
   * (retail NoDraw and the children of a Hidden parent: no-draw bits, the object stays in its cell). An attached item has its own flag.
   */
  setDrawn?(h: number, drawn: boolean): boolean;
  remove(h: number): boolean;
  /** The bounds the off-camera cull reads (`ServerObjects.offCameraBounds`), false = pose it wherever it is. Absent: nothing is skipped. */
  offCameraBounds?(h: number, from: ArrayLike<FeedFrame | null | undefined> | null, to: ArrayLike<FeedFrame | null | undefined> | null, out: Float64Array): boolean;
  /** Whether the object is filed in any cell list now (see `DynamicParts.isFiled`). */
  isFiled(h: number): boolean;
  /** The object's ObjScale changed after create (a holder rescaled live, a script's scale ramp): the layer multiplies it into the pose and into its held items' chain. */
  setScale(h: number, objScale: number): boolean;
  /** The host's PhysicsState changed after create (`CPhysicsObj::set_state`, #482): only a LightingOn edge changes the object's lights. */
  setPhysicsState(h: number, state: number): boolean;
  /** Mark the object a character (creature, player, what they hold) for the shadow-caster rule (M6 S1): the layer's `create` leaves every object unmarked. Absent: nothing is marked. */
  setObjectCharacter?(h: number, on: boolean): boolean;
  /** Part translucency (A4.0; `part` -1 = every part of the object): 1 = not drawn, above 0 = drawn faded. */
  setTranslucency(h: number, part: number, t: number): boolean;
  /** Part luminosity (A4.0; a negative value clears it). */
  setLuminosity(h: number, part: number, v: number): boolean;
  /** Part diffuse (A4.7; 1 = the material's own): multiplies the part's vertex light. */
  setDiffuse(h: number, part: number, d: number): boolean;
  /** Part texture-scroll velocity in uv units per second (A4.8; `part` -1 = every part; 0, 0 = none): a TextureVelocity hook's velocity, which the layer's shaders integrate against the frame clock. Absent: nothing scrolls. */
  setUvVelocity?(h: number, part: number, u: number, v: number): boolean;
  /** The nearest part the last frame drew under a world-space ray (A5.3: `ServerObjects.pick`), or null. The answer is the layer's reused record: read it at once. Absent: nothing is found. */
  pick?(ray: Acgl2PickRay): { readonly handle: number; readonly distance: number } | null;
}

/** A world-space ray as the layer takes it (the three.js `Ray` shape plus the range). */
export interface Acgl2PickRay {
  origin: { x: number; y: number; z: number };
  direction: { x: number; y: number; z: number };
  near: number;
  far: number;
}

/** The slice of the host's `ServerObject` the feed reads. */
export type FeedObject = Pick<ServerObject,
  'guid' | 'setupId' | 'itemType' | 'objectDescFlags' | 'basePalette' | 'subPalettes' | 'textureChanges' | 'animPartChanges' |
  'wielderId' | 'placement' | 'translucency' | 'lostCell' | 'outOfWorld' | '_culledByCell' | 'lightLevels' | 'physics' | 'physicsState' | 'record'> & { readonly setupHasLights?: boolean };

/** What the feed gives `appearance.set`: the converted ObjDesc (renderer `buildAppearanceOverrides`, minus the part changes, which `create` takes). */
export interface FeedAppearance { perPartTextureOverrides?: Map<number, Map<number, number>>; paletteColors?: number[] }

/** acgl2's appearance layer (`Acgl2.appearance`): false = the handle is dead. */
export interface Acgl2ObjectDresser {
  set(h: number, input: FeedAppearance | null): boolean;
  /** Whether every (part, surface) change of `h` was bound: `set` returns true for a partly dressed object (the refused parts show the model's own surfaces). Absent = complete. */
  complete?(h: number): boolean;
}

export interface ObjectFeedSources {
  /** The host's live server objects by guid (`ServerObjectManager.getAllObjects()`, the map itself: it is walked every frame). */
  objects(): ReadonlyMap<number, FeedObject>;
  /** The animation player's part frames for the object now (indexed by Setup part index, AC axes), null = rest pose. Valid until the next step: read, never kept. */
  frames(guid: number): ArrayLike<FeedFrame | null | undefined> | null;
  /** Whether acgl2 holds this env cell (the cell feed took its `loadCell`); a cell it refused draws nothing, so an object in it stays on three. Absent: every cell counts. */
  cellHeld?(cellId: number): boolean;
  /** A counter that changes whenever `cellHeld` answers could change (the cell hub's load / unload). With it the feed asks `cellHeld` once per object per change, not every frame (the full cell id is above 2^31 and boxes when passed). Absent: asked every frame. */
  cellVersion?(): number;
  /** The object's palette and texture changes in the shape `appearance.set` takes (null: none). Called once per create, never per frame. Absent: recoloured objects stay on three. */
  appearanceOf?(obj: FeedObject): FeedAppearance | null;
  /** The local player (A4.7b), or null (no character, logged out). Called once per frame; the answer is ONE object the host rewrites in place (nothing is allocated per call). Absent: three draws the player. */
  player?(): FeedPlayer | null;
  /** DreamWeave perf (dreamweave/perf/offCameraPose.ts): the frame's camera and shadow, read once per `update`; null or absent = every drawn body is posed. */
  offCamera?(): OffCameraView | null;
  /** The frame arrays `frames(guid)` lies between, without building the pose; false = not known (the body is posed). Absent: nothing is skipped. */
  frameEnds?(guid: number, out: PoseEnds): boolean;
  /** The colour a white Setup light of this object takes (DreamWeave's spell projectile glow), or null for the dat's. Called once per create. Absent: the dat colours. */
  lightTintOf?(obj: FeedObject): readonly [number, number, number] | null;
  /**
   * The streamed dat's arrival signal (`onDatMissResolved`: files some read missed are resident now, batched), subscribed once by the constructor. A create refused for a file
   * that was not resident yet is asked again on the next frame after it (see MISS_ARRIVAL_WINDOW_FRAMES), not at the end of its backoff. Returns the unsubscribe, which `dispose`
   * calls. Absent: the streamed dat's own `onDatMissResolved` (so every feed is wired; a whole-file dat never fires it).
   */
  onFilesArrived?(listener: () => void): (() => void) | void;
  /**
   * DreamWeave perf (`?buildbudget=`, dreamweave/acgl2/gameObjectFeed.ts): the frame's time budget for builds and dresses (ms), read once per `update`. With it, a partly dressed
   * object whose dress read a file that was not resident is also dressed again when files arrive, not only on its backoff. 0 or absent: no budget, `DRESSES_PER_FRAME` alone.
   */
  workBudgetMs?(): number;
  /** The clock the budget is measured with. Absent: `performance.now`. */
  now?(): number;
  /** The selected object's and the last attacker's guids (0 = none): their work goes right after the local player's. */
  selectedGuid?(): number;
  attackerGuid?(): number;
}

/** The local player as the host gives it to the feed (see ObjectFeedSources.player). */
export interface FeedPlayer {
  /** The player's guid. It is never a key of `objects()`. */
  readonly guid: number;
  /** The player as a world object (a model the host has not built is no player: `player()` answers null): `subPalettes` / `textureChanges` / `animPartChanges` / `placement` its look (a new array rebuilds it), `physicsState` its own. */
  readonly obj: FeedObject;
  /** The player's own animation part frames now (indexed by Setup part index), null = rest pose. Read when posing, never kept. */
  readonly frames: ArrayLike<FeedFrame | null | undefined> | null;
  /** The player's object record (SelfFeedSource's `record`): its pose, scale, cell (an int32: 0 outdoors, -1 indoors with no env cell id, where the player stays out of acgl2), drawn state and viewer fade. */
  readonly record: ObjectRecord;
  /** The item held in the player's hand by guid (a held copy record's `heldGuid`), or undefined: it is not a ServerObject, the host builds the slice from its equipment. */
  heldItem(guid: number): FeedObject | undefined;
}

/**
 * Why the feed did not draw an object this frame (the first check that declined it, in the order `visitOne` runs them). `Drawn` is not a decline. Kept as plain
 * integers so the per-frame tally is an array increment; `FEED_WHY_NAMES` names them for a probe.
 */
export const FeedWhy = {
  Drawn: 0, KnobKind: 1, Recolour: 2, PartState: 3, BareTranslucent: 4, NotLive: 5, Backoff: 6, DressCap: 7, CreateRefused: 8,
  CopiesIncomplete: 9, CellUnknown: 10, CellNotHeld: 11, NotFiled: 12, Faulted: 13, Waiting: 14,
} as const;
export const FEED_WHY_NAMES: readonly string[] = ['drawn', 'knob-kind', 'recolour', 'part-state', 'bare-translucent', 'not-live', 'backoff', 'dress-cap', 'create-refused', 'copies-incomplete', 'cell-unknown', 'cell-not-held', 'not-filed', 'faulted', 'waiting'];

export interface ObjectFeedCounts {
  /** The objects each decline reason kept on three in the last `update`, indexed by `FeedWhy` (a probe read; `FEED_WHY_NAMES` names the slots). */
  declined: number[];
  /** Objects tracked, and how many of them acgl2 holds / drew last frame / refused. */
  tracked: number; held: number; drawn: number; refused: number;
  /** Bodies held but not posed last frame because nothing of theirs is on screen (dreamweave/perf/offCameraPose.ts); they are not in `drawn` and are not missing. */
  offCamera: number;
  /** Held copies attached, and held copies acgl2 did not take (their holders stay on three). */
  copies: number; copiesRefused: number;
  /** Cumulative calls and faults. */
  creates: number; removes: number; faults: number;
}

/** What the layer holds for one object's material state (A4.7): the selection levels (by reference) and the whole-object translucency. */
class MatState {
  /** The `lightLevels` object last applied (null = none; the layer's defaults). */
  lit: LightingLevels | null = null;
  /** The translucency last written (initialised with a number, so the store never boxes a double). */
  t = 0;
  /** The integer inputs (parts' and viewer's translucency in millionths) `t` was computed from; -1 = not computed yet. While both are unchanged the frame does no double arithmetic at all. */
  qp = -1;
  qv = -1;
  /** What the layer holds per part while the object has mixed per-part state (null: one whole-object value, the fields above). */
  pm: PartMix | null = null;
}

/** The per-part values last written to the layer for an object whose parts differ (indexed by Setup part index; NaN = not written, so the next frame writes it). */
class PartMix {
  t = new Float64Array(32).fill(NaN);
  l = new Float64Array(32).fill(NaN);
  d = new Float64Array(32).fill(NaN);
  /** The texture-scroll velocity last written per part (0 = none, the layer's default; NaN never: a part starts unscrolled). */
  u = new Float64Array(32);
  v = new Float64Array(32);
  fit(i: number): void {
    if (i < this.t.length) return;
    const n = Math.max(i + 1, this.t.length * 2);
    const grow = (a: Float64Array<ArrayBuffer>, fill = NaN): Float64Array<ArrayBuffer> => { const b = new Float64Array(n).fill(fill); b.set(a); return b; };
    this.t = grow(this.t); this.l = grow(this.l); this.d = grow(this.d); this.u = grow(this.u, 0); this.v = grow(this.v, 0);
  }
  forget(): void { this.t.fill(NaN); this.l.fill(NaN); this.d.fill(NaN); this.u.fill(0); this.v.fill(0); }
  /** Whether any part holds a scroll the layer was told about. */
  scrolled(): boolean { for (let i = 0; i < this.u.length; i++) if (this.u[i] !== 0 || this.v[i] !== 0) return true; return false; }
}

/**
 * What `partOf` caches for one record (an object's, the player's, a held copy's): the part record and its `version` the answer was computed for, the answer (mixed or not) and
 * what a uniform one left in `partOut`.
 */
class PartCache {
  partRc: ObjectRecord | null = null;
  partVer = -1;
  partMixed = false;
  readonly partOut = new Float64Array(3);
}

class HeldRec extends PartCache {
  h = -1;
  /** The copy is attached but not drawn (`setDrawn(h, false)`): its holder is Hidden or not drawn and the copy carries Setup lights, which stay (set_hidden gives a child NoDraw only). */
  undrawn = false;
  readonly mat = new MatState();
  seen = true;
  ok = false;
  /** The copy was eligible for acgl2 on the last frame (an attach is tried again when it turns eligible, not every frame). */
  wasEligible = false;
  /** The item's sub-palette and texture-change arrays the copy was dressed from: a new array (an ObjDescEvent on a held item) redoes the copy. */
  dressedSub: unknown = null;
  dressedTex: unknown = null;
  dressedRecoloured = false;
  /** The last attach failed (the dress was refused or incomplete, `create` or `attach` refused or threw): it is asked again at `retryAt`, on the object backoff. */
  failed = false;
  retryAt = 0;
  retryDelay = OBJECT_REFUSED_RETRY_FRAMES;
  /** Consecutive refusals of this copy's attach (a permanently refused one stops being asked quickly after RETRY_STORM_AFTER). A "not yet" refusal does not count. */
  refusals = 0;
  /** As ObjRec's: the arrival count at the last "not yet" refusal of the attach (-1: none), and the frame of the first of the consecutive ones. */
  missAt = -1;
  missSince = -1;
  /** The copy is attached PARTLY dressed (the appearance layer refused some surfaces for want of texture room); it is dressed again at `redressAt`, on a doubling wait, until complete. */
  partial = false;
  redressAt = 0;
  redressDelay = OBJECT_REFUSED_RETRY_FRAMES;
  redressFails = 0;
  /** As ObjRec's. */
  dressMissAt = -1;
  dressMissSince = -1;
  /** COPY_ATTACH / COPY_REDRESS when this frame's walk left that to `runWork`, else 0. */
  work = 0;
  /** The PhysicsState the copy's object got. */
  physicsState = 0;
  /** The item's guid, kept as a tagged (boxed) number: a guid above 2^31 is a heap number, and handing an unboxed double to `Map.get` every frame allocates one (measured 16 B per copy per frame). */
  guid: unknown = null;
  /** The copy's record and the epoch it had when this copy was first seen: a record handed back and reused for another copy (or a replaced copy) is a new copy. */
  constructor(readonly rc: ObjectRecord, readonly epoch: number, guid: number) { super(); this.guid = guid; this.recScale = rc.objScale; }
  /** The copy record's `objScale` as last seen (C1b-3d-3): a PhysicsScript ScaleHook ramp on the held item rewrites it (`setHeldCopyScale`), and the layer's copy is rescaled when it moves. */
  recScale = 1;
}

class ObjRec extends PartCache {
  h = -1;
  /** The local player's record (A4.7b): kept outside `recs`, never swept by the guid walk. */
  self = false;
  /** The player's guid, set once when the record is made (a test and debug read). */
  selfGuid = 0;
  readonly mat = new MatState();
  gen = 0;
  kind: ObjectKind = 'item';
  /** Whether the layer object (and its held copies) was last marked a character. */
  character = false;
  /** The object record the acgl2 object was created from, and the epoch the record had then; a record handed back (and maybe reused for another object) is a new object and rebuilds it. */
  record: ObjectRecord | null = null;
  epoch = -1;
  /** The ObjScale the layer holds for the object (`create`, then `setScale` when the mesh's scale changes). */
  scale = 1;
  placement: number | undefined = undefined;
  setupId = 0;
  basePalette = 0;
  subPalettes: unknown = null;
  textureChanges: unknown = null;
  animPartChanges: unknown = null;
  /** Posed and filed on the last update: three's part nodes are hidden this frame. */
  posed = false;
  /** The env cell of the last pose that reached the layer (0 outdoors), -1 = none since it was built or unfiled: only a body last posed outdoors is skipped off camera. */
  poseCell = -1;
  /** Hidden in the layer because it is off camera (dreamweave/perf/offCameraPose.ts); its next pose re-files it. */
  culled = false;
  /** The layer's object is undrawn (`setDrawn(h, false)`) and posed into its cell for its Setup lights only: NoDraw / Hidden / cell-culled and lit (retail keeps its lights in the cell). */
  undrawn = false;
  /** The layer still holds this object's Setup lights in a cell while it is not drawn (it was unfiled with its lights kept, or kept undrawn): a `leaveWorld` unfile takes them out even when `posed` is already false. */
  lightsKept = false;
  /** The env cell id last asked about, the hub version it was asked at and the answer. */
  cellId = 0;
  cellVer = -1;
  cellOk = true;
  /** The PhysicsState the layer last got (create, then `setPhysicsState` on a change). */
  physicsState = 0;
  retryAt = 0;
  retryDelay = OBJECT_REFUSED_RETRY_FRAMES;
  /** The Setup the last refused create asked for (-1: none yet): what the quiet-stretch reset looks at. */
  wantSetup = -1;
  /** The feed's arrival count when the last create was refused for a file not resident yet (-1: the last refusal was not such a miss): a later arrival asks again at once. */
  missAt = -1;
  /** The frame of the first of the consecutive "not yet" refusals (-1: none): the arrival retry stops MISS_ARRIVAL_WINDOW_FRAMES after it. */
  missSince = -1;
  readonly held: HeldRec[] = [];
  /** Faults of this record (the layer threw on a later call): a record that keeps faulting escalates to the long wait, and the count starts again after FAULT_QUIET_FRAMES quiet frames. */
  faultN = 0;
  lastFaultFrame = -1;
  /** Consecutive redresses that left the character partly dressed: after RETRY_STORM_AFTER the wait is the long one (the texture arrays are full for good, not for a moment). */
  redressFails = 0;
  /** A character drawn PARTLY dressed (some surfaces in the model's own colours): dressed again at `redressAt`, on a doubling wait, until the layer says complete. */
  partial = false;
  redressAt = 0;
  redressDelay = OBJECT_REFUSED_RETRY_FRAMES;
  /** The arrival count at the last dress that read a file not resident yet (-1: none), and the frame of the first of the consecutive ones: a later arrival dresses again at once. */
  dressMissAt = -1;
  dressMissSince = -1;
  /** Time budget: what the walk queued this record with for `runWork`, its rank, the frame it was last queued and since when (ms) it has had work waiting. */
  qObj: FeedObject | null = null;
  qRc: ObjectRecord | null = null;
  qGuid = 0;
  qKind: ObjectKind = 'item';
  qClass = 0;
  qDist = 0.5;
  qFrame = -2;
  waitSince = 0.5;
  /** Nothing of it waited the frame before it was last queued. */
  qFresh = false;
  /** A held copy that was shown has been taken away (a swap, an unwield, Hidden): what comes after it is attached at once, so a hand is not left empty. */
  lost = false;
  /** A dress has been applied to the layer's object, whole or in part: its next look is dressed at once, so it does not lose its colours. */
  worn = false;
}

/** What `dress` found: the layer refused / threw, dressed some surfaces only, or dressed everything. */
const DRESS_FAILED = 0, DRESS_PARTIAL = 1, DRESS_FULL = 2;

/** The wait after a refusal that waited `delay`: it doubles, up to the cap for the kind (a character's is the shorter one). */
function nextRetryDelay(delay: number, character: boolean, refusals = 0): number { return Math.min(character && refusals < RETRY_STORM_AFTER ? CHARACTER_REFUSED_RETRY_MAX : OBJECT_REFUSED_RETRY_MAX, delay * 2); }

/** A `lit` no real `lightLevels` object can be: leaving per-part state makes the next `syncMaterial` rewrite every part's luminosity and diffuse. */
const STALE_LIT: LightingLevels = { luminosity: NaN, diffuse: NaN } as LightingLevels;

/** The host's PhysicsState as an int32 (0 when the object has none). */
function stateOf(o: Pick<FeedObject, 'physicsState'>): number { const p = o.physicsState; return typeof p === 'number' ? p | 0 : 0; }

/** The object has Setup lights that burn: its Setup has LightInfos (the host noted it) and PhysicsState has LightingOn (`CPartArray::InitLights @ 00518c00`, `set_state @ 00514dd0`). */
export function carriesLights(o: Pick<FeedObject, 'setupHasLights'>, ps: number): boolean { return o.setupHasLights === true && (ps & PhysicsState.LightingOn) !== 0; }

/** The scale the layer would use for an ObjScale (it takes a non-finite or non-positive one as 1). */
function scaleOf(s: number): number { return s > 0 && s < Infinity ? s : 1; }

/**
 * The PhysicsState bit that stops a root being drawn: NoDraw (0x20) only. `CPhysicsObj::set_state @ 00514dd0` sends the 0x20 edge to `set_nodraw @ 0050fca0`,
 * which sets the no-draw bit of the object's OWN parts (`CPartArray::SetNoDrawInternal @ 00518300`); the 0x4000 edge goes to `set_hidden @ 00514c60`, whose
 * hide branch calls SetNoDrawInternal only inside its loop over the object's children (disassembly: 00514ccf), freezes the object and plays script 0x76.
 * The host's `PHYSICS_NODRAW_MASK` is NoDraw alone too (since #495 three draws a Hidden-only object, frozen); both renderers agree.
 */
export const HIDE_MASK = PhysicsState.NoDraw;

/**
 * `partStateOf` over a record's live part slots (an object's, the player's, a held copy's): true when the parts differ in a way one whole-object write cannot express (a script's luminosity / diffusion on a
 * part, a part not at the others' translucency, a mesh with no draw on a part that is not itself hidden), else the one translucency they share is left in `out` ([value, parts
 * seen, millionths]). A hidden part counts as translucency 1. Slots that are not live (no part node) are not parts. Reads, allocates nothing.
 */
function partStateOfRecord(rc: ObjectRecord, out: Float64Array): boolean {
  let n = 0, t0 = 0;
  const count = rc.partCount;
  for (let i = 0; i < count; i++) {
    if (rc.partLive[i] === 0) continue;
    if (rc.luminous[i] === rc.luminous[i] || rc.diffuse[i] === rc.diffuse[i]) return true; // a script wrote a value (NaN = none)
    if (i < rc.uvVelU.length ? (rc.uvVelU[i] !== 0 || rc.uvVelV[i] !== 0) : (rc.uvAllU !== 0 || rc.uvAllV !== 0)) return true; // a TextureVelocity hook scrolls this part: a per-part write
    const hidden = rc.partHidden[i] !== 0;
    const pt = hidden ? 1000000 : rc.translucencyQ[i];
    if (n === 0) t0 = pt; else if (pt !== t0) return true;
    n++;
  }
  out[0] = t0 / 1e6; out[1] = n; out[2] = t0;
  return false;
}

/** A cell id names an env cell (a building interior or a dungeon room) when its low 16 bits are 0x0100..0xFFFE. */
export function isEnvCell(id: number): boolean {
  const c = id & 0xffff;
  return c >= 0x0100 && c < 0xffff;
}

export class Acgl2ObjectFeed {
  private target: Acgl2ObjectTarget | null = null;
  private readonly recs = new Map<number, ObjRec>();
  /** The local player's record (A4.7b) and this frame's answer of `sources.player` (null when absent or opted out). */
  private selfRec: ObjRec | null = null;
  private player: FeedPlayer | null = null;
  private frame = 0;
  private gen = 0;
  /** Arrival signals seen (`filesArrived`): a record refused for a missing file at an older count is asked again. */
  private arrivals = 0;
  private unsubArrivals: (() => void) | null = null;
  /** Arrival-driven retries this frame (capped at ARRIVAL_RETRIES_PER_FRAME). */
  private arrivalRetriesNow = 0;
  private knobs: Acgl2ObjectKnobs = { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true };
  private dresser: Acgl2ObjectDresser | null = null;
  /** How many records were drawn this frame (posed and filed). */
  private drawnN = 0;
  private offCameraN = 0;
  private readonly entry = new Float64Array(16);
  private readonly cellBuf = new Int32Array(1);
  /** This frame's off-camera view (null: pose everything) and the bounds scratch. */
  private offView: OffCameraView | null = null;
  private readonly boundsBuf = new Float64Array(2);
  private readonly poseEnds: PoseEnds = { from: [], to: [] };
  /** partStateOf's result: [uniform part translucency, parts seen]. */
  private readonly partScratch = new Float64Array(3);
  /** The same for a held copy (the holder's `partScratch` is still needed after the copies are synced). */
  private readonly heldScratch = new Float64Array(3);
  private creates = 0;
  private removes = 0;
  private faults = 0;
  private refusedNow = 0;
  /** Consecutive create refusals by Setup id, cleared when the layer takes that Setup (see RETRY_STORM_AFTER). */
  private readonly setupRefusals = new Map<number, number>();
  /** The frame the layer last took a create (any Setup): the evidence that a refusal is about the Setup and not about a full band. */
  private readonly takenAt = new Map<number, number>();
  /** Every Setup the layer has taken a create of: one of these is not missing from the dats, so a refusal of it is about the band (see `createTaken`). */
  private readonly everTaken = new Set<number>();
  /** This frame's decline tally by `FeedWhy` (a per-frame integer increment; cleared at the top of `update`). */
  private readonly declinedNow = new Uint32Array(FEED_WHY_NAMES.length);
  /** What the last `wants` answered (`FeedWhy.Drawn` when it wanted the object). */
  private wantWhy = 0;
  /** Whether the object `wants` last looked at has parts that differ (written per part), and the same for the held copy `heldEligible` last looked at. */
  private wantMixed = false;
  private heldMixed = false;
  /** The last decline reason by guid, kept only while a probe has `traceWhy` on (off: null, nothing is written). */
  private whyByGuid: Map<number, number> | null = null;
  /** Recoloured objects dressed this frame (the cap `DRESSES_PER_FRAME` spreads a crowd's texture decodes over frames). */
  private dressesNow = 0;
  private copiesNow = 0;
  private copiesRefusedNow = 0;
  /** Time budget, this frame: the budget (0 = none), what the work started so far took, how many items, and starved items allowed past the budget. */
  private budgetMs = 0;
  /** The host's budget in place of the source's (`setFrameBudgetMs`), null = the source's. */
  private hostBudgetMs: number | null = null;
  /** The last frame a stranger's character body was queued: one that arrives on the next frame is part of a stream, not alone. */
  private characterFrame = -9;
  /** The one clock reading that stamps everything that starts waiting this frame, -1 = not read yet. */
  private frameNow = 0.5;
  private spentMs = 0.5;
  private ranN = 0;
  private forceN = 0;
  /** While set, the walk queues unbuilt bodies / dress work for `runWork` and does not do it. */
  private deferBodies = false;
  private deferDresses = false;
  private readonly bodyQ: ObjRec[] = [];
  private readonly dressQ: ObjRec[] = [];
  /** A held copy of the holder being walked has work queued. */
  private copyWork = false;
  /** The holder being walked has a new look: its copies are attached at once. */
  private rebuilding = false;
  /** Whether the last `dress` read a streamed file that was not resident. */
  private dressMissed = false;

  constructor(private readonly sources: ObjectFeedSources, private readonly onError: (where: string, err: unknown) => void = () => {}) {
    const sub = sources.onFilesArrived ?? onDatMissResolved;
    const un = sub(() => this.filesArrived());
    this.unsubArrivals = typeof un === 'function' ? un : null;
  }

  /** Drop the arrival subscription (the feed is gone for good). The feed still works, on its backoff alone. */
  dispose(): void {
    const un = this.unsubArrivals;
    this.unsubArrivals = null;
    if (un) un();
  }

  /**
   * Streamed files some read missed are resident now (the host's `onDatMissResolved`; `sources.onFilesArrived` calls this). Every record whose create was refused for a file
   * that was not resident yet is asked again on its next visit, its backoff reset: three rebuilt such an object on arrival (`rebuildMesh`), and acgl2's create reads files
   * (GfxObjs, degrades, surfaces) that the host's own build never read, so no host rebuild is scheduled for them.
   */
  filesArrived(): void { this.arrivals++; }

  /** Start feeding `target`. A second attach replaces the first; the next `update` creates every object the host has then. */
  attach(target: Acgl2ObjectTarget, dresser: Acgl2ObjectDresser | null = null): void {
    if (this.target !== null && this.target !== target) this.forgetAll();
    this.target = target;
    this.dresser = dresser;
  }

  /** Stop feeding and drop the books WITHOUT calling the target (it is gone or failed). */
  detach(): void {
    this.target = null;
    this.forgetAll();
  }

  /** Take every object back out of acgl2 (the switch went off): the target stays attached and the next `update` builds them again. */
  release(): void {
    const t = this.target;
    if (t) {
      this.recs.forEach((rec) => { if (rec.h >= 0) this.removeFrom(t, rec.h); });
      if (this.selfRec && this.selfRec.h >= 0) this.removeFrom(t, this.selfRec.h);
    }
    this.forgetAll();
  }

  get attached(): boolean { return this.target !== null; }

  get counts(): ObjectFeedCounts {
    let held = 0;
    this.recs.forEach((r) => { if (r.h >= 0) held++; });
    const self = this.selfRec;
    if (self && self.h >= 0) held++;
    return {
      declined: Array.from(this.declinedNow),
      tracked: this.recs.size + (self ? 1 : 0), held, drawn: this.drawnN, refused: this.refusedNow, offCamera: this.offCameraN,
      copies: this.copiesNow, copiesRefused: this.copiesRefusedNow,
      creates: this.creates, removes: this.removes, faults: this.faults,
    };
  }

  /**
   * Probe switch: while on, the feed remembers the last decline reason of every object it declines (`whyOf`). Off by default: the walk then writes nothing per object.
   * Turning it off drops the map.
   */
  traceWhy(on: boolean): void { this.whyByGuid = on ? (this.whyByGuid ?? new Map<number, number>()) : null; }

  /** The `FeedWhy` of the object's last decline while `traceWhy` was on (`FeedWhy.Drawn` when it was drawn, -1 when never seen). A probe read. */
  whyOf(guid: number): number { return this.whyByGuid?.get(guid) ?? -1; }

  /** Whether acgl2 holds an acgl2 object for this guid (a test and debug read). */
  handleOf(guid: number): number { const s = this.selfRec; return s !== null && s.selfGuid === guid ? s.h : (this.recs.get(guid)?.h ?? -1); }

  /**
   * Every held copy the feed has in the layer (a copy on a creature, another player or the local player), as the layer's handle and the HELD ITEM's guid: what the DreamWeave
   * weapon glow reads to find the wielded items it lights (dreamweave/acgl2/weaponGlow.ts), and the hover highlight reads to find a hovered held item (a miss of `handleOf`). Walks every record, so the weapon glow runs it on its scan cadence and the hover highlight only on that miss, never for a world object.
   * A copy that is not attached (handle < 0) is skipped.
   */
  forEachHeldCopy(visit: (h: number, itemGuid: number) => void): void {
    this.heldVisit = visit;
    const s = this.selfRec;
    if (s !== null && s.h >= 0) this.walkHeld(s);
    this.recs.forEach(this.walkHeld);
    this.heldVisit = null;
  }
  /** The held copies ONE object carries (a creature's weapon and shield): the layer's handle and the item's guid. A copy that is not attached is skipped. The hover highlight's `withHeld`. */
  forEachHeldCopyOf(holderGuid: number, visit: (h: number, itemGuid: number) => void): void {
    const s = this.selfRec;
    const rec = s !== null && s.selfGuid === holderGuid ? s : this.recs.get(holderGuid);
    if (rec === undefined) return;
    const list = rec.held;
    for (let i = 0; i < list.length; i++) { const hr = list[i]!; if (hr.h >= 0) visit(hr.h, hr.guid as number); }
  }
  /** The visitor of the walk in progress and the walk itself, bound once: `forEachHeldCopy` builds no closure per walk. */
  private heldVisit: ((h: number, itemGuid: number) => void) | null = null;
  private readonly walkHeld = (rec: ObjRec): void => {
    const list = rec.held, visit = this.heldVisit!;
    for (let i = 0; i < list.length; i++) { const hr = list[i]!; if (hr.h >= 0) visit(hr.h, hr.guid as number); }
  };

  /** Whether the object's parts are hidden from three this frame (acgl2 drew it). */
  isDrawn(guid: number): boolean { const s = this.selfRec; return s !== null && s.selfGuid === guid ? s.posed : this.recs.get(guid)?.posed === true; }

  /**
   * The guid of the world object acgl2's object `h` stands for: an object the feed created, or a held copy it attached (the item's own guid, so a hit on a
   * held sword finds the sword). 0 when `h` is none of them. Host side only, walks the books: it runs per pick, not per frame (A5.3).
   */
  handleToGuid(h: number): number {
    if (h < 0) return 0;
    return this.guidOfHandle.get(h) ?? 0;
  }

  /**
   * Layer handle -> guid of every object and held copy this feed has in the layer (A5.3: a pick answers a handle). Written where a handle is taken
   * (`build`, `attachCopy`) and dropped where it is given back (`removeFrom`; `teardown` for the copies the layer frees with their holder), so a hover is one
   * lookup, not a walk of every record. Handles carry a generation, so a freed one is never reused for another object.
   */
  private readonly guidOfHandle = new Map<number, number>();

  private readonly pickHit = { guid: 0, distance: 0 };

  /**
   * What acgl2 answers for a pick ray (A5.3): the guid of the nearest object the last frame drew under it and the distance, or null. Only the objects this
   * feed holds are asked about, so an object three still draws is not in the answer (`isDrawn` names the roots the host leaves to acgl2). The record is reused.
   */
  pick(ray: Acgl2PickRay): { readonly guid: number; readonly distance: number } | null {
    const t = this.target;
    if (!t || !t.pick) return null;
    const hit = t.pick(ray);
    if (hit === null) return null;
    const guid = this.handleToGuid(hit.handle);
    if (guid === 0) return null;
    const out = this.pickHit;
    out.guid = guid; out.distance = hit.distance;
    return out;
  }

  /**
   * The host's frame budget for builds and dresses (ms) from the next `update`, in place of the source's; null = the source's again. 0 (or less) = no time for queued work:
   * only what every frame is guaranteed. It changes the size of the budget only: with the budget off (`workBudgetMs` absent or 0) it does nothing.
   */
  setFrameBudgetMs(ms: number | null): void { this.hostBudgetMs = ms === null || Number.isNaN(ms) ? null : Math.max(ms, NO_BUDGET_LEFT); }

  /**
   * One frame, BEFORE acgl2's `beginFrame`: create what is new, rebuild what changed its look, pose what is drawn, take out what is gone. A fault in one
   * object takes that object out of acgl2 and leaves it on three (retried later); it never stops the others.
   */
  update(frameNo: number, knobs: Acgl2ObjectKnobs): void {
    this.drawnN = 0; this.offCameraN = 0;
    this.dressesNow = 0; this.arrivalRetriesNow = 0; this.refusedNow = 0; this.copiesNow = 0; this.copiesRefusedNow = 0; this.declinedNow.fill(0);
    this.frame = frameNo;
    this.knobs = knobs;
    const budget = this.sources.workBudgetMs !== undefined ? this.sources.workBudgetMs() : 0;
    this.budgetMs = budget > 0 ? (this.hostBudgetMs ?? budget) : 0;
    this.spentMs = 0; this.ranN = 0; this.forceN = 0; this.frameNow = -1;
    this.deferBodies = this.deferDresses = this.budgetMs > 0;
    this.clearWork();
    if (!this.target) return;
    if (knobs.off) { this.release(); return; }
    this.gen++;
    this.offView = this.sources.offCamera !== undefined && this.sources.frameEnds !== undefined && this.target.offCameraBounds !== undefined ? this.sources.offCamera() : null;
    this.sources.objects().forEach(this.visit);
    this.recs.forEach(this.dropStale);
    this.visitSelf(knobs);
    this.runWork();
  }

  // ---- the time budget -------------------------------------------------------------------------------------------------------------

  private now(): number { return this.sources.now !== undefined ? this.sources.now() : performance.now(); }

  /** Whether another build or dress may be started this frame: always the first, then while under the budget. */
  private mayRun(): boolean {
    if (this.budgetMs === 0 || this.ranN === 0 || (this.budgetMs > NO_BUDGET_LEFT && this.spentMs < this.budgetMs)) return true;
    if (this.forceN === 0) return false;
    this.forceN--;
    return true;
  }

  /** When an item of work starts (0 with no budget: the clock is not read). */
  private began(): number { return this.budgetMs > 0 ? this.now() : 0; }
  private charge(at: number): void { if (this.budgetMs > 0) { this.spentMs += this.now() - at; this.ranN++; } }

  private enqueue(q: ObjRec[], rec: ObjRec, obj: FeedObject, guid: number, kind: ObjectKind, rc: ObjectRecord): void {
    rec.qFresh = rec.qFrame < this.frame - 1; // nothing waited last frame: the wait starts now
    if (rec.qFresh) rec.waitSince = this.frameNow < 0 ? (this.frameNow = this.now()) : this.frameNow; // one stamp a frame: what arrived together is ordered by distance
    rec.qFrame = this.frame;
    rec.qObj = obj; rec.qRc = rc; rec.qGuid = guid; rec.qKind = kind;
    q.push(rec);
  }

  private clearWork(): void {
    if (this.bodyQ.length > 0) this.bodyQ.length = 0;
    if (this.dressQ.length > 0) this.dressQ.length = 0;
  }

  /**
   * The queued work, after the walk: the local player whole; then bodies (built undressed, so a crowd is drawn soon); then dresses with what is left of the budget. A character that
   * appears alone (the one stranger's character body waiting, new this frame, none queued the frame before, no dress left over from an earlier frame) is done whole, as is a lone
   * dress with no character body waiting: the budget spreads a crowd and a stream, it never splits one character.
   */
  private runWork(): void {
    this.deferBodies = false;
    const bodies = this.bodyQ, dresses = this.dressQ;
    for (let i = 0; i < dresses.length; i++) {
      const rec = dresses[i]!;
      if (!rec.self) continue;
      dresses[i] = dresses[dresses.length - 1]!; dresses.pop();
      this.runWhole(rec, false); // the local player is dressed before any stranger's body
      break;
    }
    const n = bodies.length;
    let characters = 0;
    let lone: ObjRec | null = null;
    for (let i = 0; i < n; i++) { const rec = bodies[i]!; if (!rec.self && rec.qKind !== 'item') { characters++; lone = rec; } }
    if (lone !== null && (characters !== 1 || !lone.qFresh || this.frame - this.characterFrame <= 1 || this.waitingOver(dresses))) lone = null;
    if (characters > 0) this.characterFrame = this.frame;
    if (n > 0) {
      this.rank(bodies, FEED_WORK_STARVE_MS);
      if (lone !== null) lone.qClass = 0; // ahead of anything that appeared with it
      let run = 0;
      for (let i = 0; i < n; i++) {
        const rec = this.takeBest(bodies, i);
        if (rec.self || rec === lone) this.runWhole(rec, true);
        else {
          if (run > 0 && !this.mayRun()) { // one body a frame whatever the walk's own work took
            for (let j = i; j < n; j++) { this.refusedNow++; this.decline(FeedWhy.Waiting, bodies[j]!.qGuid); }
            break;
          }
          this.runBody(rec);
        }
        run++;
      }
    }
    // Phase two: what was queued by the walk and by the bodies just built.
    this.deferDresses = false;
    const m = dresses.length;
    if (m === 0) return;
    if (m === 1 && characters === 0) this.budgetMs = Infinity;
    else this.rank(dresses, FEED_WORK_DRESS_STARVE_MS);
    for (let i = 0; i < m; i++) {
      if (!this.mayRun()) {
        if (i === 0) this.dressStarved(dresses); // the builds used the budget: only work that has waited long goes past it
        break;
      }
      this.dressWaiting(this.takeBest(dresses, i));
    }
  }

  /** A body (`body`) or a queued dress done whole, whatever the budget: the local player, and a character on its own. */
  private runWhole(rec: ObjRec, body: boolean): void {
    const budget = this.budgetMs, defer = this.deferDresses;
    this.budgetMs = Infinity; this.deferDresses = false;
    if (body) this.runBody(rec); else this.dressWaiting(rec);
    this.budgetMs = budget; this.deferDresses = defer;
  }

  /** Whether a queued dress was already waiting last frame. */
  private waitingOver(q: ObjRec[]): boolean {
    for (let i = 0; i < q.length; i++) if (!q[i]!.qFresh) return true;
    return false;
  }

  /** The first step of the best-ranked dress that has waited FEED_WORK_STARVE_MS (one pass: nothing else runs this frame). */
  private dressStarved(q: ObjRec[]): void {
    const now = this.now();
    let best: ObjRec | null = null;
    for (let i = 0; i < q.length; i++) {
      const rec = q[i]!;
      if (now - rec.waitSince >= FEED_WORK_STARVE_MS && (best === null || this.before(rec, best))) best = rec;
    }
    if (best === null) return;
    this.forceN = 1;
    this.dressWaiting(best);
    this.forceN = 0;
  }

  /** Each queued record's rank: the local player, the selected object and the attacker, what has waited long, a near object that is not a character, then the rest. */
  private rank(q: ObjRec[], longMs: number): void {
    const now = this.now();
    const sel = this.sources.selectedGuid !== undefined ? this.sources.selectedGuid() : 0;
    const atk = this.sources.attackerGuid !== undefined ? this.sources.attackerGuid() : 0;
    const me = this.player !== null ? this.player.record.pos : null;
    for (let i = 0; i < q.length; i++) {
      const rec = q[i]!;
      let near = false;
      if (me === null) rec.qDist = 0;
      else {
        const p = rec.qRc!.pos, x = p[0] - me[0], y = p[1] - me[1], z = p[2] - me[2];
        rec.qDist = x * x + y * y + z * z;
        near = rec.qKind === 'item' && rec.qDist <= FEED_WORK_NEAR_M * FEED_WORK_NEAR_M;
      }
      rec.qClass = rec.self ? 0 : rec.qGuid === sel || rec.qGuid === atk ? 1 : now - rec.waitSince >= longMs ? 2 : near ? 3 : 4;
    }
  }

  /** Whether `a` goes before `b`: by rank; among the long-waiting the oldest first; then the nearest. */
  private before(a: ObjRec, b: ObjRec): boolean {
    if (a.qClass !== b.qClass) return a.qClass < b.qClass;
    if (a.qClass === 2 && a.waitSince !== b.waitSince) return a.waitSince < b.waitSince;
    return a.qDist < b.qDist;
  }

  /** The best-ranked of `q[i..]`, swapped to `i` (only as much is ordered as the budget takes). */
  private takeBest(q: ObjRec[], i: number): ObjRec {
    let best = i;
    for (let j = i + 1; j < q.length; j++) if (this.before(q[j]!, q[best]!)) best = j;
    const r = q[best]!;
    q[best] = q[i]!; q[i] = r;
    return r;
  }

  /** A queued body: the whole visit again, now building. */
  private runBody(rec: ObjRec): void {
    const guid = rec.qGuid;
    try {
      this.visitOne(rec.qObj!, guid, rec.qRc!, rec, rec.self);
    } catch (err) {
      this.faults++;
      this.onError(rec.self ? 'self' : 'object', err);
      this.decline(FeedWhy.Faulted, guid);
      this.fault(rec);
    }
  }

  /** The dress work of an object already built (and posed by the walk): its redress, then its held copies' attaches and redresses. */
  private dressWaiting(rec: ObjRec): void {
    const t = this.target!, obj = rec.qObj!;
    if (rec.h < 0) return; // taken out since it was queued
    try {
      if (rec.partial && this.redressDue(rec) && this.dressesNow < this.dressCap() && this.mayRun()) this.redress(t, rec, rec.h, obj);
      const hidden = (stateOf(obj) & PhysicsState.Hidden) !== 0;
      for (let i = 0; i < rec.held.length; i++) {
        const hr = rec.held[i]!;
        if (hr.work === 0) continue;
        if (hr.work === COPY_ATTACH) this.copiesRefusedNow--; else this.copiesNow--; // the walk counted it; syncCopy counts it again
        this.syncCopy(t, rec, hr.rc, hidden);
      }
    } catch (err) {
      this.faults++;
      this.onError('dress', err);
      this.fault(rec);
    }
  }

  /** A partly dressed object is due: its backoff ran out, or (with a time budget) its last dress missed a streamed file and files arrived since. */
  private redressDue(w: ObjRec | HeldRec): boolean {
    if (this.frame >= w.redressAt) return true;
    return this.budgetMs > 0 && w.dressMissAt >= 0 && w.dressMissAt !== this.arrivals && this.frame - w.dressMissSince <= MISS_ARRIVAL_WINDOW_FRAMES;
  }

  private noteDressMiss(w: ObjRec | HeldRec, missed: boolean): void {
    if (!missed) { w.dressMissAt = -1; w.dressMissSince = -1; return; }
    if (w.dressMissSince < 0) w.dressMissSince = this.frame;
    w.dressMissAt = this.arrivals;
  }

  private redress(t: Acgl2ObjectTarget, w: ObjRec | HeldRec, h: number, obj: FeedObject): void {
    const early = this.frame < w.redressAt; // asked for an arrival: the backoff is left as it is
    const at = this.began();
    const got = this.dress(t, h, obj);
    if (w instanceof ObjRec && got !== DRESS_FAILED) w.worn = true;
    if (got === DRESS_FULL) w.partial = false;
    else if (!early) { w.redressAt = this.frame + w.redressDelay; w.redressDelay = nextRetryDelay(w.redressDelay, true, ++w.redressFails); }
    this.noteDressMiss(w, this.dressMissed);
    this.charge(at);
  }

  /**
   * Whether the last `update` filed and posed the object whose record is `rec` (or the local player's), or held it unposed because it is off camera. Reads the stamp written on the record (`drawnFrame`), so it costs no map lookup; the object
   * census (tools/acgl2-object-census) reads the same field from the page to judge "drawn by acgl2".
   */
  drewRecord(rec: ObjectRecord): boolean {
    return this.target !== null && rec.drawnFrame === this.frame;
  }

  // ---- the walk ------------------------------------------------------------------------------------------------------------------

  private readonly visit = (obj: FeedObject, guid: number): void => {
    try {
      const rc = obj.record;
      // A record with no mesh (a build that gave none, a failed appearance rebuild: `ServerObjectManager.markPartless`) passes this gate and is declined by `rc.drawn` (NotLive), not here.
      // A carried or wielded item is drawn as its holder's copy; an object with no model (no Setup id) has no record (the host files one when the Setup id is known, whether or not it built a mesh), so nothing to draw.
      // Neither is stamped: a feed record it had goes.
      if (rc === undefined || obj.wielderId) return;
      const rec = this.recs.get(guid);
      if (rec) rec.gen = this.gen;
      this.visitOne(obj, guid, rc, rec);
    } catch (err) {
      this.faults++;
      this.onError('object', err);
      this.decline(FeedWhy.Faulted, guid);
      const now = this.recs.get(guid);
      if (now) { now.gen = this.gen; this.fault(now); }
    }
  };

  /** The local player (A4.7b): one record, outside the guid walk. Absent, opted out (`skipSelf`) or without a model, it is taken out of acgl2 and three draws it. */
  private visitSelf(knobs: Acgl2ObjectKnobs): void {
    const src = this.sources.player;
    const p = src !== undefined && !knobs.skipSelf ? src() : null;
    this.player = p;
    const rec = this.selfRec;
    if (p === null) {
      if (rec) { this.teardown(rec); this.selfRec = null; }
      return;
    }
    try {
      this.visitOne(p.obj, p.guid, p.record, rec ?? undefined, true);
    } catch (err) {
      this.faults++;
      this.onError('self', err);
      const now = this.selfRec;
      if (now) this.fault(now);
    }
  }

  /** One object stays on three this frame for reason `why` (an integer tally; the per-guid note is written only while a probe traces). */
  private decline(why: number, guid: number): void {
    this.declinedNow[why]++;
    const m = this.whyByGuid;
    if (m !== null) m.set(guid, why);
  }

  private visitOne(obj: FeedObject, guid: number, rc: ObjectRecord, rec0: ObjRec | undefined, self = false): void {
    let rec = rec0;
    const t = this.target!;
    let rebuild = false;
    let wasWorn = false; // the object being rebuilt wore a dress, whole or in part: its new look is dressed at once
    if (rec && rec.h >= 0 && this.changed(rec, obj, rc)) { wasWorn = rec.worn; this.teardown(rec); rec = undefined; rebuild = true; if (self) this.selfRec = null; else this.recs.delete(guid); }
    const kind = kindOf(obj);
    const take = this.wants(kind, obj, self, rec, rc);
    const mixed = this.wantMixed;
    const ps0 = stateOf(obj);
    const placed = !obj._culledByCell && !obj.lostCell && !obj.outOfWorld;
    // Hidden-only: retail draws the frozen object, so the record's `drawn` is not read for it; only the host's cell / world / viewer-fade reasons count.
    // The local player's record is drawn at a full viewer fade too: acgl2 draws that as translucency 1 (fadeOf), so it is not a reason to unfile.
    const visible = rc.hidden ? placed && (self || rc.viewerFadeQ < 1000000) : (rc.drawn || (self && rc.viewerFadeQ >= 1000000)) && placed;
    const live = visible && (ps0 & HIDE_MASK) === 0;
    if (!take || !live) {
      // Not drawn by acgl2 this frame: whatever it holds is unfiled (three draws it, or nobody should).
      this.decline(!take ? this.wantWhy : FeedWhy.NotLive, guid);
      // A NoDraw / Hidden / culled object that burns Setup lights (or holds a copy that does) is still IN its cell in retail (`set_nodraw @ 0050fca0`, `set_hidden @ 00514c60`: no-draw bits only):
      // it is built if it never was drawn, kept undrawn and posed every frame so its lights follow it. One that is in no cell, or that nothing lights, is unfiled as before.
      if (take && !self && this.keepLit(t, obj, guid, kind, rc, rec, ps0)) return;
      if (rec) {
        rec.gen = this.gen;
        // The state still reaches the layer while the object is not drawn: a LightingOn edge on a NoDraw lamp changes its lights (`set_state @ 00514dd0`), drawn or not.
        if (rec.h >= 0 && ps0 !== rec.physicsState) { rec.physicsState = ps0; try { t.setPhysicsState(rec.h, ps0); } catch (err) { this.faults++; this.onError('state', err); } }
        // An unlit NoDraw / Hidden / culled-by-cell object (taken, in the world) has no lights to take out; one that lost its cell, left the world or is not taken is in no cell.
        // A LIT one got here because keepLit declined it (outdoors, a cell acgl2 does not hold, no cell): it is not in a cell acgl2 lights, so its lights go too (R1: a lamp that was drawn and
        // then turned NoDraw there would otherwise keep its light at the old pose), and so do the lights of one kept undrawn that no longer qualifies.
        if (rec.undrawn && rec.h >= 0 && !carriesLights(obj, ps0)) this.teardown(rec); // the lamp went out while kept: nothing left to light, its layer object goes (its handle with it)
        else this.unfile(rec, !take || !!obj.lostCell || !!obj.outOfWorld || rec.undrawn || carriesLights(obj, ps0));
      }
      return;
    }
    if (!rec) {
      rec = new ObjRec(); rec.gen = this.gen;
      if (self) { rec.self = true; rec.selfGuid = guid; this.selfRec = rec; } else this.recs.set(guid, rec);
    }
    if (rec.h < 0) {
      if (rec.missAt >= 0 && rec.missAt !== this.arrivals) this.arrived(rec);
      if (this.frame < rec.retryAt) { this.refusedNow++; this.decline(FeedWhy.Backoff, guid); return; }
      // A new body waits for its turn in `runWork`; a look change of an object already in the layer is rebuilt at once, so it never blinks out. A missile or spell
      // projectile never waits: it can be gone before its turn.
      if (this.deferBodies && !rebuild && (ps0 & PhysicsState.Missile) === 0) { this.enqueue(this.bodyQ, rec, obj, guid, kind, rc); return; }
      if (this.dressesNow >= this.dressCap() && recoloured(obj) && !(self || kind !== 'item')) { this.refusedNow++; this.decline(FeedWhy.DressCap, guid); return; } // an item: later frames (the cap is per frame, not a backoff); a character is created undressed instead
      const at = this.began();
      // At most DRESSES_PER_FRAME new looks are dressed at once in one frame, as without a budget (the local player's always is); the rest queue.
      const built = this.build(t, rec, obj, kind, rc, this.deferDresses && (!wasWorn || (!self && this.dressesNow >= this.lookCap())));
      this.charge(at);
      if (!built) { this.refusedNow++; this.decline(FeedWhy.CreateRefused, guid); return; }
    }
    let dressWork = false;
    if (rec.partial && this.redressDue(rec)) {
      if (this.deferDresses) dressWork = true;
      else if (this.dressesNow < this.dressCap() && this.mayRun()) this.redress(t, rec, rec.h, obj);
    }
    if (rec.kind !== kind) this.recharacter(t, rec, kind); // the same layer object, a new kind: the caster rule follows
    // It was kept undrawn for its lights (NoDraw, Hidden, culled): drawn again. `lightsKept` stays until the pose below, so a decline before it still takes the lights out.
    if (rec.undrawn) { rec.undrawn = false; t.setDrawn?.(rec.h, true); }
    // The held copies first. An ITEM is drawn only when every copy on it is (hiding a part hides the copy under it); a character is always drawn:
    // a copy acgl2 does not take (no desc for the item, a refused attach) is left out, never the creature or player holding it.
    this.copyWork = false;
    this.rebuilding = rebuild;
    let complete = false;
    try { complete = this.syncCopies(t, rec, obj, rc); } finally { this.rebuilding = false; }
    if (this.deferDresses && (dressWork || this.copyWork)) this.enqueue(this.dressQ, rec, obj, guid, kind, rc);
    // The two opt-outs (held, recolour) are the owner's switches: they keep the holder on three.
    if (!complete && (!rec.character || this.knobs.skipHeld || !this.knobs.recolour)) { this.decline(FeedWhy.CopiesIncomplete, guid); this.unfile(rec); return; }
    const cell = self ? this.selfCellOf(rc) : this.cellOf(rc);
    if (cell === -1) { this.decline(FeedWhy.CellUnknown, guid); this.unfile(rec); return; } // the host says the player is indoors but names no env cell: filed outdoors it would draw in the wrong place, so three keeps it
    if (cell !== 0 && this.sources.cellHeld) {
      // Asked once per object per change of the hub's loaded set (or of the object's cell): the id is above 2^31, so every call boxes it.
      const ver = this.sources.cellVersion ? this.sources.cellVersion() : -1;
      if (ver < 0 || rec.cellId !== cell || rec.cellVer !== ver) { rec.cellOk = this.sources.cellHeld(cell >>> 0); rec.cellId = cell; rec.cellVer = ver; } // unsigned only on a miss: it boxes
      if (!rec.cellOk) { this.decline(FeedWhy.CellNotHeld, guid); this.unfile(rec); return; }
    }
    let nCells = 0;
    if (cell !== 0) { this.cellBuf[0] = cell; nCells = 1; }
    const ps = stateOf(obj);
    const changedNow = ps !== rec.physicsState || scaleOf(rc.objScale) !== rec.scale;
    if (ps !== rec.physicsState) { rec.physicsState = ps; t.setPhysicsState(rec.h, ps); }
    const sc = scaleOf(rc.objScale);
    if (sc !== rec.scale) { if (!t.setScale(rec.h, sc)) { this.decline(FeedWhy.NotFiled, guid); this.unfile(rec); return; } rec.scale = sc; }
    // DreamWeave perf (`?offcamerapose=`): an outdoor creature or player whose every part and shadow miss the frustum is hidden in the layer once and not posed.
    // Never the local player, a lit body, one whose cell, scale or physics state changed this frame, or one not yet posed (a new look is a new layer object).
    if (this.offView !== null && !self && cell === 0 && rec.poseCell === 0 && !changedNow && this.offCameraBody(t, rec, kind, guid, rc)) {
      if (!rec.culled) { t.hide(rec.h, false); rec.culled = true; }
      this.syncMaterial(t, rec.h, rec.mat, obj.lightLevels, rc.viewerFadeQ, this.partScratch, mixed, rc);
      rec.posed = true; rec.lightsKept = false;
      rc.drawnFrame = this.frame; // accounted for: a census must not read an off-camera body as missing
      this.offCameraN++;
      if (this.whyByGuid !== null) this.whyByGuid.set(guid, FeedWhy.Drawn);
      offCameraPoseStats.skipped++;
      return;
    }
    this.writeEntry(rc);
    const ok = t.setPose(rec.h, this.entry, self ? this.player!.frames : this.sources.frames(guid), nCells > 0 ? this.cellBuf : null, nCells);
    if (!ok || !t.isFiled(rec.h)) { this.decline(FeedWhy.NotFiled, guid); this.unfile(rec); return; }
    rec.poseCell = cell; rec.culled = false;
    offCameraPoseStats.posed++;
    this.syncMaterial(t, rec.h, rec.mat, obj.lightLevels, rc.viewerFadeQ, this.partScratch, mixed, rc);
    rec.posed = true; rec.lightsKept = false;
    rc.drawnFrame = this.frame;
    this.drawnN++;
    if (this.whyByGuid !== null) this.whyByGuid.set(guid, FeedWhy.Drawn);
  }

  /**
   * An object that is not drawn this frame but is in a cell and carries Setup lights (its own, or a held copy's) stays in acgl2 UNDRAWN and is posed each frame, so its lights follow
   * it (retail: NoDraw, Hidden and a culled cell are state bits and a no-draw on the parts; only `leave_cell @ 00510f50` takes the lights out of the cell). The object is built here
   * when it was never drawn (NoDraw or Hidden from its first sighting). True when this object is dealt with, false to unfile it as an object with nothing to light.
   * Outdoors (no env cell) nothing is lit, so the object is not kept.
   */
  private keepLit(t: Acgl2ObjectTarget, obj: FeedObject, guid: number, kind: ObjectKind, rc: ObjectRecord, rec0: ObjRec | undefined, ps0: number): boolean {
    if (!t.setDrawn) return false;
    if (obj.lostCell || obj.outOfWorld) return false;
    if (!carriesLights(obj, ps0) && !this.heldLit(rc)) return false;
    const cell = this.cellOf(rc);
    if (cell === 0 || cell === -1) return false; // an env cell id is above 2^31, so a negative int32 is a cell; 0 is outdoors and -1 an unknown one
    if (this.sources.cellHeld) {
      const ver = this.sources.cellVersion ? this.sources.cellVersion() : -1;
      const r = rec0;
      if (r && r.h >= 0 && r.cellId === cell && r.cellVer === ver && ver >= 0) { if (!r.cellOk) return false; }
      else if (!this.sources.cellHeld(cell >>> 0)) return false;
    }
    let rec = rec0;
    if (!rec) { rec = new ObjRec(); rec.gen = this.gen; this.recs.set(guid, rec); }
    rec.gen = this.gen;
    if (rec.h < 0) {
      if (rec.missAt >= 0 && rec.missAt !== this.arrivals) this.arrived(rec);
      if (this.frame < rec.retryAt) { this.refusedNow++; return true; }
      if (this.dressesNow >= this.dressCap() && recoloured(obj) && kind === 'item') { this.refusedNow++; return true; }
      const at = this.began();
      const built = this.build(t, rec, obj, kind, rc, false);
      this.charge(at);
      if (!built) { this.refusedNow++; return true; }
    }
    if (rec.kind !== kind) this.recharacter(t, rec, kind);
    if (ps0 !== rec.physicsState) { rec.physicsState = ps0; try { t.setPhysicsState(rec.h, ps0); } catch (err) { this.faults++; this.onError('state', err); } }
    const sc = scaleOf(rc.objScale);
    if (sc !== rec.scale) { if (!t.setScale(rec.h, sc)) { this.unfile(rec); return true; } rec.scale = sc; }
    if (!rec.undrawn) { rec.undrawn = true; t.setDrawn(rec.h, false); rec.posed = false; }
    const defer = this.deferDresses;
    this.deferDresses = false; // a lit object that is not drawn is not queued for `runWork`: its copies are dealt with here
    try { this.syncCopies(t, rec, obj, rc, true); } finally { this.deferDresses = defer; }
    this.cellBuf[0] = cell;
    this.writeEntry(rc);
    if (!t.setPose(rec.h, this.entry, this.sources.frames(guid), this.cellBuf, 1)) { this.unfile(rec); return true; }
    rec.lightsKept = true;
    return true;
  }

  /** Whether any held copy of the holder carries Setup lights (a lit torch in the hand of an object that is not drawn). */
  private heldLit(rc: ObjectRecord): boolean {
    const list = rc.held;
    for (let i = 0; i < list.length; i++) {
      const g = list[i].heldGuid;
      if (g === 0) continue;
      const item = this.sources.objects().get(g as number);
      if (item && carriesLights(item, stateOf(item))) return true;
    }
    return false;
  }

  private readonly dropStale = (rec: ObjRec, guid: number): void => {
    if (rec.gen === this.gen) return;
    this.recs.delete(guid);
    this.teardown(rec);
  };

  // ---- policy --------------------------------------------------------------------------------------------------------------------

  /** Whether acgl2 should draw this object (the knobs, and the looks it cannot reproduce yet). */
  private wants(kind: ObjectKind, obj: FeedObject, self: boolean, rec: ObjRec | undefined, rc: ObjectRecord): boolean {
    const k = this.knobs;
    // The local player answers to `skipSelf` (checked before it is read), not to the kind knob for other players.
    this.wantWhy = FeedWhy.KnobKind;
    if (!self && (kind === 'player' ? k.skipPlayer : kind === 'creature' ? k.skipCreature : k.skipItem)) return false;
    this.wantWhy = FeedWhy.Recolour;
    if (recoloured(obj) && !this.canDress(k)) return false;
    // Per-part state is drawn, not declined (`FeedWhy.PartState` / `BareTranslucent` are never answered now): mixed parts are written per part by `syncParts`,
    // and a root with no `part_N` child carries its translucency on itself (objectParts' bare-mesh fallback), which the part slots do not hold: `bareFadeOf` (the record's live translucency).
    // The part state is the record's (C1a-2): the feed reads no part node of an object.
    const mixed = this.partOf(rec, rc, this.partScratch);
    this.wantMixed = mixed;
    if (!mixed && this.partScratch[1] === 0) this.bareFadeOf(obj, rc, this.partScratch);
    this.wantWhy = FeedWhy.Drawn;
    return true;
  }

  /**
   * The object's part state from its record: whether its parts differ in a way one whole-object write cannot express (`partStateOf`'s rule, over the live slots), else the
   * one translucency they share in `out` ([value, parts seen, millionths]). Cached on the feed's record by the object record's `version`, so an object nobody wrote this frame
   * costs one comparison. Reads the record only, allocates nothing.
   */
  private partOf(rec: PartCache | undefined, rc: ObjectRecord, out: Float64Array): boolean {
    if (rec !== undefined && rec.partRc === rc && rec.partVer === rc.version) {
      if (rec.partMixed) return true;
      const m = rec.partOut; out[0] = m[0]; out[1] = m[1]; out[2] = m[2];
      return false;
    }
    const mixed = partStateOfRecord(rc, rec !== undefined ? rec.partOut : out);
    if (rec !== undefined) { rec.partRc = rc; rec.partVer = rc.version; rec.partMixed = mixed; if (!mixed) { out[0] = rec.partOut[0]; out[1] = rec.partOut[1]; out[2] = rec.partOut[2]; } }
    return mixed;
  }

  /** A root with no part slots: its fade is the record's live translucency (the server's value with the floor applied) or, before the host wrote one, the server's. Left in `out` like `partStateOf` does. */
  private bareFadeOf(obj: Pick<FeedObject, 'translucency'>, rc: ObjectRecord, out: Float64Array): void {
    const live = rc.liveTranslucency;
    const v = live === live ? live : (obj.translucency ?? 0); // NaN: none written yet
    const tt = v > 0 ? (v > 1 ? 1 : v) : 0;
    out[0] = tt; out[2] = Math.round(tt * 1e6);
  }

  /**
   * Make the layer's material state equal the host's for one object (A4.7): the selection levels by reference, the whole-object fade by value (`parts[0]`
   * was left by this frame's `wants` or `heldEligible`, combined with the camera's viewer fade on the root as three draws it: the two alphas multiply). Writes only on a change.
   */
  private syncMaterial(t: Acgl2ObjectTarget, h: number, mat: MatState, levels: LightingLevels | undefined, fadeQ: number, parts: Float64Array, mixed: boolean, rc: ObjectRecord): void {
    const lv = levels ?? null;
    // Parts that agree again: the whole-object writes below overwrite every part's translucency, luminosity and diffuse (the per-part ones included).
    if (!mixed && mat.pm !== null) {
      if (mat.pm.scrolled() && t.setUvVelocity) t.setUvVelocity(h, -1, 0, 0); // the scroll is not part of the whole-object writes: stop it here
      mat.pm = null; mat.lit = STALE_LIT; mat.t = NaN; mat.qp = -1;
    }
    if (lv !== mat.lit) {
      mat.lit = lv;
      if (lv) { t.setLuminosity(h, -1, lv.luminosity); t.setDiffuse(h, -1, lv.diffuse); }
      else { t.setLuminosity(h, -1, -1); t.setDiffuse(h, -1, 1); }
      if (mat.pm !== null) { mat.pm.l.fill(NaN); mat.pm.d.fill(NaN); } // the whole-object write replaced every part's value
    }
    if (mixed) this.syncPartsOf(t, h, mat, lv, fadeQ, rc);
    else this.fadeOf(t, h, mat, parts, fadeQ);
  }

  /**
   * `syncParts` for an object (or the local player): the same writes, from the record's live part slots instead of `part_N` nodes. A slot is written to the layer by its
   * Setup part index, only when the value changed. Reads the record only, allocates nothing once the part mix is sized.
   */
  private syncPartsOf(t: Acgl2ObjectTarget, h: number, mat: MatState, lv: LightingLevels | null, fadeQ: number, rc: ObjectRecord): void {
    let pm = mat.pm;
    if (pm === null) { pm = mat.pm = new PartMix(); mat.t = NaN; mat.qp = -1; }
    const tv = fadeQ / 1e6;
    const n = rc.partCount;
    for (let idx = 0; idx < n; idx++) {
      if (rc.partLive[idx] === 0) continue;
      pm.fit(idx);
      const pt = rc.partHidden[idx] !== 0 ? 1 : rc.translucencyQ[idx] / 1e6;
      const tt = tv > 0 ? 1 - (1 - pt) * (1 - tv) : pt;
      if (tt !== pm.t[idx]) { pm.t[idx] = tt; t.setTranslucency(h, idx, tt); }
      let lum = lv ? lv.luminosity : -1, dif = lv ? lv.diffuse : 1;
      const sl = rc.luminous[idx], sd = rc.diffuse[idx];
      if (sl === sl) lum = sl; // NaN: no script value
      if (sd === sd) dif = sd;
      if (lum !== pm.l[idx]) { pm.l[idx] = lum; t.setLuminosity(h, idx, lum); }
      if (dif !== pm.d[idx]) { pm.d[idx] = dif; t.setDiffuse(h, idx, dif); }
      const su = idx < rc.uvVelU.length ? rc.uvVelU[idx] : rc.uvAllU, sv = idx < rc.uvVelV.length ? rc.uvVelV[idx] : rc.uvAllV;
      if ((su !== pm.u[idx] || sv !== pm.v[idx]) && t.setUvVelocity) { pm.u[idx] = su; pm.v[idx] = sv; t.setUvVelocity(h, idx, su, sv); }
    }
  }

  /** Write the object's translucency: the parts' one value and the root's viewer fade, as `1 - (1 - tp) (1 - tv)`. */
  private fadeOf(t: Acgl2ObjectTarget, h: number, mat: MatState, parts: Float64Array, qv: number): void {
    const qp = parts[2] | 0;
    if (qp === mat.qp && qv === mat.qv) return;
    mat.qp = qp; mat.qv = qv;
    const tp = parts[0], tv = qv / 1e6;
    const fade = tv > 0 ? 1 - (1 - tp) * (1 - tv) : tp;
    if (fade !== mat.t) { mat.t = fade; t.setTranslucency(h, -1, fade); }
  }

  private changed(rec: ObjRec, obj: FeedObject, rc: ObjectRecord): boolean {
    return rec.record !== rc || rec.epoch !== rc.epoch || rec.setupId !== obj.setupId || rec.placement !== obj.placement
      || rec.basePalette !== obj.basePalette || rec.subPalettes !== obj.subPalettes
      || rec.textureChanges !== obj.textureChanges || rec.animPartChanges !== obj.animPartChanges;
  }

  // ---- create / remove -----------------------------------------------------------------------------------------------------------

  private build(t: Acgl2ObjectTarget, rec: ObjRec, obj: FeedObject, kind: ObjectKind, rc: ObjectRecord, later: boolean): boolean {
    let h = -1;
    this.creates++;
    const missEpoch = datMissEpoch();
    try {
      h = t.create({ setupId: obj.setupId, objScale: rc.objScale, placement: obj.placement, desc: obj, physicsState: stateOf(obj), noDegrade: rc.noDegrade, lightTint: this.sources.lightTintOf ? this.sources.lightTintOf(obj) : null });
    } catch (err) { this.faults++; this.onError('create', err); }
    const character = rec.self || kind !== 'item';
    if (h < 0) { this.refuse(rec, character, obj.setupId, !noDatMissSince(missEpoch)); return false; }
    this.createTaken(obj.setupId);
    // A character over the dress cap, or built by `runWork` ahead of its dress (`later`), is created UNDRESSED and drawn (zero missing characters); it is dressed when its turn comes.
    const deferDress = character && recoloured(obj) && this.canDress(this.knobs) && (later || this.dressesNow >= this.dressCap());
    this.dressMissed = false;
    let dressed = deferDress ? DRESS_PARTIAL : this.dress(t, h, obj);
    const applied = !deferDress && dressed !== DRESS_FAILED;
    if (character && dressed === DRESS_FAILED) dressed = DRESS_PARTIAL; // a refused dress (or a thrown one) leaves the model in its own colours: drawn, and dressed again on the backoff
    // A character is drawn partly dressed rather than absent (zero missing creatures and players, in every frame): the surfaces the layer refused show the model's own, and it is dressed again below.
    if (dressed !== DRESS_FULL && !character) { this.removeFrom(t, h); this.refuse(rec, character, obj.setupId, !noDatMissSince(missEpoch)); return false; }
    rec.partial = dressed === DRESS_PARTIAL; rec.redressAt = this.frame + (deferDress ? 0 : OBJECT_REFUSED_RETRY_FRAMES); rec.redressDelay = OBJECT_REFUSED_RETRY_FRAMES; rec.redressFails = 0;
    rec.worn = applied;
    rec.dressMissSince = -1;
    this.noteDressMiss(rec, rec.partial && this.dressMissed);
    this.guidOfHandle.set(h, obj.guid);
    rec.character = rec.self || kind !== 'item';
    this.markCharacter(t, h, rec.character);
    rec.physicsState = stateOf(obj); rec.h = h; rec.kind = kind; rec.record = rc; rec.epoch = rc.epoch; rec.scale = scaleOf(rc.objScale); rec.cellVer = -1; rec.placement = obj.placement; rec.setupId = obj.setupId;
    rec.basePalette = obj.basePalette; rec.subPalettes = obj.subPalettes; rec.textureChanges = obj.textureChanges; rec.animPartChanges = obj.animPartChanges;
    rec.retryDelay = OBJECT_REFUSED_RETRY_FRAMES; rec.missAt = -1; rec.missSince = -1;
    rec.mat.lit = null; rec.mat.t = 0; rec.mat.qp = -1; rec.mat.qv = -1; rec.mat.pm = null; // a new layer object starts from the defaults
    return true;
  }

  /**
   * A create or dress the layer refused: asked again after the record's wait, which doubles up to the cap for the kind (a character's is the short one until
   * RETRY_STORM_AFTER refusals in a row). The layer answers -1 for a full band and for a Setup it can never draw alike; a refusal says something about the SETUP
   * only when another create succeeded within STORM_EVIDENCE_FRAMES (a full band refuses everything, so a whole crowd on one Setup would otherwise be slowed by one
   * bad second). `setupId` -1 is a fault: the record's own fault count escalates it instead.
   */
  private refuse(rec: ObjRec, character: boolean, setupId: number, notYet = false): void {
    // A "not yet" run older than MISS_ARRIVAL_WINDOW_FRAMES is a file that is not coming (a fetch that never succeeds): from then on it counts as an ordinary refusal and escalates like one.
    let counted = !notYet;
    if (notYet) {
      if (rec.missSince < 0) rec.missSince = this.frame;
      if (this.frame - rec.missSince > MISS_ARRIVAL_WINDOW_FRAMES) { rec.missAt = -1; counted = true; } else rec.missAt = this.arrivals;
    } else { rec.missAt = -1; rec.missSince = -1; }
    let n = 0;
    if (setupId >= 0) {
      n = this.setupRefusals.get(setupId) ?? 0;
      rec.wantSetup = setupId;
      if (counted && this.otherSetupTaken(setupId)) { n++; this.setupRefusals.set(setupId, n); } // a file not resident yet says nothing about the Setup
    } else {
      if (this.frame - rec.lastFaultFrame > FAULT_QUIET_FRAMES) rec.faultN = 0;
      rec.lastFaultFrame = this.frame;
      n = ++rec.faultN;
      // A rebuild resets `retryDelay`, so a record that builds fine and faults again is waited out by its fault count alone.
      rec.retryAt = this.frame + Math.min(character && n < RETRY_STORM_AFTER ? CHARACTER_REFUSED_RETRY_MAX : OBJECT_REFUSED_RETRY_MAX, OBJECT_REFUSED_RETRY_FRAMES * 2 ** Math.min(n - 1, 16));
      return;
    }
    rec.retryAt = this.frame + rec.retryDelay;
    rec.retryDelay = nextRetryDelay(rec.retryDelay, character, n);
  }

  /**
   * An arrival signal came after the record's (or held copy's) "not yet" refusal: asked again this visit, from the short wait, while within MISS_ARRIVAL_WINDOW_FRAMES of the first one.
   * Over ARRIVAL_RETRIES_PER_FRAME this frame, the mark is kept and the next frame asks.
   */
  private arrived(w: { missAt: number; missSince: number; retryAt: number; retryDelay: number }): void {
    if (this.frame - w.missSince > MISS_ARRIVAL_WINDOW_FRAMES) { w.missAt = -1; return; }
    if (this.arrivalRetriesNow >= ARRIVAL_RETRIES_PER_FRAME) return;
    this.arrivalRetriesNow++;
    w.missAt = -1;
    w.retryAt = this.frame;
    w.retryDelay = OBJECT_REFUSED_RETRY_FRAMES;
  }

  /** Whether a create of a Setup OTHER than `setupId` was taken within STORM_EVIDENCE_FRAMES (the Setup's own creates say nothing: 5 of 20 players taken and the band full is not evidence against the other 15). */
  private otherSetupTaken(setupId: number): boolean {
    let found = false;
    const from = this.frame - STORM_EVIDENCE_FRAMES;
    this.takenAt.forEach((at, id) => { if (id !== setupId && at >= from) found = true; });
    return found;
  }

  /**
   * The layer took a create. This Setup is not a permanent refusal. After a stretch with no create taken at all (a band that was full and is not now) the records
   * waiting on a Setup the layer has taken before go back to the short wait, staggered by guid so a crowd is not all asked in one frame: what they learned in that
   * stretch was about the band. A Setup the layer has never taken keeps its slow wait (a quiet world must not undo the protection against a Setup missing from the dats).
   */
  private createTaken(setupId: number): void {
    let quiet = true;
    const from = this.frame - STORM_EVIDENCE_FRAMES;
    this.takenAt.forEach((at) => { if (at >= from) quiet = false; });
    this.takenAt.set(setupId, this.frame);
    this.everTaken.add(setupId);
    this.setupRefusals.delete(setupId);
    if (!quiet) return;
    this.setupRefusals.forEach((_n, id) => { if (this.everTaken.has(id)) this.setupRefusals.delete(id); });
    const soon = this.frame + OBJECT_REFUSED_RETRY_FRAMES;
    this.recs.forEach((r, guid) => this.soonAgain(r, guid, soon));
    const sr = this.selfRec;
    if (sr !== null) this.soonAgain(sr, sr.selfGuid, soon);
  }

  private soonAgain(r: ObjRec, guid: number, soon: number): void {
    if (r.h >= 0 || r.retryDelay <= OBJECT_REFUSED_RETRY_FRAMES || !this.everTaken.has(r.wantSetup)) return;
    r.retryDelay = OBJECT_REFUSED_RETRY_FRAMES;
    const at = soon + (guid & 15);
    if (r.retryAt > at) r.retryAt = at;
  }

  /** The caster rule's character mark (a creature, a player, the local player, and what they hold; items alone are not). A fault leaves the object unmarked. */
  private markCharacter(t: Acgl2ObjectTarget, h: number, on: boolean): void {
    if (t.setObjectCharacter === undefined) return;
    try { t.setObjectCharacter(h, on); } catch (err) { this.faults++; this.onError('character', err); }
  }

  /** The object's kind changed without a rebuild: re-mark it and the copies it holds. */
  private recharacter(t: Acgl2ObjectTarget, rec: ObjRec, kind: ObjectKind): void {
    rec.kind = kind;
    const on = rec.self || kind !== 'item';
    if (on === rec.character) return;
    rec.character = on;
    this.markCharacter(t, rec.h, on);
    for (let i = 0; i < rec.held.length; i++) if (rec.held[i].h >= 0) this.markCharacter(t, rec.held[i].h, on);
  }

  /** Take the object (and, with it, its held copies) out of acgl2. */
  private teardown(rec: ObjRec): void {
    const t = this.target;
    if (t && rec.h >= 0) this.removeFrom(t, rec.h);
    // The layer frees the held copies with their holder (ServerObjects.remove): their handles go too.
    for (let i = 0; i < rec.held.length; i++) if (rec.held[i].h >= 0) this.guidOfHandle.delete(rec.held[i].h);
    rec.h = -1; rec.posed = false; rec.poseCell = -1; rec.culled = false; rec.undrawn = false; rec.lightsKept = false; rec.lost = false; rec.worn = false; rec.held.length = 0;
  }

  private removeFrom(t: Acgl2ObjectTarget, h: number): void {
    this.removes++;
    this.guidOfHandle.delete(h);
    try { t.remove(h); } catch (err) { this.faults++; this.onError('remove', err); }
  }

  /** The object threw: out of acgl2 (three draws it), asked again on the backoff. */
  private fault(rec: ObjRec): void {
    this.teardown(rec);
    this.refuse(rec, rec.self || rec.kind !== 'item', -1);
  }

  /**
   * Unfile the object (it draws nothing until its next pose). Its Setup lights stay where its last pose put them unless `leaveWorld`: the retail NoDraw / Hidden bits and a cell the
   * flood or the host culled leave the LIGHTLIST in its cell (`set_hidden @ 00514c60`, `set_nodraw @ 0050fca0`), while an object that left the world, lost its cell or that acgl2 cannot
   * hold is in no cell (`leave_cell @ 00510f50`).
   */
  private unfile(rec: ObjRec, leaveWorld = true): void {
    if (!rec.posed && !(leaveWorld && rec.lightsKept)) return;
    rec.posed = false; rec.poseCell = -1; rec.culled = false;
    rec.lightsKept = !leaveWorld;
    const t = this.target;
    if (t && rec.h >= 0) { try { t.hide(rec.h, leaveWorld); } catch (err) { this.faults++; this.onError('hide', err); this.fault(rec); } }
  }

  private forgetAll(): void {
    this.recs.clear();
    this.setupRefusals.clear();
    this.takenAt.clear(); this.everTaken.clear();
    this.selfRec = null;
    this.player = null;
    this.guidOfHandle.clear();
    this.drawnN = 0;
    this.characterFrame = -9;
    this.clearWork();
  }

  // ---- held copies ---------------------------------------------------------------------------------------------------------------

  /**
   * Make acgl2's attachments equal the copy records on the holder's `held` list. True when every copy is attached (so the holder may be drawn by
   * acgl2 without losing one), false when one is not. A character is then drawn without that copy; an ITEM holder is declined (`FeedWhy.CopiesIncomplete`) and three
   * draws it WITHOUT the copy, which has no node to hang on any more (C1b-3d-3). An item holder with a held copy is not reachable in the shipped data: only creatures wield
   * (`kind !== 'item'`); the only non-Creature weenies with a wield create-list are three arrow weenies (ace_world_prod: 3 of 3139 holders), never a wielder on the wire.
   */
  private syncCopies(t: Acgl2ObjectTarget, rec: ObjRec, holder: FeedObject, rc: ObjectRecord, holderUndrawn = false): boolean {
    const hiddenHolder = holderUndrawn || (stateOf(holder) & PhysicsState.Hidden) !== 0;
    const held = rec.held;
    for (let i = 0; i < held.length; i++) held[i].seen = false;
    let complete = true;
    // The copies are the holder record's list (C1b-1): the host files each one when it hangs it on a part and hands it back when it goes (models/HeldRecords.ts).
    const list = rc.held;
    // A copy that was shown goes this pass (swapped or unwielded): marked before the new ones are looked at, so what replaces it is attached at once.
    for (let i = 0; i < held.length; i++) { const hr = held[i]!; if (hr.ok && (hr.rc.epoch !== hr.epoch || list.indexOf(hr.rc) < 0)) rec.lost = true; }
    for (let i = 0; i < list.length; i++) if (!this.syncCopy(t, rec, list[i], hiddenHolder)) complete = false;
    for (let i = held.length - 1; i >= 0; i--) {
      const hr = held[i];
      if (hr.seen) continue;
      if (hr.h >= 0) this.removeFrom(t, hr.h);
      held.splice(i, 1);
    }
    return complete;
  }

  /** One held copy of the holder, by its record: false when it is not attached (a character holder is then drawn without it, an item holder is declined), true otherwise (including a record that is no copy of anything). */
  private syncCopy(t: Acgl2ObjectTarget, rec: ObjRec, crc: ObjectRecord, hiddenHolder: boolean): boolean {
    const held = rec.held;
    let hr: HeldRec | undefined;
    for (let i = 0; i < held.length; i++) if (held[i].rc === crc && held[i].epoch === crc.epoch) { hr = held[i]; break; }
    if (!hr) {
      if (crc.heldGuid === 0) return true;
      hr = new HeldRec(crc, crc.epoch, crc.heldGuid); held.push(hr);
    }
    hr.seen = true;
    hr.work = 0;
    // `set_hidden @ 00514c60` gives the holder's children NoDraw: the copy is not drawn, the holder stays drawn. A copy that burns Setup lights stays ATTACHED and undrawn (retail
    // `set_parent @ 00515a90`: a child of a hidden parent is NoDraw only, it stays in the parent's cell with its lights, `enter_cell @ 00510ed0`); any other copy leaves acgl2.
    if (hiddenHolder) {
      const it = rec.self ? undefined : this.sources.objects().get(hr.guid as number);
      if (!it || !carriesLights(it, stateOf(it)) || !t.setDrawn) { if (hr.ok) rec.lost = true; if (hr.h >= 0) this.removeFrom(t, hr.h); hr.h = -1; hr.ok = false; hr.wasEligible = false; hr.undrawn = false; return true; }
    }
    // Re-evaluated every frame: the selection, a fade, a light added to the copy and the knobs can all change after the attach.
    const item = rec.self ? this.player!.heldItem(hr.guid as number) : this.sources.objects().get(hr.guid as number);
    const eligible = this.heldEligible(item, hr);
    let redo = this.rebuilding || rec.lost; // a new look, or something shown was taken from this holder: attached at once, so it never blinks out
    if (eligible && hr.ok && (hr.dressedSub !== item!.subPalettes || hr.dressedTex !== item!.textureChanges) && (recoloured(item!) || hr.dressedRecoloured)) { if (hr.h >= 0) this.removeFrom(t, hr.h); hr.h = -1; hr.ok = false; hr.wasEligible = false; redo = true; rec.lost = true; }
    // A first attempt and a retry whose backoff has run out are both an attach this frame, and both count against the dress cap.
    if (hr.failed && hr.missAt >= 0 && hr.missAt !== this.arrivals) this.arrived(hr);
    const due = eligible && (!hr.wasEligible || (hr.failed && this.frame >= hr.retryAt));
    if (due && this.dressesNow >= (redo && !rec.self && this.budgetMs > 0 ? this.lookCap() : this.dressCap()) && recoloured(item!)) { if (redo) rec.lost = true; this.copiesRefusedNow++; return false; } // dressed on a later frame; one owed "at once" stays so
    // A recoloured copy is dress work; a plain one is a small model and appears with its holder's body. Either waits when the budget is used up.
    if (due && !redo && ((this.deferDresses && recoloured(item!)) || !this.mayRun())) { // left for `runWork`, or for a later frame: still due then
      if (this.deferDresses) { hr.work = COPY_ATTACH; this.copyWork = true; }
      this.copiesRefusedNow++;
      return false;
    }
    if (due) { const at = this.began(); this.attachCopy(t, rec, hr, item!); this.charge(at); }
    else if (!eligible && hr.ok) { rec.lost = true; if (hr.h >= 0) this.removeFrom(t, hr.h); hr.h = -1; hr.ok = false; }
    hr.wasEligible = eligible;
    if (hr.ok && hr.partial && item && this.redressDue(hr)) {
      if (this.deferDresses) { hr.work = COPY_REDRESS; this.copyWork = true; }
      else if (this.dressesNow < this.dressCap() && this.mayRun()) this.redress(t, hr, hr.h, item);
    }
    if (hr.ok && crc.objScale !== hr.recScale) { hr.recScale = crc.objScale; t.setScale(hr.h, scaleOf(crc.objScale)); }
    if (hr.ok && item) {
      const ps = stateOf(item); if (ps !== hr.physicsState) { hr.physicsState = ps; t.setPhysicsState(hr.h, ps); }
      // heldEligible left this frame's walk of the copy in heldScratch. The player's copies fade with the player (the viewer fade is on its root).
      this.syncMaterial(t, hr.h, hr.mat, item.lightLevels, rec.self ? this.player!.record.viewerFadeQ : 0, this.heldScratch, this.heldMixed, hr.rc);
    }
    if (hr.ok && hr.undrawn !== hiddenHolder) { hr.undrawn = hiddenHolder; t.setDrawn?.(hr.h, !hiddenHolder); }
    if (hr.ok) { this.copiesNow++; return true; }
    this.copiesRefusedNow++;
    return false;
  }

  /** The new looks and swapped items dressed at once in one frame: the count cap a feed without a budget has. */
  private lookCap(): number { const c = this.knobs.dressCap; return c !== undefined && c > 0 ? c : DRESSES_PER_FRAME; }

  /** The dresses allowed per frame: `knobs.dressCap` (`?acgl2dresscap=N`, a frame with no three fallback asks for more); else no count with a time budget, DRESSES_PER_FRAME without. */
  private dressCap(): number { const c = this.knobs.dressCap; return c !== undefined && c > 0 ? c : this.budgetMs > 0 ? Infinity : DRESSES_PER_FRAME; }

  /** Whether a recoloured object can go to acgl2: the kill switch is on its default, the appearance layer is there and the host can convert the ObjDesc. */
  private canDress(k: Acgl2ObjectKnobs): boolean { return k.recolour && this.dresser !== null && this.sources.appearanceOf !== undefined; }

  /**
   * Dress an object with its palette and texture changes: `DRESS_FAILED` when the layer refuses or throws (the caller removes the object), `DRESS_PARTIAL` when `set`
   * answered true but `complete(h)` is false (refused surfaces show the model's own: a character is kept and dressed again, anything else is removed), else `DRESS_FULL`.
   */
  private dress(t: Acgl2ObjectTarget, h: number, obj: FeedObject): number {
    void t;
    this.dressMissed = false;
    if (!recoloured(obj) || this.dresser === null || !this.sources.appearanceOf) return DRESS_FULL;
    const epoch = datMissEpoch();
    try {
      const input = this.sources.appearanceOf(obj);
      if (input === null) return DRESS_FULL;
      this.dressesNow++;
      if (!this.dresser.set(h, input)) return DRESS_FAILED;
      return this.dresser.complete === undefined || this.dresser.complete(h) ? DRESS_FULL : DRESS_PARTIAL;
    } catch (err) { this.faults++; this.onError('appearance', err); return DRESS_FAILED; }
    finally { this.dressMissed = !noDatMissSince(epoch); }
  }

  /** Whether acgl2 may draw this held copy as it is (otherwise the copy is not drawn: a character holder is drawn without it, an item holder is declined, and there is no copy tree under three any more). */
  private heldEligible(item: FeedObject | undefined, hr: HeldRec): boolean {
    if (!item || this.knobs.skipHeld) return false;
    if (recoloured(item) && !this.canDress(this.knobs)) return false;
    const mixed = this.partOf(hr, hr.rc, this.heldScratch);
    this.heldMixed = mixed;
    if (!mixed && this.heldScratch[1] === 0) this.bareFadeOf(item, hr.rc, this.heldScratch); // a copy with no `part_N` child keeps the item's own translucency
    return true;
  }

  /** Create acgl2's copy of a held item and attach it. A refusal leaves `ok` false until the copy turns ineligible and eligible again (or its node is rebuilt). */
  private attachCopy(t: Acgl2ObjectTarget, rec: ObjRec, hr: HeldRec, item: FeedObject): void {
    hr.ok = false;
    hr.physicsState = stateOf(item);
    hr.dressedSub = item.subPalettes; hr.dressedTex = item.textureChanges; hr.dressedRecoloured = recoloured(item);
    const loc = hr.rc.heldLoc;
    if (loc < 0) return;
    const placement = hr.rc.heldPlacement;
    const place = placement === placement ? placement : undefined; // NaN: none
    let h = -1;
    this.creates++;
    const missEpoch = datMissEpoch();
    try {
      h = t.create({ setupId: item.setupId, objScale: item.physics?.scale ?? 1, placement: place, desc: item, physicsState: stateOf(item) });
      if (h >= 0) {
        hr.h = h; hr.undrawn = false;
        this.guidOfHandle.set(h, hr.guid as number);
        hr.mat.lit = null; hr.mat.t = 0; hr.mat.qp = -1; hr.mat.qv = -1; hr.mat.pm = null;
        const dressed = this.dress(t, h, item);
        // The holder is a character in every frame that matters: a copy dressed in part is attached (and dressed again later), not left to take the holder with it.
        if ((dressed === DRESS_FULL || (dressed === DRESS_PARTIAL && rec.character)) && t.attach(rec.h, h, loc, place)) {
          hr.ok = true; this.markCharacter(t, h, rec.character);
          hr.partial = dressed === DRESS_PARTIAL; hr.redressAt = this.frame + OBJECT_REFUSED_RETRY_FRAMES; hr.redressDelay = OBJECT_REFUSED_RETRY_FRAMES; hr.redressFails = 0;
          hr.dressMissSince = -1;
          this.noteDressMiss(hr, hr.partial && this.dressMissed);
        }
      }
    } catch (err) { this.faults++; this.onError('attach', err); }
    if (!hr.ok && h >= 0) { this.removeFrom(t, h); hr.h = -1; }
    if (hr.ok) { hr.failed = false; hr.retryDelay = OBJECT_REFUSED_RETRY_FRAMES; hr.refusals = 0; hr.missAt = -1; hr.missSince = -1; }
    else {
      const notYet = !noDatMissSince(missEpoch);
      if (notYet) {
        if (hr.missSince < 0) hr.missSince = this.frame;
        if (this.frame - hr.missSince > MISS_ARRIVAL_WINDOW_FRAMES) { hr.missAt = -1; hr.refusals++; } else hr.missAt = this.arrivals; // past the window: an ordinary refusal (see refuse)
      } else { hr.missAt = -1; hr.missSince = -1; hr.refusals++; }
      hr.failed = true; hr.retryAt = this.frame + hr.retryDelay; hr.retryDelay = nextRetryDelay(hr.retryDelay, rec.character, hr.refusals);
    }
  }

  // ---- pose inputs ---------------------------------------------------------------------------------------------------------------

  /**
   * The object's env cell from its record, as an INT32 (the full id's bits), or 0 outdoors. The record holds the id as an int32 already (an id above 2^31 is a heap number,
   * and passing it on as a double allocates). The id is cached per object, so the hub is asked only when the cell or the hub's loaded set changes.
   */
  private cellOf(rc: ObjectRecord): number {
    const c = rc.cellId;
    return isEnvCell(c) ? c : 0;
  }

  /** The local player's env cell from its record (SelfFeedSource writes it): 0 = outdoors, an env cell id as it is, -1 = indoors with no env cell id (the player stays out of acgl2). An id that is neither (a land cell) is outdoors. */
  private selfCellOf(rc: ObjectRecord): number {
    const c = rc.cellId;
    return c === -1 ? -1 : isEnvCell(c) ? c : 0;
  }

  /**
   * Whether the body stays out of view, shadow and all, in any pose it could be drawn with this frame. Only creatures and players are
   * skipped: a fixture (gate, tower, banner) that is off camera by its position is counted and posed.
   */
  private offCameraBody(t: Acgl2ObjectTarget, rec: ObjRec, kind: ObjectKind, guid: number, rc: ObjectRecord): boolean {
    const view = this.offView!;
    if (!bodyOffCamera(view, rc.pos, NO_REACH)) return false; // in view by its position: in view with any reach, so the reach is not worked out
    if (kind === 'item') { offCameraPoseStats.fixtures++; return false; }
    return this.sources.frameEnds!(guid, this.poseEnds) && t.offCameraBounds!(rec.h, this.poseEnds.from, this.poseEnds.to, this.boundsBuf)
      && bodyOffCamera(view, rc.pos, this.boundsBuf);
  }

  /** The record's position and rotation as a column-major Y-up matrix (no scale: acgl2's layer multiplies the ObjScale in). */
  private writeEntry(rc: ObjectRecord): void {
    const p = rc.pos, q = rc.quat, m = this.entry;
    // The layer multiplies its own ObjScale into the pose (and uses it as the holder's chain scale for held items); `setScale` keeps it current, so a rescale never rebuilds.
    const x = q[0], y = q[1], z = q[2], w = q[3];
    const x2 = x + x, y2 = y + y, z2 = z + z;
    const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
    m[0] = 1 - (yy + zz); m[1] = xy + wz; m[2] = xz - wy; m[3] = 0;
    m[4] = xy - wz; m[5] = 1 - (xx + zz); m[6] = yz + wx; m[7] = 0;
    m[8] = xz + wy; m[9] = yz - wx; m[10] = 1 - (xx + yy); m[11] = 0;
    m[12] = p[0]; m[13] = p[1]; m[14] = p[2]; m[15] = 1;
  }
}

/** A body of no size: what `offCameraBody` tests before it works the reach out. */
const NO_REACH: readonly number[] = [0, 0];

/** The kind of a world object for the per-kind opt-out. */
export function kindOf(obj: Pick<FeedObject, 'itemType' | 'objectDescFlags'>): ObjectKind {
  if ((obj.objectDescFlags & ObjectDescriptionFlag.Player) !== 0) return 'player';
  if ((obj.itemType & ItemType.Creature) !== 0) return 'creature';
  return 'item';
}

/** Whether the object's look carries a palette or texture change (acgl2's A3.1 appearance layer draws those; until it lands they draw in their base colours). */
export function recoloured(obj: Pick<FeedObject, 'subPalettes' | 'textureChanges'>): boolean {
  // A base palette alone changes nothing: three builds a palette only when sub-palettes ride on it (the old three build).
  return (obj.subPalettes?.length ?? 0) > 0 || (obj.textureChanges?.length ?? 0) > 0;
}
