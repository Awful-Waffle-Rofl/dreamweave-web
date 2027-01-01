/** I-1: a custom augmentation applies when it is bought, so the price rises (ACE #2896). */
import { type CaseContext, Blocked, type ReleaseCase, type ReleaseClient } from '../lib.ts';
import { giveOne, handOver, lineEvidence, recall, summon, teleloc, walkTo } from './common.ts';

const BLANK = 29295; // Blank Augmentation Gem, one per pack slot
const OLD = 1003755; // Fi's Lingering Casting, the gem sold before the change
const FI = 'Fi Amashiro'; // Content/realms/driftnetwork_aug_brokers.sql
const BY_FI = { cell: 0x0007014b, x: 68.5, y: -142.36, z: 0.005 };
const PRICES = [1, 1, 2, 3];

const priceIn = (dialog: string): number => Number(/for (\d+) Blank Augmentation Gem/.exec(dialog)?.[1] ?? NaN);

async function offer(plain: ReleaseClient): Promise<number> {
  const since = await plain.mark();
  await giveOne(plain, BLANK, FI);
  return since;
}

export const i1: ReleaseCase = {
  id: 'I-1',
  title: 'Custom augmentations apply at purchase',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 420,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    await recall(ctx, staff, '/dn', 0x0007);
    await teleloc(ctx, staff, BY_FI);
    await summon(ctx, staff, plain);
    // 7 for the four purchases and 5 for the offer that is refused.
    await handOver(ctx, staff, plain, BLANK, 12);
    await walkTo(ctx, plain, FI);

    const items = new Set((await plain.inventory()).map((i) => i.guid));
    for (const [i, expected] of PRICES.entries()) {
      const held = await plain.count(BLANK);
      const since = await offer(plain);
      const dialog = await plain.answerDialog('Yes', { timeoutMs: 10_000 });
      const done = await plain.waitLine(/Done\. .* is yours, and it is already at work\. That makes \d+\./, since, 8000);
      await plain.sleep(800);
      const left = await plain.count(BLANK);
      ctx.check(`purchase ${i + 1} costs ${expected}`, priceIn(dialog) === expected && held - left === expected, `dialog: "${dialog}"; gems ${held} -> ${left}`);
      const line = lineEvidence(done.lines, new RegExp(`it is already at work\\. That makes ${i + 1}\\.`));
      ctx.check(`purchase ${i + 1} applies at once`, line.ok, line.evidence);
    }
    const fresh = (await plain.inventory()).filter((i) => !items.has(i.guid));
    ctx.check('no gem appears', fresh.length === 0, fresh.length === 0 ? 'no new item in the pack after four purchases' : `new items: ${fresh.map((i) => i.name).join(', ')}`);

    const beforeRefusal = await plain.count(BLANK);
    await offer(plain);
    const fifth = await plain.answerDialog('No', { timeoutMs: 10_000 });
    await plain.sleep(1000);
    const afterRefusal = await plain.count(BLANK);
    ctx.check('refusing takes nothing', afterRefusal === beforeRefusal, `dialog: "${fifth}"; gems ${beforeRefusal} -> ${afterRefusal}`);
    const price = priceIn(fifth);
    ctx.require(Number.isFinite(price) && price > 1, `the fifth price could not be read: ${fifth}`);

    // Too few: hand gems back until one short of the price.
    while ((await plain.count(BLANK)) >= price) {
      const n = await plain.count(BLANK);
      const answer = await giveOne(plain, BLANK, staff.name);
      if ((await plain.waitFor(async () => (await plain.count(BLANK)) < n, 4000)) === null) throw new Blocked(`could not hand a gem back: ${answer}`);
    }
    const short = await plain.count(BLANK);
    const tooFew = await plain.waitLine(/I have taken nothing\./, await offer(plain), 8000);
    const refusal = lineEvidence(tooFew.lines, /I have taken nothing\./);
    await plain.sleep(800);
    const kept = await plain.count(BLANK);
    ctx.check('too few gems are refused and kept', refusal.ok && kept === short, `${refusal.evidence}; gems ${short} -> ${kept}`);

    // The old gem still adds one: the next price moves up.
    await handOver(ctx, staff, plain, OLD);
    const old = (await plain.inventory()).find((i) => i.wcid === OLD)!;
    const since = await plain.mark();
    await plain.agent.use(old.name);
    if ((await plain.waitFor(async () => (await plain.dialogs()).length > 0, 2500)) !== null) await plain.answerDialog('Yes');
    const used = (await plain.waitFor(async () => (await plain.count(OLD)) === 0, 8000)) !== null;
    ctx.require(used, `the old gem was not used up: ${(await plain.linesSince(since)).slice(-6).join(' | ')}`);
    await plain.sleep(1000);
    const next = await plain.waitLine(/I have taken nothing\./, await offer(plain), 8000);
    const hit = lineEvidence(next.lines, /That will cost (\d+) Blank Augmentation Gem/);
    const after = Number(/That will cost (\d+)/.exec(hit.evidence)?.[1] ?? NaN);
    // The price is a Fibonacci step, so one more gem is exactly the next one: 5 then 8.
    ctx.check('the old gem still adds one', hit.ok && after === price + PRICES[3]!, `price before the old gem ${price}; after: ${hit.evidence}`);
  },
};
