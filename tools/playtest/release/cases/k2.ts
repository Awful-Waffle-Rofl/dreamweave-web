/** K-2: add more units to an open Wanted order (ACE #2951, market #203). Private server only; drives the market pages. */
import type { ReleaseCase } from '../lib.ts';
import { MMD } from '../market.ts';
import { BAG_NAME, bank, deposit, create, fund, mmd, needRealm, openSite, sitePlayer, toMarketplace } from '../market-steps.ts';

const MATERIAL = 'Green Garnet';
const TOO_MANY = 'That is more than one order may have open at once. Nothing was charged. Try a smaller number.';

export const k2: ReleaseCase = {
  id: 'K-2',
  title: 'Add more to a Wanted order',
  needs: { clients: ['staff', 'plain'], market: true },
  timeLimitS: 600,
  async run(ctx) {
    const { staff, plain } = ctx;
    const realm = needRealm(ctx);
    await fund(ctx, staff, plain, 20);
    await toMarketplace(ctx, staff);
    const bags: number[] = [];
    for (let i = 0; i < 8; i++) bags.push(await create(ctx, staff, '@cisalvage GreenGarnet'));
    await deposit(ctx, staff, bags);
    ctx.log(`8 ${BAG_NAME} of ${MATERIAL} in the seller's vault`);

    const site = await openSite(ctx, realm);
    const buyer = await sitePlayer(site, plain);
    const seller = await sitePlayer(site, staff);
    const order = async () => (await buyer.orders()).find((o) => o.material === MATERIAL);
    const expiresAt = (): string => realm.sql("SELECT expires_At FROM market_buy_order WHERE status = 0 ORDER BY id DESC LIMIT 1")[0]?.[0] ?? '';

    const b0 = await bank(ctx, plain);
    const posted = await buyer.postOrder(MATERIAL, 10, 1);
    const b1 = await bank(ctx, plain);
    ctx.check('an order for 10 bags at 1 MMD is posted and 10 MMD held', !!posted.success && b0 - b1 === 10 * MMD, `"${posted.success ?? posted.error}"; bank ${mmd(b0)} -> ${mmd(b1)}`);
    ctx.require(posted.success, `the order was not posted: ${posted.error}`);

    const sold = await seller.sellInto(plain.name, MATERIAL, 8);
    ctx.require(sold.success, `the seller could not sell 8: ${sold.error}`);
    await ctx.sleep(7000);
    const two = await order();
    ctx.check('after the seller sells 8, remaining is 2', two?.remaining === '2 of 10', `"${sold.success}"; row: remaining ${two?.remaining ?? 'no row'}, escrow ${two?.escrow}, expires ${two?.expires}`);

    // Bring the expiry nearer in the realm's database is not possible without a restart, so the stored date is compared instead.
    const end1 = expiresAt();
    await ctx.sleep(2000);
    const b2 = await bank(ctx, plain);
    const added = await buyer.addToOrder(MATERIAL, 8);
    const b3 = await bank(ctx, plain);
    await ctx.sleep(6000);
    const ten = await order();
    const end2 = expiresAt();
    ctx.check('Add more 8 makes remaining 10', ten?.remaining === '10 of 18', `question: "${added.asked}"; "${added.success ?? added.error}"; row: remaining ${ten?.remaining ?? 'no row'}`);
    ctx.check('the bank drops by 8 MMD', b2 - b3 === 8 * MMD, `bank ${mmd(b2)} -> ${mmd(b3)}`);
    ctx.check('the expiry moves', end2 > end1, `stored expires_At ${end1} -> ${end2} (the column says "${two?.expires}" -> "${ten?.expires}")`);

    const cancelled = await buyer.cancelOrder(MATERIAL);
    await ctx.sleep(6000);
    const b4 = await bank(ctx, plain);
    const gone = await order();
    ctx.check('Cancel gives 10 MMD back', b4 - b3 === 10 * MMD && !gone, `"${cancelled.success ?? cancelled.error}"; bank ${mmd(b3)} -> ${mmd(b4)}; order row ${gone ? `still there (${gone.remaining})` : 'gone'}`);

    const cap = (await staff.send('@fetchlong market_buy_order_max_count', { until: /market_buy_order_max_count/ })).join(' ');
    const big = await buyer.postOrder(MATERIAL, 501, 1);
    await ctx.sleep(1500);
    const b5 = await bank(ctx, plain);
    ctx.check('an order for 501 is refused with the plan\'s words', big.error === TOO_MANY && b5 === b4, `page: "${big.error ?? big.success}"; bank ${mmd(b4)} -> ${mmd(b5)}; ${cap}`);
  },
};
