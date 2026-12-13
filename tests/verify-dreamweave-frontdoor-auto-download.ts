/**
 * DreamWeave front door: the first sign-in starts the game-files download by itself (owner, 2026-12-12).
 *
 * When the boot gate found the files not ready, the consent box is still ticked and the player has chosen nothing else,
 * signing in starts the browser download (the one route needing no click). It does not start when the box was
 * unticked, when the player used any files control first, when a bound folder shows its reconnect or problem notice,
 * when another error shows, when the files are already ready, or a second time on the same page.
 */
import { describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { createFrontDoor, instantClock } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import { FilesFlow, type FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { createStore } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import type { FolderRouteDeps } from '../packages/renderer/src/dreamweave/files/folderRoute.js';
import type { DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';

const VERSION_TEXT = 'client_local_English.dat is version 493; DreamWeave needs version 994.';
const noFolder: FolderRouteDeps = { resolve: async () => ({ kind: 'opfs', folder: null }) };
const promptFolder: FolderRouteDeps = {
  resolve: async () => ({ kind: 'opfs', folder: { status: 'prompt', mode: 'install', folderName: 'Game' } }),
  getBinding: async () => ({ handle: {} } as never),
};
const deniedFolder: FolderRouteDeps = { resolve: async () => ({ kind: 'opfs', folder: { status: 'denied', mode: 'install', folderName: 'Game' } }) };

function rig(o: { route?: FolderRouteDeps; state?: DatStateV1 | null } = {}) {
  const client = {
    start: vi.fn((_req: unknown) => new Promise<never>(() => undefined)),
    cancel: vi.fn(async () => ({ ok: true })),
    forceStop: vi.fn(),
    ownerId: 'page-owner',
    readState: vi.fn(async () => o.state ?? null),
    onProgress: () => () => undefined,
  };
  const store = createStore();
  const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: async () => [], route: o.route ?? noFolder });
  /** What the door does on a sign-in: the session appears, then FilesFlow.signedIn. */
  const signIn = (): void => {
    store.update((s) => ({ ...s, session: { username: 'a', password: 'REDACTED', accountName: 'a', characters: [], slotCount: 11, summaries: null, likelyCreated: false, notice: null } }));
    flow.signedIn();
  };
  const signOut = (): void => { store.update((s) => ({ ...s, session: null })); };
  return { client, store, flow, signIn, signOut };
}
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
const megaStarts = (c: ReturnType<typeof rig>['client']) => c.start.mock.calls.filter(([r]) => (r as { source?: string }).source === 'mega');

describe('first sign-in starts the browser download', () => {
  it('files needed, box ticked, nothing chosen: signing in starts mega into the browser, with consent', async () => {
    const { client, store, flow, signIn } = rig();
    flow.needed();
    await settle();
    expect(client.start).not.toHaveBeenCalled(); // nothing before the sign-in
    signIn();
    await settle();
    expect(megaStarts(client)).toHaveLength(1);
    expect(client.start.mock.calls[0]![0]).toEqual({ source: 'mega', consent: true });
    expect(store.get().files.kind).toBe('downloading');
  });

  it('a sign-in before the folder check finished waits for it, then starts', async () => {
    const { client, flow, signIn } = rig();
    flow.needed();
    signIn();
    await settle();
    expect(megaStarts(client)).toHaveLength(1);
  });

  it('the version notice does not stop it (the stored copy was refused, so the files are needed again)', async () => {
    const state = { files: { local: { complete: false, versionVerdict: true, error: VERSION_TEXT } } } as unknown as DatStateV1;
    const { client, store, flow, signIn } = rig({ state });
    flow.needed();
    await settle();
    const f = store.get().files;
    expect(f.kind === 'choose' && f.error).toBe(VERSION_TEXT);
    signIn();
    await settle();
    expect(megaStarts(client)).toHaveLength(1);
  });

  it('once per page: a second sign-in does not start it again', async () => {
    const { client, flow, signIn } = rig();
    flow.needed();
    signIn();
    await settle();
    signIn();
    await settle();
    expect(client.start).toHaveBeenCalledTimes(1);
  });
});

describe('it does not start', () => {
  it('when the box is unticked (seeded, so the consent guard is tested on its own, not through touched)', async () => {
    const { client, store, flow, signIn } = rig();
    flow.needed();
    await settle();
    store.update((s) => ({ ...s, files: { kind: 'choose', consent: false, error: null } }));
    signIn();
    await settle();
    expect(client.start).not.toHaveBeenCalled();
  });

  it('when the player used a files control first, even with the box ticked again', async () => {
    const { client, flow, signIn } = rig();
    flow.needed();
    await settle();
    flow.setConsent(false);
    flow.setConsent(true);
    signIn();
    await settle();
    expect(client.start).not.toHaveBeenCalled();
  });

  it('when the player picked their own files (cancelled picker counts as a choice too)', async () => {
    const { client, flow, signIn } = rig();
    flow.needed();
    await settle();
    await flow.chooseFiles(() => undefined);
    signIn();
    await settle();
    expect(client.start).not.toHaveBeenCalled();
  });

  it('when a bound folder asks to reconnect', async () => {
    const { client, store, flow, signIn } = rig({ route: promptFolder });
    flow.needed();
    signIn();
    await settle();
    const f = store.get().files;
    expect(f.kind === 'choose' && f.folder?.phase).toBe('reconnect');
    expect(client.start).not.toHaveBeenCalled();
  });

  it('when a bound folder has a problem', async () => {
    const { client, store, flow, signIn } = rig({ route: deniedFolder });
    flow.needed();
    signIn();
    await settle();
    const f = store.get().files;
    expect(f.kind === 'choose' && f.folder?.phase).toBe('problem');
    expect(client.start).not.toHaveBeenCalled();
  });

  it('when the files were ready at boot (the gate never asked for them)', async () => {
    const { client, flow, signIn } = rig();
    flow.markReady();
    signIn();
    await settle();
    expect(client.start).not.toHaveBeenCalled();
  });

  it('when the folder check finds the files ready (a bound folder in use)', async () => {
    const { client, store, flow, signIn } = rig({ route: { resolve: async () => ({ kind: 'folder' }) as never } });
    flow.needed();
    signIn();
    await settle();
    expect(store.get().files.kind).toBe('ready');
    expect(client.start).not.toHaveBeenCalled();
  });

  it('when the player signed out again before the folder check ended', async () => {
    const { client, flow, signIn, signOut } = rig();
    signIn();
    signOut();
    flow.needed();
    await settle();
    expect(client.start).not.toHaveBeenCalled();
  });

  it('(a sign-in that came before the gate asked for the files, still signed in, starts once they are needed)', async () => {
    const { client, flow, signIn } = rig();
    signIn();
    await settle();
    expect(client.start).not.toHaveBeenCalled();
    flow.needed();
    await settle();
    expect(megaStarts(client)).toHaveLength(1);
  });
});

describe('the mounted front door', () => {
  async function door(o: { consentOff?: boolean } = {}) {
    const { client } = rig();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
    const doc = win.document as Document;
    const d = createFrontDoor({
      doc, clock: instantClock(),
      account: { server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: 0, list: async () => ({ kind: 'listed', accountName: 'a', slotCount: 11, characters: [] }) as never, save: async () => undefined, getStored: async () => null },
      files: { client: () => client as unknown as FilesClientLike, pick: async () => [], route: noFolder },
      prefill: async () => null,
    });
    d.needFiles();
    await settle();
    if (o.consentOff) {
      const box = [...doc.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].find((i) => i.closest('label')?.textContent?.includes('mega.nz'))!;
      box.click();
      await settle();
    }
    const signIn = async (): Promise<void> => {
      const set = (id: string, v: string): void => { const i = doc.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true })); };
      set('dwfd-acct', 'lanternrunner'); set('dwfd-pw', 'hunter2hunter2');
      doc.querySelector('form')!.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
      await settle();
    };
    return { d, client, signIn };
  }

  it('signing in through the Start form starts the browser download once; sign out and in again starts nothing more', async () => {
    const { d, client, signIn } = await door();
    expect(client.start).not.toHaveBeenCalled();
    await signIn();
    expect(megaStarts(client)).toHaveLength(1);
    expect(client.start.mock.calls[0]![0]).toEqual({ source: 'mega', consent: true });
    d.signOut();
    await settle();
    await signIn();
    expect(client.start).toHaveBeenCalledTimes(1);
  });

  it('the box unticked on the Start screen: signing in starts nothing', async () => {
    const { d, client, signIn } = await door({ consentOff: true });
    expect(d.state().files).toMatchObject({ kind: 'choose', consent: false });
    await signIn();
    expect(d.state().session).not.toBeNull();
    expect(client.start).not.toHaveBeenCalled();
  });
});
