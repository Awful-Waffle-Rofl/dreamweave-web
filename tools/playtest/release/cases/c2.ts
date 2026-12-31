/** C-2: the Colosseum Ticket Vendor leaves a mule its note (ACE #2901). */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { handOver, lineEvidence, recall, summon, teleloc, walkTo } from './common.ts';

const NOTE = 20630; // Trade Note (250,000)
const OZAWA = 'Porter-Master Ozawa Nen'; // Content/placements/marketplace_mule_conversion.sql
const VENDOR = 'Colosseum Ticket Vendor';
const BY_OZAWA = { cell: 0x01f50257, x: 27.4, y: -123.3, z: 6.005 };
const BY_VENDOR = { cell: 0x00af0139, x: 50, y: -15, z: 0.0065 };

export const c2: ReleaseCase = {
  id: 'C-2',
  title: 'Ticket Vendor leaves the note with a mule',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 180,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    await recall(ctx, staff, '/mp', 0x01f5);
    await teleloc(ctx, staff, BY_OZAWA);
    await summon(ctx, staff, plain);

    // The plain character becomes a mule: two Yes/No dialogs in a row. It cannot be undone, hence a new character.
    await walkTo(ctx, plain, OZAWA);
    const since = await plain.mark();
    await plain.agent.use(OZAWA);
    const first = await plain.answerDialog('Yes', { timeoutMs: 15_000 });
    await plain.answerDialog('Yes', { timeoutMs: 15_000, after: first });
    const made = await plain.waitLine(/You are now a mule/, since, 10_000);
    ctx.require(made.line, `the character did not become a mule: ${made.lines.slice(-6).join(' | ')}`);
    ctx.log(`  mule: ${made.line}`);

    await handOver(ctx, staff, plain, NOTE);
    await teleloc(ctx, staff, BY_VENDOR);
    await summon(ctx, staff, plain);
    await walkTo(ctx, plain, VENDOR);

    const before = await plain.mark();
    const given = await plain.agent.give('Trade Note (250,000)', VENDOR);
    const said = await plain.waitLine(/A mule cannot make quest progress\./, before, 8000);
    const line = lineEvidence(said.lines, /A mule cannot make quest progress\./);
    ctx.check('the refusal line', line.ok, `${line.evidence} (give: ${given.text})`);
    await plain.sleep(1500);
    const held = await plain.count(NOTE);
    ctx.check('the note is still in the pack', held === 1, `${held} Trade Note (250,000) in the pack after the give`);
  },
};
