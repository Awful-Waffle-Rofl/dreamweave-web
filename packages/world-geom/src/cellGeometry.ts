import type { CellStruct } from '@ac/dat-parser/file-types/Environment.js';
import { clampedSurfaceBatches } from './GfxObjMesh.js';

/**
 * The three.js-free part of an EnvCell's geometry build: one expanded vertex buffer (a vertex with N UV sets
 * becomes N entries, matching ACViewer's BuildUVLookup, so a polygon picks its UV set through posUVIndices) and
 * the cell's triangles grouped into surface batches. Both renderers (the three.js `EnvCellRenderer` and
 * `@ac/acgl2`) build cell geometry from this one copy; materials, render bands and BufferGeometry objects stay
 * with the renderer that owns them.
 *
 * Coordinates are cell-local, already in the render axes (AC Z-up -> Y-up: (x, y, z) -> (x, z, y)). The triangle
 * winding is reversed for that handedness flip, so it is the winding both renderers draw with CULLMODE_CW.
 */

/** One surface batch of a cell: the triangles that share a surface, clamp mode and sidedness. */
export interface CellSurfaceBatchData {
  /** The full surface id (0x08......) the batch's polygons resolve to through the cell's surface list. */
  surfaceId: number;
  /** The batch is sampled with CLAMP addressing (no polygon of its surface index is stippled; GfxObjMesh.clampedSurfaceBatches). */
  clampUV: boolean;
  /** The batch's polygons draw both faces (SidesType 1); every other polygon is back-face culled. */
  bothFaces: boolean;
  /** Triangle indices into the shared vertex buffer, three per triangle. */
  indices: number[];
}

export interface CellGeometryData {
  /** 3 floats per buffer vertex. */
  positions: Float32Array;
  /** 3 floats per buffer vertex. */
  normals: Float32Array;
  /** 2 floats per buffer vertex. */
  uvs: Float32Array;
  /** The drawable batches, in first-use order of their (surface, clamp, sidedness) key: the order materials are made and drawn in. */
  batches: CellSurfaceBatchData[];
  /**
   * Boxes (min then max, 6 numbers each, cell-local render axes) of the untextured polygons that are not portals:
   * they draw nothing, so the landscape pass shows through them (the indoor backdrop clip's openings). Null unless
   * the caller named the cell's portal polygons and at least one such polygon exists. Past HOLE_BOX_CAP they merge into one union box.
   */
  holeBoxes: Float32Array | null;
}

/** More hole boxes than this in one cell merge into their union (the backdrop clip's openings stay few). */
export const HOLE_BOX_CAP = 16;

/** One polygon's box (cell-local render coordinates: AC (x, y, z) -> (x, z, y)) appended to `out` as min then max. */
function addHoleBox(out: number[], vertexIndices: readonly number[], vertexMap: ReadonlyMap<number, { origin: { x: number; y: number; z: number } }>): void {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (const vi of vertexIndices) {
    const v = vertexMap.get(vi & 0xFFFF);
    if (!v) continue;
    const x = v.origin.x, y = v.origin.z, z = v.origin.y;
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  if (x0 <= x1) out.push(x0, y0, z0, x1, y1, z1);
}

/** The recorded hole boxes as a Float32Array, merged into one union box past HOLE_BOX_CAP. */
export function finishHoleBoxes(boxes: number[]): Float32Array {
  if (boxes.length / 6 <= HOLE_BOX_CAP) return new Float32Array(boxes);
  const u = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < boxes.length; i += 6) {
    for (let k = 0; k < 3; k++) { u[k] = Math.min(u[k], boxes[i + k]); u[k + 3] = Math.max(u[k + 3], boxes[i + k + 3]); }
  }
  return new Float32Array(u);
}

/**
 * Build a cell's vertex buffer and surface batches from its CellStruct.
 *
 * @param cellStruct the cell's structure (vertices and polygons) from its Environment.
 * @param surfaces the EnvCell's surface list (full 0x08...... ids); a polygon's posSurface indexes it, and an index past its end resolves to surface 0.
 * @param isTextured whether a surface draws at all. A cell's mesh is drawn with DrawMesh @ 0059d4a0's skip-no-texture bool set, so every polygon
 *   whose surface is untextured (`(type & 6) == 0`, see surfaceState.surfaceIsTextured) is dropped from the batches: the portal openings (every
 *   NoPos cell polygon is untextured) and the untextured filler faces. Called at most once per distinct surface id per build.
 * @param portalPolygonIds the cell's portal polygon ids. When given, the untextured polygons that are NOT portals are recorded as `holeBoxes`.
 */
export function buildCellGeometryData(
  cellStruct: CellStruct,
  surfaces: readonly number[],
  isTextured: (surfaceId: number) => boolean,
  portalPolygonIds?: ReadonlySet<number>,
): CellGeometryData {
  const vertexMap = cellStruct.vertexArray.vertices;
  const keys = Array.from(vertexMap.keys()).sort((a, b) => a - b);

  // Build expanded vertex buffer: each vertex with N UVs becomes N entries
  const uvLookup = new Map<string, number>();
  const posArr: number[] = [];
  const normArr: number[] = [];
  const uvArr: number[] = [];

  let bufIdx = 0;
  for (const key of keys) {
    const v = vertexMap.get(key)!;
    const numUVs = Math.max(1, v.uvs.length);

    for (let uvI = 0; uvI < numUVs; uvI++) {
      uvLookup.set(`${key}:${uvI}`, bufIdx);

      // Convert AC Z-up to Y-up: swap Y and Z
      posArr.push(v.origin.x, v.origin.z, v.origin.y);
      normArr.push(v.normal.x, v.normal.z, v.normal.y);

      if (uvI < v.uvs.length) {
        uvArr.push(v.uvs[uvI].u, v.uvs[uvI].v);
      } else {
        uvArr.push(0, 0);
      }

      bufIdx++;
    }
  }

  const positions = new Float32Array(posArr);
  const normals = new Float32Array(normArr);
  const uvs = new Float32Array(uvArr);

  // Group triangles by surface ID for material assignment
  const surfaceGroups = new Map<number, number[]>();
  // A cell's mesh is built by the same D3DPolyRender::ConstructMesh @
  // 0059dfa0 (CEnvCell, decomp :293684): a surface batch with no stippled
  // polygon (portal openings included) samples CLAMP (GfxObjMesh.clampedSurfaceBatches).
  const clamped = clampedSurfaceBatches(cellStruct.polygons.values());

  // RENDER.untextured-skipped-in-buildings-and-cells - RenderDeviceD3D::
  // DrawEnvCell @ 0059f170 draws the cell mesh with DrawMesh @ 0059d4a0's
  // bool set, so every subset whose surface is untextured (`(type & 6) == 0`)
  // is skipped (skipNoTexture = 1 in acclient.exe's .data). That covers the
  // portal openings (every NoPos cell polygon is untextured) and the
  // untextured filler faces (e.g. the pink 0x08000B79 slabs in the 0xB2AA /
  // 0xB3AA Environments 0x0D000444-0x0D00044E).
  const textured = new Map<number, boolean>();
  const isTexturedCached = (surfaceId: number): boolean => {
    let t = textured.get(surfaceId);
    if (t === undefined) {
      t = isTextured(surfaceId);
      textured.set(surfaceId, t);
    }
    return t;
  };

  // DreamWeave perf (indoor backdrop clip, dreamweave/world/backdropClip.ts): the untextured polygons that are NOT portals (the filler faces
  // above) draw nothing, so the landscape pass shows through them; their boxes (cell-local render coordinates, 6 numbers each) are kept for the
  // backdrop clip's openings. Recorded only when the caller names the cell's portal polygons (createCellMesh); past HOLE_BOX_CAP they merge into one.
  const holeBoxes: number[] = [];
  for (const [polyId, poly] of cellStruct.polygons) {
    const verts = poly.vertexIndices;
    if (verts.length < 3) continue;

    // Resolve surface ID from the cell's surface list
    const surfaceId = surfaces[poly.posSurface] ?? 0;
    if (!isTexturedCached(surfaceId)) {
      if (portalPolygonIds && !portalPolygonIds.has(polyId)) addHoleBox(holeBoxes, verts, vertexMap);
      continue;
    }

    // Cell polygons cull like object ones (DrawEnvCell -> DrawMesh ->
    // RenderMeshSubset @ 0059ca10: CULLMODE_CW; only SidesType 1 draws
    // both faces) - keyed surfaceId * 4 + clampUV * 2 + bothFaces.
    const groupKey = surfaceId * 4 + (clamped(poly.posSurface) ? 2 : 0) + (poly.sidesType === 1 ? 1 : 0);
    let triList = surfaceGroups.get(groupKey);
    if (!triList) {
      triList = [];
      surfaceGroups.set(groupKey, triList);
    }

    // Fan triangulation with UV lookup - winding reversed for Y<->Z handedness flip
    let firstBufIdx = -1;
    let lastBufIdx = -1;

    for (let i = 0; i < verts.length; i++) {
      const vertKey = verts[i] & 0xFFFF;
      const uvI = i < poly.posUVIndices.length ? poly.posUVIndices[i] : 0;
      const bi = uvLookup.get(`${vertKey}:${uvI}`) ?? uvLookup.get(`${vertKey}:0`);

      if (bi === undefined) continue;

      if (i === 0) {
        firstBufIdx = bi;
      } else if (i >= 2) {
        triList.push(firstBufIdx, bi, lastBufIdx);
      }
      lastBufIdx = bi;
    }
  }

  const batches: CellSurfaceBatchData[] = [];
  for (const [groupKey, indices] of surfaceGroups) {
    if (indices.length === 0) continue;
    batches.push({
      surfaceId: Math.floor(groupKey / 4),
      clampUV: groupKey % 4 >= 2,
      bothFaces: groupKey % 2 === 1,
      indices,
    });
  }

  return { positions, normals, uvs, batches, holeBoxes: holeBoxes.length > 0 ? finishHoleBoxes(holeBoxes) : null };
}
