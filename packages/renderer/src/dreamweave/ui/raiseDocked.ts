/**
 * DreamWeave fork: bringing one docked window (the floaty chat windows) in front of the others, without it climbing
 * to Rynth's windows or the panels the player opens: the values stay within a few steps of ZLayer.PANEL_BASE.
 */
import { ZLayer } from '../../ui/ZIndexRegistry.js';

export function raiseDocked(top: HTMLElement, all: readonly HTMLElement[]): void {
  const z = (el: HTMLElement): number => parseInt(el.style.zIndex, 10) || 0;
  const others = all.filter((el) => el !== top);
  const levels = [...new Set(others.map(z))].sort((a, b) => a - b); // their order among themselves is kept
  for (const el of others) el.style.zIndex = String(ZLayer.PANEL_BASE + levels.indexOf(z(el)));
  top.style.zIndex = String(ZLayer.PANEL_BASE + levels.length);
}
