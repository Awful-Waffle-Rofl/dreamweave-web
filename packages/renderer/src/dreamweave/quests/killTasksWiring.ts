/**
 * DreamWeave Kill Tasks: the hookups main.ts makes, in one place so the tests share them. One model and one window over the row
 * store; the character's stored choices are read when the character changes (never on a reconnect of the same one); and a Track
 * from the Quest List is answered by the window that the answer belongs to. A route never outlives its button: hiding its task,
 * or turning the window off, ends it.
 */
import { KILL_TASKS_WINDOW_ID, loadFloatyWindowStates, saveFloatyWindowState } from '../../ui/FloatyWindowModel.js';
import type { ChatOpacityOptions } from '../../ui/FloatyChatModel.js';
import type { WindowSnapHooks } from '../ui/snap/snapController.js';
import { KillTasksModel } from './killTasksModel.js';
import { KillTasksWindow, type KillTaskDirectionsLike } from './KillTasksWindow.js';
import { loadKillTasksHidden, loadKillTasksWanted, saveKillTasksHidden, saveKillTasksWanted } from './killTasksStorage.js';
import type { KillTaskStore } from './killTaskStore.js';
import type { QuestTrackerStore } from './questTrackerStore.js';
import type { KillTaskRow } from './questTracker.js';

/** How long the server has to answer a Track before a later change is just a change. */
export const KT_TRACK_WAIT_MS = 5000;

export interface KillTasksWiringDeps {
  store: KillTaskStore;
  tracker: Pick<QuestTrackerStore, 'tracker'>;
  /** Sends op 1; false when it did not go out. */
  track(questId: string): boolean;
  /** Opens Quests & Pins when the player had closed it. */
  revealQuests(): void;
  storage(): Pick<Storage, 'getItem' | 'setItem'>;
  /** The character the saved choices belong to; '' before the first one. */
  scope(): string;
  now(): number;
  directions?: KillTaskDirectionsLike;
  windowOpacity?(): ChatOpacityOptions;
  /** The window was turned on by a Track: the UI Options checkbox follows. */
  onWantedChanged?(wanted: boolean): void;
  placeFor?(w: number, h: number): { x: number; y: number } | null;
  adjustResize?(rect: { x: number; y: number; w: number; h: number }): { x: number; y: number; w: number; h: number };
  snapHooks?(): WindowSnapHooks | null;
  keepClear?(): ReadonlyArray<{ x: number; y: number; w: number; h: number }>;
}

interface PendingTrack { id: string; row: KillTaskRow | undefined; tracker: unknown; until: number }

export function createKillTasks(doc: Document, host: HTMLElement, deps: KillTasksWiringDeps) {
  const model = new KillTasksModel();
  let scope = '';
  let wanted = true;
  let pending: PendingTrack | null = null;
  model.onHiddenChanged = (hidden) => {
    if (scope) saveKillTasksHidden(deps.storage(), scope, hidden);
    const routed = deps.directions?.activeId();
    if (routed && hidden.some((h) => h.id === routed)) deps.directions!.stop();
  };
  const window = new KillTasksWindow(doc, host, {
    model, store: deps.store, wanted: () => wanted, now: () => deps.now(), directions: deps.directions, windowOpacity: deps.windowOpacity,
    placeFor: deps.placeFor, adjustResize: deps.adjustResize, snapHooks: deps.snapHooks, keepClear: deps.keepClear,
    loadGeometry: () => loadFloatyWindowStates(deps.storage(), scope)[KILL_TASKS_WINDOW_ID] ?? null,
    saveGeometry: (g) => saveFloatyWindowState(deps.storage(), scope, KILL_TASKS_WINDOW_ID, g),
  });
  const setWanted = (on: boolean): void => {
    wanted = on;
    if (scope) saveKillTasksWanted(deps.storage(), scope, on);
    if (!on) { deps.directions?.stop(); window.close(); }
    else window.update(deps.now());
  };

  /** Whose answer a sent Track got: a kill task's row arrives as a change, a quest becomes the tracked one. */
  const answerTrack = (nowMs: number): void => {
    if (!pending) return;
    const row = deps.store.rows.get(pending.id);
    const t = deps.tracker.tracker;
    if (row && row !== pending.row) {
      model.show(pending.id);
      if (!wanted) { setWanted(true); deps.onWantedChanged?.(true); }
    } else if (t && t !== pending.tracker && t.quest.hasQuest && t.quest.questId === pending.id) {
      deps.revealQuests();
    } else if (nowMs < pending.until) return;
    // No answer at all for what is no known kill task: Quests & Pins opens, as a Track did before there were kill tasks. (A
    // refused Track is answered with the tracker as it is, a new object, and opens nothing.)
    else if (!pending.row && t === pending.tracker) deps.revealQuests();
    pending = null;
  };

  return {
    model,
    window,
    /** For the UI Options checkbox: listed only while `supported`, so an older server shows nothing new. */
    get supported(): boolean { return deps.store.supported; },
    get wanted(): boolean { return wanted; },
    setWanted,
    refreshOpacity: (): void => window.refreshOpacity(),
    /** The Quest List's Track button. */
    track(questId: string): void {
      if (!deps.store.supported) {
        deps.track(questId);
        deps.revealQuests();
        return;
      }
      const row = deps.store.rows.get(questId);
      const tracker = deps.tracker.tracker;
      if (deps.track(questId)) pending = { id: questId, row, tracker, until: deps.now() + KT_TRACK_WAIT_MS };
      else if (!row) deps.revealQuests();
    },
    /** The per-frame hook. */
    update(nowMs: number): void {
      const next = deps.scope();
      if (next && next !== scope) {
        scope = next;
        pending = null;
        window.endSession();
        model.reset();
        model.setHidden(loadKillTasksHidden(deps.storage(), scope));
        wanted = loadKillTasksWanted(deps.storage(), scope);
      }
      answerTrack(nowMs);
      window.update(nowMs);
    },
    /** The world session ended. The model keeps its rows' order for a reconnect of the same character. */
    endSession(): void {
      pending = null;
      window.endSession();
    },
  };
}
export type KillTasks = ReturnType<typeof createKillTasks>;
