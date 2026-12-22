/**
 * Nav-to route follower, the decision half (see navWire.ts, navStore.ts, navWatch.ts).
 *
 * Pure: `decideFollow` takes what the client knows (the held route state, where the character stands, the outcome of the
 * action it asked for last) and returns the ONE next thing to do. No DOM, no clock, no network, no agent API: the executor
 * (autoplay/travelController.ts) owns time, retries' bookkeeping and the walking itself. A player-safe core: it never invents
 * a step, it only does what the server planned, one step at a time, and ends in a typed reason when it cannot.
 *
 * The route:
 *  - the steps are an ordered list of at most 16; `current` is the step the player is on;
 *  - a step's cell/xyz is the place the player must reach for that step: the portal to walk into, the NPC to talk to, or (the
 *    one final Walk) the target. A Recall or Gem has no place to reach (flag NoWaypoint): the player uses it where they stand;
 *  - the server answers once and judges nothing. A jump (Portal, Talk, Recall, Gem) is done when the trip watch sees the
 *    teleport land where planned and advances `current`; the trip has ARRIVED when the final walk reports success and the
 *    character is on the target's floor, or the walk ends within the use range of a thing standing at the target.
 */
import { CLIENT_NO_ANSWER, CLIENT_ROUTE_LOST, NavClearReason, NavStepFlag, NavStepKind, type NavStep } from './navWire.js';
import type { NavState } from './navStore.js';

/** Why a trip ended without arriving. A fixed set: callers switch on it. */
export const TRAVEL_FAIL_REASONS = [
  /** No route to follow: the server found none, or the trip watch gave up asking (the detail says which). */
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
  /** The step's place is at a height (a roof, a ledge up a stair) the walk found no way to: it is not stuck on the ground, there is no way up from here. */
  'elevated-goal',
  /** A step, the wait for a route, or the whole trip ran out of time. */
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

/** How near a walk aims to get to its waypoint. */
export const WALK_WITHIN_M = 3;
/** Tries per step (the first and one retry) before a step's failure ends the trip. */
export const MAX_TRIES = 2;
/**
 * After a portal, talk, recall or gem reports it worked, how long the step advance is waited for before it is tried again. The
 * trip watch advances on the teleport message itself, which is in before the action reports, so this is only slack.
 */
export const CONFIRM_JUMP_MS = 1000;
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
  /** It reported success (walked to within reach, went through, recalled). */
  | 'ok'
  /** Something else moved the character under the action (a death, a recall): a new route is waited for as after `ok`, before trying again. */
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
  /** The trip's target, when it is not the route's own last step (cell and landblock-local point). */
  target?: { cell: number; x: number; y: number; z: number };
  /** Whether a thing in view at the target can be used from where the character stands (TravelHost.inUseRange). */
  inUseRange?: (at: { cell: number; x: number; y: number; z: number }) => boolean;
}

export interface GlobalPoint { x: number; y: number; z: number }
export interface Landing { cell: number; x: number; y: number; z: number }

export type FollowWaitWhy =
  /** A route is being asked for (the first, or a new one), or none is held yet. */
  | 'pending'
  /** Another indicator's route is the held one. */
  | 'foreign'
  /** A jump reported success; the step advance is awaited. */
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
    case NavClearReason.NoRoute: return failed('noroute', null, 'no route: the server found none');
    case NavClearReason.GraphFailed: return failed('noroute', null, 'the server could not plan a route (graph failed)');
    case NavClearReason.OtherRealm: return failed('otherrealm', null, 'the target is in another realm');
    case NavClearReason.NotHere: return failed('nothere', null, 'no route can be planned from here');
    case NavClearReason.Disabled: return failed('disabled', null, 'Nav is turned off');
    case NavClearReason.NotReady: case NavClearReason.TooSoon: return failed('noroute', null, 'not ready: the route planner stayed not ready');
    case CLIENT_ROUTE_LOST: return failed('noroute', null, 'route lost: asked again too many times in a minute');
    case CLIENT_NO_ANSWER: return failed('noroute', null, 'no answer: the server did not answer the route request');
    default: return failed('noroute', null, `the route ended (reason ${reason})`);
  }
}

/**
 * The next thing to do. Total and pure: any input yields exactly one action.
 *
 * With no route held it waits (the executor bounds how long); a Cleared ends the trip by its reason; with a route it asks for
 * the current step's action. The final walk that succeeds on the target's floor is `done`. Another action that succeeds waits
 * briefly for the step to advance, then is retried once, then ends the trip with that kind's reason (or the walker's: stuck,
 * timeout, attacked; a missing item or spell ends it at once).
 */
export function decideFollow(input: FollowInput): FollowAction {
  const { state, indicator, me, last, groundAt, target, inUseRange } = input;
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
  const mine = last && last.step === index && last.action === what ? last : null;
  if (mine) {
    if (what === 'walk' && index === state.steps.length - 1) {
      // Within the target's own use range the trip has arrived, whatever floor the walk ended on and however it ended.
      if (mine.result !== 'attacked' && inUseRange?.(target ?? step)) return { kind: 'done' };
      if (mine.result === 'ok') return afterFinalWalk(mine, index, step, me, groundAt, target?.z);
    }
    const verdict = afterAttempt(mine, what, index, step);
    if (verdict) return verdict;
  }
  return actionFor(what, index, step, me, groundAt);
}

/**
 * The final walk said it arrived. It has, if the character is on the target's floor (the walker judges height only when the
 * walk carried one). Off the floor, it is walked once more with the height, so the walker takes the stairs.
 */
function afterFinalWalk(last: FollowLast, index: number, step: NavStep, me: FollowMe | null, groundAt?: (x: number, y: number) => number | null, targetZ?: number): FollowAction {
  const gap = me ? Math.abs(me.z - (targetZ ?? stepPoint(step).z)) : 0;
  if (gap < ELEVATED_GOAL_M) return { kind: 'done' };
  if (last.tries >= MAX_TRIES) return failed('elevated-goal', index, `the walk to step ${index + 1} ended ${gap.toFixed(1)} m above or below the target`);
  const again = actionFor('walk', index, step, me, groundAt) as Extract<FollowAction, { kind: 'walk' }>;
  return { ...again, elevated: !again.indoor };
}

/** What to do about an action already tried at this step: a verdict (wait, fail), or null to try it (again). */
function afterAttempt(last: FollowLast, what: FollowActionKind, index: number, step: NavStep): FollowAction | null {
  if (last.result === 'ok' || last.result === 'moved') {
    if (last.waitedMs < CONFIRM_JUMP_MS) return { kind: 'wait', why: 'confirm-jump' };
    if (last.tries >= MAX_TRIES) {
      const said = last.result === 'moved' ? 'was interrupted by a move' : 'reported done';
      return failed(kindReason(what), index, `${what} at step ${index + 1} ${said}, but the route did not move on`);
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
