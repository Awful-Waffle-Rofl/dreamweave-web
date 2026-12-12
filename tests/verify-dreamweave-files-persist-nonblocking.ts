/**
 * DreamWeave game files: the import must not wait for the browser's persistent-storage permission.
 *
 * Firefox answers navigator.storage.persist() only when the player answers a doorhanger (a headless one never does).
 * GameFilesClient.start used to await it before creating the worker, so the first-run screen sat at "Copying game
 * files: 0%." until then. These tests drive the real client (and the first-run screen, the front door's files flow and
 * the worker core) with a persist() the test settles by hand:
 *
 * - a persist() that never settles still lets the worker start and progress advance;
 * - an answer that arrives before the job ends is on the result (state.storagePersisted), as it was when the job waited;
 * - an answer that arrives after the job ends reaches onStoragePersisted and is written to state.json by the worker,
 *   after the job (never while one runs);
 * - a stop while the answer is pending is clean, and a late answer after it touches nothing.
 */
import { describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { GameFilesClient, WORKER_STOPPED_MESSAGE, type WorkerLike } from '../packages/renderer/src/dreamweave/files/GameFilesClient.js';
import { createWorkerCore, type LockManagerLike } from '../packages/renderer/src/dreamweave/files/workerCore.js';
import { showFirstRunScreen, type FirstRunOptions } from '../packages/renderer/src/dreamweave/files/firstRun.js';
import { FilesFlow, type FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { createStore } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { serializeDatState } from '../packages/renderer/src/dreamweave/files/state.js';
import { OPFS_DATS_DIR, STATE_FILE_NAME } from '../packages/renderer/src/dreamweave/files/pins.js';
import type { FromWorker, ToWorker } from '../packages/renderer/src/dreamweave/files/protocol.js';
import type { AcquisitionProgress, AcquisitionResult } from '../packages/renderer/src/dreamweave/files/types.js';
import { MemoryStore } from './_harness/dreamweave-files-fixtures.js';

class FakeWorker implements WorkerLike {
  readonly posted: ToWorker[] = [];
  terminated = false;
  private handlers: Record<string, Array<(e: never) => void>> = {};
  postMessage(m: ToWorker): void { this.posted.push(m); }
  addEventListener(type: string, cb: (e: never) => void): void { (this.handlers[type] ??= []).push(cb); }
  terminate(): void { this.terminated = true; }
  emit(m: FromWorker): void { for (const cb of this.handlers.message ?? []) cb({ data: m } as never); }
  jobId(): number { return (this.posted.find((m) => m.type === 'start-mega' || m.type === 'import-local') as { id: number }).id; }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** A persist() the test settles by hand (or never). */
function deferredPersist() {
  let resolve!: (v: boolean | null) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<boolean | null>((res, rej) => { resolve = res; reject = rej; });
  const persist = vi.fn(() => promise);
  return { persist, resolve, reject };
}

function harness(persist: () => Promise<boolean | null>) {
  const workers: FakeWorker[] = [];
  const client = new GameFilesClient(() => { const w = new FakeWorker(); workers.push(w); return w; }, persist);
  return { client, workers };
}

const progressAt = (bytesDone: number): AcquisitionProgress => ({ source: 'mega', status: 'downloading', bytesDone, bytesTotal: 100, perFile: [], rateBps: 1, etaSeconds: 1, networkBytes: bytesDone, resumedBytes: 0 });
const DONE = (storagePersisted: boolean | null = null): AcquisitionResult => ({ ok: true, status: 'complete', perFile: [], state: { v: 1, updatedAt: '2026-12-11T00:00:00.000Z', storagePersisted, files: {} } });
const recorded = (w: FakeWorker) => w.posted.filter((m) => m.type === 'record-storage-persisted');

describe('GameFilesClient: the job does not wait for persist()', () => {
  it('a persist() that never settles still starts the worker, and progress and the result come through', async () => {
    const d = deferredPersist();
    const { client, workers } = harness(d.persist);
    const seen: number[] = [];
    client.onProgress((p) => seen.push(p.bytesDone));
    const job = client.start({ source: 'mega', consent: true });
    await tick();
    // The persist request was made (it is not dropped), and the worker was started anyway.
    expect(d.persist).toHaveBeenCalledTimes(1);
    expect(workers).toHaveLength(1);
    expect(workers[0].posted[0]).toMatchObject({ type: 'start-mega', storagePersisted: null });
    workers[0].emit({ type: 'progress', progress: progressAt(40) });
    expect(seen).toEqual([40]);
    expect(client.status).toBe('downloading');
    workers[0].emit({ type: 'result', id: workers[0].jobId(), result: DONE() });
    const r = await job;
    expect(r.ok).toBe(true);
    expect(r.state?.storagePersisted).toBeNull(); // unknown: not "refused"
    expect(client.status).toBe('complete');
  });

  it('a local import starts without the answer too', async () => {
    const d = deferredPersist();
    const { client, workers } = harness(d.persist);
    void client.start({ source: 'local', files: [] });
    await tick();
    expect(workers[0].posted[0]).toMatchObject({ type: 'import-local', storagePersisted: null });
  });

  it('an answer that arrives before the job ends is on the result and reaches the listener', async () => {
    for (const answer of [true, false, null]) {
      const d = deferredPersist();
      const { client, workers } = harness(d.persist);
      const heard: Array<boolean | null> = [];
      client.onStoragePersisted((v) => heard.push(v));
      const job = client.start({ source: 'mega', consent: true });
      await tick();
      d.resolve(answer);
      await tick();
      expect(heard).toEqual([answer]);
      expect(recorded(workers[0])).toHaveLength(0); // a job holds the files: nothing is written meanwhile
      workers[0].emit({ type: 'result', id: workers[0].jobId(), result: DONE() });
      expect((await job).state?.storagePersisted).toBe(answer);
      // ...and written to state.json once the job is over.
      // (null means "not known": nothing to record, and it would not replace a saved answer anyway)
      expect(recorded(workers[0])).toEqual(answer === null ? [] : [expect.objectContaining({ type: 'record-storage-persisted', value: answer })]);
    }
  });

  it('an answer that arrives after the job ended reaches the listener and is recorded; the finished result stays unknown', async () => {
    const d = deferredPersist();
    const { client, workers } = harness(d.persist);
    const heard: Array<boolean | null> = [];
    client.onStoragePersisted((v) => heard.push(v));
    const job = client.start({ source: 'mega', consent: true });
    await tick();
    workers[0].emit({ type: 'result', id: workers[0].jobId(), result: DONE() });
    const r = await job;
    expect(r.state?.storagePersisted).toBeNull();
    expect(heard).toEqual([]);
    expect(recorded(workers[0])).toHaveLength(0);
    d.resolve(false); // the player answers the doorhanger "Not now" after the copy finished
    await tick();
    expect(heard).toEqual([false]);
    expect(recorded(workers[0])).toEqual([expect.objectContaining({ type: 'record-storage-persisted', value: false })]);
  });

  it('a late answer after the worker was dropped spawns no worker; the next start carries it to its job', async () => {
    const d = deferredPersist();
    let asks = 0;
    // The first request is answered by hand; the second never is: only what the client remembers can reach the second job.
    const { client, workers } = harness(() => (asks++ === 0 ? d.persist() : new Promise<boolean | null>(() => undefined)));
    const job = client.start({ source: 'mega', consent: true });
    await tick();
    workers[0].emit({ type: 'result', id: workers[0].jobId(), result: { ...DONE(), handlesHeld: true } });
    await job;
    expect(workers[0].terminated).toBe(true); // the job left a handle: the worker is dropped
    d.resolve(false);
    await tick();
    expect(workers).toHaveLength(1);
    void client.start({ source: 'mega', consent: true });
    await tick();
    expect(workers).toHaveLength(2);
    expect(workers[1].posted[0]).toMatchObject({ type: 'start-mega', storagePersisted: false });
  });

  it('an answer that is already in when the job starts (Chrome, Edge) goes out with the job itself', async () => {
    for (const answer of [true, false]) {
      const { client, workers } = harness(async () => answer);
      const job = client.start({ source: 'mega', consent: true });
      await tick();
      expect(workers[0].posted[0]).toMatchObject({ type: 'start-mega', storagePersisted: answer });
      workers[0].emit({ type: 'result', id: workers[0].jobId(), result: DONE(answer) });
      expect((await job).state?.storagePersisted).toBe(answer);
    }
  });

  it('an instant persist() on a live worker never sends a record ahead of the job (it would make the job busy)', async () => {
    const { client, workers } = harness(async () => true);
    const first = client.start({ source: 'mega', consent: true });
    await tick();
    workers[0].emit({ type: 'result', id: workers[0].jobId(), result: { ok: false, status: 'error', error: 'network', perFile: [], state: null } });
    await first; // the worker stays alive: a retry goes to the same one
    const second = client.start({ source: 'mega', consent: true });
    await tick();
    await tick();
    expect(workers).toHaveLength(1);
    expect(workers[0].posted.map((m) => m.type)).toEqual(['start-mega', 'start-mega']);
    workers[0].emit({ type: 'result', id: (workers[0].posted[1] as { id: number }).id, result: DONE(true) });
    await second;
    expect(recorded(workers[0])).toHaveLength(0); // both jobs carried the answer themselves
  });

  it('a mid-job answer beats a different value the result already holds', async () => {
    const d = deferredPersist();
    const { client, workers } = harness(d.persist);
    const job = client.start({ source: 'mega', consent: true });
    await tick();
    d.resolve(false); // the browser now refuses, while the saved value from an earlier session says true
    await tick();
    workers[0].emit({ type: 'result', id: workers[0].jobId(), result: DONE(true) });
    expect((await job).state?.storagePersisted).toBe(false);
    expect(recorded(workers[0])).toEqual([expect.objectContaining({ value: false })]);
  });

  it('a persist() that rejects or throws counts as "unknown" and blocks nothing', async () => {
    for (const persist of [() => Promise.reject(new Error('denied')), () => { throw new Error('no storage'); }] as Array<() => Promise<boolean | null>>) {
      const { client, workers } = harness(persist);
      const heard: Array<boolean | null> = [];
      client.onStoragePersisted((v) => heard.push(v));
      const job = client.start({ source: 'mega', consent: true });
      await tick();
      expect(workers[0].posted[0]).toMatchObject({ type: 'start-mega' });
      workers[0].emit({ type: 'result', id: workers[0].jobId(), result: DONE() });
      expect((await job).state?.storagePersisted).toBeNull();
      expect(heard).toEqual([null]);
    }
  });
});

describe('GameFilesClient: a stop while persist() is pending', () => {
  it('forceStop ends the job; a late answer then throws nothing, spawns no worker and tells no listener', async () => {
    const d = deferredPersist();
    const { client, workers } = harness(d.persist);
    const heard: Array<boolean | null> = [];
    client.onStoragePersisted((v) => heard.push(v));
    const job = client.start({ source: 'mega', consent: true });
    await tick();
    client.forceStop();
    expect(await job).toMatchObject({ ok: false, status: 'error', error: WORKER_STOPPED_MESSAGE });
    expect(workers[0].terminated).toBe(true);
    d.resolve(false);
    await tick();
    expect(heard).toEqual([]);
    expect(workers).toHaveLength(1); // no respawn just to record an answer nobody wants
  });

  it('dispose behaves the same, and a late rejection is swallowed', async () => {
    const d = deferredPersist();
    const { client, workers } = harness(d.persist);
    const heard: Array<boolean | null> = [];
    client.onStoragePersisted((v) => heard.push(v));
    const job = client.start({ source: 'mega', consent: true });
    await tick();
    client.dispose();
    expect(await job).toMatchObject({ ok: false, error: WORKER_STOPPED_MESSAGE });
    d.reject(new Error('late'));
    await tick();
    expect(heard).toEqual([]);
    expect(workers).toHaveLength(1);
  });

  it('a cancel (not a force stop) still ends the job through the worker, answer pending', async () => {
    const d = deferredPersist();
    const { client, workers } = harness(d.persist);
    const job = client.start({ source: 'mega', consent: true });
    await tick();
    const cancel = client.cancel();
    expect(workers[0].posted.at(-1)).toMatchObject({ type: 'cancel' });
    workers[0].emit({ type: 'result', id: workers[0].jobId(), result: { ok: false, status: 'cancelled', perFile: [], state: null } });
    workers[0].emit({ type: 'command', id: (workers[0].posted.at(-1) as { id: number }).id, result: { ok: true } });
    expect((await job).status).toBe('cancelled');
    expect((await cancel).ok).toBe(true);
  });
});

describe('worker core: record-storage-persisted', () => {
  function core(store: MemoryStore, lockHeldElsewhere: boolean) {
    const out: FromWorker[] = [];
    const locks: LockManagerLike = { request: (_n, _o, cb) => cb(lockHeldElsewhere ? null : {}) };
    const handle = createWorkerCore({
      openStore: async () => store, fetch: async () => new Response(null, { status: 500 }), estimate: async () => null,
      locks, readState: async () => null, post: (m) => out.push(m),
    });
    return { handle, out };
  }
  const stateJson = (store: MemoryStore) => {
    const raw = store.get([...OPFS_DATS_DIR, STATE_FILE_NAME].join('/'));
    return raw ? JSON.parse(new TextDecoder().decode(raw)) : null;
  };

  it('writes the answer into state.json under the lock', async () => {
    const store = new MemoryStore();
    const { handle, out } = core(store, false);
    await handle({ type: 'record-storage-persisted', id: 5, value: false });
    expect(out).toEqual([{ type: 'command', id: 5, result: { ok: true } }]);
    expect(stateJson(store).storagePersisted).toBe(false);
    await handle({ type: 'record-storage-persisted', id: 6, value: true });
    expect(stateJson(store).storagePersisted).toBe(true);
  });

  it('writes nothing while another tab holds the files', async () => {
    const store = new MemoryStore();
    const { handle, out } = core(store, true);
    await handle({ type: 'record-storage-persisted', id: 5, value: false });
    expect(out[0]).toMatchObject({ type: 'command', id: 5, result: { ok: false, busy: true } });
    expect(stateJson(store)).toBeNull();
  });
});

describe('worker core: a job never replaces a saved answer with "not known"', () => {
  const state = (storagePersisted: boolean | null) => serializeDatState({ v: 1, updatedAt: '2026-12-11T00:00:00.000Z', storagePersisted, files: {} });
  function seeded(saved: boolean | null | 'none') {
    const store = new MemoryStore();
    if (saved !== 'none') store.set([...OPFS_DATS_DIR, STATE_FILE_NAME].join('/'), new TextEncoder().encode(state(saved)));
    const out: FromWorker[] = [];
    const locks: LockManagerLike = { request: (_n, _o, cb) => cb({}) };
    const handle = createWorkerCore({
      openStore: async () => store, fetch: async () => new Response(null, { status: 500 }), estimate: async () => null,
      locks, readState: async () => null, post: (m) => out.push(m),
    });
    /** Send a job and wait for its result; a mega job (it would retry its fetch for a long time) is cancelled once it has loaded its state. */
    const run = async (msg: ToWorker): Promise<void> => {
      const job = handle(msg);
      if (msg.type === 'start-mega') { await new Promise((r) => setTimeout(r, 150)); await handle({ type: 'cancel', id: 99, discard: false }); }
      await job;
    };
    const resultState = () => (out.find((m) => m.type === 'result') as { result: { state: { storagePersisted: boolean | null } | null } } | undefined)?.result.state?.storagePersisted;
    const saved2 = () => { const raw = store.get([...OPFS_DATS_DIR, STATE_FILE_NAME].join('/')); return raw ? JSON.parse(new TextDecoder().decode(raw)).storagePersisted : undefined; };
    return { handle, run, resultState, saved: saved2 };
  }

  for (const kind of ['import-local', 'start-mega'] as const) {
    const start = (storagePersisted: boolean | null): ToWorker => kind === 'import-local'
      ? { type: 'import-local', id: 1, files: [], storagePersisted }
      : { type: 'start-mega', id: 1, options: { consent: true }, storagePersisted };
    for (const saved of [true, false]) {
      it(`${kind}: a pending answer (null) keeps a saved ${saved}`, async () => {
        const w = seeded(saved);
        await w.run(start(null));
        expect(w.resultState()).toBe(saved);
      });
    }
    it(`${kind}: a known answer replaces the saved one; with nothing saved, null stays null`, async () => {
      const a = seeded(false);
      await a.run(start(true));
      expect(a.resultState()).toBe(true);
      const b = seeded('none');
      await b.run(start(null));
      expect(b.resultState()).toBeNull();
    });
  }

  it('record-storage-persisted with null keeps the saved answer; a boolean replaces it', async () => {
    const w = seeded(false);
    await w.handle({ type: 'record-storage-persisted', id: 2, value: null });
    expect(w.saved()).toBe(false);
    await w.handle({ type: 'record-storage-persisted', id: 3, value: true });
    expect(w.saved()).toBe(true);
  });
});

// -- the screens ------------------------------------------------------------------------

const ev = (win: { Event: typeof Event }, el: Element, type: string) => el.dispatchEvent(new win.Event(type));

describe('the first-run screen with persist() pending', () => {
  async function screen(persist: () => Promise<boolean | null>, doneDelayMs: number, extra: Partial<FirstRunOptions> = {}) {
    const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 720 });
    const doc = win.document as Document;
    const { client, workers } = harness(persist);
    const done = showFirstRunScreen(client, { doc, doneDelayMs, busyPollMs: 5, ...extra });
    let closed = false;
    void done.then(() => { closed = true; });
    const q = <T extends HTMLElement>(sel: string) => doc.querySelector(sel) as T;
    const startDownload = async () => {
      const b = q<HTMLInputElement>('.first-run-consent-box');
      b.checked = true; ev(win, b, 'change');
      q<HTMLButtonElement>('.first-run-start').click();
      await tick(); await tick();
      return workers[0];
    };
    return { doc, q, done, startDownload, isClosed: () => closed };
  }

  it('the copy starts and the screen closes by itself when the import ends with the answer still pending', async () => {
    const d = deferredPersist();
    const { startDownload, doc, done, q } = await screen(d.persist, 0);
    const w = await startDownload();
    expect(w.posted[0]).toMatchObject({ type: 'start-mega' }); // not stuck behind persist()
    w.emit({ type: 'progress', progress: progressAt(30) });
    expect(q('.first-run-progress p, .first-run-progress').textContent).toContain('30%');
    w.emit({ type: 'result', id: w.jobId(), result: DONE() });
    await done; // no Continue screen to click: a pending answer is not a reason to hold the player
    expect(doc.getElementById('dreamweave-first-run')).toBeNull();
    d.resolve(false); // too late for any screen: nothing throws
    await tick();
  });

  it('a refusal that arrives while the screen is still up turns it into the Continue screen', async () => {
    const d = deferredPersist();
    const { startDownload, doc, q, isClosed } = await screen(d.persist, 60_000);
    const w = await startDownload();
    w.emit({ type: 'result', id: w.jobId(), result: DONE() });
    await tick();
    expect(q('.first-run-done').textContent).toBe('Game files ready.');
    expect(doc.querySelector('.first-run-continue')).toBeNull();
    d.resolve(false);
    await tick();
    expect(q<HTMLElement>('.first-run-persist-note').style.display).toBe('');
    const go = q<HTMLButtonElement>('.first-run-continue');
    expect(go.textContent).toBe('Continue');
    expect(isClosed()).toBe(false);
    go.click();
    await tick();
    expect(doc.getElementById('dreamweave-first-run')).toBeNull();
  });

  it('a granted answer that arrives late leaves the screen to close on its own', async () => {
    const d = deferredPersist();
    const { startDownload, doc, done } = await screen(d.persist, 0);
    const w = await startDownload();
    w.emit({ type: 'result', id: w.jobId(), result: DONE() });
    d.resolve(true);
    await done;
    expect(doc.querySelector('.first-run-continue')).toBeNull();
  });

  it('a refusal between the done timer and the creator closing keeps the screen on Continue instead of closing it', async () => {
    const d = deferredPersist();
    let closeCreator!: () => void;
    const creatorDone = new Promise<'closed'>((r) => { closeCreator = () => r('closed'); });
    const { startDownload, doc, q, isClosed } = await screen(d.persist, 0, { creator: { label: 'Create a character', open: () => creatorDone } });
    const w = await startDownload();
    q<HTMLButtonElement>('.first-run-create-character').click(); // the creator is open when the import ends
    w.emit({ type: 'result', id: w.jobId(), result: DONE() });
    await new Promise((r) => setTimeout(r, 20)); // the done timer (0 ms) has fired: leave() now waits for the creator
    expect(doc.querySelector('.first-run-continue')).toBeNull();
    d.resolve(false); // the refusal arrives in that window
    await tick();
    expect(q<HTMLElement>('.first-run-persist-note').style.display).toBe('');
    closeCreator();
    await new Promise((r) => setTimeout(r, 20));
    expect(isClosed()).toBe(false); // it must not close under the player
    expect(doc.getElementById('dreamweave-first-run')).not.toBeNull();
    q<HTMLButtonElement>('.first-run-continue').click();
    await new Promise((r) => setTimeout(r, 20));
    expect(isClosed()).toBe(true);
  });

  it('closing the screen unsubscribes from the answer, and a late answer after it changes nothing', async () => {
    const d = deferredPersist();
    const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 720 });
    const doc = win.document as Document;
    const { client, workers } = harness(d.persist);
    const original = client.onStoragePersisted.bind(client);
    let subscribed = 0; let unsubscribed = 0;
    client.onStoragePersisted = (cb) => { subscribed++; const off = original(cb); return () => { unsubscribed++; off(); }; };
    const done = showFirstRunScreen(client, { doc, doneDelayMs: 0, busyPollMs: 5 });
    const b = doc.querySelector('.first-run-consent-box') as HTMLInputElement;
    b.checked = true; ev(win, b, 'change');
    (doc.querySelector('.first-run-start') as HTMLButtonElement).click();
    await tick(); await tick();
    expect(subscribed).toBe(1);
    expect(unsubscribed).toBe(0);
    workers[0].emit({ type: 'result', id: workers[0].jobId(), result: DONE() });
    await done;
    expect(unsubscribed).toBe(1);
    d.resolve(false);
    await tick();
    expect(doc.getElementById('dreamweave-first-run')).toBeNull();
    expect(doc.querySelector('.first-run-continue')).toBeNull();
  });

  it('a refusal during the copy shows the note at once', async () => {
    const d = deferredPersist();
    const { startDownload, q } = await screen(d.persist, 0);
    await startDownload();
    d.resolve(false);
    await tick();
    expect(q<HTMLElement>('.first-run-persist-note').style.display).toBe('');
  });
});

describe('the front door files flow with persist() pending', () => {
  function liveClient(persist: () => Promise<boolean | null>) {
    const { client, workers } = harness(persist);
    return { client, workers };
  }

  it('ready comes without the answer; a refusal after ready puts the warning on the ready card', async () => {
    const d = deferredPersist();
    const { client, workers } = liveClient(d.persist);
    const store = createStore();
    const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: async () => [] });
    flow.setConsent(true);
    const run = flow.startDownload();
    await tick();
    const w = workers[0];
    expect(w.posted[0]).toMatchObject({ type: 'start-mega' });
    w.emit({ type: 'result', id: w.jobId(), result: DONE() });
    await run;
    expect(store.get().files).toEqual({ kind: 'ready', persistWarning: false });
    d.resolve(false);
    await tick();
    expect(store.get().files).toEqual({ kind: 'ready', persistWarning: true });
    flow.dispose();
  });

  it('after dispose a refusal changes nothing', async () => {
    const d = deferredPersist();
    const { client, workers } = liveClient(d.persist);
    const store = createStore();
    const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: async () => [] });
    flow.setConsent(true);
    const run = flow.startDownload();
    await tick();
    workers[0].emit({ type: 'result', id: workers[0].jobId(), result: DONE() });
    await run;
    flow.dispose();
    d.resolve(false);
    await tick();
    expect(store.get().files).toEqual({ kind: 'ready', persistWarning: false });
  });

  it('a granted answer after ready leaves the card alone, and a refusal that came before ready is on it', async () => {
    const granted = deferredPersist();
    const a = liveClient(granted.persist);
    const storeA = createStore();
    const flowA = new FilesFlow(storeA, { client: () => a.client as unknown as FilesClientLike, pick: async () => [] });
    flowA.setConsent(true);
    const runA = flowA.startDownload();
    await tick();
    a.workers[0].emit({ type: 'result', id: a.workers[0].jobId(), result: DONE() });
    await runA;
    granted.resolve(true);
    await tick();
    expect(storeA.get().files).toEqual({ kind: 'ready', persistWarning: false });
    flowA.dispose();

    const refused = deferredPersist();
    const b = liveClient(refused.persist);
    const storeB = createStore();
    const flowB = new FilesFlow(storeB, { client: () => b.client as unknown as FilesClientLike, pick: async () => [] });
    flowB.setConsent(true);
    const runB = flowB.startDownload();
    await tick();
    refused.resolve(false);
    await tick();
    b.workers[0].emit({ type: 'result', id: b.workers[0].jobId(), result: DONE() });
    await runB;
    expect(storeB.get().files).toEqual({ kind: 'ready', persistWarning: true });
    flowB.dispose();
  });
});
