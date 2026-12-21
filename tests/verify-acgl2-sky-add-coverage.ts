/**
 * The yellow moon's box (Moon B, GfxObj 0x01001f6a) against the orange moon (Moon A, 0x01001f67): both are arc objects the sky draws through the same additive blend (SRC_ALPHA, ONE), so
 * what one sky fragment does to the target is its colour times the alpha `skyOutAlpha` gives it, and its alpha squared added to the target's alpha.
 *
 * Read from client_portal.dat (the dat block below checks the same values when the dats are present):
 *   Moon A: ONE surface, 0x080000d2, type 0x4 (a clip map). Corner texels (0, 0, 0, 0): alpha 0 outside the disc.
 *   Moon B: a disc surface 0x080000d6 (type 0x4, a clip map: corners (0, 0, 0, 0), as Moon A) and the halo 0x080000d7, type 0x10102 (Additive | Alpha | Base1Image), texture 0x05001a6e,
 *           128 x 128 R8G8B8: no alpha channel, so every texel decodes with alpha 255, the corners (0, 0, 0, 255).
 * SkyPass draws both moon objects (every arc) through the ADD pipeline whatever the surface bit says, and tells the program so (`u_skyBlendAdd`, pinned in verify-acgl2-sky-pass.ts).
 * So the orange moon's corners leave the target untouched whatever colour the fragment stage computes there, and the yellow halo's corners added whatever it computed, over the whole quad:
 * PR #849 made that colour exactly black under the vivid grade, which held on the driver it measured and not on the owner's.
 *
 * Pinned by running the shipped GLSL (`GLSL_SKY_OUT_ALPHA`) through a model of the blend:
 *   1. a halo corner reaches the target exactly as an orange-moon corner does (nothing, colour and alpha), for ANY fragment colour, including the lifted grey that made the box;
 *   2. the halo's glow (any texel at or above SKY_ADD_COVER_FULL) keeps its full weight, so its colour is what it was; the faint tail ramps;
 *   3. the rule follows the draw's blend, not the surface bit: a colour-only texel on a surface WITHOUT the additive bit, drawn additively (an arc), gets the same colour-derived coverage;
 *      a clip map drawn additively (both discs) keeps alpha 0 at its corners and full weight where lit; a draw that is NOT additive keeps texel alpha times opacity; the base sky stays opaque;
 *   4. CONTROL: the same black opaque texel drawn with the alpha blend still covers (alpha 1), so it is the additive-blend rule that empties the halo corner, not a blanket black-is-transparent.
 * The program wiring on a real driver (the shipped sky program leaves a cleared target untouched under such a quad) is the GL smoke's `sky add coverage` block (tools/lib/acgl2-smoke-page.ts).
 */
import { describe, expect, it } from 'vitest';
import { GLSL_SKY_OUT_ALPHA, SKY_ADD_COVER_FULL } from '../packages/acgl2/src/shaders/sky.js';
import { glslFunction } from './_harness/glslEval.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { existsSync } from 'node:fs';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { Surface, SurfaceType } from '../packages/dat-parser/src/file-types/Surface.js';
import { TextureDecoder } from '../packages/world-geom/src/TextureDecoder.js';

const outAlpha = glslFunction(GLSL_SKY_OUT_ALPHA) as (texel: number[], additive: number, opacity: number, base: number) => number;

type Px = { rgb: [number, number, number]; a: number };
/** The sky's additive blend (SRC_ALPHA, ONE for colour and alpha), one fragment over the target. */
function blendAdd(dst: Px, fragRgb: readonly number[], fragA: number): Px {
  return { rgb: [dst.rgb[0] + fragRgb[0] * fragA, dst.rgb[1] + fragRgb[1] * fragA, dst.rgb[2] + fragRgb[2] * fragA], a: Math.min(1, dst.a + fragA * fragA) };
}

const SKY: Px = { rgb: [0.05, 0.07, 0.12], a: 0.6 };
/** Colours the fragment stage might hand the blend at a black corner: exact black, the vivid shadow lift (about 6 of 255, PR #849), a driver's precision residue, a bright error. */
const FRAG_AT_BLACK: number[][] = [[0, 0, 0], [6 / 255, 6 / 255, 6 / 255], [1 / 255, 0.5 / 255, 1 / 255], [0.3, 0.3, 0.3]];

const MOON_A_CORNER = [0, 0, 0, 0];   // 0x080000d2 (clip map)
const HALO_CORNER = [0, 0, 0, 1];     // 0x080000d7 (additive, R8G8B8: opaque)

describe('skyOutAlpha: the yellow halo\'s corners take the orange moon\'s path', () => {
  it('a halo corner adds nothing to the target, colour or alpha, whatever colour the fragment carries: exactly what an orange-moon corner does', () => {
    for (const frag of FRAG_AT_BLACK) {
      for (const opacity of [1, 0.6]) {
        const orange = blendAdd(SKY, frag, outAlpha(MOON_A_CORNER, 1, opacity, 0)); // an arc: drawn additively
        const yellow = blendAdd(SKY, frag, outAlpha(HALO_CORNER, 1, opacity, 0));
        expect(orange).toEqual(SKY);
        expect(yellow, `frag ${frag} opacity ${opacity}`).toEqual(SKY);
      }
    }
  });

  it('the halo\'s glow keeps its full weight (its colour reaches the target as before) at and above SKY_ADD_COVER_FULL; the faint tail ramps to 0 at black', () => {
    for (const v of [SKY_ADD_COVER_FULL, 12 / 255, 0.5, 1]) {
      expect(outAlpha([v, v * 0.7, 0, 1], 1, 1, 0)).toBe(1);
      expect(outAlpha([v, v * 0.7, 0, 1], 1, 0.4, 0)).toBeCloseTo(0.4, 12);
    }
    const half = outAlpha([SKY_ADD_COVER_FULL / 2, 0, 0, 1], 1, 1, 0);
    expect(half).toBeCloseTo(0.5, 6);
    // continuous: no step anywhere on the ramp (a step would draw the edge of the coverage as a ring)
    let last = 0;
    for (let i = 0; i <= 64; i++) { const a = outAlpha([(i / 64) * 2 * SKY_ADD_COVER_FULL, 0, 0, 1], 1, 1, 0); expect(a - last).toBeLessThanOrEqual(1 / 32 + 1e-9); expect(a).toBeGreaterThanOrEqual(last); last = a; }
  });

  it('the rule follows the draw\'s blend, not the surface bit: a colour-only texel on a surface WITHOUT the additive bit, drawn additively (an arc), gets colour-derived coverage', () => {
    // SkyPass draws an arc on the ADD pipeline whatever its surface's additive bit says (u_skyBlendAdd 1 for it: verify-acgl2-sky-pass.ts), so the coverage cannot wait for the bit
    expect(outAlpha(HALO_CORNER, 1, 1, 0)).toBe(0);
    expect(blendAdd(SKY, FRAG_AT_BLACK[1], outAlpha(HALO_CORNER, 1, 1, 0))).toEqual(SKY);
    expect(outAlpha([0.4, 0.3, 0.1, 1], 1, 1, 0)).toBe(1);
  });

  it('a clip map drawn additively (Moon A, Moon B\'s disc) keeps alpha 0 at its corners and full weight where lit; a draw that is not additive keeps its texel alpha times the opacity; the base sky stays opaque', () => {
    expect(outAlpha([0.8, 0.45, 0.32, 1], 1, 1, 0)).toBe(1);
    expect(outAlpha([0.8, 0.45, 0.32, 1], 1, 0.3, 0)).toBeCloseTo(0.3, 12);
    expect(outAlpha(MOON_A_CORNER, 1, 1, 0)).toBe(0);
    for (const t of [[0.8, 0.45, 0.32, 1], [0.1, 0.1, 0.03, 1], [0, 0, 0, 0], [0.2, 0.2, 0.2, 0.5]]) {
      expect(outAlpha(t, 0, 1, 0)).toBe(t[3]);
      expect(outAlpha(t, 0, 0.3, 0)).toBeCloseTo(t[3] * 0.3, 12);
    }
    expect(outAlpha([0, 0, 0, 0], 0, 0.2, 1)).toBe(1);
    expect(outAlpha([0, 0, 0, 1], 1, 0.2, 1)).toBe(1);
  });

  it('CONTROL: the same black opaque texel drawn with the alpha blend still covers and would add the lifted grey (so the halo result above is the additive-blend rule, and the blend model can fail)', () => {
    const lift = FRAG_AT_BLACK[1];
    expect(outAlpha(HALO_CORNER, 0, 1, 0)).toBe(1);
    const covered = blendAdd(SKY, lift, outAlpha(HALO_CORNER, 0, 1, 0));
    expect(covered.rgb[0]).toBeGreaterThan(SKY.rgb[0] + 5 / 255);
    expect(covered.a).toBe(1);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('the two moons in client_portal.dat (the facts the header states)', () => {
  it('Moon A and Moon B\'s disc are clip maps whose border texels are alpha 0; Moon B\'s halo is an additive colour-only surface whose border is opaque and (near) black, so its border texels get no coverage', () => {
    const db = openDat(DAT_PATHS.portal);
    const dec = new TextureDecoder(db, 16, null);
    const surfaces = (gfx: number): Surface[] => new GfxObj(new DatReader(db.getFileData(gfx)!)).surfaces.map((sid) => Surface.read(new DatReader(db.getFileData(sid)!)));
    const border = (s: Surface): number[][] => {
      const img = dec.getRGBA(s.origTextureId, s.origPaletteId || undefined, (s.type & SurfaceType.Base1ClipMap) !== 0)!;
      const out: number[][] = [];
      for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
        if (y !== 0 && y !== img.height - 1 && x !== 0 && x !== img.width - 1) continue;
        const k = (y * img.width + x) * 4; out.push([img.data[k] / 255, img.data[k + 1] / 255, img.data[k + 2] / 255, img.data[k + 3] / 255]);
      }
      return out;
    };
    const [a] = surfaces(0x01001f67);
    const [bDisc, bHalo] = surfaces(0x01001f6a);
    expect(a.type & SurfaceType.Additive).toBe(0);
    expect(bDisc.type & SurfaceType.Additive).toBe(0);
    expect(bHalo.type & SurfaceType.Additive).not.toBe(0);
    for (const t of border(a)) expect(outAlpha(t, 1, 1, 0)).toBe(0); // every moon batch is drawn additively (an arc)
    for (const t of border(bDisc)) expect(outAlpha(t, 1, 1, 0)).toBe(0);
    const halo = border(bHalo);
    expect(halo.every((t) => t[3] === 1)).toBe(true); // opaque: without the coverage rule every border fragment covers
    const corners = [halo[0], halo[127], halo[halo.length - 128], halo[halo.length - 1]];
    for (const t of corners) expect(outAlpha(t, 1, 1, 0)).toBe(0); // the four corner texels: black, so no coverage
  });
});
