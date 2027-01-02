/**
 * The Nav-to trip watch: the client is the only judge of a trip (approved design "Nav routes: the server answers once, the client
 * watches the trip"). The server answers one request with one route and keeps nothing; this module decides when a step is done,
 * when the trip has arrived or ended, and when to ask for a new route.
 *
 * Pure: `watchStep` takes the held watch state and ONE input (with its clock value) and returns the next state, what to show and
 * whether to send a request now. No DOM, no timers, no network. The host is navFeed.ts: it sends `send`, stores
 * `state.route`, and feeds every input below, with a `tick` whenever `watchDeadline` falls due.
 *
 * What the host must keep to:
 *  - `landing` is the server's teleport message (its own cell and point), never a forced-position correction; `from` is where the
 *    player stood just before it, when the host knows better than the last `position` fed;
 *  - `position` is fed only while the player is in the world: the first one after a `landing` means "the arrival is on screen";
 *  - `pin` is the trip's own pin (a player pin's slot, or the quest pin for indicator 0), null when it is not there;
 *  - a trip with a `guideId` (a kill task's, indicator 6) is judged by its route alone, and every request for it names that id.
 */
import { ELEVATED_GOAL_M, LANDBLOCK_M } from './navFollow.js';
import type { NavState } from './navStore.js';
import { isIndoorCell } from './navWaypoint.js';
import { CLIENT_NO_ANSWER, CLIENT_ROUTE_LOST, NavClearReason, NavStepFlag, NavStepKind, type NavRouteMsg, type NavStep } from './navWire.js';

export { CLIENT_NO_ANSWER, CLIENT_ROUTE_LOST };

/** A hand walker is at the target within this many metres on the map (owner decision 1; wider than the walker's 3 m, short of the next room). */
export const HAND_ARRIVE_M = 5;
/** At this height gap or more the body is on another floor (the agent's storey gap, so the walk and the watch agree). */
export const FLOOR_GAP_M = ELEVATED_GOAL_M;
/** An outdoor landing this near the planned one on the map is the planned teleport (the server's old 50 m: portals scatter a little). */
export const OUTDOOR_LANDING_M = 50;
/** A hop inside one dungeon must land this near (3D): its landblock cannot tell the planned spot from any other room (the server's old 12 m). */
export const HOP_LANDING_M = 12;
/** A pin that vanishes this near the target cleared itself on reaching it (the server's old 25 m: a pin clears at 10 m on its own 1 Hz clock). */
export const PIN_GONE_NEAR_M = 25;
/** A moved pin is asked about only after it has rested this long, so dragging it does not ask on every change. */
export const PIN_SETTLE_MS = 2000;
/** The server marks the pins dirty on a realm change and flushes them on the next player tick: the flag gets this long after a jump to arrive. */
export const REALM_SETTLE_MS = 3000;
/** A move this long inside one dungeon is a teleport the walk did not make (the server's old `TeleportMetres`). */
export const DUNGEON_TELEPORT_M = 100;
/**
 * While a remaining step is quest-gated, tracker changes ask this often at most: a kill counter changes the tracker many times a
 * minute, and half a minute is as long as an opened gate should go unnoticed.
 */
export const GATE_ASK_MS = 30_000;
/** Automatic asks are at least this far apart, inside the server's gate of 8 per 2 s with room to spare. */
export const ASK_GAP_MS = 2000;
/** This many automatic asks inside the window mean client and server disagree: stop rather than loop. */
export const AUTO_ASK_LIMIT = 5;
/** The window the limit above counts in: one minute. */
export const AUTO_ASK_WINDOW_MS = 60_000;
/** A "not ready" or "too soon" answer is retried after this long (a graph build is short, and it matches the ask gap). */
export const RETRY_MS = 2000;
/** Retrying those answers stops after this long: a player should not watch "Planning route" for longer. */
export const RETRY_WINDOW_MS = 20_000;
/** A request unanswered this long is taken as lost (a plan takes milliseconds) and sent once more. */
export const ANSWER_WAIT_MS = 10_000;
/** Request ids run 1 to this (u16 on the wire; 0 is what an old server echoes). */
export const MAX_REQUEST_ID = 0xffff;

export const NOTE_ROUTE_LOST = 'Route lost. Press Directions to try again.';
export const NOTE_TARGET_GONE = 'Target is gone.';
export const NOTE_NO_ANSWER = 'No answer from the server. Press Directions to try again.';
export const NOTE_NOT_READY = 'The route planner is not ready. Press Directions to try again.';

/** A place as the wire gives it: a full cell id and landblock-local metres. */
export interface WatchPos { cell: number; x: number; y: number; z: number }
/** The trip's pin. `otherRealm`: the server says the pin is in a realm the player is not in. */
export interface WatchPin extends WatchPos { otherRealm: boolean }

/** Why a request is sent. */
export type AskReason =
  /** The player or the agent asked for the trip. */
  | 'start'
  /** A teleport that was not the planned one, or one that overtook the answer awaited. */
  | 'teleport'
  | 'pin-moved'
  /** The quest tracker changed while a remaining step is quest-gated. */
  | 'quest-gate'
  | 'portal-refused'
  /** The target is still in another realm after the last jump, or the player is at its spot and only the server can say in which realm. */
  | 'wrong-realm'
  /** The server said "not ready" or "too soon". */
  | 'retry'
  /** No answer in time. */
  | 'resend';

/** `guideId`: the request is a StartGuide for this kill task; absent: a Start for the indicator. */
export interface WatchRequest { indicator: number; requestId: number; reason: AskReason; guideId?: string }

export type WatchInput =
  /** The player pressed Directions, or an agent trip began. `pin` absent: not known yet. */
  /** `testTarget`: the route goes to a target of the caller's own (`/test navto`), so no pin describes this trip. */
  /** `guideId`: a kill task's route (indicator 6); it has no pin either. */
  | { type: 'start'; indicator: number; autoPlay: boolean; testTarget?: boolean; guideId?: string; pin?: WatchPin | null; now: number }
  /** An Auto Play trip took over the held one (true) or let go of it (false). */
  | { type: 'autoPlay'; on: boolean; now: number }
  /** The trip was cancelled. */
  | { type: 'stop'; now: number }
  /** The session ended. */
  | { type: 'reset'; now: number }
  /** A NavRoute message; `requestId` is its header's echo, 0 from an old server. `me`: where the player stands now, as for `pin`. */
  | { type: 'answer'; msg: NavRouteMsg; requestId: number; me?: WatchPos | null; now: number }
  | { type: 'landing'; at: WatchPos; from?: WatchPos | null; now: number }
  | { type: 'position'; at: WatchPos; now: number }
  /** `me`: where the player stands now, when the host knows better than the last `position` fed (a vanished pin is judged by it). */
  | { type: 'pin'; indicator: number; pin: WatchPin | null; me?: WatchPos | null; movedOn?: boolean; now: number }
  | { type: 'tracker'; now: number }
  /** The agent's portal for the current step would not take. */
  | { type: 'portalRefused'; now: number }
  /** The agent walker's final walk succeeded. */
  | { type: 'walkArrived'; now: number }
  | { type: 'tick'; now: number };

interface Trip {
  /** Judged by the route alone: no pin is read for this trip. Lives and dies with it. */
  testTarget: boolean;
  indicator: number;
  /** The kill task this trip goes to, or undefined. Lives and dies with the trip. */
  guideId: string | undefined;
  autoPlay: boolean;
  /** The request awaiting its answer. */
  waiting: { requestId: number; sentAt: number; resent: boolean; reason: AskReason } | null;
  /** An automatic ask not sent yet. */
  queued: AskReason | null;
  /** A "not ready" or "too soon" chain: when it began and when to ask again. */
  retry: { since: number; at: number } | null;
  /** The last reported pin; undefined: never reported. */
  pin: WatchPin | null | undefined;
  /** Where the pin was when the last request went out. */
  askedPin: WatchPin | null | undefined;
  /** When a moved pin has rested long enough. */
  pinSettleAt: number | null;
  /** When the pin was last reported. */
  pinAt: number;
  /** When the last teleport landed; null until one does. */
  landedAt: number | null;
  /** When the route's last jump landed; null until then. */
  lastJumpAt: number | null;
  /**
   * The waiting (or retried) request only improves a route that is still being followed: that route stays held until a new one
   * arrives. A real break (teleport, portal refused, wrong realm) drops it instead.
   */
  refresh: 'quest-gate' | 'pin-moved' | null;
  /** A tracker change no request has been planned after. */
  gatePending: boolean;
  /** When a tracker change last asked. */
  gateAskedAt: number | null;
  /** The portal step already asked about after a refusal. */
  refused: string;
  /** The awaited request was sent because the player stood at the target's spot. */
  askedAtTarget: boolean;
  /** The held route was planned from the target's spot: whether it leads to another realm is the server's word on which copy this is. */
  plannedAtTarget: boolean;
  /** A teleport off the route put the player on the target's spot: the route's current step no longer says which realm that is in. */
  realmUnsure: boolean;
}

export interface WatchState {
  /** What to draw and follow: the shape NavStore holds. */
  route: NavState;
  trip: Trip | null;
  /** True from a teleport until the next position: nothing automatic is sent meanwhile. */
  inPortal: boolean;
  me: WatchPos | null;
  nextRequestId: number;
  /** When the automatic asks of the last minute went out. */
  autoAsks: number[];
  /** When the last request of any kind went out. */
  lastSentAt: number | null;
}

export interface WatchResult {
  state: WatchState;
  /** Send this request now; null: ask nothing. */
  send: WatchRequest | null;
  /** A text to show the player, given once. */
  note: string | null;
  /** The agent's portal was refused again after a fresh route: end the step as failed. */
  stepFailed: boolean;
}

export function initialWatchState(): WatchState {
  return { route: { kind: 'none' }, trip: null, inPortal: false, me: null, nextRequestId: 1, autoAsks: [], lastSentAt: null };
}

interface Out { send: WatchRequest | null; note: string | null; stepFailed: boolean }
type HeldRoute = Extract<NavState, { kind: 'route' }>;

const landblock = (cell: number): number => (cell >>> 16) & 0xffff;
const globalX = (p: WatchPos): number => ((p.cell >>> 24) & 0xff) * LANDBLOCK_M + p.x;
const globalY = (p: WatchPos): number => ((p.cell >>> 16) & 0xff) * LANDBLOCK_M + p.y;
const flatDistance = (a: WatchPos, b: WatchPos): number => Math.hypot(globalX(a) - globalX(b), globalY(a) - globalY(b));
const startOf = (s: NavStep): WatchPos => ({ cell: s.cell, x: s.x, y: s.y, z: s.z });
const landingOf = (s: NavStep): WatchPos => ({ cell: s.toCell, x: s.toX, y: s.toY, z: s.toZ });

/**
 * `at` is still in the dungeon of `place`: the same landblock, and not out on its land while the place is an interior cell (a
 * closed-off room under ordinary land is a dungeon, and its exit can lead outdoors in the same landblock). Some dungeon data names
 * an outdoor cell: for such a place the landblock alone decides. Known limit: another interior cell of the same landblock counts
 * as inside, because the cell id cannot tell two closed-off groups of rooms apart.
 */
const inDungeonOf = (at: WatchPos, place: { readonly cell: number }): boolean =>
  landblock(at.cell) === landblock(place.cell) && (isIndoorCell(at.cell) || !isIndoorCell(place.cell));

/** `me` is within `radius` of the place on the map and on its floor; a dungeon place also needs `me` in that dungeon. */
function atPlace(me: WatchPos, place: WatchPos, dungeon: boolean, radius: number): boolean {
  if (dungeon && !inDungeonOf(me, place)) return false;
  return flatDistance(me, place) <= radius && Math.abs(me.z - place.z) < FLOOR_GAP_M;
}

/** Whether a teleport to `at` is the one this jump step plans. The Indoor and ToIndoor flags are the planner's dungeon rule. */
function landedAsPlanned(jump: NavStep, at: WatchPos): boolean {
  if (jump.kind === NavStepKind.Walk) return false;
  const to = landingOf(jump);
  if ((jump.flags & NavStepFlag.ToIndoor) === 0) return flatDistance(at, to) <= OUTDOOR_LANDING_M;
  if (!inDungeonOf(at, to)) return false;
  const hop = (jump.flags & NavStepFlag.Indoor) !== 0 && landblock(jump.cell) === landblock(jump.toCell);
  return !hop || Math.hypot(flatDistance(at, to), at.z - to.z) <= HOP_LANDING_M;
}

/** The teleport stayed in the dungeon the step is done in, so the step is still there to do (the agent's walker hops like this itself). */
function stayedInStepDungeon(step: NavStep, at: WatchPos): boolean {
  return (step.flags & NavStepFlag.Indoor) !== 0 && inDungeonOf(at, step);
}

const stepId = (s: NavStep): string => `${s.kind}:${s.cell}:${s.x}:${s.y}:${s.z}:${s.toCell}`;
const samePlace = (a: WatchPos, b: WatchPos): boolean => a.cell === b.cell && a.x === b.x && a.y === b.y && a.z === b.z;
const copyPos = (p: WatchPos): WatchPos => ({ cell: p.cell, x: p.x, y: p.y, z: p.z });
const copyPin = (p: WatchPin): WatchPin => ({ cell: p.cell, x: p.x, y: p.y, z: p.z, otherRealm: p.otherRealm });
/** On the final walk the Indoor flag means the target is in a dungeon. */
const reachesTarget = (me: WatchPos, target: NavStep): boolean => atPlace(me, target, (target.flags & NavStepFlag.Indoor) !== 0, HAND_ARRIVE_M);
/**
 * Whether the player is in the realm the route ends in, as far as the route knows (each step names the realm it is taken in). Some
 * places exist in two realms at the same cell and point, so the position alone cannot tell the target from its copy.
 */
const inTargetRealm = (route: HeldRoute): boolean => route.steps[route.current]!.realm === route.steps[route.steps.length - 1]!.realm;
const inRightCopy = (t: Trip, route: HeldRoute): boolean => inTargetRealm(route) && !t.realmUnsure;
/** The pin is no longer where the last request was planned to: the held route leads to the old place. */
const pinMoved = (t: Trip): boolean => !!t.pin && !!t.askedPin && !samePlace(t.pin, t.askedPin);
/** The held route leads to where the pin was: from the move until a new route arrives, reaching its end is not arrival. */
const routeIsOld = (t: Trip): boolean => t.refresh === 'pin-moved' || pinMoved(t);

function gatedAhead(route: NavState): boolean {
  if (route.kind !== 'route') return false;
  for (let i = route.current; i < route.steps.length; i++) if ((route.steps[i]!.flags & NavStepFlag.Locked) !== 0) return true;
  return false;
}

/** Whether a `position` input at `me` would change more than the remembered place. Allocates nothing. */
export function positionMatters(state: WatchState, me: WatchPos): boolean {
  if (state.inPortal) return true;
  const t = state.trip;
  const route = state.route;
  if (!t || t.autoPlay || route.kind !== 'route' || t.pin?.otherRealm || routeIsOld(t)) return false;
  return reachesTarget(me, route.steps[route.steps.length - 1]!) && (inRightCopy(t, route) || !t.plannedAtTarget);
}

/** When the next `tick` has something to do (same clock as `now`), or null. Allocates nothing. */
export function watchDeadline(state: WatchState): number | null {
  const t = state.trip;
  if (!t) return null;
  if (t.waiting) return t.waiting.sentAt + ANSWER_WAIT_MS;
  let at = Infinity;
  if (t.lastJumpAt !== null && state.route.kind === 'route' && t.pin?.otherRealm) at = t.lastJumpAt + REALM_SETTLE_MS;
  if (t.pinSettleAt !== null) at = Math.min(at, t.pinSettleAt);
  // In portal space nothing is sent: the position that ends it pumps.
  if (!state.inPortal) {
    const free = state.lastSentAt === null ? 0 : state.lastSentAt + ASK_GAP_MS;
    if (t.retry) at = Math.min(at, Math.max(t.retry.at, free));
    else if (t.queued) at = Math.min(at, free);
    else if (t.gatePending && gatedAhead(state.route)) at = Math.min(at, Math.max(gateFreeAt(t), free));
  }
  return at === Infinity ? null : at;
}

const gateFreeAt = (t: Trip): number => (t.gateAskedAt === null ? 0 : t.gateAskedAt + GATE_ASK_MS);
const due = (state: WatchState, now: number): boolean => { const at = watchDeadline(state); return at !== null && now >= at; };

/** Whether this input leaves the state exactly as it is. */
function quiet(state: WatchState, input: WatchInput): boolean {
  if (input.type === 'tick') return !due(state, input.now);
  if (input.type !== 'position') return false;
  return state.me !== null && samePlace(state.me, input.at) && !positionMatters(state, input.at) && !due(state, input.now);
}

/** The next state for one input. Total and pure: `prev` is not changed, and is returned itself when nothing changes. */
export function watchStep(prev: WatchState, input: WatchInput): WatchResult {
  if (quiet(prev, input)) return { state: prev, send: null, note: null, stepFailed: false };
  const s: WatchState = { ...prev, trip: prev.trip ? { ...prev.trip } : null, autoAsks: prev.autoAsks.slice() };
  const out: Out = { send: null, note: null, stepFailed: false };
  apply(s, out, input);
  pump(s, out, input.now);
  return { state: s, ...out };
}

function apply(s: WatchState, out: Out, input: WatchInput): void {
  const t = s.trip;
  switch (input.type) {
    case 'start': start(s, out, input); return;
    case 'autoPlay': if (t) t.autoPlay = input.on; return;
    // A cancelled trip reads as a Stop answered by the server did: the panels show nothing and a follower knows it was stopped.
    // With no trip there is nothing to stop, and "Nav is turned off" stays standing.
    case 'stop': if (t) end(s, { kind: 'cleared', indicator: t.indicator, reason: NavClearReason.Stopped }); return;
    case 'reset': end(s, { kind: 'none' }); s.inPortal = false; s.me = null; s.autoAsks = []; s.lastSentAt = null; return;
    case 'answer':
      if (input.me) s.me = copyPos(input.me);
      answer(s, out, input.msg, input.requestId, input.now);
      return;
    case 'landing': landing(s, copyPos(input.at), input.from ? copyPos(input.from) : s.me, input.now); return;
    case 'position':
      s.me = copyPos(input.at);
      s.inPortal = false;
      arriveOnFoot(s, s.me);
      return;
    case 'pin':
      if (input.me) s.me = copyPos(input.me);
      if (t && t.indicator === input.indicator) pinChanged(s, out, input.pin, input.movedOn === true, input.now);
      return;
    case 'tracker': trackerChanged(s); return;
    case 'portalRefused': portalRefused(s, out); return;
    case 'walkArrived':
      // A walk to where the pin was is not arrival: the ask for its new place goes out.
      if (!t || s.route.kind !== 'route' || s.route.current !== s.route.steps.length - 1 || routeIsOld(t)) return;
      if (!t.pin?.otherRealm) { arrived(s); return; }
      // A flag from before the landing says nothing until the pin feed has had its time: the walker's next report, or the tick, decides.
      if (t.landedAt !== null && t.pinAt < t.landedAt && input.now - t.landedAt < REALM_SETTLE_MS) return;
      askAgain(s, 'wrong-realm', true);
      return;
    case 'tick': return;
  }
}

/** The trip is over: what stays on screen is `route`. */
function end(s: WatchState, route: NavState): void {
  s.trip = null;
  s.route = route;
}

function arrived(s: WatchState): void {
  end(s, { kind: 'cleared', indicator: s.trip!.indicator, reason: NavClearReason.Arrived });
}

/** Queues an automatic ask. `drop`: the held route is known to be wrong, so it stops being followed at once. */
function askAgain(s: WatchState, reason: AskReason, drop: boolean): void {
  const t = s.trip!;
  t.queued = reason;
  t.askedAtTarget = false; // arriveOnFoot sets it for its own ask
  t.retry = null;
  t.lastJumpAt = null;
  if (drop) {
    // A break: an answer to a refresh still on its way was planned from a place or a route that no longer holds.
    t.waiting = null;
    t.refresh = null;
    s.route = { kind: 'pending', indicator: t.indicator };
  }
}

function start(s: WatchState, out: Out, input: Extract<WatchInput, { type: 'start' }>): void {
  const testTarget = input.testTarget === true || input.guideId !== undefined;
  // A repeat press while the same target's answer is awaited is a double click. Another kill task is another target.
  if (s.trip && s.trip.indicator === input.indicator && s.trip.guideId === input.guideId && s.trip.waiting) {
    s.trip.autoPlay = input.autoPlay;
    s.trip.testTarget = testTarget;
    if (s.trip.testTarget) s.trip.pin = s.trip.askedPin = undefined;
    return;
  }
  const pin = testTarget ? undefined : input.pin;
  s.trip = {
    indicator: input.indicator, guideId: input.guideId, autoPlay: input.autoPlay, testTarget, waiting: null, queued: null, retry: null,
    pin: pin && copyPin(pin), askedPin: pin && copyPin(pin), pinSettleAt: null, pinAt: input.now, landedAt: null,
    lastJumpAt: null, refresh: null, gatePending: false, gateAskedAt: null, refused: '',
    askedAtTarget: false, plannedAtTarget: false, realmUnsure: false,
  };
  // A person asking again starts the automatic count over.
  s.autoAsks = [];
  send(s, out, 'start', input.now);
}

/** The request for the trip as it goes out: every send of a kill task's trip names its guide. */
function requestOf(t: Trip, requestId: number, reason: AskReason): WatchRequest {
  return { indicator: t.indicator, requestId, reason, ...(t.guideId !== undefined ? { guideId: t.guideId } : {}) };
}

/** Sends a request with a new id and waits for it. */
function send(s: WatchState, out: Out, reason: AskReason, now: number): void {
  const t = s.trip!;
  const requestId = s.nextRequestId;
  s.nextRequestId = requestId >= MAX_REQUEST_ID ? 1 : requestId + 1;
  t.waiting = { requestId, sentAt: now, resent: false, reason };
  t.queued = null;
  // This request is planned from the pin as it is now.
  t.askedPin = t.pin;
  t.pinSettleAt = null;
  t.gatePending = false;
  s.lastSentAt = now;
  const soft = reason === 'quest-gate' || reason === 'pin-moved' ? reason : reason === 'retry' ? t.refresh : null;
  t.refresh = s.route.kind === 'route' ? soft : null;
  // A held route being refreshed still has its last jump to be judged.
  if (!t.refresh) {
    t.lastJumpAt = null;
    s.route = { kind: 'pending', indicator: t.indicator };
  }
  out.send = requestOf(t, requestId, reason);
}

function answer(s: WatchState, out: Out, msg: NavRouteMsg, requestId: number, now: number): void {
  if (msg.kind === 'disabled') { end(s, { kind: 'disabled' }); return; }
  const t = s.trip;
  // Pending is never an answer, and nothing that was not asked for is taken (an old server's step advances and replans).
  if (msg.kind === 'pending' || !t || !t.waiting || msg.indicator !== t.indicator) return;
  // An old server echoes no id; its snapshot counts only at step 0. Any other id is an answer a teleport or a newer ask overtook.
  // A server that knows StartGuide always echoes, and every kill task shares indicator 6, so only the id tells their answers apart.
  if (requestId !== t.waiting.requestId && (requestId !== 0 || t.guideId !== undefined)) return;

  if (msg.kind === 'snapshot') {
    if (requestId === 0 && msg.current !== 0) return;
    if (msg.steps.length === 0 && keptOldRoute(t)) return;
    t.waiting = null;
    t.retry = null;
    t.refresh = null;
    t.lastJumpAt = null;
    if (msg.steps.length === 0) { end(s, { kind: 'cleared', indicator: t.indicator, reason: NavClearReason.NoRoute }); return; }
    s.route = { kind: 'route', indicator: t.indicator, current: 0, steps: msg.steps.slice() };
    // Asked from the spot, it is the answer about the spot wherever the player has walked since.
    t.plannedAtTarget = t.askedAtTarget || (s.me !== null && reachesTarget(s.me, msg.steps[msg.steps.length - 1]!));
    t.askedAtTarget = t.realmUnsure = false;
    return;
  }

  // Stopped and Arrived are an old server's verdicts on the trip, which are no longer its to give.
  if (msg.reason === NavClearReason.Stopped || msg.reason === NavClearReason.Arrived) return;
  if (keptOldRoute(t)) return;
  t.waiting = null;
  if (msg.reason === NavClearReason.NotReady || msg.reason === NavClearReason.TooSoon) {
    const since = t.retry?.since ?? now;
    if (now - since >= RETRY_WINDOW_MS) {
      out.note = NOTE_NOT_READY;
      end(s, { kind: 'cleared', indicator: t.indicator, reason: msg.reason });
      return;
    }
    t.retry = { since, at: now + RETRY_MS };
    return;
  }
  end(s, { kind: 'cleared', indicator: t.indicator, reason: msg.reason });
}

/** A quest-gate refresh that came to nothing (refused, not ready, unanswered): the route was good, so it stays and the ask is dropped. */
function keptOldRoute(t: Trip): boolean {
  if (t.refresh !== 'quest-gate') return false;
  t.waiting = null;
  t.retry = null;
  t.refresh = null;
  return true;
}

function landing(s: WatchState, at: WatchPos, from: WatchPos | null, now: number): void {
  s.me = at;
  s.inPortal = true;
  const t = s.trip;
  if (!t) return;
  t.landedAt = now;
  // A teleport can change the realm: what the server said about this spot no longer holds.
  t.askedAtTarget = t.plannedAtTarget = t.realmUnsure = false;
  // The answer on its way was planned from the old place.
  if (t.waiting) {
    t.waiting = null;
    if (!t.refresh) {
      askAgain(s, 'teleport', true);
      return;
    }
    // A refresh: the held route is judged against this landing as usual, and the refresh is asked again from the new place.
    if (t.refresh === 'pin-moved') t.queued = 'pin-moved';
    else { t.gatePending = true; t.gateAskedAt = null; }
  }
  const route = s.route;
  if (route.kind !== 'route') return;
  const step = route.steps[route.current]!;
  const next = route.current + 1;
  if (next < route.steps.length && landedAsPlanned(step, at)) {
    s.route = { ...route, current: next };
    if (next === route.steps.length - 1) t.lastJumpAt = now;
    return;
  }
  // Put down on the target's spot: the first position on screen asks in which realm, unless the pin's flag, up to date by then, says another.
  if (!t.autoPlay && reachesTarget(at, route.steps[route.steps.length - 1]!)) { t.lastJumpAt = now; t.realmUnsure = true; return; }
  // A walker hops about a dungeon on any walk, and the final walk is still there to do wherever in the dungeon it starts; a player
  // on foot moved further than a walk between two steps is somewhere the route does not lead from.
  if (stayedInStepDungeon(step, at) && (t.autoPlay || step.kind === NavStepKind.Walk || from === null || flatDistance(from, at) <= DUNGEON_TELEPORT_M)) return;
  askAgain(s, 'teleport', true);
}

/**
 * The arrival rule for a player walking by hand, on any step. At the target's spot while the route still leads to another realm (or
 * after a teleport off it), only the server knows whether this copy counts: it is asked once, and a route planned from the spot is its answer.
 */
function arriveOnFoot(s: WatchState, me: WatchPos): void {
  const t = s.trip;
  const route = s.route;
  if (!t || t.autoPlay || route.kind !== 'route' || t.pin?.otherRealm || routeIsOld(t)) return;
  if (!reachesTarget(me, route.steps[route.steps.length - 1]!)) return;
  if (inRightCopy(t, route)) { arrived(s); return; }
  if (t.plannedAtTarget) return;
  askAgain(s, 'wrong-realm', true);
  t.askedAtTarget = true;
}

function pinChanged(s: WatchState, out: Out, pin: WatchPin | null, movedOn: boolean, now: number): void {
  const t = s.trip!;
  if (t.testTarget) return;
  const before = t.pin;
  t.pin = pin && copyPin(pin);
  t.pinAt = now;
  if (pin === null) {
    t.pinSettleAt = null;
    if (before === null || before === undefined) return;
    pinGone(s, out, before, movedOn);
    return;
  }
  // The first report of a pin not known when the request went out is its baseline.
  if (t.askedPin === undefined) { t.askedPin = t.pin; return; }
  if (t.askedPin !== null && samePlace(t.askedPin, pin)) { t.pinSettleAt = null; return; }
  // Every further move restarts the wait; a repeat of the same place (the feed re-sends all pins) does not.
  if (!before || !samePlace(before, pin)) t.pinSettleAt = now + PIN_SETTLE_MS;
}

/** `movedOn`: the pin went with its quest step, so ending the trip says nothing (the cleared route reads as a plain stop). */
function pinGone(s: WatchState, out: Out, last: WatchPin, movedOn: boolean): void {
  const t = s.trip!;
  const route = s.route;
  const step = route.kind === 'route' ? route.steps[route.steps.length - 1]! : null;
  const target: WatchPos = step ? startOf(step) : last;
  const dungeon = step ? (step.flags & NavStepFlag.Indoor) !== 0 : false;
  // Near the spot in another realm is not near the target. (An agent's walk ends its trip itself, as below.) A player pin is flagged there,
  // and the server clears a reached one only in its own realm; the quest pin (indicator 0) carries no flag when it names no realm.
  const questElsewhere = t.indicator === 0 && (t.askedAtTarget || (route.kind === 'route' && !inRightCopy(t, route)));
  const otherCopy = !t.autoPlay && (last.otherRealm || questElsewhere);
  if (!otherCopy && s.me && flatDistance(s.me, target) <= PIN_GONE_NEAR_M) {
    // On the floor below or above: the held route still knows where the target is. An agent's walk ends the trip itself.
    if (!atPlace(s.me, target, dungeon, PIN_GONE_NEAR_M) || t.autoPlay) return;
    arrived(s);
    return;
  }
  if (!movedOn) out.note = NOTE_TARGET_GONE;
  end(s, { kind: 'cleared', indicator: t.indicator, reason: movedOn ? NavClearReason.Stopped : NavClearReason.TargetGone });
}

/** Remembered, even while a request waits: the plan on its way may be from before the change. `pump` decides when to ask. */
function trackerChanged(s: WatchState): void {
  const t = s.trip;
  if (t && (t.waiting || t.retry || t.queued || gatedAhead(s.route))) t.gatePending = true;
}

function portalRefused(s: WatchState, out: Out): void {
  const t = s.trip;
  if (!t || s.route.kind !== 'route') return;
  const step = s.route.steps[s.route.current]!;
  if (step.kind !== NavStepKind.Portal) return;
  const id = stepId(step);
  if (t.refused === id) { out.stepFailed = true; return; }
  t.refused = id;
  askAgain(s, 'portal-refused', true);
}

/** Everything that happens because time has passed, or because what held an ask back is gone. */
function pump(s: WatchState, out: Out, now: number): void {
  const t = s.trip;
  if (!t || out.send) return;

  const w = t.waiting;
  if (w) {
    if (now - w.sentAt < ANSWER_WAIT_MS) return;
    if (!w.resent) {
      // The same id, so a late answer to the first send still counts.
      t.waiting = { ...w, sentAt: now, resent: true };
      s.lastSentAt = now;
      out.send = requestOf(t, w.requestId, 'resend');
      return;
    }
    if (keptOldRoute(t)) return;
    out.note = NOTE_NO_ANSWER;
    end(s, { kind: 'cleared', indicator: t.indicator, reason: CLIENT_NO_ANSWER });
    return;
  }

  // The last jump is done and the target is still in another realm: the landing was wrong.
  if (t.lastJumpAt !== null && now - t.lastJumpAt >= REALM_SETTLE_MS && s.route.kind === 'route' && t.pin?.otherRealm) askAgain(s, 'wrong-realm', true);
  if (t.pinSettleAt !== null && now >= t.pinSettleAt) {
    t.pinSettleAt = null;
    askAgain(s, 'pin-moved', false);
  }

  if (s.inPortal || (s.lastSentAt !== null && now - s.lastSentAt < ASK_GAP_MS)) return;
  // A retry is bounded by its own 20 s, so it does not count toward the automatic limit.
  if (t.retry) {
    if (now >= t.retry.at) send(s, out, 'retry', now);
    return;
  }
  if (!t.queued) {
    // Bounded by its own GATE_ASK_MS, so it does not count toward the automatic limit: a busy kill count must not end a trip.
    if (t.gatePending && gatedAhead(s.route) && now >= gateFreeAt(t)) {
      t.gateAskedAt = now;
      send(s, out, 'quest-gate', now);
    }
    return;
  }
  s.autoAsks = s.autoAsks.filter((at) => now - at < AUTO_ASK_WINDOW_MS);
  if (s.autoAsks.length >= AUTO_ASK_LIMIT) {
    out.note = NOTE_ROUTE_LOST;
    end(s, { kind: 'cleared', indicator: t.indicator, reason: CLIENT_ROUTE_LOST });
    return;
  }
  s.autoAsks.push(now);
  send(s, out, t.queued, now);
}
