/**
 * Three-free shapes the world-marker overlays hand to the marker record (packages/world-geom/src/records/markers.ts): plain typed arrays wound counter-clockwise for the unmirrored
 * right-handed view, as `MarkerRecord.defineMesh` expects.
 */

export interface FlatMesh { positions: Float32Array; normals: Float32Array; indices: Uint32Array }

/**
 * A flat ring lying on the ground (the XZ plane, facing +Y) of `inner` and `outer` radius in `segments` steps: what three's `RingGeometry(inner, outer, segments)` turned -90 degrees
 * about X gave (the vertex and index order are three's, so the triangle count is too: 2 x segments). Centred on the origin; the item places it.
 */
export function flatRing(inner: number, outer: number, segments: number): FlatMesh {
  const n = 2 * (segments + 1);
  const positions = new Float32Array(n * 3), normals = new Float32Array(n * 3), indices = new Uint32Array(segments * 6);
  let v = 0;
  for (let j = 0; j <= 1; j++) {
    const r = j === 0 ? inner : outer;
    for (let i = 0; i <= segments; i++) {
      const a = (i / segments) * Math.PI * 2;
      // RingGeometry's (x, y, 0) after the -90 degree X turn: (x, z, -y)
      positions[v * 3] = r * Math.cos(a); positions[v * 3 + 1] = 0; positions[v * 3 + 2] = -(r * Math.sin(a));
      normals[v * 3 + 1] = 1;
      v++;
    }
  }
  let k = 0;
  for (let i = 0; i < segments; i++) {
    const a = i, b = i + segments + 1, c = i + segments + 2, d = i + 1;
    indices[k++] = a; indices[k++] = b; indices[k++] = d;
    indices[k++] = b; indices[k++] = c; indices[k++] = d;
  }
  return { positions, normals, indices };
}

const toLinear = (c: number): number => (c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4));

/** An sRGB colour, as '#rrggbb' or a 0xrrggbb number, as the LINEAR r, g, b the record's items carry (what a three material's `color` held). */
export function linearOfHex(hex: string | number): [number, number, number] {
  const v = typeof hex === 'number' ? hex : parseInt(hex.slice(1), 16);
  return [toLinear(((v >> 16) & 255) / 255), toLinear(((v >> 8) & 255) / 255), toLinear((v & 255) / 255)];
}
