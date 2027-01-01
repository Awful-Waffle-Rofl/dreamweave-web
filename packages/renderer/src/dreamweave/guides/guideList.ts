/**
 * Guides & news: loading the website's guide list (`GET /api/web/guides`) and its thumbnails. One load per page shared by
 * every caller (the front door and the in-game windows), the last good list kept in localStorage so the panel opens at once
 * next time. Nothing here throws: a bad answer is no answer, and a bad video is dropped.
 */
import type { GuideList, GuideVideo, SeriesId } from './contract.js';
import { readStored, writeStored } from './storage.js';

export const GUIDES_CACHE_KEY = 'dreamweave.guides.list.v1';
export const GUIDES_PATH = '/api/web/guides';
const FETCH_TIMEOUT_MS = 10_000;

export type GuideFetch = (url: string, init?: RequestInit) => Promise<Pick<Response, 'ok' | 'json' | 'blob'>>;

export interface GuideSource {
  /** The last good list this browser has, at once. */
  cached(): GuideList | null;
  /** The list: fetched once per page when it succeeds, the cached one when the fetch gives nothing usable, null with neither. */
  load(): Promise<GuideList | null>;
  /** The video's thumbnail bytes, or null. The page's img-src allows no other host, so the caller shows it from a blob URL. */
  thumbnail(video: GuideVideo): Promise<Blob | null>;
}

const SERIES: readonly SeriesId[] = ['levels', 'features', 'patches'];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
// The only places a video, its patch notes and its thumbnail may be.
const youtube = (v: unknown): v is string => typeof v === 'string' && /^https:\/\/www\.youtube\.com\/\S+$/.test(v);
const wiki = (v: unknown): v is string => typeof v === 'string' && /^https:\/\/wiki\.acdreamweave\.com\/\S+$/.test(v);
const THUMB = /^\/api\/web\/guides\/thumb\/[A-Za-z0-9_-]+\.jpg$/;
const count = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const level = (v: unknown): v is number | null => v === null || count(v);

function parseVideo(v: unknown): GuideVideo | null {
  if (!isObject(v)) return null;
  const { id, title, levelMin, levelMax, seconds, date, thumb, url, read } = v;
  if (!text(id) || !text(title) || !level(levelMin) || !level(levelMax) || !count(seconds)) return null;
  if (typeof date !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(date)) return null;
  if (typeof thumb !== 'string' || !THUMB.test(thumb)) return null;
  if (!youtube(url) || !(read === null || wiki(read))) return null;
  return { id, title, levelMin, levelMax, seconds, date, thumb, url, read };
}

/** The list, field by field; null when it is not a version 1 list with at least one good video. */
export function parseGuideList(json: unknown): GuideList | null {
  if (!isObject(json) || json.v !== 1 || !Array.isArray(json.series)) return null;
  const series: GuideList['series'] = [];
  let total = 0;
  for (const id of SERIES) {
    const found = json.series.find((s) => isObject(s) && s.id === id) as Record<string, unknown> | undefined;
    const raw = found && Array.isArray(found.videos) ? found.videos : [];
    const videos = raw.map(parseVideo).filter((v): v is GuideVideo => v !== null);
    total += videos.length;
    series.push({ id, videos });
  }
  return total > 0 ? { v: 1, series } : null;
}

/** The website's origin from the edition config's `chargenCatalogUrl`; '' (same origin) when that is absent or a path. */
export function guidesOrigin(catalogUrl: string | null | undefined): string {
  if (typeof catalogUrl !== 'string' || !catalogUrl.startsWith('https://')) return '';
  try { return new URL(catalogUrl).origin; } catch { return ''; }
}

export function createGuideSource(o: { catalogUrl?: string | null; fetch?: GuideFetch } = {}): GuideSource {
  const origin = guidesOrigin(o.catalogUrl);
  const get: GuideFetch = o.fetch ?? ((url, init) => globalThis.fetch(url, init));
  let loading: Promise<GuideList | null> | null = null;
  let fresh: GuideList | null = null;

  const request = async <T>(url: string, read: (r: Pick<Response, 'ok' | 'json' | 'blob'>) => Promise<T>): Promise<T | null> => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await get(url, { signal: abort.signal, credentials: 'omit' });
      return res.ok ? await read(res) : null;
    } catch { return null; } finally { clearTimeout(timer); }
  };

  const cached = (): GuideList | null => {
    if (fresh) return fresh;
    const raw = readStored(GUIDES_CACHE_KEY);
    if (raw === null) return null;
    try { return parseGuideList(JSON.parse(raw)); } catch { return null; }
  };

  return {
    cached,
    load() {
      loading ??= (async () => {
        const list = parseGuideList(await request(`${origin}${GUIDES_PATH}`, (r) => r.json()));
        // A failed try is not kept: the next load() asks again.
        if (!list) { loading = null; return cached(); }
        fresh = list;
        writeStored(GUIDES_CACHE_KEY, JSON.stringify(list));
        return list;
      })();
      return loading;
    },
    thumbnail: (video) => request(`${origin}${video.thumb}`, (r) => r.blob()),
  };
}

const shared = new Map<string, GuideSource>();
let configured: string | null = null;

/**
 * The page's one source. Pass the edition config's `chargenCatalogUrl` where it is known (the front door does at mount);
 * a call with no argument gets the source of the last URL passed, else the same-origin one.
 */
export function sharedGuideSource(catalogUrl?: string | null): GuideSource {
  if (catalogUrl !== undefined) configured = catalogUrl;
  const key = guidesOrigin(configured);
  let source = shared.get(key);
  if (!source) { source = createGuideSource({ catalogUrl: configured }); shared.set(key, source); }
  return source;
}

export interface Thumbs {
  /** Show the video's thumbnail in `img` once it has arrived; `img` stays empty when it cannot be had. */
  into(img: HTMLImageElement, video: GuideVideo): void;
  /** Revoke every object URL made here. */
  dispose(): void;
}

export function createThumbs(source: GuideSource, urls: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'> = URL): Thumbs {
  const made = new Map<string, Promise<string | null>>();
  const live: string[] = [];
  let gone = false;
  return {
    into(img, video) {
      if (gone) return;
      let url = made.get(video.thumb);
      if (!url) {
        url = source.thumbnail(video).then((blob) => {
          if (!blob || gone) return null;
          try { const u = urls.createObjectURL(blob); live.push(u); return u; } catch { return null; }
        }, () => null);
        made.set(video.thumb, url);
      }
      void url.then((u) => { if (u && !gone) img.src = u; });
    },
    dispose() {
      gone = true;
      for (const u of live.splice(0)) urls.revokeObjectURL(u);
      made.clear();
    },
  };
}
