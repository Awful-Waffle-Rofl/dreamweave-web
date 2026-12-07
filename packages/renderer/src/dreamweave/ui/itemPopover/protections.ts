/**
 * Splits one armor resistance line from the item examine text into its parts.
 *
 * The builder (`ItemAppraisalText.ts`, `ShowArmorMods` through `damageResistanceToString`) prints each row as
 *   "<Label>: <Adjective>  (<number>)"            for a normal modifier, or
 *   "<Sentence>  (<number>)"                      when the modifier is negative (a fixed sentence per type).
 * Both forms end with two spaces and the number in parentheses. The label is not in the negative form, so the
 * element is returned as metadata and the view names it; every string field is a substring of the line.
 */

export type ElementKind = 'slash' | 'pierce' | 'bludgeon' | 'cold' | 'fire' | 'acid' | 'electric' | 'nether';

export interface ProtectionParts {
  element: ElementKind;
  /** "Poor", "Average", ... or null when the line carries none. */
  adjective: string | null;
  /** The negative-modifier sentence, or null for a normal row. */
  sentence: string | null;
  /** The number inside the parentheses, with its sign. */
  value: string;
}

const LABELS: Readonly<Record<string, ElementKind>> = {
  Slashing: 'slash', Piercing: 'pierce', Bludgeoning: 'bludgeon', Cold: 'cold',
  Fire: 'fire', Acid: 'acid', Electric: 'electric', Nether: 'nether',
};

/** DamageResistanceToString's negative-modifier sentences (appraisalFormat.ts RESIST_NEGATIVE). */
const NEGATIVE: Readonly<Record<string, ElementKind>> = {
  'Your armor will rend and slash you if hit.': 'slash',
  'Your armor will cave in and pierce you if hit.': 'pierce',
  'Your armor will shatter and bruise you if hit.': 'bludgeon',
  'Your armor is unnaturally cold.': 'cold',
  'Your armor is flammable.': 'fire',
  'Your armor itches and burns your skin.': 'acid',
  'Your armor is extremely conductive.': 'electric',
  'Your armor is infused with shadow.': 'nether',
};

const LABEL_ALT = Object.keys(LABELS).join('|');
const NORMAL = new RegExp(`^(${LABEL_ALT}): (No|Poor|Below Average|Average|Above Average|Excellent|Unparalleled)?  \\((-?\\d+)\\)$`);
const SENTENCE_NUMBER = /^(.+?)  \((-?\d+)\)$/;

/** True when the line is a resistance row in either form. */
export function isProtectionLine(text: string): boolean {
  return splitProtection(text) !== null;
}

export function splitProtection(text: string): ProtectionParts | null {
  const line = text.trim();
  const n = NORMAL.exec(line);
  if (n) return { element: LABELS[n[1]], adjective: n[2] ?? null, sentence: null, value: n[3] };
  const s = SENTENCE_NUMBER.exec(line);
  if (s && NEGATIVE[s[1]] !== undefined) return { element: NEGATIVE[s[1]], adjective: null, sentence: s[1], value: s[2] };
  return null;
}
