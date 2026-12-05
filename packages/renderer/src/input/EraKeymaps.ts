/**
 * Which default key bindings an era's client ships (eraClientRules().keymap; SWEEP1999.input).
 * End of retail and the classic eras run the end-of-retail exe and its portal KeyMaps
 * (KeybindDefaults.DEFAULT_KEYBINDS); the 1999 client loads Default.map (KeyMap1999.ts).
 */
import { DEFAULT_KEYBINDS } from './KeybindDefaults.js';
import { KEYBIND_DEFAULTS_1999 } from './KeyMap1999.js';
import { KeybindRegistry } from './KeybindRegistry.js';
import { QUEST_LOG_ACTION, QUEST_TRACKER_ACTION, WORLD_MAP_ACTION } from './KeybindClientActions.js';
import { isDreamWeave } from '../dreamweave/edition.js';

export type EraKeymap = 'eor' | 'ac1999';

/** The built-in default bindings (actionId → up to 3 codes) for `keymap`. */
export function keybindDefaultsFor(keymap: EraKeymap): Record<number, string[]> {
  // The DreamWeave edition's own commands (hidden in the other editions): the pop-out World Map (Ctrl+M, end of retail only:
  // 1999 has no map chord) and the quest tracker overlay and log (Ctrl+K, Ctrl+J: free in both era tables, checked 2026-12-05).
  const dw: Record<number, string[]> = { [QUEST_TRACKER_ACTION]: ['Ctrl+KeyK'], [QUEST_LOG_ACTION]: ['Ctrl+KeyJ'] };
  if (keymap === 'ac1999') return isDreamWeave() ? { ...KEYBIND_DEFAULTS_1999, ...dw } : { ...KEYBIND_DEFAULTS_1999 };
  return isDreamWeave() ? { ...DEFAULT_KEYBINDS, [WORLD_MAP_ACTION]: ['Ctrl+KeyM'], ...dw } : DEFAULT_KEYBINDS;
}

/**
 * Where a player's own bindings are saved. A save holds every bound or emptied command, so one era's save
 * would overwrite the other era's defaults: each keymap keeps its own. End of retail keeps the
 * v2 key it has always used.
 */
export function keybindStorageKey(keymap: EraKeymap): string {
  return keymap === 'ac1999' ? 'ac_keybinds_ac1999_v1' : 'ac_keybinds_v2';
}

/** The part of Storage the keymap save uses (localStorage in the page). */
export interface KeybindStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * The login load (main.ts): the era's default bindings, then the player's save over them. A
 * storage that throws (disabled, private window) leaves the defaults.
 */
export function loadEraKeybinds(keymap: EraKeymap, store: KeybindStore | null): KeybindRegistry {
  const registry = new KeybindRegistry(keybindDefaultsFor(keymap));
  try {
    const saved = store?.getItem(keybindStorageKey(keymap));
    if (saved) registry.loadSerialized(saved);
  } catch { /* storage disabled — defaults stand */ }
  return registry;
}

/** The Keyboard Config's OK (and the mouse-turning defaults): write the bindings to the era's save. */
export function saveEraKeybinds(registry: KeybindRegistry, keymap: EraKeymap, store: KeybindStore | null): void {
  try { store?.setItem(keybindStorageKey(keymap), registry.serialize()); } catch { /* ignore */ }
}
