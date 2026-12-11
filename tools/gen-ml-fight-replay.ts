/**
 * gen-ml-fight-replay: the `ml-fight-replay` scenario, from ONE place, so it cannot drift from the capture it replays.
 *
 * WHAT IT IS. `ml-fight` is the owner's stage capture (a 49-creature fight at Marae Lassel, realm 1, landblock 0x15B3, at dusk); it has the pose, the pins and the
 * COUNT of each wcid within 60 m, and no positions and nothing on a local server. `ml-fight-replay` stands the same pack around the same spot on the LOCAL server
 * through the crowd tooling's own path (population.spawn `stands`, realm, prep, crowdId ledger, stationarity gate): same 7 wcids, same counts, realm 1, same time of
 * day and camera. Everything the capture knows is COPIED from perf-lab/scenarios/ml-fight.json at generation time (teleport, heading, pitch,
 * cameraDistance, preset, tier, pins, measure, population.expect), so the replay cannot disagree with it. What the capture does not know is made up here, and
 * the file says so.
 *
 * THE LAYOUT (deterministic: no random draw, one fixed formula; the owner's screenshot showed roughly 30-35 of the 49 within about 15 m of the player and the rest
 * scattered out to 60 m):
 *   - 34 creatures NEAR (spot 3.5-15 m from the player) and 15 FAR (20-55 m). Each wcid's share of the near band is its count * 34 / 49 by largest remainder (ties to
 *     the lower wcid), so every wcid is spread over both bands (nearBandCounts).
 *   - Creatures are placed greedily, biggest body first (then wcid, then index), near band before far. The n-th candidate of a band is the n-th point of the R2
 *     low-discrepancy sequence (alpha 0.7548776662466927 / 0.5698402909980532): bearing = 360 * u, distance = sqrt(rMin^2 + v * (rMax^2 - rMin^2)) (uniform by area).
 *     The first candidate that passes every check is taken (candidateAt, placeAll).
 *   - Checks: inside landblock 0x15B3 (stand and spot 1-191 m), spot clear of the player by body radius + 1.5 m, spot clear of every earlier spot by both body radii
 *     + 1 m, and no earlier spot within body radius + 1 m of the new stand and no earlier stand within the new body radius + 1 m of the new spot (the character
 *     is teleported onto every stand point in turn and must not land inside a creature already standing).
 *   - Body radius: the spawncheck's own step 3 ("AdjustPosition tests origin + sphere centre"), the sphere centre's height above the origin, which for a body resting
 *     on the ground is its sphere radius (BODY_RADIUS_M; measured per wcid at the capture's position, see the notes file).
 *   - The creature is created from OUTSIDE its spot, as the crowd-ml ring is: `@createliveops` puts it 5 m ahead of the character (crowd-spawn SPAWN_FRONT_M), so the
 *     stand is the spot 5 m further from the player, facing the player (heading = bearing + 180). If that stand would leave the landblock the stand goes on the
 *     player's side instead (5 m nearer, heading = bearing). Positions are rounded to 0.01 m and the heading to 0.1 degree BEFORE the spot is derived, so the spot is
 *     exactly where planSpawns puts it.
 *   - Heights: the ground of 0x15B3 (tools/lib/ml-fight-terrain.ts, ported from ACE.Content.Tools SurfaceTerrain) plus 0.005, the `surfacecatalog --at` convention.
 *
 * The spawn entries are one per wcid in ascending order (the order the capture's expect lists them), each with its stands in placement order.
 *
 * It also makes the COMBAT variant `ml-fight-replay-combat` from the same placement (buildMlFightReplayCombat): same spots, pins and crowd ledger, the pack fights.
 *
 * THE x2 VARIANT (`ml-fight-replay-x2`, `ml-fight-replay-x2-combat`): a SYNTHETIC doubling, not a capture, for a world-event-scale crowd (98 creatures in frame). Counts are the capture's
 * x2 per wcid, 68 near and 30 far, placed by the same formula and rules. The x1 near band (3.5-15 m) cannot hold 68 bodies (placeAll fails on the 1002846 spots; 16 m fails too), so the
 * x2 near band is 3.5-17 m (the smallest whole-metre step that places all 98); the far band stays 20-55 m. Its own crowdId (ml-fight-replay-x2), shared by both x2 files. The x2 spots
 * are NOT spawnchecked (perf-lab/ml-fight-replay-spawncheck.json is x1 only): the first live run is the check.
 *
 * THE DENSITY REALMS (`ml-density-0` ... `ml-density-120`, tools only, LOCAL env): instead of spawning a crowd live (about 10 s per creature), a local ace_world holds thirteen pre-populated realms (100 = the control with no extras),
 * 101 = 10 extra creatures at the fight spot, 102 = 20, ... 112 = 120 (realm = 100 + N / 10). ONE layout: its first 100 creatures (the capture's counts scaled to 100 by largest remainder, ties to the
 * lower wcid; 69 near in 3.5-17 m, 31 far in 20-55 m: the x2 bands, which place all 100) is ordered once (densityOrder) and density N is its FIRST N creatures, so every step is a superset
 * of the one below it. THE ORDER: each wcid's creatures are interleaved by the key (j + 0.5) / count of that wcid (so a prefix holds each wcid in proportion to its share, within one
 * creature), ties to the lower wcid; within a wcid the near and far creatures are interleaved by the same rule, near first on a tie, so every prefix spreads near and far. The scenario files
 * carry no population.spawn: the creatures are world content, listed under population.fixed (planned spots) so the stationarity gate can find them. `--density-sql` writes the local ace_world rows.
 *
 * Usage:  npx tsx tools/gen-ml-fight-replay.ts                 write perf-lab/scenarios/ml-fight-replay.json and ml-fight-replay-combat.json (and the two x2 files)
 *         npx tsx tools/gen-ml-fight-replay.ts --density-dup-sql [out.sql]   duplicate density-100 realms 113-115 (own guids 0x715B33C8-0x715B34F3; deletes and rebuilds ONLY 113-115)
 *         npx tsx tools/gen-ml-fight-replay.ts --density-sql [out.sql] [--guid-base 0x...] [--guid-dir up|down] [--guid-scope per-realm|shared]   (default guids 0x715B37FF counting down; default out: verification/density/ml-density-realms.sql, gitignored)
 *         npx tsx tools/gen-ml-fight-replay.ts --density-spawncheck [same guid flags]   one TSV row per extra creature (realm, guid, wcid, setup, scale, state, cell, x, y, z, heading)
 *         npx tsx tools/gen-ml-fight-replay.ts --check         exit 1 when any of the four committed files differs from what the generator makes
 *         npx tsx tools/gen-ml-fight-replay.ts --probes        print one TSV row per spot: the arguments of the spawncheck that verifies it (see perf-lab/ml-fight-replay-notes.md)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CROWD_PREP, CROWD_REALM } from './gen-crowd-scenarios.ts';
import { COMBAT_CHAT_RULE_TEXT, COMBAT_ENGAGE_M, COMBAT_MIN_ENGAGED, COMBAT_PREP } from './lib/combat-gate.ts';
import { groundZ, ML_LANDBLOCK, outdoorCell } from './lib/ml-fight-terrain.ts';
import { SCENARIO_DIR, loadScenario, parseScenario, parseTeleport, quatForCompass, serializeScenario, telelocFor, type PerfScenario, type SpawnEntry } from './lib/perf-scenario.ts';

export const REPLAY_NAME = 'ml-fight-replay';
export const CAPTURE_NAME = 'ml-fight';
/** The combat variant: the SAME places, pins, crowdId (so one ledger) and 49 creatures, but the pack fights the character (population.combat, tools/lib/combat-gate.ts). */
export const COMBAT_NAME = 'ml-fight-replay-combat';
/**
 * How long goto waits after the spawn and the fight start before the pins settle and the first slice, ms. The fight starts (`@attackable on`) AFTER the spawn step; the near band (3.5-15 m)
 * engages within seconds, the far band (20-55 m) only arrives once it has noticed the character. 55 m at a creature run speed of 2 m/s is 27.5 s, so 30 s covers the slowest plausible
 * arrival; real run speeds are higher, so this is an upper bound on the wait, not a measured arrival time. [?] the creatures' run speed was not read from the server (no live run in the
 * build that wrote this): the first live run reads the engaged counts in ablate.json (`combat.engaged` per slice) and shortens or lengthens this.
 */
export const COMBAT_SETTLE_MS = 30_000;
/** The replay's own ledger (~/perf-lab/crowd/ml-fight-replay.json): it shares nothing with the crowd-ml / crowd-exc matrix. */
export const REPLAY_CROWD_ID = 'ml-fight-replay';
/** The doubled variant (synthetic, NOT a capture): every wcid's count of the capture x2 (98 creatures), a world-event-scale crowd. Its own ledger, shared by its standing and combat files. */
export const X2_NAME = 'ml-fight-replay-x2';
export const X2_COMBAT_NAME = 'ml-fight-replay-x2-combat';
export const X2_CROWD_ID = 'ml-fight-replay-x2';
/** Creatures in the near band (spot 3.5-15 m from the player); the rest of the capture's count is the far band (20-55 m). */
export const NEAR_COUNT = 34;
export const NEAR_BAND_M: readonly [number, number] = [3.5, 15];
export const FAR_BAND_M: readonly [number, number] = [20, 55];

/** One layout of the pack: the multiplier of the capture's counts, the near-band size and the two bands. */
export interface ReplayLayout { name: string; combatName: string; crowdId: string; synthetic: boolean; mult: number; nearCount: number; nearBand: readonly [number, number]; farBand: readonly [number, number] }
/** x1: the capture's own counts, byte-identical to the files committed before the x2 variant existed. */
export const LAYOUT_X1: ReplayLayout = { name: REPLAY_NAME, combatName: COMBAT_NAME, crowdId: REPLAY_CROWD_ID, synthetic: false, mult: 1, nearCount: NEAR_COUNT, nearBand: NEAR_BAND_M, farBand: FAR_BAND_M };
/** x2: counts x2, near count 2 x NEAR_COUNT (68). The x1 bands do not hold 68: the near band's outer radius is 17 m (16 m fails too, 17 is the smallest whole-metre step that places all 98), the far band is unchanged. */
export const X2_NEAR_BAND_M: readonly [number, number] = [3.5, 17];
export const X2_FAR_BAND_M: readonly [number, number] = [20, 55];
export const LAYOUT_X2: ReplayLayout = { name: X2_NAME, combatName: X2_COMBAT_NAME, crowdId: X2_CROWD_ID, synthetic: true, mult: 2, nearCount: 2 * NEAR_COUNT, nearBand: X2_NEAR_BAND_M, farBand: X2_FAR_BAND_M };
/** How far ahead of the character `@createliveops` puts a creature (crowd-spawn SPAWN_FRONT_M; repeated here so the generator needs no import of the live tooling). */
export const FRONT_M = 5;
const R2_A1 = 0.7548776662466927;
const R2_A2 = 0.5698402909980532;
const MAX_CANDIDATES = 20_000;
const EDGE_M = 1;
const SPOT_GAP_M = 1;
const PLAYER_GAP_M = 1.5;
/** Fixed text, never a clock: regenerating must give the same bytes. */
const SOURCE = { capturedFrom: 'local' as const, buildId: 'gen-ml-fight-replay', at: '2026-12-08T00:00:00.000Z' };

/** What the server needs to make a spot: the creature's Setup, scale and PhysicsState (PropertyInt 93), from the local ace_world weenie rows [obs, 2026-12-07]. */
export interface CreatureFacts { name: string; setup: number; scale: number; state: number; bodyRadiusM: number }
/**
 * The seven wcids of the capture. `setup` is PropertyDataId 1, `scale` PropertyFloat 39 (DefaultScale), `state` PropertyInt 93 (Siberite Fragment 3080 = ReportCollisions |
 * Gravity | LightingOn, the rest 1032 = ReportCollisions | Gravity). `bodyRadiusM` is the spawncheck step-3 sphere centre height above the origin, measured by
 * `cells --spawncheck ... --creature` at the capture's position (origin z 20.29): 20.848, 22.019, 21.772, 20.917, 21.583, 20.681, 21.195 less 20.29.
 */
export const CREATURES: Readonly<Record<number, CreatureFacts>> = {
  1002840: { name: 'Drumtaken Littoral Siraluun', setup: 0x02000a43, scale: 1.1, state: 1032, bodyRadiusM: 0.56 },
  1002842: { name: 'Drumtaken Carenzi Trampler', setup: 0x02000a95, scale: 7, state: 1032, bodyRadiusM: 1.73 },
  1002843: { name: 'Drumtaken Carenzi Sentry', setup: 0x02000a95, scale: 6, state: 1032, bodyRadiusM: 1.48 },
  1002845: { name: 'Siberite Fragment', setup: 0x020008f9, scale: 1.65, state: 3080, bodyRadiusM: 0.63 },
  1002846: { name: 'Drumtaken Sable Gromnie', setup: 0x02000037, scale: 1.1, state: 1032, bodyRadiusM: 1.29 },
  1003650: { name: 'Drumtaken Lesser Littoral Siraluun', setup: 0x02000a43, scale: 0.77, state: 1032, bodyRadiusM: 0.39 },
  1003652: { name: 'Drumtaken Lesser Sable Gromnie', setup: 0x02000037, scale: 0.77, state: 1032, bodyRadiusM: 0.9 },
};

export interface ReplayPoint {
  wcid: number;
  band: 'near' | 'far';
  /** Placement order (0-based, over all 49). */
  order: number;
  stand: { x: number; y: number; z: number; cell: number; heading: number; teleloc: string };
  spot: { x: number; y: number; z: number; cell: number };
  /** The spot's distance from the player, m. */
  distM: number;
}

const rad = (deg: number): number => (deg * Math.PI) / 180;
const r2 = (v: number): number => Math.round(v * 100) / 100;
const r1 = (v: number): number => Math.round(v * 10) / 10;
const frac = (v: number): number => v - Math.floor(v);

/** The n-th point of the R2 sequence: two values in [0, 1). */
export function r2Point(n: number): [number, number] { return [frac(0.5 + n * R2_A1), frac(0.5 + n * R2_A2)]; }

/** The near-band share of each wcid: count * NEAR_COUNT / total by largest remainder, ties to the lower wcid. Sums to NEAR_COUNT. */
export function nearBandCounts(byWcid: Readonly<Record<string, number>>, nearTotal: number = NEAR_COUNT): Record<number, number> {
  const entries = Object.entries(byWcid).map(([w, c]) => ({ wcid: Number(w), c })).sort((a, b) => a.wcid - b.wcid);
  const total = entries.reduce((n, e) => n + e.c, 0);
  const share = entries.map((e) => ({ ...e, exact: (e.c * nearTotal) / total }));
  const out: Record<number, number> = {};
  let used = 0;
  for (const s of share) { out[s.wcid] = Math.floor(s.exact); used += out[s.wcid]; }
  const byRemainder = [...share].sort((a, b) => (b.exact - Math.floor(b.exact)) - (a.exact - Math.floor(a.exact)) || a.wcid - b.wcid);
  for (let i = 0; used < nearTotal; i++, used++) out[byRemainder[i % byRemainder.length].wcid]++;
  return out;
}

interface Candidate { stand: ReplayPoint['stand']; spot: ReplayPoint['spot']; distM: number }

/** The candidate for sequence number n in a band: its spot and the stand the character creates it from (outward first, the player's side when outward leaves the landblock). Null when neither stands inside the landblock or the spot leaves the band after rounding. */
export function candidateAt(n: number, band: readonly [number, number], player: { x: number; y: number }): Candidate | null {
  const [u, v] = r2Point(n);
  const bearing = 360 * u;
  const dist = Math.sqrt(band[0] * band[0] + v * (band[1] * band[1] - band[0] * band[0]));
  const sx = player.x + dist * Math.sin(rad(bearing)), sy = player.y + dist * Math.cos(rad(bearing));
  const inside = (x: number, y: number): boolean => x >= EDGE_M && x <= 192 - EDGE_M && y >= EDGE_M && y <= 192 - EDGE_M;
  for (const outward of [true, false]) {
    const sign = outward ? 1 : -1;
    const stx = r2(sx + sign * FRONT_M * Math.sin(rad(bearing))), sty = r2(sy + sign * FRONT_M * Math.cos(rad(bearing)));
    const heading = r1((bearing + (outward ? 180 : 0)) % 360);
    // The spot as the spawn step derives it: the ROUNDED stand plus FRONT_M along the ROUNDED heading.
    const px = r2(stx + FRONT_M * Math.sin(rad(heading))), py = r2(sty + FRONT_M * Math.cos(rad(heading)));
    if (!inside(stx, sty) || !inside(px, py)) continue;
    const d = Math.hypot(px - player.x, py - player.y);
    if (d < band[0] || d > band[1]) continue;
    const stz = groundZ(stx, sty) + 0.005, spz = groundZ(px, py) + 0.005;
    return {
      stand: { x: stx, y: sty, z: r2(stz), cell: outdoorCell(stx, sty), heading, teleloc: telelocFor(outdoorCell(stx, sty), stx, sty, stz, heading) },
      spot: { x: px, y: py, z: r2(spz), cell: outdoorCell(px, py) },
      distM: d,
    };
  }
  return null;
}

/** Whether `c` (a creature of body radius `rM`) can stand with every point already placed. */
function fits(c: Candidate, rM: number, placed: readonly { c: Candidate; rM: number }[], player: { x: number; y: number }): boolean {
  if (Math.hypot(c.spot.x - player.x, c.spot.y - player.y) < rM + PLAYER_GAP_M) return false;
  for (const q of placed) {
    if (Math.hypot(c.spot.x - q.c.spot.x, c.spot.y - q.c.spot.y) < rM + q.rM + SPOT_GAP_M) return false;
    if (Math.hypot(c.stand.x - q.c.spot.x, c.stand.y - q.c.spot.y) < q.rM + SPOT_GAP_M) return false;
    if (Math.hypot(q.c.stand.x - c.spot.x, q.c.stand.y - c.spot.y) < rM + SPOT_GAP_M) return false;
  }
  return true;
}

/** The greedy placer's carried state: what is standing and how far each band's R2 sequence has run (so a later block continues the sequence instead of restarting it). */
export interface PlaceState { placed: { c: Candidate; rM: number }[]; counter: { near: number; far: number } }

/** Place the creatures of `byWcid` (near-band share per `near`) on top of `state`, mutating it; returns the new points, numbered from `firstOrder`. Pure apart from `state`. */
function placeBlock(byWcid: Readonly<Record<string, number>>, near: Readonly<Record<number, number>>, player: { x: number; y: number }, layout: ReplayLayout, state: PlaceState, firstOrder: number): ReplayPoint[] {
  const slots: { wcid: number; band: 'near' | 'far'; index: number }[] = [];
  for (const [w, count] of Object.entries(byWcid)) {
    const wcid = Number(w);
    if (!CREATURES[wcid]) throw new Error(`gen-ml-fight-replay: no creature facts for wcid ${wcid} (add it to CREATURES with its Setup, scale, state and spawncheck body radius)`);
    for (let i = 0; i < count; i++) slots.push({ wcid, band: i < (near[wcid] ?? 0) ? 'near' : 'far', index: i });
  }
  const order = (a: (typeof slots)[number], b: (typeof slots)[number]): number => CREATURES[b.wcid].bodyRadiusM - CREATURES[a.wcid].bodyRadiusM || a.wcid - b.wcid || a.index - b.index;
  const queue = [...slots.filter((s) => s.band === 'near').sort(order), ...slots.filter((s) => s.band === 'far').sort(order)];
  const out: ReplayPoint[] = [];
  for (const s of queue) {
    const rM = CREATURES[s.wcid].bodyRadiusM;
    const band = s.band === 'near' ? layout.nearBand : layout.farBand;
    let taken: Candidate | null = null;
    for (let tries = 0; tries < MAX_CANDIDATES && !taken; tries++) {
      const c = candidateAt(state.counter[s.band]++, band, player);
      if (c && fits(c, rM, state.placed, player)) taken = c;
    }
    if (!taken) throw new Error(`gen-ml-fight-replay: no spot for wcid ${s.wcid} (${s.band} band) in ${MAX_CANDIDATES} candidates`);
    state.placed.push({ c: taken, rM });
    out.push({ wcid: s.wcid, band: s.band, order: firstOrder + out.length, stand: taken.stand, spot: taken.spot, distM: taken.distM });
  }
  return out;
}

/** Every creature of the replay in placement order (biggest body first, near band before far), each with its stand and spot. Pure and deterministic. */
export function placeAll(byWcid: Readonly<Record<string, number>>, player: { x: number; y: number }, layout: ReplayLayout = LAYOUT_X1): ReplayPoint[] {
  return placeBlock(byWcid, nearBandCounts(byWcid, layout.nearCount), player, layout, { placed: [], counter: { near: 0, far: 0 } }, 0);
}

/** `placeAll` for the first block, then a second block placed AFTER it on the same state (the first block's points are exactly what `placeAll(first)` returns). */
export function placeAppended(first: Readonly<Record<string, number>>, firstLayout: ReplayLayout, extra: Readonly<Record<string, number>>, extraNear: number, player: { x: number; y: number }, layout: ReplayLayout): { first: ReplayPoint[]; extra: ReplayPoint[] } {
  const state: PlaceState = { placed: [], counter: { near: 0, far: 0 } };
  const a = placeBlock(first, nearBandCounts(first, firstLayout.nearCount), player, firstLayout, state, 0);
  const b = placeBlock(extra, nearBandCounts(extra, extraNear), player, layout, state, a.length);
  return { first: a, extra: b };
}

/** The spawn list: one entry per wcid (ascending), each with its stands in placement order. */
export function spawnEntries(points: readonly ReplayPoint[]): SpawnEntry[] {
  const wcids = [...new Set(points.map((p) => p.wcid))].sort((a, b) => a - b);
  return wcids.map((wcid) => ({ wcid, stands: points.filter((p) => p.wcid === wcid).map((p) => ({ teleloc: p.stand.teleloc, heading: p.stand.heading })) }));
}

/** Appended to both x2 notes: the x1 and x2 ledgers are disjoint, so a pack left standing by one family is invisible to the other's gates. */
const COEXIST_WARNING = ` x1 and x2 have SEPARATE ledgers and neither sees the other's pack: run perf-crowd-restore --crowd ml-fight-replay --restore (or --crowd ml-fight-replay-x2 --restore) before switching between them, else the scene holds both packs and no gate notices.`;

/** The replay scenario, built from the committed capture in `dir` (x1 by default; `layout` LAYOUT_X2 makes the synthetic doubling). */
export function buildMlFightReplay(dir = SCENARIO_DIR, layout: ReplayLayout = LAYOUT_X1): PerfScenario {
  const cap = loadScenario(CAPTURE_NAME, dir);
  const t = parseTeleport(cap.teleport);
  if (t.cell >>> 16 !== ML_LANDBLOCK) throw new Error(`gen-ml-fight-replay: the capture is in landblock 0x${(t.cell >>> 16).toString(16)}, but the terrain table is for 0x${ML_LANDBLOCK.toString(16)}`);
  if (!cap.population.expect) throw new Error('gen-ml-fight-replay: the capture has no population.expect to replay');
  const expect = cap.population.expect;
  const byWcid = Object.fromEntries(Object.entries(expect.byWcid).map(([w, c]) => [w, c * layout.mult]));
  const points = placeAll(byWcid, { x: t.x, y: t.y }, layout);
  const near = points.filter((p) => p.band === 'near').length;
  const bandText = (b: readonly [number, number]): string => `${b[0]}-${b[1]} m`;
  const notes = layout.synthetic
    ? `SYNTHETIC DOUBLING of the ml-fight capture, NOT a capture: the same 7 wcids at 2x the capture's counts (${points.length} creatures), standing on the LOCAL server (realm 1, landblock 0x15B3) around the capture's spot, to price a world-event-scale crowd (about 100 creatures in frame). ${near} within ${bandText(layout.nearBand)} of the player and ${points.length - near} at ${bandText(layout.farBand)}: the near band's outer radius is 17 m instead of ${NEAR_BAND_M[1]} m because the x1 band cannot hold ${layout.nearCount} bodies (16 m fails, 17 m places all ${points.length}); the far band is unchanged. Generated by tools/gen-ml-fight-replay.ts (do not edit by hand) by the same fixed formula as ${REPLAY_NAME}; every other field (teleport, heading, camera, pins, measure) is copied from perf-lab/scenarios/ml-fight.json. population.expect is the capture's counts x2 with the capture's radius and tolerance. These spots are NOT spawnchecked (the spawncheck evidence covers ${REPLAY_NAME} only): the first live run is the check. The pack stands still (prep @attackable off). Natural generator creatures of the same wcids can add extras within 60 m that the crowdId ledger does not count, so do not run it with --settle-population. The crowd has its own ledger (crowdId ${X2_CROWD_ID}), shared with ${X2_COMBAT_NAME}; it is in sets.json as captures only.${COEXIST_WARNING}`
    : `Replay of the ml-fight capture on the LOCAL server (realm 1, landblock 0x15B3): ${points.length} creatures of ${Object.keys(expect.byWcid).length} wcids, the capture's counts, ${near} within 3.5-15 m of the player and ${points.length - near} at 20-55 m. Generated by tools/gen-ml-fight-replay.ts (do not edit by hand): everything the capture knows (teleport, heading, camera, pins, measure, population.expect) is copied from perf-lab/scenarios/ml-fight.json; the POSITIONS are invented (the capture has counts only) by a fixed formula, see the generator header and perf-lab/ml-fight-replay-notes.md, which also holds the spawncheck evidence. The pack stands still: prep @attackable off makes monsters ignore the character, so this is a standing pack, not an animated fight (no attack animations, spell effects or hit particles). Natural generator creatures of the same wcids (landblock_instance_realm generator 1002922, 17 in the block) can add a few extras within 60 m that the crowdId ledger does not count, so population.expect can overshoot by that many; do not run it with --settle-population. The crowd has its own ledger (crowdId ${REPLAY_CROWD_ID}); it is in sets.json as captures only.`;
  return {
    schema: 1, name: layout.name,
    teleport: cap.teleport, realm: CROWD_REALM, prep: [...CROWD_PREP],
    heading: cap.heading, pitch: cap.pitch, cameraDistance: cap.cameraDistance, preset: cap.preset, tier: { ...cap.tier }, pins: { ...cap.pins },
    population: {
      mode: 'live', crowdId: layout.crowdId, spawn: spawnEntries(points),
      expect: { radiusM: expect.radiusM, byWcid, tolerancePct: expect.tolerancePct },
    },
    measure: { ...cap.measure }, source: { ...SOURCE },
    notes,
  };
}

/**
 * The combat variant of the replay, derived from the replay itself so the positions, wcids, pins, camera and crowd ledger are shared by construction. It differs in exactly these
 * fields: name, prep (COMBAT_PREP: `@attackable off` for the spawn, `@god` for survival), population.combat (the fight starts after the spawn with `@attackable on`, and the
 * stationarity refusal is replaced by the combat gate), measure.settleMs (COMBAT_SETTLE_MS) and the notes.
 */
export function buildMlFightReplayCombat(dir = SCENARIO_DIR, layout: ReplayLayout = LAYOUT_X1): PerfScenario {
  const base = buildMlFightReplay(dir, layout);
  const baseName = layout.name;
  const combatName = layout.combatName;
  const near = base.population.spawn!.reduce((n, e) => n + (e.stands?.length ?? 0), 0);
  return {
    ...base, name: combatName, prep: [...COMBAT_PREP],
    population: { ...base.population, combat: true },
    measure: { ...base.measure, settleMs: Math.max(base.measure.settleMs, COMBAT_SETTLE_MS) },
    notes: `${layout.synthetic ? 'SYNTHETIC DOUBLING of the capture, not a capture, and its spots are NOT spawnchecked (the first live run is the check). ' : ''}The ${baseName} crowd (same ${near} creatures at the same spots, same realm, pins, camera and crowdId ledger, so the two cannot both be standing at once) but the pack FIGHTS the character for the whole measurement. Generated by tools/gen-ml-fight-replay.ts (do not edit by hand). prep: @attackable off (the pack is created standing, as for the replay) and @god (survival: level 999, vitals about 94k, defence skills far above a monster's attack skill, so the character survives without acting; the swings mostly read as evades, not damage). After the spawn step goto sends @attackable on and the fight starts; settleMs ${COMBAT_SETTLE_MS} covers the far band's arrival. population.combat replaces perf-ablate's stationarity refusal with the combat gate (creatures within melee range in every slice, and ${COMBAT_CHAT_RULE_TEXT}). Restore with perf-crowd-restore --crowd ${combatName} --restore (sends @ungod, @attackable on, realm 0). A combat number is NOT comparable with the standing replay: see perf-lab/ml-fight-replay-notes.md.${layout.synthetic ? COEXIST_WARNING : ''}`,
  };
}

/** The canonical file text of the combat variant (validated by parsing it back). */
export function mlFightReplayCombatFile(dir = SCENARIO_DIR, layout: ReplayLayout = LAYOUT_X1): string {
  const s = buildMlFightReplayCombat(dir, layout);
  const text = serializeScenario(s);
  parseScenario(text, `${s.name} (generated)`);
  return text;
}

/** The canonical file text (validated by parsing it back). */
export function mlFightReplayFile(dir = SCENARIO_DIR, layout: ReplayLayout = LAYOUT_X1): string {
  const s = buildMlFightReplay(dir, layout);
  const text = serializeScenario(s);
  parseScenario(text, `${s.name} (generated)`);
  return text;
}

/** One spawncheck per spot: wcid, setup, scale, state, spot cell, spot x/y/z (landblock-local) and the stand's teleloc, for the notes' probe loop. */
export function probeRows(points: readonly ReplayPoint[]): string[] {
  return points.map((p) => {
    const c = CREATURES[p.wcid];
    return [p.order, p.wcid, `0x${c.setup.toString(16).toUpperCase().padStart(8, '0')}`, c.scale, c.state, `0x${p.spot.cell.toString(16).toUpperCase()}`, p.spot.x, p.spot.y, p.spot.z, p.band, p.stand.teleloc].join('\t');
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The density realms: one 120-creature layout (a frozen first 100, then 20 appended), density N = its first N creatures, as scenario files and as ace_world rows.

/** The first 100 placements (densities 0-100) are frozen; 110 and 120 APPEND DENSITY_EXTRA more after them. */
export const DENSITY_BASE_TOTAL = 100;
export const DENSITY_EXTRA = 20;
export const DENSITY_TOTAL = DENSITY_BASE_TOTAL + DENSITY_EXTRA;
/** The densities, creatures per realm: 10, 20, ... 120 (110 and 120 append 20 placements after the frozen first 100). */
export const DENSITY_STEPS: readonly number[] = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120];
/** The control density 0 (realm 100, no extra creatures: the baseline of the natural generator creatures every realm copy carries) and the twelve steps. */
export const DENSITY_ALL: readonly number[] = [0, ...DENSITY_STEPS];
/** Realm of density N: 100 + N / 10 (100 = control ... 112). */
export const densityRealm = (n: number): number => 100 + n / 10;
export const densityName = (n: number): string => `ml-density-${n}`;
/** The FIRST prep command of every density scenario: the server only learns new realms after `@reload-realms` (harmless when repeated; goto sends prep before the realm switch). */
export const DENSITY_RELOAD_PREP = '@reload-realms';
/** The appended block's near band: the first 100 fill 3.5-17 m, so its 14 near creatures cannot fit there (17, 18 and 19 m fail; 20 m is the smallest whole-metre outer radius that places all 20: they land at 19.4-19.9 m, the free ring at the band edge). The far band is unchanged. */
export const DENSITY_EXTRA_NEAR_BAND_M: readonly [number, number] = [3.5, 20];
/** Creatures of the first 100 in the near band: the capture's 34 of 49, scaled and rounded (69). The appended 20 hold round(34 * 120 / 49) - 69 = 14 near. */
export const DENSITY_NEAR_COUNT = Math.round((NEAR_COUNT * DENSITY_BASE_TOTAL) / 49);
/** The layout of the first 100: x2's bands (3.5-17 m near, 20-55 m far; the smallest whole-metre near step that places all 100, same as x2). */
export const LAYOUT_DENSITY: ReplayLayout = { name: 'ml-density-100', combatName: '', crowdId: '', synthetic: true, mult: 1, nearCount: DENSITY_NEAR_COUNT, nearBand: X2_NEAR_BAND_M, farBand: X2_FAR_BAND_M };

/** The capture's counts scaled to `total` by largest remainder (ties to the lower wcid): the same rule as nearBandCounts, which is that function with a different total. */
export function scaledByWcid(byWcid: Readonly<Record<string, number>>, total: number = DENSITY_BASE_TOTAL): Record<string, number> {
  const n = nearBandCounts(byWcid, total);
  return Object.fromEntries(Object.keys(byWcid).map((w) => [w, n[Number(w)]]).sort((a, b) => Number(a[0]) - Number(b[0])));
}

/**
 * The creatures of one block in density order (see the header): density N is `densityOrder(points).slice(0, N)`. Pure. A wcid's j-th creature is keyed (j + 0.5) / count; inside a wcid the
 * near creatures (keyed (k + 0.5) / nearCount) and the far ones (keyed (k + 0.5) / farCount) are merged by key, near first on a tie, each band in placement order.
 */
export function densityOrder(points: readonly ReplayPoint[]): ReplayPoint[] {
  const keyed: { p: ReplayPoint; key: number }[] = [];
  for (const wcid of [...new Set(points.map((p) => p.wcid))]) {
    const mine = points.filter((p) => p.wcid === wcid).sort((a, b) => a.order - b.order);
    const near = mine.filter((p) => p.band === 'near'), far = mine.filter((p) => p.band === 'far');
    const merged = [
      ...near.map((p, k) => ({ p, k: (k + 0.5) / near.length, far: 0 })),
      ...far.map((p, k) => ({ p, k: (k + 0.5) / far.length, far: 1 })),
    ].sort((a, b) => a.k - b.k || a.far - b.far);
    merged.forEach((m, j) => keyed.push({ p: m.p, key: (j + 0.5) / mine.length }));
  }
  return keyed.sort((a, b) => a.key - b.key || a.p.wcid - b.p.wcid || a.p.order - b.p.order).map((k) => k.p);
}

/**
 * The 120 creatures of the density layout in density order, from the committed capture in `dir`: the FIRST 100 are the frozen block of densities 0-100 (placed and ordered exactly as before
 * 110 and 120 existed), then 20 APPENDED creatures (the capture's counts scaled to 120 by largest remainder, less the first block; placed on top of the first block by continuing the same greedy
 * placer, near band share round(34 * 120 / 49) - 69 = 14, near band widened to DENSITY_EXTRA_NEAR_BAND_M), ordered among themselves by the same key rule. Density 110 = the first 100 + the first 10 appended; 120 = all of them.
 * `byWcid` is the first block's table (as before), `byWcid120` the 120 table.
 */
export function densityPoints(dir = SCENARIO_DIR): { points: ReplayPoint[]; byWcid: Record<string, number>; byWcid120: Record<string, number>; player: { x: number; y: number } } {
  const cap = loadScenario(CAPTURE_NAME, dir);
  const t = parseTeleport(cap.teleport);
  if (t.cell >>> 16 !== ML_LANDBLOCK) throw new Error(`gen-ml-fight-replay: the capture is in landblock 0x${(t.cell >>> 16).toString(16)}, but the terrain table is for 0x${ML_LANDBLOCK.toString(16)}`);
  const byWcid = scaledByWcid(cap.population.expect!.byWcid, DENSITY_BASE_TOTAL);
  const byWcid120 = scaledByWcid(cap.population.expect!.byWcid, DENSITY_TOTAL);
  const extra = Object.fromEntries(Object.keys(byWcid).map((w) => [w, byWcid120[w] - byWcid[w]]));
  for (const [w, c] of Object.entries(extra)) if (c < 0) throw new Error(`gen-ml-fight-replay: wcid ${w} has fewer creatures at 120 than at 100 (${byWcid120[w]} < ${byWcid[w]}); the appended block cannot be built`);
  const player = { x: t.x, y: t.y };
  const extraNear = Math.round((NEAR_COUNT * DENSITY_TOTAL) / 49) - DENSITY_NEAR_COUNT;
  const placed = placeAppended(byWcid, LAYOUT_DENSITY, extra, extraNear, player, { ...LAYOUT_DENSITY, nearBand: DENSITY_EXTRA_NEAR_BAND_M });
  return { points: [...densityOrder(placed.first), ...densityOrder(placed.extra)], byWcid, byWcid120, player };
}

/** The wcid -> count table of a set of points, keys ascending. */
export function countByWcid(points: readonly { wcid: number }[]): Record<string, number> {
  const out: Record<number, number> = {};
  for (const p of points) out[p.wcid] = (out[p.wcid] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => Number(a) - Number(b)));
}

/** The density-N scenario: every field but the realm, the name, the population and the notes is the x2 scenario's (so the camera, pins, prep and measure cannot disagree with it). */
export function buildDensityScenario(n: number, dir = SCENARIO_DIR): PerfScenario {
  if (!DENSITY_ALL.includes(n)) throw new Error(`gen-ml-fight-replay: density ${n} is not one of ${DENSITY_ALL.join(', ')}`);
  const x2 = buildMlFightReplay(dir, LAYOUT_X2);
  const { points, player } = densityPoints(dir);
  const mine = points.slice(0, n);
  const t = parseTeleport(x2.teleport);
  const wcids = [...new Set(mine.map((p) => p.wcid))].sort((a, b) => a - b);
  const fixed: SpawnEntry[] | undefined = n === 0 ? undefined : wcids.map((wcid) => ({ wcid, offsets: mine.filter((p) => p.wcid === wcid).map((p) => ({ eastM: r2(p.spot.x - player.x), northM: r2(p.spot.y - player.y) })) }));
  const near = mine.filter((p) => p.band === 'near').length;
  // Up to 100 the wording is the original (those files are pinned byte for byte); 110 and 120 say where the appended near creatures stand (19.4-19.9 m, the 20 m near band).
  const nearFirst = mine.slice(0, DENSITY_BASE_TOTAL).filter((p) => p.band === 'near').length;
  const bandsText = n <= DENSITY_BASE_TOTAL
    ? `${near} within ${X2_NEAR_BAND_M[0]}-${X2_NEAR_BAND_M[1]} m of the player, ${n - near} at ${X2_FAR_BAND_M[0]}-${X2_FAR_BAND_M[1]} m`
    : `${near} near: ${nearFirst} within ${X2_NEAR_BAND_M[0]}-${X2_NEAR_BAND_M[1]} m of the player and ${near - nearFirst} appended ones at 19.4-19.9 m (near band widened to ${DENSITY_EXTRA_NEAR_BAND_M[1]} m), ${n - near} far at ${X2_FAR_BAND_M[0]}-${X2_FAR_BAND_M[1]} m`;
  const layoutText = n <= DENSITY_BASE_TOTAL ? '100-creature density layout' : `${DENSITY_TOTAL}-creature density layout (its first ${DENSITY_BASE_TOTAL} are frozen, the other ${DENSITY_EXTRA} are appended)`;
  const expect = x2.population.expect!;
  return {
    ...x2, name: densityName(n), realm: densityRealm(n), prep: [DENSITY_RELOAD_PREP, ...(x2.prep ?? [])],
    population: { mode: 'live', ...(fixed ? { fixed } : {}), expect: { radiusM: expect.radiusM, byWcid: countByWcid(mine), tolerancePct: expect.tolerancePct } },
    notes: n === 0 ? `DENSITY CONTROL REALM ${densityRealm(n)}: the ml-fight spot with NO extra creatures (N=0): the local ace_world's realm-1 copy only, so the natural generator creatures every density realm also carries are measured as the baseline. Generated by tools/gen-ml-fight-replay.ts (do not edit by hand); teleport, heading, camera, preset, tier, pins, prep and measure are the ${X2_NAME} scenario's. population.expect is empty (no extras) but the realm copy carries realm 1's natural generator creatures, so do not run it with --settle-population; there is no population.fixed, so no stationarity gate arms. Restore with perf-crowd-restore --crowd ${densityName(n)} --restore. Needs the density realms in the local ace_world: tools/gen-ml-fight-replay.ts --density-sql. LOCAL server only.` : `DENSITY REALM ${densityRealm(n)}: the ml-fight pack at ${n} creatures (${bandsText}), standing in the LOCAL ace_world as pre-populated world content (landblock_instance_realm, realm ${densityRealm(n)}), so nothing is spawned, ledgered or deleted. Generated by tools/gen-ml-fight-replay.ts (do not edit by hand): the first ${n} of the one ${layoutText}, so each density is a superset of the one below; teleport, heading, camera, preset, tier, pins, prep and measure are the ${X2_NAME} scenario's. population.fixed lists the planned spots (metres east/north of the player); the stationarity gate takes as the crowd the objects of each wcid standing nearest a planned spot within 1 m (a natural creature of the same wcid is not the crowd). Each realm copy also carries realm 1's natural generator creatures of the same wcids within 60 m, which expect does not count, so do not run it with --settle-population. Restore with perf-crowd-restore --crowd ${densityName(n)} --restore (nothing to delete; it sends @attackable on and @telerealm 0). population.expect is this density's counts with the capture's radius and tolerance. Needs the density rows in the local ace_world: tools/gen-ml-fight-replay.ts --density-sql. Run it with realm ${densityRealm(n)} only on the LOCAL server.`,
  };
}

/** The densities that have a combat scenario. N = 0 has none: see buildDensityCombatScenario. */
export const DENSITY_COMBAT_STEPS: readonly number[] = [50, 100, 120];
export const densityCombatName = (n: number): string => `ml-density-${n}-combat`;
/** How near a static creature must be to the character to wake (ACE monster awareness, [rec] about 8 m for these weenies: NOT read from the server, a live run's engaged counts check it). */
export const DENSITY_WAKE_RANGE_M = 8;

/**
 * The combat variant of density N (50, 100 or 120): the density scenario with the pack FIGHTING the character, built like ml-fight-replay-x2-combat. It differs from `ml-density-N` in the name, prep
 * (`@reload-realms` first, then COMBAT_PREP: `@attackable off` for the realm switch and teleport, `@god` for survival), population.combat (the fight starts when goto sends `@attackable on` after the
 * arrival; the combat gate replaces the stationarity refusal), measure.settleMs (COMBAT_SETTLE_MS) and the notes. population.fixed stays: the combat gate keys on it (the members are matched to the
 * planned spots at the start of the run and followed by guid after that, tools/lib/crowd-spawn.ts fixedSnapshotFor), and population.expect's total is the start count it must find.
 * N = 0 has NO combat scenario: its realm holds only the natural generator creatures, which are not planned, so the combat gate (members, engaged within 4 m) has nothing to key on and would
 * refuse every run ("no crowd reading at the start"); the standing ml-density-0 is the creature-free baseline.
 */
export function buildDensityCombatScenario(n: number, dir = SCENARIO_DIR): PerfScenario {
  if (!DENSITY_COMBAT_STEPS.includes(n)) throw new Error(`gen-ml-fight-replay: density ${n} has no combat scenario (${DENSITY_COMBAT_STEPS.join(', ')}; 0 has none: no planned creatures for the combat gate)`);
  const base = buildDensityScenario(n, dir);
  const { points, player } = densityPoints(dir);
  const d = points.slice(0, n).map((p) => Math.hypot(p.spot.x - player.x, p.spot.y - player.y));
  const within = (m: number): number => d.filter((x) => x <= m).length;
  return {
    ...base, name: densityCombatName(n), prep: ['@god', DENSITY_RELOAD_PREP, '@attackable off'], // owner rule: god FIRST, before the reload and any attackable command (the fight's @attackable on is COMBAT_START, sent by goto after the arrival)
    population: { ...base.population, combat: true },
    measure: { ...base.measure, settleMs: Math.max(base.measure.settleMs, COMBAT_SETTLE_MS) },
    notes: `DENSITY COMBAT, realm ${densityRealm(n)}: the ${densityName(n)} pack (${n} pre-populated creatures, world content, nothing spawned) FIGHTING the character for the whole measurement. Generated by tools/gen-ml-fight-replay.ts (do not edit by hand). prep: @god FIRST (the character is never mortal and attackable amid the pack: survival: level 999, vitals about 94k, defence skills far above a monster's attack skill, so the character survives without acting; owner rule), then @reload-realms (the server only learns the density realms after it), then @attackable off (the character arrives unattackable). After the arrival goto sends @attackable on and the fight starts; settleMs ${COMBAT_SETTLE_MS} gives the pack time to arrive. Static creatures wake only when the character is attackable inside their awareness range (about ${DENSITY_WAKE_RANGE_M} m [rec: not read from the server]): ${within(DENSITY_WAKE_RANGE_M)} of the ${n} spots are within ${DENSITY_WAKE_RANGE_M} m of the character, ${within(12)} within 12 m, ${within(COMBAT_ENGAGE_M)} within ${COMBAT_ENGAGE_M} m, and the combat gate needs at least ${COMBAT_MIN_ENGAGED} within ${COMBAT_ENGAGE_M} m at the end of every slice, so it holds only if the woken pack closes in: the first live run reads ablate.json combat.engaged. population.combat replaces perf-ablate's stationarity refusal with the combat gate; population.fixed gives it the planned size (expect total ${n}) and the members (matched to the planned spots at the start, followed by guid afterwards). The realm copy also carries realm 1's natural generator creatures, which fight too and are not counted: do not run it with --settle-population. Restore with perf-crowd-restore --crowd ${densityCombatName(n)} --restore (nothing to delete; it sends @ungod, @attackable on and @telerealm 0). A combat number is NOT comparable with the standing ${densityName(n)}. LOCAL server only.`,
  };
}

/** The canonical file text of the density-N combat scenario (validated by parsing it back). */
export function densityCombatScenarioFile(n: number, dir = SCENARIO_DIR): string {
  const s = buildDensityCombatScenario(n, dir);
  const text = serializeScenario(s);
  parseScenario(text, `${s.name} (generated)`);
  return text;
}

/** The canonical file text of the density-N scenario (validated by parsing it back). */
export function densityScenarioFile(n: number, dir = SCENARIO_DIR): string {
  const s = buildDensityScenario(n, dir);
  const text = serializeScenario(s);
  parseScenario(text, `${s.name} (generated)`);
  return text;
}

export interface DensitySqlOpts {
  /** The guid of creature index 0; later creatures are base + index (up) or base - index (down). Default DENSITY_GUID_BASE, down: slots 0x7FF ... 0x4F4 of landblock prefix 0x715B3000 (780 guids; 0x4F4-0x5D9 verified free locally: no rows in ace_world landblock_instance, landblock_instance_realm or ace_shard biota). */
  guidBase?: number;
  guidDir?: 'up' | 'down';
  /** `per-realm` (default): every row of every realm gets its own guid (780 in all; the PK is (realm_id, guid), so `shared` is also legal). `shared`: creature k has the same guid in every realm that holds it. */
  guidScope?: 'per-realm' | 'shared';
}

/** Realm 100 + i, creature j: guid 0x715B3000 | (0x7FF - (5 i (i - 1) + j)), i.e. base 0x715B37FF counting down (verified free locally by the ACE recon). */
export const DENSITY_GUID_BASE = 0x715b37ff;
/** The landblocks whose realm-1 rows every density realm copies (the Marae Lassel neighbourhood the capture's scene loads). */
export const DENSITY_COPY_LANDBLOCKS: readonly number[] = [0x14b2, 0x14b3, 0x14b4, 0x15b2, 0x15b3, 0x15b4, 0x16b3, 0x16b4];

const hex8 = (v: number): string => `0x${(v >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
const f6 = (v: number): string => (Math.round(v * 1e6) / 1e6 + 0).toFixed(6);

/** The (guid, point) rows of every density realm, in realm then density order. */
export function densityRows(points: readonly ReplayPoint[], player: { x: number; y: number }, o: DensitySqlOpts = {}): { realm: number; guid: number; point: ReplayPoint; cell: number; x: number; y: number; z: number; heading: number }[] {
  const rows: ReturnType<typeof densityRows> = [];
  const sign = (o.guidDir ?? 'down') === 'down' ? -1 : 1;
  const base = o.guidBase ?? DENSITY_GUID_BASE;
  let offset = 0;
  for (const n of DENSITY_STEPS) {
    points.slice(0, n).forEach((point, k) => {
      // The creature faces the player: compass bearing spot -> player, 0.1 degree (the same rounding as the stand headings).
      const heading = r1(((Math.atan2(player.x - point.spot.x, player.y - point.spot.y) * 180) / Math.PI + 360) % 360);
      rows.push({ realm: densityRealm(n), guid: base + sign * ((o.guidScope === 'shared' ? 0 : offset) + k), point, cell: point.spot.cell, x: point.spot.x, y: point.spot.y, z: Math.round((groundZ(point.spot.x, point.spot.y) + 0.005) * 1000) / 1000, heading });
    });
    offset += n;
  }
  return rows;
}

/**
 * The SQL for the LOCAL ace_world (never committed, never for stage or prod): one transaction that deletes realms 100-112 (instance rows first, then the realm rows), inserts the thirteen
 * `realm` rows, copies the realm-1 rows of the neighbourhood landblocks into every one of them, then inserts each density's extra creatures into landblock_instance_realm.
 */
export function densitySql(points: readonly ReplayPoint[], player: { x: number; y: number }, o: DensitySqlOpts = {}): string {
  const base = o.guidBase ?? DENSITY_GUID_BASE;
  if (!Number.isInteger(base) || base < 1 || base > 0xffffffff) throw new Error(`gen-ml-fight-replay: guid base ${base} is not a guid`);
  const rows = densityRows(points, player, o);
  const guids = rows.map((r) => r.guid);
  if (Math.min(...guids) < 1 || Math.max(...guids) > 0xffffffff) throw new Error('gen-ml-fight-replay: the guid band runs out of the 32-bit range (lower the base or flip --guid-dir)');
  const realms = DENSITY_ALL.map(densityRealm);
  const lo = realms[0], hi = realms[realms.length - 1];
  const dir = (o.guidDir ?? 'down') === 'down' ? 'down' : 'up', scope = o.guidScope === 'shared' ? 'shared' : 'per-realm';
  const lines: string[] = [
    `-- ml-density realms ${lo}-${hi}: the ml-fight pack at 10, 20, ... 120 extra creatures (realm 100 = the control, 0 extras), landblock 0x${ML_LANDBLOCK.toString(16).toUpperCase()}. GENERATED by tools/gen-ml-fight-replay.ts --density-sql; do not edit, do not commit.`,
    `-- LOCAL ace_world ONLY: never apply to stage or prod. Idempotent: one transaction that deletes realms ${lo}-${hi} (instance rows, then the realm rows), then rebuilds them.`,
    `-- extra-creature guids: base ${hex8(base)}, ${dir === 'up' ? 'bottom-up' : 'top-down'}, scope ${scope} (${hex8(Math.min(...guids))}-${hex8(Math.max(...guids))}, ${rows.length} rows). The realm-1 copy keeps realm 1's own guids (the PK is (realm_id, guid)).`,
    `START TRANSACTION;`,
    ``,
    `DELETE FROM \`landblock_instance_realm\` WHERE \`realm_id\` BETWEEN ${lo} AND ${hi};`,
    `DELETE FROM \`realm\` WHERE \`id\` BETWEEN ${lo} AND ${hi};`,
    ``,
    `INSERT INTO \`realm\` (\`id\`, \`type\`, \`name\`, \`parent_realm_id\`, \`default_strip_statics\`, \`default_strip_encounters\`) VALUES`,
    ...DENSITY_ALL.map((n, i) => `  ${i === 0 ? ' ' : ','} (${densityRealm(n)}, 1, 'Perf Density ${n}', NULL, b'1', b'1')`),
    `;`,
    ``,
    `-- The realm-1 copy: every density realm holds realm 1's rows of the neighbourhood landblocks (\`landblock\` is a generated column and is never inserted).`,
    `INSERT INTO \`landblock_instance_realm\``,
    `  (\`realm_id\`, \`guid\`, \`weenie_Class_Id\`, \`obj_Cell_Id\`, \`origin_X\`, \`origin_Y\`, \`origin_Z\`, \`angles_W\`, \`angles_X\`, \`angles_Y\`, \`angles_Z\`, \`is_Link_Child\`)`,
    `SELECT r.\`id\`, l.\`guid\`, l.\`weenie_Class_Id\`, l.\`obj_Cell_Id\`, l.\`origin_X\`, l.\`origin_Y\`, l.\`origin_Z\`, l.\`angles_W\`, l.\`angles_X\`, l.\`angles_Y\`, l.\`angles_Z\`, l.\`is_Link_Child\``,
    `FROM \`landblock_instance_realm\` l JOIN \`realm\` r ON r.\`id\` BETWEEN ${lo} AND ${hi}`,
    `WHERE l.\`realm_id\` = 1 AND l.\`landblock\` IN (${DENSITY_COPY_LANDBLOCKS.map((b) => '0x' + b.toString(16).toUpperCase()).join(',')});`,
    ``,
  ];
  for (const n of DENSITY_STEPS) {
    const mine = rows.filter((r) => r.realm === densityRealm(n));
    lines.push(`-- realm ${densityRealm(n)}: ${n} extra creatures`);
    lines.push('INSERT INTO `landblock_instance_realm`', '  (`realm_id`, `guid`, `weenie_Class_Id`, `obj_Cell_Id`, `origin_X`, `origin_Y`, `origin_Z`, `angles_W`, `angles_X`, `angles_Y`, `angles_Z`, `is_Link_Child`)', 'VALUES');
    mine.forEach((r, i) => {
      const q = quatForCompass(r.heading);
      lines.push(`  ${i === 0 ? ' ' : ','} (${r.realm}, ${hex8(r.guid)}, ${r.point.wcid}, ${hex8(r.cell)}, ${f6(r.x)}, ${f6(r.y)}, ${f6(r.z)}, ${f6(q.qw)}, ${f6(q.qx)}, ${f6(q.qy)}, ${f6(q.qz)}, 0) /* ${CREATURES[r.point.wcid].name} */`);
    });
    lines[lines.length - 1] += ';';
    lines.push('');
  }
  lines.push(
    'COMMIT;', '',
    `-- AFTER APPLYING: run \`@reload-realms\` (Developer; every density scenario's first prep command does it) on the server so it reads the new realms and rows.`,
    `-- ENTRY: from realm 0, \`@telerealm <100 + N / 10>\` (the scenario's realm: 100 = control, 101 = 10 extras ... 112 = 120) and then \`@teleloc\` to the scenario's spot; perf-lab goto does both. LEAVE with \`perf-crowd-restore --crowd <scenario> --restore\` (sends @attackable on and @telerealm 0; a density scenario has nothing to delete).`,
    '');
  return lines.join('\n');
}

/** One TSV row per extra creature, mirroring --probes: the arguments of the spawncheck that verifies its Z (realm, guid, wcid, setup, scale, state, spot cell, x, y, z, heading). */
export function densitySpawncheckRows(points: readonly ReplayPoint[], player: { x: number; y: number }, o: DensitySqlOpts = {}): string[] {
  return densityRows(points, player, o).map((r) => {
    const c = CREATURES[r.point.wcid];
    return [r.realm, hex8(r.guid), r.point.wcid, `0x${c.setup.toString(16).toUpperCase().padStart(8, '0')}`, c.scale, c.state, `0x${r.cell.toString(16).toUpperCase()}`, r.x, r.y, r.z, r.heading].join('\t');
  });
}

/**
 * DUPLICATE density-100 realms, for back-to-back combat runs: a combat run kills or scatters the pack, and a realm only gets its creatures back by being reloaded, so runs rotate through
 * realms that hold the same layout instead of waiting. Realm 110 is the original density-100; the duplicates are realms 113, 114, 115 (DENSITY_DUP_FIRST_REALM + i, i < DENSITY_DUP_COUNT): the same
 * first 100 creatures of the one layout, at the same spots, with their own guids. The realm ids and the guid block sit past everything --density-sql writes (realms 100-112, guids
 * 0x715B34F4-0x715B37FF), so applying the duplicates never touches the originals.
 */
export const DENSITY_DUP_N = 100;
export const DENSITY_DUP_FIRST_REALM = 113;
export const DENSITY_DUP_COUNT = 3;
/** Creature j of duplicate i takes guid DENSITY_DUP_GUID_BASE - (i * 100 + j): 0x715B34F3 down to 0x715B33C8 for three duplicates, just below the originals' lowest guid. */
export const DENSITY_DUP_GUID_BASE = 0x715b34f3;
/** The guid band --density-sql uses by default (780 guids counting down from DENSITY_GUID_BASE): the duplicates must never land in it. */
export const DENSITY_ORIGINAL_BAND_HI = DENSITY_GUID_BASE;
export const DENSITY_ORIGINAL_BAND_LO = DENSITY_GUID_BASE - (DENSITY_STEPS.reduce((a, n) => a + n, 0) - 1);
export const densityDupRealms = (count: number = DENSITY_DUP_COUNT): number[] => Array.from({ length: count }, (_, i) => DENSITY_DUP_FIRST_REALM + i);
export const densityDupCombatName = (realm: number): string => `ml-density-${DENSITY_DUP_N}-combat-r${realm}`;

/** The combat scenario of one duplicate realm: ml-density-100-combat with its name, realm and notes pointing at the duplicate (everything else, fixed spots and expect included, is identical). */
export function buildDensityDupCombatScenario(realm: number, dir = SCENARIO_DIR): PerfScenario {
  if (!densityDupRealms().includes(realm)) throw new Error(`gen-ml-fight-replay: realm ${realm} is not a duplicate density-100 realm (${densityDupRealms().join(', ')})`);
  const base = buildDensityCombatScenario(DENSITY_DUP_N, dir);
  const orig = densityRealm(DENSITY_DUP_N);
  const notes = base.notes!.replaceAll(`realm ${orig}`, `realm ${realm}`).replaceAll(`--crowd ${densityCombatName(DENSITY_DUP_N)}`, `--crowd ${densityDupCombatName(realm)}`);
  return {
    ...base, name: densityDupCombatName(realm), realm,
    notes: `DUPLICATE of ${densityCombatName(DENSITY_DUP_N)} (realm ${orig}) for rotating back-to-back combat runs: the same 100-creature layout in realm ${realm} with its own guids, so a run can start while realm ${orig} and the other duplicates are still spent. Needs the duplicate rows in the local ace_world: tools/gen-ml-fight-replay.ts --density-dup-sql. ${notes}`,
  };
}

export function densityDupCombatScenarioFile(realm: number, dir = SCENARIO_DIR): string {
  const s = buildDensityDupCombatScenario(realm, dir);
  const text = serializeScenario(s);
  parseScenario(text, `${s.name} (generated)`);
  return text;
}

/** The rows of the duplicate realms, in realm order: the first DENSITY_DUP_N creatures of the layout in each, guids base - (i * 100 + j) (counting up when o.guidDir is 'up'). */
export function densityDupRows(points: readonly ReplayPoint[], player: { x: number; y: number }, o: DensitySqlOpts = {}, count: number = DENSITY_DUP_COUNT): ReturnType<typeof densityRows> {
  const rows: ReturnType<typeof densityRows> = [];
  const sign = (o.guidDir ?? 'down') === 'down' ? -1 : 1;
  const base = o.guidBase ?? DENSITY_DUP_GUID_BASE;
  densityDupRealms(count).forEach((realm, i) => {
    points.slice(0, DENSITY_DUP_N).forEach((point, k) => {
      const heading = r1(((Math.atan2(player.x - point.spot.x, player.y - point.spot.y) * 180) / Math.PI + 360) % 360);
      rows.push({ realm, guid: base + sign * (i * DENSITY_DUP_N + k), point, cell: point.spot.cell, x: point.spot.x, y: point.spot.y, z: Math.round((groundZ(point.spot.x, point.spot.y) + 0.005) * 1000) / 1000, heading });
    });
  });
  return rows;
}

/**
 * The SQL for the duplicate realms (LOCAL ace_world only): one transaction that deletes ONLY the duplicate realms (113-115), inserts their `realm` rows, copies realm 1's neighbourhood rows into
 * each and inserts the 100 creatures per realm. Realms 100-112 are not touched, so it is safe to apply while the originals are in use.
 */
export function densityDupSql(points: readonly ReplayPoint[], player: { x: number; y: number }, o: DensitySqlOpts = {}, count: number = DENSITY_DUP_COUNT): string {
  const base = o.guidBase ?? DENSITY_DUP_GUID_BASE;
  if (!Number.isInteger(base) || base < 1 || base > 0xffffffff) throw new Error(`gen-ml-fight-replay: guid base ${base} is not a guid`);
  const rows = densityDupRows(points, player, o, count);
  const guids = rows.map((r) => r.guid);
  if (Math.min(...guids) < 1 || Math.max(...guids) > 0xffffffff) throw new Error('gen-ml-fight-replay: the guid band runs out of the 32-bit range (lower the base or flip --guid-dir)');
  const clash = guids.filter((g) => g >= DENSITY_ORIGINAL_BAND_LO && g <= DENSITY_ORIGINAL_BAND_HI);
  if (clash.length) throw new Error(`gen-ml-fight-replay: ${clash.length} duplicate guid(s) overlap the originals' band ${hex8(DENSITY_ORIGINAL_BAND_LO)}-${hex8(DENSITY_ORIGINAL_BAND_HI)} (pick a base below it, counting down)`);
  const realms = densityDupRealms(count);
  const lo = realms[0], hi = realms[realms.length - 1];
  const lines: string[] = [
    `-- ml-density duplicate realms ${lo}-${hi}: copies of the density-100 layout (realm ${densityRealm(DENSITY_DUP_N)}), ${DENSITY_DUP_N} extra creatures each, landblock 0x${ML_LANDBLOCK.toString(16).toUpperCase()}. GENERATED by tools/gen-ml-fight-replay.ts --density-dup-sql; do not edit, do not commit.`,
    `-- LOCAL ace_world ONLY: never apply to stage or prod. Idempotent: one transaction that deletes realms ${lo}-${hi} only (instance rows, then the realm rows), then rebuilds them. Realms 100-112 are untouched.`,
    `-- extra-creature guids: ${hex8(Math.min(...guids))}-${hex8(Math.max(...guids))} (${rows.length} rows), disjoint from --density-sql's ${hex8(DENSITY_ORIGINAL_BAND_LO)}-${hex8(DENSITY_ORIGINAL_BAND_HI)}.`,
    `START TRANSACTION;`,
    ``,
    `DELETE FROM \`landblock_instance_realm\` WHERE \`realm_id\` BETWEEN ${lo} AND ${hi};`,
    `DELETE FROM \`realm\` WHERE \`id\` BETWEEN ${lo} AND ${hi};`,
    ``,
    `INSERT INTO \`realm\` (\`id\`, \`type\`, \`name\`, \`parent_realm_id\`, \`default_strip_statics\`, \`default_strip_encounters\`) VALUES`,
    ...realms.map((r, i) => `  ${i === 0 ? ' ' : ','} (${r}, 1, 'Perf Density ${DENSITY_DUP_N} copy ${r}', NULL, b'1', b'1')`),
    `;`,
    ``,
    `-- The realm-1 copy: every duplicate realm holds realm 1's rows of the neighbourhood landblocks (\`landblock\` is a generated column and is never inserted).`,
    `INSERT INTO \`landblock_instance_realm\``,
    `  (\`realm_id\`, \`guid\`, \`weenie_Class_Id\`, \`obj_Cell_Id\`, \`origin_X\`, \`origin_Y\`, \`origin_Z\`, \`angles_W\`, \`angles_X\`, \`angles_Y\`, \`angles_Z\`, \`is_Link_Child\`)`,
    `SELECT r.\`id\`, l.\`guid\`, l.\`weenie_Class_Id\`, l.\`obj_Cell_Id\`, l.\`origin_X\`, l.\`origin_Y\`, l.\`origin_Z\`, l.\`angles_W\`, l.\`angles_X\`, l.\`angles_Y\`, l.\`angles_Z\`, l.\`is_Link_Child\``,
    `FROM \`landblock_instance_realm\` l JOIN \`realm\` r ON r.\`id\` BETWEEN ${lo} AND ${hi}`,
    `WHERE l.\`realm_id\` = 1 AND l.\`landblock\` IN (${DENSITY_COPY_LANDBLOCKS.map((b) => '0x' + b.toString(16).toUpperCase()).join(',')});`,
    ``,
  ];
  for (const realm of realms) {
    const mine = rows.filter((r) => r.realm === realm);
    lines.push(`-- realm ${realm}: ${DENSITY_DUP_N} extra creatures`);
    lines.push('INSERT INTO `landblock_instance_realm`', '  (`realm_id`, `guid`, `weenie_Class_Id`, `obj_Cell_Id`, `origin_X`, `origin_Y`, `origin_Z`, `angles_W`, `angles_X`, `angles_Y`, `angles_Z`, `is_Link_Child`)', 'VALUES');
    mine.forEach((r, i) => {
      const q = quatForCompass(r.heading);
      lines.push(`  ${i === 0 ? ' ' : ','} (${r.realm}, ${hex8(r.guid)}, ${r.point.wcid}, ${hex8(r.cell)}, ${f6(r.x)}, ${f6(r.y)}, ${f6(r.z)}, ${f6(q.qw)}, ${f6(q.qx)}, ${f6(q.qy)}, ${f6(q.qz)}, 0) /* ${CREATURES[r.point.wcid].name} */`);
    });
    lines[lines.length - 1] += ';';
    lines.push('');
  }
  lines.push('COMMIT;', '', `-- AFTER APPLYING: run \`@reload-realms\` on the server (every duplicate combat scenario's prep does it). ENTRY and LEAVE as for --density-sql, with the scenario's realm.`, '');
  return lines.join('\n');
}

/** The default `--density-sql` output: under verification/density/, which .gitignore holds back. */
export const DEFAULT_DENSITY_SQL = join('verification', 'density', 'ml-density-realms.sql');

export function main(): number {
  // Refused before the (slow) scenario files are built, but only where the --density-dup-sql branch below would be reached: --density-spawncheck comes first there and takes the guid flags.
  if (process.argv.includes('--density-dup-sql') && !process.argv.includes('--density-spawncheck')) {
    const rejected = ['--guid-base', '--guid-dir', '--guid-scope'].filter((f) => process.argv.includes(f));
    if (rejected.length) { console.error(`[gen-ml-fight-replay] --density-dup-sql has a fixed guid block; ${rejected.join(', ')} not accepted`); return 2; }
  }
  const files: Array<{ name: string; text: string }> = [
    { name: REPLAY_NAME, text: mlFightReplayFile() },
    { name: COMBAT_NAME, text: mlFightReplayCombatFile() },
    { name: X2_NAME, text: mlFightReplayFile(SCENARIO_DIR, LAYOUT_X2) },
    { name: X2_COMBAT_NAME, text: mlFightReplayCombatFile(SCENARIO_DIR, LAYOUT_X2) },
    ...DENSITY_ALL.map((n) => ({ name: densityName(n), text: densityScenarioFile(n) })),
    ...DENSITY_COMBAT_STEPS.map((n) => ({ name: densityCombatName(n), text: densityCombatScenarioFile(n) })),
    ...densityDupRealms().map((r) => ({ name: densityDupCombatName(r), text: densityDupCombatScenarioFile(r) })),
  ];
  const argv = process.argv;
  const flag = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 && i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined; };
  const densityOpts = (): DensitySqlOpts | null => {
    const base = flag('--guid-base');
    if (base !== undefined && !/^(0x[0-9a-fA-F]+|\d+)$/.test(base)) { console.error('[gen-ml-fight-replay] --guid-base must be a number (0x... allowed)'); return null; }
    const dir = flag('--guid-dir') ?? 'down', scope = flag('--guid-scope') ?? 'per-realm';
    if (dir !== 'up' && dir !== 'down') { console.error('[gen-ml-fight-replay] --guid-dir must be up or down'); return null; }
    if (scope !== 'per-realm' && scope !== 'shared') { console.error('[gen-ml-fight-replay] --guid-scope must be per-realm or shared'); return null; }
    return { ...(base === undefined ? {} : { guidBase: Number(base) }), guidDir: dir, guidScope: scope };
  };
  if (argv.includes('--density-spawncheck')) {
    const o = densityOpts();
    if (!o) return 2;
    const { points, player } = densityPoints();
    for (const row of densitySpawncheckRows(points, player, o)) console.log(row);
    return 0;
  }
  if (argv.includes('--density-dup-sql')) {
    const out = flag('--density-dup-sql') ?? join('verification', 'density', 'ml-density-realms-dup.sql');
    const { points, player } = densityPoints();
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, densityDupSql(points, player));
    console.log(`[gen-ml-fight-replay] wrote ${out}`);
    return 0;
  }
  if (argv.includes('--density-sql')) {
    const o = densityOpts();
    if (!o) return 2;
    const out = flag('--density-sql') ?? DEFAULT_DENSITY_SQL;
    const { points, player } = densityPoints();
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, densitySql(points, player, o));
    console.log(`[gen-ml-fight-replay] wrote ${out}`);
    return 0;
  }
  if (process.argv.includes('--probes')) {
    const cap = loadScenario(CAPTURE_NAME);
    const t = parseTeleport(cap.teleport);
    for (const row of probeRows(placeAll(cap.population.expect!.byWcid, { x: t.x, y: t.y }))) console.log(row);
    return 0;
  }
  if (process.argv.includes('--check')) {
    let bad = 0;
    for (const f of files) {
      const path = join(SCENARIO_DIR, `${f.name}.json`);
      const have = existsSync(path) ? readFileSync(path, 'utf8') : null;
      if (have !== f.text) { console.error(`[gen-ml-fight-replay] ${f.name}: ${have === null ? 'missing' : 'differs from the generator'}`); bad++; } else console.log(`[gen-ml-fight-replay] ${f.name} matches the generator`);
    }
    return bad ? 1 : 0;
  }
  for (const f of files) { const path = join(SCENARIO_DIR, `${f.name}.json`); writeFileSync(path, f.text); console.log(`[gen-ml-fight-replay] wrote ${path}`); }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main());
