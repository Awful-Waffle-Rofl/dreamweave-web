/**
 * DreamWeave fork, auto-play: the Auto Fight switch over the routine engine (design "Auto Fight", "Taking over",
 * "Failures").
 *
 * Turning it on: refused (one line, nothing started) while the server has not said where the character is or says it
 * is inside a Thread; otherwise the headless agent runtime is started, the loadout gathered (examining what is carried
 * can take seconds), and the in-memory auto profile run with the engage filter as the engine's targetFilter. Anything
 * that turns it off during the gather (the player, a takeover, a portal, a Thread) wins: the routine is never started.
 *
 * Patrol (design "Patrol"): turning it on turns Fight on and runs the same profile with the plan's route (patrolRing.ts
 * outdoors) and its hold anchor, so fights stay within the patrol radius; after a fight the route walks on from its
 * nearest leg's far end, never back (RoutineEngine.resumeNearestAfterFight, now a forward resume: setForwardWaypoint). Turning Patrol off keeps Fight on: the run restarts without the
 * route. Turning Fight off turns Patrol off. A change while a run is going restarts it (the engine's module switches and
 * settings are fixed at start), quietly.
 *
 * Turning off: both toggles off, the routine stopped, the filter cleared, and one `[Auto]` line for every reason but the
 * player's own switch and a logout. A portal's line waits for the arrival's zone (PORTAL_LINE_WAIT_MS): a portal into a
 * Thread says the Thread line, not the portal line. Every portal also tells the zone feed its answer is stale
 * (deps.teleported), so a turn-on before the arrival's update is refused as unknown, never let through as outside.
 * The engine's own stops (death, a fault, a logout) arrive through its lifecycle listener, which this chains, never
 * replaces. Of the engine's reports only the allowlisted ones (copy.ts
 * ENGINE_REPORT_COPY) are said, each as its AUTO_COPY line once per run; they are held until the next tick, so nothing
 * the engine reports on its way to stopping goes out beside this controller's own line.
 *
 * The weapon (weaponPick.ts, with deps.gear): the run fights with the main-hand weapon wielded at turn-on, pinned so it
 * never hops to another carried weapon; with none (or untrained) it fights with the wand. A launcher run whose ammunition
 * runs out (none carried and none fletchable, polled every AMMO_WATCH_MS; or the engine's nothing-to-attack report) is
 * restarted quietly with the wand, when there is one, instead of saying that report. Every run it starts (a turn-on,
 * Patrol off, the switch to the wand) hands its status lines to deps.status (weaponPick.ts buildStatusLines: the auto-play
 * menu's status section); turning off hands it `[]`.
 */
import { generateLoadout, type Loadout, type LoadoutInput } from '../../agent/macro/defaultLoadout.js';
import type { RoutineEngine } from '../../agent/RoutineEngine.js';
import type { Route } from '@ac/shared';
import { parseMapCoords } from '../../agent/AgentApi.js';
import type { MovementEventSource } from '../../scene/CameraController.js';
import type { RoutineLifecycleEvent, RoutineStopReason } from '../../telemetry/AutomationReporter.js';
import { AUTO_COPY, AUTO_STATUS, engineReportCopy, type AutoCopyKey } from './copy.js';
import { buildAutoProfile } from './profile.js';
import { buildStatusLines, chooseWeapons, firesAmmo, launcherOutOfAmmo, type AutoGear, type GearItem, type WeaponChoice } from './weaponPick.js';
import { isPlayerTakeover } from './takeover.js';
import type { ThreadZoneState } from './threadZone.js';

export type AutoStopReason = 'player' | 'takeover' | 'thread' | 'teleport' | 'died' | 'logout' | 'fault' | 'no-weapon';

/**
 * Agent TEST build only (agentAutoplay.ts): which monsters a run may fight beyond the engage rule, by guid. The controller ANDs it with
 * the engage rule for the run (and with the engine's own picks: the one targetFilter) and drops it when the run stops.
 */
export type QuestTargetMatch = (guid: number) => boolean;

export interface AutoPlayDeps {
  /** Task 2's startAutoPlayRuntime: builds the headless agent runtime once. */
  startRuntime(): void;
  /** The runtime's routine engine; null until the runtime exists. */
  routine(): RoutineEngine | null;
  /** What the character carries, examined (gatherLoadout). */
  loadout(): Promise<LoadoutInput>;
  threadState(): ThreadZoneState;
  /** The engage rule (engage.ts createEngageFilter), installed as the engine's targetFilter while running; its `why` names what it refused a monster for. */
  engage: ((o: { guid: number; dist: number }) => boolean) & { why?(guid: number): string | null };
  /**
   * The engage range of what is wielded now (engage.ts currentEngageRangeM, main.ts), in metres. The engine takes it as
   * its Monster Range at every step (RoutineEngine.monsterRange), so a bow's range, a weapon swap or a launcher
   * appraised after the run began all count, not only what the profile started with.
   */
  engageRangeM(): number;
  /** One System chat line, already prefixed (copy.ts). */
  say(line: string): void;
  /** Why auto-play may not be turned on now (RynthLink: Rynth is connected), said as given; null or unset: it may. */
  blocked?(): string | null;
  /** The largest engage range the loadout can produce (engage.ts loadoutEngageMaxM); unset: melee's. */
  maxEngageM?(input: LoadoutInput, loadout: Loadout): number;
  /**
   * Patrol's route and hold anchor from where the character stands now (main.ts: the ring outdoors, patrolRing.ts
   * outdoorPatrolPlan; the dungeon tour, dungeonTour.ts, with no hold), or why there is none (said as given). Unset: no Patrol.
   * `isStale` turns true once the controller no longer wants the answer (turned off, a portal, a logout): a plan built in
   * slices drops its build there.
   */
  patrolPlan?(isStale?: () => boolean): Promise<PatrolPlan | { refused: string }>;
  /** A millisecond clock for the waypoint poll (Patrol's markers) and the portal line's wait; unset: performance.now. */
  now?(): number;
  /**
   * Every portal's rising edge, whether or not auto-play is on (main.ts: ThreadZoneFeed.invalidate). The zone said before
   * the portal is stale until the server's update for the arrival comes, which can be held while a cold Thread loads.
   */
  teleported?(): void;
  /**
   * What the weapon pick reads at turn-on (gear.ts gather: casters examined, recipes loaded), gathered beside the loadout.
   * Unset: the generated loadout as it is (every trained weapon on the Items tab, VTank's ladder per monster).
   */
  gear?(): Promise<AutoGear>;
  /** The same read without waiting (gear.ts now), for the launcher's ammunition watch. */
  gearNow?(): AutoGear;
  /** The status lines of the run going (AutoPlayHud setStatus); `[]` when auto-play is off. */
  status?(lines: string[]): void;
  /** One trace line per turn-on phase (runtime, loadout and gear gather, weapon pick, engine start) and for a hold: how long each took. Agent test build only (main.ts); unset: none. */
  trace?(text: string): void;
}

/** A Patrol route point for the ground markers: agent global metres (x east, z north); y is the height in metres, NaN when the ground's is wanted. */
export interface RoutePoint { x: number; y: number; z: number }

/** How often the engine's route position is read for the markers. */
export const ROUTE_POLL_MS = 250;

/**
 * How long a portal stop's line waits for the server's zone update for the arrival (design "Failures": one line saying
 * why). Inside a Thread by then: the Thread line is said instead; outside: the portal line. ACE sends the update when the
 * teleport completes, which a cold Thread landblock can hold up to 30 s (MaxPreMaterializeWait), so the wait covers
 * that; past it (no update came) the portal line is said.
 */
export const PORTAL_LINE_WAIT_MS = 35_000;

/**
 * The longest a hold (pause) may last (ms). The strict runner holds for one loot, a few seconds, up to about 3 minutes with a failed loot asked again (182 s measured in a probe); a hold nobody resumes (the runner died, a call was lost) would leave the
 * character standing in a fight with the HUD showing Auto Fight on, so the controller stops the run itself, saying why in the trace.
 */
export const HOLD_MAX_MS = 240_000;

/** How often the engine's skipped monster is read for the status line. */
export const SKIP_POLL_MS = 1000;

/** How often a launcher run checks that it still has ammunition (or can fletch some) before switching to the wand. */
export const AMMO_WATCH_MS = 1000;

/** The generated loadout cut down to the one weapon the run fights with (and the pet devices it carries). */
export function pinnedLoadout(loadout: Loadout, weapon: GearItem): Loadout {
  return { ...loadout, items: [{ name: weapon.name, id: weapon.guid >>> 0 }, ...loadout.items.filter((e) => e.noBuffs && (e.id ?? -1) >>> 0 !== weapon.guid >>> 0)] };
}

/** What the run going now was started with: enough to restart it with the wand. */
interface RunState { plan: PatrolPlan | null; input: LoadoutInput; loadout: Loadout; choice: WeaponChoice | null; gear: AutoGear | null }

/** `noDrops`: every leg walked with no drop and no leap (RoutineEngine.routeNoDrops; the dungeon tour's). */
export interface PatrolPlan { route: Route; hold: { x: number; y: number; meters: number } | null; noDrops?: boolean }

/** The line each stop says; none for the player's own switch or a logout. */
const STOP_LINE: Record<AutoStopReason, string | null> = {
  player: null, logout: null, takeover: AUTO_COPY.takeover, thread: AUTO_COPY.thread, teleport: AUTO_COPY.teleport,
  died: AUTO_COPY.died, fault: AUTO_COPY.fault, 'no-weapon': AUTO_COPY.noWeapon,
};

/** The engine's own stop reasons this controller follows; any other one it did not cause turns auto-play off quietly. */
const ENGINE_STOP: Partial<Record<RoutineStopReason, AutoStopReason>> = { died: 'died', logout: 'logout', fault: 'fault', rule: 'fault' };

export class AutoPlayController {
  private fight = false;
  private patrol = false;
  /** Bumped by every stop: a gather begun under an older generation never starts the routine. */
  private gen = 0;
  /** The routine is running a profile this controller started. */
  private running = false;
  /** This controller is stopping the routine itself (its lifecycle stop is ours). */
  private stopping = false;
  private wired: RoutineEngine | null = null;
  private wasTeleporting = false;
  private reported = new Set<AutoCopyKey>();
  /** A portal stop's line, held until the arrival's zone is known (PORTAL_LINE_WAIT_MS): when it was stopped; null: none held. */
  private portalLineSince: number | null = null;
  private pendingReports: AutoCopyKey[] = [];
  private run: RunState | null = null;
  /** A Fight or Patrol toggle is being handled (its plan or gather awaited): the wand switch waits for it. */
  private inFlight = 0;
  /** The engine said it has nothing to attack with during a launcher run that has a wand: switch at the next tick. */
  private switchWanted = false;
  private ammoWatchedAt = -Infinity;
  /** The status section's lines as the run's start said them, and the skip line (a monster in range left alone, and why) added to them. */
  private statusBase: string[] = [];
  private skipLine: string | null = null;
  private skipPolledAt = -Infinity;
  /** The run going is held (pause): the engine is paused, and the run, its weapon pick and its quest rule are kept for `resume`. */
  private held = false;
  /** When the hold began (the controller's clock), for HOLD_MAX_MS. */
  private heldAt = 0;
  /** The agent test build's quest-target rule (QuestTargetMatch): ANDed into the engage filter while set; cleared by every stop. Null: the engage rule alone. */
  private questMatch: QuestTargetMatch | null = null;
  /** Why the last run stopped (null: none yet, or a run has been asked for since); read by the agent test build's autoplay answer. */
  private lastStop: AutoStopReason | null = null;

  onChange: ((s: { fight: boolean; patrol: boolean }) => void) | null = null;
  /**
   * Patrol's ground markers (PatrolMarkerOverlay): the route's points and the next one to walk to, fired when a run with
   * a route starts and at each waypoint change (polled from the engine's status().nav.point every ROUTE_POLL_MS in
   * tick), and with `[]` when the route is gone (any stop, or Patrol off).
   */
  onRouteProgress: ((points: ReadonlyArray<RoutePoint>, next: number) => void) | null = null;
  private routePoints: RoutePoint[] = [];
  private routeNext = -1;
  private routePolledAt = -Infinity;

  constructor(private readonly deps: AutoPlayDeps) {}

  get state(): { fight: boolean; patrol: boolean } { return { fight: this.fight, patrol: this.patrol }; }

  /** Why the last run stopped, including a stop the engine caused (`died`) or a start refused (`no-weapon`, `thread`); null until a stop, and again once a new run is asked for. */
  get lastStopReason(): AutoStopReason | null { return this.lastStop; }

  /** The run going is held. */
  get isHeld(): boolean { return this.held; }

  /**
   * Holds the run going: the engine pauses (nothing new starts, the attack order is dropped), and the run keeps its loadout, weapon pick, quest rule and
   * kill reports, so `resume` carries on with no new start. Agent test build (the strict fightLoot's loot): a stop and start gathered the loadout and the
   * gear again and took about 6 s a kill. False when no run of ours is going. Anything that stops the run (any stop, a new start) ends the hold.
   */
  pause(): boolean {
    const routine = this.deps.routine();
    if (!this.running || !routine) return false;
    if (this.held) return true;
    // A start or a switch is being handled (its gather awaited): it replaces the run when it lands, and a hold now would be dropped by it.
    if (this.inFlight > 0) return false;
    let ok = false;
    try { ok = routine.pause().ok; } catch { ok = false; }
    if (!ok) return false;
    // The pause cancelled the attack order (stopMoving): the resume orders it again, not waiting out the old one.
    try { routine.forgetMacroAttack(); } catch { /* never throws into the caller */ }
    this.held = true;
    this.heldAt = this.clock();
    this.trace('hold: paused');
    return true;
  }

  /** Carries on from `pause`. True when the run is going and not held after it (a run not held needs nothing); false when no run of ours is going. */
  resume(): boolean {
    const routine = this.deps.routine();
    if (!this.running || !routine) return false;
    if (!this.held) return true;
    let ok = false;
    try { ok = routine.resume().ok; } catch { ok = false; }
    if (!ok) return false;
    this.held = false;
    this.trace('hold: resumed');
    return true;
  }

  private trace(text: string): void { try { this.deps.trace?.(`[dwAutoplay] ${text}`); } catch { /* a listener never breaks the switch */ } }

  /** Whether a quest-target rule is set (agent test build); false once any stop has cleared it. */
  get hasQuestTarget(): boolean { return this.questMatch !== null; }

  async setFight(on: boolean): Promise<void> {
    this.inFlight++;
    try { await this.fightTo(on); } finally { this.inFlight--; }
  }

  /** Patrol on: Fight on too, the run (re)started with the plan's route and hold. Off: Fight stays on, without the route. */
  async setPatrol(on: boolean): Promise<void> {
    this.inFlight++;
    try { await this.patrolTo(on); } finally { this.inFlight--; }
  }

  /**
   * The HUD master button's one entry (owner 2026-12-04): run with the enabled modules, or stop. Attack only: Fight; Attack and
   * Nav: Patrol (with Fight); Nav only: the patrol route walked with combat off; neither: stop. A run going is restarted
   * quietly with the new set. Nothing here touches the HUD's stored Attack/Nav preferences.
   */
  async setRun(attack: boolean, nav: boolean, questTarget?: QuestTargetMatch | null): Promise<void> {
    this.inFlight++;
    // The agent test build's rule (undefined: the HUD's call, which leaves it alone). Set before the run starts, and again after
    // a stop of this method's own (switching between Nav only and Fight stops the old run, which clears the rule).
    const quest = (): void => { if (questTarget !== undefined) this.questMatch = questTarget; };
    try {
      if (!attack && !nav) { this.stop('player'); return; }
      // A start asked for while the run is held means run: the hold ends here (an Attack-only call on a run going would otherwise return untouched, leaving it paused).
      if (this.held) this.resume();
      this.lastStop = null;
      quest();
      const navOnlyNow = this.patrol && !this.fight;
      if (attack && nav) {
        if (navOnlyNow) { this.stop('player'); this.lastStop = null; quest(); }
        await this.patrolTo(true);
      } else if (attack) {
        if (navOnlyNow) { this.stop('player'); this.lastStop = null; quest(); }
        if (this.patrol) await this.patrolTo(false); else await this.fightTo(true);
      } else {
        if (this.fight) { this.stop('player'); this.lastStop = null; quest(); }
        await this.navOnlyTo();
      }
    } finally {
      this.inFlight--;
      // A start that was refused (a Thread zone, no patrol plan) never reached stop(): the rule belongs to a run, so nothing running means none.
      if (!this.fight && !this.patrol && !this.running) this.questMatch = null;
    }
  }

  /** Nav only: Patrol on with Fight off; the run walks the route and attacks nothing. */
  private async navOnlyTo(): Promise<void> {
    if (this.patrol && !this.fight) return;
    const planFor = this.deps.patrolPlan;
    if (!planFor) return;
    this.flushPortalLine();
    if (!this.zoneAllows()) return;
    const gen = ++this.gen;
    this.setState(false, true);
    let plan: PatrolPlan | { refused: string };
    try {
      this.deps.startRuntime();
      plan = await planFor.call(this.deps, () => gen !== this.gen);
    } catch {
      if (gen === this.gen) this.stop('fault');
      return;
    }
    if (gen !== this.gen || !this.patrol || this.fight) return;
    if ('refused' in plan) { this.stop('player'); this.deps.say(plan.refused); return; }
    // Vitals keep working: the same consumables the Attack gather produces (no weapon needed); a failed gather leaves none.
    let consumables: string[] = [];
    try { consumables = generateLoadout(await this.deps.loadout()).consumables; } catch { consumables = []; }
    if (gen !== this.gen || !this.patrol || this.fight) return;
    const zoneNow = this.deps.threadState();
    if (zoneNow !== 'outside') {
      if (zoneNow === 'inside') this.stop('thread');
      else { this.stop('player'); this.deps.say(AUTO_COPY.zoneUnknown); }
      return;
    }
    const routine = this.deps.routine();
    if (!routine) { this.stop('fault'); return; }
    this.beginNav(routine, plan, consumables);
  }

  /** Starts the Nav-only run: the plan's route, no weapon (only the consumables, for vitals), combat module off, no hold (nothing is fought). */
  private beginNav(routine: RoutineEngine, plan: PatrolPlan, consumables: string[]): void {
    this.halt(routine);
    this.held = false;
    this.wire(routine);
    this.reported.clear();
    this.pendingReports = [];
    this.installTargeting(routine, false);
    routine.resumeNearestAfterFight = false;
    routine.routeNoDrops = !!plan.noDrops;
    this.switchWanted = false;
    this.ammoWatchedAt = this.clock();
    const r = routine.start(buildAutoProfile({ items: [], consumables, unexamined: [] }, plan.route, { combat: false }), 'player');
    if (!r.ok) { this.clearTargeting(routine); routine.routeNoDrops = false; this.stop('fault'); return; }
    routine.setHold(null);
    this.running = true;
    this.run = null;
    this.startRouteProgress(plan.route, routine);
    this.emitStatus([AUTO_STATUS.navOnly]);
  }

  private async fightTo(on: boolean): Promise<void> {
    if (!on) { this.stop('player'); return; }
    if (this.fight) return;
    if (this.patrol) this.stop('player'); // a Nav-only run: Attack on is a new run, not a Patrol with Fight
    this.flushPortalLine();
    if (!this.zoneAllows()) return;
    const gen = ++this.gen;
    this.setState(true, this.patrol);
    await this.launch(gen, null);
  }

  private async patrolTo(on: boolean): Promise<void> {
    if (!on) {
      if (!this.patrol) return;
      if (!this.fight) { this.stop('player'); return; }
      const gen = ++this.gen;
      this.setState(true, false);
      await this.launch(gen, null);
      return;
    }
    if (this.patrol) return;
    const planFor = this.deps.patrolPlan;
    if (!planFor) return;
    this.flushPortalLine();
    if (!this.zoneAllows()) return;
    const gen = ++this.gen;
    const wasFight = this.fight;
    this.setState(true, true);
    let plan: PatrolPlan | { refused: string };
    try {
      plan = await planFor.call(this.deps, () => gen !== this.gen);
    } catch {
      if (gen === this.gen) this.stop('fault');
      return;
    }
    if (gen !== this.gen || !this.patrol) return;
    if ('refused' in plan) {
      // Nothing changes but Patrol: Fight that was on stays on (its gather, if this bumped it, is begun again).
      if (wasFight) {
        this.setState(true, false);
        this.deps.say(plan.refused);
        if (!this.running) await this.launch(gen, null);
      } else {
        this.stop('player');
        this.deps.say(plan.refused);
      }
      return;
    }
    await this.launch(gen, plan);
  }

  /** Nothing blocks and the Thread zone lets a toggle turn on; otherwise its one refusal line. */
  private zoneAllows(): boolean {
    const blocked = this.deps.blocked?.();
    if (blocked) { this.deps.say(blocked); return false; }
    const zone = this.deps.threadState();
    if (zone === 'outside') return true;
    this.deps.say(zone === 'inside' ? AUTO_COPY.thread : AUTO_COPY.zoneUnknown);
    return false;
  }

  /**
   * Gathers the loadout and starts the auto profile (with `plan`'s route and hold, for Patrol), replacing a run this
   * controller has going. Anything that turned it off, or a newer start, during the gather wins.
   *
   * A run of ours going (Patrol turned on or off mid-run) keeps its weapon choice: the primary set, the wand, and whether
   * it has switched to the wand already (orchestrator ruling 2026-12-03). Nothing is picked again from what is wielded
   * now, which after a switch is the wand.
   */
  private async launch(gen: number, plan: PatrolPlan | null): Promise<void> {
    const keep = this.running && this.run?.choice ? this.run : null;
    if (keep) {
      if (gen !== this.gen || !this.fight) return;
      if (this.deps.threadState() !== 'outside') { if (this.deps.threadState() === 'inside') this.stop('thread'); else { this.stop('player'); this.deps.say(AUTO_COPY.zoneUnknown); } return; }
      const routine = this.deps.routine();
      if (!routine) { this.stop('fault'); return; }
      let gear = keep.gear;
      try { gear = this.deps.gearNow?.() ?? keep.gear; } catch { gear = keep.gear; }
      this.begin(routine, { ...keep, plan, gear });
      return;
    }
    let input: LoadoutInput;
    let gear: AutoGear | null;
    const t0 = this.clock();
    let tRuntime = t0;
    try {
      this.deps.startRuntime();
      tRuntime = this.clock();
      this.trace(`turn-on phase runtime: ${Math.round(tRuntime - t0)} ms`);
      const gearFor = this.deps.gear;
      [input, gear] = await Promise.all([this.deps.loadout(), gearFor ? gearFor.call(this.deps) : Promise.resolve(null)]);
      this.trace(`turn-on phase gather (loadout${gearFor ? ' and gear' : ''}): ${Math.round(this.clock() - tRuntime)} ms`);
    } catch {
      if (gen === this.gen) this.stop('fault');
      return;
    }
    // Turned off (or turned off and on again) while the loadout was gathered: that stop or that newer start wins.
    if (gen !== this.gen || !this.fight) return;
    const zoneNow = this.deps.threadState();
    if (zoneNow !== 'outside') {
      if (zoneNow === 'inside') this.stop('thread');
      else { this.stop('player'); this.deps.say(AUTO_COPY.zoneUnknown); }
      return;
    }
    const tPick = this.clock();
    const generated = generateLoadout(input);
    const choice = gear ? chooseWeapons(gear, input.skills) : null;
    this.trace(`turn-on phase weapon pick: ${Math.round(this.clock() - tPick)} ms`);
    if (choice ? !choice.fightWith : !generated.items.length) { this.stop('no-weapon'); return; }
    const loadout = choice?.fightWith ? pinnedLoadout(generated, choice.fightWith) : generated;
    const routine = this.deps.routine();
    if (!routine) { this.stop('fault'); return; }
    const tBegin = this.clock();
    this.begin(routine, { plan, input, loadout, choice, gear });
    this.trace(`turn-on phase engine start: ${Math.round(this.clock() - tBegin)} ms; turn-on total ${Math.round(this.clock() - t0)} ms`);
  }

  private emitStatus(lines: string[]): void {
    this.statusBase = lines;
    this.skipLine = null;
    try { this.deps.status?.(lines); } catch { /* a listener never breaks the switch */ }
  }

  /** The engine's tools for this run: the engage rule, why it refused, the weapon's range. Set at a run's start, cleared at its end. */
  private installTargeting(routine: RoutineEngine, withRange: boolean): void {
    const engage = this.deps.engage;
    // The engage rule AND the quest-target rule, read at each call so a rule set (or cleared) while a run goes counts at once.
    const filter = (o: { guid: number; dist: number }): boolean => engage(o) && (this.questMatch === null || this.questMatch(o.guid));
    routine.targetFilter = filter;
    routine.targetWhy = (g) => engage.why?.(g) ?? (this.questMatch !== null && !this.questMatch(g) ? 'not the quest target' : null);
    routine.engageWhy = (o) => (engage(o) ? null : engage.why?.(o.guid) ?? 'not a target');
    routine.monsterRange = withRange ? () => this.deps.engageRangeM() : null;
  }

  private clearTargeting(routine: RoutineEngine): void {
    routine.targetFilter = null;
    routine.targetWhy = null;
    routine.engageWhy = null;
    routine.monsterRange = null;
  }

  /**
   * At most once a second while Fight runs: the monster in range the engine left alone, with its reason, as one more line
   * of the status section (owner 2026-12-07: "I can't tell why each scenario happens"). Never in chat. Gone when nothing is left alone.
   */
  private pollSkip(): void {
    if (!this.running || !this.run) return;
    const now = this.clock();
    if (now - this.skipPolledAt < SKIP_POLL_MS) return;
    this.skipPolledAt = now;
    const routine = this.deps.routine();
    if (!routine) return;
    let sk: ReturnType<RoutineEngine['skipped']> = null;
    try { sk = routine.skipped(); } catch { sk = null; }
    const line = sk ? AUTO_STATUS.skipping(sk.name, sk.dist, sk.why) : null;
    if (line === this.skipLine) return;
    this.skipLine = line;
    try { this.deps.status?.(line ? [...this.statusBase, line] : this.statusBase); } catch { /* a listener never breaks the switch */ }
  }

  /** Starts `run` (replacing a run of ours, quietly), or stops with 'fault'; true when it started. */
  private begin(routine: RoutineEngine, run: RunState): boolean {
    const { plan, input, loadout, choice, gear } = run;
    let maxEngageM: number | undefined;
    try { maxEngageM = this.deps.maxEngageM?.(input, loadout); } catch { maxEngageM = undefined; }
    // A run of ours already going (Fight, or Patrol before this change) is replaced, quietly: the switch stays on.
    this.halt(routine);
    this.wire(routine);
    this.reported.clear();
    this.pendingReports = [];
    this.installTargeting(routine, true);
    routine.resumeNearestAfterFight = !!plan;
    // Dungeon tour legs only (a route with heights): outdoors a drop is recoverable, and jumps get over fences and steps.
    routine.routeNoDrops = !!plan?.noDrops;
    this.switchWanted = false;
    this.ammoWatchedAt = this.clock();
    const w = choice?.fightWith;
    // The primary set's offhand (a shield, or a dual-wield weapon) is pinned with it; a wand run pins none: wielding a caster
    // takes off whatever is in the shield slot first (resolveAutoWield in shared/src/inventory/AutoWield.ts, blocksUseOfShield;
    // main.ts carries out that dequip), so a pinned offhand would only be put back and taken off again.
    const off = w && choice && w === choice.primary ? choice.offhand : null;
    const opts = {
      ...(maxEngageM === undefined ? {} : { maxEngageM }), ...(w ? { weapon: { name: w.name, id: w.guid } } : {}),
      ...(off ? { offhand: { name: off.name, id: off.guid } } : {}),
    };
    const r = routine.start(buildAutoProfile(loadout, plan?.route, opts), 'player');
    if (!r.ok) { this.clearTargeting(routine); routine.resumeNearestAfterFight = false; routine.routeNoDrops = false; this.stop('fault'); return false; }
    // After start (which releases any hold): the patrol radius round the anchor.
    routine.setHold(plan?.hold ?? null);
    this.running = true;
    this.run = run;
    this.startRouteProgress(plan?.route ?? null, routine);
    // Patrolling when this run walks a route (not the toggle, which a pending Patrol change may already have moved).
    if (choice && gear) this.emitStatus(buildStatusLines({ patrol: plan !== null, choice, gear, skills: input.skills }));
    return true;
  }

  /** The run going fights with its primary launcher and has a wand to switch to. */
  private launcherRunWithWand(): { launcher: GearItem; wand: GearItem; choice: WeaponChoice } | null {
    const c = this.run?.choice;
    if (!this.running || !c || !c.primary || !c.wand || c.fightWith !== c.primary || !firesAmmo(c.primary)) return null;
    return { launcher: c.primary, wand: c.wand, choice: c };
  }

  /** A launcher run out of ammunition (the engine's report, or the watch) is restarted with the wand, quietly. */
  private watchAmmo(): void {
    // A toggle's plan or gather is in flight: it replaces the run when it lands, so no switch restarts the old one now.
    if (this.inFlight > 0) return;
    const r = this.launcherRunWithWand();
    if (!r) { this.switchWanted = false; return; }
    let out = this.switchWanted;
    const gearNow = this.deps.gearNow;
    let fresh: AutoGear | null = null;
    if (!out && gearNow) {
      const now = this.clock();
      if (now - this.ammoWatchedAt < AMMO_WATCH_MS) return;
      this.ammoWatchedAt = now;
      try {
        const gear = gearNow.call(this.deps);
        fresh = gear;
        const launcher = gear.items.find((i) => (i.guid >>> 0) === (r.launcher.guid >>> 0));
        out = !!launcher && launcherOutOfAmmo(launcher, gear, this.run!.input.skills);
      } catch { out = false; }
    }
    if (!out) return;
    this.switchWanted = false;
    const routine = this.deps.routine();
    const run = this.run!;
    if (!routine) return;
    const choice: WeaponChoice = { ...r.choice, fightWith: r.wand, reason: 'no-ammo' };
    // The status lines are read again: the counts now, not the turn-on's.
    if (!fresh && gearNow) { try { fresh = gearNow.call(this.deps); } catch { fresh = null; } }
    this.begin(routine, { ...run, choice, gear: fresh ?? run.gear, loadout: pinnedLoadout(run.loadout, r.wand) });
  }

  /** The route's points to the markers and the engine's current point; none (and `[]` said) without a route. */
  private startRouteProgress(route: Route | null, routine: RoutineEngine): void {
    this.routePoints = [];
    this.routeNext = -1;
    if (route) {
      // A route's own heights (map units: metres / 240, the dungeon tour's) are the markers' heights; none: the ground's.
      const zs = route.z?.length === route.points.length ? route.z : null;
      route.points.forEach((pt, i) => {
        const g = parseMapCoords(pt);
        const h = zs?.[i];
        if (g) this.routePoints.push({ x: g.x, y: typeof h === 'number' && Number.isFinite(h) ? h * 240 : Number.NaN, z: g.y });
      });
    }
    if (!this.routePoints.length) { this.clearRoute(); return; }
    this.routePolledAt = (this.deps.now ?? (() => performance.now()))();
    this.routeNext = this.routePointNow(routine);
    this.emitRoute(this.routePoints, Math.max(0, this.routeNext));
  }

  private routePointNow(routine: RoutineEngine): number {
    try { return routine.status().nav?.point ?? -1; } catch { return -1; }
  }

  private emitRoute(points: ReadonlyArray<RoutePoint>, next: number): void {
    try { this.onRouteProgress?.(points, next); } catch { /* a listener never breaks the switch */ }
  }

  /** At most every ROUTE_POLL_MS: a changed engine waypoint is said to the markers. */
  private pollRoute(): void {
    if (!this.routePoints.length || !this.running) return;
    const now = (this.deps.now ?? (() => performance.now()))();
    if (now - this.routePolledAt < ROUTE_POLL_MS) return;
    this.routePolledAt = now;
    const routine = this.deps.routine();
    if (!routine) return;
    const point = this.routePointNow(routine);
    if (point < 0 || point === this.routeNext) return;
    this.routeNext = point;
    this.emitRoute(this.routePoints, point);
  }

  private clearRoute(): void {
    const had = this.routePoints.length > 0;
    this.routePoints = [];
    this.routeNext = -1;
    if (had) this.emitRoute([], 0);
  }

  /** Stops a run this controller started without turning anything off (its lifecycle stop is ours). */
  private halt(routine: RoutineEngine): void {
    if (!this.running) return;
    this.running = false;
    this.held = false;
    this.run = null;
    this.clearRoute();
    this.stopping = true;
    try { routine.stop('auto-play: restarting', 'player'); } catch { /* stopping never throws into the caller */ } finally { this.stopping = false; }
    // The stop cancelled the attack order (stopMoving): the next run orders it again, not waiting out the old one.
    try { routine.forgetMacroAttack(); } catch { /* never throws into the caller */ }
  }

  /** Both toggles off and the routine stopped; one chat line for every reason but 'player' and 'logout'. */
  stop(reason: AutoStopReason): void {
    // Every stop, even one with nothing running, drops the agent test build's quest-target rule: it belongs to one run.
    this.questMatch = null;
    if (!this.fight && !this.patrol && !this.running) return;
    this.lastStop = reason;
    this.gen++;
    const routine = this.deps.routine();
    if (this.running && routine) {
      this.stopping = true;
      try { routine.stop(`auto-play off (${reason})`, 'player'); } catch { /* stopping never throws into the caller */ } finally { this.stopping = false; }
      try { routine.forgetMacroAttack(); } catch { /* never throws into the caller */ }
    }
    this.running = false;
    this.held = false;
    this.run = null;
    this.switchWanted = false;
    this.clearRoute();
    if (routine) {
      this.clearTargeting(routine);
      routine.resumeNearestAfterFight = false;
      routine.routeNoDrops = false;
      try { routine.setHold(null); } catch { /* releasing never throws into the caller */ }
    }
    this.pendingReports = [];
    this.setState(false, false);
    this.emitStatus([]);
    // A portal's line waits for the arrival's zone (onThreadState, tick): entering a Thread says the Thread line instead.
    if (reason === 'teleport') { this.portalLineSince = this.clock(); return; }
    const line = STOP_LINE[reason];
    if (line) this.deps.say(line);
  }

  /**
   * The session ended (main.ts teardownWorldState): a held portal line is dropped (a logout says nothing), and anything on or
   * still being planned (a dungeon tour built in slices, a loadout gather) is stopped quietly, so nothing starts on the dead session.
   */
  sessionEnded(): void {
    this.portalLineSince = null;
    this.stop('logout');
  }

  /** A held portal line is said now (a new turn-on, so its own refusal line does not come before it). */
  private flushPortalLine(): void {
    if (this.portalLineSince === null) return;
    this.portalLineSince = null;
    this.deps.say(AUTO_COPY.teleport);
  }

  private clock(): number { return (this.deps.now ?? (() => performance.now()))(); }

  /** The server's Thread zone; inside while on turns everything off. */
  onThreadState(s: ThreadZoneState): void {
    if (this.portalLineSince !== null && s !== 'unknown') {
      // The arrival's zone: the one line for a portal stop says where it led.
      this.portalLineSince = null;
      this.deps.say(s === 'inside' ? AUTO_COPY.thread : AUTO_COPY.teleport);
    }
    if (s === 'inside' && (this.fight || this.patrol)) this.stop('thread');
  }

  /** Every movement event's source (CameraController.recentMovementEventSources' newest). */
  onMovementSource(source: MovementEventSource): void {
    if ((this.fight || this.patrol) && isPlayerTakeover(source)) this.stop('takeover');
  }

  /** Once a frame: a portal's rising edge turns everything off; the engine's held reports are said. */
  tick(frame: { teleporting: boolean }): void {
    const rising = frame.teleporting && !this.wasTeleporting;
    this.wasTeleporting = frame.teleporting;
    this.pollRoute();
    this.pollSkip();
    if (this.held && this.clock() - this.heldAt > HOLD_MAX_MS) {
      this.trace(`hold: held for ${Math.round((this.clock() - this.heldAt) / 1000)} s with no resume (limit ${HOLD_MAX_MS / 1000} s); stopping the run`);
      this.stop('fault');
    }
    if (this.running && !this.held && !rising) this.watchAmmo();
    if (rising) { try { this.deps.teleported?.(); } catch { /* a listener never breaks the switch */ } }
    if (rising && (this.fight || this.patrol)) this.stop('teleport');
    if (this.portalLineSince !== null && this.clock() - this.portalLineSince >= PORTAL_LINE_WAIT_MS) this.flushPortalLine();
    if (this.pendingReports.length) {
      const lines = this.pendingReports;
      this.pendingReports = [];
      for (const key of lines) this.deps.say(AUTO_COPY[key]);
    }
  }

  private setState(fight: boolean, patrol: boolean): void {
    if (fight === this.fight && patrol === this.patrol) return;
    this.fight = fight;
    this.patrol = patrol;
    try { this.onChange?.(this.state); } catch { /* a listener never breaks the switch */ }
  }

  /** Chains the engine's lifecycle and report listeners once per engine. */
  private wire(routine: RoutineEngine): void {
    if (this.wired === routine) return;
    this.wired = routine;
    const lifecycle = routine.onLifecycle;
    routine.onLifecycle = (e: RoutineLifecycleEvent) => {
      lifecycle?.(e);
      if (e.type !== 'stop' || this.stopping || !this.running || this.wired !== routine) return;
      // The engine stopped on its own: it is already stopping, so it is not stopped again.
      this.running = false;
      this.stop(ENGINE_STOP[e.reason] ?? 'player');
    };
    const report = routine.onReport;
    routine.onReport = (text, category) => {
      report?.(text, category);
      if (!this.running) return;
      // Only the allowlisted reports (copy.ts ENGINE_REPORT_COPY), each said as its own line once a run.
      const key = engineReportCopy(text);
      // Out of arrows with a wand to hand: the next tick switches to it, and the report is not said.
      if (key === 'nothingToAttack' && this.launcherRunWithWand()) { this.switchWanted = true; return; }
      if (!key || this.reported.has(key)) return;
      this.reported.add(key);
      this.pendingReports.push(key);
    };
  }
}
