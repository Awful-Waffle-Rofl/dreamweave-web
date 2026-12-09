/**
 * Browser-zoom warning for the front door's Start and Character select screens. The game's canvas-drawn panels
 * (chat, attributes, books) use a bitmap font that looks blurry when the page is not at 100% zoom.
 *
 * Detection is a heuristic: in Chromium and Edge `outerWidth` ignores page zoom while `innerWidth` shrinks or
 * grows with it, so outer / inner approximates the zoom. A docked devtools or side panel also changes the ratio,
 * usually to a value that is not a zoom step, so the ratio only counts when it sits within 0.015 of a standard
 * browser zoom step. A panel whose width lands the ratio within 1.5% of a step can still trigger it. A false
 * negative (Firefox, where the ratio can stay near 1) is acceptable; a false positive is the worse failure.
 */
import { ZOOM_COPY } from './copy.js';
import { message } from './kit.js';

/** The zoom steps browsers offer (Chromium list, plus 0.33 and 0.67 which Firefox and older Chromium use). */
export const ZOOM_STEPS: readonly number[] = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

const NOT_100 = 0.05;
const STEP_TOLERANCE = 0.015;
/**
 * zoomPctOf only: the snap tolerance also grows with the step, to this share of it (the larger of the two applies). A fixed window frame (a
 * few px of non-client width in outerWidth) skews outer / inner by a CONSTANT share, about 1.3% at a 1280 px window, so at 3x the ratio reads
 * 3.04 (0.038 off): an absolute 0.015 would round that to 305%, and 5.0625 at 5x to nothing. isZoomed keeps the absolute tolerance on purpose
 * (a false positive on a docked panel is the worse failure there; the telemetry field only needs the nearest step).
 */
const STEP_REL_TOLERANCE = 0.015;
/** Floating-point slack so a ratio exactly on a boundary (0.95, 1.235) is decided the same way everywhere. */
const EPS = 1e-9;

export interface WidthSource { outerWidth?: number; innerWidth?: number }

/** outerWidth / innerWidth, or null when either is missing, zero or not finite. */
export function estimateZoom(w: WidthSource): number | null {
  const o = w.outerWidth;
  const i = w.innerWidth;
  if (typeof o !== 'number' || typeof i !== 'number' || !Number.isFinite(o) || !Number.isFinite(i) || o <= 0 || i <= 0) return null;
  return o / i;
}

/** True only for an estimate at least 5% off 100% that also sits within 0.015 of a standard zoom step. */
export function isZoomed(est: number | null): boolean {
  if (est === null || !Number.isFinite(est)) return false;
  if (Math.abs(est - 1) < NOT_100 - EPS) return false;
  return ZOOM_STEPS.some((s) => Math.abs(est - s) <= STEP_TOLERANCE + EPS);
}

/**
 * The browser zoom as an integer percent: a standard step's exact percent when the estimate sits within the step
 * tolerance (the larger of 0.015 and 1.5% of the step), otherwise rounded to the nearest 5%. Null for a missing or non-finite estimate, or one outside 25..500.
 */
export function zoomPctOf(est: number | null): number | null {
  if (est === null || !Number.isFinite(est)) return null;
  let nearest = ZOOM_STEPS[0]!;
  for (const s of ZOOM_STEPS) if (Math.abs(est - s) < Math.abs(est - nearest)) nearest = s;
  const tolerance = Math.max(STEP_TOLERANCE, nearest * STEP_REL_TOLERANCE);
  const pct = Math.abs(est - nearest) <= tolerance + EPS ? Math.round(nearest * 100) : Math.round(est * 20) * 5;
  return pct >= 25 && pct <= 500 ? pct : null;
}

export interface ZoomWarning {
  /** A permanent `role=status` holder (so a screen reader announces the change): empty at 100% zoom, holding the info line while zoomed. */
  el: HTMLElement;
  dispose(): void;
}

/**
 * The warning line: an info message, present only while the zoom is off 100%. Re-checks on `resize` (a zoom change
 * fires it); `dispose` removes the listener (idempotent).
 */
export function createZoomWarning(doc: Document, win: WidthSource & Pick<Window, 'addEventListener' | 'removeEventListener'> | null | undefined): ZoomWarning {
  const el = doc.createElement('div');
  el.className = 'dwfd-zoom-slot';
  el.setAttribute('role', 'status');
  const line = message(doc, 'info', ZOOM_COPY.warning);
  line.classList.add('dwfd-zoom-warning');
  line.removeAttribute('role'); // the holder is the live region
  line.dataset.dwTest = 'zoom-warning';
  const check = (): void => {
    const on = !!win && isZoomed(estimateZoom(win));
    if (on && !line.isConnected) el.append(line);
    else if (!on && line.isConnected) line.remove();
  };
  win?.addEventListener('resize', check);
  check();
  let disposed = false;
  return { el, dispose: () => { if (disposed) return; disposed = true; win?.removeEventListener('resize', check); } };
}
