/**
 * The visibility sweep's result file and its two renderings: a console summary and one self-contained HTML report (inline CSS, inline SVG, no external
 * asset, no script). Pure functions over SweepFile; tests/verify-visibility-sweep-lib.ts pins the shape.
 */
import {
  FLAG, MS_PER_90_DRAWS, REASON, TAGGED_ANY, comparePopulation, REASON_LABEL, REASON_NAMES, WASTE_CODES, WHY_NAMES,
  type GpuInfo, type ObjectTable, type PassRecord, type PoseRecord, type ReasonName, type SweepAggregate, type SweepRound, type UnjudgedPass, type Why5Sample,
} from './visibility-sweep-lib.ts';

/** One pose as kept in the file: everything but the per-draw rows, which are optional (they dominate the size). */
export interface PoseSummary {
  location: string;
  index: number;
  posIndex: number;
  yawDeg: number;
  x: number; z: number;
  /** True when every control and fidelity check held for this pose; only trusted poses enter the numbers. */
  trusted: boolean;
  ok: boolean;
  problems: string[];
  /** MSAA samples of the replay target (the game's scene target's). */
  samples: number | null;
  /** Draws that needed the LEQUAL precision rescue, and the draws judged (the share is capped). */
  suspects: number;
  judged: number;
  /** The thin-sliver control's read (recorded, never judged): it shows whether the replay target counts a sample a pixel centre misses. */
  thin: { n: number; f: number; c: number } | null;
  codes: number[];
  naiveZero: number | null;
  ms: number;
  extraRenderMs: number;
  drawsMain: number;
  shadowDraws: number;
  shadowCasters: number;
  multiPass: boolean;
  /** The pose was planned inside an env cell (cellId), and the frame was drawn by the client's indoor view (several passes). */
  indoor: boolean;
  indoorFrame: boolean;
  cellId: number;
  /** Every pass of the frame with what the game drew in it (draws, triangles by category, GPU ms when measured) and, when judged, its draws by reason. */
  passes: PassRecord[];
  /** Passes that could not be replayed faithfully: counted by the game, never in the waste numbers. */
  unjudged: UnjudgedPass[];
  /** The frame's GPU time from EXT_disjoint_timer_query_webgl2; status says whether it was measured. */
  gpu: GpuInfo | null;
  /** What the game drew in the frame over all passes (control meshes excluded): draw calls and triangles. */
  drawsGame: number;
  trisGame: number;
  doorway: unknown;
  pixel: SweepRound['pixel'];
  camera: { pos: [number, number, number]; fov: number; aspect: number; near: number; far: number } | null;
  /** Draws whose naive query sampled but whose own no-depth-test query read zero (why 5: a driver fault or a changed query order, a diagnostic and not part of the replay cap), and the first few of them with their own stencil state and pass (pass = the index of the pass). */
  stencilMismatch: number;
  why5?: Array<Why5Sample & { pass: number }>;
  /** The raw rows of the pose (only with --keep-rows). */
  rows?: SweepRound['rows'];
}

export type LocationKind = 'town' | 'dungeon' | 'pinned';

/** One group of a location's poses (the indoor group of a town, or a pinned location's poses): its own trust and its own numbers. */
export interface GroupResult {
  want: { poses: number; positions: number; yaws: number };
  candidates: { tested: number; found: number; road: number };
  positionsUsed: number;
  trusted: boolean;
  posesCaptured: number;
  posesTrusted: number;
  trustedShare: number;
  aborted: string | null;
  aggregate: SweepAggregate;
  /** The same aggregation over EVERY captured pose, those that failed a control too, to read beside `aggregate` (trusted poses only). Absent in older files. */
  aggregateAll?: SweepAggregate;
  notes: string[];
}

export interface LocationResult {
  name: string;
  kind: LocationKind;
  scenario: string;
  /** What was asked and what was found. */
  want: { poses: number; positions: number; yaws: number };
  candidates: { tested: number; found: number; road: number };
  positionsUsed: number;
  teleportFailures: number;
  /**
   * The location's own row: a town's or dungeon's is its OUTDOOR group, and `indoor` is a separate group beside it. A PINNED location has no outdoor group, so its row
   * IS its indoor group: every field from `trusted` to `aggregateAll` below (and `candidates`, `positionsUsed`, `want`) reads the same as `indoor`'s, `aggregate` is the
   * same object, and the two are NOT additive (16 poses, not 32). A reader that wants the outdoor numbers must skip `kind === 'pinned'` (or check that the location has
   * outdoor poses): recovery-map summarize.js did. SweepFile.schema stays 1, because the shape is unchanged; only a pinned row's meaning changed.
   */
  trusted: boolean;
  posesCaptured: number;
  posesTrusted: number;
  /** posesTrusted / posesCaptured (0 when nothing was captured). */
  trustedShare: number;
  /** Why the location stopped early (the smoke gate), or null. */
  aborted: string | null;
  aggregate: SweepAggregate;
  aggregateAll?: SweepAggregate;
  /** The poses inside env cells (15% of a town's budget; a pinned location's every pose): judged apart from the outdoor numbers above, which they never enter. null when the location has none. */
  indoor: GroupResult | null;
  poses: PoseSummary[];
  notes: string[];
  secondsPerPose: number;
  wallSeconds: number;
}

export interface SweepFile {
  schema: 1;
  kind: 'visibility-sweep';
  at: string;
  label: string | null;
  buildId: string;
  renderer: unknown;
  options: Record<string, unknown>;
  method: string[];
  locations: LocationResult[];
  /** True when every location is trusted and the run did not stop early (see each location's own `trusted` and `trustedShare`). */
  trusted: boolean;
  untrustedReasons: string[];
  /** True in the file written after each finished location while the sweep is still running (or was cut off): never trusted, never final. The last write has false. */
  partial: boolean;
}

/** A location is trusted when at least this share of its captured poses held every control; the failed poses are left out of the numbers. */
export const TRUSTED_SHARE = 0.95;

export const METHOD_NOTES = [
  'A draw is one renderBufferDirect call. A pose is one main render() of the world scene (the frame the game drew), replayed into a render target of the same size through three\'s own render list.',
  'Stage N repeats the old census (each draw queried at its place in the frame, real depth state) as a comparison. It has NO depth pre-pass: an object drawn before its occluder reads as visible. It also issues the c query (see the reasons below), because c has to meet the stencil marks the frame made at that moment.',
  'The final image: a depth pre-pass writes every opaque depth-writing draw (colour off), then each draw is re-issued inside its own gl.ANY_SAMPLES_PASSED query with depthWrite off and depthFunc EQUAL (same program, same vertices, so the pre-pass depth is bit-identical). Stencil writers are replayed in order. Transparent, alpha-blended, alpha-to-coverage and alphaTest draws write no pre-pass depth and are queried against the opaque depth as-is, so an alphaTest cutout never hides what is behind it here: that can only UNDER-count zero draws.',
  'Reasons name the FIRST stage at which a draw reads zero: a outside the frustum and b under 1 px are CPU tests on the bounding sphere; c is a query with the depth test off (rasterises nothing: back-facing, degenerate, clipped, all discarded), issued in the game-order stage so the stencil marks it meets are the ones the frame made against the depth of that moment, not marks rebuilt against the final depth; d is a query against terrain only; e against terrain plus building shells (buildings pool, env cells, dungeon cells); f is the full final image. A terrain draw is not tested against terrain, a building draw not against buildings.',
  'Pixel controls (a later render of the same frame; time and Math.random stand still, and the pin beam and the animated subsystems are hidden for the window): two renders must match; hiding a visible opaque mesh must change the image by MORE than 16 pixels (up to 12 candidates are tried, largest on screen first, those on a nearly black patch of the frame (mean luminance under 12/255) last, objects that also have zero draws (mixed, an env cell whose other draws are hidden) after the pure-visible ones, a sky dome or other no-depth-write mesh is never a candidate, and every try is recorded; a pass through a mixed object also removed the zero draws of that same object, which the zero-set control below does not cover; the positive control is never tolerated); hiding the WHOLE zero set (terrain, horizon and portal-punch zero draws included; NOT the sky, water, particles, nametags or nav-lines, which are time-driven or full-screen backdrops, so their zero verdicts are not pixel-checked) must change nothing; when it did change the image beyond the tolerance, the objects that changed it (found by hiding the objects that cover up to 32 sample pixels spread over the whole change, then bisecting them; the whole set is bisected when that is not enough; capped at a number of renders, after which every untested object is rescued) are RESCUED: reclassified visible, so the wasted figures are LOWER bounds on poses that have a rescue, and a pose whose rescue ran out of budget, or touched more than 10% of its zero objects, or whose reduced zero set still changed the image, is untrusted. Two renders and the zero-set hide may differ within a bounded tolerance, and every tolerated difference is recorded: at most 16 px at 10/255, or at most 4 px at 32/255, or at most 64 px at 1/255 (one 8-bit level); anything beyond fails the pose. A failed control saves a crop PNG (frame, after, diff mask) and the objects whose state changed between the two renders. The replay target is 8-bit so the readback works at any game preset.',
  'Replay fidelity: the c query (rasterises anything, depth test off) is read in the game-order stage, against the stencil marks the frame made against the depth of that moment, so it cannot disagree with the naive query of the same draw; a draw where it does (why 5: a driver fault or a changed query order, never seen in a healthy run) is counted visible, kept out of every waste figure, listed per pose with its stencil state (why5) and is NOT part of the 5% replay cap. Before the c query moved there, it was read in the final stage, where the portal-punch marks are re-made against the FINAL depth and a nearer draw drawn later erases them: a draw held to a punch by an Equal test then read c = 0 while the naive stage sampled it (why 5, counted visible, 5.4 to 13.9% of indoor draws in the single-pass poses). Those draws are now waste (f, hidden by other objects) where a nearer draw covers them, so waste figures from earlier files are LOWER bounds for indoor poses held to a punch. Replay stencil fidelity is now checked by the LEQUAL cross-check (a broken writer replay in the final stage makes every clipped draw a precision suspect, capped at 5% of the judged draws) and by the pixel negative control (a replay that loses the clip in the why stage as well turns visible draws into false zeros); it is no longer checked per draw by comparing two reads. The why 1-3 sub-labels of a noRaster draw are read in the why stage under the stencil the REPLAY rebuilds, not the game-order one c reads, so a draw whose punch mark the replay lost can be labelled stencil-rejected (3) although it is back-facing (1); the waste bucket is unaffected.',
  'Trust: a pose is trusted when every control and fidelity check held and at most 5% of its judged draws needed the LEQUAL precision rescue; a location is trusted when at least 95% of its poses are; a location aborts after 5 consecutive untrusted poses. Untrusted poses are left out of every number.',
  'Infrastructure draws (control meshes, portal punch, stencil writers, pure markers) and draws three issued no call for are counted apart and are never waste.',
  'The replay renders into a target with the game scene target\'s MSAA sample count in 8-bit colour (a thin draw that covers a sample but no pixel centre still counts), and the scene background is taken off for each stage (a Color background makes three clear depth and stencil inside render()). Queries are issued inside the game\'s own main render, then read on later frames only after QUERY_RESULT_AVAILABLE says true; a query that never answers stays unanswered and makes the pose untrusted, never zero.',
  'Per-pose controls on the real GPU: an offscreen quad (0), a full-screen quad (samples), a near-plane depth-tested quad, the census\'s occluder pair (naive stage), a stencil-Never quad, TWO OPAQUE depth writers over the same pixels with the far one drawn first, evaluated in a stage of their own so they never share a buffer with real draws (naive: both sample; pre-pass: the far one reads 0), a back-face pair (exactly one rasterises) and a sub-pixel sliver (recorded, never judged: it reads 1 on a 4x target and 0 on a 1x one, the sample pattern is the driver\'s). Pixel controls, in a second window of the same capture, render the frame with the animated subsystems hidden: two renders must be identical; hiding the largest visible mesh must change the image (a hidden mesh submits no draw, so its query cannot be re-asked: the draw count is the evidence); hiding the WHOLE zero set at once must NOT change it (a difference means a false zero verdict: the offenders are named and rescued, see above); one more plain render at the end of the window must still equal the baseline (else the controls compared against a drifting image and the pose fails).',
  'A zero draw under depthFunc EQUAL is cross-checked with LEQUAL and a small polygon offset toward the camera: a draw that reads 0 under EQUAL and samples under LEQUAL is counted VISIBLE and reported as a precision suspect. A pose is untrusted when the replay\'s draw count differs from the frame\'s own, or when the world drew more than once in a frame outside the indoor view.',
  'Indoor frames (the client\'s renderIndoorView, used when the viewer stands in an env cell): the frame is a landscape BACKDROP pass (only when an outside portal is in view; frustum-culled, not doorway-scissored, so it still submits the landblock), then a depth and stencil clear (stencil cleared to the punch bit), then one CELL pass per clip group: group 0 the whole view, groups 1 to 8 under scissor rectangles, each holding the cells the portal flood reached. The sweep delimits the frame through SceneManager.drawWorld, snapshots every pass (child visibility, scissor, stencil clear value) as the game draws it, and at the end of the frame replays each pass on its own through the same pre-pass and EQUAL queries, judged against that pass\'s own depth.',
  'A backdrop draw can be visible in its own pass and still reach no pixel of the final image, because the cell passes are drawn over it. A cover stage finds that: the cell passes are replayed with gl.depthRange(0, 0), so every opaque cell draw writes depth 0 under its own scissor, and each visible backdrop draw is queried again with depthFunc EQUAL against that: zero samples means the viewer\'s cells cover it (reason covered). It is waste only because it was submitted: the draw is hidden by the wall, never a part of the picture. The whole-frame pixel controls render the frame\'s passes in order and compare images.',
  'A pass that cannot be replayed faithfully (a draw count that differs from the game\'s, an unanswered query, a failed control, a bad cover stage) is reported as UNJUDGED with the game\'s own draw and triangle counts for that pass, is kept out of every waste number, and does not fail the pose; a pose fails only when more than half of the frame\'s draws are in unjudged passes. Scissored cell passes carry no control meshes (a clip rectangle could cut them away); their fidelity is the draw-count match.',
  'Per pass the page records the game\'s draw calls, triangles (index counts, so an estimate for instanced and non-indexed draws), the draws by subsystem, and GPU time from EXT_disjoint_timer_query_webgl2 around the pass in the game\'s own frame. Where the extension is absent the GPU time is labelled unavailable, a disjoint GPU\'s numbers are dropped, and an unanswered timer stays unanswered: never zero. The timers cost a little, so the frame under test is slightly slower than the game\'s.',
  `Milliseconds are an ESTIMATE from one measured rate, about ${MS_PER_90_DRAWS} ms per 90 draws (night-doorquery-town-40fps-65e8e2fd/ablate.json: -0.60 ms for 767 -> 675 draws); the sweep measures counts, never costs.`,
  'While the sweep is attached, doorway rule 2 (queries) is suspended by design (the occlusion-query slot is shared); flood and rule 1 follow the page. In --doorway dry mode all three rules only tag (userData.dwWouldCull) and hide nothing, so a rule\'s would-be culls appear as tagged draws.',
  'Shadow-pass draws are counted from the real frames (scene null draws over the last frames before the capture), by object, and compared with the same object\'s main-pass answer. Whether such a shadow lands on visible pixels is not measured.',
];

const f1 = (v: number): string => (Number.isFinite(v) ? v.toFixed(1) : 'n/a');
const f2 = (v: number): string => (Number.isFinite(v) ? v.toFixed(2) : 'n/a');
const pct = (v: number): string => (Number.isFinite(v) ? `${v.toFixed(0)}%` : 'n/a');

/** One row per aggregation (trusted poses only, then every captured pose) for the side-by-side: poses, draws, wasted draws and share, and the zero-set control's rescues. */
export function sideBySide(trusted: SweepAggregate, all: SweepAggregate | undefined): Array<{ label: string; poses: number; draws: number; wasted: number; share: number; rescued: number; rescuedPoses: number }> {
  const row = (label: string, a: SweepAggregate) => ({ label, poses: a.posesOk, draws: a.drawsMean, wasted: a.wastedMean, share: a.drawsMean > 0 ? (a.wastedMean / a.drawsMean) * 100 : NaN, rescued: a.rescued?.drawsMean ?? 0, rescuedPoses: a.rescued?.posesWith ?? 0 });
  return all ? [row('trusted poses only', trusted), row('all captured poses', all)] : [row('trusted poses only', trusted)];
}
function sideBySideLines(trusted: SweepAggregate, all: SweepAggregate | undefined, indent: string): string[] {
  const out: string[] = [];
  for (const r of sideBySide(trusted, all)) out.push(`${indent}${r.label}: ${r.poses} poses, draws/pose ${f1(r.draws)}, wasted/pose ${f1(r.wasted)} (${pct(r.share)}), rescued draws/pose ${f2(r.rescued)} (${r.rescuedPoses} poses)`);
  if (all) out.push(`${indent}(all captured poses includes the poses that failed a control: their false zeros and unreplayed draws are counted as captured, so this is not a figure for trusting everything; wasted counts are lower bounds on poses with a rescue)`);
  const rs = (all ?? trusted).rescued;
  if (rs && rs.top.length) out.push(`${indent}most rescued objects (${all ? 'all captured poses' : 'trusted poses only'}): ${rs.top.slice(0, 5).map((t) => `${t.key.split('|').slice(0, 2).join('|')} ${f2(t.drawsPerPose)}/pose in ${t.poses}`).join('; ')}; bisect renders per pose mean ${f1(rs.bisectRendersMean)}, max ${rs.bisectRendersMax}, budget spent in ${rs.budgetSpentPoses} poses`);
  return out;
}
function sideBySideHtml(trusted: SweepAggregate, all: SweepAggregate | undefined): string {
  const h: string[] = [];
  h.push('<h3>Trusted poses only, and every captured pose</h3>');
  if (all) h.push('<p class="note">"All captured poses" includes the poses that failed a control: their false zeros and unreplayed draws are counted as captured. Wasted counts are lower bounds on poses with a rescue (rescued draws are forced visible).</p>');
  h.push(table(['aggregation', 'poses', 'draws/pose', 'wasted/pose', 'wasted share', 'rescued draws/pose', 'poses with a rescue'], sideBySide(trusted, all).map((r) => [r.label, r.poses, f1(r.draws), f1(r.wasted), pct(r.share), f2(r.rescued), r.rescuedPoses]), [1, 2, 3, 4, 5, 6]));
  const rs = (all ?? trusted).rescued;
  if (rs && rs.top.length) {
    h.push(`<p class="note">Rescued (${all ? 'all captured poses' : 'trusted poses only'}): when hiding the zero set changed the image, the draws that changed it were reclassified visible (never waste). Bisect renders per pose: mean ${f1(rs.bisectRendersMean)}, max ${rs.bisectRendersMax}; the budget ran out in ${rs.budgetSpentPoses} poses (every draw left unexplained was rescued).</p>`);
    h.push(table(['object rescued most', 'subsystem', 'rescued draws/pose', 'poses'], rs.top.slice(0, 10).map((t) => [t.key, t.subsystem, f2(t.drawsPerPose), t.poses]), [2, 3]));
  }
  return h.join('\n');
}

/** Console lines for one location. */
/**
 * Footnotes every location group whose scene population differs from the baseline sweep file's (F6): two arms of an A/B must have looked at the same crowd, or their draw
 * and GPU numbers say nothing about the switch. Notes land in the location's (or group's) own notes, so the summary and the HTML both carry them. Returns the notes added.
 */
export function applyPopulationBaseline(results: LocationResult[], baseline: SweepFile): string[] {
  const added: string[] = [];
  for (const l of results) {
    const b = baseline.locations.find((x) => x.name === l.name);
    if (!b) { const m = `${l.name}: not in the baseline file, the population was not compared`; l.notes.push(m); added.push(m); continue; }
    const groups: Array<[string, SweepAggregate | undefined, SweepAggregate | undefined, string[]]> = [['', b.aggregate, l.aggregate, l.notes]];
    if (l.indoor && b.indoor) groups.push(['indoor ', b.indoor.aggregate, l.indoor.aggregate, l.indoor.notes]);
    for (const [label, ba, ca, notes] of groups) {
      if (label === '' && l.kind === 'pinned') continue; // a pinned row IS its indoor group
      for (const d of comparePopulation(ba?.population, ca?.population)) { const m = `${l.name}: POPULATION MISMATCH vs the baseline (${label}poses), arms are not comparable: ${d}`; notes.push(m); added.push(m); }
    }
  }
  return added;
}

export function formatLocationSummary(l: LocationResult): string[] {
  const a = l.aggregate;
  const out: string[] = [];
  out.push(`== ${l.name} (${l.kind}): ${l.trusted ? 'TRUSTED' : 'NOT TRUSTED'}${l.aborted ? ' (ABORTED: ' + l.aborted + ')' : ''}; ${l.posesTrusted}/${l.posesCaptured} poses trusted (${pct(l.trustedShare * 100)}), ${f2(l.secondsPerPose)} s per pose, ${l.positionsUsed} positions x ${l.want.yaws} yaws; candidates ${l.candidates.found} of ${l.candidates.tested} grid points (${l.candidates.road} on a road cell)`);
  out.push(`submitted draws per pose: mean ${f1(a.drawsMean)}; wasted (zero in the final image): mean ${f1(a.wastedMean)}, p50 ${f1(a.wastedP50)}, p90 ${f1(a.wastedP90)} (about ${f2(a.wastedMsMean)} ms, estimate); without the doorway-tagged draws: ${f1(a.wastedUntaggedMean)}; precision suspects counted visible: ${f2(a.precision.suspectMean)} per pose`);
  out.push(...sideBySideLines(a, l.aggregateAll, '  '));
  if (a.stencilMismatchMean > 0) out.push(`why 5 (a driver fault or a changed query order, not part of the replay cap): ${f2(a.stencilMismatchMean)} draws per pose were sampled by the naive query but read zero by their own no-depth-test query; they are counted VISIBLE and are in no waste figure above.`);
  out.push('| bucket | mean draws/pose | p50 | p90 | max | ~ms (est.) | rule-tagged mean | untagged mean | poses with any |');
  out.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const b of a.buckets) out.push(`| ${b.label} | ${f1(b.mean)} | ${f1(b.p50)} | ${f1(b.p90)} | ${f1(b.max)} | ${WASTE_CODES.includes(b.code) ? f2(b.msMean) : '-'} | ${f1(b.taggedMean)} | ${f1(b.untaggedMean)} | ${b.poses} |`);
  out.push(`old census method vs the final image (waste draws per pose, ${a.naive.posesMeasured} poses): naive zero ${f1(a.naive.naiveZeroMean)}, final-image zero ${f1(a.naive.finalZeroMean)}, the pre-pass finds ${f1(a.naive.extraMean)} more (${pct(a.naive.extraPct)}); draws the old method called zero that are visible: ${f1(a.naive.naiveOnlyZeroMean)}`);
  out.push(`shadow pass (${a.shadow.posesWithShadow} poses with shadow draws): ${f1(a.shadow.drawsMean)} caster draws per pose over ${f1(a.shadow.casterObjectsMean)} objects; ${f1(a.shadow.invisibleCasterDrawsMean)} (${pct(a.shadow.invisibleShareMean * 100)}) belong to casters with no visible main-pass draw, ${f1(a.shadow.notSubmittedMainMean)} of those not submitted in the main pass at all`);
  out.push(`controls: ${a.controls.posesFailed}/${a.controls.posesJudged} rounds failed; pixel: ${a.pixel.posesRun} run, visible-hide changed the image in ${a.pixel.positiveOk}, zero-hide changed nothing in ${a.pixel.negativeOk}, false zeros ${a.pixel.falseZeros}, deterministic ${a.pixel.deterministicOk}`);
  for (const [p, n] of Object.entries(a.controls.problems)) out.push(`  CONTROL ${p}: ${n} rounds`);
  for (const n of l.notes) out.push(`  note: ${n}`);
  out.push(...indoorConsole(l));
  return out;
}

export function formatSweepSummary(file: SweepFile): string[] {
  const out: string[] = [`visibility sweep ${file.label ?? ''} build ${file.buildId}${file.trusted ? '' : '  NOT TRUSTED: ' + file.untrustedReasons.join('; ')}`];
  for (const l of file.locations) out.push(...formatLocationSummary(l));
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// HTML

const esc = (s: unknown): string => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Okabe-Ito colours (colour-blind safe); every bar is also labelled in text. */
const BUCKET_COLOR: Record<ReasonName, string> = {
  visible: '#8a8f98', frustum: '#cc79a7', subpixel: '#e69f00', noRaster: '#56b4e9', terrain: '#009e73', buildings: '#0072b2', objects: '#d55e00', infra: '#bdbdbd', noDraw: '#e0e0e0', covered: '#f0e442',
};

/** A horizontal bar chart of mean waste draws per pose per bucket, with p50 and p90 ticks, as inline SVG. */
export function bucketChartSvg(a: SweepAggregate): string {
  const rows = a.buckets.filter((b) => WASTE_CODES.includes(b.code));
  const maxV = Math.max(1, ...rows.map((b) => Math.max(b.mean, b.p90)));
  const W = 760, left = 300, right = 70, rowH = 30, top = 22;
  const H = top + rows.length * rowH + 28;
  const x = (v: number): number => left + ((W - left - right) * v) / maxV;
  const parts: string[] = [`<svg role="img" aria-label="Mean wasted draws per pose by reason" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg" font-family="system-ui, sans-serif" font-size="12">`];
  parts.push(`<line x1="${left}" y1="${top - 6}" x2="${left}" y2="${H - 24}" stroke="#555" stroke-width="1"/>`);
  rows.forEach((b, i) => {
    const y = top + i * rowH;
    const color = BUCKET_COLOR[b.name];
    parts.push(`<text x="${left - 8}" y="${y + 15}" text-anchor="end" fill="#222">${esc(b.label.length > 44 ? b.label.slice(0, 43) + '...' : b.label)}</text>`);
    parts.push(`<rect x="${left}" y="${y + 3}" width="${Math.max(0, x(b.mean) - left).toFixed(1)}" height="16" fill="${color}"><title>${esc(b.label)}: mean ${f1(b.mean)}, p50 ${f1(b.p50)}, p90 ${f1(b.p90)}</title></rect>`);
    parts.push(`<line x1="${x(b.p50).toFixed(1)}" y1="${y}" x2="${x(b.p50).toFixed(1)}" y2="${y + 22}" stroke="#111" stroke-width="2"/>`);
    parts.push(`<line x1="${x(b.p90).toFixed(1)}" y1="${y}" x2="${x(b.p90).toFixed(1)}" y2="${y + 22}" stroke="#111" stroke-width="2" stroke-dasharray="3 2"/>`);
    parts.push(`<text x="${x(Math.max(b.mean, b.p90)) + 6}" y="${y + 15}" fill="#222">${f1(b.mean)}</text>`);
  });
  parts.push(`<text x="${left}" y="${H - 8}" fill="#444">bar: mean draws per pose; solid tick: p50; dashed tick: p90 (scale 0 to ${f1(maxV)})</text>`);
  parts.push('</svg>');
  return parts.join('');
}

function table(head: string[], rows: Array<Array<string | number>>, numeric: number[] = []): string {
  const th = head.map((h, i) => `<th${numeric.includes(i) ? ' class="n"' : ''}>${esc(h)}</th>`).join('');
  const tr = rows.map((r) => `<tr>${r.map((c, i) => `<td${numeric.includes(i) ? ' class="n"' : ''}>${esc(c)}</td>`).join('')}</tr>`).join('');
  return `<table><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table>`;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Indoor poses

export interface IndoorRankRow { pose: PoseSummary; ms: number | null; draws: number; tris: number; wasted: number; unjudgedDraws: number; categories: Array<[string, number, number]> }

/** Draws and triangles by category (subsystem) over every pass of a pose, most draws first. */
export function categoriesOf(p: PoseSummary): Array<[string, number, number]> {
  const m = new Map<string, [number, number]>();
  for (const q of p.passes) for (const [k, d, t] of q.bySub) { const e = m.get(k) ?? [0, 0]; e[0] += d; e[1] += t; m.set(k, e); }
  return [...m].map(([k, v]) => [k, v[0], v[1]] as [string, number, number]).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** The indoor poses ranked by GPU frame time (slowest first); poses without a measured time follow, by draw count. Untrusted poses are listed last, marked. */
export function rankIndoorPoses(poses: PoseSummary[], top = 20): IndoorRankRow[] {
  const rows: IndoorRankRow[] = poses.filter((p) => p.indoor).map((p) => ({
    pose: p, ms: p.gpu && p.gpu.status === 'ok' ? p.gpu.frameMs : null, draws: p.drawsGame, tris: p.trisGame,
    wasted: p.codes.reduce((a, n, c) => a + (WASTE_CODES.includes(c) ? n : 0), 0), unjudgedDraws: p.unjudged.reduce((a, u) => a + u.draws, 0), categories: categoriesOf(p),
  }));
  const key = (r: IndoorRankRow): number => (r.pose.trusted ? 0 : 2) + (r.ms === null ? 1 : 0);
  rows.sort((a, b) => key(a) - key(b) || (b.ms ?? 0) - (a.ms ?? 0) || b.draws - a.draws || a.pose.index - b.pose.index);
  return rows.slice(0, top);
}

const passName = (q: { index: number; kind: string; scissor: unknown }): string => `${q.index} ${q.kind}${q.scissor ? ' (scissored)' : ''}`;
const msText = (v: number | null | undefined, status?: string): string => (v === null || v === undefined ? (status && status !== 'ok' ? status : 'unavailable') : f2(v));
const catText = (c: Array<[string, number, number]>, n = 5): string => c.slice(0, n).map(([k, d, t]) => `${k} ${d}/${t}`).join(', ');

/** Totals over a location's indoor poses: the passes by kind, and the passes left unjudged. */
export function indoorTotals(poses: PoseSummary[]): { poses: number; trusted: number; gpuPoses: number; byKind: Array<{ kind: string; passes: number; draws: number; tris: number; ms: number | null; judged: number }>; unjudged: { passes: number; draws: number; tris: number; reasons: Array<[string, number]> } } {
  const mine = poses.filter((p) => p.indoor);
  const kinds = new Map<string, { passes: number; draws: number; tris: number; ms: number; msN: number; judged: number }>();
  const reasons = new Map<string, number>();
  const unj = { passes: 0, draws: 0, tris: 0 };
  for (const p of mine) {
    for (const q of p.passes) {
      const e = kinds.get(q.kind) ?? { passes: 0, draws: 0, tris: 0, ms: 0, msN: 0, judged: 0 };
      e.passes++; e.draws += q.draws; e.tris += q.tris; if (q.judged) e.judged++;
      if (q.gpuMs !== null) { e.ms += q.gpuMs; e.msN++; }
      kinds.set(q.kind, e);
    }
    for (const u of p.unjudged) { unj.passes++; unj.draws += u.draws; unj.tris += u.tris; const r = u.reason.split(';')[0].replace(/\d+/g, 'N'); reasons.set(r, (reasons.get(r) ?? 0) + 1); }
  }
  return {
    poses: mine.length, trusted: mine.filter((p) => p.trusted).length, gpuPoses: mine.filter((p) => p.gpu && p.gpu.status === 'ok').length,
    byKind: [...kinds].map(([kind, e]) => ({ kind, passes: e.passes, draws: e.draws, tris: e.tris, ms: e.msN ? e.ms / e.msN : null, judged: e.judged })),
    unjudged: { ...unj, reasons: [...reasons].sort((a, b) => b[1] - a[1]) },
  };
}

function indoorConsole(l: LocationResult): string[] {
  const g = l.indoor;
  if (!g) return [];
  const t = indoorTotals(l.poses);
  const out: string[] = [];
  const pinned = l.kind === 'pinned';
  if (pinned) out.push(`-- indoor poses (inside env cells; the poses of the row above, whose trust and numbers are not repeated): GPU time measured on ${t.gpuPoses} of ${t.poses} poses${t.gpuPoses === 0 ? ' (EXT_disjoint_timer_query_webgl2 unavailable or unanswered)' : ''}`);
  else out.push(`-- indoor poses (inside env cells): ${g.trusted ? 'TRUSTED' : 'NOT TRUSTED'}${g.aborted ? ' (ABORTED: ' + g.aborted + ')' : ''}; ${g.posesTrusted}/${g.posesCaptured} trusted; ${g.positionsUsed} positions; env cells found ${g.candidates.found} of ${g.candidates.tested}; GPU time measured on ${t.gpuPoses} of ${t.poses} poses${t.gpuPoses === 0 ? ' (EXT_disjoint_timer_query_webgl2 unavailable or unanswered)' : ''}`);
  for (const k of t.byKind) out.push(`   ${k.kind} passes: ${k.passes}, draws ${f1(k.draws / Math.max(1, t.poses))} and triangles ${f1(k.tris / Math.max(1, t.poses))} per pose, GPU ${msText(k.ms)} ms mean, judged ${k.judged} of ${k.passes}`);
  out.push(`   unjudged passes: ${t.unjudged.passes} (${t.unjudged.draws} draws, ${t.unjudged.tris} triangles of the game's own)${t.unjudged.reasons.length ? '; ' + t.unjudged.reasons.map(([r, n]) => `${n}x ${r}`).join('; ') : ''}`);
  if (!pinned) {
    out.push(...sideBySideLines(g.aggregate, g.aggregateAll, '   '));
    out.push(`   submitted draws per pose: mean ${f1(g.aggregate.drawsMean)}; wasted (zero in the final image): mean ${f1(g.aggregate.wastedMean)}, p90 ${f1(g.aggregate.wastedP90)}`);
  }
  out.push('   | rank | pose | cell | GPU ms | draws | tris | wasted | unjudged draws | draws/tris by category |');
  rankIndoorPoses(l.poses, 10).forEach((r, i) => out.push(`   | ${i + 1} | pos ${r.pose.posIndex} yaw ${r.pose.yawDeg}${r.pose.trusted ? '' : ' UNTRUSTED'} | 0x${r.pose.cellId.toString(16)} | ${msText(r.ms, r.pose.gpu?.status)} | ${r.draws} | ${r.tris} | ${r.wasted} | ${r.unjudgedDraws} | ${catText(r.categories)} |`));
  for (const n of g.notes) out.push(`   note: ${n}`);
  return out;
}

function indoorHtml(l: LocationResult): string {
  const g = l.indoor;
  if (!g) return '';
  const t = indoorTotals(l.poses);
  const h: string[] = [];
  h.push(`<h3>Indoor poses: views from inside buildings</h3>`);
  // A pinned location's own row IS its indoor group (the same object), so the trust line, totals, chart and bucket table above would be printed twice: only what the headline lacks (passes, ranking) follows.
  if (l.kind === 'pinned') h.push(`<p>GPU time measured on ${t.gpuPoses} of ${t.poses} poses${t.gpuPoses === 0 ? ' (<b>unavailable</b>: EXT_disjoint_timer_query_webgl2 missing, disjoint or unanswered on this machine)' : ''}.</p>`);
  else {
    h.push(`<p>${g.trusted ? 'TRUSTED' : '<span class="bad">NOT TRUSTED' + (g.aborted ? ' (aborted: ' + esc(g.aborted) + ')' : '') + '</span>'}: ${g.posesTrusted} of ${g.posesCaptured} indoor poses trusted (${pct(g.trustedShare * 100)}), ${g.positionsUsed} positions x ${g.want.yaws} yaws; env cells with a standing point: ${g.candidates.found} of ${g.candidates.tested}. GPU time measured on ${t.gpuPoses} of ${t.poses} poses${t.gpuPoses === 0 ? ' (<b>unavailable</b>: EXT_disjoint_timer_query_webgl2 missing, disjoint or unanswered on this machine)' : ''}.</p>`);
    h.push(`<p class="big">Submitted draws per indoor pose <b>${f1(g.aggregate.drawsMean)}</b>; zero in the final image <b>${f1(g.aggregate.wastedMean)}</b> on average (p50 ${f1(g.aggregate.wastedP50)}, p90 ${f1(g.aggregate.wastedP90)}), counted over the judged passes only.</p>`);
    h.push(sideBySideHtml(g.aggregate, g.aggregateAll));
    h.push(bucketChartSvg(g.aggregate));
    h.push(table(['bucket', 'mean draws/pose', 'p50', 'p90', 'max', 'poses with any'], g.aggregate.buckets.map((b) => [b.label, f1(b.mean), f1(b.p50), f1(b.p90), f1(b.max), b.poses]), [1, 2, 3, 4, 5]));
  }
  h.push('<h4>Passes by kind (all indoor poses)</h4>');
  h.push(table(['pass kind', 'passes', 'draws per pose', 'triangles per pose', 'GPU ms (mean of measured)', 'judged'], t.byKind.map((k) => [k.kind, k.passes, f1(k.draws / Math.max(1, t.poses)), f1(k.tris / Math.max(1, t.poses)), msText(k.ms), `${k.judged} of ${k.passes}`]), [1, 2, 3, 4, 5]));
  h.push(`<h4>Unjudged passes</h4><p>${t.unjudged.passes} passes could not be replayed faithfully: ${t.unjudged.draws} draws and ${t.unjudged.tris} triangles the game drew in them, counted here and in the ranking, left out of every waste number${t.unjudged.reasons.length ? '. By reason: ' + esc(t.unjudged.reasons.map(([r, n]) => `${n}x ${r}`).join('; ')) : ''}.</p>`);
  const rank = rankIndoorPoses(l.poses, 20);
  h.push('<h4>Indoor poses ranked by GPU frame time (slowest first; poses with no measured time follow, by draws)</h4>');
  h.push(table(['rank', 'position / yaw', 'cell', 'trusted', 'GPU frame ms', 'draws', 'triangles', 'wasted draws', 'unjudged draws', 'draws/triangles by category (top 5)'],
    rank.map((r, i) => [i + 1, `${r.pose.posIndex} / ${r.pose.yawDeg}`, `0x${r.pose.cellId.toString(16)}`, r.pose.trusted ? 'yes' : 'NO', msText(r.ms, r.pose.gpu?.status), r.draws, r.tris, r.wasted, r.unjudgedDraws, catText(r.categories)]), [0, 4, 5, 6, 7, 8]));
  h.push('<h4>The slowest poses, pass by pass</h4>');
  for (const r of rank.slice(0, 5)) {
    h.push(`<p class="note">position ${r.pose.posIndex}, yaw ${r.pose.yawDeg}, cell 0x${r.pose.cellId.toString(16)}: GPU ${msText(r.ms, r.pose.gpu?.status)} ms, ${r.draws} draws, ${r.tris} triangles</p>`);
    h.push(table(['pass', 'judged', 'draws', 'triangles', 'GPU ms', 'wasted (judged)', 'categories (draws/triangles)'],
      r.pose.passes.map((q) => [passName(q), q.judged ? 'yes' : `NO: ${q.reason ?? ''}`, q.draws, q.tris, msText(q.gpuMs), q.codes ? q.codes.reduce((a, n, c) => a + (WASTE_CODES.includes(c) ? n : 0), 0) : '-', catText(q.bySub, 8)]), [2, 3, 4, 5]));
  }
  for (const n of g.notes) h.push(`<p class="note">${esc(n)}</p>`);
  return h.join('\n');
}

function locationHtml(l: LocationResult): string {
  const a = l.aggregate;
  const h: string[] = [];
  h.push(`<section><h2>${esc(l.name)} <small>${esc(l.kind)}, scenario ${esc(l.scenario)}</small></h2>`);
  h.push(`<p>${l.trusted ? 'TRUSTED' : '<span class="bad">NOT TRUSTED' + (l.aborted ? ' (aborted: ' + esc(l.aborted) + ')' : '') + '</span>'}: ${l.posesTrusted} of ${l.posesCaptured} captured poses trusted (${pct(l.trustedShare * 100)}); only those enter the numbers (${l.positionsUsed} positions x ${l.want.yaws} yaws; ${l.teleportFailures} teleport failures). ${f2(l.secondsPerPose)} s per pose, ${f1(l.wallSeconds)} s wall. Walkable candidates: ${l.candidates.found} of ${l.candidates.tested} grid points, ${l.candidates.road} on a road cell.</p>`);
  h.push(`<p class="big">Submitted draws per pose <b>${f1(a.drawsMean)}</b>; zero in the final image <b>${f1(a.wastedMean)}</b> on average (p50 ${f1(a.wastedP50)}, p90 ${f1(a.wastedP90)}), about <b>${f2(a.wastedMsMean)} ms</b> (estimate at ${MS_PER_90_DRAWS} ms per 90 draws).</p>`);
  h.push(sideBySideHtml(a, l.aggregateAll));
  h.push(bucketChartSvg(a));
  h.push('<h3>Reason buckets</h3>');
  h.push(table(['bucket', 'mean draws/pose', 'p50', 'p90', 'max', '~ms (estimate)', 'rule-tagged mean', 'untagged mean', 'poses with any'],
    a.buckets.map((b) => [b.label, f1(b.mean), f1(b.p50), f1(b.p90), f1(b.max), WASTE_CODES.includes(b.code) ? f2(b.msMean) : '-', f1(b.taggedMean), f1(b.untaggedMean), b.poses]), [1, 2, 3, 4, 5, 6, 7, 8]));
  h.push(`<p class="note">The rankings below leave out draws a doorway rule already culls (tagged in a <code>dry</code> pass): ${f1(a.wastedUntaggedMean)} of ${f1(a.wastedMean)} wasted draws per pose remain. Rank from the <code>keep</code> pass, where those draws are not submitted at all. Precision suspects (zero under EQUAL, visible under LEQUAL, counted visible): ${f2(a.precision.suspectMean)} per pose, ${a.precision.posesWithSuspects} poses.</p>`);
  h.push('<h3>The old census method against the final image</h3>');
  h.push(`<p>${a.naive.posesMeasured} poses measured both ways. Per pose, the per-draw census (no pre-pass) calls <b>${f1(a.naive.naiveZeroMean)}</b> draws zero; the pre-pass final image says <b>${f1(a.naive.finalZeroMean)}</b>: <b>${f1(a.naive.extraMean)}</b> more (${pct(a.naive.extraPct)}). Draws the old method counted zero that are visible in the final image: ${f1(a.naive.naiveOnlyZeroMean)} (these should be 0; the old method can only miss zeros).</p>`);
  h.push('<h3>Shadow pass</h3>');
  h.push(`<p>${a.shadow.posesWithShadow} poses had shadow-caster draws: ${f1(a.shadow.drawsMean)} per pose over ${f1(a.shadow.casterObjectsMean)} objects. ${f1(a.shadow.invisibleCasterDrawsMean)} draws (${pct(a.shadow.invisibleShareMean * 100)}) belong to casters with no visible main-pass draw; ${f1(a.shadow.notSubmittedMainMean)} of those are casters not submitted in the main pass at all. Whether their shadows land on visible pixels is not measured.</p>`);
  h.push('<h3>Outside the frustum (not submitted)</h3>');
  h.push(`<p>Per pose ${f1(a.frustum.meshesMean)} visible meshes with frustum culling on, ${f1(a.frustum.outsideNotSubmittedMean)} of them outside the frustum (three drops these before any draw; they are not in the draw counts above).</p>`);
  h.push('<h3>Trust</h3>');
  const ctlRows = Object.entries(a.controls.problems).map(([p, n]) => [p, n]);
  h.push(`<p>Controls: ${a.controls.posesFailed} of ${a.controls.posesJudged} rounds failed. Pixel controls: ${a.pixel.posesRun} run; hiding a visible mesh changed the image in ${a.pixel.positiveOk}; hiding a zero-sample mesh changed nothing in ${a.pixel.negativeOk} (false zeros: ${a.pixel.falseZeros}); repeat render identical in ${a.pixel.deterministicOk}. Replay mismatches: ${a.fidelity.posesMismatched}. Draws that read zero at LEQUAL against a partial buffer but sampled in the final stage: ${f2(a.inconsistentMean)} per pose.</p>`);
  if (ctlRows.length) h.push(table(['control problem', 'rounds'], ctlRows, [1]));
  for (const n of l.notes) h.push(`<p class="note">${esc(n)}</p>`);
  h.push('<h3>Top objects per bucket (poses in which the object was zero for that reason)</h3>');
  for (const name of REASON_NAMES.filter((_, c) => WASTE_CODES.includes(c))) {
    const rows = a.topObjects[name] ?? [];
    h.push(`<h4>${esc(REASON_LABEL[name])}</h4>`);
    h.push(rows.length ? table(['object (subsystem | names | kind | position)', 'draws', 'detail'], rows.map((r) => [r.key, r.poses, r.extra]), [1]) : '<p class="note">none</p>');
    const setups = a.topSetups[name] ?? [];
    if (setups.length) h.push(table(['setup (subsystem | kind | material)', 'mean draws/pose', 'poses'], setups.map((s) => [s.key, f2(s.meanPerPose), s.poses]), [1, 2]));
  }
  if (a.subsystemMatrix && a.subsystemMatrix.length) {
    h.push('<h3>Mean draws per pose by subsystem and reason</h3>');
    h.push(table(['subsystem', 'draws', ...REASON_NAMES], a.subsystemMatrix.map((m) => [m.subsystem, f1(m.total), ...m.byCode.map((v) => (v === 0 ? '' : f1(v)))]), REASON_NAMES.map((_, i) => i + 1).concat([1])));
  }
  for (const bucket of ['noRaster', 'frustum'] as const) {
    const wb = a.whyBreakdown?.[bucket];
    if (!wb || wb.byWhy.length === 0) continue;
    h.push(`<h3>Why: ${esc(REASON_LABEL[bucket])}</h3>`);
    h.push(table(['why', 'mean draws/pose'], wb.byWhy.map((w) => [w.label, f2(w.meanPerPose)]), [1]));
    h.push(table(['top 20 setups (subsystem | kind | material)', 'why', 'mean draws/pose', 'poses'], wb.top.map((t) => [t.key, WHY_NAMES[t.why] ?? (t.why === 0 ? 'not asked' : String(t.why)), f2(t.meanPerPose), t.poses]), [2, 3]));
  }
  h.push('<h3>Objects never visible in any pose where they were submitted</h3>');
  h.push(a.neverVisible.length ? table(['object', 'subsystem', 'kind', 'poses submitted'], a.neverVisible.map((o) => [o.key, o.subsystem, o.kind, o.submitted]), [3]) : '<p class="note">none</p>');
  h.push(indoorHtml(l));
  h.push('</section>');
  return h.join('\n');
}

const CSS = `body{font:14px/1.45 system-ui,sans-serif;margin:24px auto;max-width:1100px;color:#1d1d1f;padding:0 16px}h1{font-size:22px}h2{font-size:19px;margin-top:36px;border-bottom:1px solid #ccc}h2 small{font-weight:400;color:#666;font-size:13px}h3{font-size:15px;margin-top:22px}h4{font-size:13px;margin:14px 0 4px;color:#333}table{border-collapse:collapse;margin:6px 0 12px;font-size:12.5px}th,td{border:1px solid #d0d0d0;padding:3px 7px;text-align:left;vertical-align:top}th{background:#f2f2f2}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}.big{font-size:15px}.note{color:#555}.bad{color:#b00020;font-weight:600}ul{margin:4px 0 12px}code{background:#f2f2f2;padding:0 3px}`;

export function renderSweepHtml(file: SweepFile): string {
  const h: string[] = [];
  h.push(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Visibility sweep ${esc(file.label ?? file.at)}</title><style>${CSS}</style></head><body>`);
  h.push(`<h1>Visibility sweep: draws that contribute zero pixels to the final image</h1>`);
  h.push(`<p>${esc(file.at)}${file.label ? `, label <code>${esc(file.label)}</code>` : ''}, build <code>${esc(file.buildId)}</code>.${file.trusted ? '' : ` <span class="bad">NOT TRUSTED: ${esc(file.untrustedReasons.join('; '))}</span>`}</p>`);
  h.push('<h3>Method</h3><ul>' + file.method.map((m) => `<li>${esc(m)}</li>`).join('') + '</ul>');
  for (const l of file.locations) h.push(locationHtml(l));
  h.push('</body></html>');
  return h.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Pose summaries

/** Fold a captured pose into its file form. `keepRows` keeps the raw draw rows. */
/**
 * A dry tag (userData.dwWouldCull: a draw some rule WOULD hide) on a draw that reached a pixel of the final image is a false cull of that rule. One note line for a
 * group's poses, or null when there is none: the count, the poses, and the draws that are not LEQUAL precision suspects by name (a suspect is a draw the sweep read
 * visible only through its precision rescue, so it is named as such and never hidden). `label` is the group's prefix ('indoor ' or '').
 */
export function describeFalseCulls(location: string, label: string, mine: readonly PoseRecord[], table: ObjectTable): string | null {
  const tv: Array<{ pose: number; pass: number; name: string; sub: string; precision: boolean; detail: string }> = [];
  for (const p of mine) for (const q of p.rounds) for (const row of q.rows) {
    if (!(row[3] & TAGGED_ANY) || row[2] !== REASON.visible) continue;
    const o = table.objects[row[0]];
    // A mesh with no name of its own is still findable: its parent path, where it sits (world x y z) and how big its bound is, and its material.
    const m = table.materials[row[1]];
    const at = o ? o.pos.map((v) => Math.round(v * 10) / 10).join(' ') : '?';
    const detail = o ? `path ${o.p.join('/') || '-'}, kind ${o.k}, at ${at}, radius ${row[5]}, material ${m ? m.type : '?'}` : 'no object entry';
    tv.push({ pose: p.index, pass: q.pass?.index ?? 0, name: o ? (o.n || '(unnamed)') : '?', sub: o ? (table.subsystems[o.s] ?? '?') : '?', precision: (row[3] & FLAG.precision) !== 0, detail });
  }
  if (tv.length === 0) return null;
  const hard = tv.filter((t) => !t.precision);
  return `${location}: DRY TAGS ON VISIBLE DRAWS (false culls): ${tv.length} tagged draws reached a pixel of the final image, in ${new Set(tv.map((t) => t.pose)).size} of ${mine.length} ${label}poses; ${tv.length - hard.length} of them are LEQUAL precision suspects; ${hard.length ? `not suspects: ${hard.slice(0, 8).map((t) => `${t.name} [${t.sub}] pose ${t.pose} pass ${t.pass} (${t.detail})`).join(', ')}` : 'none else'}`;
}

export function summarizePose(p: PoseRecord, camera: PoseSummary['camera'], keepRows: boolean): PoseSummary {
  const r = p.rounds[0];
  const codes = new Array(REASON_NAMES.length).fill(0) as number[];
  let naiveZero = 0, measured = false, drawsMain = 0;
  for (const round of p.rounds) {
    for (let i = 0; i < REASON_NAMES.length; i++) codes[i] += round.codes[i] ?? 0;
    for (const row of round.rows) { drawsMain++; if (row[4] >= 0 && row[2] !== REASON.infra && row[2] !== REASON.noDraw) { measured = true; if (row[4] === 0) naiveZero++; } }
  }
  const why5 = p.rounds.flatMap((q) => (q.why5 ?? []).map((w) => ({ ...w, pass: q.pass?.index ?? 0 }))).slice(0, 12);
  return {
    location: p.location, index: p.index, posIndex: p.posIndex, yawDeg: p.yawDeg, x: p.x, z: p.z, trusted: p.ok, ok: p.ok, problems: p.problems, samples: r ? r.samples ?? null : null, suspects: p.rounds.reduce((x, q) => x + (q.suspects ?? 0), 0), judged: p.rounds.reduce((x, q) => x + (q.judged ?? 0), 0), thin: r && r.controls.vc_control_thin ? r.controls.vc_control_thin : null, codes,
    naiveZero: measured ? naiveZero : null, ms: p.ms, extraRenderMs: r ? r.ms : 0, drawsMain, shadowDraws: p.shadowDraws, shadowCasters: p.shadow.length,
    multiPass: p.multiPass === true, indoor: p.indoor === true, indoorFrame: (p.passes ?? []).some((q) => q.kind !== 'outdoor'), cellId: p.cellId ?? 0,
    passes: p.passes ?? [], unjudged: p.unjudged ?? [], gpu: p.gpu ?? null,
    drawsGame: (p.passes ?? []).reduce((a, q) => a + q.draws, 0), trisGame: (p.passes ?? []).reduce((a, q) => a + q.tris, 0),
    doorway: p.doorway, pixel: p.pixel !== undefined ? p.pixel : r ? r.pixel : null, camera,
    stencilMismatch: p.rounds.reduce((x, q) => x + (q.stencilMismatch ?? 0), 0),
    ...(why5.length ? { why5 } : {}), ...(keepRows && r ? { rows: p.rounds.flatMap((x) => x.rows) } : {}),
  };
}
