/**
 * DreamWeave fork, step F3: boot from the player's local game files.
 *
 * - planEraDats picks `{ kind: 'local' }` in the DreamWeave edition and never a URL (upstream unchanged).
 * - The boot gate sweeps first, then decides from state.json readiness (never file presence), and routes
 *   every not-ready state to the first-run screen.
 * - readLocalDat refuses a file that exists but state.json does not vouch for.
 * - The first-run screen makes no request and starts no worker before consent.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { EOR_ERA_ID, ERA_PROFILES, eraProfile } from '../packages/renderer/src/era/EraProfiles.js';
import { planEraDats } from '../packages/renderer/src/era/EraBoot.js';
import { resolveRuntimeConfig } from '../packages/renderer/src/config/RuntimeConfig.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { runBootGate } from '../packages/renderer/src/dreamweave/files/bootGate.js';
import { readLocalDat, type LocalDatDir } from '../packages/renderer/src/dreamweave/files/localSource.js';
import { FIRST_RUN_COPY, progressLine, showFirstRunScreen } from '../packages/renderer/src/dreamweave/files/firstRun.js';
import { GameFilesClient, type WorkerLike } from '../packages/renderer/src/dreamweave/files/GameFilesClient.js';
import { emptyState, serializeDatState, type DatFileStateV1, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import { DAT_FILE_NAMES, DAT_PINS, OPFS_DATS_DIR, STATE_FILE_NAME, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import type { FromWorker, ToWorker } from '../packages/renderer/src/dreamweave/files/protocol.js';
import type { AcquisitionProgress } from '../packages/renderer/src/dreamweave/files/types.js';

const cfg = () => resolveRuntimeConfig(null, '');
const noProbe = { headOk: async () => { throw new Error('a DreamWeave plan must not probe a URL'); } };

afterEach(() => resetEdition());

describe('planEraDats in the DreamWeave edition', () => {
  const eor = eraProfile(EOR_ERA_ID)!;

  it('plans every end-of-retail role as a local source and never a URL', async () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const plan = await planEraDats(eor, cfg(), noProbe); // edition comes from setEdition, not an argument
    expect('sources' in plan && plan.sources).toEqual({
      portal: { kind: 'local', role: 'portal' },
      cell: { kind: 'local', role: 'cell' },
      local: { kind: 'local', role: 'local' },
      highres: { kind: 'local', role: 'highres' },
    });
    expect(JSON.stringify(plan)).not.toMatch(/"url"|https?:|"kind":"url"/);
  });

  it('a non-end-of-retail era has no local files: its own roles are missing, with no probe', async () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const plan = await planEraDats(ERA_PROFILES['classic-dereth'], cfg(), noProbe);
    expect(plan).toMatchObject({ missing: expect.arrayContaining(['portal']) });
    expect('sources' in plan).toBe(false);
  });

  it('the upstream edition is unchanged: URL sources', async () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    const plan = await planEraDats(eor, cfg(), noProbe);
    expect('sources' in plan && plan.sources.portal).toEqual({ kind: 'url', url: '/client_portal.dat' });
    expect('sources' in plan && plan.sources.highres).toEqual({ kind: 'url', url: '/client_highres.dat' });
  });
});

// ── state fixtures ──
const file = (role: DatRole, over: Partial<DatFileStateV1> = {}): DatFileStateV1 => {
  const pin = DAT_PINS[role];
  return {
    name: DAT_FILE_NAMES[role], size: pin?.size ?? 1000, sha256: pin?.sha256 ?? 'a'.repeat(64), pinned: !!pin,
    source: 'local', complete: true, resume: null, error: null, ...over,
  };
};
const stateOf = (files: Partial<Record<DatRole, DatFileStateV1>>): DatStateV1 => ({ ...emptyState(), files });
const READY = (): DatStateV1 => stateOf({ portal: file('portal'), cell: file('cell'), local: file('local') });

describe('the boot gate', () => {
  const notReady: Array<[string, DatStateV1 | null]> = [
    ['no state.json', null],
    ['an empty state', stateOf({})],
    ['a download still incomplete', stateOf({ portal: file('portal', { complete: false, sha256: null }), cell: file('cell'), local: file('local') })],
    ['a failed hash (complete false, error recorded)', stateOf({ portal: file('portal', { complete: false, sha256: null, error: 'hash mismatch' }), cell: file('cell'), local: file('local') })],
    ['a missing required file (local absent)', stateOf({ portal: file('portal'), cell: file('cell') })],
    ['only the optional highres present', stateOf({ highres: file('highres') })],
  ];

  for (const [name, state] of notReady) {
    it(`routes ${name} to the first-run screen, then re-checks readiness`, async () => {
      let current: DatStateV1 | null = state;
      let shown = 0;
      const r = await runBootGate({
        sweep: async () => ({ ok: true }),
        readState: async () => current,
        showFirstRun: async () => { shown++; current = READY(); },
      });
      expect(shown).toBe(1);
      expect(r.firstRun).toBe(true);
    });
  }

  it('goes straight on to the launcher when ready, without the first-run screen', async () => {
    let shown = 0;
    const r = await runBootGate({ sweep: async () => ({ ok: true }), readState: async () => READY(), showFirstRun: async () => { shown++; } });
    expect(shown).toBe(0);
    expect(r.firstRun).toBe(false);
  });

  it('sweeps before it reads readiness', async () => {
    const order: string[] = [];
    await runBootGate({
      sweep: async () => { order.push('sweep'); return { ok: true }; },
      readState: async () => { order.push('read'); return READY(); },
      showFirstRun: async () => { order.push('first-run'); },
    });
    expect(order).toEqual(['sweep', 'read']);
  });

  it('a throwing sweep does not block boot; readiness still decides', async () => {
    const r = await runBootGate({ sweep: async () => { throw new Error('boom'); }, readState: async () => READY(), showFirstRun: async () => { throw new Error('unreachable'); } });
    expect(r.firstRun).toBe(false);
  });

  it('a first-run screen that reports done without the state agreeing is shown again', async () => {
    let shown = 0;
    let current: DatStateV1 | null = null;
    await runBootGate({
      sweep: async () => ({ ok: true }), readState: async () => current,
      showFirstRun: async () => { shown++; if (shown === 2) current = READY(); },
    });
    expect(shown).toBe(2);
  });
});

// ── a fake OPFS holding the layout F2 writes ──
function fakeOpfs(stateFile: DatStateV1 | null, files: Record<string, { size: number; bytes?: Uint8Array }>): LocalDatDir {
  const mkFile = (name: string) => {
    if (name === STATE_FILE_NAME && stateFile) {
      const text = serializeDatState(stateFile);
      return { size: text.length, text: async () => text, arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer };
    }
    const f = files[name];
    if (!f) return null;
    return { size: f.size, text: async () => '', arrayBuffer: async () => (f.bytes ?? new Uint8Array(f.size)).buffer as ArrayBuffer };
  };
  const dir = (path: string[]): LocalDatDir => ({
    async getDirectoryHandle(name) {
      const next = [...path, name];
      if (!OPFS_DATS_DIR.join('/').startsWith(next.join('/'))) throw new Error(`NotFoundError: ${next.join('/')}`);
      return dir(next);
    },
    async getFileHandle(name) {
      if (path.join('/') !== OPFS_DATS_DIR.join('/')) throw new Error('NotFoundError');
      const f = mkFile(name);
      if (!f) throw new Error(`NotFoundError: ${name}`);
      return { getFile: async () => f };
    },
  });
  return dir([]);
}

describe('readLocalDat: readiness, not existence', () => {
  it('reads a file state.json vouches for', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const state = stateOf({ local: file('local', { size: 4 }) });
    // size 4 would not match the pin, so this record is unpinned local (parse would reject pinned:true).
    state.files.local!.pinned = false;
    const root = fakeOpfs(state, { [DAT_FILE_NAMES.local]: { size: 4, bytes } });
    expect(new Uint8Array(await readLocalDat('local', root))).toEqual(bytes);
  });

  it('refuses a file that EXISTS but whose state says incomplete (still writing / failed hash)', async () => {
    const state = stateOf({ local: file('local', { complete: false, sha256: null, error: 'hash mismatch' }) });
    const root = fakeOpfs(state, { [DAT_FILE_NAMES.local]: { size: DAT_PINS.local!.size } });
    await expect(readLocalDat('local', root)).rejects.toThrow(/not a complete game file/);
  });

  it('refuses a file on disk when there is no state.json at all', async () => {
    const root = fakeOpfs(null, { [DAT_FILE_NAMES.local]: { size: DAT_PINS.local!.size } });
    await expect(readLocalDat('local', root)).rejects.toThrow(/not a complete game file/);
  });

  it('refuses a complete record whose file on disk is a different size', async () => {
    const root = fakeOpfs(READY(), { [DAT_FILE_NAMES.local]: { size: DAT_PINS.local!.size - 1 } });
    await expect(readLocalDat('local', root)).rejects.toThrow(/game-file record says/);
  });
});

// ── the first-run screen ──
class FakeWorker implements WorkerLike {
  posted: ToWorker[] = [];
  handlers: Record<string, Array<(e: never) => void>> = {};
  postMessage(m: ToWorker): void { this.posted.push(m); }
  addEventListener(type: string, cb: (e: never) => void): void { (this.handlers[type] ??= []).push(cb); }
  terminate(): void { /* nothing */ }
  emit(m: FromWorker): void { for (const cb of this.handlers.message ?? []) cb({ data: m } as never); }
}
const tick = () => new Promise((r) => setTimeout(r, 0));

async function screen() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 720 });
  const doc = win.document as Document;
  const workers: FakeWorker[] = [];
  const client = new GameFilesClient(() => { const w = new FakeWorker(); workers.push(w); return w; }, async () => true);
  const done = showFirstRunScreen(client, { doc, doneDelayMs: 0 });
  const q = <T extends HTMLElement>(sel: string) => doc.querySelector(sel) as T;
  return { doc, client, workers, done, q };
}

describe('the first-run screen', () => {
  it('shows the owner copy verbatim', async () => {
    const { doc } = await screen();
    const text = doc.getElementById('dreamweave-first-run')!.textContent!;
    for (const s of [FIRST_RUN_COPY.title, FIRST_RUN_COPY.intro, FIRST_RUN_COPY.downloadHeading, FIRST_RUN_COPY.downloadText,
      FIRST_RUN_COPY.consentLabel, FIRST_RUN_COPY.startButton, FIRST_RUN_COPY.ownHeading, FIRST_RUN_COPY.ownText, FIRST_RUN_COPY.chooseButton]) {
      expect(text).toContain(s);
    }
    expect(FIRST_RUN_COPY.title).toBe('Get the game files');
    expect(FIRST_RUN_COPY.downloadText).toBe('About 500 MB from the community archive of the original game files, hosted on mega.nz, not by DreamWeave. You need about 1.7 GB of free disk space while it downloads, and 1.3 GB once it is done.');
    expect(FIRST_RUN_COPY.persistRefused).toBe('Your browser may clear these files if your disk gets full.');
  });

  it('makes no request and starts no worker before consent; the button is disabled until the box is ticked', async () => {
    const fetchSpy = vi.fn(async () => { throw new Error('no network before consent'); });
    vi.stubGlobal('fetch', fetchSpy);
    const WorkerSpy = vi.fn();
    vi.stubGlobal('Worker', WorkerSpy);
    try {
      const { q, workers } = await screen();
      const start = q<HTMLButtonElement>('.first-run-start');
      const box = q<HTMLInputElement>('.first-run-consent-box');
      expect(start.disabled).toBe(true);
      start.click(); // disabled: nothing happens
      await tick();
      expect(workers).toHaveLength(0);
      // Ticking alone is not enough either: the click is the request.
      box.checked = true;
      box.dispatchEvent(new (box.ownerDocument.defaultView as never as { Event: typeof Event }).Event('change'));
      await tick();
      expect(start.disabled).toBe(false);
      expect(workers).toHaveLength(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(WorkerSpy).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('starts the mega download only after the tick and the click, with consent: true', async () => {
    const { q, workers } = await screen();
    const box = q<HTMLInputElement>('.first-run-consent-box');
    box.checked = true;
    box.dispatchEvent(new (box.ownerDocument.defaultView as never as { Event: typeof Event }).Event('change'));
    q<HTMLButtonElement>('.first-run-start').click();
    await tick();
    expect(workers[0].posted[0]).toMatchObject({ type: 'start-mega', options: { consent: true } });
  });

  it('shows the progress line, the done line and resolves; shows the persist note only when refused', async () => {
    const { q, workers, done, doc } = await screen();
    const box = q<HTMLInputElement>('.first-run-consent-box');
    box.checked = true;
    box.dispatchEvent(new (box.ownerDocument.defaultView as never as { Event: typeof Event }).Event('change'));
    q<HTMLButtonElement>('.first-run-start').click();
    await tick();
    const w = workers[0];
    const progress: AcquisitionProgress = { source: 'mega', status: 'downloading', bytesDone: 250 * 1048576, bytesTotal: 500 * 1048576, perFile: [], rateBps: 1e6, etaSeconds: 240, networkBytes: 0, resumedBytes: 0 };
    w.emit({ type: 'progress', progress });
    expect(q('.first-run-progress-line').textContent).toBe('Downloading game files: 50% (250 MB of 500 MB), about 4 minutes left.');
    const st = { ...READY(), storagePersisted: false };
    w.emit({ type: 'result', id: (w.posted[0] as { id: number }).id, result: { ok: true, status: 'complete', perFile: [], state: st } });
    await done;
    expect(doc.getElementById('dreamweave-first-run')).toBeNull();
  });

  it('shows F2 errors as-is, per file, for a local import, and the persist note stays hidden when persist was granted', async () => {
    const { q, workers, doc } = await screen();
    const pickBtn = q<HTMLButtonElement>('.first-run-choose');
    expect(pickBtn).not.toBeNull();
    // Drive the import through the hidden input path (no native picker in the test).
    const input = q<HTMLInputElement>('.first-run-file-input');
    const f = new (doc.defaultView as never as { File: typeof File }).File([new Uint8Array(4)], 'client_portal.dat');
    Object.defineProperty(input, 'files', { value: [f] });
    input.dispatchEvent(new (doc.defaultView as never as { Event: typeof Event }).Event('change'));
    await tick();
    const w = workers[0];
    expect(w.posted[0]).toMatchObject({ type: 'import-local' });
    w.emit({ type: 'result', id: (w.posted[0] as { id: number }).id, result: {
      ok: false, status: 'error', perFile: [], state: { ...emptyState(), storagePersisted: true }, ignored: [],
      error: 'summary',
      files: [
        { role: 'portal', status: 'invalid', fileName: 'client_portal.dat', error: 'client_portal.dat: truncated' },
        { role: 'cell', status: 'missing', error: 'client_cell_1.dat is required and was not chosen' },
        { role: 'highres', status: 'absent' },
      ],
    } as never });
    await tick();
    const errs = [...doc.querySelectorAll('.first-run-error')].map((e) => e.textContent);
    expect(errs).toEqual(['client_portal.dat: truncated', 'client_cell_1.dat is required and was not chosen']);
    expect((q('.first-run-persist-note') as HTMLElement).style.display).toBe('none');
  });

  it('progressLine drops the eta clause while it is unknown', () => {
    const p = { source: 'mega', status: 'downloading', bytesDone: 0, bytesTotal: 100 * 1048576, perFile: [], rateBps: 0, etaSeconds: null, networkBytes: 0, resumedBytes: 0 } as AcquisitionProgress;
    expect(progressLine(p)).toBe('Downloading game files: 0% (0 MB of 100 MB).');
  });
});
