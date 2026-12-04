/**
 * DreamWeave fork, auto-play: the swing height is the player's own (owner ruling 2026-12-04: "use my bar's height too").
 *
 * VirindiTank's macro sends every swing at its DefaultMeleeAttackHeight setting, and AgentApi.attack otherwise picks a
 * height itself: the one that reached this kind of creature before, else a Low swing at a creature under half your height
 * (attackHeightForSize), else the combat bar's. The auto profile sets DreamWeaveBarHeight, which makes the macro ask for
 * 'bar': AgentApi.attack then takes the combat bar's attack height, read again at every send, and skips both of those
 * (the owner accepted losing the small-creature Low swing). Together with AutoAttackPower off (attackPower.ts) the whole
 * attack bar is the player's. With the setting absent every routine swings as before.
 */

/** The auto-play flag, read straight from the settings (any case): VTank's opt() throws for names it does not know. */
export function barHeightEnabled(settings: Record<string, string | number | boolean>): boolean {
  return Object.entries(settings).some(([k, v]) => k.toLowerCase() === 'dreamweavebarheight' && v === true);
}
