/**
 * Golden-value generator for acgl2's sky (tests/verify-acgl2-sky-frame.ts).
 *
 * Drives the ORIGINAL three.js SkyboxRenderer (SkyboxRenderer.updateTimeOfDay -> updateSkyObjectProperties / updateSkyMotion, then
 * updateSkyObjectPositions), on the hand-built entries of tests/_harness/worldGeomSkyGrids.ts, and records per sky object: drawn, Emissive,
 * opacity, Diffuse, the pivot rotation, the pivot position (camera-relative, scaled by 1/4) and the texture offset of a scrolling layer. Real
 * Dereth day groups of portal.dat 0x13000000 (Sunny #0, Rainy #3, Cloudy #12) at 8 hours, for two weather / outside variants and two viewers,
 * in the retail placement and in the DreamWeave follow placement. It records what the three.js renderer does, never what acgl2 does: the file it
 * writes is the golden acgl2's evaluator (world-geom SkyObjectsFrame) must reproduce. Provenance: recorded at the commit that introduced this file,
 * before SkyboxRenderer or the host frame was touched.
 *
 *   npx tsx tools/acgl2-sky-golden-gen.ts [--check]     dats: ACJS_DAT_DIR or ~/ace-dats
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import * as THREE from 'three';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { skyDiffuseOf } from '../packages/renderer/src/models/RetailLighting.js';
import * as G from '../tests/_harness/worldGeomSkyGrids.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(REPO, 'tests/_harness/acgl2SkyGoldenValues.ts');
const check = process.argv.includes('--check');

export const SKY_GOLDEN_GROUPS = [0, 3, 12];
export const SKY_GOLDEN_HOURS = [0, 3, 6, 9, 12, 15, 18, 21];
export const SKY_GOLDEN_VIEWERS: ReadonlyArray<readonly [number, number, number]> = [[100, 50, 100], [5000.25, 12, -7000.75]];
export const SKY_GOLDEN_UV_TIME = 123.456;
export const SKY_GOLDEN_VARIANTS: Record<string, { weather: boolean; outside: boolean; fogOverride: boolean }> = {
  default: { weather: true, outside: true, fogOverride: false },
  'weather-off': { weather: false, outside: true, fogOverride: false },
  indoors: { weather: true, outside: false, fogOverride: false },
};

const n = (x: number): string => String(x);

interface Cell { visible: string; digest: string }

function recordGroup(groups: ReturnType<typeof G.syntheticGroups>, index: number, follow: boolean): Record<string, Cell> {
  const out: Record<string, Cell> = {};
  if (follow) setEdition({ edition: 'dreamweave', features: { automation: false } }); else resetEdition();
  try {
    for (const [vname, v] of Object.entries(SKY_GOLDEN_VARIANTS)) {
      const { sky, entries } = G.makeSky(groups, index);
      sky.setWeatherEnabled(v.weather);
      sky.setPlayerOutside(v.outside);
      (sky as unknown as { cloudUvTime: number }).cloudUvTime = SKY_GOLDEN_UV_TIME;
      for (const e of entries) e.litMaterials[0].material.map = new THREE.Texture();
      for (const h of SKY_GOLDEN_HOURS) {
        sky.updateTimeOfDay(h / 24);
        SKY_GOLDEN_VIEWERS.forEach(([vx, vy, vz], vi) => {
          sky.updateSkyObjectPositions(new THREE.Vector3(vx, vy, vz));
          const lines = entries.map((e) => {
            const m = e.litMaterials[0].material;
            const p = e.mesh.position;
            const map = m.map!;
            return `${e.index}:${e.mesh.visible ? 1 : 0}|${n(m.emissive.r)}|${n(m.opacity)}|${n(skyDiffuseOf(m))}|${n(e.mesh.rotation.x)},${n(e.mesh.rotation.y)},${n(e.mesh.rotation.z)}|${n(p.x)},${n(p.y)},${n(p.z)}|${n(map.offset.x)},${n(map.offset.y)}`;
          });
          out[`${vname}@${h}v${vi}`] = {
            visible: entries.map((e) => (e.mesh.visible ? '1' : '0')).join(''),
            digest: createHash('sha256').update(lines.join('\n')).digest('hex'),
          };
        });
      }
    }
  } finally { resetEdition(); }
  return out;
}

const log = console.log;
console.log = () => {};
const dir = process.env.ACJS_DAT_DIR ?? join(homedir(), 'ace-dats');
if (!existsSync(join(dir, 'client_portal.dat'))) { console.log = log; console.error('no dats'); process.exit(2); }
const db = new DatDatabase(new FileDatBytes(join(dir, 'client_portal.dat')));
const region = new RegionDesc(new DatReader(db.getFileData(0x13000000)!)).skyInfo!.dayGroups;
const golden: Record<string, { index: number; skyObjects: number; retail: Record<string, Cell>; follow: Record<string, Cell> }> = {};
for (const index of SKY_GOLDEN_GROUPS) {
  golden[`${region[index].dayName}#${index}`] = {
    index, skyObjects: region[index].skyObjects.length,
    retail: recordGroup(region, index, false),
    follow: recordGroup(region, index, true),
  };
}
console.log = log;

const body = `/**
 * GENERATED by tools/acgl2-sky-golden-gen.ts from the three.js SkyboxRenderer (see that file). Do not edit; \`npx tsx tools/acgl2-sky-golden-gen.ts --check\`
 * proves the renderer still produces it.
 */
export const ACGL2_SKY_GOLDEN = ${JSON.stringify(golden, null, 1)} as const;
`;
if (check) {
  const have = existsSync(OUT) ? readFileSync(OUT, 'utf8') : '';
  if (have.replace(/\r\n/g, '\n') !== body) { console.error('acgl2SkyGoldenValues.ts differs from the renderer'); process.exit(1); }
  console.log('golden matches the renderer');
} else {
  writeFileSync(OUT, body);
  console.log(`wrote ${OUT}: ${Object.keys(golden).join(', ')}`);
}
