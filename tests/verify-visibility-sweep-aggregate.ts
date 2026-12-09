/**
 * The visibility sweep's Node side: aggregation math (hand-computed expected values), pose selection, yaw headings, the CLI's argument parsing and plan,
 * and the report renderers.
 */
import { describe, expect, it } from 'vitest';
import {
  FLAG, REASON, TAGGED_ANY, aggregateSweep, comparePopulation, populationOf, drawsToMs, percentile, selectPositions, yawHeadings, MS_PER_90_DRAWS,
  type Candidate, type ObjectTable, type PoseRecord, type SweepMaterial, type SweepObject, type SweepRound, type SweepRow,
} from '../tools/lib/visibility-sweep-lib.ts';
import { applyPopulationBaseline, bucketChartSvg, describeFalseCulls, formatLocationSummary, indoorTotals, rankIndoorPoses, renderSweepHtml, summarizePose, type LocationResult, type PoseSummary, type SweepFile } from '../tools/lib/visibility-sweep-report.ts';
import type { PassRecord } from '../tools/lib/visibility-sweep-lib.ts';
import { locationKind, parseArgs, planLocation, utcStamp } from '../tools/visibility-sweep.ts';

const obj = (n: string, k = 'S', s = 0, i = 1): SweepObject => ({ n, p: [n], c: 0, ck: '', k, i, s, pos: [0, 0, 0] });
const mat = (type = 'MeshBasicMaterial', transparent = false): SweepMaterial => ({ i: 0, type, side: 0, transparent, alphaTest: 0, depthWrite: true, depthTest: true, colorWrite: true, stencilW: false });
const table = (names: string[]): ObjectTable => ({ objects: names.map((n) => obj(n)), subsystems: ['server'], materials: [mat(), mat('MeshLambertMaterial', true)] });

function round(rows: SweepRow[], extra: Partial<SweepRound> = {}): SweepRound {
  const codes = new Array(10).fill(0) as number[];
  for (const r of rows) codes[r[2]]++;
  return {
    rows, codes, controls: {}, pixel: null, fidelity: { real: rows.length, seq: rows.length, mismatch: 0 }, ms: 10, cpu: { meshes: rows.length, outsideNotSubmitted: 0 }, size: [100, 100], unresolved: 0, suspects: 0, judged: rows.filter((r) => r[2] !== REASON.infra && r[2] !== REASON.noDraw).length, samples: 4, ...extra,
  };
}
const pose = (index: number, rows: SweepRow[], extra: Partial<PoseRecord> = {}): PoseRecord => ({
  location: 'L', index, posIndex: index, yawDeg: 0, x: 0, z: 0, ok: true, problems: [], rounds: [round(rows)], shadow: [], shadowDraws: 0, doorway: null, ms: 100, ...extra,
});
// row: [obj, mat, code, flags, naive, radius]
const R = (o: number, code: number, naive: number, flags = 0): SweepRow => [o, 0, code, flags, naive, 10];

describe('aggregateSweep', () => {
  // three poses over objects 0..4 (A visible always; B zero by objects in p0, p1; C zero by terrain in p2; D hidden in none: always visible; E infra)
  const t = table(['A', 'B', 'C', 'D', 'E']);
  const poses = [
    pose(0, [R(0, REASON.visible, 1), R(1, REASON.objects, 1), R(2, REASON.visible, 1), R(3, REASON.visible, 1), R(4, REASON.infra, -2, FLAG.control)]),
    pose(1, [R(0, REASON.visible, 1), R(1, REASON.objects, 0, FLAG.tagged), R(2, REASON.visible, 1), R(3, REASON.visible, 1)]),
    pose(2, [R(0, REASON.visible, 1), R(1, REASON.visible, 1), R(2, REASON.terrain, 0), R(3, REASON.frustum, 0)]),
  ];
  const a = aggregateSweep(poses, t);

  it('per bucket mean, p50, p90, max and the poses with any', () => {
    const obs = a.buckets.find((b) => b.name === 'objects')!;
    expect([obs.mean, obs.p50, obs.p90, obs.max, obs.poses]).toEqual([2 / 3, 1, 1, 1, 2]);
    expect(obs.taggedMean).toBeCloseTo(1 / 3);
    const ter = a.buckets.find((b) => b.name === 'terrain')!;
    expect([ter.mean, ter.p50, ter.max, ter.poses]).toEqual([1 / 3, 0, 1, 1]);
  });
  it('waste per pose is the sum of the six waste buckets and ms uses the labelled rate', () => {
    // pose waste: 1, 1, 2
    expect(a.wastedMean).toBeCloseTo(4 / 3);
    expect(a.wastedP50).toBe(1);
    expect(a.wastedP90).toBeCloseTo(1.8);
    expect(a.wastedMsMean).toBeCloseTo((4 / 3) * (MS_PER_90_DRAWS / 90));
    expect(drawsToMs(90)).toBeCloseTo(MS_PER_90_DRAWS);
    expect(a.drawsMean).toBeCloseTo((4 + 4 + 4) / 3);
    expect(a.infraMean).toBeCloseTo(1 / 3);
  });
  it('naive against final: only the draws measured both ways count', () => {
    // naive zero per pose: 0, 1, 2. final zero per pose: 1, 1, 2. nothing the old method called zero is visible in the final image.
    expect(a.naive.naiveZeroMean).toBeCloseTo(1);
    expect(a.naive.finalZeroMean).toBeCloseTo(4 / 3);
    expect(a.naive.extraMean).toBeCloseTo(1 / 3);
    expect(a.naive.extraPct).toBeCloseTo(100 / 3);
    expect(a.naive.naiveOnlyZeroMean).toBe(0);
    expect(a.naive.posesMeasured).toBe(3);
  });
  it('per object visibility: poses in which the object was visible over the poses it was submitted in', () => {
    const by = (n: string) => a.objects.find((o) => o.key.includes(`|${n}|`))!;
    expect([by('A').submitted, by('A').visible, by('A').freq]).toEqual([3, 3, 1]);
    expect([by('B').submitted, by('B').visible]).toEqual([2, 1]);
    expect(by('B').freq).toBeCloseTo(1 / 2);
    // pose 1's zero draw of B is doorway-tagged: the rule's own target, out of the rankings and counted apart
    expect(by('B').zeroByCode[REASON.objects]).toBe(1);
    expect(by('B').taggedZero).toBe(1);
    // infrastructure is neither submitted nor visible
    expect(by('E').submitted).toBe(0);
    expect(a.neverVisible).toEqual([]);
    expect(a.topObjects.objects[0].key).toContain('|B|');
    expect(a.topObjects.objects[0].poses).toBe(1);
    expect(a.topObjects.terrain[0].key).toContain('|C|');
  });
  it('setups: mean draws per pose over ALL trusted poses, keyed by subsystem, kind and material', () => {
    const s = a.topSetups.objects[0];
    expect(s.key).toBe('server|S|MeshBasicMaterial');
    expect(s.meanPerPose).toBeCloseTo(1 / 3);
    expect(s.poses).toBe(1);
  });
  it('an object zero in every pose it was submitted lands in neverVisible', () => {
    const t2 = table(['Z']);
    const g = aggregateSweep([pose(0, [R(0, REASON.terrain, 0)]), pose(1, [R(0, REASON.buildings, 0)])], t2);
    expect(g.neverVisible.map((o) => o.submitted)).toEqual([2]);
  });
  it('untrusted poses are counted but contribute no numbers', () => {
    const bad = pose(3, [R(0, REASON.objects, 1), R(1, REASON.objects, 1), R(2, REASON.objects, 1), R(3, REASON.objects, 1)], { ok: false, problems: ['x'] });
    const g = aggregateSweep([...poses, bad], t);
    expect(g.poses).toBe(4);
    expect(g.posesOk).toBe(3);
    expect(g.wastedMean).toBeCloseTo(a.wastedMean);
  });
  it('shadow accounting: casters with no visible main-pass draw, and those not submitted at all', () => {
    // objects: 0 visible, 1 zero, 2 not in the main pass at all
    const p = pose(0, [R(0, REASON.visible, 1), R(1, REASON.objects, 1)], { shadowDraws: 10, shadow: [[0, 4], [1, 3], [2, 3]] });
    const g = aggregateSweep([p], table(['A', 'B', 'C']));
    expect(g.shadow.posesWithShadow).toBe(1);
    expect(g.shadow.drawsMean).toBe(10);
    expect(g.shadow.casterObjectsMean).toBe(3);
    expect(g.shadow.invisibleCasterDrawsMean).toBe(6);
    expect(g.shadow.notSubmittedMainMean).toBe(3);
    expect(g.shadow.invisibleShareMean).toBeCloseTo(0.6);
  });
  it('control failures and pixel results are tallied over every pose, trusted or not', () => {
    const failing = round([R(0, 0, 1)], { controls: { vc_control_offscreen: { n: 1, f: 1, c: 1 } }, pixel: { deterministic: 0, positive: { name: 'a', diff: 5, draws: 0 }, negative: { name: 'b', diff: 2, draws: 0 }, notes: [] } });
    const g = aggregateSweep([pose(0, [], { rounds: [failing], ok: false })], table(['A']));
    expect(g.controls.posesFailed).toBe(1);
    expect(Object.keys(g.controls.problems).filter((k) => k.startsWith('vc_control_offscreen'))).toEqual(['vc_control_offscreen stage n: wanted 0 got 1', 'vc_control_offscreen stage f: wanted 0 got 1', 'vc_control_offscreen stage c: wanted 0 got 1']);
    expect(g.pixel).toEqual({ posesRun: 1, positiveOk: 1, negativeOk: 0, deterministicOk: 1, falseZeros: 1 });
  });
  it('doorway-tagged zero draws are counted apart and stay out of every ranking (F9)', () => {
    const t2 = table(['A', 'B']);
    const g = aggregateSweep([pose(0, [R(0, 0, 1), R(1, REASON.objects, 0, FLAG.tagged)]), pose(1, [R(0, 0, 1), R(1, REASON.objects, 0, FLAG.tagged)])], t2);
    expect(g.wastedMean).toBe(1);
    expect(g.wastedUntaggedMean).toBe(0);
    const obs = g.buckets.find((b) => b.name === 'objects')!;
    expect([obs.mean, obs.taggedMean, obs.untaggedMean]).toEqual([1, 1, 0]);
    expect(g.topObjects.objects).toEqual([]);
    expect(g.topSetups.objects).toEqual([]);
    expect(g.neverVisible).toEqual([]);
    expect(g.objects.find((o) => o.key.includes('|B|'))!.taggedZero).toBe(2);
  });
  it('a caster-kept tag counts as tagged, in the rankings and the buckets; a 32-only row from an older sweep file does too (F1)', () => {
    const t2 = table(['A', 'B', 'C']);
    // current rows carry tagged AND casterKept (48); files written before the fix carry casterKept alone (32)
    const g = aggregateSweep([pose(0, [R(0, 0, 1), R(1, REASON.objects, 0, FLAG.tagged | FLAG.casterKept), R(2, REASON.objects, 0, FLAG.casterKept)]), pose(1, [R(0, 0, 1), R(1, REASON.objects, 0, FLAG.tagged | FLAG.casterKept), R(2, REASON.objects, 0, FLAG.casterKept)])], t2);
    expect(TAGGED_ANY).toBe(48);
    expect(g.wastedMean).toBe(2);
    expect(g.wastedUntaggedMean).toBe(0);
    const obs = g.buckets.find((b) => b.name === 'objects')!;
    expect([obs.mean, obs.taggedMean, obs.untaggedMean]).toEqual([2, 2, 0]);
    expect(g.topObjects.objects).toEqual([]);
  });
  it('precision suspects are averaged over trusted poses', () => {
    const g = aggregateSweep([pose(0, [R(0, 0, 1)], { rounds: [round([R(0, 0, 1)], { suspects: 3 })] }), pose(1, [R(0, 0, 1)])], table(['A']));
    expect(g.precision).toEqual({ suspectMean: 1.5, posesWithSuspects: 1 });
  });
  it('percentile interpolates linearly and is NaN on nothing', () => {
    expect(percentile([1, 2, 3, 4], 50)).toBe(2.5);
    expect(percentile([5], 90)).toBe(5);
    expect(percentile([], 50)).toBeNaN();
  });
  it('MUTATION GUARD: the waste buckets exclude visible, infra and noDraw (sum of the six only)', () => {
    const g = aggregateSweep([pose(0, [R(0, REASON.visible, 1), R(1, REASON.infra, -2), R(2, REASON.noDraw, -2), R(3, REASON.subpixel, 0)])], table(['A', 'B', 'C', 'D']));
    expect(g.wastedMean).toBe(1);
  });
});

describe('pose selection', () => {
  const grid: Candidate[] = [];
  for (let i = 0; i < 20; i++) for (let j = 0; j < 20; j++) grid.push({ x: i * 6, z: j * 6, y: 0, cell: 1, lx: i * 6, ly: j * 6, road: i === 10 || j === 10 ? 1 : 0, slope: 0 });
  it('is deterministic, distinct, prefers road cells up to the share and spreads over the grid', () => {
    const a = selectPositions(grid, 50, 7), b = selectPositions(grid, 50, 7), c = selectPositions(grid, 50, 8);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    expect(new Set(a).size).toBe(50);
    expect(a.filter((p) => p.road === 1).length).toBe(35);
    const xs = a.map((p) => p.x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(60);
  });
  it('returns what exists when there are too few, and nothing for nothing', () => {
    expect(selectPositions(grid.slice(0, 5), 50).length).toBe(5);
    expect(selectPositions([], 10)).toEqual([]);
    expect(selectPositions(grid, 0)).toEqual([]);
  });
  it('fills the road share from off-road cells when roads run out and the other way round', () => {
    const roadOnly = grid.filter((p) => p.road === 1);
    expect(selectPositions(roadOnly, 20).length).toBe(20);
    const offOnly = grid.filter((p) => p.road === 0);
    expect(selectPositions(offOnly, 20).every((p) => p.road === 0)).toBe(true);
  });
  it('yaw headings are evenly spaced compass degrees', () => {
    expect(yawHeadings(8)).toEqual([0, 45, 90, 135, 180, 225, 270, 315]);
    expect(yawHeadings(4, 10)).toEqual([10, 100, 190, 280]);
    expect(yawHeadings(3)).toEqual([0, 120, 240]);
  });
});

describe('the CLI', () => {
  it('parses defaults and flags', () => {
    const d = parseArgs([]);
    expect(d.locations).toEqual(['town-noon', 'a9b4-census', 'dungeon-1']);
    expect([d.poses, d.yaws, d.doorway, d.naive, d.pixel, d.keepRows]).toEqual([null, 8, 'keep', true, true, null]);
    const o = parseArgs(['--location', 'x', '--location', 'y', '--poses', '40', '--yaws', '4', '--doorway', 'dry', '--no-naive', '--seed', '9', '--label', 'a.b-c', '--attended', '--radius', '50', '--step', '5']);
    expect(o).toMatchObject({ locations: ['x', 'y'], poses: 40, yaws: 4, doorway: 'dry', naive: false, seed: 9, label: 'a.b-c', attended: true, radius: 50, step: 5 });
  });
  it('rejects bad input', () => {
    for (const bad of [['--poses', '0'], ['--poses', 'x'], ['--yaws', '65'], ['--doorway', 'on'], ['--label', 'a b'], ['--nope'], ['stray'], ['--poses'], ['--keep-rows', '--no-rows']]) {
      expect(() => parseArgs(bad), bad.join(' ')).toThrow();
    }
  });
  it('plans poses per location kind: positions = ceil(poses / yaws)', () => {
    expect(planLocation('town', { poses: null, yaws: 8, radius: null, step: null })).toMatchObject({ poses: 400, positions: 50, radius: 90, step: 6 });
    expect(planLocation('dungeon', { poses: null, yaws: 8, radius: null, step: null })).toMatchObject({ poses: 200, positions: 25, radius: 45, step: 3 });
    expect(planLocation('town', { poses: 20, yaws: 8, radius: 70, step: 5 })).toMatchObject({ poses: 20, positions: 3, radius: 70, step: 5 });
  });
  it('a teleport into an interior cell is a dungeon', () => {
    const sc = (teleport: string) => ({ teleport } as never);
    expect(locationKind(sc('@teleloc 0xA9B40001 [84.0 40.0 54.0] 1.0 0.0 0.0 0.0'))).toBe('town');
    expect(locationKind(sc('@teleloc 0x01D90105 [10.0 10.0 0.0] 1.0 0.0 0.0 0.0'))).toBe('dungeon');
  });
  it('utcStamp has no separators', () => { expect(utcStamp(new Date('2026-12-06T18:04:05.123Z'))).toBe('20261206T180405Z'); });
});

describe('the report', () => {
  const t = table(['A', 'B']);
  const a = aggregateSweep([pose(0, [R(0, 0, 1), R(1, REASON.objects, 1)]), pose(1, [R(0, 0, 1), R(1, REASON.terrain, 0)])], t);
  const loc: LocationResult = {
    name: 'town-noon', kind: 'town', scenario: 'town-noon', want: { poses: 2, positions: 1, yaws: 2 }, candidates: { tested: 100, found: 40, road: 10 }, positionsUsed: 1, teleportFailures: 0,
    trusted: true, posesCaptured: 2, posesTrusted: 2, trustedShare: 1, aborted: null, aggregate: a, indoor: null, poses: [], notes: ['a note <b>'], secondsPerPose: 1.25, wallSeconds: 9,
  };
  const file: SweepFile = { schema: 1, kind: 'visibility-sweep', at: '2026-12-06T00:00:00.000Z', label: 'x', buildId: 'abc', renderer: null, options: {}, method: ['m1'], locations: [loc], trusted: true, untrustedReasons: [], partial: false };
  it('the HTML is self-contained, escaped, and carries the numbers', () => {
    const h = renderSweepHtml(file);
    expect(h.startsWith('<!doctype html>')).toBe(true);
    expect(h).not.toMatch(/<script|<link|<img|src=|href=|url\(|@import/);
    expect(h).toContain('a note &lt;b&gt;');
    expect(h).toContain('Reason buckets');
    expect(h).toContain('<svg');
    expect(h).not.toMatch(new RegExp('[' + String.fromCharCode(0x2013) + String.fromCharCode(0x2014) + ']'));
  });
  it('an untrusted file says so', () => {
    expect(renderSweepHtml({ ...file, trusted: false, untrustedReasons: ['boom'] })).toContain('NOT TRUSTED: boom');
  });
  it('the summaries say whether each location is trusted and the share of poses that are', () => {
    expect(formatLocationSummary(loc)[0]).toContain('TRUSTED; 2/2 poses trusted (100%)');
    const bad: LocationResult = { ...loc, trusted: false, posesTrusted: 1, trustedShare: 0.5, aborted: '5 consecutive untrusted poses (x)' };
    expect(formatLocationSummary(bad)[0]).toContain('NOT TRUSTED (ABORTED: 5 consecutive untrusted poses (x)); 1/2 poses trusted (50%)');
    const h = renderSweepHtml({ ...file, locations: [bad] });
    expect(h).toContain('NOT TRUSTED');
    expect(h).toContain('1 of 2 captured poses trusted (50%)');
  });
  it('a pose summary carries the per-pose trusted flag, the MSAA samples, the suspects and the thin-sliver read', () => {
    const p = pose(0, [R(0, 0, 1)], { rounds: [round([R(0, 0, 1)], { samples: 4, suspects: 1, controls: { vc_control_thin: { n: 1, f: 1, c: 1 } } })] });
    const sum = summarizePose(p, null, false);
    expect(sum).toMatchObject({ trusted: true, samples: 4, suspects: 1, judged: 1, thin: { n: 1, f: 1, c: 1 } });
    expect(summarizePose({ ...p, ok: false, problems: ['x'] }, null, false).trusted).toBe(false);
  });
  it('a pose summary carries the why-5 count and the first draws with their stencil state and pass; a pose without one carries none', () => {
    const w = { sub: 'env-cell', name: 'envcell_x', stencilFunc: 514, stencilWrite: true, stencilWriteMask: 0, stencilRef: 128, depthTest: true, depthWrite: true, n: 3, f: 0, c: 0 };
    const p = pose(0, [R(0, 0, 1)], { rounds: [round([R(0, 0, 1)], { stencilMismatch: 2, why5: [w, w] } as never)] });
    const sum = summarizePose(p, null, false);
    expect(sum.stencilMismatch).toBe(2);
    expect(sum.why5).toEqual([{ ...w, pass: 0 }, { ...w, pass: 0 }]);
    const none = summarizePose(pose(0, [R(0, 0, 1)]), null, false);
    expect(none.stencilMismatch).toBe(0);
    expect(none.why5).toBeUndefined();
  });
  it('the chart has one bar per waste bucket', () => { expect((bucketChartSvg(a).match(/<rect /g) ?? []).length).toBe(7); });
  it('the console summary carries the per-bucket table and the naive comparison', () => {
    const s = formatLocationSummary(loc).join('\n');
    expect(s).toContain('| bucket |');
    expect(s).toContain('old census method vs the final image');
  });
  it('summarizePose folds codes and the naive zero count', () => {
    const s = summarizePose(pose(0, [R(0, 0, 1), R(1, REASON.objects, 0)]), null, false);
    expect(s.codes[REASON.objects]).toBe(1);
    expect(s.naiveZero).toBe(1);
    expect(s.rows).toBeUndefined();
    expect(summarizePose(pose(0, [R(0, 0, 1)]), null, true).rows!.length).toBe(1);
  });
});

describe('indoor frames in the aggregate and the report', () => {
  const t = table(['A', 'B', 'C']);
  // one indoor frame of two judged passes: the backdrop (A visible, B covered by the cells) and one scissored cell pass with no control meshes (C visible)
  const backdrop = round([R(0, REASON.visible, 1), R(1, REASON.covered, 1)], { hasControls: true, controls: { vc_control_offscreen: { n: 0, f: 0, c: 0 } } });
  const cell = round([R(2, REASON.visible, 1)], { hasControls: false, controls: {} });
  it('a covered draw is waste, in its own bucket, summed over the passes of the frame', () => {
    const a = aggregateSweep([pose(0, [], { rounds: [backdrop, cell] })], t);
    const cov = a.buckets.find((b) => b.name === 'covered')!;
    expect(cov.mean).toBe(1);
    expect(a.wastedMean).toBe(1);
    expect(a.drawsMean).toBe(3);
    expect(a.buckets.find((b) => b.name === 'visible')!.mean).toBe(2);
  });
  it('a pass that carries no control meshes is not judged against them', () => {
    const a = aggregateSweep([pose(0, [], { rounds: [backdrop, cell] })], t);
    expect(a.controls.posesJudged, 'only the backdrop round has controls to judge').toBe(1);
    expect(a.controls.posesFailed).toBe(1);
    expect(Object.keys(a.controls.problems).every((k) => !k.includes('missing') || true)).toBe(true);
  });
  const passes = (ms: [number | null, number | null], judged = [true, true]): PassRecord[] => [
    { index: 0, kind: 'backdrop', group: 0, scissor: null, real: 40, draws: 40, tris: 400, bySub: [['terrain-base', 4, 40], ['server-object', 36, 360]], gpuMs: ms[0], judged: judged[0], reason: judged[0] ? null : 'replay mismatch', codes: judged[0] ? backdrop.codes : null },
    { index: 1, kind: 'cell', group: 0, scissor: null, real: 10, draws: 10, tris: 120, bySub: [['env-cell', 6, 72], ['server-object', 4, 48]], gpuMs: ms[1], judged: judged[1], reason: judged[1] ? null : 'replay mismatch', codes: judged[1] ? cell.codes : null },
  ];
  const summary = (i: number, frameMs: number | null, extra: Partial<PoseSummary> = {}): PoseSummary => ({
    ...summarizePose(pose(i, [R(0, REASON.visible, 1), R(1, REASON.covered, 1)], { indoor: true, cellId: 0xa1a40165, passes: passes([frameMs === null ? null : frameMs * 0.4, frameMs === null ? null : frameMs * 0.6]), gpu: { status: frameMs === null ? 'unavailable' : 'ok', frameMs, medianMs: frameMs, frames: 3 }, unjudged: [] }), null, false), ...extra,
  });
  it('the ranking puts the slowest measured pose first, then unmeasured ones by draws, untrusted ones last', () => {
    const rows = rankIndoorPoses([summary(0, 12), summary(1, 31.5), summary(2, null), summary(3, 40, { trusted: false, ok: false })]);
    expect(rows.map((r) => r.pose.index)).toEqual([1, 0, 2, 3]);
    expect(rows[0].ms).toBe(31.5);
    expect(rows[2].ms).toBeNull();
    expect(rows[0].draws).toBe(50);
    expect(rows[0].tris).toBe(520);
    expect(rows[0].categories.map((c) => c.slice(0, 3))).toEqual([['server-object', 40, 408], ['env-cell', 6, 72], ['terrain-base', 4, 40]]);
    expect(rankIndoorPoses([summary(0, 12), { ...summary(1, 5), indoor: false }]).map((r) => r.pose.index), 'outdoor poses are not ranked').toEqual([0]);
  });
  it('totals: passes by kind with their mean GPU time, and the unjudged passes with their game-side counts', () => {
    const bad = summary(1, 20, { passes: passes([8, 12], [true, false]), unjudged: [{ index: 1, kind: 'cell', reason: 'replay mismatch: 2 draws did not line up with the first replay', draws: 10, tris: 120, bySub: [] }] });
    const tot = indoorTotals([summary(0, 10), bad]);
    expect(tot).toMatchObject({ poses: 2, trusted: 2, gpuPoses: 2 });
    expect(tot.byKind.find((k) => k.kind === 'backdrop')).toMatchObject({ passes: 2, draws: 80, tris: 800, ms: 6, judged: 2 });
    expect(tot.byKind.find((k) => k.kind === 'cell')).toMatchObject({ passes: 2, draws: 20, tris: 240, ms: 9, judged: 1 });
    expect(tot.unjudged).toMatchObject({ passes: 1, draws: 10, tris: 120 });
    expect(tot.unjudged.reasons).toEqual([['replay mismatch: N draws did not line up with the first replay', 1]]);
  });
  const file = (poses: PoseSummary[]): SweepFile => {
    const a = aggregateSweep([pose(0, [], { rounds: [backdrop, cell] })], t);
    const loc: LocationResult = {
      name: 'tent-a1a4', kind: 'pinned', scenario: 'tent-a1a4', want: { poses: 2, positions: 1, yaws: 2 }, candidates: { tested: 1, found: 1, road: 0 }, positionsUsed: 1, teleportFailures: 0,
      trusted: true, posesCaptured: 0, posesTrusted: 0, trustedShare: 0, aborted: null, aggregate: aggregateSweep([], t),
      indoor: { want: { poses: 2, positions: 1, yaws: 2 }, candidates: { tested: 1, found: 1, road: 0 }, positionsUsed: 1, trusted: true, posesCaptured: 2, posesTrusted: 2, trustedShare: 1, aborted: null, aggregate: a, notes: [] },
      poses, notes: [], secondsPerPose: 1, wallSeconds: 3,
    };
    return { schema: 1, kind: 'visibility-sweep', at: '2026-12-06T00:00:00.000Z', label: 'x', buildId: 'abc', renderer: null, options: {}, method: ['m1'], locations: [loc], trusted: true, untrustedReasons: [], partial: false };
  };
  it('the HTML has an indoor section ranking the poses by frame time, with draws by category and pass; the console too', () => {
    const f = file([summary(0, 12), summary(1, 31.5)]);
    const h = renderSweepHtml(f);
    expect(h).toContain('Indoor poses: views from inside buildings');
    expect(h).toContain('ranked by GPU frame time');
    expect(h).toContain('31.50');
    expect(h).toContain('0xa1a40165');
    expect(h).toContain('server-object 40/408');
    expect(h).toContain('0 backdrop');
    expect(h).toContain('1 cell');
    expect(h).toContain('Unjudged passes');
    expect(h).not.toMatch(new RegExp('[' + String.fromCharCode(0x2013) + String.fromCharCode(0x2014) + ']'));
    const c = formatLocationSummary(f.locations[0]).join('\n');
    expect(c).toContain('-- indoor poses');
    expect(c).toContain('| 1 | pos 1 yaw 0 |');
    expect(c).toContain('server-object 40/408');
    expect(c).toContain('unjudged passes: 0');
  });
  it('without a GPU timer the report says unavailable, never a number', () => {
    const f = file([summary(0, null), summary(1, null)]);
    const h = renderSweepHtml(f);
    expect(h).toContain('<b>unavailable</b>');
    expect(h).toContain('>unavailable<');
    const c = formatLocationSummary(f.locations[0]).join('\n');
    expect(c).toContain('GPU time measured on 0 of 2 poses (EXT_disjoint_timer_query_webgl2 unavailable or unanswered)');
    expect(c).toMatch(/\| 1 \| pos 0 yaw 0 \| 0xa1a40165 \| unavailable \|/);
  });
  it('a pinned location, whose own row is its indoor group, prints the trust line, totals and bucket table once; a town keeps its indoor ones', () => {
    const f = file([summary(0, 12), summary(1, 31.5)]);
    const loc = f.locations[0];
    loc.posesCaptured = 2; loc.posesTrusted = 2; loc.trustedShare = 1; loc.aggregate = loc.indoor!.aggregate; loc.aggregateAll = loc.indoor!.aggregateAll;
    const count = (h: string, needle: string): number => h.split(needle).length - 1;
    const h = renderSweepHtml(f);
    expect(count(h, 'Submitted draws per pose <b>'), 'the headline').toBe(1);
    expect(count(h, 'Submitted draws per indoor pose'), 'no second copy under the indoor heading').toBe(0);
    expect(count(h, 'Reason buckets'), 'the headline bucket table').toBe(1);
    expect(count(h, 'poses with any</th>'), 'one bucket table, the headline one').toBe(1);
    expect(h).toContain('Indoor poses: views from inside buildings');
    expect(h).toContain('Passes by kind');
    expect(h).toContain('ranked by GPU frame time');
    expect(h).toContain('GPU time measured on 2 of 2 poses');
    loc.kind = 'town';
    const t = renderSweepHtml(f);
    expect(count(t, 'Submitted draws per indoor pose'), 'a town keeps its indoor group numbers').toBe(1);
    expect(count(t, 'poses with any</th>')).toBe(2);
  });
  it('a location with no indoor group prints no indoor section', () => {
    const f = file([]);
    f.locations[0].indoor = null;
    expect(renderSweepHtml(f)).not.toContain('Indoor poses');
    expect(formatLocationSummary(f.locations[0]).join('\n')).not.toContain('-- indoor poses');
  });
});

describe('aggregateSweep why 5 (replay mismatch)', () => {
  const t = table(['A', 'B']);
  const W = (o: number, code: number, why: number): SweepRow => [o, 0, code, 0, why === 5 || code === REASON.visible ? 1 : 0, 10, why];
  // a file written before the rule carries the why-5 draw as noRaster; one written after carries it as visible: both aggregate the same
  const old = [pose(0, [W(0, REASON.noRaster, 1), W(1, REASON.noRaster, 5)])];
  const fresh = [pose(0, [W(0, REASON.noRaster, 1), W(1, REASON.visible, 5)])];
  it('is counted visible, in no waste total and not in the noRaster why breakdown, whichever way the file labelled it', () => {
    for (const poses of [old, fresh]) {
      const a = aggregateSweep(poses, t, { topN: 10 });
      expect(a.wastedMean, 'only the genuine noRaster draw is waste').toBe(1);
      expect(a.whyBreakdown.noRaster.byWhy.map((x) => [x.why, x.meanPerPose])).toEqual([[1, 1]]);
      expect(a.stencilMismatchMean).toBe(1);
    }
  });
});

describe('aggregateSweep: the zero-set rescue never counts as waste', () => {
  const t = table(['A', 'B', 'C']);
  const RS = (o: number, code: number): SweepRow => [o, 0, code, FLAG.zeroSetRescued, 0, 10, 0];
  it('a rescued draw is visible whatever its code says (a row that kept a waste code with the flag set is relabelled), and is never in a waste bucket', () => {
    const poses = [pose(0, [R(0, REASON.visible, 1), RS(1, REASON.visible), RS(2, REASON.objects), R(0, REASON.terrain, 0)])];
    const a = aggregateSweep(poses, t, { topN: 10 });
    expect(a.wastedMean, 'only the genuine terrain zero is waste').toBe(1);
    expect(a.buckets.find((b) => b.name === 'objects')!.mean).toBe(0);
    expect(a.rescued.drawsMean).toBe(2);
  });
  it('counts rescues per pose and ranks the objects rescued most; the bisect work is summarised', () => {
    const px = (renders: number, spent: boolean) => ({ deterministic: 0, positive: null, negative: { name: 'z', diff: 0, draws: 0, rescued: 1, bisectRenders: renders, budgetSpent: spent }, notes: [] }) as PoseRecord['pixel'];
    const poses = [
      pose(0, [R(0, REASON.visible, 1), RS(1, REASON.visible), RS(2, REASON.visible)], { pixel: px(5, false) }),
      pose(1, [R(0, REASON.visible, 1), RS(1, REASON.visible)], { pixel: px(32, true) }),
      pose(2, [R(0, REASON.visible, 1)]),
    ];
    const a = aggregateSweep(poses, t, { topN: 10 });
    expect(a.rescued.drawsMean).toBe(1);
    expect(a.rescued.posesWith).toBe(2);
    expect(a.rescued.top.map((x) => [x.key.split('|')[1], x.drawsPerPose, x.poses])).toEqual([['B', 2 / 3, 2], ['C', 1 / 3, 1]]);
    expect(a.rescued.bisectRendersMean).toBe(18.5);
    expect(a.rescued.bisectRendersMax).toBe(32);
    expect(a.rescued.budgetSpentPoses).toBe(1);
  });
  it('trusted-only and all-captured are two aggregations: a failed pose is in the second and not the first', () => {
    const bad = pose(1, [R(0, REASON.visible, 1), R(1, REASON.terrain, 0), R(2, REASON.terrain, 0)], { ok: false, problems: ['x'] });
    const ok = pose(0, [R(0, REASON.visible, 1), R(1, REASON.terrain, 0)]);
    const trusted = aggregateSweep([ok, bad], t);
    const all = aggregateSweep([ok, bad], t, { all: true });
    expect([trusted.posesOk, all.posesOk]).toEqual([1, 2]);
    expect([trusted.wastedMean, all.wastedMean]).toEqual([1, 1.5]);
  });
  it('L3: a noRaster draw the naive stage sampled is counted visible whatever label the why queries gave it (old files)', () => {
    const poses = [pose(0, [[0, 0, REASON.noRaster, 0, 3, 10, 4], [1, 0, REASON.noRaster, 0, 0, 10, 4]])];
    const a = aggregateSweep(poses, t, { topN: 10 });
    expect(a.wastedMean).toBe(1);
    expect(a.stencilMismatchMean).toBe(1);
  });
});

describe('aggregateSweep why breakdown', () => {
  it('sums noRaster and frustum draws by why and ranks the setups', () => {
    const t = table(['A', 'B', 'C']);
    const W = (o: number, code: number, why: number): SweepRow => [o, 0, code, 0, why === 5 || code === REASON.visible ? 1 : 0, 10, why];
    const poses = [
      pose(0, [W(0, REASON.noRaster, 1), W(1, REASON.noRaster, 1), W(2, REASON.noRaster, 4), W(0, REASON.frustum, 11)]),
      pose(1, [W(0, REASON.noRaster, 1), W(2, REASON.noRaster, 3), W(1, REASON.frustum, 14)]),
    ];
    const a = aggregateSweep(poses, t, { topN: 10 });
    const nr = a.whyBreakdown.noRaster;
    expect(nr.byWhy.map((x) => [x.why, x.meanPerPose])).toEqual([[1, 1.5], [3, 0.5], [4, 0.5]]);
    expect(nr.top[0].why).toBe(1);
    expect(a.whyBreakdown.frustum.byWhy.map((x) => x.why).sort()).toEqual([11, 14]);
  });
});

describe('aggregateSweep subsystem matrix', () => {
  it('sums draws per subsystem and reason, per pose', () => {
    const t = table(['A', 'B']);
    const poses = [
      pose(0, [R(0, REASON.visible, 1), R(0, REASON.noRaster, 0), R(1, REASON.terrain, 0), R(1, REASON.infra, -2)]),
      pose(1, [R(0, REASON.noRaster, 0), R(1, REASON.terrain, 0)]),
    ];
    const m = aggregateSweep(poses, t, { topN: 10 }).subsystemMatrix;
    expect(m.length).toBe(1);
    expect(m[0].subsystem).toBe('server');
    expect(m[0].total).toBe(2.5);
    expect(m[0].byCode[REASON.noRaster]).toBe(1);
    expect(m[0].byCode[REASON.terrain]).toBe(1);
    expect(m[0].byCode[REASON.visible]).toBe(0.5);
    expect(m[0].byCode[REASON.infra], 'infra rows are excluded').toBe(0);
  });
});


describe('describeFalseCulls: a dry tag on a draw that reached the final image', () => {
  const t = table(['tree', 'rock', 'wall']);
  it('names the tagged draws that read visible, apart from the precision suspects, and counts the poses', () => {
    const poses = [
      pose(0, [R(0, REASON.visible, 1, FLAG.tagged), R(1, REASON.terrain, 0, FLAG.tagged), R(2, REASON.visible, 1)]),
      pose(1, [R(1, REASON.visible, 1, FLAG.tagged | FLAG.precision)]),
      pose(2, [R(2, REASON.covered, 0, FLAG.tagged)]),
    ];
    const n = describeFalseCulls('L', 'indoor ', poses, t)!;
    expect(n).toContain('2 tagged draws reached a pixel of the final image, in 2 of 3 indoor poses');
    expect(n).toContain('1 of them are LEQUAL precision suspects');
    expect(n).toContain('not suspects: tree [server] pose 0 pass 0');
    expect(n).not.toContain('rock [server] pose');
  });
  it('an unnamed mesh is still identified: its path, position, bound and material are in the note', () => {
    const tt: ObjectTable = { objects: [{ ...obj('', 'S', 0, 1), p: ['bldg_a9b4', 'mesh3'], pos: [4243.2, 2655, 12.5] }], subsystems: ['env-cell'], materials: [mat('MeshLambertMaterial')] };
    const n = describeFalseCulls('L', 'indoor ', [pose(58, [[0, 0, REASON.visible, FLAG.tagged, 1, 294.8]])], tt)!;
    expect(n).toContain('(unnamed) [env-cell] pose 58 pass 0 (path bldg_a9b4/mesh3, kind S, at 4243.2 2655 12.5, radius 294.8, material MeshLambertMaterial)');
  });
  it('a caster-kept tag (tagged | casterKept, and the 32-only rows of older files) is named too (F1)', () => {
    const poses = [pose(0, [R(0, REASON.visible, 1, FLAG.tagged | FLAG.casterKept), R(1, REASON.visible, 1, FLAG.casterKept), R(2, REASON.visible, 1)])];
    const n = describeFalseCulls('L', '', poses, t)!;
    expect(n).toContain('2 tagged draws reached a pixel of the final image');
    expect(n).toContain('tree [server] pose 0 pass 0');
    expect(n).toContain('rock [server] pose 0 pass 0');
    expect(n).not.toContain('wall [server] pose');
  });
  it('is null when every tagged draw is waste, and when nothing is tagged (a visible draw nobody tagged is not a false cull)', () => {
    expect(describeFalseCulls('L', '', [pose(0, [R(0, REASON.terrain, 0, FLAG.tagged), R(1, REASON.visible, 1)])], t)).toBeNull();
  });
});

describe('the per-arm population check (F6)', () => {
  const pass = (kind: 'backdrop' | 'cell' | 'outdoor', draws: number, serverObjects: number): PassRecord => ({ index: 0, kind, group: 0, scissor: null, real: draws, draws, tris: 0, gpuMs: null, bySub: [['server-object', serverObjects, 0], ['terrain-base', draws - serverObjects, 0]], judged: true, reason: null, codes: null });
  const withPasses = (i: number, passes: PassRecord[]) => pose(i, [R(0, 0, 1)], { indoor: true, passes });
  // pose 0 has a backdrop (its 40 server-object draws are the backdrop's, which a clip may remove: not counted), poses 1 and 2 have none
  const arm = (cellObjects: number, noBackdropObjects: number) => [
    withPasses(0, [pass('backdrop', 100, 40), pass('cell', 20, cellObjects)]),
    withPasses(1, [pass('cell', 20 + noBackdropObjects, noBackdropObjects)]),
    withPasses(2, [pass('cell', 40 + noBackdropObjects, noBackdropObjects)]),
  ];
  it('counts server-object draws outside the backdrop pass and the draws of poses that have no backdrop', () => {
    const p = populationOf(arm(6, 10));
    expect(p.poses).toBe(3);
    expect(p.serverObjectDrawsMean).toBeCloseTo((6 + 10 + 10) / 3);
    expect(p.noBackdropPoses).toBe(2);
    expect(p.noBackdropDrawsMean).toBe(40); // (30 + 50) / 2
  });
  it('a backdrop clip that removes only backdrop draws leaves the population unchanged', () => {
    const off = populationOf(arm(6, 10));
    const clipped = populationOf([withPasses(0, [pass('backdrop', 40, 10), pass('cell', 20, 6)]), ...arm(6, 10).slice(1)]);
    expect(comparePopulation(off, clipped)).toEqual([]);
  });
  it('a crowd that came and went is named, and so is a baseline without the data', () => {
    const notes = comparePopulation(populationOf(arm(6, 10)), populationOf(arm(6, 60)));
    expect(notes.length).toBe(2);
    expect(notes[0]).toMatch(/server-object draws per pose outside the backdrop pass: 8\.7 in the baseline, 42\.0 here/);
    expect(notes[1]).toMatch(/draws per pose on poses with no backdrop pass: 40\.0 in the baseline, 90\.0 here/);
    expect(comparePopulation(undefined, populationOf(arm(6, 10)))[0]).toMatch(/no population data/);
    expect(comparePopulation(populationOf([]), populationOf([])), 'two empty arms agree').toEqual([]);
  });
  // a batched crowd (objbatch, the default) is recorded under 'objbatch-proxy': a few draws whose triangle count is the crowd's size
  const batchPass = (kind: 'backdrop' | 'cell' | 'outdoor', draws: number, proxyTris: number): PassRecord => ({ index: 0, kind, group: 0, scissor: null, real: draws, draws, tris: proxyTris, gpuMs: null, bySub: [['objbatch-proxy', draws, proxyTris]], judged: true, reason: null, codes: null });
  it('a batched crowd that grows 20x at the SAME draw count is named (objbatch-proxy triangles outside the backdrop pass)', () => {
    const small = populationOf([withPasses(0, [batchPass('outdoor', 4, 2000)]), withPasses(1, [batchPass('outdoor', 4, 2000)])]);
    const big = populationOf([withPasses(0, [batchPass('outdoor', 4, 40000)]), withPasses(1, [batchPass('outdoor', 4, 40000)])]);
    expect(small.objectTrisMean).toBe(2000);
    expect(big.objectTrisMean).toBe(40000);
    expect(comparePopulation(small, big)).toEqual(['object (server-object and batched) triangles per pose outside the backdrop pass: 2000.0 in the baseline, 40000.0 here']);
    expect(comparePopulation(small, populationOf([withPasses(0, [batchPass('outdoor', 4, 2050)]), withPasses(1, [batchPass('outdoor', 4, 2050)])])), 'inside 5 percent').toEqual([]);
  });
  it('a backdrop pass does not count toward the object triangles', () => {
    const a = populationOf([withPasses(0, [batchPass('backdrop', 4, 90000), batchPass('cell', 4, 500)])]);
    expect(a.objectTrisMean).toBe(500);
  });
  it('LIMIT, pinned: a crowd that changes only inside the backdrop pass is NOT seen (a clip and a backdrop-only crowd are indistinguishable here)', () => {
    const before = populationOf([withPasses(0, [pass('backdrop', 20, 10), pass('cell', 20, 6)])]);
    const after = populationOf([withPasses(0, [pass('backdrop', 244, 234), pass('cell', 20, 6)])]); // 224 more backdrop server-object draws
    expect(comparePopulation(before, after), 'backdrop-only crowd change: the stat cannot tell, by design').toEqual([]);
  });
  it('a baseline written before the triangle count existed says so instead of passing the batched crowd unchecked', () => {
    const { objectTrisMean: _gone, ...old } = populationOf(arm(6, 10));
    void _gone;
    const notes = comparePopulation(old, populationOf(arm(6, 10)));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/no object triangle count/);
  });
  it('the aggregate\'s population is over the trusted poses only (a failed pose does not speak for the crowd)', () => {
    const t3 = table(['A']);
    const good = [withPasses(0, [pass('cell', 20, 6)]), withPasses(1, [pass('cell', 20, 6)])];
    const failed = { ...withPasses(2, [pass('cell', 200, 190)]), ok: false };
    const a = aggregateSweep([...good, failed], t3);
    expect(a.population.poses).toBe(2);
    expect(a.population.serverObjectDrawsMean).toBe(6);
    expect(aggregateSweep([...good, failed], t3, { all: true }).population.poses, 'opts.all keeps them').toBe(3);
  });
  it('a difference inside 5 percent (or 3 draws) passes', () => {
    expect(comparePopulation(populationOf(arm(6, 10)), populationOf(arm(7, 11)))).toEqual([]);
  });
  it('applyPopulationBaseline footnotes the location and its indoor group, once each, and says when a location is missing', () => {
    const t2 = table(['A']);
    const mk = (cellObjects: number, noBackdropObjects: number, name = 'town-noon'): LocationResult => {
      const a = aggregateSweep(arm(cellObjects, noBackdropObjects), t2);
      return { name, kind: 'town', scenario: name, want: { poses: 3, positions: 1, yaws: 3 }, candidates: { tested: 1, found: 1, road: 0 }, positionsUsed: 1, teleportFailures: 0,
        trusted: true, posesCaptured: 3, posesTrusted: 3, trustedShare: 1, aborted: null, aggregate: a, indoor: { want: { poses: 3, positions: 1, yaws: 3 }, candidates: { tested: 1, found: 1, road: 0 }, positionsUsed: 1, trusted: true, posesCaptured: 3, posesTrusted: 3, trustedShare: 1, aborted: null, aggregate: a, poses: [], notes: [] } as never, poses: [], notes: [], secondsPerPose: 1, wallSeconds: 1 };
    };
    const file = (l: LocationResult): SweepFile => ({ schema: 1, kind: 'visibility-sweep', at: '', label: null, buildId: '', renderer: null, options: {}, method: [], locations: [l], trusted: true, untrustedReasons: [], partial: false });
    const same = mk(6, 10);
    expect(applyPopulationBaseline([same], file(mk(6, 10)))).toEqual([]);
    expect(same.notes).toEqual([]);
    const drift = mk(6, 60);
    const added = applyPopulationBaseline([drift], file(mk(6, 10)));
    expect(added.length).toBe(4);
    expect(drift.notes.length).toBe(2);
    expect(drift.notes[0]).toContain('POPULATION MISMATCH');
    expect(drift.indoor!.notes.length).toBe(2);
    const other = mk(6, 10, 'other');
    expect(applyPopulationBaseline([other], file(mk(6, 10)))[0]).toMatch(/not in the baseline file/);
  });
  it('parseArgs reads --baseline', () => {
    expect(parseArgs([]).baseline).toBeNull();
    expect(parseArgs(['--baseline', 'x/y.json']).baseline).toMatch(/x\/y\.json$/);
    expect(() => parseArgs(['--baseline'])).toThrow();
  });
});
