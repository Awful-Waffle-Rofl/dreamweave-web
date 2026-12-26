/** DreamWeave fork, auto-play: a player's own VTank loot filter (.utl) as the Loot switch uses it. */
import { parseUtlFile, utlToLoot, type LootRule, type UtlRule } from '@ac/shared';

/** A filter ready to loot with. `text`: the file as read (what is stored); `total`: its switched-on rules; `unusable`: how many of those can never be tested here. */
export interface LoadedLootFilter { name: string; text: string; rules: LootRule[]; total: number; unusable: number }
/** `message`: why it was refused, as the panel says it. */
export type LootFilterLoad = { ok: true; filter: LoadedLootFilter } | { ok: false; message: string };

/** Larger files are refused before they are read. */
export const LOOT_FILTER_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Whether a file that parsed was still cut short. The importer refuses a missing line, but a cut inside the last line
 * leaves a shorter value, or a last rule with no requirement, which takes everything.
 */
function cutShort(rules: UtlRule[], text: string, lines: string[]): boolean {
  if (lines[0]!.trim() === 'UTL' && !/^\d+$/.test((lines[2] ?? '').trim())) return true; // no rule count
  if (rules.some((r) => !Number.isInteger(r.action))) return true; // no action line
  return rules.length > 0 && !text.endsWith('\n'); // VTank ends every line
}

/** The filter in a .utl file's text, or why it can't be used. Never throws. */
export function parseLootFilter(name: string, text: string): LootFilterLoad {
  const refuse = (why: string): LootFilterLoad => ({ ok: false, message: `${name} ${why}` });
  try {
    const body = text.replace(/^\uFEFF/, '');
    if (!body.trim()) return refuse('has no loot rules');
    const lines = body.split(/\r?\n/);
    const first = lines[0]!.trim();
    // Versions 1 and up start "UTL"; the oldest files start with the rule count, their first rule's third line "priority;action".
    const headed = first === 'UTL';
    if (!headed && !(/^\d+$/.test(first) && (Number(first) === 0 || /^\s*\d+;\d+/.test(lines[2] ?? '')))) return refuse('is not a VTank loot filter');
    if (headed && Number(lines[1]) > 1) return refuse('is from a newer VTank and can\'t be read');
    let parsed: UtlRule[];
    try { parsed = parseUtlFile(body).rules; } catch { return refuse('is damaged'); }
    if (cutShort(parsed, body, lines)) return refuse('is damaged');
    if (!parsed.length) return refuse('has no loot rules');
    const rules = utlToLoot(parsed).value;
    const on = rules.filter((r) => !r.disabled);
    if (!on.length) return refuse('has no loot rules switched on');
    const unusable = on.filter((r) => r.match.unsupported);
    if (unusable.length === on.length) {
      const why = unusable[0]!.match.unsupported;
      return refuse(on.length === 1
        ? `can't be used: its only switched-on rule can't be tested here (${why})`
        : `can't be used: none of its ${on.length} switched-on rules can be tested here (the first: ${why})`);
    }
    return { ok: true, filter: { name, text, rules, total: on.length, unusable: unusable.length } };
  } catch {
    return refuse('can\'t be read');
  }
}

/** Reads a picked file (Windows-1252, as VTank writes it; UTF-8 when it starts with that mark) into a filter, or says why it can't be used. Never throws. */
export async function loadLootFilterFile(file: { name: string; size: number; arrayBuffer(): Promise<ArrayBuffer> }): Promise<LootFilterLoad> {
  if (file.size > LOOT_FILTER_MAX_BYTES) return { ok: false, message: `${file.name} is over 5 MB` };
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    // An editor's "UTF-8 with BOM" file says what it is; the decoder takes the mark off.
    const utf8 = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    return parseLootFilter(file.name, new TextDecoder(utf8 ? 'utf-8' : 'windows-1252').decode(bytes));
  } catch {
    return { ok: false, message: `${file.name} couldn't be read` };
  }
}
