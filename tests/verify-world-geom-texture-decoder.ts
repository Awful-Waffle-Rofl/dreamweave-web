/**
 * @ac/world-geom TextureDecoder: the three.js-free texture decode shared by the three.js renderer
 * (TextureManager, which delegates to it) and the acgl2 renderer.
 *
 * Every pinned value below was recorded from TextureManager as it stood BEFORE the decode was moved
 * out of it (origin world-geom-extract 87211c20), run over the retail portal.dat / client_highres.dat,
 * never from the new code: a no-behaviour-change extraction is proven by expected values that come
 * from the old code. The cases live in tests/_harness/textureGoldenCases.ts and run twice, against
 * TextureDecoder directly and against TextureManager, so the delegation is pinned too.
 *
 * Dat-backed cases skip without dats (ACJS_DAT_DIR / dat/); the pure-helper cases always run.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { Texture, SurfacePixelFormat } from '../packages/dat-parser/src/file-types/Texture.js';
import {
  TextureDecoder, hashPaletteColors, boxDownsampleRGBA, downsampleRGBA, scaleRGBAForShift, cropRGBA,
  pointSubsampleRGBA, shiftedTextureSize, isPalettedImage, markPalettedImage,
} from '@ac/world-geom/TextureDecoder.js';
import * as geomIndex from '@ac/world-geom';
import { TextureManager, hashPaletteColors as managerHash } from '../packages/renderer/src/models/TextureManager.js';
import * as prefs from '../packages/renderer/src/models/TextureSamplerPrefs.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import {
  buildCases, cacheTraces, observe, pureObservations, ST_IDS, PALETTES, TRACE_IDS, IDS,
  type DecoderLike, type RgbaLike,
} from './_harness/textureGoldenCases.js';

const hasPortal = existsSync(DAT_PATHS.portal);
const hasHighRes = hasPortal && existsSync(DAT_PATHS.highres);

/** case name -> observation, from the old TextureManager over the retail dats. */
const GOLDEN: ReadonlyArray<readonly [string, string]> = [
  ['direct R8G8B8 0x6000133', '20x20 627a66779aaca40de35a69f9'],
  ['direct R8G8B8 0x6006509', '128x128 1d1ea64a5bc6471370d62482'],
  ['direct A8R8G8B8 0x6000faa', '32x32 8c3b38bb13acb1f7c476af4d'],
  ['direct A8R8G8B8 0x6002f92', '32x32 4aa5515aadf49a556a2a32c6'],
  ['direct R5G6B5 0x6006402', '256x256 52aa45955554824c70a54355'],
  ['direct A4R4G4B4 0x6006430', '64x64 d545249804bf57ddc3bb4525'],
  ['direct A8 0x6005ece', '512x189 82dd86f0b6fa8286657c39e4'],
  ['direct P8 0x6005ce1', '64x64 a3050f8527d62cdd4ab07f4f'],
  ['direct P8 0x6005cd8', '256x256 5f65bb66e2d1ea17679d4f3c'],
  ['direct INDEX16 0x6003792', '64x64 5dfa14f6cd871f67603fb18e'],
  ['direct INDEX16 0x600378e', '128x128 d3666356a55072db77b2a78e'],
  ['direct INDEX16 0x6007529', '128x64 91fc0dd774b0f030c1de9316'],
  ['direct LSCAPE_R8G8B8 0x6003794', '256x256 0f3754a6901b2e20a3f8c914'],
  ['direct LSCAPE_R8G8B8 0x6006286', '128x128 260961fca9250ab33e8b8fe0'],
  ['direct LSCAPE_ALPHA 0x60037d8', '64x64 609cbdab26d1b49f250e9c34'],
  ['direct DXT1 0x600396b', '8x8 5341e6b2646979a70e576530'],
  ['direct DXT1 0x600394e', '64x64 43393e6391cc11601d9b70b3'],
  ['direct DXT1 0x6004635', '64x128 44c17a83c59d1553b6c4bcef'],
  ['direct DXT3 0x6006992', '256x512 47a3e8bed0a4f7d0bc2ab07d'],
  ['direct DXT5 0x6003f7b', '32x16 55c3337d70d7eb53667dc1a3'],
  ['direct DXT5 0x6003e9c', '64x64 c30c8fe5cde5bcca5e561489'],
  ['direct JPEG (sync decode is the empty image) 0x6004d5f', '0x0 e3b0c44298fc1c149afbf4c8'],
  ['direct missing id', 'null'],
  ['direct 0x6005ce1 with palette 0x400007e', '64x64 04517c0bd974d60714baa5f2'],
  ['direct 0x6005ce1 with palette 0x40002f5', '64x64 c7246949af584aff4ae8fc3c'],
  ['direct 0x6005ce1 with absent palette', '64x64 daf267e774cdb2a46fbefefa'],
  ['direct 0x6003792 with palette 0x400007e', '64x64 009b829276c84770fe985446'],
  ['direct 0x6003792 with palette 0x40002f5', '64x64 3388a8be1b114643e8052f68'],
  ['direct 0x6003792 with absent palette', '64x64 2de6f99fe89e370860d52c79'],
  ['palette colors a', '[4279896064,4279831812,4279635213,4279701028,4281405440,4281144579,4281080333,4281866500,4282259712,4282260484,4282785792,4282786308,4282786308,4282786308,4282589957,4282196751]'],
  ['palette colors count a', '2048'],
  ['palette colors absent', 'null'],
  ['jpeg data url', 'str:85575:12875eb66f4db53fe22c0d87'],
  ['jpeg data url of a non-jpeg', 'null'],
  ['jpeg data url of a missing id', 'null'],
  ['async direct DXT5 (non-jpeg path)', '64x64 c30c8fe5cde5bcca5e561489'],
  ['async direct INDEX16 with palette', '64x64 009b829276c84770fe985446'],
  ['async icon (0x06)', '8x8 5341e6b2646979a70e576530'],
  ['async icon (0x05)', '256x256 2c63313aa90b243932ab9699'],
  ['icon (0x06)', '32x32 8c3b38bb13acb1f7c476af4d'],
  ['icon (0x05)', '64x64 7463c1a462e6c097d0bd800e'],
  ['icon with a missing id of an unknown type', 'null'],
  ['surface single101 0x5000015 levels', '[100683625]'],
  ['surface single101 0x5000015 rgba', '32x32 06dbf9ed71d9fc220ee42f6f paletted'],
  ['surface single101 0x5000015 clipmap', '32x32 06dbf9ed71d9fc220ee42f6f paletted'],
  ['surface single101 0x5000015 hires id', 'null'],
  ['surface single101 0x5000015 portal id', '100683625'],
  ['surface single41 0x50025ba levels', '[100687064]'],
  ['surface single41 0x50025ba rgba', '256x256 5f65bb66e2d1ea17679d4f3c paletted'],
  ['surface single41 0x50025ba clipmap', '256x256 461b88ae6f442acb00bd3ec4 paletted'],
  ['surface single41 0x50025ba hires id', 'null'],
  ['surface single41 0x50025ba portal id', '100687064'],
  ['surface singleDXT1 0x5000ff3 levels', '[100677536]'],
  ['surface singleDXT1 0x5000ff3 rgba', '256x256 2c63313aa90b243932ab9699'],
  ['surface singleDXT1 0x5000ff3 clipmap', '256x256 2c63313aa90b243932ab9699'],
  ['surface singleDXT1 0x5000ff3 hires id', 'null'],
  ['surface singleDXT1 0x5000ff3 portal id', '100677536'],
  ['surface singleDXT5 0x5000d14 levels', '[100677956]'],
  ['surface singleDXT5 0x5000d14 rgba', '256x128 03882d0a14de7940090d5808'],
  ['surface singleDXT5 0x5000d14 clipmap', '256x128 03882d0a14de7940090d5808'],
  ['surface singleDXT5 0x5000d14 hires id', 'null'],
  ['surface singleDXT5 0x5000d14 portal id', '100677956'],
  ['surface singleDXT3 0x5002e7f levels', '[100690322]'],
  ['surface singleDXT3 0x5002e7f rgba', '256x512 47a3e8bed0a4f7d0bc2ab07d'],
  ['surface singleDXT3 0x5002e7f clipmap', '256x512 47a3e8bed0a4f7d0bc2ab07d'],
  ['surface singleDXT3 0x5002e7f hires id', 'null'],
  ['surface singleDXT3 0x5002e7f portal id', '100690322'],
  ['surface single21 0x5001230 levels', '[100678324]'],
  ['surface single21 0x5001230 rgba', '64x64 7463c1a462e6c097d0bd800e'],
  ['surface single21 0x5001230 clipmap', '64x64 7463c1a462e6c097d0bd800e'],
  ['surface single21 0x5001230 hires id', 'null'],
  ['surface single21 0x5001230 portal id', '100678324'],
  ['surface single20 0x5001273 levels', '[100680385]'],
  ['surface single20 0x5001273 rgba', '128x128 bb819547bbc5083197d30c38'],
  ['surface single20 0x5001273 clipmap', '128x128 bb819547bbc5083197d30c38'],
  ['surface single20 0x5001273 hires id', 'null'],
  ['surface single20 0x5001273 portal id', '100680385'],
  ['surface single243 0x5001456 levels', '[100677657]'],
  ['surface single243 0x5001456 rgba', '256x256 114da74de4f5ff93b94fbe4c'],
  ['surface single243 0x5001456 clipmap', '256x256 114da74de4f5ff93b94fbe4c'],
  ['surface single243 0x5001456 hires id', 'null'],
  ['surface single243 0x5001456 portal id', '100677657'],
  ['surface single23 0x5002c85 levels', '[100688898]'],
  ['surface single23 0x5002c85 rgba', '256x256 52aa45955554824c70a54355'],
  ['surface single23 0x5002c85 clipmap', '256x256 52aa45955554824c70a54355'],
  ['surface single23 0x5002c85 hires id', 'null'],
  ['surface single23 0x5002c85 portal id', '100688898'],
  ['surface single26 0x5002c94 levels', '[100688944]'],
  ['surface single26 0x5002c94 rgba', '64x64 d545249804bf57ddc3bb4525'],
  ['surface single26 0x5002c94 clipmap', '64x64 d545249804bf57ddc3bb4525'],
  ['surface single26 0x5002c94 hires id', 'null'],
  ['surface single26 0x5002c94 portal id', '100688944'],
  ['surface single101 0x5000015 with palette 0x400007e', '32x32 fbba44aadab863b9d6bd1158 paletted'],
  ['surface single101 0x5000015 with palette 0x40002f5 clipmap', '32x32 69314dd809d5c07fe4054038 paletted'],
  ['surface single101 0x5000015 composite palette', '32x32 fbba44aadab863b9d6bd1158 paletted'],
  ['surface single101 0x5000015 composite palette clipmap', '32x32 69314dd809d5c07fe4054038 paletted'],
  ['surface single41 0x50025ba with palette 0x400007e', '256x256 9b215527431e3bf11022310e paletted'],
  ['surface single41 0x50025ba with palette 0x40002f5 clipmap', '256x256 8f8718bace7996913114474e paletted'],
  ['surface single41 0x50025ba composite palette', '256x256 9b215527431e3bf11022310e paletted'],
  ['surface single41 0x50025ba composite palette clipmap', '256x256 8f8718bace7996913114474e paletted'],
  ['surface singleDXT1 composite palette is ignored', '256x256 2c63313aa90b243932ab9699'],
  ['surface single21 composite palette is ignored', '64x64 7463c1a462e6c097d0bd800e'],
  ['surface missing', 'null'],
  ['surface missing levels', 'null'],
  ['surface missing hires id', 'null'],
  ['surface missing with composite palette', 'null'],
  ['surface hiRes101 0x500000c levels', '[100678557,100678558]'],
  ['surface hiRes101 0x500000c has hires level', 'true'],
  ['surface hiRes101 0x500000c hires id', '100678557'],
  ['surface hiRes101 0x500000c portal id', '100678558'],
  ['surface hiRes101 0x500000c portal rgba', '128x128 3517aabe36fa14853fec5f08 paletted'],
  ['surface hiRes101 0x500000c hires rgba', '256x256 2578090dc05cb67f26215401 paletted'],
  ['surface hiRes101 0x500000c hires rgba clipmap', '256x256 2578090dc05cb67f26215401 paletted'],
  ['surface hiRes101 0x500000c hires composite palette', '256x256 d60ee0e55978912d3f9a3c36 paletted'],
  ['surface hiResDXT1 0x5000ece levels', '[100688527,100681140]'],
  ['surface hiResDXT1 0x5000ece has hires level', 'true'],
  ['surface hiResDXT1 0x5000ece hires id', '100688527'],
  ['surface hiResDXT1 0x5000ece portal id', '100681140'],
  ['surface hiResDXT1 0x5000ece portal rgba', '64x128 fa22d88e0a216fbaf2a075b9 paletted'],
  ['surface hiResDXT1 0x5000ece hires rgba', '1024x1024 c8f0f4c6e10e6e53dbffefc6'],
  ['surface hiResDXT1 0x5000ece hires rgba clipmap', '1024x1024 c8f0f4c6e10e6e53dbffefc6'],
  ['surface hiResDXT1 0x5000ece hires composite palette', '1024x1024 c8f0f4c6e10e6e53dbffefc6'],
  ['surface multiPortal101 0x500009b levels', '[100684060,100684060]'],
  ['surface multiPortal101 0x500009b has hires level', 'true'],
  ['surface multiPortal101 0x500009b hires id', '100684060'],
  ['surface multiPortal101 0x500009b portal id', '100684060'],
  ['surface multiPortal101 0x500009b portal rgba', '128x128 8097f259c9bf5e268f572ad2 paletted'],
  ['surface multiPortal101 0x500009b hires rgba', '128x128 8097f259c9bf5e268f572ad2 paletted'],
  ['surface multiPortal101 0x500009b hires rgba clipmap', '128x128 8097f259c9bf5e268f572ad2 paletted'],
  ['surface multiPortal101 0x500009b hires composite palette', '128x128 8097f259c9bf5e268f572ad2 paletted'],
  ['surface multiPortalOther 0x5001846 levels', '[100687203,100687203]'],
  ['surface multiPortalOther 0x5001846 has hires level', 'true'],
  ['surface multiPortalOther 0x5001846 hires id', '100687203'],
  ['surface multiPortalOther 0x5001846 portal id', '100687203'],
  ['surface multiPortalOther 0x5001846 portal rgba', '128x256 9a140683ad28c7463e8c7d7d'],
  ['surface multiPortalOther 0x5001846 hires rgba', '128x256 9a140683ad28c7463e8c7d7d'],
  ['surface multiPortalOther 0x5001846 hires rgba clipmap', '128x256 9a140683ad28c7463e8c7d7d'],
  ['surface multiPortalOther 0x5001846 hires composite palette', '128x256 9a140683ad28c7463e8c7d7d'],
];

/** Cache behaviour recorded from the old TextureManager (see cacheTraces for what each entry means). */
const TRACES: Record<string, unknown> = {
  sameKeyIdentical: true,
  otherPaletteKeyDistinct: true,
  clipmapKeyDistinct: true,
  nullPaletteEqualsZeroKey: true,
  directKeyIdentical: true,
  hiresKeyDistinctFromPortalKey: true,
  hiresKeyIdentical: true,
  lruTouchedSurvives: true,
  lruNewestSurvives: true,
  lruLeastRecentEvicted: true,
  lruSharedAcrossKeyKinds: true,
  unlimitedKeepsOldest: true,
  clearDropsImages: true,
  paletteHitIdentical: true,
  paletteTouchedSurvives: true,
  paletteLeastRecentEvicted: true,
  paletteMissingIsNull: true,
  missDirect: [true, false, true],
  missLevels: [true, false, true, 2],
  missPalette: [true, false, true],
};

/** Pure-helper observations recorded from the old TextureManager / TextureSamplerPrefs. */
const PURE: Record<string, unknown> = {
  hashPaletteColors: ["ztntfp.1kl6d44.0", "4ufoi5.o5lr44.1", "1gpxvo6.1r5v9yl.3", "l5ewll.1hwud20.256"],
  boxIdentity: true,
  box2x3_7x5: "3x1 5793a30ef44859951d4a2e11",
  box3x1_7x5: "2x5 236720ce7861863c1c66fbb1",
  box4x4_64x48: "16x12 88e97a6fa2ef7341be3154e7",
  box2x1_64x48: "32x48 561366bf1e7579fe65d8b4cb",
  boxOversized: "1x1 16b089d0369fbd7e0c9bf12d",
  boxFractionalFactorFloors: "32x24 c8b42a7e55231c2d38ebee5c",
  down0: true,
  down1: "32x24 c8b42a7e55231c2d38ebee5c",
  down3: "8x6 ef98a2494b2921089072884b",
  down9: "1x1 4ceaa03f1f41afc21874ca58",
  downOdd: "1x1 bc39da581afd74beb901aa6c",
  scaleSame: true,
  scale2: "16x12 88e97a6fa2ef7341be3154e7",
  scaleFloor: "8x8 f23dd3d50f880edff6c6bc23",
  scaleFloor16: "16x16 329634f22c3d155be9176a0d",
  shiftedSizes: [128, 8, 8, 8, 4, 0, 100, 1],
  crop: "20x11 779f52076d97d1da103960d8",
  cropSame: true,
  cropClamped: "64x1 72c83786affb3eb9132c1e50",
  subsample: "16x12 0068298e71ff8f937694793b",
  subsampleSame: true,
  subsampleUneven: "20x7 a8757f4898fe8ce7674a7e25",
  realBox: "32x32 97885197d8d3f2ee011f2de6",
  realDown2: "16x16 c2d6c9077a029bbbb88d4f44",
  realScale: "16x16 915af09c71f9ef49072edb78",
  realCrop: "24x24 cddccf213b475314f0a19205",
};

const paletted = (o: object): boolean => isPalettedImage(o);

describe('TextureDecoder pure helpers', () => {
  const api = { hashPaletteColors, boxDownsampleRGBA, downsampleRGBA, scaleRGBAForShift, cropRGBA, pointSubsampleRGBA, shiftedTextureSize };

  it('hashPaletteColors, the mip box filter and the crop / subsample / size helpers match the old outputs', () => {
    const got = pureObservations(api, null, paletted);
    const expected = Object.fromEntries(Object.entries(PURE).filter(([k]) => !k.startsWith('real')));
    expect(got).toEqual(expected);
  });

  it('the renderer keeps exporting the same functions (TextureManager and TextureSamplerPrefs forward to the package)', () => {
    expect(managerHash).toBe(hashPaletteColors);
    expect(prefs.boxDownsampleRGBA).toBe(boxDownsampleRGBA);
    expect(prefs.downsampleRGBA).toBe(downsampleRGBA);
    expect(prefs.scaleRGBAForShift).toBe(scaleRGBAForShift);
    expect(prefs.cropRGBA).toBe(cropRGBA);
    expect(prefs.pointSubsampleRGBA).toBe(pointSubsampleRGBA);
    expect(prefs.shiftedTextureSize).toBe(shiftedTextureSize);
    expect(prefs.isPalettedImage).toBe(isPalettedImage);
    expect(prefs.markPalettedImage).toBe(markPalettedImage);
    expect(prefs.RETAIL_MIN_TEX_SIZE).toBe(8);
  });

  it('the paletted mark is per image object and survives only on the marked object', () => {
    const a = { width: 1, height: 1, data: new Uint8Array(4) };
    const b = { width: 1, height: 1, data: new Uint8Array(4) };
    expect(isPalettedImage(a)).toBe(false);
    expect(markPalettedImage(a)).toBe(a);
    expect(isPalettedImage(a)).toBe(true);
    expect(isPalettedImage(b)).toBe(false);
    expect(isPalettedImage(null)).toBe(false);
  });

  it('the package index exports the decoder', () => {
    expect(geomIndex.TextureDecoder).toBe(TextureDecoder);
  });
});

type Make = (portal: DatDatabase, highRes: DatDatabase | null, maxRgba?: number) => DecoderLike & { clear(): void };

const IMPLEMENTATIONS: Array<[string, Make]> = [
  ['TextureDecoder', (p, h, max = 4096) => new TextureDecoder(p, max, h)],
  ['TextureManager (delegating)', (p, h, max = 4096) => new TextureManager(p, 2048, max, h)],
];

describe.skipIf(!hasPortal)('TextureDecoder over the retail dats (golden values from the pre-extraction TextureManager)', () => {
  let portal: DatDatabase;
  let highRes: DatDatabase | null = null;
  beforeAll(() => {
    portal = openDat(DAT_PATHS.portal);
    if (hasHighRes) highRes = openDat(DAT_PATHS.highres);
  });

  it('the direct-texture cases cover every pixel format present in portal.dat', () => {
    const expectFormat = (ids: readonly number[], f: SurfacePixelFormat): void => {
      for (const id of ids) expect(Texture.read(new DatReader(portal.getFileData(id)!)).format, '0x' + id.toString(16)).toBe(f);
    };
    expectFormat(IDS.r8g8b8, SurfacePixelFormat.PFID_R8G8B8);
    expectFormat(IDS.a8r8g8b8, SurfacePixelFormat.PFID_A8R8G8B8);
    expectFormat(IDS.r5g6b5, SurfacePixelFormat.PFID_R5G6B5);
    expectFormat(IDS.a4r4g4b4, SurfacePixelFormat.PFID_A4R4G4B4);
    expectFormat(IDS.a8, SurfacePixelFormat.PFID_A8);
    expectFormat(IDS.p8, SurfacePixelFormat.PFID_P8);
    expectFormat(IDS.index16, SurfacePixelFormat.PFID_INDEX16);
    expectFormat(IDS.lscapeRgb, SurfacePixelFormat.PFID_CUSTOM_LSCAPE_R8G8B8);
    expectFormat(IDS.lscapeAlpha, SurfacePixelFormat.PFID_CUSTOM_LSCAPE_ALPHA);
    expectFormat(IDS.dxt1, SurfacePixelFormat.PFID_DXT1);
    expectFormat(IDS.dxt3, SurfacePixelFormat.PFID_DXT3);
    expectFormat(IDS.dxt5, SurfacePixelFormat.PFID_DXT5);
    expectFormat(IDS.jpeg, SurfacePixelFormat.PFID_CUSTOM_RAW_JPEG);
  });

  for (const [label, make] of IMPLEMENTATIONS) {
    describe(label, () => {
      const cases = buildCases(ST_IDS, PALETTES);

      it('pins one case for every recorded observation and no other', () => {
        expect(cases.map((c) => c.name)).toEqual(GOLDEN.map(([n]) => n));
      });

      for (const [name, expected] of GOLDEN) {
        const c = cases.find((x) => x.name === name);
        it.skipIf(!!c?.needsHighRes && !hasHighRes)(name, async () => {
          const d = make(portal, c!.needsHighRes ? highRes : null);
          const palette = (id: number): number[] => make(portal, null).getPaletteColors(id)!;
          expect(observe(await c!.run(d, palette), paletted)).toBe(expected);
        });
      }

      it('cache behaviour: keys, LRU touch order, eviction, unlimited capacity, clear, streamed-miss non-caching', () => {
        const paletteIds = portal.listFileIds(0x04).sort((a, b) => a - b).slice(0, 600);
        expect(cacheTraces((p, max) => make(p as DatDatabase, null, max), portal, TRACE_IDS, paletteIds)).toEqual(TRACES);
      });

      it('the pure filters give the recorded outputs over a real decoded texture', () => {
        const real = make(portal, null).getDirectRGBA(IDS.dxt1[1]) as RgbaLike;
        const api = { hashPaletteColors, boxDownsampleRGBA, downsampleRGBA, scaleRGBAForShift, cropRGBA, pointSubsampleRGBA, shiftedTextureSize };
        expect(pureObservations(api, real, paletted)).toEqual(PURE);
      });
    });
  }
});

describe.skipIf(!hasPortal)('TextureManager keeps its own surface over the decoder', () => {
  let portal: DatDatabase;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); });

  it('stats and estimatedMemoryBytes report the decoder caches', () => {
    const tm = new TextureManager(portal);
    expect(tm.stats.rgbaEntries).toBe(0);
    const img = tm.getRGBA(ST_IDS.single21)!;
    expect(tm.stats.rgbaEntries).toBe(1);
    expect(tm.estimatedMemoryBytes).toBe(img.data.byteLength);
    tm.getRGBA(ST_IDS.single41);
    expect(tm.stats.palettes).toBe(1);
    tm.clear();
    expect(tm.stats.rgbaEntries).toBe(0);
    expect(tm.stats.palettes).toBe(0);
    expect(tm.estimatedMemoryBytes).toBe(0);
  });

  it('getTexture wraps the decoded pixels without copying and tags paletted ones (userData.acPaletted)', () => {
    const tm = new TextureManager(portal);
    for (const [id, isPaletted] of [[ST_IDS.single101, true], [ST_IDS.single41, true], [ST_IDS.singleDXT1, false], [ST_IDS.single21, false]] as const) {
      const rgba = tm.getRGBA(id)!;
      const tex = tm.getTexture(id)!;
      const image = tex.image as unknown as RgbaLike;
      expect(image.width).toBe(rgba.width);
      expect(image.height).toBe(rgba.height);
      expect(Buffer.from(image.data).equals(Buffer.from(rgba.data))).toBe(true);
      expect(tex.userData.acPaletted, '0x' + id.toString(16)).toBe(isPaletted);
    }
  });
});
