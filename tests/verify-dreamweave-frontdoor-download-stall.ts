/**
 * DreamWeave front door: a game-files download that stalls or ignores Cancel (stage bug, 56 of 483 MB, no ETA, Cancel dead).
 *
 * - Cancel on a run the worker never ends: "Stopping...", then after cancelGraceMs the worker is force-stopped and the
 *   choice returns with no error. A healthy cancel never force-stops.
 * - Stall: no progress for stallMs sets `stalled` (and the idle time); changed bytes clear it; a paused run never stalls.
 * - Restart download: the same route runs again (browser, folder with the same handle, local with the same files),
 *   with no new consent tick; double clicks send one force-stop and one new start.
 * - GameFilesClient.forceStop resolves the pending start like a dead worker and respawns; one owner id for all workers.
 * - FolderSession's owner: a marker written by the page's owner id does not block that owner, and blocks another.
 * - The panel shows the stalled message, Restart and the speed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { FilesFlow, type FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { createFilesPanel } from '../packages/renderer/src/dreamweave/frontdoor/filesPanel.js';
import { createStore } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { START_COPY, fill } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import { GameFilesClient, WORKER_STOPPED_MESSAGE, type WorkerLike } from '../packages/renderer/src/dreamweave/files/GameFilesClient.js';
import type { FromWorker, ToWorker } from '../packages/renderer/src/dreamweave/files/protocol.js';
import type { AcquisitionProgress, AcquisitionResult, FileProgress, LocalImportResult } from '../packages/renderer/src/dreamweave/files/types.js';
import type { FolderTargetHandle } from '../packages/renderer/src/dreamweave/files/outputTarget.js';
import { MegaDownload, type MegaDownloadDeps } from '../packages/renderer/src/dreamweave/files/megaDownload.js';
import { DAT_FILE_NAMES, STATE_FILE_NAME } from '../packages/renderer/src/dreamweave/files/pins.js';
import { serializeDatState, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import { OPFS_DATS_DIR, OPFS_WORK_DIR } from '../packages/renderer/src/dreamweave/files/pins.js';
import { importLocalFiles } from '../packages/renderer/src/dreamweave/files/localImport.js';
import { SIDECAR_FILE_NAME, serializeFolderSidecar, type FolderSidecarV1 } from '../packages/renderer/src/dreamweave/files/folderBinding.js';
import { createWorkerCore, type LockManagerLike } from '../packages/renderer/src/dreamweave/files/workerCore.js';
import { startFolderDownload } from '../packages/renderer/src/dreamweave/files/folderRoute.js';
import { startMove } from '../packages/renderer/src/dreamweave/files/moveRoute.js';
import { kitCss } from '../packages/renderer/src/dreamweave/frontdoor/kit.js';
import { parseFolderSidecar } from '../packages/renderer/src/dreamweave/files/folderBinding.js';
import { fakeWritableFolder } from './_harness/dreamweave-folder-fake.js';
import { MemoryStore, fakeMega, sha256Hex, syntheticArchive, syntheticDat, type SyntheticArchive } from './_harness/dreamweave-files-fixtures.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const MB = 1048576;
const STALL_MS = 60_000;
const GRACE_MS = 5_000;

function progress(over: Partial<AcquisitionProgress> = {}): AcquisitionProgress {
  return { source: 'mega', status: 'downloading', bytesDone: 0, bytesTotal: 483 * MB, perFile: [], rateBps: 0, etaSeconds: null, networkBytes: 0, resumedBytes: 0, ...over };
}
const stoppedResult = (): AcquisitionResult => ({ ok: false, status: 'error', error: WORKER_STOPPED_MESSAGE, perFile: [], state: null });
const filePart = (written: number): FileProgress => ({ role: 'cell', name: 'cell.dat', phase: 'downloading', bytesDone: 0, bytesTotal: 1, written, writtenTotal: 100 });

/**
 * A client that behaves like the real one around a worker that never ends its job: cancel() answers its command but the
 * pending start() settles only when forceStop() does (as workerFailed resolves it), unless `healthy`.
 */
function fakeClient(o: { healthy?: boolean } = {}) {
  const listeners = new Set<(p: AcquisitionProgress) => void>();
  let pendingStarts: Array<(r: AcquisitionResult | LocalImportResult) => void> = [];
  const c = {
    start: vi.fn((_req: unknown) => new Promise<AcquisitionResult | LocalImportResult>((resolve) => { pendingStarts.push(resolve); })),
    cancel: vi.fn(async () => {
      if (o.healthy) for (const s of pendingStarts.splice(0)) s({ ok: false, status: 'cancelled', perFile: [], state: null });
      return { ok: true };
    }),
    ownerId: 'page-owner',
    finishAll: (r: AcquisitionResult | LocalImportResult) => { for (const s of pendingStarts.splice(0)) s(r); },
    listenerCount: () => listeners.size,
    forceStop: vi.fn(() => { for (const s of pendingStarts.splice(0)) s(stoppedResult()); }),
    readState: vi.fn(async () => null),
    onProgress: (cb: (p: AcquisitionProgress) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    emit: (p: AcquisitionProgress) => { for (const l of [...listeners]) l(p); },
  };
  return c;
}

function rig(o: { healthy?: boolean; win?: unknown; route?: Record<string, unknown> } = {}) {
  const client = fakeClient(o);
  const store = createStore();
  const flow = new FilesFlow(store, {
    client: () => client as unknown as FilesClientLike, pick: async () => [], stallMs: STALL_MS, stallCheckMs: 1000, cancelGraceMs: GRACE_MS,
    ...(o.win ? { win: o.win } : {}), ...(o.route ? { route: o.route } : {}),
  });
  return { client, store, flow };
}
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('Cancel escalates to a force-stop', () => {
  it('a run the worker never ends: stopping, then forceStop once after the grace, and the choice returns without an error', async () => {
    const { client, store, flow } = rig();
    flow.setConsent(true);
    void flow.startDownload();
    await advance(0);
    client.emit(progress({ bytesDone: 56 * MB }));
    void flow.cancel();
    await advance(0);
    expect(store.get().files).toMatchObject({ kind: 'downloading', stopping: true });
    expect(client.cancel).toHaveBeenCalledTimes(1);
    await advance(GRACE_MS - 100);
    expect(client.forceStop).not.toHaveBeenCalled();
    expect(store.get().files.kind).toBe('downloading');
    await advance(200);
    expect(client.forceStop).toHaveBeenCalledTimes(1);
    expect(store.get().files).toEqual({ kind: 'choose', consent: true, error: null });
  });

  it('a healthy cancel (the start resolves as cancelled at once) never force-stops', async () => {
    const { client, store, flow } = rig({ healthy: true });
    flow.setConsent(true);
    void flow.startDownload();
    await advance(0);
    await flow.cancel();
    await advance(0);
    expect(store.get().files).toEqual({ kind: 'choose', consent: true, error: null });
    await advance(GRACE_MS * 3);
    expect(client.forceStop).not.toHaveBeenCalled();
  });

  it('progress events during the stop keep the stopping flag; a double click sends one cancel and one force-stop', async () => {
    const { client, store, flow } = rig();
    flow.setConsent(true);
    void flow.startDownload();
    await advance(0);
    void flow.cancel();
    void flow.cancel();
    await advance(0);
    client.emit(progress({ bytesDone: 10 * MB }));
    expect(store.get().files).toMatchObject({ kind: 'downloading', stopping: true });
    await advance(GRACE_MS + 100);
    expect(client.cancel).toHaveBeenCalledTimes(1);
    expect(client.forceStop).toHaveBeenCalledTimes(1);
  });
});

describe('stall detection', () => {
  async function running() {
    const r = rig();
    r.flow.setConsent(true);
    void r.flow.startDownload();
    await advance(0);
    return r;
  }

  it('no advance for stallMs sets stalled with the idle seconds; changed bytes clear it', async () => {
    const { client, store } = await running();
    client.emit(progress({ bytesDone: 56 * MB, rateBps: 500_000 }));
    await advance(STALL_MS - 2000);
    expect(store.get().files).not.toMatchObject({ stalled: true });
    await advance(3000);
    expect(store.get().files).toMatchObject({ kind: 'downloading', stalled: true, idleSeconds: 61 });
    client.emit(progress({ bytesDone: 56 * MB })); // the same bytes again: still stalled
    expect(store.get().files).toMatchObject({ stalled: true });
    client.emit(progress({ bytesDone: 57 * MB }));
    expect((store.get().files as { stalled?: boolean }).stalled).toBeFalsy();
    await advance(STALL_MS - 2000);
    expect((store.get().files as { stalled?: boolean }).stalled).toBeFalsy(); // the clock restarted at the advance
  });

  it('a change in the written bytes of a file counts as an advance, and so does a drop (a retry)', async () => {
    const { client, store } = await running();
    client.emit(progress({ bytesDone: 5 * MB, perFile: [filePart(100)] }));
    await advance(STALL_MS - 1000);
    client.emit(progress({ bytesDone: 5 * MB, perFile: [filePart(200)] }));
    await advance(STALL_MS - 1000);
    expect((store.get().files as { stalled?: boolean }).stalled).toBeFalsy();
    client.emit(progress({ bytesDone: 2 * MB, perFile: [filePart(200)] }));
    await advance(STALL_MS - 1000);
    expect((store.get().files as { stalled?: boolean }).stalled).toBeFalsy();
  });

  it('a run that never reports progress stalls from its start; a paused run never stalls', async () => {
    const a = await running();
    await advance(STALL_MS + 1000);
    expect(a.store.get().files).toMatchObject({ stalled: true });
    const b = await running();
    b.client.emit(progress({ bytesDone: MB, status: 'paused' }));
    await advance(STALL_MS * 3);
    expect((b.store.get().files as { stalled?: boolean }).stalled).toBeFalsy();
    b.client.emit(progress({ bytesDone: MB, status: 'downloading' })); // resuming is an advance
    await advance(STALL_MS - 2000);
    expect((b.store.get().files as { stalled?: boolean }).stalled).toBeFalsy();
  });
});

describe('Restart download', () => {
  async function stalledRun(routeKind: 'mega' | 'folder' | 'local', handle?: FolderTargetHandle) {
    const win = routeKind === 'folder' ? { showDirectoryPicker: async () => handle } : {};
    const r = rig({ win, route: { inProgress: async () => false } });
    const localFiles = [new File([new Uint8Array(4)], 'client_portal.dat')];
    if (routeKind === 'local') void r.flow.startLocal(localFiles);
    else { r.flow.setConsent(true); void (routeKind === 'folder' ? r.flow.startDownload() : r.flow.startBrowserDownload()); }
    await advance(0);
    await advance(0);
    r.client.emit(progress({ bytesDone: MB }));
    await advance(STALL_MS + 1000);
    expect(r.store.get().files).toMatchObject({ kind: 'downloading', stalled: true });
    return { ...r, localFiles };
  }

  it('browser route: force-stops, then starts mega again with consent and no new tick', async () => {
    const { client, store, flow } = await stalledRun('mega');
    expect(client.start).toHaveBeenCalledTimes(1);
    void flow.restartDownload();
    void flow.restartDownload(); // double click
    await advance(0);
    await advance(0);
    expect(client.forceStop).toHaveBeenCalledTimes(1);
    expect(client.start).toHaveBeenCalledTimes(2);
    expect(client.start).toHaveBeenLastCalledWith({ source: 'mega', consent: true });
    expect(store.get().files).toMatchObject({ kind: 'downloading', pct: 0 });
    expect((store.get().files as { stalled?: boolean }).stalled).toBeFalsy();
    expect((store.get().files as { stopping?: boolean }).stopping).toBeFalsy();
  });

  it('folder route: the new start carries the same folder handle', async () => {
    const handle = { name: 'AC', getFileHandle: async () => { throw new Error('none'); } } as unknown as FolderTargetHandle;
    const { client, flow } = await stalledRun('folder', handle);
    expect(client.start).toHaveBeenLastCalledWith({ source: 'mega', consent: true, target: { kind: 'folder', handle } });
    void flow.restartDownload();
    await advance(0);
    await advance(0);
    expect(client.forceStop).toHaveBeenCalledTimes(1);
    expect(client.start).toHaveBeenCalledTimes(2);
    expect(client.start).toHaveBeenLastCalledWith({ source: 'mega', consent: true, target: { kind: 'folder', handle } });
  });

  it('local route: the new start carries the same files', async () => {
    const { client, flow, localFiles } = await stalledRun('local');
    void flow.restartDownload();
    await advance(0);
    await advance(0);
    expect(client.start).toHaveBeenCalledTimes(2);
    expect(client.start).toHaveBeenLastCalledWith({ source: 'local', files: localFiles });
    expect((client.start.mock.calls[1][0] as { files: File[] }).files[0]).toBe(localFiles[0]);
  });

  it('is refused while not stalled', async () => {
    const r = rig();
    r.flow.setConsent(true);
    void r.flow.startDownload();
    await advance(0);
    await r.flow.restartDownload();
    expect(r.client.forceStop).not.toHaveBeenCalled();
    expect(r.client.start).toHaveBeenCalledTimes(1);
  });
});

// -- GameFilesClient ------------------------------------------------------------

class FakeWorker implements WorkerLike {
  readonly posted: ToWorker[] = [];
  terminated = false;
  private handlers: Record<string, Array<(e: never) => void>> = {};
  postMessage(m: ToWorker): void { this.posted.push(m); }
  addEventListener(type: string, cb: (e: never) => void): void { (this.handlers[type] ??= []).push(cb); }
  terminate(): void { this.terminated = true; }
  emit(m: FromWorker): void { for (const cb of this.handlers.message ?? []) cb({ data: m } as never); }
}

describe('GameFilesClient.forceStop', () => {
  it('resolves the pending start with the worker-stopped message and respawns on the next call', async () => {
    const workers: FakeWorker[] = [];
    const client = new GameFilesClient(() => { const w = new FakeWorker(); workers.push(w); return w; }, async () => true);
    const first = client.start({ source: 'mega', consent: true });
    await advance(0);
    expect(workers).toHaveLength(1);
    client.forceStop();
    const r = await first;
    expect(r).toMatchObject({ ok: false, status: 'error', error: WORKER_STOPPED_MESSAGE });
    expect(workers[0].terminated).toBe(true);
    const second = client.start({ source: 'mega', consent: true });
    await advance(0);
    expect(workers).toHaveLength(2);
    expect(workers[1].posted[0]).toMatchObject({ type: 'start-mega' });
    workers[1].emit({ type: 'result', id: (workers[1].posted[0] as { id: number }).id, result: { ok: true, status: 'complete', perFile: [], state: null } });
    expect((await second).ok).toBe(true);
  });

  it('start-mega and move-to-folder carry one owner id, the same across the workers of one client; another client has its own', async () => {
    const workers: FakeWorker[] = [];
    const make = () => new GameFilesClient(() => { const w = new FakeWorker(); workers.push(w); return w; }, async () => true);
    const client = make();
    void client.start({ source: 'mega', consent: true });
    await advance(0);
    client.forceStop();
    void client.start({ source: 'mega', consent: true });
    await advance(0);
    void client.moveToFolder({ handle: { name: 'AC' } as unknown as FolderTargetHandle });
    await advance(0);
    const owners = workers.flatMap((w) => w.posted).map((m) => (m as { owner?: string }).owner);
    expect(owners).toHaveLength(3);
    expect(owners[0]).toBeTruthy();
    expect(new Set(owners).size).toBe(1);
    expect(owners[0]).toBe(client.ownerId);
    expect(make().ownerId).not.toBe(client.ownerId);
  });
});

// -- FolderSession owner ----------------------------------------------------------

describe('FolderSession owner id', () => {
  const T = 1_900_000_000_000;
  async function runWith(markerOwner: string, runOwner: string | undefined) {
    const a: SyntheticArchive = syntheticArchive();
    const folder = fakeWritableFolder({}, () => a.config.pins);
    const s: FolderSidecarV1 = { v: 1, updatedAt: 'x', files: {}, inProgress: { startedAt: T - 5_000, heartbeatAt: T - 1_000, owner: markerOwner } };
    folder.entries.set(SIDECAR_FILE_NAME, { bytes: new TextEncoder().encode(serializeFolderSidecar(s)), lastModified: 1 });
    const mega = fakeMega(a.cipher);
    const d: MegaDownloadDeps = {
      store: new MemoryStore(), fetch: mega.fetch, archive: a.config,
      resolveTarget: async () => ({ url: 'https://gfs.example.invalid/dl/test', size: a.cipher.length }),
      progressIntervalMs: 0, retryDelayMs: 1, folderWriteBatchBytes: 256 * 1024, saveBinding: async () => undefined, wallNow: () => T,
      ...(runOwner ? { owner: runOwner } : {}),
    };
    return new MegaDownload(d, { consent: true, rangeSize: 64 * 1024, target: { kind: 'folder', handle: folder.handle } }).run(new AbortController().signal);
  }

  it('a fresh marker written by this owner does not block it, and blocks another owner', async () => {
    vi.useRealTimers();
    const same = await runWith('page-owner-X', 'page-owner-X');
    expect(same.error).toBeUndefined();
    expect(same.ok).toBe(true);
    const other = await runWith('page-owner-X', 'page-owner-Y');
    expect(other).toMatchObject({ ok: false, errorCode: 'folder-busy' });
  });
});

// -- the panel ----------------------------------------------------------------------

describe('panel: speed, stalled message and Restart', () => {
  async function panelRig() {
    const r = rig();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
    const panel = createFilesPanel(win.document as Document, r.flow);
    r.store.subscribe((s) => panel.update(s.files));
    r.flow.setConsent(true);
    void r.flow.startDownload();
    await advance(0);
    const btn = (label: string) => [...panel.el.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
    const shown = (b: HTMLElement | undefined) => !!b && !b.hidden;
    return { ...r, panel, btn, shown };
  }

  it('the detail line carries the speed (one decimal) only while rateBps > 0', async () => {
    const { client, panel } = await panelRig();
    const detail = () => panel.el.querySelector('.dwfd-progress-detail')!.textContent;
    client.emit(progress({ bytesDone: 56 * MB, rateBps: 1.25 * MB, etaSeconds: 120 }));
    expect(detail()).toBe('56 of 483 MB · 1.3 MB/s · about 2 min left');
    client.emit(progress({ bytesDone: 57 * MB, rateBps: 0, etaSeconds: null }));
    expect(detail()).toBe('57 of 483 MB');
  });

  it('stalled shows the message and Restart (and hides the keep-going line); Cancel reads Stopping... and Restart goes away while stopping', async () => {
    const { client, store, flow, panel, btn, shown } = await panelRig();
    client.emit(progress({ bytesDone: 56 * MB }));
    expect(shown(btn(START_COPY.restartDownload))).toBe(false);
    await advance(STALL_MS + 2000);
    const err = panel.el.querySelector('.dwfd-msg[data-kind="error"]') as HTMLElement;
    expect(err.textContent).toBe(fill(START_COPY.downloadStalled, { time: '1 min' }));
    expect(shown(btn(START_COPY.restartDownload))).toBe(true);
    expect(shown(panel.el.querySelector('.dwfd-msg[data-kind="info"]') as HTMLElement)).toBe(false);
    expect(store.get().files).toMatchObject({ stalled: true });
    btn(START_COPY.cancelDownload)!.click();
    await advance(0);
    expect(btn(START_COPY.stoppingDownload)!.disabled).toBe(true);
    expect(shown(btn(START_COPY.restartDownload))).toBe(false);
    expect(panel.el.querySelector('.dwfd-msg[data-kind="error"]')).toBeNull();
    void flow;
  });

  it('whole minutes, floor, at least one', async () => {
    const { client, panel } = await panelRig();
    client.emit(progress({ bytesDone: MB }));
    await advance(125_000);
    expect(panel.el.querySelector('.dwfd-msg[data-kind="error"]')!.textContent).toContain('No data has arrived for 2 min.');
  });
});


describe('local import force-stopped', () => {
  it('the worker-stopped result has no per-file list; Cancel on a hung local import still returns the choice', async () => {
    const { client, store, flow } = rig();
    void flow.startLocal([new File([new Uint8Array(4)], 'client_portal.dat')]);
    await advance(0);
    void flow.cancel();
    await advance(GRACE_MS + 100);
    expect(client.forceStop).toHaveBeenCalledTimes(1);
    expect(store.get().files).toEqual({ kind: 'choose', consent: true, error: null });
  });
});

// -- review round: wiring and edge cases ---------------------------------------------

describe('kit CSS: a hidden button is hidden', () => {
  it('a [hidden] rule with display:none covers .dwfd-btn (its own display:inline-flex would otherwise win)', () => {
    const css = kitCss();
    expect(css).toMatch(/\.dwfd-btn\{[^}]*display:inline-flex/);
    expect(css).toMatch(/\.dwfd-btn\[hidden\]\s*\{\s*display:\s*none\s*\}/);
  });
});

describe('the owner id reaches the folder marker checks the runtime makes', () => {
  const freshMarker = (owner: string, age = 1000) => {
    const now = Date.now();
    return serializeFolderSidecar({ v: 1, updatedAt: new Date(now).toISOString(), files: {}, inProgress: { startedAt: now - age - 5000, heartbeatAt: now - age, owner } });
  };
  const withMarker = (owner: string, age?: number) => {
    const a = syntheticArchive();
    const folder = fakeWritableFolder({}, () => a.config.pins);
    folder.entries.set(SIDECAR_FILE_NAME, { bytes: new TextEncoder().encode(freshMarker(owner, age)), lastModified: 1 });
    return { a, folder };
  };

  it('folderRoute.startFolderDownload: the page pre-check (not a stubbed inProgress) passes client.ownerId', async () => {
    vi.useRealTimers();
    for (const [markerOwner, refused] of [['page-owner', false], ['someone-else', true]] as const) {
      const { folder } = withMarker(markerOwner);
      const client = { ownerId: 'page-owner', start: vi.fn(async () => ({ ok: true, status: 'complete', perFile: [], state: null }) as AcquisitionResult) };
      const out = await startFolderDownload(client as never, folder.handle as unknown as FolderTargetHandle);
      expect(client.start).toHaveBeenCalledTimes(refused ? 0 : 1);
      expect(out.kind).toBe(refused ? 'notice' : 'result');
    }
  });

  it('moveRoute.startMove: the same', async () => {
    vi.useRealTimers();
    for (const [markerOwner, refused] of [['page-owner', false], ['someone-else', true]] as const) {
      const { folder } = withMarker(markerOwner);
      const client = { ownerId: 'page-owner', moveToFolder: vi.fn(async () => ({ ok: false, status: 'error', perFile: [], moved: [], kept: [], browserCopyBytes: 0 }) as never) };
      const out = await startMove(client as never, folder.handle as unknown as FolderTargetHandle);
      expect(client.moveToFolder).toHaveBeenCalledTimes(refused ? 0 : 1);
      expect(out.kind).toBe('problem');
    }
  });

  function core(a: SyntheticArchive, extra: { move?: object; fetch?: (u: string, i?: RequestInit) => Promise<Response> } = {}) {
    const out: FromWorker[] = [];
    const locks: LockManagerLike = { request: (_n, _o, cb) => cb({}) };
    const fetched: string[] = [];
    const handle = createWorkerCore({
      openStore: async () => new MemoryStore(), estimate: async () => null, locks, readState: async () => null, post: (m) => out.push(m),
      fetch: extra.fetch ?? ((url, init) => { fetched.push(url); return new Promise<Response>((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))); }),
      ...(extra.move ? { move: extra.move } : {}),
    });
    return { handle, out, fetched, a };
  }
  const until = async (cond: () => boolean) => { for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5)); expect(cond()).toBe(true); };
  const resultOf = (out: FromWorker[]) => out.find((m) => m.type === 'result') as Extract<FromWorker, { type: 'result' }> | undefined;

  it('worker core, start-mega: a stale marker is rewritten with the message owner, and a fresh marker of that owner does not block', async () => {
    vi.useRealTimers();
    const { a, folder } = withMarker('old-worker', 10 * 60_000); // stale: not busy either way
    const c = core(a);
    const target = { kind: 'folder' as const, handle: folder.handle as unknown as FolderTargetHandle };
    void c.handle({ type: 'start-mega', id: 1, options: { consent: true, target }, storagePersisted: null, owner: 'page-owner' });
    await until(() => c.fetched.length > 0); // past prepare and startHeartbeat
    const side = parseFolderSidecar(new TextDecoder().decode(folder.entries.get(SIDECAR_FILE_NAME)!.bytes), null as never);
    expect(side.ok && side.sidecar.inProgress?.owner).toBe('page-owner');
    void c.handle({ type: 'cancel', id: 2, discard: false });
    await until(() => !!resultOf(c.out));
    expect(resultOf(c.out)!.result).toMatchObject({ status: 'cancelled' });
  });

  it('worker core, start-mega: a fresh marker of the message owner does not refuse; another owner is folder-busy', async () => {
    vi.useRealTimers();
    {
      const { a, folder } = withMarker('page-owner');
      const c = core(a);
      const target = { kind: 'folder' as const, handle: folder.handle as unknown as FolderTargetHandle };
      void c.handle({ type: 'start-mega', id: 1, options: { consent: true, target }, storagePersisted: null, owner: 'page-owner' });
      await until(() => c.fetched.length > 0);
      void c.handle({ type: 'cancel', id: 2, discard: false });
      await until(() => !!resultOf(c.out));
      expect(resultOf(c.out)!.result).not.toMatchObject({ errorCode: 'folder-busy' });
    }
    {
      const { a, folder } = withMarker('page-owner');
      const c = core(a);
      const target = { kind: 'folder' as const, handle: folder.handle as unknown as FolderTargetHandle };
      void c.handle({ type: 'start-mega', id: 1, options: { consent: true, target }, storagePersisted: null, owner: 'other-page' });
      await until(() => !!resultOf(c.out));
      expect(resultOf(c.out)!.result).toMatchObject({ ok: false, errorCode: 'folder-busy' });
    }
  });

  it('worker core, move-to-folder: the message owner is the one not treated as another browser', async () => {
    vi.useRealTimers();
    const roles = ['portal', 'cell', 'local'] as const;
    const dats = Object.fromEntries(roles.map((r, i) => [r, syntheticDat(r, 4096, 7 + i)])) as Record<(typeof roles)[number], Uint8Array>;
    const pins = { ...Object.fromEntries(roles.map((r) => [r, { size: dats[r].length, sha256: sha256Hex(dats[r]) }])), highres: null } as never;
    const files: DatStateV1['files'] = {};
    for (const r of roles) files[r] = { name: DAT_FILE_NAMES[r], size: dats[r].length, sha256: sha256Hex(dats[r]), pinned: true, source: 'mega', complete: true, resume: null, error: null };
    const state: DatStateV1 = { v: 1, updatedAt: '2026-12-01T00:00:00.000Z', storagePersisted: true, files };
    for (const [owner, refused] of [['page-owner', false], ['other-page', true]] as const) {
      const { a, folder } = withMarker('page-owner');
      const store = new MemoryStore();
      for (const r of roles) store.set([...OPFS_DATS_DIR, DAT_FILE_NAMES[r]].join('/'), dats[r]);
      store.set([...OPFS_DATS_DIR, STATE_FILE_NAME].join('/'), new TextEncoder().encode(serializeDatState(state)));
      const out: FromWorker[] = [];
      const handle = createWorkerCore({
        openStore: async () => store, estimate: async () => null, locks: { request: (_n, _o, cb) => cb({}) }, readState: async () => null,
        post: (m) => out.push(m), fetch: async () => new Response(null, { status: 500 }),
        move: { pins, progressIntervalMs: 0, saveBinding: async () => undefined },
      });
      void a;
      await handle({ type: 'move-to-folder', id: 1, handle: folder.handle as unknown as FolderTargetHandle, owner });
      const r = resultOf(out)!.result as { ok: boolean; errorCode?: string };
      if (refused) expect(r.errorCode).toBe('folder-busy');
      else expect(r).toMatchObject({ ok: true });
    }
  });
});

describe('GameFilesClient: a stop while persist() is pending', () => {
  it('persist never resolves, forceStop is called: the job posted without it ends stopped, and a later start works in a fresh worker', async () => {
    const workers: FakeWorker[] = [];
    let hang = true;
    const client = new GameFilesClient(() => { const w = new FakeWorker(); workers.push(w); return w; }, () => (hang ? new Promise<boolean | null>(() => undefined) : Promise.resolve(true)));
    const first = client.start({ source: 'mega', consent: true });
    await advance(0);
    expect(workers[0].posted[0]).toMatchObject({ type: 'start-mega' }); // not held back by the pending persist()
    client.forceStop();
    expect(await first).toMatchObject({ ok: false, status: 'error', error: WORKER_STOPPED_MESSAGE });
    expect(workers[0].terminated).toBe(true);
    hang = false;
    const second = client.start({ source: 'mega', consent: true });
    await advance(0);
    expect(workers[1].posted[0]).toMatchObject({ type: 'start-mega' });
    workers[1].emit({ type: 'result', id: (workers[1].posted[0] as { id: number }).id, result: { ok: true, status: 'complete', perFile: [], state: null } });
    expect((await second).ok).toBe(true);
  });
});

describe('flow edge cases', () => {
  it('(c) a stale grace timer: cancel, the run ends cancelled, a new run starts, 5 s pass: no forceStop', async () => {
    const { client, store, flow } = rig({ healthy: true });
    flow.setConsent(true);
    void flow.startDownload();
    await advance(0);
    await flow.cancel();
    await advance(0);
    expect(store.get().files.kind).toBe('choose');
    flow.setConsent(true);
    void flow.startDownload();
    await advance(0);
    expect(store.get().files.kind).toBe('downloading');
    await advance(GRACE_MS * 2);
    expect(client.forceStop).not.toHaveBeenCalled();
    expect(store.get().files).toMatchObject({ kind: 'downloading' });
    expect((store.get().files as { stopping?: boolean }).stopping).toBeFalsy();
  });

  it('(d) an ok finish inside the grace window becomes ready and never force-stops', async () => {
    const { client, store, flow } = rig();
    flow.setConsent(true);
    void flow.startDownload();
    await advance(0);
    void flow.cancel();
    await advance(1000);
    client.finishAll({ ok: true, status: 'complete', perFile: [], state: null });
    await advance(0);
    expect(store.get().files.kind).toBe('ready');
    await advance(GRACE_MS * 2);
    expect(client.forceStop).not.toHaveBeenCalled();
  });

  it('(e) dispose clears the stall interval', async () => {
    const { flow } = rig();
    flow.setConsent(true);
    void flow.startDownload();
    await advance(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    flow.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('(f) the progress listener count stays 1 across a restart', async () => {
    const { client, store, flow } = rig();
    flow.setConsent(true);
    void flow.startDownload();
    await advance(0);
    expect(client.listenerCount()).toBe(1);
    client.emit(progress({ bytesDone: MB }));
    await advance(STALL_MS + 1000);
    expect(store.get().files).toMatchObject({ stalled: true });
    void flow.restartDownload();
    await advance(0);
    await advance(0);
    expect(client.start).toHaveBeenCalledTimes(2);
    expect(client.listenerCount()).toBe(1);
  });

  it('a paused progress event clears stalled', async () => {
    const { client, store, flow } = rig();
    flow.setConsent(true);
    void flow.startDownload();
    await advance(0);
    client.emit(progress({ bytesDone: MB }));
    await advance(STALL_MS + 1000);
    expect(store.get().files).toMatchObject({ stalled: true });
    client.emit(progress({ bytesDone: MB, status: 'paused' }));
    expect((store.get().files as { stalled?: boolean }).stalled).toBeFalsy();
    await advance(STALL_MS * 2);
    expect((store.get().files as { stalled?: boolean }).stalled).toBeFalsy();
  });

  async function stalledMega() {
    const r = rig();
    r.flow.setConsent(true);
    void r.flow.startDownload();
    await advance(0);
    r.client.emit(progress({ bytesDone: MB }));
    await advance(STALL_MS + 1000);
    return r;
  }
  const busyResult = (): AcquisitionResult => ({ ok: false, status: 'error', error: 'busy', perFile: [], state: null, busy: true });

  it('Restart: a busy refusal of the new run is retried (250 ms) before it is shown; the retry runs', async () => {
    const { client, store, flow } = await stalledMega();
    client.start.mockImplementationOnce(async () => busyResult());
    void flow.restartDownload();
    await advance(0);
    await advance(0);
    expect(client.start).toHaveBeenCalledTimes(2);
    expect(store.get().files.kind).toBe('downloading'); // the refusal is not shown
    await advance(200);
    expect(client.start).toHaveBeenCalledTimes(2);
    await advance(100);
    expect(client.start).toHaveBeenCalledTimes(3);
    expect(store.get().files.kind).toBe('downloading');
  });

  it('Restart: a locked-file storage error is retried the same way; after 3 retries the last refusal is shown', async () => {
    const { client, store, flow } = await stalledMega();
    const locked = async (): Promise<AcquisitionResult> => ({ ok: false, status: 'error', error: 'Could not write x.dat to this browser\'s storage (NoModificationAllowedError). Start the download again.', perFile: [], state: null, errorCode: 'storage-locked' });
    client.start.mockImplementation(locked);
    void flow.restartDownload();
    await advance(0);
    await advance(0);
    expect(client.start).toHaveBeenCalledTimes(2);
    await advance(250);
    expect(client.start).toHaveBeenCalledTimes(3);
    await advance(500);
    expect(client.start).toHaveBeenCalledTimes(4);
    await advance(999);
    expect(client.start).toHaveBeenCalledTimes(4);
    await advance(2);
    expect(client.start).toHaveBeenCalledTimes(5);
    await advance(0);
    expect(store.get().files).toMatchObject({ kind: 'choose', error: expect.stringContaining('NoModificationAllowedError') });
  });

  it('Cancel between restart attempts returns the choice and no further attempt runs', async () => {
    const { client, store, flow } = await stalledMega();
    client.start.mockImplementationOnce(async () => busyResult());
    void flow.restartDownload();
    await advance(0);
    await advance(0);
    await flow.cancel();
    expect(store.get().files).toEqual({ kind: 'choose', consent: true, error: null });
    await advance(2000);
    expect(client.start).toHaveBeenCalledTimes(2);
  });
});

// -- re-review round -------------------------------------------------------------------

class LockedStore extends MemoryStore {
  async open(): Promise<never> { throw new DOMException('Access Handles cannot be created if there is another open Access Handle or Writable stream for the same file.', 'NoModificationAllowedError'); }
}

async function lockedRunResult(): Promise<AcquisitionResult> {
  const a = syntheticArchive();
  const mega = fakeMega(a.cipher);
  const d: MegaDownloadDeps = {
    store: new LockedStore(), fetch: mega.fetch, archive: a.config,
    resolveTarget: async () => ({ url: 'https://gfs.example.invalid/dl/test', size: a.cipher.length }),
    progressIntervalMs: 0, retryDelayMs: 1,
  };
  return new MegaDownload(d, { consent: true, rangeSize: 64 * 1024 }).run(new AbortController().signal);
}

describe('storage-locked is a typed result, and Restart retries it', () => {
  it('a store whose open throws NoModificationAllowedError (the dead worker\'s handle) yields errorCode storage-locked', async () => {
    vi.useRealTimers();
    const r = await lockedRunResult();
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe('storage-locked');
    expect(r.error).toMatch(/Access Handles/); // the message alone carries no error name
  });

  it('that real result, returned by the new run of a Restart, is retried, then the retry runs', async () => {
    const real = await (async () => { vi.useRealTimers(); const r = await lockedRunResult(); vi.useFakeTimers(); return r; })();
    const { client, store, flow } = await (async () => {
      const r = rig();
      r.flow.setConsent(true);
      void r.flow.startDownload();
      await advance(0);
      r.client.emit(progress({ bytesDone: MB }));
      await advance(STALL_MS + 1000);
      return r;
    })();
    client.start.mockImplementationOnce(async () => real);
    void flow.restartDownload();
    await advance(0);
    await advance(0);
    expect(client.start).toHaveBeenCalledTimes(2);
    expect(store.get().files.kind).toBe('downloading');
    await advance(250);
    expect(client.start).toHaveBeenCalledTimes(3);
  });
});

describe('Restart retry: Cancel and dispose', () => {
  async function stalledMega() {
    const r = rig();
    r.flow.setConsent(true);
    void r.flow.startDownload();
    await advance(0);
    r.client.emit(progress({ bytesDone: MB }));
    await advance(STALL_MS + 1000);
    return r;
  }
  const busyResult = (): AcquisitionResult => ({ ok: false, status: 'error', error: 'busy', perFile: [], state: null, busy: true });

  it('B: Cancel during a restart attempt whose start then resolves busy: the choice returns and no further start runs', async () => {
    const { client, store, flow } = await stalledMega();
    let answer!: () => void;
    client.start.mockImplementationOnce(() => new Promise<AcquisitionResult>((resolve) => { answer = () => resolve(busyResult()); }));
    void flow.restartDownload();
    await advance(0);
    await advance(0);
    expect(client.start).toHaveBeenCalledTimes(2);
    void flow.cancel();
    await advance(0);
    answer();
    await advance(0);
    await advance(0);
    expect(store.get().files).toEqual({ kind: 'choose', consent: true, error: null });
    await advance(5000);
    expect(client.start).toHaveBeenCalledTimes(2);
    expect(store.get().files.kind).toBe('choose');
  });

  it('C: dispose during the retry sleep: no further start', async () => {
    const { client, flow } = await stalledMega();
    client.start.mockImplementationOnce(async () => busyResult());
    void flow.restartDownload();
    await advance(0);
    await advance(0);
    expect(client.start).toHaveBeenCalledTimes(2);
    flow.dispose();
    await advance(5000);
    expect(client.start).toHaveBeenCalledTimes(2);
  });
});

// -- local import, worker core and the stopping variant ---------------------------------

describe('local import: a locked store is a typed result', () => {
  const portal = syntheticDat('portal', 120_000, 1);
  const cell = syntheticDat('cell', 80_000, 2);
  const local = syntheticDat('local', 30_000, 3);
  const pins = {
    portal: { size: portal.length, sha256: sha256Hex(portal) },
    cell: { size: cell.length, sha256: sha256Hex(cell) },
    local: { size: local.length, sha256: sha256Hex(local) },
    highres: null,
  } as never;
  const files = () => [new File([portal as BlobPart], 'client_portal.dat'), new File([cell as BlobPart], 'client_cell_1.dat'), new File([local as BlobPart], 'client_local_English.dat')];
  const lockedErr = () => new DOMException('Access Handles cannot be created if there is another open Access Handle for the same file.', 'NoModificationAllowedError');
  const run = (store: MemoryStore) => importLocalFiles(files(), { store, pins }, new AbortController().signal);

  it('an open that rejects with NoModificationAllowedError gives errorCode storage-locked', async () => {
    vi.useRealTimers();
    class OpenLocked extends MemoryStore {
      async open(dir: readonly string[], name: string) { if (dir.join('/') === OPFS_WORK_DIR.join('/')) throw lockedErr(); return super.open(dir, name); }
    }
    const r = await run(new OpenLocked());
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe('storage-locked');
  });

  it('a write that rejects with NoModificationAllowedError gives the same', async () => {
    vi.useRealTimers();
    const store = new MemoryStore();
    store.hooks.failWrite = (k) => (k.includes('import') || k.includes(OPFS_WORK_DIR.join('/')) ? lockedErr() : null);
    const r = await run(store);
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe('storage-locked');
  });

  it('a clean import has no errorCode', async () => {
    vi.useRealTimers();
    const r = await run(new MemoryStore());
    expect(r.ok).toBe(true);
    expect(r.errorCode).toBeUndefined();
  });

  it('a Restart on the local route retries that real result, then the retry runs', async () => {
    vi.useRealTimers();
    class OpenLocked extends MemoryStore {
      async open(dir: readonly string[], name: string) { if (dir.join('/') === OPFS_WORK_DIR.join('/')) throw lockedErr(); return super.open(dir, name); }
    }
    const real = await run(new OpenLocked());
    vi.useFakeTimers();
    const { client, store, flow } = rig();
    void flow.startLocal([new File([new Uint8Array(4)], 'client_portal.dat')]);
    await advance(0);
    client.emit(progress({ bytesDone: MB, source: 'local' }));
    await advance(STALL_MS + 1000);
    client.start.mockImplementationOnce(async () => real);
    void flow.restartDownload();
    await advance(0);
    await advance(0);
    expect(client.start).toHaveBeenCalledTimes(2);
    expect(store.get().files.kind).toBe('downloading');
    await advance(250);
    expect(client.start).toHaveBeenCalledTimes(3);
    expect(store.get().files.kind).toBe('downloading');
  });
});

describe('worker core: an unguarded store failure carries the code', () => {
  it('a store that cannot be opened (NoModificationAllowedError) answers start-mega with errorCode storage-locked', async () => {
    vi.useRealTimers();
    const out: FromWorker[] = [];
    const handle = createWorkerCore({
      openStore: async () => { throw new DOMException('Access Handles cannot be created', 'NoModificationAllowedError'); },
      fetch: async () => new Response(null, { status: 500 }), estimate: async () => null, locks: null, readState: async () => null, post: (m) => out.push(m),
    });
    await handle({ type: 'start-mega', id: 1, options: { consent: true }, storagePersisted: null });
    const r = out.find((m) => m.type === 'result') as Extract<FromWorker, { type: 'result' }>;
    expect(r.result).toMatchObject({ ok: false, status: 'error', errorCode: 'storage-locked' });
  });
});

describe('E: Cancel during a restart attempt answered storage-locked', () => {
  it('returns the choice quietly and runs no further start', async () => {
    const r = rig();
    r.flow.setConsent(true);
    void r.flow.startDownload();
    await advance(0);
    r.client.emit(progress({ bytesDone: MB }));
    await advance(STALL_MS + 1000);
    let answer!: () => void;
    r.client.start.mockImplementationOnce(() => new Promise<AcquisitionResult>((resolve) => {
      answer = () => resolve({ ok: false, status: 'error', error: 'Access Handles cannot be created', perFile: [], state: null, errorCode: 'storage-locked' });
    }));
    void r.flow.restartDownload();
    await advance(0);
    await advance(0);
    void r.flow.cancel();
    await advance(0);
    answer();
    await advance(0);
    await advance(0);
    expect(r.store.get().files).toEqual({ kind: 'choose', consent: true, error: null });
    await advance(5000);
    expect(r.client.start).toHaveBeenCalledTimes(2);
  });
});
