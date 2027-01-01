/** C-2: the Colosseum Ticket Vendor leaves a mule its note (ACE #2901). */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { BY_OZAWA } from '../prepare.ts';
import { handOver, lineEvidence, recall, summon, teleloc, walkTo } from './common.ts';

const NOTE = 20630; // Trade Note (250,000)
const VENDOR = 'Colosseum Ticket Vendor';
const BY_VENDOR = { cell: 0x00af0139, x: 50, y: -15, z: 0.0065 };

export const c2: ReleaseCase = {
  id: 'C-2',
  title: 'Ticket Vendor leaves the note with a mule',
  needs: { clients: ['staff', { role: 'plain', mule: true }] },
  timeLimitS: 180,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    await recall(ctx, staff, '/mp', 0x01f5);
    await teleloc(ctx, staff, BY_OZAWA); // Porter-Master Ozawa Nen's spot, open ground in the Marketplace
    await summon(ctx, staff, plain);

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
