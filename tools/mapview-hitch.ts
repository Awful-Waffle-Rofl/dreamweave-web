/**
 * mapview-hitch - what runs in the frozen frames when a player presses Numpad Enter (Map View) for the first time.
 *
 *   npx tsx tools/mapview-hitch.ts [--scenario town-40fps] [--secs 20] [--off-secs 10] [--pre-ms 1500] [--via key|action]
 *                                  [--hold none|fog|degrade|both] [--maps DIST_DIR] [--min-ms 100] [--top 25]
 *                                  [--label L] [--out-dir D] [--no-profile-files] [--attended]
 *
 * One login, the scenario's spot (perf-scenario's gotoScenarioTask, the pins perf-ablate uses), a settle, then three recording windows, each its own
 * CDP CPU profile plus the page-side recorder (tools/lib/mapview-hitch-lib.ts installRecorderJs):
 *   cold-on   a key press of Numpad Enter (`--via action` calls CameraController.toggleMapMode instead) after `--pre-ms` of baseline, `--secs` recorded;
 *   off       Numpad Enter again (Map View off), `--off-secs` recorded;
 *   warm-on   Numpad Enter a third time, `--secs` recorded: everything the first toggle compiled and uploaded is now resident.
 * Each window records every rAF interval, long tasks, Long Animation Frames, frameStep's phase split per frame (needs the page's ?diag=1, which the
 * tool URL adds), the shader programs three.js creates (ids, names, cache keys), renderer.info.memory per rAF and the CPU profile. The profile is
 * symbolicated through the build's source maps (fetched from the page's own origin as `<script url>.map`, or read from `--maps DIR`), then
 * attributed over the freeze (every rAF gap of `--min-ms` or more): inclusive and self time by function, the cause table of hitch-causes
 * (tools/lib/hitch-causes-table.ts) plus the Map View suspects (MAPVIEW_CAUSES), and the phase split of the frozen frame.
 *
 * `--hold fog|degrade|both` is the A/B knob: it stops one of the two things Map View's onMapModeChange turns on (SmartBox::DisableFogging ->
 * SceneManager.setFogSystemDisabled, SmartBox::DisableDegrades -> DegradeLod.disabled), so the toggle moves the camera only. Run `none`, `fog`
 * and `degrade` to see which one the freeze needs.
 *
 * Writes <out-dir>/mapview-hitch-<utc>[-label].json (default /home/danie/perf-lab/probes) and one .cpuprofile per window (DevTools opens them;
 * their frames are the minified ones). Prints the summary. The live path runs under perf-preflight's runLive (live-stack lock, vitest lock, idle
 * and port checks) like perf-ablate; it needs a muted attached Edge on the real GPU (AC_ATTACH), AC_BASE (a static build server or Vite), AC_BRIDGE,
 * AC_DW_FILES_DIR and AC_DW_FILES_DIR_BROWSER. Account lock waits: AC_ACCOUNT_WAIT.
 *
 * Exit codes (the perf-lab convention): 0 done; 10 the preflight skipped (the owner is active); 2 the preflight could not decide; 64 bad arguments;
 * 3 refused (software rasteriser, the teleport never landed, a pin did not hold, or Map View never turned on); 1 an unexpected failure; 75 the account is held.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { EXIT_REFUSED, EXIT_USAGE, ablateGameUrl, liveRunner, preflightPorts } from './perf-ablate.ts';
import { EXIT_PREFLIGHT_ERROR, EXIT_PREFLIGHT_SKIP, idleOverrideProblem, type PreflightResult } from './lib/perf-preflight.ts';
import { formatRenderer, readRenderer, type RendererRecord } from './lib/perf-renderer.ts';
import { gotoScenarioTask, loadScenario, readPinsTask, type PerfScenario } from './lib/perf-scenario.ts';
import { Symbolicator } from './lib/perf-profile-lib.ts';
import { FRAME_PHASES } from '../packages/renderer/src/telemetry/MainThreadCost.ts';
import {
  FREEZE_MIN_MS, HOLD_VARIANTS, MAPVIEW_SCHEMA, MAP_MODE_OFF_JS, MAP_VIEW_ACTION, MAP_VIEW_KEY, NOW_JS, READ_MAPVIEW_STATE_JS, READ_RECORDER_JS, RELEASE_HOLD_JS,
  TOGGLE_MAP_MODE_JS, UNINSTALL_RECORDER_JS, analyzeCapture, bundledScriptUrls, fetchScriptMaps, formatCapture, formatComparison, holdJs, installRecorderJs,
  profileClockFor, resultFileName, symbolicatorFor,
  type CaptureReport, type CdpProfile, type HoldVariant, type LoafEntry, type MemRow, type PhaseRow, type ProgramLogRow, type RafFrame, type TaskEntry,
} from './lib/mapview-hitch-lib.ts';

export const DEFAULT_OUT_DIR = join(homedir(), 'perf-lab', 'probes');
export const DEFAULT_SCENARIO = 'town-40fps';

export interface MapviewOptions {
  scenario: string; secs: number; offSecs: number; preMs: number; via: 'key' | 'action'; hold: HoldVariant;
  mapsDir: string | null; minMs: number; top: number; label: string | null; outDir: string; profileFiles: boolean; attended: boolean;
}

/** Parse argv. Throws a one-line message on bad input (exit 64). Flags the session layer reads itself (`--param`, `--attach`, `--gpu`, `--preflight-ports`) pass through. */
export function parseArgs(argv: string[]): MapviewOptions {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument '${a}'`);
    const key = a.slice(2);
    if (['no-profile-files', 'attended'].includes(key)) { flags.set(key, true); continue; }
    if (key === 'gpu') continue;
    if (key === 'attach') { if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) i++; continue; }
    if (!['scenario', 'secs', 'off-secs', 'pre-ms', 'via', 'hold', 'maps', 'min-ms', 'top', 'label', 'out-dir', 'param', 'preflight-ports'].includes(key)) throw new Error(`unknown flag '${a}'`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    i++;
    if (key === 'param' || key === 'preflight-ports') continue;
    flags.set(key, v);
  }
  const num = (k: string, dflt: number, min: number, max: number): number => {
    const raw = flags.get(k);
    if (raw === undefined) return dflt;
    const n = Number(raw);
    if (typeof raw !== 'string' || !Number.isFinite(n) || n < min || n > max) throw new Error(`--${k} must be a number from ${min} to ${max}, got '${String(raw)}'`);
    return n;
  };
  const via = (flags.get('via') as string | undefined) ?? 'key';
  if (via !== 'key' && via !== 'action') throw new Error(`--via must be key or action, got '${via}'`);
  const hold = ((flags.get('hold') as string | undefined) ?? 'none') as HoldVariant;
  if (!HOLD_VARIANTS.includes(hold)) throw new Error(`--hold must be one of ${HOLD_VARIANTS.join(', ')}, got '${hold}'`);
  const label = typeof flags.get('label') === 'string' ? (flags.get('label') as string) : null;
  if (label !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label)) throw new Error(`--label must be letters, digits, . _ - only, got '${label}'`);
  return {
    scenario: (flags.get('scenario') as string | undefined) ?? DEFAULT_SCENARIO,
    secs: num('secs', 20, 5, 120), offSecs: num('off-secs', 10, 3, 120), preMs: num('pre-ms', 1500, 500, 20000),
    via, hold, mapsDir: typeof flags.get('maps') === 'string' ? resolve(flags.get('maps') as string) : null,
    minMs: num('min-ms', FREEZE_MIN_MS, 16, 5000), top: num('top', 25, 3, 200), label,
    outDir: typeof flags.get('out-dir') === 'string' ? resolve(flags.get('out-dir') as string) : DEFAULT_OUT_DIR,
    profileFiles: flags.get('no-profile-files') !== true, attended: flags.get('attended') === true,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The run, against injected deps (a Playwright page and CDP session in the live path; the tests fake both)
// ---------------------------------------------------------------------------------------------------------------------

export interface ProbePage {
  evaluate(js: string): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  keyboard: { press(key: string): Promise<void> };
}
export interface ProbeCdp { send(method: string, params?: object): Promise<unknown> }

export interface ProbeDeps {
  page: ProbePage;
  cdp: ProbeCdp;
  /** `<script url>.map` text, or null. Default: Node's fetch with a 15 s timeout. */
  fetchText: (url: string) => Promise<string | null>;
  log: (s: string) => void;
  now: () => Date;
  scenario: PerfScenario;
  renderer: RendererRecord;
  preflight: PreflightResult | null;
  pins: unknown;
  /** The page URL with the password redacted, for the record. */
  pageUrl: string;
}

interface RawCapture {
  name: string; expectMapMode: boolean; t0: number; t1: number; keyAt: number | null; profile: CdpProfile;
  stopBefore: number; stopAfter: number; navStartSec: number | null; stateAfter: unknown;
  rec: { frames: RafFrame[]; phaseRows: PhaseRow[]; programLog: ProgramLogRow[]; mem: MemRow[]; loaf: LoafEntry[]; lt: TaskEntry[]; keys: Array<{ t: number; code: string; trusted: boolean }>; notes: string[] };
}

export interface ProbeResult {
  schema: typeof MAPVIEW_SCHEMA; tool: 'tools/mapview-hitch.ts'; at: string; label: string | null; scenario: string; page: string;
  options: Omit<MapviewOptions, 'outDir' | 'mapsDir'> & { mapsDir: string | null };
  renderer: RendererRecord; preflight: PreflightResult | null; pins: unknown;
  symbolication: { source: 'dir' | 'fetched' | 'none'; scripts: number; mapped: number; missing: string[] };
  stateBefore: unknown; stateAfterCold: unknown;
  notes: string[];
  captures: CaptureReport[];
  /** Files written next to the JSON (profile files), filled by the caller. */
  profileFiles: string[];
  summary: string[];
}

export interface ProbeOutcome { result: ProbeResult | null; exitCode: number; profiles: Array<{ name: string; profile: CdpProfile }> }

export async function runProbe(o: MapviewOptions, d: ProbeDeps): Promise<ProbeOutcome> {
  const { page, cdp, log } = d;
  const notes: string[] = [];
  const profiles: Array<{ name: string; profile: CdpProfile }> = [];
  const raws: RawCapture[] = [];
  const install = await page.evaluate(installRecorderJs(FRAME_PHASES.length));
  if (install !== 'installed' && install !== 'already') { log(`[mapview-hitch] the recorder did not install (${String(install)})`); return { result: null, exitCode: 1, profiles }; }
  const stateBefore = await page.evaluate(READ_MAPVIEW_STATE_JS) as { mapMode: boolean | null; activeElement: string | null } | null;
  if (!stateBefore || stateBefore.mapMode === null) { log('[mapview-hitch] window.__ac.cameraController is missing (a build without debug globals? the tool URL adds debug=1)'); return { result: null, exitCode: EXIT_REFUSED, profiles }; }
  if (stateBefore.mapMode) { log('[mapview-hitch] the session starts in Map View: the first toggle would not be a cold ON'); return { result: null, exitCode: EXIT_REFUSED, profiles }; }
  if (stateBefore.activeElement && /^(INPUT|TEXTAREA)$/.test(stateBefore.activeElement)) log(`[mapview-hitch] warning: a ${stateBefore.activeElement} has focus; a key press may go to it, not to the game`);

  await cdp.send('Profiler.enable');
  await cdp.send('Performance.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
  if (o.hold !== 'none') { await page.evaluate(holdJs(o.hold)); log(`[mapview-hitch] holding ${o.hold}: Map View's ${o.hold === 'both' ? 'fog and degrade switches are' : o.hold === 'fog' ? 'fog switch is' : 'degrade switch is'} suppressed`); }

  const capture = async (name: string, expectMapMode: boolean, secs: number): Promise<RawCapture> => {
    const t0 = await page.evaluate(NOW_JS) as number;
    await cdp.send('Profiler.start');
    await page.waitForTimeout(o.preMs);
    let actionAt: number | null = null;
    if (o.via === 'key') await page.keyboard.press(MAP_VIEW_KEY);
    else actionAt = await page.evaluate(TOGGLE_MAP_MODE_JS) as number;
    await page.waitForTimeout(secs * 1000);
    const navStartSec = await cdp.send('Performance.getMetrics').then((r) => (r as { metrics: Array<{ name: string; value: number }> }).metrics.find((m) => m.name === 'NavigationStart')?.value ?? null).catch(() => null);
    const stopBefore = await page.evaluate(NOW_JS) as number;
    const { profile } = await cdp.send('Profiler.stop') as { profile: CdpProfile };
    const stopAfter = await page.evaluate(NOW_JS) as number;
    const rec = await page.evaluate(READ_RECORDER_JS) as RawCapture['rec'] | null;
    if (!rec) throw new Error('the page recorder is gone (a navigation or a reload mid-run?)');
    const stateAfter = await page.evaluate(READ_MAPVIEW_STATE_JS);
    // The page's own keydown time: the last Numpad Enter after this window began.
    const keyEv = [...rec.keys].reverse().find((k) => k.code === MAP_VIEW_KEY && k.t >= t0);
    const keyAt = o.via === 'key' ? keyEv?.t ?? null : actionAt;
    return { name, expectMapMode, t0, t1: stopBefore, keyAt, profile, stopBefore, stopAfter, navStartSec, stateAfter, rec };
  };

  let refused: string | null = null;
  try {
    const cold = await capture('cold-on', true, o.secs); raws.push(cold); profiles.push({ name: cold.name, profile: cold.profile });
    log(`[mapview-hitch] cold-on done: Map View ${(cold.stateAfter as { mapMode: boolean } | null)?.mapMode}`);
    if ((cold.stateAfter as { mapMode?: boolean } | null)?.mapMode !== true) refused = `the ${o.via === 'key' ? MAP_VIEW_KEY + ' key press' : 'toggleMapMode call'} did not turn Map View on (focus in a text field, or the keybind is not action 0x${MAP_VIEW_ACTION.toString(16)}?)`;
    else {
      const off = await capture('off', false, o.offSecs); raws.push(off); profiles.push({ name: off.name, profile: off.profile });
      log(`[mapview-hitch] off done: Map View ${(off.stateAfter as { mapMode: boolean } | null)?.mapMode}`);
      await page.waitForTimeout(3000);
      const warm = await capture('warm-on', true, o.secs); raws.push(warm); profiles.push({ name: warm.name, profile: warm.profile });
      log(`[mapview-hitch] warm-on done: Map View ${(warm.stateAfter as { mapMode: boolean } | null)?.mapMode}`);
    }
  } finally {
    // Leave the session the way it was found: hold released, Map View off, recorder gone. The browser is the caller's to close.
    await page.evaluate(RELEASE_HOLD_JS).catch(() => undefined);
    await page.evaluate(MAP_MODE_OFF_JS).catch(() => undefined);
    await page.evaluate(UNINSTALL_RECORDER_JS).catch(() => undefined);
    await cdp.send('Profiler.disable').catch(() => undefined);
  }

  // Symbolication: the build's maps, from a directory or from the page's own origin.
  const urls = [...new Set(raws.flatMap((r) => bundledScriptUrls(r.profile)))];
  let sym: Symbolicator | null = null; let source: ProbeResult['symbolication']['source'] = 'none'; let mapped = 0; let missing: string[] = [];
  if (o.mapsDir) { sym = Symbolicator.fromDir(o.mapsDir); source = 'dir'; mapped = urls.length; }
  else if (urls.length > 0) {
    const got = await fetchScriptMaps(urls, d.fetchText);
    mapped = got.maps.size; missing = got.missing;
    if (got.maps.size > 0) { sym = symbolicatorFor(got.maps); source = 'fetched'; }
    if (got.missing.length > 0) notes.push(`${got.missing.length} of ${urls.length} bundled scripts had no source map: their frames keep the minified names`);
  } else notes.push('no bundled (/assets/) scripts in the profile: a dev server (frames are already original) or no profile samples');
  if (source === 'none' && urls.length > 0) notes.push('NO source maps were found: function names below are minified');

  const captures: CaptureReport[] = raws.map((r) => analyzeCapture({
    name: r.name, t0: r.t0, t1: r.t1, keyAt: r.keyAt, expectMapMode: r.expectMapMode,
    mapModeAfter: (r.stateAfter as { mapMode: boolean | null } | null)?.mapMode ?? null,
    frames: r.rec.frames, phaseRows: r.rec.phaseRows, phaseNames: FRAME_PHASES, programLog: r.rec.programLog, mem: r.rec.mem, loaf: r.rec.loaf, longTasks: r.rec.lt,
    profile: r.profile, clock: profileClockFor(r.profile, r.stopBefore, r.stopAfter, r.navStartSec), sym, minMs: o.minMs, top: o.top,
  }));
  for (const r of raws) for (const n of r.rec.notes) if (!notes.includes(n)) notes.push(n);
  const summary: string[] = [`mapview-hitch ${d.scenario.name}${o.label ? ` (${o.label})` : ''}: hold ${o.hold}, via ${o.via}, renderer ${formatRenderer(d.renderer)}`];
  for (const c of captures) summary.push(...formatCapture(c, 12));
  const cold = captures.find((c) => c.name === 'cold-on'); const warm = captures.find((c) => c.name === 'warm-on');
  if (cold && warm) summary.push(...formatComparison(cold, warm));
  if (refused) summary.push(`REFUSED: ${refused}`);
  for (const n of notes) summary.push(`note: ${n}`);

  const result: ProbeResult = {
    schema: MAPVIEW_SCHEMA, tool: 'tools/mapview-hitch.ts', at: d.now().toISOString(), label: o.label, scenario: d.scenario.name, page: d.pageUrl,
    options: { scenario: o.scenario, secs: o.secs, offSecs: o.offSecs, preMs: o.preMs, via: o.via, hold: o.hold, mapsDir: o.mapsDir, minMs: o.minMs, top: o.top, label: o.label, profileFiles: o.profileFiles, attended: o.attended },
    renderer: d.renderer, preflight: d.preflight, pins: d.pins,
    symbolication: { source, scripts: urls.length, mapped, missing },
    stateBefore, stateAfterCold: raws[0]?.stateAfter ?? null, notes, captures, profileFiles: [], summary,
  };
  if (refused) log(`[mapview-hitch] ${refused}`);
  return { result, exitCode: refused ? EXIT_REFUSED : 0, profiles };
}

/** Writes the JSON (and the .cpuprofile files unless --no-profile-files); returns the JSON's path. */
export function writeOutputs(o: MapviewOptions, outcome: ProbeOutcome, when: Date): string | null {
  if (!outcome.result) return null;
  mkdirSync(o.outDir, { recursive: true });
  const file = join(o.outDir, resultFileName(when, o.label ?? undefined));
  if (o.profileFiles) {
    for (const p of outcome.profiles) {
      const pf = file.replace(/\.json$/, `-${p.name}.cpuprofile`);
      writeFileSync(pf, JSON.stringify(p.profile));
      outcome.result.profileFiles.push(pf);
    }
  }
  writeFileSync(file, JSON.stringify(outcome.result, null, 2) + '\n');
  return file;
}

// ---------------------------------------------------------------------------------------------------------------------
// The live path
// ---------------------------------------------------------------------------------------------------------------------

async function fetchTextHttp(url: string): Promise<string | null> {
  try {
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 15_000);
    try { const r = await fetch(url, { signal: ctl.signal }); return r.ok ? await r.text() : null; } finally { clearTimeout(timer); }
  } catch { return null; }
}

async function liveBody(o: MapviewOptions, pre: PreflightResult, log: (s: string) => void): Promise<number> {
  let scenario: PerfScenario;
  try { scenario = loadScenario(o.scenario); } catch (e) { log(`[mapview-hitch] ${(e as Error).message}`); return EXIT_USAGE; }
  const { closeOwnPageWithBrowser, closeOwnPages, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const url = await ablateGameUrl(scenario.pins);
  let browser: Awaited<ReturnType<typeof enterWorld>>['browser'] | null = null;
  try {
    const s = await enterWorld({ url, role: 'perf', cb: 'mapview-hitch', needsStaff: true, timing: true, viewport: { width: 1568, height: 775 }, ...sessionArgs() });
    browser = s.browser; const page = s.page;
    closeOwnPageWithBrowser(browser, page);
    const perf = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    const renderer = await readRenderer(perf);
    log(`[mapview-hitch] renderer ${formatRenderer(renderer)}`);
    if (renderer.software) { log(`[mapview-hitch] the page renders on a software rasteriser (${renderer.gpu}): frame times say nothing about a real GPU, so the run is refused (attach a hardware-GPU browser)`); return EXIT_REFUSED; }
    const went = await gotoScenarioTask(perf, scenario);
    if (!went.arrived || !went.report) { log(`[mapview-hitch] ${scenario.name}: the teleport never reached its target cell and position`); return EXIT_REFUSED; }
    for (const c of went.report.checks.filter((x) => !x.ok)) log(`[mapview-hitch] pin FAIL ${c.pin}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}`);
    if (!went.report.held) { log(`[mapview-hitch] ${scenario.name}: a pin did not hold`); return EXIT_REFUSED; }
    // A text field with focus takes the key press: leave it before the first one.
    await page.evaluate('(() => { const e = document.activeElement; if (e && e !== document.body && e.blur) e.blur(); })()');
    const cdp = await page.context().newCDPSession(page);
    const outcome = await runProbe(o, {
      page: { evaluate: (js) => page.evaluate(js), waitForTimeout: (ms) => page.waitForTimeout(ms), keyboard: { press: (k) => page.keyboard.press(k) } },
      cdp: { send: (m, p) => (cdp as unknown as { send(m: string, p?: object): Promise<unknown> }).send(m, p) },
      fetchText: fetchTextHttp, log, now: () => new Date(), scenario, renderer, preflight: pre, pins: went.report,
      pageUrl: page.url().replace(/password=[^&]*/, 'password=...'),
    });
    await cdp.detach().catch(() => undefined);
    const endPins = await readPinsTask(perf, scenario).catch(() => null);
    if (outcome.result) (outcome.result as ProbeResult & { pinsAtEnd?: unknown }).pinsAtEnd = endPins ? { held: endPins.held, failures: endPins.checks.filter((c) => !c.ok) } : null;
    const file = writeOutputs(o, outcome, new Date());
    if (outcome.result) { for (const l of outcome.result.summary) console.log(l); }
    if (file) console.log(`wrote ${file}${outcome.result?.profileFiles.length ? ` (+ ${outcome.result.profileFiles.length} .cpuprofile files)` : ''}`);
    return outcome.exitCode;
  } finally {
    await browser?.close().catch(() => undefined);
    await closeOwnPages();
  }
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  let o: MapviewOptions;
  try { o = parseArgs(argv); } catch (e) { log(`[mapview-hitch] ${(e as Error).message}`); log('usage: mapview-hitch [--scenario town-40fps] [--secs 20] [--off-secs 10] [--pre-ms 1500] [--via key|action] [--hold none|fog|degrade|both] [--maps DIR] [--min-ms 100] [--top 25] [--label L] [--out-dir D] [--no-profile-files] [--attended]'); return EXIT_USAGE; }
  if (!o.attended) { const bad = idleOverrideProblem(); if (bad) { log(`[mapview-hitch] ${bad}`); return EXIT_USAGE; } }
  const live = liveRunner({ ports: preflightPorts(argv), ...(o.attended ? { idleMinSecs: 0 } : {}) });
  return live((pre) => liveBody(o, pre, log));
}

// Run only as the entry point: the tests import parseArgs / runProbe.
if (process.argv[1] && /mapview-hitch\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[mapview-hitch] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    if (code === EXIT_PREFLIGHT_ERROR || code === EXIT_PREFLIGHT_SKIP || code === EXIT_USAGE) process.exit(code);
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
