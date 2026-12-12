/**
 * Stored A/A noise floors for perf-ab (owner decision 2026-12-04: reuse the floor, never rebuild it inside a candidate run).
 *
 * A floor file lives at <floors dir>/<key>.json (default ~/perf-lab/floors). The key is machine fingerprint + scenario + settings
 * hash + sessionsPerArm. It holds the per-session `work` MEDIANS of base-vs-base sessions (the pool) and the floor derived from them. The
 * floor is the perf-stats noiseFloor over random disjoint splits of the pool into two arms of `sessionsPerArm` (perf-ablate-lib's floorOf:
 * one implementation of the split-and-floor rule), so a pool of 8 or more sessions gives the 20+ distinct A/A pairs perf-stats demands without
 * 40 sessions. A session median stored as a one-element series has the same median, so diffOfMedians sees exactly what it saw live.
 *
 * Age: a floor is FRESH for FLOOR_MAX_AGE_DAYS (14) from `startedAt`, the time its oldest pooled session was measured. Extending a fresh
 * pool keeps `startedAt` (adding sessions never makes old ones younger); a stale pool is rebuilt from scratch by `--aa`, never extended.
 *
 * Pixels: when the A sessions captured pixels, `pixelPairDiffs` holds the pairwise cross-session diff (percent of pixels) between those
 * captures and `pixelAaFloorPct` is their p99 (perf-stats percentile; a rare pixel verdict wants a high quantile, and the pool gives 45 pairs).
 * Fewer than DEFAULT_MIN_AA_PAIRS pairs means null: perf-ab then reports `not-comparable (no pixel floor)` up front unless run with --no-pixels.
 *
 * Regime: `impliedSpread` is the sample sd of the pool's session medians. A candidate run compares its own within-arm spread with it, and a run noisier than
 * the pool the floor came from judges against the floor scaled by that ratio (perf-ab-lib decideLook, RegimeMode 'scale').
 * Origin: `origin` is where the pooled sessions' page was served from (scheme, host, port); the browser's caches are per origin, so a run from another origin is
 * `not-comparable (origin changed)` and --aa rebuilds rather than extends. `sessionWallMs` is the median body wall of the pooled A/A sessions (`sessionWalls` holds them).
 * `refFingerprint` is the first pooled session's population: later A/A sessions must be comparable to it (perf-ab-lib runAa).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BUILD_ENV } from './build-cache.ts';
import { withDirLock } from './file-lock.ts';
import { floorOf } from './perf-ablate-lib.ts';
import type { Fingerprint } from './population.ts';
import { DEFAULT_MIN_AA_PAIRS, MIN_SESSIONS_PER_ARM, median, percentile, sampleSd, type NoiseFloor } from './perf-stats.ts';
import { scenarioTierRows, type PerfScenario } from './perf-scenario.ts';

export const FLOOR_SCHEMA = 1;
export const FLOOR_MAX_AGE_DAYS = 14;
export const DEFAULT_FLOORS_DIR = join(homedir(), 'perf-lab', 'floors');
/** Pool size `--aa` builds by default (owner decision 2026-12-04: 20, with the 2.0 / 1.0 multipliers of perf-ab-lib). For 3 sessions per arm that is C(20,3)*C(17,3)/2 distinct splits, far above the 20 perf-stats needs; 190 pairs for the pixel floor. */
export const DEFAULT_AA_POOL = 20;
const DAY_MS = 86_400_000;

export interface FloorKeyParts {
  /** machineFingerprint(): host + sorted real GPU names + driver versions + Edge version. */
  machine: string;
  scenario: string;
  settingsHash: string;
  /** buildEnvHash(): the harness build environment the bundles are built with (BUILD_ENV). */
  buildEnv: string;
  sessionsPerArm: number;
}

export interface FloorSession {
  /** Median of the session's per-frame work ms. */
  median: number;
  at: string;
  sha: string;
}

export interface FloorFile {
  schema: typeof FLOOR_SCHEMA;
  key: string;
  parts: FloorKeyParts;
  /** ISO time the oldest pooled session was measured: freshness counts from here. */
  startedAt: string;
  updatedAt: string;
  sessions: FloorSession[];
  /** The perf-stats noise floor over splits of `sessions`; null while the pool is too small for 20 distinct pairs. */
  floor: NoiseFloor | null;
  /** Sample sd of the pool's session medians (ms): the noise regime the floor came from. Null while the pool has under 2 sessions. */
  impliedSpread: number | null;
  /** The population of the first pooled session: later A/A sessions are held comparable to it. */
  refFingerprint: Fingerprint | null;
  /** The origin (scheme, host, port) the pooled sessions' page was served from: the browser's per-origin caches make timing depend on it. A run from another origin is not comparable. */
  origin: string | null;
  /** Median body wall ms (login, scenarios, captures; NOT the lock wait or the preflight) of the A/A sessions measured for this pool, and the walls it is the median of: a candidate run's first session-time estimate (perf-ab-lib runAb). */
  sessionWallMs: number | null;
  wallSessions: number;
  sessionWalls: number[];
  /** Pairwise A/A pixel diffs (percent of pixels) and their p95; null/empty when no pixels were captured or too few pairs. */
  pixelPairDiffs: number[];
  pixelAaFloorPct: number | null;
  /** The pool reached the size `--aa` was asked for (its --pool). A run cut short (budget, signal, kill) saves its partial pool with `false`: the floor value exists from about 7 sessions but is not trusted until the pool is full. Absent in older files: complete when the pool holds DEFAULT_AA_POOL sessions. */
  complete?: boolean;
}

export type FloorState = 'missing' | 'stale' | 'short' | 'fresh';
export interface FloorStatus { state: FloorState; ageDays: number | null; reason: string }

export interface MachineParts {
  host: string;
  /** Real GPU adapter names (any order: sorted here, virtual and remote adapters dropped by `realGpuNames`). */
  gpus: readonly string[];
  /** Video driver version(s) of the real adapters, any order. */
  drivers: readonly string[];
  /** The attached Edge's version string. Required for an Edge key (no `browser`, or `browser.name === 'edge'`); a Firefox key ignores it, so an Edge update does not touch Firefox floors. */
  edge?: string;
  /**
   * The browser the sessions run in, when it is NOT Edge. It enters the hash only for a non-Edge browser (`{name, version}` replaces `edge`), so every Edge floor on disk keeps its
   * key: the Edge body is byte-for-byte the one origin/main hashed before this field existed (tests/verify-perf-browser-flag.ts pins that with golden hashes).
   */
  browser?: { name: string; version: string };
}

const VIRTUAL_GPU_RE = /microsoft|remote|virtual|basic render|basic display|indirect display|parsec|vmware|vbox|citrix|rdp/i;

/** The adapter names that are real GPUs, sorted: a remote-desktop or virtual adapter coming and going must not change the machine key. */
export function realGpuNames(names: readonly string[]): string[] {
  return [...new Set(names.map((n) => n.trim()).filter((n) => n && !VIRTUAL_GPU_RE.test(n)))].sort();
}

/** Short stable id of the box: host, real GPUs (sorted), their driver versions (sorted) and the browser version (Edge's, or `browser`'s for any other browser). A driver or browser update gets a new floor. */
export function machineFingerprint(m: MachineParts): string {
  const common = { host: m.host, gpus: realGpuNames(m.gpus), drivers: [...new Set(m.drivers.map((d) => d.trim()).filter(Boolean))].sort() };
  let body: string;
  if (m.browser && m.browser.name !== 'edge') {
    if (!m.browser.version.trim()) throw new Error(`machineFingerprint: ${m.browser.name} has no version: a key without one would not change on a browser update`);
    body = JSON.stringify({ ...common, browser: { name: m.browser.name, version: m.browser.version.trim() } });
  } else {
    // The Edge body: exactly the keys and order origin/main hashed, with nothing added (a new key here would orphan every stored Edge floor).
    const edge = m.browser?.name === 'edge' ? m.browser.version : m.edge;
    if (edge === undefined) throw new Error('machineFingerprint: an Edge key needs the Edge version');
    body = JSON.stringify({ ...common, edge: edge.trim() });
  }
  return createHash('sha1').update(body).digest('hex').slice(0, 10);
}

/** The build environment part of the key: a different harness build (editions, diagnostics) is a different machine for timing purposes. */
export function buildEnvHash(env: Record<string, string> = BUILD_ENV): string {
  return createHash('sha1').update(JSON.stringify(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1)))).digest('hex').slice(0, 8);
}

/**
 * Hash of everything in a scenario that changes what a session costs: the tier rows its preset + overrides pin, its pins, its measure window and
 * its view (teleport, heading, pitch, boom, population mode). Provenance (`source`) and `notes` do not count. Key order does not matter.
 */
export function settingsHash(s: PerfScenario): string {
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canon(x)]));
    return v;
  };
  const body = canon({
    tier: scenarioTierRows(s), pins: s.pins, measure: s.measure, teleport: s.teleport, heading: s.heading, pitch: s.pitch, cameraDistance: s.cameraDistance,
    population: { mode: s.population.mode },
  });
  return createHash('sha1').update(JSON.stringify(body)).digest('hex').slice(0, 10);
}

export function floorKey(p: FloorKeyParts): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(p.scenario)) throw new Error(`floorKey: scenario '${p.scenario}' is not a plain name`);
  if (!Number.isInteger(p.sessionsPerArm) || p.sessionsPerArm < MIN_SESSIONS_PER_ARM) throw new Error(`floorKey: sessionsPerArm must be an integer >= ${MIN_SESSIONS_PER_ARM}, got ${p.sessionsPerArm}`);
  return `${p.machine}-${p.scenario}-${p.settingsHash}-${p.buildEnv}-n${p.sessionsPerArm}`;
}

/** True when the pool is full: the recorded `complete`, else (older files) whether it holds DEFAULT_AA_POOL sessions. */
export function floorComplete(f: FloorFile): boolean { return f.complete ?? f.sessions.length >= DEFAULT_AA_POOL; }

export function floorStatus(f: FloorFile | null, now: Date, maxAgeDays = FLOOR_MAX_AGE_DAYS): FloorStatus {
  if (!f) return { state: 'missing', ageDays: null, reason: 'no noise floor stored for this machine, scenario, settings and sessions-per-arm (build one with --aa)' };
  const ageDays = (now.getTime() - new Date(f.startedAt).getTime()) / DAY_MS;
  if (!Number.isFinite(ageDays)) return { state: 'stale', ageDays: null, reason: 'floor has no readable date' };
  if (f.floor === null) return { state: 'missing', ageDays, reason: `floor pool holds ${f.sessions.length} session(s), too few for ${DEFAULT_MIN_AA_PAIRS} distinct A/A pairs (extend it with --aa)` };
  if (ageDays > maxAgeDays) return { state: 'stale', ageDays, reason: `floor stale (${ageDays.toFixed(1)} days old, limit ${maxAgeDays}; rebuild with --aa)` };
  if (!floorComplete(f)) return { state: 'short', ageDays, reason: `floor pool incomplete (${f.sessions.length} sessions, a full pool is ${DEFAULT_AA_POOL}); extend it with --aa` };
  return { state: 'fresh', ageDays, reason: 'fresh' };
}

/** A floor file that exists but cannot be used (not JSON, wrong schema or key): a candidate run reports `not-comparable (floor unreadable)`. */
export class FloorUnreadable extends Error {}

/** Where the floors live: the store the tool reads and writes (tests pass an in-memory one). `read` throws FloorUnreadable for a file that exists but is bad. */
export interface FloorStore {
  read(key: string): FloorFile | null;
  write(f: FloorFile): void;
  /** Run fn holding an exclusive lock on the floor (the --aa read-modify-write). */
  lock?<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

let tmpCounter = 0;
/** A temp name no other writer shares (pid + a per-process counter), so concurrent writers cannot rename each other's half-written file. */
export function uniqueTmpName(path: string): string { return `${path}.${process.pid}.${++tmpCounter}.tmp`; }

export function dirFloorStore(dir = DEFAULT_FLOORS_DIR): FloorStore {
  return {
    read(key) {
      const p = join(dir, `${key}.json`);
      if (!existsSync(p)) return null;
      let f: FloorFile;
      try { f = JSON.parse(readFileSync(p, 'utf8')) as FloorFile; } catch (e) { throw new FloorUnreadable(`${p}: ${(e as Error).message.split('\n')[0]}`); }
      if (!f || f.schema !== FLOOR_SCHEMA || f.key !== key || !Array.isArray(f.sessions) || typeof f.startedAt !== 'string') throw new FloorUnreadable(`${p}: not a schema ${FLOOR_SCHEMA} floor for key ${key}`);
      return f;
    },
    write(f) {
      mkdirSync(dir, { recursive: true });
      const p = join(dir, `${f.key}.json`);
      const tmp = uniqueTmpName(p);
      writeFileSync(tmp, JSON.stringify(f, null, 2) + '\n');
      renameSync(tmp, p);
    },
    lock: (key, fn) => withDirLock(join(dir, '.locks', `${key}.lock`), fn, { holder: 'perf-floor' }),
  };
}

export function memoryFloorStore(initial: FloorFile[] = []): FloorStore & { files: Map<string, FloorFile> } {
  const files = new Map(initial.map((f) => [f.key, f]));
  return { files, read: (k) => files.get(k) ?? null, write: (f) => { files.set(f.key, JSON.parse(JSON.stringify(f)) as FloorFile); }, lock: (_k, fn) => fn() };
}

/** The floor of a pool of session medians at `sessionsPerArm`, or null while fewer than DEFAULT_MIN_AA_PAIRS distinct splits exist. */
export function floorFromPool(medians: readonly number[], sessionsPerArm: number, seed: number): NoiseFloor | null {
  try { return floorOf(medians.map((m) => [m]), sessionsPerArm, seed); } catch { return null; }
}

/** Quantile of the pairwise A/A pixel diffs that is the pixel floor. */
export const PIXEL_FLOOR_PERCENTILE = 99;

/** Pixel A/A floor: p99 of the pairwise diffs, or null with fewer than DEFAULT_MIN_AA_PAIRS pairs. */
export function pixelFloorFromPairs(pairDiffsPct: readonly number[]): number | null {
  return pairDiffsPct.length >= DEFAULT_MIN_AA_PAIRS ? percentile(pairDiffsPct, PIXEL_FLOOR_PERCENTILE) : null;
}

/**
 * A new floor file from A/A sessions. `existing` (fresh) keeps its startedAt and pool; a stale or absent one starts over (`startedAt` = now).
 * `pixelPairDiffs` is the full pairwise list over the pool's pixel captures (the caller recomputes it from the stored PNGs).
 */
function mergeWall(keep: FloorFile | null, wallMs: readonly number[]): { sessionWallMs: number | null; wallSessions: number; sessionWalls: number[] } {
  const walls = [...(keep?.sessionWalls ?? []), ...wallMs].filter((x) => Number.isFinite(x) && x > 0);
  return { sessionWallMs: walls.length ? median(walls) : null, wallSessions: walls.length, sessionWalls: walls };
}

export function buildFloorFile(args: {
  parts: FloorKeyParts; existing: FloorFile | null; now: Date; newSessions: FloorSession[]; pixelPairDiffs: number[]; seed: number; maxAgeDays?: number;
  /** The first pooled session's population (kept from `existing` when it is extended). */
  refFingerprint?: Fingerprint | null;
  /** The origin the new sessions were served from. */
  origin: string;
  /** Body wall ms of each new session (the stored sessionWallMs is the median over the pool's walls). */
  wallMs?: number[];
  /** The pool size --aa was asked for: `complete` is recorded as (sessions >= poolTarget). */
  poolTarget?: number;
}): FloorFile {
  const key = floorKey(args.parts);
  const keep = args.existing && floorStatus(args.existing, args.now, args.maxAgeDays).state !== 'stale' ? args.existing : null;
  const sessions = [...(keep?.sessions ?? []), ...args.newSessions];
  return {
    schema: FLOOR_SCHEMA, key, parts: args.parts,
    startedAt: keep?.startedAt ?? args.now.toISOString(), updatedAt: args.now.toISOString(),
    sessions,
    floor: floorFromPool(sessions.map((s) => s.median), args.parts.sessionsPerArm, args.seed),
    impliedSpread: sessions.length >= 2 ? sampleSd(sessions.map((s) => s.median)) : null,
    refFingerprint: keep?.refFingerprint ?? args.refFingerprint ?? null,
    origin: args.origin,
    ...mergeWall(keep, args.wallMs ?? []),
    pixelPairDiffs: args.pixelPairDiffs,
    pixelAaFloorPct: pixelFloorFromPairs(args.pixelPairDiffs),
    ...(args.poolTarget === undefined ? {} : { complete: sessions.length >= args.poolTarget }),
  };
}
