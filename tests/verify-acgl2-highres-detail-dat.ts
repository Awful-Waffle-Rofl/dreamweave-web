/**
 * The region's detail SurfaceTextures against the REAL dats: do they list a highres level? fdf0e334's DetailTexturing drew the highres level of its detail surfaces at Very High
 * (`textureForSurface` -> `createDetailTexture(..., hiRes)`), so acgl2 must too WHEN they have one. This reads the region's building and environment detail gids
 * (terrain_desc list index 1 and 2, as `Acgl2.loadDetail` does), prints each one's level list and sizes (the dat evidence), and pins what acgl2 then uploads at High and at Very High:
 * the portal level's size at High; at Very High the highres level's size when the SurfaceTexture has one (and its leaf exists), else the portal level's.
 * Needs the client dats (describe.skipIf); the Very High half also needs client_highres.dat.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Acgl2, type Acgl2Dats } from '../packages/acgl2/src/index.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const HAS_HIFI = HAS_DATS && existsSync(DAT_PATHS.highres);
vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!HAS_DATS)('acgl2 detail textures at Very High (real dats)', () => {
  let a: Acgl2;
  let region: RegionDesc;
  let hifi: DatDatabase | null = null;
  const evidence: Record<string, unknown> = {};

  beforeAll(() => {
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    hifi = HAS_HIFI ? openDat(DAT_PATHS.highres) : null;
    region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    a = new Acgl2({ gl: createFakeGl().gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell: cellDb, portal: portalDb, region, highRes: hifi } as unknown as Acgl2Dats);
  }, 300_000);

  const kinds = [['building', 1], ['environment', 2]] as const;

  it('EVIDENCE: the level list of each detail SurfaceTexture, and the size of every level the dats hold', () => {
    const list = region.terrainInfo.landSurfaces.texMerge!.terrainDesc;
    for (const [kind, i] of kinds) {
      const gid = list[i].terrainTex.detailTexGID >>> 0;
      const levels = a.lib!.decoder.getSurfaceTextureLevels(gid);
      expect(levels, kind).not.toBeNull();
      const sizes = levels!.map((l) => {
        const tex = (a.lib!.decoder as unknown as { readTextureFile(id: number): ArrayBuffer | null }).readTextureFile(l);
        return tex ? tex.byteLength : null;
      });
      evidence[kind] = { gid: gid.toString(16), levels: levels!.map((l) => l.toString(16)), fileBytes: sizes, hasHighResLevel: a.lib!.decoder.hasHighResLevel(gid) };
      console.log(`[detail-levels] ${kind} ${JSON.stringify(evidence[kind])}`);
    }
  });

  it('PIN: at High the detail image is the portal level; at Very High it is the highres level exactly when the SurfaceTexture has one', () => {
    const list = region.terrainInfo.landSurfaces.texMerge!.terrainDesc;
    const priv = a as unknown as { stepDetail(lib: unknown): void };
    const portalSize = new Map<string, { width: number; height: number }>();
    for (const [kind, i] of kinds) {
      const gid = list[i].terrainTex.detailTexGID >>> 0;
      const img = a.lib!.decoder.getRGBA(gid)!;
      portalSize.set(kind, { width: img.width, height: img.height });
      expect(a.detail!.size(kind), `${kind} at High`).toEqual({ width: img.width, height: img.height });
    }
    if (hifi === null) return; // the Very High half needs client_highres.dat
    a.lib!.setHighRes(hifi);
    priv.stepDetail(a.lib);
    for (const [kind, i] of kinds) {
      const gid = list[i].terrainTex.detailTexGID >>> 0;
      const has = a.lib!.decoder.hasHighResLevel(gid);
      const want = has ? a.lib!.decoder.getRGBA(gid, undefined, false, 'hires')! : a.lib!.decoder.getRGBA(gid)!;
      expect(a.detail!.size(kind), `${kind} at Very High (highres level ${has ? 'present' : 'absent'})`).toEqual({ width: want.width, height: want.height });
      console.log(`[detail-very-high] ${kind} hasHighResLevel=${has} portal=${JSON.stringify(portalSize.get(kind))} drawn=${JSON.stringify(a.detail!.size(kind))}`);
    }
    a.lib!.setHighRes(null);
    priv.stepDetail(a.lib);
    for (const [kind] of kinds) expect(a.detail!.size(kind), `${kind} back at High`).toEqual(portalSize.get(kind));
  });
});
