/**
 * DreamWeave front door: the real wiring (GameFilesClient, the headless list session, the stored account) and the
 * public surface. bootEntry.ts mounts it in the DreamWeave edition in place of the first-run screen.
 */
import { sharedGuideSource } from '../guides/guideList.js';
import { loadClipSet } from '../guides/clipSet.js';
import type { ClipSet } from '../guides/contract.js';
import { edition } from '../edition.js';
import { GameFilesClient, pickGameFiles } from '../files/GameFilesClient.js';
import { forgetSignedInAccount, getAccount, saveSignedInAccount } from '../onboarding/accountStore.js';
import { fetchCatalog } from '../onboarding/catalog.js';
import { createCharacterPreview, createLocalPortal, createLookPreview } from './preview/index.js';
import { createForSession, type CreateCredentials, type CreateResult } from './creator/create.js';
import type { Creator } from '../onboarding/creatorState.js';
import { DoorSession } from './doorSession.js';
import { createFrontDoor, type FrontDoor, type FrontDoorDeps } from './frontDoor.js';
import { offerBrowserCredential } from './accountFlow.js';
import type { FilesClientLike } from './filesFlow.js';
import { frontDoorHandoff } from './handoff.js';
import { statusUrl } from './serverStatus.js';
import { exposeDebugGlobal } from '../../utils/debugGlobals.js';

export { createFrontDoor, FRONT_DOOR_Z } from './frontDoor.js';
export type { FrontDoor, FrontDoorDeps, ViewContext, ViewFactory, ViewHandle } from './frontDoor.js';
export { createCreatorView } from './creator/creatorView.js';
export { createSelectView } from './select/index.js';
export type { FrontDoorState, ViewId, Session, FilesState, AccountForm, AccountResult, CharacterSlot, PlayState } from './state.js';

export interface MountOptions {
  bridgeUrl: string;
  /** The files client (the boot gate's, or a new one). */
  client?: () => FilesClientLike;
  doc?: Document;
  /**
   * The creator's catalog URL (runtime config `chargenCatalogUrl`). Absent = the front door has no creator.
   */
  catalogUrl?: string | null;
  /**
   * Where the hosted character-creation set is served (runtime config `chargenSetUrl`, the `.../chargen/v1/`
   * directory). Absent = same origin, `/chargen/v1/`.
   */
  chargenSetUrl?: string | null;
  /**
   * The hand-off seam: Play on the select screen calls this once with the chosen slot and the signed-in session, as
   * soon as the game files are ready. The door does not enter the world; the caller does.
   */
  onPlay?: FrontDoorDeps['onPlay'];
  /** Test seams; the defaults are the real ones. */
  overrides?: Partial<Pick<FrontDoorDeps, 'files' | 'prefill' | 'creator' | 'selectPreview' | 'selection' | 'serverStatus' | 'clock' | 'guides'>> & {
    /** Any of the account flow's services; one left out is the real one (a `list` given here replaces the door session's sign-in, and its re-list with it). */
    account?: Partial<FrontDoorDeps['account']>;
    /** The door's one ACE session. Default: a new DoorSession, which builds its connection lazily, on the first sign-in. */
    doorSession?: DoorSession;
  };
}

/** The preview kit's `baseUrl` (where `chargen/v1/` lives) from the runtime config's `chargenSetUrl`; same origin when absent. */
export function chargenBaseUrl(setUrl: string | null | undefined): string {
  const m = typeof setUrl === 'string' ? /^(.*\/)chargen\/v1\/?$/.exec(setUrl) : null;
  return m ? m[1] : '/';
}

/**
 * Wrap the select doll's factory so the hand-off's perf marks can read the doll's draw count (handoff.ts HandoffMarks; perf only,
 * the doll is returned unchanged). `handoff` is a seam for the test.
 */
export function withDollProbe<D extends { debug: { frames(): number } }>(make: (canvas: HTMLCanvasElement) => D, handoff: Pick<typeof frontDoorHandoff, 'setDollProbe'> = frontDoorHandoff): (canvas: HTMLCanvasElement) => D {
  return (canvas) => {
    const doll = make(canvas);
    handoff.setDollProbe(() => doll.debug.frames());
    return doll;
  };
}

/** The creator's Create on the door's one session: createForSession with its session runner swapped for DoorSession.create. */
export function createOnDoorSession(doorSession: Pick<DoorSession, 'create'>, deps: { server: string; bridgeUrl: string }): (c: Creator, who: CreateCredentials) => Promise<CreateResult> {
  return (c, who) => createForSession(c, who, { server: deps.server, bridgeUrl: deps.bridgeUrl, run: (opts) => doorSession.create(opts) });
}

/** Mount the front door over the page and return its API. */
export function mountFrontDoor(o: MountOptions): FrontDoor {
  const server = edition();
  // Perf marks for tools/perf-login-hitch.ts --door (debug pages only). A global of its own: window.__ac is replaced after login.
  exposeDebugGlobal('__dwFrontDoor', { get marks() { return frontDoorHandoff.marks; } });
  let own: GameFilesClient | null = null;
  // Chrome saves a login when the form the player filled goes away around a same-document navigation. The URL change
  // is ours alone: nothing reads location.hash, and main.ts's replaceState calls pass the whole href through.
  const win = (): Window | null => (o.doc ?? document).defaultView;
  let marked = false;
  const noteSignedIn = (): void => {
    const w = win();
    if (!w || marked) return;
    w.history.pushState(w.history.state, '', w.location.pathname + w.location.search + '#play');
    marked = true;
  };
  const noteSignedOut = (): void => {
    const w = win();
    if (!w || !marked) return;
    marked = false;
    w.history.replaceState(w.history.state, '', w.location.pathname + w.location.search);
  };
  const client = o.client ?? ((): FilesClientLike => (own ??= new GameFilesClient()));
  // Sign-in, create and re-list share ONE session (and so one connection object, built on the first sign-in); the engine
  // adopts it on Play. Built here, so only a mounted door ever has one.
  const doorSession = o.overrides?.doorSession ?? new DoorSession();
  // Guides & news: the list from the website (the catalog's host), the clip set from this origin, each asked once a page.
  let clipSet: Promise<ClipSet | null> | null = null;
  const guides = o.overrides && 'guides' in o.overrides ? o.overrides.guides : {
    source: sharedGuideSource(o.catalogUrl ?? null),
    clips: () => (clipSet ??= loadClipSet((url) => fetch(url))),
  };
  const door = createFrontDoor({
    doc: o.doc,
    guides,
    account: { server, bridgeUrl: o.bridgeUrl, list: (opts) => doorSession.signIn(opts), refresh: o.overrides?.account?.list && !o.overrides.account.refresh ? undefined : (opts) => doorSession.refresh(opts), save: saveSignedInAccount, forget: forgetSignedInAccount, getStored: getAccount, offerCredential: (u, p) => offerBrowserCredential(win(), u, p), noteSignedIn, noteSignedOut, ...o.overrides?.account },
    files: { client, pick: () => pickGameFiles(), ...o.overrides?.files },
    creator: o.overrides?.creator ?? (o.catalogUrl ? {
      loadCatalog: () => fetchCatalog(o.catalogUrl!),
      create: createOnDoorSession(doorSession, { server, bridgeUrl: o.bridgeUrl }),
      createPreview: (canvas) => createCharacterPreview(canvas, { baseUrl: chargenBaseUrl(o.chargenSetUrl) }),
    } : undefined),
    // The select screen's doll needs the hosted set: offered whenever the creator is (same runtime config). Only this
    // doll also reads worn gear the set lacks from the player's own portal.dat, once their game files are ready.
    selectPreview: o.overrides?.selectPreview ?? (o.catalogUrl || o.chargenSetUrl ? withDollProbe((canvas) => createLookPreview(canvas, { baseUrl: chargenBaseUrl(o.chargenSetUrl), localPortal: createLocalPortal() })) : undefined),
    selection: o.overrides?.selection,
    // The status pill polls the relay's same-origin /status; no usable bridge URL = no poller. `overrides.serverStatus: null` turns it off.
    serverStatus: o.overrides && 'serverStatus' in o.overrides ? o.overrides.serverStatus : ((u) => (u ? { url: u } : null))(statusUrl(o.bridgeUrl)),
    onPlay: o.onPlay,
    doorSession,
    clock: o.overrides?.clock,
    prefill: o.overrides?.prefill ?? (async () => {
      const r = await getAccount(server);
      return r ? { username: r.username, password: r.password } : null;
    }),
  });
  const base = door.dispose;
  return { ...door, connection: () => doorSession.connection, dispose() { base(); doorSession.dispose(); } };
}
