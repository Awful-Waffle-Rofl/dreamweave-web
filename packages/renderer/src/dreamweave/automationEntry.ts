/**
 * DreamWeave fork: the automation entry-point guards main.ts uses.
 *
 * main.ts is one 22k-line boot closure that no test can import, so each guard it needs lives here as a
 * small function that main.ts wraps its handler in. The guard is then code a test can call and a
 * mutation can break, instead of an inline `if` nothing exercises. Every upstream-automation guard is a
 * no-op wrapper while `automationAllowed()` is true (upstream behaviour); `guardStartAutoPlay` follows the
 * separate auto-play switch (`autoPlayAllowed()`).
 */
import { agentTestApiAllowed, autoPlayAllowed, automationAllowed, bridgeEventAllowed, isDreamWeave, rynthLinkAllowed } from './edition.js';

/** `startAgent`: builds the agent API, UB, VTank, Mag-Tools, GoArrow, maps, Nametags and routine sync. Does nothing when off. */
export function guardStartAgent<A extends unknown[]>(startAgent: (...args: A) => void): (...args: A) => void {
  return (...args: A) => {
    if (!automationAllowed()) return;
    startAgent(...args);
  };
}

/** The game connection's listener: automation bridge messages (relay, pairing, routines, access grants) never reach it when off. */
export function guardBridgeListener<E extends { type: string }>(listener: (e: E) => void): (e: E) => void {
  return (e) => {
    if (!bridgeEventAllowed(e.type)) return;
    listener(e);
  };
}

/** `?connect=<request>` opens the Claude connector's pairing screen: the bridge origin to pair against, or null when off. */
export function connectScreenOrigin(origin: string | null): string | null {
  return automationAllowed() ? origin : null;
}

/** The chat handler for `/automation pair|unpair|claude`: reports a line unhandled (false) without asking the handler when off. */
export function guardPairingChat(handler: ((line: string) => boolean) | null): (line: string) => boolean {
  return (line) => automationAllowed() && !!handler?.(line);
}

/**
 * Whether `startAgentImplCore` builds the plugin surfaces (UtilityBelt, UB maps and settings, Virindi Reporter,
 * Mag-Tools, GoArrow, Splitpea and the VirindiTank automation source). Follows `automationAllowed()`, NOT the
 * auto-play switch: the DreamWeave auto-play runtime starts with all of them unbuilt.
 */
export function pluginSurfacesAllowed(): boolean { return automationAllowed(); }

/**
 * The auto-play runtime start: the agent runtime without the page API (`exposeApi` false, so no window.__acAgent).
 * Runs only while `autoPlayAllowed()`; otherwise a no-op. Independent of `guardStartAgent`, which stays the
 * upstream automation switch.
 */
export function guardStartAutoPlay(start: (exposeApi: false) => void): () => void {
  return () => {
    if (!autoPlayAllowed()) return;
    start(false);
  };
}

/**
 * The agent TEST build's start (docs/agent-play.md): the agent runtime WITH the page API (`exposeApi` true, window.__acAgent),
 * for automated playtests on local and sim shards. Runs only while `agentTestApiAllowed()` (a DreamWeave bundle built with
 * ACJS_AGENT_TEST_BUILD=1); otherwise a no-op. It does not touch `automationAllowed()`, so the plugin surfaces stay unbuilt.
 */
export function guardStartTestAgent(start: (exposeApi: true) => void, build?: boolean): () => void {
  return () => {
    if (!agentTestApiAllowed(build)) return;
    start(true);
  };
}

/**
 * The agent TEST build's Auto Fight bridge (`window.__acAgent.autoplay`, dreamweave/autoplay/agentAutoplay.ts): the run-time `autoplay` function, or null
 * when it must not exist. It exists only in a DreamWeave bundle built with ACJS_AGENT_TEST_BUILD=1 (`agentTestApiAllowed()`) with auto-play on
 * (`autoPlayAllowed()`); a player build gets null, so `main.ts` assigns nothing to the surface and the module is dead code its bundler drops (the
 * `dwAgentAutoplay` marker check, tools/check-built-assets.mjs, proves it). `make` is not called otherwise. `build` is a test seam, as in guardStartTestAgent.
 */
export function guardAgentAutoplay<F>(make: () => F, build?: boolean): F | null {
  return agentTestApiAllowed(build) && autoPlayAllowed() ? make() : null;
}

/**
 * The RynthLink controller (dreamweave/rynthlink/): `make()` while `rynthLinkAllowed()`, otherwise null and `make` is not called.
 * `build` is a test seam, as in guardStartTestAgent.
 */
export function guardRynthLink<T>(make: () => T, build?: boolean): T | null {
  return rynthLinkAllowed(build) ? make() : null;
}

/** What the debug run hook drives: the auto-play controller's HUD entry (controller.ts `setRun`). */
export interface AutoPlayRunDriver { setRun(attack: boolean, nav: boolean): Promise<void> }

/** Why the debug run hook did not start (or stop) a run. */
export type AutoPlayDebugRunResult =
  | { ok: true }
  | { ok: false; reason: 'not-allowed' | 'no-controller' | 'thread' | 'zone-unknown' };

/**
 * The `?diag=1` debug hook on `__ac` that sets the auto-play run (attack and nav, as the HUD's master button does), so a perf
 * tool can drive auto-play without the HUD. Null when diagnostics are off: main.ts then adds no property at all. It goes through
 * the auto-play guards: it refuses unless `autoPlayAllowed()`, and refuses to START a run unless the Thread zone is known
 * and `outside` (stopping is always allowed). The controller it calls starts the runtime through `guardStartAutoPlay` and
 * checks the zone again itself.
 */
export function createAutoPlayDebugRun(deps: {
  diag: boolean;
  controller: () => AutoPlayRunDriver | null;
  threadState: () => 'unknown' | 'outside' | 'inside';
}): ((attack: boolean, nav: boolean) => Promise<AutoPlayDebugRunResult>) | null {
  if (!deps.diag) return null;
  return async (attack, nav) => {
    if (!autoPlayAllowed()) return { ok: false, reason: 'not-allowed' };
    const controller = deps.controller();
    if (!controller) return { ok: false, reason: 'no-controller' };
    if (attack || nav) {
      const zone = deps.threadState();
      if (zone === 'inside') return { ok: false, reason: 'thread' };
      if (zone !== 'outside') return { ok: false, reason: 'zone-unknown' };
    }
    await controller.setRun(attack, nav);
    return { ok: true };
  };
}

/**
 * The auto-play planning worker (dreamweave/autoplay/planner): made only while `autoPlayAllowed()` (the predicate
 * `guardStartAutoPlay` follows), otherwise null, so no worker exists unless auto-play may run. The worker only computes data
 * (it has no socket and no AgentApi); the Thread-zone check stays in the controller on the main thread, after the plan arrives.
 */
export function guardAutoPlayWorker<T>(make: () => T): () => T | null {
  return () => (autoPlayAllowed() ? make() : null);
}

/**
 * The `?diag=1` debug getter `__ac.autoPlayZone()`: the auto-play Thread zone feed's current state (`unknown` until the server answers the
 * zone request), so a perf tool can tell a server that never answers from a character inside a Thread before it starts a run. Null when
 * diagnostics (and auto-play) are off: main.ts then adds no property. Reads the state and nothing else.
 */
export function createAutoPlayZoneGetter(deps: { diag: boolean; threadState: () => 'unknown' | 'outside' | 'inside' }): (() => 'unknown' | 'outside' | 'inside') | null {
  if (!deps.diag) return null;
  return () => deps.threadState();
}

/**
 * main.ts's `[AC:Chat]` console line for each chat line while an agent runs (tools/ac-agent/daemon.ts and
 * tools/ac1999-playthrough.ts read it). Upstream: whenever an agent runs, whether or not the page API is exposed (the
 * relay's and automation access's agents start without it). DreamWeave: auto-play's routine counts as an agent running,
 * but nothing reads the console then, so only with the page API exposed.
 */
export function agentChatConsoleLine(agentApiExposed: boolean, agentRunning: boolean): boolean {
  return (!isDreamWeave() || agentApiExposed) && agentRunning;
}

/** The plugin chat commands' handlers, each answering whether it took the line. */
export interface AutomationChatHandlers {
  /** Whether the plugin commands exist at all (GameUI.automationAvailable). */
  available: boolean;
  ub?: (m: string) => boolean;
  vt?: (m: string) => boolean;
  mag?: (m: string) => boolean;
  goArrow?: (m: string) => boolean;
  automation?: (m: string) => boolean;
}

/**
 * main.ts's chat routing for /ub (and its aliases), /vt, /mt, /goarrow and /automation: the first handler that
 * takes the line wins, in that order. False without asking any handler while the commands are unavailable, so the
 * line falls through to retail's command table (an unknown command).
 */
export function automationChatHandled(message: string, h: AutomationChatHandlers): boolean {
  if (!h.available) return false;
  for (const handler of [h.ub, h.vt, h.mag, h.goArrow, h.automation]) if (handler?.(message)) return true;
  return false;
}
