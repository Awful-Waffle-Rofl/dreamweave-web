/**
 * rule1-residual - what the night gate accepts of rule 1 (the closed-door rule, `?doorclose`) and how it is told apart from a real false cull.
 * Evidence and reasoning: docs/superpowers/specs/2026-12-07-rule1-falsecull-triage.md (the triage file; every entry below cites it).
 *
 * Why the census cannot pass rule 1 as it stands. A census draw sits in a gl.ANY_SAMPLES_PASSED query at its place in the frame. Rule 1 culls the rooms behind a closed
 * opaque door, which is a server object drawn AFTER the cell walls (clipped to the doorway punch), so every culled wall that shows through the doorway samples at draw time
 * and is then overdrawn by the door leaf. There is no sample count to threshold (the answer is a boolean), so the gate is two checks, both here:
 *
 *   1. The pixel A/B (tools/probe-doorway-rule1-shots.ts): the frame with rule 1 on against off differs in at most RULE1_PIXEL_BOUND.maxPixels pixels, by at most
 *      RULE1_PIXEL_BOUND.maxDelta per channel, and only in the bottom rows of a closed door (rule1PixelBound).
 *   2. The census (tools/visibility-census.ts --fail-on-false-cull) on the run where ONLY rule 1 is dry (`doorclosedry=1`, rule 2 and the flood not dry): a main-pass
 *      env-cell false cull whose (scenario, cell) is in RULE1_RESIDUAL_ALLOWLIST is excused and printed under its own heading. Everything else still fails:
 *      a cell outside the list, a server-object part, a shadow-pass sample, any scenario not listed, and every false cull of a run where rule 2 or the flood is dry
 *      (rule 2 must stay at zero false culls; a combined run cannot say which rule tagged a draw).
 *
 * The census excuse is only as good as check 1: it assumes the pixel bound holds, so the night runs both (probe-doorway-rule1-shots first, exit 5 fails the night).
 *
 * Which run is "rule 1 only" is decided by the PAGE, not by argv: the census asks the live page for each rule's state (`acDebug.setDoorClose()`, `setDoorwayQuery()` and
 * `setDoorwayFlood()` called with no argument only report) and records it with the capture. The --param list is a second, additional check: either source can only tighten
 * the scope, so a URL that carries a switch argv never saw (AC_URL) or a repeated key cannot widen it.
 */
import type { FalseCullRow } from './visibility-census-lib.ts';

/** The triage file every allow-list entry cites (a repo path). */
export const RULE1_TRIAGE_DOC = 'docs/superpowers/specs/2026-12-07-rule1-falsecull-triage.md';

export interface Rule1ResidualEntry {
  /** A perf-lab scenario name. */
  scenario: string;
  /** The env cell's id (the census row's `cell`). */
  cell: number;
  /** The closed door whose gate culls the cell (triage file, section 1 table). DOCUMENTATION ONLY: residualEntryFor does not compare it (the draw tag carries no door). */
  door: string;
  /** Where in the triage file the evidence is. */
  evidence: string;
}

/**
 * Cells a closed door's gate (rule 1) culls that sample at draw time and are overdrawn by the door leaf. One entry per (scenario, cell).
 *
 * town-40fps: measured on origin/main 93b4ab3d, census `...T141952Z` (8 false draws, 8 of 8 frames each) with a per-cell skip test: skipping all hidden draws reproduces
 * the 20 differing pixels exactly; a9b4016a alone changes 15 and a9b40163 alone 5, the others 0 (triage file, sections 1 and 2).
 *
 * town-noon: INFERRED, NOT YET CONFIRMED. The same five cells are the false culls of the 8f71782d `both` noon census (`...T110146Z`); no close-only noon census has
 * been run, and rule 2 had no main-pass false cull at noon (design doc, safety oracle). The noon pixel A/B (shots-town-noon) is 20 px, max delta 8, the same two regions
 * (triage file, section 2). The night script now runs the close-only noon census; until a live run of it confirms these five cells, treat the entries as unmeasured.
 * Confirm by running `visibility-census --scenario town-noon --fail-on-false-cull --param doorclosedry=1` and comparing its false-cull cells with this list.
 *
 * `door` is DOCUMENTATION ONLY. Matching is by (scenario, cell): the census draw tag carries no door (`dwWouldCull` is a bare flag), so a listed cell is excused whatever
 * door culled it. At the pinned pose the footprints were measured inside the blocking door's box (triage file, section 1); the pixel A/B is the backstop that would catch a
 * cell showing through an open gate instead. Matching by (cell, door) needs the renderer to write the blocking door into userData when it tags: a follow-up.
 */
export const RULE1_RESIDUAL_ALLOWLIST: readonly Rule1ResidualEntry[] = [
  // Triage file, section 1 table, row a9b40143 (grp 0): gate 12, door 7A9B4016, 132 px footprint inside the door box, 0 px changed when skipped.
  { scenario: 'town-40fps', cell: 0xa9b40143, door: '7A9B4016', evidence: 'triage file section 1, row a9b40143' },
  // Triage file, section 1 table, row a9b40163 (grp 90): gate 14, door 7A9B401A, 25 px footprint, 5 px changed when skipped (the door-foot row y 162).
  { scenario: 'town-40fps', cell: 0xa9b40163, door: '7A9B401A', evidence: 'triage file section 1, row a9b40163' },
  // Triage file, section 1 table, row a9b40168 (grp 18): gate 14, door 7A9B401A, 4 px footprint, 0 px changed when skipped.
  { scenario: 'town-40fps', cell: 0xa9b40168, door: '7A9B401A', evidence: 'triage file section 1, row a9b40168' },
  // Triage file, section 1 table, rows a9b40169 (grp 18 and 48): gate 14, door 7A9B401A, 183 and 15 px footprints, 0 px changed when skipped.
  { scenario: 'town-40fps', cell: 0xa9b40169, door: '7A9B401A', evidence: 'triage file section 1, rows a9b40169' },
  // Triage file, section 1 table, rows a9b4016a (grp 0, 90, 123): gates 15 and 16, door 7A9B401E (footprint inside its box), 15 px changed when skipped (door-foot row y 167).
  { scenario: 'town-40fps', cell: 0xa9b4016a, door: '7A9B401E', evidence: 'triage file section 1, rows a9b4016a' },
  // Triage file, section 2 (town-noon), INFERRED and unconfirmed until a live close-only noon run: same cell and door as the 40fps entry above; from the both-run census, see the block comment.
  { scenario: 'town-noon', cell: 0xa9b40143, door: '7A9B4016', evidence: 'triage file section 2, town-noon' },
  // Triage file, section 2 (town-noon), INFERRED and unconfirmed until a live close-only noon run: same cell and door as the 40fps entry above.
  { scenario: 'town-noon', cell: 0xa9b40163, door: '7A9B401A', evidence: 'triage file section 2, town-noon' },
  // Triage file, section 2 (town-noon), INFERRED and unconfirmed until a live close-only noon run: same cell and door as the 40fps entry above.
  { scenario: 'town-noon', cell: 0xa9b40168, door: '7A9B401A', evidence: 'triage file section 2, town-noon' },
  // Triage file, section 2 (town-noon), INFERRED and unconfirmed until a live close-only noon run: same cell and door as the 40fps entry above.
  { scenario: 'town-noon', cell: 0xa9b40169, door: '7A9B401A', evidence: 'triage file section 2, town-noon' },
  // Triage file, section 2 (town-noon), INFERRED and unconfirmed until a live close-only noon run: same cell and door as the 40fps entry above.
  { scenario: 'town-noon', cell: 0xa9b4016a, door: '7A9B401E', evidence: 'triage file section 2, town-noon' },
];

const PARAM_ON = new Set(['1', 'true', 'on', 'yes']);

/**
 * The value of the LAST `key=value` entry of a --param list, lower-cased; null when absent. The tools build the page URL with withParams (tools/lib/game-session.ts),
 * which removes earlier copies of a key and appends the new one, so the last value is the one the page gets (the page itself reads the first occurrence of a URL key).
 */
function paramValue(params: readonly string[], key: string): string | null {
  let v: string | null = null;
  for (const p of params) {
    const i = p.indexOf('=');
    if ((i < 0 ? p : p.slice(0, i)) === key) v = i < 0 ? '' : p.slice(i + 1).toLowerCase();
  }
  return v;
}

const paramOn = (params: readonly string[], key: string): boolean => PARAM_ON.has(paramValue(params, key) ?? '');

/** The argv half of the scope: `doorclosedry` on and neither `doorwayquerydry` (rule 2) nor `doorwayflooddry` (the flood) on. Blind to a URL that carries switches of its own (AC_URL): see isRule1OnlyState. */
export function isRule1OnlyRun(params: readonly string[]): boolean {
  return paramOn(params, 'doorclosedry') && !paramOn(params, 'doorwayquerydry') && !paramOn(params, 'doorwayflooddry');
}

/** One rule's state as the page reports it: `acDebug.setDoorClose()` and its two siblings, called with no argument, answer `{ on, override, dry, ... }`. */
export interface PageRuleMode { on: boolean; dry: boolean }
/** The three rules' state read from the live page at capture time: rule 1 (`close`), rule 2 (`query`) and the flood. */
export interface PageRuleState { close: PageRuleMode; query: PageRuleMode; flood: PageRuleMode }

/**
 * A page expression: the three rules' state as the page reports it, or null when `window.acDebug` or any of the three getters is missing or throws. Report-only (no
 * argument is passed, so nothing is changed; packages/renderer/src/main.ts setDoorClose / setDoorwayQuery / setDoorwayFlood).
 */
export const PAGE_RULE_STATE_SRC = `(() => {
  const d = window.acDebug;
  if (!d) return null;
  const read = (f) => { try { const s = typeof f === 'function' ? f.call(d) : null; return s && typeof s === 'object' ? { on: s.on === true, dry: s.dry === true } : null; } catch (e) { return null; } };
  const close = read(d.setDoorClose), query = read(d.setDoorwayQuery), flood = read(d.setDoorwayFlood);
  return close && query && flood ? { close, query, flood } : null;
})()`;

/**
 * The page half of the scope: rule 1 on and dry, and neither rule 2 nor the flood dry (a dry rule excludes the run whether or not it also reports on: stricter than
 * "on and dry", which can only turn a pass into a failure). Missing or malformed state is NOT rule-1-only.
 */
export function isRule1OnlyState(state: PageRuleState | null | undefined): boolean {
  if (!state || typeof state !== 'object') return false;
  const m = (x: PageRuleMode | undefined): x is PageRuleMode => !!x && typeof x.on === 'boolean' && typeof x.dry === 'boolean';
  if (!m(state.close) || !m(state.query) || !m(state.flood)) return false;
  return state.close.on && state.close.dry && !state.query.dry && !state.flood.dry;
}

/** Why a run is not in scope, or null when it is: the page state AND the argv check must both hold. */
export function scopeProblem(params: readonly string[], state: PageRuleState | null | undefined): string | null {
  if (!state) return 'the page did not report its rule state (window.acDebug.setDoorClose / setDoorwayQuery / setDoorwayFlood)';
  if (!isRule1OnlyState(state)) return `the page reports rule 1 on=${state.close?.on} dry=${state.close?.dry}, rule 2 dry=${state.query?.dry}, flood dry=${state.flood?.dry}: not the run where only rule 1 is dry`;
  if (!isRule1OnlyRun(params)) return '--param does not say the run is rule 1 only (doorclosedry=1 and neither doorwayquerydry nor doorwayflooddry on)';
  return null;
}

export interface ExcusedFalseCull { row: FalseCullRow; entry: Rule1ResidualEntry }

export interface FalseCullGate {
  /** 'rule1-only' when the allow-list applied to this run, 'strict' when it did not (every false cull fails). */
  scope: 'rule1-only' | 'strict';
  /** Why the run was strict (null when rule1-only). */
  strictBecause: string | null;
  /** The page's rule state the scope was decided from (null: not reported). */
  pageRules: PageRuleState | null;
  scenario: string;
  excused: ExcusedFalseCull[];
  /** The false culls that still fail the gate. */
  failing: FalseCullRow[];
}

/** The entry that excuses `row` in `scenario`, or null. Only a main-pass env-cell draw can be excused: server-object parts, shadow-pass samples and every other subsystem never. */
export function residualEntryFor(row: FalseCullRow, scenario: string): Rule1ResidualEntry | null {
  if (row.pass !== 'main' || row.subsystem !== 'env-cell') return null;
  return RULE1_RESIDUAL_ALLOWLIST.find((e) => e.scenario === scenario && e.cell === row.cell) ?? null;
}

/** Split a run's false culls into the excused (rule 1 residual) and the failing. Pure. */
export function classifyFalseCulls(rows: readonly FalseCullRow[], scenario: string, params: readonly string[], pageRules: PageRuleState | null | undefined): FalseCullGate {
  const why = scopeProblem(params, pageRules);
  const rules = pageRules ?? null;
  if (why) return { scope: 'strict', strictBecause: why, pageRules: rules, scenario, excused: [], failing: [...rows] };
  const excused: ExcusedFalseCull[] = [], failing: FalseCullRow[] = [];
  for (const row of rows) {
    const entry = residualEntryFor(row, scenario);
    if (entry) excused.push({ row, entry }); else failing.push(row);
  }
  return { scope: 'rule1-only', strictBecause: null, pageRules: rules, scenario, excused, failing };
}

/** The excused rows under their own heading (empty when nothing was excused). */
export function formatExcused(gate: FalseCullGate): string[] {
  if (gate.excused.length === 0) return [];
  const hex = (c: number): string => c.toString(16);
  const out = [
    '### excused false culls: rule 1 residual (closed door, overdrawn by the leaf)', '',
    `${gate.excused.length} false-cull draws of ${gate.scenario} are in the rule 1 allow-list (tools/lib/rule1-residual.ts; evidence: ${RULE1_TRIAGE_DOC}). They are the same rows the false-cull table lists; they are not counted against --fail-on-false-cull. The door column is documentation only (matching is by scenario and cell). This holds only while the pixel A/B (tools/probe-doorway-rule1-shots.ts) stays within ${RULE1_PIXEL_BOUND.maxPixels} px, max delta ${RULE1_PIXEL_BOUND.maxDelta}/255, door-bottom rows only.`, '',
    '| cell | door | node path | tagged frames | false frames |', '|---|---|---|---:|---:|',
  ];
  for (const { row, entry } of gate.excused) out.push(`| ${hex(row.cell)} | ${entry.door} | ${row.path} | ${row.taggedFrames} | ${row.falseFrames} |`);
  out.push('');
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The pixel bound

/** The bound on the rule 1 pixel A/B. Today's measure: 20 px, max delta 10 (town-40fps), 20 px, max delta 8 (town-noon); the bound leaves headroom, not a free budget. */
export const RULE1_PIXEL_BOUND = {
  maxPixels: 32,
  maxDelta: 12,
  /** A differing pixel must sit in the lowest rows of a door's projected box: y0 - 2 <= y <= y0 + 1 (GL row order, y0 the box's bottom row). The measured rows are y0 itself and y0 - 1. */
  bottomRowsBelow: 2,
  bottomRowsAbove: 1,
  /** ... and within this many pixels of the box's left and right edges. */
  xMargin: 2,
} as const;

/** A differing pixel in GL order (row 0 at the bottom) and its largest per-channel delta. */
export interface BoundPixel { x: number; y: number; d: number }
/** A door's projected world box in GL pixel order: [x0, yBottom, x1, yTop]. */
export interface BoundDoor { name: string; px: readonly number[] }

export interface PixelBoundVerdict {
  ok: boolean;
  pixels: number;
  maxDelta: number;
  /** Pixels not within a door's bottom rows. */
  outsideDoorBottom: number;
  problems: string[];
}

/** Judge a rule 1 pixel A/B against RULE1_PIXEL_BOUND. Pure. */
export function rule1PixelBound(pixels: readonly BoundPixel[], doors: readonly BoundDoor[]): PixelBoundVerdict {
  const b = RULE1_PIXEL_BOUND;
  const maxDelta = pixels.reduce((m, p) => Math.max(m, p.d), 0);
  const inBottom = (p: BoundPixel): boolean => doors.some((d) => d.px.length >= 4
    && p.x >= d.px[0] - b.xMargin && p.x <= d.px[2] + b.xMargin && p.y >= d.px[1] - b.bottomRowsBelow && p.y <= d.px[1] + b.bottomRowsAbove);
  const outside = pixels.filter((p) => !inBottom(p));
  const problems: string[] = [];
  if (pixels.length > b.maxPixels) problems.push(`${pixels.length} differing pixels (bound ${b.maxPixels})`);
  if (maxDelta > b.maxDelta) problems.push(`max channel delta ${maxDelta} (bound ${b.maxDelta})`);
  if (outside.length > 0) problems.push(`${outside.length} differing pixels outside a closed door's bottom rows, first at x ${outside[0].x} y ${outside[0].y}`);
  return { ok: problems.length === 0, pixels: pixels.length, maxDelta, outsideDoorBottom: outside.length, problems };
}
