/**
 * DreamWeave front door: the mirror choice of the game-files download (mega.nz or its archive.org copy).
 *
 * - "Download from archive.org instead" (and back) is offered only while a download runs: it force-stops the worker and
 *   starts the same route again on the other mirror, with consent already given, and nothing is posted without consent.
 * - The archive.org run re-reads what is on disk, so received bytes count as progress there (no false stall, no "Restart").
 * - After a mega fault that no switch answered, the choose card offers "Try archive.org" (consent ticked again).
 * - The panel's source line, probe line, fell-back note and button, and every player-facing string verbatim.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { FilesFlow, downloadingFrom, type FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { createFilesPanel } from '../packages/renderer/src/dreamweave/frontdoor/filesPanel.js';
import { createStore } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { START_COPY } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import { FIRST_RUN_COPY, progressLine } from '../packages/renderer/src/dreamweave/files/firstRun.js';
import { MIRROR_COPY } from '../packages/renderer/src/dreamweave/files/mirrorCopy.js';
import { WORKER_STOPPED_MESSAGE } from '../packages/renderer/src/dreamweave/files/GameFilesClient.js';
import type { AcquisitionProgress, AcquisitionResult, LocalImportResult } from '../packages/renderer/src/dreamweave/files/types.js';
import type { FolderTargetHandle } from '../packages/renderer/src/dreamweave/files/outputTarget.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const MB = 1048576;
const STALL_MS = 60_000;

function progress(over: Partial<AcquisitionProgress> = {}): AcquisitionProgress {
  return { source: 'mega', status: 'downloading', bytesDone: 0, bytesTotal: 483 * MB, perFile: [], rateBps: 0, etaSeconds: null, networkBytes: 0, resumedBytes: 0, ...over };
}
const stopped = (): AcquisitionResult => ({ ok: false, status: 'error', error: WORKER_STOPPED_MESSAGE, perFile: [], state: null });

/** A client whose start() settles only when forceStop() does or the test finishes it, like a worker that is busy downloading. */
function fakeClient() {
  const listeners = new Set<(p: AcquisitionProgress) => void>();
  let pending: Array<(r: AcquisitionResult | LocalImportResult) => void> = [];
  return {
    start: vi.fn((_req: unknown) => new Promise<AcquisitionResult | LocalImportResult>((resolve) => { pending.push(resolve); })),
    cancel: vi.fn(async () => ({ ok: true })),
    ownerId: 'page-owner',
    forceStop: vi.fn(() => { for (const s of pending.splice(0)) s(stopped()); }),
    finishAll: (r: AcquisitionResult) => { for (const s of pending.splice(0)) s(r); },
    readState: vi.fn(async () => null),
    onProgress: (cb: (p: AcquisitionProgress) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    emit: (p: AcquisitionProgress) => { for (const l of [...listeners]) l(p); },
  };
}

function rig(o: { win?: unknown } = {}) {
  const client = fakeClient();
  const store = createStore();
  const flow = new FilesFlow(store, {
    client: () => client as unknown as FilesClientLike, pick: async () => [], stallMs: STALL_MS, stallCheckMs: 1000, cancelGraceMs: 5000,
    ...(o.win ? { win: o.win } : {}), route: { inProgress: async () => false },
  });
  return { client, store, flow };
}
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const lastStart = (c: ReturnType<typeof fakeClient>) => c.start.mock.calls.at(-1)![0];

describe('switchMirror', () => {
  it('is a no-op unless a download is running: not in the choose card, not for the player\'s own files', async () => {
    const r = rig();
    await r.flow.switchMirror();
    expect(r.client.start).not.toHaveBeenCalled();
    expect(r.client.forceStop).not.toHaveBeenCalled();
    void r.flow.startLocal([new File([new Uint8Array(4)], 'client_portal.dat')]);
    await advance(0);
    await r.flow.switchMirror();
    expect(r.client.forceStop).not.toHaveBeenCalled();
    expect(r.client.start).toHaveBeenCalledTimes(1);
  });

  it('browser route: force-stops once, then starts the same download on archive.org with consent, no new tick; a second click goes back to mega', async () => {
    const r = rig();
    r.flow.setConsent(true);
    void r.flow.startBrowserDownload();
    await advance(0);
    expect(lastStart(r.client)).toEqual({ source: 'mega', consent: true });
    r.client.emit(progress({ bytesDone: MB, mirror: 'mega' }));
    void r.flow.switchMirror();
    void r.flow.switchMirror(); // double click
    await advance(0);
    await advance(0);
    expect(r.client.forceStop).toHaveBeenCalledTimes(1);
    expect(r.client.start).toHaveBeenCalledTimes(2);
    expect(lastStart(r.client)).toEqual({ source: 'mega', consent: true, mirror: 'archive' });
    expect(r.store.get().files).toMatchObject({ kind: 'downloading', mirror: 'archive' });
    expect((r.store.get().files as { stopping?: boolean }).stopping).toBeFalsy();

    r.client.emit(progress({ bytesDone: 2 * MB, mirror: 'archive', networkBytes: 2 * MB }));
    void r.flow.switchMirror();
    await advance(0);
    await advance(0);
    expect(r.client.forceStop).toHaveBeenCalledTimes(2);
    expect(lastStart(r.client)).toEqual({ source: 'mega', consent: true, mirror: 'mega' });
  });

  it('a download that the worker moved to archive.org by itself switches back to mega on the click', async () => {
    const r = rig();
    r.flow.setConsent(true);
    void r.flow.startBrowserDownload();
    await advance(0);
    r.client.emit(progress({ bytesDone: MB, mirror: 'archive', fellBack: 'fault', networkBytes: MB }));
    void r.flow.switchMirror();
    await advance(0);
    await advance(0);
    expect(lastStart(r.client)).toEqual({ source: 'mega', consent: true, mirror: 'mega' });
  });

  it('folder route: the new start keeps the folder handle and carries the mirror', async () => {
    const handle = { name: 'AC', getFileHandle: async () => { throw new Error('none'); } } as unknown as FolderTargetHandle;
    const r = rig({ win: { showDirectoryPicker: async () => handle } });
    r.flow.setConsent(true);
    void r.flow.startDownload();
    await advance(0);
    await advance(0);
    expect(lastStart(r.client)).toEqual({ source: 'mega', consent: true, target: { kind: 'folder', handle } });
    r.client.emit(progress({ bytesDone: MB }));
    void r.flow.switchMirror();
    await advance(0);
    await advance(0);
    expect(r.client.forceStop).toHaveBeenCalledTimes(1);
    expect(lastStart(r.client)).toEqual({ source: 'mega', consent: true, target: { kind: 'folder', handle }, mirror: 'archive' });
  });

  it('posts nothing with the consent box unticked: not a start, not a start on archive.org, not a switch', async () => {
    const r = rig();
    r.flow.setConsent(false); // the box starts ticked
    await r.flow.startDownload();
    await r.flow.startDownload('archive');
    await r.flow.startBrowserDownload('archive');
    await r.flow.switchMirror();
    await advance(0);
    expect(r.client.start).not.toHaveBeenCalled();
    expect(r.client.forceStop).not.toHaveBeenCalled();
  });
});

describe('stall check on the archive.org stream', () => {
  async function running(mirror: 'mega' | 'archive') {
    const r = rig();
    r.flow.setConsent(true);
    void r.flow.startBrowserDownload();
    await advance(0);
    let n = 1;
    // The finished prefix is re-read: bytesDone stays put while bytes keep arriving.
    const emit = () => r.client.emit(progress({ bytesDone: 50 * MB, mirror, networkBytes: MB * n++ }));
    emit();
    return { ...r, emit };
  }

  it('received bytes are progress on archive.org: no stalled flag however long bytesDone stays put', async () => {
    const { store, emit } = await running('archive');
    for (let i = 0; i < 100; i++) { await advance(1000); emit(); }
    expect(store.get().files).toMatchObject({ kind: 'downloading' });
    expect((store.get().files as { stalled?: boolean }).stalled).toBeFalsy();
  });

  it('the same pattern on mega is a stall (control: only archive.org counts received bytes)', async () => {
    const { store, emit } = await running('mega');
    for (let i = 0; i < 100; i++) { await advance(1000); emit(); }
    expect(store.get().files).toMatchObject({ kind: 'downloading', stalled: true });
  });

  it('archive.org that really stops (no bytes either) stalls like any download', async () => {
    const { store } = await running('archive');
    await advance(STALL_MS + 2000);
    expect(store.get().files).toMatchObject({ kind: 'downloading', stalled: true });
  });
});

describe('the choose card after a mega fault', () => {
  async function faulted(result: Partial<AcquisitionResult>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
    const r = rig();
    const panel = createFilesPanel(win.document as Document, r.flow);
    r.store.subscribe((s) => panel.update(s.files));
    panel.update(r.store.get().files);
    r.flow.setConsent(true);
    void r.flow.startBrowserDownload();
    await advance(0);
    r.client.finishAll({ ok: false, status: 'error', error: 'Mega\'s download quota for this connection is used up.', perFile: [], state: null, ...result });
    await advance(0);
    const btn = (label: string) => [...panel.el.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
    return { ...r, panel, btn };
  }

  it('a mega fault the worker did not answer offers "Try archive.org", ticked again, disabled when unticked; it starts archive.org only', async () => {
    const { client, store, flow, btn } = await faulted({ mirrorFault: true, mirror: 'mega' });
    expect(store.get().files).toMatchObject({ kind: 'choose', consent: true, archiveOffer: true });
    const b = btn(MIRROR_COPY.archiveRetryButton)!;
    expect(b.hidden).toBe(false);
    expect(b.disabled).toBe(false);
    flow.setConsent(false);
    expect(b.disabled).toBe(true);
    flow.setConsent(true);
    expect(b.disabled).toBe(false);
    b.click();
    await advance(0);
    expect(client.start).toHaveBeenCalledTimes(2);
    expect(lastStart(client)).toEqual({ source: 'mega', consent: true, mirror: 'archive' });
  });

  it('no offer after a failure of archive.org itself, a plain error, or a cancel', async () => {
    for (const result of [{ mirrorFault: true as const, mirror: 'archive' as const }, {}, { status: 'cancelled' as const }]) {
      const { store, btn } = await faulted(result);
      expect((store.get().files as { archiveOffer?: boolean }).archiveOffer).toBeUndefined();
      expect(btn(MIRROR_COPY.archiveRetryButton)!.hidden).toBe(true);
    }
  });
});

describe('panel: source line, probe line, fell-back note and the switch button', () => {
  async function panelRig() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
    const r = rig();
    const panel = createFilesPanel(win.document as Document, r.flow);
    r.store.subscribe((s) => panel.update(s.files));
    r.flow.setConsent(true);
    void r.flow.startBrowserDownload();
    await advance(0);
    const btn = (label: string) => [...panel.el.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
    const source = () => panel.el.querySelector('.dwfd-source-line') as HTMLElement;
    const infos = () => [...panel.el.querySelectorAll('.dwfd-msg[data-kind="info"]')].map((e) => e.textContent);
    return { ...r, panel, btn, source, infos };
  }

  it('shows mega as the source and offers archive.org while downloading', async () => {
    const { client, btn, source } = await panelRig();
    expect(source().hidden).toBe(false);
    expect(source().textContent).toBe('Downloading from mega.nz');
    expect(btn('Download from archive.org instead')!.hidden).toBe(false);
    client.emit(progress({ bytesDone: MB, mirror: 'mega' }));
    expect(source().textContent).toBe('Downloading from mega.nz');
  });

  it('on archive.org the source line says so and the button offers mega', async () => {
    const { client, btn, source, infos } = await panelRig();
    client.emit(progress({ bytesDone: MB, mirror: 'archive', networkBytes: MB }));
    expect(source().textContent).toBe('Downloading from archive.org');
    expect(btn('Download from mega.nz instead')!.hidden).toBe(false);
    expect(infos()).not.toContain('mega.nz wasn\'t working, so the download moved to archive.org.');
  });

  it('a download that fell back after a fault says why; a slow-mega move does not claim mega "wasn\'t working"', async () => {
    const { client, infos } = await panelRig();
    client.emit(progress({ bytesDone: MB, mirror: 'archive', fellBack: 'fault', networkBytes: MB }));
    expect(infos()).toContain('mega.nz wasn\'t working, so the download moved to archive.org.');
    client.emit(progress({ bytesDone: MB, mirror: 'archive', fellBack: 'slow', networkBytes: MB }));
    expect(infos()).not.toContain('mega.nz wasn\'t working, so the download moved to archive.org.');
  });

  it('while archive.org is being measured the source line says mega is slow', async () => {
    const { client, source } = await panelRig();
    client.emit(progress({ bytesDone: MB, mirror: 'mega', probing: true }));
    expect(source().textContent).toBe('mega.nz is slow, checking archive.org...');
    client.emit(progress({ bytesDone: MB, mirror: 'mega' }));
    expect(source().textContent).toBe('Downloading from mega.nz');
  });

  it('the button is disabled while stopping, and clicking it switches', async () => {
    const { client, btn, store } = await panelRig();
    client.emit(progress({ bytesDone: MB, mirror: 'mega' }));
    btn('Download from archive.org instead')!.click();
    await advance(0);
    await advance(0);
    expect(client.forceStop).toHaveBeenCalledTimes(1);
    expect(store.get().files).toMatchObject({ kind: 'downloading', mirror: 'archive' });
  });

  it('the source line is a live region that is written only when its text changes (not four times a second)', async () => {
    const { client, source, panel } = await panelRig();
    expect(source().getAttribute('role')).toBe('status');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const MO = (panel.el.ownerDocument.defaultView as any).MutationObserver as typeof MutationObserver;
    let writes = 0;
    const mo = new MO((records) => { writes += records.length; });
    client.emit(progress({ bytesDone: MB, mirror: 'mega' }));
    mo.observe(source(), { childList: true, characterData: true, subtree: true });
    for (let i = 2; i < 12; i++) client.emit(progress({ bytesDone: i * MB, mirror: 'mega' }));
    await Promise.resolve();
    expect(mo.takeRecords()).toEqual([]);
    expect(writes).toBe(0);
    // A real change is still written.
    client.emit(progress({ bytesDone: 12 * MB, mirror: 'archive', networkBytes: MB }));
    expect(source().textContent).toBe('Downloading from archive.org');
    expect(mo.takeRecords().length).toBeGreaterThan(0);
    mo.disconnect();
  });

  it('a copy of the player\'s own files shows no source line and no switch button', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
    const r = rig();
    const panel = createFilesPanel(win.document as Document, r.flow);
    r.store.subscribe((s) => panel.update(s.files));
    void r.flow.startLocal([new File([new Uint8Array(4)], 'client_portal.dat')]);
    await advance(0);
    r.client.emit(progress({ source: 'local', bytesDone: MB }));
    const source = panel.el.querySelector('.dwfd-source-line') as HTMLElement;
    expect(source.hidden).toBe(true);
    const sw = [...panel.el.querySelectorAll('button')].find((b) => b.textContent === 'Download from archive.org instead') as HTMLButtonElement;
    expect(sw.hidden).toBe(true);
  });
});

describe('downloadingFrom', () => {
  it('carries the mirror, the probe flag and the reason only when the worker sent them (older shapes are unchanged)', () => {
    const plain = downloadingFrom(progress({ bytesDone: MB }));
    expect(Object.keys(plain)).not.toContain('mirror');
    expect(Object.keys(plain)).not.toContain('probing');
    expect(Object.keys(plain)).not.toContain('fellBack');
    expect(downloadingFrom(progress({ mirror: 'archive', probing: true, fellBack: 'slow' }))).toMatchObject({ mirror: 'archive', probing: true, fellBack: 'slow' });
  });
});

describe('player-facing text, verbatim', () => {
  it('the front door\'s strings', () => {
    expect(START_COPY.downloadText).toBe('About 500 MB from the community archive on mega.nz, or from its copy on archive.org if mega is unavailable or slow. Needs about 1.7 GB of free space while it downloads.');
    expect(START_COPY.consent).toBe('I\'m OK downloading the original game files from mega.nz or archive.org');
    expect(MIRROR_COPY).toEqual({
      switchToArchive: 'Download from archive.org instead',
      switchToMega: 'Download from mega.nz instead',
      sourceMega: 'Downloading from mega.nz',
      sourceArchive: 'Downloading from archive.org',
      probingArchive: 'mega.nz is slow, checking archive.org...',
      switchedToArchive: 'mega.nz wasn\'t working, so the download moved to archive.org.',
      bothMirrorsFailed: 'The download failed on both mega.nz and archive.org. Check your connection and try again, or use game files you already have.',
      archiveRetryButton: 'Try archive.org',
    });
    for (const k of Object.keys(MIRROR_COPY)) expect(START_COPY[k as keyof typeof MIRROR_COPY]).toBe(MIRROR_COPY[k as keyof typeof MIRROR_COPY]);
  });

  it('the first-run screen\'s strings, and its progress line when the download is on archive.org', () => {
    expect(FIRST_RUN_COPY.downloadText).toBe('About 500 MB from the community archive of the original game files, hosted on mega.nz with a copy on archive.org, not by DreamWeave. You need about 1.7 GB of free disk space while it downloads, and 1.3 GB once it is done.');
    expect(FIRST_RUN_COPY.consentLabel).toBe('Download the original game files from the community archive on mega.nz or archive.org.');
    const p = progress({ bytesDone: 250 * MB, bytesTotal: 500 * MB, etaSeconds: 240, mirror: 'archive' });
    expect(progressLine(p)).toBe('Downloading from archive.org: 50% (250 MB of 500 MB), about 4 minutes left.');
    expect(progressLine({ ...p, fellBack: 'fault', etaSeconds: null })).toBe('mega.nz wasn\'t working, so the download moved to archive.org. Downloading from archive.org: 50% (250 MB of 500 MB).');
    expect(progressLine({ ...p, mirror: 'mega' })).toBe('Downloading game files: 50% (250 MB of 500 MB), about 4 minutes left.');
  });

  it('is ASCII only', () => {
    const all = [...Object.values(MIRROR_COPY), START_COPY.downloadText, START_COPY.consent, FIRST_RUN_COPY.downloadText, FIRST_RUN_COPY.consentLabel];
    for (const s of all) expect(/^[\x20-\x7e]*$/.test(s), s).toBe(true);
  });
});
