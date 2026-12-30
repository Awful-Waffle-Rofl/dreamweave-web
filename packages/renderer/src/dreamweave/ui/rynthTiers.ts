/**
 * DreamWeave fork: where our windows lie while Rynth's own windows are on the screen (dreamweave/rynthlink/windows).
 * A window says what it is with `data-dw-tier`. The style sheet of these tiers is in the page only while Rynth's windows
 * are, so without them every window keeps the z-index it was written with.
 */
import { ZLayer } from '../../ui/ZIndexRegistry.js';

export const RYNTH_TIERS_ID = 'dw-rynth-tiers';

const TIERS = {
  'body-docked': ZLayer.RYNTH_BODY_DOCKED,
  docked: ZLayer.RYNTH_DOCKED,
  'chat-1': ZLayer.RYNTH_DOCKED + 1,
  'chat-2': ZLayer.RYNTH_DOCKED + 2,
  'chat-3': ZLayer.RYNTH_DOCKED + 3,
  'chat-4': ZLayer.RYNTH_DOCKED + 4,
  'chat-5': ZLayer.RYNTH_DOCKED + 5,
  view: ZLayer.RYNTH_VIEW,
  dock: ZLayer.RYNTH_DOCK,
} as const;
export type RynthTier = keyof typeof TIERS;

export function setRynthTier(el: HTMLElement, tier: RynthTier | null): void {
  if (tier) el.dataset.dwTier = tier; else delete el.dataset.dwTier;
}

/** Whether Rynth's windows are on the screen: the tiers above count, or none does. */
export function rynthWindowsUp(doc: Document, up: boolean): void {
  const sheet = doc.getElementById(RYNTH_TIERS_ID);
  if (!up) { sheet?.remove(); return; }
  if (sheet) return;
  const style = doc.createElement('style');
  style.id = RYNTH_TIERS_ID;
  // !important: these windows write their z-index inline.
  style.textContent = Object.entries(TIERS).map(([tier, z]) => `[data-dw-tier="${tier}"]{z-index:${z} !important}`).join('\n');
  doc.head.appendChild(style);
}

/**
 * The floaty chat windows, from the z each has: one never raised is a docked window like the others; raised ones keep
 * their order above those.
 */
export function tierChats(all: readonly HTMLElement[]): void {
  const z = (el: HTMLElement): number => parseInt(el.style.zIndex, 10) || 0;
  const raised = [...new Set(all.map(z).filter((n) => n > ZLayer.PANEL_BASE))].sort((a, b) => a - b);
  for (const el of all) {
    const rank = Math.min(raised.indexOf(z(el)) + 1, 5);
    setRynthTier(el, rank ? (`chat-${rank}` as RynthTier) : 'docked');
  }
}
