/**
 * @ac/acgl2 MeshArena: pre-offset indices across several meshes, batch grouping, reversed double-sided copies, growth that
 * preserves contents, free-list reuse, and merged uploads. Reads the bytes the fake context actually received.
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { MeshArena, RangeAllocator, VERTEX_FLOATS, type BatchList, type MeshGeometryInput } from '../packages/acgl2/src/gl/MeshArena.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

function resolve(surfaceId: number): { slot: number; list: BatchList } {
  return { slot: surfaceId + 100, list: surfaceId >= 20 ? 'alpha' : surfaceId >= 10 ? 'clip' : 'opaque' };
}

/** A quad strip of `quads` quads: 4 vertices and 2 triangles each, vertex k = (k, tag, 0), normal +Z, uv (k, tag). */
function strip(quads: number, tag: number, surfaces: number[] = [1], doubleSided = false): MeshGeometryInput {
  const verts = quads * 4;
  const positions = new Float32Array(verts * 3), normals = new Float32Array(verts * 3), uvs = new Float32Array(verts * 2);
  for (let v = 0; v < verts; v++) {
    positions.set([v, tag, 0], v * 3); normals.set([0, 0, 1], v * 3); uvs.set([v, tag], v * 2);
  }
  const indices: number[] = [];
  const surfaceIndices: number[] = [];
  const ds: boolean[] = [];
  for (let q = 0; q < quads; q++) {
    const b = q * 4;
    indices.push(b, b + 1, b + 2, b, b + 2, b + 3);
    const s = surfaces[q % surfaces.length];
    surfaceIndices.push(s, s);
    ds.push(doubleSided, doubleSided);
  }
  return { positions, normals, uvs, indices: new Uint16Array(indices), surfaceIndices, doubleSided: ds };
}

function setup(opts?: { initialVertices?: number; initialIndices?: number }) {
  const fake = createFakeGl();
  const cache = new GlStateCache(fake.gl);
  const arena = new MeshArena(fake.gl, opts);
  return { fake, cache, arena };
}

function vertexFloats(r: ReturnType<typeof setup>, vertex: number): number[] {
  const b = r.fake.bufferBytes(r.arena.vertexBuffer)!;
  return Array.from(new Float32Array(b.buffer, b.byteOffset + vertex * 32, VERTEX_FLOATS));
}

function indexAt(r: ReturnType<typeof setup>, i: number): number {
  const b = r.fake.bufferBytes(r.arena.indexBuffer)!;
  return new Uint32Array(b.buffer, b.byteOffset, b.length / 4)[i];
}

describe('acgl2 RangeAllocator', () => {
  it('first-fit, exact fits, and coalescing free', () => {
    const a = new RangeAllocator(100);
    expect(a.alloc(30)).toBe(0);
    expect(a.alloc(30)).toBe(30);
    expect(a.alloc(30)).toBe(60);
    expect(a.alloc(20)).toBe(-1);
    a.release(30, 30);
    a.release(0, 30);
    expect(a.alloc(60)).toBe(0); // the two released neighbours merged
    a.release(0, 60);
    a.release(60, 30);
    expect(a.freeUnits).toBe(100 - 0);
    expect(a.alloc(100)).toBe(0);
  });

  it('grow merges with a trailing free range', () => {
    const a = new RangeAllocator(10);
    expect(a.alloc(4)).toBe(0);
    a.grow(40);
    expect(a.capacity).toBe(40);
    expect(a.alloc(36)).toBe(4);
  });
});

describe('acgl2 fake context fidelity', () => {
  it('refuses ELEMENT_ARRAY_BUFFER on a buffer that began as a non-element buffer (what Chrome does)', () => {
    const fake = createFakeGl();
    const gl = fake.gl;
    const a = gl.createBuffer(), b = gl.createBuffer();
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, a);
    expect(() => gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, a)).toThrow(/INVALID_OPERATION/);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b);
    gl.bindBuffer(gl.COPY_READ_BUFFER, b);
  });
});

describe('acgl2 MeshArena', () => {
  it('indices are pre-offset by each mesh\'s first vertex, across several meshes', () => {
    const r = setup();
    const a = r.arena.add(strip(2, 1), resolve); // 8 vertices
    const b = r.arena.add(strip(3, 2), resolve); // 12 vertices
    const c = r.arena.add(strip(1, 3), resolve); // 4 vertices
    expect([a.vertexBase, b.vertexBase, c.vertexBase]).toEqual([0, 8, 20]);
    expect([a.firstIndex, b.firstIndex, c.firstIndex]).toEqual([0, 12, 30]);
    r.arena.upload(r.cache);
    // mesh b's first triangle is local (0,1,2) -> absolute (8,9,10)
    expect([0, 1, 2].map((k) => indexAt(r, b.firstIndex + k))).toEqual([8, 9, 10]);
    expect([3, 4, 5].map((k) => indexAt(r, b.firstIndex + k))).toEqual([8, 10, 11]);
    // mesh c: (20,21,22)
    expect([0, 1, 2].map((k) => indexAt(r, c.firstIndex + k))).toEqual([20, 21, 22]);
    // every index of every mesh lies inside that mesh's vertex range
    for (const m of [a, b, c]) {
      for (let k = 0; k < m.indexCount; k++) {
        const v = indexAt(r, m.firstIndex + k);
        expect(v).toBeGreaterThanOrEqual(m.vertexBase);
        expect(v).toBeLessThan(m.vertexBase + m.vertexCount);
      }
    }
  });

  it('writes 32-byte interleaved vertices: position, normal, uv', () => {
    const r = setup();
    r.arena.add(strip(1, 1), resolve);
    const m = r.arena.add(strip(1, 7), resolve);
    r.arena.upload(r.cache);
    expect(vertexFloats(r, m.vertexBase + 2)).toEqual([2, 7, 0, 0, 0, 1, 2, 7]);
  });

  it('batches tile the mesh range in ascending surface order and carry slot and list', () => {
    const r = setup();
    // quads on surfaces 25, 3, 12, 3 : sorted -> 3 (2 quads), 12, 25
    const m = r.arena.add(strip(4, 1, [25, 3, 12, 3]), resolve);
    expect(m.batches.map((b) => [b.surfaceSlot, b.list, b.count])).toEqual([[103, 'opaque', 12], [112, 'clip', 6], [125, 'alpha', 6]]);
    let at = m.firstIndex;
    for (const b of m.batches) { expect(b.firstIndex).toBe(at); at += b.count; }
    expect(at).toBe(m.firstIndex + m.indexCount);
  });

  it('a double-sided triangle is followed by a reversed copy on negated-normal vertices', () => {
    const r = setup();
    const g = strip(1, 1, [1], false);
    g.doubleSided = [true, false];
    const m = r.arena.add(g, resolve);
    // 4 base vertices + reversed copies of the 3 vertices triangle 0 uses
    expect(m.vertexCount).toBe(7);
    expect(m.indexCount).toBe(9);
    r.arena.upload(r.cache);
    const idx = Array.from({ length: 9 }, (_, k) => indexAt(r, m.firstIndex + k));
    // tri 0 (0,1,2), its reverse (a,c,b) on the copies, then tri 1 (0,2,3)
    expect(idx.slice(0, 3)).toEqual([0, 1, 2]);
    expect(idx[3]).toBe(4); expect(idx[4]).toBe(6); expect(idx[5]).toBe(5);
    expect(idx.slice(6)).toEqual([0, 2, 3]);
    // reversed vertices: same position and uv, negated normal
    expect(vertexFloats(r, 4)).toEqual([0, 1, 0, -0, -0, -1, 0, 1]);
    expect(vertexFloats(r, 0).slice(3, 6)).toEqual([0, 0, 1]);
  });

  it('rejects out-of-range indices and mismatched arrays', () => {
    const r = setup();
    const g = strip(1, 1);
    (g.indices as Uint16Array)[2] = 99;
    expect(() => r.arena.add(g, resolve)).toThrow(/out of range/);
    const bad = strip(1, 1);
    bad.normals = new Float32Array(3);
    expect(() => r.arena.add(bad, resolve)).toThrow(/disagree/);
  });

  it('growth by doubling keeps every earlier mesh valid and its bytes intact (GPU-side copy, old buffer freed)', () => {
    const r = setup({ initialVertices: 8, initialIndices: 12 });
    const first = r.arena.add(strip(2, 1), resolve);
    r.arena.upload(r.cache);
    const oldVbo = r.arena.vertexBuffer;
    const before = Array.from({ length: 8 }, (_, v) => vertexFloats(r, v));
    expect(r.arena.vertexCapacity).toBe(8);
    const second = r.arena.add(strip(5, 2), resolve); // needs 20 more vertices: 8 -> 16 -> 32
    expect(r.arena.vertexCapacity).toBe(32);
    expect(r.arena.indexCapacity).toBe(48);
    const calls = r.fake.log.length;
    r.arena.upload(r.cache);
    expect(r.arena.vertexBuffer).not.toBe(oldVbo);
    expect(r.fake.count('copyBufferSubData', calls)).toBe(2);
    expect(r.fake.deleted('buffer')).toContain(oldVbo);
    expect(Array.from({ length: 8 }, (_, v) => vertexFloats(r, v))).toEqual(before);
    expect(first.vertexBase).toBe(0);
    expect(vertexFloats(r, second.vertexBase + 19)).toEqual([19, 2, 0, 0, 0, 1, 19, 2]);
    expect(indexAt(r, first.firstIndex + 5)).toBe(3);
    expect(indexAt(r, second.firstIndex + 1)).toBe(second.vertexBase + 1);
  });

  it('a removed mesh\'s ranges are reused; adjacent frees coalesce for a larger mesh', () => {
    const r = setup({ initialVertices: 64, initialIndices: 128 });
    const a = r.arena.add(strip(2, 1), resolve);
    const b = r.arena.add(strip(2, 2), resolve);
    const c = r.arena.add(strip(2, 3), resolve);
    expect(r.arena.remove(b.id)).toBe(true);
    expect(r.arena.remove(b.id)).toBe(false);
    const d = r.arena.add(strip(1, 4), resolve); // smaller: lands in b's hole
    expect(d.vertexBase).toBe(b.vertexBase);
    expect(d.firstIndex).toBe(b.firstIndex);
    r.arena.remove(a.id);
    r.arena.remove(d.id);
    // a's and d's/b's space are now one free run of 16 vertices at 0: a 4-quad mesh (16 vertices) fits there
    const e = r.arena.add(strip(4, 5), resolve);
    expect(e.vertexBase).toBe(0);
    expect(c.vertexBase).toBe(16);
    expect(r.arena.meshCount).toBe(2);
  });

  it('removing a mesh before its first upload drops its staged bytes (a later reuse is not clobbered)', () => {
    const r = setup({ initialVertices: 16, initialIndices: 32 });
    const a = r.arena.add(strip(1, 1), resolve);
    r.arena.remove(a.id);
    const b = r.arena.add(strip(1, 9), resolve);
    expect(b.vertexBase).toBe(0);
    r.arena.upload(r.cache);
    expect(vertexFloats(r, 0)).toEqual([0, 9, 0, 0, 0, 1, 0, 9]);
  });

  it('upload merges adjacent staged meshes into one bufferSubData per buffer and issues nothing when idle', () => {
    const r = setup();
    r.arena.add(strip(2, 1), resolve);
    r.arena.add(strip(2, 2), resolve);
    r.arena.add(strip(2, 3), resolve);
    r.arena.upload(r.cache);
    expect(r.fake.count('bufferSubData')).toBe(2);
    const from = r.fake.log.length;
    r.arena.upload(r.cache);
    expect(r.fake.log.length).toBe(from);
  });

  it('the VAO is linked once to the 32-byte layout and the cache is told it is bound', () => {
    const r = setup();
    r.arena.add(strip(1, 1), resolve);
    r.arena.upload(r.cache);
    const ptrs = r.fake.log.filter((c) => c.name === 'vertexAttribPointer').map((c) => c.args.slice(0, 6));
    const FLOAT = r.fake.gl.FLOAT;
    expect(ptrs).toEqual([[0, 3, FLOAT, false, 32, 0], [1, 3, FLOAT, false, 32, 12], [2, 2, FLOAT, false, 32, 24]]);
    const from = r.fake.log.length;
    r.cache.bindVertexArray(r.arena.vertexArray);
    expect(r.fake.log.length).toBe(from);
  });
});
