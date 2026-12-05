/**
 * DreamWeave quest tracker: the quest log panel's pure view model (rows, badges, paging). No DOM.
 */
import type { LogEntry } from './questTracker.js';
import type { LogState } from './questTrackerStore.js';
import { cooldownTextFor, serverNowFor } from './questTrackerPanelModel.js';

export const LOG_LOADING_TEXT = 'Loading the quest log...';
export const LOG_EMPTY_TEXT = 'No quests to list.';
export const LOG_RETRY_TEXT = 'The server is busy. Trying again...';

/** Badges in a fixed order. */
export type LogBadge = 'Primary' | 'Started' | 'Complete' | 'Cooldown' | 'Exclusive' | 'Eligible';

export interface LogRowView {
  questId: string;
  title: string;
  /** "Lv 1-15", "Lv 40+", "Lv 5", or '' when the guide has no levels. */
  levelText: string;
  badges: LogBadge[];
  /** "Available again in 3h" when the entry is on cooldown, else null. */
  cooldownText: string | null;
  /** The primary (tracked) quest has no Track button. */
  canTrack: boolean;
}

export interface LogView {
  /** False until a page has arrived (or after Disabled). */
  loaded: boolean;
  /** Zero-based page and page count; pages is at least 1 once loaded. */
  page: number;
  pages: number;
  /** "Page 2 / 5" (one-based), '' before the first page. */
  pageText: string;
  hasPrev: boolean;
  hasNext: boolean;
  rows: LogRowView[];
}

export function levelRangeText(min: number, max: number): string {
  if (min <= 0 && max <= 0) return '';
  if (max <= 0) return `Lv ${min}+`;
  if (min <= 0) return `Up to Lv ${max}`;
  return min === max ? `Lv ${min}` : `Lv ${min}-${max}`;
}

export function logBadges(e: LogEntry): LogBadge[] {
  const out: LogBadge[] = [];
  if (e.primary) out.push('Primary');
  if (e.started) out.push('Started');
  if (e.complete) out.push('Complete');
  if (e.cooldown) out.push('Cooldown');
  if (e.exclusive) out.push('Exclusive');
  if (e.eligible) out.push('Eligible');
  return out;
}

/**
 * `trackedId` is the tracker's quest ('' when none is tracked): the log page may be older than a Track, so the Primary badge
 * follows the tracker when it is given. Leave it undefined to trust the page's own flags.
 */
export function buildLogView(state: LogState | null, localNowMs: number, trackedId?: string): LogView {
  if (!state) return { loaded: false, page: 0, pages: 0, pageText: '', hasPrev: false, hasNext: false, rows: [] };
  const pages = Math.max(1, state.pages);
  const page = Math.min(state.page, pages - 1);
  const now = serverNowFor(state, localNowMs);
  return {
    loaded: true, page, pages, pageText: `Page ${page + 1} / ${pages}`, hasPrev: page > 0, hasNext: page < pages - 1,
    rows: state.entries.map((raw) => {
      const e = trackedId === undefined ? raw : { ...raw, primary: raw.questId === trackedId };
      return {
        questId: e.questId, title: e.title, levelText: levelRangeText(e.levelMin, e.levelMax), badges: logBadges(e),
        cooldownText: cooldownTextFor(e.cooldown, e.availableAtUnix, now), canTrack: !e.primary,
      };
    }),
  };
}
