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

/** The numbered lines of `/market vault`. */
export function parseVault(lines: readonly string[]): VaultEntry[] {
  const out: VaultEntry[] = [];
  for (const l of splitLines(lines)) {
    const m = /^(?:\[MARKET\] )?(\d+)\. (\d+) x (.+?)(?:\s+\[listed #(\d+), .*\])?$/.exec(l);
    if (m) out.push({ entry: Number(m[1]), count: Number(m[2]), name: m[3]!, listing: m[4] === undefined ? null : Number(m[4]) });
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

/** The server log lines that say money went missing. */
export function lossLines(log: string): string[] {
  return log.split('\n').filter((l) => /(CREDIT|REFUND) LOST/.test(l));
}

/** What appears in `after` that was not in `before`, comparing whole rows (a row repeated across two pages is a repeat). */
export function repeated(before: readonly string[], after: readonly string[]): string[] {
  const seen = new Set(before);
  return after.filter((r) => seen.has(r));
}

/** One side of the race of K-4, from the two answers: what each player was told. */
export type RaceOutcome = 'both' | 'buy-refused' | 'delist-refused' | 'both-refused' | 'unclear';

export function raceOutcome(bought: boolean | null, delisted: boolean | null): RaceOutcome {
  if (bought === null || delisted === null) return 'unclear';
  if (bought) return delisted ? 'both' : 'delist-refused';
  return delisted ? 'buy-refused' : 'both-refused';
}

/** The wait before the delist is sent in try `i`, so that the two requests sweep past each other. */
export const raceDelayMs = (i: number): number => [0, 5, 10, 20, 35, 55, 80][i % 7]!;
