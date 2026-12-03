/**
 * Draw census (tools/draw-census.ts): the pure parts. No DATs and no world: camera headings, the per-frame
 * matrix walk count, pass attribution, the one-frame draw measurement (DRAW_CENSUS_SRC itself, the page-side
 * census measure-perf runs), the result schema, the ratchet comparison and the live calibration comparison.
 * tests/verify-draw-census-lib.ts runs all of it against synthetic three.js scenes on the stub renderer.
 */
import * as THREE from 'three';
import { DRAW_CENSUS_SRC, CENSUS_CATEGORY_SRC, type DrawCensus } from './scene-census.js';
import { estimateRealGpu, headingBin, HEADING_BINS } from '../perf-ratchet-lib.js';

export const DRAW_CENSUS_SCHEMA = 2;

/** Presets in run order (dreamweave/gfx/contract.ts GFX_PRESET_ORDER). */
export const CENSUS_PRESETS = ['classic', 'low', 'medium', 'high'] as const;
export type CensusPreset = typeof CENSUS_PRESETS[number];

/** The fixed-draw-distance ratchet row's default Landscape Draw Distance (retail default 8). */
export const RATCHET_LDD = 8;

/** One row of the census: a preset at one draw distance. */
export interface CensusRowSpec {
  id: string;
  preset: CensusPreset;
  ldd: number;
  /** True for the fixed-LDD classic row (the stable ratchet row); false for a tier's own draw distance. */
  ratchet: boolean;
}

/**
 * The rows for a preset selection: each preset at its tier's own draw distance (TIER_ROWS), then the
 * classic preset at the fixed ratchet LDD (orchestrator decision: tier rows PLUS one fixed LDD-8 classic row).
 */
export function censusRows(presets: readonly CensusPreset[], tierLdd: (p: CensusPreset) => number, ratchetLdd = RATCHET_LDD): CensusRowSpec[] {
  const rows: CensusRowSpec[] = presets.map((p) => ({ id: `${p}@ldd${tierLdd(p)}`, preset: p, ldd: tierLdd(p), ratchet: false }));
  if (presets.includes('classic')) rows.push({ id: `classic@ldd${ratchetLdd}`, preset: 'classic', ldd: ratchetLdd, ratchet: true });
  return rows;
}

/** Heading k of n as a player yaw (radians, renderer sense: forward = (-sin, 0, -cos)). k = 0 is measure-perf's idle yaw 0. */
export function headingYaw(k: number, n: number): number {
  return (k * 2 * Math.PI) / n;
}

/**
 * The perf ratchet's 30-degree sector of a heading's yaw (perf-ratchet-lib headingBin), recorded so live and census
 * rows line up. Census headings sit exactly on sector starts, where k * 2pi / 12 can land a hair below the boundary
 * in floating point (headings 2, 4, 7 and 8 do); the 1e-9 rad nudge files each heading in the sector it opens.
 */
export function headingSector(yaw: number): number {
  return headingBin(yaw + 1e-9);
}
export { HEADING_BINS };

/**
 * Nodes the per-frame matrix walk visits, with the hidden-subtree skip's semantics
 * (scene/HiddenSubtreeMatrixSkip.ts): the scene, every node of a visible top-level child's subtree (or of one
 * whose class overrides updateMatrixWorld), and only the child itself for a hidden one. `recomposes` counts
 * the visited nodes that re-compose their local matrix (matrixAutoUpdate on).
 */
export function matrixWalkVisits(scene: THREE.Object3D): { visits: number; recomposes: number } {
  const base = THREE.Object3D.prototype.updateMatrixWorld;
  let visits = 1, recomposes = scene.matrixAutoUpdate ? 1 : 0;
  const all = (o: THREE.Object3D): void => {
    visits++;
    if (o.matrixAutoUpdate) recomposes++;
    for (const c of o.children) all(c);
  };
  for (const child of scene.children) {
    if (child.visible || child.updateMatrixWorld !== base) all(child);
    else { visits++; if (child.matrixAutoUpdate) recomposes++; }
  }
  return { visits, recomposes };
}

/** A pass: one entry into the renderer (render(root, camera) or a shadow-map render) and the draws inside it. */
export interface PassCount { key: string; draws: number }

/**
 * Attribute every renderBufferDirect call to the pass that issued it. Wraps renderer.render and
 * renderer.shadowMap.render (three's own shadow pass, and gfx/shadows/pass.ts drawCascade, call it); a draw is
 * charged to the innermost active entry. Keys are deterministic: `render:<root>><target>` or
 * `shadow:<scene root>`, where <root> is the root's name or type and <target> is `screen` or the render target's
 * size. Repeated identical keys in one frame are summed. `take()` returns the frame's passes in first-seen order.
 */
export function createPassAttribution(renderer: THREE.WebGLRenderer): { take(): PassCount[]; takeBuckets(): Record<string, number>; uninstall(): void } {
  const stack: string[] = [];
  const order: string[] = [];
  const counts = new Map<string, number>();
  const buckets = new Map<string, number>();
  const catOf = new WeakMap<object, string>();
  const charge = (key: string, object: THREE.Object3D): void => {
    if (!counts.has(key)) { counts.set(key, 0); order.push(key); }
    counts.set(key, counts.get(key)! + 1);
    let c = catOf.get(object);
    if (c === undefined) { c = censusCategory(object); catOf.set(object, c); }
    buckets.set(c, (buckets.get(c) ?? 0) + 1);
  };
  const r = renderer as unknown as Record<string, unknown> & THREE.WebGLRenderer;
  const ownRender = Object.prototype.hasOwnProperty.call(r, 'render');
  const ownRBD = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect');
  const sm = renderer.shadowMap as unknown as Record<string, unknown> & { render: (...a: unknown[]) => void };
  const ownShadow = Object.prototype.hasOwnProperty.call(sm, 'render');
  const origRender = renderer.render;
  const origRBD = renderer.renderBufferDirect;
  const origShadow = sm.render;
  const label = (o: THREE.Object3D | null | undefined): string => (o ? (o.name || o.type) : '?');
  const target = (): string => {
    const t = renderer.getRenderTarget();
    return t ? `rt${t.width}x${t.height}` : 'screen';
  };
  r.render = function (scene: THREE.Object3D, camera: THREE.Camera) {
    stack.push(`render:${label(scene)}>${target()}`);
    try { return origRender.call(this, scene, camera); } finally { stack.pop(); }
  };
  sm.render = function (this: unknown, ...a: unknown[]) {
    stack.push(`shadow:${label(a[1] as THREE.Object3D)}`);
    try { return origShadow.apply(this, a); } finally { stack.pop(); }
  };
  r.renderBufferDirect = function (this: unknown, ...a: unknown[]) {
    charge(stack.length ? stack[stack.length - 1] : 'outside', a[4] as THREE.Object3D);
    return (origRBD as (...x: unknown[]) => unknown).apply(this, a);
  } as THREE.WebGLRenderer['renderBufferDirect'];
  return {
    take(): PassCount[] {
      const out = order.map((key) => ({ key, draws: counts.get(key)! }));
      order.length = 0; counts.clear();
      return out;
    },
    /** The frame's draws by census bucket (CENSUS_CATEGORY_SRC), as integer counts; clears them. */
    takeBuckets(): Record<string, number> {
      const out = Object.fromEntries(buckets);
      buckets.clear();
      return out;
    },
    uninstall(): void {
      if (ownRender) r.render = origRender; else delete (r as Record<string, unknown>).render;
      if (ownRBD) r.renderBufferDirect = origRBD; else delete (r as Record<string, unknown>).renderBufferDirect;
      if (ownShadow) sm.render = origShadow; else delete (sm as Record<string, unknown>).render;
    },
  };
}

const drawCensus = new Function(`return (${DRAW_CENSUS_SRC})`)() as
  (r: THREE.WebGLRenderer, frames: number, next: () => Promise<void>) => Promise<DrawCensus>;
/** CENSUS_CATEGORY_SRC as a function: the bucket a drawn object falls in. */
export const censusCategory = new Function(`return (${CENSUS_CATEGORY_SRC})`)() as (o: THREE.Object3D) => string;

export interface FrameCensus {
  /** Mean draws per measured frame (exact: frames is a power of two). */
  draws: number;
  /** Mean draws per measured frame by census bucket (CENSUS_CATEGORY_SRC), keys sorted, exact. */
  buckets: Record<string, number>;
  /** DRAW_CENSUS_SRC byBlend (0.1-rounded means). */
  blend: Record<string, number>;
  passes: PassCount[];
  distinctMaterials: number;
  distinctGeometries: number;
}

function sortedKeys(o: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
}

/** Allowed measured-frame counts: powers of two, so every per-frame mean is an exact binary fraction. */
export const CENSUS_FRAME_COUNTS = [1, 2, 4, 8, 16] as const;
/**
 * Default measured frames per heading for a preset. Enhanced presets run work on a cadence (the far shadow
 * cascade every SH_FAR_EVERY = 4 frames), so a single frame sees it or not depending on its phase; a 4-frame
 * window sees each phase once. Classic has no cadenced pass (checked: classic at --frames 4 equals --frames 1).
 */
export function defaultCensusFrames(preset: CensusPreset): number {
  return preset === 'classic' ? 1 : 4;
}

/**
 * Measure a frame: `frame()` runs the whole frame (pre-draw steps and the draw). One warm-up call, then `frames`
 * measured calls. Draws, buckets and passes are counted as integers per frame and reported as the MEAN per
 * measured frame, unrounded: `frames` must be a power of two (CENSUS_FRAME_COUNTS), so every mean is k / frames
 * exactly, bucket means sum exactly to the total mean, and the ratchet compares exact values. DRAW_CENSUS_SRC
 * (the source measure-perf evaluates in the page) runs alongside as a cross-check: its 0.1-rounded total and
 * buckets must equal ours rounded the same way, or this throws.
 */
export async function measureFrame(renderer: THREE.WebGLRenderer, frame: () => void, frames = 1): Promise<FrameCensus> {
  if (!(CENSUS_FRAME_COUNTS as readonly number[]).includes(frames)) throw new Error(`frames must be one of ${CENSUS_FRAME_COUNTS.join(', ')}, got ${frames}`);
  const passes = createPassAttribution(renderer);
  const acc = new Map<string, number>();
  const order: string[] = [];
  const bucketSum = new Map<string, number>();
  let n = 0;
  try {
    const dc = await drawCensus(renderer, frames, async () => {
      passes.take(); passes.takeBuckets();
      frame();
      const taken = passes.take();
      const tb = passes.takeBuckets();
      if (n++ === 0) return;
      for (const p of taken) {
        if (!acc.has(p.key)) { acc.set(p.key, 0); order.push(p.key); }
        acc.set(p.key, acc.get(p.key)! + p.draws);
      }
      for (const [k, v] of Object.entries(tb)) bucketSum.set(k, (bucketSum.get(k) ?? 0) + v);
    });
    if (n !== frames + 1) throw new Error(`measured ${n - 1} frames, expected ${frames}`);
    const raw = order.reduce((x, k) => x + acc.get(k)!, 0);
    const round1 = (x: number): number => Math.round(x * 10) / 10;
    const mean = (x: number): number => x / frames;
    const buckets = Object.fromEntries([...bucketSum.keys()].sort().map((k) => [k, mean(bucketSum.get(k)!)]));
    if (round1(mean(raw)) !== dc.drawsPerFrame) throw new Error(`census total ${mean(raw)} != DRAW_CENSUS_SRC ${dc.drawsPerFrame}`);
    const dcb = sortedKeys(dc.byCategory);
    const ours = Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, round1(v)]));
    if (JSON.stringify(ours) !== JSON.stringify(dcb)) throw new Error(`census buckets ${JSON.stringify(ours)} != DRAW_CENSUS_SRC ${JSON.stringify(dcb)}`);
    return {
      draws: mean(raw), buckets, blend: sortedKeys(dc.byBlend),
      passes: order.map((key) => ({ key, draws: mean(acc.get(key)!) })),
      distinctMaterials: dc.distinctMaterials, distinctGeometries: dc.distinctGeometries,
    };
  } finally {
    passes.uninstall();
  }
}

// ---- determinism ----

/**
 * A virtual clock for `performance.now`. The shipped code budgets work by wall time (the horizon ring's 2 ms
 * sector budget, the water field, the streamer's load budget), so a real clock makes two runs build different
 * amounts per frame. This clock moves only by `advance(ms)` (the census calls it once per frame with the frame's
 * dt) and by `perCallMs` on every read, so a budget loop still ends (after budget / perCallMs reads) and the same
 * sequence of reads always sees the same times.
 */
export interface VirtualClock { now(): number; advance(ms: number): void; install(): void; uninstall(): void; readonly reads: number }

export function createVirtualClock(perCallMs = 0.001, start = 1000): VirtualClock {
  let t = start, reads = 0;
  let saved: PropertyDescriptor | undefined;
  let installed = false;
  const clock: VirtualClock = {
    now(): number { reads++; t += perCallMs; return t; },
    advance(ms: number): void { t += ms; },
    install(): void {
      if (installed) return;
      saved = Object.getOwnPropertyDescriptor(globalThis.performance, 'now');
      Object.defineProperty(globalThis.performance, 'now', { configurable: true, writable: true, value: () => clock.now() });
      installed = true;
    },
    uninstall(): void {
      if (!installed) return;
      if (saved) Object.defineProperty(globalThis.performance, 'now', saved);
      else delete (globalThis.performance as unknown as Record<string, unknown>).now;
      installed = false;
    },
    get reads() { return reads; },
  };
  return clock;
}

// ---- result schema ----

export interface HeadingResult extends FrameCensus {
  heading: number;
  yaw: number;
  sector: number;
  matrixWalk: { visits: number; recomposes: number };
}

export interface RowResult {
  id: string;
  preset: CensusPreset;
  ldd: number;
  ratchet: boolean;
  /** Measured frames per heading for this row (after one warm-up); every count is the mean over them. */
  framesPerHeading: number;
  /** Effects in force for the preset (GfxSettings presetEffects), sorted. */
  effects: string[];
  headings: HeadingResult[];
  totals: { meanDraws: number; maxDraws: number; minDraws: number; meanPasses: number };
  /** estimateRealGpu on meanDraws. The 8.5 us/draw constant predates instancing: uncalibrated until recalibrated. */
  estimate: { frameMs: number; fps: number; calibration: 'uncalibrated' };
}

export interface CensusResult {
  schema: number;
  tool: 'draw-census';
  /** Excluded from determinism and comparison. */
  label: string;
  /** Excluded from determinism and comparison. */
  generatedAt: string;
  commit: string;
  spot: { landblock: string; x: number; z: number; feetY: number };
  viewport: { width: number; height: number };
  degMul: number;
  timeOfDay: number;
  dayGroup: number;
  headingCount: number;
  /** --frames when given (every row), else null: each row uses defaultCensusFrames (rows[].framesPerHeading). */
  framesOverride: number | null;
  poses: 'rig' | 'recorded';
  serverObjects: { modeled: boolean; fixture: string | null; count: number };
  notModeled: string[];
  calibration: { file: string; recordedAtCommit: string; ageCommits: number | null; warn: string | null } | null;
  rows: RowResult[];
}

export function rowTotals(h: readonly HeadingResult[]): RowResult['totals'] {
  const d = h.map((x) => x.draws);
  const mean = (xs: number[]): number => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : 0);
  return { meanDraws: mean(d), maxDraws: d.length ? Math.max(...d) : 0, minDraws: d.length ? Math.min(...d) : 0, meanPasses: mean(h.map((x) => x.passes.length)) };
}

export function rowEstimate(meanDraws: number): RowResult['estimate'] {
  const e = estimateRealGpu(meanDraws);
  return { frameMs: e.frameMs, fps: e.fps, calibration: 'uncalibrated' };
}

/** The JSON with the fields that may differ between two runs of one commit blanked (the determinism contract). */
export function determinismView(r: CensusResult): CensusResult {
  return { ...r, label: '', generatedAt: '' };
}

// ---- ratchet ----

export interface RatchetDiff { path: string; baseline: number; current: number }
export interface RatchetResult { verdict: 'same' | 'rise' | 'fall' | 'mixed'; rises: RatchetDiff[]; falls: RatchetDiff[]; mismatch: string[] }

/** Every compared number of a result, by path: per row, per heading, total draws, each bucket, each pass and the matrix walk. */
export function ratchetLeaves(r: Pick<CensusResult, 'rows'>): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of r.rows) {
    for (const h of row.headings) {
      const p = `${row.id}/h${h.heading}`;
      out.set(`${p}/draws`, h.draws);
      for (const [k, v] of Object.entries(h.buckets)) out.set(`${p}/bucket/${k}`, v);
      for (const pass of h.passes) out.set(`${p}/pass/${pass.key}`, (out.get(`${p}/pass/${pass.key}`) ?? 0) + pass.draws);
      out.set(`${p}/matrixWalk/visits`, h.matrixWalk.visits);
    }
  }
  return out;
}

/**
 * Exact comparison against a baseline. A leaf missing on one side counts as 0 there (a renamed bucket is a fall
 * of the old name and a rise of the new). Rows, headings or setup that differ are reported in `mismatch` and
 * make the comparison meaningless (the CLI treats them as a failure).
 */
export function compareCensus(baseline: CensusResult, current: CensusResult): RatchetResult {
  const mismatch: string[] = [];
  const setup = (r: CensusResult) => JSON.stringify({ spot: r.spot, viewport: r.viewport, degMul: r.degMul, timeOfDay: r.timeOfDay,
    dayGroup: r.dayGroup, headingCount: r.headingCount, poses: r.poses, serverObjects: r.serverObjects, rows: r.rows.map((x) => `${x.id} x${x.framesPerHeading}`) });
  if (setup(baseline) !== setup(current)) mismatch.push(`setup differs: baseline ${setup(baseline)} vs current ${setup(current)}`);
  const a = ratchetLeaves(baseline), b = ratchetLeaves(current);
  const rises: RatchetDiff[] = [], falls: RatchetDiff[] = [];
  for (const path of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(path) ?? 0, y = b.get(path) ?? 0;
    if (y > x) rises.push({ path, baseline: x, current: y });
    else if (y < x) falls.push({ path, baseline: x, current: y });
  }
  const verdict = rises.length && falls.length ? 'mixed' : rises.length ? 'rise' : falls.length ? 'fall' : 'same';
  return { verdict, rises, falls, mismatch };
}

/** --check exit code: 3 on any rise or setup mismatch, else 0 (a fall is reported, not failed). */
export function checkExitCode(r: RatchetResult): number {
  return r.rises.length || r.mismatch.length ? 3 : 0;
}

export function formatRatchet(r: RatchetResult, limit = 40): string {
  const lines: string[] = [];
  for (const m of r.mismatch) lines.push(`MISMATCH ${m}`);
  for (const d of r.rises.slice(0, limit)) lines.push(`RISE  ${d.path}: ${d.baseline} -> ${d.current}`);
  if (r.rises.length > limit) lines.push(`... ${r.rises.length - limit} more rises`);
  for (const d of r.falls.slice(0, limit)) lines.push(`FALL  ${d.path}: ${d.baseline} -> ${d.current}`);
  if (r.falls.length > limit) lines.push(`... ${r.falls.length - limit} more falls`);
  return lines.join('\n');
}

// ---- calibration ----

/**
 * Buckets the calibration ignores (orchestrator decision: particles, nametags and markers excluded by name),
 * plus what only a live page draws: the player's own figure and wielded items, and the gfx water sky probe is
 * kept. Matched against the census category (CENSUS_CATEGORY_SRC output).
 */
export const CALIBRATION_EXCLUDE = /^(particles?_|particle_gfx|static_script_|scenery_script_|quest|patrol|player_|wielded_|Route|vtank|ub\b)|marker|nametag/i;

export const CALIBRATION_TOTAL_TOLERANCE = 0.05;
export const CALIBRATION_BUCKET_MIN = 20;
export const CALIBRATION_BUCKET_TOLERANCE = 0.10;
export const CALIBRATION_BUCKET_ABS = 5;

export interface CalibrationRow { heading: number; total: { live: number; census: number; ok: boolean }; buckets: Array<{ bucket: string; live: number; census: number; ok: boolean | null }> }

/** Sum the buckets not excluded. */
export function includedTotal(buckets: Record<string, number>): number {
  let n = 0;
  for (const [k, v] of Object.entries(buckets)) if (!CALIBRATION_EXCLUDE.test(k)) n += v;
  return Math.round(n * 10) / 10;
}

/**
 * Compare one heading: total (excluded buckets removed) within 5%; each bucket with >= 20 draws on either side
 * within 10% or 5 draws, whichever is looser. Smaller buckets are listed with ok = null (not judged).
 */
export function compareCalibrationHeading(heading: number, live: Record<string, number>, census: Record<string, number>): CalibrationRow {
  const lt = includedTotal(live), ct = includedTotal(census);
  const totalOk = Math.abs(ct - lt) <= CALIBRATION_TOTAL_TOLERANCE * lt;
  const keys = [...new Set([...Object.keys(live), ...Object.keys(census)])].filter((k) => !CALIBRATION_EXCLUDE.test(k)).sort();
  const buckets = keys.map((bucket) => {
    const l = live[bucket] ?? 0, c = census[bucket] ?? 0;
    const judged = Math.max(l, c) >= CALIBRATION_BUCKET_MIN;
    const ok = judged ? Math.abs(c - l) <= Math.max(CALIBRATION_BUCKET_TOLERANCE * l, CALIBRATION_BUCKET_ABS) : null;
    return { bucket, live: l, census: c, ok };
  });
  return { heading, total: { live: lt, census: ct, ok: totalOk }, buckets };
}

/** The calibration verdict over every heading: passes when every total and every judged bucket is ok. */
export function calibrationPasses(rows: readonly CalibrationRow[]): boolean {
  return rows.every((r) => r.total.ok && r.buckets.every((b) => b.ok !== false));
}

/** Age warning threshold for the calibration (commits since it was recorded). */
export const CALIBRATION_STALE_COMMITS = 50;
