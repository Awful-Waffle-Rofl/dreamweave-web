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
 * Usage:  npx tsx tools/gen-ml-fight-replay.ts                 write perf-lab/scenarios/ml-fight-replay.json and ml-fight-replay-combat.json (and the two x2 files)
 *         npx tsx tools/gen-ml-fight-replay.ts --check         exit 1 when any of the four committed files differs from what the generator makes
 *         npx tsx tools/gen-ml-fight-replay.ts --probes        print one TSV row per spot: the arguments of the spawncheck that verifies it (see perf-lab/ml-fight-replay-notes.md)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CROWD_PREP, CROWD_REALM } from './gen-crowd-scenarios.ts';
import { COMBAT_PREP } from './lib/combat-gate.ts';
import { groundZ, ML_LANDBLOCK, outdoorCell } from './lib/ml-fight-terrain.ts';
import { SCENARIO_DIR, loadScenario, parseScenario, parseTeleport, serializeScenario, telelocFor, type PerfScenario, type SpawnEntry } from './lib/perf-scenario.ts';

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

/** Every creature of the replay in placement order (biggest body first, near band before far), each with its stand and spot. Pure and deterministic. */
export function placeAll(byWcid: Readonly<Record<string, number>>, player: { x: number; y: number }, layout: ReplayLayout = LAYOUT_X1): ReplayPoint[] {
  const near = nearBandCounts(byWcid, layout.nearCount);
  const slots: { wcid: number; band: 'near' | 'far'; index: number }[] = [];
  for (const [w, count] of Object.entries(byWcid)) {
    const wcid = Number(w);
    if (!CREATURES[wcid]) throw new Error(`gen-ml-fight-replay: no creature facts for wcid ${wcid} (add it to CREATURES with its Setup, scale, state and spawncheck body radius)`);
    for (let i = 0; i < count; i++) slots.push({ wcid, band: i < near[wcid] ? 'near' : 'far', index: i });
  }
  const order = (a: (typeof slots)[number], b: (typeof slots)[number]): number => CREATURES[b.wcid].bodyRadiusM - CREATURES[a.wcid].bodyRadiusM || a.wcid - b.wcid || a.index - b.index;
  const queue = [...slots.filter((s) => s.band === 'near').sort(order), ...slots.filter((s) => s.band === 'far').sort(order)];
  const placed: { c: Candidate; rM: number }[] = [];
  const out: ReplayPoint[] = [];
  const counter = { near: 0, far: 0 };
  for (const s of queue) {
    const rM = CREATURES[s.wcid].bodyRadiusM;
    const band = s.band === 'near' ? layout.nearBand : layout.farBand;
    let taken: Candidate | null = null;
    for (let tries = 0; tries < MAX_CANDIDATES && !taken; tries++) {
      const c = candidateAt(counter[s.band]++, band, player);
      if (c && fits(c, rM, placed, player)) taken = c;
    }
    if (!taken) throw new Error(`gen-ml-fight-replay: no spot for wcid ${s.wcid} (${s.band} band) in ${MAX_CANDIDATES} candidates`);
    placed.push({ c: taken, rM });
    out.push({ wcid: s.wcid, band: s.band, order: out.length, stand: taken.stand, spot: taken.spot, distM: taken.distM });
  }
  return out;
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
    notes: `${layout.synthetic ? 'SYNTHETIC DOUBLING of the capture, not a capture, and its spots are NOT spawnchecked (the first live run is the check). ' : ''}The ${baseName} crowd (same ${near} creatures at the same spots, same realm, pins, camera and crowdId ledger, so the two cannot both be standing at once) but the pack FIGHTS the character for the whole measurement. Generated by tools/gen-ml-fight-replay.ts (do not edit by hand). prep: @attackable off (the pack is created standing, as for the replay) and @god (survival: level 999, vitals about 94k, defence skills far above a monster's attack skill, so the character survives without acting; the swings mostly read as evades, not damage). After the spawn step goto sends @attackable on and the fight starts; settleMs ${COMBAT_SETTLE_MS} covers the far band's arrival. population.combat replaces perf-ablate's stationarity refusal with the combat gate (creatures within melee range and chat lines appended in every slice). Restore with perf-crowd-restore --crowd ${combatName} --restore (sends @ungod, @attackable on, realm 0). A combat number is NOT comparable with the standing replay: see perf-lab/ml-fight-replay-notes.md.${layout.synthetic ? COEXIST_WARNING : ''}`,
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

function main(): number {
  const files: Array<{ name: string; text: string }> = [
    { name: REPLAY_NAME, text: mlFightReplayFile() },
    { name: COMBAT_NAME, text: mlFightReplayCombatFile() },
    { name: X2_NAME, text: mlFightReplayFile(SCENARIO_DIR, LAYOUT_X2) },
    { name: X2_COMBAT_NAME, text: mlFightReplayCombatFile(SCENARIO_DIR, LAYOUT_X2) },
  ];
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
