/**
 * Nav-to route follower, the decision half (see navWire.ts, navStore.ts; contract Docs/WebClient/nav-route-v1.md in the ACE repo).
 *
 * Pure: `decideFollow` takes what the client knows (the held route state, where the character stands, the outcome of the
 * action it asked for last) and returns the ONE next thing to do. No DOM, no clock, no network, no agent API: the executor
 * (autoplay/travelController.ts) owns time, retries' bookkeeping and the walking itself. A player-safe core: it never invents
 * a step, it only does what the server planned, one step at a time, and ends in a typed reason when it cannot.
 *
 * How the server shapes a route (NavPlanner, doc "Semantics"):
 *  - the steps are an ordered list of at most 16; `current` is the step the player is on; the whole route is sent again when
 *    the plan lands and whenever `current` advances (and again after a replan, which the client sees as Pending first);
 *  - a step's cell/xyz is the place the player must reach for that step: the portal to walk into, the NPC to talk to, or (the
 *    one final Walk) the target. A Recall or Gem has no place to reach (flag NoWaypoint): the player uses it where they stand;
 *  - progress is judged on the SERVER once a second: a jump (Portal, Talk, Recall, Gem) advances `current` when it sees the
 *    teleport, and the route ends with Cleared/Arrived within 10 m (3D) of the final waypoint. This module never decides a
 *    step is done on its own: after an action it waits for the server's word (CONFIRM_*_MS), and only then tries again or fails.
 */
import { NavClearReason, NavStepFlag, NavStepKind, type NavStep } from './navWire.js';
import type { NavState } from './navStore.js';

/** Why a trip ended without arriving. A fixed set: callers switch on it. */
export const TRAVEL_FAIL_REASONS = [
  /** The server found no way (NoRoute, GraphFailed). */
  'noroute',
  /** The target, or the route's current step, is in a realm the character is not in. */
  'otherrealm',
  /** The server will not route from here (an ephemeral instance: NavClearReason NotHere). */
  'nothere',
  /** The indicator's target vanished (a quest pin cleared). */
  'targetgone',
  /** The feature is off (server setting nav_route_enabled). */
  'disabled',
  /** The route was stopped by something else (a Stop, a Start for another indicator). */
  'stopped',
  /** A walk could not make progress (the walker's own give-up) and its retry did not either. */
  'stuck',
  /** A walk reported arrival twice and the server never moved the route on (the body is somewhere the server does not count as the place). */
  'no-advance',
  /** The step's place is at a height (a roof, a ledge up a stair) the walk found no way to: it is not stuck on the ground, there is no way up from here. */
  'elevated-goal',
  /** A step, the wait for the server's plan, or the whole route ran out of time. */
  'timeout',
  /** A portal could not be found or used, or using it did not move the route on. */
  'portal',
  /** An NPC to talk to could not be found or did not send the character anywhere. */
  'talk',
  /** A recall (command or spell) did not take the character anywhere. */
  'recall',
  /** A held portal gem was used and did not move the route on. */
  'gem',
  /** The route needs something the character does not have (a gem not carried, a recall spell not known). */
  'missing-item',
  /** Monsters attacked during a walk and the follower stops for that (a player decides what to do). */
  'attacked',
  /** A step the follower does not understand (a kind or a label from a newer server). */
  'unknown-step',
  /** The controller was cancelled (a player took over, a logout). */
  'cancelled',
  /** The controller was already running a trip. */
  'busy',
] as const;
export type TravelFailReason = (typeof TRAVEL_FAIL_REASONS)[number];

/** The server's arrival radius (3D, metres) for the final waypoint: the contract's "within 10 m". */
export const ARRIVE_M = 10;
/** How near a walk aims to get to its waypoint (well inside ARRIVE_M so the server's 3D test passes with slack). */
export const WALK_WITHIN_M = 3;
/** Tries per step (the first and one retry) before a step's failure ends the trip. */
export const MAX_TRIES = 2;
/** After a walk reports arrival, how long the server's Cleared(Arrived) is waited for before the walk is tried again. */
export const CONFIRM_ARRIVE_MS = 5000;
/** After a portal, talk, recall or gem reports it worked, how long the server's step advance (or replan) is waited for. */
export const CONFIRM_JUMP_MS = 8000;
/** Landblock edge, metres (the server's local x/y are within one landblock). */
export const LANDBLOCK_M = 192;
/**
 * A step this far above or below the ground under it (metres) is at a height of its own: its walk carries the height, so the walker
 * judges arrival in 3D. The agent's own storey gap (AgentApi.FLOOR_APART_M): a smaller gap is a slope the walker already takes in stride.
 */
export const ELEVATED_GOAL_M = 2.5;

/** Where the character stands, in the agent's global metres (x east, y north, z up) and its realm when known. */
export interface FollowMe { x: number; y: number; z: number; realm: number | null }

/** What the action asked for last did, as the executor saw it. */
export type FollowResult =
  /** It reported success (walked to within reach, went through, recalled). The server has yet to confirm. */
  | 'ok'
  /** Something else moved the character under the action (a death, a recall): the server's replan is waited for as after `ok`, before trying again. */
  | 'moved'
  /** A walk that gave up (the walker's stall rules ended it). */
  | 'stuck'
  /** A walk that did not arrive because its goal is at a height the walker found no way to (AgentApi walkTo `elevated`). */
  | 'elevated'
  /** The action's own time ran out. */
  | 'timeout'
  /** It was tried and refused or did nothing (the portal would not take, the NPC did not answer). */
  | 'refused'
  /** What it needs was not found (no such portal or NPC nearby, no such gem carried, recall not known). */
  | 'missing'
  /** Monsters attacked during a walk. */
  | 'attacked';

export type FollowActionKind = 'walk' | 'usePortal' | 'talk' | 'recall' | 'useGem';

/** The previous action's record. The executor resets it to null whenever the step it ran for is no longer the current one. */
export interface FollowLast {
  /** The step index it ran for. */
  step: number;
  action: FollowActionKind;
  result: FollowResult;
  /** Attempts at this step so far, this one included (1 after the first). */
  tries: number;
  /** Milliseconds since it ended. */
  waitedMs: number;
  /** The host already did its own retry of this step: a failure is not tried again. */
  final?: boolean;
}

export interface FollowInput {
  /** The held route state (NavStore.state). */
  state: NavState;
  /** Only this indicator's state counts; any other is "foreign". null: whatever is held. */
  indicator: number | null;
  me: FollowMe | null;
  last: FollowLast | null;
  /** The terrain's height (global metres) under a point, or null when unknown: what tells a step up a tower from a step on the ground. */
  groundAt?: (x: number, y: number) => number | null;
}

export interface GlobalPoint { x: number; y: number; z: number }
export interface Landing { cell: number; x: number; y: number; z: number }

export type FollowWaitWhy =
  /** A plan is being computed (Pending), or none has landed yet. */
  | 'pending'
  /** Another indicator's route is the held one. */
  | 'foreign'
  /** A walk reported arrival; the server's Cleared(Arrived) is awaited. */
  | 'confirm-arrival'
  /** A jump reported success; the server's advance is awaited. */
  | 'confirm-jump';

export type FollowAction =
  /**
   * `elevated`: the step's height is well off the ground under it, so the walk carries `point.z` (as an indoor walk does) and arrival is judged in 3D.
   * `cell`: the step's own cell id (0 or absent: unknown), the room `point` is in; the host walks to that cell and point instead of re-deriving the room from map text.
   */
  | { kind: 'walk'; step: number; label: string; point: GlobalPoint; cell?: number; within: number; indoor: boolean; elevated?: boolean; distanceM: number | null }
  | { kind: 'usePortal'; step: number; label: string; name: string; point: GlobalPoint; cell?: number; indoor: boolean; to: Landing; locked: boolean; distanceM: number | null }
  | { kind: 'talk'; step: number; label: string; name: string; point: GlobalPoint; cell?: number; indoor: boolean; to: Landing; distanceM: number | null }
  /** `command` ("/dn") is typed; `spell` ("Lifestone Recall") is cast. Exactly one is set. */
  | { kind: 'recall'; step: number; label: string; command: string | null; spell: string | null; to: Landing }
  | { kind: 'useGem'; step: number; label: string; item: string; to: Landing }
  | { kind: 'wait'; why: FollowWaitWhy }
  | { kind: 'done' }
  | { kind: 'failed'; reason: TravelFailReason; step: number | null; detail: string };

const failed = (reason: TravelFailReason, step: number | null, detail: string): FollowAction => ({ kind: 'failed', reason, step, detail });

/** The action kind a step asks for (null: a kind this client does not know). */
export function actionKindOf(kind: number): FollowActionKind | null {
  switch (kind) {
    case NavStepKind.Walk: return 'walk';
    case NavStepKind.Portal: return 'usePortal';
    case NavStepKind.Talk: return 'talk';
    case NavStepKind.Recall: return 'recall';
    case NavStepKind.Gem: return 'useGem';
    default: return null;
  }
}

/** A step's own place in global metres (landblock-local x/y plus its landblock's corner; the agent's frame). */
export function stepPoint(step: NavStep): GlobalPoint {
  return { x: ((step.cell >>> 24) & 0xff) * LANDBLOCK_M + step.x, y: ((step.cell >>> 16) & 0xff) * LANDBLOCK_M + step.y, z: step.z };
}

/** Straight-line 3D distance from the character to a global point. */
export function distanceTo(me: FollowMe, p: GlobalPoint): number {
  return Math.hypot(me.x - p.x, me.y - p.y, me.z - p.z);
}

const indoorStep = (s: NavStep): boolean => (s.flags & NavStepFlag.Indoor) !== 0 || (s.cell & 0xffff) >= 0x100;

/**
 * Identity of "this step of this route" for the executor: equal keys mean the server re-sent the same step (an in-flight
 * action carries on), unequal keys mean the route moved on or was replanned (it stops). null: no route is held.
 */
export function stepKey(state: NavState): string | null {
  if (state.kind !== 'route') return null;
  const s = state.steps[state.current];
  if (!s) return null;
  return `${state.indicator}:${state.current}:${s.kind}:${s.cell}:${s.x}:${s.y}:${s.z}:${s.toCell}`;
}

/** "Take Portal to Holtburg" or "Take Gate (quest-gated)" to the portal's own name. */
export function portalName(label: string): string {
  return label.replace(/^Take /, '').replace(/ \(quest-gated\)$/, '');
}

/** "Talk to Marae Lassel" to the NPC's name. */
export function talkName(label: string): string {
  return label.replace(/^Talk to /, '');
}

/** "Recall: /dn Drift Network" to `{ command: '/dn' }`; "Recall: Lifestone Recall" to `{ spell }`; null when the label is not a recall's. */
export function parseRecall(label: string): { command: string | null; spell: string | null } | null {
  const m = /^Recall: (.+)$/.exec(label);
  if (!m) return null;
  const text = m[1]!.trim();
  if (text.startsWith('/')) return { command: text.split(/\s+/)[0]!, spell: null };
  return text ? { command: null, spell: text } : null;
}

/** "Use Stamped Mines Gem" to the gem's name; null when the label is not a gem's. */
export function parseGem(label: string): string | null {
  const m = /^Use (.+)$/.exec(label);
  return m ? m[1]!.trim() : null;
}

/** The reason a finished action's failure ends a trip with, by what the action was. */
function kindReason(a: FollowActionKind): TravelFailReason {
  switch (a) {
    case 'walk': return 'stuck';
    case 'usePortal': return 'portal';
    case 'talk': return 'talk';
    case 'recall': return 'recall';
    case 'useGem': return 'gem';
  }
}

/** What a cleared route's reason means for the trip. */
function clearedAction(reason: number): FollowAction {
  switch (reason) {
    case NavClearReason.Arrived: return { kind: 'done' };
    case NavClearReason.Stopped: return failed('stopped', null, 'the route was stopped');
    case NavClearReason.TargetGone: return failed('targetgone', null, 'the target is gone');
    case NavClearReason.NoRoute: return failed('noroute', null, 'the server found no route');
    case NavClearReason.GraphFailed: return failed('noroute', null, 'the server could not plan a route (graph failed)');
    case NavClearReason.OtherRealm: return failed('otherrealm', null, 'the target is in another realm');
    case NavClearReason.NotHere: return failed('nothere', null, 'no route can be planned from here');
    case NavClearReason.Disabled: return failed('disabled', null, 'Nav is turned off');
    default: return failed('noroute', null, `the route ended (reason ${reason})`);
  }
}

/**
 * The next thing to do. Total and pure: any input yields exactly one action.
 *
 * With no route held it waits (the executor bounds how long); a Cleared ends the trip by its reason; with a route it asks for
 * the current step's action, and once an action has been tried it waits for the server to confirm it, then retries once, then
 * ends the trip with that kind's reason (or the walker's: stuck, timeout, attacked; a missing item or spell ends it at once).
 */
export function decideFollow(input: FollowInput): FollowAction {
  const { state, indicator, me, last, groundAt } = input;
  switch (state.kind) {
    case 'none':
    case 'pending':
      return { kind: 'wait', why: 'pending' };
    case 'disabled':
      return failed('disabled', null, 'Nav is turned off');
    case 'cleared':
      if (indicator !== null && state.indicator !== indicator) return { kind: 'wait', why: 'foreign' };
      return clearedAction(state.reason);
    case 'route':
      break;
  }
  if (indicator !== null && state.indicator !== indicator) return { kind: 'wait', why: 'foreign' };
  const index = state.current;
  const step = state.steps[index];
  if (!step) return failed('unknown-step', index, `no step ${index} in a route of ${state.steps.length}`);
  const what = actionKindOf(step.kind);
  if (what === null) return failed('unknown-step', index, `step ${index + 1} has kind ${step.kind}, which this client does not know`);
  // A step starting in another realm than the character's cannot be done from here (the server replans on a teleport; a
  // route that stays out of step with the realm is one this follower does not try to fix).
  if (me && me.realm !== null && step.realm !== me.realm) return failed('otherrealm', index, `step ${index + 1} is in realm ${step.realm}, the character is in ${me.realm}`);

  const mine = last && last.step === index && last.action === what ? last : null;
  if (mine) {
    const verdict = afterAttempt(mine, what, index, step, me);
    if (verdict) return verdict;
  }
  return actionFor(what, index, step, me, groundAt);
}

/** What to do about an action already tried at this step: a verdict (wait, fail), or null to try it (again). */
function afterAttempt(last: FollowLast, what: FollowActionKind, index: number, step: NavStep, me: FollowMe | null): FollowAction | null {
  if (last.result === 'ok' || last.result === 'moved') {
    const confirm = what === 'walk' ? CONFIRM_ARRIVE_MS : CONFIRM_JUMP_MS;
    if (last.waitedMs < confirm) return { kind: 'wait', why: what === 'walk' ? 'confirm-arrival' : 'confirm-jump' };
    if (last.tries >= MAX_TRIES) {
      const near = what === 'walk' && me ? ` (${distanceTo(me, stepPoint(step)).toFixed(1)} m from it)` : '';
      // A walk that arrived by its own count and was not credited is not stuck: the walker moved, the server's place is elsewhere (a floor off).
      const said = last.result === 'moved' ? 'was interrupted by a move' : 'reported done';
      return failed(what === 'walk' ? 'no-advance' : kindReason(what), index, `${what} at step ${index + 1} ${said}, but the server did not move the route on${near}`);
    }
    return null;
  }
  // A quest-gated portal that was not found or did not take is not tried again (a second 30 s attempt would meet the same gate).
  if (what === 'usePortal' && (step.flags & NavStepFlag.Locked) !== 0 && (last.result === 'missing' || last.result === 'refused')) {
    return failed('portal', index, `step ${index + 1} is quest-gated and the portal ${last.result === 'missing' ? 'was not found' : 'did not take'}`);
  }
  if (last.result === 'missing') {
    // A thing not carried or not known will not appear by trying again; a portal or NPC not in view yet may (it streams in).
    if (what === 'recall' || what === 'useGem') return failed('missing-item', index, `step ${index + 1}: ${step.label}`);
    return last.tries >= MAX_TRIES ? failed(kindReason(what), index, `step ${index + 1}: not found near its place`) : null;
  }
  if (last.final) return failed(kindReason(what), index, `step ${index + 1} was refused`);
  if (last.result === 'attacked') return failed('attacked', index, `attacked on the way to step ${index + 1}`);
  // The goal is up a stair or on a roof and the walker found no way to its height: a second walk meets the same wall.
  if (last.result === 'elevated') return failed('elevated-goal', index, `step ${index + 1} is at a height the walk found no way to`);
  if (last.tries >= MAX_TRIES) {
    if (last.result === 'timeout') return failed('timeout', index, `step ${index + 1} ran out of time`);
    if (last.result === 'stuck') return failed('stuck', index, `no way on at step ${index + 1}`);
    return failed(kindReason(what), index, `step ${index + 1} was refused`);
  }
  return null;
}

/** Whether a step's own height is well off the ground under it (needs the terrain: false when the host cannot say). */
export function stepElevated(step: NavStep, groundAt?: (x: number, y: number) => number | null): boolean {
  if (!groundAt) return false;
  const p = stepPoint(step);
  const ground = groundAt(p.x, p.y);
  return ground !== null && Math.abs(p.z - ground) >= ELEVATED_GOAL_M;
}

function actionFor(what: FollowActionKind, index: number, step: NavStep, me: FollowMe | null, groundAt?: (x: number, y: number) => number | null): FollowAction {
  const label = step.label;
  const point = stepPoint(step);
  const distanceM = me ? distanceTo(me, point) : null;
  const to: Landing = { cell: step.toCell, x: step.toX, y: step.toY, z: step.toZ };
  switch (what) {
    case 'walk':
      return { kind: 'walk', step: index, label, point, cell: step.cell, within: WALK_WITHIN_M, indoor: indoorStep(step), elevated: !indoorStep(step) && stepElevated(step, groundAt), distanceM };
    case 'usePortal':
      return { kind: 'usePortal', step: index, label, name: portalName(label), point, cell: step.cell, indoor: indoorStep(step), to, locked: (step.flags & NavStepFlag.Locked) !== 0, distanceM };
    case 'talk':
      return { kind: 'talk', step: index, label, name: talkName(label), point, cell: step.cell, indoor: indoorStep(step), to, distanceM };
    case 'recall': {
      const r = parseRecall(label);
      if (!r) return failed('unknown-step', index, `step ${index + 1}: "${label}" is not a recall this client can read`);
      return { kind: 'recall', step: index, label, command: r.command, spell: r.spell, to };
    }
    case 'useGem': {
      const item = parseGem(label);
      if (!item) return failed('unknown-step', index, `step ${index + 1}: "${label}" is not a gem this client can read`);
      return { kind: 'useGem', step: index, label, item, to };
    }
  }
}
