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

export interface AgentAutoplayOptions { attack: boolean; nav: boolean; questTarget?: Array<string | number> }
export interface AgentAutoplayResult { ok: boolean; stopReason?: string; targetDied?: number; /** Blows the character landed ("You hit X for N points" lines) since the run was started: a fight that lands blows is not stuck. */ blows?: number; message?: string }
export type AgentAutoplayFn = (opts: AgentAutoplayOptions) => Promise<AgentAutoplayResult>;

/** The slice of AutoPlayController this bridge calls. */
export interface AutoplayDriver {
  setRun(attack: boolean, nav: boolean, questTarget?: QuestTargetMatch | null): Promise<void>;
  readonly state: { fight: boolean; patrol: boolean };
  readonly lastStopReason: AutoStopReason | null;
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
      if (e.type === 'chat' && typeof e.text === 'string' && blowNamesFought(e.text.replace(/^\([a-z]+\) /i, '').trim())) blows++;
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
    if (!attack && !nav) {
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
    return { ok: true, targetDied: died.size, blows, message: `Auto Fight on (attack ${attack ? 'on' : 'off'}, nav ${nav ? 'on' : 'off'}${list ? `; targets: ${list.join(', ')}` : ''})` };
  };

  return async (opts) => {
    const out = await run(opts);
    say(`${opts?.attack === true ? 'attack' : ''}${opts?.nav === true ? ' nav' : ''}${opts?.attack !== true && opts?.nav !== true ? 'off' : ''}: ${out.ok ? 'ok' : 'FAILED'} ${out.message ?? ''}`.trim());
    return out;
  };
}
