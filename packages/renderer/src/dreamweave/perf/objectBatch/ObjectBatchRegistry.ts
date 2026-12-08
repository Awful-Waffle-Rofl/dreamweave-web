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
 * Off (`?objbatch=0`, or the upstream edition) nothing here is constructed, nothing sits on the proxy layer, and the draw is exactly today's.
 * With the viewer in a building cell that sees outside (scene/IndoorView.ts draws the scene several times with top-level
 * children toggled between passes) the registry is inactive: every part draws itself.
 */
import * as THREE from 'three';
import { objectClipCellOf } from '../../world/furnitureClip.js';
import { isOffscreenSuppressed } from '../offscreenObjects.js';
import {
  geometryVerdict, materialVerdict, meshReason, textureVerdict, type IneligibleReason, type MeshContext,
} from './eligibility.js';
import { createBatchMaterial } from './batchShader.js';
import { OBJECT_BATCH_PROXY_LAYER, PROXY_ONLY_MASK, acquireProxyLayer, releaseProxyLayer } from './proxyLayer.js';
import { MAX_REGISTRY_ARRAY_BYTES, TextureArrayGroup, startBytesFor, type LayerRecord } from './textureArrayGroup.js';

/** A frame count: an entry not met for this many frames is released (its object is gone, or hidden for good). */
export const RELEASE_AFTER_UNSEEN_FRAMES = 120;
/** A class (and, after it, its texture array) with no part for this many frames is disposed: a sampler change moves parts to a new class. */
export const EMPTY_CLASS_FRAMES = 60;
const START_INSTANCES = 128;
const START_VERTICES = 16384;
const START_INDICES = 49152;
const LAYER_TEX_WIDTH = 256;

export interface BatchRoot {
  mesh: THREE.Object3D | null;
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
  readonly mesh: THREE.BatchedMesh;
  readonly material: THREE.Material;
  readonly group: TextureArrayGroup;
  readonly entries: Entry[] = [];
  /** Frame stamp of the last matrix write. */
  syncedFrame = -1;
  /** The frame this class was last seen with no part (-1: it has parts). */
  emptySince = -1;
  private vertexCap = START_VERTICES;
  private indexCap = START_INDICES;
  private instanceCap = START_INSTANCES;
  private layerData: Float32Array;
  private layerTex: THREE.DataTexture;
  private readonly layerUniform: { value: THREE.DataTexture };
  private readonly geoms = new Map<Float32Array, GeomRecord[]>();
  private geomCount = 0;

  constructor(key: string, rep: THREE.Material, group: TextureArrayGroup, program: { ok: boolean }, private readonly frameOf: () => number) {
    this.key = key;
    this.group = group;
    this.layerData = new Float32Array(LAYER_TEX_WIDTH * Math.ceil(this.instanceCap / LAYER_TEX_WIDTH));
    this.layerTex = this.makeLayerTexture(this.layerData);
    this.layerUniform = { value: this.layerTex };
    const made = createBatchMaterial(rep, { array: group.uniform, layers: this.layerUniform });
    program.ok = made.sameProgram;
    this.material = made.material;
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
    bm.sortObjects = true;
    bm.userData.objectBatchClass = key;
    this.mesh = bm;
  }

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
    const data = new Float32Array(LAYER_TEX_WIDTH * Math.ceil(next / LAYER_TEX_WIDTH));
    data.set(this.layerData);
    const old = this.layerTex;
    this.layerData = data;
    this.layerTex = this.makeLayerTexture(data);
    this.layerUniform.value = this.layerTex;
    old.dispose();
  }

  /** Add the part: a BatchedMesh instance of its geometry, drawing from `layer`. */
  add(e: Entry, geometry: THREE.BufferGeometry, layer: LayerRecord): void {
    const geom = this.acquireGeometry(geometry);
    this.ensureInstanceCapacity();
    const id = this.mesh.addInstance(geom.id);
    e.cls = this;
    e.instanceId = id;
    e.geom = geom;
    e.layer = layer;
    e.shown = false;
    this.mesh.setVisibleAt(id, false);
    this.setLayer(id, layer.index);
    e.slot = this.entries.length;
    this.entries.push(e);
  }

  /** Point an instance at another layer of the class's array. */
  setLayer(instanceId: number, layerIndex: number): void {
    if (this.layerData[instanceId] === layerIndex) return;
    this.layerData[instanceId] = layerIndex;
    this.layerTex.needsUpdate = true;
  }

  /** Swap an instance's geometry (the part's mesh now holds another BufferGeometry). */
  swapGeometry(e: Entry, geometry: THREE.BufferGeometry): void {
    const next = this.acquireGeometry(geometry);
    this.mesh.setGeometryIdAt(e.instanceId, next.id);
    this.releaseGeometry(e.geom!);
    e.geom = next;
  }

  remove(e: Entry): void {
    this.mesh.deleteInstance(e.instanceId);
    this.releaseGeometry(e.geom!);
    this.group.release(e.layer!);
    const last = this.entries[this.entries.length - 1];
    this.entries[e.slot] = last;
    last.slot = e.slot;
    this.entries.pop();
    e.cls = null; e.geom = null; e.layer = null; e.instanceId = -1; e.slot = -1;
  }

  setShown(e: Entry, shown: boolean): void {
    if (e.shown === shown) return;
    e.shown = shown;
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
    this.layerTex.dispose();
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
      this.walkRoots();
      this.sweep();
    } catch (err) {
      // Failed first: whatever else throws below, the registry never runs again.
      this.failed = true;
      this.wasActive = false;
      console.error('[dw] object batch failed; every part draws itself (further failures not logged)', err);
      try { this.releaseAll(); } catch { /* the last resort below */ }
      for (const e of this.live) e.mesh.layers.mask = e.origMask;
      try { for (const c of this.classes.values()) c.mesh.visible = false; } catch { /* nothing more to do */ }
    }
  }

  /**
   * The viewer is in an indoor view: every part draws itself and the batches are hidden, but registrations, instances,
   * texture layers and geometry stay, so coming back out costs a mask write per part and no rebuild.
   */
  private suspend(): void {
    for (const e of this.live) if (e.cls !== null) e.mesh.layers.mask = e.origMask;
    for (const c of this.classes.values()) c.mesh.visible = false;
    this.suspended = true;
  }

  private resume(): void {
    this.suspended = false;
    for (const e of this.live) if (e.cls !== null) e.mesh.layers.mask = PROXY_ONLY_MASK;
  }

  private failed = false;
  /** True after an unrecoverable failure: the registry stays off for the page's life. */
  get isFailed(): boolean { return this.failed; }

  private walkRoots(): void {
    const stack = this.stack, vis = this.stackVisible, ord = this.stackOrderOk;
    for (const r of this.opts.roots()) {
      const root = r.mesh;
      if (!root) continue;
      let rootShown = root.visible;
      for (let p = root.parent; p && rootShown; p = p.parent) rootShown = p.visible;
      const clipped = objectClipCellOf(root) !== null;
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

  private visit(mesh: THREE.Mesh, shown: boolean, clipped: boolean, groupOrderOk: boolean, root: THREE.Object3D): void {
    let e = this.entries.get(mesh);
    if (e === undefined) {
      // A part joins only once it is shown: the objects of the whole world are not registered up front.
      if (!shown) return;
      e = {
        mesh, origMask: mesh.layers.mask, cls: null, instanceId: -1, geom: null, layer: null, group: null, material: null, geometry: null,
        map: null, mapVersion: -1, mapData: null, renderOrder: NaN, clipped: false, groupOrderOk: true, reason: 'inactive',
        shown: false, seen: 0, root: null, slot: -1,
      };
      this.entries.set(mesh, e);
      this.live.add(e);
    }
    e.seen = this.frame;
    e.root = root;
    if (e.material !== mesh.material || e.geometry !== mesh.geometry || e.renderOrder !== mesh.renderOrder || e.clipped !== clipped
      || e.groupOrderOk !== groupOrderOk || (e.map !== null && this.textureChanged(e))) {
      if (!shown && e.cls === null) { return; }
      this.classify(e, clipped, groupOrderOk);
    }
    if (e.cls !== null) e.cls.setShown(e, shown);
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
    e.map = map;
    e.mapVersion = map ? map.version : -1;
    e.mapData = tv?.data ?? null;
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
        const cls = this.classFor(key!, rep!, group);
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
    // Ineligible: draw on the world layer.
    if (e.cls !== null) this.unregister(e, true);
    else mesh.layers.mask = e.origMask;
    e.reason = reason;
    if (reason !== null) this.count(reason);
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

  private classFor(key: string, rep: THREE.Material, group: TextureArrayGroup): BatchClass | null {
    let c = this.classes.get(key);
    if (c) return c;
    const program = { ok: true };
    c = new BatchClass(key, rep, group, program, () => this.frame);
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
      if (frame - e.seen > RELEASE_AFTER_UNSEEN_FRAMES && !(e.root !== null && isOffscreenSuppressed(e.root) && isUnder(e.mesh, e.root))) {
        if (e.cls !== null) this.unregister(e, true);
        else e.mesh.layers.mask = e.origMask;
        this.live.delete(e);
        this.entries.delete(e.mesh);
      }
    }
    // An empty class keeps its BatchedMesh for a while (re-registration is common): hidden, then disposed with its array.
    let freed = false;
    for (const [key, c] of this.classes) {
      c.mesh.visible = c.entries.length > 0;
      if (c.entries.length > 0) { c.emptySince = -1; continue; }
      if (c.emptySince < 0) c.emptySince = frame;
      if (frame - c.emptySince > EMPTY_CLASS_FRAMES) { c.dispose(); this.classes.delete(key); freed = true; }
    }
    if (freed || this.groups.size > this.classes.size) {
      const used = new Set<TextureArrayGroup>();
      for (const c of this.classes.values()) used.add(c.group);
      for (const [key, g] of this.groups) if (g.layerCount === 0 && !used.has(g)) { g.dispose(); this.groups.delete(key); }
    }
  }

  /** Every part draws itself again; every batch is hidden. */
  releaseAll(): void {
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
    for (const c of this.classes.values()) {
      batched += c.entries.length;
      geometries += c.geometryCount;
      for (const e of c.entries) if (e.shown) batchedVisible++;
    }
    let layers = 0, bytes = 0;
    for (const g of this.groups.values()) { layers += g.layerCount; bytes += g.gpuBytesWithMips; }
    return {
      frame: this.frame, active: this.lastActive, classes: this.classes.size, batchedVisible, batched, refused: { ...this.refused },
      geometries, textureLayers: layers, textureArrays: this.groups.size, arrayBytes: bytes,
    };
  }

  /** The classes (tests and the debug hook). */
  get batchClasses(): ReadonlyMap<string, BatchClass> { return this.classes; }

  /** Whether `mesh` is drawn by a batch right now. */
  isBatched(mesh: THREE.Mesh): boolean { return !this.suspended && this.entries.get(mesh)?.cls != null; }

  /** The BatchedMesh and instance id that draw `mesh`, or null. */
  instanceOf(mesh: THREE.Mesh): { batch: THREE.BatchedMesh; id: number; layer: number } | null {
    const e = this.entries.get(mesh);
    return e && e.cls ? { batch: e.cls.mesh, id: e.instanceId, layer: e.layer!.index } : null;
  }

  /** The refusal reason of a part last classified, or null when batched / never seen. */
  reasonOf(mesh: THREE.Mesh): IneligibleReason | null { return this.entries.get(mesh)?.reason ?? null; }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    releaseProxyLayer();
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
