/**
 * The visibility sweep's Node side: aggregation math (hand-computed expected values), pose selection, yaw headings, the CLI's argument parsing and plan,
 * and the report renderers.
 */
import { describe, expect, it } from 'vitest';
import {
  FLAG, REASON, aggregateSweep, drawsToMs, percentile, selectPositions, yawHeadings, MS_PER_90_DRAWS,
  type Candidate, type ObjectTable, type PoseRecord, type SweepMaterial, type SweepObject, type SweepRound, type SweepRow,
} from '../tools/lib/visibility-sweep-lib.ts';
import { bucketChartSvg, formatLocationSummary, renderSweepHtml, summarizePose, type LocationResult, type SweepFile } from '../tools/lib/visibility-sweep-report.ts';
import { locationKind, parseArgs, planLocation, utcStamp } from '../tools/visibility-sweep.ts';

const obj = (n: string, k = 'S', s = 0, i = 1): SweepObject => ({ n, p: [n], c: 0, ck: '', k, i, s, pos: [0, 0, 0] });
const mat = (type = 'MeshBasicMaterial', transparent = false): SweepMaterial => ({ i: 0, type, side: 0, transparent, alphaTest: 0, depthWrite: true, depthTest: true, colorWrite: true, stencilW: false });
const table = (names: string[]): ObjectTable => ({ objects: names.map((n) => obj(n)), subsystems: ['server'], materials: [mat(), mat('MeshLambertMaterial', true)] });

function round(rows: SweepRow[], extra: Partial<SweepRound> = {}): SweepRound {
  const codes = new Array(9).fill(0) as number[];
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
    trusted: true, posesCaptured: 2, posesTrusted: 2, trustedShare: 1, aborted: null, aggregate: a, poses: [], notes: ['a note <b>'], secondsPerPose: 1.25, wallSeconds: 9,
  };
  const file: SweepFile = { schema: 1, kind: 'visibility-sweep', at: '2026-12-06T00:00:00.000Z', label: 'x', buildId: 'abc', renderer: null, options: {}, method: ['m1'], locations: [loc], trusted: true, untrustedReasons: [] };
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
  it('the chart has one bar per waste bucket', () => { expect((bucketChartSvg(a).match(/<rect /g) ?? []).length).toBe(6); });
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
