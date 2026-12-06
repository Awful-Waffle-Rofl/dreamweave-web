/**
 * Splits the item "Use" string into the item's own use text and the server's detail blocks.
 *
 * The server writes the string in ACE `AppraiseInfo.WritePropertyDetails`:
 *   [ownUse + "\n\n"] + "Property Details:\n" + lines.join("\n")
 *   then, optionally, "\n\n" + "Weapon Mods:\n" + lines.join("\n")
 * Either block may be absent (a Weapon Mods block alone starts the string, or follows the own text), and
 * there is no padding around the whole. Every line the writer produces starts with "- ".
 *
 * The split is safe by construction: a string without a header becomes `own` whole, a line without the
 * "- " prefix stays a bullet exactly as sent, and `raw` always carries the input untouched. Blank lines inside a
 * block are skipped, so every non-whitespace character of the input appears in `own`, a block title or a bullet
 * (the "- " prefix and the header colon are the only characters not carried over); `raw` keeps the whitespace.
 */

export type UseBlockTitle = 'Property Details' | 'Weapon Mods';

export interface UseBlock {
  title: UseBlockTitle;
  bullets: string[];
}

export interface SplitUse {
  /** The item's own use text, or null when there is none. */
  own: string | null;
  /** Detail blocks in the order the server writes them. */
  blocks: UseBlock[];
  /** The input, unchanged. */
  raw: string;
}

const BULLET_PREFIX = '- ';
const SEPARATOR = '\n\n';

/** Index of the LAST header for `title` at or before `maxStart` that sits at text start or after a blank line; -1 when none. */
function lastHeader(text: string, title: UseBlockTitle, maxStart: number): number {
  const marker = `${title}:\n`;
  let at = text.lastIndexOf(marker, maxStart);
  while (at >= 0) {
    if (at === 0 || text.startsWith(SEPARATOR, at - SEPARATOR.length)) return at;
    at = text.lastIndexOf(marker, at - 1);
  }
  return -1;
}

function toBullets(body: string): string[] {
  const out: string[] = [];
  for (const line of body.split('\n')) {
    if (line.trim() === '') continue;
    if (line.startsWith(BULLET_PREFIX) && line.slice(BULLET_PREFIX.length).trim() !== '') out.push(line.slice(BULLET_PREFIX.length));
    else out.push(line);
  }
  return out;
}

export function splitUseText(use: string | undefined): SplitUse {
  const raw = use ?? '';
  if (raw === '') return { own: null, blocks: [], raw };

  const modsMarker = 'Weapon Mods:\n';
  const detailsMarker = 'Property Details:\n';

  // The writer puts the details block first and the mods block after it, so find details first and accept a
  // mods header only AFTER it. A "Weapon Mods:" phrase in the item's own text (before the real details block) is prose.
  const detailsAt = lastHeader(raw, 'Property Details', raw.length);
  const lastMods = lastHeader(raw, 'Weapon Mods', raw.length);
  const modsAt = detailsAt >= 0 && lastMods < detailsAt ? -1 : lastMods;

  if (modsAt < 0 && detailsAt < 0) return { own: raw, blocks: [], raw };

  const firstHeader = detailsAt >= 0 ? detailsAt : modsAt;
  const ownText = firstHeader > 0 ? raw.slice(0, firstHeader - SEPARATOR.length) : '';

  const blocks: UseBlock[] = [];
  if (detailsAt >= 0) {
    const end = modsAt >= 0 ? modsAt - SEPARATOR.length : raw.length;
    blocks.push({ title: 'Property Details', bullets: toBullets(raw.slice(detailsAt + detailsMarker.length, end)) });
  }
  if (modsAt >= 0) {
    blocks.push({ title: 'Weapon Mods', bullets: toBullets(raw.slice(modsAt + modsMarker.length)) });
  }
  return { own: ownText === '' ? null : ownText, blocks, raw };
}
