/**
 * crowd-spawn - the perf lab's way to put a crowd of server objects (NPCs) around a scenario point on the LOCAL server, and to take them away again.
 *
 * THE ADMIN COMMAND. ACE has no "create at position": `/create` and `/createliveops` (ACE.Server/Command/Handlers/AdminCommands.cs, Developer
 * access) put the new object IN FRONT OF THE PLAYER - a Creature `Location.InFrontOf(5f, true)` (AdminCommands.cs, CreateObjectForCommand: 5 m
 * ahead, turned to face the player), anything else `Math.Max(2, UseRadius)` ahead. So a spot is reached by moving the character: the step
 * teleports (`@teleloc`, Developer) to the point 5 m BEHIND the spot, facing it, and creates one object there. `@movetome` would move an
 * already-created object to the player but needs Admin and an appraisal first; this path needs only Developer.
 *
 *   @createliveops <wcid> 1 <lifespanS>      (create = same without the lifespan; `createliveops` is used because of the lifespan)
 *
 * PERSISTENCE (read from ACE source, not guessed). The created object is an ordinary dynamic-guid creature: WorldObject.IsDynamicThatShouldPersistToShard
 * (WorldObject_Database.cs) excludes generators, event/thread/digsite objects, pets, missiles and the like, and a plain admin-created creature is
 * none of them, so it returns TRUE. Landblock.SaveDB then writes it into the shard `biota` table whenever the landblock saves or unloads, and it
 * comes back on the next activation. So these spawns DO persist until they are removed. Two removals, neither a database write by us:
 *  - `Lifespan` (the third argument): WorldObject.Heartbeat (WorldObject_Tick.cs) calls DeleteObject() once IsLifespanSpent, and Destroy()
 *    removes the biota (RemoveBiotaFromDatabase). Every spawn here carries one (DEFAULT_LIFESPAN_S; KEEP_LIFESPAN_S under PERF_CROWD_KEEP=1, where the
 *    crowd is meant to outlive a session), so a crashed run cannot leave a crowd behind for more than that.
 *  - `@delete` (Envoy), through the game: the session's cleanup (cleanupCrowdTask) and `perf-world-reset --crowd <scenario>`.
 *
 * LOCAL ONLY, NO OVERRIDE. assertLocalCrowdTarget refuses any non-loopback target, and AC_ALLOW_REMOTE is NOT honoured
 * (owner rule: spawning is local only). Every tool that spawns calls it before enterWorld (a source-scan test pins that).
 * One owner-approved allowance (2026-12-07, alt PC only, PERF_HOST=alt): the bridge must still be loopback, and its upstream must be loopback or a
 * private-LAN IPv4 named in PERF_CROWD_ALLOW_UPSTREAM (crowd-upstream.ts); on the main PC nothing changed.
 *
 * THE LEDGER. Each confirmed spawn's guid is written to ~/perf-lab/crowd/<scenario>.json BEFORE the next spot, and cleanup deletes only
 * what the ledger lists and the client still holds (guid AND wcid must match: ACE recycles dynamic guids). The wcid-plus-radius sweep is the explicit
 * `perf-world-reset --crowd <name> --sweep`, because it would also delete an object somebody else placed.
 *
 * Everything here is page-string based (PerfPage: evaluate(js) and waitForTimeout), so a fake page tests it and perf-ablate / perf-ab / goto share it.
 * The placement math is pure (planSpawns): a ring is spread over an arc by index and jittered by a hash of (entry, index), never a random draw, so two
 * runs of a scenario put the same crowd in the same spots.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ARRIVE_TOLERANCE_M, MAX_SPAWN_RADIUS_M, atTeleportTarget, parseTeleport, readPinsJs, telelocFor,
  type PerfPage, type PerfScenario, type PinState, type SpawnEntry,
} from './perf-scenario.ts';
import { fingerprint, readPopulationTask, settlePopulation, type Fingerprint, type PopObject } from './population.ts';
import { serverTargetOf, targetOfHost } from './account-lock.ts';
import { crowdSpotOfCrowdId } from './crowd-spots.ts';
import { crowdUpstreamError, type CrowdUpstreamOpts } from './crowd-upstream.ts';

/** How far ahead of the player ACE puts a created Creature: AdminCommands.cs CreateObjectForCommand, `Location.InFrontOf(5f, true)`. */
export const SPAWN_FRONT_M = 5;
/** Lifespan, seconds, every spawn carries (the self-cleaning safety net; perf runs are budgeted at 35 minutes). */
export const DEFAULT_LIFESPAN_S = 3600;
/** The lowest dynamic guid: world content (static) is below it and is never counted, matched or deleted here (deleteSpawnsNear's rule). */
export const DYNAMIC_GUID_MIN = 0x80000000;
/** An existing object this close to a planned spot counts as that spot being filled (a rerun's idempotence). */
export const SPOT_MATCH_M = 6;
/** The object a spawn command made must show up within this of its spot. */
export const NEW_OBJECT_MATCH_M = 6;
/** How close an object must stand to a planned density spot (population.fixed) to be that creature: a world-content creature stands on its row's position (ACE only snaps z), so 1 m. Not NEW_OBJECT_MATCH_M: a natural same-wcid creature 4 m off an EMPTY spot must not fill it. */
export const FIXED_MATCH_M = 1;
/** The stand point's arrival tolerance, m: tighter than the scenario's, so a stale reading from the previous stand point 2 m away is never taken for arrival. */
export const STAND_TOLERANCE_M = 0.75;
/** Slack the cleanup radius adds beyond the furthest planned spot (an NPC drifts, a spawn is bumped by physics). */
export const CLEANUP_MARGIN_M = 10;

/** Lifespan, seconds, under PERF_CROWD_KEEP=1 (the crowd must outlive the sessions of a night); PERF_CROWD_LIFESPAN_S overrides it. */
export const KEEP_LIFESPAN_S = 28_800;
/** Where each scenario's ledger of confirmed spawns lives. */
export const DEFAULT_CROWD_LEDGER_DIR = join(homedir(), 'perf-lab', 'crowd');

export class CrowdSpawnError extends Error {
  constructor(message: string) { super(message); this.name = 'CrowdSpawnError'; }
}
/** The target is not provably the local server (the URL, or the bridge the page actually holds): nothing is sent. */
export class CrowdTargetError extends Error {
  constructor(message: string) { super(message); this.name = 'CrowdTargetError'; }
}
/** A scenario's spawn plan cannot be built (a spot and its stand point in different landblocks, no room for a ring). */
export class CrowdPlanError extends Error {
  constructor(message: string) { super(message); this.name = 'CrowdPlanError'; }
}

/** Whether a scenario spawns anything. */
export const hasCrowd = (s: { population: { spawn?: unknown[] } }): boolean => (s.population.spawn?.length ?? 0) > 0;

/**
 * Refuse unless the game URL logs into the LOCAL server: `serverTargetOf(url)` (account-lock.ts: the bridge= host, else the page host) must be 'local'.
 * AC_ALLOW_REMOTE is deliberately NOT read: owner rule 2026-12-04, crowd spawning is local only, with no override. The pattern is perf-measure-lib's
 * assertLocalTarget, minus its override. This judges the URL the tool built; assertLocalCrowdPage then judges what the page really connected to (an
 * attached browser, or a launcher that switched worlds, can differ from the URL). Throws CrowdTargetError.
 */
export function assertLocalCrowdTarget(url: string): void {
  const target = serverTargetOf(url);
  if (target !== 'local') {
    throw new CrowdTargetError(`crowd spawning is local only: the target is ${JSON.stringify(target)} (${url.replace(/password=[^&]*/, 'password=...')}). @createliveops, @teleloc and @delete go to the server in the URL's bridge= (else page host); there is no override.`);
  }
  let bridge: string | null = null;
  try { bridge = new URL(url).searchParams.get('bridge'); } catch { /* serverTargetOf judged it */ }
  const up = crowdUpstreamError(bridge, upstreamOpts);
  if (up) throw new CrowdTargetError(`crowd spawning is local only: ${up}; nothing was sent (there is no override)`);
}

let upstreamOpts: CrowdUpstreamOpts = {};
/** Test hook: the env, process probe and log the alt-mode upstream gate uses (null restores the real ones). */
export function __setCrowdUpstreamOptsForTests(o: CrowdUpstreamOpts | null): void { upstreamOpts = o ?? {}; }

/** The page expression that answers what the page's session connection points at: the bridge URL it holds, and the page's own URL (the fallback). */
export function bridgeTargetJs(): string {
  return "(() => { const c = window.__aceConnection; const b = c && typeof c.bridgeUrl === 'string' ? c.bridgeUrl : null; const l = typeof location !== 'undefined' && location ? location : null; return { bridge: b, href: l && typeof l.href === 'string' ? l.href : null }; })()";
}

export interface BridgeTargetRead { bridge: string | null; href: string | null }

/**
 * Why the page's connection is not provably local (a message), or null when it is. The held bridge URL decides. With none, the page URL's `bridge=` must be
 * present, non-empty, parseable and loopback: an empty or unparseable `bridge=` (or none at all) proves nothing, so it is refused, never read as the
 * page's own host. With no URL either, it cannot be verified and is refused. Pure.
 */
export function crowdBridgeError(read: BridgeTargetRead | null): string | null {
  if (read && read.bridge) {
    const t = targetOfHost(read.bridge);
    return t === 'local' ? null : `the page's session connection points at ${JSON.stringify(t)} (${read.bridge})`;
  }
  if (read && read.href) {
    let param: string | null = null;
    try { param = new URL(read.href).searchParams.get('bridge'); } catch { return 'the page holds no session connection and its URL is not parseable, so where its chat goes cannot be verified'; }
    if (!param) return 'the page holds no session connection and its URL names no bridge= (an empty or missing bridge= proves nothing), so where its chat goes cannot be verified';
    try { new URL(param); } catch { return `the page holds no session connection and its URL's bridge= is not parseable (${param})`; }
    const t = targetOfHost(param);
    return t === 'local' ? null : `the page holds no session connection and its URL's bridge= points at ${JSON.stringify(t)}`;
  }
  return 'the page reports neither a session connection (window.__aceConnection.bridgeUrl) nor its URL, so where its chat goes cannot be verified';
}

/**
 * The page-side half of the local-only rule: read what the page actually connects to and refuse (CrowdTargetError) unless it is loopback. Call after the
 * login and BEFORE the first command is sent (the scenario's @teleloc, a spawn's @createliveops, a cleanup's @delete). No override; an attached browser
 * is judged by the same read.
 */
export async function assertLocalCrowdPage(page: PerfPage): Promise<void> {
  const read = (await page.evaluate(bridgeTargetJs())) as BridgeTargetRead | null;
  const err = crowdBridgeError(read);
  if (err) throw new CrowdTargetError(`crowd spawning is local only: ${err}; nothing was sent (there is no override)`);
  // Alt PC only: the bridge the page holds is loopback; what it forwards to must be loopback or an allowlisted LAN address (a no-op on the main PC).
  let bridge = read?.bridge ?? null;
  if (!bridge && read?.href) { try { bridge = new URL(read.href).searchParams.get('bridge'); } catch { /* crowdBridgeError refused an unparseable href */ } }
  const up = crowdUpstreamError(bridge, upstreamOpts);
  if (up) throw new CrowdTargetError(`crowd spawning is local only: ${up}; nothing was sent (there is no override)`);
}

/** The lifespan a spawn carries: DEFAULT_LIFESPAN_S, or under PERF_CROWD_KEEP=1 PERF_CROWD_LIFESPAN_S (default KEEP_LIFESPAN_S). */
export function crowdLifespanS(env: NodeJS.ProcessEnv = process.env): number {
  if (env.PERF_CROWD_KEEP !== '1') return DEFAULT_LIFESPAN_S;
  const n = Number(env.PERF_CROWD_LIFESPAN_S);
  return Number.isInteger(n) && n > 0 ? n : KEEP_LIFESPAN_S;
}

export interface Origin {
  /** Landblock x / y (the cell's high bytes), the landblock-local x / y / z, and the world metres (landblock * 192 + local) the client's object positions use. */
  bx: number; by: number; x: number; y: number; z: number; wx: number; wz: number;
}
export function scenarioOrigin(s: Pick<PerfScenario, 'teleport'>): Origin {
  const t = parseTeleport(s.teleport);
  const bx = t.cell >>> 24, by = (t.cell >>> 16) & 0xff;
  return { bx, by, x: t.x, y: t.y, z: t.z, wx: bx * 192 + t.x, wz: by * 192 + t.y };
}

/** The outdoor cell id and landblock-local x / y for world metres (the inverse of the client's landblock * 192 + local; cell index = floor(x/24)*8 + floor(y/24) + 1). */
export function worldToCell(wx: number, wz: number): { cell: number; bx: number; by: number; x: number; y: number } {
  const bx = Math.floor(wx / 192), by = Math.floor(wz / 192);
  const x = wx - bx * 192, y = wz - by * 192;
  const idx = Math.min(7, Math.floor(x / 24)) * 8 + Math.min(7, Math.floor(y / 24)) + 1;
  return { cell: ((bx << 24) | (by << 16) | idx) >>> 0, bx, by, x, y };
}

export interface SpawnSpot {
  wcid: number;
  /** Index of the entry in population.spawn, and of the object within it. */
  entry: number;
  index: number;
  /** Metres from the scenario position (compass axes). */
  eastM: number;
  northM: number;
  /** World metres. */
  wx: number;
  wz: number;
  /** Set for a spot that comes from an explicit stand (population.spawn[].stands): the teleloc to stand on, verbatim, and the compass heading faced there. */
  stand?: { teleloc: string; heading: number };
}

/** A deterministic value in [0, 1) from three integers (an integer hash; no random stream, so plans never depend on draw order). */
export function unit(a: number, b: number, k: number): number {
  let h = Math.imul(a + 1, 0x9e3779b1) ^ Math.imul(b + 1, 0x85ebca6b) ^ Math.imul(k + 1, 0xc2b2ae35);
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

const RAD = Math.PI / 180;

/** No two planned spots are closer than this (ring spots are re-jittered until they clear every earlier spot; a crowd on top of itself is one blob to the physics). */
export const MIN_SPOT_SEPARATION_M = 2;
const MAX_JITTER_ATTEMPTS = 40;

function ringOffsets(e: SpawnEntry, entry: number, heading: number, taken: readonly { eastM: number; northM: number }[]): { eastM: number; northM: number }[] {
  const ring = e.ring!;
  const count = e.count!;
  const jitter = ring.jitterM ?? 0;
  const arc = ring.arcDeg ?? 360;
  // Each entry starts its slots at a different fraction of the step, so two entries on the same ring do not put their objects on top of each other.
  const phase = (entry * 0.381966) % 1;
  const out: { eastM: number; northM: number }[] = [];
  for (let i = 0; i < count; i++) {
    const compass = arc >= 360 ? heading + (360 * (i + phase)) / count : heading - arc / 2 + (arc * (i + 0.25 + 0.5 * phase)) / count;
    const s = Math.sin(compass * RAD), c = Math.cos(compass * RAD);
    let placed: { eastM: number; northM: number } | null = null;
    // Attempt 0 is the plain jitter; a spot that lands within MIN_SPOT_SEPARATION_M of an earlier one takes the next hash pair (still deterministic).
    for (let attempt = 0; attempt < MAX_JITTER_ATTEMPTS && placed === null; attempt++) {
      const r = ring.radiusM + jitter * (2 * unit(entry, i, 1 + 2 * attempt) - 1);
      const t = jitter * 0.5 * (2 * unit(entry, i, 2 + 2 * attempt) - 1);
      const cand = { eastM: r * s + t * c, northM: r * c - t * s };
      const clear = [...taken, ...out].every((q) => Math.hypot(q.eastM - cand.eastM, q.northM - cand.northM) >= MIN_SPOT_SEPARATION_M);
      if (clear || jitter === 0) placed = cand;
    }
    if (placed === null) throw new Error(`population.spawn[${entry}]: object ${i} found no spot ${MIN_SPOT_SEPARATION_M} m clear of the others in ${MAX_JITTER_ATTEMPTS} tries (widen the ring or lower the count)`);
    out.push(placed);
  }
  return out;
}

/** Every spot a scenario's `population.spawn` asks for, in file order (empty when it has none). Pure and deterministic. */
export function planSpawns(s: Pick<PerfScenario, 'teleport' | 'heading' | 'population'>): SpawnSpot[] {
  const spawn = s.population.spawn ?? [];
  const o = scenarioOrigin(s);
  const spots: SpawnSpot[] = [];
  spawn.forEach((e, entry) => {
    if (e.stands) {
      // An explicit stand: the spot is the stand point plus SPAWN_FRONT_M along the stand's own heading (where ACE puts the created object).
      e.stands.forEach((st, index) => {
        const t = parseTeleport(st.teleloc);
        const wx = (t.cell >>> 24) * 192 + t.x + SPAWN_FRONT_M * Math.sin(st.heading * RAD);
        const wz = ((t.cell >>> 16) & 0xff) * 192 + t.y + SPAWN_FRONT_M * Math.cos(st.heading * RAD);
        spots.push({ wcid: e.wcid, entry, index, eastM: wx - o.wx, northM: wz - o.wz, wx, wz, stand: { teleloc: st.teleloc, heading: st.heading } });
      });
      return;
    }
    const offs = e.offsets ?? ringOffsets(e, entry, s.heading, spots);
    offs.forEach((d, index) => {
      spots.push({ wcid: e.wcid, entry, index, eastM: d.eastM, northM: d.northM, wx: o.wx + d.eastM, wz: o.wz + d.northM });
    });
  });
  return spots;
}

/** The point the character stands on to create `spot`: SPAWN_FRONT_M behind it along the scenario heading (the object appears that far ahead). World metres. */
export function standPoint(spot: Pick<SpawnSpot, 'wx' | 'wz'>, headingDeg: number): { wx: number; wz: number } {
  return { wx: spot.wx - SPAWN_FRONT_M * Math.sin(headingDeg * RAD), wz: spot.wz - SPAWN_FRONT_M * Math.cos(headingDeg * RAD) };
}

/** The admin command that creates one object of `wcid` with a lifespan. */
export function spawnCommand(wcid: number, lifespanS = DEFAULT_LIFESPAN_S): string {
  return `@createliveops ${wcid} 1 ${lifespanS}`;
}

/** The distinct wcids a scenario spawns. */
export function crowdWcids(s: Pick<PerfScenario, 'population'>): number[] {
  return [...new Set((s.population.spawn ?? []).map((e) => e.wcid))].sort((a, b) => a - b);
}

/** How far from the scenario position the cleanup looks: the furthest planned spot plus CLEANUP_MARGIN_M. 0 when nothing is spawned. */
export function crowdRadiusM(s: Pick<PerfScenario, 'teleport' | 'heading' | 'population'>): number {
  const spots = planSpawns(s);
  return spots.length === 0 ? 0 : Math.max(...spots.map((p) => Math.hypot(p.eastM, p.northM))) + CLEANUP_MARGIN_M;
}

const landblockOf = (v: number): number => Math.floor(v / 192);

/**
 * Everything wrong with a scenario's spawn plan that the schema check cannot see (it needs the planned spots): a spot and the point the character
 * stands on to create it in DIFFERENT landblocks (the terrain height and the teleport are per landblock, and the far one may not be loaded), and a spot
 * outside `population.expect.radiusM` (the gate would count a crowd the scenario's own expectation does not see). Empty when the plan is sound or
 * there is no spawn. validateScenario and spawnCrowdTask both call it.
 */
export function crowdPlanProblems(s: Pick<PerfScenario, 'teleport' | 'heading' | 'population'>): string[] {
  if (!s.population.spawn?.length) return [];
  let spots: SpawnSpot[];
  try { spots = planSpawns(s); } catch (e) { return [(e as Error).message]; }
  const out: string[] = [];
  const homeLb = parseTeleport(s.teleport).cell >>> 16;
  for (const p of spots) {
    if (p.stand) {
      // An explicit stand carries its own cell and height, so the terrain and landblock-pair checks do not apply; what must hold is that it is in the scenario's landblock
      // (the arrival and every teleport back are judged there) and that the object lands within the spawn limits of the scenario position.
      if (parseTeleport(p.stand.teleloc).cell >>> 16 !== homeLb) out.push(`population.spawn[${p.entry}] stand ${p.index} (wcid ${p.wcid}): ${p.stand.teleloc} is not in the scenario's landblock 0x${homeLb.toString(16).toUpperCase().padStart(4, '0')}`);
      const d = Math.hypot(p.eastM, p.northM);
      if (d > MAX_SPAWN_RADIUS_M) out.push(`population.spawn[${p.entry}] stand ${p.index} (wcid ${p.wcid}): its spot is ${d.toFixed(1)} m from the scenario position (at most ${MAX_SPAWN_RADIUS_M} m)`);
      if (d < 3) out.push(`population.spawn[${p.entry}] stand ${p.index} (wcid ${p.wcid}): its spot is within 3 m of the player`);
      continue;
    }
    const st = standPoint(p, s.heading);
    if (landblockOf(st.wx) !== landblockOf(p.wx) || landblockOf(st.wz) !== landblockOf(p.wz)) {
      out.push(`population.spawn[${p.entry}] object ${p.index} (wcid ${p.wcid}): the spot (world ${p.wx.toFixed(1)}, ${p.wz.toFixed(1)}) and its stand point (${st.wx.toFixed(1)}, ${st.wz.toFixed(1)}) are in different landblocks (move the scenario or shrink the ring)`);
    }
  }
  const r = s.population.expect?.radiusM;
  if (r !== undefined) {
    for (const p of spots) {
      const d = Math.hypot(p.eastM, p.northM);
      if (d > r) out.push(`population.spawn[${p.entry}] object ${p.index} (wcid ${p.wcid}): the spot is ${d.toFixed(1)} m from the player, outside population.expect.radiusM ${r} (the gate would not count it)`);
    }
  }
  return out;
}

/**
 * A scenario's `population.expect` as it stands BEFORE the crowd is spawned (perf-world-reset's gate runs on the world the measurement tool then spawns into):
 * the spawned count of each wcid is taken off its expected count. Undefined when the scenario has no expectation.
 */
export function expectWithoutSpawn(s: Pick<PerfScenario, 'teleport' | 'heading' | 'population'>): PerfScenario['population']['expect'] {
  const e = s.population.expect;
  if (!e) return undefined;
  const spawned: Record<string, number> = {};
  for (const p of planSpawns(s)) spawned[String(p.wcid)] = (spawned[String(p.wcid)] ?? 0) + 1;
  const byWcid: Record<string, number> = {};
  for (const [w, n] of Object.entries(e.byWcid)) byWcid[w] = Math.max(0, n - (spawned[w] ?? 0));
  return { radiusM: e.radiusM, byWcid, tolerancePct: e.tolerancePct };
}

const isDynamic = (o: PopObject): boolean => (o.guid >>> 0) >= DYNAMIC_GUID_MIN;

/**
 * The guids a cleanup may delete: dynamic objects (never world content) whose wcid the scenario spawns, within crowdRadiusM of the SCENARIO position
 * (not the player's: a cleanup after a failed run may start from anywhere). Nothing else is ever selected.
 */
export function selectCrowdGuids(objects: readonly PopObject[], s: Pick<PerfScenario, 'teleport' | 'heading' | 'population'>): number[] {
  const wcids = new Set(crowdWcids(s));
  if (wcids.size === 0) return [];
  const o = scenarioOrigin(s);
  const radius = crowdRadiusM(s);
  return objects.filter((p) => isDynamic(p) && wcids.has(p.wcid) && Math.hypot(p.x - o.wx, p.z - o.wz) <= radius).map((p) => p.guid >>> 0);
}

export interface ShortfallPlan {
  /** The spots still to fill: exactly the shortfall per wcid, taken from the spots no existing object fills. */
  missing: SpawnSpot[];
  /** Per wcid: planned, already there (dynamic, within the crowd radius), and left over. */
  need: Record<number, number>;
  have: Record<number, number>;
  extra: Record<number, number>;
}

/**
 * What a rerun still has to spawn. `have` counts the dynamic objects of each planned wcid within the crowd radius of the scenario position (the same
 * quantity the expectation gate reads); the shortfall per wcid is `need - have`, and the spots to fill are chosen from the ones no existing object sits
 * on (nearest unmatched object within SPOT_MATCH_M fills a spot, in plan order). So a complete crowd spawns nothing, and half a crowd spawns the other half.
 */
export function planShortfall(s: Pick<PerfScenario, 'teleport' | 'heading' | 'population'>, existing: readonly PopObject[]): ShortfallPlan {
  const spots = planSpawns(s);
  const o = scenarioOrigin(s);
  const radius = crowdRadiusM(s);
  const need: Record<number, number> = {}, have: Record<number, number> = {}, extra: Record<number, number> = {};
  const missing: SpawnSpot[] = [];
  for (const wcid of crowdWcids(s)) {
    const mine = spots.filter((p) => p.wcid === wcid);
    const there = existing.filter((p) => isDynamic(p) && p.wcid === wcid && Math.hypot(p.x - o.wx, p.z - o.wz) <= radius);
    need[wcid] = mine.length; have[wcid] = there.length; extra[wcid] = Math.max(0, there.length - mine.length);
    const free = new Set(there.map((_, i) => i));
    const unfilled: SpawnSpot[] = [];
    for (const spot of mine) {
      let best = -1, bestD = SPOT_MATCH_M;
      for (const i of free) { const d = Math.hypot(there[i].x - spot.wx, there[i].z - spot.wz); if (d <= bestD) { best = i; bestD = d; } }
      if (best >= 0) free.delete(best); else unfilled.push(spot);
    }
    missing.push(...unfilled.slice(0, Math.max(0, mine.length - there.length)));
  }
  return { missing, need, have, extra };
}


// ---------------------------------------------------------------------------------------------------------------------
// The ledger: the guids this tool itself confirmed spawning, per scenario

export interface LedgerEntry { guid: number; wcid: number }

/** The name of a scenario's crowd ledger: its `population.crowdId` (one ledger for every variant at a location), else its own name. */
export function ledgerNameOf(s: Pick<PerfScenario, 'name' | 'population'>): string { return s.population.crowdId ?? s.name; }

/**
 * The objects that count as THE CROWD for a scenario. Without a `crowdId` that is everything the planner already counts (every dynamic object of a spawn wcid near
 * the spot). With one it is only what the shared ledger lists and the client still holds with the same wcid: a natural creature of the same wcid standing in the area
 * (the excavation corridor has generator clusters of the very creature the crowd is made of) must neither fill a spot nor be counted as an extra.
 */
export function crowdScope(s: Pick<PerfScenario, 'population'>, objects: readonly PopObject[], ledger: readonly LedgerEntry[]): PopObject[] {
  if (s.population.crowdId === undefined) return [...objects];
  const mine = new Set(ledgerPresent(objects, ledger).map((e) => e.guid));
  return objects.filter((o) => mine.has(o.guid >>> 0));
}

/** The ledger directory: PERF_CROWD_LEDGER_DIR (the tests), else ~/perf-lab/crowd. */
export function ledgerDirOf(env: NodeJS.ProcessEnv = process.env): string { return env.PERF_CROWD_LEDGER_DIR || DEFAULT_CROWD_LEDGER_DIR; }
/**
 * The marker the night step writes when its end-of-run restore was refused: PERF_RESTORE_OWED_FILE (the night script exports its OWED path; vitest points it at a path that never exists, so a real
 * marker never leaks into a unit test), else RESTORE-OWED next to the ledgers. Every goto repairs the account while it exists (perf-scenario repairOwedAccount).
 */
export function restoreOwedPath(env: NodeJS.ProcessEnv = process.env): string { return env.PERF_RESTORE_OWED_FILE || join(DEFAULT_CROWD_LEDGER_DIR, 'RESTORE-OWED'); }
/**
 * The marker a goto writes BEFORE it sends `@god` (a combat scenario's prep): PERF_GOD_OWED_FILE (vitest points it at a path that never exists), else GOD-OWED next to the ledgers. `@god` is
 * a character state that outlives the run and that no scenario's prep undoes, so while the marker exists the account is owed an `@ungod`: perf-crowd-restore sends it whatever `--crowd` name was
 * given (the combat and standing replays share one ledger) and removes the marker, and a goto of a scenario that does not itself send `@god` repairs it first (perf-scenario repairOwedAccount).
 */
export function godOwedPath(env: NodeJS.ProcessEnv = process.env): string { return env.PERF_GOD_OWED_FILE || join(ledgerDirOf(env), 'GOD-OWED'); }
export function ledgerPath(name: string, dir: string = DEFAULT_CROWD_LEDGER_DIR): string { return join(dir, `${name}.json`); }

/** The scenario's ledger; [] when there is none. A ledger that cannot be parsed throws: guessing "empty" would leave spawns that no cleanup will ever find. */
export function readLedger(name: string, dir: string = DEFAULT_CROWD_LEDGER_DIR): LedgerEntry[] {
  const file = ledgerPath(name, dir);
  if (!existsSync(file)) return [];
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new CrowdSpawnError(`${file}: the ledger is not JSON (${(e as Error).message}); fix or remove it, then clean up with perf-world-reset --crowd ${name} --sweep`); }
  const list = (raw as { spawned?: unknown }).spawned;
  if (!Array.isArray(list) || !list.every((e) => e && Number.isInteger((e as LedgerEntry).guid) && Number.isInteger((e as LedgerEntry).wcid))) {
    throw new CrowdSpawnError(`${file}: the ledger has no valid "spawned" list; fix or remove it, then clean up with perf-world-reset --crowd ${name} --sweep`);
  }
  return list.map((e) => ({ guid: (e as LedgerEntry).guid >>> 0, wcid: (e as LedgerEntry).wcid }));
}

/** Write the ledger atomically (temp file, then rename), so a crash mid-write never leaves half a file. */
export function writeLedger(name: string, dir: string, entries: readonly LedgerEntry[]): void {
  const file = ledgerPath(name, dir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ schema: 1, scenario: name, spawned: entries.map((e) => ({ guid: e.guid, wcid: e.wcid })) }, null, 2)}\n`);
  renameSync(tmp, file);
}

/** The ledger entries the client still holds: the same guid AND the same wcid (ACE recycles dynamic guids, so a guid alone could be somebody else's object). */
export function ledgerPresent(objects: readonly PopObject[], ledger: readonly LedgerEntry[]): LedgerEntry[] {
  return ledger.filter((e) => isDynamic({ guid: e.guid, wcid: e.wcid, x: 0, z: 0 }) && objects.some((p) => (p.guid >>> 0) === e.guid && p.wcid === e.wcid));
}

// ---------------------------------------------------------------------------------------------------------------------
// Page tasks

const sendJs = (cmd: string): string => `window.acDebug.sendChat(${JSON.stringify(cmd)})`;
const terrainZJs = (wx: number, wz: number): string => `(() => { const tc = window.__ac && window.__ac.terrainCollision; const h = tc && tc.getHeightAt ? tc.getHeightAt(${wx}, ${wz}) : null; return typeof h === 'number' ? h : null; })()`;

export interface CrowdOpts {
  /** Lifespan of each spawn, s. Default crowdLifespanS(env). */
  lifespanS?: number;
  arriveTimeoutMs?: number;
  createTimeoutMs?: number;
  pollMs?: number;
  /** Gap between the population reads of a settle, ms (default 2000), and the cap on one settle (default 20000). */
  settleMs?: number;
  settleTimeoutMs?: number;
  log?: (s: string) => void;
  /** Clock for the timeouts (tests with a fake page advance their own). */
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  /** Where the ledger lives (default ledgerDirOf(env)). */
  ledgerDir?: string;
}

const defaults = (o: CrowdOpts) => {
  const env = o.env ?? process.env;
  return {
    lifespanS: o.lifespanS ?? crowdLifespanS(env), arriveTimeoutMs: o.arriveTimeoutMs ?? 30_000, createTimeoutMs: o.createTimeoutMs ?? 12_000, pollMs: o.pollMs ?? 500,
    settleMs: o.settleMs ?? 2000, settleTimeoutMs: o.settleTimeoutMs ?? 20_000, ledgerDir: o.ledgerDir ?? ledgerDirOf(env),
    log: o.log ?? ((s: string) => { console.log(`[crowd-spawn] ${s}`); }), now: o.now ?? Date.now,
  };
};
type Defaults = ReturnType<typeof defaults>;

async function readPosition(page: PerfPage): Promise<PinState['position']> {
  return ((await page.evaluate(readPinsJs())) as PinState).position;
}

/** Send a `@teleloc` and wait until the server has the player within `tol` of it (same landblock; x / y in the landblock frame). Throws CrowdSpawnError on timeout. */
async function teleportAndWait(page: PerfPage, cmd: string, what: string, o: Defaults, tol: number): Promise<void> {
  const t = parseTeleport(cmd);
  await page.evaluate(sendJs(cmd));
  const deadline = o.now() + o.arriveTimeoutMs;
  for (;;) {
    await page.waitForTimeout(o.pollMs);
    const pos = await readPosition(page);
    // A stand point may be in a landblock other than the scenario's, so the cell is compared by landblock, not by cell: the position is what is judged.
    if (pos && (pos.cellId >>> 16) === (t.cell >>> 16) && Math.abs(pos.x - t.x) <= tol && Math.abs(pos.y - t.y) <= tol) return;
    if (o.now() >= deadline) throw new CrowdSpawnError(`${what}: the teleport never arrived (${cmd}; last position ${JSON.stringify(pos)})`);
  }
}

/**
 * What to append to a "never settled" failure: which crowd spot the scenario is at (crowd-spots.ts) and how many creatures of the crowd's wcids stand in the area that
 * this crowd's own ledger does not list, i.e. another job's creatures (or natural ones). Best effort: a failed read says so instead of hiding the original error.
 */
async function collisionDiagnosis(page: PerfPage, s: PerfScenario, o: Defaults, origin: Origin, wcids: ReadonlySet<number>, radius: number): Promise<string> {
  const spot = crowdSpotOfCrowdId(s.population.crowdId);
  const where = spot === null ? `crowd ${s.population.crowdId ?? s.name}` : `crowd spot ${spot} (CROWD_SPOT)`;
  try {
    const inArea = (await readPopulationTask(page)).objects.filter((p) => isDynamic(p) && wcids.has(p.wcid) && Math.hypot(p.x - origin.wx, p.z - origin.wz) <= radius);
    const mine = new Set(ledgerPresent(inArea, readLedger(ledgerNameOf(s), o.ledgerDir)).map((e) => e.guid));
    const foreign = inArea.filter((p) => !mine.has(p.guid >>> 0)).length;
    return `; ${where}: ${inArea.length} creature(s) of the crowd wcids within ${radius} m, ${foreign} foreign (not in this ledger); another crowd job at the same spot is the usual cause`;
  } catch (e) {
    return `; ${where}: the foreign-object count could not be read (${e instanceof Error ? e.message : String(e)})`;
  }
}

/**
 * Wait until the crowd's own population stops changing: `stable` equal reads in a row (settlePopulation) of the dynamic objects of the spawn wcids within
 * crowdRadiusM of the scenario position. The client streams objects in AFTER an arrival or a teleport, so a read taken at once sees a crowd that is not
 * there YET: planning on it would double a crowd that is already standing, and a "seen" snapshot taken on it would mistake an old object for a new one.
 * Throws CrowdSpawnError when it never settles within settleTimeoutMs.
 */
async function settleCrowd(page: PerfPage, s: PerfScenario, o: Defaults, what: string, stable: number): Promise<Fingerprint> {
  const origin = scenarioOrigin(s);
  const wcids = new Set(crowdWcids(s));
  const radius = crowdRadiusM(s);
  const r = await settlePopulation({
    read: async () => fingerprint((await readPopulationTask(page)).objects.filter((p) => isDynamic(p) && wcids.has(p.wcid)), { x: origin.wx, z: origin.wz }, radius),
    sleep: (ms) => page.waitForTimeout(ms), now: o.now, intervalMs: o.settleMs, timeoutMs: o.settleTimeoutMs, stable,
  });
  if (!r.settled) throw new CrowdSpawnError(`${what}: the crowd area never settled (its object count kept changing for ${o.settleTimeoutMs} ms)${await collisionDiagnosis(page, s, o, origin, wcids, radius)}`);
  return r.fingerprint!;
}

export interface CrowdSpawnResult { planned: number; already: number; spawned: number; ms: number; lifespanS?: number }

/**
 * Put the scenario's crowd in place. The player must already be at the scenario position (gotoScenarioTask calls this right after the arrival).
 * Settles the crowd area first, reads what is already there and spawns only the shortfall (planShortfall); every spawn is confirmed by a NEW object of its
 * wcid appearing within NEW_OBJECT_MATCH_M of its spot (after a settle at the stand point) and its guid goes into the ledger BEFORE the next spot; the
 * character is returned to the scenario position and the whole plan is verified at the end, TWO-SIDED (too many is as wrong as too few). Any step that
 * does not happen throws CrowdSpawnError: a crowd that is quietly short, or quietly doubled, would make the measurement about a different scene.
 */
export async function spawnCrowdTask(page: PerfPage, s: PerfScenario, opts: CrowdOpts = {}): Promise<CrowdSpawnResult> {
  const o = defaults(opts);
  const t0 = o.now();
  if (!s.population.spawn?.length) return { planned: 0, already: 0, spawned: 0, ms: 0 };
  const problems = crowdPlanProblems(s);
  if (problems.length) throw new CrowdPlanError(`${s.name}: the spawn plan is not sound:\n  ${problems.slice(0, 5).join('\n  ')}${problems.length > 5 ? `\n  (+${problems.length - 5} more)` : ''}`);
  await assertLocalCrowdPage(page); // pure plan check first (it touches no page), then the page's own connection, before the first command
  const planned = planSpawns(s);
  // Three equal reads: two equal EMPTY reads are what a client that has not streamed the area in yet gives.
  await settleCrowd(page, s, o, `${s.name}: before planning`, 3);
  const pop = await readPopulationTask(page);
  let ledger = readLedger(ledgerNameOf(s), o.ledgerDir);
  const sf = planShortfall(s, crowdScope(s, pop.objects, ledger));
  const already = planned.length - sf.missing.length;
  o.log(`${s.name}: ${planned.length} planned, ${sf.missing.length} to spawn (${Object.entries(sf.have).map(([w, n]) => `wcid ${w}: ${n}/${sf.need[Number(w)]}`).join(', ')}); lifespan ${o.lifespanS} s`);
  for (const [w, n] of Object.entries(sf.extra)) if (n > 0) o.log(`${s.name}: wcid ${w} has ${n} more than planned within the crowd radius (left alone; the end check will fail until they are removed: perf-world-reset --crowd ${s.name} --sweep)`);
  let done = 0;
  for (const spot of sf.missing) {
    const label = `${s.name}: spot ${spot.entry}.${spot.index} (wcid ${spot.wcid})`;
    let standCmd: string;
    if (spot.stand) standCmd = spot.stand.teleloc; // explicit: its own cell, height and heading, no terrain read
    else {
      const stand = standPoint(spot, s.heading);
      const z = (await page.evaluate(terrainZJs(stand.wx, stand.wz))) as number | null;
      if (z === null) throw new CrowdSpawnError(`${label}: no terrain height at the stand point (world ${stand.wx.toFixed(1)}, ${stand.wz.toFixed(1)}): the landblock is not loaded`);
      const c = worldToCell(stand.wx, stand.wz);
      standCmd = telelocFor(c.cell, c.x, c.y, z, s.heading);
    }
    await teleportAndWait(page, standCmd, label, o, STAND_TOLERANCE_M);
    await settleCrowd(page, s, o, label, 2);
    const seen = new Set((await readPopulationTask(page)).objects.filter((p) => p.wcid === spot.wcid).map((p) => p.guid >>> 0));
    await page.evaluate(sendJs(spawnCommand(spot.wcid, o.lifespanS)));
    const deadline = o.now() + o.createTimeoutMs;
    for (;;) {
      await page.waitForTimeout(o.pollMs);
      const fresh = (await readPopulationTask(page)).objects.find((p) => p.wcid === spot.wcid && isDynamic(p) && !seen.has(p.guid >>> 0) && Math.hypot(p.x - spot.wx, p.z - spot.wz) <= NEW_OBJECT_MATCH_M);
      if (fresh) {
        // Written NOW, before the next spot: a throw two spots later must not lose the guid (the cleanup deletes what the ledger lists).
        ledger = [...ledger.filter((e) => e.guid !== (fresh.guid >>> 0)), { guid: fresh.guid >>> 0, wcid: fresh.wcid }];
        writeLedger(ledgerNameOf(s), o.ledgerDir, ledger);
        break;
      }
      if (o.now() >= deadline) throw new CrowdSpawnError(`${label}: no new object of wcid ${spot.wcid} appeared within ${NEW_OBJECT_MATCH_M} m of (${spot.wx.toFixed(1)}, ${spot.wz.toFixed(1)}) after ${spawnCommand(spot.wcid, o.lifespanS)} (is the account Developer or Admin, and is the wcid a creature the server may create?)`);
    }
    done++;
  }
  // Back to the scenario position: the pins and the measurement are taken from there.
  if (sf.missing.length > 0) {
    await page.evaluate(sendJs(s.teleport));
    const deadline = o.now() + o.arriveTimeoutMs;
    for (;;) {
      await page.waitForTimeout(o.pollMs);
      if (atTeleportTarget(s.teleport, await readPosition(page))) break;
      if (o.now() >= deadline) throw new CrowdSpawnError(`${s.name}: the teleport back to the scenario position never arrived (within ${ARRIVE_TOLERANCE_M} m of ${s.teleport})`);
    }
    await settleCrowd(page, s, o, `${s.name}: after spawning`, 2);
  }
  // The whole plan, verified TWO-SIDED: the client must hold every planned object (they stream back in after the teleport home) and no more of them.
  const verifyDeadline = o.now() + o.createTimeoutMs;
  for (;;) {
    const after = planShortfall(s, crowdScope(s, (await readPopulationTask(page)).objects, ledger));
    const off = Object.keys(after.need).map(Number).filter((w) => after.have[w] !== after.need[w]);
    if (off.length === 0) break;
    if (o.now() >= verifyDeadline) throw new CrowdSpawnError(`${s.name}: the crowd is not what the plan says after spawning: ${off.map((w) => `wcid ${w} ${after.have[w]}/${after.need[w]} (${after.have[w] > after.need[w] ? 'too many' : 'too few'})`).join(', ')}`);
    await page.waitForTimeout(o.pollMs);
  }
  return { planned: planned.length, already, spawned: done, ms: o.now() - t0, lifespanS: o.lifespanS };
}

const presentJs = (g: number): string => `(() => { const ac = window.__ac; return !!(ac && ((ac.serverObjectManager && ac.serverObjectManager.getObject && ac.serverObjectManager.getObject(${g})) || (ac.playerState && ac.playerState.inventory && ac.playerState.inventory.getItem && ac.playerState.inventory.getItem(${g})))); })()`;
/** The guid whose examination window is up (GameUI.examinedGuid, set when the server's appraisal for it arrives): a number, null for none, 'n/a' when this build does not expose it. */
const examinedJs = "(() => { const ui = window.__ac && window.__ac.gameUI; if (!ui || !('examinedGuid' in ui)) return 'n/a'; const g = ui.examinedGuid; return typeof g === 'number' ? g >>> 0 : null; })()";

/**
 * Delete objects through ACE's `@delete` (Envoy), which acts on the APPRAISED object: clear the target, appraise, CONFIRM the appraisal is for this guid,
 * delete, wait until gone. A `@delete` that lands on whatever else was appraised would remove the wrong object, so when the examination window does not
 * show `g` within ~3 s the guid is skipped and nothing is sent. (When the build exposes no examined guid at all - 'n/a' - it falls back to the fixed wait
 * and says so once.) The string-only form of game-session's deleteObjects (the perf pages only have evaluate(js)). Returns how many left the client's list.
 */
export async function deleteGuidsTask(page: PerfPage, guids: readonly number[], log: (s: string) => void = () => undefined): Promise<number> {
  if (guids.length > 0) await assertLocalCrowdPage(page);
  let removed = 0;
  let warnedNa = false;
  for (const g of guids) {
    if (!(await page.evaluate(presentJs(g)))) continue;
    await page.evaluate('(() => { const ui = window.__ac && window.__ac.gameUI; if (ui) { ui.hudState.target = null; ui.updateHUD(); } })()');
    await page.waitForTimeout(400);
    await page.evaluate(`window.__ac && window.__ac.identifyObject && window.__ac.identifyObject(${g})`);
    await page.waitForTimeout(900);
    let shown: unknown = null;
    for (let i = 0; i < 6; i++) {
      shown = await page.evaluate(examinedJs);
      if (shown === 'n/a' || shown === g) break;
      await page.waitForTimeout(500);
    }
    if (shown === 'n/a') { if (!warnedNa) { log('this build exposes no examined guid: @delete targets the appraisal on the fixed wait alone'); warnedNa = true; } }
    else if (shown !== g) {
      log(`0x${g.toString(16)} skipped: the appraised object is ${typeof shown === 'number' ? `0x${shown.toString(16)}` : 'none'}, not the target (no @delete sent)`);
      continue;
    }
    await page.evaluate("window.acDebug && window.acDebug.admin && window.acDebug.admin('@delete')");
    for (let i = 0; i < 12 && (await page.evaluate(presentJs(g))); i++) await page.waitForTimeout(500);
    if (await page.evaluate(presentJs(g))) log(`0x${g.toString(16)} still present after @delete`);
    else removed++;
  }
  return removed;
}

export interface CrowdCleanupResult { removed: number; remaining: number; passes: number; ms: number; /** Crowd-wcid dynamic objects near the spot that are NOT in the ledger (left alone). */ unledgered: number }

async function returnToScenario(page: PerfPage, s: PerfScenario, o: Defaults): Promise<void> {
  if (!atTeleportTarget(s.teleport, await readPosition(page))) await teleportAndWait(page, s.teleport, `${s.name}: cleanup`, o, ARRIVE_TOLERANCE_M);
}

/** Drop the ledger entries the client no longer holds (deleted, or expired by lifespan); returns what is left. */
function pruneLedger(name: string, dir: string, objects: readonly PopObject[], ledger: readonly LedgerEntry[]): LedgerEntry[] {
  const left = ledgerPresent(objects, ledger);
  if (left.length !== ledger.length) writeLedger(name, dir, left);
  return left;
}

/**
 * Remove what THIS TOOL spawned: the ledger's guids (written per confirmed spawn) that the client still holds with the same wcid. Nothing else is ever
 * deleted, so a same-wcid object somebody placed in the area survives (perf-world-reset --crowd <name> --sweep is the explicit way to take those too).
 * Settles the crowd area first (the client streams objects in after the teleport home), then repeats until a pass finds nothing (at most `passes`).
 * Teleports back to the scenario first when the player is elsewhere (a run that failed part-way). Never throws for a stubborn object (the lifespan expires
 * it); it reports `remaining`.
 */
export async function cleanupCrowdTask(page: PerfPage, s: PerfScenario, opts: CrowdOpts & { passes?: number } = {}): Promise<CrowdCleanupResult> {
  const o = defaults(opts);
  const t0 = o.now();
  if (crowdWcids(s).length === 0) return { removed: 0, remaining: 0, passes: 0, ms: 0, unledgered: 0 };
  await assertLocalCrowdPage(page);
  await returnToScenario(page, s, o);
  await settleCrowd(page, s, o, `${s.name}: cleanup`, 3);
  let ledger = readLedger(ledgerNameOf(s), o.ledgerDir);
  let removed = 0, passes = 0;
  const maxPasses = opts.passes ?? 4;
  for (; passes < maxPasses; passes++) {
    const objects = (await readPopulationTask(page)).objects;
    const targets = ledgerPresent(objects, ledger);
    if (targets.length === 0) break;
    removed += await deleteGuidsTask(page, targets.map((e) => e.guid), o.log);
    ledger = pruneLedger(ledgerNameOf(s), o.ledgerDir, (await readPopulationTask(page)).objects, ledger);
  }
  const objects = (await readPopulationTask(page)).objects;
  ledger = pruneLedger(ledgerNameOf(s), o.ledgerDir, objects, ledger);
  const remaining = ledger.length;
  const ours = new Set(ledger.map((e) => e.guid));
  const unledgered = selectCrowdGuids(objects, s).filter((g) => !ours.has(g)).length;
  o.log(`${s.name}: removed ${removed} spawned object(s) in ${passes} pass(es); ${remaining} still listed${unledgered > 0 ? `; ${unledgered} crowd-wcid object(s) near the spot are not in the ledger and were left alone (perf-world-reset --crowd ${s.name} --sweep removes them)` : ''}`);
  return { removed, remaining, passes, ms: o.now() - t0, unledgered };
}

/**
 * The explicit wide net (perf-world-reset --crowd <name> --sweep): delete EVERY dynamic object of the scenario's spawn wcids within crowdRadiusM of the
 * scenario position (selectCrowdGuids), ledger or not. It also removes an object somebody else placed, which is why it is never part of a run's cleanup.
 */
export async function sweepCrowdTask(page: PerfPage, s: PerfScenario, opts: CrowdOpts & { passes?: number } = {}): Promise<CrowdCleanupResult> {
  const o = defaults(opts);
  const t0 = o.now();
  if (crowdWcids(s).length === 0) return { removed: 0, remaining: 0, passes: 0, ms: 0, unledgered: 0 };
  await assertLocalCrowdPage(page);
  await returnToScenario(page, s, o);
  await settleCrowd(page, s, o, `${s.name}: sweep`, 3);
  let removed = 0, passes = 0;
  const maxPasses = opts.passes ?? 4;
  for (; passes < maxPasses; passes++) {
    const guids = selectCrowdGuids((await readPopulationTask(page)).objects, s);
    if (guids.length === 0) break;
    removed += await deleteGuidsTask(page, guids, o.log);
  }
  const objects = (await readPopulationTask(page)).objects;
  const remaining = selectCrowdGuids(objects, s).length;
  pruneLedger(ledgerNameOf(s), o.ledgerDir, objects, readLedger(ledgerNameOf(s), o.ledgerDir));
  o.log(`${s.name}: swept ${removed} object(s) in ${passes} pass(es); ${remaining} still listed`);
  return { removed, remaining, passes, ms: o.now() - t0, unledgered: 0 };
}

/** The end-of-run cleanup every perf tool calls: a no-op for a scenario with no spawn or when PERF_CROWD_KEEP=1 (the overnight runner may leave the crowd for the next session; the lifespan expires it). Never throws. */
export async function cleanupCrowdIfAny(page: PerfPage, s: PerfScenario, log: (s: string) => void = (m) => { console.log(`[crowd-spawn] ${m}`); }, env: NodeJS.ProcessEnv = process.env): Promise<CrowdCleanupResult | null> {
  if (!s.population.spawn?.length) return null;
  if (env.PERF_CROWD_KEEP === '1') { log(`${s.name}: PERF_CROWD_KEEP=1, the spawned crowd is left standing (it expires after its lifespan, ${crowdLifespanS(env)} s)`); return null; }
  try { return await cleanupCrowdTask(page, s, { log, env }); } catch (e) { log(`${s.name}: the cleanup failed (${(e as Error).message}); the spawns expire after ${crowdLifespanS(env)} s or run perf-world-reset --crowd ${s.name}`); return null; }
}


// ---------------------------------------------------------------------------------------------------------------------
// The stationarity gate: did the crowd stay where it was put?

/**
 * How far (m, horizontal) a crowd member may drift between the start and the end of a session and still count as standing still. A creature that walked,
 * was pushed or was killed makes the frames of a later slice a measurement of a different scene than the earlier ones, so the run is untrusted. A little slack
 * for the physics settling a body onto the ground (that is vertical, not read here) and a position that jitters by a few centimetres.
 */
export const STATIONARY_TOL_M = 0.5;

/** The crowd's members as the client held them at one moment: the ledger's guids still present with the same wcid, positions in world metres. */
export interface CrowdSnapshot {
  members: PopObject[];
  /** population.ts's position hash over the members, relative to the scenario position (1 m rounding). Recorded for the log; the verdict below is the exact displacement. */
  posHash: string;
  /** Only for a density scenario (population.fixed): how many creatures the plan lists. A snapshot that found fewer is judged not stationary (the realm is not the one the plan describes). */
  planned?: number;
  /** Only for a density scenario: the planned spots no creature of the right wcid stands on (index into the plan, wcid, world x / z): what a tolerated shortfall was. */
  emptySpots?: EmptySpot[];
}

/** A planned density spot with nobody on it. */
export interface EmptySpot { index: number; wcid: number; x: number; z: number }

/**
 * How many planned density creatures may be missing without invalidating a run (owner ruling 2026-12-09: about 2 percent missing is the world content's own state, not a broken run):
 * max(1, floor(3 percent of the plan)): 1 for 50, 3 for 100 and 120. More than that refuses (the realm is not the one the plan describes).
 */
export function maxMissingPlanned(planned: number): number { return Math.max(1, Math.floor((planned * 3) / 100)); }

/** `index (wcid W at x, z)` for a log line. */
export function describeEmptySpots(spots: readonly EmptySpot[]): string { return spots.map((e) => `#${e.index} wcid ${e.wcid} at (${e.x.toFixed(2)}, ${e.z.toFixed(2)})`).join('; '); }

export interface StationarityVerdict {
  stationary: boolean;
  /** Members at the start / at the end. */
  startCount: number;
  endCount: number;
  startHash: string;
  endHash: string;
  hashesEqual: boolean;
  /** Members that moved further than the tolerance, with how far. */
  moved: { guid: number; wcid: number; distM: number }[];
  /** Guids at the start that are gone at the end, and guids at the end that were not there at the start. */
  missing: number[];
  added: number[];
  maxMoveM: number;
  /** Density scenarios: how many of the plan's creatures were found at the start and how many the plan lists (found < planned is a tolerated shortfall, see maxMissingPlanned), and the empty spots. */
  found?: number;
  planned?: number;
  emptySpots?: EmptySpot[];
  reasons: string[];
}

/** The crowd of `s` in `objects`: ledger members only (guid and wcid), with the hash of their positions about the scenario position. Pure. */
export function crowdSnapshotOf(s: Pick<PerfScenario, 'teleport' | 'heading' | 'population'>, objects: readonly PopObject[], ledger: readonly LedgerEntry[]): CrowdSnapshot {
  const mine = new Set(ledgerPresent(objects, ledger).map((e) => e.guid));
  const members = objects.filter((o) => mine.has(o.guid >>> 0)).map((o) => ({ guid: o.guid >>> 0, wcid: o.wcid, x: o.x, z: o.z }));
  const o = scenarioOrigin(s);
  return { members, posHash: fingerprint(members, { x: o.wx, z: o.wz }, Number.POSITIVE_INFINITY).posHash };
}

/**
 * Whether the crowd at the end of a session is the crowd at its start: the same guids (none missing, none added) each within `tolM` of where it began. Pure.
 * The verdict is the exact displacement, not the hash equality: a member standing on a half-metre edge flips its rounded cell between two reads (population.ts
 * documents it) and would read as movement.
 */
export function judgeStationarity(start: CrowdSnapshot, end: CrowdSnapshot, tolM: number = STATIONARY_TOL_M): StationarityVerdict {
  const at = new Map(start.members.map((m) => [m.guid >>> 0, m]));
  const now = new Map(end.members.map((m) => [m.guid >>> 0, m]));
  const missing = [...at.keys()].filter((g) => !now.has(g)).sort((a, b) => a - b);
  const added = [...now.keys()].filter((g) => !at.has(g)).sort((a, b) => a - b);
  const moved: StationarityVerdict['moved'] = [];
  let maxMoveM = 0;
  for (const [g, a] of at) {
    const b = now.get(g);
    if (!b) continue;
    const d = Math.hypot(b.x - a.x, b.z - a.z);
    maxMoveM = Math.max(maxMoveM, d);
    if (d > tolM) moved.push({ guid: g, wcid: a.wcid, distM: d });
  }
  moved.sort((x, y) => y.distM - x.distM);
  const reasons: string[] = [];
  if (start.members.length === 0) reasons.push('the crowd was empty at the start (nothing to judge)');
  else if (start.planned !== undefined && start.planned - start.members.length > maxMissingPlanned(start.planned)) reasons.push(`only ${start.members.length} of the ${start.planned} planned density creatures were found at the start, more than the ${maxMissingPlanned(start.planned)} missing that are tolerated (is the density realm loaded?)`);
  if (moved.length) reasons.push(`${moved.length} member(s) moved more than ${tolM} m (largest ${moved[0].distM.toFixed(2)} m, guid 0x${moved[0].guid.toString(16)})`);
  if (missing.length) reasons.push(`${missing.length} member(s) gone since the start`);
  if (added.length) reasons.push(`${added.length} member(s) appeared since the start`);
  return {
    stationary: reasons.length === 0, startCount: start.members.length, endCount: end.members.length, startHash: start.posHash, endHash: end.posHash,
    hashesEqual: start.posHash === end.posHash, moved, missing, added, maxMoveM,
    ...(start.planned !== undefined ? { found: start.members.length, planned: start.planned, emptySpots: start.emptySpots ?? [] } : {}), reasons,
  };
}

/** Whether a scenario's creatures are fixed world content (population.fixed): a density realm, no spawn and no ledger. */
export const hasFixedCrowd = (s: { population: { fixed?: unknown[] } }): boolean => (s.population.fixed?.length ?? 0) > 0;

/**
 * The density creatures among `objects`: the stationarity gate's members for a scenario with `population.fixed`. They are static world content, so there is no ledger and no guid band
 * to go by; a natural creature of the same wcid stands within a few metres of a planned spot (the pack's own generator), so wcid and count alone are not enough. Each planned spot takes the
 * NEAREST object of its wcid within NEW_OBJECT_MATCH_M, one object per spot: all (spot, object) pairs of one wcid are sorted by distance and taken greedily, so a density creature
 * standing on its spot always beats a natural one a few metres off. Spots with no object in reach match nothing (the snapshot's `planned` then exceeds its members). Pure.
 */
export function fixedCrowdMembers(s: Pick<PerfScenario, 'teleport' | 'heading' | 'population'>, objects: readonly PopObject[]): PopObject[] { return fixedCrowdMatch(s, objects).members; }

/** fixedCrowdMembers plus the planned spots nobody was matched to. Pure. */
export function fixedCrowdMatch(s: Pick<PerfScenario, 'teleport' | 'heading' | 'population'>, objects: readonly PopObject[]): { members: PopObject[]; empty: EmptySpot[] } {
  const spots = planSpawns({ teleport: s.teleport, heading: s.heading, population: { ...s.population, spawn: s.population.fixed } });
  const pairs: { spot: number; obj: number; d: number }[] = [];
  spots.forEach((sp, i) => objects.forEach((o, j) => {
    if (o.wcid !== sp.wcid) return;
    const d = Math.hypot(o.x - sp.wx, o.z - sp.wz);
    if (d <= FIXED_MATCH_M) pairs.push({ spot: i, obj: j, d });
  }));
  pairs.sort((a, b) => a.d - b.d || a.spot - b.spot || a.obj - b.obj);
  const spotDone = new Set<number>(), objDone = new Set<number>();
  const out: PopObject[] = [];
  for (const p of pairs) {
    if (spotDone.has(p.spot) || objDone.has(p.obj)) continue;
    spotDone.add(p.spot); objDone.add(p.obj);
    const o = objects[p.obj];
    out.push({ guid: o.guid >>> 0, wcid: o.wcid, x: o.x, z: o.z });
  }
  const empty = spots.flatMap((sp, i) => (spotDone.has(i) ? [] : [{ index: i, wcid: sp.wcid, x: sp.wx, z: sp.wz }]));
  return { members: out, empty };
}

/** The density crowd of `s` in `objects` as a snapshot (members by planned position, `planned` = the plan's size). Pure. */
export function fixedCrowdSnapshotOf(s: Pick<PerfScenario, 'teleport' | 'heading' | 'population'>, objects: readonly PopObject[]): CrowdSnapshot {
  const { members, empty } = fixedCrowdMatch(s, objects);
  const o = scenarioOrigin(s);
  const planned = (s.population.fixed ?? []).reduce((n, e) => n + (e.offsets?.length ?? 0), 0);
  return { members, posHash: fingerprint(members, { x: o.wx, z: o.wz }, Number.POSITIVE_INFINITY).posHash, planned, emptySpots: empty };
}

/**
 * A COMBAT density scenario's members, remembered by guid. The pack walks to the character, so matching by planned spot (fixedCrowdMembers) would lose every creature that left its spot: the FIRST
 * read of a run matches by spot and remembers the guids, every later read is those guids wherever they stand now. goto seeds the memory (seedFixedCrowdMemory) right after the arrival and BEFORE the fight starts, while every creature still stands on its spot,
 * and resets it first, so a scenario object reused by a second run starts over. A natural creature of the same wcid that wanders onto a vacated spot is never a member: only seeded guids count.
 */
const fixedCombatGuids = new WeakMap<object, Set<number>>();
const fixedCombatEmpty = new WeakMap<object, EmptySpot[]>();
export function resetFixedCrowdMemory(s: object): void { fixedCombatGuids.delete(s); fixedCombatEmpty.delete(s); }

/** Seed (after a reset) the combat member set from `objects`, read BEFORE the fight: the planned spot within FIXED_MATCH_M -> guid. Returns the pre-fight snapshot. */
export function seedFixedCrowdMemory(s: PerfScenario, objects: readonly PopObject[]): CrowdSnapshot {
  resetFixedCrowdMemory(s);
  return fixedSnapshotFor(s, objects);
}

/** The snapshot of a scenario with population.fixed: by planned spot for a standing crowd; for a combat one the first read by spot (and remembered), later reads by the remembered guids. */
export function fixedSnapshotFor(s: PerfScenario, objects: readonly PopObject[]): CrowdSnapshot {
  const first = fixedCrowdSnapshotOf(s, objects);
  if (s.population.combat !== true) return first;
  const known = fixedCombatGuids.get(s);
  if (!known) { fixedCombatGuids.set(s, new Set(first.members.map((m) => m.guid >>> 0))); fixedCombatEmpty.set(s, first.emptySpots ?? []); return first; }
  const members = objects.filter((o) => known.has(o.guid >>> 0)).map((o) => ({ guid: o.guid >>> 0, wcid: o.wcid, x: o.x, z: o.z }));
  const org = scenarioOrigin(s);
  return { members, posHash: fingerprint(members, { x: org.wx, z: org.wz }, Number.POSITIVE_INFINITY).posHash, planned: first.planned, emptySpots: fixedCombatEmpty.get(s) ?? [] };
}

/** Read the crowd now: the scenario's ledger members the client holds (page task), or the density creatures at their planned spots (population.fixed). Null for a scenario with neither. */
export async function snapshotCrowdTask(page: PerfPage, s: PerfScenario, opts: { ledgerDir?: string; env?: NodeJS.ProcessEnv } = {}): Promise<CrowdSnapshot | null> {
  if (hasFixedCrowd(s)) return fixedSnapshotFor(s, (await readPopulationTask(page)).objects);
  if (!hasCrowd(s)) return null;
  const dir = opts.ledgerDir ?? ledgerDirOf(opts.env ?? process.env);
  return crowdSnapshotOf(s, (await readPopulationTask(page)).objects, readLedger(ledgerNameOf(s), dir));
}
