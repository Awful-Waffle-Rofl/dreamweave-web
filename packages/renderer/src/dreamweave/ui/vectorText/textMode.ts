/**
 * Sharp text, part 4: the player's text-rendering choice.
 *
 *   Sharp   - real fonts at devicePixelRatio, everywhere (the default).
 *   Classic - the dat bitmap fonts, as the retail client draws them.
 *   Auto    - bitmap at exactly devicePixelRatio 1 (where the bitmap is already crisp), vector at any other ratio.
 *
 * Stored in localStorage under the dw namespace on the pattern of gfx/GfxSettings.ts: one small value, every
 * storage access wrapped, unreadable or unknown storage means the default. The store notifies its subscribers
 * on a change; VectorFontRenderer subscribes and redraws its text in place, so no reload and no renderer swap.
 */

export type TextMode = 'sharp' | 'classic' | 'auto';

export const TEXT_MODES: readonly TextMode[] = ['sharp', 'classic', 'auto'];
export const DEFAULT_TEXT_MODE: TextMode = 'sharp';
export const TEXT_MODE_STORAGE_KEY = 'dw.text.v1';

export const TEXT_MODE_LABELS: Readonly<Record<TextMode, string>> = { sharp: 'Sharp', classic: 'Classic', auto: 'Auto' };
/** The one row governs both the text and the dat's panel art (dreamweave/ui/art/), hence the label. */
export const TEXT_MODE_ROW_LABEL = 'Text and art';
export const TEXT_MODE_HINT = 'Sharp and Auto keep text and panel art crisp at any zoom; Classic is the original look';

export function isTextMode(v: unknown): v is TextMode {
  return typeof v === 'string' && (TEXT_MODES as readonly string[]).includes(v);
}

/** How far from 1 a ratio may be and still count as 1 (browsers report 0.9999 or 1.0004 at an unscaled 100%). */
export const AUTO_UNITY_TOLERANCE = 1e-3;

/**
 * Whether text should be drawn with the vector faces at this device pixel ratio. Auto is the only mode that
 * looks at the ratio: bitmap at 1 (to within AUTO_UNITY_TOLERANCE: one backing pixel per CSS pixel, so the bitmap is
 * as sharp as it gets), vector at any other ratio (a zoomed or scaled display, where the bitmap blurs).
 */
export function vectorWanted(mode: TextMode, dpr: number): boolean {
  if (mode === 'sharp') return true;
  if (mode === 'classic') return false;
  return Math.abs(dpr - 1) >= AUTO_UNITY_TOLERANCE;
}

/** What VectorFontRenderer asks of the choice: whether to draw vector now, and to be told when that may have changed. */
export interface TextModeSource {
  vectorWanted(dpr: number): boolean;
  /** Run `cb` whenever the choice changes; returns the unsubscribe. */
  watch(cb: () => void): () => void;
}

export interface TextModeStore extends TextModeSource {
  get(): TextMode;
  /** Remember `mode` (saved to storage) and tell the watchers; an unknown value or the current one does nothing. */
  set(mode: TextMode): void;
}

function defaultStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** Parse a stored value: only a known mode counts, anything else is the default. */
export function parseTextMode(raw: string | null | undefined): TextMode {
  return isTextMode(raw) ? raw : DEFAULT_TEXT_MODE;
}

/** A store over `storage` (default: window.localStorage; null for none). Read once, then kept in memory. */
export function createTextModeStore(storage?: Storage | null): TextModeStore {
  const store = storage === undefined ? defaultStorage() : storage;
  let mode: TextMode;
  try { mode = parseTextMode(store?.getItem(TEXT_MODE_STORAGE_KEY)); } catch { mode = DEFAULT_TEXT_MODE; }
  const watchers = new Set<() => void>();
  return {
    get: () => mode,
    set(next) {
      if (!isTextMode(next) || next === mode) return;
      mode = next;
      try { store?.setItem(TEXT_MODE_STORAGE_KEY, next); } catch { /* storage blocked: this page only */ }
      for (const cb of [...watchers]) {
        try { cb(); } catch (e) { console.warn('[AC] text mode watcher failed:', e); }
      }
    },
    vectorWanted: (dpr) => vectorWanted(mode, dpr),
    watch(cb) {
      watchers.add(cb);
      return () => { watchers.delete(cb); };
    },
  };
}

let shared: TextModeStore | null = null;

/** The one store of this page, shared by every renderer and the options row. */
export function textModeStore(): TextModeStore {
  return (shared ??= createTextModeStore());
}
