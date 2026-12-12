/**
 * Golden-value generator for the @ac/world-geom carve (tests/verify-world-geom-carve-*.ts).
 *
 * Runs the renderer functions through their ORIGINAL import paths over the fixed input grids of
 * tests/_harness/worldGeomGrids.ts and writes tests/_harness/worldGeomGoldenValues.ts. Provenance: the committed
 * values were generated at origin/main 5be920e4 (the parent of the world-geom planCellLayers change, #434), whose
 * renderer files are identical to the code this carve moved; that commit stays reachable from main.
 *
 * After the carve every old path re-exports the carved code, so `--check` at a later commit only proves the
 * re-exports are intact, not that the maths moved unchanged: to re-prove the goldens, check out 5be920e4, copy
 * this tool and tests/_harness/worldGeom{Golden,Grids}.ts into it, and run it (it must print the same file).
 * This is a ONE-TIME provenance tool for the carve: it imports the old renderer paths (MaterialFactory, DegradeLod,
 * RetailLighting, GfxObjMesh, oneProgramMesh), so it breaks when those re-export shims are retired, and may be
 * deleted with them.
 *
 *   npx tsx tools/wg-carve-golden-gen.ts [--check]        dats: ACJS_DAT_DIR or ~/ace-dats (the real-GfxObj part is skipped without)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import * as surface from '../packages/renderer/src/models/MaterialFactory.js';
import * as modelRenderer from '../packages/renderer/src/models/ModelRenderer.js';
import * as degrade from '../packages/renderer/src/models/DegradeLod.js';
import * as lighting from '../packages/renderer/src/models/RetailLighting.js';
import { SceneryInstancer } from '../packages/renderer/src/terrain/SceneryInstancer.js';
import { buildGfxObjGeometry, clampedSurfaceBatches } from '../packages/renderer/src/models/GfxObjMesh.js';
import { attachReversed, buildReversedVertices } from '../packages/renderer/src/dreamweave/perf/oneProgramMesh.js';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { canon, Digest } from '../tests/_harness/worldGeomGolden.js';
import * as G from '../tests/_harness/worldGeomGrids.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(REPO, 'tests/_harness/worldGeomGoldenValues.ts');

const surfaceImpl: G.SurfaceImpl = {
  surfaceDrawState: surface.surfaceDrawState, surfaceDelayList: surface.surfaceDelayList,
  surfaceIsTextured: modelRenderer.surfaceIsTextured, surfaceBlendsAdditive: surface.surfaceBlendsAdditive,
};
const degradeImpl = degrade as unknown as G.DegradeImpl;

const cellImpl: G.CellImpl = {
  center: (x, z) => { const v = degrade.landCellCenter(x, z); return { x: v.x, y: v.y, z: v.z }; },
  distance: (pos, viewer) => {
    const c = new THREE.Vector3();
    const dist = degrade.landCellViewerDistance(new THREE.Vector3(pos.x, pos.y, pos.z), new THREE.Vector3(viewer.x, viewer.y, viewer.z), c);
    return { dist, center: { x: c.x, y: c.y, z: c.z } };
  },
};

const instancer = new SceneryInstancer(
  { createMesh: () => null },
  { loadSetupModel: () => G.frameCaseSetup() as never },
);
const frames = G.frameMatricesViaInstancer(instancer);

const geoms = G.syntheticGeoms();
const reversed: Record<string, unknown> = {};
for (const [name, g] of Object.entries(geoms)) {
  const r = buildReversedVertices(g as never);
  reversed[name] = r === null ? null : new Digest().add(r).hex();
}
// A small one in full, so a reviewer can read it.
const smallReversed = buildReversedVertices(geoms.shared as never);

const attached: Record<string, string | null> = {};
for (const [name, g] of Object.entries(G.syntheticGeoms())) {
  const r = attachReversed(g as never);
  attached[name] = new Digest().add({ positions: g.positions, normals: g.normals, uvs: g.uvs, reversed: r }).hex();
}

const gfxObjs = G.syntheticGfxObjs();
const gfxGeom: Record<string, string> = {};
for (const [name, o] of Object.entries(gfxObjs)) gfxGeom[name] = new Digest().add(buildGfxObjGeometry(o as GfxObj)).hex();
const clamped = clampedSurfaceBatches(G.STIPPLE_POLYS);

// Real GfxObjs.
const datDir = [process.env.ACJS_DAT_DIR, join(process.env.HOME ?? '', 'ace-dats')].find((d) => d && existsSync(join(d, 'client_portal.dat')));
const realGfx: Array<[number, string]> = [];
if (datDir) {
  const db = new DatDatabase(new FileDatBytes(join(datDir, 'client_portal.dat')));
  const ids = db.listFileIds(0x01).sort((a, b) => a - b);
  let withDouble = 0, without = 0;
  for (const id of ids) {
    if (withDouble >= 16 && without >= 8) break;
    const data = db.getFileData(id);
    if (!data) continue;
    const g = buildGfxObjGeometry(new GfxObj(new DatReader(data)));
    const has = g.doubleSided.some(Boolean);
    if (has ? withDouble >= 16 : without >= 8) continue;
    if (g.positions.length === 0) continue;
    if (has) withDouble++; else without++;
    realGfx.push([id, new Digest().add(g).add(buildReversedVertices(g)).hex()]);
  }
} else console.error('no dats: the real-GfxObj list is empty');

const golden = {
  surfaceTable: G.surfaceTable(surfaceImpl),
  surfaceFullDigest: G.surfaceFullDigest(surfaceImpl),
  alphaTestRefFor: Object.fromEntries(G.ALPHA_TEXTURES.map(({ name, tex }) => [name, surface.alphaTestRefFor(tex as never)])),
  alphaTestConstants: { ref256: surface.ALPHA_TEST_REF_256, refDds: surface.ALPHA_TEST_REF_DDS, d3d: surface.D3DBlend },
  selectGridDigest: G.selectGridDigest(degradeImpl),
  selectSamples: G.selectSamples(degradeImpl),
  chainNeverDraws: G.chainNeverDrawsTable(degradeImpl),
  degradeDerived: G.degradeDerivedGrid(degradeImpl).map((v) => canon(v)),
  degradeConstants: canon(G.degradeConstants(degradeImpl)),
  cellDigest: (() => { const c = G.cellGrid(cellImpl); return { centers: new Digest().add(c.centers).hex(), distances: new Digest().add(c.distances).hex() }; })(),
  cellSamples: [cellImpl.center(100, 50), cellImpl.center(-1, -1), cellImpl.distance({ x: 30, y: 5, z: 60 }, { x: 0, y: 0, z: 0 })].map((v) => canon(v)),
  lightingDigests: G.lightingDigests(lighting as never),
  lightingSamples: G.lightingSamples(lighting as never).map((v) => canon(v)),
  lightingConstants: G.lightingConstants(lighting as never),
  frameDigest: G.frameDigest(frames),
  frameLiterals: Object.fromEntries(G.FRAME_LITERAL_CASES.map((n) => [n, (frames.get(n) as number[]).map((v) => (Object.is(v, -0) ? '-0' : String(v))).join(' ')])),
  reversedDigests: reversed,
  attachedDigests: attached,
  reversedShared: smallReversed === null ? null : canon(smallReversed),
  gfxGeomDigests: gfxGeom,
  clampedByIndex: [0, 1, 2, 3, 4, 5, 6, 99].map((i) => clamped(i)),
  realGfx,
};

const text = `/**
 * GENERATED by tools/wg-carve-golden-gen.ts from the ORIGINAL (pre-carve) renderer functions: do not edit by hand.
 * Provenance: generated at origin/main 5be920e4 (the parent of #434; its renderer files are the code the carve
 * moved), with the client dats present. Re-prove by checking that commit out, copying the tool and
 * tests/_harness/worldGeom{Golden,Grids}.ts into it and running \`npx tsx tools/wg-carve-golden-gen.ts --check\`.
 */
export const GOLDEN = ${JSON.stringify(golden, null, 2)} as const;
`;

if (process.argv.includes('--check')) {
  const have = existsSync(OUT) ? readFileSync(OUT, 'utf8') : '';
  if (have === text) { console.log('wg-carve golden: identical'); process.exit(0); }
  console.error('wg-carve golden: DIFFERS from the committed file');
  const now = join(tmpdir(), 'wg-carve-golden-now.ts');
  writeFileSync(now, text);
  console.error(`wrote the current output to ${now}`);
  process.exit(1);
}
writeFileSync(OUT, text);
console.log(`wrote ${OUT} (${text.length} bytes; ${realGfx.length} real GfxObjs)`);
