/**
 * DreamWeave fork, agent TEST build only: `window.__acAgent.autoplay({ attack, nav, questTarget? })`, Auto Fight driven through the HUD's own entry
 * (`AutoPlayController.setRun`, the call the HUD master button makes), never through a DOM click. The strict playtest executor
 * (tools/playtest/executor.ts, docs: strict-playtest design step 5) turns the player-facing feature on to fight a quest creature, pauses it to loot the
 * corpse, and turns it off in a `finally`; this is the page half of that.
 *
 * Owner rulings: the run exercises the player feature (the controller, the engage filter, the weapon pick, the recharge step, every stop reason), and
 * nothing here is in a player bundle. This module is imported by main.ts only inside the `DW_AGENT_BUILD && exposeApi` branch that assigns
 * `window.__acAgent`, behind `guardAgentAutoplay` (automationEntry.ts); `agentAutoplayMarker` below is the literal tools/check-built-assets.mjs and
 * tools/agent-build-proof.sh look for, and its absence from a player bundle is what proves the bridge stayed out of it.
 *
 * `questTarget` (creature names or weenie class ids) narrows what the run fights: the controller ANDs it with the engage rule for the run and drops it
 * on every stop (controller.ts QuestTargetMatch). The answer carries the controller's stop reason (`died`, `no-weapon`, `thread`, ... or `player` for
 * this tool's own off) and `targetDied`: how many fought creatures that passed both rules and that the run attacked or cast at died since the run was started (a start while a run is already
 * going keeps the count; the next fresh start resets it). It never throws.
 */
import type { AutoStopReason, QuestTargetMatch } from './controller.js';
import { blowPoints } from '../../agent/macro/combatPlan.js';

/** The literal a built test bundle carries and a player bundle must not (see the header). */
export const agentAutoplayMarker = 'dwAgentAutoplay';

/**
 * `hold`: `pause` holds the run that is going and `resume` carries on from the hold, with no stop and no new start (the strict fightLoot's loot pause: a stop and start
 * gathers the loadout and picks the weapon again, about 6 s per kill). With `hold` the attack, nav and questTarget options are ignored: the run keeps what it started with.
 */
export interface AgentAutoplayOptions { attack: boolean; nav: boolean; questTarget?: Array<string | number>; hold?: 'pause' | 'resume' }
export interface AgentAutoplayResult { ok: boolean; stopReason?: string; targetDied?: number; /** With `hold`: whether the run is held now. */ held?: boolean; /** With `hold`: this page cannot hold a run at all (the controller has no pause), so the caller stops asking; absent for every other refusal. */ unsupported?: boolean; /** Blows the character landed ("You hit X for N points" lines) since the run was started: a fight that lands blows is not stuck. */ blows?: number; message?: string }
export type AgentAutoplayFn = (opts: AgentAutoplayOptions) => Promise<AgentAutoplayResult>;

/** The slice of AutoPlayController this bridge calls. */
export interface AutoplayDriver {
  setRun(attack: boolean, nav: boolean, questTarget?: QuestTargetMatch | null): Promise<void>;
  readonly state: { fight: boolean; patrol: boolean };
  readonly lastStopReason: AutoStopReason | null;
  /** Hold the run that is going (the engine pauses; the run, its weapon choice and its quest rule stay); false when none is going. */
  pause?(): boolean;
  /** Carry on from a hold; false when none is going. A run that is going and not held answers true (nothing to do). */
  resume?(): boolean;
}

/** The slice of AgentApi it reads: the event ring (`target-died`, with the creature's guid). */
export interface AutoplayEvents {
  currentSeq(): number;
  /** The fight clock: how many attack or cast targetings the agent has made so far; read when a run starts. */
  fightClock(): number;
  /** The fight number at which the agent last attacked or cast at this creature (0: never); a death counts only when it is above the clock read at the run's start. */
  lastFightSeq(guid: number): number;
  eventsSince(seq: number): Array<{ seq: number; type: string; guid?: number; text?: string }>;
}

export interface AgentAutoplayDeps {
  /** The auto-play controller, or null when the page has none. */
  controller(): AutoplayDriver | null;
  threadState(): 'unknown' | 'outside' | 'inside';
  /**
   * Resolves true once the zone is known (not 'unknown'), false when `timeoutMs` passes first. The zone feed answers only after a teleport completes, so a start right
   * after a portal waits for it instead of refusing. Default: polls `threadState` every ZONE_POLL_MS.
   */
  zoneKnown?(timeoutMs: number): Promise<boolean>;
  /** Sends the zone Subscribe again, when the zone stayed unknown the whole wait. Absent: nothing is re-sent. */
  resubscribe?(): boolean;
  events: AutoplayEvents;
  /** A creature's name and weenie class id as the client knows them now; null for an unknown guid. */
  describe(guid: number): { name: string; wcid: number | null } | null;
  /** How often a running run's deaths are read (the event ring holds 400 events, a long fight can outlast it). Default setInterval. */
  every?(fn: () => void, ms: number): () => void;
  log?(text: string): void;
  /** Trace lines (the first blow after a start or a resume, a start's own latency); unset: none. A separate line from `log`, which says one line per call. */
  trace?(text: string): void;
  /** A millisecond clock for the first-blow trace; default Date.now. */
  now?(): number;
}

/** How long a start waits for the zone feed after a portal, and how long again after the Subscribe is re-sent. */
export const ZONE_WAIT_MS = 15_000;
export const ZONE_RESUBSCRIBE_WAIT_MS = 5_000;
/** How often the default zoneKnown reads the zone. */
export const ZONE_POLL_MS = 50;

/** How often the deaths of a running run are read. */
export const DEATH_POLL_MS = 500;

const defaultEvery = (fn: () => void, ms: number): (() => void) => {
  const t = setInterval(fn, ms);
  return () => { clearInterval(t); };
};

/** The quest-target list as a guid match (a number or a numeric string is a weenie class id, any other string a creature name, case-insensitive); null for an empty list. */
export function questTargetMatch(list: ReadonlyArray<string | number>, describe: AgentAutoplayDeps['describe']): QuestTargetMatch | null {
  const wcids = new Set<number>();
  const names = new Set<string>();
  for (const t of list) {
    if (typeof t === 'number') { if (Number.isFinite(t)) wcids.add(t); continue; }
    const s = String(t).trim();
    if (!s) continue;
    if (/^\d+$/.test(s)) wcids.add(Number(s)); else names.add(s.toLowerCase());
  }
  if (!wcids.size && !names.size) return null;
  return (guid) => {
    const d = describe(guid);
    return d !== null && ((d.wcid !== null && wcids.has(d.wcid)) || names.has(d.name.toLowerCase()));
  };
}

export function makeAgentAutoplay(d: AgentAutoplayDeps): AgentAutoplayFn {
  const every = d.every ?? defaultEvery;
  /** The guids that passed both rules since the run was last started, and how many of them died. */
  let engaged = new Set<number>();
  let died = new Set<number>();
  let blows = 0;
  /** Lower-cased names of the creatures this run went for: a blow line counts only when it names one ("You heal yourself for 30 points" names none). */
  let fought = new Set<string>();
  let mark = d.events.currentSeq();
  /** The fight clock when the run was last started from off: a creature fought before it is not this run's. */
  let runStart = d.events.fightClock();
  let stopPoll: (() => void) | null = null;
  const nowMs = (): number => (d.now ?? Date.now)();
  /** When the run was last started or resumed, and the blow count then: the first blow after it is traced (how long a start takes to its first swing). */
  let startedAt: { at: number; what: string; blows: number } | null = null;

  /** A blow you landed (blowPoints, the macro's own reading of the combat chat) on a creature this run went for. */
  const blowNamesFought = (text: string): boolean => {
    for (const n of fought) if (blowPoints(text, n) !== null) return true;
    return false;
  };

  const readDeaths = (): void => {
    for (const e of d.events.eventsSince(mark)) {
      mark = Math.max(mark, e.seq);
      // Passed both rules AND the run went for it: the filter is consulted for every monster in reach, and a death seen nearby (another
      // session on a shared copy, a fellow) is not this run's kill.
      if (e.type === 'chat' && typeof e.text === 'string' && blowNamesFought(e.text.replace(/^\([a-z]+\) /i, '').trim())) {
        blows++;
        // Read at the poll (DEATH_POLL_MS): the delay is to within that.
        if (startedAt !== null && blows > startedAt.blows) { trace(`first blow ${nowMs() - startedAt.at} ms after ${startedAt.what} (read within ${DEATH_POLL_MS} ms)`); startedAt = null; }
      }
      if (e.type === 'target-died' && e.guid !== undefined && engaged.has(e.guid >>> 0) && d.events.lastFightSeq(e.guid) > runStart) died.add(e.guid >>> 0);
    }
  };
  const polling = (on: boolean): void => {
    stopPoll?.();
    stopPoll = null;
    if (!on) return;
    // A run that stopped by itself (death, a portal) is read one last time, and the poll ends with it.
    stopPoll = every(() => {
      readDeaths();
      const c = d.controller();
      if (c === null || (!c.state.fight && !c.state.patrol)) polling(false);
    }, DEATH_POLL_MS);
  };

  const say = (text: string): void => d.log?.(`[${agentAutoplayMarker}] ${text}`);
  const trace = (text: string): void => d.trace?.(`[${agentAutoplayMarker}] trace: ${text}`);
  const hold = async (c: AutoplayDriver, mode: 'pause' | 'resume'): Promise<AgentAutoplayResult> => {
    readDeaths();
    if (mode === 'pause' ? c.pause === undefined : c.resume === undefined) return { ok: false, held: false, unsupported: true, targetDied: died.size, blows, message: `Auto Fight ${mode} refused: this page cannot hold a run` };
    const going = c.state.fight || c.state.patrol;
    const ok = going && (mode === 'pause' ? c.pause?.() === true : c.resume?.() === true);
    if (!ok) {
      const stopReason = c.lastStopReason ?? undefined;
      const why = !going ? `no run is going${stopReason ? ` (last stop: ${stopReason})` : ''}` : `the run could not be ${mode === 'pause' ? 'held (a start may be in flight)' : 'resumed'}`;
      return { ok: false, held: false, ...(stopReason ? { stopReason } : {}), targetDied: died.size, blows, message: `Auto Fight ${mode} refused: ${why}` };
    }
    if (mode === 'resume') startedAt = { at: nowMs(), what: 'resume', blows };
    else startedAt = null;
    return { ok: true, held: mode === 'pause', targetDied: died.size, blows, message: mode === 'pause' ? 'Auto Fight held (the run keeps its weapon, targets and kill count)' : 'Auto Fight resumed' };
  };
  const zoneKnown = d.zoneKnown ?? (async (timeoutMs: number): Promise<boolean> => {
    for (let waited = 0; ; waited += ZONE_POLL_MS) {
      if (d.threadState() !== 'unknown') return true;
      if (waited >= timeoutMs) return false;
      await new Promise<void>((r) => setTimeout(r, ZONE_POLL_MS));
    }
  });
  const run = async (opts: AgentAutoplayOptions): Promise<AgentAutoplayResult> => {
    const c = d.controller();
    if (c === null) return { ok: false, message: 'no auto-play controller on this page' };
    const attack = opts?.attack === true, nav = opts?.nav === true;
    if (opts?.hold === 'pause' || opts?.hold === 'resume') return hold(c, opts.hold);
    if (!attack && !nav) {
      startedAt = null;
      readDeaths();
      polling(false);
      try { await c.setRun(false, false); } catch (e) { return { ok: false, message: `Auto Fight off failed: ${(e as Error).message ?? String(e)}` }; }
      const stopReason = c.lastStopReason ?? undefined;
      return { ok: true, ...(stopReason ? { stopReason } : {}), targetDied: died.size, blows, message: `Auto Fight off${stopReason ? ` (last stop: ${stopReason})` : ''}; ${died.size} target${died.size === 1 ? '' : 's'} died` };
    }
    const list = opts.questTarget;
    if (list !== undefined && !Array.isArray(list)) return { ok: false, message: 'questTarget must be a list of creature names or weenie class ids' };
    let rule: QuestTargetMatch | null = null;
    if (list !== undefined) {
      rule = questTargetMatch(list, d.describe);
      if (rule === null) return { ok: false, message: 'questTarget is empty: leave it out to fight anything the engage rule allows' };
    }
    // Right after a portal the zone is unknown until the server's update for the arrival; wait for it rather than refuse. Still unknown: the Subscribe goes out again, once.
    if (d.threadState() === 'unknown') {
      if (!(await zoneKnown(ZONE_WAIT_MS)) && d.resubscribe?.() === true) { say('the zone stayed unknown: Subscribe sent again'); await zoneKnown(ZONE_RESUBSCRIBE_WAIT_MS); }
    }
    const wasActive = c.state.fight || c.state.patrol;
    if (!wasActive) { engaged = new Set(); died = new Set(); blows = 0; fought = new Set(); mark = d.events.currentSeq(); runStart = d.events.fightClock(); }
    readDeaths();
    // Every creature that reaches the controller's filter's second half has passed the engage rule; with no quest list the recorder alone is set.
    const recording: QuestTargetMatch = (guid) => {
      if (rule !== null && !rule(guid)) return false;
      engaged.add(guid >>> 0);
      const name = d.describe(guid)?.name;
      if (name) fought.add(name);
      return true;
    };
    const startAt = nowMs();
    try { await c.setRun(attack, nav, recording); } catch (e) { await c.setRun(false, false).catch(() => undefined); polling(false); return { ok: false, message: `Auto Fight on failed: ${(e as Error).message ?? String(e)}` }; }
    const now = c.state;
    if (!now.fight && !now.patrol) {
      // Refused or stopped while starting. A refusal that left nothing to stop (a Thread zone) still leaves the rule set: drop it.
      await c.setRun(false, false).catch(() => undefined);
      polling(false);
      const stopReason = c.lastStopReason ?? undefined;
      const zone = d.threadState();
      const why = stopReason ? `stopped (${stopReason})` : zone === 'inside' ? 'refused: the character is inside a Thread' : zone === 'unknown' ? 'refused: the server has not said which zone this is yet' : 'did not start';
      return { ok: false, ...(stopReason ? { stopReason } : {}), targetDied: died.size, blows, message: `Auto Fight ${why}` };
    }
    polling(true);
    // A start from off (a call that repeats the options of a run going, the status read, is no start).
    if (!wasActive) {
      startedAt = { at: startAt, what: 'start', blows };
      trace(`start answered ${nowMs() - startAt} ms after the call (the runtime, the loadout gather and the weapon pick have their own trace lines)`);
    }
    return { ok: true, targetDied: died.size, blows, message: `Auto Fight on (attack ${attack ? 'on' : 'off'}, nav ${nav ? 'on' : 'off'}${list ? `; targets: ${list.join(', ')}` : ''})` };
  };

  return async (opts) => {
    const out = await run(opts);
    say(`${opts?.attack === true ? 'attack' : ''}${opts?.nav === true ? ' nav' : ''}${opts?.attack !== true && opts?.nav !== true ? 'off' : ''}: ${out.ok ? 'ok' : 'FAILED'} ${out.message ?? ''}`.trim());
    return out;
  };
}
