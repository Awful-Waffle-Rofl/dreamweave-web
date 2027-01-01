// The pure parts of the release check's market cases (tools/playtest/release/market*.ts): chat and log parsing, the race tally and the
// realm hold read from the environment. The lines are the server's own texts (ACE aa9d936ae); no server, browser or site is used.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CASES } from '../tools/playtest/release/cases/index.ts';
import { buyAnswer, closedBySale, delistAnswer, lossLines, parseBank, parseListed, parseListingIds, parseVault, nextRaceDelayMs, raceGaps, raceOutcome, repeated, sameMaterial, siteBuild, splitLines, vaultCount, type RaceTry } from '../tools/playtest/release/market.ts';
import { realmControl } from '../tools/playtest/release/market-realm.ts';

describe('release market: chat lines', () => {
  it('reads the banked pyreals, the newest line winning', () => {
    const line = '[BANK] Pyreals (shared by every character on this account): 4,750,000 (19 MMD)';
    expect(parseBank(['[BANK] Pyreals (shared by every character on this account): 5 (0 MMD)', line, '[BANK] Luminance: 7'])).toBe(4_750_000);
    expect(parseBank(['[BANK] Luminance: 7'])).toBeNull();
  });

  it('reads the vault list, one chat message with many lines', () => {
    const text = '(system) [MARKET] Your vault:\n1. 1 x Salvage (100)\n2. 98 x Prismatic Taper  [listed #7, 2 at 1,000 MMD]\nUse /market list <entry#> <price> [count] to sell one.';
    expect(parseVault([text])).toEqual([
      { entry: 1, count: 1, name: 'Salvage (100)', listing: null },
      { entry: 2, count: 98, name: 'Prismatic Taper', listing: 7 },
    ]);
  });

  it('strips the chat channel, so a line can be matched from its start, and counts a vault by name', () => {
    expect(splitLines(['(system) [MARKET] Your vault:\n1. 8 x Salvage (100)'])).toEqual(['[MARKET] Your vault:', '1. 8 x Salvage (100)']);
    expect(parseListingIds(['(system) #4  1 x Leather Cap  5 MMD each  (+Seller)'])).toEqual([4]);
    const entries = parseVault(['(system) [MARKET] Your vault:\n1. 8 x Salvage (100)\n2. 2 x Cap\n3. 1 x Salvage (100)  [listed #3, 1 at 5 MMD]']);
    expect(vaultCount(entries, 'Salvage (100)')).toBe(9);
    expect(vaultCount(entries, 'Crown')).toBe(0);
  });

  it('knows a counted entry by its wcid and a material with or without its space', () => {
    expect(parseVault(['1. 100 x Item 20631\n2. 1 x Item 999999'])).toMatchObject([{ name: 'Prismatic Taper', count: 100 }, { name: 'Item 999999' }]);
    expect(sameMaterial('GreenGarnet', 'Green Garnet')).toBe(true);
    expect(sameMaterial('Garnet', 'Green Garnet')).toBe(false);
  });

  it('reads the new listing number and the numbers of a search', () => {
    expect(parseListed(['[MARKET] Listed 1 x Crown at 1,000 MMD each. Listing #12.'])).toBe(12);
    expect(parseListed(['[MARKET] You are using market commands too quickly.'])).toBeNull();
    expect(parseListingIds(["[MARKET] Listings matching 'cap':\n#4  1 x Leather Cap  5 MMD each  (+Seller)\n#19  1 x Cap  1 MMD each  (+Seller)"])).toEqual([4, 19]);
  });

  it('finds lost money in a server log and nothing in a clean one', () => {
    expect(lossLines('a\n2026 ERROR [MARKET] CREDIT LOST on fill 3\n[MARKET] REFUND LOST closing order 1\n[MARKET] LOST ITEM RISK on fill 4\n[MARKET] listing 2 expired')).toHaveLength(3);
    expect(lossLines('[MARKET] listing 2 expired')).toEqual([]);
  });
});

describe('release market: paging and the delist race', () => {
  it('names a row that page 2 repeats', () => {
    expect(repeated(['3', '2', '1'], ['1', '0'])).toEqual(['1']);
    expect(repeated(['3', '2'], ['1'])).toEqual([]);
  });

  it('tells the four answers apart and never guesses', () => {
    expect(raceOutcome(true, true)).toBe('both');
    expect(raceOutcome(false, true)).toBe('buy-refused');
    expect(raceOutcome(true, false)).toBe('delist-refused');
    expect(raceOutcome(false, false)).toBe('both-refused');
    expect(raceOutcome(null, true)).toBe('unclear');
  });
  it('closes in on the moment where the purchase and the take-down meet, on a fast and on a busy PC', () => {
    for (const edge of [15, 90, 400]) {
      let delay = 0;
      const won = [...Array(14).keys()].map(() => {
        const outcome = delay >= edge ? 'both' as const : 'buy-refused' as const;
        delay = nextRaceDelayMs(delay, outcome);
        return outcome;
      });
      expect(won.filter((o) => o === 'both').length, `edge ${edge} ms`).toBeGreaterThanOrEqual(3);
      expect(won.slice(7).filter((o) => o === 'buy-refused').length, `edge ${edge} ms`).toBeGreaterThanOrEqual(2);
    }
    expect(nextRaceDelayMs(40, 'unclear')).toBe(40);
    expect(nextRaceDelayMs(1400, 'buy-refused')).toBe(1500);
  });
});

describe('release market: the verdict on the race', () => {
  const tries = (n: number, t: RaceTry): RaceTry[] => Array.from({ length: n }, () => t);
  const labels = (t: RaceTry[]): string[] => raceGaps(t).map((g) => g.label);

  it('does not pass a race in which no purchase ever went through', () => {
    expect(labels(tries(14, { bought: false, delisted: true }))).toEqual(['a purchase went through in the race']);
  });

  it('passes a race with purchases and refusals, every answer counted', () => {
    expect(raceGaps([...tries(9, { bought: false, delisted: true }), ...tries(5, { bought: true, delisted: true })])).toEqual([]);
  });

  it('does not count a try whose buy or take-down was not answered', () => {
    const good = tries(3, { bought: true, delisted: true });
    expect(labels([...good, { bought: null, delisted: true }])).toEqual(['every Buy was answered with "Bought" or "no longer available"']);
    expect(labels([...good, { bought: false, delisted: null }])).toEqual(['every take-down was answered the first time']);
  });

  it('takes only "no longer available" for a refused buy', () => {
    expect(buyAnswer({ success: 'Bought 1 x Prismatic Taper for 1 MMD.', error: null })).toBe(true);
    expect(buyAnswer({ success: null, error: 'That listing is no longer available. Someone else may have bought it.' })).toBe(false);
    expect(buyAnswer({ success: null, error: 'You are doing that too quickly. Wait 1 second(s) and try again.' })).toBeNull();
    expect(buyAnswer({ success: null, error: 'Please sign in again.' })).toBeNull();
    expect(buyAnswer({ success: null, error: null })).toBeNull();
  });

  it('tells a refused take-down from an unanswered one', () => {
    expect(delistAnswer(['(system) [MARKET] Listing #7 taken down.'], 7)).toBe(true);
    expect(delistAnswer(['(system) [MARKET] That is not your listing.'], 7)).toBe(false);
    expect(delistAnswer(['(system) [MARKET] You are using market commands too quickly.'], 7)).toBeNull();
    expect(delistAnswer([], 7)).toBeNull();
  });

  it('counts the raced listings the server closed under a sale, each once', () => {
    const line = (id: number): string => `INFO : [MARKET] listing ${id} was already closed when a sale of 1 finished; the count is recorded`;
    expect(closedBySale([line(10), line(10), line(16), line(99)].join('\n'), [10, 16, 17])).toEqual([10, 16]);
  });

  it('reads the commit a published site was built from', () => {
    expect(siteBuild('\0junk1.0.0+9ab927198003a08627c9f4d0ceb0d25aa0b621a0\0')).toBe('9ab927198003a08627c9f4d0ceb0d25aa0b621a0');
    expect(siteBuild('\0junk1.0.0\0/work/release-9ab9271/obj')).toBeNull();
  });
});

describe('release market: the private server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-market-'));
  const file = (name: string, text: string): string => { writeFileSync(join(dir, name), text); return join(dir, name); };
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    AC_REALM_MARKET_URL: 'http://127.0.0.1:1', AC_REALM_MARKET_KEY_FILE: file('key', 'k\n'), AC_REALM_CONTROL: 'http://127.0.0.1:2',
    AC_REALM_MYSQL: '/bin/echo', AC_REALM_INFO: file('realm.json', JSON.stringify({ servers: [{ shardSchema: 'ace_shard' }] })), AC_REALM_LOG: file('ace.log', 'x\n'),
  };

  it('is null outside a realm, so a market case is blocked there', () => {
    expect(realmControl({})).toBeNull();
    expect(realmControl({ ...env, AC_REALM_CONTROL: undefined })).toBeNull();
  });

  it('reads the key and aims SQL at the realm shard', () => {
    const r = realmControl(env)!;
    expect(r.apiKey).toBe('k');
    expect(r.sql('SELECT 1')).toEqual([['-N -B ace_shard -e SELECT 1']]);
  });

  it('has the five market cases registered in order', () => {
    expect(CASES.filter((c) => c.id.startsWith('K-')).map((c) => c.id)).toEqual(['K-1', 'K-2', 'K-3', 'K-4', 'K-5']);
    expect(CASES.filter((c) => c.id.startsWith('K-')).every((c) => c.needs.market)).toBe(true);
  });
});
