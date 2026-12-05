/**
 * The download job as the worker runs it: mega first, archive.org as the fallback, inside ONE job (one Web Lock hold,
 * one pause gate, one cancel).
 *
 *   mega run  --(mirror fault, or the slow-mega policy says switch)-->  archive.org run
 *
 * A switch is "the mega run ends, then an archive run starts": a second MegaDownload on the same store, whose
 * prepare() picks up everything the first one finished (state.json, the spools and the finished files are shared, because
 * both sources cut the zip into the same ranges). The source is never swapped inside a running MegaDownload.
 *
 * Triggers (owner ruling 2026-12-05):
 * - AUTOMATIC on a mirror fault: the mega run's result carries `mirrorFault` (link gone, quota, ranges ignored, retries out, not
 *   the pinned archive). Never on an abort, a storage or folder failure, or a worker that must be replaced (handlesHeld).
 * - AUTOMATIC on slowness: mirrorPolicy.ts watches the mega run; when it asks for a probe, mega is held for a few
 *   seconds while archive.org is measured, and a clearly faster archive.org takes over.
 * - The PLAYER picks a mirror (MegaStartOptions.mirror): 'archive' runs archive.org only; 'mega' runs mega, which still
 *   falls back on a fault but never on slowness.
 * No automatic switch back from archive.org.
 */
import { MegaDownload, type MegaDownloadDeps } from './megaDownload.js';
import { ARCHIVE_ORG_MIRROR, DEFAULT_CONCURRENCY } from './pins.js';
import { PINNED_ARCHIVE } from './megaDownload.js';
import { MirrorPolicy, MIB, type MirrorPolicyOptions } from './mirrorPolicy.js';
import { probeArchive } from './archiveStream.js';
import { MIRROR_COPY } from './mirrorCopy.js';
import { PauseGate } from './throttle.js';
import type { AcquisitionProgress, AcquisitionResult, MegaStartOptions, ThrottleOptions } from './types.js';

/** What the worker calls on the running job (pause, resume and throttle reach whichever run is active). */
export interface MirrorHandle {
  pause(): void;
  resume(): void;
  setThrottle(t: ThrottleOptions): void;
}

export interface MirrorRunDeps extends Omit<MegaDownloadDeps, 'gate' | 'source'> {
  /** The job's pause gate (the player's pause); each run gets a derived gate that also holds still during a probe. */
  gate: PauseGate;
  /** Test seams of the slow-mega policy and its probe. */
  mirror?: {
    policy?: MirrorPolicyOptions;
    /** Probe length limits (default 8 s or 64 MiB). */
    probeMs?: number;
    probeBytes?: number;
    /** The policy's clock (default performance.now). */
    clock?: () => number;
  };
}

const PROBE_MS = 8000;
const PROBE_BYTES = 64 * MIB;

export class MirrorRun implements MirrorHandle {
  private active: MegaDownload | null = null;
  private activeSource: 'mega' | 'archive' = 'mega';
  /** The gate both runs use: the player's pause, or a probe in progress. */
  private readonly runGate: PauseGate = new PauseGate();
  private probing = false;
  private fellBack: 'fault' | 'slow' | undefined;
  private throttle: ThrottleOptions;
  private policy: MirrorPolicy | null = null;
  private megaCtl: AbortController | null = null;
  private switchReason: 'slow' | null = null;
  private lastMega: AcquisitionProgress | null = null;
  private unsubGate: (() => void) | null = null;
  private jobSignal: AbortSignal | null = null;

  constructor(private readonly deps: MirrorRunDeps, private readonly opts: MegaStartOptions) {
    this.throttle = { concurrency: opts.concurrency, maxBytesPerSecond: opts.maxBytesPerSecond };
    this.syncGate();
    this.unsubGate = deps.gate.onChange(() => this.syncGate());
  }

  /** The run gate follows the player's gate, and also holds while a probe measures archive.org. */
  private syncGate(): void {
    if (this.deps.gate.paused || this.probing) this.runGate.pause(); else this.runGate.resume();
  }

  pause(): void {
    this.active?.pause();
    this.syncGate();
  }

  resume(): void {
    // A probe keeps the run held until it ends; the gate resume that follows the player's click does not release it.
    if (!this.probing) this.active?.resume();
    this.syncGate();
  }

  setThrottle(t: ThrottleOptions): void {
    this.throttle = { ...this.throttle, ...t };
    this.active?.setThrottle(t);
  }

  /** The player limited the download: a slow mega is then the player's own doing. */
  private throttled(): boolean {
    const t = this.throttle;
    return (t.maxBytesPerSecond ?? 0) > 0 || (t.concurrency !== undefined && t.concurrency < DEFAULT_CONCURRENCY);
  }

  private decorate(p: AcquisitionProgress): AcquisitionProgress {
    return { ...p, ...(this.probing ? { probing: true } : {}), ...(this.fellBack ? { fellBack: this.fellBack } : {}) };
  }

  private emitNow(): void {
    if (this.active) this.deps.onProgress?.(this.decorate(this.active.progress()));
  }

  /** Run to completion, failure or abort. Never rejects. */
  async run(signal: AbortSignal, storagePersisted?: boolean | null): Promise<AcquisitionResult> {
    this.jobSignal = signal;
    try {
      if (this.opts.mirror === 'archive') return await this.runOne('archive', signal, storagePersisted);
      const autoSwitch = this.opts.autoSwitch !== false;
      // Slowness switches only when the player has not picked a mirror; a fault always may.
      this.policy = autoSwitch && this.opts.mirror === undefined ? new MirrorPolicy(this.deps.mirror?.policy) : null;
      this.megaCtl = new AbortController();
      const onOuter = () => this.megaCtl!.abort();
      if (signal.aborted) this.megaCtl.abort(); else signal.addEventListener('abort', onOuter, { once: true });
      let first: AcquisitionResult;
      try {
        first = await this.runOne('mega', this.megaCtl.signal, storagePersisted);
      } finally {
        signal.removeEventListener('abort', onOuter);
        // The mega run is over: a probe still measuring belongs to it and must not outlive it (it would hold the next run's gate
        // and race its stream), and the policy has nothing left to decide.
        this.megaCtl.abort();
        this.probing = false;
        this.syncGate();
      }
      if (first.ok || signal.aborted || first.handlesHeld || !autoSwitch) return first;
      // A switch by slowness is the policy's own abort, which MegaDownload reports as 'cancelled'; any other ending while the
      // flag is set (a full disk, a folder refusal) is that failure and not a reason to move.
      const slow = this.switchReason === 'slow' && first.status === 'cancelled';
      const reason: 'fault' | 'slow' | null = slow ? 'slow' : first.mirrorFault ? 'fault' : null;
      if (!reason) return first;
      this.fellBack = reason;
      const second = await this.runOne('archive', signal, storagePersisted);
      // Both sources failed as sources (not a full disk, not a cancel): one player message, the details alongside.
      if (reason === 'fault' && !second.ok && second.mirrorFault && !second.handlesHeld) {
        return { ...second, error: MIRROR_COPY.bothMirrorsFailed, mirrorErrors: { mega: first.error ?? '', archive: second.error ?? '' } };
      }
      return second;
    } finally {
      this.unsubGate?.();
      this.unsubGate = null;
    }
  }

  private async runOne(source: 'mega' | 'archive', signal: AbortSignal, storagePersisted?: boolean | null): Promise<AcquisitionResult> {
    const { gate: _jobGate, mirror: _mirror, ...rest } = this.deps;
    const o: MegaStartOptions = { ...this.opts, ...(this.throttle.concurrency !== undefined ? { concurrency: this.throttle.concurrency } : {}),
      ...(this.throttle.maxBytesPerSecond !== undefined ? { maxBytesPerSecond: this.throttle.maxBytesPerSecond } : {}) };
    const dl = new MegaDownload({
      ...rest, source, gate: this.runGate,
      onProgress: (p) => {
        if (this.active !== dl) return;
        if (source === 'mega') this.lastMega = p;
        this.deps.onProgress?.(this.decorate(p));
        if (source === 'mega') this.tickPolicy(p);
      },
    }, o);
    // A run that ended stays `active` until the next one starts: a pause or throttle then lands on a finished run, harmlessly.
    this.active = dl;
    this.activeSource = source;
    return dl.run(signal, storagePersisted);
  }

  // -- the slow-mega policy ----------------------------------------------------

  private policyInput(p: AcquisitionProgress, extra: { probeBps?: number } = {}): Parameters<MirrorPolicy['feed']>[0] {
    return {
      t: (this.deps.mirror?.clock ?? (() => performance.now()))(),
      megaNetworkBytes: p.networkBytes, status: p.status,
      remainingMegaBytes: Math.max(0, p.bytesTotal - p.bytesDone),
      archiveBytesToStream: this.active?.archiveBytesToStream() ?? 0,
      throttled: this.throttled(), ...extra,
    };
  }

  private tickPolicy(p: AcquisitionProgress): void {
    if (!this.policy || this.probing || this.switchReason || this.activeSource !== 'mega') return;
    if (this.policy.feed(this.policyInput(p)) === 'probe') void this.probe();
  }

  /** Hold mega for a few seconds, measure archive.org, and switch when it is clearly the faster one. */
  private async probe(): Promise<void> {
    const signal = this.megaCtl?.signal;
    const policy = this.policy;
    if (!signal || !policy || signal.aborted) return;
    this.probing = true;
    this.syncGate();
    this.emitNow();
    let rate = 0;
    try {
      const r = await probeArchive({
        fetch: this.deps.fetch, url: this.deps.archive?.archiveOrgUrl ?? ARCHIVE_ORG_MIRROR.url,
        limit: (this.deps.archive ?? PINNED_ARCHIVE).forbiddenFromOffset,
        signal, maxMs: this.deps.mirror?.probeMs ?? PROBE_MS, maxBytes: this.deps.mirror?.probeBytes ?? PROBE_BYTES,
        cleanupMs: this.deps.cleanupTimeoutMs ?? 3000,
      });
      rate = r.bytesPerSecond;
    } catch { /* aborted: the run is ending anyway */ }
    this.probing = false;
    if (signal.aborted) { this.syncGate(); return; }
    policy.resumeClock((this.deps.mirror?.clock ?? (() => performance.now()))());
    this.syncGate();
    if (!this.deps.gate.paused) this.active?.resume();
    const last = this.lastMega;
    if (last && policy.feed(this.policyInput(last, { probeBps: rate })) === 'switch') {
      this.switchReason = 'slow';
      this.megaCtl?.abort();
      return;
    }
    this.emitNow();
  }
}
