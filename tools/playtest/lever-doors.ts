/**
 * Strict playtest: getting through a door only a lever, button or pressure plate opens, from the playbook's offline `leverDoors` map (playbook.ts).
 *
 * A strict walk that ends stuck behind such a door answers `reason: { kind: 'lever-only', doors }` (AgentApi.walkTo, W1). The executor hands that door to
 * `openLeverDoor`, which finds what opens it in the map (no server query), walks to it, works it, checks the door swung open in the client's own view, walks on
 * to the doorway while the door is still open, and returns; the executor then resumes the step's own walk. Test tooling only: nothing here reaches a player build.
 *
 * Order of work (owner ruling: the server gives milestones, the client does all the granular walking):
 *   1. look the door up (a leaf follows `leafOf` once). Not in the map: stuck `door-unopenable` (the world data has nothing that opens it: the executor reports it as a `data-gap`
 *      on the guide step, never a walker defect, and never guesses a lever); no openers (all traps): stuck `onlytraps`. `noopener` is left for a port that cannot read a door.
 *   2. open in the client's view already: nothing to pull (a second activation through a link SHUTS an open door: ACE Door.cs).
 *   3. the openers in the map's order (nearest the door first): the first the client's own walk reaches with the door still shut. A walk to an opener that ends stuck behind
 *      ANOTHER lever door H recurses into H (visited set, depth 3); a door met a second time, or past the depth: stuck `lever-cycle`. Every opener unreachable: stuck
 *      `opener-beyond-door`. An opener walked to and worked while the door never swings: stuck `noswing`, if no other opener does.
 *   4. `use`: walk to it and Use it. `walk`: walk onto its exact point (a plate is never Used).
 *   5. walk on to the door within its `reset` seconds; shut on arrival: work the opener once more; shut again: stuck `timed-door`.
 *
 * Every stuck reason names the door by guid and name.
 */
import type { LeverDoorEntry, LeverDoorMap, LeverOpener } from './playbook.ts';
import { isLeverLeaf } from './playbook.ts';
import type { WalkStopReason } from '../../packages/renderer/src/agent/types.ts';
import { mapCoordsText } from '../../packages/renderer/src/dreamweave/autoplay/mapCoords.ts';

/** Why a lever step ended stuck. The step's failure text starts with `stuck:<reason>: `. */
export type LeverStuck = 'noopener' | 'door-unopenable' | 'onlytraps' | 'opener-beyond-door' | 'opener-unreachable' | 'timed-door' | 'lever-cycle' | 'noswing';

/** The playbook's door reset when it names none (ACE Door.cs: ResetInterval unset means 30 s). */
export const DEFAULT_RESET_S = 30;
/** How deep one lever door's opener may itself need another lever door (the first door is depth 0). */
export const MAX_LEVER_DEPTH = 3;
/** After working an opener: how long the client's door state is polled for the swing, and how often (ms). */
export const SWING_WAIT_MS = 6000;
export const SWING_POLL_MS = 500;
/** Walking onto a plate point, or up to a switch: how near counts (m). walkTo never goes below 0.5. */
export const PLATE_WITHIN_M = 0.5;
export const SWITCH_WITHIN_M = 2;
export const DOORWAY_WITHIN_M = 2;
/** The walk to an opener's recorded point, when its object is not in view: longer than a walk's usual 60 s, under the 240 s the daemon answers an acting call at. */
export const OPENER_WALK_MS = 180_000;

/** A position as the playbook gives it: obj_Cell_Id and the landblock_instance origin (landblock-local metres). */
export interface LeverPoint { cell: number; x: number; y: number; z: number }

/** What a walk answers, as far as a lever step reads it. */
export interface LeverWalkAnswer { ok: boolean; text: string; reason?: WalkStopReason }

/** The slice of AgentPort a lever step uses. `walkToPoint` and `doorOpen` are the two methods only this module needs; a port without them cannot work a lever. */
export interface LeverAgent {
  walkTo(target: string): Promise<LeverWalkAnswer>;
  use(target: string): Promise<{ ok: boolean; text: string }>;
  /** Walk to a point (a plate's exact spot, or where the data puts a switch), stopping within `within` metres of it. */
  walkToPoint?(point: LeverPoint, within: number, timeoutMs?: number): Promise<LeverWalkAnswer>;
  /**
   * The door's state in the client's own view: true open, false shut, null not in view (or not known). `null` is read as NOT open before a pull and as open at the doorway (see openLeverDoor).
   * Not wrapped by the executor's daemon-loss check: a lost daemon reads as null and the next walk call raises the abort.
   */
  doorOpen?(guid: number): Promise<boolean | null>;
  /** Whether the client lists object `guid` now: false when it never had it, lost it or let it go; null with no daemon. A failed `observe` throws, as `doorOpen`'s does. */
  inView?(guid: number): Promise<boolean | null>;
}

export interface LeverEnv {
  /** `door:opener` of swings nobody saw (the door was out of view and was not seen open after): tried last, and added to here. */
  doubted?: Set<string>;
  map: LeverDoorMap;
  agent: LeverAgent;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Throws when the guide's deadline has passed (the executor's own check). */
  checkDeadline(): void;
  /** One line for the step's notes and the log. */
  note(line: string): void;
}

export interface DoorRef { guid: number; name: string }

export type LeverResult = { ok: true; note: string; unconfirmed?: true } | { ok: false; reason: LeverStuck; door: DoorRef; detail: string };

/** `#<guid in hex>`: how the agent tools take an object by id. */
export const guidTarget = (guid: number): string => `#${(guid >>> 0).toString(16)}`;

/** The door's text in a failure: `Door "Iron Door" (guid 1879048200)`. */
export const doorText = (d: DoorRef): string => `${d.name ? `"${d.name}" ` : ''}(guid ${d.guid})`;

/** Landblock-local to global metres (AgentApi.ts toGlobal): the cell's landblock column and row, 192 m each. */
export function globalOf(p: LeverPoint): { x: number; y: number } {
  return { x: ((p.cell >>> 24) & 0xff) * 192 + p.x, y: ((p.cell >>> 16) & 0xff) * 192 + p.y };
}

/** The point as a walk target: map coordinates to 4 decimals (about 2 cm), and the height `walkTo` takes as `z` (global z is the landblock-local z). */
export function pointTarget(p: LeverPoint): { target: string; z: number } {
  return { target: mapCoordsText(globalOf(p)), z: p.z };
}

/** The entry that says what opens `guid`: its own, or its parent's when it is the second leaf of a double door (followed once). Null when the map holds nothing for it. */
export function resolveDoor(map: LeverDoorMap, guid: number): { guid: number; entry: LeverDoorEntry } | null {
  const e = map[String(guid)];
  if (e === undefined) return null;
  if (!isLeverLeaf(e)) return { guid, entry: e };
  const p = map[String(e.leafOf)];
  return p !== undefined && !isLeverLeaf(p) ? { guid: e.leafOf, entry: p } : null;
}

/** The finding's sentence: the fault is in the guide step's instructions, not the walker. */
export const DOOR_UNOPENABLE_TEXT = 'the playbook\'s lever-door data (lever, plate and door links) names nothing that opens this door; the guide step needs instructions that reach an opener the data has, or the data needs the opener';

/**
 * The doors the playbook's data names an opener for: every door with at least one opener (a trap is not one), and the second leaf of a double door whose parent has one
 * (resolveDoor's rule). The executor tells the page (AgentApi.setDataOpenerDoors): a shut not-by-hand door NOT in this list has nothing in the data that opens it.
 */
export function openerDoorGuids(map: LeverDoorMap): number[] {
  const out: number[] = [];
  for (const key of Object.keys(map)) {
    const guid = Number(key);
    const found = resolveDoor(map, guid);
    if (found !== null && found.entry.openers.length > 0) out.push(guid);
  }
  return out;
}

const stuck = (reason: LeverStuck, door: DoorRef, detail: string): LeverResult => ({ ok: false, reason, door, detail });

/**
 * Open `door` (a guid and name the walk named) and walk on to its doorway. `stack` is the lever doors being opened above this one, outermost first (the cycle check and the
 * depth). Resolves ok when the door stands open (or not known shut) at the doorway; otherwise the stuck reason.
 */
export async function openLeverDoor(env: LeverEnv, door: DoorRef, stack: readonly number[] = []): Promise<LeverResult> {
  const { agent } = env;
  if (agent.doorOpen === undefined || agent.walkToPoint === undefined) return stuck('noopener', door, 'this agent port cannot read a door or walk to a point, so no lever can be worked');
  const found = resolveDoor(env.map, door.guid);
  if (found === null) return stuck('door-unopenable', door, `the playbook's leverDoors names nothing that opens ${doorText(door)}: ${DOOR_UNOPENABLE_TEXT}`);
  const { entry } = found;
  if (entry.openers.length === 0) return stuck('onlytraps', door, `every opener of ${doorText(door)} is a trap (${entry.skipped} skipped), so the playbook offers none to work`);

  // 2. open now: walk on, never pull. A second activation through a link shuts an open door.
  if ((await agent.doorOpen(door.guid)) === true) return { ok: true, note: `${doorText(door)} is already open: nothing pulled` };

  const resetS = entry.reset > 0 ? entry.reset : DEFAULT_RESET_S;
  const here = new Set([door.guid, found.guid]);
  const ctx: ReachCtx = { env, door, stack, here };
  const failures: string[] = [];
  let reachedAny = false;
  let unreached = false;

  const doubt = (op: LeverOpener): string => `${found.guid}:${op.guid}`;
  for (const op of [...entry.openers].sort((a, b) => Number(env.doubted?.has(doubt(a)) === true) - Number(env.doubted?.has(doubt(b)) === true))) {
    const opName = `${op.kind === 'use' ? 'switch' : 'plate'} ${op.guid} (wcid ${op.wcid})`;
    // 3-4. reach it with the door still shut (a lever door in the way is opened first), re-read the door, work it, confirm the swing.
    const first = await pullOpener(ctx, op);
    if (first.kind === 'cycle') return first.result;
    if (first.kind === 'unreachable') { failures.push(`${opName}: ${first.why}`); unreached ||= first.unseen === true; continue; }
    reachedAny = true;
    if (first.kind === 'noswing') { failures.push(`${opName}: ${first.why}`); continue; }

    // 5. on to the doorway within `reset`: shut on arrival, work it once more.
    let openedAt = env.now();
    let unconfirmed = first.unconfirmed === true;
    for (let pull = 1; pull <= 2; pull++) {
      const arrive = await agent.walkTo(guidTarget(door.guid));
      const after = Math.round((env.now() - openedAt) / 1000);
      // `null` here (the door is not in the client's list) counts as open: the walk just stopped at this door, so a door that is gone from the list is not one that shut. At the entry
      // and before a pull `null` counts as NOT open, so the pull still happens and never shuts an open door the client can see. From an opener that was out of view `null` also
      // passes the swing check (`work`): such a swing is unconfirmed unless the door is seen open here, and its opener goes last the next time.
      const seen = await agent.doorOpen(door.guid);
      if (seen !== false) {
        env.note(`${doorText(door)}: opened by ${opName}; at the doorway ${after} s after it swung (it shuts after ${Math.round(resetS)} s)${arrive.ok ? '' : ` (the walk said: ${arrive.text.split('\n')[0]})`}`);
        if (!unconfirmed || seen === true) return { ok: true, note: `${doorText(door)} opened by ${opName}` };
        env.doubted?.add(doubt(op));
        return { ok: true, note: `${doorText(door)}: ${opName} was worked, the door was not seen to open`, unconfirmed: true };
      }
      if (pull === 2) break;
      env.note(`${doorText(door)} was shut again on arrival (${after} s after it swung, reset ${Math.round(resetS)} s): working ${opName} once more`);
      const again = await pullOpener(ctx, op);
      if (again.kind === 'cycle') return again.result;
      if (again.kind === 'unreachable') return stuck('timed-door', door, `${doorText(door)} shut again before the walk got there (reset ${Math.round(resetS)} s) and ${opName} could not be reached to open it again: ${again.why}`);
      if (again.kind === 'noswing') return stuck('timed-door', door, `${doorText(door)} shut again before the walk got there (reset ${Math.round(resetS)} s) and ${opName} did not open it the second time: ${again.why}`);
      openedAt = env.now();
      unconfirmed = again.unconfirmed === true;
    }
    return stuck('timed-door', door, `${doorText(door)} was shut on arrival twice, working ${opName} each time (reset ${Math.round(resetS)} s)`);
  }

  // Every opener failed: one reached and worked with the door never swinging is `noswing`; none reached is `opener-unreachable` when one was out of view and could not be
  // got to (where it lies from the door is then not known), else `opener-beyond-door`.
  return stuck(reachedAny ? 'noswing' : unreached ? 'opener-unreachable' : 'opener-beyond-door', door, `${entry.openers.length} opener(s) of ${doorText(door)} tried: ${failures.join('; ')}`);
}

/**
 * One pull of `op`: reach it, re-read the door, work it and wait for the swing. Rule 2 holds here too: the door is read again after the opener is reached (a lever door opened on the
 * way may link to this door as well) and nothing is pulled when it is open, because a second activation through a link SHUTS an open door. `swung` also covers a door found open.
 */
async function pullOpener(c: ReachCtx, op: LeverOpener): Promise<{ kind: 'swung'; unconfirmed?: boolean } | { kind: 'noswing'; why: string } | { kind: 'unreachable'; why: string; unseen?: boolean } | { kind: 'cycle'; result: LeverResult }> {
  const { env, door } = c;
  env.checkDeadline();
  const reached = await reachOpener(c, op);
  if (reached.kind === 'cycle' || reached.kind === 'unreachable') return reached;
  if (reached.kind === 'open' || (await env.agent.doorOpen!(door.guid)) === true) {
    env.note(`${doorText(door)} stands open already (opened on the way to opener ${op.guid}): nothing pulled`);
    return { kind: 'swung' };
  }
  env.checkDeadline();
  const ok = reached as { note: string; unseen?: boolean };
  const w = await work(env, op, door, ok.note, ok.unseen === true);
  return w.swung ? { kind: 'swung', unconfirmed: w.unconfirmed } : { kind: 'noswing', why: w.why };
}

interface ReachCtx { env: LeverEnv; door: DoorRef; stack: readonly number[]; here: ReadonlySet<number> }
type Reached = { kind: 'ok'; note: string; unseen?: boolean } | { kind: 'open' } | { kind: 'unreachable'; why: string; unseen?: boolean } | { kind: 'cycle'; result: LeverResult };

/**
 * Walk to `op` (its object for a switch, its exact point for a plate). A switch whose object is not in view is walked to by its recorded point, then asked for again.
 * A lever door that stops the walk is opened first (recursion), then the walk is made once more.
 * The door being opened itself in the way means the opener is beyond it (unreachable); a door already being opened above, or one past the depth, is a cycle.
 */
async function reachOpener(c: ReachCtx, op: LeverOpener): Promise<Reached> {
  const { env, door, stack, here } = c;
  const { agent } = env;
  const label = doorText(door);
  let outOfView = false;
  // Asked of the client's object list, not of the walk's words: `walkTo` words an object it lacks, has let go or lost on the way in several ways.
  const gone = async (): Promise<boolean> => (await agent.inView?.(op.guid)) === false;
  const go = async (): Promise<LeverWalkAnswer> => {
    const at = { cell: op.cell, x: op.x, y: op.y, z: op.z };
    if (op.kind !== 'use') return agent.walkToPoint!(at, PLATE_WITHIN_M);
    const w = await agent.walkTo(guidTarget(op.guid));
    if (w.ok || w.reason !== undefined || !(await gone())) return w;
    outOfView = true;
    env.checkDeadline();
    env.note(`opener ${op.guid} of ${label} is out of view: walking to its recorded point`);
    const p = await agent.walkToPoint!(at, SWITCH_WITHIN_M, OPENER_WALK_MS);
    // A lever door in the way comes back as `p.reason`, for the loop below.
    if (!p.ok) return { ...p, text: `it is out of view, and the walk to its recorded point failed: ${p.text}` };
    const again = await agent.walkTo(guidTarget(op.guid));
    return again.ok || !(await gone()) ? again : { ...again, text: `the walk reached its recorded point and it is not there: ${again.text}` };
  };
  let w = await go();
  for (let hops = 0; !w.ok && w.reason?.kind === 'lever-only' && hops < MAX_LEVER_DEPTH; hops++) {
    const named = w.reason.doors;
    const above = named.find((d) => stack.includes(d.guid));
    if (above !== undefined) return { kind: 'cycle', result: stuck('lever-cycle', above, `walking to ${label}'s opener ${op.guid} is stopped by ${doorText(above)}, which is already being opened (${[...stack, door.guid].join(' -> ')})`) };
    const h = named.find((d) => !here.has(d.guid)) ?? null;
    if (h === null) return { kind: 'unreachable', why: `it lies beyond ${label} itself: the walk is stopped by the door it should open` };
    if (stack.length + 1 > MAX_LEVER_DEPTH) return { kind: 'cycle', result: stuck('lever-cycle', h, `opening ${doorText(h)} to reach ${label}'s opener ${op.guid} goes more than ${MAX_LEVER_DEPTH} lever doors deep (${[...stack, door.guid, h.guid].join(' -> ')})`) };
    env.note(`the way to opener ${op.guid} of ${label} is stopped by lever door ${doorText(h)}: opening that first`);
    env.checkDeadline();
    const inner = await openLeverDoor(env, h, [...stack, door.guid]);
    if (!inner.ok) {
      if (inner.reason === 'lever-cycle') return { kind: 'cycle', result: inner };
      return { kind: 'unreachable', why: `it lies behind ${doorText(h)}, which could not be opened (${inner.reason}: ${inner.detail})` };
    }
    // The door opened to get here may have opened THIS door too (one switch, several links): then nothing more is walked to or stepped on.
    if ((await agent.doorOpen!(door.guid)) === true) return { kind: 'open' };
    env.checkDeadline();
    w = await go();
  }
  const unseen = outOfView ? { unseen: true } : {};
  if (w.ok) return { kind: 'ok', note: `reached ${op.kind === 'use' ? 'the switch' : 'the plate'} ${op.guid}`, ...unseen };
  if (w.reason?.kind === 'lever-only') return { kind: 'cycle', result: stuck('lever-cycle', w.reason.doors[0] ?? door, `walking to ${label}'s opener ${op.guid} was stopped by a lever door ${MAX_LEVER_DEPTH} times in a row`) };
  return { kind: 'unreachable', why: `the walk to it failed: ${w.text.split('\n')[0]}`, ...unseen };
}

/**
 * Work an opener already stood at (use the switch; a plate is stepped on by the walk that reached it) and wait for the door to swing open in the client's view. From a
 * switch that was out of view the door may be out of view too: a door that reads unknown (not shut) is then taken as swung, and the walk on to it finds out.
 */
async function work(env: LeverEnv, op: LeverOpener, door: DoorRef, reachedNote: string, unseen: boolean): Promise<{ swung: true; unconfirmed?: boolean } | { swung: false; why: string }> {
  const { agent } = env;
  if (op.kind === 'use') {
    const u = await agent.use(guidTarget(op.guid));
    if (!u.ok) return { swung: false, why: `reached, but the Use was refused: ${u.text.split('\n')[0]}` };
  }
  env.note(`${reachedNote}${op.kind === 'use' ? ', used it' : ' (stepped on, not used)'}${op.via.length ? `; it works the door through ${op.via.join(', ')}` : ''}`);
  let state: boolean | null = null;
  for (let t = 0; t <= SWING_WAIT_MS; t += SWING_POLL_MS) {
    state = await agent.doorOpen!(door.guid);
    if (state === true) return { swung: true };
    await env.sleep(SWING_POLL_MS);
  }
  if (unseen && state === null) {
    env.note(`${doorText(door)} is out of view from ${op.guid}: its swing is not confirmed here`);
    return { swung: true, unconfirmed: true };
  }
  return { swung: false, why: `reached and worked, but ${doorText(door)} did not swing open within ${Math.round(SWING_WAIT_MS / 1000)} s` };
}
