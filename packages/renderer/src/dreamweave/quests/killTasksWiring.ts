/**
 * DreamWeave Kill Tasks: the hookups main.ts makes, in one place so the tests share them. One model and one tab body over the
 * row store; the character's stored choices are read when the character changes (never on a reconnect of the same one). A row
 * the server marks as the answer to a Track or a Random (a chat command too) opens the Quests window on the Kill tasks tab with
 * the row in view, and the Track buttons wait for it before opening the Quest tab. A route never outlives its button: hiding its
 * task ends it (closing the window does too, in main.ts).
 */
import { KillTasksModel } from './killTasksModel.js';
import { KillTasksTab, type KillTaskDirectionsLike } from './KillTasksTab.js';
import { loadKillTabSeen, loadKillTasksHidden, loadKillTasksWanted, saveKillTabSeen, saveKillTasksHidden } from './killTasksStorage.js';
import type { KillTaskStore } from './killTaskStore.js';
import type { QuestTrackerStore } from './questTrackerStore.js';

/** How long the server has to answer a Track or a Random. */
export const KT_TRACK_WAIT_MS = 5000;

export interface KillTasksWiringDeps {
  store: KillTaskStore;
  tracker: Pick<QuestTrackerStore, 'tracker'>;
  /** Sends op 1; false when it did not go out. */
  track(questId: string): boolean;
  /** Opens the Quests window on this tab (QuestsPinsPanel.showTab). */
  showTab(tab: 'quest' | 'killTasks'): void;
  /** The player has the Quests window closed or folded. */
  questsHidden(): boolean;
  /** QuestsPinsPanel.sizedHeight. */
  sizedHeight(): number | null;
  storage(): Pick<Storage, 'getItem' | 'setItem'>;
  /** The character the saved choices belong to; '' before the first one. */
  scope(): string;
  now(): number;
  directions?: KillTaskDirectionsLike;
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

export function createKillTasks(doc: Document, deps: KillTasksWiringDeps) {
  const model = new KillTasksModel();
  let scope = '';
  let wait: Wait | null = null;
  /** This character's first list has been looked at. */
  let listSeen = false;
  model.onHiddenChanged = (hidden) => {
    if (scope) saveKillTasksHidden(deps.storage(), scope, hidden);
    const routed = deps.directions?.activeId();
    if (routed && hidden.some((h) => h.id === routed)) deps.directions!.stop();
  };
  const tab = new KillTasksTab(doc, { model, store: deps.store, now: () => deps.now(), directions: deps.directions, sizedHeight: () => deps.sizedHeight() });

  /**
   * Once per character, at the first list since hunts moved into the Quests window: a player who had that window closed or folded
   * but Kill Tasks showing gets it opened on the hunts, so nobody loses sight of them.
   */
  const firstList = (): void => {
    if (listSeen || !scope || !deps.store.supported) return;
    listSeen = true;
    const storage = deps.storage();
    if (loadKillTabSeen(storage, scope)) return;
    saveKillTabSeen(storage, scope);
    if (deps.store.rows.size > 0 && loadKillTasksWanted(storage, scope) && deps.questsHidden()) deps.showTab('killTasks');
  };

  /** A marked row comes into view, whoever asked: the button, or a chat command with no click here. */
  const bringAsked = (): void => {
    for (const id of deps.store.takeAsked()) {
      tab.reveal(id);
      model.show(id);
      deps.showTab('killTasks');
      if (wait?.id === id) wait = null;
      else if (wait && wait.id === null) wait.answered = true; // a quest pick may still come: the wait runs on
    }
  };

  /** The pick was a quest, which the Quest tab shows, or the wait is over. */
  const answerWait = (nowMs: number): void => {
    if (!wait) return;
    const t = deps.tracker.tracker;
    // The tracker is also sent again as it was, and can arrive before the row: only another quest is an answer.
    const quest = t !== wait.tracker && (wait.id === null ? questOf(t) !== questOf(wait.tracker) : questOf(t) === wait.id);
    if (!quest && nowMs < wait.until) return;
    // Silence (no tracker, no row) opens the Quest tab, as these buttons did before there were kill tasks, except for a Track
    // of a known kill task. The tracker sent again as it was is an answer: a refused Track, or a Random with nothing to pick.
    if (quest || (t === wait.tracker && (wait.id === null ? !wait.answered : !wait.known))) deps.showTab('quest');
    wait = null;
  };

  /** Op 1. When it did not go out, `openIfRefused` says whether the Quests window still opens on Quest. */
  const track = (questId: string, openIfRefused: boolean): boolean => {
    if (!deps.store.supported) {
      const sent = deps.track(questId);
      if (sent || openIfRefused) deps.showTab('quest');
      return sent;
    }
    const known = deps.store.rows.has(questId);
    const tracker = deps.tracker.tracker;
    const sent = deps.track(questId);
    if (sent) wait = { id: questId, known, tracker, until: deps.now() + KT_TRACK_WAIT_MS, answered: false };
    else if (!known && openIfRefused) deps.showTab('quest');
    return sent;
  };

  return {
    model,
    tab,
    get supported(): boolean { return deps.store.supported; },
    /** The Track buttons outside the Quests window (Quest List, the Random offer box's Accept); false when not sent. */
    track: (questId: string): boolean => track(questId, true),
    /** The window's own (the "Quest started" pop-up and row): they say "Busy" themselves, so a refused one opens nothing. */
    trackFromWindow: (questId: string): boolean => track(questId, false),
    /** A Random button was pressed (`sent`: the request went out). The pick may be a kill task. */
    randomSent(sent: boolean): void {
      if (!deps.store.supported || (!sent && wait?.id !== null)) { deps.showTab('quest'); return; }
      if (sent) wait = { id: null, known: false, tracker: deps.tracker.tracker, until: deps.now() + KT_TRACK_WAIT_MS, answered: false };
    },
    /** The per-frame hook, before the Quests window's: a new character's choices are read and asked rows are brought up. */
    update(nowMs: number): void {
      const next = deps.scope();
      if (next && next !== scope) {
        scope = next;
        wait = null;
        listSeen = false;
        tab.endSession();
        model.reset();
        model.setHidden(loadKillTasksHidden(deps.storage(), scope));
      }
      firstList();
      bringAsked();
      answerWait(nowMs);
    },
    /** The world session ended. The model keeps its rows' order for a reconnect of the same character. */
    endSession(): void {
      wait = null;
      tab.endSession();
    },
  };
}
export type KillTasks = ReturnType<typeof createKillTasks>;
