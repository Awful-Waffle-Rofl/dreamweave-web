/**
 * Node-side helpers of tools/probe-doorway-cull-ab.ts, kept out of the probe so tests can run them: the pinned page URL, the readable pin failures, the
 * per-switch log summary and the output path. (The page-side scripts are in doorway-cull-ab-scripts.ts.)
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { gameUrl, paramArgs, withToolDiagnostics } from './game-session.ts';
import type { PerfScenario, PinReport } from './perf-scenario.ts';
/** The far shadow cascade's redraw cadence (renders). The cascade is gone (acgl2 draws the near one only); the capture's render count is kept. */
const SH_FAR_EVERY = 4;

/**
 * Renders before each capture's own: a capture is SH_FAR_EVERY renders in all, so the far shadow cascade (it redraws every SH_FAR_EVERY renders) runs once in every
 * capture and the capture's far map has the same age whichever side it is. With any other count the age moves by one per capture: A, B and the repeat would hold
 * maps of different ages.
 */
export const CASTER_RENDERS_BEFORE_GRAB = SH_FAR_EVERY - 1;

/**
 * The page URL for a session whose pins must hold: the scenario's two URL switches, `?degmul=` and `?renderAdapt=`, are read once at page load
 * (perf-scenario.ts applyPinsJs), so a session that was opened without them can never pin the scenario, whatever applyPinsTask writes afterwards.
 * Built the way perf-ablate's openLiveSession builds its URL (tools/perf-ablate.ts) and perf-ab's liveSessionBody (tools/lib/perf-ab-session.ts).
 * Without `renderAdapt=0` the dynamic-resolution controller runs: it sheds the gfx preset (SceneManager.ts adaptPixelRatio -> frameShed.shed, which
 * drops the shadow effect) and lowers the draw distance (onDrawDistanceSteps), the frame-time-driven state a pixel A/B must not have.
 */
export function pinnedSessionUrl(s: Pick<PerfScenario, 'pins'>, env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2)): string {
  const base = gameUrl({ params: [], env });
  const given = paramArgs(argv);
  // The doorway probes read window.__ac and window.acDebug, which only a debug=1 page exposes; without it enterWorld waits 120 s and throws (2026-12-07 triage run). An operator's own debug= wins.
  const debug: Array<[string, string]> = given.some(([k]) => k === 'debug') ? [] : [['debug', '1']];
  const params = withToolDiagnostics(base, [...debug, ['degmul', String(s.pins.degmul)], ['renderAdapt', String(s.pins.renderAdapt)], ...given]);
  return gameUrl({ params, env });
}

/** One line per failing pin of a scenario report, with the value the scenario wants and the value the page holds. */
export function failedPinLines(report: PinReport): string[] {
  return report.checks.filter((c) => !c.ok).map((c) => `pin ${c.pin}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}${c.reason ? ` (${c.reason})` : ''}`);
}

/** One entry of `window.__abLog` (doorway-cull-ab-scripts.ts abSetScript): the state a switch answered. */
/** One rule's state as acDebug.setDoorwayFlood / setDoorClose / setDoorwayQuery report it. */
export interface RuleState { on: boolean; override: boolean | null; dry: boolean }

export interface AbLogEntry {
  /** AB=defaults: the three rules' reported state at the switch (on, the override and the dry flag, each as acDebug reports it). */
  rules?: { flood: RuleState; close: RuleState; query: RuleState };
  on: boolean; culled: number; casters?: number; floodCulled?: number; floodGates?: number; floodFallbackGates?: number; floodRooms?: number; deadGates?: number; doorBlockedGates?: number; queryHiddenGates?: number; erasesHidden?: number; shadowsLive?: boolean | null; active?: string | null; shadowsEffect?: boolean | null; gate?: boolean | null; strength?: number | null;
}

export interface AbLogSummary {
  /** Casters the toggle hid for the world draw, the largest count on each side (A = old rule, B = casters culled). */
  casterCulled: { a: number; b: number };
  /** Furniture + object parts culled in all, the largest count on each side. */
  culledTotal: { a: number; b: number };
  /** Switches whose state makes the toggle a no-op or the capture a different preset (empty when the run is clean). */
  problems: string[];
  /** Switches answered while the shadow pass gate was off (the caster rule's shadow half is not exercised then). */
  gateOff: number;
  switches: number;
}

/**
 * What the switches of one row say. The old rule only keeps a caster while the effects in force carry shadows, so a switch answered with the
 * shadow effect off (a frame-time shed of the gfx preset) made A hide the casters too: the toggle then changed nothing and a diff of 0 proved nothing.
 */
export function summarizeAbLog(log: readonly AbLogEntry[], preset: string): AbLogSummary {
  const side = (on: boolean, f: (e: AbLogEntry) => number): number => Math.max(0, ...log.filter((e) => e.on === on).map(f));
  const problems: string[] = [];
  const noShadow = log.filter((e) => e.shadowsLive === false || e.shadowsEffect === false).length;
  if (noShadow > 0) problems.push(`the shadow effect was off at ${noShadow} of ${log.length} switches: the old rule then culls casters too, so the toggle changes nothing`);
  const wrong = log.filter((e) => e.active !== undefined && e.active !== null && e.active !== preset);
  if (wrong.length > 0) problems.push(`the active preset was ${[...new Set(wrong.map((e) => e.active))].join(',')} (not ${preset}) at ${wrong.length} of ${log.length} switches: the controller shed it`);
  return {
    casterCulled: { a: side(false, (e) => e.casters ?? 0), b: side(true, (e) => e.casters ?? 0) },
    culledTotal: { a: side(false, (e) => e.culled), b: side(true, (e) => e.culled) },
    problems, gateOff: log.filter((e) => e.gate === false).length, switches: log.length,
  };
}

/** A row's diff against its own A-vs-A repeat: the count that is left once the scene's own noise is taken off (a count, not a bound). */
export function noiseLine(p: { yaw: number; diff: number; sameModeRepeatDiff: number }): string {
  return `yaw ${p.yaw}: diff ${p.diff}, same-mode repeat ${p.sameModeRepeatDiff}, diff minus repeat ${Math.max(0, p.diff - p.sameModeRepeatDiff)}`;
}

/**
 * Where the probe writes its JSON: `--out <dir-or-.json file>` (or PROBE_OUT) when given, else ~/perf-lab/probes/. Outside the repo on purpose: a run's
 * output is scratch, and a file under verification/perf shows up as untracked in the worktree it ran from. A name ending in .json is the file itself.
 */
export function probeOutFile(o: { argv?: string[]; env?: NodeJS.ProcessEnv; home?: string; stamp: string; tag: string }): string {
  const argv = o.argv ?? process.argv.slice(2), env = o.env ?? process.env;
  const i = argv.indexOf('--out');
  const given = i > -1 ? argv[i + 1] : env.PROBE_OUT;
  if (i > -1 && (given === undefined || given.startsWith('--'))) throw new Error('--out needs a directory or a .json file path');
  const name = `doorway-cull-ab-${o.stamp}-${o.tag}.json`;
  if (!given) return join(o.home ?? homedir(), 'perf-lab', 'probes', name);
  return /\.json$/i.test(given) ? resolve(given) : join(resolve(given), name);
}

/**
 * The pixel half of a row's verdict. The A-vs-B diff always fails a row. The same-mode repeat (A against A, no B between) fails it only where
 * `repeatJudged` (AB=cull, whose contract is diff 0 and repeat 0); AB=casters judges the diff alone (owner decision 2026-12-05: two live runs failed only on a 1 px
 * repeat at noon yaw 150 with the A-vs-B diff 0 or equal to its own repeat) and carries the repeat as information (`noiseLine`, the JSON's sameModeRepeatDiff).
 */
export function pixelWhy(pixels: ReadonlyArray<{ yaw: number; diff: number; maxD: number; sameModeRepeatDiff: number }>, repeatJudged: boolean): string[] {
  const why: string[] = [];
  for (const p of pixels) {
    if (p.diff !== 0) why.push(`yaw ${p.yaw}: diff ${p.diff} (maxD ${p.maxD})`);
    if (repeatJudged && p.sameModeRepeatDiff !== 0) why.push(`yaw ${p.yaw}: sameModeRepeatDiff ${p.sameModeRepeatDiff} (scene not still)`);
  }
  return why;
}

/**
 * Whether a row exercised the shadow half of the caster rule: every switch had the shadow gate on (the pass drew its maps from the revealed casters) and B
 * actually hid casters. A gate that was off (dusk, a sealed interior) makes the row a test of the world draw alone; a page that does not report the gate is unknown, so not exercised.
 */
export function shadowHalfExercised(sum: Pick<AbLogSummary, 'casterCulled' | 'gateOff' | 'switches'>, log: readonly AbLogEntry[]): boolean {
  return sum.switches > 0 && sum.gateOff === 0 && log.some((e) => e.gate === true) && sum.casterCulled.b > 0;
}

export interface ShadowHalfSummary { exercised: number; total: number; ok: boolean; line: string }

/** The run's answer to "did any row test the shadow half?": a run where none did proves nothing about the shadow pass, so it fails. Rows with no flag (a pose that never ran) are not counted. */
export function summarizeShadowHalf(rows: ReadonlyArray<{ preset: string; pose: string; time: number | null; shadowHalfExercised?: boolean }>): ShadowHalfSummary {
  const flagged = rows.filter((r) => r.shadowHalfExercised !== undefined);
  const yes = flagged.filter((r) => r.shadowHalfExercised === true);
  const name = (r: { preset: string; pose: string; time: number | null }): string => `${r.preset} ${r.pose}${r.time === null ? '' : ' ' + r.time}`;
  const ok = yes.length > 0;
  return {
    exercised: yes.length, total: flagged.length, ok,
    line: `shadow half exercised in ${yes.length} of ${flagged.length} rows${yes.length ? ` (${yes.map(name).join(', ')})` : ''}${ok ? '' : ': NO row did, so this run says nothing about the shadow pass'}`,
  };
}

export interface FloodLogSummary {
  /** The whole cull's hides (walls, furniture, object parts), the largest count on each side. */
  culled: { a: number; b: number };
  /** Meshes the flood hid beyond the union, the largest count on each side (A must stay 0). */
  floodCulled: { a: number; b: number };
  /** Gates the flood walked and those that fell back to the union, on side B. */
  floodGates: number;
  floodFallbackGates: number;
  /** Switches whose state makes the toggle a no-op or the capture a different preset (empty when the run is clean). */
  problems: string[];
  switches: number;
}

/**
 * What the switches of one AB=flood row say. A is the flood off, so its floodCulled must be 0; B must have hid something at a pose where the
 * check is `mustCull` (the town view), or the toggle changed nothing and a diff of 0 proves nothing. A switch answered under a different preset means the
 * frame-time controller shed it.
 */
export function summarizeFloodLog(log: readonly AbLogEntry[], preset: string, mustCull: boolean): FloodLogSummary {
  const side = (on: boolean, f: (e: AbLogEntry) => number): number => Math.max(0, ...log.filter((e) => e.on === on).map(f));
  const problems: string[] = [];
  const a = side(false, (e) => e.floodCulled ?? 0), b = side(true, (e) => e.floodCulled ?? 0);
  if (log.length === 0) problems.push('no switch was logged (the A/B never ran)');
  if (a !== 0) problems.push(`the flood hid ${a} meshes on side A (it must be off there)`);
  if (mustCull && !(b > 0)) problems.push(`the flood hid nothing on side B (floodCulled ${b}): the toggle changed nothing, so diff 0 proves nothing`);
  const wrong = log.filter((e) => e.active !== undefined && e.active !== null && e.active !== preset);
  if (wrong.length > 0) problems.push(`the active preset was ${[...new Set(wrong.map((e) => e.active))].join(',')} (not ${preset}) at ${wrong.length} of ${log.length} switches: the controller shed it`);
  return {
    culled: { a: side(false, (e) => e.culled), b: side(true, (e) => e.culled) },
    floodCulled: { a, b },
    floodGates: side(true, (e) => e.floodGates ?? 0), floodFallbackGates: side(true, (e) => e.floodFallbackGates ?? 0),
    problems, switches: log.length,
  };
}


export interface RuleLogSummary {
  culled: { a: number; b: number };
  /** Gates the rule(s) took out of the cull (dead gates actually applied), the largest count on each side. */
  deadGates: { a: number; b: number };
  doorBlockedGates: number;
  queryHiddenGates: number;
  erasesHidden: { a: number; b: number };
  problems: string[];
  switches: number;
}

/**
 * The switch log of an AB=doorclose|doorquery|occlusion row. Side A must have no rule hiding anything (no dead gate), and when `mustCull` side B must have at least one dead
 * gate (else the toggle changed nothing and diff 0 proves nothing). Every switch must have been answered in the row's preset (the frame-time controller sheds it otherwise).
 */
export function summarizeRuleLog(log: readonly AbLogEntry[], preset: string, mustCull: boolean): RuleLogSummary {
  const side = (on: boolean, f: (e: AbLogEntry) => number): number => Math.max(0, ...log.filter((e) => e.on === on).map(f));
  const problems: string[] = [];
  const a = side(false, (e) => e.deadGates ?? 0), b = side(true, (e) => e.deadGates ?? 0);
  if (log.length === 0) problems.push('no switch was logged (the A/B never ran)');
  if (a !== 0) problems.push(`${a} gates were dead on side A (the rule must be off there)`);
  if (mustCull && !(b > 0)) problems.push(`no gate was dead on side B (deadGates ${b}): the toggle changed nothing, so diff 0 proves nothing`);
  const wrong = log.filter((e) => e.active !== undefined && e.active !== null && e.active !== preset);
  if (wrong.length > 0) problems.push(`the active preset was ${[...new Set(wrong.map((e) => e.active))].join(',')} (not ${preset}) at ${wrong.length} of ${log.length} switches: the controller shed it`);
  return {
    culled: { a: side(false, (e) => e.culled), b: side(true, (e) => e.culled) }, deadGates: { a, b },
    doorBlockedGates: side(true, (e) => e.doorBlockedGates ?? 0), queryHiddenGates: side(true, (e) => e.queryHiddenGates ?? 0),
    erasesHidden: { a: side(false, (e) => e.erasesHidden ?? 0), b: side(true, (e) => e.erasesHidden ?? 0) }, problems, switches: log.length,
  };
}

/**
 * AB=defaults: what the switch log says about the two sides. Side B must be the shipped defaults (the flood and both rules on, NO override, not dry): a page opened with a switch off, or an override
 * that was not released, would make the A/B compare the page with itself. Side A must have the flood and rule 1 off (override false) and rule 2 dry (its queries run, nothing hidden).
 */
export function summarizeDefaultsLog(log: readonly AbLogEntry[]): string[] {
  const problems: string[] = [];
  const rows = log.filter((e) => e.rules);
  if (rows.length === 0) return ['no switch logged the rules state (AB=defaults needs the page hooks)'];
  const bad = (on: boolean, ok: (r: NonNullable<AbLogEntry['rules']>) => boolean): number => rows.filter((e) => e.on === on && !ok(e.rules!)).length;
  const bB = bad(true, (r) => r.flood.on && r.flood.override === null && !r.flood.dry && r.close.on && r.close.override === null && !r.close.dry && r.query.on && r.query.override === null && !r.query.dry);
  if (bB > 0) problems.push(`${bB} side-B switches were not the page defaults (the flood and both rules must be on with no override and not dry; open the page with no doorway switches)`);
  const bA = bad(false, (r) => r.flood.override === false && r.close.override === false && !r.close.on && r.query.override === true && r.query.dry);
  if (bA > 0) problems.push(`${bA} side-A switches were not all three off (flood and rule 1 explicitly off, rule 2 dry)`);
  return problems;
}

/** What tools/probe-doorway-defaults.ts reads from a page that was opened with no doorway switches. */
export interface DefaultsSnapshot {
  search: string;
  flood: RuleState; close: RuleState; query: RuleState;
  stats: { floodCulled: number; culled: number; deadGatesActual: number; doorBlockedGates: number; queryHiddenGates: number };
  queries: { watchdog: boolean; issued: number; results: number; suspendedDraws: number; skippedForeign: number } | null;
  indoorView: boolean;
}

/**
 * The live sanity check of the default flip, as a verdict: the page URL carries no doorway switch, the flood and both rules report ON with no override and not dry, and at a town pose
 * (`outdoors`) the flood has hidden something, and rule 2's queries have issued and been answered with the watchdog clear. Inside a dungeon the cull stands down, so only the first
 * two are required there. The rule-1 and rule-2 hides are reported, never required (a view without a closed door or a hidden doorway has none).
 */
export function judgeDefaultsSnapshot(s: DefaultsSnapshot, outdoors: boolean): string[] {
  const p: string[] = [];
  if (/[?&](doorwayflood|doorclose|doorwayquery|doorwayflooddry|doorclosedry|doorwayquerydry|doorwayqueryproxy|doorwayquerysuspend|doorwayplanes|doorwayplanesdry|backdropclip|backdropclipdry)=/i.test(s.search)) p.push(`the page URL carries a doorway switch (${s.search}): this is not the defaults`);
  for (const [name, r] of [['flood', s.flood], ['rule 1 (doorclose)', s.close], ['rule 2 (doorwayquery)', s.query]] as const) {
    if (!r.on) p.push(`${name} reports off`);
    if (r.override !== null) p.push(`${name} has an override (${String(r.override)}): it does not follow the page default`);
    if (r.dry) p.push(`${name} is in dry mode`);
  }
  if (outdoors) {
    if (s.indoorView) p.push('the indoor view is up: this is not an outdoor pose');
    if (!(s.stats.floodCulled > 0)) p.push(`the flood hid nothing here (floodCulled ${s.stats.floodCulled})`);
    if (!s.queries) p.push('no query manager (rule 2 is not running)');
    else {
      if (s.queries.watchdog) p.push('the query watchdog latched the rule off');
      if (!(s.queries.issued > 0)) p.push('rule 2 issued no query');
      if (!(s.queries.results > 0)) p.push('rule 2 read no query answer');
    }
  }
  return p;
}
