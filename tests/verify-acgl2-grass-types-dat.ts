/**
 * Passive grass: the terrain type ids GRASS_DENSITY_BY_TYPE names are the real region's TerrainDesc entries (terrainName by list index). Needs the client dats.
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GRASS_DENSITY_BY_TYPE } from '../packages/acgl2/src/grass/contract.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';

describe.skipIf(!existsSync(DAT_PATHS.portal))('grass terrain type ids over the real region (needs DAT files)', () => {
  it('lists the terrain names and names every grassy type in the density table', () => {
    const region = new RegionDesc(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x13000000)!));
    const names = region.terrainInfo.terrainTypes.map((t) => t.terrainName);
    console.log('TERRAIN_NAMES ' + names.map((n, i) => `${i}=${n}`).join(' '));
    const expectName: Record<number, string> = { 1: 'Grassland', 3: 'LushGrass', 4: 'MarshSparseSwamp', 8: 'PatchyDirt', 9: 'PatchyGrassland', 14: 'SemiBarrenRock', 21: 'forestfloor', 28: 'Moss' };
    for (const id of Object.keys(GRASS_DENSITY_BY_TYPE).map(Number)) expect(names[id], `type ${id}`).toBe(expectName[id]);
    // Everything else that names grass is in the table (a grassy type missing from it would be bare by accident).
    names.forEach((n, i) => { if (/grass|marsh|swamp/i.test(n)) expect(GRASS_DENSITY_BY_TYPE[i], `type ${i} ${n}`).toBeDefined(); });
  });
});
