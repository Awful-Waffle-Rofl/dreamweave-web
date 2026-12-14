/**
 * The sky detail record (C4-sd): what the Enhanced `skydetail` effect decides for acgl2's sky pass each frame. The gfx `skydetail` feature writes it in the before-hook phase;
 * the host adopter (dreamweave/acgl2/skyDetailAdopter.ts) reads it and mirrors it into acgl2's `SkyPass`. Three-free: no THREE type, no renderer import.
 *
 * - `on`: the effect is on and the sky is drawn (acgl2 draws the baked discs and the scaled moons). False = retail objects, nothing mirrored.
 * - `domeOn`: the day dome's B-spline sampling and dither are on (false in a sealed interior, where the sky is not drawn anyway).
 * - `moons`: the GfxObj ids of the moons found in the sky this frame, each drawn at `moonScale` (1.5x about the disc's centroid) while `on`.
 * - `discs`: the finished bakes (a moon's or the sun's disc image, RGBA8). A bake is made once per source image and never edited, so a reader keys it by `bakeId`: the same entry
 *   object means the same image. A disc whose bake is still pending has no entry and draws retail.
 *
 * Written in place: the arrays are reused, so a frame allocates nothing once the bakes are in.
 */

export interface SkyDetailDisc {
  /** The GfxObj the disc belongs to (a moon's or the sun's). */
  readonly gfxId: number;
  readonly kind: 'moon' | 'sun';
  /** Unique per bake: a reader copies the image once per id. */
  readonly bakeId: string;
  readonly width: number;
  readonly height: number;
  /** RGBA8, `width * height * 4` bytes. Never edited after the bake. */
  readonly data: Uint8Array;
}

export interface SkyDetailRecord {
  on: boolean;
  domeOn: boolean;
  moonScale: number;
  /** The moons' GfxObj ids this frame (`moonCount` of them are valid). */
  readonly moons: number[];
  moonCount: number;
  /** The finished bakes this frame (`discCount` of them are valid). */
  readonly discs: SkyDetailDisc[];
  discCount: number;
}

export function createSkyDetailRecord(): SkyDetailRecord {
  return { on: false, domeOn: false, moonScale: 1, moons: [], moonCount: 0, discs: [], discCount: 0 };
}

/** The shared record the gfx `skydetail` feature writes and acgl2's adopter reads. */
export const skyDetail: SkyDetailRecord = createSkyDetailRecord();

/** Nothing this frame: the retail objects. */
export function clearSkyDetailRecord(r: SkyDetailRecord): void {
  r.on = false;
  r.domeOn = false;
  r.moonScale = 1;
  r.moonCount = 0;
  r.discCount = 0;
}

export function pushSkyDetailMoon(r: SkyDetailRecord, gfxId: number): void {
  r.moons[r.moonCount++] = gfxId;
}

export function pushSkyDetailDisc(r: SkyDetailRecord, d: SkyDetailDisc): void {
  r.discs[r.discCount++] = d;
}
