/** Guides & news: list and clip set validation, the cached list, and the panel's rows, keys and focus. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { blockedStorage, fakeSource, guideList, guideVideo, memoryStorage } from './_harness/guides.js';
import { GUIDES_CACHE_KEY, createGuideSource, createThumbs, guidesOrigin, parseGuideList, type GuideFetch } from '../packages/renderer/src/dreamweave/guides/guideList.js';
import { loadClipSet } from '../packages/renderer/src/dreamweave/guides/clipSet.js';
import { GUIDES_PANEL_ID, closeGuidesPanel, openGuidesPanel } from '../packages/renderer/src/dreamweave/guides/panel.js';
import { markPatchSeen, patchForLine, patchSeen } from '../packages/renderer/src/dreamweave/guides/seen.js';
import { resetGuideStorage } from '../packages/renderer/src/dreamweave/guides/storage.js';

beforeEach(() => { resetGuideStorage(); vi.stubGlobal('localStorage', memoryStorage()); });
afterEach(() => { closeGuidesPanel(); vi.unstubAllGlobals(); });

const answer = (body: unknown, ok = true): GuideFetch => vi.fn(async () => ({ ok, json: async () => body, blob: async () => new Blob() }));
const ticks = async () => { for (let i = 0; i < 4; i++) await new Promise<void>((r) => setTimeout(r, 0)); };

describe('the guide list', () => {
  it('drops a bad video and keeps the rest', () => {
    const bad = [
      guideVideo('a', { url: 'javascript:alert(1)' }), guideVideo('b', { thumb: '//elsewhere.test/x.jpg' }), guideVideo('c', { seconds: -1 }),
      guideVideo('d', { date: 'Dec 27' }), { ...guideVideo('e'), title: 7 }, guideVideo('f', { read: 'http://plain.test/' }), null,
    ];
    const list = parseGuideList({ v: 1, series: [{ id: 'features', videos: [...bad, guideVideo('good')] }] })!;
    expect(list.series.find((s) => s.id === 'features')!.videos.map((v) => v.id)).toEqual(['good']);
  });

  it('is null for another version, a non-list and a list with nothing in it', () => {
    for (const x of [null, 7, { v: 2, series: guideList().series }, { v: 1 }, { v: 1, series: [] }]) expect(parseGuideList(x)).toBeNull();
  });

  it('is asked of the website origin, or the same origin', async () => {
    expect(guidesOrigin('https://www.example.test/api/web/chargen')).toBe('https://www.example.test');
    expect(guidesOrigin('/api/web/chargen')).toBe('');
    const fetch = answer(guideList());
    await createGuideSource({ catalogUrl: 'https://www.example.test/api/web/chargen', fetch }).load();
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe('https://www.example.test/api/web/guides');
  });

  it('shows the cached list when the fetch fails, and asks again only after a failure', async () => {
    await createGuideSource({ fetch: answer(guideList()) }).load();
    const failing: GuideFetch = vi.fn(async () => { throw new Error('down'); });
    const next = createGuideSource({ fetch: failing });
    expect(next.cached()).toEqual(guideList());
    expect(await next.load()).toEqual(guideList());
    await next.load();
    expect(failing).toHaveBeenCalledTimes(2);
    const working = answer(guideList());
    const once = createGuideSource({ fetch: working });
    await once.load();
    await once.load();
    expect(working).toHaveBeenCalledTimes(1);
    expect(await createGuideSource({ fetch: answer({ v: 1, series: [] }) }).load()).toEqual(guideList());
  });

  it('survives a blocked storage and a broken cache', async () => {
    localStorage.setItem(GUIDES_CACHE_KEY, '{not json');
    expect(createGuideSource().cached()).toBeNull();
    vi.stubGlobal('localStorage', blockedStorage());
    expect(await createGuideSource({ fetch: answer(guideList()) }).load()).toEqual(guideList());
    markPatchSeen('p27');
    expect(patchSeen('p27')).toBe(true);
  });

  it('revokes the thumbnail URLs it made', async () => {
    const urls = { createObjectURL: vi.fn(() => 'blob:one'), revokeObjectURL: vi.fn() };
    const thumbs = createThumbs({ ...fakeSource(null), thumbnail: async () => new Blob() }, urls);
    const img = { src: '' } as HTMLImageElement;
    thumbs.into(img, guideVideo('a'));
    await ticks();
    expect(img.src).toBe('blob:one');
    thumbs.dispose();
    expect(urls.revokeObjectURL).toHaveBeenCalledWith('blob:one');
  });

  it('gives a patch no line past 30 days', () => {
    const list = guideList();
    expect(patchForLine(list, new Date(2027, 0, 26))?.id).toBe('p27');
    expect(patchForLine(list, new Date(2027, 0, 27))).toBeNull();
  });
});

describe('the clip set', () => {
  const clip = { id: 'getting-started', lead: 'a', text: 'b', file: `${'c'.repeat(64)}.mp4`, poster: `${'c'.repeat(64)}.jpg`, seconds: 23, video: 'x', at: 0, when: { on: 'none' } };
  const load = (body: unknown, ok = true) => loadClipSet(async () => ({ ok, json: async () => body }));
  it('drops a bad clip and keeps the rest, and is null with no set', async () => {
    expect((await load({ v: 1, clips: [clip] }))!.clips).toEqual([clip]);
    for (const bad of [{ file: '../up.mp4' }, { file: 'abc.mp4' }, { poster: 'https://elsewhere.test/p.jpg' }, { when: { on: 'window', window: 'nope' } }]) {
      expect((await load({ v: 1, clips: [{ ...clip, id: 'x', ...bad }, clip] }))!.clips).toEqual([clip]);
    }
    expect(await load({ v: 1, clips: [] }, false)).toBeNull();
    expect(await loadClipSet(async () => { throw new Error('down'); })).toBeNull();
  });
});

describe('the panel', () => {
  async function mount(opts: Partial<Parameters<typeof openGuidesPanel>[2]> = {}) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1440, innerHeight: 900 });
    const doc = win.document as Document;
    const opener = doc.createElement('button');
    doc.body.append(opener);
    opener.focus();
    const onClosed = vi.fn();
    const panel = openGuidesPanel(doc, doc.body, { level: 4, source: fakeSource(guideList()), onClosed, ...opts });
    await ticks();
    const root = () => doc.getElementById(GUIDES_PANEL_ID);
    const press = (key: string, extra: Record<string, unknown> = {}) => {
      const e = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra });
      (doc.activeElement ?? doc.body).dispatchEvent(e);
      return e as KeyboardEvent;
    };
    const tabs = () => [...root()!.querySelectorAll<HTMLElement>('[role="tab"]')];
    const rows = () => [...root()!.querySelectorAll<HTMLElement>('.dwgp-row')];
    return { win, doc, opener, panel, onClosed, root, press, tabs, rows };
  }

  it('marks the row of the character level, and links open a new tab', async () => {
    const p = await mount();
    expect(p.rows().map((r) => r.querySelector('.dwgp-name')!.textContent)).toEqual(['Level 0', 'Level 1 to 10', 'Level 10 to 20']);
    expect(p.rows().map((r) => r.dataset.yours ?? '')).toEqual(['', '1', '']);
    for (const a of p.root()!.querySelectorAll('a')) { expect(a.getAttribute('target')).toBe('_blank'); expect(a.getAttribute('rel')).toContain('noopener'); }
    p.panel.close();
    const unknown = await mount({ level: null });
    expect(unknown.rows().some((r) => r.dataset.yours)).toBe(false);
  });

  it('shows "New" on the unseen newest patch and marks it seen by any route to the tab', async () => {
    const p = await mount();
    expect(patchSeen('p27')).toBe(false);
    p.tabs()[2].click();
    expect(patchSeen('p27')).toBe(true);
    expect(p.root()!.querySelectorAll('.dwgp-new')).toHaveLength(1);
    p.panel.close();
    const again = await mount({ tab: 'patches' });
    expect(again.root()!.querySelectorAll('.dwgp-new')).toHaveLength(0);
  });

  it('says one line and keeps the links with no list', async () => {
    const p = await mount({ source: fakeSource(null) });
    expect(p.root()!.querySelector('.dwgp-body')!.children).toHaveLength(1);
    expect(p.root()!.querySelectorAll('.dwgp-foot a')).toHaveLength(3);
  });

  it('moves tabs with the arrow keys and traps Tab', async () => {
    const p = await mount();
    p.tabs()[0].focus();
    p.press('ArrowRight');
    expect(p.tabs()[1].getAttribute('aria-selected')).toBe('true');
    expect(p.doc.activeElement).toBe(p.tabs()[1]);
    p.press('End');
    expect(p.doc.activeElement).toBe(p.tabs()[2]);
    const all = [...p.root()!.querySelectorAll<HTMLElement>('button, a[href]')].filter((e) => e.tabIndex !== -1);
    all[all.length - 1].focus();
    p.press('Tab');
    expect(p.doc.activeElement).toBe(all[0]);
    p.press('Tab', { shiftKey: true });
    expect(p.doc.activeElement).toBe(all[all.length - 1]);
  });

  it('lets no keydown reach the page while open, closes on Escape and returns the focus', async () => {
    const p = await mount();
    const game = vi.fn();
    p.doc.addEventListener('keydown', game);
    p.doc.body.addEventListener('keydown', game);
    p.press('w');
    p.press(' ');
    expect(game).not.toHaveBeenCalled();
    p.press('Escape');
    expect(game).not.toHaveBeenCalled();
    expect(p.root()).toBeNull();
    expect(p.onClosed).toHaveBeenCalledTimes(1);
    expect(p.doc.activeElement).toBe(p.opener);
    p.press('w');
    expect(game).toHaveBeenCalled();
  });
});
