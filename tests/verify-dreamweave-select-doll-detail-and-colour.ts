/**
 * DreamWeave select doll and creator: the figure draws retail's close-range meshes and the look's clothing colours.
 *
 * 1. Ids as the client reads them: ACE's ObjDesc wire drops a DID class the id carries and the reader adds it back
 *    (WritePackedDwordOfKnownType / readPackedDwordOfKnownType), and ACE keeps many clothing sub-palette ids without
 *    the class. A stage character's stored look (WebLookSnapshot 9035, read 2026-11-30) carries 0x5C4, 0x472, 0x1094...
 *    beside full 0x04001FC7 ids. Read raw they named no palette, so the doll drew worn clothing untinted.
 * 2. Detail (REAL portal.dat, LOCAL ONLY: ACJS_DAT_DIR=<dir holding client_portal.dat>): every doll part draws its
 *    degrades[0] GfxObj, as retail's chargen and paperdoll do (a viewport object never degrades: `CreatureMode::Render`
 *    sets `degrades_disabled`; acgl2 Viewports.ts). Before, the doll drew the base GfxObj (Aluvian female
 *    chest in a Smock: 0x010004b9, 41 polygons, instead of 0x01001797, 83): boxy, no waist. Pinned here through
 *    the doll's own acgl2 path: the files acgl2 reads to draw the figure include the level-0 chest.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { ClothingTable } from '../packages/dat-parser/src/file-types/ClothingTable.js';
import { knownTypeId, parseSummariesJson } from '../packages/renderer/src/dreamweave/select/summaries.js';
import { objectPath, packPath, pointerPath } from '../packages/renderer/src/dreamweave/chargenSet/format.js';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.js';
import { ChargenSetFetcher, type FetchFn } from '../packages/renderer/src/dreamweave/frontdoor/preview/fetcher.js';
import { PreviewFigures, type CharacterLook } from '../packages/renderer/src/dreamweave/frontdoor/preview/figure.js';
import { AppearanceManager } from '../packages/renderer/src/models/AppearanceManager.js';
import { buildChargenSet, type BuiltSet } from '../tools/lib/chargen-set-build.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { standaloneDoll } from './_harness/standaloneDoll.js';

const GOLDEN = readFileSync(resolve(__dirname, 'fixtures/dreamweave-character-summaries-v1-golden.json'), 'utf8');

describe('look ids are read the way the ObjDesc wire reads them', () => {
  it('knownTypeId adds a missing DID class, keeps a present one, leaves 0 alone', () => {
    expect(knownTypeId(0x5c4, 0x04000000)).toBe(0x040005c4);
    expect(knownTypeId(0x04001fc7, 0x04000000)).toBe(0x04001fc7);
    expect(knownTypeId(0x1233, 0x01000000)).toBe(0x01001233);
    expect(knownTypeId(0x0500025c, 0x05000000)).toBe(0x0500025c);
    expect(knownTypeId(0, 0x04000000)).toBe(0);
  });

  it('a summary look and its held items carry full palette, texture and part ids', () => {
    const doc = JSON.parse(GOLDEN) as { characters: Array<Record<string, unknown>> };
    const row = doc.characters.find((c) => c.look !== null && typeof c.look === 'object')!;
    row.look = {
      setup: 0x0200004e, motion: 0x09000001, palette: 0x7e,
      sub_palettes: [{ id: 0x5c4, offset: 0x40, length: 8 }, { id: 0x04001fc7, offset: 0x18, length: 8 }],
      texture_changes: [{ part: 9, old: 0x3de, new: 0x0500025e }],
      anim_parts: [{ part: 9, model: 0x4b9 }, { part: 0, model: 0x01000477 }],
      held: [{ loc: 1, placement: 1, setup: 0x02000065, scale: 1.1, palette: 0xbef, sub_palettes: [{ id: 0x472, offset: 0, length: 8 }], texture_changes: [], anim_parts: [] }],
    };
    const r = parseSummariesJson(JSON.stringify(doc));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const look = r.summaries.characters.find((c) => c.look?.setup === 0x0200004e)!.look!;
    expect(look.palette).toBe(0x0400007e);
    expect(look.sub_palettes.map((s) => s.id)).toEqual([0x040005c4, 0x04001fc7]);
    expect(look.texture_changes).toEqual([{ part: 9, old: 0x050003de, new: 0x0500025e }]);
    expect(look.anim_parts.map((a) => a.model)).toEqual([0x010004b9, 0x01000477]);
    expect(look.held?.[0]?.palette).toBe(0x04000bef);
    expect(look.held?.[0]?.sub_palettes[0]?.id).toBe(0x04000472);
  });
});

const present = existsSync(DAT_PATHS.portal);

type Tree = Map<string, Uint8Array>;
function treeOf(built: BuiltSet): Tree {
  const t: Tree = new Map([[pointerPath(), built.pointerBytes]]);
  for (const p of built.packs) t.set(packPath(p.hash), p.stored);
  for (const [h, o] of built.objects) t.set(objectPath(h), o);
  return t;
}
const serve = (tree: Tree): FetchFn => async (url) => {
  const b = tree.get(url.replace(/^\//, ''));
  return b ? new Response(b.slice() as BlobPart) : new Response('', { status: 404 });
};

describe.skipIf(!present)('select doll draws the close-range meshes (real portal.dat)', () => {
  let real: DatDatabase;
  let built: BuiltSet;

  beforeAll(async () => {
    real = openDat(DAT_PATHS.portal);
    built = await buildChargenSet(real, DAT_PINS.portal!.sha256);
  }, 300_000);

  it('an Aluvian female in Smock and Trousers draws chest 0x01001797, not the base 0x010004b9', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('no request outside the fake set'); });
    const p = built.packs.find((x) => x.heritage === 1 && x.gender === 2)!;
    expect(p).toBeDefined();
    const fetcher = new ChargenSetFetcher({ fetch: serve(treeOf(built)), sleep: async () => undefined });
    const figures = new PreviewFigures(fetcher);
    await fetcher.pack(p.heritage, p.gender);
    const sex = figures.sex(p.heritage, p.gender)!;
    expect(sex.setupId >>> 0).toBe(0x0200004e);

    // Trousers then Smock, ACE's ClothingPriority order (22 before 104), as a summary look carries them.
    const anim_parts: Array<{ part: number; model: number }> = sex.baseObjDesc.animPartChanges.map((a) => ({ part: a.partIndex, model: a.partId }));
    for (const table of [0x100000f4, 0x100000fc]) {
      const t = new ClothingTable(new DatReader(real.getFileData(table)!));
      for (const e of t.clothingBaseEffects.get(0x0200004e)!.cloObjectEffects) anim_parts.push({ part: e.index, model: e.modelId });
    }
    const look: CharacterLook = { setup: sex.setupId, motion: sex.motionTable, palette: sex.basePalette, sub_palettes: [], texture_changes: [], anim_parts };
    const prepared = await figures.prepareLook(look, { heritage: p.heritage, gender: p.gender }, false);
    expect(prepared.look.anim_parts.some((a) => a.part === 9 && a.model === 0x010004b9), 'the Smock chest is in the hosted set').toBe(true);
    const b = figures.buildLook(prepared.look);
    expect(b.misses).toEqual([]);
    // The figure's part 9 is the Smock chest base; the viewport object draws its level 0, which acgl2 reads through the chain.
    expect(b.figure?.desc?.animPartChanges?.find((a) => a.partIndex === 9)?.partId).toBe(0x010004b9);
    const reads = new Set<number>();
    const real0 = figures.db.getFileData.bind(figures.db);
    figures.db.getFileData = (id: number) => { reads.add(id >>> 0); return real0(id); };
    const doll = standaloneDoll(figures.db);
    doll.show(b.figure, () => fetcher.resident.takeMisses());
    doll.dispose();
    expect(reads.has(0x01001797), 'acgl2 read the level-0 chest').toBe(true);
    figures.dispose();
    vi.restoreAllMocks();
  });

  it('a short clothing sub-palette id names a palette only with its DID class', () => {
    const pals = new AppearanceManager(real);
    expect(pals.loadPaletteColors(0x5c4) ?? null).toBeNull();
    expect(pals.loadPaletteColors(knownTypeId(0x5c4, 0x04000000))).toBeTruthy();
  });
});
