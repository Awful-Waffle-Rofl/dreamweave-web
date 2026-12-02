/**
 * DreamWeave fork: the z tier of the bottom transaction dock (ui/TransactionDock.ts).
 *
 * Upstream keeps retail's paint order: the combat window (ZLayer.HUD_COMBAT_BAR) draws OVER the dock
 * (ZLayer.HUD_BOTTOM_BAR), see VISUAL.melee-bar-under-transaction-dock. The two windows overlap in their
 * default places, so a player who opens a corpse while in melee, missile or magic combat mode got the
 * loot strip behind the combat bar and could not click its items (owner report, 2026-12-01).
 *
 * In the DreamWeave edition the external-container panel (corpses, chests, packs on the ground) draws
 * above the combat window instead. It stays under the floating panels (PANEL_BASE), so the inventory a
 * player drags loot into still covers it. Every other dock panel, and the upstream edition, keep the
 * retail tier.
 */
import { ZLayer } from '../../ui/ZIndexRegistry.js';
import type { TransactionDockPanel } from '../../ui/TransactionDock.js';

/** Above the combat window, below the floating panels. */
export const DW_LOOT_DOCK_Z = ZLayer.HUD_COMBAT_BAR + 10;

export function transactionDockZ(panel: TransactionDockPanel, dreamWeave: boolean): number {
  if (dreamWeave && panel === 'container') return DW_LOOT_DOCK_Z;
  return ZLayer.HUD_BOTTOM_BAR;
}
