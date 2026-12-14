/**
 * Dungeon 3D View shapes: the small meshes the view draws besides the dungeon (the player's arrow and ring, a pin's beam, gem and base ring), as plain
 * positions and triangle indices in the view's scene frame (y up, north at -Z; `dungeonFrame.ts`). Pure data: no three.js and no GL.
 * Each one is the geometry the three.js view built (ConeGeometry rotated onto -Z, RingGeometry laid flat, an open CylinderGeometry stood on the ground, an
 * OctahedronGeometry), so the picture is the same one.
 */

export interface Shape { positions: number[]; indices: number[] }

/** A cone pointing along -Z (north): base radius `radius` at z = +height / 2, apex at z = -height / 2, with its base capped. */
export function coneAlongNorth(radius: number, height: number, segments: number): Shape {
  const positions: number[] = [];
  const indices: number[] = [];
  const h = height / 2;
  positions.push(0, 0, -h); // 0: the apex
  positions.push(0, 0, h); // 1: the centre of the base
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    positions.push(Math.sin(a) * radius, Math.cos(a) * radius, h);
  }
  for (let i = 0; i < segments; i++) {
    const a = 2 + i, b = 2 + ((i + 1) % segments);
    indices.push(0, a, b); // the side
    indices.push(1, b, a); // the base
  }
  return { positions, indices };
}

/** A flat ring in the ground plane (y = 0) between the radii, as a strip of quads. */
export function flatRing(inner: number, outer: number, segments: number): Shape {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
    positions.push(c * inner, 0, -s * inner, c * outer, 0, -s * outer);
  }
  for (let i = 0; i < segments; i++) {
    const a = i * 2, b = a + 1, c = a + 2, d = a + 3;
    indices.push(a, b, d, a, d, c);
  }
  return { positions, indices };
}

/** An open cylinder standing on the ground (y from 0 to `height`). */
export function openCylinder(radius: number, height: number, segments: number): Shape {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2, x = Math.sin(a) * radius, z = Math.cos(a) * radius;
    positions.push(x, height, z, x, 0, z);
  }
  for (let i = 0; i < segments; i++) {
    const a = i * 2, b = a + 1, c = a + 2, d = a + 3;
    indices.push(a, b, d, a, d, c);
  }
  return { positions, indices };
}

/** A regular octahedron of circumradius `radius`, centred on the origin. */
export function octahedron(radius: number): Shape {
  const r = radius;
  const positions = [r, 0, 0, -r, 0, 0, 0, r, 0, 0, -r, 0, 0, 0, r, 0, 0, -r];
  const indices = [0, 2, 4, 2, 1, 4, 1, 3, 4, 3, 0, 4, 2, 0, 5, 1, 2, 5, 3, 1, 5, 0, 3, 5];
  return { positions, indices };
}

/** Scene frame (x, y, z) to the renderer's own (x, y, -z): the one reflection that lets acgl2's mirrored projection show the scene as a right-handed camera would. */
export function sceneToWorldInto(out: Float32Array | number[], from: ArrayLike<number>): void {
  for (let i = 0; i + 2 < from.length; i += 3) { out[i] = from[i]; out[i + 1] = from[i + 1]; out[i + 2] = -from[i + 2]; }
}
