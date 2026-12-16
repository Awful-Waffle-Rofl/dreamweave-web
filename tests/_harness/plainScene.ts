import { Mat4 } from '@ac/world-geom/math/mat4obj.js';
import { Quat, Vec3 } from '@ac/world-geom/math/vec3obj.js';
import { TestNode, FrontSide, BackSide, DoubleSide } from './testNode.js';

/**
 * Three-free scene fixtures for the camera boom, collision and pick golden tests (acgl2 cutover: the goldens are the three era's, the builders no longer are).
 *
 * The committed goldens were recorded from real three meshes, so a builder here must give the collision / pick code the SAME numbers three's objects gave, bit for bit:
 *  - `PoseNode` is Object3D's matrix chain (matrix = compose(position, quaternion, scale), matrixWorld = parent.matrixWorld * matrix) over the repo's Mat4 / Quat (three's arithmetic);
 *  - `eulerXYZ` is `rotation.set(x, y, z)`: Quaternion.setFromEuler in three's default 'XYZ' order;
 *  - the geometry builders (`planeGeometry`, `boxGeometry`, `tetrahedronGeometry`, `sphereGeometry`) are three 0.186's PlaneGeometry / BoxGeometry / TetrahedronGeometry (detail 0) /
 *    SphereGeometry vertex and index loops, operation for operation, stored in Float32Array like a BufferAttribute (tests/verify-plain-scene-geometry.ts pins their output);
 *  - `lookAtQuat` is Object3D.lookAt of a camera (Matrix4.lookAt + Quaternion.setFromRotationMatrix), with three's own multiply-by-reciprocal normalize.
 * Nothing here imports three.
 */

export { FrontSide, BackSide, DoubleSide };

/** A mesh's data: three's BufferGeometry as plain arrays (`positions` is a Float32Array, `index` null for a triangle soup). */
export interface PlainGeometry {
  positions: Float32Array;
  index: Uint16Array | Uint32Array | null;
  /** Material groups (a mesh with several materials): only their coverage matters to the camera cast. */
  groups?: Array<{ start: number; count: number; /** The material's side for this range (a mesh with several materials). */ side?: number }>;
  /** `computeBoundingBox` has run on the geometry (three's Mesh.raycast then runs its local box test). */
  boundingBox?: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } };
}

/** An Object3D with the real matrix chain. `matrixAutoUpdate = false` keeps `matrix` as written (a cell static placed by its world frame). */
export class PoseNode extends TestNode {
  readonly matrix = new Mat4();
  matrixAutoUpdate = true;
  /** `rotation.set(x, y, z)` (Euler XYZ) reaches the quaternion at once, as Object3D's onChange does. */
  setEuler(x: number, y: number, z: number): this { this.quaternion.setFromEuler(x, y, z, 'XYZ'); return this; }
  override getWorldPosition(target: Vec3): Vec3 {
    let root: PoseNode = this;
    while (root.parent) root = root.parent as PoseNode;
    root.updateMatrixWorld(true);
    return target.setFromMatrixPosition(this.matrixWorld);
  }
  override updateMatrixWorld(force?: boolean): void {
    if (this.matrixAutoUpdate) this.matrix.compose(this.position, this.quaternion, this.scale);
    const parent = this.parent;
    if (parent === null) this.matrixWorld.copy(this.matrix);
    else this.matrixWorld.multiplyMatrices((parent as PoseNode).matrixWorld, this.matrix);
    for (const c of this.children) c.updateMatrixWorld(force);
  }
}

export class PlainMesh extends PoseNode {
  declare geometry: PlainGeometry;
  declare material: { side: number };
  constructor(geometry: PlainGeometry, side: number = FrontSide) { super(geometry, { side }); }
}

/** InstancedMesh: one geometry, `count` instance matrices held as float32 (the instanceMatrix attribute), so each one reads back rounded as three's did. */
export class PlainInstancedMesh extends PlainMesh {
  readonly count: number;
  readonly instanceMatrix: Float32Array;
  constructor(geometry: PlainGeometry, side: number, count: number) {
    super(geometry, side);
    this.count = count;
    this.instanceMatrix = new Float32Array(count * 16);
    for (let i = 0; i < count; i++) this.instanceMatrix.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], i * 16);
  }
  setMatrixAt(i: number, m: Mat4): void { m.toArray(this.instanceMatrix as unknown as number[], i * 16); }
  getMatrixAt(i: number, out: Mat4): Mat4 { return out.fromArray(this.instanceMatrix, i * 16); }
}

// ---------------------------------------------------------------- geometry (three 0.186)

const idx = (n: number, a: number[]): Uint16Array | Uint32Array => (n > 65535 ? Uint32Array.from(a) : Uint16Array.from(a));

/** PlaneGeometry(width, height), one segment. */
export function planeGeometry(width: number, height: number): PlainGeometry {
  const widthHalf = width / 2, heightHalf = height / 2;
  const gridX = 1, gridY = 1, gridX1 = gridX + 1, gridY1 = gridY + 1;
  const segmentWidth = width / gridX, segmentHeight = height / gridY;
  const vertices: number[] = [], indices: number[] = [];
  for (let iy = 0; iy < gridY1; iy++) {
    const y = iy * segmentHeight - heightHalf;
    for (let ix = 0; ix < gridX1; ix++) {
      const x = ix * segmentWidth - widthHalf;
      vertices.push(x, -y, 0);
    }
  }
  for (let iy = 0; iy < gridY; iy++) {
    for (let ix = 0; ix < gridX; ix++) {
      const a = ix + gridX1 * iy, b = ix + gridX1 * (iy + 1), c = (ix + 1) + gridX1 * (iy + 1), d = (ix + 1) + gridX1 * iy;
      indices.push(a, b, d, b, c, d);
    }
  }
  return { positions: Float32Array.from(vertices), index: idx(vertices.length / 3, indices) };
}

/** BoxGeometry(width, height, depth), one segment per side. */
export function boxGeometry(width: number, height: number, depth: number): PlainGeometry {
  const vertices: number[] = [], indices: number[] = [];
  let numberOfVertices = 0;
  const buildPlane = (u: 'x' | 'y' | 'z', v: 'x' | 'y' | 'z', w: 'x' | 'y' | 'z', udir: number, vdir: number, pw: number, ph: number, pd: number, gridX: number, gridY: number): void => {
    const segmentWidth = pw / gridX, segmentHeight = ph / gridY;
    const widthHalf = pw / 2, heightHalf = ph / 2, depthHalf = pd / 2;
    const gridX1 = gridX + 1, gridY1 = gridY + 1;
    let vertexCounter = 0;
    const vector = { x: 0, y: 0, z: 0 };
    for (let iy = 0; iy < gridY1; iy++) {
      const y = iy * segmentHeight - heightHalf;
      for (let ix = 0; ix < gridX1; ix++) {
        const x = ix * segmentWidth - widthHalf;
        vector[u] = x * udir; vector[v] = y * vdir; vector[w] = depthHalf;
        vertices.push(vector.x, vector.y, vector.z);
        vertexCounter += 1;
      }
    }
    for (let iy = 0; iy < gridY; iy++) {
      for (let ix = 0; ix < gridX; ix++) {
        const a = numberOfVertices + ix + gridX1 * iy, b = numberOfVertices + ix + gridX1 * (iy + 1);
        const c = numberOfVertices + (ix + 1) + gridX1 * (iy + 1), d = numberOfVertices + (ix + 1) + gridX1 * iy;
        indices.push(a, b, d, b, c, d);
      }
    }
    numberOfVertices += vertexCounter;
  };
  buildPlane('z', 'y', 'x', -1, -1, depth, height, width, 1, 1); // px
  buildPlane('z', 'y', 'x', 1, -1, depth, height, -width, 1, 1); // nx
  buildPlane('x', 'z', 'y', 1, 1, width, depth, height, 1, 1); // py
  buildPlane('x', 'z', 'y', 1, -1, width, depth, -height, 1, 1); // ny
  buildPlane('x', 'y', 'z', 1, -1, width, height, depth, 1, 1); // pz
  buildPlane('x', 'y', 'z', -1, -1, width, height, -depth, 1, 1); // nz
  return { positions: Float32Array.from(vertices), index: idx(vertices.length / 3, indices) };
}

/** TetrahedronGeometry(radius), detail 0: PolyhedronGeometry's face walk (a, b, c pushed as b, c, a), each vertex normalised then scaled by the radius. Not indexed. */
export function tetrahedronGeometry(radius: number): PlainGeometry {
  const src = [1, 1, 1, -1, -1, 1, -1, 1, -1, 1, -1, -1];
  const faces = [2, 1, 0, 0, 3, 2, 1, 3, 0, 2, 3, 1];
  const buffer: number[] = [];
  const get = (i: number, out: Vec3): Vec3 => out.set(src[i * 3]!, src[i * 3 + 1]!, src[i * 3 + 2]!);
  const a = new Vec3(), b = new Vec3(), c = new Vec3();
  for (let i = 0; i < faces.length; i += 3) {
    get(faces[i]!, a); get(faces[i + 1]!, b); get(faces[i + 2]!, c);
    // subdivideFace(detail 0): v[0][0] = a lerp c at 0, v[0][1] = that lerp (b lerp c at 0) at 1, v[1][0] = a lerp c at 1
    const aj0 = a.clone().lerp(c, 0), bj0 = b.clone().lerp(c, 0);
    const v00 = aj0, v01 = aj0.clone().lerp(bj0, 1), v10 = a.clone().lerp(c, 1);
    for (const p of [v01, v10, v00]) buffer.push(p.x, p.y, p.z);
  }
  const vertex = new Vec3();
  for (let i = 0; i < buffer.length; i += 3) {
    vertex.set(buffer[i]!, buffer[i + 1]!, buffer[i + 2]!);
    vertex.normalize().multiplyScalar(radius);
    buffer[i] = vertex.x; buffer[i + 1] = vertex.y; buffer[i + 2] = vertex.z;
  }
  return { positions: Float32Array.from(buffer), index: null };
}

/** SphereGeometry(radius, widthSegments, heightSegments) over the full sphere. */
export function sphereGeometry(radius: number, widthSegments: number, heightSegments: number): PlainGeometry {
  const phiStart = 0, phiLength = Math.PI * 2, thetaStart = 0, thetaLength = Math.PI;
  const thetaEnd = Math.min(thetaStart + thetaLength, Math.PI);
  let index = 0;
  const grid: number[][] = [];
  const vertices: number[] = [], indices: number[] = [];
  for (let iy = 0; iy <= heightSegments; iy++) {
    const row: number[] = [];
    const v = iy / heightSegments;
    const theta = thetaStart + v * thetaLength;
    const y = radius * Math.cos(theta);
    const ringRadius = Math.sqrt(radius * radius - y * y);
    for (let ix = 0; ix <= widthSegments; ix++) {
      const u = ix / widthSegments;
      const phi = phiStart + u * phiLength;
      const x = -ringRadius * Math.cos(phi);
      const z = ringRadius * Math.sin(phi);
      vertices.push(x, y, z);
      row.push(index++);
    }
    grid.push(row);
  }
  for (let iy = 0; iy < heightSegments; iy++) {
    for (let ix = 0; ix < widthSegments; ix++) {
      const a = grid[iy]![ix + 1]!, b = grid[iy]![ix]!, c = grid[iy + 1]![ix]!, d = grid[iy + 1]![ix + 1]!;
      if (iy !== 0 || thetaStart > 0) indices.push(a, b, d);
      if (iy !== heightSegments - 1 || thetaEnd < Math.PI) indices.push(b, c, d);
    }
  }
  return { positions: Float32Array.from(vertices), index: idx(vertices.length / 3, indices) };
}

/** BufferGeometry.rotateX(angle): every position through Matrix4.makeRotationX, Vector3.applyMatrix4's arithmetic, stored back as float32. */
export function rotateGeometryX(g: PlainGeometry, angle: number): void {
  const c = Math.cos(angle), s = Math.sin(angle);
  // makeRotationX: e5 = c, e9 = -s, e6 = s, e10 = c, the rest the identity
  const e0 = 1, e1 = 0, e2 = 0, e3 = 0, e4 = 0, e5 = c, e6 = s, e7 = 0, e8 = 0, e9 = -s, e10 = c, e11 = 0, e12 = 0, e13 = 0, e14 = 0, e15 = 1;
  const p = g.positions;
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i]!, y = p[i + 1]!, z = p[i + 2]!;
    const w = 1 / (e3 * x + e7 * y + e11 * z + e15);
    p[i] = (e0 * x + e4 * y + e8 * z + e12) * w;
    p[i + 1] = (e1 * x + e5 * y + e9 * z + e13) * w;
    p[i + 2] = (e2 * x + e6 * y + e10 * z + e14) * w;
  }
}

/** BufferGeometry.computeBoundingBox: the min and max of the positions. */
export function computeBoundingBox(g: PlainGeometry): { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } } {
  const min = { x: Infinity, y: Infinity, z: Infinity }, max = { x: -Infinity, y: -Infinity, z: -Infinity };
  const p = g.positions;
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i]!, y = p[i + 1]!, z = p[i + 2]!;
    if (x < min.x) min.x = x; if (y < min.y) min.y = y; if (z < min.z) min.z = z;
    if (x > max.x) max.x = x; if (y > max.y) max.y = y; if (z > max.z) max.z = z;
  }
  return { min, max };
}

// ---------------------------------------------------------------- camera aim

/** Quaternion.setFromRotationMatrix (the rotation block of a column-major matrix). */
export function quatFromRotationMatrix(m: ArrayLike<number>, out = new Quat()): Quat {
  const m11 = m[0]!, m12 = m[4]!, m13 = m[8]!, m21 = m[1]!, m22 = m[5]!, m23 = m[9]!, m31 = m[2]!, m32 = m[6]!, m33 = m[10]!;
  const trace = m11 + m22 + m33;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    out.w = 0.25 / s; out.x = (m32 - m23) * s; out.y = (m13 - m31) * s; out.z = (m21 - m12) * s;
  } else if (m11 > m22 && m11 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m22 - m33);
    out.w = (m32 - m23) / s; out.x = 0.25 * s; out.y = (m12 + m21) / s; out.z = (m13 + m31) / s;
  } else if (m22 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m11 - m33);
    out.w = (m13 - m31) / s; out.x = (m12 + m21) / s; out.y = 0.25 * s; out.z = (m23 + m32) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m33 - m11 - m22);
    out.w = (m21 - m12) / s; out.x = (m13 + m31) / s; out.y = (m23 + m32) / s; out.z = 0.25 * s;
  }
  return out;
}

/** Object3D.lookAt of a camera at `eye` toward `target`, up +y: Matrix4.lookAt(eye, target, up) (z = eye - target) read as a quaternion. */
export function lookAtQuat(eye: { x: number; y: number; z: number }, target: { x: number; y: number; z: number }): Quat {
  const up = new Vec3(0, 1, 0);
  const z = new Vec3().subVectors(eye, target);
  if (z.lengthSq() === 0) z.z = 1;
  z.normalize();
  const x = new Vec3().crossVectors(up, z);
  if (x.lengthSq() === 0) {
    if (Math.abs(up.z) === 1) z.x += 0.0001; else z.z += 0.0001;
    z.normalize();
    x.crossVectors(up, z);
  }
  x.normalize();
  const y = new Vec3().crossVectors(z, x);
  const te = new Mat4().elements;
  te[0] = x.x; te[4] = y.x; te[8] = z.x;
  te[1] = x.y; te[5] = y.y; te[9] = z.y;
  te[2] = x.z; te[6] = y.z; te[10] = z.z;
  return quatFromRotationMatrix(te);
}

// ---------------------------------------------------------------- measuring helpers (the independent clearance checks of the camera tests)

/** THREE.Triangle: three corners and the closest point on the triangle to a point (Ericson, Real-Time Collision Detection 5.1.5, as three writes it). */
export class PlainTriangle {
  constructor(public a = new Vec3(), public b = new Vec3(), public c = new Vec3()) {}
  set(a: Vec3, b: Vec3, c: Vec3): this { this.a.copy(a); this.b.copy(b); this.c.copy(c); return this; }
  closestPointToPoint(p: Vec3, target: Vec3): Vec3 {
    const a = this.a, b = this.b, c = this.c;
    const vab = new Vec3().subVectors(b, a), vac = new Vec3().subVectors(c, a), vap = new Vec3().subVectors(p, a);
    const d1 = vab.dot(vap), d2 = vac.dot(vap);
    if (d1 <= 0 && d2 <= 0) return target.copy(a);
    const vbp = new Vec3().subVectors(p, b);
    const d3 = vab.dot(vbp), d4 = vac.dot(vbp);
    if (d3 >= 0 && d4 <= d3) return target.copy(b);
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) return target.copy(a).addScaledVector(vab, d1 / (d1 - d3));
    const vcp = new Vec3().subVectors(p, c);
    const d5 = vab.dot(vcp), d6 = vac.dot(vcp);
    if (d6 >= 0 && d5 <= d6) return target.copy(c);
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) return target.copy(a).addScaledVector(vac, d2 / (d2 - d6));
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
      const vbc = new Vec3().subVectors(c, b);
      return target.copy(b).addScaledVector(vbc, (d4 - d3) / ((d4 - d3) + (d5 - d6)));
    }
    const denom = 1 / (va + vb + vc);
    return target.copy(a).addScaledVector(vab, vb * denom).addScaledVector(vac, vc * denom);
  }
}

/** Each triangle of a mesh in world space (the vertex read through the mesh's `matrixWorld`), in index order. */
export function forEachWorldTriangle(mesh: PlainMesh, visit: (a: Vec3, b: Vec3, c: Vec3) => void): void {
  const pos = mesh.geometry.positions, idx = mesh.geometry.index;
  const count = idx ? idx.length : pos.length / 3;
  const at = (i: number, out: Vec3): Vec3 => { const v = idx ? idx[i]! : i; return out.set(pos[v * 3]!, pos[v * 3 + 1]!, pos[v * 3 + 2]!).applyMatrix4(mesh.matrixWorld); };
  const a = new Vec3(), b = new Vec3(), c = new Vec3();
  for (let i = 0; i + 2 < count; i += 3) visit(at(i, a), at(i + 1, b), at(i + 2, c));
}

// ---------------------------------------------------------------- ray against meshes (the independent truth of the camera / view sweeps)

export interface MeshHit {
  distance: number;
  mesh: PlainMesh;
  /** The face's geometric normal (Triangle.getNormal of the object-space corners, to world through `matrixWorld`) points against the ray. */
  frontFacing: boolean;
}

const sideOfTriangle = (mesh: PlainMesh, tri: number): number => {
  const groups = mesh.geometry.groups;
  if (groups) for (const g of groups) if (tri * 3 >= g.start && tri * 3 < g.start + g.count && g.side !== undefined) return g.side;
  return mesh.material.side;
};

/**
 * Every hit of a ray with the meshes under `roots`, nearest first: THREE.Raycaster.intersectObjects(roots, true) over plain meshes. Hidden nodes are tested, as three does. The ray is taken into
 * each mesh's object space and a triangle is tested by Ray.intersectTriangle with back-face culling per material side (FrontSide culls, BackSide reverses the winding, DoubleSide takes both).
 */
export function intersectMeshes(roots: readonly PoseNode[], origin: { x: number; y: number; z: number }, direction: { x: number; y: number; z: number }, near = 0, far = Infinity): MeshHit[] {
  const out: MeshHit[] = [];
  const o = new Vec3(origin.x, origin.y, origin.z), d = new Vec3(direction.x, direction.y, direction.z);
  const lo = new Vec3(), ld = new Vec3(), a = new Vec3(), b = new Vec3(), c = new Vec3();
  const e1 = new Vec3(), e2 = new Vec3(), nrm = new Vec3(), diff = new Vec3(), tmp = new Vec3(), pt = new Vec3();
  const intersectTriangle = (ta: Vec3, tb: Vec3, tc: Vec3, cull: boolean): number | null => {
    e1.subVectors(tb, ta); e2.subVectors(tc, ta); nrm.crossVectors(e1, e2);
    let ddn = ld.dot(nrm), sign: number;
    if (ddn > 0) { if (cull) return null; sign = 1; } else if (ddn < 0) { sign = -1; ddn = -ddn; } else return null;
    diff.subVectors(lo, ta);
    const ddqxe2 = sign * ld.dot(tmp.crossVectors(diff, e2));
    if (ddqxe2 < 0) return null;
    const dde1xq = sign * ld.dot(tmp.crossVectors(e1, diff));
    if (dde1xq < 0) return null;
    if (ddqxe2 + dde1xq > ddn) return null;
    const qdn = -sign * diff.dot(nrm);
    if (qdn < 0) return null;
    return qdn / ddn;
  };
  for (const root of roots) {
    root.traverse((node) => {
      if (!(node instanceof PlainMesh)) return;
      const inv = node.matrixWorld.clone().invert();
      lo.copy(o).applyMatrix4(inv);
      const e = inv.elements;
      ld.set(e[0]! * d.x + e[4]! * d.y + e[8]! * d.z, e[1]! * d.x + e[5]! * d.y + e[9]! * d.z, e[2]! * d.x + e[6]! * d.y + e[10]! * d.z).normalize();
      const pos = node.geometry.positions, idx = node.geometry.index;
      const count = idx ? idx.length : pos.length / 3;
      const read = (i: number, v: Vec3): Vec3 => { const k = idx ? idx[i]! : i; return v.set(pos[k * 3]!, pos[k * 3 + 1]!, pos[k * 3 + 2]!); };
      for (let i = 0; i + 2 < count; i += 3) {
        read(i, a); read(i + 1, b); read(i + 2, c);
        const side = sideOfTriangle(node, i / 3);
        const t = side === BackSide ? intersectTriangle(c, b, a, true) : intersectTriangle(a, b, c, side === FrontSide);
        if (t === null) continue;
        pt.copy(lo).addScaledVector(ld, t).applyMatrix4(node.matrixWorld);
        const distance = o.distanceTo(pt);
        if (distance < near || distance > far) continue;
        const n = new Vec3().subVectors(c, b).cross(new Vec3().subVectors(a, b)).normalize();
        const w = node.matrixWorld.elements;
        const nw = new Vec3(w[0]! * n.x + w[4]! * n.y + w[8]! * n.z, w[1]! * n.x + w[5]! * n.y + w[9]! * n.z, w[2]! * n.x + w[6]! * n.y + w[10]! * n.z).normalize();
        out.push({ distance, mesh: node, frontFacing: nw.dot(d) < 0 });
      }
    });
  }
  return out.sort((x, y) => x.distance - y.distance);
}
