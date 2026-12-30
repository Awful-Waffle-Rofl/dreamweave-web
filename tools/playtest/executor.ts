/**
 * The quest-playtest executor: runs a planner `Plan` live. Shard verbs go through ShardControl (ACE's `/test` commands, WaffleACE #2657 and its
 * follow-up), agent operations through the ac-agent tools (AgentPort), and every wait goes through an injected clock, so tests drive it with fakes.
 *
 * Per guide: setup actions, then per step `pre` assertion, actions, and a poll of the `post` assertion until it holds or the step timeout passes; a
 * `manual` step's post is deferred until the step it names has completed; finally `assert guide <id> complete`. A guide that holds is `pass` only when
 * the plan's mode is `full` (every required step real or kill); with any shortcut it is `wired` (owner ruling). See report.ts for the record.
 *
 * Failure classification (each is also pinned by a test):
 *   setup       a setup action failed (reset, requires, give, goto), or a `pre` assertion found the step already done
 *   guide-data  nothing runnable (a planner gap, a plan with no live step), `unknownstep`/`unknownguide`/`noplacement`/`noweenie` from the shard,
 *               a track refused as `locked`, a shard-only step whose post stayed FAIL, or an NPC wrote stamps the guide never reads
 *   content     the agent's action succeeded, no stamp the guide reads was written, and the post assertion stays FAIL; a kill credit that did not
 *               complete its step; the chain did not track the next guide
 *   runner      an exception, an agent tool error, stuck walking after a re-teleport, or the guide timeout; a `fightLoot` grant (below) that failed or left the item unheld (`grant-failed`)
 *   strict      (strict runs only, tools/playtest/strict.ts) the gate refused a skip verb (`skip:<verb>`), a fallback would have run (`fallback:<why>`), a pickup's item
 *               never appeared (`notpresent`), a `fightLoot` ran out of kills without the item (`notdropped`) or never found or engaged the creature (`nodropper`);
 *               the failure message starts with that token. A fight where the character died is `content` (`died`); Auto Fight refusing to start for want of a weapon is `setup` (`no-weapon`).
 *   env         the server did not answer a command (but still answers a ping), PEND that never cleared, a track refused as `outofseason` or `notinarea`
 * A server that answers neither the command nor a ping, a closed `/test` gate and a page that cannot send chat abort the whole batch (`AbortBatch`):
 * the report names the guide it was on and `--resume` runs it again.
 *
 * Travel and pickups (planner `--travel` / `--pickups`): an agent `travel` follows the route the shard's `navto` set up (AgentPort.travel); a `pickUp` locates the
 * item (`locate item`), respawns it once from its generator (`regen item`) when it is a generator or linked item that is not on the ground, and picks it up
 * (AgentPort.pickUp). Whatever fails runs the action's `fallback` (the exact Phase 1 action), and a step where any fallback ran makes the guide `wired`, never
 * `pass` (owner ruling). Each is recorded on the step (`travel`, `pickups`) and totalled in the report.
 *
 * Granted drops (owner ruling 2026-12-22): a probabilistic creature drop (the `fightLoot` carries the creature's `chance`, planner `rolledChance`) is not left to the dice. After the first
 * kill whose corpse was looted WITHOUT the item, the item is given through the shard (`give <wcid>`, the gate open for it alone: `StrictGate.grantDrop`), confirmed held, and the step
 * goes on. A drop that cannot be shown to be probabilistic (a guaranteed row, chance 1, no known chance, an unknown creature) is never granted: it stays `notdropped`. Every grant is on
 * the guide's record (`GuideRecord.granted`) and in summary.md, so a pass that used one is not read as a natural drop.
 *
 * Soft deadlines: the guide timeout is checked between operations and cancels the shard polls; an agent tool that never returns is bounded by its own
 * tool timeout and the run deadline of the CLI, not by the guide timeout.
 */
import { describeResult, SenderUnavailable, ShardTimeout } from './shard-control.ts';
import type { ShardControl, ShardResult } from './shard-control.ts';
import type { AgentPort, ShopView, TravelGoal } from './runner-core.ts';
import { EXIT, redactSecrets } from './runner-core.ts';
import { type Talk, describeAction, distinctSetupItems } from './planner.ts';
import { MODAL_POLL_MS, MODAL_SETTLE_MS, modalLeftOpenReason, type DialogRule, type PopupAnswer, type PopupPort } from './popups.ts';
import type { Action, Assertion, Plan, PlannedStep, SetupItem, Target } from './planner.ts';
import { pct, recordKey, writeFailureFiles } from './report.ts';
import { consoleText, recordsText, traceText, type PageEvidence } from './evidence.ts';
import { StrictGate, StrictViolation } from './strict.ts';
import { doorText, DOOR_UNOPENABLE_TEXT, guidTarget, openerDoorGuids, openLeverDoor, type LeverEnv } from './lever-doors.ts';
import type { LeverDoorMap, SpawnMap } from './playbook.ts';
import { liveNavto, MAX_ROUTE_MEASURED, navtoNpcWcids, rankByRoute, realmAllowsSpawnWalk, SPAWN_WITHIN_M, ROUTE_UNREACHABLE, spawnPoint, spawnPool, spawnsInArea, spawnWalkNote, straightM, UNMEASURED_DZ_M, walkableUnmeasured, type CellPoint } from './spawn-walk.ts';
import type { WalkStopReason } from '../../packages/renderer/src/agent/types.ts';
import { BlockerClock, isRemainsOf, CORPSE_GRACE_MS, engageRefusal, FIGHT_WALKIN_MAX, FIGHT_WALKIN_MIN_BUDGET_MS, FIGHT_WALKIN_WITHIN_M, MEASURED_LINE_BLOCK, walkInTimeoutS, FIGHT_BLOCKER_POLL_MS, FIGHT_BLOCKER_SETTLE_MS, FIGHT_BLOCKER_STUCK_MS, FIGHT_BLOCKERS_MAX, FIGHT_BLOCKERS_TOTAL_MS, FIGHT_CORPSE_POLL_MS, FIGHT_APPROACH_STUCK_MS, FIGHT_ENGAGE_MS, FIGHT_ESCALATED_ENGAGE_MS, FIGHT_HELD_MS, FIGHT_OFF_RETRY_MS, FIGHT_POLL_MS, FIGHT_PROGRESS_WINDOW_MS, FIGHT_SCENE_WAIT_MS, FIGHT_STATUS_MS, FIGHT_STUCK_MS, FightProgress, approachHeld, HOLD_FATAL_STOPS, itemMatch, isWalkKillOf, KillTally, LOOT_ATTEMPTS, lootPhasesText, pickBlockers, sameName, targetGuids, type Blocker, type FightScene, type KitItem } from './fight.ts';
import type { Classification, FailureInfo, GrantedDrop, GuideRecord, GuideResult, LootRecord, PickupTrace, Report, StampDiffEntry, StepRecord, TravelTrace } from './report.ts';

// ------------------------------------------------------------------------------------------------------------------------------------ ports

export interface ExecPorts {
  control: Pick<ShardControl, 'call' | 'until' | 'recentChat'> & Partial<Pick<ShardControl, 'drainChat'>>;
  agent: AgentPort;
  /**
   * Save the screenshot, chat tail and failure text under `key` (`<guideId>/a<attempt>-r<round>`, unique per attempt and round, so a retry never
   * overwrites the first attempt's evidence; the CLI aims it at `<run dir>/<key>/`). `detail` and `chat` arrive already passed through redactSecrets.
   * Returns the directory or null.
   */
  dumpFailure(key: string, step: string, detail: string, chat: string[]): Promise<string | null>;
  /**
   * The page's agent log and travel trace (tools/playtest/evidence.ts PageLog). Absent: an attempt saves no console.txt or travel-trace.jsonl. The attempt takes
   * `mark()` when it starts and reads what came after when it ends.
   */
  evidence?: PageEvidence;
  /**
   * Save named text files (`console.txt`, `records.json`, `travel-trace.jsonl`) under the same `key` as dumpFailure, at the end of EVERY attempt, passed or failed.
   * The text arrives already passed through redactSecrets. Returns the directory or null. Absent: nothing is saved.
   */
  saveAttemptFiles?(key: string, files: Record<string, string>): Promise<string | null>;
  /** Told when each step begins and ends (tools/playtest/walk-trace.ts StepHeartbeat prints a line while a step is pending long). Absent: nothing. */
  stepWatch?: { begin(label: string): void; end(): void };
  /** Told when an attempt starts (its evidence key and console mark) and when it saves its own files, so a signal can write the console of the attempt in flight. Absent: nothing. */
  attemptWatch?: { start(key: string, mark: number, records?: (why: string) => string): void; end(): void };
  log(line: string): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
  /** The page's dialog policy (tools/playtest/popups.ts): swept after every action; a window still open after the settle time fails the guide `runner` with `modal-left-open:<kind>`. Absent: no sweep. */
  popups?: PopupPort;
}

export interface ExecOptions {
  /** The dialog rules the session runs with (`--dialog-rules`): a talk that answers a question puts its own rule in front of them and takes it back. */
  dialogRules?: readonly DialogRule[];
  /** How long one assertion is polled (ms). Default 90 s. */
  stepMs?: number;
  /** The whole guide's budget (ms). Default `defaultGuideTimeoutMs(plan)`. */
  guideTimeoutMs?: number;
  /** Full retries after a failed guide, each with fresh setup. Default 1. */
  retries?: number;
  /** PEND replies (placements still loading) are retried this often, `pendDelayMs` apart. Defaults 5 and 1500. */
  pendRetries?: number;
  pendDelayMs?: number;
  /** Failed walks before a step counts as stuck. Default 6. */
  walkTries?: number;
  /** The stamps a step's condition reads (lowercase or not), or null when unknown: used to tell content from guide-data. */
  readStamps?: (guideId: string, stepId: string) => string[] | null;
  /** True only for a step that is positively a detector step (a kill, enter, talk, hand-in or item leaf, no wrapped guide): its failed post is `runner`, not `content`. */
  readsDetector?: (guideId: string, stepId: string) => boolean;
  /** Display names the server reported (`name=` on goto npc, give, spawn), by wcid; shared across guides so they are learned once. */
  names?: Map<string, string>;
  /** First attempt only: replaces the plan's setup (chain mode). */
  setupOverride?: Action[];
  /** The stamps the guide's own NPCs write (see run-data.ts gateStampReader): erased in the setup of a plain guide and of a chain's first guide, so a rerun starts clean. */
  gateStamps?: (guideId: string) => string[];
  /** Every stamp a guide's own conditions read (steps, complete, requires), lowercase or not: a chain retry of a later guide must not erase what an EARLIER guide of the chain needs. */
  guideReads?: (guideId: string) => string[];
  /** Runs after `assert guide <id> complete` held (chain mode); it adds the record of what it did with `a.record` (also when it throws). A throw fails the guide. */
  afterFinal?: (a: AttemptApi) => Promise<void>;
  /** The round, when the run repeats the selection. */
  repeat?: number;
  /**
   * Strict mode (tools/playtest/strict.ts): after setup no skip verb is sent, no fallback runs (it fails the guide as `strict`, reason `fallback:<why>`), a stuck walk
   * fails instead of re-teleporting, and a missing pickup waits for the item (`locate item`, up to STRICT_LOCATE_MS) instead of respawning it.
   */
  strict?: boolean;
  /**
   * The playbook's offline `leverDoors` map (playbook.ts; absent in an older playbook): in a strict run a walk that ends stuck at a door only a lever, button or plate opens
   * (`reason.kind === 'lever-only'`) is handed to tools/playtest/lever-doors.ts, which works what opens it, and the walk is made again. Without it that walk fails as before.
   */
  leverDoors?: LeverDoorMap;
  /**
   * The playbook's `spawns` (playbook.ts; absent in an older playbook, which then plays exactly as before): where each wcid appears in the world. A `navto npc W1,W2,..` + `travel` pair
   * whose body already stands in an area holding a spawn of one of them walks to the nearest with the client's own walker and sends no `navto` (spawn-walk.ts, `Attempt.bakedWalk`). A fight that finds none engaged at its creature's place also reads `respawnS` from these rows to wait for a respawn instead of escalating at once (`respawnS`, `runFight`).
   */
  spawns?: SpawnMap;
  /** A guide's own realm (`Guide.realm`), by id. The client cannot know its realm, so only a guide of realm 0 or none walks by baked spawn; another realm keeps the server's navto. */
  guideRealm?: (guideId: string) => number | undefined;
  /** False (the runner's `--no-reload-lb`) turns off the landblock reload of a kill target that is dead at its spawn; absent or true leaves it on. */
  respawnReload?: boolean;
  /**
   * Extra setup actions (the strict kit `give`, chosen by the runner after reading the character's skills), spliced into a COPY of the setup of EVERY attempt, a
   * retry included, before the first `goto` (else at the end). They run in the setup phase, so the strict gate allows them (a `give` is a setup verb).
   */
  extraSetup?: Action[];
  /** The money a plan that buys may be given in setup (run-setup.ts `money`): `perBuy` of the coin `wcid` per purchase, only what the purse is short of. */
  purse?: { wcid: number; name: string; perBuy: number };
  /**
   * The strict kit's items to wield or wear once setup is over and before the first step (every attempt, a retry included: `reset inv` took them off). Auto Fight
   * fights with the main-hand weapon it finds wielded when it starts, and wields nothing itself. The item's name is what the server called it on the `give`, else `name`.
   */
  kitEquip?: KitItem[];
  /** Equipped instead when the server refuses one of `kitEquip` (fight.ts Kit `fallback`). */
  kitFallback?: KitItem[];
  /** A weenie's name from the playbook (`weenies`), by wcid: the creature a fight engages is found by it, and the item `loot` takes. The names the server reported win for items. */
  weenieName?: (wcid: number) => string | null;
}

/**
 * The failure reason of a `gap` step. A wrapped step's own note only says what it wraps ("wraps G through return"); the reason a sub-step cannot be done lives
 * in that sub-step's note, so each gap sub-step is named after it, without the "unasserted" marker every sub-step note starts with.
 */
export function plannerGapMessage(step: PlannedStep): string {
  const own = step.note ?? 'no way to complete this step';
  const subs = (step.sub ?? []).filter((x) => x.mode === 'gap').map((x) => `${x.id}: ${(x.note ?? 'no way to complete this step').replace(/^unasserted; ?/, '')}`);
  return subs.length === 0 ? `planner gap: ${own}` : `planner gap: ${own}; ${subs.join('; ')}`;
}

/** How long the assert of an assumed NPC reward is polled (the emote that hands it over can land after the hand-in returns). */
export const ASSUMED_REWARD_POLL_MS = 10_000;

export const DEFAULT_STEP_MS = 90_000;
export const DEFAULT_WALK_TRIES = 6;
/** A walk that a lever door stops this many times has the lever worked this many times; the next stop fails `stuck:timed-door` (the door keeps shutting before the walk is through). */
export const LEVER_PASSES = 3;
/** Lever stops one step's walks may have in all (any doors): a walk that keeps meeting new lever doors ends `stuck:lever-cycle` rather than looping. */
export const LEVER_STEP_STOPS = 8;
const PING_MS = 8000;
/** Strict mode: how long a pickup waits for its item to appear on the ground, and how often it looks. */
export const STRICT_LOCATE_MS = 120_000;
const STRICT_LOCATE_POLL_MS = 3000;
/** How long a `navto` waits for its reply: the server plans the route before it answers (more than a goto's instant teleport). */
const NAVTO_REPLY_MS = 30_000;
/** A respawn reload: how long its reply may take (the server answers once the landblock has repopulated), the pause before looking, and how long to look for the creature afterwards. */
const RELOAD_REPLY_MS = 30_000;
const RELOAD_SETTLE_MS = 2_000;
const RELOAD_LOOK_MS = 15_000;
/**
 * The longest the whole baked attempt (both tries) may run (ms). The daemon answers an acting call after 240 s with "still in progress", and a walk's own timeout is extended by
 * up to AgentApi.SEARCH_CREDIT_MS (90 s) while it searches, so 140 s plus that credit stays under 240 s.
 */
const BAKED_WALK_MAX_MS = 140_000;
/** How long a baked walk waits for the world to settle after a portal (screen up, position still, zone known) before it leaves the walk to the server's navto. */
const SETTLE_WAIT_MS = 15_000;
/** The wait before routeLengths is asked once more when every indoor candidate came back unmeasured (a part-loaded cell graph). */
const ROUTE_RETRY_MS = 1000;
/** The daemon's answer for an acting call that outlived its reply deadline: ok, but the walk has not ended (callDeadline.ts stillInProgressMessage). Never an arrival. */
const STILL_RUNNING = /is still in progress after \d+ s and keeps going/;
/** The longest a walk to a spawn with no measured route may run (ms): a naive straight walk that is going to stall does so within a minute, and the server's route is then still in time. */
const UNMEASURED_WALK_MS = 60_000;
/** How long a takeFrom looks for its container beside the body (it may still be streaming in after the walk), and how often it looks. */
export const TAKE_FIND_MS = 20_000;
/** How far from the body (after the walk) a chest may stand and still be the one: several chests of one name stand in a castle (the Bandit Castle's two are about 31 m apart), so the nearest within this, never the first by name. */
export const TAKE_CHEST_WITHIN_M = 8;
export const TAKE_FIND_POLL_MS = 2000;
/** Seconds a guide's budget grows by for each `takeFrom`: finding the container (TAKE_FIND_MS) and one loot that runs both unlock ladders (ac_loot's LOOT_UNLOCK_TIMEOUT_MS, 330 s). */
export const TAKE_BUDGET_S = 360;
/** How many times a takeFrom asks for the loot: a call that fails for a reason other than a lock gets one more. */
const TAKE_ATTEMPTS = 2;

/** How long one `buy` may take, walk up to the seller included, and the seconds a guide's budget grows by for it. */
export const BUY_BUDGET_S = 300;
/** A `useOn`: how many times it is sent, how long the pack is watched after each, and how often. */
export const USE_ON_ATTEMPTS = 2;
export const USE_ON_CONFIRM_MS = 10_000;
export const USE_ON_POLL_MS = 1000;
/** A talk for an item: how often the NPC is used (the second time for an NPC that was busy), and how long the pack is asked after each use (the Give follows the emote's delays). */
export const TALK_ATTEMPTS = 2;
export const TALK_CONFIRM_MS = 30_000;
export const TALK_POLL_MS = 1000;

/** A regex that matches the dialog showing `question`: the text as it stands, any run of spaces, and anything where the server fills a `%` name in. */
export function questionRegex(question: string): string {
  const literal = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return question.trim().split(/%[a-z]+/i).map(literal).join('.*?');
}

/** How long after the page's buy answered the shard may still not hold the item, and how often it is asked. */
export const BUY_CONFIRM_MS = 6000;
const BUY_CONFIRM_POLL_MS = 1000;
/** How often the pack is asked once a buy the server has not answered is past BUY_CONFIRM_MS (each ask is a chat line). */
const BUY_WATCH_POLL_MS = 5000;
/** The page's replies that settle a buy: it sent nothing, or the server refused. Anything else may still sell. */
const BUY_SETTLED = /was not bought|the buy was refused|doesn't sell|no vendor window|vendor window did not open|is no vendor/;
/** The most units one `/test give` takes (WaffleACE AutoTestArgs.MaxGive). */
const MAX_GIVE_UNITS = 250;

/** How many ranked spawns a baked walk tries (the next-ranked once) before the server's navto runs. */
const BAKED_TRIES = 2;

/** Seconds a guide's budget grows by for each `travel` action in its steps (a route can take minutes), and the ceiling that growth stops at. */
export const TRAVEL_BUDGET_S = 600;
export const TRAVEL_BUDGET_CAP_S = 3600;
/** Seconds a guide's budget grows by for each `fight` / `fightLoot`: the engage and escalation windows once, then this much per kill it may take. */
export const FIGHT_BASE_S = (FIGHT_ENGAGE_MS + FIGHT_ESCALATED_ENGAGE_MS) / 1000;
export const FIGHT_KILL_S = 60;
/** Clearing blockers (FIGHT_BLOCKERS_TOTAL_MS) is time a held fight may spend before its target, so every fight's budget carries it: clearing must not end as a runner timeout. */
export const FIGHT_BLOCKERS_S = FIGHT_BLOCKERS_TOTAL_MS / 1000;

/**
 * `min(1800, 120 + 90 * actions)` seconds, in ms, where actions counts the setup and every step's actions, plus TRAVEL_BUDGET_S for every `travel` action in the
 * steps, all capped at TRAVEL_BUDGET_CAP_S. A plan without travel actions keeps its old budget exactly. `strict`: a pickup may wait STRICT_LOCATE_MS for its item, so
 * each `pickUp` action adds that too (else a slow pickup would end as a runner timeout instead of strict `notpresent`). A `fight` / `fightLoot` adds FIGHT_BASE_S
 * (the engage and escalation windows) plus FIGHT_BLOCKERS_S (the clearing allowance) plus FIGHT_KILL_S per kill it may take (the count, or the cap).
 */
export function defaultGuideTimeoutMs(plan: Plan, strict = false): number {
  const n = plan.setup.length + plan.steps.reduce((k, s) => k + s.actions.length, 0);
  const travels = plan.steps.reduce((k, s) => k + s.actions.filter(isTravel).length, 0);
  const waits = strict ? plan.steps.reduce((k, s) => k + s.actions.filter(isPickUp).length, 0) * (STRICT_LOCATE_MS / 1000) : 0;
  const fights = plan.steps.reduce((k, s) => k + s.actions.reduce((j, a) => j + (a.kind === 'fight' ? FIGHT_BASE_S + FIGHT_BLOCKERS_S + FIGHT_KILL_S * a.count : a.kind === 'fightLoot' ? FIGHT_BASE_S + FIGHT_BLOCKERS_S + FIGHT_KILL_S * a.cap : 0), 0), 0);
  const takes = strict ? plan.steps.reduce((k, s) => k + s.actions.filter((a) => a.kind === 'takeFrom').length, 0) * TAKE_BUDGET_S : 0;
  const buys = buysOf(plan).length * BUY_BUDGET_S;
  const crafts = plan.steps.reduce((k, s) => k + s.actions.filter((a) => a.kind === 'agent' && a.op === 'useOn').length, 0) * USE_ON_ATTEMPTS * (USE_ON_CONFIRM_MS / 1000 + 10);
  const talks = plan.steps.reduce((k, s) => k + s.actions.filter((a) => a.kind === 'agent' && a.op === 'walkUse' && a.talk !== undefined).length, 0) * TALK_ATTEMPTS * (TALK_CONFIRM_MS / 1000 + 10);
  return Math.min(TRAVEL_BUDGET_CAP_S, Math.min(1800, 120 + 90 * n) + TRAVEL_BUDGET_S * travels + waits + fights + takes + buys + crafts + talks) * 1000;
}

type ShardAction = Extract<Action, { kind: 'shard' }>;
type BuyAction = Extract<Action, { kind: 'buy' }>;
/** The purchases a plan holds, with the step each is in. */
const buysOf = (plan: Plan): Array<{ step: string; action: BuyAction }> => plan.steps.flatMap((s) => s.actions.flatMap((a) => (a.kind === 'buy' ? [{ step: s.id, action: a }] : [])));
type TravelAction = Extract<Action, { kind: 'agent'; op: 'travel' }>;
type PickUpAction = Extract<Action, { kind: 'agent'; target: Target }> & { op: 'pickUp' };
const isTravel = (a: Action): a is TravelAction => a.kind === 'agent' && a.op === 'travel';
const isPickUp = (a: Action): a is PickUpAction => a.kind === 'agent' && a.op === 'pickUp';
/** A `/test goto ...` shard action: the teleport a travel replaced and a stuck walk is put back with. */
const isGotoShard = (a: Action): a is ShardAction => a.kind === 'shard' && a.verb.startsWith('goto ');

/** A short token of `[a-z0-9:_-]` for a reason field in the report: free text from the server or the page never lands there verbatim. */
const reasonToken = (s: string): string => s.toLowerCase().replace(/[^a-z0-9:_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'unknown';

/** The `navto` verb of a `goto` fallback: `goto npc 12` -> `navto npc 12`. Null for anything else. */
export function navtoOf(fallback: Action | undefined): string | null {
  return fallback?.kind === 'shard' && /^goto (?:npc|step|set|loc|item) /.test(fallback.verb) ? `navto ${fallback.verb.slice('goto '.length)}` : null;
}

// ----------------------------------------------------------------------------------------------------------------------------------- errors

/** The whole batch must stop: the server or the page is gone, or the gate is closed. */
export class AbortBatch extends Error {
  constructor(readonly kind: 'env' | 'setup', message: string) { super(redactSecrets(message)); this.name = 'AbortBatch'; }
}

class GuideFailure extends Error {
  /** Every failure message passes through redactSecrets here: it ends up in report.json, summary.md, failure.txt and the console. */
  constructor(readonly step: string, readonly classification: Classification | null, message: string, readonly result: 'fail' | 'skipped' | 'data-gap' = 'fail') { super(redactSecrets(message)); }
}

class StuckWalking extends Error {}

/** The server's own refusal of a weapon for this character: the only failed equip that brings out the fallback weapon. With an ending (" - action cancelled"), the client's words name another cause. */
const EQUIP_REFUSED = /not skilled enough|not powerful enough|not experienced enough|another race|cannot wield|can't be wielded(?! - )/i;
/** Another move still out: the client says the item can't be wielded then too, and it is no refusal of the weapon. */
const EQUIP_BUSY = /only move or use one item at a time|too busy/i;
const EQUIP_RETRY_WAIT_MS = 2000;

const GUIDE_DATA_REASONS: ReadonlySet<string> = new Set(['noplacement', 'unknownstep', 'unknownguide', 'unknownset', 'noweenie', 'badtype', 'badindex']);

/**
 * A refused `track`, and what it makes of the guide. `locked` right after the plan's own setup is a FAIL (guide-data: the plan did not satisfy the
 * guide's `requires`, never retried), so a planner regression cannot turn a whole run into quiet skips; the others are skips (not this guide's fault
 * or not runnable now): `unknownguide` guide-data, `outofseason` and `notinarea` env.
 */
export const TRACK_REFUSALS: Readonly<Record<string, { cls: Classification; result: 'fail' | 'skipped' }>> = {
  locked: { cls: 'guide-data', result: 'fail' },
  unknownguide: { cls: 'guide-data', result: 'skipped' },
  outofseason: { cls: 'env', result: 'skipped' },
  notinarea: { cls: 'env', result: 'skipped' },
};

/** Agent errors that mean the daemon or page is gone rather than that one action failed. */
const DAEMON_LOSS = /ECONNREFUSED|ECONNRESET|EPIPE|no daemon|daemon (?:is )?(?:not running|gone|exited|died)|browser has been closed|Target (?:page, context or browser )?has been closed/i;

// ----------------------------------------------------------------------------------------------------------------------------- stamp lists

/** `name:count,name:count` as the server sends it (values are percent-decoded before this sees them, so a name holding a literal comma or colon is not representable). */
export function parseStampList(list: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const item of list.split(',')) {
    if (item === '') continue;
    const i = item.lastIndexOf(':');
    const n = i < 0 ? NaN : Number(item.slice(i + 1));
    if (i <= 0 || !Number.isFinite(n)) continue;
    out.set(item.slice(0, i), n);
  }
  return out;
}

export function diffStamps(before: ReadonlyMap<string, number>, after: ReadonlyMap<string, number>): StampDiffEntry[] {
  const out: StampDiffEntry[] = [];
  for (const [name, to] of after) {
    const from = before.get(name);
    if (from === undefined) out.push({ name, from: null, to });
    else if (from !== to) out.push({ name, from, to });
  }
  for (const [name, from] of before) if (!after.has(name)) out.push({ name, from, to: null });
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Fold a later diff into an earlier one: the first `from` and the last `to` per stamp, dropping a stamp that ended where it started. */
export function mergeDiffs(a: StampDiffEntry[], b: StampDiffEntry[]): StampDiffEntry[] {
  const m = new Map<string, StampDiffEntry>(a.map((e) => [e.name, e]));
  for (const e of b) {
    const prev = m.get(e.name);
    m.set(e.name, prev ? { name: e.name, from: prev.from, to: e.to } : e);
  }
  return [...m.values()].filter((e) => e.from !== e.to).sort((x, y) => x.name.localeCompare(y.name));
}

/** The comparator form ACE parses: `assert item <wcid> >=n` (`give <wcid> [n]` -> `[ '<wcid>', '>=n' ]`). Null for any other verb. */
export function ifMissingAssertArgs(verb: string): (string)[] | null {
  const t = verb.trim().split(/\s+/);
  if (t[0] !== 'give' || t.length < 2 || t.length > 3) return null;
  return ['item', t[1], `>=${t[2] ?? '1'}`];
}

function assertArgs(a: Assertion): string[] | null {
  if (a.kind === 'step') return ['step', a.guideId, a.stepId, a.state];
  if (a.kind === 'guide') return ['guide', a.guideId, a.state];
  return null;
}

// ------------------------------------------------------------------------------------------------------------------------------- server check

export type ServerCheck = { ok: true; guidesSha: string | null; warning: string | null } | { ok: false; message: string };

/**
 * `/test ping` before the first guide: the gate must be open, the server must have guides loaded, and its `guidesSha=` (the fingerprint of the quest-guides
 * folder it loaded, WaffleACE #2664; `none` when the catalog did not come from a folder) must equal the playbook's. Strict by default: a missing key or a
 * `none` is a failure unless `allowUnknownSha`. A mismatch names `guidesDir=` (the folder the server loaded), where a stale copy would show.
 */
export async function checkServer(control: Pick<ShardControl, 'call'>, playbookSha: string, allowUnknownSha = false): Promise<ServerCheck> {
  let r: ShardResult;
  try {
    r = await control.call('ping', [], { timeoutMs: PING_MS });
  } catch (e) {
    if (e instanceof SenderUnavailable) return { ok: false, message: `cannot send /test lines: ${e.message}` };
    if (e instanceof ShardTimeout) return { ok: false, message: `no reply to /test ping: the server has no /test command (WaffleACE #2657), the character is not Developer access, or the chat line never reached it. ${e.message}` };
    throw e;
  }
  if (r.status === 'ERR' && r.reason === 'disabled') return { ok: false, message: 'the /test gate is CLOSED: both the shard bool autotest_commands_enabled and Config.js Server.AutoTestCommandsAllowed=true are needed, and the character must have Developer access' };
  if (r.status !== 'OK') return { ok: false, message: `/test ping answered ${describeResult(r)}` };
  if (r.kv.guides !== undefined && Number(r.kv.guides) === 0) return { ok: false, message: 'the server has no quest guides loaded (guides=0): its content folder lacks Content/quest-guides, so every guide would answer unknownguide' };
  const sha = r.kv.guidesSha;
  const dir = r.kv.guidesDir && r.kv.guidesDir !== 'none' ? r.kv.guidesDir : null;
  if (sha === undefined || sha === 'none') {
    if (!allowUnknownSha) return { ok: false, message: `the server reports no guidesSha (ping: ${describeResult(r)}), so the playbook (${playbookSha}) cannot be matched to what it loaded; pass --allow-unknown-sha to run anyway` };
    return { ok: true, guidesSha: null, warning: `the server reports no guidesSha: the playbook (${playbookSha}) is NOT verified against what the server loaded` };
  }
  if (sha.toLowerCase() !== playbookSha.toLowerCase()) {
    return {
      ok: false,
      message: `guides mismatch: the server loaded guidesSha=${sha}${dir ? ` from ${dir}` : ''} but the playbook is ${playbookSha}. Export the playbook from the same ACE checkout the server runs; a stale Content copy next to the server executable (bin/.../Content/quest-guides) is a possible cause`,
    };
  }
  return { ok: true, guidesSha: sha, warning: null };
}

// ------------------------------------------------------------------------------------------------------------------------------- one attempt

/** What `afterFinal` (chain mode) may do while the attempt is still running. */
export interface AttemptApi {
  /** Send a shard verb (`goto step G S`); throws the same failures a step action would. */
  sh(verb: string, label: string): Promise<ShardResult>;
  /** Poll `assert <args>` until PASS or `timeoutMs`; returns the last reply. */
  until(args: string[], timeoutMs: number, label: string): Promise<ShardResult>;
  /** Add a record to the guide's steps (the chain hand-over does, whether it holds or fails). */
  record(rec: StepRecord): void;
  readonly stepMs: number;
}

interface Outcome {
  result: GuideResult;
  classification: Classification | null;
  failure: FailureInfo | null;
  steps: StepRecord[];
  ms: number;
  latchedBy: string | null;
  fallbackSteps: string[];
  granted: GrantedDrop[];
  /** Coins this attempt's setup gave to top the purse up (0: none). */
  purseGiven: number;
}

interface Deferred {
  rec: StepRecord;
  stepId: string;
  until: string | null;
}

class Attempt implements AttemptApi {
  readonly steps: StepRecord[] = [];
  private readonly deferred: Deferred[] = [];
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly deadline: number;
  private readonly names: Map<string, string>;
  private lastGotoName: string | null = null;
  /** The `wcid=` of the latest `navto` reply that carried one (the creature or item the server's pick went to), or null: a fightLoot with several candidates fights this one. */
  private navtoWcid: number | null = null;
  /** Where the latest baked spawn walk ended (the spawn it walked to), or null: the latest trip was the server's `navto`, or none. `respawnS` reads the spawn row nearest it. */
  private walkedSpawn: CellPoint | null = null;
  /**
   * The corpses THIS attempt made itself (guid -> corpse name, and whether it was looted). A later `fightLoot` of that creature loots them instead of ignoring them as it does the
   * corpses that were already there. Per attempt, never carried over: a retry builds a new Attempt, and the world it starts in is a fresh one.
   */
  private readonly ownCorpses = new Map<number, { looted: boolean }>();
  /** Monsters this step's own walks killed (WalkHooks.killed): the step's fight takes those of its creature. Emptied as each step starts. */
  private walkKills: Array<{ name: string; guid: number; wcid?: number; corpse?: number }> = [];
  readonly stepMs: number;
  private readonly walkTries: number;
  /** Strict mode: the gate every shard call goes through (null in a plain run). */
  readonly gate: StrictGate | null;
  private readonly control: ExecPorts['control'];
  /** The post assertion of the step whose actions are running (null outside a step, or when the step has none): `reach` asks it after a failed act. */
  private stepPost: string[] | null = null;
  /** Set by `reach` when a failed act was credited by the shard (the agent's error text); `runAgent` reads and clears it to word the note and flag the step. */
  private actErrorOverridden: string | null = null;
  private current: StepRecord | null = null;
  /** Lever stops so far in the running step (LEVER_STEP_STOPS bounds them over all doors); reset when a step starts. */
  private leverStops = 0;
  /** This step's lever doors: openers whose swing nobody saw (tried last the next time), and doors some lever step got through any other way. */
  private readonly leverDoubted = new Set<string>();
  private readonly leverSeen = new Set<number>();
  private inSetup = false;
  /** The ids of the steps where a travel or pickup fallback ran (or a stuck walk was re-teleported with a travel's fallback): the guide cannot be `pass`. */
  readonly fallbackSteps: string[] = [];
  /** The probabilistic creature drops this attempt granted through the shard (see `runFight`), for the guide's record. */
  readonly granted: GrantedDrop[] = [];
  /** Index (in plan.steps) of the latest step that read done before its turn (an effect the planner does not model), and its id. */
  private latchedUpTo = -1;
  latchedBy: string | null = null;

  constructor(readonly plan: Plan, private readonly ports: ExecPorts, private readonly o: ExecOptions, private readonly setup: Action[]) {
    this.sleep = ports.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.now = ports.now ?? Date.now;
    this.deadline = this.now() + (o.guideTimeoutMs ?? defaultGuideTimeoutMs(plan, o.strict === true));
    this.names = o.names ?? new Map();
    this.stepMs = o.stepMs ?? DEFAULT_STEP_MS;
    this.walkTries = o.walkTries ?? DEFAULT_WALK_TRIES;
    this.gate = o.strict === true ? new StrictGate() : null;
    this.control = this.gate === null ? ports.control : this.gate.wrap(ports.control);
    // A walk that creatures hold clears them inside the port (AgentPort.walkHooks): the run's deadline bounds those fights, and each is noted on the running step.
    ports.agent?.walkHooks?.({ leftMs: () => this.deadline - this.now(), note: (line) => { this.note(this.current, `walk: ${line}`); this.log(`walk: ${line}`); }, killed: (k) => { this.walkKills.push(k); } });
  }

  private log(line: string): void { this.ports.log(redactSecrets(`[run] ${this.plan.guideId} ${line}`)); }

  private timedOut = (): boolean => this.now() > this.deadline;

  private checkDeadline(label: string): void {
    if (this.timedOut()) throw new GuideFailure(label, 'runner', `guide timeout (${Math.round((this.o.guideTimeoutMs ?? defaultGuideTimeoutMs(this.plan, this.o.strict === true)) / 1000)} s) passed`);
  }

  /** Run a shard call; a timeout is checked against a ping: no ping answer either means the server is gone (abort), otherwise this one command is lost (env). */
  private async guard<T>(label: string, what: string, fn: () => Promise<T>): Promise<T> {
    this.checkDeadline(label);
    try {
      return await fn();
    } catch (e) {
      if (e instanceof StrictViolation) throw new GuideFailure(label, 'strict', `${e.reason}: ${e.message}`);
      if (e instanceof SenderUnavailable) throw new AbortBatch('setup', `cannot send /test lines: ${e.message}`);
      if (e instanceof ShardTimeout) {
        const alive = await this.control.call('ping', [], { timeoutMs: PING_MS }).then(() => true, () => false);
        if (!alive) throw new AbortBatch('env', `lost the server: no reply to "${what}" or to a following ping`);
        throw new GuideFailure(label, 'env', `no reply to ${what}: ${e.message}`);
      }
      if (e instanceof Error && e.message === 'cancelled') this.checkDeadline(label);
      throw e;
    }
  }

  private shardCall(label: string, verb: string, args: string[], timeoutMs?: number): Promise<ShardResult> {
    return this.guard(label, [verb, ...args].join(' '), () => this.control.call(verb, args, {
      pendRetries: this.o.pendRetries ?? 5, pendDelayMs: this.o.pendDelayMs ?? 1500, cancelled: this.timedOut, ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }));
  }

  until(args: string[], timeoutMs: number, label: string): Promise<ShardResult> {
    // An ERR (unknownstep, unknownguide) is final: polling it for the whole timeout only floods the chat. PEND is not final (the cache warms), so it keeps polling.
    return this.guard(label, `assert ${args.join(' ')}`, () => this.control.until('assert', args, { timeoutMs, cancelled: this.timedOut, stopOn: ['ERR'] }));
  }

  record(rec: StepRecord): void { this.steps.push(rec); }

  /** The coins this attempt's setup gave to top the purse up. */
  purseGiven = 0;

  /** The classification of an assert reply that is not PASS and not FAIL: PEND is env (the server is not ready to answer), an ERR reason names guide-data or runner. */
  private notAnswer(label: string, what: string, r: ShardResult): GuideFailure | null {
    if (r.status === 'PEND') return new GuideFailure(label, 'env', `${what}: ${describeResult(r)} (the server's quest rows are still loading); not a verdict on the guide`);
    if (r.status === 'ERR') return new GuideFailure(label, r.reason !== null && GUIDE_DATA_REASONS.has(r.reason) ? 'guide-data' : 'runner', `${what}: ${describeResult(r)}`);
    return null;
  }

  async sh(verb: string, label: string): Promise<ShardResult> {
    const toks = verb.trim().split(/\s+/);
    const r = await this.shardCall(label, toks[0], toks.slice(1));
    if (r.verb === 'gate' && r.status === 'ERR') throw new AbortBatch('setup', `the /test gate closed mid-run (${describeResult(r)})`);
    if (toks[0] === 'track') {
      const refusal = r.status === 'ERR' && r.reason !== null ? TRACK_REFUSALS[r.reason] : undefined;
      if (refusal !== undefined) throw new GuideFailure(label, refusal.cls, `track refused: ${describeResult(r)}`, refusal.result);
    }
    if (toks[0] === 'reload' && r.status === 'ERR') throw new GuideFailure(label, 'setup', `${verb}: ${describeResult(r)}; the server did not accept the landblock reload (a server without WaffleACE#2736 has no such verb): run with --no-reload-lb to leave it out`);
    this.learnName(toks, r);
    if (r.status === 'OK' || r.status === 'PASS') return r;
    if (r.status === 'PEND') throw new GuideFailure(label, 'env', `${verb}: still PEND after ${this.o.pendRetries ?? 5} retries (placements not loaded)`);
    const cls: Classification = r.reason !== null && GUIDE_DATA_REASONS.has(r.reason) ? 'guide-data' : this.inSetup ? 'setup' : 'runner';
    throw new GuideFailure(label, cls, `${verb}: ${describeResult(r)}`);
  }

  private learnName(toks: string[], r: ShardResult): void {
    const name = r.kv.name;
    if (!name) return;
    if (toks[0] === 'goto' && toks[1] === 'npc' && toks[2]) this.names.set(toks[2], name);
    else if (toks[0] === 'navto' && toks[1] === 'npc' && /^\d+$/.test(r.kv.wcid ?? '')) this.names.set(r.kv.wcid, name); // the wcid the server picked from the list, with its name
    else if (toks[0] === 'goto' && toks[1] === 'step') this.lastGotoName = name;
    else if ((toks[0] === 'give' || toks[0] === 'spawn') && toks[1]) this.names.set(toks[1], name);
    else if ((toks[0] === 'goto' || toks[0] === 'navto' || toks[0] === 'locate') && toks[1] === 'item' && toks[2]) this.names.set(toks[2], name);
  }

  /**
   * A shard call whose status the caller judges: the same gate check and name learning as `sh`, but an ERR is returned, not thrown. A reply that never came
   * (an env GuideFailure from the ping check) is returned as null; a lost server (AbortBatch) and a spent guide budget still throw.
   */
  private async shReply(verb: string, label: string, timeoutMs?: number): Promise<ShardResult | null> {
    const toks = verb.trim().split(/\s+/);
    try {
      const r = await this.shardCall(label, toks[0], toks.slice(1), timeoutMs);
      if (r.verb === 'gate' && r.status === 'ERR') throw new AbortBatch('setup', `the /test gate closed mid-run (${describeResult(r)})`);
      this.learnName(toks, r);
      return r;
    } catch (e) {
      if (e instanceof GuideFailure && e.classification === 'env') return null;
      throw e;
    }
  }

  private nameOf(t: Target, allowGoto: boolean): string {
    return this.names.get(String(t.wcid)) ?? t.name ?? (allowGoto ? this.lastGotoName : null) ?? String(t.wcid);
  }

  private async stamps(): Promise<Map<string, number> | null> {
    try {
      const r = await this.control.call('snapshot', ['stamps'], { cancelled: this.timedOut });
      return r.status === 'OK' ? parseStampList(r.kv.stamps ?? '') : null;
    } catch { return null; }
  }

  // ------------------------------------------------------------------------------------------------------------------------------- actions

  private note(rec: StepRecord | null, line: string): void { if (rec) rec.actions.push(redactSecrets(line)); }

  /** A line on the last step begun (what attemptOnce adds after the step is over). */
  noteLast(line: string): void { this.note(this.steps[this.steps.length - 1] ?? null, line); }

  private async runShard(a: Extract<Action, { kind: 'shard' }>, label: string, rec: StepRecord | null): Promise<void> {
    // The planner's `assert item <wcid> >=n` before a step that relies on an NPC's reward it only ASSUMED the hand-in earned. The emote can land a moment after
    // the hand-in returns, so it is polled; a miss is the planner's assumption failing (a rerun cannot change it: guide-data, no retry), not a runner fault.
    const reward = /^assert item (\d+) /.exec(a.verb.trim());
    if (reward !== null) {
      const r = await this.until(a.verb.trim().split(/\s+/).slice(1), ASSUMED_REWARD_POLL_MS, label);
      this.note(rec, `${describeAction(a)} => ${describeResult(r)}`);
      if (r.status === 'PASS') return;
      // ERR names guide-data or runner by its reason, and a PEND that outlasts the window is env (the quest rows are still loading: no verdict on the assumption).
      const unanswered = this.notAnswer(label, a.verb, r);
      if (unanswered !== null) throw unanswered;
      throw new GuideFailure(label, 'guide-data', `planner assumed npc reward ${reward[1]} after a hand-in; it did not arrive${a.mappedReward === true ? " (may be gated by level/skill on the NPC's branch)" : ''}`);
    }
    if (a.topUp) { await this.topUp(a.verb, label, rec); return; }
    if (a.ifMissing) {
      const args = ifMissingAssertArgs(a.verb);
      if (args === null) throw new GuideFailure(label, 'runner', `ifMissing action is not a give: ${a.verb}`);
      const held = await this.shardCall(label, 'assert', args);
      if (held.status === 'PASS') { this.note(rec, `${describeAction(a)} => skipped (already held)`); return; }
    }
    const r = await this.sh(a.verb, label);
    this.note(rec, `${describeAction(a)} => ${describeResult(r)}`);
  }

  /**
   * The running step's post assertion, read once: true PASS, false FAIL, null no reading (no post assertion, a lost reply, an ERR or PEND answer). The guide deadline and a lost
   * server still throw (they are not "no"); only an env reply failure reads as no.
   */
  private async readStepPost(label: string): Promise<boolean | null> {
    if (this.stepPost === null) return null;
    try {
      const r = await this.shardCall(label, 'assert', this.stepPost);
      return r.status === 'PASS' ? true : r.status === 'FAIL' ? false : null;
    } catch (e) {
      if (e instanceof AbortBatch) throw e;
      if (e instanceof GuideFailure && e.classification === 'env') return null;
      throw e;
    }
  }

  /** The post assertion after a failed act: read, and read once more a second later (a stamp can land a tick after `use` returns), within the guide deadline. */
  private async stepDoneAfterFailedAct(label: string): Promise<boolean> {
    for (let k = 0; k < 2; k++) {
      this.checkDeadline(label);
      if ((await this.readStepPost(label)) === true) return true;
      if (k === 0) await this.sleep(1000);
    }
    return false;
  }

  /** A failed act the shard credits: remember the agent's error for `runAgent` (note and step flag) and return the text the action reports. */
  private creditedByShard(what: string, agentError: string): string {
    this.actErrorOverridden = agentError.slice(0, 300);
    return `${what}: the agent reported a failure, the shard confirms the step is done`;
  }

  /**
   * Tell the page which doors the playbook's `leverDoors` names an opener for (AgentApi.setDataOpenerDoors), so its walker treats a shut door that won't open by hand and has
   * none as a wall and one that has as the lever step's door. A strict run with the map sends the set; any other run sends `null`, which clears what an earlier run left on a
   * kept page (attach mode), so normal play is never walled by a set that outlived its run. Sent at the start of the guide and of each reach (a reloaded page forgets it), and
   * cleared when the attempt ends (`clearOpeners`). The count the page answers is logged; a failure is logged, never silent (a strict run without the set walks as #874 does,
   * which walls both Colier doors).
   */
  private async announceOpeners(): Promise<void> {
    await this.sendOpeners(this.gate !== null && this.o.leverDoors !== undefined ? openerDoorGuids(this.o.leverDoors) : null);
    await this.sendSearchSlice(this.gate !== null);
  }

  /** The attempt is over, however it ended: leave the page as it was found (no set, the normal-play search slice). */
  async clearOpeners(): Promise<void> {
    await this.sendOpeners(null);
    await this.sendSearchSlice(false);
  }

  /**
   * A strict run walks with the bigger standing-search slice (AgentApi.setPlaytestSearchSlice: the owner's ruling covers testing only, so a player's page never has it); any other run
   * sends `false`, which clears what an earlier run left on a kept page. A failure is logged, never thrown: the walker then searches with the normal-play slice.
   */
  private async sendSearchSlice(on: boolean): Promise<void> {
    const ag = this.ports.agent;
    if (ag.playtestSearchSlice === undefined) return;
    try { await ag.playtestSearchSlice(on); } catch (e) { this.log(`the page was not ${on ? 'given' : 'taken back'} the bigger search slice: ${e instanceof Error ? e.message : String(e)}`); }
  }

  private async sendOpeners(set: number[] | null): Promise<void> {
    const ag = this.ports.agent;
    if (ag.dataOpenerDoors === undefined) return;
    try {
      const n = await ag.dataOpenerDoors(set);
      if (set !== null) this.log(typeof n === 'number' ? `told the page ${n} door(s) with an opener in the data` : `told the page ${set.length} door(s) with an opener in the data (no count answered)`);
    } catch (e) {
      this.log(`the page was not ${set === null ? 'cleared of' : 'told'} the doors with an opener in the data: ${e instanceof Error ? e.message : String(e)}${set === null ? '' : '; its walker is as in normal play, so a lever door nothing in the data opens is not a wall'}`);
    }
  }

  /** A lever step applies: a strict run, the playbook's map, and a walk that ended stuck behind a door no Use opens. */
  private leverApplies(reason: WalkStopReason | undefined): boolean {
    return this.gate !== null && this.o.leverDoors !== undefined && reason?.kind === 'lever-only' && reason.doors.length > 0;
  }

  /** `runLever` with the stop counted against the door it names (`passes`: guid -> lever stops at that door in this walk). */
  private async leverStop(reason: WalkStopReason, label: string, rec: StepRecord | null, passes: Map<number, number>): Promise<void> {
    const guid = reason.doors[0].guid;
    const n = passes.get(guid) ?? 0;
    passes.set(guid, n + 1);
    await this.runLever(reason, label, rec, n);
  }

  /**
   * Open the lever door the walk stopped at (tools/playtest/lever-doors.ts) and return so the caller walks again. This is normal play: nothing is marked wired or a fallback.
   * A stuck lever step fails the guide `strict` with `stuck:<reason>: ` and the door's guid and name. `passes` is how many lever steps this one walk has had already: a door that
   * keeps shutting before the walk gets through ends as `timed-door` after LEVER_PASSES (counted PER DOOR by the caller's map); a step's lever stops over all doors are bounded by
   * LEVER_STEP_STOPS.
   */
  private async runLever(reason: WalkStopReason, label: string, rec: StepRecord | null, passes: number): Promise<void> {
    const door = reason.doors[0];
    const fail = (why: string, detail: string): never => { throw new GuideFailure(label, 'strict', `stuck:${why}: ${doorText(door)}: ${detail}`); };
    if (passes >= LEVER_PASSES && !this.leverSeen.has(door.guid)) fail('noswing', `the walk was stopped at this lever door ${passes} times and an opener was worked each time, but the door was never seen open: its link may be broken, or it shuts again before the walk gets back`);
    if (passes >= LEVER_PASSES) fail('timed-door', `the walk was stopped at this lever door ${passes} times; each time it was opened and the walk was stopped at it again (it kept shutting, or still stopped the walk, once opened)`);
    if (this.leverStops >= LEVER_STEP_STOPS) fail('lever-cycle', `this step's walks were stopped by lever doors ${this.leverStops} times in all (the limit is ${LEVER_STEP_STOPS}); the walk keeps meeting lever doors`);
    this.leverStops++;
    const ag = this.ports.agent;
    const env: LeverEnv = {
      map: this.o.leverDoors!,
      doubted: this.leverDoubted,
      agent: {
        walkTo: (t) => this.agentCall(() => ag.walkTo(t)),
        use: (t) => this.agentCall(() => ag.use(t)),
        ...(ag.walkToPoint ? { walkToPoint: (p, w, ms) => this.agentCall(() => ag.walkToPoint!(p, w, ms)) } : {}),
        ...(ag.doorOpen ? { doorOpen: (g) => ag.doorOpen!(g) } : {}),
        ...(ag.inView ? { inView: (g) => ag.inView!(g) } : {}),
      },
      now: this.now, sleep: this.sleep, checkDeadline: () => this.checkDeadline(label),
      note: (line) => { this.note(rec, `lever: ${line}`); this.log(`step ${label}: lever: ${line}`); },
    };
    this.note(rec, `lever: the walk stopped at ${doorText(door)}, a door only a lever, switch or plate opens`);
    const r = await openLeverDoor(env, door);
    if (!r.ok && r.reason === 'door-unopenable') throw new GuideFailure(label, 'data-gap', `door-unopenable: ${doorText(r.door)}; ${this.stepIdentity(label)}: ${DOOR_UNOPENABLE_TEXT}`, 'data-gap');
    if (!r.ok) throw new GuideFailure(label, 'strict', `stuck:${r.reason}: ${doorText(r.door)}: ${r.detail}`);
    if (!r.unconfirmed) this.leverSeen.add(door.guid);
    this.note(rec, `lever: ${r.note}`);
  }

  /** `guide G step S` for the running step, plus `(wraps W through T)` when the step wraps another guide: where the guide's instructions are to be fixed. */
  private stepIdentity(label: string): string {
    const note = this.plan.steps.find((s) => s.id === label)?.note ?? '';
    const w = /wraps (\S+) through (\S+?)(?:;|$)/.exec(note);
    return `guide ${this.plan.guideId} step ${label}${w ? ` (wraps guide ${w[1]} through step ${w[2]})` : ''}`;
  }

  /** Walk to `name` and run `act`, up to `walkTries` times. All tries ending in a failed walk is StuckWalking; a failed act is a runner failure. */
  private async reach(label: string, name: string, what: string, act: (ref: string) => Promise<{ ok: boolean; text: string }>, aim?: (post: boolean, pre: string | null) => Promise<string | null>): Promise<string> {
    let failedWalks = 0;
    let last = '';
    const leverPasses = new Map<number, number>();
    await this.announceOpeners();
    // The first failed act: a later try often fails for a different reason (the first act's side effect, say a teleport, moved the player), so `last` alone hides the cause.
    let firstActFailure = '';
    // Was the step's post assertion already true before this reach's first act? Read once, just before that act. Only a step that was NOT done then can be credited to
    // this act afterwards: a latched step (done before any act of its own) or a step an earlier action of the same step finished would otherwise hide a real failure.
    let doneBefore: boolean | null = null;
    let read = false;
    for (let i = 0; i < this.walkTries; i++) {
      this.checkDeadline(label);
      // With an `aim` (an action whose plan names the target by wcid) the walk goes to the one object of that wcid when it is already in view, else to the name.
      const pre = aim ? await aim(false, null) : null;
      const toward = pre ?? name;
      const w = await this.agentCall(() => this.ports.agent.walkTo(toward));
      // A door only a lever opens ended the walk (strict, with the playbook's map): work the lever, then walk again; not a failed walk.
      if (!w.ok && this.leverApplies(w.reason)) { await this.leverStop(w.reason!, label, this.current, leverPasses); i--; continue; }
      if (!w.ok) {
        failedWalks++; last = `walk_to ${name}: ${w.text}`;
        // The act that failed earlier may have teleported us somewhere no walk starts from: the shard's word still counts.
        if (firstActFailure !== '' && doneBefore === false && await this.stepDoneAfterFailedAct(label)) return this.creditedByShard(what, firstActFailure);
        await this.sleep(2000);
        continue;
      }
      if (!read) { doneBefore = await this.readStepPost(label); read = true; }
      // Resolved again now that the walk ended: the object may have come into view on the way, and its distance is the one the act is made from. The object the walk went to
      // is kept unless the page now shows it gone or dying: a later list that is empty, or that has a nearer object of the same wcid, does not move the act elsewhere.
      const ref = (aim ? await aim(true, pre) : null) ?? name;
      const r = await this.agentCall(() => act(ref));
      if (r.ok) return r.text.slice(0, 160);
      last = `${what}: ${r.text}`;
      if (firstActFailure === '') firstActFailure = `${what} (try ${i + 1}): ${r.text}`;
      // An act that failed in the agent's eyes can still have worked: a door that fires a teleport moves the player while `use` is still walking into it, and
      // `use` then reports "couldn't reach" from inside the dungeon. The shard is the judge (the step's own post assertion), so ask it before trying again
      // from a place the walk can no longer start from (Unbidden Door of Shoushi failed its first attempt in 5 of 5 chain rounds, 2026-12-12).
      if (doneBefore === false && await this.stepDoneAfterFailedAct(label)) return this.creditedByShard(what, `${what} (try ${i + 1}): ${r.text}`);
      await this.sleep(2000);
    }
    if (failedWalks === this.walkTries) throw new StuckWalking(`${failedWalks} failed walks to ${name}; last: ${last.slice(0, 200)}`);
    const first = firstActFailure !== '' ? `; first failure: ${firstActFailure.slice(0, 400)}` : '';
    throw new GuideFailure(label, 'runner', `${what} did not succeed after ${this.walkTries} tries; last: ${last.slice(0, 300)}${first}`);
  }

  private async agentCall<T extends { ok: boolean; text: string }>(fn: () => Promise<T>): Promise<T> {
    try {
      const r = await fn();
      // A tool that answers "no daemon" instead of throwing is the same loss: abort, do not fail every later guide one by one.
      if (!r.ok && DAEMON_LOSS.test(r.text)) throw new AbortBatch('env', `lost the agent daemon or page: ${r.text.slice(0, 200)}`);
      return r;
    } catch (e) {
      if (e instanceof AbortBatch) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      if (DAEMON_LOSS.test(msg)) throw new AbortBatch('env', `lost the agent daemon or page: ${msg.slice(0, 200)}`);
      throw e;
    }
  }

  /**
   * A travel or pickUp port call whose failure of any kind is data, not an abort: the real port THROWS when the daemon answers an error
   * (`unknown agent method: travel` on an attached tab without the call), and the fallback must still run. A daemon loss (AbortBatch, from agentCall)
   * and a guide failure (the deadline) still propagate.
   */
  private async fallibleAgentCall<T extends { ok: boolean; text: string }>(fn: () => Promise<T>): Promise<T | { ok: false; text: string }> {
    try { return await this.agentCall(fn); } catch (e) {
      if (e instanceof AbortBatch || e instanceof GuideFailure) throw e;
      return { ok: false, text: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * The target an agent action acts on. With `candidates` (several placed copies of one writer) the plan's `navto npc W1,W2,..` let the server pick the copy
   * closest by route and its reply said which (`wcid=`); no guess when it did not, and none when it named a wcid the plan did not offer.
   */
  private pickedTarget(a: Extract<Action, { kind: 'agent'; target: Target }> | BuyAction, label: string, rec: StepRecord): Target {
    if (a.candidates === undefined) return a.target;
    const picked = this.navtoWcid;
    if (picked === null) throw new GuideFailure(label, 'runner', `navto-no-wcid: ${describeAction(a)} needs the navto reply's wcid= to know which writer to walk to, and the reply had none (the server accepted the list but did not name a pick); not guessing. A server without the list verb answers ERR badargs instead, which fails as fallback:badargs`);
    const hit = a.candidates.find((c) => c.wcid === picked);
    if (hit === undefined) throw new GuideFailure(label, 'runner', `navto-wcid-unlisted: the navto reply named wcid=${picked}, which is not one of ${a.candidates.map((c) => c.wcid).join(', ')}`);
    this.note(rec, `${describeAction(a)} => the server's navto picked ${picked}`);
    return hit;
  }

  /**
   * How an agent action aims at its target: the plan names it by wcid, and a display name is not enough (several visible objects can share one name, and a name goes to the
   * nearest of them). The returned function reads what the page sees and answers the `#<guid>` ref of the nearest visible live object of that wcid (3D distance, so another floor
   * loses to the same floor), or null when there is none (or the port cannot list objects, or the target has no wcid, or every match is dying): the caller then uses the name.
   * `post` is false for the aim a walk is made toward (not traced) and true for the aim an act is made from, which gets `pre`, the guid the walk went to: it is kept unless the
   * page now shows it dying, or shows it gone from a list that is not empty (an empty list says nothing about it). Each traced answer is written on the step record (guid, wcid,
   * name, distance, and whether it resolved by wcid, kept the pre-walk guid, or fell back to the name), so a wrong pick is read off the report.
   */
  private aimer(target: Target, name: string, rec: StepRecord, what: string): (post: boolean, pre: string | null) => Promise<string | null> {
    type Seen = NonNullable<Awaited<ReturnType<NonNullable<AgentPort['objectsNear']>>>>;
    return async (post, pre) => {
      const wcid = target.wcid;
      const list = this.ports.agent.objectsNear;
      let seen: Seen = [];
      let why = '';
      if (!Number.isFinite(wcid) || wcid <= 0) why = 'the plan carries no wcid';
      else if (list === undefined) why = 'the port cannot list objects';
      else {
        try {
          const got = await list.call(this.ports.agent);
          if (got === undefined) why = 'no agent daemon';
          else seen = got;
        } catch (e) {
          if (e instanceof AbortBatch || e instanceof GuideFailure) throw e;
          const msg = e instanceof Error ? e.message : String(e);
          // A lost daemon is the same abort as for any agent call; any other failure of the list is data (the name is used).
          if (DAEMON_LOSS.test(msg)) throw new AbortBatch('env', `lost the agent daemon or page: ${msg.slice(0, 200)}`);
          why = `the object list failed: ${msg}`;
        }
      }
      const note = (line: string): void => { if (post) { this.note(rec, line); this.log(`aim: ${line}`); } };
      const refOf = (o: { guid: number }): string => `#${(o.guid >>> 0).toString(16)}`;
      const reach3d = (o: { dist: number; dz?: number }): number => Math.hypot(o.dist, o.dz ?? 0);
      const hits = why === '' ? seen.filter((o) => o.wcid === wcid) : [];
      const live = hits.filter((o) => o.dying !== true);
      const best = live.reduce<(typeof live)[number] | undefined>((b, o) => (b === undefined || reach3d(o) < reach3d(b) ? o : b), undefined);
      if (why === '' && best === undefined) why = hits.length > 0 ? `every object of wcid ${wcid} in view is dying` : `no visible object has wcid ${wcid}`;
      const describe = (o: { guid: number; name: string; dist: number; dz?: number }): string => `${refOf(o)} wcid=${wcid} "${o.name}" ${o.dist} m${o.dz !== undefined ? ` (dz ${o.dz})` : ''}`;
      if (pre !== null) {
        const was = seen.find((o) => (o.guid >>> 0).toString(16) === pre.slice(1));
        const gone = was === undefined && seen.length > 0;
        if (!gone && was?.dying !== true) {
          const now = best !== undefined ? refOf(best) : null;
          if (now === pre && was !== undefined) note(`${what} -> ${describe(was)}, by wcid (${hits.length} of that wcid in view; ${seen.filter((o) => o.name.toLowerCase() === was.name.toLowerCase()).length} of that name)`);
          else note(`${what} -> ${was !== undefined ? describe(was) : `${pre} wcid=${wcid}`}, kept pre-walk guid (post-walk aim: ${now ?? why})`);
          return pre;
        }
      }
      if (best !== undefined) {
        note(`${what} -> ${describe(best)}, by wcid (${hits.length} of that wcid in view; ${seen.filter((o) => o.name.toLowerCase() === best.name.toLowerCase()).length} of that name)`);
        return refOf(best);
      }
      note(`${what} -> "${name}" wcid=${Number.isFinite(wcid) ? wcid : 'none'}, by name fallback (${why})`);
      return null;
    };
  }

  private async runAgent(a: Extract<Action, { kind: 'agent' }>, label: string, rec: StepRecord): Promise<void> {
    // travel / pickUp have their own procedures (doTravel, doPickUp); one reaching here is a fallback that is itself a travel or pickup, which no plan has.
    if (a.op === 'travel' || a.op === 'pickUp') throw new GuideFailure(label, 'runner', `agent ${a.op} cannot run as a fallback`);
    if (a.op === 'useOn') { await this.runUseOn(a, label, rec); return; }
    const picked = this.pickedTarget(a, label, rec);
    const target = this.nameOf(picked, true);
    const ag = this.ports.agent;
    // Snapshot stamps around the action so a step records what its agent action wrote (and a failure can say who wrote what).
    const before = await this.stamps();
    try {
      let text: string;
      switch (a.op) {
        case 'walkUse': {
          const use = (): Promise<string> => this.reach(label, target, `use ${target}`, (ref) => ag.use(ref), this.aimer(picked, target, rec, 'use'));
          text = a.talk === undefined ? await use() : await this.talkFor(a.talk, use, target, label, rec);
          break;
        }
        case 'give': {
          const item = a.item ? this.nameOf(a.item, false) : String(picked.wcid);
          text = await this.reach(label, target, `give ${item} to ${target}`, (ref) => ag.give(item, ref), this.aimer(picked, target, rec, `give ${item}`));
          break;
        }
        case 'useItem': {
          const r = await this.agentCall(() => ag.use(target));
          if (!r.ok) throw new GuideFailure(label, 'runner', `use ${target}: ${r.text.slice(0, 300)}`);
          text = r.text.slice(0, 160);
          break;
        }
        case 'attack': {
          const r = await this.agentCall(() => ag.attack(target));
          if (!r.ok) throw new GuideFailure(label, 'runner', `attack ${target}: ${r.text.slice(0, 300)}`);
          text = r.text.slice(0, 160);
          break;
        }
      }
      const overridden = this.actErrorOverridden;
      this.actErrorOverridden = null;
      if (overridden !== null) {
        rec.actErrorButDone = true;
        this.note(rec, `${describeAction(a)} => act reported failure; shard confirms the step done (agent said: ${overridden})`);
      } else this.note(rec, `${describeAction(a)} => ok: ${text}`);
    } finally {
      const after = before === null ? null : await this.stamps();
      if (before !== null && after !== null) rec.stampDiff = mergeDiffs(rec.stampDiff, diffStamps(before, after));
    }
  }

  /** Note the dialogs the page answered on the step record (and in the log), so the report shows what popped up and what was pressed. */
  private recordDialogs(rec: StepRecord | null, answered: PopupAnswer[]): void {
    for (const a of answered) {
      this.log(`dialog ${a.why}: "${a.button}" <- ${a.text.replace(/\s+/g, ' ').slice(0, 120)}`);
      if (rec !== null) (rec.dialogs ??= []).push({ text: a.text.replace(/\s+/g, ' ').slice(0, 300), button: a.button, why: a.why });
    }
  }

  /**
   * After an action: have the page answer and close what is open (its policy ticks too, so this is the read that proves it), record the answers, and wait up to
   * MODAL_SETTLE_MS for a blocking window to go. One still open then fails the guide `runner` with exactly `modal-left-open:<kind>`.
   */
  private async sweepPopups(label: string, rec: StepRecord | null): Promise<void> {
    const popups = this.ports.popups;
    if (popups === undefined) return;
    let r = await popups.sweep();
    this.recordDialogs(rec, r.answered);
    for (let i = 0; i < MODAL_SETTLE_MS / MODAL_POLL_MS && r.modal !== null; i++) {
      await this.sleep(MODAL_POLL_MS);
      r = await popups.sweep();
      this.recordDialogs(rec, r.answered);
    }
    if (r.modal !== null) throw new GuideFailure(label, 'runner', modalLeftOpenReason(r.modal));
  }

  // ---------------------------------------------------------------------------------------------------------------------------------- steps

  // ----------------------------------------------------------------------------------------------------------------------- travel and pickups

  /** Run `a` as a plain action: the shape a `fallback` has (a shard verb; a wait or a plain agent action also work). */
  private async runPlain(a: Action, label: string, rec: StepRecord): Promise<void> {
    if (a.kind === 'wait') { this.note(rec, describeAction(a)); await this.sleep(a.ms); return; }
    if (a.kind === 'shard') { await this.runShard(a, label, rec); return; }
    if (a.kind === 'fight' || a.kind === 'fightLoot' || a.kind === 'takeFrom' || a.kind === 'buy') throw new GuideFailure(label, 'runner', `${describeAction(a)} cannot run as a fallback`);
    await this.runAgent(a, label, rec);
  }

  /** Mark the step as one where a fallback ran, then run it. `fb` absent is a plan defect. In strict mode it throws instead (`token` is the `fallback:<token>` reason). */
  private async runFallback(fb: Action | undefined, label: string, rec: StepRecord, why: string, token: string): Promise<void> {
    if (!this.fallbackSteps.includes(label)) this.fallbackSteps.push(label);
    // Strict: a fallback is a shortcut. It never runs; the guide fails with the reason the real path gave up (`fallback:<why>`).
    if (this.gate !== null) throw new GuideFailure(label, 'strict', `fallback:${token}: ${why}${fb === undefined ? '' : `; the fallback ${describeAction(fb)} is not run in strict mode`}`);
    if (fb === undefined) throw new GuideFailure(label, 'runner', `${why}, and the action has no fallback to run`);
    this.log(`step ${label}: ${why}; running the fallback ${describeAction(fb)}`);
    await this.runPlain(fb, label, rec);
  }

  /**
   * Walk to a baked spawn of the `navto npc` target (spawn-walk.ts) instead of asking the server where it is: the playbook says where each wcid appears, and when the body already
   * stands in an area holding one, the client's own walker (doorway routes, arrival only on getting there) goes to the nearest. True when the body arrived (the travel is done and
   * no `navto` was sent); false when the server's navto must run, with a note that says why. Nothing is noted when the run has no `spawns` or the verb is not a `navto npc`.
   */
  private async bakedWalk(navto: string, a: TravelAction, label: string, rec: StepRecord, leverPasses: Map<number, number>): Promise<boolean> {
    const wcids = this.o.spawns === undefined ? null : navtoNpcWcids(navto);
    if (this.o.spawns === undefined || wcids === null) return false;
    const server = (why: string): false => { this.note(rec, `server navto (${why})`); return false; };
    const ag = this.ports.agent;
    const realm = this.o.guideRealm?.(this.plan.guideId);
    if (!realmAllowsSpawnWalk(realm)) return server(`guide realm ${realm}: the client cannot know its own realm`);
    if (ag.bodyAt === undefined || ag.walkToPoint === undefined) return server('this agent port cannot read the body or walk to a point');
    // Right after a portal the body is still in portal space or its zone is unknown: the position read then is stale (42 m off, 0.36 s "walks"), so wait for the world first.
    if (ag.waitSettled !== undefined) {
      let settled: Awaited<ReturnType<NonNullable<AgentPort['waitSettled']>>>;
      try { settled = await ag.waitSettled(SETTLE_WAIT_MS); } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (DAEMON_LOSS.test(msg)) throw new AbortBatch('env', `lost the agent daemon or page: ${msg.slice(0, 200)}`);
        settled = { ready: false, why: msg.slice(0, 120) };
      }
      if (!settled.ready) return server(`the world is not settled: ${settled.why}`);
    }
    const t0 = this.now();
    let body: Awaited<ReturnType<NonNullable<AgentPort['bodyAt']>>>;
    try { body = await ag.bodyAt(); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (DAEMON_LOSS.test(msg)) throw new AbortBatch('env', `lost the agent daemon or page: ${msg.slice(0, 200)}`);
      body = null;
    }
    if (body === null) return server('the body position could not be read');
    const near = spawnsInArea(this.o.spawns, wcids, body, MAX_ROUTE_MEASURED);
    if (near.length === 0) return server('no baked spawn of the target in this area');
    let routes: Array<number | null> = [];
    const readRoutes = async (): Promise<void> => {
      if (ag.routeLengths === undefined) return;
      try { routes = await ag.routeLengths(near.map((c) => c.point)); } catch (e) {
        if (DAEMON_LOSS.test(e instanceof Error ? e.message : String(e))) throw new AbortBatch('env', `lost the agent daemon or page: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
      }
    };
    await readRoutes();
    // Every indoor candidate unmeasured: the cell graph is only partly loaded (a streamed landblock's rooms are still arriving). Give it a second and ask once more.
    if (routes.length > 0 && routes.every((r) => r === null) && near.some((c) => (c.point.cell & 0xffff) >= 0x100)) { await this.sleep(ROUTE_RETRY_MS); await readRoutes(); }
    // A spawn with no measured route (a landscape pair, or no doorway route) is a naive straight walk: one on another floor or ledge is left out (spawn-walk.ts UNMEASURED_DZ_M).
    const ranked = rankByRoute(near, routes).filter((c) => walkableUnmeasured(body, c));
    if (ranked.length === 0) return server(`no nearby baked spawn is reachable on foot (${routes.filter((r) => r === ROUTE_UNREACHABLE).length} with no route this body can take (none in the cell graph, or one that needs a drop or leap it cannot make); the rest unmeasured indoors, or more than ${UNMEASURED_DZ_M} m above or below the body on the landscape)`);
    const failures: string[] = [];
    // One budget for the whole baked attempt, both tries: the second try gets what the first left, and none when nothing is left.
    let bakedDeadline = this.now() + BAKED_WALK_MAX_MS;
    for (const best of ranked.slice(0, BAKED_TRIES)) {
      if (failures.length > 0 && this.now() >= bakedDeadline) break;
      const cell = `0x${best.point.cell.toString(16).toUpperCase().padStart(8, '0')}`;
      const walkMs = Math.max(1000, Math.min(a.timeoutMs, best.routeM !== null ? BAKED_WALK_MAX_MS : UNMEASURED_WALK_MS, bakedDeadline - this.now()));
      const tTry = this.now();
      for (;;) {
        let r = await this.fallibleAgentCall(() => ag.walkToPoint!(best.point, SPAWN_WITHIN_M, walkMs, { onFight: (ms) => { bakedDeadline += ms; } }));
        if (r.ok && STILL_RUNNING.test(r.text)) {
          // Not an arrival: the walk is running on. Stop it before anything else moves the body.
          await ag.stopMoving?.().catch(() => undefined);
          r = { ok: false, text: `the walk was still running when the daemon answered, and was stopped: ${r.text.slice(0, 120)}` };
        }
        if (r.ok) {
          // The pick is the client's own now: a fight or writer with several candidates reads it where it would read the navto reply's wcid=. Spawns of several listed wcids
          // can share a spot (a generator's slot), so the wcid is the one actually in view there, the spawn's own only when none is.
          const wcid = await this.wcidInView(ranked.map((c) => c.wcid), best.wcid, rec);
          this.navtoWcid = wcid;
          this.walkedSpawn = best.point;
          const known = this.o.weenieName?.(wcid);
          if (!this.names.has(String(wcid)) && known) this.names.set(String(wcid), known);
          (rec.travel ??= []).push({ outcome: 'arrived', reason: null, fallbackUsed: false, elapsedMs: this.now() - t0 });
          this.note(rec, spawnWalkNote(best));
          this.note(rec, `${describeAction(a)} => arrived: baked spawn walk: ${r.text.slice(0, 120)}`);
          return true;
        }
        const stop = 'reason' in r ? r.reason : undefined;
        if (this.leverApplies(stop)) { await this.leverStop(stop!, label, rec, leverPasses); continue; }
        // A failed baked walk is a travel entry of its own (the server's navto, if it runs, adds another), and the next-ranked spawn gets one try before the server does.
        (rec.travel ??= []).push({ outcome: 'failed', reason: 'bakedwalk', fallbackUsed: false, elapsedMs: this.now() - tTry });
        failures.push(`baked spawn ${best.wcid} at ${cell} did not arrive: ${r.text.slice(0, 160)}`);
        break;
      }
    }
    return server(`the walk to ${failures.join('; then ')}`);
  }

  /**
   * The wcid of `listed` (in rank order) whose creature is in view now: a monster or NPC, not dying, called what the playbook or the server calls that wcid. `spawnWcid` (the
   * spawn walked to) when it is in view, or when none or no way to tell. Only a list of several wcids is asked; one wcid is exact.
   */
  private async wcidInView(listed: readonly number[], spawnWcid: number, rec: StepRecord): Promise<number> {
    const distinct = [...new Set([spawnWcid, ...listed])];
    const ag = this.ports.agent;
    if (distinct.length < 2 || ag.creaturesNear === undefined) return spawnWcid;
    let near: Awaited<ReturnType<NonNullable<AgentPort['creaturesNear']>>>;
    try { near = await ag.creaturesNear(); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (DAEMON_LOSS.test(msg)) throw new AbortBatch('env', `lost the agent daemon or page: ${msg.slice(0, 200)}`);
      return spawnWcid;
    }
    const alive = near.filter((o) => (o.kind === 'monster' || o.kind === 'npc') && o.dying !== true);
    const inView = distinct.filter((w) => {
      const name = this.names.get(String(w)) ?? this.o.weenieName?.(w) ?? null;
      return name !== null && alive.some((o) => sameName(o.name, name));
    });
    const pick = inView.includes(spawnWcid) || inView.length === 0 ? spawnWcid : inView[0];
    if (pick !== spawnWcid) this.note(rec, `the target in view at the spot is ${pick}, not ${spawnWcid} (the spawns share a spot)`);
    return pick;
  }

  /**
   * The next action's own place, for a `navto set` + `travel` pair that carries an `arriveIn` set: when the pair right after it is a `navto npc` + `travel` whose target has a baked
   * spawn (the playbook's `spawns`, realm 0) inside that set, the trip goes straight there as one route instead of to the server's own spot in the set (which can be a loft off the
   * way) and then, from wherever it stopped, to the spawn. The goal is set only when exactly ONE such spawn lies in the set. Null when the pair is not followed by one,
   * the run has no `spawns`, the guide's realm is not 0, or no spawn lies in the set: the trip is then unchanged.
   */
  private async nextTargetGoal(step: PlannedStep, i: number, navto: string, travel: TravelAction): Promise<TravelGoal | null> {
    if (!/^navto set /.test(navto) || travel.arriveIn === undefined || travel.arriveIn.length === 0 || this.o.spawns === undefined) return null;
    // The planner puts a wait between the sub-steps of a wrapped step (planner.ts SUBSTEP_WAIT_MS): step over those, and only those.
    let j = i + 2;
    while (step.actions[j]?.kind === 'wait') j++;
    const nextNavto = step.actions[j];
    const nextTravel = step.actions[j + 1];
    if (nextNavto === undefined || nextNavto.kind !== 'shard' || nextTravel === undefined || !isTravel(nextTravel)) return null;
    const wcids = navtoNpcWcids(nextNavto.verb);
    if (wcids === null || !realmAllowsSpawnWalk(this.o.guideRealm?.(this.plan.guideId))) return null;
    const inSet = new Set(travel.arriveIn);
    const cands: CellPoint[] = [];
    // Live spawns only when any exists (spawn-walk.ts spawnPool): a goal inside the set must not be an event-only spawn that a live one elsewhere outranks.
    for (const { spawn: sp } of spawnPool(this.o.spawns, wcids, 0)) {
      const point = spawnPoint(sp);
      if (inSet.has(point.cell >>> 16)) cands.push(point);
    }
    // Exactly one spawn in the set: with several, the straight-line nearest may be on another floor or branch (the baked walk ranks them by route once the body is in the area), so the trip stays as it was.
    if (cands.length !== 1) return null;
    return { cell: cands[0].cell, x: cands[0].x, y: cands[0].y, z: cands[0].z };
  }

  /** `navto ...` (from the plan, or derived from the fallback goto), then the agent follows the route; any failure runs the fallback and the step is `wired`. */
  private async doTravel(navto: string | null, a: TravelAction, label: string, rec: StepRecord, leverPasses = new Map<number, number>(), tryBaked = true, goal: TravelGoal | null = null): Promise<void> {
    if (navto !== null && this.o.spawns !== undefined) {
      // Live first: the server's navto picks by route alone, so a wcid that spawns only during a world event is left out of the list when another one has a live spawn.
      const live = liveNavto(navto, this.o.spawns, this.o.guideRealm?.(this.plan.guideId) ?? 0);
      if (live.dropped.length > 0) { this.note(rec, `navto without event-only ${live.dropped.join(', ')} (it spawns only while a world event runs; a live spawn exists for the others)`); navto = live.verb; }
      else if (live.eventOnlyAll) this.note(rec, 'every listed creature with a baked spawn is event-only: it appears only while a world event runs');
    }
    if (tryBaked && navto !== null && await this.bakedWalk(navto, a, label, rec, leverPasses)) return;
    this.walkedSpawn = null; // the trip below is the server's route: no spawn is known to have been walked to
    const t0 = this.now();
    let reason: string | null = null;
    let detail = '';
    let navtoGuideDataReason: string | null = null;
    if (navto === null) { reason = 'nonavto'; detail = `no navto verb: ${a.fallback === undefined ? 'the travel has no fallback' : `the fallback ${describeAction(a.fallback)}`} has no navto twin`; }
    else {
      this.navtoWcid = null;
      const reply = await this.shReply(navto, label, NAVTO_REPLY_MS);
      if (reply !== null && reply.status === 'OK' && /^\d+$/.test(reply.kv.wcid ?? '')) this.navtoWcid = Number(reply.kv.wcid);
      this.note(rec, `shard ${navto} => ${reply === null ? 'no reply' : describeResult(reply)}`);
      if (reply === null) { reason = 'noreply'; detail = `no reply to ${navto}`; }
      else if (reply.status !== 'OK') {
        reason = reply.reason ?? reply.status.toLowerCase(); detail = describeResult(reply);
        if (reply.status === 'ERR' && reply.reason !== null && GUIDE_DATA_REASONS.has(reply.reason)) navtoGuideDataReason = reply.reason;
      }
    }
    let elapsedMs = 0;
    if (reason === null) {
      if (goal !== null) this.note(rec, `trip goal: the next action's own place, cell 0x${(goal.cell >>> 0).toString(16).toUpperCase().padStart(8, '0')} (the route's last walk goes there, not to the server's spot)`);
      const r = await this.fallibleAgentCall(() => goal !== null ? this.ports.agent.travel(a.timeoutMs, a.arriveIn, goal) : this.ports.agent.travel(a.timeoutMs, ...(a.arriveIn !== undefined ? [a.arriveIn] : [])));
      elapsedMs = ('elapsedMs' in r ? r.elapsedMs : undefined) ?? this.now() - t0;
      if (r.ok) {
        (rec.travel ??= []).push({ outcome: 'arrived', reason: null, fallbackUsed: false, elapsedMs });
        this.note(rec, `${describeAction(a)} => arrived: ${r.text.slice(0, 160)}`);
        return;
      }
      // The trip ended stuck at a door only a lever opens (strict, with the playbook's map): work it, then send the route again; not a failed travel.
      const stop = 'blocker' in r ? r.blocker : undefined;
      if (this.leverApplies(stop)) { await this.leverStop(stop!, label, rec, leverPasses); return this.doTravel(navto, a, label, rec, leverPasses, false, goal); }
      reason = 'reason' in r && r.reason !== undefined && r.reason !== null ? r.reason : 'error';
      detail = r.text.slice(0, 200);
    }
    const trace: TravelTrace = { outcome: 'failed', reason: reasonToken(reason), fallbackUsed: this.gate === null, elapsedMs: elapsedMs || this.now() - t0 };
    (rec.travel ??= []).push(trace);
    this.note(rec, `${describeAction(a)} => failed (${reason}): ${detail}`);
    // Strict: a refused navto whose reason is a guide-data one (`noplacement`: the server has no place for the target) is the GUIDE'S data, not a failed
    // walk, so it is not a `fallback:<why>` strict failure and no fallback runs (it would be a teleport past the same missing placement).
    if (this.gate !== null && navtoGuideDataReason !== null) throw new GuideFailure(label, 'guide-data', `${navto}: ${detail}`);
    await this.runFallback(a.fallback, label, rec, `travel failed (${reason})`, reasonToken(reason));
  }

  /** Walk to item `wcid` the way the plan did: `navto item` + travel (the plan's own travel action, for its budget) when the step travels, else the teleporting `goto item`. */
  private async walkToItem(wcid: number, via: TravelAction | null, label: string, rec: StepRecord): Promise<void> {
    const gotoItem: Action = { kind: 'shard', verb: `goto item ${wcid}` };
    if (via !== null) await this.doTravel(`navto item ${wcid}`, { kind: 'agent', op: 'travel', timeoutMs: via.timeoutMs, fallback: gotoItem }, label, rec);
    else await this.runPlain(gotoItem, label, rec);
  }

  /** `locate item <wcid>`: the reply (kind=live|generator|linked|plain ...), or a failure token (`locate:<reason>`) when it did not answer OK. */
  private async locate(wcid: number, label: string): Promise<{ kind: string; nostamp: boolean } | { fail: string }> {
    const r = await this.shReply(`locate item ${wcid}`, label);
    if (r === null) return { fail: 'locate:noreply' };
    if (r.status !== 'OK') return { fail: `locate:${r.reason ?? r.status.toLowerCase()}` };
    return { kind: r.kv.kind ?? 'unknown', nostamp: r.kv.nostamp === '1' };
  }

  /** Strict mode: `locate item` every STRICT_LOCATE_POLL_MS until the item reads `live` or STRICT_LOCATE_MS passes; returns the last reading. */
  private async waitForGround(wcid: number, label: string, first: { kind: string; nostamp: boolean }): Promise<{ kind: string; nostamp: boolean } | { fail: string }> {
    const t0 = this.now();
    let loc: { kind: string; nostamp: boolean } | { fail: string } = first;
    while ('kind' in loc && loc.kind !== 'live' && this.now() - t0 < STRICT_LOCATE_MS) {
      this.checkDeadline(label);
      await this.sleep(STRICT_LOCATE_POLL_MS);
      loc = await this.locate(wcid, label);
    }
    return loc;
  }

  /**
   * Pick up a ground item for real: locate it, respawn it once from its generator when it is a generator or linked item that is not on the ground, walk to it
   * again after a respawn, pick it up, and (stamp leaf) check the stamp it was to write appeared. Every failure, and a pickup that wrote no expected stamp,
   * runs the action's fallback and makes the step `wired`.
   */
  private async doPickUp(a: PickUpAction, via: TravelAction | null, label: string, rec: StepRecord): Promise<void> {
    const t0 = this.now();
    const wcid = a.target.wcid;
    let regen = false;
    const finish = async (outcome: PickupTrace['outcome'], reason: string | null, line: string): Promise<void> => {
      (rec.pickups ??= []).push({ outcome, reason: reason === null ? null : reasonToken(reason), fallbackUsed: outcome === 'fallback' && this.gate === null, regen, elapsedMs: this.now() - t0 });
      this.note(rec, `${describeAction(a)} => ${line}`);
      if (outcome === 'fallback') await this.runFallback(a.fallback, label, rec, `pickup of ${wcid} failed (${reason})`, reasonToken(reason ?? 'unknown'));
    };

    // A strict pickup (no fallback, no ifMissing check of its own, and no stamp to check: a stamp pickup still runs so `nostamp` is diagnosed) of an item the pack already holds is done: the ground item it would walk to is the one it carries, and a
    // second pickup of it fails with "can't be picked up" (Catacombs of the Forgotten return step, 2026-12-20). The planner no longer plans one; this is its safety net.
    if (a.fallback === undefined && a.ifMissing !== true && a.expectStamp === undefined && await this.itemHeld(label, wcid)) {
      (rec.pickups ??= []).push({ outcome: 'held', reason: null, fallbackUsed: false, regen: false, elapsedMs: this.now() - t0 });
      this.note(rec, `${describeAction(a)} => item ${wcid} is already held`);
      return;
    }

    let loc = await this.locate(wcid, label);
    if ('fail' in loc) return finish('fallback', loc.fail, `fallback: ${loc.fail}`);
    if (loc.kind !== 'live' && this.gate !== null) {
      // Strict: no respawn. Wait for the item to appear on the ground (a generator or the world puts it there), and fail `notpresent` when it never does.
      const seen = await this.waitForGround(wcid, label, loc);
      if ('fail' in seen) return finish('fallback', seen.fail, `fallback: ${seen.fail}`);
      if (seen.kind !== 'live') {
        (rec.pickups ??= []).push({ outcome: 'fallback', reason: 'notpresent', fallbackUsed: false, regen: false, elapsedMs: this.now() - t0 });
        this.note(rec, `${describeAction(a)} => ${wcid} never appeared on the ground (kind=${seen.kind}) within ${Math.round(STRICT_LOCATE_MS / 1000)} s`);
        if (!this.fallbackSteps.includes(label)) this.fallbackSteps.push(label);
        throw new GuideFailure(label, 'strict', `notpresent: item ${wcid} was not on the ground (kind=${seen.kind}) after ${Math.round(STRICT_LOCATE_MS / 1000)} s of waiting; strict mode never respawns it`);
      }
      loc = seen;
    } else if (loc.kind !== 'live') {
      if (loc.kind !== 'generator' && loc.kind !== 'linked') return finish('fallback', 'notpresent', `fallback: ${wcid} is not on the ground (kind=${loc.kind}) and no generator can respawn it`);
      regen = true;
      const rg = await this.shReply(`regen item ${wcid}`, label);
      this.note(rec, `shard regen item ${wcid} => ${rg === null ? 'no reply' : describeResult(rg)}`);
      if (rg === null || rg.status !== 'OK') { const why = `regen:${rg === null ? 'noreply' : rg.reason ?? rg.status.toLowerCase()}`; return finish('fallback', why, `fallback: ${why}`); }
      loc = await this.locate(wcid, label);
      if ('fail' in loc) return finish('fallback', loc.fail, `fallback: ${loc.fail}`);
      if (loc.kind !== 'live') return finish('fallback', 'notpresent', `fallback: ${wcid} is still not on the ground after the respawn (kind=${loc.kind})`);
      // The respawn put it by its generator: walk there, as the plan walked to the item.
      await this.walkToItem(wcid, via, label, rec);
    }

    const name = this.nameOf(a.target, false);
    const before = await this.stamps();
    const r = await this.fallibleAgentCall(() => this.ports.agent.pickUp(name));
    const after = before === null ? null : await this.stamps();
    const diff = before !== null && after !== null ? diffStamps(before, after) : [];
    if (before !== null && after !== null) rec.stampDiff = mergeDiffs(rec.stampDiff, diff);
    if (!r.ok) return finish('fallback', 'pickup', `fallback: pick up ${name}: ${r.text.slice(0, 160)}`);
    if (a.expectStamp !== undefined) {
      const want = a.expectStamp.toLowerCase();
      if (!diff.some((d) => d.name.toLowerCase() === want && d.to !== null)) {
        const why = `nostamp:${a.expectStamp}`;
        return finish('fallback', why, `fallback: picked up ${name} but stamp ${a.expectStamp} did not appear${loc.nostamp ? ' (the server said nostamp=1: a pickup of this item does not stamp)' : ''}${before === null || after === null ? ' (no stamp snapshot to compare)' : ''}`);
      }
    }
    return finish('real', null, `picked up ${name}: ${r.text.slice(0, 160)}`);
  }

  /**
   * `takeFrom`: the body stands at a chest the playbook says holds the item (the plan's `navto npc` walked there). Find the chest beside the body by its name, open it and take the
   * item out through the agent's loot, asked to unlock a locked chest first (`unlock: true`: a key in the pack, then a lockpick) and says what was missing when neither opens it; then read the shard
   * for the item. Never a respawn and never a fallback: the failure token starts the message (`nocontainer`, `locked`, `notaken`, `nostamp:<name>`), class strict.
   */
  private async runTakeFrom(a: Extract<Action, { kind: 'takeFrom' }>, label: string, rec: StepRecord): Promise<void> {
    const t0 = this.now();
    const wcid = a.item.wcid;
    const ag = this.ports.agent;
    const done = (outcome: PickupTrace['outcome'], reason: string | null, line: string): void => {
      (rec.pickups ??= []).push({ outcome, reason: reason === null ? null : reasonToken(reason), fallbackUsed: false, regen: false, elapsedMs: this.now() - t0 });
      this.note(rec, `${describeAction(a)} => ${line}`);
    };
    const fail = (token: string, why: string): never => {
      done('fallback', token, `${token}: ${why}`);
      if (!this.fallbackSteps.includes(label)) this.fallbackSteps.push(label);
      throw new GuideFailure(label, 'strict', `${token}: ${why}; strict mode takes the item from the container for real and never conjures it`);
    };
    if (await this.itemHeld(label, wcid)) { done('held', null, `item ${wcid} is already held`); return; }
    const chest = this.weenieNameOf(a.container.wcid, false, label, 'container');
    const item = this.weenieNameOf(wcid, false, label, 'item');
    if (ag.containersNear === undefined) return fail('nocontainer', 'this agent port cannot list the containers beside the body');
    let guid: number | null = null;
    for (const end = this.now() + TAKE_FIND_MS; ;) {
      this.checkDeadline(label);
      let list: Awaited<ReturnType<NonNullable<AgentPort['containersNear']>>> = [];
      try { list = await ag.containersNear(); } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (DAEMON_LOSS.test(msg)) throw new AbortBatch('env', `lost the agent daemon or page: ${msg.slice(0, 200)}`);
      }
      // The nearest chest of that name within reach: another chest of the same name further off is not the one the walk went to.
      guid = list.filter((c) => sameName(c.name, chest) && c.dist <= TAKE_CHEST_WITHIN_M).sort((x, y) => x.dist - y.dist)[0]?.guid ?? null;
      if (guid !== null || this.now() >= end) break;
      await this.sleep(TAKE_FIND_POLL_MS);
    }
    if (guid === null) return fail('nocontainer', `no "${chest}" (the container ${a.container.wcid}) within ${TAKE_CHEST_WITHIN_M} m of the body after ${Math.round(TAKE_FIND_MS / 1000)} s`);
    const lock = a.lock === undefined ? '' : ` (the playbook: ${a.lock.locked ? 'locked' : 'unlocked'}${a.lock.resistLockpick !== undefined ? `, picks at ${a.lock.resistLockpick}` : ''}${a.lock.keys !== undefined ? `, keys ${a.lock.keys.join('/')}` : ''})`;
    const before = await this.stamps();
    let last = '';
    for (let i = 0; i < TAKE_ATTEMPTS; i++) {
      this.checkDeadline(label);
      const r = await this.agentCall(() => ag.loot(guid!, itemMatch(item), { unlock: true }).then((x) => ({ ...x, text: x.message ?? '' })));
      last = r.text;
      this.note(rec, `loot #${(guid >>> 0).toString(16)} for ${item} => ${r.ok ? `took ${r.taken?.length ?? 0}` : `failed: ${r.text.slice(0, 160)}`}`);
      if (!r.ok && r.locked === true) return fail('locked', `${chest} #${(guid >>> 0).toString(16)} stays shut${lock}: ${r.text.slice(0, 300)}`);
      if (await this.itemHeld(label, wcid)) {
        const after = before === null ? null : await this.stamps();
        const diff = before !== null && after !== null ? diffStamps(before, after) : [];
        if (before !== null && after !== null) rec.stampDiff = mergeDiffs(rec.stampDiff, diff);
        if (a.expectStamp !== undefined && !diff.some((d) => d.name.toLowerCase() === a.expectStamp!.toLowerCase() && d.to !== null)) {
          return fail(`nostamp:${a.expectStamp}`, `took ${item} out of ${chest} but stamp ${a.expectStamp} did not appear`);
        }
        done('real', null, `took ${item} out of ${chest} #${(guid >>> 0).toString(16)}: ${r.text.slice(0, 160)}`);
        return;
      }
      if (i + 1 < TAKE_ATTEMPTS) await this.sleep(2000);
    }
    return fail('notaken', `${item} is not in the pack after opening ${chest} #${(guid >>> 0).toString(16)}${lock}; the last loot said: ${last.slice(0, 200)}`);
  }

  /**
   * `buy`: the body stands at the seller (the plan's `navto npc` walked there). Open its shop, read the price and the money it takes from the window, buy ONE through the
   * page's own buy and read the shard for the item: the pack decides, not the reply. Never a second buy, never a give. Failure tokens: `currency`, `notsold` and `ambiguous` are
   * missing data (`data-gap`); `nomoney`, `notbought`, `buytimeout` and `noshop` are strict step failures, with the shop's own words where it said any.
   */
  private async runBuy(a: BuyAction, label: string, rec: StepRecord): Promise<void> {
    const t0 = this.now();
    const wcid = a.item.wcid;
    const ag = this.ports.agent;
    if (await this.itemHeld(label, wcid)) { this.note(rec, `${describeAction(a)} => item ${wcid} is already held`); return; }
    const seller = this.pickedTarget(a, label, rec);
    const item = this.weenieNameOf(wcid, false, label, 'item');
    const who = this.weenieNameOf(seller.wcid, true, label, 'seller');
    const what = `"${item}" (${wcid})`;
    const from = `"${who}" (${seller.wcid})`;
    const fail = (token: string, why: string): never => {
      this.note(rec, `${describeAction(a)} => ${token}: ${why}`);
      if (token === 'currency' || token === 'notsold' || token === 'ambiguous') throw new GuideFailure(label, 'data-gap', `${token}: ${why}`, 'data-gap');
      throw new GuideFailure(label, 'strict', `${token}: ${why}; strict mode buys the item for real and never gives it`);
    };
    const inTime = (): void => {
      this.checkDeadline(label);
      if (this.now() - t0 > BUY_BUDGET_S * 1000) fail('buytimeout', `buying ${what} from ${from} passed its ${BUY_BUDGET_S} s limit`);
    };
    if (ag.openShop === undefined || ag.buy === undefined) return fail('noshop', 'this agent port cannot open a shop and buy');
    const seen: { open?: { shop: ShopView; purse?: number } } = {};
    await this.reach(label, who, `open the shop of ${who}`, async (ref) => {
      const r = await ag.openShop!(ref);
      if (r.ok && r.shop !== undefined) seen.open = { shop: r.shop, ...(r.purse !== undefined ? { purse: r.purse } : {}) };
      return { ok: r.ok && r.shop !== undefined, text: r.text };
    }, this.aimer(seller, who, rec, 'shop'));
    inTime();
    if (seen.open === undefined) return fail('noshop', `no shop window of ${from} was read`);
    const { shop, purse } = seen.open;
    if (shop.currency !== '' && !/^pyreals?$/i.test(shop.currency)) return fail('currency', `${from} trades in ${shop.currency}, not pyreals, so ${what} cannot be bought: the runner gives no other money`);
    const rows = shop.items.filter((i) => sameName(i.name, item));
    const row = rows[0];
    if (row === undefined) {
      return fail('notsold', `${from} does not sell ${what}: the playbook lists it in that shop, and its shop lists ${shop.items.length}: ${shop.items.slice(0, 12).map((i) => i.name).join(', ')}${shop.items.length > 12 ? ', ...' : ''}`);
    }
    // The window says nothing that tells same-named rows apart (no wcid; the playbook has only the name), so none is paid for on a guess.
    if (rows.length > 1) return fail('ambiguous', `${from} lists ${rows.length} rows named "${item}" and the window does not say which is ${what} (prices ${rows.map((i) => i.price).join(', ')})`);
    if (purse !== undefined && row.price > purse) return fail('nomoney', `${what} costs ${row.price} pyreals at ${from} and the purse holds ${purse}`);
    const r = await this.fallibleAgentCall(() => ag.buy!(`#${(row.guid >>> 0).toString(16)}`, 1, `#${(shop.guid >>> 0).toString(16)}`));
    // A settled reply gets a short look; an unanswered one is watched to this buy's own limit. Never a second buy.
    const soon = this.now() + BUY_CONFIRM_MS;
    const end = r.ok || BUY_SETTLED.test(r.text) ? soon : Math.max(soon, t0 + BUY_BUDGET_S * 1000);
    for (;;) {
      if (await this.itemHeld(label, wcid)) break;
      if (this.now() >= end) return fail('notbought', `${what} is not in the pack after one buy from ${from} at ${row.price} pyreals; the shop said: ${r.text.slice(0, 300)}`);
      await this.sleep(this.now() < soon ? BUY_CONFIRM_POLL_MS : BUY_WATCH_POLL_MS);
    }
    this.note(rec, `${describeAction(a)} => bought ${what} from ${from} for ${row.price} pyreals (purse before: ${purse ?? 'unknown'})`);
  }

  /** A `topUp` give: give only what the pack is short of `n` of the coin, in the pieces the server takes, and remember how much was given. */
  private async topUp(verb: string, label: string, rec: StepRecord | null): Promise<void> {
    const [, wcid, n] = verb.split(' ');
    const held = await this.shardCall(label, 'assert', ['item', wcid, `>=${n}`]);
    if (held.status === 'PASS') { if (rec !== null) this.note(rec, `shard ${verb} => skipped (the purse already holds that much)`); return; }
    const bad = this.notAnswer(label, `assert item ${wcid} >=${n}`, held);
    if (bad !== null) throw bad;
    for (let short = Number(n) - Number(held.kv.have ?? 0); short > 0; short -= MAX_GIVE_UNITS) {
      const k = Math.min(MAX_GIVE_UNITS, short);
      const r = await this.sh(`give ${wcid} ${k}`, label);
      this.purseGiven += k;
      if (rec !== null) this.note(rec, `shard give ${wcid} ${k} => ${describeResult(r)}`);
    }
    const after = await this.shardCall(label, 'assert', ['item', wcid, `>=${n}`]);
    if (after.status !== 'PASS') throw this.notAnswer(label, `assert item ${wcid} >=${n}`, after) ?? new GuideFailure(label, 'setup', `purse: still short of ${n} of ${wcid} after the gives: ${describeResult(after)}`);
  }

  /** `navto item W` / `goto item W` shard actions, and a travel whose fallback is `goto item W`: the walk a pickup of W is preceded by. */
  private static walksToItem(a: Action, wcid: number): boolean {
    const verb = (v: string): boolean => v === `navto item ${wcid}` || v === `goto item ${wcid}`;
    if (a.kind === 'shard') return verb(a.verb);
    return isTravel(a) && a.fallback?.kind === 'shard' && verb(a.fallback.verb);
  }

  /** For each `pickUp` with ifMissing: the index where its walk group starts, mapped to the pickUp's index. */
  private heldChecks(step: PlannedStep): Map<number, number> {
    const out = new Map<number, number>();
    step.actions.forEach((a, p) => {
      if (!isPickUp(a) || a.ifMissing !== true) return;
      let s = p;
      while (s > 0 && Attempt.walksToItem(step.actions[s - 1], a.target.wcid)) s--;
      out.set(s, p);
    });
    return out;
  }

  /** At the start of a pickup's walk group: when the item is already carried, the whole group (walk and pickup) is skipped. */
  private async skipIfHeld(step: PlannedStep, rec: StepRecord, from: number, pick: number): Promise<boolean> {
    const a = step.actions[pick] as PickUpAction;
    const held = await this.shardCall(step.id, 'assert', ['item', String(a.target.wcid), '>=1']);
    if (held.status !== 'PASS') return false;
    for (let k = from; k <= pick; k++) this.note(rec, `${describeAction(step.actions[k])} => skipped (already held)`);
    (rec.pickups ??= []).push({ outcome: 'held', reason: null, fallbackUsed: false, regen: false, elapsedMs: 0 });
    return true;
  }

  // ---------------------------------------------------------------------------------------------------------------------------------- steps

  private async runActions(step: PlannedStep, rec: StepRecord): Promise<void> {
    let reteleported = false;
    const heldAt = this.heldChecks(step);
    for (let i = 0; i < step.actions.length; i++) {
      const a = step.actions[i];
      this.checkDeadline(step.id);
      await this.sweepPopups(step.id, rec); // what the previous action opened
      const pick = heldAt.get(i);
      if (pick !== undefined) {
        heldAt.delete(i);
        if (await this.skipIfHeld(step, rec, i, pick)) { i = pick; continue; }
      }
      if (a.kind === 'wait') { this.note(rec, describeAction(a)); await this.sleep(a.ms); continue; }
      if (a.kind === 'shard') {
        // A `navto` the plan put right before a `travel` is that travel's first half: its ERR is a travel failure (the fallback runs), not a step failure.
        const nx = step.actions[i + 1];
        if (a.verb.startsWith('navto ') && nx !== undefined && isTravel(nx)) { await this.doTravel(a.verb, nx, step.id, rec, undefined, true, await this.nextTargetGoal(step, i, a.verb, nx)); i++; continue; }
        await this.runShard(a, step.id, rec);
        continue;
      }
      if (a.kind === 'fight' || a.kind === 'fightLoot') { await this.runFight(a, step.id, rec); continue; }
      if (a.kind === 'takeFrom') { await this.runTakeFrom(a, step.id, rec); continue; }
      try {
        if (isTravel(a)) await this.doTravel(navtoOf(a.fallback), a, step.id, rec);
        else if (isPickUp(a)) await this.doPickUp(a, step.actions.slice(0, i).filter(isTravel).reverse().find((b) => Attempt.walksToItem(b, a.target.wcid)) ?? null, step.id, rec);
        else if (a.kind === 'buy') await this.runBuy(a, step.id, rec);
        else await this.runAgent(a, step.id, rec);
      } catch (e) {
        if (!(e instanceof StuckWalking)) throw e;
        // Strict: no re-teleport. A walk that cannot reach its target is the finding.
        if (this.gate !== null) throw new GuideFailure(step.id, 'strict', `fallback:stuckwalk: ${e.message}; strict mode does not re-teleport`);
        // Stuck: put the character back with the step's own goto (or the goto a travel carries as its fallback) and try the agent action once more.
        let g: ShardAction | null = null;
        let viaTravelFallback = false;
        for (let j = i - 1; j >= 0 && g === null; j--) {
          const b = step.actions[j];
          if (isGotoShard(b)) g = b;
          else if (isTravel(b) && b.fallback !== undefined && isGotoShard(b.fallback)) { g = b.fallback; viaTravelFallback = true; }
        }
        if (reteleported || g === null) throw new GuideFailure(step.id, 'runner', `stuck walking${reteleported ? ' again after a re-teleport' : ' and the step has no goto to retry from'}: ${e.message}`);
        reteleported = true;
        this.log(`step ${step.id}: stuck walking, re-teleporting with "${g.verb}"`);
        this.note(rec, `stuck walking: re-teleport`);
        // The goto of a travel is a Phase 1 shortcut: using it makes the step `wired` (a plain step goto is the step's own action and does not).
        if (viaTravelFallback && !this.fallbackSteps.includes(step.id)) this.fallbackSteps.push(step.id);
        await this.runShard(g, step.id, rec);
        await this.sleep(2000);
        i--; // the same agent action again
      }
    }
    await this.sweepPopups(step.id, rec); // what the last action opened
  }

  // ------------------------------------------------------------------------------------------------------------------------- strict fight and loot

  /** Wield or wear the kit (agent actions, so the strict gate allows them): Auto Fight uses what is in the main hand when it starts. A refusal is a setup failure. */
  private async equipKit(rec: StepRecord): Promise<void> {
    // Refused is the server's word on the weapon. Anything else (no answer yet, the last wield still out) is asked once more, and never a reason for the fallback weapon.
    const isRefusal = (text: string): boolean => EQUIP_REFUSED.test(text) && !EQUIP_BUSY.test(text);
    const wear = async (items: readonly KitItem[]): Promise<{ why: string; refused: boolean } | null> => {
      for (const k of items) {
        const name = this.names.get(String(k.wcid)) ?? k.name;
        const ask = async (): Promise<{ ok: boolean; text: string }> => {
          const r = await this.agentCall(() => this.ports.agent.equip(name, k.slot));
          this.note(rec, `equip ${name}${k.slot !== undefined ? ` (${k.slot})` : ''} => ${r.ok ? 'ok' : 'failed'}: ${r.text.slice(0, 160)}`);
          return r;
        };
        let r = await ask();
        if (!r.ok && !isRefusal(r.text)) { await this.sleep(EQUIP_RETRY_WAIT_MS); r = await ask(); }
        if (!r.ok) return { why: `equip ${name}: ${r.text.slice(0, 300)}`, refused: isRefusal(r.text) };
      }
      return null;
    };
    let failed = await wear(this.o.kitEquip ?? []);
    if (failed?.refused && this.o.kitFallback !== undefined) {
      this.note(rec, `the kit weapon was refused (${failed.why.slice(0, 160)}): equipping the fallback weapon`);
      this.log(`WARNING: ${failed.why.slice(0, 200)}; equipping the fallback weapon`);
      failed = await wear(this.o.kitFallback);
    }
    if (failed !== null) throw new GuideFailure('setup', 'setup', failed.why);
  }

  private weenieNameOf(wcid: number, preferServer: boolean, label: string, what: string): string {
    const server = this.names.get(String(wcid)) ?? null;
    const book = this.o.weenieName?.(wcid) ?? null;
    const name = preferServer ? server ?? book : book ?? server;
    if (name === null || name.trim() === '') throw new GuideFailure(label, 'guide-data', `no name for the ${what} ${wcid}: the playbook weenies have none and the server reported none`);
    return name;
  }

  /** Auto Fight through the agent port. A reply that is a lost daemon aborts the batch, like every other agent call. */
  private autoplayCall(o: { attack: boolean; nav: boolean; questTarget?: Array<string | number> }): Promise<{ ok: boolean; text: string; stopReason?: string; targetDied?: number; blows?: number; message?: string }> {
    return this.agentCall(async () => { const r = await this.ports.agent.autoplay(o); return { ...r, text: r.message ?? '' }; });
  }

  /** Hold or carry on the Auto Fight run (the page's `hold`), through the same daemon-loss rule as every agent call. Only called when the port has `hold`. */
  private holdCall(mode: 'pause' | 'resume'): Promise<{ ok: boolean; text: string; held?: boolean; unsupported?: boolean; stopReason?: string; targetDied?: number; blows?: number; message?: string }> {
    return this.agentCall(async () => { const r = await this.ports.agent.hold!(mode); return { ...r, text: r.message ?? '' }; });
  }

  /**
   * Auto Fight off, whatever happened. A reply with `ok: false` (the page could not stop it) and a throw are both logged and tried once more after FIGHT_OFF_RETRY_MS;
   * it never throws over the failure that brought us here, and a still-failing off is logged loudly (Auto Fight may be running on).
   */
  private async autoplayOff(label: string): Promise<void> {
    for (let i = 1; i <= 2; i++) {
      try {
        const r = await this.ports.agent.autoplay({ attack: false, nav: false });
        if (r.ok) return;
        this.log(`step ${label}: Auto Fight off was refused (try ${i}): ${(r.message ?? '').slice(0, 200)}`);
      } catch (e) { this.log(`step ${label}: could not turn Auto Fight off (try ${i}): ${e instanceof Error ? e.message : String(e)}`); }
      if (i === 1) await this.sleep(FIGHT_OFF_RETRY_MS);
    }
    this.log(`step ${label}: AUTO FIGHT MAY STILL BE RUNNING: both attempts to turn it off failed`);
  }

  /** A stop reason Auto Fight gave (or a refused start) as the guide failure it is: `died` is content, `no-weapon` setup, anything else the runner's. */
  private autoFightFailure(label: string, r: { stopReason?: string; message?: string }, doing: string): GuideFailure {
    const why = (r.message ?? '').slice(0, 200);
    if (r.stopReason === 'died') return new GuideFailure(label, 'content', `died: the character died ${doing}${why ? ` (${why})` : ''}`);
    if (r.stopReason === 'no-weapon') return new GuideFailure(label, 'setup', `no-weapon: Auto Fight has no weapon to fight with ${doing}; the kit did not give or equip one the character is trained in${why ? ` (${why})` : ''}`);
    return new GuideFailure(label, 'runner', `autofight-${r.stopReason ?? 'refused'}: Auto Fight stopped ${doing}${why ? `: ${why}` : ''}`);
  }

  /** Run `fn` with the strict gate open for a creature-drop grant (a plain run has no gate: nothing to open). */
  private withGrant<T>(wcid: number, fn: () => Promise<T>): Promise<T> { return this.gate === null ? fn() : this.gate.grantDrop(wcid, fn); }

  /** How many of `wcid` the pack holds, by the shard. */
  private async packCount(label: string, wcid: number): Promise<number> {
    const r = await this.shardCall(label, 'assert', ['item', String(wcid), '>=1']);
    if (r.status !== 'PASS') {
      const unanswered = this.notAnswer(label, `assert item ${wcid} >=1`, r);
      if (unanswered) throw unanswered;
    }
    return Number(r.kv.have ?? (r.status === 'PASS' ? 1 : 0));
  }

  /**
   * Have an NPC hand an item over by using it, and check the pack: nothing is used when the item is already there, the NPC is used a second time when nothing came
   * (it was busy), and nothing is ever given by the shard. A `question` is answered Yes through the page's own dialog policy, by a rule for that text alone, set for
   * this use and taken back after the one answer. Every other window the use raises fails the step with its words.
   */
  private async talkFor(talk: Talk, use: () => Promise<string>, name: string, label: string, rec: StepRecord): Promise<string> {
    if ((await this.packCount(label, talk.item)) >= 1) return `item ${talk.item} is already held`;
    const what = `used "${name}" for item ${talk.item}`;
    const fail = (token: string, why: string): never => {
      this.note(rec, `${what} => ${token}: ${why}`);
      throw new GuideFailure(label, 'strict', `${token}: ${why}; strict mode gets the item from the NPC and never gives it`);
    };
    const popups = this.ports.popups;
    const base = this.o.dialogRules ?? [];
    const rule: DialogRule | null = talk.question === undefined ? null : { text: questionRegex(talk.question), button: 'Yes' };
    if (rule !== null && popups === undefined) return fail('popup', `${what}: the NPC asks a question and this run has no dialog policy to answer it`);
    await this.sweepPopups(label, rec); // what was open before this use is not its doing
    let answered = false;
    let said = '';
    const check = async (): Promise<string | null> => {
      if (popups === undefined) return null;
      const seen = await popups.sweep();
      this.recordDialogs(rec, seen.answered);
      for (const d of seen.answered) {
        if (d.why === 'close') continue;
        if (rule !== null && !answered && d.why === 'rule' && d.button.toLowerCase() === 'yes' && new RegExp(rule.text, 'i').test(d.text)) {
          answered = true;
          await popups.setPolicy([...base]); // Yes is given once
          continue;
        }
        fail('popup', `${what}: a popup appeared (answered ${d.button}): ${d.text.replace(/\s+/g, ' ').slice(0, 300)}`);
      }
      return seen.modal;
    };
    try {
      if (rule !== null) await popups!.setPolicy([rule, ...base]);
      for (let attempt = 0; attempt < TALK_ATTEMPTS && !answered; attempt++) {
        this.checkDeadline(label);
        said = await use();
        for (const end = this.now() + TALK_CONFIRM_MS; ;) {
          const modal = await check();
          if ((await this.packCount(label, talk.item)) >= 1) return `item ${talk.item} is in the pack${answered ? ', answered Yes' : ''}`;
          if (this.now() >= end) {
            if (modal !== null) fail('popup', `${what}: a ${modal} window the runner cannot answer`);
            break;
          }
          await this.sleep(TALK_POLL_MS);
        }
      }
    } finally {
      if (rule !== null) await popups!.setPolicy([...base]);
    }
    return fail('notgiven', `${what}: the item is not in the pack${answered ? ' after answering Yes' : ''}; chat said: ${said.replace(/\s+/g, ' ').slice(0, 300) || 'nothing'}`);
  }

  /**
   * `useOn`: use one pack item on another and read the shard for the result: the pack decides, not the reply. The body is put in peace stance first (ACE
   * RecipeManager refuses a craft in combat stance). One retry when nothing arrived and both parts are still held. A popup is a failure carrying its text: the
   * runner presses nothing for it (the page's own dialog policy declines a question). Failure tokens `popup`, `notcombined` (strict step failures).
   */
  private async runUseOn(a: Extract<Action, { kind: 'agent' }>, label: string, rec: StepRecord): Promise<void> {
    if (a.op === 'travel' || a.item === undefined || a.result === undefined) throw new GuideFailure(label, 'runner', `${describeAction(a)}: a useOn needs the item used and the result`);
    const ag = this.ports.agent;
    const want = a.need ?? 1;
    const result = a.result.wcid;
    if ((await this.packCount(label, result)) >= want) { this.note(rec, `${describeAction(a)} => item ${result} is already held`); return; }
    const used = this.weenieNameOf(a.item.wcid, false, label, 'item');
    const on = this.weenieNameOf(a.target.wcid, false, label, 'item');
    const parts = `used "${used}" (${a.item.wcid}) on "${on}" (${a.target.wcid})`;
    const fail = (token: string, why: string): never => {
      this.note(rec, `${describeAction(a)} => ${token}: ${why}`);
      throw new GuideFailure(label, 'strict', `${token}: ${why}; strict mode makes the item for real and never gives it`);
    };
    if (ag.useOn === undefined) return fail('notcombined', `${parts}: this agent port cannot use one item on another`);
    if (ag.peace !== undefined) await this.agentCall(() => ag.peace!());
    let said = '';
    for (let attempt = 0; attempt < USE_ON_ATTEMPTS; attempt++) {
      this.checkDeadline(label);
      const before = await this.packCount(label, result);
      // The result can land between the last look and this one: a use now would spend a second set of parts.
      if (before >= want) { this.note(rec, `${describeAction(a)} => ${parts}: ${before} in the pack`); return; }
      const r = await this.fallibleAgentCall(() => ag.useOn!(used, on));
      said = r.text;
      await this.failOnPopup(rec, parts, said, fail);
      for (const end = this.now() + USE_ON_CONFIRM_MS; ;) {
        const have = await this.packCount(label, result);
        if (have >= want) { this.note(rec, `${describeAction(a)} => ${parts}: ${have} in the pack`); return; }
        // Fewer than wanted arrived: a second use would need a second set of parts.
        if (have > before) return fail('notcombined', `${parts}: the pack holds ${have} of item ${result}, ${want} wanted`);
        if (this.now() >= end) break;
        await this.sleep(USE_ON_POLL_MS);
      }
      await this.failOnPopup(rec, parts, said, fail);
      if (attempt + 1 < USE_ON_ATTEMPTS && !((await this.packCount(label, a.item.wcid)) >= 1 && (await this.packCount(label, a.target.wcid)) >= 1)) break;
    }
    return fail('notcombined', `${parts}: item ${result} is not in the pack; chat said: ${said.replace(/\s+/g, ' ').slice(0, 300) || 'nothing'}`);
  }

  /** A window the use raised (a question, a message): read it, record it, and fail with its words. */
  private async failOnPopup(rec: StepRecord, parts: string, said: string, fail: (token: string, why: string) => never): Promise<void> {
    const popups = this.ports.popups;
    if (popups === undefined) return;
    const seen = await popups.sweep();
    this.recordDialogs(rec, seen.answered);
    const text = seen.answered.map((x) => x.text.replace(/\s+/g, ' ')).join(' | ') || (seen.modal === null ? '' : `a ${seen.modal} window`);
    if (text !== '') fail('popup', `${parts}: a popup appeared: ${text.slice(0, 300)}; chat said: ${said.replace(/\s+/g, ' ').slice(0, 200) || 'nothing'}`);
  }

  private async itemHeld(label: string, wcid: number): Promise<boolean> {
    const r = await this.shardCall(label, 'assert', ['item', String(wcid), '>=1']);
    if (r.status === 'PASS') return true;
    const unanswered = this.notAnswer(label, `assert item ${wcid} >=1`, r);
    if (unanswered) throw unanswered;
    return false;
  }

  /**
   * `fight` (kill `count` of a creature) and `fightLoot` (kill it until its corpse gives the item, at most `cap` kills): Auto Fight, the player feature, does the
   * fighting. Attack only, aimed by `questTarget`; nothing engaged for FIGHT_ENGAGE_MS escalates to Attack plus Nav, and nothing for FIGHT_ESCALATED_ENGAGE_MS more
   * is `nodropper`. A creature that stands there but that Auto Fight's engage rule refuses (no line of fire, out of range) is walked to by the runner itself (`walkIn`, at most
   * FIGHT_WALKIN_MAX times), since Auto Fight neither fights it nor walks toward it. A kill is new remains of the creature (the client names them "Corpse of <name>" or "Treasure of <name>") or Auto Fight's own count of target deaths. For the loot, Auto Fight
   * is paused, the corpse looted with the item's exact name, `assert item <wcid> >=1` read, and Auto Fight resumed when the item is not held. Auto Fight is
   * turned off in a `finally` on every way out.
   */
  private async runFight(a: Extract<Action, { kind: 'fight' | 'fightLoot' }>, label: string, rec: StepRecord): Promise<void> {
    let creatureWcid = a.creature;
    let cap = a.kind === 'fightLoot' ? a.cap : 0;
    // The drop chance of the creature that is actually fought, only for a probabilistic drop (planner `rolledChance`); undefined means no grant, ever.
    let dropChance: number | undefined = a.kind === 'fightLoot' ? a.chance : undefined;
    if (a.kind === 'fightLoot' && a.candidates !== undefined) {
      // Several corpse droppers: the plan's `navto npc W1,W2,..` let the server pick the closest by route, and its reply said which. No guess when it did not.
      const picked = this.navtoWcid;
      if (picked === null) throw new GuideFailure(label, 'runner', `navto-no-wcid: ${describeAction(a)} needs the navto reply's wcid= to know which creature to fight, and the reply had none (the server accepted the list but did not name a pick); not guessing. A server without the list verb answers ERR badargs instead, which fails as fallback:badargs`);
      const hit = a.candidates.find((c) => c.creature === picked);
      if (hit === undefined) throw new GuideFailure(label, 'runner', `navto-wcid-unlisted: the navto reply named wcid=${picked}, which is not one of ${a.candidates.map((c) => c.creature).join(', ')}`);
      creatureWcid = hit.creature;
      cap = hit.cap;
      dropChance = hit.chance;
      this.note(rec, `${describeAction(a)} => the server's navto picked ${creatureWcid} (cap ${cap})`);
    }
    const creature = this.weenieNameOf(creatureWcid, false, label, 'creature');
    const loot = a.kind === 'fightLoot' ? { wcid: a.item, name: this.weenieNameOf(a.item, true, label, 'item'), cap } : null;
    const want = a.kind === 'fight' ? a.count : Number.POSITIVE_INFINITY;
    const ag = this.ports.agent;
    if (loot !== null && await this.itemHeld(label, loot.wcid)) { this.note(rec, `${describeAction(a)} => skipped (already held)`); return; }

    const tally = new KillTally();
    // Corpses already there are not this fight's kills, so the baseline must be a real read: a page still loading after the setup teleport answers null. Retry for
    // FIGHT_SCENE_WAIT_MS, then fail rather than start blind (every old corpse would count as a kill).
    let first = await this.scene();
    for (const t0 = this.now(); first === null && this.now() - t0 < FIGHT_SCENE_WAIT_MS;) { this.checkDeadline(label); await this.sleep(FIGHT_POLL_MS); first = await this.scene(); }
    if (first === null) throw new GuideFailure(label, 'runner', `fight-no-scene: the page gave no scene (not in the world?) for ${FIGHT_SCENE_WAIT_MS / 1000} s before the fight`);
    // Every corpse of the creature already there is ignored as a kill of THIS action; the ones this attempt made itself and has not looted are looted below (fightLoot only).
    const there = first.corpses.filter((c) => isRemainsOf(c.name, creature)).map((c) => c.guid);
    // What this step's own walks killed of this creature is this fight's: the kill counts, and its corpse is one to loot, not one that was "already there".
    // Only a kill whose corpse is listed here is taken now; any other is counted by the loop below, once, if its corpse comes into view.
    const walked = this.walkKills.filter((k) => isWalkKillOf(k, { wcid: creatureWcid, name: creature }));
    this.walkKills = this.walkKills.filter((k) => !walked.includes(k));
    const mine = walked.flatMap((k) => (k.corpse !== undefined && there.includes(k.corpse) ? [k.corpse] : []));
    tally.ignore(there);
    tally.hand(mine.length);
    for (const g of mine) this.ownCorpses.set(g, { looted: false });
    if (mine.length > 0) this.note(rec, `${describeAction(a)} => ${mine.length} ${creature} killed by this step's own walk(s) counted`);
    if (loot === null && tally.kills >= want) { this.note(rec, `${describeAction(a)} => ${tally.kills} kill(s)`); return; }
    const ownUnlooted = loot === null ? [] : there.filter((g) => this.ownCorpses.get(g)?.looted === false);
    const progress = new FightProgress(this.now());
    let seenKills = 0;
    let nav = false;
    let escalated = false;
    // What Auto Fight is aimed at: the quest creature, or (while the body is held off it) the blocker being cleared. Every call that starts or re-asks the run uses it,
    // so the 10 s status call and a resume after a loot never put the aim back on the target mid-clearing.
    let aim: string | number = creatureWcid;
    const opts = (): { attack: boolean; nav: boolean; questTarget: Array<string | number> } => ({ attack: true, nav, questTarget: [aim] });
    // Auto Fight's count of blows landed since its run began, fed to the fight's no-progress clock and, while a blocker is being fought, to that blocker's.
    let blowsNow: number | undefined;
    let clock: BlockerClock | null = null;
    const noteBlows = (n: number | undefined): void => {
      if (typeof n === 'number') blowsNow = n;
      progress.blows(this.now(), n);
      clock?.blows(this.now(), n);
    };
    const start = async (doing: string): Promise<void> => {
      const r = await this.autoplayCall(opts());
      tally.reading(r.targetDied);
      noteBlows(r.blows);
      if (!r.ok) throw this.autoFightFailure(label, r, doing);
    };
    // The loot holds the run (page `hold`) and carries on from it: the controller keeps its loadout, weapon pick and quest rule, so no start gathers them again (the full
    // stop and start cost about 6 s per kill, strict run 2026-12-18 D6). A port without `hold`, or a page that says it cannot hold (`unsupported`), is never asked again.
    // Any other refusal (no run going, a start in flight) takes the full stop and start for THIS loot only: the next loot asks again, since the start re-arms the hold.
    let holdOk = this.ports.agent.hold !== undefined;
    let runHeld = false;
    // A refused hold that names why the run is gone ends the step like a death: the character left the world or the engine faulted, and a start would hide it.
    const holdStopped = (h: { stopReason?: string; message?: string }): void => { if (h.stopReason !== undefined && HOLD_FATAL_STOPS.has(h.stopReason)) throw this.autoFightFailure(label, h, 'while fighting'); };
    const pause = async (): Promise<void> => {
      if (holdOk) {
        const h = await this.holdCall('pause');
        holdStopped(h);
        if (h.ok && h.held === true) { runHeld = true; tally.reading(h.targetDied); noteBlows(h.blows); return; }
        // An older page does not know `hold`: it answers the call as a plain on/off (ok, no `held` field), which is no hold.
        if (h.unsupported === true || (h.ok && h.held === undefined)) holdOk = false;
        this.log(`step ${label}: Auto Fight hold refused (${(h.message ?? '').slice(0, 120)}); ${holdOk ? 'stopping and starting it around this loot' : 'stopping and starting it around each loot from here'}`);
      }
      const r = await this.autoplayCall({ attack: false, nav: false });
      tally.paused(r.targetDied);
      if (r.stopReason === 'died') throw this.autoFightFailure(label, r, 'while fighting');
    };
    const resume = async (doing = 'after looting a corpse'): Promise<void> => {
      if (runHeld) {
        runHeld = false;
        const h = await this.holdCall('resume');
        holdStopped(h);
        if (h.ok && h.held !== undefined) { tally.reading(h.targetDied); noteBlows(h.blows); return; }
        // The run went while held by itself (takeover, a stop of the player's): its count starts again from zero, which `start` and the tally already take.
        if (h.unsupported === true || (h.ok && h.held === undefined)) holdOk = false;
        this.log(`step ${label}: Auto Fight was not going to resume (${(h.message ?? '').slice(0, 120)}); starting it again`);
      }
      await start(doing);
    };
    let looted = false;
    const lootFailed: number[] = [];
    /** The loot fight's kills are spent without the item. A corpse that could not be opened may have held it: that is the run's failure (runner), not the drop table's. */
    const capSpent = (l: { wcid: number; name: string; cap: number }): never => {
      if (lootFailed.length > 0) throw new GuideFailure(label, 'runner', `loot-failed: ${lootFailed.length} corpse(s) of ${creature} could not be opened (${lootFailed.map((g) => `#${(g >>> 0).toString(16)}`).join(', ')}); ${tally.kills} kill(s), cap ${l.cap}, ${l.name} (${l.wcid}) not held`);
      throw new GuideFailure(label, 'strict', `notdropped: ${tally.kills} kill(s) of ${creature} (cap ${l.cap}) and ${l.name} (${l.wcid}) was not on a corpse`);
    };
    /**
     * Take the item from corpse `guid` (the window is open while the call runs) and read the shard. `max` 1 takes the first item of that NAME, which can be another weenie's: it took
     * one, the wanted item is not held and the reply says items were left, so the same corpse is looted once more for all of them. Records the reply and where the time went in the
     * step record (`rec.loots`); the caller logs `line()` once the resume time is known. A corpse this attempt made itself is marked looted when the loot went through (both passes).
     */
    const lootCorpse = async (guid: number, loot: { wcid: number; name: string }, tPause: number, mode: LootRecord['mode']): Promise<{ held: boolean; rec: LootRecord; line: () => string; clean: boolean }> => {
      const tLoot = this.now();
      let r = await this.agentCall(() => ag.loot(guid, itemMatch(loot.name), 1).then((x) => ({ ...x, text: x.message ?? '' })));
      for (let i = 1; !r.ok && i < LOOT_ATTEMPTS; i++) { await this.sleep(2000); r = await this.agentCall(() => ag.loot(guid, itemMatch(loot.name), 1).then((x) => ({ ...x, text: x.message ?? '' }))); }
      let held = await this.itemHeld(label, loot.wcid);
      let again = false;
      if (r.ok && !held && /\bnot tried:/.test(r.text)) {
        again = true;
        r = await this.agentCall(() => ag.loot(guid, itemMatch(loot.name)).then((x) => ({ ...x, text: x.message ?? '' })));
        held = await this.itemHeld(label, loot.wcid);
      }
      const lootMs = this.now() - tLoot;
      if (!r.ok) lootFailed.push(guid);
      else { const own = this.ownCorpses.get(guid); if (own !== undefined) own.looted = true; }
      this.note(rec, `loot #${(guid >>> 0).toString(16)} for ${loot.name} => ${r.ok ? `took ${r.taken?.length ?? 0}` : `failed: ${r.text.slice(0, 120)}`}; item ${loot.wcid} ${held ? 'held' : 'not held'} after kill ${tally.kills}`);
      // The reply and where the time went, in the step record and one console line: the 14.8 s hive loot against 3.4 s for a thrungus has no named cause yet.
      const lootRec: LootRecord = { corpse: (guid >>> 0).toString(16), kill: tally.kills, ok: r.ok, reply: redactSecrets(`${again ? '(second pass, no max) ' : ''}${r.text}`).slice(0, 300), mode, pauseMs: tLoot - tPause, lootMs, ...(r.phases ? { phases: r.phases } : {}), held };
      (rec.loots ??= []).push(lootRec);
      const line = (): string => `step ${label}: loot #${lootRec.corpse} kill ${lootRec.kill} ${r.ok ? 'ok' : 'FAILED'} via ${mode}: pause ${lootRec.pauseMs} ms, loot ${lootMs} ms${r.phases ? ` [page: ${lootPhasesText(r.phases)}]` : ''}${lootRec.resumeMs !== undefined ? `, resume ${lootRec.resumeMs} ms` : ''}; reply: ${lootRec.reply.replace(/\s+/g, ' ').slice(0, 160)}`;
      // Clean = the reader saw the whole listing and left nothing it wanted behind: every name resolved (`unnamed` 0) and nothing named in `notTried`. Judged on the LAST reply (the second pass, when made).
      const clean = (r.unnamed ?? 0) === 0 && (r.notTried ?? []).length === 0;
      return { held, rec: lootRec, line, clean };
    };
    /**
     * A probabilistic drop and a corpse that was looted without the item (the caller has already returned for a held item): give the item through the shard (the same `give <wcid>` setup uses; the strict gate opens for it only here) and
     * confirm it is held, so the step is done (owner ruling 2026-12-22: the kill and the loot are what the test checks, not the dice). False (nothing done) when the drop is not known to
     * be probabilistic, when the corpse could not be opened (it may have held the item: that stays the loot-failed path), or when the loot read was not clean (a name left unresolved, or an item left untried: the item may be on the corpse and unseen, so a loot-reading defect keeps surfacing as notdropped). A grant that fails or leaves the item unheld is a runner
     * failure naming the grant, never a strict notdropped.
     */
    const grantAfterEmptyLoot = async (lc: { rec: LootRecord; clean: boolean }, kills: number): Promise<boolean> => {
      if (loot === null || dropChance === undefined || !lc.rec.ok || !lc.clean) return false;
      const verb = `give ${loot.wcid}`;
      let r: ShardResult | null;
      try {
        r = await this.withGrant(loot.wcid, () => this.shReply(verb, label));
      } catch (e) {
        if (e instanceof GuideFailure && e.classification === 'strict') throw new GuideFailure(label, 'runner', `grant-failed: ${verb} for ${loot.name} after ${kills} kill(s) of ${creature}: ${e.message}`);
        throw e;
      }
      if (r === null) throw new GuideFailure(label, 'runner', `grant-failed: ${verb} for ${loot.name} after ${kills} kill(s) of ${creature}: no reply`);
      if (r.status !== 'OK' && r.status !== 'PASS') throw new GuideFailure(label, 'runner', `grant-failed: ${verb} for ${loot.name} after ${kills} kill(s) of ${creature}: ${describeResult(r)}`);
      if (!(await this.itemHeld(label, loot.wcid))) throw new GuideFailure(label, 'runner', `grant-failed: ${verb} for ${loot.name} answered ${describeResult(r)} but the item is still not held after ${kills} kill(s) of ${creature}`);
      this.granted.push({ step: label, item: { wcid: loot.wcid, name: loot.name }, creature: { wcid: creatureWcid, name: creature }, chance: dropChance, kills });
      this.note(rec, `${loot.name} (${loot.wcid}) granted by the test after ${kills} kill(s): drop chance ${pct(dropChance)}% from ${creature}`);
      this.log(`step ${label}: ${loot.name} (${loot.wcid}) granted by the test after ${kills} kill(s): drop chance ${pct(dropChance)}% from ${creature}`);
      return true;
    };
    // Creatures holding the body off the target (owner ruling 2026-12: a creature is never a route blocker, it is fought and killed, sleeping or not). When the target is selected
    // and nothing has moved for FIGHT_HELD_MS, the clearable creatures between the body and the target are fought one by one, nearest first: Auto Fight is re-aimed at each
    // (the same `questTarget` the fight starts with), then back at the target. Their deaths are not the quest creature's kills (KillTally.setAside) and their corpses are not
    // its corpses (a blocker's corpse has its own name, since a creature of the target's own name is never picked: pickBlockers). Capped by count and time, each blocker by its own no-progress clock.
    interface Clearing { blocker: Blocker; clock: BlockerClock }
    let lastEngaged = this.now();
    let clearing: Clearing | null = null;
    let clearingSince = 0;
    let clearedMs = 0;
    let begun = 0;
    let lastBlockerRead = Number.NEGATIVE_INFINITY;
    let capLogged = false;
    const skipped = new Set<number>();
    const readObjects = async (): Promise<NonNullable<Awaited<ReturnType<NonNullable<AgentPort['objectsNear']>>>> | null> => {
      const list = this.ports.agent.objectsNear;
      if (list === undefined) return null;
      try { return (await list.call(this.ports.agent, { engage: true })) ?? null; } catch (e) {
        if (e instanceof AbortBatch || e instanceof GuideFailure) throw e;
        const msg = e instanceof Error ? e.message : String(e);
        if (DAEMON_LOSS.test(msg)) throw new AbortBatch('env', `lost the agent daemon or page: ${msg.slice(0, 200)}`);
        this.log(`step ${label}: could not read the objects near (${msg.slice(0, 120)}): no blocker is looked for this poll`);
        return null;
      }
    };
    // The page's reading of the melee approach (structured; no log text). A port or page without it, or a failed read, is no reading: the held clock decides alone.
    const readApproach = async (): Promise<Awaited<ReturnType<NonNullable<AgentPort['approachState']>>> | null> => {
      const read = this.ports.agent.approachState;
      if (read === undefined) return null;
      try { return await read.call(this.ports.agent); } catch (e) {
        if (e instanceof AbortBatch || e instanceof GuideFailure) throw e;
        const msg = e instanceof Error ? e.message : String(e);
        if (DAEMON_LOSS.test(msg)) throw new AbortBatch('env', `lost the agent daemon or page: ${msg.slice(0, 200)}`);
        return null;
      }
    };
    const aimAt = async (to: Blocker | null): Promise<void> => {
      aim = to === null ? creatureWcid : to.aim;
      if (to !== null) {
        // Switching to a blocker: the count read here is the quest creature's up to now. Switching back: the count read here still holds the blocker's death.
        const r = await this.autoplayCall(opts());
        tally.reading(r.targetDied);
        noteBlows(r.blows);
        tally.setAside(true);
        if (!r.ok) throw this.autoFightFailure(label, r, 'when aiming at a blocker');
      } else {
        const r = await this.autoplayCall(opts());
        tally.reading(r.targetDied);
        tally.setAside(false);
        noteBlows(r.blows);
        if (!r.ok) throw this.autoFightFailure(label, r, 'when aiming back at the target');
      }
    };
    const beginBlocker = async (b: Blocker): Promise<void> => {
      begun++;
      if (clearing === null) clearingSince = this.now();
      this.log(`step ${label}: clearing blocker ${b.name} ${b.dist.toFixed(1)} m between you and ${creature}`);
      this.note(rec, `clearing blocker ${b.name} ${b.dist.toFixed(1)} m between you and ${creature}`);
      clock = new BlockerClock(this.now(), b.dist, blowsNow ?? 0);
      clearing = { blocker: b, clock };
      await aimAt(b);
    };
    const endClearing = async (why: string): Promise<void> => {
      clearedMs += this.now() - clearingSince;
      clearing = null;
      clock = null;
      this.log(`step ${label}: ${why}; aiming at ${creature} again (${begun} blocker(s) fought so far)`);
      this.note(rec, `${why}; aiming at ${creature} again`);
      await aimAt(null);
      // The approach is checked afresh: the stuck and engage clocks count from here, and the existing engage and escalation rules carry on (a target still held is looked at again after FIGHT_HELD_MS).
      progress.restart(this.now());
      lastEngaged = this.now();
    };
    const timeCapped = (): boolean => clearedMs + (clearing !== null ? this.now() - clearingSince : 0) >= FIGHT_BLOCKERS_TOTAL_MS;
    const capReached = (): boolean => begun >= FIGHT_BLOCKERS_MAX || timeCapped();
    type Seen = NonNullable<Awaited<ReturnType<NonNullable<AgentPort['objectsNear']>>>>;
    const pickFrom = (objs: Seen | null): Blocker | null => (capReached() || objs === null ? null : pickBlockers(objs, { wcid: creatureWcid, name: creature }, skipped)[0] ?? null);
    const nextBlocker = async (): Promise<Blocker | null> => (capReached() ? null : pickFrom(await readObjects()));
    // The blocker being fought is over (dead, gone, dropped, or given up): the next one is aimed at, or the target again. Engageable is not unheld (Auto Fight can engage the target
    // while a creature still holds the body off it), so a dead blocker is followed by the next one at once; the target is only aimed at when none is left to pick.
    const nextOrBack = async (why: string, objs: Seen | null): Promise<void> => {
      const next = pickFrom(objs ?? await readObjects());
      if (next === null) { await endClearing(why); return; }
      this.log(`step ${label}: ${why}`);
      this.note(rec, why);
      await beginBlocker(next);
    };
    const clearStep = async (sc: FightScene): Promise<void> => {
      const c = clearing!;
      const objs = await readObjects();
      const now = this.now();
      if (objs !== null) {
        const cur = objs.find((o) => o.guid === c.blocker.guid);
        if (cur === undefined || cur.dying === true) {
          // Dead (its Dead motion) or gone from view: the page reads deaths every 500 ms, so wait before the aim moves, or the death is read after it and counts for the target.
          await this.sleep(FIGHT_BLOCKER_SETTLE_MS);
          await nextOrBack(`blocker ${c.blocker.name} ${cur === undefined ? 'gone' : 'dead'}`, await readObjects());
          return;
        }
        if (cur.engages === false) {
          // Auto Fight's own engage rule refuses it now (its "not engaging ... no line of fire" line): aimed at, it would only sit out its clock. Not added to `skipped`: a refusal can be
          // momentary (the edge of its reach), and pickBlockers leaves it out while the verdict reads refused; the begun cap bounds any back and forth.
          await nextOrBack(`dropped blocker ${c.blocker.name}: Auto Fight will not engage it (${cur.notEngaging ?? 'refused by its engage rule'})`, objs);
          return;
        }
        c.clock.reading(now, cur.dist, sc.targetName !== null && sameName(sc.targetName, c.blocker.name), sc.targetHealth);
      }
      if (c.clock.idleMs(now) >= FIGHT_BLOCKER_STUCK_MS) {
        skipped.add(c.blocker.guid);
        await nextOrBack(`gave up on blocker ${c.blocker.name}: no blow, no change to its health and no nearer to it for ${Math.round(FIGHT_BLOCKER_STUCK_MS / 1000)} s`, null);
      } else if (timeCapped()) {
        skipped.add(c.blocker.guid);
        await endClearing(`blocker cap reached (${begun} blocker(s), ${Math.round((clearedMs + (now - clearingSince)) / 1000)} s)`);
      }
    };
    // The walk-in: a creature that stands there but that Auto Fight's engage rule refuses (no line of fire: it is inside a house; out of range) is neither fought nor walked toward by Auto Fight,
    // with Nav off or on, so the runner walks to it the way a player walks into the house (the rule itself is the owner's and is not changed). One look at the creature, one verdict of
    // the page's engage rule, and a walk with Auto Fight paused so its movement does not fight the walker. At most FIGHT_WALKIN_MAX per action; the time counts against the step's deadline.
    let walkIns = 0;
    let lastVerdict: string | null = null;
    let lastWalkFail: string | null = null;
    /**
     * `when`: `start` (the first status poll after Auto Fight began) walks only for a line-of-fire refusal, since a creature out of range often comes to the player; `window` (the engage
     * window ran out) walks for a line-of-fire or an out-of-range refusal. Any other reason is noted at the window's end and never walked to. True when it walked (the caller's engage window starts afresh).
     */
    const walkIn = async (when: 'start' | 'window'): Promise<boolean> => {
      const ag2 = this.ports.agent;
      if (walkIns >= FIGHT_WALKIN_MAX || clearing !== null || ag2.engageVerdicts === undefined || ag2.objectsNear === undefined) return false;
      // A fight that is going is not interrupted: a blow, a health change, a nearer step or a kill within the progress window, and (at the start) any kill of this action.
      if (progress.movedWithin(this.now(), FIGHT_PROGRESS_WINDOW_MS) || (when === 'start' && tally.kills > 0)) return false;
      // The walk can run up to its timeout and the step's deadline is checked only between loop passes: no walk-in without the budget for it.
      if (this.deadline - this.now() < FIGHT_WALKIN_MIN_BUDGET_MS) return false;
      const named = await this.creaturesNamed(creature);
      const near = named[0];
      if (near === undefined) { lastVerdict = null; return false; } // gone: an earlier verdict is stale
      // The verdicts are read BEFORE the pause: with the fallback pause (no `hold`) the run is stopped and the page has no engage rule to ask.
      const verdicts = await this.engageVerdicts(when === 'start' ? named.map((c) => c.guid) : [near.guid]);
      const read = verdicts === 'unread' ? undefined : verdicts[String(near.guid >>> 0)];
      if (read === undefined) return false;
      lastVerdict = read === null ? 'none (its engage rule would accept it)' : read;
      if (read === null) return false;
      const why = engageRefusal(read);
      if (why === 'other') {
        if (when === 'window') this.note(rec, `${describeAction(a)} => ${creature} is present but not engaged: ${read}; not walking in (a walk would not change that)`);
        return false;
      }
      if (when === 'start') {
        // Only the measured line-of-fire block, and only when every one of that name the page sees is refused: Auto Fight would fight one that is not, and a walk to another would pause that fight.
        if (why !== 'line' || !MEASURED_LINE_BLOCK.test(read)) return false;
        if (named.some((c) => typeof verdicts !== 'string' && typeof verdicts[String(c.guid >>> 0)] !== 'string')) return false;
      }
      walkIns++;
      await pause();
      let walked: { ok: boolean; text: string; noLine?: boolean } | undefined;
      let thrown: unknown;
      // Any error the walk throws ends the step the way an agent call's error does anywhere else (`agentCall` rethrows it; a lost daemon is an AbortBatch): only a walk that ANSWERS not-ok is a failed walk.
      // `clear: false`: this walk clears nothing on the way (the fight step has its own clearing and counts its kills; a creature of its kind killed by a walk would be outside that count).
      // `line: true` (this walk only): the walker keeps closing in until the line of fire to the creature is open, so "2 m from it" on the far side of a house wall is not an arrival.
      try { walked = await this.agentCall(() => ag2.walkTo(guidTarget(near.guid), { within: FIGHT_WALKIN_WITHIN_M, timeoutS: walkInTimeoutS(this.deadline - this.now()), line: true, clear: false })); } catch (e) { thrown = e; }
      // Auto Fight goes on whatever the walk did (a failed walk may still have come nearer, and a creature that woke up comes to the player), with a fresh engage window.
      try { await resume('after a walk-in'); } catch (e) { thrown ??= e; }
      if (thrown !== undefined) throw thrown;
      lastEngaged = this.now();
      progress.restart(this.now());
      // An arrival the walker marks `noLine` (within reach, the creature still cannot be hit from there) counts as walked in only when the page's engage rule, asked again now, accepts the creature.
      let outsideLine = false;
      if (walked?.ok === true && walked.noLine === true) {
        const again = await this.engageVerdicts([near.guid]);
        outsideLine = again === 'unread' || again[String(near.guid >>> 0)] !== null;
      }
      if (walked?.ok === true && !outsideLine) {
        const after = (await this.creaturesNamed(creature))[0];
        this.note(rec, `${describeAction(a)} => ${creature} is present but not engaged: ${read}; walked in (${after === undefined ? 'distance unread' : `${after.dist.toFixed(1)} m from it`})`);
      } else if (outsideLine) {
        lastWalkFail = `ended outside the line of fire: ${walked?.text ?? ''}`.slice(0, 200);
        this.note(rec, `${describeAction(a)} => ${creature} is present but not engaged: ${read}; walk-in ended outside the line of fire: ${(walked?.text ?? '').slice(0, 200)}`);
      } else {
        lastWalkFail = (walked?.text ?? '').slice(0, 200);
        this.note(rec, `${describeAction(a)} => ${creature} is present but not engaged: ${read}; walk-in failed: ${lastWalkFail}`);
      }
      return true;
    };
    /** What the final `nodropper` failure adds when a verdict was read: why the creature was never fought, and what the walk-ins did. */
    const walkInTail = (): string => (lastVerdict === null ? '' : `; ${creature} was there, last engage verdict: ${lastVerdict}${walkIns > 0 ? ` (${walkIns} walk-in(s)${lastWalkFail !== null ? `, the last failed: ${lastWalkFail}` : ''})` : ''}`);
    let startProbed = false;
    // The respawn wait (see `respawnS`): decided once, the first time nothing has been engaged for the engage window.
    let respawnDecided = false;
    let waitEnd: number | null = null;
    let waitedS: number | null = null;
    let respawnReason = '';
    try {
      if (loot !== null) {
        // Corpses this attempt made itself and has not looted (an earlier `fight` step's kill): the item may be on one of them, so loot before fighting anything else.
        for (const guid of ownUnlooted) {
          this.note(rec, `${describeAction(a)} => own unlooted corpse #${(guid >>> 0).toString(16)} of ${creature} from ${mine.includes(guid) ? 'this step\'s walk' : 'an earlier action'}`);
          // No run is going (Auto Fight starts below), so nothing is held or resumed: recorded as a restart with no pause.
          const lc = await lootCorpse(guid, loot, this.now(), 'restart');
          this.log(lc.line());
          if (lc.held) { looted = true; this.note(rec, `${describeAction(a)} => item held from an earlier kill`); return; }
          if (await grantAfterEmptyLoot(lc, ownUnlooted.indexOf(guid) + 1)) { looted = true; return; }
        }
        if (tally.kills >= loot.cap) capSpent(loot);
      }
      const fightT0 = this.now();
      await start('at the start of the fight');
      lastEngaged = this.now();
      let lastStatus = this.now();
      let capAt: number | null = null;
      for (;;) {
        this.checkDeadline(label);
        await this.sleep(FIGHT_CORPSE_POLL_MS);
        const sc = await this.scene();
        if (sc !== null) {
          if (sc.dead) throw this.autoFightFailure(label, { stopReason: 'died' }, 'while fighting');
          const engagedNow = sc.targetName !== null && sameName(sc.targetName, creature);
          const fresh = tally.newCorpses(sc.corpses.filter((c) => isRemainsOf(c.name, creature)).map((c) => c.guid));
          for (const g of fresh) this.ownCorpses.set(g, { looted: false });
          // A kill ends the absence: the next one (a fightLoot with a cap above 1) is decided afresh, with a wait of its own.
          if (fresh.length > 0) { respawnDecided = false; waitEnd = null; waitedS = null; respawnReason = ''; }
          if (fresh.length > 0) { lastEngaged = this.now(); progress.kill(this.now()); }
          if (tally.kills > seenKills) { seenKills = tally.kills; progress.kill(this.now()); }
          progress.reading(this.now(), engagedNow, sc);
          // Held off the target: the clearable creatures between the body and it are fought first (see `clearing`). Nothing is done for a held fight with none in the way.
          if (clearing !== null) {
            // The target can stay the selected target while a blocker is fought (stopping an attack does not clear the selection): the target's own stuck clock does not run
            // meanwhile. What bounds the clearing is the blocker's clock and the caps.
            progress.restart(this.now());
            lastEngaged = this.now();
            if (this.now() - lastBlockerRead >= FIGHT_BLOCKER_POLL_MS) { lastBlockerRead = this.now(); await clearStep(sc); }
          } else if (engagedNow && progress.stuckMs(this.now()) >= FIGHT_APPROACH_STUCK_MS && this.now() - lastBlockerRead >= FIGHT_BLOCKER_POLL_MS) {
            // Held: the clock has run FIGHT_HELD_MS, or, sooner, the page's own reading of the melee approach says the target is out of reach and the approach has shown no progress
            // for FIGHT_APPROACH_STUCK_MS. Either way a creature Auto Fight would engage must be there to clear (the pick below); a page with no reading leaves the clock alone to decide.
            lastBlockerRead = this.now();
            const clockHeld = progress.stuckMs(this.now()) >= FIGHT_HELD_MS;
            // Early: the reading must be about the TARGET (a live creature of its kind among the objects read now; an approach to a minion, or to nothing in view, says nothing about
            // the target), and the same objects feed the pick.
            const reading = clockHeld ? null : await readApproach();
            const objs = approachHeld(reading) ? await readObjects() : null;
            const early = reading !== null && objs !== null && targetGuids(objs, { wcid: creatureWcid, name: creature }).has(reading.guid >>> 0);
            const first = clockHeld ? await nextBlocker() : early ? pickFrom(objs) : null;
            if (first !== null && early) this.log(`step ${label}: held off ${creature} by the approach (out of reach, no progress for ${Math.round(FIGHT_APPROACH_STUCK_MS / 1000)} s): clearing before the ${Math.round(FIGHT_HELD_MS / 1000)} s clock`);
            if (first !== null) await beginBlocker(first);
            else if ((clockHeld || early) && capReached() && !capLogged) { capLogged = true; this.note(rec, `held off ${creature}, but the blocker cap is reached (${begun} blocker(s)); the fight runs on to ${Math.round(FIGHT_STUCK_MS / 1000)} s of no progress`); }
          }
          // Before the escalation, engaged means PROGRESS (a blow, a health change, a nearer step within FIGHT_PROGRESS_WINDOW_MS), not selection: a target the engage filter
          // refuses (no line of fire) stays selected without ever being fought, and used to hold this clock at zero so the escalation to Attack plus Nav never fired. After the
          // escalation selection counts again, so a held character still ends as fight-stuck (runner), not nodropper (strict).
          if (engagedNow && (escalated || progress.movedWithin(this.now(), FIGHT_PROGRESS_WINDOW_MS))) lastEngaged = this.now();
          // Selected, yet no blow, no kill, no health change and no nearer for FIGHT_STUCK_MS: the character is held (an NPC or a wall on the run-up), or the target was never
          // engaged at all. This is its own failure, saying what happened instead of waiting out the run.
          if (progress.stuckMs(this.now()) >= FIGHT_STUCK_MS) throw new GuideFailure(label, 'runner', `fight-stuck: ${creature} selected for ${Math.round(FIGHT_STUCK_MS / 1000)} s with no blow landed, no kill, no change to its health and no nearer to it (${tally.kills} kill(s) so far); the character is probably held by something on the way to it, or Auto Fight refused the target${sc.targetDist !== undefined ? ` (${sc.targetDist.toFixed(1)} m off)` : ''}`);
          for (const guid of fresh) {
            if (loot === null) continue;
            // Pause Auto Fight, take the item from this corpse (the window is open while the call runs), read the shard, resume when it is not held.
            const tPause = this.now();
            await pause();
            const lc = await lootCorpse(guid, loot, tPause, runHeld ? 'hold' : 'restart');
            if (lc.held) { this.log(lc.line()); looted = true; this.note(rec, `${describeAction(a)} => item held after ${tally.kills} kill(s)`); return; }
            if (await grantAfterEmptyLoot(lc, tally.kills)) { this.log(lc.line()); looted = true; return; }
            const tResume = this.now();
            await resume();
            lc.rec.resumeMs = this.now() - tResume;
            this.log(lc.line());
            lastEngaged = this.now();
            lastStatus = this.now();
          }
        }
        if (this.now() - lastStatus >= FIGHT_STATUS_MS) {
          lastStatus = this.now();
          const r = await this.autoplayCall(opts()); // the same options while it runs: its stop reason and kill count, no change
          tally.reading(r.targetDied);
          noteBlows(r.blows);
          if (!r.ok) throw this.autoFightFailure(label, r, 'during the fight');
          // Once, at the first status poll: a creature there that the engage rule refuses for line of fire is walked to now, not after the window.
          if (!startProbed) { startProbed = true; if (await walkIn('start')) lastStatus = this.now(); }
        }
        if (loot === null && tally.kills >= want) {
          // Auto Fight's own count can lead the scene by a poll: give the last corpses CORPSE_GRACE_MS to show up, so the ledger has every kill of this action (a later `fightLoot` loots them).
          for (const t0 = this.now(); tally.corpses < tally.kills && this.now() - t0 < CORPSE_GRACE_MS;) {
            this.checkDeadline(label);
            await this.sleep(FIGHT_POLL_MS);
            const sc2 = await this.scene();
            if (sc2 === null) continue;
            for (const g of tally.newCorpses(sc2.corpses.filter((c) => isRemainsOf(c.name, creature)).map((c) => c.guid))) this.ownCorpses.set(g, { looted: false });
          }
          this.note(rec, `${describeAction(a)} => ${tally.kills} kill(s)`);
          return;
        }
        if (loot !== null && tally.kills >= loot.cap) {
          // The corpse of the last counted kill (Auto Fight's own count can lead the scene by a poll) gets CORPSE_GRACE_MS to show up and be looted first.
          capAt ??= this.now();
          if (tally.corpses < loot.cap && this.now() - capAt < CORPSE_GRACE_MS) continue;
          capSpent(loot);
        }
        const window = escalated ? FIGHT_ESCALATED_ENGAGE_MS : FIGHT_ENGAGE_MS;
        if (this.now() - lastEngaged > window) {
          if (!escalated && !respawnDecided) {
            // Arrived at the creature's place and nothing engaged: the creature may simply not be spawned (another player or an earlier attempt killed it). When the playbook says how
            // long its spawn takes to come back, and that fits the guide's budget, wait for it here instead of walking off; else say so in the failure and go on as before.
            // A creature that IS there (seen near the character, just not engaged: out of Auto Fight's reach or round a corner) is not absent: no respawn wait. Nav does NOT go to it: Auto Fight
            // refuses a creature its engage rule refuses (no line of fire, out of range) and walks its patrol instead, so the runner's own walk-in (`walkIn`) goes to it.
            respawnDecided = true;
            const rs = this.respawnS(creatureWcid);
            // A reload destroys every non-player object of the landblock, corpses included: only before this step has made a kill, and never while an own corpse is still unlooted (a later fightLoot needs it).
            const mayReload = this.o.respawnReload !== false && tally.kills === 0 && ![...this.ownCorpses.values()].some((c) => !c.looted);
            let seen: 'present' | 'absent' | 'unknown' | null = rs !== null || (mayReload && (this.walkedSpawn !== null || this.ports.agent.bodyAt !== undefined)) ? await this.creaturePresent(creature) : null;
            // Absent where the character stands (at the spawn it walked to, or where the server's route left it): reload that landblock once, which respawns what an earlier run killed, before any wait. Still absent after it: the wait below.
            if (seen === 'absent' && mayReload) {
              const reloaded = await this.reloadSpawnLandblock(label, rec, describeAction(a), creature, this.walkedSpawn);
              if (reloaded !== null) {
                seen = reloaded;
                if (reloaded === 'present') lastEngaged = this.now(); // it is back: Auto Fight gets its engage window again
              }
            }
            if (rs !== null) {
              const left = this.deadline - this.now();
              if (seen === 'present') this.note(rec, `${describeAction(a)} => ${creature} is present but not engaged: no respawn wait`);
              else if (seen === 'unknown') this.note(rec, `${describeAction(a)} => could not read what is near (is ${creature} there?): no respawn wait, no verdict to walk in on`);
              else if (rs * 1000 + FIGHT_KILL_S * 1000 <= left) {
                waitEnd = this.now() + rs * 1000;
                waitedS = rs;
                const line = `no ${creature} at its spawn; waiting up to ${rs} s for a respawn`;
                this.log(`step ${label}: ${line}`);
                this.note(rec, `${describeAction(a)} => ${line}`);
              } else respawnReason = `; absent at spawn; respawn ${rs} s does not fit the ${Math.max(0, Math.round(left / 1000))} s of budget left`;
            }
          }
          if (waitEnd !== null && this.now() < waitEnd) {
            // Still waiting for the respawn: Auto Fight (Attack only) keeps running and engages it when it appears. One that shows up near the character and is not engaged ends the wait, and the walk-in below (or the escalation) deals with it.
            const seen = await this.creaturePresent(creature);
            if (seen === 'absent') continue;
            waitEnd = null;
            this.note(rec, `${describeAction(a)} => ${seen === 'present' ? `${creature} appeared but is not engaged` : 'could not read what is near'}: the wait ends`);
          }
          if (await walkIn('window')) continue; // it stands there, refused for line of fire or range: the runner walked in, and Auto Fight has a fresh window
          if (escalated) throw new GuideFailure(label, 'strict', `nodropper: no ${creature} found or engaged ${walkIns > 0 ? `in ${Math.round((this.now() - fightT0) / 1000)} s (the ${Math.round((FIGHT_ENGAGE_MS + FIGHT_ESCALATED_ENGAGE_MS) / 1000)} s of engage windows plus ${walkIns} walk-in(s))` : `within ${Math.round((FIGHT_ENGAGE_MS + FIGHT_ESCALATED_ENGAGE_MS) / 1000)} s`} with Attack plus Nav (${tally.kills} kill(s) so far)${waitedS !== null ? `; waited ${waitedS} s for a respawn first` : ''}${respawnReason}${walkInTail()}`);
          escalated = true;
          nav = true;
          this.note(rec, `nothing engaged within ${FIGHT_ENGAGE_MS / 1000} s: Auto Fight now Attack plus Nav`);
          const r = await this.autoplayCall(opts());
          tally.reading(r.targetDied);
          noteBlows(r.blows);
          if (!r.ok) throw this.autoFightFailure(label, r, 'when escalating to Attack plus Nav');
          lastEngaged = this.now();
        }
      }
    } finally {
      await this.autoplayOff(label);
      if (!looted && loot !== null) this.log(`step ${label}: fightLoot ended without the item after ${tally.kills} kill(s)`);
    }
  }

  /**
   * Seconds until creature `wcid` is back at the spawn the character stands at, from the playbook's `spawns` (guide realm only; `respawnS` is a worst case). When the step walked to a
   * spawn, the row of `wcid` nearest it decides: a row with no `respawnS` (it never respawns, or nobody knows) means no wait. With no walked-to spawn (the server's route) the wait
   * happens only when EVERY row of the realm names `respawnS`, and is the longest of them. Null: no wait.
   */
  private respawnS(wcid: number): number | null {
    const realm = this.o.guideRealm?.(this.plan.guideId) ?? 0;
    const rows = (this.o.spawns?.[String(wcid)] ?? []).filter((r) => r.realm === realm);
    if (rows.length === 0) return null;
    const valid = (r: { respawnS?: number }): r is { respawnS: number } => typeof r.respawnS === 'number' && Number.isFinite(r.respawnS) && r.respawnS > 0;
    const walked = this.walkedSpawn;
    if (walked !== null) {
      const nearest = rows.reduce((a, b) => (straightM(walked, spawnPoint(b)) < straightM(walked, spawnPoint(a)) ? b : a));
      return valid(nearest) ? nearest.respawnS : null;
    }
    return rows.every(valid) ? Math.max(...rows.map((r) => r.respawnS as number)) : null;
  }

  /**
   * The creature `name` is absent at the spawn the character stands at (`at` is the point walked to): ask the server to reload that landblock (`reload lb <hex>`, the same reload the
   * setup phase uses; it destroys every non-player object there and repopulates it from the generators, and does not move the character), wait for the reply and a short settle,
   * then look for the creature. Returns what the look found, or null when no reload ran (a guide outside realm 0, which the verb does not reload, or a refused or unanswered verb:
   * the old respawn wait applies). Class `prep` in strict.ts: it restores the world, it advances no quest.
   */
  private async reloadSpawnLandblock(label: string, rec: StepRecord | null, what: string, creature: string, walked: CellPoint | null): Promise<'present' | 'absent' | 'unknown' | null> {
    if ((this.o.guideRealm?.(this.plan.guideId) ?? 0) !== 0) return null;
    let at = walked;
    if (at === null) {
      // The server's route took the body there: the target is expected where the body now stands.
      try { const b = await this.ports.agent.bodyAt?.(); at = b === null || b === undefined ? null : { cell: b.cell, x: b.x, y: b.y, z: b.z }; } catch { at = null; }
      if (at === null) return null;
    }
    const lb = (((at.cell >>> 16) & 0xffff).toString(16)).toUpperCase().padStart(4, '0');
    let r: ShardResult | null;
    // A server too busy reloading to answer the ping afterwards is not a reason to abort the batch here: the respawn wait applies, and the next call finds out whether it is really gone.
    try { r = await this.shReply(`reload lb ${lb}`, label, RELOAD_REPLY_MS); } catch (e) {
      if (!(e instanceof AbortBatch) || !e.message.startsWith('lost the server')) throw e;
      r = null;
    }
    this.note(rec, `${what} => ${creature} absent at its spawn: shard reload lb ${lb} => ${r === null ? 'no reply' : describeResult(r)}`);
    if (r === null || r.status !== 'OK') return null;
    await this.sleep(RELOAD_SETTLE_MS);
    let seen = await this.creaturePresent(creature);
    for (const t0 = this.now(); seen === 'absent' && this.now() - t0 < RELOAD_LOOK_MS;) {
      this.checkDeadline(label);
      await this.sleep(FIGHT_POLL_MS);
      seen = await this.creaturePresent(creature);
    }
    this.note(rec, `${what} => ${seen === 'present' ? `${creature} respawned by landblock reload` : seen === 'absent' ? `${creature} still absent after the landblock reload: the respawn wait applies` : 'could not read what is near after the landblock reload'}`);
    return seen;
  }

  /**
   * The live creatures called `name` in the page's object list, nearest first: the same match as `creaturePresent` (a monster or an NPC, not dying, `sameName`), with guid and distance (m).
   * Empty when there is none, the port has no list, or the read failed (logged).
   */
  private async creaturesNamed(name: string): Promise<Array<{ guid: number; dist: number }>> {
    const ag = this.ports.agent;
    if (ag.objectsNear === undefined) return [];
    try {
      const objs = (await ag.objectsNear()) ?? [];
      return objs.filter((o) => (o.kind === 'monster' || o.kind === 'npc') && o.dying !== true && sameName(o.name, name)).map((o) => ({ guid: o.guid, dist: o.dist })).sort((x, y) => x.dist - y.dist);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (DAEMON_LOSS.test(msg)) throw new AbortBatch('env', `lost the agent daemon or page: ${msg.slice(0, 200)}`);
      this.log(`could not read the objects near (${msg.slice(0, 120)}): no walk-in to ${name}`);
      return [];
    }
  }

  /** Auto Fight's engage verdicts for `guids`: guid (as the page keys it) to null when its rule would engage it, else the refusal text; `unread` when the port or the page cannot say (no run going, an older page, a failed read). */
  private async engageVerdicts(guids: number[]): Promise<Record<string, string | null> | 'unread'> {
    const ag = this.ports.agent;
    if (ag.engageVerdicts === undefined) return 'unread';
    try {
      return (await ag.engageVerdicts(guids)) ?? 'unread';
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (DAEMON_LOSS.test(msg)) throw new AbortBatch('env', `lost the agent daemon or page: ${msg.slice(0, 200)}`);
      this.log(`could not read the engage verdict (${msg.slice(0, 120)}): no walk-in`);
      return 'unread';
    }
  }

  /**
   * Whether a live creature called `name` stands near the character (the page's nearby list within its scene radius; a dying one and a corpse do not count): `present`, `absent`, or
   * `unknown` when the read failed (logged): the respawn wait is then skipped, as for a present creature, and nothing is walked to (the escalation runs). A port that does not exist reads `absent` (a test or
   * an older page: the playbook's wait applies).
   */
  private async creaturePresent(name: string): Promise<'present' | 'absent' | 'unknown'> {
    const ag = this.ports.agent;
    if (ag.creaturesNear === undefined) return 'absent';
    try { return (await ag.creaturesNear()).some((o) => o.dying !== true && sameName(o.name, name)) ? 'present' : 'absent'; } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (DAEMON_LOSS.test(msg)) throw new AbortBatch('env', `lost the agent daemon or page: ${msg.slice(0, 200)}`);
      this.log(`could not read the creatures near (${msg.slice(0, 120)}): not waiting for a respawn of ${name}`);
      return 'unknown';
    }
  }

  /** The page's scene, or null when it could not be read (a failed read is a missed poll, never a failed guide). A lost daemon still aborts. */
  private async scene(): Promise<Awaited<ReturnType<AgentPort['scene']>>> {
    try { return await this.ports.agent.scene(); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (DAEMON_LOSS.test(msg)) throw new AbortBatch('env', `lost the agent daemon or page: ${msg.slice(0, 200)}`);
      return null;
    }
  }

  /** The post assertion stayed FAIL (or errored): whose problem is it? */
  private postFailure(guideId: string, step: PlannedStep, rec: StepRecord, r: ShardResult): GuideFailure {
    const what = `assert step ${step.id} done: ${describeResult(r)} after ${Math.round(this.stepMs / 1000)} s`;
    const unanswered = this.notAnswer(step.id, `assert step ${step.id} done`, r);
    if (unanswered) return unanswered;
    const agentRan = step.actions.some((a) => a.kind === 'agent');
    if (!agentRan) return new GuideFailure(step.id, step.mode === 'kill' ? 'content' : 'guide-data', `${what}; the shard actions all succeeded, so the plan and the guide disagree about what completes this step`);
    const read = this.o.readStamps?.(guideId, step.id) ?? null;
    const lowered = read === null ? null : new Set(read.map((s) => s.toLowerCase()));
    if (lowered !== null && rec.stampDiff.length > 0 && rec.stampDiff.every((d) => !lowered.has(d.name.toLowerCase()))) {
      return new GuideFailure(step.id, 'guide-data', `${what}; the agent's action wrote ${rec.stampDiff.map((d) => d.name).join(', ')} but this step reads ${[...lowered].join(', ') || 'no stamp'}`);
    }
    // A detector watches what the player does, so "no stamp was written" would blame the content for what is the run's own walk (a travel that stopped at a
    // portal's entrance). Only a step that is positively a detector says so: a wrapper step or an unknown id (both null to `readStamps`) keeps the stamp reading.
    if (this.o.readsDetector?.(guideId, step.id) === true) return new GuideFailure(step.id, 'runner', `${what}; the step completes by a detector (enter, talk, kill, hand-in or item), not by a stamp, and the agent's actions ran without it firing`);
    return new GuideFailure(step.id, 'content', `${what}; the agent's action succeeded but no stamp this step reads was written`);
  }

  private async runStep(step: PlannedStep): Promise<void> {
    this.ports.stepWatch?.begin(step.id);
    try { await this.runStepBody(step); } finally { this.ports.stepWatch?.end(); }
  }

  private async runStepBody(step: PlannedStep): Promise<void> {
    const t0 = this.now();
    const rec: StepRecord = { id: step.id, mode: step.mode, pre: 'none', post: 'none', actions: [], stampDiff: [], ms: 0 };
    this.steps.push(rec);
    this.current = rec;
    this.walkKills = [];
    this.lastGotoName = null;
    try {
      if (step.mode === 'skip') {
        if (step.post.kind === 'deferred') { rec.post = 'deferred-pending'; this.deferred.push({ rec, stepId: step.id, until: step.post.until }); }
        return;
      }
      if (step.mode === 'gap') throw new GuideFailure(step.id, 'guide-data', plannerGapMessage(step));
      this.log(`step ${step.id} (${step.mode}) ...`);
      this.leverStops = 0;
      this.leverDoubted.clear();
      this.leverSeen.clear();
      const pre = assertArgs(step.pre);
      const at = this.plan.steps.indexOf(step);
      if (pre !== null && at <= this.latchedUpTo) {
        rec.pre = 'latched';
        rec.latchedBy = this.latchedBy ?? undefined;
      } else if (pre !== null) {
        const r = await this.shardCall(step.id, 'assert', pre);
        const unanswered = this.notAnswer(step.id, 'pre assertion', r);
        if (unanswered) { rec.pre = 'fail'; throw unanswered; }
        rec.pre = r.status === 'PASS' ? 'pass' : 'fail';
        if (r.status !== 'PASS') {
          const latcher = await this.findLatch(step, at);
          if (latcher === null) throw new GuideFailure(step.id, 'setup', `pre assertion ${describeResult(r)}: the step was already done before its actions and no later step reads done (stale state: the reset did not clear it, or an earlier step finished it)`);
          rec.pre = 'latched';
          rec.latchedBy = latcher.id;
          this.log(`step ${step.id}: latched-unplanned by ${latcher.id}; pre assertions up to it are skipped and the guide can be at best wired`);
        }
      }
      this.stepPost = assertArgs(step.post);
      try { await this.runActions(step, rec); } finally { this.stepPost = null; }
      const post = assertArgs(step.post);
      if (post !== null) {
        const r = await this.until(post, this.stepMs, step.id);
        rec.post = r.status === 'PASS' ? 'pass' : 'fail';
        if (r.status !== 'PASS') throw this.postFailure(this.plan.guideId, step, rec, r);
      } else if (step.post.kind === 'deferred') {
        rec.post = 'deferred-pending';
        this.deferred.push({ rec, stepId: step.id, until: step.post.until });
      }
      await this.sweepPopups(step.id, rec); // a reply popup that arrived while the post assertion was polled
    } finally {
      rec.ms = this.now() - t0;
      this.current = null;
    }
    await this.settleDeferred(step.id);
  }

  /**
   * A `pre notdone` failed. The planner does not model the stamps a writer emote writes, so an earlier real action can have latched a later step
   * (README "Step latches": a held required step makes every earlier required step read done). Ask each later required step whether it reads done; the
   * latest one that does is the latcher, and every pre up to it is skipped from here on. Null when nothing later is done (a genuine failure).
   */
  private async findLatch(step: PlannedStep, at: number): Promise<PlannedStep | null> {
    let latest: PlannedStep | null = null;
    for (const j of this.plan.steps.slice(at + 1)) {
      if (j.mode === 'skip' || j.post.kind !== 'step') continue;
      const r = await this.shardCall(step.id, 'assert', ['step', j.post.guideId, j.post.stepId, 'done']);
      // A PEND or ERR answer says nothing about the step: do not read it as "not done" (that would blame stale state), stop and name it.
      const unanswered = this.notAnswer(step.id, `asking whether ${j.id} is done (the pre assertion of ${step.id} failed)`, r);
      if (unanswered) throw unanswered;
      if (r.status === 'PASS') latest = j;
    }
    if (latest !== null) { this.latchedUpTo = this.plan.steps.indexOf(latest); this.latchedBy = latest.id; }
    return latest;
  }

  /** Check the manual steps whose post waited for `done` (a step id, or null for the end of the guide). */
  private async settleDeferred(done: string | null): Promise<void> {
    for (const d of this.deferred.filter((x) => x.until === done && x.rec.post === 'deferred-pending')) {
      const r = await this.until(['step', this.plan.guideId, d.stepId, 'done'], this.stepMs, d.stepId);
      d.rec.post = r.status === 'PASS' ? 'deferred-pass' : 'deferred-fail';
      const unanswered = this.notAnswer(d.stepId, `manual step ${d.stepId}`, r);
      if (unanswered) throw unanswered;
      if (r.status !== 'PASS') throw new GuideFailure(d.stepId, 'content', `manual step ${d.stepId} was not done after ${done === null ? 'the guide completed' : `step ${done}`}: ${describeResult(r)}`);
    }
  }

  // ------------------------------------------------------------------------------------------------------------------------------ the guide

  async run(): Promise<void> {
    const plan = this.plan;
    if (plan.steps.every((s) => s.mode === 'skip')) throw new GuideFailure('plan', 'guide-data', 'nothing to run: the plan has no live step', 'skipped');
    this.log(`setup (${this.setup.length} actions)`);
    this.inSetup = true;
    const setupRec: StepRecord = { id: 'setup', mode: 'real', pre: 'none', post: 'none', actions: [], stampDiff: [], ms: 0 };
    const s0 = this.now();
    try {
      for (const a of this.setup) {
        if (a.kind === 'wait') { await this.sleep(a.ms); continue; }
        if (a.kind === 'agent' || a.kind === 'fight' || a.kind === 'fightLoot' || a.kind === 'takeFrom' || a.kind === 'buy') throw new GuideFailure('setup', 'runner', `an agent action in setup: ${describeAction(a)}`);
        await this.runShard(a, 'setup', setupRec);
        await this.sweepPopups('setup', setupRec);
      }
      await this.equipKit(setupRec);
    } finally { setupRec.ms = this.now() - s0; this.inSetup = false; }
    this.gate?.beginPlay();
    await this.announceOpeners();
    // Once per attempt, never per reach: the page forgets what earlier attempts taught its walker (AgentApi.forgetWalkerMemory).
    try { await this.ports.agent.forgetWalkerMemory?.(); } catch (e) { this.log(`the page was not told to forget what earlier attempts taught its walker: ${e instanceof Error ? e.message : String(e)}`); }
    // The setup record is kept only in the log: the report's steps are the plan's steps.
    this.log(`setup ok: ${setupRec.actions.length} actions`);
    for (const step of plan.steps) await this.runStep(step);
    await this.settleDeferred(null);
    const fin = assertArgs(plan.final);
    if (fin !== null) {
      const r = await this.until(fin, this.stepMs, 'final');
      const unanswered = this.notAnswer('final', `assert guide ${plan.guideId} complete`, r);
      if (unanswered) throw unanswered;
      if (r.status !== 'PASS') throw new GuideFailure('final', 'content', `assert guide ${plan.guideId} complete: ${describeResult(r)} after every step held`);
    }
    if (this.o.afterFinal) await this.o.afterFinal(this);
  }
}

// -------------------------------------------------------------------------------------------------------------------------------- failure dump

/** The dump directory key of one attempt: unique per guide, attempt and round. */
export const dumpKey = (guideId: string, attempt: number, round: number | undefined): string => `${guideId}/a${attempt}-r${round ?? 1}`;

async function dumpFailure(plan: Plan, ports: ExecPorts, key: string, step: string, reason: string): Promise<string | null> {
  let dir: string | null = null;
  // The chat source only holds what a shard call polled: poll once more, so the tail has the failing action's own chat (a travel makes no shard call while it walks).
  // The daemon writes its chat log a moment after the page prints a line, so wait as long as the console path does first.
  try {
    if (ports.control.drainChat) { await (ports.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(250); await ports.control.drainChat(); }
  } catch { /* the tail is best effort */ }
  try { dir = await ports.dumpFailure(key, step, redactSecrets(reason), ports.control.recentChat(80).map(redactSecrets)); } catch { dir = null; }
  if (dir === null) return null;
  const snap = async (args: string[]): Promise<string> => {
    try {
      const r = await ports.control.call('snapshot', args, { timeoutMs: 5000 });
      const list = r.kv.stamps ?? r.kv.items ?? '';
      return r.status === 'OK' ? list.split(',').filter((x) => x !== '').join('\n') : `snapshot ${args.join(' ')} answered ${describeResult(r)}`;
    } catch (e) { return redactSecrets(`snapshot ${args.join(' ')} failed: ${(e as Error).message}`); }
  };
  try { writeFailureFiles(dir, { stamps: await snap(['stamps']), inv: await snap(['inv']), plan }); } catch { /* the dump is best effort */ }
  return dir;
}

/**
 * The files every attempt saves, pass or fail, next to a failure's dump: `records.json` (the step records), `console.txt` (the page's agent log lines of this attempt) and
 * `travel-trace.jsonl` (the trace of its trips; only when it had any). Best effort: a port that cannot save never fails the guide.
 */
async function saveAttemptFiles(ports: ExecPorts, key: string, head: { guide: string; attempt: number; round: number; result: string; classification: string | null; failure: unknown }, steps: readonly StepRecord[], mark: number | null): Promise<void> {
  ports.attemptWatch?.end();
  if (!ports.saveAttemptFiles) return;
  try {
    // Console events reach the runner a moment after the daemon's reply that ended the action: let the last ones in.
    if (ports.evidence && mark !== null) await (ports.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(250);
    const files: Record<string, string> = { 'records.json': recordsText(head, steps) };
    if (ports.evidence && mark !== null) {
      files['console.txt'] = consoleText(ports.evidence.console(mark));
      files['travel-trace.jsonl'] = traceText(ports.evidence.trace(mark));
    }
    const red: Record<string, string> = {};
    for (const [name, text] of Object.entries(files)) red[name] = redactSecrets(text);
    await ports.saveAttemptFiles(key, red);
  } catch { /* the evidence is best effort */ }
}

// ----------------------------------------------------------------------------------------------------------------------------------- runPlan

async function attemptOnce(plan: Plan, ports: ExecPorts, o: ExecOptions, setup: Action[], attempt: number): Promise<Outcome> {
  const now = ports.now ?? Date.now;
  const t0 = now();
  const a = new Attempt(plan, ports, o, setup);
  const log = (l: string): void => ports.log(redactSecrets(l));
  const key = dumpKey(plan.guideId, attempt, o.repeat);
  const mark = ports.evidence?.mark() ?? null;
  const deathMark = await ports.agent?.deathMark?.().catch(() => null) ?? null;
  const head = (result: string, classification: string | null, failure: unknown): Parameters<typeof saveAttemptFiles>[2] => ({ guide: plan.guideId, attempt, round: o.repeat ?? 1, result, classification, failure });
  // A run cut off by its time limit or a signal ends no attempt: what the steps hold by then is what `records.json` says.
  if (mark !== null) ports.attemptWatch?.start(key, mark, (why) => recordsText(head('unfinished', 'runner', { reason: why }), a.steps));
  log(`[run] ${plan.guideId} attempt ${attempt} (plan mode ${plan.mode})`);
  try {
    await a.run();
    const result: GuideResult = plan.mode === 'full' && a.latchedBy === null && a.fallbackSteps.length === 0 ? 'pass' : 'wired';
    log(`[run] ${plan.guideId} ${result.toUpperCase()}${a.fallbackSteps.length > 0 ? ` (fallback ran at ${a.fallbackSteps.join(', ')})` : ''}${a.granted.length > 0 ? ` (test granted ${a.granted.length} drop${a.granted.length === 1 ? '' : 's'})` : ''}`);
    await saveAttemptFiles(ports, key, head(result, null, null), a.steps, mark);
    return { result, classification: null, failure: null, steps: a.steps, ms: now() - t0, latchedBy: a.latchedBy, fallbackSteps: [...a.fallbackSteps], granted: [...a.granted], purseGiven: a.purseGiven };
  } catch (e) {
    if (e instanceof AbortBatch) { await saveAttemptFiles(ports, key, head('aborted', e.kind, { reason: e.message }), a.steps, mark); throw e; }
    let f = e instanceof GuideFailure
      ? e
      : new GuideFailure(a.steps[a.steps.length - 1]?.id ?? 'setup', 'runner', `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`);
    // A death sends the body to its lifestone, so the walk reads as stuck and Auto Fight as stopped by a teleport: the failure is the death.
    if (f.result === 'fail' && deathMark !== null && !/^died:/.test(f.message) && await ports.agent.diedSince?.(deathMark).catch(() => false)) {
      a.noteLast(`before the death was read, the step reported: ${f.message}`);
      f = new GuideFailure(f.step, 'content', `died: the character died during this attempt, at step ${f.step}; the step reported: ${f.message}`);
    }
    log(`[run] ${plan.guideId} ${f.result === 'skipped' ? 'SKIPPED' : 'FAILED'} at ${f.step} [${f.classification}]: ${f.message}`);
    const dumpDir = f.result !== 'skipped' ? await dumpFailure(plan, ports, key, f.step, f.message) : null;
    await saveAttemptFiles(ports, key, head(f.result, f.classification, { step: f.step, reason: redactSecrets(f.message) }), a.steps, mark);
    return { result: f.result, classification: f.classification, failure: { step: f.step, reason: f.message, dumpDir }, steps: a.steps, ms: now() - t0, latchedBy: a.latchedBy, fallbackSteps: [...a.fallbackSteps], granted: [...a.granted], purseGiven: a.purseGiven };
  } finally {
    // However the attempt ended (a pass, a failure, an abort): the set the page was given is taken back.
    await a.clearOpeners();
  }
}

/** The kit the run's `extraSetup` gave (`give <wcid> [n]` actions), as setup items: named from what the server called them when it is known. */
function extraSetupItems(extra: readonly Action[], names: ReadonlyMap<string, string> | undefined): SetupItem[] {
  const out: SetupItem[] = [];
  for (const a of extra) {
    const t = a.kind === 'shard' ? a.verb.trim().split(/\s+/) : [];
    if (t[0] !== 'give' || !/^\d+$/.test(t[1] ?? '')) continue;
    out.push({ wcid: Number(t[1]), name: names?.get(t[1]) ?? null, step: 'kit' });
  }
  return out;
}

/** `extra` spliced into a copy of `setup` right before its first `goto` (the kit is given before the character is moved), else appended. `setup` is not changed. */
export function withExtraSetup(setup: readonly Action[], extra: readonly Action[]): Action[] {
  if (extra.length === 0) return [...setup];
  const at = setup.findIndex((a) => a.kind === 'shard' && a.verb.startsWith('goto '));
  return at < 0 ? [...setup, ...extra] : [...setup.slice(0, at), ...extra, ...setup.slice(at)];
}

/** `stamp erase <name>` for each of `names`, put right after the plan's `reset inv` (its `reset quests` when it has no `reset inv`); unchanged when it has neither. */
export function withGateErases(setup: Action[], names: readonly string[]): Action[] {
  if (names.length === 0) return setup;
  let at = setup.findIndex((a) => a.kind === 'shard' && a.verb === 'reset inv');
  if (at < 0) at = setup.findIndex((a) => a.kind === 'shard' && a.verb.startsWith('reset quests '));
  if (at < 0) return setup;
  const erases = names.map((n): Action => ({ kind: 'shard', verb: `stamp erase ${n}` }));
  return [...setup.slice(0, at + 1), ...erases, ...setup.slice(at + 1)];
}

/** The report record of a parked guide (`Plan.parked`): skipped, never attempted. */
export function parkedRecord(plan: Plan, repeat?: number): GuideRecord {
  const rec: GuideRecord = {
    id: plan.guideId, tier: plan.tier, mode: plan.mode, attempt: 0, result: 'skipped', flaky: false, classification: null, ms: 0, steps: [], failure: { step: 'plan', reason: plan.parked ?? '', dumpDir: null }, parked: true,
  };
  if (repeat !== undefined && repeat > 1) rec.repeat = repeat;
  return rec;
}

/**
 * Run one plan: the attempt, and after a `fail` (not `skipped`, not guide-data, which a rerun cannot change) up to `retries` full retries with the
 * plan's own fresh setup. A guide that holds on a retry is `flaky`. Throws AbortBatch when the batch cannot go on.
 */
export async function runPlan(plan: Plan, ports: ExecPorts, o: ExecOptions = {}): Promise<GuideRecord> {
  // A parked guide is recorded and left alone: no setup, no shard command, no agent call.
  if (plan.parked !== undefined) {
    ports.log(redactSecrets(`[run] ${plan.guideId} SKIPPED: ${plan.parked}`));
    return parkedRecord(plan, o.repeat);
  }
  const retries = o.retries ?? 1;
  let first: FailureInfo | undefined;
  let total = 0;
  for (let attempt = 1; ; attempt++) {
    const base = attempt === 1 && o.setupOverride ? o.setupOverride : withGateErases(plan.setup, o.gateStamps?.(plan.guideId) ?? []);
    // A plan that buys: the purse is topped up in setup, `perBuy` for each purchase, and only when it is short.
    const buys = buysOf(plan);
    const purse: Action[] = buys.length > 0 && o.purse !== undefined ? [{ kind: 'shard', verb: `give ${o.purse.wcid} ${o.purse.perBuy * buys.length}`, topUp: true }] : [];
    const setup = withExtraSetup(base, [...(o.extraSetup ?? []), ...purse]);
    const out = await attemptOnce(plan, ports, o, setup, attempt);
    total += out.ms;
    // A gate refusal (`skip:<verb>`) is a plan defect a fresh setup cannot change; the other strict reasons (fallback, notpresent) can be luck, so they retry.
    const gateRefusal = out.classification === 'strict' && (out.failure?.reason.startsWith('skip:') ?? false);
    // `no-weapon` is the kit's fault, and a fresh setup gives the same kit: not retried either.
    const noWeapon = out.classification === 'setup' && (out.failure?.reason.startsWith('no-weapon:') ?? false);
    // `nomoney` too: the next attempt's setup gives the same purse.
    const noMoney = out.classification === 'strict' && (out.failure?.reason.startsWith('nomoney:') ?? false);
    const retry = out.result === 'fail' && out.classification !== 'guide-data' && !gateRefusal && !noWeapon && !noMoney && attempt <= retries;
    if (retry) { first ??= out.failure ?? undefined; ports.log(`[run] ${plan.guideId} retrying with fresh setup`); continue; }
    const held = out.result === 'pass' || out.result === 'wired';
    const rec: GuideRecord = {
      id: plan.guideId, tier: plan.tier, mode: plan.mode, attempt, result: out.result, flaky: held && attempt > 1, classification: out.classification, ms: total, steps: out.steps, failure: out.failure,
    };
    if (o.repeat !== undefined && o.repeat > 1) rec.repeat = o.repeat;
    if (rec.flaky && first) rec.firstFailure = first;
    const items = [...distinctSetupItems(plan)];
    for (const k of extraSetupItems(o.extraSetup ?? [], o.names)) if (!items.some((i) => i.wcid === k.wcid)) items.push(k);
    if (out.purseGiven > 0 && o.purse !== undefined) items.push({ wcid: o.purse.wcid, name: `${o.purse.name} x${out.purseGiven}`, step: buys[0].step });
    if (items.length > 0) rec.setupItems = items;
    if (out.latchedBy !== null) rec.latchedBy = out.latchedBy;
    if (out.fallbackSteps.length > 0) rec.fallbackSteps = out.fallbackSteps;
    if (out.granted.length > 0) rec.granted = out.granted;
    return rec;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------- batches

export interface BatchOptions extends ExecOptions {
  playbookSha: string;
  /** Accept a ping whose guidesSha is missing or `none` (default false: the check is strict). */
  allowUnknownSha?: boolean;
  stopOnFail?: boolean;
  /** Run the whole selection this many rounds (default 1). */
  repeat?: number;
  /** A previous report: its guide records stand, and those guides are not run again. */
  resume?: Report | null;
  /** Called as soon as the server check passed, with the guidesSha it reported (null when unknown): the report header takes it, so even a killed run records it. */
  onServerChecked?: (guidesSha: string | null) => void;
  /** True once the run deadline passed: no further guide starts. */
  shouldStop?: () => boolean;
  /** After every guide (and the abort), with the records so far and the ids still to run: the CLI rewrites report.json here. */
  onProgress?: (guides: GuideRecord[], pending: string[], aborted: Report['aborted']) => void;
}

export interface BatchResult {
  guides: GuideRecord[];
  aborted: Report['aborted'];
  /** Ids selected but not run. */
  pending: string[];
  guidesSha: string | null;
  exit: number;
}

/**
 * 2 aborted | 1 a guide failed | 5 (DATA_GAP) none failed but a guide ended `data-gap` | 4 (NOTHING_VERIFIED) guides were selected and none held: every one was skipped, so a green exit would say nothing was
 * checked while looking like a pass | 0 otherwise.
 */
export function exitFor(guides: readonly GuideRecord[], aborted: Report['aborted']): number {
  if (aborted) return EXIT.SETUP;
  if (guides.some((g) => g.result === 'fail')) return EXIT.STEP_FAILED;
  if (guides.some((g) => g.result === 'data-gap')) return EXIT.DATA_GAP;
  if (guides.length > 0 && !guides.some((g) => g.result === 'pass' || g.result === 'wired')) return EXIT.NOTHING_VERIFIED;
  return EXIT.PASS;
}

interface Job { id: string; repeat: number; plan: Plan }

/**
 * Run `plans` (in order, `repeat` rounds), after `checkServer`. A resumed run keeps the previous report's records and skips their guides. Stops at the
 * first failure with `stopOnFail`. An AbortBatch ends the batch with exit 2 and the guide it was on in `aborted`.
 */
export async function runBatch(plans: readonly Plan[], ports: ExecPorts, o: BatchOptions): Promise<BatchResult> {
  const rounds = Math.max(1, o.repeat ?? 1);
  const guides: GuideRecord[] = o.resume ? [...o.resume.guides] : [];
  const done = new Set(guides.map((g) => recordKey(g.id, g.repeat)));
  const jobs: Job[] = [];
  for (let r = 1; r <= rounds; r++) for (const plan of plans) if (!done.has(recordKey(plan.guideId, r))) jobs.push({ id: plan.guideId, repeat: r, plan });
  const pendingOf = (from: number): string[] => jobs.slice(from).map((j) => recordKey(j.id, j.repeat));

  const check = await checkServer(ports.control, o.playbookSha, o.allowUnknownSha ?? false);
  if (!check.ok) {
    const aborted = { guide: null, reason: redactSecrets(check.message) };
    o.onProgress?.(guides, pendingOf(0), aborted);
    return { guides, aborted, pending: pendingOf(0), guidesSha: null, exit: EXIT.SETUP };
  }
  if (check.warning) ports.log(redactSecrets(`[run] WARNING: ${check.warning}`));
  o.onServerChecked?.(check.guidesSha);

  const names = o.names ?? new Map<string, string>();
  let aborted: Report['aborted'] = null;
  let i = 0;
  for (; i < jobs.length; i++) {
    if (o.shouldStop?.()) { aborted = { guide: null, reason: 'the run deadline passed' }; break; }
    const job = jobs[i];
    try {
      const rec = await runPlan(job.plan, ports, { ...o, names, repeat: job.repeat, setupOverride: undefined, afterFinal: undefined });
      guides.push(rec);
      o.onProgress?.(guides, pendingOf(i + 1), null);
      if (o.stopOnFail && rec.result === 'fail') { i++; break; }
    } catch (e) {
      if (!(e instanceof AbortBatch)) throw e;
      aborted = { guide: recordKey(job.id, job.repeat), reason: e.message };
      break;
    }
  }
  const pending = pendingOf(i);
  o.onProgress?.(guides, pending, aborted);
  return { guides, aborted, pending, guidesSha: check.guidesSha, exit: exitFor(guides, aborted) };
}

// ------------------------------------------------------------------------------------------------------------------------------------ chains

/** One link of a chain: the guide, how it hands over to the next, and the next guide's first step (for `leave`). */
export interface ChainLink {
  id: string;
  on: 'leave' | 'complete' | null;
  next: { id: string; step0: string } | null;
}

export interface ChainSpec {
  id: string;
  links: ChainLink[];
}

const CHAIN_TRACK_MS = 30_000;

/**
 * The setup a chain guide runs. The first one resets EVERY listed guide in one `reset quests` and tracks itself (the plan's own setup otherwise); a later
 * one keeps only its prerequisites (`requires`), because the previous guide's hand-over is what must track it, and the test is that it does.
 */
export function chainSetup(plan: Plan, first: boolean, allIds: readonly string[]): Action[] {
  const isLifecycle = (a: Action): boolean => a.kind === 'shard' && /^(reset quests |reset inv$|track |goto (step|npc) )/.test(a.verb);
  if (!first) return plan.setup.filter((a) => !isLifecycle(a));
  return plan.setup.map((a): Action => (a.kind === 'shard' && a.verb.startsWith('reset quests ') ? { kind: 'shard', verb: `reset quests ${allIds.join(',')}` } : a));
}

/**
 * Run a chain: the guides in order, each from the state the previous one left. After a guide holds, `leave` links walk to the next guide's step 0
 * (`goto step`), and every link asserts `assert tracked <next>`. A guide that fails stops the chain; the rest are recorded `skipped`.
 */
export async function runChain(chain: ChainSpec, plans: ReadonlyMap<string, Plan>, ports: ExecPorts, o: BatchOptions): Promise<BatchResult> {
  const guides: GuideRecord[] = [];
  const ids = chain.links.map((l) => l.id);
  const rounds = Math.max(1, o.repeat ?? 1);
  const keyOf = (id: string, round: number): string => recordKey(id, rounds > 1 ? round : undefined);
  const pendingFrom = (round: number, link: number): string[] => {
    const out: string[] = [];
    for (let r = round; r <= rounds; r++) for (let k = r === round ? link : 0; k < ids.length; k++) out.push(keyOf(ids[k], r));
    return out;
  };
  const check = await checkServer(ports.control, o.playbookSha, o.allowUnknownSha ?? false);
  if (!check.ok) {
    const aborted = { guide: null, reason: redactSecrets(check.message) };
    const pending = pendingFrom(1, 0);
    o.onProgress?.(guides, pending, aborted);
    return { guides, aborted, pending, guidesSha: null, exit: EXIT.SETUP };
  }
  if (check.warning) ports.log(redactSecrets(`[run] WARNING: ${check.warning}`));
  o.onServerChecked?.(check.guidesSha);
  const names = o.names ?? new Map<string, string>();
  let aborted: Report['aborted'] = null;
  let pending: string[] = [];
  for (let round = 1; round <= rounds && aborted === null; round++) {
    const res = await runChainRound(chain, plans, ports, { ...o, names, repeat: rounds > 1 ? round : undefined }, guides, pendingFrom(round + 1, 0));
    aborted = res.aborted;
    pending = res.aborted ? pendingFrom(round, res.stoppedAt) : [];
    if (aborted === null && o.stopOnFail && !roundHeld(guides, round)) {
      pending = pendingFrom(round + 1, 0);
      break;
    }
  }
  o.onProgress?.(guides, pending, aborted);
  return { guides, aborted, pending, guidesSha: check.guidesSha, exit: exitFor(guides, aborted) };
}

/** True when no record of round `round` needs --stop-on-fail to stop: every one held (pass or wired), is a `data-gap` finding (not a failure), or is a chain link skipped because an earlier link did not hold (a real failure in the round is a `fail` record, which still stops). A record with no `repeat` is round 1. */
function roundHeld(guides: readonly GuideRecord[], round: number): boolean {
  const of = guides.filter((g) => (g.repeat ?? 1) === round);
  return of.length > 0 && of.every((g) => g.result === 'pass' || g.result === 'wired' || g.result === 'data-gap' || (g.result === 'skipped' && g.failure?.step === 'chain'));
}

/** One pass over the chain's links, appending to `guides`. Returns the abort (or null) and the link it stopped at. */
async function runChainRound(
  chain: ChainSpec, plans: ReadonlyMap<string, Plan>, ports: ExecPorts, o: BatchOptions, guides: GuideRecord[],
  laterRounds: string[],
): Promise<{ aborted: Report['aborted']; stoppedAt: number }> {
  const ids = chain.links.map((l) => l.id);
  const names = o.names ?? new Map<string, string>();
  // A retry of link i runs the plan's own setup, which would erase the gate stamps of that guide's NPCs mid-chain: leave out every stamp an EARLIER link reads.
  const retryGate = (i: number): BatchOptions['gateStamps'] => {
    const gate = o.gateStamps;
    if (!gate) return undefined;
    const earlier = new Set(chain.links.slice(0, i).flatMap((l) => o.guideReads?.(l.id) ?? []).map((n) => n.toLowerCase()));
    return (id) => gate(id).filter((n) => !earlier.has(n.toLowerCase()));
  };
  let aborted: Report['aborted'] = null;
  let stoppedBy: string | null = null;
  let i = 0;
  for (; i < chain.links.length; i++) {
    const link = chain.links[i];
    const plan = plans.get(link.id);
    if (!plan) throw new Error(`chain ${chain.id}: no plan for ${link.id}`);
    if (stoppedBy !== null) {
      const skipped: GuideRecord = { id: plan.guideId, tier: plan.tier, mode: plan.mode, attempt: 0, result: 'skipped', flaky: false, classification: null, ms: 0, steps: [], failure: { step: 'chain', reason: `chain stopped after ${stoppedBy}`, dumpDir: null } };
      if (o.repeat !== undefined && o.repeat > 1) skipped.repeat = o.repeat;
      guides.push(skipped);
      continue;
    }
    if (o.shouldStop?.()) { aborted = { guide: null, reason: 'the run deadline passed' }; break; }
    const next = link.next;
    const afterFinal = next === null ? undefined : async (a: AttemptApi): Promise<void> => {
      const now = ports.now ?? Date.now;
      const t0 = now();
      const rec: StepRecord = { id: `->${next.id}`, mode: 'real', pre: 'none', post: 'none', actions: [], stampDiff: [], ms: 0 };
      try {
        if (link.on === 'leave') {
          const r = await a.sh(`goto step ${next.id} ${next.step0}`, rec.id);
          rec.actions.push(redactSecrets(`shard goto step ${next.id} ${next.step0} => ${describeResult(r)}`));
        }
        const r = await a.until(['tracked', next.id], CHAIN_TRACK_MS, rec.id);
        rec.post = r.status === 'PASS' ? 'pass' : 'fail';
        if (r.status === 'PEND') throw new GuideFailure(rec.id, 'env', `assert tracked ${next.id}: ${describeResult(r)} (the server's quest rows are still loading)`);
        if (r.status !== 'PASS') throw new GuideFailure(rec.id, 'content', `after ${plan.guideId} (${link.on}) the server tracks something else than ${next.id}: ${describeResult(r)}`);
      } catch (e) {
        if (rec.post === 'none') rec.post = 'fail';
        throw e;
      } finally {
        rec.ms = now() - t0;
        a.record(rec); // kept on failure too: the report shows which hand-over failed and what it did
      }
    };
    try {
      // The first guide of a chain resets every listed guide, so it erases the gate stamps of every listed guide's NPCs too.
      const chainErases = i === 0 && o.gateStamps ? [...new Set(ids.flatMap((id) => o.gateStamps!(id)))].sort() : [];
      const rec = await runPlan(plan, ports, { ...o, names, gateStamps: retryGate(i), setupOverride: withGateErases(chainSetup(plan, i === 0, ids), chainErases), afterFinal });
      guides.push(rec);
      o.onProgress?.(guides, [...ids.slice(i + 1).map((id) => recordKey(id, o.repeat)), ...laterRounds], null);
      if (rec.result !== 'pass' && rec.result !== 'wired') stoppedBy = `${rec.id} (${rec.result})`;
    } catch (e) {
      if (!(e instanceof AbortBatch)) throw e;
      aborted = { guide: recordKey(link.id, o.repeat), reason: e.message };
      break;
    }
  }
  return { aborted, stoppedAt: i };
}
