/**
 * CharacterModelBuilder look golden (A4.8c.5 prep, no-behaviour-change extraction).
 *
 * The world's three build of a character (`buildCharacterModel`, tests/_harness/characterModelBuild.ts; the front door preview no longer builds it) hands `SetupModelRenderer.createSetupMeshWithOverrides` five things: the setup id, the part
 * changes, the per-part texture overrides and the composite palette (the "look"). tests/fixtures/character-look-golden.json
 * holds a digest of those arguments for every heritage x gender the portal.dat's CharGen offers, over several
 * appearance presets, recorded from the code as it stood BEFORE the look was split out of the three build
 * (`ACJS_REGEN_LOOK_GOLDEN=1` rewrites it; only ever do that from code whose look is known good).
 *
 * Needs the real portal.dat (skips without it). The fixture is numbers only: ids, counts and a hash of each palette.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { AppearanceInfo } from '@ac/shared';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import { PLACEMENT_RESTING } from '../packages/renderer/src/models/SetupModelGroup.js';

const GOLDEN = resolve(__dirname, 'fixtures', 'character-look-golden.json');
const datPresent = existsSync(DAT_PATHS.portal);

interface Digest {
  setupId: number;
  partChanges: Array<[number, number]>;
  textureOverrides: Array<[number, Array<[number, number]>]>;
  palette: { length: number; sha1: string; sum: number } | null;
}

/** The plain-data look, in a canonical (sorted) shape. */
export function digestLook(
  setupId: number,
  partChanges: ReadonlyMap<number, number> | undefined,
  overrides: ReadonlyMap<number, ReadonlyMap<number, number>> | undefined,
  palette: readonly number[] | undefined,
): Digest {
  return {
    setupId,
    partChanges: [...(partChanges ?? [])].sort((a, b) => a[0] - b[0]),
    textureOverrides: [...(overrides ?? [])]
      .map(([part, m]) => [part, [...m].sort((a, b) => a[0] - b[0])] as [number, Array<[number, number]>])
      .sort((a, b) => a[0] - b[0]),
    palette: palette
      ? {
          length: palette.length,
          sha1: createHash('sha1').update(palette.join(',')).digest('hex'),
          sum: palette.reduce((s, c) => (s + (c >>> 0)) % 0x100000000, 0),
        }
      : null,
  };
}

function appearance(over: Partial<AppearanceInfo> = {}): AppearanceInfo {
  return {
    hairStyle: 0, hairColor: 0, eyesStrip: 0, eyeColor: 0, skinColor: 0, noseStyle: 0, mouthStyle: 0,
    headgearStyle: 0, headgearColor: 0, shirtStyle: 0, shirtColor: 0, pantsStyle: 0, pantsColor: 0,
    footwearStyle: 0, footwearColor: 0, ...over,
  };
}

/** The presets for one sex, sized from its own lists (every list index is in range or deliberately -1). */
function presets(sex: {
  hairStyleList: unknown[]; hairColorList: unknown[]; eyeStripList: unknown[]; eyeColorList: unknown[];
  noseStripList: unknown[]; mouthStripList: unknown[]; headgearList: unknown[]; shirtList: unknown[];
  pantsList: unknown[]; footwearList: unknown[];
}): Array<{ name: string; appearance: AppearanceInfo; setupIdOverride: number }> {
  const last = (l: unknown[]): number => Math.max(0, l.length - 1);
  const mid = (l: unknown[]): number => Math.floor(l.length / 2);
  return [
    { name: 'defaults', appearance: appearance(), setupIdOverride: 0 },
    {
      name: 'last-of-every-list-with-hues',
      appearance: appearance({
        hairStyle: last(sex.hairStyleList), hairColor: last(sex.hairColorList), eyesStrip: last(sex.eyeStripList),
        eyeColor: last(sex.eyeColorList), noseStyle: last(sex.noseStripList), mouthStyle: last(sex.mouthStripList),
        headgearStyle: last(sex.headgearList), headgearColor: 1, shirtStyle: last(sex.shirtList), shirtColor: 2,
        pantsStyle: last(sex.pantsList), pantsColor: 1, footwearStyle: last(sex.footwearList), footwearColor: 2,
        skinHue: 0.75, hairHue: 0.5, headgearHue: 0.25, shirtHue: 0.9, pantsHue: 0.4, footwearHue: 0.6,
      }),
      setupIdOverride: 0,
    },
    {
      name: 'middle-of-every-list',
      appearance: appearance({
        hairStyle: mid(sex.hairStyleList), hairColor: mid(sex.hairColorList), eyesStrip: mid(sex.eyeStripList),
        eyeColor: mid(sex.eyeColorList), noseStyle: mid(sex.noseStripList), mouthStyle: mid(sex.mouthStripList),
        headgearStyle: mid(sex.headgearList), headgearColor: 1, shirtStyle: mid(sex.shirtList), shirtColor: 1,
        pantsStyle: mid(sex.pantsList), pantsColor: 3, footwearStyle: mid(sex.footwearList), footwearColor: 1,
        skinHue: 0.1, hairHue: 0.95, shirtHue: 0.33, pantsHue: 0.66,
      }),
      setupIdOverride: 0,
    },
    {
      name: 'no-headgear-no-hair-colour-bald-index',
      appearance: appearance({ headgearStyle: -1, headgearColor: -1, hairColor: -1, eyeColor: -1, hairStyle: -1, skinHue: 1 }),
      setupIdOverride: 0,
    },
    {
      name: 'out-of-range-indices',
      appearance: appearance({ hairStyle: 999, eyesStrip: 999, noseStyle: 999, mouthStyle: 999, shirtStyle: 999, pantsStyle: 999, footwearStyle: 999, headgearStyle: 999, hairColor: 999, eyeColor: 999 }),
      setupIdOverride: 0,
    },
    { name: 'alternate-setup', appearance: appearance({ shirtStyle: 1, shirtColor: 1, shirtHue: 0.2 }), setupIdOverride: 0x02000001 },
  ];
}

describe('ChargenViewAnimator.frames (no DATs)', () => {
  it('delegates to the player\'s getPartTransforms (the array pose() reads): empty before a sequence plays', async () => {
    const { ChargenViewAnimator } = await import('../packages/renderer/src/ui/ChargenViewAnimation.js');
    const anim = new ChargenViewAnimator(null);
    const a = anim.frames();
    expect(a).toEqual([]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const player = (anim as any).player;
    const marker = [] as unknown[];
    player.getPartTransforms = () => marker;
    expect(anim.frames()).toBe(marker);
  });
});

describe.skipIf(!datPresent)('character look golden (needs portal.dat)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let builder: any;
  let buildModel: (heritage: number, gender: number, appearance: AppearanceInfo, setupIdOverride?: number) => { name: string } | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let captured: any[] | null = null;

  beforeAll(async () => {
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ClothingTables } = await import('../packages/renderer/src/models/ClothingTables.js');
    const figure = await import('./_harness/characterModelBuild.js');
    const { AppearanceManager } = await import('../packages/renderer/src/models/AppearanceManager.js');
    const { CharacterModelBuilder } = await import('../packages/renderer/src/models/CharacterModelBuilder.js');
    const db = openDat(DAT_PATHS.portal);
    const materials = new MaterialFactory(db, new TextureManager(db));
    const models = new ModelRenderer(db, materials);
    const setups = new SetupModelRenderer(db, models);
    // Capture what the build hands the mesh builder; no mesh is built.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (setups as any).createSetupMeshWithOverrides = (...args: unknown[]) => { captured = args; return ({ name: '' } as never); };
    builder = new CharacterModelBuilder(db, setups, new ClothingTables(db), new AppearanceManager(db));
    buildModel = (...a: [number, number, AppearanceInfo, number?]) => figure.buildCharacterModel(builder, setups, ...a);
  }, 120_000);

  function record(): Record<string, Digest & { named: boolean }> {
    const out: Record<string, Digest & { named: boolean }> = {};
    for (const { heritage, gender, sex } of builder.sexes()) {
      for (const p of presets(sex)) {
        captured = null;
        const group = buildModel(heritage, gender, p.appearance, p.setupIdOverride);
        expect(group, `${heritage}/${gender}/${p.name}`).not.toBeNull();
        const a = captured as unknown as [number, number, Map<number, number> | undefined, Map<number, Map<number, number>> | undefined, number[] | undefined];
        expect(a[1]).toBe(PLACEMENT_RESTING);
        out[`h${heritage}-g${gender}-${p.name}`] = { ...digestLook(a[0], a[2], a[3], a[4]), named: group!.name === 'player_character' };
      }
    }
    return out;
  }

  it('every heritage x gender x preset builds the same look as the recorded golden', () => {
    const got = record();
    if (process.env.ACJS_REGEN_LOOK_GOLDEN === '1') {
      writeFileSync(GOLDEN, JSON.stringify(got, null, 1) + '\n');
      return;
    }
    const golden = JSON.parse(readFileSync(GOLDEN, 'utf8'));
    expect(Object.keys(got).length).toBeGreaterThanOrEqual(13 * 2 * 6 / 2); // a real corpus, not an empty one
    expect(Object.keys(got)).toEqual(Object.keys(golden));
    expect(got).toEqual(golden);
  }, 300_000);

  it('buildCharacterLook (the plain-data look) matches the same golden (the model build is pinned by the test above)', () => {
    const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, Digest>;
    let n = 0;
    for (const { heritage, gender, sex } of builder.sexes()) {
      for (const p of presets(sex)) {
        if (p.setupIdOverride) continue; // the override is the model build's, not the look's
        const look = builder.buildCharacterLook(heritage, gender, p.appearance);
        expect(look, `${heritage}/${gender}/${p.name}`).not.toBeNull();
        expect(digestLook(look.setupId, look.partChanges, look.perPartTextureOverrides, look.paletteColors ?? undefined))
          .toEqual({ ...golden[`h${heritage}-g${gender}-${p.name}`], named: undefined });
        n++;
      }
    }
    expect(n).toBe(Object.keys(golden).length - Object.keys(golden).filter((k) => k.endsWith('-alternate-setup')).length);
  }, 300_000);

  it('buildCharacterModel hands the mesh builder undefined for an empty change map and a null palette, and the look\'s own maps otherwise', () => {
    const pass = { partChanges: new Map([[1, 2]]), perPartTextureOverrides: new Map([[1, new Map([[3, 4]])]]), paletteColors: [7, 8] };
    const orig = builder.buildCharacterLook;
    try {
      builder.buildCharacterLook = () => ({ setupId: 5, partChanges: new Map(), perPartTextureOverrides: new Map(), paletteColors: null });
      captured = null;
      buildModel(1, 1, appearance());
      expect(captured![0]).toBe(5);
      expect(captured!.slice(2, 5)).toEqual([undefined, undefined, undefined]);
      builder.buildCharacterLook = () => ({ setupId: 5, ...pass });
      buildModel(1, 1, appearance(), 9);
      expect(captured![0]).toBe(9);
      expect(captured![2]).toBe(pass.partChanges);
      expect(captured![3]).toBe(pass.perPartTextureOverrides);
      expect(captured![4]).toBe(pass.paletteColors);
    } finally { builder.buildCharacterLook = orig; }
  });

  it('a sex the CharGen does not have gives a null look and no model; a missing base palette gives a null palette', () => {
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      captured = null;
      expect(builder.buildCharacterLook(9999, 1, appearance())).toBeNull();
      expect(buildModel(9999, 1, appearance())).toBeNull();
      expect(captured).toBeNull();
    } finally { console.warn = warn; }
    const am = builder.appearanceManager;
    const orig = am.loadPaletteColors;
    try {
      am.loadPaletteColors = () => null;
      const first = builder.sexes()[0];
      const look = builder.buildCharacterLook(first.heritage, first.gender, appearance());
      expect(look.paletteColors).toBeNull();
      expect(look.partChanges.size).toBeGreaterThan(0);
    } finally { am.loadPaletteColors = orig; }
  });

  it('the corpus is not trivial: the presets differ from each other and carry real parts, overrides and palettes', () => {
    const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, Digest>;
    const all = Object.values(golden);
    expect(all.every((d) => d.palette !== null)).toBe(true);
    expect(all.some((d) => d.partChanges.length > 0)).toBe(true);
    expect(all.some((d) => d.textureOverrides.length > 0)).toBe(true);
    expect(new Set(all.map((d) => d.palette?.sha1)).size).toBeGreaterThan(all.length / 4);
  });
});
