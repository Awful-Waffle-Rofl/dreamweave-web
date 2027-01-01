/** K-2: add more units to an open Wanted order (ACE #2951, market #203). Private server only; drives the market pages. */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { MMD, sameMaterial } from '../market.ts';
import { BAG_NAME, bank, deposit, create, fund, held, mmd, needRealm, openSite, settled, sitePlayer, toMarketplace } from '../market-steps.ts';

const MATERIAL = 'Green Garnet';
const TOO_MANY = 'That is more than one order may have open at once. Nothing was charged. Try a smaller number.';

export const k2: ReleaseCase = {
  id: 'K-2',
  title: 'Add more to a Wanted order',
  needs: { clients: ['staff', 'plain'], market: true },
  timeLimitS: 600,
  async run(ctx: CaseContext) {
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
    const order = async () => (await buyer.orders()).find((o) => sameMaterial(o.material, MATERIAL));
    const expiresAt = (): string => realm.sql("SELECT expires_At FROM market_buy_order WHERE status = 1 ORDER BY id DESC LIMIT 1")[0]?.[0] ?? '';

    const b0 = await bank(ctx, plain);
    const s0 = await bank(ctx, staff);
    const mine0 = await held(ctx, plain, BAG_NAME); // also loads the buyer's vault, so that a fill can deliver into it
    const theirs0 = await held(ctx, staff, BAG_NAME);
    const posted = await buyer.postOrder(MATERIAL, 10, 1);
    const b1 = await bank(ctx, plain);
    ctx.check('an order for 10 bags at 1 MMD is posted and 10 MMD held', !!posted.success && b0 - b1 === 10 * MMD, `"${posted.success ?? posted.error}"; bank ${mmd(b0)} -> ${mmd(b1)}`);
    ctx.require(posted.success, `the order was not posted: ${posted.error}`);

    const sold = await seller.sellInto(plain.name, MATERIAL, 8);
    ctx.require(sold.success, `the seller could not sell 8: ${sold.error}`);
    const two = await settled(plain, order, (o) => o?.remaining === '2 of 10');
    const s1 = await bank(ctx, staff);
    const mine1 = await held(ctx, plain, BAG_NAME);
    const theirs1 = await held(ctx, staff, BAG_NAME);
    ctx.check('the seller gets 8 MMD and exactly 8 bags change hands', s1 - s0 === 8 * MMD && mine1 - mine0 === 8 && theirs0 - theirs1 === 8, `seller bank ${mmd(s0)} -> ${mmd(s1)}; bags: buyer ${mine0} -> ${mine1}, seller ${theirs0} -> ${theirs1}`);
    ctx.check('after the seller sells 8, remaining is 2', two?.remaining === '2 of 10', `"${sold.success}"; row: remaining ${two?.remaining ?? 'no row'}, escrow ${two?.escrow}, expires ${two?.expires}`);

    // The page shows the expiry in whole days, so the stored date is what shows a move of seconds.
    const end1 = expiresAt();
    await ctx.sleep(2000);
    const b2 = await bank(ctx, plain);
    const added = await buyer.addToOrder(MATERIAL, 8);
    const b3 = await bank(ctx, plain);
    const ten = await settled(plain, order, (o) => o?.remaining === '10 of 18');
    const end2 = expiresAt();
    ctx.check('Add more 8 makes remaining 10', ten?.remaining === '10 of 18', `question: "${added.asked}"; "${added.success ?? added.error}"; row: remaining ${ten?.remaining ?? 'no row'}`);
    ctx.check('the bank drops by 8 MMD', b2 - b3 === 8 * MMD, `bank ${mmd(b2)} -> ${mmd(b3)}`);
    ctx.check('the expiry moves', end2 > end1, `stored expires_At ${end1} -> ${end2} (the column says "${two?.expires}" -> "${ten?.expires}")`);

    const cancelled = await buyer.cancelOrder(MATERIAL);
    const gone = await settled(plain, order, (o) => !o);
    const b4 = await bank(ctx, plain);
    ctx.check('Cancel gives 10 MMD back', b4 - b3 === 10 * MMD && !gone, `"${cancelled.success ?? cancelled.error}"; bank ${mmd(b3)} -> ${mmd(b4)}; order row ${gone ? `still there (${gone.remaining})` : 'gone'}`);

    const cap = (await staff.send('@fetchlong market_buy_order_max_count', { until: /market_buy_order_max_count/ })).join(' ');
    const big = await buyer.postOrder(MATERIAL, 501, 1);
    await ctx.sleep(1500);
    const b5 = await bank(ctx, plain);
    const none = await order();
    ctx.check('an order for 501 is refused with the plan\'s words', big.error === TOO_MANY && b5 === b4 && !none, `page: "${big.error ?? big.success}"; bank ${mmd(b4)} -> ${mmd(b5)}; order row ${none ? none.remaining : 'none'}; ${cap}`);
    const s2 = await bank(ctx, staff);
    ctx.check('money adds up: what the buyer lost, the seller got (no market fee)', b0 - b5 === 8 * MMD && s2 - s0 === 8 * MMD, `buyer ${mmd(b0)} -> ${mmd(b5)}, seller ${mmd(s0)} -> ${mmd(s2)}`);
    ctx.person('the owner\'s size (order 100, sell 85, add 85) was not run');
  },
};
