/**
 * Guides & news: the two data shapes the client reads, and the small pure rules over them. No DOM, no fetch.
 *
 *  - The GUIDE LIST (`GuideList`) is the website's `GET /api/web/guides`: the channel's three playlists, refreshed by the
 *    website itself. A new upload shows up here with no client release.
 *  - The CLIP SET (`ClipSet`) is `/guides/v1/clips.json` on the page's own origin: short pieces cut from those videos, and
 *    the moment each one belongs to. Files are named by content hash. A new clip needs a new set, never a client release.
 *
 * Design: docs/superpowers/specs/2026-12-31-guides-and-news-design.md
 */

export type SeriesId = 'levels' | 'features' | 'patches';

export interface GuideVideo {
  /** The YouTube video id. */
  id: string;
  /** Ready to show: the topic only ("Quests, Travel, Class Abilities"), never the channel's title prefix. */
  title: string;
  /** Level guides only; `levelMin === levelMax` is the "Level 0" video. Null when the title did not say. */
  levelMin: number | null;
  levelMax: number | null;
  seconds: number;
  /** yyyy-mm-dd: the patch's own date for a patch video, else the day it was published. */
  date: string;
  /** Relative to the website's origin. */
  thumb: string;
  url: string;
  /**
   * The patch notes page: the link in the video's description, else the dated page
   * `https://wiki.acdreamweave.com/index.php/Patch_<yyyy-mm-dd>` from the date in the title. Null with neither.
   */
  read: string | null;
}

export interface GuideList {
  v: 1;
  series: { id: SeriesId; videos: GuideVideo[] }[];
}

/** A window a patch clip can belong to. */
export type ClipWindow = 'killTasks' | 'quests' | 'abilities' | 'market' | 'map' | 'autoplay';

export type ClipMoment =
  /** In the Training Academy. */
  | { on: 'academy' }
  /** The first time in the open world or a town. */
  | { on: 'town' }
  | { on: 'combat' }
  | { on: 'levelUp' }
  | { on: 'death' }
  | { on: 'vendor' }
  /** The character reached this level. */
  | { on: 'level'; level: number }
  /** The player opened this window. */
  | { on: 'window'; window: ClipWindow }
  /** Never offered by itself (the Start screen's video). */
  | { on: 'none' };

export interface Clip {
  /** Stable: what the browser remembers as already offered. A re-cut clip keeps its id. */
  id: string;
  /** The strip reads "<lead>: <text>". */
  lead: string;
  text: string;
  /** File names inside the set's folder. */
  file: string;
  poster: string;
  seconds: number;
  /** The full video, and where in it the clip starts. */
  video: string;
  at: number;
  when: ClipMoment;
  /** A tip card (tips/catalog.ts id) that carries this clip as its "Show me" button. */
  tips?: string[];
  /** New-player clips: never offered when the account has a character past this level. Absent = a patch clip, for everyone. */
  maxLevel?: number;
  /** Patch clips: the patch's date, yyyy-mm-dd. */
  patch?: string;
}

/** A clip that does not validate is dropped and the rest stay; of two with one id the first stays (clipSet.ts). */
export interface ClipSet { v: 1; clips: Clip[] }

export const CLIP_BASE = '/guides/v1/';
/** The clip the Start screen shows while the game files download. */
export const START_CLIP_ID = 'getting-started';
/** An account whose best character is below this is shown a guide on character select. */
export const NEW_PLAYER_BELOW_LEVEL = 20;

/** The guide for a character of this level: the one whose range holds it. Null past the last guide. */
export function guideForLevel(list: GuideList, level: number): GuideVideo | null {
  const videos = list.series.find((s) => s.id === 'levels')?.videos ?? [];
  return videos.find((v) => v.levelMin !== null && v.levelMax !== null && level >= v.levelMin && level < v.levelMax) ?? null;
}

/** "4:07", "1:02:30". */
export function videoLength(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const two = (n: number): string => String(n).padStart(2, '0');
  const hours = Math.floor(s / 3600);
  const rest = `${hours > 0 ? two(Math.floor(s / 60) % 60) : Math.floor(s / 60)}:${two(s % 60)}`;
  return hours > 0 ? `${hours}:${rest}` : rest;
}

/** A clip's length on a button: "23 sec", "1:12". */
export function clipLength(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  return s < 60 ? `${s} sec` : videoLength(s);
}
