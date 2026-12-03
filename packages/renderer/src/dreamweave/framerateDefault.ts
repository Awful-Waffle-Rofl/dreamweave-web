/**
 * DreamWeave fork: whether the retail `@framerate` FPS meter starts shown.
 *
 * One deployment's config.json sets `"showFramerate": true` (deploy/web/env/dreamweave-stage.json); the prod env does
 * not, so only that deployment's players see the meter without typing `@framerate`. Typing it still toggles the meter.
 *
 * main.ts asks once, where it creates the chat-command state, which lives for the page. It is never asked again on a
 * teleport, a relog or a logout and re-entry, so a player who turned the meter off keeps it off for that page.
 */
import type { RuntimeConfig } from '../config/RuntimeConfig.js';

/** True when the meter should start shown: the DreamWeave edition's config asked for it (`showFramerate: true`). */
export function framerateStartsShown(cfg: Pick<RuntimeConfig, 'edition' | 'showFramerate'>): boolean {
  return cfg.edition === 'dreamweave' && cfg.showFramerate === true;
}
