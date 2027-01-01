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
import { accountBestLevel } from '../packages/renderer/src/dreamweave/guides/accountLevel.js';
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

  it('drops a video that was not started, one that had ended, and any video on an error', async () => {
    const fresh = await panel();
    await fresh.update(downloading());
    await fresh.update({ kind: 'ready', persistWarning: false });
    expect(fresh.block()).toBeNull();
    const over = await started();
    Object.defineProperty(over.video, 'ended', { value: true });
    await over.update({ kind: 'ready', persistWarning: false });
    expect(over.block()).toBeNull();
    const failed = await started();
    await failed.update({ kind: 'choose', consent: true, error: 'x' });
    expect(failed.block()).toBeNull();
    expect(failed.pause).toHaveBeenCalled();
    expect(failed.video.getAttribute('src')).toBeNull();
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
