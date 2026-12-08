/**
 * gen-crowd-scenarios: the nine crowd scenarios from ONE place, so the variants cannot drift apart.
 *
 *   crowd-ml-{n0,n20,n40}-{day,night}   Marae plateau (realm 1, landblock 0x1FB5): a ring of N Deepvein Gigas around the character
 *   crowd-exc-{n0,n20,n40}              Lugian Excavations (realm 1, landblock 0x02E7): the same creature in a corridor, N of 40 stands
 *
 * What is fixed by construction (the matrix compares them, so each must be identical across the variants of one location):
 *   - the teleport, heading, pitch, cameraDistance, preset, tier, measure, realm, prep and crowdId;
 *   - the spawn lists are NESTED: the N=40 list starts with the N=20 list, entry for entry (same wcid, same stands, same order), so a crowd grown from 20 to 40
 *     (PERF_CROWD_KEEP=1) adds only the missing stands and the first 20 spots are the same objects;
 *   - the pins come from the existing scenarios (town-noon for day, town-40fps for night) read at generation time, so they are copies, not retyped numbers;
 *     the ML day and night variants differ in nothing but `pins.timeOfDay`, `pins.dayGroup` and the name.
 *
 * The crowd is created from OUTSIDE its own footprint: `@createliveops` puts the object 5 m ahead of the character (crowd-spawn.ts SPAWN_FRONT_M), so every
 * stand is the spot 5 m behind, facing the spot. Outdoors that is a second ring 5 m further out, facing in. Indoors it is a stand 5 m along the corridor,
 * facing the spot (see indoorCellAt for how each stand's cell is known).
 *
 * Usage:  npx tsx tools/gen-crowd-scenarios.ts            write perf-lab/scenarios/crowd-*.json (and print each file)
 *         npx tsx tools/gen-crowd-scenarios.ts --check    exit 1 if a committed file differs from what the generator makes (and list which)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { worldToCell } from './lib/crowd-spawn.ts';
import {
  SCENARIO_DIR, loadScenario, parseScenario, quatForCompass, serializeScenario, telelocFor,
  type PerfScenario, type SpawnStand,
} from './lib/perf-scenario.ts';

/** The crowd creature: Deepvein Gigas (Lugian, Content/sql/weenies/1008454). The same wcid at both locations. */
export const CROWD_WCID = 1008454;
/** The Excavations cluster generator's second member (4 Gigas + 2 Hurlers per cluster, Content/sql/weenies/1008464): natural population near the corridor. */
export const HURLER_WCID = 1008455;
export const CROWD_SIZES = [0, 20, 40] as const;
export const CROWD_ML_ID = 'crowd-ml';
export const CROWD_EXC_ID = 'crowd-exc';
export const CROWD_REALM = 1;
export const CROWD_PREP: readonly string[] = ['@attackable off'];
/** Fixed text, never a clock: regenerating must give the same bytes. */
const SOURCE = { capturedFrom: 'local' as const, buildId: 'gen-crowd-scenarios', at: '2026-12-07T00:00:00.000Z' };

/** The 9 names, in a fixed order. */
export const CROWD_SCENARIO_NAMES: readonly string[] = [
  ...CROWD_SIZES.flatMap((n) => [`crowd-ml-n${n}-day`, `crowd-ml-n${n}-night`]),
  ...CROWD_SIZES.map((n) => `crowd-exc-n${n}`),
];

// ---------------------------------------------------------------------------------------------------------------------
// Outdoor: the Marae plateau ring (realm 1, landblock 0x1FB5; flat, ground Z 90 on all vertices: crowd-spots.json `outdoor`)

const ML_LANDBLOCK = 0x1fb5;
const ML_CENTRE = { x: 54.5, y: 100.5 };
const ML_Z = 90.01;
const ML_RING_M = 15;
const ML_COUNT = 40;
const STAND_BEHIND_M = 5;

/**
 * The 40 ring stands, in NESTED order: the even ring points first (every 18 degrees, so N=20 is an evenly spread half ring), then the odd ones. Ring point i is at
 * `i * 9` degrees clockwise from north, `ML_RING_M` from the centre, facing the centre. Its stand is `STAND_BEHIND_M` further out on the same bearing, facing the
 * centre (heading = bearing + 180), so ACE puts the creature on the ring point (stand + 5 m along the heading) facing inward, as the spawncheck recorded it.
 */
export function mlStands(): SpawnStand[] {
  const order = [...Array.from({ length: ML_COUNT / 2 }, (_, k) => 2 * k), ...Array.from({ length: ML_COUNT / 2 }, (_, k) => 2 * k + 1)];
  return order.map((i) => {
    const bearing = i * (360 / ML_COUNT);
    const r = ML_RING_M + STAND_BEHIND_M;
    const x = ML_CENTRE.x + r * Math.sin((bearing * Math.PI) / 180);
    const y = ML_CENTRE.y + r * Math.cos((bearing * Math.PI) / 180);
    const heading = (bearing + 180) % 360;
    const c = worldToCell(((ML_LANDBLOCK >> 8) & 0xff) * 192 + x, (ML_LANDBLOCK & 0xff) * 192 + y);
    return { teleloc: telelocFor(c.cell, c.x, c.y, ML_Z, heading), heading };
  });
}

const ML_TELEPORT_CELL = 0x1fb50015;

// ---------------------------------------------------------------------------------------------------------------------
// Indoor: the Lugian Excavations corridor (realm 1, landblock 0x02E7; crowd-spots.json `indoor`)

const EXC_LANDBLOCK = 0x02e7;
const EXC_Z = 18.01;
/** The portal drop of the dungeon (clusterplan --drop): the character arrives here and looks up the corridor. */
const EXC_ENTRY = { cell: 0x02e70285, x: 10, y: -550 };
/** The corridor's three columns, and the rows of crowd spots (every 2 m, y = -546 .. -522, plus one centre spot at y = -520). */
const EXC_COLUMNS = [18, 20, 22] as const;
const EXC_ROWS: readonly number[] = Array.from({ length: 13 }, (_, k) => -546 + 2 * k);
const EXC_CENTRE_SPOT = { x: 20, y: -520 };

/**
 * Which indoor cell holds a corridor y. The spots file records, for the 40 crowd spots, the cell of each (x does not matter: the corridor cells span all three
 * columns): 0x0291 at y -546, 0x028D at y -544 .. -536, 0x028C at y -534 .. -526, 0x028B at y -524 .. -520. A stand is 5 m from its spot, at a y between those
 * rows, and a cell is a rectangle, so a y between two rows of the SAME cell is in that cell [obs: crowd-spots.json indoor.points]. Where the y lies between two
 * rows of DIFFERENT cells, or past the last recorded row, the cell is not recorded: the generator then assumes the cells are 10 m long (boundaries at y -545,
 * -535, -525, -515; the recorded rows fit that grid exactly) and keeps the stand 0.25 m off the boundary [drv: an inference from three recorded boundaries,
 * not a read of the geometry]. `certain` says which case a stand is.
 */
export function indoorCellAt(y: number): { cell: number; certain: boolean } {
  const lb = EXC_LANDBLOCK << 16;
  const known: Array<[number, number, number]> = [[-546, -546, 0x0291], [-544, -536, 0x028d], [-534, -526, 0x028c], [-524, -520, 0x028b]];
  for (const [lo, hi, id] of known) if (y >= lo && y <= hi) return { cell: (lb | id) >>> 0, certain: true };
  const grid: Array<[number, number, number]> = [[-555, -545, 0x0291], [-545, -535, 0x028d], [-535, -525, 0x028c], [-525, -515, 0x028b]];
  for (const [lo, hi, id] of grid) if (y >= lo && y < hi) return { cell: (lb | id) >>> 0, certain: false };
  throw new Error(`indoorCellAt: y ${y} is outside the corridor cells this generator knows`);
}

export interface ExcStand extends SpawnStand { certain: boolean; spot: { x: number; y: number } }

/**
 * The 40 corridor stands, in NESTED order: the even rows first (y -546, -542, ... -522: 21 spots, the last one dropped from N=20), then the odd rows, then the
 * centre spot, so N=20 is every other row of the same corridor. Each stand is 5 m from its spot along +y or -y, facing the spot; the side is the one whose cell is
 * certain (5 m north of the spot facing south first; 5 m south of it facing north when that cell is not recorded), else the north side with the grid assumption.
 * A stand that would sit exactly on an assumed cell boundary is moved 0.25 m off it, which moves the creature by the same 0.25 m.
 */
export function excStands(): ExcStand[] {
  const rows = EXC_ROWS.map((y, r) => ({ y, r }));
  const even = rows.filter((x) => x.r % 2 === 0), odd = rows.filter((x) => x.r % 2 === 1);
  const spots: Array<{ x: number; y: number }> = [];
  for (const { y } of even) for (const x of EXC_COLUMNS) spots.push({ x, y });
  for (const { y } of odd) for (const x of EXC_COLUMNS) spots.push({ x, y });
  spots.push(EXC_CENTRE_SPOT);
  return spots.map((spot) => {
    // A stand at y = spot.y + 5 is NORTH of the spot and faces south (heading 180) toward it; at y = spot.y - 5 it is SOUTH of the spot and faces north (heading 0).
    const above = spot.y + STAND_BEHIND_M, below = spot.y - STAND_BEHIND_M;
    const isCertain = (y: number): boolean => { try { return indoorCellAt(y).certain; } catch { return false; } };
    let sy: number, heading: number;
    if (isCertain(above)) { sy = above; heading = 180; }
    else if (isCertain(below)) { sy = below; heading = 0; }
    else { sy = above; heading = 180; if ([-545, -535, -525, -515].includes(sy)) sy -= 0.25; } // assumed cell: keep 0.25 m off an assumed boundary
    const cell = indoorCellAt(sy);
    return { teleloc: telelocFor(cell.cell, spot.x, sy, EXC_Z, heading), heading, certain: cell.certain, spot: { x: spot.x, y: heading === 180 ? sy - STAND_BEHIND_M : sy + STAND_BEHIND_M } };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The scenarios

function bearingDeg(dx: number, dy: number): number { return (Math.round((Math.atan2(dx, dy) * 180) / Math.PI * 10) / 10 + 360) % 360; }

/** The heading the excavation view faces: from the portal drop toward the middle of the 40 spots. */
export function excViewHeading(): number {
  const spots = excStands().map((s) => s.spot);
  const cx = spots.reduce((a, p) => a + p.x, 0) / spots.length, cy = spots.reduce((a, p) => a + p.y, 0) / spots.length;
  return Math.round(bearingDeg(cx - EXC_ENTRY.x, cy - EXC_ENTRY.y));
}

export function buildCrowdScenarios(dir = SCENARIO_DIR): PerfScenario[] {
  const day = loadScenario('town-noon', dir), night = loadScenario('town-40fps', dir);
  const out: PerfScenario[] = [];
  const stands = mlStands();
  const exc = excStands();
  const mlHeading = 0;
  const excHeading = excViewHeading();
  const shared = (base: PerfScenario) => ({
    schema: 1 as const, pitch: base.pitch, cameraDistance: base.cameraDistance, preset: base.preset, tier: { ...base.tier },
    measure: { ...base.measure }, source: { ...SOURCE }, realm: CROWD_REALM, prep: [...CROWD_PREP],
  });
  for (const n of CROWD_SIZES) {
    for (const [variant, base] of [['day', day], ['night', night]] as const) {
      const name = `crowd-ml-n${n}-${variant}`;
      out.push({
        ...shared(base), name,
        teleport: telelocFor(ML_TELEPORT_CELL, ML_CENTRE.x, ML_CENTRE.y, ML_Z, mlHeading), heading: mlHeading,
        pins: { ...base.pins },
        population: {
          mode: 'live', crowdId: CROWD_ML_ID,
          ...(n === 0 ? {} : { spawn: [{ wcid: CROWD_WCID, stands: stands.slice(0, n).map((s) => ({ teleloc: s.teleloc, heading: s.heading })) }] }),
          // The ring is 15 m out; the nearest natural creature of the area is about 123 m away, so the only wcid in range is the crowd's.
          expect: { radiusM: 60, byWcid: { [String(CROWD_WCID)]: n }, tolerancePct: 10 },
        },
        notes: `Marae plateau crowd (realm 1, landblock 0x1FB5), ${variant}: ${n} of ${ML_COUNT} Deepvein Gigas on a ${ML_RING_M} m ring around the character, facing in. Generated by tools/gen-crowd-scenarios.ts (do not edit by hand): the nine crowd scenarios share one generator so the variants cannot drift. The spawn lists are nested (N=40 starts with the N=20 list), the ledger is shared (crowdId ${CROWD_ML_ID}), pins are copied from ${variant === 'day' ? 'town-noon' : 'town-40fps'}.`,
      });
    }
  }
  for (const n of CROWD_SIZES) {
    out.push({
      ...shared(day), name: `crowd-exc-n${n}`,
      teleport: telelocFor(EXC_ENTRY.cell, EXC_ENTRY.x, EXC_ENTRY.y, EXC_Z, excHeading), heading: excHeading,
      // A sealed interior: the sun does not reach it, so the day pins are the only ones that matter (no night variant).
      pins: { ...day.pins },
      population: {
        mode: 'live', crowdId: CROWD_EXC_ID,
        ...(n === 0 ? {} : { spawn: [{ wcid: CROWD_WCID, stands: exc.slice(0, n).map((s) => ({ teleloc: s.teleloc, heading: s.heading })) }] }),
        // The corridor is NOT empty: cluster C33 (4 Gigas + 2 Hurlers, scattered within 3 m of (20, -521)) stands in the crowd's last rows, 31 m from the drop. radius 40
        // holds it (and not C43, 48 m away). expect = natural + N.
        expect: { radiusM: 40, byWcid: { [String(CROWD_WCID)]: 4 + n, [String(HURLER_WCID)]: 2 }, tolerancePct: 10 },
      },
      notes: `Lugian Excavations crowd (realm 1, landblock 0x02E7): ${n} of 40 Deepvein Gigas in the 3-column corridor north of the portal drop, viewed from the drop. Generated by tools/gen-crowd-scenarios.ts (do not edit by hand). Natural population in the 40 m radius: the C33 cluster (4 Gigas + 2 Hurlers), so expect = natural + N. The spawn lists are nested, the ledger is shared (crowdId ${CROWD_EXC_ID}). Stand cells: ${exc.filter((s) => !s.certain).length} of the 40 stands are in cells inferred from a 10 m grid, the rest are recorded.`,
    });
  }
  for (const s of out) quatForCompass(s.heading); // fail loudly on a heading the quaternion cannot express
  return out;
}

/** The canonical file text per scenario name (validated by parsing it back). */
export function crowdScenarioFiles(dir = SCENARIO_DIR): Map<string, string> {
  const files = new Map<string, string>();
  for (const s of buildCrowdScenarios(dir)) {
    const text = serializeScenario(s);
    parseScenario(text, `${s.name} (generated)`);
    files.set(s.name, text);
  }
  return files;
}

function main(): number {
  const check = process.argv.includes('--check');
  const files = crowdScenarioFiles();
  let drift = 0;
  for (const [name, text] of files) {
    const path = join(SCENARIO_DIR, `${name}.json`);
    if (check) {
      const have = existsSync(path) ? readFileSync(path, 'utf8') : null;
      if (have !== text) { drift++; console.error(`[gen-crowd-scenarios] ${name}: ${have === null ? 'missing' : 'differs from the generator'}`); }
    } else {
      writeFileSync(path, text);
      console.log(`[gen-crowd-scenarios] wrote ${path}`);
    }
  }
  if (check) console.log(drift === 0 ? `[gen-crowd-scenarios] ${files.size} files match the generator` : `[gen-crowd-scenarios] ${drift} file(s) drifted`);
  return drift === 0 ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main());
