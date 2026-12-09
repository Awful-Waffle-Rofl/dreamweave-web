/**
 * DreamWeave fork: whether the retail `@framerate` FPS meter starts shown.
 *
 * Off by default everywhere: no committed env file sets `"showFramerate": true` (stage did until 2026-12-08). A
 * deployment whose config.json sets it starts the meter shown. Typing `@framerate` toggles the meter either way.
 *
 * main.ts asks once, where it creates the chat-command state, which lives for the page. It is never asked again on a
 * teleport, a relog or a logout and re-entry, so a player who turned the meter off keeps it off for that page.
 */
import type { RuntimeConfig } from '../config/RuntimeConfig.js';

/** True when the meter should start shown: the DreamWeave edition's config asked for it (`showFramerate: true`). */
export function framerateStartsShown(cfg: Pick<RuntimeConfig, 'edition' | 'showFramerate'>): boolean {
  return cfg.edition === 'dreamweave' && cfg.showFramerate === true;
}
