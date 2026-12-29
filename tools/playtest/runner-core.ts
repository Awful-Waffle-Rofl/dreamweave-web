/**
 * The guide-agnostic parts of an automated live playtest run: the exit codes, the port types, the step runner (`within`, `makeStepRunner`,
 * `expect`, `makeReachNpc`), the failure-dump helper and the attach diagnostics. tools/playtest/phase0-gate-lib.ts builds the Phase 0 gate on them
 * and re-exports them; tests/verify-playtest-shard-control.ts drives them with fakes.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { drawOneFrame } from '../lib/draw-one-frame.ts';
import type { ReplyStatus, ShardControl, ShardResult } from './shard-control.ts';
import { describeResult, SenderUnavailable, ShardTimeout } from './shard-control.ts';
import type { FightScene, LootPhases } from './fight.ts';
import type { WalkStopReason } from '../../packages/renderer/src/agent/types.ts';
import type { LeverPoint } from './lever-doors.ts';

/** DATA_GAP (5): no guide failed, but at least one ended `data-gap` (missing world data; fix the guide step). NOTHING_VERIFIED (4): a run selected guides and none held (every one was skipped); run-guides only. */
export const EXIT = { PASS: 0, STEP_FAILED: 1, SETUP: 2, WRONG_BUILD: 3, NOTHING_VERIFIED: 4, DATA_GAP: 5, PREFLIGHT_SKIP: 10 } as const;

/** What the page says it is (meta stamps from tools/lib/agent-build.ts and edition-html.mjs, and the runtime switch). */
export interface BuildIdentity {
  edition: string | null;
  agent: string | null;
  apiExposed: boolean;
  /** `document.documentElement.dataset.dwAgentApi`. */
  apiDataset: string | null;
  /** `typeof window.acDebug.sendChat === 'function'`: the page can send the bot's `@test` lines (dev server, or `?debug` on a URL-overrides build). */
  canSend: boolean;
}

/** The agent side: walking, using and giving through tools/ac-agent. Each returns the tool's text and whether it succeeded. */
/** AgentPort.loot's options as ONE object (F13 adds `unlock`); the page's `loot` takes the same fields. */
export interface LootPortOptions { max?: number; expectItem?: boolean; unlock?: boolean }

/** A place the next action walks to (the full cell id and the landblock-local point): the trip's route ends there instead of at the server's own spot. */
export interface TravelGoal { cell: number; x: number; y: number; z: number }

export interface AgentPort {
  /** The newest page event now, and whether a death was among the events after one: absent on a port that cannot read the page's events. */
  deathMark?(): Promise<number | null>;
  diedSince?(mark: number): Promise<boolean>;
  /**
   * The run's side of the walks' blocker fights: `leftMs` bounds them (no fight or walk again starts once it is spent, and a fight is cut there) and `note`
   * takes one line per fight for the run record. A `walkTo` / `walkToPoint` that creatures hold clears them and walks again unless `clear` is false; `onFight`
   * says up to how long a fight about to start may take, for a caller with a time limit of its own. Optional: a port without it never fights on a walk.
   */
  walkHooks?(hooks: WalkHooks): void;
  /**
   * `target` is a name, a place or a guid as `#hex` (lever-doors `guidTarget`); `opts.within` is how near (m) the walk ends, unset: the port's own default (3 m); `opts.timeoutS` is the walk's timeout, unset: 60 s.
   * `reason` is the walk's structured stop (AgentApi.walkTo): a door no Use opens (`lever-only`) or one the key and lockpick ladder could not open (`locked-door`).
   * `opts.line`: the walk keeps going until the line of fire to the target is open (the walker's `line`); the fight walk-in asks for it, every other walk does not.
   * `noLine` on the answer: the walk arrived (`ok`) but the target still cannot be hit from there (a wall between), as the walker says on arrival.
   */
  walkTo(target: string, opts?: { within?: number; timeoutS?: number; line?: boolean; clear?: boolean; onFight?: (maxMs: number) => void }): Promise<{ ok: boolean; text: string; reason?: WalkStopReason; noLine?: boolean }>;
  use(target: string): Promise<{ ok: boolean; text: string }>;
  /** Examine an object (the ac_appraise tool); `self` is the character. Optional: the run setup needs it to aim `@setproperty` (run-setup.ts). */
  appraise?(target: string): Promise<{ ok: boolean; text: string }>;
  give(item: string, target: string): Promise<{ ok: boolean; text: string }>;
  /** Use one pack item on another (the ac_use_on tool, AgentApi.useOnReported): the answer carries what chat said. Absent: a port that cannot combine. */
  useOn?(item: string, target: string): Promise<{ ok: boolean; text: string }>;
  /** Peace stance (ac_combat_mode peace): the server crafts only out of combat unless it is set otherwise. */
  peace?(): Promise<{ ok: boolean; text: string }>;
  /** Attack a creature (the ac_attack tool: runs up, swings until it dies, you stop, or the timeout). */
  attack(target: string): Promise<{ ok: boolean; text: string }>;
  /**
   * Follow the route a preceding `/test navto` set up (the ac_travel tool, agent TEST build only), for at most `timeoutMs`. `reason` is the follower's typed failure
   * reason (`stuck`, `timeout`, `noroute`, ...) and `elapsedMs` the trip's time, when the tool reported them. `arriveIn` (landblock ids): the trip is done as soon as the body stands in one.
   * `goal`: the next action's own place (see `TravelGoal`): the route's last walk goes there, as one walk, instead of to the server's spot.
   */
  travel(timeoutMs: number, arriveIn?: number[], goal?: TravelGoal): Promise<{ ok: boolean; text: string; reason?: string | null; elapsedMs?: number; blocker?: WalkStopReason }>;
  /** Pick up the ground item called `item` (the ac_pick_up tool: it walks the last metres and waits for the server's answer). */
  pickUp(item: string): Promise<{ ok: boolean; text: string }>;
  /**
   * Strict lever doors (tools/playtest/lever-doors.ts; optional, a port without them cannot work a lever): walk to a playbook position (landblock-local, with its cell), stopping
   * within `within` metres, and read a door's state in the client's own view (true open, false shut, null not in view).
   */
  walkToPoint?(point: LeverPoint, within: number, timeoutMs?: number, opts?: { onFight?: (maxMs: number) => void }): Promise<{ ok: boolean; text: string; reason?: WalkStopReason }>;
  /**
   * Wait until the world is up and stable after a portal (screen `world`, position still, zone known), at most `timeoutMs`. Optional: absent, a baked walk starts at once. The
   * server's navto is used when this says the world is not ready (the body is still in portal space, or the zone feed has not answered).
   */
  waitSettled?(timeoutMs: number): Promise<{ ready: true } | { ready: false; why: string }>;
  /** Stop the walk the character is on (the page's stopMoving). Optional: a baked walk that is still running when the daemon answers is stopped with it. */
  stopMoving?(): Promise<void>;
  /**
   * Where the body stands, as a landblock-local point with its cell (the frame of `walkToPoint`), or null when the page cannot say. Optional: a port without it never walks by
   * baked spawn (spawn-walk.ts), the server's navto is used.
   */
  bodyAt?(): Promise<LeverPoint | null>;
  /** The monsters and NPCs the page sees around the body now (observe's `nearby`: name, kind, and `dying`), or an empty list. Optional: absent, a baked walk keeps the spawn's own wcid. */
  creaturesNear?(): Promise<Array<{ name: string; kind: string; dying?: boolean }>>;
  /**
   * The objects the page sees around the body now, nearest first, with the guid and (when the client knows it) the weenie class id: how an agent action aims at ONE object of a
   * plan's wcid when several visible objects share its name (a name resolves to the nearest). `dist` is the horizontal distance from the body in metres and `dz` the height
   * difference; `bearing` is the compass bearing from the body in degrees (0 north, 90 east) and `clearable` is the page's own verdict that a fight may kill it to clear its way (AgentApi.clearableMonster). With `opts.engage`, each `clearable` object also carries the verdict of Auto Fight's own engage rule (the page's `engageVerdicts`): `engages` true or false, and `notEngaging` the page's reason when false ("no line of fire (blocked 1 m along it by a wall)", "out of range ..."); both absent when the page cannot say (no run going, an older page). Resolves to undefined when there is no agent daemon to ask. Optional: absent, the action resolves by name, as before.
   */
  objectsNear?(opts?: { engage?: boolean }): Promise<Array<{ guid: number; name: string; kind: string; wcid?: number; dist: number; bearing?: number; dz?: number; dying?: boolean; clearable?: boolean; engages?: boolean; notEngaging?: string }> | undefined>;
  /**
   * Auto Fight's own engage rule asked of the page for these guids (AgentApi.engageVerdicts): guid to null when the rule would engage it, else the reason it would not (engage.ts: `no line of
   * fire ...`, `out of range ...`, `another player's pet`, or `not in view`). Null as a whole when no Auto Fight run is going. Optional: absent (an older page or a test port), no verdict is
   * read and a present creature that is not engaged is not walked to.
   */
  engageVerdicts?(guids: number[]): Promise<Record<string, string | null> | null>;
  /**
   * The melee approach Auto Fight is watching, as the page's structured value (its `approachState`, no log text): the committed target's `guid`, its `dist`, whether it is `inReach`
   * (within melee reach), how long the approach has shown no progress (`stuckMs`: no nearer, no blow, no health change, body not walking) and its `stalls`. Null when the page has no fresh
   * reading (no run, a ranged or caster stance, a walk round something); also null for an older page without the call. Optional: absent, a held fight is told only by its own clock (FIGHT_HELD_MS).
   */
  approachState?(): Promise<{ guid: number; dist: number; inReach: boolean; stuckMs: number; stalls: number } | null>;
  /** The walking route's length in metres from the body to each point along the cell graph (the page's `routeLengths`), null for one it cannot measure. Optional: absent, spawns are ranked by straight distance. */
  routeLengths?(points: readonly LeverPoint[]): Promise<Array<number | null>>;
  doorOpen?(guid: number): Promise<boolean | null>;
  /** Whether the client lists object `guid` now (held and not let go); null with no daemon, and a failed `observe` throws, as `doorOpen`'s does (lever-doors.ts). */
  inView?(guid: number): Promise<boolean | null>;
  /**
   * Tell the page which doors the playbook's data names an opener for (its `dataOpenerDoors`, AgentApi.setDataOpenerDoors): with the set the walker never plans through a shut
   * door that won't open by hand and is not in it (a wall), and ends lever-only at one that is. A null list clears it (sent when an attempt ends and by any run that is not strict with the map, so a set never outlives its run on a kept page). Answers the count the page holds (null: no daemon to tell); an error is the caller's to log. Optional: absent (an older page), the walker keeps its
   * normal-play behaviour.
   */
  dataOpenerDoors?(guids: number[] | null): Promise<number | null | void>;
  /**
   * Switch the page's bigger standing-search slice on or off (AgentApi.setPlaytestSearchSlice, 0.7 of a frame up to 50 ms instead of the normal-play 0.4 and 25 ms). A strict run
   * sends `true` where it tells the page its door data and `false` when the attempt ends, so the bigger slice never outlives its run on a kept page or reaches a player.
   */
  playtestSearchSlice?(on: boolean): Promise<boolean | null | void>;
  /** At the start of each attempt: the page forgets what earlier attempts taught its walker (AgentApi.forgetWalkerMemory). */
  forgetWalkerMemory?(): Promise<boolean | null | void>;
  /** Sleep until chat arrives (or the timeout); informational, never a pass condition. */
  waitChat(seconds: number): Promise<{ ok: boolean; text: string }>;
  /**
   * Auto Fight through the HUD's own entry (the ac_autoplay tool, agent TEST build only), never a click. Returns once the run is going (or refused);
   * both modules off stops it. `questTarget` (creature names or weenie class ids) is ANDed with the engage filter for the run and cleared when it stops.
   * `stopReason` is the controller's last stop (`died`, `no-weapon`, `thread`, `teleport`, `takeover`, `fault`, `player`), `targetDied` how many fought
   * quest targets died since the run was started (a start while one is going keeps the count). Strict playtest: step 5 owns this shape.
   */
  autoplay(opts: { attack: boolean; nav: boolean; questTarget?: Array<string | number> }): Promise<{ ok: boolean; stopReason?: string; targetDied?: number; blows?: number; message?: string }>;
  /**
   * Hold or carry on the Auto Fight run that is going (the ac_autoplay tool's `hold`), with no stop and no new start: the loadout and the weapon pick are not gathered again.
   * Optional: a port or page without it is answered with the full stop and start. `held` is true while the run is held; `ok: false` means no run is going to hold or resume
   * (it stopped, or a start is in flight), and the caller starts it afresh for that loot only; `unsupported: true` is a page that cannot hold at all (the caller stops asking).
   */
  hold?(mode: 'pause' | 'resume'): Promise<{ ok: boolean; held?: boolean; unsupported?: boolean; stopReason?: string; targetDied?: number; blows?: number; message?: string }>;
  /** Open the corpse or chest `container` (a guid) and take the items whose names match the regex `match` (the ac_loot tool); `taken` is the guids that reached the pack; `phases` is where the time went (AgentApi.loot). `opts` is ONE options object (`max`: take at most that many items, which the strict fight loot needs one of; `expectItem`: a sure drop is expected, so an empty or no-match listing is reopened once); a bare number is `{ max }`. `listed` / `unnamed` / `notTried` are the container's listing facts. */
  loot(container: number, match: string, opts?: LootPortOptions | number): Promise<{ ok: boolean; taken?: number[]; message?: string; phases?: LootPhases; listed?: number; unnamed?: number; notTried?: string[]; locked?: boolean }>;
  /**
   * The containers (chests, not corpses) the page sees around the body now, nearest first: guid, name and distance in metres. Optional: a port without it cannot take an item out of a chest (the
   * strict `takeFrom` fails, saying so). `loot` on one of these opens it; with `opts.unlock` a locked one is unlocked first with a key in the pack, else a lockpick (`locked: true` when neither opens it).
   */
  containersNear?(): Promise<Array<{ guid: number; name: string; dist: number }>>;
  /**
   * Open the shop of the vendor `target` (its name or `#guid`), walking up to it (the ac_vendor tool), and read its window and the character's pyreals. Optional: a port
   * without it cannot buy (the strict `buy` fails, saying so).
   */
  openShop?(target: string): Promise<{ ok: boolean; text: string; shop?: ShopView; purse?: number }>;
  /** Buy `amount` of the open shop's row `item` (`#guid`) from `vendor` (the ac_buy tool, which waits for the result and says why nothing was bought). */
  buy?(item: string, amount: number, vendor: string): Promise<{ ok: boolean; text: string }>;
  /**
   * What is around the character right now (the page's observe: nearby corpses, the selected target, whether the character is dead), or null when the page
   * answered nothing usable. Strict fight-and-loot watches it for a new corpse of the creature, for an engagement, and for death.
   */
  scene(): Promise<FightScene | null>;
  /** Wield or wear an item from the pack by name (the ac_equip tool); `slot` is the paperdoll slot (`ammo`, ...). The strict kit weapon is equipped this way after setup. */
  equip(item: string, slot?: string): Promise<{ ok: boolean; text: string }>;
  /** The character sheet text (the ac_character tool): its Trained and Specialized skill lines choose the strict kit. */
  characterSheet(): Promise<string>;
}

/** An open shop window, as far as the runner reads it (AgentVendor): what it lists, the price of one, and the money it takes. */
export interface ShopView {
  name: string;
  guid: number;
  currency: string;
  items: Array<{ guid: number; name: string; price: number }>;
}

/** Everything a runner (the Phase 0 gate, a playbook executor) needs from the outside world. */
export interface RunnerPorts {
  control: Pick<ShardControl, 'call' | 'until' | 'recentChat'>;
  agent: AgentPort;
  readIdentity(): Promise<BuildIdentity>;
  /** Save a screenshot and the chat tail under the run directory; returns the directory (or null when it could not). */
  dumpFailure(step: string, detail: string, chat: string[]): Promise<string | null>;
  log(line: string): void;
  sleep?(ms: number): Promise<void>;
  /** Appended to a meta-stamp wrong-build message (`wrongBuildHint`); empty or absent for none. */
  buildHint?: string;
}

export interface StepResult { name: string; ok: boolean; detail: string; ms: number }
export interface RunResult { exit: number; message: string; steps: StepResult[]; dumpDir: string | null }

export class StepFailure extends Error {
  constructor(readonly name: string, message: string, readonly exit: number = EXIT.STEP_FAILED) { super(message); }
}

/** A running step's handle: the runner sets `cancelled` when the step times out, and the step records what it last saw in `last`. */
export interface StepCtx { cancelled: boolean; last: string; extend?(ms: number): void }

/** What a port's walks are told by the run (AgentPort.walkHooks). */
export interface WalkHooks { leftMs(): number; note(line: string): void; /** A monster a walk's fight killed. */ killed?(kill: { name: string; guid: number; wcid?: number; corpse?: number }): void }

/** Run `run(ctx)`; after `ms` mark it cancelled and reject with the step name and the last thing it recorded. `ctx.extend` moves that moment later (a fight on a walk). */
export async function within<T>(name: string, ms: number, run: (ctx: StepCtx) => Promise<T>): Promise<T> {
  const ctx: StepCtx = { cancelled: false, last: '' };
  let t: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => {
    let limit = ms;
    const t0 = Date.now();
    const fire = (): void => { ctx.cancelled = true; rej(new StepFailure(name, `step "${name}" timed out after ${limit} ms${ctx.last ? `; last: ${ctx.last.slice(0, 300)}` : ''}`)); };
    t = setTimeout(fire, ms);
    ctx.extend = (more) => { if (!(more > 0) || ctx.cancelled) return; limit += more; clearTimeout(t); t = setTimeout(fire, t0 + limit - Date.now()); };
  });
  try { return await Promise.race([run(ctx), timeout]); } finally { if (t) clearTimeout(t); }
}

export function expect(name: string, r: ShardResult, ...want: ReplyStatus[]): ShardResult {
  if (!want.includes(r.status)) throw new StepFailure(name, `${name}: wanted ${want.join('/')}, got ${describeResult(r)}`);
  return r;
}

export interface RunnerTimeouts { stepMs: number; eventuallyMs: number }
/** Phase 0 names for the generalised types, kept so existing importers work. */
export type GatePorts = RunnerPorts;
export type GateResult = RunResult;
export type GateTimeouts = RunnerTimeouts;
export const DEFAULT_TIMEOUTS: RunnerTimeouts = { stepMs: 90_000, eventuallyMs: 20_000 };

/**
 * A step runner bound to `steps` (it appends one StepResult per step). `step(name, fn)` logs, times the step out after `to.stepMs`, and on failure
 * throws a StepFailure carrying the exit code: a page that cannot send chat is a setup problem, never a quest failure; a ping that nobody answers is too.
 */
export function makeStepRunner(p: Pick<RunnerPorts, 'log'>, steps: StepResult[], to: RunnerTimeouts): (name: string, fn: (ctx: StepCtx) => Promise<string>) => Promise<void> {
  return async (name, fn) => {
    const t0 = Date.now();
    p.log(`[gate] ${name} ...`);
    try {
      const detail = await within(name, to.stepMs, fn);
      steps.push({ name, ok: true, detail, ms: Date.now() - t0 });
      p.log(`[gate] ${name} ok: ${detail}`);
    } catch (e) {
      const msg = e instanceof StepFailure ? e.message : e instanceof ShardTimeout ? `${name}: ${e.message}` : `${name}: ${(e as Error).message ?? String(e)}`;
      steps.push({ name, ok: false, detail: msg, ms: Date.now() - t0 });
      p.log(`[gate] ${name} FAILED: ${msg}`);
      const exit = e instanceof StepFailure ? e.exit : e instanceof SenderUnavailable || (e instanceof ShardTimeout && name === 'ping') ? EXIT.SETUP : EXIT.STEP_FAILED;
      throw e instanceof StepFailure ? e : new StepFailure(name, msg, exit);
    }
  };
}

/** The longest one walk of `reachNpc` runs: the port's default `timeoutS` for `walkTo`. */
export const NPC_WALK_MS = 60_000;

/**
 * `reachNpc(ctx, what, act)`: walk to the NPC (by `npcName`) and use or give, retrying while the teleport settles and the object list fills.
 * Stops calling the agent once the step is cancelled.
 */
export function makeReachNpc(p: Pick<RunnerPorts, 'agent' | 'sleep'>, npcName: string): (ctx: StepCtx, what: string, act: () => Promise<{ ok: boolean; text: string }>) => Promise<string> {
  const sleep = p.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return async (ctx, what, act) => {
    for (let i = 0; i < 6; i++) {
      if (ctx.cancelled) throw new StepFailure(what, `${what} cancelled`);
      // A fight on the way moves the step's limit by the fight and by the walk that follows it.
      const w = await p.agent.walkTo(npcName, { onFight: (ms) => ctx.extend?.(ms + NPC_WALK_MS) });
      if (w.ok) {
        if (ctx.cancelled) throw new StepFailure(what, `${what} cancelled`);
        const a = await act();
        if (a.ok) return a.text.slice(0, 160);
        ctx.last = `${what}: ${a.text}`;
      } else ctx.last = `walk_to: ${w.text}`;
      await sleep(2000);
    }
    throw new StepFailure(what, `${what} did not succeed after 6 tries; last: ${ctx.last.slice(0, 300)}`);
  };
}

/** `YYYY-MM-DDTHH-MM-SS-mmmZ`, for a run directory name. */
export const utcStamp = (): string => new Date().toISOString().replace(/[:.]/g, '-');

/** The slice of a Playwright page the failure dump uses. */
export interface ScreenshotPage { screenshot(o: { path: string }): Promise<unknown>; url?(): string; evaluate?(fn: string): Promise<unknown> }

/** A `RunnerPorts.dumpFailure` that writes failure.txt, chat-tail.txt and screenshot.png under `runDir`. */
export function makeDumpFailure(page: ScreenshotPage, runDir: string): RunnerPorts['dumpFailure'] {
  return async (step, detail, tail) => {
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'failure.txt'), `step: ${step}\n${detail}\n`);
    writeFileSync(join(runDir, 'chat-tail.txt'), tail.join('\n') + '\n');
    // A norender page never draws its world canvas by itself: ask for one frame first (a no-op on any other page).
    if (page.url && page.evaluate) await drawOneFrame(page as { url(): string; evaluate(fn: string): Promise<unknown> });
    await page.screenshot({ path: join(runDir, 'screenshot.png') }).catch(() => undefined);
    return runDir;
  };
}

/** Masks every `password=<value>` and `password%3D<value>` (any case, any number of them) in `text`; the value runs to the next `&`, quote, space or end. A JSON-style `"password":"<value>"` (either quote) is masked too. */
export function redactSecrets(text: string): string {
  return text.replace(/(password(?:=|%3D))[^&\s"'<>]*/gi, '$1***').replace(/(["']password["']\s*:\s*["'])[^"']*(["'])/gi, '$1***$2');
}

/** The slice of a Playwright page the attach diagnostics use. */
export interface DiagPage { url(): string; evaluate(js: string): Promise<unknown> }

/** Runs in a page: reports only the origin and path (never the query, which carries the login), whether the agent API is on, and who `self()` names. */
export const ATTACH_PROBE_JS = '(() => { const a = window.__acAgent; const me = a && a.self && a.self(); return JSON.stringify({ at: location.origin + location.pathname, api: !!a, self: me ? me.name : null }); })()';

/** The daemon's own tab test (a game tab carries ?ace or ?agent); diagnostics list only these from an attached browser, so a user's other tabs stay out. */
export const isGameTabUrl = (url: string): boolean => {
  const q = url.split('#')[0]!;
  const i = q.indexOf('?');
  return i >= 0 && /(^|&)(ace|agent)(=|&|$)/.test(q.slice(i + 1));
};

export const ATTACH_DIAGNOSTICS_LIMIT_MS = 20_000;
export const ATTACH_CONNECT_TIMEOUT_MS = 5_000;

/**
 * What the daemon's tab search would have seen after a failed attach: the gate's own page, the recent page notes, and every game tab the CDP
 * connection lists, each with {@link ATTACH_PROBE_JS}. The whole thing is bounded by `limitMs` (a page that never answers cannot hold the failure
 * report back: what was gathered so far is returned, with a timeout line) and every line passes through {@link redactSecrets}.
 * `listPages` opens the CDP connection (the caller gives it a connect timeout) and returns its pages with a `close`.
 */
export async function collectAttachDiagnostics(
  own: DiagPage, notes: string[], listPages: () => Promise<{ pages: DiagPage[]; close: () => Promise<unknown> }>, limitMs = ATTACH_DIAGNOSTICS_LIMIT_MS,
): Promise<string> {
  const lines: string[] = [];
  const probe = (p: DiagPage): Promise<string> => p.evaluate(ATTACH_PROBE_JS).then((v) => String(v), (e: unknown) => `evaluate failed: ${e instanceof Error ? e.message : String(e)}`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closer: (() => Promise<unknown>) | undefined;
  let finished = false;
  const work = (async () => {
    lines.push(`[gate] attach diagnostics: the gate's own page: ${await probe(own)}`);
    lines.push(`[gate] page notes (${notes.length}):`, ...notes.map((n) => `[gate]   ${n}`));
    const conn = await listPages();
    closer = conn.close;
    if (finished) { await conn.close().catch(() => undefined); return; }
    const tabs = conn.pages.filter((p) => isGameTabUrl(p.url()));
    lines.push(`[gate] attach diagnostics: the CDP connection lists ${conn.pages.length} page(s), ${tabs.length} game tab(s)`);
    for (const p of tabs) {
      let at = '?';
      try { const u = new URL(p.url()); at = u.origin + u.pathname; } catch { /* keep ? */ }
      lines.push(`[gate]   tab ${at}: ${await probe(p)}`);
    }
  })();
  const limit = new Promise<'limit'>((r) => { timer = setTimeout(() => r('limit'), limitMs); });
  try {
    const outcome = await Promise.race([work.then(() => 'done' as const), limit]);
    if (outcome === 'limit') lines.push(`[gate] attach diagnostics: gave up after ${Math.round(limitMs / 1000)} s (what is above is all that answered)`);
  } catch (e) {
    lines.push(`[gate] attach diagnostics failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    finished = true;
    if (timer) clearTimeout(timer);
    work.catch(() => undefined);
    if (closer) void closer().catch(() => undefined);
  }
  return redactSecrets(lines.join('\n'));
}
