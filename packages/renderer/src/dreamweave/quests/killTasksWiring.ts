/**
 * DreamWeave Kill Tasks: the hookups main.ts makes, in one place so the tests share them. One model and one window over the row
 * store; the character's stored choices are read when the character changes (never on a reconnect of the same one). A row the
 * server marks as the answer to a Track or a Random (a chat command too) is brought into view here, and the Quest List's
 * buttons wait for it before opening the Quests window. A route never outlives its button: hiding its task, or turning the window
 * off, ends it. A window the player closed leaves a HUD icon behind while there are kill tasks to come back to.
 */
import { KILL_TASKS_WINDOW_ID, loadFloatyWindowStates, saveFloatyWindowState } from '../../ui/FloatyWindowModel.js';
import type { ChatOpacityOptions } from '../../ui/FloatyChatModel.js';
import type { WindowSnapHooks } from '../ui/snap/snapController.js';
import { KillTasksModel } from './killTasksModel.js';
import { KillTasksWindow, type KillTaskDirectionsLike } from './KillTasksWindow.js';
import { loadKillTasksHidden, loadKillTasksWanted, saveKillTasksHidden, saveKillTasksWanted } from './killTasksStorage.js';
import type { KillTaskStore } from './killTaskStore.js';
import type { QuestTrackerStore } from './questTrackerStore.js';

/** How long the server has to answer a Track or a Random. */
export const KT_TRACK_WAIT_MS = 5000;

export interface KillTasksWiringDeps {
  store: KillTaskStore;
  tracker: Pick<QuestTrackerStore, 'tracker'>;
  /** Sends op 1; false when it did not go out. */
  track(questId: string): boolean;
  /** Opens the Quests window when the player had closed it. */
  revealQuests(): void;
  storage(): Pick<Storage, 'getItem' | 'setItem'>;
  /** The character the saved choices belong to; '' before the first one. */
  scope(): string;
  now(): number;
  directions?: KillTaskDirectionsLike;
  windowOpacity?(): ChatOpacityOptions;
  /** The window was turned on or off away from UI Options (its x, the HUD icon, a Track): the checkbox there follows. */
  onWantedChanged?(wanted: boolean): void;
  /** The Kill Tasks HUD icon is wanted exactly while the player has the window closed and it would have a row to show. */
  onIconVisible?(visible: boolean): void;
  placeFor?(w: number, h: number): { x: number; y: number } | null;
  adjustResize?(rect: { x: number; y: number; w: number; h: number }): { x: number; y: number; w: number; h: number };
  snapHooks?(): WindowSnapHooks | null;
  keepClear?(): ReadonlyArray<{ id?: number; x: number; y: number; w: number; h: number }>;
  resized?(): void;
}

type Tracker = QuestTrackerStore['tracker'];
/** A Track or a Random the server has not answered yet. */
interface Wait {
  /** The Track's task or quest; null for a Random. */
  id: string | null;
  /** The Track was of a kill task we hold a row for. */
  known: boolean;
  tracker: Tracker;
  until: number;
  /** A Random only: a row has answered it. One row can answer two presses, so this is no count. */
  answered: boolean;
}
const questOf = (t: Tracker): string => (t?.quest.hasQuest ? t.quest.questId : '');

export function createKillTasks(doc: Document, host: HTMLElement, deps: KillTasksWiringDeps) {
  const model = new KillTasksModel();
  let scope = '';
  let wanted = true;
  let wait: Wait | null = null;
  let icon = false; // the HUD icon starts hidden
  model.onHiddenChanged = (hidden) => {
    if (scope) saveKillTasksHidden(deps.storage(), scope, hidden);
    const routed = deps.directions?.activeId();
    if (routed && hidden.some((h) => h.id === routed)) deps.directions!.stop();
  };
  const window = new KillTasksWindow(doc, host, {
    model, store: deps.store, wanted: () => wanted, closePressed: () => chooseWanted(false), now: () => deps.now(), directions: deps.directions, windowOpacity: deps.windowOpacity,
    placeFor: deps.placeFor, adjustResize: deps.adjustResize, snapHooks: deps.snapHooks, keepClear: deps.keepClear, resized: deps.resized,
    loadGeometry: () => loadFloatyWindowStates(deps.storage(), scope)[KILL_TASKS_WINDOW_ID] ?? null,
    saveGeometry: (g) => saveFloatyWindowState(deps.storage(), scope, KILL_TASKS_WINDOW_ID, g),
  });
  const syncIcon = (): void => {
    const want = !wanted && window.hasTasks;
    if (want === icon) return;
    icon = want;
    deps.onIconVisible?.(want);
  };
  const setWanted = (on: boolean): void => {
    wanted = on;
    if (scope) saveKillTasksWanted(deps.storage(), scope, on);
    if (!on) { deps.directions?.stop(); window.close(); }
    else window.update(deps.now());
    syncIcon();
  };
  /** The choice made anywhere but at the checkbox, which follows. */
  const chooseWanted = (on: boolean): void => { setWanted(on); deps.onWantedChanged?.(on); };

  /** A marked row comes into view, whoever asked: the button, or a chat command with no click here. */
  const bringAsked = (): void => {
    for (const id of deps.store.takeAsked()) {
      window.reveal(id);
      model.show(id);
      if (!wanted) chooseWanted(true);
      if (wait?.id === id) wait = null;
      else if (wait && wait.id === null) wait.answered = true; // a quest pick may still come: the wait runs on
    }
  };

  /** The pick was a quest, which the Quests window shows, or the wait is over. */
  const answerWait = (nowMs: number): void => {
    if (!wait) return;
    const t = deps.tracker.tracker;
    // The tracker is also sent again as it was, and can arrive before the row: only another quest is an answer.
    const quest = t !== wait.tracker && (wait.id === null ? questOf(t) !== questOf(wait.tracker) : questOf(t) === wait.id);
    if (!quest && nowMs < wait.until) return;
    // Silence (no tracker, no row) opens the Quests window, as these buttons did before there were kill tasks, except for a Track
    // of a known kill task. The tracker sent again as it was is an answer: a refused Track, or a Random with nothing to pick.
    if (quest || (t === wait.tracker && (wait.id === null ? !wait.answered : !wait.known))) deps.revealQuests();
    wait = null;
  };

  return {
    model,
    window,
    /** For the UI Options checkbox: listed only while `supported`, so an older server shows nothing new. */
    get supported(): boolean { return deps.store.supported; },
    get wanted(): boolean { return wanted; },
    setWanted,
    /** The HUD icon, on screen only while the window is closed. */
    reopen: (): void => { if (!wanted) chooseWanted(true); },
    refreshOpacity: (): void => window.refreshOpacity(),
    /** The Quest List's Track button and the Random offer box's Accept; false when the request did not go out. */
    track(questId: string): boolean {
      if (!deps.store.supported) {
        const sent = deps.track(questId);
        deps.revealQuests();
        return sent;
      }
      const known = deps.store.rows.has(questId);
      const tracker = deps.tracker.tracker;
      const sent = deps.track(questId);
      if (sent) wait = { id: questId, known, tracker, until: deps.now() + KT_TRACK_WAIT_MS, answered: false };
      else if (!known) deps.revealQuests();
      return sent;
    },
    /** A Random button of the Quest List was pressed (`sent`: the request went out). The pick may be a kill task. */
    randomSent(sent: boolean): void {
      if (!deps.store.supported || (!sent && wait?.id !== null)) { deps.revealQuests(); return; }
      if (sent) wait = { id: null, known: false, tracker: deps.tracker.tracker, until: deps.now() + KT_TRACK_WAIT_MS, answered: false };
    },
    /** The per-frame hook. */
    update(nowMs: number): void {
      const next = deps.scope();
      if (next && next !== scope) {
        scope = next;
        wait = null;
        window.endSession();
        model.reset();
        model.setHidden(loadKillTasksHidden(deps.storage(), scope));
        wanted = loadKillTasksWanted(deps.storage(), scope);
      }
      bringAsked();
      answerWait(nowMs);
      window.update(nowMs);
      syncIcon();
    },
    /** The world session ended. The model keeps its rows' order for a reconnect of the same character. */
    endSession(): void {
      wait = null;
      window.endSession();
      syncIcon();
    },
  };
}
export type KillTasks = ReturnType<typeof createKillTasks>;
