/**
 * @ac/world-geom resolveSetupParts - the three.js-free part resolution, extracted from SetupModelRenderer.buildSetupMesh
 * (acgl2 M3 prep: the three.js renderer and acgl2 resolve a creature's or player's parts from ONE copy).
 *
 * The pinned values in tests/_harness/worldGeomSetupPartsGoldenValues.ts were recorded from the ORIGINAL buildSetupMesh by
 * tools/wg-setupparts-golden-gen.ts at the pre-extraction commit, never by the code under test, over:
 *  - 5 hand-built Setups x 8 variants (always run): the full per-part line text;
 *  - 20 real Setups x up to 10 variants (need the dats): a digest of the lines and a readable summary. Eight are player races
 *    (the Setups most ClothingTables dress), six have never-drawn placeholder parts, three have a never-drawn part that a
 *    holding location or connection point exempts, three are plain. ObjDescs come from real ClothingTables.
 * Each case is checked twice: through the renderer (SetupModelRenderer over a spy ModelRenderer) and through the pure function.
 * See tests/_harness/worldGeomSetupPartsGrids.ts for the line format.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
import { resolveSetupParts, anchoredPartIndices, type SetupPartsSource } from '@ac/world-geom/setupParts.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import * as G from './_harness/worldGeomSetupPartsGrids.js';
import { REAL_SETUP_GOLDEN, SYNTH_SETUP_GOLDEN } from './_harness/worldGeomSetupPartsGoldenValues.js';

/** resolveSetupParts over a variant's arguments: the lod only when the variant wires one. */
function resolveVia(setup: SetupPartsSource, lod: G.LodLike | null, v: G.Variant) {
  return resolveSetupParts(setup, v.placementKey, { partChanges: v.partChanges, perPartTextureOverrides: v.perPartTextureOverrides }, v.withLod ? (lod as never) : null, v.elideNeverDrawn);
}

/** The pure path, written as the renderer's lines (the lod-attached line is the renderer's own business). */
function pureLines(setup: SetupPartsSource, lod: G.LodLike | null, v: G.Variant): string[] {
  return G.linesFromResolved(resolveVia(setup, lod, v), v);
}

describe('@ac/world-geom resolveSetupParts - hand-built Setups vs the pre-extraction renderer', () => {
  const cases = G.syntheticCases();

  it('pins every hand-built Setup and variant (the golden table is complete)', () => {
    expect(cases.map((c) => c.name).sort()).toEqual(Object.keys(SYNTH_SETUP_GOLDEN).sort());
    for (const c of cases) expect(c.variants.map((v) => v.name).sort()).toEqual(Object.keys(SYNTH_SETUP_GOLDEN[c.name]).sort());
  });

  for (const c of cases) {
    for (const v of c.variants) {
      it(`${c.name} / ${v.name}: the renderer builds exactly what the old build built`, () => {
        expect(G.linesViaRenderer(null, c.id, c.setup, new G.FakeLod(), v)).toEqual(SYNTH_SETUP_GOLDEN[c.name][v.name]);
      });
      it(`${c.name} / ${v.name}: the pure function resolves exactly what the old build built`, () => {
        expect(pureLines(c.setup as unknown as SetupPartsSource, new G.FakeLod(), v)).toEqual(SYNTH_SETUP_GOLDEN[c.name][v.name].slice(0, -1));
      });
    }
  }

  it('positive controls: the fixtures reach elision, the anchored exemption, swaps, per-part textures and the missing-key fallback', () => {
    const lines = (c: string, v: string): string[] => SYNTH_SETUP_GOLDEN[c][v];
    const kind = (l: string): string => l.split('|')[2];
    const elided = (c: string, v: string): number[] => lines(c, v).filter((l) => kind(l) === 'E').map((l) => Number(l.split('|')[0]));
    expect(elided('synth-mixed', 'elide')).toEqual([1, 3, 5]);
    expect(elided('synth-mixed', 'no-elide')).toEqual([]);
    expect(elided('synth-mixed', 'no-lod')).toEqual([]);
    expect(elided('synth-anchored', 'elide')).toEqual([3]);                        // holding location on 1, connection point on 5
    expect(elided('synth-all-never', 'elide')).toEqual([0, 1, 3]);                 // part 2 is anchored
    expect(elided('synth-mixed', 'swap')).toEqual([0, 3, 5]);                      // part 1 became real, part 0 a never-drawn GfxObj
    expect(lines('synth-mixed', 'tex+palette').some((l) => l.includes('|5000001>5000002|'))).toBe(true);   // part 0 is real
    expect(lines('synth-mixed', 'tex+palette').some((l) => l.includes('|5000007>5000008|'))).toBe(false);  // part 5 is elided: its changes never reach createMesh
    expect(lines('synth-mixed', 'tex+palette').filter((l) => kind(l) === 'E').every((l) => l.split('|')[3] === '-')).toBe(true);
    expect(lines('synth-mixed', 'missing-key-falls-back')[0]).not.toBe(lines('synth-mixed', 'elide')[0]);   // key 0x99 -> the Default frames, not Resting
    expect(lines('synth-no-frames', 'elide')[0].split('|')[4]).toBe('[0,0,0]');   // no frames at all: identity
  });
});

describe('@ac/world-geom resolveSetupParts - the ACE default arguments', () => {
  it('no overrides, no degrade system: every part built, no chain, Resting placement', () => {
    const c = G.syntheticCases()[0];
    const parts = resolveSetupParts(c.setup as unknown as SetupPartsSource);
    expect(parts.map((p) => p.elided)).toEqual([false, false, false, false, false, false]);
    expect(parts.map((p) => p.chain)).toEqual([null, null, null, null, null, null]);
    expect(parts.map((p) => p.gfxObjId)).toEqual(c.setup.parts);
  });

  it('elideNeverDrawn without a degrade system elides nothing; a degrade system without elideNeverDrawn only supplies chains', () => {
    const c = G.syntheticCases()[0];
    const setup = c.setup as unknown as SetupPartsSource;
    expect(resolveSetupParts(setup, 0x65, {}, null, true).some((p) => p.elided)).toBe(false);
    const withLod = resolveSetupParts(setup, 0x65, {}, new G.FakeLod() as never, false);
    expect(withLod.some((p) => p.elided)).toBe(false);
    expect(withLod[1].chain).not.toBeNull();
    expect(anchoredPartIndices(c.setup as unknown as SetupPartsSource)).toEqual(new Set());
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('@ac/world-geom resolveSetupParts - real Setups with real ObjDescs vs the pre-extraction renderer', () => {
  let portal: DatDatabase;
  let lod: DegradeLod;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); lod = new DegradeLod(portal); });

  const setupOf = (hexId: string): SetupModel => new SetupModel(new DatReader(portal.getFileData(parseInt(hexId, 16))!));
  const variantsOf = (hexId: string): G.Variant[] => {
    const id = parseInt(hexId, 16);
    const descs = REAL_SETUP_GOLDEN[hexId].clothing.map((t) => G.objDescFromClothing(portal, t, id)).filter((d): d is NonNullable<typeof d> => !!d);
    return G.realVariants(setupOf(hexId).parts.length, descs);
  };

  it('pins 20 Setups across the four categories, each with the full variant list', () => {
    const entries = Object.entries(REAL_SETUP_GOLDEN);
    expect(entries.length).toBe(20);
    const count = (cat: string): number => entries.filter(([, e]) => e.category === cat).length;
    expect([count('player'), count('elides'), count('anchored-never-drawn'), count('plain')]).toEqual([8, 6, 3, 3]);
    for (const [hexId, e] of entries) {
      expect(variantsOf(hexId).map((v) => v.name).sort(), hexId).toEqual(Object.keys(e.variants).sort());
      expect(e.clothing.length === 0 || e.variants.clothing1 !== undefined, hexId).toBe(true);
    }
    expect(entries.filter(([, e]) => e.clothing.length > 0).length).toBeGreaterThanOrEqual(8);   // the player races carry real ObjDescs
  });

  it('the renderer builds exactly what the old build built, for every Setup and variant', () => {
    for (const hexId of Object.keys(REAL_SETUP_GOLDEN)) {
      for (const v of variantsOf(hexId)) {
        const lines = G.linesViaRenderer(portal, parseInt(hexId, 16), null, lod, v);
        expect({ digest: G.digestLines(lines), summary: G.summaryOf(lines) }, `${hexId} ${v.name}`).toEqual(REAL_SETUP_GOLDEN[hexId].variants[v.name]);
      }
    }
  });

  it('the pure function resolves exactly what the old build built, for every Setup and variant', () => {
    for (const hexId of Object.keys(REAL_SETUP_GOLDEN)) {
      const setup = setupOf(hexId);
      for (const v of variantsOf(hexId)) {
        const parts = resolveVia(setup, lod, v);
        const lines = G.linesFromResolved(parts, v);
        // The renderer's last line counts the parts the lod registered: built parts that have a chain.
        lines.push(`lod-attached=${v.withLod ? parts.filter((p) => !p.elided && p.chain !== null).length : 0}`);
        expect({ digest: G.digestLines(lines), summary: G.summaryOf(lines) }, `${hexId} ${v.name}`).toEqual(REAL_SETUP_GOLDEN[hexId].variants[v.name]);
      }
    }
  });

  it('positive controls: elision, the anchored exemption, ObjDesc swaps and per-part textures all occur in the pinned set', () => {
    const all = Object.entries(REAL_SETUP_GOLDEN);
    // A human elides its 17 placeholders at Resting, and builds all 34 with elision off.
    expect(all.some(([, e]) => /^34 parts, 17 built, 17 elided/.test(e.variants.resting.summary))).toBe(true);
    expect(all.some(([, e]) => /^34 parts, 34 built, 0 elided/.test(e.variants['resting-no-elide'].summary))).toBe(true);
    expect(all.every(([, e]) => /, 0 elided/.test(e.variants['resting-no-elide'].summary) && /, 0 elided/.test(e.variants['resting-no-lod'].summary))).toBe(true);
    // The exemption fires: in each anchored Setup a part the degrade system calls never-drawn is built anyway.
    for (const [hexId, e] of all.filter(([, e]) => e.category === 'anchored-never-drawn')) {
      const parts = resolveVia(setupOf(hexId), lod, variantsOf(hexId).find((v) => v.name === 'resting')!);
      expect(parts.some((p) => !p.elided && lod.neverDrawn(p.gfxObjId)), hexId).toBe(true);
      expect(e.variants.resting.summary).not.toMatch(/^\d+ parts, \d+ built, 0 elided/);
    }
    // The swap variant makes part 0 the placeholder: it is elided there (unless anchored) and the digest moved off 'resting'.
    expect(all.some(([, e]) => e.variants.swap.digest !== e.variants.resting.digest)).toBe(true);
    // An ObjDesc carries per-part texture changes into createMesh for built parts.
    let withTex = 0;
    for (const [hexId] of all.filter(([, e]) => e.clothing.length > 0)) {
      const v = variantsOf(hexId).find((x) => x.name === 'clothing1')!;
      const parts = resolveVia(setupOf(hexId), lod, v);
      if (parts.some((p) => !p.elided && p.texOverrides && p.texOverrides.size > 0)) withTex++;
    }
    expect(withTex).toBeGreaterThanOrEqual(4);
  });
});
