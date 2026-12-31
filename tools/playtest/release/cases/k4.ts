/**
 * K-4: a listing taken down stays down (ACE #2961). The buyer presses Buy on the site (the server handles it on a web thread) while the
 * seller types /market delist in game, many times over, with the delist sent at sweeping offsets; then a restart. Private server only.
 */
import type { ReleaseCase } from '../lib.ts';
import { raceDelayMs, raceOutcome, splitLines, type RaceOutcome } from '../market.ts';
import { create, deposit, fund, list, market, needRealm, openSite, rejoin, sitePlayer, TAPER, toMarketplace } from '../market-steps.ts';

const NAME = 'Prismatic Taper';
const TRIES = 14; // the site allows 15 writes a minute for one session

export const k4: ReleaseCase = {
  id: 'K-4',
  title: 'A listing taken down stays down',
  needs: { clients: ['staff', 'plain'], market: true },
  timeLimitS: 720,
  async run(ctx) {
    const { staff, plain } = ctx;
    const realm = needRealm(ctx);
    await fund(ctx, staff, plain, TRIES + 2);
    await toMarketplace(ctx, staff);
    await deposit(ctx, staff, [await create(ctx, staff, `@ci ${TAPER} 100`), await create(ctx, staff, '@ci 45')]);
    // The control: a listing nobody takes down must still be there after the restart.
    const control = await list(ctx, staff, 'Leather Cap', 1000);

    const site = await openSite(ctx, realm);
    const buyer = await sitePlayer(site, plain);
    const ids: number[] = [];
    const counts: Record<RaceOutcome, number> = { both: 0, 'buy-refused': 0, 'delist-refused': 0, 'both-refused': 0, unclear: 0 };
    const samples: string[] = [];

    for (let i = 0; i < TRIES; i++) {
      const id = await list(ctx, staff, NAME, 1, 2);
      ids.push(id);
      const press = await buyer.armBuy(id, 1);
      await staff.sleep(1100); // the market command cooldown
      const since = await staff.mark();
      const delay = raceDelayMs(i);
      const [flash] = await Promise.all([press(), (async () => { await new Promise((r) => setTimeout(r, delay)); await staff.raw.sendRaw(`/market delist ${id}`); })()]);
      const answer = await staff.waitLine(/\[MARKET\]/, since, 8000);
      const bought = flash.success ? /Bought/.test(flash.success) : flash.error ? false : null;
      const delisted = answer.line === null ? null : new RegExp(`Listing #${id} taken down`).test(answer.line);
      const outcome = raceOutcome(bought, delisted);
      counts[outcome]++;
      samples.push(`#${id} +${delay}ms ${outcome}${flash.error ? ` (${flash.error})` : ''}`);
      await ctx.sleep(1500);
    }
    ctx.log(`race: ${samples.join('; ')}`);

    const rows = realm.sql(`SELECT id, status FROM market_listing WHERE id IN (${ids.join(',')}) AND status = 0`);
    ctx.check('no raced listing is left Active in the database', rows.length === 0, rows.length === 0 ? `${ids.length} listings, none Active; answers: ${JSON.stringify(counts)}` : `still Active: ${rows.map((r) => r[0]).join(', ')}`);

    await realm.restart();
    await rejoin(ctx, staff);
    const hits = splitLines(await market(staff, `/market search ${NAME}`, /\[MARKET\]/));
    ctx.check('after the restart the taper listings are not listed', /Nothing listed matches/.test(hits.join(' ')), `/market search ${NAME}: ${hits.join(' | ')}`);
    const other = splitLines(await market(staff, '/market search Leather Cap', /\[MARKET\]/));
    ctx.check('control: the listing nobody took down is still found', new RegExp(`#${control}\\b`).test(other.join(' ')), `/market search Leather Cap: ${other.join(' | ')}`);
  },
};
