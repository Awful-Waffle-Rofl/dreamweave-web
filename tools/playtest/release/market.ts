/**
 * Release check, market cases: the pure part. Chat lines of /bank, /market and the server log, and the rows of the market site.
 * Texts come from ACE aa9d936ae: PlayerCommands.cs (bank), MarketCommands.cs and MarketManager.TryGetVaultEntries.
 * tests/verify-release-market.ts covers it.
 */

/** One Trade Note, in pyreals. */
export const MMD = 250_000;

const num = (s: string): number => Number(s.replace(/,/g, ''));

/** A chat event can carry several lines (the vault and search answers do), and starts with its channel: "(system) ...". */
export const splitLines = (lines: readonly string[]): string[] => lines.flatMap((l) => l.split('\n')).map((l) => l.trim().replace(/^\([a-z]+\)\s+/i, '')).filter((l) => l.length > 0);

/** How many of `name` a vault holds, listed or not. */
export const vaultCount = (entries: readonly VaultEntry[], name: string): number => entries.filter((e) => e.name === name).reduce((n, e) => n + e.count, 0);

/** Banked pyreals from the answer of `/bank`, or null when the line is not there. */
export function parseBank(lines: readonly string[]): number | null {
  for (const l of splitLines(lines).reverse()) {
    const m = /\[BANK\] Pyreals[^:]*:\s*([\d,]+)/.exec(l);
    if (m) return num(m[1]!);
  }
  return null;
}

export interface VaultEntry { entry: number; count: number; name: string; listing: number | null }

/**
 * `/market vault` prints "Item <wcid>" for an entry the vault holds as a count rather than as an object (ACE MarketManager.TryGetVaultEntries:
 * no object and no name of its own). The wcids the cases put in, by the names they are asked for.
 */
export const TEST_ITEMS: Readonly<Record<number, string>> = {
  44: 'Buckler', 45: 'Leather Cap', 93: 'Round Shield', 118: 'Cap', 296: 'Crown', 303: 'Hand Axe', 314: 'Dagger', 350: 'Broad Sword',
  1549: 'Scroll of Armor Other', 20631: 'Prismatic Taper',
};

const itemName = (shown: string): string => TEST_ITEMS[Number(/^Item (\d+)$/.exec(shown)?.[1] ?? NaN)] ?? shown;

/** "Green Garnet" and "GreenGarnet" (the enum name the server sends) are the same material. */
export const sameMaterial = (a: string, b: string): boolean => a.replace(/\s/g, '').toLowerCase() === b.replace(/\s/g, '').toLowerCase();

/** The numbered lines of `/market vault`. */
export function parseVault(lines: readonly string[]): VaultEntry[] {
  const out: VaultEntry[] = [];
  for (const l of splitLines(lines)) {
    const m = /^(?:\[MARKET\] )?(\d+)\. (\d+) x (.+?)(?:\s+\[listed #(\d+), .*\])?$/.exec(l);
    if (m) out.push({ entry: Number(m[1]), count: Number(m[2]), name: itemName(m[3]!), listing: m[4] === undefined ? null : Number(m[4]) });
  }
  return out;
}

/** The listing number of `Listed 2 x Thing at 1 MMD each. Listing #12.` */
export function parseListed(lines: readonly string[]): number | null {
  for (const l of splitLines(lines)) {
    const m = /Listed \d+ x .* Listing #(\d+)\./.exec(l);
    if (m) return Number(m[1]);
  }
  return null;
}

/** The listing numbers `/market search` or `/market mine` answered with. */
export function parseListingIds(lines: readonly string[]): number[] {
  return splitLines(lines).flatMap((l) => { const m = /^(?:\[MARKET\] )?#(\d+)\s/.exec(l); return m ? [Number(m[1])] : []; });
}

/** The server log lines that say money or an item went missing. */
export function lossLines(log: string): string[] {
  return log.split('\n').filter((l) => /(CREDIT|REFUND) LOST|LOST ITEM/.test(l));
}

/** Of the listings `ids`, those the server closed before a sale of them had finished (ACE MarketManager.cs): the race hit its window. */
export function closedBySale(log: string, ids: readonly number[]): number[] {
  const hit = [...log.matchAll(/\[MARKET\] listing (\d+) was already closed when a sale of/g)].map((m) => Number(m[1]));
  return [...new Set(hit)].filter((id) => ids.includes(id));
}

/** The commit a published ACE.Market.dll was built from (`-p:SourceRevisionId=` puts it in the version text), or null. */
export const siteBuild = (dll: string): string | null => /\d+\.\d+\.\d+\+([0-9a-f]{7,40})/.exec(dll)?.[1] ?? null;

/** What appears in `after` that was not in `before`, comparing whole rows (a row repeated across two pages is a repeat). */
export function repeated(before: readonly string[], after: readonly string[]): string[] {
  const seen = new Set(before);
  return after.filter((r) => seen.has(r));
}

/** One side of the race of K-4, from the two answers: what each player was told. */
export type RaceOutcome = 'both' | 'buy-refused' | 'delist-refused' | 'both-refused' | 'unclear';

/** What the site told the buyer: true bought, false refused because the listing was gone, null anything else (no answer, too quickly, ...). */
export function buyAnswer(flash: { success: string | null; error: string | null }): boolean | null {
  if (/Bought/.test(flash.success ?? '')) return true;
  return /no longer available/i.test(flash.error ?? '') ? false : null;
}

/** What `/market delist` told the seller: true taken down, false refused, null not answered (silence, or "too quickly"). */
export function delistAnswer(lines: readonly string[], id: number): boolean | null {
  const text = splitLines(lines).filter((l) => /\[MARKET\]/.test(l)).join(' ');
  if (new RegExp(`Listing #${id} taken down`).test(text)) return true;
  return text === '' || /too quickly/i.test(text) ? null : false;
}

/** One try of the race: each side's FIRST answer. */
export interface RaceTry { bought: boolean | null; delisted: boolean | null }

/** What the tries of a race cannot prove, one line per part; empty when every answer counts and at least one purchase went through. */
export function raceGaps(tries: readonly RaceTry[]): Array<{ label: string; reason: string }> {
  const gaps: Array<{ label: string; reason: string }> = [];
  const of = `of ${tries.length} tries`;
  if (!tries.some((t) => t.bought === true)) gaps.push({ label: 'a purchase went through in the race', reason: `no Buy succeeded in ${tries.length} tries` });
  const buys = tries.filter((t) => t.bought === null).length;
  if (buys > 0) gaps.push({ label: 'every Buy was answered with "Bought" or "no longer available"', reason: `${buys} ${of} had another answer or none` });
  const delists = tries.filter((t) => t.delisted === null).length;
  if (delists > 0) gaps.push({ label: 'every take-down was answered the first time', reason: `${delists} ${of} had no answer or "too quickly"` });
  return gaps;
}

export function raceOutcome(bought: boolean | null, delisted: boolean | null): RaceOutcome {
  if (bought === null || delisted === null) return 'unclear';
  if (bought) return delisted ? 'both' : 'delist-refused';
  return delisted ? 'buy-refused' : 'both-refused';
}

/**
 * The wait before the delist is sent in the next try: longer after the take-down won, shorter after the purchase did. So the tries close in on
 * the moment where the two requests meet, which lies later on a busy PC (fixed waits up to 80 ms once let no purchase through in 14 tries).
 */
export function nextRaceDelayMs(delay: number, outcome: RaceOutcome): number {
  if (outcome === 'buy-refused') return Math.min(1500, Math.round(delay * 1.6 + 10));
  return outcome === 'both' || outcome === 'delist-refused' ? Math.round(delay * 0.7) : delay;
}
