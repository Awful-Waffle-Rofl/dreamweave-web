/**
 * Golden cases for the shared texture decoder (@ac/world-geom TextureDecoder, and TextureManager which
 * delegates to it). The cases are plain calls against the API both classes share, so one table drives
 * both; the expected observations are pinned in tests/verify-world-geom-texture-decoder.ts and were
 * recorded from TextureManager as it stood BEFORE the decoder was extracted (origin world-geom-extract
 * 87211c20), run over the retail dats, not computed from the new code.
 */
import { createHash } from 'node:crypto';
import type { DatFileSource } from '../../packages/dat-parser/src/RangedDat.js';
import { noteDatMiss } from '../../packages/dat-parser/src/streaming/DatMiss.js';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
import { Texture } from '../../packages/dat-parser/src/file-types/Texture.js';

export interface RgbaLike { width: number; height: number; data: Uint8Array }

/** The surface TextureDecoder and TextureManager share. */
export interface DecoderLike {
  getSurfaceTextureLevels(id: number): number[] | null;
  resolveLevelTextureId(id: number, level: 'portal' | 'hires'): number | null;
  hasHighResLevel(id: number): boolean;
  getRGBA(id: number, paletteId?: number, isClipMap?: boolean, level?: 'portal' | 'hires'): RgbaLike | null;
  getRGBAWithPalette(id: number, colors: number[], isClipMap?: boolean, level?: 'portal' | 'hires'): RgbaLike | null;
  getHighResRGBA(id: number, paletteId?: number, isClipMap?: boolean): RgbaLike | null;
  getPaletteColors(id: number): number[] | null;
  getDirectRGBA(id: number, paletteId?: number): RgbaLike | null;
  getIconRGBA(id: number, paletteId?: number): RgbaLike | null;
  getJPEGDataURL(id: number): string | null;
  getDirectRGBAAsync(id: number, paletteId?: number): Promise<RgbaLike | null>;
  getIconRGBAAsync(id: number, paletteId?: number): Promise<RgbaLike | null>;
}

/** The pure helpers (identical names in the package and in the renderer's re-exports). */
export interface PureApi {
  hashPaletteColors(colors: number[]): string;
  boxDownsampleRGBA(src: RgbaLike, fx: number, fy: number): RgbaLike;
  downsampleRGBA(src: RgbaLike, shift: number): RgbaLike;
  scaleRGBAForShift(src: RgbaLike, shift: number, minSize?: number): RgbaLike;
  cropRGBA(src: RgbaLike, w: number, h: number): RgbaLike;
  pointSubsampleRGBA(src: RgbaLike, w: number, h: number): RgbaLike;
  shiftedTextureSize(size: number, shift: number, minSize?: number): number;
}

const sha = (u8: Uint8Array): string => createHash('sha256').update(u8).digest('hex').slice(0, 24);

/** One line per observation: `<w>x<h> <hash of the RGBA bytes>[ paletted]`, `null`, or the value as JSON. */
export function observe(v: unknown, isPaletted: (o: object) => boolean): string {
  if (v === null) return 'null';
  if (typeof v === 'string') return `str:${v.length}:${createHash('sha256').update(v).digest('hex').slice(0, 24)}`;
  if (typeof v === 'object' && v !== null && 'data' in v && 'width' in v) {
    const i = v as RgbaLike;
    return `${i.width}x${i.height} ${sha(i.data)}${isPaletted(i) ? ' paletted' : ''}`;
  }
  return JSON.stringify(v);
}

/** Ids picked from the retail dats (see the scan notes in the PR description). */
export const IDS = {
  // direct 0x06 textures, one or more per pixel format present in portal.dat
  r8g8b8: [0x6000133, 0x6006509],
  a8r8g8b8: [0x6000faa, 0x6002f92],
  r5g6b5: [0x6006402],
  a4r4g4b4: [0x6006430],
  a8: [0x6005ece],
  p8: [0x6005ce1, 0x6005cd8],
  index16: [0x6003792, 0x600378e, 0x6007529],
  lscapeRgb: [0x6003794, 0x6006286],
  lscapeAlpha: [0x60037d8],
  dxt1: [0x600396b, 0x600394e, 0x6004635],
  dxt3: [0x6006992],
  dxt5: [0x6003f7b, 0x6003e9c],
  jpeg: [0x6004d5f],
  missing06: 0x6ffffff0,
} as const;

export interface GoldenCase {
  name: string;
  /** Needs client_highres.dat mounted as well as portal.dat. */
  needsHighRes?: boolean;
  run(d: DecoderLike, palette: (id: number) => number[]): unknown | Promise<unknown>;
}

/** SurfaceTexture (0x05) ids by what their level lists resolve to (found by scanning portal.dat and client_highres.dat). */
export const ST_IDS: Record<string, number> = {
  single101: 0x5000015, // one level, INDEX16
  single41: 0x50025ba, // one level, P8
  singleDXT1: 0x5000ff3,
  singleDXT5: 0x5000d14,
  singleDXT3: 0x5002e7f,
  single21: 0x5001230, // A8R8G8B8
  single20: 0x5001273, // R8G8B8
  single243: 0x5001456, // LSCAPE_R8G8B8
  single23: 0x5002c85, // R5G6B5
  single26: 0x5002c94, // A4R4G4B4
  hiRes101: 0x500000c, // two levels, level 0 in client_highres.dat (INDEX16 over INDEX16)
  hiResDXT1: 0x5000ece, // two levels, level 0 in client_highres.dat (DXT1 over INDEX16)
  multiPortal101: 0x500009b, // two levels, both in portal.dat (INDEX16)
  multiPortalOther: 0x5001846, // two levels, both in portal.dat (DXT1)
};
/** Two real palettes (0x04). */
export const PALETTES = { a: 0x400007e, b: 0x40002f5 } as const;
/** Ids the cache traces use. */
export const TRACE_IDS = { st: ST_IDS.single21, stB: ST_IDS.singleDXT1, stC: ST_IDS.single20, direct: 0x6000faa, stPaletted: ST_IDS.single101, stMulti: ST_IDS.multiPortalOther } as const;

const hx = (n: number): string => '0x' + n.toString(16);

export function buildCases(st: Record<string, number>, palettes: { a: number; b: number }): GoldenCase[] {
  const cases: GoldenCase[] = [];
  const direct = (label: string, ids: readonly number[]): void => {
    for (const id of ids) cases.push({ name: `direct ${label} ${hx(id)}`, run: (d) => d.getDirectRGBA(id) });
  };
  direct('R8G8B8', IDS.r8g8b8);
  direct('A8R8G8B8', IDS.a8r8g8b8);
  direct('R5G6B5', IDS.r5g6b5);
  direct('A4R4G4B4', IDS.a4r4g4b4);
  direct('A8', IDS.a8);
  direct('P8', IDS.p8);
  direct('INDEX16', IDS.index16);
  direct('LSCAPE_R8G8B8', IDS.lscapeRgb);
  direct('LSCAPE_ALPHA', IDS.lscapeAlpha);
  direct('DXT1', IDS.dxt1);
  direct('DXT3', IDS.dxt3);
  direct('DXT5', IDS.dxt5);
  direct('JPEG (sync decode is the empty image)', IDS.jpeg);
  cases.push({ name: 'direct missing id', run: (d) => d.getDirectRGBA(IDS.missing06) });
  // paletted textures under an explicit palette id, and under a palette that does not exist
  for (const id of [IDS.p8[0], IDS.index16[0]]) {
    cases.push({ name: `direct ${hx(id)} with palette ${hx(palettes.a)}`, run: (d) => d.getDirectRGBA(id, palettes.a) });
    cases.push({ name: `direct ${hx(id)} with palette ${hx(palettes.b)}`, run: (d) => d.getDirectRGBA(id, palettes.b) });
    cases.push({ name: `direct ${hx(id)} with absent palette`, run: (d) => d.getDirectRGBA(id, 0x04ffff00) });
  }
  cases.push({ name: 'palette colors a', run: (d) => d.getPaletteColors(palettes.a)?.slice(0, 16) ?? null });
  cases.push({ name: 'palette colors count a', run: (d) => d.getPaletteColors(palettes.a)?.length ?? null });
  cases.push({ name: 'palette colors absent', run: (d) => d.getPaletteColors(0x04ffff00) });
  cases.push({ name: 'jpeg data url', run: (d) => d.getJPEGDataURL(IDS.jpeg[0]) });
  cases.push({ name: 'jpeg data url of a non-jpeg', run: (d) => d.getJPEGDataURL(IDS.dxt1[0]) });
  cases.push({ name: 'jpeg data url of a missing id', run: (d) => d.getJPEGDataURL(IDS.missing06) });
  cases.push({ name: 'async direct DXT5 (non-jpeg path)', run: (d) => d.getDirectRGBAAsync(IDS.dxt5[1]) });
  cases.push({ name: 'async direct INDEX16 with palette', run: (d) => d.getDirectRGBAAsync(IDS.index16[0], palettes.a) });
  cases.push({ name: 'async icon (0x06)', run: (d) => d.getIconRGBAAsync(IDS.dxt1[0]) });
  cases.push({ name: 'async icon (0x05)', run: (d) => d.getIconRGBAAsync(st.singleDXT1) });
  cases.push({ name: 'icon (0x06)', run: (d) => d.getIconRGBA(IDS.a8r8g8b8[0]) });
  cases.push({ name: 'icon (0x05)', run: (d) => d.getIconRGBA(st.single21) });
  cases.push({ name: 'icon with a missing id of an unknown type', run: (d) => d.getIconRGBA(0x01ffffff) });
  // SurfaceTexture (0x05) resolution and decode
  for (const [label, id] of Object.entries(st)) {
    if (label.startsWith('hiRes') || label.startsWith('multi')) continue;
    cases.push({ name: `surface ${label} ${hx(id)} levels`, run: (d) => d.getSurfaceTextureLevels(id) });
    cases.push({ name: `surface ${label} ${hx(id)} rgba`, run: (d) => d.getRGBA(id) });
    cases.push({ name: `surface ${label} ${hx(id)} clipmap`, run: (d) => d.getRGBA(id, 0, true) });
    cases.push({ name: `surface ${label} ${hx(id)} hires id`, run: (d) => d.resolveLevelTextureId(id, 'hires') });
    cases.push({ name: `surface ${label} ${hx(id)} portal id`, run: (d) => d.resolveLevelTextureId(id, 'portal') });
  }
  for (const label of ['single101', 'single41']) {
    const id = st[label];
    cases.push({ name: `surface ${label} ${hx(id)} with palette ${hx(palettes.a)}`, run: (d) => d.getRGBA(id, palettes.a) });
    cases.push({ name: `surface ${label} ${hx(id)} with palette ${hx(palettes.b)} clipmap`, run: (d) => d.getRGBA(id, palettes.b, true) });
    cases.push({ name: `surface ${label} ${hx(id)} composite palette`, run: (d, pal) => d.getRGBAWithPalette(id, pal(palettes.a)) });
    cases.push({ name: `surface ${label} ${hx(id)} composite palette clipmap`, run: (d, pal) => d.getRGBAWithPalette(id, pal(palettes.b), true) });
  }
  for (const label of ['singleDXT1', 'single21']) {
    // a texture with no palette ignores the composite palette
    cases.push({ name: `surface ${label} composite palette is ignored`, run: (d, pal) => d.getRGBAWithPalette(st[label], pal(palettes.a)) });
  }
  cases.push({ name: 'surface missing', run: (d) => d.getRGBA(0x05ffff00) });
  cases.push({ name: 'surface missing levels', run: (d) => d.getSurfaceTextureLevels(0x05ffff00) });
  cases.push({ name: 'surface missing hires id', run: (d) => d.resolveLevelTextureId(0x05ffff00, 'hires') });
  cases.push({ name: 'surface missing with composite palette', run: (d, pal) => d.getRGBAWithPalette(0x05ffff00, pal(palettes.a)) });
  // highres level (client_highres.dat)
  for (const label of ['hiRes101', 'hiResDXT1', 'multiPortal101', 'multiPortalOther']) {
    const id = st[label];
    const hi = label.startsWith('hiRes');
    const c = (suffix: string, run: GoldenCase['run']): void => { cases.push({ name: `surface ${label} ${hx(id)} ${suffix}`, needsHighRes: hi || undefined, run }); };
    c('levels', (d) => d.getSurfaceTextureLevels(id));
    c('has hires level', (d) => d.hasHighResLevel(id));
    c('hires id', (d) => d.resolveLevelTextureId(id, 'hires'));
    c('portal id', (d) => d.resolveLevelTextureId(id, 'portal'));
    c('portal rgba', (d) => d.getRGBA(id));
    c('hires rgba', (d) => d.getHighResRGBA(id));
    c('hires rgba clipmap', (d) => d.getHighResRGBA(id, 0, true));
    c('hires composite palette', (d, pal) => d.getRGBAWithPalette(id, pal(palettes.a), false, 'hires'));
  }
  return cases;
}

/** A DatFileSource that counts reads per id and can report a streamed-DAT miss on chosen reads. */
export class ProbeSource implements DatFileSource {
  readonly reads = new Map<number, number>();
  /** ids whose NEXT read reports one streamed miss (the data is still returned, as when a fallback decode runs). */
  readonly missOnce = new Set<number>();
  constructor(private readonly inner: DatFileSource) {}
  getFileData(id: number): ArrayBuffer | null {
    this.reads.set(id, (this.reads.get(id) ?? 0) + 1);
    if (this.missOnce.delete(id)) noteDatMiss();
    return this.inner.getFileData(id);
  }
  hasFile(id: number): boolean { return this.inner.hasFile(id); }
}

/**
 * Cache behaviour traces: hit identity, LRU touch order, eviction, miss-epoch non-caching. Every
 * entry is a boolean or count, so the pinned arrays read as the behaviour itself.
 */
export function cacheTraces(
  make: (portal: DatFileSource, maxRgba: number) => DecoderLike & { clear(): void },
  portal: DatFileSource,
  ids: { st: number; stB: number; stC: number; direct: number; stPaletted: number; stMulti: number },
  /** At least 513 distinct 0x04 palette ids. */
  paletteIds: readonly number[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  // 1. repeat reads of one key return the same object; the key distinguishes palette id, clipmap and level
  {
    const d = make(portal, 4096);
    const a = d.getRGBA(ids.st);
    out.sameKeyIdentical = a !== null && d.getRGBA(ids.st) === a;
    out.otherPaletteKeyDistinct = d.getRGBA(ids.st, 7) !== a;
    out.clipmapKeyDistinct = d.getRGBA(ids.st, 0, true) !== a;
    out.nullPaletteEqualsZeroKey = d.getRGBA(ids.st, 0) === a;
    const x = d.getDirectRGBA(ids.direct);
    out.directKeyIdentical = x !== null && d.getDirectRGBA(ids.direct) === x;
    // a two-level list whose levels are one texture: the 'hires' key is its own entry, distinct from the portal one
    const portalLevel = d.getRGBA(ids.stMulti);
    const hiresLevel = d.getHighResRGBA(ids.stMulti);
    out.hiresKeyDistinctFromPortalKey = portalLevel !== null && hiresLevel !== null && hiresLevel !== portalLevel;
    out.hiresKeyIdentical = d.getHighResRGBA(ids.stMulti) === hiresLevel && d.getRGBA(ids.stMulti) === portalLevel;
  }

  // 2. LRU: capacity 2, touch order decides who is evicted
  {
    const d = make(portal, 2);
    const a = d.getRGBA(ids.st);
    const b = d.getRGBA(ids.stB);
    d.getRGBA(ids.st); // touch a: b is now the least recently used
    const c = d.getRGBA(ids.stC); // evicts b
    out.lruTouchedSurvives = d.getRGBA(ids.st) === a;
    out.lruNewestSurvives = d.getRGBA(ids.stC) === c;
    out.lruLeastRecentEvicted = d.getRGBA(ids.stB) !== b;
    // direct and surface entries share the one LRU
    const e = make(portal, 2);
    const s1 = e.getRGBA(ids.st);
    const d1 = e.getDirectRGBA(ids.direct);
    e.getRGBA(ids.stB); // evicts s1 (oldest)
    out.lruSharedAcrossKeyKinds = e.getRGBA(ids.st) !== s1 && d1 !== null;
  }

  // 3. unlimited capacity (0) never evicts
  {
    const d = make(portal, 0);
    const a = d.getRGBA(ids.st);
    d.getRGBA(ids.stB); d.getRGBA(ids.stC); d.getDirectRGBA(ids.direct);
    out.unlimitedKeepsOldest = d.getRGBA(ids.st) === a;
  }

  // 4. clear() drops the decoded images
  {
    const d = make(portal, 4096);
    const a = d.getRGBA(ids.st);
    d.clear();
    out.clearDropsImages = d.getRGBA(ids.st) !== a;
  }

  // 4b. the palette cache holds 512 palettes, is touched on a hit and evicts the least recently used
  {
    const d = make(portal, 4096);
    const first = d.getPaletteColors(paletteIds[0]);
    const second = d.getPaletteColors(paletteIds[1]);
    for (let i = 2; i < 512; i++) d.getPaletteColors(paletteIds[i]);
    out.paletteHitIdentical = d.getPaletteColors(paletteIds[0]) === first; // also touches the first
    d.getPaletteColors(paletteIds[512]); // the 513th evicts the least recently used: the second
    out.paletteTouchedSurvives = d.getPaletteColors(paletteIds[0]) === first;
    out.paletteLeastRecentEvicted = second !== null && d.getPaletteColors(paletteIds[1]) !== second;
    out.paletteMissingIsNull = d.getPaletteColors(0x04ffff00) === null;
  }

  // 5. an image decoded across a streamed miss is returned but never cached; the next decode is cached
  {
    const probe = new ProbeSource(portal);
    const d = make(probe, 4096);
    probe.missOnce.add(ids.direct); // the 0x06 read reports a miss: the image is used once, never cached
    const a = d.getDirectRGBA(ids.direct);
    const b = d.getDirectRGBA(ids.direct);
    const c = d.getDirectRGBA(ids.direct);
    out.missDirect = [a !== null, a === b, b === c];
  }
  {
    const probe = new ProbeSource(portal);
    const d = make(probe, 4096);
    const levelsOf = (id: number) => d.getSurfaceTextureLevels(id);
    probe.missOnce.add(ids.st); // the 0x05 read reports a miss: its level list is not remembered
    const l1 = levelsOf(ids.st);
    const l2 = levelsOf(ids.st);
    const l3 = levelsOf(ids.st);
    out.missLevels = [l1 !== null, l2 === l1, l3 === l2, probe.reads.get(ids.st)];
  }
  {
    // a miss while reading the palette of a paletted surface: the image is used once, then redone
    const probe = new ProbeSource(portal);
    const d = make(probe, 4096);
    const texId = d.resolveLevelTextureId(ids.stPaletted, 'portal')!;
    const paletteId = Texture.read(new DatReader(portal.getFileData(texId)!)).defaultPaletteId!;
    probe.missOnce.add(paletteId);
    const a = d.getRGBA(ids.stPaletted);
    const b = d.getRGBA(ids.stPaletted);
    const c = d.getRGBA(ids.stPaletted);
    out.missPalette = [a !== null, a === b, b === c];
  }
  return out;
}

/** Pure-helper observations over synthetic and real-decoded inputs. */
export function pureObservations(api: PureApi, real: RgbaLike | null, isPaletted: (o: object) => boolean): Record<string, unknown> {
  // A deterministic synthetic image: a 32-bit LCG fills the channels, odd sizes exercise the remainder folding.
  const synth = (w: number, h: number): RgbaLike => {
    const data = new Uint8Array(w * h * 4);
    let s = 0x2545f491;
    for (let i = 0; i < data.length; i++) { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; data[i] = s >>> 24; }
    return { width: w, height: h, data };
  };
  const o = (v: RgbaLike): string => observe(v, isPaletted);
  const s75 = synth(7, 5);
  const s64 = synth(64, 48);
  const out: Record<string, unknown> = {};
  out.hashPaletteColors = [
    api.hashPaletteColors([]),
    api.hashPaletteColors([0]),
    api.hashPaletteColors([0xff112233, 0x80ffffff, 0x00000001]),
    api.hashPaletteColors(Array.from({ length: 256 }, (_, i) => (Math.imul(i, 0x01020304) >>> 0))),
  ];
  out.boxIdentity = api.boxDownsampleRGBA(s75, 1, 1) === s75;
  out.box2x3_7x5 = o(api.boxDownsampleRGBA(s75, 2, 3));
  out.box3x1_7x5 = o(api.boxDownsampleRGBA(s75, 3, 1));
  out.box4x4_64x48 = o(api.boxDownsampleRGBA(s64, 4, 4));
  out.box2x1_64x48 = o(api.boxDownsampleRGBA(s64, 2, 1));
  out.boxOversized = o(api.boxDownsampleRGBA(s75, 16, 16));
  out.boxFractionalFactorFloors = o(api.boxDownsampleRGBA(s64, 2.9, 2.2));
  out.down0 = api.downsampleRGBA(s64, 0) === s64;
  out.down1 = o(api.downsampleRGBA(s64, 1));
  out.down3 = o(api.downsampleRGBA(s64, 3));
  out.down9 = o(api.downsampleRGBA(s64, 9));
  out.downOdd = o(api.downsampleRGBA(s75, 2));
  out.scaleSame = api.scaleRGBAForShift(s64, 0) === s64;
  out.scale2 = o(api.scaleRGBAForShift(s64, 2));
  out.scaleFloor = o(api.scaleRGBAForShift(s64, 5));
  out.scaleFloor16 = o(api.scaleRGBAForShift(s64, 5, 16));
  out.shiftedSizes = [[256, 1], [256, 5], [64, 4], [8, 2], [4, 3], [0, 2], [100, 0], [1, 1]].map(([s, k]) => api.shiftedTextureSize(s, k));
  out.crop = o(api.cropRGBA(s64, 20, 11));
  out.cropSame = api.cropRGBA(s64, 64, 48) === s64;
  out.cropClamped = o(api.cropRGBA(s64, 500, 0));
  out.subsample = o(api.pointSubsampleRGBA(s64, 16, 12));
  out.subsampleSame = api.pointSubsampleRGBA(s64, 64, 48) === s64;
  out.subsampleUneven = o(api.pointSubsampleRGBA(s64, 20, 7));
  // the same filters over a real decoded texture
  if (real) {
    out.realBox = o(api.boxDownsampleRGBA(real, 2, 2));
    out.realDown2 = o(api.downsampleRGBA(real, 2));
    out.realScale = o(api.scaleRGBAForShift(real, 2));
    out.realCrop = o(api.cropRGBA(real, 24, 24));
  }
  return out;
}
