/**
 * Server objects (A3.2): the object-build layer over the dynamic band (A3.0). The host hands it what a CreateObject carries - the Setup, the
 * ObjScale, the placement the object poses at, the ObjDesc - and gets back a handle it poses per frame; held items (a wielded weapon, a shield, a
 * torch) are attached to a holder's holding location and follow its parts.
 *
 * ---- Contract --------------------------------------------------------------------------------------------------------------
 *   h = objects.create({ setupId, objScale?, placement?, desc? })
 *                         The object's parts are `@ac/world-geom` `resolveSetupParts` (C3.2) for the Setup at `placement` (a PLACEMENT key: the host's
 *                         rule, `serverObjectPlacement` in the renderer; default Resting) with the ObjDesc's AnimPartChanges as the replacement GfxObj of
 *                         each part. The record is built once per distinct (Setup, placement, changes) and shared (ModelLib.objectForParts); a part with
 *                         no geometry has no row. -1 when the Setup does not read, no part has geometry, or the band has no contiguous run.
 *   objects.setPose(h, entry, frames?, cells?, nCells?)
 *                         `world.dyn.setObjectPose` with ObjScale applied: `entry` is the object's world matrix WITHOUT its ObjScale (rotation and
 *                         translation, Y-up, block origin included); the layer multiplies the scale in, as three.js's `group.scale` does. Everything else
 *                         is as `setObjectPose`. Then every attached item is recomposed from the holder's part and posed in the same cells.
 *                         LIFETIME: `cells` is copied (a host may reuse one scratch array for every object). `frames` is NOT: the layer keeps the
 *                         reference, because `attach` and the recomposition of the holder's items read the holder part's frame from it, so it must be a
 *                         per-object array (`AnimationPlayer.getPartTransforms()` of that object is). The owner may rewrite it in place between two poses
 *                         (pose blend does), so the layer reads it only inside `setPose` / `attach` and keeps nothing derived from it. A host that animates
 *                         from a shared buffer must `setPose` again before it reuses it, or not `attach` meanwhile.
 *   objects.attach(holder, item, location, placement?)
 *                         `item` becomes a child of `holder` at the holder Setup's holding location `location` (the ParentLocation of the ParentEvent /
 *                         CreateObject). `placement` is the item's own placement frame (the ParentEvent's, `SetPlacementFrame`); omitted keeps the
 *                         placement it was created with. The item is posed with its holder from then on (it cannot be posed by `setPose`), and at once when
 *                         the holder is already posed. Retail parents a child to the creature, never to another child, so an attached item cannot hold items.
 *   objects.detach(item)  the item is its own object again: it draws nothing until `setPose` places it.
 *   objects.hide(h, leaveWorld?)
 *                         unfile the object and the items it holds; the next `setPose` of the holder brings them back. An attached item is hidden by detaching it.
 *                         The object's Setup lights STAY where the last pose put them (retail `CPhysicsObj::set_hidden @ 00514c60` and `set_nodraw @ 0050fca0` only flip the state bit and
 *                         the parts' no-draw, `CObjCell::hide_object @ 0052be30` only tells the voyeurs: nothing there touches the LIGHTLIST), unless `leaveWorld` is true
 *                         (`CPhysicsObj::leave_cell @ 00510f50` -> `CPartArray::RemoveLightsFromCell @ 00517ef0`: the object is in no cell, so its lights are in none).
 *   objects.remove(h)     free the object. The items it holds are removed with it: each is the holder's own COPY of the item (the world object of a
 *                         wielded item stays with the host), and retail destroys a holder's children with it. Removing an attached item detaches it first.
 *
 * ---- Held items ------------------------------------------------------------------------------------------------------------
 * The matrix of a held item is `@ac/world-geom` `heldItemMatrixInto` (C3.4): the holder part's world matrix (holder entry with ObjScale x the part's
 * current frame with its Setup scale) x the holding location frame x the item's own scale, with the scale chain divided back out (retail does not scale a
 * child by its holder; the host files the copy as a record on the holder, and `heldItemMatrixInto` does the cancelling). The chain scale is
 * `holder ObjScale x the part's Setup scale`, in AC axes. The item's parts are then `heldRoot x the item part's placement frame`, which is exactly what
 * the band composes for an object posed with `entry = heldRoot`.
 *
 * ---- Seam for appearance (A3.1) --------------------------------------------------------------------------------------------
 * Only AnimPartChanges are applied here. `desc` is kept whole (`descOf(h)`) and `onObjDesc(h, desc, rec)` is called after every create that carries
 * one: the palette and texture changes become a `SurfaceRemap` there (`world.dyn.setRemap(h, remap)`). Nothing here reads a texture or a palette.
 *
 * ---- Translucency and luminosity (A4.0) ------------------------------------------------------------------------------------
 *   objects.setTranslucency(h, part | -1, t)   part translucency; 1 = not drawn, above 0 = drawn with alpha x (1 - t) from the alpha list
 *   objects.setLuminosity(h, part | -1, v)     part luminosity (emissive); a surface with luminosity of its own wins
 *   objects.setUvVelocity(h, part | -1, u, v) part texture scroll: uv/s added to the part's surface UV times the frame time (A4.8, a TextureVelocity hook's velocity); 0, 0 clears it
 *   objects.setDiffuse(h, part | -1, d)        part diffuse 0..1 (A4.7, CMaterial::SetDiffuseSimple); scales the part's sun / light terms (not the ambient), 1 = the material's own
 * `part` is a Setup part index. Held items are separate objects: set theirs by handle. world/PartFade.ts has the retail rules with addresses.
 *
 * ---- Glow (DreamWeave elemental weapon light) ------------------------------------------------------------------------------
 *   objects.setGlow(h, def | null)   the object (a held item's copy, a missile in flight) carries ONE DreamWeave glow light: `def` = [x y z (the offset in the object's own
 *                         render axes, ObjScale applied like the entry matrix), r g b (0..1), intensity, range (metres)], or null to take it away. It is NOT a Setup light (no LightingOn,
 *                         no Static, no cell needed): it is the pre-acgl2 build's `lights/weaponLights.ts` glow (docs/acgl2-dropped-enhanced.md section 7). Its position follows the
 *                         object's pose, so a held item's follows the holder's part.
 *   objects.collectGlow(inPool | null, out, gain)
 *                         every posed glowing object's light into `out` (a LightList record: x y z r g b intensity falloff, ranked from the object's origin, intensity times `gain`,
 *                         falloff = range / the hardware range adjust, so the table's range is exactly `range`). `inPool` null: every one (the outdoor glow region reads them);
 *                         a pool: only those whose cell is in it (the cell program's dynamic lights, `collectLights`' own rule).
 *
 * ---- Not modelled ----------------------------------------------------------------------------------------------------------
 * CPhysicsObj::SetTranslucencyHierarchical (an item's translucency following its holder's), the host's translucency floor and Cloaked rule, An ObjDescEvent that changes the part set (remove and create again), a held item with animated parts of its own, an item held by an item.
 *
 * Allocation: `setPose` (with and without attached items) allocates nothing once the band's records are at their working size.
 */
import {
  PLACEMENT_RESTING, acFrameMatrixInto, eraLightColor, heldItemMatrixFromInto, lightColourRule, mul4Into, resolveSetupParts,
  type AcFrameVec3, type HeldHoldFrame, type ResolvedSetupPart, type SetupPartsSource,
} from '@ac/world-geom';
import type { DynamicParts, PoseFrame } from './DynamicParts.js';
import { PICK_RAY_FLOATS, PickResult, pickDynamic, type PickModels } from './Pick.js';
import type { ObjectRec } from './ModelLib.js';
import { CTOR_PHYSICS_STATE, LIGHT_FLOATS, PHYSICS_LIGHTING_ON, PHYSICS_STATIC, type LightList } from './ObjectLights.js';
import { HARDWARE_LIGHT_RANGE_ADJUST } from '../gl/Lights.js';

/** What a CreateObject / ObjDescEvent says about an object's look. Structural: `CreateObjectData` and the renderer's `ItemVisualDesc` are assignable. */
export interface ObjDesc {
  /** AnimPartChange: the Setup part index to its replacement GfxObj. Applied here. */
  readonly animPartChanges?: ReadonlyArray<{ readonly partIndex: number; readonly partId: number }>;
  /** TextureMapChange: carried for A3.1, not read here. */
  readonly textureChanges?: ReadonlyArray<{ readonly partIndex: number; readonly oldTexture: number; readonly newTexture: number }>;
  /** The base palette and the sub-palette overlays: carried for A3.1, not read here. */
  readonly basePalette?: number;
  readonly subPalettes?: ReadonlyArray<{ readonly paletteId: number; readonly offset: number; readonly length: number }>;
}

export interface ServerObjectInit {
  /** The Setup (0x02xxxxxx); a bare GfxObj (0x01xxxxxx) draws as one part with no holding locations and no part changes. */
  setupId: number;
  /** PhysicsDesc ObjScale; absent, zero or not finite = 1. */
  objScale?: number;
  /** The placement key the object's parts are built at (missing keys fall back to Default, as `placementFrameOf` does). Default Resting. */
  placement?: number;
  desc?: ObjDesc | null;
  /**
   * The server's PhysicsDesc state (A3.4), applied the way retail does (`ACCObjectMaint::CreateObject @ 00558870`): the lights are built under the constructor's state
   * (LightingOn set, Static clear, so DYNAMIC), then this state goes through `set_state @ 00514dd0`: LightingOn clear removes them, a Static bit set at creation does
   * NOT make them static (only a later LightingOn edge rebuilds them, see `setPhysicsState`). OMITTED = 0: the object carries no light, so a host that forgets to pass
   * the state gets no phantom lamp.
   */
  physicsState?: number;
  /**
   * The object never degrades (A5.4): every part draws its level-0 mesh whatever the distance. Retail does this for the LOCAL player only
   * (`CPhysicsPart::UpdateViewerDistance @ 0050e030` skips `get_degrade` when `physobj->id == player_iid`); the host decides which object that is. Default false.
   */
  noDegrade?: boolean;
  /**
   * The colour (r g b, 0..1) a WHITE Setup light takes (a spell projectile's glow takes its element's colour: DreamWeave `spellLightTint`); a coloured light keeps its own.
   * Read once, at create (the lights are built there). Absent or null: the dat colours.
   */
  lightTint?: readonly [number, number, number] | null;
}

/** What the layer needs of the model library (`ModelLib` implements it; tests give a hand-built one). */
export interface ServerObjectLib {
  setupOf(objId: number): SetupPartsSource | null;
  objectFor(objId: number, building: boolean): ObjectRec | null;
  objectForParts(objId: number, variantKey: string | null, parts: readonly ResolvedSetupPart[]): ObjectRec | null;
  /** The CPU geometry a pick tests (`ModelLib` has it); absent: `pick` finds nothing. */
  pickGeometryOf?(meshIndex: number): ReturnType<PickModels['pickGeometryOf']>;
}

/**
 * What the layer needs of the band it poses into: `DynamicParts` (the world's band) implements it, and so does a second viewport's band
 * (`Viewport`, A4.8), which reserves rows in the same part texture but writes them for its own camera instead of filing them in the world.
 */
export type ServerObjectBand = Pick<DynamicParts, 'cap' | 'addObject' | 'removeObject' | 'isLive' | 'hideObject' | 'setObjectPose' | 'setPartTranslucency' | 'setPartLuminosity' | 'setPartDiffuse' | 'setPartUvVelocity' | 'setObjectNoDegrade' | 'setObjectDoorwayExempt' | 'setObjectCharacter' | 'isFiled'> & { setObjectShadowAnchor?(h: number, holderH: number): boolean; poseReach?: DynamicParts['poseReach'] };

export interface ServerObjectStats {
  /** Live objects, and how many of them are attached to a holder. */
  objects: number;
  attached: number;
}

type HoldingLocation = { readonly partId: number; readonly frame: HeldHoldFrame };

class ServerObj {
  h = -1;
  setupId = 0;
  setup: SetupPartsSource | null = null;
  scale = 1;
  placement = PLACEMENT_RESTING;
  desc: ObjDesc | null = null;
  /** Every part of the Setup at its placement (indexed by Setup part index), including the ones with no geometry. */
  resolved: ResolvedSetupPart[] = [];
  rec!: ObjectRec;
  /** The object's world matrix with its ObjScale applied, as last posed (a held item's: the held root). */
  readonly entryS = new Float64Array(16);
  posed = false;
  /** The caller's `frames` of the last pose, by reference (see the header: it must stay valid until the next `setPose`). */
  lastFrames: ArrayLike<PoseFrame | null | undefined> | null = null;
  /** The env cell ids of the last pose, COPIED (`id | 0`) into a buffer this object owns, so a host that reuses one scratch array across objects cannot move the items. */
  lastCells: Int32Array | null = null;
  lastN = 0;
  holder: ServerObj | null = null;
  hold: HoldingLocation | null = null;
  holdKey = 0;
  /** An attached item's own placement frames when the ParentEvent named one (else null: the record's). */
  restFrames: ArrayLike<PoseFrame> | null = null;
  readonly held: ServerObj[] = [];
  /** The object is marked never-degrading (the local player): the outdoor doorway cull leaves it and what it holds alone (`exemptNow`). */
  noDegrade = false;
  /** The Setup's LightInfo (A3.4) as `LIGHT_FLOATS` records [offset x y z in render axes, r g b, intensity, falloff], or null for none. */
  lightDefs: Float64Array | null = null;
  physicsState = CTOR_PHYSICS_STATE;
  /** The Static bit as `CPartArray::InitLights` sampled it when the lights were built (retail keeps it until the next build). */
  lightsStatic = false;
  /**
   * The object's lights stand where the last pose put them (A3.4, C1b-3f-4). Set by a successful pose, kept by `hide` (retail set_hidden / set_nodraw leave the LIGHTLIST in its cell),
   * cleared by `hide(h, true)`, `detach`, a failed pose and `remove`. `posed` is the DRAW state (filed in a cell list); this is the WORLD state (in a cell).
   */
  lightsAt = false;
  /**
   * Whether the object's parts are drawn when it is posed (`setDrawn`, default true). An undrawn object is still composed into the world and its cells: its Setup lights follow its
   * frame and reach the pool (retail NoDraw / a hidden parent's children, `set_nodraw @ 0050fca0`, `set_parent @ 00515a90`: no-draw bits, the object stays in its cell).
   */
  drawn = true;
  /** Index in `ServerObjects.lit` while the object has lights (LightingOn and a Setup with LightInfo), else -1. */
  litIdx = -1;
  /** The DreamWeave glow light (see the header, "Glow"): [x y z r g b intensity range], or null. Copied into storage the object owns. */
  glow: Float64Array | null = null;
  /** Index in `ServerObjects.glowing` while `glow` is set, else -1. */
  glowIdx = -1;
}

const NO_OBJ: ServerObj | null = null;

export class ServerObjects {
  /** A3.1's hook (see the header). Null by default. */
  onObjDesc: ((h: number, desc: ObjDesc, rec: ObjectRec) => void) | null = null;

  private readonly objs: Array<ServerObj | null>;
  private readonly setups = new Map<number, { setup: SetupPartsSource; refs: number }>();
  private nObjects = 0;
  private nAttached = 0;
  /** The objects that carry lights right now (LightingOn and a Setup with LightInfo), swap-removed. */
  private readonly lit: ServerObj[] = [];
  /** The objects that carry a DreamWeave glow light (`setGlow`), swap-removed. */
  private readonly glowing: ServerObj[] = [];
  // scratch, so a pose allocates nothing
  private readonly partLocal = new Float64Array(16);
  private readonly partWorld = new Float64Array(16);
  private readonly chain: { x: number; y: number; z: number } = { x: 1, y: 1, z: 1 };

  /**
   * `pickSource`: the world's `DynamicParts` when `dyn` is the world band (A5.3: `pick` walks its drawn rows). A viewport's objects (`Viewports.ts`, a
   * `ViewportBand`) pass none: they are never under the world's selection ray, and `pick` finds nothing for them.
   */
  constructor(private readonly dyn: ServerObjectBand, private readonly lib: ServerObjectLib, private readonly pickSource: DynamicParts | null = null) {
    this.objs = new Array<ServerObj | null>(dyn.cap).fill(NO_OBJ);
  }

  get stats(): ServerObjectStats { return { objects: this.nObjects, attached: this.nAttached }; }

  // ==================================================================================================================== build
  create(init: ServerObjectInit): number {
    const objId = init.setupId >>> 0;
    const placement = init.placement ?? PLACEMENT_RESTING;
    const desc = init.desc ?? null;
    let setup: SetupPartsSource | null = null;
    let resolved: ResolvedSetupPart[] = [];
    let rec: ObjectRec | null;
    if (((objId >>> 24) & 0xff) === 0x02) {
      setup = this.acquireSetup(objId);
      if (!setup) return -1;
      const changes = effectiveChanges(setup, desc);
      resolved = resolveSetupParts(setup, placement, { partChanges: changes ?? undefined });
      rec = this.lib.objectForParts(objId, variantKeyOf(placement, changes), resolved);
    } else {
      rec = this.lib.objectFor(objId, false);
    }
    const h = rec ? this.dyn.addObject(rec) : -1;
    if (!rec || h < 0) { if (setup) this.releaseSetup(objId); return -1; }
    const o = new ServerObj();
    o.h = h; o.setupId = objId; o.setup = setup; o.placement = placement; o.desc = desc; o.resolved = resolved; o.rec = rec;
    o.scale = init.objScale !== undefined && Number.isFinite(init.objScale) && init.objScale > 0 ? init.objScale : 1;
    o.lightDefs = setupLightDefs(setup, init.lightTint ?? null);
    // Retail order (ACCObjectMaint::CreateObject @ 00558870): makeObject builds the part array, and its lights, under the constructor's state (LightingOn set, Static
    // clear: CPartArray::SetSetupID @ 00519330 calls InitLights), THEN set_description applies the server's state through set_state @ 00514dd0. An object created with
    // no state is given none: it carries no light (the host that has the server's state passes it).
    this.objs[h % this.dyn.cap] = o;
    this.nObjects++;
    if (init.noDegrade === true) { this.dyn.setObjectNoDegrade(h, true); o.noDegrade = true; this.dyn.setObjectDoorwayExempt(h, true); }
    this.buildLights(o);
    this.applyState(o, init.physicsState !== undefined && Number.isFinite(init.physicsState) ? init.physicsState | 0 : 0);
    if (desc && this.onObjDesc) {
      try { this.onObjDesc(h, desc, rec); } catch (e) { this.remove(h); throw e; } // the caller never gets the handle: no orphan
    }
    return h;
  }

  /**
   * `CPhysicsObj::set_state` (A3.4): the new PhysicsState. Only a LightingOn edge changes the lights (cleared: gone; set: built, static when Static is set at that moment).
   * A change of the Static bit alone leaves them as they are, as in retail. False for a dead handle.
   */
  setPhysicsState(h: number, state: number): boolean {
    const o = this.lookup(h);
    if (o === null) return false;
    this.applyState(o, state | 0);
    return true;
  }

  /**
   * Mark the object a character (a creature, a player, or what one holds) or not: its parts' shadow-caster bits are recomputed (a character casts into the near cascade whatever
   * its parts' size, M6 S1). `create` leaves it unmarked, so the host calls this after every create. False for a dead handle.
   */
  setObjectCharacter(h: number, on: boolean): boolean {
    return this.lookup(h) !== null && this.dyn.setObjectCharacter(h, on);
  }

  /** How many objects carry lights at the moment (tests, the host's diagnostics). */
  get litObjects(): number { return this.lit.length; }

  /** `CPhysicsObj::set_state @ 00514dd0`: only an EDGE of LightingOn (0x800) touches the lights: cleared destroys them, set rebuilds them (`InitLights` samples Static then). */
  private applyState(o: ServerObj, state: number): void {
    const edge = ((o.physicsState ^ state) & PHYSICS_LIGHTING_ON) !== 0;
    o.physicsState = state;
    if (!edge) return;
    if ((state & PHYSICS_LIGHTING_ON) === 0) { if (o.litIdx >= 0) this.dropLit(o); } else this.buildLights(o);
  }

  /** `CPartArray::InitLights @ 00518c00`: the object's Setup lights exist from now, static when the owner's Static bit is set NOW. */
  private buildLights(o: ServerObj): void {
    if (o.lightDefs === null) return;
    o.lightsStatic = (o.physicsState & PHYSICS_STATIC) !== 0;
    if (o.litIdx < 0) { o.litIdx = this.lit.length; this.lit.push(o); }
  }

  private dropLit(o: ServerObj): void {
    const i = o.litIdx, last = this.lit.pop()!;
    if (last !== o) { this.lit[i] = last; last.litIdx = i; }
    o.litIdx = -1;
  }

  /**
   * Add every light of every POSED, light-carrying object whose env cell is in the pool (`inPool`) to `statics` or `dynamics` (A3.4). A light sits at the object frame
   * moved by the LightInfo offset: the object's ObjScale does not enter (retail `Frame::combine` of the object's frame and the offset), its rotation does. It is ranked
   * from the object's origin. An unposed, removed or left-the-world object adds nothing; a hidden one (`hide`) keeps its lights; an object with no env cell (outdoors) adds nothing, as in retail, where only the
   * visible env cells feed the world light lists. A held item is in its holder's cells. Allocation free once the lists have grown.
   */
  collectLights(inPool: { hasAt(ids: ArrayLike<number>, i: number): boolean }, statics: LightList, dynamics: LightList): void {
    const lit = this.lit;
    for (let n = 0; n < lit.length; n++) {
      const o = lit[n];
      const src = o.holder !== null ? o.holder : o;
      if (!o.lightsAt || !src.lightsAt) continue; // in no cell now (never posed, left the world); a HIDDEN object is still in its cell
      const cells = src.lastCells;
      let inCell = false;
      if (cells !== null) for (let k = 0; k < src.lastN; k++) if (inPool.hasAt(cells, k)) { inCell = true; break; }
      if (!inCell) continue;
      const defs = o.lightDefs!, e = o.entryS, inv = 1 / o.scale;
      const list = o.lightsStatic ? statics : dynamics;
      for (let d = 0; d + LIGHT_FLOATS <= defs.length; d += LIGHT_FLOATS) {
        const ox = defs[d] * inv, oy = defs[d + 1] * inv, oz = defs[d + 2] * inv; // entryS carries the ObjScale: divide it back out of the offset
        const i = list.next(), dd = list.data, rk = list.rank, q = i * LIGHT_FLOATS, p = i * 3;
        dd[q] = e[0] * ox + e[4] * oy + e[8] * oz + e[12]; dd[q + 1] = e[1] * ox + e[5] * oy + e[9] * oz + e[13]; dd[q + 2] = e[2] * ox + e[6] * oy + e[10] * oz + e[14];
        dd[q + 3] = defs[d + 3]; dd[q + 4] = defs[d + 4]; dd[q + 5] = defs[d + 5]; dd[q + 6] = defs[d + 6]; dd[q + 7] = defs[d + 7];
        rk[p] = e[12]; rk[p + 1] = e[13]; rk[p + 2] = e[14];
      }
    }
  }

  /** How many objects carry a glow light at the moment (tests, the host's diagnostics). */
  get glowObjects(): number { return this.glowing.length; }

  /**
   * Give the object a DreamWeave glow light, or take it away (null). `def` is [x y z r g b intensity range] (see the header, "Glow"); it is copied. A def whose range or intensity is
   * not above 0, or that has a non-finite number, is the same as null. False for a dead handle. Allocation: the object's own 8-float store is made on its first glow.
   */
  setGlow(h: number, def: ArrayLike<number> | null): boolean {
    const o = this.lookup(h);
    if (o === null) return false;
    let ok = def !== null && def.length >= 8 && def[6] > 0 && def[7] > 0;
    if (ok) for (let i = 0; i < 8; i++) if (!Number.isFinite(def![i])) { ok = false; break; }
    if (!ok) { if (o.glowIdx >= 0) this.dropGlow(o); o.glow = null; return true; }
    const g = o.glow ?? (o.glow = new Float64Array(8));
    for (let i = 0; i < 8; i++) g[i] = def![i];
    if (o.glowIdx < 0) { o.glowIdx = this.glowing.length; this.glowing.push(o); }
    return true;
  }

  private dropGlow(o: ServerObj): void {
    const i = o.glowIdx, last = this.glowing.pop()!;
    if (last !== o) { this.glowing[i] = last; last.glowIdx = i; }
    o.glowIdx = -1;
  }

  /**
   * Add the glow light of every POSED glowing object to `out` (see the header, "Glow"). An object counts while it is in the world (`lightsAt`: posed by the last `setPose`, kept by `hide`,
   * cleared by `hide(h, true)`, `detach` and a failed pose) and so does its holder: a held item is where its holder is. `inPool` null takes them all; a pool takes only the ones with a
   * cell in it, exactly `collectLights`' test (an object outdoors has no cell and is not in any pool). The colour is the def's; the intensity is the def's times `gain`.
   * Allocation free once `out` has grown.
   */
  collectGlow(inPool: { hasAt(ids: ArrayLike<number>, i: number): boolean } | null, out: LightList, gain: number): void {
    const glowing = this.glowing;
    for (let n = 0; n < glowing.length; n++) {
      const o = glowing[n];
      const src = o.holder !== null ? o.holder : o;
      if (!o.lightsAt || !src.lightsAt) continue;
      if (inPool !== null) {
        const cells = src.lastCells;
        let inCell = false;
        if (cells !== null) for (let k = 0; k < src.lastN; k++) if (inPool.hasAt(cells, k)) { inCell = true; break; }
        if (!inCell) continue;
      }
      // The offset goes through the whole entry matrix, ObjScale included: the pre-acgl2 build applied it with the item mesh's world matrix (weaponLights.ts:168), which carried the item's scale.
      // (A Setup light is the other way round, `collectLights`: retail's LightInfo offset is not scaled.)
      const g = o.glow!, e = o.entryS;
      const ox = g[0], oy = g[1], oz = g[2];
      const i = out.next(), dd = out.data, rk = out.rank, q = i * LIGHT_FLOATS, p = i * 3;
      dd[q] = e[0] * ox + e[4] * oy + e[8] * oz + e[12]; dd[q + 1] = e[1] * ox + e[5] * oy + e[9] * oz + e[13]; dd[q + 2] = e[2] * ox + e[6] * oy + e[10] * oz + e[14];
      dd[q + 3] = g[3]; dd[q + 4] = g[4]; dd[q + 5] = g[5]; dd[q + 6] = g[6] * gain; dd[q + 7] = g[7] / HARDWARE_LIGHT_RANGE_ADJUST;
      rk[p] = e[12]; rk[p + 1] = e[13]; rk[p + 2] = e[14];
    }
  }

  isLive(h: number): boolean { return this.lookup(h) !== null; }

  /**
   * The object's ObjScale changed after create (the host rescales a holder live): the layer multiplies THIS scale into the pose and uses it as the holder's chain scale for
   * the items it holds, so they are re-posed correctly by the next `setPose`. A bad scale is 1, as at create. False for a dead handle.
   */
  setScale(h: number, objScale: number): boolean {
    const o = this.lookup(h);
    if (o === null) return false;
    o.scale = Number.isFinite(objScale) && objScale > 0 ? objScale : 1;
    return true;
  }

  /** Whether any part of the object is filed in a cell list now (`DynamicParts.isFiled`): false for a dead handle, an unposed or hidden object, one that touches nothing loaded. An attached item reports its own filing. */
  isFiled(h: number): boolean { return this.lookup(h) !== null && this.dyn.isFiled(h); }

  /**
   * The bounds a host may cull object `h` by before posing it: `out` = [radius, height], both the reach about its origin of every part and
   * held item drawn with `h`'s frames anywhere between `from` and `to`. False when it must be posed wherever it is: a dead handle, a band
   * that cannot tell the reach, or it or an item it holds has Setup lights or a glow (those light ground the camera may see).
   */
  offCameraBounds(h: number, from: ArrayLike<PoseFrame | null | undefined> | null, to: ArrayLike<PoseFrame | null | undefined> | null, out: Float64Array): boolean {
    const o = this.lookup(h);
    if (o === null || o.lightDefs !== null && o.lightDefs.length > 0 || o.glow !== null) return false;
    if (this.dyn.poseReach === undefined || !this.dyn.poseReach(o.h, from, to, out)) return false;
    const s = o.scale;
    // The shadow pass decides the whole object, held items included, by `objRad`: the bounds are never below it, so the host never skips
    // a body whose shadow the pass would draw. Kept here, before the held items' own reaches are read through `out`.
    const shadowRad = out[1];
    let reach = s * out[0];
    for (let k = 0; k < o.held.length; k++) {
      const it = o.held[k], hold = it.hold!;
      if (it.lightDefs !== null && it.lightDefs.length > 0 || it.glow !== null) return false;
      const part = o.resolved[hold.partId];
      if (part === undefined) continue; // `poseItem` hides it
      if (!this.dyn.poseReach(it.h, it.restFrames, it.restFrames, out)) return false;
      // `poseItem`'s composition: the holding part, then the hand offset and the item's scale, each divided by the holder's chain
      // (object scale x part scale) when that divides. The norms below hold that for any rotations, uniform scales or not.
      const ps = part.scale, px = ps ? ps.x : 1, py = ps ? ps.y : 1, pz = ps ? ps.z : 1;
      const cx = s * px, cy = s * py, cz = s * pz, cancel = !!(cx && cy && cz);
      const ix = cancel ? 1 / cx : 1, iy = cancel ? 1 / cy : 1, iz = cancel ? 1 / cz : 1;
      const parent = s * Math.max(Math.abs(px), Math.abs(py), Math.abs(pz));
      const hx = hold.frame.origin.x * ix, hy = hold.frame.origin.y * iy, hz = hold.frame.origin.z * iz;
      const a = from ? from[hold.partId] : null, b = to ? to[hold.partId] : null;
      const at = a ? a.origin : part.frame.origin, bt = b ? b.origin : part.frame.origin;
      const d2 = Math.max(at.x * at.x + at.y * at.y + at.z * at.z, bt.x * bt.x + bt.y * bt.y + bt.z * bt.z);
      const item = s * Math.sqrt(d2) + parent * (Math.sqrt(hx * hx + hy * hy + hz * hz) + it.scale * Math.max(Math.abs(ix), Math.abs(iy), Math.abs(iz)) * out[0]);
      if (item > reach) reach = item;
    }
    if (shadowRad > reach) reach = shadowRad;
    out[0] = reach;
    out[1] = reach;
    return true;
  }

  private readonly pickRay = new Float64Array(PICK_RAY_FLOATS);
  private readonly pickOut = new PickResult();
  /**
   * The nearest object under a ray among the parts the last `cull` drew, at the degrade level they were drawn at (A5.3, `world/Pick.ts`): `{ handle, part, distance }`
   * or null. `ray` is a world-space ray (the three.js `Ray` shape, unit direction; `near` / `far` bound the distance, far may be Infinity). A held item answers
   * with the ITEM's handle. The result object is reused by the next call (read it, do not keep it), so a pick allocates nothing. Only the world's objects (built with `pickSource`) can be picked; a viewport's find nothing. Needs a model library with
   * `pickGeometryOf`; without one nothing is found.
   */
  pick(ray: { origin: { x: number; y: number; z: number }; direction: { x: number; y: number; z: number }; near: number; far: number }): PickResult | null {
    const models = this.lib as Partial<PickModels>;
    if (this.pickSource === null || typeof models.pickGeometryOf !== 'function') return null;
    const r = this.pickRay, o = ray.origin, d = ray.direction;
    r[0] = o.x; r[1] = o.y; r[2] = o.z; r[3] = d.x; r[4] = d.y; r[5] = d.z; r[6] = ray.near; r[7] = ray.far;
    return pickDynamic(this.pickSource.world, models as PickModels, r, this.pickOut) ? this.pickOut : null;
  }

  /** The ObjDesc the object was created with (null: none), for A3.1. */
  descOf(h: number): ObjDesc | null { return this.lookup(h)?.desc ?? null; }

  /** The model record the object draws (its parts' chains and local frames), or null for a dead handle. */
  recOf(h: number): ObjectRec | null { return this.lookup(h)?.rec ?? null; }

  /** Every part of the object's Setup as resolved at create (indexed by Setup part index; includes parts with no geometry), or null for a dead handle. */
  resolvedOf(h: number): readonly ResolvedSetupPart[] | null { return this.lookup(h)?.resolved ?? null; }

  /** The holder of an attached item, or -1. */
  holderOf(h: number): number { return this.lookup(h)?.holder?.h ?? -1; }

  /** The handles attached to `h`, appended to `out`. */
  itemsOf(h: number, out: number[] = []): number[] {
    const o = this.lookup(h);
    if (o) for (let k = 0; k < o.held.length; k++) out.push(o.held[k].h);
    return out;
  }

  // ===================================================================================================================== pose
  /** Place and pose object `h`, then every item it holds. False for a dead handle or an attached item (its holder poses it). */
  setPose(h: number, entry: ArrayLike<number>, frames?: ArrayLike<PoseFrame | null | undefined> | null, cells?: ArrayLike<number> | null, nCells?: number): boolean {
    const o = this.lookup(h);
    if (o === null || o.holder !== null) return false;
    const e = o.entryS, s = o.scale;
    if (s === 1) for (let c = 0; c < 16; c++) e[c] = entry[c];
    else {
      for (let c = 0; c < 12; c++) e[c] = entry[c] * s; // entry x diag(s, s, s): the columns of the rotation scaled, as three's compose does
      e[12] = entry[12]; e[13] = entry[13]; e[14] = entry[14]; e[15] = entry[15];
    }
    o.lastFrames = frames ?? null;
    const nc = cells ? (nCells === undefined ? cells.length : Math.min(nCells, cells.length)) : 0;
    if (nc > 0) {
      let buf = o.lastCells;
      if (buf === null || buf.length < nc) { buf = new Int32Array(Math.max(4, 1 << (32 - Math.clz32(nc - 1)))); o.lastCells = buf; } // grows once, doubling
      for (let k = 0; k < nc; k++) buf[k] = cells![k] | 0;
    }
    o.lastN = nc;
    // An undrawn object (`setDrawn`) is composed and put in its cells, its parts are not filed: it is in the world (lights) when it has a cell.
    const ok = o.drawn ? this.dyn.setObjectPose(o.h, e, frames, nc > 0 ? o.lastCells : null, nc) : nc > 0;
    o.posed = ok && o.drawn; o.lightsAt = ok;
    // The draw / light-only choice is made HERE, not in a helper that calls `poseItem`: a deeper inline chain exhausts V8's inlining budget; the item is passed to `heldItemMatrixFromInto` (not its scale as a double), so nothing boxes whichever way the calls compile.
    // `lightsAt` is written by the callers, not in `poseItem`: a bigger poseItem is no longer inlined and its double argument (the item's scale) boxes, 16 B per held item per frame (tests/verify-acgl2-server-objects.ts, the allocation probe).
    if (ok) for (let k = 0; k < o.held.length; k++) { const it = o.held[k]; if (it.drawn && o.posed) this.poseItem(it); else this.lightItem(it); it.lightsAt = true; } // an item is in its holder's cell (set_parent @ 00515a90 -> change_cell)
    return ok;
  }

  /** Recompose and pose one attached item from its holder's current pose. */
  private poseItem(it: ServerObj): void {
    const holder = it.holder!, hold = it.hold!;
    const part = holder.resolved[hold.partId];
    if (part === undefined) { this.dyn.hideObject(it.h); it.posed = false; return; }
    const f = holder.lastFrames ? holder.lastFrames[hold.partId] : null;
    const frame = f ? f : part.frame;
    acFrameMatrixInto(this.partLocal, frame.origin, frame.orientation, part.scale);
    mul4Into(this.partWorld, holder.entryS, this.partLocal);
    const c = this.chain, ps = part.scale, hs = holder.scale;
    c.x = hs * (ps ? ps.x : 1); c.y = hs * (ps ? ps.y : 1); c.z = hs * (ps ? ps.z : 1);
    heldItemMatrixFromInto(it.entryS, this.partWorld, hold.frame, it, c as AcFrameVec3); // the item is passed, not its scale: a double argument boxes whenever this call is not inlined
    it.posed = this.dyn.setObjectPose(it.h, it.entryS, it.restFrames, holder.lastN > 0 ? holder.lastCells : null, holder.lastN);
  }

  /**
   * Recompose an attached item without filing its parts (it or its holder is undrawn): its Setup lights follow the holder's part. This is `poseItem` minus the draw, kept apart so
   * `poseItem` stays small enough to inline (tests/verify-acgl2-server-objects.ts, the allocation probe).
   */
  private lightItem(it: ServerObj): void {
    if (it.posed) this.dyn.hideObject(it.h);
    it.posed = false;
    const holder = it.holder!, hold = it.hold!;
    const part = holder.resolved[hold.partId];
    if (part === undefined) return;
    const f = holder.lastFrames ? holder.lastFrames[hold.partId] : null;
    const frame = f ? f : part.frame;
    acFrameMatrixInto(this.partLocal, frame.origin, frame.orientation, part.scale);
    mul4Into(this.partWorld, holder.entryS, this.partLocal);
    const c = this.chain, ps = part.scale, hs = holder.scale;
    c.x = hs * (ps ? ps.x : 1); c.y = hs * (ps ? ps.y : 1); c.z = hs * (ps ? ps.z : 1);
    heldItemMatrixFromInto(it.entryS, this.partWorld, hold.frame, it, c as AcFrameVec3); // the item is passed, not its scale: a double argument boxes whenever this call is not inlined
  }

  /** An item is drawn when it and its holder are; otherwise it is only composed (its lights). */
  private poseOrLight(it: ServerObj): void {
    if (it.drawn && it.holder!.posed) this.poseItem(it); else this.lightItem(it);
  }

  // ================================================================================================================ attachments
  attach(holderH: number, itemH: number, location: number, placement?: number): boolean {
    const holder = this.lookup(holderH), item = this.lookup(itemH);
    if (holder === null || item === null || holder === item || holder.holder !== null || item.held.length > 0) return false;
    const hold = holder.setup?.holdingLocations.get(location);
    if (!hold) return false;
    if (item.holder !== null) this.unlink(item); // set_parent takes the child off its previous holder
    item.holder = holder; item.hold = hold; item.holdKey = location;
    item.restFrames = placement === undefined || !item.setup ? null : resolveSetupParts(item.setup, placement).map((p) => p.frame);
    holder.held.push(item);
    this.nAttached++;
    this.dyn.setObjectShadowAnchor?.(item.h, holder.h); // the sun shadow decides the item with its holder (draw/ShadowCoverage.ts)
    this.syncDoorwayExempt(item);
    if (holder.lightsAt) this.poseOrLight(item); else { this.dyn.hideObject(item.h); item.posed = false; }
    item.lightsAt = holder.lightsAt; // in its holder's cell, drawn or not (a Hidden holder keeps its children in the cell)
    return true;
  }

  detach(itemH: number): boolean {
    const item = this.lookup(itemH);
    if (item === null || item.holder === null) return false;
    this.unlink(item);
    this.dyn.hideObject(item.h);
    item.posed = false; item.lightsAt = false;
    return true;
  }

  private unlink(item: ServerObj): void {
    const holder = item.holder!;
    const k = holder.held.indexOf(item);
    if (k >= 0) holder.held.splice(k, 1);
    item.holder = null; item.hold = null; item.restFrames = null;
    this.dyn.setObjectShadowAnchor?.(item.h, -1);
    this.nAttached--;
    this.syncDoorwayExempt(item);
  }

  /** Mark the object as never degrading, or clear it (A5.4; see `ServerObjectInit.noDegrade`). The degrade flag covers this object's own parts only; the doorway cull exemption also covers the items it holds. False for a dead handle. */
  setNoDegrade(h: number, on: boolean): boolean {
    const o = this.lookup(h);
    if (o === null || !this.dyn.setObjectNoDegrade(h, on)) return false;
    o.noDegrade = on;
    this.syncDoorwayExempt(o);
    for (let k = 0; k < o.held.length; k++) this.syncDoorwayExempt(o.held[k]);
    return true;
  }

  /** The doorway cull's exemption of an object: the object is never-degrading itself, or is held by one (fdf0e334 left the player's whole tree alone). */
  private syncDoorwayExempt(o: ServerObj): void {
    this.dyn.setObjectDoorwayExempt(o.h, o.noDegrade || (o.holder !== null && o.holder.noDegrade));
  }

  // ============================================================================================================ translucency (A4.0)
  /**
   * Part translucency 0..1 (retail CPhysicsPart::SetTranslucency @ 0050e670; world/PartFade.ts has the whole retail rule): `part` is a Setup part index
   * (what a PartTranslucency hook names), -1 = every part of THIS object (an item it holds is its own object, as in retail's non-hierarchical call).
   * 1 = the part is not drawn; above 0 it is drawn with alpha x (1 - t) from the alpha list, whatever its surface. The host applies the object floor
   * (`translucencyOriginal`, CPhysicsObj::SetTranslucencyInternal @ 0050f960) and the Cloaked rule before calling. False for a dead handle, an unknown
   * part or a NaN. Allocates nothing.
   */
  setTranslucency(h: number, part: number, value: number): boolean {
    return this.lookup(h) !== null && this.dyn.setPartTranslucency(h, part, value);
  }

  /** Part luminosity 0..1 (CPhysicsPart::SetLuminosity @ 0050e5f0), a negative value clears it. A surface with luminosity of its own wins. Addressing as `setTranslucency`. */
  setLuminosity(h: number, part: number, value: number): boolean {
    return this.lookup(h) !== null && this.dyn.setPartLuminosity(h, part, value);
  }

  /** Part diffuse 0..1 (A4.7: `CPhysicsPart::SetLighting @ 0050e400` -> `CMaterial::SetDiffuseSimple @ 00539750`), 1 = the material's own. Addressing as `setTranslucency`. */
  setDiffuse(h: number, part: number, value: number): boolean {
    return this.lookup(h) !== null && this.dyn.setPartDiffuse(h, part, value);
  }

  /**
   * Part texture scroll (A4.8): the UV velocity (uv units per second) a TextureVelocity / TextureVelocityPart hook gave the part (retail `CPhysics::AddGfxVelocity @ 00509b60`); the part's
   * subsets add velocity * the frame time to their surface UV. The host writes it once per hook (no per-frame call); (0, 0) clears it. Addressing as `setTranslucency`. False for a
   * dead handle, an unknown part or a non-finite value. Allocates nothing.
   */
  setUvVelocity(h: number, part: number, u: number, v: number): boolean {
    return this.lookup(h) !== null && this.dyn.setPartUvVelocity(h, part, u, v);
  }

  // ================================================================================================================== lifetime
  /**
   * Draw the object's parts when it is posed (the default) or not: an undrawn object is composed and put in its cells by `setPose` all the same, so its Setup lights follow its frame
   * (retail NoDraw / the children of a Hidden parent keep their lights: `set_nodraw @ 0050fca0`, `set_parent @ 00515a90`). An object that was drawn is unfiled at once. An attached item
   * has its own flag, and is drawn only while its holder is. False for a dead handle.
   */
  setDrawn(h: number, drawn: boolean): boolean {
    const o = this.lookup(h);
    if (o === null) return false;
    if (o.drawn === drawn) return true;
    o.drawn = drawn;
    if (!drawn && o.posed) { this.dyn.hideObject(o.h); o.posed = false; }
    return true;
  }

  hide(h: number, leaveWorld = false): boolean {
    const o = this.lookup(h);
    if (o === null || o.holder !== null) return false;
    this.dyn.hideObject(o.h); o.posed = false;
    if (leaveWorld) o.lightsAt = false;
    for (let k = 0; k < o.held.length; k++) { this.dyn.hideObject(o.held[k].h); o.held[k].posed = false; if (leaveWorld) o.held[k].lightsAt = false; }
    return true;
  }

  remove(h: number): boolean {
    const o = this.lookup(h);
    if (o === null) return false;
    if (o.holder !== null) this.unlink(o);
    while (o.held.length > 0) this.remove(o.held[o.held.length - 1].h);
    if (o.litIdx >= 0) this.dropLit(o);
    if (o.glowIdx >= 0) this.dropGlow(o);
    this.dyn.removeObject(o.h);
    this.objs[o.h % this.dyn.cap] = NO_OBJ;
    this.nObjects--;
    if (o.setup) this.releaseSetup(o.setupId);
    return true;
  }

  private lookup(h: number): ServerObj | null {
    const o = this.objs[h % this.dyn.cap];
    return o !== undefined && o !== null && o.h === h && this.dyn.isLive(h) ? o : null;
  }

  private acquireSetup(id: number): SetupPartsSource | null {
    const have = this.setups.get(id);
    if (have) { have.refs++; return have.setup; }
    const setup = this.lib.setupOf(id);
    if (!setup) return null;
    this.setups.set(id, { setup, refs: 1 });
    return setup;
  }

  private releaseSetup(id: number): void {
    const have = this.setups.get(id);
    if (have && --have.refs === 0) this.setups.delete(id);
  }
}

/**
 * The AnimPartChanges that change something: a known part index whose replacement GfxObj differs from the Setup's own. Null when none. A part named
 * twice takes its LAST change (the three.js path builds a Map in list order, and the recorded ACE session names a part twice), and only then is
 * a replacement equal to the Setup's own dropped.
 */
function effectiveChanges(setup: SetupPartsSource, desc: ObjDesc | null): Map<number, number> | null {
  const list = desc?.animPartChanges;
  if (!list || list.length === 0) return null;
  const last = new Map<number, number>();
  for (const c of list) last.set(c.partIndex, c.partId >>> 0);
  let out: Map<number, number> | null = null;
  for (const [idx, gfx] of last) {
    if (!(idx >= 0 && idx < setup.parts.length) || gfx === (setup.parts[idx] >>> 0)) continue;
    (out ??= new Map()).set(idx, gfx);
  }
  return out;
}

/** The record cache key of a (placement, changes) pair, or null for the shared Resting record. */
function variantKeyOf(placement: number, changes: Map<number, number> | null): string | null {
  if (placement === PLACEMENT_RESTING && changes === null) return null;
  const parts: string[] = [];
  if (changes) for (const idx of [...changes.keys()].sort((a, b) => a - b)) parts.push(`${idx}:${changes.get(idx)!.toString(16)}`);
  return `p${placement}|${parts.join(',')}`;
}

/** A Setup's LightInfo as `LIGHT_FLOATS` records [offset x, z, y (render axes), r, g, b (bytes / 255), intensity, falloff], or null when it has none (A3.4). */
function setupLightDefs(setup: SetupPartsSource | null, tint: readonly [number, number, number] | null): Float64Array | null {
  const map = setup?.lights;
  if (!map || map.size === 0) return null;
  const out = new Float64Array(map.size * LIGHT_FLOATS);
  let k = 0;
  for (const l of map.values()) {
    const o = l.viewerSpaceLocation.origin;
    out[k++] = o.x; out[k++] = o.z; out[k++] = o.y;
    // The era's light colour (`eraLightColor`: the bytes / 255, or white under 1999's intensity-only rule); a WHITE dat light takes the tint, under the colour rule only.
    if (tint !== null && (l.color & 0xffffff) === 0xffffff && lightColourRule.value === 'rgb') { out[k++] = tint[0]; out[k++] = tint[1]; out[k++] = tint[2]; }
    else { const c = eraLightColor(l.color); out[k++] = c[0]; out[k++] = c[1]; out[k++] = c[2]; }
    out[k++] = l.intensity; out[k++] = l.falloff;
  }
  return out;
}
