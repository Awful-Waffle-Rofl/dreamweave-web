/**
 * Guides & news on the front door: who sees the card or the patch line on character select, the video beside a download
 * (a mirror, never the player's own files), and the header link's panel.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { fakeSource, guideList, guideVideo, memoryStorage } from './_harness/guides.js';
import { createFrontDoor, instantClock } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import { createSelectView } from '../packages/renderer/src/dreamweave/frontdoor/select/index.js';
import { createStartView } from '../packages/renderer/src/dreamweave/frontdoor/start.js';
import { createFilesPanel } from '../packages/renderer/src/dreamweave/frontdoor/filesPanel.js';
import { initialState, type FilesState, type FrontDoorState } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import type { FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { pageClipSet, resetPageClipSet } from '../packages/renderer/src/dreamweave/guides/clipSet.js';
import { resetGuidesHost, wireGuides, type GuideGame } from '../packages/renderer/src/dreamweave/guides/inGame.js';
import { notify } from '../packages/renderer/src/dreamweave/tips/index.js';
import { mountFrontDoor } from '../packages/renderer/src/dreamweave/frontdoor/index.js';
import { memoryBackend, setAccountBackend } from '../packages/renderer/src/dreamweave/onboarding/accountStore.js';
import { clearAccountLevel } from '../packages/renderer/src/dreamweave/guides/accountLevel.js';
import { CLIP_FETCH_TIMEOUT_MS, loadClipSet } from '../packages/renderer/src/dreamweave/guides/clipSet.js';
import { createGuideSource, parseGuideList } from '../packages/renderer/src/dreamweave/guides/guideList.js';
import { configureGuides } from '../packages/renderer/src/dreamweave/guides/inGame.js';
import { patchSeenListeners } from '../packages/renderer/src/dreamweave/guides/seen.js';
import { createHelpIcon } from '../packages/renderer/src/dreamweave/guides/helpMenu.js';
import { STRIP_ROOT_ID } from '../packages/renderer/src/dreamweave/guides/chrome.js';
import { accountBestLevel, bestLevel, characterCreated } from '../packages/renderer/src/dreamweave/guides/accountLevel.js';
import { createStartGuide } from '../packages/renderer/src/dreamweave/guides/startGuide.js';
import { GUIDES_PANEL_ID, closeGuidesPanel, openGuidesPanel } from '../packages/renderer/src/dreamweave/guides/panel.js';
import { resetGuideStorage } from '../packages/renderer/src/dreamweave/guides/storage.js';
import type { ClipSet, GuideList } from '../packages/renderer/src/dreamweave/guides/contract.js';
import type { CharacterSummary } from '../packages/renderer/src/dreamweave/select/summaries.js';

beforeEach(() => { resetGuideStorage(); vi.stubGlobal('localStorage', memoryStorage()); });
afterEach(() => { closeGuidesPanel(); vi.unstubAllGlobals(); });

const ticks = async () => { for (let i = 0; i < 6; i++) await new Promise<void>((r) => setTimeout(r, 0)); };
async function dom() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1440, innerHeight: 900 });
  return { win, doc: win.document as Document };
}
const NOW = new Date(2026, 11, 31);

const summary = (guid: number, level: number): CharacterSummary => ({
  guid, name: `C${guid}`, level, heritage: 1, gender: 1, template: 'Archer', town: 'Holtburg', indoors: false, last_played_unix: 1_000_000,
  offline_bonus: { enabled: false, multiplier: 1, seconds: 0, disabled: false }, look: null,
});

/** The select view over `levels`, one character each; null = a server without summaries. */
async function select(levels: number[] | null, o: { list?: GuideList; now?: Date } = {}) {
  const { doc } = await dom();
  const openPatches = vi.fn();
  const view = createSelectView({
    doc, play: () => undefined, cancelPlay: () => undefined, memory: { get: () => null, set: () => undefined }, win: null,
    now: () => o.now ?? NOW, guides: { source: fakeSource(o.list ?? guideList()), openPatches },
  });
  doc.body.append(view.el);
  const count = levels?.length ?? 2;
  const state: FrontDoorState = {
    ...initialState(), view: 'character',
    session: {
      username: 'tester', password: 'REDACTED', accountName: 'tester', slotCount: 11, likelyCreated: false, notice: null,
      characters: Array.from({ length: count }, (_, i) => ({ guid: i + 1, name: `C${i + 1}`, deleted: false })),
      summaries: levels ? { enabled: true, characters: levels.map((l, i) => summary(i + 1, l)) } : null,
    },
  };
  view.update(state);
  await ticks();
  const card = () => view.el.querySelector<HTMLElement>('.dwfs-next');
  const line = () => view.el.querySelector<HTMLElement>('.dwfs-patch');
  const pick = (name: string) => [...view.el.querySelectorAll<HTMLElement>('.dwfs-card')].find((c) => c.querySelector('.dwfs-card-name')!.textContent === name)!.click();
  return { doc, view, state, card, line, pick, openPatches };
}

describe('character select: who sees what', () => {
  it('a new account sees the guide of the selected character, and no patch line', async () => {
    const s = await select([12, 4]);
    expect(s.card()!.querySelector('.dwfs-next-name')!.textContent).toBe('Level 10 to 20');
    expect(s.line()).toBeNull();
    s.pick('C2');
    expect(s.card()!.querySelector('.dwfs-next-name')!.textContent).toBe('Level 1 to 10');
  });

  it('a veteran never sees the card, even on a low character', async () => {
    const s = await select([212, 4]);
    expect(s.card()).toBeNull();
    s.pick('C2');
    expect(s.card()).toBeNull();
    expect(s.line()!.textContent).toContain('New patch notes, Dec 27');
  });

  it('level 20 is not a new player', async () => {
    expect((await select([20])).card()).toBeNull();
  });

  it('with the levels not known, neither', async () => {
    const s = await select(null);
    expect(s.card()).toBeNull();
    expect(s.line()).toBeNull();
  });

  it('with one character\'s level not known, a low account gets no card', async () => {
    const s = await select([6, 4]); // C1, the higher one, is selected and stays known
    expect(s.card()).not.toBeNull();
    s.view.update({ ...s.state, session: { ...s.state.session!, summaries: { enabled: true, characters: [summary(1, 4)] } } });
    expect(s.card()).toBeNull();
    expect(s.line()).toBeNull();
  });

  it('with no list, neither', async () => {
    const empty: GuideList = { v: 1, series: [] };
    expect((await select([4], { list: empty })).card()).toBeNull();
    expect((await select([200], { list: empty })).line()).toBeNull();
  });

  it('a hidden card stays hidden, and no patch line takes its place', async () => {
    const s = await select([4]);
    s.card()!.querySelector<HTMLElement>('[aria-label="Hide guides here"]')!.click();
    expect(s.card()).toBeNull();
    const again = await select([4]);
    expect(again.card()).toBeNull();
    expect(again.line()).toBeNull();
  });

  it('a dismissed patch stays gone until the next one', async () => {
    const s = await select([200]);
    s.line()!.querySelector<HTMLElement>('[aria-label="Dismiss"]')!.click();
    expect(s.line()).toBeNull();
    expect((await select([200])).line()).toBeNull();
    const newer = guideList({ patches: [guideVideo('p30', { date: '2026-12-30' })] });
    expect((await select([200], { list: newer })).line()!.textContent).toContain('Dec 30');
  });

  it('opening the line opens the patch tab and stores the patch as seen', async () => {
    const s = await select([200]);
    s.line()!.querySelector<HTMLElement>('.dwfs-patch-open')!.click();
    expect(s.openPatches).toHaveBeenCalledTimes(1);
    expect((await select([200])).line()).toBeNull();
  });

  it('opening the Patch notes tab by another route removes the line', async () => {
    const s = await select([200]);
    openGuidesPanel(s.doc, s.doc.body, { level: 200, tab: 'patches', source: fakeSource(guideList()) });
    expect(s.line()).toBeNull();
  });

  it('a patch older than 30 days gets no line', async () => {
    expect((await select([200], { now: new Date(2027, 0, 27) })).line()).toBeNull();
  });
});

const HASH = 'a'.repeat(64);
const CLIPS: ClipSet = { v: 1, clips: [{ id: 'getting-started', lead: 'New', text: 'Start', file: `${HASH}.mp4`, poster: `${HASH}.jpg`, seconds: 247, video: 'l0', at: 0, when: { on: 'none' } }] };
const downloading = (over: Partial<Extract<FilesState, { kind: 'downloading' }>> = {}): FilesState => (
  { kind: 'downloading', source: 'mega', pct: 10, bytesDone: 1, bytesTotal: 10, etaSeconds: 60, rows: [], ...over });
const filesFlow = () => ({ savesToFolder: () => false }) as never;

describe('the video beside a download', () => {
  async function panel(o: { clips?: ClipSet | null; list?: GuideList | null } = {}) {
    const { win, doc } = await dom();
    const p = createFilesPanel(doc, filesFlow(), () => createStartGuide({
      doc, source: fakeSource(o.list === undefined ? guideList() : o.list), clips: async () => (o.clips === undefined ? CLIPS : o.clips), openAll: () => undefined,
    }));
    doc.body.append(p.el);
    const update = async (f: FilesState) => { p.update(f); await ticks(); };
    const block = () => p.el.querySelector<HTMLElement>('.dwfd-guide:not([hidden])');
    return { win, doc, p, update, block };
  }

  it('is there for a mirror download and never for the player\'s own files', async () => {
    for (const mirror of [undefined, 'archive'] as const) {
      const s = await panel();
      await s.update(downloading({ mirror }));
      expect(s.block()).not.toBeNull();
    }
    for (const source of ['local', 'move'] as const) {
      const s = await panel();
      await s.update(downloading({ source }));
      expect(s.block()).toBeNull();
    }
  });

  /** A download with its video started. */
  async function started() {
    const s = await panel();
    await s.update(downloading());
    expect(s.block()!.querySelector('video')).toBeNull(); // nothing plays by itself
    const play = s.block()!.querySelector<HTMLButtonElement>('.dwfd-guide-play')!;
    expect(play.getAttribute('aria-label')).toBe('Play Getting started, 4 minutes');
    play.click();
    const video = s.block()!.querySelector('video')!;
    const pause = vi.spyOn(video, 'pause');
    const load = vi.spyOn(video, 'load');
    return { ...s, video, pause, load };
  }

  it('sits between the progress bar and the mirror line', async () => {
    const s = await panel();
    await s.update(downloading());
    const parts = [...s.block()!.parentElement!.children].map((e) => e.className);
    const at = parts.indexOf('dwfd-guide');
    expect(parts[at - 1]).toBe('dwfd-bar');
    expect(parts[at + 1]).toBe('dwfd-source-line');
  });

  it('keeps one video element over progress ticks and a mirror change', async () => {
    const s = await started();
    expect(s.video.getAttribute('src')).toBe(`/guides/v1/${HASH}.mp4`);
    expect(s.video.getAttribute('preload')).toBe('none');
    expect(s.video.volume).toBeCloseTo(0.6);
    for (const pct of [20, 30, 40]) await s.update(downloading({ pct, mirror: pct === 40 ? 'archive' : undefined }));
    expect(s.block()!.querySelector('video')).toBe(s.video);
    expect(s.pause).not.toHaveBeenCalled();
  });

  it('keeps a started video, untouched, above the ready message until it ends', async () => {
    const s = await started();
    const box = s.video.parentElement!;
    const holder = s.block()!.parentElement!;
    await s.update({ kind: 'ready', persistWarning: false });
    await s.update({ kind: 'ready', persistWarning: true });
    expect(s.block()!.querySelector('video')).toBe(s.video);
    expect(s.video.parentElement).toBe(box);
    expect(s.block()!.parentElement).toBe(holder); // never moved
    expect(s.video.getAttribute('src')).toBe(`/guides/v1/${HASH}.mp4`);
    expect(s.pause).not.toHaveBeenCalled();
    expect(s.load).not.toHaveBeenCalled();
    expect(holder.firstElementChild).toBe(s.block());
    expect(holder.querySelector('.dwfd-ready')).not.toBeNull();
    expect(holder.querySelector('.dwfd-bar')).toBeNull();
    s.video.dispatchEvent(new s.win.Event('ended'));
    expect(s.block()).toBeNull();
    expect(s.video.getAttribute('src')).toBeNull();
    expect(holder.querySelector('.dwfd-ready')).not.toBeNull();
  });

  it('drops a video that was not started, and one that had ended', async () => {
    const fresh = await panel();
    await fresh.update(downloading());
    await fresh.update({ kind: 'ready', persistWarning: false });
    expect(fresh.block()).toBeNull();
    const over = await started();
    Object.defineProperty(over.video, 'ended', { value: true });
    await over.update({ kind: 'ready', persistWarning: false });
    expect(over.block()).toBeNull();
  });

  it('opens the Level 0 video in a new tab with no clip set, and is absent with neither', async () => {
    const s = await panel({ clips: null });
    await s.update(downloading());
    const a = s.block()!.querySelector<HTMLAnchorElement>('a.dwfd-guide-play')!;
    expect(a.getAttribute('href')).toBe('https://www.youtube.com/watch?v=l0');
    expect(a.getAttribute('target')).toBe('_blank');
    const none = await panel({ clips: null, list: null });
    await none.update(downloading());
    expect(none.block()).toBeNull();
  });

  it('is released when the Start screen goes away', async () => {
    const { doc } = await dom();
    const view = createStartView({
      doc, account: {} as never, files: filesFlow(), win: null, guides: { source: fakeSource(guideList()), clips: async () => CLIPS, openAll: () => undefined },
    });
    doc.body.append(view.el);
    view.update({ ...initialState(), files: downloading() });
    await ticks();
    view.el.querySelector<HTMLButtonElement>('.dwfd-guide-play')!.click();
    const video = view.el.querySelector('video')!;
    view.dispose!();
    expect(video.getAttribute('src')).toBeNull();
  });
});

describe('the front door', () => {
  async function door(levels: number[], list: GuideList = guideList()) {
    const { win, doc } = await dom();
    const characters = levels.map((_, i) => ({ guid: i + 1, name: `C${i + 1}`, deleted: false }));
    const client = { start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined };
    const d = createFrontDoor({
      doc, clock: instantClock(), selection: { get: () => null, set: () => undefined },
      account: {
        server: 'dreamweave', bridgeUrl: 'ws://fake', welcomeDelayMs: 0, save: async () => undefined, getStored: async () => null,
        list: async () => ({ kind: 'listed' as const, accountName: 'tester', slotCount: 11, characters, summaries: { enabled: true, characters: levels.map((l, i) => summary(i + 1, l)) } }),
      },
      files: { client: () => client as unknown as FilesClientLike, pick: async () => [] },
      guides: { source: fakeSource(list), clips: async () => null },
    });
    const link = () => doc.querySelector<HTMLButtonElement>('[data-role="guides-link"]')!;
    const signIn = async () => {
      for (const [id, v] of [['dwfd-acct', 'tester'], ['dwfd-pw', 'password1']]) {
        const i = doc.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true }));
      }
      doc.querySelector('form')!.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
      await ticks();
    };
    const yours = () => doc.querySelector(`#${GUIDES_PANEL_ID} [data-yours] .dwgp-name`)?.textContent ?? null;
    return { win, doc, d, link, signIn, yours };
  }

  it('keeps the patch line while its panel is open, then drops it and moves the focus to the list', async () => {
    const today = new Date().toISOString().slice(0, 10); // the door reads the real clock
    const s = await door([200], guideList({ patches: [guideVideo('now', { date: today })] }));
    await s.signIn();
    const open = s.doc.querySelector<HTMLButtonElement>('.dwfs-patch-open')!;
    open.focus();
    open.click();
    await ticks();
    expect(open.isConnected).toBe(true);
    closeGuidesPanel();
    expect(s.doc.querySelector('.dwfs-patch')).toBeNull();
    expect((s.doc.activeElement as HTMLElement).className).toContain('dwfs-card');
    s.d.dispose();
  });

  it('has the link first on both headers, for the selected character\'s level, and keeps the account\'s best level', async () => {
    const s = await door([4, 12]);
    expect(s.link().parentElement!.firstElementChild).toBe(s.link());
    s.link().click();
    await ticks();
    expect(s.yours()).toBeNull();
    closeGuidesPanel();
    await s.signIn();
    expect(accountBestLevel()).toBe(12);
    expect(s.link().parentElement!.firstElementChild).toBe(s.link());
    s.link().click();
    await ticks();
    expect(s.yours()).toBe('Level 10 to 20'); // highest level is selected first
    s.d.signOut();
    expect(accountBestLevel()).toBeNull();
    expect(s.doc.getElementById(GUIDES_PANEL_ID)).toBeNull();
    s.d.dispose();
  });
});

describe('the two halves', () => {
  afterEach(() => { resetGuidesHost(); resetPageClipSet(); });

  it('fetch the clip set once per page', async () => {
    const { win } = await dom();
    const fetch = vi.fn(async () => ({ ok: true, json: async () => CLIPS }));
    win.fetch = fetch;
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', win.document);
    await pageClipSet((url) => win.fetch(url)); // the front door's video
    wireGuides({ combatStance: () => false, characterLevel: () => 5, landblock: () => null, openReport: () => {}, openGuides: () => ({ close: () => {} }) } satisfies GuideGame);
    notify({ type: 'worldEntered' });
    await ticks();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('review fixes on the door', () => {
  afterEach(() => { resetGuidesHost(); resetPageClipSet(); clearAccountLevel(); vi.useRealTimers(); });

  /** The select view with one low character and a clip set; `files` drives the download. */
  async function waiting(levels: number[] = [1]) {
    const s = await select(levels, {});
    s.view.dispose!();
    const openAll = vi.fn();
    const view = createSelectView({
      doc: s.doc, play: () => undefined, cancelPlay: () => undefined, memory: { get: () => null, set: () => undefined }, win: null, now: () => NOW,
      guides: { source: fakeSource(guideList()), clips: async () => CLIPS, openAll, openPatches: () => undefined },
    });
    s.doc.body.replaceChildren(view.el);
    const update = async (files: FilesState) => { view.update({ ...s.state, files }); await ticks(); };
    const block = () => view.el.querySelector<HTMLElement>('.dwfd-guide:not([hidden])');
    const card = () => view.el.querySelector<HTMLElement>('.dwfs-next');
    return { ...s, view, update, block, card };
  }

  it('D1: a new account gets the video in the card\'s place while a mirror download runs', async () => {
    const s = await waiting();
    await s.update(downloading());
    expect(s.block()!.classList.contains('dwfd-guide-compact')).toBe(true);
    expect(s.card()).toBeNull();
    await s.update({ kind: 'ready', persistWarning: false });
    expect(s.block()).toBeNull();
    expect(s.card()).not.toBeNull();
    await s.update(downloading({ source: 'local' }));
    expect(s.block()).toBeNull();
    const older = await waiting([2]);
    await older.update(downloading());
    expect(older.block()).toBeNull();
    expect(older.card()).not.toBeNull();
  });

  it('D1: a started video outlives the download until it ends, and the close button hides it for good', async () => {
    const s = await waiting();
    await s.update(downloading());
    s.block()!.querySelector<HTMLButtonElement>('.dwfd-guide-play')!.click();
    const video = s.block()!.querySelector('video')!;
    const holder = video.parentElement!.parentElement!;
    await s.update({ kind: 'ready', persistWarning: false });
    expect(s.block()!.querySelector('video')).toBe(video);
    expect(video.parentElement!.parentElement).toBe(holder);
    expect(s.card()).toBeNull();
    video.dispatchEvent(new (s.doc.defaultView as unknown as { Event: typeof Event }).Event('ended'));
    expect(s.block()).toBeNull();
    expect(s.card()).not.toBeNull();

    const again = await waiting();
    await again.update(downloading());
    again.block()!.querySelector<HTMLElement>('[aria-label="Hide guides here"]')!.click();
    expect(again.block()).toBeNull();
    await again.update({ kind: 'ready', persistWarning: false });
    expect(again.card()).toBeNull();
  });

  it('the best level: one unknown character makes it uncertain, unless another is past the new-player levels', () => {
    const slots = [{ guid: 901, deleted: false }, { guid: 902, deleted: false }];
    const of = (level: number) => ({ characters: [{ guid: 901, level }] });
    expect(bestLevel(slots, of(5))).toBeNull();
    expect(bestLevel(slots, of(20))).toBe(20);
    expect(bestLevel([slots[0], { guid: 902, deleted: true }], of(5))).toBe(5);
    characterCreated(902);
    expect(bestLevel(slots, of(5))).toBe(5);
    expect(bestLevel(slots, { characters: [{ guid: 901, level: 5 }, { guid: 902, level: 7 }] })).toBe(7);
  });

  it('D2: a character being deleted does not count toward the best level', async () => {
    const s = await select([4, 200]);
    s.view.update({ ...s.state, session: { ...s.state.session!, characters: [{ guid: 1, name: 'C1', deleted: false }, { guid: 2, name: 'C2', deleted: true }] } });
    expect(s.card()).not.toBeNull();
    const d = createFrontDoor({
      doc: (await dom()).doc, clock: instantClock(),
      account: {
        server: 'dreamweave', bridgeUrl: 'ws://fake', welcomeDelayMs: 0, save: async () => undefined, getStored: async () => null,
        list: async () => ({ kind: 'listed' as const, accountName: 't', slotCount: 11, characters: [{ guid: 1, name: 'C1', deleted: true }], summaries: { enabled: true, characters: [summary(1, 200)] } }),
      },
      files: { client: () => ({ onProgress: () => () => undefined, readState: async () => null }) as unknown as FilesClientLike, pick: async () => [] },
    });
    const doc = d.root.ownerDocument;
    await signIn(doc);
    expect(accountBestLevel()).toBeNull();
    d.dispose();
  });

  it('D3: a store update does not remove the patch line while its panel is open', async () => {
    const s = await select([200]);
    const open = s.view.el.querySelector<HTMLElement>('.dwfs-patch-open')!;
    open.click();
    s.view.update({ ...s.state, files: downloading() });
    expect(open.isConnected).toBe(true);
  });

  it('D4: a failed load is tried again', async () => {
    let up = false;
    const source = createGuideSource({ fetch: async () => { if (!up) throw new Error('down'); return { ok: true, json: async () => guideList(), blob: async () => new Blob() }; } });
    expect(await source.load()).toBeNull();
    up = true;
    expect(await source.load()).toEqual(guideList());
  });

  it('D5: only YouTube videos, wiki pages and the website\'s thumbnails are accepted', () => {
    const bad = [
      guideVideo('a', { url: 'https://youtube.example/watch?v=a' }), guideVideo('b', { read: 'https://example.com/Patch' }),
      guideVideo('c', { thumb: '/thumbs/c.jpg' }), guideVideo('d', { thumb: '/api/web/guides/thumb/../x.jpg' }),
    ];
    const list = parseGuideList({ v: 1, series: [{ id: 'features', videos: [...bad, guideVideo('ok')] }] })!;
    expect(list.series.find((x) => x.id === 'features')!.videos.map((v) => v.id)).toEqual(['ok']);
  });

  it('D6: the clip set fetch is given up after 10 s', async () => {
    vi.useFakeTimers();
    let done: unknown = 'pending';
    void loadClipSet((_url, init) => new Promise((_r, reject) => { init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))); })).then((x) => { done = x; });
    await vi.advanceTimersByTimeAsync(CLIP_FETCH_TIMEOUT_MS);
    expect(done).toBeNull();
  });

  it('D6: a video that will not load leaves the YouTube link', async () => {
    const s = await waiting();
    await s.update(downloading());
    s.block()!.querySelector<HTMLButtonElement>('.dwfd-guide-play')!.click();
    const video = s.block()!.querySelector('video')!;
    video.dispatchEvent(new (s.doc.defaultView as unknown as { Event: typeof Event }).Event('error'));
    expect(s.block()!.querySelector('video')).toBeNull();
    expect(s.block()!.querySelector('a.dwfd-guide-play')!.getAttribute('href')).toBe('https://www.youtube.com/watch?v=l0');
  });

  async function signIn(doc: Document): Promise<void> {
    const win = doc.defaultView as unknown as { Event: typeof Event };
    for (const [id, v] of [['dwfd-acct', 'tester'], ['dwfd-pw', 'password1']]) {
      const i = doc.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true }));
    }
    doc.querySelector('form')!.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
    await ticks();
  }

  /** Sign in on the real door, press Play, then be a level 1 character in the world. */
  async function intoTheWorld(summaries: CharacterSummary[] | null) {
    const { win, doc } = await dom();
    const onPlay = vi.fn();
    const client = { start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined };
    const d = createFrontDoor({
      doc, clock: instantClock(), onPlay, selection: { get: () => 1, set: () => undefined },
      account: {
        server: 'dreamweave', bridgeUrl: 'ws://fake', welcomeDelayMs: 0, save: async () => undefined, getStored: async () => null,
        list: async () => ({ kind: 'listed' as const, accountName: 'tester', slotCount: 11, characters: [{ guid: 1, name: 'C1', deleted: false }, { guid: 2, name: 'C2', deleted: false }], summaries: summaries && { enabled: true, characters: summaries } }),
      },
      files: { client: () => client as unknown as FilesClientLike, pick: async () => [] },
    });
    d.markFilesReady();
    await signIn(doc);
    doc.querySelector<HTMLButtonElement>('.dwfs-play')!.click();
    expect(onPlay).toHaveBeenCalledTimes(1);
    d.suspend();

    const help = createHelpIcon(doc, () => undefined);
    help.getBoundingClientRect = () => ({ left: 60, top: 36, right: 96, bottom: 72, width: 36, height: 36 }) as DOMRect;
    doc.body.append(help);
    const base = { lead: 'l', text: 't', file: `${HASH}.mp4`, poster: `${HASH}.jpg`, seconds: 20, video: 'x', at: 0, maxLevel: 20 };
    const clips = [{ ...base, id: 'vendor', when: { on: 'vendor' } }, { ...base, id: 'tip', when: { on: 'none' }, tips: ['welcome'] }];
    vi.stubGlobal('localStorage', memoryStorage());
    const host = configureGuides({
      doc, storage: () => memoryStorage(), now: () => 0, timers: { setInterval: () => 1, clearInterval: () => undefined },
      fetchLike: async () => ({ ok: true, json: async () => ({ v: 1, clips }) }), openUrl: () => undefined,
      game: { combatStance: () => false, characterLevel: () => 1, landblock: () => null, openReport: () => undefined, openGuides: () => ({ close: () => undefined }) },
    });
    await ticks();
    notify({ type: 'worldEntered' });
    notify({ type: 'vendorOpened' });
    const result = { strip: doc.getElementById(STRIP_ROOT_ID), showMe: host.showMe('welcome') };
    d.dispose();
    void win;
    return result;
  }

  it('G1: a level 200 account on the door offers a level 1 character no new-player clip', async () => {
    const r = await intoTheWorld([summary(1, 1), summary(2, 200)]);
    expect(r).toEqual({ strip: null, showMe: null });
  });

  it('G1: Play before the summaries leaves the level unknown, so nothing new-player is offered', async () => {
    expect(await intoTheWorld(null)).toEqual({ strip: null, showMe: null });
  });

  it('G1: the control: a level 1 account is offered both', async () => {
    const r = await intoTheWorld([summary(1, 1), summary(2, 1)]);
    expect(r.strip).not.toBeNull();
    expect(r.showMe).not.toBeNull();
  });

  it('is wired by mountFrontDoor with no override: the link, and the list from the catalog origin', async () => {
    const { doc } = await dom();
    const fetch = vi.fn(async () => { throw new Error('offline'); });
    vi.stubGlobal('fetch', fetch);
    setAccountBackend(memoryBackend());
    const door = mountFrontDoor({
      doc, bridgeUrl: 'wss://relay.test/relay', catalogUrl: 'https://www.mount.test/api/web/chargen',
      client: () => ({ onProgress: () => () => undefined, readState: async () => null }) as unknown as FilesClientLike,
      overrides: { serverStatus: null, prefill: async () => null },
    });
    doc.querySelector<HTMLButtonElement>('[data-role="guides-link"]')!.click();
    await ticks();
    expect((fetch.mock.calls as unknown as string[][]).map((c) => c[0])).toContain('https://www.mount.test/api/web/guides');
    door.dispose();
  });

  it('suspend removes an open panel and its key listener', async () => {
    const { win, doc } = await dom();
    const d = createFrontDoor({
      doc, clock: instantClock(),
      account: { server: 'dreamweave', bridgeUrl: 'ws://fake', welcomeDelayMs: 0, save: async () => undefined, getStored: async () => null, list: async () => ({ kind: 'unreachable' as const }) },
      files: { client: () => ({ onProgress: () => () => undefined, readState: async () => null }) as unknown as FilesClientLike, pick: async () => [] },
      guides: { source: fakeSource(guideList()), clips: async () => null },
    });
    doc.querySelector<HTMLButtonElement>('[data-role="guides-link"]')!.click();
    const heard = vi.fn();
    doc.body.addEventListener('keydown', heard);
    d.suspend();
    expect(doc.getElementById(GUIDES_PANEL_ID)).toBeNull();
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'w', bubbles: true }));
    expect(heard).toHaveBeenCalledTimes(1);
    d.dispose();
  });

  it('a disposed select view listens to nothing and holds no blob URL', async () => {
    const made = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const { doc } = await dom();
    const before = patchSeenListeners();
    const view = createSelectView({
      doc, play: () => undefined, cancelPlay: () => undefined, memory: { get: () => null, set: () => undefined }, win: null, now: () => NOW,
      guides: { source: { ...fakeSource(guideList()), thumbnail: async () => new Blob() }, openPatches: () => undefined },
    });
    view.update({ ...initialState(), view: 'character', session: { username: 't', password: 'REDACTED', accountName: 't', slotCount: 11, likelyCreated: false, notice: null, characters: [{ guid: 1, name: 'C1', deleted: false }], summaries: { enabled: true, characters: [summary(1, 4)] } } });
    await ticks();
    expect(made).toHaveBeenCalled();
    expect(patchSeenListeners()).toBe(before + 1);
    view.dispose!();
    expect(patchSeenListeners()).toBe(before);
    expect(revoked).toHaveBeenCalledWith('blob:x');
    made.mockRestore();
    revoked.mockRestore();
  });
});

describe('last fix round on the door', () => {
  afterEach(() => { resetPageClipSet(); });
  type Ev = { Event: typeof Event };
  const fire = (node: Element, type: string) => node.dispatchEvent(new (node.ownerDocument.defaultView as unknown as Ev).Event(type));

  /** The select view of a level 1 account, its download running. */
  async function waiting(o: { clips?: ClipSet | null; list?: GuideList } = {}) {
    const s = await select([1]);
    s.view.dispose!();
    const focusedList = () => (s.doc.activeElement as HTMLElement | null)?.className.includes('dwfs-card') ?? false;
    const view = createSelectView({
      doc: s.doc, play: () => undefined, cancelPlay: () => undefined, memory: { get: () => null, set: () => undefined }, win: null, now: () => NOW,
      guides: { source: fakeSource(o.list ?? guideList()), clips: async () => (o.clips === undefined ? CLIPS : o.clips), openAll: () => undefined, openPatches: () => undefined },
    });
    s.doc.body.replaceChildren(view.el);
    const update = async (files: FilesState) => { view.update({ ...s.state, files }); await ticks(); };
    await update(downloading());
    const block = () => view.el.querySelector<HTMLElement>('.dwfd-guide:not([hidden])');
    const card = () => view.el.querySelector<HTMLElement>('.dwfs-next');
    const playButton = () => block()!.querySelector<HTMLButtonElement>('button.dwfd-guide-play');
    const play = () => { playButton()!.click(); return block()!.querySelector('video')!; };
    const close = () => block()!.querySelector<HTMLButtonElement>('.dwfd-guide-close')!;
    return { ...s, view, update, block, card, play, playButton, close, focusedList };
  }

  it('the video\'s own close button returns to the poster and does not hide the block', async () => {
    const s = await waiting();
    const video = s.play();
    const close = s.close();
    expect(close.getAttribute('aria-label')).toBe('Close');
    expect(close.parentElement).toBe(video.parentElement);
    close.focus();
    close.click();
    expect(video.getAttribute('src')).toBeNull();
    expect(s.block()!.querySelector('video')).toBeNull();
    expect(s.block()!.dataset.started).toBeUndefined();
    expect(s.doc.activeElement).toBe(s.playButton());
    expect(s.play()).not.toBe(video); // and it can be started again
    await s.update({ kind: 'ready', persistWarning: false });
    s.close().focus();
    s.close().click();
    expect(s.block()).toBeNull();
    expect(s.card()).not.toBeNull();
    expect(s.focusedList()).toBe(true);
  });

  it('a video that ends during the download returns to the poster too', async () => {
    const s = await waiting();
    const video = s.play();
    fire(video, 'ended');
    expect(video.getAttribute('src')).toBeNull();
    expect(s.block()!.querySelector('video')).toBeNull();
    expect(s.playButton()).not.toBeNull();
  });

  it('with nothing to show, the normal card has the slot', async () => {
    const list = guideList({ levels: [guideVideo('l1', { levelMin: 1, levelMax: 10 })] });
    const s = await waiting({ clips: null, list });
    expect(s.block()).toBeNull();
    expect(s.card()).not.toBeNull();
    await s.update(downloading({ pct: 50 }));
    expect(s.card()).not.toBeNull();
    await s.update({ kind: 'ready', persistWarning: false });
    expect(s.card()).not.toBeNull();
  });

  it('disposing the select view releases a playing video', async () => {
    const s = await waiting();
    const video = s.play();
    s.view.dispose!();
    expect(video.getAttribute('src')).toBeNull();
  });

  it('on Start a playing video outlives a failed download, until it ends or is closed', async () => {
    for (const how of ['ended', 'close'] as const) {
      const { doc } = await dom();
      const p = createFilesPanel(doc, filesFlow(), () => createStartGuide({ doc, source: fakeSource(guideList()), clips: async () => CLIPS, openAll: () => undefined }));
      doc.body.append(p.el);
      p.update(downloading());
      await ticks();
      p.el.querySelector<HTMLButtonElement>('.dwfd-guide-play')!.click();
      const video = p.el.querySelector('video')!;
      p.update({ kind: 'choose', consent: true, error: 'The download failed.' });
      expect(p.el.querySelector('video')).toBe(video);
      expect(video.getAttribute('src')).not.toBeNull();
      if (how === 'ended') fire(video, 'ended');
      else p.el.querySelector<HTMLButtonElement>('.dwfd-guide-close')!.click();
      expect(video.getAttribute('src')).toBeNull();
      expect(p.el.querySelector('.dwfd-guide')).toBeNull();
    }
  });

  it('on Start, a video closed after the download hands the focus to the card; one that fails then keeps its link', async () => {
    const start = async () => {
      const { doc } = await dom();
      const p = createFilesPanel(doc, filesFlow(), () => createStartGuide({ doc, source: fakeSource(guideList()), clips: async () => CLIPS, openAll: () => undefined }));
      doc.body.append(p.el);
      p.update(downloading());
      await ticks();
      p.el.querySelector<HTMLButtonElement>('.dwfd-guide-play')!.click();
      const choose = { kind: 'choose', consent: true, error: 'The download failed.' } as const;
      p.update(choose);
      return { doc, p, choose };
    };
    const closed = await start();
    const x = closed.p.el.querySelector<HTMLButtonElement>('.dwfd-guide-close')!;
    x.focus();
    x.click();
    expect(closed.doc.activeElement!.tagName).toBe('BUTTON');
    expect(closed.p.el.contains(closed.doc.activeElement)).toBe(true);
    const failed = await start();
    fire(failed.p.el.querySelector('video')!, 'error');
    failed.p.update(failed.choose);
    expect(failed.p.el.querySelector('a.dwfd-guide-play')).not.toBeNull();
  });

  it('the clip set is asked for again after a failed first load', async () => {
    const fetch = vi.fn(async () => ({ ok: false, json: async () => null }));
    expect(await pageClipSet(fetch)).toBeNull();
    await pageClipSet(fetch);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
