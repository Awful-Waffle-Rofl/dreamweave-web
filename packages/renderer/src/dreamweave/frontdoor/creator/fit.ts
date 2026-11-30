/**
 * The creator's fit-to-viewport rule, as a pure function so the thresholds are testable without a layout engine.
 * From 1100 x 640 CSS px up the creator fills exactly the window height (no page scroll; only the skill list and,
 * as a fallback, the look column scroll). Below either side the columns stack and the page scrolls normally.
 */
export const FIT_MIN_WIDTH = 1100;
export const FIT_MIN_HEIGHT = 640;

export type FitMode = 'fit' | 'stack';

export function fitMode(width: number, height: number): FitMode {
  return width >= FIT_MIN_WIDTH && height >= FIT_MIN_HEIGHT ? 'fit' : 'stack';
}
