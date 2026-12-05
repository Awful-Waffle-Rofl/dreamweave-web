/**
 * Chat links: which spans of a chat line are clickable (a coordinate pair),
 * the underlined runs they draw as, and the hit-test over the rectangles ACFontRenderer.layoutWrappedRuns
 * reports for them. Pure: no DOM, no click wiring (that is the host's job).
 */
import { findGoCoords } from '@ac/shared';
import type { WrappedRun, WrappedRunRect } from '../../ui/ACFontRenderer.js';

/** One clickable span of a chat line: a coordinate pair. `value` is the matched coordinate text. (A player's name is the text layer's /tell link, chatTextLayer.ts.) */
export interface ChatLink { kind: 'coords'; start: number; length: number; value: string }

/** Both numbers of a pair written with a decimal point ("12.3N, 45.6E", ".5S 3.1W"): game coordinates always are. */
const BOTH_DECIMAL = /^\d*\.\d+\s*[ns][;/, ]{0,4}\d*\.\d+\s*[ew]$/i;

/**
 * Every coordinate pair in the line, found by GoArrow's matcher (`findGoCoords`), minus chat false positives:
 * a match that starts inside a longer number ("1234.5N, 67.8E" matching from "234.5N"), a pair whose numbers
 * do not BOTH have a decimal point ("Cooldown 15s 2e remaining", "Cooldown 1.5s 2e remaining", "12.3N, 45E"),
 * and a match with a letter or digit straight after it ("1.5N, 2.5East": the pattern has no trailing word boundary).
 */
export function coordLinks(text: string): ChatLink[] {
  return findGoCoords(text).filter(m => !/[\d.]/.test(text.charAt(m.index - 1)) && !/[A-Za-z0-9]/.test(text.charAt(m.index + m.length)) && BOTH_DECIMAL.test(m.text)).map(m => ({ kind: 'coords' as const, start: m.index, length: m.length, value: m.text }));
}

/**
 * `text` as runs for renderWrappedRunsToCanvas: link spans underlined (in `linkColor`, else `color`), the rest
 * plain. `runLinks[i]` is the link run i belongs to (null for plain text), which `linkHitRects` needs.
 * `links` must be in line order and non-overlapping (coordLinks' output); bad spans are skipped.
 */
export function splitRunsForLinks(text: string, color: string | undefined, links: ReadonlyArray<ChatLink>, linkColor?: string): { runs: WrappedRun[]; runLinks: Array<ChatLink | null> } {
  const runs: WrappedRun[] = [];
  const runLinks: Array<ChatLink | null> = [];
  let pos = 0;
  for (const l of links) {
    if (l.length <= 0 || l.start < pos || l.start + l.length > text.length) continue;
    if (l.start > pos) { runs.push({ text: text.slice(pos, l.start), color }); runLinks.push(null); }
    runs.push({ text: text.slice(l.start, l.start + l.length), color: linkColor ?? color, underline: true });
    runLinks.push(l);
    pos = l.start + l.length;
  }
  if (pos < text.length || runs.length === 0) { runs.push({ text: text.slice(pos), color }); runLinks.push(null); }
  return { runs, runLinks };
}

/** A link's rectangle on the canvas (a link that wraps has one per line). */
export interface LinkRect extends WrappedRunRect { link: ChatLink }

/** Pairs layoutWrappedRuns' per-run rects with the links `splitRunsForLinks` put in those runs. */
export function linkHitRects(runRects: ReadonlyArray<ReadonlyArray<WrappedRunRect>>, runLinks: ReadonlyArray<ChatLink | null>): LinkRect[] {
  const out: LinkRect[] = [];
  runRects.forEach((rects, i) => {
    const link = runLinks[i];
    if (link) for (const r of rects) out.push({ ...r, link });
  });
  return out;
}

/** The rectangle (one line's segment of a link) under canvas point (x, y), or null. */
export function linkRectAt(rects: ReadonlyArray<LinkRect>, x: number, y: number): LinkRect | null {
  for (const r of rects) if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return r;
  return null;
}

/** The link under canvas point (x, y), or null. */
export function linkAt(rects: ReadonlyArray<LinkRect>, x: number, y: number): ChatLink | null {
  return linkRectAt(rects, x, y)?.link ?? null;
}
