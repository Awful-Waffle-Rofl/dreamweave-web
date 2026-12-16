/**
 * Three-free object picking: a ray against part bounding spheres and GfxObj triangles, nearest wins, with the rules
 * PickOcclusion applies to the player's own model. Extracted for the acgl2 renderer (M6), which has no scene graph to hand to
 * three's Raycaster: it describes its drawn parts as plain `PickPart` records and calls `pickParts`.
 *
 * The three.js client keeps raycasting its meshes (BatchedMesh proxies, layers, degrade levels and held copies hang off the
 * scene graph there); this is the same computation, not a replacement for it. It reproduces `Mesh.raycast` of three r186
 * operation for operation, so for the same inputs its distances are three's own, bit for bit:
 *   1. the part's bounding sphere (the geometry's, computed from all of its positions when none is given) moved to world
 *      space (centre through the matrix, radius times the largest column scale);
 *   2. the ray recast to `near`; a ray whose start is outside the sphere must meet it within far - near;
 *   3. the ray moved into the part's local space (inverse matrix), and tested against the local bounding box when there is one;
 *   4. every triangle (watertight test), front-face culled for a FrontSide part, back-face culled for BackSide, both faces for
 *      DoubleSide; a hit is mapped back to world space and its distance is measured from the ORIGINAL ray origin and kept
 *      only inside [near, far].
 * `pickParts` then takes the nearest hit over the parts in the order given; the first part wins a tie, as the three.js
 * pick does (a stable sort inside an object, a strict `<` across objects). Hidden parts are not skipped by three, so the
 * caller leaves out exactly what three's raycast would not visit (a hidden ROOT, a part off the ray's layers).
 *
 * Not modelled (the shipped meshes use none): material arrays with geometry groups, draw ranges, morph targets, skinning,
 * instancing.
 */
import { invert4Into } from './cameraMatrices.js';

/** three's Side values. */
export const PICK_FRONT_SIDE = 0;
export const PICK_BACK_SIDE = 1;
export const PICK_DOUBLE_SIDE = 2;

export interface PickVec3 { x: number; y: number; z: number }

/** A ray as three's Raycaster holds it: `direction` is unit length; `near` and `far` bound the hit distance (far may be Infinity). */
export interface PickRay { origin: PickVec3; direction: PickVec3; near: number; far: number }

export interface PickSphere { x: number; y: number; z: number; r: number }
export interface PickBox { min: PickVec3; max: PickVec3 }

/** One drawn part (a three.js Mesh, or its acgl2 equivalent). */
export interface PickPart {
  /** What a hit on this part resolves to: the object's id, or a held copy's item id (unknown held items resolve to the holder). */
  id: number;
  /** The part's local-to-world matrix, column-major (three's `matrixWorld.elements`). */
  world: ArrayLike<number>;
  /** Vertex positions, xyz triples. */
  positions: ArrayLike<number>;
  /** Triangle vertex indices; null for a non-indexed part (consecutive triples). */
  indices: ArrayLike<number> | null;
  /** PICK_FRONT_SIDE, PICK_BACK_SIDE or PICK_DOUBLE_SIDE. */
  side: number;
  /** The geometry's local bounding sphere; absent: computed from `positions` once and stored here, as three does. */
  sphere?: PickSphere | null;
  /** The geometry's local bounding box when it has one (three tests it only when it exists); absent: not tested. */
  box?: PickBox | null;
  /** The resolved object is UI-hidden: when it is the nearest hit nothing is found (retail 004e5ad0). */
  uiHidden?: boolean;
}

export interface PickHit { id: number; distance: number; part: number }

/** BufferGeometry.computeBoundingSphere: the bounding box's centre, then the farthest vertex from it. */
export function computePickSphere(positions: ArrayLike<number>): PickSphere {
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const n = Math.floor(positions.length / 3);
  for (let i = 0; i < n; i++) {
    const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) * 0.5, cy = (minY + maxY) * 0.5, cz = (minZ + maxZ) * 0.5;
  let maxRadiusSq = 0;
  for (let i = 0; i < n; i++) {
    const dx = cx - positions[i * 3], dy = cy - positions[i * 3 + 1], dz = cz - positions[i * 3 + 2];
    maxRadiusSq = Math.max(maxRadiusSq, dx * dx + dy * dy + dz * dz);
  }
  return { x: cx, y: cy, z: cz, r: Math.sqrt(maxRadiusSq) };
}

// Scratch, module-owned: a pick allocates nothing per part.
const inv = new Float64Array(16);
// World-space ray after recast (ox..), local-space ray (lx..).
// The local-space ray (origin xyz, direction xyz) and the triangle hit point: typed arrays, because a double stored to a module-level `let` is a heap number
// per store on the V8 this runs on (node 22), and the doubles of a call that is not inlined are boxed too (see rayPartDistanceBuf).
const LOC = new Float64Array(6);
const HIT = new Float64Array(3);
// Intersection point (triangle test result), local space.

/** Ray.intersectTriangle on the vertices at offsets `ia`, `ib`, `ic` of `p` (xyz triples): sets HIT and returns true on a hit. The ray is the local one (LOC). Vertices are read here, not passed in: nine double arguments to a call V8 does not inline are nine heap numbers. */
function triangle(p: ArrayLike<number>, ia: number, ib: number, ic: number, backfaceCulling: boolean): boolean {
  const lox = LOC[0], loy = LOC[1], loz = LOC[2], dx = LOC[3], dy = LOC[4], dz = LOC[5];
  const ax = p[ia], ay = p[ia + 1], az = p[ia + 2], bx_ = p[ib], by_ = p[ib + 1], bz_ = p[ib + 2], cx_ = p[ic], cy_ = p[ic + 1], cz_ = p[ic + 2];
  const aox = ax - lox, aoy = ay - loy, aoz = az - loz;
  const box = bx_ - lox, boy = by_ - loy, boz = bz_ - loz;
  const cox = cx_ - lox, coy = cy_ - loy, coz = cz_ - loz;
  const adx = Math.abs(dx), ady = Math.abs(dy), adz = Math.abs(dz);
  let dkx: number, dky: number, dkz: number;
  let akx: number, aky: number, akz: number, bkx: number, bky: number, bkz: number, ckx: number, cky: number, ckz: number;
  if (adx >= ady && adx >= adz) {
    dkz = dx; akz = aox; bkz = box; ckz = cox;
    if (dx >= 0) { dkx = dy; dky = dz; akx = aoy; aky = aoz; bkx = boy; bky = boz; ckx = coy; cky = coz; }
    else { dkx = dz; dky = dy; akx = aoz; aky = aoy; bkx = boz; bky = boy; ckx = coz; cky = coy; }
  } else if (ady >= adz) {
    dkz = dy; akz = aoy; bkz = boy; ckz = coy;
    if (dy >= 0) { dkx = dz; dky = dx; akx = aoz; aky = aox; bkx = boz; bky = box; ckx = coz; cky = cox; }
    else { dkx = dx; dky = dz; akx = aox; aky = aoz; bkx = box; bky = boz; ckx = cox; cky = coz; }
  } else {
    dkz = dz; akz = aoz; bkz = boz; ckz = coz;
    if (dz >= 0) { dkx = dx; dky = dy; akx = aox; aky = aoy; bkx = box; bky = boy; ckx = cox; cky = coy; }
    else { dkx = dy; dky = dx; akx = aoy; aky = aox; bkx = boy; bky = box; ckx = coy; cky = cox; }
  }
  if (dkz === 0) return false;
  const sx = dkx / dkz, sy = dky / dkz, sz = 1 / dkz;
  const px = akx - sx * akz, py = aky - sy * akz;
  const qx = bkx - sx * bkz, qy = bky - sy * bkz;
  const rx = ckx - sx * ckz, ry = cky - sy * ckz;
  const u = rx * qy - ry * qx;
  const v = px * ry - py * rx;
  const w = qx * py - qy * px;
  if (backfaceCulling) {
    if (u < 0 || v < 0 || w < 0) return false;
  } else if ((u < 0 || v < 0 || w < 0) && (u > 0 || v > 0 || w > 0)) return false;
  const det = u + v + w;
  if (det === 0) return false;
  const tScaled = sz * (u * akz + v * bkz + w * ckz);
  if (det > 0 ? tScaled < 0 : tScaled > 0) return false;
  const t = tScaled / det;
  HIT[0] = lox + dx * t; HIT[1] = loy + dy * t; HIT[2] = loz + dz * t;
  return true;
}

/** Ray.intersectsBox on the local ray. */
function meetsBox(box: PickBox): boolean {
  let tmin: number, tmax: number, tymin: number, tymax: number, tzmin: number, tzmax: number;
  const lox = LOC[0], loy = LOC[1], loz = LOC[2];
  const invdirx = 1 / LOC[3], invdiry = 1 / LOC[4], invdirz = 1 / LOC[5];
  if (invdirx >= 0) { tmin = (box.min.x - lox) * invdirx; tmax = (box.max.x - lox) * invdirx; }
  else { tmin = (box.max.x - lox) * invdirx; tmax = (box.min.x - lox) * invdirx; }
  if (invdiry >= 0) { tymin = (box.min.y - loy) * invdiry; tymax = (box.max.y - loy) * invdiry; }
  else { tymin = (box.max.y - loy) * invdiry; tymax = (box.min.y - loy) * invdiry; }
  if (tmin > tymax || tymin > tmax) return false;
  if (tymin > tmin || isNaN(tmin)) tmin = tymin;
  if (tymax < tmax || isNaN(tmax)) tmax = tymax;
  if (invdirz >= 0) { tzmin = (box.min.z - loz) * invdirz; tzmax = (box.max.z - loz) * invdirz; }
  else { tzmin = (box.max.z - loz) * invdirz; tzmax = (box.min.z - loz) * invdirz; }
  if (tmin > tzmax || tzmin > tmax) return false;
  if (tzmin > tmin || tmin !== tmin) tmin = tzmin;
  if (tzmax < tmax || tmax !== tmax) tmax = tzmax;
  return !(tmax < 0);
}

/**
 * The nearest hit distance of `ray` on one part, or Infinity (three's `Mesh.raycast` then the minimum of its intersections).
 * Distances are in world space, measured from the ray's own origin.
 *
 * `gateMin` (default off) keeps only hits with `distance - gateRadius >= gateMin`: the camera boom's land-contact rule
 * (cameraBoom.ts), applied per triangle hit so a part's nearer hits that fail it do not hide its farther ones that pass.
 */
export function rayPartDistance(ray: PickRay, part: PickPart, gateMin = -Infinity, gateRadius = 0): number {
  const o = ray.origin, d = ray.direction;
  return rayPartDistanceXyz(o.x, o.y, o.z, d.x, d.y, d.z, ray.near, ray.far, part, gateMin, gateRadius);
}

/**
 * rayPartDistance with the ray as plain numbers (origin, unit direction, near, far): the same arithmetic, for callers that must
 * not store doubles into a ray object every call (a store into an object's double field allocates a heap number).
 */
export function rayPartDistanceXyz(
  orgx: number, orgy: number, orgz: number, dirx: number, diry: number, dirz: number, near: number, far: number,
  part: PickPart, gateMin = -Infinity, gateRadius = 0,
): number {
  RAY[0] = orgx; RAY[1] = orgy; RAY[2] = orgz; RAY[3] = dirx; RAY[4] = diry; RAY[5] = dirz; RAY[6] = near; RAY[7] = far;
  rayPartCore(part, gateMin, gateRadius);
  return DIST[0];
}

/**
 * rayPartDistance with the ray in a Float64Array (origin xyz, unit direction xyz, near, far: 8 numbers) and the answer written to `out[0]`: nothing is passed or
 * returned as a double, so a caller that picks every frame allocates nothing (a double that crosses a call V8 does not inline is a heap number, the cost the
 * Xyz form's eight double arguments and its returned distance have). The same arithmetic, in the same order, as `rayPartDistanceXyz`.
 */
export function rayPartDistanceBuf(ray: ArrayLike<number>, part: PickPart, out: Float64Array, gateMin = -Infinity, gateRadius = 0): void {
  for (let k = 0; k < 8; k++) RAY[k] = ray[k];
  rayPartCore(part, gateMin, gateRadius);
  out[0] = DIST[0];
}

// The ray and the answer of the part in flight (module-owned, like the scratch above).
const RAY = new Float64Array(8);
const DIST = new Float64Array(1);

function rayPartCore(part: PickPart, gateMin: number, gateRadius: number): void {
  const orgx = RAY[0], orgy = RAY[1], orgz = RAY[2], dirx = RAY[3], diry = RAY[4], dirz = RAY[5], near = RAY[6], far = RAY[7];
  const e = part.world;
  const positions = part.positions;
  if (part.sphere == null) part.sphere = computePickSphere(positions);
  const sp = part.sphere;
  // Sphere.applyMatrix4: centre through the matrix (with three's w divide), radius times the largest column scale.
  const w0 = 1 / (e[3] * sp.x + e[7] * sp.y + e[11] * sp.z + e[15]);
  const scx = (e[0] * sp.x + e[4] * sp.y + e[8] * sp.z + e[12]) * w0;
  const scy = (e[1] * sp.x + e[5] * sp.y + e[9] * sp.z + e[13]) * w0;
  const scz = (e[2] * sp.x + e[6] * sp.y + e[10] * sp.z + e[14]) * w0;
  const sxq = e[0] * e[0] + e[1] * e[1] + e[2] * e[2];
  const syq = e[4] * e[4] + e[5] * e[5] + e[6] * e[6];
  const szq = e[8] * e[8] + e[9] * e[9] + e[10] * e[10];
  const sr = sp.r * Math.sqrt(Math.max(sxq, syq, szq));
  // Ray.recast(near): origin + direction * near.
  const rox = orgx + dirx * near, roy = orgy + diry * near, roz = orgz + dirz * near;
  {
    const dx = rox - scx, dy = roy - scy, dz = roz - scz;
    if (!(dx * dx + dy * dy + dz * dz <= sr * sr)) {
      // Ray.intersectSphere on the recast ray.
      if (sr < 0) { DIST[0] = Infinity; return; }
      const vx = scx - rox, vy = scy - roy, vz = scz - roz;
      const tca = vx * dirx + vy * diry + vz * dirz;
      const d2 = (vx * vx + vy * vy + vz * vz) - tca * tca;
      const radius2 = sr * sr;
      if (d2 > radius2) { DIST[0] = Infinity; return; }
      const thc = Math.sqrt(radius2 - d2);
      const t0 = tca - thc, t1 = tca + thc;
      if (t1 < 0) { DIST[0] = Infinity; return; }
      const t = t0 < 0 ? t1 : t0;
      const hitx = rox + dirx * t, hity = roy + diry * t, hitz = roz + dirz * t;
      const ddx = rox - hitx, ddy = roy - hity, ddz = roz - hitz;
      if (ddx * ddx + ddy * ddy + ddz * ddz > (far - near) ** 2) { DIST[0] = Infinity; return; }
    }
  }
  // The ray in the part's local space: origin through the inverse (w divide), direction transformed and normalised.
  invert4Into(inv, e);
  {
    const x = orgx, y = orgy, z = orgz;
    const w = 1 / (inv[3] * x + inv[7] * y + inv[11] * z + inv[15]);
    LOC[0] = (inv[0] * x + inv[4] * y + inv[8] * z + inv[12]) * w;
    LOC[1] = (inv[1] * x + inv[5] * y + inv[9] * z + inv[13]) * w;
    LOC[2] = (inv[2] * x + inv[6] * y + inv[10] * z + inv[14]) * w;
    const tx = dirx, ty = diry, tz = dirz;
    const ax = inv[0] * tx + inv[4] * ty + inv[8] * tz;
    const ay = inv[1] * tx + inv[5] * ty + inv[9] * tz;
    const az = inv[2] * tx + inv[6] * ty + inv[10] * tz;
    const k = 1 / (Math.sqrt(ax * ax + ay * ay + az * az) || 1);
    LOC[3] = ax * k; LOC[4] = ay * k; LOC[5] = az * k;
  }
  if (part.box != null && !meetsBox(part.box)) { DIST[0] = Infinity; return; }

  const indices = part.indices;
  const triangles = indices ? Math.floor(indices.length / 3) : Math.floor(positions.length / 9);
  const retail = RETAIL_BOTH;
  let backfaceCulling = part.side === PICK_FRONT_SIDE;
  const flip = retail === null && part.side === PICK_BACK_SIDE;
  let best = Infinity;
  for (let t = 0; t < triangles; t++) {
    if (retail !== null) backfaceCulling = retail[t] === 0;
    const a = indices ? indices[t * 3] : t * 3, b = indices ? indices[t * 3 + 1] : t * 3 + 1, c = indices ? indices[t * 3 + 2] : t * 3 + 2;
    const ia = a * 3, ib = b * 3, ic = c * 3;
    // BackSide tests the triangle reversed, with culling on.
    const hit = flip
      ? triangle(positions, ic, ib, ia, true)
      : triangle(positions, ia, ib, ic, backfaceCulling);
    if (!hit) continue;
    if (retail !== null && grazing(positions, ia, ib, ic)) continue;
    // Vector3.applyMatrix4 of the local hit point, then the distance from the world ray origin.
    const hx = HIT[0], hy = HIT[1], hz = HIT[2];
    const w = 1 / (e[3] * hx + e[7] * hy + e[11] * hz + e[15]);
    const wx = (e[0] * hx + e[4] * hy + e[8] * hz + e[12]) * w;
    const wy = (e[1] * hx + e[5] * hy + e[9] * hz + e[13]) * w;
    const wz = (e[2] * hx + e[6] * hy + e[10] * hz + e[14]) * w;
    const ex = orgx - wx, ey = orgy - wy, ez = orgz - wz;
    const distance = Math.sqrt(ex * ex + ey * ey + ez * ez);
    if (distance < near || distance > far) continue;
    if (gateMin !== -Infinity && !(distance - gateRadius >= gateMin)) continue;
    if (VISITOR !== null) VISITOR(distance, positions, ia, ib, ic, wx, wy, wz);
    if (retail !== null) { best = distance; break; } // retail: the first polygon in list order that the ray hits, not the nearest
    if (distance < best) best = distance;
  }
  DIST[0] = best;
}

/**
 * Retail's grazing-ray rule: `Plane::compute_time_of_intersection @ 00538320` takes no hit when |dir . N| < 0.0002 (N the unit plane normal), a ray all
 * but lying in the polygon's plane (three's watertight test still finds one there, at a distance set by rounding). Retail's `dir` is NOT unit:
 * `Render::GfxObjUnderSelectionRay @ 0054c740` rotates the world direction into the part's frame and multiplies it by 1 / sqrt(sx^2 + sy^2 + sz^2) of the
 * part's `gfxobj_scale` (1 / root 3 at unit scale). LOC's direction is unit, so the same cut is |cos| < 0.0002 * sqrt(sx^2 + sy^2 + sz^2) = `GRAZE_CUT`,
 * 0.000346 at unit scale, set per part from the column lengths of its world matrix.
 */
function grazing(p: ArrayLike<number>, ia: number, ib: number, ic: number): boolean {
  const e1x = p[ib] - p[ia], e1y = p[ib + 1] - p[ia + 1], e1z = p[ib + 2] - p[ia + 2];
  const e2x = p[ic] - p[ia], e2y = p[ic + 1] - p[ia + 1], e2z = p[ic + 2] - p[ia + 2];
  const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
  return !(Math.abs(nx * LOC[3] + ny * LOC[4] + nz * LOC[5]) >= GRAZE_CUT[0] * Math.sqrt(nx * nx + ny * ny + nz * nz));
}

/** The grazing cut of the retail-rule test in flight, on the cosine of the unit local direction (see `grazing`). A Float64Array slot: a double stored in a
 * module `let` is a fresh heap number per store. */
const GRAZE_CUT = new Float64Array(1);

/**
 * The hit visitor of `rayPartVisitHits` in flight: called for every triangle hit inside [near, far] with the hit distance, the part's position array and the
 * triangle's three vertex offsets (xyz triples, index order), and the hit point in world space. null for every other caller.
 */
export type PickHitVisitor = (distance: number, positions: ArrayLike<number>, ia: number, ib: number, ic: number, wx: number, wy: number, wz: number) => void;
let VISITOR: PickHitVisitor | null = null;

/**
 * Every triangle hit of `ray` on one part, in triangle order, handed to `visit` (three's Mesh.raycast intersections before its sort). The same ray, sphere
 * gate, local transform, triangle test and world distance as `rayPartDistance`; what the caller wants of a hit beyond its distance (the face normal, the
 * point) it reads from the arguments. DungeonCollision's render-mesh fallbacks (wall slide, floor height) use it.
 */
export function rayPartVisitHits(ray: PickRay, part: PickPart, visit: PickHitVisitor): void {
  const o = ray.origin, d = ray.direction;
  RAY[0] = o.x; RAY[1] = o.y; RAY[2] = o.z; RAY[3] = d.x; RAY[4] = d.y; RAY[5] = d.z; RAY[6] = ray.near; RAY[7] = ray.far;
  VISITOR = visit;
  try { rayPartCore(part, -Infinity, 0); } finally { VISITOR = null; }
}

/** Per-triangle sidedness of the retail-rule test in flight (`rayPartFirstHitBuf`), null for three's rule. */
let RETAIL_BOTH: ArrayLike<number> | null = null;

/**
 * The part test under RETAIL's rules, for a renderer that picks as acclient does (acgl2, A5.3b). Same ray, sphere gate, local transform, triangle arithmetic and
 * world distance as `rayPartDistanceBuf`, with two differences:
 *   - the FIRST triangle in index order that the ray hits answers, not the nearest: `Render::GfxObjUnderSelectionRay @ 0054c740` walks the GfxObj's polygons in
 *     list order and stops at the first `CPolygon::polygon_hits_ray` that returns a hit (a polygon's fan triangles are consecutive, so the first triangle hit
 *     belongs to the first polygon hit);
 *   - sidedness is per triangle: `bothSides[t]` nonzero is hit from either side, zero from the front only (`CPolygon::polygon_hits_ray @ 005395e0` rejects a
 *     back-facing polygon only when its `sides_type` is 0). `part.side` is ignored;
 *   - a ray all but lying in the triangle's plane does not hit it (`grazing`: retail's |dir . N| < 0.0002 with its 1 / |scale| long direction).
 * The answer is written to `out[0]` (Infinity for none). Allocates nothing.
 */
export function rayPartFirstHitBuf(ray: ArrayLike<number>, part: PickPart, bothSides: ArrayLike<number>, out: Float64Array): void {
  for (let k = 0; k < 8; k++) RAY[k] = ray[k];
  RETAIL_BOTH = bothSides;
  // sqrt(sx^2 + sy^2 + sz^2): the sum of the squared lengths of the part's three axis columns.
  const w = part.world;
  GRAZE_CUT[0] = 0.0002 * Math.sqrt(w[0] * w[0] + w[1] * w[1] + w[2] * w[2] + w[4] * w[4] + w[5] * w[5] + w[6] * w[6] + w[8] * w[8] + w[9] * w[9] + w[10] * w[10]);
  try { rayPartCore(part, -Infinity, 0); } finally { RETAIL_BOTH = null; }
  out[0] = DIST[0];
}

/** The nearest hit over `parts` in the order given (the first wins a tie), or null. UI-hidden is NOT applied (see pickParts). */
export function nearestPartHit(ray: PickRay, parts: ArrayLike<PickPart>): PickHit | null {
  let best = Infinity, which = -1;
  for (let i = 0; i < parts.length; i++) {
    const d = rayPartDistance(ray, parts[i]);
    if (d < best) { best = d; which = i; }
  }
  return which < 0 ? null : { id: parts[which].id, distance: best, part: which };
}

/**
 * ServerObjectManager.pickAtScreenPos without the scene graph: the nearest part under the ray, its resolved id and the hit
 * distance; null when nothing is hit, or when the nearest resolves to a UI-hidden object (retail's mouse-over treats it as
 * nothing found, it does not fall through to what is behind it).
 */
export function pickParts(ray: PickRay, parts: ArrayLike<PickPart>): PickHit | null {
  const hit = nearestPartHit(ray, parts);
  if (!hit || parts[hit.part].uiHidden) return null;
  return hit;
}

/**
 * PickOcclusion.ownFindUnderRay's decision (selfHitUnderRay before C1b-3e-2): the player's own model, hit at `selfDistance`, is the find unless an object was
 * hit nearer (`targetDistance`; undefined = none, the player wins). The model is drawn only in third person: the caller
 * passes no parts for an invisible one.
 */
export function selfWinsPick(selfDistance: number, targetDistance: number | undefined): boolean {
  return targetDistance === undefined || selfDistance < targetDistance;
}

/** PickOcclusion.occluderIsNearer's decision: the occluder is hit, the target is hit, and the occluder is strictly nearer. */
export function occluderNearer(occluderDistance: number | undefined, targetDistance: number | undefined): boolean {
  return occluderDistance !== undefined && targetDistance !== undefined && occluderDistance < targetDistance;
}
