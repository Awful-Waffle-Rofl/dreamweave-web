/**
 * Fixtures for the @ac/world-geom surfaceTextureSource golden test (tests/verify-world-geom-surface-source.ts) and its
 * generator (tools/wg-surfsrc-golden-gen.ts).
 *
 * The question the carved function answers: for a Surface and the per-object overrides, which texture does the renderer ask
 * the texture manager for, with which palette, and as a clip map or not. The old answer is whatever MaterialFactory's
 * createMaterialFromSurface passed to TextureManager.getTexture / getTextureWithPalette, so the goldens are the text of those
 * calls, recorded by a spy TextureManager (no DAT texture is read or decoded).
 */
import type { Surface } from '../../packages/dat-parser/src/file-types/Surface.js';

/** One override fixture: the (paletteOverride, texOverrides, paletteColors, clampUV) a caller passes. */
export interface OverrideFixture {
  label: string;
  paletteOverride: number | undefined;
  textureOverrides: Map<number, number> | undefined;
  paletteColors: number[] | undefined;
  clampUV: boolean;
}

export const PAL_OVERRIDE = 0x04000123;
export const COLORS = [0xff102030, 0xff405060, 0x00000000, 0xffffffff];
const SWAP_A = 0x05000abc;
const SWAP_B = 0x05000abd;

/** The override fixtures for one surface (they depend on its own texture id, so a hit really hits). */
export function fixturesFor(s: { origTextureId: number }): OverrideFixture[] {
  const t = s.origTextureId;
  const f = (label: string, paletteOverride: number | undefined, textureOverrides: Map<number, number> | undefined, paletteColors: number[] | undefined, clampUV = false): OverrideFixture =>
    ({ label, paletteOverride, textureOverrides, paletteColors, clampUV });
  return [
    f('plain', undefined, undefined, undefined),
    f('palette-override', PAL_OVERRIDE, undefined, undefined),
    f('palette-override-zero', 0, undefined, undefined),
    f('tex-hit', undefined, new Map([[t, SWAP_A]]), undefined),
    f('tex-miss', undefined, new Map([[t ^ 1, SWAP_B], [0x05000fff, 0x05000001]]), undefined),
    // One lookup, not a chain: the swapped id is itself a key and must not be swapped again.
    f('tex-chain', undefined, new Map([[t, SWAP_A], [SWAP_A, SWAP_B]]), undefined),
    f('colors', undefined, undefined, COLORS),
    f('colors+tex-hit', undefined, new Map([[t, SWAP_A]]), COLORS),
    f('palette-override+tex-hit', PAL_OVERRIDE, new Map([[t, SWAP_A]]), undefined),
    // An empty colour array is still "a composite palette" (the renderer tests the array, not its length).
    f('empty-colors+empty-map', undefined, new Map(), []),
    f('palette-override+colors', PAL_OVERRIDE, undefined, COLORS),
    f('plain-clamp', undefined, undefined, undefined, true),
    f('tex-hit-clamp', undefined, new Map([[t, SWAP_A]]), undefined, true),
    f('colors-clamp', undefined, undefined, COLORS, true),
  ];
}

const hex = (n: number): string => (n >>> 0).toString(16);

/** The text of one texture-manager request: what the old renderer asked for, or `-` when it asked for none. */
export type TexRequest =
  | { kind: 'none' }
  | { kind: 'plain'; textureId: number; paletteId: number | undefined; isClip: boolean; clampUV: boolean }
  | { kind: 'palette'; textureId: number; paletteColors: number[]; isClip: boolean; clampUV: boolean };

export function requestText(r: TexRequest): string {
  if (r.kind === 'none') return '-';
  if (r.kind === 'plain') return `T${hex(r.textureId)}/${r.paletteId === undefined ? '-' : hex(r.paletteId)}/${r.isClip ? 'c' : 'n'}/${r.clampUV ? 'u' : '-'}`;
  return `P${hex(r.textureId)}/${r.paletteColors.map(hex).join('.')}/${r.isClip ? 'c' : 'n'}/${r.clampUV ? 'u' : '-'}`;
}

/** A spy TextureManager: records the request createMaterialFromSurface makes and returns no texture. */
export function spyTextures(): { tm: unknown; last: () => TexRequest; reset: () => void } {
  let req: TexRequest = { kind: 'none' };
  const tm = {
    getTexture: (textureId: number, paletteId?: number, isClip = false, _kind = 'environment', clampUV = false) => {
      if (_kind !== 'environment') throw new Error(`unexpected texture kind ${_kind}`);
      req = { kind: 'plain', textureId, paletteId, isClip, clampUV };
      return null;
    },
    getTextureWithPalette: (textureId: number, paletteColors: number[], isClip = false, clampUV = false) => {
      req = { kind: 'palette', textureId, paletteColors, isClip, clampUV };
      return null;
    },
  };
  return { tm, last: () => req, reset: () => { req = { kind: 'none' }; } };
}

/** Surface type bits the synthetic set combines (SurfaceType: Base1Solid 1, Base1Image 2, Base1ClipMap 4, Translucent 0x10, Luminous 0x40, Additive 0x10000). */
const SYNTH_TYPES: Array<[string, number]> = [
  ['solid', 0x1],
  ['image', 0x2],
  ['clip', 0x4],
  ['image+clip', 0x6],
  ['image+translucent', 0x12],
  ['clip+additive', 0x10004],
  ['image+luminous', 0x42],
  ['alpha-only', 0x100],
  ['none', 0],
];

/** Hand-built Surfaces that always run (no dat): every texture-bearing combination, with and without ids. */
export function syntheticSurfaces(): Array<{ name: string; surface: Surface }> {
  const out: Array<{ name: string; surface: Surface }> = [];
  for (const [label, type] of SYNTH_TYPES) {
    for (const [idLabel, tex, pal] of [['ids', 0x06001234, 0x04000777], ['no-palette', 0x06001235, 0], ['no-texture', 0, 0x04000778], ['stale-ids', 0x06001236, 0x04000779]] as const) {
      // A solid / untextured surface never carries texture ids when read from a dat; 'stale-ids' keeps them on purpose.
      const surface = { type, origTextureId: tex, origPaletteId: pal, colorValue: 0x00aa5500, translucency: 0.25, luminosity: 0, diffuse: 1 } as Surface;
      out.push({ name: `synth-${label}-${idLabel}`, surface });
    }
  }
  return out;
}

/** The real-surface sample: ids (sorted) drawn by fixed rules from a portal's 0x08 range. Pure over (ids, types). */
export function sampleRealSurfaceIds(ids: readonly number[], read: (id: number) => Surface | null): number[] {
  const sorted = [...ids].sort((a, b) => a - b);
  const pick = new Set<number>();
  const stride = Math.max(1, Math.floor(sorted.length / 120));
  for (let i = 0; i < sorted.length; i += stride) pick.add(sorted[i]);
  const clip: number[] = [];
  const palettized: number[] = [];
  for (const id of sorted) {
    const s = read(id);
    if (!s) continue;
    if ((s.type & 0x4) !== 0) clip.push(id);
    else if ((s.type & 0x2) !== 0 && s.origPaletteId !== 0) palettized.push(id);
  }
  const take = (list: number[], n: number): void => {
    const st = Math.max(1, Math.floor(list.length / n));
    for (let i = 0; i < list.length; i += st) pick.add(list[i]);
  };
  take(clip, 45);
  take(palettized, 45);
  return [...pick].sort((a, b) => a - b);
}
