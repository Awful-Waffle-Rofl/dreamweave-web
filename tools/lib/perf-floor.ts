/**
 * Stored A/A noise floors for perf-ab (owner decision 2026-12-04: reuse the floor, never rebuild it inside a candidate run).
 *
 * A floor file lives at <floors dir>/<key>.json (default /home/danie/perf-lab/floors). The key is machine fingerprint + scenario + settings
 * hash + sessionsPerArm. It holds the per-session `work` MEDIANS of base-vs-base sessions (the pool) and the floor derived from them. The
 * floor is the perf-stats noiseFloor over random disjoint splits of the pool into two arms of `sessionsPerArm` (perf-ablate-lib's floorOf:
 * one implementation of the split-and-floor rule), so a pool of 8-10 sessions gives the 20+ distinct A/A pairs perf-stats demands without
 * 40 sessions. A session median stored as a one-element series has the same median, so diffOfMedians sees exactly what it saw live.
 *
 * Age: a floor is FRESH for FLOOR_MAX_AGE_DAYS (14) from `startedAt`, the time its oldest pooled session was measured. Extending a fresh
 * pool keeps `startedAt` (adding sessions never makes old ones younger); a stale pool is rebuilt from scratch by `--aa`, never extended.
 *
 * Pixels: when the A sessions captured pixels, `pixelPairDiffs` holds the pairwise cross-session diff (percent of pixels) between those
 * captures and `pixelAaFloorPct` is their p95 (perf-stats percentile). Fewer than DEFAULT_MIN_AA_PAIRS pairs means null: a verdict that
 * needs pixels is then `undecidable` (perf-stats), never "identical".
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { floorOf } from './perf-ablate-lib.ts';
import { DEFAULT_MIN_AA_PAIRS, MIN_SESSIONS_PER_ARM, percentile, type NoiseFloor } from './perf-stats.ts';
import { scenarioTierRows, type PerfScenario } from './perf-scenario.ts';

export const FLOOR_SCHEMA = 1;
export const FLOOR_MAX_AGE_DAYS = 14;
export const DEFAULT_FLOORS_DIR = join(homedir(), 'perf-lab', 'floors');
/** Pool size `--aa` builds by default for 3 sessions per arm: C(10,3)*C(7,3)/2 = 2100 distinct splits, far above the 20 perf-stats needs. */
export const DEFAULT_AA_POOL = 10;
const DAY_MS = 86_400_000;

export interface FloorKeyParts {
  /** machineFingerprint(): GPU string + host. */
  machine: string;
  scenario: string;
  settingsHash: string;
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
  /** Pairwise A/A pixel diffs (percent of pixels) and their p95; null/empty when no pixels were captured or too few pairs. */
  pixelPairDiffs: number[];
  pixelAaFloorPct: number | null;
}

export type FloorState = 'missing' | 'stale' | 'fresh';
export interface FloorStatus { state: FloorState; ageDays: number | null; reason: string }

/** Short stable id of the box: the GPU string the page reports plus the host name. */
export function machineFingerprint(gpu: string, host: string): string {
  return createHash('sha1').update(`${host}|${gpu}`).digest('hex').slice(0, 10);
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
  return `${p.machine}-${p.scenario}-${p.settingsHash}-n${p.sessionsPerArm}`;
}

export function floorStatus(f: FloorFile | null, now: Date, maxAgeDays = FLOOR_MAX_AGE_DAYS): FloorStatus {
  if (!f) return { state: 'missing', ageDays: null, reason: 'no noise floor stored for this machine, scenario, settings and sessions-per-arm (build one with --aa)' };
  const ageDays = (now.getTime() - new Date(f.startedAt).getTime()) / DAY_MS;
  if (!Number.isFinite(ageDays)) return { state: 'stale', ageDays: null, reason: 'floor has no readable date' };
  if (f.floor === null) return { state: 'missing', ageDays, reason: `floor pool holds ${f.sessions.length} session(s), too few for ${DEFAULT_MIN_AA_PAIRS} distinct A/A pairs (extend it with --aa)` };
  if (ageDays > maxAgeDays) return { state: 'stale', ageDays, reason: `floor stale (${ageDays.toFixed(1)} days old, limit ${maxAgeDays}; rebuild with --aa)` };
  return { state: 'fresh', ageDays, reason: 'fresh' };
}

/** Where the floors live: the store the tool reads and writes (tests pass an in-memory one). */
export interface FloorStore {
  read(key: string): FloorFile | null;
  write(f: FloorFile): void;
}

export function dirFloorStore(dir = DEFAULT_FLOORS_DIR): FloorStore {
  return {
    read(key) {
      const p = join(dir, `${key}.json`);
      if (!existsSync(p)) return null;
      const f = JSON.parse(readFileSync(p, 'utf8')) as FloorFile;
      if (f.schema !== FLOOR_SCHEMA || f.key !== key) throw new Error(`${p}: not a schema ${FLOOR_SCHEMA} floor for key ${key}`);
      return f;
    },
    write(f) {
      mkdirSync(dir, { recursive: true });
      const p = join(dir, `${f.key}.json`);
      writeFileSync(`${p}.tmp`, JSON.stringify(f, null, 2) + '\n');
      renameSync(`${p}.tmp`, p);
    },
  };
}

export function memoryFloorStore(initial: FloorFile[] = []): FloorStore & { files: Map<string, FloorFile> } {
  const files = new Map(initial.map((f) => [f.key, f]));
  return { files, read: (k) => files.get(k) ?? null, write: (f) => { files.set(f.key, JSON.parse(JSON.stringify(f)) as FloorFile); } };
}

/** The floor of a pool of session medians at `sessionsPerArm`, or null while fewer than DEFAULT_MIN_AA_PAIRS distinct splits exist. */
export function floorFromPool(medians: readonly number[], sessionsPerArm: number, seed: number): NoiseFloor | null {
  try { return floorOf(medians.map((m) => [m]), sessionsPerArm, seed); } catch { return null; }
}

/** Pixel A/A floor: p95 of the pairwise diffs, or null with fewer than DEFAULT_MIN_AA_PAIRS pairs. */
export function pixelFloorFromPairs(pairDiffsPct: readonly number[]): number | null {
  return pairDiffsPct.length >= DEFAULT_MIN_AA_PAIRS ? percentile(pairDiffsPct, 95) : null;
}

/**
 * A new floor file from A/A sessions. `existing` (fresh) keeps its startedAt and pool; a stale or absent one starts over (`startedAt` = now).
 * `pixelPairDiffs` is the full pairwise list over the pool's pixel captures (the caller recomputes it from the stored PNGs).
 */
export function buildFloorFile(args: {
  parts: FloorKeyParts; existing: FloorFile | null; now: Date; newSessions: FloorSession[]; pixelPairDiffs: number[]; seed: number; maxAgeDays?: number;
}): FloorFile {
  const key = floorKey(args.parts);
  const keep = args.existing && floorStatus(args.existing, args.now, args.maxAgeDays).state !== 'stale' ? args.existing : null;
  const sessions = [...(keep?.sessions ?? []), ...args.newSessions];
  return {
    schema: FLOOR_SCHEMA, key, parts: args.parts,
    startedAt: keep?.startedAt ?? args.now.toISOString(), updatedAt: args.now.toISOString(),
    sessions,
    floor: floorFromPool(sessions.map((s) => s.median), args.parts.sessionsPerArm, args.seed),
    pixelPairDiffs: args.pixelPairDiffs,
    pixelAaFloorPct: pixelFloorFromPairs(args.pixelPairDiffs),
  };
}
