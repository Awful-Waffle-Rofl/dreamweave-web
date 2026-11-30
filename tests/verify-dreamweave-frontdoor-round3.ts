/**
 * DreamWeave front door, round 3: the signed-in "Game files" screen, Play at the top of the select list, the
 * DreamWeave mark and the Discord / website links in the header, and the game-folder picker.
 *
 * Everything but the folder picker's own unit cases drives the real DOM (happy-dom) through a mounted front door.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import type { ListOutcome } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import { createFrontDoor, instantClock, type FrontDoor } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import { FilesFlow, type FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { MAX_DEPTH, pickFromFolderList, pickGameFolder, type FolderPick } from '../packages/renderer/src/dreamweave/frontdoor/folderPicker.js';
import { HEADER_COPY, START_COPY, SELECT_COPY, TODO_COPY, fill } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import { createStore } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { FRONT_DOOR_ROOT_ID } from '../packages/renderer/src/dreamweave/frontdoor/kit.js';
import { DAT_FILE_NAMES, REQUIRED_ROLES } from '../packages/renderer/src/dreamweave/files/pins.js';
import { resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { resetReturnWiring } from '../packages/renderer/src/dreamweave/return/wiring.js';

afterEach(() => { resetReturnWiring(); resetEdition(); });

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const ticks = async (n = 6) => { for (let i = 0; i < n; i++) await tick(); };
const NAMES = REQUIRED_ROLES.map((r) => DAT_FILE_NAMES[r]);

// -- folder picker: the unit cases ---------------------------------------------------------------------------

type Tree = { [name: string]: Tree | string };
function dirHandle(name: string, tree: Tree, opened: string[], path = ''): unknown {
  return {
    kind: 'directory', name,
    async *values() {
      for (const [n, v] of Object.entries(tree)) {
        if (typeof v === 'string') yield { kind: 'file', name: n, getFile: async () => { opened.push(`${path}${n}`); return new File([v], n); } };
        else yield dirHandle(n, v, opened, `${path}${n}/`);
      }
    },
  };
}
const winWith = (tree: Tree, opened: string[]) => ({ showDirectoryPicker: async () => dirHandle('Root', tree, opened) });
const fileAt = (rel: string): File => { const f = new File(['x'], rel.split('/').pop()!); Object.defineProperty(f, 'webkitRelativePath', { value: rel }); return f; };

describe('the folder picker (showDirectoryPicker)', () => {
  it('finds the three names case-insensitively, opens ONLY those three, and returns them in role order', async () => {
    const opened: string[] = [];
    const r = await pickGameFolder(winWith({ 'CLIENT_PORTAL.DAT': 'a', 'client_Cell_1.dat': 'b', 'Client_Local_English.dat': 'c', 'client_highres.dat': 'd', 'notes.txt': 'e', 'save.sav': 'f' }, opened));
    expect(r.kind).toBe('files');
    expect((r as Extract<FolderPick, { kind: 'files' }>).files.map((f) => f.name)).toEqual(['CLIENT_PORTAL.DAT', 'client_Cell_1.dat', 'Client_Local_English.dat'].sort((a, b) => NAMES.findIndex((n) => n.toLowerCase() === a.toLowerCase()) - NAMES.findIndex((n) => n.toLowerCase() === b.toLowerCase())));
    expect(opened.sort()).toEqual(['CLIENT_PORTAL.DAT', 'Client_Local_English.dat', 'client_Cell_1.dat']); // highres and the others never opened
  });

  it(`looks at most ${MAX_DEPTH} levels down: two is found, three is not`, async () => {
    const two = await pickGameFolder(winWith({ a: { b: { 'client_portal.dat': '1', 'client_cell_1.dat': '2', 'client_local_English.dat': '3' } } }, []));
    expect(two.kind).toBe('files');
    const three = await pickGameFolder(winWith({ a: { b: { c: { 'client_portal.dat': '1', 'client_cell_1.dat': '2', 'client_local_English.dat': '3' } } } }, []));
    expect(three).toEqual({ kind: 'missing', missing: NAMES });
  });

  it('takes the shallowest copy of a name', async () => {
    const opened: string[] = [];
    await pickGameFolder(winWith({ old: { 'client_portal.dat': 'deep' }, 'client_portal.dat': 'top', 'client_cell_1.dat': 'c', 'client_local_English.dat': 'l' }, opened));
    expect(opened).toContain('client_portal.dat');
    expect(opened).not.toContain('old/client_portal.dat');
  });

  it('names exactly the missing files; a cancelled picker is cancelled; no picker is unsupported; a throw is failed', async () => {
    expect(await pickGameFolder(winWith({ 'client_portal.dat': 'a' }, []))).toEqual({ kind: 'missing', missing: ['client_cell_1.dat', 'client_local_English.dat'] });
    expect(await pickGameFolder({ showDirectoryPicker: async () => { throw Object.assign(new Error('x'), { name: 'AbortError' }); } })).toEqual({ kind: 'cancelled' });
    expect(await pickGameFolder({})).toEqual({ kind: 'unsupported' });
    expect(await pickGameFolder({ showDirectoryPicker: async () => { throw new Error('denied'); } })).toEqual({ kind: 'failed' });
  });
});

describe('the folder input list (webkitdirectory fallback)', () => {
  it('filters by name, case-insensitively, within the same depth, and ignores everything else', () => {
    const list = [fileAt('Game/CLIENT_PORTAL.DAT'), fileAt('Game/Client_Cell_1.dat'), fileAt('Game/sub/client_local_English.dat'), fileAt('Game/client_highres.dat'), fileAt('Game/readme.txt')];
    const r = pickFromFolderList(list) as Extract<FolderPick, { kind: 'files' }>;
    expect(r.kind).toBe('files');
    expect(r.files).toHaveLength(3);
    expect(r.files).not.toContain(list[3]);
  });
  it('too deep, partial and empty lists', () => {
    expect(pickFromFolderList([fileAt('G/a/b/c/client_portal.dat'), fileAt('G/client_cell_1.dat'), fileAt('G/client_local_English.dat')])).toEqual({ kind: 'missing', missing: ['client_portal.dat'] });
    expect(pickFromFolderList([fileAt('G/x.txt')])).toEqual({ kind: 'missing', missing: NAMES });
    expect(pickFromFolderList([])).toEqual({ kind: 'cancelled' });
  });
});

// -- FilesFlow.chooseFolder ----------------------------------------------------------------------------------

function fakeClient() {
  return {
    start: vi.fn(async (_req: unknown) => ({ ok: true, status: 'complete', files: [], perFile: [], state: null })),
    cancel: vi.fn(async () => ({ ok: true })),
    readState: vi.fn(async () => null),
    onProgress: () => () => undefined,
  };
}
describe('FilesFlow: the folder', () => {
  const three = NAMES.map((n) => new File(['x'], n));
  it('all three: imports them as local files; unsupported: opens the fallback; missing: says which; cancelled: nothing', async () => {
    const client = fakeClient();
    let next: FolderPick = { kind: 'files', files: three };
    const store = createStore();
    const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: async () => [], pickFolder: async () => next });
    const fallback = vi.fn();
    await flow.chooseFolder(fallback);
    expect(client.start).toHaveBeenCalledWith({ source: 'local', files: three });
    expect(fallback).not.toHaveBeenCalled();

    const s2 = createStore();
    const f2 = new FilesFlow(s2, { client: () => client as unknown as FilesClientLike, pick: async () => [], pickFolder: async () => next });
    next = { kind: 'unsupported' };
    await f2.chooseFolder(fallback);
    expect(fallback).toHaveBeenCalledTimes(1);
    next = { kind: 'missing', missing: ['client_cell_1.dat', 'client_portal.dat'] };
    await f2.chooseFolder(fallback);
    expect(s2.get().files).toEqual({ kind: 'choose', consent: false, error: fill(TODO_COPY.folderMissing, { names: 'client_cell_1.dat, client_portal.dat' }) });
    next = { kind: 'cancelled' };
    client.start.mockClear();
    await f2.chooseFolder(fallback);
    expect(client.start).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledTimes(1);
  });
});

// -- the rendered door ---------------------------------------------------------------------------------------

const LISTED: ListOutcome = { kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [{ guid: 1, name: 'Aerin', deleted: false }, { guid: 2, name: 'Bram', deleted: false }] };

async function rig(o: { pickFolder?: () => Promise<FolderPick> } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
  const doc = win.document as Document;
  const client = fakeClient();
  const door: FrontDoor = createFrontDoor({
    doc, clock: instantClock(),
    account: { server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: 0, list: async () => LISTED, save: async () => undefined, getStored: async () => null },
    files: { client: () => client as unknown as FilesClientLike, pick: async () => [], pickFolder: o.pickFolder },
    prefill: async () => null,
  });
  await ticks(2);
  const q = <T extends Element>(sel: string): T => doc.querySelector<T>(sel) as T;
  const qa = <T extends Element>(sel: string): T[] => [...doc.querySelectorAll<T>(sel)];
  const type = (id: string, v: string): void => { const i = doc.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true })); };
  const signIn = async (): Promise<void> => {
    type('dwfd-acct', 'lanternrunner'); type('dwfd-pw', 'hunter2hunter2');
    q<HTMLFormElement>('form').dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
    await ticks(10);
  };
  const text = (): string => doc.getElementById(FRONT_DOOR_ROOT_ID)!.textContent ?? '';
  return { win, doc, door, client, q, qa, signIn, text };
}
type Rig = Awaited<ReturnType<typeof rig>>;
const filesEntry = (r: Rig) => r.q<HTMLButtonElement>('[data-role="files-entry"]');
const dsLinks = (r: Rig) => r.qa<HTMLAnchorElement>('.dwfd-header .dwfd-nav a');

describe('the header', () => {
  it('shows the DreamWeave mark (not the old infinity) on every screen', async () => {
    const r = await rig();
    const mark = (): string => r.q('.dwfd-brand svg').outerHTML;
    expect(mark()).toContain('dwfd-mark-g');
    expect(mark()).toContain('rotate(45 32 32)');
    await r.signIn();
    expect(r.door.state().view).toBe('character');
    expect(mark()).toContain('dwfd-mark-g');
    r.door.show('creator');
    expect(mark()).toContain('dwfd-mark-g');
  });

  it('carries the Discord and website links, in a new tab, on the Start, select and creator screens', async () => {
    const r = await rig();
    const check = (): void => {
      const byText = new Map(dsLinks(r).map((a) => [a.textContent, a]));
      for (const [label, href] of [[HEADER_COPY.website, HEADER_COPY.websiteHref], [HEADER_COPY.discord, HEADER_COPY.discordHref]] as const) {
        const a = byText.get(label)!;
        expect(a.getAttribute('href')).toBe(href);
        expect(a.getAttribute('target')).toBe('_blank');
        expect(a.getAttribute('rel')).toBe('noopener noreferrer');
      }
    };
    check();
    await r.signIn();
    check();
    r.door.show('creator');
    check();
    expect(HEADER_COPY.discordHref).toBe('https://discord.gg/p2h3yca4BD');
    expect(HEADER_COPY.websiteHref).toBe('https://acdreamweave.com');
  });
});

describe('Game files after sign-in', () => {
  it('is not offered before sign-in, and is offered next to the files status once signed in', async () => {
    const r = await rig();
    expect(filesEntry(r)).toBeNull();
    await r.signIn();
    expect(filesEntry(r).textContent).toBe(HEADER_COPY.manageFiles);
    r.door.markFilesReady();
    expect(r.q('.dwfd-header-right').textContent).toContain(HEADER_COPY.filesReadyChip);
    expect(r.q('.dwfd-header-right').textContent).toContain(HEADER_COPY.manageFiles);
  });

  it('opens the files panel without signing out, and Back returns to the same character screen', async () => {
    const r = await rig();
    await r.signIn();
    r.q<HTMLButtonElement>('.dwfs-card[data-guid="2"]').click(); // pick the second character
    const before = r.q('.dwfs');
    filesEntry(r).click();
    expect(r.door.state().filesPanel).toBe(true);
    expect(r.door.state().session?.username).toBe('lanternrunner');
    expect(r.q('.dwfd-files-screen')).not.toBeNull();
    expect(r.q('.dwfd-files-screen .dwfd-option')).not.toBeNull(); // the real dat-management UI (choose state)
    expect((r.q('.dwfs').parentElement as HTMLElement).querySelector('.dwfs')!.getAttribute('style') ?? '').toContain('display: none');
    expect(filesEntry(r).getAttribute('aria-pressed')).toBe('true');
    [...r.qa<HTMLButtonElement>('.dwfd-files-screen button')].find((b) => b.textContent === HEADER_COPY.backFromFiles)!.click();
    expect(r.door.state().filesPanel).toBe(false);
    expect(r.q('.dwfd-files-screen')).toBeNull();
    expect(r.q('.dwfs')).toBe(before); // the same mounted view, not rebuilt
    expect((r.q('.dwfs') as HTMLElement).style.display).toBe('');
    expect(r.q('.dwfs-card[data-guid="2"]').getAttribute('aria-checked')).toBe('true'); // selection kept
    expect(r.door.state().view).toBe('character');
  });

  it('the header entry toggles; the same screen shows Use different files when ready, and sign out closes it', async () => {
    const r = await rig();
    await r.signIn();
    r.door.markFilesReady();
    filesEntry(r).click();
    expect(r.q('.dwfd-files-screen .dwfd-ready-title')).not.toBeNull();
    filesEntry(r).click();
    expect(r.q('.dwfd-files-screen')).toBeNull();
    filesEntry(r).click();
    r.qa<HTMLButtonElement>('.dwfd-header .dwfd-linkbtn').find((b) => b.textContent === HEADER_COPY.signOut)!.click();
    expect(r.door.state().filesPanel).toBe(false);
    expect(r.door.state().view).toBe('start');
    expect(r.q('.dwfd-files-screen')).toBeNull();
    await r.signIn();
    expect(r.q('.dwfd-files-screen')).toBeNull(); // signing in again does not reopen it
  });

  it('works from the creator screen too, and Back returns to the creator view', async () => {
    const r = await rig();
    await r.signIn();
    r.door.show('creator');
    filesEntry(r).click();
    expect(r.q('.dwfd-files-screen')).not.toBeNull();
    r.qa<HTMLButtonElement>('.dwfd-files-screen button').find((b) => b.textContent === HEADER_COPY.backFromFiles)!.click();
    expect(r.door.state().view).toBe('creator');
  });
});

describe('Play at the top of the character list', () => {
  it('sits in the list column above the character cards, and keeps its disabled / waiting / Cancel states', async () => {
    const r = await rig();
    await r.signIn();
    const list = r.q('.dwfs-list');
    const box = r.q('.dwfs-playbox');
    expect(box.parentElement).toBe(list);
    expect(list.firstElementChild).toBe(box);
    expect(box.compareDocumentPosition(r.q('.dwfs-cards')) & 4).toBe(4); // the cards FOLLOW the play box
    expect(r.q('.dwfs-stage').contains(box)).toBe(false);
    const play = r.q<HTMLButtonElement>('.dwfs-play');
    expect(play.textContent).toBe(fill(SELECT_COPY.play, { name: 'Aerin' }));
    play.click(); // files not ready: waiting
    expect(r.door.state().play?.phase).toBe('waiting');
    expect(play.disabled).toBe(true);
    expect(r.q('.dwfs-live').textContent).toBe(SELECT_COPY.waitingForFiles);
    const cancel = r.q<HTMLButtonElement>('.dwfs-wait .dwfd-linkbtn');
    expect(cancel.hidden).toBe(false);
    cancel.click();
    expect(r.door.state().play).toBeNull();
  });
});

describe('Choose game folder (the Start screen and the Game files screen)', () => {
  const folderBtn = (r: Rig) => r.qa<HTMLButtonElement>('.dwfd-option button').find((b) => b.textContent === START_COPY.chooseFolder)!;
  const filesBtn = (r: Rig) => r.qa<HTMLButtonElement>('.dwfd-option button').find((b) => b.textContent === START_COPY.chooseFiles)!;

  it('offers the folder first and the individual files as the secondary option', async () => {
    const r = await rig();
    expect(folderBtn(r)).toBeDefined();
    expect(filesBtn(r).textContent).toBe('Choose files instead');
    expect(r.q('input[webkitdirectory]')).not.toBeNull();
  });

  it('a folder with all three imports them in one step', async () => {
    const three = NAMES.map((n) => new File(['x'], n));
    const r = await rig({ pickFolder: async () => ({ kind: 'files', files: three }) });
    folderBtn(r).click();
    await ticks();
    expect(r.client.start).toHaveBeenCalledWith({ source: 'local', files: three });
  });

  it('a folder missing files names them on screen and imports nothing; the player can pick again', async () => {
    const r = await rig({ pickFolder: async () => ({ kind: 'missing', missing: ['client_cell_1.dat'] }) });
    folderBtn(r).click();
    await ticks();
    expect(r.client.start).not.toHaveBeenCalled();
    expect(r.text()).toContain(fill(TODO_COPY.folderMissing, { names: 'client_cell_1.dat' }));
    expect(folderBtn(r)).toBeDefined();
  });

  it('without a directory picker, the folder input opens, and its list is filtered to the three names', async () => {
    const r = await rig({ pickFolder: async () => ({ kind: 'unsupported' }) });
    const input = r.q<HTMLInputElement>('input[webkitdirectory]');
    const clicked = vi.fn();
    input.click = clicked;
    folderBtn(r).click();
    await ticks();
    expect(clicked).toHaveBeenCalledTimes(1);
    const list = [...NAMES.map((n) => fileAt(`Game/${n}`)), fileAt('Game/other.bin')];
    Object.defineProperty(input, 'files', { value: list, configurable: true });
    input.dispatchEvent(new r.win.Event('change', { bubbles: true }));
    await ticks();
    const sent = (r.client.start.mock.calls[0][0] as { files: File[] }).files;
    expect(sent.map((f) => f.name)).toEqual(NAMES);
  });

  it('works from the Game files screen after sign-in, too', async () => {
    const three = NAMES.map((n) => new File(['x'], n));
    const r = await rig({ pickFolder: async () => ({ kind: 'files', files: three }) });
    await r.signIn();
    filesEntry(r).click();
    r.qa<HTMLButtonElement>('.dwfd-files-screen .dwfd-option button').find((b) => b.textContent === START_COPY.chooseFolder)!.click();
    await ticks();
    expect(r.client.start).toHaveBeenCalledWith({ source: 'local', files: three });
  });
});
