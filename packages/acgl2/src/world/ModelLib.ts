/**
 * Model library: dat GfxObj / Setup / Surface -> arena meshes, surface records and texture-array layers, ONCE, with every
 * draw-time fact kept in flat typed tables so the frame loop touches no objects it has to allocate.
 *
 *  - `meshFor(gfxId, building)` builds (and caches) one arena mesh per GfxObj: world-geom `buildGfxObjGeometry` (Y up, winding
 *    swapped once more for the mirrored clip transform - see `addMesh` - per-triangle surface / double-sided / clamp flags), triangles regrouped by (surface index, wrap) so MeshArena emits its
 *    batches in ascending surface order (retail's batch order), double-sided triangles given reversed copies, and, for a building
 *    (`buildingPass`), the untextured surfaces dropped (D3DPolyRender::DrawMesh skips them). Each batch lands in the global `batches`
 *    table tagged with its pipeline (opaque / clip / the alpha-list blend variants, from world-geom `surfaceDrawState`).
 *  - `chainFor(gfxId, building)` is retail's GfxObjDegradeInfo chain: per level the mesh to draw (-1 = INVALID, draws nothing).
 *  - `objectFor(objId)` flattens a Setup (or a bare GfxObj) into parts with their model-local f64 matrices (Resting placement frame,
 *    `acFrameMatrix`, the frames the (deleted) three.js SceneryInstancer composed).
 *  - Surfaces become rows of the surface-record texture; their images become layers of the TextureArrays (gamma-space RGBA8 from
 *    world-geom's TextureDecoder; a surface with no texture is a 1x1 layer of its solid colour, as the three.js material takes its colour).
 *
 * Everything GPU-side is rebuildable from what stays here (the geometry inputs, the surface records and the arrays' own CPU layers):
 * `rebuildArena` re-adds every mesh to a fresh MeshArena and rewrites the batch table in place.
 */
import { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import { GfxObjDegradeInfo, type GfxObjLOD } from '@ac/dat-parser/file-types/GfxObjDegradeInfo.js';
import { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import { PhysicsScript } from '@ac/dat-parser/file-types/PhysicsScript.js';
import { scriptScrollVelocities } from './ScriptScroll.js';
import { Surface, SurfaceType } from '@ac/dat-parser/file-types/Surface.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { PortalFileType } from '@ac/dat-parser/DatFileType.js';
import type { DatFileSource } from '@ac/dat-parser/RangedDat.js';
import {
  TextureDecoder, buildGfxObjGeometry, resolveSetupParts, acFrameMatrix, surfaceDrawState, surfaceDelayList, surfaceIsTextured,
  surfaceBlendsAdditive, alphaTestRef, isPalettedImage, markPalettedImage, downsampleRGBA, surfaceTextureSource, skyBorderMaxVisible, SKY_EDGE_BLACK_MAX, type RgbaImage, type ResolvedSetupPart,
} from '@ac/world-geom';
import type { MeshArena, MeshGeometryInput, MeshRec, SurfaceBinding } from '../gl/MeshArena.js';
import type { TextureArrays, LayerHandle, WrapMode } from '../gl/TextureArrays.js';
import { SURFACE_FLAG_ADDITIVE, type SurfaceRecords, type SurfaceRecord } from '../gl/DataTextures.js';
import { buildPickGeometry, type PickGeometry } from './Pick.js';
import { WRAP_CLAMP, WRAP_MODES, WRAP_REPEAT, cardEdges, moveCardUvs } from './CardEdges.js';
import { fillHiddenColour } from './HiddenColour.js';
import { MISS_GIVE_UP_MS, datMissEpoch, isPending, missNow, noDatMissSince, readStruct, residentNow, structuralMisses } from './MissGate.js';
import { DETAIL_FADE_SLOT_MASK } from './DetailFade.js';
import { PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, alphaPipelineFor } from '../draw/Pipelines.js';
import { SURF_NO_CAST, hasCutoutTexels, isTranslucentOnlyType, partCasterBits, surfaceCasterClass } from './PartCaster.js';

/** The world's data. `portal` is client_portal.dat, `cell` client_cell_1.dat; `region` the parsed 0x13000000 RegionDesc. */
export interface ModelSources {
  portal: DatFileSource;
  highRes?: import('@ac/dat-parser/DatDatabase.js').DatDatabase | null;
}

/** Growable struct-of-arrays of draw batches: one row per (mesh, batch). */
export class BatchTable {
  pipeline: Int32Array = new Int32Array(4096);
  bucket: Int32Array = new Int32Array(4096);
  slot: Int32Array = new Int32Array(4096);
  first: Int32Array = new Int32Array(4096);
  count: Int32Array = new Int32Array(4096);
  n = 0;

  push(pipeline: number, bucket: number, slot: number, first: number, count: number): number {
    if (this.n === this.pipeline.length) this.grow();
    const i = this.n++;
    this.pipeline[i] = pipeline; this.bucket[i] = bucket; this.slot[i] = slot; this.first[i] = first; this.count[i] = count;
    return i;
  }

  set(row: number, pipeline: number, bucket: number, slot: number, first: number, count: number): void {
    this.pipeline[row] = pipeline; this.bucket[row] = bucket; this.slot[row] = slot; this.first[row] = first; this.count[row] = count;
  }

  private grow(): void {
    const g = (a: Int32Array): Int32Array => { const b = new Int32Array(a.length * 2); b.set(a); return b; };
    this.pipeline = g(this.pipeline); this.bucket = g(this.bucket); this.slot = g(this.slot); this.first = g(this.first); this.count = g(this.count);
  }
}

export interface MeshEntry {
  index: number;
  gfxId: number;
  building: boolean;
  /** CPU copy of the geometry (kept so a lost context can re-add it). */
  geom: MeshGeometryInput;
  /** Resolves a triangle's surface key (a GfxObj's: surface index * 4 + wrap; a cell's: ordinal * 2 + clamp) to the binding; also used on rebuild. */
  resolve: (key: number) => SurfaceBinding;
  rec: MeshRec;
  /** [batchStart, batchEnd) rows of the BatchTable, in surface order. */
  batchStart: number;
  batchEnd: number;
  /** A SidesType 2 polygon's two copies sit in different batches: its batches must keep surface order (GfxObjGeometry.batchOrdered). */
  ordered: boolean;
  /** An env-cell mesh (`addCellObject`): its batch rows keep the SURFACE pipelines (mesh family); the cell program variants are the drawer's to pick. */
  cell: boolean;
  /** Added with `recolorable` (a baked env cell): `geom.colors` / `backColors` are the live baked arrays, so a re-add after a lost context carries the current bake. */
  recolorable: boolean;
  /** Local bounding sphere (AC axes swapped to Y up): AABB centre and the farthest vertex. */
  cx: number; cy: number; cz: number; radius: number;
  /** The local axis-aligned bounding box the sphere above was made from (an env cell's structure part is judged by its 8 world corners: the outdoor doorway cull). */
  bx0: number; by0: number; bz0: number; bx1: number; by1: number; bz1: number;
  /**
   * Retail's DRAWING sphere (`CGfxObj::drawing_sphere`, the root sphere of the drawing BSP) in the same axes: the sphere `Render::viewconeCheck` @ 0054c250 hands to
   * `Render::minimize_object_lighting` @ 0054d480. A mesh with no drawing BSP (an env cell, a GfxObj without one) uses its bounding sphere.
   */
  lx: number; ly: number; lz: number; lradius: number;
  triangles: number;
  /** Library bookkeeping: the key in meshByKey, the number of chain levels naming this mesh, its distinct surface slots, freed flag. */
  key: number;
  refs: number;
  slots: number[];
  dead: boolean;
  /** The pick geometry (A5.3), built on the mesh's first pick from `geom`. */
  pick?: PickGeometry;
}

export interface ChainRec {
  /** The GfxObj this chain belongs to (the part's own GfxObj; level 0 usually draws it). */
  gfxId: number;
  /** null = the GfxObj has no degrade info: one level, the GfxObj itself. */
  degrades: readonly GfxObjLOD[] | null;
  /** Per level the MeshEntry index (-1 draws nothing). */
  levelMesh: Int32Array;
  /** Level-0 GfxObj sort centre in Y-up part-local space (AC x, z, y). */
  sortX: number; sortY: number; sortZ: number;
  /** The mesh whose sphere bounds the part (first level that has one), or -1. */
  boundsMesh: number;
  /** Library bookkeeping: the key in chainByKey, the number of object parts that use this chain, freed flag. */
  key: number;
  refs: number;
  dead: boolean;
  /** `ModelLib.chainSlots` memo: the distinct surface slots of every level mesh (the levels are fixed once the chain is built). */
  slotsMemo?: number[];
}

export interface ObjectPart {
  gfxId: number;
  /** Index into ModelLib.chains. */
  chain: number;
  /** Column-major 4x4, f64: the part's frame inside the object. */
  local: Float64Array;
  /**
   * The part's index in its Setup (the index an animation frame list is addressed by). It differs from the part's position in `ObjectRec.parts`
   * whenever an earlier Setup part has no geometry and was dropped. 0 for a bare GfxObj.
   */
  index: number;
  /** The Setup's per-part scale in AC axes (what `local` was composed with); null = unit. Animated poses recompose the part with it. */
  scale: Readonly<{ x: number; y: number; z: number }> | null;
}

export interface ObjectRec {
  objId: number;
  parts: ObjectPart[];
  /** Library bookkeeping: the key in the object cache (a number for the Resting-frame records, a string for an ObjDesc variant) and the number of live parts placed from this record (0 = idle, evictable). */
  key: number | string;
  refs: number;
  /** V5 memo of `ModelLib.isFoliage`: undefined until asked. */
  foliage?: boolean;
}

/** A surface's slot, with the texture layer it holds a reference on (released when the last mesh using the slot goes). */
type Binding = SurfaceBinding & { pipeline: number; key: number; refs: number; imageId: string; baseImageId: string; degraded: boolean; triedAt: number; surf: Surface | null;
  /** `missNow()` when the texture first read as "not yet" (streaming), or -1: the binding draws its flat colour until the file arrives (`retryOnArrival`). */
  awaitSince: number;
  /** The layer is the highres level's image (Environment Texture Detail "Very High"): its image id ends in `:h`. */
  hi: boolean };

/**
 * `acquire` outcome: a layer, REFUSED (the texture decoded but the arrays are full: retry once a layer is freed) or null (undecodable: final). `id` is set
 * only when the layer holds a SHRUNK copy of the image (`acquire`'s `shrink`): the id it is held under, which differs from the one asked for. `cutouts`: the image has cut-out texels (M6 caster rule).
 */
type Acquired = { h: LayerHandle; paletted: boolean; cutouts: boolean; id?: string } | typeof REFUSED | null;
const REFUSED = Symbol('refused');
/** `tryHiRes` outcome: the surface has a highres level that cannot be held yet. */
const HI_PENDING = Symbol('hi-pending');
const HI_NONE = -1, HI_WAIT = -2;

/**
 * Halvings a surface's image may take, one at a time, when the arrays have no room for it at full size (`ModelLib.acquire`'s `shrink`): 512x512 can come down
 * to 32x32. A texture drawn at a quarter of its size is still a texture; the alternative, a flat colour, is the bug this bounds (a conifer's canopy was one lit
 * grey polygon once the arrays had filled). The full-size image is tried again whenever a layer is freed (`retryDegraded`).
 */
export const SHRINK_STEPS_MAX = 4;

/**
 * A surface slot whose texture an ObjDesc changed (A3.1): its own row of the surface-record texture and the texture layer it samples. Reference counted by
 * the objects (`SurfaceRemap` pairs) that use it; at zero it waits in the grace LRU (`overrideGraceLimit`) before its layer and slot are released.
 */
export interface OverrideBinding {
  /** `surfaceId * 4 + wrap` (CardEdges.ts WRAP_*) of the surface, then `|` and the image id: one binding per (surface, wrap, resolved image). */
  readonly key: string;
  readonly slot: number;
  /** The layer's bucket. Changes when the binding moves between the portal and the highres level (`ModelLib.stepLevel`): `ModelLib.overrideEpoch` counts such moves and `AppearanceLib.refreshLevels` rewrites the remaps that copied it. */
  bucket: number;
  /** The image id the layer is held under (what `releaseImage` gives back). */
  imageId: string;
  /** The layer is the highres level's image (its id ends in `:h`). */
  hi: boolean;
  /** What the binding was decoded from, kept so it can change level: absent for a baked image (the sky's discs). */
  src?: { s: Surface; textureId: number; paletteId: number | undefined; paletteColors: number[] | undefined; isClip: boolean; wrap: number; baseId: string };
  /** The composite palette the layer was decoded with (a private copy; undefined for a palette-file image): a key hit is confirmed against it. */
  readonly palette: number[] | undefined;
  refs: number;
}

function samePalette(a: ReadonlyArray<number> | undefined, b: ReadonlyArray<number> | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
/** `overrideFor` outcome: the texture arrays are full even after the grace list was flushed. */
export const OVERRIDE_REFUSED = Symbol('override-refused');
/** Override bindings kept after their last user is gone, so a creature that comes back quickly does not decode again. */
export const OVERRIDE_GRACE_LIMIT = 64;

/** Idle object records kept for reuse before the oldest are evicted (a block crossing reuses most of them). */
export const IDLE_OBJECT_LIMIT = 256;
/**
 * A surface whose image is a cut-out for the `foliage` effect: it DRAWS in the clip list AND tests alpha. Both come from the same two functions the draw uses (`surfaceDelayList` picks the
 * list, `surfaceDrawState().alphaTest` the reference), so a ClipMap combined with Alpha, InvAlpha or Additive (drawn blended in the alpha list, never tested) and a ClipMap combined with
 * Translucent only (drawn in the clip list with reference 0) are not marked: their image never takes the alpha-scaled coverage chain.
 */
export function isClipCutout(type: number): boolean {
  return surfaceDelayList(type) === 'clip' && surfaceDrawState(type).alphaTest;
}

/**
 * The cut-out digit of an image id: 0 = not a clip map, 1 = a clip map whose alpha shapes it (tested or blended), 2 = one drawn ONE / ONE (Additive without Alpha), which shows the colour of every
 * texel whatever its alpha. Code 1 images take `fillHiddenColour`, so the digit alone says which bytes an id stands for: surfaces of different types share a layer in any load order (the jungle
 * canopy 0x05002601 is drawn by an alpha-tested and by a blended surface).
 */
export function clipImageCode(type: number): number {
  if ((type & SurfaceType.Base1ClipMap) === 0) return 0;
  return (type & (SurfaceType.Additive | SurfaceType.Alpha)) === SurfaceType.Additive ? 2 : 1;
}

const NO_BYTES = new Uint8Array(0);
/** A refused override's first-miss time is forgotten after this long (nothing asked for it: its object is gone); a fresh miss then starts a new window. */
const MISS_FIRST_KEEP_MS = 3_600_000;

export interface ModelLibStats {
  meshes: number; chains: number; objects: number; idleObjects: number; bindings: number; degradedBindings: number;
  /** A texture was refused (array full) since the last `beginLoad`. */
  pressure: boolean;
}

export class ModelLib {
  readonly batches = new BatchTable();
  readonly meshes: MeshEntry[] = [];
  readonly decoder: TextureDecoder;
  private readonly meshByKey = new Map<number, number>();
  readonly chains: ChainRec[] = [];
  private readonly chainByKey = new Map<number, number>();
  private readonly objects = new Map<number | string, ObjectRec | null>();
  private readonly surfaceBindings = new Map<number, Binding>();
  private readonly bindingBySlot = new Map<number, Binding>();
  /** Texture images this library holds layers for: size/wrap key and whether the image is paletted. A refused (null) acquire is never recorded. */
  private readonly images = new Map<string, { key: { width: number; height: number; wrap: WrapMode }; paletted: boolean; cutouts: boolean | undefined }>();
  private readonly slotPipeline: number[] = [];
  private nextSlot = 0;
  private readonly freeSlots: number[] = [];
  /**
   * A surface slot. V4 packs a detail-fade code into bits 24 and up of the slot a record carries (world/DetailFade.ts), so a real slot must stay below 2^24: a larger one
   * would read as a fade code. 16.7 M slots is thousands of times any real surface count, so reaching it is a bug, refused loudly here.
   */
  private takeSlot(): number {
    const slot = this.freeSlots.pop() ?? this.nextSlot++;
    if (slot > DETAIL_FADE_SLOT_MASK) throw new Error(`ModelLib: surface slot ${slot} does not fit under the detail-fade code (below 2^24)`);
    return slot;
  }
  private readonly freeMeshIdx: number[] = [];
  private readonly freeChainIdx: number[] = [];
  /** Batch-table row ranges of freed meshes, by row count. */
  private readonly freeRows = new Map<number, number[]>();
  /** Object records no live part uses, oldest first. */
  private readonly idle = new Set<ObjectRec>();
  private pressure = false;
  /** A texture took a shrunk copy since the last `beginLoad`: the override layers in grace are the room it can upgrade into, but idle objects need not go (that is `pressure`). */
  private reclaim = false;
  /** Override bindings (A3.1) by key, all of them: in use (refs > 0) or in grace (refs 0). */
  private readonly overrides = new Map<string, OverrideBinding>();
  /** The override bindings nobody uses, oldest first (a Map keeps insertion order; reviving one deletes and re-adds it). */
  private readonly overrideGrace = new Map<string, OverrideBinding>();
  /** How many unused override bindings are kept (each holds a texture layer). 0 releases at once. */
  overrideGraceLimit = OVERRIDE_GRACE_LIMIT;

  constructor(
    private readonly src: ModelSources,
    private arena: MeshArena,
    private readonly textures: TextureArrays,
    private readonly surfaces: SurfaceRecords,
  ) {
    this.decoder = new TextureDecoder(src.portal, 4096, src.highRes ?? null);
  }

  // ------------------------------------------------------------------------------------------------------------ surfaces

  private readSurface(id: number): Surface | null {
    try {
      const d = readStruct(this.src.portal, id);
      return d ? Surface.read(new DatReader(d)) : null;
    } catch { return null; }
  }

  /**
   * A decode that read a streamed file that is "not yet" resident answers null, even when it produced an image: `TextureDecoder.getRGBA` returns the texture in its default
   * colours when its PALETTE is on its way (it only skips its own cache), and `acquire` would keep that layer under the full id for good. Null makes the caller wait for
   * the file instead (`awaitSince`, `retryOnArrival`). A whole-file dat never moves the epoch, so this is the plain decode there.
   */
  private whole(decode: () => RgbaImage | null): () => RgbaImage | null {
    return () => { const e = datMissEpoch(); const r = decode(); return r !== null && !noDatMissSince(e) ? null : r; };
  }

  /**
   * Take a reference on an image's layer (decoding it only when this library holds no layer for it yet). `REFUSED` = decoded but the arrays are
   * full (never cached, sets `pressure`); null = the image cannot be decoded at all.
   * `clip`: the image id's cut-out digit (`clipImageCode`); 1 fills the pale colour under transparent texels.
   * `alphaTested`: a clip-list surface alpha-tests this image, so the layer is a cut-out (the `foliage` effect's coverage mips, `TextureArrays.acquire`'s `cutoutRef`): the reference is
   * retail's, 100 for a paletted image and 200 otherwise (world-geom `alphaTestRef`), the same byte the surface record carries (`recordFor`).
   * A size whose bucket is full takes another bucket, except for a highres layer (`<id>:h`): it has the portal level to fall back to, and must not spend the budget that level needs.
   */
  private acquire(id: string, decode: () => RgbaImage | null, wrap: number, shrink = false, scanCutouts = false, alphaTested = false, clip = 0): Acquired {
    const have = this.images.get(id);
    if (have) {
      const h = this.textures.acquire(id, have.key, NO_BYTES, alphaTested ? alphaTestRef(have.paletted) : 0);
      if (!h) return REFUSED;
      // Cut-out texels (shadow casters, `PartCaster.ts`) are scanned only for a Translucent-only surface, from a decode kept nowhere: an image first decoded for another surface is decoded once more.
      if (scanCutouts && have.cutouts === undefined) { const img = decode(); have.cutouts = img ? hasCutoutTexels(img.data, img.width, img.height) : true; }
      return { h, paletted: have.paletted, cutouts: have.cutouts ?? true };
    }
    const raw = decode();
    if (!raw) return null;
    const pal = isPalettedImage(raw);
    const img = clip === 1 && !pal ? fillHiddenColour(raw, alphaTestRef(pal)) : raw; // a paletted cut-out stores black there: nothing pale to fill
    const key = { width: img.width, height: img.height, wrap: WRAP_MODES[wrap] };
    const h = this.textures.acquire(id, key, img.data, alphaTested ? alphaTestRef(pal) : 0, !id.endsWith(':h'));
    if (!h) {
      const s = shrink ? this.acquireShrunk(id, img, pal, wrap, scanCutouts, alphaTested) : REFUSED;
      // Pressure is set by any refusal that reaches here, including the inner one at a shrink step: a refusal at ~1 sets it even when ~2 then succeeds, which is real pressure.
      // Only a shrink whose FIRST step found room leaves it alone, so that case does not make the next load evict idle objects.
      if (s === REFUSED) this.pressure = true;
      else this.reclaim = true; // ... but the grace list is still the room it upgrades into
      return s;
    }
    const paletted = pal;
    const cutouts = scanCutouts ? hasCutoutTexels(img.data, img.width, img.height) : undefined;
    this.images.set(id, { key, paletted, cutouts });
    return { h, paletted, cutouts: cutouts ?? true };
  }

  /**
   * The full-size image found no bucket (the byte budget is spent, or one layer of its size is past the device or group limit): take a layer for a half-size copy, then a quarter,
   * up to SHRINK_STEPS_MAX. The copy is held under `<id>~<n>`, shared by every surface that shrinks the same image the same amount. REFUSED when no size fits.
   */
  private acquireShrunk(id: string, img: RgbaImage, paletted: boolean, wrap: number, scanCutouts: boolean, alphaTested: boolean): Acquired {
    let w = img.width, h = img.height;
    for (let n = 1; n <= SHRINK_STEPS_MAX; n++) {
      if (w <= 1 && h <= 1) break;
      w = Math.max(1, w >> 1); h = Math.max(1, h >> 1);
      const sid = `${id}~${n}`;
      const r = this.acquire(sid, () => { const small = downsampleRGBA(img, n); return paletted ? markPalettedImage(small) : small; }, wrap, false, scanCutouts, alphaTested);
      if (r && r !== REFUSED) return { h: r.h, paletted: r.paletted, cutouts: r.cutouts, id: sid };
    }
    return REFUSED;
  }

  private releaseImage(id: string): void {
    if (!id) return;
    this.textures.release(id);
    if (this.textures.refs(id) === 0) this.images.delete(id);
  }

  private solidAcquire(rgb: number): { id: string; h: LayerHandle } | null {
    const id = `c:${rgb.toString(16)}`;
    const r = this.acquire(id, () => ({ data: new Uint8Array([(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255, 255]), width: 1, height: 1 }), WRAP_REPEAT);
    return r && r !== REFUSED ? { id, h: r.h } : null;
  }

  private missingAcquire(): { id: string; h: LayerHandle } | null {
    const r = this.acquire('c:missing', () => ({ data: new Uint8Array([255, 0, 255, 255]), width: 1, height: 1 }), WRAP_REPEAT);
    return r && r !== REFUSED ? { id: 'c:missing', h: r.h } : null;
  }

  /**
   * The surfaces of a GfxObj whose texture has an outermost texel ring that is not black (above SKY_EDGE_BLACK_MAX): an additive sky arc quad with such a border draws as
   * a visible square, so the DreamWeave edition fades THAT surface to black at the edge (the deleted three skyQuadEdge.ts decided per surface map, as this does; only Moon B's
   * halo surface qualifies in the shipped region, its disc surface in the same GfxObj does not). Decodes the object's textures (cached by the decoder); a surface with no
   * texture, or one that fails to decode, does not count. Called once per sky rebuild, never per frame.
   */
  arcEdgeFadeSurfaces(gfxId: number): number[] {
    const out: number[] = [];
    const gfx = this.loadGfx(gfxId);
    if (!gfx) return out;
    for (const sid of gfx.surfaces) {
      const s = sid ? this.readSurface(sid) : null;
      if (!s || !s.origTextureId) continue;
      const isClip = (s.type & SurfaceType.Base1ClipMap) !== 0;
      if ((s.type & SurfaceType.Base1Image) === 0 && !isClip) continue;
      let img: { data: ArrayLike<number>; width: number; height: number } | null = null;
      try { img = this.decoder.getRGBA(s.origTextureId, s.origPaletteId || undefined, isClip); } catch { img = null; }
      if (img && skyBorderMaxVisible(img) > SKY_EDGE_BLACK_MAX && out.indexOf(sid) < 0) out.push(sid);
    }
    return out;
  }

  /** The surface's slot, delayed list and pipeline for one wrap mode (surface id 0 / unreadable = the magenta missing layer, opaque). */
  surfaceBinding(surfaceId: number, clamp: boolean | number): Binding {
    const wrap = Number(clamp); // a WRAP_* code; retail's flag is WRAP_REPEAT / WRAP_CLAMP
    const key = surfaceId * 4 + wrap;
    const have = this.surfaceBindings.get(key);
    if (have) return have;
    const s = surfaceId ? this.readSurface(surfaceId) : null;
    let awaitSince = -1;
    let layer: LayerHandle | null = null;
    let imageId = '';
    let baseImageId = ''; // the full-size image this binding stands for: `imageId` unless it holds a shrunk copy (`<id>~n`)
    let paletted = false;
    let degraded = false;
    let cutouts = true; // unknown or unreadable counts as having cut-out texels (as the host's textureHasCutouts)
    let hi = false;
    let hiWant = false;
    let type = s ? s.type : 0;
    if (s) {
      const isClip = (s.type & SurfaceType.Base1ClipMap) !== 0;
      const hasTexture = (s.type & SurfaceType.Base1Image) !== 0 || isClip;
      if (hasTexture && s.origTextureId) {
        const id = `t:${s.origTextureId}:${s.origPaletteId}:${clipImageCode(s.type)}:${wrap}`;
        const hr = this.tryHiRes(s, wrap, isClip);
        hiWant = hr === HI_PENDING;
        const seen = datMissEpoch(); // after the highres try: its "not yet" read says nothing about the portal level's decode below
        const r = hr !== null && hr !== HI_PENDING ? null : this.acquire(id, this.whole(() => { try { return this.decoder.getRGBA(s.origTextureId, s.origPaletteId || undefined, isClip); } catch { return null; } }), wrap, true, isTranslucentOnlyType(s.type), isClipCutout(s.type), clipImageCode(s.type));
        if (hr !== null && hr !== HI_PENDING) { layer = hr.r.h; imageId = hr.id; baseImageId = id; paletted = hr.r.paletted; cutouts = hr.r.cutouts; hi = true; } // the highres level (Very High)
        else if (r === REFUSED) degraded = true; // decoded, but the arrays are full even for a shrunk copy: retried once a layer is freed
        else if (r) { layer = r.h; imageId = r.id ?? id; baseImageId = id; paletted = r.paletted; cutouts = r.cutouts; degraded = r.id !== undefined; } // a shrunk copy is retried at full size too
        else if (!noDatMissSince(seen)) { degraded = true; awaitSince = this.startWaiting(); baseImageId = id; } // not decodable YET (streaming): the flat colour until the file arrives (`retryOnArrival`); a file the dat lacks falls to the colour for good
      }
      if (!layer) {
        const unlit = (s.type & (SurfaceType.Luminous | SurfaceType.Additive)) !== 0;
        const r = this.solidAcquire(s.colorValue ? s.colorValue & 0xffffff : unlit ? 0xffffff : 0xcccccc);
        if (r) { layer = r.h; imageId = r.id; }
      }
    } else {
      const r = this.missingAcquire();
      if (r) { layer = r.h; imageId = r.id; }
      type = 0;
    }
    if (!layer) {
      const r = this.missingAcquire();
      if (r) { layer = r.h; imageId = r.id; } else { layer = { bucket: 0, layer: 0 }; imageId = ''; }
      degraded = true;
    }
    const st = surfaceDrawState(type);
    const delay = surfaceDelayList(type);
    const list = delay === 'none' ? 'opaque' : delay;
    const rec = this.recordFor(s, type, layer, paletted);
    const slot = this.takeSlot();
    this.surfaces.set(slot, rec);
    this.setSlotCaster(slot, s, type, cutouts);
    delete this.slotBucket[slot];
    const pipeline = list === 'opaque' ? PIPE_MESH_OPAQUE : list === 'clip' ? PIPE_MESH_CLIP : st.blend ? alphaPipelineFor(st.src, st.dst) : PIPE_MESH_ALPHA;
    this.slotPipeline[slot] = pipeline;
    const b: Binding = { slot, list, pipeline, key, refs: 0, imageId, baseImageId: baseImageId || imageId, degraded, triedAt: this.textures.layersFreed, surf: s, awaitSince, hi };
    this.surfaceBindings.set(key, b);
    this.bindingBySlot.set(slot, b);
    if (hiWant) this.hiWanted.add(b);
    return b;
  }

  /** Per surface slot: its shadow-caster class (`PartCaster.ts` SURF_*), fixed when the slot's binding is made (rewritten when a degraded one is upgraded). */
  private slotCasterCls = new Uint8Array(256);

  private setSlotCaster(slot: number, s: Surface | null, type: number, cutouts: boolean): void {
    if (slot >= this.slotCasterCls.length) { const g = new Uint8Array(Math.max(slot + 1, this.slotCasterCls.length * 2)); g.set(this.slotCasterCls); this.slotCasterCls = g; }
    // A clip surface's alpha test needs its texture: the surface declares one (an image or a clip map with a texture id).
    const textured = s !== null && ((s.type & (SurfaceType.Base1Image | SurfaceType.Base1ClipMap)) !== 0) && s.origTextureId !== 0;
    this.slotCasterCls[slot] = s === null ? SURF_NO_CAST : surfaceCasterClass(type, (type & SurfaceType.Translucent) !== 0 ? s.translucency : 0, textured, cutouts);
  }

  /** Shadow-caster class of surface slot `slot` (`PartCaster.ts` SURF_NO_CAST / SURF_OPAQUE / SURF_CLIP). */
  slotCaster(slot: number): number { return slot < this.slotCasterCls.length ? this.slotCasterCls[slot] : SURF_NO_CAST; }

  /** Shadow-caster class of batch row `row` (its surface slot's class: the base surface, whatever an ObjDesc remap draws it with). */
  batchCaster(row: number): number { return this.slotCaster(this.batches.slot[row]); }

  /** Alpha-test reference (0..1) the surface slot's clip batches are drawn with; 0 for a slot with no alpha test. */
  slotAlphaRef(slot: number): number { return this.surfaces.tex.shadow[slot * 8 + 2] ?? 0; }

  /**
   * M6 S1: the part-level caster bits of `chain` (`PartCaster.ts partCasterBits`): read from its LEVEL-0 mesh's batches (an env cell's own mesh never casts) and that mesh's
   * radius (the host's rule ignores every scale). `character` = a creature's or the player's part (near cascade only, any size).
   */
  casterBits(chain: number, character: boolean): number {
    const c = this.chains[chain];
    if (!c || c.dead) return 0;
    const mi = c.levelMesh.length > 0 && c.levelMesh[0] >= 0 ? c.levelMesh[0] : c.boundsMesh;
    const m = mi >= 0 ? this.meshes[mi] : undefined;
    if (!m || m.dead || m.cell) return 0;
    const first = m.batchStart;
    return partCasterBits(m.batchEnd - first, (k) => this.batchCaster(first + k), m.radius, character);
  }

  /**
   * V5: is object `rec` vegetation. The test is DAT surface data, never a texture name: the object has a part whose LEVEL-0 mesh draws a surface of the alpha-tested (clip-map) kind,
   * `SurfaceType.Base1ClipMap`, the type the dat gives a leaf card or a blade of grass (a cut-out texture) and a rock, a wall, a trunk or a roof (an opaque image) never has. The part's
   * own opaque polygons (a trunk in the same mesh as its crown) are carried along with it, and `partSway` keeps them planted by height. Memoised on the record.
   */
  isFoliage(rec: ObjectRec): boolean {
    if (rec.foliage !== undefined) return rec.foliage;
    let found = false, allSeen = true;
    for (const p of rec.parts) {
      const c = this.chains[p.chain];
      if (!c || c.dead) { allSeen = false; continue; }
      const mi = c.levelMesh.length > 0 && c.levelMesh[0] >= 0 ? c.levelMesh[0] : c.boundsMesh;
      const m = mi >= 0 ? this.meshes[mi] : undefined;
      if (!m || m.dead) { allSeen = false; continue; }
      if (m.cell) continue; // a cell mesh is never vegetation, and that never changes
      for (let row = m.batchStart; row < m.batchEnd && !found; row++) if (this.batches.pipeline[row] === PIPE_MESH_CLIP) found = true;
      if (found) break;
    }
    // A "no" is remembered only when every part's mesh was actually inspected: a part whose chain or mesh was missing or dead at this call (evicted) says nothing about the object. `World.addObject` asks while the
    // record is retained, where that cannot happen, so this guards a caller that asks about a record it no longer holds.
    if (found || allSeen) rec.foliage = found;
    return found;
  }

  /** The surface record of a surface drawn with `layer`. */
  private recordFor(s: Surface | null, type: number, layer: LayerHandle, paletted: boolean): SurfaceRecord {
    const st = surfaceDrawState(type);
    const unlit = (type & (SurfaceType.Luminous | SurfaceType.Additive)) !== 0;
    return {
      bucket: layer.bucket, layer: layer.layer,
      alphaRef: st.alphaTest ? alphaTestRef(paletted) / 255 : 0,
      luminosity: unlit ? 1 : s && s.luminosity > 0 ? s.luminosity : 0,
      translucency: (type & SurfaceType.Translucent) !== 0 && s ? s.translucency : 0,
      uvScrollU: 0, uvScrollV: 0,
      flags: surfaceBlendsAdditive(type) ? SURFACE_FLAG_ADDITIVE : 0,
    };
  }

  /**
   * Bindings that fell back to the missing-texture layer because the texture arrays were full are NOT final: a refused acquire is never
   * cached, so once layers were freed (idle objects collected) each is tried again and, when its texture now fits, its surface record and
   * the batch rows that name its slot are rewritten in place. Returns how many were upgraded.
   */
  private retryDegraded(arrival = false, poll = false): number {
    let upgraded = 0;
    const keepReclaim = this.reclaim;
    const keep = this.pressure; // a retry refused again must not make the next load evict every idle object
    const freed = this.textures.layersFreed;
    const now = arrival ? missNow() : 0;
    for (const b of this.bindingBySlot.values()) {
      // A refusal can only turn into a success after a layer was freed: skip the decode and the acquire when none was since the last try.
      // A binding waiting for a streamed texture is retried when a file arrives (`arrival`), not when a layer is freed.
      const waiting = b.awaitSince >= 0;
      if (!b.degraded || (waiting ? !arrival : b.triedAt === freed)) continue;
      if (waiting && !poll && now - b.awaitSince > MISS_GIVE_UP_MS) continue; // no progress for the whole window: left to the slow poll, not forgotten
      b.triedAt = freed;
      const surfaceId = Math.floor(b.key / 4), wrap = b.key % 4;
      const s = surfaceId ? this.readSurface(surfaceId) : null;
      if (!s) { b.degraded = false; if (waiting) { b.awaitSince = -1; this.awaiting--; } continue; }
      const isClip = (s.type & SurfaceType.Base1ClipMap) !== 0;
      if (!(((s.type & SurfaceType.Base1Image) !== 0 || isClip) && s.origTextureId)) { b.degraded = false; if (waiting) { b.awaitSince = -1; this.awaiting--; } continue; }
      const id = `t:${s.origTextureId}:${s.origPaletteId}:${clipImageCode(s.type)}:${wrap}`;
      // A binding drawing a flat colour may now take a shrunk copy; one already on a shrunk copy only moves when the full image fits (a shrunk-for-shrunk swap would churn layers).
      const flat = b.imageId.startsWith('c:');
      const hr = this.tryHiRes(s, wrap, isClip); // Very High: the highres level first, the portal level below when it is not here yet or does not fit
      if (hr !== null && hr !== HI_PENDING) {
        if (waiting) { b.awaitSince = -1; this.awaiting--; }
        this.rebind(b, s, hr.r, hr.id, id, true);
        upgraded++;
        continue;
      }
      const seen = datMissEpoch();
      const r = this.acquire(id, this.whole(() => { try { return this.decoder.getRGBA(s.origTextureId, s.origPaletteId || undefined, isClip); } catch { return null; } }), wrap, flat, isTranslucentOnlyType(s.type), isClipCutout(s.type), clipImageCode(s.type));
      if (r === REFUSED) continue; // still full: tried again after the next layer is freed
      if (!r) {
        if (!noDatMissSince(seen)) { if (!waiting) b.awaitSince = this.startWaiting(); continue; } // (its texture or palette) still on its way: tried at the next arrival
        b.degraded = false; if (waiting) { b.awaitSince = -1; this.awaiting--; } continue; // undecodable: final, never retried
      }
      if (waiting) { b.awaitSince = -1; this.awaiting--; }
      if (hr === HI_PENDING) this.hiWanted.add(b);
      this.rebind(b, s, r, r.id ?? id, id, false, r.id !== undefined);
      upgraded++;
    }
    this.pressure = keep;
    this.reclaim = keepReclaim;
    return upgraded;
  }

  /**
   * Point binding `b` at another image: its surface record and the batch rows that name its slot are rewritten in place (the meshes already name the slot), and the old
   * image's layer is given back. `base` is the level-free id (`overrideFor` compares against it), `hi` whether the image is the highres level's.
   */
  private rebind(b: Binding, s: Surface, r: { h: LayerHandle; paletted: boolean; cutouts: boolean }, imageId: string, base: string, hi: boolean, degraded = false): void {
    const old = b.imageId;
    b.imageId = imageId; b.baseImageId = base; b.degraded = degraded; b.hi = hi;
    if (hi) this.hiWanted.delete(b);
    this.surfaces.set(b.slot, this.recordFor(s, s.type, r.h, r.paletted));
    this.setSlotCaster(b.slot, s, s.type, r.cutouts);
    delete this.slotBucket[b.slot];
    for (const m of this.meshes) {
      if (m.dead) continue;
      for (let row = m.batchStart; row < m.batchEnd; row++) if (this.batches.slot[row] === b.slot) this.batches.bucket[row] = r.h.bucket;
    }
    this.releaseImage(old);
  }

  // ------------------------------------------------------------------------------------------------ the highres level (Very High)

  /** Environment Texture Detail "Very High" with the HiFi dat mounted: a textured surface draws its texture's highres level (client_highres.dat), as the three client at fdf0e334 did. */
  private hiOn = false;
  /** Bindings drawing the portal level though the highres level is wanted: its file is not here yet (streaming), or the arrays have no room. Retried on an arrival and when a layer is freed. */
  private readonly hiWanted = new Set<Binding>();
  private hiTriedAt = -1;
  /** Bindings still to be re-levelled after the level changed, drained a few at a time by `stepLevel`. */
  private levelQueue: Binding[] = [];
  private levelAt = 0;
  /** Level-0 leaves already asked of the store (a read queues the fetch; a second ask is never needed: the arrival signal retries). */
  private readonly hiAsked = new Set<number>();
  /** Override bindings drawing the portal level though the highres level is wanted (leaf not here yet / no room). */
  private readonly hiWantedOv = new Set<OverrideBinding>();
  private ovQueue: OverrideBinding[] = [];
  private ovAt = 0;
  private ovEpoch = 0;
  /** Moves of an override binding between levels so far (never decreases): the remaps that copied its bucket are stale when this changes. */
  get overrideEpoch(): number { return this.ovEpoch; }
  private readonly hiToAsk = new Map<number, { getFileData(id: number): ArrayBuffer | null }>();
  /** Bindings still on the highres layer though the portal level is wanted again (the switch back was refused: no room for the portal layer). Retried when a layer is freed. */
  private readonly loWanted = new Set<Binding>();
  private readonly loWantedOv = new Set<OverrideBinding>();
  /** An override binding's move is due (its leaf arrived, or a layer was freed). Overrides only ever move inside `stepLevel`, which `Acgl2.beginFrame` follows with `AppearanceLib.refreshLevels`: a remap never keeps a bucket its binding has left, for any draw. */
  private ovRetryDue = false;

  /** Whether the highres level is being drawn. */
  get highRes(): boolean { return this.hiOn; }

  /**
   * The Very High switch. `db` is the mounted client_highres.dat while Environment Texture Detail is Very High, else null. A change re-levels every textured surface binding in
   * place, a few per frame (`stepLevel`): the highres image and the portal image are different layers, so a switch decodes and uploads once. Called each frame by `Acgl2.beginFrame`:
   * with no change it is one reference compare.
   */
  setHighRes(db: import('@ac/dat-parser/DatDatabase.js').DatDatabase | null): void {
    const on = db !== null;
    if (db !== null && this.decoder.highRes !== db) this.decoder.setHighResDb(db);
    if (on === this.hiOn) return;
    this.hiOn = on;
    this.levelQueue = [];
    for (const b of this.bindingBySlot.values()) if (b.surf && !b.imageId.startsWith('c:') && b.imageId !== '') this.levelQueue.push(b);
    this.levelAt = 0;
    this.ovQueue = [...this.overrides.values()].filter((o) => o.src !== undefined);
    this.ovAt = 0;
    // A dropped ask must be askable again (a leaf asked before a quick off/on would otherwise stay at the portal level for good).
    this.hiToAsk.clear(); this.hiAsked.clear();
    this.loWanted.clear(); this.loWantedOv.clear(); this.ovRetryDue = false;
    if (!on) { this.hiWanted.clear(); this.hiWantedOv.clear(); }
  }

  /** Surface bindings drawing the highres image now, and ones that hold the portal level but want the highres one (probes: tools/acgl2-hires-ab.ts). */
  get highResBindings(): number { let n = 0; for (const b of this.bindingBySlot.values()) if (b.hi) n++; return n; }
  get highResPending(): number { return this.hiWanted.size + this.hiWantedOv.size; }

  /** Bindings still waiting to be re-levelled (the host's frame step and the tests read it). */
  get levelPending(): number { return this.levelQueue.length - this.levelAt + this.ovQueue.length - this.ovAt; }

  /** Re-level queued bindings until `budgetMs` is spent (at least one). Free when the queue is empty. Returns how many changed their image. */
  stepLevel(budgetMs = 2): number {
    if (this.hiToAsk.size > 0) {
      // A read of a listed, not-resident leaf counts a miss and queues the fetch: the arrival signal then retries the bindings waiting for it (`retryHiWanted`). Not through `readStruct`: the
      // chain-undo guard counts structural misses, and this is no build's read.
      const ask = [...this.hiToAsk]; this.hiToAsk.clear();
      for (const [id, holder] of ask) { try { holder.getFileData(id); } catch { /* an unreadable leaf stays pending */ } }
    }
    if (!this.hiOn && (this.loWanted.size > 0 || this.loWantedOv.size > 0)) this.retryHiWanted(false); // a refused switch back: High must not keep a highres layer
    let changed = 0;
    if (this.ovRetryDue) {
      this.ovRetryDue = false;
      for (const o of [...(this.hiOn ? this.hiWantedOv : this.loWantedOv)]) {
        if (this.overrides.get(o.key) !== o) { this.hiWantedOv.delete(o); this.loWantedOv.delete(o); continue; }
        if (this.releveledOverride(o)) changed++;
      }
    }
    if (this.levelAt >= this.levelQueue.length && this.ovAt >= this.ovQueue.length) return changed;
    const t0 = missNow(); // after the idle return: a frame with nothing queued reads no clock (a boxed number per frame, caught by the cell-frame allocation probe)
    while (this.levelAt < this.levelQueue.length) {
      const b = this.levelQueue[this.levelAt++];
      if (this.bindingBySlot.get(b.slot) === b && this.relevel(b)) changed++;
      if (missNow() - t0 >= budgetMs) break;
    }
    if (this.levelAt >= this.levelQueue.length) { this.levelQueue = []; this.levelAt = 0; }
    while (this.levelQueue.length === 0 && this.ovAt < this.ovQueue.length && missNow() - t0 < budgetMs) {
      const o = this.ovQueue[this.ovAt++];
      if (this.overrides.get(o.key) === o && this.releveledOverride(o)) changed++;
    }
    if (this.levelQueue.length === 0 && this.ovAt >= this.ovQueue.length) { this.ovQueue = []; this.ovAt = 0; }
    return changed;
  }

  /** Move one override binding to the level now wanted, in place (its slot's surface record, bucket and image id); true when it moved. */
  private releveledOverride(o: OverrideBinding): boolean {
    const src = o.src;
    if (!src || o.imageId.startsWith('c:')) return false;
    const s = src.s;
    const alphaTested = isClipCutout(s.type);
    const keep = this.pressure;
    try {
      let r: Acquired = null; let imageId: string; let hi: boolean;
      if (this.hiOn) {
        if (o.hi) return false;
        const leaf = this.hiLeaf(src.textureId);
        if (leaf === HI_NONE) { this.hiWantedOv.delete(o); return false; }
        if (leaf === HI_WAIT) { this.hiWantedOv.add(o); return false; }
        imageId = `${src.baseId}:h`; hi = true;
        const seen = datMissEpoch();
        r = this.acquire(imageId, this.whole(() => this.hiDecodeOf(src.textureId, src.paletteId, src.paletteColors, src.isClip)), src.wrap, false, false, alphaTested, clipImageCode(s.type));
        if (!r || r === REFUSED) { if (r === REFUSED || !noDatMissSince(seen)) this.hiWantedOv.add(o); else this.hiWantedOv.delete(o); return false; } // undecodable for good: the portal level is final
      } else {
        this.hiWantedOv.delete(o);
        if (!o.hi) { this.loWantedOv.delete(o); return false; }
        imageId = src.baseId; hi = false;
        const decode = (): RgbaImage | null => { try { return src.paletteColors ? this.decoder.getRGBAWithPalette(src.textureId, src.paletteColors, src.isClip) : this.decoder.getRGBA(src.textureId, src.paletteId, src.isClip); } catch { return null; } };
        r = this.acquire(imageId, this.whole(decode), src.wrap, isTranslucentOnlyType(s.type), false, alphaTested, clipImageCode(s.type));
        if (!r || r === REFUSED) { this.loWantedOv.add(o); return false; } // keeps the highres image until a layer is freed (`retryHiWanted`)
        this.loWantedOv.delete(o);
      }
      const old = o.imageId;
      o.imageId = r.id ?? imageId; o.bucket = r.h.bucket; o.hi = hi;
      this.surfaces.set(o.slot, this.recordFor(s, s.type, r.h, r.paletted));
      this.setSlotCaster(o.slot, s, s.type, r.cutouts);
      delete this.slotBucket[o.slot];
      this.releaseImage(old);
      if (hi) this.hiWantedOv.delete(o);
      this.ovEpoch++;
      return true;
    } finally { this.pressure = keep; }
  }

  private hiDecodeOf(textureId: number, paletteId: number | undefined, paletteColors: number[] | undefined, isClip: boolean): RgbaImage | null {
    try { return paletteColors ? this.decoder.getRGBAWithPalette(textureId, paletteColors, isClip, 'hires') : this.decoder.getRGBA(textureId, paletteId, isClip, 'hires'); } catch { return null; }
  }

  /**
   * A detail surface's image at the level now wanted (`index.ts loadDetail`): the highres level at Very High when the SurfaceTexture has one and its leaf is here; the portal level
   * otherwise. `wait` = the highres level is wanted but its leaf is on its way (the portal image is returned meanwhile): ask again after an arrival.
   */
  detailImage(gid: number): { img: RgbaImage | null; hi: boolean; wait: boolean } {
    const leaf = this.hiLeaf(gid);
    if (leaf === 1) {
      const img = this.whole(() => this.hiDecodeOf(gid, undefined, undefined, false))();
      if (img) return { img, hi: true, wait: false };
    }
    let img: RgbaImage | null = null;
    try { img = this.decoder.getRGBA(gid); } catch { img = null; }
    return { img, hi: false, wait: leaf === HI_WAIT }; // a resident leaf that cannot decode is final: the portal image stays and nothing asks again
  }

  /** Move one in-use binding to the level now wanted. A binding that is degraded (flat colour, shrunk copy) is left to `retryDegraded`, which asks `tryHiRes` too. True when its image changed. */
  private relevel(b: Binding): boolean {
    const s = b.surf;
    if (!s || b.degraded || b.imageId.startsWith('c:')) return false;
    const isClip = (s.type & SurfaceType.Base1ClipMap) !== 0;
    if (!(((s.type & SurfaceType.Base1Image) !== 0 || isClip) && s.origTextureId)) return false;
    const wrap = b.key % 4;
    const id = `t:${s.origTextureId}:${s.origPaletteId}:${clipImageCode(s.type)}:${wrap}`;
    if (this.hiOn) {
      if (b.hi) return false;
      const hr = this.tryHiRes(s, wrap, isClip);
      if (hr === HI_PENDING) { this.hiWanted.add(b); return false; }
      if (hr === null) { this.hiWanted.delete(b); return false; } // the texture has no highres level: the portal level is final
      this.rebind(b, s, hr.r, hr.id, id, true);
      return true;
    }
    this.hiWanted.delete(b);
    if (!b.hi) { this.loWanted.delete(b); return false; }
    const r = this.acquire(id, this.whole(() => { try { return this.decoder.getRGBA(s.origTextureId, s.origPaletteId || undefined, isClip); } catch { return null; } }), wrap, true, isTranslucentOnlyType(s.type), isClipCutout(s.type), clipImageCode(s.type));
    if (!r || r === REFUSED) { this.loWanted.add(b); return false; } // keeps the highres image until a layer is freed (`retryHiWanted`)
    this.loWanted.delete(b);
    this.rebind(b, s, r, r.id ?? id, id, false, r.id !== undefined);
    return true;
  }

  /** A streamed file arrived, or a layer was freed: the bindings that hold the portal level but want the highres one try again. Free when none wait. */
  private retryHiWanted(force: boolean): void {
    const up = this.hiOn;
    const bs = up ? this.hiWanted : this.loWanted, os = up ? this.hiWantedOv : this.loWantedOv;
    if (bs.size === 0 && os.size === 0) return;
    const stamp = this.textures.layersFreed + this.arrivals;
    if (!force && stamp === this.hiTriedAt) return;
    this.hiTriedAt = stamp;
    for (const b of [...bs]) {
      if (this.bindingBySlot.get(b.slot) !== b) { bs.delete(b); continue; }
      this.relevel(b);
    }
    if (os.size > 0) this.ovRetryDue = true; // the overrides move in `stepLevel`, before the remaps are refreshed (never from a build)
  }

  /**
   * Where a texture's level-0 leaf stands: HI_NONE (the texture has no highres level, or highres is off: the portal level is final), HI_WAIT (it has one that is not resident yet: asked of
   * the store once by `stepLevel`, the arrival signal retries) or 1 (here: decode it).
   */
  private hiLeaf(textureId: number): number {
    if (!this.hiOn) return HI_NONE;
    const l0 = this.decoder.resolveLevelTextureId(textureId, 'hires');
    if (l0 === null) return HI_NONE;
    const holder = this.src.portal.hasFile(l0) ? this.src.portal : this.decoder.highRes;
    if (holder !== null && residentNow(holder, l0) === false) { // a peek: no read, no miss counted
      // Nothing has asked the store for this leaf (the streamer fetched the level-0 files only of the closures it walked while Very High was on): `stepLevel` asks once, outside any build.
      if (!this.hiAsked.has(l0)) { this.hiAsked.add(l0); this.hiToAsk.set(l0, holder); }
      return HI_WAIT;
    }
    if (this.hiAsked.size > 0) this.hiAsked.delete(l0); // here now: a later eviction of it must be askable again
    return 1;
  }

  /**
   * The highres image of a surface's texture as a layer, or why not: null = this surface has no highres level (or highres is off): the portal level is final; HI_PENDING =
   * it has one but it cannot be held yet (the file is on its way, or the arrays are full): draw the portal level now and ask again (`retryHiWanted`). The level is its own layer (`<id>:h`):
   * it is never shrunk (a shrunk highres image is the portal image at a worse filter), and a refusal does not count as pressure (it must not evict idle objects).
   */
  private tryHiRes(s: Surface, wrap: number, isClip: boolean): { r: { h: LayerHandle; paletted: boolean; cutouts: boolean }; id: string } | typeof HI_PENDING | null {
    if (!this.hiOn || !s.origTextureId) return null;
    const id = `t:${s.origTextureId}:${s.origPaletteId}:${clipImageCode(s.type)}:${wrap}:h`;
    const leaf = this.images.has(id) ? 1 : this.hiLeaf(s.origTextureId);
    if (leaf === HI_NONE) return null;
    if (leaf === HI_WAIT) return HI_PENDING;
    const keep = this.pressure;
    const seen = datMissEpoch();
    const r = this.acquire(id, this.whole(() => { try { return this.decoder.getRGBA(s.origTextureId, s.origPaletteId || undefined, isClip, 'hires'); } catch { return null; } }), wrap, false, isTranslucentOnlyType(s.type), isClipCutout(s.type), clipImageCode(s.type));
    this.pressure = keep;
    if (r && r !== REFUSED) return { r, id };
    return r === REFUSED || !noDatMissSince(seen) ? HI_PENDING : null;
  }

  /** Bindings drawing a flat colour until a streamed texture arrives (`retryOnArrival` does nothing while this is 0). */
  private awaiting = 0;
  /** `missNow()` of the newest wait begun (a binding's or an override's first miss): while it is within `MISS_GIVE_UP_MS`, an arrival signal bumps `retryStamp`. */
  private newestWait = -Infinity;
  /** A binding starts waiting for a streamed texture now: counted, and its first-miss time returned. */
  private startWaiting(): number { const t = missNow(); this.awaiting++; if (t > this.newestWait) this.newestWait = t; return t; }
  /** Arrival signals handled; with `layersFreed` it is the stamp a refused override waits on (`retryStamp`). */
  private arrivals = 0;

  /**
   * A streamed file arrived (the dat store's `onDatMissResolved`): the bindings that fell to a flat colour because their texture had not arrived try it again, and the
   * ones that find it are upgraded in place (their surface record and the batch rows that name the slot are rewritten, as `retryDegraded` does for a layer that was
   * full). Returns how many were upgraded. Free when nothing waits.
   */
  retryOnArrival(poll = false): number {
    const hiPending = this.hiWanted.size + this.hiWantedOv.size + this.loWanted.size + this.loWantedOv.size;
    if (this.awaiting === 0 && this.missFirst.size === 0 && hiPending === 0) return 0;
    // A refused override is asked again when this changes. A signal changes it only while some wait is within its window; the slow poll always does.
    if (poll || missNow() - this.newestWait <= MISS_GIVE_UP_MS || hiPending > 0) this.arrivals++;
    this.sweepMissFirst();
    const upgraded = this.awaiting === 0 ? 0 : this.retryDegraded(true, poll);
    this.retryHiWanted(true);
    return upgraded;
  }

  /** `layersFreed` plus the arrivals handled: it changes whenever a refused (array full, or texture not here yet) override may now succeed. */
  get retryStamp(): number { return this.textures.layersFreed + this.arrivals; }

  /** Per override image: when its texture first read as "not yet" (the window after which a signal no longer retries it; the slow poll always does). */
  private readonly missFirst = new Map<string, number>();
  private sweepMissFirst(): void {
    if (this.missFirst.size === 0) return;
    const now = missNow();
    for (const [k, t] of this.missFirst) if (now - t > MISS_FIRST_KEEP_MS) this.missFirst.delete(k);
  }

  /**
   * True when a Surface file of `ids` has not arrived yet (streaming): a mesh built now would bind the magenta missing layer to that surface for good, so the caller builds
   * nothing and asks again later. A surface id 0 (none) or a file the dat does not hold is not pending.
   */
  surfacesPending(ids: ArrayLike<number>): boolean {
    for (let i = 0; i < ids.length; i++) if (ids[i] !== 0 && isPending(this.src.portal, ids[i])) return true;
    return false;
  }

  /** Whether any of these slots still shows a flat colour because its texture is on its way (the far scenery bake waits for it). */
  slotsWaiting(slots: ArrayLike<number>): boolean {
    for (let i = 0; i < slots.length; i++) { const b = this.bindingBySlot.get(slots[i]); if (b && b.awaitSince >= 0) return true; }
    return false;
  }

  private unrefBinding(slot: number): void {
    const b = this.bindingBySlot.get(slot);
    if (!b || --b.refs > 0) return;
    if (b.awaitSince >= 0) this.awaiting--;
    this.hiWanted.delete(b); this.loWanted.delete(b);
    this.releaseImage(b.imageId);
    this.surfaceBindings.delete(b.key);
    this.bindingBySlot.delete(slot);
    this.freeSlots.push(slot);
  }

  // ------------------------------------------------------------------------------------------------------ overrides (A3.1)

  /**
   * The distinct surface slots a part chain draws with, over every level mesh (a degrade level lists the same surfaces as level 0, and a
   * (surface, wrap) pair has one slot library-wide, so a remap keyed by these slots reaches every level). Memoized on the chain.
   */
  chainSlots(chain: number): readonly number[] {
    const c = this.chains[chain];
    if (!c || c.dead) return [];
    if (c.slotsMemo) return c.slotsMemo;
    const out: number[] = [];
    for (let i = 0; i < c.levelMesh.length; i++) {
      const mi = c.levelMesh[i];
      if (mi < 0) continue;
      for (const sl of this.meshes[mi].slots) if (!out.includes(sl)) out.push(sl);
    }
    c.slotsMemo = out;
    return out;
  }

  /** The surface a slot belongs to (null: the slot is not a live surface binding). `clamp` is retail's both-axes clamp only: a card clamped on one axis (CardEdges.ts) reads false. */
  slotSurface(slot: number): { surfaceId: number; clamp: boolean; surface: Surface | null; imageId: string } | null {
    const b = this.bindingBySlot.get(slot);
    return b ? { surfaceId: Math.floor(b.key / 4), clamp: b.key % 4 === WRAP_CLAMP, surface: b.surf, imageId: b.imageId } : null;
  }

  /**
   * The binding that draws surface slot `fromSlot` for an object whose ObjDesc changes its textures: `surfaceTextureSource` (world-geom, the choice
   * three.js's MaterialFactory makes) names the texture and palette, the image id is `t:<texture>:<palette>:<clip>:<wrap>` where the palette is the
   * composite's content hash (`paletteHash`, world-geom `hashPaletteColors`, computed once per ObjDesc by the caller) or the palette file id (0 = none),
   * and the layer is the one every object asking for the same image shares. The returned binding holds a reference: give it back with `releaseOverride`.
   * Null = nothing to change (the surface draws no texture, or the change resolves to the image the surface already has). An undecodable texture
   * falls to the surface's solid colour, as `surfaceBinding` does. `OVERRIDE_REFUSED` = the arrays are full (the grace list was flushed first).
   */
  overrideFor(fromSlot: number, texOverrides: Map<number, number> | undefined, paletteColors: number[] | undefined, paletteHash: string): OverrideBinding | null | typeof OVERRIDE_REFUSED {
    const b = this.bindingBySlot.get(fromSlot);
    const s = b?.surf;
    if (!b || !s) return null;
    const src = surfaceTextureSource(s, undefined, texOverrides, paletteColors);
    if (!src) return null;
    const wrap = b.key % 4;
    const pal = src.paletteColors ? paletteHash : String(src.paletteId ?? 0);
    const plainId = `t:${src.textureId}:${pal}:${clipImageCode(s.type)}:${wrap}`;
    if (plainId === b.baseImageId) return null;
    // One binding per (surface, wrap, image). The palette hash is a key, not a proof: a hit is confirmed against the palette itself, and two different
    // palettes that hash alike get distinct ids (`#n`), so neither wears the other's colours.
    let key = `${b.key}|${plainId}`, imageId = plainId;
    for (let n = 1; ; n++) {
      const have = this.overrides.get(key);
      if (!have) break;
      if (samePalette(have.palette, src.paletteColors)) {
        if (have.refs++ === 0) this.overrideGrace.delete(key);
        return have;
      }
      key = `${b.key}|${plainId}#${n}`; imageId = `${plainId}#${n}`;
    }
    const decode = (): RgbaImage | null => {
      try { return src.paletteColors ? this.decoder.getRGBAWithPalette(src.textureId, src.paletteColors, src.isClip) : this.decoder.getRGBA(src.textureId, src.paletteId, src.isClip); } catch { return null; }
    };
    const scan = isTranslucentOnlyType(s.type);
    const alphaTested = isClipCutout(s.type);
    // Very High: the highres level when this texture has one and it is here now; a leaf still on its way draws the portal level and the binding is upgraded in place (`stepLevel`).
    let hiHeld = false;
    let hiWait = false;
    let r: Acquired = null;
    const leaf = this.hiLeaf(src.textureId);
    if (leaf === HI_WAIT) hiWait = true;
    else if (leaf !== HI_NONE) {
      const keep = this.pressure;
      const seenHi = datMissEpoch();
      const rh = this.acquire(`${imageId}:h`, this.whole(() => this.hiDecodeOf(src.textureId, src.paletteId, src.paletteColors, src.isClip)), wrap, false, false, alphaTested, clipImageCode(s.type));
      this.pressure = keep;
      if (rh && rh !== REFUSED) { r = rh; hiHeld = true; } else if (rh === REFUSED || !noDatMissSince(seenHi)) hiWait = true; // refused (no room) or not here yet: the portal level now
    }
    const seen = datMissEpoch();
    const whole = this.whole(decode);
    if (!hiHeld) r = this.acquire(imageId, whole, wrap, scan, false, alphaTested, clipImageCode(s.type));
    if (r === REFUSED && this.flushGrace() > 0) r = this.acquire(imageId, whole, wrap, scan, false, alphaTested, clipImageCode(s.type));
    if (r === REFUSED) return OVERRIDE_REFUSED;
    if (!r && !noDatMissSince(seen)) {
      // The texture (or its palette) is not here YET (streaming): refused like a full array, so the object keeps what it draws and the caller retries once a file arrived
      // (`retryStamp`). Never settled on the surface's colour: past `MISS_GIVE_UP_MS` only the slow poll bumps the stamp, so a stuck one stays cheap and a late one is still bound.
      let first = this.missFirst.get(imageId);
      if (first === undefined) { first = missNow(); this.missFirst.set(imageId, first); if (first > this.newestWait) this.newestWait = first; }
      return OVERRIDE_REFUSED;
    }
    this.missFirst.delete(imageId);
    let layer: LayerHandle, held: string, paletted = false, ocut = true;
    if (r) { layer = r.h; held = hiHeld ? `${imageId}:h` : imageId; paletted = r.paletted; ocut = r.cutouts; } else {
      // Undecodable: the surface's solid colour for good, as surfaceBinding falls back.
      const unlit = (s.type & (SurfaceType.Luminous | SurfaceType.Additive)) !== 0;
      const sc = this.solidAcquire(s.colorValue ? s.colorValue & 0xffffff : unlit ? 0xffffff : 0xcccccc) ?? this.missingAcquire();
      if (!sc) return OVERRIDE_REFUSED;
      layer = sc.h; held = sc.id;
    }
    const slot = this.takeSlot();
    this.surfaces.set(slot, this.recordFor(s, s.type, layer, paletted));
    this.setSlotCaster(slot, s, s.type, ocut);
    delete this.slotBucket[slot];
    const palCopy = src.paletteColors?.slice(); // one private copy, shared by the binding and its `src` (neither is mutated)
    const ob: OverrideBinding = { key, slot, bucket: layer.bucket, imageId: held, hi: hiHeld, palette: palCopy, refs: 1,
      src: { s, textureId: src.textureId, paletteId: src.paletteId, paletteColors: palCopy, isClip: src.isClip, wrap, baseId: imageId } };
    this.overrides.set(key, ob);
    if (hiWait && !held.startsWith('c:')) this.hiWantedOv.add(ob);
    return ob;
  }

  /**
   * A binding that draws surface slot `fromSlot` with a BAKED image instead of its own texture (the sky detail's moon and sun discs, M6): the same record as the surface's
   * (blend, luminosity, flags), the baked image's layer, held under `bakeId` (the caller names the content: the same id shares one layer). Taken as an override, so it is
   * given back with `releaseOverride`. Null = the slot is not a live surface binding or the image is unusable; `OVERRIDE_REFUSED` = the arrays are full (the grace list was
   * flushed first). The layer wraps clamp-to-edge, as three's baked texture does.
   */
  bakedOverrideFor(fromSlot: number, bakeId: string, decode: () => RgbaImage | null): OverrideBinding | null | typeof OVERRIDE_REFUSED {
    const b = this.bindingBySlot.get(fromSlot);
    const s = b?.surf;
    if (!b || !s) return null;
    const key = `${b.key}|bake:${bakeId}`;
    const have = this.overrides.get(key);
    if (have) {
      if (have.refs++ === 0) this.overrideGrace.delete(key);
      return have;
    }
    const imageId = `bake:${bakeId}`;
    let r = this.acquire(imageId, decode, WRAP_CLAMP);
    if (r === REFUSED && this.flushGrace() > 0) r = this.acquire(imageId, decode, WRAP_CLAMP);
    if (r === REFUSED) return OVERRIDE_REFUSED;
    if (!r) return null;
    const slot = this.takeSlot();
    this.surfaces.set(slot, this.recordFor(s, s.type, r.h, r.paletted));
    delete this.slotBucket[slot];
    const ob: OverrideBinding = { key, slot, bucket: r.h.bucket, imageId, hi: false, palette: undefined, refs: 1 };
    this.overrides.set(key, ob);
    return ob;
  }

  /**
   * The centroid of the vertices that the triangles drawn with surface slot `slot` reference in mesh `mesh` (each index counted once), in the mesh's own space; false when the
   * mesh has no such triangle. The sky detail scales a moon about its disc's centroid (three: `discCentroid` over the disc sub-mesh's index). Called on a sky rebuild, never per frame.
   */
  slotCentroid(mesh: number, slot: number, out: { x: number; y: number; z: number }): boolean {
    const m = this.meshes[mesh];
    if (!m || m.dead) return false;
    const g = m.geom;
    const seen = new Set<number>();
    for (let t = 0; t < g.surfaceIndices.length; t++) {
      if (m.resolve(g.surfaceIndices[t]).slot !== slot) continue;
      for (let k = 0; k < 3; k++) seen.add(g.indices[t * 3 + k]);
    }
    if (seen.size === 0) return false;
    let x = 0, y = 0, z = 0;
    for (const v of seen) { x += g.positions[v * 3]; y += g.positions[v * 3 + 1]; z += g.positions[v * 3 + 2]; }
    out.x = x / seen.size; out.y = y / seen.size; out.z = z / seen.size;
    return true;
  }

  /** Give back a reference taken by `overrideFor`. At zero the binding waits in the grace list; past `overrideGraceLimit` the oldest unused ones go. */
  releaseOverride(ob: OverrideBinding): void {
    if (ob.refs <= 0) return;
    if (--ob.refs > 0) return;
    this.overrideGrace.set(ob.key, ob);
    this.trimGrace(this.overrideGraceLimit);
  }

  private trimGrace(limit: number): number {
    let freed = 0;
    while (this.overrideGrace.size > limit) {
      const [key, ob] = this.overrideGrace.entries().next().value as [string, OverrideBinding];
      this.overrideGrace.delete(key);
      this.overrides.delete(key);
      this.hiWantedOv.delete(ob); this.loWantedOv.delete(ob);
      this.releaseImage(ob.imageId);
      this.freeSlots.push(ob.slot);
      freed++;
    }
    return freed;
  }

  /** Release every unused override binding now (the arrays refused a texture). Returns how many went. */
  flushGrace(): number { return this.trimGrace(0); }

  /** Texture layers freed so far (never decreases): a refused override can only start to succeed after this changes. */
  get layersFreed(): number { return this.textures.layersFreed; }

  get overrideStats(): { bindings: number; inUse: number; grace: number } {
    return { bindings: this.overrides.size, inUse: this.overrides.size - this.overrideGrace.size, grace: this.overrideGrace.size };
  }

  // ---------------------------------------------------------------------------------------------------------------- meshes

  private loadGfx(id: number): GfxObj | null {
    try {
      const d = readStruct(this.src.portal, id);
      return d ? new GfxObj(new DatReader(d)) : null;
    } catch { return null; }
  }

  /** The arena mesh index of a GfxObj (null: it has no drawable geometry). `building` drops its untextured surfaces. */
  meshFor(gfxId: number, building: boolean): number {
    const key = gfxId * 2 + (building ? 1 : 0);
    const have = this.meshByKey.get(key);
    if (have !== undefined) return have;
    let idx = -1;
    const missed = structuralMisses();
    const gfx = this.loadGfx(gfxId);
    // A GfxObj or one of its Surfaces that streaming has not delivered yet: no mesh now, and nothing cached, so the next ask builds it (a Surface read as absent would bind
    // the magenta missing layer to this mesh for good).
    if (gfx && this.surfacesPending(gfx.surfaces)) return -1;
    if (gfx) idx = this.addMesh(gfx, gfxId, building, key);
    if (structuralMisses() === missed) this.meshByKey.set(key, idx);
    return idx;
  }

  private addMesh(gfx: GfxObj, gfxId: number, building: boolean, key: number): number {
    const g = buildGfxObjGeometry(gfx);
    if (g.indices.length === 0) return -1;
    const tri = g.surfaceIndices.length;
    // Wrapped cut-out cards that end at their picture's border clamp there instead of filtering in the opposite one (CardEdges.ts).
    const edges = cardEdges(g, (si) => { const s = this.readSurface(gfx.surfaces[si] ?? 0); return s !== null && isClipCutout(s.type); });
    // Triangles kept (a building drops the untextured surfaces), keyed by surface index * 4 + wrap.
    const texturedCache = new Map<number, boolean>();
    const textured = (surfIdx: number): boolean => {
      let t = texturedCache.get(surfIdx);
      if (t === undefined) { const sid = gfx.surfaces[surfIdx] ?? 0; t = surfaceIsTextured(sid ? this.readSurface(sid) : null); texturedCache.set(surfIdx, t); }
      return t;
    };
    const idx: number[] = [], skeys: number[] = [], dbl: boolean[] = [], pickBoth: boolean[] = [];
    for (let t = 0; t < tri; t++) {
      const si = g.surfaceIndices[t];
      if (building && !textured(si)) continue;
      // Wound for acgl2's CCW-front test (the winding contract is in the README): world-geom's order is front-facing for an UNMIRRORED right-handed view, and this frame's clip
      // transform carries the CORE.18 mirror (three.js flips its own front face to CW for it, the retired scene/WorldMirror.ts), so swap two
      // indices. Without the swap every model draws inside out: its far side's inner faces show and its near side is culled.
      idx.push(g.indices[t * 3], g.indices[t * 3 + 2], g.indices[t * 3 + 1]);
      skeys.push(si * 4 + (g.clampUV[t] ? WRAP_CLAMP : edges?.get(si)?.wrap ?? WRAP_REPEAT));
      dbl.push(g.doubleSided[t]);
      pickBoth.push(g.pickBothSides[t]);
    }
    if (idx.length === 0) return -1;
    const v = edges ? moveCardUvs(g, idx, (t) => skeys[t] >> 2, edges) : g;
    const geom: MeshGeometryInput = {
      positions: v.positions, normals: v.normals, uvs: v.uvs, indices: Uint16Array.from(idx), surfaceIndices: skeys, doubleSided: dbl, pickBothSides: pickBoth,
    };
    const resolve = (key: number): SurfaceBinding => {
      const b = this.surfaceBinding(gfx.surfaces[key >> 2] ?? 0, key & 3);
      return { slot: b.slot, list: b.list };
    };
    const ds = (gfx.drawingBSP?.rootNode as { sphere?: { origin: { x: number; y: number; z: number }; radius: number } } | undefined)?.sphere;
    return this.registerMesh(geom, resolve, gfxId, building, key, g.batchOrdered, false, false, ds ? { x: ds.origin.x, y: ds.origin.z, z: ds.origin.y, r: ds.radius } : null);
  }

  /** Bounds, entry, arena range, batch rows and surface references of a mesh whose triangles are already in acgl2's winding. */
  private registerMesh(geom: MeshGeometryInput, resolve: (key: number) => SurfaceBinding, gfxId: number, building: boolean, key: number, ordered: boolean, cell: boolean, recolorable = false, drawSphere: { x: number; y: number; z: number; r: number } | null = null): number {
    // Local bounding sphere.
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const p = geom.positions;
    for (let i = 0; i < p.length; i += 3) {
      if (p[i] < minX) minX = p[i]; if (p[i] > maxX) maxX = p[i];
      if (p[i + 1] < minY) minY = p[i + 1]; if (p[i + 1] > maxY) maxY = p[i + 1];
      if (p[i + 2] < minZ) minZ = p[i + 2]; if (p[i + 2] > maxZ) maxZ = p[i + 2];
    }
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
    let r2 = 0;
    for (let i = 0; i < p.length; i += 3) r2 = Math.max(r2, (p[i] - cx) ** 2 + (p[i + 1] - cy) ** 2 + (p[i + 2] - cz) ** 2);
    const entry: MeshEntry = {
      index: this.freeMeshIdx.pop() ?? this.meshes.length, gfxId, building, geom, resolve, rec: null as unknown as MeshRec, batchStart: 0, batchEnd: 0,
      ordered, cell, recolorable, cx, cy, cz, radius: Math.sqrt(r2), bx0: minX, by0: minY, bz0: minZ, bx1: maxX, by1: maxY, bz1: maxZ,
      lx: drawSphere ? drawSphere.x : cx, ly: drawSphere ? drawSphere.y : cy, lz: drawSphere ? drawSphere.z : cz, lradius: drawSphere ? drawSphere.r : Math.sqrt(r2), triangles: geom.indices.length / 3, key, refs: 0, slots: [], dead: false,
    };
    this.placeInArena(entry, true);
    for (const b of entry.rec.batches) if (!entry.slots.includes(b.surfaceSlot)) { entry.slots.push(b.surfaceSlot); this.bindingBySlot.get(b.surfaceSlot)!.refs++; }
    this.meshes[entry.index] = entry;
    return entry.index;
  }

  /** Whether a surface draws at all (an unreadable one counts as textured, so it still shows as the missing layer). */
  surfaceIsTexturedId(surfaceId: number): boolean {
    return surfaceIsTextured(surfaceId ? this.readSurface(surfaceId) : null);
  }

  /**
   * An env cell's mesh (world-geom `buildCellGeometryData` output, already in acgl2's winding) as an arena mesh plus a one-level chain, both owned by the
   * caller (`refs` 1 each; give them back with `releaseCellObject`). `surfaceKeys[t]` is triangle t's batch key `ordinal * 2 + clamp` and
   * `ordinalSurface[ordinal]` that batch's full surface id, so the arena emits batches in the cell's own first-use order. Surfaces resolve through
   * `surfaceBinding` (the same refcounted slots and texture layers every model uses). The chain's sort centre is the mesh's bounding-box centre.
   */
  addCellObject(geom: MeshGeometryInput, ordinalSurface: readonly number[], recolorable = false): { mesh: number; chain: number } {
    const resolve = (key: number): SurfaceBinding => {
      const b = this.surfaceBinding(ordinalSurface[key >> 1] ?? 0, (key & 1) === 1);
      return { slot: b.slot, list: b.list };
    };
    const mesh = this.registerMesh(geom, resolve, 0, false, -1, false, true, recolorable);
    const m = this.meshes[mesh];
    m.refs++;
    const chain = this.freeChainIdx.pop() ?? this.chains.length;
    this.chains[chain] = { gfxId: 0, degrades: null, levelMesh: Int32Array.of(mesh), sortX: m.cx, sortY: m.cy, sortZ: m.cz, boundsMesh: mesh, key: -1, refs: 1, dead: false };
    return { mesh, chain };
  }

  /** Give back a cell's chain: its mesh (arena range, batch rows) and surface references go with it. */
  releaseCellObject(chain: number): void {
    const c = this.chains[chain];
    if (!c || c.dead) return;
    if (c.refs > 0 && --c.refs === 0) this.evictChain(chain);
  }

  private placeInArena(e: MeshEntry, fresh: boolean): void {
    e.rec = this.arena.add(e.geom, e.resolve, e.recolorable ? { recolorable: true } : undefined);
    let row = e.batchStart;
    if (fresh) {
      const n = e.rec.batches.length;
      const reuse = this.freeRows.get(n);
      if (reuse && reuse.length > 0) row = reuse.pop()!; else { row = this.batches.n; for (let k = 0; k < n; k++) this.batches.push(0, 0, 0, 0, 0); }
      e.batchStart = row;
      e.batchEnd = row + n;
    }
    for (const b of e.rec.batches) {
      this.batches.set(row++, this.slotPipeline[b.surfaceSlot], this.bucketOfSlot(b.surfaceSlot), b.surfaceSlot, b.firstIndex, b.count);
    }
  }

  /** Return a mesh whose last chain level is gone: its arena range, its batch rows, and its surface references. */
  private freeMesh(index: number): void {
    const e = this.meshes[index];
    if (!e || e.dead) return;
    this.orphans.delete(index);
    this.arena.remove(e.rec.id);
    for (const slot of e.slots) this.unrefBinding(slot);
    this.meshByKey.delete(e.key);
    const n = e.batchEnd - e.batchStart;
    const fr = this.freeRows.get(n);
    if (fr) fr.push(e.batchStart); else this.freeRows.set(n, [e.batchStart]);
    e.dead = true;
    this.freeMeshIdx.push(index);
  }

  private readonly slotBucket: number[] = [];
  private bucketOfSlot(slot: number): number {
    const have = this.slotBucket[slot];
    if (have !== undefined) return have;
    const b = this.surfaces.tex.shadow[slot * 8] ?? 0; // SurfaceRecord.bucket is float 0 of the slot's 8 floats
    this.slotBucket[slot] = b;
    return b;
  }

  /** Re-add every mesh to a fresh arena (context loss); the batch rows are rewritten in place (same batch count per mesh). */
  rebuildArena(arena: MeshArena): void {
    this.arena = arena;
    for (const e of this.meshes) if (!e.dead) this.placeInArena(e, false);
  }

  // ---------------------------------------------------------------------------------------------------------------- chains

  /** The degrade chain of a part GfxObj as an index into `chains` (-1: unreadable or nothing to draw). A chain with no DIDDegrade is one level. */
  chainFor(gfxId: number, building: boolean): number {
    const key = gfxId * 2 + (building ? 1 : 0);
    const have = this.chainByKey.get(key);
    if (have !== undefined) return have;
    let out = -1;
    const missed = structuralMisses();
    const gfx = this.loadGfx(gfxId);
    if (gfx) {
      let degrades: GfxObjLOD[] | null = null;
      if (gfx.didDegrade) {
        try {
          const d = readStruct(this.src.portal, gfx.didDegrade);
          const parsed = d ? GfxObjDegradeInfo.read(new DatReader(d)) : null;
          if (parsed && parsed.degrades.length > 0) degrades = parsed.degrades;
        } catch { degrades = null; }
      }
      if (structuralMisses() !== missed) return -1; // the degrade list is on its way: a chain built without it would be one level for good
      const ids = degrades ? degrades.map((l) => (l.gfxObjId === 0xffffffff || l.gfxObjId === 0 ? -1 : l.gfxObjId)) : [gfxId];
      const levelMesh = new Int32Array(ids.length);
      let bounds = -1;
      for (let i = 0; i < ids.length; i++) {
        levelMesh[i] = ids[i] < 0 ? -1 : this.meshFor(ids[i], building);
        if (levelMesh[i] >= 0) { this.meshes[levelMesh[i]].refs++; if (bounds < 0) bounds = levelMesh[i]; } // counted at once: nothing later in this call may free it
      }
      if (structuralMisses() !== missed) { // a level's GfxObj is on its way: undo, build no chain now (the meshes already built stay cached for the retry)
        for (let i = 0; i < ids.length; i++) {
          if (levelMesh[i] < 0) continue;
          const m = this.meshes[levelMesh[i]];
          if (--m.refs === 0) this.orphans.set(levelMesh[i], { key: m.key, at: missNow() }); // kept for the retry, swept by `collect` if nobody asks again; every undo restamps it
        }
        return -1;
      }
      if (bounds >= 0) {
        out = this.freeChainIdx.pop() ?? this.chains.length;
        this.chains[out] = { gfxId, degrades, levelMesh, sortX: gfx.sortCenter.x, sortY: gfx.sortCenter.z, sortZ: gfx.sortCenter.y, boundsMesh: bounds, key, refs: 0, dead: false };
      }
    }
    if (structuralMisses() === missed) this.chainByKey.set(key, out);
    return out;
  }

  // --------------------------------------------------------------------------------------------------------------- objects

  /** A Setup (0x02) or GfxObj (0x01) as its parts at the Resting placement frame; null when it has no part with geometry. */
  objectFor(objId: number, building: boolean): ObjectRec | null {
    const key = objId * 2 + (building ? 1 : 0);
    const have = this.objects.get(key);
    if (have !== undefined) return have;
    const missed = structuralMisses();
    let rec: ObjectRec | null = null;
    const hi = (objId >>> 24) & 0xff;
    const made: number[] = [];
    if (hi === PortalFileType.GraphicsObject) {
      const chain = this.chainFor(objId, building);
      if (chain >= 0) { made.push(chain); rec = { objId, parts: [{ gfxId: objId, chain, local: IDENTITY, index: 0, scale: null }], key, refs: 0 }; }
    } else if (hi === PortalFileType.Setup) {
      let setup: SetupModel | null = null;
      try { const d = readStruct(this.src.portal, objId); setup = d ? new SetupModel(new DatReader(d)) : null; } catch { setup = null; }
      if (setup) rec = this.recFromParts(objId, key, resolveSetupParts(setup), building, made);
    }
    // No record because a file is still on its way: nothing is cached (the chains built for no record are evicted as usual), so the next ask builds it.
    // (A record built across a miss is incomplete too: a part whose GfxObj was on its way is missing from it for good, so it is dropped, not kept.)
    if (structuralMisses() !== missed) { this.registerRec(key, null, made); this.objects.delete(key); return null; }
    return this.registerRec(key, rec, made);
  }

  /**
   * A server object's record (A3.2): a Setup's parts as `resolveSetupParts` resolved them for one ObjDesc (its AnimPartChanges) and one placement key, so
   * each part's GfxObj is the replacement and each `local` is the placement frame. `variantKey` names the (placement, changes) pair: the same key returns
   * the same record (shared, refcounted and evicted like every other); null = the Resting frames with no change, which IS `objectFor(objId, false)`.
   * `parts` is what `resolveSetupParts(setup, placement, { partChanges })` returned for the Setup `objId` (the caller keeps it: it also holds the parts
   * that have no geometry, which a holding location may still name). Null when no part has geometry.
   */
  objectForParts(objId: number, variantKey: string | null, parts: readonly ResolvedSetupPart[]): ObjectRec | null {
    if (variantKey === null) return this.objectFor(objId, false);
    const key = `${objId}|${variantKey}`;
    const have = this.objects.get(key);
    if (have !== undefined) return have;
    const made: number[] = [];
    const missed = structuralMisses();
    const rec = this.recFromParts(objId, key, parts, false, made);
    if (structuralMisses() !== missed) { this.registerRec(key, null, made); this.objects.delete(key); return null; } // see objectFor
    return this.registerRec(key, rec, made);
  }

  /** The parts of a resolved Setup that have geometry, as an object record (not yet registered). Chains built for a record that ends up empty are listed in `made`. */
  private recFromParts(objId: number, key: number | string, resolved: readonly ResolvedSetupPart[], building: boolean, made: number[]): ObjectRec | null {
    const parts: ObjectPart[] = [];
    for (const pl of resolved) {
      const chain = this.chainFor(pl.gfxObjId, building);
      if (chain < 0) continue;
      made.push(chain);
      parts.push({ gfxId: pl.gfxObjId, chain, local: acFrameMatrix(pl.frame.origin, pl.frame.orientation, pl.scale), index: pl.partIndex, scale: pl.scale ?? null });
    }
    return parts.length > 0 ? { objId, parts, key, refs: 0 } : null;
  }

  /** Record `rec` (or its absence) under `key`: a record starts idle (until a part is placed from it); chains built for no record are evicted. */
  private registerRec(key: number | string, rec: ObjectRec | null, made: number[]): ObjectRec | null {
    if (rec) {
      for (const p of rec.parts) this.chains[p.chain].refs++;
      this.idle.add(rec); // until a part is placed
    } else {
      for (const c of made) if (this.chains[c].refs === 0 && !this.chains[c].dead) this.evictChain(c);
    }
    this.objects.set(key, rec);
    return rec;
  }

  // ------------------------------------------------------------------------------------------------------------- lifetime

  /** A part placed from `rec` went live. */
  retainObject(rec: ObjectRec): void {
    if (rec.refs++ === 0) this.idle.delete(rec);
  }

  /** A part placed from `rec` was freed; a record with no live part becomes evictable. */
  releaseObject(rec: ObjectRec): void {
    if (rec.refs > 0 && --rec.refs === 0) this.idle.add(rec);
  }

  /**
   * Evict idle object records beyond `maxIdle` (oldest first): their chains, meshes (arena range, batch rows) and surface bindings
   * (texture layers, slots) go once nothing else refers to them.
   */
  collect(maxIdle = IDLE_OBJECT_LIMIT): void {
    while (this.idle.size > maxIdle) {
      const rec = this.idle.values().next().value as ObjectRec;
      this.idle.delete(rec);
      this.objects.delete(rec.key);
      for (const p of rec.parts) { const c = this.chains[p.chain]; if (--c.refs === 0) this.evictChain(p.chain); }
    }
    if (this.orphans.size > 0) this.sweepOrphans();
  }

  /**
   * Meshes built for a chain whose later level was still on its way (`chainFor` undid the chain) sit at no references. They stay cached for the retry, which reuses them;
   * one nobody asked for again within `MISS_GIVE_UP_MS` (the object never arrived, was given up on, or its block unloaded) is freed here, or its arena range would stay for good.
   */
  private readonly orphans = new Map<number, { key: number; at: number }>();
  private sweepOrphans(): void {
    const now = missNow();
    for (const [idx, o] of this.orphans) {
      const m = this.meshes[idx];
      if (!m || m.dead || m.key !== o.key || m.refs > 0) { this.orphans.delete(idx); continue; } // taken again (or freed another way): not an orphan
      if (now - o.at > MISS_GIVE_UP_MS) { this.freeMesh(idx); this.orphans.delete(idx); }
    }
  }

  /** Call before loading a block's objects: evicts what is idle (everything idle when a texture was refused since the last call). */
  beginLoad(): void {
    const p = this.pressure, reclaim = this.reclaim;
    this.pressure = false;
    this.reclaim = false;
    if (p || reclaim) this.flushGrace(); // the arrays refused a layer: the override layers nobody uses are the first room to give back
    this.collect(p ? 0 : IDLE_OBJECT_LIMIT);
    this.retryDegraded();
    this.retryHiWanted(false);
  }

  private evictChain(index: number): void {
    const c = this.chains[index];
    if (!c || c.dead) return;
    this.chainByKey.delete(c.key);
    for (let i = 0; i < c.levelMesh.length; i++) {
      const mi = c.levelMesh[i];
      if (mi >= 0 && --this.meshes[mi].refs === 0) this.freeMesh(mi);
    }
    c.dead = true;
    this.freeChainIdx.push(index);
  }

  /** Up to `max` bindings drawing a flat colour because their texture did not fit (a debug report; allocates): surface id, texture id and the image key it would take. */
  degradedList(max = 16): Array<{ surfaceId: number; textureId: number; clamp: boolean }> {
    const out: Array<{ surfaceId: number; textureId: number; clamp: boolean }> = [];
    for (const b of this.bindingBySlot.values()) {
      if (!b.degraded) continue;
      out.push({ surfaceId: Math.floor(b.key / 4), textureId: b.surf ? b.surf.origTextureId : 0, clamp: b.key % 4 === WRAP_CLAMP });
      if (out.length >= max) break;
    }
    return out;
  }

  get stats(): ModelLibStats {
    let meshes = 0; for (const m of this.meshes) if (!m.dead) meshes++;
    let chains = 0; for (const c of this.chains) if (!c.dead) chains++;
    let degraded = 0; for (const b of this.bindingBySlot.values()) if (b.degraded) degraded++;
    let objects = 0; for (const o of this.objects.values()) if (o) objects++;
    return { meshes, chains, objects, idleObjects: this.idle.size, bindings: this.bindingBySlot.size, degradedBindings: degraded, pressure: this.pressure };
  }

  /** The arena the library's meshes live in now (replaced by `rebuildArena`). */
  get meshArena(): MeshArena { return this.arena; }

  /** Parsed GfxObj (not cached): the punch builder reads a building part's drawing BSP once. */
  gfxObj(id: number): GfxObj | null { return this.loadGfx(id); }
  /** The CPU geometry a pick tests for mesh `mi` (A5.3, `world/Pick.ts`): built once, on the mesh's first pick. Null for a freed mesh. */
  pickGeometryOf(mi: number): PickGeometry | null {
    const m = this.meshes[mi];
    if (m === undefined || m.dead) return null;
    return m.pick ?? (m.pick = buildPickGeometry(m.geom));
  }

  setupOf(objId: number): SetupModel | null {
    try { const d = readStruct(this.src.portal, objId); return d ? new SetupModel(new DatReader(d)) : null; } catch { return null; }
  }

  private readonly scrollOfSetup = new Map<number, Float32Array | null>();

  /**
   * The texture-scroll velocities (u, v per uv unit per second, by Setup part index) the Setup's DefaultScript gives its parts (`ScriptScroll.ts`), or null for a Setup that
   * has no such script. Read once per Setup; a script or Setup still on its way (streaming) answers null and is NOT remembered, so the next placement reads it again.
   */
  uvVelocityOf(objId: number): Float32Array | null {
    if (((objId >>> 24) & 0xff) !== PortalFileType.Setup) return null;
    const have = this.scrollOfSetup.get(objId);
    if (have !== undefined) return have;
    const missed = structuralMisses();
    let v: Float32Array | null = null;
    try {
      const setup = this.setupOf(objId);
      if (setup && setup.defaultScript) {
        const d = readStruct(this.src.portal, setup.defaultScript);
        v = d ? scriptScrollVelocities(PhysicsScript.read(new DatReader(d)), setup.parts.length) : null;
      }
    } catch { v = null; }
    if (structuralMisses() === missed) this.scrollOfSetup.set(objId, v);
    return v;
  }
}

const IDENTITY = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
