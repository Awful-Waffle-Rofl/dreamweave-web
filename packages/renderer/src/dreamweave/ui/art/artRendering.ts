/**
 * Sharp text and art, part A1: one zoom-aware rule for how the dat's panel art is scaled by the browser
 * (CSS `image-rendering`), owner ruling 2026-12-21.
 *
 *   dpr within tolerance of a whole number >= 2  -> pixelated (crisp pixel-doubling; window chrome too)
 *   dpr within tolerance of 1                    -> unset (unchanged: each site keeps its own value)
 *   any other dpr (1.1-1.75, below 1, 2.5, ...)  -> auto (smooth scaling)
 *
 * The player's text mode governs art as well: Sharp and Auto use the rule, Classic is exactly today's rendering
 * (the variable is never set). The rule's answer lives in one CSS custom property on the document element; each
 * art site reads it with the value it has today as the fallback (ART_PIXEL, ART_CHROME), so a site with the
 * variable unset draws as before. This module only computes and publishes the variable; no art site reads it yet.
 */
import type { TextMode, TextModeStore } from '../vectorText/textMode.js';
import { AUTO_UNITY_TOLERANCE, textModeStore } from '../vectorText/textMode.js';
import { browserVectorTextEnv, type VectorTextEnv } from '../vectorText/env.js';
import { uiArtPolicyAvailable } from '../../edition.js';

export type ArtRendering = 'pixelated' | 'auto';

/** The custom property carrying the rule's answer, on the document element. */
export const ART_VAR = '--dw-art-ir';
/** For a site that is `pixelated` today (the dat's sprites): the variable when set, else pixelated. */
export const ART_PIXEL = 'var(--dw-art-ir, pixelated)';
/**
 * For window chrome, which sets no image-rendering today: the variable when set, else `inherit`. (`auto` would not be
 * the same as unset: the property is inherited, so an `auto` on an element under a `pixelated` parent would break
 * that inheritance. `inherit` takes the parent's value, which is what an unset property computes to.)
 */
export const ART_CHROME = 'var(--dw-art-ir, inherit)';

/**
 * `image-rendering` for a piece of window chrome drawn from the data URL `url`: the rule's ART_CHROME, except for a
 * JPEG, which is a photographic backdrop and stays smooth (an empty string, so the element keeps the browser default
 * and any value an earlier state set is cleared).
 */
export function artRenderingForUrl(url: string | null | undefined): string {
  return typeof url === 'string' && url.startsWith('data:image/jpeg') ? '' : ART_CHROME;
}

/**
 * Stamp window chrome drawn from `url` on `el`. An element a site already stamped ART_PIXEL keeps it: a replayed
 * applyMediaNow (replayMissedMedia) must not clobber the sprite rule the site chose for that element.
 */
export function applyChromeRendering(el: HTMLElement, url: string | null | undefined): void {
  if (el.style.imageRendering === ART_PIXEL) return;
  el.style.imageRendering = artRenderingForUrl(url);
}

/** The answer for `mode` at `dpr`, or null for "leave the sites as they are today". */
export function artRenderingFor(mode: TextMode, dpr: number): ArtRendering | null {
  if (mode === 'classic') return null;
  if (!Number.isFinite(dpr) || dpr <= 0) return null;
  if (Math.abs(dpr - 1) < AUTO_UNITY_TOLERANCE) return null;
  const whole = Math.round(dpr);
  if (whole >= 2 && Math.abs(dpr - whole) < AUTO_UNITY_TOLERANCE) return 'pixelated';
  return 'auto';
}

/**
 * Publish the rule on `doc.documentElement` and keep it current on a device pixel ratio change and on a change of
 * the text mode. Does nothing (and returns a no-op) outside the DreamWeave edition. The returned function stops
 * watching and removes the variable.
 */
export function installArtPolicy(
  doc: Document,
  store: Pick<TextModeStore, 'get' | 'watch'>,
  env: Pick<VectorTextEnv, 'dpr' | 'watchDpr'>,
): () => void {
  if (!uiArtPolicyAvailable()) return () => {};
  const root = doc.documentElement;
  const apply = (): void => {
    const v = artRenderingFor(store.get(), env.dpr());
    if (v === null) root.style.removeProperty(ART_VAR);
    else root.style.setProperty(ART_VAR, v);
  };
  apply();
  const offDpr = env.watchDpr(apply);
  const offMode = store.watch(apply);
  return () => {
    offDpr();
    offMode();
    root.style.removeProperty(ART_VAR);
  };
}

/**
 * The page's one install: the shared text setting and the shared browser env, on `document`. Called once at boot
 * from the DreamWeave hook point; a no-op returning a no-op outside the DreamWeave edition. The page keeps the
 * policy for its whole life, so the returned function is only for tests.
 */
export function installPageArtPolicy(): () => void {
  if (!uiArtPolicyAvailable()) return () => {};
  return installArtPolicy(document, textModeStore(), browserVectorTextEnv());
}
