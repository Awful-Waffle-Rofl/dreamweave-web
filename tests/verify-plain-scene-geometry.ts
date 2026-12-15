import { describe, expect, it } from 'vitest';
import { Mat4 } from '@ac/world-geom/math/mat4obj.js';
import {
  PlainMesh, PoseNode, boxGeometry, lookAtQuat, planeGeometry, rotateGeometryX, sphereGeometry, tetrahedronGeometry, type PlainGeometry,
} from './_harness/plainScene.js';

/**
 * tests/_harness/plainScene.ts builds what three 0.186.1 built (geometry vertex and index arrays, Object3D matrix chains, a camera's lookAt), because the committed camera boom, collision and pick
 * goldens were recorded from three objects and only match bit for bit when the plain builders give the same numbers. Every expected value here was read ONCE from real three 0.186.1
 * (a throwaway script, three is not a dependency any more): a hash of the position bytes (float32, FNV-1a over the IEEE bytes), a hash of the index list, and the two lengths; the matrix
 * and quaternion lines are three's elements as exact text. Do not regenerate them from plainScene.
 */
const fnv = (nums: ArrayLike<number>, f32: boolean): string => {
  let h = 0x811c9dc5 >>> 0;
  const view = new DataView(new ArrayBuffer(8));
  for (let i = 0; i < nums.length; i++) {
    if (f32) view.setFloat32(0, nums[i]!); else view.setFloat64(0, nums[i]!);
    for (let k = 0; k < (f32 ? 4 : 8); k++) { h ^= view.getUint8(k); h = Math.imul(h, 0x01000193) >>> 0; }
  }
  return h.toString(16).padStart(8, '0');
};
const rowOf = (name: string, g: PlainGeometry): [string, string, string, number, number] =>
  [name, fnv(g.positions, true), fnv(Float64Array.from(g.index ?? []), false), g.positions.length, g.index?.length ?? 0];

const THREE_ROWS: ReadonlyArray<[string, string, string, number, number]> = [
  ['plane 6x6', '00731885', '95d266dd', 12, 6],
  ['plane 30x10', '9d663565', '95d266dd', 12, 6],
  ['plane 1.2x1.2', '65be3095', '95d266dd', 12, 6],
  ['box 3x3x3', '2d619d85', '1c1a5189', 72, 36],
  ['box 1x5x1', 'cc739845', '1c1a5189', 72, 36],
  ['box 1.5x1.5x1.5', 'd4899585', '1c1a5189', 72, 36],
  ['tetrahedron r0.6', '35f6534d', '811c9dc5', 36, 0],
  ['tetrahedron r1', '638b3f3d', '811c9dc5', 36, 0],
  ['sphere r0.7 10x8', '3cba5af7', '48deb186', 297, 420],
  ['sphere r0.4 10x8', '79de5fa5', '48deb186', 297, 420],
  ['plane 20x20 rotateX -pi/2', '310a065d', '95d266dd', 12, 6],
  ['plane 6x6 rotateX 0.35', 'bb3c47c5', '95d266dd', 12, 6],
];

describe('plainScene builds three 0.186.1\'s geometry, bit for bit', () => {
  it('plane, box, tetrahedron, sphere and rotateX give three\'s position and index bytes', () => {
    const rot20 = planeGeometry(20, 20); rotateGeometryX(rot20, -Math.PI / 2);
    const rot6 = planeGeometry(6, 6); rotateGeometryX(rot6, 0.35);
    const built = [
      rowOf('plane 6x6', planeGeometry(6, 6)), rowOf('plane 30x10', planeGeometry(30, 10)), rowOf('plane 1.2x1.2', planeGeometry(1.2, 1.2)),
      rowOf('box 3x3x3', boxGeometry(3, 3, 3)), rowOf('box 1x5x1', boxGeometry(1, 5, 1)), rowOf('box 1.5x1.5x1.5', boxGeometry(1.5, 1.5, 1.5)),
      rowOf('tetrahedron r0.6', tetrahedronGeometry(0.6)), rowOf('tetrahedron r1', tetrahedronGeometry(1)),
      rowOf('sphere r0.7 10x8', sphereGeometry(0.7, 10, 8)), rowOf('sphere r0.4 10x8', sphereGeometry(0.4, 10, 8)),
      rowOf('plane 20x20 rotateX -pi/2', rot20), rowOf('plane 6x6 rotateX 0.35', rot6),
    ];
    expect(built).toEqual(THREE_ROWS);
  });

  it('a three-level Object3D chain (Euler XYZ, axis-angle, mirrored and non-uniform scales) composes the matrixWorld three gave', () => {
    const chain = new PoseNode(), c1 = new PlainMesh({ positions: new Float32Array(0), index: null }), c2 = new PlainMesh({ positions: new Float32Array(0), index: null });
    chain.add(c1); c1.add(c2);
    chain.position.set(3.5, -1.25, 9); chain.setEuler(0.4, 0.9, 0.2); chain.scale.set(-1, 1, 1.5);
    c1.position.set(0.5, 2, -3); c1.setEuler(-Math.PI / 2, 0.3, 0); c1.scale.set(2, 0.5, 3);
    c2.position.set(1, 1, 1); c2.quaternion.setFromAxisAngle({ x: 0, y: 1, z: 0 }, 0.7); c2.scale.set(1.1, 1.1, 1.1);
    chain.updateMatrixWorld(true);
    expect(c2.matrixWorld.elements.map(String).join(',')).toBe('-0.28435374382763756,-2.60096149329263,-0.7106276461741021,0,-0.6462447004426736,0.19970471681035848,-0.47234607358742087,0,-1.5253310032750125,0.6657842480890119,2.368384950281059,0,-3.1491407439683865,2.0316989536233314,10.31491032361101,1');
    expect(new Mat4().copy(c2.matrixWorld).elements).toHaveLength(16);
  });

  it('a camera\'s lookAt gives three\'s quaternion', () => {
    const q = lookAtQuat({ x: 12.5, y: 14, z: -3 }, { x: 20, y: 1, z: 4 });
    expect([q.x, q.y, q.z, q.w].map(String).join(',')).toBe('0.17383866549653712,0.825303856711025,0.40004083451307,-0.35863769071080287');
  });
});
