import * as THREE from 'three';
import { applyPortalPunchMask } from '../world/PortalPunch.js';
import { freezeStaticTransform } from '../utils/freezeStatic.js';
import type { OverlayQuadBucket } from './TerrainRenderer.js';
import { refreshPoolBounds } from './poolBounds.js';
import { textureSamplerPrefs } from '../models/TextureSamplerPrefs.js';
import {
  OV_LAYER_ATTRIBUTE, OverlayArrayStore, createOverlayArrayMaterial, overlayMaterialParams, textureClassSignature,
  type OverlayArraySource,
} from './OverlayArrayMerge.js';

/** Rot0 corner UVs in overlay-quad vertex order SW, SE, NW, NE. */
/** SW, SE, NW, NE at ROT_0 = CLandBlockStruct::land_uvs (row 0 = north), i.e. cellAlphaUVs(0). */
const UNROTATED_QUAD_UVS = [0, 1, 1, 1, 0, 0, 1, 0];

/**
 * PERF.1 — cross-landblock terrain overlay pool.
 *
 * CORE.14.c merged road/blend overlay quads per landblock (one Mesh per
 * (layer, base texture, alpha map) bucket), but with ~49 loaded landblocks
 * that still cost ~533 blendmerge + roadmerge draw calls at town-facing
 * headings. Region-wide the DISTINCT bucket keys number only a few dozen, so
 * this pool concatenates every landblock's quads for a key into ONE Mesh.
 *
 * Correctness invariants (why draw order still works):
 * - Overlay quads from different landblocks never overlap in 3D — each lies
 *   flat on its own terrain cells — so inter-block draw order is irrelevant;
 *   only intra-cell stacking matters (blend layer 0 under layer 1 under
 *   roads), exactly as in the per-landblock scheme.
 * - That stacking is pinned by renderOrder = overlayRenderOrder(rank).
 *   BUG.road-flicker-running: three.js (WebGLRenderer.projectObject, r160 through r186)
 *   sorts transparent meshes by the projected GEOMETRY bounding-sphere
 *   centre, not the object position — every merged bucket has its own centre,
 *   so the old "identical depth → id (creation) order" tie-break never held:
 *   blend layers re-sorted over the roads as the camera moved and the roads
 *   flickered in and out. renderOrder is compared before depth, so rank now
 *   decides regardless of camera position.
 * - Full-road cells use the opaque road material: depth-tested with polygon
 *   offset, pass-order independent.
 */

/** Pool meshes draw in the transparent pass after the before-sky objects
 *  (renderOrder -100 / -50+i, SkyboxRenderer) and before every other
 *  transparent object (0): ground overlays are the farthest transparent
 *  layer, and rank / 1000 keeps all ranks (< 200) inside (-1, -0.8). */
export function overlayRenderOrder(rank: number): number {
  return -1 + rank / 1000;
}

/** A landblock's contribution to one pool bucket: world-space quad geometry
 *  (same layout appendOverlayQuad produces, verts already translated by the
 *  landblock origin) plus the global draw rank + census name for the key. */
export interface PooledOverlayBucket extends OverlayQuadBucket {
  /** Global draw rank: blend layers 0..N, then road buckets (see
   *  TerrainRenderer.ROAD_RANK_*). Meshes are created in ascending rank. */
  rank: number;
  /** Census/mesh name — 'blendmerge' or 'roadmerge' (attribution tooling). */
  name: string;
  /**
   * The textures the bucket's material samples, when the bucket may fold into a texture-array group (OverlayArrayMerge.ts).
   * Absent: the bucket always draws as its own mesh (water-type overlays, the opaque full road).
   */
  array?: OverlayArraySource;
}

/** What the pool tells its owner about a group material it made (the terrain material hook, wired by TerrainRenderer). */
export type GroupMaterialCreated = (material: THREE.Material, info: NonNullable<OverlayArraySource['hook']> | null) => void;

/** One texture-array group: every array-eligible entry of one rank, texture class and material parameter set, drawn as one mesh. */
interface Group {
  key: string;
  rank: number;
  name: string;
  /** Entry keys, in the pool's insertion order. */
  entries: string[];
  material: THREE.Material;
  mesh: THREE.Mesh | null;
  dirty: boolean;
}

interface PoolEntry {
  rank: number;
  name: string;
  material: THREE.Material;
  /** The bucket's texture-array source (OverlayArrayMerge.ts), when it may draw in a group. */
  array?: OverlayArraySource;
  /** Per-landblock quad data, keyed by landblock file ID. */
  blocks: Map<number, PooledOverlayBucket>;
  mesh: THREE.Mesh | null;
  dirty: boolean;
}

export class OverlayMergePool {
  private scene: THREE.Scene;
  private entries = new Map<string, PoolEntry>();
  private visible = true;
  /** Frustum culling for the pool meshes (dreamweave/perf/terrainCull.ts). Off: three never tests them (the old behaviour). */
  private frustumCull = false;
  /** Called with each mesh whose geometry was just built or swapped, while culling is on (the renderer warm-up uploads it before the camera turns to it). Kept across flag changes. */
  private onRebuilt: ((mesh: THREE.Mesh) => void) | null = null;

  /** Texture-array merge of eligible buckets (OverlayArrayMerge.ts). Off: every bucket is its own mesh, as before. */
  private arrayMerge = false;
  private onGroupMaterial: GroupMaterialCreated | null = null;
  private readonly store = new OverlayArrayStore();
  private groups = new Map<string, Group>();
  /** Group materials by group key: kept across rebuilds so a program stays compiled, dropped by clear(). */
  private groupMaterials = new Map<string, THREE.Material>();
  /** The arrays or class signatures may have changed (a texture preference moved): regroup everything on the next flush. */
  private regroupAll = false;
  private unsubscribePrefs: (() => void) | null = null;
  /** Each array-eligible entry's current group key, by entry key (a signature is read from live textures, so it is recomputed on regroup). */
  private entryGroup = new Map<string, string>();

  constructor(scene: THREE.Scene) {
    this.scene = scene;
  }

  /**
   * Fold array-eligible buckets (those carrying `array`) into one mesh per (rank, texture class, material parameters) instead of one
   * mesh per bucket. Takes effect at the next flush(); turning it off puts every bucket back to its own mesh. `onGroupMaterial` is told
   * about each group material made (the Enhanced water registry); omitted keeps the current one.
   */
  setArrayMerge(on: boolean, onGroupMaterial?: GroupMaterialCreated | null): void {
    if (onGroupMaterial !== undefined) this.onGroupMaterial = onGroupMaterial;
    if (on === this.arrayMerge) return;
    this.arrayMerge = on;
    for (const entry of this.entries.values()) entry.dirty = true;
    this.regroupAll = true;
    this.unsubscribePrefs?.();
    this.unsubscribePrefs = on ? textureSamplerPrefs.onChanged(() => { this.regroupAll = true; this.flush(); }) : null;
  }

  get arrayMergeOn(): boolean { return this.arrayMerge; }

  /** Group meshes currently in the scene, with their entry keys (tests / verification). */
  groupMembership(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const g of this.groups.values()) if (g.mesh) out[g.key] = [...g.entries];
    return out;
  }

  /** Arrays and layers built so far (tests / diagnostics). */
  arrayStats(): { arrays: number; layers: number } { return { arrays: this.store.arrayCount, layers: this.store.layerCount }; }

  /** Contribute one landblock's overlay buckets. Call flush() afterwards. */
  addBlock(fileId: number, buckets: Map<string, PooledOverlayBucket>): void {
    for (const [key, bucket] of buckets) {
      if (bucket.quadCount === 0) continue;
      let entry = this.entries.get(key);
      if (!entry) {
        entry = {
          rank: bucket.rank,
          name: bucket.name,
          material: bucket.material,
          array: bucket.array,
          blocks: new Map(),
          mesh: null,
          dirty: true,
        };
        this.entries.set(key, entry);
      }
      entry.blocks.set(fileId, bucket);
      entry.dirty = true;
    }
  }

  /** Retire one landblock's contributions. Call flush() afterwards. */
  removeBlock(fileId: number): void {
    for (const entry of this.entries.values()) {
      if (entry.blocks.delete(fileId)) entry.dirty = true;
    }
  }

  /**
   * Apply pending changes: drop empty keys and rebuild dirty geometries.
   * (Stacking order lives in each mesh's renderOrder, not creation order.)
   */
  flush(): void {
    // Drop keys with no remaining blocks.
    for (const [key, entry] of this.entries) {
      if (entry.blocks.size > 0) continue;
      if (entry.mesh) {
        this.scene.remove(entry.mesh);
        entry.mesh.geometry.dispose();
      }
      this.entries.delete(key);
      this.entryGroup.delete(key);
    }

    // Rebuild dirty geometries of the entries that draw as their own mesh.
    for (const entry of this.entries.values()) {
      if (this.arrayMerge && entry.array) {
        // A group draws this entry: it never has a mesh of its own (one left from before the switch is retired).
        if (entry.mesh) { this.scene.remove(entry.mesh); entry.mesh.geometry.dispose(); entry.mesh = null; }
        continue;
      }
      if (!entry.dirty) continue;
      const geom = OverlayMergePool.buildMergedGeometry(entry.blocks.values());
      // The one place a pool mesh's geometry changes. Bounds are set here for a culling-on mesh (poolBounds.ts; three would compute the sphere lazily anyway).
      refreshPoolBounds(geom, this.frustumCull);
      if (entry.mesh) {
        entry.mesh.geometry.dispose();
        entry.mesh.geometry = geom;
      } else {
        entry.mesh = this.makeMesh(entry, geom);
      }
      entry.dirty = false;
      if (this.frustumCull) this.onRebuilt?.(entry.mesh);
    }

    this.flushGroups();
  }

  /** The array-merge pass of flush(): regroup the eligible entries and rebuild the groups whose membership or data changed. */
  private flushGroups(): void {
    if (!this.arrayMerge) {
      // Switched off: the groups go, and every entry the first loop skipped while it was on was marked dirty by setArrayMerge, so it has its own mesh again.
      if (this.groups.size > 0) this.retireGroups(null);
      return;
    }
    if (this.regroupAll) {
      // A texture preference changed what the member textures hold: the arrays are copies, so every one is rebuilt from the current state.
      // Group materials hold the old arrays' uniform holders, so they go with them (the next flush makes new ones).
      this.retireGroups(null);
      for (const m of this.groupMaterials.values()) m.dispose();
      this.groupMaterials.clear();
      this.store.clear();
      this.regroupAll = false;
      this.entryGroup.clear();
    }
    // Which group each eligible entry belongs to (a key read from the live textures; cached until an entry is new or a regroup).
    const members = new Map<string, string[]>();
    const dirtyGroups = new Set<string>();
    for (const [key, entry] of this.entries) {
      const src = entry.array;
      if (!src) continue;
      let gk = this.entryGroup.get(key);
      if (gk === undefined) {
        gk = this.groupKeyOf(entry, src);
        this.entryGroup.set(key, gk);
        dirtyGroups.add(gk);
      }
      if (entry.dirty) { dirtyGroups.add(gk); entry.dirty = false; }
      let list = members.get(gk);
      if (!list) { list = []; members.set(gk, list); }
      list.push(key);
    }
    this.retireGroups(members);
    for (const [gk, keys] of members) {
      let g = this.groups.get(gk);
      if (!g) {
        const first = this.entries.get(keys[0])!;
        g = { key: gk, rank: first.rank, name: first.name, entries: keys, material: this.materialFor(gk, first), mesh: null, dirty: true };
        this.groups.set(gk, g);
      } else if (g.entries.length !== keys.length || g.entries.some((k, i) => k !== keys[i])) {
        g.entries = keys;
        g.dirty = true;
      }
      if (dirtyGroups.has(gk)) g.dirty = true;
      if (!g.dirty) continue;
      const geom = this.buildGroupGeometry(keys);
      refreshPoolBounds(geom, this.frustumCull);
      if (g.mesh) {
        g.mesh.geometry.dispose();
        g.mesh.geometry = geom;
      } else {
        g.mesh = this.makeGroupMesh(g, geom);
      }
      g.dirty = false;
      if (this.frustumCull) this.onRebuilt?.(g.mesh);
    }
  }

  /** Remove the groups no entry maps to any more (`members` null: all of them). */
  private retireGroups(members: Map<string, string[]> | null): void {
    for (const [gk, g] of this.groups) {
      if (members?.has(gk)) continue;
      if (g.mesh) { this.scene.remove(g.mesh); g.mesh.geometry.dispose(); }
      this.groups.delete(gk);
    }
  }

  /**
   * The group an eligible entry draws in: its rank and mesh name (stacking and attribution), the texture class of its map and of its
   * alpha map (what one array may hold), the material parameters of its template, and what the registry was told about it.
   */
  private groupKeyOf(entry: PoolEntry, src: OverlayArraySource): string {
    const h = src.hook;
    return [
      entry.name, entry.rank, textureClassSignature(src.map), textureClassSignature(src.alpha),
      JSON.stringify(overlayMaterialParams(entry.material)), h ? `${h.role}|${h.coarse ? 'c' : 'f'}` : 'road',
    ].join('#');
  }

  /** The group's material (made once per key): the template's parameters over the class's arrays. */
  private materialFor(gk: string, first: PoolEntry): THREE.Material {
    let mat = this.groupMaterials.get(gk);
    if (mat) return mat;
    const src = first.array!;
    const map = this.store.place(src.map);
    const alpha = this.store.place(src.alpha);
    mat = createOverlayArrayMaterial(first.material, src.map, map.holder, alpha.holder);
    applyPortalPunchMask(mat);
    this.groupMaterials.set(gk, mat);
    // The registry sees the merged material as the overlays it stands for (land overlays; water overlays never merge).
    this.onGroupMaterial?.(mat, src.hook);
    return mat;
  }

  /** The concatenated geometry of a group's entries, with each vertex's (map layer, alpha layer) pair. */
  private buildGroupGeometry(keys: string[]): THREE.BufferGeometry {
    const entries = keys.map((k) => this.entries.get(k)!);
    const blocks: PooledOverlayBucket[] = [];
    const layerOfBlock: Array<[number, number]> = [];
    for (const e of entries) {
      const src = e.array!;
      const m = this.store.place(src.map).layer;
      const a = this.store.place(src.alpha).layer;
      for (const b of e.blocks.values()) { blocks.push(b); layerOfBlock.push([m, a]); }
    }
    const geom = OverlayMergePool.buildMergedGeometry(blocks);
    const verts = geom.getAttribute('position').count;
    const layers = new Float32Array(verts * 2);
    let v = 0;
    blocks.forEach((b, i) => {
      const n = b.verts.length / 3;
      const [m, a] = layerOfBlock[i];
      for (let k = 0; k < n; k++) { layers[(v + k) * 2] = m; layers[(v + k) * 2 + 1] = a; }
      v += n;
    });
    geom.setAttribute(OV_LAYER_ATTRIBUTE, new THREE.BufferAttribute(layers, 2));
    return geom;
  }

  private makeGroupMesh(g: Group, geom: THREE.BufferGeometry): THREE.Mesh {
    const mesh = new THREE.Mesh(geom, g.material);
    mesh.name = g.name;
    mesh.renderOrder = overlayRenderOrder(g.rank);
    mesh.frustumCulled = this.frustumCull;
    mesh.visible = this.visible;
    this.scene.add(mesh);
    freezeStaticTransform(mesh);
    return mesh;
  }

  /**
   * Turn three's frustum test on or off for every pool mesh, now and for meshes made later. Three computes a geometry's sphere
   * lazily, so switching it on never exposes a stale one. `onRebuilt` is called with each mesh whose geometry is built or swapped
   * while culling is on: a culled mesh is not drawn, so three would not upload its new geometry until the camera turned to it
   * (RendererWarmup.noteAdded uploads it at arrival instead). `undefined` keeps the current hook, so a caller that only toggles the
   * flag (the perf-ablate row, the pixel probe) leaves the product's hook in place; `null` removes it.
   */
  setFrustumCull(on: boolean, onRebuilt?: ((mesh: THREE.Mesh) => void) | null): void {
    this.frustumCull = on;
    if (onRebuilt !== undefined) this.onRebuilt = onRebuilt;
    for (const entry of this.entries.values()) {
      if (entry.mesh) entry.mesh.frustumCulled = on;
    }
    for (const g of this.groups.values()) if (g.mesh) g.mesh.frustumCulled = on;
  }

  private makeMesh(entry: PoolEntry, geom: THREE.BufferGeometry): THREE.Mesh {
    const mesh = new THREE.Mesh(geom, entry.material);
    // Building portal punches keep blend / road overlays off doorways too.
    applyPortalPunchMask(entry.material);
    mesh.name = entry.name;
    mesh.renderOrder = overlayRenderOrder(entry.rank);
    // World-space vertices, so the geometry's own bounds are the world bounds (the mesh sits at the origin, frozen below).
    // The pool's own default is off; main.ts turns it on through dreamweave/perf/terrainCull.ts (on by default in DreamWeave).
    mesh.frustumCulled = this.frustumCull;
    mesh.visible = this.visible;
    this.scene.add(mesh);
    freezeStaticTransform(mesh);
    return mesh;
  }

  /**
   * Concatenate per-landblock quad arrays into one geometry. Quads never
   * share vertices, so computeVertexNormals reproduces the per-quad normals
   * bit-for-bit — the merged output equals the per-landblock meshes exactly.
   */
  static buildMergedGeometry(blocks: Iterable<PooledOverlayBucket>): THREE.BufferGeometry {
    let vertCount = 0;
    let indexCount = 0;
    const list = [...blocks];
    for (const b of list) {
      vertCount += b.verts.length / 3;
      indexCount += b.indices.length;
    }
    const positions = new Float32Array(vertCount * 3);
    const uvs = new Float32Array(vertCount * 2);
    const indices = vertCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);
    let vBase = 0;
    let vWrite = 0;
    let uvWrite = 0;
    let iWrite = 0;
    for (const b of list) {
      positions.set(b.verts, vWrite);
      uvs.set(b.uvs, uvWrite);
      for (let i = 0; i < b.indices.length; i++) indices[iWrite++] = b.indices[i] + vBase;
      vWrite += b.verts.length;
      uvWrite += b.uvs.length;
      vBase += b.verts.length / 3;
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    // CORE.17.h.g.c.a — the unrotated per-cell UVs (SW, SE, NW, NE = Rot0)
    // the overlay terrain/road texture samples (texture.channel = 1):
    // ImgTex::MergeTexture @ 0053e870 rotates only the alpha map.
    const uv1 = new Float32Array(vertCount * 2);
    for (let v = 0; v < vertCount; v += 4) uv1.set(UNROTATED_QUAD_UVS, v * 2);
    geom.setAttribute('uv1', new THREE.BufferAttribute(uv1, 2));
    geom.setIndex(new THREE.BufferAttribute(indices, 1));
    geom.computeVertexNormals();
    return geom;
  }

  /** BUG.sealed-interior-renders-outdoor-terrain — hide/show all pool meshes. */
  setVisible(visible: boolean): void {
    this.visible = visible;
    for (const entry of this.entries.values()) {
      if (entry.mesh) entry.mesh.visible = visible;
    }
    for (const g of this.groups.values()) if (g.mesh) g.mesh.visible = visible;
  }

  /** Per bucket key, the sorted ids of the blocks it holds (tests/verification). */
  membership(): Record<string, number[]> {
    const out: Record<string, number[]> = {};
    for (const [k, e] of this.entries) out[k] = [...e.blocks.keys()].sort((a, b) => a - b);
    return out;
  }

  /** Pool meshes currently in the scene (tests/verification). */
  get meshes(): THREE.Mesh[] {
    const out: THREE.Mesh[] = [];
    for (const entry of this.entries.values()) {
      if (entry.mesh) out.push(entry.mesh);
    }
    for (const g of this.groups.values()) if (g.mesh) out.push(g.mesh);
    return out;
  }

  /** Remove every mesh + dispose pool-owned geometry. Materials are the
   *  TerrainRenderer's shared merged-overlay materials — left alive here. */
  clear(): void {
    for (const entry of this.entries.values()) {
      if (entry.mesh) {
        this.scene.remove(entry.mesh);
        entry.mesh.geometry.dispose();
      }
    }
    this.entries.clear();
    this.retireGroups(null);
    this.entryGroup.clear();
    for (const m of this.groupMaterials.values()) m.dispose();
    this.groupMaterials.clear();
    this.store.clear();
    this.regroupAll = false;
  }
}
