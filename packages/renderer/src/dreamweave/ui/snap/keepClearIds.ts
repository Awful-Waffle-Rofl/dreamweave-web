/** What the panels that grow downward stop above, by WindowID. */
import { PANELS_WINDOW } from '../../../ui/PanelsWindow.js';
import { TOOLBAR_WINDOW_ID } from '../../../ui/FloatyWindowModel.js';
import { MAIN_CHAT_WINDOW_ID } from '../../../ui/FloatyChatModel.js';

export const KILL_TASKS_KEEP_CLEAR_IDS: readonly number[] = [TOOLBAR_WINDOW_ID, MAIN_CHAT_WINDOW_ID];
/** Pins shares the right column with the panels window, which draws over it. */
export const PINS_KEEP_CLEAR_IDS: readonly number[] = [...KILL_TASKS_KEEP_CLEAR_IDS, PANELS_WINDOW.windowId];
