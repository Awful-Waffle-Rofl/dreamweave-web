/**
 * Keyboard commands an era client has that the end-of-retail ActionMap (0x26000000, baked into
 * KeybindActions.generated.ts) does not (SWEEP1999.input).
 *
 * The 1999 client.exe's command list has "SpellResearchPanel" (Default.map binds it to F7): it
 * shows the magic panel's Create Spell tab (MagicPanBase @ 0x54c500's third tab). The panel was
 * cut before the 2005 client, so no ActionMap id exists; this one is ours, outside the ActionMap's
 * range, and lives in the UI map (0x10000009) beside the other panel commands. Only an era whose
 * client rules build the research tab lists it (EraFeatures.clientRuleHiddenActions).
 */
import { ActionClass } from './KeybindActionClass.js';
import type { KeybindAction } from './KeybindActions.generated.js';

/** Show/Hide Spell Research Page (1999 SpellResearchPanel). Not an ActionMap id. */
export const SPELL_RESEARCH_PAGE_ACTION = 0x1000f001;

/** DreamWeave world pins (dreamweave/pins): Toggle the Pins window, and Pin selected target. Client-only, unbound by default. */
export const PINS_PANEL_ACTION = 0x1000f002;
export const PIN_TARGET_ACTION = 0x1000f003;

/** The pins commands the Keyboard Config must not list: all of them outside DreamWeave (no dead-end UI). */
export function pinsHiddenKeybindActions(dreamWeave: boolean): number[] {
  return dreamWeave ? [] : [PINS_PANEL_ACTION, PIN_TARGET_ACTION];
}

/** DreamWeave pop-out World Map window (default Ctrl+M in DreamWeave, set in EraKeymaps). Not an ActionMap id. */
export const WORLD_MAP_ACTION = 0x1000f004;

/** The world map command the Keyboard Config must not list outside DreamWeave (no dead-end UI), built like the pins one. */
export function worldMapHiddenKeybindActions(dreamWeave: boolean): number[] {
  return dreamWeave ? [] : [WORLD_MAP_ACTION];
}

/** DreamWeave quest tracker (dreamweave/quests): Toggle quest tracker overlay, and Show/Hide quest log. Defaults Ctrl+K and Ctrl+J (EraKeymaps). */
export const QUEST_TRACKER_ACTION = 0x1000f005;
export const QUEST_LOG_ACTION = 0x1000f006;

/** The quest tracker commands the Keyboard Config must not list outside DreamWeave (no dead-end UI), built like the pins one. */
export function questTrackerHiddenKeybindActions(dreamWeave: boolean): number[] {
  return dreamWeave ? [] : [QUEST_TRACKER_ACTION, QUEST_LOG_ACTION];
}

/** DreamWeave Dungeon 3D View (dreamweave/dungeon3d): Toggle dungeon 3D view. Client-only, unbound by default (no EraKeymaps entry). */
export const DUNGEON_3D_ACTION = 0x1000f007;

/** The dungeon 3D command the Keyboard Config must not list unless DreamWeave AND the square radar (its button's home) are present. */
export function dungeon3dHiddenKeybindActions(enabled: boolean): number[] {
  return enabled ? [] : [DUNGEON_3D_ACTION];
}

/** The UI input map (ClientUISystem::OnBeginCharacterSession's 0x10000009). */
const UI_INPUT_MAP = 0x10000009;

export const CLIENT_KEYBIND_ACTIONS: readonly KeybindAction[] = Object.freeze([
  {
    id: SPELL_RESEARCH_PAGE_ACTION, cls: ActionClass.UI, name: 'Show/Hide Spell Research Page',
    desc: 'Opens or closes the Create Spell page of the magic panel.',
  },
  {
    id: PINS_PANEL_ACTION, cls: ActionClass.UI, name: 'Show/Hide Pins',
    desc: 'Opens or closes the Pins window (DreamWeave).',
  },
  {
    id: PIN_TARGET_ACTION, cls: ActionClass.UI, name: 'Pin selected target',
    desc: 'Drops a world pin on the selected target (DreamWeave).',
  },
  {
    id: WORLD_MAP_ACTION, cls: ActionClass.UI, name: 'Show/Hide World Map',
    desc: 'Opens or closes the pop-out World Map window.',
  },
  {
    id: QUEST_TRACKER_ACTION, cls: ActionClass.UI, name: 'Show/Hide Quests & Pins',
    desc: 'Opens or closes the Quests & Pins window (DreamWeave).',
  },
  {
    id: QUEST_LOG_ACTION, cls: ActionClass.UI, name: 'Show/Hide quest list',
    desc: 'Opens or closes the quest list (DreamWeave).',
  },
  {
    id: DUNGEON_3D_ACTION, cls: ActionClass.UI, name: 'Toggle dungeon 3D view',
    desc: 'Opens or closes the 3D view of the dungeon you are in (DreamWeave).',
  },
]);

/** actionId → its input map, as ACTION_INPUT_MAP for the ActionMap's commands. */
export const CLIENT_ACTION_INPUT_MAP: Readonly<Record<number, number>> = Object.freeze({
  [SPELL_RESEARCH_PAGE_ACTION]: UI_INPUT_MAP,
  [PINS_PANEL_ACTION]: UI_INPUT_MAP,
  [PIN_TARGET_ACTION]: UI_INPUT_MAP,
  [WORLD_MAP_ACTION]: UI_INPUT_MAP,
  [QUEST_TRACKER_ACTION]: UI_INPUT_MAP,
  [QUEST_LOG_ACTION]: UI_INPUT_MAP,
  [DUNGEON_3D_ACTION]: UI_INPUT_MAP,
});

/** The Keyboard Config rows for these commands, as KEYBIND_ACTION_ROWS. */
export const CLIENT_KEYBIND_ACTION_ROWS: ReadonlyArray<{ map: number; id: number }> = Object.freeze(
  CLIENT_KEYBIND_ACTIONS.map((a) => ({ map: CLIENT_ACTION_INPUT_MAP[a.id], id: a.id })),
);
