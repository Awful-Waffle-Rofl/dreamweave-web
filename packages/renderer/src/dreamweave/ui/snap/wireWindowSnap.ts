/**
 * DreamWeave UI window snapping: the one object main.ts calls. Builds the layout session (request, retry, throttled
 * save), the snap controller and the guide overlay, and ties them to GameUI's snap members. Kept out of main.ts so the
 * wiring can be tested without the app, with a fake gameUI and a fake connection (as dreamweave/pins/wirePins.ts).
 *
 * Lifecycle: the hooks are attached at creation. teardown() ends a session (call it from teardownWorldState and on
 * 'disconnected'): the session's pending retry and held save are cancelled, the controller forgets the layout and
 * the dropped intents, the guides are cleared and gameUI.windowSnap goes back to null. The next session re-attaches the
 * hooks at onPlayerDescription (or onLoginComplete) and asks for its own character's layout.
 */
import type { GameUI } from '../../../ui/GameUI.ts';
import { isDreamWeave } from '../../edition.ts';
import { SnapController, type WindowSnapHooks } from './snapController.ts';
import { createSnapGuides } from './snapGuides.ts';
import { wireUiLayout, type UiLayoutSession } from './uiLayoutSession.ts';

export interface WireWindowSnapDeps {
  gameUI: Pick<GameUI, 'snapWindowRects' | 'applySnapPositions' | 'resetSnapWindowGeometry' | 'resetSnapWindowSizes' | 'hudScreen' | 'storedWindowPosition' | 'adoptRadarDefaultSize'>
    & Partial<Pick<GameUI, 'fitWebLayout' | 'webRects' | 'desktopWindowRects' | 'applyWebLayout' | 'clampWindowsOnScreen' | 'snapWindowSize' | 'abortWindowDrags'>>
    & { windowSnap: WindowSnapHooks | null };
  /** The HUD layer the guide bars are drawn in (GameUI keeps it private; main.ts passes `gameUI['hudContainer']`). */
  hudContainer: HTMLElement;
  /** Sends one whole game message (opcode included). */
  send(bytes: Uint8Array): void;
  log(text: string): void;
  /** The per-character revision of the default docks (see SnapControllerDeps and docksRevStore). Optional: in-memory when absent. */
  docksRev?(): number;
  markDocksRev?(rev: number): void;
}

/** The dock revision in browser storage, per character. The stored '1' is the first step alone; anything unreadable is 0. */
export function docksRevStore(storage: () => Pick<Storage, 'getItem' | 'setItem'>, scope: () => string): Required<Pick<WireWindowSnapDeps, 'docksRev' | 'markDocksRev'>> {
  const key = (): string => `dw-qp-dock-migrated:${scope()}`;
  return {
    docksRev: () => {
      try {
        const n = Number(storage().getItem(key()));
        return Number.isInteger(n) && n > 0 ? n : 0;
      } catch { return 0; }
    },
    markDocksRev: (rev) => { try { storage().setItem(key(), String(rev)); } catch { /* storage disabled: once per session */ } },
  };
}

export interface WindowSnapWiring {
  readonly session: UiLayoutSession;
  readonly controller: SnapController;
  /** The earliest world-state point of a session: re-attaches the hooks and asks for the layout. */
  onPlayerDescription(): void;
  /** The same request again (the session retries on its own, a repeat does not stack a timer). */
  onLoginComplete(): void;
  /** Sends a save the throttle is holding (logout, page hidden). Sends nothing otherwise. */
  flush(): void;
  /** Every connection event, in session order. */
  onConnectionEvent(e: { type: string; data?: unknown }): void;
  /** The session ended: nothing from it may be sent afterwards. Idempotent. */
  teardown(): void;
}

export function wireWindowSnap(deps: WireWindowSnapDeps): WindowSnapWiring {
  const { gameUI } = deps;
  const guides = createSnapGuides(deps.hudContainer);
  // The session and the controller reference each other: the reply goes to the controller, its saves to the session.
  let controller: SnapController | null = null;
  const session = wireUiLayout({
    send: deps.send,
    log: deps.log,
    onLoaded: (json, version) => { controller?.onLayoutLoaded(json, version); },
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  });
  const ctl = new SnapController({
    screen: () => gameUI.hudScreen(),
    rects: () => gameUI.snapWindowRects(),
    fallback: (id) => gameUI.storedWindowPosition(id),
    applyPositions: (p) => gameUI.applySnapPositions(p),
    clearGeometry: (ids) => gameUI.resetSnapWindowGeometry(ids),
    resetSizes: (ids) => gameUI.resetSnapWindowSizes(ids),
    refit: () => gameUI.fitWebLayout?.(),
    clamp: () => gameUI.clampWindowsOnScreen?.() ?? false,
    sizeOf: (id) => gameUI.snapWindowSize?.(id) ?? null,
    rectStore: isDreamWeave() ? gameUI.webRects : undefined,
    desktopRects: () => gameUI.desktopWindowRects?.() ?? new Map(),
    applyWebLayout: () => gameUI.applyWebLayout?.(),
    showGuides: (g) => guides.show(g),
    save: (json) => session.save(json),
    docksRev: deps.docksRev,
    markDocksRev: deps.markDocksRev,
    adoptRadarDefaultSize: () => gameUI.adoptRadarDefaultSize(),
  });
  controller = ctl;
  gameUI.windowSnap = ctl;

  const attach = (): void => { ctl.begin(); if (gameUI.windowSnap !== ctl) gameUI.windowSnap = ctl; };
  const teardown = (): void => {
    gameUI.abortWindowDrags?.(); // first: a drag under way is undone while the layout is still there
    session.teardown();
    ctl.teardown();
    guides.clear();
    gameUI.windowSnap = null;
  };

  return {
    session,
    controller: ctl,
    onPlayerDescription: () => { attach(); session.request(); },
    onLoginComplete: () => { attach(); session.request(); },
    flush: () => { session.flush(); },
    onConnectionEvent: (e) => {
      session.onConnectionEvent(e);
      if (e.type === 'disconnected') teardown();
    },
    teardown,
  };
}
