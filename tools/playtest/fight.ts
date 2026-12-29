import type { Action, Plan } from './planner.ts';
import { isRemainsOf } from '../../packages/renderer/src/dreamweave/autoplay/blockerFight.ts';
import { MELEE_ENGAGE_M } from '../../packages/renderer/src/dreamweave/autoplay/engage.ts';

/**
 * Strict playtest, fight-and-loot (docs: the strict playtest design, step 6): the pure pieces the executor's `fight` / `fightLoot` loop and the
 * runner's kit choice are built from. No I/O here; tools/playtest/executor.ts drives the loop with these, tools/playtest/run-guides.ts picks the kit.
 */

// ------------------------------------------------------------------------------------------------------------------------------------ loop constants

/** How often the loop looks at the scene (corpses, target, death). */
export const FIGHT_POLL_MS = 2000;
/**
 * How often the loop looks for a new corpse (the scene's corpse list): a kill is seen, and its loot started, within this long instead of FIGHT_POLL_MS. The slow reads
 * (Auto Fight's status call every FIGHT_STATUS_MS, the page's blow count) keep their own cadence; this is only the cheap scene read.
 */
export const FIGHT_CORPSE_POLL_MS = 500;
/**
 * Stop reasons on a refused hold (page `hold`) that end the step instead of being answered with a restart: the character left or lost the world (teleport, logout, thread)
 * or the engine faulted, so starting Auto Fight again would fight somewhere else or hide the fault. `died` is the old rule. A `takeover`, a `player` stop or no reason is a
 * run that went by itself and is started again.
 */
export const HOLD_FATAL_STOPS: ReadonlySet<string> = new Set(['died', 'teleport', 'logout', 'thread', 'fault']);
/** Where one loot's time went (page ms; AgentApi.loot `phases`): the peace wait, the settle before the Use, the Use to the listing, the picks, the close. */
export interface LootPhases {
  peaceMs: number;
  settleMs: number;
  openMs: number;
  takeMs: number;
  closeMs: number;
  totalMs: number;
  /** The character was already in peace mode at the call, so the minimum settle was skipped. */
  startedPeaceful: boolean;
  /** The server reported peace after the call, which ended the minimum settle too (absent from an older page). */
  serverConfirmed?: boolean;
  /** How long after the last pick the closing Use went out (ms), or null when none did (absent from an older page); a wait for the client to be free shows here. */
  closeSentMs?: number | null;
}
/** `phases` as one log fragment: `peace 0, settle 0, open 1200, take 900, close 600, total 2700 ms (started in peace)`. */
export const lootPhasesText = (p: LootPhases): string => `peace ${p.peaceMs}, settle ${p.settleMs}, open ${p.openMs}, take ${p.takeMs}, close ${p.closeMs}${p.closeSentMs === undefined || p.closeSentMs === null ? '' : ` (Use sent +${p.closeSentMs})`}, total ${p.totalMs} ms (${p.startedPeaceful ? 'started in peace' : 'left combat'}${p.serverConfirmed ? ', server confirmed peace' : ''})`;
/** How often a running Auto Fight is re-asked with the same options to read its stop reason and kill count (a start while a run goes keeps the count). */
export const FIGHT_STATUS_MS = 10_000;
/** Auto Fight off that failed (refused or threw): tried once more after this. */
export const FIGHT_OFF_RETRY_MS = 1000;
/** The first scene read of a fight (the baseline of old corpses) is retried this long while the page answers nothing. */
export const FIGHT_SCENE_WAIT_MS = 10_000;
/** Attack-only Auto Fight: nothing engaged for this long escalates to Attack plus Nav. */
export const FIGHT_ENGAGE_MS = 20_000;
/**
 * "Engaged" before the escalation means progress, not selection: the fight target counts as engaged only while a blow landed (Auto Fight's count rose), its health
 * changed, or it got a real step nearer (FIGHT_STUCK_NEAR_M) within this long (ms). A target that stays selected but shows none of these is unengaged, so the
 * FIGHT_ENGAGE_MS escalation to Attack plus Nav fires (a target the engage filter refuses, e.g. for no line of fire, stays selected and was never fought).
 * The blow count is read only at Auto Fight's start, its 10 s status call and the escalation, so a blow-only signal arrives at about 10 s granularity.
 */
export const FIGHT_PROGRESS_WINDOW_MS = 6000;
/** After the escalation: nothing engaged for this long ends the fight with `nodropper`. */
export const FIGHT_ESCALATED_ENGAGE_MS = 60_000;
/**
 * Engaged on the creature for this long (ms) with nothing to show for it fails the fight as `fight-stuck`: no kill, no change to the target's health and
 * no nearer to it (FIGHT_STUCK_NEAR_M). Over a kill's own budget (FIGHT_KILL_S, 60 s) so a slow kill is never taken for it, and well over the Auto Fight
 * approach's own recovery (about 25 s of stepping aside and walking round before it sets the target aside).
 */
export const FIGHT_STUCK_MS = 90_000;
/** Nearer the target than the best distance so far by this much (m) is progress. */
export const FIGHT_STUCK_NEAR_M = 1;

/** The most walk-ins (the runner walking to a present, refused creature itself) one fight action makes, at the start and at the engage window's end together. */
export const FIGHT_WALKIN_MAX = 2;
/**
 * How near (m) a walk-in goes to the creature: the page's melee reach is the target's own reach plus the character's 0.48 m plus the server's 0.6 m
 * (AgentApi.meleeReachM, about 1.6 m for a small body), and AgentApi.walkTo's own default `within` is 2 m, so 2 m puts the character inside a small creature's
 * reach and inside Auto Fight's 8 m engage range (MELEE_ENGAGE_M) with room to spare, and the walker takes a bigger target's reach into it.
 */
export const FIGHT_WALKIN_WITHIN_M = 2;
/** The walk's own timeout (s), the same 60 s as the port's default walk; capped to the time the step has left (see FIGHT_WALKIN_MIN_BUDGET_MS). */
export const FIGHT_WALKIN_TIMEOUT_S = 60;
/**
 * A walk-in is not started with less than this much (ms) of the step's budget left: the walk can run up to FIGHT_WALKIN_TIMEOUT_S and Auto Fight has to be resumed afterwards, so 20 s is
 * a walk of a few rooms (an indoor creature seen 6 to 8 m off) plus the resume, and the walk's timeout is capped to what remains less 5 s (`walkInTimeoutS`).
 */
export const FIGHT_WALKIN_MIN_BUDGET_MS = 20_000;
/** The walk-in's timeout (s) with `leftMs` of the step's budget left: the walk's own 60 s, or what remains less 5 s for the resume, at least 1 s. */
export const walkInTimeoutS = (leftMs: number): number => Math.max(1, Math.min(FIGHT_WALKIN_TIMEOUT_S, Math.floor(leftMs / 1000) - 5));
/**
 * The only line-of-fire verdict the first poll walks on: the measured form (`no line of fire (blocked N m along it ...)`). `no line of fire known` is the filter's answer when the client cannot
 * say, which is plausible while geometry is still loading right after a teleport, so it waits for the engage window.
 */
export const MEASURED_LINE_BLOCK = /^no line of fire \(blocked/;

/**
 * What Auto Fight's engage rule refused a creature for (the page's `engageVerdicts` text; AgentApi.engageVerdicts wraps engage.ts createEngageFilter's `why`):
 *  - `line`: `no line of fire (blocked N m along it by X)` and `no line of fire known`. A wall or door between: the runner walks in.
 *  - `range`: `out of range (N m, reach M m)`. Too far for the weapon: the runner walks in (at the start it waits for the window first, monsters come to the player).
 *  - `other`: `another player's pet`, `not in view` (the client does not show the guid), `not a target` (the filter's fallback) and any text not listed: noted, never walked to.
 */
export type EngageRefusal = 'line' | 'range' | 'other';
export function engageRefusal(verdict: string): EngageRefusal {
  if (/^no line of fire/.test(verdict)) return 'line';
  if (/^out of range/.test(verdict)) return 'range';
  return 'other';
}

// ------------------------------------------------------------------------------------------------------------------------------------ blockers

/**
 * A fight is HELD (something stands between the body and the target) when the target is selected and the no-progress clock (FightProgress.stuckMs) has run this long (ms).
 * Over FIGHT_PROGRESS_WINDOW_MS (6 s) and over the 10 s granularity of Auto Fight's blow count (a blow-only signal reaches the loop only at its status call), so a fight that is
 * being fought is never taken for held; far under FIGHT_STUCK_MS (90 s), which leaves the rest for clearing. A held fight with no clearable creature near it does nothing here.
 */
export const FIGHT_HELD_MS = 12_000;
/**
 * An earlier start than FIGHT_HELD_MS, from the page's own reading of the melee approach (AgentPort.approachState): the target is selected, the fight's clock has shown no progress for
 * this long (ms) and the approach reports the target out of melee reach with no progress (`approachHeld`). Under the approach watch's own stall (APPROACH_STALL_MS, 6 s), which
 * steps aside and walks round, so a creature in the way is fought before the body is walked round it; over the two readings of the run-up (the body closing on a target in reach
 * of its charge nears it by APPROACH_PROGRESS_M well inside this long). With no reading the held clock alone decides.
 */
export const FIGHT_APPROACH_STUCK_MS = 4000;

/** The page's reading of the melee approach (AgentApi.approachState). */
export interface ApproachSeen { guid: number; dist: number; inReach: boolean; stuckMs: number; stalls: number }

/**
 * Whether the approach reports a body held off its target: out of melee reach and getting nowhere (no progress for FIGHT_APPROACH_STUCK_MS, or already stalled and not progressing since).
 * No reading, a target in reach (a miss is not a wall), or an approach that is still gaining (the page's clock restarts on a step nearer, a blow, a health change, a body under way)
 * is not held.
 */
export function approachHeld(s: ApproachSeen | null | undefined): boolean {
  if (s === null || s === undefined || s.inReach) return false;
  return s.stalls >= 1 || s.stuckMs >= FIGHT_APPROACH_STUCK_MS;
}

/** A blocker being fought that shows no blow, no health change and no step nearer for this long (ms) is given up on for the step (skipped, the next one is tried). */
export const FIGHT_BLOCKER_STUCK_MS = 30_000;
/** At most this many blockers are fought in one step; the next held fight runs on to FIGHT_STUCK_MS. */
export const FIGHT_BLOCKERS_MAX = 6;
/** At most this long (ms, all blockers of the step together) is spent clearing; past it a held fight runs on to FIGHT_STUCK_MS. */
export const FIGHT_BLOCKERS_TOTAL_MS = 240_000;
/** How often the blocker's state is read while one is being fought (ms); the objects list is a heavier read than the scene. */
export const FIGHT_BLOCKER_POLL_MS = 1000;
/** After a blocker is seen gone, this long (ms) passes before Auto Fight is aimed elsewhere: the page reads deaths every 500 ms, and a death read after the switch would count for the quest creature. */
export const FIGHT_BLOCKER_SETTLE_MS = 1000;
/** A clearable creature this near (m) to the straight line from the body to the target is in the way. */
export const FIGHT_BLOCKER_LINE_M = 3;
/**
 * A creature on the line beyond this far (m) from the body is not picked unless it is within FIGHT_BLOCKER_BODY_M: the page's engage rule refuses anything past the weapon's
 * reach (melee 8 m, engage.ts MELEE_ENGAGE_M; Nav is off), so Auto Fight aimed at it would do nothing for FIGHT_BLOCKER_STUCK_MS. A longer weapon only costs a nearer pick first.
 */
export const FIGHT_BLOCKER_REACH_M = MELEE_ENGAGE_M;
/** A clearable creature this near (m) to the body is in the way whatever the line (it holds the body itself). */
export const FIGHT_BLOCKER_BODY_M = 3;
/** A creature on another floor, this far (m) above or below the body, is not in the way. */
export const FIGHT_BLOCKER_DZ_M = 4;
/** At the kill cap, how long the last kill's corpse gets to show up in the scene (Auto Fight's own count can lead it by a poll) before the item counts as not dropped. */
export const CORPSE_GRACE_MS = 6000;
/** Looting one corpse: attempts (the corpse may still be settling or out of reach for one call). */
export const LOOT_ATTEMPTS = 2;

// ------------------------------------------------------------------------------------------------------------------------------------ scene

/** What the loop reads of the world each poll (the page's observe: nearby corpses, the selected target, whether the character died). */
export interface FightScene {
  dead: boolean;
  /** The selected target's name (Auto Fight selects what it engages), or null. */
  targetName: string | null;
  corpses: Array<{ guid: number; name: string }>;
  /** The selected target's horizontal distance (m) and health fraction, when the observe answer has them. */
  targetDist?: number;
  targetHealth?: number;
}

/**
 * The fight's no-progress clock (FIGHT_STUCK_MS). While the fought creature is the selected target, progress is a kill, a change to its health, or a
 * distance that falls FIGHT_STUCK_NEAR_M below the best so far, or a blow landed (Auto Fight's own count); anything else lets the clock run. An answer with neither distance nor health measures nothing and
 * holds the clock at zero. Not engaged: the clock holds at zero (a creature nobody
 * engaged is `nodropper`'s business, not this).
 */
export class FightProgress {
  private since: number;
  /** The last time any progress signal (a blow, a kill, a health change, a nearer step) was seen; the clock of `movedWithin`. */
  private lastMove: number;
  private best = Number.POSITIVE_INFINITY;
  private health: number | undefined;

  constructor(now: number) { this.since = now; this.lastMove = now; }

  private blowsSeen = 0;

  /** Auto Fight's count of blows landed since its run began (ac_autoplay `blows`): a count that rose since the last one is progress, a fight that lands blows is not held. */
  blows(now: number, n: number | undefined): void {
    if (typeof n !== 'number') return;
    if (n > this.blowsSeen) { this.since = now; this.lastMove = now; }
    this.blowsSeen = n;
  }

  /** The target was out of the way (a blocker cleared): the no-progress clock counts afresh from `now`, and the distance and health read afresh. */
  restart(now: number): void { this.since = now; this.lastMove = now; this.best = Number.POSITIVE_INFINITY; this.health = undefined; }

  /** A kill (new corpse, or Auto Fight's own count): the target is a new one. */
  kill(now: number): void { this.since = now; this.lastMove = now; this.best = Number.POSITIVE_INFINITY; this.health = undefined; }

  /** One poll: `engaged` is whether the fought creature is the selected target. */
  reading(now: number, engaged: boolean, sc: { targetDist?: number; targetHealth?: number }): void {
    if (!engaged) { this.since = now; this.best = Number.POSITIVE_INFINITY; this.health = undefined; return; }
    // Nothing to measure (the observe answer gave neither): no verdict, the old rules decide.
    if (sc.targetHealth === undefined && sc.targetDist === undefined) { this.since = now; this.lastMove = now; return; }
    if (sc.targetHealth !== undefined) {
      if (this.health !== undefined && sc.targetHealth !== this.health) { this.since = now; this.lastMove = now; }
      this.health = sc.targetHealth;
    }
    if (sc.targetDist !== undefined) {
      if (sc.targetDist <= this.best - FIGHT_STUCK_NEAR_M) { this.best = sc.targetDist; this.since = now; this.lastMove = now; }
      else if (this.best === Number.POSITIVE_INFINITY) this.best = sc.targetDist;
    }
  }

  /** Whether any progress signal (a blow, a kill, a health change, a nearer step) was seen within the last `windowMs`: the fight is being fought, not just selected. */
  movedWithin(now: number, windowMs: number): boolean { return now - this.lastMove <= windowMs; }

  /** How long (ms) the fight has been engaged with no progress. */
  stuckMs(now: number): number { return now - this.since; }
}

/** The corpse a creature leaves, as the client names it (a creature with a treasure pile leaves "Treasure of <name>": match with `isRemainsOf`). */
export const corpseName = (creature: string): string => `Corpse of ${creature}`;

/** The name a killed creature's remains go by, "Corpse of <name>" or "Treasure of <name>" (one rule with the page's own blocker fight). */
export { isRemainsOf };

/** A case-insensitive, whitespace-trimmed name match. */
export const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** `text` as a literal inside a regex. */
export const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The ac_loot `match` that takes exactly the item called `name`. */
export const itemMatch = (name: string): string => `^${escapeRegex(name.trim())}$`;

// ------------------------------------------------------------------------------------------------------------------------------------ kill tally

/**
 * Kills of the fought creature. Two sources, the larger wins: new remains of that creature (each guid counted once), and Auto Fight's own `targetDied`, which
 * restarts from zero every time Auto Fight is paused and started again, so it is accumulated here across pauses.
 */
export class KillTally {
  private readonly seen = new Set<number>();
  private corpseKills = 0;
  private diedBase = 0;
  private diedNow = 0;
  private aside = false;
  private asideDied = 0;
  private handed = 0;

  /** Corpses already on the ground when the fight starts are not this fight's kills. */
  ignore(guids: Iterable<number>): void { for (const g of guids) this.seen.add(g); }

  /** The guids in `guids` not seen before, in order; each counts as a kill from now on. */
  newCorpses(guids: Iterable<number>): number[] {
    const out: number[] = [];
    for (const g of guids) if (!this.seen.has(g)) { this.seen.add(g); out.push(g); this.corpseKills++; }
    return out;
  }

  /** Kills of the creature a walk's fight made for this step: counted on top of both sources (their corpses are the caller's to `ignore`). */
  hand(n: number): void { this.handed += n; }

  /**
   * While Auto Fight is aimed at a creature other than the quest's (a blocker), its own count of target deaths rises for the blocker's death too: every rise of it
   * while `on` is a blocker's, and is kept out of `kills` / `died`. Turn it on after the count was read for the last quest kill and off after it was read for the blocker's.
   */
  setAside(on: boolean): void { this.aside = on; }
  /** The target deaths Auto Fight counted while aimed at blockers. */
  get blockerKills(): number { return this.asideDied; }
  private total(): number { return this.diedBase + this.diedNow; }
  private took(before: number): void { if (this.aside) this.asideDied += Math.max(0, this.total() - before); }

  /** A reading from a call made while Auto Fight keeps running (or just started): the count since it was last started from off. */
  reading(targetDied: number | undefined): void {
    if (typeof targetDied !== 'number') return;
    const before = this.total();
    // A count that went DOWN is a silent restart (Auto Fight stopped by itself and the same-options call started it again from zero): keep what it had counted.
    if (targetDied < this.diedNow) this.diedBase += this.diedNow;
    this.diedNow = targetDied;
    this.took(before);
  }

  /** Auto Fight was paused (both modules off): its final count joins the base and the next run starts again from zero. */
  paused(targetDied: number | undefined): void {
    const before = this.total();
    this.diedBase += typeof targetDied === 'number' ? Math.max(targetDied, this.diedNow) : this.diedNow;
    this.diedNow = 0;
    this.took(before);
  }

  get kills(): number { return this.handed + Math.max(this.corpseKills, this.died); }
  /** Auto Fight's own count of quest-target deaths, blockers' left out. */
  get died(): number { return Math.max(0, this.diedBase + this.diedNow - this.asideDied); }
  get corpses(): number { return this.handed + this.corpseKills; }
}

// ------------------------------------------------------------------------------------------------------------------------------------ blockers

/** One object of the page's nearby list, as the blocker pick reads it (AgentPort.objectsNear). */
export interface NearObject {
  guid: number; name: string; kind: string; wcid?: number; dist: number; bearing?: number; dz?: number; dying?: boolean; clearable?: boolean;
  /** Auto Fight's own engage rule (the page's verdict): true it would engage this creature now, false it would not (`notEngaging` says why); absent: the page could not say. */
  engages?: boolean;
  notEngaging?: string;
}

/** A creature in the way of the fight: what Auto Fight is aimed at (`aim`: its wcid, else its name) and what the trace says. */
export interface Blocker { guid: number; name: string; wcid?: number; dist: number; aim: string | number }

/** Distance (m) from point `p` to the segment `a`-`b`, all in the body's frame (metres, x east, y north). */
function segmentDist(p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

const framePoint = (o: { dist: number; bearing?: number }): { x: number; y: number } | null =>
  typeof o.bearing === 'number' ? { x: o.dist * Math.sin((o.bearing * Math.PI) / 180), y: o.dist * Math.cos((o.bearing * Math.PI) / 180) } : null;

/** An object is of the fought creature's kind: its class id or its name matches (the test pickBlockers uses to leave the target out). */
export function isTargetKind(o: Pick<NearObject, 'wcid' | 'name'>, target: { wcid: number; name: string }): boolean {
  return (o.wcid !== undefined && o.wcid === target.wcid) || sameName(o.name, target.name);
}

/** A walk's kill is of the fought creature's kind: the class ids decide when both are known (many creature names are shared by several), the name only when the kill has none. */
export function isWalkKillOf(k: { wcid?: number; name: string }, target: { wcid: number; name: string }): boolean {
  return k.wcid !== undefined ? k.wcid === target.wcid : sameName(k.name, target.name);
}

/** The guids of the live creatures of the target's kind among `objects` (not dying, not a corpse): what the approach reading must be about for it to say the TARGET is held off. */
export function targetGuids(objects: readonly NearObject[], target: { wcid: number; name: string }): Set<number> {
  return new Set(objects.filter((o) => isTargetKind(o, target) && o.dying !== true && o.kind !== 'corpse').map((o) => o.guid >>> 0));
}

/**
 * The creatures in the way of a fight, nearest the body first: what the page calls clearable (a live creature that is no player, pet or vendor and is attackable itself),
 * awake or not, that is not of the fought creature's kind (`wcid` or `name`) and not in `skip`, on the body's floor, and either within FIGHT_BLOCKER_BODY_M of the body or within
 * FIGHT_BLOCKER_LINE_M of the straight line from the body to the nearest live creature of the target. With no target in view or no bearings only the body's reach counts.
 * One the page's engage rule refuses (`engages` false) is left out; one it could not judge is kept.
 */
export function pickBlockers(objects: readonly NearObject[], target: { wcid: number; name: string }, skip: ReadonlySet<number>): Blocker[] {
  // The target's own kind is never a blocker, by class id or by name: a namesake's corpse is indistinguishable from the target's (`Corpse of <name>` or `Treasure of <name>`), so it stays what it was before blockers, a kill.
  const isTarget = (o: NearObject): boolean => isTargetKind(o, target);
  const goal = objects.filter((o) => isTarget(o) && o.dying !== true && o.kind !== 'corpse').sort((a, b) => a.dist - b.dist)[0];
  const end = goal === undefined ? null : framePoint(goal);
  const body = { x: 0, y: 0 };
  const out: Blocker[] = [];
  for (const o of objects) {
    if (o.clearable !== true || o.dying === true || isTarget(o) || skip.has(o.guid)) continue;
    // A creature Auto Fight's own engage rule refuses (no line of fire, past its reach) is never fought whatever it is aimed at, so aiming at it only waits out its clock.
    if (o.engages === false) continue;
    if (Math.abs(o.dz ?? 0) > FIGHT_BLOCKER_DZ_M) continue;
    const p = framePoint(o);
    const near = o.dist <= FIGHT_BLOCKER_BODY_M;
    const between = p !== null && goal !== undefined && end !== null && o.dist <= FIGHT_BLOCKER_REACH_M && o.dist <= goal.dist && segmentDist(p, body, end) <= FIGHT_BLOCKER_LINE_M;
    if (!near && !between) continue;
    out.push({ guid: o.guid, name: o.name, ...(o.wcid !== undefined ? { wcid: o.wcid } : {}), dist: o.dist, aim: o.wcid ?? o.name });
  }
  return out.sort((a, b) => a.dist - b.dist);
}

/**
 * The no-progress clock of ONE blocker being fought (FIGHT_BLOCKER_STUCK_MS): a blow landed, a change to its health while it is the selected target, or a step nearer to it
 * (FIGHT_STUCK_NEAR_M) restarts it. Unlike FightProgress, a blocker that is not the selected target is not progress: Auto Fight may never have taken it.
 */
export class BlockerClock {
  private last: number;
  private best: number;
  private health: number | undefined;
  private blowsSeen = 0;
  /** `blows` is the count Auto Fight had when this blocker was taken on: only a rise above it is progress. */
  constructor(now: number, dist: number, blows = 0) { this.last = now; this.best = dist; this.blowsSeen = blows; }
  blows(now: number, n: number | undefined): void {
    if (typeof n !== 'number') return;
    if (n > this.blowsSeen) this.last = now;
    this.blowsSeen = n;
  }
  reading(now: number, dist: number, selected: boolean, health: number | undefined): void {
    if (dist <= this.best - FIGHT_STUCK_NEAR_M) { this.best = dist; this.last = now; }
    if (selected && health !== undefined) {
      if (this.health !== undefined && health !== this.health) this.last = now;
      this.health = health;
    }
  }
  idleMs(now: number): number { return now - this.last; }
}

// ------------------------------------------------------------------------------------------------------------------------------------ kit

/** One item of a kit: given by `give <wcid> [count]` in setup, and equipped by name (and slot) once the character is in the world. */
export interface KitItem {
  wcid: number;
  /** The retail name, used to equip when the server did not report one for the give. */
  name: string;
  count?: number;
  /** ac_equip `slot=`; absent: the client picks the place, as a double-click does. */
  slot?: string;
}

export interface Kit {
  /** The trained skill the weapon is for (as the character sheet names it). */
  skill: string;
  items: KitItem[];
  /** The starter weapon: given too, and equipped instead when the server refuses one of `items` (a wield requirement the character does not meet). */
  fallback?: KitItem[];
}

/**
 * A strong weapon by the skill it is used with, so a boss does not take half an hour, in the order a character is given one when several are trained (melee, then
 * missile, then magic). Every wcid was read from `ace_world_prod`: placed or droppable, not bonded or attuned, no proc, slayer or cleave. 48041 Nekode (Heavy
 * Weapons, 150 damage, no wield requirement), 45446 Baton of Tirethas (Light Weapons, 66), 45437 Canfield Cleaver (Finesse Weapons, 65), both rares with no
 * requirement, 24558 Renegade Bow (base Missile Weapons 290) with 15431 Deadly Armor Piercing Arrow (base 230). Each has the starter weapon as its fallback:
 * 331 Mace, 314 Dagger, 352 Short Sword, 307 Shortbow with 300 Arrow. 2472 Wand stays as it is: a caster's damage comes from its spell.
 */
export const KIT_TABLE: readonly Kit[] = [
  { skill: 'Heavy Weapons', items: [{ wcid: 48041, name: 'Nekode' }], fallback: [{ wcid: 331, name: 'Mace' }] },
  { skill: 'Light Weapons', items: [{ wcid: 45446, name: 'Baton of Tirethas' }], fallback: [{ wcid: 314, name: 'Dagger' }] },
  { skill: 'Finesse Weapons', items: [{ wcid: 45437, name: 'Canfield Cleaver' }], fallback: [{ wcid: 352, name: 'Short Sword' }] },
  {
    skill: 'Missile Weapons',
    items: [{ wcid: 24558, name: 'Renegade Bow' }, { wcid: 15431, name: 'Deadly Armor Piercing Arrow', count: 1000, slot: 'ammo' }],
    fallback: [{ wcid: 307, name: 'Shortbow' }, { wcid: 300, name: 'Arrow', count: 150, slot: 'ammo' }],
  },
  { skill: 'War Magic', items: [{ wcid: 2472, name: 'Wand' }] },
];

/**
 * The trained and specialized skill names on a character sheet (GameUI.agentCharacterSheet): the "Specialized skills:" and "Trained skills:" lines, each a list
 * of `Name 123 (base 100, ...) [+1: 1,660 xp, then 2,000]` entries. Bracket and paren groups hold commas, so they are dropped before the split.
 */
export function parseTrainedSkills(sheet: string): string[] {
  const out: string[] = [];
  for (const line of sheet.split(/\r?\n/)) {
    const m = /^(?:Specialized|Trained) skills:\s*(.*)$/.exec(line.trim());
    if (m === null) continue;
    const bare = m[1].replace(/\[[^\]]*\]/g, '').replace(/\([^)]*\)/g, '');
    for (const part of bare.split(',')) {
      const name = part.trim().replace(/\s+\d[\d,]*$/, '').trim();
      if (name !== '') out.push(name);
    }
  }
  return out;
}

/**
 * The character's level from the sheet's first line (`<name>  level <n>  <heritage> <gender>  <pk status>`, GameUI agentCharacterSheet), or null when the sheet has none.
 * The name is read first so a name that holds the word "level" cannot be taken for the level.
 */
export function parseSheetLevel(sheet: string): number | null {
  const first = sheet.split(/\r?\n/, 1)[0] ?? '';
  const m = /\s{2}level (\d+)\b/i.exec(first);
  return m === null ? null : Number(m[1]);
}

/** The first kit whose skill the character has trained or specialized (table order), or null when none of them is. */
export function pickKit(trained: readonly string[]): Kit | null {
  const have = new Set(trained.map((s) => s.trim().toLowerCase()));
  return KIT_TABLE.find((k) => have.has(k.skill.toLowerCase())) ?? null;
}

/** The setup `give` verbs of a kit (`give <wcid> [n]`). */
export const kitGiveVerbs = (kit: Kit): string[] => [...kit.items, ...(kit.fallback ?? [])].map((i) => (i.count !== undefined && i.count > 1 ? `give ${i.wcid} ${i.count}` : `give ${i.wcid}`));

/** What the executor takes of a kit: the shard `give` actions spliced into every attempt's setup (`ExecOptions.extraSetup`) and the items to equip after it (`kitEquip`). */
export function kitOptions(kit: Kit): { extraSetup: Action[]; kitEquip: KitItem[]; kitFallback?: KitItem[] } {
  return {
    extraSetup: kitGiveVerbs(kit).map((verb): Action => ({ kind: 'shard', verb })),
    kitEquip: kit.items.map((i) => ({ ...i })),
    ...(kit.fallback !== undefined ? { kitFallback: kit.fallback.map((i) => ({ ...i })) } : {}),
  };
}

/** The magic schools (SkillTable names): a character with one trained fights with a wand found in the pack even with no kit weapon (weaponPick.ts pickWand). */
const MAGIC_SCHOOLS = ['war magic', 'void magic', 'life magic', 'creature enchantment', 'item enchantment'];

/** Whether any step of `plan` fights (a `fight` or `fightLoot` action). */
export const planHasFight = (plan: Pick<Plan, 'steps'>): boolean => plan.steps.some((s) => s.actions.some((a) => a.kind === 'fight' || a.kind === 'fightLoot'));

export interface KitDecision {
  kit: Kit | null;
  /** Set: the session cannot run its fights, and the run fails in setup with this text before any shard call. */
  fail: string | null;
  /** A note for the log: no kit, but not fatal. */
  warn: string | null;
}

/**
 * The kit for a session from what reading its character sheet gave (`{ sheet }` or `{ error }`). With no kit, a session whose plans fight fails up front:
 * a failed read of the sheet and a sheet with no usable trained skill are reported apart. A magic school trained is allowed through (Auto Fight uses a pack wand);
 * a session whose plans never fight needs no kit.
 */
export function decideKit(read: { sheet: string } | { error: string }, hasFights: boolean): KitDecision {
  if ('error' in read) {
    return { kit: null, fail: hasFights ? `could not read the character sheet to choose a weapon kit: ${read.error}` : null, warn: `could not read the character sheet: ${read.error}` };
  }
  const trained = parseTrainedSkills(read.sheet);
  const kit = pickKit(trained);
  if (kit !== null) return { kit, fail: null, warn: null };
  const magic = trained.some((t) => MAGIC_SCHOOLS.includes(t.toLowerCase()));
  const why = `no trained skill the kit table covers (${KIT_TABLE.map((k) => k.skill).join(', ')}); trained: ${trained.join(', ') || 'none read from the sheet'}`;
  if (magic) return { kit: null, fail: null, warn: `${why}; a magic school is trained, so Auto Fight will use a wand from the pack if there is one` };
  return { kit: null, fail: hasFights ? why : null, warn: why };
}
