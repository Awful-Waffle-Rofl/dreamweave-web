/**
 * Golden-value generator for the @ac/world-geom resolveSetupParts extraction (tests/verify-world-geom-setup-parts.ts).
 *
 * Builds fixed Setups through the ORIGINAL SetupModelRenderer.createSetupMeshWithOverrides (a spy ModelRenderer under it; see
 * tests/_harness/worldGeomSetupPartsGrids.ts for the line format) and writes tests/_harness/worldGeomSetupPartsGoldenValues.ts:
 *  - 5 hand-built Setups (always run in CI): the full line text of each variant;
 *  - 20 real Setups chosen from portal.dat by fixed rules (player races by ClothingTable use, Setups with elidable never-drawn
 *    parts, Setups where a holding location or connection point exempts a never-drawn part, Setups with none), each with its
 *    variants (two ObjDescs from real ClothingTables, a swap, no elision, no lod, Default placement, building pass): a digest
 *    of the lines and a readable summary. The chosen ids and ClothingTable ids are pinned in the output.
 * One-time provenance tool: at any later commit `--check` proves nothing moved.
 *
 *   npx tsx tools/wg-setupparts-golden-gen.ts [--check]     dats: ACJS_DAT_DIR or ~/ace-dats (the real-Setup part is skipped without)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { ClothingTable } from '../packages/dat-parser/src/file-types/ClothingTable.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
import * as G from '../tests/_harness/worldGeomSetupPartsGrids.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(REPO, 'tests/_harness/worldGeomSetupPartsGoldenValues.ts');
const check = process.argv.includes('--check');

const synth: Record<string, Record<string, string[]>> = {};
for (const c of G.syntheticCases()) {
  const byVariant: Record<string, string[]> = {};
  for (const v of c.variants) byVariant[v.name] = G.linesViaRenderer(null, c.id, c.setup, new G.FakeLod(), v);
  synth[c.name] = byVariant;
}

interface RealEntry { category: string; clothing: number[]; variants: Record<string, { digest: string; summary: string }> }
const real: Record<string, RealEntry> = {};

const dir = process.env.ACJS_DAT_DIR ?? join(homedir(), 'ace-dats');
const haveDats = existsSync(join(dir, 'client_portal.dat'));
if (haveDats) {
  const portal = new DatDatabase(new FileDatBytes(join(dir, 'client_portal.dat')));
  const lod = new DegradeLod(portal);
  const readSetup = (id: number): SetupModel | null => {
    try { const d = portal.getFileData(id); return d ? new SetupModel(new DatReader(d)) : null; } catch { return null; }
  };

  // ClothingTables by Setup: how many tables carry a base effect for it.
  const tablesBySetup = new Map<number, number[]>();
  for (const id of portal.listFileIds(0x10).sort((a, b) => a - b)) {
    let t: ClothingTable;
    try { const d = portal.getFileData(id); if (!d) continue; t = new ClothingTable(new DatReader(d)); } catch { continue; }
    for (const [setupId, eff] of t.clothingBaseEffects) {
      if (eff.cloObjectEffects.length === 0) continue;
      const list = tablesBySetup.get(setupId) ?? [];
      list.push(id);
      tablesBySetup.set(setupId, list);
    }
  }

  const setups = portal.listFileIds(0x02).sort((a, b) => a - b).map((id) => ({ id, s: readSetup(id) })).filter((x): x is { id: number; s: SetupModel } => !!x.s && x.s.parts.length >= 2);
  const kinds = new Map<number, { elidable: number[]; exempt: number[] }>();
  for (const { id, s } of setups) {
    const anchored = new Set<number>();
    for (const l of s.holdingLocations.values()) anchored.add(l.partId);
    for (const l of s.connectionPoints.values()) anchored.add(l.partId);
    const never = s.parts.map((g, i) => (lod.neverDrawn(g) ? i : -1)).filter((i) => i >= 0);
    kinds.set(id, { elidable: never.filter((i) => !anchored.has(i)), exempt: never.filter((i) => anchored.has(i)) });
  }
  const evenly = (list: number[], n: number): number[] => {
    if (list.length <= n) return list;
    return Array.from({ length: n }, (_, k) => list[Math.floor((k * list.length) / n)]);
  };
  const chosen = new Map<number, string>();
  const take = (category: string, ids: number[], n: number): void => {
    let got = 0;
    for (const id of evenly(ids.filter((i) => !chosen.has(i)), n)) { chosen.set(id, category); got++; }
    if (got < n) throw new Error(`category ${category}: wanted ${n}, found ${got}`);
  };
  // Player races first: the Setups most ClothingTables dress.
  const byUse = [...tablesBySetup].filter(([id]) => setups.some((x) => x.id === id)).sort((a, b) => b[1].length - a[1].length || a[0] - b[0]).slice(0, 8).map(([id]) => id);
  take('player', byUse, 8);
  take('elides', setups.filter((x) => kinds.get(x.id)!.elidable.length > 0).map((x) => x.id), 6);
  take('anchored-never-drawn', setups.filter((x) => kinds.get(x.id)!.exempt.length > 0).map((x) => x.id), 3);
  take('plain', setups.filter((x) => kinds.get(x.id)!.elidable.length === 0 && kinds.get(x.id)!.exempt.length === 0).map((x) => x.id), 3);

  for (const [id, category] of [...chosen].sort((a, b) => a[0] - b[0])) {
    const s = readSetup(id)!;
    const tables = tablesBySetup.get(id) ?? [];
    const picked = tables.length <= 2 ? tables : [tables[0], tables[Math.floor(tables.length / 2)]];
    const descs = picked.map((t) => G.objDescFromClothing(portal, t, id)).filter((d): d is NonNullable<typeof d> => !!d);
    const variants: RealEntry['variants'] = {};
    for (const v of G.realVariants(s.parts.length, descs)) {
      const lines = G.linesViaRenderer(portal, id, null, lod, v);
      variants[v.name] = { digest: G.digestLines(lines), summary: G.summaryOf(lines) };
    }
    real[id.toString(16).padStart(8, '0')] = { category, clothing: picked, variants };
  }
}

const text = `/**
 * GENERATED by tools/wg-setupparts-golden-gen.ts from the ORIGINAL SetupModelRenderer.buildSetupMesh (origin/main 12d66cbc,
 * before the resolveSetupParts extraction). Do not edit by hand; see tests/_harness/worldGeomSetupPartsGrids.ts for the line
 * format (index|gfxObj|B built or E elided|per-part texture overrides|position|quaternion|scale|degrade chain|createMesh flags).
 */
export const SYNTH_SETUP_GOLDEN: Record<string, Record<string, string[]>> = ${JSON.stringify(synth, null, 2)};
export const REAL_SETUP_GOLDEN: Record<string, { category: string; clothing: number[]; variants: Record<string, { digest: string; summary: string }> }> = ${JSON.stringify(real, null, 2)};
`;
if (check) {
  const have = existsSync(OUT) ? readFileSync(OUT, 'utf8') : '';
  if (have !== text && haveDats) { console.error('golden values DIFFER'); process.exit(1); }
  console.log(haveDats ? 'golden values match' : 'no dats: nothing checked for real Setups');
} else {
  writeFileSync(OUT, text);
  const cats = [...new Set(Object.values(real).map((r) => r.category))].map((c) => `${c}=${Object.values(real).filter((r) => r.category === c).length}`).join(' ');
  console.log(`wrote ${OUT}: ${Object.keys(synth).length} synthetic Setups, ${Object.keys(real).length} real (${cats})`);
}
