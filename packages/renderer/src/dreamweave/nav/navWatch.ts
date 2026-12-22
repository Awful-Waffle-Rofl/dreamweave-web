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
 *  - `landing` is the server's teleport message (its own cell and point), never a forced-position correction;
 *  - `position` is fed only while the player is in the world: the first one after a `landing` means "the arrival is on screen";
 *  - `pin` is the trip's own pin (a player pin's slot, or the quest pin for indicator 0), null when it is not there.
 */
import { ELEVATED_GOAL_M, LANDBLOCK_M } from './navFollow.js';
import type { NavState } from './navStore.js';
import { NavClearReason, NavStepFlag, NavStepKind, type NavRouteMsg, type NavStep } from './navWire.js';

/** Cleared reasons the watch itself gives, never on the wire: high in the byte so a new server reason cannot collide soon. */
export const CLIENT_ROUTE_LOST = 200;
/** As above: the request and its resend both went unanswered. */
export const CLIENT_NO_ANSWER = 201;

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
/** The pin feed (1 Hz on the server) gets this long after the last jump to re-send its "other realm" flag before the flag is believed. */
export const REALM_SETTLE_MS = 3000;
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
  /** The target is still in another realm after the last jump. */
  | 'wrong-realm'
  /** The server said "not ready" or "too soon". */
  | 'retry'
  /** No answer in time. */
  | 'resend';

export interface WatchRequest { indicator: number; requestId: number; reason: AskReason }

export type WatchInput =
  /** The player pressed Directions, or an agent trip began. `pin` absent: not known yet. */
  | { type: 'start'; indicator: number; autoPlay: boolean; pin?: WatchPin | null; now: number }
  /** An Auto Play trip took over the held one (true) or let go of it (false). */
  | { type: 'autoPlay'; on: boolean; now: number }
  /** The trip was cancelled. */
  | { type: 'stop'; now: number }
  /** The session ended. */
  | { type: 'reset'; now: number }
  /** A NavRoute message; `requestId` is its header's echo, 0 from an old server. */
  | { type: 'answer'; msg: NavRouteMsg; requestId: number; now: number }
  | { type: 'landing'; at: WatchPos; now: number }
  | { type: 'position'; at: WatchPos; now: number }
  /** `me`: where the player stands now, when the host knows (a vanished pin is judged by it). */
  | { type: 'pin'; indicator: number; pin: WatchPin | null; me?: WatchPos | null; now: number }
  | { type: 'tracker'; now: number }
  /** The agent's portal for the current step would not take. */
  | { type: 'portalRefused'; now: number }
  /** The agent walker's final walk succeeded. */
  | { type: 'walkArrived'; now: number }
  | { type: 'tick'; now: number };

interface Trip {
  indicator: number;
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
  /** When the route's last jump landed; null until then. */
  lastJumpAt: number | null;
  /** The quest-gated steps already asked about ("ask once"). */
  askedGates: string;
  /** The portal step already asked about after a refusal. */
  refused: string;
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

const landblock = (cell: number): number => (cell >>> 16) & 0xffff;
const globalX = (p: WatchPos): number => ((p.cell >>> 24) & 0xff) * LANDBLOCK_M + p.x;
const globalY = (p: WatchPos): number => ((p.cell >>> 16) & 0xff) * LANDBLOCK_M + p.y;
const flatDistance = (a: WatchPos, b: WatchPos): number => Math.hypot(globalX(a) - globalX(b), globalY(a) - globalY(b));
const startOf = (s: NavStep): WatchPos => ({ cell: s.cell, x: s.x, y: s.y, z: s.z });
const landingOf = (s: NavStep): WatchPos => ({ cell: s.toCell, x: s.toX, y: s.toY, z: s.toZ });

/** `me` is within `radius` of the place on the map and on its floor; a dungeon place also needs its landblock. */
function atPlace(me: WatchPos, place: WatchPos, dungeon: boolean, radius: number): boolean {
  if (dungeon && landblock(me.cell) !== landblock(place.cell)) return false;
  return flatDistance(me, place) <= radius && Math.abs(me.z - place.z) < FLOOR_GAP_M;
}

/** Whether a teleport to `at` is the one this jump step plans. The Indoor and ToIndoor flags are the planner's dungeon rule. */
function landedAsPlanned(jump: NavStep, at: WatchPos): boolean {
  if (jump.kind === NavStepKind.Walk) return false;
  const to = landingOf(jump);
  if ((jump.flags & NavStepFlag.ToIndoor) === 0) return flatDistance(at, to) <= OUTDOOR_LANDING_M;
  if (landblock(at.cell) !== landblock(to.cell)) return false;
  const hop = (jump.flags & NavStepFlag.Indoor) !== 0 && landblock(jump.cell) === landblock(jump.toCell);
  return !hop || Math.hypot(flatDistance(at, to), at.z - to.z) <= HOP_LANDING_M;
}

/** The teleport stayed in the dungeon the step is done in, so the step is still there to do (the agent's walker hops like this itself). */
function stayedInStepDungeon(step: NavStep, at: WatchPos): boolean {
  return (step.flags & NavStepFlag.Indoor) !== 0 && landblock(at.cell) === landblock(step.cell);
}

const stepId = (s: NavStep): string => `${s.kind}:${s.cell}:${s.x}:${s.y}:${s.z}:${s.toCell}`;
const lockedSteps = (steps: readonly NavStep[]): string => steps.filter((s) => (s.flags & NavStepFlag.Locked) !== 0).map(stepId).join('|');
const samePlace = (a: WatchPos, b: WatchPos): boolean => a.cell === b.cell && a.x === b.x && a.y === b.y && a.z === b.z;

/** Whether a `position` input at `me` would change anything. Allocates nothing: the host asks this many times a second. */
export function positionMatters(state: WatchState, me: WatchPos): boolean {
  if (state.inPortal) return true;
  const t = state.trip;
  const route = state.route;
  if (!t || t.autoPlay || route.kind !== 'route' || t.pin?.otherRealm) return false;
  return reachesTarget(me, route.steps[route.steps.length - 1]!);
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
  }
  return at === Infinity ? null : at;
}

/** The next state for one input. Total and pure: `prev` is not changed. */
export function watchStep(prev: WatchState, input: WatchInput): WatchResult {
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
    case 'stop': if (t) end(s, { kind: 'cleared', indicator: t.indicator, reason: NavClearReason.Stopped }); return;
    case 'reset': end(s, { kind: 'none' }); s.inPortal = false; s.me = null; s.autoAsks = []; s.lastSentAt = null; return;
    case 'answer': answer(s, out, input.msg, input.requestId, input.now); return;
    case 'landing': landing(s, input.at, input.now); return;
    case 'position':
      s.me = input.at;
      s.inPortal = false;
      arriveOnFoot(s, input.at);
      return;
    case 'pin':
      if (input.me) s.me = input.me;
      if (t && t.indicator === input.indicator) pinChanged(s, out, input.pin, input.now);
      return;
    case 'tracker': trackerChanged(s); return;
    case 'portalRefused': portalRefused(s, out); return;
    case 'walkArrived':
      if (!t || s.route.kind !== 'route' || s.route.current !== s.route.steps.length - 1) return;
      if (t.pin?.otherRealm) askAgain(s, 'wrong-realm', true);
      else arrived(s);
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
  t.retry = null;
  t.lastJumpAt = null;
  if (drop) s.route = { kind: 'pending', indicator: t.indicator };
}

function start(s: WatchState, out: Out, input: Extract<WatchInput, { type: 'start' }>): void {
  // A repeat press while the same target's answer is awaited is a double click.
  if (s.trip && s.trip.indicator === input.indicator && s.trip.waiting) {
    s.trip.autoPlay = input.autoPlay;
    return;
  }
  s.trip = {
    indicator: input.indicator, autoPlay: input.autoPlay, waiting: null, queued: null, retry: null,
    pin: input.pin, askedPin: input.pin, pinSettleAt: null, lastJumpAt: null, askedGates: '', refused: '',
  };
  // A person asking again starts the automatic count over.
  s.autoAsks = [];
  send(s, out, 'start', input.now);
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
  t.lastJumpAt = null;
  s.lastSentAt = now;
  s.route = { kind: 'pending', indicator: t.indicator };
  out.send = { indicator: t.indicator, requestId, reason };
}

function answer(s: WatchState, out: Out, msg: NavRouteMsg, requestId: number, now: number): void {
  if (msg.kind === 'disabled') { end(s, { kind: 'disabled' }); return; }
  const t = s.trip;
  // Pending is never an answer, and nothing that was not asked for is taken (an old server's step advances and replans).
  if (msg.kind === 'pending' || !t || !t.waiting || msg.indicator !== t.indicator) return;
  // An old server echoes no id; its snapshot counts only at step 0. Any other id is an answer a teleport or a newer ask overtook.
  if (requestId !== t.waiting.requestId && requestId !== 0) return;

  if (msg.kind === 'snapshot') {
    if (requestId === 0 && msg.current !== 0) return;
    t.waiting = null;
    t.retry = null;
    if (msg.steps.length === 0) { end(s, { kind: 'cleared', indicator: t.indicator, reason: NavClearReason.NoRoute }); return; }
    s.route = { kind: 'route', indicator: t.indicator, current: 0, steps: msg.steps.slice() };
    return;
  }

  // Stopped and Arrived are an old server's verdicts on the trip, which are no longer its to give.
  if (msg.reason === NavClearReason.Stopped || msg.reason === NavClearReason.Arrived) return;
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

function landing(s: WatchState, at: WatchPos, now: number): void {
  s.me = at;
  s.inPortal = true;
  const t = s.trip;
  if (!t) return;
  // The answer on its way was planned from the old place.
  if (t.waiting) {
    t.waiting = null;
    askAgain(s, 'teleport', true);
    return;
  }
  const route = s.route;
  if (route.kind !== 'route') return;
  if (arriveOnFoot(s, at)) return;
  const step = route.steps[route.current]!;
  const next = route.current + 1;
  if (next < route.steps.length && landedAsPlanned(step, at)) {
    s.route = { ...route, current: next };
    if (next === route.steps.length - 1) t.lastJumpAt = now;
    return;
  }
  if (stayedInStepDungeon(step, at)) return;
  askAgain(s, 'teleport', true);
}

/** The arrival rule for a player walking by hand, on any step. Returns whether the trip ended here. */
function arriveOnFoot(s: WatchState, me: WatchPos): boolean {
  const t = s.trip;
  const route = s.route;
  if (!t || t.autoPlay || route.kind !== 'route' || t.pin?.otherRealm) return false;
  const target = route.steps[route.steps.length - 1]!;
  if (!reachesTarget(me, target)) return false;
  arrived(s);
  return true;
}

/** On the final walk the Indoor flag means the target is in a dungeon. */
const reachesTarget = (me: WatchPos, target: NavStep): boolean => atPlace(me, target, (target.flags & NavStepFlag.Indoor) !== 0, HAND_ARRIVE_M);

function pinChanged(s: WatchState, out: Out, pin: WatchPin | null, now: number): void {
  const t = s.trip!;
  const before = t.pin;
  t.pin = pin;
  if (pin === null) {
    t.pinSettleAt = null;
    if (before === null || before === undefined) return;
    pinGone(s, out, before);
    return;
  }
  // The first report of a pin not known when the request went out is its baseline.
  if (t.askedPin === undefined) { t.askedPin = pin; return; }
  if (t.askedPin !== null && samePlace(t.askedPin, pin)) { t.pinSettleAt = null; return; }
  // Every further move restarts the wait; a repeat of the same place (the feed re-sends all pins) does not.
  if (!before || !samePlace(before, pin)) t.pinSettleAt = now + PIN_SETTLE_MS;
}

function pinGone(s: WatchState, out: Out, last: WatchPin): void {
  const t = s.trip!;
  const route = s.route;
  const step = route.kind === 'route' ? route.steps[route.steps.length - 1]! : null;
  const target: WatchPos = step ? startOf(step) : last;
  const dungeon = step ? (step.flags & NavStepFlag.Indoor) !== 0 : false;
  if (s.me && flatDistance(s.me, target) <= PIN_GONE_NEAR_M) {
    // On the floor below or above: the held route still knows where the target is. An agent's walk ends the trip itself.
    if (!atPlace(s.me, target, dungeon, PIN_GONE_NEAR_M) || t.autoPlay) return;
    arrived(s);
    return;
  }
  out.note = NOTE_TARGET_GONE;
  end(s, { kind: 'cleared', indicator: t.indicator, reason: NavClearReason.TargetGone });
}

function trackerChanged(s: WatchState): void {
  const t = s.trip;
  if (!t || s.route.kind !== 'route') return;
  const gates = lockedSteps(s.route.steps.slice(s.route.current));
  if (!gates || gates === t.askedGates) return;
  t.askedGates = gates;
  askAgain(s, 'quest-gate', false);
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
      out.send = { indicator: t.indicator, requestId: w.requestId, reason: 'resend' };
      return;
    }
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
  if (!t.queued) return;
  s.autoAsks = s.autoAsks.filter((at) => now - at < AUTO_ASK_WINDOW_MS);
  if (s.autoAsks.length >= AUTO_ASK_LIMIT) {
    out.note = NOTE_ROUTE_LOST;
    end(s, { kind: 'cleared', indicator: t.indicator, reason: CLIENT_ROUTE_LOST });
    return;
  }
  s.autoAsks.push(now);
  send(s, out, t.queued, now);
}
