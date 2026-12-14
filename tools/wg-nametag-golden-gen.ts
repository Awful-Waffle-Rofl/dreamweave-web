/**
 * Golden-value generator for main.ts nametagMeshHeight (:22170) (acgl2 cutover prep P1c; the consumer is 3f-2, nametag height from figureBoundsAc).
 *
 * For each setup of the examine-figure box golden (tests/fixtures/examine-figure-box-golden.json on branch acgl2-c1b-2b; its case list is copied
 * below, so this tool does not need that branch) builds a fresh world mesh as ServerObjectManager.buildMesh does, scales it by ObjScale, stands it
 * in its motion table's default-state rest frame and measures it with Box3.setFromObject exactly as nametagMeshHeight does
 * (tests/_harness/p1ThreeGoldenSources.ts measureNametag). Writes tests/fixtures/nametag-height-golden.json. The measured object stands at
 * `pos` (world y != 0), so the golden also pins "box top minus world y", and the 0.3 floor shows on the cases it applies to.
 * These are REST-FRAME heights, not live-equivalent: the live nametagMeshHeight caches the first non-empty box per guid on the live mesh (any pose, serverObjectPlacement,
 * held children included). The last three cases add a non-zero placement and a held child to bound that.
 * One-time provenance tool: at any commit that still has the three side, `--check` proves nothing moved.
 *
 *   npx tsx tools/wg-nametag-golden-gen.ts --sha=<generation sha> [--check]     dats: ACJS_DAT_DIR or ~/ace-dats
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { NAMETAG_POS, measureNametag, nametagRig, type NametagCase } from '../tests/_harness/p1ThreeGoldenSources.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(REPO, 'tests/fixtures/nametag-height-golden.json');
const check = process.argv.includes('--check');
const sha = (process.argv.find((a) => a.startsWith('--sha=')) ?? '').slice(6);
if (!/^[0-9a-f]{40}$/.test(sha)) { console.error('usage: --sha=<40-hex generation sha> [--check]'); process.exit(2); }

const dir = process.env.ACJS_DAT_DIR ?? join(homedir(), 'ace-dats');
if (!existsSync(join(dir, 'client_portal.dat'))) { console.error(`no client_portal.dat in ${dir} (set ACJS_DAT_DIR)`); process.exit(3); }
const portal = new DatDatabase(new FileDatBytes(join(dir, 'client_portal.dat')));

/** The setups of examine-figure-box-golden.json, in its order. frames=false: no motion table, the mesh keeps its placement pose. */
const SETUPS: Array<NametagCase & { label: string }> = [
  { label: 'human male', setupId: 0x02000001, objScale: 1, partChanges: [], motionTableId: 0x09000001, frames: true },
  { label: 'human male scale 1.25', setupId: 0x02000001, objScale: 1.25, partChanges: [], motionTableId: 0x09000001, frames: true },
  { label: 'human male scale 0.8', setupId: 0x02000001, objScale: 0.8, partChanges: [], motionTableId: 0x09000001, frames: true },
  { label: 'human female', setupId: 0x0200004e, objScale: 1, partChanges: [], motionTableId: 0x09000001, frames: true },
  { label: 'human male, placeholder 18 made a real part, real part 2 made a placeholder', setupId: 0x02000001, objScale: 1, partChanges: [[18, 16777294], [2, 16777708]], motionTableId: 0x09000001, frames: true },
  { label: 'umbraen male (alternate setup, invisible legs)', setupId: 0x0200196f, objScale: 1, partChanges: [], motionTableId: 0x09000001, frames: true },
  { label: 'undead male skeleton (alternate setup)', setupId: 0x02001a9c, objScale: 1, partChanges: [], motionTableId: 0x09000001, frames: true },
  { label: 'skeleton warrior', setupId: 0x02000059, objScale: 1, partChanges: [], motionTableId: 0x09000007, frames: true },
  { label: 'tusker', setupId: 0x02000964, objScale: 1, partChanges: [], motionTableId: 0x09000002, frames: true },
  { label: 'setup 0x02000d7d', setupId: 0x02000d7d, objScale: 1, partChanges: [], motionTableId: 0x0900001b, frames: true },
  { label: 'setup 0x02000d7d scale 1.5', setupId: 0x02000d7d, objScale: 1.5, partChanges: [], motionTableId: 0x0900001b, frames: true },
  { label: 'setup 0x02000be5', setupId: 0x02000be5, objScale: 1, partChanges: [], motionTableId: 0x09000001, frames: true },
  { label: 'setup 0x02000f2f', setupId: 0x02000f2f, objScale: 1, partChanges: [], motionTableId: 0x09000001, frames: true },
  { label: 'setup 0x020015b3', setupId: 0x020015b3, objScale: 1, partChanges: [], motionTableId: 0x0900001b, frames: true },
  { label: 'setup 0x02000004', setupId: 0x02000004, objScale: 1, partChanges: [], motionTableId: 0x0900001c, frames: true },
  { label: 'skeleton warrior scale 1.1', setupId: 0x02000059, objScale: 1.1, partChanges: [], motionTableId: 0x09000007, frames: true },
  { label: 'setup 0x02000be5 scale 0.7', setupId: 0x02000be5, objScale: 0.7, partChanges: [], motionTableId: 0x09000001, frames: true },
  { label: 'no frames (motion table 0) human', setupId: 0x02000001, objScale: 1, partChanges: [], motionTableId: null, frames: false },
  // Beyond the rest frame: the live mesh keeps its serverObjectPlacement and its held children when the first box is cached.
  { label: 'human male, placement 3, no pose', setupId: 0x02000001, objScale: 1, partChanges: [], motionTableId: null, frames: false, placement: 3 },
  { label: 'human female, held item 0x020000a9 at the lowest holding location, rest pose', setupId: 0x0200004e, objScale: 1, partChanges: [], motionTableId: 0x09000001, frames: true, held: { itemSetupId: 0x020000a9, itemObjScale: 1 } },
  { label: 'human female, held item 0x02000162 scale 1.35, no pose', setupId: 0x0200004e, objScale: 1, partChanges: [], motionTableId: null, frames: false, held: { itemSetupId: 0x02000162, itemObjScale: 1.35 } },
];

const rig = nametagRig(portal);
const cases = SETUPS.map((c) => {
  const m = measureNametag(rig, c);
  return { ...c, empty: m.empty, minY: m.minY, maxY: m.maxY, height: m.height };
});
const text = JSON.stringify({
  source: `GENERATED by tools/wg-nametag-golden-gen.ts at generation sha ${sha} (origin/acgl2, before any three removal). Do not edit. main.ts nametagMeshHeight on a fresh world mesh of each setup (rest-frame height, not live-equivalent: createSetupMeshWithOverrides with the live elide and one-program defaults, root scale = objScale, rest-frame pose of the motion table default state when frames is true, DegradeLod attached), measured with Box3.setFromObject at world position pos: height = empty ? 0 : max(0.3, maxY - pos[1]).`,
  generationSha: sha,
  pos: NAMETAG_POS,
  cases,
}, null, 1) + '\n';

if (check) {
  if (readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') !== text) { console.error('nametag-height-golden.json differs from the regenerated text'); process.exit(1); }
  console.log('nametag goldens: unchanged');
} else {
  writeFileSync(OUT, text);
  console.log(`wrote ${OUT}: ${cases.length} cases`);
}
