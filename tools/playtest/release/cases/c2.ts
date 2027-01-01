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

/**
 * The plan's vendor stands at 0x00AF0139 50 -13. Where the runner arrives without it, staff makes one (same weenie) and removes it afterwards.
 * Review note 17 (left): a missing placed vendor ends as a part for a person, not as blocked.
 */
async function spawnVendorIfMissing(ctx: CaseContext, staff: ReleaseClient, plain: ReleaseClient): Promise<void> {
  const vendors = async (c: ReleaseClient): Promise<number[]> => (await seen(c)).filter((o) => o.name === VENDOR).map((o) => o.guid);
  if ((await plain.waitFor(async () => (await vendors(plain)).length > 0, 12_000)) !== null) return;
  const names = (await seen(plain)).map((o) => o.name).join(', ') || 'nothing';
  const before = await vendors(staff);
  // Registered before the create, so a time-out in between still removes it. Only vendors that were not there before are deleted.
  ctx.restore('delete the created vendor', async (raw) => {
    const made = async (): Promise<number[]> => (await vendors(raw.staff)).filter((g) => !before.includes(g));
    for (const guid of await made()) {
      const picked = await raw.staff.evaluate<unknown>(`window.__acAgent.select(${guid})`);
      // `@delete` acts on the selection: without this one it would delete whatever was selected before.
      if (picked === false || (picked as { ok?: boolean } | null)?.ok === false) throw new Error(`could not select the created vendor ${guid}; it is still there`);
      await raw.staff.sleep(700);
      await raw.staff.send('@delete', { timeoutMs: 3000, quietMs: 600 });
    }
    if ((await raw.staff.waitFor(async () => (await made()).length === 0, 8000)) === null) throw new Error('the created vendor is still there');
  });
  await staff.send(`@create ${VENDOR_WCID}`, { timeoutMs: 4000, quietMs: 800 });
  ctx.require((await plain.waitFor(async () => (await vendors(plain)).length > 0, 10_000)) !== null, `no ${VENDOR} at the plan's spot and @create ${VENDOR_WCID} made none; nearby: ${names}`);
  ctx.person(`The placed ${VENDOR} was not at 0x00AF0139 50 -13 where the runner arrived (from the Marketplace, so in realm 1's copy) (nearby: ${names}); the check ran against one made with @create ${VENDOR_WCID}. Look for the placed one.`);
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
