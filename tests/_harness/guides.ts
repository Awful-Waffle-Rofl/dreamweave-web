/** Shared test data for the Guides & news suites. */
import type { GuideList, GuideVideo } from '../../packages/renderer/src/dreamweave/guides/contract.js';
import type { GuideSource } from '../../packages/renderer/src/dreamweave/guides/guideList.js';

export function guideVideo(id: string, over: Partial<GuideVideo> = {}): GuideVideo {
  return { id, title: `Title ${id}`, levelMin: null, levelMax: null, seconds: 247, date: '2026-12-27', thumb: `/api/web/guides/thumb/${id}.jpg`, url: `https://www.youtube.com/watch?v=${id}`, read: null, ...over };
}

export function guideList(over: Partial<Record<'levels' | 'features' | 'patches', GuideVideo[]>> = {}): GuideList {
  return {
    v: 1,
    series: [
      { id: 'levels', videos: over.levels ?? [guideVideo('l0', { levelMin: 0, levelMax: 0 }), guideVideo('l1', { levelMin: 1, levelMax: 10 }), guideVideo('l10', { levelMin: 10, levelMax: 20, seconds: 1681 })] },
      { id: 'features', videos: over.features ?? [guideVideo('drift')] },
      { id: 'patches', videos: over.patches ?? [guideVideo('p27', { read: 'https://wiki.acdreamweave.com/index.php/Patch_1' }), guideVideo('p24', { date: '2026-12-24' })] },
    ],
  };
}

export function fakeSource(list: GuideList | null): GuideSource {
  return { cached: () => list, load: () => Promise.resolve(list), thumbnail: () => Promise.resolve(null) };
}

export function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); },
    clear: () => m.clear(), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; },
  };
}
export const blockedStorage = (): Storage => {
  const no = (): never => { throw new Error('blocked'); };
  return { getItem: no, setItem: no, removeItem: no, clear: no, key: no, length: 0 };
};
