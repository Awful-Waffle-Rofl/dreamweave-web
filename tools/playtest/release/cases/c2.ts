/** C-2: the Colosseum Ticket Vendor leaves a mule its note (ACE #2901). */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { BY_OZAWA } from '../prepare.ts';
import { handOver, lineEvidence, recall, summon, teleloc, walkTo } from './common.ts';

const NOTE = 20630; // Trade Note (250,000)
const VENDOR = 'Colosseum Ticket Vendor';
const BY_VENDOR = { cell: 0x00af0139, x: 50, y: -15, z: 0.0065 };
const VENDOR_WCID = 34442;

const NEARBY = '(window.__acAgent.observe({ radius: 30, max: 40 }).nearby || []).map((o) => ({ guid: o.guid, name: o.name }))';
const seen = (c: ReleaseClient): Promise<Array<{ guid: number; name: string }>> => c.evaluate<Array<{ guid: number; name: string }>>(NEARBY);

/** The plan's vendor stands at 0x00AF0139 50 -13. A server whose world lacks it gets one made by staff (same weenie), removed afterwards. */
async function spawnVendorIfMissing(ctx: CaseContext, staff: ReleaseClient, plain: ReleaseClient): Promise<void> {
  const find = async (c: ReleaseClient): Promise<number | null> => (await seen(c)).find((o) => o.name === VENDOR)?.guid ?? null;
  if ((await plain.waitFor(() => find(plain), 12_000)) !== null) return;
  const names = (await seen(plain)).map((o) => o.name).join(', ') || 'nothing';
  await staff.send(`@create ${VENDOR_WCID}`, { timeoutMs: 4000, quietMs: 800 });
  const guid = await plain.waitFor(() => find(plain), 10_000);
  ctx.require(guid !== null, `no ${VENDOR} at the plan's spot and @create ${VENDOR_WCID} made none; nearby: ${names}`);
  ctx.restore('delete the created vendor', async (raw) => {
    await raw.staff.evaluate(`window.__acAgent.select(${guid})`);
    await raw.staff.sleep(500);
    await raw.staff.send('@delete', { timeoutMs: 3000, quietMs: 600 });
  });
  ctx.person(`The placed ${VENDOR} was not at 0x00AF0139 50 -13 on this server (nearby: ${names}); the check ran against one made with @create ${VENDOR_WCID}. Look for the placed one.`);
}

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
    await spawnVendorIfMissing(ctx, staff, plain);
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
