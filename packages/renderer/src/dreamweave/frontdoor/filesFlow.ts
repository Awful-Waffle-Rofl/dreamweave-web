/**
 * DreamWeave front door: the game-files controller behind the Start screen's second card.
 *
 * The logic is files/firstRun.ts's, without its UI: consent gate (no worker command, so no game-file or dat request,
 * until the box is ticked AND "Start download" is pressed; the box starts ticked, see CONSENT_DEFAULT), the mega download and the player's own files through
 * GameFilesClient, cancel, and the "another tab holds the files" poll. Own files need no consent (nothing is fetched).
 * Where the browser has a directory picker, "Start download" first asks for the folder to save the files in
 * (files/folderRoute.ts, the same module the first-run screen uses); "Download into this browser instead" is the
 * browser download as before.
 * The first sign-in of the page starts the browser download by itself when the box is still ticked and the player has
 * chosen nothing else (signedIn below; owner, 2026-12-12): ticking the box is the consent, signing in the start.
 * Progress and results become `FilesState` in the store; the views only render it.
 */
import { DATS_LOCK_NAME } from '../files/pins.js';
import { bootReadiness } from '../files/state.js';
import { versionNotice } from '../files/storedVersion.js';
import { folderFilesReady } from '../files/datSource.js';
import {
  allowAccess as requestFolderAccess, bindPickedFolder, canRememberFolder, detectFolderScreen, pickDownloadFolder, startFolderDownload, useFolderFiles,
  type FolderRouteDeps, type FolderScreen,
} from '../files/folderRoute.js';
import type { FolderTargetHandle } from '../files/outputTarget.js';
import { cancelMove, moveOffered, moveProgressLine, pickMoveFolder, removeCheckingLine, removeCopy, startMove, type MoveRouteDeps } from '../files/moveRoute.js';
import type { GameFilesClient } from '../files/GameFilesClient.js';
import type { AcquisitionProgress, AcquisitionResult, FileProgress, LocalImportResult, Mirror } from '../files/types.js';
import { RELOAD_AFTER_FILES_JOB_TEXT, localFilesNeedReload, releaseLocalFilesForJob } from '../localDats/session.js';
import { TODO_COPY, fill } from './copy.js';
import { pickFromFolderList, pickGameFolder, type FolderPick } from './folderPicker.js';
import type { FileRole, FileRow, FileRowState, FilesState, MoveView, Store } from './state.js';
import { CONSENT_DEFAULT } from './state.js';

/** What the controller needs from GameFilesClient (the real one satisfies it; tests pass a fake). */
export type FilesClientLike = Pick<GameFilesClient, 'start' | 'cancel' | 'forceStop' | 'ownerId' | 'readState' | 'onProgress' | 'moveToFolder' | 'removeBrowserCopy'>
  & Partial<Pick<GameFilesClient, 'onStoragePersisted'>>;

export interface FilesFlowDeps {
  client: () => FilesClientLike;
  /** The browser's native picker; null = it has none (the view then opens its <input type=file>). */
  pick: () => Promise<File[] | null>;
  /** The folder picker (folderPicker.ts); default = the browser's showDirectoryPicker. Test seam. */
  pickFolder?: (o: { onScan(): void }) => Promise<FolderPick>;
  /** How often to re-read state.json while a 'busy' refusal shows (another tab holds the files). */
  busyPollMs?: number;
  /** Whether another tab still holds the files' lock: true/false, or null when the browser cannot say. */
  lockHeld?: () => Promise<boolean | null>;
  /** Whether a bound game folder is usable (default datSource.folderFilesReady); the poll then needs no OPFS files. */
  folderReady?: () => Promise<boolean>;
  /** Test seams of the folder route (files/folderRoute.ts): resolve, check and save a bound folder. */
  route?: FolderRouteDeps;
  /** The window whose showDirectoryPicker "Start download" and "Move to a folder" open (default globalThis). Test seam. */
  win?: unknown;
  /** Test seams of "Move to a folder" (files/moveRoute.ts). */
  move?: MoveRouteDeps;
  /**
   * Called before a job that needs the game files exclusively (Move to a folder, Remove browser copy): when this very tab
   * streams its game files it holds their lock, so it closes its store first (localDats/session.ts). Test seam.
   */
  releaseGameFiles?: () => Promise<boolean>;
  /** Whether this page closed its game files for a job and so needs a reload before it plays (default session.ts). Test seam. */
  needsReload?: () => boolean;
  /** Clock for the stall check (default Date.now). Test seam. */
  now?: () => number;
  /** How long a running download may show no progress before "Restart download" is offered (default 60000). */
  stallMs?: number;
  /** How often the stall check runs (default 1000). */
  stallCheckMs?: number;
  /** How long after Cancel the worker may take to stop before it is terminated (default 5000). */
  cancelGraceMs?: number;
}

/** "Restart download": how long to wait before each retry of a run refused as busy or locked (the last attempt shows its result). */
const RESTART_RETRY_MS = [250, 500, 1000] as const;

/** The route of the running download, kept so "Restart download" can run the same one without a new consent tick. */
type Route = { kind: 'mega'; mirror?: Mirror } | { kind: 'folder'; handle: FolderTargetHandle; mirror?: Mirror } | { kind: 'local'; files: File[] };

const ROLE_ORDER: readonly FileRole[] = ['local', 'cell', 'portal'];

function rowState(f: FileProgress | undefined): FileRowState {
  switch (f?.phase) {
    case 'done': case 'skipped': return 'done';
    case 'downloading': case 'inflating': case 'copying': return 'downloading';
    case 'error': return 'problem';
    default: return 'waiting';
  }
}

/** The design's three rows (Language file, World map, Art and models) from the worker's per-file progress. */
export function rowsFrom(perFile: readonly FileProgress[]): FileRow[] {
  return ROLE_ORDER.map((role) => ({ role, state: rowState(perFile.find((f) => f.role === role)) }));
}

export function downloadingFrom(p: AcquisitionProgress): FilesState {
  const pct = p.bytesTotal > 0 ? Math.min(100, Math.floor((p.bytesDone / p.bytesTotal) * 100)) : 0;
  return {
    kind: 'downloading', source: p.source, pct, bytesDone: p.bytesDone, bytesTotal: p.bytesTotal, etaSeconds: p.etaSeconds, rows: rowsFrom(p.perFile), rateBps: p.rateBps,
    ...(p.mirror ? { mirror: p.mirror } : {}), ...(p.probing ? { probing: true } : {}), ...(p.fellBack ? { fellBack: p.fellBack } : {}),
  };
}

const startingDownload = (source: 'mega' | 'local', mirror?: Mirror): FilesState =>
  ({ kind: 'downloading', source, pct: 0, bytesDone: 0, bytesTotal: 0, etaSeconds: null, rows: rowsFrom([]), ...(mirror ? { mirror } : {}) });

export class FilesFlow {
  private busy = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private waiters: Array<() => void> = [];
  private unsub: (() => void) | null = null;
  /** The reconnect screen's folder: what "Allow access" asks permission for. */
  private reconnect: Extract<FolderScreen, { kind: 'reconnect' }> | null = null;
  /** The folder the last download into a folder stopped on: what "Use these files" binds. */
  private downloadFolder: FolderTargetHandle | null = null;
  // -- the running download: stall check, Cancel escalation, Restart ---------------
  private route: Route | null = null;
  private runActive = false;
  private runWaiters: Array<() => void> = [];
  private stopping = false;
  private restarting = false;
  /** Set when WE terminated the worker: the run's "worker stopped" result is then not an error to show. */
  private forced: 'cancel' | 'restart' | null = null;
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAdvance = 0;
  private lastKey = '';
  private paused = false;
  private retryable = false;
  private retryNeeded = false;
  private restartRetrying = false;
  private restartAbandoned = false;
  private unsubPersist: (() => void) | null = null;
  // -- the download that starts by itself at the first sign-in (signedIn) -----------
  /** The player used a game-files control on this page: the download then never starts by itself. */
  private touched = false;
  /** A sign-in happened while the files were needed and the auto-start has not been decided yet. */
  private signInPending = false;
  /** The auto-start was decided (run or skipped): once per page. */
  private autoDecided = false;
  /** needed()'s folder and version check has finished: until then a bound folder may still turn up. */
  private checked = false;
  /** The version notice shown in the choose state's error line, the one error the auto-start does not stop for. */
  private versionText: string | null = null;

  constructor(private readonly store: Store, private readonly deps: FilesFlowDeps) {}

  private set(files: FilesState): void { this.store.update((s) => ({ ...s, files })); }

  /** Resolves when the files are ready (now, when they already are). */
  whenReady(): Promise<void> {
    if (this.store.get().files.kind === 'ready') return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private becomeReady(persistWarning: boolean): void {
    this.stopPoll();
    this.set({ kind: 'ready', persistWarning });
    for (const w of this.waiters.splice(0)) w();
    void this.checkMoveOffer();
  }

  // -- "Move to a folder" (front door only; files/moveRoute.ts) ----------------

  private setMove(move: MoveView | undefined): void {
    const f = this.store.get().files;
    if (f.kind !== 'ready') return;
    const { move: _old, ...rest } = f;
    this.set(move ? { ...rest, move } : rest);
  }

  /** On the ready card: offer the move when this browser holds the files and no usable folder is bound. */
  private async checkMoveOffer(): Promise<void> {
    const offered = await moveOffered(this.deps.client(), this.deps.win ?? globalThis, this.deps.move);
    const f = this.store.get().files;
    if (offered && f.kind === 'ready' && !f.move) this.setMove({ phase: 'offer' });
  }

  /**
   * "Move to a folder": the directory picker opens FIRST, inside the click (nothing is awaited before it); a cancelled
   * picker changes nothing. Then the move (moveRoute.startMove), its progress, and its outcome.
   */
  async moveToFolder(): Promise<void> {
    const f = this.store.get().files;
    if (this.busy || f.kind !== 'ready' || f.move?.phase !== 'offer') return;
    const picking = pickMoveFolder(this.deps.win ?? globalThis);
    if (!picking) return;
    this.busy = true;
    let p;
    try { p = await picking; } finally { this.busy = false; }
    if (p.kind === 'cancelled') return;
    if (p.kind === 'failed') { this.setMove({ phase: 'offer', error: p.text }); return; }
    await this.runMove(p.handle);
  }

  /** After a job that ran with this tab's game files closed: the line telling the player to reload before playing. */
  private reloadLine(): string {
    return (this.deps.needsReload ?? localFilesNeedReload)() ? ` ${RELOAD_AFTER_FILES_JOB_TEXT}` : '';
  }

  private async runMove(handle: FolderTargetHandle): Promise<void> {
    this.busy = true;
    const client = this.deps.client();
    try {
      await (this.deps.releaseGameFiles ?? releaseLocalFilesForJob)().catch(() => false);
      const out = await startMove(client, handle, {
        deps: this.deps.move,
        onStarting: () => {
          this.setMove({ phase: 'moving', line: moveProgressLine({ bytesDone: 0, bytesTotal: 0 }) });
          this.unsub = client.onProgress((pr) => {
            const f = this.store.get().files;
            if (pr.source === 'move' && f.kind === 'ready' && f.move?.phase === 'moving') this.setMove({ ...f.move, line: moveProgressLine(pr) });
          });
        },
      });
      const reload = this.reloadLine();
      if (out.kind === 'moved') this.setMove({ phase: 'moved', text: out.text + reload, folderName: out.folderName });
      else if (out.kind === 'cancelled') this.setMove(reload ? { phase: 'offer', error: reload.trim() } : { phase: 'offer' });
      else this.setMove({ phase: 'offer', error: out.text + reload });
    } finally { this.unsub?.(); this.unsub = null; this.busy = false; }
  }

  /**
   * "Cancel move": the running move, or the check before a removal, stops (moveRoute.cancelMove); its result then
   * brings back the Move button (a move) or Remove browser copy (a check).
   */
  async cancelMove(): Promise<void> {
    const f = this.store.get().files;
    if (f.kind !== 'ready' || (f.move?.phase !== 'moving' && f.move?.phase !== 'verifying') || f.move.cancelling) return;
    this.setMove({ ...f.move, cancelling: true });
    await cancelMove(this.deps.client());
  }

  /** "Remove browser copy", after a move: deletes the browser's own copy only when the folder vouches for it. */
  async removeBrowserCopy(): Promise<void> {
    const f = this.store.get().files;
    if (this.busy || f.kind !== 'ready' || f.move?.phase !== 'moved') return;
    const moved = f.move;
    this.busy = true;
    const client = this.deps.client();
    this.setMove({ phase: 'verifying', line: removeCheckingLine({ bytesDone: 0, bytesTotal: 0 }), text: moved.text, folderName: moved.folderName });
    this.unsub = client.onProgress((pr) => {
      const now = this.store.get().files;
      if (pr.status === 'verifying' && now.kind === 'ready' && now.move?.phase === 'verifying') this.setMove({ ...now.move, line: removeCheckingLine(pr) });
    });
    try {
      await (this.deps.releaseGameFiles ?? releaseLocalFilesForJob)().catch(() => false);
      const out = await removeCopy(client, moved.folderName)
        .catch((e: unknown) => ({ kind: 'kept' as const, text: (e as Error)?.message ?? String(e) }));
      const back = { phase: 'moved' as const, text: moved.text, folderName: moved.folderName };
      const reload = this.reloadLine();
      this.setMove(out.kind === 'removed' ? { phase: 'removed', text: out.text + reload } : out.kind === 'cancelled' ? (reload ? { ...back, error: reload.trim() } : back) : { ...back, error: out.text + reload });
    } finally { this.unsub?.(); this.unsub = null; this.busy = false; }
  }

  /**
   * The boot gate found the files not ready: show the choices, and when a game folder is bound but not in use,
   * the reconnect or problem notice above them (folderRoute.detectFolderScreen).
   */
  needed(): void {
    if (this.store.get().files.kind === 'ready') this.reset();
    this.checked = false;
    void this.checkBoundFolder().catch(() => undefined).then(() => { this.checked = true; return this.maybeAutoStart(); });
  }

  /**
   * The player signed in (frontDoor.ts, on the session's first appearance). The first sign-in of the page starts the
   * browser download by itself when the files are needed, the consent box is ticked and the player has chosen nothing
   * else: no files control used, no bound folder notice, no error but the version notice (owner, 2026-12-12). It is the
   * browser download because that is the one route needing no click (a folder download opens the directory picker,
   * which the browser allows only inside a click).
   */
  signedIn(): void {
    if (this.autoDecided) return;
    this.signInPending = true;
    void Promise.resolve().then(() => this.maybeAutoStart()); // never inside the store update that reported the sign-in
  }

  private async maybeAutoStart(): Promise<void> {
    if (!this.signInPending || !this.checked || this.autoDecided) return;
    if (!this.store.get().session) { this.signInPending = false; return; } // signed out again before the check ended
    this.autoDecided = true;
    this.signInPending = false;
    const f = this.store.get().files;
    if (this.touched || this.busy || f.kind !== 'choose' || !f.consent || f.folder || f.download || f.scanning || f.archiveOffer) return;
    if (f.error && f.error !== this.versionText) return;
    await this.runDownload();
  }

  private async checkBoundFolder(): Promise<void> {
    const screen = await detectFolderScreen(this.deps.route).catch(() => null);
    if (this.busy) return;
    if (screen) { this.applyScreen(screen); return; }
    await this.showVersionNotice();
  }

  /**
   * No folder notice applies: when this browser's own copy was refused for its DAT version (storedVersion.ts, saved by
   * the worker's read-state), say so in the choose state's error line, so the player knows why the files are asked for
   * again. Only a version verdict is shown, never another error left in state.json.
   */
  private async showVersionNotice(): Promise<void> {
    const text = versionNotice(await this.deps.client().readState().catch(() => null));
    if (!text || this.busy) return;
    const f = this.store.get().files;
    if (f.kind === 'choose' && !f.error) { this.versionText = text; this.set({ ...f, error: text }); }
  }

  private applyScreen(screen: FolderScreen): void {
    if (screen.kind === 'ready') { this.reconnect = null; this.becomeReady(false); return; }
    const f = this.store.get().files;
    if (f.kind !== 'choose') return;
    this.reconnect = screen.kind === 'reconnect' ? screen : null;
    this.set({ ...f, scanning: false, folder: screen.kind === 'reconnect' ? { phase: 'reconnect', folderName: screen.folderName } : { phase: 'problem', folderName: screen.folderName, text: screen.text } });
  }

  /**
   * "Allow access" on the reconnect notice. Called straight from the click: the permission request is the first
   * thing it does (a user gesture is needed), then the folder is checked again.
   */
  allowAccess(): void {
    this.touched = true;
    const screen = this.reconnect;
    if (!screen || this.busy) return;
    const asked = requestFolderAccess(screen, this.deps.route);
    const f = this.store.get().files;
    if (f.kind === 'choose') this.set({ ...f, folder: { phase: 'reconnect', folderName: screen.folderName, busy: true } });
    void asked.then((next) => this.applyScreen(next), () => undefined);
  }

  /** The boot gate found the files ready before any screen: show the ready card. */
  markReady(): void { this.becomeReady(false); }

  setConsent(consent: boolean): void {
    this.touched = true;
    const f = this.store.get().files;
    if (f.kind === 'choose') this.set({ ...f, consent });
  }

  /** Back to the choice (design: "Use different files"; consent goes back to its default). */
  reset(): void {
    if (this.busy) return;
    this.stopPoll();
    this.set({ kind: 'choose', consent: CONSENT_DEFAULT, error: null });
  }

  /** Whether "Start download" saves into a folder the player picks (the browser has a directory picker). */
  savesToFolder(): boolean { return canRememberFolder(this.deps.win ?? globalThis); }

  private canDownload(): boolean {
    const f = this.store.get().files;
    return !this.busy && f.kind === 'choose' && f.consent;
  }

  /**
   * "Start download" (also "Choose a different folder" after a folder refusal): needs the consent box. Where the browser
   * has a directory picker it opens FIRST, inside the click (nothing is awaited before it), and the download goes into
   * the chosen folder; elsewhere this is the browser download. The picker being cancelled changes nothing.
   * `mirror` 'archive' ("Try archive.org" after a mega fault) reads from archive.org only; absent, mega first with the
   * worker's own fallback.
   */
  async startDownload(mirror?: Mirror): Promise<void> {
    this.touched = true;
    if (!this.canDownload()) return;
    const picking = pickDownloadFolder(this.deps.win ?? globalThis);
    if (!picking) { await this.runDownload(mirror); return; }
    this.busy = true;
    const p = await picking;
    this.busy = false;
    if (p.kind === 'cancelled') return;
    const f = this.store.get().files;
    if (p.kind === 'failed') { if (f.kind === 'choose') this.set({ kind: 'choose', consent: f.consent, error: p.text, ...(f.folder ? { folder: f.folder } : {}) }); return; }
    await this.runFolderDownload(p.handle, mirror);
  }

  /** "Download into this browser instead": the browser download, as before folders. Needs the consent box. */
  async startBrowserDownload(mirror?: Mirror): Promise<void> {
    this.touched = true;
    if (this.canDownload()) await this.runDownload(mirror);
  }

  /** The ONLY place a mega start into the browser is sent. */
  private async runDownload(mirror?: Mirror): Promise<void> {
    this.busy = true;
    this.beginRun({ kind: 'mega', ...(mirror ? { mirror } : {}) });
    this.stopPoll();
    this.set(startingDownload('mega', mirror));
    const client = this.deps.client();
    this.unsub = client.onProgress((p) => this.progress(p));
    try {
      const r = await client.start({ source: 'mega', consent: true, ...(mirror ? { mirror } : {}) });
      this.finish(r, r.status === 'cancelled' ? null : r.error ?? null);
    } finally { this.unsub?.(); this.unsub = null; this.busy = false; this.endRun(); }
  }

  /** The download into the folder the player picked (folderRoute.startFolderDownload). A folder refusal keeps the consent. */
  private async runFolderDownload(handle: FolderTargetHandle, mirror?: Mirror): Promise<void> {
    this.busy = true;
    this.beginRun({ kind: 'folder', handle, ...(mirror ? { mirror } : {}) });
    this.stopPoll();
    const client = this.deps.client();
    try {
      const out = await startFolderDownload(client, handle, {
        deps: this.deps.route,
        ...(mirror ? { mirror } : {}),
        onStarting: () => {
          this.set(startingDownload('mega', mirror));
          this.unsub = client.onProgress((p) => this.progress(p));
        },
      });
      if (out.kind === 'result') { this.finish(out.result, out.result.status === 'cancelled' ? null : out.result.error ?? null); return; }
      this.downloadFolder = handle;
      const f = this.store.get().files;
      this.set({
        kind: 'choose', consent: true, error: out.notice.text, download: { folderName: out.notice.folderName, useFiles: out.notice.useFiles },
        ...(f.kind === 'choose' && f.folder ? { folder: f.folder } : {}),
      });
    } finally { this.unsub?.(); this.unsub = null; this.busy = false; this.endRun(); }
  }

  /**
   * "Use these files": the folder chosen for the download already has game files, so read them in place through the
   * install route (folderRoute.useFolderFiles: quickCheck, then an 'install' binding). Nothing is downloaded.
   */
  async useDownloadFolderFiles(): Promise<void> {
    this.touched = true;
    const handle = this.downloadFolder;
    const f = this.store.get().files;
    if (!handle || this.busy || f.kind !== 'choose' || !f.download?.useFiles) return;
    this.busy = true;
    try {
      const outcome = await useFolderFiles(handle, this.deps.route);
      if (outcome.kind === 'bound') { this.downloadFolder = null; this.reconnect = null; this.becomeReady(false); return; }
      const now = this.store.get().files;
      this.set({ kind: 'choose', consent: now.kind === 'choose' ? now.consent : CONSENT_DEFAULT, error: null, folder: { phase: 'problem', folderName: outcome.folderName, text: outcome.text } });
    } finally { this.busy = false; }
  }

  /** "Choose files": the native picker, or `fallback` (open the page's file input) when the browser has none. */
  async chooseFiles(fallback: () => void): Promise<void> {
    this.touched = true;
    if (this.busy) return;
    const files = await this.deps.pick().catch(() => null);
    if (files === null) fallback(); // no native picker
    else if (files.length) await this.startLocal(files); // [] = the player cancelled the picker
  }

  /**
   * "Choose folder": the native directory picker, or `fallback` (open the page's folder input) when there is none.
   * The folder is read where it is (folderRoute.bindPickedFolder), not copied; "Copy files" is the copy route.
   */
  async chooseFolder(fallback: () => void): Promise<void> {
    this.touched = true;
    if (this.busy) return;
    const onScan = (): void => { const f = this.store.get().files; if (f.kind === 'choose') this.set({ ...f, error: null, scanning: true }); };
    const r = await (this.deps.pickFolder ?? ((o) => pickGameFolder(globalThis, o)))({ onScan }).catch((): FolderPick => ({ kind: 'failed' }));
    if (r.kind === 'unsupported') fallback();
    else await this.folderPicked(r);
  }

  /** The folder input's file list (the fallback for browsers without a directory picker): read for this session only. */
  async folderListed(list: readonly File[]): Promise<void> {
    this.touched = true;
    if (this.busy) return;
    await this.folderPicked(pickFromFolderList(list));
  }

  private async folderPicked(r: FolderPick): Promise<void> {
    if (r.kind === 'files') { await this.bind(r); return; }
    const f = this.store.get().files;
    if (f.kind !== 'choose') return;
    const error = r.kind === 'missing' ? (r.truncated ? TODO_COPY.folderTooBig : fill(TODO_COPY.folderMissing, { names: r.missing.join(', ') }))
      : r.kind === 'duplicate' ? fill(TODO_COPY.folderDuplicate, { name: r.name, folders: r.folders.join(', ') })
        : r.kind === 'empty' ? TODO_COPY.folderEmpty
          : r.kind === 'failed' ? TODO_COPY.folderFailed : f.error; // cancelled: nothing changes
    this.set({ kind: 'choose', consent: f.consent, error, ...(f.folder ? { folder: f.folder } : {}) });
  }

  private async bind(r: Extract<FolderPick, { kind: 'files' }>): Promise<void> {
    this.busy = true;
    try {
      const outcome = await bindPickedFolder(r, this.deps.route);
      if (outcome.kind === 'bound') { this.reconnect = null; this.becomeReady(false); return; }
      const f = this.store.get().files;
      this.reconnect = null;
      this.set({ kind: 'choose', consent: f.kind === 'choose' ? f.consent : CONSENT_DEFAULT, error: null, folder: { phase: 'problem', folderName: outcome.folderName, text: outcome.text } });
    } finally { this.busy = false; }
  }

  async startLocal(files: File[]): Promise<void> {
    this.touched = true;
    if (this.busy || this.store.get().files.kind === 'downloading') return;
    await this.runLocal(files);
  }

  private async runLocal(files: File[]): Promise<void> {
    this.busy = true;
    this.beginRun({ kind: 'local', files });
    this.stopPoll();
    this.set(startingDownload('local'));
    const client = this.deps.client();
    this.unsub = client.onProgress((p) => this.progress(p));
    try {
      const r: LocalImportResult = await client.start({ source: 'local', files });
      const perFile = (r.files ?? []).filter((x) => x.error).map((x) => x.error as string);
      this.finish(r, r.ok ? null : perFile.join(' ') || r.error || null);
    } finally { this.unsub?.(); this.unsub = null; this.busy = false; this.endRun(); }
  }

  /**
   * "Cancel download": stops the job; the pending start() then resolves as cancelled and the choice returns. The screen
   * never depends on the worker answering: when the run has not ended within cancelGraceMs, the worker is terminated
   * (GameFilesClient.forceStop; progress is kept) and the choice returns all the same.
   */
  async cancel(): Promise<void> {
    this.touched = true;
    const f = this.store.get().files;
    if (f.kind !== 'downloading' || this.stopping || this.restarting) return;
    this.restartAbandoned = true; // a restart loop in progress must not start another attempt
    if (this.restartRetrying) { // between restart attempts: no run to stop
      this.set({ kind: 'choose', consent: CONSENT_DEFAULT, error: null });
      return;
    }
    this.stopping = true;
    this.set({ ...f, stopping: true });
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      if (!this.runActive) return;
      this.forced = 'cancel';
      this.deps.client().forceStop();
    }, this.deps.cancelGraceMs ?? 5000);
    await this.deps.client().cancel();
  }

  /**
   * "Restart download" (offered while stalled): terminates the worker, waits for the run to unwind, then runs the same
   * route again without a new consent tick. It resumes from the kept progress.
   */
  async restartDownload(): Promise<void> {
    this.touched = true;
    const f = this.store.get().files;
    if (f.kind !== 'downloading' || !f.stalled) return;
    await this.rerun(null);
  }

  /**
   * "Download from archive.org instead" / "Download from mega.nz instead" (offered while a download runs): the same
   * stop-and-start as "Restart download", without the stall, on the other mirror and with the consent already given.
   * Everything either mirror finished stays (the next run picks it up), so only the unfinished part moves.
   */
  async switchMirror(): Promise<void> {
    this.touched = true;
    const f = this.store.get().files;
    const route = this.route;
    if (f.kind !== 'downloading' || f.source !== 'mega' || !route || route.kind === 'local') return;
    await this.rerun((f.mirror ?? route.mirror ?? 'mega') === 'archive' ? 'mega' : 'archive');
  }

  /** Stop the worker, wait for the run to unwind, and run the same route again (on `mirror` when given); resumes from the kept progress. */
  private async rerun(mirror: Mirror | null): Promise<void> {
    const f = this.store.get().files;
    const current = this.route;
    if (f.kind !== 'downloading' || this.stopping || this.restarting || !current || !this.runActive) return;
    const route: Route = mirror && current.kind !== 'local' ? { ...current, mirror } : current;
    this.restarting = true;
    this.forced = 'restart';
    this.set({ ...f, stopping: true });
    const unwound = new Promise<void>((resolve) => this.runWaiters.push(resolve));
    this.deps.client().forceStop();
    await unwound;
    this.restarting = false;
    this.forced = null;
    if (this.store.get().files.kind === 'ready') return;
    // The dead worker's Web Lock or OPFS handle may not be released yet: a busy or locked-file refusal of the new run is
    // retried a few times before the player sees it.
    this.restartAbandoned = false;
    for (let attempt = 0; ; attempt++) {
      if (this.restartAbandoned) return;
      this.retryable = attempt < RESTART_RETRY_MS.length;
      this.retryNeeded = false;
      if (route.kind === 'mega') await this.runDownload(route.mirror);
      else if (route.kind === 'folder') await this.runFolderDownload(route.handle, route.mirror);
      else await this.runLocal(route.files);
      this.retryable = false;
      if (!this.retryNeeded || this.restartAbandoned) return;
      this.restartRetrying = true;
      await new Promise<void>((resolve) => setTimeout(resolve, RESTART_RETRY_MS[attempt]));
      this.restartRetrying = false;
      if (this.restartAbandoned) return;
    }
  }

  private beginRun(route: Route): void {
    this.route = route;
    this.runActive = true;
    this.stopping = false;
    this.forced = null;
    this.paused = false;
    this.lastKey = '';
    this.lastAdvance = this.clock();
    this.clearRunTimers();
    this.stallTimer = setInterval(() => this.checkStall(), this.deps.stallCheckMs ?? 1000);
  }

  private endRun(): void {
    this.runActive = false;
    this.stopping = false;
    this.clearRunTimers();
    for (const w of this.runWaiters.splice(0)) w();
  }

  private clearRunTimers(): void {
    if (this.stallTimer !== null) { clearInterval(this.stallTimer); this.stallTimer = null; }
    if (this.graceTimer !== null) { clearTimeout(this.graceTimer); this.graceTimer = null; }
  }

  private clock(): number { return (this.deps.now ?? Date.now)(); }

  /** A progress event of the running download: what advanced (bytes, or file bytes written; a drop is a retry) clears the stall. */
  private progress(p: AcquisitionProgress): void {
    const prev = this.store.get().files;
    if (prev.kind !== 'downloading') return;
    // The archive.org stream re-reads what is already on disk before it finds new bytes, so for it the bytes received count as progress too.
    const key = `${p.bytesDone}/${p.perFile.reduce((n, f) => n + f.written, 0)}${p.mirror === 'archive' ? `/${p.networkBytes}` : ''}`;
    const resumed = this.paused && p.status !== 'paused';
    this.paused = p.status === 'paused';
    const advanced = key !== this.lastKey || resumed;
    if (advanced) { this.lastKey = key; this.lastAdvance = this.clock(); }
    const next = downloadingFrom(p);
    if (next.kind !== 'downloading') return;
    if (this.stopping || this.restarting) next.stopping = true;
    if (!advanced && prev.stalled && !this.paused) { next.stalled = true; if (prev.idleSeconds !== undefined) next.idleSeconds = prev.idleSeconds; }
    this.set(next);
  }

  private checkStall(): void {
    const f = this.store.get().files;
    if (f.kind !== 'downloading' || this.paused || this.stopping || this.restarting) return;
    const idleMs = this.clock() - this.lastAdvance;
    if (idleMs < (this.deps.stallMs ?? 60000)) return;
    const idleSeconds = Math.floor(idleMs / 1000);
    if (f.stalled && f.idleSeconds === idleSeconds) return;
    this.set({ ...f, stalled: true, idleSeconds });
  }

  private finish(r: AcquisitionResult, error: string | null): void {
    if (r.ok) {
      const warn = r.state?.storagePersisted === false;
      this.becomeReady(warn);
      if (!warn) this.watchLatePersist();
      return;
    }
    if (this.forced === 'restart') return; // the run is started again at once
    if (this.stopping && (r.busy || r.errorCode === 'storage-locked')) { this.set({ kind: 'choose', consent: CONSENT_DEFAULT, error: null }); return; } // Cancel pressed meanwhile
    if (this.retryable && !this.stopping && (r.busy || r.errorCode === 'storage-locked')) { this.retryNeeded = true; return; }
    if (this.forced === 'cancel') { this.set({ kind: 'choose', consent: CONSENT_DEFAULT, error: null }); return; } // the player asked to stop
    // Mega stopped working and nothing moved to archive.org (autoSwitch off, say): offer it by hand.
    const offer = r.mirrorFault === true && r.mirror !== 'archive';
    this.set({ kind: 'choose', consent: CONSENT_DEFAULT, error: r.status === 'cancelled' ? null : error ?? TODO_COPY.filesFailed, ...(offer ? { archiveOffer: true } : {}) });
    if (r.busy) this.startPoll();
  }

  /**
   * The browser's answer to the persistent-storage request may come after the files are ready (Firefox waits for the
   * player; the download does not): a refusal then still puts the warning on the ready card.
   */
  private watchLatePersist(): void {
    this.unsubPersist?.();
    this.unsubPersist = this.deps.client().onStoragePersisted?.((persisted) => {
      if (persisted !== false) return;
      const f = this.store.get().files;
      if (f.kind === 'ready' && !f.persistWarning) this.set({ ...f, persistWarning: true });
    }) ?? null;
  }

  private stopPoll(): void { if (this.pollTimer !== null) { clearInterval(this.pollTimer); this.pollTimer = null; } }

  /** Another tab holds the files: keep re-reading state.json (and the bound folder, if any) and carry on when it turns ready. */
  private startPoll(): void {
    if (this.pollTimer !== null) return;
    const lockHeld = this.deps.lockHeld ?? defaultLockHeld;
    const folderReady = this.deps.folderReady ?? (() => folderFilesReady());
    this.pollTimer = setInterval(() => {
      void Promise.all([this.deps.client().readState(), folderReady().catch(() => false)]).then(([state, folder]) => {
        if (this.busy || this.pollTimer === null) return;
        if (folder) { this.becomeReady(false); return; }
        if (bootReadiness(state).ready) { this.becomeReady(state?.storagePersisted === false); return; }
        // Not ready and nothing holds the files any more: the other job ended. Stop waiting and drop the message.
        void lockHeld().then((held) => {
          if (held === false && !this.busy && this.pollTimer !== null) {
            this.stopPoll();
            const f = this.store.get().files;
            if (f.kind === 'choose') this.set({ ...f, error: null });
          }
        });
      }, () => { /* try again next tick */ });
    }, this.deps.busyPollMs ?? 3000);
  }

  dispose(): void { this.unsubPersist?.(); this.unsubPersist = null; this.restartAbandoned = true; this.stopPoll(); this.clearRunTimers(); this.unsub?.(); this.unsub = null; }
}

async function defaultLockHeld(): Promise<boolean | null> {
  try {
    const q = await (navigator as { locks?: { query(): Promise<{ held?: Array<{ name?: string }> }> } }).locks?.query();
    return q ? !!q.held?.some((l) => l.name === DATS_LOCK_NAME) : null;
  } catch { return null; }
}
