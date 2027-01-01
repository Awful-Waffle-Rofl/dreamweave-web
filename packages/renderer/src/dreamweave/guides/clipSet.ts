/**
 * Guides & news: the clip set (`/guides/v1/clips.json`, docs/guides-clip-set.md). No set mounted, or a bad one, is null;
 * a bad clip is dropped. Nothing here throws.
 */
import { CLIP_BASE, type Clip, type ClipMoment, type ClipSet, type ClipWindow } from './contract.js';

export type ClipFetch = (url: string, init?: RequestInit) => Promise<Pick<Response, 'ok' | 'json'>>;

const WINDOWS: readonly ClipWindow[] = ['killTasks', 'quests', 'abilities', 'market', 'map', 'autoplay'];
const PLAIN = ['academy', 'town', 'combat', 'levelUp', 'death', 'vendor', 'none'] as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const count = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
/** A bare file name inside the set's folder: no path, no scheme. */
const file = (v: unknown, ext: string): v is string => typeof v === 'string' && new RegExp(`^[A-Za-z0-9_-]+\\.${ext}$`).test(v);

function parseMoment(v: unknown): ClipMoment | null {
  if (!isObject(v)) return null;
  const plain = PLAIN.find((p) => p === v.on);
  if (plain) return { on: plain };
  if (v.on === 'level') return count(v.level) ? { on: 'level', level: v.level } : null;
  if (v.on === 'window') {
    const window = WINDOWS.find((w) => w === v.window);
    return window ? { on: 'window', window } : null;
  }
  return null;
}

function parseClip(v: unknown): Clip | null {
  if (!isObject(v)) return null;
  const { id, lead, text: body, poster, seconds, video, at, tips, maxLevel, patch } = v;
  const when = parseMoment(v.when);
  if (!text(id) || !text(lead) || !text(body) || !file(v.file, 'mp4') || !file(poster, 'jpg') || !count(seconds) || !text(video) || !count(at) || !when) return null;
  if (tips !== undefined && !(Array.isArray(tips) && tips.every(text))) return null;
  if (maxLevel !== undefined && !count(maxLevel)) return null;
  if (patch !== undefined && !(typeof patch === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(patch))) return null;
  return {
    id, lead, text: body, file: v.file, poster, seconds, video, at, when,
    ...(tips !== undefined ? { tips: tips as string[] } : {}),
    ...(maxLevel !== undefined ? { maxLevel } : {}),
    ...(patch !== undefined ? { patch } : {}),
  };
}

export function parseClipSet(json: unknown): ClipSet | null {
  if (!isObject(json) || json.v !== 1 || !Array.isArray(json.clips)) return null;
  return { v: 1, clips: json.clips.map(parseClip).filter((c): c is Clip => c !== null) };
}

export async function loadClipSet(fetchLike: ClipFetch): Promise<ClipSet | null> {
  try {
    const res = await fetchLike(`${CLIP_BASE}clips.json`);
    return res.ok ? parseClipSet(await res.json()) : null;
  } catch { return null; }
}
