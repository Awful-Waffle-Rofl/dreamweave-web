/** Test deps for the Quests & Pins window: every callback a no-op, overridable. */
import type { QuestsPinsDeps } from '../../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { DEFAULT_QP_UI } from '../../packages/renderer/src/dreamweave/quests/questsPinsModel.js';

export function qpDeps(over: Partial<QuestsPinsDeps> = {}): QuestsPinsDeps {
  return {
    untrack: () => {}, done: () => true, markStep: () => true, unmarkStep: () => true, track: () => true, random: () => {}, openList: () => {}, openUrl: () => {},
    pinRequest: () => {}, selectedGuid: () => 0, say: () => {},
    loadUi: () => ({ ...DEFAULT_QP_UI }), saveUi: () => {}, loadPinHidden: () => false, savePinHidden: () => {},
    loadGeometry: () => null, saveGeometry: () => {}, isDisabled: () => false,
    ...over,
  };
}
