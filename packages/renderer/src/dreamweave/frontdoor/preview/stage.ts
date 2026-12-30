/**
 * DreamWeave front door preview: the standalone acgl2 instance behind the paper doll.
 *
 * The front door runs before login and before the game engine, so there is no world frame, no landscape and no cell file: the dats are resident (the chargen set, or the
 * player's own portal.dat layered over it) and nothing else. acgl2 attaches to exactly that: a hidden GL canvas of its own, a portal source that holds what is resident
 * (every other file arrives on demand), a cell source with no files and a stub region (no terrain textures, no sky groups), which is enough for a dynamic band and so for
 * viewports (tests/verify-acgl2-standalone-preview.ts pins it). The doll is one creature view on it (`CreatureViewsHost`, dreamweave/acgl2/creatureViews.ts): it draws into the hidden
 * canvas's own multisampled framebuffer and the page's 2D canvas takes it with `drawImage` (the in-game creature views draw offscreen and read back). No three.js anywhere: a stage that cannot start leaves the doll absent and the kit says so.
 *
 * The acgl2 module is loaded lazily (the same dynamic import the world's switch uses), so the front door pays for it only when a doll is shown.
 */
import type { DoorLease } from '../doorLinks.js';
import { CreatureViewsHost, type Acgl2ViewportSetLike, type CreatureView, type ViewParticlesLike } from '../../acgl2/creatureViews.js';
import type { FeedAppearance } from '../../acgl2/objectFeed.js';
import { dollProgramsOn } from '../../perf/perfSwitch.js';

/** What the kit needs of the stage. */
export interface PreviewStage {
  /** The doll's view (a new one each call: the kit keeps it while it is open), or null when the stage cannot draw one. */
  open(): CreatureView | null;
  /** The GL context is lost right now. */
  readonly lost: boolean;
  /** Free the instance, its viewports and its GL context. Idempotent. */
  dispose(): void;
}

/** What the stage tells the kit. */
export interface StageHooks {
  /** Taken before a restored context is asked anything, and given back once its programs are linked again (frontdoor/doorLinks.ts). */
  turn?(): DoorLease;
  onLost(): void;
  /** The device is back and the instance rebuilt (the kit redraws). */
  onRestored(): void;
  /** Aborted when the kit is disposed: a stage still waiting for its programs gives up (the factory rejects). */
  signal?: AbortSignal;
}

/** The dat reads the stage's instance makes: the preview's resident DAT. */
export interface StageDats {
  getFileData(id: number): ArrayBuffer | null;
  hasFile(id: number): boolean;
}

export type StageFactory = (dats: StageDats, hooks: StageHooks) => Promise<PreviewStage>;

/** The smallest region `attachDats` touches: no terrain texture merge and no sky groups (a viewport-only host has neither). */
const STUB_REGION = { terrainInfo: { landSurfaces: { texMerge: null } }, skyInfo: null };
const NO_CELLS = { getFileData: (): ArrayBuffer | null => null };

/** The slice of the real `Acgl2` the stage reads. */
interface Acgl2Like {
  readonly health: { ok: boolean; reason?: string };
  readonly viewports?: Acgl2ViewportSetLike | null;
  readonly appearance?: { set(h: number, input: FeedAppearance | null): boolean; complete?(h: number): boolean } | null;
  readonly particles?: ViewParticlesLike | null;
  /** Queue mode: the constructor did not wait for the links; `onCoreReady` says when they are read. */
  readonly linksAsync?: boolean;
  onCoreReady?(fn: (failure: string | null) => void): void;
  programsReady?(): boolean;
  finishPrograms(): string | null;
  attachDats(dats: unknown): unknown;
  restoreContext(): void;
  invalidateGlState(): void;
  dispose(): void;
}

/**
 * The context attributes of the stage's hidden canvas: `antialias` because the doll is drawn into the default framebuffer and the 2D canvas takes that with `drawImage`
 * (the multisampled target), `premultipliedAlpha` because the image target holds premultiplied colour over a transparent clear, which is what such a canvas composites.
 */
export const STAGE_CONTEXT_ATTRIBUTES = { alpha: true, antialias: true, depth: true, premultipliedAlpha: true } as const;

/** What the stage's canvas creation yields: the canvas, its context, and the canvas again as `present` only when the browser GRANTED a multisampled default framebuffer. */
export interface StageCanvas {
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;
  /** The canvas the doll may be drawn into and taken from with `drawImage`, or undefined (the offscreen target and its own multisampling are used instead). */
  readonly present: HTMLCanvasElement | undefined;
}

/**
 * The hidden GL canvas. `antialias: true` is a request: a browser may return a context without it (software GL, a blocklisted GPU), and the default framebuffer would then
 * be single-sample with stair-stepped edges. Only a context whose `getContextAttributes().antialias` reads back true is used for the direct draw; any other takes the
 * offscreen path, whose multisample renderbuffers do not depend on the browser's grant (`ViewportOffscreen`, with its own MAX_SAMPLES fallback).
 */
export function createStageCanvas(doc: Pick<Document, 'createElement'>, warn: (msg: string) => void = (m) => console.warn(m)): StageCanvas {
  const canvas = doc.createElement('canvas');
  canvas.width = 1; canvas.height = 1;
  const gl = canvas.getContext('webgl2', { ...STAGE_CONTEXT_ATTRIBUTES }) as WebGL2RenderingContext | null;
  if (!gl) throw new Error('WebGL2 is not available');
  const granted = gl.getContextAttributes?.()?.antialias === true;
  if (!granted) warn('[frontdoor preview] the browser did not grant an antialiased context; the doll draws offscreen and reads back (multisampled by its own target)');
  return { canvas, gl, present: granted ? canvas : undefined };
}

/** The stage over an injected document and core loader (tests pass fakes; `createStandaloneStage` passes the page's and the lazy import). */
export async function buildStage(
  doc: Pick<Document, 'createElement'>,
  loadCore: () => Promise<{ Acgl2: new (o: { gl: WebGL2RenderingContext; dynamicParts: unknown; family?: 'viewport'; linkQueue?: boolean }) => unknown; RECOMMENDED_DYNAMIC_PARTS: unknown }>,
  dats: StageDats,
  hooks: StageHooks,
  warn?: (msg: string) => void,
  /** Build the viewport programs only and wait for them without blocking (`?dollprograms`); false: the whole family, waited for in place. */
  viewportOnly: boolean = dollProgramsOn(),
): Promise<PreviewStage> {
  const { canvas, gl, present } = createStageCanvas(doc, warn);
  const m = await loadCore();
  let a: Acgl2Like | undefined;
  try {
    if (hooks.signal?.aborted) throw new Error(CLOSED_WHILE_BUILDING);
    a = new m.Acgl2({ gl, dynamicParts: m.RECOMMENDED_DYNAMIC_PARTS, ...(viewportOnly ? { family: 'viewport' as const, linkQueue: true } : {}) }) as unknown as Acgl2Like;
    if (!a.health.ok) throw new Error(a.health.reason ?? 'unhealthy GL core');
    if (viewportOnly) await programsLinked(a, gl, canvas, hooks.signal);
    const link = a.finishPrograms();
    if (link || !a.health.ok) throw new Error(`program link failed: ${link ?? a.health.reason ?? 'unknown'}`);
    a.attachDats({ portal: dats, cell: NO_CELLS, region: STUB_REGION });
    if (!a.viewports) throw new Error('the acgl2 core has no viewports');
  } catch (e) {
    loseContext(gl);
    try { a?.dispose(); } catch { /* tearing down: a lost context answers nothing, and the links still queued are dropped */ }
    throw e;
  }
  return wrapInstance(a, gl, canvas, hooks, present);
}

const CLOSED_WHILE_BUILDING = 'the preview was closed while the stage was being built';
/** Ms between two looks at a parallel compile (a context without the extension tells us through `onCoreReady` instead). */
const PARALLEL_POLL_MS = 4;

/**
 * Wait, with the page running, for the instance's program links to finish (well or badly: `finishPrograms` then answers without blocking). Rejects when the context
 * is lost or the preview is closed meanwhile: the link queue of a lost context drops its jobs and calls nobody.
 */
function programsLinked(a: Acgl2Like, gl: WebGL2RenderingContext, events: EventTarget, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    const end = (why?: string): void => {
      if (over) return;
      over = true;
      if (timer !== undefined) clearTimeout(timer);
      events.removeEventListener('webglcontextlost', onLost);
      signal?.removeEventListener('abort', onAbort);
      if (why === undefined) resolve(); else reject(new Error(why));
    };
    const onLost = (): void => end('the GL context was lost while the programs were linking');
    const onAbort = (): void => end(CLOSED_WHILE_BUILDING);
    events.addEventListener('webglcontextlost', onLost);
    signal?.addEventListener('abort', onAbort);
    if (gl.isContextLost()) { onLost(); return; }
    if (signal?.aborted) { onAbort(); return; }
    if (a.linksAsync) { a.onCoreReady!(() => end()); return; }
    const poll = (): void => { if (a.programsReady!()) end(); else timer = setTimeout(poll, PARALLEL_POLL_MS); };
    poll();
  });
}

/** The default stage: a hidden canvas with its own WebGL2 context, an `Acgl2` on it, the dats attached. Throws (a reason the kit reports) when it cannot be built. */
export const createStandaloneStage: StageFactory = async (dats, hooks) => {
  if (typeof document === 'undefined') throw new Error('no document');
  return buildStage(document, () => import('@ac/acgl2') as never, dats, hooks);
};

function loseContext(gl: WebGL2RenderingContext): void {
  try { gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch { /* already gone */ }
}

/** Wrap a built instance as a stage (exported for tests that pass a fake instance and context). */
export function wrapInstance(
  a: Acgl2Like,
  gl: Pick<WebGL2RenderingContext, 'isContextLost'> & Partial<Pick<WebGL2RenderingContext, 'getExtension'>>,
  events: EventTarget,
  hooks: StageHooks,
  /** The hidden GL canvas, when the doll may be drawn straight into it and taken by the 2D canvas with `drawImage` (no readback); absent = offscreen target and `readPixels`. */
  present?: HTMLCanvasElement,
): PreviewStage {
  let instance: Acgl2Like | null = a;
  let dead = false;
  let disposed = false;
  /** A restored context whose programs are still linking (queue mode): treated as lost until they are read. */
  let relinking = false;
  const views = new CreatureViewsHost({
    instance: () => instance as never,
    wanted: () => !dead,
    contextLost: () => relinking || gl.isContextLost(),
    presentCanvas: present ? (w, h) => { if (present.width !== w) present.width = w; if (present.height !== h) present.height = h; return present; } : undefined,
    log: (msg, err) => { console.warn(msg, err); },
  });
  /** The turn a restore under way holds; a new loss, a failure or the end gives it back. */
  let turn: DoorLease | null = null;
  const give = (): void => { turn?.release(); turn = null; };
  const onLost = (e: Event): void => { e.preventDefault(); give(); hooks.onLost(); };
  const failRestore = (err: unknown): void => {
    console.warn('[frontdoor preview] acgl2 could not restore its context; the doll stays empty', err);
    dead = true; // every view now answers false: the doll is absent
    relinking = false; // nothing is waited for any more
    views.closeAll(false);
    instance = null;
  };
  const restored = (inst: Acgl2Like): void => {
    relinking = false;
    try {
      const link = inst.finishPrograms();
      if (link) throw new Error(`program link failed after restore: ${link}`);
    } catch (err) { failRestore(err); }
    hooks.onRestored();
    give();
  };
  const restore = (inst: Acgl2Like): void => {
    try { inst.restoreContext(); } catch (err) { failRestore(err); hooks.onRestored(); give(); return; }
    if (!inst.linksAsync) { restored(inst); return; }
    relinking = true;
    inst.onCoreReady!(() => { if (!disposed) restored(inst); });
  };
  const onRestored = (): void => {
    const inst = instance;
    if (!inst) return;
    give();
    const mine = turn = hooks.turn?.() ?? null;
    if (mine === null || mine.now) { restore(inst); return; }
    relinking = true; // nothing is drawn on the context until it has been restored
    void mine.granted.then(() => { if (!disposed && turn === mine) { relinking = false; restore(inst); } });
  };
  events.addEventListener('webglcontextlost', onLost);
  events.addEventListener('webglcontextrestored', onRestored);
  return {
    open: () => views.open('chargen'),
    get lost() { return relinking || gl.isContextLost(); },
    dispose() {
      if (disposed) return;
      disposed = true;
      dead = true;
      give();
      events.removeEventListener('webglcontextlost', onLost);
      events.removeEventListener('webglcontextrestored', onRestored);
      views.closeAll(true);
      const inst = instance;
      instance = null;
      try { inst?.dispose(); } catch { /* tearing down */ }
      try { gl.getExtension?.('WEBGL_lose_context')?.loseContext(); } catch { /* already gone */ }
    },
  };
}
