/**
 * Object batch (spike, `?objbatch=1`): server-object parts drawn by one BatchedMesh per class, the parts themselves kept as
 * logical proxies.
 *
 * The server object's mesh tree is NOT changed: animation (applyPartTransforms), degrade-level holders, the doorway cull,
 * picking and the matrix walk all still act on the part Meshes. What changes is who draws an eligible part. Once per frame,
 * after the doorway cull and before the world draw (SceneManager.render's pre-draw hook), `beginFrame` walks every server
 * object's tree carrying the ancestor-chain visibility, and for each part Mesh that is visible this frame:
 *   - classifies it (eligibility.ts) when it is new or when its material, geometry, texture, render order, clip state or
 *     hooks changed since the last look;
 *   - an eligible part joins its class: it gets a BatchedMesh instance (geometry deduplicated by content), a layer of the
 *     class's texture array, and moves to the proxy layer so the world camera no longer draws it (proxyLayer.ts);
 *   - an ineligible part (or one that became ineligible: a material copy for a fade, a hit flash, a script, a texture scroll;
 *     the object entering a clipped cell; a cell lighting swap) goes back to the world layer and draws itself, at once: the
 *     reclassification runs before the same frame's draw.
 * Instance visibility follows the ancestor chain (`visible` all the way up, after the doorway cull). The instance MATRIX is
 * written later, from the BatchedMesh's own onBeforeRender, so it is this frame's `matrixWorld` (three updates the scene's
 * matrices inside render(), after the pre-draw hook) and never last frame's. Frustum culling is the BatchedMesh's own per-instance
 * sphere test; the batch itself is never frustum culled (three would cache a stale bounding sphere).
 *
 * Material-keyed classes (the cut-out batch, perf/cutoutBatch.ts, `?cutoutbatch=`; only when the registry is given `materialBatch`): a
 * retail clip-list part, or an opaque map-less part, joins a class keyed by its SHARED material itself and is drawn through a clone of
 * that material holding the same `map` (eligibility.ts materialClassVerdict, batchShader.ts createMaterialBatchMaterial). Clip classes
 * draw at CLIP_BATCH_RENDER_ORDER, the head of the clip band, unsorted: exact only while every clip-band draw is order-independent
 * (alpha-to-coverage with ONE / ZERO, cutoutBatchExact). Each frame they are suspended (parts back on the world layer, batches hidden,
 * registrations kept) when that does not hold, or when an order-dependent clip-band draw would share the frame with them: a server-object
 * part the walk meets (a faded copy, a Translucent clip-map surface), or one outside the server objects (clipOrderGuard.ts).
 *
 * Off (`?objbatch=0`, or the upstream edition) nothing here is constructed, nothing sits on the proxy layer, and the draw is exactly today's.
 * With the viewer in a building cell that sees outside (scene/IndoorView.ts draws the scene several times with top-level
 * children toggled between passes) the registry is inactive: every part draws itself.
 */
import * as THREE from 'three';
import { objectClipCellOf } from '../../world/furnitureClip.js';
import { isOffscreenSuppressed } from '../offscreenObjects.js';
import {
  clipBandOrderFreeSlot, geometryVerdict, materialClassVerdict, materialVerdict, meshReason, textureVerdict, type IneligibleReason,
  type MaterialClassKind, type MeshContext,
} from './eligibility.js';
import { createBatchMaterial, createMaterialBatchMaterial } from './batchShader.js';
import { CLIP_LIST_KEY } from '../../../models/RetailLighting.js';
import { CLIP_LIST_RENDER_ORDER, syncSurfaceAlphaRef } from '../../../models/MaterialFactory.js';
import { cutoutBatchStats } from '../cutoutBatch.js';
import { OBJECT_BATCH_PROXY_LAYER, PROXY_ONLY_MASK, acquireProxyLayer, releaseProxyLayer } from './proxyLayer.js';
import { MAX_REGISTRY_ARRAY_BYTES, TextureArrayGroup, startBytesFor, type LayerRecord } from './textureArrayGroup.js';
import type { ClipMemberSource, ForeignDiagnostics } from './clipOrderGuard.js';

/** A frame count: an entry not met for this many frames is released (its object is gone, or hidden for good). */
export const RELEASE_AFTER_UNSEEN_FRAMES = 120;
/** A class (and, after it, its texture array) with no part for this many frames is disposed: a sampler change moves parts to a new class. */
export const EMPTY_CLASS_FRAMES = 60;
const START_INSTANCES = 128;
const START_VERTICES = 16384;
const START_INDICES = 49152;
const LAYER_TEX_WIDTH = 256;
/**
 * A clip class's BatchedMesh order: the head of the clip band (CLIP_LIST_RENDER_ORDER), after the terrain overlays (-1 .. -0.8,
 * OverlayMergePool overlayRenderOrder) and the before-world sky (-1, -100, -50 + i), before every clip part drawing itself.
 */
export const CLIP_BATCH_RENDER_ORDER = CLIP_LIST_RENDER_ORDER - 1e-5;

/**
 * Where a CHARACTER's order-dependent clip-band part (a Translucent clip-map surface, a faded copy) draws while the clip batch is drawing:
 * after the whole clip band (the plain clip parts at CLIP_LIST_RENDER_ORDER, a batch-ordered GfxObj's sub-meshes at up to a few 1e-2
 * above it) and before the order-0 transparent draws, the order it keeps in the band's sort otherwise. A free slot: nothing else draws
 * between -0.5 and 0 (terrain overlays are below -0.8, the sky below that, overlays and labels from 10 up).
 */
export const CLIP_AFTER_BATCH_RENDER_ORDER = CLIP_LIST_RENDER_ORDER + 0.25;

/**
 * Object3D.clone copies renderOrder, so a copy of a live character (the paperdoll, the examine figure) made while a part sits at
 * CLIP_AFTER_BATCH_RENDER_ORDER would keep that order for life, outside any registry that could restore it. Puts every such part of the
 * copy back on CLIP_LIST_RENDER_ORDER, the order a character part has when the batch is not drawing (the only other order the registry
 * ever gives one, and the one it registers it at).
 */
export function restoreClonedCharacterOrder(root: THREE.Object3D): void {
  root.traverse((o) => { if (o.renderOrder === CLIP_AFTER_BATCH_RENDER_ORDER) o.renderOrder = CLIP_LIST_RENDER_ORDER; });
}

/** `root.clone(true)` of a live character with every part on its normal order (see restoreClonedCharacterOrder): the paperdoll's copy. */
export function cloneLiveCharacter<T extends THREE.Object3D>(root: T): T {
  const copy = root.clone(true);
  restoreClonedCharacterOrder(copy);
  return copy;
}

/** The material-keyed classes' switches (perf/cutoutBatch.ts installs them). Absent: no material-keyed class is ever made. */
export interface MaterialBatchGate {
  /** The cut-out batch switch (page switch / live override). False: no clip or plain class admits a part, and all are suspended. */
  switchOn: () => boolean;
  /**
   * Clip draws are order-independent this frame (alpha-to-coverage with ONE / ZERO into a multisampled canvas). Plain classes follow it
   * too, so the Classic tier (no alpha-to-coverage) keeps today's draw path for every part.
   */
  clipExact: () => boolean;
  /**
   * An order-dependent clip-band draw outside the server objects would be in this frame's draw and could share a pixel with one of the
   * clip batch's shown members, given as `members` (clipOrderGuard.ts; a gate that ignores the argument conflicts frame-wide).
   */
  foreignClipConflict?: (members: ClipMemberSource, exclude: (mesh: THREE.Mesh) => boolean) => boolean;
  /** What the guard measured last frame (the debug report and the live diagnosis of a suspended clip batch). */
  foreignDiagnostics?: () => ForeignDiagnostics;
  /** How many meshes that guard tracks (the debug report). */
  foreignTracked?: () => number;
}

/**
 * Frames the first inexact-draw latch holds the clip classes off before they try again. Each further latch while the gate stays open
 * doubles it (up to CLIP_LATCH_FRAMES * 2^CLIP_LATCH_MAX_DOUBLINGS, about two minutes at 60 fps), so a persistent cause lets out one
 * inexact frame per back-off period, not one per CLIP_LATCH_FRAMES. The gate closing resets the back-off.
 */
export const CLIP_LATCH_FRAMES = 120;
export const CLIP_LATCH_MAX_DOUBLINGS = 6;
/** How long the `n`th latch (1-based) since the gate last closed holds the clip classes off. */
export function clipLatchFrames(n: number): number { return CLIP_LATCH_FRAMES * 2 ** Math.min(Math.max(n - 1, 0), CLIP_LATCH_MAX_DOUBLINGS); }

type ClassKind = 'array' | MaterialClassKind;
export interface BatchRoot {
  mesh: THREE.Object3D | null;
}

/**
 * What is a CHARACTER for the clip band (see CLIP_AFTER_BATCH_RENDER_ORDER). The rule, exactly: a mesh in the clip band at CLIP_LIST_RENDER_ORDER
 * whose material is order-dependent (clipBandOrderFree false) and that is drawn under (a) a server-object root `isCharacterRoot` accepts
 * (a remote player: ObjectDescriptionFlag.Player), or (b) one of `localRoots` (our own model, which is not a server object). Held / worn
 * items parented under such a root count; an NPC or monster does not.
 */
export interface CharacterRule {
  isCharacterRoot?: (root: BatchRoot) => boolean;
  localRoots?: () => Iterable<THREE.Object3D>;
}

export interface ObjectBatchOptions {
  /** Where the BatchedMeshes are added (the world scene). */
  scene: THREE.Object3D;
  /** The server objects, read once per frame. */
  roots: () => Iterable<BatchRoot>;
  /** False turns the whole batch off for the frame (every part draws itself). */
  isActive: () => boolean;
  /** Called once with each new BatchedMesh (already in the scene): compile its program ahead of its first draw. */
  prewarm?: (batch: THREE.Object3D) => void;
  /** The material-keyed classes (the cut-out batch). Absent: none. */
  materialBatch?: MaterialBatchGate;
  /** Which roots are characters: their order-dependent clip-band parts draw after the clip batch instead of suspending it. */
  characters?: CharacterRule;
  /**
   * `?acgl2detach=1` (dreamweave/acgl2): roots another renderer draws this frame (acgl2 drew them last frame). The walk leaves them out (their instances are hidden, their
   * parts stay registered), and `revealSkipped` puts back the ones that renderer then did not draw. Absent: every root is walked.
   */
  skipRoot?: (root: THREE.Object3D) => boolean;
  /** Asked once per walk, before any `skipRoot` call: false leaves `skipRoot` unasked (nothing is skipped this frame). It carries the answer's per-frame part so `skipRoot` is only per-root. Absent: always open. */
  skipOpen?: () => boolean;
  /**
   * `?acgl2batchempty` (dreamweave/acgl2; default ON, `=0` turns it off): true hides a class's BatchedMesh while none of its instances is shown. A BatchedMesh that shows nothing still goes through three's
   * draw path (program, material and uniform setup) and draws zero triangles; once `skipRoot` leaves every root of a class out, that is one empty draw per class per frame.
   * Pixel-neutral by construction (a draw of no instance writes no pixel). Asked once per frame (end of the walk) and once per reveal. Absent: a class with parts stays visible.
   */
  hideEmpty?: () => boolean;
}

export interface ObjectBatchStats {
  frame: number;
  active: boolean;
  classes: number;
  /** Parts a batch draws this frame (registered, visible). */
  batchedVisible: number;
  /** Parts registered in a batch (visible or not). */
  batched: number;
  /** Parts examined and refused, by reason. */
  refused: Record<string, number>;
  geometries: number;
  textureLayers: number;
  textureArrays: number;
  /** Sum of every texture array's allocated bytes with a full mip chain. */
  arrayBytes: number;
  /** The cut-out batch's material-keyed classes (zero with no `materialBatch`). */
  clipClasses: number;
  clipBatched: number;
  clipBatchedVisible: number;
  plainClasses: number;
  plainBatchedVisible: number;
  /** Clip classes drew this frame (admitted, exact, no order-dependent clip-band draw alongside). */
  clipDrawing: boolean;
  /** Frames the clip classes were suspended for an order-dependent clip-band draw: met in the walk / outside the server objects. */
  clipConflictFrames: number;
  clipForeignConflictFrames: number;
  /** Clip batch draws that went out without alpha-to-coverage and ONE / ZERO (each latches the clip classes off, see clipLatchFrames). */
  clipInexactDraws: number;
  /** The clip classes are latched off by an inexact draw right now. */
  clipLatched: boolean;
  /** Meshes the foreign clip-band guard tracks (0 without one). */
  clipForeignTracked: number;
  /** Character parts (order-dependent clip-band meshes under a character root) the registry manages, and whether they draw after the batch right now. */
  clipCharacterParts: number;
  clipCharacterAfter: boolean;
  /** The foreign guard's last measurement and running totals: in-frustum / overlapping counts, cost, and the culprit that suspended (null without a guard). */
  clipForeign: ForeignDiagnostics | null;
}

/** One part Mesh the registry has looked at. */
interface Entry {
  mesh: THREE.Mesh;
  /** The mesh's layer mask before the registry first touched it. */
  origMask: number;
  /** Non-null while the part is in a batch. */
  cls: BatchClass | null;
  instanceId: number;
  geom: GeomRecord | null;
  layer: LayerRecord | null;
  group: TextureArrayGroup | null;
  /** What the last classification saw. */
  material: THREE.Material | THREE.Material[] | null;
  geometry: THREE.BufferGeometry | null;
  map: THREE.Texture | null;
  mapVersion: number;
  mapData: Uint8Array | null;
  /** The last classification went down the material-keyed path (`map` is then the material's own, compared by identity). */
  matKind: MaterialClassKind | null;
  renderOrder: number;
  clipped: boolean;
  groupOrderOk: boolean;
  reason: IneligibleReason | null;
  /** The visibility last written to the instance. */
  shown: boolean;
  seen: number;
  /** The server-object root the part was last met under (the release timer spares a root suppressed off screen). */
  root: THREE.Object3D | null;
  /** Position in `cls.entries`. */
  slot: number;
}

interface GeomRecord {
  id: number;
  position: Float32Array;
  normal: Float32Array;
  uv: Float32Array;
  index: ArrayLike<number>;
  refs: number;
}

function sameIndex(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The geometry a BatchedMesh holds for a sub-mesh: only the vertices its index references. Every sub-mesh of one GfxObj
 * shares the whole object's vertex arrays and differs by index (models/ModelRenderer.ts), so adding them whole would put N
 * copies of the object's vertices in the batch. `g` itself when it already uses every vertex.
 */
export function trimmedGeometry(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const pos = (g.attributes.position as THREE.BufferAttribute).array as Float32Array;
  const nor = (g.attributes.normal as THREE.BufferAttribute).array as Float32Array;
  const uv = (g.attributes.uv as THREE.BufferAttribute).array as Float32Array;
  const idx = g.index!.array;
  const total = pos.length / 3;
  const remap = new Int32Array(total).fill(-1);
  let used = 0;
  for (let i = 0; i < idx.length; i++) if (remap[idx[i]] < 0) remap[idx[i]] = used++;
  if (used === total) return g;
  const p = new Float32Array(used * 3), n = new Float32Array(used * 3), t = new Float32Array(used * 2);
  for (let v = 0; v < total; v++) {
    const r = remap[v];
    if (r < 0) continue;
    p[r * 3] = pos[v * 3]; p[r * 3 + 1] = pos[v * 3 + 1]; p[r * 3 + 2] = pos[v * 3 + 2];
    n[r * 3] = nor[v * 3]; n[r * 3 + 1] = nor[v * 3 + 1]; n[r * 3 + 2] = nor[v * 3 + 2];
    t[r * 2] = uv[v * 2]; t[r * 2 + 1] = uv[v * 2 + 1];
  }
  const ni = new (idx.constructor as Uint16ArrayConstructor | Uint32ArrayConstructor)(idx.length);
  for (let i = 0; i < idx.length; i++) ni[i] = remap[idx[i]];
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(p, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(n, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(t, 2));
  out.setIndex(new THREE.BufferAttribute(ni, 1));
  return out;
}

/** One BatchedMesh: the parts that share material parameters, attribute layout and texture group. */
export class BatchClass {
  readonly key: string;
  readonly kind: ClassKind;
  readonly mesh: THREE.BatchedMesh;
  readonly material: THREE.Material;
  /** The shared material the class was made from (a material-keyed class draws a clone of it). */
  readonly rep: THREE.Material;
  /** The texture array (array classes only). */
  readonly group: TextureArrayGroup | null;
  readonly entries: Entry[] = [];
  /** Entries whose instance is shown. */
  shownCount = 0;
  /** Frame stamp of the last matrix write. */
  syncedFrame = -1;
  /** The frame this class was last seen with no part (-1: it has parts). */
  emptySince = -1;
  private vertexCap = START_VERTICES;
  private indexCap = START_INDICES;
  private instanceCap = START_INSTANCES;
  private layerData: Float32Array | null = null;
  private layerTex: THREE.DataTexture | null = null;
  private readonly geoms = new Map<Float32Array, GeomRecord[]>();
  private geomCount = 0;

  /** `group` null: a material-keyed class (`kind` clip or plain), drawn by a clone of `rep` holding its own map. */
  constructor(key: string, rep: THREE.Material, group: TextureArrayGroup | null, program: { ok: boolean }, private readonly frameOf: () => number,
    kind: ClassKind = 'array') {
    this.key = key;
    this.rep = rep;
    this.kind = group ? 'array' : kind;
    this.group = group;
    if (group) {
      this.layerData = new Float32Array(LAYER_TEX_WIDTH * Math.ceil(this.instanceCap / LAYER_TEX_WIDTH));
      this.layerTex = this.makeLayerTexture(this.layerData);
      const layerUniform = { value: this.layerTex };
      this.layerUniform = layerUniform;
      const made = createBatchMaterial(rep, { array: group.uniform, layers: layerUniform });
      program.ok = made.sameProgram;
      this.material = made.material;
    } else {
      const made = createMaterialBatchMaterial(rep);
      program.ok = made.sameProgram;
      this.material = made.material;
    }
    const bm = new THREE.BatchedMesh(this.instanceCap, this.vertexCap, this.indexCap, this.material);
    bm.name = 'dw-objbatch';
    bm.frustumCulled = false;
    // Never a caster: the proxies cast (shadows/casters.ts also skips batched meshes). The setter is a no-op so a stray flag cannot
    // put the batch in the caster renderer, and onBeforeShadow does nothing so it can never run the matrix sync from that pass.
    Object.defineProperty(bm, 'castShadow', { get: () => false, set: () => {}, configurable: true });
    bm.onBeforeShadow = () => {};
    bm.receiveShadow = false;
    bm.matrixAutoUpdate = false;
    bm.perObjectFrustumCulled = true;
    // A clip class draws order-independently (alpha-to-coverage, ONE / ZERO, depth write): no per-instance sort, and one place at the head
    // of the clip band. The opaque classes keep three's front-to-back instance sort (early depth rejection).
    bm.sortObjects = this.kind !== 'clip';
    if (this.kind === 'clip') bm.renderOrder = CLIP_BATCH_RENDER_ORDER;
    bm.userData.objectBatchClass = key;
    this.mesh = bm;
  }

  /** The array classes' per-instance layer texture uniform (null for a material-keyed class). */
  private layerUniform: { value: THREE.DataTexture } | null = null;

  private makeLayerTexture(data: Float32Array): THREE.DataTexture {
    const t = new THREE.DataTexture(data, LAYER_TEX_WIDTH, data.length / LAYER_TEX_WIDTH, THREE.RedFormat, THREE.FloatType);
    t.minFilter = THREE.NearestFilter;
    t.magFilter = THREE.NearestFilter;
    t.generateMipmaps = false;
    t.needsUpdate = true;
    return t;
  }

  get geometryCount(): number { return this.geomCount; }

  /** The BatchedMesh geometry for `g` (deduplicated by the attribute arrays' identity and the index's content). */
  private acquireGeometry(g: THREE.BufferGeometry): GeomRecord {
    const position = (g.attributes.position as THREE.BufferAttribute).array as Float32Array;
    const normal = (g.attributes.normal as THREE.BufferAttribute).array as Float32Array;
    const uv = (g.attributes.uv as THREE.BufferAttribute).array as Float32Array;
    const index = g.index!.array;
    let list = this.geoms.get(position);
    if (list) {
      for (const r of list) if (r.normal === normal && r.uv === uv && sameIndex(r.index, index)) { r.refs++; return r; }
    } else {
      list = [];
      this.geoms.set(position, list);
    }
    const bm = this.mesh;
    const stored = trimmedGeometry(g);
    const vCount = (stored.attributes.position as THREE.BufferAttribute).count;
    const iCount = index.length;
    if (vCount > bm.unusedVertexCount || iCount > bm.unusedIndexCount) {
      bm.optimize();
      if (vCount > bm.unusedVertexCount || iCount > bm.unusedIndexCount) {
        const usedV = this.vertexCap - bm.unusedVertexCount, usedI = this.indexCap - bm.unusedIndexCount;
        let nv = this.vertexCap, ni = this.indexCap;
        while (usedV + vCount > nv) nv *= 2;
        while (usedI + iCount > ni) ni *= 2;
        if (nv !== this.vertexCap || ni !== this.indexCap) { bm.setGeometrySize(nv, ni); this.vertexCap = nv; this.indexCap = ni; }
      }
    }
    const id = bm.addGeometry(stored);
    if (stored !== g) stored.dispose();
    const rec: GeomRecord = { id, position, normal, uv, index: index.slice ? index.slice() : Array.from(index), refs: 1 };
    list.push(rec);
    this.geomCount++;
    return rec;
  }

  private releaseGeometry(r: GeomRecord): void {
    if (--r.refs > 0) return;
    const list = this.geoms.get(r.position)!;
    list.splice(list.indexOf(r), 1);
    if (list.length === 0) this.geoms.delete(r.position);
    this.mesh.deleteGeometry(r.id);
    this.geomCount--;
  }

  private ensureInstanceCapacity(): void {
    const bm = this.mesh;
    if (bm.instanceCount < bm.maxInstanceCount) {
      // A free id below the cap exists, or the next new id fits.
      return;
    }
    const next = this.instanceCap * 2;
    bm.setInstanceCount(next);
    this.instanceCap = next;
    if (!this.layerData || !this.layerUniform) return;
    const data = new Float32Array(LAYER_TEX_WIDTH * Math.ceil(next / LAYER_TEX_WIDTH));
    data.set(this.layerData);
    const old = this.layerTex!;
    this.layerData = data;
    this.layerTex = this.makeLayerTexture(data);
    this.layerUniform.value = this.layerTex;
    old.dispose();
  }

  /** Add the part: a BatchedMesh instance of its geometry, drawing from `layer` (null for a material-keyed class). */
  add(e: Entry, geometry: THREE.BufferGeometry, layer: LayerRecord | null): void {
    const geom = this.acquireGeometry(geometry);
    this.ensureInstanceCapacity();
    const id = this.mesh.addInstance(geom.id);
    e.cls = this;
    e.instanceId = id;
    e.geom = geom;
    e.layer = layer;
    e.shown = false;
    this.mesh.setVisibleAt(id, false);
    if (layer) this.setLayer(id, layer.index);
    e.slot = this.entries.length;
    this.entries.push(e);
  }

  /** Point an instance at another layer of the class's array. */
  setLayer(instanceId: number, layerIndex: number): void {
    if (!this.layerData || this.layerData[instanceId] === layerIndex) return;
    this.layerData[instanceId] = layerIndex;
    this.layerTex!.needsUpdate = true;
  }

  /** Swap an instance's geometry (the part's mesh now holds another BufferGeometry). */
  swapGeometry(e: Entry, geometry: THREE.BufferGeometry): void {
    const next = this.acquireGeometry(geometry);
    this.mesh.setGeometryIdAt(e.instanceId, next.id);
    this.releaseGeometry(e.geom!);
    e.geom = next;
  }

  remove(e: Entry): void {
    if (e.shown) this.shownCount--;
    this.mesh.deleteInstance(e.instanceId);
    this.releaseGeometry(e.geom!);
    if (this.group && e.layer) this.group.release(e.layer);
    const last = this.entries[this.entries.length - 1];
    this.entries[e.slot] = last;
    last.slot = e.slot;
    this.entries.pop();
    e.cls = null; e.geom = null; e.layer = null; e.instanceId = -1; e.slot = -1; e.shown = false;
  }

  setShown(e: Entry, shown: boolean): void {
    if (e.shown === shown) return;
    e.shown = shown;
    this.shownCount += shown ? 1 : -1;
    this.mesh.setVisibleAt(e.instanceId, shown);
  }

  /** Write every shown instance's matrix from its part's world matrix (this frame's, read inside the draw). */
  syncMatrices(): void {
    const frame = this.frameOf();
    if (this.syncedFrame === frame) return;
    this.syncedFrame = frame;
    const bm = this.mesh;
    const list = this.entries;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (e.shown) bm.setMatrixAt(e.instanceId, e.mesh.matrixWorld);
    }
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.mesh.dispose();
    this.material.dispose();
    this.layerTex?.dispose();
  }
}

/** True when `root` is an ancestor of `o` (or `o` itself). */
function isUnder(o: THREE.Object3D, root: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p !== null; p = p.parent) if (p === root) return true;
  return false;
}

export class ObjectBatchRegistry {
  private readonly opts: ObjectBatchOptions;
  private readonly entries = new WeakMap<THREE.Mesh, Entry>();
  private readonly live = new Set<Entry>();
  private readonly classes = new Map<string, BatchClass>();
  /** Classes whose batch material did not reproduce the part's program: parts of that class draw themselves. */
  private readonly refusedClasses = new Set<string>();
  private readonly groups = new Map<string, TextureArrayGroup>();
  private frame = 0;
  /** Inactive: registrations kept, parts on the world layer, batches hidden (see suspend). */
  private suspended = false;
  private disposed = false;
  private wasActive = false;
  private readonly refused: Record<string, number> = {};
  private readonly stack: THREE.Object3D[] = [];
  private readonly stackVisible: boolean[] = [];
  private readonly stackOrderOk: boolean[] = [];
  lastActive = false;
  /** Material-keyed kinds suspended (parts on the world layer, batches hidden, registrations kept). */
  private readonly kindOff: Record<MaterialClassKind, boolean> = { clip: false, plain: false };
  /** This frame's admissions (the gate read once per frame, before the walk). */
  private clipAdmit = false;
  private plainAdmit = false;
  /** Order-dependent clip-band server-object parts the walk met shown this frame. */
  private walkConflicts = 0;
  /** A clip draw went out inexact: clip classes stay off for clipLatchFrames(count), or until the gate is seen closed and open again. */
  private clipLatched = false;
  private clipLatchedFrame = 0;
  /** Latches since the gate was last seen closed (the back-off step). */
  private clipLatchCount = 0;
  private clipConflictFrames = 0;
  private clipForeignConflictFrames = 0;
  private clipInexactDraws = 0;
  private clipDrawing = false;
  /** Character parts: the mesh -> the render order it keeps when the clip batch is not drawing, and the frame it was last met. */
  private readonly charParts = new Map<THREE.Mesh, { orig: number; seen: number }>();
  private charAfter = false;
  private walkCharRoot = false;
  private readonly isCharacterPart = (m: THREE.Mesh): boolean => this.charParts.has(m);

  constructor(opts: ObjectBatchOptions) {
    this.opts = opts;
    acquireProxyLayer();
  }

  get frameNumber(): number { return this.frame; }

  /**
   * Once per frame, after the doorway cull and clip sync, before the world draw. Reclassifies parts, sets instance visibility,
   * releases what has not been met for a while. Never throws into the frame: a failure releases every part to draw itself.
   */
  beginFrame(): void {
    this.frame++;
    if (this.failed) return;
    let active = false;
    try { active = this.opts.isActive(); } catch { active = false; }
    this.lastActive = active;
    if (!active) {
      if (this.wasActive) this.suspend();
      this.wasActive = false;
      return;
    }
    this.wasActive = true;
    try {
      if (this.suspended) this.resume();
      this.readMaterialGate();
      this.walkRoots();
      this.walkLocalCharacters();
      this.resolveMaterialKinds();
      this.applyCharacterOrder();
      this.sweep();
    } catch (err) {
      // Failed first: whatever else throws below, the registry never runs again.
      this.failed = true;
      this.wasActive = false;
      console.error('[dw] object batch failed; every part draws itself (further failures not logged)', err);
      try { this.releaseAll(); } catch { /* the last resort below */ }
      try { this.restoreCharacterOrder(); } catch { /* nothing more to do */ }
      for (const e of this.live) e.mesh.layers.mask = e.origMask;
      try { for (const c of this.classes.values()) c.mesh.visible = false; } catch { /* nothing more to do */ }
    }
  }

  /**
   * The viewer is in an indoor view: every part draws itself and the batches are hidden, but registrations, instances,
   * texture layers and geometry stay, so coming back out costs a mask write per part and no rebuild.
   */
  private suspend(): void {
    this.restoreCharacterOrder();
    for (const e of this.live) if (e.cls !== null) e.mesh.layers.mask = e.origMask;
    for (const c of this.classes.values()) c.mesh.visible = false;
    this.suspended = true;
  }

  private resume(): void {
    this.suspended = false;
    for (const e of this.live) if (e.cls !== null && !this.classOff(e.cls)) e.mesh.layers.mask = PROXY_ONLY_MASK;
  }

  /** Whether a class's kind is suspended (an array class never is, apart from the whole registry). */
  private classOff(c: BatchClass): boolean { return c.kind !== 'array' && this.kindOff[c.kind]; }

  /** Read the cut-out switches once, before the walk: what may join a clip / plain class this frame. */
  private readMaterialGate(): void {
    const g = this.opts.materialBatch;
    this.walkConflicts = 0;
    if (!g) { this.clipAdmit = this.plainAdmit = false; return; }
    const on = g.switchOn();
    const exact = on && g.clipExact();
    // The inexact-draw latch re-arms once the gate has been seen closed (a tier change, the switch, a debug flip), which also resets the
    // back-off, or after clipLatchFrames(count) (a transient cause; a persistent one latches again, each time for twice as long).
    if (!exact) { this.clipLatched = false; this.clipLatchCount = 0; }
    else if (this.clipLatched && this.frame - this.clipLatchedFrame >= clipLatchFrames(this.clipLatchCount)) this.clipLatched = false;
    // Plain classes take the same gate as clip (not the latch: that is about the clip draws' blend): Classic keeps today's draw path.
    this.plainAdmit = exact;
    this.clipAdmit = exact && !this.clipLatched;
    // Suspend before the walk what may not draw at all, so a part reclassified in the walk never lands on the proxy layer.
    if (!this.plainAdmit) this.setKindOff('plain', true);
    if (!this.clipAdmit) this.setKindOff('clip', true);
  }

  /** After the walk: clip classes draw only when admitted and no order-dependent clip-band draw shares the frame with them. */
  private resolveMaterialKinds(): void {
    if (!this.opts.materialBatch) { this.clipDrawing = false; return; }
    this.setKindOff('plain', !this.plainAdmit);
    let draw = this.clipAdmit;
    if (draw && this.walkConflicts > 0) { draw = false; this.clipConflictFrames++; }
    if (draw && this.anyShown('clip')) {
      let foreign = false;
      try { foreign = this.opts.materialBatch.foreignClipConflict?.(this.clipMembers, this.isCharacterPart) === true; } catch { foreign = true; }
      if (foreign) { draw = false; this.clipForeignConflictFrames++; }
    }
    this.setKindOff('clip', !draw);
    this.clipDrawing = draw;
    let clipN = 0, plainN = 0;
    for (const c of this.classes.values()) {
      if (c.kind === 'clip') {
        clipN += c.shownCount;
        // The shared original no longer draws in the colour pass once its parts are batched, so its own per-draw alpha-ref sync stops;
        // the shadow caster's depth material copies its alphaTest. Keep it current (a texture swap paletted <-> DXT moves the ref).
        syncSurfaceAlphaRef(c.rep);
      } else if (c.kind === 'plain') plainN += c.shownCount;
    }
    // Shown instances (the batch's own frustum cull may still skip some): an on/off control, not a draw count.
    if (draw) { cutoutBatchStats.clipInstances += clipN; cutoutBatchStats.clipDrawingFrames++; }
    if (!this.kindOff.plain) cutoutBatchStats.plainInstances += plainN;
    cutoutBatchStats.frames++;
  }

  /** The shown parts of the clip classes, for the foreign guard's local overlap test. */
  private readonly clipMembers: ClipMemberSource = {
    forEachShown: (fn) => {
      for (const c of this.classes.values()) {
        if (c.kind !== 'clip') continue;
        for (const e of c.entries) if (e.shown) fn(e.mesh);
      }
    },
  };

  private anyShown(kind: MaterialClassKind): boolean {
    for (const c of this.classes.values()) if (c.kind === kind && c.shownCount > 0) return true;
    return false;
  }

  /** Suspend / resume one material-keyed kind: its parts' layer masks and its batches' visibility, registrations kept. */
  private setKindOff(kind: MaterialClassKind, off: boolean): void {
    if (this.kindOff[kind] === off) return;
    this.kindOff[kind] = off;
    // The kind's own entries (its classes' lists), not every registered part: a flip costs a mask write per part of that kind.
    for (const c of this.classes.values()) {
      if (c.kind !== kind) continue;
      for (const e of c.entries) e.mesh.layers.mask = off ? e.origMask : PROXY_ONLY_MASK;
      c.mesh.visible = !off && c.entries.length > 0;
    }
  }

  /** A clip batch just drew: anything but alpha-to-coverage with ONE / ZERO was an inexact draw (latch the clip classes off). */
  private checkClipDraw(material: THREE.Material): void {
    if (material.alphaToCoverage === true && material.blendDst === THREE.ZeroFactor) return;
    this.clipInexactDraws++;
    if (!this.clipLatched) {
      this.clipLatched = true;
      this.clipLatchedFrame = this.frame;
      this.clipLatchCount++;
      if (this.clipInexactDraws === 1) console.warn(`[dw] cut-out batch drew without alpha-to-coverage / ONE-ZERO; clip classes off for ${CLIP_LATCH_FRAMES} frames (doubling on each repeat) or until the gate re-arms (further latches not logged; see clipInexactDraws)`);
    }
  }

  private failed = false;
  /** True after an unrecoverable failure: the registry stays off for the page's life. */
  get isFailed(): boolean { return this.failed; }

  /** The roots `opts.skipRoot` left out of this frame's walk (read by `sweep` and `revealSkipped`; cleared at the start of every walk). */
  private readonly skipped: BatchRoot[] = [];
  /** The same roots' meshes (`sweep` keeps their parts registered while they are left out). */
  private readonly skippedMeshes = new Set<THREE.Object3D>();

  /**
   * After the frame's decision of the renderer that draws the skipped roots (acgl2): walk again, as `walkRoots` would have, every root skipped this frame for which `keep`
   * answers false. A part of such a root becomes shown again before the world draw, so the frame never loses an object. Roots `keep` accepts stay out.
   */
  revealSkipped(keep: (root: THREE.Object3D) => boolean): void {
    // While the batch is off (indoor view: suspended, or inactive) nothing was walked this frame and its parts draw themselves: whatever the last walk skipped is stale, so there is nothing to put back (and `walkOne` would move parts to the proxy layer under hidden batches).
    if (this.failed || this.suspended || !this.wasActive) { this.skipped.length = 0; this.skippedMeshes.clear(); return; }
    if (this.skipped.length === 0) return;
    const list = this.skipped, before = list.length;
    let w = 0;
    try {
      for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (r.mesh === null || keep(r.mesh)) { list[w++] = r; continue; }
        this.skippedMeshes.delete(r.mesh);
        this.walkOne(r);
      }
    } finally {
      list.length = w;
      // A revealed root shows parts again: a class the sweep hid as empty may have one now. Not gated on `hideEmpty` (it may have turned off since the sweep, and the class must still draw).
      if (w < before) this.showRevealedClasses();
    }
  }

  /** The frame's `hideEmpty` answer (a throwing gate counts as off). */
  private hideEmptyNow(): boolean {
    const g = this.opts.hideEmpty;
    if (g === undefined) return false;
    try { return g() === true; } catch { return false; }
  }

  /** After a reveal: every class with a shown instance is visible again (the sweep may have hidden it as empty). A class off for its kind or without parts stays as the sweep left it. */
  private showRevealedClasses(): void {
    for (const c of this.classes.values()) if (c.shownCount > 0 && c.entries.length > 0 && !this.classOff(c)) c.mesh.visible = true;
  }

  private walkRoots(): void {
    let skip = this.opts.skipRoot;
    if (skip !== undefined && this.opts.skipOpen !== undefined) { let open = false; try { open = this.opts.skipOpen(); } catch { open = false; } if (!open) skip = undefined; }
    this.skipped.length = 0;
    this.skippedMeshes.clear();
    for (const r of this.opts.roots()) {
      const root = r.mesh;
      if (!root) continue;
      if (skip !== undefined && skip(root)) { this.skipped.push(r); this.skippedMeshes.add(root); continue; }
      this.walkOne(r);
    }
  }

  private walkOne(r: BatchRoot): void {
    const root = r.mesh!;
    const stack = this.stack, vis = this.stackVisible, ord = this.stackOrderOk;
    {
      let rootShown = root.visible;
      for (let p = root.parent; p && rootShown; p = p.parent) rootShown = p.visible;
      const clipped = objectClipCellOf(root) !== null;
      this.walkCharRoot = false;
      if (this.opts.characters?.isCharacterRoot) { try { this.walkCharRoot = this.opts.characters.isCharacterRoot(r) === true; } catch { this.walkCharRoot = false; } }
      stack.length = 0; vis.length = 0; ord.length = 0;
      stack.push(root); vis.push(rootShown); ord.push(true);
      while (stack.length > 0) {
        const o = stack.pop()!;
        const parentShown = vis.pop()!;
        const orderOk = ord.pop()!;
        const shown = parentShown && o.visible;
        if ((o as THREE.Mesh).isMesh && !/^particle/.test(o.name)) this.visit(o as THREE.Mesh, shown, clipped, orderOk, root);
        // A hidden subtree shows nothing: its registered parts are not met this frame and the sweep hides them.
        if (!shown) continue;
        const kids = o.children;
        if (kids.length === 0) continue;
        const childOrderOk = orderOk && !((o as THREE.Group).isGroup && o.renderOrder !== 0);
        for (let i = 0; i < kids.length; i++) { stack.push(kids[i]); vis.push(shown); ord.push(childOrderOk); }
      }
    }
  }

  /** The local walk's per-object step (one closure for the registry's life, not one per root per frame). */
  private readonly noteIfMesh = (o: THREE.Object3D): void => { if ((o as THREE.Mesh).isMesh) this.noteCharacterPart(o as THREE.Mesh); };

  /** The roots that are not server objects (our own model): its shown parts are noted like a character root's. */
  private walkLocalCharacters(): void {
    const local = this.opts.characters?.localRoots;
    if (!local) return;
    this.walkCharRoot = true;
    try {
      for (const root of local()) {
        let shown = root.visible;
        for (let p = root.parent; p && shown; p = p.parent) shown = p.visible;
        if (!shown) continue;
        root.traverseVisible(this.noteIfMesh);
      }
    } finally { this.walkCharRoot = false; }
  }

  /** A shown part under a character root: kept (with its own order) while it is an order-dependent clip-band mesh, let go once its material is order-free. */
  private noteCharacterPart(mesh: THREE.Mesh): void {
    const v = this.charParts.get(mesh);
    // Only a mesh at exactly CLIP_LIST_RENDER_ORDER can join (a batch-ordered sub-mesh sits above it), so the material is read after that.
    if (v === undefined) {
      if (mesh.renderOrder === CLIP_LIST_RENDER_ORDER && !clipBandOrderFreeSlot(mesh.material)) this.charParts.set(mesh, { orig: mesh.renderOrder, seen: this.frame });
    } else if (!clipBandOrderFreeSlot(mesh.material)) v.seen = this.frame;
    // else: the material became order-free (a fade ended): it is an ordinary clip part again, so it gets its own order back (swept below).
  }

  /**
   * After the frame's decision: while the clip batch draws (admitted, no conflict, with a shown member) every character part draws
   * after the whole clip band; otherwise, and for a part not met this frame, its own order. Accepted pixel change, only while the batch
   * draws: where a character's translucent part overlaps a clip-band draw it now composites after it, which also corrects the sort's
   * per-object z order wherever that put the part first although it is nearer.
   */
  private applyCharacterOrder(): void {
    const after = this.clipDrawing && this.anyShown('clip');
    this.charAfter = after && this.charParts.size > 0;
    for (const [m, v] of this.charParts) {
      const keep = v.seen === this.frame; // noteCharacterPart refreshes `seen` only while the material is order-dependent
      const target = keep && after ? CLIP_AFTER_BATCH_RENDER_ORDER : v.orig;
      if (m.renderOrder !== target && (m.renderOrder === CLIP_AFTER_BATCH_RENDER_ORDER || m.renderOrder === v.orig)) m.renderOrder = target;
      if (!keep) this.charParts.delete(m);
    }
  }

  /** Every character part back on its own order and forgotten (indoor suspension, a failure, dispose). */
  private restoreCharacterOrder(): void {
    for (const [m, v] of this.charParts) if (m.renderOrder === CLIP_AFTER_BATCH_RENDER_ORDER) m.renderOrder = v.orig;
    this.charParts.clear();
    this.charAfter = false;
  }

  private visit(mesh: THREE.Mesh, shown: boolean, clipped: boolean, groupOrderOk: boolean, root: THREE.Object3D): void {
    let e = this.entries.get(mesh);
    if (e === undefined) {
      // A part joins only once it is shown: the objects of the whole world are not registered up front.
      if (!shown) return;
      e = {
        mesh, origMask: mesh.layers.mask, cls: null, instanceId: -1, geom: null, layer: null, group: null, material: null, geometry: null,
        map: null, mapVersion: -1, mapData: null, matKind: null, renderOrder: NaN, clipped: false, groupOrderOk: true, reason: 'inactive',
        shown: false, seen: 0, root: null, slot: -1,
      };
      this.entries.set(mesh, e);
      this.live.add(e);
    }
    e.seen = this.frame;
    e.root = root;
    // A character's order-dependent part does not suspend the batch: it draws after it (applyCharacterOrder).
    if (this.walkCharRoot && shown) this.noteCharacterPart(mesh);
    // An order-dependent draw in the clip band (a faded copy, a Translucent clip-map surface) may not share a frame with a clip batch.
    if (shown && this.clipAdmit && mesh.renderOrder === CLIP_LIST_RENDER_ORDER && !clipBandOrderFreeSlot(mesh.material) && !this.charParts.has(mesh)) this.walkConflicts++;
    if (e.material !== mesh.material || e.geometry !== mesh.geometry || e.renderOrder !== mesh.renderOrder || e.clipped !== clipped
      || e.groupOrderOk !== groupOrderOk || this.mapChanged(e, mesh)
      || (e.reason === 'clip-gate' && this.clipAdmit) || (e.reason === 'plain-gate' && this.plainAdmit)) {
      if (!shown && e.cls === null) { return; }
      this.classify(e, clipped, groupOrderOk);
    }
    if (e.cls !== null) e.cls.setShown(e, shown);
  }

  private mapChanged(e: Entry, mesh: THREE.Mesh): boolean {
    // A material-keyed entry draws its material's own map: only a different Texture object there is a change.
    if (e.matKind !== null) return ((mesh.material as THREE.MeshLambertMaterial).map ?? null) !== e.map;
    return e.map !== null && this.textureChanged(e);
  }

  private textureChanged(e: Entry): boolean {
    const m = e.map!;
    return m.version !== e.mapVersion || (m.image as { data?: unknown } | null)?.data !== e.mapData;
  }

  private count(reason: IneligibleReason): void { this.refused[reason] = (this.refused[reason] ?? 0) + 1; }

  /** Look at a part again: put it in the class its parts now fall in, or back on the world layer. */
  private classify(e: Entry, clipped: boolean, groupOrderOk: boolean): void {
    const mesh = e.mesh;
    e.material = mesh.material;
    e.geometry = mesh.geometry;
    e.renderOrder = mesh.renderOrder;
    e.clipped = clipped;
    e.groupOrderOk = groupOrderOk;
    const ctx: MeshContext = { clipped, groupOrderOk };
    const mb = this.opts.materialBatch;
    // A retail clip-list part goes down the material-keyed path at once (the texture-array path refuses every one of them).
    if (mb && !Array.isArray(mesh.material) && mesh.material?.userData?.[CLIP_LIST_KEY] === true) { this.classifyByMaterial(e, ctx); return; }
    let reason: IneligibleReason | null = meshReason(mesh, ctx);
    let key: string | null = null;
    let rep: THREE.Material | null = null;
    let tv: ReturnType<typeof textureVerdict> | null = null;
    let map: THREE.Texture | null = null;
    if (reason === null) {
      const mv = materialVerdict(mesh.material);
      reason = mv.reason;
      if (reason === null) {
        map = mv.map!;
        tv = textureVerdict(map);
        reason = tv.reason;
        if (reason === null) {
          const gv = geometryVerdict(mesh.geometry);
          reason = gv.reason;
          if (reason === null) {
            key = `${mv.sig}#${gv.sig}#${tv.groupKey}`;
            rep = mesh.material as THREE.Material;
            if (this.refusedClasses.has(key)) reason = 'program-mismatch';
          }
        }
      }
    }
    // A map-less opaque part: the plain material-keyed class may take it.
    if (reason === 'no-map' && mb) { this.classifyByMaterial(e, ctx); return; }
    e.map = map;
    e.mapVersion = map ? map.version : -1;
    e.mapData = tv?.data ?? null;
    e.matKind = null;
    if (reason === null) {
      const group = this.groupFor(tv!.groupKey, map!, tv!.width, tv!.height);
      const layer = group === null ? null : group.acquire(tv!.data!);
      if (group === null) reason = 'array-budget';
      else if (layer === null) reason = 'array-full';
      else {
        // Same class: update the instance in place (a geometry swap, a texture swap inside the group).
        if (e.cls !== null && e.cls.key === key) {
          if (this.geometryChanged(e)) e.cls.swapGeometry(e, mesh.geometry);
          if (e.layer !== layer) { e.cls.setLayer(e.instanceId, layer.index); group.release(e.layer!); e.layer = layer; }
          else group.release(layer);
          e.reason = null;
          return;
        }
        const cls = this.classFor(key!, rep!, group, 'array');
        if (cls === null) { group.release(layer); reason = 'program-mismatch'; }
        else {
          if (e.cls !== null) this.unregister(e, false);
          cls.add(e, mesh.geometry, layer);
          e.group = group;
          e.reason = null;
          mesh.layers.mask = PROXY_ONLY_MASK;
          return;
        }
      }
    }
    this.refuse(e, reason);
  }

  /** Ineligible: draw on the world layer. */
  private refuse(e: Entry, reason: IneligibleReason | null): void {
    if (e.cls !== null) this.unregister(e, true);
    else e.mesh.layers.mask = e.origMask;
    e.reason = reason;
    if (reason !== null) this.count(reason);
  }

  /** The material-keyed path (the cut-out batch): a clip or plain class keyed by the part's shared material, or a refusal. */
  private classifyByMaterial(e: Entry, ctx: MeshContext): void {
    const mesh = e.mesh;
    const cv = materialClassVerdict(mesh.material);
    e.matKind = cv.kind ?? 'plain';
    e.map = (mesh.material as THREE.MeshLambertMaterial | null)?.map ?? null;
    e.mapVersion = -1;
    e.mapData = null;
    let reason: IneligibleReason | null = cv.reason ?? meshReason(mesh, ctx, cv.renderOrder);
    const gv = reason === null ? geometryVerdict(mesh.geometry) : null;
    if (reason === null) reason = gv!.reason;
    if (reason === null && cv.kind === 'clip' && !this.clipAdmit) reason = 'clip-gate';
    if (reason === null && cv.kind === 'plain' && !this.plainAdmit) reason = 'plain-gate';
    const key = reason === null ? `${cv.sig}#${gv!.sig}` : '';
    if (reason === null && this.refusedClasses.has(key)) reason = 'program-mismatch';
    if (reason === null) {
      if (e.cls !== null && e.cls.key === key) {
        if (this.geometryChanged(e)) e.cls.swapGeometry(e, mesh.geometry);
        e.reason = null;
        return;
      }
      const cls = this.classFor(key, mesh.material as THREE.Material, null, cv.kind!);
      if (cls !== null) {
        if (e.cls !== null) this.unregister(e, false);
        cls.add(e, mesh.geometry, null);
        e.group = null;
        e.reason = null;
        mesh.layers.mask = this.classOff(cls) ? e.origMask : PROXY_ONLY_MASK;
        return;
      }
      reason = 'program-mismatch';
    }
    this.refuse(e, reason);
  }

  private geometryChanged(e: Entry): boolean {
    // Whether the mesh's geometry is no longer the one the instance was registered with (by the arrays the record keeps).
    const g = e.mesh.geometry;
    const rec = e.geom!;
    return !((g.attributes.position as THREE.BufferAttribute).array === rec.position
      && (g.attributes.normal as THREE.BufferAttribute).array === rec.normal
      && (g.attributes.uv as THREE.BufferAttribute).array === rec.uv
      && sameIndex(g.index!.array, rec.index));
  }

  /** The array for a texture group, made on first use; null when a new one would take the registry past MAX_REGISTRY_ARRAY_BYTES. */
  private groupFor(key: string, sample: THREE.Texture, w: number, h: number): TextureArrayGroup | null {
    let g = this.groups.get(key);
    if (!g) {
      let total = 0;
      for (const o of this.groups.values()) total += o.cpuBytes;
      if (total + startBytesFor(w, h) > MAX_REGISTRY_ARRAY_BYTES) return null;
      g = new TextureArrayGroup(key, sample, w, h);
      this.groups.set(key, g);
    }
    return g;
  }

  private classFor(key: string, rep: THREE.Material, group: TextureArrayGroup | null, kind: ClassKind): BatchClass | null {
    let c = this.classes.get(key);
    if (c) return c;
    const program = { ok: true };
    c = new BatchClass(key, rep, group, program, () => this.frame, kind);
    if (!program.ok) { c.dispose(); this.refusedClasses.add(key); return null; }
    this.classes.set(key, c);
    const bm = c.mesh;
    const prevBefore = bm.onBeforeRender;
    const cls = c;
    // The matrices are this frame's only once three has updated the scene (inside render()): write them as the batch draws.
    bm.onBeforeRender = function (this: THREE.BatchedMesh, ...a: Parameters<THREE.BatchedMesh['onBeforeRender']>) {
      // Only the colour pass (a scene) syncs: a shadow caller passes null, and its matrices are last frame's.
      if (a[1] !== null) cls.syncMatrices();
      return prevBefore.apply(this, a);
    };
    if (c.kind === 'clip') {
      // The material's own per-draw sync (alpha-to-coverage, blend) ran just before this draw: check what it actually drew with.
      const prevAfter = bm.onAfterRender;
      bm.onAfterRender = (...a: Parameters<THREE.BatchedMesh['onAfterRender']>) => {
        // The draw's own material (an override-material pass draws with its own, not the class's).
        if (a[1] !== null) this.checkClipDraw((a[4] as THREE.Material | null | undefined) ?? cls.material);
        return prevAfter.apply(bm, a);
      };
    }
    this.opts.scene.add(bm);
    if (this.opts.prewarm) { try { this.opts.prewarm(bm); } catch { /* a missed prewarm is a first-draw compile, nothing more */ } }
    return c;
  }

  /** Take `e` out of its class. `restoreLayer`: put its mesh back on the world layer (false when it is about to rejoin). */
  private unregister(e: Entry, restoreLayer: boolean): void {
    const cls = e.cls;
    if (cls === null) return;
    cls.remove(e);
    e.group = null;
    if (restoreLayer) e.mesh.layers.mask = e.origMask;
  }

  /** Hide what this frame did not meet; release what has been gone long enough. */
  private sweep(): void {
    const frame = this.frame;
    for (const e of this.live) {
      if (e.seen === frame) continue;
      if (e.cls !== null) e.cls.setShown(e, false);
      // DreamWeave perf (dreamweave/perf/offscreenObjects.ts): a root hidden only because it is off screen comes back when the
      // camera turns; releasing its parts would re-register every one of them in that frame. They stay registered (hidden),
      // as long as the mesh is still under that root (a part detached from it meanwhile is released as usual).
      if (frame - e.seen > RELEASE_AFTER_UNSEEN_FRAMES && !(e.root !== null && (isOffscreenSuppressed(e.root) || this.skippedMeshes.has(e.root)) && isUnder(e.mesh, e.root))) {
        if (e.cls !== null) this.unregister(e, true);
        else e.mesh.layers.mask = e.origMask;
        this.live.delete(e);
        this.entries.delete(e.mesh);
      }
    }
    // An empty class keeps its BatchedMesh for a while (re-registration is common): hidden, then disposed with its array.
    let freed = false;
    const hideEmpty = this.hideEmptyNow();
    for (const [key, c] of this.classes) {
      c.mesh.visible = c.entries.length > 0 && !this.classOff(c) && (!hideEmpty || c.shownCount > 0);
      if (c.entries.length > 0) { c.emptySince = -1; continue; }
      if (c.emptySince < 0) c.emptySince = frame;
      if (frame - c.emptySince > EMPTY_CLASS_FRAMES) { c.dispose(); this.classes.delete(key); freed = true; }
    }
    if (freed || this.groups.size > this.classes.size) {
      const used = new Set<TextureArrayGroup>();
      for (const c of this.classes.values()) if (c.group) used.add(c.group);
      for (const [key, g] of this.groups) if (g.layerCount === 0 && !used.has(g)) { g.dispose(); this.groups.delete(key); }
    }
  }

  /** Every part draws itself again; every batch is hidden. */
  releaseAll(): void {
    this.restoreCharacterOrder();
    for (const e of this.live) {
      if (e.cls !== null) this.unregister(e, true);
      else e.mesh.layers.mask = e.origMask;
      this.entries.delete(e.mesh);
    }
    this.live.clear();
    for (const c of this.classes.values()) c.mesh.visible = false;
  }

  stats(): ObjectBatchStats {
    let batched = 0, batchedVisible = 0, geometries = 0;
    let clipClasses = 0, clipBatched = 0, clipBatchedVisible = 0, plainClasses = 0, plainBatchedVisible = 0;
    for (const c of this.classes.values()) {
      batched += c.entries.length;
      geometries += c.geometryCount;
      let shown = 0;
      for (const e of c.entries) if (e.shown) shown++;
      batchedVisible += shown;
      if (c.kind === 'clip') { clipClasses++; clipBatched += c.entries.length; clipBatchedVisible += shown; }
      else if (c.kind === 'plain') { plainClasses++; plainBatchedVisible += shown; }
    }
    let layers = 0, bytes = 0;
    for (const g of this.groups.values()) { layers += g.layerCount; bytes += g.gpuBytesWithMips; }
    return {
      frame: this.frame, active: this.lastActive, classes: this.classes.size, batchedVisible, batched, refused: { ...this.refused },
      geometries, textureLayers: layers, textureArrays: this.groups.size, arrayBytes: bytes,
      clipClasses, clipBatched, clipBatchedVisible, plainClasses, plainBatchedVisible, clipDrawing: this.clipDrawing,
      clipConflictFrames: this.clipConflictFrames, clipForeignConflictFrames: this.clipForeignConflictFrames, clipInexactDraws: this.clipInexactDraws,
      clipLatched: this.clipLatched, clipForeignTracked: this.foreignTracked(), clipForeign: this.foreignDiag(),
      clipCharacterParts: this.charParts.size, clipCharacterAfter: this.charAfter,
    };
  }

  /** The classes (tests and the debug hook). */
  get batchClasses(): ReadonlyMap<string, BatchClass> { return this.classes; }

  /** Debug (the acgl2 A/B overlap probe): the number of registered parts under `root` that a batch shows right now. */
  shownPartsUnder(root: THREE.Object3D): number {
    let n = 0;
    for (const e of this.live) if (e.shown && e.root === root) n++;
    return n;
  }

  /** Whether `mesh` is drawn by a batch right now. */
  isBatched(mesh: THREE.Mesh): boolean {
    const c = this.entries.get(mesh)?.cls;
    return !this.suspended && c != null && !this.classOff(c);
  }

  /** The BatchedMesh and instance id that draw `mesh`, or null. */
  instanceOf(mesh: THREE.Mesh): { batch: THREE.BatchedMesh; id: number; layer: number } | null {
    const e = this.entries.get(mesh);
    return e && e.cls ? { batch: e.cls.mesh, id: e.instanceId, layer: e.layer ? e.layer.index : -1 } : null;
  }

  /** The refusal reason of a part last classified, or null when batched / never seen. */
  reasonOf(mesh: THREE.Mesh): IneligibleReason | null { return this.entries.get(mesh)?.reason ?? null; }

  private readonly disposers: Array<() => void> = [];
  /** Run `fn` when the registry is disposed (the install's hooks). */
  onDispose(fn: () => void): void { this.disposers.push(fn); }

  private foreignDiag(): ForeignDiagnostics | null {
    try { return this.opts.materialBatch?.foreignDiagnostics?.() ?? null; } catch { return null; }
  }

  private foreignTracked(): number {
    try { return this.opts.materialBatch?.foreignTracked?.() ?? 0; } catch { return 0; }
  }

  /** Whether the cut-out batch's material-keyed classes are wired (a `materialBatch` gate was given). */
  get materialBatchWired(): boolean { return this.opts.materialBatch !== undefined; }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    releaseProxyLayer();
    for (const fn of this.disposers) { try { fn(); } catch { /* the rest still go */ } }
    // Never throws (the install path calls it): each release is tried on its own, and a part left registered gets its mask back.
    try { this.releaseAll(); } catch { for (const e of this.live) e.mesh.layers.mask = e.origMask; }
    for (const c of this.classes.values()) { try { c.dispose(); } catch { /* the rest still go */ } }
    for (const g of this.groups.values()) { try { g.dispose(); } catch { /* the rest still go */ } }
    this.live.clear();
    this.classes.clear();
    this.groups.clear();
  }
}

export { OBJECT_BATCH_PROXY_LAYER };
