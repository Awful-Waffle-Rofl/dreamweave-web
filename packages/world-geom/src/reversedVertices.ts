/**
 * The reversed (negated-normal) vertex copies a double-sided GfxObj triangle needs: the three-free half of the
 * DreamWeave one-program build (the renderer's sub-mesh planner, dreamweave/perf/oneProgramMesh.ts, retired with the three build; it read
 * them). Retail never draws a SidesType 1 polygon double-sided: D3DPolyRender::ConstructMesh @ 0059dfa0 gives it a
 * second, reversed copy with negated normals, both culled CW; a renderer without a double-sided cull mode (the
 * acgl2 one) builds the same copy from these arrays.
 */
import type { GfxObjGeometry } from './GfxObjMesh.js';

/** The largest vertex index a 16-bit index buffer can name, plus one. */
export const MAX_INDEXED_VERTICES = 65536;

/**
 * A GfxObj's vertex arrays plus a reversed (negated-normal) copy of every vertex a double-sided triangle uses. The
 * arrays hold the base vertices first, so a sub-mesh without reversed copies can read either.
 */
export interface ReversedVertices {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  /** Per base vertex: the index of its reversed copy, or -1 when no double-sided triangle uses it. */
  reversedOf: Int32Array;
  /** Vertices before the reversed copies begin. */
  baseCount: number;
  /** Reversed copies appended. */
  addedCount: number;
}

/**
 * The vertex arrays with the reversed copies appended, or null when the GfxObj has no double-sided triangle or the
 * result would not fit a 16-bit index. Depends on the geometry alone (not on which surfaces are opaque). Pure: it
 * builds new arrays and leaves `geom` alone (attachReversed is the caching form).
 */
export function buildReversedVertices(geom: GfxObjGeometry): ReversedVertices | null {
  const baseCount = geom.positions.length / 3;
  const reversedOf = new Int32Array(baseCount).fill(-1);
  let added = 0;
  const tris = geom.doubleSided.length;
  for (let t = 0; t < tris; t++) {
    if (!geom.doubleSided[t]) continue;
    for (let k = 0; k < 3; k++) {
      const v = geom.indices[t * 3 + k];
      if (reversedOf[v] < 0) reversedOf[v] = baseCount + added++;
    }
  }
  if (added === 0 || baseCount + added > MAX_INDEXED_VERTICES) return null;
  const positions = new Float32Array((baseCount + added) * 3);
  const normals = new Float32Array((baseCount + added) * 3);
  const uvs = new Float32Array((baseCount + added) * 2);
  positions.set(geom.positions);
  normals.set(geom.normals);
  uvs.set(geom.uvs);
  for (let v = 0; v < baseCount; v++) {
    const r = reversedOf[v];
    if (r < 0) continue;
    positions[r * 3] = geom.positions[v * 3];
    positions[r * 3 + 1] = geom.positions[v * 3 + 1];
    positions[r * 3 + 2] = geom.positions[v * 3 + 2];
    normals[r * 3] = -geom.normals[v * 3];
    normals[r * 3 + 1] = -geom.normals[v * 3 + 1];
    normals[r * 3 + 2] = -geom.normals[v * 3 + 2];
    uvs[r * 2] = geom.uvs[v * 2];
    uvs[r * 2 + 1] = geom.uvs[v * 2 + 1];
  }
  return { positions, normals, uvs, reversedOf, baseCount, addedCount: added };
}

/**
 * `geom`'s reversed vertices, built once and kept ON the geometry (`geom.reversed`), so the geometry cache's one
 * eviction drops both. The geometry's own arrays become views of the extended ones (their base vertices are the
 * same floats), so no second copy of the base vertices is held, and a switch-off build reads identical data.
 */
export function attachReversed(geom: GfxObjGeometry): ReversedVertices | null {
  if (geom.reversed !== undefined) return geom.reversed;
  const r = buildReversedVertices(geom);
  if (r) {
    geom.positions = r.positions.subarray(0, r.baseCount * 3);
    geom.normals = r.normals.subarray(0, r.baseCount * 3);
    geom.uvs = r.uvs.subarray(0, r.baseCount * 2);
  }
  geom.reversed = r;
  return r;
}
