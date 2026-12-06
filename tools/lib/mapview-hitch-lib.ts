/**
 * Pure parts of tools/mapview-hitch.ts (the Map View hitch probe): the page-side recorder script, rAF freeze maths, CPU-profile attribution
 * over the frozen frames, source-map fetching for a minified build, the cause tables and the printed summary. No browser, no network
 * (the map fetch takes an injected `fetchText`), so tests/verify-mapview-hitch-lib.ts runs all of it in Node.
 *
 * What the probe asks: Numpad Enter (action 0x3c Map View) calls CameraController.toggleMapMode, which (main.ts onMapModeChange) turns
 * SmartBox::DisableDegrades and SmartBox::DisableFogging on, and moves the camera 450 m back along a look-down offset. The owner sees the
 * picture freeze for 4-5 s the first time. This library turns one recording window into: the freeze (rAF gaps over `minMs`), what the
 * main thread ran inside those gaps (CPU-profile samples, inclusive and self, keyed `name file:line` through the build's source maps),
 * the frameStep phase split of the frozen frame, the shader programs and uploads that appeared in it, and a cold-versus-warm comparison.
 */
import type { RawSourceMap } from 'source-map-js';
import { CAUSES } from './hitch-causes-table.ts';
import { Symbolicator, type ProfileCallFrame } from './perf-profile-lib.ts';
import { chooseProfileClock, mapProfileSamples, type ProfileClock } from './perf-measure-lib.ts';

export const MAPVIEW_SCHEMA = 1;
/** Map View's action id and default key (KeybindDefaults.generated.ts:32). */
export const MAP_VIEW_ACTION = 0x3c;
export const MAP_VIEW_KEY = 'NumpadEnter';
/** A rAF gap at least this long is a freeze (the owner's "over 100 ms"). */
export const FREEZE_MIN_MS = 100;

// ---------------------------------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------------------------------

export interface CdpProfileNode { id: number; parent?: number; children?: number[]; callFrame: ProfileCallFrame & { url: string; lineNumber: number } }
/** What `Profiler.stop` returns (the CDP shape; timeDeltas are microseconds, timeDeltas[i] the gap before sample i). */
export interface CdpProfile { startTime: number; endTime: number; nodes: CdpProfileNode[]; samples: number[]; timeDeltas: number[] }
/** One rAF interval: `t` is the rAF timestamp that ENDED the gap (page clock, ms), `d` the gap before it. */
export interface RafFrame { t: number; d: number }
export interface Gap { startT: number; endT: number; durMs: number }
/** frameStep's phase split for one frame: `t` is when the NEXT frame began (the snapshot time), `ms` follows FRAME_PHASES. */
export interface PhaseRow { t: number; ms: number[] }
export interface ProgramLogRow { t: number; total: number; add: Array<{ id: number; name: string; key: string }> }
/** [t, textures, geometries, draw calls, triangles] per rAF (renderer.info; the counts are context, never cost). */
export type MemRow = [number, number, number, number, number];
export interface LoafEntry { start: number; dur: number; block: number; renderStart?: number; style?: number; scripts: Array<{ inv?: string; type?: string; fn?: string; url?: string; pos?: number; dur: number }> }
export interface TaskEntry { start: number; dur: number }

export interface FreezeSummary {
  minMs: number;
  /** rAF intervals inside the window. */
  frames: number;
  gaps: Gap[];
  /** The longest rAF interval in the window, over the threshold or not. */
  longestMs: number;
  /** The longest gap that reached the threshold (null when none did). */
  longestGap: Gap | null;
  /** Sum of the gaps' own lengths (the time the picture was held in freezes). */
  totalMsInGaps: number;
  /** Sum of (gap - minMs): the time over the threshold. */
  excessOverMinMs: number;
}

export interface FrameStats { n: number; medianMs: number; p95Ms: number; maxMs: number }

export interface Row { ms: number; fn: string }
export interface CauseRow { name: string; ms: number }

export interface GapReport {
  startT: number; endT: number; durMs: number;
  /** ms after the key press the gap began (null with no key). */
  startAfterKeyMs: number | null;
  /** frameStep's phase split of the frozen frame: the row with the largest total whose snapshot time falls in [startT, endT + 50]. INFERRED association. */
  phases: Record<string, number> | null;
  samplesMs: number;
  incl: Row[]; self: Row[]; causes: CauseRow[];
}

export interface ProgramSummary {
  /** Programs three.js created inside the window (new ids). */
  created: number;
  byName: Record<string, number>;
  /** Programs created inside a freeze gap, and how many of the window's creations that is. */
  createdInGaps: number;
  total: number | null;
}

export interface CaptureReport {
  name: string;
  /** Page clock (ms): the profile's first and last instants, and the key press. */
  t0: number; t1: number; keyAt: number | null;
  expectMapMode: boolean; mapModeAfter: boolean | null;
  freeze: FreezeSummary;
  /** rAF cadence before the key, and after the last freeze (the settled state of the view). */
  before: FrameStats; after: FrameStats;
  longTasks: { n: number; totalMs: number; worstMs: number };
  loaf: { n: number; worstMs: number; top: Array<{ dur: number; block: number; scripts: LoafEntry['scripts'] }> };
  programs: ProgramSummary;
  /** renderer.info.memory at the last rAF before the key and at the end of the window. */
  memory: { before: { textures: number; geometries: number } | null; after: { textures: number; geometries: number } | null };
  profile: { samples: number; clamped: number; mapping: string; sampledMs: number };
  /** Everything the profile ran inside the freeze gaps, summed. */
  inFreeze: { samplesMs: number; incl: Row[]; self: Row[]; byArea: Record<string, number>; causes: CauseRow[] };
  perGap: GapReport[];
}

// ---------------------------------------------------------------------------------------------------------------------
// Small maths
// ---------------------------------------------------------------------------------------------------------------------

export function percentile(a: readonly number[], p: number): number {
  if (a.length === 0) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}

export function frameStats(frames: readonly RafFrame[], from: number, to: number): FrameStats {
  const d = frames.filter((f) => f.t - f.d >= from && f.t <= to).map((f) => f.d);
  return { n: d.length, medianMs: round1(percentile(d, 0.5)), p95Ms: round1(percentile(d, 0.95)), maxMs: round1(d.length ? Math.max(...d) : 0) };
}

const round1 = (v: number): number => Math.round(v * 10) / 10;

/**
 * The freeze: every rAF interval of at least `minMs` that lies inside [from, to] (the gap started at or after `from`, its rAF came at or
 * before `to`). `longestMs` is the longest gap, `totalMsInGaps` the sum of the gaps, `excessOverMinMs` the sum of what is over the threshold.
 */
export function freezeSummary(frames: readonly RafFrame[], from: number, to: number, minMs = FREEZE_MIN_MS): FreezeSummary {
  const inside = frames.filter((f) => f.t - f.d >= from && f.t <= to);
  const gaps: Gap[] = inside.filter((f) => f.d >= minMs).map((f) => ({ startT: f.t - f.d, endT: f.t, durMs: f.d })).sort((a, b) => a.startT - b.startT);
  let longestGap: Gap | null = null;
  for (const g of gaps) if (!longestGap || g.durMs > longestGap.durMs) longestGap = g;
  return {
    minMs, frames: inside.length, gaps,
    longestMs: round1(inside.reduce((m, f) => Math.max(m, f.d), 0)), longestGap,
    totalMsInGaps: round1(gaps.reduce((s, g) => s + g.durMs, 0)),
    excessOverMinMs: round1(gaps.reduce((s, g) => s + (g.durMs - minMs), 0)),
  };
}

export interface Window { start: number; end: number }

/** Sorted, overlapping or touching windows merged. */
export function mergeWindows(ws: readonly Window[]): Window[] {
  const s = [...ws].sort((a, b) => a.start - b.start);
  const out: Window[] = [];
  for (const w of s) {
    const last = out[out.length - 1];
    if (last && w.start <= last.end) last.end = Math.max(last.end, w.end); else out.push({ ...w });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Profile keys and attribution
// ---------------------------------------------------------------------------------------------------------------------

/**
 * A symbolicated key (`name packages/renderer/src/models/DegradeLod.ts:826`, `name node_modules/three/src/renderers/WebGLRenderer.js:1`) in the
 * hitch-probe label shape the cause tables are written against (`name src/models/DegradeLod.ts:826`, `name deps/three/src/...`).
 */
export function normalizeKey(key: string): string {
  return key
    .replace(/ (?:\.\.\/)*(?:[^ ]*\/)?packages\/renderer\/src\//, ' src/')
    .replace(/ (?:\.\.\/)*(?:[^ ]*\/)?node_modules\/(?:\.vite\/deps\/)?/, ' deps/');
}

/**
 * The key a call frame gets in this tool: through the source maps for a bundled script (`/assets/`), else the hitch-probe label (`name src/x.ts:12`
 * for a dev-server script, the file's basename otherwise).
 */
export function callFrameKey(f: ProfileCallFrame, sym: Symbolicator | null): string {
  const url = f.url ?? '';
  if (sym && /\/assets\//.test(url)) return normalizeKey(sym.key(f));
  const name = f.functionName || '(anon)';
  const clean = url.replace(/\?.*$/, '');
  const m = /\/(src|deps)\/(.*)$/.exec(clean);
  const file = m ? `${m[1]}/${m[2]}` : clean.replace(/^.*\//, '');
  return `${name} ${file}:${(f.lineNumber ?? -1) + 1}`;
}

/** A coarse area for a normalized key: three.js, the game's folder, the browser's own work. */
export function areaOfKey(key: string): string {
  if (/^\(idle\)/.test(key)) return 'idle';
  if (/^\(garbage collector\)/.test(key)) return 'gc';
  if (/^\(program\)/.test(key)) return 'browser (program)';
  if (/ deps\/three\//.test(key)) return 'three.js';
  if (/ deps\//.test(key)) return 'other deps';
  const m = /^\S* src\/(?:([^/]+)\/)?[^/]+\.[jt]s:/.exec(key);
  if (m) return `game: ${m[1] ?? '(root)'}`;
  return 'other';
}

export interface Attribution { incl: Map<string, number>; self: Map<string, number>; byArea: Map<string, number>; totalMs: number }

/**
 * Inclusive and self ms by key over the profile samples whose page time falls inside any of `windows` (sorted, non-overlapping: mergeWindows).
 * A sample's duration is the gap to the NEXT sample (timeDeltas[i + 1]), the last one's `fallbackMs`. `(idle)` and `(root)` samples are dropped.
 */
export function attributeWindows(profile: CdpProfile, times: readonly number[], windows: readonly Window[], keyOf: (f: ProfileCallFrame) => string, fallbackMs = 0.5): Attribution {
  const incl = new Map<string, number>(); const self = new Map<string, number>(); const byArea = new Map<string, number>();
  const parent = new Map<number, number>();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const keyCache = new Map<number, string>();
  const label = (id: number): string => { let k = keyCache.get(id); if (k === undefined) { k = keyOf(byId.get(id)!.callFrame); keyCache.set(id, k); } return k; };
  let totalMs = 0; let w = 0;
  for (let i = 0; i < profile.samples.length; i++) {
    const t = times[i];
    while (w < windows.length && windows[w].end < t) w++;
    if (w >= windows.length) break;
    if (t < windows[w].start) continue;
    const leaf = profile.samples[i];
    const leafKey = label(leaf);
    if (/^\((idle|root)\)/.test(leafKey)) continue;
    const dt = (profile.timeDeltas[i + 1] ?? fallbackMs * 1000) / 1000;
    totalMs += dt;
    self.set(leafKey, (self.get(leafKey) ?? 0) + dt);
    // A native callee (`compileShader :0`, `texImage2D :0`: no script, line 0) counts toward the area of the nearest frame above it that has one.
    let a = areaOfKey(leafKey);
    if (/^[^(]\S* :0$/.test(leafKey)) for (let id = parent.get(leaf); id !== undefined; id = parent.get(id)) { const up = areaOfKey(label(id)); if (up !== 'other') { a = up; break; } }
    byArea.set(a, (byArea.get(a) ?? 0) + dt);
    const seen = new Set<string>();
    for (let id: number | undefined = leaf; id !== undefined; id = parent.get(id)) {
      const k = label(id);
      if (seen.has(k)) continue;
      seen.add(k);
      incl.set(k, (incl.get(k) ?? 0) + dt);
    }
  }
  return { incl, self, byArea, totalMs };
}

/** The `n` largest entries, `(root)` dropped, ms rounded. */
export function topRows(m: Map<string, number>, n: number): Row[] {
  return [...m.entries()].filter(([k]) => !/^\(root\)/.test(k)).sort((a, b) => b[1] - a[1]).slice(0, n).map(([fn, ms]) => ({ ms: Math.round(ms), fn }));
}

/**
 * Cases this probe adds to hitch-causes' table: the map-view suspects. Matched against normalized keys (a cause is the largest inclusive time of
 * any matching key, as in hitch-causes). File-based where three.js names a function by property assignment (WebGLProgram's getUniforms).
 */
export const MAPVIEW_CAUSES: Array<[string, RegExp]> = [
  ['three.js shader program lookup, build and link (WebGLProgram / WebGLPrograms / getProgram)', /^(getProgram|setProgram) deps\/three\/|^\S* deps\/three\/src\/renderers\/webgl\/WebGLPrograms?\.js:/],
  ['three.js texture upload (WebGLTextures)', /^\S* deps\/three\/src\/renderers\/webgl\/WebGLTextures\.js:/],
  ['three.js geometry / buffer upload (WebGLAttributes, WebGLGeometries, WebGLBindingStates)', /^\S* deps\/three\/src\/renderers\/webgl\/WebGL(Attributes|Geometries|BindingStates)\.js:/],
  ['three.js shadow map pass (WebGLShadowMap)', /^\S* deps\/three\/src\/renderers\/webgl\/WebGLShadowMap\.js:/],
  ['degrade chain: part level change builds meshes (DegradeLod.holderFor)', /^holderFor src\/models\/DegradeLod/],
  ['pooled instance LOD re-partition (SceneryInstancePool.updateLod / commit)', /^(updateLod|commit) src\/terrain\/SceneryInstancePool/],
  ['model / material build (ModelRenderer, SetupModelRenderer, MaterialFactory)', /^\S* src\/models\/(ModelRenderer|SetupModelRenderer|MaterialFactory)\.ts:/],
  ['sky (SkyboxRenderer.update)', /^update src\/effects\/SkyboxRenderer/],
  ['Enhanced graphics frame hooks (dreamweave/gfx)', /^\S* src\/dreamweave\/gfx\//],
];

export const ALL_CAUSES: Array<[string, RegExp]> = [...CAUSES, ...MAPVIEW_CAUSES];

/** Each cause's ms: the largest inclusive time of any key it matches (hitch-causes' rule), the ones with time first. */
export function causeRows(incl: Map<string, number>, causes: ReadonlyArray<[string, RegExp]> = ALL_CAUSES): CauseRow[] {
  const rows: CauseRow[] = [];
  for (const [name, re] of causes) {
    let ms = 0;
    for (const [k, v] of incl) if (re.test(k) && v > ms) ms = v;
    if (ms > 0) rows.push({ name, ms: Math.round(ms) });
  }
  return rows.sort((a, b) => b.ms - a.ms);
}

// ---------------------------------------------------------------------------------------------------------------------
// Source maps for a minified build
// ---------------------------------------------------------------------------------------------------------------------

export interface MapFetchResult { maps: Map<string, RawSourceMap>; missing: string[] }

/** The script URLs a profile ran: every bundled script (`/assets/*.js`), query and hash dropped. */
export function bundledScriptUrls(profile: Pick<CdpProfile, 'nodes'>): string[] {
  const out = new Set<string>();
  for (const n of profile.nodes) {
    const u = (n.callFrame.url ?? '').replace(/[?#].*$/, '');
    if (/\/assets\/.*\.m?js$/.test(u)) out.add(u);
  }
  return [...out].sort();
}

/**
 * `<script url>.map` for each URL through `fetchText` (null for any failure), kept only when it parses as a source map. The static server
 * answers an unknown path with index.html, so a missing map comes back as HTML: it must not parse, and must not count.
 */
export async function fetchScriptMaps(urls: Iterable<string>, fetchText: (url: string) => Promise<string | null>): Promise<MapFetchResult> {
  const maps = new Map<string, RawSourceMap>(); const missing: string[] = [];
  for (const u of urls) {
    let raw: RawSourceMap | null = null;
    try {
      const text = await fetchText(`${u}.map`);
      if (text) { const j = JSON.parse(text) as RawSourceMap; if (j && typeof j.mappings === 'string' && Array.isArray(j.sources)) raw = j; }
    } catch { raw = null; }
    if (raw) maps.set(u, raw); else missing.push(u);
  }
  return { maps, missing };
}

/** A Symbolicator over fetched maps (looked up by script URL, query and hash ignored). */
export function symbolicatorFor(maps: ReadonlyMap<string, RawSourceMap>): Symbolicator {
  return new Symbolicator((url) => maps.get(url.replace(/[?#].*$/, '')) ?? null);
}

// ---------------------------------------------------------------------------------------------------------------------
// One recording window
// ---------------------------------------------------------------------------------------------------------------------

export interface CaptureInput {
  name: string;
  t0: number; t1: number; keyAt: number | null;
  expectMapMode: boolean; mapModeAfter: boolean | null;
  frames: readonly RafFrame[];
  phaseRows: readonly PhaseRow[];
  phaseNames: readonly string[];
  programLog: readonly ProgramLogRow[];
  mem: readonly MemRow[];
  loaf: readonly LoafEntry[];
  longTasks: readonly TaskEntry[];
  profile: CdpProfile;
  /** Page clock of the profile's NavigationStart offset: see chooseProfileClock. */
  clock: ProfileClock;
  sym: Symbolicator | null;
  minMs?: number;
  top?: number;
}

const inWin = (t: number, a: number, b: number): boolean => t >= a && t <= b;

export function analyzeCapture(c: CaptureInput): CaptureReport {
  const minMs = c.minMs ?? FREEZE_MIN_MS; const top = c.top ?? 25;
  const freeze = freezeSummary(c.frames, c.t0, c.t1, minMs);
  const keyAt = c.keyAt;
  const lastGapEnd = freeze.gaps.length ? freeze.gaps[freeze.gaps.length - 1].endT : keyAt ?? c.t0;
  const before = frameStats(c.frames, c.t0, keyAt ?? c.t0);
  const after = frameStats(c.frames, lastGapEnd + 500, c.t1);
  const { times, clamped } = mapProfileSamples(c.profile, c.clock);
  const keyOf = (f: ProfileCallFrame): string => callFrameKey(f, c.sym);
  const sampledMs = (c.profile.endTime - c.profile.startTime) / 1000;

  const perGap: GapReport[] = freeze.gaps.map((g) => {
    const a = attributeWindows(c.profile, times, [{ start: g.startT, end: g.endT }], keyOf);
    const rows = c.phaseRows.filter((r) => inWin(r.t, g.startT, g.endT + 50));
    let best: PhaseRow | null = null; let bestSum = -1;
    for (const r of rows) { const s = r.ms.reduce((x, y) => x + y, 0); if (s > bestSum) { bestSum = s; best = r; } }
    const phases = best ? Object.fromEntries(c.phaseNames.map((n, i) => [n, round1(best!.ms[i] ?? 0)]).filter(([, v]) => (v as number) >= 0.05)) : null;
    return {
      startT: round1(g.startT), endT: round1(g.endT), durMs: round1(g.durMs), startAfterKeyMs: keyAt === null ? null : round1(g.startT - keyAt),
      phases: phases as Record<string, number> | null,
      samplesMs: Math.round(a.totalMs), incl: topRows(a.incl, top), self: topRows(a.self, top), causes: causeRows(a.incl),
    };
  });
  const all = attributeWindows(c.profile, times, mergeWindows(freeze.gaps.map((g) => ({ start: g.startT, end: g.endT }))), keyOf);

  const created = c.programLog.filter((p) => inWin(p.t, c.t0, c.t1));
  const byName: Record<string, number> = {};
  let n = 0; let inGaps = 0;
  for (const p of created) for (const a of p.add) {
    n++; byName[a.name] = (byName[a.name] ?? 0) + 1;
    if (freeze.gaps.some((g) => inWin(p.t, g.startT, g.endT + 50))) inGaps++;
  }
  const lastTotal = created.length ? created[created.length - 1].total : null;

  const memAt = (t: number, side: 'le' | 'last'): { textures: number; geometries: number } | null => {
    let pick: MemRow | null = null;
    for (const m of c.mem) { if (side === 'le' ? m[0] <= t && m[0] >= c.t0 : m[0] <= t) pick = m; }
    return pick ? { textures: pick[1], geometries: pick[2] } : null;
  };

  const lt = c.longTasks.filter((e) => inWin(e.start, c.t0, c.t1));
  const loaf = c.loaf.filter((e) => inWin(e.start, c.t0, c.t1)).sort((a, b) => b.dur - a.dur);
  return {
    name: c.name, t0: round1(c.t0), t1: round1(c.t1), keyAt: keyAt === null ? null : round1(keyAt),
    expectMapMode: c.expectMapMode, mapModeAfter: c.mapModeAfter,
    freeze, before, after,
    longTasks: { n: lt.length, totalMs: Math.round(lt.reduce((s, e) => s + e.dur, 0)), worstMs: Math.round(Math.max(0, ...lt.map((e) => e.dur))) },
    loaf: { n: loaf.length, worstMs: Math.round(loaf[0]?.dur ?? 0), top: loaf.slice(0, 5).map((e) => ({ dur: Math.round(e.dur), block: Math.round(e.block), scripts: e.scripts.slice(0, 8) })) },
    programs: { created: n, byName, createdInGaps: inGaps, total: lastTotal },
    memory: { before: memAt(keyAt ?? c.t0, 'le'), after: memAt(c.t1, 'last') },
    profile: { samples: c.profile.samples.length, clamped, mapping: c.clock.mapping, sampledMs: Math.round(sampledMs) },
    inFreeze: {
      samplesMs: Math.round(all.totalMs), incl: topRows(all.incl, top), self: topRows(all.self, top),
      byArea: Object.fromEntries([...all.byArea.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, Math.round(v)])),
      causes: causeRows(all.incl),
    },
    perGap,
  };
}

/** Everything `chooseProfileClock` needs, from the values the tool reads around Profiler.stop. */
export function profileClockFor(profile: Pick<CdpProfile, 'endTime'>, stopBefore: number, stopAfter: number, navStartSec: number | null): ProfileClock {
  return chooseProfileClock(profile, { before: stopBefore, after: stopAfter }, navStartSec);
}

// ---------------------------------------------------------------------------------------------------------------------
// Cold versus warm, and the printed summary
// ---------------------------------------------------------------------------------------------------------------------

export interface Comparison { coldLongestMs: number; warmLongestMs: number; coldTotalMs: number; warmTotalMs: number; coldPrograms: number; warmPrograms: number; ratio: number | null }

export function compareCaptures(cold: CaptureReport, warm: CaptureReport): Comparison {
  return {
    coldLongestMs: cold.freeze.longestMs, warmLongestMs: warm.freeze.longestMs,
    coldTotalMs: cold.freeze.totalMsInGaps, warmTotalMs: warm.freeze.totalMsInGaps,
    coldPrograms: cold.programs.created, warmPrograms: warm.programs.created,
    ratio: warm.freeze.longestMs > 0 ? round1(cold.freeze.longestMs / warm.freeze.longestMs) : null,
  };
}

const f1 = (v: number): string => v.toFixed(1);

export function formatCapture(r: CaptureReport, topN = 12): string[] {
  const L: string[] = [];
  L.push(`== ${r.name}: key at +${r.keyAt === null ? '?' : f1(r.keyAt - r.t0)} ms of a ${f1(r.t1 - r.t0)} ms window; map mode after: ${r.mapModeAfter} (expected ${r.expectMapMode})`);
  L.push(`   freeze: longest rAF gap ${f1(r.freeze.longestMs)} ms; ${r.freeze.gaps.length} gap(s) over ${r.freeze.minMs} ms totalling ${f1(r.freeze.totalMsInGaps)} ms (${f1(r.freeze.excessOverMinMs)} ms over the threshold); ${r.freeze.frames} rAF intervals`);
  L.push(`   cadence before the key: median ${r.before.medianMs} / p95 ${r.before.p95Ms} / max ${r.before.maxMs} ms (${r.before.n}); after the freeze: median ${r.after.medianMs} / p95 ${r.after.p95Ms} / max ${r.after.maxMs} ms (${r.after.n})`);
  L.push(`   long tasks ${r.longTasks.n} (${r.longTasks.totalMs} ms, worst ${r.longTasks.worstMs}); long animation frames ${r.loaf.n} (worst ${r.loaf.worstMs} ms)`);
  const pn = Object.entries(r.programs.byName).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} x${v}`).join(', ');
  L.push(`   shader programs created in the window: ${r.programs.created} (${r.programs.createdInGaps} in a freeze frame); ${pn || 'none'}; program total ${r.programs.total ?? '?'}`);
  const m0 = r.memory.before, m1 = r.memory.after;
  L.push(`   renderer.info.memory textures ${m0?.textures ?? '?'} -> ${m1?.textures ?? '?'}, geometries ${m0?.geometries ?? '?'} -> ${m1?.geometries ?? '?'}`);
  L.push(`   profile: ${r.profile.samples} samples over ${r.profile.sampledMs} ms (${r.profile.mapping} clock, ${r.profile.clamped} clamped); ${r.inFreeze.samplesMs} ms of it inside the freeze gaps`);
  if (r.inFreeze.samplesMs > 0) {
    L.push(`   by area inside the freeze: ${Object.entries(r.inFreeze.byArea).slice(0, 7).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    L.push('   causes (inclusive ms inside the freeze):');
    for (const c of r.inFreeze.causes.slice(0, topN)) L.push(`     ${String(c.ms).padStart(6)} ms  ${c.name}`);
    L.push('   top inclusive:'); for (const x of r.inFreeze.incl.slice(0, topN)) L.push(`     ${String(x.ms).padStart(6)} ms  ${x.fn}`);
    L.push('   top self:'); for (const x of r.inFreeze.self.slice(0, topN)) L.push(`     ${String(x.ms).padStart(6)} ms  ${x.fn}`);
  }
  for (const g of r.perGap.slice(0, 3)) {
    L.push(`   gap ${f1(g.durMs)} ms at +${g.startAfterKeyMs === null ? '?' : f1(g.startAfterKeyMs)} ms after the key; frameStep phases ${g.phases ? JSON.stringify(g.phases) : 'unavailable (no ?diag=1?)'}`);
  }
  return L;
}

export function formatComparison(cold: CaptureReport, warm: CaptureReport): string[] {
  const c = compareCaptures(cold, warm);
  return [
    `== cold ${cold.name} vs warm ${warm.name}`,
    `   longest rAF gap: cold ${f1(c.coldLongestMs)} ms, warm ${f1(c.warmLongestMs)} ms${c.ratio === null ? '' : ` (cold is ${c.ratio}x warm)`}`,
    `   time in gaps over ${cold.freeze.minMs} ms: cold ${f1(c.coldTotalMs)} ms, warm ${f1(c.warmTotalMs)} ms`,
    `   shader programs created: cold ${c.coldPrograms}, warm ${c.warmPrograms}`,
  ];
}

// ---------------------------------------------------------------------------------------------------------------------
// Page-side scripts (strings for page.evaluate)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Installs the recorder on `window.__mv` (idempotent; returns 'installed' / 'already'): every rAF interval, every keydown (capture phase, with the
 * event's own timestamp, so the toggle is timed where the page saw it), every Long Animation Frame and long task, one row each time the renderer's
 * program list grows (the new programs' ids, names and cache keys), renderer.info.memory and draw counts per rAF, and frameStep's phase split per
 * frame (FramePhaseTimer.begin is wrapped to snapshot the frame that just ended). Needs `window.__ac`; the phase split needs `?diag=1`.
 */
export function installRecorderJs(phaseCount: number): string {
  return `(() => {
    if (window.__mv) return 'already';
    const mv = window.__mv = { frames: [], phaseRows: [], programLog: [], mem: [], loaf: [], lt: [], keys: [], notes: [], restore: [] };
    const obs = (type, fn) => { try { new PerformanceObserver((l) => { for (const e of l.getEntries()) fn(e); }).observe({ type, buffered: false }); } catch (e) { mv.notes.push(type + ': ' + e); } };
    obs('long-animation-frame', (e) => mv.loaf.push({ start: e.startTime, dur: e.duration, block: e.blockingDuration, renderStart: e.renderStart, style: e.styleAndLayoutStart,
      scripts: (e.scripts || []).map((s) => ({ inv: s.invoker, type: s.invokerType, fn: s.sourceFunctionName, url: (s.sourceURL || '').replace(/\\?.*$/, ''), pos: s.sourceCharPosition, dur: s.duration })) }));
    obs('longtask', (e) => mv.lt.push({ start: e.startTime, dur: e.duration }));
    document.addEventListener('keydown', (e) => { mv.keys.push({ t: performance.now(), eventT: e.timeStamp, code: e.code, key: e.key, trusted: e.isTrusted }); }, true);
    const ac = () => window.__ac;
    const fp = ac() && ac().framePhases;
    if (fp && typeof fp.begin === 'function' && fp.enabled !== false) {
      const orig = fp.begin; const had = Object.prototype.hasOwnProperty.call(fp, 'begin'); let started = false;
      fp.begin = function () {
        if (started) mv.phaseRows.push({ t: performance.now(), ms: Array.from(fp.frameMs).slice(0, ${phaseCount}) }); else started = true;
        return orig.apply(this, arguments);
      };
      mv.restore.push(() => { if (had) fp.begin = orig; else delete fp.begin; });
    } else mv.notes.push('framePhases unavailable (no ?diag=1, or no debug globals)');
    let last = -1, lastN = -1; const known = new Set();
    const trunc = (s) => (s && s.length > 400 ? s.slice(0, 400) + '...' : s);
    requestAnimationFrame(function tick(t) {
      if (window.__mv !== mv) return;
      if (last >= 0) mv.frames.push({ t, d: t - last });
      last = t;
      try {
        const a = ac(); const r = a && a.sceneManager && a.sceneManager.renderer;
        if (r) {
          const ps = r.info.programs || [];
          if (ps.length !== lastN) {
            lastN = ps.length; const add = [];
            for (const p of ps) if (!known.has(p.id)) { known.add(p.id); add.push({ id: p.id, name: p.name, key: trunc(p.cacheKey) }); }
            mv.programLog.push({ t, total: ps.length, add });
          }
          const m = r.info.memory; const rd = r.info.render;
          mv.mem.push([t, m.textures, m.geometries, rd.calls, rd.triangles]);
        }
      } catch (e) { mv.notes.push('tick: ' + e); }
      requestAnimationFrame(tick);
    });
    return 'installed';
  })()`;
}

/** The recording so far, as one plain object. */
export const READ_RECORDER_JS = `(() => { const m = window.__mv; if (!m) return null; return { frames: m.frames, phaseRows: m.phaseRows, programLog: m.programLog, mem: m.mem, loaf: m.loaf, lt: m.lt, keys: m.keys, notes: m.notes }; })()`;
export const NOW_JS = 'performance.now()';

/** Stops the recorder (its rAF loop ends) and puts back what it wrapped. */
export const UNINSTALL_RECORDER_JS = `(() => { const m = window.__mv; if (!m) return false; for (const f of m.restore.splice(0).reverse()) { try { f(); } catch (e) {} } delete window.__mv; return true; })()`;

/** Map View state, read from the live page: the camera mode, the fog, the degrade switch and the camera's place. */
export const READ_MAPVIEW_STATE_JS = `(() => { const a = window.__ac; if (!a) return null; const sm = a.sceneManager; const cc = a.cameraController;
  return { mapMode: cc ? cc.isInMapMode : null, lookingDown: cc ? cc.isLookingDown : null, fogOn: sm ? !!sm.scene.fog : null, fogSystemDisabled: sm ? sm.isFogSystemDisabled : null,
    degradeDisabled: a.degradeLod ? a.degradeLod.disabled : null, cameraY: sm && sm.camera ? sm.camera.position.y : null, far: sm && sm.camera ? sm.camera.far : null,
    activeElement: document.activeElement ? document.activeElement.tagName : null,
    programs: sm && sm.renderer && sm.renderer.info.programs ? sm.renderer.info.programs.length : null,
    memory: sm && sm.renderer ? { textures: sm.renderer.info.memory.textures, geometries: sm.renderer.info.memory.geometries } : null }; })()`;

export type HoldVariant = 'none' | 'fog' | 'degrade' | 'both';
export const HOLD_VARIANTS: readonly HoldVariant[] = ['none', 'fog', 'degrade', 'both'];

/**
 * A/B knobs: hold one of the two things Map View's onMapModeChange turns on, so the toggle moves the camera only. `fog` makes
 * SceneManager.setFogSystemDisabled a no-op (scene.fog stays set, so three.js keeps the same program keys); `degrade` pins
 * DegradeLod.disabled to false. A run that holds the right one must not freeze. Both are put back by releaseHoldJs.
 */
export function holdJs(v: HoldVariant): string {
  const fog = v === 'fog' || v === 'both'; const degrade = v === 'degrade' || v === 'both';
  return `(() => { const a = window.__ac; if (!a) return false;
    if (${fog}) a.sceneManager.setFogSystemDisabled = () => {};
    if (${degrade}) Object.defineProperty(a.degradeLod, 'disabled', { get: () => false, set: () => {}, configurable: true });
    return true; })()`;
}
export const RELEASE_HOLD_JS = `(() => { const a = window.__ac; if (!a) return false;
  delete a.sceneManager.setFogSystemDisabled;
  Object.defineProperty(a.degradeLod, 'disabled', { value: false, writable: true, configurable: true, enumerable: true });
  return true; })()`;

/** Turns map mode off through the controller (the way out when a run ended with it on). */
export const MAP_MODE_OFF_JS = `(() => { const cc = window.__ac && window.__ac.cameraController; if (!cc) return false; if (cc.isInMapMode) cc.setMapMode(false); return !cc.isInMapMode; })()`;
/** The action path (no key): CameraController.toggleMapMode, what ActionDispatch's ACT.MapView calls. */
export const TOGGLE_MAP_MODE_JS = `(() => { const cc = window.__ac.cameraController; const t = performance.now(); cc.toggleMapMode(); return t; })()`;

// ---------------------------------------------------------------------------------------------------------------------
// Result file
// ---------------------------------------------------------------------------------------------------------------------

/** `20261206T031500Z` from a Date (the file name stamp). */
export function utcStamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

export function resultFileName(d: Date, label?: string): string {
  return `mapview-hitch-${utcStamp(d)}${label ? `-${label}` : ''}.json`;
}
