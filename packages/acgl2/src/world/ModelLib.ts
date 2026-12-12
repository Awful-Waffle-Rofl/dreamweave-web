/**
 * Model library: dat GfxObj / Setup / Surface -> arena meshes, surface records and texture-array layers, ONCE, with every
 * draw-time fact kept in flat typed tables so the frame loop touches no objects it has to allocate.
 *
 *  - `meshFor(gfxId, building)` builds (and caches) one arena mesh per GfxObj: world-geom `buildGfxObjGeometry` (Y up, winding
 *    reversed, per-triangle surface / double-sided / clamp flags), triangles regrouped by (surface index, clamp) so MeshArena emits its
 *    batches in ascending surface order (retail's batch order), double-sided triangles given reversed copies, and, for a building
 *    (`buildingPass`), the untextured surfaces dropped (D3DPolyRender::DrawMesh skips them). Each batch lands in the global `batches`
 *    table tagged with its pipeline (opaque / clip / the alpha-list blend variants, from world-geom `surfaceDrawState`).
 *  - `chainFor(gfxId, building)` is retail's GfxObjDegradeInfo chain: per level the mesh to draw (-1 = INVALID, draws nothing).
 *  - `objectFor(objId)` flattens a Setup (or a bare GfxObj) into parts with their model-local f64 matrices (Resting placement frame,
 *    `acFrameMatrix`, the same frames the three.js SceneryInstancer composes).
 *  - Surfaces become rows of the surface-record texture; their images become layers of the TextureArrays (gamma-space RGBA8 from
 *    world-geom's TextureDecoder; a surface with no texture is a 1x1 layer of its solid colour, as the three.js material takes its colour).
 *
 * Everything GPU-side is rebuildable from what stays here (the geometry inputs, the surface records and the arrays' own CPU layers):
 * `rebuildArena` re-adds every mesh to a fresh MeshArena and rewrites the batch table in place.
 */
import { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import { GfxObjDegradeInfo, type GfxObjLOD } from '@ac/dat-parser/file-types/GfxObjDegradeInfo.js';
import { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import { Surface, SurfaceType } from '@ac/dat-parser/file-types/Surface.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { PortalFileType } from '@ac/dat-parser/DatFileType.js';
import type { DatFileSource } from '@ac/dat-parser/RangedDat.js';
import {
  TextureDecoder, buildGfxObjGeometry, getPartPlacements, acFrameMatrix, surfaceDrawState, surfaceDelayList, surfaceIsTextured,
  surfaceBlendsAdditive, alphaTestRef, isPalettedImage, type RgbaImage,
} from '@ac/world-geom';
import type { MeshArena, MeshGeometryInput, MeshRec, SurfaceBinding } from '../gl/MeshArena.js';
import type { TextureArrays, LayerHandle } from '../gl/TextureArrays.js';
import { SURFACE_FLAG_ADDITIVE, type SurfaceRecords, type SurfaceRecord } from '../gl/DataTextures.js';
import { PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, alphaPipelineFor } from '../draw/Pipelines.js';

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
  /** Resolves a triangle's surface key (surface index * 2 + clamp) to the binding; also used on rebuild. */
  resolve: (key: number) => SurfaceBinding;
  rec: MeshRec;
  /** [batchStart, batchEnd) rows of the BatchTable, in surface order. */
  batchStart: number;
  batchEnd: number;
  /** A SidesType 2 polygon's two copies sit in different batches: its batches must keep surface order (GfxObjGeometry.batchOrdered). */
  ordered: boolean;
  /** Local bounding sphere (AC axes swapped to Y up): AABB centre and the farthest vertex. */
  cx: number; cy: number; cz: number; radius: number;
  triangles: number;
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
}

export interface ObjectPart {
  gfxId: number;
  /** Index into ModelLib.chains. */
  chain: number;
  /** Column-major 4x4, f64: the part's frame inside the object. */
  local: Float64Array;
}

export interface ObjectRec {
  objId: number;
  parts: ObjectPart[];
}

export class ModelLib {
  readonly batches = new BatchTable();
  readonly meshes: MeshEntry[] = [];
  readonly decoder: TextureDecoder;
  private readonly meshByKey = new Map<number, number>();
  readonly chains: ChainRec[] = [];
  private readonly chainByKey = new Map<number, number>();
  private readonly objects = new Map<number, ObjectRec | null>();
  private readonly surfaceBindings = new Map<number, SurfaceBinding & { pipeline: number }>();
  private readonly images = new Map<string, LayerHandle | null>();
  private readonly slotPipeline: number[] = [];
  private nextSlot = 0;
  private lostLayer: LayerHandle | null = null;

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
      const d = this.src.portal.getFileData(id);
      return d ? Surface.read(new DatReader(d)) : null;
    } catch { return null; }
  }

  private acquire(id: string, img: RgbaImage, clamp: boolean): LayerHandle | null {
    const have = this.images.get(id);
    if (have !== undefined) return have;
    const h = this.textures.acquire(id, { width: img.width, height: img.height, wrap: clamp ? 'clamp' : 'repeat' }, img.data);
    this.images.set(id, h);
    return h;
  }

  private solidLayer(rgb: number): LayerHandle | null {
    const px = new Uint8Array([(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255, 255]);
    return this.acquire(`c:${rgb.toString(16)}`, { data: px, width: 1, height: 1 }, false);
  }

  private missingLayer(): LayerHandle | null {
    if (!this.lostLayer) {
      const px = new Uint8Array([255, 0, 255, 255]);
      this.lostLayer = this.acquire('c:missing', { data: px, width: 1, height: 1 }, false);
    }
    return this.lostLayer;
  }

  /** The surface's slot, delayed list and pipeline for one wrap mode (surface id 0 / unreadable = the magenta missing layer, opaque). */
  surfaceBinding(surfaceId: number, clamp: boolean): SurfaceBinding & { pipeline: number } {
    const key = surfaceId * 2 + (clamp ? 1 : 0);
    const have = this.surfaceBindings.get(key);
    if (have) return have;
    const s = surfaceId ? this.readSurface(surfaceId) : null;
    let layer: LayerHandle | null = null;
    let paletted = false;
    let type = s ? s.type : 0;
    if (s) {
      const isClip = (s.type & SurfaceType.Base1ClipMap) !== 0;
      const hasTexture = (s.type & SurfaceType.Base1Image) !== 0 || isClip;
      if (hasTexture && s.origTextureId) {
        let img: RgbaImage | null = null;
        try { img = this.decoder.getRGBA(s.origTextureId, s.origPaletteId || undefined, isClip); } catch { img = null; }
        if (img) {
          paletted = isPalettedImage(img);
          layer = this.acquire(`t:${s.origTextureId}:${s.origPaletteId}:${isClip ? 1 : 0}:${clamp ? 1 : 0}`, img, clamp);
        }
      }
      if (!layer) {
        const unlit = (s.type & (SurfaceType.Luminous | SurfaceType.Additive)) !== 0;
        layer = this.solidLayer(s.colorValue ? s.colorValue & 0xffffff : unlit ? 0xffffff : 0xcccccc);
      }
    } else {
      layer = this.missingLayer();
      type = 0;
    }
    if (!layer) layer = this.missingLayer() ?? { bucket: 0, layer: 0 };
    const st = surfaceDrawState(type);
    const delay = surfaceDelayList(type);
    const list = delay === 'none' ? 'opaque' : delay;
    const unlit = (type & (SurfaceType.Luminous | SurfaceType.Additive)) !== 0;
    const rec: SurfaceRecord = {
      bucket: layer.bucket, layer: layer.layer,
      alphaRef: st.alphaTest ? alphaTestRef(paletted) / 255 : 0,
      luminosity: unlit ? 1 : s && s.luminosity > 0 ? s.luminosity : 0,
      translucency: (type & SurfaceType.Translucent) !== 0 && s ? s.translucency : 0,
      uvScrollU: 0, uvScrollV: 0,
      flags: surfaceBlendsAdditive(type) ? SURFACE_FLAG_ADDITIVE : 0,
    };
    const slot = this.nextSlot++;
    this.surfaces.set(slot, rec);
    const pipeline = list === 'opaque' ? PIPE_MESH_OPAQUE : list === 'clip' ? PIPE_MESH_CLIP : st.blend ? alphaPipelineFor(st.src, st.dst) : PIPE_MESH_ALPHA;
    this.slotPipeline[slot] = pipeline;
    const b = { slot, list, pipeline } as SurfaceBinding & { pipeline: number };
    this.surfaceBindings.set(key, b);
    return b;
  }

  // ---------------------------------------------------------------------------------------------------------------- meshes

  private loadGfx(id: number): GfxObj | null {
    try {
      const d = this.src.portal.getFileData(id);
      return d ? new GfxObj(new DatReader(d)) : null;
    } catch { return null; }
  }

  /** The arena mesh index of a GfxObj (null: it has no drawable geometry). `building` drops its untextured surfaces. */
  meshFor(gfxId: number, building: boolean): number {
    const key = gfxId * 2 + (building ? 1 : 0);
    const have = this.meshByKey.get(key);
    if (have !== undefined) return have;
    let idx = -1;
    const gfx = this.loadGfx(gfxId);
    if (gfx) idx = this.addMesh(gfx, gfxId, building);
    this.meshByKey.set(key, idx);
    return idx;
  }

  private addMesh(gfx: GfxObj, gfxId: number, building: boolean): number {
    const g = buildGfxObjGeometry(gfx);
    if (g.indices.length === 0) return -1;
    const tri = g.surfaceIndices.length;
    // Triangles kept (a building drops the untextured surfaces), keyed by surface index * 2 + clamp.
    const texturedCache = new Map<number, boolean>();
    const textured = (surfIdx: number): boolean => {
      let t = texturedCache.get(surfIdx);
      if (t === undefined) { const sid = gfx.surfaces[surfIdx] ?? 0; t = surfaceIsTextured(sid ? this.readSurface(sid) : null); texturedCache.set(surfIdx, t); }
      return t;
    };
    const idx: number[] = [], skeys: number[] = [], dbl: boolean[] = [];
    for (let t = 0; t < tri; t++) {
      const si = g.surfaceIndices[t];
      if (building && !textured(si)) continue;
      idx.push(g.indices[t * 3], g.indices[t * 3 + 1], g.indices[t * 3 + 2]);
      skeys.push(si * 2 + (g.clampUV[t] ? 1 : 0));
      dbl.push(g.doubleSided[t]);
    }
    if (idx.length === 0) return -1;
    const geom: MeshGeometryInput = {
      positions: g.positions, normals: g.normals, uvs: g.uvs, indices: Uint16Array.from(idx), surfaceIndices: skeys, doubleSided: dbl,
    };
    const resolve = (key: number): SurfaceBinding => {
      const b = this.surfaceBinding(gfx.surfaces[key >> 1] ?? 0, (key & 1) === 1);
      return { slot: b.slot, list: b.list };
    };
    // Local bounding sphere.
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const p = g.positions;
    for (let i = 0; i < p.length; i += 3) {
      if (p[i] < minX) minX = p[i]; if (p[i] > maxX) maxX = p[i];
      if (p[i + 1] < minY) minY = p[i + 1]; if (p[i + 1] > maxY) maxY = p[i + 1];
      if (p[i + 2] < minZ) minZ = p[i + 2]; if (p[i + 2] > maxZ) maxZ = p[i + 2];
    }
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
    let r2 = 0;
    for (let i = 0; i < p.length; i += 3) r2 = Math.max(r2, (p[i] - cx) ** 2 + (p[i + 1] - cy) ** 2 + (p[i + 2] - cz) ** 2);
    const entry: MeshEntry = {
      index: this.meshes.length, gfxId, building, geom, resolve, rec: null as unknown as MeshRec, batchStart: 0, batchEnd: 0,
      ordered: g.batchOrdered, cx, cy, cz, radius: Math.sqrt(r2), triangles: idx.length / 3,
    };
    this.placeInArena(entry, true);
    this.meshes.push(entry);
    return entry.index;
  }

  private placeInArena(e: MeshEntry, fresh: boolean): void {
    e.rec = this.arena.add(e.geom, e.resolve);
    let row = fresh ? -1 : e.batchStart;
    if (fresh) e.batchStart = this.batches.n;
    for (const b of e.rec.batches) {
      const pipeline = this.slotPipeline[b.surfaceSlot];
      const bucket = this.bucketOfSlot(b.surfaceSlot);
      if (fresh) this.batches.push(pipeline, bucket, b.surfaceSlot, b.firstIndex, b.count);
      else { this.batches.first[row] = b.firstIndex; this.batches.count[row] = b.count; row++; }
    }
    if (fresh) e.batchEnd = this.batches.n;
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
    for (const e of this.meshes) this.placeInArena(e, false);
  }

  // ---------------------------------------------------------------------------------------------------------------- chains

  /** The degrade chain of a part GfxObj as an index into `chains` (-1: unreadable or nothing to draw). A chain with no DIDDegrade is one level. */
  chainFor(gfxId: number, building: boolean): number {
    const key = gfxId * 2 + (building ? 1 : 0);
    const have = this.chainByKey.get(key);
    if (have !== undefined) return have;
    let out = -1;
    const gfx = this.loadGfx(gfxId);
    if (gfx) {
      let degrades: GfxObjLOD[] | null = null;
      if (gfx.didDegrade) {
        try {
          const d = this.src.portal.getFileData(gfx.didDegrade);
          const parsed = d ? GfxObjDegradeInfo.read(new DatReader(d)) : null;
          if (parsed && parsed.degrades.length > 0) degrades = parsed.degrades;
        } catch { degrades = null; }
      }
      const ids = degrades ? degrades.map((l) => (l.gfxObjId === 0xffffffff || l.gfxObjId === 0 ? -1 : l.gfxObjId)) : [gfxId];
      const levelMesh = new Int32Array(ids.length);
      let bounds = -1;
      for (let i = 0; i < ids.length; i++) {
        levelMesh[i] = ids[i] < 0 ? -1 : this.meshFor(ids[i], building);
        if (bounds < 0 && levelMesh[i] >= 0) bounds = levelMesh[i];
      }
      if (bounds >= 0) {
        out = this.chains.length;
        this.chains.push({ gfxId, degrades, levelMesh, sortX: gfx.sortCenter.x, sortY: gfx.sortCenter.z, sortZ: gfx.sortCenter.y, boundsMesh: bounds });
      }
    }
    this.chainByKey.set(key, out);
    return out;
  }

  // --------------------------------------------------------------------------------------------------------------- objects

  /** A Setup (0x02) or GfxObj (0x01) as its parts at the Resting placement frame; null when it has no part with geometry. */
  objectFor(objId: number, building: boolean): ObjectRec | null {
    const key = objId * 2 + (building ? 1 : 0);
    const have = this.objects.get(key);
    if (have !== undefined) return have;
    let rec: ObjectRec | null = null;
    const hi = (objId >>> 24) & 0xff;
    if (hi === PortalFileType.GraphicsObject) {
      const chain = this.chainFor(objId, building);
      if (chain >= 0) rec = { objId, parts: [{ gfxId: objId, chain, local: IDENTITY }] };
    } else if (hi === PortalFileType.Setup) {
      let setup: SetupModel | null = null;
      try { const d = this.src.portal.getFileData(objId); setup = d ? new SetupModel(new DatReader(d)) : null; } catch { setup = null; }
      if (setup) {
        const parts: ObjectPart[] = [];
        for (const pl of getPartPlacements(setup)) {
          const chain = this.chainFor(pl.gfxObjId, building);
          if (chain < 0) continue;
          parts.push({ gfxId: pl.gfxObjId, chain, local: acFrameMatrix(pl.frame.origin, pl.frame.orientation, pl.scale) });
        }
        if (parts.length > 0) rec = { objId, parts };
      }
    }
    this.objects.set(key, rec);
    return rec;
  }

  /** Parsed GfxObj (not cached): the punch builder reads a building part's drawing BSP once. */
  gfxObj(id: number): GfxObj | null { return this.loadGfx(id); }
  setupOf(objId: number): SetupModel | null {
    try { const d = this.src.portal.getFileData(objId); return d ? new SetupModel(new DatReader(d)) : null; } catch { return null; }
  }
}

const IDENTITY = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
