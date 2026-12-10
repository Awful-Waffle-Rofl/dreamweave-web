/**
 * Draw census (tools/draw-census.ts): the pure parts. No DATs and no world: camera headings, the per-frame
 * matrix walk count, pass attribution, the one-frame draw measurement (DRAW_CENSUS_SRC itself, the page-side
 * census measure-perf runs), the result schema, the ratchet comparison and the live calibration comparison.
 * tests/verify-draw-census-lib.ts runs all of it against synthetic three.js scenes on the stub renderer.
 */
import * as THREE from 'three';
import { DRAW_CENSUS_SRC, CENSUS_CATEGORY_SRC, type DrawCensus } from './scene-census.js';
import { estimateRealGpu, headingBin, HEADING_BINS } from '../perf-ratchet-lib.js';

export const DRAW_CENSUS_SCHEMA = 3;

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
  /** Config rows the world is built with. Absent: the preset's own tier row (TIER_ROWS). */
  config?: CensusConfigRows;
}

/** The tier-row Config values that change what draws: the degrade prefs and the building detail pass. */
export interface CensusConfigRows {
  degradeDistance: number;
  adaptiveDegradeBias: number;
  adaptiveDegrade: boolean;
  buildingDetailTextures: boolean;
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
  /**
   * The per-frame matrix walk at this heading. Without server objects it is the same at every heading; with them
   * it is not (an env-cell object is hidden with its cell, and which cells draw depends on the heading).
   */
  matrixWalk: { visits: number; recomposes: number };
}

export interface RowResult {
  id: string;
  preset: CensusPreset;
  ldd: number;
  ratchet: boolean;
  /** Measured frames per heading for this row (after one warm-up); every count is the mean over them. */
  framesPerHeading: number;
  /** The Config rows the row was built with (the tier row, or a live recording's effective values). */
  config: CensusConfigRows;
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
  /** Which client dats the run read: a census over other dats is not comparable. */
  dats: { portal: DatIdentity; cell: DatIdentity };
  spot: { landblock: string; x: number; z: number; feetY: number };
  viewport: { width: number; height: number };
  degMul: number;
  timeOfDay: number;
  dayGroup: number;
  headingCount: number;
  /** --frames when given (every row), else null: each row uses defaultCensusFrames (rows[].framesPerHeading). */
  framesOverride: number | null;
  poses: 'rig' | 'recorded';
  /** The doorway flood's state the rows ran with (on by default; `--no-doorway-flood` is off): a result is comparable only with one of the same state, so a swapped baseline file is a setup mismatch. Absent in a result recorded before the field existed. */
  doorwayFlood?: 'on' | 'off';
  /** The terrain pools' frustum culling state the rows ran with (on by default since #315; `--no-terrain-cull` is off): the cull changes terrain draw counts (about 70 on heading 0), so a result is comparable only with one of the same state. Absent in a result recorded before the field existed, which compares as 'off' (those predate the default flip). */
  terrainCull?: 'on' | 'off';
  /** The terrain overlay texture-array merge state the rows ran with (on by default since the owner accepted its pixel residual; `--no-overlay-array` is off): the merge cuts the blendmerge / roadmerge draws, so a result is comparable only with one of the same state. Absent in a result recorded before the field existed, which compares as 'off' (those predate the merge). */
  overlayArray?: 'on' | 'off';
  /** The doorway planes stage's state the rows ran with (on by default since PR #312; `--no-doorway-planes` is off): the stage hides walls, furniture and parts the rectangle stage kept, so a result is comparable only with one of the same state. Absent in a result recorded before the field existed, which compares as 'off' (those predate the stage). */
  doorwayPlanes?: 'on' | 'off';
  /** The far-interior rule's state the rows ran with (on by default; `--no-far-interior` is off): the rule closes the doorway gates of buildings whose current degrade level has no doorway polygon, dropping their interior cells, furniture and punches, so a result is comparable only with one of the same state. Absent in a result recorded before the field existed, which compares as 'off' (those predate the rule). */
  farInterior?: 'on' | 'off';
  serverObjects: { modeled: boolean; fixture: string | null; count: number };
  notModeled: string[];
  calibration: { file: string; recordedAtCommit: string; since: string | null; ageCommits: number | null; preset: CensusPreset; ldd: number; warn: string | null } | null;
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
      out.set(`${p}/matrixWalk/visits`, h.matrixWalk.visits);
      for (const pass of h.passes) out.set(`${p}/pass/${pass.key}`, (out.get(`${p}/pass/${pass.key}`) ?? 0) + pass.draws);
    }
  }
  return out;
}

/** Size and a hash of the first DAT_HEAD_BYTES of one client dat file: enough to tell two dat sets apart. */
export interface DatIdentity { file: string; bytes: number; headSha256: string }
export const DAT_HEAD_BYTES = 1 << 20;

/**
 * Everything that must be equal for two results to be comparable leaf by leaf: the schema, the dats, the spot,
 * the pins, and each row's id, frame count and Config rows. Labels, timestamps, the commit and notModeled are not.
 */
export function censusSetup(r: CensusResult): string {
  return JSON.stringify(setupFields(r));
}

function setupFields(r: CensusResult): Record<string, unknown> {
  return {
    schema: r.schema, dats: r.dats, spot: r.spot, viewport: r.viewport, degMul: r.degMul, timeOfDay: r.timeOfDay,
    dayGroup: r.dayGroup, headingCount: r.headingCount, poses: r.poses, doorwayFlood: r.doorwayFlood ?? null, terrainCull: r.terrainCull ?? 'off', overlayArray: r.overlayArray ?? 'off', doorwayPlanes: r.doorwayPlanes ?? 'off', farInterior: r.farInterior ?? 'off', serverObjects: r.serverObjects,
    rows: r.rows.map((x) => ({ id: x.id, framesPerHeading: x.framesPerHeading, config: x.config })),
  };
}

/** The setup fields that differ, as `field: baseline -> current`. */
function setupDiff(a: CensusResult, b: CensusResult): string {
  const fa = setupFields(a), fb = setupFields(b);
  return Object.keys(fa).filter((k) => JSON.stringify(fa[k]) !== JSON.stringify(fb[k]))
    .map((k) => `${k}: ${JSON.stringify(fa[k])} -> ${JSON.stringify(fb[k])}`).join('; ');
}

/**
 * Exact comparison against a baseline. A leaf missing on one side counts as 0 there (a renamed bucket is a fall
 * of the old name and a rise of the new). Rows, headings or setup that differ are reported in `mismatch` and
 * make the comparison meaningless (the CLI treats them as a failure).
 */
export function compareCensus(baseline: CensusResult, current: CensusResult): RatchetResult {
  const mismatch: string[] = [];
  const a0 = censusSetup(baseline), b0 = censusSetup(current);
  if (a0 !== b0) mismatch.push(`setup differs: ${setupDiff(baseline, current)}`);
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
  // matrixWalk visits are a node COUNT, not CPU time (docs/performance-budgets.md "Perf testing standard")
  const unit = (path: string): string => (path.includes('/matrixWalk/') ? ' (nodes visited: a count, not time)' : '');
  for (const d of r.rises.slice(0, limit)) lines.push(`RISE  ${d.path}: ${d.baseline} -> ${d.current}${unit(d.path)}`);
  if (r.rises.length > limit) lines.push(`... ${r.rises.length - limit} more rises`);
  for (const d of r.falls.slice(0, limit)) lines.push(`FALL  ${d.path}: ${d.baseline} -> ${d.current}${unit(d.path)}`);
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

export interface CalibrationRow { heading: number; total: { live: number; census: number; ok: boolean }; buckets: Array<{ bucket: string; live: number; census: number; ok: boolean | null; allowed?: string }> }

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

/** Paths whose commits age a calibration (the census, its world wiring, and the renderer it mirrors). */
export const CALIBRATION_AGE_PATHS = ['packages/renderer', 'tools/lib/draw-census', 'tools/lib/draw-census-lib.ts', 'tools/draw-census.ts'];

/**
 * When a calibration record was taken, as an ISO time: `calibratedAt` (written by --calibrate since 2026-12-03),
 * else the live recording's `recordedAt`; null when neither parses.
 */
export function calibrationSince(rec: { calibratedAt?: string; recordedAt?: string }): string | null {
  for (const t of [rec.calibratedAt, rec.recordedAt]) {
    if (typeof t === 'string' && Number.isFinite(Date.parse(t))) return new Date(Date.parse(t)).toISOString();
  }
  return null;
}

/**
 * git arguments that count the commits on HEAD touching CALIBRATION_AGE_PATHS committed after `since`. Aged by
 * TIME, not by ancestry: the record's census commit is a PR-branch commit, and this repo squash-merges, so that
 * commit is never an ancestor of main (the first record, 3b6dbb9, was lost to #160's squash that way). The committer
 * date counts: a squash merge or a rebase stamps a fresh one, so it can only age a record sooner, never hide a
 * commit. History is near-linear here; `--since` stops walking a line at its first older commit, which on a
 * merge-heavy history could under-count.
 */
export function calibrationAgeGitArgs(since: string, paths: readonly string[] = CALIBRATION_AGE_PATHS): string[] {
  return ['rev-list', '--count', `--since=${since}`, 'HEAD', '--', ...paths];
}

/** The census run's calibration warning for an age (null age: the count could not be taken). */
export function calibrationAgeWarn(age: number | null, since: string | null): string | null {
  if (since === null) return 'calibration record has no readable calibratedAt / recordedAt time: recalibrate (tools/draw-census-live.ts, then --calibrate)';
  if (age === null) return `could not count commits since the calibration (${since}): git unavailable or not a repository`;
  if (age > CALIBRATION_STALE_COMMITS) return `calibration is ${age} renderer/census commits old (over ${CALIBRATION_STALE_COMMITS}): recalibrate (tools/draw-census-live.ts, then --calibrate)`;
  return null;
}

/** tools/draw-census-live.ts output schema. 2 added `config` (the page's effective Config rows) and `effective`. */
export const LIVE_RECORDING_SCHEMA = 2;

/** A live recording (tools/draw-census-live.ts output). */
export interface LiveRecording {
  schema: number;
  tool: 'draw-census-live';
  label: string;
  commit: string;
  recordedAt: string;
  spot: { landblock: string; x: number; z: number; feetY: number };
  preset: CensusPreset;
  ldd: number;
  degMul: number;
  timeOfDay: number;
  dayGroup: number;
  viewport: { width: number; height: number };
  frames: number;
  objectFixture: string | null;
  /**
   * The Config rows the page ran with, read back after the live tool applied the preset's tier row. The gfx
   * preset alone does not set them (only the Options tier buttons do, gfx/tierButtons.ts), so the tool applies
   * and reads them, and the replay builds its world with exactly these.
   */
  config: CensusConfigRows;
  /** What DegradeLod derived from them in the page (for the record: the replay re-derives these). */
  effective: { degradeDistanceShift: boolean; effectiveDegradeDistance: number; bias: number; degMul: number };
  headings: Array<{ heading: number; yaw: number; matrixWorld: number[]; projectionMatrix: number[]; draws: number; buckets: Record<string, number> }>;
}

/**
 * The census row a calibration replays: the recording's preset and draw distance, built with the Config rows the
 * live page actually ran (never the tier row the census would pick). Refuses a recording without them (schema 1
 * recordings ran the player's profile values, which were not recorded).
 */
export function calibrationRowSpec(live: LiveRecording): CensusRowSpec & { config: CensusConfigRows } {
  if (live.schema < LIVE_RECORDING_SCHEMA || !live.config) {
    throw new Error(`live recording schema ${live.schema} has no Config rows (degrade prefs, building detail): re-record it with tools/draw-census-live.ts`);
  }
  const c = live.config;
  return { id: `${live.preset}@ldd${live.ldd}-recorded`, preset: live.preset, ldd: live.ldd, ratchet: false,
    config: { degradeDistance: c.degradeDistance, adaptiveDegradeBias: c.adaptiveDegradeBias, adaptiveDegrade: c.adaptiveDegrade, buildingDetailTextures: c.buildingDetailTextures } };
}

/** A tier row's Config values (dreamweave/gfx/qualityTiers.ts TIER_ROWS[preset]). */
export function tierConfigRows(row: Record<string, unknown>): CensusConfigRows {
  return { degradeDistance: row.degradeDistance as number, adaptiveDegradeBias: row.adaptiveDegradeBias as number,
    adaptiveDegrade: row.adaptiveDegrade as boolean, buildingDetailTextures: row.buildingDetailTextures as boolean };
}

/**
 * Effects the preset lists that left no drawn evidence in the census world, from the gfx debug report
 * (GFX_DEBUG_TOOLS info()), as notModeled lines, with the effect's own reason. Checked: the water mirror
 * (rendered), the star veil (in the scene), the sky detail bakes (async, pending) and shadows (near cascade calls).
 * Effects not listed here are not checked.
 */
export function effectGaps(rowId: string, effects: readonly string[], info: Record<string, unknown>): string[] {
  const out: string[] = [];
  const o = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {});
  const has = (e: string): boolean => effects.includes(e);
  if (has('watermirror')) {
    const m = o(o(info.water).mirror);
    if (m.rendered !== true) out.push(`${rowId}: water mirror pass not drawn (gate: ${String(m.reason ?? 'no report')})`);
  }
  if (has('sky')) {
    const s = o(info.sky);
    if (s.inScene !== true) out.push(`${rowId}: star veil not drawn (sky state ${String(s.state ?? 'no report')}, gate ${String(s.lastReason ?? 'no report')})`);
  }
  if (has('skydetail')) {
    const d = o(info.skydetail);
    if (d.pending !== false) out.push(`${rowId}: sky detail bakes pending (async bakes never settle in Node): dome and disc detail not applied`);
  }
  if (has('shadows')) {
    const sh = o(info.shadows);
    if (!((o(sh.near).calls as number) > 0)) out.push(`${rowId}: shadows listed but the near cascade drew nothing`);
  }
  return out;
}

/**
 * A named calibration exception: one heading and bucket excused from the bucket tolerance, with the difference
 * seen when it was granted and why. Nothing else is loosened. Committed as
 * tests/fixtures/draw-census/calibration-allow-<spot>.json.
 */
export interface CalibrationAllow { heading: number; bucket: string; live: number; census: number; reason: string }

/** An allowed pair still fails when its difference grows past this multiple of the difference it was granted at. */
export const CALIBRATION_ALLOW_DRIFT = 2;

/** The largest gap an exception may be granted at: max(25% of its live value, 10 draws). */
export const CALIBRATION_ALLOW_MAX_GAP_FRACTION = 0.25;
export const CALIBRATION_ALLOW_MAX_GAP_ABS = 10;

/**
 * `errors` fail the calibration outright (an exception that is not admissible for this run); `notes` do not.
 */
export interface CalibrationAllowResult { rows: CalibrationRow[]; applied: CalibrationAllow[]; notes: string[]; errors: string[] }

/**
 * Apply the named exceptions to compared headings.
 *  - An entry granted at a gap over max(25% of its live value, 10 draws) is refused: an error (calibration fails).
 *  - The run's live value must equal the entry's within the bucket tolerance (max(10%, 5 draws)); a re-recorded
 *    live run that moved further must re-justify the exception: an error.
 *  - An admissible pair outside tolerance passes while |census - live| <= CALIBRATION_ALLOW_DRIFT x the granted gap
 *    (its bucket gets `allowed`) and fails past that (a note says it drifted).
 *  - A pair back inside tolerance passes as usual, with a note that the exception can be dropped; an entry naming
 *    a heading or bucket the run does not have gets a note.
 * Heading totals are never touched.
 */
export function applyCalibrationAllow(rows: readonly CalibrationRow[], allows: readonly CalibrationAllow[]): CalibrationAllowResult {
  const applied: CalibrationAllow[] = [];
  const notes: string[] = [];
  const errors: string[] = [];
  const out = rows.map((r) => ({ ...r, buckets: r.buckets.map((b) => ({ ...b })) }));
  for (const a of allows) {
    const id = `exception h${a.heading} ${a.bucket}`;
    const granted = Math.abs(a.census - a.live);
    const maxGap = Math.max(CALIBRATION_ALLOW_MAX_GAP_FRACTION * a.live, CALIBRATION_ALLOW_MAX_GAP_ABS);
    if (granted > maxGap) { errors.push(`${id} is granted at a gap of ${granted}, over max(25% of live ${a.live}, ${CALIBRATION_ALLOW_MAX_GAP_ABS}) = ${maxGap}: refused`); continue; }
    const row = out.find((r) => r.heading === a.heading);
    const b = row?.buckets.find((x) => x.bucket === a.bucket);
    if (!row || !b) { notes.push(`${id} matches nothing in this run: drop it`); continue; }
    const liveTol = Math.max(CALIBRATION_BUCKET_TOLERANCE * a.live, CALIBRATION_BUCKET_ABS);
    if (Math.abs(b.live - a.live) > liveTol) { errors.push(`${id} was granted at live ${a.live}, this run's live is ${b.live} (over ${liveTol}): re-justify it`); continue; }
    const now = Math.abs(b.census - b.live);
    if (b.ok !== false) { notes.push(`${id} is back in tolerance (live ${b.live}, census ${b.census}): it can be dropped`); continue; }
    if (now > CALIBRATION_ALLOW_DRIFT * granted) {
      notes.push(`${id} drifted: difference ${now} is over ${CALIBRATION_ALLOW_DRIFT} x the granted ${granted}; it fails`);
      continue;
    }
    b.allowed = a.reason;
    b.ok = true;
    applied.push(a);
  }
  return { rows: out, applied, notes, errors };
}

/** The calibration verdict with exceptions applied: every row passes and no exception was refused. */
export function calibrationPassesWithAllow(r: CalibrationAllowResult): boolean {
  return r.errors.length === 0 && calibrationPasses(r.rows);
}

/**
 * The calibration notes a census run prints: none recorded for the spot, or each row the record did not validate.
 */
export function calibrationNotes(cal: CensusResult['calibration'], rows: ReadonlyArray<Pick<RowResult, 'id' | 'preset' | 'ldd'>>): string[] {
  if (!cal) return ['no calibration recorded for this spot: estimated ms are uncalibrated and the mirrored wiring is unverified against a live page'];
  return rows.filter((r) => r.preset !== cal.preset || r.ldd !== cal.ldd)
    .map((r) => `${r.id} is not calibrated (the calibration validated ${cal.preset} at draw distance ${cal.ldd})`);
}
