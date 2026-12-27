/**
 * DreamWeave fork, agent TEST build only: `window.__acAgent.travel(indicator, opts)`, the route follower (travelController.ts) driven through the headless
 * agent runtime (travelHost.ts). The playtest executor (tools/playtest/executor.ts) sends the server verb `/test navto ...` first, which makes indicator 0
 * point at a test destination, then calls this to ask for a route and walk it. The trip arrives by its own walk (navFeed.ts startNav `autoPlay`).
 *
 * Owner ruling: the follower has no player entry point. This module is imported by main.ts only inside the `DW_AGENT_BUILD && exposeApi` branch (the one
 * that assigns `window.__acAgent`), so a player bundle drops it; `agentTravelMarker` below is the literal tools/check-built-assets.mjs and
 * tools/agent-build-proof.sh look for, and its absence from a player bundle is what proves the follower stayed out of it.
 *
 * It returns the controller's TravelOutcome as plain data (`result`, `reason`, `stepsDone`, `elapsedMs`, `lastStep`, `detail`), so the daemon's /call can
 * carry it as JSON. It never throws: a missing nav session is a `failed` outcome (`noroute`).
 */
import type { AgentApi } from '../../agent/AgentApi.js';
import type { NavState } from '../nav/navStore.js';
import type { NavSendEvent } from '../nav/navFeed.js';
import { NavClearReason, NavStepKind } from '../nav/navWire.js';
import { stepPoint } from '../nav/navFollow.js';
import { TravelController, type TravelHost, type TravelOutcome } from './travelController.js';
import { killOf, type BlockerFight, type BlockerKill } from './blockerFight.js';
import { createAgentTravelHost } from './travelHost.js';

/** The slice of a NavSession (nav/wireNav.ts) a trip needs. */
export interface AgentTravelNav {
  store: { readonly state: NavState; subscribe(fn: () => void): () => void };
  feed: {
    startNav(indicator: number, from?: string, autoPlay?: boolean, testTarget?: boolean): boolean;
    stopNav(from?: string): unknown;
    takeOver(): void;
    walkArrived(): void;
    portalRefused(): boolean;
    /** The feed's send report (navFeed.ts NavFeed.onSend): the trace sets it for the length of a trip. Absent on a feed that has none. */
    onSend?: ((e: NavSendEvent) => void) | null;
  };
}

/** A nav Portal step names the portal standing within this of it (metres, 3D). */
export const PORTAL_STEP_MATCH_M = 6;

/** How often a trip's trace samples the character's position (ms). */
export const TRACE_POSITION_MS = 500;

/**
 * One line of a trip's trace (`tools/playtest` saves them as travel-trace.jsonl). `ms` counts from the trip's start.
 *  - `trip`: `start` (indicator, budget, the nav state held) and `end` (the outcome).
 *  - `pos`: where the character is (`cell` hex, global metres), about every TRACE_POSITION_MS; `none` when the page cannot say.
 *  - `nav`: the nav store changed: `kind` of the new state, its `indicator`, `step` (0-based) of `total` for a route, `reason` (the clear reason's name) for a cleared one.
 *    A route also says what its current step is: `label`, `stepKind` (walk/portal/talk/recall/gem), `cell` (hex), the step's `point` (global metres) and `toCell` (hex, 0 for a walk).
 *  - `use`: one use of a portal (routeNodes runUseStep) or its walk-in: `portal` (name) and `guid`, `ev` (`use` or `walk-in`), the server's `reply` text, `distM` (3D, to the portal) and whether portal space began.
 *  - `send`: a Start, Stop or Subscribe the nav feed was asked to send, by `from` (travel, questDirections, questsPinsPanel, ...); `sent` false means it was refused (`why`).
 */
export interface TravelTraceEvent { k: 'trip' | 'pos' | 'nav' | 'send' | 'use'; ms: number; [field: string]: unknown }

export interface AgentTravelOptions {
  /**
   * The trip's HARD CEILING, ms (not its expected length). When it passes the trip is cancelled and the outcome is `failed` with reason
   * `timeout`. Default DEFAULT_AGENT_TRAVEL_MS (10 min). A trip that keeps making progress runs up to it; one that stops making progress
   * fails sooner, after the controller's progress window (travelController.ts `progressMs`, 90 s).
   */
  timeoutMs?: number;
  /**
   * Do not start a trip: wait for the one most recently started here and answer its outcome (a failed `noroute` when none was). The
   * ac_travel tool joins after the daemon answered "still in progress" (a call is held at most DAEMON_REPLY_MS), so a trip may outlast one call.
   */
  join?: boolean;
  /**
   * Landblock ids the trip is for (an "enter an area" step): it ends `arrived` the moment the character stands in one, after a portal or part of the way through a walk,
   * instead of walking on to the server's spot (travelController.ts TripOptions.arriveIn). Non-numbers are dropped.
   */
  arriveIn?: number[];
  /** The caller set the indicator's target itself (the playtest runner's `/test navto`): the trip is judged by the route and the walk, not by any pin. */
  testTarget?: boolean;
  /** The trip's own exact target (travelController.ts TripOptions.goal): the route's last walk goes there instead of to the server's spot. Dropped unless a cell and three finite numbers. */
  goal?: { cell: number; x: number; y: number; z: number };
}

export interface AgentTravelDeps {
  api: AgentApi;
  /** The current nav session (it is replaced on a re-login), or null when the world has none. */
  nav(): AgentTravelNav | null;
  now?(): number;
  /** Schedules `fn` after `ms`; returns the cancel. Default setTimeout. */
  after?(fn: () => void, ms: number): () => void;
  log?(text: string): void;
  /** Called once with a reader of whether a trip is running now (the controller's `running`), for code that must not touch a route the follower owns (quest Directions). */
  publishRunning?(running: () => boolean): void;
  /** Receives the trip's trace events (see TravelTraceEvent); absent: nothing is traced. */
  trace?(ev: TravelTraceEvent): void;
  /**
   * A host other than the agent runtime's (tests). `hooks` are what the default host is given: `trace` puts a `use` event into the running trip's trace
   * and `portalLanding` reads where a portal lands from the nav route's own portal steps.
   */
  makeHost?(api: AgentApi, hooks: AgentTravelHostHooks): TravelHost;
}

export interface AgentTravelHostHooks {
  trace(ev: { k: 'use'; [field: string]: unknown }): void;
  portalLanding(portal: { guid: number; name: string }, at: { x: number; y: number; z: number }, peers: Array<{ guid: number; at: { x: number; y: number; z: number } }>): number | null;
  /** The current trip's number (a new one for every trip): what a hop learns about a portal is forgotten when it changes. */
  tripEpoch(): number;
  /** A walk of the trip fought what held it: the line goes into the trip's outcome (`cleared`). */
  onCleared(line: string, fight: BlockerFight): void;
}

export type AgentTravelFn = (indicator?: number, opts?: AgentTravelOptions) => Promise<TravelOutcome>;

/**
 * The default trip ceiling: the planner's TRAVEL_TIMEOUT_MS (tools/playtest/planner.ts) and ac_travel's MAX_TRAVEL_S. Chosen as the longest
 * a progressing trip is plausibly worth: the longest one measured (a 5-step trip, 731 m + 2 portals + 367 m, 2026-12-17) needed about 190 s.
 */
export const DEFAULT_AGENT_TRAVEL_MS = 600_000;

/** The literal a built test bundle carries and a player bundle must not (see the header). Also the log prefix. */
export const agentTravelMarker = 'dwAgentTravel';

/** The console line the page prints for one trace event; the playtest runner's PageLog (tools/playtest/evidence.ts) reads exactly this shape back. */
export const traceConsoleLine = (ev: TravelTraceEvent): string => `[AC:Agent] [${agentTravelMarker}] trace ${JSON.stringify(ev)}`;

const defaultAfter = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms);
  return () => { clearTimeout(t); };
};

const r2 = (n: number): number => Math.round(n * 100) / 100;

/** What the nav store holds, as the fields a `nav` trace line carries. */
function navFields(st: NavState): Record<string, unknown> {
  switch (st.kind) {
    case 'route': {
      const cur = st.steps[st.current];
      const hex = (n: number): string => `0x${(n >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
      const at = cur ? stepPoint(cur) : null;
      return {
        kind: 'route', indicator: st.indicator, step: st.current, total: st.steps.length,
        ...(cur && at ? { label: cur.label, stepKind: NavStepKind[cur.kind]?.toLowerCase() ?? cur.kind, cell: hex(cur.cell), point: { x: r2(at.x), y: r2(at.y), z: r2(at.z) }, toCell: hex(cur.toCell) } : {}),
      };
    }
    case 'pending': return { kind: 'pending', indicator: st.indicator };
    case 'cleared': return { kind: 'cleared', indicator: st.indicator, reason: NavClearReason[st.reason] ?? st.reason };
    default: return { kind: st.kind };
  }
}

/** Starts tracing one trip; the returned function ends it (cancels the sampler, unhooks, writes the `trip end` line). */
function startTrace(d: AgentTravelDeps, nav: AgentTravelNav, emit: (ev: TravelTraceEvent) => void, now: () => number, after: (fn: () => void, ms: number) => () => void, indicator: number, budgetMs: number): ((out: TravelOutcome | null) => void) & { put: (ev: { k: TravelTraceEvent['k']; [field: string]: unknown }) => void } {
  const t0 = now();
  const put = (ev: { k: TravelTraceEvent['k']; [field: string]: unknown }): void => { try { emit({ ...ev, ms: Math.round(now() - t0) }); } catch { /* a trace must never break a trip */ } };
  const sample = (): void => {
    let me: ReturnType<AgentApi['self']> | null = null;
    try { me = typeof d.api.self === 'function' ? d.api.self() : null; } catch { me = null; }
    if (me) put({ k: 'pos', cell: me.cell, x: r2(me.pos.x), y: r2(me.pos.y), z: r2(me.pos.z) });
    else put({ k: 'pos', none: true });
  };
  put({ k: 'trip', ev: 'start', indicator, budgetMs, ...navFields(nav.store.state) });
  sample();
  let cancelSample: () => void = () => {};
  let live = true;
  const loop = (): void => { cancelSample = after(() => { if (!live) return; sample(); loop(); }, TRACE_POSITION_MS); };
  loop();
  const unsub = nav.store.subscribe(() => put({ k: 'nav', ...navFields(nav.store.state) }));
  const feed = nav.feed;
  const prevSend = feed.onSend ?? null;
  feed.onSend = (e) => { put({ k: 'send', op: e.op, from: e.from, ...(e.indicator !== null ? { indicator: e.indicator } : {}), sent: e.sent, ...(e.why ? { why: e.why } : {}) }); prevSend?.(e); };
  const end = (out: TravelOutcome | null): void => {
    live = false;
    cancelSample();
    unsub();
    feed.onSend = prevSend;
    sample();
    put(out ? { k: 'trip', ev: 'end', result: out.result, reason: out.reason, stepsDone: out.stepsDone, detail: out.detail.slice(0, 200) } : { k: 'trip', ev: 'end', result: 'threw' });
  };
  return Object.assign(end, { put });
}

const failed = (detail: string): TravelOutcome => ({ result: 'failed', reason: 'noroute', stepsDone: 0, elapsedMs: 0, lastStep: null, detail });

export function makeAgentTravel(d: AgentTravelDeps): AgentTravelFn {
  const now = d.now ?? ((): number => performance.now());
  const after = d.after ?? defaultAfter;
  // One controller per nav store: its Start throttle (START_GAP_MS) is per controller, and a re-login builds a new store.
  let held: { store: AgentTravelNav['store']; controller: TravelController } | null = null;
  // The running trip's trace, for the host's use events (a trip at a time: the controller refuses a second).
  let tripPut: ((ev: { k: TravelTraceEvent['k']; [field: string]: unknown }) => void) | null = null;
  let epoch = 0;
  // The landing cell of a portal the nav route itself names: a Portal step belongs to the ONE portal in view nearest it (within PORTAL_STEP_MATCH_M), and
  // says where it leads. A neighbour of that portal gets no landing (null: unknown), never its neighbour's.
  const portalLanding = (nav: AgentTravelNav) => (p: { guid: number; name: string }, at: { x: number; y: number; z: number }, peers: Array<{ guid: number; at: { x: number; y: number; z: number } }>): number | null => {
    const st = nav.store.state;
    if (st.kind !== 'route') return null;
    const dist3 = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
    let best: { d: number; to: number } | null = null;
    for (const s of st.steps) {
      if (s.kind !== NavStepKind.Portal || s.toCell === 0) continue;
      const sp = stepPoint(s);
      const d = dist3(sp, at);
      if (d > PORTAL_STEP_MATCH_M) continue;
      // Is another portal in view nearer this step (ties go to the lower guid)? Then the step is that portal's.
      if (peers.some((o) => o.guid !== p.guid && (dist3(sp, o.at) < d || (dist3(sp, o.at) === d && o.guid < p.guid)))) continue;
      if (best === null || d < best.d) best = { d, to: s.toCell >>> 0 };
    }
    return best?.to ?? null;
  };

  /** The current trip's blocker fights, one line each. */
  let cleared: string[] = [];
  let killed: BlockerKill[] = [];

  const controllerFor = (nav: AgentTravelNav): TravelController => {
    if (held !== null && held.store === nav.store) return held.controller;
    const controller = new TravelController({
      store: nav.store,
      host: (d.makeHost ?? ((api, hooks) => createAgentTravelHost(api, { runPastAttackers: true, ...hooks })))(d.api, { portalLanding: portalLanding(nav), tripEpoch: () => epoch, onCleared: (line, f) => { cleared.push(line); const k = killOf(f); if (k) killed.push(k); }, trace: (ev) => { tripPut?.(ev); } }),
      now, after,
      startRoute: (i, testTarget) => nav.feed.startNav(i, 'travel', true, testTarget),
      clearRoute: () => { nav.feed.stopNav('travel'); },
      takeOver: () => { nav.feed.takeOver(); },
      walkArrived: () => { nav.feed.walkArrived(); },
      portalRefused: () => nav.feed.portalRefused(),
      log: (t) => d.log?.(`[${agentTravelMarker}] ${t}`),
    });
    held = { store: nav.store, controller };
    return controller;
  };

  d.publishRunning?.(() => held?.controller.running ?? false);

  // The trip most recently started here (a `join` call answers its outcome, running or finished).
  let latest: Promise<TravelOutcome> | null = null;

  return async (indicator = 0, opts = {}) => {
    if (opts.join === true) return latest ?? failed('no trip was started to join');
    const nav = d.nav();
    if (nav === null) return failed('no nav session in this world');
    const controller = controllerFor(nav);
    const busy = controller.running;
    const trip = runTrip(nav, controller, indicator, opts);
    // A call refused as busy must not hide the trip that is running.
    if (!busy) latest = trip;
    return trip;
  };

  async function runTrip(nav: AgentTravelNav, controller: TravelController, indicator: number, opts: AgentTravelOptions): Promise<TravelOutcome> {
    const budget = Number.isFinite(opts.timeoutMs) && (opts.timeoutMs as number) > 0 ? (opts.timeoutMs as number) : DEFAULT_AGENT_TRAVEL_MS;
    let expired = false;
    const cancelTimer = after(() => { expired = true; controller.cancel(); }, budget);
    const endTrace = d.trace ? startTrace(d, nav, d.trace, now, after, indicator, budget) : null;
    tripPut = endTrace ? endTrace.put : null;
    epoch++;
    // A call refused as busy leaves the running trip's lines alone.
    if (!controller.running) { cleared = []; killed = []; }
    let final: TravelOutcome | null = null;
    try {
      const arriveIn = Array.isArray(opts.arriveIn) ? opts.arriveIn.filter((n) => typeof n === 'number' && Number.isFinite(n)) : [];
      const g = opts.goal;
      const goal = g !== undefined && g !== null && [g.cell, g.x, g.y, g.z].every((n) => typeof n === 'number' && Number.isFinite(n)) && g.cell > 0 ? { cell: g.cell, x: g.x, y: g.y, z: g.z } : null;
      const out = await controller.start(indicator, { budgetMs: budget, ...(arriveIn.length > 0 ? { arriveIn } : {}), ...(goal ? { goal } : {}), ...(opts.testTarget === true ? { testTarget: true } : {}) });
      // The budget's own cancel reads `cancelled`; say what it was.
      final = expired && out.result === 'failed' && out.reason === 'cancelled' ? { ...out, reason: 'timeout', detail: `the trip passed its ${Math.round(budget / 1000)} s budget and was ${out.detail}` } : out;
      if (cleared.length > 0 && out.reason !== 'busy') final = { ...final, cleared: [...cleared], ...(killed.length > 0 ? { killed: [...killed] } : {}) };
      return final;
    } finally {
      cancelTimer();
      tripPut = null;
      endTrace?.(final);
    }
  }
}
