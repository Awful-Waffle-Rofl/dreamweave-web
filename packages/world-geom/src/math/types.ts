/** A writable fixed-size tuple: a Float64Array, a number[] or any indexable of numbers. Math functions write into `out` and return it. */
export type Out = { [i: number]: number; readonly length: number };
/** A readable tuple (vec3 and box/sphere data share this shape). */
export type In = ArrayLike<number>;

/*
 * Layouts (all three-compatible):
 *   vec3    [x, y, z]
 *   quat    [x, y, z, w]
 *   mat4    16 numbers, COLUMN-MAJOR (element i of three's Matrix4.elements)
 *   box3    [minX, minY, minZ, maxX, maxY, maxZ]; empty = min +Infinity, max -Infinity
 *   sphere  [cx, cy, cz, radius]
 * `out` may alias an input unless a function says otherwise.
 */
