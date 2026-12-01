/**
 * The crease-angle smoothing tools/gfx-smooth-survey.ts measures (a diagnostic only: the owner's Phase 5 gate
 * verdict ships per-pixel lighting on the retail normals and no smoothing, so nothing in the client imports this).
 * A pure function: it never writes `positions`, `normals` or `indices`.
 *
 * - Buffer vertices are grouped by position quantized to 1e-4 m.
 * - Each triangle's face normal is oriented to agree with the sum of its three DAT vertex normals.
 * - A vertex's smoothed normal is the normalized sum of the DISTINCT unit face normals around its position group
 *   that lie within the crease of its own DAT normal (coplanar triangles of one fan-triangulated polygon count
 *   once). That is how the DAT normals themselves were made: on the Track G sample, 77.7% of vertices sat within
 *   2 degrees of that average over the faces that use them.
 * - Pinned (keep the DAT normal): vertices of a triangle that draws both faces, SidesType 2 back copies (an exactly
 *   negated normal at the same position, wound against it), and vertices on an open boundary edge.
 */

export interface SmoothInput {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint16Array | Uint32Array;
  /** Per triangle: draws both faces (GfxObjGeometry.doubleSided). */
  doubleSided: readonly boolean[];
}

export interface SmoothResult {
  /** Smoothed unit normals, 3 floats per buffer vertex (pinned and unmoved vertices keep the DAT normal). */
  normals: Float32Array;
  vertexCount: number;
  /** Vertices whose normal moved more than MOVE_THRESHOLD_DEG. */
  moved: number;
  /** Vertices on an open boundary edge. */
  boundary: number;
  /** Vertices pinned for any reason (boundary, both faces, negative copy). */
  pinned: number;
  /** The largest move in degrees. */
  maxMoveDeg: number;
}

export const MOVE_THRESHOLD_DEG = 2;
export const POSITION_QUANTUM = 1e-4;

const DEG = Math.PI / 180;
/** Two unit face normals closer than this (about 0.26 degrees) are the same plane: counted once. */
const DISTINCT_COS = 0.99999;

/** Group buffer vertices by quantized position: returns the group id per vertex and the group count. */
export function positionGroups(positions: Float32Array): { group: Int32Array; count: number } {
  const n = positions.length / 3;
  const group = new Int32Array(n);
  const q = new Float64Array(n * 3);
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = Math.round(positions[i * 3] / POSITION_QUANTUM);
    const y = Math.round(positions[i * 3 + 1] / POSITION_QUANTUM);
    const z = Math.round(positions[i * 3 + 2] / POSITION_QUANTUM);
    q[i * 3] = x; q[i * 3 + 1] = y; q[i * 3 + 2] = z;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const sx = maxX - minX + 1, sy = maxY - minY + 1, sz = maxZ - minZ + 1;
  const numeric = n > 0 && sx * sy * sz < Number.MAX_SAFE_INTEGER;
  const ids = new Map<number | string, number>();
  let count = 0;
  for (let i = 0; i < n; i++) {
    const x = q[i * 3], y = q[i * 3 + 1], z = q[i * 3 + 2];
    const key = numeric ? ((x - minX) * sy + (y - minY)) * sz + (z - minZ) : `${x},${y},${z}`;
    let g = ids.get(key);
    if (g === undefined) { g = count++; ids.set(key, g); }
    group[i] = g;
  }
  return { group, count };
}

export function smoothNormals(input: SmoothInput, creaseDeg: number): SmoothResult {
  const { positions, normals: dat, indices, doubleSided } = input;
  const n = positions.length / 3;
  const triCount = Math.floor(indices.length / 3);
  const out = new Float32Array(dat);
  const { group, count: groupCount } = positionGroups(positions);

  // Pins.
  const pinned = new Uint8Array(n);
  for (let t = 0; t < triCount; t++) {
    if (doubleSided[t]) { pinned[indices[t * 3]] = 1; pinned[indices[t * 3 + 1]] = 1; pinned[indices[t * 3 + 2]] = 1; }
  }
  // Group membership lists (CSR).
  const gStart = new Int32Array(groupCount + 1);
  for (let i = 0; i < n; i++) gStart[group[i] + 1]++;
  for (let g = 0; g < groupCount; g++) gStart[g + 1] += gStart[g];
  const gVerts = new Int32Array(n);
  const fill = gStart.slice(0, groupCount);
  for (let i = 0; i < n; i++) gVerts[fill[group[i]]++] = i;
  // SidesType 2 negative-copy candidates: an exactly negated normal at the same position (both sides are
  // flagged; only the triangles whose winding disagrees with their normals, the back copies, are pinned).
  const negCopy = new Uint8Array(n);
  for (let g = 0; g < groupCount; g++) {
    for (let a = gStart[g]; a < gStart[g + 1]; a++) {
      const i = gVerts[a];
      for (let b = a + 1; b < gStart[g + 1]; b++) {
        const j = gVerts[b];
        if (dat[i * 3] === -dat[j * 3] && dat[i * 3 + 1] === -dat[j * 3 + 1] && dat[i * 3 + 2] === -dat[j * 3 + 2]
          && (dat[i * 3] !== 0 || dat[i * 3 + 1] !== 0 || dat[i * 3 + 2] !== 0)) {
          negCopy[i] = 1; negCopy[j] = 1;
        }
      }
    }
  }

  // Face normals (oriented by the DAT normals) and per-group face lists; open boundary edges.
  const fn = new Float64Array(triCount * 3);
  const faceSkip = new Uint8Array(triCount);
  const gFaceCount = new Int32Array(groupCount + 1);
  const edges = new Map<number, number>();
  for (let t = 0; t < triCount; t++) {
    const a = indices[t * 3], b = indices[t * 3 + 1], c = indices[t * 3 + 2];
    if (negCopy[a] && negCopy[b] && negCopy[c] && isBackCopy(dat, a, b, c, positions)) { faceSkip[t] = 1; pinned[a] = 1; pinned[b] = 1; pinned[c] = 1; }
    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const e1x = positions[b * 3] - ax, e1y = positions[b * 3 + 1] - ay, e1z = positions[b * 3 + 2] - az;
    const e2x = positions[c * 3] - ax, e2y = positions[c * 3 + 1] - ay, e2z = positions[c * 3 + 2] - az;
    let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const sx = dat[a * 3] + dat[b * 3] + dat[c * 3];
    const sy = dat[a * 3 + 1] + dat[b * 3 + 1] + dat[c * 3 + 1];
    const sz = dat[a * 3 + 2] + dat[b * 3 + 2] + dat[c * 3 + 2];
    if (nx * sx + ny * sy + nz * sz < 0) { nx = -nx; ny = -ny; nz = -nz; }
    fn[t * 3] = nx; fn[t * 3 + 1] = ny; fn[t * 3 + 2] = nz;
    if (faceSkip[t]) continue;
    const ga = group[a], gb = group[b], gc = group[c];
    gFaceCount[ga + 1]++;
    if (gb !== ga) gFaceCount[gb + 1]++;
    if (gc !== ga && gc !== gb) gFaceCount[gc + 1]++;
    addEdge(edges, ga, gb, groupCount);
    addEdge(edges, gb, gc, groupCount);
    addEdge(edges, gc, ga, groupCount);
  }
  for (let g = 0; g < groupCount; g++) gFaceCount[g + 1] += gFaceCount[g];
  const gFaces = new Int32Array(gFaceCount[groupCount]);
  const ffill = gFaceCount.slice(0, groupCount);
  for (let t = 0; t < triCount; t++) {
    if (faceSkip[t]) continue;
    const ga = group[indices[t * 3]], gb = group[indices[t * 3 + 1]], gc = group[indices[t * 3 + 2]];
    gFaces[ffill[ga]++] = t;
    if (gb !== ga) gFaces[ffill[gb]++] = t;
    if (gc !== ga && gc !== gb) gFaces[ffill[gc]++] = t;
  }
  const boundaryGroup = new Uint8Array(groupCount);
  for (const [key, uses] of edges) {
    if (uses !== 1) continue;
    boundaryGroup[Math.floor(key / groupCount)] = 1;
    boundaryGroup[key % groupCount] = 1;
  }

  const cosCrease = Math.cos(creaseDeg * DEG);
  let uniq = new Float64Array(96);
  const cosMove = Math.cos(MOVE_THRESHOLD_DEG * DEG);
  let moved = 0, boundary = 0, pinnedCount = 0, minCos = 1;
  const referenced = new Uint8Array(n);
  for (let k = 0; k < triCount * 3; k++) referenced[indices[k]] = 1;
  for (let i = 0; i < n; i++) {
    if (!referenced[i]) continue;
    const g = group[i];
    if (boundaryGroup[g]) { boundary++; pinned[i] = 1; }
    if (pinned[i]) { pinnedCount++; continue; }
    let dx = dat[i * 3], dy = dat[i * 3 + 1], dz = dat[i * 3 + 2];
    const dl = Math.hypot(dx, dy, dz);
    if (dl < 1e-12) continue;
    dx /= dl; dy /= dl; dz /= dl;
    let sx = 0, sy = 0, sz = 0;
    let taken = 0;
    for (let k = gFaceCount[g]; k < gFaceCount[g + 1]; k++) {
      const t = gFaces[k];
      const fx = fn[t * 3], fy = fn[t * 3 + 1], fz = fn[t * 3 + 2];
      const fl = Math.hypot(fx, fy, fz);
      if (fl < 1e-20) continue;
      const ux = fx / fl, uy = fy / fl, uz = fz / fl;
      if (ux * dx + uy * dy + uz * dz < cosCrease) continue;
      let dup = false;
      for (let m = 0; m < taken; m++) {
        if (uniq[m * 3] * ux + uniq[m * 3 + 1] * uy + uniq[m * 3 + 2] * uz > DISTINCT_COS) { dup = true; break; }
      }
      if (dup) continue;
      if (taken * 3 + 3 > uniq.length) { const grown = new Float64Array(uniq.length * 2); grown.set(uniq); uniq = grown; }
      uniq[taken * 3] = ux; uniq[taken * 3 + 1] = uy; uniq[taken * 3 + 2] = uz; taken++;
      sx += ux; sy += uy; sz += uz;
    }
    const sl = Math.hypot(sx, sy, sz);
    if (sl < 1e-20) continue;
    sx /= sl; sy /= sl; sz /= sl;
    const c = sx * dx + sy * dy + sz * dz;
    if (c < minCos) minCos = c;
    if (c < cosMove) {
      moved++;
      out[i * 3] = sx; out[i * 3 + 1] = sy; out[i * 3 + 2] = sz;
    }
  }
  if (moved === 0) out.set(dat);
  return {
    normals: out, vertexCount: n, moved, boundary, pinned: pinnedCount,
    maxMoveDeg: Math.acos(Math.min(1, Math.max(-1, minCos))) / DEG,
  };
}

/**
 * A triangle of negative-copy vertices whose winding agrees with the opposite of its vertex normals: the
 * SidesType 2 back copy keeps the front winding with negated normals. Its face is left out of the sums and
 * the edge counts (it would otherwise close every open edge of the front surface).
 */
function isBackCopy(dat: Float32Array, a: number, b: number, c: number, p: Float32Array): boolean {
  const e1x = p[b * 3] - p[a * 3], e1y = p[b * 3 + 1] - p[a * 3 + 1], e1z = p[b * 3 + 2] - p[a * 3 + 2];
  const e2x = p[c * 3] - p[a * 3], e2y = p[c * 3 + 1] - p[a * 3 + 1], e2z = p[c * 3 + 2] - p[a * 3 + 2];
  const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
  const sx = dat[a * 3] + dat[b * 3] + dat[c * 3];
  const sy = dat[a * 3 + 1] + dat[b * 3 + 1] + dat[c * 3 + 1];
  const sz = dat[a * 3 + 2] + dat[b * 3 + 2] + dat[c * 3 + 2];
  return nx * sx + ny * sy + nz * sz < 0;
}

function addEdge(edges: Map<number, number>, a: number, b: number, groupCount: number): void {
  if (a === b) return;
  const key = a < b ? a * groupCount + b : b * groupCount + a;
  edges.set(key, (edges.get(key) ?? 0) + 1);
}
