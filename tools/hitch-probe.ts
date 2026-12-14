/**
 * hitch-probe — attribute frame hitches to code. Records a CDP CPU profile, every
 * Long Animation Frame and every long task while the game runs, then names the
 * functions that held the main thread inside each one.
 *
 * Two modes:
 *
 *  - Session (default): perf-soak's phases (arrive, run 10 s, cycle panels, fight,
 *    chat, idle) at one or more POIs; prints each long frame's functions.
 *
 *  - Run (`--run SECS`, PERF.run-hitches 2026-11-15): the way a player meets the
 *    landblock-loading hitches. At each stop: teleport (unthrottled) and settle, then
 *    under `--throttle N` (CDP CPU throttling, a stand-in for a slow laptop CPU):
 *      steady  `--steady SECS` of running in a tight circle (W+D) where everything is
 *              already loaded: the per-frame cost with nothing loading;
 *      run     SECS of running straight on `--yaw DEG`, crossing
 *              landblocks; the probe turns 90° when the character stops moving.
 *    For each phase it reports long-task ms per minute (the same PerformanceObserver
 *    'longtask' sum the first_minute telemetry sends as longTaskMs), the worst task,
 *    frame mean / p95 from rAF, frameStep's own phase split (__ac.framePhases), the
 *    whole phase's self time by area (tools/lib/profile-area.ts), and the functions
 *    (inclusive + self) that ran inside long tasks, summed, per minute.
 *
 * --yaw is acDebug.setPlayerYaw's yaw in degrees. The character runs along (-sin yaw, -cos yaw) in world
 * x (east) / z (north) (main.ts OutdoorMovement forward), so 0 = SOUTH, 90 = WEST, 180 = north, 270 = EAST.
 * The default 90 runs west (kept so older run files stay comparable); pass --yaw 270 to run east. Measured
 * 2026-12-03 at 58.5N 10.3W: --yaw 90 moved x 21986 -> 21895, --yaw 270 moved x 21998 -> 22091.
 * SwiftShader makes GPU-bound frames slow everywhere: use --gpu for frame numbers.
 * Usage: npx tsx tools/hitch-probe.ts [--stops Arwic,Cragstone] [--min-ms 100] [--gpu] [--attach http://127.0.0.1:9345] [--profiler-settle-ms 2000]
 *          [--run 60 --steady 20 --yaw 90 --throttle 4] [--draw-distance 3] [--pin-adapt]
 *          [--run SECS --autoplay patrol|patrol-nocombat|fight [--zone-wait 10]] [--start '@teleloc 0x86020115 [190 -240 -11.5] 1 0 0 0']
 *          [--eval 'js run once after arrival (A/B toggles)'] [--tag name] [--require god] [--require 'wielded:<item name>'] [--require 'level>=N']
 *   --autoplay MODE    (MODE = patrol | patrol-nocombat | fight; auto-play Phase 0; needs --run SECS; the worker scope doc, section 4) in place of the steady and run phases, turn auto-play
 *                      on through the `?diag=1` hook `__ac.autoPlayRun(attack, nav)` (it goes through the auto-play guards: refused inside a Thread or
 *                      when auto-play is not allowed, which ends the run with exit 3), record for SECS seconds under --throttle, turn it off. The
 *                      phase is named `<stop>:autoplay`. `patrol` is the HUD's Attack + Nav run (`autoPlayRun(true, true)`: the route walked WITH
 *                      combat, the way a player gets Patrol; since 2026-12-08, before that `patrol` was Nav only). `patrol-nocombat` is the HUD's Nav-only
 *                      run (`autoPlayRun(false, true)`: the route walked, nothing fought; each stop's `mode` and the top-level `autoplayMode` read `patrol-nocombat`; `combat` is false), kept for measuring pure
 *                      walking. WITH COMBAT ON THE FRAME STATISTICS INCLUDE FIGHTING (swings, spells, target and loot work, damage numbers), so they are NOT
 *                      comparable with earlier combat-off patrol runs: compare a `patrol` run only with another `patrol` run, and a combat-off run only with
 *                      `patrol-nocombat`. `turnOnCallMs` (how long the hook call took) also includes the loadout and weapon gather that combat-on Patrol does
 *                      before it starts, so it is not comparable with combat-off runs either. The top-level JSON `autoplayMode` is `patrol`, `patrol-nocombat`
 *                      or `fight`. Each stop's report records `mode`, `combat`, `attack` and `nav` as sent (also printed on the stop's header line).
 *                      `fight` is the HUD's Attack-only run (attack true, nav false: Auto Fight, no route), which needs hostile creatures
 *                      around (the perf-lab scenario autoplay-fight spawns some). The report adds, per stop (JSON `autoplay`, and printed):
 *                        - the "turn-on" set: every long task and Long Animation Frame overlapping the 2 s after the turn-on call (ends at or after it and starts
 *                          within 2 s; the call's own task is included and marked `begins before turn-on`), with durations;
 *                        - per `ap:*` span (ap:graph, ap:tour, ap:route, ap:ribbon-step, ap:lof, ap:probe, plus the planner worker's ap:handoff and ap:need; `performance.measure` entries from
 *                          dreamweave/autoplay/apSpans.ts, each call one entry; tour slices are one entry each): count, p50, p95, p99 and max ms;
 *                        - per-frame p95 / p99 (and p50, max) of each routine part (scan, meta, plan, loot, nav, upkeep, other);
 *                        - the share of frames in which ap:ribbon-step + ap:graph exceeds 4 ms (an UPPER BOUND on the ribbon's cost: ap:graph also
 *                          holds graph builds triggered by the tour and the walk), and the share where ap:ribbon-step alone does.
 *                        - frame statistics: p50 / p95 / p99 of the rAF gaps (the interval between animation frames, `frameStats.rafGapMs`) and the counts
 *                          strictly over 50 ms and over 100 ms; the probe has no other per-frame time source for the whole frame, so these are gaps, not frame cost;
 *                        - per span: total ms beside the count (`totalMs`), and `tourTotalMs`, the sum of the ap:tour slices;
 *                        - the `ap:*` spans overlapping each turn-on long task and Long Animation Frame (top three printed, all in the JSON `spans`), and
 *                          for EVERY long task of 50 ms or more in the run (`longTasksOver50`), with times relative to turn-on;
 *                        - a death: the page's console line `[AC] Player died (ACE mode)` (main.ts checkPlayerDeath; the watcher and the line matcher are
 *                          watchDeaths / isDeathLine in the lib) is watched for the whole run, and the first one inside the stop's window is recorded in `death`
 *                          (time after turn-on; the time is the tool's clock, so approximate). ANY death in the window marks the run `invalid` with
 *                          `kind: 'death'` whether or not a teleport follows: the auto-play run ends at a death (the routine stops with reason `died`), so the
 *                          statistics are cut AT THE DEATH, at its time minus 500 ms for the clock (`statsWindow.cutAtDeath`), or at a teleport if that was
 *                          earlier (the earlier of the two; `cutAtTeleport`). With combat on the character can die (in dungeon 0x0280 about 11 s after turn-on)
 *                          and the server respawns it elsewhere about 2 s later. A teleport seen no more than 15 s after the death is named as its respawn in
 *                          the same reason; a later one is reported as a separate teleport. Exit 6 when the death or its teleport is inside the 2 s turn-on
 *                          window, else 0. `invalidity` ({ cause, reason, inTurnOnWindow }) is the stop's verdict.
 *                        - combat counts: `combatStats` (`combat` stays the on/off boolean) { attacks, attackRequests, firstAttackAfterTurnOnMs, lastAttackAfterTurnOnMs, notMeasured } counts, inside the statistics window
 *                          (so a death or teleport cut applies), the console lines `[CommenceAttack]` (the server started a swing or shot: `attacks`) and `[AC] Sent
 *                          TargetedMelee/MissileAttack` (the client's requests: `attackRequests`, fewer, one request starts a repeat chain). Times are the tool's clock, so
 *                          approximate. NOT measured (listed in `notMeasured`, no number given): hits, damage dealt, kills, damage taken and spell casts. They exist only as
 *                          chat lines, which an auto-play run does not echo to the console (main.ts agentChatConsoleLine is false without the page API), and the chat
 *                          window's DOM is filtered by the player's tab settings and has no times; a page-side hook (a timestamped combat-line buffer or counters under
 *                          ?diag=1) would be needed. With combat on and no swing over a window of at least 5 s the stop prints a WARNING (`combatWarning`; not invalid).
 *                        - a run that never ran: a patrol stop (either mode) whose character moved under 3 m over a window of at least 5 s with no
 *                          walking span (`ap:route`, `ap:ribbon-step`, `ap:probe`) starting after the first second (`ap:graph` and `ap:tour` are planning and run before the
 *                          weapon check, so they do not count as running) is marked `invalid` with `kind: 'not-running'` and exit 7. The debug hook answers ok even when the routine
 *                          stops at once; with combat on the likely cause is no weapon equipped (the controller stops with no-weapon or a fault). Fight is not
 *                          judged (it may idle with nothing to fight). The run's `kind` is 'mixed' when its invalid stops differ in cause.
 *                        - a teleport (a second LoginComplete after turn-on, or a position jump beyond TELEPORT_JUMP_BASE_M + MAX_RUN_SPEED_MPS * the sample gap,
 *                          tools/lib/autoplay-probe-lib.ts) is recorded in `teleport` with its time after turn-on; every statistic above is then cut to the window
 *                          BEFORE it (`statsWindow`), and the run is marked `invalid` with a teleport reason (the report is still written). A teleport after the
 *                          2 s turn-on window exits 0; one inside it exits 6.
 *                      The page stores at most 50000 measures per span (apSpans.ts); the report says so when a span hit the cap (span percentiles
 *                      are then from the first samples, the frame sums and shares stay complete). Preflight: before any teleport (and again after it), the
 *                      probe polls `__ac.autoPlayZone()` for up to --zone-wait seconds (default 10) until the Thread zone is `outside`. Exit 5: the server never
 *                      answered the zone request (usually a server build without ACE #2454); nothing was measured. Exit 3 also covers a character inside a
 *                      Thread and a page without the hook. Exit 3: auto-play was refused (Thread, not allowed, no hook).
 *                      Spans nest (ap:graph runs inside ap:route and the tour's first slice), so do not add them to each other. Percentiles are the
 *                      probe's own (sorted, index floor(p * n)); the math is tools/lib/autoplay-probe-lib.ts. Start where the mode has something
 *                      to do: patrol in a dungeon with `--start` (the turn-on tour is the point), fight in the autoplay-fight scenario's spot.
 *   --require REQ      (repeatable) the character state this run depends on, checked ONCE right after login and before any teleport or measurement
 *                      (tools/lib/required-state.ts; one page read, no round trips). REQ = `god` (level 999 and max health >= 90000), `wielded:<item name>`
 *                      (that item in a main-hand slot) or `level>=N`. A failed `god` is repaired once (`@god`, wait up to 10 s for the page to show it, re-check);
 *                      `wielded` and `level` are check-only. `@ungod` is never sent, and a `god` repair is NOT recorded as owed: `--require god` leaves the character in god mode on purpose. A null / zero read or a not-yet-wielded item is polled for up to 5 s before judging, and `@god` is never sent on a null read. The result is the JSON `requiredState` { before, after, applied } (absent
 *                      without --require). Still not satisfied: nothing is measured, exit 8. The test account is shared, so another tool can change god mode
 *                      between runs: any run that depends on character state must pass --require. `--autoplay patrol` / `fight` (combat on) without
 *                      --require prints a warning. An unparseable REQ is a usage error (exit 2).
 *   --draw-distance N  set Landscape Draw Distance (the reporter's adaptive steps had it at 3).
 *   --pin-adapt        stop dynamic resolution from changing ratio / distance during the
 *                      measured phases (A/B runs need the same load on both sides).
 * Production streams DATs: pass AC_URL with &datSet=<pointer> (docs/perf-pass-2026-11-15.md).
 * Writes verification/perf/hitch-<utc>[-tag].json.
 *
 * Measurement-artifact fixes (2026-11-30). Old files and new files differ; the JSON says which:
 *  - Profiler settle: after Profiler.start the tool waits `--profiler-settle-ms N` (default 2000, 0 disables; recorded as
 *    `settleMs`) before the first phase, and records how long starting the profiler took as `profilerStartMs`. Starting the
 *    profiler on a fully loaded page was itself a ~400 ms long frame, reported "just before the teleport tunnel" at the first
 *    stop of every run. (The existing `--settle-ms` is the post-teleport settle and keeps its meaning and default.)
 *  - Phase by START time: `phaseAtStart` (new) is the phase in force when the long frame / long task began, computed by
 *    phaseAt() in tools/lib/perf-measure-lib.ts from `phaseChanges` ({ name, t } on the page clock). The old `phase` field
 *    (the phase at DELIVERY to the observer) is kept as is. The per-phase summaries, the console grouping and
 *    coverSplit.perPhase now use phaseAtStart (`phaseAttribution: 'start'`), so a boundary frame can be counted in a different
 *    phase than in old files.
 *  - Profile-to-page time: samples are mapped with the EXACT clock offset, page ms = profile us / 1000 - NavigationStart * 1000
 *    (CDP Performance.getMetrics, read just before Profiler.stop): `profileMapping: 'navstart'`, `profileClockOffsetMs`,
 *    `endTimeInBracket: true`. The old mapping used the midpoint of the Profiler.start bracket (`startBracket`, still written).
 *    The profile's endTime is stamped at the START of Profiler.stop and the rest of the stop bracket is serialization, so the
 *    stop-bracket midpoint is not an anchor either. The stop bracket is only a check: if the derived endTime is outside
 *    [before - 5, after + 5] ms, or NavigationStart could not be read, endTime is anchored at `before` instead
 *    (`profileMapping: 'stop-before'`, `endTimeInBracket: false`). Samples outside [startTime, endTime] are clamped and counted
 *    in `profileSamplesClamped` (warned on the console); the mapping never throws after the run. `profileStartAnchorDeltaMs` is how
 *    far apart the new mapping and the old start anchor put the profile's first instant.
 *  - Frame statistics: rAF gaps (frame mean / p95 / max / count) are attributed by the gap's START (t - d) through phaseAt;
 *    frameStep phase splits (__ac.framePhases) and position samples stay attributed by the phase at the moment they were taken
 *    (frameAttribution in the JSON says which is which).
 *  - Throttling is unchanged: in run mode setCPUThrottlingRate is still applied inside the per-stop loop (before the arrive phase
 *    with --throttle-arrive, else after settled), after the new settle wait, so every throttled phase is throttled exactly as before.
 *  - Arrive-phase warm-up data (additive JSON `arrive`, one entry per stop): `stateSequence` (the portal state changes over the arrive
 *    phase, page ms, with `durMs` each), `stateDurationsMs` ({'1'..'6'}: ms in each teleport state; 4 = TunnelContinue, the state the tunnel
 *    holds while the shader warm-up runs) plus `stateOffMs` / `stateUnknownMs` / `stateOtherMs` (they sum to `windowMs`), computed by
 *    stateDurations() in tools/lib/perf-measure-lib.ts from the per-rAF records; `rendererWarmup` { phaseBefore, phaseAfter, before, after,
 *    delta } = window.__ac.rendererWarmup.stats sampled before the teleport command and after the stop settles (every numeric field is
 *    copied, so stats the page adds later appear on their own); `compileTraceFrames` = window.__ac.compileTrace.frames inside the phase
 *    (the page keeps the last 80 only: `compileTraceMayBeTruncated`). The window is the arrive phase, which includes the settle wait.
 *    `endState` (per `arrive` entry) is the teleport state 1-6 still open when the window ended, else null: when non-null that state's
 *    `stateDurationsMs` is TRUNCATED at the window end, never read it as the real duration (a console warning is printed). In `rendererWarmup.delta`
 *    a max-type stat (key matches /max/i) is `after` when the mark rose during the window and null otherwise. The after-samples are taken after the
 *    NEXT phase() call (so they do not stretch the arrive phase); `afterProbeMs` is how long they took.
 *  - `--throttle` / `--throttle-arrive` only work in run mode (the CPU throttle is applied only there); in session mode they exit 2 with a usage
 *    error naming the run-mode flags instead of recording unthrottled numbers labelled Nx.
 *  - Each report entry also carries `renderStart` (the long frame's renderStart on the page clock).
 *  - Session guard (PERF.p1-tools-session-end): `startedAt` is the run's START wall-clock time (ISO; the file name carries the END
 *    time). `sessionEvents` lists the page console lines about the session (LoginComplete, world teardown, session end, account boot;
 *    sessionEventKind in tools/lib/perf-measure-lib.ts) with `wallMs` and page time `t`; `measureWindow` { start, end } (ISO) is the span
 *    they are judged in. A run whose world was torn down, whose session ended or was booted inside that window, or whose LoginComplete
 *    wait timed out is written with `invalid: { reason }`, prints one `INVALID RUN:` line and exits 4 (exit 2 stays the usage error).
 *    A lost session also ends the run at once: the LoginComplete wait stops, the remaining stops are skipped, and the JSON is
 *    written from what was recorded. The window ends when the CPU profile stops (the page reads after it do not count).
 *    Another client logging into the same account does exactly this. tools/perf-compare.ts refuses a file marked invalid.
 * --start is ONE value applied to every stop: with more than one stop the probe warns that every stop starts at the same location, and each autoplay report
 * records the command actually used (`startUsed`, `--start` or `@telepoi <stop>`). A detected teleport also carries `jump.lastGood` and `jump.firstBad`, the raw
 * position samples on either side of the jump (the saved `path` keeps every fourth sample only).
 * Exit 8: a `--require` state was not satisfied after login (nothing was measured; the before / after checks are printed as JSON on stderr).
 * Exit 6: a death or teleport inside the 2 s turn-on window of ANY stop of an --autoplay run (the report is still written, marked invalid); exit 7: a patrol
 * stop that never ran (see above), when no stop is in the 6 case. A teleport marks
 * `invalid` with `kind: 'teleport'` ('death', 'not-running' or 'mixed' when the invalid stops differ, see above) and `stops` (a session fault has no `kind`): the auto-play statistics stand over `statsWindow`, but the whole-phase sections
 * (summaries, report, longTasks) include the part after the teleport, so perf-compare refuses the file. A LoginComplete time is the tool's clock (approximate,
 * `clock` says so); a position jump wins when both exist. Per stop, spans are read at the end of that stop (the next turn-on clears the page's stores).
 * Every run also records the WebGL renderer string (JSON `renderer`, printed once after login); that is one extra page.evaluate before the measured
 * window in every run, the only other change to a run without --autoplay.
 * Exits (tools/lib/game-session.ts header): 75 = the account is held by another tool, 78 = the account is not
 * Developer / Admin (the line names the console command), 73 = the lock directory cannot be created, 64 = bad AC_ACCOUNT_WAIT.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page } from 'playwright';
import { REPO, adminCommand, enterWorld, gameUrl, sessionArgs, watchSessionEvents } from './lib/game-session.ts';
import { profileArea } from './lib/profile-area.ts';
import { REQUIREMENT_USAGE, REQUIRED_STATE_EXIT, ensureRequiredState, formatStateResult, parseRequirements, requiredStateReport, type EnsureResult } from './lib/required-state.ts';
import { formatRenderer, readRenderer, type RendererRecord } from './lib/perf-renderer.ts';
import { parseAutoplayMode, parseZoneWait, watchDeaths, watchCombat, autoplayLabel, zoneWaitDecision, type ZoneObservation, assembleHitchReport, buildAutoplayReport, startWarning, invalidMessage, teleportRunVerdict, runFlags, RIBBON_GRAPH_THRESHOLD_MS, type ApMeasure } from './lib/autoplay-probe-lib.ts';
import { CONTENT_SIZE_JS, FIRST_DRAW_UPLOADS_JS, HITCH_PROBE_PAGE_SCRIPTS, INVALID_RUN_EXIT, classifySession, firstFatalSince, measureWindowOf, teleportWaitState, WARM_TIMELINE_JS, firstDrawInWindow, contentSizeInWindow, firstStateStart, overlapsContentRead, tagArg, timelineDropped, timelineInWindow, warmTimelineSummary, type ContentSize, type ContentSizeSample, type WarmTimelineDump } from './lib/perf-measure-lib.ts';
import { PORTAL_TUNNEL_FRAMES_JS, RENDERER_WARMUP_JS, STALL_PROBE_JS, compileTraceInWindow, numericStats, phaseWindow, stateDurations, throttleUsageError, warmupDelta, coverSplit, coveredCadence, localTargetError, longFrameStates, normalizeTunnelFrames, chooseProfileClock, mapProfileSamples, phaseAt, profileTimeToPage, stateRecordOf, tagLongFrame, tunnelCadence, type PhaseChange, type RafRecord, type StateRecord, type WarmupSample } from './lib/perf-measure-lib.ts';

const STARTED_AT = new Date().toISOString();
const args = process.argv.slice(2);
const arg = (n: string) => { const i = args.indexOf(`--${n}`); return i > -1 ? args[i + 1] : undefined; };
const STOPS = (arg('stops') ?? 'Arwic').split(',');
const MIN_MS = Number(arg('min-ms') ?? 100);
const RUN_SECS = arg('run') ? Number(arg('run')) : 0;
const STEADY_SECS = Number(arg('steady') ?? 20);
const YAW_DEG = Number(arg('yaw') ?? 90); // 90 = WEST (0 = south, 270 = east): see the header
const THROTTLE = Number(arg('throttle') ?? 1);
const DRAW_DISTANCE = arg('draw-distance') ? Number(arg('draw-distance')) : null;
const PIN_ADAPT = args.includes('--pin-adapt');
const autoplayArg = parseAutoplayMode(arg('autoplay'), args.includes('--autoplay'), RUN_SECS);
if (autoplayArg.error) { console.error(`[hitch-probe] ${autoplayArg.error}`); process.exit(2); }
const AUTOPLAY = autoplayArg.mode;
/** `--autoplay patrol` runs with combat on, `patrol-nocombat` with it off (Fight always attacks); recorded per stop. */
const AUTOPLAY_COMBAT = autoplayArg.combat;
const zoneWaitArg = parseZoneWait(arg('zone-wait'));
if (zoneWaitArg.error) { console.error(`[hitch-probe] ${zoneWaitArg.error}`); process.exit(2); }
const ZONE_WAIT_MS = zoneWaitArg.ms;
const EVAL = arg('eval');
const tagged = tagArg(args);
if (tagged.error) { console.error(`[hitch-probe] ${tagged.error}`); process.exit(2); }
const TAG = tagged.tag;
const SETTLE_MS = Number(arg('settle-ms') ?? 20000);
/** Wait after Profiler.start, before the first phase, so the profiler's own start cost is not measured as a hitch (0 disables). */
const PROFILER_SETTLE_MS = Number(arg('profiler-settle-ms') ?? 2000);
if (!Number.isFinite(PROFILER_SETTLE_MS) || PROFILER_SETTLE_MS < 0) { console.error(`[hitch-probe] --profiler-settle-ms must be a number >= 0 (got ${arg('profiler-settle-ms')}). Usage: --profiler-settle-ms 2000 (0 disables the wait).`); process.exit(2); }
/** A teleport command to use instead of `@telepoi <stop>` (e.g. a dungeon cell: '@teleloc 0x8602023A [60 -20 0.005] 1 0 0 0'). */
const START = arg('start');
{ const w = startWarning(STOPS, START); if (w) console.warn(`[hitch-probe] WARNING: ${w}`); }
/** Throttle from the teleport on, so the arrival's object builds run at the slow CPU too (measured as the `arrive` phase). */
const THROTTLE_ARRIVE = args.includes('--throttle-arrive');
const throttleErr = throttleUsageError(THROTTLE, RUN_SECS, THROTTLE_ARRIVE);
if (throttleErr) { console.error(`[hitch-probe] ${throttleErr}`); process.exit(2); }
// `--require` (repeatable): the character state this run depends on (tools/lib/required-state.ts), checked after login and before anything else.
const requireValues: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] !== '--require') continue;
  const v = args[i + 1];
  if (v === undefined || v.startsWith('--')) { console.error(`[hitch-probe] --require needs a value. Usage: ${REQUIREMENT_USAGE}`); process.exit(2); }
  requireValues.push(v);
}
const requireParsed = parseRequirements(requireValues);
if (requireParsed.errors.length) { for (const e of requireParsed.errors) console.error(`[hitch-probe] ${e}`); process.exit(2); }
const REQUIREMENTS = requireParsed.ok;
if (AUTOPLAY && AUTOPLAY_COMBAT && !REQUIREMENTS.length) console.warn(`[hitch-probe] WARNING: --autoplay ${AUTOPLAY} runs with combat on and no --require was given: a character that is not in god mode (or has no weapon) dies or idles and the run measures that. Pass --require god --require 'wielded:<weapon>'.`);
const PANEL_KEYS = ['F12', 'F8', 'F9', 'F5', 'F6', 'F3', 'F4', 'F10', 'F11'];

// This tool documents remote (production) runs, so a non-local target is a warning, not a refusal.
const targetErr = localTargetError(gameUrl({ role: 'perf' }));
if (targetErr) console.warn(`[hitch-probe] WARNING: non-local target (${targetErr}). This tool sends admin commands (@telepoi, @create, soak chat) to that server.`);
// The perf tools' own account (PERF_ACCOUNT; AC_ACCOUNT overrides), claimed before the login (tools/lib/account-lock.ts).
// --attach / AC_ATTACH (sessionArgs): drive an already-running browser, e.g. Windows Edge on the real GPU from WSL.
const { browser, page, profileMode } = await enterWorld({ ...sessionArgs(), role: 'perf', needsStaff: true });
const cdp = await page.context().newCDPSession(page);
const session = watchSessionEvents(page);
// `--autoplay`: the wall-clock times of the page's `[AC] Player died (ACE mode)` console lines (a death is otherwise only seen as the respawn's position jump); mapped to page times after the run.
const deaths = AUTOPLAY ? watchDeaths(page) : null;
// `--autoplay`: the console's attack lines ([CommenceAttack], [AC] Sent Targeted*Attack), counted per stop in the statistics window (combatLineKind in the lib says what that does and does not measure).
const combatWatch = AUTOPLAY ? watchCombat(page) : null;
// The WebGL renderer this run measured on (every run, not only --autoplay): a frame number is meaningless without the GPU it came from.
let rendererRecord: RendererRecord | null = null;
try { rendererRecord = await readRenderer(page); console.log(`[hitch-probe] in world; renderer ${formatRenderer(rendererRecord)}`); }
catch (e) { console.warn(`[hitch-probe] could not read the renderer string: ${(e as Error).message.split('\n')[0]}`); }
// `--require`: check (and for god, repair once) right after login, before any teleport, probe or measurement.
let requiredState: EnsureResult | null = null;
if (REQUIREMENTS.length) {
  requiredState = await ensureRequiredState(page, REQUIREMENTS);
  console.log(formatStateResult('before', requiredState.before));
  if (requiredState.applied.length) console.log(formatStateResult(`after ${requiredState.applied.join(' ')}`, requiredState.after));
  if (!requiredState.after.ok) {
    console.error(`[hitch-probe] required state not satisfied after login; nothing was measured (exit ${REQUIRED_STATE_EXIT}). ${JSON.stringify({ requiredState: requiredStateReport(requiredState) })}`);
    await browser.close().catch(() => {});
    process.exit(REQUIRED_STATE_EXIT);
  }
}
/**
 * `--autoplay` preflight: poll the page's Thread zone (`__ac.autoPlayZone()`) until it is outside, for up to --zone-wait; fail fast otherwise
 * (zoneWaitDecision). Run once in world before anything else, and again after the --start teleport (which can reset the zone to unknown).
 */
async function requireZone(when: string): Promise<void> {
  const seen: ZoneObservation[] = [];
  const t0 = Date.now();
  for (;;) {
    seen.push(await page.evaluate(`(window.__ac && window.__ac.autoPlayZone) ? window.__ac.autoPlayZone() : 'no-hook'`).catch(() => 'no-hook') as ZoneObservation);
    const d = zoneWaitDecision(seen, Date.now() - t0, ZONE_WAIT_MS);
    if (d.action === 'proceed') return;
    if (d.action === 'fail') {
      console.error(`[hitch-probe] auto-play ${AUTOPLAY} cannot start (${when}): ${d.message}`);
      if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
      await browser.close().catch(() => {});
      process.exit(d.exit);
    }
    await page.waitForTimeout(250);
  }
}
/** Teleport commands whose LoginComplete wait ran out (the run is then invalid). */
const loginCompleteTimeouts: string[] = [];
/** Set when a fatal session event (teardown, session end, boot) arrived: the remaining stops are not run. */
let sessionLost = false;

/**
 * Send the teleport and wait (up to 60 s) for its LoginComplete (sessionEventKind 'login-complete', via the session
 * recorder), then settle. Stops waiting at once when the session is lost (teleportWaitState 'fatal'): no settle, and
 * the caller ends the run.
 */
async function settleTeleport(p: Page, cmd: string, settleMs = 4000): Promise<void> {
  const since = Date.now();
  await adminCommand(p, cmd);
  let st = teleportWaitState(session.events, since);
  for (let i = 0; i < 120 && st === 'waiting'; i++) { await p.waitForTimeout(500); st = teleportWaitState(session.events, since); }
  if (st === 'fatal') { sessionLost = true; return; }
  if (st !== 'done') loginCompleteTimeouts.push(cmd);
  await p.waitForTimeout(settleMs);
}

if (AUTOPLAY) await requireZone('after login');

// The per-rAF portal state (window.__fr, shared with tools/perf-login-hitch.ts) and the content-size samples (window.__cs), one evaluate each.
for (const js of HITCH_PROBE_PAGE_SCRIPTS) await page.evaluate(js);
const measureStartWall = Date.now();
await page.evaluate(`(() => { window.__loaf = []; window.__lt = []; window.__phase = 'start'; window.__phaseChanges = [{ name: 'start', t: performance.now() }]; window.__frames = []; window.__fp = []; window.__pos = [];
  new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__loaf.push({ phase: window.__phase, start: e.startTime, dur: e.duration, block: e.blockingDuration,
    renderStart: e.renderStart, style: e.styleAndLayoutStart,
    scripts: (e.scripts || []).map((s) => ({ inv: s.invoker, type: s.invokerType, fn: s.sourceFunctionName, forced: s.forcedStyleAndLayoutDuration, url: (s.sourceURL || '').replace(/^.*\\/(src|deps)\\//, '$1/').replace(/\\?.*$/, ''), pos: s.sourceCharPosition, dur: s.duration })) }); })
    .observe({ type: 'long-animation-frame', buffered: false });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push({ phase: window.__phase, start: e.startTime, dur: e.duration }); })
    .observe({ type: 'longtask', buffered: false });
  // Every animation frame's interval, and frameStep's phase split for each frame it ran (telemetry/MainThreadCost.ts).
  let last = -1, lastFp = -1;
  requestAnimationFrame(function tick(t) {
    if (last >= 0) window.__frames.push({ phase: window.__phase, t, d: t - last });
    last = t;
    const fp = window.__ac && window.__ac.framePhases;
    if (fp && fp.frames !== lastFp) { if (lastFp >= 0) window.__fp.push({ phase: window.__phase, t, ms: Array.from(fp.frameMs)${AUTOPLAY ? ', routine: Array.from(fp.routineMs || []), ap: window.__ac.apSpans ? window.__ac.apSpans.takeFrame() : []' : ''} }); lastFp = fp.frames; }
    requestAnimationFrame(tick);
  });
  setInterval(() => { const c = window.acDebug && window.acDebug.collisionState && window.acDebug.collisionState(); if (c) window.__pos.push({ phase: window.__phase, t: performance.now(), x: c.x, z: c.z }); }, 500);
  // Program churn: every WebGLProgram created or released on the world context, by phase. Source: the world canvas's own GL counters (sceneManager.renderer.stats.programList(), C13b:
  // the context is acgl2's, three draws nothing on it), else three's renderer.info.programs (the fdf0e334 baseline build). Both are normalised to { id, name, key }: the stats entry's
  // name is glsl-<hash of its shader sources> and key the two source lengths (stable across runs that link the same shaders), three's key is its cacheKey (name = program name). Counts and timing compare across the two builds; names and keys do not.
  window.__progs = []; let known = new Map();
  const programList = (r) => (r.stats && typeof r.stats.programList === 'function') ? r.stats.programList() : ((r.info && r.info.programs) || []).map((p) => ({ id: p.id, name: p.name, key: p.cacheKey }));
  const scan = () => { const r = window.__ac.sceneManager.renderer; const now = new Map(programList(r).map((p) => [p.id, p]));
    for (const [id, p] of now) if (!known.has(id)) window.__progs.push({ phase: window.__phase, t: performance.now(), op: '+', id, name: p.name, key: p.key.length > 400 ? p.key.slice(0, 400) + '...' : p.key });
    for (const [id, p] of known) if (!now.has(id)) window.__progs.push({ phase: window.__phase, t: performance.now(), op: '-', id, name: p.name, key: p.key.length > 400 ? p.key.slice(0, 400) + '...' : p.key });
    known = now; };
  scan(); setInterval(scan, 50); })()`);

// Phase changes carry a page-clock timestamp set in the same evaluate, so long frames can be attributed by START time (phaseAt).
const phase = (name: string) => page.evaluate(`(() => { window.__phase = ${JSON.stringify(name)}; window.__phaseChanges.push({ name: ${JSON.stringify(name)}, t: performance.now() }); })()`);
const phaseTimes = new Map<string, { t0: number; t1: number }>();
async function timed(name: string, fn: () => Promise<void>): Promise<void> {
  await phase(name);
  const t0 = await page.evaluate('performance.now()') as number;
  await fn();
  const t1 = await page.evaluate('performance.now()') as number;
  phaseTimes.set(name, { t0, t1 });
}
/**
 * Per-stop arrive data (additive JSON `arrive`): the renderer warm-up stats sampled before the teleport command and after the stop settles,
 * the page-clock window of the phase (portal state durations are derived from it after the run) and the compile trace frames at the end.
 */
type FirstDrawDump = { frames: Array<{ t: number; textures: number; geometries: number; netTextures?: number; netGeometries?: number; renderMs: number }> };
interface ArriveCapture { stop: string; phase: string; t0: number; t1: number; warmBefore: WarmupSample | null; warmAfter: WarmupSample | null; compileFrames: Array<{ at: number }> | null; afterProbeMs: number | null; timeline: WarmTimelineDump | null; contentAfter: ContentSize | null; firstDraw: FirstDrawDump | null }
const arriveCaptures: ArriveCapture[] = [];
/** `--autoplay`: one entry per stop, written when auto-play was turned on (page clock). */
/** `--autoplay`: each stop's `ap:*` measures and dropped counts, read at the end of that stop (the next turn-on resets the page's stores). */
const apByStop = new Map<string, { measures: ApMeasure[]; dropped: Record<string, number> }>();
const autoplayRuns: Array<{ stop: string; mode: 'patrol' | 'fight'; combat: boolean; attack: boolean; nav: boolean; turnOnAt: number; turnOnCallMs: number; phase: string }> = [];
async function captureArrive(stop: string, run: () => Promise<void>): Promise<void> {
  const warmBefore = await page.evaluate(RENDERER_WARMUP_JS) as WarmupSample | null;
  const t0 = await page.evaluate('performance.now()') as number;
  await run();
  const t1 = await page.evaluate('performance.now()') as number;
  arriveCaptures.push({ stop, phase: `${stop}:arrive`, t0, t1, warmBefore, warmAfter: null, compileFrames: null, afterProbeMs: null, timeline: null, contentAfter: null, firstDraw: null });
}
/**
 * The after-samples (warm stats, compile trace: three evaluates, the last copying up to 80 frames) run AFTER the caller's next phase() call, so
 * they neither stretch the arrive phase nor add main-thread work to it under throttle. They land in the next phase instead; their duration is
 * recorded as `afterProbeMs`. The compile trace ring keeps the last 80 frames, so a late read can lose old ones (compileTraceMayBeTruncated).
 */
async function sampleArriveAfter(): Promise<void> {
  const c = arriveCaptures[arriveCaptures.length - 1];
  if (!c || c.afterProbeMs !== null) return;
  const p0 = await page.evaluate('performance.now()') as number;
  c.warmAfter = await page.evaluate(RENDERER_WARMUP_JS) as WarmupSample | null;
  const probe = await page.evaluate(STALL_PROBE_JS) as { compileTrace: Array<{ at: number }> | null } | null;
  c.compileFrames = probe?.compileTrace ?? null;
  // PERF.p1-warm-timeline (null without debug globals): the warm-up timeline ring (last 512 working ticks) and the content size now.
  c.timeline = await page.evaluate(WARM_TIMELINE_JS) as WarmTimelineDump | null;
  c.contentAfter = await page.evaluate(CONTENT_SIZE_JS) as ContentSize | null;
  c.firstDraw = await page.evaluate(FIRST_DRAW_UPLOADS_JS) as FirstDrawDump | null;
  c.afterProbeMs = (await page.evaluate('performance.now()') as number) - p0;
}
const setYaw = (deg: number) => page.evaluate(`window.acDebug.setPlayerYaw(${(deg * Math.PI) / 180})`);

await cdp.send('Profiler.enable');
await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
const t0Page = await page.evaluate('performance.now()') as number;
await cdp.send('Profiler.start');
const t1Page = await page.evaluate('performance.now()') as number;
const profilerStartMs = t1Page - t0Page;
if (PROFILER_SETTLE_MS > 0) await page.waitForTimeout(PROFILER_SETTLE_MS); // still phase 'start'; throttling is applied later, per stop

for (const stop of STOPS) {
  // A session lost during the previous stop's steady / run / session phases: stop here too.
  if (firstFatalSince(session.events, measureStartWall)) { sessionLost = true; break; }
  if (RUN_SECS > 0) {
    if (DRAW_DISTANCE !== null) await page.evaluate(`window.__ac.setLandscapeDrawDistance(${DRAW_DISTANCE})`);
    if (EVAL) await page.evaluate(EVAL);
    if (THROTTLE > 1 && THROTTLE_ARRIVE) await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });
    await captureArrive(stop, () => timed(`${stop}:arrive`, async () => {
      await settleTeleport(page, START ?? '@telepoi ' + stop, 2000);
      if (!sessionLost) await page.waitForTimeout(SETTLE_MS);
    }));
    if (sessionLost) {
      if (THROTTLE > 1 && THROTTLE_ARRIVE) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
      break;
    }
    await phase(`${stop}:settled`);
    await sampleArriveAfter();
    if (AUTOPLAY) await requireZone('after the teleport'); // a teleport can reset the zone to unknown until the server answers again
    await page.mouse.click(780, 250);
    if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });
    if (PIN_ADAPT) await page.evaluate(`(() => { const d = window.__ac.sceneManager.dynamicResolution; if (d && !d.__pinned) { d.__pinned = true; d.frame = () => {}; } })()`);
    if (AUTOPLAY) {
      const flags = runFlags(AUTOPLAY, AUTOPLAY_COMBAT);
      await timed(`${stop}:autoplay`, async () => {
        try {
        // The run starts from empty span stores (reset), so the cap and the dropped counts belong to this run; t is read right after, before the hook.
        const on = await page.evaluate(`(() => { if (window.__ac && window.__ac.apSpans) window.__ac.apSpans.reset(); const t = performance.now(); const hook = window.__ac && window.__ac.autoPlayRun;
          if (!hook) return Promise.resolve({ t, ms: 0, r: { ok: false, reason: 'no-hook (is the page ?diag=1 and the DreamWeave edition?)' } });
          return hook(${flags.attack}, ${flags.nav}).then((r) => ({ t, ms: performance.now() - t, r })); })()`) as { t: number; ms: number; r: { ok: boolean; reason?: string } };
        if (!on.r.ok) {
          console.error(`[hitch-probe] auto-play ${AUTOPLAY} was refused: ${on.r.reason}`);
          if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
          await browser.close();
          process.exit(3);
        }
        autoplayRuns.push({ stop, mode: AUTOPLAY, combat: AUTOPLAY_COMBAT, attack: flags.attack, nav: flags.nav, turnOnAt: on.t, turnOnCallMs: on.ms, phase: `${stop}:autoplay` });
        await page.waitForTimeout(RUN_SECS * 1000);
        } finally {
          // Turn-off (sent even when the hook threw: it may have started a run) and the throttle restore each tolerate a page that navigated or closed: nothing here may lose the report.
          try { await page.evaluate('window.__ac.autoPlayRun(false, false)'); } catch (e) { console.warn(`[hitch-probe] could not turn auto-play off: ${(e as Error).message.split('\n')[0]}`); }
          if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
        }
      });
      // This stop's span entries, read before the next stop's turn-on clears them from the page (apSpans.reset); the read lands outside the autoplay window.
      apByStop.set(stop, {
        measures: await page.evaluate(`performance.getEntriesByType('measure').filter((e) => e.name.startsWith('ap:')).map((e) => ({ name: e.name, start: e.startTime, dur: e.duration }))`) as ApMeasure[],
        dropped: await page.evaluate('window.__ac.apSpans ? window.__ac.apSpans.dropped() : {}') as Record<string, number>,
      });
      continue;
    }
    await timed(`${stop}:steady`, async () => {
      await page.keyboard.down('KeyW'); await page.keyboard.down('KeyD');
      await page.waitForTimeout(STEADY_SECS * 1000);
      await page.keyboard.up('KeyD'); await page.keyboard.up('KeyW');
    });
    await setYaw(YAW_DEG); await page.waitForTimeout(1500);
    await timed(`${stop}:run`, async () => {
      await page.keyboard.down('KeyW');
      let yaw = YAW_DEG; let prev: { x: number; z: number } | null = null;
      const end = Date.now() + RUN_SECS * 1000;
      while (Date.now() < end) {
        await page.waitForTimeout(2000);
        const c = await page.evaluate('window.acDebug.collisionState()') as { x: number; z: number };
        // Stuck against a wall / cliff: turn a quarter and keep going.
        if (prev && Math.hypot(c.x - prev.x, c.z - prev.z) < 4) { yaw = (yaw + 90) % 360; await setYaw(yaw); }
        prev = c;
      }
      await page.keyboard.up('KeyW');
    });
    if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    continue;
  }
  await captureArrive(stop, async () => { await phase(`${stop}:arrive`); await settleTeleport(page, '@telepoi ' + stop); });
  if (sessionLost) break;
  await phase(`${stop}:running`);
  await sampleArriveAfter();
  await page.mouse.click(780, 250);
  await page.keyboard.down('KeyW'); await page.keyboard.down('KeyD');
  await page.waitForTimeout(10000);
  await page.keyboard.up('KeyD'); await page.keyboard.up('KeyW');
  await phase(`${stop}:ui`);
  for (const key of PANEL_KEYS) { await page.keyboard.press(key); await page.waitForTimeout(600); await page.keyboard.press(key); await page.waitForTimeout(250); }
  await phase(`${stop}:combat`);
  await adminCommand(page, '@create 7'); await page.waitForTimeout(3000);
  await page.keyboard.press('Quote'); await page.waitForTimeout(500);
  await page.keyboard.press('Backquote');
  for (let k = 0; k < 3; k++) { await page.keyboard.press('PageDown'); await page.waitForTimeout(2500); }
  await page.keyboard.press('Backquote'); await page.waitForTimeout(1500);
  await phase(`${stop}:chat`);
  for (let i = 0; i < 15; i++) { await adminCommand(page, `soak chat ${i} the quick brown fox jumps over the lazy dog`); await page.waitForTimeout(80); }
  await phase(`${stop}:idle`); await page.waitForTimeout(3000);
}

type ProfileNode = { id: number; parent?: number; children?: number[]; callFrame: { functionName: string; url: string; lineNumber: number } };
// Exact profile clock: NavigationStart (monotonic seconds) of the current document. Read right before the stop bracket; null if CDP refuses.
await cdp.send('Performance.enable');
const navStartSec = await cdp.send('Performance.getMetrics').then((r) => (r as { metrics: Array<{ name: string; value: number }> }).metrics.find((m) => m.name === 'NavigationStart')?.value ?? null).catch(() => null);
const stopBefore = await page.evaluate('performance.now()') as number;
const { profile } = await cdp.send('Profiler.stop') as { profile: { startTime: number; endTime: number; nodes: ProfileNode[]; samples: number[]; timeDeltas: number[] } };
const profilerStopWall = Date.now();
const stopAfter = await page.evaluate('performance.now()') as number;
const progs = await page.evaluate('window.__progs') as Array<{ phase: string; t: number; op: string; id: number; name: string; key: string }>;
const loaf0 = await page.evaluate('window.__loaf') as Array<{ phase: string; renderStart: number; start: number; dur: number; block: number; scripts: Array<{ inv: string; type: string; fn: string; forced?: number; url: string; dur: number }> }>;
const lt0 = await page.evaluate('window.__lt') as Array<{ phase: string; start: number; dur: number }>;
const phaseChanges = await page.evaluate('window.__phaseChanges') as PhaseChange[];
const frames0 = await page.evaluate('window.__frames') as Array<{ phase: string; t: number; d: number }>;
const fps = await page.evaluate('window.__fp') as Array<{ phase: string; t: number; ms: number[]; routine?: number[]; ap?: number[] }>;
const pos = await page.evaluate('window.__pos') as Array<{ phase: string; t: number; x: number; z: number }>;
const stateFr = await page.evaluate('window.__fr') as RafRecord[];
const contentSamples = await page.evaluate('window.__cs || null') as ContentSizeSample[] | null;
// window.__ac.portalTunnel.frames: the worker tunnel's frames (on by default in the DreamWeave edition); null when it is off.
// The tunnel is acgl2's, drawn on the main thread's canvas (C9): the page exposes no worker frames, so this is null.
const tunnelFrames = normalizeTunnelFrames(await page.evaluate(PORTAL_TUNNEL_FRAMES_JS));
const pageUrl = page.url().replace(/password=[^&]*/, 'password=…');
const sessionEvents = await session.finish(page);
// Read before the browser closes (the report is built after it).
const timeOrigin = AUTOPLAY ? await page.evaluate('performance.timeOrigin').catch(() => null) as number | null : null;
const deathPageTimes = deaths ? deaths.pageTimes(timeOrigin) : [];
const combatPageEvents = combatWatch ? combatWatch.pageEvents(timeOrigin) : [];
const measureWindow = measureWindowOf({ startWall: measureStartWall, profilerStopWall });
const measureEndWall = measureWindow.endWallMs;
const sessionInvalid = classifySession(sessionEvents, measureWindow, loginCompleteTimeouts);
if (sessionLost) console.warn('[hitch-probe] the session was lost: the remaining stops were not run');
await browser.close();

// Long frames and long tasks by the phase in force when they STARTED (phaseAtStart); `phase` stays the delivery-time phase.
const loaf = loaf0.map((e) => ({ ...e, phaseAtStart: phaseAt(phaseChanges, e.start) ?? 'start' }));
const lt = lt0.map((e) => ({ ...e, phaseAtStart: phaseAt(phaseChanges, e.start) ?? 'start' }));
// rAF gaps by the phase in force when the gap STARTED (t - d); fps / pos rows keep their record-time phase.
const frames = frames0.map((f) => ({ ...f, phaseAtStart: phaseAt(phaseChanges, f.t - f.d) ?? 'start' }));
// Profile time -> page time: exact NavigationStart offset, stop bracket only as check / fallback (chooseProfileClock).
const stopBracket = { before: stopBefore, after: stopAfter };
const clock = chooseProfileClock(profile, stopBracket, navStartSec);
const startAnchorPage = (t0Page + t1Page) / 2;
const parent = new Map<number, number>();
for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
const byId = new Map(profile.nodes.map((n) => [n.id, n]));
const label = (id: number) => { const f = byId.get(id)!.callFrame; return `${f.functionName || '(anon)'} ${f.url.replace(/^.*\/(src|deps)\//, '$1/').replace(/\?.*$/, '')}:${f.lineNumber + 1}`; };
const { times, clamped: profileSamplesClamped } = mapProfileSamples(profile, clock);
if (profileSamplesClamped > 0) console.warn(`[hitch-probe] WARNING: ${profileSamplesClamped} profile samples fell outside [startTime, endTime] and were clamped.`);
if (clock.mapping !== 'navstart') console.warn(`[hitch-probe] WARNING: profile clock fell back to '${clock.mapping}' (NavigationStart ${navStartSec === null ? 'unavailable' : 'put endTime outside the stop bracket'}); attribution is good to the bracket width only.`);
const profileStartAnchorDeltaMs = profileTimeToPage(profile, clock, profile.startTime).pageMs - startAnchorPage;
const sampleMs = (i: number) => (profile.timeDeltas[i + 1] ?? 500) / 1000;

/** Inclusive + self time by function over the samples inside any of the windows. */
function attribute(windows: Array<{ start: number; dur: number }>): { incl: Map<string, number>; self: Map<string, number>; area: Map<string, number> } {
  const incl = new Map<string, number>(); const self = new Map<string, number>(); const area = new Map<string, number>();
  const ws = [...windows].sort((a, b) => a.start - b.start);
  let w = 0;
  for (let i = 0; i < profile.samples.length; i++) {
    const t = times[i];
    while (w < ws.length && ws[w].start + ws[w].dur < t) w++;
    if (w >= ws.length) break;
    if (t < ws[w].start) continue;
    const dt = sampleMs(i);
    const leaf = profile.samples[i];
    self.set(label(leaf), (self.get(label(leaf)) ?? 0) + dt);
    const a = profileArea(byId.get(leaf)!.callFrame);
    area.set(a, (area.get(a) ?? 0) + dt);
    const seen = new Set<string>();
    for (let id: number | undefined = leaf; id !== undefined; id = parent.get(id)) { const l = label(id); if (seen.has(l)) continue; seen.add(l); incl.set(l, (incl.get(l) ?? 0) + dt); }
  }
  return { incl, self, area };
}
const top = (m: Map<string, number>, n: number, scale = 1) => [...m.entries()].filter(([k]) => !/^\(root\)/.test(k)).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${(v * scale).toFixed(0).padStart(6)} ms  ${k}`);
const pct = (a: number[], p: number) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

const FRAME_PHASES = ['nav', 'tags', 'agent', 'routine', 'ub', 'mag', 'physics', 'sweep', 'anim', 'sync', 'camera', 'fx', 'stream', 'radar', 'hud', 'lod', 'warmup', 'render'];
const summaries: Record<string, unknown>[] = [];
if (RUN_SECS > 0) {
  for (const [name, { t0, t1 }] of phaseTimes) {
    const mins = (t1 - t0) / 60000;
    const tasks = lt.filter((e) => e.phaseAtStart === name);
    const ltMs = tasks.reduce((s, e) => s + e.dur, 0);
    const fr = frames.filter((f) => f.phaseAtStart === name).map((f) => f.d);
    const fpRows = fps.filter((f) => f.phase === name);
    const phaseMean = FRAME_PHASES.map((_, i) => fpRows.length ? fpRows.reduce((s, r) => s + (r.ms[i] ?? 0), 0) / fpRows.length : 0);
    const work = fpRows.map((r) => r.ms.reduce((s, v) => s + v, 0));
    const p = pos.filter((q) => q.phase === name);
    const blocks = new Set(p.map((q) => `${Math.floor(q.x / 192)},${Math.floor(q.z / 192)}`));
    let dist = 0; for (let i = 1; i < p.length; i++) dist += Math.hypot(p[i].x - p[i - 1].x, p[i].z - p[i - 1].z);
    const inTasks = attribute(tasks);
    const whole = attribute([{ start: t0, dur: t1 - t0 }]);
    const perMin = 1 / mins;
    const s = {
      phase: name, secs: +((t1 - t0) / 1000).toFixed(1), throttle: THROTTLE,
      longTaskMsPerMin: Math.round(ltMs * perMin), longTaskMsTotal: Math.round(ltMs), longTasks: tasks.length, worstTaskMs: Math.round(Math.max(0, ...tasks.map((e) => e.dur))),
      tasksOver100: tasks.filter((e) => e.dur >= 100).length, tasksOver250: tasks.filter((e) => e.dur >= 250).length,
      frames: fr.length, frameMean: +(fr.reduce((a, b) => a + b, 0) / Math.max(1, fr.length)).toFixed(1), frameP50: +pct(fr, 0.5).toFixed(1), frameP95: +pct(fr, 0.95).toFixed(1), frameMax: Math.round(Math.max(0, ...fr)),
      frameStepMean: +(work.reduce((a, b) => a + b, 0) / Math.max(1, work.length)).toFixed(2), frameStepP95: +pct(work, 0.95).toFixed(2),
      frameStepPhases: Object.fromEntries(FRAME_PHASES.map((n, i) => [n, +phaseMean[i].toFixed(2)]).filter(([, v]) => (v as number) >= 0.05)),
      landblocksVisited: blocks.size, metres: Math.round(dist),
      wholeByAreaMsPerMin: Object.fromEntries([...whole.area.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, Math.round(v * perMin)])),
      wholeSelfTop: top(whole.self, 25, perMin), wholeInclTop: top(whole.incl, 40, perMin),
      longTaskByAreaMsPerMin: Object.fromEntries([...inTasks.area.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, Math.round(v * perMin)])),
      longTaskSelfTop: top(inTasks.self, 30, perMin), longTaskInclTop: top(inTasks.incl, 60, perMin),
    };
    summaries.push(s);
    console.log(`\n##### ${name}: ${s.secs}s @${THROTTLE}x  longTask ${s.longTaskMsPerMin} ms/min (${s.longTasks} tasks, worst ${s.worstTaskMs} ms, >=100: ${s.tasksOver100}, >=250: ${s.tasksOver250})  frame mean ${s.frameMean} p95 ${s.frameP95} max ${s.frameMax}  frameStep mean ${s.frameStepMean} p95 ${s.frameStepP95}  blocks ${s.landblocksVisited} / ${s.metres} m`);
    console.log('  frameStep phases (mean ms/frame):', JSON.stringify(s.frameStepPhases));
    console.log('  whole phase by area (ms/min):', JSON.stringify(s.wholeByAreaMsPerMin));
    console.log('  long tasks by area (ms/min):', JSON.stringify(s.longTaskByAreaMsPerMin));
    console.log('  long tasks inclusive (ms/min):'); for (const l of s.longTaskInclTop.slice(0, 45)) console.log('   ', l);
    console.log('  long tasks self (ms/min):'); for (const l of s.longTaskSelfTop.slice(0, 20)) console.log('   ', l);
    console.log('  whole phase self (ms/min):'); for (const l of s.wholeSelfTop.slice(0, 20)) console.log('   ', l);
  }
}

// `--autoplay`: the turn-on set, the ap:* span stats, the routine parts per frame and the ribbon + graph share, per stop (tools/lib/autoplay-probe-lib.ts).
const autoplayReports = autoplayRuns.map((run) => buildAutoplayReport({
  run, throttle: THROTTLE, window: phaseTimes.get(run.phase) ? { t0: phaseTimes.get(run.phase)!.t0, t1: phaseTimes.get(run.phase)!.t1 } : { t0: run.turnOnAt, t1: run.turnOnAt },
  longTasks: lt0, loafs: loaf0.map((e) => ({ ...e, forcedMs: e.scripts.some((sc) => sc.forced !== undefined) ? e.scripts.reduce((a, sc) => a + (sc.forced ?? 0), 0) : undefined })), frames: frames0, fps, measures: apByStop.get(run.stop)?.measures ?? [], dropped: apByStop.get(run.stop)?.dropped ?? {},
  loginCompleteTimes: sessionEvents.filter((e) => e.kind === 'login-complete').map((e) => e.t), deathTimes: deathPageTimes, combatEvents: combatPageEvents, positions: pos, startUsed: START ?? '@telepoi ' + run.stop,
}));
// A teleport marks the run invalid with kind 'teleport' (the report is still written). A session fault (classifySession) keeps its own reason and exit 4; otherwise
// every teleporting stop is named, and the exit is 6 if ANY stop's teleport is inside its turn-on window, else 0.
const teleportVerdictRun = teleportRunVerdict(autoplayReports);
const invalid = sessionInvalid ?? (teleportVerdictRun ? { reason: teleportVerdictRun.reason, kind: teleportVerdictRun.kind, stops: teleportVerdictRun.stops } : null);
for (const a of autoplayReports) if (a.teleportStatus === 'unknown') console.warn(`[hitch-probe] WARNING: ${a.stop}: no position samples in the auto-play phase, so a teleport could not be checked (teleport status unknown); only LoginComplete events were looked at.`);
const f1 = (v: number | null): string => (v === null ? '-' : v.toFixed(2));
for (const a of autoplayReports) {
  console.log(`\n##### auto-play ${a.mode} (combat ${a.combat ? 'ON' : 'OFF'}; attack ${a.attack}, nav ${a.nav}) at ${a.stop} @${a.throttle}x: turned on at ${a.turnOnAt} ms (the call took ${a.turnOnCallMs} ms), ${a.frameRows} frame rows${a.framesWithoutApSums ? `, ${a.framesWithoutApSums} without ap sums (page not ?diag=1?)` : ''}`);
  console.log(`  turn-on set (overlaps the ${a.turnOn.windowMs} ms after turn-on): ${a.turnOn.longTasks.length} long tasks, ${a.turnOn.longAnimationFrames.length} long animation frames`);
  const topSpans = (e: { spans: Array<{ name: string; dur: number; overlapMs: number }>; spansMayBeMissing: string[] }): string => {
    const l = e.spans;
    const miss = e.spansMayBeMissing.length ? ` [${e.spansMayBeMissing.join(', ')} hit the page cap: may be missing]` : '';
    return (l.length ? `  spans: ${l.slice(0, 3).map((x) => `${x.name} ${x.dur} ms (overlap ${x.overlapMs})`).join(', ')}${l.length > 3 ? `, +${l.length - 3} more` : ''}` : '  spans: none') + miss;
  };
  for (const t of a.turnOn.longTasks) console.log(`    long task  +${String(t.afterTurnOnMs).padStart(5)} ms  ${t.dur} ms${t.beginsBefore ? '  (begins before turn-on: the call\'s own task)' : ''}${topSpans(t)}`);
  for (const t of a.turnOn.longAnimationFrames) console.log(`    LoAF       +${String(t.afterTurnOnMs).padStart(5)} ms  ${t.dur} ms (blocking ${t.blockingMs}, forced layout ${t.forcedMs ?? 'n/a'})${t.beginsBefore ? '  (begins before turn-on: the call\'s own task)' : ''}${topSpans(t)}`);
  console.log(`  long tasks >= ${a.longTasksOver50.minMs} ms in the run (JSON longTasksOver50, with every overlapping span): ${a.longTasksOver50.tasks.length}`);
  console.log('  ap spans (ms per call):  count   p50   p95   p99   max   total ms');
  for (const [n, d] of Object.entries(a.spans)) console.log(`    ${n.padEnd(15)} ${String(d.count).padStart(8)} ${f1(d.p50).padStart(5)} ${f1(d.p95).padStart(5)} ${f1(d.p99).padStart(5)} ${f1(d.max).padStart(5)} ${f1(d.totalMs).padStart(10)}`);
  console.log(`  ap:tour total (sum of slice durations): ${f1(a.tourTotalMs)} ms (${f1(a.perSecond.tourTotalMsPerSec)} ms/s over the ${(a.statsWindow.lengthMs / 1000).toFixed(1)} s window)`);
  console.log(`  per second over the ${(a.statsWindow.lengthMs / 1000).toFixed(1)} s window: span ms/s ${JSON.stringify(Object.fromEntries(Object.entries(a.perSecond.spanTotalMsPerSec).filter(([, v]) => v)))}, frames over 50 ms ${a.perSecond.over50msPerSec}/s, over 100 ms ${a.perSecond.over100msPerSec}/s, layout forced from script ${a.perSecond.forcedLayoutMsPerSec === null ? 'n/a' : f1(a.perSecond.forcedLayoutMsPerSec) + ' ms/s'}`);
  console.log(`  teleport check: ${a.teleportStatus}; ${a.teleportCheck.positionSamples} position samples (largest gap ${a.teleportCheck.maxSampleGapMs ?? '-'} ms), ${a.teleportCheck.loginCompleteEvents} LoginComplete events${a.teleport && a.teleport.clock === 'tool-wall-approximate' ? '; the time is from the tool clock (approximate, includes event delivery latency)' : ''}`);
  const fs = a.frameStats;
  console.log(`  frames (rAF gaps over ${a.statsWindow.afterTurnOnMs} ms): ${fs.rafGapMs.count}, p50 ${f1(fs.rafGapMs.p50)} p95 ${f1(fs.rafGapMs.p95)} p99 ${f1(fs.rafGapMs.p99)} max ${f1(fs.rafGapMs.max)} ms; over 50 ms: ${fs.over50ms}, over 100 ms: ${fs.over100ms}`);
  { const c = a.combatStats; console.log(`  combat (console lines, statistics window): ${c.attacks} swings/shots started (${c.attackRequests} attack requests), first +${c.firstAttackAfterTurnOnMs ?? '-'} ms, last +${c.lastAttackAfterTurnOnMs ?? '-'} ms after turn-on; not measured: ${c.notMeasured.join(', ')}`); }
  if (a.combatWarning) console.warn(`  WARNING: ${a.combatWarning}`);
  if (a.invalidity) console.warn(`  INVALID (${a.invalidity.cause}): ${a.invalidity.reason}`);
  if (a.teleport) console.log(`  TELEPORT (${a.teleport.kind}) at +${a.teleport.afterTurnOnMs} ms after turn-on${a.teleport.inTurnOnWindow ? ' (INSIDE the turn-on window)' : ''}: every auto-play statistic above covers only the first ${a.statsWindow.afterTurnOnMs} ms`);
  console.log('  routine parts (ms per frame):   p50   p95   p99   max');
  for (const [n, d] of Object.entries(a.routineParts)) console.log(`    ${n.padEnd(15)} ${f1(d.p50).padStart(5)} ${f1(d.p95).padStart(5)} ${f1(d.p99).padStart(5)} ${f1(d.max).padStart(5)}`);
  if (a.spanStatsNote) console.log(`  NOTE ${a.spanStatsNote}: ${JSON.stringify(Object.fromEntries(Object.entries(a.droppedMeasures).filter(([, n]) => n > 0)))}`);
  const shareText = (s: { over: number; frames: number; share: number | null }): string => `${s.over} of ${s.frames} (${s.share === null ? '-' : (s.share * 100).toFixed(2) + '%'})`;
  console.log(`  frames with ap:ribbon-step + ap:graph > ${a.ribbonGraph.thresholdMs} ms (UPPER BOUND on the ribbon: ap:graph also holds builds from the tour and the walk): ${shareText(a.ribbonGraph)}`);
  console.log(`  frames with ap:ribbon-step alone > ${a.ribbonStepAlone.thresholdMs} ms: ${shareText(a.ribbonStepAlone)}`);
}

const long = loaf.filter((e) => e.dur >= MIN_MS);
// Portal state around each long frame (tagLongFrame; tunnel = before || after) and the tunnel cadence of each arrive phase.
// tunnel = teleport animation active (isTunnelVisible), NOT world covered; covered = isWorldCovered = the TUNNEL is on screen
// (a stall freezes the tunnel); shows = shownPlane ('tunnel' | 'world' | 'unknown'). coverSplit: covered / visible (world on screen) / edge / unknown.
const stateRecords: StateRecord[] = stateFr.map(stateRecordOf);
const arriveCadence: Record<string, ReturnType<typeof tunnelCadence>> = {};
const arriveCoveredCadence: Record<string, ReturnType<typeof tunnelCadence>> = {};
for (const name of new Set(stateFr.map((f) => f.phase ?? ''))) {
  if (!name.endsWith(':arrive')) continue;
  const rows = stateFr.filter((f) => f.phase === name);
  const recs = rows.map(stateRecordOf);
  arriveCadence[name] = tunnelCadence(recs, tunnelFrames);
  arriveCoveredCadence[name] = coveredCadence(recs, tunnelFrames);
}
// Per-stop arrive data: portal state sequence + stateDurationsMs from the per-rAF records over the arrive phase's page-clock window,
// renderer warm-up stats before / after / delta (every numeric field), the compile trace frames inside the window.
const lastRecT = stateFr.length ? stateFr[stateFr.length - 1].t : 0;
const arrive = arriveCaptures.map((c, i) => {
  const occurrence = arriveCaptures.slice(0, i).filter((o) => o.phase === c.phase).length;
  const w = phaseWindow(phaseChanges, c.phase, Math.max(lastRecT, c.t1), occurrence) ?? { start: c.t0, end: c.t1 };
  const sd = stateDurations(stateFr, w.start, w.end);
  const before = numericStats(c.warmBefore?.stats), after = numericStats(c.warmAfter?.stats);
  const ct = compileTraceInWindow(c.compileFrames, w.start, w.end);
  const tl = timelineInWindow(c.timeline?.records ?? null, w.start, w.end);
  const s4 = firstStateStart(stateFr.filter((f) => f.t >= w.start && f.t <= w.end), 4);
  return {
    stop: c.stop, phase: c.phase, windowStart: Math.round(w.start), windowEnd: Math.round(w.end), windowMs: Math.round(sd.windowMs),
    stateSequence: sd.sequence.map((x) => ({ ...x, t: Math.round(x.t), durMs: Math.round(x.durMs) })),
    stateDurationsMs: Object.fromEntries(Object.entries(sd.stateDurationsMs).map(([k, v]) => [k, Math.round(v)])),
    endState: sd.endState, afterProbeMs: c.afterProbeMs === null ? null : Math.round(c.afterProbeMs),
    stateOffMs: Math.round(sd.offMs), stateUnknownMs: Math.round(sd.unknownMs), stateOtherMs: Math.round(sd.otherMs),
    rendererWarmup: { phaseBefore: c.warmBefore?.phase ?? null, phaseAfter: c.warmAfter?.phase ?? null, before, after, delta: warmupDelta(before, after) },
    compileTraceFrames: ct?.frames ?? null, compileTraceFrameCount: ct?.frames.length ?? null, compileTraceMayBeTruncated: ct?.mayBeTruncated ?? null,
    // Additive (PERF.p1-warm-timeline; null without debug globals): contentSize at the stop (state-4 start, state 0, and after the settle),
    // the warm-up timeline sliced to this arrive window by clock time, and its summary.
    contentSize: { ...(contentSizeInWindow(contentSamples, w.start, w.end) ?? { atState4: null, atState0: null }), after: c.contentAfter },
    warmTimelineSummary: tl ? warmTimelineSummary(tl, s4, { dropped: timelineDropped(c.timeline), windowStart: w.start }) : null,
    warmTimeline: tl,
    // First-draw uploads inside this stop's window, and the long frames in it that include a content-size read (as perf-login-hitch).
    firstDrawUploads: firstDrawInWindow(c.firstDraw, w.start, w.end),
    longFramesOverlappingContentRead: long.filter((e) => e.start >= w.start && e.start <= w.end && overlapsContentRead(contentSamples, e.start, e.start + e.dur)).length,
  };
});
for (const a of arrive) if (a.endState !== null) console.warn(`[hitch-probe] WARNING: ${a.phase} ended with portal state ${a.endState} still open: its stateDurationsMs[${a.endState}] is truncated at the window end, not the real duration (raise --settle-ms).`);
const report = long.map((e) => {
  const { incl, self } = attribute([e]);
  return { phase: e.phase, phaseAtStart: e.phaseAtStart, start: Math.round(e.start), renderStart: Math.round(e.renderStart), dur: Math.round(e.dur), block: Math.round(e.block), ...tagLongFrame(stateRecords, e.start, e.start + e.dur), ...longFrameStates(stateRecords, e.start, e.start + e.dur), contentRead: overlapsContentRead(contentSamples, e.start, e.start + e.dur), scripts: e.scripts.filter((s) => s.dur > 5).map((s) => `${Math.round(s.dur)}ms ${s.type} ${s.inv} ${s.fn} ${s.url}`), self: top(self, 8), incl: top(incl, 18) };
});
if (RUN_SECS === 0) {
  for (const r of report) {
    console.log(`\n=== ${r.phaseAtStart}  frame ${r.dur} ms (blocking ${r.block}) @${r.start}  portal ${r.transition}`);
    for (const s of r.scripts) console.log('  script', s);
    console.log('  self:'); for (const s of r.self) console.log('   ', s);
    console.log('  inclusive:'); for (const s of r.incl) console.log('   ', s);
  }
}
const perPhase = new Map<string, { n: number; max: number }>();
for (const e of loaf) { const p = perPhase.get(e.phaseAtStart) ?? { n: 0, max: 0 }; if (e.dur >= MIN_MS) p.n++; p.max = Math.max(p.max, e.dur); perPhase.set(e.phaseAtStart, p); }
console.log('\nprogram churn:'); for (const p of progs.filter((q) => !/:arrive$|^start$/.test(q.phase))) console.log(`  ${p.phase.padEnd(22)} ${p.op} #${p.id} ${p.name}  @${Math.round(p.t)}`);
console.log('\narrive phase: portal state ms (1 WorldFadeOut, 2 TunnelFadeIn, 3 Tunnel, 4 TunnelContinue, 5 TunnelFadeOut, 6 WorldFadeIn) and warm-up delta:');
for (const a of arrive) console.log(`  ${a.phase.padEnd(22)} states ${JSON.stringify(a.stateDurationsMs)} off ${a.stateOffMs} unknown ${a.stateUnknownMs}  warm delta ${JSON.stringify(a.rendererWarmup.delta)}  compile frames ${a.compileTraceFrameCount}${a.compileTraceMayBeTruncated ? ' (ring may have dropped older ones)' : ''}`);
for (const a of arrive) {
  const ws = a.warmTimelineSummary;
  if (ws) console.log(`  ${a.phase.padEnd(22)} warm covered ${ws.coveredMs} ms ${JSON.stringify(ws.coveredMsByStep)}  UNCOVERED ${ws.uncoveredMs} ms  first start ${ws.firstWarmStart ? `+${ws.firstWarmStart.delayAfterState4Ms} ms after state 4 (${ws.firstWarmStart.why.join(',')})` : 'none'}  content@0 ${JSON.stringify(a.contentSize.atState0?.size ?? null)}`);
}
console.log('\ntunnel cadence per arrive phase (main-thread rAF; portalTunnel.frames when the page exposes it):');
for (const [k, v] of Object.entries(arriveCadence)) console.log(`  ${k.padEnd(22)} main ${JSON.stringify(v.main)}${v.portalTunnel ? ' portalTunnel ' + JSON.stringify(v.portalTunnel) : ''}`);
console.log('\nlong frames per phase (>= ' + MIN_MS + ' ms):'); for (const [k, v] of perPhase) console.log(`  ${k.padEnd(22)} ${v.n}  max ${Math.round(v.max)} ms`);
mkdirSync(resolve(REPO, 'verification/perf'), { recursive: true });
const file = resolve(REPO, `verification/perf/hitch-${new Date().toISOString().replace(/[:.]/g, '-')}${TAG ? '-' + TAG : ''}.json`);
writeFileSync(file, JSON.stringify(assembleHitchReport({ startedAt: STARTED_AT, renderer: rendererRecord, profile: { mode: profileMode }, invalid, measureWindow: { start: new Date(measureStartWall).toISOString(), end: new Date(measureEndWall).toISOString() }, sessionEvents, loginCompleteTimeouts, phaseAttribution: 'start', frameAttribution: { rafGaps: 'start', frameStepPhases: 'end', positions: 'sample' }, profileMapping: clock.mapping, profileClockOffsetMs: +clock.offsetMs.toFixed(3), endTimeInBracket: clock.endTimeInBracket, profileSamplesClamped, profilerStartMs: +profilerStartMs.toFixed(1), settleMs: PROFILER_SETTLE_MS, startBracket: { t0Page, t1Page }, stopBracket, profileStartAnchorDeltaMs: +profileStartAnchorDeltaMs.toFixed(1), phaseChanges, stops: STOPS, minMs: MIN_MS, run: RUN_SECS, steady: STEADY_SECS, yaw: YAW_DEG, throttle: THROTTLE, drawDistance: DRAW_DISTANCE, pinAdapt: PIN_ADAPT, eval: EVAL ?? null, url: pageUrl, summaries, arrive, arriveCadence, arriveCoveredCadence, coverSplit: { all: coverSplit(report), perPhase: Object.fromEntries([...new Set(report.map((r) => r.phaseAtStart))].map((p) => [p, coverSplit(report.filter((r) => r.phaseAtStart === p))])) }, path: pos.filter((q, i) => i % 4 === 0).map((q) => ({ phase: q.phase, t: Math.round(q.t), x: Math.round(q.x), z: Math.round(q.z) })), longTasks: lt.map((e) => ({ phase: e.phase, phaseAtStart: e.phaseAtStart, start: Math.round(e.start), dur: Math.round(e.dur) })), report, progs }, AUTOPLAY ? autoplayLabel(AUTOPLAY, AUTOPLAY_COMBAT) : null, autoplayReports, requiredState ? requiredStateReport(requiredState) : undefined), null, 1) + '\n');
console.log('wrote', file);
if (invalid) {
  console.error(`[hitch-probe] ${invalidMessage(invalid, file)}`);
  // A session fault exits 4 as before; a teleport exits 6 if any stop's was inside its turn-on window and 0 otherwise (the statistics before it stand).
  process.exit(sessionInvalid ? INVALID_RUN_EXIT : (teleportVerdictRun?.exit ?? 0));
}
