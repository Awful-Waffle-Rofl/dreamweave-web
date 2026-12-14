/**
 * The marker record (packages/world-geom/src/records/markers.ts): the writer API every overlay uses, the version counters the adopter copies by, removal bookkeeping, and
 * that a frame of writing allocates nothing once the lists are warm.
 */
import { describe, expect, it } from 'vitest';
import { BLEND_NORMAL, CULL_NONE, MARKER_QUAD, MarkerRecord } from '@ac/world-geom/records/markers.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const TRI = [0, 0, 0, 1, 0, 0, 0, 1, 0];

describe('MarkerRecord writer API', () => {
  it('allocates distinct positive ids per kind', () => {
    const r = new MarkerRecord();
    const m = [r.allocMeshId(), r.allocMeshId()], t = [r.allocTextureId(), r.allocTextureId()];
    expect(m[0]).toBeGreaterThan(0);
    expect(m[1]).not.toBe(m[0]);
    expect(t[1]).not.toBe(t[0]);
  });

  it('defineMesh keeps the arrays, bumps the version on redefine and touch, refuses unusable data and the quad id', () => {
    const r = new MarkerRecord();
    const id = r.allocMeshId();
    const pos = new Float32Array(TRI);
    expect(r.defineMesh(id, pos, [0, 1, 2], null, [1, 1, 1, 1, 1, 1, 1, 1, 1], true)).toBe(true);
    const d = r.meshDefs[0];
    expect(d.positions).toBe(pos);
    expect(d).toMatchObject({ id, version: 0, pushed: -1, dynamic: true, normals: null });
    expect(r.touchMesh(id)).toBe(true);
    expect(d.version).toBe(1);
    expect(r.defineMesh(id, pos, [0, 1, 2])).toBe(true);
    expect(r.meshDefs).toHaveLength(1);
    expect(d.version).toBe(2);
    expect(r.touchMesh(999)).toBe(false);
    expect(r.defineMesh(MARKER_QUAD, pos, [0, 1, 2])).toBe(false);
    expect(r.defineMesh(id, [], [0, 1, 2])).toBe(false); // unusable data drops the mesh
    expect(r.hasMesh(id)).toBe(false);
    expect(r.defineMesh(id, TRI, [0, 1])).toBe(false); // indices not a multiple of 3
    expect(r.defineMesh(id, TRI, [0, 1, 2], [0, 0, 1])).toBe(false); // too few normals
  });

  it('removing a mesh the target holds queues its id once; one it never got queues nothing; the dense list stays dense', () => {
    const r = new MarkerRecord();
    const a = r.allocMeshId(), b = r.allocMeshId(), c = r.allocMeshId();
    for (const id of [a, b, c]) r.defineMesh(id, TRI, [0, 1, 2]);
    r.meshDefs[1].pushed = 0; // b was copied to the target
    expect(r.removeMesh(b)).toBe(true);
    expect(r.removeMesh(b)).toBe(false);
    expect(r.removeMesh(a)).toBe(true); // never copied
    expect(r.meshDefs.map((d) => d.id)).toEqual([c]);
    expect(r.hasMesh(c)).toBe(true);
    expect(r.drainRemovedMesh()).toBe(b);
    expect(r.drainRemovedMesh()).toBe(-1);
  });

  it('defineTexture bumps the version on redefine and touch, drops a zero-size source, and queues removal like meshes', () => {
    const r = new MarkerRecord();
    const id = r.allocTextureId();
    const canvas = { width: 16, height: 8 };
    expect(r.defineTexture(id, canvas)).toBe(true);
    const d = r.textureDefs[0];
    expect(d).toMatchObject({ id, version: 0, pushed: -1 });
    expect(r.touchTexture(id)).toBe(true);
    expect(d.version).toBe(1);
    expect(r.defineTexture(id, canvas)).toBe(true);
    expect(d.version).toBe(2);
    d.pushed = 2;
    expect(r.defineTexture(id, { width: 0, height: 8 })).toBe(false);
    expect(r.hasTexture(id)).toBe(false);
    expect(r.drainRemovedTexture()).toBe(id);
    expect(r.touchTexture(id)).toBe(false);
  });

  it('invalidate marks every def uncopied and forgets removals owed to the old target', () => {
    const r = new MarkerRecord();
    const m = r.allocMeshId(), t = r.allocTextureId();
    r.defineMesh(m, TRI, [0, 1, 2]); r.defineTexture(t, { width: 2, height: 2 });
    r.meshDefs[0].pushed = 0; r.textureDefs[0].pushed = 0;
    const gone = r.allocMeshId();
    r.defineMesh(gone, TRI, [0, 1, 2]); r.meshDefs[1].pushed = 0; r.removeMesh(gone);
    r.invalidate();
    expect(r.meshDefs[0].pushed).toBe(-1);
    expect(r.textureDefs[0].pushed).toBe(-1);
    expect(r.drainRemovedMesh()).toBe(-1);
  });

  it('next() hands out a reused, reset item; begin() empties the list without freeing the items', () => {
    const r = new MarkerRecord();
    const a = r.next();
    expect(a).toMatchObject({ mesh: MARKER_QUAD, sx: 1, sy: 1, sz: 1, r: 1, a: 1, blend: BLEND_NORMAL, cull: CULL_NONE, tex: -1, far: false, count: 0 });
    a.x = 5; a.far = true; a.tex = 3;
    expect(r.itemCount).toBe(1);
    r.begin();
    expect(r.itemCount).toBe(0);
    const b = r.next();
    expect(b).toBe(a);
    expect(b).toMatchObject({ x: 0, far: false, tex: -1 });
    expect(r.items).toHaveLength(1);
  });

  it('a steady frame of writing (begin, items, a texture touch) allocates nothing', () => {
    const r = new MarkerRecord();
    const mesh = r.allocMeshId(), tex = r.allocTextureId();
    r.defineMesh(mesh, TRI, [0, 1, 2]); r.defineTexture(tex, { width: 4, height: 4 });
    const step = (): void => {
      r.begin();
      for (let i = 0; i < 12; i++) { const it = r.next(); it.mesh = mesh; it.x = i; it.tex = tex; }
      r.touchTexture(tex);
    };
    for (let i = 0; i < 8; i++) step();
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });
});
