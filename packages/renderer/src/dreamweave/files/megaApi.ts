/**
 * Mega public-file API: one anonymous `g` call returns the file size and a
 * temporary download URL on a mega storage host. The URL comes back as
 * http://; it is rewritten to https:// (the storage hosts serve both, with
 * Access-Control-Allow-Origin: *), so the page stays secure-context clean.
 */
import { MEGA_ARCHIVE } from './pins.js';
import { abortableSleep } from './throttle.js';

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface MegaDownloadTarget { url: string; size: number }

/** Mega's request sequence number (`id=`); any increasing integer works. */
let requestSeq = 1;

const MEGA_ERRORS: Record<number, string> = {
  [-2]: 'mega rejected the request',
  [-3]: 'mega is busy (try again)',
  [-4]: 'mega rate limit reached',
  [-9]: 'the archive is no longer on mega (link removed)',
  [-11]: 'access to the archive was denied by mega',
  [-16]: 'the archive was taken down on mega',
  [-17]: 'mega bandwidth quota exceeded (try again later)',
  [-18]: 'mega is temporarily unavailable',
};

export function megaErrorText(code: number): string {
  return MEGA_ERRORS[code] ?? `mega error ${code}`;
}

/** Resolve the download URL. Retries mega's "busy" answers a few times. */
export async function resolveMegaDownload(fetchFn: FetchFn, signal?: AbortSignal, attempts = 4): Promise<MegaDownloadTarget> {
  let lastErr = 'mega did not answer';
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await abortableSleep(500 * 2 ** i, signal);
    let res: Response;
    try {
      res = await fetchFn(`${MEGA_ARCHIVE.apiUrl}?id=${requestSeq++}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([{ a: 'g', g: 1, p: MEGA_ARCHIVE.handle }]),
        signal,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      lastErr = `could not reach mega (${(e as Error).message})`;
      continue;
    }
    if (!res.ok) { lastErr = `mega answered HTTP ${res.status}`; continue; }
    const body: unknown = await res.json();
    const first = Array.isArray(body) ? body[0] : body;
    if (typeof first === 'number') {
      lastErr = megaErrorText(first);
      if (first === -3 || first === -4 || first === -18) continue;
      throw new Error(lastErr);
    }
    const o = first as { s?: unknown; g?: unknown; e?: unknown };
    if (typeof o?.e === 'number') throw new Error(megaErrorText(o.e));
    if (typeof o?.g !== 'string' || typeof o.s !== 'number') { lastErr = 'mega gave no download address'; continue; }
    if (o.s !== MEGA_ARCHIVE.size) throw new Error(`the archive on mega is ${o.s} bytes, expected ${MEGA_ARCHIVE.size}: it has changed, so DreamWeave will not use it`);
    return { url: o.g.replace(/^http:\/\//i, 'https://'), size: o.s };
  }
  throw new Error(lastErr);
}
