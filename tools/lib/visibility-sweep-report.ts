/**
 * The visibility sweep's result file and its two renderings: a console summary and one self-contained HTML report (inline CSS, inline SVG, no external
 * asset, no script). Pure functions over SweepFile; tests/verify-visibility-sweep-lib.ts pins the shape.
 */
import {
  MS_PER_90_DRAWS, REASON, REASON_LABEL, REASON_NAMES, WASTE_CODES,
  type PoseRecord, type ReasonName, type SweepAggregate, type SweepRound,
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
  doorway: unknown;
  pixel: SweepRound['pixel'];
  camera: { pos: [number, number, number]; fov: number; aspect: number; near: number; far: number } | null;
  /** The raw rows of the pose (only with --keep-rows). */
  rows?: SweepRound['rows'];
}

export interface LocationResult {
  name: string;
  kind: 'town' | 'dungeon';
  scenario: string;
  /** What was asked and what was found. */
  want: { poses: number; positions: number; yaws: number };
  candidates: { tested: number; found: number; road: number };
  positionsUsed: number;
  teleportFailures: number;
  /** Trust is decided here, per location: poses were captured, the location was not aborted, and at least TRUSTED_SHARE of the poses held every control. */
  trusted: boolean;
  posesCaptured: number;
  posesTrusted: number;
  /** posesTrusted / posesCaptured (0 when nothing was captured). */
  trustedShare: number;
  /** Why the location stopped early (the smoke gate), or null. */
  aborted: string | null;
  aggregate: SweepAggregate;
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
}

/** A location is trusted when at least this share of its captured poses held every control; the failed poses are left out of the numbers. */
export const TRUSTED_SHARE = 0.95;

export const METHOD_NOTES = [
  'A draw is one renderBufferDirect call. A pose is one main render() of the world scene (the frame the game drew), replayed into a render target of the same size through three\'s own render list.',
  'Stage N repeats the old census (each draw queried at its place in the frame, real depth state) as a comparison. It has NO depth pre-pass: an object drawn before its occluder reads as visible.',
  'The final image: a depth pre-pass writes every opaque depth-writing draw (colour off), then each draw is re-issued inside its own gl.ANY_SAMPLES_PASSED query with depthWrite off and depthFunc EQUAL (same program, same vertices, so the pre-pass depth is bit-identical). Stencil writers are replayed in order. Transparent, alpha-blended, alpha-to-coverage and alphaTest draws write no pre-pass depth and are queried against the opaque depth as-is, so an alphaTest cutout never hides what is behind it here: that can only UNDER-count zero draws.',
  'Reasons name the FIRST stage at which a draw reads zero: a outside the frustum and b under 1 px are CPU tests on the bounding sphere; c is a query with the depth test off (rasterises nothing: back-facing, degenerate, clipped, all discarded); d is a query against terrain only; e against terrain plus building shells (buildings pool, env cells, dungeon cells); f is the full final image. A terrain draw is not tested against terrain, a building draw not against buildings.',
  'Pixel controls (a later render of the same frame): two renders must match; hiding the largest visible mesh must change the image; hiding the WHOLE zero set (terrain, horizon and portal-punch zero draws included; NOT the sky, water, particles, nametags or nav-lines, which are time-driven or full-screen backdrops, so their zero verdicts are not pixel-checked) must change nothing. The replay target is 8-bit so the readback works at any game preset.',
  'Trust: a pose is trusted when every control and fidelity check held and at most 5% of its judged draws needed the LEQUAL precision rescue; a location is trusted when at least 95% of its poses are; a location aborts after 5 consecutive untrusted poses. Untrusted poses are left out of every number.',
  'Infrastructure draws (control meshes, portal punch, stencil writers, pure markers) and draws three issued no call for are counted apart and are never waste.',
  'The replay renders into a target with the game scene target\'s MSAA sample count in 8-bit colour (a thin draw that covers a sample but no pixel centre still counts), and the scene background is taken off for each stage (a Color background makes three clear depth and stencil inside render()). Queries are issued inside the game\'s own main render, then read on later frames only after QUERY_RESULT_AVAILABLE says true; a query that never answers stays unanswered and makes the pose untrusted, never zero.',
  'Per-pose controls on the real GPU: an offscreen quad (0), a full-screen quad (samples), a near-plane depth-tested quad, the census\'s occluder pair (naive stage), a stencil-Never quad, TWO OPAQUE depth writers over the same pixels with the far one drawn first, evaluated in a stage of their own so they never share a buffer with real draws (naive: both sample; pre-pass: the far one reads 0), a back-face pair (exactly one rasterises) and a sub-pixel sliver (recorded, never judged: it reads 1 on a 4x target and 0 on a 1x one, the sample pattern is the driver\'s). Pixel controls, in a second window of the same capture, render the frame with the animated subsystems hidden: two renders must be identical; hiding the largest visible mesh must change the image (a hidden mesh submits no draw, so its query cannot be re-asked: the draw count is the evidence); hiding the WHOLE zero set at once must NOT change it (a difference means a false zero verdict, and the set is bisected to name the offenders).',
  'A zero draw under depthFunc EQUAL is cross-checked with LEQUAL and a small polygon offset toward the camera: a draw that reads 0 under EQUAL and samples under LEQUAL is counted VISIBLE and reported as a precision suspect. A pose is untrusted when the replay\'s draw count differs from the frame\'s own, when the world drew more than once in the frame, or when the indoor view was active.',
  `Milliseconds are an ESTIMATE from one measured rate, about ${MS_PER_90_DRAWS} ms per 90 draws (night-doorquery-town-40fps-65e8e2fd/ablate.json: -0.60 ms for 767 -> 675 draws); the sweep measures counts, never costs.`,
  'While the sweep is attached, doorway rule 2 (queries) is suspended by design (the occlusion-query slot is shared); flood and rule 1 follow the page. In --doorway dry mode all three rules only tag (userData.dwWouldCull) and hide nothing, so a rule\'s would-be culls appear as tagged draws.',
  'Shadow-pass draws are counted from the real frames (scene null draws over the last frames before the capture), by object, and compared with the same object\'s main-pass answer. Whether such a shadow lands on visible pixels is not measured.',
];

const f1 = (v: number): string => (Number.isFinite(v) ? v.toFixed(1) : 'n/a');
const f2 = (v: number): string => (Number.isFinite(v) ? v.toFixed(2) : 'n/a');
const pct = (v: number): string => (Number.isFinite(v) ? `${v.toFixed(0)}%` : 'n/a');

/** Console lines for one location. */
export function formatLocationSummary(l: LocationResult): string[] {
  const a = l.aggregate;
  const out: string[] = [];
  out.push(`== ${l.name} (${l.kind}): ${l.trusted ? 'TRUSTED' : 'NOT TRUSTED'}${l.aborted ? ' (ABORTED: ' + l.aborted + ')' : ''}; ${l.posesTrusted}/${l.posesCaptured} poses trusted (${pct(l.trustedShare * 100)}), ${f2(l.secondsPerPose)} s per pose, ${l.positionsUsed} positions x ${l.want.yaws} yaws; candidates ${l.candidates.found} of ${l.candidates.tested} grid points (${l.candidates.road} on a road cell)`);
  out.push(`submitted draws per pose: mean ${f1(a.drawsMean)}; wasted (zero in the final image): mean ${f1(a.wastedMean)}, p50 ${f1(a.wastedP50)}, p90 ${f1(a.wastedP90)} (about ${f2(a.wastedMsMean)} ms, estimate); without the doorway-tagged draws: ${f1(a.wastedUntaggedMean)}; precision suspects counted visible: ${f2(a.precision.suspectMean)} per pose`);
  out.push('| bucket | mean draws/pose | p50 | p90 | max | ~ms (est.) | rule-tagged mean | untagged mean | poses with any |');
  out.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const b of a.buckets) out.push(`| ${b.label} | ${f1(b.mean)} | ${f1(b.p50)} | ${f1(b.p90)} | ${f1(b.max)} | ${WASTE_CODES.includes(b.code) ? f2(b.msMean) : '-'} | ${f1(b.taggedMean)} | ${f1(b.untaggedMean)} | ${b.poses} |`);
  out.push(`old census method vs the final image (waste draws per pose, ${a.naive.posesMeasured} poses): naive zero ${f1(a.naive.naiveZeroMean)}, final-image zero ${f1(a.naive.finalZeroMean)}, the pre-pass finds ${f1(a.naive.extraMean)} more (${pct(a.naive.extraPct)}); draws the old method called zero that are visible: ${f1(a.naive.naiveOnlyZeroMean)}`);
  out.push(`shadow pass (${a.shadow.posesWithShadow} poses with shadow draws): ${f1(a.shadow.drawsMean)} caster draws per pose over ${f1(a.shadow.casterObjectsMean)} objects; ${f1(a.shadow.invisibleCasterDrawsMean)} (${pct(a.shadow.invisibleShareMean * 100)}) belong to casters with no visible main-pass draw, ${f1(a.shadow.notSubmittedMainMean)} of those not submitted in the main pass at all`);
  out.push(`controls: ${a.controls.posesFailed}/${a.controls.posesJudged} rounds failed; pixel: ${a.pixel.posesRun} run, visible-hide changed the image in ${a.pixel.positiveOk}, zero-hide changed nothing in ${a.pixel.negativeOk}, false zeros ${a.pixel.falseZeros}, deterministic ${a.pixel.deterministicOk}`);
  for (const [p, n] of Object.entries(a.controls.problems)) out.push(`  CONTROL ${p}: ${n} rounds`);
  for (const n of l.notes) out.push(`  note: ${n}`);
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
  visible: '#8a8f98', frustum: '#cc79a7', subpixel: '#e69f00', noRaster: '#56b4e9', terrain: '#009e73', buildings: '#0072b2', objects: '#d55e00', infra: '#bdbdbd', noDraw: '#e0e0e0',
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

function locationHtml(l: LocationResult): string {
  const a = l.aggregate;
  const h: string[] = [];
  h.push(`<section><h2>${esc(l.name)} <small>${esc(l.kind)}, scenario ${esc(l.scenario)}</small></h2>`);
  h.push(`<p>${l.trusted ? 'TRUSTED' : '<span class="bad">NOT TRUSTED' + (l.aborted ? ' (aborted: ' + esc(l.aborted) + ')' : '') + '</span>'}: ${l.posesTrusted} of ${l.posesCaptured} captured poses trusted (${pct(l.trustedShare * 100)}); only those enter the numbers (${l.positionsUsed} positions x ${l.want.yaws} yaws; ${l.teleportFailures} teleport failures). ${f2(l.secondsPerPose)} s per pose, ${f1(l.wallSeconds)} s wall. Walkable candidates: ${l.candidates.found} of ${l.candidates.tested} grid points, ${l.candidates.road} on a road cell.</p>`);
  h.push(`<p class="big">Submitted draws per pose <b>${f1(a.drawsMean)}</b>; zero in the final image <b>${f1(a.wastedMean)}</b> on average (p50 ${f1(a.wastedP50)}, p90 ${f1(a.wastedP90)}), about <b>${f2(a.wastedMsMean)} ms</b> (estimate at ${MS_PER_90_DRAWS} ms per 90 draws).</p>`);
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
  h.push('<h3>Objects never visible in any pose where they were submitted</h3>');
  h.push(a.neverVisible.length ? table(['object', 'subsystem', 'kind', 'poses submitted'], a.neverVisible.map((o) => [o.key, o.subsystem, o.kind, o.submitted]), [3]) : '<p class="note">none</p>');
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
export function summarizePose(p: PoseRecord, camera: PoseSummary['camera'], keepRows: boolean): PoseSummary {
  const r = p.rounds[0];
  const codes = new Array(9).fill(0) as number[];
  let naiveZero = 0, measured = false, drawsMain = 0;
  for (const round of p.rounds) {
    for (let i = 0; i < 9; i++) codes[i] += round.codes[i] ?? 0;
    for (const row of round.rows) { drawsMain++; if (row[4] >= 0 && row[2] !== REASON.infra && row[2] !== REASON.noDraw) { measured = true; if (row[4] === 0) naiveZero++; } }
  }
  return {
    location: p.location, index: p.index, posIndex: p.posIndex, yawDeg: p.yawDeg, x: p.x, z: p.z, trusted: p.ok, ok: p.ok, problems: p.problems, samples: r ? r.samples ?? null : null, suspects: p.rounds.reduce((x, q) => x + (q.suspects ?? 0), 0), judged: p.rounds.reduce((x, q) => x + (q.judged ?? 0), 0), thin: r && r.controls.vc_control_thin ? r.controls.vc_control_thin : null, codes,
    naiveZero: measured ? naiveZero : null, ms: p.ms, extraRenderMs: r ? r.ms : 0, drawsMain, shadowDraws: p.shadowDraws, shadowCasters: p.shadow.length,
    multiPass: p.multiPass === true, doorway: p.doorway, pixel: r ? r.pixel : null, camera, ...(keepRows && r ? { rows: p.rounds.flatMap((x) => x.rows) } : {}),
  };
}
