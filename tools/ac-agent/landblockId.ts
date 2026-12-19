/**
 * A landblock id as the ACE quest guides write it (QuestGuideCatalog.AsCellNumber): a string `0x...` is hex, a bare digit string is DECIMAL. Anything else
 * (empty, a sign, a fraction, text) and anything past a landblock id (above 0xFFFF) is NaN, so a caller drops it or fails loudly rather than guess a base.
 * Shared by the playtest planner (the guide's landblockSets) and the ac_travel tool (`arrive_in`), so both read one string the same way the server does.
 */
export function parseLandblockId(text: string): number {
  const s = text.trim();
  const n = /^0x[0-9a-f]+$/i.test(s) ? Number.parseInt(s.slice(2), 16) : /^\d+$/.test(s) ? Number(s) : Number.NaN;
  return Number.isInteger(n) && n >= 0 && n <= 0xffff ? n : Number.NaN;
}
