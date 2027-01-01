/**
 * DreamWeave front door: the shell (responsive DOM page, header, the current view) and its small router/state API.
 *
 * Later steps plug in through these:
 *  - `frontDoor.show('start' | 'character' | 'creator')`: change the view;
 *  - `frontDoor.state()` / `subscribe`: the current account form, `session` (account name + the character slots the
 *    CharacterList returned + the credential, in memory), and `files` (the game-file state);
 *  - `frontDoor.setView(id, factory)`: replace a view;
 *  - `onPlay(slot, session)` in the deps: the hand-off seam. Play on the select screen calls it once, when the game
 *    files are ready (at once, or as soon as they finish). The door does NOT enter the world itself.
 * See README.md in this folder.
 */
import { SELECT_COPY, fmtEta } from './copy.js';
import { FRONT_DOOR_ROOT_ID, ICONS, createHeader, headerShape, h, installKit, type HeaderHandle, type HeaderModel } from './kit.js';
import { createStore, filesPlayable, initialState, type CharacterSlot, type FrontDoorState, type Session, type Store, type ViewId } from './state.js';
import { AccountFlow, type AccountFlowDeps } from './accountFlow.js';
import { FilesFlow, type FilesFlowDeps } from './filesFlow.js';
import { localFilesNeedReload } from '../localDats/session.js';
import { createStartView } from './start.js';
import { createFilesScreen, wrapTabFocus, type FilesScreen } from './filesScreen.js';
import { createSelectView, localSelectionMemory, type LookPreviewLike, type SelectionMemory } from './select/index.js';
import { createCreatorView, type CreatorViewDeps } from './creator/creatorView.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { setFrontDoorActive } from '../return/wiring.js';
import { ACE_RELEASE_MS, type NoticeCause } from './handoff.js';
import type { DoorSessionPort } from './doorSession.js';
import type { DoorConnection } from './doorConnection.js';
import { CREATOR_COPY } from '../onboarding/copy.js';
import { bestLevel, characterCreated, clearAccountLevel, setAccountBestLevel } from '../guides/accountLevel.js';
import { closeGuidesPanel, openGuidesPanel } from '../guides/panel.js';
import type { GuideSource } from '../guides/guideList.js';
import type { ClipSet, SeriesId } from '../guides/contract.js';
import { notify as notifyTips } from '../tips/index.js';
import { browserPollerDeps, createServerStatusPoller, type PollerDeps, type ServerStatus, type ServerStatusPoller } from './serverStatus.js';

/** A door session that has not ended after this long is given up (the queue moves on; the caller gets an error). */
export const SESSION_WATCHDOG_MS = 180_000;

/**
 * A clock whose sleep returns at once and moves its time forward by the wait: the ACE release gate never waits.
 * For dev pages over fake services, and tests that do not test the gate's timing.
 */
export function instantClock(): { now(): number; sleep(ms: number): Promise<void> } {
  let t = 0;
  return { now: () => t, sleep: async (ms) => { t += Math.max(0, ms); } };
}

/** A rendered view: its element, and `update` which patches it from the state (called on every state change). */
export interface ViewHandle {
  el: HTMLElement;
  update(state: Readonly<FrontDoorState>): void;
  dispose?(): void;
}
export interface ViewContext {
  doc: Document;
  state(): Readonly<FrontDoorState>;
  show(view: ViewId): void;
  signOut(): void;
}
export type ViewFactory = (ctx: ViewContext) => ViewHandle;

export interface FrontDoor {
  readonly root: HTMLElement;
  state(): Readonly<FrontDoorState>;
  subscribe(fn: (s: Readonly<FrontDoorState>) => void): () => void;
  show(view: ViewId): void;
  signOut(): void;
  /** Replace the renderer of a view (the view currently showing is rebuilt). */
  setView(id: ViewId, factory: ViewFactory): void;
  /** Resolves once the game files are ready (now, when they already are). */
  whenFilesReady(): Promise<void>;
  /** The boot gate found the files ready before any screen was shown. */
  markFilesReady(): void;
  /** The boot gate re-checked and the files are NOT usable: back to the choice if the card said ready. */
  needFiles(): void;
  /**
   * The hand-off (handoff.ts): the world is up. The door is hidden, its view disposed (the select screen's preview
   * with it) and the old stored-login return no longer suppressed. The session stays in memory for `resume`.
   */
  suspend(): void;
  /**
   * Back from the engine (logout, Exit Game, a failed enter): shown again on the select screen of the same account
   * (Start when signed out), Play unlocked, `notice` as an error banner (null clears the line).
   */
  resume(o: { notice: string | null; engineEnded?: boolean; cause?: NoticeCause }): void;
  /** List the signed-in account again (with summaries), as after the creator. */
  refresh(): Promise<void>;
  /**
   * Resolves when none of the door's sessions (sign-in, re-list, create) is running and the last one ended ACE_RELEASE_MS
   * ago: one ACE session at a time, and never inside ACE's termination window. At once while the door's own session is live.
   */
  idle(): Promise<void>;
  /**
   * The door's one connection (DoorConnection, built on the first sign-in; null before, and with no door session), which the
   * hand-off gives to main.ts: the engine adopts it on Play instead of logging in again.
   */
  connection?(): DoorConnection | null;
  dispose(): void;
}

export interface FrontDoorDeps {
  doc?: Document;
  account: Omit<AccountFlowDeps, 'show'>;
  files: FilesFlowDeps;
  /**
   * The one-screen creator's services (catalog, create, preview). Absent = no creator: an account with no characters
   * lands on the placeholder `character` view, which offers no way to create.
   */
  creator?: Pick<CreatorViewDeps, 'loadCatalog' | 'create' | 'createPreview' | 'random' | 'warn' | 'win'>;
  /** The select screen's paper doll on `canvas` (the preview kit's createLookPreview); absent = no doll. */
  selectPreview?: (canvas: HTMLCanvasElement) => LookPreviewLike | null;
  /** Where the last selected character is remembered per account (default: localStorage, guarded). */
  selection?: SelectionMemory;
  /**
   * The hand-off seam. Play on the select screen calls this ONCE with the chosen slot and the signed-in session
   * (credentials included), when the game files are ready: at once, or as soon as they finish if Play was pressed
   * earlier. The door itself does not enter the world. Absent = Play only marks the screen as handed off.
   */
  onPlay?: (slot: CharacterSlot, session: Readonly<Session>) => void;
  /** Reloads the page (default: `location.reload()`). Play calls it, instead of entering the world, once a files job closed this tab's game files. Test seam. */
  reload?: () => void;
  /**
   * The clock idle() waits on (ACE_RELEASE_MS after the door's last session operation). Default: Date.now and
   * setTimeout. Test seam.
   */
  clock?: { now(): number; sleep(ms: number): Promise<void> };
  /**
   * The per-session watchdog (SESSION_WATCHDOG_MS): `set(fn, ms)` arms it, `clear` disarms it when the session ends.
   * Default: setTimeout / clearTimeout. Test seam.
   */
  watchdog?: { set(fn: () => void, ms: number): unknown; clear(t: unknown): void };
  /** The stored account to prefill the form with (Remember me), or null. Read once at mount. */
  prefill?: () => Promise<{ username: string; password: string } | null>;
  /**
   * The header's server status pill (serverStatus.ts): the relay's status URL and, for tests, the poller's fetch, timers,
   * clock and visibility source (default: the browser's). Absent or null = no poller, and the pill reads "Checking...".
   */
  serverStatus?: (Partial<Omit<PollerDeps, 'onStatus'>> & Pick<PollerDeps, 'url'>) | null;
  /**
   * The door's one ACE session (doorSession.ts). With it, sign-in, create and re-list run on one live connection: the
   * release wait applies only before a FRESH login (never on a live session), idle() resolves at once while the session is
   * live, an end the door did not ask for becomes the select screen's banner, and Play leaves the session up for the engine to
   * adopt. Absent = one throwaway headless session per operation (the onboarding wrappers), every one gated.
   */
  doorSession?: DoorSessionPort;
  /**
   * Guides & news (guides/): the header link and its panel, the video beside a download, and the card or line on the
   * select screen. Absent = none of them.
   */
  guides?: { source: GuideSource; clips(): Promise<ClipSet | null> };
}

/**
 * Above the engine's pre-world screens. The boot loading overlay (#loading-overlay) is ZLayer.DEBUG_OVERLAY (9999)
 * and is opaque and still up while the boot gate waits, so the front door needs the BOOT_NOTICE tier (10000) to be
 * seen at all; no integer tier sits between them, so it shares BOOT_NOTICE's tier. The root is the FIRST child of
 * <body>, so a boot notice shown later on the same tier paints over it (DOM order breaks the tie). The MODAL tiers
 * (8000/8500) sit under the overlay, so they are under the front door too.
 */
export const FRONT_DOOR_Z = ZLayer.BOOT_NOTICE;

export function createFrontDoor(deps: FrontDoorDeps): FrontDoor {
  const doc = deps.doc ?? document;
  installKit(doc);
  // No poller (no usable bridge URL, or turned off): the pill has nothing to say, so it is hidden, never "Checking..." forever.
  const store: Store = createStore({ ...initialState(), server: deps.serverStatus ? 'checking' : 'hidden' });
  const files = new FilesFlow(store, deps.files);
  const show = (view: ViewId): void => { store.update((s) => ({ ...s, view })); };
  /** The lost-connection banner's marker (see noteStatus below); declared first so no early store update can reach it unset. */
  let lossBanner: { text: string; sawDown: boolean } | null = null;
  // -- the door's own headless ACE sessions (sign-in, re-list, create) -------------------------------------------
  // ACE keeps a session for 2 s after its connection ends, and refuses a second login of the account meanwhile ("two
  // accounts logged on"). So every session the door starts is serialized through `gated`: it starts only after the
  // previous one ended AND ACE_RELEASE_MS (handoff.ts) has passed since then, or since the engine's session ended
  // (resume() stamps that). Seen on stage before this: the re-list on the way back from the creator started while
  // the create's session was still closing. idle() (the engine hand-off) waits on the same clock.
  //
  // A session still queued when the player signs out (or the door is disposed) never runs: it would log in with the
  // credentials that just left. `epoch` moves on each sign-out / dispose; a session whose epoch is stale when it
  // reaches the front resolves with `skipped()` at once, and only a session that ran stamps lastSessionEndedAt. A
  // session that never ends is given up after SESSION_WATCHDOG_MS so the queue cannot wedge.
  const clock = deps.clock ?? { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }) };
  const watchdog = deps.watchdog ?? { set: (fn: () => void, ms: number) => setTimeout(fn, ms), clear: (t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>) };
  const doorSession = deps.doorSession ?? null;
  const busy = new Set<Promise<unknown>>();
  let lastSessionEndedAt = Number.NEGATIVE_INFINITY;
  let chain: Promise<unknown> = Promise.resolve();
  let epoch = 0;
  const released = async (): Promise<void> => {
    for (;;) {
      let wait = lastSessionEndedAt + ACE_RELEASE_MS - clock.now();
      if (wait <= 0) return;
      // More than one window to go means the wall clock stepped backwards: count the window from now, never longer.
      if (wait > ACE_RELEASE_MS) { lastSessionEndedAt = clock.now(); wait = ACE_RELEASE_MS; }
      await clock.sleep(wait);
    }
  };
  // `reuse`: the operation runs on the door's live session when there is one (a re-list, a create): no release wait then,
  // because no new ACE session starts. A sign-in is never `reuse`: it is a fresh login.
  const gated = <T>(start: () => Promise<T>, skipped: () => T, reuse = false): Promise<T> => {
    const mine = epoch;
    const run = async (): Promise<T> => {
      if (mine !== epoch) return skipped();
      if (!(reuse && doorSession?.live)) await released();
      if (mine !== epoch) return skipped();
      let timer: unknown = null;
      const expired = new Promise<T>((resolve) => {
        timer = watchdog.set(() => { console.warn('[DreamWeave] a front door session did not end; giving up on it'); resolve(skipped()); }, SESSION_WATCHDOG_MS);
      });
      // Started on a microtask, so a synchronous throw is a rejection and still disarms the watchdog below.
      const session = Promise.resolve().then(start);
      session.then(() => undefined, () => undefined).then(() => { watchdog.clear(timer); });
      // A session still live after the operation is not an ended one: its end is stamped when it ends (onEnd, signOut).
      try { return await Promise.race([session, expired]); } finally { if (!doorSession?.live) lastSessionEndedAt = clock.now(); }
    };
    const p = chain.then(run);
    chain = p.then(() => undefined, () => undefined);
    busy.add(p);
    const done = (): void => { busy.delete(p); };
    p.then(done, done);
    return p;
  };
  const idle = async (): Promise<void> => {
    for (;;) {
      if (busy.size) { await Promise.allSettled([...busy]); continue; }
      if (doorSession?.live) return; // nothing is ending: the door's own session stays up (it is the one the engine adopts)
      await released();
      if (!busy.size) return;
    }
  };
  // The re-list that is queued but not started yet: a second refresh() meanwhile shares it (one pending re-list).
  let pendingRefresh: { p: Promise<void> } | null = null;
  let refreshToken: { p: Promise<void> } | null = null;
  const account = new AccountFlow(store, {
    ...deps.account,
    list: (o) => {
      const tok = refreshToken;
      return gated(() => { if (tok && pendingRefresh === tok) pendingRefresh = null; return deps.account.list(o); }, () => ({ kind: 'unreachable' as const }));
    },
    refresh: async (o) => {
      const tok = refreshToken;
      const outcome = await gated(() => {
        if (tok && pendingRefresh === tok) pendingRefresh = null;
        return deps.account.refresh ? deps.account.refresh(o) : deps.account.list(o);
      }, () => ({ kind: 'unreachable' as const }), true);
      // The session is back (a re-list on it, or a fresh sign-in): an end banner it left is stale now.
      if (outcome.kind === 'listed' && doorSession?.live) clearDoorBanner();
      return outcome;
    },
    show,
    creatorAvailable: !!deps.creator,
  });
  /** Sign out: queued sessions of the account that leaves are dropped (the epoch moves on), and the door's session ends. */
  const signOut = (): void => {
    epoch++; pendingRefresh = null;
    closeGuidesPanel();
    if (doorSession?.signOut()) lastSessionEndedAt = clock.now();
    account.signOut();
    store.update((s) => (s.filesPanel ? { ...s, filesPanel: false } : s));
  };
  // Play: the engine adopts the door's live session (doorConnection.ts), so nothing ends here. Door work still queued is
  // dropped (it would run a re-list or a create on the session beside the engine), a core still running is ended, and the
  // session stays up (`live` too), so idle() resolves at once and the hand-off waits for nothing.
  const yieldForPlay = (): void => {
    epoch++; pendingRefresh = null;
    if (doorSession?.yieldToEngine?.()) lastSessionEndedAt = clock.now(); // a sign-in still under way was closed: the release wait counts from it
  };
  // The post-logoff CharacterList of a session the engine handed back kept: it replaces the characters on the select screen.
  // The list names the characters but not their levels and looks, so one summaries request is queued on the live session (the door's
  // own re-list, spaced like any other): never a login, and Play drops it as it drops any door work (yieldForPlay; deliver does
  // not wait on it for an adoptable session).
  const unsubRelist = doorSession?.onRelist?.((list) => {
    store.update((s) => (s.session ? { ...s, session: { ...s.session, characters: list.characters, slotCount: list.slotCount } } : s));
    // Not gated on the Play state: this runs after the release, while the screen is still marked handed (resume() clears it), and
    // the list only comes while the door owns the session (yieldToEngine stops the wait).
    if (store.get().session) void refresh();
  });
  /** The text the door's session left as the select screen's banner (an end it did not ask for), while it is still showing. */
  let doorBanner: string | null = null;
  const clearDoorBanner = (): void => {
    const text = doorBanner;
    doorBanner = null;
    if (text === null) return;
    if (lossBanner?.text === text) lossBanner = null;
    store.update((s) => (s.session && s.session.notice === text ? { ...s, session: { ...s.session, notice: null, noticeKind: 'info' } } : s));
  };
  // The session ended without the door asking (the server went away, the account was taken elsewhere, the idle cap, pagehide).
  // Nothing logs in again by itself: the banner says what happened, and the next action signs in fresh (after the release wait,
  // counted from this end).
  const unsubEnd = doorSession?.onEnd((end) => {
    lastSessionEndedAt = clock.now();
    const text = end.banner;
    const st = store.get();
    // A kept session (a logoff) that could not be handed back: the select screen shows the characters from before the
    // world, so the account is listed again on a fresh session (after the release wait the gate counts from this end).
    if (end.cause === 'logoff_not_kept' && st.session && st.play?.phase !== 'handed') void refresh();
    if (text === null || !st.session || st.play?.phase === 'handed') return;
    doorBanner = text;
    lossBanner = end.cause === 'connection_lost' ? { text, sawDown: false } : null; // set first: the store's subscriber drops a marker whose text differs
    store.update((s) => (s.session ? { ...s, session: { ...s.session, notice: text, noticeKind: 'error' } } : s));
  });

  const root = doc.createElement('div');
  root.id = FRONT_DOOR_ROOT_ID;
  root.style.zIndex = zLayer(FRONT_DOOR_Z);
  // The page is a form: keys typed into it must not reach the game's document-level hotkeys.
  for (const t of ['keydown', 'keyup', 'keypress'] as const) root.addEventListener(t, (e) => e.stopPropagation());
  // Escape closes the Game files screen (after the stopPropagation above, which only keeps the key from the game).
  root.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.defaultPrevented && store.get().filesPanel) { e.preventDefault(); closeFiles(true); } });
  const page = h(doc, 'div', 'dwfd-page');
  const waves = ICONS.waves(doc);
  const headerSlot = h(doc, 'div');
  const main = h(doc, 'main', 'dwfd-main');
  page.append(waves, headerSlot, main);
  root.append(page);

  const ctx: ViewContext = { doc, state: () => store.get(), show, signOut };
  // -- Play: the hand-off seam ---------------------------------------------------------------------------------
  const handOff = (guid: number): void => {
    const s = store.get();
    const slot = s.session?.characters.find((c) => c.guid === guid && !c.deleted);
    if (!s.session || !slot) { store.update((x) => ({ ...x, play: null })); return; }
    // A files job closed this tab's streaming store (localDats/session.ts): the world would open on it with every cell
    // read refused and no lasting explanation. Reload the page instead (the player signs in again; the files stay put).
    if ((deps.files.needsReload ?? localFilesNeedReload)()) {
      store.update((x) => ({ ...x, play: null }));
      (deps.reload ?? (() => doc.defaultView?.location.reload()))();
      return;
    }
    store.update((x) => ({ ...x, play: { guid, phase: 'handed' } })); // before the callback: a second Play cannot fire it twice
    try {
      if (deps.onPlay) yieldForPlay();
      deps.onPlay?.(slot, store.get().session ?? s.session);
    } catch (e) {
      console.error('[DreamWeave] the play hand-off threw', e);
      store.update((x) => ({ ...x, play: null }));
    }
  };
  const play = (guid: number): void => {
    const s = store.get();
    if (s.play || !s.session || !s.session.characters.some((c) => c.guid === guid && !c.deleted)) return;
    lossBanner = null; // Play ends the marker: no "server is back" line over an enter under way
    if (filesPlayable(s.files)) handOff(guid);
    else store.update((x) => ({ ...x, play: { guid, phase: 'waiting' } }));
  };
  const cancelPlay = (): void => { store.update((x) => (x.play?.phase === 'waiting' ? { ...x, play: null } : x)); };
  const memory = deps.selection ?? localSelectionMemory(doc.defaultView);
  const refresh = (): Promise<void> => {
    if (pendingRefresh) return pendingRefresh.p;
    const tok = {} as { p: Promise<void> };
    refreshToken = tok;
    try { tok.p = account.refresh(); } finally { refreshToken = null; }
    pendingRefresh = tok;
    const clear = (): void => { if (pendingRefresh === tok) pendingRefresh = null; };
    tok.p.then(clear, clear);
    return tok.p;
  };
  let lastView: ViewId = store.get().view;
  let wasSignedIn = !!store.get().session;
  // -- Guides & news ----------------------------------------------------------------------------------------------
  /** The select screen's selected character's level, for the panel's "For your level" row. */
  let selectedLevel: number | null = null;
  const openGuides = (opener: HTMLElement | null, tab?: SeriesId, closed?: () => void): void => {
    if (!deps.guides) return;
    openGuidesPanel(doc, doc.body, {
      level: store.get().view === 'character' ? selectedLevel : null,
      tab, source: deps.guides.source, zIndex: zLayer(FRONT_DOOR_Z), returnFocus: opener,
      // The header may have been rebuilt meanwhile (the files chip): its new link takes the focus.
      onClosed: () => {
        if (opener && !opener.isConnected) root.querySelector<HTMLElement>('[data-role="guides-link"]')?.focus();
        closed?.();
      },
    });
  };
  const guideHeader = deps.guides ? (b: HTMLElement): void => openGuides(b) : undefined;
  const selectGuides = deps.guides ? {
    source: deps.guides.source, clips: deps.guides.clips, openAll: (b: HTMLElement) => openGuides(b),
    openPatches: (b: HTMLElement, closed: () => void) => openGuides(b, 'patches', closed),
  } : undefined;
  const startGuides = deps.guides ? { source: deps.guides.source, clips: deps.guides.clips, openAll: (b: HTMLElement) => openGuides(b) } : undefined;
  const unsubPlay = store.subscribe((s) => {
    // The account's best level, for the game (guides/accountLevel.ts).
    if (!s.session) clearAccountLevel();
    else setAccountBestLevel(bestLevel(s.session.characters, s.session.summaries));
    // The first sign-in of the page may start the game-files download by itself (FilesFlow.signedIn).
    const signedIn = !!s.session;
    if (signedIn && !wasSignedIn) files.signedIn();
    wasSignedIn = signedIn;
    if (lossBanner && s.session?.notice !== lossBanner.text) lossBanner = null; // any other notice (or none) ends the marker
    const was = lastView;
    lastView = s.view;
    // Leaving the select screen drops a Play that is still waiting for the files.
    if (s.play?.phase === 'waiting' && s.view !== 'character') { cancelPlay(); return; }
    if (s.play?.phase === 'waiting' && filesPlayable(s.files)) { handOff(s.play.guid); return; }
    // Back from the creator: list the account again so a new character shows its level and look.
    if (was === 'creator' && s.view === 'character') void refresh();
  });

  const factories: Record<ViewId, ViewFactory> = {
    start: () => createStartView({ doc, account, files, guides: startGuides }),
    character: () => createSelectView({ doc, createPreview: deps.selectPreview, onCreate: deps.creator ? () => show('creator') : undefined, play, cancelPlay, openFiles, memory, guides: selectGuides, onSelectedLevel: (n) => { selectedLevel = n; } }),
    creator: () => deps.creator
      ? createCreatorView({
        ...deps.creator,
        create: (...a) => gated(() => deps.creator!.create(...a), () => ({ kind: 'error' as const, message: CREATOR_COPY.unreachable }), true),
        doc,
        state: () => store.get(),
        // The character exists on the server: ALWAYS list it (even when the player left the screen mid-create) ...
        // Only for the account that made it: a different sign-in since must not receive the character.
        record: ({ name, guid, username }) => {
          characterCreated(guid);
          store.update((s) => (s.session && s.session.username === username && !s.session.characters.some((c) => c.name.toLowerCase() === name.toLowerCase())
            ? { ...s, session: { ...s.session, characters: [...s.session.characters, { guid, name, deleted: false }] } } : s));
        },
        // ... and go back to the select screen only if the creator is still on screen.
        leave: () => show('character'),
        onBack: () => show('character'),
      })
      : createSelectView({ doc, createPreview: deps.selectPreview, play, cancelPlay, openFiles, memory }),
  };
  let handle: ViewHandle | null = null;
  let handleFor: ViewId | null = null;
  let headerKey = '';
  let headerHandle: HeaderHandle | null = null;
  const openFiles = (): void => { store.update((s) => (s.session && !s.filesPanel ? { ...s, filesPanel: true } : s)); };
  /** Close the Game files screen; `refocus` puts the focus back on the header's "Game files" entry. */
  function closeFiles(refocus: boolean): void {
    pendingRefocus = refocus; // the page is inert until the update below re-renders, so focus moves after it
    store.update((s) => (s.filesPanel ? { ...s, filesPanel: false } : s));
    pendingRefocus = false;
  }
  const toggleFiles = (): void => { if (store.get().filesPanel) closeFiles(false); else { openerHint = headerSlot.querySelector<HTMLElement>('[data-role="files-entry"]'); openFiles(); } };
  let screen: FilesScreen | null = null;
  /** The control that had focus when the dialog opened (null: the header's entry); focus returns to it on close. */
  let opener: HTMLElement | null = null;
  let pendingRefocus = false;
  /** Set by the header entry: some browsers do not focus a button on click, so the entry names itself as the opener. */
  let openerHint: HTMLElement | null = null;
  const refocusOpener = (): void => {
    const entry = headerSlot.querySelector<HTMLElement>('[data-role="files-entry"]');
    const target = opener && opener.isConnected ? opener : entry;
    opener = null;
    try {
      target?.focus();
      // The opener may have become unfocusable (hidden, disabled): the header entry takes the focus instead.
      if (target && doc.activeElement !== target) entry?.focus();
    } catch { /* detached */ }
  };
  /**
   * While the modal is open, keys that reach the document (focus fell to the body, e.g. after the panel rebuilt) still
   * close it on Escape and keep Tab inside. Keys from inside the door are handled by the root and dialog listeners.
   */
  const onDocKey = (e: KeyboardEvent): void => {
    if (!screen || root.contains(e.target as Node | null)) return;
    if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); closeFiles(true); return; }
    wrapTabFocus(screen.dialog, e);
  };
  const setDocKeys = (on: boolean): void => {
    doc.removeEventListener('keydown', onDocKey);
    if (on) doc.addEventListener('keydown', onDocKey);
  };

  const headerModel = (s: Readonly<FrontDoorState>): HeaderModel => {
    if (s.view === 'start') return { variant: 'start', status: s.server, onGuides: guideHeader };
    const f = s.files;
    const signedIn = s.session && s.play?.phase !== 'handed' ? { account: s.session.username, onSignOut: signOut } : null;
    return {
      variant: 'app',
      onGuides: guideHeader,
      filesEntry: signedIn ? { open: !!s.filesPanel, onToggle: toggleFiles } : null,
      files: f.kind === 'downloading' ? { kind: 'downloading', pct: f.pct, etaText: f.etaSeconds === null ? null : fmtEta(f.etaSeconds) } : f.kind === 'ready' ? { kind: 'ready' } : { kind: 'idle' },
      // Not while the game is taking over (a sign-in from here would open a second session beside the engine's).
      signedIn,
      status: s.server,
    };
  };

  let suspended = false;
  // The server status poller: runs while the door is up, never while it is suspended (the world is up) or disposed.
  //
  // The lost-connection banner (resume's cause 'connection_lost') is swapped for an info line once the server answers
  // online again. The rule: an offline or unknown answer must arrive while that banner is up, and then an online one. A
  // first online answer after a short blip (the status was online all along, also the value left from before the
  // world) is "the server never went away", and "The server is back" would be wrong. `lossBanner` is the marker: it
  // holds the banner's exact text, and any other notice (a sign-in error, a refusal, an account taken elsewhere)
  // never carries it, so none is swapped. It is dropped when the notice changes, on Play, on suspend and on swap.
  // Nothing here starts a session: the swap is a text change in the store.
  const noteStatus = (server: ServerStatus): void => {
    if (!lossBanner) return;
    if (server === 'offline' || server === 'unknown') { lossBanner.sawDown = true; return; }
    if (server !== 'online' || !lossBanner.sawDown) return;
    const text = lossBanner.text;
    lossBanner = null;
    store.update((s) => (s.session && s.session.notice === text ? { ...s, session: { ...s.session, notice: SELECT_COPY.serverBack, noticeKind: 'info' } } : s));
  };
  const poller: ServerStatusPoller | null = deps.serverStatus
    ? createServerStatusPoller({
      ...browserPollerDeps(doc), ...deps.serverStatus,
      onStatus: (server) => { store.update((s) => (s.server === server ? s : { ...s, server })); noteStatus(server); },
    })
    : null;
  const render = (s: Readonly<FrontDoorState>): void => {
    if (suspended) return;
    root.dataset.view = s.view;
    if (handleFor !== s.view) {
      handle?.dispose?.();
      handle = factories[s.view](ctx);
      handleFor = s.view;
      main.replaceChildren(handle.el);
    }
    handle!.update(s);
    // The Game files screen sits over the current view, which stays mounted (hidden), so Back is exactly where they were.
    const showScreen = !!s.filesPanel && s.view !== 'start' && !!s.session && s.play?.phase !== 'handed';
    const opened = showScreen && !screen;
    if (showScreen && !screen) { opener = openerHint ?? (doc.activeElement && doc.activeElement !== doc.body ? (doc.activeElement as HTMLElement) : null); openerHint = null; screen = createFilesScreen(doc, files, () => closeFiles(true)); setDocKeys(true); }
    // A guide video under the dialog cannot be reached: it pauses.
    if (opened) for (const v of handle!.el.querySelectorAll('video')) v.pause();
    const closed = !showScreen && !!screen;
    if (closed) { screen!.el.remove(); screen = null; setDocKeys(false); }
    // A modal: the page behind it (header and view) stays visible under the dim but is inert (no focus, no clicks).
    if (showScreen) page.setAttribute('inert', ''); else page.removeAttribute('inert');
    if (screen) { screen.update(s); if (screen.el.parentNode !== root) root.append(screen.el); }
    // The panel rebuilds its DOM on a state change (Start download, ready), which drops focus to the body: keep it in the dialog.
    if (screen && (opened || !screen.dialog.contains(doc.activeElement))) { try { screen.dialog.focus(); } catch { /* detached */ } }
    if (closed && pendingRefocus) { pendingRefocus = false; refocusOpener(); }
    const m = headerModel(s);
    const shape = headerShape(m);
    if (shape !== headerKey || !headerHandle) { headerKey = shape; headerHandle = createHeader(doc, m); headerSlot.replaceChildren(headerHandle.el); } else headerHandle.patch(m);
  };
  const unsub = store.subscribe(render);
  try {
    doc.body.prepend(root);
    render(store.get());
    try { doc.getElementById('dwfd-acct')?.focus(); } catch { /* a detached or headless document */ }
    // Mounted: the old stored-login return stays off while the door is up (README: the hand-off step clears it).
    setFrontDoorActive(true);
    poller?.start();
  } catch (e) {
    // A first render that throws must not leave a dead door covering the page or the old auto-login suppressed.
    poller?.stop();
    unsub();
    unsubPlay();
    files.dispose();
    try { (handle as ViewHandle | null)?.dispose?.(); } catch { /* already broken */ }
    root.remove();
    setFrontDoorActive(false);
    throw e;
  }

  // Remember me: prefill from the stored account (only while the form is still empty).
  void deps.prefill?.().then((p) => {
    if (!p) return;
    store.update((s) => (s.account.name === '' && s.account.password === '' ? { ...s, account: { ...s.account, name: p.username, password: p.password, remember: true } } : s));
  }, () => undefined);

  return {
    root,
    state: () => store.get(),
    subscribe: (fn) => store.subscribe(fn),
    show,
    signOut,
    setView(id, factory) {
      factories[id] = factory;
      if (handleFor === id) { handleFor = null; render(store.get()); }
    },
    whenFilesReady: () => files.whenReady(),
    markFilesReady: () => files.markReady(),
    needFiles: () => { files.needed(); },
    suspend() {
      if (suspended) return;
      suspended = true;
      lossBanner = null;
      closeGuidesPanel();
      poller?.stop();
      try { handle?.dispose?.(); } catch (e) { console.error('[DreamWeave] a front door view failed to dispose', e); }
      handle = null;
      handleFor = null;
      screen?.el.remove();
      screen = null;
      setDocKeys(false);
      page.removeAttribute('inert');
      main.replaceChildren();
      root.style.display = 'none';
      setFrontDoorActive(false);
    },
    resume({ notice, engineEnded, cause }) {
      notifyTips({ type: 'worldLeft' }); // tutorial tips: the card and the in-memory queue go; what was seen stays
      // The engine's session just ended (logout, Exit Game, a failed enter): the next door session waits it out too.
      if (engineEnded) lastSessionEndedAt = Math.max(lastSessionEndedAt, clock.now());
      suspended = false;
      root.style.display = '';
      headerKey = '';
      headerHandle = null;
      setFrontDoorActive(true);
      // Marked before the poller starts, so no answer can arrive unmarked (a bare banner or none: no marker).
      lossBanner = cause === 'connection_lost' && notice !== null ? { text: notice, sawDown: false } : null;
      poller?.start();
      // One update, so the view is rebuilt once on the select screen with Play unlocked and the banner set.
      store.update((s) => ({
        ...s,
        play: null,
        filesPanel: false,
        // The pill value left from before the world is stale: "Checking..." until the poller's first answer (set here,
        // not through onStatus, so the banner swap's down/online tracking never sees it).
        server: poller ? 'checking' : s.server,
        view: s.session ? 'character' : 'start',
        session: s.session ? { ...s.session, notice, noticeKind: notice === null ? 'info' : 'error' } : null,
      }));
    },
    refresh,
    idle,
    dispose() { closeGuidesPanel(); poller?.stop(); epoch++; pendingRefresh = null; unsubEnd?.(); unsubRelist?.(); doorSession?.signOut(); setDocKeys(false); unsub(); unsubPlay(); files.dispose(); handle?.dispose?.(); root.remove(); setFrontDoorActive(false); },
  };
}

