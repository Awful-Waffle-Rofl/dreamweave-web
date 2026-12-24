/**
 * The login PlayerDescription's enchantment registry, put into the effects windows, the strip and the vitae mirror.
 *
 * The description is the whole registry, so it REPLACES what they hold, as the stat math's `loadRegistry` does and
 * as retail's CEnchantmentRegistry::UnPack @ 00593ff0 does (a list the message does not carry is dropped). Only
 * `teardownWorldState` cleared them otherwise, and it does not run for a session that ended before the HUD was up:
 * the next login on the page then listed the previous session's spells.
 */
import type { EnchantmentData } from '@ac/network';

export interface LoginEffectsUi {
  clearEnchantments(): void;
  addEnchantment(data: EnchantmentData & { name: string; iconId: number }): void;
  setIndicatorActive(id: string, active: boolean): void;
  notifyVitaeChanged(multiplier: number, allowAutoShow: boolean): void;
}

export function seedLoginEffects(
  enchantments: readonly EnchantmentData[],
  ui: LoginEffectsUi,
  vitae: { reset(): void; setVitaePenalty(penalty: number): void; readonly vitaePenalty: number },
  spell: (spellId: number) => { name: string; icon: number } | undefined,
): void {
  ui.clearEnchantments();
  vitae.reset();
  let multiplier = 1.0;
  for (const e of enchantments) {
    if (e.isVitae) {
      multiplier = e.statModValue;
      vitae.setVitaePenalty(1.0 - multiplier);
      console.log(`[PlayerDesc] Vitae penalty restored on login: ${Math.round(vitae.vitaePenalty * 100)}% (statMod=${multiplier})`);
    }
    const sb = spell(e.spellId);
    ui.addEnchantment({ ...e, name: sb?.name ?? `Spell ${e.spellId}`, iconId: sb?.icon ?? 0 });
  }
  ui.setIndicatorActive('vitae', vitae.vitaePenalty > 0);
  // CORE.5.b.a - gmVitaeUI::RecvNotice_PlayerDescReceived stores the multiplier WITHOUT auto-opening the panel.
  ui.notifyVitaeChanged(multiplier, false);
}
