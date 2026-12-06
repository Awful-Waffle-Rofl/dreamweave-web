/**
 * probe-occlusion - occlusion-culling feasibility spike (tools only; no shipped code changes).
 *
 *   NODE_OPTIONS=--max-old-space-size=6144 npx tsx tools/probe-occlusion.ts [--scenario town-40fps] [--live <visibility-census.json>] [--runs 20]
 *       [--out-dir D] [--label L] [--no-write]
 *
 * Question: at a scenario's pose, how many draws would a conservative CPU software occlusion buffer remove, how many of those does the GPU census
 * confirm as invisible, and what does building and testing the buffer cost per frame in JS? Go / no-go: would-cull draws x 5.6 us (the per-draw cost
 * measured in perf-lab/probes/profile-20261205/summary.md) must be at least 2x the measured cost.
 *
 * It builds the Node census world (tools/lib/draw-census/world.ts, frame.ts: the real SceneManager, builders and a THREE.WebGLRenderer on the
 * recording stub context) at the scenario's pose, takes the main-pass draws three.js issues, and from them:
 *   occluders  terrain (the terrain-base pool), building shells (the bldginst pool: the drawn LOD, instance matrices and face culling; the building pass
 *              already skips the untextured portal/seam surfaces), doors (server objects carrying descriptor bit Door = 0x1000, in their current pose);
 *              opaque, depth-writing, alpha-test-free materials only;
 *   punches    every doorway-punch erase triangle of the frame;
 *   candidates the census's addressable set (not pooled, not batched) minus skinned meshes and stencil-writing materials.
 * The buffer is filled in the order the GPU holds it (terrain, then every punch erased with outward-conservative coverage, then shells and doors) and
 * each candidate's box is tested. The result is joined to a live visibility-census record by object identity and judged per OBJECT.
 *
 * Exit codes: 0 done; 2 bad arguments or missing dats/live file; 3 the camera is not above the terrain (the terrain occluder would be invalid) or no draws.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { analyzeCensus, type CensusRecord } from './lib/visibility-census-lib.js';
import { DEFAULT_RULES, OcclusionBuffer, type RasterRules } from './lib/occlusion/raster.js';
import { indexLive, joinKey, type LiveIndex } from './lib/occlusion/census-join.js';
import {
  buildBuffer, buildBufferPhased, buildCandidates, buildOccluders, buildPunches, cameraMirrored, captureMainPass, doorGuidsFromFixture, testCandidates, testInDrawOrder, viewProjOf,
  type Candidate, type FrameDraw, type OccluderSet, type PunchSet,
} from './lib/occlusion/spike.js';
import { buildScenarioWorld, cameraOf } from './lib/occlusion/scenario-world.js';

/** Per removed draw (perf-lab/probes/profile-20261205/summary.md:258). */
export const US_PER_DRAW = 5.6;
export const GO_FACTOR = 2;
const CANVAS = { width: 1568, height: 775 };

interface Args { scenario: string; live: string; runs: number; outDir: string; label: string; write: boolean }

function parseArgs(argv: string[]): Args {
  const a: Args = { scenario: 'town-40fps', live: join(homedir(), 'perf-lab', 'probes', 'visibility-census-20261206T161739Z.json'), runs: 20, outDir: join(homedir(), 'perf-lab', 'probes'), label: 'occlusion-spike', write: true };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = (): string => { const v = argv[++i]; if (v === undefined) throw new Error(`${k} needs a value`); return v; };
    if (k === '--scenario') a.scenario = val();
    else if (k === '--live') a.live = resolve(val());
    else if (k === '--runs') { a.runs = Number(val()); if (!Number.isInteger(a.runs) || a.runs < 1 || a.runs > 200) throw new Error('--runs must be 1..200'); }
    else if (k === '--out-dir') a.outDir = resolve(val());
    else if (k === '--label') a.label = val();
    else if (k === '--no-write') a.write = false;
    else throw new Error(`unknown argument ${k}`);
  }
  return a;
}

const median = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (xs: number[], p: number): number => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const round = (x: number, d = 3): number => Math.round(x * 10 ** d) / 10 ** d;
const hr = (): number => Number(process.hrtime.bigint()) / 1e6;

type Class = 'confirmed' | 'census-sampled' | 'no-census-answer' | 'no-identity';

interface Judged {
  cand: Candidate;
  culled: boolean;
  culledInOrder: boolean;
  /** The census verdict for the candidate's object over every pass / the main pass alone, or no-identity when the key found no live object. */
  all: Class;
  main: Class;
  ambiguous: boolean;
}

function classOf(matched: number, v: 'invisible' | 'visible' | 'unknown', removable = v === 'invisible'): Class {
  if (matched === 0) return 'no-identity';
  if (removable) return 'confirmed';
  return v === 'visible' ? 'census-sampled' : 'no-census-answer';
}

function judge(cands: readonly Candidate[], culled: Uint8Array, inOrder: Uint8Array, live: LiveIndex): Judged[] {
  return cands.map((cand, i) => {
    const j = joinKey(live, cand.key);
    return { cand, culled: culled[i] === 1, culledInOrder: inOrder[i] === 1, all: classOf(j.matched, j.all, j.removable), main: classOf(j.matched, j.main), ambiguous: j.ambiguous };
  });
}

interface Tally { candidates: number; matched: number; wouldCull: number; confirmed: number; confirmedMainOnly: number; censusSampled: number; censusSampledMainOnly: number; sampledExplainedByOrder: number; strictFalseCulls: number; noAnswer: number; noIdentity: number }
const emptyTally = (): Tally => ({ candidates: 0, matched: 0, wouldCull: 0, confirmed: 0, confirmedMainOnly: 0, censusSampled: 0, censusSampledMainOnly: 0, sampledExplainedByOrder: 0, strictFalseCulls: 0, noAnswer: 0, noIdentity: 0 });

function tallyBy(js: readonly Judged[], pick: (j: Judged) => string): Record<string, Tally> {
  const out: Record<string, Tally> = {};
  for (const j of js) {
    const t = (out[pick(j)] ??= emptyTally());
    t.candidates++;
    if (j.all !== 'no-identity') t.matched++;
    if (!j.culled) continue;
    t.wouldCull++;
    if (j.main === 'confirmed') t.confirmedMainOnly++;
    else if (j.main === 'census-sampled') t.censusSampledMainOnly++;
    if (j.all === 'confirmed') t.confirmed++;
    else if (j.all === 'census-sampled') { t.censusSampled++; if (j.culledInOrder) t.strictFalseCulls++; else t.sampledExplainedByOrder++; }
    else if (j.all === 'no-census-answer') t.noAnswer++;
    else t.noIdentity++;
  }
  return out;
}
const sumTally = (ts: Iterable<Tally>): Tally => { const o = emptyTally(); for (const t of ts) for (const k of Object.keys(o) as Array<keyof Tally>) o[k] += t[k]; return o; };

/** Objects whose every candidate draw is culled: only those can be hidden (setting visible = false removes all of an object's draws). */
function objectLevel(js: readonly Judged[]): { objects: number; removableObjects: number; drawsOfRemovableObjects: number } {
  const byObj = new Map<unknown, Judged[]>();
  for (const j of js) { const l = byObj.get(j.cand.draw.object); if (l) l.push(j); else byObj.set(j.cand.draw.object, [j]); }
  let removable = 0, draws = 0;
  for (const l of byObj.values()) if (l.every((j) => j.culled)) { removable++; draws += l.length; }
  return { objects: byObj.size, removableObjects: removable, drawsOfRemovableObjects: draws };
}

interface Timing { buildMs: number[]; testMs: number[]; }

function timeRuns(buf: OcclusionBuffer, vp: Float64Array, occ: OccluderSet, pun: PunchSet, cands: readonly Candidate[], runs: number, slices = 1): Timing {
  const out = new Uint8Array(cands.length);
  for (let i = 0; i < 5; i++) { buildBuffer(buf, vp, occ, pun); testCandidates(buf, vp, cands, out, slices); } // JIT warm-up
  const t: Timing = { buildMs: [], testMs: [] };
  for (let i = 0; i < runs; i++) {
    const t0 = hr();
    buildBuffer(buf, vp, occ, pun);
    const t1 = hr();
    testCandidates(buf, vp, cands, out, slices);
    const t2 = hr();
    t.buildMs.push(t1 - t0); t.testMs.push(t2 - t1);
  }
  return t;
}

interface ConfigResult {
  k: number; slices: number; depthBiasM: number;
  wouldCull: number; confirmed: number; confirmedMainOnly: number; censusSampled: number; censusSampledMainOnly: number; sampledExplainedByOrder: number; strictFalseCulls: number; noAnswer: number; noIdentity: number;
  drawOrderCulls: number;
}

function runConfig(draws: readonly FrameDraw[], occ: OccluderSet, pun: PunchSet, cands: readonly Candidate[], vp: Float64Array, live: LiveIndex, mirrored: boolean, k: number, slices: number, bias: number, over: Partial<RasterRules> = {}): { cfg: ConfigResult; judged: Judged[]; buf: OcclusionBuffer } {
  const rules: RasterRules = { ...DEFAULT_RULES, depthBiasM: bias, ...over };
  const buf = new OcclusionBuffer(CANVAS.width, CANVAS.height, k);
  buf.rules = rules; buf.mirrored = mirrored;
  buildBuffer(buf, vp, occ, pun);
  const culled = new Uint8Array(cands.length);
  testCandidates(buf, vp, cands, culled, slices);
  const inOrder = testInDrawOrder(buf, vp, draws, occ, pun, cands, slices);
  const judged = judge(cands, culled, inOrder, live);
  const t = sumTally(Object.values(tallyBy(judged, () => 'all')));
  return { cfg: { k, slices, depthBiasM: bias, wouldCull: t.wouldCull, confirmed: t.confirmed, confirmedMainOnly: t.confirmedMainOnly, censusSampled: t.censusSampled, censusSampledMainOnly: t.censusSampledMainOnly, sampledExplainedByOrder: t.sampledExplainedByOrder, strictFalseCulls: t.strictFalseCulls, noAnswer: t.noAnswer, noIdentity: t.noIdentity, drawOrderCulls: judged.filter((j) => j.culledInOrder).length }, judged, buf };
}

async function main(): Promise<number> {
  let args: Args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`[probe-occlusion] ${(e as Error).message}`); return 2; }
  let liveFile: { scenario: string; at: string; label: string | null; frames: number; buildId: string; record: CensusRecord };
  try { liveFile = JSON.parse(readFileSync(args.live, 'utf8')); } catch (e) { console.error(`[probe-occlusion] cannot read the live census ${args.live}: ${(e as Error).message}`); return 2; }
  if (liveFile.scenario !== args.scenario) console.error(`[probe-occlusion] WARNING the live census is for scenario ${liveFile.scenario}, the probe runs ${args.scenario}`);
  const removalSet = analyzeCensus(liveFile.record).removal;
  const live = indexLive(liveFile.record, removalSet.objects);

  const log = console.log.bind(console);
  console.log = () => {}; // the builders log
  let w;
  try { w = await buildScenarioWorld(args.scenario); } catch (e) { console.log = log; console.error(`[probe-occlusion] ${(e as Error).message}`); return 2; } finally { console.log = log; }
  try {
    const draws = captureMainPass(w);
    if (draws.length === 0) { console.error('[probe-occlusion] no main-pass draw'); return 3; }
    const cam = cameraOf(w);
    const { terrainHeightAt } = await import('./lib/draw-census/frame.js');
    const groundAtCamera = terrainHeightAt(w.world, cam.position.x, cam.position.z);
    if (!(cam.position.y > groundAtCamera)) { console.error(`[probe-occlusion] the camera (y ${cam.position.y}) is not above the terrain (${groundAtCamera}): the terrain occluder is only valid from above`); return 3; }
    const mirrored = cameraMirrored(cam);
    const vp = viewProjOf(cam);

    const tBake = hr();
    const doorGuids = doorGuidsFromFixture(w.fixtureObjects);
    const occ = buildOccluders(draws, doorGuids, w.world.sceneManager.scene);
    const pun = buildPunches(draws);
    const cands = buildCandidates(draws);
    const bakeMs = hr() - tBake;

    // ---- the spec'd configuration at k = 1 and k = 2
    const spec: Record<string, { result: ConfigResult; bySubsystem: Record<string, Tally>; object: ReturnType<typeof objectLevel>; build: { medianMs: number; p90Ms: number; minMs: number }; test: { medianMs: number; p90Ms: number; minMs: number }; occludersFilled: number; samplesCovered: number; samples: number }> = {};
    const judgedByK: Record<number, Judged[]> = {};
    for (const k of [1, 2]) {
      const r = runConfig(draws, occ, pun, cands, vp, live, mirrored, k, 1, 0);
      const buf = new OcclusionBuffer(CANVAS.width, CANVAS.height, k); buf.mirrored = mirrored;
      const t = timeRuns(buf, vp, occ, pun, cands, args.runs);
      buildBuffer(buf, vp, occ, pun);
      judgedByK[k] = r.judged;
      spec[`k${k}`] = {
        result: r.cfg, bySubsystem: tallyBy(r.judged, (j) => j.cand.draw.sub), object: objectLevel(r.judged),
        build: { medianMs: round(median(t.buildMs)), p90Ms: round(pct(t.buildMs, 0.9)), minMs: round(Math.min(...t.buildMs)) },
        test: { medianMs: round(median(t.testMs)), p90Ms: round(pct(t.testMs, 0.9)), minMs: round(Math.min(...t.testMs)) },
        occludersFilled: buf.trianglesFilled, samplesCovered: buf.coveredCount(), samples: buf.sw * buf.sh,
      };
    }

    // ---- where the build time goes (k = 1 and 2, median of the runs)
    const breakdown: Record<string, Record<string, number>> = {};
    for (const k of [1, 2]) {
      const buf = new OcclusionBuffer(CANVAS.width, CANVAS.height, k); buf.mirrored = mirrored;
      for (let i = 0; i < 5; i++) buildBufferPhased(buf, vp, occ, pun);
      const rows = Array.from({ length: args.runs }, () => buildBufferPhased(buf, vp, occ, pun));
      breakdown[`k${k}`] = { clearMs: round(median(rows.map((x) => x.clearMs))), terrainMs: round(median(rows.map((x) => x.terrainMs))), punchMs: round(median(rows.map((x) => x.punchMs))), shellDoorMs: round(median(rows.map((x) => x.shellDoorMs))) };
    }

    // ---- oracle sensitivity: deliberately UNSAFE rules. The strict false-cull count must rise for at least one of them, or a 0 above says nothing.
    const unsafe: Array<ConfigResult & { name: string }> = [];
    const unsafeRules: Array<[string, number, Partial<RasterRules>, number]> = [
      ['no margin, no pad', 0, { marginNdc: 0, padSamples: 0 }, 1], ['centre depth, no margin, no pad', 0, { marginNdc: 0, padSamples: 0, farthestDepth: false }, 1],
      ['depth bias 16 m', 16, {}, 1], ['depth bias 64 m', 64, {}, 1], ['depth bias 64 m, no pad', 64, { padSamples: 0, marginNdc: 0 }, 1],
    ];
    for (const [name, bias, over, k] of unsafeRules) unsafe.push({ name, ...runConfig(draws, occ, pun, cands, vp, live, mirrored, k, 1, bias, over).cfg });

    // ---- exploratory: no terrain occluder (shells and doors only), the cheapest buffer that still removes interiors
    const noTerrainOcc: OccluderSet = { ...occ, meshes: occ.meshes.filter((m) => m.role !== 'terrain') };
    const noTerrain: Record<string, { result: ConfigResult; buildMs: number; testMs: number; costMs: number; savingsMs: number; ratio: number }> = {};
    for (const k of [1, 2]) {
      const r = runConfig(draws, noTerrainOcc, pun, cands, vp, live, mirrored, k, 1, 0);
      const buf = new OcclusionBuffer(CANVAS.width, CANVAS.height, k); buf.mirrored = mirrored;
      const t = timeRuns(buf, vp, noTerrainOcc, pun, cands, args.runs);
      const b = median(t.buildMs), te = median(t.testMs);
      noTerrain[`k${k}`] = { result: r.cfg, buildMs: round(b), testMs: round(te), costMs: round(b + te), savingsMs: round((r.cfg.wouldCull * US_PER_DRAW) / 1000), ratio: round(((r.cfg.wouldCull * US_PER_DRAW) / 1000) / (b + te)) };
    }

    // ---- exploratory sweep (not the spec'd test): sliced boxes and a depth bias
    const sweep: ConfigResult[] = [];
    for (const k of [1, 2]) for (const slices of [1, 4]) for (const bias of [0, 0.5, 1, 2, 4]) sweep.push(runConfig(draws, occ, pun, cands, vp, live, mirrored, k, slices, bias).cfg);

    // ---- what the census says is there to remove
    const liveAddrInvisible: Record<string, number> = {};
    for (const r of removalSet.rows) if (r.removableAddressable > 0) liveAddrInvisible[r.subsystem] = r.removableAddressable;
    const candBySub: Record<string, number> = {};
    for (const c of cands) candBySub[c.draw.sub] = (candBySub[c.draw.sub] ?? 0) + 1;
    const subsOfDraws: Record<string, number> = {};
    for (const d of draws) subsOfDraws[d.sub + (d.kind === 'instanced' ? ':inst' : '')] = (subsOfDraws[d.sub + (d.kind === 'instanced' ? ':inst' : '')] ?? 0) + 1;

    // ---- false culls: literal (would-cull, an object the census saw with samples) and strict (also culled by the draw-order replay)
    const falseRows = (js: readonly Judged[]): Array<Record<string, unknown>> => js.filter((j) => j.culled && j.all === 'census-sampled').map((j) => ({
      subsystem: j.cand.draw.sub, path: j.cand.key.split('|')[1], seq: j.cand.draw.seq, culledInDrawOrderReplay: j.culledInOrder, ambiguousIdentity: j.ambiguous, mainPassOnly: j.main,
    }));
    const literalFalse = falseRows(judgedByK[1]);

    // ---- go / no-go
    const verdictFor = (key: string): Record<string, unknown> => {
      const s = spec[key];
      const costMs = s.build.medianMs + s.test.medianMs;
      const savingsAllMs = (s.result.wouldCull * US_PER_DRAW) / 1000;
      const savingsConfirmedMs = (s.result.confirmed * US_PER_DRAW) / 1000;
      const savingsObjectsMs = (s.object.drawsOfRemovableObjects * US_PER_DRAW) / 1000;
      return {
        costMs: round(costMs), wouldCullDraws: s.result.wouldCull, savingsMs: round(savingsAllMs), ratio: round(savingsAllMs / costMs, 3),
        confirmedDraws: s.result.confirmed, confirmedSavingsMs: round(savingsConfirmedMs), confirmedRatio: round(savingsConfirmedMs / costMs, 3),
        removableObjectDraws: s.object.drawsOfRemovableObjects, removableObjectSavingsMs: round(savingsObjectsMs), removableObjectRatio: round(savingsObjectsMs / costMs, 3),
        go: savingsAllMs >= GO_FACTOR * costMs,
      };
    };
    const addrZeroDraws = removalSet.total.removableAddressable;
    const result = {
      schema: 1, kind: 'occlusion-spike', at: new Date().toISOString(), label: args.label, scenario: args.scenario,
      pose: { player: { x: w.spot.x, z: w.spot.z, feetY: round(w.feetY) }, yaw: round(w.spot.yaw, 4), camera: cam.position.toArray().map((x) => round(x, 2)), groundAtCamera: round(groundAtCamera, 2), mirroredProjection: mirrored, canvas: CANVAS },
      live: { file: args.live, label: liveFile.label, at: liveFile.at, buildId: liveFile.buildId, frames: liveFile.frames },
      node: { cpu: cpus()[0]?.model ?? '?', node: process.version, runs: args.runs, bakeMs: round(bakeMs), serverObjectsReplayed: w.objectCount, drawsInMainPass: draws.length, drawsBySubsystem: subsOfDraws, candidatesBySubsystem: candBySub },
      occluders: { triangles: occ.triangles, meshes: occ.meshes.length, refused: occ.refused, doors: occ.doorGuids.length, punchTriangles: pun.triangles, punchMeshes: pun.meshes.length },
      candidates: cands.length,
      spec, verdict: { k1: verdictFor('k1'), k2: verdictFor('k2'), perDrawUs: US_PER_DRAW, goFactor: GO_FACTOR },
      upperBound: { liveAddressableInvisibleObjects: addrZeroDraws, liveAddressableInvisibleBySubsystem: liveAddrInvisible, savingsMsIfAllRemoved: round((addrZeroDraws * US_PER_DRAW) / 1000) },
      falseCulls: { literalAtK1: literalFalse.length, strictAtK1: spec.k1.result.strictFalseCulls, strictAtK2: spec.k2.result.strictFalseCulls, literalAtK2: judgedByK[2].filter((j) => j.culled && j.all === 'census-sampled').length, rowsAtK1: literalFalse },
      buildBreakdownMs: breakdown, oracleSensitivity: unsafe, noTerrainVariant: noTerrain,
      sweep,
    };
    if (args.write) {
      mkdirSync(args.outDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
      const jsonPath = join(args.outDir, `occlusion-spike-${stamp}.json`);
      writeFileSync(jsonPath, JSON.stringify(result, null, 2) + '\n');
      writeFileSync(jsonPath.replace(/\.json$/, '.md'), summary(result, jsonPath));
      log(`[probe-occlusion] wrote ${jsonPath}`);
    }
    log(summary(result, ''));
    return 0;
  } finally { w.dispose(); }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function summary(r: any, path: string): string {
  const L: string[] = [];
  const f = (n: number): string => String(n);
  L.push(`# Occlusion-culling feasibility spike: ${r.scenario}`, '');
  if (path) L.push(`Raw: ${path}`, '');
  L.push(`Pose: camera ${r.pose.camera.join(', ')} (ground at the camera ${r.pose.groundAtCamera}), mirrored projection ${r.pose.mirroredProjection}, canvas ${r.pose.canvas.width}x${r.pose.canvas.height}. Live census: ${r.live.label} (${r.live.frames} frames, build ${r.live.buildId}).`);
  L.push(`Node: ${r.node.cpu}, ${r.node.node}, median of ${r.node.runs} runs after 5 warm-ups. ${r.node.drawsInMainPass} main-pass draws, ${r.candidates} candidates, ${r.occluders.triangles.terrain} terrain + ${r.occluders.triangles.shell} shell + ${r.occluders.triangles.door} door occluder triangles (${r.occluders.doors} doors), ${r.occluders.punchTriangles} punch triangles.`, '');
  L.push('## Result at the spec\'d test (box = 8 corners, nearest 1/w, no depth bias)', '');
  L.push('| k | would-cull draws | in the census removal set (confirmed invisible) | census saw samples | of those, explained by draw order | STRICT false culls | no census answer | no identity in the live record | build ms (median / p90) | test ms (median / p90) |', '|---:|---:|---:|---:|---:|---:|---:|---:|---|---|');
  for (const k of ['k1', 'k2']) {
    const s = r.spec[k];
    L.push(`| ${k.slice(1)} | ${f(s.result.wouldCull)} | ${f(s.result.confirmed)} | ${f(s.result.censusSampled)} | ${f(s.result.sampledExplainedByOrder)} | ${f(s.result.strictFalseCulls)} | ${f(s.result.noAnswer)} | ${f(s.result.noIdentity)} | ${s.build.medianMs} / ${s.build.p90Ms} | ${s.test.medianMs} / ${s.test.p90Ms} |`);
  }
  L.push('', `Build breakdown, median ms (clear / terrain / punch erase / shells + doors): k=1 ${r.buildBreakdownMs.k1.clearMs} / ${r.buildBreakdownMs.k1.terrainMs} / ${r.buildBreakdownMs.k1.punchMs} / ${r.buildBreakdownMs.k1.shellDoorMs}; k=2 ${r.buildBreakdownMs.k2.clearMs} / ${r.buildBreakdownMs.k2.terrainMs} / ${r.buildBreakdownMs.k2.punchMs} / ${r.buildBreakdownMs.k2.shellDoorMs}.`);
  L.push('', '## Would-cull by subsystem (k = 1)', '', '| subsystem | candidates | with a live identity | would-cull | confirmed | census sampled | explained by order | strict false | no answer | no identity |', '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [sub, t] of Object.entries(r.spec.k1.bySubsystem as Record<string, Tally>)) L.push(`| ${sub} | ${t.candidates} | ${t.matched} | ${t.wouldCull} | ${t.confirmed} | ${t.censusSampled} | ${t.sampledExplainedByOrder} | ${t.strictFalseCulls} | ${t.noAnswer} | ${t.noIdentity} |`);
  L.push('', '## Go / no-go (would-cull draws x 5.6 us against 2x the measured cost)', '', '| k | cost ms | would-cull | saves ms | ratio | confirmed-only saves ms | confirmed ratio | whole-object draws | go |', '|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const k of ['k1', 'k2']) { const v = r.verdict[k]; L.push(`| ${k.slice(1)} | ${v.costMs} | ${v.wouldCullDraws} | ${v.savingsMs} | ${v.ratio} | ${v.confirmedSavingsMs} | ${v.confirmedRatio} | ${v.removableObjectDraws} | ${v.go ? 'GO' : 'NO-GO'} |`); }
  L.push('', `Upper bound: the census removal set (every draw of the object zero in every pass and frame, seen in 2+ frames) holds ${r.upperBound.liveAddressableInvisibleObjects} addressable objects; removing every one would save ${r.upperBound.savingsMsIfAllRemoved} ms.`);
  L.push('', `False culls (would-cull, the census saw samples on the object): literal ${r.falseCulls.literalAtK1} at k=1 (${r.falseCulls.literalAtK2} at k=2); strict (also culled when the buffer is replayed in the GPU's draw order) ${r.falseCulls.strictAtK1} at k=1, ${r.falseCulls.strictAtK2} at k=2.`, '');
  L.push('## Exploratory: shells and doors only (no terrain occluder)', '', '| k | would-cull | confirmed | strict false | build ms | test ms | cost ms | saves ms | ratio |', '|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const k of ['k1', 'k2']) { const v = r.noTerrainVariant[k]; L.push(`| ${k.slice(1)} | ${v.result.wouldCull} | ${v.result.confirmed} | ${v.result.strictFalseCulls} | ${v.buildMs} | ${v.testMs} | ${v.costMs} | ${v.savingsMs} | ${v.ratio} |`); }
  L.push('');
  L.push('## Oracle sensitivity (deliberately unsafe rules; the strict false-cull count must rise or a 0 above proves nothing)', '', '| rules | would-cull | confirmed | census sampled | STRICT false culls |', '|---|---:|---:|---:|---:|');
  for (const c of r.oracleSensitivity as Array<ConfigResult & { name: string }>) L.push(`| ${c.name} | ${c.wouldCull} | ${c.confirmed} | ${c.censusSampled} | ${c.strictFalseCulls} |`);
  L.push('', '## Exploratory sweep (not the spec\'d test)', '', '| k | slices | depth bias m | would-cull | confirmed | census sampled | strict false | no identity |', '|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const c of r.sweep as ConfigResult[]) L.push(`| ${c.k} | ${c.slices} | ${c.depthBiasM} | ${c.wouldCull} | ${c.confirmed} | ${c.censusSampled} | ${c.strictFalseCulls} | ${c.noIdentity} |`);
  L.push('');
  return L.join('\n');
}

if (process.argv[1] && /probe-occlusion\.ts$/.test(process.argv[1])) {
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(1); });
}
