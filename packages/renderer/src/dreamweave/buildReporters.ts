/**
 * DreamWeave fork: the seven telemetry reporters main() builds at boot (everything but ErrorReporter, which always
 * runs), moved here unchanged so main.ts can build them only with diagnostics on (dreamweave/diagnostics.ts) without
 * re-indenting upstream's block. Same order, same options, same install calls and session wiring as upstream's
 * inline code; main.ts passes the page state it read there as `deps` and assigns the result to its own variables.
 */
import { PreworldReporter, type ChargenStepName, type PreworldScreen } from '../telemetry/PreworldReporter.js';
import { WorldReporter } from '../telemetry/WorldReporter.js';
import { AutomationReporter } from '../telemetry/AutomationReporter.js';
import { PortalUseReporter } from '../telemetry/PortalUseReporter.js';
import { ObjsendReporter } from '../telemetry/ObjsendReporter.js';
import { MoveLimiterReporter } from '../telemetry/MoveLimiterReporter.js';
import { RefusalReporter } from '../telemetry/RefusalReporter.js';
import type { HandlerMeter } from '../telemetry/MainThreadCost.js';
import type { LoginRefusalMemory } from '../session/LoginRefusalMemory.js';

type Opts<T extends abstract new (...a: never[]) => unknown> = ConstructorParameters<T>[0];

/** What upstream's inline block read from main(). */
export interface ReporterDeps {
  win: Window;
  doc: Document;
  canvas: HTMLCanvasElement;
  nav: Navigator;
  bridgeUrl: string;
  build: string;
  era: () => string;
  server: () => string | null;
  screen: () => PreworldScreen;
  chargenStep: () => ChargenStepName | null;
  loginRefusals: LoginRefusalMemory;
  browserId: string | null | undefined;
  /** The error reporter's count (WorldReporter's `errors` source). */
  errors: () => number;
  netHandlerCost: HandlerMeter;
  streamHandlerCost: HandlerMeter;
  portalSnapshot: Opts<typeof PortalUseReporter>['snapshot'];
  objsendEnabled: Opts<typeof ObjsendReporter>['enabled'];
  objsendSnapshot: Opts<typeof ObjsendReporter>['snapshot'];
  heldGuids: Opts<typeof ObjsendReporter>['heldGuids'];
  moveLimiterContext: Opts<typeof MoveLimiterReporter>['context'];
  scrub: Opts<typeof RefusalReporter>['scrub'];
}

export interface DiagnosticReporters {
  preworldReporter: PreworldReporter;
  worldReporter: WorldReporter;
  automationReporter: AutomationReporter;
  portalUseReporter: PortalUseReporter;
  objsendReporter: ObjsendReporter;
  moveLimiterReporter: MoveLimiterReporter;
  refusalReporter: RefusalReporter;
}

/** Build and install the reporters exactly as upstream's main() did. */
export function buildReporters(d: ReporterDeps): DiagnosticReporters {
  const { win: window, doc: document, canvas } = d;
  const preworldReporter = new PreworldReporter({
    endpoint: PreworldReporter.endpointFor(d.bridgeUrl),
    build: d.build,
    era: d.era,
    server: d.server,
    screen: d.screen,
    chargenStep: d.chargenStep,
    loginRefusals: d.loginRefusals,
    browserId: d.browserId,
  });
  preworldReporter.install(window, document);
  const worldReporter = new WorldReporter({
    endpoint: PreworldReporter.endpointFor(d.bridgeUrl),
    build: d.build,
    trace: preworldReporter.trace,
    era: d.era,
    server: d.server,
  });
  worldReporter.setSources({
    errors: d.errors,
    dpr: () => window.devicePixelRatio,
    canvas: () => ({ width: canvas.clientWidth, height: canvas.clientHeight }),
    hidden: () => document.visibilityState === 'hidden',
  });
  // PERF.slow-first-minute-diagnostics - the main-thread work outside frameStep (telemetry/MainThreadCost.ts).
  worldReporter.setHandlerMeters(d.netHandlerCost, d.streamHandlerCost);
  worldReporter.install(window, document, canvas);
  // PERF.slow-minute-power-evidence - battery / mains power, asked once now and never awaited.
  worldReporter.readBattery(d.nav as Navigator & { getBattery?: () => Promise<unknown> });
  const automationReporter = new AutomationReporter({
    endpoint: PreworldReporter.endpointFor(d.bridgeUrl),
    build: d.build,
    trace: preworldReporter.trace,
    era: d.era,
    server: d.server,
  });
  automationReporter.install(window, document);
  const portalUseReporter = new PortalUseReporter({
    endpoint: PreworldReporter.endpointFor(d.bridgeUrl),
    build: d.build,
    trace: preworldReporter.trace,
    era: d.era,
    server: d.server,
    snapshot: d.portalSnapshot,
  });
  portalUseReporter.install(window, document);
  const objsendReporter = new ObjsendReporter({
    endpoint: PreworldReporter.endpointFor(d.bridgeUrl),
    build: d.build,
    trace: preworldReporter.trace,
    era: d.era,
    server: d.server,
    // ACE and the ACE-based classic servers have @objsend; the AC1999 server has no equivalent.
    enabled: d.objsendEnabled,
    snapshot: d.objsendSnapshot,
    heldGuids: d.heldGuids,
  });
  objsendReporter.install(window, document);
  const moveLimiterReporter = new MoveLimiterReporter({
    endpoint: PreworldReporter.endpointFor(d.bridgeUrl),
    build: d.build,
    trace: preworldReporter.trace,
    era: d.era,
    server: d.server,
    context: d.moveLimiterContext,
  });
  moveLimiterReporter.install(window, document);
  worldReporter.onSessionStart(() => moveLimiterReporter.sessionStarted());
  const refusalReporter = new RefusalReporter({
    endpoint: PreworldReporter.endpointFor(d.bridgeUrl),
    build: d.build,
    trace: preworldReporter.trace,
    era: d.era,
    server: d.server,
    // Every name the client knows (the world's objects, the pack, the paperdoll, creatures, players,
    // ours) becomes '_' in the template (TELEMETRY.refusal-name-keying: pack and worn items too).
    scrub: d.scrub,
  });
  refusalReporter.install(window, document);
  worldReporter.onSessionEnd(() => refusalReporter.flush());
  // Its world sessions are the world reporter's (every exit, the drop's and the closed tab's included).
  worldReporter.onSessionStart(() => automationReporter.enteredWorld());
  worldReporter.onSessionEnd((exit) => automationReporter.worldLeft(exit));
  return { preworldReporter, worldReporter, automationReporter, portalUseReporter, objsendReporter, moveLimiterReporter, refusalReporter };
}
