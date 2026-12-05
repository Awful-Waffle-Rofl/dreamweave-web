/**
 * When to leave a slow mega download for archive.org. A pure state machine over a clock the caller supplies: it
 * touches no network and no timer, so every branch is testable with numbers.
 *
 * The rule (owner ruling 2026-12-05): switch when mega's measured rate is below HALF of archive.org's; the architect's
 * cost guard stays: archive.org must also be predicted to finish in under 0.8x mega's remaining time (the stream has to
 * read the whole zip up to the last missing byte, so a fast mirror that must re-read a lot is not always faster).
 *
 * Flow: feed() every progress tick. While mega is healthy it answers 'wait'. Once mega has been below
 * `slowFraction x nominal` at `slowChecks` consecutive checks it answers 'probe' once; the caller measures archive.org
 * (a few seconds, mega held) and feeds the result back as `probeBps`, which answers 'switch' or 'stay'. One probe per
 * run, ever: a 'stay' is final, and there is no switch back.
 *
 * Disabled (always 'wait', counters cleared) while the player has throttled the download, and not counting time
 * while paused: a player who limited the bandwidth, or paused, asked for the slowness.
 */
import type { AcquisitionStatus } from './types.js';

export const MIB = 1024 * 1024;

export interface MirrorPolicyOptions {
  /** What archive.org is assumed to do before it has been measured. Only decides whether to probe. */
  nominalBps?: number;
  /** Time after the first body byte that does not count (connection ramp-up). */
  warmupMs?: number;
  /** The rate is averaged over at most this much downloading time (after the warm-up). */
  windowMs?: number;
  /** Downloading time between two checks, and the minimum of it before the first. */
  checkEveryMs?: number;
  /** Consecutive slow checks before a probe. */
  slowChecks?: number;
  /** mega is slow below this fraction of nominal. */
  slowFraction?: number;
  /** Switch needs probe >= this x mega's rate. */
  switchFactor?: number;
  /** Cost guard: archive's predicted time must be under this x mega's predicted time. */
  costFactor?: number;
}

export const DEFAULT_MIRROR_POLICY: Required<MirrorPolicyOptions> = {
  nominalBps: 16 * MIB, warmupMs: 15_000, windowMs: 30_000, checkEveryMs: 10_000, slowChecks: 3, slowFraction: 0.5, switchFactor: 2, costFactor: 0.8,
};

export interface MirrorPolicyInput {
  /** The caller's clock in ms (any origin, monotonic). */
  t: number;
  /** Total body bytes mega has delivered in this run. */
  megaNetworkBytes: number;
  status: AcquisitionStatus;
  /** Compressed bytes mega still has to fetch. */
  remainingMegaBytes: number;
  /** Bytes the archive.org stream must read to finish (MegaDownload.archiveBytesToStream). */
  archiveBytesToStream: number;
  /** The player limited the rate or the concurrency. */
  throttled: boolean;
  /** archive.org's measured rate: set only on the feed that follows the probe. */
  probeBps?: number;
}

export type MirrorDecision = 'wait' | 'probe' | 'stay' | 'switch';

export class MirrorPolicy {
  private readonly o: Required<MirrorPolicyOptions>;
  private lastT: number | null = null;
  /** Downloading time since the first body byte (ms), and the byte count at each point of it. */
  private active = 0;
  private firstByteAt: number | null = null;
  private samples: Array<{ active: number; bytes: number }> = [];
  private nextCheckAt = 0;
  private slowStreak = 0;
  private probed = false;
  private decided = false;
  private lastMegaBps = 0;

  constructor(opts: MirrorPolicyOptions = {}) {
    this.o = { ...DEFAULT_MIRROR_POLICY, ...opts };
  }

  /** The rate the last decision used (bytes/s), for logs and tests. */
  get megaBps(): number { return this.lastMegaBps; }
  get probes(): number { return this.probed ? 1 : 0; }

  feed(i: MirrorPolicyInput): MirrorDecision {
    const dt = this.lastT === null ? 0 : Math.max(0, i.t - this.lastT);
    this.lastT = i.t;
    if (this.decided) return 'stay';
    if (i.throttled) { this.reset(); return 'wait'; }
    // Only time spent downloading counts; a pause, a check or a probe in between does not.
    const downloading = i.status === 'downloading';
    if (downloading && this.firstByteAt !== null) this.active += dt;
    if (!downloading) return 'wait';
    if (this.firstByteAt === null) {
      if (i.megaNetworkBytes <= 0) return 'wait';
      this.firstByteAt = i.t;
      this.active = 0;
      this.samples = [{ active: 0, bytes: i.megaNetworkBytes }];
      this.nextCheckAt = this.o.warmupMs + this.o.checkEveryMs;
      return 'wait';
    }
    this.samples.push({ active: this.active, bytes: i.megaNetworkBytes });
    // Keep the window (plus the warm-up boundary sample) and nothing older.
    const keepFrom = this.active - this.o.windowMs;
    while (this.samples.length > 2 && this.samples[1].active <= keepFrom) this.samples.shift();

    if (i.probeBps !== undefined) return this.afterProbe(i);
    if (this.probed) return 'wait';
    if (this.active < this.nextCheckAt) return 'wait';
    this.nextCheckAt = this.active + this.o.checkEveryMs;

    const bps = this.megaRate(i);
    this.lastMegaBps = bps;
    if (bps < this.o.slowFraction * this.o.nominalBps) this.slowStreak++; else this.slowStreak = 0;
    if (this.slowStreak < this.o.slowChecks) return 'wait';
    if (i.archiveBytesToStream <= 0 || i.remainingMegaBytes <= 0) return 'wait';
    this.probed = true;
    return 'probe';
  }

  /** Mega's rate over the last windowMs of downloading time, never including the warm-up. */
  private megaRate(i: MirrorPolicyInput): number {
    const from = Math.max(this.o.warmupMs, this.active - this.o.windowMs);
    // The newest sample at or before `from` (the samples are thinned, so take what is there).
    let base = this.samples[0];
    for (const s of this.samples) { if (s.active <= from) base = s; else break; }
    const span = this.active - base.active;
    return span > 0 ? ((i.megaNetworkBytes - base.bytes) / span) * 1000 : 0;
  }

  private afterProbe(i: MirrorPolicyInput): MirrorDecision {
    this.decided = true;
    const probe = i.probeBps ?? 0;
    const mega = this.megaRate(i);
    this.lastMegaBps = mega;
    if (probe <= 0) return 'stay';
    if (probe < this.o.switchFactor * mega) return 'stay';
    // Cost guard: seconds archive.org needs (it re-reads the prefix) against seconds mega needs for what is left.
    const archiveSeconds = i.archiveBytesToStream / probe;
    const megaSeconds = mega > 0 ? i.remainingMegaBytes / mega : Infinity;
    return archiveSeconds < this.o.costFactor * megaSeconds ? 'switch' : 'stay';
  }

  /**
   * Time passed while the clock should not count (a probe held mega): the next feed measures from `t`, so the held
   * seconds are neither downloading time nor a stretch of zero bytes.
   */
  resumeClock(t: number): void { this.lastT = t; }

  private reset(): void {
    this.firstByteAt = null;
    this.active = 0;
    this.samples = [];
    this.slowStreak = 0;
    this.nextCheckAt = 0;
  }
}
