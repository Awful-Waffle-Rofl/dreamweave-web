/**
 * Sharp text, part 3: what VectorFontRenderer needs from the browser, behind one small interface so a test can
 * stand in for it: the device pixel ratio and its changes, whether the bundled faces finished loading, a canvas
 * to create, and a measure of how wide the browser's own font draws a character.
 */
import { loadVectorFaces } from './faces.js';

export interface VectorTextEnv {
  /** The current device pixel ratio (browser zoom and display scaling both move it). Always finite and positive. */
  dpr(): number;
  /** Run `cb` whenever the device pixel ratio changes; returns the unsubscribe. */
  watchDpr(cb: () => void): () => void;
  /** True once the bundled faces have settled (loaded, failed or timed out): only then is a measure of them final. */
  facesReady(): boolean;
  /** Run `cb` once the faces become ready (never when they already are); asking also starts the load. Returns the unsubscribe. */
  watchFaces(cb: () => void): () => void;
  /** A new canvas element. */
  createCanvas(): HTMLCanvasElement;
  /** The advance, in CSS px, the browser draws `text` with at `cssFont` (a CSS `font` shorthand); 0 when it cannot say. */
  nativeAdvance(cssFont: string, text: string): number;
}

/** The pieces of `window` the browser env reads, so a test can hand it a fake. */
export interface BrowserEnvHost {
  readonly devicePixelRatio?: number;
  matchMedia?: (query: string) => {
    addEventListener(type: 'change', l: () => void): void;
    removeEventListener(type: 'change', l: () => void): void;
  };
  readonly document?: Document;
}

function sanitizeDpr(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 1;
}

/** The env for a real window (or a test's fake of one). */
export function createBrowserVectorTextEnv(host: BrowserEnvHost): VectorTextEnv {
  const dprWatchers = new Set<() => void>();
  const faceWatchers = new Set<() => void>();
  let armed = false;
  let faces = false;
  let loading = false;
  let measureCtx: CanvasRenderingContext2D | null | undefined;

  const dpr = (): number => sanitizeDpr(host.devicePixelRatio);

  /**
   * `(resolution: Ndppx)` matches only while the ratio is N, so its `change` fires when the ratio moves. The query
   * is armed again with the NEW ratio after every change (a one-shot listener on the old query would go quiet).
   */
  const armDprWatch = (): void => {
    if (armed || typeof host.matchMedia !== 'function') return;
    let mql: ReturnType<NonNullable<BrowserEnvHost['matchMedia']>>;
    try {
      mql = host.matchMedia(`(resolution: ${dpr()}dppx)`);
    } catch {
      return;
    }
    armed = true;
    const onChange = (): void => {
      mql.removeEventListener('change', onChange);
      armed = false;
      for (const cb of [...dprWatchers]) {
        try { cb(); } catch (e) { console.warn('[AC] dpr watcher failed:', e); }
      }
      if (dprWatchers.size > 0) armDprWatch();
    };
    mql.addEventListener('change', onChange);
  };

  const startFaceLoad = (): void => {
    if (loading || faces) return;
    const doc = host.document;
    if (!doc) return;
    loading = true;
    void loadVectorFaces(doc).then(() => {
      faces = true;
      for (const cb of [...faceWatchers]) {
        try { cb(); } catch (e) { console.warn('[AC] face watcher failed:', e); }
      }
      faceWatchers.clear();
    });
  };

  return {
    dpr,
    watchDpr(cb) {
      dprWatchers.add(cb);
      armDprWatch();
      return () => { dprWatchers.delete(cb); };
    },
    facesReady: () => faces,
    watchFaces(cb) {
      if (!faces) {
        faceWatchers.add(cb);
        startFaceLoad();
      }
      return () => { faceWatchers.delete(cb); };
    },
    createCanvas: () => (host.document ?? document).createElement('canvas'),
    nativeAdvance(cssFont, text) {
      if (measureCtx === undefined) {
        try { measureCtx = (host.document ?? document).createElement('canvas').getContext('2d'); } catch { measureCtx = null; }
      }
      if (!measureCtx) return 0;
      measureCtx.font = cssFont;
      const w = measureCtx.measureText(text).width;
      return Number.isFinite(w) ? w : 0;
    },
  };
}

let shared: VectorTextEnv | null = null;

/** The one env of this page: `window`, shared by every VectorFontRenderer so a page holds one dpr listener. */
export function browserVectorTextEnv(): VectorTextEnv {
  return (shared ??= createBrowserVectorTextEnv(globalThis as unknown as BrowserEnvHost));
}
