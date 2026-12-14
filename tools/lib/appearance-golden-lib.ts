/**
 * The appearance golden values (C1b-2a), computed by whatever code the imports below name over a real portal.dat.
 * tools/wg-appearance-golden-gen.ts writes them to tests/fixtures/appearance-golden.json (once, from the pre-move code);
 * tests/verify-appearance-golden.ts and the generator's --check compare the current code against that file. See the generator for what each group is.
 */
import { createHash } from 'node:crypto';
import type { AppearanceInfo } from '@ac/shared';
import type { DatDatabase } from '../../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
import { SetupModel } from '../../packages/dat-parser/src/file-types/SetupModel.js';
import { TextureManager } from '../../packages/renderer/src/models/TextureManager.js';
import { MaterialFactory } from '../../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../../packages/renderer/src/models/SetupModelRenderer.js';
import { ClothingTables } from '../../packages/renderer/src/models/ClothingTables.js';
import { AppearanceManager } from '../../packages/renderer/src/models/AppearanceManager.js';
import { CharacterModelBuilder } from '../../packages/renderer/src/models/CharacterModelBuilder.js';
import { PLACEMENT_RESTING } from '../../packages/renderer/src/models/SetupModelGroup.js';
import {
  FACE_SUBPALETTE_RANGES, buildAppearanceOverrides, modifyPalette, subPaletteScale, type AppearanceData,
} from '../../packages/world-geom/src/appearance.js';
import { clothingSubPaletteRanges } from '../../packages/renderer/src/models/ChargenClothingColors.js';

export function computeAppearanceGolden(portal: DatDatabase): { counts: Record<string, number>; looks: Record<string, unknown>; overrides: Record<string, unknown>; primitives: unknown; nametagHeights: Record<string, unknown> } {
  /** A palette's digest: length, sha1 of the joined entries, 32-bit sum. */
  function paletteDigest(p: readonly number[] | undefined | null): { length: number; sha1: string; sum: number } | null {
    if (!p) return null;
    return { length: p.length, sha1: createHash('sha1').update(p.join(',')).digest('hex'), sum: p.reduce((s, c) => (s + (c >>> 0)) % 0x100000000, 0) };
  }
  const sortedPairs = (m: ReadonlyMap<number, number> | undefined): Array<[number, number]> => [...(m ?? [])].sort((a, b) => a[0] - b[0]);
  const sortedNested = (m: ReadonlyMap<number, ReadonlyMap<number, number>> | undefined): Array<[number, Array<[number, number]>]> =>
    [...(m ?? [])].map(([k, v]) => [k, sortedPairs(v)] as [number, Array<[number, number]>]).sort((a, b) => a[0] - b[0]);

  const textures = new TextureManager(portal);
  const materials = new MaterialFactory(portal, textures);
  const models = new ModelRenderer(portal, materials);
  const setups = new SetupModelRenderer(portal, models);
  const appearances = new AppearanceManager(portal);
  const clothing = new ClothingTables(portal);
  const builder = new CharacterModelBuilder(portal, setups, clothing, appearances);

  function appearance(over: Partial<AppearanceInfo> = {}): AppearanceInfo {
    return {
      hairStyle: 0, hairColor: 0, eyesStrip: 0, eyeColor: 0, skinColor: 0, noseStyle: 0, mouthStyle: 0,
      headgearStyle: 0, headgearColor: 0, shirtStyle: 0, shirtColor: 0, pantsStyle: 0, pantsColor: 0,
      footwearStyle: 0, footwearColor: 0, ...over,
    };
  }

  interface SexLists {
    hairStyleList: readonly unknown[]; hairColorList: readonly unknown[]; eyeStripList: readonly unknown[]; eyeColorList: readonly unknown[]; noseStripList: readonly unknown[];
    mouthStripList: readonly unknown[]; headgearList: readonly unknown[]; shirtList: readonly unknown[]; pantsList: readonly unknown[]; footwearList: readonly unknown[];
  }
  /** The presets for one sex, sized from its own lists (every index in range, or deliberately -1 / out of range). */
  function presets(sex: SexLists): Array<{ name: string; appearance: AppearanceInfo }> {
    const last = (l: readonly unknown[]): number => Math.max(0, l.length - 1);
    const mid = (l: readonly unknown[]): number => Math.floor(l.length / 2);
    const at = (l: readonly unknown[], n: number): number => Math.min(n, last(l));
    return [
      { name: 'defaults', appearance: appearance() },
      { name: 'last-with-hues', appearance: appearance({
        hairStyle: last(sex.hairStyleList), hairColor: last(sex.hairColorList), eyesStrip: last(sex.eyeStripList), eyeColor: last(sex.eyeColorList),
        noseStyle: last(sex.noseStripList), mouthStyle: last(sex.mouthStripList), headgearStyle: last(sex.headgearList), headgearColor: 1,
        shirtStyle: last(sex.shirtList), shirtColor: 2, pantsStyle: last(sex.pantsList), pantsColor: 1, footwearStyle: last(sex.footwearList), footwearColor: 2,
        skinHue: 0.75, hairHue: 0.5, headgearHue: 0.25, shirtHue: 0.9, pantsHue: 0.4, footwearHue: 0.6 }) },
      { name: 'middle-with-hues', appearance: appearance({
        hairStyle: mid(sex.hairStyleList), hairColor: mid(sex.hairColorList), eyesStrip: mid(sex.eyeStripList), eyeColor: mid(sex.eyeColorList),
        noseStyle: mid(sex.noseStripList), mouthStyle: mid(sex.mouthStripList), headgearStyle: mid(sex.headgearList), headgearColor: 1,
        shirtStyle: mid(sex.shirtList), shirtColor: 1, pantsStyle: mid(sex.pantsList), pantsColor: 3, footwearStyle: mid(sex.footwearList), footwearColor: 1,
        skinHue: 0.1, hairHue: 0.95, shirtHue: 0.33, pantsHue: 0.66 }) },
      { name: 'second-of-clothing-hair', appearance: appearance({
        hairStyle: at(sex.hairStyleList, 1), hairColor: at(sex.hairColorList, 1), shirtStyle: at(sex.shirtList, 1), shirtColor: 1, shirtHue: 0.5,
        pantsStyle: at(sex.pantsList, 1), pantsColor: 2, pantsHue: 0.2, footwearStyle: at(sex.footwearList, 1), footwearColor: 1, footwearHue: 0.8 }) },
      { name: 'no-headgear-no-colours', appearance: appearance({ headgearStyle: -1, headgearColor: -1, hairColor: -1, eyeColor: -1, hairStyle: -1, skinHue: 1 }) },
      { name: 'out-of-range', appearance: appearance({ hairStyle: 999, eyesStrip: 999, noseStyle: 999, mouthStyle: 999, shirtStyle: 999, pantsStyle: 999, footwearStyle: 999, headgearStyle: 999, hairColor: 999, eyeColor: 999 }) },
      { name: 'skin-extremes', appearance: appearance({ skinHue: 0, hairHue: 1, shirtHue: 1, pantsHue: 0, shirtStyle: at(sex.shirtList, 2), pantsStyle: at(sex.pantsList, 2) }) },
      { name: 'headgear-and-boots', appearance: appearance({ headgearStyle: at(sex.headgearList, 1), headgearColor: 1, headgearHue: 0.7, footwearStyle: at(sex.footwearList, 3), footwearColor: 2, footwearHue: 0.15 }) },
    ];
  }

  // (a) looks.
  const looks: Record<string, unknown> = {};
  const sexList = builder.sexes();
  for (const { heritage, gender, sex } of sexList) {
    for (const p of presets(sex)) {
      const look = builder.buildCharacterLook(heritage, gender, p.appearance);
      if (!look) throw new Error(`no look for h${heritage} g${gender} ${p.name}`);
      looks[`h${heritage}-g${gender}-${p.name}`] = {
        setupId: look.setupId, partChanges: sortedPairs(look.partChanges), textureOverrides: sortedNested(look.perPartTextureOverrides), palette: paletteDigest(look.paletteColors),
      };
    }
  }

  // (b) overrides over real ClothingTable ObjDescs.
  const overrides: Record<string, unknown> = {};
  const digestOverrides = (app: AppearanceData): unknown => {
    const o = buildAppearanceOverrides(app, (id) => appearances.loadPaletteColors(id));
    return { partChanges: o.partChanges ? sortedPairs(o.partChanges) : null, textureOverrides: o.perPartTextureOverrides ? sortedNested(o.perPartTextureOverrides) : null, palette: paletteDigest(o.paletteColors) };
  };
  const tablesSeen = new Set<number>();
  for (const { heritage, gender, sex } of sexList) {
    const base = sex.basePalette;
    const slots: Array<[string, ReadonlyArray<{ clothingTable: number }>]> = [['head', sex.headgearList], ['shirt', sex.shirtList], ['pants', sex.pantsList], ['foot', sex.footwearList]];
    for (const [slot, list] of slots) {
      for (let style = 0; style < list.length; style++) {
        const tableId = list[style].clothingTable;
        if (!tableId) continue;
        const table = clothing.loadClothingTable(tableId);
        const eff = table?.clothingBaseEffects.get(sex.setupId);
        if (!table || !eff) continue;
        // The ObjDesc ACE would send for this gear on this sex: part changes + texture changes from the base effect, the template's sub-palettes.
        const animPartChanges = eff.cloObjectEffects.filter((e) => e.modelId).map((e) => ({ partIndex: e.index, partId: e.modelId }));
        const textureChanges = eff.cloObjectEffects.flatMap((e) => e.cloTextureEffects.map((t) => ({ partIndex: e.index, oldTexture: t.oldTexture, newTexture: t.newTexture })));
        const templates = [...table.clothingSubPalEffects.keys()].sort((a, b) => a - b);
        const picks = templates.length <= 2 ? templates : [templates[0], templates[Math.floor(templates.length / 2)], templates[templates.length - 1]];
        if (picks.length === 0) picks.push(0);
        for (const tpl of picks) {
          for (const shade of [0, 0.5]) {
            const ranges = clothingSubPaletteRanges(table, tpl, (setId) => appearances.loadPaletteSet(setId)?.getPaletteId(shade) ?? 0);
            const subPalettes = ranges.map((r) => ({ paletteId: r.paletteId, offset: r.offset, length: r.length }));
            tablesSeen.add(tableId);
            overrides[`h${heritage}-g${gender}-${slot}${style}-t${tpl}-s${shade}`] = {
              tableId, template: tpl, shade, nSub: subPalettes.length,
              digest: digestOverrides({ basePalette: base, subPalettes, textureChanges, animPartChanges }),
            };
          }
        }
      }
    }
  }
  // Hand-built cases over real palettes and fakes.
  const fake256 = (id: number): number[] => Array.from({ length: 256 }, (_, i) => (id * 1000003 + i * 7919) >>> 0);
  const fake2048 = (id: number): number[] => Array.from({ length: 2048 }, (_, i) => (id * 1000003 + i * 104729) >>> 0);
  const fakeOverrides = (app: AppearanceData, make: (id: number) => number[] | null): unknown => {
    const o = buildAppearanceOverrides(app, (id) => make(id) ?? undefined);
    return { partChanges: o.partChanges ? sortedPairs(o.partChanges) : null, textureOverrides: o.perPartTextureOverrides ? sortedNested(o.perPartTextureOverrides) : null, palette: paletteDigest(o.paletteColors) };
  };
  const handApp: AppearanceData = {
    basePalette: 0x04000001,
    subPalettes: [{ paletteId: 0x04000002, offset: 0, length: 0xc0 }, { paletteId: 0x04000003, offset: 0xc0, length: 0x40 }, { paletteId: 0x04000004, offset: 0x100, length: 0x40 }, { paletteId: 0x04000005, offset: 2040, length: 16 }],
    textureChanges: [{ partIndex: 2, oldTexture: 10, newTexture: 11 }, { partIndex: 2, oldTexture: 12, newTexture: 13 }, { partIndex: 5, oldTexture: 10, newTexture: 14 }],
    animPartChanges: [{ partIndex: 3, partId: 0x01000003 }, { partIndex: 1, partId: 0x01000001 }],
  };
  overrides['hand-2048'] = fakeOverrides(handApp, fake2048);
  overrides['hand-256-1999'] = fakeOverrides({ ...handApp, subPalettes: [{ paletteId: 4, offset: 0, length: 192 }, { paletteId: 5, offset: 192, length: 64 }] }, fake256);
  overrides['hand-base-missing'] = fakeOverrides(handApp, (id) => (id === 0x04000001 ? null : fake2048(id)));
  overrides['hand-sub-missing'] = fakeOverrides(handApp, (id) => (id === 0x04000003 ? null : fake2048(id)));
  overrides['hand-no-base-palette'] = fakeOverrides({ ...handApp, basePalette: 0 }, fake2048);
  overrides['hand-no-sub-palettes'] = fakeOverrides({ ...handApp, subPalettes: [] }, fake2048);
  overrides['hand-empty'] = fakeOverrides({ basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [] }, fake2048);
  const primitives = {
    faceRanges: JSON.parse(JSON.stringify(FACE_SUBPALETTE_RANGES)) as unknown,
    subPaletteScale: Object.fromEntries([0, 1, 100, 255, 256, 257, 1024, 2048, 4096].map((n) => [String(n), subPaletteScale(n)])),
    modifyPalette: ((): unknown => {
      const run = (len: number, off: number, n: number): unknown => {
        const dest = Array.from({ length: len }, (_, i) => i);
        const src = Array.from({ length: Math.max(0, len - 3) }, (_, i) => 1000 + i);
        const ok = modifyPalette(dest, src, off, n);
        return { ok, digest: paletteDigest(dest) };
      };
      return { inRange: run(16, 4, 4), exactEnd: run(16, 8, 8), pastEnd: run(16, 12, 8), srcShort: run(16, 8, 8), zero: run(16, 0, 0) };
    })(),
  };

  // (d) nametag heights.
  const nametagHeights: Record<string, unknown> = {};
  const readSetup = (id: number): SetupModel | null => { try { const d = portal.getFileData(id); return d ? new SetupModel(new DatReader(d)) : null; } catch { return null; } };
  const playerSetups = [...new Set(sexList.map((s) => s.sex.setupId))].sort((a, b) => a - b);
  const others: number[] = [];
  {
    const all = portal.listFileIds(0x02).sort((a, b) => a - b).filter((id) => { const s = readSetup(id); return !!s && s.parts.length >= 2 && !playerSetups.includes(id); });
    for (let k = 0; k < 12; k++) others.push(all[Math.floor((k * all.length) / 12)]);
  }
  // THREE.Box3.setFromObject over the group, without importing three: each geometry's own box through the node's world matrix, unioned
  // (expandByObject's non-precise path; the box methods are on the objects the mesh build hands over).
  interface BoxLike { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number }; clone(): BoxLike; applyMatrix4(m: unknown): BoxLike }
  interface NodeLike {
    scale: { setScalar(n: number): unknown }; updateMatrixWorld(force?: boolean): void; matrixWorld: unknown;
    traverse(f: (o: { matrixWorld: unknown; geometry?: { boundingBox: BoxLike | null; computeBoundingBox(): void } }) => void): void;
  }
  const boxOf = (group: NodeLike): { min: number[]; max: number[] } | null => {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    group.traverse((o) => {
      const g = o.geometry;
      if (!g) return;
      if (g.boundingBox === null) g.computeBoundingBox();
      if (!g.boundingBox) return;
      const b = g.boundingBox.clone().applyMatrix4(o.matrixWorld);
      min[0] = Math.min(min[0], b.min.x); min[1] = Math.min(min[1], b.min.y); min[2] = Math.min(min[2], b.min.z);
      max[0] = Math.max(max[0], b.max.x); max[1] = Math.max(max[1], b.max.y); max[2] = Math.max(max[2], b.max.z);
    });
    return min[0] > max[0] || min[1] > max[1] || min[2] > max[2] ? null : { min, max };
  };
  const r4 = (n: number): number => Math.round(n * 1e6) / 1e6;
  for (const id of [...playerSetups, ...others]) {
    const group = setups.createSetupMeshWithOverrides(id, PLACEMENT_RESTING);
    const perScale: Record<string, unknown> = {};
    for (const scale of [1, 1.5]) {
      if (!group) { perScale[String(scale)] = null; continue; }
      group.scale.setScalar(scale);
      group.updateMatrixWorld(true);
      const box = boxOf(group as unknown as NodeLike);
      perScale[String(scale)] = !box ? { empty: true } : {
        min: [r4(box.min[0]), r4(box.min[1]), r4(box.min[2])], max: [r4(box.max[0]), r4(box.max[1]), r4(box.max[2])], height: r4(Math.max(0.3, box.max[1] - 0)),
      };
    }
    nametagHeights[`0x${id.toString(16)}`] = { player: playerSetups.includes(id), scales: perScale };
  }

  return {
    counts: { looks: Object.keys(looks).length, overrides: Object.keys(overrides).length, clothingTables: tablesSeen.size, nametagSetups: Object.keys(nametagHeights).length },
    looks, overrides, primitives, nametagHeights,
  };
}
