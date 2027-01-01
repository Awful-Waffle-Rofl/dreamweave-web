/** K-3: the bank of both sides is right after an order fill, a cancel and a listing sale (ACE #2959). Private server only. */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { lossLines, MMD, sameMaterial } from '../market.ts';
import { bank, create, deposit, fund, held, list, market, mmd, needRealm, openSite, settled, sitePlayer, toMarketplace } from '../market-steps.ts';

const MATERIAL = 'Green Garnet';
const BAG = 'Salvage (100)';
const ITEM = { wcid: 45, name: 'Leather Cap' };

export const k3: ReleaseCase = {
  id: 'K-3',
  title: 'The bank is right on both sides',
  needs: { clients: ['staff', 'plain'], market: true },
  timeLimitS: 480,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    const realm = needRealm(ctx);
    await fund(ctx, staff, plain, 20);
    await toMarketplace(ctx, staff);
    await deposit(ctx, staff, [await create(ctx, staff, '@cisalvage GreenGarnet'), await create(ctx, staff, `@ci ${ITEM.wcid}`)]);

    const site = await openSite(ctx, realm);
    const buyer = await sitePlayer(site, plain);
    const seller = await sitePlayer(site, staff);

    const s0 = await bank(ctx, staff);
    const b0 = await bank(ctx, plain);
    const bags0 = [await held(ctx, plain, BAG), await held(ctx, staff, BAG)] as const;
    const caps0 = [await held(ctx, plain, ITEM.name), await held(ctx, staff, ITEM.name)] as const;
    const posted = await buyer.postOrder(MATERIAL, 2, 3);
    ctx.require(posted.success, `the order was not posted: ${posted.error}`);
    const b1 = await bank(ctx, plain);
    ctx.check('ordering 2 at 3 MMD takes 6 from the buyer', b0 - b1 === 6 * MMD, `buyer ${mmd(b0)} -> ${mmd(b1)}`);
    const sold = await seller.sellInto(plain.name, MATERIAL, 1);
    ctx.require(sold.success, `the seller could not fill 1: ${sold.error}`);
    const s1 = await bank(ctx, staff);
    ctx.check('filling 1 gives the seller 3', s1 - s0 === 3 * MMD, `"${sold.success}"; seller ${mmd(s0)} -> ${mmd(s1)}`);
    const row = await settled(plain, async () => (await buyer.orders()).find((o) => sameMaterial(o.material, MATERIAL)), (o) => o?.remaining === '1 of 2');
    ctx.require(row?.remaining === '1 of 2', `the order row does not show the fill: ${row?.remaining ?? 'no row'}`);
    const cancelled = await buyer.cancelOrder(MATERIAL);
    await ctx.sleep(1500);
    const b2 = await bank(ctx, plain);
    ctx.check('cancelling gives the buyer 3 back', b2 - b1 === 3 * MMD, `"${cancelled.success ?? cancelled.error}"; buyer ${mmd(b1)} -> ${mmd(b2)}`);

    const id = await list(ctx, staff, ITEM.name, 5);
    const bought = await market(plain, `/market buy ${id}`, /\[MARKET\]/);
    await ctx.sleep(1500);
    const b3 = await bank(ctx, plain);
    const s2 = await bank(ctx, staff);
    ctx.check('/market buy of a 5 MMD listing: buyer -5, seller +5', b2 - b3 === 5 * MMD && s2 - s1 === 5 * MMD, `"${bought.join(' ')}"; buyer ${mmd(b2)} -> ${mmd(b3)}, seller ${mmd(s1)} -> ${mmd(s2)}`);

    const bags1 = [await held(ctx, plain, BAG), await held(ctx, staff, BAG)] as const;
    const caps1 = [await held(ctx, plain, ITEM.name), await held(ctx, staff, ITEM.name)] as const;
    ctx.check('one bag and one cap moved to the buyer: none lost, none doubled', bags1[0] - bags0[0] === 1 && bags0[1] - bags1[1] === 1 && caps1[0] - caps0[0] === 1 && caps0[1] - caps1[1] === 1, `vault (buyer, seller): bags ${bags0.join(', ')} -> ${bags1.join(', ')}; caps ${caps0.join(', ')} -> ${caps1.join(', ')}`);
    ctx.check('money adds up: what the buyer lost, the seller got (no market fee)', b0 - b3 === 8 * MMD && s2 - s0 === 8 * MMD, `buyer ${mmd(b0)} -> ${mmd(b3)}, seller ${mmd(s0)} -> ${mmd(s2)}`);
    ctx.person('the refund to a deleted character is covered by unit tests only');

    const log = realm.log();
    const lost = lossLines(log);
    const seen = log.split('\n').filter((l) => l.includes('[MARKET]')).length;
    ctx.check('no CREDIT LOST or REFUND LOST in the server log', lost.length === 0 && seen > 0, lost.length > 0 ? lost.slice(0, 3).join(' | ') : `none in ${log.split('\n').length} log lines, of which ${seen} carry [MARKET]`);
  },
};
