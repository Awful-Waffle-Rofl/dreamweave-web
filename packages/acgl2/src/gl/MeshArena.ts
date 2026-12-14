/**
 * Static geometry arena: one ARRAY_BUFFER, one Uint32 index buffer, one VAO.
 *
 * Vertex layout, 36 bytes: position f32x3 (0), normal f32x3 (12), uv f32x2 (24), colour RGBA8 normalised (32; attribute location 3).
 * The colour is retail's per-vertex diffuse: the BAKED static light of an env cell (the `cell` program reads it), white (0xFFFFFFFF) for
 * everything else (objects and terrain write white, and no M1 program reads it, so M1 output is unchanged). Indices are stored PRE-OFFSET: WebGL2 has no
 * base vertex, so every index already includes its mesh's first vertex and a draw is just `drawElements(firstIndex, count)`.
 *
 * Lifetime: `add()` allocates a vertex range and an index range from first-fit free lists (coalescing on free) and STAGES the
 * bytes on the CPU; `upload()` creates/grows the GL buffers and writes the staged ranges, merging adjacent ones into one
 * `bufferSubData`. `remove()` returns both ranges to the free lists (no compaction, so every other MeshRec stays valid:
 * compaction would rewrite pre-offset indices and invalidate every draw list that holds a firstIndex). A removed mesh's bytes are
 * not cleared on the GPU; a later `add` overwrites them. Freed space is only reused, never returned to the driver.
 *
 * Growth: when no free range fits, the capacity doubles (until it fits). At the next `upload()` a new buffer of the new size is
 * allocated, the old contents are copied GPU-side with `copyBufferSubData` (no CPU shadow of the geometry is kept), and the old
 * buffer is deleted. A grow therefore keeps every MeshRec valid.
 *
 * Transfer targets (a real-driver constraint found by tools/acgl2-gl-smoke.ts, invisible to the fake context): a buffer that was
 * ever bound to a non-element target (COPY_WRITE, ARRAY, UNIFORM...) can never be bound to ELEMENT_ARRAY_BUFFER (Chrome raises
 * INVALID_OPERATION), so the INDEX buffer is allocated and written through ELEMENT_ARRAY_BUFFER itself, with the arena's own VAO
 * bound (element binding is VAO state); growth copies out of it via COPY_READ_BUFFER, which a buffer that began as an element
 * buffer may still use. The vertex buffer uses COPY_WRITE_BUFFER and never touches the VAO.
 *
 * Input shape: a structural copy of `buildGfxObjGeometry`'s output (packages/renderer/src/models/GfxObjMesh.ts): typed arrays,
 * Y-up, winding already in acgl2's order (CCW front for the mirrored frame, i.e. world-geom's order with two indices swapped per triangle, done by `ModelLib.addMesh`; the arena does not touch it), `surfaceIndices` and `doubleSided` per TRIANGLE. A double-sided triangle gets a reversed copy
 * (a, c, b) on negated-normal vertices immediately after it, as retail's ConstructMesh and the renderer's oneProgramMesh do, so
 * the shader never has to flip a normal. Batches come out in ascending surface-index order (retail's batch order).
 */
import type { GlStateCache } from './GlStateCache.js';

export const VERTEX_BYTES = 36;
/** 32-bit words per vertex (the colour word is the ninth). */
export const VERTEX_FLOATS = 9;
/** Word index of the packed RGBA8 colour inside a vertex. */
export const VERTEX_COLOR_WORD = 8;
/** The default vertex colour: opaque white (R, G, B, A = 255 in memory order). */
export const VERTEX_WHITE = 0xffffffff;

/** Pack one RGBA8 vertex colour (each channel 0..255) into the word the arena stores (R is the lowest byte, so little-endian memory order is R, G, B, A). */
export function packVertexColor(r: number, g: number, b: number, a = 255): number {
  return ((a & 255) << 24 | (b & 255) << 16 | (g & 255) << 8 | (r & 255)) >>> 0;
}

export type BatchList = 'opaque' | 'clip' | 'alpha';

/** Structural copy of GfxObjGeometry (no import: acgl2 never depends on the renderer). */
export interface MeshGeometryInput {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  /** Optional per-vertex RGBA8 colour words (see `packVertexColor`), one per vertex. Omitted = white. */
  colors?: ArrayLike<number>;
  /**
   * Optional colour of each vertex's REVERSED copy (the copy a double-sided triangle gets, on the negated normal), one word per BASE vertex like `colors`.
   * Omitted = the reversed copy keeps `colors[v]`. A baked cell wants this: retail lights the back copy of a SidesType 1 polygon with -N
   * (`D3DPolyRender::ConstructMesh` @ 0059dfa0 `copyVert(..., -1)`), so its baked static light is not the front's. Ignored without `colors`.
   */
  backColors?: ArrayLike<number>;
  indices: ArrayLike<number>;
  /** Per triangle: the surface id the triangle belongs to. */
  surfaceIndices: ArrayLike<number>;
  /** Per triangle: draw both faces. Omitted = none. */
  doubleSided?: ArrayLike<boolean>;
  /** Per triangle: a pick hits it from either side (retail: SidesType != 0, `GfxObjGeometry.pickBothSides`). Pick-only, the arena ignores it. Omitted = `doubleSided`. */
  pickBothSides?: ArrayLike<boolean>;
}

/** What a surface id resolves to: a row of the surface-record texture and the delayed list its batch belongs to. */
export interface SurfaceBinding {
  slot: number;
  list: BatchList;
}

export interface MeshBatch {
  surfaceSlot: number;
  /** Absolute index into the arena's index buffer. */
  firstIndex: number;
  count: number;
  list: BatchList;
}

export interface MeshRec {
  id: number;
  vertexBase: number;
  vertexCount: number;
  /** Absolute first index of the whole mesh; the mesh's batches tile [firstIndex, firstIndex + indexCount). */
  firstIndex: number;
  indexCount: number;
  batches: MeshBatch[];
}

/** First-fit range allocator with coalescing free; capacity grows on demand. */
export class RangeAllocator {
  /** Free ranges sorted by offset, never adjacent. */
  private free: Array<{ off: number; size: number }>;
  private cap: number;

  constructor(capacity: number) {
    this.cap = capacity;
    this.free = capacity > 0 ? [{ off: 0, size: capacity }] : [];
  }

  get capacity(): number { return this.cap; }

  /** Free units (sum of free ranges). */
  get freeUnits(): number { let n = 0; for (const f of this.free) n += f.size; return n; }

  /** Offset of a fresh range of `n` units, or -1 when no free range fits. */
  alloc(n: number): number {
    if (n === 0) return 0;
    for (let i = 0; i < this.free.length; i++) {
      const f = this.free[i];
      if (f.size >= n) {
        const off = f.off;
        if (f.size === n) this.free.splice(i, 1); else { f.off += n; f.size -= n; }
        return off;
      }
    }
    return -1;
  }

  release(off: number, n: number): void {
    if (n === 0) return;
    let i = 0;
    while (i < this.free.length && this.free[i].off < off) i++;
    this.free.splice(i, 0, { off, size: n });
    const next = this.free[i + 1];
    if (next && this.free[i].off + this.free[i].size === next.off) { this.free[i].size += next.size; this.free.splice(i + 1, 1); }
    const prev = this.free[i - 1];
    if (prev && prev.off + prev.size === this.free[i].off) { prev.size += this.free[i].size; this.free.splice(i, 1); }
  }

  /** Raise the capacity to `newCap` (a new free range, merged with a trailing free one). */
  grow(newCap: number): void {
    if (newCap <= this.cap) return;
    this.release(this.cap, newCap - this.cap);
    this.cap = newCap;
  }
}

interface Staged {
  voff: number; verts: Float32Array;
  /** Absent for a colour-only re-stage (`updateColors`): the indices are already on the GPU. */
  ioff: number; idx?: Uint32Array;
}

/** What `updateColors` needs from a mesh added with `recolorable`: its CPU vertex words and which vertex got which reversed copy. */
interface Recolorable {
  voff: number; ioff: number;
  verts: Float32Array;
  baseVerts: number;
  /** True when some triangle is double-sided: `updateColors` then requires `backColors`. */
  hasReversed: boolean;
  /** Per base vertex: the vertex index (mesh-relative) of its reversed copy, or -1. */
  reversedOf: Int32Array;
}

export interface MeshAddOptions {
  /**
   * Keep the mesh's CPU vertex words so `updateColors` can rewrite its colours later (a baked env cell, rebaked when the static light count
   * changes). Costs `VERTEX_BYTES * vertexCount` of CPU memory for the life of the mesh; every other mesh keeps no CPU copy. A recolorable mesh that has
   * reversed copies (double-sided triangles) must be added with `backColors`, and later `updateColors` calls must pass `backColors` too: the copies are lit
   * with -N in retail, and defaulting them to the front's colour would mis-light them without any error.
   */
  recolorable?: boolean;
}

export interface MeshArenaOptions {
  initialVertices?: number;
  initialIndices?: number;
}

export class MeshArena {
  private readonly vAlloc: RangeAllocator;
  private readonly iAlloc: RangeAllocator;
  private readonly meshes = new Map<number, MeshRec>();
  private readonly staged = new Map<number, Staged>();
  private readonly recolorable = new Map<number, Recolorable>();
  private nextId = 1;

  private vbo: WebGLBuffer | null = null;
  private ibo: WebGLBuffer | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  /** Capacity (units) the GL buffers were allocated at. */
  private glVertexCap = 0;
  private glIndexCap = 0;
  private linked = false;

  constructor(private readonly gl: WebGL2RenderingContext, opts: MeshArenaOptions = {}) {
    this.vAlloc = new RangeAllocator(opts.initialVertices ?? 1 << 16);
    this.iAlloc = new RangeAllocator(opts.initialIndices ?? 1 << 18);
  }

  get vertexCapacity(): number { return this.vAlloc.capacity; }
  get indexCapacity(): number { return this.iAlloc.capacity; }
  get meshCount(): number { return this.meshes.size; }
  get freeVertices(): number { return this.vAlloc.freeUnits; }
  get freeIndices(): number { return this.iAlloc.freeUnits; }
  get vertexArray(): WebGLVertexArrayObject | null { return this.vao; }
  get vertexBuffer(): WebGLBuffer | null { return this.vbo; }
  get indexBuffer(): WebGLBuffer | null { return this.ibo; }

  mesh(id: number): MeshRec | undefined { return this.meshes.get(id); }

  add(geom: MeshGeometryInput, resolve: (surfaceId: number) => SurfaceBinding, opts: MeshAddOptions = {}): MeshRec {
    const baseVerts = geom.positions.length / 3;
    const triCount = (geom.indices.length / 3) | 0;
    if (geom.normals.length !== geom.positions.length || geom.uvs.length !== baseVerts * 2) throw new Error('MeshArena.add: attribute arrays disagree');
    if (geom.colors && geom.colors.length !== baseVerts) throw new Error('MeshArena.add: attribute arrays disagree (colors)');
    if (geom.backColors && geom.backColors.length !== baseVerts) throw new Error('MeshArena.add: attribute arrays disagree (backColors)');
    if (geom.surfaceIndices.length < triCount) throw new Error('MeshArena.add: surfaceIndices shorter than the triangle count');

    // Group triangles by surface id, ascending (retail's batch order).
    const bySurface = new Map<number, number[]>();
    for (let t = 0; t < triCount; t++) {
      const s = geom.surfaceIndices[t];
      let list = bySurface.get(s);
      if (!list) { list = []; bySurface.set(s, list); }
      list.push(t);
    }
    const surfaces = Array.from(bySurface.keys()).sort((a, b) => a - b);

    // Everything that can throw runs BEFORE the two allocations: a failed add must not leak vertex or index ranges (the arena
    // never compacts, so a leaked range is lost for good).
    for (let t = 0; t < triCount; t++) {
      for (let k = 0; k < 3; k++) {
        const v = geom.indices[t * 3 + k];
        if (v < 0 || v >= baseVerts) throw new Error(`MeshArena.add: triangle ${t} index ${v} out of range (${baseVerts} vertices)`);
      }
    }
    const bindings = new Map<number, SurfaceBinding>();
    for (const sid of surfaces) bindings.set(sid, resolve(sid));

    // Reversed vertex copies for every vertex a double-sided triangle uses.
    const reversedOf = new Int32Array(baseVerts).fill(-1);
    let added = 0;
    for (let t = 0; t < triCount; t++) {
      if (!geom.doubleSided?.[t]) continue;
      for (let k = 0; k < 3; k++) {
        const v = geom.indices[t * 3 + k];
        if (reversedOf[v] < 0) reversedOf[v] = baseVerts + added++;
      }
    }
    if (opts.recolorable && added > 0 && !geom.backColors) throw new Error('MeshArena.add: a recolorable mesh with double-sided triangles needs backColors (the reversed copies are lit with -N, not with the front colour)');
    const vertexCount = baseVerts + added;
    let indexCount = 0;
    for (let t = 0; t < triCount; t++) indexCount += geom.doubleSided?.[t] ? 6 : 3;

    const vertexBase = this.allocate(this.vAlloc, vertexCount);
    const firstIndex = this.allocate(this.iAlloc, indexCount);

    const verts = new Float32Array(vertexCount * VERTEX_FLOATS);
    const words = new Uint32Array(verts.buffer);
    for (let v = 0; v < baseVerts; v++) {
      const o = v * VERTEX_FLOATS;
      verts[o] = geom.positions[v * 3]; verts[o + 1] = geom.positions[v * 3 + 1]; verts[o + 2] = geom.positions[v * 3 + 2];
      verts[o + 3] = geom.normals[v * 3]; verts[o + 4] = geom.normals[v * 3 + 1]; verts[o + 5] = geom.normals[v * 3 + 2];
      verts[o + 6] = geom.uvs[v * 2]; verts[o + 7] = geom.uvs[v * 2 + 1];
      words[o + VERTEX_COLOR_WORD] = geom.colors ? geom.colors[v] >>> 0 : VERTEX_WHITE;
      const r = reversedOf[v];
      if (r >= 0) {
        const q = r * VERTEX_FLOATS;
        verts[q] = verts[o]; verts[q + 1] = verts[o + 1]; verts[q + 2] = verts[o + 2];
        verts[q + 3] = -verts[o + 3]; verts[q + 4] = -verts[o + 4]; verts[q + 5] = -verts[o + 5];
        verts[q + 6] = verts[o + 6]; verts[q + 7] = verts[o + 7];
        words[q + VERTEX_COLOR_WORD] = geom.colors && geom.backColors ? geom.backColors[v] >>> 0 : words[o + VERTEX_COLOR_WORD];
      }
    }

    const idx = new Uint32Array(indexCount);
    const batches: MeshBatch[] = [];
    let w = 0;
    for (const sid of surfaces) {
      const b = bindings.get(sid)!;
      const start = w;
      for (const t of bySurface.get(sid)!) {
        const a = geom.indices[t * 3], b1 = geom.indices[t * 3 + 1], c = geom.indices[t * 3 + 2];
        idx[w++] = vertexBase + a; idx[w++] = vertexBase + b1; idx[w++] = vertexBase + c;
        if (geom.doubleSided?.[t]) {
          idx[w++] = vertexBase + reversedOf[a]; idx[w++] = vertexBase + reversedOf[c]; idx[w++] = vertexBase + reversedOf[b1];
        }
      }
      const prev = batches[batches.length - 1];
      if (prev && prev.surfaceSlot === b.slot && prev.list === b.list && prev.firstIndex + prev.count === firstIndex + start) prev.count += w - start;
      else batches.push({ surfaceSlot: b.slot, firstIndex: firstIndex + start, count: w - start, list: b.list });
    }

    const rec: MeshRec = { id: this.nextId++, vertexBase, vertexCount, firstIndex, indexCount, batches };
    this.meshes.set(rec.id, rec);
    this.staged.set(rec.id, { voff: vertexBase, verts, ioff: firstIndex, idx });
    if (opts.recolorable) this.recolorable.set(rec.id, { voff: vertexBase, ioff: firstIndex, verts, baseVerts, hasReversed: added > 0, reversedOf });
    return rec;
  }

  remove(id: number): boolean {
    const rec = this.meshes.get(id);
    if (!rec) return false;
    this.meshes.delete(id);
    this.staged.delete(id);
    this.recolorable.delete(id);
    this.vAlloc.release(rec.vertexBase, rec.vertexCount);
    this.iAlloc.release(rec.firstIndex, rec.indexCount);
    return true;
  }

  /**
   * Rewrite the colour words of a mesh added with `recolorable` (one word per BASE vertex, like `MeshGeometryInput.colors`; `backColors` for the reversed
   * copies, REQUIRED when the mesh has any: omitting it would give them the front's colour, which retail does not) and stage the mesh's vertex range for the
   * next `upload()`. No allocation besides the staging entry: the CPU words are edited in place. Returns false for an unknown mesh or one added without
   * `recolorable`; throws on a wrong length or a missing `backColors` (nothing is written then).
   */
  updateColors(id: number, colors: ArrayLike<number>, backColors?: ArrayLike<number>): boolean {
    const r = this.recolorable.get(id);
    if (!r) return false;
    if (colors.length !== r.baseVerts || (backColors && backColors.length !== r.baseVerts)) throw new Error('MeshArena.updateColors: colour array length != the mesh\'s base vertex count');
    if (r.hasReversed && !backColors) throw new Error('MeshArena.updateColors: this mesh has reversed copies of double-sided triangles, so backColors is required');
    const words = new Uint32Array(r.verts.buffer, r.verts.byteOffset, r.verts.length);
    const back = backColors ?? colors; // only reached without reversed copies, where no word reads it
    for (let v = 0; v < r.baseVerts; v++) {
      words[v * VERTEX_FLOATS + VERTEX_COLOR_WORD] = colors[v] >>> 0;
      const q = r.reversedOf[v];
      if (q >= 0) words[q * VERTEX_FLOATS + VERTEX_COLOR_WORD] = back[v] >>> 0;
    }
    if (!this.staged.has(id)) this.staged.set(id, { voff: r.voff, verts: r.verts, ioff: r.ioff });
    return true;
  }

  private allocate(a: RangeAllocator, n: number): number {
    let off = a.alloc(n);
    if (off >= 0) return off;
    let cap = Math.max(a.capacity, 1);
    for (;;) {
      cap *= 2;
      a.grow(cap);
      off = a.alloc(n);
      if (off >= 0) return off;
    }
  }

  /** Upload work the next `upload()` would do: staged ranges, plus one when a GL buffer is missing or must grow. 0 = what the GPU holds is current. */
  get pendingUploads(): number {
    const grow = !this.vbo || !this.ibo || this.glVertexCap !== this.vAlloc.capacity || this.glIndexCap !== this.iAlloc.capacity;
    return this.staged.size + (grow ? 1 : 0);
  }

  /** Create or grow the GL objects and write every staged range. `cache` is told about the calls and the VAO binding. */
  upload(cache: GlStateCache): void {
    const gl = this.gl;
    let relink = !this.linked;
    if (!this.vao) { this.vao = gl.createVertexArray(); cache.note(); }
    const vbytes = this.vAlloc.capacity * VERTEX_BYTES;
    if (!this.vbo || this.glVertexCap !== this.vAlloc.capacity) {
      this.vbo = this.reallocate(this.vbo, this.glVertexCap * VERTEX_BYTES, vbytes, cache, gl.COPY_WRITE_BUFFER);
      this.glVertexCap = this.vAlloc.capacity; relink = true;
    }
    const ibytes = this.iAlloc.capacity * 4;
    const indexWork = !this.ibo || this.glIndexCap !== this.iAlloc.capacity || this.staged.size > 0;
    if (indexWork) cache.bindVertexArray(this.vao); // ELEMENT_ARRAY_BUFFER is VAO state: bind ours before touching it
    if (!this.ibo || this.glIndexCap !== this.iAlloc.capacity) {
      this.ibo = this.reallocate(this.ibo, this.glIndexCap * 4, ibytes, cache, gl.ELEMENT_ARRAY_BUFFER);
      this.glIndexCap = this.iAlloc.capacity; relink = true;
    }

    if (this.staged.size > 0) {
      const all = Array.from(this.staged.values());
      this.flushRanges(all.map((s) => ({ off: s.voff * VERTEX_BYTES, data: new Uint8Array(s.verts.buffer, s.verts.byteOffset, s.verts.byteLength) })), this.vbo!, cache, gl.COPY_WRITE_BUFFER);
      this.flushRanges(all.filter((s) => s.idx).map((s) => ({ off: s.ioff * 4, data: new Uint8Array(s.idx!.buffer, s.idx!.byteOffset, s.idx!.byteLength) })), this.ibo!, cache, gl.ELEMENT_ARRAY_BUFFER);
      this.staged.clear();
    }

    if (relink) {
      cache.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
      for (let a = 0; a < 4; a++) gl.enableVertexAttribArray(a);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, VERTEX_BYTES, 0);
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, VERTEX_BYTES, 12);
      gl.vertexAttribPointer(2, 2, gl.FLOAT, false, VERTEX_BYTES, 24);
      gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, VERTEX_BYTES, 32);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
      cache.note(10);
      this.linked = true;
    }
  }

  private reallocate(old: WebGLBuffer | null, oldBytes: number, newBytes: number, cache: GlStateCache, target: number): WebGLBuffer {
    const gl = this.gl;
    const buf = gl.createBuffer()!;
    gl.bindBuffer(target, buf);
    gl.bufferData(target, newBytes, gl.STATIC_DRAW);
    cache.note(3);
    if (old && oldBytes > 0) {
      gl.bindBuffer(gl.COPY_READ_BUFFER, old);
      gl.copyBufferSubData(gl.COPY_READ_BUFFER, target, 0, 0, oldBytes);
      gl.deleteBuffer(old);
      cache.note(3);
    }
    return buf;
  }

  /** Write `ranges` into `buf`, merging byte-adjacent ones into one bufferSubData each. */
  private flushRanges(ranges: Array<{ off: number; data: Uint8Array }>, buf: WebGLBuffer, cache: GlStateCache, target: number): void {
    if (ranges.length === 0) return;
    const gl = this.gl;
    ranges.sort((a, b) => a.off - b.off);
    gl.bindBuffer(target, buf);
    cache.note();
    let i = 0;
    while (i < ranges.length) {
      let j = i + 1;
      let end = ranges[i].off + ranges[i].data.byteLength;
      while (j < ranges.length && ranges[j].off === end) { end += ranges[j].data.byteLength; j++; }
      if (j === i + 1) gl.bufferSubData(target, ranges[i].off, ranges[i].data);
      else {
        const merged = new Uint8Array(end - ranges[i].off);
        let o = 0;
        for (let k = i; k < j; k++) { merged.set(ranges[k].data, o); o += ranges[k].data.byteLength; }
        gl.bufferSubData(target, ranges[i].off, merged);
      }
      cache.note();
      i = j;
    }
  }

  dispose(): void {
    const gl = this.gl;
    if (this.vbo) gl.deleteBuffer(this.vbo);
    if (this.ibo) gl.deleteBuffer(this.ibo);
    if (this.vao) gl.deleteVertexArray(this.vao);
    this.vbo = this.ibo = null; this.vao = null;
    this.meshes.clear(); this.staged.clear(); this.recolorable.clear();
  }
}
