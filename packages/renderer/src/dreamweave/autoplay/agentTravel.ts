/**
 * DreamWeave fork, agent TEST build only: `window.__acAgent.travel(indicator, opts)`, the route follower (travelController.ts) driven through the headless
 * agent runtime (travelHost.ts). The playtest executor (tools/playtest/executor.ts) sends the server verb `/test navto ...` first, which makes indicator 0
 * point at a test destination, then calls this to walk the route the server planned.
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
import { TravelController, type TravelHost, type TravelOutcome } from './travelController.js';
import { createAgentTravelHost } from './travelHost.js';

/** The slice of a NavSession (nav/wireNav.ts) a trip needs. */
export interface AgentTravelNav {
  store: { readonly state: NavState; subscribe(fn: () => void): () => void };
  feed: { startNav(indicator: number): boolean; stopNav(): unknown };
}

export interface AgentTravelOptions {
  /** The whole trip's budget, ms. When it passes the trip is cancelled and the outcome is `failed` with reason `timeout`. Default 120 s. */
  timeoutMs?: number;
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
  /** A host other than the agent runtime's (tests). */
  makeHost?(api: AgentApi): TravelHost;
}

export type AgentTravelFn = (indicator?: number, opts?: AgentTravelOptions) => Promise<TravelOutcome>;

/** The default trip budget: the planner's TRAVEL_TIMEOUT_MS (tools/playtest/planner.ts). */
export const DEFAULT_AGENT_TRAVEL_MS = 120_000;

/** The literal a built test bundle carries and a player bundle must not (see the header). Also the log prefix. */
export const agentTravelMarker = 'dwAgentTravel';

const defaultAfter = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms);
  return () => { clearTimeout(t); };
};

const failed = (detail: string): TravelOutcome => ({ result: 'failed', reason: 'noroute', stepsDone: 0, elapsedMs: 0, lastStep: null, detail });

export function makeAgentTravel(d: AgentTravelDeps): AgentTravelFn {
  const now = d.now ?? ((): number => performance.now());
  const after = d.after ?? defaultAfter;
  // One controller per nav store: its Start throttle (START_GAP_MS) is per controller, and a re-login builds a new store.
  let held: { store: AgentTravelNav['store']; controller: TravelController } | null = null;
  const controllerFor = (nav: AgentTravelNav): TravelController => {
    if (held !== null && held.store === nav.store) return held.controller;
    const controller = new TravelController({
      store: nav.store,
      host: (d.makeHost ?? ((api) => createAgentTravelHost(api, { runPastAttackers: true })))(d.api),
      now, after,
      startRoute: (i) => nav.feed.startNav(i),
      stopRoute: () => { nav.feed.stopNav(); },
      log: (t) => d.log?.(`[${agentTravelMarker}] ${t}`),
    });
    held = { store: nav.store, controller };
    return controller;
  };

  d.publishRunning?.(() => held?.controller.running ?? false);

  return async (indicator = 0, opts = {}) => {
    const nav = d.nav();
    if (nav === null) return failed('no nav session in this world');
    const controller = controllerFor(nav);
    const budget = Number.isFinite(opts.timeoutMs) && (opts.timeoutMs as number) > 0 ? (opts.timeoutMs as number) : DEFAULT_AGENT_TRAVEL_MS;
    let expired = false;
    const cancelTimer = after(() => { expired = true; controller.cancel(); }, budget);
    try {
      const out = await controller.start(indicator, { budgetMs: budget });
      // The budget's own cancel reads `cancelled`; say what it was.
      if (expired && out.result === 'failed' && out.reason === 'cancelled') return { ...out, reason: 'timeout', detail: `the trip passed its ${Math.round(budget / 1000)} s budget and was ${out.detail}` };
      return out;
    } finally {
      cancelTimer();
    }
  };
}
