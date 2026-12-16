/**
 * @ac/acgl2 MeshArena: pre-offset indices across several meshes, batch grouping, reversed double-sided copies, growth that
 * preserves contents, free-list reuse, and merged uploads. Reads the bytes the fake context actually received.
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { MeshArena, RangeAllocator, VERTEX_BYTES, VERTEX_COLOR_WORD, VERTEX_FLOATS, VERTEX_WHITE, packVertexColor, type BatchList, type MeshGeometryInput } from '../packages/acgl2/src/gl/MeshArena.js';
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
  return Array.from(new Float32Array(b.buffer, b.byteOffset + vertex * VERTEX_BYTES, VERTEX_FLOATS - 1));
}

/** The packed colour word of a vertex, read from the bytes the fake context received. */
function vertexColorWord(r: ReturnType<typeof setup>, vertex: number): number {
  const b = r.fake.bufferBytes(r.arena.vertexBuffer)!;
  return new Uint32Array(b.buffer, b.byteOffset + vertex * VERTEX_BYTES, VERTEX_FLOATS)[VERTEX_COLOR_WORD];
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

describe('acgl2 fake context: draw and uniform rules a real driver enforces', () => {
  const prog = (fake: ReturnType<typeof createFakeGl>, vs: string, fs: string) => {
    const gl = fake.gl;
    const v = gl.createShader(gl.VERTEX_SHADER)!, f = gl.createShader(gl.FRAGMENT_SHADER)!, p = gl.createProgram()!;
    gl.shaderSource(v, vs); gl.shaderSource(f, fs); gl.attachShader(p, v); gl.attachShader(p, f);
    return p;
  };

  it('the element-array binding is per VAO: indices uploaded with the wrong VAO bound leave the right one empty', () => {
    const fake = createFakeGl();
    const gl = fake.gl;
    const a = gl.createVertexArray(), b = gl.createVertexArray();
    gl.bindVertexArray(a);
    const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, 64, gl.STATIC_DRAW);
    const p = prog(fake, 'void main(){}', 'void main(){}');
    gl.useProgram(p);
    gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_INT, 0); // VAO a has it
    gl.bindVertexArray(b);
    expect(() => gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_INT, 0)).toThrow(/no ELEMENT_ARRAY_BUFFER bound in the current VAO/);
    gl.bindVertexArray(a);
    gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_INT, 0);
  });

  it('refuses a misaligned offset, a read past the buffer end, a missing program and the wrong index type', () => {
    const fake = createFakeGl();
    const gl = fake.gl;
    gl.bindVertexArray(gl.createVertexArray());
    const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, 64, gl.STATIC_DRAW);
    expect(() => gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_INT, 0)).toThrow(/no current program/);
    gl.useProgram(prog(fake, 'void main(){}', 'void main(){}'));
    expect(() => gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_INT, 2)).toThrow(/multiple of the index size/);
    expect(() => gl.drawElements(gl.TRIANGLES, 16, gl.UNSIGNED_INT, 4)).toThrow(/64-byte element buffer/);
    expect(() => gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 0)).toThrow(/UNSIGNED_INT/);
    expect(() => gl.drawElementsInstanced(gl.TRIANGLES, 3, gl.UNSIGNED_INT, 3, 2)).toThrow(/multiple/);
    gl.drawElements(gl.TRIANGLES, 15, gl.UNSIGNED_INT, 4); // exactly to the end
  });

  it('getUniformLocation is null for a name the program does not declare AND use (the optimiser drops it), live otherwise', () => {
    const fake = createFakeGl();
    const gl = fake.gl;
    const p = prog(fake,
      'uniform ivec2 u_draw;\nuniform ivec2 u_unused;\nlayout(std140) uniform Frame { vec4 u_inBlock; };\nvoid main(){ gl_Position = vec4(float(u_draw.x), u_inBlock.x, 0.0, 1.0); }',
      'precision highp float;\nuniform highp sampler2D u_tex;\nout vec4 o;\nvoid main(){ o = texture(u_tex, vec2(0.0)); }');
    expect(gl.getUniformLocation(p, 'u_draw')).not.toBeNull();
    expect(gl.getUniformLocation(p, 'u_tex')).not.toBeNull();
    expect(gl.getUniformLocation(p, 'u_unused')).toBeNull(); // declared, never read
    expect(gl.getUniformLocation(p, 'u_pass')).toBeNull(); // not declared
    expect(gl.getUniformLocation(p, 'u_inBlock')).toBeNull(); // block members are not uniform locations
  });

  it('a uniform write with another program\'s location throws; null is a no-op', () => {
    const fake = createFakeGl();
    const gl = fake.gl;
    const src = 'uniform int u_pass;\nvoid main(){ gl_Position = vec4(float(u_pass)); }';
    const p1 = prog(fake, src, 'void main(){}'), p2 = prog(fake, src, 'void main(){}');
    const l1 = gl.getUniformLocation(p1, 'u_pass');
    gl.useProgram(p2);
    expect(() => gl.uniform1i(l1, 1)).toThrow(/another program/);
    gl.uniform1i(null, 1);
    gl.useProgram(p1);
    gl.uniform1i(l1, 1);
  });

  it('texSubImage3D with FLIP_Y or PREMULTIPLY set throws; uploads record the pixel store in force', () => {
    const fake = createFakeGl();
    const gl = fake.gl;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, gl.createTexture());
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 4, 4, 2);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    expect(() => gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 4, 4, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(64))).toThrow(/UNPACK_FLIP_Y/);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 4, 4, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(64));
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.FLOAT, new Float32Array(4));
    expect(fake.textures.at(-1)!.uploads[0].flipY).toBe(true);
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

  it('writes 36-byte interleaved vertices: position, normal, uv, then the RGBA8 colour word (white when the geometry gives none)', () => {
    const r = setup();
    expect(VERTEX_BYTES).toBe(36);
    expect(VERTEX_FLOATS * 4).toBe(VERTEX_BYTES);
    r.arena.add(strip(1, 1), resolve);
    const m = r.arena.add(strip(1, 7), resolve);
    r.arena.upload(r.cache);
    expect(vertexFloats(r, m.vertexBase + 2)).toEqual([2, 7, 0, 0, 0, 1, 2, 7]);
    // objects and terrain pass no colours: every vertex of both meshes is opaque white, and the stride really is 36 (vertex 4 starts at byte 144)
    for (let v = 0; v < 8; v++) expect(vertexColorWord(r, v), `vertex ${v}`).toBe(VERTEX_WHITE);
    expect(r.fake.bufferBytes(r.arena.vertexBuffer)![4 * 36 + 32]).toBe(255);
  });

  it('a colour attribute lands in the ninth word of its own vertex, byte order R G B A, and the double-sided reversed copy keeps it', () => {
    const r = setup();
    const g = strip(1, 1, [1], false);
    g.colors = [packVertexColor(10, 20, 30, 40), packVertexColor(50, 60, 70, 80), packVertexColor(90, 100, 110, 120), packVertexColor(130, 140, 150, 160)];
    g.doubleSided = [true, false];
    const m = r.arena.add(g, resolve);
    r.arena.upload(r.cache);
    const bytes = r.fake.bufferBytes(r.arena.vertexBuffer)!;
    for (let v = 0; v < 4; v++) expect(Array.from(bytes.subarray((m.vertexBase + v) * 36 + 32, (m.vertexBase + v) * 36 + 36)), `vertex ${v}`).toEqual([10 + 40 * v, 20 + 40 * v, 30 + 40 * v, 40 + 40 * v]);
    // triangle 0 is double sided: its three vertices (0, 1, 2) have reversed copies at 4, 5, 6 with the same colour and a negated normal
    for (let v = 0; v < 3; v++) {
      expect(vertexColorWord(r, m.vertexBase + 4 + v)).toBe(vertexColorWord(r, m.vertexBase + v));
      expect(vertexFloats(r, m.vertexBase + 4 + v).slice(3, 6).map((x) => (x === 0 ? 0 : x))).toEqual([0, 0, -1]); // -0 is a zero
    }
    expect(packVertexColor(1, 2, 3, 4)).toBe(0x04030201);
    expect(packVertexColor(255, 255, 255)).toBe(VERTEX_WHITE);
  });

  it('a colours array that does not match the vertex count is refused and leaks no range', () => {
    const r = setup({ initialVertices: 16, initialIndices: 32 });
    const g = strip(1, 1);
    g.colors = [1, 2, 3];
    expect(() => r.arena.add(g, resolve)).toThrow(/colors/);
    expect(r.arena.freeVertices).toBe(16);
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

  it('a failed add frees nothing it did not take: a bad index or a throwing resolve leaves both free lists untouched', () => {
    const r = setup({ initialVertices: 64, initialIndices: 96 });
    const freeV = r.arena.freeVertices, freeI = r.arena.freeIndices;
    const badIndex = strip(2, 1);
    (badIndex.indices as Uint16Array)[7] = 77; // second triangle of the second quad, not a double-sided one
    expect(() => r.arena.add(badIndex, resolve)).toThrow(/out of range/);
    expect([r.arena.freeVertices, r.arena.freeIndices]).toEqual([freeV, freeI]);
    expect(() => r.arena.add(strip(2, 1, [1, 2]), (sid) => { if (sid === 2) throw new Error('unknown surface'); return resolve(sid); })).toThrow(/unknown surface/);
    expect([r.arena.freeVertices, r.arena.freeIndices]).toEqual([freeV, freeI]);
    expect(r.arena.meshCount).toBe(0);
    // double-sided meshes too
    const ds = strip(1, 1, [1], true);
    (ds.indices as Uint16Array)[1] = 500;
    expect(() => r.arena.add(ds, resolve)).toThrow(/out of range/);
    expect([r.arena.freeVertices, r.arena.freeIndices]).toEqual([freeV, freeI]);
    // and the arena still works afterwards, from offset 0
    expect(r.arena.add(strip(1, 1), resolve).vertexBase).toBe(0);
  });

  it('uploaded indices are bound to the arena VAO (not whichever VAO was current), and a draw through it passes the fake\'s checks', () => {
    const r = setup();
    const rec = r.arena.add(strip(2, 1), resolve);
    r.cache.bindVertexArray(null);
    r.arena.upload(r.cache);
    const gl = r.fake.gl;
    gl.useProgram(gl.createProgram());
    gl.bindVertexArray(r.arena.vertexArray);
    gl.drawElements(gl.TRIANGLES, rec.batches[0].count, gl.UNSIGNED_INT, rec.batches[0].firstIndex * 4);
    gl.bindVertexArray(null);
    expect(() => gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_INT, 0)).toThrow(/no ELEMENT_ARRAY_BUFFER/);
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

  it('the VAO is linked once to the 36-byte layout, attribute 3 the normalised RGBA8 colour and the cache is told it is bound', () => {
    const r = setup();
    r.arena.add(strip(1, 1), resolve);
    r.arena.upload(r.cache);
    const ptrs = r.fake.log.filter((c) => c.name === 'vertexAttribPointer').map((c) => c.args.slice(0, 6));
    const FLOAT = r.fake.gl.FLOAT;
    expect(ptrs).toEqual([[0, 3, FLOAT, false, 36, 0], [1, 3, FLOAT, false, 36, 12], [2, 2, FLOAT, false, 36, 24], [3, 4, r.fake.gl.UNSIGNED_BYTE, true, 36, 32]]);
    expect(r.fake.log.filter((c) => c.name === 'enableVertexAttribArray').map((c) => c.args[0])).toEqual([0, 1, 2, 3]);
    const from = r.fake.log.length;
    r.cache.bindVertexArray(r.arena.vertexArray);
    expect(r.fake.log.length).toBe(from);
  });
});

describe('acgl2 MeshArena: back colours and recolouring (A2.3)', () => {
  const C = (n: number): number => packVertexColor(n, n, n);

  it('backColors colours the reversed copy of a double-sided triangle, per base vertex, and the front keeps colors', () => {
    const r = setup();
    const g = strip(1, 1, [1], false);
    g.doubleSided = [true, false];
    g.colors = [C(10), C(20), C(30), C(40)];
    g.backColors = [C(110), C(120), C(130), C(140)];
    const m = r.arena.add(g, resolve);
    r.arena.upload(r.cache);
    // triangle 0 uses vertices 0, 1, 2: their copies are 4, 5, 6
    for (let v = 0; v < 4; v++) expect(vertexColorWord(r, m.vertexBase + v)).toBe(C(10 * (v + 1)));
    for (let v = 0; v < 3; v++) expect(vertexColorWord(r, m.vertexBase + 4 + v), `copy of ${v}`).toBe(C(110 + 10 * v));
  });

  it('backColors without colors is ignored, a wrong length is refused without leaking a range', () => {
    const r = setup({ initialVertices: 16, initialIndices: 32 });
    const g = strip(1, 1, [1], false);
    g.doubleSided = [true, false];
    g.backColors = [C(1), C(2), C(3), C(4)];
    const m = r.arena.add(g, resolve);
    r.arena.upload(r.cache);
    for (let v = 0; v < 7; v++) expect(vertexColorWord(r, m.vertexBase + v)).toBe(VERTEX_WHITE);
    const bad = strip(1, 1);
    bad.colors = [C(1), C(2), C(3), C(4)];
    bad.backColors = [C(1)];
    const free = r.arena.freeVertices;
    expect(() => r.arena.add(bad, resolve)).toThrow(/backColors/);
    expect(r.arena.freeVertices).toBe(free);
  });

  it('updateColors rewrites a recolorable mesh in place: front and reversed words change, positions / normals / uvs and the indices do not, only the vertex range is re-sent', () => {
    const r = setup();
    const other = r.arena.add(strip(1, 5), resolve);
    const g = strip(1, 1, [1], false);
    g.doubleSided = [true, false];
    g.colors = [C(10), C(20), C(30), C(40)];
    g.backColors = [C(11), C(21), C(31), C(41)];
    const m = r.arena.add(g, resolve, { recolorable: true });
    r.arena.upload(r.cache);
    const before = Array.from(r.fake.bufferBytes(r.arena.vertexBuffer)!);
    const idxBefore = Array.from(r.fake.bufferBytes(r.arena.indexBuffer)!);
    const calls = r.fake.log.length;
    expect(r.arena.updateColors(m.id, [C(1), C(2), C(3), C(4)], [C(101), C(102), C(103), C(104)])).toBe(true);
    r.arena.upload(r.cache);
    for (let v = 0; v < 4; v++) expect(vertexColorWord(r, m.vertexBase + v)).toBe(C(v + 1));
    for (let v = 0; v < 3; v++) expect(vertexColorWord(r, m.vertexBase + 4 + v)).toBe(C(101 + v));
    // every byte outside the recoloured vertices' colour words is unchanged (the other mesh, the geometry, the indices)
    const after = Array.from(r.fake.bufferBytes(r.arena.vertexBuffer)!);
    for (let i = 0; i < before.length; i++) {
      const v = Math.floor(i / 36), inMesh = v >= m.vertexBase && v < m.vertexBase + m.vertexCount, inColor = i % 36 >= 32;
      if (!(inMesh && inColor)) expect(after[i], `byte ${i}`).toBe(before[i]);
    }
    expect(Array.from(r.fake.bufferBytes(r.arena.indexBuffer)!)).toEqual(idxBefore);
    expect(r.fake.log.slice(calls).filter((c) => c.name === 'bufferSubData')).toHaveLength(1); // one vertex write, no index write
    expect(other.vertexBase).toBe(0);
  }, 120_000);

  it('a recolorable mesh with reversed copies needs backColors: add and updateColors refuse without them (a missing back bake must not silently light the copies with the front colour), leaking and writing nothing', () => {
    const r = setup({ initialVertices: 16, initialIndices: 32 });
    const g = strip(1, 1, [1], false);
    g.doubleSided = [true, false];
    g.colors = [C(1), C(2), C(3), C(4)];
    const free = r.arena.freeVertices, freeI = r.arena.freeIndices;
    expect(() => r.arena.add(g, resolve, { recolorable: true })).toThrow(/needs backColors/);
    expect(r.arena.freeVertices).toBe(free);
    expect(r.arena.freeIndices).toBe(freeI);
    // not recolorable: unchanged behaviour, the copies keep the front colour
    const plainDs = r.arena.add(g, resolve);
    r.arena.upload(r.cache);
    for (let v = 0; v < 3; v++) expect(vertexColorWord(r, plainDs.vertexBase + 4 + v)).toBe(C(v + 1));
    g.backColors = [C(11), C(12), C(13), C(14)];
    const m = r.arena.add(g, resolve, { recolorable: true });
    r.arena.upload(r.cache);
    expect(() => r.arena.updateColors(m.id, [C(7), C(8), C(9), C(10)])).toThrow(/backColors is required/);
    r.arena.upload(r.cache);
    for (let v = 0; v < 4; v++) expect(vertexColorWord(r, m.vertexBase + v)).toBe(C(v + 1));
    for (let v = 0; v < 3; v++) expect(vertexColorWord(r, m.vertexBase + 4 + v)).toBe(C(11 + v));
  });

  it('updateColors: an unknown or non-recolorable mesh returns false; a wrong length throws and writes nothing; a mesh with no reversed copies needs no backColors', () => {
    const r = setup();
    const plain = r.arena.add(strip(1, 2), resolve);
    const m = r.arena.add(strip(1, 1), resolve, { recolorable: true });
    r.arena.upload(r.cache);
    expect(r.arena.updateColors(plain.id, [C(1), C(2), C(3), C(4)])).toBe(false);
    expect(r.arena.updateColors(9999, [])).toBe(false);
    expect(() => r.arena.updateColors(m.id, [C(1)])).toThrow(/length/);
    expect(() => r.arena.updateColors(m.id, [C(1), C(2), C(3), C(4)], [C(1)])).toThrow(/length/);
    r.arena.upload(r.cache);
    for (let v = 0; v < 4; v++) expect(vertexColorWord(r, m.vertexBase + v)).toBe(VERTEX_WHITE);
    expect(r.arena.updateColors(m.id, [C(7), C(8), C(9), C(10)])).toBe(true);
    r.arena.upload(r.cache);
    for (let v = 0; v < 4; v++) expect(vertexColorWord(r, m.vertexBase + v)).toBe(C(7 + v));
  });

  it('updateColors before the first upload edits the staged words (nothing is sent twice), and after remove it returns false', () => {
    const r = setup();
    const g = strip(1, 1);
    g.colors = [C(1), C(2), C(3), C(4)];
    const m = r.arena.add(g, resolve, { recolorable: true });
    expect(r.arena.updateColors(m.id, [C(9), C(8), C(7), C(6)])).toBe(true);
    r.arena.upload(r.cache);
    for (let v = 0; v < 4; v++) expect(vertexColorWord(r, m.vertexBase + v)).toBe(C(9 - v));
    expect(r.arena.remove(m.id)).toBe(true);
    expect(r.arena.updateColors(m.id, [C(1), C(2), C(3), C(4)])).toBe(false);
  });
});
