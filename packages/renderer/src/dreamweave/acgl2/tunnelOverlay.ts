/**
 * The portal tunnel's page side with the worker on (the DreamWeave default; `?portalworker=0` or config `"portalWorker": false` turns it off): `PortalTunnelHost` (the main thread's tunnel, unchanged) wrapped with an opaque overlay canvas that a
 * worker draws into (tunnel.worker.ts), so the tunnel keeps moving while the main thread is busy.
 *
 * The one rule: THE MAIN THREAD DRAWS THE TUNNEL until the worker reports the first frame drawn FOR THIS TUNNEL (`drawn` with this mount's number); from then
 * on the main thread stops, after WORKER_OVERLAP_PASSES more of its own frames under the overlay (the worker's picture is not on screen the moment it is
 * shown). A report for an earlier tunnel is ignored. On any failure (no OffscreenCanvas or worker, a start error, a lost context, a thrown
 * error) the overlay is hidden and the main thread draws on; it is hidden in the same task as the main thread's next tunnel frame, so no frame shows neither.
 * No timer guesses at anything: a worker that never answers is simply never handed the tunnel.
 *
 * ONE CANVAS AND ONE CONTEXT for the life of the worker (a new one per tunnel froze Firefox's picture for 130 ms after each tunnel). A canvas keeps its last
 * committed frame, so when a tunnel ends (or a quiet worker is given up on) the overlay is hidden and the worker clears the canvas to fully transparent and
 * reports it (`cleared`). Until then the overlay is not shown again. After it, until the next tunnel's frame reaches the screen, the main thread's picture shows
 * through. A new canvas only with a new worker, after a lost context.
 *
 * A lost context: a new worker once the main context is restored. Any other failure: the main thread for the rest of the session.
 * A worker that goes quiet after the hand-over without a word is given up on for as long as it stays quiet: the main thread draws, and takes the
 * overlay down, until two of the worker's frames come close together again. The quiet is measured in the main thread's own passes, so a blocked main thread is not quiet.
 *
 * The worker gets copies of the tunnel's own files (`tunnelFiles`), transferred once; nothing of them is stored or logged.
 */
import type { TunnelFiles, TunnelFilesDat, TunnelFilesFunction, TunnelViewSnapshot } from '@ac/acgl2/world/tunnelTypes.js';
import { setPortalTunnelDrawerSource } from './portalTunnelDrawer.js';
import type { Acgl2PortalTunnel } from './portalTunnelHost.js';
import type { TunnelPageMessage, TunnelSettings, TunnelWorkerMessage } from './tunnelWorkerCore.js';

/** The worker as the page holds it (a `Worker` satisfies it). */
export interface TunnelWorkerPort {
  postMessage(message: TunnelPageMessage, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<TunnelWorkerMessage>) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessageerror: ((event: unknown) => void) | null;
}

/** The slice of the overlay's canvas element the page side touches. */
export interface OverlayCanvas {
  readonly style: { display: string; opacity: string; width: string; height: string };
  transferControlToOffscreen?(): unknown;
  remove(): void;
}

/** The main thread's tunnel (`PortalTunnelHost`). */
export interface MainTunnel extends Acgl2PortalTunnel {
  forget(): void;
  release(): void;
}

export interface TunnelOverlayDeps {
  /** The worker's picture is shown (the main thread's own report is `PortalTunnelHostDeps.onPicture`). */
  onPicture?(): void;
  main: MainTunnel;
  /** A new worker (null: the page has none). Throws like `new Worker`. */
  makeWorker(): TunnelWorkerPort | null;
  /** A new overlay canvas, mounted in the page and hidden (null: the page has no document). */
  makeCanvas(): OverlayCanvas | null;
  /** The game canvas's drawing-buffer size in device pixels, and its CSS size. */
  drawingBufferSize(): { width: number; height: number } | null;
  cssSize(): { width: string; height: string };
  /** The game canvas's antialias setting. */
  antialias(): boolean;
  /** acgl2 is switched on and has not failed. */
  wanted(): boolean;
  /** The texture settings now, and the high-resolution dat while that setting is on. */
  settings(): { textures: TunnelSettings; highRes: TunnelFilesDat['highRes'] };
  /** The interface portal the tunnel's files are read from, once the game files are attached (null before). */
  portal(): TunnelFilesDat['portal'] | null;
  /** The file walk (loaded with the acgl2 module). */
  loadCollect(): Promise<TunnelFilesFunction>;
  /** Missing files have arrived (a streamed dat). Returns the unsubscribe. */
  onFilesArrived(listener: () => void): () => void;
  /**
   * Make no worker until a first tunnel (the login's) has ended: the main thread draws that one. Set for Firefox, where building the worker's context while the
   * main thread builds its own made the login about 1.5 s longer (tools/portal-tunnel-proof.ts `--logins`, 2026-12-29).
   */
  readonly afterFirstTunnel?: boolean;
  /** `performance.now()` and `performance.timeOrigin`. */
  now(): number;
  timeOrigin: number;
  log(message: string, err?: unknown): void;
}

/** A tunnel frame, as the perf tools read them (`tools/lib/perf-measure-lib.ts`). */
export interface TunnelFrameStamp { t: number; source: 'worker' | 'main' }

/** Frames kept for the tools: the oldest half is dropped when twice this many are held. */
const FRAMES_KEPT = 1200;

/** This much of the main thread's passes with no frame from the worker that has the tunnel: the main thread draws again. */
export const WORKER_SILENT_LIMIT_MS = 1000;
/** A pass counts at most this much of the quiet, so a blocked main thread (no passes, then one) does not read as a quiet worker. */
export const WORKER_SILENT_STEP_MS = 50;
/** Passes the main thread still draws after the overlay is shown: the picture under it stays current until the worker's has been composited. */
export const WORKER_OVERLAP_PASSES = 3;
/** A quiet worker has the tunnel back only when two of its frames are this close: one frame every second or two would hand it back and forth. */
export const WORKER_RESUME_GAP_MS = 100;

export class PortalTunnelOverlay implements Acgl2PortalTunnel {
  private port: TunnelWorkerPort | null = null;
  private canvas: OverlayCanvas | null = null;
  /** 'idle': a worker may be made; 'lost': wait for the main context's restore; 'failed': the main thread for the session. */
  private phase: 'idle' | 'lost' | 'failed' | 'disposed' = 'idle';
  private collect: TunnelFilesFunction | null = null;
  private collectLoading = false;
  /** The high-resolution setting the worker's files were collected with (null: none sent). */
  private sentHighRes: boolean | null = null;
  /** The setting whose walk answered "not yet" (null: none): asked again when files arrive, not every frame. */
  private pendingHighRes: boolean | null = null;
  private mount = 0;
  private startMs = 0;
  private snapshot: TunnelViewSnapshot | null = null;
  /** The mount the worker was told to draw (0: none). */
  private started = 0;
  /** The worker's picture is the tunnel on screen. */
  private workerShows = false;
  /** Passes' worth of time since the worker's last frame, while it has the tunnel; and when the last pass was. */
  private silentMs = 0;
  private lastPassMs = 0;
  /** The tunnel was taken back from a quiet worker; when its last frame since was drawn (null: none yet). */
  private stalled = false;
  private resumedAt: number | null = null;
  /** When the overlay was last shown, and whether the main thread's last pass drew a frame of this tunnel. */
  private takenAt = 0;
  private mainDrew = false;
  /** The ended mount the worker has not yet reported cleared (0: none). The overlay is not shown while there is one. */
  private awaitingClear = 0;
  /** A tunnel has been closed. */
  private tunnelEnded = false;
  /** Main-thread frames still owed under the shown overlay. */
  private overlap = 0;
  private width = 0;
  private height = 0;
  /** Main-context restores so far, and the count when this worker was made: a loss reported after the restore restarts at once. */
  private restores = 0;
  private restoresAtSpawn = 0;
  private readonly stamps: TunnelFrameStamp[] = [];
  private readonly retired: OverlayCanvas[] = [];
  private fromWorker = 0;
  private readonly unsubscribe: () => void;
  private readonly unregister: () => void;

  constructor(private readonly deps: TunnelOverlayDeps) {
    this.unsubscribe = deps.onFilesArrived(() => {
      if (this.pendingHighRes === null) return;
      this.pendingHighRes = null;
      this.prime();
    });
    this.unregister = setPortalTunnelDrawerSource(() => this.drawer);
  }

  get isOpen(): boolean { return this.deps.main.isOpen; }
  /** Tunnel frames the MAIN thread drew. */
  get drawCount(): number { return this.deps.main.drawCount; }
  /** Frames the worker reported drawn. */
  get workerFrames(): number { return this.fromWorker; }
  /**
   * Who draws the tunnel now, for work that is budgeted around it. 'main' only while a worker can still take this tunnel (one still building counts). Null: no
   * tunnel, none that is drawn (a page that draws nothing, a main thread that cannot), or one no worker will take (Firefox's first; after a failure or a lost context).
   */
  get drawer(): 'main' | 'worker' | null {
    if (!this.deps.main.isOpen) return null;
    if (this.workerShows) return 'worker';
    return this.mainDrew && this.workerAllowed ? 'main' : null;
  }
  /** A worker may exist: `prime`'s gate, and the `drawer`'s. */
  private get workerAllowed(): boolean { return this.phase === 'idle' && !(this.deps.afterFirstTunnel && !this.tunnelEnded); }
  /** The tunnel frames that were SEEN, by whom drew them and when (page clock, ms): the overlay's while it is up, else the main thread's. */
  get frames(): TunnelFrameStamp[] { return this.stamps; }

  /** Make the worker and send it the tunnel's files, as far as both can be had now. Called when the game files attach, and again when missing files arrive. */
  prime(): void {
    if (!this.workerAllowed) return;
    if (!this.collect) {
      if (this.collectLoading) return;
      this.collectLoading = true;
      this.deps.loadCollect().then((collect) => { this.collect = collect; this.prime(); }, (err) => this.fail('the file walk did not load', err));
      return;
    }
    const portal = this.deps.portal();
    if (!portal || !this.spawn()) return;
    const { textures, highRes } = this.deps.settings();
    const wantHighRes = highRes !== null;
    if (this.sentHighRes === wantHighRes || this.pendingHighRes === wantHighRes) return;
    try {
      const files = this.collect({ portal, highRes });
      if (!files) { this.pendingHighRes = wantHighRes; return; }
      this.pendingHighRes = null;
      this.port!.postMessage({ t: 'files', files, settings: textures }, buffersOf(files));
      this.sentHighRes = wantHighRes;
    } catch (err) {
      this.fail('the files could not be sent', err);
    }
  }

  private spawn(): boolean {
    if (this.port) return true;
    try {
      const canvas = this.deps.makeCanvas();
      this.canvas = canvas;
      if (!canvas || !canvas.transferControlToOffscreen) { this.fail('no OffscreenCanvas'); return false; }
      const port = this.deps.makeWorker();
      if (!port) { this.fail('no worker'); return false; }
      this.port = port;
      port.onmessage = (e) => { if (this.port === port) this.receive(e.data); };
      port.onerror = (e) => { if (this.port === port) this.fail('the worker errored', e); };
      port.onmessageerror = (e) => { if (this.port === port) this.fail('a message from the worker could not be read', e); };
      const offscreen = canvas.transferControlToOffscreen() as OffscreenCanvas;
      port.postMessage({ t: 'init', canvas: offscreen as never, antialias: this.deps.antialias(), pageTimeOrigin: this.deps.timeOrigin }, [offscreen]);
      this.awaitingClear = 0;
      this.restoresAtSpawn = this.restores;
      return true;
    } catch (err) {
      this.fail('the worker could not be started', err);
      return false;
    }
  }

  private receive(m: TunnelWorkerMessage): void {
    switch (m.t) {
      case 'drawn':
        // A report for an earlier tunnel, or one already over, changes nothing. After a quiet spell the frames decide, not this report.
        if (m.mount !== this.mount || this.started !== this.mount || this.stalled || this.awaitingClear !== 0 || !this.deps.main.isOpen || !this.deps.wanted()) return;
        this.take();
        return;
      case 'cleared':
        if (m.mount !== this.awaitingClear) return;
        this.awaitingClear = 0;
        if (this.started === 0 && this.canvas) this.canvas.style.display = 'none';
        return;
      case 'frame':
        this.fromWorker++;
        if (m.mount !== this.mount || this.started !== this.mount) return;
        this.silentMs = 0;
        if (this.workerShows && m.at >= this.takenAt) this.stamp(m.at, 'worker');
        if (this.stalled) {
          // Two close frames after a quiet spell: the worker is drawing again, and the first of the two has been presented.
          const close = this.resumedAt !== null && m.at - this.resumedAt <= WORKER_RESUME_GAP_MS;
          this.resumedAt = m.at;
          if (close && this.awaitingClear === 0 && this.deps.main.isOpen && this.deps.wanted()) this.take();
        }
        return;
      case 'lost':
        this.lose();
        return;
      case 'error':
        this.fail(`the worker reported: ${m.message}`);
        return;
    }
  }

  /** The worker's picture is the tunnel from now. */
  private take(): void {
    this.deps.onPicture?.();
    this.workerShows = true;
    this.stalled = false;
    this.silentMs = 0;
    this.overlap = WORKER_OVERLAP_PASSES;
    this.takenAt = this.lastPassMs = this.deps.now();
    if (this.canvas) this.canvas.style.opacity = '1';
  }

  /** One main-thread pass while the worker has the tunnel. True: it has been quiet for too long. */
  private workerSilent(): boolean {
    const now = this.deps.now();
    this.silentMs += Math.min(Math.max(0, now - this.lastPassMs), WORKER_SILENT_STEP_MS);
    this.lastPassMs = now;
    return this.silentMs >= WORKER_SILENT_LIMIT_MS;
  }

  open(nowMs: number): void {
    this.deps.main.open(nowMs);
    this.mount++;
    this.startMs = nowMs;
    this.snapshot = null; // a tunnel nobody sends a snapshot for (a pinned still) stays on the main thread
    this.workerShows = false; // the overlay, if up, is hidden with the main thread's first frame of this tunnel
    this.stalled = false;
    this.mainDrew = false;
    this.prime();
  }

  setView(nowMs: number, rollDeg: number, viewDistanceRatio: number | null, gameFovDeg: number | undefined): void {
    this.deps.main.setView(nowMs, rollDeg, viewDistanceRatio, gameFovDeg);
  }

  /** This pass's state for the worker to carry forward (`TeleportAnimation.snapshot`). */
  setSnapshot(snapshot: TunnelViewSnapshot): void {
    this.snapshot = snapshot;
    if (this.started === this.mount) this.post({ t: 'view', mount: this.mount, snapshot });
  }

  draw(): boolean {
    const main = this.deps.main;
    if (!main.isOpen) return false;
    if (!this.deps.wanted()) { this.workerShows = false; this.hide(); }
    else this.handOver();
    if (this.workerShows && this.workerSilent()) {
      // The canvas holds a picture at least a second old: the worker is to clear it, and goes on as a tunnel of its own number.
      this.workerShows = false;
      this.stalled = true;
      this.resumedAt = null;
      this.endMount();
      this.mount++;
      this.deps.log('[acgl2] portal tunnel worker: no frame for a second; the main thread draws until its frames come again');
    }
    if (this.workerShows) {
      if (this.overlap === 0) return false;
      this.overlap--;
    }
    const drew = main.draw();
    this.mainDrew = drew;
    if (drew && !this.workerShows) this.stamp(this.deps.now(), 'main'); // under the shown overlay nobody sees it
    // The worker's picture comes down AFTER this thread's own frame, in the same task: no presented frame has neither.
    if (!this.workerShows && this.canvas && this.canvas.style.opacity !== '0') this.canvas.style.opacity = '0';
    this.sweep();
    return drew;
  }

  /** Start the worker on this tunnel once everything it needs is there, and follow the game canvas's size. */
  private handOver(): void {
    if (!this.port || !this.canvas || !this.snapshot) return;
    const size = this.deps.drawingBufferSize();
    if (!size || !(size.width > 0 && size.height > 0)) return;
    if (this.started !== this.mount) {
      const { textures, highRes } = this.deps.settings();
      if (this.sentHighRes !== (highRes !== null)) { this.prime(); if (this.sentHighRes !== (highRes !== null)) return; }
      if (!this.port) return;
      this.width = size.width;
      this.height = size.height;
      this.fit();
      this.canvas.style.opacity = '0'; // on the page (so its frames are presented) but unseen until `drawn`
      this.canvas.style.display = 'block';
      this.started = this.mount;
      this.post({ t: 'start', mount: this.mount, startMs: this.startMs, width: size.width, height: size.height, settings: textures, snapshot: this.snapshot });
      return;
    }
    this.fit();
    if (size.width !== this.width || size.height !== this.height) {
      this.width = size.width;
      this.height = size.height;
      this.post({ t: 'resize', mount: this.mount, width: size.width, height: size.height });
    }
  }

  private fit(): void {
    const canvas = this.canvas;
    if (!canvas) return;
    const css = this.deps.cssSize();
    if (canvas.style.width !== css.width) canvas.style.width = css.width;
    if (canvas.style.height !== css.height) canvas.style.height = css.height;
  }

  close(): void {
    const first = !this.tunnelEnded && this.deps.main.isOpen;
    this.endWorker();
    this.deps.main.close();
    if (!first) return;
    this.tunnelEnded = true;
    if (this.deps.afterFirstTunnel) this.prime(); // the world is up: the worker is made now, for the next tunnel
  }

  forget(): void {
    this.endWorker();
    this.deps.main.forget();
  }

  release(): void {
    this.endWorker();
    this.deps.main.release();
  }

  /**
   * The tunnel is gone from the screen at once (opacity 0), and the worker stops and clears the canvas. It stays in the page's layout until the clear is
   * reported, so that the cleared frame is presented.
   */
  private endWorker(): void {
    this.workerShows = false;
    this.stalled = false;
    if (this.started === 0) {
      if (this.awaitingClear === 0) this.hide();
    } else if (this.canvas) {
      this.canvas.style.opacity = '0';
      this.canvas.style.display = 'block'; // also after `hide` (acgl2 switched off)
      this.endMount();
    }
    this.sweep();
  }

  /** Tell the worker its mount is over, and wait for the clear. */
  private endMount(): void {
    if (this.started === 0) return;
    this.awaitingClear = this.started;
    this.started = 0;
    this.post({ t: 'end', mount: this.awaitingClear });
  }

  private hide(): void {
    if (!this.canvas) return;
    this.canvas.style.opacity = '0';
    this.canvas.style.display = 'none';
  }

  /** `webglcontextrestored` on the game canvas. */
  contextRestored(): void {
    this.restores++;
    if (this.phase !== 'lost') return;
    this.phase = 'idle';
    this.prime();
  }

  private lose(): void {
    this.drop();
    if (this.restores > this.restoresAtSpawn) { this.prime(); return; } // the main context is already back
    // If only the worker's context was lost, no restore of the game's comes and this is the end of it for the session.
    this.deps.log("[acgl2] portal tunnel worker: its context was lost; the main thread draws the tunnel until the game's context is restored (for the rest of the session if that one was not lost)");
    this.phase = 'lost';
  }

  private fail(reason: string, err?: unknown): void {
    if (this.phase === 'failed' || this.phase === 'disposed') return;
    this.phase = 'failed';
    this.deps.log(`[acgl2] portal tunnel worker: ${reason}; the main thread draws the tunnel for this session`, err);
    this.drop();
  }

  /** The worker and its canvas are gone (a canvas is transferred once). The main thread draws from its next frame, and the overlay goes with that frame. */
  private drop(): void {
    const port = this.port;
    this.port = null;
    try { port?.terminate(); } catch { /* already gone */ }
    this.sentHighRes = null;
    this.pendingHighRes = null;
    this.awaitingClear = 0;
    this.started = 0;
    this.workerShows = false;
    this.stalled = false;
    const canvas = this.canvas;
    this.canvas = null;
    if (!canvas) return;
    // With no tunnel open nothing else will draw: take it down now. Open: the main thread's frame is due, and the canvas goes with it.
    if (!this.deps.main.isOpen) { canvas.remove(); return; }
    this.retired.push(canvas);
  }

  /** Remove the canvases of workers that are gone. */
  private sweep(): void {
    for (const c of this.retired.splice(0)) c.remove();
  }

  /** Page teardown. */
  dispose(): void {
    if (this.phase === 'disposed') return;
    this.drop();
    this.sweep();
    this.phase = 'disposed';
    this.unsubscribe();
    this.unregister();
  }

  private post(message: TunnelPageMessage): void {
    if (!this.port) return;
    try { this.port.postMessage(message); } catch (err) { this.fail('a message could not be sent', err); }
  }

  private stamp(t: number, source: 'worker' | 'main'): void {
    this.stamps.push({ t, source });
    if (this.stamps.length >= FRAMES_KEPT * 2) this.stamps.splice(0, FRAMES_KEPT);
  }
}

/** Every buffer of the collected files, to transfer: `tunnelFiles` made each a private copy. */
function buffersOf(files: TunnelFiles): ArrayBuffer[] {
  return [...files.portal.values(), ...(files.highRes?.values() ?? [])];
}
