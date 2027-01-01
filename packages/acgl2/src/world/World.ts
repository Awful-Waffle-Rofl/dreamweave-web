/**
 * The world model: loaded landblocks, their parts filed into 24 m outdoor cells, and the per-frame cull / level pick / list fill.
 *
 * ---- Storage (no per-part objects anywhere in the frame path) -------------------------------------------------------------
 * Parts live column-wise in typed arrays (`PartStore`); a part's index IS its row in the PartMatrices texture. Cell filing is a
 * per-block 64-cell array of singly linked lists over node pools (`head[slot * 64 + cell]`, `nodePart`, `nodeNext`). A part is
 * filed into EVERY cell its bounding sphere touches (a sphere on a cell corner is in 4 cells), in every loaded block it reaches, so a
 * part that straddles a block edge is found from either side; a per-frame stamp makes it draw once.
 *
 * ---- Frame ---------------------------------------------------------------------------------------------------------------
 *   beginFrame(f): f64 frustum from view/proj -> for each loaded block: sphere test -> its 64 cells: sphere test -> each filed part:
 *   stamp, sphere test, retail's degrade level (selectDegradeLevel, same distance rules as the three.js SceneryInstancePool, deleted in C3-sc / C3-cl) ->
 *   the level mesh's batches become draw records in retail's order (the opaque and alpha lists: see "List order" below and ListFill.ts).
 *   Per-frame work allocates nothing once the lists have reached their working size (they double when a frame overflows them).
 *
 * ---- Not modelled (documented limitations, reported in the PR) -----------------------------------------------------------
 *   creatures, day/night. Billboard degrade modes ARE modelled for outdoor parts (below); an env-cell part's billboard level still draws unrotated.
 *   Env cells (M2) are FILED here (below) but `cull` does not draw them: the cell draw path is A2.5.
 *
 * ---- List order (A4.1) ---------------------------------------------------------------------------------------------------
 * `cull` only FINDS the visible parts; the draw order of clip and alpha surfaces is retail's, planned by `ListFill` over `@ac/world-geom`'s
 * `RetailDrawPlanner` (ring order of blocks and cells, per-cell CYpt sort, the flush points). See ListFill.ts and the README ("Retail list fill").
 */
import { BOUND_TIDY_FRAMES, CellBounds, boxOut } from './CellBounds.js';
import { MAX_BLOCKS } from '../gl/Capabilities.js';
import { writeAnchorRel } from '../anchorRel.js';
import type { GlStateCache } from '../gl/GlStateCache.js';
import { swayPhase, type PartMatrices } from '../gl/DataTextures.js';
import type { FrameUbos, FrameUboInput } from '../gl/Ubo.js';
import type { MeshArena, MeshRec } from '../gl/MeshArena.js';
import { REC_INTS, type PartClip } from '../draw/Executor.js';
import { PIPE_LAND, PIPE_PUNCH, PIPE_PUNCH_MARK } from '../draw/Pipelines.js';
import { ListFill } from './ListFill.js';
import { PUNCH_SIDE_STRIDE, placePunchPlanes, punchSideOpen } from './PunchSides.js';
import { CASTER_FAR, CasterCursor } from './PartCaster.js';
import { PART_BUILDING, PART_CELL, PART_CELL_MESH, PART_NO_DEGRADE, PART_SCENERY } from './PartFlags.js';
import { DETAIL_FADE_S, DETAIL_FADE_SEEN_S, DETAIL_FADE_STEPS } from './DetailFade.js';
import { PART_FADED, PART_UNDRAWN } from './PartFade.js';
import { LIGHT_SET_OBJECT_BASE } from '../gl/Lights.js';
import { cellBaseTerrainType, selectDegradeLevel, selectDegradeLevelBandedIn, degradeLevelDerived, MAX_CELL_2D_DEGRADE_DISTANCE, billboardRotationInto, isBillboardMode } from '@ac/world-geom';
import { chainHasBillboard, composeInto, decomposeInto } from './Billboard.js';

/** Slots of `World.fv`. */
const FV_CAM_X = 0, FV_CAM_Y = 1, FV_CAM_Z = 2, FV_DEG_MUL = 3, FV_OBJ_DIST2 = 4, FV_DEGRADE_DIST = 5, FV_RAW = 6, FV_TIME = 7;
/** The point detail decisions measure from: the distance anchor's character position, or the camera when the frame carries none (FV_VIEW_X = 8, then y, z). The camera slots above stay the camera (sort key, view geometry). */
const FV_VIEW_X = 8;

/** Degrade Distance when the host gives none (the retail default, Render::s_rDegradeDistance). */
export const DEFAULT_DEGRADE_DISTANCE = 50;
/** The per-frame stamp wraps here (well inside Int32 range). */
export const STAMP_LIMIT = 0x3fffffff;
/** Mesh-cache key bit of a reduced block built with far shading (blockLodKey stays far below 2^30). */
const FAR_SHADING_KEY = 0x40000000;

/** Terrain LOD meshes a call to the LOD pick may build for blocks that already draw a mesh (new blocks always build theirs). */
export const LOD_BUILDS_PER_FRAME = 2;
import { farLodBlock, farLodByDistance, blockLodKey, type BlockLod, type FarLodScheme } from '@ac/world-geom';
import { Frustum, sphereVisibleIn } from './Frustum.js';
import type { GrassBlockTerrain, GrassTerrainSource } from '../grass/contract.js';
import { BackdropClip } from './BackdropClip.js';
import { colLen, mul4 } from './Math4.js';
import { buildTerrainGeometry, remapLayers, CellLayerTexture, TerrainTextures, type BlockSource } from './Terrain.js';
import type { BatchTable, ChainRec, MeshEntry, ObjectRec } from './ModelLib.js';
import type { LayerTexMerge } from '@ac/world-geom';
import { DynamicParts, PART_DYNAMIC, type SurfaceRemap } from './DynamicParts.js';
import type { DoorwayJudge } from '@ac/world-geom';

export const CELL_SIZE = 24;
export const BLOCK_SIZE = 192;
const CELLS_PER_BLOCK = 64;
/** Vertical slack added to a cell's sphere: tall objects hang over a cell whose terrain is low. */
const OBJECT_HEIGHT_PAD = 128;
/** What the world needs from a model library (ModelLib, or a hand-built one in tests). */
export interface ModelStore {
  readonly batches: BatchTable;
  readonly meshes: ReadonlyArray<Pick<MeshEntry, 'batchStart' | 'batchEnd' | 'ordered' | 'cx' | 'cy' | 'cz' | 'radius' | 'triangles'> & Partial<Pick<MeshEntry, 'lx' | 'ly' | 'lz' | 'lradius' | 'bx0' | 'by0' | 'bz0' | 'bx1' | 'by1' | 'bz1'>>>;
  readonly chains: ReadonlyArray<ChainRec>;
  /** Context restore: re-add every mesh to the fresh arena and rewrite the batch rows' ranges in place. */
  rebuildArena?(arena: MeshArena): void;
  /** A part of `rec` went live / was freed (ModelLib counts them; a record nobody places is evictable). */
  retainObject?(rec: ObjectRec): void;
  releaseObject?(rec: ObjectRec): void;
  /** Free what no live part references any more (called after parts are freed). */
  collect?(): void;
  /** M6 S1: the part-level caster bits (`PartCaster.ts`) of a chain; `character` = a creature's or the player's part. Absent: nothing casts. */
  casterBits?(chain: number, character: boolean): number;
  /** M6: the caster class (PartCaster.ts SURF_*) of batch row `row`. Absent: nothing casts. */
  batchCaster?(row: number): number;
  /** V5: whether the object `rec` is vegetation (it has an alpha-tested leaf surface; ModelLib.isFoliage). Absent: nothing sways. */
  isFoliage?(rec: ObjectRec): boolean;
}

/** `cellMeshSetOf` before `setDrawnCellMeshSet` ran for the cell this frame. */
const CELL_MESH_SET_UNSET = -2;
export { PART_BUILDING, PART_SCENERY, PART_CELL, PART_CELL_MESH, PART_NO_DEGRADE } from './PartFlags.js';

/** What the world keeps per env cell: its block slot, the parts it OWNS (chained through `nextInBlock`) and every cell list those parts are filed in. */
interface CellEntry { slot: number; head: number; lists: number[]; /** The cell mesh part's bounding-sphere centre (world), for choosing the lights of the cell's objects. */ cx: number; cy: number; cz: number; /** The cell mesh part's 8 world bounding-box corners (x, y, z each), null until the part is added or when its mesh has no box: the doorway cull judges the structure by them. */ box: Float64Array | null; /** `earlyFrames` of the latest cull that drew this cell WITH the landscape (the indoor view's other buildings): see `cellDrawsWithLandscape`. */ earlyAt: number }

export interface WorldOptions {
  /** Part rows reserved for the dynamic band (rows 0..n-1 of the part-matrix texture; static parts start at n). 0 = no dynamic parts (the default here). */
  dynamicParts?: number;
}

export interface FrameInputLike {
  view: Float64Array;
  proj: Float32Array;
  cameraPos: Float64Array;
  /** The distance anchor's landblock [bx, by] (see FrameInput.anchorBlock): the terrain LOD rings centre on it. Absent: the camera's block. */
  anchorBlock?: Int32Array;
  /** The character's position [x, feet y, z] (see FrameInput.anchorChar): every detail decision (degrade level, billboard level, which point a distance is measured to) measures from it. Absent: from the camera. */
  anchorChar?: Float64Array;
  /** The host asks for per-pixel fog measured from the character (an Enhanced preset; see FrameInput.fogFromCharacter). Absent or false: retail's per-vertex fog from the eye. */
  fogFromCharacter?: boolean;
  env: {
    sunDir: Float32Array; sunColor: Float32Array; ambient: Float32Array; objectAmbientScale: number;
    fog: { color: Float32Array; near: number; far: number } | null;
  };
  degMul: number;
  /** Render.DegradeDistance (0..100 m, the user's Degrade Distance slider); 50 when omitted. */
  degradeDistance?: number;
  /** `Render::object_distance_2dsq` from the host's controller (see `FrameInput.objectDistance2dSq`); derived from `degMul` when omitted. */
  objectDistance2dSq?: number;
  outputSrgb: boolean;
  timeSec?: number;
  /** V4 (see FrameInput.detailFade): cross-fade a part's degrade-level switch. Needs `timeSec`. Off when omitted. */
  detailFade?: boolean;
  /** Terrain texture coordinates per 24 m cell (see FrameInput.landscapeTexScale); 1 when omitted. */
  landscapeTexScale?: number;
  /** Texture LOD bias for every colour sample (see FrameInput.mipBias); 0 when omitted. */
  mipBias?: number;
  /** The far-terrain LOD scheme (see FrameInput.farLodScheme); 'retail' when omitted. */
  farLodScheme?: FarLodScheme;
  /** Far shading (see FrameInput.farShading); off when omitted. */
  farShading?: boolean;
  /** The hemisphere ambient tint is on this frame (see FrameInput.hemi); off when omitted. */
  hemi?: boolean;
  /** The HDR light ceiling (see FrameInput.hdrCeiling); 1 when omitted. */
  hdrCeiling?: number;
  /** Multiple Pass Alpha (see FrameInput.multiPassAlpha, multiPassAlphaDepthFirst, multiPassAlphaDepthCut): the depth cut reaches the Frame block only while the effect is on and draws depth first. */
  multiPassAlpha?: boolean;
  multiPassAlphaDepthFirst?: boolean;
  multiPassAlphaDepthCut?: number;
  /** The grade is applied inline (see FrameInput.gradeInline). */
  gradeInline?: boolean;
  gradeWidth?: number;
  gradeHeight?: number;
  /** The vivid grade's parameters (see FrameInput.gradeParams). */
  gradeParams?: ArrayLike<number> | null;
}

export interface WorldStats {
  partsTested: number;
  partsDrawn: number;
  cullMs: number;
  blocksDrawn: number;
  cellsWalked: number;
  records: number;
  alphaRecords: number;
  /**
   * Missing-content census counters (this frame, reset in `cull`, allocation-free). `waterCellsDrawn`: water-typed terrain cells (base type 0x10-0x14, full-resolution
   * cells) of the blocks whose terrain record was listed; counted per block, not per cell frustum. `skyGradientDrawn`: 1 when `Acgl2.drawSky` drew the gradient sphere.
   * `envCellsDrawn`: env cells the cell walk visited. `envStaticsDrawn`: stab (non-structure) parts the cell walk found inside the frustum on their first visit; a stab the landscape walk visited first in the same frame is not counted.
   */
  waterCellsDrawn: number;
  skyGradientDrawn: number;
  envCellsDrawn: number;
  envStaticsDrawn: number;
  /**
   * The outdoor doorway cull (`setDoorway`): parts of cells it holds to the shown doorways that it was asked about, and those whose draw it skipped (a part filed in two
   * cells counts once per cell list). Reset in `cull`; both 0 while no doorway judge is set (an indoor view, a dungeon, the cull off).
   */
  doorwayTested: number;
  doorwayCulled: number;
  /** Caster records `drawShadowCasters` drew into the sun-shadow map this frame (0 on a frame that drew none: the shadow is off, or nothing is in the light box). */
  shadowCasters: number;
}

interface BlockTerrain {
  src: BlockSource;
  /** lod key (side * 16 + dir) -> mesh. */
  meshes: Map<number, { rec: MeshRec; words: Uint32Array; minY: number; maxY: number; side: number }>;
  current: { rec: MeshRec; side: number } | null;
  /** lod key of `current` (-1 = none). */
  curKey: number;
}

const ZERO16 = new Float64Array(16);
const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * Per-part light choice for the objects drawn in env cells (A3.4, retail `Render::minimize_object_lighting` @ 0054d480). `pick` gets the part's index (its world drawing sphere is `lcx/lcy/lcz/lrad`; a call with doubles for arguments allocates when it is not inlined) and
 * returns the light set it is drawn with: a set index (>= 0), -1 when no light reaches it, or PICK_NO_ROOM (the Lights block has no set left: the caller keeps the
 * cell's own set). Allocation free.
 */
export interface ObjectLightPicker { pick(part: number): number }
export const PICK_NO_ROOM = -2;

/** Water-typed (base type 0x10-0x14) cells of a block's 9x9 terrain words: the same corner order and base-type rule `LandblockMesh` uses. Allocation-free; runs once per attached block. */
export function countWaterCells(terrain: ArrayLike<number> | undefined): number {
  if (!terrain || terrain.length < 81) return 0;
  let n = 0;
  for (let col = 0; col < 8; col++) {
    for (let row = 0; row < 8; row++) {
      const t = cellBaseTerrainType((terrain[col * 9 + row] >> 2) & 0x1f, (terrain[(col + 1) * 9 + row] >> 2) & 0x1f, (terrain[(col + 1) * 9 + row + 1] >> 2) & 0x1f, (terrain[col * 9 + row + 1] >> 2) & 0x1f);
      if (t >= 0x10 && t <= 0x14) n++;
    }
  }
  return n;
}

export class World implements GrassTerrainSource {
  // ------------------------------------------------------------------------------------------------------ blocks
  readonly slotByKey = new Int16Array(65536).fill(-1);
  readonly blockKey = new Int32Array(MAX_BLOCKS).fill(-1);
  readonly blockOrigins = new Float64Array(MAX_BLOCKS * 3);
  readonly blockSide = new Float32Array(MAX_BLOCKS);
  readonly blockMinY = new Float32Array(MAX_BLOCKS);
  readonly blockMaxY = new Float32Array(MAX_BLOCKS);
  readonly blockHasTerrain = new Uint8Array(MAX_BLOCKS);
  /** Per block slot: its water-typed terrain cells (0..64), counted once when the terrain is attached. */
  private readonly blockWaterCells = new Uint8Array(MAX_BLOCKS);
  /** Highest slot in use + 1 (how many texels of the block-offset texture are live). */
  blockCount = 0;
  private readonly freeSlots: number[] = [];
  /** Passive grass (grass/): per slot, the 64 landcells (index cellX * 8 + cellY) that hold a building, and a counter bumped when terrain attaches or drops or those cells are set. */
  private readonly grassBuildingCells = new Uint8Array(MAX_BLOCKS * 64);
  private grassGen = 1;
  private readonly terrain: Array<BlockTerrain | null> = new Array(MAX_BLOCKS).fill(null);
  private readonly blockPartHead = new Int32Array(MAX_BLOCKS).fill(-1);

  // ---------------------------------------------------------------------------------------------------- part store
  private cap = 0;
  cx!: Float64Array; cy!: Float64Array; cz!: Float64Array;
  sx!: Float64Array; sy!: Float64Array; sz!: Float64Array;
  /** The part's retail DRAWING sphere in world space (centre, radius): what retail's per-object light choice tests (A3.4). */
  lcx!: Float64Array; lcy!: Float64Array; lcz!: Float64Array; lrad!: Float64Array;
  /** Set by the host of the lights (`Acgl2`): picks a light set per object part in the drawn cells. Null = every object of a cell takes its cell's set. */
  objectLights: ObjectLightPicker | null = null;
  ox!: Float64Array; oy!: Float64Array; oz!: Float64Array;
  /**
   * Per part row: the radius (m) of the sphere about the OBJECT origin (`ox`, `oy`, `oz`) that holds every part of the object the row belongs to; the same value on every row of one object, so the sun shadow can
   * decide a whole object at once (draw/ShadowCoverage.ts). 0 = unknown (a bare `addPart`): the part's own sphere stands in for the object.
   */
  objRad!: Float32Array;
  /** Per part row: the height (m) of the highest point of the object above its origin (the same on every row of one object); 0 = unknown, and the object's radius stands in. How far its shadow reaches along the light. */
  objH!: Float32Array;
  /**
   * Per part row: the row whose `ox`/`oy`/`oz`, `objRad` and `objH` decide this row's shadow (its own row unless it is a held item's, which takes its holder's first row: a creature and the weapon in its hand are
   * decided together, so the map's edge never keeps one and drops the other). Set by `DynamicParts.setObjectShadowAnchor`; every other row is its own.
   */
  objRow!: Int32Array;
  rad!: Float32Array; invScale!: Float32Array;
  chainOf!: Int32Array; blockOf!: Int32Array; stamp!: Int32Array; nextInBlock!: Int32Array; punchOf!: Int32Array;
  /** The owning object's id (Setup or GfxObj) per part, for diagnostics. */
  objOf!: Int32Array;
  flags!: Uint8Array; alive!: Uint8Array;
  /** Per part row: 1 = the outdoor doorway cull never judges it (the local player and what it holds; `DynamicParts.setObjectDoorwayExempt`). Cleared when a row is added. */
  doorExempt!: Uint8Array;
  /**
   * M6 S1: per part row, the shadow-caster bits (`PartCaster.ts`: CASTER_NEAR / CASTER_FAR / CASTER_CLIP), set when the row is made (and for a dynamic
   * row when its object is marked a character). Read by the `casters` query, which the sun shadow pass (`ShadowPass.build`) walks; with the shadow off nothing reads them.
   */
  casterFlags!: Uint8Array;
  /** Per part row: how many times the row was freed. A holder of a row (a particle emitter's parent) keeps the value it saw and compares: a freed row is reused by `freeParts.pop()`, so `alive` alone cannot tell the old part from its replacement. */
  partGen!: Uint32Array;
  private partTop = 0;
  /** Rows [0, dynCap) are the dynamic band; `dyn` manages them (null when the band is empty). */
  readonly dynCap: number;
  readonly dyn: DynamicParts | null;
  private freeParts: number[] = [];
  liveParts = 0;

  // ------------------------------------------------------------------------------------------------- cell filing
  private readonly head = new Int32Array(MAX_BLOCKS * CELLS_PER_BLOCK).fill(-1);
  private nodePart = new Int32Array(1 << 14);
  private nodeNext = new Int32Array(1 << 14);
  private nodeTop = 0;
  private freeNodes: number[] = [];
  nodeCount = 0;

  /** Real bounds of the grid lists (`cellBounds`, CellBounds.ts), null while off; the store is kept across a toggle. */
  private bounds: CellBounds | null = null;
  private boundsStore: CellBounds | null = null;
  /**
   * The host turns it on by default (`?cellbounds=0` off; it starts false here): the landscape walk skips a cell, or a whole block's cells, whose parts' own bounds are outside the
   * frustum. The draw lists are the same either way. Off keeps no bounds, so turning it on fits every loaded block's from its lists.
   */
  get cellBounds(): boolean { return this.bounds !== null; }
  set cellBounds(on: boolean) {
    if (on === (this.bounds !== null)) return;
    if (!on) { this.bounds = null; return; }
    const b = this.boundsStore ??= new CellBounds(MAX_BLOCKS);
    for (let a = 0; a < this.activeCount; a++) {
      const slot = this.activeSlots[a];
      b.clearBlock(slot);
      for (let h = slot * CELLS_PER_BLOCK, end = h + CELLS_PER_BLOCK; h < end; h++) for (let n = this.head[h]; n >= 0; n = this.nodeNext[n]) b.grow(h, this.nodePart[n], this.cx, this.cy, this.cz, this.rad);
    }
    this.bounds = b;
  }
  /** Part `i`, filed in grid list `h`, moved: widen that list's bounds (`DynamicParts` calls it for the lists a re-posed part stays in). */
  boundFiled(h: number, i: number): void { this.bounds?.grow(h, i, this.cx, this.cy, this.cz, this.rad); }
  /** The bounds of grid list `h` / of block `slot` as x0, y0, z0, x1, y1, z1 into `out` (tests). False while `cellBounds` is off. */
  cellBoundsOf(h: number, out: Float64Array): boolean { const b = this.bounds; if (b === null) return false; for (let k = 0; k < 6; k++) out[k] = b.cell[h * 6 + k]; return true; }
  blockBoundsOf(slot: number, out: Float64Array): boolean { const b = this.bounds; if (b === null) return false; for (let k = 0; k < 6; k++) out[k] = b.block[slot * 6 + k]; return true; }

  // ------------------------------------------------------------------------------------------- env-cell filing (M2)
  /**
   * Env-cell part lists beside the 24 m grid: cell id (full, landblock in the high 16 bits) -> head node, sharing the grid's node pool and `stamp`
   * array (a part is drawn once per frame whichever list reaches it). A part is filed in its OWNER cell's list and in every cell its object spills
   * into (`cellStaticSpill`), so a stab bigger than its room is found from either side.
   */
  /** Keyed by the cell id as an int32 (`id | 0`): see `cellListHead`. */
  private readonly cellLists = new Map<number, number>();
  private readonly cellEntries = new Map<number, CellEntry>();
  /** Env cells open per block slot (a block with cells is never freed) and whether the slot exists only for them (no loader owns it). */
  private readonly cellPins = new Uint16Array(MAX_BLOCKS);
  private readonly cellOnly = new Uint8Array(MAX_BLOCKS);

  // ------------------------------------------------------------------------------------------------ billboard parts
  /**
   * Parts whose degrade chain has a billboard level (mode 2-5), tracked at load so the per-frame re-orientation (`orientBillboards`) costs in
   * proportion to THEM, not to every part. Entry `b`: `billPart[b]` the part index, `billBase[b * 16 ..]` the part's own world matrix (f64,
   * what the row holds whenever the level drawn is not a billboard level), `billPose[b * 10 ..]` its decomposition (position 3, quaternion 4,
   * scale 3). `billRot[b]` = 1 while the part's row holds a re-oriented pose. `billSlotOf[i]` is the part's entry (-1: not a billboard part).
   */
  private billPart = new Int32Array(64);
  private billBase = new Float64Array(64 * 16);
  private billPose = new Float64Array(64 * 10);
  private billRot = new Uint8Array(64);
  /** Per entry: what its row's re-oriented pose was written for: `level * 4 + heading source`, and the camera version (`bbVer`) it was written at. */
  private billKey = new Int32Array(64);
  private billStamp = new Int32Array(64);
  /** Bumped whenever the camera position differs from the previous billboard pass; a pose written at the current version is still right. */
  private bbVer = 0;
  private bbLastX = NaN;
  private bbLastY = NaN;
  private bbLastZ = NaN;
  private billSlotOf = new Int32Array(0);
  private billCount = 0;
  /** Scratch for the per-frame pass (no allocation per frame). */
  private readonly bbM = new Float64Array(16);
  private readonly bbPos = new Float64Array(3);
  private readonly bbScale = new Float64Array(3);
  private readonly bbOrigin = new Float64Array(3);
  private readonly bbQ = { x: 0, y: 0, z: 0, w: 1 };
  private readonly bbOut = { x: 0, y: 0, z: 0, w: 1 };
  private readonly bbHead = { x: 0, y: 0, z: 0 };
  private readonly bbCam = { x: 0, y: 0, z: 0 };
  /** Where `pickLevel` last took its distance (and so the viewer heading) from: 0 the part's sort centre, 1 the object origin, 2 the land cell's centre. */
  private pickSrc = 0;

  // ---------------------------------------------------------------------------------------------------- punch meshes
  private punchFirst: number[] = [];
  /**
   * Per punch id: the doorway polygons a portal side gate applies to (see `addPunchMesh`), or null/absent = the whole range always draws.
   * `partPunchPlanes` is the same polygons placed in the world, per part (set by `addPart`): the camera tests against those.
   */
  private punchSides: Array<ArrayLike<number> | null> = [];
  private partPunchPlanes = new Map<number, Float64Array>();
  private punchCount: number[] = [];
  /** Per punch id: the portal index of each side polygon (parallel to `punchSides`, one byte per polygon), or null when the loader gave none (the polygon has no doorway key). */
  private punchPortals: Array<Uint8Array | null> = [];
  /** Per punch id: each doorway polygon's bounding sphere in mesh space (cx, cy, cz, r), parallel to `punchPortals`. */
  private punchSpheres: Array<Float64Array | null> = [];
  /** Per keyed part: those spheres placed in the world (the hidden-doorway rule judges a doorway only while its whole sphere is inside the frustum). */
  private partSpheres = new Map<number, Float64Array>();
  /** Per part: the doorway key base (`buildingGateKey(block, building, 0)`) of a building part whose punch carries portal indices; the polygon's key is the base plus its portal index. */
  private partGate = new Map<number, number>();
  /**
   * A doorway key base to the row of the building's PART 0 (the Setup part with index 0), the shell the host's far-interior rule must agree with: `farBuildingInterior.ts`
   * `resolveBuildingInteriorLod` builds its record from Setup part 0 (`getPartPlacements(setup)[0]`) and requires that part's level 0 to hold portal nodes. It is NOT keyed by the punch:
   * the punch (`WorldLoader.punchFor`, filed through `addObject`'s `punchOf`) lands on EVERY part whose GfxObj has portal polygons and can be refused for part 0 itself (a polygon
   * on the x/y = +-12 edge, a portal index past the building's list), so the first part with a punch is not always part 0. `partShell` is the reverse (row to base), the check that
   * a freed or reused row is no longer a shell.
   */
  private gateShell = new Map<number, number>();
  private partShell = new Map<number, number>();
  /** The key base the loader sets around a building's `addObject` (-1 none): every part added with a punch carrying portal indices takes it. */
  gateBase = -1;
  /**
   * The hidden-doorway rule's sink (`Acgl2` sets it for a frame it runs the rule): `hidden` says a doorway drew no samples last frame (its punch passes are not pushed), `note`
   * says the doorway is probed this frame. Null: the rule is off and `pushPunch` is today's, polygon for polygon.
   */
  doorwayProbes: { hidden(key: number): boolean; note(key: number): void; drop?(key: number): void } | null = null;
  /** This frame's doorway probes (outdoor frames only): `probeCount` records in the executor's layout (pipeline 0, part, first index, count), each tagged with its doorway key in `probeKeys`. */
  probeRecs = new Int32Array(64 * REC_INTS);
  probeKeys = new Int32Array(64);
  probeCount = 0;
  /** Doorway keys a part clipped by the view dropped this frame (a doorway judged from one part must not be judged while another part of it is clipped): their probes are purged by `sortProbes`. */
  private dropKeys = new Int32Array(16);
  private dropCount = 0;
  /** Scratch for `pushPunch`: portal indices of the part whose doorway is not wholly in view (cleared after use). */
  private readonly clipMark = new Uint8Array(256);

  // ------------------------------------------------------------------------------------------------------- frame
  private readonly frustum = new Frustum();
  private frameStamp = 0;
  /**
   * H12 (the host turns it on by default, `?acgl2listfix=0` off; `World.reuseStatic` itself starts false): a STATIC landscape part's visit (frustum, retail degrade level, CYpt, surface kinds) depends on the camera, the frame's degrade inputs
   * and the part alone, so while those are bit-identical to the last frame the part's previous result still stands and `visitPart` is skipped (the part's `ListFill` row keeps what
   * its last visit wrote). `camGen` names one such camera state (it moves when any frustum plane or degrade input differs from the last frame); `reuseGen[i]` is the `camGen` part
   * `i` was last really visited under by the landscape walk (0 = never, a dynamic row, or last visited by the cell walk). The lists are re-filed every frame either way.
   */
  private reuseOn = false;
  get reuseStatic(): boolean { return this.reuseOn; }
  /** Any change of the switch drops every remembered visit: while it was off `camGen` and the fill rows moved on without it, so a camera that returns to the last state seen while on must not count. */
  set reuseStatic(on: boolean) { if (on !== this.reuseOn) { this.reuseOn = on; this.camKey[0] = NaN; } }
  private reuseGen: Int32Array = new Int32Array(0);
  /**
   * V4, the detail-level dither fade (DetailFade.ts), per part row (statics and the dynamic band alike: one index space): the degrade level the part was last drawn at (255 = none),
   * the level it is cross-fading FROM (255 = not fading), when that fade began and when the part was last visited (frame time, s). Written only while `FrameInput.detailFade` is on.
   */
  private lastLvl: Uint8Array = new Uint8Array(0);
  /**
   * The degrade level each part's detail pick last settled on (255 = none), kept whether or not the detail fade is on and written for a part the pick hides too (`lastLvl` is only the
   * last DRAWN level, and only under the fade). It is the band's history: with the distance anchor a part turns finer where today's rule does and coarser only a band past it
   * (`selectDegradeLevelBandedIn`). Written by the visit and the billboard pass alike (idempotent: the same distance gives the same answer again).
   */
  private bandLvl: Uint8Array = new Uint8Array(0);
  /** This frame: the offset in `fv` of the point detail decisions measure from (`FV_VIEW_X` with the distance anchor, 0 = the camera: today's rule). */
  private viewOff = 0;
  private readonly bandIn = new Float64Array(4);
  private fadeFrom: Uint8Array = new Uint8Array(0);
  private fadeT0: Float64Array = new Float64Array(0);
  private lastSeen: Float64Array = new Float64Array(0);
  /** This frame: the fade is on (`FrameInput.detailFade` with a clock). */
  private fadeOn = false;
  /** V4: the host's fade variants are not linked yet, so parts only record their level history (the next frames can then fade a switch at once) and nothing fades. Set by Acgl2.beginFrame before `cull`. */
  fadeTrackOnly = false;
  /** Parts cross-fading this frame (both levels draw), reset by `cull` (tests, the cost report). */
  fadingParts = 0;
  /** Parts whose visit `reuseStatic` skipped, cumulative (tests, diagnostics). */
  reuseHits = 0;
  /**
   * WIDE parts (M6, `?acgl2feedfx`): dynamic parts whose bounding sphere is larger than `MAX_DYNAMIC_RADIUS` (a Sky Rift decor disc at ObjScale 10000 is about 7 km across), which the 24 m
   * grid cannot hold (one list node per touched cell). They are filed in no cell list; `cullWide` walks this list once per frame instead, tests each part's own sphere against the
   * frustum, and files a visible part in ONE land cell: the loaded cell nearest the viewer that the part's footprint circle touches. That is the cell the retail planner would
   * draw it at (a part held by several cells is drawn at the first in ring order, which is the viewer's own cell when the circle covers it). `wideMark[i]` is 1 for a listed row.
   */
  wideMark: Uint8Array = new Uint8Array(0);
  private wideRows: Int32Array = new Int32Array(0);
  private wideAt: Int32Array = new Int32Array(0);
  private wideN = 0;
  get wideCount(): number { return this.wideN; }
  /** The `a`-th row on the wide list (0 <= a < wideCount); a `DynamicParts` toggle walks it. */
  wideRowAt(a: number): number { return this.wideRows[a]; }
  /** List dynamic row `i` as wide (no effect when it already is). */
  dynWideAdd(i: number): void {
    if (this.wideMark.length === 0) { this.wideMark = new Uint8Array(this.dynCap); this.wideRows = new Int32Array(this.dynCap); this.wideAt = new Int32Array(this.dynCap); }
    if (this.wideMark[i] === 1) return;
    this.wideMark[i] = 1; this.wideAt[i] = this.wideN; this.wideRows[this.wideN++] = i;
  }
  /** Take dynamic row `i` off the wide list (no effect when it is not on it). */
  dynWideRemove(i: number): void {
    if (this.wideMark.length === 0 || this.wideMark[i] !== 1) return;
    const at = this.wideAt[i], last = this.wideRows[--this.wideN];
    this.wideRows[at] = last; this.wideAt[last] = at;
    this.wideMark[i] = 0;
  }
  /** Any loaded block's slot, or -1 (a wide part whose centre is over nothing loaded still needs a block to place its matrix row against). */
  anyActiveSlot(): number { return this.activeCount > 0 ? this.activeSlots[0] : -1; }
  /** Wide parts the last cull filed in a land cell, and ones it found visible over nothing loaded (tests, the probe). */
  wideDrawn = 0;
  wideNoCell = 0;
  private camGen = 1;
  private readonly camKey = new Float64Array(33);
  private viewerBX = -9999;
  private viewerBY = -9999;
  /** The last plan centred on the distance anchor (true) or on the camera block (false): a flip re-plans from scratch (login, logout and Map View all flip it; a teleport moves the anchor block itself). */
  private planAnchored = false;
  private lodDirty = true;
  private readonly activeSlots = new Int32Array(MAX_BLOCKS);
  private activeCount = 0;
  private scheme: FarLodScheme = 'retail';
  /** The far-terrain LOD scheme the landscape blocks are planned with now (FrameInput.farLodScheme). */
  get farLodScheme(): FarLodScheme { return this.scheme; }
  /** Far shading (FrameInput.farShading): the reduced blocks take the full-resolution normals. The mode is part of the mesh-cache key (`lodKey`), so a change re-plans every reduced block (`lodDirty`) and builds the other variant under the LOD build budget; the old variant stays cached until the block unloads. */
  private fullResFarNormals = false;
  /** The far-shading mode in force (tests). */
  get farShading(): boolean { return this.fullResFarNormals; }

  /**
   * Draw lists, written by `cull` through `ListFill`. `opaqueList`: terrain and punches, then per retail segment its immediate draws (batched by pipeline
   * rank and texture bucket) followed by that flush's clip entries. `alphaList`: every flush's alpha entries in retail order. The executor reads the counts.
   */
  opaqueList = new Int32Array(REC_INTS * 4096);
  opaqueCount = 0;
  alphaList = new Int32Array(REC_INTS * 1024);
  alphaCount = 0;
  /** Per alpha record (parallel to `alphaList`), the part's CYpt (viewer distance, before the degrade rule's 1 / scale): what `Acgl2.drawAlpha` interleaves the particle draws by. */
  alphaKey = new Float32Array(1024);
  /** Split of `opaqueList` for the indoor view: records [0, opaqueSplit) are the landscape's, [opaqueSplit, opaqueCount) the cells' (= opaqueCount when there is no cell record). */
  opaqueSplit = 0;
  /** The runs of `opaqueList` that are clip records, [start, end) pairs (`ListOut.clipRanges`): what Multiple Pass Alpha's depth pass redraws. */
  clipRanges = new Int32Array(64);
  clipRangeCount = 0;
  /** Split of `alphaList` at the landscape's last flush (`FLUSH_LANDSCAPE_END`), the same point as `opaqueSplit`: [0, alphaSplit) is the alpha the indoor view flushes before its depth clear (`PView::DrawCells @ 005a4840`: `LScape::draw`, `FlushAlphaList(0.0)`, `Clear(4)`), the rest the cells'. = alphaCount when there is no cell record. */
  alphaSplit = 0;
  /** What the retail list fill counted this frame (list entries, flushes by reason, drops). Separate from `stats`, and from the host's pinned FrameStats keys. */
  get listStats(): Readonly<import('./ListFill.js').ListStats> { return this.fill.stats; }
  /** The retail plan of the last frame (tests and tools: entries, flush segments, drops). Overwritten by the next `cull`. */
  get listPlan(): Readonly<import('@ac/world-geom').DrawPlan> { return this.fill.plan; }
  private readonly fill: ListFill;

  /** Time `cull` into `stats.cullMs`. Off by default: reading the clock allocates. */
  private profiling = false;
  get profile(): boolean { return this.profiling; }
  set profile(on: boolean) { this.profiling = on; if (!on) this.stats.cullMs = 0; }
  readonly stats: WorldStats = { partsTested: 0, partsDrawn: 0, cullMs: 0, blocksDrawn: 0, cellsWalked: 0, records: 0, alphaRecords: 0, shadowCasters: 0, waterCellsDrawn: 0, skyGradientDrawn: 0, envCellsDrawn: 0, envStaticsDrawn: 0, doorwayTested: 0, doorwayCulled: 0 };
  /** Number of times a list or pool had to grow during a frame (0 in steady state). */
  growEvents = 0;

  /** Terrain textures + cell-layer texture (set by `setTerrainTextures`). */
  terrainTex: TerrainTextures | null = null;
  cellTex: CellLayerTexture | null = null;
  private texMerge: LayerTexMerge | null = null;

  constructor(
    private readonly cache: GlStateCache,
    private arena: MeshArena,
    private readonly parts: PartMatrices,
    private ubos: FrameUbos,
    public store: ModelStore,
    opts: WorldOptions = {},
  ) {
    const want = opts.dynamicParts ?? 0;
    if (typeof want !== 'number' || !Number.isFinite(want) || want < 0) throw new RangeError(`acgl2: dynamicParts must be a finite number >= 0 (got ${String(want)})`);
    const band = Math.floor(want);
    this.dynCap = band;
    let cap0 = 4096;
    while (cap0 < band * 2) cap0 *= 2;
    this.fill = new ListFill(this);
    this.fill.blockKeys = this.blockKey;
    this.growParts(cap0);
    this.partTop = band; // static parts take rows from the end of the dynamic band (see DynamicParts.ts)
    this.dyn = band > 0 ? new DynamicParts(this, this.parts, band) : null;
    for (let s = MAX_BLOCKS - 1; s >= 0; s--) this.freeSlots.push(s);
  }

  // =========================================================================================================== terrain
  setTerrainTextures(tex: TerrainTextures, cells: CellLayerTexture, texMerge: LayerTexMerge): void {
    this.terrainTex = tex; this.cellTex = cells; this.texMerge = texMerge;
  }

  /** Slot of a landblock id (0xXXYYFFFF or any id with the block bytes on top), or -1. */
  slotOf(landblockId: number): number {
    return this.slotByKey[((landblockId >>> 24) & 0xff) << 8 | ((landblockId >>> 16) & 0xff)];
  }

  /** Reserve a slot for a block (idempotent). Returns -1 when all MAX_BLOCKS slots are in use. */
  addBlock(landblockId: number): number {
    const bx = (landblockId >>> 24) & 0xff, by = (landblockId >>> 16) & 0xff;
    const key = bx << 8 | by;
    const have = this.slotByKey[key];
    if (have >= 0) { this.cellOnly[have] = 0; return have; } // a slot a cell made for itself now has a loader owner
    const slot = this.freeSlots.pop();
    if (slot === undefined) return -1;
    this.slotByKey[key] = slot;
    this.blockKey[slot] = key;
    this.blockOrigins[slot * 3] = bx * BLOCK_SIZE; this.blockOrigins[slot * 3 + 1] = 0; this.blockOrigins[slot * 3 + 2] = by * BLOCK_SIZE;
    this.blockSide[slot] = 8;
    this.blockMinY[slot] = 0; this.blockMaxY[slot] = 0;
    this.blockHasTerrain[slot] = 0;
    this.blockPartHead[slot] = -1;
    this.head.fill(-1, slot * CELLS_PER_BLOCK, (slot + 1) * CELLS_PER_BLOCK);
    this.bounds?.clearBlock(slot);
    if (slot + 1 > this.blockCount) this.blockCount = slot + 1;
    this.rebuildActive();
    this.lodDirty = true;
    this.dyn?.blocksChanged(); // a dynamic part reaching into the new block is filed there at the next cull
    return slot;
  }

  private rebuildActive(): void {
    let n = 0;
    for (let s = 0; s < this.blockCount; s++) if (this.blockKey[s] >= 0) this.activeSlots[n++] = s;
    this.activeCount = n;
  }

  /**
   * Enhanced water's block feed (`water/WaterSystem.ts`): set while a frame asks for water, null otherwise (the common case: a null test per attached or dropped block). It hears every
   * terrain attach (`add`: the block's id and its 81 terrain words) and drop (`remove`).
   */
  waterFeed: { addBlock(landblockId: number, terrain: ArrayLike<number>): void; removeBlock(landblockId: number): void } | null = null;

  /** Call `fn` with the id and terrain words of every block that has terrain now (the water field's first fill when a frame first asks for water). */
  forEachTerrainSource(fn: (landblockId: number, terrain: ArrayLike<number>) => void): void {
    for (let s = 0; s < this.blockCount; s++) { const t = this.terrain[s]; if (t) fn(t.src.landblockId, t.src.terrain); }
  }

  grassTerrain(bx: number, by: number): GrassBlockTerrain | null {
    if (bx < 0 || bx > 255 || by < 0 || by > 255) return null;
    const slot = this.slotByKey[bx << 8 | by];
    if (slot < 0) return null;
    const t = this.terrain[slot];
    return t ? t.src : null;
  }

  grassBuildingCell(bx: number, by: number, cellX: number, cellY: number): boolean {
    if (bx < 0 || bx > 255 || by < 0 || by > 255) return false;
    const slot = this.slotByKey[bx << 8 | by];
    return slot >= 0 && this.grassBuildingCells[slot * 64 + cellX * 8 + cellY] !== 0;
  }

  /** The block's slot in the world's block tables (what the `land` program reads its cell layers and block origin by), or -1 when the block has none or has no terrain yet (shaders/grassGround.ts). */
  grassBlockSlot(bx: number, by: number): number {
    if (bx < 0 || bx > 255 || by < 0 || by > 255) return -1;
    const slot = this.slotByKey[bx << 8 | by];
    return slot >= 0 && this.terrain[slot] ? slot : -1;
  }

  grassGeneration(): number { return this.grassGen; }

  /** Record which landcells of a block hold a building (`buildingCellMask`: index cellX * 8 + cellY); replaces the previous set. Called by WorldLoader. */
  setBuildingCells(slot: number, cells: Iterable<number>): void {
    const o = slot * 64;
    this.grassBuildingCells.fill(0, o, o + 64);
    for (const c of cells) if (c >= 0 && c < 64) this.grassBuildingCells[o + c] = 1;
    this.grassGen++;
  }

  /** Attach terrain data to a block (building the LOD mesh lazily at first draw). */
  setBlockTerrain(slot: number, src: BlockSource): void {
    this.dropTerrain(slot);
    this.grassGen++;
    this.terrain[slot] = { src, meshes: new Map(), current: null, curKey: -1 };
    this.waterFeed?.addBlock(src.landblockId, src.terrain);
    this.blockHasTerrain[slot] = 1;
    this.blockWaterCells[slot] = countWaterCells(src.terrain);
    this.lodDirty = true;
    // Height range from the full-resolution heights (the cull sphere); the LOD meshes keep the same extremes (they sample it).
    const t = src.landHeightTable;
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < src.heights.length; i++) { const h = t ? t[src.heights[i]] : src.heights[i] * 2; if (h < mn) mn = h; if (h > mx) mx = h; }
    this.blockMinY[slot] = Number.isFinite(mn) ? mn : 0; this.blockMaxY[slot] = Number.isFinite(mx) ? mx : 0;
  }

  private dropTerrain(slot: number): void {
    const t = this.terrain[slot];
    if (!t) return;
    for (const m of t.meshes.values()) this.arena.remove(m.rec.id);
    this.waterFeed?.removeBlock(t.src.landblockId);
    this.terrain[slot] = null;
    this.grassGen++;
    this.blockHasTerrain[slot] = 0;
    this.blockWaterCells[slot] = 0;
    this.cellTex?.clearRow(slot);
  }

  /** The mesh-cache key: world-geom's `blockLodKey` (side count, seam plan, retail seam where it draws), the one rule TerrainRenderer.sameLod also uses, plus bit 30 for a reduced block (side < 8) built with far shading (only reduced blocks differ by the mode). */
  private lodKey(l: BlockLod): number { return blockLodKey(l) + (this.fullResFarNormals && l.sideCells < 8 ? FAR_SHADING_KEY : 0); }

  /** Build (once) the mesh of a block at `lod` and keep it in the block's mesh cache. Null when the block has no terrain or the world has no terrain textures. */
  private buildLod(slot: number, lod: BlockLod): { rec: MeshRec; words: Uint32Array; minY: number; maxY: number; side: number } | null {
    const t = this.terrain[slot];
    if (!t || !this.texMerge || !this.terrainTex || !this.cellTex) return null;
    const key = this.lodKey(lod);
    let m = t.meshes.get(key);
    if (!m) {
      const g = buildTerrainGeometry(t.src, lod, this.texMerge, this.fullResFarNormals);
      const rec = this.arena.add(g.geom, () => ({ slot: 0, list: 'opaque' }));
      remapLayers(g.words, g.side * g.side, this.terrainTex.terrainLayer, this.terrainTex.alphaLayer);
      m = { rec, words: g.words, minY: g.minY, maxY: g.maxY, side: g.side };
      t.meshes.set(key, m);
    }
    return m;
  }

  /** Build (once) and select the mesh a block draws at `lod`; writes the block's cell-layer row. */
  private applyLod(slot: number, lod: BlockLod): void {
    const m = this.buildLod(slot, lod);
    if (!m) return;
    const t = this.terrain[slot]!;
    t.current = { rec: m.rec, side: m.side };
    t.curKey = this.lodKey(lod);
    this.blockSide[slot] = m.side;
    this.cellTex!.setRow(slot, m.words);
  }

  /**
   * Build (and cache) the mesh a block will draw from viewer block (vbx, vby), without switching to it. A host that feeds blocks while the
   * world is covered spreads the builds with this; the first frame's LOD plan then finds them in the cache.
   */
  prebuildTerrain(slot: number, vbx: number, vby: number): void {
    const k = this.blockKey[slot];
    this.buildLod(slot, farLodBlock(this.scheme, (k >> 8) - vbx, (k & 0xff) - vby));
  }

  /** The current terrain mesh of a block (tests, the smoke tool). */
  terrainMesh(slot: number): { rec: MeshRec; side: number } | null { return this.terrain[slot]?.current ?? null; }
  /** The `blockLodKey` of the mesh the block's slot draws now (-1: no mesh yet). For the tests and tools: the LOD the block is actually drawn at. */
  terrainLodKey(slot: number): number { return this.terrain[slot]?.curKey ?? -1; }

  // ===================================================================================================== part storage
  /** `objRow` at `cap` rows: the old ones kept, the new ones their own row. */
  private growObjRow(cap: number): void {
    const n = new Int32Array(cap), old = this.objRow;
    for (let i = 0; i < cap; i++) n[i] = old && i < old.length ? old[i] : i;
    this.objRow = n;
  }
  private growParts(cap: number): void {
    const f64 = (a: Float64Array | undefined): Float64Array => { const n = new Float64Array(cap); if (a) n.set(a); return n; };
    const f32 = (a: Float32Array | undefined): Float32Array => { const n = new Float32Array(cap); if (a) n.set(a); return n; };
    const i32 = (a: Int32Array | undefined): Int32Array => { const n = new Int32Array(cap); if (a) n.set(a); return n; };
    const u8 = (a: Uint8Array | undefined): Uint8Array => { const n = new Uint8Array(cap); if (a) n.set(a); return n; };
    this.cx = f64(this.cx); this.cy = f64(this.cy); this.cz = f64(this.cz);
    this.sx = f64(this.sx); this.sy = f64(this.sy); this.sz = f64(this.sz);
    this.lcx = f64(this.lcx); this.lcy = f64(this.lcy); this.lcz = f64(this.lcz); this.lrad = f64(this.lrad);
    this.ox = f64(this.ox); this.oy = f64(this.oy); this.oz = f64(this.oz);
    this.rad = f32(this.rad); this.objRad = f32(this.objRad); this.objH = f32(this.objH); this.invScale = f32(this.invScale);
    this.chainOf = i32(this.chainOf); this.blockOf = i32(this.blockOf); this.stamp = i32(this.stamp);
    this.nextInBlock = i32(this.nextInBlock); this.punchOf = i32(this.punchOf); this.objOf = i32(this.objOf); this.growObjRow(cap);
    this.flags = u8(this.flags); this.alive = u8(this.alive); this.casterFlags = u8(this.casterFlags); this.doorExempt = u8(this.doorExempt);
    { const g = new Uint32Array(cap); if (this.partGen) g.set(this.partGen); this.partGen = g; }
    { const g = new Int32Array(cap); g.set(this.reuseGen); this.reuseGen = g; }
    { const g = new Uint8Array(cap).fill(255); g.set(this.lastLvl); this.lastLvl = g; }
    { const g = new Uint8Array(cap).fill(255); g.set(this.bandLvl); this.bandLvl = g; }
    { const g = new Uint8Array(cap).fill(255); g.set(this.fadeFrom); this.fadeFrom = g; }
    { const g = new Float64Array(cap); g.set(this.fadeT0); this.fadeT0 = g; }
    { const g = new Float64Array(cap).fill(-1e30); g.set(this.lastSeen); this.lastSeen = g; }
    this.cap = cap;
    this.fill?.ensure(cap);
  }

  /**
   * Register a punch mesh (arena range, indices both windings) and get its id for `addPart`'s `punch` argument.
   *
   * `sides` makes it a building doorway punch with retail's side gate: 7 numbers per doorway polygon, [index offset into the range, index count, nx, ny, nz, d,
   * requirePositive (0 | 1)], the polygon's plane in the mesh's own space (n . p + d, n unit; a zero normal never gates). Retail draws a portal polygon's punch
   * only when `PView::ConstructView(CBldPortal*, CPolygon*) @ 005a59a0` accepts the viewer: it returns before `D3DPolyRender::DrawPortalPolyInternal @ 0059bc90`
   * unless the render viewpoint is on the polygon's enterable side (flags bit 0x2 set = portal_side 0 needs POSITIVE, clear = portal_side 1 needs NEGATIVE, from `portal_side = (~flags >> 1) & 1` in `CBldPortal::UnPack @ 0053bc40`; a viewer within 0.0002 of the plane is IN_PLANE, which retail rejects for both sides and `gateOpen` passes: a 0.4 mm band acgl2 shares with the three path). Without
   * `sides` every polygon of the range always draws (an env cell's outside-portal punch, which its cell being drawn already gates).
   */
  addPunchMesh(first: number, count: number, sides?: ArrayLike<number> | null, portals?: ArrayLike<number> | null, spheres?: ArrayLike<number> | null): number {
    this.punchFirst.push(first); this.punchCount.push(count);
    this.punchSides.push(sides ?? null);
    this.punchPortals.push(portals && Array.prototype.every.call(portals, (v: number) => v >= 0 && v <= 255) ? Uint8Array.from(portals) : null); // a portal index over 255 would wrap onto another doorway's key: such a punch is never keyed
    this.punchSpheres.push(spheres ? Float64Array.from(spheres) : null);
    return this.punchFirst.length - 1;
  }

  /**
   * Add one part: `m` is its column-major world matrix (f64, world = AC (x, y, z) -> (x, z, y), block-origin included), `origin` the owning
   * object's origin (world; the degrade distance rule reads it), `chain` an index of the store's chains.
   * Returns the part index (its PartMatrices row), or -1 when the block has no slot or the chain is invalid.
   */
  addPart(slot: number, chain: number, m: ArrayLike<number>, originX: number, originY: number, originZ: number, flags = 0, punch = -1): number {
    const i = this.newPart(slot, chain, m, originX, originY, originZ, flags, punch);
    if (i < 0) return -1;
    this.nextInBlock[i] = this.blockPartHead[slot];
    this.blockPartHead[slot] = i;
    if ((flags & PART_CELL) === 0 && chainHasBillboard(this.store.chains[chain].degrades)) this.registerBillboard(i, chain, m);
    this.fileSphere(i, -1);
    return i;
  }

  /**
   * Track part `i` as a billboard part: remember its world matrix and decomposition, and widen its cull sphere. A re-oriented part swings its
   * level mesh about the part origin, so the sphere is centred on the origin with radius (|mesh centre| + mesh radius) * max scale, the largest
   * over every level the chain can draw: the part stays inside it whatever way it faces.
   */
  private registerBillboard(i: number, chain: number, m: ArrayLike<number>): void {
    const b = this.billCount;
    if (b === this.billPart.length) {
      const n = b * 2;
      const part = new Int32Array(n); part.set(this.billPart); this.billPart = part;
      const base = new Float64Array(n * 16); base.set(this.billBase); this.billBase = base;
      const pose = new Float64Array(n * 10); pose.set(this.billPose); this.billPose = pose;
      const rot = new Uint8Array(n); rot.set(this.billRot); this.billRot = rot;
      const key = new Int32Array(n); key.set(this.billKey); this.billKey = key;
      const stamp = new Int32Array(n); stamp.set(this.billStamp); this.billStamp = stamp;
    }
    if (i >= this.billSlotOf.length) {
      const n = Math.max(this.cap, i + 1);
      const slots = new Int32Array(n).fill(-1); slots.set(this.billSlotOf); this.billSlotOf = slots;
    }
    this.billPart[b] = i; this.billRot[b] = 0; this.billKey[b] = -1; this.billStamp[b] = 0; this.billSlotOf[i] = b;
    for (let k = 0; k < 16; k++) this.billBase[b * 16 + k] = m[k];
    decomposeInto(m, this.bbPos, this.bbQ, this.bbScale);
    const o = b * 10;
    this.billPose[o] = this.bbPos[0]; this.billPose[o + 1] = this.bbPos[1]; this.billPose[o + 2] = this.bbPos[2];
    this.billPose[o + 3] = this.bbQ.x; this.billPose[o + 4] = this.bbQ.y; this.billPose[o + 5] = this.bbQ.z; this.billPose[o + 6] = this.bbQ.w;
    this.billPose[o + 7] = this.bbScale[0]; this.billPose[o + 8] = this.bbScale[1]; this.billPose[o + 9] = this.bbScale[2];
    this.billCount = b + 1;
    const c = this.store.chains[chain];
    let reach = 0;
    for (let l = 0; l < c.levelMesh.length; l++) {
      const mi = c.levelMesh[l];
      if (mi < 0) continue;
      const mesh = this.store.meshes[mi];
      const r = Math.hypot(mesh.cx, mesh.cy, mesh.cz) + mesh.radius;
      if (r > reach) reach = r;
    }
    this.cx[i] = m[12]; this.cy[i] = m[13]; this.cz[i] = m[14];
    this.rad[i] = reach * Math.max(colLen(m, 0), colLen(m, 1), colLen(m, 2));
  }

  /** Part `i` was freed: take it out of the billboard list (swap-remove). */
  private dropBillboard(i: number): void {
    if (i >= this.billSlotOf.length) return;
    const b = this.billSlotOf[i];
    if (b < 0) return;
    this.billSlotOf[i] = -1;
    const last = this.billCount - 1;
    if (b !== last) {
      const j = this.billPart[last];
      this.billPart[b] = j; this.billSlotOf[j] = b; this.billRot[b] = this.billRot[last]; this.billKey[b] = this.billKey[last]; this.billStamp[b] = this.billStamp[last];
      for (let k = 0; k < 16; k++) this.billBase[b * 16 + k] = this.billBase[last * 16 + k];
      for (let k = 0; k < 10; k++) this.billPose[b * 10 + k] = this.billPose[last * 10 + k];
    }
    this.billCount = last;
  }

  /** How many parts the per-frame billboard pass walks (tests, stats). */
  get billboardParts(): number { return this.billCount; }
  /** Whether part `i` is a billboard part, and whether its matrix row currently holds a re-oriented pose (tests). */
  isBillboardPart(i: number): boolean { return i < this.billSlotOf.length && this.billSlotOf[i] >= 0; }
  isBillboardOriented(i: number): boolean { return this.isBillboardPart(i) && this.billRot[this.billSlotOf[i]] === 1; }
  /** The world matrix (f64, column-major) part `i` was placed with, into `out`; false when it is not a billboard part (tests, the parity tool). */
  billboardBase(i: number, out: Float64Array): boolean {
    if (!this.isBillboardPart(i)) return false;
    const o = this.billSlotOf[i] * 16;
    for (let k = 0; k < 16; k++) out[k] = this.billBase[o + k];
    return true;
  }

  /** The drawing sphere of part `i` placed by world matrix `m` (`scale` = its largest axis scale): retail `viewconeCheck` moves `drawing_sphere` through the part's frame. */
  setLightSphere(i: number, m: ArrayLike<number>, mesh: { cx: number; cy: number; cz: number; radius: number; lx?: number; ly?: number; lz?: number; lradius?: number }, scale: number): void {
    const lx = mesh.lx ?? mesh.cx, ly = mesh.ly ?? mesh.cy, lz = mesh.lz ?? mesh.cz; // a store without a drawing sphere (a test's) falls back to the bounding sphere
    this.lcx[i] = m[0] * lx + m[4] * ly + m[8] * lz + m[12];
    this.lcy[i] = m[1] * lx + m[5] * ly + m[9] * lz + m[13];
    this.lcz[i] = m[2] * lx + m[6] * ly + m[10] * lz + m[14];
    this.lrad[i] = (mesh.lradius ?? mesh.radius) * scale;
  }

  /** The part row itself (arrays, matrix texture): not yet linked to a block chain or filed in any cell list. -1 when the block has no slot or the chain is invalid. */
  private newPart(slot: number, chain: number, m: ArrayLike<number>, originX: number, originY: number, originZ: number, flags: number, punch: number): number {
    const c = this.store.chains[chain];
    if (!c || this.blockKey[slot] < 0) return -1;
    const mesh = this.store.meshes[c.boundsMesh];
    let i: number;
    if (this.freeParts.length > 0) i = this.freeParts.pop()!;
    else { if (this.partTop === this.cap) this.growParts(this.cap * 2); i = this.partTop++; }
    const sx = colLen(m, 0), sy = colLen(m, 1), sz = colLen(m, 2);
    // Bounding sphere: the mesh's local sphere through the matrix.
    this.cx[i] = m[0] * mesh.cx + m[4] * mesh.cy + m[8] * mesh.cz + m[12];
    this.cy[i] = m[1] * mesh.cx + m[5] * mesh.cy + m[9] * mesh.cz + m[13];
    this.cz[i] = m[2] * mesh.cx + m[6] * mesh.cy + m[10] * mesh.cz + m[14];
    this.rad[i] = mesh.radius * Math.max(sx, sy, sz);
    this.setLightSphere(i, m, mesh, Math.max(sx, sy, sz));
    this.sx[i] = m[0] * c.sortX + m[4] * c.sortY + m[8] * c.sortZ + m[12];
    this.sy[i] = m[1] * c.sortX + m[5] * c.sortY + m[9] * c.sortZ + m[13];
    this.sz[i] = m[2] * c.sortX + m[6] * c.sortY + m[10] * c.sortZ + m[14];
    this.ox[i] = originX; this.oy[i] = originY; this.oz[i] = originZ;
    this.invScale[i] = sy > 1e-6 ? 1 / sy : 1;
    this.chainOf[i] = chain; this.blockOf[i] = slot; this.flags[i] = flags; this.alive[i] = 1; this.stamp[i] = -1; this.reuseGen[i] = 0;
    this.resetFadeState(i);
    // Nothing in an env cell casts: its own mesh is the host's `envcell` kind (never a caster), and a stab (`cellobject`) is excluded by the owner (2026-12-13): its shadow
    // would land on cell floors, which do not receive. Every other object part is classified like the host's.
    this.casterFlags[i] = (flags & PART_CELL) !== 0 || !this.store.casterBits ? 0 : this.store.casterBits(chain, false);
    this.noteCover(i);
    this.punchOf[i] = punch; this.objOf[i] = this.curObj; this.partRec[i] = this.curRec; this.objRad[i] = 0; this.objH[i] = 0; this.objRow[i] = i;
    if (this.partPunchPlanes.size > 0) this.partPunchPlanes.delete(i);
    if (this.partGate.size > 0) this.partGate.delete(i);
    if (this.partShell.size > 0) { const old = this.partShell.get(i); if (old !== undefined && this.gateShell.get(old) === i) this.gateShell.delete(old); this.partShell.delete(i); }
    if (this.partSpheres.size > 0) this.partSpheres.delete(i);
    if (punch >= 0 && this.punchSides[punch]) {
      this.partPunchPlanes.set(i, placePunchPlanes(this.punchSides[punch]!, m));
      if (this.gateBase !== -1 && this.punchPortals[punch]) {
        this.partGate.set(i, this.gateBase);
        const sp = this.punchSpheres[punch];
        if (sp) { const o = new Float64Array(sp.length); const sc = Math.max(sx, sy, sz); for (let q = 0; q + 3 < sp.length; q += 4) { const x = sp[q], y = sp[q + 1], z = sp[q + 2]; o[q] = m[0] * x + m[4] * y + m[8] * z + m[12]; o[q + 1] = m[1] * x + m[5] * y + m[9] * z + m[13]; o[q + 2] = m[2] * x + m[6] * y + m[10] * z + m[14]; o[q + 3] = sp[q + 3] * sc; } this.partSpheres.set(i, o); }
      }
    }
    this.nextInBlock[i] = -1;
    this.parts.set(i, m, [this.blockOrigins[slot * 3], this.blockOrigins[slot * 3 + 1], this.blockOrigins[slot * 3 + 2]], slot);
    // A building shell part takes the building detail texture (A4.6; retail `DrawBuilding` @ 0059f2a0). Scenery, statics, creatures and cell stabs do not.
    if (flags & PART_BUILDING) this.parts.setBuildingDetail(i);
    this.liveParts++;
    return i;
  }

  /**
   * Add every part of an object (`rec` from ModelLib.objectFor) at `entry` (column-major world matrix). The object origin used by the
   * degrade rule is the entry matrix translation.
   */
  addObject(slot: number, rec: ObjectRec, entry: ArrayLike<number>, flags = 0, punchOf?: (gfxId: number) => number, uvVel?: Float32Array | null): number {
    let n = 0;
    const m = this.scratchM;
    this.curObj = rec.objId | 0;
    this.curRec = rec;
    // V5: a scenery object with a leaf surface gets a sway record on every part, handed to `PartMatrices.setSway` once here (kept aside until the host's switch first turns on; landblock statics, buildings and
    // everything else are never swayed). The sway program variant moves it only while the switch is on.
    const sway = (flags & PART_SCENERY) !== 0 && this.store.isFoliage !== undefined && this.store.isFoliage(rec);
    const swayHeight = sway ? this.objectHeight(rec, entry) : 0;
    let rows = this.addedRows;
    if (rows.length < rec.parts.length) rows = this.addedRows = new Int32Array(rec.parts.length * 2);
    for (const p of rec.parts) {
      mul4(m, entry, p.local);
      const i = this.addPart(slot, p.chain, m, entry[12], entry[13], entry[14], flags, punchOf ? punchOf(p.gfxId) : -1);
      if (i >= 0 && p.index === 0 && this.gateBase !== -1) { this.gateShell.set(this.gateBase, i); this.partShell.set(i, this.gateBase); } // the building's part 0, punch or not (see `gateShell`)
      if (i >= 0) { rows[n] = i; n++; this.store.retainObject?.(rec); if (uvVel) this.scrollPart(i, uvVel, p.index); if (sway) this.parts.setSway(i, m[13] - entry[13], swayHeight, swayPhase(entry[12], entry[14])); }
    }
    this.curRec = null;
    // The object's own sphere about its origin: every part's sphere is inside it, and every row of the object carries the same value (draw/ShadowCoverage.ts decides the whole object by it).
    let r = 0;
    for (let k = 0; k < n; k++) { const i = rows[k]; { const dx = this.cx[i] - entry[12], dy = this.cy[i] - entry[13], dz = this.cz[i] - entry[14]; r = Math.max(r, Math.sqrt(dx * dx + dy * dy + dz * dz) + this.rad[i]); } }
    const h = n > 0 ? this.objectHeight(rec, entry) : 0;
    for (let k = 0; k < n; k++) { this.objRad[rows[k]] = r; this.objH[rows[k]] = h; }
    return n;
  }
  private addedRows = new Int32Array(64);
  /**
   * The height of object `rec` placed at `entry` above its base (the entry's origin), in metres along the world up axis: the highest corner of any part's local bounding box through the part's world
   * matrix. A part with no box (a test store) is judged by its bounding sphere. At least 0.0625 m (the sway record's smallest height).
   */
  private objectHeight(rec: ObjectRec, entry: ArrayLike<number>): number {
    const m = this.scratchM2;
    let top = 0;
    for (const p of rec.parts) {
      mul4(m, entry, p.local);
      const mesh = this.store.meshes[this.store.chains[p.chain].boundsMesh];
      if (!mesh) continue;
      if (mesh.bx0 !== undefined && mesh.by0 !== undefined && mesh.bz0 !== undefined && mesh.bx1 !== undefined && mesh.by1 !== undefined && mesh.bz1 !== undefined) {
        for (let k = 0; k < 8; k++) {
          const y = m[1] * ((k & 1) !== 0 ? mesh.bx1 : mesh.bx0) + m[5] * ((k & 2) !== 0 ? mesh.by1 : mesh.by0) + m[9] * ((k & 4) !== 0 ? mesh.bz1 : mesh.bz0) + m[13];
          if (y - entry[13] > top) top = y - entry[13];
        }
      } else top = Math.max(top, m[1] * mesh.cx + m[5] * mesh.cy + m[9] * mesh.cz + m[13] - entry[13] + mesh.radius * Math.max(colLen(m, 0), colLen(m, 1), colLen(m, 2)));
    }
    return Math.max(top, 0.0625);
  }
  /** A static part's texture scroll: the Setup's DefaultScript velocity of its Setup part `index` (`ModelLib.uvVelocityOf`), written to the part's row (`PartMatrices.setUvVelocityFast`). */
  private scrollPart(i: number, uvVel: Float32Array, index: number): void {
    const k = index * 2;
    if (k + 1 < uvVel.length && (uvVel[k] !== 0 || uvVel[k + 1] !== 0)) this.parts.setUvVelocityFast(i, uvVel[k], uvVel[k + 1]);
  }
  private readonly scratchM = new Float64Array(16);
  private readonly scratchM2 = new Float64Array(16);
  private curObj = 0;
  private curRec: ObjectRec | null = null;
  /** The object record each live part was placed from (released when the part is freed); null for a bare addPart. */
  private readonly partRec: Array<ObjectRec | null> = [];

  /** Free every part of a block (the terrain stays). */
  clearObjects(slot: number): void {
    let i = this.blockPartHead[slot];
    if (i < 0) return;
    while (i >= 0) {
      const nx = this.nextInBlock[i];
      this.noteCover(i);
      this.alive[i] = 0; this.partGen[i]++; this.freeParts.push(i); this.parts.release(i); this.liveParts--;
      if (this.partPunchPlanes.size > 0) this.partPunchPlanes.delete(i);
      if (this.billCount > 0) this.dropBillboard(i);
      const r = this.partRec[i];
      if (r) { this.partRec[i] = null; this.store.releaseObject?.(r); }
      i = nx;
    }
    this.blockPartHead[slot] = -1;
    this.purgeDeadNodes();
    this.store.collect?.();
  }

  /**
   * Drop a block: its terrain, its parts and every cell node pointing at them. A block that still holds open ENV CELLS keeps its slot (their part
   * rows carry the slot index and the block origin) as a cell-only block with no terrain; the slot is freed when the last cell closes.
   */
  removeBlock(landblockId: number): void {
    const slot = this.slotOf(landblockId);
    if (slot < 0) return;
    this.clearObjects(slot);
    this.dropTerrain(slot);
    this.grassBuildingCells.fill(0, slot * 64, slot * 64 + 64);
    this.freeBlockLists(slot);
    if (this.cellPins[slot] > 0) { this.cellOnly[slot] = 1; this.lodDirty = true; return; }
    this.freeSlot(slot);
  }

  /** Free a block's own cell lists (nodes of parts owned by neighbours too); dynamic parts forget them first (their nodes are freed here). */
  private freeBlockLists(slot: number): void {
    this.dyn?.blockLists(slot);
    for (let c = 0; c < CELLS_PER_BLOCK; c++) {
      let n = this.head[slot * CELLS_PER_BLOCK + c];
      while (n >= 0) { const nx = this.nodeNext[n]; this.freeNode(n); n = nx; }
      this.head[slot * CELLS_PER_BLOCK + c] = -1;
    }
    this.bounds?.clearBlock(slot);
  }

  private freeSlot(slot: number): void {
    this.cellOnly[slot] = 0;
    this.slotByKey[this.blockKey[slot]] = -1;
    this.blockKey[slot] = -1;
    this.freeSlots.push(slot);
    this.freeSlots.sort((a, b) => b - a);
    while (this.blockCount > 0 && this.blockKey[this.blockCount - 1] < 0) this.blockCount--;
    this.rebuildActive();
    if (this.lodCompNext < this.lodCompN) this.lodDirty = true; // a plan is in flight: its queue may name this slot
  }

  /** Re-file every part of every loaded block (after the neighbour set changed: a block loaded next to existing ones). */
  private refileNeighbours(slot: number): void {
    const bx = this.blockKey[slot] >> 8, by = this.blockKey[slot] & 0xff;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        if (dx === 0 && dy === 0) continue;
        const x = bx + dx, y = by + dy;
        if (x < 0 || x > 255 || y < 0 || y > 255) continue;
        const ns = this.slotByKey[x << 8 | y];
        if (ns < 0) continue;
        for (let i = this.blockPartHead[ns]; i >= 0; i = this.nextInBlock[i]) this.fileSphere(i, slot);
      }
    }
  }

  /** Call after a block's slot exists and its neighbours may hold parts that reach into it (a block loaded late). */
  finishBlock(slot: number): void { this.refileNeighbours(slot); }

  // ===================================================================================================== cell filing
  private allocNode(): number {
    let n: number;
    if (this.freeNodes.length > 0) n = this.freeNodes.pop()!;
    else {
      if (this.nodeTop === this.nodePart.length) {
        const np = new Int32Array(this.nodeTop * 2); np.set(this.nodePart); this.nodePart = np;
        const nn = new Int32Array(this.nodeTop * 2); nn.set(this.nodeNext); this.nodeNext = nn;
      }
      n = this.nodeTop++;
    }
    this.nodeCount++;
    return n;
  }
  private freeNode(n: number): void { this.freeNodes.push(n); this.nodeCount--; }

  /** File part `i` into every loaded cell its sphere touches (only cells of block `only` when >= 0). */
  private fileSphere(i: number, only: number): void {
    const cx = this.cx[i], cz = this.cz[i], r = this.rad[i];
    const x0 = Math.floor((cx - r) / CELL_SIZE), x1 = Math.floor((cx + r) / CELL_SIZE);
    const z0 = Math.floor((cz - r) / CELL_SIZE), z1 = Math.floor((cz + r) / CELL_SIZE);
    const r2 = r * r;
    for (let gx = x0; gx <= x1; gx++) {
      const bx = gx >> 3;
      if (bx < 0 || bx > 255) continue;
      const rx = gx * CELL_SIZE;
      const ddx = cx < rx ? rx - cx : cx > rx + CELL_SIZE ? cx - rx - CELL_SIZE : 0;
      for (let gz = z0; gz <= z1; gz++) {
        const by = gz >> 3;
        if (by < 0 || by > 255) continue;
        const rz = gz * CELL_SIZE;
        const ddz = cz < rz ? rz - cz : cz > rz + CELL_SIZE ? cz - rz - CELL_SIZE : 0;
        if (ddx * ddx + ddz * ddz > r2) continue;
        const slot = this.slotByKey[bx << 8 | by];
        if (slot < 0 || (only >= 0 && slot !== only)) continue;
        const h = slot * CELLS_PER_BLOCK + (gx & 7) * 8 + (gz & 7);
        const n = this.allocNode();
        this.nodePart[n] = i; this.nodeNext[n] = this.head[h]; this.head[h] = n;
        this.boundFiled(h, i);
      }
    }
  }

  /** Drop cell nodes whose part has been freed (one pass over every live block's cells). */
  private purgeDeadNodes(): void {
    for (let a = 0; a < this.activeCount; a++) {
      const s = this.activeSlots[a];
      for (let c = 0; c < CELLS_PER_BLOCK; c++) {
        const h = s * CELLS_PER_BLOCK + c;
        let prev = -1;
        let n = this.head[h];
        while (n >= 0) {
          const nx = this.nodeNext[n];
          if (this.alive[this.nodePart[n]] === 0) {
            if (prev < 0) this.head[h] = nx; else this.nodeNext[prev] = nx;
            this.freeNode(n);
            this.bounds?.loosen(h);
          } else prev = n;
          n = nx;
        }
      }
    }
  }

  // ============================================================================================= env-cell filing (M2)
  /** Slot of the block a cell lives in, creating a cell-only block (no terrain) when none is loaded. -1 when every slot is taken. */
  ensureCellBlock(landblockId: number): number {
    const have = this.slotOf(landblockId);
    if (have >= 0) return have;
    const slot = this.addBlock(landblockId);
    if (slot >= 0) this.cellOnly[slot] = 1;
    return slot;
  }

  /** Mark a freshly added slot as held only by env cells (see `ensureCellBlock`). */
  markCellOnly(slot: number): void { if (slot >= 0) this.cellOnly[slot] = 1; }

  /** Env cells open in block `slot` (a block with any cannot be evicted or freed). */
  cellsInBlock(slot: number): number { return this.cellPins[slot]; }

  /** True when the slot exists only because env cells need it (no loader owns it). */
  isCellOnlyBlock(slot: number): boolean { return this.cellOnly[slot] === 1; }

  /** Env cells open (each owns its parts). */
  get liveCells(): number { return this.cellEntries.size; }

  hasCell(cellId: number): boolean { return this.cellEntries.has(cellId | 0); }

  /** Open cell `cellId` in block `slot` (from `ensureCellBlock`). False when it is already open or the slot is not live. */
  openCell(cellId: number, slot: number): boolean {
    const id = cellId | 0;
    if (this.cellEntries.has(id) || slot < 0 || this.blockKey[slot] < 0) return false;
    this.cellEntries.set(id, { slot, head: -1, lists: [], cx: 0, cy: 0, cz: 0, box: null, earlyAt: 0 });
    this.cellPins[slot]++;
    return true;
  }

  /**
   * Add one part OWNED by open cell `cellId`: filed in the owner's list and in every list of `extra` (full cell ids the part spills into), never in the
   * 24 m grid. `m` is the part's world matrix (block origin included). Returns the part index, or -1 (cell not open / invalid chain).
   */
  addCellPart(cellId: number, chain: number, m: ArrayLike<number>, originX: number, originY: number, originZ: number, flags = PART_CELL, punch = -1, extra: ArrayLike<number> | null = null): number {
    const id = cellId | 0;
    const e = this.cellEntries.get(id);
    if (!e) return -1;
    const i = this.newPart(e.slot, chain, m, originX, originY, originZ, flags | PART_CELL, punch);
    if (i < 0) return -1;
    this.nextInBlock[i] = e.head;
    e.head = i;
    if (flags & PART_CELL_MESH) { e.cx = this.cx[i]; e.cy = this.cy[i]; e.cz = this.cz[i]; e.box = this.worldBox(chain, m); }
    this.fileInCell(i, id, e);
    if (extra) for (let k = 0; k < extra.length; k++) { const o = extra[k] | 0; if (o !== id) this.fileInCell(i, o, e); }
    return i;
  }

  /** The 8 world corners of the box of chain `chain`'s bounds mesh (the mesh whose sphere bounds the part) through the part matrix `m` (x, y, z each), or null when the mesh carries no box (a test's store). */
  private worldBox(chain: number, m: ArrayLike<number>): Float64Array | null {
    const c = this.store.chains[chain];
    const mesh = c && c.boundsMesh >= 0 ? this.store.meshes[c.boundsMesh] : undefined;
    if (!mesh || mesh.bx0 === undefined || mesh.bx1 === undefined || mesh.by0 === undefined || mesh.by1 === undefined || mesh.bz0 === undefined || mesh.bz1 === undefined) return null;
    const out = new Float64Array(24);
    for (let k = 0; k < 8; k++) {
      const x = k & 1 ? mesh.bx1 : mesh.bx0, y = k & 2 ? mesh.by1 : mesh.by0, z = k & 4 ? mesh.bz1 : mesh.bz0;
      out[k * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
      out[k * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      out[k * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
    }
    return out;
  }

  /** Add every part of an object (`rec` from ModelLib.objectFor) as stab parts of open cell `cellId`; the parts are retained like `addObject`'s. Returns how many were added. */
  addCellObject(cellId: number, rec: ObjectRec, entry: ArrayLike<number>, flags = PART_CELL, extra: ArrayLike<number> | null = null, uvVel: Float32Array | null = null): number {
    let n = 0;
    const m = this.scratchM;
    this.curObj = rec.objId | 0;
    this.curRec = rec;
    for (const p of rec.parts) {
      mul4(m, entry, p.local);
      const i = this.addCellPart(cellId, p.chain, m, entry[12], entry[13], entry[14], flags, -1, extra);
      if (i >= 0) { n++; this.store.retainObject?.(rec); if (uvVel) this.scrollPart(i, uvVel, p.index); }
    }
    this.curRec = null;
    return n;
  }

  private fileInCell(i: number, listId: number, e: CellEntry): void {
    const n = this.allocNode();
    const key = listId | 0; // the lists are keyed by the id as a signed int32: always a Smi, so a lookup from a Uint32Array element allocates nothing
    this.nodePart[n] = i; this.nodeNext[n] = this.cellLists.get(key) ?? -1;
    this.cellLists.set(key, n);
    if (!e.lists.includes(listId)) e.lists.push(listId);
  }

  /**
   * Close cell `cellId`: free every part it owns (rows, matrix texture, object references) and every node of them in every list they were filed in.
   * The block slot is freed with it when the block was only held open by cells. False when the cell was not open.
   */
  removeCell(cellId: number): boolean {
    const id = cellId | 0;
    const e = this.cellEntries.get(id);
    if (!e) return false;
    let i = e.head;
    while (i >= 0) {
      const nx = this.nextInBlock[i];
      this.noteCover(i);
      this.alive[i] = 0; this.partGen[i]++; this.freeParts.push(i); this.parts.release(i); this.liveParts--;
      if (this.partPunchPlanes.size > 0) this.partPunchPlanes.delete(i);
      if (this.billCount > 0) this.dropBillboard(i);
      const r = this.partRec[i];
      if (r) { this.partRec[i] = null; this.store.releaseObject?.(r); }
      i = nx;
    }
    for (const listId of e.lists) {
      let prev = -1;
      const key = listId | 0;
      let n = this.cellLists.get(key) ?? -1;
      let head = n;
      while (n >= 0) {
        const nx = this.nodeNext[n];
        if (this.alive[this.nodePart[n]] === 0) {
          if (prev < 0) head = nx; else this.nodeNext[prev] = nx;
          this.freeNode(n);
        } else prev = n;
        n = nx;
      }
      if (head < 0) this.cellLists.delete(key); else this.cellLists.set(key, head);
    }
    this.cellEntries.delete(id);
    const slot = e.slot;
    if (--this.cellPins[slot] === 0 && this.cellOnly[slot] === 1 && this.blockKey[slot] >= 0) { this.freeBlockLists(slot); this.freeSlot(slot); } // a dynamic part may have been filed in the terrain-less block's grid lists
    this.store.collect?.();
    return true;
  }

  /** First node of a cell's list (-1: none). Walk with `nodePartAt` / `nodeNextAt`; claim each part with `claimPart` so it draws once per frame. */
  cellListHead(cellId: number): number {
    // The lists are keyed by `id | 0` (a Smi). `cellId >>> 0` on an id above 2^31 would make a new heap number per call (measured: 16 B each).
    const n = this.cellLists.get(cellId | 0);
    return n === undefined ? -1 : n;
  }
  /**
   * `cellListHead(ids[at])` for a typed array of cell ids (the host's `CellIdSet.ids`). Prefer this in the frame path: an id above 2^31 read from a
   * Uint32Array is a heap number as soon as it is passed to a function that is not inlined (16 B per call, measured), and here it never leaves this function.
   */
  cellListHeadAt(ids: Uint32Array, at: number): number {
    const n = this.cellLists.get(ids[at] | 0);
    return n === undefined ? -1 : n;
  }
  nodePartAt(n: number): number { return this.nodePart[n]; }
  nodeNextAt(n: number): number { return this.nodeNext[n]; }

  /**
   * The draw-once stamp, shared by every list (24 m cells and env cells): true the FIRST time part `i` is claimed in the frame `cull` began, false
   * after. A stab spilling into two drawn cells is therefore found twice and drawn once; call it between `cull` and the next `cull`.
   */
  claimPart(i: number): boolean {
    if (this.stamp[i] === this.frameStamp) return false;
    this.stamp[i] = this.frameStamp;
    return true;
  }

  /**
   * THE entry point every list walker calls for a part it is about to draw, after `claimPart(i)` returned true and the frustum and level tests
   * passed: marks a dynamic part's object in `dyn.drawnLastFrame` and returns the object's surface remap (null when it has none, and for every
   * static part). The 24 m grid walk in `cull` does this inline; the env-cell walk must call it. Order: `dyn.beginFrame()` before any walk,
   * `dyn.endFrame()` after all of them (grid and cells), or a bit set by a late walk is lost.
   */
  markDrawn(i: number): SurfaceRemap | null { return i < this.dynCap ? this.dyn!.partDrawn(i) : null; }

  // ----------------------------------------------------------------------------------------------- the cell frame (M2, A2.5)
  /** The indoor view's landscape backdrop clip (BackdropClip.ts): prepared once per indoor `cull`, tested by the landscape walks. */
  readonly backdrop = new BackdropClip();
  /** Which cells draw this frame and how (`setCellDraw`, called by `Acgl2.setCellFrame`): the ids are COPIED, the host reuses its sets. */
  private cellFrameOn = false;
  private cellMode = 0;
  private cellLandscape = true;
  /** The drawn cell ids as int32 (`id | 0`): a Uint32 read above 2^31 is a double, and passing one to a call boxes it. */
  private cellDraw = new Int32Array(64);
  private cellDrawN = 0;
  /** The light set (Lights block index, -1 none) each drawn cell's objects use, parallel to `cellDraw`; written by the host of the lights before `cull`. */
  private cellSetOf = new Int32Array(64);
  /** The k-th drawn cell's own geometry light set, or CELL_MESH_SET_UNSET (use the shared `cellMeshLightSet`). */
  private cellMeshSetOf = new Int32Array(64);
  /** The frame ambient the cells use instead of the host's (the sealed dungeon's white 0.2); null = the host's. */
  ambientOverride: Float32Array | null = null;

  /**
   * The outdoor doorway cull of this frame (the host's cell feed, `Acgl2.setCellFrame`): the cells it holds to the shown doorways skip the draw of a part outside every shown doorway
   * (retail draws a building's cells for an outdoor viewer only through the doorway polygons, PView::DrawPortal @ 005a5ab0). acgl2 has no stencil clip on cells, so this skip IS the clip, not a
   * no-op saving as it was at fdf0e334. Null: nothing is skipped. Read only on an
   * outdoor cell frame (mode 0 with the landscape); `clearCellDraw` drops it.
   */
  private doorway: DoorwayJudge | null = null;
  private readonly dwSphere = new Float64Array(4);
  setDoorway(j: DoorwayJudge | null): void { this.doorway = j; }
  get doorwayJudge(): DoorwayJudge | null { return this.doorway; }

  /** Take this frame's drawn cells. `mode` 0 outdoors, 1 indoor view, 2 dungeon; the landscape draws unless `landscape` is false or the mode is 2. */
  setCellDraw(mode: number, landscape: boolean, ids: ArrayLike<number>, count: number): void {
    if (count > this.cellDraw.length) {
      let n = this.cellDraw.length;
      while (n < count) n *= 2;
      this.cellDraw = new Int32Array(n); this.cellSetOf = new Int32Array(n); this.cellMeshSetOf = new Int32Array(n);
    }
    for (let k = 0; k < count; k++) { this.cellDraw[k] = ids[k] | 0; this.cellSetOf[k] = -1; this.cellMeshSetOf[k] = CELL_MESH_SET_UNSET; }
    this.cellDrawN = count; this.cellMeshLightSet = -1;
    this.cellMode = mode; this.cellLandscape = landscape; this.cellFrameOn = true;
  }

  /** The light set the drawn cells' GEOMETRY reads (-1: none). The cell program applies only dynamic lights from it (the static ones are baked): the viewer light. Reset by `setCellDraw`. */
  cellMeshLightSet = -1;

  /** Forget the cell frame: the world draws the landscape alone again (the host detached its feed). */
  clearCellDraw(): void { this.cellFrameOn = false; this.cellDrawN = 0; this.cellMode = 0; this.cellLandscape = true; this.doorway = null; }

  get cellFrameActive(): boolean { return this.cellFrameOn; }
  get cellFrameMode(): number { return this.cellMode; }
  /** Whether the landscape (terrain and the 24 m grid) draws this frame. */
  get landscapeDraws(): boolean { return !this.cellFrameOn || (this.cellMode !== 2 && this.cellLandscape); }
  get drawnCellCount(): number { return this.cellDrawN; }
  drawnCellAt(k: number): number { return this.cellDraw[k] >>> 0; }
  /** The k-th drawn cell's id as an int32 (`id | 0`): the allocation-free key of the world's cell tables and the bake cache. */
  drawnCellKey(k: number): number { return this.cellDraw[k]; }
  setDrawnCellLightSet(k: number, set: number): void { this.cellSetOf[k] = set; }
  /** Give the k-th drawn cell's GEOMETRY its own light set (-1: no light reaches it); a cell never given one draws with `cellMeshLightSet`. */
  setDrawnCellMeshSet(k: number, set: number): void { this.cellMeshSetOf[k] = set; }
  /** Forget every drawn cell's own geometry set (each frame's `prepareCells` starts from none: a set is a CONTENT choice of one frame's light list). */
  clearDrawnCellMeshSets(): void { this.cellMeshSetOf.fill(CELL_MESH_SET_UNSET, 0, this.cellDrawN); }
  /** The light set the k-th drawn cell's geometry is drawn with: its own when `setDrawnCellMeshSet` gave one this frame, else the shared `cellMeshLightSet`. */
  drawnCellMeshSet(k: number): number { const s = this.cellMeshSetOf[k]; return s === CELL_MESH_SET_UNSET ? this.cellMeshLightSet : s; }
  /** Write the world axis-aligned box of the k-th drawn cell's mesh (x0 y0 z0 x1 y1 z1) into `out`; false when the cell is not open or its mesh carries no box. */
  drawnCellBox(k: number, out: Float64Array): boolean {
    const e = this.cellEntries.get(this.cellDraw[k] | 0);
    const b = e?.box;
    if (!b) return false;
    let x0 = b[0], y0 = b[1], z0 = b[2], x1 = x0, y1 = y0, z1 = z0;
    for (let c = 1; c < 8; c++) {
      const x = b[c * 3], y = b[c * 3 + 1], z = b[c * 3 + 2];
      if (x < x0) x0 = x; else if (x > x1) x1 = x;
      if (y < y0) y0 = y; else if (y > y1) y1 = y;
      if (z < z0) z0 = z; else if (z > z1) z1 = z;
    }
    out[0] = x0; out[1] = y0; out[2] = z0; out[3] = x1; out[4] = y1; out[5] = z1;
    return true;
  }
  /** Write the world centre of the k-th drawn cell's mesh into `out`; false when the cell is not open. */
  drawnCellCentre(k: number, out: Float64Array): boolean {
    const e = this.cellEntries.get(this.cellDraw[k] | 0);
    if (!e) return false;
    out[0] = e.cx; out[1] = e.cy; out[2] = e.cz;
    return true;
  }

  /** Part indices in a cell's list, owned or spilled-in (tests). */
  cellListParts(cellId: number, out: number[] = []): number[] {
    for (let n = this.cellListHead(cellId); n >= 0; n = this.nodeNext[n]) out.push(this.nodePart[n]);
    return out;
  }

  /** Part indices cell `cellId` OWNS (its mesh part and its stabs), newest first (tests). */
  cellOwnedParts(cellId: number, out: number[] = []): number[] {
    const e = this.cellEntries.get(cellId | 0);
    if (e) for (let i = e.head; i >= 0; i = this.nextInBlock[i]) out.push(i);
    return out;
  }

  /** Part indices filed in one cell (tests). */
  cellParts(slot: number, cell: number, out: number[] = []): number[] {
    for (let n = this.head[slot * CELLS_PER_BLOCK + cell]; n >= 0; n = this.nodeNext[n]) out.push(this.nodePart[n]);
    return out;
  }

  // ================================================================================================ dynamic-part filing
  // The primitives DynamicParts.ts files a moving part with. They use the same 24 m grid, node pool and loaded-block test as `fileSphere`.

  /**
   * The cell lists (`slot * 64 + cell`) part `i`'s bounding sphere touches among the LOADED blocks, written to `out` in the order `fileSphere` would
   * file them. Returns how many there are, which can exceed `out.length` (only the first `out.length` are written: grow and call again). `pad` grows the radius (H4 `paddedFiling`).
   */
  dynTouchedCells(i: number, out: Int32Array, pad = 0): number {
    const cx = this.cx[i], cz = this.cz[i], r = this.rad[i] + pad;
    const x0 = Math.floor((cx - r) / CELL_SIZE), x1 = Math.floor((cx + r) / CELL_SIZE);
    const z0 = Math.floor((cz - r) / CELL_SIZE), z1 = Math.floor((cz + r) / CELL_SIZE);
    const r2 = r * r;
    let n = 0;
    for (let gx = x0; gx <= x1; gx++) {
      const bx = gx >> 3;
      if (bx < 0 || bx > 255) continue;
      const rx = gx * CELL_SIZE;
      const ddx = cx < rx ? rx - cx : cx > rx + CELL_SIZE ? cx - rx - CELL_SIZE : 0;
      for (let gz = z0; gz <= z1; gz++) {
        const by = gz >> 3;
        if (by < 0 || by > 255) continue;
        const rz = gz * CELL_SIZE;
        const ddz = cz < rz ? rz - cz : cz > rz + CELL_SIZE ? cz - rz - CELL_SIZE : 0;
        if (ddx * ddx + ddz * ddz > r2) continue;
        const slot = this.slotByKey[bx << 8 | by];
        if (slot < 0) continue;
        if (n < out.length) out[n] = slot * CELLS_PER_BLOCK + (gx & 7) * 8 + (gz & 7);
        n++;
      }
    }
    return n;
  }

  /** Slot of the loaded block containing world point (x, z), or -1. */
  dynBlockSlotAt(x: number, z: number): number {
    const bx = Math.floor(x / BLOCK_SIZE), by = Math.floor(z / BLOCK_SIZE);
    if (!(bx >= 0 && bx <= 255 && by >= 0 && by <= 255)) return -1; // written so NaN fails it too
    return this.slotByKey[bx << 8 | by];
  }

  /** File part `i` in cell list `h` (`slot * 64 + cell`). */
  dynLink(h: number, i: number): void {
    const n = this.allocNode();
    this.nodePart[n] = i; this.nodeNext[n] = this.head[h]; this.head[h] = n;
    this.boundFiled(h, i);
  }

  /** Remove part `i`'s node from cell list `h`; false when it was not there. */
  dynUnlink(h: number, i: number): boolean {
    let prev = -1;
    for (let n = this.head[h]; n >= 0; prev = n, n = this.nodeNext[n]) {
      if (this.nodePart[n] !== i) continue;
      if (prev < 0) this.head[h] = this.nodeNext[n]; else this.nodeNext[prev] = this.nodeNext[n];
      this.freeNode(n);
      this.bounds?.loosen(h);
      return true;
    }
    return false;
  }

  /**
   * File dynamic part `i` in env cell `cellId`'s list (the lists A2.2's `addCellPart` fills, keyed as `cellId | 0`). The cell need not be open: the
   * node waits in its list, and `removeCell` only frees nodes of dead parts, so a dynamic part survives its cell closing and reopening.
   */
  dynLinkCell(cellId: number, i: number): void {
    const n = this.allocNode();
    const key = cellId | 0;
    this.nodePart[n] = i; this.nodeNext[n] = this.cellLists.get(key) ?? -1;
    this.cellLists.set(key, n);
  }

  /** Remove part `i`'s node from env cell `cellId`'s list; false when it was not there. */
  dynUnlinkCell(cellId: number, i: number): boolean {
    const key = cellId | 0;
    let prev = -1;
    for (let n = this.cellLists.get(key) ?? -1; n >= 0; prev = n, n = this.nodeNext[n]) {
      if (this.nodePart[n] !== i) continue;
      // An emptied list keeps its key (head -1): deleting and re-adding keys as an object walks between cells would churn the Map's table, an allocation per rehash.
      if (prev < 0) this.cellLists.set(key, this.nodeNext[n]); else this.nodeNext[prev] = this.nodeNext[n];
      this.freeNode(n);
      return true;
    }
    return false;
  }

  /** Cell lists in a block (`dynTouchedCells`' `h` values are `slot * CELLS_PER_BLOCK + cell`). */
  static readonly CELLS_PER_BLOCK = CELLS_PER_BLOCK;

  // ===================================================================================================== frame: cull
  /**
   * The viewer's block changed (or terrain was added): plan the terrain LOD changes. A block with no mesh yet always builds one at once (it
   * would otherwise be a hole). A block that only CHANGES level is queued; the queue is grouped into connected components (8-neighbour
   * adjacency among the changing blocks) ordered nearest-first from the viewer's block, and `runLodPlan` builds a component's meshes
   * (at most LOD_BUILDS_PER_FRAME per frame) and then switches the WHOLE component in one frame. A block's mesh and seam depend only on its
   * own offset from the viewer, so a switched block next to a block still on its old mesh is the one way to open a crack: components are
   * closed under adjacency, so that pair never exists (a changing block next to a non-changing one is consistent by construction).
   * This allocates once per plan (block count bounded); a frame that only continues a plan allocates only for the meshes it builds.
   */
  private planLods(bx: number, by: number): void {
    for (let i = 0; i < this.lodQLen; i++) { this.lodMark[this.lodQ[i]] = 0; this.lodTarget[this.lodQ[i]] = null; }
    this.lodQLen = 0; this.lodCompN = 0; this.lodCompNext = 0;
    const cand: number[] = [];
    const dist = (s: number): number => {
      const k = this.blockKey[s];
      const dx = (k >> 8) - bx, dy = (k & 0xff) - by;
      return Math.max(Math.abs(dx), Math.abs(dy)) * 1e6 + dx * dx + dy * dy;
    };
    for (let a = 0; a < this.activeCount; a++) {
      const s = this.activeSlots[a];
      if (!this.blockHasTerrain[s]) continue;
      const t = this.terrain[s];
      if (!t) continue;
      const k = this.blockKey[s];
      const lod = farLodBlock(this.scheme, (k >> 8) - bx, (k & 0xff) - by);
      if (!t.current) { this.applyLod(s, lod); continue; }
      if (t.curKey === this.lodKey(lod)) continue;
      this.lodTarget[s] = lod; this.lodMark[s] = 1; cand.push(s);
    }
    if (cand.length === 0) return;
    const d = new Map<number, number>();
    for (const s of cand) d.set(s, dist(s));
    cand.sort((x, y) => d.get(x)! - d.get(y)!);
    const stack = this.lodStack;
    for (const root of cand) {
      if (this.lodMark[root] !== 1) continue;
      const start = this.lodQLen;
      let sp = 0;
      stack[sp++] = root; this.lodMark[root] = 2;
      const members: number[] = [];
      while (sp > 0) {
        const s = stack[--sp];
        members.push(s);
        const k = this.blockKey[s];
        const kx = k >> 8, ky = k & 0xff;
        for (let ox = -1; ox <= 1; ox++) {
          for (let oy = -1; oy <= 1; oy++) {
            if ((ox | oy) === 0) continue;
            const nx = kx + ox, ny = ky + oy;
            if (nx < 0 || ny < 0 || nx > 255 || ny > 255) continue;
            const ns = this.slotByKey[nx << 8 | ny];
            if (ns >= 0 && this.lodMark[ns] === 1) { this.lodMark[ns] = 2; stack[sp++] = ns; }
          }
        }
      }
      members.sort((x, y) => d.get(x)! - d.get(y)!);
      for (const m of members) this.lodQ[this.lodQLen++] = m;
      this.lodCompEnd[this.lodCompN++] = start + members.length;
    }
  }

  /** Continue the LOD plan: build the next component's missing meshes within the frame's budget, then switch the whole component at once. */
  private runLodPlan(): void {
    let budget = LOD_BUILDS_PER_FRAME;
    while (this.lodCompNext < this.lodCompN) {
      const start = this.lodCompNext === 0 ? 0 : this.lodCompEnd[this.lodCompNext - 1];
      const end = this.lodCompEnd[this.lodCompNext];
      for (let i = start; i < end; i++) {
        const s = this.lodQ[i];
        const t = this.terrain[s];
        const lod = this.lodTarget[s];
        if (!t || !lod || t.meshes.has(this.lodKey(lod))) continue;
        if (budget <= 0) return; // the rest of this component builds next frame; nothing of it has switched yet
        budget--;
        this.buildLod(s, lod);
      }
      for (let i = start; i < end; i++) {
        const s = this.lodQ[i];
        const lod = this.lodTarget[s];
        if (lod && this.terrain[s]) this.applyLod(s, lod);
        this.lodMark[s] = 0; this.lodTarget[s] = null;
      }
      this.lodCompNext++;
    }
  }
  private readonly lodQ = new Int32Array(MAX_BLOCKS);
  private lodQLen = 0;
  private readonly lodCompEnd = new Int32Array(MAX_BLOCKS);
  private lodCompN = 0;
  private lodCompNext = 0;
  private readonly lodMark = new Uint8Array(MAX_BLOCKS);
  private readonly lodStack = new Int32Array(MAX_BLOCKS);
  private readonly lodTarget: Array<BlockLod | null> = new Array(MAX_BLOCKS).fill(null);
  /** Blocks still waiting for their LOD switch (tests, stats). */
  get lodQueued(): number { return this.lodCompNext >= this.lodCompN ? 0 : this.lodQLen - (this.lodCompNext === 0 ? 0 : this.lodCompEnd[this.lodCompNext - 1]); }

  /**
   * The CPU half of a frame: frustum, cull, LOD pick, then the retail list fill (`ListFill`). No GL. Returns nothing; `opaqueList/opaqueCount`,
   * `alphaList/alphaCount`, `listStats` and `stats` hold the result.
   */
  cull(f: FrameInputLike): void {
    const t0 = this.profiling ? now() : 0; // performance.now() boxes a heap number per call: timing is opt-in so the frame stays allocation-free
    const st = this.stats;
    st.partsTested = 0; st.partsDrawn = 0; st.blocksDrawn = 0; st.cellsWalked = 0; st.shadowCasters = 0;
    st.waterCellsDrawn = 0; st.skyGradientDrawn = 0; st.envCellsDrawn = 0; st.envStaticsDrawn = 0; st.doorwayTested = 0; st.doorwayCulled = 0;
    if (++this.frameStamp > STAMP_LIMIT) { this.stamp.fill(-1); this.frameStamp = 1; } // wrap-safe: stamps live in an Int32Array
    const stampNow = this.frameStamp;
    this.frustum.setFromViewProj(f.view, f.proj);
    const cam = f.cameraPos;
    const camX = cam[0], camY = cam[1], camZ = cam[2];
    // The terrain detail rings centre on the distance anchor's block (the character, in coarse blocks with hysteresis), so turning the camera on its boom never re-plans them;
    // with no anchor (before login, after logout, Map View) they follow the camera's block. Int32 reads: no double crosses a call.
    const ab = f.anchorBlock;
    const anchored = ab !== undefined;
    const vbx = anchored ? ab[0] : Math.floor(camX / BLOCK_SIZE), vby = anchored ? ab[1] : Math.floor(camZ / BLOCK_SIZE);
    const farShading = f.farShading === true;
    if (farShading !== this.fullResFarNormals) { this.fullResFarNormals = farShading; this.lodDirty = true; } // before any block is built below; the key carries the mode, so every reduced block re-plans
    const scheme = f.farLodScheme ?? 'retail';
    if (scheme !== this.scheme) { this.scheme = scheme; this.lodDirty = true; } // the Distant Terrain Detail row changed: every block re-plans its level
    if (this.lodDirty || vbx !== this.viewerBX || vby !== this.viewerBY || anchored !== this.planAnchored) {
      this.viewerBX = vbx; this.viewerBY = vby; this.planAnchored = anchored; this.lodDirty = false;
      this.planLods(vbx, vby);
    }
    if (this.lodCompNext < this.lodCompN) this.runLodPlan();
    const degMul = f.degMul < -1 ? -1 : f.degMul > 1 ? 1 : f.degMul;
    const hostOd = f.objectDistance2dSq;
    if (hostOd !== undefined) { this.odSq = hostOd; this.odMul = NaN; } // the host's controller value (retail never derives it from the bias slider): the derived cache below is stale after it
    else if (degMul !== this.odMul) { this.odMul = degMul; this.odSq = World.objectDistance2dSq(degMul); } // allocates only when deg_mul changes
    const objDist2dSq = this.odSq;
    const dyn = this.dyn;
    if (dyn !== null) dyn.beginFrame();
    const dd = f.degradeDistance === undefined ? DEFAULT_DEGRADE_DISTANCE : f.degradeDistance;
    const fill = this.fill;
    this.fadeOn = (f.detailFade === true || this.fadeTrackOnly) && f.timeSec !== undefined; this.fadingParts = 0;
    fill.begin();
    const cells = this.cellFrameOn && this.cellDrawN > 0;
    if (cells) fill.beginIndoor(this.cellDrawN);
    // The frame's doubles go through a typed array, not call arguments: a non-inlined call boxes every double argument (a HeapNumber each) and the budget
    // that inlines the halves into `cull` is small (measured A2.5, and again A4.1 when the fill grew this function).
    const fv = this.fv;
    fv[FV_CAM_X] = camX; fv[FV_CAM_Y] = camY; fv[FV_CAM_Z] = camZ; fv[FV_DEG_MUL] = degMul; fv[FV_OBJ_DIST2] = objDist2dSq; fv[FV_DEGRADE_DIST] = dd; fv[FV_TIME] = f.timeSec ?? 0;
    // Detail decisions (degrade level, the level that hides a part, the billboard level, which point a distance is measured to) measure from the CHARACTER when the host feeds the distance anchor, so turning
    // the camera on its boom changes none of them; the camera slots above stay for what is view geometry (the frustum, the sort key, the billboard heading). No anchor (before login, Map View): the camera.
    const ac = f.anchorChar;
    if (ac !== undefined) { fv[FV_VIEW_X] = ac[0]; fv[FV_VIEW_X + 1] = ac[1]; fv[FV_VIEW_X + 2] = ac[2]; this.viewOff = FV_VIEW_X; }
    else { fv[FV_VIEW_X] = camX; fv[FV_VIEW_X + 1] = camY; fv[FV_VIEW_X + 2] = camZ; this.viewOff = 0; }
    // Only when the frame draws the landscape: an env-cell-only frame (a dungeon view) draws no outdoor part, so posing them would dirty rows for nothing.
    // Safe with the version scheme: bbLast* only advances inside the pass, so the first pass after the landscape returns sees the camera it last posed for.
    if (this.reuseStatic) this.noteCameraState();
    if (this.billCount > 0 && this.landscapeDraws) this.orientBillboards(camX, camY, camZ, degMul, objDist2dSq, dd);
    // The indoor view's backdrop clip: with the openings bounded, the landscape walks skip what lies wholly outside every opening (BackdropClip.ts).
    const bd = this.cellMode === 1 && this.landscapeDraws && this.backdrop.prepare(f.view, f.proj, f.cameraPos, this.cx, this.cy, this.cz, this.rad) ? this.backdrop : null;
    this.probeCount = 0; this.dropCount = 0;
    if (this.landscapeDraws) this.cullLandscape(stampNow, bd);
    if (this.landscapeDraws && this.wideN > 0) this.cullWide(stampNow, camX, camZ, bd);
    else { this.wideDrawn = 0; this.wideNoCell = 0; }
    this.cellClipOn = false; // set by cullCells when this frame's cells draw clipped
    this.earlyFrames++;
    if (cells) this.cullCells(stampNow, f.cameraPos, bd);
    fill.cam[0] = camX; fill.cam[1] = camZ;
    fill.finish(this.store.batches, this.landscapeDraws, this.cellMode === 1);
    if (dyn !== null) dyn.endFrame(); // after BOTH walks: a bit a walk set is published here
    st.records = this.opaqueCount;
    st.alphaRecords = this.alphaCount;
    if (this.profiling) st.cullMs = now() - t0;
  }

  /**
   * A part's first visit in a frame: frustum test, retail degrade level, CYpt, and its surface kinds for the planner. True when the part draws. The caller has
   * already stamped it (so it is tested once however many cell lists hold it) and counts `partsTested`.
   */
  private visitPart(i: number, cellWalk: boolean): boolean {
    const st = this.stats, fill = this.fill, fv = this.fv;
    if (!this.frustum.sphereVisible(this.cx[i], this.cy[i], this.cz[i], this.rad[i])) { fill.markHidden(i); return false; }
    const lib = this.store;
    const chain = lib.chains[this.chainOf[i]];
    this.distanceOf(i, this.viewOff);
    const deg = chain.degrades;
    // selectDegradeLevel (degrade.ts) with no forced level, written out here: called from this depth it is past V8's inlining budget, and a call that is not inlined boxes
    // its double arguments (a heap number each, per part per frame). `pickLevel` below still calls the shared function; a test pins the two to the same level.
    let level = 0;
    if (deg && (this.flags[i] & PART_NO_DEGRADE) === 0) { // PART_NO_DEGRADE: the local player's own parts stay at level 0 (CPhysicsPart::UpdateViewerDistance @ 0050e030)
      if (this.viewOff !== 0) level = this.bandedLevel(i, deg); // measured from the character, with the band (`bandedLevel`); the walk below is today's rule for a frame without an anchor
      else {
        const raw = fv[FV_RAW];
        const n = deg.length, bias = fv[FV_DEG_MUL];
        const shifted = Math.abs(raw * this.invScale[i]) - fv[FV_DEGRADE_DIST];
        const d = shifted >= 0 ? shifted : 0;
        level = n === 0 ? 0 : n - 1;
        if (bias >= 0) {
          for (let k = 0; k < n; k++) { const l = deg[k]; if (d < l.idealDist - (l.idealDist - l.maxDist) * bias) { level = k; break; } }
        } else {
          for (let k = 0; k < n; k++) { const l = deg[k]; if (d < (l.idealDist - l.minDist) * bias + l.idealDist) { level = k; break; } }
        }
        this.bandLvl[i] = level; // the band's history stays current while there is no anchor, so an anchor that appears (login, Map View closing) continues from the level the part has
      }
    }
    const mi = chain.levelMesh[level];
    if (mi < 0) { fill.markHidden(i); return false; }
    const fl = this.flags[i];
    if ((fl & PART_UNDRAWN) !== 0) {
      // translucency 1: CPhysicsPart::Draw @ 0050d7a0 returns before drawing (A4.0), so no record and no `partsDrawn`; but the part passed the frustum and the level pick, so
      // `drawnLastFrame` (visibility, the bit a host gates animation on) still reads it as drawn: a fade-in from t = 1 must keep ticking to lower t.
      this.markDrawn(i);
      fill.markHidden(i);
      return false;
    }
    const mesh = lib.meshes[mi];
    st.partsDrawn++;
    const fadeFrom = this.fadeOn && deg ? this.fadeVisit(i, level, chain, mi) : -1; // V4: the old level's mesh while the part cross-fades, else -1
    if (i < this.dynCap) this.dyn!.noteDrawnLevel(i, level); // A5.3: what a pick may hit is what this frame drew, at this level
    const rm = this.markDrawn(i); // the drawn bit and the surface remap of a dynamic part (null for a static one): the contract of every list walk
    // CYpt is the distance BEFORE the degrade rule's 1 / scale (CPhysicsPart::UpdateViewerDistance @ 0050e030 stores it, then divides by the scale for get_degrade).
    // It orders the draw list, which is view geometry: it always measures from the camera, whatever point the level pick measured from.
    if (this.viewOff !== 0) this.distanceOf(i, 0);
    fill.key[0] = fv[FV_RAW]; // by array: a double argument would be boxed
    fill.setPart(i, lib.batches, mesh.batchStart, mesh.batchEnd, mesh.ordered, rm, rm !== null ? this.dyn!.ordinalOf(i) : -1, cellWalk, (fl & PART_FADED) !== 0);
    if (fadeFrom >= 0) { const old = lib.meshes[fadeFrom]; fill.setFade(i, lib.batches, old.batchStart, old.batchEnd, this.fadeStepOut); this.fadingParts++; }
    return true;
  }

  /** V4: forget a row's level history (a new part, or a recycled dynamic row: DynamicParts.addObject), so the next object on it starts with no fade. */
  resetFadeState(i: number): void {
    this.lastLvl[i] = 255; this.fadeFrom[i] = 255; this.lastSeen[i] = -1e30; this.bandLvl[i] = 255;
  }

  private fadeStepOut = 0;
  /**
   * V4: the detail-level cross-fade bookkeeping of one drawn part (`this.fadeOn`, a chain with degrade levels). Returns the mesh index of the level it is fading FROM, or -1 (no
   * fade: the part draws its level alone, as retail does), leaving the fade step in `fadeStepOut`. A fade starts when the part's level differs from the level it was last drawn at
   * and it was drawn within `DETAIL_FADE_SEEN_S` (a part that was out of view comes back without one); it runs `DETAIL_FADE_S` from the switch. A level that changes again mid-fade
   * restarts the fade from the level last drawn. Either level being a billboard mode (2-5) never fades: a billboard's matrix row is re-oriented for its own level only, so the
   * other level would draw with the wrong orientation. A part that is fading is re-visited every frame (`reuseGen` is held at 0 by the caller). Allocates nothing and takes no
   * double argument (the frame clock arrives through `fv`).
   */
  private fadeVisit(i: number, level: number, chain: ChainRec, mi: number): number {
    const t = this.fv[FV_TIME];
    const last = this.lastLvl[i], seen = this.lastSeen[i];
    this.lastLvl[i] = level; this.lastSeen[i] = t;
    if (this.fadeTrackOnly) { this.fadeFrom[i] = 255; return -1; } // history only: no fade yet
    let from = this.fadeFrom[i];
    const gap = t - seen;
    if (from !== 255 && (last !== level || !(gap >= 0 && gap <= DETAIL_FADE_SEEN_S))) from = 255; // the level moved again, or the part was out of view: the running fade ends
    if (from === 255) {
      if (last === 255 || last === level || !(gap >= 0 && gap <= DETAIL_FADE_SEEN_S)) return -1;
      from = last; this.fadeFrom[i] = from; this.fadeT0[i] = t;
    }
    // detailFadeStep written out (a call with a double argument that V8 does not inline boxes a heap number per part per frame; a test pins the two to the same step)
    const e = t - this.fadeT0[i];
    let step = -1;
    if (e >= 0 && e < DETAIL_FADE_S) { step = Math.floor((e / DETAIL_FADE_S) * DETAIL_FADE_STEPS); if (step > DETAIL_FADE_STEPS - 1) step = DETAIL_FADE_STEPS - 1; }
    const deg = chain.degrades!;
    const om = from < chain.levelMesh.length ? chain.levelMesh[from] : -1;
    if (step < 0 || om < 0 || om === mi || from >= deg.length || level >= deg.length || isBillboardMode(deg[from].degradeMode) || isBillboardMode(deg[level].degradeMode)) { this.fadeFrom[i] = 255; return -1; }
    this.fadeStepOut = step;
    return om;
  }

  /** The land cell (block slot and cell index) that owns building part `i`, written to `ownSlot` / `ownCell`: the cell of the object origin when the part's sphere reaches it, else the cell of the part's centre. False when that block is not loaded. */
  private ownerOf(i: number): boolean {
    const ox = this.ox[i], oz = this.oz[i];
    let gx = Math.floor(ox / CELL_SIZE), gz = Math.floor(oz / CELL_SIZE);
    const cx = this.cx[i], cz = this.cz[i], r = this.rad[i];
    const rx = gx * CELL_SIZE, rz = gz * CELL_SIZE;
    const ddx = cx < rx ? rx - cx : cx > rx + CELL_SIZE ? cx - rx - CELL_SIZE : 0;
    const ddz = cz < rz ? rz - cz : cz > rz + CELL_SIZE ? cz - rz - CELL_SIZE : 0;
    if (ddx * ddx + ddz * ddz > r * r) { gx = Math.floor(cx / CELL_SIZE); gz = Math.floor(cz / CELL_SIZE); }
    const bx = gx >> 3, by = gz >> 3;
    if (bx < 0 || bx > 255 || by < 0 || by > 255) return false;
    const slot = this.slotByKey[bx << 8 | by];
    if (slot < 0) return false;
    this.ownSlot = slot; this.ownCell = (gx & 7) * 8 + (gz & 7);
    return true;
  }
  private ownSlot = 0;
  /** The frame's doubles (see `cull`) and the last part distance. */
  private readonly fv = new Float64Array(12);
  private ownCell = 0;

  /** H12: does this frame's camera state (the six frustum planes and the frame's degrade doubles) equal the last frame's? If not, a new `camGen` (no part's last visit counts any more). */
  private noteCameraState(): void {
    const k = this.camKey, pl = this.frustum.planes, fv = this.fv;
    let same = true;
    for (let a = 0; a < 24; a++) if (k[a] !== pl[a]) { same = false; k[a] = pl[a]; }
    for (let a = 0; a < 6; a++) if (k[24 + a] !== fv[a]) { same = false; k[24 + a] = fv[a]; }
    for (let a = 0; a < 3; a++) if (k[30 + a] !== fv[FV_VIEW_X + a]) { same = false; k[30 + a] = fv[FV_VIEW_X + a]; } // the detail pick's viewpoint: the character moves, the camera may not
    if (same) return;
    if (++this.camGen > 0x3fffffff) { this.reuseGen.fill(0); this.camGen = 1; }
  }

  /** Scratch sphere (x, y, z, radius) for the landscape walk's block and cell tests. */
  private readonly ball = new Float64Array(4);

  /** `cellBounds`: fit block `slot`'s loose boxes on its turn, then true when the box of everything filed in it is off screen. */
  private blockBoundOut(bounds: CellBounds, slot: number, stampNow: number): boolean {
    if (bounds.loose[slot] !== 0 && ((stampNow + slot) & (BOUND_TIDY_FRAMES - 1)) === 0) bounds.tidy(slot, this.head, this.nodePart, this.nodeNext, this.cx, this.cy, this.cz, this.rad);
    return boxOut(bounds.block, slot * 6, this.frustum.planes);
  }

  /**
   * The landscape half of `cull`: every active block's terrain, punch and 24 m grid parts. A method of its own (not inline in `cull`) so the optimizer's inlining
   * budget is spent per half: with both halves in one body a call in the hot loop stopped being inlined and boxed a number per frame (measured, A2.5).
   * A visible part is a candidate in EVERY visited cell that holds it (the planner draws it at the first in ring order); a building part only in its owner cell.
   */
  private cullLandscape(stampNow: number, bd: BackdropClip | null): void {
    const st = this.stats, fr = this.frustum, fill = this.fill, bounds = this.bounds, ball = this.ball;
    for (let a = 0, na = this.activeCount; a < na; a++) {
      const slot = this.activeSlots[a];
      const bx0 = this.blockOrigins[slot * 3], bz0 = this.blockOrigins[slot * 3 + 2];
      const minY = this.blockMinY[slot], maxY = this.blockMaxY[slot];
      const midY = (minY + maxY) * 0.5;
      const halfH = (maxY - minY) * 0.5;
      const blockR = Math.sqrt(2 * 96 * 96 + (halfH + OBJECT_HEIGHT_PAD) * (halfH + OBJECT_HEIGHT_PAD));
      // The block's and cells' spheres go through a typed array: a call with computed doubles that V8 stops inlining boxes them, every block of every frame.
      ball[0] = bx0 + 96; ball[1] = midY; ball[2] = bz0 + 96; ball[3] = blockR;
      if (!sphereVisibleIn(fr, ball)) continue;
      st.blocksDrawn++;
      const tr = this.terrain[slot];
      if (tr && tr.current && !(bd !== null && bd.blockOut(bx0, bz0, BLOCK_SIZE, minY, maxY))) { fill.pushPre(PIPE_LAND, -1, slot, 0, tr.current.rec.firstIndex, tr.current.rec.indexCount); st.waterCellsDrawn += this.blockWaterCells[slot]; }
      // Real bounds (`cellBounds`): the terrain record above keeps today's padded-sphere rule; only the parts' cells are cut here.
      if (bounds !== null && this.blockBoundOut(bounds, slot, stampNow)) continue;
      const cellR = Math.sqrt(2 * 12 * 12 + (halfH + OBJECT_HEIGHT_PAD) * (halfH + OBJECT_HEIGHT_PAD));
      ball[3] = cellR; // ball[1] is still midY
      for (let c = 0; c < CELLS_PER_BLOCK; c++) {
        let n = this.head[slot * CELLS_PER_BLOCK + c];
        if (n < 0) continue;
        if (bounds !== null && boxOut(bounds.cell, (slot * CELLS_PER_BLOCK + c) * 6, fr.planes)) continue;
        const ccx = bx0 + (c >> 3) * CELL_SIZE + 12, ccz = bz0 + (c & 7) * CELL_SIZE + 12;
        ball[0] = ccx; ball[2] = ccz;
        if (!sphereVisibleIn(fr, ball)) continue;
        st.cellsWalked++;
        for (; n >= 0; n = this.nodeNext[n]) {
          const i = this.nodePart[n];
          let vis: boolean;
          if (this.stamp[i] === stampNow) vis = fill.visible(i);
          else if (bd !== null && bd.partOut(i)) vis = false; // wholly outside every opening of the indoor view: not listed, and not stamped (an env-cell walk may still visit it)
          else {
            this.stamp[i] = stampNow;
            st.partsTested++;
            if (this.reuseStatic && this.reuseGen[i] === this.camGen) { vis = fill.visible(i); if (vis) st.partsDrawn++; this.reuseHits++; } // H12: the camera state this part was last visited under is this one
            else {
              vis = this.visitPart(i, false);
              if (this.reuseStatic) this.reuseGen[i] = i >= this.dynCap && !(this.fadeOn && this.fadeFrom[i] !== 255) && !(this.doorwayProbes !== null && this.partGate.size > 0 && this.partGate.has(i)) ? this.camGen : 0; // V4: a fading part is visited again next frame whatever the camera does; a keyed doorway part too (the hidden-doorway rule files its probe and judges its verdict in the visit, and a still camera would skip it for good)
            }
            if (vis) {
              const pun = this.punchOf[i];
              if (pun >= 0) this.pushPunch(fill, i, pun);
              if (this.flags[i] & PART_BUILDING) {
                // A building is drawn from its owner cell only (retail's CLandCell::building), wherever it was first found.
                if (this.ownerOf(i)) fill.setBuilding(this.ownSlot, this.ownCell, i); else fill.setBuilding(slot, c, i);
                continue;
              }
            }
          }
          if (vis && (this.flags[i] & PART_BUILDING) === 0) fill.addToLandCell(slot, c, i);
        }
      }
    }
  }


  /**
   * One punch range as its two passes (the planner sorts every mark ahead of every erase, after all the terrain): the MARK depth-tests the doorway polygon against the terrain and
   * stamps the stencil bit where it is in front, the ERASE then writes the far plane under that bit only. A doorway the terrain hides is marked nowhere and erases nothing
   * (the pre-acgl2 build's two-pass punch, world/PortalPunch.ts at fdf0e334).
   */
  private pushPunchPasses(fill: ListFill, part: number, first: number, count: number): void {
    fill.pushPre(PIPE_PUNCH_MARK, -1, part, 0, first, count);
    fill.pushPre(PIPE_PUNCH, -1, part, 0, first, count);
  }

  /**
   * Push a landscape part's punch: the whole range, or (a building doorway punch with `sides`) only the polygons whose enterable side the camera is on,
   * the test `gateOpen` (world-geom) makes for the three path and retail's `ConstructView @ 005a59a0` makes before it draws the portal polygon.
   */
  private pushPunch(fill: ListFill, i: number, pun: number): void {
    const planes = this.partPunchPlanes.get(i);
    const first = this.punchFirst[pun];
    if (planes === undefined) { this.pushPunchPasses(fill, i, first, this.punchCount[pun]); return; }
    const fv = this.fv, cx = fv[FV_CAM_X], cy = fv[FV_CAM_Y], cz = fv[FV_CAM_Z];
    // The hidden-doorway rule: a building doorway polygon (a part with a key base, outdoors only) is probed this frame; one that drew no samples last frame pushes no pass.
    const dp = this.doorwayProbes, base = dp !== null && this.cellMode === 0 ? this.partGate.get(i) : undefined;
    const portals = base === undefined ? null : this.punchPortals[pun];
    // The verdict is per KEY (one doorway = one query around all its polygons): a doorway is judged only when EVERY side-open polygon of it in this part is wholly in view.
    // One clipped polygon (zero samples there mean off-screen, not occluded) un-judges the whole doorway, whatever order the polygons come in.
    let clipped = false;
    if (portals !== null) {
      for (let k = 0; k + PUNCH_SIDE_STRIDE - 1 < planes.length; k += PUNCH_SIDE_STRIDE) {
        if (!punchSideOpen(planes, k, cx, cy, cz)) continue;
        const pi = k / PUNCH_SIDE_STRIDE;
        if (!this.polygonInView(i, pi)) { this.clipMark[portals[pi]] = 1; clipped = true; }
      }
    }
    for (let k = 0; k + PUNCH_SIDE_STRIDE - 1 < planes.length; k += PUNCH_SIDE_STRIDE) {
      if (!punchSideOpen(planes, k, cx, cy, cz)) continue;
      if (portals !== null) {
        const p = portals[k / PUNCH_SIDE_STRIDE], key = base! + p;
        if (this.clipMark[p] === 0) {
          this.addProbe(key, i, first + planes[k], planes[k + 1]);
          dp!.note(key);
          if (dp!.hidden(key)) continue;
        } else { dp!.drop?.(key); this.noteDropped(key); } // clipped by the view (or no sphere): never judged, a stale verdict is dropped (open)
      }
      this.pushPunchPasses(fill, i, first + planes[k], planes[k + 1]);
    }
    if (clipped) this.clipMark.fill(0);
  }

  private noteDropped(key: number): void {
    if (this.dropCount === this.dropKeys.length) { const g = new Int32Array(this.dropCount * 2); g.set(this.dropKeys); this.dropKeys = g; }
    this.dropKeys[this.dropCount++] = key;
  }

  /** Remove this frame's probes of every doorway a clipped part dropped (a doorway whose other part is wholly in view must still not be judged this frame). */
  private purgeDropped(): void {
    const r = this.probeRecs, k = this.probeKeys, n = this.probeCount;
    let w = 0;
    for (let a = 0; a < n; a++) {
      let dropped = false;
      for (let d = 0; d < this.dropCount; d++) if (this.dropKeys[d] === k[a]) { dropped = true; break; }
      if (dropped) continue;
      if (w !== a) { k[w] = k[a]; r[w * REC_INTS + 2] = r[a * REC_INTS + 2]; r[w * REC_INTS + 4] = r[a * REC_INTS + 4]; r[w * REC_INTS + 5] = r[a * REC_INTS + 5]; }
      w++;
    }
    this.probeCount = w;
  }

  /** The doorway polygon's whole bounding sphere lies inside all six frustum planes (a polygon at the screen edge draws no samples for want of view, not for occlusion). */
  private polygonInView(part: number, pi: number): boolean {
    const sp = this.partSpheres.get(part);
    if (sp === undefined) return false;
    const o = pi * 4, p = this.frustum.planes, x = sp[o], y = sp[o + 1], z = sp[o + 2], r = sp[o + 3];
    for (let a = 0; a < 24; a += 4) if (p[a] * x + p[a + 1] * y + p[a + 2] * z + p[a + 3] < r) return false;
    return true;
  }

  private addProbe(key: number, part: number, first: number, count: number): void {
    if (this.probeCount === this.probeKeys.length) {
      const n = this.probeCount * 2;
      const r = new Int32Array(n * REC_INTS); r.set(this.probeRecs); this.probeRecs = r;
      const kk = new Int32Array(n); kk.set(this.probeKeys); this.probeKeys = kk;
    }
    const o = this.probeCount * REC_INTS;
    this.probeRecs[o] = 0; this.probeRecs[o + 1] = -1; this.probeRecs[o + 2] = part; this.probeRecs[o + 3] = 0; this.probeRecs[o + 4] = first; this.probeRecs[o + 5] = count;
    this.probeKeys[this.probeCount++] = key;
  }

  /** Sort this frame's probe records by doorway key (a doorway's polygons may come from several parts), so one query wraps one doorway's draws. A stable insertion sort: a frame holds a few dozen. */
  sortProbes(): void {
    if (this.dropCount > 0) this.purgeDropped();
    const n = this.probeCount, r = this.probeRecs, k = this.probeKeys;
    for (let a = 1; a < n; a++) {
      const key = k[a];
      let b = a - 1;
      if (k[b] <= key) continue;
      const t0 = r[a * REC_INTS + 2], t1 = r[a * REC_INTS + 4], t2 = r[a * REC_INTS + 5];
      while (b >= 0 && k[b] > key) {
        k[b + 1] = k[b];
        r[(b + 1) * REC_INTS + 2] = r[b * REC_INTS + 2]; r[(b + 1) * REC_INTS + 4] = r[b * REC_INTS + 4]; r[(b + 1) * REC_INTS + 5] = r[b * REC_INTS + 5];
        b--;
      }
      k[b + 1] = key;
      r[(b + 1) * REC_INTS + 2] = t0; r[(b + 1) * REC_INTS + 4] = t1; r[(b + 1) * REC_INTS + 5] = t2;
    }
  }

  /**
   * The wide parts (see `wideMark`): each is visited once (frustum on its own sphere, retail degrade level, CYpt) and, when it draws, filed in the loaded land cell nearest the viewer
   * that its footprint circle touches: the viewer's own cell when the circle covers it, else the circle's point nearest the viewer. A point over no loaded block draws nothing
   * (retail files an object only in cells that exist). Allocation free: indices and doubles only.
   */
  private cullWide(stampNow: number, camX: number, camZ: number, bd: BackdropClip | null): void {
    const st = this.stats, fill = this.fill;
    let drawn = 0, none = 0;
    for (let a = 0, n = this.wideN; a < n; a++) {
      const i = this.wideRows[a];
      if (this.stamp[i] === stampNow) continue;
      if (bd !== null && bd.partOut(i)) continue; // see cullLandscape
      this.stamp[i] = stampNow;
      st.partsTested++;
      if (!this.visitPart(i, false)) continue;
      const dx = camX - this.cx[i], dz = camZ - this.cz[i], r = this.rad[i];
      const d2 = dx * dx + dz * dz;
      let px = camX, pz = camZ;
      if (d2 > r * r) { const k = r / Math.sqrt(d2); px = this.cx[i] + dx * k; pz = this.cz[i] + dz * k; } // the circle's point nearest the viewer
      let slot = this.dynBlockSlotAt(px, pz);
      if (slot < 0) {
        // Nothing is loaded under that point: the loaded block nearest the viewer that the footprint reaches. The reach test clamps the circle's CENTRE into the block's
        // rectangle (the nearest rectangle point to the centre; the circle touches the block iff that is within r), and the same point picks the cell.
        const ccx = this.cx[i], ccz = this.cz[i];
        let best = Infinity;
        for (let b = 0, nb = this.activeCount; b < nb; b++) {
          const s = this.activeSlots[b];
          const x0 = this.blockOrigins[s * 3], z0 = this.blockOrigins[s * 3 + 2];
          const kx = ccx < x0 ? x0 : ccx > x0 + BLOCK_SIZE ? x0 + BLOCK_SIZE - 0.01 : ccx, kz = ccz < z0 ? z0 : ccz > z0 + BLOCK_SIZE ? z0 + BLOCK_SIZE - 0.01 : ccz;
          const ex = kx - ccx, ez = kz - ccz;
          if (ex * ex + ez * ez > r * r) continue; // the footprint does not reach this block
          const dv = (kx - camX) * (kx - camX) + (kz - camZ) * (kz - camZ);
          if (dv < best) { best = dv; slot = s; px = kx; pz = kz; }
        }
        if (slot < 0) { none++; continue; }
      }
      const gx = Math.floor(px / CELL_SIZE), gz = Math.floor(pz / CELL_SIZE);
      fill.addToLandCell(slot, (gx & 7) * 8 + (gz & 7), i);
      drawn++;
    }
    this.wideDrawn = drawn; this.wideNoCell = none;
  }

  /** The light set a cell part is drawn with: the cell mesh's (the dynamic lights), or for an object's part the per-part pick (retail `minimize_object_lighting`), else the cell's own set. */
  private partLightSet(i: number, isMesh: boolean, meshSet: number, objSet: number, picker: ObjectLightPicker | null): number {
    if (isMesh) return meshSet;
    if (picker !== null) { const s = picker.pick(i); if (s !== PICK_NO_ROOM) return LIGHT_SET_OBJECT_BASE + s; }
    return objSet;
  }

  /**
   * The drawn env cells' parts (M2, A2.5): each drawn cell's list is walked and a part is tested once (a stab spilling into two drawn cells is found twice), then
   * it is a candidate of every drawn cell that holds it (the planner draws it once). The cell's own mesh part is its STRUCTURE; stabs are its parts. Cell parts are
   * drawn unclipped (outdoors, the doorway judge above may still skip a part of a held cell). A stab part is flagged as an object of its cell's light set. The outside-portal punch is drawn only outdoors with the landscape (the indoor view's
   * landscape was drawn before the depth clear, a dungeon has none).
   */
  private cullCells(stampNow: number, cameraPos: Float64Array, bd: BackdropClip | null): void {
    const st = this.stats, fill = this.fill;
    const punchOn = this.cellMode === 0 && this.cellLandscape;
    const clipOn = this.prepareCellClip(cameraPos);
    const picker = this.objectLights;
    const planned = fill.plannedCells;
    st.envCellsDrawn = this.cellDrawN;
    const dj = punchOn ? this.doorway : null;
    // The indoor view with the landscape: only the viewer's own cells (its cell and PVS) draw after the depth clear. Another building's cell is drawn with the landscape, depth-tested, as an outdoor frame draws it
    // and as fdf0e334 did (see the cell clip below): its own shell hides it. Drawn after the clear it would paint over that shell (BUG.indoor-view-other-building-cells).
    const splitOn = this.cellMode === 1 && this.landscapeDraws;
    const earlyNow = this.earlyFrames; // advanced by every `cull`, so a frame without cells matches no stamp
    for (let k = 0; k < this.cellDrawN; k++) {
      const early = splitOn && !this.backdrop.isViewerCell(this.cellDraw[k]);
      if (early) {
        fill.setIndoorWithLandscape(k);
        const ce = this.cellEntries.get(this.cellDraw[k]);
        if (ce !== undefined) ce.earlyAt = earlyNow;
      }
      // Another building's cell draws with the landscape, so the backdrop clip judges its parts as it judges the landscape's (a part wholly outside every opening is not listed
      // there; its visit, its light set and any listing under a viewer cell stay). The cell's structure is judged by its box too.
      const earlyClip = early && bd !== null && bd.otherCells ? bd : null;
      const meshBox = earlyClip === null ? null : this.cellEntries.get(this.cellDraw[k])?.box ?? null;
      const objSet = LIGHT_SET_OBJECT_BASE + this.cellSetOf[k];
      const meshSet = this.drawnCellMeshSet(k); // the cell's mesh part is filed in its own list only, so this is its own cell's set
      // A cell the doorway cull holds to the shown doorways (an outdoor frame): its parts are tested against them below.
      let dwBlock = 0, dwCell = 0, dwBox: Float64Array | null = null, dwHeld = false;
      if (dj !== null) {
        const id = this.cellDraw[k];
        dwBlock = (id >>> 16) & 0xffff; dwCell = id & 0xffff;
        dwHeld = dj.cellClipped(dwBlock, dwCell);
        if (dwHeld) dwBox = this.cellEntries.get(id)?.box ?? null;
      }
      const clipGroup = clipOn ? this.cellClipGroupOf(k) : -1;
      for (let n = this.cellListHead(this.cellDraw[k]); n >= 0; n = this.nodeNext[n]) {
        const i = this.nodePart[n];
        let vis: boolean;
        const isMesh = (this.flags[i] & PART_CELL_MESH) !== 0;
        if (this.stamp[i] === stampNow) {
          vis = fill.visible(i);
          // Draw once: a part the landscape walk already claimed is planned in the landscape pass, and the indoor pass (a fresh planner stamp) would draw it again.
          if (vis && !fill.cellWalked(i)) continue;
          // A part this walk already visited (found in a second drawn cell) keeps the set the first visit gave it; one the LANDSCAPE walk claimed is drawn by the landscape pass (the
          // `mesh` program, sun only, retail's useSunlightSet(1)), which reads no light set.
        } else {
          this.stamp[i] = stampNow;
          st.partsTested++;
          vis = this.visitPart(i, true);
          if (vis && !isMesh) st.envStaticsDrawn++;
          this.reuseGen[i] = 0; // the cell walk rewrote the part's fill row (cell flag): the landscape walk must visit it again
          if (vis) {
            this.parts.setLightSetFast(i, this.partLightSet(i, isMesh, meshSet, objSet, picker));
            const pun = this.punchOf[i];
            if (pun >= 0 && punchOn) this.pushPunch(fill, i, pun);
          }
        }
        if (!vis || k >= planned) continue;
        if (dwHeld && this.doorwayHides(dj!, i, isMesh, dwBlock, dwCell, dwBox)) { st.doorwayCulled++; continue; }
        if (clipOn) this.noteCellClip(i, clipGroup);
        if (earlyClip !== null && (earlyClip.partOut(i) || (isMesh && meshBox !== null && earlyClip.cornersOut(meshBox)))) continue;
        if (isMesh) fill.setIndoorStructure(k, i); else fill.addToIndoorCell(k, i);
      }
    }
  }

  /**
   * Whether the latest cull drew cell `cellId` (a FULL id) WITH the landscape, before the depth clear: one of the indoor view's other buildings' cells. The particle layout asks it for an
   * emitter's owner cell (`Particles.setAdoptedDrawn`): an emitter in such a cell draws in the landscape pass too, so its building's shell hides it. A cell is the viewer's or not (`isViewerCell`),
   * never both, so a viewer cell is never answered true. `earlyFrames` advances every `cull`, so a frame without cells matches no cell. Allocation free (a Map read on an integer key).
   */
  cellDrawsWithLandscape(cellId: number): boolean {
    const e = this.cellEntries.get(cellId | 0);
    return e !== undefined && e.earlyAt === this.earlyFrames;
  }
  private earlyFrames = 1;

  // ---- the indoor view's cell clip (BUG.outside-viewer-wall) --------------------------------------------------------------------------------------------------
  /**
   * The cell clip of this frame, read by the executor (`Acgl2.runWorldList`): `cellClipOn` says whether it applies. It applies in an indoor view WITH the landscape while the eye lies in no
   * interior cell (the viewer cell is a doorway cell the camera has not entered: the frame the doorway walk shows for a moment, or a boom pulled out through a window). Retail draws each
   * cell only inside the views the portal flood gave it (`PView::DrawCells @ 005a4840`: `CEnvCell::setup_view` per view, then the cell's draw), and fdf0e334 scissors each flooded cell to its
   * rectangle and draws the rest with the landscape (`renderIndoorView`, groups). Without it the whole building draws over the landscape after the depth clear and the exterior wall
   * is gone. A part of a flooded cell is clipped to that cell's rectangle; one of a cell the flood did not reach is clipped to nothing (fdf0e334 draws such a cell with the landscape,
   * depth-tested: behind the wall, the same pixels). The viewer's own cell has the full view and is not clipped. With the eye in a cell nothing changes.
   */
  readonly cellClip: PartClip = { group: new Int32Array(0), stamp: new Int32Array(0), now: 0, rects: new Float64Array(16 * 4), width: 0, height: 0 };
  cellClipOn = false;
  /** The A/B switch (a live probe flips it): false draws the cells unclipped, as before the clip existed. On by default. */
  cellClipEnabled = true;
  private cellClipN = 0;
  /** Clip frames so far (a stamp value), and the parts clipped / the groups made in the latest one (tests, the debug report). */
  private cellClipFrames = 0;
  cellClipParts = 0;
  get cellClipGroups(): number { return this.cellClipN; }

  private prepareCellClip(cameraPos: Float64Array): boolean {
    const on = this.cellClipEnabled && this.cellMode === 1 && this.landscapeDraws && this.backdrop.eyeOutsideCells(cameraPos);
    this.cellClipOn = on;
    if (!on) return false;
    const c = this.cellClip;
    c.now = ++this.cellClipFrames;
    this.cellClipParts = 0;
    // group 0 is the EMPTY rectangle (a cell the flood did not reach)
    c.rects[0] = 1; c.rects[1] = 1; c.rects[2] = -1; c.rects[3] = -1;
    this.cellClipN = 1;
    return true;
  }

  /** The clip group of the k-th drawn cell: -1 (unclipped) for a full-view rectangle, 0 for a cell the flood did not reach, else the group of its rectangle (equal rectangles share one). */
  private cellClipGroupOf(k: number): number {
    const j = this.backdrop.floodIndexOf(this.cellDraw[k]);
    if (j < 0) return 0;
    const t = this.clipTmp;
    this.backdrop.floodRect(j, t, 0);
    return this.internClipRect(t[0], t[1], t[2], t[3]);
  }
  private readonly clipTmp = new Float64Array(4);

  /** The group of the NDC rectangle (x0, y0, x1, y1): -1 when it covers the whole view, else an existing group with equal numbers, else a new one. */
  private internClipRect(x0: number, y0: number, x1: number, y1: number): number {
    if (x0 <= -1 && y0 <= -1 && x1 >= 1 && y1 >= 1) return -1;
    const c = this.cellClip;
    for (let g = 1; g < this.cellClipN; g++) {
      const o = g * 4;
      if (c.rects[o] === x0 && c.rects[o + 1] === y0 && c.rects[o + 2] === x1 && c.rects[o + 3] === y1) return g;
    }
    const at = this.cellClipN * 4;
    if (at + 4 > c.rects.length) { const r = new Float64Array(c.rects.length * 2); r.set(c.rects); c.rects = r; }
    c.rects[at] = x0; c.rects[at + 1] = y0; c.rects[at + 2] = x1; c.rects[at + 3] = y1;
    return this.cellClipN++;
  }

  /**
   * Part `i` of a drawn cell is clipped to group `g`. A part held by several drawn cells (a stab spilling into two of them is walked once per cell) is clipped to the UNION of their
   * rectangles, whatever the walk order: unclipped if any cell has it unclipped, nothing only if every cell does, else the bounding rectangle of the real ones.
   */
  private noteCellClip(i: number, g: number): void {
    const c = this.cellClip;
    if (i >= c.stamp.length) {
      let n = Math.max(64, c.stamp.length);
      while (n <= i) n *= 2;
      const st = new Int32Array(n), gr = new Int32Array(n);
      st.set(c.stamp); gr.set(c.group);
      c.stamp = st; c.group = gr;
    }
    if (c.stamp[i] !== c.now) { c.stamp[i] = c.now; c.group[i] = g; this.cellClipParts++; return; }
    const have = c.group[i];
    if (have === g || have === -1) return;
    if (g === -1 || have === 0) { c.group[i] = g; return; }
    if (g === 0) return;
    const r = c.rects, a = have * 4, b = g * 4; // two different real rectangles: their bounding rectangle (interning may move `rects`, so read both first)
    const x0 = Math.min(r[a], r[b]), y0 = Math.min(r[a + 1], r[b + 1]), x1 = Math.max(r[a + 2], r[b + 2]), y1 = Math.max(r[a + 3], r[b + 3]);
    c.group[i] = this.internClipRect(x0, y0, x1, y1);
  }

  /**
   * Whether the doorway cull proves part `i`, filed in drawn cell (`block`, `cell`) that it holds, reaches no pixel (fdf0e334's rule: world-geom doorwayCull.ts). The cell's structure
   * is judged by its 8 world box corners (the sphere when its mesh has no box) against its own room; a stab by its sphere against its room and the rooms sharing a cell portal; a server
   * object's part by its sphere against every room of the gates that reach the cell. The local player's parts (`PART_NO_DEGRADE`) and the parts of what it holds (`doorExempt`: a held item is its own object, so it does not carry the player's flag; fdf0e334 exempted the player's whole tree) are never skipped. The part's list entry for THIS
   * cell is skipped, not the part: one filed in a second drawn cell is still a candidate of that one. A skipped part keeps its shadow (the caster pass walks the rows, not these lists).
   */
  private doorwayHides(dj: DoorwayJudge, i: number, isMesh: boolean, block: number, cell: number, box: Float64Array | null): boolean {
    const fl = this.flags[i];
    if ((fl & PART_NO_DEGRADE) !== 0 || this.doorExempt[i] !== 0) return false;
    this.stats.doorwayTested++;
    if (isMesh && box !== null) return dj.cullBox(block, cell, box);
    const b = this.dwSphere;
    b[0] = this.cx[i]; b[1] = this.cy[i]; b[2] = this.cz[i]; b[3] = this.rad[i];
    return dj.cullSphere(block, cell, isMesh ? false : (fl & PART_DYNAMIC) !== 0 ? 'gate' : true, b);
  }

  /**
   * The billboard pass: for every billboard part inside the view, pick its degrade level the way the walk will, and rewrite its matrix row from
   * `billboardRotationInto` (CPhysicsPart::calc_draw_frame) when that level is a billboard mode, keeping the part's position and scale. The viewer
   * heading comes from the same place the level pick measured from (`pickSrc`: the land cell's centre at the viewer's height beyond
   * MAX_CELL_2D_DEGRADE_DISTANCE, else the object origin beyond the object sort distance, else the part's sort centre), as the three.js scenery pool does.
   * A part whose pose was written at this camera position for the same level and heading source is skipped (no row write). A part whose level is no longer a billboard level gets its own matrix back. Only the part's row is touched (`PartMatrices.setPose`: no allocation,
   * the dirty row coalesces with every other row write into the frame's one upload). A part outside the view is left alone: its row is not drawn, and the
   * pass fixes it up the first frame it is back in view.
   */
  private orientBillboards(camX: number, camY: number, camZ: number, degMul: number, objDist2dSq: number, dd: number): void {
    const fr = this.frustum;
    const chains = this.store.chains;
    const cam = this.bbCam; cam.x = camX; cam.y = camY; cam.z = camZ;
    const head = this.bbHead, q = this.bbQ, qo = this.bbOut, m = this.bbM, pos = this.bbPos, sc = this.bbScale, org = this.bbOrigin;
    const base = this.billBase, pose = this.billPose;
    // The heading depends on the camera position (and the part) alone, so a pose written at this camera position for this level and heading
    // source is still exact: a still or turning-only camera rewrites no rows. `bbVer` names the camera position; it moves when the position does.
    if (camX !== this.bbLastX || camY !== this.bbLastY || camZ !== this.bbLastZ) { this.bbVer++; this.bbLastX = camX; this.bbLastY = camY; this.bbLastZ = camZ; }
    const ver = this.bbVer;
    for (let b = 0; b < this.billCount; b++) {
      const i = this.billPart[b];
      if (!fr.sphereVisible(this.cx[i], this.cy[i], this.cz[i], this.rad[i])) continue;
      const degrades = chains[this.chainOf[i]].degrades;
      let level: number;
      if (this.viewOff === 0) level = this.pickLevel(i, camX, camY, camZ, degMul, objDist2dSq, dd);
      else if (!degrades || (this.flags[i] & PART_NO_DEGRADE) !== 0) level = 0;
      else { this.distanceOf(i, this.viewOff); level = this.bandedLevel(i, degrades); } // from the character, with the band: the level (and the heading source `pickSrc`) the walk will take
      const mode = degrades !== null && level < degrades.length ? degrades[level].degradeMode : 1;
      const slot = this.blockOf[i];
      org[0] = this.blockOrigins[slot * 3]; org[1] = this.blockOrigins[slot * 3 + 1]; org[2] = this.blockOrigins[slot * 3 + 2];
      if (!isBillboardMode(mode)) {
        if (this.billRot[b] === 1) {
          for (let k = 0; k < 16; k++) m[k] = base[b * 16 + k];
          this.parts.setPose(i, m, org, slot);
          this.billRot[b] = 0;
        }
        continue;
      }
      const key = level * 4 + this.pickSrc;
      if (this.billRot[b] === 1 && this.billStamp[b] === ver && this.billKey[b] === key) continue;
      const o = b * 10;
      pos[0] = pose[o]; pos[1] = pose[o + 1]; pos[2] = pose[o + 2];
      q.x = pose[o + 3]; q.y = pose[o + 4]; q.z = pose[o + 5]; q.w = pose[o + 6];
      sc[0] = pose[o + 7]; sc[1] = pose[o + 8]; sc[2] = pose[o + 9];
      const src = this.pickSrc;
      if (src === 2) { head.x = (Math.floor(this.ox[i] / CELL_SIZE) + 0.5) * CELL_SIZE; head.y = camY; head.z = (Math.floor(this.oz[i] / CELL_SIZE) + 0.5) * CELL_SIZE; }
      else if (src === 1) { head.x = this.ox[i]; head.y = this.oy[i]; head.z = this.oz[i]; }
      else { head.x = this.sx[i]; head.y = this.sy[i]; head.z = this.sz[i]; }
      billboardRotationInto(mode, q, head, cam, qo);
      composeInto(m, pos, qo, sc);
      this.parts.setPose(i, m, org, slot);
      this.billRot[b] = 1; this.billKey[b] = key; this.billStamp[b] = ver;
    }
  }

  private odMul = NaN;
  private odSq = 625;

  /** Render::object_distance_2dsq for a deg_mul: `degradeLevelDerived(degMul).objectSortDistance` squared (allocates one small object). */
  static objectDistance2dSq(degMul: number): number {
    const d = degradeLevelDerived(degMul).objectSortDistance;
    return d * d;
  }

  /**
   * Retail's viewer distance of part `i` (CYpt, before the degrade rule's 1 / scale), over the distance the deleted three.js SceneryInstancePool.selectLevel measured: a
   * building part its own sort-centre distance; any other part the viewer's 2-D distance to its land cell's centre when that is beyond
   * MAX_CELL_2D_DEGRADE_DISTANCE, else the object origin when beyond object_distance_2dsq, else the part's sort centre.
   */
  private distanceOf(i: number, at: number): void {
    const fv = this.fv;
    const camX = fv[at], camY = fv[at + 1], camZ = fv[at + 2]; // the viewer: the camera (`at` 0) or the character (`FV_VIEW_X`)
    let d: number;
    this.pickSrc = 0; // where the distance was measured from (see `orientBillboards`): 0 the sort centre, 1 the object origin, 2 the land cell's centre
    if (this.flags[i] & PART_BUILDING) {
      const dx = this.sx[i] - camX, dy = this.sy[i] - camY, dz = this.sz[i] - camZ;
      d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    } else {
      const ox = this.ox[i], oz = this.oz[i];
      const lcx = (Math.floor(ox / CELL_SIZE) + 0.5) * CELL_SIZE, lcz = (Math.floor(oz / CELL_SIZE) + 0.5) * CELL_SIZE;
      const cdx = lcx - camX, cdz = lcz - camZ;
      // An env-cell part has no land cell: CObjCell::GetViewerDistance is 0 in a cell (the deleted three SceneryInstancePool's `landCells: false` did the same).
      const cellDist = (this.flags[i] & PART_CELL) ? -1 : Math.sqrt(cdx * cdx + cdz * cdz);
      if (cellDist > MAX_CELL_2D_DEGRADE_DISTANCE) { d = cellDist; this.pickSrc = 2; }
      else {
        const odx = ox - camX, odz = oz - camZ;
        if (odx * odx + odz * odz >= fv[FV_OBJ_DIST2]) {
          this.pickSrc = 1;
          const dy = this.oy[i] - camY;
          d = Math.sqrt(odx * odx + dy * dy + odz * odz);
        } else {
          const dx = this.sx[i] - camX, dy = this.sy[i] - camY, dz = this.sz[i] - camZ;
          d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        }
      }
    }
    fv[FV_RAW] = d;
  }

  /** `distanceOf` for an explicit viewer (the degrade pick of tests and the parity tool); not used inside a frame. */
  private viewerDistance(i: number, camX: number, camY: number, camZ: number, objDist2dSq: number): number {
    const fv = this.fv;
    fv[FV_CAM_X] = camX; fv[FV_CAM_Y] = camY; fv[FV_CAM_Z] = camZ; fv[FV_OBJ_DIST2] = objDist2dSq;
    this.distanceOf(i, 0);
    return fv[FV_RAW];
  }

  /** The degrade level of part `i` for a viewer: retail GfxObjDegradeInfo::get_degrade over `viewerDistance` times 1 / the part's Y scale. A chain without degrade info is always level 0. */
  pickLevel(i: number, camX: number, camY: number, camZ: number, degMul: number, objDist2dSq: number, degradeDistance = DEFAULT_DEGRADE_DISTANCE): number {
    const deg = this.store.chains[this.chainOf[i]].degrades;
    if (!deg || (this.flags[i] & PART_NO_DEGRADE) !== 0) return 0;
    return selectDegradeLevel(deg, this.viewerDistance(i, camX, camY, camZ, objDist2dSq) * this.invScale[i], degradeDistance, degMul);
  }

  /**
   * Part `i`'s degrade level from the character with the band (`selectDegradeLevelBandedIn`): the distance `distanceOf` left in `fv[FV_RAW]` (measured from the character), the frame's degrade
   * distance and bias from `fv`, the part's own last level as the history. Records the answer as the new history. Allocation free: the doubles go through `bandIn`, not arguments.
   */
  private bandedLevel(i: number, deg: NonNullable<ChainRec['degrades']>): number {
    const fv = this.fv, p = this.bandIn, inv = this.invScale[i];
    p[0] = fv[FV_RAW] * inv; p[1] = fv[FV_DEGRADE_DIST]; p[2] = fv[FV_DEG_MUL]; p[3] = inv;
    const level = selectDegradeLevelBandedIn(deg, p, this.bandLvl[i]);
    this.bandLvl[i] = level;
    return level;
  }

  /** The level the degrade band last settled on for part `i` (255: none yet): tests and diagnostics. */
  bandLevelOf(i: number): number { return this.bandLvl[i]; }

  /** The band level of the building's part 0 filed under doorway key base `base` (`gateShell`): 255 when no part is filed under it or the band has no history for it yet. */
  shellLevelOf(base: number): number { const i = this.gateShell.get(base); return i === undefined || this.alive[i] === 0 || this.partShell.get(i) !== base ? 255 : this.bandLvl[i]; }

  /** The mesh part `i` draws at `level` (-1: nothing). */
  meshOfPart(i: number, level: number): number { return this.store.chains[this.chainOf[i]].levelMesh[level]; }

  // ================================================================================================== frame: uniforms
  /** The texture LOD bias of the last frame's Frame block (FrameInput.mipBias; 0 before the first frame). A second viewport follows it. */
  get frameMipBias(): number { return this.uboIn.mipBias ?? 0; }

  /** Upload the Frame and Blocks uniforms for a frame (after `cull`). */
  updateUniforms(f: FrameInputLike): void {
    const u = this.uboIn;
    u.view = f.view; u.proj = f.proj; u.sunDir = f.env.sunDir; u.sunColor = f.env.sunColor; u.ambient = this.ambientOverride ?? f.env.ambient;
    u.objectAmbientScale = this.ambientOverride ? 1 : f.env.objectAmbientScale; u.fog = f.env.fog; u.outputSrgb = f.outputSrgb; u.time = f.timeSec ?? 0; u.landTexScale = (f.landscapeTexScale ?? 1) * (farLodByDistance(this.scheme) ? -1 : 1); u.mipBias = f.mipBias ?? 0;
    u.detailBuilding = this.detailBuilding; u.detailEnvironment = this.detailEnvironment;
    // Distance rule (fog): per pixel from the character only when the host asks (an Enhanced preset), the frame fogs at all, and the anchor is present and accepted by writeAnchorRel (the origin is the character, or at its x and z with the height pulled in so it is 64 m out at full zoom-out pitched steeply down; a frame mismatch is refused); otherwise w = 0 and every program takes retail's per-vertex fog.
    const fo = this.fogOriginIn;
    fo[3] = f.fogFromCharacter === true && f.env.fog !== null && writeAnchorRel(f.anchorChar, f.cameraPos, fo, 0) ? 1 : 0;
    u.fogOrigin = fo;
    u.haze = this.ambientOverride ? 0 : this.hazeStrength; // no sky behind a sealed interior's fog: off whatever the host says
    u.hemi = f.hemi === true && !this.ambientOverride; // a sealed interior (ambientOverride, cell frame mode 2) has no sky to tint the ambient: off whatever the host says
    // The look the bound programs may draw (Acgl2 sets it: a vivid copy reads Frame.gradeA/detail.zw, so a frame held to a lower look must not carry them).
    u.gradeInline = f.gradeInline === true && this.gradeLimit >= 1; u.gradeWidth = f.gradeWidth; u.gradeHeight = f.gradeHeight; u.gradeParams = this.gradeLimit >= 2 ? f.gradeParams : null;
    u.hdrCeiling = this.ambientOverride ? 1 : f.hdrCeiling ?? 1; // a sealed interior (ambientOverride, cell frame mode 2) keeps retail's clamp whatever the host says (the old `hdrActive`: not sealed)
    u.mpaDepthCut = f.multiPassAlpha === true && f.multiPassAlphaDepthFirst !== false ? f.multiPassAlphaDepthCut ?? 0 : 0;
    this.ubos.update(u, this.blockOrigins, this.blockCount, f.cameraPos, this.blockSide);
  }
  /** The highest colour look the next `updateUniforms` may ask the programs for: 0 none, 1 the grade, 2 (default: no limit) the vivid grade. */
  gradeLimit = 2;
  /** The haze colour tint's strength for the next `updateUniforms` (Frame.look.z; `Acgl2.beginFrame` sets it): 0 = off. */
  hazeStrength = 0;
  /** The Frame block's input as `updateUniforms` last wrote it (read-only; the sky probe copies the light, fog and clock out of it, `sky/SkyProbe.ts`). */
  get frameUboInput(): Readonly<FrameUboInput> { return this.uboIn; }
  /** The detail tilings the Frame block carries (0 = off): set by `setDetailTilings`, read by `updateUniforms`. */
  detailBuilding = 0;
  detailEnvironment = 0;
  setDetailTilings(building: number, environment: number): void { this.detailBuilding = building; this.detailEnvironment = environment; }
  /** `Frame.fogOrigin` as `updateUniforms` writes it: the character minus the camera, then 1 for per-pixel fog from the character, 0 for retail's per-vertex fog. Reused every frame. */
  private readonly fogOriginIn = new Float64Array(4);
  /** The uniform-buffer input, reused every frame (no per-frame allocation). */
  private readonly uboIn: FrameUboInput = {
    view: ZERO16, proj: ZERO16, sunDir: ZERO16, sunColor: ZERO16, ambient: ZERO16, objectAmbientScale: 1, fog: null, outputSrgb: true, time: 0,
  };

  /** World translation of part `i` (from its matrix row; tests and the parity tool). */
  partWorldPos(i: number, out: Float64Array): Float64Array {
    const sh = this.parts.tex.shadow;
    const slot = this.blockOf[i];
    out[0] = sh[i * 16 + 3] + this.blockOrigins[slot * 3];
    out[1] = sh[i * 16 + 7] + this.blockOrigins[slot * 3 + 1];
    out[2] = sh[i * 16 + 11] + this.blockOrigins[slot * 3 + 2];
    return out;
  }

  /**
   * The shadow-caster query (M6 S1, read-only, allocation-free): `casters.begin(CASCADE_NEAR | CASCADE_FAR)`, then `while ((i = casters.next()) >= 0)` reads part row `i`
   * and `casters.flags`. See `PartCaster.ts` for the rule and what the list is (every live caster, before any frustum test).
   */
  readonly casters = new CasterCursor(this);
  /** Bumped when a static part the rain cover would draw (PartCaster far cascade, not scenery) is added or freed (rain/RainCover.ts redraws on a change). A billboard turning is not a change. */
  coverRevision = 0;
  private noteCover(i: number): void { if ((this.casterFlags[i]! & CASTER_FAR) !== 0 && (this.flags[i]! & PART_SCENERY) === 0) this.coverRevision = (this.coverRevision + 1) | 0; }
  /** Highest part index in use + 1 (iterate 0..partTop and test `alive`). */
  get partLimit(): number { return this.partTop; }

  /** The viewer block the terrain LODs were last picked for (tests). */
  /** Block slots in use (the capacity is MAX_BLOCKS). */
  get liveBlocks(): number { return this.activeCount; }
  get viewerBlock(): { x: number; y: number } { return { x: this.viewerBX, y: this.viewerBY }; }

  /** Replace the arena after a context restore: every terrain mesh re-adds from its CPU geometry on its next LOD pick. */
  rebuildArena(arena: MeshArena): void {
    this.arena = arena;
    this.store.rebuildArena?.(arena);
    for (let s = 0; s < this.blockCount; s++) {
      const t = this.terrain[s];
      if (t) { t.meshes.clear(); t.current = null; t.curKey = -1; }
    }
    this.lodDirty = true;
    if (this.cellTex) this.cellTex.markLost();
  }

  /** Re-point a punch mesh at a new arena range (context restore: the loader re-adds its geometry). */
  /** Re-point a punch id. `sides` undefined keeps the id's side data (a context restore re-points the same polygons); null clears it (a recycled id). */
  setPunchMesh(id: number, first: number, count: number, sides?: ArrayLike<number> | null): void {
    this.punchFirst[id] = first; this.punchCount[id] = count;
    if (sides !== undefined) this.punchSides[id] = sides;
  }

  /** The side data a punch id was registered with (null: its whole range always draws). */
  punchSidesOf(id: number): ArrayLike<number> | null { return this.punchSides[id] ?? null; }

  /** The world-placed planes of a part's punch (7 numbers per polygon, see `PunchSides`), or undefined when the part's punch is not side-gated. */
  punchPlanesOf(part: number): Float64Array | undefined { return this.partPunchPlanes.get(part); }
  /** The arena range a punch id currently points at (diagnostics, tests). */
  punchRange(id: number): { first: number; count: number } { return { first: this.punchFirst[id] ?? 0, count: this.punchCount[id] ?? 0 }; }

  /** The Frame / Blocks uniform buffers were re-created (context restore). */
  rebuildUbos(ubos: FrameUbos): void { this.ubos = ubos; }
}

