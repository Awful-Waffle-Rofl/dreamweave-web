/**
 * DreamWeave fork: the portal files the boot draws from before any redraw path exists, for local dat streaming phase 2
 * (design: "Web client: stream game files from local disk", 2026-12-12).
 *
 * With the portal ranged, Textures (0x06) and Waves (0x0A) are not resident at open. The hosted set carries the files the
 * pre-world code reads in its boot, world and ui packs, and `openLocalStreamingDats` has to make the same files resident
 * itself, because a file that is still on the disk reads as null and a one-shot builder keeps what it built from that
 * null. This module only says WHICH files: `planPortalRoots` is pure over resident reads, so it is unit-tested on the real
 * portal directory, and open.ts hands its roots to the closure walker (`DatClosure.ensure`), which follows Surface ->
 * Texture -> Palette, Font -> glyph sheets and Setup -> GfxObj -> Surface edges to the leaves.
 *
 * Each group below is either prefetched here or already eager, and the group's comment says which and why. Nothing here
 * reads the network and nothing writes: it names ids of the player's own portal.dat.
 */
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { CharacterGenerator } from '@ac/dat-parser/file-types/CharacterGenerator.js';
import { ClothingTable } from '@ac/dat-parser/file-types/ClothingTable.js';
import { PaletteSet } from '@ac/dat-parser/file-types/PaletteSet.js';
import { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import { readDidMapper } from '@ac/dat-parser/file-types/DidMapper.js';
import { parseMasterProperty, setMasterPropertyTypes } from '@ac/dat-parser/file-types/LayoutDesc.js';
import { RegionDesc } from '@ac/dat-parser/file-types/RegionDesc.js';
import { DatFileSubset } from '@ac/dat-parser/RangedDat.js';
import { layoutArtIds, skyObjectRoots } from '../../dat/streaming/DatClosure.js';
import { type FileKey, fileKey, splitFileKey } from '../../dat/streaming/DatStore.js';
import { PREWORLD_LAYOUTS } from '../../dat/streaming/StreamingDats.js';
import { CHARGEN_LAYOUTS, inWorldLayoutIds } from '../../dat/streaming/WorldSplit.js';
import { type ChargenPrefetchSources, chargenAppearanceIds, chargenBaseIds } from '../../models/ChargenPrefetch.js';
import { regionDetailSurfaces } from '@ac/world-geom/detailSurfaces.js';
import { PATCH_SPLASH_DAT_FILES, patchSplashDependencies } from '../../ui/PatchScreen.js';
import { MAP_HOUSE_ICON_MEDIA } from '../../ui/MapMarkers.js';
import type { LocalChainReader, LocalDatDirectory } from './types.js';

/** The UI font every panel and the chat draw (GameUI.loadUiFontAsset; main.ts reads its sheets at init). */
export const UI_FONT_ID = 0x40000000;
/** The tunnel portal space draws (acgl2's PortalTunnel): Setup, DidMapper, Animation. */
export const PORTAL_SPACE_IDS: readonly number[] = [0x02000306, 0x25000010, 0x030005ac];
/** The UICURSOR DidMapper (CursorManager.UICURSOR_MAPPER_ID): its client table names every cursor bitmap. */
const UICURSOR_MAPPER_ID = 0x2500000f;

/** What the plan reads: resident portal files (eager in phase 2) and the language dat (whole). */
export interface PortalRootSources {
  portal: { getFileData(id: number): ArrayBuffer | null; hasFile(id: number): boolean };
  local: { listFileIds(prefix?: number): number[]; getFileData(id: number): ArrayBuffer | null };
  /** GameUI's preload art (`GameUI.preloadTextureIds`). Absent: that group is empty. */
  preloadTextureIds?: () => readonly number[];
}

/** The roots, by what draws from them. Every id is a portal id; the closure walker follows each to its leaves. */
export interface PortalRootPlan {
  /**
   * The patch splash (title image, the meter frames, the Cancel button's four faces, four fonts, the button-press SoundTable
   * and the waves it can pick). Prefetched: textures and waves are not eager, and the splash is the first thing drawn.
   */
  splash: number[];
  /**
   * The pre-world screens' art (PREWORLD_LAYOUTS: the launcher, character select, dialogs). Prefetched: LayoutRenderer
   * draws a pre-world screen once and never repaints it.
   */
  preworld: number[];
  /**
   * Everything the world build and the HUD read synchronously at boot, prefetched: the terrain materials, blend and road
   * overlays and the detail surfaces (TerrainRenderer / DetailTexturing build them once, from RegionDesc 0x13000000's
   * TexMerge: mirrors tools/lib/world-split.ts regionTerrainLeaves), the sky's objects (skyObjectRoots), portal space,
   * the cursors, the UI font, the house icon, GameUI's preload art, and the art of every in-world and every
   * character-creation layout (uiArtRoots and CHARGEN_LAYOUTS, which the hosted set loads as its ui and world packs).
   */
  world: number[];
  /**
   * The subset of `world` whose textures are only ever drawn at the portal level: the landscape kind never takes the
   * highres level (TextureSamplerPrefs.usesHighResLevel), so a Very High walk must not pull level 0 for these (TextureManager
   * and the road, corner and side maps read the portal level only). Terrain is ~40 textures but their level 0 files are large.
   */
  landscape: number[];
}

const uniq = (ids: Iterable<number | undefined>): number[] => {
  const out = new Set<number>();
  for (const id of ids) if (id) out.add(id >>> 0);
  return [...out];
};

/** MasterProperty must be registered before any LayoutDesc property is read; the hosted open does the same (StreamingDats.ts). */
export function registerMasterProperty(portal: Pick<PortalRootSources['portal'], 'getFileData'>): void {
  const mp = portal.getFileData(0x39000001);
  if (mp) setMasterPropertyTypes(parseMasterProperty(new DatReader(mp)));
}

/** The splash's own roots: its files plus what its fonts and its press sound name (resident, eager types only). */
export function splashRootIds(portal: Pick<PortalRootSources['portal'], 'getFileData'>): number[] {
  const out = new Set<number>(PATCH_SPLASH_DAT_FILES.map((id) => id >>> 0));
  for (const id of PATCH_SPLASH_DAT_FILES) {
    const data = (id >>> 24) === 0x06 ? null : portal.getFileData(id); // a texture's palette comes through the closure walk
    if (!data) continue;
    try { for (const d of patchSplashDependencies(id, data)) if (d) out.add(d >>> 0); } catch { /* the closure walk still reaches the files */ }
  }
  return [...out];
}

/**
 * The chargen preview's human base figures: for the three human heritages (1 Aluvian, 2 Gharu'ndim, 3 Sho) and both
 * sexes, the figure before any choice (`chargenBaseIds`) and the default appearance's build (`chargenAppearanceIds`:
 * hair, eyes, nose, mouth, clothing). The hosted set keeps these in worldCore (WorldSplit.ts: "the human base figures
 * every human in the world is built from"), so they are resident from the boot; here they are textures and GfxObjs the
 * closure walk reaches from these roots. Reads the CharGen 0x0E000002, PaletteSets and ClothingTables, all eager types.
 */
export function chargenFigureRootIds(portal: Pick<PortalRootSources['portal'], 'getFileData'>): number[] {
  const data = portal.getFileData(0x0e000002);
  if (!data) return [];
  const charGen = new CharacterGenerator(new DatReader(data));
  const src: ChargenPrefetchSources = {
    loadPaletteSet: (id) => { const d = portal.getFileData(id); return d ? new PaletteSet(new DatReader(d)) : null; },
    loadClothingTable: (id) => { const d = portal.getFileData(id); return d ? new ClothingTable(new DatReader(d)) : null; },
    setupParts: (id) => { const d = portal.getFileData(id); return d ? new SetupModel(new DatReader(d)).parts : null; },
  };
  const appearance = {
    hairStyle: 0, hairColor: 0, eyesStrip: 0, eyeColor: 0, skinColor: 0, noseStyle: 0, mouthStyle: 0, headgearStyle: 0, headgearColor: 0,
    shirtStyle: 0, shirtColor: 0, pantsStyle: 0, pantsColor: 0, footwearStyle: 0, footwearColor: 0,
  } as unknown as Parameters<typeof chargenAppearanceIds>[1];
  const out = new Set<number>();
  for (const heritage of HUMAN_HERITAGES) {
    for (const gender of [1, 2]) {
      const sex = charGen.heritageGroups.get(heritage)?.genders.get(gender);
      if (!sex) continue;
      for (const id of chargenBaseIds(sex, src, heritage)) out.add(id);
      for (const id of chargenAppearanceIds(sex, appearance, src)) out.add(id);
    }
  }
  return [...out];
}

/** Aluvian, Gharu'ndim, Sho: the heritages whose figures every human in the world is built from. */
const HUMAN_HERITAGES: readonly number[] = [1, 2, 3];

/** The terrain materials' textures: terrain, detail, corner and side alpha maps and road maps, and the three detail surfaces. */
export function terrainRootIds(portal: Pick<PortalRootSources['portal'], 'getFileData'>): number[] {
  const region = portal.getFileData(0x13000000);
  if (!region) return [];
  const tm = new RegionDesc(new DatReader(region)).terrainInfo.landSurfaces.texMerge;
  if (!tm) return [];
  const detail = regionDetailSurfaces(tm);
  return uniq([
    ...tm.terrainDesc.flatMap((d) => [d.terrainTex.texGID, d.terrainTex.detailTexGID]),
    ...tm.cornerTerrainMaps.map((m) => m.texGID),
    ...tm.sideTerrainMaps.map((m) => m.texGID),
    ...tm.roadMaps.map((m) => m.roadTexGID),
    detail.landscape?.texGID, detail.building?.texGID, detail.environment?.texGID, detail.object?.texGID,
  ]);
}

/** The terrain roots that draw only the portal level: the landscape textures, the alpha maps and road maps, the landscape detail surface. */
export function landscapeRootIds(portal: Pick<PortalRootSources['portal'], 'getFileData'>): number[] {
  const region = portal.getFileData(0x13000000);
  if (!region) return [];
  const tm = new RegionDesc(new DatReader(region)).terrainInfo.landSurfaces.texMerge;
  if (!tm) return [];
  return uniq([
    ...tm.terrainDesc.map((d) => d.terrainTex.texGID),
    ...tm.cornerTerrainMaps.map((m) => m.texGID),
    ...tm.sideTerrainMaps.map((m) => m.texGID),
    ...tm.roadMaps.map((m) => m.roadTexGID),
    regionDetailSurfaces(tm).landscape?.texGID,
  ]);
}

/** The sky's object ids across every day group (RegionDesc SkyDesc). */
export function skyRootIds(portal: Pick<PortalRootSources['portal'], 'getFileData'>): number[] {
  const region = portal.getFileData(0x13000000);
  if (!region) return [];
  return skyObjectRoots(new RegionDesc(new DatReader(region)).skyInfo).map((k) => splitFileKey(k).id);
}

/** The cursor bitmaps the UICURSOR mapper names (CursorManager reads them through TextureManager on first use). */
export function cursorRootIds(portal: Pick<PortalRootSources['portal'], 'getFileData'>): number[] {
  const data = portal.getFileData(UICURSOR_MAPPER_ID);
  if (!data) return [];
  return uniq(readDidMapper(new DatReader(data)).client.enumToId.values());
}

/**
 * The roots of phase 2, by group. A group whose inputs fail to read is empty and `onProblem` names it (a failure never
 * blocks the boot: what is missing then streams on its first miss, as in the hosted set).
 */
export function planPortalRoots(src: PortalRootSources, onProblem: (group: string, err: unknown) => void = () => undefined): PortalRootPlan {
  const group = <T>(name: string, fn: () => T, empty: T): T => {
    try { return fn(); } catch (e) { onProblem(name, e); return empty; }
  };
  group('MasterProperty', () => registerMasterProperty(src.portal), undefined);
  const splash = group('splash', () => splashRootIds(src.portal), [] as number[]);
  const preworld = group('pre-world layouts', () => uniq(layoutArtIds(src.local, PREWORLD_LAYOUTS)), [] as number[]);
  const world = uniq([
    ...group('terrain', () => terrainRootIds(src.portal), [] as number[]),
    ...group('sky', () => skyRootIds(src.portal), [] as number[]),
    ...PORTAL_SPACE_IDS,
    ...group('cursors', () => cursorRootIds(src.portal), [] as number[]),
    ...group('chargen figures', () => chargenFigureRootIds(src.portal), [] as number[]),
    UI_FONT_ID,
    MAP_HOUSE_ICON_MEDIA,
    ...group('GameUI preload', () => [...(src.preloadTextureIds?.() ?? [])], [] as number[]),
    ...group('in-world layouts', () => layoutArtIds(src.local, inWorldLayoutIds(src.local)), [] as number[]),
    ...group('chargen layouts', () => layoutArtIds(src.local, CHARGEN_LAYOUTS), [] as number[]),
  ]);
  const landscape = group('landscape', () => landscapeRootIds(src.portal), [] as number[]);
  return { splash, preworld, world, landscape };
}

/** The roots of a plan as closure keys, every group once. */
export function planKeys(plan: PortalRootPlan): FileKey[] {
  return uniq([...plan.splash, ...plan.preworld, ...plan.world]).map((id) => fileKey('portal', id));
}

/**
 * The splash's files read straight from the portal file, before the store loads its (large) eager set, so the patch splash
 * can draw while that load runs (the hosted set does the same with `loadPatchSplashFiles` over byte ranges). A
 * `DatFileSubset` is what the splash builder takes. Rejects on a read error; the caller treats that as "no early splash".
 */
export async function readSplashSubset(directory: Pick<LocalDatDirectory, 'find'>, reader: LocalChainReader): Promise<DatFileSubset> {
  const got = new Map<number, ArrayBuffer>();
  let want = new Set<number>(PATCH_SPLASH_DAT_FILES.map((id) => id >>> 0));
  for (let depth = 0; want.size > 0 && depth < 4; depth++) {
    const entries = [...want].filter((id) => !got.has(id)).flatMap((id) => { const e = directory.find(id); return e ? [e] : []; });
    if (entries.length === 0) break;
    const read = await reader.readMany(entries);
    const next = new Set<number>();
    for (const [id, buf] of read) {
      got.set(id >>> 0, buf);
      try {
        for (const d of patchSplashDependencies(id, buf)) if (d && !got.has(d >>> 0)) next.add(d >>> 0);
      } catch { /* a file that does not parse names nothing; the store's prefetch reaches whatever it needs */ }
    }
    want = next;
  }
  return new DatFileSubset(got);
}
