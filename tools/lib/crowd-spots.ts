/**
 * crowd-spots: alternative places for the Marae plateau crowd (crowd-ml-*), so several crowd jobs can run against the ONE local world at once.
 *
 * Every crowd-ml scenario spawns its 40 creatures around the same point, so two concurrent jobs add each other's creatures to the area and the crowd never settles
 * (CrowdSpawnError "the crowd area never settled"). `CROWD_SPOT=<0..3>` moves a crowd-ml scenario to one of four spots of the same kind; loadScenario (perf-scenario.ts)
 * applies it, so every tool that loads the scenario (acgl2-ab-uncapped, perf-scenario, perf-ladder, perf-trace, ...) sees the moved copy.
 *
 * WHY THESE SPOTS [obs, 2026-12-13, client_cell_1.dat through packages/dat-parser, the same reader tools/check-perf-terrain.ts uses]:
 *   the plateau is flat: CellLandblock.heights of 0x1FB5, 0x1FB9, 0x21B9 and 0x20B5 are 90 m on all 81 vertices (the table of perf-terrain.ts, checked vertex for vertex by
 *   check-perf-terrain.ts), the terrain type is 14 everywhere under the ring (the type-30 vertices of 0x21B9 are at local x >= 168, y <= 48, over 100 m from the spot), the
 *   scenery scene types are the same mix (mostly scene 2), and LandblockInfo holds no static object or building in any of them. The world database has no landblock_instance row in
 *   0x1FB5, 0x1FB9, 0x21B9 or 0x20B5; the nearest rows are 0x20B9's 19 objects around local (108, 108), about 138 m from the 0x1FB9 and 0x21B9 spots.
 *   Spot 0 is the committed scenario's own point. The ring (15 m) plus its stands (5 m) reach 20 m from a centre, so every spot sits at least 25 m inside its landblock's edge.
 *
 * ISOLATION: spots 1 and 2 are in landblocks far from spot 0. Spot 3 is in the landblock next to spot 0's (`0x20B5` beside `0x1FB5`), 306 m away; it is kept apart from
 * spot 0's crowd by ACE's initial object clamp (ObjectMaint.cs, 112.5 m: a client is sent only creatures within that range), which is far under 306 m. That is a property of the
 * server, not of this table: if the clamp is ever raised past about 280 m, spot 3 needs to move.
 *
 * The pairwise distance is at least CROWD_SPOT_MIN_APART_M; tests/verify-perf-crowd-spots.ts pins it, the heights and spot 0's coordinates.
 *
 * A moved scenario also gets its own ledger (`crowdId` + `-s<n>`): the shared ledger would otherwise be written by two jobs and a cleanup would delete the other spot's creatures.
 * This file imports no runtime code from perf-scenario.ts (which imports it), so the cell arithmetic below is worldToCell's, pinned equal to it by the test.
 */
import type { PerfScenario } from './perf-scenario.ts';

export interface CrowdSpot { landblock: number; x: number; y: number }

/** Centre of the crowd (where the character stands), landblock id 0xXXYY and landblock-local metres. Index 0 is the committed scenario's point. */
export const CROWD_SPOTS: readonly CrowdSpot[] = [
  { landblock: 0x1fb5, x: 54.5, y: 100.5 },
  { landblock: 0x1fb9, x: 54.5, y: 100.5 },
  { landblock: 0x21b9, x: 54.5, y: 100.5 },
  { landblock: 0x20b5, x: 160, y: 30 },
];
/** The centres are at least this far apart (m), so two 40-creature crowds, 20 m across each, never share a view or an area read. */
export const CROWD_SPOT_MIN_APART_M = 300;
/** Which scenarios move: the Marae plateau ones. */
export const CROWD_SPOT_CROWD_ID = 'crowd-ml';

const worldOf = (s: CrowdSpot): { wx: number; wz: number } => ({ wx: (s.landblock >> 8) * 192 + s.x, wz: (s.landblock & 0xff) * 192 + s.y });
/** Distance between two spots' centres, metres. */
export function crowdSpotDistanceM(a: number, b: number): number {
  const p = worldOf(CROWD_SPOTS[a]!), q = worldOf(CROWD_SPOTS[b]!);
  return Math.hypot(p.wx - q.wx, p.wz - q.wz);
}

/** The spot index in `env.CROWD_SPOT` (unset or empty: 0). Throws on anything but 0..CROWD_SPOTS.length-1. */
export function crowdSpotFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CROWD_SPOT;
  if (raw === undefined || raw.trim() === '') return 0;
  if (!/^\d+$/.test(raw.trim()) || Number(raw) >= CROWD_SPOTS.length) throw new Error(`CROWD_SPOT=${JSON.stringify(raw)}: must be an integer 0..${CROWD_SPOTS.length - 1}`);
  return Number(raw);
}

const NUM = '-?\\d+(?:\\.\\d+)?';
const TELELOC = new RegExp(`^(@teleloc 0x)([0-9A-Fa-f]{8}) \\[(${NUM}) (${NUM}) (${NUM})\\]( .*)$`);
const r2 = (v: number): string => String(Math.round(v * 100) / 100);

/** The same arithmetic as crowd-spawn.ts worldToCell: outdoor cell index = floor(x/24)*8 + floor(y/24) + 1. */
function cellAt(wx: number, wz: number): { cell: number; x: number; y: number } {
  const bx = Math.floor(wx / 192), by = Math.floor(wz / 192);
  const x = wx - bx * 192, y = wz - by * 192;
  const idx = Math.min(7, Math.floor(x / 24)) * 8 + Math.min(7, Math.floor(y / 24)) + 1;
  return { cell: ((bx << 24) | (by << 16) | idx) >>> 0, x, y };
}

/** `teleloc` (an outdoor `@teleloc`) moved by (dx, dz) world metres; z and the quaternion are kept verbatim. */
export function shiftTeleloc(teleloc: string, dx: number, dz: number): string {
  const m = TELELOC.exec(teleloc);
  if (!m) throw new Error(`not a @teleloc command: ${teleloc}`);
  const cell = parseInt(m[2]!, 16) >>> 0;
  const c = cellAt((cell >>> 24) * 192 + Number(m[3]) + dx, ((cell >>> 16) & 0xff) * 192 + Number(m[4]) + dz);
  return `${m[1]}${c.cell.toString(16).toUpperCase().padStart(8, '0')} [${r2(c.x)} ${r2(c.y)} ${m[5]}]${m[6]}`;
}

/** The spot a crowd id was moved to (`crowd-ml-s2` is 2, `crowd-ml` is 0); null for an id that is not a crowd-ml one. */
export function crowdSpotOfCrowdId(crowdId: string | undefined): number | null {
  if (crowdId === CROWD_SPOT_CROWD_ID) return 0;
  const m = crowdId === undefined ? null : new RegExp(`^${CROWD_SPOT_CROWD_ID}-s(\\d+)$`).exec(crowdId);
  return m ? Number(m[1]) : null;
}

/**
 * `s` at crowd spot `spot`. Spot 0 returns `s` itself (the committed scenario, byte for byte). A scenario that is not a crowd-ml one is returned unchanged for spot 0 and
 * is a thrown error for any other spot only when it HAS a crowd of its own (the indoor Excavations crowd has one place); a scenario without a crowd is returned as is.
 */
export function applyCrowdSpot(s: PerfScenario, spot: number): PerfScenario {
  if (!Number.isInteger(spot) || spot < 0 || spot >= CROWD_SPOTS.length) throw new Error(`crowd spot ${spot}: must be an integer 0..${CROWD_SPOTS.length - 1}`);
  if (spot === 0) return s;
  const id = s.population.crowdId;
  if (id === undefined) return s;
  if (id !== CROWD_SPOT_CROWD_ID) throw new Error(`CROWD_SPOT=${spot}: scenario ${s.name} (crowdId ${id}) has no alternative spots; only the ${CROWD_SPOT_CROWD_ID} (Marae plateau) crowd does`);
  const from = worldOf(CROWD_SPOTS[0]!), to = worldOf(CROWD_SPOTS[spot]!);
  const dx = to.wx - from.wx, dz = to.wz - from.wz;
  const pop = s.population;
  return {
    ...s,
    teleport: shiftTeleloc(s.teleport, dx, dz),
    population: {
      ...pop,
      crowdId: `${id}-s${spot}`,
      ...(pop.spawn === undefined ? {} : { spawn: pop.spawn.map((e) => ({ ...e, ...(e.stands === undefined ? {} : { stands: e.stands.map((st) => ({ ...st, teleloc: shiftTeleloc(st.teleloc, dx, dz) })) }) })) }),
    },
  };
}
