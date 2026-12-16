/**
 * The JS mirror of the `cell` program's vertex light (`GLSL_CELL_LIGHT` in cell.ts), line for line, in f64: what tests and the real-GL smoke
 * compute the expected pixel from. Positions are in ANY common frame (the shader's is camera-relative; the term only uses differences).
 *
 * The per-light term is retail's D3D hardware light (`PrimD3DRender::config_hardware_light` @ 0059ad30): Diffuse = colour * intensity,
 * Range = falloff * 1.5, attenuation (0, 1, 0): `Diffuse * max(0, N.L) / d` inside Range and nothing at or beyond it. tests/verify-acgl2-cell-light.ts
 * pins this function against `@ac/world-geom` lightingMath's `retailHardwarePointLight` over a grid, so a change to either side fails there.
 */
export type Rgb = [number, number, number];

/** One light as the Lights block holds it: `col` is colour * intensity, `range` is falloff * 1.5, static lights are skipped by the cell program. */
export interface MirrorLight {
  pos: ArrayLike<number>;
  col: ArrayLike<number>;
  range: number;
  isStatic: boolean;
}

/** One light's contribution at a vertex (before any clamp). */
export function hardwareLightTerm(vertex: ArrayLike<number>, normal: ArrayLike<number>, light: MirrorLight): Rgb {
  const dx = light.pos[0] - vertex[0], dy = light.pos[1] - vertex[1], dz = light.pos[2] - vertex[2];
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (d >= light.range || d <= 0) return [0, 0, 0];
  const f = Math.max(0, (normal[0] * dx + normal[1] * dy + normal[2] * dz) / d) / d;
  return [light.col[0] * f, light.col[1] * f, light.col[2] * f];
}

/**
 * `cellLight`: clamp(baked + ambient + the set's dynamic lights, 0, 1). `set` holds light indices (-1 / out of range ends it); static lights are skipped.
 * `object` = the part is an object standing in a cell (light set channel >= LIGHT_SET_OBJECT_BASE - 1): no baked colour, ambient times `objectScale`
 * (Frame.ambient.w), static lights are read too. `ambientScale` (Frame.ambient.w) multiplies the ambient of CELL GEOMETRY (default 1): retail has one render
 * ambient for a cell's walls and its objects alike (`SetWorldAmbientLight` @ 004530a0), so a SeenOutside cell's walls carry the object-scaled value.
 */
export function cellVertexLight(
  vertex: ArrayLike<number>, normal: ArrayLike<number>, baked: ArrayLike<number>, ambient: ArrayLike<number>,
  lights: readonly MirrorLight[], set: ArrayLike<number> | null, object?: { scale: number }, ambientScale = 1, diffuse = 1,
): Rgb {
  const as = object ? object.scale : ambientScale;
  const sum: Rgb = object ? [ambient[0] * as, ambient[1] * as, ambient[2] * as] : [baked[0] + ambient[0] * as, baked[1] + ambient[1] * as, baked[2] + ambient[2] * as];
  if (set) {
    for (let k = 0; k < 8 && k < set.length; k++) {
      const idx = set[k];
      if (idx < 0 || idx >= lights.length) break;
      const l = lights[idx];
      if (l.isStatic && !object) continue;
      const t = hardwareLightTerm(vertex, normal, l);
      sum[0] += t[0] * diffuse; sum[1] += t[1] * diffuse; sum[2] += t[2] * diffuse;
    }
  }
  return [Math.min(1, Math.max(0, sum[0])), Math.min(1, Math.max(0, sum[1])), Math.min(1, Math.max(0, sum[2]))];
}

/**
 * `cellDelayedObjectLight`: the light of an object's clip / alpha batch in a cell (retail draws it from the delayed list under `useSunlightSet(1)`, see
 * `GLSL_CELL_DELAYED_LIGHT` in cell.ts): clamp(ambient * ambientScale + sunColor * clamp(N.sunDir, 0, 1) * diffuse, 0, 1). No point light, no baked colour.
 */
export function cellDelayedObjectLight(normal: ArrayLike<number>, ambient: ArrayLike<number>, ambientScale: number, sunColor: ArrayLike<number>, sunDir: ArrayLike<number>, diffuse = 1): Rgb {
  const ndl = Math.min(1, Math.max(0, normal[0] * sunDir[0] + normal[1] * sunDir[1] + normal[2] * sunDir[2]));
  const c = (i: number): number => Math.min(1, Math.max(0, ambient[i] * ambientScale + sunColor[i] * ndl * diffuse));
  return [c(0), c(1), c(2)];
}

/** The retail colour step for one fragment: texel * clamp(light + emissive), per channel (gamma space). */
export function cellShade(texel: ArrayLike<number>, light: ArrayLike<number>, emissive = 0): Rgb {
  const c = (i: number): number => texel[i] * Math.min(1, Math.max(0, light[i] + emissive));
  return [c(0), c(1), c(2)];
}
