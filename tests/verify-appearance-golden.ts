/**
 * C1b-2a appearance goldens (the extraction of the ObjDesc derivation into @ac/world-geom, ClothingRenderer -> ClothingTables, the
 * CharacterModelBuilder narrowing): the current code against tests/fixtures/appearance-golden.json, which tools/wg-appearance-golden-gen.ts
 * wrote from the PRE-move code (the sha is in the file's `generatedAt`). Never regenerate the file from the code under test.
 *
 *  - looks: buildCharacterLook over every heritage x gender x 8 presets;
 *  - overrides: buildAppearanceOverrides over ObjDescs built from real ClothingTables, plus hand-built cases;
 *  - primitives: FACE_SUBPALETTE_RANGES, subPaletteScale, modifyPalette;
 *  - nametagHeights: the resting setup mesh's Box3 at two scales and the nametag height main.ts derives from it (C1b-3's golden).
 *
 * Needs the real portal.dat (skips without it).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { computeAppearanceGolden } from '../tools/lib/appearance-golden-lib.js';

const GOLDEN = resolve(__dirname, 'fixtures', 'appearance-golden.json');
const datPresent = existsSync(DAT_PATHS.portal);

type Golden = ReturnType<typeof computeAppearanceGolden> & { generatedAt: string };
const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Golden;

describe('appearance golden fixture', () => {
  it('records the pre-move base sha and a real corpus', () => {
    expect(golden.generatedAt).toMatch(/^[0-9a-f]{40}$/);
    expect(golden.counts.looks).toBeGreaterThanOrEqual(13 * 2 * 8 / 2);
    expect(golden.counts.overrides).toBeGreaterThan(500);
    expect(golden.counts.clothingTables).toBeGreaterThan(20);
    expect(golden.counts.nametagSetups).toBeGreaterThanOrEqual(20);
    expect(Object.keys(golden.looks)).toHaveLength(golden.counts.looks);
  });

  it('the corpus is not trivial: looks differ, overrides carry parts, textures and palettes, nametag heights are above the floor', () => {
    const looks = Object.values(golden.looks) as Array<{ partChanges: unknown[]; textureOverrides: unknown[]; palette: { sha1: string } | null }>;
    expect(looks.some((l) => l.partChanges.length > 0)).toBe(true);
    expect(looks.some((l) => l.textureOverrides.length > 0)).toBe(true);
    expect(new Set(looks.map((l) => l.palette?.sha1)).size).toBeGreaterThan(looks.length / 4);
    const digests = Object.values(golden.overrides).map((o) => ((o as { digest?: unknown }).digest ?? o) as { partChanges: unknown[] | null; textureOverrides: unknown[] | null; palette: unknown });
    expect(digests.some((d) => d.partChanges !== null)).toBe(true);
    expect(digests.some((d) => d.textureOverrides !== null)).toBe(true);
    expect(digests.some((d) => d.palette !== null)).toBe(true);
    const heights = Object.values(golden.nametagHeights).map((n) => (n as { scales: Record<string, { height?: number } | null> }).scales['1']?.height ?? 0);
    expect(heights.filter((h) => h > 0.3).length).toBeGreaterThan(10);
  });
});

describe.skipIf(!datPresent)('the current appearance code reproduces the pre-move goldens (needs portal.dat)', () => {
  let now: ReturnType<typeof computeAppearanceGolden>;
  beforeAll(() => { now = computeAppearanceGolden(openDat(DAT_PATHS.portal)); }, 280_000);

  it('buildCharacterLook: every heritage x gender x preset', () => {
    expect(Object.keys(now.looks)).toEqual(Object.keys(golden.looks));
    expect(now.looks).toEqual(golden.looks);
  });
  it('buildAppearanceOverrides: real ClothingTable ObjDescs and the hand-built cases', () => {
    expect(Object.keys(now.overrides)).toEqual(Object.keys(golden.overrides));
    expect(now.overrides).toEqual(golden.overrides);
    expect(now.counts.clothingTables).toBe(golden.counts.clothingTables);
  });
  it('FACE_SUBPALETTE_RANGES, subPaletteScale and modifyPalette', () => {
    expect(now.primitives).toEqual(golden.primitives);
  });
  it('the resting setup mesh boxes and nametag heights (the C1b-3 golden)', () => {
    expect(now.nametagHeights).toEqual(golden.nametagHeights);
  });
}, 300_000);
