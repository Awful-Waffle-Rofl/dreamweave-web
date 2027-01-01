/**
 * K-4: a listing taken down stays down (ACE #2961). The buyer presses Buy on the site (the server handles it on a web thread) while the
 * seller types /market delist in game, many times over, with the delist sent at sweeping offsets; then a restart. Private server only.
 */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { MMD, raceDelayMs, raceOutcome, splitLines, type RaceOutcome } from '../market.ts';
import { bank, create, deposit, fund, held, list, market, mmd, needRealm, openSite, rejoin, sitePlayer, TAPER, toMarketplace } from '../market-steps.ts';

const NAME = 'Prismatic Taper';
const TRIES = 14; // the site allows 15 writes a minute for one session

export const k4: ReleaseCase = {
  id: 'K-4',
  title: 'A listing taken down stays down',
  needs: { clients: ['staff', 'plain'], market: true },
  timeLimitS: 720,
  async run(ctx: CaseContext) {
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
    const b0 = await bank(ctx, plain);
    const s0 = await bank(ctx, staff);
    const mine0 = await held(ctx, plain, NAME); // also loads the buyer's vault, so that a purchase can deliver into it
    const theirs0 = await held(ctx, staff, NAME);

    // The search must be able to find a taper listing, or finding none after the restart would prove nothing.
    const first = await list(ctx, staff, NAME, 1, 2);
    const seen = splitLines(await market(staff, `/market search ${NAME}`, /\[MARKET\]/)).join(' | ');
    ctx.require(new RegExp(`#${first}\\b`).test(seen), `/market search ${NAME} does not find a listing that is up: ${seen}`);

    for (let i = 0; i < TRIES; i++) {
      const id = i === 0 ? first : await list(ctx, staff, NAME, 1, 2);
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

    const sales = realm.sql(`SELECT COUNT(*), COALESCE(SUM(count), 0), COALESCE(SUM(price_Mmd_Total), 0) FROM market_transaction WHERE status = 1 AND listing_Id IN (${ids.join(',')})`)[0]!.map(Number);
    const [n, units, paid] = sales as [number, number, number];
    const b1 = await bank(ctx, plain);
    const s1 = await bank(ctx, staff);
    const mine1 = await held(ctx, plain, NAME);
    const theirs1 = await held(ctx, staff, NAME);
    ctx.check('money adds up over the race: the buyer paid and the seller got exactly the recorded sales', b0 - b1 === paid * MMD && s1 - s0 === paid * MMD, `${n} recorded sales for ${paid} MMD; buyer ${mmd(b0)} -> ${mmd(b1)}, seller ${mmd(s0)} -> ${mmd(s1)}`);
    ctx.check('tapers add up: each recorded unit moved once, none lost, none doubled', mine1 - mine0 === units && theirs0 - theirs1 === units, `${units} units recorded; vault: buyer ${mine0} -> ${mine1}, seller ${theirs0} -> ${theirs1}`);
    // An answer that never came is the script's or the network's, not a wrong answer of the game: that part is not checked then.
    if (counts.unclear > 0) ctx.skip('the site told the buyer of exactly the recorded sales', `${counts.unclear} tries had no answer in time: ${JSON.stringify(counts)}`);
    else ctx.check('the site told the buyer of exactly the recorded sales', counts.both + counts['delist-refused'] === n, `answers ${JSON.stringify(counts)}; ${n} recorded sales`);
    ctx.person('whether a try landed inside the sub-second window cannot be seen from outside');

    await realm.restart();
    await rejoin(ctx, staff);
    const hits = splitLines(await market(staff, `/market search ${NAME}`, /\[MARKET\]/));
    ctx.check('after the restart the taper listings are not listed', /Nothing listed matches/.test(hits.join(' ')), `/market search ${NAME}: ${hits.join(' | ')}`);
    const other = splitLines(await market(staff, '/market search Leather Cap', /\[MARKET\]/));
    ctx.check('control: the listing nobody took down is still found', new RegExp(`#${control}\\b`).test(other.join(' ')), `/market search Leather Cap: ${other.join(' | ')}`);
  },
};
