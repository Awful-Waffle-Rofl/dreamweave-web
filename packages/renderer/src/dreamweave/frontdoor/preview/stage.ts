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
import { CreatureViewsHost, type Acgl2ViewportSetLike, type CreatureView, type ViewParticlesLike } from '../../acgl2/creatureViews.js';
import type { FeedAppearance } from '../../acgl2/objectFeed.js';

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
  onLost(): void;
  /** The device is back and the instance rebuilt (the kit redraws). */
  onRestored(): void;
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
  finishPrograms(): string | null;
  attachDats(dats: unknown): unknown;
  restoreContext(): void;
  invalidateGlState(): void;
  dispose(): void;
}

/** The default stage: a hidden canvas with its own WebGL2 context, an `Acgl2` on it, the dats attached. Throws (a reason the kit reports) when it cannot be built. */
export const createStandaloneStage: StageFactory = async (dats, hooks) => {
  if (typeof document === 'undefined') throw new Error('no document');
  const canvas = document.createElement('canvas');
  canvas.width = 1; canvas.height = 1;
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: true /* the doll draws into the default framebuffer, which is the multisampled target the 2D canvas then takes with drawImage */, depth: true, premultipliedAlpha: true }) as WebGL2RenderingContext | null;
  if (!gl) throw new Error('WebGL2 is not available');
  const m = await import('@ac/acgl2');
  let a: Acgl2Like;
  try {
    a = new m.Acgl2({ gl, dynamicParts: m.RECOMMENDED_DYNAMIC_PARTS }) as unknown as Acgl2Like;
    if (!a.health.ok) throw new Error(a.health.reason ?? 'unhealthy GL core');
    const link = a.finishPrograms();
    if (link || !a.health.ok) throw new Error(`program link failed: ${link ?? a.health.reason ?? 'unknown'}`);
    a.attachDats({ portal: dats, cell: NO_CELLS, region: STUB_REGION });
    if (!a.viewports) throw new Error('the acgl2 core has no viewports');
  } catch (e) {
    loseContext(gl);
    throw e;
  }
  return wrapInstance(a, gl, canvas, hooks, canvas);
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
  const views = new CreatureViewsHost({
    instance: () => instance as never,
    wanted: () => !dead,
    contextLost: () => gl.isContextLost(),
    resetState: () => undefined, // nothing else draws on this context
    presentCanvas: present ? (w, h) => { if (present.width !== w) present.width = w; if (present.height !== h) present.height = h; return present; } : undefined,
    log: (msg, err) => { console.warn(msg, err); },
  });
  const onLost = (e: Event): void => { e.preventDefault(); hooks.onLost(); };
  const onRestored = (): void => {
    const inst = instance;
    if (!inst) return;
    try {
      inst.restoreContext();
      const link = inst.finishPrograms();
      if (link) throw new Error(`program link failed after restore: ${link}`);
    } catch (err) {
      console.warn('[frontdoor preview] acgl2 could not restore its context; the doll stays empty', err);
      dead = true; // every view now answers false: the doll is absent
      views.closeAll(false);
      instance = null;
    }
    hooks.onRestored();
  };
  events.addEventListener('webglcontextlost', onLost);
  events.addEventListener('webglcontextrestored', onRestored);
  return {
    open: () => views.open('chargen'),
    get lost() { return gl.isContextLost(); },
    dispose() {
      if (disposed) return;
      disposed = true;
      dead = true;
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
