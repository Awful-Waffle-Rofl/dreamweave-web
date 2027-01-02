/**
 * One queue of program links per GL context, for a browser without KHR_parallel_shader_compile (Firefox).
 *
 * Such a browser links programs one after another in one shared queue, and any call that needs an answer from the graphics side (a status, a log, a location, a limit, a
 * framebuffer check, a readPixels) waits for the WHOLE queue. So the queue keeps one link in flight at a time (cheap programs may go out as one small group): link,
 * `fenceSync`, `flush`, then poll `clientWaitSync(sync, 0, 0)` from a short timer, never a blocking call. Only when the fence has signalled does the job read its results, and
 * only then is the next link issued. THE RULE for everything else on the context: while `linkInFlight(gl)`, ask the graphics side nothing.
 * The one exception is the queue's own `stir`, which must put state back. It asks for the clear colour, the draw framebuffer binding and the scissor and
 * rasterizer-discard switches: values the page itself set, which Firefox answers from the page's own record (ClientWebGLContext::GetParameter and IsEnabled).
 * NOT the colour mask: Firefox asks the GPU process for that one, which would wait for the link.
 *
 * `submit` never links synchronously, so whatever runs in the same task after it (building the rest of an instance) still has nothing in flight. Nothing depends on
 * requestAnimationFrame: a hidden tab only throttles the timer.
 *
 * With the extension (`parallel`) there is nothing to queue: `submit` issues the link at once, `linkInFlight` is false, and the owner polls COMPLETION_STATUS itself.
 *
 * The queue belongs to the context, not to an `Acgl2`: it can be made (`linkQueueFor`) and fed before the instance exists.
 */

/** Ms between two looks at the fence of the link in flight (a browser clamps a nested timer to 4 ms anyway). */
export const LINK_POLL_MS = 4;
/** The least time between two clears of an unseen canvas while a link is waited for (`stir`). */
export const LINK_STIR_MS = 32;
/** The two blue values `stir` alternates: a clear to the colour already there may be dropped. Alpha stays 0. */
export const LINK_STIR_TINT = 0.01;
/** A program whose measured cost is under this may share a fence with other cheap ones ... */
export const LINK_GROUP_UNDER_MS = 15;
/** ... up to this much measured cost in one group: still far less than one long program. */
export const LINK_GROUP_MAX_MS = 30;
/** A group over this measured cost is LONG: the world's uploads are held while it is in flight (`linkHoldsUploads`). */
export const LINK_LONG_MS = 100;
/** A fence that never signals (a driver fault) stops being waited for after this long; the reads then block once instead of the queue standing still for ever. */
export const LINK_STUCK_MS = 30000;
/** The cost of a program the table does not name: taken as long, so it is linked alone. */
export const LINK_DEFAULT_COST_MS = 150;

/**
 * What each program costs to link, ms, by `ProgramSource` name. THE ONLY cost table: it orders the queue (longest first) and says which links are long.
 * Source: the Firefox link replay of 2026-12-29 (one link at a time, 82 programs, the figures kept outside this repository as `firefox-login/d3/replay-per.json`, keyed to
 * names by `names-programs.json`), the largest of the plain, grade and vivid figures for the name, rounded. Not measured there and taken from a near relative: the gl_DrawID (`Multi`) forms
 * (their plain form), `grass`, `grassBlade`, `grassShell`, `grassPlace`, `grassCover`, `grassBake` (`grassCard`), and the post programs (the replay's post and self-check programs, a few ms).
 */
export const LINK_COST_MS: Readonly<Record<string, number>> = {
  landWater2: 560, grassCard: 379, grass: 379, grassBlade: 379, grassShell: 379, grassPlace: 379, grassCover: 379, grassBake: 379, landWater: 362, land: 245,
  meshSwaySoft: 166, meshSoft: 164, meshFadeSway: 163, meshFade: 161, meshSway: 154, mesh: 154, cellSoft: 145, cell: 141, cellFade: 129,
  particleSoft: 81, particle: 78, sky: 69, horizon: 30, markerSoft: 25, skygrad: 22, veil: 22,
  shadowSway: 14, veilstars: 12, marker: 12, punch: 8, shadow: 7, post: 6, contact: 5,
};

/** The programs the first world frame draws with (the base set, `programSources`): linked before any late feature's. */
const FIRST_FRAME = new Set(['land', 'punch', 'shadow', 'cell', 'particle', 'sky', 'horizon', 'marker', 'contact', 'skygrad', 'veil', 'veilstars']);

/** `meshMultiFade` is costed and ordered as `meshFade`. */
const baseName = (name: string): string => name.replace('Multi', '');
export const linkCostOf = (name: string): number => LINK_COST_MS[baseName(name)] ?? (name.startsWith('post') ? LINK_COST_MS.post! : LINK_DEFAULT_COST_MS);
/** 0 the portal tunnel's program, 1 the first world frame's, 2 everything else. Lower goes first. */
export const linkTierOf = (name: string): number => (name === 'mesh' ? 0 : FIRST_FRAME.has(baseName(name)) ? 1 : 2);

export interface LinkRequest {
  /** The `ProgramSource` name (or `post:...`): the cost table and the order go by it. */
  name: string;
  /** Compile, attach and `linkProgram`. Must ask the graphics side nothing. */
  issue(): void;
  /** The link has finished and nothing is in flight: read the status, the logs, the locations. */
  linked(): void;
  /** `issue` or `linked` threw: settle as a failed link, so nothing waits for this job for ever. Called with nothing in flight. */
  failed?(why: string): void;
  /** The job was cancelled after `issue`: delete what it made. Must ask the graphics side nothing. */
  abandon(): void;
  /** False: made ahead of its user (nobody has claimed it yet); `dispose` deletes it unless `claim` was called. Default true. */
  owned?: boolean;
}

export interface LinkJob {
  readonly request: LinkRequest;
  readonly tier: number;
  readonly cost: number;
  readonly seq: number;
  state: 'waiting' | 'linking' | 'done' | 'cancelled';
  owned: boolean;
  /** What `issue` threw; the job fails when its turn's fence has signalled. */
  error?: string;
}

/** The clock and the timer (tests pass their own, so nothing waits). */
export interface LinkTimers {
  now(): number;
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const PAGE_TIMERS: LinkTimers = {
  now: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); },
};

/**
 * Nobody can see this canvas: it is not in the page, or the page hides it (itself or through a parent, `visibility` or `display`). An OffscreenCanvas cannot
 * say (one handed over from a canvas of the page is on screen, and nothing on it tells), so it counts as seen, as does anything else that does not know.
 */
function unseen(canvas: Partial<HTMLCanvasElement> | undefined): boolean {
  if (!canvas || canvas.isConnected === undefined) return false;
  if (!canvas.isConnected || canvas.style?.visibility === 'hidden') return true;
  return canvas.checkVisibility?.({ visibilityProperty: true, checkVisibilityCSS: true } as CheckVisibilityOptions) === false;
}

export interface LinkQueueOptions {
  /** The context has KHR_parallel_shader_compile. Omitted: the queue asks the context (a queue made before anything was linked). */
  parallel?: boolean;
  timers?: LinkTimers;
}

export class LinkQueue {
  readonly parallel: boolean;
  private timers: LinkTimers;
  private waiting: LinkJob[] = [];
  private flight: LinkJob[] = [];
  private sync: WebGLSync | null = null;
  private flightCost = 0;
  private since = 0;
  private timer: unknown = null;
  private seq = 0;
  private quiet: Array<() => void> = [];
  /** Jobs made ahead of their user (`owned: false`) that nobody has claimed. */
  private readonly unclaimed = new Set<LinkJob>();
  private missedListener: (() => void) | null = null;
  private missedPending = false;
  /** While it answers true the queue links the longest first, whatever its tier (the front door: nothing is waiting for the tunnel yet). */
  longestFirst: (() => boolean) | null = null;
  /** While it answers true the shortest go out first, whatever their tier (the front door's figure waits for a turn). Wins over `longestFirst`. */
  shortestFirst: (() => boolean) | null = null;
  /** The highest tier (`linkTierOf`) that may go out now; 0 keeps back everything but the portal tunnel's program. Absent: all of them. */
  topTier: (() => number) | null = null;
  /** While it answers true the canvas counts as unseen for `stir`: something opaque lies over it and nothing has been drawn on it. */
  covered: (() => boolean) | null = null;
  /** While it answers true nothing further is dispatched (the front door's preview holds a lease): a link in flight still finishes. */
  hold: (() => boolean) | null = null;
  /** Fences made, for tests and reports. */
  groups = 0;
  private stirredAt = 0;
  /** The blue the last stir left in the canvas's own buffer (0: nothing of ours is there). */
  private tint = 0;

  constructor(private readonly gl: WebGL2RenderingContext, options: LinkQueueOptions = {}) {
    this.parallel = options.parallel ?? gl.getExtension('KHR_parallel_shader_compile') != null;
    this.timers = options.timers ?? PAGE_TIMERS;
  }

  /** A link has been issued and its fence has not been seen to signal. */
  get inFlight(): boolean { return this.flight.length > 0; }
  /** The link in flight is a long one. */
  get longInFlight(): boolean { return this.flight.length > 0 && this.flightCost > LINK_LONG_MS; }
  /** Anything in flight or waiting. */
  get busy(): boolean { return this.flight.length > 0 || this.waiting.length > 0; }

  submit(request: LinkRequest): LinkJob {
    const job: LinkJob = { request, tier: linkTierOf(request.name), cost: linkCostOf(request.name), seq: this.seq++, state: 'waiting', owned: request.owned !== false };
    if (!job.owned) this.unclaimed.add(job);
    if (this.parallel) { job.state = 'linking'; request.issue(); return job; }
    this.waiting.push(job);
    this.schedule(0);
    return job;
  }

  /** The user of a job made ahead of it has it now: `dispose` leaves it alone. */
  claim(job: LinkJob): void { job.owned = true; this.unclaimed.delete(job); }

  /** Drop a job: one still waiting makes nothing, one issued and not yet read is abandoned. A read one is its owner's to delete. */
  cancel(job: LinkJob): void {
    this.unclaimed.delete(job);
    if (job.state === 'waiting') {
      job.state = 'cancelled';
      const i = this.waiting.indexOf(job);
      if (i >= 0) this.waiting.splice(i, 1);
    } else if (job.state === 'linking') {
      job.state = 'cancelled';
      job.request.abandon(); // the link goes on in the browser's queue: its fence is still waited for
    }
  }

  /** Run `fn` at the first moment nothing is in flight (now, if nothing is): the only time a caller may ask the graphics side something. No link is issued before it returns. */
  whenQuiet(fn: () => void): void {
    if (!this.inFlight) { fn(); return; }
    this.quiet.push(fn);
  }

  /** Who wants to hear of a readback that was refused (the host redraws its offscreen views). One listener. */
  onMissedRead(fn: (() => void) | null): void { this.missedListener = fn; }

  /** A readback was refused because of a link in flight: tell the listener at the first moment nothing is, whether or not a frame is ever drawn in between. */
  missedRead(): void {
    if (this.missedPending) return;
    this.missedPending = true;
    this.whenQuiet(this.tellMissed);
  }

  private readonly tellMissed = (): void => { this.missedPending = false; this.missedListener?.(); };

  /** Run `fn` from the queue's timer at the next moment nothing is in flight: never inside the caller. */
  soon(fn: () => void): void {
    this.quiet.push(fn);
    this.schedule(0);
  }

  /** The context was lost: every job, fence and program is gone. No GL call. */
  reset(): void {
    if (this.timer !== null) { this.timers.clear(this.timer); this.timer = null; }
    for (const j of this.waiting) j.state = 'cancelled';
    for (const j of this.flight) j.state = 'cancelled';
    this.waiting = []; this.flight = []; this.quiet = []; this.sync = null; this.flightCost = 0; this.missedPending = false; this.tint = 0;
    this.unclaimed.clear();
  }

  /** Delete the programs nobody claimed. The jobs that have an owner stay (their owner cancels them). */
  dispose(): void {
    for (const job of [...this.unclaimed]) {
      if (job.state === 'done') { job.state = 'cancelled'; job.request.abandon(); this.unclaimed.delete(job); } else this.cancel(job);
    }
  }

  /**
   * Give the context something to do while a link is waited for, on a canvas nobody sees.
   *
   * Measured in Firefox (2026-12-29, at the front door): with nothing new drawn on the page, a finished fence was reported about 1.1 s late, after every link.
   * A flush, the flush bit, more fences, polling from requestAnimationFrame and a CSS animation did not change that. A clear of the waiting context with a
   * colour other than the one before, at most every 32 ms, removed the delay without blocking when its canvas was unseen; on a visible canvas it stalled frames
   * behind a long link (and would wipe the picture). Why it helps is not known.
   */
  private stir(): void {
    const now = this.timers.now();
    if (now - this.stirredAt < LINK_STIR_MS) return;
    this.stirredAt = now; // before the look at the canvas, which a browser may answer by bringing its styles up to date
    if (!this.hidden()) return;
    this.clearCanvas(this.tint === 0 ? LINK_STIR_TINT : 0);
  }

  private hidden(): boolean { return this.covered?.() === true || unseen(this.gl.canvas as Partial<HTMLCanvasElement> | undefined); }

  /** Nothing is waited for: leave the buffer as an untouched one is, so that no tint is there when the canvas is shown. */
  private unstir(): void {
    if (this.tint === 0) return;
    if (this.hidden()) this.clearCanvas(0);
    this.tint = 0; // a canvas shown meanwhile draws over it
  }

  /** Clear the canvas's own buffer past a scissor test or rasterizer discard left on, and put all of it back. A colour mask left off still masks (not asked). */
  private clearCanvas(blue: number): void {
    const gl = this.gl;
    const target = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const colour = gl.getParameter(gl.COLOR_CLEAR_VALUE) as Float32Array;
    const scissor = gl.isEnabled(gl.SCISSOR_TEST), discard = gl.isEnabled(gl.RASTERIZER_DISCARD);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    if (scissor) gl.disable(gl.SCISSOR_TEST);
    if (discard) gl.disable(gl.RASTERIZER_DISCARD);
    gl.clearColor(0, 0, blue, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.clearColor(colour[0]!, colour[1]!, colour[2]!, colour[3]!);
    if (discard) gl.enable(gl.RASTERIZER_DISCARD);
    if (scissor) gl.enable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target);
    this.tint = blue;
  }

  private schedule(ms: number): void {
    if (this.timer === null) this.timer = this.timers.set(this.pump, ms);
  }

  private readonly pump = (): void => {
    this.timer = null;
    const gl = this.gl;
    if (gl.isContextLost?.()) { this.reset(); return; }
    if (this.flight.length > 0) {
      this.stir();
      const sync = this.sync!;
      if (gl.clientWaitSync(sync, 0, 0) === gl.TIMEOUT_EXPIRED && this.timers.now() - this.since < LINK_STUCK_MS) { this.schedule(LINK_POLL_MS); return; }
      gl.deleteSync(sync);
      const done = this.flight;
      this.flight = []; this.sync = null; this.flightCost = 0;
      for (const job of done) {
        if (job.state !== 'linking') continue; // cancelled meanwhile, maybe by the read of a job before it
        job.state = 'done';
        let error = job.error;
        if (error === undefined) {
          try { job.request.linked(); } catch (e) { console.warn(`[acgl2] reading the link of ${job.request.name} threw`, e); error = `reading the link of ${job.request.name} threw: ${String(e)}`; }
        }
        if (error !== undefined) { try { job.request.failed?.(error); } catch (e) { console.warn(`[acgl2] failing the link of ${job.request.name} threw`, e); } }
      }
    }
    if (this.quiet.length > 0) {
      const quiet = this.quiet;
      this.quiet = [];
      for (const fn of quiet) { try { fn(); } catch (e) { console.warn('[acgl2] a link-queue callback threw', e); } }
    }
    this.dispatch();
    if (this.flight.length === 0) this.unstir();
  };

  private dispatch(): void {
    if (this.flight.length > 0 || this.waiting.length === 0) return;
    if (this.hold?.() === true) { this.schedule(LINK_POLL_MS); return; }
    const gl = this.gl;
    const short = this.shortestFirst?.() === true, byCost = short || this.longestFirst?.() === true, top = this.topTier?.() ?? Infinity;
    this.waiting.sort((a, b) => Number(a.tier > top) - Number(b.tier > top) || (byCost ? 0 : a.tier - b.tier) || (short ? a.cost - b.cost : b.cost - a.cost) || a.seq - b.seq);
    if (this.waiting[0]!.tier > top) { this.schedule(LINK_POLL_MS); return; }
    let n = 1, cost = this.waiting[0]!.cost;
    if (cost < LINK_GROUP_UNDER_MS) {
      while (n < this.waiting.length && this.waiting[n]!.cost < LINK_GROUP_UNDER_MS && cost + this.waiting[n]!.cost <= LINK_GROUP_MAX_MS) cost += this.waiting[n++]!.cost;
    }
    for (const job of this.waiting.splice(0, n)) {
      job.state = 'linking';
      this.flight.push(job);
      try { job.request.issue(); } catch (e) { console.warn(`[acgl2] issuing the link of ${job.request.name} threw`, e); job.error = `issuing the link of ${job.request.name} threw: ${String(e)}`; }
    }
    this.flightCost = cost;
    this.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (this.sync === null) { this.reset(); return; } // only a lost context makes no fence
    gl.flush();
    this.groups++;
    this.since = this.timers.now();
    this.schedule(LINK_POLL_MS);
  }
}

const queues = new WeakMap<WebGL2RenderingContext, LinkQueue>();

/** The context's queue, made on first ask. `options` only count for the ask that makes it. */
export function linkQueueFor(gl: WebGL2RenderingContext, options?: LinkQueueOptions): LinkQueue {
  let q = queues.get(gl);
  if (q === undefined) queues.set(gl, q = new LinkQueue(gl, options));
  return q;
}

/** The context's queue if one was made; never makes one (and so asks the context nothing). */
export function peekLinkQueue(gl: WebGL2RenderingContext): LinkQueue | null { return queues.get(gl) ?? null; }

/** The queue links must wait in: the context's, when it has no parallel compile. Null: link and read at once, as always. */
export function deferredLinks(gl: WebGL2RenderingContext): LinkQueue | null {
  const q = queues.get(gl);
  return q !== undefined && !q.parallel ? q : null;
}

/** A link is in flight on this context: ask the graphics side NOTHING until it is not. Allocates nothing (asked every frame). */
export function linkInFlight(gl: WebGL2RenderingContext): boolean { return queues.get(gl)?.inFlight === true; }

/** A LONG link is in flight: hold the world's texture and buffer uploads (an upload meanwhile stalls the page for hundreds of ms). */
export function linkHoldsUploads(gl: WebGL2RenderingContext): boolean { return queues.get(gl)?.longInFlight === true; }

/** How many of the main-thread tunnel's own frames may be unfinished at once. */
const PACED_FRAMES = 2;

/** Keeps a drawer's frames from piling up behind a link: a fence per frame drawn while one is in flight, and no new frame while two have not signalled. */
export class FramePacer {
  private readonly fences: Array<WebGLSync | null> = new Array<WebGLSync | null>(PACED_FRAMES).fill(null);

  /** False: two of the frames drawn are still unfinished; skip this one. */
  due(gl: WebGL2RenderingContext): boolean {
    let open = 0;
    for (let i = 0; i < PACED_FRAMES; i++) {
      const f = this.fences[i]!;
      if (f === null) continue;
      if (gl.clientWaitSync(f, 0, 0) === gl.TIMEOUT_EXPIRED) { open++; continue; }
      gl.deleteSync(f);
      this.fences[i] = null;
    }
    return open < PACED_FRAMES;
  }

  /** A frame was drawn: fence it, if a link is in flight. */
  drawn(gl: WebGL2RenderingContext): void {
    if (!linkInFlight(gl)) return;
    for (let i = 0; i < PACED_FRAMES; i++) {
      if (this.fences[i] !== null) continue;
      this.fences[i] = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      return;
    }
  }

  /** The context was lost (its fences with it), or the owner is going away. */
  reset(): void { this.fences.fill(null); }
}
