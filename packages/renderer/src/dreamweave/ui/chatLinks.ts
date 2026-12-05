/**
 * Chat links (chat-tabs T2): which spans of a chat line are clickable (a player's name, a coordinate pair),
 * the underlined runs they draw as, and the hit-test over the rectangles ACFontRenderer.layoutWrappedRuns
 * reports for them. Pure: no DOM, no click wiring (that is the host's job).
 */
import { findGoCoords, type MtChatSpeech } from '@ac/shared';
import type { WrappedRun, WrappedRunRect } from '../../ui/ACFontRenderer.js';

/** Who sent a line, as far as the name link needs: MtChatSpeech's sender fields (a channel line passes just the name). */
export type ChatLinkSender = Pick<MtChatSpeech, 'sender' | 'senderClass' | 'self'>;

/**
 * The sender argument a ChannelBroadcast line (fellowship, allegiance, society) hands addSystemMessage for its name
 * link: just the name, in its own argument and never in `speech` (Mag-Tools' chat filters read `speech`, and a channel
 * line has never carried one). ACE sends an empty name when it echoes your own message back: no sender, no link.
 */
export function channelLinkSender(senderName: string | null | undefined): ChatLinkSender | null {
  return senderName ? { sender: senderName } : null;
}

/** One clickable span of a chat line. `value` is the player's name or the matched coordinate text. */
export interface ChatLink { kind: 'name' | 'coords'; start: number; length: number; value: string }

/**
 * The optional prefix a channel line carries: "[Room] " ("[Fellowship] Ossin says, ...") or the allegiance
 * forms "Your follower|vassal|patron " (ChannelBroadcastLine.ts).
 */
const ROOM_PREFIX = /^(?:\[[^\]]+\] |Your (?:follower|vassal|patron) )/;

/**
 * The sender's name as a link when it opens the line or follows a "[Room] " prefix. None for your own
 * lines, for npc / vendor / monster / other senders (an unknown class counts as a player), or when the
 * name is not where a speech line puts it.
 */
export function senderLinkSpan(text: string, speech: ChatLinkSender | null | undefined): ChatLink | null {
  if (!speech || speech.self || !speech.sender) return null;
  const cls = speech.senderClass;
  if (cls === 'npc' || cls === 'vendor' || cls === 'monster' || cls === 'other') return null;
  const prefix = ROOM_PREFIX.exec(text);
  const start = prefix ? prefix[0].length : 0;
  const name = speech.sender;
  if (!text.startsWith(name, start)) return null;
  // "Ossin" must not match the front of "Ossinwen" (an apostrophe is fine: "Ossin's lantern flickers.").
  if (/[A-Za-z0-9-]/.test(text.charAt(start + name.length))) return null;
  return { kind: 'name', start, length: name.length, value: name };
}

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

/** Name link (if any) plus coordinate links, in line order, with any overlapping link dropped. */
export function chatLinksFor(text: string, speech: ChatLinkSender | null | undefined): ChatLink[] {
  const all = coordLinks(text);
  const name = senderLinkSpan(text, speech);
  if (name) all.push(name);
  all.sort((a, b) => a.start - b.start);
  const out: ChatLink[] = [];
  let end = 0;
  for (const l of all) {
    if (l.start < end) continue;
    out.push(l);
    end = l.start + l.length;
  }
  return out;
}

/**
 * `text` as runs for renderWrappedRunsToCanvas: link spans underlined (in `linkColor`, else `color`), the rest
 * plain. `runLinks[i]` is the link run i belongs to (null for plain text), which `linkHitRects` needs.
 * `links` must be in line order and non-overlapping (chatLinksFor's output); bad spans are skipped.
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

/** The link under canvas point (x, y), or null. */
export function linkAt(rects: ReadonlyArray<LinkRect>, x: number, y: number): ChatLink | null {
  for (const r of rects) if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return r.link;
  return null;
}
