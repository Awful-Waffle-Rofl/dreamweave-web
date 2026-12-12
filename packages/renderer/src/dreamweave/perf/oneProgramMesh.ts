/**
 * DreamWeave perf (candidate 3, `?oneprog=`): one shader program for an object part's opaque sub-meshes.
 *
 * ModelRenderer.createMesh makes one sub-mesh per (surface, clamp, sidedness), and a SidesType 1 polygon's sub-mesh
 * is THREE.DoubleSide while the rest are FrontSide. three compiles `side` into the program (DOUBLE_SIDED / FLIP_SIDED
 * defines, WebGLPrograms.getParameters), so a body that alternates one-sided and double-sided surfaces switches
 * program, and the GL cull state, between its own sub-meshes.
 *
 * Retail never draws such a polygon double-sided: D3DPolyRender::ConstructMesh @ 0059dfa0 gives it a second, reversed
 * copy with negated normals, both culled CW (RENDER.sidestype1-backface-lighting, RetailLighting.ts GLSL_BACK_LIGHT).
 * This planner does the same on the CPU for an OPAQUE double-sided sub-mesh: each of its triangles is followed by a
 * reversed copy on negated-normal vertices, and the sub-mesh draws FrontSide. The back face then takes the light of
 * -N from the vertex stage (the sum the DoubleSide program computed in its "back" varying) and three's fragment
 * normal is -N by construction instead of by the `gl_FrontFacing` flip, so the pixels are those of the DoubleSide
 * path (up to the last-bit rounding of interpolating a reversed vertex order, which no probe here can measure).
 *
 * Order: three sorts opaque draws by renderOrder, then material id, and an object's materials are created in
 * `surfaceGroups` order, so that order is the draw order of its sub-meshes (coplanar layers rely on it, and the
 * material-share doc in MaterialFactory.getMaterial). That holds only while every getMaterial call returns a FRESH
 * material (the override path: a texture or palette override makes one per call). With no override, materials come
 * from the shared cache and their ids follow creation history across every object built so far, so new ids and a
 * merge reorder coplanar layers (measured: 17 of 160 real Setups from a cold factory, 32 warm, 0 on the override
 * path). The planner therefore plans only when `uniqueMaterials` is true; an un-overridden part keeps its old
 * sub-meshes. On the override path the plan keeps the order:
 *  - a converted sub-mesh keeps its place, and its own material (the `split` variant, so a cached material is not
 *    shared with the one-sided group of the same surface);
 *  - the reversed copy of a triangle sits immediately after it, so a tie between the copy and another triangle is
 *    won by the same triangle as before (only one of the pair is ever rasterized);
 *  - a converted sub-mesh merges into the sub-mesh just before it in that order only when that one has the same
 *    surface and clamp (one material then draws both, in the order they were drawn in). Anything between two
 *    sub-meshes of one surface stops the merge.
 *
 * Not touched: a surface that blends or alpha-tests (a part fade or a clip-list draw has its own pass and order), an
 * unreadable surface, a GfxObj whose SidesType 2 batches are render-ordered, and a GfxObj that would pass 65535
 * vertices (the index buffer is 16-bit): each keeps the old sub-meshes.
 */
import type { GfxObjGeometry } from '../../models/GfxObjMesh.js';
import { MAX_INDEXED_VERTICES, attachReversed, buildReversedVertices, type ReversedVertices } from '@ac/world-geom/reversedVertices.js';

// The reversed-vertex builder is three-free and lives in @ac/world-geom (shared with the acgl2 renderer); these
// names stay importable from here.
export { MAX_INDEXED_VERTICES, attachReversed, buildReversedVertices };
export type { ReversedVertices };

/** One sub-mesh of a plan. */
export interface SubMeshPlan {
  surfaceId: number;
  clampUV: boolean;
  /** The material is THREE.FrontSide (true for every converted and every one-sided sub-mesh). */
  frontSide: boolean;
  /** A converted double-sided sub-mesh that kept its own material (MaterialFactory.getMaterial's split variant). */
  split: boolean;
  /** Triangle vertex indices, in draw order (reversed copies interleaved); into the reversed arrays when `reversed`. */
  indices: number[];
  /** The sub-mesh reads the arrays that carry the reversed copies. */
  reversed: boolean;
  /** Its lowest surface index (retail's batch order; the renderOrder step of a batch-ordered GfxObj). */
  batch: number;
  /** The sub-mesh holds one or more converted double-sided groups. */
  converted: boolean;
}

/** The plan for one GfxObj: sub-meshes in draw order and the arrays the reversed ones read. */
export interface OneProgramPlan {
  subMeshes: SubMeshPlan[];
  vertices: ReversedVertices;
}

interface Group {
  surfaceId: number;
  clampUV: boolean;
  both: boolean;
  tris: number[];
  batch: number;
}

/**
 * Plan a GfxObj's sub-meshes for one program, or null when nothing converts (the caller then builds the old
 * sub-meshes, which are identical to the plan's would-be output).
 *
 * @param surfaces   the GfxObj's surface table (triangle `surfaceIndices` index it)
 * @param isOpaque   the surface draws opaque, un-blended and un-tested (an unreadable surface is not)
 * @param reversed   buildReversedVertices(geom) / attachReversed(geom)
 * @param uniqueMaterials  every getMaterial call of this build returns a fresh material (texture or palette overrides
 *                   present). False plans nothing: see the order paragraph above.
 */
export function planOneProgram(
  geom: GfxObjGeometry,
  surfaces: ArrayLike<number>,
  isOpaque: (surfaceId: number) => boolean,
  reversed: ReversedVertices | null,
  uniqueMaterials: boolean,
): OneProgramPlan | null {
  if (!uniqueMaterials || !reversed || geom.batchOrdered) return null;
  const groups = new Map<number, Group>();
  const triCount = geom.surfaceIndices.length;
  for (let tri = 0; tri < triCount; tri++) {
    const surfIdx = geom.surfaceIndices[tri];
    const surfaceId = surfaces[surfIdx] ?? 0;
    const both = geom.doubleSided[tri];
    const clampUV = geom.clampUV[tri];
    // The legacy key (ModelRenderer.createMesh): surfaceId * 4 + clamp * 2 + doubleSided.
    const key = surfaceId * 4 + (clampUV ? 2 : 0) + (both ? 1 : 0);
    let g = groups.get(key);
    if (!g) {
      g = { surfaceId, clampUV, both, tris: [], batch: surfIdx };
      groups.set(key, g);
    } else if (surfIdx < g.batch) g.batch = surfIdx;
    g.tris.push(tri);
  }
  const opaque = new Map<number, boolean>();
  const opaqueOf = (id: number): boolean => {
    let o = opaque.get(id);
    if (o === undefined) { o = isOpaque(id); opaque.set(id, o); }
    return o;
  };

  const out: SubMeshPlan[] = [];
  let any = false;
  let prev: SubMeshPlan | null = null;
  for (const g of groups.values()) {
    const convert = g.both && opaqueOf(g.surfaceId);
    const indices: number[] = [];
    for (const tri of g.tris) {
      const a = geom.indices[tri * 3], b = geom.indices[tri * 3 + 1], c = geom.indices[tri * 3 + 2];
      indices.push(a, b, c);
      // The reversed copy right after its triangle: reversed winding, negated normals.
      if (convert) indices.push(reversed.reversedOf[a], reversed.reversedOf[c], reversed.reversedOf[b]);
    }
    const mergeable = prev !== null && prev.surfaceId === g.surfaceId && prev.clampUV === g.clampUV && prev.frontSide
      && (convert || prev.converted) && !(g.both && !convert);
    if (mergeable && prev) {
      for (const i of indices) prev.indices.push(i);
      prev.reversed ||= convert;
      prev.converted ||= convert;
      prev.split = false;
      if (g.batch < prev.batch) prev.batch = g.batch;
      any = true;
      continue;
    }
    const plan: SubMeshPlan = {
      surfaceId: g.surfaceId, clampUV: g.clampUV, frontSide: !g.both || convert, split: convert,
      indices, reversed: convert, batch: g.batch, converted: convert,
    };
    if (convert) any = true;
    out.push(plan);
    prev = plan;
  }
  return any ? { subMeshes: out, vertices: reversed } : null;
}
