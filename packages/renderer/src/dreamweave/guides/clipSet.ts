/**
 * Guides & news: loading `/guides/v1/clips.json` (contract.ts `ClipSet`). A clip that does not validate (a wrong type, a
 * moment this client does not know, a file name that is not a content hash) is dropped and the rest stay, so a newer set
 * still works in an older client; of two clips with one id the first stays. Only a missing or unreadable file, or another
 * `v`, gives null. The hash names mean a set can never point the client anywhere but into its own folder.
 */
import { CLIP_BASE, type Clip, type ClipMoment, type ClipSet, type ClipWindow } from './contract.js';

export type ClipFetch = (url: string, init?: RequestInit) => Promise<Pick<Response, 'ok' | 'json'>>;

export const CLIP_SET_URL = `${CLIP_BASE}clips.json`;

export const CLIP_FETCH_TIMEOUT_MS = 10_000;

const FILE = /^[0-9a-f]{64}\.mp4$/;
const POSTER = /^[0-9a-f]{64}\.jpg$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{1,32}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const WINDOWS: readonly ClipWindow[] = ['killTasks', 'quests', 'abilities', 'market', 'map', 'autoplay'];
const PLAIN_MOMENTS = ['academy', 'town', 'combat', 'levelUp', 'death', 'vendor', 'none'] as const;

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function readMoment(v: unknown): ClipMoment | null {
  if (typeof v !== 'object' || v === null) return null;
  const m = v as { on?: unknown; level?: unknown; window?: unknown };
  if (m.on === 'level') return isCount(m.level) ? { on: 'level', level: m.level } : null;
  if (m.on === 'window') return WINDOWS.includes(m.window as ClipWindow) ? { on: 'window', window: m.window as ClipWindow } : null;
  const plain = PLAIN_MOMENTS.find((p) => p === m.on);
  return plain ? { on: plain } : null;
}

function readClip(v: unknown): Clip | null {
  if (typeof v !== 'object' || v === null) return null;
  const c = v as Record<string, unknown>;
  const { id, lead, text, file, poster, seconds, video, at, tips, maxLevel, patch } = c;
  const when = readMoment(c.when);
  if (!isText(id) || !isText(lead) || !isText(text) || !when) return null;
  if (typeof file !== 'string' || !FILE.test(file) || typeof poster !== 'string' || !POSTER.test(poster)) return null;
  if (!isCount(seconds) || seconds === 0 || !isCount(at) || typeof video !== 'string' || !VIDEO_ID.test(video)) return null;
  if (tips !== undefined && !(Array.isArray(tips) && tips.every(isText))) return null;
  if (maxLevel !== undefined && !isCount(maxLevel)) return null;
  if (patch !== undefined && !(typeof patch === 'string' && DAY.test(patch))) return null;
  return {
    id, lead, text, file, poster, seconds, video, at, when,
    ...(tips !== undefined ? { tips: tips as string[] } : {}),
    ...(maxLevel !== undefined ? { maxLevel } : {}),
    ...(patch !== undefined ? { patch } : {}),
  };
}

/** The set in this parsed JSON with the bad clips left out, or null when it is not a version 1 set. */
export function parseClipSet(v: unknown): ClipSet | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as { v?: unknown; clips?: unknown };
  if (o.v !== 1 || !Array.isArray(o.clips)) return null;
  const clips: Clip[] = [];
  const ids = new Set<string>();
  for (const raw of o.clips) {
    const clip = readClip(raw);
    if (!clip || ids.has(clip.id)) continue;
    ids.add(clip.id);
    clips.push(clip);
  }
  return { v: 1, clips };
}

/** The deployed set, or null: absent, unreadable and of another version all read the same. Never throws. */
export async function loadClipSet(fetchLike: ClipFetch): Promise<ClipSet | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), CLIP_FETCH_TIMEOUT_MS);
  try {
    const res = await fetchLike(CLIP_SET_URL, { signal: abort.signal });
    if (!res.ok) return null;
    return parseClipSet(await res.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

let page: Promise<ClipSet | null> | null = null;

/**
 * The one load of this page, shared by the front door and the game: the first caller asks, the rest get its answer. A
 * failed one is not kept: the next caller asks again.
 */
export function pageClipSet(fetchLike: ClipFetch): Promise<ClipSet | null> {
  page ??= loadClipSet(fetchLike).then((set) => { if (!set) page = null; return set; });
  return page;
}

/** Tests only. */
export function resetPageClipSet(): void { page = null; }
