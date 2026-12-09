/**
 * DreamWeave fork: the diagnostics switch (owner ruling 2026-12-03, audit
 * "observability and perf instrumentation in the production build").
 *
 * Upstream builds every telemetry reporter at boot and collects in every
 * edition; the DreamWeave edition only drops the sends (telemetryAllowed()).
 * So a player paid for collection that went nowhere: per-frame phase timers,
 * a 1 s tick per reporter, a 10 Hz scan of every server object for portal
 * walk-ins, a main-thread CPU probe and GPU readbacks in each world session's
 * first minute, a diagnostics block cloned with every server message from the
 * network worker, a random id written to localStorage and a trace id on the
 * relay URL.
 *
 * (One exception since the web telemetry work: a DreamWeave page whose config.json says `"telemetry": true` and which has NOT asked for
 * `?diag=1` runs the LIGHT world reporter, which sends one `first_minute` event through its own gate, worldTelemetryAllowed(). It builds
 * none of the collectors below; see reporterMode().)
 *
 * diagnosticsOn() is the one switch for that collection:
 *   - upstream (webAC edition): always true, so upstream behaviour is unchanged;
 *   - DreamWeave: false, unless the page URL carries `?diag=1`. That works on a
 *     DEPLOYED page (it is not one of the URL overrides, config/urlOverrides.ts):
 *     it opens no connection and sends nothing, because every transport stays
 *     behind telemetryAllowed() (a `?diag=1` page runs the full reporters, never the light one, so it sends nothing either). What the reporters would have sent is written to
 *     the console instead, one `[dw-diag]` line per event (diagnosticLine).
 *
 * What it never turns off: error capture (ErrorReporter), the network counters,
 * and everything that only looks like instrumentation but steers behaviour
 * (the warm-up, the load scheduler's frame interval, dynamic resolution, the FPS
 * readout and the framerate meter, the link check).
 *
 * The URL is read once, when this module loads, so a later history rewrite of
 * the query (main.ts strips `?world=` once it is read) cannot flip the switch mid-session.
 */
import { isDreamWeave, worldTelemetryAllowed } from './edition.js';

/** The query parameter, and the one value that turns diagnostics on in the DreamWeave edition. */
export const DIAG_PARAM = 'diag';
export const DIAG_ON_VALUE = '1';
/** The prefix of every diagnostics console line, so a player's console can be filtered to them. */
export const DIAG_LINE_PREFIX = '[dw-diag]';

/** Whether a page query string asks for diagnostics (`?diag=1`, exactly). */
export function diagParamOn(search: string | null | undefined): boolean {
  if (!search) return false;
  try { return new URLSearchParams(search).get(DIAG_PARAM) === DIAG_ON_VALUE; } catch { return false; }
}

function pageSearch(): string {
  try { return typeof location !== 'undefined' && typeof location.search === 'string' ? location.search : ''; } catch { return ''; }
}

let pageParam: boolean = diagParamOn(pageSearch());

/**
 * The switch for a given edition and query: upstream always on; DreamWeave only with `?diag=1`.
 * Pure, for tests and for callers that already hold both.
 */
export function diagnosticsFor(dreamweave: boolean, search: string | null | undefined): boolean {
  return !dreamweave || diagParamOn(search);
}

export type ReporterMode = 'full' | 'light' | 'none';

/**
 * Which world reporter a page runs. Upstream: full. DreamWeave: full only with `?diag=1` (console-only, nothing is sent), else light when the world
 * send switch is on, else none. Pure, for tests and for callers that already hold all three.
 */
export function reporterModeFor(dreamweave: boolean, worldTelemetry: boolean, search: string | null | undefined): ReporterMode {
  return modeOf(dreamweave, worldTelemetry, diagParamOn(search));
}

function modeOf(dreamweave: boolean, worldTelemetry: boolean, diag: boolean): ReporterMode {
  if (!dreamweave || diag) return 'full';
  return worldTelemetry ? 'light' : 'none';
}

/** The reporter mode as things stand now (edition, config switch, and the page's `?diag=1` as it was at load). */
export function reporterMode(): ReporterMode {
  return modeOf(isDreamWeave(), worldTelemetryAllowed(), pageParam);
}

/** THE diagnostics switch: the edition as it stands now, and the page's `?diag=1` as it was at load. */
export function diagnosticsOn(): boolean {
  return !isDreamWeave() || pageParam;
}

/** Test hook: the query this page loaded with (re-read; default: the current location). */
export function resetDiagnosticsParam(search: string = pageSearch()): void {
  pageParam = diagParamOn(search);
}

/**
 * The console the lines go to. Read through this name, not as `console.info(...)`: a deployed build drops
 * `console.info` calls as pure (vite.config.ts diagBuild), and `?diag=1` must still print on a deployed page.
 */
const diagConsole: Pick<Console, 'info'> = console;
const toConsole = (line: string): void => { diagConsole.info(line); };

/** Where diagnostics lines go: the console, unless a test captures them. */
let lineSink: (line: string) => void = toConsole;

/** Test hook: capture the lines (null: back to the console). */
export function setDiagnosticLineSink(sink: ((line: string) => void) | null): void {
  lineSink = sink ?? toConsole;
}

/** The endpoint's last path segment (`/client-preworld` -> `client-preworld`), or `event`. */
function endpointName(url: string): string {
  try {
    const seg = new URL(url, 'http://page.local').pathname.split('/').filter(Boolean).pop();
    return seg ? seg.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40) || 'event' : 'event';
  } catch { return 'event'; }
}

/**
 * A telemetry event the DreamWeave edition does not send (TelemetryOutbox.post): with diagnostics on, one console
 * line `[dw-diag] <endpoint> <body>`; otherwise nothing. Never throws.
 */
export function diagnosticLine(url: string, body: string): void {
  if (!diagnosticsOn()) return;
  try { lineSink(`${DIAG_LINE_PREFIX} ${endpointName(url)} ${body}`); } catch { /* a console line never breaks a report */ }
}
