/**
 * DreamWeave fork, auto-travel: the TravelHost over the headless agent runtime (see travelController.ts).
 *
 * Each navFollow action runs through what the agent runtime already has, the way a route does in the routine engine:
 *  - walk: AgentApi.walkTo to the step's place by precise map coordinates (its stall rules re-plan, open a door within 4 m,
 *    sidestep, and give up on the fifth stall);
 *  - usePortal / talk: walk to within reach of the place when far, then routeNodes.runUseStep (a portal is used until portal space
 *    comes and the arrival; an NPC until it answers), then wait out any teleport;
 *  - recall: a typed command ("/dn") is said and the portal-space trip waited out; a spell goes through routeNodes.runRecall;
 *  - useGem: the carried gem is used by name and the trip waited out. A gem on cooldown is waited out first; a "too busy" or "used too recently" refusal is
 *    waited out and the gem used once more (GEM_COOLDOWN_*). A character moved by something else meanwhile (death, a recall) is `moved`: no use from there.
 * This host only says how its own action went: the trip watch (nav/navWatch.ts) advances the route on a landing, and the
 * controller decides arrival.
 *
 * Realm is not known to the agent runtime, so `position().realm` is null (navFollow then never fails a step on realm).
 */
import { mapCoordsText } from './mapCoords.js';
import type { AgentApi, WalkProgress } from '../../agent/AgentApi.js';
import { runRecall, runUseStep, type NodeCtx } from '../../agent/routeNodes.js';
import type { AgentItem, AgentObject, WalkStopReason } from '../../agent/types.js';
import { type FollowMe, type FollowResult, type GlobalPoint } from '../nav/navFollow.js';
import type { ActionControl, GemAction, HostResult, PortalAction, RecallAction, TalkAction, TravelHost, WalkAction } from './travelController.js';

export interface AgentTravelHostOptions {
  /** Milliseconds on any monotonic clock (default performance.now). */
  now?(): number;
  /** Default: a setTimeout wait. */
  sleep?(ms: number): Promise<void>;
  /** Keep walking when monsters attack (a playtest runner); false (default): the walk stops and the result is `attacked`. */
  runPastAttackers?: boolean;
  /** How close to a portal it is used from, metres (VirindiTank's UsePortalDistance; default 3). */
  usePortalDistance?: number;
  /**
   * Where a portal standing at global metres `at` lands (a full cell id, from the nav route's own portal steps), or null when the nav does not say.
   * `peers` are every portal in view (this one included) with where it stands: a route step belongs to the one portal nearest it, never to its neighbours.
   * walkViaPortals hops a portal only when its landing is in the goal's landblock.
   */
  portalLanding?(portal: { guid: number; name: string }, at: { x: number; y: number; z: number }, peers: Array<{ guid: number; at: { x: number; y: number; z: number } }>): number | null;
  /**
   * The current trip's number. What a hop learns ("this portal leaves the area") is kept only until it changes, so it never carries into another trip or
   * attempt. Absent: the memory lasts as long as the host.
   */
  tripEpoch?(): number;
  /** Receives a use-step trace line (routeNodes UseTrace) as a plain event, for the trip's travel-trace.jsonl. Absent: nothing is traced. */
  trace?(ev: { k: 'use'; [field: string]: unknown }): void;
}

/** A walk to a portal or an NPC starts only when it is farther than this (the use then walks the rest itself). */
export const NEAR_USE_M = 20;
/** How near the first walk to a portal or an NPC aims, metres. */
export const APPROACH_WITHIN_M = 8;
/** How long a talk waits for the NPC to be streamed in. */
export const NPC_FIND_MS = 10_000;
/** After an NPC answered, how long its teleport is waited for. */
export const TALK_TELEPORT_MS = 8000;
/** After a recall command or a gem use, how long portal space is waited for. */
export const ENTER_PORTAL_MS = 15_000;
/** The longest a portal-space trip is waited out (routeNodes PORTAL_TRIP_MAX_MS). */
export const TRIP_MAX_MS = 300_000;
/**
 * A gem's cooldown is waited out for what the client reports as left of it when the wait begins (the bound), then this much more: the server's clock, not
 * ours, judges the next use.
 */
export const GEM_COOLDOWN_MARGIN_MS = 1000;
/**
 * The server says "too busy" BEFORE it starts the gem's cooldown (ACE Gem.OnActivate), so the cooldown's enchantment comes behind the line: after a
 * refusal it is looked for this long. With none by then (an item with no cooldown, or data that never came) the gem is used once more at that point.
 */
export const GEM_COOLDOWN_SEEN_MS = 2000;
/**
 * The two refusals worth waiting out, and nothing that merely starts like them ("You are too busy to receive items from your vault…"): the player is
 * busy (WeenieError YoureTooBusy), or the item's cooldown runs (a transient string, no WeenieError). The suffixes are the agent's own annotations.
 */
const GEM_REFUSAL = /^(You're too busy!|You have used this item too recently)(?: \((?:YoureTooBusy|an attack request, [^()]*)\))?$/;
/** Portals, NPCs and the like within this of the step's place are the step's (metres). */
export const AT_PLACE_M = 15;
/**
 * A walk that has come no nearer its goal than this (metres, 3D) for NO_PROGRESS_MS gives up as stuck. Without it a walk to a goal on another
 * side of a dungeon (no doorway route: the Training Academy's blacksmith room is joined to the training hall only through a portal) searched until
 * the step's own deadline (60 s + 0.5 s per metre) and the trip's budget, 120 s, for a result of "still running".
 */
export const NO_PROGRESS_M = 1.5;
export const NO_PROGRESS_MS = 20_000;
/**
 * Straight-line distance is not the only progress: a doorway route can run well past the straight line and lead away from the goal for a long stretch
 * (a corridor of a few hundred metres to a door 100 m off), and a walk that starts far off spends its first search tiers before it moves at all. The
 * clock therefore also restarts when the body enters a cell it has not been in during this walk, when the doorway route still ahead gets shorter by
 * NO_PROGRESS_M, and when the walk starts a search tier it had not started for that aim (at most NO_PROGRESS_TIER_RESETS times between real gains).
 *
 * A REAL gain is either of two: the straight line to the goal, or the doorway route still ahead, getting NO_PROGRESS_M shorter than ever. The route's
 * best is kept until the walk rules out a doorway it had not before (WalkProgress.routeNews), so a re-plan that flips between two routes, or a length
 * that goes up and down, earns nothing past the best. A route gain also moves the walk's deadline and the controller's (ActionControl.gained), with no
 * ceiling: a way round of hundreds of metres leads away from the goal for minutes.
 *
 * The other signs (a new cell, a search tier, a re-plan) share ONE ceiling, NO_PROGRESS_EXTRA_MAX_MS, on the time they can add in total between real
 * gains, so a walk with nothing but such credits is given up by NO_PROGRESS_MS + NO_PROGRESS_EXTRA_MAX_MS (60 s) after its last real gain (which
 * refills the ceiling and the tier cap): inside the controller's 90 s progress window and the walk's own deadline, where the answer is still one a
 * portal hop reads (HOPPABLE). A later give-up would reach the caller as a timeout, which no hop fixes.
 */
export const NO_PROGRESS_EXTRA_MAX_MS = 40_000;
export const NO_PROGRESS_TIER_RESETS = 6;
/** A walk that fails indoors tries a portal standing this near (metres) first, then re-walks: a dungeon's rooms are often joined only by one. */
export const HOP_PORTAL_MAX_M = 45;
/** How many portals one walk step may hop through. */
export const HOP_MAX = 2;
/** A hop (approach, use, portal trip, walk again) needs at least this much of the step's time left, or it is not started. */
export const HOP_MIN_LEFT_MS = 45_000;
/** A portal on another storey than the body (metres of height apart) is not the way on. */
export const SAME_STOREY_M = 3;
/**
 * The failures a portal can fix, by the texts walkTo gives for them (AgentApi.ts: `no way out of here on foot` 13226, `went round in circles` 12774,
 * the cut-off note `no way on foot to there ... no doorway, stair or ramp` 14541) and this host's own `no nearer the goal`. A body standing in the
 * only doorway (11556), a locked door whose key lies about (11417), a door, stamina, a dialog or a bad step are not, and a hop is a teleport.
 */
export const HOPPABLE = /no way out of here on foot|no way on foot|no nearer the goal|no doorway, stair or ramp|went round in circles/i;
/**
 * A walk that stalled with creatures beside is not a topology cut: bodies hem a walk in, a portal does not get round them, and it can take the body out of
 * the place (StoneTool a1/a2, 2026-12-17: three Tumerok Officers 1.1-2.1 m round, "no nearer the goal", and the nearest portal left the dungeon).
 * noProgress() and the walk's own hemmed-in answer both say "creatures beside" / "hemmed in" when creatures within BODY_NEAR_M stand round the body.
 */
export const NOT_HOPPABLE = /stands in the doorway|\bA .{1,60} lies \d+ m away|creatures beside|hemmed in/;
/** Creatures within this of the body when a walk stalls are what holds it (AgentApi's stall trace lists the same radius). */
export const BODY_NEAR_M = 2.5;
/** How many hemming monsters one walk step fights before it hands back stuck. */
export const HEMMED_FIGHTS_MAX = 4;
/** The longest one fight with a hemming monster is waited for (ms). */
export const HEMMED_FIGHT_MS = 60_000;
/**
 * Whether a hop through a portal that lands in `toCell` stays in the goal's landblock. A known landing decides (never the name: a portal called "Surface"
 * is no match for a name list, DangerousCave, 2026-12-20). A landing the nav does not say (null) is allowed unless the name carries a generic exit word
 * (UNKNOWN_LANDING_EXIT_WORDS): the nav names only the portals on its own route, and the connector and exit portals a failed walk looks at mostly are not.
 */
export function hopStaysInGoalLandblock(toCell: number | null, goalLb: string, name = ''): boolean {
  if (toCell === null) return !UNKNOWN_LANDING_EXIT_WORDS.test(name);
  return `${(toCell >>> 24) & 0xff},${(toCell >>> 16) & 0xff}` === goalLb;
}

/** The fallback for a portal whose landing is unknown: generic words that say a portal leads out of the place (not names of anything in the game). */
export const UNKNOWN_LANDING_EXIT_WORDS = /\b(exit|leave|return|recall|town|surface)\b/i;
/** After a hop that left the area, the portal at the arrival point within this (metres) is used to go back. */
export const HOP_RECOVER_PORTAL_M = 10;
/** The hop's paired portal stands this near (metres, 3D) to where the hop set the body down. */
export const HOP_PAIR_M = 3;

/** What walkTo answers, as far as this host reads it: `teleported` (a portal or other forced move ended the walk; ok) and `reason` (a door the walk stopped at). */
type WalkAnswer = { ok: boolean; message: string; elevated?: boolean; hemmedBy?: Array<{ guid: number; name: string; dist: number }>; attacked?: boolean; aggro?: boolean; teleported?: boolean; viaPortalSpace?: boolean; reason?: WalkStopReason };

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

export function createAgentTravelHost(api: AgentApi, opts: AgentTravelHostOptions = {}): TravelHost {
  const now = opts.now ?? ((): number => performance.now());
  const sleep = opts.sleep ?? defaultSleep;
  const usePortalDistance = opts.usePortalDistance ?? 3;
  // Portals a hop showed to lead out of the goal's area, for the trip they were found in (opts.tripEpoch) and no longer.
  let leavesArea = { epoch: opts.tripEpoch?.() ?? 0, guids: new Set<number>() };
  const leavers = (): Set<number> => {
    const e = opts.tripEpoch?.() ?? 0;
    if (e !== leavesArea.epoch) leavesArea = { epoch: e, guids: new Set<number>() };
    return leavesArea.guids;
  };
  const ctxFor = (ctl: ActionControl): NodeCtx => ({ api, now, sleep, alive: () => ctl.alive(), ...(opts.trace ? { trace: opts.trace } : {}) });

  const me = (): FollowMe | null => {
    const p = api.self()?.pos;
    return p ? { x: p.x, y: p.y, z: p.z, realm: null } : null;
  };
  const entered = (mark: number): boolean => api.status().screen === 'portal-space' || api.eventsSince(mark).some((e) => e.type === 'portal' && /entered/.test(e.text));
  const arrived = (mark: number): boolean => api.eventsSince(mark).some((e) => e.type === 'portal' && /arrived/.test(e.text));
  /** The server's busy or cooldown refusal since `mark`, in its own words, or null. Anchored: a player saying the words starts with their name. */
  const gemRefusal = (mark: number): string | null => {
    for (const e of api.eventsSince(mark)) {
      if (e.type !== 'use-failed' && !(e.type === 'chat' && !e.plugin)) continue;
      const m = GEM_REFUSAL.exec(e.text.replace(/^\(\w+\) /, ''));
      if (m) return m[1]!;
    }
    return null;
  };
  /** Portal space opened since `mark` (the event only: a step may begin while an earlier trip's screen is still up). */
  const portalled = (mark: number): boolean => api.eventsSince(mark).some((e) => e.type === 'portal' && /entered/.test(e.text));
  const died = (mark: number): boolean => api.eventsSince(mark).some((e) => e.type === 'death');
  /** Counts halt() calls: a wait begun before one ends at once. */
  let halts = 0;

  async function until(ctl: ActionControl, done: () => boolean, ms: number, step = 250): Promise<boolean> {
    const end = now() + ms;
    while (!done()) {
      if (!ctl.alive() || now() >= end) return done();
      await sleep(step);
    }
    return true;
  }

  /** After the trip began: waits for the arrival (the portal-space screen ends and the arrival line comes). */
  async function waitArrival(ctl: ActionControl, mark: number): Promise<void> {
    await until(ctl, () => arrived(mark) && api.status().screen !== 'portal-space', TRIP_MAX_MS);
  }

  const classifyWalk = (r: WalkAnswer): FollowResult => {
    if (r.ok) return 'ok';
    if (r.attacked || r.aggro) return 'attacked';
    if (r.elevated) return 'elevated';
    return /\btimed out\b/i.test(r.message) ? 'timeout' : 'stuck';
  };

  /**
   * A walk by map coordinates, to the step's place. `cell` is the step's own cell (0 or absent: unknown): with it the walk is handed the cell and the exact
   * point as its goal (WalkOptions.knownGoal), so a room in the next landblock is not lost to map text that walkTo can place only in the body's own.
   */
  async function walkRequest(point: GlobalPoint, within: number, indoor: boolean, distanceM: number | null, ctl: ActionControl, elevated = false, cell = 0): Promise<WalkAnswer> {
    // A dungeon in landblock column or row 0 has negative global metres: map-coordinate text cannot say them and walkTo
    // answers "off the map", so say so here instead of making two doomed attempts.
    if (point.x < 0 || point.y < 0) return { ok: false, message: 'step lies outside the map-coordinate range' };
    const timeoutMs = Math.max(30_000, 60_000 + (distanceM ?? 200) * 500);
    // Progress watch: the nearest the body has come to the goal, and when it last came nearer by NO_PROGRESS_M.
    let best = Number.POSITIVE_INFINITY;
    let bestAt = now();
    // The walk's other signs of life: the cells the body has stood in, the shortest doorway route it has had ahead (for the route now in place), and the
    // search tiers it has started. `bestAt` is the clock's start: straight-line progress sets it to now, a credit moves it forward by the time it forgives.
    const progress: WalkProgress = { tierStarts: 0, routeLeftM: null, routeEpoch: 0 };
    const cells = new Set<string>();
    let bestRouteM = Number.POSITIVE_INFINITY;
    let epochSeen = 0;
    let newsSeen = 0;
    let tiersSeen = 0;
    let tierResets = 0;
    let lastNearerAt = bestAt;
    let extraMs = 0;
    const credited = { cell: 0, route: 0, tier: 0 };
    /** A sign of life that is not the straight line: forgives the idle time so far, within what the shared ceiling still allows. */
    const credit = (kind: keyof typeof credited): boolean => {
      const grant = Math.min(now() - bestAt, NO_PROGRESS_EXTRA_MAX_MS - extraMs);
      if (grant <= 0) return false;
      bestAt += grant;
      extraMs += grant;
      credited[kind]++;
      // The first of each kind is traced (the page console the play daemon keeps): which sign of life held the walk, and how much of the ceiling is left.
      if (credited[kind] === 1) console.log(`[AC:Travel] walk watch: ${kind} credit, ${Math.round(grant / 1000)} s forgiven (${Math.round((NO_PROGRESS_EXTRA_MAX_MS - extraMs) / 1000)} s of the ceiling left)`);
      return true;
    };
    const noProgress = (): string | null => {
      const m = me();
      if (!(indoor || elevated) || !m) return null;
      const d = Math.hypot(m.x - point.x, m.y - point.y, m.z - point.z);
      if (d < best - NO_PROGRESS_M) {
        best = d; bestAt = now(); lastNearerAt = bestAt;
        // A real gain on the goal refills the credits: the ceiling is on what a walk may be forgiven since its last straight-line progress.
        extraMs = 0; tierResets = 0;
      }
      // A cell not stood in before is a step into new ground; the one the walk began in is not (each cell counts once, so pacing between two earns nothing).
      const cell = api.self()?.cell;
      if (cell && !cells.has(cell)) { if (cells.size) credit('cell'); cells.add(cell); }
      // The route ahead got shorter: the way round is being walked even while the straight line grows. A route put in place of the old one (a re-plan) is
      // measured against itself, not against the best of the routes before it.
      // The walk turning to another route (a leg's search found no way in and it routes round that doorway: AgentApi.LEG_SEARCH_WALL_MS) is a sign of life: the
      // time spent finding that out is forgiven, so the window is not spent on the route the walk has just left.
      if (progress.routeEpoch !== epochSeen) { epochSeen = progress.routeEpoch; credit('route'); }
      if ((progress.routeNews ?? 0) !== newsSeen) { newsSeen = progress.routeNews ?? 0; bestRouteM = Number.POSITIVE_INFINITY; }
      // Shorter than ever: real progress, past any ceiling.
      if (progress.routeLeftM !== null && progress.routeLeftM < bestRouteM - NO_PROGRESS_M) {
        if (Number.isFinite(bestRouteM)) {
          bestAt = now(); lastNearerAt = bestAt; extraMs = 0; tierResets = 0;
          progress.gains = (progress.gains ?? 0) + 1;
          ctl.gained?.();
        }
        bestRouteM = progress.routeLeftM;
      }
      // A search tier began (walkTo counts distinct aim and tier pairs): the walk is escalating, not idle. Capped, so a ladder that never ends cannot hold the walk.
      if (progress.tierStarts > tiersSeen) { tiersSeen = progress.tierStarts; if (tierResets < NO_PROGRESS_TIER_RESETS && credit('tier')) tierResets++; }
      if (now() - bestAt <= NO_PROGRESS_MS) return null;
      // Live monsters within reach of the body: what the walk's stall trace lists as "beside". They, not the map, may be what holds it. NPCs, vendors
      // and players beside it are bystanders (a room full of trainers has portals as the way between rooms): they do not stop a hop.
      const beside = api.nearby(BODY_NEAR_M).filter((o) => o.kind === 'monster' && !o.dying);
      // The text keeps "no nearer the goal" (HOPPABLE reads it), and says how long the walk really went and what it forgave.
      const forgiven = extraMs > 0 ? ` + ${Math.round(extraMs / 1000)} s forgiven for ${(['cell', 'route', 'tier'] as const).filter((k) => credited[k]).map((k) => `${credited[k]} ${k}`).join(', ')}` : '';
      const why = `no nearer the goal in ${Math.round((now() - lastNearerAt) / 1000)} s (window ${Math.round(NO_PROGRESS_MS / 1000)} s${forgiven}; ${d.toFixed(0)} m off, stuck${beside.length ? `; creatures beside: ${beside.map((o) => `${o.name} ${o.dist.toFixed(1)} m`).join(', ')}` : ''})`;
      console.log(`[AC:Travel] walk watch gave up: ${why}`);
      return why;
    };
    // One path owner: walkTo. It plans doorways, opens closed doors, searches round walls and keeps out of portal and NPC disks, and it has its
    // own stall rules (re-plan, door, give up). Nothing is planned or sidestepped on top of it (2026-12-17 live run: a detour pre-plan took over
    // an indoor walk that walkTo had right, and aimed at the old room after a portal).
    return api.walkTo(mapCoordsText(point), {
      within,
      timeoutMs,
      ...(indoor || elevated || (cell & 0xffff) >= 0x100 ? { z: point.z } : {}),
      ...(cell ? { knownGoal: { cell, x: point.x, y: point.y, z: point.z } } : {}),
      ...(elevated && !indoor ? { elevated: true } : {}),
      giveUp: () => (ctl.alive() ? noProgress() : 'the route moved on'),
      progress,
      ...(opts.runPastAttackers ? { flee: true, stopOnAggro: false, walkThroughHits: true } : { stopOnAggro: true }),
      onAwayKeepGoing: true,
    });
  }

  /**
   * Gets to within NEAR_USE_M of a place when farther; null when there (or after a good walk), else why not. A walk that a portal (or any
   * forced move) ended is `teleported`: the body is somewhere else now and the place it was walking to is behind it, so the caller does not go
   * on to use anything there (it was not a stuck walk, and a use of the portal it just went through finds nothing).
   */
  async function approach(point: GlobalPoint, indoor: boolean, distanceM: number | null, ctl: ActionControl, cell = 0): Promise<(HostResult & { teleported?: true; viaPortalSpace?: boolean }) | null> {
    // "Already there" is a 3D test: a portal 19 m off in x/y and 36 m above is on another storey, not within use range (BelligTowerBase, 2026-12-20).
    const m = me();
    if (m && Math.hypot(m.x - point.x, m.y - point.y, m.z - point.z) <= NEAR_USE_M) return null;
    const r = await walkRequest(point, APPROACH_WITHIN_M, indoor, distanceM, ctl, false, cell);
    // viaPortalSpace false: the body was seen to jump with no portal space (a hop with no loading screen), so no arrival line will ever come.
    if (r.ok && r.teleported) return { result: 'ok', message: r.message.split('\n')[0] ?? '', teleported: true, viaPortalSpace: r.viaPortalSpace !== false };
    if (r.ok) return null;
    return { result: classifyWalk(r), message: r.message.split('\n')[0] ?? '', ...(r.reason ? { reason: r.reason } : {}) };
  }

  /** Where an object stands, in global metres, from our position and its distance and bearing. */
  const objectPoint = (m: FollowMe, o: AgentObject): { x: number; y: number } => {
    const rad = (o.bearing * Math.PI) / 180;
    return { x: m.x + o.dist * Math.sin(rad), y: m.y + o.dist * Math.cos(rad) };
  };

  /** The NPC a Talk step means: the one named so, else the nearest to the step's place. */
  function findNpc(name: string, point: GlobalPoint): AgentObject | null {
    const m = me();
    if (!m) return null;
    const want = name.trim().toLowerCase();
    const npcs = api.nearby(60).filter((o) => o.kind === 'npc' || o.kind === 'vendor');
    const named = npcs.filter((o) => o.name.toLowerCase() === want || (want.length >= 8 && o.name.toLowerCase().startsWith(want)));
    const pool = named.length ? named : npcs;
    const at = (o: AgentObject): number => { const p = objectPoint(m, o); return Math.hypot(p.x - point.x, p.y - point.y); };
    return [...pool].sort((a, b) => at(a) - at(b)).find((o) => at(o) <= AT_PLACE_M) ?? null;
  }

  /** The carried item a Gem step means: its exact name, else (a label cut at 64 bytes) a name that starts with it. */
  function findGem(name: string): AgentItem | null {
    const want = name.trim().toLowerCase();
    const items = api.inventory();
    return items.find((i) => i.name.toLowerCase() === want) ?? items.find((i) => want.length >= 20 && i.name.toLowerCase().startsWith(want)) ?? null;
  }

  /**
   * After a hop that left the area: goes back by a portal at the arrival point (within HOP_RECOVER_PORTAL_M), chosen in this order, a portal whose landing the nav
   * knows to lie outside the goal's and the origin's landblocks never among them:
   *  1. one whose known landing is in the goal's or the origin's landblock;
   *  2. the hop's paired portal: the one standing within HOP_PAIR_M of where the hop set the body down (a portal lands you beside its pair);
   *  3. the nearest one, a guess (a hub or town portal would take the body further out; the answer says so).
   * `ok` is true when the body stands in the goal's or the origin's landblock again; `guess` when the portal came from rule 3.
   */
  async function goBack(ctl: ActionControl, goalLb: string, originLb: string, lbOf: (x: number, y: number) => string): Promise<{ ok: boolean; guess: boolean }> {
    const m = me();
    if (!m) return { ok: false, guess: false };
    const lbOfCell = (c: number): string => `${(c >>> 24) & 0xff},${(c >>> 16) & 0xff}`;
    const near = api.nearby(HOP_RECOVER_PORTAL_M).filter((o) => o.kind === 'portal' && o.dist <= HOP_RECOVER_PORTAL_M);
    const stands = (o: AgentObject) => ({ ...objectPoint(m, o), z: m.z + o.dz });
    const peers = near.map((o) => ({ guid: o.guid, at: stands(o) }));
    const landing = (o: AgentObject): number | null => opts.portalLanding?.(o, stands(o), peers) ?? null;
    const byDist = (x: AgentObject, y: AgentObject): number => Math.hypot(x.dist, x.dz) - Math.hypot(y.dist, y.dz);
    const inArea = (c: number): boolean => lbOfCell(c) === goalLb || lbOfCell(c) === originLb;
    const usable = near.filter((o) => { const c = landing(o); return c === null || inArea(c); }).sort(byDist);
    const known = usable.find((o) => { const c = landing(o); return c !== null && inArea(c); });
    const pair = usable.find((o) => Math.hypot(o.dist, o.dz) <= HOP_PAIR_M);
    const q = known ?? pair ?? usable[0];
    if (!q) return { ok: false, guess: false };
    const guess = q !== known && q !== pair;
    const mark = api.currentSeq();
    const u = await runUseStep(ctxFor(ctl), { kind: 'use-portal', id: q.guid }, { point: null, usePortalDistance });
    if (!u.ok) return { ok: false, guess };
    await waitArrival(ctl, mark);
    const now2 = me();
    return { ok: !!now2 && (lbOf(now2.x, now2.y) === goalLb || lbOf(now2.x, now2.y) === originLb), guess };
  }

  /**
   * An indoor walk failed (no doorway route, or no progress): the rooms of a dungeon are often joined only by a portal (the Training Academy's
   * training hall and its blacksmith and foreman rooms: no doorway route, Central Courtyard portal between). Hop through the nearest portal
   * that is not the place's way out and walk again; null when no portal was used, else the result of the walk after it.
   */
  async function walkViaPortals(a: WalkAction, ctl: ActionControl, first: string): Promise<HostResult | null> {
    const tried = new Set<number>();
    const lbOf = (x: number, y: number): string => `${Math.floor(x / 192)},${Math.floor(y / 192)}`;
    const goalLb = lbOf(a.point.x, a.point.y);
    const m0 = me();
    const originLb = m0 ? lbOf(m0.x, m0.y) : goalLb;
    let last = first;
    let used = 0;
    let tooLate = false;
    for (let hop = 0; hop < HOP_MAX && ctl.alive(); hop++) {
      // A hop is a teleport: not one the step's time cannot finish.
      if ((ctl.remainingMs?.() ?? Number.POSITIVE_INFINITY) < HOP_MIN_LEFT_MS) { last = `${last}; too little of the step's time left for a portal hop`; tooLate = true; break; }
      const m = me();
      if (!m) break;
      const portals = api.nearby(HOP_PORTAL_MAX_M).filter((o) => o.kind === 'portal');
      const stands = (o: AgentObject) => ({ ...objectPoint(m, o), z: m.z + o.dz });
      const peers = portals.map((o) => ({ guid: o.guid, at: stands(o) }));
      const bad = leavers();
      const p = portals
        .filter((o) => !tried.has(o.guid) && !bad.has(o.guid) && Math.abs(o.dz) <= SAME_STOREY_M && hopStaysInGoalLandblock(opts.portalLanding?.(o, stands(o), peers) ?? null, goalLb, o.name))
        .sort((x, y) => Math.hypot(x.dist, x.dz) - Math.hypot(y.dist, y.dz))[0];
      if (!p) break;
      tried.add(p.guid);
      const at = objectPoint(m, p);
      const place = { x: at.x, y: at.y, z: m.z + p.dz };
      const mark = api.currentSeq();
      const got = await approach(place, true, p.dist, ctl);
      if (got && !got.teleported) {
        if (got.result === 'attacked' || got.result === 'timeout') return got;
        last = got.message;
        continue;
      }
      if (!ctl.alive()) break;
      // The approach walk itself went through a portal (the one it was walking to, or another on the way): that is a hop made.
      if (!got) {
        const u = await runUseStep(ctxFor(ctl), { kind: 'use-portal', id: 0 }, { point: mapCoordsText(place), usePortalDistance });
        if (!u.ok) { last = u.message.split('\n')[0] ?? ''; continue; }
      }
      used++;
      if (!got || got.viaPortalSpace) await waitArrival(ctl, mark);
      const after = me();
      // A portal that took the body out of both the landblock it set off in and the goal's (a way out, or deeper): no walk from there, the fallback
      // runs. One that stays in either is a link of a chain (a connecting dungeon first, the goal's second).
      if (after && lbOf(after.x, after.y) !== goalLb && lbOf(after.x, after.y) !== originLb) {
        // Remember it for this trip, then go back by the portal at the arrival point; stuck only when that fails too.
        bad.add(p.guid);
        const back = await goBack(ctl, goalLb, originLb, lbOf);
        if (!back.ok) return { result: 'stuck', message: `left the goal's landblock through ${p.name} (hop ${used}); no way back at the arrival point${back.guess ? ' (the portal tried was the nearest, a guess)' : ''}` };
        if (!ctl.alive()) break;
        last = `${p.name} led out of the area and was left again`;
        continue;
      }
      if (!ctl.alive()) break;
      const r = await walkRequest(a.point, a.within, a.indoor, a.distanceM, ctl, false, a.cell ?? 0);
      if (r.ok) return { result: 'ok', message: `${r.message.split('\n')[0] ?? ''} (through ${p.name})` };
      if (r.attacked || r.aggro || /\btimed out\b/i.test(r.message)) return { result: classifyWalk(r), message: `${r.message.split('\n')[0] ?? ''} (after portal ${p.name})` };
      last = r.message.split('\n')[0] ?? '';
    }
    return used > 0 || tooLate ? { result: 'stuck', message: `${last} (after ${used} portal hop${used === 1 ? '' : 's'})` } : null;
  }

  /**
   * A walk that monsters hem in (they stand there, attacking or not): clear the nearest of them and walk again.
   *  - Only monsters the walk named (AgentApi.clearableMonster: the Attackable flag on the object itself, no pet, no player, no vendor; never the
   *    FreePK-derived `monster` kind) and only those the macro's own engage rule accepts (the routine's targetFilter, when one is installed).
   *  - With Auto Fight running (a filter installed and the routine on) the macro owns the fight: this host sends no order, it only waits for the monster to go,
   *    so the two never both order an attack. Without it, the order is `api.attack`, the one the macro sends.
   * Waits at most HEMMED_FIGHT_MS per monster, and fights at most HEMMED_FIGHTS_MAX.
   */
  async function walkThroughHemmers(a: WalkAction, ctl: ActionControl, first: WalkAnswer): Promise<WalkAnswer> {
    let r = first;
    for (let fights = 0; fights < HEMMED_FIGHTS_MAX && !r.ok && r.hemmedBy?.length && ctl.alive(); fights++) {
      const filter = api.routine.targetFilter;
      const macroOwnsFight = !!filter && api.routine.status().running;
      const foe = r.hemmedBy.find((h) => {
        const o = api.nearby(BODY_NEAR_M + 1).find((x) => x.guid === h.guid);
        return !!o && (!filter || filter({ guid: o.guid, dist: o.dist, bearing: o.bearing }));
      });
      if (!foe) break;
      const mark = api.currentSeq();
      if (!macroOwnsFight) {
        const sent = api.attack(foe.guid, { far: true });
        if (!sent.ok) break;
      }
      const over = (): boolean => api.eventsSince(mark).some((e) => ((e.type === 'target-died' || e.type === 'target-lost') && e.guid === foe.guid) || e.type === 'death') || !api.nearby(BODY_NEAR_M + 1).some((x) => x.guid === foe.guid && !x.dying);
      const done = await until(ctl, over, HEMMED_FIGHT_MS);
      if (!macroOwnsFight) api.stopAttacking();
      if (!done) break;
      if (api.eventsSince(mark).some((e) => e.type === 'death')) break;
      r = await walkRequest(a.point, a.within, a.indoor, a.distanceM, ctl, a.elevated, a.cell ?? 0);
    }
    return r;
  }

  /** The landblock the character's cell (`0x01E20103`) is in, once the world screen is up (null in portal space). */
  const landblock = (): number | null => {
    // In portal space the cell may already be the arrival's while the world is not: a trip for a set of landblocks is not done there.
    if (api.status().screen === 'portal-space') return null;
    const m = /^0x([0-9a-f]{8})$/i.exec(api.self()?.cell ?? '');
    return m ? Number.parseInt(m[1]!, 16) >>> 16 : null;
  };

  return {
    position: me,
    landblock,
    inWorld: () => api.status().screen !== 'portal-space',
    inUseRange: (at) => api.pointInUseRange(at),
    groundZ: (x, y) => api.groundZAt?.(x, y) ?? null,

    async walk(a: WalkAction, ctl: ActionControl): Promise<HostResult> {
      let r = await walkRequest(a.point, a.within, a.indoor, a.distanceM, ctl, a.elevated, a.cell ?? 0);
      if (!r.ok && r.hemmedBy?.length && !r.attacked && !r.aggro) r = await walkThroughHemmers(a, ctl, r);
      if (!r.ok && a.indoor && !r.attacked && !r.aggro && HOPPABLE.test(r.message) && !NOT_HOPPABLE.test(r.message) && ctl.alive()) {
        const hopped = await walkViaPortals(a, ctl, r.message);
        if (hopped) return hopped;
      }
      return { result: classifyWalk(r), message: r.message.split('\n')[0] ?? '', ...(r.reason ? { reason: r.reason } : {}) };
    },

    async usePortal(a: PortalAction, ctl: ActionControl): Promise<HostResult> {
      const mark0 = api.currentSeq();
      const got = await approach(a.point, a.indoor, a.distanceM, ctl, a.cell ?? 0);
      // A forced move (the portal itself, a recall, a teleport) during the walk up to the portal is the step done, not stuck: the portal was taken
      // (strict playtest 2026-12-17 16:20:44: the approach walk went into the Central Courtyard portal, the host then used a portal that was no
      // longer there and the step answered "stuck"). The trip is waited out; the server judges where the body stands.
      if (got?.teleported) {
        if (got.viaPortalSpace) await waitArrival(ctl, mark0);
        return { result: 'ok', message: `${got.message} (the portal was taken on the way up to it)` };
      }
      if (got) return got;
      if (!ctl.alive()) return { result: 'refused', message: 'stopped' };
      const point = mapCoordsText(a.point);
      // id 0 matches no object, so routeNodes takes the portal standing nearest the point (within 10 m).
      const r = await runUseStep(ctxFor(ctl), { kind: 'use-portal', id: 0 }, { point, usePortalDistance });
      if (r.ok) return { result: 'ok', message: r.message };
      return { result: /not found near the point/.test(r.message) ? 'missing' : 'refused', message: r.message.split('\n')[0] ?? '' };
    },

    async talk(a: TalkAction, ctl: ActionControl): Promise<HostResult> {
      const mark0 = api.currentSeq();
      const got = await approach(a.point, a.indoor, a.distanceM, ctl, a.cell ?? 0);
      if (got?.teleported) {
        if (got.viaPortalSpace) await waitArrival(ctl, mark0);
        return { result: 'ok', message: `${got.message} (a forced move ended the walk to ${a.name}; the route reads where you stand now)` };
      }
      if (got) return got;
      let npc = findNpc(a.name, a.point);
      const end = now() + NPC_FIND_MS;
      while (!npc && ctl.alive() && now() < end) { await sleep(500); npc = findNpc(a.name, a.point); }
      if (!npc) return { result: 'missing', message: `${a.name} is not near the place` };
      const mark = api.currentSeq();
      const r = await runUseStep(ctxFor(ctl), { kind: 'use-object', name: npc.name, vt: { id: npc.guid, objectClass: 37 } }, { point: mapCoordsText(a.point), usePortalDistance });
      // A teleporting NPC may send you before its reply line is read: portal space is the answer.
      if (!(await until(ctl, () => entered(mark), r.ok ? TALK_TELEPORT_MS : 2000))) return { result: 'refused', message: `${npc.name}: ${r.message.split('\n')[0] ?? ''}; no teleport followed` };
      await waitArrival(ctl, mark);
      return { result: 'ok', message: `${npc.name} sent the character through` };
    },

    async recall(a: RecallAction, ctl: ActionControl): Promise<HostResult> {
      if (a.spell !== null) {
        const r = await runRecall(ctxFor(ctl), a.spell);
        if (r.ok) return { result: 'ok', message: r.message };
        return { result: /don't know a spell|recall point is skipped/i.test(r.message) ? 'missing' : 'refused', message: r.message.split('\n')[0] ?? '' };
      }
      api.stopMoving();
      const mark = api.currentSeq();
      const said = api.say(a.command ?? '');
      if (!said.ok) return { result: 'refused', message: said.message };
      if (!(await until(ctl, () => entered(mark), ENTER_PORTAL_MS))) return { result: 'refused', message: `${a.command}: no portal space in ${ENTER_PORTAL_MS / 1000} s` };
      await waitArrival(ctl, mark);
      return { result: 'ok', message: `recalled (${a.command})` };
    },

    async useGem(a: GemAction, ctl: ActionControl): Promise<HostResult> {
      const gem = findGem(a.item);
      if (!gem) return { result: 'missing', message: `${a.item} is not carried` };
      api.stopMoving();
      const halted = halts;
      const live: ActionControl = { alive: () => ctl.alive() && halts === halted };
      const cooldownId = api.sharedCooldownId(gem.guid);
      const cooldownLeftMs = (): number => (cooldownId ? api.cooldownRemaining(cooldownId) * 1000 : 0);
      let waitedMs = 0;
      const secs = (): number => Math.round(waitedMs / 1000);
      /** A deliberate stand of at most `ms`: the controller is told, and told again that it is over however it ends. */
      const idle = async (ms: number, stand: () => Promise<unknown>): Promise<void> => {
        const t0 = now();
        ctl.expectIdle?.(ms);
        try { await stand(); } finally {
          waitedMs += now() - t0;
          ctl.expectIdle?.(0);
        }
      };
      /** The seconds of cooldown left when it cannot end inside this step's own deadline (not waited for at all), else null. */
      const outlastsStep = (): number | null => {
        const left = cooldownLeftMs();
        return left > 0 && left + GEM_COOLDOWN_MARGIN_MS > (ctl.remainingMs?.() ?? Number.POSITIVE_INFINITY) ? Math.ceil(left / 1000) : null;
      };
      const tooLong = (left: number, refusal: string | null): HostResult =>
        ({ result: 'refused', final: true, message: `${gem.name}: ${refusal ? `"${refusal}"; ` : ''}${left} s of cooldown left, longer than this step has; not waited for` });
      /** Waits out the gem's cooldown as it stands now (never longer than that plus the margin); ends early on a stop, or when `gone` says the character moved. */
      const waitCooldown = async (gone: () => boolean): Promise<void> => {
        const left = cooldownLeftMs();
        if (left <= 0 || gone()) return;
        ctl.note?.(`waiting ${Math.ceil(left / 1000)} s: ${gem.name} is on cooldown`);
        await idle(left + GEM_COOLDOWN_MARGIN_MS, async () => {
          await until(live, () => gone() || cooldownLeftMs() <= 0, left);
          await until(live, gone, GEM_COOLDOWN_MARGIN_MS);
        });
      };
      /** The character was moved by something that is not this gem: lets the trip arrive, and says so. Not a use, so the trip plans from where it stands. */
      const moved = async (mark: number, refusal: string | null): Promise<HostResult> => {
        const death = died(mark);
        if (await until(ctl, () => portalled(mark), ENTER_PORTAL_MS)) await waitArrival(ctl, mark);
        return {
          result: 'moved',
          message: `${gem.name}: ${refusal ? `"${refusal}"; ` : ''}${death ? 'the character died' : 'the character was moved by something else'} while waiting ${secs()} s; the gem was not used${refusal ? ' again' : ''}`,
        };
      };
      /** One use: waits for portal space, or for the server to say it will not be used. */
      const send = async (): Promise<{ mark: number; sentAt: number; answer: string }> => {
        const mark = api.currentSeq();
        const sentAt = now();
        const r = await api.use(gem.guid);
        await until(live, () => entered(mark) || gemRefusal(mark) !== null, ENTER_PORTAL_MS);
        // The server's words: the use's answer without its "used <gem>:" header.
        const said = gemRefusal(mark) ?? r.message.split('\n').map((l) => l.trim()).filter((l) => l && !/^used /i.test(l)).join('; ');
        return { mark, sentAt, answer: said ? `"${said}"` : 'the server gave no answer' };
      };

      const before = api.currentSeq();
      const goneBefore = (): boolean => portalled(before) || died(before);
      if (cooldownLeftMs() > 0) {
        const long = outlastsStep();
        if (long !== null) return tooLong(long, null);
        await waitCooldown(goneBefore);
        if (goneBefore()) return moved(before, null);
        if (!live.alive()) return { result: 'refused', message: `${gem.name}: stopped after waiting ${secs()} s for its cooldown; not used` };
      }
      let use = await send();
      let refused = entered(use.mark) ? null : gemRefusal(use.mark);
      const first = refused;
      if (first !== null) {
        const gone = (): boolean => entered(use.mark) || died(use.mark);
        // The cooldown's enchantment comes behind the "too busy" line.
        await idle(GEM_COOLDOWN_SEEN_MS, () => until(live, () => gone() || cooldownLeftMs() > 0, GEM_COOLDOWN_SEEN_MS));
        if (!gone()) {
          const long = outlastsStep();
          if (long !== null) return tooLong(long, first);
          await waitCooldown(gone);
        }
        if (gone()) {
          // The gem's own use did this only if that "too busy" was another request's: portal space inside the use's own window, no death, and the
          // gem's landing (checked below, once arrived). Anything else moved the character.
          if (died(use.mark) || now() > use.sentAt + ENTER_PORTAL_MS) return moved(use.mark, first);
          await waitArrival(ctl, use.mark);
          const lands = a.to.cell >>> 16;
          const at = landblock();
          if (lands !== 0 && at !== null && at !== lands) return moved(use.mark, first);
        } else {
          if (!live.alive()) return { result: 'refused', message: `${gem.name}: "${first}"; stopped after waiting ${secs()} s, not used again` };
          use = await send();
          refused = entered(use.mark) ? null : use.answer;
        }
      }
      if (!entered(use.mark)) {
        const waitedFor = first !== null ? ` (refused "${first}" at first; waited ${secs()} s for it to pass and its cooldown, then tried once more)`
          : waitedMs > 0 ? ` (waited ${secs()} s for its cooldown first)` : '';
        // `final`: this step has had its wait and its one retry, so the trip does not run it again.
        return { result: 'refused', message: `${gem.name}: ${refused ?? use.answer}; no portal space${waitedFor}`, ...(first !== null ? { final: true } : {}) };
      }
      await waitArrival(ctl, use.mark);
      if (died(use.mark)) return { result: 'moved', message: `${gem.name}: the character died during the use; where it stands now is not the gem's doing` };
      const why = first !== null ? ` (after waiting ${secs()} s: the server refused a use with "${first}")` : waitedMs > 0 ? ` (after waiting ${secs()} s for its cooldown)` : '';
      return { result: 'ok', message: `used ${gem.name}${why}` };
    },

    halt(): void { halts++; api.stopMoving(); },
  };
}
