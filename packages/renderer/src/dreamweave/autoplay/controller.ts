/**
 * DreamWeave fork, auto-play: the Auto Fight switch over the routine engine (design "Auto Fight", "Taking over",
 * "Failures").
 *
 * Turning it on: refused (one line, nothing started) while the server has not said where the character is or says it
 * is inside a Thread; otherwise the headless agent runtime is started, the loadout gathered (examining what is carried
 * can take seconds), and the in-memory auto profile run with the engage filter as the engine's targetFilter. Anything
 * that turns it off during the gather (the player, a takeover, a portal, a Thread) wins: the routine is never started.
 *
 * Turning off: both toggles off, the routine stopped, the filter cleared, and one `[Auto]` line for every reason but the
 * player's own switch and a logout. The engine's own stops (death, a fault, a logout) arrive through its lifecycle
 * listener, which this chains, never replaces. Of the engine's reports only the allowlisted ones (copy.ts
 * ENGINE_REPORT_COPY) are said, each as its AUTO_COPY line once per run; they are held until the next tick, so nothing
 * the engine reports on its way to stopping goes out beside this controller's own line.
 */
import { generateLoadout, type Loadout, type LoadoutInput } from '../../agent/macro/defaultLoadout.js';
import type { RoutineEngine } from '../../agent/RoutineEngine.js';
import type { MovementEventSource } from '../../scene/CameraController.js';
import type { RoutineLifecycleEvent, RoutineStopReason } from '../../telemetry/AutomationReporter.js';
import { AUTO_COPY, engineReportCopy, type AutoCopyKey } from './copy.js';
import { buildAutoProfile } from './profile.js';
import { isPlayerTakeover } from './takeover.js';
import type { ThreadZoneState } from './threadZone.js';

export type AutoStopReason = 'player' | 'takeover' | 'thread' | 'teleport' | 'died' | 'logout' | 'fault' | 'no-weapon';

export interface AutoPlayDeps {
  /** Task 2's startAutoPlayRuntime: builds the headless agent runtime once. */
  startRuntime(): void;
  /** The runtime's routine engine; null until the runtime exists. */
  routine(): RoutineEngine | null;
  /** What the character carries, examined (gatherLoadout). */
  loadout(): Promise<LoadoutInput>;
  threadState(): ThreadZoneState;
  /** The engage rule (engage.ts createEngageFilter), installed as the engine's targetFilter while running. */
  engage: (o: { guid: number; dist: number }) => boolean;
  /** One System chat line, already prefixed (copy.ts). */
  say(line: string): void;
  /** The largest engage range the loadout can produce (engage.ts loadoutEngageMaxM); unset: melee's. */
  maxEngageM?(input: LoadoutInput, loadout: Loadout): number;
}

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
  private pendingReports: AutoCopyKey[] = [];

  onChange: ((s: { fight: boolean; patrol: boolean }) => void) | null = null;

  constructor(private readonly deps: AutoPlayDeps) {}

  get state(): { fight: boolean; patrol: boolean } { return { fight: this.fight, patrol: this.patrol }; }

  async setFight(on: boolean): Promise<void> {
    if (!on) { this.stop('player'); return; }
    if (this.fight) return;
    const zone = this.deps.threadState();
    if (zone !== 'outside') { this.deps.say(zone === 'inside' ? AUTO_COPY.thread : AUTO_COPY.zoneUnknown); return; }
    const gen = ++this.gen;
    this.setState(true, this.patrol);
    let input: LoadoutInput;
    try {
      this.deps.startRuntime();
      input = await this.deps.loadout();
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
    const loadout = generateLoadout(input);
    if (!loadout.items.length) { this.stop('no-weapon'); return; }
    const routine = this.deps.routine();
    if (!routine) { this.stop('fault'); return; }
    let maxEngageM: number | undefined;
    try { maxEngageM = this.deps.maxEngageM?.(input, loadout); } catch { maxEngageM = undefined; }
    this.wire(routine);
    this.reported.clear();
    this.pendingReports = [];
    routine.targetFilter = this.deps.engage;
    const r = routine.start(buildAutoProfile(loadout, undefined, maxEngageM === undefined ? {} : { maxEngageM }), 'player');
    if (!r.ok) { routine.targetFilter = null; this.stop('fault'); return; }
    this.running = true;
  }

  /** Both toggles off and the routine stopped; one chat line for every reason but 'player' and 'logout'. */
  stop(reason: AutoStopReason): void {
    if (!this.fight && !this.patrol && !this.running) return;
    this.gen++;
    const routine = this.deps.routine();
    if (this.running && routine) {
      this.stopping = true;
      try { routine.stop(`auto-play off (${reason})`, 'player'); } catch { /* stopping never throws into the caller */ } finally { this.stopping = false; }
    }
    this.running = false;
    if (routine) routine.targetFilter = null;
    this.pendingReports = [];
    this.setState(false, false);
    const line = STOP_LINE[reason];
    if (line) this.deps.say(line);
  }

  /** The server's Thread zone; inside while on turns everything off. */
  onThreadState(s: ThreadZoneState): void {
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
    if (rising && (this.fight || this.patrol)) this.stop('teleport');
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
      if (!key || this.reported.has(key)) return;
      this.reported.add(key);
      this.pendingReports.push(key);
    };
  }
}
