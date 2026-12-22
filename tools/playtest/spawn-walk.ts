/**
 * Strict playtest: walking to a baked spawn instead of asking the server where a target is (the executor's `navto npc` + `travel` pair).
 *
 * The playbook's `spawns` (playbook.ts) say where each wcid appears in the world. When the body already stands in an area that holds a spawn of the target, the client picks
 * the nearest one and walks there with its own walker, which routes through doorways and counts arrival only on actually getting there. The server's `navto` is kept for what the
 * client cannot know: the portal route between areas. Everything here is pure; the executor does the calls (executor.ts `bakedWalk`).
 *
 * The rules, all generic (no wcid, guide, landblock or coordinate appears in this file):
 * - Realm: the client cannot know its own realm (main.ts: the nav radar feed's `playerRealm` is null), so only `realm: 0` spawns are used, and only for a guide whose own realm is 0
 *   or absent. A guide of another realm keeps the server's navto.
 * - In the area: the spawn's landblock is the body's landblock (the cell graph and the walker's doorway routes are per landblock, and a dungeon is one landblock), or, when both
 *   stand on the landscape (cell index below 0x100), the spawn is within OUTDOOR_REACH_M of the body: one landblock's width, which the walker crosses over open ground.
 * - Reachable on foot: a spawn the page says no walk reaches (ROUTE_UNREACHABLE: both ends rooms of one landblock, a whole cell graph, no route: a part of a dungeon joined to the body's
 *   only by an in-dungeon portal) is dropped, and the server's navto, which knows the portal, handles it. A spawn whose route could not be measured is walked as a straight line only
 *   on the landscape (both ends outdoors); indoors "no verdict" is not "no walls", so it is left to the server too.
 * - Live first (WaffleACE #2798): a spawn marked `eventOnly` exists only while a world event runs. Among all the listed wcids' spawns of the realm only the live ones are used
 *   when any exists (even one outside the area: then the server's navto handles the trip); the event-only ones are the fallback when no live one exists at all, and the walk's
 *   note says so (`spawnWalkNote`). `liveNavto` applies the same preference to the wcid list the server's own navto is asked.
 * - Which one: the shortest walking route on the cell graph (the page's `routeLengths`, cellPath.ts findRoute), the straight distance for a spawn it cannot measure. A spawn with a
 *   measured route always beats one without (no doorway route, or a landscape pair, which is a straight walk anyway), then the straight distance orders the rest.
 */
import type { LeverPoint } from './lever-doors.ts';
import { isEventOnlySpawn, type PlaybookSpawn, type SpawnMap } from './playbook.ts';

/** How far apart two landscape points may be and still count as one area: a landblock's width (192 m). */
export const OUTDOOR_REACH_M = 192;
/** At most this many of the nearest-by-straight-line spawns have their route measured; the measure is a graph search per spawn. */
export const MAX_ROUTE_MEASURED = 12;
/**
 * A spawn with no measured route (a landscape pair, or no doorway route) is walked as a straight line with only local avoidance, so one this far above or below the body
 * (another storey, a ledge, a balcony) is left to the server's route. 6 m is one storey (the academy-style lofts stand 6.8 m over their hall) less a margin: a gentle slope
 * over a landblock's width (6 m in 192 m is under 2 degrees) still passes.
 */
export const UNMEASURED_DZ_M = 6;
/** routeLengths' answer for a spawn no walk reaches (AgentApi.ROUTE_UNREACHABLE, the same value). */
export const ROUTE_UNREACHABLE = -1;
/** What a walk's note adds when the spawn walked to is event-only. */
export const EVENT_ONLY_NOTE = ', event-only: no live spawn exists, it appears only while a world event runs';
/** A spawn is walked to within this many metres (the same reach as ac_walk_to's default for a creature). */
export const SPAWN_WITHIN_M = 3;

const LANDBLOCK_M = 192;

/** The body or a spawn as a landblock-local point with its cell (the frame of the playbook's lever openers). */
export type CellPoint = LeverPoint;

/** `navto npc 12,34` -> [12, 34]. Null for any other verb (a step, set, loc or item) and for a list with anything but positive integers. */
export function navtoNpcWcids(verb: string): number[] | null {
  const m = /^navto npc ([0-9]+(?:,[0-9]+)*)$/.exec(verb.trim());
  if (m === null) return null;
  const ids = m[1].split(',').map(Number);
  return ids.every((n) => Number.isSafeInteger(n) && n > 0) ? ids : null;
}

/** Whether a guide of this realm may walk by baked spawn: realm 0 or none. The client does not know its own realm, so any other realm keeps the server's navto. */
export const realmAllowsSpawnWalk = (guideRealm: number | undefined): boolean => guideRealm === undefined || guideRealm === 0;

const isIndoor = (cell: number): boolean => (cell & 0xffff) >= 0x100;
const lbOf = (cell: number): number => cell >>> 16;
const globalOf = (p: CellPoint): { x: number; y: number } => ({ x: ((p.cell >>> 24) & 0xff) * LANDBLOCK_M + p.x, y: ((p.cell >>> 16) & 0xff) * LANDBLOCK_M + p.y });

/** The straight distance between two points, metres, across landblocks (a floor's height counts). */
export function straightM(a: CellPoint, b: CellPoint): number {
  const ga = globalOf(a), gb = globalOf(b);
  return Math.hypot(ga.x - gb.x, ga.y - gb.y, a.z - b.z);
}

/** Whether `spawn` is in the area the body stands in (see the header). */
export function inArea(body: CellPoint, spawn: CellPoint): boolean {
  if (lbOf(body.cell) === lbOf(spawn.cell)) return true;
  if (isIndoor(body.cell) || isIndoor(spawn.cell)) return false;
  const ga = globalOf(body), gb = globalOf(spawn);
  return Math.hypot(ga.x - gb.x, ga.y - gb.y) <= OUTDOOR_REACH_M;
}

/** A baked spawn a walk could go to, with how far it is. */
export interface SpawnCandidate {
  wcid: number;
  spawn: PlaybookSpawn;
  point: CellPoint;
  straightM: number;
  /** The walking route's length in metres, when the page measured one. */
  routeM: number | null;
}

/** A playbook spawn as the walker's point. */
export function spawnPoint(s: PlaybookSpawn): CellPoint {
  return { cell: Number.parseInt(s.cell, 16) >>> 0, x: s.x, y: s.y, z: s.z };
}

/**
 * Every realm-0 spawn of any of `wcids` that is in the body's area, nearest by straight line first (at most `limit`). Empty when the map holds none of them, none is realm 0, or
 * none is in the area. `routeM` is null on all of them: `rankByRoute` fills it.
 */
export function spawnsInArea(map: SpawnMap, wcids: readonly number[], body: CellPoint, limit = MAX_ROUTE_MEASURED): SpawnCandidate[] {
  const out: SpawnCandidate[] = [];
  for (const { wcid, spawn } of spawnPool(map, wcids, 0)) {
    const point = spawnPoint(spawn);
    if (!inArea(body, point)) continue;
    out.push({ wcid, spawn, point, straightM: straightM(body, point), routeM: null });
  }
  return out.sort((a, b) => a.straightM - b.straightM).slice(0, limit);
}

/**
 * Every spawn of any of `wcids` in realm `realm`, in wcid then playbook order: the live ones only when at least one is live (a spawn with no `eventOnly: true`), else all of them
 * (every one is event-only: it is all there is). Empty when none has a spawn in the realm. The one place a destination is chosen between live and event-only spawns.
 */
export function spawnPool(map: SpawnMap, wcids: readonly number[], realm: number): Array<{ wcid: number; spawn: PlaybookSpawn }> {
  const all: Array<{ wcid: number; spawn: PlaybookSpawn }> = [];
  for (const wcid of wcids) for (const spawn of map[String(wcid)] ?? []) if (spawn.realm === realm) all.push({ wcid, spawn });
  return all.some((x) => !isEventOnlySpawn(x.spawn)) ? all.filter((x) => !isEventOnlySpawn(x.spawn)) : all;
}

/**
 * The `navto npc` verb the server is asked, with the wcids that spawn only during an event left out when another listed wcid has a live spawn in the realm (the server picks by
 * route alone and would send the body to a creature that is not there). A wcid with no spawn row stays (nothing is known against it), and so does one with any live row. Unchanged
 * when no listed wcid is live or none is event-only, or the verb is not a `navto npc` list. `eventOnlyAll` is true when no listed wcid has a live spawn and at least one has an
 * event-only one: whichever creature the server picks then exists only while a world event runs.
 * WaffleACE #2798 applies the same rule live on the server; this client copy guards against an older server that still picks an event-only creature.
 */
export function liveNavto(verb: string, map: SpawnMap, realm: number): { verb: string; dropped: number[]; eventOnlyAll: boolean } {
  const wcids = navtoNpcWcids(verb);
  if (wcids === null) return { verb, dropped: [], eventOnlyAll: false };
  const rows = (w: number): PlaybookSpawn[] => (map[String(w)] ?? []).filter((x) => x.realm === realm);
  const isLive = (w: number): boolean => rows(w).some((x) => !isEventOnlySpawn(x));
  const isEvent = (w: number): boolean => rows(w).length > 0 && !isLive(w);
  const anyLive = wcids.some(isLive);
  const anyEvent = wcids.some(isEvent);
  if (!anyLive) return { verb, dropped: [], eventOnlyAll: anyEvent };
  const dropped = wcids.filter(isEvent);
  if (dropped.length === 0) return { verb, dropped: [], eventOnlyAll: false };
  return { verb: `navto npc ${wcids.filter((w) => !isEvent(w)).join(',')}`, dropped, eventOnlyAll: false };
}

/**
 * The candidates with their measured routes (`routes[i]` for `cands[i]`, null when it could not be measured, ROUTE_UNREACHABLE for none reaches it: dropped), best first: a measured route beats an unmeasured one, shorter
 * routes first, then the straight distance. A short or missing `routes` reads as nothing measured.
 */
export function rankByRoute(cands: readonly SpawnCandidate[], routes: ReadonlyArray<number | null | undefined>): SpawnCandidate[] {
  const withRoute = cands.map((c, i) => ({ ...c, routeM: typeof routes[i] === 'number' && Number.isFinite(routes[i]) ? (routes[i] as number) : null }));
  return withRoute.filter((c) => c.routeM !== ROUTE_UNREACHABLE).sort((a, b) => {
    if (a.routeM !== null && b.routeM !== null) return a.routeM - b.routeM || a.straightM - b.straightM;
    if (a.routeM !== null) return -1;
    if (b.routeM !== null) return 1;
    return a.straightM - b.straightM;
  });
}

/**
 * `walked to baked spawn <wcid> at <cell> (<n> m by route)`, or `(<n> m straight)` when no route was measured. A spawn marked event-only (taken because no live one exists) adds
 * `, event-only: no live spawn exists, it appears only while a world event runs`, so a later "absent" failure reads as event-gated.
 */
export function spawnWalkNote(c: SpawnCandidate): string {
  const cell = `0x${(c.point.cell >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
  return `walked to baked spawn ${c.wcid} at ${cell} (${c.routeM !== null ? `${c.routeM.toFixed(1)} m by route` : `${c.straightM.toFixed(1)} m straight`})${isEventOnlySpawn(c.spawn) ? EVENT_ONLY_NOTE : ''}`;
}

/**
 * Whether the walk to `c` may go ahead: it has a measured route, or both the body and the spawn stand on the landscape (a straight walk, which the walker plans itself) and
 * the spawn's height is within UNMEASURED_DZ_M of the body's. An indoor spawn with no measured route (a part-loaded graph, a host that cannot say) is left to the server.
 */
export const walkableUnmeasured = (body: CellPoint, c: SpawnCandidate): boolean =>
  c.routeM !== null || (!isIndoor(body.cell) && !isIndoor(c.point.cell) && Math.abs(c.point.z - body.z) <= UNMEASURED_DZ_M);

/** What a wait for the world to settle reads (the page's `status`, `where` and zone), by port call. */
export interface SettleProbe {
  /** The page's screen: `world`, `portal-space`, ... */
  screen(): Promise<string | null>;
  /** Where the body is (the page's `where`), or null. */
  where(): Promise<{ x: number; y: number; z: number; cell: number } | null>;
  /** The zone feed state (`unknown`, `outside`, `inside`), or null when the page cannot say (then it counts as known). */
  zone(): Promise<string | null>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

/** How far apart two position reads 300 ms apart may be for the body to count as standing still, metres. */
export const SETTLE_STILL_M = 0.5;
export const SETTLE_POLL_MS = 300;

/**
 * Wait until the world is up and stable after a portal: the screen is `world`, the position is the same (cell and within SETTLE_STILL_M) on two reads SETTLE_POLL_MS apart, and
 * the zone is known. Bounded by `timeoutMs`; the answer says what was still missing when it ran out.
 */
export async function waitSettled(p: SettleProbe, timeoutMs: number): Promise<{ ready: true } | { ready: false; why: string }> {
  const end = p.now() + timeoutMs;
  let why = 'not read yet';
  for (;;) {
    const screen = await p.screen();
    if (screen !== 'world') why = `the screen is ${screen ?? 'unknown'}, not the world`;
    else {
      const a = await p.where();
      await p.sleep(SETTLE_POLL_MS);
      const b = await p.where();
      if (a === null || b === null) why = 'the position is not known';
      else if (a.cell !== b.cell || Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) > SETTLE_STILL_M) why = 'the position is still changing';
      else if ((await p.zone()) === 'unknown') why = 'the server has not said which zone this is yet';
      else return { ready: true };
    }
    if (p.now() >= end) return { ready: false, why };
    await p.sleep(SETTLE_POLL_MS);
  }
}
