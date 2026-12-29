/**
 * The portal tunnel's files, collected so that the tunnel can be drawn away from the dats (a worker): the DidMapper, the Setup, the Animation, the models (each
 * part's GfxObj, its degrade list and every level: `ModelLib.chainFor` builds them all), their Surfaces, SurfaceTextures, Textures and Palettes, with the
 * high-resolution copies while that setting is on. The walk follows the reads of `PortalTunnel`, `ServerObjects.create`, `ModelLib` and `TextureDecoder`;
 * tests/verify-acgl2-tunnel-core.ts builds the tunnel over the result and fails on any read outside it.
 */
import { DatReader } from '@ac/dat-parser/DatReader.js';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { DatFileSource } from '@ac/dat-parser/RangedDat.js';
import { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import { GfxObjDegradeInfo } from '@ac/dat-parser/file-types/GfxObjDegradeInfo.js';
import { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import { Surface, SurfaceType } from '@ac/dat-parser/file-types/Surface.js';
import { SurfaceTexture } from '@ac/dat-parser/file-types/SurfaceTexture.js';
import { Texture } from '@ac/dat-parser/file-types/Texture.js';
import { datMissEpoch, noDatMissSince } from '@ac/dat-parser/streaming/DatMiss.js';
import { PORTAL_DID_MAPPER, resolvePortalDids } from './PortalTunnel.js';
import type { TunnelFiles, TunnelFilesDat, TunnelFilesFunction } from './tunnelTypes.js';

export type { TunnelFiles, TunnelFilesDat } from './tunnelTypes.js';

export const tunnelFiles: TunnelFilesFunction = (dat: TunnelFilesDat): TunnelFiles | null => {
  const portal = new Map<number, ArrayBuffer>();
  const highRes = dat.highRes ? new Map<number, ArrayBuffer>() : null;
  let pending = false;

  /** The file's bytes, kept in `into` as a private copy (a streamed store hands out its own buffer, and a transfer would empty it). */
  const take = (src: DatFileSource, into: Map<number, ArrayBuffer>, id: number): ArrayBuffer | null => {
    const have = into.get(id);
    if (have) return have;
    const epoch = datMissEpoch();
    const data = src.getFileData(id);
    if (data === null) {
      if (!noDatMissSince(epoch)) pending = true;
      return null;
    }
    const copy = data.slice(0);
    into.set(id, copy);
    return copy;
  };
  const read = <T>(id: number, parse: (r: DatReader) => T): T | null => {
    const data = take(dat.portal, portal, id);
    if (!data) return null;
    try { return parse(new DatReader(data)); } catch { return null; } // unreadable: the tunnel's own reader fails on it as it does on the dat's
  };
  /** A 0x06 Texture as `TextureDecoder` reads it (portal.dat, then the highres dat), and the palette it decodes with. */
  const texture = (id: number, paletteId: number): void => {
    let data = take(dat.portal, portal, id);
    if (!data && dat.highRes && highRes) data = take(dat.highRes, highRes, id);
    if (!data) return;
    let fallback: number | null = null;
    try { fallback = Texture.read(new DatReader(data)).defaultPaletteId; } catch { return; }
    if (fallback !== null) take(dat.portal, portal, paletteId || fallback);
  };
  const surface = (id: number): void => {
    const s = read(id, (r) => Surface.read(r));
    if (!s || (s.type & (SurfaceType.Base1Image | SurfaceType.Base1ClipMap)) === 0 || !s.origTextureId) return;
    const levels = read(s.origTextureId, (r) => SurfaceTexture.read(r).textures);
    if (!levels || levels.length === 0) return;
    texture(levels[levels.length - 1], s.origPaletteId); // the portal level (retail's High)
    if (dat.highRes && levels.length >= 2 && (dat.portal.hasFile(levels[0]) || dat.highRes.hasFile(levels[0]))) texture(levels[0], s.origPaletteId);
  };
  const gfxObj = (id: number): GfxObj | null => {
    const gfx = read(id, (r) => new GfxObj(r));
    if (gfx) for (const sid of gfx.surfaces) if (sid !== 0) surface(sid);
    return gfx;
  };

  take(dat.portal, portal, PORTAL_DID_MAPPER);
  // over the copy just taken: an absent mapper gives the shipped ids, as `PortalTunnel` does
  const dids = resolvePortalDids({ getFileData: (id) => portal.get(id) ?? null });
  take(dat.portal, portal, dids.animation);
  const setup = read(dids.setup, (r) => new SetupModel(r));
  for (const partId of setup?.parts ?? []) {
    const gfx = gfxObj(partId);
    if (!gfx?.didDegrade) continue;
    const info = read(gfx.didDegrade, (r) => GfxObjDegradeInfo.read(r));
    for (const level of info?.degrades ?? []) if (level.gfxObjId !== 0 && level.gfxObjId !== 0xffffffff) gfxObj(level.gfxObjId);
  }

  return pending ? null : { portal, highRes };
};

/** A reader over one of `TunnelFiles`' maps: the calls the tunnel makes of a dat. */
function mapReader(files: Map<number, ArrayBuffer>): DatFileSource & { isResident(id: number): boolean } {
  return {
    getFileData: (id) => files.get(id >>> 0) ?? null,
    hasFile: (id) => files.has(id >>> 0),
    isResident: (id) => files.has(id >>> 0),
  };
}

/** The dats `ModelLib` is built over, from collected files. `highRes` is typed as `ModelLib` takes it; only the calls of `mapReader` are made of it. */
export function tunnelDats(files: TunnelFiles): { portal: DatFileSource; highRes: DatDatabase | null } {
  return { portal: mapReader(files.portal), highRes: files.highRes ? (mapReader(files.highRes) as unknown as DatDatabase) : null };
}
