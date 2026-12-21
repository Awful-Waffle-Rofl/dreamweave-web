/**
 * Chain tax (V0): what the acgl2 post chain costs on its own, before any effect stage draws a pixel of its own.
 *
 * At High today the colour grade is the only stage and it is INLINED into the scene programs, so the chain is off and the world draws on the canvas. The first real stage (a god-rays pass)
 * turns the chain on: an offscreen multisampled scene target and its resolve, an RGBA16F target (the grade declares hdr), a separate grade pass, the composite, and the resolved depth
 * texture when the stage needs depth. The arms below measure that fixed cost through the post chain's own diagnostics switch (`acgl2.knobs.post`, packages/acgl2/src/post/PostChain.ts):
 *
 *   none      the shipped frame: grade inline, chain off (arm A)
 *   target    chain on, no extra stage: offscreen RGBA16F target + resolve + separate grade pass + composite, no depth texture
 *   depth     `target` plus the resolved scene depth texture: the configuration a god-rays stage (needsDepth) pays before its own passes (arm B)
 *   identity  `target` plus one more fullscreen copy (the built-in identity stage)
 * The composite copy runs only when the last stage is not `direct` or a marker keeps the scene depth: the grade IS direct, so in a scene with no active markers the grade writes the canvas itself and the composite is skipped (one pass, not two). The tax measured here
 * therefore includes the composite only in scenes with markers; the arm proof's pass floor is one per stage.
 * The depth texture is sticky once made (PostChain.begin), so `target` and `identity` chunks that follow a `depth` chunk still carry it: only `none` and `depth` are clean arms, and the report counts the chunks that held one.
 *
 * Paired like tools/gfx-ab.ts cost mode: the arms alternate chunk by chunk in a balanced (Williams) order inside one job; each chunk is the game loop's own frame back to back in one synchronous
 * page task at frozen time, timed on the CPU, after `gl.finish` + a 1x1 read (total) and by one EXT_disjoint_timer_query_webgl2 TIME_ELAPSED query per frame (GPU).
 * The page proves what each arm ran: after every chunk it reads the chain's info (format, stages, depth texture, inline flag) and `assertArmConfig` throws if it is not the arm's configuration.
 */
import { ACGL2_ARM, armOrder, chunkTaskJs, mean, readGpuQueriesJs, sampleSd } from './acgl2-ab-lib.ts';
import { tCritical975 } from './gfx-ab-cost.ts';
import type { BuildPage } from './acgl2-verify-run.ts';

export type ChainArm = 'none' | 'target' | 'depth' | 'identity';
export const CHAIN_ARMS: readonly ChainArm[] = ['none', 'depth'];
const ALL_ARMS: readonly ChainArm[] = ['none', 'target', 'depth', 'identity'];

export function parseArms(list: string): ChainArm[] {
  const a = list.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = a.filter((x) => !(ALL_ARMS as readonly string[]).includes(x));
  if (bad.length || a[0] !== 'none' || a.length < 2) throw new Error(`--arms is a comma list starting with none, from ${ALL_ARMS.join(',')}; got '${list}'`);
  return a as ChainArm[];
}

/** What the page's post chain reported after a chunk (`out.post` of chunkTaskJs with gpuTimer). */
export interface PostReading {
  info: { active: boolean; format: 'rgba8' | 'rgba16f' | null; stages: string[]; depthTexture: boolean; samples: number | null; width: number; height: number; lastPasses: number; frames: number };
  gradeInline: boolean | null; knob: string | null;
  /** `info().frames` read before the chunk's first frame: the arm proof needs the chain to have drawn every frame of the chunk. */
  framesBefore?: number | null;
}

/** The configuration the arm must have produced (grade on at High). Returns the problem, or null when the chain ran what the arm names. */
export function armConfigProblem(arm: ChainArm, p: PostReading | null, gradeOn = true, frames?: number): string | null {
  if (!p) return 'the page reports no post chain';
  if (p.knob !== arm) return `the knob reads '${p.knob}', the arm is '${arm}'`;
  const i = p.info;
  if (arm === 'none') {
    // The real guard is gradeInline: the chain declined to run, so the world drew on the canvas. (info().format may still show a target that the idle release has not freed yet.)
    if (gradeOn && p.gradeInline !== true) return 'arm none must run the grade inline, but the chain says it did not';
    if (i.stages.length > 0) return `arm none must leave the chain off (stages ${i.stages.join(',')})`;
    return null;
  }
  if (p.gradeInline === true) return `arm ${arm} must run the grade as a separate stage, but it was inline`;
  if (gradeOn && !i.stages.includes('grade')) return `arm ${arm}: the grade stage did not run (stages ${i.stages.join(',') || '-'})`;
  if (i.format !== 'rgba16f') return `arm ${arm}: the scene target is ${i.format}, not rgba16f (the grade declares hdr)`;
  if (arm === 'identity' && !i.stages.includes('identity')) return 'arm identity: the identity stage did not run';
  if (arm === 'depth' && !i.depthTexture) return 'arm depth: no resolved depth texture';
  if (frames !== undefined) {
    // The chain must have drawn every warm and measured frame of the chunk: a knob that did not take, or a chain that fell back, shows here. The pass count is stages + the composite, EXCEPT that the composite is skipped when the last stage
    // is `direct` (the grade is) and no marker keeps the scene depth, so a grade-only chain in a scene with no active markers runs ONE pass. The floor is therefore one pass per stage.
    if (typeof p.framesBefore !== 'number') return `arm ${arm}: the page did not report the chain's frame count before the chunk`;
    const advanced = i.frames - p.framesBefore;
    if (advanced < frames) return `arm ${arm}: the chain drew ${advanced} frames of the chunk's ${frames}`;
    const floor = Math.max(1, i.stages.length);
    if (i.lastPasses < floor) return `arm ${arm}: the last chain frame ran ${i.lastPasses} fullscreen passes, expected at least ${floor} (one per stage; the composite is skipped after a direct last stage with no marker depth)`;
  }
  return null;
}

export type ChainCol = 'cpu' | 'total' | 'gpu';
export const CHAIN_COLS: readonly ChainCol[] = ['cpu', 'total', 'gpu'];

/** One chunk: the per-frame arrays. `gpu` is null when the GPU was disjoint during the chunk. */
export interface ChainRecord { rep: number; arm: ChainArm; cpu: number[]; total: number[]; gpu: number[] | null; /** The chain held a resolved depth texture in this chunk. It is STICKY: after a `depth` chunk, a `target` or `identity` chunk keeps it until a chunk with the chain off frees the set (120 idle frames), so only `none` and `depth` are clean arms. */ depthTex: boolean }

const med = (v: number[]): number => { const a = [...v].sort((x, y) => x - y); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
const p95 = (v: number[]): number => { const a = [...v].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.ceil(a.length * 0.95) - 1)]; };

/** The reps whose GPU reading is present in EVERY arm: the GPU statistics are taken over these only, so a rep a disjoint chunk spoiled in one arm does not skew the other. */
export function gpuPairedReps(records: readonly ChainRecord[], arms: readonly ChainArm[]): Set<number> {
  const reps = new Set(records.map((r) => r.rep));
  for (const rep of [...reps]) for (const a of arms) if (!records.some((r) => r.rep === rep && r.arm === a && r.gpu !== null)) { reps.delete(rep); break; }
  return reps;
}

/** GPU chunks discarded (disjoint, or a result that never landed) per arm. */
export function gpuDiscarded(records: readonly ChainRecord[], arms: readonly ChainArm[]): Record<string, { discarded: number; chunks: number }> {
  return Object.fromEntries(arms.map((a) => { const rs = records.filter((r) => r.arm === a); return [a, { discarded: rs.filter((r) => r.gpu === null).length, chunks: rs.length }]; }));
}

export interface ArmCol { chunks: number; frames: number; mean: number; median: number; p95: number; /** SD of the chunk means across reps */ sdChunkMeans: number }
export interface DeltaCol { reps: number; mean: number; half: number; sd: number }

function frames(r: ChainRecord, c: ChainCol): number[] | null { return c === 'gpu' ? r.gpu : r[c]; }

export function armCol(records: readonly ChainRecord[], arm: ChainArm, c: ChainCol, onlyReps?: ReadonlySet<number>): ArmCol | null {
  const rs = records.filter((r) => r.arm === arm && frames(r, c) !== null && (onlyReps === undefined || onlyReps.has(r.rep)));
  if (rs.length === 0) return null;
  const all = rs.flatMap((r) => frames(r, c)!);
  return { chunks: rs.length, frames: all.length, mean: mean(all), median: med(all), p95: p95(all), sdChunkMeans: sampleSd(rs.map((r) => mean(frames(r, c)!))) };
}

/** Paired per-rep change of the chunk MEANS, arm minus base, with its 95% half width (Student t). */
export function deltaCol(records: readonly ChainRecord[], arm: ChainArm, base: ChainArm, c: ChainCol | 'sync', onlyReps?: ReadonlySet<number>): DeltaCol | null {
  const val = (r: ChainRecord): number | null => (c === 'sync' ? mean(r.total) - mean(r.cpu) : frames(r, c) === null ? null : mean(frames(r, c)!));
  const by = (a: ChainArm): Map<number, number> => new Map(records.filter((r) => r.arm === a && val(r) !== null && (onlyReps === undefined || onlyReps.has(r.rep))).map((r) => [r.rep, val(r)!]));
  const A = by(base), B = by(arm);
  const d: number[] = [];
  for (const [rep, b] of B) { const a = A.get(rep); if (a !== undefined) d.push(b - a); }
  if (d.length < 2) return null;
  const sd = sampleSd(d);
  return { reps: d.length, mean: mean(d), sd, half: tCritical975(d.length - 1) * sd / Math.sqrt(d.length) };
}

export interface ChainOptions { arms: ChainArm[]; reps: number; chunk: number; warm: number; liveTime: boolean; /** Whether the grade effect is on in the run's preset; read from the page (`gfx.get().effects.grade`) when absent. */ gradeOn?: boolean }
export interface ChainSceneResult { scene: string; viewport: { w: number; h: number } | null; options: ChainOptions; records: ChainRecord[]; configs: Record<string, PostReading | null>; stopped: string | null }

/**
 * Run the paired arms at the page's current scene. Rep 0 is the warm rep (thrown away). Throws when an arm did not produce its configuration or the timer is missing.
 */
export async function runChainTax(page: BuildPage, scene: string, o: ChainOptions, deadline: number, now: () => number = Date.now, log: (s: string) => void = () => undefined): Promise<ChainSceneResult> {
  const records: ChainRecord[] = [];
  const configs: Record<string, PostReading | null> = {};
  let stopped: string | null = null;
  const gradeOn = o.gradeOn ?? (await page.evaluate('!!(window.__ac && window.__ac.gfx && window.__ac.gfx.get().effects.grade)')) === true;
  for (let rep = 0; rep <= o.reps && !stopped; rep++) {
    for (const arm of armOrder(rep, o.arms) as ChainArm[]) {
      if (now() >= deadline) { stopped = `wall-clock budget spent at ${scene} rep ${rep} ${arm}`; break; }
      if (page.front) await page.front();
      const r = await page.evaluate(chunkTaskJs(ACGL2_ARM, o.warm, o.chunk, { liveTime: o.liveTime, timedOnly: true, postKnob: arm, gpuTimer: true })) as { ok: boolean; why?: string; cpu: number[]; total: number[]; gpu?: number[] | null; post?: PostReading | null };
      if (!r.ok) throw new Error(`${scene} ${arm}: ${r.why ?? 'chunk failed'}`);
      if (r.cpu.length !== o.chunk || r.total.length !== o.chunk) throw new Error(`${scene} ${arm}: the chunk returned ${r.cpu.length} timings, expected ${o.chunk}`);
      const g = await page.evaluate(readGpuQueriesJs()) as { ok: boolean; why?: string; gpu: number[] | null; disjoint?: boolean; landed?: boolean };
      if (!g.ok) throw new Error(`${scene} ${arm}: ${g.why ?? 'no GPU timer read'}`);
      if (g.gpu && g.gpu.length !== o.chunk) throw new Error(`${scene} ${arm}: ${g.gpu.length} GPU timings, expected ${o.chunk}`);
      r.gpu = g.gpu;
      const bad = armConfigProblem(arm, r.post ?? null, gradeOn, o.warm + o.chunk);
      if (bad) throw new Error(`${scene} rep ${rep} ${arm}: ${bad}`);
      configs[arm] = r.post ?? null;
      if (rep > 0) records.push({ rep, arm, cpu: r.cpu, total: r.total, gpu: r.gpu ?? null, depthTex: !!(r.post && r.post.info.depthTexture) });
      await page.waitForTimeout(100);
    }
    if (rep > 0 && rep % 6 === 0) log(`[chain-tax] ${scene}: rep ${rep}/${o.reps}`);
  }
  return { scene, viewport: null, options: o, records, configs, stopped };
}

const f2 = (x: number): string => x.toFixed(2);

/** The report text of one scene: per arm per column mean / median / p95 / SD of chunk means, then each non-base arm minus the first arm, paired. */
export function formatChainScene(r: ChainSceneResult): string {
  const base = r.options.arms[0];
  const lines: string[] = [`${r.scene}${r.viewport ? ` ${r.viewport.w}x${r.viewport.h}` : ''}, ${r.options.reps} paired reps x ${r.options.chunk} frames, time=${r.options.liveTime ? 'live' : 'frozen'}${r.stopped ? `, STOPPED: ${r.stopped}` : ''}`];
  const pr = gpuPairedReps(r.records, r.options.arms);
  const disc = gpuDiscarded(r.records, r.options.arms);
  lines.push(`  GPU chunks discarded (disjoint or unlanded): ${r.options.arms.map((a) => `${a} ${disc[a].discarded}/${disc[a].chunks}`).join(', ')}; GPU statistics use the ${pr.size} reps present in every arm`);
  for (const a of r.options.arms) if (disc[a].chunks > 0 && disc[a].discarded / disc[a].chunks > 0.2) lines.push(`  !!! MORE THAN 20% OF THE ${a} GPU CHUNKS WERE DISCARDED (${disc[a].discarded}/${disc[a].chunks}): the GPU column is not trustworthy`);
  for (const c of CHAIN_COLS) {
    for (const arm of r.options.arms) {
      const a = armCol(r.records, arm, c, c === 'gpu' ? pr : undefined);
      lines.push(`  ${c.padEnd(5)} ${arm.padEnd(8)} ${a ? `mean ${f2(a.mean)} median ${f2(a.median)} p95 ${f2(a.p95)} ms, chunk-mean SD ${f2(a.sdChunkMeans)} (${a.chunks} chunks)` : 'unavailable'}`);
    }
    for (const arm of r.options.arms.slice(1)) {
      const d = deltaCol(r.records, arm, base, c, c === 'gpu' ? pr : undefined);
      lines.push(`  ${c.padEnd(5)} ${arm}-${base}: ${d ? `${d.mean >= 0 ? '+' : ''}${f2(d.mean)} +/- ${f2(d.half)} ms (95%, ${d.reps} reps, per-rep SD ${f2(d.sd)})` : 'unavailable'}`);
    }
  }
  for (const arm of r.options.arms.slice(1)) {
    const g = deltaCol(r.records, arm, base, 'gpu', pr), sy = deltaCol(r.records, arm, base, 'sync', pr);
    if (g && sy) lines.push(`  agreement ${arm}-${base}: GPU timer delta ${f2(g.mean)} ms vs (total - cpu) delta ${f2(sy.mean)} ms, gap ${f2(g.mean - sy.mean)} ms`);
  }
  const cfg = Object.entries(r.configs).map(([a, p]) => `${a}: ${p ? `${p.info.format ?? 'off'} stages[${p.info.stages.join(',')}] depthTex ${p.info.depthTexture} lastPasses ${p.info.lastPasses} samples ${p.info.samples ?? '-'} ${p.info.width}x${p.info.height} gradeInline ${p.gradeInline}` : 'none'}`);
  const dt = r.options.arms.map((a) => { const rs = r.records.filter((x) => x.arm === a); return `${a} ${rs.filter((x) => x.depthTex).length}/${rs.length}`; });
  lines.push(`  chunks holding a depth texture (sticky after a depth chunk): ${dt.join(', ')}`);
  lines.push(`  configs proven per chunk: ${cfg.join(' | ')}`);
  return lines.join('\n');
}
