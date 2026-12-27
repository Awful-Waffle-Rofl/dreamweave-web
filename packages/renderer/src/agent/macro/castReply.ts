/**
 * What the server's reply to one of the macro's casts says (AgentApi.cast's
 * message: a head line, then the chat lines that followed the cast). VTank
 * counts a cast only on its success line and treats a resist, a fizzle or no
 * answer at all as not landed, so the spell is tried again (MOSS
 * SpellCastTracker / CombatResultText, DebuffScheduler.Observe; facts only).
 *
 * The wording is the same on every server we support:
 * - success: "You cast {spell} on {target}" with an optional ", refreshing …",
 *   ", surpassing …" or ", but it is surpassed by …" (ACE
 *   WorldObject_Magic.CreateEnchantment; GDLE / AC1999 and ClassicDereth
 *   SpellcastingManager_Effects.cpp). ClassicACE ends it with a full stop and may name
 *   a metaspell first: "You quickcast extended Imperil Other I on Drudge Skulker."
 *   (WorldObject_Magic.CreateEnchantment, NameWithMetaspellAdjectivesWithoutQuickcast).
 *   An item buff cast on yourself is redirected to each worn piece, one line
 *   per piece naming it (ACE TryCastSpell_WithRedirects).
 * - resist: "{target} resists your spell" (ACE WorldObject_Magic.TryResistSpell;
 *   AC1999 SpellcastingManager_Effects.cpp:606/653; ClassicDereth / Seedsow the same).
 * - immune: "You fail to affect {target} with {spell}" (ACE Player_Magic NonProjectileMagicImmune).
 * - components: WeenieError 0x0400 "You don't have all the components for this
 *   spell." (ACE Player_Magic.HasComponentsForSpell; AC1999 WERROR_MAGIC_MISSING_COMPONENTS),
 *   or the client's own pre-check "You do not have all of this spell's components".
 */
import type { AgentResult } from '../types.ts';

/** The server (or the client's pre-check) refused a cast for missing components. */
export const COMPONENTS_MISSING = /don't have all the components|do not have all of this spell's components/i;

/**
 * The server refused the cast because the spell is not in your book: WeenieError 0x03FE "You don't know that spell!"
 * (GDLE / Seedsow and the AC1999 server: SpellcastingManager TryBeginCast, WERROR_MAGIC_UNLEARNED_SPELL when
 * !IsSpellKnown). Never worth retrying: AgentApi drops the spell from the client's spellbook (AgentHost.spellNotKnown).
 */
export const SPELL_NOT_KNOWN = /you don't know that spell/i;

/**
 * ACE's answer to the same: UseDone MagicInvalidSpellType with no word in chat (Player_Magic HandleActionCastTargetedSpell).
 * `refusals` are the cast's use-failed lines, `said` its chat. Two other uses of the code say why in chat just before it, and
 * there the spell is in the book: ACE's "... spell not implemented, yet!" (ValidateSpell) and the AC1999 server's untrained school.
 */
export function refusedAsUnknown(refusals: readonly string[], said: readonly string[]): boolean {
  return refusals.some((l) => /\bMagicInvalidSpellType\b/.test(l)) && !said.some((l) => /not trained in that skill|spell not implemented/i.test(l));
}

/** Reply lines that mean the spell did not take on its target. */
export const CAST_NOT_LANDED = /resists your spell|you fail to affect|is an invalid target|fizzle|don't have|do not have|don't know that spell|can't|cannot|not enough|unable|refuse|too busy|out of range/i;

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** "You cast" and ClassicACE's metaspell words before the spell's name. */
const YOU_CAST = 'You (?:quick)?cast (?:(?:delayed|extended|enchained|maximized|empowered) )*';

/** The chat lines of a cast result (its head line dropped), trimmed. */
export function castReplyLines(res: AgentResult): string[] {
  return res.message.split('\n').slice(1).map((l) => l.trim()).filter(Boolean);
}

/**
 * A refusal that passes by itself: busy with another action (YoureTooBusy 0x1D: ACE Player_Magic VerifyBusy, a stance change
 * still going), in the air (YouCantDoThatWhileInTheAir 0x4EB, or AgentApi's own wait for the ground), or a cast broken by
 * movement (ACE Player_Magic DoCastSpell_Inner: this line, with no code or with the fizzle's).
 */
const REFUSAL_PASSES = /you're too busy|in the air|movement disrupted spell casting/i;
/** A recharge spell's success line: "You cast Heal Self I and restore 20 points of your health.", "With Heal Other I you restore ...". */
const RECHARGE_LANDED = /^you (?:quick)?cast\b|\byou restore [\d,]+ points? of\b/i;

/** How a recharge cast ended; 'unknown': a fizzle, or no answer. */
export function rechargeCastEnd(res: AgentResult): 'landed' | 'passing' | 'lasting' | 'unknown' {
  if (castReplyLines(res).some((l) => RECHARGE_LANDED.test(l))) return 'landed';
  // Before `ok`: broken by movement, the line alone comes back as a cast that went out.
  if (REFUSAL_PASSES.test(res.message)) return 'passing';
  return res.ok || /fizzle/i.test(res.message) ? 'unknown' : 'lasting';
}

/** Whether the server confirmed `spellName` went on: its "You cast …" line, and no resist / failure line. */
export function castConfirmed(res: AgentResult, spellName: string): boolean {
  if (!res.ok) return false;
  const lines = castReplyLines(res);
  if (lines.some((l) => CAST_NOT_LANDED.test(l))) return false;
  const re = new RegExp(`^${YOU_CAST}${esc(spellName)}(?: on |\\b)`, 'i');
  return lines.some((l) => re.test(l));
}

/**
 * The targets the server named in its success lines for `spellName` ("You
 * cast Acid Bane on Leather Coat, refreshing Acid Bane" → "Leather Coat");
 * "yourself" is left out.
 */
export function castTargetsNamed(res: AgentResult, spellName: string): string[] {
  if (!res.ok) return [];
  const re = new RegExp(`^${YOU_CAST}${esc(spellName)} on (.+?)(?:, (?:refreshing|surpassing|but it is surpassed by) .*)?\\.?$`, 'i');
  const out: string[] = [];
  for (const l of castReplyLines(res)) {
    const m = re.exec(l);
    if (m && !/^yourself$/i.test(m[1])) out.push(m[1]);
  }
  return out;
}
