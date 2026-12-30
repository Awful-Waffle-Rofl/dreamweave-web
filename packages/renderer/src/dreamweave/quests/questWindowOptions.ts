/**
 * The hookups between GameUI's Options and the quest windows, in one place so main.ts and the tests share them:
 * the shared window-opacity options the windows read, the window's open/closed notice that moves the UI Options checkbox,
 * the checkbox's control of the Quests window, and the slider-move repaint of both windows' backgrounds.
 */
import type { ChatOpacityOptions } from '../../ui/FloatyChatModel.js';

/** The Kill Tasks window's UI Options row. */
export const KT_OPTION_KEY = 'dwKillTasksWindow';
export const KT_OPTION_LABEL = 'Show Kill Tasks window';
/** The Kill Tasks window as the checkbox sees it: listed only while `supported` (the server sends kill tasks). */
export interface KillTasksWindowControl { readonly supported: boolean; readonly wanted: boolean; setWanted(on: boolean): void }

/** The part of GameUI these hookups use. */
export interface QuestWindowOptionsHost {
  windowOpacityOptions(): ChatOpacityOptions;
  questsPinsWindowChanged(open: boolean): void;
  killTasksWindowChanged(wanted: boolean): void;
  setKillTasksWindowControl(c: KillTasksWindowControl | null): void;
  setQuestsPinsWindowControl(c: { wanted: boolean; setWanted(on: boolean): void } | null): void;
  onWindowOpacityChanged: (() => void) | null;
}
export interface QuestsPinsWindowLike { readonly wanted: boolean; setWanted(on: boolean): void; refreshOpacity(): void }
export interface QuestListWindowLike { refreshOpacity(): void }
export interface PinsWindowLike { refreshOpacity(): void }

export function createQuestWindowOptions(host: QuestWindowOptionsHost) {
  return {
    /** For both windows' `windowOpacity` dep. */
    windowOpacity: (): ChatOpacityOptions => host.windowOpacityOptions(),
    /** For the Quests window's icon-visible dep (the icon shows while the window is closed): moves the checkbox. */
    onWantedChanged: (open: boolean): void => host.questsPinsWindowChanged(open),
    /** For the Kill Tasks window, when its x, the HUD icon or a Track turns it off or on: moves its checkbox. */
    onKillTasksWantedChanged: (wanted: boolean): void => host.killTasksWindowChanged(wanted),
    /** Once the windows exist: the checkboxes control their windows (DreamWeave only) and a slider move repaints them all. */
    attach(qp: QuestsPinsWindowLike, list: QuestListWindowLike, dreamWeave: boolean, pins?: PinsWindowLike, killTasks?: KillTasksWindowControl & { refreshOpacity(): void }, offerBox?: { refreshOpacity(): void }): void {
      if (dreamWeave) host.setQuestsPinsWindowControl({ get wanted() { return qp.wanted; }, setWanted: (on) => qp.setWanted(on) });
      if (dreamWeave && killTasks) host.setKillTasksWindowControl(killTasks);
      host.onWindowOpacityChanged = () => { qp.refreshOpacity(); list.refreshOpacity(); pins?.refreshOpacity(); killTasks?.refreshOpacity(); offerBox?.refreshOpacity(); };
    },
  };
}
