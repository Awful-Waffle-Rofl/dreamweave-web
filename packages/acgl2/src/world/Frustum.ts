/**
 * View-frustum culling on f64 world-space spheres, with no allocation per test.
 *
 * `setFromViewProj` extracts the six clip planes of `proj * view` (Gribb-Hartmann; the matrices are column-major, the view is the
 * f64 world-to-camera matrix the host gives `FrameInput.view`, the projection the f32 one) and normalises them, so `sphereVisible`
 * is a signed-distance test in WORLD units. The planes are in absolute world space (f64), not camera-relative: a sphere that is
 * 40 km from the origin still tests exactly.
 */
export class Frustum {
  /** 6 planes x (a, b, c, d); a*x + b*y + c*z + d >= 0 is inside. Left, right, bottom, top, near, far. */
  readonly planes = new Float64Array(24);

  setFromViewProj(view: ArrayLike<number>, proj: ArrayLike<number>): void {
    // m = proj * view (column-major), rows we need: row0..row3 as 4-vectors.
    const m = M;
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        let s = 0;
        for (let k = 0; k < 4; k++) s += proj[k * 4 + r] * view[c * 4 + k];
        m[c * 4 + r] = s;
      }
    }
    const p = this.planes;
    for (let c = 0; c < 4; c++) {
      const r0 = m[c * 4], r1 = m[c * 4 + 1], r2 = m[c * 4 + 2], r3 = m[c * 4 + 3];
      p[c] = r3 + r0;        // left
      p[4 + c] = r3 - r0;    // right
      p[8 + c] = r3 + r1;    // bottom
      p[12 + c] = r3 - r1;   // top
      p[16 + c] = r3 + r2;   // near
      p[20 + c] = r3 - r2;   // far
    }
    for (let i = 0; i < 6; i++) {
      const o = i * 4;
      const len = Math.sqrt(p[o] * p[o] + p[o + 1] * p[o + 1] + p[o + 2] * p[o + 2]) || 1;
      p[o] /= len; p[o + 1] /= len; p[o + 2] /= len; p[o + 3] /= len;
    }
  }

  /** True unless the sphere lies entirely outside one plane. */
  sphereVisible(x: number, y: number, z: number, r: number): boolean {
    const p = this.planes;
    for (let i = 0; i < 24; i += 4) {
      if (p[i] * x + p[i + 1] * y + p[i + 2] * z + p[i + 3] < -r) return false;
    }
    return true;
  }
}

/** `sphereVisible` for a sphere held in `b` (x, y, z, radius): the arguments are read from a typed array, so a caller with computed doubles boxes none of them (a call with computed doubles it cannot inline allocates; README "Allocation rules"). */
export function sphereVisibleIn(f: Frustum, b: Float64Array): boolean {
  const p = f.planes, x = b[0], y = b[1], z = b[2], r = b[3];
  for (let i = 0; i < 24; i += 4) {
    if (p[i] * x + p[i + 1] * y + p[i + 2] * z + p[i + 3] < -r) return false;
  }
  return true;
}

const M = new Float64Array(16);
