/**
 * The hookups between GameUI's Options and the quest windows, in one place so main.ts and the tests share them:
 * the shared window-opacity options the windows read, the window's open/closed notice that moves the UI Options checkbox,
 * the checkbox's control of the Quests window, and the slider-move repaint of both windows' backgrounds.
 */
import type { ChatOpacityOptions } from '../../ui/FloatyChatModel.js';

/** The part of GameUI these hookups use. */
export interface QuestWindowOptionsHost {
  windowOpacityOptions(): ChatOpacityOptions;
  questsPinsWindowChanged(open: boolean): void;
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
    /** Once the windows exist: the checkboxes control their windows (DreamWeave only) and a slider move repaints them all. */
    attach(qp: QuestsPinsWindowLike, list: QuestListWindowLike, dreamWeave: boolean, pins?: PinsWindowLike, offerBox?: { refreshOpacity(): void }): void {
      if (dreamWeave) host.setQuestsPinsWindowControl({ get wanted() { return qp.wanted; }, setWanted: (on) => qp.setWanted(on) });
      host.onWindowOpacityChanged = () => { qp.refreshOpacity(); list.refreshOpacity(); pins?.refreshOpacity(); offerBox?.refreshOpacity(); };
    },
  };
}
