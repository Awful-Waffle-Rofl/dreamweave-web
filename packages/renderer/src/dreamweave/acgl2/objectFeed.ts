import type * as THREE from 'three';
import { ItemType, ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import type { ServerObject } from '../../world/ServerObjectManager.js';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { PART_HIDDEN_KEY, PART_TRANSLUCENCY_Q_KEY, PART_UNDRAWN_KEY } from '../../models/ObjectTranslucency.js';
import type { LightingLevels } from '../../world/SelectionLighting.js';
import { PART_SCRIPT_MATERIAL_KEY, type PartScriptMaterial } from '../../models/PartMaterialState.js';
import { TRANSLUCENCY_KEY } from '../../models/ObjectTranslucency.js';
import { WIELDED_PLACEMENT_KEY } from '../../models/WieldedItemVisual.js';
import { watchPartState, type PartWatch } from '../../models/PartStateWatch.js';
import type { Acgl2ObjectKnobs } from './switch.js';

/**
 * The host's server-object feed for acgl2 (M3, A3.3): creatures, NPCs, players, items on the ground and the items they hold are POSED into acgl2's
 * dynamic band every frame from the three.js objects the host already runs, and three stops drawing exactly the ones acgl2 took.
 *
 * Nothing here moves or animates anything: the object's place is its record's (`ObjectRecord`: pos, quat, objScale; the host's server-object manager writes them),
 * the part frames are the animation player's own (`frames(guid)`: the same `getPartTransforms()` that poses three's part nodes), the env cell is the record's
 * `cellId`, and whether the object is drawn at all is the record's `drawn` as the host's cell, offscreen and hide rules left it (C1a-1: the feed reads no three
 * transform, `visible` or `userData.objCellId` any more). A held item is the host's `wielded_<ParentLocation>` copy on the holder's part, found there: acgl2 attaches
 * its own copy to the holder's holding location (the layer follows the holder from then on).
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
 *   PER-PART STATE (C1a-2: the object record's part slots, written by the part writers; a held copy's, still three's node flags until C1b-1) is NOT one of them (M6 creatures): a part with no draw, script-set luminosity / diffusion, parts at different translucencies, and a root
 *   with no `part_N` child that carries its own translucency are all drawn by acgl2, written through its per-part `setTranslucency` / `setLuminosity` /
 *   `setDiffuse` (`syncParts`, retail `CPhysicsPart::SetTranslucency @ 0050e670`, `SetLuminosity @ 0050e5f0`, `SetLighting @ 0050e400`), so a creature mid
 *   fade, mid script or cloaked never goes missing under a frame that has no three fallback. A held copy that carries a light, a translucent item or per-part
 *   state is attached the same way (the light's carrier stays lit under the hidden part: the part is marked NO_DRAW, ObjectLights.ts).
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
 *     its held copies are taken out of acgl2 and the holder stays; three's `mesh.visible` is ignored for it (since #495 three draws a Hidden-only object too, frozen, via PHYSICS_NODRAW_MASK and HiddenDraw.ts).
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
 * lookup is cached per object (`cellVersion`), `objectLightsOf` returns a shared empty array, and the drawn list is written by index.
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
/** A record's fault counter starts again after this many frames without a fault. */
export const FAULT_QUIET_FRAMES = 600;
/** At most this many recoloured objects are dressed per frame (each decodes its palette-indexed textures on first sight); the rest stay on three until a later frame. */
export const DRESSES_PER_FRAME = 3;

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
  /** `noDegrade` (A5.4): the object's parts never degrade (the local player's own model, `DegradeLod.NO_DEGRADE_KEY`: CPhysicsPart::UpdateViewerDistance @ 0050e030). */
  create(init: { setupId: number; objScale?: number; placement?: number; desc?: FeedDesc | null; physicsState: number; noDegrade?: boolean }): number;
  setPose(h: number, entry: ArrayLike<number>, frames?: ArrayLike<FeedFrame | null | undefined> | null, cells?: ArrayLike<number> | null, nCells?: number): boolean;
  attach(holder: number, item: number, location: number, placement?: number): boolean;
  detach(item: number): boolean;
  hide(h: number): boolean;
  remove(h: number): boolean;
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
  'guid' | 'setupId' | 'itemType' | 'objectDescFlags' | 'mesh' | 'basePalette' | 'subPalettes' | 'textureChanges' | 'animPartChanges' |
  'wielderId' | 'placement' | 'translucency' | 'lostCell' | 'outOfWorld' | '_culledByCell' | 'lightLevels' | 'physics' | 'physicsState' | 'record'>;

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
}

/** The local player as the host gives it to the feed (see ObjectFeedSources.player). */
export interface FeedPlayer {
  /** The player's guid. It is never a key of `objects()`. */
  readonly guid: number;
  /** The player as a world object: `mesh` is its model root (null = nothing to draw), `subPalettes` / `textureChanges` / `animPartChanges` / `placement` its look (a new array rebuilds it), `physicsState` its own. */
  readonly obj: FeedObject;
  /** The player's own animation part frames now (indexed by Setup part index), null = rest pose. Read when posing, never kept. */
  readonly frames: ArrayLike<FeedFrame | null | undefined> | null;
  /** The player's object record (SelfFeedSource's `record`): its pose, scale, cell (an int32: 0 outdoors, -1 indoors with no env cell id, where the player stays out of acgl2), drawn state and viewer fade. */
  readonly record: ObjectRecord;
  /** The item held in the player's hand by guid (a `wielded_*` copy's `wieldedGuid`), or undefined: it is not a ServerObject, the host builds the slice from its equipment. */
  heldItem(guid: number): FeedObject | undefined;
}

/**
 * Why the feed did not draw an object this frame (the first check that declined it, in the order `visitOne` runs them). `Drawn` is not a decline. Kept as plain
 * integers so the per-frame tally is an array increment; `FEED_WHY_NAMES` names them for a probe.
 */
export const FeedWhy = {
  Drawn: 0, KnobKind: 1, Recolour: 2, PartState: 3, BareTranslucent: 4, NotLive: 5, Backoff: 6, DressCap: 7, CreateRefused: 8,
  CopiesIncomplete: 9, CellUnknown: 10, CellNotHeld: 11, NotFiled: 12, Faulted: 13,
} as const;
export const FEED_WHY_NAMES: readonly string[] = ['drawn', 'knob-kind', 'recolour', 'part-state', 'bare-translucent', 'not-live', 'backoff', 'dress-cap', 'create-refused', 'copies-incomplete', 'cell-unknown', 'cell-not-held', 'not-filed', 'faulted'];

export interface ObjectFeedCounts {
  /** The objects each decline reason kept on three in the last `update`, indexed by `FeedWhy` (a probe read; `FEED_WHY_NAMES` names the slots). */
  declined: number[];
  /** Objects tracked, and how many of them acgl2 holds / drew last frame / refused. */
  tracked: number; held: number; drawn: number; refused: number;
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
  fit(i: number): void {
    if (i < this.t.length) return;
    const n = Math.max(i + 1, this.t.length * 2);
    const grow = (a: Float64Array<ArrayBuffer>): Float64Array<ArrayBuffer> => { const b = new Float64Array(n).fill(NaN); b.set(a); return b; };
    this.t = grow(this.t); this.l = grow(this.l); this.d = grow(this.d);
  }
  forget(): void { this.t.fill(NaN); this.l.fill(NaN); this.d.fill(NaN); }
}

/**
 * What the feed remembers of one node's part walk (an object's root, or a held copy's `wielded_<n>` node) between frames: the node's `part_N` children, the
 * held-copy nodes under them and the answer of `partStateOf`. Valid while the node's {@link PartWatch} says so: a writer of the part flags marks it
 * (`notePartState`), three's `childadded` / `childremoved` mark it for structure. With the knob `partWatch` off the walk runs every frame as it did before.
 */
class PartMemo {
  watch: PartWatch | null = null;
  /** The node's `part_N` children, in child order. */
  readonly parts: THREE.Object3D[] = [];
  /** The `wielded_<n>` children of those parts, in walk order (part, then child). */
  readonly wielded: THREE.Object3D[] = [];
  /** `partStateOf`'s answer for `parts`, and what it left in `out` when it was false. */
  skip = false;
  readonly out = new Float64Array(3);
}

class HeldRec {
  h = -1;
  readonly mat = new MatState();
  readonly memo = new PartMemo();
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
  /** Consecutive refusals of this copy's attach (a permanently refused one stops being asked quickly after RETRY_STORM_AFTER). */
  refusals = 0;
  /** The copy is attached PARTLY dressed (the appearance layer refused some surfaces for want of texture room); it is dressed again at `redressAt`, on a doubling wait, until complete. */
  partial = false;
  redressAt = 0;
  redressDelay = OBJECT_REFUSED_RETRY_FRAMES;
  redressFails = 0;
  /** The PhysicsState the copy's object got. */
  physicsState = 0;
  /** The item's guid, kept as a tagged (boxed) number: a guid above 2^31 is a heap number, and handing an unboxed double to `Map.get` every frame allocates one (measured 16 B per copy per frame). */
  guid: unknown = null;
  constructor(readonly node: THREE.Object3D, guid: number) { this.guid = guid; }
}

class ObjRec {
  h = -1;
  /** The node-structure memo: the object's held-copy list (`wielded_<n>` nodes under its parts), until C1b-1 moves the copies off three. The part STATE is the object record's (`partOf`). */
  readonly memo = new PartMemo();
  /** `partOf`'s cache: the record and `version` it was computed for, and the answer (mixed or not, and what a uniform one left in `partOut`). */
  partRc: ObjectRecord | null = null;
  partVer = -1;
  partMixed = false;
  readonly partOut = new Float64Array(3);
  /** The local player's record (A4.7b): kept outside `recs`, never swept by the guid walk. */
  self = false;
  /** The player's guid, set once when the record is made (a test and debug read). */
  selfGuid = 0;
  readonly mat = new MatState();
  gen = 0;
  kind: ObjectKind = 'item';
  /** Whether the layer object (and its held copies) was last marked a character. */
  character = false;
  /** What the acgl2 object was created from; a change rebuilds it. */
  mesh: THREE.Object3D | null = null;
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
}

/** What `dress` found: the layer refused / threw, dressed some surfaces only, or dressed everything. */
const DRESS_FAILED = 0, DRESS_PARTIAL = 1, DRESS_FULL = 2;

/** The wait after a refusal that waited `delay`: it doubles, up to the cap for the kind (a character's is the shorter one). */
function nextRetryDelay(delay: number, character: boolean, refusals = 0): number { return Math.min(character && refusals < RETRY_STORM_AFTER ? CHARACTER_REFUSED_RETRY_MAX : OBJECT_REFUSED_RETRY_MAX, delay * 2); }

const PART_PREFIX = 'part_';
/** The frame number the feed last posed a root in (written on the root; `drewRoot` compares it with the feed's own frame). tools/acgl2-object-census reads it by the symbol's description. */
const DRAWN_FRAME: unique symbol = Symbol('acgl2DrawnFrame');
type DrawnStamped = THREE.Object3D & { [DRAWN_FRAME]?: number };
const WIELDED_PREFIX = 'wielded_';

/** The Setup part index of a `part_<n>` node name, or -1. Reads the characters; allocates nothing. */
function partIndexOf(name: string): number {
  let n = 0;
  for (let i = PART_PREFIX.length; i < name.length; i++) {
    const d = name.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return -1;
    n = n * 10 + d;
  }
  return name.length > PART_PREFIX.length ? n : -1;
}

/** A `lit` no real `lightLevels` object can be: leaving per-part state makes the next `syncMaterial` rewrite every part's luminosity and diffuse. */
const STALE_LIT: LightingLevels = { luminosity: NaN, diffuse: NaN } as LightingLevels;

/** The host's PhysicsState as an int32 (0 when the object has none). */
function stateOf(o: Pick<FeedObject, 'physicsState'>): number { const p = o.physicsState; return typeof p === 'number' ? p | 0 : 0; }

/** The scale the layer would use for an ObjScale (it takes a non-finite or non-positive one as 1). */
function scaleOf(s: number): number { return s > 0 && s < Infinity ? s : 1; }

/**
 * The PhysicsState bit that stops a root being drawn: NoDraw (0x20) only. `CPhysicsObj::set_state @ 00514dd0` sends the 0x20 edge to `set_nodraw @ 0050fca0`,
 * which sets the no-draw bit of the object's OWN parts (`CPartArray::SetNoDrawInternal @ 00518300`); the 0x4000 edge goes to `set_hidden @ 00514c60`, whose
 * hide branch calls SetNoDrawInternal only inside its loop over the object's children (disassembly: 00514ccf), freezes the object and plays script 0x76.
 * The host's `PHYSICS_NODRAW_MASK` is NoDraw alone too (since #495 three draws a Hidden-only object, frozen, via HiddenDraw.ts); both renderers agree.
 */
export const HIDE_MASK = PhysicsState.NoDraw;

/**
 * Whether the object's parts differ in a way one whole-object write cannot express (M6: such an object is drawn with per-part writes, `syncParts`, it no longer stays on
 * three). A part with script-set luminosity / diffusion (PART_SCRIPT_MATERIAL), a mesh with no
 * draw on a part that is not itself hidden, or parts at DIFFERENT translucencies (a PartTranslucency hook): true. When every
 * part is at ONE translucency (`CPhysicsObj::SetTranslucencyInternal @ 0050f960` writes the same value to every part; at 1 each part also carries the
 * no-draw bit) that value is left in `out[0]` for `setTranslucency(h, -1, t)`, `out[2]` the same value in millionths (an integer, compared without a boxed double), and `out[1]` is the number of parts seen (an object with no `part_N`
 * child keeps the root-level rule in `wants`). Reads, allocates nothing.
 */
function partStateOf(mesh: THREE.Object3D, out: Float64Array): boolean {
  const parts = mesh.children;
  let n = 0, t0 = 0; // translucency as integers (millionths): a double read from userData boxes a heap number, an integer does not
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p];
    if (!part.name.startsWith(PART_PREFIX)) continue;
    const ud = part.userData;
    if (ud[PART_SCRIPT_MATERIAL_KEY] !== undefined) return true;
    const hidden = ud[PART_HIDDEN_KEY] === true;
    let pt = 1000000;
    if (!hidden) { const v = ud[PART_TRANSLUCENCY_Q_KEY]; pt = typeof v === 'number' ? v : 0; }
    if (n === 0) t0 = pt; else if (pt !== t0) return true;
    n++;
    const kids = part.children;
    for (let k = 0; k < kids.length; k++) if (kids[k].userData[PART_UNDRAWN_KEY] === true && !hidden) return true;
  }
  out[0] = t0 / 1e6; out[1] = n; out[2] = t0;
  return false;
}

/** `partStateOf` over a node's `part_N` children already picked out (the memo's list): the same reads, minus the name test on every child. */
function partStateOfList(parts: ReadonlyArray<THREE.Object3D>, out: Float64Array): boolean {
  let n = 0, t0 = 0;
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p];
    const ud = part.userData;
    if (ud[PART_SCRIPT_MATERIAL_KEY] !== undefined) return true;
    const hidden = ud[PART_HIDDEN_KEY] === true;
    let pt = 1000000;
    if (!hidden) { const v = ud[PART_TRANSLUCENCY_Q_KEY]; pt = typeof v === 'number' ? v : 0; }
    if (n === 0) t0 = pt; else if (pt !== t0) return true;
    n++;
    const kids = part.children;
    for (let k = 0; k < kids.length; k++) if (kids[k].userData[PART_UNDRAWN_KEY] === true && !hidden) return true;
  }
  out[0] = t0 / 1e6; out[1] = n; out[2] = t0;
  return false;
}

/**
 * `partStateOf` over an object record's live part slots: true when the parts differ in a way one whole-object write cannot express (a script's luminosity / diffusion on a
 * part, a part not at the others' translucency, a mesh with no draw on a part that is not itself hidden), else the one translucency they share is left in `out` ([value, parts
 * seen, millionths]). A hidden part counts as translucency 1. Slots that are not live (no part node) are not parts. Reads, allocates nothing.
 */
function partStateOfRecord(rc: ObjectRecord, out: Float64Array): boolean {
  let n = 0, t0 = 0;
  const count = rc.partCount;
  for (let i = 0; i < count; i++) {
    if (rc.partLive[i] === 0) continue;
    if (rc.luminous[i] === rc.luminous[i] || rc.diffuse[i] === rc.diffuse[i]) return true; // a script wrote a value (NaN = none)
    const hidden = rc.partHidden[i] !== 0;
    const pt = hidden ? 1000000 : rc.translucencyQ[i];
    if (n === 0) t0 = pt; else if (pt !== t0) return true;
    n++;
    if (rc.undrawnKids[i] !== 0 && !hidden) return true;
  }
  out[0] = t0 / 1e6; out[1] = n; out[2] = t0;
  return false;
}

/** A cell id names an env cell (a building interior or a dungeon room) when its low 16 bits are 0x0100..0xFFFE. */
export function isEnvCell(id: number): boolean {
  const c = id & 0xffff;
  return c >= 0x0100 && c < 0xffff;
}

/** The ParentLocation of a `wielded_<n>` node name, or -1. Reads the characters; allocates nothing. */
function wieldedLocationOf(name: string): number {
  let n = 0;
  for (let i = WIELDED_PREFIX.length; i < name.length; i++) {
    const d = name.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return -1;
    n = n * 10 + d;
  }
  return name.length > WIELDED_PREFIX.length ? n : -1;
}

export class Acgl2ObjectFeed {
  private target: Acgl2ObjectTarget | null = null;
  private readonly recs = new Map<number, ObjRec>();
  /** The local player's record (A4.7b) and this frame's answer of `sources.player` (null when absent or opted out). */
  private selfRec: ObjRec | null = null;
  private player: FeedPlayer | null = null;
  private frame = 0;
  private gen = 0;
  private knobs: Acgl2ObjectKnobs = { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true };
  private dresser: Acgl2ObjectDresser | null = null;
  /** How many records were drawn this frame (posed and filed). */
  private drawnN = 0;
  private readonly entry = new Float64Array(16);
  private readonly cellBuf = new Int32Array(1);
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

  constructor(private readonly sources: ObjectFeedSources, private readonly onError: (where: string, err: unknown) => void = () => {}) {}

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
      tracked: this.recs.size + (self ? 1 : 0), held, drawn: this.drawnN, refused: this.refusedNow,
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
   * One frame, BEFORE acgl2's `beginFrame`: create what is new, rebuild what changed its look, pose what is drawn, take out what is gone. A fault in one
   * object takes that object out of acgl2 and leaves it on three (retried later); it never stops the others.
   */
  update(frameNo: number, knobs: Acgl2ObjectKnobs): void {
    this.drawnN = 0;
    this.dressesNow = 0; this.refusedNow = 0; this.copiesNow = 0; this.copiesRefusedNow = 0; this.declinedNow.fill(0);
    this.frame = frameNo;
    this.knobs = knobs;
    if (!this.target) return;
    if (knobs.off) { this.release(); return; }
    this.gen++;
    this.sources.objects().forEach(this.visit);
    this.recs.forEach(this.dropStale);
    this.visitSelf(knobs);
  }

  /**
   * Whether the last `update` filed and posed the object whose root is `root` (not the local player). Reads the stamp the pose wrote on the root, so it costs no map lookup; the object
   * census (tools/acgl2-object-census) reads the same stamp from the page to judge "drawn by acgl2".
   */
  drewRoot(root: THREE.Object3D): boolean {
    return this.target !== null && (root as DrawnStamped)[DRAWN_FRAME] === this.frame;
  }

  // ---- the walk ------------------------------------------------------------------------------------------------------------------

  private readonly visit = (obj: FeedObject, guid: number): void => {
    try {
      const mesh = obj.mesh;
      // A carried or wielded item is drawn as its holder's copy; an object with no parts has nothing to draw. Neither is stamped: a record it had goes.
      if (!mesh || obj.wielderId) return;
      const rec = this.recs.get(guid);
      if (rec) rec.gen = this.gen;
      this.visitOne(obj, guid, mesh, rec);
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
    const mesh = p !== null ? p.obj.mesh : null;
    const rec = this.selfRec;
    if (p === null || !mesh) {
      if (rec) { this.teardown(rec); this.selfRec = null; }
      return;
    }
    try {
      this.visitOne(p.obj, p.guid, mesh, rec ?? undefined, true);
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

  private visitOne(obj: FeedObject, guid: number, mesh: THREE.Object3D, rec0: ObjRec | undefined, self = false): void {
    let rec = rec0;
    const t = this.target!;
    if (rec && rec.h >= 0 && this.changed(rec, obj, mesh)) { this.teardown(rec); rec = undefined; if (self) this.selfRec = null; else this.recs.delete(guid); }
    const kind = kindOf(obj);
    const rc = (self ? this.player!.record : obj.record)!;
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
      if (rec) { rec.gen = this.gen; this.unfile(rec); }
      return;
    }
    if (!rec) {
      rec = new ObjRec(); rec.gen = this.gen;
      if (self) { rec.self = true; rec.selfGuid = guid; this.selfRec = rec; } else this.recs.set(guid, rec);
    }
    if (rec.h < 0) {
      if (this.frame < rec.retryAt) { this.refusedNow++; this.decline(FeedWhy.Backoff, guid); return; }
      if (this.dressesNow >= this.dressCap() && recoloured(obj) && !(self || kind !== 'item')) { this.refusedNow++; this.decline(FeedWhy.DressCap, guid); return; } // an item: later frames (the cap is per frame, not a backoff); a character is created undressed instead
      if (!this.build(t, rec, obj, mesh, kind, rc)) { this.refusedNow++; this.decline(FeedWhy.CreateRefused, guid); return; }
    }
    if (rec.partial && this.frame >= rec.redressAt && this.dressesNow < this.dressCap()) {
      if (this.dress(t, rec.h, obj) === DRESS_FULL) rec.partial = false;
      else { rec.redressAt = this.frame + rec.redressDelay; rec.redressDelay = nextRetryDelay(rec.redressDelay, true, ++rec.redressFails); }
    }
    if (rec.kind !== kind) this.recharacter(t, rec, kind); // the same layer object, a new kind: the caster rule follows
    // The held copies first. An ITEM is drawn only when every copy on it is (hiding a part hides the copy under it, and three is the fallback); a character is always drawn:
    // a copy acgl2 does not take (no desc for the item, a refused attach) is left out, never the creature or player holding it.
    const complete = this.syncCopies(t, rec, obj, mesh);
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
    if (ps !== rec.physicsState) { rec.physicsState = ps; t.setPhysicsState(rec.h, ps); }
    const sc = scaleOf(rc.objScale);
    if (sc !== rec.scale) { if (!t.setScale(rec.h, sc)) { this.decline(FeedWhy.NotFiled, guid); this.unfile(rec); return; } rec.scale = sc; }
    this.writeEntry(rc);
    const ok = t.setPose(rec.h, this.entry, self ? this.player!.frames : this.sources.frames(guid), nCells > 0 ? this.cellBuf : null, nCells);
    if (!ok || !t.isFiled(rec.h)) { this.decline(FeedWhy.NotFiled, guid); this.unfile(rec); return; }
    this.syncMaterial(t, rec.h, rec.mat, obj.lightLevels, rc.viewerFadeQ, this.partScratch, mixed, null, rc);
    rec.posed = true;
    (mesh as DrawnStamped)[DRAWN_FRAME] = this.frame;
    this.drawnN++;
    if (this.whyByGuid !== null) this.whyByGuid.set(guid, FeedWhy.Drawn);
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
  private partOf(rec: ObjRec | undefined, rc: ObjectRecord, out: Float64Array): boolean {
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

  /** A held copy's node with no `part_N` child (the copy is still three's until C1b-1): its fade is the root's own live translucency (`TRANSLUCENCY_KEY`, the server's value with the floor applied) or, before the host wrote one, the server's. Left in `out` like `partStateOf` does. */
  private bareFade(obj: Pick<FeedObject, 'translucency'>, node: THREE.Object3D, out: Float64Array): void {
    const live = node.userData[TRANSLUCENCY_KEY];
    const v = typeof live === 'number' ? live : (obj.translucency ?? 0);
    const tt = v > 0 ? (v > 1 ? 1 : v) : 0;
    out[0] = tt; out[2] = Math.round(tt * 1e6);
  }

  /**
   * `partStateOf` for the node `mesh`, from the memo while its watch is clean. `memo` null (the object has no layer record yet) or the knob off: the walk, as before.
   * The answer and what it leaves in `out` are the same either way.
   */
  private partState(mesh: THREE.Object3D, memo: PartMemo | null, out: Float64Array): boolean {
    if (memo === null || this.knobs.partWatch === false) return partStateOf(mesh, out);
    const w = this.memoStruct(memo, mesh);
    if (w.state) { memo.skip = partStateOfList(memo.parts, memo.out); w.state = false; }
    if (memo.skip) return true;
    const m = memo.out;
    out[0] = m[0]; out[1] = m[1]; out[2] = m[2];
    return false;
  }

  /** Bring the memo's lists in line with the node's structure (does nothing while the watch's `struct` is clear). A rebuilt list also stales the answer. */
  private memoStruct(memo: PartMemo, node: THREE.Object3D): PartWatch {
    let w = memo.watch;
    if (w === null || w.owner !== node) { if (w !== null) w.dispose(); w = memo.watch = watchPartState(node); }
    if (w.struct) {
      const parts = memo.parts, wielded = memo.wielded;
      parts.length = 0; wielded.length = 0;
      const kids = node.children;
      for (let p = 0; p < kids.length; p++) {
        const part = kids[p];
        if (!part.name.startsWith(PART_PREFIX)) continue;
        parts.push(part);
        const sub = part.children;
        for (let k = 0; k < sub.length; k++) if (sub[k].name.startsWith(WIELDED_PREFIX)) wielded.push(sub[k]);
      }
      w.listen();
      w.struct = false; w.state = true;
    }
    return w;
  }

  private dropMemo(memo: PartMemo): void {
    const w = memo.watch;
    if (w !== null) { w.dispose(); memo.watch = null; }
    memo.parts.length = 0; memo.wielded.length = 0;
  }

  /**
   * Make the layer's material state equal the host's for one object (A4.7): the selection levels by reference, the whole-object fade by value (`parts[0]`
   * was left by this frame's `wants` or `heldEligible`, combined with the camera's viewer fade on the root as three draws it: the two alphas multiply). Writes only on a change.
   */
  private syncMaterial(t: Acgl2ObjectTarget, h: number, mat: MatState, levels: LightingLevels | undefined, fadeQ: number, parts: Float64Array, mixed: boolean, partsNode: THREE.Object3D | null, rc: ObjectRecord | null): void {
    const lv = levels ?? null;
    // Parts that agree again: the whole-object writes below overwrite every part's translucency, luminosity and diffuse (the per-part ones included).
    if (!mixed && mat.pm !== null) { mat.pm = null; mat.lit = STALE_LIT; mat.t = NaN; mat.qp = -1; }
    if (lv !== mat.lit) {
      mat.lit = lv;
      if (lv) { t.setLuminosity(h, -1, lv.luminosity); t.setDiffuse(h, -1, lv.diffuse); }
      else { t.setLuminosity(h, -1, -1); t.setDiffuse(h, -1, 1); }
      if (mat.pm !== null) { mat.pm.l.fill(NaN); mat.pm.d.fill(NaN); } // the whole-object write replaced every part's value
    }
    if (mixed) { if (rc !== null) this.syncPartsOf(t, h, mat, lv, fadeQ, rc); else this.syncParts(t, h, mat, lv, fadeQ, partsNode!); }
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
      const undrawn = rc.partHidden[idx] !== 0 || rc.undrawnKids[idx] !== 0;
      const pt = undrawn ? 1 : rc.translucencyQ[idx] / 1e6;
      const tt = tv > 0 ? 1 - (1 - pt) * (1 - tv) : pt;
      if (tt !== pm.t[idx]) { pm.t[idx] = tt; t.setTranslucency(h, idx, tt); }
      let lum = lv ? lv.luminosity : -1, dif = lv ? lv.diffuse : 1;
      const sl = rc.luminous[idx], sd = rc.diffuse[idx];
      if (sl === sl) lum = sl; // NaN: no script value
      if (sd === sd) dif = sd;
      if (lum !== pm.l[idx]) { pm.l[idx] = lum; t.setLuminosity(h, idx, lum); }
      if (dif !== pm.d[idx]) { pm.d[idx] = dif; t.setDiffuse(h, idx, dif); }
    }
  }

  /**
   * An object whose parts differ (a part with no draw, parts at different translucencies, script luminosity / diffusion on a part): every `part_N` child of `node`
   * is written to the layer by its Setup part index, only when the value changed. A part's translucency is 1 when it is hidden or has an undrawn mesh, else its
   * own, combined with the root's viewer fade the way `fadeOf` does; its luminosity / diffuse are the script's, else the selection's. Retail:
   * `CPhysicsPart::SetTranslucency @ 0050e670` (draw_state bit 1 at 1), `SetLuminosity @ 0050e5f0`, `SetLighting @ 0050e400`, all per CPhysicsPart.
   */
  private syncParts(t: Acgl2ObjectTarget, h: number, mat: MatState, lv: LightingLevels | null, fadeQ: number, node: THREE.Object3D): void {
    let pm = mat.pm;
    if (pm === null) { pm = mat.pm = new PartMix(); mat.t = NaN; mat.qp = -1; } // a first mixed frame: the layer holds the whole-object values, so every part is written
    const tv = fadeQ / 1e6;
    const kids = node.children;
    for (let i = 0; i < kids.length; i++) {
      const part = kids[i];
      if (!part.name.startsWith(PART_PREFIX)) continue;
      const idx = partIndexOf(part.name);
      if (idx < 0) continue;
      pm.fit(idx);
      const ud = part.userData;
      let undrawn = ud[PART_HIDDEN_KEY] === true;
      if (!undrawn) { const sub = part.children; for (let k = 0; k < sub.length; k++) if (sub[k].userData[PART_UNDRAWN_KEY] === true) { undrawn = true; break; } }
      let pt = 1;
      if (!undrawn) { const q = ud[PART_TRANSLUCENCY_Q_KEY]; pt = typeof q === 'number' ? q / 1e6 : 0; }
      const tt = tv > 0 ? 1 - (1 - pt) * (1 - tv) : pt;
      if (tt !== pm.t[idx]) { pm.t[idx] = tt; t.setTranslucency(h, idx, tt); }
      let lum = lv ? lv.luminosity : -1, dif = lv ? lv.diffuse : 1;
      const sm = ud[PART_SCRIPT_MATERIAL_KEY] as PartScriptMaterial | undefined;
      if (sm !== undefined) { if (typeof sm.luminous === 'number') lum = sm.luminous; if (typeof sm.diffuse === 'number') dif = sm.diffuse; }
      if (lum !== pm.l[idx]) { pm.l[idx] = lum; t.setLuminosity(h, idx, lum); }
      if (dif !== pm.d[idx]) { pm.d[idx] = dif; t.setDiffuse(h, idx, dif); }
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

  private changed(rec: ObjRec, obj: FeedObject, mesh: THREE.Object3D): boolean {
    return rec.mesh !== mesh || rec.setupId !== obj.setupId || rec.placement !== obj.placement
      || rec.basePalette !== obj.basePalette || rec.subPalettes !== obj.subPalettes
      || rec.textureChanges !== obj.textureChanges || rec.animPartChanges !== obj.animPartChanges;
  }

  // ---- create / remove -----------------------------------------------------------------------------------------------------------

  private build(t: Acgl2ObjectTarget, rec: ObjRec, obj: FeedObject, mesh: THREE.Object3D, kind: ObjectKind, rc: ObjectRecord): boolean {
    let h = -1;
    this.creates++;
    try {
      h = t.create({ setupId: obj.setupId, objScale: rc.objScale, placement: obj.placement, desc: obj, physicsState: stateOf(obj), noDegrade: rc.noDegrade });
    } catch (err) { this.faults++; this.onError('create', err); }
    const character = rec.self || kind !== 'item';
    if (h < 0) { this.refuse(rec, character, obj.setupId); return false; }
    this.createTaken(obj.setupId);
    // A character over the dress cap is created UNDRESSED and drawn (zero missing characters); the redress below dresses it on a later frame, under the cap.
    const deferDress = character && recoloured(obj) && this.canDress(this.knobs) && this.dressesNow >= this.dressCap();
    let dressed = deferDress ? DRESS_PARTIAL : this.dress(t, h, obj);
    if (character && dressed === DRESS_FAILED) dressed = DRESS_PARTIAL; // a refused dress (or a thrown one) leaves the model in its own colours: drawn, and dressed again on the backoff
    // A character is drawn partly dressed rather than absent (zero missing creatures and players, in every frame): the surfaces the layer refused show the model's own, and it is dressed again below.
    if (dressed !== DRESS_FULL && !character) { this.removeFrom(t, h); this.refuse(rec, character, obj.setupId); return false; }
    rec.partial = dressed === DRESS_PARTIAL; rec.redressAt = this.frame + (deferDress ? 0 : OBJECT_REFUSED_RETRY_FRAMES); rec.redressDelay = OBJECT_REFUSED_RETRY_FRAMES; rec.redressFails = 0;
    this.guidOfHandle.set(h, obj.guid);
    rec.character = rec.self || kind !== 'item';
    this.markCharacter(t, h, rec.character);
    rec.physicsState = stateOf(obj); rec.h = h; rec.kind = kind; rec.mesh = mesh; rec.scale = scaleOf(rc.objScale); rec.cellVer = -1; rec.placement = obj.placement; rec.setupId = obj.setupId;
    rec.basePalette = obj.basePalette; rec.subPalettes = obj.subPalettes; rec.textureChanges = obj.textureChanges; rec.animPartChanges = obj.animPartChanges;
    rec.retryDelay = OBJECT_REFUSED_RETRY_FRAMES;
    rec.mat.lit = null; rec.mat.t = 0; rec.mat.qp = -1; rec.mat.qv = -1; rec.mat.pm = null; // a new layer object starts from the defaults
    return true;
  }

  /**
   * A create or dress the layer refused: asked again after the record's wait, which doubles up to the cap for the kind (a character's is the short one until
   * RETRY_STORM_AFTER refusals in a row). The layer answers -1 for a full band and for a Setup it can never draw alike; a refusal says something about the SETUP
   * only when another create succeeded within STORM_EVIDENCE_FRAMES (a full band refuses everything, so a whole crowd on one Setup would otherwise be slowed by one
   * bad second). `setupId` -1 is a fault: the record's own fault count escalates it instead.
   */
  private refuse(rec: ObjRec, character: boolean, setupId: number): void {
    let n = 0;
    if (setupId >= 0) {
      n = this.setupRefusals.get(setupId) ?? 0;
      rec.wantSetup = setupId;
      if (this.otherSetupTaken(setupId)) { n++; this.setupRefusals.set(setupId, n); }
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
    for (let i = 0; i < rec.held.length; i++) { if (rec.held[i].h >= 0) this.guidOfHandle.delete(rec.held[i].h); this.dropMemo(rec.held[i].memo); }
    this.dropMemo(rec.memo);
    rec.h = -1; rec.posed = false; rec.held.length = 0;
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

  /** Unfile the object (it draws nothing until its next pose) and let three keep its parts. */
  private unfile(rec: ObjRec): void {
    if (!rec.posed) return;
    rec.posed = false;
    const t = this.target;
    if (t && rec.h >= 0) { try { t.hide(rec.h); } catch (err) { this.faults++; this.onError('hide', err); this.fault(rec); } }
  }

  private forgetAll(): void {
    this.recs.forEach((rec) => { for (let i = 0; i < rec.held.length; i++) this.dropMemo(rec.held[i].memo); this.dropMemo(rec.memo); });
    const self = this.selfRec;
    if (self !== null) { for (let i = 0; i < self.held.length; i++) this.dropMemo(self.held[i].memo); this.dropMemo(self.memo); }
    this.recs.clear();
    this.setupRefusals.clear();
    this.takenAt.clear(); this.everTaken.clear();
    this.selfRec = null;
    this.player = null;
    this.guidOfHandle.clear();
    this.drawnN = 0;
  }

  // ---- held copies ---------------------------------------------------------------------------------------------------------------

  /**
   * Make acgl2's attachments equal the `wielded_*` copies hanging on the holder's parts. True when every copy is attached (so the holder may be drawn by
   * acgl2 without losing one), false when one is not (an item holder then stays on three; a character is drawn without that copy).
   */
  private syncCopies(t: Acgl2ObjectTarget, rec: ObjRec, holder: FeedObject, mesh: THREE.Object3D): boolean {
    const hiddenHolder = (stateOf(holder) & PhysicsState.Hidden) !== 0;
    const held = rec.held;
    for (let i = 0; i < held.length; i++) held[i].seen = false;
    let complete = true;
    if (this.knobs.partWatch !== false) {
      // The copies come from the memo's list (rebuilt when the node's structure changed), not from a walk of every part and its children.
      this.memoStruct(rec.memo, mesh);
      const list = rec.memo.wielded;
      for (let i = 0; i < list.length; i++) if (!this.syncCopy(t, rec, mesh, list[i], hiddenHolder)) complete = false;
    } else {
      const parts = mesh.children;
      for (let p = 0; p < parts.length; p++) {
        const part = parts[p];
        if (!part.name.startsWith(PART_PREFIX)) continue;
        const kids = part.children;
        for (let k = 0; k < kids.length; k++) {
          const node = kids[k];
          if (!node.name.startsWith(WIELDED_PREFIX)) continue;
          if (!this.syncCopy(t, rec, mesh, node, hiddenHolder)) complete = false;
        }
      }
    }
    for (let i = held.length - 1; i >= 0; i--) {
      const hr = held[i];
      if (hr.seen) continue;
      if (hr.h >= 0) this.removeFrom(t, hr.h);
      this.dropMemo(hr.memo);
      held.splice(i, 1);
    }
    return complete;
  }

  /** One `wielded_<n>` copy of the holder: false when it is not attached (the holder then stays on three), true otherwise (including a node that is no copy of anything). */
  private syncCopy(t: Acgl2ObjectTarget, rec: ObjRec, mesh: THREE.Object3D, node: THREE.Object3D, hiddenHolder: boolean): boolean {
    const held = rec.held;
    let hr: HeldRec | undefined;
    for (let i = 0; i < held.length; i++) if (held[i].node === node) { hr = held[i]; break; }
    if (!hr) {
      const guid = node.userData.wieldedGuid;
      if (typeof guid !== 'number') return true;
      hr = new HeldRec(node, guid); held.push(hr);
    }
    hr.seen = true;
    // `set_hidden @ 00514c60` gives the holder's children NoDraw: the copy leaves acgl2 (and stays under the holder's hidden-for-three part), the holder stays drawn.
    if (hiddenHolder) { if (hr.h >= 0) this.removeFrom(t, hr.h); hr.h = -1; hr.ok = false; hr.wasEligible = false; return true; }
    // Re-evaluated every frame: the selection, a fade, a light added to the copy and the knobs can all change after the attach.
    const item = rec.self ? this.player!.heldItem(hr.guid as number) : this.sources.objects().get(hr.guid as number);
    const eligible = this.heldEligible(item, node, hr.memo);
    if (eligible && hr.ok && (hr.dressedSub !== item!.subPalettes || hr.dressedTex !== item!.textureChanges) && (recoloured(item!) || hr.dressedRecoloured)) { if (hr.h >= 0) this.removeFrom(t, hr.h); hr.h = -1; hr.ok = false; hr.wasEligible = false; }
    // A first attempt and a retry whose backoff has run out are both an attach this frame, and both count against the dress cap.
    const due = eligible && (!hr.wasEligible || (hr.failed && this.frame >= hr.retryAt));
    if (due && this.dressesNow >= this.dressCap() && recoloured(item!)) { this.copiesRefusedNow++; return false; } // dressed on a later frame
    if (due) this.attachCopy(t, rec, hr, node, item!);
    else if (!eligible && hr.ok) { if (hr.h >= 0) this.removeFrom(t, hr.h); hr.h = -1; hr.ok = false; }
    hr.wasEligible = eligible;
    if (hr.ok && hr.partial && item && this.frame >= hr.redressAt && this.dressesNow < this.dressCap()) {
      if (this.dress(t, hr.h, item) === DRESS_FULL) hr.partial = false;
      else { hr.redressAt = this.frame + hr.redressDelay; hr.redressDelay = nextRetryDelay(hr.redressDelay, true, ++hr.redressFails); }
    }
    if (hr.ok && item) {
      const ps = stateOf(item); if (ps !== hr.physicsState) { hr.physicsState = ps; t.setPhysicsState(hr.h, ps); }
      // heldEligible left this frame's walk of the copy in heldScratch. The player's copies fade with the player (the viewer fade is on its root).
      this.syncMaterial(t, hr.h, hr.mat, item.lightLevels, rec.self ? this.player!.record.viewerFadeQ : 0, this.heldScratch, this.heldMixed, node, null);
    }
    if (hr.ok) { this.copiesNow++; return true; }
    this.copiesRefusedNow++;
    return false;
  }

  /** The dresses allowed per frame: `knobs.dressCap` (`?acgl2dresscap=N`, a frame with no three fallback asks for more) or DRESSES_PER_FRAME. */
  private dressCap(): number { const c = this.knobs.dressCap; return c !== undefined && c > 0 ? c : DRESSES_PER_FRAME; }

  /** Whether a recoloured object can go to acgl2: the kill switch is on its default, the appearance layer is there and the host can convert the ObjDesc. */
  private canDress(k: Acgl2ObjectKnobs): boolean { return k.recolour && this.dresser !== null && this.sources.appearanceOf !== undefined; }

  /**
   * Dress an object with its palette and texture changes: `DRESS_FAILED` when the layer refuses or throws (the caller removes the object), `DRESS_PARTIAL` when `set`
   * answered true but `complete(h)` is false (refused surfaces show the model's own: a character is kept and dressed again, anything else is removed), else `DRESS_FULL`.
   */
  private dress(t: Acgl2ObjectTarget, h: number, obj: FeedObject): number {
    void t;
    if (!recoloured(obj) || this.dresser === null || !this.sources.appearanceOf) return DRESS_FULL;
    try {
      const input = this.sources.appearanceOf(obj);
      if (input === null) return DRESS_FULL;
      this.dressesNow++;
      if (!this.dresser.set(h, input)) return DRESS_FAILED;
      return this.dresser.complete === undefined || this.dresser.complete(h) ? DRESS_FULL : DRESS_PARTIAL;
    } catch (err) { this.faults++; this.onError('appearance', err); return DRESS_FAILED; }
  }

  /** Whether acgl2 may draw this held copy as it is (otherwise the holder stays on three, which draws the copy under the holder's part). */
  private heldEligible(item: FeedObject | undefined, node: THREE.Object3D, memo: PartMemo): boolean {
    if (!item || this.knobs.skipHeld) return false;
    if (recoloured(item) && !this.canDress(this.knobs)) return false;
    const mixed = this.partState(node, memo, this.heldScratch);
    this.heldMixed = mixed;
    if (!mixed && this.heldScratch[1] === 0) this.bareFade(item, node, this.heldScratch); // a copy with no `part_N` child keeps the item's own translucency
    return true;
  }

  /** Create acgl2's copy of a held item and attach it. A refusal leaves `ok` false until the copy turns ineligible and eligible again (or its node is rebuilt). */
  private attachCopy(t: Acgl2ObjectTarget, rec: ObjRec, hr: HeldRec, node: THREE.Object3D, item: FeedObject): void {
    hr.ok = false;
    hr.physicsState = stateOf(item);
    hr.dressedSub = item.subPalettes; hr.dressedTex = item.textureChanges; hr.dressedRecoloured = recoloured(item);
    const loc = wieldedLocationOf(node.name);
    if (loc < 0) return;
    const placement = node.userData[WIELDED_PLACEMENT_KEY];
    const place = typeof placement === 'number' ? placement : undefined;
    let h = -1;
    this.creates++;
    try {
      h = t.create({ setupId: item.setupId, objScale: item.physics?.scale ?? 1, placement: place, desc: item, physicsState: stateOf(item) });
      if (h >= 0) {
        hr.h = h;
        this.guidOfHandle.set(h, hr.guid as number);
        hr.mat.lit = null; hr.mat.t = 0; hr.mat.qp = -1; hr.mat.qv = -1; hr.mat.pm = null;
        const dressed = this.dress(t, h, item);
        // The holder is a character in every frame that matters: a copy dressed in part is attached (and dressed again later), not left to take the holder with it.
        if ((dressed === DRESS_FULL || (dressed === DRESS_PARTIAL && rec.character)) && t.attach(rec.h, h, loc, place)) {
          hr.ok = true; this.markCharacter(t, h, rec.character);
          hr.partial = dressed === DRESS_PARTIAL; hr.redressAt = this.frame + OBJECT_REFUSED_RETRY_FRAMES; hr.redressDelay = OBJECT_REFUSED_RETRY_FRAMES; hr.redressFails = 0;
        }
      }
    } catch (err) { this.faults++; this.onError('attach', err); }
    if (!hr.ok && h >= 0) { this.removeFrom(t, h); hr.h = -1; }
    if (hr.ok) { hr.failed = false; hr.retryDelay = OBJECT_REFUSED_RETRY_FRAMES; hr.refusals = 0; }
    else { hr.failed = true; hr.retryAt = this.frame + hr.retryDelay; hr.refusals++; hr.retryDelay = nextRetryDelay(hr.retryDelay, rec.character, hr.refusals); }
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

/** The kind of a world object for the per-kind opt-out. */
export function kindOf(obj: Pick<FeedObject, 'itemType' | 'objectDescFlags'>): ObjectKind {
  if ((obj.objectDescFlags & ObjectDescriptionFlag.Player) !== 0) return 'player';
  if ((obj.itemType & ItemType.Creature) !== 0) return 'creature';
  return 'item';
}

/** Whether the object's look carries a palette or texture change (acgl2's A3.1 appearance layer draws those; until it lands they draw in their base colours). */
export function recoloured(obj: Pick<FeedObject, 'subPalettes' | 'textureChanges'>): boolean {
  // A base palette alone changes nothing: three builds a palette only when sub-palettes ride on it (ServerObjectManager.buildMesh).
  return (obj.subPalettes?.length ?? 0) > 0 || (obj.textureChanges?.length ?? 0) > 0;
}
