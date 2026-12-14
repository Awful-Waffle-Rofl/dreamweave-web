/**
 * @ac/world-geom records/collisionParts (acgl2 C8a): the camera ray's render parts per block, and the static ray grid that finds the ones under a cast.
 * The grid is the old RaycastBroadPhase.StaticRayGrid over plain parts: for any segment it must answer a superset of the parts the segment can hit, in the order
 * the parts were added, and a part it cannot place must be returned for every cast. Three-free.
 */
import { describe, it, expect } from 'vitest';
import { PICK_DOUBLE_SIDE, rayPartDistanceXyz } from '@ac/world-geom/pickGeom.js';
import type { BoomMeshPart } from '@ac/world-geom/cameraBoom.js';
import { COLLISION_BUILDING, COLLISION_CELL, COLLISION_GRID_MAX_CELLS, CollisionPartRecord, collisionGroupKey } from '@ac/world-geom/records/collisionParts.js';

function lcg(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (Math.imul(a, 1664525) + 1013904223) >>> 0; return a / 4294967296; };
}

/** A unit quad (two triangles) in the XY plane scaled by `s`, at (x, y, z). */
function quad(x: number, y: number, z: number, s: number, envCellId = -1): BoomMeshPart {
  return {
    id: 0, positions: new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), indices: new Uint16Array([0, 1, 2, 0, 2, 3]), side: PICK_DOUBLE_SIDE,
    world: [s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, x, y, z, 1], landMesh: envCellId < 0, envCellId,
  };
}

describe('CollisionPartRecord groups', () => {
  it('holds parts by group, replaces and deletes a group, and drops a block whole', () => {
    const rec = new CollisionPartRecord();
    const a = quad(0, 0, 0, 1), b = quad(5, 0, 0, 1), c = quad(9, 0, 0, 1, 0x101);
    rec.setGroup(1, collisionGroupKey(COLLISION_BUILDING, 1), [a, b]);
    rec.setGroup(1, collisionGroupKey(COLLISION_CELL, 1, 0x101), [c]);
    expect(rec.count).toBe(3);
    expect(rec.all()).toEqual([a, b, c]);
    rec.setGroup(1, collisionGroupKey(COLLISION_BUILDING, 1), [b]); // replaced
    expect(rec.all()).toEqual([b, c]);
    rec.setGroup(1, collisionGroupKey(COLLISION_CELL, 1, 0x101), []); // empty = removed
    expect(rec.hasGroup(collisionGroupKey(COLLISION_CELL, 1, 0x101))).toBe(false);
    rec.setGroup(2, collisionGroupKey(COLLISION_BUILDING, 2), [a]);
    rec.deleteBlock(1);
    expect(rec.all()).toEqual([a]);
    rec.clear();
    expect(rec.count).toBe(0);
  });

  it('group keys differ by kind, block and cell', () => {
    const keys = new Set([
      collisionGroupKey(COLLISION_BUILDING, 1), collisionGroupKey(COLLISION_BUILDING, 2), collisionGroupKey(COLLISION_CELL, 1, 0x100),
      collisionGroupKey(COLLISION_CELL, 1, 0x101), collisionGroupKey(COLLISION_CELL, 2, 0x100),
    ]);
    expect(keys.size).toBe(5);
  });
});

describe('CollisionPartRecord.candidates (the static ray grid)', () => {
  it('answers a superset of every part a segment hits, in insertion order, and fewer than all of them for a short cast', () => {
    const rnd = lcg(7);
    const parts: BoomMeshPart[] = [];
    for (let i = 0; i < 300; i++) parts.push(quad(rnd() * 120 - 60, rnd() * 6, rnd() * 120 - 60, 0.5 + rnd() * 3));
    // One part too big for the grid (always returned), one non-finite.
    parts.push(quad(0, 0, 0, 4000));
    const rec = new CollisionPartRecord();
    rec.setGroup(0, 1, parts);
    const out: BoomMeshPart[] = [];
    let shortTotal = 0, hits = 0;
    for (let k = 0; k < 400; k++) {
      const ox = rnd() * 120 - 60, oy = rnd() * 6, oz = rnd() * 120 - 60;
      let dx: number, dy: number, dz: number;
      if (k % 2 === 0) {
        // aimed at a random part's centre, so the casts do meet parts
        const w = parts[Math.floor(rnd() * 300)].world;
        const tx = w[12] - ox, ty = w[13] - oy, tz = w[14] - oz, n = Math.hypot(tx, ty, tz) || 1;
        dx = tx / n; dy = ty / n; dz = tz / n;
      } else {
        const a = rnd() * Math.PI * 2, e = (rnd() - 0.5) * 0.8;
        dx = Math.cos(a) * Math.cos(e); dy = Math.sin(e); dz = Math.sin(a) * Math.cos(e);
      }
      const far = 2 + rnd() * 18 + (k % 2 === 0 ? 25 : 0);
      rec.candidates(ox, oy, oz, dx, dy, dz, far, out);
      const set = new Set(out);
      expect(out.length).toBe(set.size);
      const order = out.map((p) => parts.indexOf(p));
      expect([...order].sort((x, y) => x - y)).toEqual(order);
      shortTotal += out.length;
      for (const p of parts) {
        if (rayPartDistanceXyz(ox, oy, oz, dx, dy, dz, 0, far, p) < Infinity) { hits++; expect(set.has(p)).toBe(true); }
      }
    }
    expect(hits).toBeGreaterThan(60); // the casts do meet parts
    expect(shortTotal / 400).toBeLessThan(parts.length / 2); // and the grid narrows them
    expect(rec.gridCasts).toBe(400);
    expect(rec.linearCasts).toBe(0);
  });

  it('an infinite or very long cast answers every part (the linear pass), and a non-finite part is always a candidate', () => {
    const rec = new CollisionPartRecord();
    const far = quad(1000, 0, 0, 1), bad = quad(NaN, 0, 0, 1), near = quad(0, 0, 0, 1);
    rec.setGroup(0, 1, [far, bad, near]);
    const out: BoomMeshPart[] = [];
    expect(rec.candidates(0, 0, -5, 0, 0, 1, Infinity, out)).toHaveLength(3);
    expect(rec.linearCasts).toBe(1);
    expect(rec.candidates(0, 0, -5, 0, 0, 1, 10 * 16 * COLLISION_GRID_MAX_CELLS, out)).toHaveLength(3);
    const short = rec.candidates(0, 0, -5, 0, 0, 1, 10, out);
    expect(short).toContain(bad);
    expect(short).toContain(near);
    expect(short).not.toContain(far);
  });

  it('follows the groups: a part added or removed is found or gone on the next cast', () => {
    const rec = new CollisionPartRecord();
    const p = quad(0, 0, 0, 1);
    const out: BoomMeshPart[] = [];
    expect(rec.candidates(0, 0, -5, 0, 0, 1, 10, out)).toHaveLength(0);
    rec.setGroup(0, 1, [p]);
    expect(rec.candidates(0, 0, -5, 0, 0, 1, 10, out)).toEqual([p]);
    rec.deleteBlock(0);
    expect(rec.candidates(0, 0, -5, 0, 0, 1, 10, out)).toHaveLength(0);
  });
});
